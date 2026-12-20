// Sync2 integration helpers. Mirrors the legacy `helpers.ts` shape but
// constructs a Sync2Manager + dependencies instead of legacy SyncManager.
//
// Sync2 has no built-in bootstrap-from-remote; tests typically work
// against a freshly created branch with one well-known initial commit
// (default-branch HEAD), then drive the manager through edits. The
// `bootstrapSync2OnBranch` helper aligns the local snapshot store with
// the branch's current tree before the first syncAll, so the manager
// starts from a sane baseline.

import WorkerClient from "../../../../src/worker/worker-client";
import type { CancelSignal } from "../../../../src/cancel-signal";
import { mkdtempSync, rmSync } from "fs";
import * as os from "os";
import * as path from "path";
import type { Vault as ObsidianVault } from "obsidian";
import * as fs from "fs";
import {
  Vault as MockVault,
  TFile,
  recordedNotices,
  clearRecordedNotices,
} from "../../../../mock-obsidian";
import { AtomicWriteRecovery, restoreMissingFromBackup } from "../../../../src/sync2/atomic-write";
import { BASELINES_DIRNAME } from "../../../../src/sync2/file-baselines";
import { CONFLICTS_FILE } from "../../../../src/sync2/conflict-store-v2";
import BatchClaimer from "../../../../src/sync2/get-batch";
import { claimCurrentCopy, retireThisCopy, untilPreviousCopyStopped } from "../../../../src/sync2/live-drains";
import GithubClient from "../../../../src/github/client";
import Logger from "../../../../src/logger";
import GI, { whitelistedGitignoreDirs } from "../../../../src/gi";
import { Sync2Manager } from "../../../../src/sync2/sync2-manager";
import { engineConnection, engineIdentity } from "../../../../src/sync2/engine-connection";
import HotMetadataStore from "../../../../src/sync2/hot-metadata";
import { resetRuntimeState } from "../../../../src/sync2/reset";
import FileBaselinesStore from "../../../../src/sync2/file-baselines";
import ChangeDetector from "../../../../src/sync2/change-detector";
import GitignoreInvariants from "../../../../src/sync2/gitignore-invariants";
import GitignoreSeedStore from "../../../../src/sync2/gitignore-seeds";
import ConflictStoreV2 from "../../../../src/sync2/conflict-store-v2";
import BatchWriter from "../../../../src/sync2/batch-writer";
import BatchHistorySource from "../../../../src/sync2/batch-history-source";
import SyncStore from "../../../../src/sync2/sync-store";
import DrainJournal from "../../../../src/sync2/drain-journal";
import SiblingTx from "../../../../src/sync2/sibling-tx";
import { calculateGitBlobSHA } from "../../../../src/utils";
import { mergeText } from "../../../../src/sync2/three-way-merge";
import { buildSiblingFilePath } from "../../../../src/sync2/conflict-siblings";
import * as crypto from "crypto";
import { ConflictWatcher } from "../../../../src/sync2/conflict-watcher";
import { ConflictAnalyzer } from "../../../../src/sync2/conflict-analyzer";
import DeletedStore from "../../../../src/diff2/deleted-store";
import {
  GitHubSyncSettings,
  DEFAULT_SETTINGS,
} from "../../../../src/settings/settings";
import { requireEnv, RepoEnv } from "../../helpers";
import { autoMergeLimitBytes } from "../../../../src/settings/auto-merge-size";
import manifest from "../../../../manifest.json";

const SELF_PLUGIN_ID = manifest.id;
const CONFIG_DIR = ".obsidian";
// §5.11 — the version stamped into the managed sections' BEGIN markers
// here. PINNED, deliberately not `manifest.version`: these scenarios
// compare .gitignore BYTES against GitHub, and tying them to the real
// version would break every one of them on the next release.
export const HARNESS_PLUGIN_VERSION = "0.0.0-harness";

