// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// Sync2Manager — THE SWITCH shell (Phase 5.5 step 4). The old
// ~4100-line engine (its own drain, pull, tree builder, conflict
// machinery) died here; what remains is the thin composition the UI
// talks to:
//
//   syncAll     = invariants → filename sanitize → COMMIT PASS
//                 (R3a singleton, SYNC2-FIX §6 «дзвоник») → drainOnce
//   commitOnly  = the commit pass alone (the [Commit] ribbon path)
//   commitFile  = one-path commit pass (active-tab command)
//   resumeQueue = drain only (onload pulse, commit-off interval tick, split mode)
//
// The engine itself is drainOnce (drain.ts) composed by buildDrainDeps
// (drain-deps.ts) — this class owns only session-scoped state: the
// `running` re-entrancy flag (H3 pin: concurrent syncs collapse), the
// R3a commit singleton, the §7.10 MainHeadGuard, the DrainStatus
// channel the Settings tab subscribes to, and the queue-sha index the
// change-detector's dedup reads through `peekLatestPathSha`.
//
// Also here: reconcileRemoteIdentity — a change of owner / repository /
// branch in Settings clears the old repository's records, but only after
// GitHub confirmed the new one exists (owner, 2026-11-17); every Commit,
// Sync and drain passes it.
//
// Deliberately ABSENT (each by a recorded decision):
// - bootstrapFromRemote / bootstrapIfNeeded — cold start is discovery
//   with base=null (MASTER-PLAN §6.4/§6.6); an empty repository is
//   seeded by the drain through the Contents API, a new branch in a
//   non-empty one is a parentless commit (drain.ts, "No head of main").
// - pull-side sanitize + pending-deletions — the vault-step writes
//   the canonical name; the honest baseline completes the remote
//   rename via the next findChanges (THE SWITCH п.3).
// - recoverPushInflight — the drain journal is the crash story now.
// - the 300 ms commit→drain delay — commit↔drain is the R3b
//   writer↔claimer Peterson protocol.

import type { CancelSignal } from "../cancel-signal";
import { type Vault } from "obsidian";
import { drainOnce, DrainResult, DrainProgress, sweepSyncStore } from "./drain";
import {
  buildDrainDeps,
  BuildDrainDepsArgs,
  DrainGithubClient,
  MainHeadGuard,
} from "./drain-deps";
import BatchWriter, { MAX_BATCH_ENTRIES } from "./batch-writer";
import { buildQueueShaIndex, QueueShaIndex } from "./queue-sha-index";
import { QUEUE_DIRNAME } from "./batch-metafile";
import ChangeDetector, { type ScanPlan, type ScanScope } from "./change-detector";
import { FileChange } from "./types";
import SyncStore, { PIN_OWNER_COMMIT } from "./sync-store";
import DrainJournal from "./drain-journal";
import ConflictStoreV2 from "./conflict-store-v2";
import SiblingTx from "./sibling-tx";
import HotMetadataStore from "./hot-metadata";
import FileBaselinesStore from "./file-baselines";
import { freeNameFor, needsSanitization, sanitizeFilename } from "./cross-platform";
import { ensureParentDir } from "./vault-file-reader";
import { GITKEEP_SHA as EMPTY_BLOB_SHA, GITKEEP_TRUNCATED, isGitkeep } from "./text-normalize";
import FolderJournal from "./folder-journal";
import { scanFolders } from "./folder-scan";
import { planGitkeeps } from "./gitkeep-plan";
import { isOrdinaryFolderGitkeep } from "./change-detector";
import { DELETED_SHA_HASH } from "./discovery";
import { AuthError, BranchMissingError, CancelledError, IdentityUnverifiedError, NetworkError, PluginDataDamagedError, PushesRacingError, RateLimitError, RepositoryMismatchError, UnknownRepoError } from "../errors";
import { writeNetworkErrorMark, type SyncFailureKind } from "./network-boundary";
import type { TrashHooks } from "./trash-hooks";
import { normalizePath } from "obsidian";
import { clearProgress, progressFilePath, replayProgress } from "./vault-step-progress";
import { enterDrain, isRetiredCopy, leaveDrain, refuseIfRetired } from "./live-drains";
import { isLinkOnDisk, listFolder } from "./link-check";

// ── DrainStatus (unchanged shape — the Settings tab renders it) ─────

export interface DrainStatus {
  state: "idle" | "running" | "cancelling";
  // ms-since-epoch when the current drain started; null when idle.
  startedAt: number | null;
  // Current file path within the active batch, or null.
  currentPath: string | null;
  // Counters for the per-file "N of M" line.
  totalFiles: number;
  currentFile: number;
  // §II.16 — the full two-counter snapshot behind the user-facing
  // notice. null until the drain reports for the first time (the
  // commit pass runs before it, and the notice may already be up).
  progress: DrainProgress | null;
  // Last error surfaced by drain (most recent); `isAuthError` drives
  // the Settings token-help box. Cleared by the next successful drain.
  lastError: {
    message: string;
    whenMs: number;
    isAuthError: boolean;
  } | null;
}

export interface Sync2Logger {
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export interface Sync2ManagerDeps {
  // ONE cancel signal shared with the WorkerClient (requests in flight) and
  // the retry loops (owner, 2026-10-11). cancelDrain() fires it; every
  // drain re-arms it. Optional for test compositions.
  cancelSignal?: CancelSignal;
  vault: Vault;
  selfPluginId: string;
  configDir: string;
  client: DrainGithubClient;
  worker: {
    computeGitBlobSHA(bytes: ArrayBuffer): Promise<string>;
    decodeBase64(b64: string): Promise<ArrayBuffer>;
    mergeText(
      ours: string,
      base: string,
      theirs: string,
    ): Promise<
      | { kind: "clean"; content: string }
      | { kind: "conflict"; conflictMarkedContent: string }
    >;
  };
  hotMeta: HotMetadataStore;
  baselines: FileBaselinesStore;
  detector: ChangeDetector;
  batchWriter: BatchWriter;
  // The start-up repair of a batch a commit left half-written (the claimer's
  // recoverStaleCommitClaims). Also run by a commit pass that THROWS, inside
  // its own section, so its `.attempted-commit` claim never outlives it
  // (H6, 2026-11-20).
  recoverStaleCommitClaims?: () => Promise<void>;
  syncStore: SyncStore;
  journal: DrainJournal;
  conflictStore: ConflictStoreV2;
  // The ONE module that decides which tracked conflicts are still in force
  // (owner, 2026-10-12). The commit pass refreshes it before detecting.
  conflictAnalyzer?: { refresh(): Promise<void> };
  siblingTx: SiblingTx;
  invariants?: { enforce(): Promise<void> } | null;
  // DOT-FILES §8.0 — read-only view for the engine: "is this managed
  // .gitignore currently byte-identical to what we seeded?".
  // REQUIRED here, on purpose. It stays optional one level down (the
  // engine treats absence as "rule does not fire", which the drain
  // unit suites want), but the COMPOSITION must not be able to forget
  // it: that exact mistake made the first shape of this fix inert
  // outside main.ts, twice in one day, and only a live probe caught it.
  gitignoreSeeds: { matches(path: string, sha: string | null): boolean };
  // The Deleted bin's engine-facing surface (§5.2.1). Optional:
  // absence means "no bin wired", never "nothing to protect".
  //   referencedShas — sweep source №5 (pending captures + held ones)
  //   pruneBefore    — the retention backstop, drain-end on success
  deletedBin?: {
    referencedShas(): Set<string>;
    pruneBefore(beforeIso: string): Promise<void>;
  };
  // The versions open History tabs hold in sync_store (TODO 63) — a
  // sweep source. Optional: absent means "no History cache wired".
  historyReferencedShas?: () => Promise<Set<string>>;
  // Discovery's remote-path filter (async-capable — gitignore walks),
  // asked with the running drain's own scope (ChangeDetector.beginScan).
  isSyncable(path: string, scope: ScanScope | null): boolean | Promise<boolean>;
  // The link that keeps a path out (ChangeDetector.heldBy), asked with the
  // same scope: what the drain writes down for the re-ask
  // (docs/tasks/LINKS.md, section 7, step 1).
  heldBy(path: string, scope: ScanScope | null): Promise<string | null>;
  // The link alone (ChangeDetector.linkHolding): is a written-down link
  // still there?
  linkHolding(path: string, scope: ScanScope | null): Promise<string | null>;
  mainBranch(): string;
  deviceLabel(): string;
  gitAuthor?: () => { name: string; email: string } | null;
  maxAutoMergeFileSize(): number;
  // true → a commit folds into the queue tail (offline-accumulate).
  accumulateOfflineSyncs(): boolean;
  // autoCanonicalizeTextFiles — the pull-side half (the commit side
  // lives in BatchWriter); both must read the SAME setting.
  autoCanonicalize?: () => boolean;
  tokenExpired(): Promise<boolean>;
  // §35 latch setter — fired when a drain ends "token-expired".
  onTokenExpired?(status: 401 | 403): void;
  trashHooks?: TrashHooks | null;
  // After every drain that ended ok (owner, 2026-11-21): main.ts copies
  // data.json into .runtime/ — the last WORKING connection's settings
  // (settings-copy.ts). A failure is logged; the drain stays ok.
  afterSuccessfulDrain?: () => Promise<void>;
  // Obsidian-aware rename for the local filename sanitize pass.
  renameFile?: (oldPath: string, newPath: string) => Promise<void>;
  // (owner, repo, branch) the engine works against: the recorded
  // identity while one exists, else the Settings fields (main.ts,
  // engine-connection.ts; owner, 2026-11-21). Compared at the start of
  // every commit pass and Sync against what the metadata was built
  // against — see `reconcileRemoteIdentity`.
  remoteIdentity?(): { owner: string; repo: string; branch: string };
  // Does the repository in Settings exist? (owner, 2026-11-17, variant
  // "в"): asked before the device records or changes which repository
  // it syncs with — never otherwise. `retry: false` for a Commit (one
  // attempt), true for a Sync. Absent (unit tests) = not asked.
  repoExists?(opts: { retry: boolean }): Promise<boolean>;
  // ⚠️ Fires the INSTANT a commit begins — before `enforce()`, before
  // the scan, before anything can be known (owner, 2026-10-03). There
  // is no number yet and inventing one would be a lie; the point is
  // only "your click registered". Every commit path goes through
  // `runCommitPass`, so one hook covers syncAll, commitOnly and
  // commitFile alike.
  //
  // 📌 It replaced `onCommitCounted` (fired after the scan): measured
  // on desktop the scan is 0.12 s at 2k files and 0.71 s at 20k, but
  // `p6` records a full walk at 10-22 s on Android — so "after the
  // count" is early enough on a laptop and nowhere near it on a phone.
  //
  // `fullScan`: false for a single-file commit — quick by nature, so
  // the notice layer opens nothing for it.
  onCommitStarted?(fullScan: boolean): void;
  // ⚠️ THE CLOSING HALF, and it must be unconditional because the
  // opening one is. Fires from a `finally` around the WHOLE commit
  // pass, so it covers the paths that produce no result at all:
  //   • the R3a bell — a trigger landing mid-pass returns 0 immediately;
  //   • no local changes WITH a non-empty queue inside a sync — the
  //     notice layer stays silent there, since the drain is about to
  //     speak (see onNoLocalChanges).
  // Field report 2026-10-03: "Committing…" hung on screen after "Sync
  // done" and stayed until the next sync, because the section had been
  // opened by a call that always happens and closed by calls that
  // sometimes do.
  onCommitFinished?(): void;
  // COMMIT-PASS-PERF 3c (spec §3.1) — ONE counter for stages 2 and 3
  // of a full-scan commit. onCommitPlan: stage 1 is done, nothing has
  // been read; `total` = M = candidates + deletions. onCommitChecked:
  // `done` of `total` — every stage-2 check counts whatever its outcome,
  // then stage 3's deletions as their batches land.
  onCommitPlan?(plan: ScanPlan, total: number): void;
  onCommitChecked?(done: number, total: number): void;
  onLocalCommitted?(filesCount: number): void;
  // The scan found nothing. `queued`: older batches are still waiting
  // in the queue. Whether to SAY "Nothing to commit" is the notice
  // layer's call (owner, 2026-10-05): inside a sync with batches queued
  // it stays quiet — the drain is about to send them; a STANDALONE
  // commit always says it, because it speaks only for that one call.
  onNoLocalChanges?(queued: boolean): void;
  // COMMIT-PASS-PERF 3a: the forecast statistics (commit-stats.ts) —
  // summarised into the commit-timing line and flushed after each pass.
  // Optional and cosmetic: a failed flush is a warning, never an error.
  commitStats?: {
    summary(): Record<string, unknown>;
    flush(): Promise<void>;
  };
  // §II.16 — the whole user-visible operation began. Paired with
  // onSyncCompleted; main.ts arms the 2 s progress timer here, so the
  // wait is measured from the CLICK, not from the drain (a slow commit
  // pass is silence too).
  onSyncStarted?(): void;
  onSyncCompleted?(summary: {
    // Paths this operation's drains really changed on the server, and
    // paths really written to / removed from the vault (see
    // sentThisSync / receivedThisSync) — not the commit pass's count.
    pushedFiles: number;
    pulledFiles: number;
    // Plugins whose files this operation changed — ALL of them, enabled
    // or not (owner, 2026-10-05) — and those it removed (manifest.json
    // deleted). For the summary's plugin lines.
    pluginsUpdated: number;
    pluginsRemoved: number;
    // TRACKED conflicts only, counted in PATHS — the unit the user's
    // wording means ("files in conflict"), the same unit as the badge.
    // Synthetic siblings are a diff2 concern and never a drain one
    // (§III). The source differs: this counts the ledger's entries, the
    // badge (ConflictAnalyzer) only those with a live copy on disk, so a
    // copy resolved by hand counts here until the drain prunes it.
    conflicts: number;
    // False when the operation ended by throwing OR was cancelled —
    // the summary notice must not claim success over either.
    ok: boolean;
    // Distinguishes the two: a cancel is a user decision and gets its
    // own confirmation, an error already has its own notice.
    cancelled: boolean;
  }): void;
  onQueueDepthChanged?(depth: number): void;
  // Mobile auto-reload: plugin ids whose files the Vault-step touched.
  onPluginsAffected?(pluginIds: string[]): void;
  // Zero-byte restore guard surfaced a recovery (never silent).
  onZeroByteRestored?(path: string): void;
  // A conflict was CANCELLED because its content is gone from the repo.
  // The same "never silent" contract as the line above, and the only
  // vault-step failure the user hears about (owner's rule, 2026-10-02:
  // log what the next sync will retry, tell them what it will not).
  onConflictCancelled?(path: string): void;
  // The drain's "message" (owner, 2026-10-09): it touched a conflict —
  // born, folded, replaced, appended, cancelled, or the conflict branch
  // finalized. The Diff Panel reloads on it: it otherwise reloaded only
  // when the conflict COUNT changed, and a REPLACED conflict copy keeps
  // the count, so the panel held a file name that was gone.
  onConflictsTouched?(): void;
  // The drain REPLACED a conflict copy: forget the OLD one at once (its
  // editor tabs, its diff2-autosave dir — owner, 2026-10-09). Passed
  // straight to the drain (DrainDeps.onConflictCopyReplaced).
  onConflictCopyReplaced?(path: string, oldSiblingPath: string): Promise<void>;
  logger: Sync2Logger;
  now?: () => number;
  // Test seam — the shell's unit suite fakes the engine.
  drainFn?: typeof drainOnce;
}

// Timing values in logs: one decimal is plenty and keeps lines short.
const round1 = (n: number): number => Math.round(n * 10) / 10;

export class Sync2Manager {
  private readonly deps: Sync2ManagerDeps;
  private readonly now: () => number;
  private readonly headGuard: MainHeadGuard;

