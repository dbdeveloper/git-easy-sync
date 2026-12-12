import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { Vault, setMockPlatform } from "../../mock-obsidian";
import { failListingAt } from "../helpers/listing-faults";
import ConflictStoreV2, {
  emptyConflictsState,
  type ConflictsState,
} from "../../src/sync2/conflict-store-v2";
import { buildSiblingFilePath } from "../../src/sync2/conflict-siblings";
import { emptyFileInfo } from "../../src/sync2/diff3";
import {
  entryFromSibling,
  findAllConflicts,
  groupByBasePath,
  pendingConflictSummary,
  keepLiveEntries,
  mergeDotSpaceFindings,
  findGitignoreDisputes,
  syntheticFromDotSpace,
  type ConflictEntry,
} from "../../src/diff2/synthetic-detector";

// Phase 1 — Conflicts list detection module, ported to conflict store
// v2 (Phase 5.5 step 3b). Tests the pure detection logic: tracked vs
// synthetic categorisation, absent-base listing (delete-vs-modify),
// multi-sibling grouping, ordering.

const CONFIG_DIR = ".obsidian";
const SELF_PLUGIN_ID = "git-easy-sync";

function fixture() {
  const root = path.join(
    os.tmpdir(),
    `synthetic-detector-${crypto.randomBytes(4).toString("hex")}`,
  );
  fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true });
  const vault = new Vault(root);
  const store = new ConflictStoreV2({
    vault: vault as unknown as import("obsidian").Vault,
    selfPluginId: SELF_PLUGIN_ID,
  });
  const state: ConflictsState = emptyConflictsState();
  return { root, vault, store, state };
}

function cleanup(root: string) {
  if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
}

// The derived sibling disk name for a (base, device, moment) triple —
// same canonical iso shape the v2 helpers produce.
function siblingPathFor(
  vaultPath: string,
  device: string,
  whenMs: number,
): string {
  return buildSiblingFilePath(vaultPath, whenMs, device);
}

function writeFile(root: string, rel: string, content = "x"): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// Register a TRACKED sibling the v2 way: append it to the entry's
// siblings list, write the sibling file at the derived name, save
// (save rebuilds the store's cached indexes). Returns the disk name.
async function track(
  fx: ReturnType<typeof fixture>,
  basePath: string,
  device: string,
  whenMs: number,
  content = "theirs",
): Promise<string> {
  let entry = fx.state.entries.get(basePath);
  if (!entry) {
    entry = {
      conflictBase: { ...emptyFileInfo(), path: basePath, sha: "cb-sha" },
      siblings: [],
    };
    fx.state.entries.set(basePath, entry);
  }
  entry.siblings.push({
    ...emptyFileInfo(),
    path: basePath,
    timeLabel: whenMs,
    deviceLabel: device,
    sha: `sha-${device}-${whenMs}`,
  });
  const sibPath = siblingPathFor(basePath, device, whenMs);
  writeFile(fx.root, sibPath, content);
  await fx.store.save(fx.state);
  return sibPath;
}

