// @vitest-environment happy-dom
//
// Direct coverage for the plugin's PRE-SYNC CONFLICT GATE
// (GitHubSyncPlugin.confirmPendingConflictsBeforeSync) — the private method that
// decides whether a Sync proceeds when conflicts still exist. This closes the gap
// noted while fixing the "already-resolved conflict re-appears in the sync modal" bug:
// the gate's source-of-truth is pinned at the helper level by synthetic-detector.test.ts
// (pendingConflictSummary), but the METHOD itself — its modal wiring + the sync-anyway /
// cancel / resolve branches — lives in main.ts, which no unit test exercised.
//
// Harness strategy: the plugin class is huge (full onload graph), so we do NOT run its
// constructor. `Object.create(GitHubSyncPlugin.prototype)` gives a real instance with the
// real prototype methods and ZERO construction side effects; we then assign only the three
// fields the gate reads (`app`, `conflictStore`, `logger`). The PreSyncConflictModal is
// vi.mock'd to a stub that records the paths it was handed and returns a per-test decision.
// Everything else in the gate — pendingConflictSummary → findAllConflicts over the live
// vault — runs for real against an fs-backed mock vault + a real ConflictStore.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";

// vi.hoisted → the shared spy state exists BEFORE the mock factory (which runs during the
// main.ts import) touches it, avoiding the TDZ that a module-scope `let` would hit.
const modal = vi.hoisted(() => ({
  paths: null as string[] | null,
  conflictCount: null as number | null,
  constructed: 0,
  decision: "cancel" as "resolve" | "sync-anyway" | "cancel",
}));
// The §8.1.5a gitignore gate's modal. Same hoisting reason as below.
const giModal = vi.hoisted(() => ({
  opts: null as null | {
    title: string;
    body: string[];
    paths?: string[];
    resolveLabel?: string;
    dismissLabel: string;
  },
  constructed: 0,
  decision: "dismiss" as "resolve" | "dismiss",
  // The window failing to open (prompt rejects).
  throwOnPrompt: false,
}));
// §8.1.5b — only the "has it finished?" question is faked; the rest of the
// migration module stays real, so a change to it still reaches this file.
// Defaults to DONE: every other block in this file is about the conflict
// gate, and the §8.1.5b wait sits in front of it. Only the wait tests turn
// it off.
const migration = vi.hoisted(() => ({
  done: true,
  // Settings → [Check now]'s collection run, when a test stands one in.
  full: null as null | (() => Promise<unknown>),
}));
vi.mock("../src/sync2/gitignore-migration", async (importOriginal) => {
  const real = await importOriginal<
    typeof import("../src/sync2/gitignore-migration")
  >();
  return {
    ...real,
    isMigrationDone: async () => migration.done,
    runMigrationFull: ((...a: Parameters<typeof real.runMigrationFull>) =>
      migration.full !== null ? migration.full() : real.runMigrationFull(...a)) as typeof real.runMigrationFull,
  };
});

// The §8.1.5b analysis wait. Its `prompt()` resolves only when the test
// says so, which is what lets a test drive the RACE deliberately instead
// of hoping about timing.
const waitModal = vi.hoisted(() => ({
  constructed: 0,
  finished: 0,
  resolve: null as null | ((o: "finished" | "cancelled") => void),
}));
vi.mock("../src/sync2/views/gitignore-analysis-modal", () => ({
  GitignoreAnalysisModal: class {
    constructor() {
      waitModal.constructed++;
    }
    finish() {
      waitModal.finished++;
      waitModal.resolve?.("finished");
    }
    prompt() {
      return new Promise((r) => {
        waitModal.resolve = r as (o: "finished" | "cancelled") => void;
      });
    }
  },
}));
vi.mock("../src/sync2/views/gitignore-modal", () => ({
  GitignoreDecisionModal: class {
    constructor(_app: unknown, opts: never) {
      giModal.opts = opts;
      giModal.constructed++;
    }
    prompt() {
      if (giModal.throwOnPrompt) return Promise.reject(new Error("modal failed"));
      return Promise.resolve(giModal.decision);
    }
  },
}));
vi.mock("../src/sync2/views/pre-sync-conflict-modal", () => ({
  PreSyncConflictModal: class {
    constructor(_app: unknown, paths: string[], conflictCount: number) {
      modal.paths = paths;
      modal.conflictCount = conflictCount;
      modal.constructed++;
    }
    prompt() {
      return Promise.resolve(modal.decision);
    }
  },
}));

import GitHubSyncPlugin from "../src/main";
import ConflictStoreV2, {
  emptyConflictsState,
  type ConflictsState,
} from "../src/sync2/conflict-store-v2";
import { buildSiblingFilePath } from "../src/sync2/conflict-siblings";
import { emptyFileInfo } from "../src/sync2/diff3";
import { Vault, recordedNotices, clearRecordedNotices } from "../mock-obsidian";