export interface Sync2ClientOpts {
  branch: string;
  env?: RepoEnv;
  vaultPath?: string;
  // When set, overrides the default vault-ownership rule
  // (`true` when vaultPath was auto-created, `false` when caller
  // supplied one). Lets disable/re-enable tests transfer ownership
  // from one client instance to its successor without losing the
  // rm-rf on cleanup. Defaults to `vaultPath === undefined`.
  ownsVaultPath?: boolean;
  consolidateCommits?: boolean;
  enableLogging?: boolean;
  // Per-device configDir gate. Defaults to true (matches the
  // production default in settings.ts) so existing tests keep
  // syncing configDir paths the way they did before the toggle
  // landed. I-series tests opt into false explicitly.
  syncConfigDir?: boolean;
  pushPluginsDataJson?: boolean;
  // Default `true` here for back-compat with existing C-series tests
  // that exercise normalization. Production default flipped to false
  // in DEFAULT_SETTINGS to avoid the "convergence push" surprise on
  // first adoption — tests that exercise that surprise (interrupted
  // adoption resume) should pass `autoCanonicalize: true` explicitly.
  autoCanonicalize?: boolean;
  // When set, the client takes the PRODUCTION HTTP path: a WorkerClient
  // carrying this signal (main-thread fetch with an AbortController under
  // Node), the same signal on the manager. Lets a test cancel a request
  // IN FLIGHT. Fault injectors (mock requestUrl) do not see these requests.
  cancelSignal?: CancelSignal;
}

export interface Sync2TestClient {
  vault: ObsidianVault;
  vaultPath: string;
  manager: Sync2Manager;
  hotMeta: HotMetadataStore;
  baselines: FileBaselinesStore;
  detector: ChangeDetector;
  // THE SWITCH: the new-format queue surfaces.
  batchWriter: BatchWriter;
  batchHistorySource: BatchHistorySource;
  // Read-only queue view (list/read over the new metafiles) — the
  // shape most scenario assertions need; a thin alias of
  // batchHistorySource so old `c.queue.list()` asserts keep working.
  queue: {
    list(): Promise<string[]>;
    read(
      id: string,
    ): Promise<{ id: string; createdAt: number; files: string[] }>;
  };
  syncStore: SyncStore;
  journal: DrainJournal;
  client: GithubClient;
  logger: Logger;
  // v2 conflicts.json — the drain writes it, the UI reads it.
  conflictStore: ConflictStoreV2;
  conflictWatcher: ConflictWatcher;
  // Always present in the integration fixture; n-series tests inspect
  // .trash state directly. Wired into Sync2Manager via trashHooks so
  // pull-delete capture (R3.4) + the three R3.5 cleanup layers fire
  // end-to-end. For tests that don't exercise trash, the store is
  // The re-platformed Deleted bin (§5.2.1) — exposed so a test can
  // inspect what a delete captured.
  deletedStore: DeletedStore;
  branch: string;
  // Live settings reference — same object the detector reads
  // through. I-series tests mutate fields here (e.g. syncConfigDir,
  // deviceLabel) between syncs and the next syncAll picks them up.
  settings: GitHubSyncSettings;
  // The managed .gitignore files' writer. The settings tab calls its
  // enforce() right after "Sync configs" or "Sync plugins data.json"
  // changes; a test that flips one does the same.
  invariants: GitignoreInvariants;
  // The production HTTP path's client (present with `cancelSignal`):
  // onunload terminates it (unloadAsObsidianWould).
  worker?: WorkerClient;
  cleanup(): void;
}