describe("findAllConflicts", () => {
  let fx: ReturnType<typeof fixture>;

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
  });

  afterEach(() => {
    cleanup(fx.root);
  });

  it("returns empty result when vault has no sibling files", async () => {
    writeFile(fx.root, "note.md", "regular content");

    const { entries, byBasePath } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries).toEqual([]);
    expect(byBasePath.size).toBe(0);
  });

  it("🔑 a copy behind a link to a folder outside the vault is not listed — nothing in the panel acts through a link", async () => {
    // Obsidian's index lists what a link to outside the vault leads to
    // (mock-obsidian-platform pins it).
    const ext = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "synthetic-detector-ext-")));
    try {
      const name = path.basename(siblingPathFor("a.md", "Phone", Date.UTC(2026, 4, 26, 10, 30, 0)));
      fs.writeFileSync(path.join(ext, "a.md"), "ours");
      fs.writeFileSync(path.join(ext, name), "theirs");
      writeFile(fx.root, "Notes/b.md", "b");
      fs.symlinkSync(ext, path.join(fx.root, "Notes/ext"));
      expect(fx.vault.getFiles().map((f) => f.path)).toContain(`Notes/ext/${name}`);
      const { entries } = await findAllConflicts(fx.vault as unknown as import("obsidian").Vault, fx.store);
      expect(entries).toEqual([]);
    } finally {
      fs.rmSync(ext, { recursive: true, force: true });
    }
  });

  it("classifies a sibling with a matching conflicts.json entry as tracked", async () => {
    writeFile(fx.root, "note.md", "ours bytes");
    const sibPath = await track(
      fx,
      "note.md",
      "Phone",
      Date.UTC(2026, 4, 26, 10, 30, 0),
    );

    const { entries, byBasePath } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("tracked");
    expect(entries[0].basePath).toBe("note.md");
    expect(entries[0].siblingPath).toBe(sibPath);
    expect(entries[0].deviceLabel).toBe("Phone");
    expect(entries[0].isoTimestamp).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/,
    );
    expect(byBasePath.get("note.md")).toHaveLength(1);
  });

  it("classifies a sibling WITHOUT an entry but WITH base in vault as synthetic", async () => {
    // Synthetic conflict per R3.3 rule 3: base + sibling co-exist in
    // vault, but no conflicts.json entry.
    writeFile(fx.root, "note.md", "ours bytes");
    const sibPath = siblingPathFor("note.md", "Phone", Date.UTC(2026, 4, 26));
    writeFile(fx.root, sibPath, "theirs bytes");

    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe("synthetic");
    expect(entries[0].basePath).toBe("note.md");
  });

  it("LISTS an absent-base sibling as a synthetic delete-vs-modify conflict (2026-06-18)", async () => {
    // A sibling whose base file is absent is a delete-vs-modify conflict (base
    // deleted, sibling holds the other side) — now LISTED (reverses the old R3.3
    // rule-3 "orphan without base → skip") so it's resolvable via the panel; the
    // diff editor renders the ours side empty (mountDiffPane reads "" for an absent
    // base). Applies to synthetic (no entry) AND tracked (R2.5) alike.
    const sibPath = siblingPathFor("missing.md", "Phone", Date.UTC(2026, 4, 26));
    writeFile(fx.root, sibPath, "orphan");

    const { entries, byBasePath } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries.map((e) => `${e.basePath}:${e.kind}`)).toEqual([
      "missing.md:synthetic",
    ]);
    expect(byBasePath.size).toBe(1);
  });

  it("returns mixed tracked + synthetic + absent-base-orphan in one pass", async () => {
    writeFile(fx.root, "regular.md", "ignore me");

    writeFile(fx.root, "tracked.md", "ours");
    await track(fx, "tracked.md", "Phone", Date.UTC(2026, 4, 26, 10, 30, 0));

    writeFile(fx.root, "synthetic.md", "ours");
    writeFile(
      fx.root,
      siblingPathFor("synthetic.md", "Laptop", Date.UTC(2026, 4, 26, 11, 0, 0)),
      "theirs2",
    );

    writeFile(
      fx.root,
      siblingPathFor("orphan.md", "Phone", Date.UTC(2026, 4, 26, 12, 0, 0)),
      "theirs3",
    );

    const { entries, byBasePath } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries.map((e) => `${e.basePath}:${e.kind}`).sort()).toEqual([
      "orphan.md:synthetic", // absent base → now listed (was skipped)
      "synthetic.md:synthetic",
      "tracked.md:tracked",
    ]);
    expect(byBasePath.size).toBe(3);
  });

  it("EXCLUDES a resolved conflict whose sibling was deleted while its conflicts.json entry lingers (pre-sync-gate parity)", async () => {
    // REGRESSION: after the user resolves a conflict in diff2, the sibling file is
    // removed (merge → base rewritten, sibling gone) but the store entry is NOT
    // dropped until the next process_conflicts pass prunes it. The pre-sync gate
    // used to read the raw records, so it re-surfaced this already-resolved
    // conflict in the "you still have conflicts" modal even though the diff-panel
    // no longer showed it. The panel/badge/gate all source from findAllConflicts
    // (live vault siblings) — a record whose sibling is gone must NOT appear,
    // while a genuinely-live conflict still does.
    writeFile(fx.root, "resolved.md", "merged bytes");
    const resolvedSib = await track(
      fx,
      "resolved.md",
      "Phone",
      Date.UTC(2026, 4, 26, 10, 0, 0),
    );
    writeFile(fx.root, "live.md", "ours");
    await track(fx, "live.md", "Laptop", Date.UTC(2026, 4, 26, 11, 0, 0));

    // Simulate the diff2 resolution: sibling gone from the vault, entry lingers.
    fs.rmSync(path.join(fx.root, resolvedSib));
    // Raw entries (the OLD gate source): BOTH still there — reading them would
    // put the resolved "resolved.md" back into the pre-sync modal (the bug).
    expect([...fx.store.getCachedState().entries.keys()].sort()).toEqual([
      "live.md",
      "resolved.md",
    ]);

    const summary = await pendingConflictSummary(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(summary).not.toBeNull();
    expect(summary!.trackedPaths).toEqual(["live.md"]);
  });

  // §24 — the gate/modal is TRACKED-only. A synthetic conflict (a *.conflict-from-*
  // sibling with NO conflicts.json entry — a local leftover) carries no cross-device
  // consequence, so pendingConflictSummary excludes it.
  // The conflict model (owner, 2026-10-12): a tracked copy that still exists
  // but is byte-equal to its base is RESOLVED — the manual pre-sync window
  // must not ask about it (the commit already sends the user's version).
  it("🔑 a tracked copy made equal to its base → summary is null (nothing to ask about)", async () => {
    writeFile(fx.root, "done.md", "ours");
    await track(fx, "done.md", "Phone", Date.UTC(2026, 4, 26, 10, 0, 0), "ours");
    const summary = await pendingConflictSummary(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(summary).toBeNull();
  });

  it("🔑 keepLiveEntries: the panel keeps only LIVE copies — not equal-to-base, not duplicates", async () => {
    writeFile(fx.root, "a.md", "ours");
    const equal = await track(fx, "a.md", "Phone", Date.UTC(2026, 4, 26, 10, 0, 0), "ours");
    const live = await track(fx, "a.md", "Laptop", Date.UTC(2026, 4, 26, 11, 0, 0), "theirs");
    const dupSynthetic = siblingPathFor("a.md", "Stranger", Date.UTC(2026, 4, 26, 12, 0, 0));
    writeFile(fx.root, dupSynthetic, "theirs");
    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries.map((e) => e.siblingPath).sort()).toEqual([dupSynthetic, equal, live].sort());
    const kept = await keepLiveEntries(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
      entries,
    );
    expect(kept.map((e) => e.siblingPath)).toEqual([live]);
  });

  it("§24 synthetic-only vault → summary is null (gate lets sync proceed, no modal)", async () => {
    writeFile(fx.root, "note.md", "ours");
    writeFile(
      fx.root,
      "note.conflict-from-Phone-2026-05-26T10-30-00Z.md",
      "theirs",
    );
    const summary = await pendingConflictSummary(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(summary).toBeNull();
  });

  it("§24 mixed tracked + synthetic → summary lists ONLY the tracked base", async () => {
    writeFile(fx.root, "leftover.md", "ours");
    writeFile(
      fx.root,
      "leftover.conflict-from-OldPhone-2026-05-26T10-30-00Z.md",
      "theirs",
    );
    writeFile(fx.root, "real.md", "ours");
    await track(fx, "real.md", "Laptop", Date.UTC(2026, 4, 26, 11, 0, 0));

    const summary = await pendingConflictSummary(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(summary).not.toBeNull();
    expect(summary!.trackedPaths).toEqual(["real.md"]); // synthetic excluded
    expect(summary!.trackedConflictCount).toBe(1);
  });

  it("§24 one file with MULTIPLE tracked siblings → one path, trackedConflictCount counts all", async () => {
    writeFile(fx.root, "busy.md", "ours");
    // Different contents: two IDENTICAL copies are one live copy plus a
    // duplicate in the conflict model (owner, 2026-10-12).
    await track(fx, "busy.md", "Phone", Date.UTC(2026, 4, 26, 10, 0, 0), "theirs from the phone");
    await track(fx, "busy.md", "Laptop", Date.UTC(2026, 4, 26, 11, 0, 0), "theirs from the laptop");

    const summary = await pendingConflictSummary(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(summary!.trackedPaths).toEqual(["busy.md"]); // one file
    expect(summary!.trackedConflictCount).toBe(2); // two tracked conflicts
  });

  it("§24 a base with BOTH a tracked and a synthetic sibling counts as tracked", async () => {
    writeFile(fx.root, "mix.md", "ours");
    writeFile(
      fx.root,
      "mix.conflict-from-Ghost-2026-05-20T08-00-00Z.md",
      "ghost",
    );
    await track(fx, "mix.md", "Tablet", Date.UTC(2026, 4, 26, 12, 0, 0));

    const summary = await pendingConflictSummary(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(summary!.trackedPaths).toEqual(["mix.md"]); // listed once, as tracked
  });

  it("groups multi-sibling-per-path into one bucket each", async () => {
    writeFile(fx.root, "note.md", "ours");
    writeFile(
      fx.root,
      siblingPathFor("note.md", "Phone", Date.UTC(2026, 4, 26, 10, 0, 0)),
      "from phone",
    );
    writeFile(
      fx.root,
      siblingPathFor("note.md", "Laptop", Date.UTC(2026, 4, 26, 11, 0, 0)),
      "from laptop",
    );

    const { entries, byBasePath } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries).toHaveLength(2);
    expect(byBasePath.get("note.md")).toHaveLength(2);
    expect(
      byBasePath.get("note.md")!.every((e) => e.kind === "synthetic"),
    ).toBe(true);
  });

  it("sorts entries newest-first by isoTimestamp", async () => {
    writeFile(fx.root, "a.md", "x");
    writeFile(fx.root, "b.md", "x");
    writeFile(fx.root, "c.md", "x");
    writeFile(
      fx.root,
      siblingPathFor("a.md", "Phone", Date.UTC(2026, 4, 26, 10, 0, 0)),
      "t1",
    );
    writeFile(
      fx.root,
      siblingPathFor("b.md", "Phone", Date.UTC(2026, 4, 26, 11, 0, 0)),
      "t2",
    );
    writeFile(
      fx.root,
      siblingPathFor("c.md", "Phone", Date.UTC(2026, 4, 26, 12, 0, 0)),
      "t3",
    );

    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries.map((e) => e.basePath)).toEqual(["c.md", "b.md", "a.md"]);
  });

  it("preserves newest-first order within each group", async () => {
    writeFile(fx.root, "note.md", "ours");
    writeFile(
      fx.root,
      siblingPathFor("note.md", "Phone", Date.UTC(2026, 4, 26, 10, 0, 0)),
      "older",
    );
    writeFile(
      fx.root,
      siblingPathFor("note.md", "Laptop", Date.UTC(2026, 4, 26, 11, 0, 0)),
      "newer",
    );

    const { byBasePath } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    const bucket = byBasePath.get("note.md")!;
    expect(bucket).toHaveLength(2);
    expect(bucket[0].deviceLabel).toBe("Laptop");
    expect(bucket[1].deviceLabel).toBe("Phone");
  });

  it("ignores files in nested folders that are not siblings", async () => {
    writeFile(fx.root, "Folder/regular.md", "x");
    writeFile(fx.root, "Folder/Sub/other.md", "x");

    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries).toEqual([]);
  });

  it("handles nested-folder siblings correctly", async () => {
    writeFile(fx.root, "Folder/Sub/note.md", "ours");
    writeFile(
      fx.root,
      siblingPathFor(
        "Folder/Sub/note.md",
        "Phone",
        Date.UTC(2026, 4, 26, 10, 0, 0),
      ),
      "theirs",
    );

    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].basePath).toBe("Folder/Sub/note.md");
    expect(entries[0].kind).toBe("synthetic");
  });
});