  // Drain re-entrancy (H3 pin): concurrent syncAll/resumeQueue calls
  // collapse into the one running drain.
  private running = false;
  // §II.19 — a commit-pass replay of the progress log in flight; the
  // drain waits for it, so no drain appends while a replay deletes.
  private progressReplay: Promise<void> | null = null;
  // The standalone sync_store sweep in flight (TODO 63, owner
  // 2026-11-14) — see sweepStore().
  private standaloneSweep: Promise<void> | null = null;
  private abortRequested = false;

  // R3a — commit is a SINGLETON with a coalescing bell (SYNC2-FIX §6):
  // a trigger during a pass rings the bell; the runner loops while it
  // rings. On error: release, surface, NO auto-restart (I6).
  // The bell carries a TARGET: §6's no-lost-signal proof assumes every
  // re-loop rescans the caller's scope — a single-file runner re-
  // looping its own file would swallow a coalesced FULL-scan (or
  // other-file) request, so any target mismatch escalates the next
  // loop to a full findChanges (null).
  private commitInProgress = false;
  private restartCommit = false;
  private currentCommitTarget: string | null = null;
  private bellTarget: string | null | undefined = undefined;

  // findChanges dedup reference over the queue metafiles — rebuilt at
  // the start of every commit pass, lazily on first out-of-pass read.
  private queueIndex: QueueShaIndex | null = null;
  // GITKEEP I11-I14: the folders worth a look at the next commit — in
  // memory only, rebuilt by the start scan after a restart.
  private readonly folderJournal = new FolderJournal();
  // GITKEEP I25a: .gitkeep paths the running drain has removed; the
  // commit does not put one back there while the drain runs. Cleared
  // when the drain returns.
  private readonly gitkeepsBeingRemoved = new Set<string>();

  // The "N sent, M received" of the sync summary — what the drains of
  // THIS user-visible operation really changed (owner, 2026-10-05).
  // Sent = paths the drain confirmed on the main branch (drainOnce's
  // `pushedPaths`); received = paths written to or removed from the
  // vault, plus our own plugin's staged self-update. Sets: one path is
  // one file however many drains or batches touched it. NOT the commit
  // pass's count — that one counts entries queued, and on a fresh device
  // it said "19 sent" for one file actually changed on the server.
  private sentThisSync = new Set<string>();
  private receivedThisSync = new Set<string>();
  // Plugin id → what the drains of this operation did to it, last word
  // wins (a plugin removed and then re-added within one sync is updated).
  private pluginsThisSync = new Map<string, "updated" | "removed">();

  // A cancelled drain returns NORMALLY (it is not an error), so without
  // this the closing summary would cheerfully announce "Sync done" over
  // a sync the user just stopped.
  private lastDrainWasCancelled = false;
  // Did the last drain FAIL (it threw)? The idle transition is emitted in
  // the drain's finally, BEFORE the error reaches the caller, so the UI's
  // drain-idle handler asks this to not say "Sync done" over a failure
  // (owner, 2026-11-14). Pessimistic: set at the start, cleared only by an
  // "ok" or a cancel — any throw on the way leaves it set.
  private lastDrainFailed = false;

  private drainStatus: DrainStatus = {
    state: "idle",
    startedAt: null,
    currentPath: null,
    progress: null,
    totalFiles: 0,
    currentFile: 0,
    lastError: null,
  };
  private drainStatusListeners: Array<(s: DrainStatus) => void> = [];

  constructor(deps: Sync2ManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.headGuard = new MainHeadGuard({ logger: deps.logger });
  }

  // ── public surface ─────────────────────────────────────────────────

  // §II.16 — tracked conflict PATHS, read after the drain has run
  // process_conflicts (which prunes records whose sibling files are
  // gone), so this is the settled number, not a mid-flight one.
  private trackedConflictPaths(): number {
    try {
      return this.deps.conflictStore.getCachedState().entries.size;
    } catch {
      return 0;
    }
  }

  // ⚠️ THE SNAPSHOT MUST DIE AT THE *SYNC* START, NOT THE DRAIN START.
  //
  // `drain()` already clears the snapshot (`progress: null`) — but
  // main.ts arms the 2 s progress timer at `onSyncStarted`, deliberately,
  // so the wait is measured from the CLICK ("a slow commit pass is silence too").
  // Between those two points sits the commit pass, and on a large vault
  // it runs for seconds. A timer firing in that gap reads a snapshot
  // nobody has cleared yet — the PREVIOUS run's.
  //
  // Field report 2026-10-03: a sync with nothing to do flashed "258"
  // at the owner, who was watching for "nothing to commit" and was
  // confused by it. The log showed the engine idle; the numbers came
  // from the bootstrap run that had finished five seconds earlier.
  //
  // 📌 The same bug was fixed once before (2026-09-26) and the fix was
  // put in `drain()` — correct for the drain, blind to the window in
  // front of it. Clearing it HERE covers both, and the one in `drain()`
  // stays for the entry points that do not come through a user sync.
  private clearProgressForNewUserSync(): void {
    this.emitDrainStatus({ progress: null });
  }