export async function createSync2Client(
  opts: Sync2ClientOpts,
): Promise<Sync2TestClient> {
  const { token, owner, repo } = opts.env ?? requireEnv();
  const ownsVaultPath =
    opts.ownsVaultPath ?? opts.vaultPath === undefined;
  const vaultPath =
    opts.vaultPath ??
    mkdtempSync(path.join(os.tmpdir(), "git-easy-sync-int-"));
  const vault = new MockVault(vaultPath) as unknown as ObsidianVault;
  inPlaceWritesAsObsidian(vault, vaultPath);

  // ── THE PLUGIN'S START, as main.ts initSync2 runs it (owner, 2026-11-25,
  // chapter 6). A client over an existing vault is the next session of the
  // plugin; the same start-up recovery runs here, in the same order
  // (pinned by tests/integration-fixture-order.test.ts):
  //   claim + wait for the older copy → restoreMissingFromBackup → stores →
  //   recoverStaleCommitClaims → ledger → AtomicWriteRecovery.sweep →
  //   copy-replacement recovery.
  // (The self-update bootloader and its settle are not composed here.)
  // Two plugin copies (chapter 6; owner, 2026-11-27): the place first, then
  // the wait — as main.ts onload's first lines. A client built from the same
  // module graph as an earlier one is the SAME copy (its claim changes
  // nothing); a test that wants two copies builds the second from a fresh
  // graph (vi.resetModules + import of this file).
  claimCurrentCopy();
  await untilPreviousCopyStopped();
  {
    const runtime = `${CONFIG_DIR}/plugins/${SELF_PLUGIN_ID}/.runtime`;
    await restoreMissingFromBackup(vault, {
      dirs: [`${runtime}/${BASELINES_DIRNAME}`],
      files: [`${runtime}/${CONFLICTS_FILE}`],
    });
  }

  const settings: GitHubSyncSettings = {
    ...DEFAULT_SETTINGS,
    githubToken: token,
    githubOwner: owner,
    githubRepo: repo,
    githubBranch: opts.branch,
    enableLogging: opts.enableLogging ?? false,
    syncStrategy: "manual",
    showStatusBarItem: false,
    showSyncRibbonButton: false,
    consolidateCommits: opts.consolidateCommits ?? false,
    pushPluginsDataJson: opts.pushPluginsDataJson ?? false,
    syncConfigDir: opts.syncConfigDir ?? true,
  };

  const logger = new Logger(vault, SELF_PLUGIN_ID, opts.enableLogging ?? false);
  const worker = opts.cancelSignal
    ? new WorkerClient({ cancelSignal: opts.cancelSignal })
    : undefined;
  // As the plugin builds it (main.ts initSync2): the engine addresses the
  // RECORDED repository, the fields only while nothing is recorded (owner,
  // 2026-11-21). hotMeta is created just below; nothing asks GitHub before.
  let hotMetaRef: HotMetadataStore | null = null;
  const engineSettings = engineConnection(settings, () => hotMetaRef?.getRemoteIdentity() ?? null);
  const client = new GithubClient(engineSettings, logger, worker);

  const hotMeta = new HotMetadataStore({
    vault,
    selfPluginId: SELF_PLUGIN_ID,
  });
  await hotMeta.load();
  hotMetaRef = hotMeta;
  const baselines = new FileBaselinesStore({
    vault,
    selfPluginId: SELF_PLUGIN_ID,
  });
  const gi = new GI(vaultPath, undefined, whitelistedGitignoreDirs(".obsidian"));
  const syncStore = new SyncStore({ vault, selfPluginId: SELF_PLUGIN_ID });
  const journal = new DrainJournal({ vault, selfPluginId: SELF_PLUGIN_ID });
  const batchWriter = new BatchWriter({
    workerClient: worker ?? new WorkerClient(),
    vault,
    selfPluginId: SELF_PLUGIN_ID,
    syncStore,
    autoCanonicalize: () => opts.autoCanonicalize ?? true,
    logger,
  });
  const batchHistorySource = new BatchHistorySource({
    vault,
    selfPluginId: SELF_PLUGIN_ID,
    syncStore,
  });
  // Detector's queue-dedup reads the manager's per-pass index —
  // same lazy-thunk wiring as production main.ts.
  let managerRef: Sync2Manager | null = null;
  let conflictAnalyzerRef: ConflictAnalyzer | undefined;
  const detector = new ChangeDetector({
    vault,
    hotMeta,
    baselines,
    gi,
    configDir: CONFIG_DIR,
    selfPluginId: SELF_PLUGIN_ID,
    vaultRoot: vaultPath,
    syncConfigDir: () => settings.syncConfigDir ?? true,
    pushPluginsDataJson: () => settings.pushPluginsDataJson ?? false,
    queue: {
      peekLatestPathSha: async (p: string) =>
        (await managerRef?.peekLatestPathSha(p)) ?? null,
      paths: async () => (await managerRef?.queuedPaths()) ?? [],
    },
    // COMMIT-PASS-PERF Крок 2 — production composition: the detector
    // stores proven blobs, with the SAME toggle getter as the writer.
    syncStore,
    autoCanonicalize: () => opts.autoCanonicalize ?? true,
    // Production composition: a conflicted base is compared with its
    // CONFLICT BRANCH version. Lazy — the store is built further down.
    conflictBaseSha: (p: string) => conflictAnalyzerRef?.conflictBaseShaFor(p),
  });
  // DOT-FILES §8.0 — the fixture MUST carry the same composition the
  // product has. An earlier shape of this fix was optional here, the
  // harness silently skipped it, and the live probe failed on both
  // scenarios; the dep is mandatory now so that cannot recur.
  const gitignoreSeeds = new GitignoreSeedStore({
    vault,
    selfPluginId: SELF_PLUGIN_ID,
  });
  await gitignoreSeeds.load();
  const invariants = new GitignoreInvariants({
    vault,
    configDir: CONFIG_DIR,
    selfPluginId: SELF_PLUGIN_ID,
    seeds: gitignoreSeeds,
    // Anomalies are not the subject here; surfacing them would only
    // add noise. A real reporter lives in main.ts (DOT-FILES §3.1.3).
    pushPluginsDataJson: () => settings.pushPluginsDataJson ?? false,
    syncConfigDir: () => settings.syncConfigDir ?? true,
    // The REAL matcher, not a stub. This is the same composition the
    // plugin builds, and a no-op here would recreate exactly the failure
    // the dep was made required to prevent (DOT-FILES §8.0's lesson:
    // "the integration harness builds its own composition and never
    // passed it"). The stale-parse window is 500 ms, so it only shows up
    // under timing — i.e. it would not fail loudly, it would flake.
    gi,
    onAnomaly: () => {},
    // §5.11 — the stamp this fixture writes into the BEGIN marker. A
    // fixed version, not the manifest's: these scenarios assert BYTES,
    // and reading the real version would make every expectation change
    // on the next release for no reason the test is about.
    pluginVersion: HARNESS_PLUGIN_VERSION,
  });

  // The Deleted bin — always wired into the fixture so a delete
  // captures exactly as it does in the product.
  const deletedStore = new DeletedStore({
    vault,
    selfPluginId: SELF_PLUGIN_ID,
    syncStore,
  });
  await deletedStore.load();
  await deletedStore.reconcile();
  await new BatchClaimer({ vault, selfPluginId: SELF_PLUGIN_ID, syncStore, logger }).recoverStaleCommitClaims();
  // ConflictAnalyzer + counter-only ConflictWatcher. The watcher's
  // only side effect is `counter.invalidate()` on relevant vault
  // events. Production main.ts wires identically.
  // Phase 5.5 step 3b: counter + watcher read the V2 store (same as
  // production main.ts). The old engine keeps writing v1 until THE
  // SWITCH, so during the interim these surfaces see drain-born
  // conflicts as synthetic-only — mirrored deliberately.
  const conflictStoreV2 = new ConflictStoreV2({
    vault,
    selfPluginId: SELF_PLUGIN_ID,
  });
  await conflictStoreV2.load();
  const siblingTx = new SiblingTx({
    vault,
    selfPluginId: SELF_PLUGIN_ID,
    store: conflictStoreV2,
    computeSha: calculateGitBlobSHA,
    generateGuid: () => crypto.randomUUID(),
  });
  await new AtomicWriteRecovery(vault, baselines).sweep();
  await siblingTx.recoverIfNeeded();
  const conflictAnalyzer = new ConflictAnalyzer({
    vault,
    store: conflictStoreV2,
  });
  const conflictWatcher = new ConflictWatcher({
    vault,
    store: conflictStoreV2,
    analyzer: conflictAnalyzer,
  });
  conflictWatcher.start();

  conflictAnalyzerRef = conflictAnalyzer;
  const manager = new Sync2Manager({
    // As the plugin wires them (main.ts): the identity the engine works
    // against — the record while one exists — and GitHub's confirmation
    // before a first one is recorded (owner, 2026-11-17, variant "в").
    remoteIdentity: () => engineIdentity(engineSettings),
    repoExists: (o: { retry: boolean }) => client.repoExists(o),
    conflictAnalyzer,
    cancelSignal: opts.cancelSignal,
    vault,
    selfPluginId: SELF_PLUGIN_ID,
    configDir: CONFIG_DIR,
    client,
    // Main-thread implementations — the integration harness has no
    // Web Worker runtime; these are byte-identical to the worker ops.
    worker: {
      computeGitBlobSHA: calculateGitBlobSHA,
      decodeBase64: async (b64: string) =>
        Uint8Array.from(Buffer.from(b64, "base64")).buffer as ArrayBuffer,
      mergeText: async (o, b, t) => mergeText(o, b, t),
    },
    hotMeta,
    baselines,
    detector,
    batchWriter,
    syncStore,
    journal,
    conflictStore: conflictStoreV2,
    siblingTx,
    logger,
    invariants,
    gitignoreSeeds,
    isSyncable: (p, scope) => detector.checkSyncable(p, scope),
    heldBy: (p, scope) => detector.heldBy(p, scope),
    linkHolding: (p, scope) => detector.linkHolding(p, scope),
    mainBranch: () => engineSettings.githubBranch,
    // Pass through live getter so I-series tests can mutate
    // `settings.deviceLabel` between syncs and the next push picks
    // up the new value.
    deviceLabel: () => settings.deviceLabel ?? "sync2-int-test",
    maxAutoMergeFileSize: () => autoMergeLimitBytes(settings),
    accumulateOfflineSyncs: () => opts.consolidateCommits ?? false,
    autoCanonicalize: () => opts.autoCanonicalize ?? true,
    tokenExpired: async () => false,
    trashHooks: {
      captureForDelete: async (p: string) => {
        await deletedStore.captureForDelete(p);
      },
    },
    deletedBin: {
      referencedShas: () => deletedStore.referencedShas(),
      pruneBefore: (iso: string) => deletedStore.pruneBefore(iso),
    },
    // POSIX-flavoured rename via mock-obsidian's adapter — no wiki-link
    // updates (no real `app.fileManager`), but adequate for integration
    // tests that just need the file to move.
    renameFile: async (oldPath: string, newPath: string): Promise<void> => {
      if (await vault.adapter.exists(newPath)) {
        await vault.adapter.remove(newPath);
      }
      await vault.adapter.rename(oldPath, newPath);
    },
  });
  managerRef = manager;

  return {
    vault,
    vaultPath,
    manager,
    hotMeta,
    baselines,
    detector,
    batchWriter,
    batchHistorySource,
    queue: {
      list: () => batchHistorySource.list(),
      read: (id: string) => batchHistorySource.read(id),
    },
    syncStore,
    journal,
    client,
    logger,
    conflictStore: conflictStoreV2,
    conflictWatcher,
    deletedStore,
    branch: opts.branch,
    settings,
    invariants,
    worker,
    cleanup() {
      conflictWatcher.stop();
      if (!ownsVaultPath) return;
      try {
        rmSync(vaultPath, { recursive: true, force: true });
      } catch {}
    },
  };
}