// The gate is a PRIVATE method — casting to `GitHubSyncPlugin & {method}` reduces to `never`
// (private-in-one-constituent). This structural handle exposes exactly the surface the test
// drives (the three fields it assigns + the method); the prototype provides the real impl.
interface GateHandle {
  app: unknown;
  conflictStoreV2: unknown;
  logger: unknown;
  confirmPendingConflictsBeforeSync(origin?: "user" | "auto"): Promise<boolean>;
}
function bareInstance(): GateHandle {
  const p = Object.create(GitHubSyncPlugin.prototype) as unknown as GateHandle;
  // The repository window is its own suite (main-connection-window.test.ts).
  (p as unknown as { connectionGate: () => Promise<boolean> }).connectionGate = async () => true;
  return p;
}

const CONFIG_DIR = ".obsidian";
const SELF_PLUGIN_ID = "git-easy-sync";

function fixture() {
  const root = path.join(os.tmpdir(), `presync-gate-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true });
  const vault = new Vault(root);
  const store = new ConflictStoreV2({
    vault: vault as unknown as import("obsidian").Vault,
    selfPluginId: SELF_PLUGIN_ID,
  });
  const state: ConflictsState = emptyConflictsState();
  return { root, vault, store, state };
}

function writeFile(root: string, rel: string, content = "x"): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// Build a gate-ready plugin instance WITHOUT running the constructor. Assigns only the
// fields confirmPendingConflictsBeforeSync reads. openLinkText is a spy so the "resolve"
// branch is observable; logger.error is a spy for the catch branch.
function makeGate(
  vault: Vault,
  store: ConflictStoreV2,
  // §24 — "Resolve" now activates the diff conflicts PANEL (not openLinkText on a sibling);
  // this thunk lets a test make that activation reject to drive the catch branch.
  activateDiffEditView: () => Promise<void> = () => Promise.resolve(),
) {
  const plugin = bareInstance();
  const openSpy = vi.fn(() => Promise.resolve());
  const activateSpy = vi.fn(activateDiffEditView);
  const errorSpy = vi.fn(() => Promise.resolve());
  Object.assign(plugin, {
    app: {
      vault,
      workspace: { openLinkText: openSpy },
    },
    conflictStoreV2: store,
    // The §8.1.5a gate logs a WARN before it blocks; without it here the
    // stub threw and the catch's own warn threw again, so the gate looked
    // broken when only the harness was.
    logger: { error: errorSpy, warn: vi.fn(), info: vi.fn() },
    activateDiffEditView: activateSpy,
  });
  return { plugin, openSpy, activateSpy, errorSpy };
}

// Register a TRACKED sibling the v2 way: entry + sibling file at the
// derived disk name; save() rebuilds the store's cached indexes.
let trackedMtime = Date.UTC(2026, 6, 4, 9, 0, 0, 0);
async function createTracked(
  fx: ReturnType<typeof fixture>,
  vaultPath: string,
  device: string,
): Promise<{ siblingPath: string }> {
  const whenMs = (trackedMtime += 1000);
  let entry = fx.state.entries.get(vaultPath);
  if (!entry) {
    entry = {
      conflictBase: { ...emptyFileInfo(), path: vaultPath, sha: "cb" },
      siblings: [],
    };
    fx.state.entries.set(vaultPath, entry);
  }
  entry.siblings.push({
    ...emptyFileInfo(),
    path: vaultPath,
    timeLabel: whenMs,
    deviceLabel: device,
    sha: `theirs-${vaultPath}-${device}`,
  });
  const siblingPath = buildSiblingFilePath(vaultPath, whenMs, device);
  writeFile(fx.root, siblingPath, `theirs-${vaultPath}-${device}`);
  await fx.store.save(fx.state);
  return { siblingPath };
}

describe("confirmPendingConflictsBeforeSync (pre-sync conflict gate)", () => {
  let fx: ReturnType<typeof fixture>;

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
    modal.paths = null;
    modal.conflictCount = null;
    modal.constructed = 0;
    modal.decision = "cancel";
  });
  afterEach(() => {
    if (fs.existsSync(fx.root)) fs.rmSync(fx.root, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("no ConflictStore → proceeds without a modal", async () => {
    const plugin = bareInstance();
    Object.assign(plugin, { app: { vault: fx.vault }, conflictStoreV2: undefined });
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(true);
    expect(modal.constructed).toBe(0);
  });

  it("no live conflicts → proceeds without a modal", async () => {
    writeFile(fx.root, "note.md", "regular");
    const { plugin } = makeGate(fx.vault, fx.store);
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(true);
    expect(modal.constructed).toBe(0);
  });

  // §24 — a SYNTHETIC conflict (a *.conflict-from-* sibling with NO ConflictStore record —
  // a local leftover) has no cross-device consequence, so the gate must NOT block or show a
  // modal over it. pendingConflictSummary returns null for a synthetic-only vault → proceed.
  it("§24 synthetic-only conflicts → proceeds silently, no modal", async () => {
    writeFile(fx.root, "note.md", "ours");
    writeFile(fx.root, "note.conflict-from-Phone-2026-05-26T10-30-00Z.md", "theirs");
    const { plugin } = makeGate(fx.vault, fx.store);
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(true);
    expect(modal.constructed).toBe(0);
  });

  // §24 — one file with MULTIPLE tracked conflicts (a sibling per remote device): the modal
  // lists the single base path once, but conflictCount reflects all tracked siblings so the
  // intro copy can say "tracked conflicts … resolve them" instead of "a conflict … it".
  it("§24 single file, multiple tracked conflicts → one path listed, conflictCount counts siblings", async () => {
    writeFile(fx.root, "busy.md", "ours");
    await createTracked(fx, "busy.md", "Phone");
    await createTracked(fx, "busy.md", "Laptop");
    modal.decision = "sync-anyway";

    const { plugin } = makeGate(fx.vault, fx.store);
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(true);
    expect(modal.paths).toEqual(["busy.md"]); // one file
    expect(modal.conflictCount).toBe(2); // two tracked conflicts
  });

  // §24 — a base with a synthetic sibling alongside a tracked one is still gated, but the
  // modal lists ONLY the tracked base(s), never the synthetic leftover.
  it("§24 mixed tracked + synthetic → modal lists only the tracked base", async () => {
    writeFile(fx.root, "leftover.md", "ours");
    writeFile(fx.root, "leftover.conflict-from-OldPhone-2026-05-26T10-30-00Z.md", "theirs");
    writeFile(fx.root, "real.md", "ours");
    await createTracked(fx, "real.md", "Laptop");
    modal.decision = "sync-anyway";

    const { plugin } = makeGate(fx.vault, fx.store);
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(true);
    expect(modal.constructed).toBe(1);
    expect(modal.paths).toEqual(["real.md"]); // synthetic "leftover.md" excluded
  });

  it('live conflict + "sync-anyway" → proceeds, modal shown with the base path', async () => {
    writeFile(fx.root, "live.md", "ours");
    await createTracked(fx, "live.md", "Phone");
    modal.decision = "sync-anyway";

    const { plugin, openSpy } = makeGate(fx.vault, fx.store);
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(true);
    expect(modal.constructed).toBe(1);
    expect(modal.paths).toEqual(["live.md"]);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('live conflict + "cancel" → aborts sync', async () => {
    writeFile(fx.root, "live.md", "ours");
    await createTracked(fx, "live.md", "Phone");
    modal.decision = "cancel";

    const { plugin, openSpy } = makeGate(fx.vault, fx.store);
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('live conflict + "resolve" → aborts sync AND opens the diff conflicts panel (§24, NOT the sibling .md)', async () => {
    writeFile(fx.root, "live.md", "ours");
    await createTracked(fx, "live.md", "Phone");
    modal.decision = "resolve";

    const { plugin, openSpy, activateSpy } = makeGate(fx.vault, fx.store);
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(false);
    expect(activateSpy).toHaveBeenCalledTimes(1); // diff panel activated
    expect(openSpy).not.toHaveBeenCalled(); // NOT the raw markdown sibling
  });

  it('"resolve" with panel activation throwing → logs the error and still aborts (no throw)', async () => {
    writeFile(fx.root, "live.md", "ours");
    await createTracked(fx, "live.md", "Phone");
    modal.decision = "resolve";

    const { plugin, errorSpy } = makeGate(fx.vault, fx.store, () =>
      Promise.reject(new Error("boom")),
    );
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  // THE REGRESSION (bug: already-resolved conflict re-appears in the sync modal). A
  // conflict resolved in diff2 leaves its ConflictStore record behind until the next
  // drain's evaluateConflictState drops it (Phase A: !siblingExists → accept-ours). The
  // gate must NOT surface it — it must show ONLY conflicts whose sibling is still live.
  it("EXCLUDES a resolved conflict (sibling deleted, record lingers); modal lists only the live one", async () => {
    // Resolved: tracked record exists, but the user's resolution deleted the sibling.
    writeFile(fx.root, "resolved.md", "merged");
    const resolved = await createTracked(fx, "resolved.md", "Phone");
    fs.rmSync(path.join(fx.root, resolved.siblingPath)); // diff2 removed the sibling on resolve

    // Live: still-unresolved, sibling on disk.
    writeFile(fx.root, "live.md", "ours");
    await createTracked(fx, "live.md", "Laptop");

    // The stale entry is still in the store (process_conflicts hasn't pruned) — the OLD
    // gate read raw records and re-surfaced "resolved.md".
    expect([...fx.store.getCachedState().entries.keys()].sort()).toEqual([
      "live.md",
      "resolved.md",
    ]);

    modal.decision = "cancel";
    const { plugin } = makeGate(fx.vault, fx.store);
    await plugin.confirmPendingConflictsBeforeSync();

    // The modal was handed ONLY the live conflict — the resolved phantom is gone.
    expect(modal.constructed).toBe(1);
    expect(modal.paths).toEqual(["live.md"]);
  });
});


describe("§8.1.5a the .gitignore gate is a MODAL and blocks unconditionally", () => {
  let fx: ReturnType<typeof fixture>;

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
    giModal.opts = null;
    giModal.constructed = 0;
    giModal.decision = "dismiss";
    modal.constructed = 0;
  });
  afterEach(() => {
    if (fs.existsSync(fx.root)) fs.rmSync(fx.root, { recursive: true, force: true });
  });

  const PROPOSAL =
    ".gitignore.conflict-from-Old gitignore files-2026-09-28T10-00-00Z";

  it("🔑 blocks even when the user dismisses — there is no 'sync anyway'", async () => {
    // The whole point of the hard gate. A dismissal is "not now", never
    // "go ahead": these rules decide what gets synced at all.
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, PROPOSAL, "proposed\n");
    const { plugin, activateSpy } = makeGate(fx.vault, fx.store);

    giModal.decision = "dismiss";
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(false);
    expect(giModal.constructed).toBe(1);
    // Dismiss must NOT drag the user into the panel they just declined.
    expect(activateSpy).not.toHaveBeenCalled();
    // …and the ordinary conflict modal never gets a turn: the gate
    // returned first.
    expect(modal.constructed).toBe(0);
  });

  it("🔑 'Solve conflict' opens the panel, and still does not sync", async () => {
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, PROPOSAL, "proposed\n");
    const { plugin, activateSpy } = makeGate(fx.vault, fx.store);

    giModal.decision = "resolve";
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(false);
    expect(activateSpy).toHaveBeenCalledTimes(1);
  });

  it("names the file and offers both buttons", async () => {
    // The user is asked to judge a specific file; a modal that does not
    // say which one is asking them to guess.
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, PROPOSAL, "proposed\n");
    const { plugin } = makeGate(fx.vault, fx.store);
    await plugin.confirmPendingConflictsBeforeSync();

    expect(giModal.opts?.paths).toEqual([".gitignore"]);
    expect(giModal.opts?.resolveLabel).toBe("Solve conflict");
    expect(giModal.opts?.dismissLabel).toBe("Cancel");
  });

  it("🔑 a BACKGROUND tick never opens a dialog — it skips quietly", async () => {
    // The contract was already written, in PreSyncConflictModal's own
    // header: "Background drains (interval tick, onload
    // startup) skip the modal — they're not user-driven and a blocking
    // dialog would surprise the user." Nothing enforced it, for either
    // gate, so an interval tick popped a modal at whatever the user
    // happened to be doing.
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, PROPOSAL, "proposed\n");
    const { plugin, activateSpy } = makeGate(fx.vault, fx.store);

    expect(await plugin.confirmPendingConflictsBeforeSync("auto")).toBe(false);
    expect(giModal.constructed).toBe(0);
    expect(activateSpy).not.toHaveBeenCalled();
  });

  // Owner, 2026-10-10: with "Sync starts with commit" on and the interval at
  // one minute, ONE open conflict stopped every automatic sync ("sync
  // skipped: tracked conflicts (background)" each tick), so nothing else
  // reached the server. The design never allowed that: "Sync all … on a
  // file with pending conflicts proceeds normally … no refuse-to-sync guard
  // (it would contradict PSEUDO-MERGE-MODE §7 and break §8 Scenario B)"
  // (DIFF2_IMPLEMENTATION_PLAN §24). The modal only ASKS a user; a
  // background tick has nobody to ask, and it takes the "Sync anyway"
  // road — edits of the conflicted file go to the conflict branch, the
  // rest to main — exactly what the commit-off background drain already
  // did. 4fba115 left this as an open question; the owner answered it.
  it("…and the TRACKED gate lets a background tick THROUGH, quietly (as 'Sync anyway')", async () => {
    writeFile(fx.root, "note.md", "ours");
    await createTracked(fx, "note.md", "Phone");
    const { plugin } = makeGate(fx.vault, fx.store);

    expect(await plugin.confirmPendingConflictsBeforeSync("auto")).toBe(true);
    expect(modal.constructed).toBe(0);
  });

  it("a USER's [Cancel] in the tracked-conflict modal still stops the sync", async () => {
    // The user path keeps its question: the modal's answer decides.
    writeFile(fx.root, "note.md", "ours");
    await createTracked(fx, "note.md", "Phone");
    const { plugin } = makeGate(fx.vault, fx.store);
    modal.decision = "cancel";
    expect(await plugin.confirmPendingConflictsBeforeSync("user")).toBe(false);
  });

  it("a clean vault never shows it, and the ordinary gate still runs", async () => {
    // Without this, a gate that fired unconditionally would pass every
    // test above while blocking every sync in the product.
    writeFile(fx.root, ".gitignore", ".*\n");
    const { plugin } = makeGate(fx.vault, fx.store);
    expect(await plugin.confirmPendingConflictsBeforeSync()).toBe(true);
    expect(giModal.constructed).toBe(0);
  });
});


// A check that FAILS stops the run (owner, 2026-12-02): the rules decide
// what a Commit records at all, so "could not check" must not read as
// "nothing to check". A run the person started says so in a short notice;
// an automatic one stops quietly, with a line in the log. Nothing is
// latched: the next attempt checks again, so a passing error clears itself.
describe("the .gitignore gate stops when its own check fails", () => {
  let fx: ReturnType<typeof fixture>;
  const STOPPED = "Sync stopped: could not check .gitignore files. See the log.";
  const PROPOSAL =
    ".gitignore.conflict-from-Old gitignore files-2026-09-28T10-00-00Z";

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
    giModal.opts = null;
    giModal.constructed = 0;
    giModal.decision = "dismiss";
    giModal.throwOnPrompt = false;
    modal.constructed = 0;
    clearRecordedNotices();
  });
  afterEach(() => {
    giModal.throwOnPrompt = false;
    if (fs.existsSync(fx.root)) fs.rmSync(fx.root, { recursive: true, force: true });
  });

  // A tracked copy of the root .gitignore of the SAME size, so telling
  // them apart needs a fingerprint — and the fingerprint worker is down
  // (stopped during a plugin reload, say).
  async function trackedCopyWithDeadWorker() {
    const { siblingPath } = await createTracked(fx, ".gitignore", "Phone");
    const copySize = fs.statSync(path.join(fx.root, siblingPath)).size;
    writeFile(fx.root, ".gitignore", `${"r".repeat(copySize - 1)}\n`);
    const gate = makeGate(fx.vault, fx.store);
    const sha = vi.fn(async () => {
      throw new Error("worker stopped");
    });
    Object.assign(gate.plugin, { workerClient: { computeGitBlobSHA: sha } });
    return { ...gate, siblingPath, sha };
  }

  it("🔑 a person's run stops, with a short notice", async () => {
    const { plugin, sha } = await trackedCopyWithDeadWorker();
    expect(await plugin.confirmPendingConflictsBeforeSync("user")).toBe(false);
    expect(sha).toHaveBeenCalled();
    expect(recordedNotices.map((n) => n.message)).toEqual([STOPPED]);
    expect(modal.constructed).toBe(0);
  });

  // The same failure for a copy the ledger does not list — one in the
  // root folder, found by listing it. "Could not check" stops the run
  // here too.
  it("🔑 an UNLISTED copy whose check fails stops a person's run too, with the same notice", async () => {
    const sib = ".gitignore.conflict-from-Phone-2026-09-28T10-00-00Z";
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, sib, "ab\n");
    const gate = makeGate(fx.vault, fx.store);
    const sha = vi.fn(async () => {
      throw new Error("worker stopped");
    });
    Object.assign(gate.plugin, { workerClient: { computeGitBlobSHA: sha } });
    expect(await gate.plugin.confirmPendingConflictsBeforeSync("user")).toBe(false);
    expect(sha).toHaveBeenCalled();
    expect(recordedNotices.map((n) => n.message)).toEqual([STOPPED]);
    expect(modal.constructed).toBe(0);
  });

  // Settings → [Check now] runs the collection, then the same lookup to
  // point its report at a copy still in dispute. When the lookup fails,
  // the person sees why instead of the report, although the collection
  // itself finished. (A question to the owner: keep this, or show the
  // report without a copy to point at.)
  it("[Check now]: a lookup that fails after the collection shows the failure, not the report", async () => {
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, ".gitignore.conflict-from-Phone-2026-09-28T10-00-00Z", "ab\n");
    const gate = makeGate(fx.vault, fx.store);
    Object.assign(gate.plugin, {
      migrationDeps: () => ({}),
      workerClient: {
        computeGitBlobSHA: async () => {
          throw new Error("worker stopped");
        },
      },
    });
    migration.full = async () => ({ kind: "nothing-found", sources: [], conflictPath: null });
    try {
      await (gate.plugin as unknown as { runGitignoreCheck(): Promise<void> }).runGitignoreCheck();
    } finally {
      migration.full = null;
    }
    expect(giModal.constructed).toBe(0);
    expect(recordedNotices.map((n) => n.message)).toEqual([
      "Could not check .gitignore files: Error: worker stopped",
    ]);
  });

  it("🔑 an automatic run stops quietly — a log line, no notice", async () => {
    const { plugin } = await trackedCopyWithDeadWorker();
    const warn = (plugin.logger as { warn: ReturnType<typeof vi.fn> }).warn;
    expect(await plugin.confirmPendingConflictsBeforeSync("auto")).toBe(false);
    expect(recordedNotices).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "gitignore gate check failed; sync stopped",
      expect.objectContaining({ origin: "auto" }),
    );
  });

  it("🔑 a dispute whose window fails to open still stops the run", async () => {
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, PROPOSAL, "proposed\n");
    const { plugin } = makeGate(fx.vault, fx.store);
    giModal.throwOnPrompt = true;
    expect(await plugin.confirmPendingConflictsBeforeSync("user")).toBe(false);
    expect(recordedNotices.map((n) => n.message)).toEqual([STOPPED]);
  });

  it("nothing is latched: the next attempt checks again and runs", async () => {
    const { plugin, siblingPath } = await trackedCopyWithDeadWorker();
    expect(await plugin.confirmPendingConflictsBeforeSync("user")).toBe(false);
    // The person resolves it through the file system: the copy is gone.
    fs.rmSync(path.join(fx.root, siblingPath));
    expect(await plugin.confirmPendingConflictsBeforeSync("user")).toBe(true);
  });
});

// Owner, 2026-10-31: the "N file(s) still in tracked conflict" window warns
// that conflicted files do not reach other devices — that is about SENDING
// (a drain), so it comes before every user-started drain (Sync, Sync current
// file, "Pull … push stored commits") and never before a Commit, which sends
// nothing. The .gitignore gate is a different question — a commit picks its
// files BY those rules (owner, 2026-09-28) — and stays on Commit.
describe("the tracked-conflict reminder is for sending, not for Commit", () => {
  let fx: ReturnType<typeof fixture>;
  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
    modal.constructed = 0;
    modal.decision = "sync-anyway";
    giModal.constructed = 0;
    giModal.decision = "dismiss";
  });
  afterEach(() => {
    if (fs.existsSync(fx.root)) fs.rmSync(fx.root, { recursive: true, force: true });
  });

  function withEntryPoints(plugin: GateHandle) {
    const commitOnly = vi.fn(async () => {});
    const commitFile = vi.fn(async () => ({ kind: "committed" }));
    const resumeQueue = vi.fn(async () => {});
    Object.assign(plugin, {
      sync2Manager: {
        commitOnly,
        commitFile,
        resumeQueue,
        isSyncBusy: () => false,
        // A drain that ran is followed by the remote .gitignore cleanup.
        wasLastDrainCancelled: () => false,
        wasLastDrainFailed: () => false,
      },
      isConfigured: () => true,
      activeFilePath: () => "note.md",
      gateOnTokenExpired: () => false,
      clearSyncNotice: () => {},
    });
    return plugin as GateHandle & {
      commit(): Promise<void>;
      commitFile(): Promise<void>;
      uploadOnly(): Promise<void>;
    } & { spies: { commitOnly: typeof commitOnly; commitFile: typeof commitFile; resumeQueue: typeof resumeQueue } } & Record<string, unknown>;
  }

  async function tracked() {
    writeFile(fx.root, "note.md", "ours");
    await createTracked(fx, "note.md", "Phone");
  }

  it("🔑 [Commit] with an open tracked conflict: no window, the commit runs", async () => {
    await tracked();
    const { plugin } = makeGate(fx.vault, fx.store);
    const p = withEntryPoints(plugin);
    await p.commit();
    expect(modal.constructed).toBe(0);
    expect((p.sync2Manager as { commitOnly: ReturnType<typeof vi.fn> }).commitOnly).toHaveBeenCalledTimes(1);
  });

  it("🔑 Commit current file with an open tracked conflict: no window, the commit runs", async () => {
    await tracked();
    const { plugin } = makeGate(fx.vault, fx.store);
    const p = withEntryPoints(plugin);
    await p.commitFile();
    expect(modal.constructed).toBe(0);
    expect((p.sync2Manager as { commitFile: ReturnType<typeof vi.fn> }).commitFile).toHaveBeenCalledTimes(1);
  });

  // docs/tasks/LINKS.md Р23 — the words the owner chose.
  it.each([
    ["ignored", "File is in git-ignore list"],
    ["behind-link", "File is behind a link - not synced"],
    ["link", "File is a link - not synced"],
  ])("🔑 Commit current file, not committed (%s) → the Notice says why", async (kind, text) => {
    const { plugin } = makeGate(fx.vault, fx.store);
    const p = withEntryPoints(plugin);
    (p.sync2Manager as { commitFile: ReturnType<typeof vi.fn> }).commitFile.mockResolvedValueOnce({ kind });
    clearRecordedNotices();
    await p.commitFile();
    expect(recordedNotices.map((n) => n.message)).toEqual([text]);
  });

  it("🔑 [Commit] is still stopped by a .gitignore in conflict", async () => {
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, ".gitignore.conflict-from-Old gitignore files-2026-09-28T10-00-00Z", "proposed\n");
    const { plugin } = makeGate(fx.vault, fx.store);
    const p = withEntryPoints(plugin);
    await p.commit();
    expect(giModal.constructed).toBe(1);
    expect((p.sync2Manager as { commitOnly: ReturnType<typeof vi.fn> }).commitOnly).not.toHaveBeenCalled();
  });

  // Owner, 2026-11-18: the automatic drain without a Commit ("Sync starts
  // with commit" off — the periodic and start-up drain) was the ONE run the
  // .gitignore gate did not front, so whether a device received changes
  // during a .gitignore dispute depended on that setting. It is gated now,
  // like the automatic Sync with a Commit: quietly, never a window.
  describe("🔑 the automatic drain without a Commit is fronted by the .gitignore gate", () => {
    const background = (plugin: GateHandle) => {
      const p = withEntryPoints(plugin) as ReturnType<typeof withEntryPoints> & { backgroundDrain(): Promise<void> };
      return { p, resumeQueue: (p.sync2Manager as { resumeQueue: ReturnType<typeof vi.fn> }).resumeQueue };
    };

    it("a .gitignore in dispute → skipped quietly: no drain, no window", async () => {
      writeFile(fx.root, ".gitignore", ".*\n");
      writeFile(fx.root, ".gitignore.conflict-from-Old gitignore files-2026-09-28T10-00-00Z", "proposed\n");
      const { plugin } = makeGate(fx.vault, fx.store);
      const { p, resumeQueue } = background(plugin);
      await p.backgroundDrain();
      expect(resumeQueue).not.toHaveBeenCalled();
      expect(giModal.constructed).toBe(0);
      expect(modal.constructed).toBe(0);
    });

    it("the one-time analysis not finished → the drain waits for it, then runs when it ends without a proposal", async () => {
      migration.done = false;
      try {
        const { plugin } = makeGate(fx.vault, fx.store);
        let started = 0;
        let end: (r: unknown) => void = () => {};
        Object.assign(plugin, {
          migrationDeps: () => ({}),
          startMigrationAnalysis: () => {
            started++;
            return new Promise((r) => {
              end = r;
            });
          },
        });
        const { p, resumeQueue } = background(plugin);
        const run = p.backgroundDrain();
        await new Promise((r) => setTimeout(r, 20));
        expect(started).toBe(1);
        expect(resumeQueue).not.toHaveBeenCalled(); // never before the walk has ended
        end({ kind: "incomplete", sources: [], conflictPath: null, reason: "x" });
        await run;
        expect(resumeQueue).toHaveBeenCalledTimes(1);
        expect(waitModal.constructed).toBe(0);
      } finally {
        migration.done = true;
      }
    });

    it("an open TRACKED conflict does not stop it (the reminder is for a person), and a clean vault runs", async () => {
      await tracked();
      const { plugin } = makeGate(fx.vault, fx.store);
      const { p, resumeQueue } = background(plugin);
      await p.backgroundDrain();
      expect(resumeQueue).toHaveBeenCalledTimes(1);
      expect(modal.constructed).toBe(0);
    });
  });

  it("🔑 'Pull … push stored commits' (a drain) asks first, and [Cancel] stops it", async () => {
    await tracked();
    const { plugin } = makeGate(fx.vault, fx.store);
    const p = withEntryPoints(plugin);
    modal.decision = "cancel";
    await p.uploadOnly();
    expect(modal.constructed).toBe(1);
    expect((p.sync2Manager as { resumeQueue: ReturnType<typeof vi.fn> }).resumeQueue).not.toHaveBeenCalled();
  });
});

const ANALYSIS_QUIET_MS = 3000; // mirrors main.ts

describe("§8.1.5b the analysis wait", () => {
  let fx: ReturnType<typeof fixture>;

  beforeEach(async () => {
    vi.useFakeTimers();
    fx = fixture();
    await fx.store.load();
    waitModal.constructed = 0;
    waitModal.finished = 0;
    waitModal.resolve = null;
    giModal.constructed = 0;
    giModal.decision = "dismiss";
  });
  afterEach(() => {
    vi.useRealTimers();
    if (fs.existsSync(fx.root)) fs.rmSync(fx.root, { recursive: true, force: true });
  });

  // A gate instance whose analysis is under the test's control.
  function makeWaitingGate(done: boolean) {
    const { plugin, activateSpy } = makeGate(fx.vault, fx.store);
    let release: ((r: unknown) => void) | null = null;
    const analysis = new Promise<unknown>((r) => {
      release = r;
    });
    migration.done = done;
    Object.assign(plugin, {
      migrationDeps: () => ({}),
      startMigrationAnalysis: () => analysis,
      analysisDirs: 7,
      // The quiet window is measured from the ANALYSIS start, so the stub
      // has to say when that was — leaving it 0 reads as "running since
      // the epoch" and the modal appears at once.
      analysisStartedAt: Date.now(),
    });
    return {
      plugin,
      activateSpy,
      // `conflictPath` is what decides whether the sync continues.
      release: (conflictPath: string | null = null) =>
        release?.({ kind: "migrated", sources: [], conflictPath }),
      // Any result, or null for a collection that threw.
      settle: (r: unknown) => release?.(r),
    };
  }

  it("🔑 [Back] CANCELS the sync — it is not 'wait longer'", async () => {
    // The owner was explicit: the click is undone. Anything else would
    // leave a user who dismissed a dialog wondering whether a sync ran.
    const { plugin, release } = makeWaitingGate(false);
    const gate = plugin.confirmPendingConflictsBeforeSync("user");
    await vi.advanceTimersByTimeAsync(ANALYSIS_QUIET_MS + 10);
    waitModal.resolve?.("cancelled");
    expect(await gate).toBe(false);
    release(null);
  });

  it("🔑 finishing with NO proposal CONTINUES the click — the sync runs", async () => {
    const { plugin, release } = makeWaitingGate(false);
    const gate = plugin.confirmPendingConflictsBeforeSync("user");
    await vi.advanceTimersByTimeAsync(ANALYSIS_QUIET_MS + 10);
    release(null);
    expect(await gate).toBe(true);
    // Closed from the outside rather than left on screen.
    expect(waitModal.finished).toBeGreaterThan(0);
  });

  it("🔑 a proposal STOPS the sync, and does NOT add a second window", async () => {
    // The owner was explicit: after the analysis it is the SCAN-RESULT
    // window that speaks — the one the background pass shows — not the
    // "Sync paused" one, which is for a LATER click against a conflict
    // that already exists. Two windows for one event is the bug.
    const { plugin, release } = makeWaitingGate(false);
    const gate = plugin.confirmPendingConflictsBeforeSync("user");
    await vi.advanceTimersByTimeAsync(ANALYSIS_QUIET_MS + 10);
    release("proposal-path");
    expect(await gate).toBe(false);
    expect(giModal.constructed).toBe(0);
  });

  it("🔑 a REPEAT click does not buy another quiet window", async () => {
    // Owner's point 4: pressing [Sync] again before the scan ends must
    // bring the window straight back. Measured from the ANALYSIS start,
    // not from the click — otherwise a second press thirty seconds in
    // would sit through three more seconds of silence, and by then the
    // scan has plainly announced itself as slow.
    const { plugin, release } = makeWaitingGate(false);
    const first = plugin.confirmPendingConflictsBeforeSync("user");
    await vi.advanceTimersByTimeAsync(ANALYSIS_QUIET_MS + 10);
    waitModal.resolve?.("cancelled");
    expect(await first).toBe(false);
    expect(waitModal.constructed).toBe(1);

    // Second click: no further quiet period, the window is back at once.
    const second = plugin.confirmPendingConflictsBeforeSync("user");
    await vi.advanceTimersByTimeAsync(1);
    expect(waitModal.constructed).toBe(2);
    waitModal.resolve?.("cancelled");
    expect(await second).toBe(false);
    release(null);
  });

  it("🔑 a click inside the QUIET window shows no dialog at all", async () => {
    // Desktop finishes the whole walk in ~300 ms, so a click almost always
    // lands here. Flashing a dialog for a third of a second would be worse
    // than the wait it announces.
    const { plugin, release } = makeWaitingGate(false);
    const gate = plugin.confirmPendingConflictsBeforeSync("user");
    await vi.advanceTimersByTimeAsync(100);
    release(null);
    expect(await gate).toBe(true);
    expect(waitModal.constructed).toBe(0);
  });

  // An automatic run waits for the collection it started or joined, with
  // no quiet window and no window at all, and then takes the branch a
  // person's run takes (owner, 2026-12-08): goes on unless it proposed.
  // An unfinished walk runs again before every run, so waiting for it is
  // the only way an automatic run can learn that it ended unfinished.
  it("🔑 an automatic run waits for the collection — no window — and answers only when it ends", async () => {
    const { plugin, release } = makeWaitingGate(false);
    let answer: boolean | null = null;
    const gate = plugin.confirmPendingConflictsBeforeSync("auto").then((a) => (answer = a));
    await vi.advanceTimersByTimeAsync(ANALYSIS_QUIET_MS * 10);
    expect(answer).toBeNull();
    expect(waitModal.constructed).toBe(0);
    release(null);
    await gate;
    expect(answer).toBe(true);
    expect(waitModal.constructed).toBe(0);
  });

  it("🔑 an automatic run after a walk that could not finish goes on, as a person's run does", async () => {
    const { plugin, settle } = makeWaitingGate(false);
    const gate = plugin.confirmPendingConflictsBeforeSync("auto");
    settle({ kind: "incomplete", sources: [], conflictPath: null, reason: "the vault walk could not finish" });
    expect(await gate).toBe(true);
  });

  it("an automatic run stops on a proposal, with no window of its own", async () => {
    const { plugin, release } = makeWaitingGate(false);
    const gate = plugin.confirmPendingConflictsBeforeSync("auto");
    release("proposal-path");
    expect(await gate).toBe(false);
    expect(giModal.constructed).toBe(0);
    expect(waitModal.constructed).toBe(0);
  });

  it("an automatic run goes on after a collection that failed, as a person's run does", async () => {
    const { plugin, settle } = makeWaitingGate(false);
    const gate = plugin.confirmPendingConflictsBeforeSync("auto");
    settle(null);
    expect(await gate).toBe(true);
  });

  it("two automatic runs at once (timer ticks overlap) share ONE walk and both go on after it", async () => {
    const { plugin } = makeGate(fx.vault, fx.store);
    migration.done = false;
    let walks = 0;
    let end: (r: unknown) => void = () => {};
    migration.full = () => {
      walks++;
      return new Promise((r) => {
        end = r;
      });
    };
    // A bare instance runs no field initialisers: "no collection running"
    // has to be said.
    Object.assign(plugin, { migrationDeps: () => ({}), analysisPromise: null });
    try {
      const a = plugin.confirmPendingConflictsBeforeSync("auto");
      const b = plugin.confirmPendingConflictsBeforeSync("auto");
      await vi.advanceTimersByTimeAsync(10);
      expect(walks).toBe(1);
      end({ kind: "incomplete", sources: [], conflictPath: null, reason: "x" });
      expect(await a).toBe(true);
      expect(await b).toBe(true);
      expect(waitModal.constructed).toBe(0);
      expect(giModal.constructed).toBe(0);
    } finally {
      migration.full = null;
    }
  });

  it("once the marker is down the wait never appears again", async () => {
    // Without this, "always wait" would satisfy every test above while
    // making every sync in the product stop for a dialog.
    const { plugin } = makeWaitingGate(true);
    expect(await plugin.confirmPendingConflictsBeforeSync("user")).toBe(true);
    expect(waitModal.constructed).toBe(0);
  });
});

// A stall at start-up (sources renamed, staged proposal gone) shows no
// window (owner, 2026-12-09): nothing is lost and nothing is asked of the
// person — the next full run offers the rules again from the `.bak`
// files. The 15 s notice it had said they "were not saved" and pointed
// at the log as if they had to be restored by hand. The error line is the
// collection's own (gitignore-migration.test.ts pins its text); the
// start-up block adds neither a window nor a second copy of that line. A
// pin on the source: the start-up block runs inside onload, out of a unit
// test's reach.
describe("a stall found at start-up is logged, never shown", () => {
  it("🔑 pin: the resume block shows no Notice and logs no second error line", () => {
    const src = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
    const start = src.indexOf("await runMigrationResume(this.migrationDeps());");
    expect(start).toBeGreaterThan(0);
    const block = src.slice(start, src.indexOf("} catch (err) {", start));
    expect(block).not.toContain("new Notice(");
    expect(block).not.toContain("logger.error(");
    expect(block).not.toContain("stopped before its proposal was saved");
  });
});