  // ⚠️ THE PROVENANCE `base` DOES NOT CARRY.
  //
  // `FileBaseline` is {baselineSha, mtime, size}: it records WHAT this
  // device and the remote last agreed on for a path, never WITH WHOM.
  // Strip that and two situations become bit-identical — a force-push
  // to an empty tree, and a DIFFERENT empty repository. Both answer
  // compare() with 404 and present an empty tree, so discovery's
  // fallback emits a deletion for every baselined path, and rule 4.3
  // ("local unchanged, remote moved → clean pull") turns each one into
  // a local delete. Foreign baselines can empty the vault.
  //
  // (A mass deletion committed NORMALLY is a different thing and is
  // handled correctly: history moves forward, compare() answers 200,
  // and pulling those deletions is right. Only the 404 case is
  // ambiguous, and no heuristic ON THE DATA can disambiguate it,
  // because the data really is the same. Only identity can.)
  //
  // 📌 Restored 2026-10-03. `reconcileRemoteIdentity` was deleted at THE
  // SWITCH on the reasoning that a repo switch "reads as the force-push
  // class" — true about the MECHANISM and wrong about the MEANING. Its
  // storage survived the deletion, and so did the comment in
  // hot-metadata.ts promising this check; the field was written and
  // read by nobody until now.
  private async reconcileRemoteIdentity(mode: "commit" | "sync"): Promise<void> {
    if (!this.deps.remoteIdentity) return;
    const current = this.deps.remoteIdentity();
    const recorded = this.deps.hotMeta.getRemoteIdentity();
    if (recorded !== null) {
      if (
        recorded.owner === current.owner &&
        recorded.repo === current.repo &&
        recorded.branch === current.branch
      ) {
        return; // the everyday case: no request at all
      }
      // ⚠️ NEVER a switch here (owner, 2026-11-21: no change of owner /
      // repository / branch on the fly). The plugin hands this check the
      // RECORD itself (engine-connection.ts), so it never differs; a
      // person's change is decided in the "Repository settings changed"
      // window, whose Reset clears the record. A mismatch here means a
      // composition handed the engine the Settings fields: refuse and
      // change nothing — wiping and re-recording on the spot is what once
      // let a sync in progress write the old repository's anchor and
      // baselines next to the new identity.
      this.deps.logger.error("Sync2: handed another repository than the recorded one — refused", {
        recorded,
        given: current,
      });
      throw new RepositoryMismatchError(
        `${recorded.owner}/${recorded.repo} (${recorded.branch})`,
        `${current.owner}/${current.repo} (${current.branch})`,
      );
    }
    // Nothing recorded normally means a fresh install or a Reset — no sync
    // state either. With state on disk the record was LOST (owner,
    // 2026-11-23): refused before GitHub is asked, whatever the fields say.
    if (await this.hasRepoState()) {
      this.deps.logger.error("Sync2: plugin data damaged — sync state on disk but no repository recorded", {
        given: current,
      });
      throw new PluginDataDamagedError();
    }
    // Owner, 2026-11-17 (variant "в"): the device records which repository
    // it syncs with ONLY after GitHub confirmed the repository exists. Until
    // then nothing is recorded: a mistyped name costs nothing, online or
    // offline. A first sync is gated too (owner): the vault may have been
    // synced for years by another git plugin, or be empty against a full
    // repo — the first Commit decides how this vault meets the repository.
    await this.confirmRepository(mode, "initial commit", `${current.owner}/${current.repo}`);
    await this.deps.hotMeta.update({ remoteIdentity: current });
  }


  // ONE guard for a Sync (commit + drain) and a standalone drain (owner,
  // 2026-10-09): while one runs, the other is NOT started — "busy" goes back
  // to the caller, which tells the user (the Sync button's Cancel/Keep
  // modal) or skips quietly (hotkey, menu, interval). Checked AND set in one
  // synchronous step at the entry, so two clicks cannot both get through a
  // gap. A standalone COMMIT is outside it: it only rings the bell of the
  // commit pass inside a running Sync. Field report: two Sync clicks 107 ms
  // apart both ran — the old guard (main.ts) looked only at the DRAIN, and a
  // Sync spends its first part in the commit pass.
  private syncBusy = false;
  // Cancel SYNC while it is still in its commit part (owner, 2026-10-09):
  // the drain is not started and the Sync ends cancelled; the commit's scan
  // stops at its next file (owner, 2026-11-20, H15 b — commitCancelRequested).
  private cancelBeforeDrain = false;

  isSyncBusy(): boolean {
    return this.syncBusy || this.running;
  }

  private claimSync(what: string): boolean {
    if (this.resetHold) {
      this.deps.logger.warn(`Sync2 ${what}: a reset is in progress — not started`);
      return false;
    }
    if (this.isSyncBusy()) {
      this.deps.logger.warn(`Sync2 ${what}: a sync is already running — not started`);
      return false;
    }
    this.syncBusy = true;
    this.cancelBeforeDrain = false;
    this.commitCancelRequested = false;
    return true;
  }

  // ── Reset's hold (owner, 2026-11-20, H15 option b) ─────────────────
  // Reset used to wait only for a DRAIN; a commit pass in flight went on
  // after the wipe and wrote stale baselines, a batch and its bytes into
  // the fresh `.runtime/`. While the hold stands no Sync, drain or commit
  // starts (the flag is set with no await before it, so nothing slips in
  // between), the commit scan in flight stops at its next file, and a
  // Sync in its commit part does not go on to its drain. Reset wipes only
  // once isIdleForReset() — nothing running, and no commit section open
  // (it writes its stats and H6 repair after the scan) — and releases the
  // hold on every way out.
  private resetHold = false;
  // Asked by the commit scan before each file (ScanHooks.cancelled) and
  // between batch writes: Cancel in a Sync's commit part, or a Reset.
  private commitCancelRequested = false;

  // The commit's stop question (owner, 2026-11-29, chapter 3): a cancel or
  // a Reset — or this plugin copy retired (switched off, reloaded). The
  // copy lock is asked directly, because onunload's cancelDrain() reaches
  // only a Sync's commit part, and a standalone Commit's scan in a retired
  // copy went on reading and hashing until its first write was refused.
  private commitShouldStop(): boolean {
    return this.commitCancelRequested || isRetiredCopy();
  }

  holdForReset(): void {
    this.resetHold = true;
    this.commitCancelRequested = true;
    if (this.syncBusy && !this.running) this.cancelBeforeDrain = true;
  }

  releaseResetHold(): void {
    this.resetHold = false;
    this.commitCancelRequested = false;
  }

  isIdleForReset(): boolean {
    return !this.running && !this.syncBusy && !this.commitInProgress;
  }

  // After a Sync's commit part: run its drain — unless the user cancelled
  // the Sync meanwhile.
  private async drainUnlessCancelled(): Promise<void> {
    if (this.cancelBeforeDrain || this.resetHold) {
      this.cancelBeforeDrain = false;
      this.lastDrainWasCancelled = true;
      this.deps.logger.info("Sync2: sync cancelled after its commit part — drain not started");
      return;
    }
    await this.drain();
  }

  async syncAll(): Promise<"done" | "busy"> {
    if (!this.claimSync("syncAll")) return "busy";
    try {
      await this.syncAllInner();
    } finally {
      this.syncBusy = false;
    }
    return "done";
  }

  private async syncAllInner(): Promise<void> {
    this.deps.logger.info("Sync2 syncAll start");
    // Timed: it sits between "syncAll start" and the commit pass, so a
    // device measurement of "the commit" includes it (COMMIT-PASS-PERF).
    const tIdentity = performance.now();
    await this.reconcileRemoteIdentity("sync");
    this.deps.logger.info("Sync2 syncAll: remote identity checked", {
      ms: round1(performance.now() - tIdentity),
    });
    this.clearSyncCounts();
    this.clearProgressForNewUserSync();
    let ok = false;
    this.deps.onSyncStarted?.();
    try {
      this.lastDrainWasCancelled = false;
      this.rebuildPending = false;
      await this.runCommitPass(null);
      await this.drainUnlessCancelled();
      if (this.rebuildPending) {
        // The state was cleared: this Commit records the whole vault,
        // this drain sends it (once — a second "rebuild" waits for the
        // next Sync).
        this.rebuildPending = false;
        await this.runCommitPass(null);
        await this.drainUnlessCancelled();
      }
      ok = !this.lastDrainWasCancelled;
    } finally {
      this.deps.onSyncCompleted?.({
        pushedFiles: this.sentThisSync.size,
        pulledFiles: this.receivedThisSync.size,
        pluginsUpdated: this.pluginCount("updated"),
        pluginsRemoved: this.pluginCount("removed"),
        conflicts: this.trackedConflictPaths(),
        ok,
        cancelled: this.lastDrainWasCancelled,
      });
    }
  }

  // GITKEEP I12: folder events, the start scan and the drain only MARK;
  // the commit pass is the one that writes (I20).
  markFolder(path: string): void {
    this.folderJournal.mark(path);
  }

  // GITKEEP I16-I19: the start scan — run in the background after the
  // folder events are listened to (both feed the same journal, so
  // nothing done meanwhile is lost). Marks only.
  async scanFolders(): Promise<number> {
    const t0 = performance.now();
    const folders = (
      this.deps.vault as unknown as { getAllFolders(): Array<{ path: string }> }
    )
      .getAllFolders()
      .map((f) => f.path);
    const records = await this.ordinaryGitkeepRecords();
    const adapter = this.deps.vault.adapter;
    const marked = await scanFolders({
      folders,
      records,
      stat: async (p) => {
        const s = await adapter.stat(p);
        return s === null ? null : { size: s.size };
      },
      mark: (f) => this.folderJournal.mark(f),
      pause: () => new Promise((resolve) => setTimeout(resolve, 0)),
    });
    if (marked > 0) {
      this.deps.logger.info(".gitkeep: start scan marked folders for the next commit", {
        marked,
        folders: folders.length,
        ms: Math.round(performance.now() - t0),
      });
    }
    return marked;
  }

  async commitOnly(): Promise<void> {
    this.deps.logger.info("Sync2 commitOnly start");
    await this.runCommitPass(null);
  }

  async commitFile(
    path: string,
  ): Promise<
    | { kind: "ignored" }
    | { kind: "link" }
    | { kind: "behind-link" }
    | { kind: "no-change" }
    | { kind: "committed"; count: number }
  > {
    this.deps.logger.info("Sync2 commitFile start", { path });
    // Establish this operation's dot-space scope before asking about a
    // path — checkSyncable fails loud without it (DOT-FILES §5), and
    // this gate runs before runCommitPass gets a chance to do it. Not
    // synchronized: say why — a rule, the file being a link, or a link
    // above it (docs/tasks/LINKS.md Р23).
    const scope = await this.deps.detector.beginScan();
    let refused: "rules" | "link" | "behind-link" | null = null;
    try {
      if (!(await this.deps.detector.checkSyncable(path, scope))) {
        refused = await this.deps.detector.notSyncableBecause(path, scope);
      }
    } finally {
      this.deps.detector.endScan(scope);
    }
    if (refused === "rules") return { kind: "ignored" };
    if (refused !== null) return { kind: refused };
    const count = await this.runCommitPass(path);
    return count > 0 ? { kind: "committed", count } : { kind: "no-change" };
  }