// How ONE user sync is driven (owner, 2026-10-12). The plugin offers two
// shapes and the suites used to know only the first:
//   "sync"  — [Sync] with "Sync starts with commit" ON: syncAll (commit, then
//             drain, inside one call);
//   "split" — the [Commit] button, then [Sync] with the toggle OFF:
//             commitOnly, then resumeQueue (a standalone drain).
// The same scenario must hold in both. INT_SYNC_MODE picks it for a whole
// run (`pnpm test:integration:split`), so every test that syncs through
// this helper runs in both shapes without a line changed.
export type IntSyncMode = "sync" | "split";
export function intSyncMode(): IntSyncMode {
  return process.env.INT_SYNC_MODE === "split" ? "split" : "sync";
}

// The "Repository settings changed" window's [Reset and continue], as the
// plugin runs it (main.ts resetKeepingSettings): the manager's hold, the
// wipe of .runtime/, the stores re-read — and the settings left as typed.
// With nothing recorded afterwards, the next sync takes the fields, confirms
// them and records them. (Owner, 2026-11-21: the only way to another
// repository or branch.)
export async function resetKeepingSettings(c: Sync2TestClient): Promise<void> {
  const outcome = await resetRuntimeState(
    {
      vault: c.vault,
      selfPluginId: SELF_PLUGIN_ID,
      cancelDrain: () => c.manager.cancelDrain(),
      isDrainRunning: () => c.manager.isDrainRunning(),
      holdForReset: () => c.manager.holdForReset(),
      releaseResetHold: () => c.manager.releaseResetHold(),
      isIdleForReset: () => c.manager.isIdleForReset(),
      reinitStores: async () => {
        await c.hotMeta.load();
        await c.baselines.clear();
        await c.deletedStore.load();
        await c.conflictStore.load();
      },
    },
    { keepSettings: true },
  );
  if (outcome !== "done") throw new Error(`reset (keeping settings): ${outcome}`);
}