describe("groupByBasePath", () => {
  it("groups entries by basePath, preserving input order within group", async () => {
    const make = (basePath: string, ts: string): ConflictEntry => ({
      basePath,
      siblingPath: `${basePath}.conflict-from-X-${ts}`,
      deviceLabel: "X",
      isoTimestamp: ts,
      kind: "synthetic",
    });

    const a1 = make("a.md", "2026-05-26T10-00-00Z");
    const a2 = make("a.md", "2026-05-26T11-00-00Z");
    const b1 = make("b.md", "2026-05-26T10-30-00Z");

    const grouped = groupByBasePath([a1, a2, b1]);
    expect(grouped.get("a.md")).toEqual([a1, a2]);
    expect(grouped.get("b.md")).toEqual([b1]);
  });

  it("returns empty map on empty input", async () => {
    expect(groupByBasePath([]).size).toBe(0);
  });
});

// entryFromSibling — the lifted loop body of findAllConflicts (S1 of the split,
// SPLIT-PANEL-EDITOR-FEASIBILITY.md §12). The findAllConflicts suite above is its
// parity net; these pin the single-entry contract the split's S4 row-click +
// Phase-1B setState restore depend on.
describe("entryFromSibling", () => {
  let fx: ReturnType<typeof fixture>;

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
  });

  afterEach(() => {
    cleanup(fx.root);
  });

  it("returns null for a path that is not a *.conflict-from-* sibling", async () => {
    expect(entryFromSibling(fx.store, "note.md")).toBeNull();
    expect(entryFromSibling(fx.store, "Folder/regular.md")).toBeNull();
  });

  it("classifies a registered sibling as tracked (fields parsed)", async () => {
    writeFile(fx.root, "note.md", "ours bytes");
    const sibPath = await track(
      fx,
      "note.md",
      "Phone",
      Date.UTC(2026, 4, 26, 10, 30, 0),
    );

    const entry = entryFromSibling(fx.store, sibPath);
    expect(entry).not.toBeNull();
    expect(entry!.kind).toBe("tracked");
    expect(entry!.basePath).toBe("note.md");
    expect(entry!.siblingPath).toBe(sibPath);
    expect(entry!.deviceLabel).toBe("Phone");
    expect(entry!.isoTimestamp).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/,
    );
  });

  it("classifies an unregistered sibling as synthetic (no vault walk needed)", async () => {
    // No entry + no base file on disk: entryFromSibling only parses the path +
    // checks the store's cached index, so an absent base is irrelevant here
    // (matches the absent-base-is-listed rule).
    const sibPath = siblingPathFor("note.md", "Laptop", Date.UTC(2026, 4, 26));
    const entry = entryFromSibling(fx.store, sibPath);
    expect(entry).not.toBeNull();
    expect(entry!.kind).toBe("synthetic");
    expect(entry!.basePath).toBe("note.md");
    expect(entry!.deviceLabel).toBe("Laptop");
  });
});