  private clearSyncCounts(): void {
    this.sentThisSync.clear();
    this.receivedThisSync.clear();
    this.pluginsThisSync.clear();
  }

  private pluginCount(kind: "updated" | "removed"): number {
    let n = 0;
    for (const v of this.pluginsThisSync.values()) if (v === kind) n += 1;
    return n;
  }

  // Drain any pending batches without re-running findChanges — the
  // onload pulse, the commit-off interval tick, and split-mode's sync surface.
  // `summary`: a USER's drain (Sync with "Sync starts with commit" off,
  // "Pull from repo and push stored commits") ends in the same summary as a
  // full sync — sent / received / plugins / conflicts are the drain's own
  // numbers (owner, 2026-10-31). A background drain asks for none.
  async resumeQueue(opts: { summary?: boolean } = {}): Promise<"done" | "busy"> {
    if (!this.claimSync("drain")) return "busy";
    try {
      this.clearSyncCounts();
      if (!opts.summary) {
        await this.drain();
      } else {
        let ok = false;
        this.deps.onSyncStarted?.();
        try {
          this.lastDrainWasCancelled = false;
          await this.drain();
          ok = !this.lastDrainWasCancelled;
        } finally {
          this.deps.onSyncCompleted?.({
            pushedFiles: this.sentThisSync.size,
            pulledFiles: this.receivedThisSync.size,
            pluginsUpdated: this.pluginCount("updated"),
            pluginsRemoved: this.pluginCount("removed"),
            conflicts: this.trackedConflictPaths(),
            ok,
            cancelled: this.lastDrainWasCancelled,
          });
        }
      }
    } finally {
      this.syncBusy = false;
    }
    return "done";
  }

  // Queue depth for the ribbon badge's first paint (main.ts seeds it
  // from disk before any sync fires the onQueueDepthChanged signal).
  async queueDepth(): Promise<number> {
    return (await this.listQueueIds()).length;
  }

  // Detector seam (PeekableQueue): every path the queue holds, from the
  // per-pass index — pass 2 finds a new file deleted before its addition
  // was sent (owner, 2026-11-29, chapter 3).
  async queuedPaths(): Promise<string[]> {
    if (this.queueIndex === null) {
      this.queueIndex = await buildQueueShaIndex(
        this.deps.vault,
        this.deps.selfPluginId,
      );
    }
    return [...this.queueIndex.paths()];
  }

  // Detector seam (PeekableQueue): "what does the queue already hold
  // for this path?" — served from the per-pass index. DELETED
  // sentinel semantics live in queue-sha-index.ts.
  async peekLatestPathSha(path: string): Promise<string | null> {
    if (this.queueIndex === null) {
      this.queueIndex = await buildQueueShaIndex(
        this.deps.vault,
        this.deps.selfPluginId,
      );
    }
    return this.queueIndex.peekLatestPathSha(path);
  }

  // Stage 7 cancellation surface: Settings [Stop sync] + the modal.
  // Takes effect at the next batch/file boundary; the cancelled exit
  // persists nothing (D.16 rule inside drainOnce).
  cancelDrain(): void {
    if (!this.running) {
      // A Sync still in its commit part: no drain to stop — make sure none
      // starts (drainUnlessCancelled).
      if (this.syncBusy) {
        this.cancelBeforeDrain = true;
        // The scan stops at its next file too (owner, 2026-11-20, H15 b).
        this.commitCancelRequested = true;
        this.deps.logger.info("Sync2 cancel requested during the commit part");
      }
      return;
    }
    this.abortRequested = true;
    // Retry pauses end and the request in flight is aborted AT ONCE — not
    // after six 47-s upload attempts (field 2026-10-11).
    this.deps.cancelSignal?.cancel();
    this.emitDrainStatus({ state: "cancelling" });
    this.deps.logger.info("Sync2 cancelDrain requested");
  }

  // Did the last drain end by "Cancel sync"? The UI's "Sync canceled" asks
  // THIS, not its own window flag: Settings → "Stop sync" calls cancelDrain()
  // directly and never touched that flag (owner, 2026-10-11).
  wasLastDrainCancelled(): boolean {
    return this.lastDrainWasCancelled;
  }

  // Did the last drain fail? See `lastDrainFailed`.
  wasLastDrainFailed(): boolean {
    return this.lastDrainFailed;
  }

  // RESET-PLUGIN O3: reset cancels a running drain and polls this.
  isDrainRunning(): boolean {
    return this.running;
  }

  // Variant "в" (owner, 2026-11-17). Returns when GitHub confirmed the
  // repository; otherwise throws, having changed nothing:
  //   no network → IdentityUnverifiedError (a Commit: "Commit waits for
  //     GitHub: …"); a Sync turns it into the ordinary network failure
  //     (red icon, "Sync failed: network error");
  //   404 → UnknownRepoError (a Sync marks it for the red icon);
  //   a token problem / the request limit → their own errors.
  private async confirmRepository(
    mode: "commit" | "sync",
    what: "initial commit",
    repo: string,
  ): Promise<void> {
    if (!this.deps.repoExists) return;
    let exists: boolean;
    try {
      exists = await this.deps.repoExists({ retry: mode === "sync" });
    } catch (err) {
      if (err instanceof NetworkError) {
        if (mode === "sync") {
          await this.markNetworkFailure("network", err.message);
          throw err;
        }
        throw new IdentityUnverifiedError(what, { cause: err });
      }
      if (err instanceof RateLimitError && mode === "sync") {
        await this.markNetworkFailure("rate-limit", err.message, err.retryAt);
      }
      throw err;
    }
    if (!exists) {
      if (mode === "sync") await this.markNetworkFailure("unknown-repo", repo);
      throw new UnknownRepoError(repo);
    }
  }

  // The person confirmed creating this branch from the vault (owner,
  // 2026-11-17) — or a rebuild is under way. Cleared when a drain ends ok.
  private branchCreationAllowedFor: string | null = null;
  // A drain asked for the whole vault to be sent again (rebuild-needed).
  private rebuildPending = false;

  allowBranchCreation(branch: string): void {
    this.branchCreationAllowedFor = branch;
  }

  // What reconcileRemoteIdentity clears on a switch, minus the queue
  // (its batches are this device's own commits and go out first) and
  // minus the identity (unchanged).
  private async clearSyncStateForRebuild(): Promise<void> {
    await clearProgress(
      this.deps.vault.adapter,
      `${this.deps.vault.configDir}/plugins/${this.deps.selfPluginId}`,
    );
    await this.deps.journal.clear();
    await this.deps.baselines.clear();
    const conflicts = await this.deps.conflictStore.load();
    conflicts.entries.clear();
    await this.deps.conflictStore.save(conflicts);
    await this.deps.hotMeta.update({
      lastSyncCommitSha: null,
      conflictBranch: null,
      heldPluginUpdates: {},
    });
  }

  private async markNetworkFailure(
    kind: SyncFailureKind,
    message: string,
    retryAt: number | null = null,
  ): Promise<void> {
    try {
      await writeNetworkErrorMark(this.deps.vault, this.deps.selfPluginId, {
        kind,
        message,
        at: Date.now(),
        retryAt,
      });
    } catch (err) {
      // The mark is a hint for the person; failing to write it must not
      // change how the sync ends.
      this.deps.logger.warn("Sync2 drain: could not record the network failure", { err: `${err}` });
    }
  }

  recordDrainError(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    const status =
      err instanceof AuthError
        ? err.status
        : (err as { status?: number } | null)?.status;
    const isAuthError = status === 401 || status === 403;
    this.emitDrainStatus({
      lastError: { message, whenMs: Date.now(), isAuthError },
    });
  }

  setDrainStatusListener(listener: (s: DrainStatus) => void): () => void {
    this.drainStatusListeners.push(listener);
    listener(this.drainStatus);
    return () => {
      const i = this.drainStatusListeners.indexOf(listener);
      if (i >= 0) this.drainStatusListeners.splice(i, 1);
    };
  }

  getDrainStatus(): DrainStatus {
    return { ...this.drainStatus };
  }

  private emitDrainStatus(patch: Partial<DrainStatus>): void {
    this.drainStatus = { ...this.drainStatus, ...patch };
    for (const l of this.drainStatusListeners) l(this.drainStatus);
  }

  // ── commit pass (R3a singleton) ────────────────────────────────────

  // `target` — null = full findChanges; a path = single-file pass.
  // A trigger landing during a pass rings the bell and returns 0
  // (the RUNNING pass re-scans everything on its next loop, so the
  // coalesced caller's changes are picked up there — SYNC2-FIX §6).
  private async runCommitPass(target: string | null): Promise<number> {
    // The click registered. Before enforce(), before the scan, before
    // anything is knowable — see `onCommitStarted`.
    this.deps.onCommitStarted?.(target === null);
    try {
      return await this.runCommitPassInner(target);
    } catch (err) {
      // A cancelled commit (the scan stopped on Cancel or a Reset, or the
      // cancel signal stopped a worker hash) is not a failure: nothing was
      // recorded that the next commit will not find again. A Sync then
      // skips its drain through cancelBeforeDrain.
      if (err instanceof CancelledError) {
        this.deps.logger.info("Sync2 commit pass: cancelled");
        return 0;
      }
      throw err;
    } finally {
      // Whatever happened — a result, an early return, a throw — the
      // section this method opened is now this method's to close.
      this.deps.onCommitFinished?.();
    }
  }