// As Obsidian (owner, 2026-11-25, chapter 6): a file the vault INDEXES is
// a TFile, so atomicWriteFile takes its in-place path (modifyBinary) as in
// the product. Obsidian 1.14.5 indexes no path with a segment starting
// with "." (`.obsidian/…`, `.gitignore`), so those stay on the rename
// strategy — as they do on a device. Read from the running asar.
function inPlaceWritesAsObsidian(vault: ObsidianVault, root: string): void {
  const v = vault as unknown as {
    getAbstractFileByPath: (p: string) => unknown;
    modifyBinary: (f: { path: string }, b: ArrayBuffer) => Promise<void>;
  };
  v.getAbstractFileByPath = (p: string) => {
    if (p.split("/").some((seg) => seg.startsWith("."))) return null;
    const abs = path.join(root, p);
    return fs.existsSync(abs) && fs.statSync(abs).isFile() ? new TFile(p) : null;
  };
  v.modifyBinary = async (f, b) => vault.adapter.writeBinary(f.path, b);
}

// Every atomic write in the vault cleans up after itself: a sync that ended
// well leaves no NEW staging file (*.ges-tmp*, *.ges-bak*) and no in-place
// marker (.<name>.ges-tmp.) anywhere (owner, 2026-11-25). New ones only —
// a scenario may plant such a name itself (S1 checks it never travels).
export function stagingLeftovers(vaultPath: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(vaultPath, rel), { withFileTypes: true })) {
      const p = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (e.name.includes(".ges-tmp") || e.name.includes(".ges-bak")) out.push(p);
    }
  };
  walk("");
  return out;
}