describe("§4.3.1 п.2 — tracked comes from the STORE, not from the index scan", () => {
  let fx: ReturnType<typeof fixture>;

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
  });
  afterEach(() => cleanup(fx.root));

  it("a TRACKED conflict in dot-space is listed — the whole point of the inversion", async () => {
    // THE headline case. Obsidian's file index contains no dot-paths,
    // so while tracked entries were derived from `vault.getFiles()` a
    // real conflict on `.myconfig/note.md` was invisible to the panel
    // even with a live record in conflicts.json: the engine knew, the
    // user could not see it, and nothing explained why.
    writeFile(fx.root, ".myconfig/note.md", "ours");
    const sib = await track(fx, ".myconfig/note.md", "Phone", 1_700_000_000_000);

    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries.map((e) => e.siblingPath)).toEqual([sib]);
    expect(entries[0].kind).toBe("tracked");
    expect(entries[0].basePath).toBe(".myconfig/note.md");
  });

  it("a tracked record whose sibling file is gone is NOT listed", async () => {
    // The standing guarantee: a conflict the user already resolved, whose
    // record lingers until the next reconcile, must not reappear. The
    // store branch keeps it by asking the disk one question per sibling.
    writeFile(fx.root, "note.md", "ours");
    const sib = await track(fx, "note.md", "Phone", 1_700_000_000_000);
    fs.rmSync(path.join(fx.root, sib));

    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries).toEqual([]);
  });

  it("a tracked sibling is listed ONCE, not twice", async () => {
    // Both branches can see a non-dot tracked sibling: the store lists
    // it, and the index scan would too. The fast branch drops tracked
    // hits so the row does not double up.
    writeFile(fx.root, "note.md", "ours");
    // The sibling is a non-dot root file, so Obsidian's index returns
    // it too — both branches really do see this one.
    const sib = await track(fx, "note.md", "Phone", 1_700_000_000_000);
    expect(fx.vault.getFiles().map((f) => f.path)).toContain(sib);

    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries.filter((e) => e.siblingPath === sib)).toHaveLength(1);
  });

  it("tracked rows sort beside synthetic ones, not at the wrong end", async () => {
    // The timestamp of a tracked row is derived from the SAME mtime its
    // filename is derived from. Take it from anywhere else and tracked
    // rows drift away from their synthetic twins in the list.
    writeFile(fx.root, "note.md", "ours");
    const older = await track(fx, "note.md", "Phone", 1_600_000_000_000);
    const newer = await track(fx, "note.md", "Tablet", 1_700_000_000_000);

    const { entries } = await findAllConflicts(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(entries.map((e) => e.siblingPath)).toEqual([newer, older]);
  });
});