  private async runCommitPassInner(target: string | null): Promise<number> {
    if (this.resetHold) {
      this.deps.logger.info("Sync2 commit pass: a reset is in progress — not started");
      return 0;
    }
    if (this.commitInProgress) {
      this.restartCommit = true;
      // Merge the coalesced target into the bell: identical target →
      // keep it; ANY mismatch (other file, or full-vs-file in either
      // direction) → escalate to a full scan.
      if (this.bellTarget === undefined) {
        this.bellTarget =
          target === this.currentCommitTarget ? target : null;
      } else if (this.bellTarget !== target) {
        this.bellTarget = null;
      }
      return 0;
    }
    this.commitInProgress = true;
    let total = 0;
    try {
      let t: string | null = target;
      do {
        // Reset BEFORE the pass — a bell during the pass is seen by
        // the while (the no-lost-signal proof in §6).
        this.restartCommit = false;
        this.bellTarget = undefined;
        if (this.resetHold) break; // a bell rung before the hold: not re-run
        this.currentCommitTarget = t;
        try {
          total += await this.doOneCommitPass(t);
        } catch (err) {
          // H6 (2026-11-20): a throw INSIDE a batch write — a full disk,
          // an I/O error, or the shared cancel signal stopping the worker
          // that hashes a new file (the signal fires only while a DRAIN
          // runs, so: a standalone commit beside a drain that is
          // cancelled) — leaves that batch's `.attempted-commit` claim up. Only the
          // start-up recovery used to take it down, so until a restart
          // every drain waited 30 s on that dir and took nothing, the
          // healthy batches behind it included. Repair it now, while this
          // pass still owns the commit section (no other commit can hold a
          // claim), with the very repair the start-up runs: the dir is
          // completed from the vault, or reduced, or discarded — its
          // changes are still in the vault for the next commit.
          if (this.deps.recoverStaleCommitClaims) {
            try {
              await this.deps.recoverStaleCommitClaims();
            } catch (repairErr) {
              this.deps.logger.warn("Sync2 commit pass: repair after a failed commit failed", {
                err: `${repairErr}`,
              });
            }
          }
          throw err;
        } finally {
          // COMMIT-PASS-PERF Крок 2: the detector pinned the blobs it
          // stored while hashing; every metafile that references them is
          // on disk now (or the pass failed and they are orphans the
          // sweep should reap). Per pass, not per run: a bell re-loop
          // re-detects and re-pins what it still needs.
          this.deps.syncStore.releaseOwner(PIN_OWNER_COMMIT);
          await this.flushCommitStats();
        }
        if (this.restartCommit && this.bellTarget !== undefined) {
          t = this.bellTarget; // the escalated scope for the re-loop
        }
      } while (this.restartCommit);
    } finally {
      this.commitInProgress = false; // ALWAYS release (deadlock guard)
      this.currentCommitTarget = null;
      // A cancel belongs to the section it was aimed at: one that arrived
      // after the scan must not stop the NEXT commit. A reset keeps it up.
      if (!this.resetHold) this.commitCancelRequested = false;
    }
    return total;
  }

  // §II.19 — the previous drain's progress log goes into the baselines
  // BEFORE the scan, or the files that drain already settled read as
  // local additions (field 2026-10-10: 345 "added", then 7 pushed ones).
  // Skipped while a drain runs: it is appending to this very file, and it
  // replays the log itself at its own start.
  private async replayProgressLog(): Promise<void> {
    if (this.running) return;
    const work = (async () => {
      try {
        const replayed = await replayProgress(
          this.deps.vault.adapter,
          `${this.deps.vault.configDir}/plugins/${this.deps.selfPluginId}`,
          this.deps.baselines,
        );
        if (replayed.lines > 0) {
          this.deps.logger.info("progress log replayed into the baselines", replayed);
        }
      } catch (err) {
        // Cost, never correctness (§IV.2 row 7a): a failed replay means
        // one spare commit, not a reason to fail the commit pass.
        this.deps.logger.warn("progress log replay failed", { err: `${err}` });
      }
    })();
    this.progressReplay = work;
    try {
      await work;
    } finally {
      if (this.progressReplay === work) this.progressReplay = null;
    }
  }

  private async doOneCommitPass(target: string | null): Promise<number> {
    // COMMIT-PASS-PERF (2026-10-05): where the pass's time goes, one log
    // line per pass — see logCommitTiming.
    const ph: Record<string, number> = {};
    const t0 = performance.now();
    let mark = t0;
    const lap = (name: string): void => {
      const t = performance.now();
      ph[name] = round1(t - mark);
      mark = t;
    };
    // Same for EVERY commit pass (Commit, commit-file, Sync): a batch
    // built on repo A's baselines would describe repo B wrongly. BEFORE
    // the replay below, which must never feed repo A's lines to B.
    await this.reconcileRemoteIdentity("commit");
    lap("identityMs");
    if (this.deps.invariants) await this.deps.invariants.enforce();
    lap("enforceMs");
    await this.replayProgressLog();
    // The conflict picture, FRESH (owner, 2026-10-12): the detector asks
    // the analyzer, per file, what to compare a conflicted base with — so
    // the model must reflect the disk as it is now (events miss dot-paths).
    // Only reads; awaited.
    await this.deps.conflictAnalyzer?.refresh();
    lap("conflictsMs");
    // Forbidden names are made safe on BOTH paths (owner, 2026-10-10): the
    // one-file path used to skip it, so "Commit/Sync active file" sent a
    // forbidden name to the server. The renamed path is what gets committed.
    // The full pass renames inside the scan, on the very list it records
    // (renameForbidden below; owner, 2026-11-29, chapter 3) — so synced
    // dot-paths too, with no second listing of the vault.
    if (target !== null) target = await this.sanitizeOne(target);
    lap("sanitizeMs");
    // Fresh dedup reference for THIS pass.
    this.queueIndex = await buildQueueShaIndex(
      this.deps.vault,
      this.deps.selfPluginId,
    );
    lap("queueIndexMs");

    let changes: FileChange[];
    // The stage 2+3 counter (§3.1): stage 2's checks come from the
    // detector; stage 3 continues from there in the batch loop below.
    let total = 0;
    let checksDone = 0;
    if (target === null) {
      changes = await this.deps.detector.findChanges({
        cancelled: () => this.commitShouldStop(),
        renameForbidden: async (p) => (await this.sanitizeOne(p)) !== p,
        onPlan: (p) => {
          total = p.checks + p.deletions;
          this.deps.onCommitPlan?.(p, total);
        },
        onChecked: (done) => {
          checksDone = done;
          this.deps.onCommitChecked?.(done, total);
        },
      });
    } else {
      const one = await this.deps.detector.findChangeForPath(target);
      changes = one === null ? [] : [one];
    }
    lap("detectMs");

    // GITKEEP I21-I23: the .gitkeep phase — only in a full pass (a
    // one-file commit commits that file and nothing else), and BEFORE the
    // "nothing to commit" return: a pass with no ordinary change may
    // still have folders to send. The journal is handed over as a
    // snapshot; a pass that does not get its batches written puts it back.
    const snapshot = target === null ? this.folderJournal.take() : [];
    try {
      return await this.commitWithGitkeeps(target, snapshot, changes, {
        ph, t0, lap, total, checksDone,
      });
    } catch (err) {
      this.folderJournal.restore(snapshot);
      throw err;
    }
  }

  private async commitWithGitkeeps(
    target: string | null,
    snapshot: string[],
    changes: FileChange[],
    pass: {
      ph: Record<string, number>;
      t0: number;
      lap: (name: string) => void;
      total: number;
      checksDone: number;
    },
  ): Promise<number> {
    const { ph, t0, lap, total, checksDone } = pass;
    if (snapshot.length > 0) {
      changes = changes.concat(await this.gitkeepPhase(snapshot));
      lap("gitkeepMs");
    }
    if (changes.length === 0) {
      this.logCommitTiming(target, ph, t0, 0);
      this.deps.onNoLocalChanges?.((await this.listQueueIds()).length > 0);
      this.deps.logger.info("Sync2 commit pass: nothing to commit");
      return 0;
    }

    await this.applyZeroByteRestoreGuard(changes);
    lap("zeroByteGuardMs");

    // What the writer really recorded (owner, 2026-11-29, chapter 3): a
    // file found changed but gone, or edited again, by the time the writer
    // read it is not sent — and not counted either.
    const recorded = new Set<string>();
    const note = (paths: string[]): void => {
      for (const p of paths) recorded.add(p);
    };
    let rest = changes;
    // The queue changes below; whatever way this section ends — written,
    // or stopped by a cancel between batches (H15 b) — the index of it
    // must be rebuilt, or the next commit compares against a stale queue.
    try {
      // Offline-accumulate: fold into the queue TAIL first (R3b-safe,
      // cap-aware — a full tail backs off and we fall through to fresh
      // batches).
      if (this.deps.accumulateOfflineSyncs()) {
        // A stop asked for after the scan (Cancel, a Reset's hold) is
        // honoured before the fold too, as before each new batch below
        // (owner, 2026-11-30, chapter 3).
        if (this.commitShouldStop()) throw new CancelledError();
        const tailId = await this.deps.batchWriter.consolidateIntoTail(rest, note);
        if (tailId !== null) rest = [];
      }
      // ≤100-entry slices (MAX_BATCH_ENTRIES) as fresh batches.
      //
      // ⚠️ THIS is the slow half of a commit (owner, 2026-10-03): the scan
      // above counts in well under a second even at 20k files, while every
      // entry here is hashed and its bytes copied into `sync_store/`. A
      // static "Commit N files…" across all of it would be the same
      // silence the early message was meant to end, just later — so each
      // batch reports. One update per ≤100 files means a vault under that
      // size sees exactly one text, as before.
      // Stage 3 of the counter: what stage 2 did not already count —
      // the deletions.
      let stage3 = 0;
      for (let i = 0; i < rest.length; i += MAX_BATCH_ENTRIES) {
        if (this.commitShouldStop()) throw new CancelledError();
        const slice = rest.slice(i, i + MAX_BATCH_ENTRIES);
        await this.deps.batchWriter.writeBatch(slice, note);
        if (total > 0) {
          for (const c of slice) {
            if (c.kind === "deleted") stage3 += 1;
          }
          this.deps.onCommitChecked?.(Math.min(total, checksDone + stage3), total);
        }
      }

    } finally {
      this.queueIndex = null; // the queue just changed — rebuild lazily
    }

    lap("writeBatchesMs");
    this.logCommitTiming(target, ph, t0, changes.length);
    await this.fireQueueDepth();
    // GITKEEP I37 (owner, 2026-10-29): .gitkeep counts like any file —
    // the true number, and the paths in the log line, so a user who
    // wonders why "430" and not "400" finds the answer there.
    const enqueued = recorded.size;
    if (enqueued > 0) {
      this.deps.onLocalCommitted?.(enqueued);
      this.deps.logger.info("Sync2 commit pass: committed", {
        count: enqueued,
        changes: changes.filter((c) => recorded.has(c.path)).map((c) => `${c.kind} ${c.path}`),
      });
    } else {
      // Every file was gone, or edited again, before the writer read it.
      this.deps.onNoLocalChanges?.((await this.listQueueIds()).length > 0);
      this.deps.logger.info("Sync2 commit pass: nothing to commit — the changed files were gone, or edited again, before they were written");
    }
    return enqueued;
  }