// Obsidian switching the plugin off, as main.ts onunload stops the engine —
// in its order (pinned by tests/integration-fixture-order.test.ts): the
// place given up first, the drain cancelled, the worker client terminated.
// NOT awaited by Obsidian: the old copy's code runs on until its next await
// fails. Call it on the client of the copy being switched off; a test that
// then starts the next copy builds it from a fresh module graph.
export function unloadAsObsidianWould(c: Sync2TestClient): void {
  retireThisCopy();
  c.manager.cancelDrain();
  c.worker?.terminate();
  c.conflictWatcher.stop();
}

// A process KILL between two clients over one vault: a drain or a write left
// hanging still counts itself on the global object (live-drains.ts), and the
// killed copy still holds the current-copy place — a real kill would reset
// all of it, the next session starts from nothing.
export function forgetLiveDrainsAsAKillWould(): void {
  for (const k of [
    "git-easy-sync.drains-in-flight",
    "git-easy-sync.atomic-writes-in-flight",
    "git-easy-sync.batch-writes-in-flight",
    "git-easy-sync.current-copy",
  ]) {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for(k)];
  }
}

export async function sync2AllAndAssertNoErrors(
  c: Sync2TestClient,
): Promise<void> {
  clearRecordedNotices();
  const planted = new Set(stagingLeftovers(c.vaultPath));
  if (intSyncMode() === "split") {
    await c.manager.commitOnly();
    await c.manager.resumeQueue();
  } else {
    await c.manager.syncAll();
  }
  const errors = recordedNotices
    .map((n) => n.message)
    .filter((m) => m.toLowerCase().includes("error"));
  if (errors.length > 0) {
    throw new Error(`syncAll errors: ${errors.join("; ")}`);
  }
  const left = stagingLeftovers(c.vaultPath).filter((p) => !planted.has(p));
  if (left.length > 0) {
    throw new Error(`staging files left after a sync: ${left.join(", ")}`);
  }
}

// ── v2 conflict-test helpers (THE SWITCH M-pass) ─────────────────────
//
// (reconcileConflictsForTest is GONE, 2026-10-12: it ran the drain's
// reconcile and saved conflicts.json before a sync — a step production no
// longer has anywhere outside the drain (owner: conflicts.json is the
// drain's ledger). Calling it hid the double-sync defect; a test that needs
// the drain's verdict must run a sync.)

// Derived on-disk sibling names for a base path's tracked siblings
// (v2 keeps FileInfo rows; the disk name is derived, not stored).
export function trackedSiblingPathsFor(
  c: Sync2TestClient,
  basePath: string,
): string[] {
  const entry = c.conflictStore.getCachedState().entries.get(basePath);
  if (!entry) return [];
  return entry.siblings.map((s) =>
    buildSiblingFilePath(basePath, s.timeLabel ?? 0, s.deviceLabel),
  );
}

// "How many conflict entries live in the store" — the v1 getAll()
// length analog for no-conflicts asserts.
export function conflictEntryCount(c: Sync2TestClient): number {
  return c.conflictStore.getCachedState().entries.size;
}