describe("§24 + §4.3 — the gate and the badge are TRACKED-only", () => {
  let fx: ReturnType<typeof fixture>;

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
  });
  afterEach(() => cleanup(fx.root));

  it("a synthetic-only vault does not open the gate", async () => {
    // A synthetic conflict is a purely local echo of something already
    // resolved — GitHub knows nothing about it, so it carries no
    // cross-device consequence and must not block a sync.
    writeFile(fx.root, "note.md", "ours");
    writeFile(
      fx.root,
      siblingPathFor("note.md", "Phone", 1_700_000_000_000),
      "theirs",
    );
    expect(
      await pendingConflictSummary(
        fx.vault as unknown as import("obsidian").Vault,
        fx.store,
      ),
    ).toBeNull();
  });

  it("a tracked conflict in DOT-SPACE now opens it — the scan-derived gate could not see one", async () => {
    writeFile(fx.root, ".myconfig/note.md", "ours");
    await track(fx, ".myconfig/note.md", "Phone", 1_700_000_000_000);
    const summary = await pendingConflictSummary(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
    );
    expect(summary?.trackedPaths).toEqual([".myconfig/note.md"]);
    expect(summary?.trackedConflictCount).toBe(1);
  });
});

describe("§4.3.1 п.1 — the SLOW branch reaches dot-space the index cannot see", () => {
  let fx: ReturnType<typeof fixture>;
  // The walk without a matcher or links: targets walked, ordinary folders
  // entered, dot-folders not.
  const opts = { configDir: CONFIG_DIR, syncConfigDir: () => true, enterFolder: async (folder: string, isTarget: boolean) => isTarget || !folder.slice(folder.lastIndexOf("/") + 1).startsWith(".") };

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
  });
  afterEach(() => cleanup(fx.root));

  const scan = () =>
    syntheticFromDotSpace(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
      opts,
    );

  it("an orphan sibling inside an opted-in dot-dir is found", async () => {
    // Obsidian's index has no dot-paths, so the fast branch is blind
    // here — without this pass the user could never clear the leftover.
    writeFile(fx.root, ".gitignore", "!/.myconfig/\n");
    writeFile(fx.root, ".myconfig/note.md", "ours");
    const sib = siblingPathFor(".myconfig/note.md", "Phone", 1_700_000_000_000);
    writeFile(fx.root, sib, "theirs");

    // Confirm the premise rather than assuming it.
    expect(fx.vault.getFiles().map((f) => f.path)).not.toContain(sib);

    expect((await scan()).map((e) => e.siblingPath)).toEqual([sib]);
  });

  it("🔑 an orphan sibling of a ROOT DOT-FILE is found (not just dot-DIRS)", async () => {
    // Found 2026-09-27 by probe, confirmed against obsidian.asar: the
    // real indexer hides any path with a dotted segment
    //   function(e){for(;e;){if(basename(e).startsWith("."))return!0;
    //                        e=dirname(e)}return!1}
    // so a sibling of `<root>/.gitignore` is invisible to the fast
    // branch — and it is not inside any walk TARGET either, because the
    // root file is a `dotFiles` member, not a dot-directory. Nothing
    // scanned it. The owner's rule: EVERY conflict must be findable.
    //
    // `.gitignore` is the case that matters, since it is a structural
    // member of the opt-in set in every vault, and the §8.1 migration
    // deliberately raises a SYNTHETIC conflict on exactly this path.
    writeFile(fx.root, ".gitignore", ".*\n.*/\n!/.gitignore\n");
    const sib = siblingPathFor(
      ".gitignore",
      "Old gitignore files",
      1_700_000_000_000,
    );
    writeFile(fx.root, sib, "migrated rules\n");

    // Both premises stated, not assumed: the index cannot see it, and
    // it is not reachable as a dot-directory member either.
    expect(fx.vault.getFiles().map((f) => f.path)).not.toContain(sib);

    expect((await scan()).map((e) => e.siblingPath)).toEqual([sib]);
  });

  it("a TRACKED sibling of a root dot-file stays with the store branch", async () => {
    // The negative half. Without it, a fix that simply returned every
    // matching name would pass the test above while double-listing
    // every tracked root-dot-file conflict once the panel concatenates.
    writeFile(fx.root, ".gitignore", ".*\n!/.gitignore\n");
    await track(fx, ".gitignore", "Phone", 1_700_000_000_000);
    expect(await scan()).toEqual([]);
  });

  it("a dot-dir NOBODY opted into is not scanned", async () => {
    // Listing it would invite the user to act on something they cannot
    // resolve through sync anyway: the same walk boundaries as the
    // push side, deliberately.
    writeFile(fx.root, ".gitignore", "");
    writeFile(fx.root, ".secret/note.md", "ours");
    writeFile(
      fx.root,
      siblingPathFor(".secret/note.md", "Phone", 1_700_000_000_000),
      "theirs",
    );
    expect(await scan()).toEqual([]);
  });

  it("a TRACKED sibling in dot-space is left to the store branch", async () => {
    // It is listed either way; returning it from both would double the
    // row once the panel concatenates them.
    writeFile(fx.root, ".gitignore", "!/.myconfig/\n");
    writeFile(fx.root, ".myconfig/note.md", "ours");
    await track(fx, ".myconfig/note.md", "Phone", 1_700_000_000_000);
    expect(await scan()).toEqual([]);
  });

  it("configDir is scanned when the toggle is on, and not when it is off", async () => {
    writeFile(fx.root, ".gitignore", "");
    writeFile(fx.root, `${CONFIG_DIR}/app.json`, "{}");
    const sib = siblingPathFor(
      `${CONFIG_DIR}/app.json`,
      "Phone",
      1_700_000_000_000,
    );
    writeFile(fx.root, sib, "theirs");

    expect((await scan()).map((e) => e.siblingPath)).toEqual([sib]);
    expect(
      await syntheticFromDotSpace(
        fx.vault as unknown as import("obsidian").Vault,
        fx.store,
        { configDir: CONFIG_DIR, syncConfigDir: () => false, enterFolder: async (folder: string, isTarget: boolean) => isTarget || !folder.slice(folder.lastIndexOf("/") + 1).startsWith(".") },
      ),
    ).toEqual([]);
  });

  it("🔑 toggle off: a root rule naming a folder INSIDE configDir does not bring it back", async () => {
    // Without the switch the settings folder is out on this device; a
    // shared root rule must not open a corner of it to this list.
    writeFile(fx.root, ".gitignore", `!/${CONFIG_DIR}/.foo/\n`);
    writeFile(fx.root, `${CONFIG_DIR}/.foo/x.md`, "ours");
    const sib = siblingPathFor(`${CONFIG_DIR}/.foo/x.md`, "Phone", 1_700_000_000_000);
    writeFile(fx.root, sib, "theirs");
    expect(
      await syntheticFromDotSpace(fx.vault as unknown as import("obsidian").Vault, fx.store, {
        ...opts,
        syncConfigDir: () => false,
      }),
    ).toEqual([]);
  });

  it("a dot-folder inside a walked one is entered exactly when the Commit would enter it", async () => {
    // The list asks the Commit's own question (enterFolder), so a copy
    // in a dot-folder the rules bring back is findable, and one in a
    // dot-folder nobody brought back is not.
    writeFile(fx.root, ".gitignore", "!/.myconfig/\n");
    writeFile(fx.root, ".myconfig/.in/note.md", "ours");
    writeFile(fx.root, ".myconfig/.out/note.md", "ours");
    const sibIn = siblingPathFor(".myconfig/.in/note.md", "Phone", 1_700_000_000_000);
    const sibOut = siblingPathFor(".myconfig/.out/note.md", "Phone", 1_700_000_000_000);
    writeFile(fx.root, sibIn, "theirs");
    writeFile(fx.root, sibOut, "theirs");
    const asked: string[] = [];
    const found = await syntheticFromDotSpace(fx.vault as unknown as import("obsidian").Vault, fx.store, {
      ...opts,
      enterFolder: async (folder, isTarget) => {
        asked.push(folder);
        return isTarget || folder === ".myconfig/.in";
      },
    });
    expect(found.map((e) => e.siblingPath)).toEqual([sibIn]);
    // (each walk target is asked first: the settings folder too)
    expect(asked.sort()).toEqual([".myconfig", ".myconfig/.in", ".myconfig/.out", CONFIG_DIR].sort());
  });
});