  // GITKEEP I22 — the phase, in the owner's order: (1) put a missing
  // .gitkeep into every visited folder, excluded ones too, and truncate a
  // non-empty one; (2) what .gitignore blocks is not sent (planGitkeeps
  // filters it per folder); (3) the rest becomes ordinary changes for
  // ordinary batches. On disk it writes ONLY through adapter.write, never
  // vault.create (which makes parent folders), and only after checking
  // the folder still exists (I24) — a folder gone in between stays marked.
  private async gitkeepPhase(snapshot: string[]): Promise<FileChange[]> {
    const adapter = this.deps.vault.adapter;
    const records = await this.ordinaryGitkeepRecords();
    const index =
      this.queueIndex ??
      (await buildQueueShaIndex(this.deps.vault, this.deps.selfPluginId));
    const queuedPaths = [...index.paths()].filter(isOrdinaryFolderGitkeep);
    const folders = (
      this.deps.vault as unknown as { getAllFolders(): Array<{ path: string }> }
    )
      .getAllFolders()
      .map((f) => f.path);
    const links = this.deps.detector.newLinkCheck();
    const plan = await planGitkeeps({
      snapshot,
      folders,
      records,
      queuedPaths,
      // No scope: the phase asks only of ordinary-folder `.gitkeep`s,
      // which need no dot-path set.
      syncable: (p) => this.deps.detector.checkSyncable(p, null),
      // The link question, with a check of the phase's own: each folder
      // on the way listed once.
      linked: async (folder) => links !== null && (await links.behind(folder)),
      queued: async (p) => {
        const sha = await index.peekLatestPathSha(p);
        if (sha === null) return undefined;
        return sha === DELETED_SHA_HASH ? null : sha;
      },
    });

    let placed = 0;
    let truncated = 0;
    const failed = new Set<string>();
    for (const folder of plan.visited) {
      refuseIfRetired();
      const path = `${folder}/.gitkeep`;
      // I25a: the drain running beside us just removed this one — the
      // folder is probably on its way out; look again next commit.
      if (this.gitkeepsBeingRemoved.has(path)) {
        failed.add(folder);
        continue;
      }
      try {
        const stat = await adapter.stat(path);
        if (stat !== null && stat.size === 0) continue;
        if (!(await adapter.exists(folder))) {
          failed.add(folder);
          continue;
        }
        await adapter.write(path, "");
        if (stat === null) placed += 1;
        else {
          truncated += 1;
          this.deps.logger.warn(GITKEEP_TRUNCATED, {
            path,
            previousSize: stat.size,
          });
        }
      } catch {
        failed.add(folder);
      }
    }
    for (const folder of failed) this.folderJournal.mark(folder);

    const ok = (p: string) => !failed.has(p.slice(0, -"/.gitkeep".length));
    const now = Date.now();
    const out: FileChange[] = [];
    for (const p of plan.add.filter(ok)) out.push({ kind: "added", path: p, size: 0, mtime: now });
    for (const p of plan.update.filter(ok)) {
      out.push({ kind: "modified", path: p, size: 0, mtime: now });
    }
    for (const p of plan.remove) out.push({ kind: "deleted", path: p });
    if (plan.forget.length > 0) await this.deps.baselines.removeMany(plan.forget);

    const counts = {
      placed,
      truncated,
      added: plan.add.filter(ok).length,
      updated: plan.update.filter(ok).length,
      removed: plan.remove.length,
      forgotten: plan.forget.length,
      failedChecks: failed.size,
    };
    if (Object.values(counts).some((n) => n > 0)) {
      this.deps.logger.info(".gitkeep: folders kept in git", counts);
    }
    return out;
  }

  // Every ORDINARY-folder .gitkeep record (GITKEEP I9: the journal's).
  // One pass over the baselines.
  private async ordinaryGitkeepRecords(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    await this.deps.baselines.forEachBucket((files) => {
      for (const [p, b] of files) {
        if (isOrdinaryFolderGitkeep(p)) out.set(p, b.baselineSha);
      }
    });
    return out;
  }

  // COMMIT-PASS-PERF 3a — best effort: the statistics are cosmetic
  // (commit-stats.ts), so a failed write is worth a warning, not a
  // failed commit.
  private async flushCommitStats(): Promise<void> {
    try {
      await this.deps.commitStats?.flush();
    } catch (err) {
      this.deps.logger.warn("commit stats: flush failed (cosmetic)", {
        err: `${err}`,
      });
    }
  }

  // One line per commit pass: the pass's own phases plus, for a full
  // scan, the detector's breakdown (ScanTiming). Written so that ONE
  // device run answers "which part is slow" — the first measurement
  // after step 1 had only a total, and the guess drawn from it was wrong.
  private logCommitTiming(
    target: string | null,
    phases: Record<string, number>,
    t0: number,
    changes: number,
  ): void {
    const scan =
      target === null ? this.deps.detector.lastScanTiming : null;
    this.deps.logger.info("Sync2 commit pass timing", {
      totalMs: round1(performance.now() - t0),
      changes,
      ...phases,
      // Full pass only (owner, 2026-10-10): the stats are learned from FULL
      // scans; on a one-file pass they are not its work and misled.
      ...(target === null && this.deps.commitStats
        ? { stats: this.deps.commitStats.summary() }
        : {}),
      ...(scan === null
        ? {}
        : {
            scan: Object.fromEntries(
              Object.entries(scan).map(([k, v]) => [k, round1(v)]),
            ),
          }),
    });
  }

  // ── the standalone sweep (TODO 63, owner 2026-11-14) ───────────────
  //
  // The garbage collection of sync_store OUTSIDE a drain: at plugin start
  // and when a History tab closes (History holds its downloaded versions
  // in the store through `.runtime/history/<tab>.json`; closing a tab
  // only deletes that json, and the sweep removes what nothing refers to
  // any more).
  //
  // ⚠️ It never runs beside a drain. The drain writes blobs into the
  // store WITHOUT pins (saveBlobToSyncStore), so a sweep in parallel
  // could take a listing that includes a blob the drain has just written
  // but not yet recorded anywhere, and reap it. The owner's rule:
  //   - a drain is running → this sweep is CANCELLED, not queued: the
  //     drain sweeps at its own start and end anyway;
  //   - this sweep is running → a drain WAITS for it (drain() below).
  // The check and the flag are set with no await between them, so the
  // two cannot both pass. Concurrent requests share the sweep in flight.
  // It does NOT count as "busy" for Sync: a Sync's commit part retains
  // its blobs under pins, which the sweep never removes.
  sweepStore(): Promise<void> {
    // A Reset is wiping .runtime/ (owner, 2026-11-21): the History tabs it
    // closes ask for a sweep on their way out — not beside the wipe.
    if (this.resetHold) {
      this.deps.logger.info("sync_store sweep skipped: a reset is in progress");
      return Promise.resolve();
    }
    if (this.running) {
      this.deps.logger.info("sync_store sweep skipped: a drain is running");
      return Promise.resolve();
    }
    if (this.standaloneSweep !== null) return this.standaloneSweep;
    const run = async (): Promise<void> => {
      await sweepSyncStore(this.buildDeps());
    };
    this.standaloneSweep = run().finally(() => {
      this.standaloneSweep = null;
    });
    return this.standaloneSweep;
  }

  // ── drain (the engine call) ────────────────────────────────────────

  private async drain(): Promise<void> {
    if (this.running) return; // H3: collapse into the in-flight drain
    this.running = true;
    enterDrain(); // seen by a NEW plugin instance's start-up (live-drains.ts)
    this.abortRequested = false;
    this.deps.cancelSignal?.reset();
    this.lastDrainWasCancelled = false;
    this.lastDrainFailed = true;
    // DOT-FILES §3.1.2 / owner 2026-09-20: the managed .gitignore
    // files return to canonical before EVERY operation, not just
    // before a commit. Until now enforce() ran only on the commit
    // path, so with `syncStartsWithCommit=false` the interval tick,
    // the startup pulse and the watchdog all pushed without checking
    // the invariants at all — and a foreign copy of
    // `<self>/.gitignore` pulled from another device stayed in force
    // until someone happened to commit.
    //
    // Safe to run here only BECAUSE of the §8.0 seed markers: a cold
    // start's freshly-written file now carries its own ancestor, so
    // this call cannot manufacture the conflict §8.0 is about.
    if (this.deps.invariants) {
      try {
        await this.deps.invariants.enforce();
      } catch (err) {
        // Hygiene, never a reason to skip the sync itself.
        this.deps.logger.warn("drain: invariant enforcement failed", {
          err: `${err}`,
        });
      }
    }
    // DOT-FILES §5: the drain asks isSyncable through discovery (the
    // pull-side filter), so it needs this operation's opt-in set — and
    // it needs it AFTER enforce(), which may have just recreated the
    // root .gitignore the set is read from. Without it an opted-in
    // dot-directory would silently fail to pull: a one-sided break that
    // only surfaces on the second device.
    const startedAtMs = this.now();
    // ⚠️ `progress: null` is load-bearing, not tidiness. It used to
    // carry the PREVIOUS drain's snapshot into the next one, so a sync
    // with nothing to do could paint "Pushing 1 of 1" from a run that
    // had ended minutes ago (field bug 2026-09-26).
    this.emitDrainStatus({
      state: "running",
      startedAt: startedAtMs,
      currentPath: null,
      totalFiles: 0,
      currentFile: 0,
      progress: null,
    });
    // This drain's own dot-path set, kept to its end (owner, 2026-11-30).
    let scope: ScanScope | null = null;
    try {
      // Placed INSIDE the try and after the status flip: the UI's
      // "running" must light up before the first await yields (pinned
      // by the cancelDrain test), and a failure to read the opt-in set
      // should surface through the drain's own error path rather than
      // escaping the status machine.
      //
      // A standalone sweep in flight finishes first (sweepStore): the
      // drain writes blobs without pins. `running` is already set, so no
      // new sweep can start meanwhile; a Cancel pressed during the wait
      // sets abortRequested, which drainOnce checks before any repo access.
      if (this.standaloneSweep !== null) await this.standaloneSweep.catch(() => {});
      scope = await this.deps.detector.beginScan();
      // EVERY drain checks which repo it is about to talk to — not only
      // syncAll (2026-10-10): the startup pulse and the commit-off
      // interval reach the engine through here alone, and
      // with a switched repo they ran repo A's journal, anchor and
      // baselines against repo B. A no-op when the identity is unchanged.
      await this.reconcileRemoteIdentity("sync");
      // §II.19: a commit pass may be replaying the progress log right now;
      // drainOnce replays (and then appends to) the same file itself.
      if (this.progressReplay !== null) await this.progressReplay;
      let r: DrainResult;
      try {
        r = await (this.deps.drainFn ?? drainOnce)(this.buildDeps(scope));
      } catch (err) {
        // A STOP that left the drain as an exception rather than a status —
        // "Cancel sync" reaching a step that returns none, or this plugin
        // copy retired (chapter 6, two copies; owner 2026-11-27: its writes
        // are refused with RetiredCopyError wherever the drain is) — is the
        // ordinary cancelled end, not a failed sync: the same rule the
        // commit pass already keeps (runCommitPass). Nothing after the
        // drain runs for it, as for any exception.
        if (err instanceof CancelledError) {
          this.deps.logger.info("Sync2 drain stopped", { reason: err.message });
          this.lastDrainWasCancelled = true;
          this.lastDrainFailed = false;
          return;
        }
        // A network failure that left the drain as an exception rather
        // than a status is still a sync that ended without a network.
        if (err instanceof NetworkError) await this.markNetworkFailure("network", err.message);
        else if (err instanceof RateLimitError) {
          await this.markNetworkFailure("rate-limit", err.message, err.retryAt);
        }
        throw err;
      } finally {
        this.gitkeepsBeingRemoved.clear();
      }
      // The ONE place the `.sync_network_error` mark is written (owner,
      // 2026-11-15): whatever kept this sync from GitHub — no network,
      // other devices syncing at the same time, GitHub's request limit —
      // the sync icon turns red and Settings says why; the next run's
      // first successful request removes it (NetworkBoundary).
      if (r.status === "network-error") {
        await this.markNetworkFailure("network", r.networkErrorMessage ?? "network error");
      } else if (r.status === "too-many-concurrent-pushes") {
        await this.markNetworkFailure("busy", "other devices kept syncing at the same time");
      } else if (r.status === "rate-limited") {
        await this.markNetworkFailure("rate-limit", "GitHub request limit", r.rateLimitRetryAt ?? null);
      }

      // Vault-step outcome → UI signals (independent of status: the
      // writes that DID land are real even on a later abort).
      const touched = [...r.vaultStepWrites, ...r.vaultStepRemoves];
      for (const p of touched) this.receivedThisSync.add(p);
      for (const p of r.selfUpdateStaged) this.receivedThisSync.add(p);
      for (const p of r.pushedPaths) this.sentThisSync.add(p);
      // A STAGED self-update must reload us too (regression 2026-10-05):
      // since 86c808e our own loadable files are staged, not written, and
      // the bootloader applies them at the top of onload — the onload
      // this reload runs. Without the staged paths here the update waited
      // for a manual restart of Obsidian.
      const pluginIds = this.derivePluginIds([
        ...touched,
        ...r.selfUpdateStaged,
      ]);
      // A plugin whose manifest.json the drain deleted is REMOVED; any
      // other touched plugin is updated.
      const removedManifests = new Set(r.vaultStepRemoves);
      for (const p of r.vaultStepWrites) removedManifests.delete(p);
      for (const id of pluginIds) {
        const manifestPath = `${this.deps.configDir}/plugins/${id}/manifest.json`;
        this.pluginsThisSync.set(
          id,
          removedManifests.has(manifestPath) ? "removed" : "updated",
        );
      }
      if (pluginIds.length > 0) this.deps.onPluginsAffected?.(pluginIds);
      // Reported from the SAME status-independent block, and for the
      // same reason given above: the cancellation already happened —
      // the record was deleted and saved — so a later abort does not
      // un-cancel it. Reporting only on "ok" would hide exactly the
      // runs that went worst.
      for (const path of r.cancelledConflicts) {
        this.deps.onConflictCancelled?.(path);
      }
      // Status-independent, the same reason: what changed, changed.
      if (
        r.conflictVerdicts.length > 0 ||
        r.cancelledConflicts.length > 0 ||
        r.finalizedMergeSha !== null
      ) {
        this.deps.onConflictsTouched?.();
      }
      await this.fireQueueDepth();

      // ERROR (owner, 2026-10-24): a file this drain could not write or
      // apply — a disk error, a blob missing on GitHub. Its own line, for
      // every outcome: inside the INFO summary it was invisible to the log
      // viewer's WARN + ERROR filter.
      if (r.vaultStepErrors.length > 0) {
        this.deps.logger.error("Sync2: files that could not be applied (written to the vault)", {
          count: r.vaultStepErrors.length,
          errors: r.vaultStepErrors,
        });
      }

      switch (r.status) {
        case "ok": {
          this.lastDrainFailed = false;
          this.branchCreationAllowedFor = null; // the branch exists now
          this.emitDrainStatus({ lastError: null });
          // §5.2.1 retention (owner, 2026-09-21): a fully successful
          // drain drops every bin record that predates it — the
          // successor of R3.5 layer 2, and what bounds a bin whose
          // hand-off only releases deletions that reach a commit.
          // Records an open diff-editor holds are skipped by the store.
          if (this.deps.deletedBin) {
            try {
              await this.deps.deletedBin.pruneBefore(
                new Date(startedAtMs).toISOString(),
              );
            } catch (err) {
              this.deps.logger.warn("Sync2 drain: deleted-bin prune failed", {
                err: `${err}`,
              });
            }
          }
          if (this.deps.afterSuccessfulDrain) {
            try {
              await this.deps.afterSuccessfulDrain();
            } catch (err) {
              this.deps.logger.warn("Sync2 drain: after-success step failed", {
                err: `${err}`,
              });
            }
          }
          this.logDrainSummary(r);
          return;
        }
        case "cancelled": {
          this.deps.logger.info("Sync2 drain cancelled by user");
          this.lastDrainWasCancelled = true;
          this.lastDrainFailed = false;
          return;
        }
        case "token-expired": {
          const status = r.authErrorStatus ?? 401;
          this.deps.onTokenExpired?.(status);
          throw new AuthError(
            "GitHub authentication failed — token expired or lacks permissions",
            status,
          );
        }
        case "network-error":
          throw new NetworkError("Sync failed: network error");
        case "too-many-concurrent-pushes":
          // Its own error and its own words (owner, 2026-11-15): not the
          // network — other devices kept syncing at the same time, so the
          // person is told to wait a minute. Before, it read as a network
          // error (2026-11-14).
          throw new PushesRacingError(
            "Sync deferred: other devices kept syncing at the same time. Try again in a minute.",
          );
        case "rate-limited":
          throw new RateLimitError(
            "Sync deferred: GitHub's request limit is used up. Try again later.",
            undefined,
            { retryAt: r.rateLimitRetryAt ?? null },
          );
        case "unknown-repo": {
          const id = this.deps.remoteIdentity?.();
          const repo = id ? `${id.owner}/${id.repo}` : "?";
          await this.markNetworkFailure("unknown-repo", repo);
          throw new UnknownRepoError(repo);
        }
        case "branch-missing":
          throw new BranchMissingError(this.deps.mainBranch());
        case "rebuild-needed":
          // Owner, 2026-11-17: the branch (or the whole repository) this
          // device synced is gone from GitHub and cannot be put back.
          // Start over as a new device would: clear the sync state (the
          // vault is untouched; queued batches stay), and send everything
          // again — a Sync does it right away (syncAllInner), otherwise
          // the next Commit records the whole vault.
          await this.clearSyncStateForRebuild();
          this.rebuildPending = true;
          this.branchCreationAllowedFor = this.deps.mainBranch();
          return;
        case "conflict-push-failed":
          throw new Error(
            "Sync failed: the conflict-branch push kept failing (anomaly — the branch is device-owned)",
          );
      }
    } finally {
      // Scope belongs to the operation, not to the object — see
      // ChangeDetector.endScan.
      if (scope !== null) this.deps.detector.endScan(scope);
      // The signal exists to stop THIS drain's requests; it is over. Left
      // up (until 2026-11-20 only the next drain's START lowered it), it
      // refused every request through the GitHub client — the History
      // list, a Commit's repository check — as "Sync cancelled" until
      // the next drain. Before the idle event: listeners run on it.
      this.deps.cancelSignal?.reset();
      leaveDrain();
      this.running = false;
      this.emitDrainStatus({
        state: "idle",
        startedAt: null,
        currentPath: null,
      });
    }
  }

  // `scope`: the running drain's dot-path set; null outside a drain (the
  // standalone sweep asks no "is this path synced?").
  private buildDeps(scope: ScanScope | null = null): ReturnType<typeof buildDrainDeps> {
    const args: BuildDrainDepsArgs = {
      vault: this.deps.vault,
      selfPluginId: this.deps.selfPluginId,
      client: this.deps.client,
      mainBranch: this.deps.mainBranch,
      headGuard: this.headGuard,
      worker: {
        computeSha: (b) => this.deps.worker.computeGitBlobSHA(b),
        decodeBase64: (b64) => this.deps.worker.decodeBase64(b64),
        mergeText: (o, b, t) => this.deps.worker.mergeText(o, b, t),
      },
      syncStore: this.deps.syncStore,
      journal: this.deps.journal,
      conflictStore: this.deps.conflictStore,
      siblingTx: this.deps.siblingTx,
      hotMeta: this.deps.hotMeta,
      baselines: this.deps.baselines,
      tokenExpired: this.deps.tokenExpired,
      isSyncable: (p) => this.deps.isSyncable(p, scope),
      heldBy: (p) => this.deps.heldBy(p, scope),
      linkHolding: (p) => this.deps.linkHolding(p, scope),
      deviceLabel: this.deps.deviceLabel,
      maxAutoMergeFileSize: this.deps.maxAutoMergeFileSize,
      gitAuthor: this.deps.gitAuthor,
      mayCreateBranch: () => this.branchCreationAllowedFor === this.deps.mainBranch(),
      autoCanonicalize: this.deps.autoCanonicalize,
      cancelRequested: () => this.abortRequested,
      cancelSignal: this.deps.cancelSignal,
      trashHooks: this.deps.trashHooks,
      markFolder: (f) => this.folderJournal.mark(f),
      gitkeepsBeingRemoved: this.gitkeepsBeingRemoved,
      gitignoreSeeds: this.deps.gitignoreSeeds,
      deletedBinReferencedShas: this.deps.deletedBin
        ? () => this.deps.deletedBin!.referencedShas()
        : undefined,
      historyReferencedShas: this.deps.historyReferencedShas,
      onProgress: (p) => {
        this.emitDrainStatus({
          // The Settings panel's per-file line keeps its old meaning:
          // the PUSH pair, which is what it always showed.
          currentFile: p.pushDone,
          totalFiles: p.pushTotal,
          currentPath: p.path,
          progress: p,
        });
      },
      logger: this.deps.logger,
      now: this.now,
    };
    const built = buildDrainDeps(args);
    if (this.deps.onConflictCopyReplaced) {
      const hook = this.deps.onConflictCopyReplaced.bind(this.deps);
      built.onConflictCopyReplaced = (p, old) => hook(p, old);
    }
    // §II.16 — the status bar's "↑ N" must fall as batches land, not
    // jump to zero at the end. fireQueueDepth() used to run ONCE after
    // the whole drain, so a four-batch run showed "↑ 4" throughout.
    // Wrapping the removal is the smallest honest hook: the depth
    // changes exactly when a batch dir stops existing.
    const removeBatchDir = built.removeBatchDir;
    built.removeBatchDir = async (dir) => {
      await removeBatchDir(dir);
      this.queueIndex = null; // the queue just shrank — rebuild lazily
      await this.fireQueueDepth();
    };
    return built;
  }