describe("mergeDotSpaceFindings — the eventual list, N then N+1", () => {
  const at = (sibling: string, iso: string): ConflictEntry => ({
    basePath: "b.md",
    siblingPath: sibling,
    deviceLabel: "Phone",
    isoTimestamp: iso,
    kind: "synthetic",
  });

  it("appends what is new and reports how many", () => {
    const fast = [at("a-2026-01-02T00-00-00Z.md", "2026-01-02T00-00-00Z")];
    const slow = [at("b-2026-01-03T00-00-00Z.md", "2026-01-03T00-00-00Z")];
    const merged = mergeDotSpaceFindings(fast, slow);
    expect(merged.added).toBe(1);
    expect(merged.entries).toHaveLength(2);
  });

  it("a row the fast branch already showed is not added twice", () => {
    // The panel concatenates two independently-produced lists; without
    // a dedup on sibling path the same conflict would appear as two
    // rows and the user would not know which to open.
    const row = at("a-2026-01-02T00-00-00Z.md", "2026-01-02T00-00-00Z");
    const merged = mergeDotSpaceFindings([row], [{ ...row }]);
    expect(merged.added).toBe(0);
    expect(merged.entries).toHaveLength(1);
  });

  it("a late arrival lands where its timestamp puts it, not at the bottom", () => {
    const fast = [at("old-2026-01-01T00-00-00Z.md", "2026-01-01T00-00-00Z")];
    const slow = [at("new-2026-01-09T00-00-00Z.md", "2026-01-09T00-00-00Z")];
    expect(
      mergeDotSpaceFindings(fast, slow).entries.map((e) => e.isoTimestamp),
    ).toEqual(["2026-01-09T00-00-00Z", "2026-01-01T00-00-00Z"]);
  });

  it("nothing found → the very same array back (no needless repaint)", () => {
    const fast = [at("a-2026-01-02T00-00-00Z.md", "2026-01-02T00-00-00Z")];
    const merged = mergeDotSpaceFindings(fast, []);
    expect(merged.added).toBe(0);
    expect(merged.entries).toBe(fast);
  });
});