  // ── helpers ────────────────────────────────────────────────────────

  // One path made safe — the rule both commit passes share: names with
  // chars some platform can't materialise never reach the remote,
  // regardless of which device created them. The caller has checked that
  // the file syncs (the scan; commitFile). A safe name that is already
  // TAKEN gets the first free " (N)" (owner, 2026-10-10 — it used to SKIP
  // the file, which left it to go out under its forbidden name or never).
  // Returns the path the file has now.
  private async sanitizeOne(path: string): Promise<string> {
    refuseIfRetired();
    if (!this.deps.renameFile || !needsSanitization(path)) return path;
    const canonical = sanitizeFilename(path);
    if (canonical === path) return path;
    const to = await freeNameFor(canonical, (p) => this.deps.vault.adapter.exists(p));
    if (to !== canonical) {
      this.deps.logger.warn("Sync2 sanitize-filename: the safe name is taken — renaming to a numbered name", {
        from: path,
        taken: canonical,
        to,
      });
    } else {
      this.deps.logger.warn("Sync2 sanitize-filename: renaming", { from: path, to });
    }
    // A forbidden char in a FOLDER's name (owner, 2026-11-30, option б):
    // the safe path lies in a folder that does not exist yet, and Obsidian's
    // rename makes none (read from its 1.14.5 code). Only this file moves —
    // a file .gitignore keeps out of sync stays where it is, under the rule
    // that names it — so the safe folder is made here, and the old one goes
    // once nothing is left in it (below).
    await ensureParentDir(this.deps.vault, to);
    // Obsidian indexes no path with a segment starting with "." — its
    // link-aware rename cannot reach a synced dot-path (owner, 2026-11-29,
    // chapter 3), and nothing links to one. Renamed plainly; `to` is free
    // (freeNameFor), so a mobile rename never meets an occupied target.
    if (path.split("/").some((seg) => seg.startsWith("."))) {
      await this.deps.vault.adapter.rename(path, to);
    } else {
      await this.deps.renameFile(path, to);
    }
    await this.removeEmptiedFolders(path);
    return to;
  }

  // The folders a forbidden-name move left empty (owner, 2026-11-30): only
  // a folder whose own path is unsafe — one the safe folder replaces — and
  // only when nothing at all is left in it, hidden files included; bottom-up.
  // Obsidian has no "remove only if empty" on either platform, so it is a
  // look, then a removal, as in the drain's folder sweep.
  private async removeEmptiedFolders(oldPath: string): Promise<void> {
    refuseIfRetired();
    const adapter = this.deps.vault.adapter;
    let folder = oldPath.slice(0, Math.max(0, oldPath.lastIndexOf("/")));
    while (folder !== "" && needsSanitization(folder)) {
      if (!(await adapter.exists(folder))) break;
      // A followed link in the settings folder is listed as a folder
      // (link-check.ts); it stays (LINKS Б5).
      if (await isLinkOnDisk(this.deps.vault, folder)) break;
      // The walks' own listing (link-check.ts): a link left here keeps
      // the folder, and a dead one does not fail the look.
      const { files, folders, links } = await listFolder(this.deps.vault, folder);
      if (files.length + folders.length + links.length > 0) break;
      await adapter.rmdir(folder, true);
      folder = folder.slice(0, Math.max(0, folder.lastIndexOf("/")));
    }
  }

  // Zero-byte restore guard (2.0.2-beta2 field fix, re-homed from the
  // old per-batch pre-flight to COMMIT time — earlier is better): a
  // "modified to 0 bytes" change whose last recorded version was
  // non-empty is the mobile zero-collapse corruption shape, not an edit.
  // Restore the vault file from that version (sync_store, else GitHub)
  // and drop the change — the restore write re-detects next pass if it
  // truly differs. No bytes found → keep the 0-byte change (the lesser
  // evil vs losing a REAL emptying) and warn; never an older version.
  //
  // "Last recorded" is the version the scan compared the note with
  // (ChangeDetector.lastRecordedSha: the queue's newest, else the conflict
  // branch's while a conflict is in force, else the baseline) — owner,
  // 2026-11-30, chapter 3. The baseline alone put GitHub's older text back
  // over an edit waiting in the queue, which the next Commit recorded;
  // and a note that exists only in the queue was let through empty.
  private async applyZeroByteRestoreGuard(
    changes: FileChange[],
  ): Promise<void> {
    for (let i = changes.length - 1; i >= 0; i--) {
      const c = changes[i];
      if (c.kind !== "modified" && c.kind !== "added") continue;
      if (c.size !== 0) continue;
      // GITKEEP I7: empty by definition — "emptied" is never corruption
      // for it, and restoring would undo the truncation of I4.
      if (isGitkeep(c.path)) continue;
      const ref = await this.deps.detector.lastRecordedSha(c.path);
      // Never recorded, recorded as deleted (an empty note made where one
      // was deleted is the person's own), or recorded empty.
      if (ref === null || ref === EMPTY_BLOB_SHA) continue;
      let bytes: ArrayBuffer | null = null;
      let source = "";
      try {
        bytes = await this.deps.syncStore.getBlobFromSyncStore(ref, new Set());
        source = `sync_store:${ref.slice(0, 7)}`;
        if (bytes === null) {
          const blob = await this.deps.client.getBlob({ sha: ref, retry: true });
          bytes = await this.deps.worker.decodeBase64(blob.content);
          source = `github:${ref.slice(0, 7)}`;
        }
      } catch (err) {
        this.deps.logger.warn("Sync2 zero-byte restore: lookup failed", {
          path: c.path,
          err: `${err}`,
        });
      }
      if (bytes === null) {
        this.deps.logger.warn(
          "Sync2 zero-byte restore: no good version found, leaving as-is",
          { path: c.path, version: ref.slice(0, 7) },
        );
        continue;
      }
      const { atomicWriteFile } = await import("./atomic-write");
      await atomicWriteFile(this.deps.vault, c.path, bytes);
      changes.splice(i, 1); // restored == the last recorded version → nothing to commit
      this.deps.logger.warn(
        "Sync2 detected an unexpected zero-byte file — the last good version restored by the guard",
        { path: c.path, source },
      );
      this.deps.onZeroByteRestored?.(c.path);
    }
  }

  // Plugin data damaged (owner, 2026-11-23): sync state on disk but no
  // repository recorded. With one recorded the state is not even read.
  async isDataDamaged(): Promise<boolean> {
    if (this.deps.hotMeta.getRemoteIdentity() !== null) return false;
    return this.hasRepoState();
  }

  // Sync state of SOME repository on disk: baselines, a drain journal, a
  // queued batch, or the progress log (each built against a repository; a
  // pull-only first drain killed mid-way leaves only the log — and the
  // commit pass would replay its lines into the baselines right after the
  // identity check). Asked only when nothing is recorded, so the full
  // bucket read is rare.
  private async hasRepoState(): Promise<boolean> {
    const pluginDir = `${this.deps.vault.configDir}/plugins/${this.deps.selfPluginId}`;
    if (await this.deps.vault.adapter.exists(normalizePath(progressFilePath(pluginDir)))) return true;
    if ((await this.deps.baselines.allPaths()).length > 0) return true;
    if ((await this.deps.journal.load()) !== null) return true;
    return (await this.listQueueIds()).length > 0;
  }

  private async listQueueIds(): Promise<string[]> {
    const root = normalizePath(
      `${this.deps.vault.configDir}/plugins/${this.deps.selfPluginId}/${QUEUE_DIRNAME}`,
    );
    if (!(await this.deps.vault.adapter.exists(root))) return [];
    const listing = await this.deps.vault.adapter.list(root);
    return listing.folders
      .map((f) => {
        const slash = f.lastIndexOf("/");
        return slash >= 0 ? f.slice(slash + 1) : f;
      })
      .sort();
  }

  private async fireQueueDepth(): Promise<void> {
    if (!this.deps.onQueueDepthChanged) return;
    try {
      this.deps.onQueueDepthChanged((await this.listQueueIds()).length);
    } catch (err) {
      this.deps.logger.warn("Sync2 fireQueueDepth failed", {
        err: `${err}`,
      });
    }
  }

  private derivePluginIds(paths: string[]): string[] {
    const prefix = `${this.deps.configDir}/plugins/`;
    const ids = new Set<string>();
    for (const p of paths) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash > 0) ids.add(rest.slice(0, slash));
    }
    return [...ids];
  }

  private logDrainSummary(r: DrainResult): void {
    // Conflicts as the user knows them (owner, 2026-10-09) — the old
    // `conflicts:` here was the number of conflict DECISIONS this run and
    // misled. filesInConflict = ledger entries with a copy (files kept from
    // the server until resolved; the badge counts the same files, but only
    // while a copy differs on disk); trackedConflicts = all tracked copies;
    // newTrackedConflicts = copies born or appended this run (a replace is
    // not new). From the records the drain just saved — no disk reads.
    let filesInConflict = 0;
    let trackedConflicts = 0;
    try {
      for (const entry of this.deps.conflictStore.getCachedState().entries.values()) {
        if (entry.siblings.length > 0) filesInConflict++;
        trackedConflicts += entry.siblings.length;
      }
    } catch {
      // A store that cannot be read is not the log line's problem.
    }
    this.deps.logger.info("Sync2 drain done", {
      pushedCommits: r.pushedCommits.length,
      pulled: r.vaultStepWrites.length,
      removed: r.vaultStepRemoves.length,
      filesInConflict,
      trackedConflicts,
      newTrackedConflicts: r.newConflictCopies.length,
      layer2Corrections: r.layer2Corrections.length,
      finalizedMerge: r.finalizedMergeSha !== null,
      vaultStepErrors: r.vaultStepErrors,
    });
  }
}

export default Sync2Manager;