describe("§8.1.5a findGitignoreDisputes — the pre-sync gate's check", () => {
  let fx: ReturnType<typeof fixture>;
  const LABEL = "Old gitignore files";

  beforeEach(async () => {
    fx = fixture();
    await fx.store.load();
  });
  afterEach(() => cleanup(fx.root));

  const find = () =>
    findGitignoreDisputes(
      fx.vault as unknown as import("obsidian").Vault,
      fx.store,
      LABEL,
    );

  it("🔑 a dead link in the vault root does not stop the check: the proposal is still found", async () => {
    // Obsidian's own listing fails the whole root on a dead link, and a
    // failed check stops every Sync — for a link the plugin passes by.
    const sib = `.gitignore.conflict-from-${LABEL}-2026-09-27T10-00-00Z`;
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, sib, "proposed\n");
    fs.symlinkSync(path.join(fx.root, "nowhere"), path.join(fx.root, "dead.md"));
    const found = await find();
    expect(found.map((d) => d.basePath)).toEqual([".gitignore"]);
  });

  it("🔑 the migration proposal is found and marked as one", async () => {
    // It is a dot-file at the root, which neither the index nor the
    // dot-DIR walk can see — the gate must not depend on either.
    const sib = `.gitignore.conflict-from-${LABEL}-2026-09-27T10-00-00Z`;
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, sib, "proposed\n");
    const found = await find();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      basePath: ".gitignore",
      isMigrationProposal: true,
    });
  });

  it("🔑 an ORDINARY .gitignore conflict blocks too, proposal or not", async () => {
    // Wider than the migration on purpose: these rules decide what gets
    // synced at all, so a two-device dispute over the root file is no
    // safer than a pending migration.
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(
      fx.root,
      siblingPathFor(".gitignore", "Phone", 1_700_000_000_000),
      "theirs\n",
    );
    const found = await find();
    expect(found).toHaveLength(1);
    expect(found[0].isMigrationProposal).toBe(false);
  });

  it("a conflict on an ordinary FILE is not a .gitignore dispute", async () => {
    // Without this, the gate would block every sync that has any conflict
    // at all — which is §24's job, with its own "sync anyway" branch.
    writeFile(fx.root, "note.md", "ours");
    writeFile(
      fx.root,
      siblingPathFor("note.md", "Phone", 1_700_000_000_000),
      "theirs",
    );
    expect(await find()).toEqual([]);
  });

  it("a TRACKED .gitignore conflict is found from the store", async () => {
    // Tracked records are the store's, and their siblings may live where
    // no listing here would reach; the store is the source that always
    // sees them.
    writeFile(fx.root, ".gitignore", ".*\n");
    await track(fx, ".gitignore", "Phone", 1_700_000_000_000);
    const found = await find();
    expect(found.map((d) => d.basePath)).toEqual([".gitignore"]);
  });

  // Owner, 2026-10-24: `.gitignore` files under the config folder now get
  // ordinary conflicts; such a conflict blocks the sync exactly like the
  // root file's — "nothing new".
  it("🔑 a TRACKED conflict on .obsidian/.gitignore or a plugin's .gitignore blocks too", async () => {
    writeFile(fx.root, `${CONFIG_DIR}/.gitignore`, "plugins/*/*\n");
    await track(fx, `${CONFIG_DIR}/.gitignore`, "Phone", 1_700_000_000_000);
    fs.mkdirSync(path.join(fx.root, CONFIG_DIR, "plugins", "cmdr"), { recursive: true });
    writeFile(fx.root, `${CONFIG_DIR}/plugins/cmdr/.gitignore`, "*\n");
    await track(fx, `${CONFIG_DIR}/plugins/cmdr/.gitignore`, "Phone", 1_700_000_000_000);
    const found = await find();
    expect(found.map((d) => d.basePath).sort()).toEqual(
      [`${CONFIG_DIR}/.gitignore`, `${CONFIG_DIR}/plugins/cmdr/.gitignore`].sort(),
    );
  });

  it("a STAGED proposal is not yet a dispute", async () => {
    // Mid-write, not a conflict. Blocking on it would block during the
    // migration's own run.
    writeFile(
      fx.root,
      `.gitignore.conflict-from-${LABEL}-2026-09-27T10-00-00Z.ges-tmp`,
      "half\n",
    );
    expect(await find()).toEqual([]);
  });

  it("a clean vault reports nothing", async () => {
    writeFile(fx.root, ".gitignore", ".*\n");
    expect(await find()).toEqual([]);
  });
  // Owner, 2026-10-11: a conflict resolved through the file system — the
  // copy made byte-equal to the base — is no longer in force, so it must
  // not block. The gate blocks EVERY sync, and only a drain removes such a
  // copy: blocking on it would be a dead end.
  it("🔑 a TRACKED .gitignore copy made equal to the base is NOT a dispute", async () => {
    writeFile(fx.root, ".gitignore", ".*\n");
    const sib = await track(fx, ".gitignore", "Phone", 1_700_000_000_000);
    writeFile(fx.root, sib, ".*\n");
    expect(await find()).toEqual([]);
  });

  it("🔑 a SYNTHETIC .gitignore copy equal to the base is NOT a dispute", async () => {
    writeFile(fx.root, ".gitignore", ".*\n");
    writeFile(fx.root, siblingPathFor(".gitignore", "Phone", 1_700_000_000_000), ".*\n");
    expect(await find()).toEqual([]);
  });

  // The copies in the root folder that the ledger does not list. A check
  // of one that cannot finish is an error the gate must see — "could not
  // check" never reads as "no dispute" — exactly as for the copies the
  // ledger lists. The ledger is empty in every test here, so each throw
  // lands in the root folder's part.
  describe("a check of an unlisted copy that cannot finish is an error, never \"no dispute\"", () => {
    // Same size as the base, so telling them apart needs a read and a
    // fingerprint; OTHER differs in size, a dispute without a read.
    const SAME = siblingPathFor(".gitignore", "Phone", 1_700_000_000_000);
    const OTHER = siblingPathFor(".gitignore", "Laptop", 1_700_000_100_000);

    beforeEach(() => {
      writeFile(fx.root, ".gitignore", ".*\n");
      writeFile(fx.root, SAME, "ab\n");
    });

    type Adapter = Record<string, (...a: never[]) => Promise<unknown>>;
    // The mock's adapter is a fresh object per access: take one and hand
    // the function a vault that always answers with the wrapped one.
    const findWith = (
      wrap: (a: Adapter) => Partial<Adapter>,
      computeSha?: (bytes: ArrayBuffer) => Promise<string>,
    ) => {
      const real = fx.vault.adapter as unknown as Adapter;
      const adapter = { ...real, ...wrap(real) };
      return findGitignoreDisputes(
        { adapter } as unknown as import("obsidian").Vault,
        fx.store,
        LABEL,
        computeSha,
      );
    };
    const failing = (which: string, at: string, real: Adapter) =>
      (async (p: string) => {
        if (p === at) throw new Error(`${which} failed`);
        return (real[which] as (p: string) => Promise<unknown>)(p);
      }) as never;

    it("🔑 two copies, the first one's check fails → an error, not the second copy alone or nothing", async () => {
      writeFile(fx.root, OTHER, "something longer\n");
      await expect(
        findWith((real) => ({ readBinary: failing("readBinary", SAME, real) })),
      ).rejects.toThrow("readBinary failed");
    });

    it("the listing of the root folder fails → an error", async () => {
      // On the computer the root is listed with Node's readdir
      // (link-check.ts); make that fail.
      failListingAt(fx.root, [""]);
      try {
        await expect(find()).rejects.toThrow(/EACCES/);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("the copy's size cannot be read → an error", async () => {
      await expect(findWith((real) => ({ stat: failing("stat", SAME, real) }))).rejects.toThrow("stat failed");
    });

    it("the base's size cannot be read → an error", async () => {
      await expect(findWith((real) => ({ stat: failing("stat", ".gitignore", real) }))).rejects.toThrow("stat failed");
    });

    it("the copy cannot be read → an error", async () => {
      await expect(findWith((real) => ({ readBinary: failing("readBinary", SAME, real) }))).rejects.toThrow("readBinary failed");
    });

    it("the base cannot be read → an error", async () => {
      await expect(findWith((real) => ({ readBinary: failing("readBinary", ".gitignore", real) }))).rejects.toThrow("readBinary failed");
    });

    it("the fingerprint fails (the worker stopped by a reload, say) → an error", async () => {
      await expect(
        findWith(() => ({}), async () => {
          throw new Error("worker stopped");
        }),
      ).rejects.toThrow("worker stopped");
    });

    it("a copy that disappears between its size and its read → an error now; the next check finds nothing", async () => {
      await expect(
        findWith((real) => ({
          stat: (async (p: string) => {
            const st = await (real.stat as (p: string) => Promise<unknown>)(p);
            if (p === SAME) fs.rmSync(path.join(fx.root, SAME));
            return st;
          }) as never,
        })),
      ).rejects.toThrow(/ENOENT/);
      expect(await find()).toEqual([]);
    });

    // How it behaves today, pinned and put to the owner as a question: a
    // copy listed and gone before its size is read is counted as a
    // dispute, where a ledger copy that is gone is not.
    it("today: a copy listed but gone before its size is read is counted as a dispute", async () => {
      // On a phone, where the listing is Obsidian's own and can be made
      // to name a file that is no longer there.
      setMockPlatform("mobile");
      try {
        const GONE = siblingPathFor(".gitignore", "Tablet", 1_700_000_200_000);
        const found = await findWith((real) => ({
          list: (async (dir: string) => {
            const r = (await (real.list as (d: string) => Promise<{ files: string[]; folders: string[] }>)(dir));
            return { ...r, files: [...r.files, GONE] };
          }) as never,
        }));
        expect(found.map((d) => d.siblingPath).sort()).toEqual([GONE, SAME].sort());
      } finally {
        setMockPlatform("desktop");
      }
    });
  });

});
