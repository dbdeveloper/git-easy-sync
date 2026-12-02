// Originally authored by Silvano Cerza (https://silvanocerza.com).
// Modified by Claude Code under the attentive guidance of Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import { cleanSyntheticConflicts, type DotSpaceScope } from "./sync2/synthetic-conflicts";
import type { SyntheticCopy } from "./sync2/conflict-model";
import {
  App,
  EventRef,
  MarkdownView,
  Menu,
  Platform,
  // §4.1 — the public API pair. `requireApiVersion` does the comparison
  // itself, which is why we do not write one here.
  requireApiVersion,
  apiVersion,
  Plugin,
  WorkspaceLeaf,
  Notice,
  TFile,
  normalizePath,
  requestUrl,
  setTooltip,
} from "obsidian";
import {
  isLayoutRestoreFresh,
  layoutForRestore,
  historyDeletedOrphans,
} from "./diff2/history-deleted-lifecycle";
import { GitHubSyncSettings, DEFAULT_SETTINGS } from "./settings/settings";
import GitHubSyncSettingsTab from "./settings/tab";
import { pluginsDataJsonToggleState } from "./settings/toggle-rules";
import { autoMergeLimitBytes } from "./settings/auto-merge-size";
import {
  deconflictDeviceLabel,
  MIGRATION_DEVICE_LABEL,
} from "./sync2/conflict-siblings";
import {
  runMigrationFull,
  runMigrationResume,
  migrationReportText,
  isMigrationDone,
  type MigrationDeps,
  type MigrationResult,
} from "./sync2/gitignore-migration";
import { GitignoreAnalysisModal } from "./sync2/views/gitignore-analysis-modal";
import { GitignoreWarningModal } from "./gitignore-editor/gitignore-warning";
import { GitignoreEditorModal } from "./gitignore-editor/gitignore-editor-modal";
import {
  GitignoreEditorView,
  GITIGNORE_EDITOR_VIEW_TYPE,
} from "./gitignore-editor/gitignore-editor-view";
import type { GitignoreEditorDeps } from "./gitignore-editor/gitignore-editor-panel";
import { bringLeafToFront } from "./bring-to-front";
import { enforceIfRootGitignore } from "./gitignore-editor/after-history-write";
import { forgetReplacedConflictCopy } from "./diff2/forget-replaced-copy";
import { closeEditorsOfVanishedCopies } from "./diff2/close-vanished-copies";
import { copyAtPathMatchesBase, baseFacts } from "./sync2/conflict-live";
import { allLeaves, explorerClickTarget } from "./explorer-click";
import { GitignoreDecisionModal } from "./sync2/views/gitignore-modal";
import { deleteMigratedFromRemote } from "./sync2/gitignore-remote-cleanup";
import {
  learnGitIdentity,
  resolveGitIdentity,
} from "./sync2/git-identity";
import Logger from "./logger";
import { describeError, calculateGitBlobSHA } from "./utils";
import GithubClient from "./github/client";
import GI, { whitelistedGitignoreDirs } from "./gi";
import HotMetadataStore, { type RemoteIdentity } from "./sync2/hot-metadata";
import { engineConnection, engineIdentity, fieldsMatchRecord } from "./sync2/engine-connection";
import { copySettingsIfWorking, readSettingsCopy } from "./sync2/settings-copy";
import { ConnectionChangedModal } from "./ui/connection-changed-modal";
import { PluginDataDamagedModal } from "./ui/plugin-data-damaged-modal";
import { probeGitHubConnection, type ProbeHttpGet } from "./settings/connection-probe";
import FileBaselinesStore, { BASELINES_DIRNAME } from "./sync2/file-baselines";
import { AtomicWriteRecovery, atomicWriteFile, restoreMissingFromBackup } from "./sync2/atomic-write";
import {
  claimCurrentCopy,
  dropQueuedForAfterReload,
  isRetiredCopy,
  queueForAfterReload,
  retireThisCopy,
  takeQueuedForAfterReload,
  untilPreviousCopyStopped,
} from "./sync2/live-drains";
import ChangeDetector, { MAX_SYNC_FILE_BYTES, type ScanPlan } from "./sync2/change-detector";
import { CancelSignal } from "./cancel-signal";
import GitignoreInvariants from "./sync2/gitignore-invariants";
import GitignoreSeedStore from "./sync2/gitignore-seeds";
import { pluginUpdatedText, readPluginVersion } from "./sync2/plugin-js";
import { LogViewerView, LOG_VIEWER_VIEW_TYPE } from "./log-viewer/log-viewer-view";
import { LogViewerModal } from "./log-viewer/log-viewer-modal";
import { LogFileView, LOG_FILE_VIEW_TYPE } from "./log-viewer/log-file-view";
import { switchLogExtension, type LogExtensionResult } from "./log-viewer/log-extension";
import type { LogViewerDeps } from "./log-viewer/log-viewer-panel";
import { logViewerTarget } from "./log-viewer/log-open-target";
import { crashLogFileNameFor } from "./logger";
import { settleSelfUpdateBaselines } from "./sync2/self-update-applied";
import DeletedStore from "./diff2/deleted-store";
import { HistoryCache, historyReferencedShas } from "./diff2/history-cache";
import { Sync2Manager, type DrainStatus } from "./sync2/sync2-manager";
import { IntervalScheduler } from "./sync2/interval-scheduler";
import ConflictStoreV2, { CONFLICTS_FILE } from "./sync2/conflict-store-v2";
import BatchWriter from "./sync2/batch-writer";
import BatchClaimer from "./sync2/get-batch";
import SyncStore from "./sync2/sync-store";
import CommitStats from "./sync2/commit-stats";
import DrainJournal from "./sync2/drain-journal";
import SiblingTx from "./sync2/sibling-tx";
import BatchHistorySource from "./sync2/batch-history-source";
import { ConflictAnalyzer } from "./sync2/conflict-analyzer";
import { ConflictWatcher } from "./sync2/conflict-watcher";
import { FolderWatcher } from "./sync2/folder-watcher";
import {
  buildStatusMenu,
  diffTooltip,
  statusBarSuffix,
  statusMenuState,
  syncRibbonTooltip,
  type MenuActionKey,
} from "./status-bar-model";
import { readNetworkErrorMark } from "./sync2/network-boundary";
import type { SyncFailure } from "./status-bar-model";
import {
  commitWaitsNoticeText,
  progressNoticeText,
  syncSummaryText,
  syncFailedNoticeText,
  syncStartedNoticeText,
  renderNoticeState,
  nextNoticeDeadline,
  EMPTY_NOTICE_STATE,
  type NoticeState,
  type NoticeSection,
  commitStartedNoticeText,
  checkingAllFilesNoticeText,
  checkingNoticeText,
  commitDoneNoticeText,
} from "./sync-progress-model";
import WorkerClient from "./worker/worker-client";
import { PreSyncConflictModal } from "./sync2/views/pre-sync-conflict-modal";
import { autoFocusFor, editingFor, highlightFor } from "./settings/diff-editor-defaults";
import { TrashWatcher } from "./diff2/trash-watcher";
import { recoverAutosaveDirs } from "./diff2/onload-recovery";
import { setAutosaveRoot, AUTOSAVE_ROOT, autosaveDir } from "./diff2/autosave-store";
import { closeAllEditorWindows } from "./diff2/recovery-dialog";
import {
  hasResetMarker,
  hasKeepSettingsResetMarker,
  removeKeepSettingsResetMarker,
  removeResetMarker,
  resetRuntimeState,
  wipeRuntimeDir,
} from "./sync2/reset";
import { DiffPanelView, DIFF2_PANEL_VIEW_TYPE, type DiffEditViewDeps } from "./diff2/diff-panel-view";
import { DiffEditorView, DIFF2_EDITOR_VIEW_TYPE } from "./diff2/diff-editor-view";
import { findRightNeighborIndex, openOriginLeaf, sameWindowLeaves, type Rect } from "./diff2/split-nav";
import {
  DiffHistoryView,
  DIFF2_HISTORY_VIEW_TYPE,
  type DiffHistoryViewDeps,
} from "./diff2/diff-history-view";
import {
  fetchRemoteVersionContent,
  historyIsoTimestamp,
  type HistoryVersion,
} from "./diff2/history-versions";
import {
  alignOpenDescs,
  ephemeralAutosaveIdFromState,
  findExistingHistoryLeaf,
  openDescFor,
  openGuard,
  overlapAction,
  planBackNav,
  type DiffEditorOrigin,
  type EditorTabState,
} from "./diff2/editor-tabs";
import { EditorBusyModal } from "./diff2/recovery-dialog";
import {
  autosaveIdForEntry,
  findAllConflicts,
  findGitignoreDisputes,
  pendingConflictSummary,
  syntheticFromDotSpace,
  toEntries,
  type ConflictEntry,
} from "./diff2/synthetic-detector";
import { setWordDiffPerfSink } from "./diff2/word-level-diff";
import { setAtomicWritePerfSink, setViewPreserveHook } from "./sync2/atomic-write";
import { setCommitStepSink } from "./diff2/exit-commit";
import { writePreservingOpenViews } from "./preserve-open-views";
import { TokenExpiredModal } from "./sync2/views/token-expired-modal";
import { CancelSyncModal } from "./sync2/views/cancel-sync-modal";
import { AuthError, BranchMissingError } from "./errors";
import { CreateBranchModal } from "./ui/create-branch-modal";
import { TokenExpiredFlag } from "./token-expired-flag";
import {
  runSelfUpdateBootloader,
  systemReplaceFile,
  extractAffectedPluginId,
  discardStagedSelfUpdate,
  hasStagedSelfUpdate,
} from "./sync2/plugin-update-bootloader";
import manifest from "../manifest.json";

// How long the brief local-phase notices stay visible. 700ms is the
// sweet spot — long enough to read "Commit 3 files" without rushing,
// short enough that consecutive Sync clicks don't stack notices.
const BRIEF_NOTICE_MS = 700;
// §II.16 — how long a sync may stay silent before it starts reporting.
// Owner decision 2026-09-25: the complaint was "pauses over 3-4 seconds
// feel burdensome", so the notice appears BEFORE that becomes true.
// §8.1.5b — how long a Sync click waits for the analysis before saying so.
// The same 3 s the owner named: below it a dialog is noise, above it
// silence is a hang.
const ANALYSIS_QUIET_MS = 3000;
const SYNC_PROGRESS_DELAY_MS = 2000;
// ⚠️ A SECOND, shorter gate — for the START lines, not the counters
// (owner, 2026-10-03). "Committing…" and "Syncing with GitHub" must
// earn their place by the work lasting this long; a phase that settles
// sooner never shows one, so a sync with nothing to do reads
// "Nothing to commit / Sync done" instead of four strings in a blink.
// Raised 500 → 700 the same day: at 500 they still appeared on the
// owner's vault, which is the only measurement that counts here.
const PHASE_START_DELAY_MS = 700;
// COMMIT-PASS-PERF §3.1 (owner, 2026-10-05): a commit phase gets its line
// only when it is FORECAST to take longer than this — human reading
// time, not machine speed. Replaces the commit's timers; the drain's
// (PHASE_START_DELAY_MS above, SYNC_PROGRESS_DELAY_MS) are unchanged.
// Lowered 2000 → 1500 the same day: on the owner's vault the forecast
// came out ~1.7× low (read and write records are single fast calls).
const COMMIT_FORECAST_MS = 1500;
// No statistics yet (the first commit after a RESET or after installing
// this build): there is no forecast, so the counter is shown only for a
// commit that is big by these plain measures (owner, 2026-10-05) —
// otherwise "Checking all files…" stays until the result.
const NO_STATS_COUNTER_MIN_FILES = 500;
// …and the opening "Checking all files…" is not shown at all when the
// vault has fewer VISIBLE files than this (owner, 2026-10-05; raised
// 10 → 50 the same day — fifty notes commit just as instantly): a first
// sync into a practically empty vault commits in milliseconds, so the
// line would only blink — the data is about to flow FROM the server.
// getFiles() sees notes only, not the dot-space; that is the point
// ("this is Obsidian, not a store of hidden files"). The plan-stage
// counter rule above still applies, dot-space included.
const NO_STATS_LINE_MIN_VISIBLE_FILES = 50;
const NO_STATS_COUNTER_MIN_BYTES = 100 * 1024 * 1024;
// How long the closing line ("Sync done — …") stays after the operation
// ends. The user has been watching this notice, so it does not need the
// dwell time of a toast that appears out of nowhere — a second is the
// owner's call.
const SYNC_SUMMARY_LINGER_MS = 1000;
// The drain's last word without numbers ("Sync done", "Sync canceled"):
// half a second longer than the commit's (owner, 2026-10-26). A commit
// line still showing leaves together with it (settleDrainSection).
const SYNC_DONE_LINGER_MS = 1500;
// …except the summary WITH numbers ("Sync done — 1 sent, 454 received"):
// a second was too short to read them (owner, 2026-10-05). The bare
// "Sync done" keeps the second above — it is read at a glance.
const SYNC_SUMMARY_WITH_COUNTS_MS = 2000;
// …and with a plugin line under it ("9 plugins updated"), 2.5 s: one
// more line to read (owner, 2026-10-05). Our OWN reload is held back
// past it — the reload tears this instance down, and the notice with it.
const SYNC_SUMMARY_WITH_PLUGINS_MS = 2500;
// "Nothing to commit" INSIDE a Sync holds this long at most (owner,
// 2026-10-26). Normally something else ends it first: the drain's
// summary takes both lines away together, or a drain that found real
// work (its counters appear) takes this line away. The timer is only the
// fallback when neither comes.
const NOTHING_TO_COMMIT_IN_SYNC_MS = 10_000;
const SELF_RELOAD_DELAY_MS = SYNC_SUMMARY_WITH_PLUGINS_MS + 250;

// The "sync in progress" window shows at least this long before the sync's
// end may close it — shorter would read as a blink (owner, 2026-10-10).
const CANCEL_MODAL_MIN_SHOW_MS = 1500;
// The "too large for the repo" pop-up, shown on every commit pass per file
// (owner, 2026-10-11: at least 5 s on screen).
const TOO_LARGE_NOTICE_MS = 8000;

// §35 — the automatic "Sync skipped: token expired" toast. Longer than
// BRIEF_NOTICE_MS: it carries actionable words the user must actually read,
// and (unlike a "Sync done" flash) it's a problem they need to notice.
const SYNC_SKIPPED_NOTICE_MS = 2000;

// Delay before the startup sync fires after layout-ready. Long enough for
// Obsidian's own startup config-write storm to FINISH —
// at launch Obsidian rewrites .obsidian/app.json / appearance.json /
// core-plugins.json (loading core plugins, applying appearance), and a sync that
// races it reads transient versions → spurious "modified" detections + the
// ENOENT vanish window (SYNC2 §7.7). A field log on Android showed the storm
// still active ~1.9 s after onload, so 1500 ms wasn't enough; 5 s clears it with
// margin while staying imperceptible-enough for a startup sync. Manual [Sync]
// is unaffected (fires immediately). See the onLayoutReady startup-sync block.
// (It once also let an outgoing copy's drain stop across a reload; the
// start-up wait in onload does that now — live-drains.ts, chapter 6.)
const STARTUP_SYNC_DELAY_MS = 5000;

// Internal Obsidian plugin-manager surface we touch for the
// BRAT-style auto-reload (§20/§21). None of these are in the public
// typings; we feature-detect each.
interface ObsidianPluginManager {
  enabledPlugins?: Set<string>;
  disablePlugin?: (id: string) => Promise<void>;
  // Unloads AND drops the id from community-plugins.json. Used for a
  // plugin the sync REMOVED (owner, 2026-10-05): re-enabling it is a
  // deliberate act, on each device.
  disablePluginAndSave?: (id: string) => Promise<void>;
  // ⚠️ Returns `false` on failure rather than throwing (§2.3, verified
  // in 1.12.7 and 1.13.4). Typed as possibly-void because that is an
  // internal detail and not a contract — see reloadPluginById.
  enablePlugin?: (id: string) => Promise<boolean | undefined | void>;
  // The live instance map. `loadPlugin` writes it BEFORE awaiting
  // `onload()`, so its presence is necessary but not sufficient (§4.2).
  plugins?: Record<string, unknown>;
}

function pluginManagerOf(app: App): ObsidianPluginManager | undefined {
  return (app as unknown as { plugins?: ObsidianPluginManager }).plugins;
}

// True when the reload mechanism is available: the `disablePlugin` +
// `enablePlugin` pair.
//
// ⚠️ `reloadPlugin` is NOT looked for any more (§2.4). It has ZERO
// occurrences in 1.12.7 and 1.13.4 alike, so the feature-detect we used
// to run always fell through — including on desktop, contrary to the
// comment that lived here. Keeping it would also have cost us the
// report: it returns void, so a path through it could never be judged.
function canReloadPlugins(pm: ObsidianPluginManager | undefined): boolean {
  if (!pm) return false;
  return (
    typeof pm.disablePlugin === "function" &&
    typeof pm.enablePlugin === "function"
  );
}

// The version of the plugin instance Obsidian is RUNNING, if it says.
// Read before a reload replaces the instance.
function runningPluginVersion(
  pm: ObsidianPluginManager | undefined,
  id: string,
): string | null {
  const v = (pm?.plugins?.[id] as { manifest?: { version?: unknown } } | undefined)
    ?.manifest?.version;
  return typeof v === "string" && v.length > 0 ? v : null;
}

// What a reload attempt actually did. `reason` is for the log; the
// Notice says something the user can act on instead.
type ReloadOutcome = { ok: true } | { ok: false; reason: string };

// §4.1 — should we leave this plugin alone instead of reloading it?
//
// ⚠️ A HEURISTIC, not a mirror of an Obsidian rule, and the two halves
// differ in kind:
//
//   • `minAppVersion` is NOT enforced by Obsidian at all (§2.1 —
//     verified by grep in 1.12.7 and 1.13.4: the field appears twice in
//     the whole bundle, neither time in `enablePlugin`). It is the
//     AUTHOR'S CLAIM about what their code needs, and it correlates
//     well: Templater raised it to 1.13.0 precisely because it started
//     using a class that appeared in 1.13.0.
//   • `isDesktopOnly` on mobile IS Obsidian's own rule
//     (`!isDesktopApp && manifest.isDesktopOnly → return false`), so
//     here we are mirroring, not guessing.
//
// Both miss in the same harmless direction and the costs are asymmetric:
// a wrong skip costs the user one restart, a wrong reload costs them a
// working plugin mid-session. Hence a missing or unreadable manifest
// skips too — we cannot judge, so we do not touch.
//
// The author forgetting to raise `minAppVersion` is the real miss, and
// nothing here can catch it. That is what §4.2's honest report is for.
function reloadSkipReason(
  manifestText: string | null,
  isDesktopApp: boolean,
): string | null {
  if (manifestText === null) return "manifest.json not readable";
  let manifest: { minAppVersion?: unknown; isDesktopOnly?: unknown };
  try {
    manifest = JSON.parse(manifestText) as typeof manifest;
  } catch {
    return "manifest.json is not valid JSON";
  }
  if (manifest === null || typeof manifest !== "object") {
    return "manifest.json is not an object";
  }
  if (!isDesktopApp && manifest.isDesktopOnly === true) {
    // Not over-caution: the plugin may be RUNNING on this phone because
    // an older version had no such flag, in which case it is in
    // `enabledPlugins` and the "skip disabled plugins" filter never
    // fires. Reloading would disable it successfully and then fail to
    // enable it — Obsidian's own gate — killing a working plugin.
    return "the new version is desktop-only and this is mobile";
  }
  const min = manifest.minAppVersion;
  // Absent is not a problem: plenty of manifests omit it, and Obsidian
  // never reads it anyway.
  if (typeof min !== "string" || min.trim() === "") return null;
  // ⚠️ `requireApiVersion` is the PUBLIC API and does the comparison
  // itself. Writing our own would reintroduce the major.minor folding
  // that makes "needs 1.13.4, we have 1.13.0" look satisfied.
  if (!requireApiVersion(min)) {
    return `needs Obsidian ${min}, this is ${apiVersion}`;
  }
  return null;
}

// Reload a plugin by id: disable, then enable — what BRAT does, and the
// only mechanism that exists (§2.4). The caller schedules this on a
// timeout so the current stack unwinds before `disablePlugin(self)`
// tears the running instance down; the new code is already on disk (the
// marker swap completed), so `enablePlugin` loads it.
//
// ⚠️ THE RESULT IS NOT DISCARDED ANY MORE (§4.2) — that is the whole
// point of this function's shape. It used to return `Promise<void>`, so
// `.then(() => log("done"))` printed a guaranteed false green: the
// incident of 2026-08-02 logged exactly that line over a plugin that had
// just been unloaded and could not be loaded back.
//
// Failure is a DISJUNCTION of two weak signals, because neither is
// trustworthy alone (§2.7 — this is all observed behaviour, not a
// contract):
//
//   • `enablePlugin` returning false — correct today, but an internal
//     detail that could become `void` tomorrow;
//   • `pm.plugins[id]` missing — has its own hole, since `loadPlugin`
//     assigns the map entry BEFORE awaiting `onload()`, so a plugin
//     that throws in onload stays in the map.
//
// A genuine success makes both false, so the conjunction raises no
// spurious alarm.
//
// ⚠️ NEVER `enabledPlugins.has(id)`: bare disable/enable do not touch
// that set (§2.5), so it answers `true` no matter what happened.
async function reloadPluginById(app: App, id: string): Promise<ReloadOutcome> {
  const pm = pluginManagerOf(app);
  if (!pm) return { ok: false, reason: "app.plugins unavailable" };
  if (
    typeof pm.disablePlugin !== "function" ||
    typeof pm.enablePlugin !== "function"
  ) {
    return { ok: false, reason: "no disablePlugin/enablePlugin pair" };
  }
  await pm.disablePlugin(id);
  const result = await pm.enablePlugin(id);
  if (result === false) {
    return { ok: false, reason: "enablePlugin returned false" };
  }
  if (pm.plugins !== undefined && pm.plugins[id] === undefined) {
    return { ok: false, reason: "no plugin instance after enable" };
  }
  return { ok: true };
}

// Plugin entry point. Orchestrates Sync2Manager + ConflictStore;
// commands, ribbons, settings tab, and IntervalScheduler wiring live
// here.
export default class GitHubSyncPlugin extends Plugin {
  settings: GitHubSyncSettings;
  // Sync2Manager + ConflictStore are constructed once during onload
  // and live for the plugin's lifetime. No more nullable engine
  // pointers — the runtime is single-engine.
  sync2Manager!: Sync2Manager;
  // THE SWITCH: v2 (conflicts.json) is the ONLY conflict store now —
  // the drain writes it, the UI reads it.
  conflictStoreV2!: ConflictStoreV2;
  // History's local-versions reader over the queue (meta.json +
  // sync_store).
  batchHistorySource!: BatchHistorySource;
  // TODO 63 — History's downloaded versions, kept in sync_store.
  historyCache!: HistoryCache;
  syncStore!: SyncStore;
  githubClient: GithubClient | null = null;
  // What the engine addresses on GitHub: the RECORDED owner / repository /
  // branch, the Settings fields only when nothing is recorded (owner,
  // 2026-11-21 — no on-the-fly change; see sync2/engine-connection.ts).
  // Set in initSync2; the History deps fall back to the fields before it.
  private engineSettings: GitHubSyncSettings | null = null;
  conflictWatcher!: ConflictWatcher;
  // GITKEEP I15 — folder events mark the commit's folder journal.
  private folderWatcher: FolderWatcher | null = null;
  conflictAnalyzer!: ConflictAnalyzer;
  // diff2 trash subsystem (see docs/DIFF2_IMPLEMENTATION_PLAN.md §R3).
  private trashWatcher: TrashWatcher | null = null;
  // Set when a self-reload has been scheduled (the plugin's own files were
  // just updated by a sync). Work that needs the network must not start
  // after this: the reload kills the worker underneath it.
  private selfReloadPending = false;
  // Our own disable + enable is under way (set right before it): the
  // onunload it runs carries the queue across (live-drains.ts); any other
  // onunload drops it.
  private selfReloadInProgress = false;
  // The scheduled reload (handlePluginsAffectedReload). Cleared in onunload:
  // a switched-off copy's timer used to fire anyway — disable + enable of
  // our own id switched the plugin back ON (owner, 2026-11-27).
  private reloadTimer: number | null = null;
  logger!: Logger;
  // E1 (TODO §5) — persistent `.runtime/token_expired` marker; in-memory authoritative,
  // file best-effort. Set/cleared per-drain (note()) + on the settings probe;
  // read by the §7 status-bar menu (isExpiredCached) + Settings.
  tokenExpiredFlag: TokenExpiredFlag | null = null;
  // Shared Worker orchestra controller — lazy-init at onload, kept
  // alive for the plugin lifetime, terminated on onunload. Stage 4
  // routes hot-path CPU operations (SHA computation, base64 decode,
  // 3-way merge) through this orchestra. Threshold-gated: small
  // inputs run inline on the main thread; only large ones round-trip
  // to the worker pool.
  workerClient!: WorkerClient;
  private syncCancel?: CancelSignal;
  // Exposed for the settings tab's "Push plugins data.json" toggle,
  // which reads/writes the allow line directly via this owner.
  invariants!: GitignoreInvariants;
  gitignoreSeeds!: GitignoreSeedStore;
  deletedStore!: DeletedStore;
  // COMMIT-PASS-PERF 3a — held so RESET can forget it (reinitStores).
  commitStats?: CommitStats;
  // Metadata stores — durable references so reset can re-init their
  // in-memory state after wiping .runtime/ (RESET-PLUGIN O2).
  hotMeta!: HotMetadataStore;
  baselines!: FileBaselinesStore;
  // §35 token-expiry UX. The old once-per-hour throttle is GONE: a
  // user-initiated Sync while the token is expired must re-open the modal
  // EVERY time (the field-reported "close it once, next Sync stays silent" bug).
  // Background/automatic surfaces never open the modal at all (they show a brief
  // "Sync skipped" Notice), so nothing needs throttling. This flag only stops a
  // DUPLICATE modal stacking while one is already open; it clears via the
  // modal's onClosed hook so the next Sync re-opens a fresh one.
  private tokenExpiredModalOpen = false;

  // UI elements that come and go with toggle settings.
  statusBarItem: HTMLElement | null = null;
  syncRibbonIcon: HTMLElement | null = null;
  // Why the last sync could not reach GitHub (no network, other devices
  // syncing, GitHub's request limit) — the `.sync_network_error` mark,
  // null when there is none (owner, 2026-11-15). Turns the sync icon red
  // and is shown in Settings; read from disk at start and after every
  // drain, so it survives a restart.
  syncFailure: SyncFailure | null = null;
  // Settings → GitHub sync status repaints itself when the mark changes.
  networkErrorRepaint: (() => void) | null = null;
  // E2 (TODO §6): the conflict count is folded into the single "GitHub"
  // status-bar item (statusBarItem) — the separate 🔀 indicator was removed.
  // SYNC2 §4.3: the ribbon sync-icon's badge now shows
  // push-queue depth (count of pending batches in .push-queue/),
  // not the unresolved-conflict count. Fed by Sync2Manager's
  // onQueueDepthChanged callback.
  ribbonPendingBatchesBadge: HTMLElement | null = null;
  // 2.0.2-beta2: parallel badge for the [Commit] ribbon icon. The
  // badge follows whichever icon is visible — when [Sync] is
  // hidden but [Commit] is shown, the user still sees the queue
  // depth on the icon they CAN see. See refreshRibbonPendingBatchesBadge.
  commitRibbonPendingBatchesBadge: HTMLElement | null = null;
  // E3 (R2.7.4) — separate diff-panel ribbon icon + its own conflict-count
  // badge (red; unresolved conflicts). Independent of the sync/commit badge
  // routing — green=outgoing commits, red=conflicts needing attention.
  diffRibbonIcon: HTMLElement | null = null;
  diffRibbonConflictBadge: HTMLElement | null = null;
  // 2.0.2-beta2: latest known queue depth, kept here so a settings
  // toggle that hides one icon and shows another can repaint the
  // badge without re-querying the on-disk queue.
  private currentQueueDepth: number = 0;

  // Vault listeners — sibling-file delete/rename closes the matching
  // conflict record. Refs kept so we can offref them on unload.
  vaultDeleteListener: EventRef | null = null;
  vaultRenameListener: EventRef | null = null;

  // §4.5.3 (B3) — cross-fast-reload layout restore. Obsidian removes our diff2 leaves
  // on disable and does NOT restore them on enable (unlike a quit, where workspace.json
  // restores everything). By the time onunload runs our leaves are ALREADY closed, so
  // getLayout() there would miss them — instead we keep the last STABLE full-workspace
  // snapshot (debounced on layout-change, so mid-teardown states are skipped) and write
  // THAT in onunload. The next onload replays it iff FRESH.
  //
  // TTL is deliberately SMALL (3s). We restore the WHOLE workspace (changeLayout), so a
  // stale restore after a DELIBERATE disable would CLOBBER any window rearranging the
  // user did before re-enabling. The restore itself is INSTANT (changeLayout only lays
  // out the windows; the heavy version-data loads AFTERWARDS, async, and doesn't affect
  // this gap), so the onunload→onLayoutReady gap is ~1s and does NOT grow with vault
  // size / data volume. 3s covers it with margin while keeping the clobber window tiny.
  private static readonly LAYOUT_RESTORE_TTL_MS = 3_000;
  private lastStableLayout: unknown | null = null;
  private layoutCaptureTimer: number | null = null;
  // Auto-sync timer id (Window.setInterval handle). Retained for the
  // registerInterval() bookkeeping Obsidian wants on unload; the
  // tick + startup logic itself lives in IntervalScheduler.
  private syncIntervalId: number | null = null;
  private intervalScheduler!: IntervalScheduler;
  // Pending startup-sync timer (set in onLayoutReady, cleared on fire
  // or in onunload). Delaying the startup sync avoids racing Obsidian's
  // start-up config writes (STARTUP_SYNC_DELAY_MS).
  private startupSyncTimer: number | null = null;
  // TODO 63 — set at the START of a disable, before Obsidian closes our
  // tabs (see the register() call after the History view's registerView).
  private unloading = false;

  // 2.0.2-beta2: ribbon "syncing" affordance. A drain-status
  // subscription toggles a CSS class on the ribbon icons while a
  // drain runs (spin + accent tint). `drainRunning` caches the
  // latest state so an icon created AFTER a drain starts (layout
  // ready races, settings toggles) picks up the right look.
  private drainStatusRibbonUnsub: (() => void) | null = null;
  private drainRunning = false;

  async onUserEnable(): Promise<void> {
    // No settings = onload stopped at the self-update bootloader (it
    // applied a staged update and a reload replaces this instance).
    // Obsidian still calls this after a click-enable; the fresh
    // instance answers instead (field bug 2026-10-05).
    if (this.settings === undefined) return;
    if (!this.isConfigured()) {
      new Notice("Go to settings to configure syncing");
    }
  }

  async onload(): Promise<void> {
    const startedAt = Date.now();
    try {
      // Two plugin copies (chapter 6; owner, 2026-11-27). Obsidian does not
      // wait for the previous copy's onunload: after a disable + enable, an
      // update by another tool or our own reload, its code runs on until its
      // next await fails. So, before ANYTHING touches the disk: take the
      // current-copy place (from here on the old copy starts no write), then
      // wait until it has nothing in flight — no drain, no crash-safe write.
      // live-drains.ts has the rules.
      claimCurrentCopy();
      await untilPreviousCopyStopped();
      // RESET-PLUGIN O6 — THE VERY FIRST check at load, before every
      // other recovery (self-update bootloader, atomic-write sweep,
      // conflict/autosave recovery): a surviving .reset-in-progress
      // marker cancels them all — the state they would "recover" was
      // condemned by a reset the user already confirmed. Replay the
      // tail: wipe .runtime/ → settings = DEFAULTS → marker gone.
      // Logger doesn't exist yet; failures go to console and leave
      // the marker in place so the next load retries.
      // A Reset throws the staged build of this plugin away too (owner,
      // 2026-11-27, chapter 6), so a Reset cut off does that first — here,
      // BEFORE the bootloader below, which would otherwise install the
      // build, or the part of it the cut left whole.
      const ownPluginDir = `${this.app.vault.configDir}/plugins/${manifest.id}`;
      try {
        if (await hasResetMarker(this.app.vault, manifest.id)) {
          await discardStagedSelfUpdate(this.app.vault.adapter, ownPluginDir);
          await wipeRuntimeDir(this.app.vault, manifest.id);
          // The settings are NOT loaded yet (loadSettings runs below), so
          // there is no live object to reset in place and nobody holds a
          // reference to one: the defaults simply become the settings.
          // This line used to call resetSettingsInPlace(), whose
          // Object.keys(undefined) threw; the catch kept the marker, and
          // every later start wiped .runtime/ again while the settings
          // were never reset (found 2026-11-20, tests/main-interrupted-
          // reset.test.ts).
          this.settings = Object.assign({}, DEFAULT_SETTINGS);
          await this.saveSettings();
          await removeResetMarker(this.app.vault, manifest.id);
          this.logger?.warn("An interrupted reset was completed on load");
          try {
            new Notice(
              "Git Easy Sync: an interrupted reset was completed.",
              8000,
            );
          } catch {
            // Notice may be unavailable in some environments
          }
        }
        // The window's Reset keeps the settings (owner, 2026-11-21): an
        // interrupted one is finished by the wipe alone — the token and the
        // fields the person typed stay. After the full Reset above, which
        // has wiped already, this only drops its marker.
        if (await hasKeepSettingsResetMarker(this.app.vault, manifest.id)) {
          await discardStagedSelfUpdate(this.app.vault.adapter, ownPluginDir);
          await wipeRuntimeDir(this.app.vault, manifest.id);
          await removeKeepSettingsResetMarker(this.app.vault, manifest.id);
          this.logger?.warn("An interrupted settings-keeping reset was completed on load");
        }
      } catch (err) {
        try {
          console.error(
            "[git-easy-sync] interrupted-reset catch-up failed; will retry next load",
            err,
          );
        } catch {
          // ignore
        }
      }

      // 2.0.2-beta2 self-update bootloader. Runs BEFORE loadSettings,
      // before logger init, before anything else — handles pending
      // ges-tmp + marker pairs for OUR plugin's main.js /
      // manifest.json / styles.css left by a previous self-update
      // that crashed mid-protocol. If the bootloader applies any
      // swap, it schedules reloadPlugin and we ABORT the rest of
      // onload (we'll be re-entered with the NEW code in ~500ms).
      try {
        const bootloaderResult = await runSelfUpdateBootloader({
          adapter: this.app.vault.adapter,
          pluginDir: `${this.app.vault.configDir}/plugins/${manifest.id}`,
          pluginLabel: manifest.id,
          fromVersion: manifest.version,
          // Main-thread hash, deliberately: this runs before the worker
          // orchestra exists, and it hashes a few hundred KB only when
          // an update is actually waiting (measured elsewhere in this
          // project: 2 MB → ~6 ms).
          computeSha: calculateGitBlobSHA,
          reloadPlugin: () => this.reloadAfterBootloaderApplied(),
          notice: (msg, durationMs) => new Notice(msg, durationMs),
          // The computer's own rename: main.js replaced in one step, never
          // removed first (owner, 2026-11-30). Undefined on the phone.
          replaceFile: systemReplaceFile(this.app.vault.adapter),
        });
        if (bootloaderResult.action === "applied") {
          // Reload is scheduled. Don't continue onload — old code
          // would just run briefly then get torn down.
          return;
        }
      } catch (err) {
        // Bootloader is best-effort. If it throws, fall through to
        // normal onload — the next drain may recover.
        try {
          console.error(
            "[git-easy-sync] Self-update bootloader threw, continuing normal onload",
            err,
          );
        } catch {
          // ignore
        }
      }

      await this.loadSettings();
      this.logger = new Logger(
        this.app.vault,
        manifest.id,
        this.settings.enableLogging,
        this.settings.deviceLabel,
      );
      await this.logger.init();
      // TODO(perf) diagnostic — bridge the diff2 render layer's intra-chunk-diff timing to
      // the file log (it is a pure StateField update with no logger of its own). Fires only
      // for notable groups: a big group that hit the skip cap, or a char/word diff ≥15 ms.
      // Confirms the large-file freeze is avoided + catches any remaining render hitch.
      setWordDiffPerfSink((p) => this.logger.info("diff2 wordDiff", p));
      // TODO(perf) diagnostic — a 693 KB history [←] write blocked ~28 s; time atomicWriteFile
      // sub-steps (shared by diff2 [←] AND sync) to confirm the cost is Obsidian's modifyBinary
      // re-index, not our staging I/O. Logs only slow writes (≥200 ms).
      setAtomicWritePerfSink((p) => this.logger.warn("atomicWrite slow", p));
      setCommitStepSink((p) => this.logger.info("diff2 commitStep", p));
      // The ONE place windows are touched: atomicWriteFile/promoteInPlace invoke this for the
      // rename branch (large existing file / new file). Closes any tab showing `path` → runs
      // the write → reopens it fresh with cursor restored. Makes large writes (diff2 [←] AND
      // background sync-pull) not freeze / not lose the tab. Small files modify in place and
      // never reach this. See src/preserve-open-views.ts.
      setViewPreserveHook((path, write) => writePreservingOpenViews(this.app, path, write));
      // E1 — seed the persistent token-expired marker from disk (one exists()).
      this.tokenExpiredFlag = new TokenExpiredFlag(
        this.app.vault,
        `${this.app.vault.configDir}/plugins/${manifest.id}`,
        // §35 — repaint the red status-bar / ribbon on every latch transition
        // (a failed sync sets it; a Remote-Repository edit / probe clears it).
        () => this.refreshTokenExpiredUI(),
      );
      await this.tokenExpiredFlag.init();
      this.logger.info("Plugin onload start", {
        version: manifest.version,
        deviceLabel: this.settings.deviceLabel,
        enableLogging: this.settings.enableLogging,
        syncStrategy: this.settings.syncStrategy,
        configured: this.isConfigured(),
      });
      // Stage 7: surface the manual-migration notice once Logger
      // is initialised. Visible via the plugin log file AND as a
      // long-duration Notice so the user can act without trawling
      // the log.
      if (this.settingsMigrationNotice !== null) {
        this.logger.info(this.settingsMigrationNotice);
        try {
          new Notice(this.settingsMigrationNotice, 30000);
        } catch {
          // Notice may not be available in some environments
        }
      }

      this.settingsTab = new GitHubSyncSettingsTab(this.app, this);
      this.addSettingTab(this.settingsTab);
      this.logger.info("Plugin onload: settings tab registered");

      await this.initSync2();
      this.pluginDataDamaged = (await this.sync2Manager?.isDataDamaged()) ?? false;
      this.logger.info("Plugin onload: initSync2 done");

      this.app.workspace.onLayoutReady(() => {
        if (this.pluginDataDamaged) this.showDataDamaged();
        // One pass of the editor-tab cleaner over the restored layout.
        void this.closeVanishedCopyEditors();
        // §4.5.3 (B3) — replay a fresh saved layout (fast reload) so our windows return
        // in place; then start snapshotting the layout on every change so onunload has a
        // current pre-teardown snapshot. Restore FIRST (its changeLayout fires a
        // layout-change that the capture then records as the restored state).
        void this.restoreDiff2Layout().finally(() => {
          this.registerEvent(
            this.app.workspace.on("layout-change", () => this.scheduleLayoutCapture()),
          );
          this.scheduleLayoutCapture(); // seed the initial snapshot
          // §4.5.3 (B1) — after the restore settled, wipe orphaned history/deleted dirs.
          void this.sweepHistoryDeletedOrphans();
        });

        // GITKEEP I15/I16 — folder events first, then the start scan in the
        // background: both mark the same journal, so a folder made while
        // the scan runs is not lost. Here and not in onload: Obsidian
        // fires `create` for every existing item while the vault loads.
        if (this.sync2Manager) {
          this.folderWatcher = new FolderWatcher({
            vault: this.app.vault,
            mark: (f) => this.sync2Manager.markFolder(f),
          });
          this.folderWatcher.start();
          void this.sync2Manager.scanFolders().catch((err) =>
            this.logger.warn(".gitkeep: start scan failed", { err: `${err}` }),
          );
        }

        if (this.settings.showStatusBarItem) this.showStatusBarItem();
        if (this.settings.showSyncRibbonButton) this.showSyncRibbonIcon();
        if (this.settings.showCommitRibbonButton)
          this.showCommitRibbonIcon();
        if (this.settings.showDiffRibbonButton ?? true)
          this.showDiffRibbonIcon();

        // §35 — the surfaces now exist; paint the persisted token-expired state
        // (init() already seeded the flag) so a cold start with an expired token
        // shows the red "GitHub" word + red ribbon icon immediately.
        this.refreshTokenExpiredUI();
        // …and a sync that ended without a network before the restart.
        void this.refreshNetworkErrorUI();

        // Recompute now that the UI surfaces exist, so persisted conflicts paint on
        // first layout (ribbon badge / status bar / tooltip). The count comes from the
        // conflict model (the ledger plus the copies on disk, ConflictAnalyzer); it once
        // came from findAllConflicts, whose vault index is only ready at layout-ready,
        // which is why this recompute lives here.
        this.conflictAnalyzer?.invalidate();
        void this.conflictAnalyzer?.refresh();

        // A Commit or Sync asked while the PREVIOUS copy waited for our own
        // reload (owner, 2026-11-27, option б): run it now — one Commit,
        // then one drain. No startup delay: a reload is not Obsidian's
        // launch, so there is no config-write storm to wait out.
        void this.runQueuedAfterReload();

        // Delay BOTH the interval scheduler AND the startup sync past the
        // STARTUP_SYNC_DELAY_MS window — so NO timer (periodic tick or the
        // one-shot startup pulse) can race Obsidian's startup
        // config-write storm (SYNC2 §7.7); a prior copy's drain is waited
        // for at the top of onload (live-drains.ts). The scheduler arms a timer only for the
        // "On Interval" strategy (manual mode has none — owner, 2026-11-14);
        // the startup pulse only fires when opted in + configured. Tracked so
        // onunload can cancel the whole thing if we unload before it fires.
        this.startupSyncTimer = window.setTimeout(() => {
          this.startupSyncTimer = null;
          this.startSyncInterval();
          this.logger.info("Plugin onload: interval scheduler started");
          // TODO 64 (owner, 2026-11-14): the History tabs that were not
          // restored release their cache, the sweep runs, and only AFTER it
          // the startup sync — so the two never overlap.
          void this.releaseClosedHistoryTabs({ startup: true }).then(() => {
            if (
              this.settings.syncOnStartup &&
              !this.pluginDataDamaged &&
              (this.isConfigured() || this.connectionChangedFromRecord())
            ) {
              return this.runStartupSync();
            }
          });
          // Leftover synthetic conflict copies are cleaned once per start, as
          // a process of its own alongside the startup sync (owner,
          // 2026-10-12) — safe beside a drain: see synthetic-conflicts.ts.
          void this.cleanSyntheticCopies();
        }, STARTUP_SYNC_DELAY_MS);
      });

      // 2.0.2-beta2 command surface — 5 actions, each hotkey-bindable.
      //
      //   commit-all  : commit every modified non-ignored file
      //                 (the ribbon [Commit] button calls this too).
      //   commit-file : commit the file in the active tab; if
      //                 in .gitignore, surface a Notice so the user
      //                 understands the no-op (single-file action
      //                 deserves explicit feedback, unlike bulk).
      //   pull-push   : drain only — pulls remote changes AND
      //                 pushes pending batches, but never adds a
      //                 new commit. Silent no-op if drain already
      //                 running (the existing drain's tail re-check
      //                 catches any in-flight batch).
      //   sync        : same as the [Sync with GitHub] ribbon button.
      //                 Master-toggle aware: "commit + pull-push"
      //                 when syncStartsWithCommit is true,
      //                 "pull-push" only when false. The ribbon
      //                 variant adds a confirmation modal on second
      //                 click during an in-flight sync.
      //   cancel-sync : abort the currently-running drain; silent
      //                 no-op if nothing is running.
      this.addCommand({
        id: "commit-all",
        name: "Commit all changed files",
        icon: "git-commit",
        callback: this.commit.bind(this),
      });
      this.addCommand({
        id: "commit-file",
        name: "Commit active file",
        icon: "file-plus",
        callback: () => this.commitFile(),
      });
      this.addCommand({
        id: "pull-push",
        name: "Pull from repo and push stored commits",
        icon: "arrow-down-up",
        callback: this.uploadOnly.bind(this),
      });
      this.addCommand({
        id: "sync",
        name: "Sync with GitHub",
        icon: "refresh-cw",
        callback: this.sync.bind(this),
      });
      this.addCommand({
        id: "cancel-sync",
        name: "Cancel sync",
        icon: "x-circle",
        callback: this.cancelSync.bind(this),
      });

      // Diff-Edit widget — Phase 1 (conflicts list + sub-tabs + stub
      // detail view). Registers the view type so workspace can
      // instantiate it; dependencies (vault, conflictStore,
      // conflictAnalyzer) passed via closure since the view needs
      // them to populate the list and react to changes.
      // Panel host (singleton, list↔detail) and the multi-tab editor host
      // (one per base:sibling pair, S3) share the SAME dependency object.
      this.registerView(
        DIFF2_PANEL_VIEW_TYPE,
        (leaf) => new DiffPanelView(leaf, this.diffViewDeps()),
      );
      this.registerView(
        DIFF2_EDITOR_VIEW_TYPE,
        (leaf) => new DiffEditorView(leaf, this.diffViewDeps()),
      );
      // LOG-VIEWER — opened ONLY from Settings → Logging (spec §2.16), so
      // no command is registered for it.
      this.registerView(
        LOG_VIEWER_VIEW_TYPE,
        (leaf) =>
          new LogViewerView(leaf, this.logViewerDeps(), () => this.logViewerOpenedFrom),
      );
      // LOG-VIEWER §2.23: any *.log clicked in the file explorer — only
      // while the "log" extension is ours (the Settings switch below).
      this.registerView(
        LOG_FILE_VIEW_TYPE,
        (leaf) =>
          new LogFileView(leaf, {
            adapter: this.app.vault.adapter,
            ownLogPath: () => this.logger.logPath,
            logger: () => this.logger,
          }),
      );
      if (this.settings.openLogFilesInViewer && this.setLogFileExtension(true) === "taken") {
        // At startup: a line in the log, no dialog (owner, 2026-10-25).
        this.logger.warn("*.log files are already handled by another plugin - they do not open in the log viewer");
      }
      // The root .gitignore editor — opened ONLY from Settings → .gitignore,
      // after the warning (docs/tasks/GITIGNORE-EDITOR.md).
      this.registerView(
        GITIGNORE_EDITOR_VIEW_TYPE,
        (leaf) =>
          new GitignoreEditorView(leaf, this.gitignoreEditorDeps(), () => this.gitignoreEditorOpenedFrom),
      );
      // A click in the file tree while one of OUR tabs is active (owner,
      // 2026-10-10): our views are not navigable, so Obsidian re-opened the
      // file into a visible tab that already showed it — nothing happened.
      // When the file is already open somewhere, focus that tab instead.
      // Capture phase, so this runs before Obsidian's own handler; every
      // other case is left to Obsidian (explorerClickTarget).
      this.registerDomEvent(
        document,
        "click",
        (e: MouseEvent) => this.onFileTreeClick(e),
        { capture: true },
      );
      // 7a.2 — the per-file diff2-history list view.
      this.registerView(
        DIFF2_HISTORY_VIEW_TYPE,
        (leaf) => new DiffHistoryView(leaf, this.historyViewDeps()),
      );
      // TODO 63 — a disable must not release the History cache: Obsidian
      // closes our History tabs then, and a fast reload brings them back.
      // Component.unload (app.js 1.14.5) clears `_loaded`, then runs the
      // register()ed callbacks LAST-FIRST — registerView's own callback is
      // the one that detaches our leaves — and only then calls onunload().
      // A flag set in onunload would come too late; this callback,
      // registered AFTER registerView, runs BEFORE the leaves close.
      this.register(() => {
        this.unloading = true;
      });
      this.addCommand({
        id: "open-diff-edit",
        name: "Open Diff-Edit",
        icon: "git-merge",
        callback: () => this.activateDiffEditView(),
      });
      // Stub commands — Phase 8 (Compare) and Phase 7 (History) replace
      // these with real picker / version-list flows. Phase 0 just routes
      // into the empty view so the commands are discoverable in the
      // palette from day one.
      this.addCommand({
        id: "diff-edit-compare-two",
        name: "Compare two files…",
        callback: () => this.activateDiffEditView(),
      });
      this.addCommand({
        id: "diff-edit-compare-active",
        name: "Compare active file with…",
        callback: () => this.activateDiffEditView(),
      });
      // 7a.4 — entry-point 1/3: the command palette.
      this.addCommand({
        id: "diff-edit-open-history",
        name: "Open history of active file",
        callback: () => this.openHistoryOfActiveFile(),
      });
      // A deleted or renamed conflict copy closes its editor tabs at once —
      // a SHORTCUT only: Obsidian sends no events for dot-paths, so the
      // checkpoints in closeVanishedCopyEditors carry correctness.
      this.registerEvent(
        this.app.vault.on("delete", () => void this.closeVanishedCopyEditors()),
      );
      this.registerEvent(
        this.app.vault.on("rename", () => void this.closeVanishedCopyEditors()),
      );
      // Turning to a diff-editor tab re-checks its files: the view does that
      // itself on every focus, exactly as Ctrl/Cmd+R (owner, 2026-10-12) —
      // the checkpoint that carries dot-paths, where the events above never
      // fire. (It used to be a second hook here, which would now show the
      // "resolved" window twice.)
      // 7a.4 — entry-point 2/3: the file-menu (right-click a file → "Open GitHub history").
      // Opens history for the CLICKED file (a TFile), not the active one.
      this.registerEvent(
        this.app.workspace.on("file-menu", (menu, file) => {
          if (!(file instanceof TFile)) return;
          menu.addItem((item) =>
            item
              .setTitle("Open GitHub history")
              .setIcon("history")
              .onClick(() => void this.openHistoryView(file.path)),
          );
        }),
      );

      this.logger.info(
        `Plugin onload complete (duration=${Date.now() - startedAt}ms)`,
      );
    } catch (err) {
      // Best-effort crash log. Writes to a fixed-name file at the
      // vault root so a Mac/Android user can grab it via adb / Files
      // even when the plugin failed before Logger was ready. Always
      // attempts logger.error first (works if we got past
      // logger.init); falls back to direct adapter.write otherwise.
      const stack = (err as Error)?.stack ?? "";
      const message = `Plugin onload FAILED: ${err}`;
      console.error(message, err);
      try {
        if (this.logger) {
          this.logger.error(message, { stack });
        }
      } catch {}
      try {
        // The device label is in the name like the log's (owner,
        // 2026-10-24); "unknown" when the failure came before data.json
        // was read (or while it was being read).
        await this.app.vault.adapter.append(
          crashLogFileNameFor(manifest.id, this.settings?.deviceLabel || "unknown"),
          `[${new Date().toISOString()}] ${message}\n${stack}\n\n`,
        );
      } catch {}
      try {
        new Notice(`${manifest.id} failed to start: ${err}`, 30000);
      } catch {}
      throw err;
    }
  }

  async onunload(): Promise<void> {
    // Two plugin copies (chapter 6; owner, 2026-11-27): give the place up
    // FIRST — this copy starts no write from here on — and stop everything
    // before the one await at the end. Obsidian does not await onunload:
    // whatever follows an await runs later, beside the new copy.
    retireThisCopy();
    this.connectionModal?.close();
    this.dataDamagedModal?.close();
    // What was asked during OUR OWN pending reload crosses to the new copy —
    // only when this onunload IS that reload; switched off for any other
    // reason (the person, another tool), nothing is carried.
    if (!this.selfReloadInProgress) dropQueuedForAfterReload();
    if (this.reloadTimer !== null) {
      window.clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    // §II.16 — the sync notice has duration 0. If the plugin goes away
    // mid-sync (disable, or the self-update reload) nothing else will
    // ever hide it, and it would outlive the plugin that made it.
    this.clearSyncNotice();
    // §4.5.3 (B3) — persist the last stable layout snapshot so a fast reload can restore
    // our windows. FIRST thing: our leaves are already closed by now, but lastStableLayout
    // holds the pre-teardown snapshot (with them). Cancel a pending capture so it can't
    // overwrite it with a post-teardown state.
    if (this.layoutCaptureTimer !== null) {
      window.clearTimeout(this.layoutCaptureTimer);
      this.layoutCaptureTimer = null;
    }
    // 2.0.2-beta2 hardening (SYNC2-TODO "drain overlap spanning a
    // plugin reload"). Abort any in-flight drain on THIS (outgoing)
    // instance before teardown completes, so it can't keep pushing
    // while the incoming instance's startup sync fires. Without this,
    // the disable+enable reload path could leave two drains running —
    // the old instance's and the new one's — racing to push the same
    // deterministic commit, which is what produced the ref-update 422
    // hang on desktop. (Since 2026-11-27 the copy is retired first, so
    // it starts no new write, and the new copy waits for its drain to
    // leave — chapter 6, two copies.) cancelDrain is a no-op when nothing is running;
    // the drain loop checks abortRequested between batches/files and
    // bails cleanly. stopSyncInterval() below clears the timer so no
    // fresh tick starts a drain during teardown.
    try {
      this.sync2Manager?.cancelDrain();
    } catch (err) {
      this.logger?.warn("onunload: cancelDrain failed", { err: `${err}` });
    }
    // Cancel a still-pending startup sync so it can't fire on an
    // unloaded instance (e.g. a reload during the startup delay).
    if (this.startupSyncTimer !== null) {
      window.clearTimeout(this.startupSyncTimer);
      this.startupSyncTimer = null;
    }
    // Drop the ribbon drain-status subscription.
    this.drainStatusRibbonUnsub?.();
    this.drainStatusRibbonUnsub = null;
    this.stopSyncInterval();
    if (this.vaultDeleteListener) {
      this.app.vault.offref(this.vaultDeleteListener);
      this.vaultDeleteListener = null;
    }
    if (this.vaultRenameListener) {
      this.app.vault.offref(this.vaultRenameListener);
      this.vaultRenameListener = null;
    }
    this.conflictWatcher?.stop();
    this.folderWatcher?.stop();
    this.folderWatcher = null;
    // Restore vault.delete/trash to whatever they were when our
    // install() ran. Other plugins that patched on top of us stay
    // untouched (LIFO unwrap — see TrashWatcher class doc).
    if (this.trashWatcher) {
      try {
        this.trashWatcher.uninstall();
      } catch (err) {
        this.logger?.warn("TrashWatcher uninstall failed", { err: `${err}` });
      }
      this.trashWatcher = null;
    }
    // Diff2 leaves: do NOT detach on unload. On QUIT Obsidian saves them to
    // workspace.json and restores them on next start (verified: quit → onClose never
    // fires, restored=1). On DISABLE Obsidian removes them itself (verified: enable →
    // restored=0 = discard), and the Settings modal closes as a side effect of that
    // teardown — a BENIGN Obsidian behavior (device-checked 2026-07-03: NO exception in
    // the console, teardown runs clean), not a crash and not our bug to fix. Detaching
    // ourselves neither prevents the modal-close nor is needed for discard, so we don't.
    // Terminate Worker pool — each Worker holds Blob URLs + a thread
    // that the OS would otherwise keep alive until process exit.
    this.workerClient?.terminate();
    // LAST, and the only await (see the top): the layout snapshot taken
    // above (the capture timer is already cancelled). Its writes are plain
    // and stay allowed after the copy retired.
    await this.saveDiff2Layout();
  }

  // ── settings ────────────────────────────────────────────────────────

  // Stage 7 migration notice — populated by loadSettings when an
  // old key name is detected in data.json. The text is buffered
  // here because loadSettings runs BEFORE Logger init in onload;
  // onload prints this once Logger is up.
  private settingsMigrationNotice: string | null = null;

  async loadSettings(): Promise<void> {
    const raw = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw);

    // Stage 7 manual data.json migration detection. The user base
    // is currently one person with two devices; the maintainer
    // updates data.json by hand on each device. loadSettings
    // detects the OLD key names if present and stages a log line
    // for onload to surface — no runtime migration code path,
    // just a one-time observation.
    if (raw && typeof raw === "object") {
      const rec = raw as Record<string, unknown>;
      const renames: Array<[string, string]> = [
        ["autoCommitOnSync", "syncStartsWithCommit"],
        ["accumulateOfflineSyncs", "consolidateCommits"],
      ];
      const found: Array<[string, string, unknown]> = [];
      for (const [oldName, newName] of renames) {
        if (oldName in rec) {
          found.push([oldName, newName, rec[oldName]]);
        }
      }
      if (found.length > 0) {
        const lines = found.map(
          ([o, n, v]) => `  • ${o} (currently ${JSON.stringify(v)}) → ${n}`,
        );
        this.settingsMigrationNotice =
          "Some settings from an older version of this plugin were renamed — " +
          "update each device's data.json:\n" +
          lines.join("\n") +
          "\nThe old names are no longer used; removing them is safe.";
      }
    }
    // One-pass sanitize for GitHub identity fields: Android's
    // paste-with-suggestion-bar appends trailing whitespace silently,
    // and a single trailing space in any of these makes the entire
    // REST API answer 404 for the affected token (GitHub returns 404
    // rather than 401 for "valid token, repo outside scope" — which
    // covers the trailing-space case since `owner/repo` no longer
    // matches anything). Rewrite once on load so existing installs
    // self-heal without forcing the user to re-type each field.
    //
    // The same pass also repairs a violated toggle subordination. "Sync
    // plugins data.json" is enforced at the UI (settings/toggle-rules.ts),
    // so a value written by an OLDER build can break the rule: an install
    // carrying `(syncConfigDir: false, pushPluginsDataJson: true)` renders
    // the child off and greyed, but the first flip of the parent back ON
    // would honour the stored `true` and silently resume publishing
    // credentials — exactly what the rule exists to prevent. The UI can
    // only police transitions it witnessed; persisted state has to be
    // normalised on the way in.
    const before = JSON.stringify({
      t: this.settings.githubToken,
      o: this.settings.githubOwner,
      r: this.settings.githubRepo,
      b: this.settings.githubBranch,
      d: this.settings.pushPluginsDataJson,
      l: this.settings.deviceLabel,
    });
    this.settings.githubToken = (this.settings.githubToken ?? "").trim();
    this.settings.githubOwner = (this.settings.githubOwner ?? "").trim();
    this.settings.githubRepo = (this.settings.githubRepo ?? "").trim();
    // bug-60: an empty branch field defaults to `main` — the branch the
    // first sync creates on a fresh repo, and what the Test-probe assumes.
    this.settings.githubBranch = (this.settings.githubBranch ?? "").trim() || "main";
    // The §8.1 reserved label, repaired on read for the same reason the
    // toggle below is: the Settings field polices only what it witnessed,
    // and a hand-edited data.json carrying the reserved label would jam
    // the pre-sync gate on every sync.
    // An empty label (or only spaces) is "Obsidian", like the Settings
    // field makes it (owner, 2026-10-24): it names the log file, the
    // commits and the conflict copies.
    this.settings.deviceLabel = deconflictDeviceLabel(
      (this.settings.deviceLabel ?? "").trim() || "Obsidian",
    );
    this.settings.pushPluginsDataJson = pluginsDataJsonToggleState(
      this.settings.syncConfigDir ?? true,
      this.settings.pushPluginsDataJson ?? false,
    ).value;
    const after = JSON.stringify({
      t: this.settings.githubToken,
      o: this.settings.githubOwner,
      r: this.settings.githubRepo,
      b: this.settings.githubBranch,
      d: this.settings.pushPluginsDataJson,
      l: this.settings.deviceLabel,
    });
    if (before !== after) await this.saveSettings();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  isConfigured(): boolean {
    return !!(
      this.settings.githubToken &&
      this.settings.githubOwner &&
      this.settings.githubRepo &&
      this.settings.githubBranch
    );
  }

  // "Reset" button in Settings. Panic button: wipes credentials,
  // snapshot, push-queue, conflict-store. Use cases:
  //   - token rotation after a suspected leak (kill any pending push
  //     before the new owner of the token can intercept it),
  //   - clean slate before reconfiguring against a different repo,
  //   - troubleshooting "something feels wrong" without uninstalling.
  //
  // Irreversible — the settings tab gates this behind a confirmation
  // modal. Settings are restored to DEFAULT_SETTINGS; the user has to
  // re-enter the GitHub token, owner, repo, branch before the next
  // sync will reach a remote.
  // ⚠️ MUTATE, NEVER REPLACE. `GithubClient` captures this object BY
  // REFERENCE in `initSync2()` and is never re-created, so assigning a
  // fresh object silently detaches it: the plugin then reads the
  // credentials the user just typed while every HTTP request keeps
  // using the ones the reset was meant to retire.
  //
  // Field defect 2026-10-03 — a reset, a new token and a new repo, and
  // the sync went to the PREVIOUS repo with the PREVIOUS token, which
  // the owner could only see because the log showed a 95 KB tree coming
  // back from a repository the new token cannot read. ⚠️ The token half
  // is the worse one: rotating a credential is the usual reason to
  // reset, so the plugin kept using exactly the secret the user had
  // just retired.
  //
  // ⚠️ Without a reset nothing was wrong, which is how this survived:
  // the settings tab MUTATES `this.settings`, so an ordinary credential
  // change reaches the client immediately. Only the replacement broke
  // the link. The identity of this object is therefore part of the
  // contract, not an implementation detail — and the delete loop is
  // what makes it a RESET rather than a merge (`Object.assign` alone
  // would leave any key the defaults no longer mention).
  private resetSettingsInPlace(): void {
    const live = this.settings as unknown as Record<string, unknown>;
    for (const key of Object.keys(live)) delete live[key];
    Object.assign(live, DEFAULT_SETTINGS);
  }

  async resetPluginState(): Promise<"done" | "drain-stuck"> {
    // RESET-PLUGIN (Phase 1.6) — D1: one recursive wipe of .runtime/
    // instead of per-store cleanup; D4 (reversed): the vault is NOT
    // touched — conflict-copy files stay in place and a later
    // re-enable picks them up as synthetic conflicts. Order is O2/O6:
    // scheduler off → cancel drain + await idle → .reset-in-progress
    // marker (top-level dot-file in the plugin dir; survives until
    // after data.json) → wipe → in-memory re-inits → latch → settings
    // → marker gone LAST → scheduler back on.
    if (this.intervalScheduler) this.intervalScheduler.stop();

    const outcome = await resetRuntimeState({
      vault: this.app.vault,
      selfPluginId: manifest.id,
      cancelDrain: () => this.sync2Manager?.cancelDrain(),
      isDrainRunning: () => this.sync2Manager?.isDrainRunning() ?? false,
      // H15 (owner, 2026-11-20, option b): hold every Sync and commit for
      // the whole reset, stop the commit scan in flight, and wipe only
      // when nothing runs — a commit in flight used to write into the
      // fresh .runtime/ after the wipe.
      holdForReset: () => this.sync2Manager?.holdForReset(),
      releaseResetHold: () => this.sync2Manager?.releaseResetHold(),
      isIdleForReset: () => this.idleForReset(),
      reinitStores: () => this.reinitRuntimeStores(),
      onQuiet: () => this.closeDiffTabsForReset(),
    });
    if (outcome === "drain-stuck") {
      // O3: never wipe under a live drain. The cancel was requested;
      // something (a long network retry) is holding it past the
      // ceiling — tell the user and change nothing.
      // The Settings tab tells the person (reset-choice.ts).
      this.logger.warn("Reset aborted: the running sync did not finish within the wait limit");
      if (this.intervalScheduler) this.intervalScheduler.start();
      return outcome;
    }

    // §35: the disk marker died with .runtime/; drop the in-memory
    // latch (repaints the red icon) — consistent with the "credentials
    // edited" clear rule, since the token itself is wiped just below.
    this.tokenExpiredFlag?.clear();

    this.resetSettingsInPlace();
    await this.saveSettings();

    // O6: the marker dies LAST — after data.json — so a crash anywhere
    // above leaves it in place and the next load finishes the job.
    await removeResetMarker(this.app.vault, manifest.id);

    if (this.intervalScheduler) this.intervalScheduler.start();
    return outcome;
  }

  // ANY Reset (owner, 2026-11-21) closes every diff editor — conflict,
  // History, any origin — and every History list, WITHOUT saving: .runtime/
  // goes, and with it their autosave sessions, the History caches and the
  // conflict ledger; an editor left open would lose every later edit
  // silently (its autosave folder is gone, and [←] would count zero edits).
  // Called by resetRuntimeState once quiet is reached — the Reset is then
  // certain (one that gives up closes nothing) and no editor is in the
  // middle of its own [←] (idleForReset waits for that). History tabs close
  // under the Reset's hold, so the store sweep their release asks for does
  // not start beside the wipe. The Diff Panel stays and re-reads
  // (reinitRuntimeStores); the conflict copies stay in the vault and are
  // found again as conflicts without a record.
  private closeDiffTabsForReset(): void {
    // A tsunami (owner, 2026-11-22): every window an editor opened closes
    // first — each closed one means "do nothing" — then every editor is
    // killed (its [←] stops before writing, silently) and detached.
    const windows = closeAllEditorWindows();
    const ws = this.app?.workspace;
    if (!ws) return;
    let editors = 0;
    for (const leaf of ws.getLeavesOfType(DIFF2_EDITOR_VIEW_TYPE)) {
      (leaf.view as { abortForReset?: () => void } | undefined)?.abortForReset?.();
      leaf.detach();
      editors++;
    }
    let lists = 0;
    for (const leaf of ws.getLeavesOfType(DIFF2_HISTORY_VIEW_TYPE)) {
      leaf.detach();
      lists++;
    }
    if (windows + editors + lists > 0) {
      this.logger?.info("Reset: diff editors and History tabs closed", { windows, editors, lists });
    }
  }

  // Quiet enough to wipe .runtime/: every sync and commit stopped (the
  // manager's hold cancels them), and no diff editor in the few milliseconds
  // its [←] spends writing the vault — the one thing a Reset lets finish
  // (owner, 2026-11-22). An editor waiting in a window is NOT waited for: it
  // is killed at the moment of quiet (closeDiffTabsForReset).
  private idleForReset(): boolean {
    const managerIdle = this.sync2Manager?.isIdleForReset() ?? true;
    const editorWriting = (this.app?.workspace?.getLeavesOfType(DIFF2_EDITOR_VIEW_TYPE) ?? []).some(
      (leaf) => (leaf.view as { isWritingVault?: () => boolean } | undefined)?.isWritingVault?.() === true,
    );
    return managerIdle && !editorWriting;
  }

  // Every store that caches runtime state re-reads the (now empty) disk —
  // without this, write-through would resurrect pre-reset ghosts from RAM
  // (RESET-PLUGIN §1's motivating bug). Shared by both Resets.
  private async reinitRuntimeStores(): Promise<void> {
    this.pluginDataDamaged = false;
    await this.hotMeta?.load();
    await this.baselines?.clear();
    // The Deleted bin re-reads for the same reason.
    await this.deletedStore?.load();
    // THE SWITCH: conflicts.json cache must also re-read the now-
    // empty disk, or the UI would resurrect pre-reset conflicts.
    await this.conflictStoreV2?.load();
    // The stats file died with .runtime/; forget the in-memory copy
    // too, or the next flush would write the old numbers back — and
    // the first commit after a RESET must say "Checking all files…".
    this.commitStats?.reset();
    this.conflictAnalyzer?.invalidate();
    await this.conflictAnalyzer?.refresh();
    // A copy that was tracked is synthetic now; the analyzer's signature
    // does not change on that, so the open panel is told explicitly.
    for (const leaf of this.app?.workspace?.getLeavesOfType(DIFF2_PANEL_VIEW_TYPE) ?? []) {
      if (leaf.view instanceof DiffPanelView) void leaf.view.refreshConflicts();
    }
  }

  // The "repository settings changed" window's Reset (owner, 2026-11-21):
  // everything the plugin keeps about the old repository goes — the same
  // hold, wipe and re-init as the full Reset — but the settings stay as
  // the person typed them. With nothing recorded afterwards, the next
  // Commit or Sync takes the fields, confirms them with GitHub and records
  // them. "drain-stuck": nothing was wiped.
  async resetKeepingSettings(): Promise<"done" | "drain-stuck"> {
    if (this.intervalScheduler) this.intervalScheduler.stop();
    try {
      const outcome = await resetRuntimeState(
        {
          vault: this.app.vault,
          selfPluginId: manifest.id,
          cancelDrain: () => this.sync2Manager?.cancelDrain(),
          isDrainRunning: () => this.sync2Manager?.isDrainRunning() ?? false,
          holdForReset: () => this.sync2Manager?.holdForReset(),
          releaseResetHold: () => this.sync2Manager?.releaseResetHold(),
          isIdleForReset: () => this.idleForReset(),
          reinitStores: () => this.reinitRuntimeStores(),
          onQuiet: () => this.closeDiffTabsForReset(),
        },
        { keepSettings: true },
      );
        if (outcome === "drain-stuck") {
        this.logger.warn("Reset (keeping settings) aborted: the running sync did not finish within the wait limit");
        return outcome;
      }
      // The disk marker died with .runtime/; drop the in-memory latch too.
      this.tokenExpiredFlag?.clear();
      this.logger.info("Reset (keeping settings) done");
      return outcome;
    } finally {
      if (this.intervalScheduler) this.intervalScheduler.start();
    }
  }

  // ── engine init ─────────────────────────────────────────────────────

  private async initSync2(): Promise<void> {
    // Keep the diff-editor autosave WITH the plugin's other data
    // (`<configDir>/plugins/<id>/.runtime/diff2-autosave/`) instead of cluttering the
    // vault root — and inside the plugin's gitignored area so it never syncs.
    // MUST run before recoverAutosaveDirs (and any startSession) below.
    setAutosaveRoot(`${this.app.vault.configDir}/plugins/${manifest.id}`);
    const vaultRoot =
      (this.app.vault.adapter as unknown as { basePath?: string }).basePath ??
      "";
    // Stage 6: construct WorkerClient BEFORE GithubClient so the
    // network worker handles every GitHub HTTP call. Same shared
    // workerClient is passed into Sync2Manager + PushQueue below.
    // ONE cancel signal per plugin: "Cancel sync" aborts requests in flight
    // and ends retry pauses (owner, 2026-10-11).
    this.syncCancel = new CancelSignal();
    this.workerClient = new WorkerClient({ cancelSignal: this.syncCancel });
    // Which SHA-1 hashes the large files on THIS device — the worker falls
    // back to crypto.subtle silently, and only the log can tell (owner,
    // 2026-10-11, manual checklist "WASM SHA-1 in the CPU worker").
    void this.workerClient
      .sha1Engine()
      .then((engine) => this.logger.info("SHA-1 engine for files ≥ 100 KB", { engine }))
      .catch((err) => this.logger.warn("SHA-1 engine check failed", { err: `${err}` }));
    // The recorded repository is read through this.hotMeta, set just below.
    const engineSettings = engineConnection(
      this.settings,
      () => this.hotMeta?.getRemoteIdentity() ?? null,
    );
    this.engineSettings = engineSettings;
    const client = new GithubClient(
      engineSettings,
      this.logger,
      this.workerClient,
    );
    this.githubClient = client;
    // Before ANY store reads .runtime/ (chapter 6 Q4, owner 2026-11-23): a
    // store file the rename strategy was caught writing — only its .ges-bak
    // on disk — goes back first. Read missing, it was taken as empty, and
    // the self-update settle below then wrote a baseline bucket back with
    // only its own rows. The rest of the recovery stays with the sweep.
    {
      const runtime = normalizePath(`${this.app.vault.configDir}/plugins/${manifest.id}/.runtime`);
      const restored = await restoreMissingFromBackup(this.app.vault, {
        dirs: [`${runtime}/${BASELINES_DIRNAME}`],
        files: [`${runtime}/${CONFLICTS_FILE}`],
      });
      if (restored.length > 0) this.logger.warn("initSync2: store files put back from their backup", { restored });
    }
    const hotMeta = new HotMetadataStore({
      vault: this.app.vault,
      selfPluginId: manifest.id,
    });
    await hotMeta.load();
    this.hotMeta = hotMeta;
    const baselines = new FileBaselinesStore({
      vault: this.app.vault,
      selfPluginId: manifest.id,
    });
    this.baselines = baselines;
    this.logger.info("initSync2: hot metadata loaded", {
      lastSyncCommitSha: hotMeta.getLastSyncCommitSha(),
    });
    // A self-update the bootloader applied on this start: the baseline
    // follows the new bytes, or the next commit reads the build we just
    // RECEIVED as a local edit (owner's field finding, 2026-10-05).
    try {
      const settled = await settleSelfUpdateBaselines({
        adapter: this.app.vault.adapter,
        pluginDir: normalizePath(`${this.app.vault.configDir}/plugins/${manifest.id}`),
        computeSha: calculateGitBlobSHA,
        baselines,
      });
      if (settled.length > 0) {
        this.logger.info("initSync2: applied self-update settled in the baseline", {
          paths: settled,
        });
      }
    } catch (err) {
      this.logger.warn("initSync2: self-update baseline settle failed", {
        err: describeError(err),
      });
    }
    // ⚠️ The settle above runs BEFORE the AtomicWriteRecovery sweep below,
    // and that order is load-bearing (startup-recovery-order.test.ts): after
    // a power loss the new main.js, its old .ges-bak and the applied record
    // can all be on disk; the sweep compares main.js with its baseline, so
    // with the settle first the backup is dropped — swapped, the sweep put
    // the OLD build back. (The old reason, "the sweep resolves .ges-tmp
    // owned by conflict records", is gone since THE SWITCH.)
    // D5 (DOT-FILES §5): a .gitignore is honoured at the vault root,
    // at <configDir>, and one level under <configDir>/plugins/ — and
    // nowhere else. Without this the matcher would walk and obey a
    // .gitignore at every level of every path.
    const gi = new GI(
      vaultRoot,
      undefined,
      whitelistedGitignoreDirs(this.app.vault.configDir),
    );
    // THE SWITCH: the new engine's stores. sync_store is the
    // content-addressed blob home (batch content, History local
    // versions, conflict bases); the journal is the drain's crash
    // story; SiblingTx guards STEP3 replace transactions.
    // COMMIT-PASS-PERF 3a — the forecast statistics. Loaded before
    // anything can write a blob, so the first write is measured too.
    const commitStats = new CommitStats({
      vault: this.app.vault,
      selfPluginId: manifest.id,
    });
    await commitStats.load();
    this.commitStats = commitStats;
    const syncStore = new SyncStore({
      vault: this.app.vault,
      selfPluginId: manifest.id,
      onWriteTimed: (bytes, ms) => commitStats.record("write", bytes, ms),
    });
    this.syncStore = syncStore;
    // HISTORY-DELETED §5.2.1 — the re-platformed Deleted bin: bytes in
    // the content-addressed store, one flat index. Loaded (and
    // reconciled) before anything can capture into it.
    const deletedStore = new DeletedStore({
      vault: this.app.vault,
      selfPluginId: manifest.id,
      syncStore,
      logger: this.logger,
    });
    await deletedStore.load();
    await deletedStore.reconcile();
    this.deletedStore = deletedStore;
    const journal = new DrainJournal({
      vault: this.app.vault,
      selfPluginId: manifest.id,
    });
    const batchWriter = new BatchWriter({
      // The ONE pool — terminated in onunload (see BatchWriterDeps).
      workerClient: this.workerClient,
      vault: this.app.vault,
      selfPluginId: manifest.id,
      syncStore,
      autoCanonicalize: () => this.settings.autoCanonicalizeTextFiles ?? false,
      logger: this.logger,
      // §5.2.1: a committed deletion carries the bin's captured sha,
      // and the bin lets go once the metafile is durable.
      deletedBin: {
        peek: (p) => deletedStore.peek(p),
        release: (paths) => deletedStore.release(paths),
      },
    });
    this.batchHistorySource = new BatchHistorySource({
      vault: this.app.vault,
      selfPluginId: manifest.id,
      syncStore,
    });
    this.historyCache = new HistoryCache({
      vault: this.app.vault,
      selfPluginId: manifest.id,
      syncStore,
      computeSha: (b) => this.workerClient.computeGitBlobSHA(b),
      logger: this.logger,
    });
    // R3b onload recovery: a commit that crashed mid-write left an
    // .attempted-commit claim on its batch dir — without this sweep a
    // whole metafile-complete batch would block the queue forever
    // (the claimer waits on foreign claims). Runs BEFORE the first
    // drain/resume pulse.
    try {
      await new BatchClaimer({
        vault: this.app.vault,
        selfPluginId: manifest.id,
        syncStore,
        logger: this.logger,
      }).recoverStaleCommitClaims();
    } catch (err) {
      this.logger.warn("recoverStaleCommitClaims failed", { err: `${err}` });
    }
    const detector = new ChangeDetector({
      onTooLarge: (path, size) => this.reportTooLarge(path, size),
      vault: this.app.vault,
      hotMeta,
      baselines,
      gi,
      configDir: this.app.vault.configDir,
      selfPluginId: manifest.id,
      vaultRoot,
      syncConfigDir: () => this.settings.syncConfigDir ?? true,
      // Owner's unconditional rule 2 — in code, not only in the managed
      // .obsidian/plugins/.gitignore (2026-10-05).
      pushPluginsDataJson: () => this.settings.pushPluginsDataJson ?? false,
      logger: this.logger,
      // DOT-FILES §3.3: a walk target we could not fully enumerate is
      // protected from Pass 2 silently, so the only way anyone learns a
      // target keeps failing is this line.
      logWalkIncomplete: (target) =>
        this.logger.warn("dot-space walk did not complete", { target }),
      // COMMIT-PASS-PERF Крок 1: hash candidates in the worker, not on
      // the UI thread (constructed above, before this detector) — and
      // MOVE the bytes there and back rather than clone them.
      hashBlob: (b) => this.workerClient.hashGitBlob(b),
      stats: commitStats,
      // COMMIT-PASS-PERF Крок 2: store a proven change's blob while
      // hashing it. The toggle getter MUST match BatchWriter's — the
      // writer trusts the sha the detector hands it.
      syncStore,
      autoCanonicalize: () => this.settings.autoCanonicalizeTextFiles ?? false,
      // THE SWITCH: the dedup reference is the manager's per-pass
      // queue-sha index over the new metafiles (deletion entries
      // answer the DELETED sentinel — §40 revert class). Lazy thunk:
      // the manager is constructed later in this method; findChanges
      // only runs long after onload.
      queue: {
        peekLatestPathSha: async (p: string) =>
          (await this.sync2Manager?.peekLatestPathSha(p)) ?? null,
        paths: async () => (await this.sync2Manager?.queuedPaths()) ?? [],
      },
      // A conflicted base is "unchanged" when it equals its CONFLICT
      // BRANCH version, not main's (owner, 2026-10-11; the old engine's
      // TODO §26). The wiring was dropped at THE SWITCH as "accepted
      // §6.3 churn" — but that ruling was about a deferred drain; here
      // it meant one no-op commit on EVERY tick while a conflict stayed
      // open. Lazy: the store is constructed further down in onload.
      // …and only while the conflict is still IN FORCE (a tracked copy on
      // disk that differs from the base): a resolution made through the
      // file system is then committed in the same sync (conflict-live.ts).
      // From the ConflictAnalyzer's model — the commit pass refresh()es it
      // first (Sync2Manager). Lazy: the analyzer is built later in onload.
      conflictBaseSha: (p: string) => this.conflictAnalyzer?.conflictBaseShaFor(p),
    });
    // DOT-FILES §8.0 — which managed .gitignore files are, right now,
    // exactly what we seeded. The drain uses them as fake ancestors so
    // a repo's own .gitignore is adopted instead of conflicting.
    const gitignoreSeeds = new GitignoreSeedStore({
      vault: this.app.vault,
      selfPluginId: manifest.id,
    });
    await gitignoreSeeds.load();
    this.gitignoreSeeds = gitignoreSeeds;
    this.invariants = new GitignoreInvariants({
      vault: this.app.vault,
      configDir: this.app.vault.configDir,
      selfPluginId: manifest.id,
      seeds: gitignoreSeeds,
      // DOT-FILES §3.1.2: the matcher whose parse this pass invalidates
      // after each write, so the isSyncable calls that follow in the
      // SAME commit/drain do not answer from the rules we replaced.
      gi,
      // Per-device gate, read live: the managed section's content
      // depends on it (DOT-FILES §3.1.1), so flipping the checkbox has
      // to change what the next pass writes.
      syncConfigDir: () => this.settings.syncConfigDir ?? true,
      pushPluginsDataJson: () => this.settings.pushPluginsDataJson ?? false,
      // §5.11: stamped into the BEGIN marker, and compared against the
      // stamp already in the file so an older build never rewrites a
      // newer build's rules.
      pluginVersion: manifest.version,
      // WARN (ARCHITECTURE "Log levels"): a file changed without a person.
      onWritten: (path) =>
        this.logger.warn("Managed .gitignore written by the plugin (its blocks added, repaired or re-versioned)", { path }),
      // DOT-FILES §3.1.3. Everything here is logged; only the case we
      // cannot fix ourselves reaches the user, because only they can
      // finish it — we refuse to guess where a damaged section ended,
      // since the text below a marker is theirs.
      onAnomaly: (report) => {
        this.logger.warn("gitignore section anomaly", report);
        if (report.anomaly === "orphan-unrepairable") {
          new Notice(
            `${report.path}: a damaged git-easy-sync block is still in ` +
              `this file. Please remove it by hand — the plugin will not ` +
              `guess where it ended.`,
            10000,
          );
        }
      },
    });
    const conflictStoreV2 = new ConflictStoreV2({
      vault: this.app.vault,
      selfPluginId: manifest.id,
      logger: this.logger,
    });
    await conflictStoreV2.load(); // seeds the cached view for the sync UI reads
    this.conflictStoreV2 = conflictStoreV2;
    const siblingTx = new SiblingTx({
      vault: this.app.vault,
      selfPluginId: manifest.id,
      store: conflictStoreV2,
      computeSha: calculateGitBlobSHA,
      generateGuid: () => crypto.randomUUID(),
    });

    // (Pending-deletions died at THE SWITCH: the vault-step writes
    // canonical names and the honest baseline completes the remote
    // rename — MASTER-PLAN §5.5.0 п.4 рішення 3.)
    // (The 2.0.1-beta phantom-snapshot migration lived here; deleted
    // with the blank-slate cutover — the new baseline store can never
    // contain monolith-era phantom rows.)

    // DOT-FILES §8.1.4 PHASE 1 — finish an interrupted `.gitignore`
    // migration. MUST run BEFORE AtomicWriteRecovery.sweep below, for the
    // same reason recoverAutosaveDirs does: the staged proposal lives under
    // a `.ges-tmp` name, and the naive sweep drops any unmarked staging
    // file ("Always safe to drop"). Were it to win the race, the sources
    // would already be `*.bak` with the staging gone — a state whose rules
    // cannot be re-derived, so the migration would report success having
    // moved nothing.
    //
    // Only the resume path here: it needs neither the vault walk nor
    // enforce(), because the staging file is already built and the
    // in-progress marker's list is the source of truth. The fresh run is
    // PHASE 2, after the sweep and after enforce().
    try {
      const r = await runMigrationResume(this.migrationDeps());
      if (r.kind !== "already-done") {
        this.logger.info("gitignore migration resume", r);
      }
      if (r.kind === "stalled") {
        this.logger.error("gitignore migration stalled: rules of renamed files were not saved", {
          sources: r.sources,
        });
        new Notice(
          `The .gitignore migration did not finish: ${r.sources.length} ` +
            `file(s) were renamed to .bak but their rules were not saved. ` +
            `See the log — the .bak files still hold them.`,
          15000,
        );
      }
    } catch (err) {
      this.logger.error("gitignore migration resume failed", `${err}`);
    }

    // diff2 [←]-commit recovery (DIFF-EDITOR.md §5.0.a / §4.2). MUST run
    // BEFORE AtomicWriteRecovery.sweep below: commit7Step stages the resolved
    // base+sibling via the SAME .ges-tmp/.ges-bak suffixes the naive sweep
    // scans, and only recoverCommit's done.json-coordinated dispatch can
    // restore the PAIR atomically. Filesystem-driven (id = dir name), so a
    // tracked conflict whose record vanished mid-crash still recovers. No-op
    // until startSession is wired at mount (no autosave dirs exist yet).
    try {
      const r = await recoverAutosaveDirs(this.app.vault);
      if (r.dirs > 0) {
        this.logger.info("initSync2: diff2 autosave recovery", {
          dirs: r.dirs,
          swept: r.swept,
          recovered: r.recovered,
          results: r.results.map((x) => ({
            id: x.conflictId,
            kind: x.recover.kind,
          })),
        });
      }
    } catch (err) {
      this.logger.error("diff2 autosave recovery failed", `${err}`);
    }
    // Crash-recovery sweep for atomic-write artifacts AND for
    // ConflictStore vault-level `.ges-tmp` staging siblings. Runs BEFORE the
    // engine starts touching the vault so any leftover staging from a
    // previous crash is reconciled against the snapshot + conflict
    // stores before findChanges or drain sees them.
    try {
      const recovery = new AtomicWriteRecovery(this.app.vault, baselines);
      const result = await recovery.sweep();
      this.logger.info("initSync2: AtomicWriteRecovery sweep", result);
      // 2.0.2-beta2: if the sweep forward-completed any write that
      // landed under <configDir>/plugins/<id>/<file>, the affected
      // plugin's in-memory code is now older than its on-disk code
      // (Obsidian loaded the OLD bytes before the sweep ran). Walk
      // appliedPaths through the same plugin-id detector the
      // drain-end reload path uses; trigger reloadPlugin for each.
      if (result.appliedPaths.length > 0) {
        const pluginIds = new Set<string>();
        for (const p of result.appliedPaths) {
          const id = extractAffectedPluginId(p, this.app.vault.configDir);
          if (id !== null) pluginIds.add(id);
        }
        if (pluginIds.size > 0) {
          // The sweep put the new bytes in place itself: for our own id
          // nothing is staged any more, and the reload must still happen.
          this.handlePluginsAffectedReload(Array.from(pluginIds), "installed");
        }
      }
    } catch (err) {
      this.logger.error("Atomic-write recovery sweep failed", `${err}`);
    }

    // A conflict-copy replacement a crash interrupted is finished or rolled
    // back HERE, at start (owner, 2026-11-24, chapter 6 H13): the copies are
    // files the person sees and can edit, and waiting for the next Sync left
    // them half-replaced for hours — an edit made meanwhile was then deleted.
    // After the sweep (the mark and the copies are atomic writes); before
    // anything shows or cleans conflicts. The drain still runs it first too,
    // for a failure that left no restart. An OLDER copy's drain can no longer
    // be running here: onload waited for it (untilPreviousCopyStopped,
    // owner 2026-11-27) — the special case that skipped this recovery is gone.
    try {
      await siblingTx.recoverIfNeeded();
    } catch (err) {
      this.logger.warn("initSync2: conflict-copy replacement recovery failed — the next Sync retries", {
        err: describeError(err),
      });
    }

    // DOT-FILES §8.1.4 PHASE 2 — the fresh migration pass. AFTER the sweep
    // (enforce() writes through atomicWriteFile, so it must follow a sweep
    // whose whole purpose is clearing foreign half-writes before the engine
    // touches the vault) and AFTER enforce() itself, because §8.1.3 builds
    // the proposal out of the ASSEMBLED root file's own two halves — the
    // trick does not exist without it.
    //
    // ⚠️ Silent when it finds nothing, on the FIRST (automatic) run only
    // (§8.1.5). The manual Settings button always speaks, so the user can
    // confirm the operation actually happened.
    // ⚠️ NOT awaited (owner, 2026-09-28). The walk is ~300 ms on desktop
    // but tens of seconds on a phone (METAFILE §1), and holding onload for
    // that would make the plugin look hung at the worst possible moment.
    // The vault stays editable; only SYNC waits, because the rules being
    // scanned decide what gets synced at all.
    //
    // The alternative — an undismissable progress dialog — was rejected
    // for a reason specific to mobile: iOS and Android kill background
    // apps routinely, and the WALK does not resume, it restarts. A phone
    // killed at 15 s of a 20 s scan would meet that dialog again every
    // launch and never finish.
    void this.startMigrationAnalysis();

    // ConflictAnalyzer owns the count formula + debounced recompute;
    // ConflictWatcher just calls counter.invalidate() on relevant
    // vault events; the counter notifies UI surfaces via
    // subscribe(). See docs/PSEUDO-MERGE-MODE.md §5 for the layer
    // separation.
    const conflictAnalyzer = new ConflictAnalyzer({
      vault: this.app.vault,
      store: conflictStoreV2,
      // ✅ TODO #7 CLOSED the other way (DOT-FILES §4.3, owner decision): the
      // badge counts TRACKED conflicts only, using the store-only default
      // formula. Counting what the panel lists would now mean paying for the
      // dot-space walk (~22 s on Android, §14) on every badge recompute — and
      // the badge has to be cheap and synchronous-ish. The pre-sync gate was
      // already tracked-only (§24), so the badge now agrees with it.
      //
      // Accepted trade-off, stated plainly: the badge no longer hints at
      // synthetic-only leftovers. Those surface in the panel, which is where
      // they can actually be acted on.
      //
      // Since 2026-10-12 the count comes from the conflict model (ledger +
      // disk): a tracked file counts while it has a LIVE copy — on disk and
      // different from its base. Hashing only ever happens for a copy of
      // the base's size whose cache is stale, off the main thread.
      computeSha: (bytes) => this.workerClient.computeGitBlobSHA(bytes),
    });
    conflictAnalyzer.subscribe(() => this.refreshConflictUI());
    // The editor-tab cleaner follows the conflict model (owner, 2026-10-12):
    // whatever recomputes it — an event, a drain, the panel, a commit — a tab
    // whose conflict is resolved closes (the focused one after a window).
    conflictAnalyzer.subscribe(() => void this.closeVanishedCopyEditors());
    this.conflictAnalyzer = conflictAnalyzer;
    // Seed the counter with whatever conflicts persisted from the
    // last session. invalidate + flush so the UI badge reflects
    // current state on first paint.
    conflictAnalyzer.invalidate();
    await conflictAnalyzer.refresh();
    const conflictWatcher = new ConflictWatcher({
      vault: this.app.vault,
      store: conflictStoreV2,
      analyzer: conflictAnalyzer,
    });
    conflictWatcher.start();
    this.conflictWatcher = conflictWatcher;
    // UI point 1 of 3, READ-ONLY (owner, 2026-10-11): onload refreshes what
    // the user sees after whatever happened while the plugin was off — the
    // counter re-reads the disk, editor tabs whose copy is gone close. It
    // never writes conflicts.json; the drain reconciles at its own start.
    // Fire-and-forget — the counter repaints when it lands.
    void this.reconcileConflictsV2();

    this.sync2Manager = new Sync2Manager({
      cancelSignal: this.syncCancel,
      conflictAnalyzer,
      // COMMIT-PASS-PERF 3a: summarised into the timing line, flushed
      // after every commit pass.
      commitStats,
      vault: this.app.vault,
      selfPluginId: manifest.id,
      configDir: this.app.vault.configDir,
      client,
      worker: {
        computeGitBlobSHA: (b) => this.workerClient.computeGitBlobSHA(b),
        decodeBase64: (b64) => this.workerClient.decodeBase64(b64),
        mergeText: (o, base, t) => this.workerClient.mergeText(o, base, t),
      },
      hotMeta,
      baselines,
      detector,
      batchWriter,
      // H6: the same repair the start-up runs (above), for a commit pass
      // that throws inside a batch write.
      recoverStaleCommitClaims: () =>
        new BatchClaimer({
          vault: this.app.vault,
          selfPluginId: manifest.id,
          syncStore,
          logger: this.logger,
        }).recoverStaleCommitClaims({ duringSession: true }),
      syncStore,
      journal,
      conflictStore: conflictStoreV2,
      siblingTx,
      logger: this.logger,
      invariants: this.invariants,
      gitignoreSeeds,
      // Discovery's remote-path filter — the SAME predicate findChanges
      // uses locally (hardcoded blocklist + per-device configDir gate +
      // gitignore), so push and pull agree on scope (SYNC2 §3.3).
      isSyncable: (p, scope) => detector.checkSyncable(p, scope),
      mainBranch: () => engineSettings.githubBranch || "main",
      // Label read live from settings so the user can change it in
      // the settings tab and the next sync picks up the new value.
      deviceLabel: () => this.settings.deviceLabel ?? "Obsidian",
      // Optional git author identity (SYNC2.md §4.4 + THE SWITCH п.1:
      // main pushes stamp date=batch.createdAt — the mtime invariant
      // records the EDIT moment). Live getter; NAME defaults to the
      // GitHub Owner when the dedicated field is empty.
      // ⚠️ NEVER null. It used to be — `name && email ? {...} : null` — and
      // that silent null skipped the author object entirely, so GitHub
      // stamped PUSH time instead of the batch's creation time and the
      // `.obsidian/` mtime tiebreak compared push-time against edit-time.
      // A documented data-integrity invariant (SYNC2 §4.4) was hanging on
      // whether the user had filled in an optional Settings field. See
      // git-identity.ts for the measurements behind this.
      gitAuthor: () => resolveGitIdentity(this.settings),
      maxAutoMergeFileSize: () => autoMergeLimitBytes(this.settings),
      accumulateOfflineSyncs: () => this.settings.consolidateCommits ?? false,
      autoCanonicalize: () =>
        this.settings.autoCanonicalizeTextFiles ?? false,
      tokenExpired: async () => this.tokenExpiredFlag?.isExpiredCached() ?? false,
      // §35 latch: a drain that ends token-expired ALSO throws an
      // AuthError which the sync() catch note()s — this direct hook
      // covers callers that swallow the throw.
      onTokenExpired: (status) =>
        this.tokenExpiredFlag?.set(status === 403 ? "scope" : "invalid"),
      // diff2 trash hooks (R3.4 + R3.5): captureForDelete inside the

      // §5.2.1 — the bin's one engine-side touchpoint.
      trashHooks: {
        captureForDelete: async (path: string) => {
          await deletedStore.captureForDelete(path);
        },
      },
      // §5.2.1 — sweep source №5 + the retention backstop.
      deletedBin: {
        referencedShas: () => deletedStore.referencedShas(),
        pruneBefore: (iso) => deletedStore.pruneBefore(iso),
      },
      // TODO 63 — the versions open History tabs hold in sync_store.
      historyReferencedShas: () =>
        historyReferencedShas(this.app.vault, manifest.id, this.logger),
      // Obsidian link-aware rename for the pre-sync filename sanitizer.
      renameFile: async (oldPath: string, newPath: string): Promise<void> => {
        const file = this.app.vault.getAbstractFileByPath(oldPath);
        if (!file) return;
        await this.app.fileManager.renameFile(file, newPath);
      },
      // The identity the engine works against (engine-connection.ts): the
      // record itself while one exists, so a retyped field never switches
      // anything here — it is decided in the window (owner, 2026-11-21).
      // With nothing recorded it is the fields, and the first sync confirms
      // and records them (variant "в").
      remoteIdentity: () => engineIdentity(engineSettings),
      afterSuccessfulDrain: () => this.copySettingsAfterSuccessfulSync(),
      // Variant "в" (owner, 2026-11-17): the device records or changes
      // which repository it syncs with only after GitHub confirmed it.
      repoExists: (opts: { retry: boolean }) =>
        this.githubClient ? this.githubClient.repoExists(opts) : Promise.resolve(true),
      // 1 — the click registered. No number exists yet.
      onCommitStarted: (fullScan: boolean) => this.handleCommitStarted(fullScan),
      // 2 — the stage 2+3 counter, by forecast; see reportCommitPlan.
      onCommitPlan: (plan, total) => this.reportCommitPlan(plan, total),
      onCommitChecked: (done, total) => this.reportCommitChecked(done, total),
      // 3 — the settled number, in the past tense, kept for a moment.
      // It no longer has to be overwritten by the drain: the drain has
      // its own slot below, so "Committed 264 files" stays readable
      // while the upload runs.
      // The commit pass is over, whatever it produced. Close the
      // section if nothing settled it — the R3a bell and the
      // no-changes-with-a-queued-batch path both return without a
      // result, and before this the line they had opened stayed on
      // screen until the next sync.
      //
      // ⚠️ Only an UNSETTLED section is closed: a real result has
      // earned its moment and must not be snatched away.
      onCommitFinished: () => {
        const st = this.noticeState.commit.state;
        if (st === "pending" || st === "live") {
          this.setCommitSection({ state: "none" });
        }
      },
      onLocalCommitted: (count: number) => this.reportCommitDone(count),
      onNoLocalChanges: (queued: boolean) => this.reportNothingToCommit(queued),
      onSyncStarted: () => {
        this.inFullSync = true;
        // A stale request would make the NEXT drain's idle event
        // announce a cancellation that never happened.
        this.syncCancelRequested = false;
        // ⚠️ NO notice here (owner, 2026-10-03). In a FULL sync the
        // first word belongs to the commit pass — "Commit N files…",
        // fired the moment the count is known — and a sync header
        // painted ahead of it would be overwritten a second later,
        // reading as two messages for one operation. The drain gets
        // its own header only when it runs WITHOUT a commit pass in
        // front of it; see the drain-status listener.
        this.armSyncProgressNotice();
      },
      onSyncCompleted: (summary) => {
        this.inFullSync = false;
        this.closeCancelSyncModal();
        // A cancel is announced by the drain-idle handler (it covers
        // background drains too, which never produce a summary); an
        // error already has its own notice. Either way the shared
        // notice must come DOWN — it has duration 0.
        if (!summary.ok) {
          if (!summary.cancelled) this.clearSyncNotice();
          // Cancelled in the commit part: no drain ran, so the drain-idle
          // handler — which normally says it — never fires.
          else if (this.syncCancelRequested) {
            this.syncCancelRequested = false;
            this.settleDrainSection("Sync canceled");
          }
          return;
        }
        this.settleSyncSummary({
          sent: summary.pushedFiles,
          received: summary.pulledFiles,
          conflicts: summary.conflicts,
          pluginsUpdated: summary.pluginsUpdated,
          pluginsRemoved: summary.pluginsRemoved,
        });
      },
      onQueueDepthChanged: (depth: number) => {
        this.refreshRibbonPendingBatchesBadge(depth);
      },
      // 2.0.2-beta2 BRAT-style auto-reload — now fed by the drain's
      // vaultStepWrites/Removes (S1).
      onPluginsAffected: (ids: string[]) => {
        this.handlePluginsAffectedReload(ids);
      },
      // The drain touched a conflict (owner, 2026-10-09): every open Diff
      // Panel re-reads its list — the count alone misses a replaced copy.
      // The drain REPLACED a conflict copy (owner, 2026-10-09): wipe the OLD
      // copy's autosave dir, whether a tab was open or not. Its editor tabs
      // are closed by the vanished-copy cleaner on the old copy's delete —
      // silently, the focused one to the Diff Panel (owner, 2026-11-04,
      // TODO 59; see forget-replaced-copy.ts). No window, so nothing waits
      // on a click and the drain may await this; its own catch logs a
      // failure.
      onConflictCopyReplaced: async (path: string, oldSiblingPath: string) => {
        const r = await forgetReplacedConflictCopy(
          { adapter: this.app.vault.adapter },
          path,
          oldSiblingPath,
        );
        this.logger.warn("Replaced conflict copy forgotten", { path, oldSiblingPath, ...r });
      },
      onConflictsTouched: () => {
        for (const leaf of this.app.workspace.getLeavesOfType(DIFF2_PANEL_VIEW_TYPE)) {
          if (leaf.view instanceof DiffPanelView) void leaf.view.refreshConflicts();
        }
      },
      onConflictCancelled: (path: string) => {
        // Plain language, no engine words (the sync2-engine rule). It
        // says WHAT changed, that nothing of theirs was touched, and
        // that this one will not fix itself on the next sync — which
        // is the whole reason it is a notice and not a log line.
        new Notice(
          `The conflict in "${path}" was cancelled — the other version ` +
            `is no longer in the repository. Your local file is ` +
            `unchanged. Details are in the log.`,
          15000,
        );
        this.logger?.warn("Conflict cancelled: remote content vanished", {
          path,
        });
      },
      // Owner, 2026-10-30: say plainly what happened — a file emptying
      // by itself means something on the device is wrong, worth knowing.
      // The engine's WARN carries the full path and the source; no second
      // log line here.
      onZeroByteRestored: (path: string) => {
        const name = path.slice(path.lastIndexOf("/") + 1);
        new Notice(
          // Not "from GitHub" (owner, 2026-11-25): the bytes usually come
          // from the plugin's own store, from GitHub only when missing there.
          // "Committed" (owner, 2026-11-30): the version put back may be a
          // committed edit that has not reached GitHub yet.
          `"${name}" suddenly became empty — restored its last committed version.`,
          6000,
        );
      },
    });


    // 2.0.2-beta2: drive the ribbon "syncing" look from drain status.
    // The icon (refresh-cw) spins + tints accent while a drain runs.
    this.drainStatusRibbonUnsub = this.sync2Manager.setDrainStatusListener(
      (s) => this.handleDrainStatus(s),
    );

    // Conflict resolution events (sibling delete, edit, rename) are
    // observed by ConflictWatcher above — no separate vault.on
    // wiring needed here.

    // Deliberately NO drain on enable. Users running with "Sync
    // strategy: manual" + "Sync on startup: false" expect to be in
    // control: a click triggers sync, otherwise the plugin stays
    // silent. Auto-draining on enable — even for the pending-batches
    // case — surprised users with a "Sync done" toast right after
    // toggling the plugin off and on. Orphaned push-queue batches
    // from a previous failed session are finished by the next sync the
    // person starts (a click, the interval, or "Sync on startup") —
    // never by anything of ours in manual mode (owner, 2026-11-14: the
    // 5-min watchdog that drained them in the background is removed).

    // diff2 TrashWatcher — monkey-patches vault.delete/trash so
    // user-driven UI deletes route through the bin's capture.
    // Installed AFTER Sync2Manager wire-up so any throw during
    // engine init doesn't leave the vault with patched methods.
    // The watcher's uninstall (run from onunload) restores the
    // originals captured at install time, preserving any upper-layer
    // patch another plugin may have applied between install and
    // unload. See R3.2.
    try {
      const watcher = new TrashWatcher(
        this.app.vault,
        this.deletedStore,
        this.logger,
      );
      watcher.install();
      this.trashWatcher = watcher;
    } catch (err) {
      this.logger.error("TrashWatcher install failed", `${err}`);
    }
  }

  // ── sync triggers ───────────────────────────────────────────────────

  // forceCommit (E2 §7 menu "Sync All") — always commit + drain, ignoring the
  // syncStartsWithCommit toggle. The command + ribbon callers pass no arg, so
  // they keep honouring the toggle.
  // opts.background (§35) — the interval scheduler's fullSync passes true so a
  // token-expired short-circuit stays silent (Notice, no modal). The ribbon +
  // menu callers omit it → "user" origin → recovery modal.
  async sync(
    forceCommit = false,
    opts: { background?: boolean; quietTooLarge?: boolean } = {},
  ): Promise<void> {
    const background = opts.background ?? false;
    // Before everything: our own reload is pending (owner, 2026-11-27).
    if (
      this.queuedForReload({
        commit: forceCommit || (this.settings.syncStartsWithCommit ?? true),
        drain: true,
        user: !background,
      })
    ) {
      return;
    }
    // FIRST (owner, 2026-11-21): changed connection settings are decided in
    // the window before anything else answers — "not configured" for an
    // emptied field, or Cancel/Keep for a sync still running.
    if (!(await this.connectionGate(background ? "auto" : "user"))) return;
    if (!this.isConfigured()) {
      this.logger?.warn("Sync plugin not configured — command ignored");
      // The timer reaches here only when a field was emptied with no copy
      // to restore from: say it on a click, not on every tick.
      if (!background) new Notice("Sync plugin not configured");
      return;
    }
    // §35 — pre-flight gate: a latched token short-circuits BEFORE any network.
    if (this.gateOnTokenExpired(background ? "auto" : "user")) return;
    // 2.0.2-beta2: second click during in-flight drain opens the
    // CancelSyncModal. The previous behaviour ("silently ignore
    // the click") was confusing in field testing — users couldn't
    // tell whether the click registered, and the only path to
    // stop a stuck sync was Settings → [Stop sync]. The modal
    // gives an in-place [Cancel sync] / [Keep going] choice — from the
    // `sync` command too (Obsidian calls it with no argument, so it is
    // not a background run).
    //
    // ONE guard for the whole Sync (owner, 2026-10-09): the manager refuses
    // a second Sync or drain while one runs (isSyncBusy, checked-and-set in
    // one step there). Here only the user's feedback is decided:
    //   background → skip quietly (a background run never opens a modal);
    //   otherwise → the Cancel/Keep modal below. [Cancel sync] stops a
    //     running drain; in the Sync's COMMIT part the scan stops at its
    //     next file (owner, 2026-11-20, H15 b — it used to run to the end)
    //     and the drain is not started (owner, 2026-10-09).
    if (this.sync2Manager.isSyncBusy() && background) {
      this.logger.warn("Background sync skipped: a sync is already running");
      return;
    }
    if (this.sync2Manager.isSyncBusy()) {
      this.cancelSyncModal?.close();
      const modal = new CancelSyncModal(this.app, () => {
        // No "cancellation requested" toast: the user just clicked a
        // button labelled [Cancel sync]. Echoing the click back is
        // noise — what they actually want to know is when it STOPPED,
        // which the drain-idle handler reports (owner, 2026-09-26).
        this.syncCancelRequested = true;
        this.sync2Manager.cancelDrain();
      });
      modal.open();
      this.cancelSyncModal = modal;
      this.cancelSyncModalOpenedAt = Date.now();
      return;
    }
    if (
      !(await this.confirmPendingConflictsBeforeSync(
        background ? "auto" : "user",
      ))
    ) {
      return;
    }
    // The periodic sync skips files too large for the repo SILENTLY (owner,
    // 2026-10-11); a manual or startup sync shows the pop-up. Held for this
    // run only — dropped in the finally below, a throw included.
    this.tooLargeQuiet = opts.quietTooLarge ?? false;
    try {
      // Learn the git identity BEFORE the first push, so the very first
      // commit carries a real address rather than the derived no-reply
      // one. One request, and only while both fields are empty — i.e.
      // once in the life of an install.
      await this.learnGitIdentityOnce();
      // Stage 7: master toggle controls semantic
      //   true  (default) → commit + drain (syncAll)
      //   false           → drain only (resumeQueue)
      // The [Commit] ribbon button is the user's separate path
      // for enqueueing when the master toggle is false.
      // "busy" = another run held the claim: this call drained nothing, and
      // the drain-outcome flags below still describe that earlier drain.
      let ran: "done" | "busy";
      if (forceCommit || (this.settings.syncStartsWithCommit ?? true)) {
        ran = await this.sync2Manager.syncAll();
        // §35: a successful sync does NOT clear the expired latch — only a
        // Remote-Repository settings edit does (see settings/tab.ts). SET on an
        // auth error below.
      } else {
        // A user's drain-only Sync ends in the full summary (owner,
        // 2026-10-31); a background one keeps the short "Sync done".
        ran = await this.sync2Manager.resumeQueue({ summary: !background });
        // E1: never CLEAR the token latch on a drain-only path: an empty
        // drain makes one head read and nothing else, so its success is
        // weak evidence — and an empty interval tick must not wipe a real
        // expired marker.
      }
      // DOT-FILES §8.1.6 — the FIRST successful drain removes from the
      // remote the nested `.gitignore` files the migration consolidated.
      // Inside the try on purpose: a sync that threw must not delete
      // anything. Nor one that was cancelled or failed without a throw:
      // until 2026-11-20 only the cancel signal, left up by accident,
      // stopped the step there. Costs one small LOCAL read when there is
      // nothing pending, which is every sync but one. Not after "busy":
      // the flags would be another drain's, and the step would push beside
      // a live drain.
      if (ran === "done" && !this.sync2Manager.wasLastDrainCancelled() && !this.sync2Manager.wasLastDrainFailed()) {
        await this.cleanupMigratedGitignoresOnRemote();
      }
    } catch (err) {
      // Log BEFORE the Notice so the user-visible toast and the
      // logged record always agree. Without this, the only artifact
      // a failed click left behind was the transient Notice; the
      // log showed nothing, making bug reports actionable only when
      // the user happened to screenshot the toast in time.
      this.logger.error("syncAll click failed", { err: describeError(err) });
      // Stage 7: surface in the Settings drain-status section so
      // the user sees "Last error: …" without opening the log.
      this.sync2Manager.recordDrainError(err);
      this.tokenExpiredFlag?.note(err); // §35: AuthError → latch the marker
      if (err instanceof AuthError) {
        // §35: first 401 of this run. User → recovery modal; automatic → brief
        // "Sync skipped" Notice. Either way SUPPRESS the raw "Error syncing …
        // 401" toast — the modal/notice is the feedback (field-reported bug).
        if (background) new Notice("Sync skipped: token expired", SYNC_SKIPPED_NOTICE_MS);
        else this.showTokenExpiredModal();
      } else if (err instanceof BranchMissingError) {
        // Owner, 2026-11-17: a new branch is created only when the person
        // says so — on a click, once. Automatic runs only log it (above).
        if (!background) void this.confirmCreateBranch(err.branch);
      } else {
        new Notice(syncFailedNoticeText(err));
      }
    } finally {
      this.tooLargeQuiet = false;
    }
    // Drain may have mutated ConflictStore (Phase A SHA-match
    // cleanup, Phase B path-close drops) without firing the vault
    // listeners that normally drive the counter. Mark dirty so the
    // counter recomputes and the subscribe → refreshConflictUI()
    // path fires when the badge value actually changes.
    this.conflictAnalyzer?.invalidate();
  }

  private async confirmCreateBranch(branch: string): Promise<void> {
    if (!(await new CreateBranchModal(this.app, branch).ask())) return;
    this.sync2Manager.allowBranchCreation(branch);
    await this.sync();
  }

  // Background drain — entry point for the interval timer when
  // syncStartsWithCommit is off. A failure is logged, recorded for
  // Settings and shown as "Sync failed: …" (owner, 2026-11-14 — it used to
  // be swallowed).
  async backgroundDrain(): Promise<void> {
    if (this.queuedForReload({ drain: true, user: false })) return;
    if (!(await this.connectionGate("auto"))) return;
    if (!this.isConfigured()) return;
    // §35 — automatic path: a latched token short-circuits silently (a brief
    // "Sync skipped" Notice, never the modal).
    if (this.gateOnTokenExpired("auto")) return;
    // The .gitignore gate, quietly (owner, 2026-11-18): this was the one run
    // it did not front, so whether a device received changes during a
    // .gitignore dispute — or before the one-time analysis finished —
    // depended on "Sync starts with commit". Now it stops here exactly as
    // the automatic Sync with a Commit does. NOT the tracked-conflict
    // reminder: that one lets an automatic run through anyway.
    if (!(await this.gitignoreGate("auto"))) return;
    try {
      const ran = await this.sync2Manager.resumeQueue();
      // §35: drain-only path — never CLEAR here (an empty queue makes no authed
      // call; a successful sync never clears the latch anyway). SET on an auth
      // error below.
      // DOT-FILES §8.1.6, on the same terms as in sync() (owner, 2026-12-02):
      // a device that never runs a full Sync must not keep the nested
      // .gitignore files on GitHub for good. Not after "busy" (see sync()).
      if (ran === "done" && !this.sync2Manager.wasLastDrainCancelled() && !this.sync2Manager.wasLastDrainFailed()) {
        await this.cleanupMigratedGitignoresOnRemote();
      }
    } catch (err) {
      void this.logger.error("Interval drain failed", `${err}`);
      this.sync2Manager.recordDrainError(err);
      this.tokenExpiredFlag?.note(err); // §35: AuthError → latch the marker
      // §35: automatic — never open the modal. The token case is a brief
      // "Sync skipped" Notice. Every other failure says "Sync failed: …" like
      // a Sync the person started (owner, 2026-11-14): this drain spun the
      // Sync icon in front of them, so a failure that stays silent — or,
      // as it did, ends in "Sync done" — is a lie.
      if (err instanceof AuthError) {
        new Notice("Sync skipped: token expired", SYNC_SKIPPED_NOTICE_MS);
      } else if (err instanceof BranchMissingError) {
        // Owner, 2026-11-17: a missing branch is created only on a click
        // the person confirms; an automatic run just logs it (above).
      } else {
        new Notice(syncFailedNoticeText(err));
      }
    }
  }

  // ── stage 10 — pre-sync conflict gate + UI refresh ──────────────────

  // Show the pre-sync conflict modal when ConflictStore has any
  // active records. Returns true if sync should proceed (no conflicts
  // OR user picked "Sync anyway"). Returns false when sync should be
  // aborted (user picked "Cancel" or "Resolve"; the latter opens the
  // first sibling in the editor as a courtesy).
  // The three UI points (onload / Diff Panel open / diff editor close) —
  // READ-ONLY since 2026-10-11 (owner): conflicts.json is the drain's
  // ledger and only the drain changes it. Here we only refresh what the
  // user sees: the counter re-reads the disk, and editor tabs whose copy is
  // gone close. (These points used to run the drain's full reconcile and
  // save the store, which is why this was serialised and skipped during a
  // drain; with nothing written, neither is needed — refactor, owner's
  // command, 2026-10-12.)
  private async reconcileConflictsV2(): Promise<void> {
    this.conflictAnalyzer?.invalidate();
    await this.closeVanishedCopyEditors();
  }

  // The tab the user works in — for every focus/window decision about diff
  // editor tabs here: the most recent MAIN-AREA leaf (field, 2026-10-18 — a
  // copy deleted in the file explorer made the explorer the active leaf, and
  // the editor closed as if it were in the background).
  private isTabInUse(leaf: WorkspaceLeaf): boolean {
    return leaf === this.app?.workspace?.getMostRecentLeaf?.();
  }

  // Is this conflict copy resolved — gone, or byte-equal to its base? The
  // conflict model's per-copy rule (conflict-live.ts), for a copy known by
  // its path (an editor tab); the ledger record, if any, is its cache.
  async isCopyResolved(basePath: string, copyPath: string): Promise<boolean> {
    const deps = {
      adapter: this.app.vault.adapter,
      computeSha: (bytes: ArrayBuffer) => this.workerClient.computeGitBlobSHA(bytes),
    };
    const cache = this.conflictStoreV2?.getBySiblingPath(copyPath)?.sibling ?? null;
    try {
      const verdict = await copyAtPathMatchesBase(deps, copyPath, await baseFacts(deps, basePath), cache);
      return verdict !== false;
    } catch (err) {
      // The copy was there at its stat and gone at its read (field,
      // 2026-10-18: [←] or the drain removed it in between) — gone is
      // resolved, not an error.
      if (!(await deps.adapter.exists(copyPath))) return true;
      throw err;
    }
  }

  // A conflict whose COPY is gone is resolved, and its open diff-editor
  // tabs close silently, autosave wiped, unsaved edits in them discarded
  // without a word (owner, 2026-10-11) — whoever
  // removed it: the user (delete, rename onto the base, both files), the
  // conflict reconcile, the drain. Run at checkpoints that do not depend on
  // vault events (after a reconcile, after every drain), because Obsidian
  // sends none for dot-paths; the delete/rename events in onload are only a
  // shortcut. The editor also checks its own copy when it becomes active.
  // The tab the user works in closes WITHOUT a window too (owner,
  // 2026-10-18: resolved outside = too late for any), and the Diff Panel
  // shows. ONE pass at a time: later triggers coalesce into one more pass
  // after the current one.
  private cleaningEditors: Promise<void> | null = null;
  private cleanEditorsAgain = false;

  private async closeVanishedCopyEditors(): Promise<void> {
    if (this.cleaningEditors) {
      this.cleanEditorsAgain = true;
      return this.cleaningEditors;
    }
    this.cleaningEditors = (async () => {
      do {
        this.cleanEditorsAgain = false;
        await this.closeVanishedCopyEditorsOnce();
      } while (this.cleanEditorsAgain);
    })();
    try {
      await this.cleaningEditors;
    } finally {
      this.cleaningEditors = null;
    }
  }

  private async closeVanishedCopyEditorsOnce(): Promise<void> {
    try {
      const r = await closeEditorsOfVanishedCopies({
        editorTabs: () =>
          (this.app?.workspace?.getLeavesOfType(DIFF2_EDITOR_VIEW_TYPE) ?? [])
            // A tab in the middle of its own [←] is not ours to judge (field,
            // 2026-10-18): that commit writes the base, writes the copy equal
            // to it and removes it — each an event that lands here while the
            // tab is still focused, and read as "resolved outside the editor"
            // it showed that window. The [←] closes the tab itself; a failed
            // one stays, and the next pass checks it.
            .filter((l) => !(l.view as { isCommitting?: () => boolean } | undefined)?.isCommitting?.())
            .map((l) => {
            const st = l.getViewState()?.state as
              | { origin?: unknown; basePath?: unknown; siblingPath?: unknown }
              | undefined;
            const basePath = typeof st?.basePath === "string" ? st.basePath : "";
            const siblingPath = typeof st?.siblingPath === "string" ? st.siblingPath : "";
            return {
              origin: typeof st?.origin === "string" ? st.origin : "",
              basePath,
              siblingPath,
              detach: () => l.detach(),
              isActive: this.isTabInUse(l),
            };
          }),
        adapter: this.app.vault.adapter,
        // The conflict model's rule (owner, 2026-10-12): resolved when the
        // copy is gone OR byte-equal to its base.
        isResolved: (basePath, copyPath) => this.isCopyResolved(basePath, copyPath),
        onFocusedClosed: () => void this.activateDiffEditView(),
        onCheckFailed: (copyPath, err) =>
          this.logger.warn("Could not check a conflict editor's copy — left for the next pass", {
            copy: copyPath,
            err: `${err}`,
          }),
      });
      if (r.closedTabs > 0) {
        this.logger.warn("Editors of resolved conflicts closed (the copy is gone or identical to its file)", r);
      }
    } catch (err) {
      this.logger.warn("closeVanishedCopyEditors failed", { err: `${err}` });
    }
  }


  // The §8.1 migration's dependencies. `dirIgnored` must come from a GI
  // honouring EVERY level: the shipped matcher carries the D5 whitelist and
  // structurally cannot answer "would git enter this directory", which is
  // the only question pruning may be based on (§8.1.1a).
  private migrationDeps(): MigrationDeps {
    // Vault-relative mode ("" root), so the reader gets the same paths the
    // adapter takes.
    const gi = new GI("", undefined, () => true);
    const reader = async (
      abs: string,
    ): Promise<{ content: string; mtime: number } | null> => {
      try {
        if (!(await this.app.vault.adapter.exists(abs))) return null;
        const stat = await this.app.vault.adapter.stat(abs);
        return {
          content: await this.app.vault.adapter.read(abs),
          mtime: stat?.mtime ?? 0,
        };
      } catch {
        return null;
      }
    };
    return {
      vault: this.app.vault,
      configDir: this.app.vault.configDir,
      selfPluginId: manifest.id,
      dirIgnored: async (relDir) => {
        // Levels must be on hand before the sync verdict; the reader is
        // async because the vault adapter is.
        await gi.preloadAsync(`${relDir}/.gitignore`, reader);
        return gi.dirIgnored(relDir);
      },
      nowMs: () => Date.now(),
      enforce: async () => {
        await this.invariants?.enforce();
      },
      logger: {
        info: (m, d) => this.logger.info(m, d),
        warn: (m, d) => this.logger.warn(m, d),
        error: (m, d) => this.logger.error(m, `${d ? JSON.stringify(d) : ""}`),
      },
    };
  }

  // Fill the git-identity Settings fields from the account, ONCE, so a user
  // sees real values there instead of blanks — and can change them.
  //
  // Best-effort by design: the push identity is already valid without this
  // (resolveGitIdentity is total), so a failure here costs nothing and must
  // never fail a sync. Runs only while BOTH fields are empty, so it can
  // never overwrite what the user chose.
  private async learnGitIdentityOnce(): Promise<void> {
    if (
      (this.settings.gitAuthorName?.trim() ?? "") !== "" ||
      (this.settings.gitAuthorEmail?.trim() ?? "") !== ""
    ) {
      return;
    }
    const client = this.githubClient;
    if (!client) return;
    const learned = await learnGitIdentity(client);
    if (learned.name === undefined && learned.email === undefined) return;
    if (learned.name !== undefined) this.settings.gitAuthorName = learned.name;
    if (learned.email !== undefined) {
      this.settings.gitAuthorEmail = learned.email;
    }
    await this.saveSettings();
    this.logger.info("git identity learned from GitHub", {
      name: this.settings.gitAuthorName,
      // The address goes into a permanent public record, so the user is
      // told which one was adopted.
      email: this.settings.gitAuthorEmail,
    });
  }

  // §8.1.6 — see deleteMigratedFromRemote for why this cannot be part of
  // the migration itself (no credentials at startup, and the migration
  // raises the very gate that forbids syncing).
  // A Commit or Sync asked while OUR OWN reload is pending (owner,
  // 2026-11-27, option б): not started — the reload would tear it down
  // mid-run — but remembered in the window (live-drains.ts) for the new
  // copy. Nothing is shown (owner). True = queued, the caller stops.
  private queuedForReload(req: { commit?: boolean; drain?: boolean; file?: string; user: boolean }): boolean {
    if (!this.selfReloadPending) return false;
    queueForAfterReload(req);
    this.logger?.info("Asked while the plugin restarts after an update — runs right after", req);
    return true;
  }

  // The bootloader applied a staged build at the top of onload: this copy is
  // still the OLD code (Obsidian loaded main.js again, the new build was only
  // staged) and reloads into the new one. Our own reload too: what was asked
  // while the first reload was pending crosses this one as well — the real
  // self-update path has THREE copies (advisor, 2026-11-27; the test with
  // three module graphs pins it).
  private reloadAfterBootloaderApplied(): void {
    this.selfReloadInProgress = true;
    void reloadPluginById(this.app, manifest.id).catch((err) => {
      try {
        console.error("[git-easy-sync] self-reload failed", err);
      } catch {
        // ignore
      }
    });
  }

  // Runs what was queued: in the NEW copy once it is ready (onLayoutReady),
  // or in this copy when our own reload did not happen (releaseSelfReload).
  // One Commit, then one drain. A retired copy runs nothing and leaves the
  // queue to the copy that comes next.
  private async runQueuedAfterReload(): Promise<void> {
    if (isRetiredCopy()) return;
    const q = takeQueuedForAfterReload();
    if (q === null) return;
    this.logger?.info("Running what was asked while the plugin restarted", q);
    if (q.commit && q.drain) {
      await this.sync(true, { background: !q.user });
      return;
    }
    if (q.commit) await this.commit();
    else for (const f of q.files) await this.commitFile(f);
    if (q.drain) await (q.user ? this.uploadOnly() : this.backgroundDrain());
  }

  // Our own reload is not going to happen (the new build is kept back, or
  // the reload failed): without this the "pending" flag stayed for good and,
  // with the queue, every Commit and Sync would have waited for ever.
  private async releaseSelfReload(): Promise<void> {
    this.selfReloadPending = false;
    this.selfReloadInProgress = false;
    await this.runQueuedAfterReload();
  }

  private async cleanupMigratedGitignoresOnRemote(): Promise<void> {
    const client = this.githubClient;
    if (!client) return;
    // ⚠️ The drain may have just pulled a new build of THIS plugin and
    // scheduled a self-reload. Starting network work into that window is
    // guaranteed to be cut off half-way ("WorkerClient terminated" in the
    // field log), and while the outcome is safe — the pending list is kept
    // and retried — a failure that was certain in advance should not be
    // attempted. The next sync does it.
    if (this.selfReloadPending) {
      this.logger.info(
        "gitignore remote cleanup deferred: a plugin self-reload is pending",
      );
      return;
    }
    const r = await deleteMigratedFromRemote({
      migration: this.migrationDeps(),
      client,
      branch: (this.engineSettings ?? this.settings).githubBranch || "main",
      deviceLabel: this.settings.deviceLabel ?? "Obsidian",
    });
    if (r.outcome === "nothing-pending") return;
    this.logger.info("gitignore remote cleanup", r);
    if (r.outcome === "deleted") {
      new Notice(
        `Removed ${r.deleted.length} nested .gitignore ` +
          `${r.deleted.length === 1 ? "file" : "files"} from the repository — ` +
          `their rules now live in the root .gitignore.`,
        8000,
      );
    }
  }

  // §8.1.5b — the one-time analysis, run in the background.
  //
  // `analysisPromise` doubles as the "is it running" flag AND as what the
  // waiting modal races against, so there is one source of truth rather
  // than a boolean that can disagree with reality.
  private analysisPromise: Promise<MigrationResult | null> | null = null;
  private analysisDirs = 0;
  private analysisStartedAt = 0;

  // ⚠️ Resolves when the MIGRATION finishes — NOT after its report window
  // is dismissed. The waiting modal races against this, and folding the
  // report into it would leave the "still checking…" window up underneath
  // the very window that replaces it.
  private startMigrationAnalysis(): Promise<MigrationResult | null> {
    // Already running: join it. A second walk would double the work and,
    // worse, let two migrations write at once.
    if (this.analysisPromise !== null) return this.analysisPromise;
    this.analysisDirs = 0;
    this.analysisStartedAt = Date.now();
    const run = (async (): Promise<MigrationResult | null> => {
      try {
        const r = await runMigrationFull({
          ...this.migrationDeps(),
          onProgress: (dirs) => {
            this.analysisDirs = dirs;
          },
        });
        if (r.kind !== "already-done" && r.kind !== "nothing-found") {
          this.logger.info("gitignore migration", r);
        }
        return r;
      } catch (err) {
        this.logger.error("gitignore migration failed", `${err}`);
        return null;
      }
    })();
    this.analysisPromise = run;
    // The report window is shown AFTER, and outside the raced promise.
    void run.then(async (r) => {
      this.analysisPromise = null;
      if (r?.conflictPath != null) {
        await this.showMigrationReport(r, null);
      }
    });
    return run;
  }

  // The migration's report — the SAME window whether the run was
  // automatic or came from Settings → [Check now] (owner, 2026-09-29).
  //
  // ⚠️ It was two windows saying different things about one event: the
  // automatic pass had its own hardcoded copy while the button went
  // through migrationReportText. Copy that exists twice drifts, and a user
  // who saw both would reasonably wonder which had happened.
  //
  // A modal rather than a toast: the user is handed a change to accept or
  // discard, which is a QUESTION, and a question that fades unread has not
  // been asked.
  private async showMigrationReport(
    result: MigrationResult,
    unresolvedProposal: string | null,
  ): Promise<void> {
    const report = migrationReportText(result, unresolvedProposal);
    const decision = await new GitignoreDecisionModal(this.app, {
      title: report.title,
      body: [report.body],
      paths: result.sources,
      // Nothing to act on → a statement, so one button and no "Solve
      // conflict" pointing at nothing.
      resolveLabel: report.resolvePath !== null ? "Solve conflict" : undefined,
      dismissLabel: report.resolvePath !== null ? "Skip" : "Close",
    }).prompt();
    if (decision === "resolve") {
      this.closeSettingsDialog();
      try {
        await this.activateDiffEditView();
      } catch (err) {
        void this.logger.error(
          "Failed to open the diff panel from the migration report",
          `${err}`,
        );
      }
    }
  }

  // Settings → "Check now" (§8.1.5). FORCED: the done marker gates the
  // automatic run, and this button exists precisely for what the marker
  // cannot cover — a nested `.gitignore` added after the first pass.
  //
  // ⚠️ Always speaks, unlike the automatic run. The first automatic pass is
  // silent when it finds nothing, because a notice nobody asked for is
  // noise; a button press is a question, and silence would read as a
  // broken button.
  async runGitignoreCheck(): Promise<void> {
    try {
      // enforce() is the migration's own step — see runMigrationFull.
      const result = await runMigrationFull(this.migrationDeps(), {
        force: true,
      });
      this.logger.info("gitignore check (manual)", result);
      const disputes = this.conflictStoreV2
        ? await findGitignoreDisputes(
            this.app.vault,
            this.conflictStoreV2,
            MIGRATION_DEVICE_LABEL,
            (bytes) => this.workerClient.computeGitBlobSHA(bytes),
          )
        : [];
      const open = disputes.find((d) => d.isMigrationProposal) ?? disputes[0];
      await this.showMigrationReport(result, open?.siblingPath ?? null);
    } catch (err) {
      this.logger.error("gitignore check failed", `${err}`);
      new Notice(`Could not check .gitignore files: ${err}`);
    }
  }

  // Close the Settings dialog, for the one case that navigates AWAY from
  // it: "Check now" → "Solve conflict" opens the conflicts panel, and the
  // dialog is modal, so leaving it up hides the thing the user asked for.
  //
  // ⚠️ `app.setting` is not in Obsidian's public typings, hence the cast.
  // Verified against obsidian.asar: `this.setting = new Hee(this)`, and
  // `Hee` carries `modalEl`/`contentEl`/`updateModalTitle`, i.e. it is a
  // Modal subclass — so `close()` is inherited rather than invented here.
  //
  // ⚠️ AND IT MUST ONLY BE CALLED WHILE OPEN. `Modal.prototype.close` runs
  // `keymap.popScope(this.scope)` UNCONDITIONALLY — there is no is-open
  // guard inside it — so closing an already-closed dialog pops a scope
  // that was never pushed and corrupts the keymap stack. That did not
  // matter while the only caller was the Settings button (the dialog is
  // open by definition there); it started to matter the moment the
  // automatic migration, which runs at plugin start, wanted the same
  // thing. `open()` does `appendChild(containerEl)` and `close()` detaches
  // it, so `isConnected` is the honest signal.
  //
  // Fails SOFT: if a future version moves any of this, the worst outcome
  // is the dialog staying open — exactly today's behaviour. Wedging a
  // working feature over a cosmetic step would be the wrong trade.
  private closeSettingsDialog(): void {
    try {
      const setting = (
        this.app as unknown as {
          setting?: { modalEl?: HTMLElement; close?: () => void };
        }
      ).setting;
      // ⚠️ `modalEl`, and every word of this was MEASURED on device
      // (2026-09-28) after two guesses failed in the field:
      //
      //   containerConnected  : false   ← what the guard first read
      //   modalConnected      : true    ← the element actually attached
      //   modalClass          : "modal mod-settings mod-sidebar-layout"
      //
      // `containerEl` was inferred from Modal.close detaching it, without
      // finding the matching Modal.open — wrong for this dialog. A
      // `document.querySelector(".modal.mod-settings")` fallback was tried
      // and logged FALSE while the dialog was plainly open, so the element
      // lives in another document (pop-out windows) — a fallback that
      // never matches is worse than none, because it reads as protection.
      // Hence one signal, the one proven to work.
      if (!setting?.modalEl?.isConnected) return;
      setting.close?.();
    } catch (err) {
      this.logger.warn("could not close the settings dialog", {
        err: `${err}`,
      });
    }
  }

  private onFileTreeClick(e: MouseEvent): void {
    const title = (e.target as HTMLElement | null)?.closest?.(".nav-file-title");
    const clicked = title?.getAttribute("data-path");
    if (!clicked) return;
    const { workspace } = this.app;
    const OURS = [
      DIFF2_PANEL_VIEW_TYPE,
      DIFF2_EDITOR_VIEW_TYPE,
      DIFF2_HISTORY_VIEW_TYPE,
      LOG_VIEWER_VIEW_TYPE,
      GITIGNORE_EDITOR_VIEW_TYPE,
    ];
    const active = workspace.getMostRecentLeaf();
    const leaves = allLeaves<WorkspaceLeaf>(workspace);
    const described = leaves.map((l) => {
        // From the SERIALIZED state, so a deferred (not yet loaded) tab counts too.
        const file = (l.getViewState()?.state as { file?: unknown } | undefined)?.file;
        const root = l.getRoot();
        return {
          file: typeof file === "string" ? file : null,
          activeTime: (l as unknown as { activeTime?: number }).activeTime ?? 0,
          // Backlinks / Outline / Tags follow a file too — never a target.
          sidebar: root === workspace.leftSplit || root === workspace.rightSplit,
        };
      });
    const activeIsOurs = active !== null && OURS.includes(active.view.getViewType());
    const modifier = e.ctrlKey || e.metaKey || e.shiftKey || e.altKey;
    const i = explorerClickTarget({ activeIsOurs, modifier, clicked, leaves: described });
    if (i === null) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    void workspace.revealLeaf(leaves[i]);
    workspace.setActiveLeaf(leaves[i], { focus: true });
  }

  // Settings → .gitignore → [Open] (docs/tasks/GITIGNORE-EDITOR.md). An
  // editor already open is brought to the front, without the warning —
  // the editing has begun. Otherwise the warning comes EVERY time, and
  // only its confirm opens the editor: on desktop in its own window above
  // Settings, on a phone as a full-screen modal (the log viewer's way).
  // Obsidian hides dotted paths, so there is no TFile for a normal tab.
  // The window Settings → .gitignore → [Open] was pressed in: it gets the
  // focus back when the editor's pop-out closes (ui/settings-popout).
  private gitignoreEditorOpenedFrom: Window | null = null;

  async openRootGitignore(): Promise<void> {
    const { workspace } = this.app;
    this.gitignoreEditorOpenedFrom = activeWindow;
    const open = workspace.getLeavesOfType(GITIGNORE_EDITOR_VIEW_TYPE)[0];
    if (open) {
      await bringLeafToFront(open, {
        mainWindow: window,
        revealLeaf: (l) => workspace.revealLeaf(l),
        closeSettings: () => this.closeSettingsDialog(),
      });
      return;
    }
    new GitignoreWarningModal(this.app, () => void this.openGitignoreEditor()).open();
  }

  private async openGitignoreEditor(): Promise<void> {
    // The same choice as the log viewer's (pop-out on desktop, modal on a phone).
    const target = logViewerTarget({ hasOpenViewer: false, canPopout: Platform.isDesktopApp });
    if (target === "popout") {
      try {
        const leaf = this.app.workspace.openPopoutLeaf({ size: { width: 800, height: 600 } });
        await leaf.setViewState({ type: GITIGNORE_EDITOR_VIEW_TYPE, active: true });
        return;
      } catch (err) {
        this.logger.warn(".gitignore editor: pop-out window unavailable, opening the modal", {
          err: `${err}`,
        });
      }
    }
    new GitignoreEditorModal(this.app, this.gitignoreEditorDeps()).open();
  }

  // Settings → .gitignore → [History]: the ordinary History list for the
  // root .gitignore (the file menu cannot offer it — Obsidian hides the
  // file). Settings close, or they would cover the History tab.
  async openRootGitignoreHistory(): Promise<void> {
    this.closeSettingsDialog();
    await this.openHistoryView(normalizePath(".gitignore"));
  }

  private gitignoreEditorDeps(): GitignoreEditorDeps {
    const path = normalizePath(".gitignore");
    const adapter = this.app.vault.adapter;
    const read = async () => ((await adapter.exists(path)) ? await adapter.read(path) : "");
    return {
      // enforce() first so the user edits the assembled file rather than a
      // version about to be rewritten under them.
      load: async () => {
        await this.invariants?.enforce();
        return await read();
      },
      readCurrent: read,
      save: async (content) => {
        // The person's save: a stop after the new file is in place is
        // finished at the next start, never undone (chapter 6, 2026-11-27).
        await atomicWriteFile(
          this.app.vault,
          path,
          new TextEncoder().encode(content).buffer as ArrayBuffer,
          { finishAfterStop: true },
        );
        // enforce() both re-canonicalises anything the user disturbed
        // inside the managed blocks AND invalidates the matcher's cached
        // parse for that level — a stale cache would keep applying the
        // rules they just changed. One call covers both.
        await this.invariants?.enforce();
      },
      logError: (message, err) => this.logger.error(message, err),
      logWarn: (message) => this.logger.warn(message),
    };
  }

  // `origin` follows the §35 convention next door (gateOnTokenExpired):
  // "user" may open a dialog, "auto" may not.
  //
  // ⚠️ It had no origin at all, so an interval tick popped a MODAL —
  // contradicting the contract written in PreSyncConflictModal's own
  // header: "Background drains (interval tick, onload startup)
  // skip the modal — they're not user-driven and a blocking dialog would
  // surprise the user." Documented and unenforced, for both this gate and
  // the §24 one it fronts.
  //
  // The OUTCOME is unchanged on purpose: the modal's default decision was
  // already "cancel", so a background tick with conflicts was skipped
  // anyway — it just showed a dialog first. Now it skips quietly and says
  // so in the log. Whether a background tick SHOULD proceed instead is a
  // separate question about §24's semantics, and not one to settle as a
  // side effect of removing a dialog.
  //
  // Two questions, two owners (owner, 2026-10-31): the .gitignore gate
  // (gitignoreGate below — the rules decide WHAT a commit picks, so it
  // fronts Commit too) and the tracked-conflict reminder (this function —
  // "not visible on other devices" is about SENDING, so it fronts only a
  // user-started drain: Sync and "Pull … push stored commits"; never a
  // Commit, which sends nothing).
  private async confirmPendingConflictsBeforeSync(
    origin: "user" | "auto" = "user",
  ): Promise<boolean> {
    if (!this.conflictStoreV2) return true;
    if (!(await this.gitignoreGate(origin))) return false;
    return await this.confirmTrackedConflicts(origin);
  }

  // The .gitignore gate: the one-time analysis must be done and no
  // .gitignore may be in dispute. Fronts every sync AND every commit.
  private async gitignoreGate(origin: "user" | "auto" = "user"): Promise<boolean> {
    if (!this.conflictStoreV2) return true;

    // §8.1.5b — the one-time analysis must FINISH before a sync runs. The
    // marker is the question asked every click, so an interrupted run is
    // simply picked up again rather than remembered in memory.
    if (!(await isMigrationDone(this.migrationDeps()))) {
      // Start it if nobody has — an earlier attempt may have failed, and
      // without this the user would have no way back except the Settings
      // button. Joins the running one otherwise; never a second walk.
      const analysis = this.startMigrationAnalysis();
      if (origin === "auto") {
        this.logger.warn("sync skipped: initial vault analysis in progress");
        return false;
      }
      // ⚠️ Wait QUIETLY first. On desktop the whole walk is ~300 ms (P8),
      // so a click almost always lands inside this window — and flashing a
      // dialog for a third of a second would be worse than the wait it
      // reports. The modal is for the mobile case, where the same walk
      // takes tens of seconds (METAFILE §1).
      let settled = false;
      const finished = analysis.then((r) => {
        settled = true;
        return r;
      });
      // ⚠️ Measured from when the ANALYSIS started, not from this click.
      // A second click thirty seconds in must not buy another three
      // seconds of silence — by then the scan has plainly announced
      // itself as slow, and the window belongs on screen at once.
      const quietLeft =
        ANALYSIS_QUIET_MS - (Date.now() - this.analysisStartedAt);
      if (quietLeft > 0) {
        await Promise.race([
          finished,
          new Promise((r) => setTimeout(r, quietLeft)),
        ]);
      }

      let result: MigrationResult | null = null;
      if (settled) {
        result = await finished;
      } else {
        // A RACE, not a question (owner): whichever comes first decides.
        // [Back] CANCELS the sync — not "wait longer", not "go ahead".
        const waiter = new GitignoreAnalysisModal(
          this.app,
          () => this.analysisDirs,
        );
        const outcome = await Promise.race([
          waiter.prompt(),
          finished.then(() => "finished" as const),
        ]);
        // No-op when the user already closed it; needed when the analysis
        // won the race and the window is still up.
        waiter.finish();
        if (outcome !== "finished") {
          this.logger.info("sync cancelled from the analysis wait");
          return false;
        }
        result = await finished;
      }

      // ⚠️ A proposal means the SCAN-RESULT window is already on its way
      // (startMigrationAnalysis shows it). The sync stops here WITHOUT the
      // "Sync paused" modal: that one is for a LATER click against an
      // existing conflict, and showing both would put two windows in front
      // of one event (owner, 2026-09-28).
      if (result?.conflictPath != null) {
        this.logger.warn("sync stopped: the analysis raised a proposal");
        return false;
      }
    }

    // DOT-FILES §8.1.5a — a `.gitignore` in dispute blocks the sync HARD,
    // with no "sync anyway" branch. These rules decide WHAT GETS SYNCED AT
    // ALL, so the collision is not about one file, it is about the scope of
    // the whole operation: sync first and the user gets the remote
    // `.gitignore` (possibly already resolved elsewhere) layered on top of
    // an unresolved local one.
    //
    // ⚠️ This is NOT a §24 exception. §24 passes synthetic conflicts
    // because they are purely-local echoes with no cross-device
    // consequence — true of echoes, and a `.gitignore` dispute is not one.
    // Both kinds block here, which is wider than the migration proposal
    // alone and deliberately so (owner, 2026-09-27).
    //
    // Cheap by design (store + one root listing), because it runs on every
    // sync click; see findGitignoreDisputes for why it must not walk.
    try {
      const disputes = await findGitignoreDisputes(
        this.app.vault,
        this.conflictStoreV2,
        MIGRATION_DEVICE_LABEL,
        (bytes) => this.workerClient.computeGitBlobSHA(bytes),
      );
      if (disputes.length > 0) {
        this.logger.warn("sync blocked: .gitignore in conflict", {
          origin,
          disputes: disputes.map((d) => d.siblingPath),
        });
        if (origin === "auto") return false;
        const proposal = disputes.find((d) => d.isMigrationProposal);
        const n = disputes.length;
        // A MODAL, not a toast (owner, 2026-09-28): this explains why a
        // sync the user just asked for did not happen, and a toast that
        // fades unread turns a refusal into a silent no-op.
        const decision = await new GitignoreDecisionModal(this.app, {
          title: "Sync paused — .gitignore is in conflict",
          body: [
            `${n} .gitignore ${n === 1 ? "file has" : "files have"} an ` +
              `unresolved conflict.`,
            "These rules decide which files are synced at all, so running " +
              "a sync while they disagree could publish files you meant to " +
              "keep private, or hide files you meant to keep.",
            proposal
              ? "One of them is the proposed migration of rules found " +
                "elsewhere in the vault. Accept, edit or discard it, and " +
                "syncing resumes."
              : "Resolve it and syncing resumes.",
          ],
          paths: disputes.map((d) => d.basePath),
          resolveLabel: "Solve conflict",
          dismissLabel: "Cancel",
        }).prompt();
        if (decision === "resolve") {
          this.closeSettingsDialog();
          try {
            await this.activateDiffEditView();
          } catch (err) {
            void this.logger.error(
              "Failed to open the diff panel from the gitignore gate",
              `${err}`,
            );
          }
        }
        return false;
      }
    } catch (err) {
      // A check that fails stops the run (owner, 2026-12-02): these rules
      // decide what a Commit records at all, so "could not check" must not
      // read as "nothing to check" — a dispute whose window failed to open
      // lands here too. Nothing is latched: the next attempt checks again,
      // so a passing error (a file changed mid-read, the fingerprint worker
      // stopped by a reload) clears itself, and a lasting one is visible on
      // the person's first click.
      this.logger.warn("gitignore gate check failed; sync stopped", {
        origin,
        err: `${err}`,
      });
      if (origin === "user") {
        new Notice("Sync stopped: could not check .gitignore files. See the log.", 10000);
      }
      return false;
    }
    return true;
  }

  // The tracked-conflict reminder before a user-started drain.
  private async confirmTrackedConflicts(origin: "user" | "auto"): Promise<boolean> {
    if (!this.conflictStoreV2) return true;
    // Source of truth = pendingConflictSummary: the ledger's tracked entries, kept only
    // while still in force (keepLiveEntries — the conflict model) — NOT the raw records.
    // A conflict the user already resolved (copy deleted, or made equal to the base)
    // lingers as a record until the NEXT drain prunes it; reading the raw records here
    // re-surfaced it in the gate although the panel no longer listed it. Read-only:
    // record cleanup stays the drain's job.
    // §24 — summary is TRACKED-only: null means no tracked conflicts (none, or only
    // synthetic leftovers) → let the sync proceed silently, no modal over local-only echoes.
    const summary = await pendingConflictSummary(
      this.app.vault,
      this.conflictStoreV2,
      (bytes) => this.workerClient.computeGitBlobSHA(bytes),
    );
    if (!summary) return true;
    if (origin === "auto") {
      // Nobody to ask on a background tick → the "Sync anyway" road (owner,
      // 2026-10-10). Refusing here stopped ALL automatic sync while one
      // conflict stayed open, which the design forbids: syncing during a
      // conflict is the pseudo-merge model itself (PSEUDO-MERGE-MODE §7,
      // §8 Scenario B) — edits of a conflicted file go to the conflict
      // branch, everything else to main. Only the .gitignore gate above
      // still stops a background tick.
      this.logger.info("background sync proceeds with tracked conflicts", {
        paths: summary.trackedPaths,
      });
      return true;
    }
    const decision = await new PreSyncConflictModal(
      this.app,
      summary.trackedPaths,
      summary.trackedConflictCount,
    ).prompt();
    if (decision === "sync-anyway") return true;
    if (decision === "resolve") {
      // §24 — "Resolve" opens/activates the diff CONFLICTS PANEL (the diff2 list view),
      // NOT the raw markdown sibling. The panel lists every tracked conflict and the user
      // picks one to open in the diff editor. (Opening the sibling .md directly — the old
      // behaviour — bypassed the whole diff2 resolution UI and dumped the user into a plain
      // note.)
      try {
        await this.activateDiffEditView();
      } catch (err) {
        void this.logger.error(
          "Failed to open the diff panel from pre-sync modal",
          `${err}`,
        );
      }
      return false;
    }
    return false;
  }

  // Refresh every visibility surface (status bar, ribbon badge)
  // from the current ConflictAnalyzer value. The counter formula
  // (excludes records with !siblingExists and records where
  // siblingSha == baseSha) reflects what the user actually still
  // has to resolve, not the raw record count.
  // Conflict-count changed (ConflictAnalyzer.subscribe, line ~866). E2: the
  // count now lives in the single "GitHub" status-bar item (the "M ⁇" suffix),
  // so a count change just repaints that item. The ribbon sync-icon badge is
  // push-queue depth, NOT conflicts (SYNC2 §4.3); the optional diff ribbon icon
  // (E3, R2.7.4) will carry the conflict badge.
  refreshConflictUI(): void {
    this.updateStatusBarItem();
    this.refreshDiffRibbonBadge();
  }

  // Subtle absolute-positioned numeric pill in a ribbon icon's
  // corner. 2.0.2-beta2: routing rule — the badge follows
  // whichever ribbon icon is visible.
  //
  //   [Sync] visible              → badge on [Sync].
  //   [Sync] hidden + [Commit] on → badge on [Commit].
  //   Both hidden                  → no badge anywhere (fully
  //                                  automatic OR hotkey-only UX).
  //
  // Pending count is independent of the ribbon icon's PURPOSE
  // (network upload near Sync vs local enqueue near Commit) —
  // what matters is the user can SEE the count somewhere as long
  // as they kept any sync-related icon visible.
  private refreshRibbonPendingBatchesBadge(depth: number): void {
    this.currentQueueDepth = depth;
    this.applyPendingBatchesBadge();
    // E2: the status-bar "↑ N" rides the same depth signal — repaint it too.
    this.updateStatusBarItem();
  }

  // 2.0.2-beta2: reflect drain activity in the UI while a drain runs.
  // The [Sync] ribbon icon spins + tints accent (network activity is a
  // Sync concept — the [Commit] icon does NOT spin, it never touches
  // the network). The status-bar "GitHub" label also flips to a
  // syncing look. Caches the state so an icon created mid-drain picks
  // it up (see showSyncRibbonIcon).
  private applyRibbonSyncingState(running: boolean): void {
    this.drainRunning = running;
    this.syncRibbonIcon?.toggleClass(
      "git-easy-sync-ribbon-syncing",
      running,
    );
    this.updateStatusBarItem();
  }

  // §35 — the sync ribbon icon turns red + its tooltip reads "Token expired"
  // while the latch is set. The click still routes through sync(), which the
  // pre-flight gate turns into the recovery modal, so no special click handler
  // is needed.
  // Owner, 2026-11-15: a sync that ended without a network turns the
  // icon red too; the tooltip says why and when, and a click is an
  // ordinary Sync — its first successful request removes the mark and
  // the icon returns to normal when the sync ends. An expired token
  // outranks it in the tooltip.
  private refreshSyncRibbonTokenExpired(): void {
    const icon = this.syncRibbonIcon;
    if (!icon) return;
    const expired = this.tokenExpiredFlag?.isExpiredCached() ?? false;
    icon.toggleClass("git-easy-sync-ribbon-token-expired", expired);
    icon.toggleClass(
      "git-easy-sync-ribbon-network-error",
      !expired && this.syncFailure !== null,
    );
    setTooltip(
      icon,
      syncRibbonTooltip({
        tokenExpired: expired,
        failure: this.syncFailure,
        queueDepth: this.currentQueueDepth,
      }),
    );
  }

  // Read the `.sync_network_error` mark and repaint everything that shows
  // it: the sync icon and, if open, the Settings card.
  async refreshNetworkErrorUI(): Promise<void> {
    const mark = await readNetworkErrorMark(this.app.vault, manifest.id);
    this.syncFailure =
      mark === null ? null : { kind: mark.kind, at: mark.at, retryAt: mark.retryAt, detail: mark.message };
    this.refreshSyncRibbonTokenExpired();
    this.networkErrorRepaint?.();
  }

  // §35 — repaint every marker-driven surface at once (status-bar "GitHub" word +
  // sync ribbon icon). Called on each latch transition (the flag's onTransition
  // hook) AND once at onload after the surfaces exist, so a cold start with a
  // persisted marker restores the red state.
  private refreshTokenExpiredUI(): void {
    this.updateStatusBarItem();
    this.refreshSyncRibbonTokenExpired();
  }

  // 2.0.2-beta2: paints the badge on whichever ribbon icon the
  // current settings + cached depth dictate. Idempotent — safe to
  // call on every settings toggle.
  private applyPendingBatchesBadge(): void {
    const depth = this.currentQueueDepth;
    // E3 (§8) — keep the sync icon's tooltip showing the commit count (same N as
    // the badge), so hovering explains the number. Runs on every depth change.
    // §35 — while the token is expired the tooltip reads "Token expired" instead,
    // so a depth change can't clobber the token-expired hint.
    if (this.syncRibbonIcon) {
      const expired = this.tokenExpiredFlag?.isExpiredCached() ?? false;
      setTooltip(
        this.syncRibbonIcon,
        syncRibbonTooltip({
          tokenExpired: expired,
          failure: this.syncFailure,
          queueDepth: depth,
        }),
      );
    }
    // Pick the target icon per the routing rule. The chosen icon
    // owns the badge; the other gets cleared.
    let target: HTMLElement | null = null;
    let targetField: "sync" | "commit" | null = null;
    if (this.syncRibbonIcon) {
      target = this.syncRibbonIcon;
      targetField = "sync";
    } else if (this.commitRibbonIcon) {
      target = this.commitRibbonIcon;
      targetField = "commit";
    }
    // Clear the non-target field's badge.
    if (targetField !== "sync" && this.ribbonPendingBatchesBadge) {
      this.ribbonPendingBatchesBadge.remove();
      this.ribbonPendingBatchesBadge = null;
    }
    if (targetField !== "commit" && this.commitRibbonPendingBatchesBadge) {
      this.commitRibbonPendingBatchesBadge.remove();
      this.commitRibbonPendingBatchesBadge = null;
    }
    if (target === null || depth <= 0) {
      // Nothing to render.
      if (this.ribbonPendingBatchesBadge) {
        this.ribbonPendingBatchesBadge.remove();
        this.ribbonPendingBatchesBadge = null;
      }
      if (this.commitRibbonPendingBatchesBadge) {
        this.commitRibbonPendingBatchesBadge.remove();
        this.commitRibbonPendingBatchesBadge = null;
      }
      return;
    }
    // Get or create the badge on the target icon.
    const existing =
      targetField === "sync"
        ? this.ribbonPendingBatchesBadge
        : this.commitRibbonPendingBatchesBadge;
    const badge =
      existing ?? this.createRibbonBadgeOn(target);
    if (targetField === "sync") {
      this.ribbonPendingBatchesBadge = badge;
    } else {
      this.commitRibbonPendingBatchesBadge = badge;
    }
    badge.setText(String(depth));
    badge.setAttribute(
      "aria-label",
      `${depth} push batch${depth === 1 ? "" : "es"} pending`,
    );
  }

  // 2.0.2-beta2: build the absolute-positioned numeric pill node.
  // Style stays inline here so the same look applies whether the
  // host is [Sync] or [Commit].
  private createRibbonBadgeOn(
    parent: HTMLElement,
    bg = "var(--color-green, #16a34a)",
  ): HTMLElement {
    const el = parent.createSpan({
      cls: "git-easy-sync-ribbon-pending-batches-badge",
    });
    el.style.position = "absolute";
    el.style.top = "2px";
    el.style.right = "2px";
    el.style.minWidth = "14px";
    el.style.height = "14px";
    el.style.padding = "0 3px";
    el.style.borderRadius = "7px";
    el.style.background = bg;
    el.style.color = "white";
    el.style.fontSize = "10px";
    el.style.lineHeight = "14px";
    el.style.textAlign = "center";
    el.style.pointerEvents = "none";
    parent.style.position = "relative";
    return el;
  }

  // ── §II.16 the sync notice — ONE notice for the whole operation ─────
  //
  // Owner design 2026-09-26, after screenshots of the alternative: a
  // single Notice object that CHANGES TEXT as the operation moves,
  // rather than one toast per event.
  //
  //   Nothing to commit  →  (progress, if it gets slow)  →  Sync done
  //   └─────────────────── the same notice throughout ──────────────┘
  //
  // Why not separate toasts: they stack. Obsidian sizes a notice STACK
  // to a common width, so the shorter text sits in a box padded to the
  // wider one — and when the upper notice expires, the lower one shrinks
  // AND jumps up into the freed slot. In the field that read as two
  // different messages, one of them "with trailing spaces". One notice
  // cannot stack with itself.
  //
  // A commit with NO drain behind it (the [Commit] button) keeps the old
  // behaviour: a brief toast that expires on its own, because nothing is
  // coming to replace it.
  private syncNotice: Notice | null = null;
  private syncNoticeHideTimer: number | null = null;
  private inFullSync = false;
  private syncCancelRequested = false;
  // Owner, 2026-11-20/21: raised by the token, owner, repository and branch
  // fields in Settings, lowered when Settings close (the tab's hide(), which
  // Obsidian 1.14.5 runs on every way the page closes). While it stands the
  // timer and the start-up sync do not start (IntervalScheduler). Memory
  // only: a restart clears it.
  connectionSettingsBeingEdited = false;

  // After a drain that ended ok: copy data.json into .runtime/ — the LAST
  // WORKING connection's settings, what the "connection settings changed"
  // window restores (owner, 2026-11-21; settings-copy.ts). Only while
  // owner / repository / branch still equal the recorded repository and
  // nobody is editing them: a sync that started before a field was retyped
  // still ends ok against the OLD repository, and copying then would store
  // values GitHub never confirmed.
  async copySettingsAfterSuccessfulSync(): Promise<void> {
    if (
      await copySettingsIfWorking(this.app.vault, manifest.id, {
        settings: this.settings,
        recorded: this.hotMeta?.getRemoteIdentity() ?? null,
        editing: this.connectionSettingsBeingEdited,
      })
    ) {
      this.logger.info("Settings copy updated (the last working connection)");
    }
  }

  // ── "Repository settings changed" (owner, 2026-11-21) ─────────────
  // No change of owner / repository / branch on the fly: the engine keeps
  // addressing the recorded repository (engine-connection.ts), and a Commit
  // or Sync — a click or the timer — first asks the person in a window:
  // put the old values back and go on, or reset everything except the
  // settings and start again. The token is not part of the question: a
  // renewed token for the same repository is ordinary.
  private settingsTab: GitHubSyncSettingsTab | null = null;
  private connectionWindowOpen = false;
  // Closed with the plugin (onunload): a window left from an unloaded
  // instance would run its Reset under the NEW instance, whose manager it
  // does not hold. Closing it is "X": nothing changes.
  private connectionModal: ConnectionChangedModal | null = null;

  // The fields no longer name the recorded repository. Nothing recorded
  // (first sync, after a Reset) → false: the fields are the ones to use.
  connectionChangedFromRecord(): boolean {
    const recorded = this.hotMeta?.getRemoteIdentity() ?? null;
    return recorded !== null && !fieldsMatchRecord(this.settings, recorded);
  }

  // Plugin data damaged (owner, 2026-11-23): sync state on disk but no
  // repository recorded — nothing in .runtime/ can be trusted, the settings
  // neither. Set at start (after initSync2) and by every Commit / Sync
  // check; while up, the timer and the start-up sync do not run. A Reset —
  // either way — clears it (reinitRuntimeStores).
  pluginDataDamaged = false;
  private dataDamagedModal: PluginDataDamagedModal | null = null;

  // true: damaged — the window is shown (one at a time), the run must not go
  // on. No engine (onload failed before it was built — the Settings tab is
  // registered earlier, so a ribbon toggled on there can still be clicked):
  // nothing to check; the run fails on its own, as before.
  private async dataDamagedGate(): Promise<boolean> {
    if (!this.sync2Manager) return false;
    this.pluginDataDamaged = await this.sync2Manager.isDataDamaged();
    if (this.pluginDataDamaged) this.showDataDamaged();
    return this.pluginDataDamaged;
  }

  private showDataDamaged(): void {
    if (this.dataDamagedModal) return;
    this.logger.error("Plugin data damaged: sync state on disk but no repository recorded — Commit and Sync stay stopped until a Reset");
    const modal = new PluginDataDamagedModal(this.app, () => {
      if (this.dataDamagedModal === modal) this.dataDamagedModal = null;
    });
    this.dataDamagedModal = modal;
    modal.open();
  }

  // What the window asks about, or null when there is nothing to ask: the
  // fields no longer name the RECORDED repository. Nothing recorded (first
  // sync, after a Reset) → nothing to ask: the fields are the ones to use.
  // `copy`: the copy of the recorded connection to put back from.
  // An EMPTIED owner or repository opens the window only when there is a
  // copy to restore from (owner, 2026-11-21); without one it is plain
  // "not configured".
  private async connectionQuestion(): Promise<{
    known: RemoteIdentity;
    copy: Partial<GitHubSyncSettings> | null;
  } | null> {
    const recorded = this.hotMeta?.getRemoteIdentity() ?? null;
    if (recorded === null || fieldsMatchRecord(this.settings, recorded)) return null;
    const onDisk = await readSettingsCopy(this.app.vault, manifest.id);
    const copy = onDisk !== null && fieldsMatchRecord(onDisk, recorded) ? onDisk : null;
    const emptied =
      (this.settings.githubOwner ?? "").trim() === "" ||
      (this.settings.githubRepo ?? "").trim() === "";
    if (emptied && copy === null) return null;
    return { known: recorded, copy };
  }

  // true: go on. false: this Commit / Sync does not run. Damaged plugin
  // data first; then the repository window, one at a time; the timer does
  // not open it while the fields are being edited.
  private async connectionGate(origin: "user" | "auto"): Promise<boolean> {
    if (this.connectionWindowOpen) return false;
    if (await this.dataDamagedGate()) return false;
    const question = await this.connectionQuestion();
    if (question === null) return true;
    if (origin === "auto" && this.connectionSettingsBeingEdited) return false;
    if (this.connectionWindowOpen) return false; // another entry got there first
    this.connectionWindowOpen = true;
    try {
      // ⚠️ An automatic run opens this window too (owner, 2026-11-21) — the
      // one exception to "a background run never opens a modal": the
      // person must choose, and closing it changes nothing.
      const modal = new ConnectionChangedModal(this.app, this.newConnectionTexts(), () => this.resetForNewConnection());
      this.connectionModal = modal;
      const choice = await modal.ask();
      if (choice === "restore") {
        await this.restoreConnectionFields(question.known, question.copy);
        return true;
      }
      if (choice === "reset") return true;
      this.logger.info("Repository settings changed: window closed without a choice — this run is cancelled");
      return false;
    } finally {
      this.connectionWindowOpen = false;
      this.connectionModal = null;
    }
  }

  // The NEW settings, as [Continue] checks them (resetForNewConnection).
  private newConnectionTexts(): { owner: string; repo: string; branch: string } {
    return {
      owner: (this.settings.githubOwner ?? "").trim(),
      repo: (this.settings.githubRepo ?? "").trim(),
      branch: (this.settings.githubBranch ?? "").trim() || "main",
    };
  }

  // [Continue]: GitHub is asked about the NEW repository first —
  // a mistyped name costs nothing. A string is why nothing was changed
  // (shown in the window, which stays open); "" = the person said no to
  // creating the branch; null = reset done.
  private async resetForNewConnection(): Promise<string | null> {
    const owner = (this.settings.githubOwner ?? "").trim();
    const repo = (this.settings.githubRepo ?? "").trim();
    const branch = (this.settings.githubBranch ?? "").trim() || "main";
    const outcome = await probeGitHubConnection({
      owner,
      repo,
      branch,
      token: this.settings.githubToken ?? "",
      httpGet: this.probeHttpGet(),
    });
    let createBranch: string | null = null;
    switch (outcome.kind) {
      case "ok":
      case "empty-repo":
        break;
      case "branch-missing":
        if (!(await new CreateBranchModal(this.app, branch).ask())) return "";
        createBranch = branch;
        break;
      case "not-found":
        return `GitHub does not know the repository ${owner}/${repo}. Check the name in Settings.`;
      case "auth":
        // Not the token-expired latch: these values are not confirmed yet.
        return `This token cannot read ${owner}/${repo}.`;
      case "network":
        return "No network — nothing was changed. Try again later.";
      case "missing-fields":
        return "Fill in the token, owner and repository in Settings first.";
      default:
        return "GitHub did not answer as expected — nothing was changed. Try again later.";
    }
    const r = await this.resetKeepingSettings();
    if (r === "drain-stuck") return "A sync is still finishing — nothing was changed. Try again in a moment.";
    // The person already said yes to the new branch: do not ask again.
    if (createBranch !== null) this.sync2Manager.allowBranchCreation(createBranch);
    this.logger.info("Repository settings changed: reset done, starting again with the new settings");
    return null;
  }

  // [Put back old settings]: owner / repository / branch of the recorded
  // repository — and the token from the copy of the last working
  // connection; without a copy, the token as it is. In place (the client
  // holds this object), saved, and the Settings page redrawn if it is open.
  private async restoreConnectionFields(
    known: RemoteIdentity,
    copy: Partial<GitHubSyncSettings> | null,
  ): Promise<void> {
    this.settings.githubOwner = known.owner;
    this.settings.githubRepo = known.repo;
    this.settings.githubBranch = known.branch;
    if (copy && typeof copy.githubToken === "string") this.settings.githubToken = copy.githubToken;
    await this.saveSettings();
    this.logger.info("Repository settings changed: the old settings were put back");
    if (this.settingsTab?.containerEl?.isConnected) this.settingsTab.display();
  }

  // The connection probe's transport, as the Settings tab builds it — the
  // ONE other caller allowed to reach GitHub past WorkerClient (sync2-engine
  // rule): it checks values the engine has not adopted yet.
  private probeHttpGet(): ProbeHttpGet {
    return async (url, headers) => {
      const res = await requestUrl({ url, method: "GET", headers, throw: false });
      let json: unknown;
      try {
        json = res.json;
      } catch {
        json = undefined;
      }
      return {
        status: res.status,
        json,
        text: res.text ?? "",
        headers: (res.headers ?? {}) as Record<string, string>,
      };
    };
  }

  noteConnectionSettingEdited(): void {
    this.connectionSettingsBeingEdited = true;
  }

  // Settings closed: automatic sync may start again, and a start-up sync
  // deferred meanwhile runs now (IntervalScheduler.settingsEditEnded).
  endConnectionSettingsEdit(): void {
    this.connectionSettingsBeingEdited = false;
    void this.intervalScheduler?.settingsEditEnded();
  }
  private syncProgressTimer: number | null = null;
  private syncProgressActive = false;
  // ── THE TWO-SECTION NOTICE ──────────────────────────────────────
  //
  // Commit and drain can run AT THE SAME TIME (nothing guards one
  // against the other — see the model's header), so neither "one
  // notice per operation" nor "a notice each" works. Each phase owns a
  // SLOT; one renderer composes them. No handler can overwrite
  // another's text, which is what makes the ordering bugs of
  // 2026-10-03 unexpressible rather than merely fixed.
  // The previous drain state, so the listener can act on TRANSITIONS.
  // Every emit while running repeats `state: "running"`.
  private lastDrainState: string | null = null;
  private noticeState: NoticeState = EMPTY_NOTICE_STATE;
  private noticeDeadlineTimer: number | null = null;

  private setCommitSection(section: NoticeSection): void {
    this.noticeState = { ...this.noticeState, commit: section };
    this.renderNotice();
  }

  private setDrainSection(section: NoticeSection): void {
    this.noticeState = { ...this.noticeState, drain: section };
    this.renderNotice();
  }

  private settleAt(lingerMs = SYNC_SUMMARY_LINGER_MS): number {
    return Date.now() + lingerMs;
  }

  // The ONE place the notice text is decided. Also the one place the
  // box is closed: `null` means no section is visible any more.
  private renderNotice(): void {
    const now = Date.now();
    const text = renderNoticeState(this.noticeState, now);

    // ⚠️ "Nothing visible" is NOT "nothing pending", and conflating the
    // two cost two tests: a section waiting out its 500 ms start delay
    // renders as null, so clearing the state here would delete the very
    // line we are waiting to show, and returning early would cancel the
    // timer that shows it. Hide the BOX, keep the STATE, always
    // schedule.
    if (text === null) this.hideSyncNoticeBox();
    else this.setSyncNotice(text);

    if (this.noticeDeadlineTimer !== null) {
      window.clearTimeout(this.noticeDeadlineTimer);
      this.noticeDeadlineTimer = null;
    }
    const due = nextNoticeDeadline(this.noticeState, now);
    if (due === null) return;
    // One timer for both sections and both kinds of moment — a pending
    // section appearing, a settled one expiring. Whichever comes first.
    this.noticeDeadlineTimer = window.setTimeout(
      () => {
        this.noticeDeadlineTimer = null;
        this.renderNotice();
      },
      Math.max(0, due - now),
    );
  }

  // Take the box off screen WITHOUT touching the sections — the
  // difference from clearSyncNotice, which is the full teardown.
  private hideSyncNoticeBox(): void {
    if (this.syncNoticeHideTimer !== null) {
      window.clearTimeout(this.syncNoticeHideTimer);
      this.syncNoticeHideTimer = null;
    }
    this.syncNotice?.hide();
    this.syncNotice = null;
  }

  // Create-or-update. duration 0: this notice lives until WE take it
  // down, because its whole purpose is to span the operation.
  // ⚠️ THE INVARIANT (owner, 2026-09-26): everything that stops or
  // interrupts a sync must end this notice. It has duration 0, so a
  // missed path does not degrade — it leaves a message on screen until
  // Obsidian restarts.
  //
  // Guaranteed structurally by hanging the teardown on the two events
  // that CANNOT be skipped, rather than on a list of sites to remember:
  //
  //   drain → "idle"   — emitted from the drain's own `finally`, so it
  //                      fires however the drain ended: success, error,
  //                      cancel, throw. Covers background drains, which
  //                      produce no summary at all.
  //   onSyncCompleted  — emitted from syncAll's `finally`, so
  //                      it fires even when the COMMIT pass threw and no
  //                      drain ever started.
  //
  // Between them every exit is covered; a new exit path has to bypass
  // both to leak, and neither can be bypassed from inside the engine.
  private setSyncNotice(text: string): void {
    if (this.syncNoticeHideTimer !== null) {
      window.clearTimeout(this.syncNoticeHideTimer);
      this.syncNoticeHideTimer = null;
    }
    // A TAP on a notice hides it (Obsidian), and the old box was then
    // updated off-screen to the very end — the progress AND the final
    // "Sync done …" were never seen (owner's field report, 2026-10-10,
    // phone). A box that is no longer on the page is replaced: it comes
    // back with the next update.
    if (this.syncNotice !== null && this.syncNotice.noticeEl?.isConnected === false) {
      this.syncNotice = null;
    }
    if (this.syncNotice === null) {
      this.syncNotice = new Notice(text, 0);
      return;
    }
    this.syncNotice.setMessage(text);
  }

  // The finale: say the last word, leave it up long enough to read, then
  // go. Not BRIEF_NOTICE_MS — that is tuned for a toast that appears out
  // of nowhere; this one the user has been watching.
  private finishSyncNotice(text: string): void {
    // ⚠️ The progress machinery MUST be disarmed here, not only in
    // clearSyncNotice. Field bug 2026-09-26: a 0.5 s sync left its 2 s
    // timer pending, it fired 1.5 s later over an idle plugin, and
    // `syncProgressActive` then stayed true FOREVER — so every later
    // sync had its "Nothing to commit" instantly overwritten by a
    // STALE progress line ("Pushing 1 of 1" from some earlier drain).
    this.disarmSyncProgress();
    this.setSyncNotice(text);
    const notice = this.syncNotice;
    this.syncNoticeHideTimer = window.setTimeout(() => {
      this.syncNoticeHideTimer = null;
      notice?.hide();
      if (this.syncNotice === notice) this.syncNotice = null;
    }, SYNC_SUMMARY_LINGER_MS);
  }

  // The commit pass has something to say. Inside a full sync it writes
  // into the shared notice and STAYS — the drain will replace the text.
  // Standalone, it is a brief toast with nothing following it.

  // The drain-status listener, extracted so its TRANSITION logic is
  // reachable by a test. Every emit while running repeats
  // `state: "running"`, and acting on the repeats instead of the
  // change is what made the notice jump.
  private handleDrainStatus(s: DrainStatus): void {
        this.applyRibbonSyncingState(s.state === "running");
        // §II.16 — every drain event repaints the live notice. Also
        // ARMS it for entry points that drain without a commit pass
        // (commit-off interval tick, resumeQueue): those never fire
        // onSyncStarted, and a long drain there is just as silent.
        // ⚠️ ON THE TRANSITION, not on every emit while running.
        //
        // `onProgress` calls `emitDrainStatus({progress})` WITHOUT
        // touching `state`, so the merged status is still "running" and
        // this listener fires again for every single file. Opening the
        // slot here unconditionally re-armed it to `pending` on each
        // tick — pushing `showAt` forever forward, so the section went
        // invisible, the render yielded null, the BOX WAS DESTROYED,
        // and the next repaint built a new one. That is the notice
        // "jumping" the owner saw: not one box changing text, dozens of
        // boxes created and thrown away.
        // "cancelling" is a running drain too (owner, 2026-10-11): cancelDrain()
        // emits it, and with only "running" counted, a cancelled drain never
        // reached handleDrainIdle — no "Sync canceled", and the duration-0
        // "Syncing with GitHub" box stayed on screen.
        const wasRunning =
          this.lastDrainState === "running" || this.lastDrainState === "cancelling";
        this.lastDrainState = s.state;
        if (s.state === "running" && !wasRunning) {
          // The drain's slot opens the moment it starts, in EVERY case.
          // The "only when standalone" rule this replaces existed to
          // stop the header overwriting the commit's line; with a slot
          // each there is nothing to overwrite, and the owner called
          // the header-plus-counters shape correct when they saw it.
          this.setDrainSection({
            state: "pending",
            text: syncStartedNoticeText(),
            showAt: Date.now() + PHASE_START_DELAY_MS,
          });
          this.armSyncProgressNotice();
        }
        this.repaintSyncProgressNotice();
        // …and a drain that ended without a syncAll wrapper still has
        // to take the notice down (see disarm's warning).
        // Same reasoning: idle is re-emitted too, and settling again
        // each time would keep refreshing the linger deadline so the
        // last line never expired.
        if (s.state === "idle" && wasRunning) {
          this.handleDrainIdle();
          // The drain wrote or removed the network mark — repaint.
          void this.refreshNetworkErrorUI();
        }
  }

  // The drain reached idle, however it got there. Extracted from the
  // status listener so the branch is REACHABLE by a test: a probe that
  // replaced the settle below with a box-wide clear left all twelve
  // notice tests green, because every one of them drove
  // `settleDrainSection` directly and none drove the wiring.
  // The open "Git Easy Sync — sync in progress" window (owner, 2026-10-10):
  // it closes itself when the sync ends, instead of asking about a sync
  // that no longer exists. Closed on the two events every sync end passes
  // through: the drain going idle, and the Sync summary (a Sync whose
  // commit failed or was cancelled never starts a drain).
  private cancelSyncModal: { close(): void } | null = null;
  private cancelSyncModalOpenedAt = 0;

  // …but never sooner than CANCEL_MODAL_MIN_SHOW_MS after it opened (owner,
  // 2026-10-10): a window that appeared half a second before the sync ended
  // would only BLINK, which reads as a glitch. It stays long enough to read
  // its title, then closes — a moment after "Sync done" is fine.
  private closeCancelSyncModal(): void {
    const modal = this.cancelSyncModal;
    if (!modal) return;
    const left = (this.cancelSyncModalOpenedAt ?? 0) + CANCEL_MODAL_MIN_SHOW_MS - Date.now();
    if (left > 0) {
      window.setTimeout(() => {
        // Not if a NEWER window replaced it meanwhile — that one has its own life.
        if (this.cancelSyncModal !== modal) return;
        modal.close();
        this.cancelSyncModal = null;
      }, left);
      return;
    }
    modal.close();
    this.cancelSyncModal = null;
  }

  // A file over GitHub's API limit (MAX_SYNC_FILE_BYTES, measured 40 MiB) is
  // left out of every commit. Owner, 2026-10-11: NAG until the user acts —
  // on EVERY commit pass, EACH such file gets its own pop-up (≥ 5 s) telling
  // them to add it to .gitignore. It stops by itself once the file is no
  // longer a candidate (deleted, moved into an ignored folder, or matched by
  // a .gitignore rule): the detector checks .gitignore BEFORE the size. The
  // log WARN stays once per file per session — a one-minute interval would
  // otherwise fill the log with the same line.
  private tooLargeLogged?: Set<string>;
  // Up only while the PERIODIC sync runs (sync's quietTooLarge).
  private tooLargeQuiet = false;
  private reportTooLarge(path: string, size: number): void {
    const mb = (n: number): number => Math.round(n / 1_000_000); // decimal, as file managers show
    this.tooLargeLogged ??= new Set();
    if (!this.tooLargeLogged.has(path)) {
      this.tooLargeLogged.add(path);
      this.logger.warn("file over GitHub's size limit — not synced", {
        path,
        size,
        limit: MAX_SYNC_FILE_BYTES,
      });
    }
    if (this.tooLargeQuiet) return; // the periodic sync: silently
    new Notice(
      `File "${path}" is too large for the repo (${mb(size)} MB, max ` +
        `${mb(MAX_SYNC_FILE_BYTES)} MB). Add it to .gitignore (Settings).`,
      TOO_LARGE_NOTICE_MS,
    );
  }

  private handleDrainIdle(): void {
    // Re-count the conflicts after EVERY drain (owner, 2026-10-10): only
    // sync() used to, so a conflict born in a background drain (interval /
    // startup with commit off) never reached the ribbon's number.
    // FIRST, before the early returns below — a cancelled drain may have
    // created conflicts too.
    this.conflictAnalyzer?.invalidate();
    // A drain may have removed or replaced a conflict copy.
    void this.closeVanishedCopyEditors();
    this.closeCancelSyncModal();
    // Every Sync re-reads every open History list (owner, 2026-10-08), so a
    // commit it just made or brought shows at once. Quiet — see refresh().
    for (const leaf of this.app?.workspace?.getLeavesOfType(DIFF2_HISTORY_VIEW_TYPE) ?? []) {
      if (leaf.view instanceof DiffHistoryView) leaf.view.refresh();
    }
    // The cancel confirmation lives HERE, not on the sync summary,
    // because a background drain (an interval tick) never
    // produces one — cancelling such a drain used to report nothing at
    // all. This fires for every path that can be cancelled.
    // The ENGINE's word decides, not only the Cancel/Keep window's flag:
    // Settings → "Stop sync" calls cancelDrain() directly, and its cancel
    // used to end in "Sync done" — or, after a full sync, in a duration-0
    // "Syncing with GitHub" box that never went away (owner, 2026-10-11).
    if (this.syncCancelRequested || this.sync2Manager?.wasLastDrainCancelled?.()) {
      this.syncCancelRequested = false;
      this.settleDrainSection("Sync canceled");
      return;
    }
    if (this.inFullSync) return; // the summary will settle it
    // A FAILED background drain says nothing here: its caller shows
    // "Sync failed: …" once the error arrives (owner, 2026-11-14). Its
    // slot goes empty — never "Sync done" over a failure. A commit
    // section running alongside is left as it is.
    if (this.sync2Manager?.wasLastDrainFailed?.()) {
      this.disarmSyncProgress();
      this.setDrainSection({ state: "none" });
      return;
    }
    // ⚠️ SETTLE, never clear: a standalone commit may be running
    // alongside and owns its own slot, so clearing the box would erase
    // a phase that is still working. The box closes by itself once
    // every section has expired.
    this.settleDrainSection("Sync done");
  }

  // The drain's last word, kept visible for a moment like the
  // commit's. ⚠️ Always DISARM here: a pending 2 s timer firing over a
  // finished drain is the 2026-09-26 field bug.
  private settleDrainSection(
    text: string,
    lingerMs = SYNC_DONE_LINGER_MS,
  ): void {
    this.disarmSyncProgress();
    const until = this.settleAt(lingerMs);
    // A commit line still on screen when the drain's last word arrives
    // leaves WITH it (owner, 2026-10-26): "Nothing to commit" → "Nothing
    // to commit / Sync done" → gone, instead of a third, one-line "Sync
    // done" after the commit's own second ran out. One that already
    // expired (the drain was busy receiving) is not brought back.
    const commit = this.noticeState.commit;
    if (commit.state === "settled" && commit.until > Date.now()) {
      this.noticeState = { ...this.noticeState, commit: { ...commit, until } };
    }
    this.setDrainSection({ state: "settled", text, until });
  }

  // The closing summary of a sync. With any number in it it stays
  // SYNC_SUMMARY_WITH_COUNTS_MS; the bare "Sync done" the usual second.
  private settleSyncSummary(n: {
    sent: number;
    received: number;
    conflicts: number;
    pluginsUpdated?: number;
    pluginsRemoved?: number;
  }): void {
    const hasPlugins = (n.pluginsUpdated ?? 0) > 0 || (n.pluginsRemoved ?? 0) > 0;
    const hasCounts = n.sent > 0 || n.received > 0 || n.conflicts > 0;
    this.settleDrainSection(
      syncSummaryText(n),
      hasPlugins
        ? SYNC_SUMMARY_WITH_PLUGINS_MS
        : hasCounts
          ? SYNC_SUMMARY_WITH_COUNTS_MS
          : SYNC_DONE_LINGER_MS,
    );
  }

  // ⚰️ `reportCommitOutcome` / `finishCommitOutcome` lived here until
  // 2026-10-03. They were the "whoever paints last wins" model: every
  // handler called them and the newest text replaced whatever was
  // there — which is precisely what let a 2 s timer paint the drain's
  // header over a running commit. With a SLOT per phase and one
  // renderer there is nothing for a handler to overwrite; see
  // `setCommitSection` / `setDrainSection` / `renderNotice`.

  // "Nothing to commit" (owner, 2026-10-05). It speaks for THIS commit
  // call only. A STANDALONE commit says it whenever its own scan found
  // nothing — even with older batches still queued (the [Commit] button
  // works on its own whatever "Sync starts with commit" says). Inside a
  // sync it is said only when the queue is empty too: with batches
  // queued the drain is about to send them, and "Nothing to commit"
  // right before "Sync done — sent 5 files" would contradict it.
  private reportNothingToCommit(queued: boolean): void {
    if (this.inFullSync && queued) {
      this.setCommitSection({ state: "none" });
      return;
    }
    this.setCommitSection({
      state: "settled",
      text: "Nothing to commit",
      // Inside a Sync it holds (see NOTHING_TO_COMMIT_IN_SYNC_MS); a
      // standalone [Commit] keeps the usual second.
      until: this.settleAt(this.inFullSync ? NOTHING_TO_COMMIT_IN_SYNC_MS : SYNC_SUMMARY_LINGER_MS),
    });
  }

  // The commit's result line (COMMIT-PASS-PERF step 4, owner
  // 2026-10-04). A STANDALONE commit shows "Committed N files" for a
  // moment. Inside a sync it shows NOTHING and closes whatever line the
  // pass had opened: the sync's own summary ("Sync done — sent …")
  // carries the number, and the extra line only blinked before the
  // drain's. "Nothing to commit" is reportNothingToCommit's, above.
  //
  // ⚠️ Extracted from the dep handler so the rule is reachable by a test.
  private reportCommitDone(count: number): void {
    if (this.inFullSync) {
      this.setCommitSection({ state: "none" });
      return;
    }
    this.setCommitSection({
      state: "settled",
      text: commitDoneNoticeText(count),
      until: this.settleAt(),
    });
  }

  // ── COMMIT-PASS-PERF §3.1: the commit's lines by FORECAST, no timers ──
  //
  // Each line shows at the START of its phase, and only if that phase is
  // forecast to take more than COMMIT_FORECAST_MS — the statistics in
  // commit-stats.ts. Without any statistics (the first commit after a
  // RESET) we say so at once. A forecast that was too low leaves the run
  // without a line; the records update and the next run is right. That
  // is the accepted, cosmetic failure mode.
  private commitCounterOn = false;
  // This pass started without any statistics (see reportCommitPlan).
  private commitNoStats = false;

  // The commit's start, as the manager reports it — extracted so the
  // wiring is reachable by a test.
  //
  // ⚠️ It does NOT arm the drain's 2 s progress gate (owner, 2026-10-06:
  // "the commit itself must know nothing about this timer"). A SYNC arms
  // it in onSyncStarted, before it runs its commit; a drain started on
  // its own arms it in handleDrainStatus. Arming here was the field bug:
  // a standalone commit ends in ~0.2 s, nothing disarmed the gate, it
  // fired 2 s later and left `syncProgressActive` ON — so the next drain
  // painted "Syncing with GitHub" at once, skipping its 700 ms delay.
  private handleCommitStarted(fullScan: boolean): void {
    this.reportCommitStarted(fullScan);
  }

  private reportCommitStarted(fullScan: boolean): void {
    this.commitCounterOn = false;
    this.commitNoStats = false;
    // A single-file commit is quick by nature: no line.
    if (!fullScan) return;
    const stats = this.commitStats;
    if (!stats || !stats.hasAny()) {
      this.commitNoStats = true;
      if (this.app.vault.getFiles().length >= NO_STATS_LINE_MIN_VISIBLE_FILES) {
        this.setCommitSection({ state: "live", text: checkingAllFilesNoticeText() });
      }
      return;
    }
    if ((stats.dotMs() ?? 0) > COMMIT_FORECAST_MS) {
      this.setCommitSection({ state: "live", text: commitStartedNoticeText() });
    }
  }

  // Stage 1 is done, nothing read yet: M = candidates + deletions.
  private reportCommitPlan(plan: ScanPlan, total: number): void {
    if (total === 0) return;
    if (this.commitNoStats) {
      // No forecast exists: count and size decide (owner, 2026-10-05).
      if (
        total > NO_STATS_COUNTER_MIN_FILES ||
        plan.checkBytes > NO_STATS_COUNTER_MIN_BYTES
      ) {
        this.commitCounterOn = true;
        this.setCommitSection({ state: "live", text: checkingNoticeText(0, total) });
      }
      return;
    }
    const forecast = this.commitStats?.forecastCheck(plan.checks, plan.checkBytes);
    // "Unknown" is not "fast": no statistics, or an action never yet
    // measured, shows the counter.
    if (
      forecast === null ||
      forecast === undefined ||
      forecast > COMMIT_FORECAST_MS
    ) {
      this.commitCounterOn = true;
      this.setCommitSection({ state: "live", text: checkingNoticeText(0, total) });
    }
  }

  private reportCommitChecked(done: number, total: number): void {
    if (!this.commitCounterOn) return;
    this.setCommitSection({ state: "live", text: checkingNoticeText(done, total) });
  }


  // Arm the "this is taking a while" switch. Only the TEXT changes when
  // it fires — by then the notice usually already exists, carrying the
  // commit outcome.
  private disarmSyncProgress(): void {
    if (this.syncProgressTimer !== null) {
      window.clearTimeout(this.syncProgressTimer);
      this.syncProgressTimer = null;
    }
    this.syncProgressActive = false;
  }

  private armSyncProgressNotice(): void {
    if (this.syncProgressTimer !== null || this.syncProgressActive) return;
    this.syncProgressTimer = window.setTimeout(() => {
      this.syncProgressTimer = null;
      this.syncProgressActive = true;
      // ⚠️ THE GATE ONLY — the timer paints nothing now.
      //
      // It used to call the DRAIN's text builder, which on 2026-10-03
      // fired five seconds inside a 7.2 s commit pass and overwrote it
      // ("Committing…" → "Syncing with GitHub" → "Committing 100 of
      // 250"). The guard that followed was a patch; sections remove
      // the possibility: each phase writes its own slot and the
      // renderer composes them, so opening the gate cannot move
      // anyone's text.
      this.repaintSyncProgressNotice();
    }, SYNC_PROGRESS_DELAY_MS);
  }

  // Repaints are ignored until the delay has elapsed: before that the
  // notice is showing the commit outcome, and overwriting it early would
  // undo the very sequencing this design is for.
  private repaintSyncProgressNotice(): void {
    if (!this.syncProgressActive) return;
    // The DRAIN's slot only. ⚠️ `pending` counts: a drain that is still
    // inside its 500 ms start delay but already has counters has
    // plainly earned a line, and upgrading it to `live` here is what
    // shows it. Only a FINISHED or absent drain is refused — repainting
    // one would resurrect a phase that is over.
    const d = this.noticeState.drain.state;
    if (d === "settled" || d === "none") return;
    // A drain that FOUND work — its counters are about to show — takes a
    // held "Nothing to commit" away (owner, 2026-10-26): from here the
    // notice is about what is being received or sent.
    const p = this.sync2Manager?.getDrainStatus().progress ?? null;
    const foundWork = p !== null && (p.pullTotal > 0 || p.pushTotal > 0);
    const c = this.noticeState.commit;
    if (foundWork && c.state === "settled" && c.text === "Nothing to commit") {
      this.noticeState = { ...this.noticeState, commit: { state: "none" } };
    }
    this.setDrainSection({
      state: "live",
      text: this.currentSyncProgressText(),
    });
  }

  // Before the drain reports anything (the commit pass is still
  // running) there are no counters, and the header alone is the honest
  // statement: "working on it".
  private currentSyncProgressText(): string {
    const p = this.sync2Manager?.getDrainStatus().progress ?? null;
    return progressNoticeText(
      p ?? {
        pullDone: 0,
        pullTotal: 0,
        pushDone: 0,
        pushTotal: 0,
        conflicts: 0,
      },
    );
  }

  // ⚠️ A `duration: 0` notice never dismisses itself. Every exit path
  // must end in finishSyncNotice() or this — success, error, cancel — or
  // it hangs on screen until Obsidian restarts, which is worse than
  // showing no progress at all.
  private clearSyncNotice(): void {
    this.noticeState = EMPTY_NOTICE_STATE;
    if (this.noticeDeadlineTimer !== null) {
      window.clearTimeout(this.noticeDeadlineTimer);
      this.noticeDeadlineTimer = null;
    }
    this.disarmSyncProgress();
    if (this.syncNoticeHideTimer !== null) {
      window.clearTimeout(this.syncNoticeHideTimer);
      this.syncNoticeHideTimer = null;
    }
    this.syncNotice?.hide();
    this.syncNotice = null;
  }

  // ── status bar ──────────────────────────────────────────────────────

  showStatusBarItem(): void {
    if (this.statusBarItem) return;
    this.statusBarItem = this.addStatusBarItem();
    this.statusBarItem.style.cursor = "pointer";
    // white-space: pre keeps the leading space in " (↑ N)" from collapsing
    // against the "GitHub" label in the flex status-bar item.
    this.statusBarItem.addClass("git-easy-sync-statusbar");
    // E2 (TODO §7) — the single "GitHub" item is clickable → the status menu.
    this.statusBarItem.addEventListener("click", (evt) =>
      this.showStatusBarMenu(evt),
    );
    this.updateStatusBarItem();
    // Seed the push-queue depth so "↑ N" is correct on first paint even when the
    // sync ribbon (which also seeds it) is hidden — pre-existing batches from an
    // offline session / crash recovery would otherwise show no ↑ until the next
    // queue mutation.
    void this.seedPendingBatchesDepth();
  }

  hideStatusBarItem(): void {
    this.statusBarItem?.remove();
    this.statusBarItem = null;
  }

  updateStatusBarItem(): void {
    const el = this.statusBarItem;
    if (!el) return;
    // E2 (TODO §6): "GitHub (↑ N | M ⁇)". NO spinner — during a drain the WHOLE
    // item greens (the `-syncing` class on el: "GitHub" + the "( | )" brackets/
    // pipe), while the "↑ N" decreases live as batches push (onQueueDepthChanged
    // → here). The suffix segments override with their own colours: "↑ N" green
    // (same either way), "M ⁇" red (overrides the syncing-green). Rebuilt each
    // call (cheap).
    el.empty();
    el.toggleClass("git-easy-sync-statusbar-syncing", this.drainRunning);
    const ghSpan = el.createSpan({ text: "GitHub" });
    // §35 — the "GitHub" word turns red while the token is expired (overrides the
    // syncing-green), so the failure is visible without opening the menu.
    if (this.tokenExpiredFlag?.isExpiredCached() ?? false) {
      ghSpan.addClass("git-easy-sync-statusbar-token-expired");
    }
    const conflicts = this.conflictAnalyzer?.filesInConflict() ?? 0;
    for (const seg of statusBarSuffix(this.currentQueueDepth, conflicts)) {
      const span = el.createSpan({ text: seg.text });
      if (seg.cls === "up") span.addClass("git-easy-sync-statusbar-up");
      else if (seg.cls === "conflict")
        span.addClass("git-easy-sync-statusbar-conflict");
    }
  }

  // E2 (TODO §7) — the clickable status-bar menu. Three states (uninitialized /
  // token-expired / normal) + count-aware labels come from the pure
  // buildStatusMenu; this is just the Obsidian Menu wiring.
  private showStatusBarMenu(evt: MouseEvent): void {
    const menu = new Menu();
    const items = buildStatusMenu({
      state: statusMenuState(
        this.isConfigured(),
        this.tokenExpiredFlag?.isExpiredCached() ?? false,
      ),
      pluginName: manifest.name,
      queueDepth: this.currentQueueDepth,
      conflictCount: this.conflictAnalyzer?.filesInConflict() ?? 0,
      hasActiveFile: this.activeFilePath() !== null,
    });
    for (const item of items) {
      if (item.separatorBefore) menu.addSeparator();
      menu.addItem((mi) => {
        mi.setTitle(item.label);
        // key===null = a grey heading; disabled = a greyed action item
        // (current-file-bound with no active file). Both: no click.
        if (item.key === null || item.disabled) {
          mi.setDisabled(true);
          return;
        }
        const key = item.key;
        mi.onClick(() => this.dispatchStatusMenuAction(key));
      });
    }
    menu.showAtMouseEvent(evt);
  }

  private dispatchStatusMenuAction(key: MenuActionKey): void {
    switch (key) {
      case "sync-all":
        void this.sync(true); // §7: always commit + drain, ignoring the toggle
        break;
      case "commit-all":
        void this.commit();
        break;
      case "commit-current":
        void this.commitFile();
        break;
      case "pull-push":
        void this.uploadOnly();
        break;
      case "open-diff":
        void this.activateDiffEditView();
        break;
      case "open-history":
        this.openHistoryOfActiveFile();
        break;
      case "settings":
        this.openSettings();
        break;
    }
  }

  private openSettings(): void {
    const setting = (
      this.app as unknown as {
        setting: { open(): void; openTabById(id: string): void };
      }
    ).setting;
    try {
      setting.open();
      setting.openTabById(manifest.id);
    } catch {
      // Best effort — older Obsidian may not expose openTabById.
    }
  }

  // ── sync ribbon ─────────────────────────────────────────────────────

  showSyncRibbonIcon(): void {
    if (this.syncRibbonIcon) return;
    this.syncRibbonIcon = this.addRibbonIcon(
      "refresh-cw",
      "Sync with GitHub",
      // Wrap (not .bind): addRibbonIcon invokes the callback with the click
      // MouseEvent, which would leak into sync()'s new `forceCommit` param and
      // make the ribbon always commit+drain regardless of syncStartsWithCommit.
      () => void this.sync(),
    );
    // Seed the badge with the current push-queue depth so the icon
    // reflects on-disk state on first paint — covers the case where
    // the plugin loads with pre-existing batches (offline session,
    // crash recovery, etc.).
    void this.seedPendingBatchesDepth();
    // Reflect an already-running drain (icon created mid-sync).
    if (this.drainRunning) {
      this.syncRibbonIcon.toggleClass(
        "git-easy-sync-ribbon-syncing",
        true,
      );
    }
    this.applySyncIconSpin(); // TODO §14 — seed the -no-spin marker from the setting
    // §35 — an icon (re)created while the token is already expired (e.g. the user
    // just toggled the ribbon setting) must paint red + "Token expired" at once.
    this.refreshSyncRibbonTokenExpired();
  }

  // TODO §14 — the sync ribbon icon spins + accent-tints while a drain runs. The spin is
  // optional: when spinSyncIcon is false we keep the accent tint (the "syncing" cue) but
  // suppress the rotation via the -no-spin marker (styles.css zeroes the animation when
  // both classes are present). The marker rides the element across drains, so it's set on
  // icon creation and re-applied whenever the setting changes (settings tab). No-op-safe
  // when the ribbon icon is hidden.
  applySyncIconSpin(): void {
    this.syncRibbonIcon?.toggleClass(
      "git-easy-sync-no-spin",
      !(this.settings.spinSyncIcon ?? true),
    );
  }

  // Seed the cached push-queue depth from disk so both the ribbon badge and the
  // E2 status-bar "↑ N" are correct on first paint (pre-existing batches from an
  // offline session / crash recovery). Called by show{SyncRibbonIcon,
  // StatusBarItem}; refreshRibbonPendingBatchesBadge repaints both surfaces.
  private async seedPendingBatchesDepth(): Promise<void> {
    try {
      this.refreshRibbonPendingBatchesBadge(
        await this.sync2Manager.queueDepth(),
      );
    } catch {
      // ignored — startup race, the next sync click refreshes anyway
    }
  }

  hideSyncRibbonIcon(): void {
    this.ribbonPendingBatchesBadge?.remove();
    this.ribbonPendingBatchesBadge = null;
    this.syncRibbonIcon?.remove();
    this.syncRibbonIcon = null;
    // 2.0.2-beta2: the badge may now move to [Commit] if it's
    // still visible. Repaint with the cached depth.
    this.applyPendingBatchesBadge();
  }

  // ── commit ribbon (Stage 7) ─────────────────────────────────────────

  // Independent of the Sync ribbon icon. When the user enables
  // `showCommitRibbonButton`, a separate [Commit] icon appears.
  // Clicking it triggers change-detection + enqueue ONLY — never
  // touches the network. In split mode (master toggle false) this
  // is the only way to add commits to .push-queue.
  commitRibbonIcon: HTMLElement | null = null;

  showCommitRibbonIcon(): void {
    if (this.commitRibbonIcon) return;
    this.commitRibbonIcon = this.addRibbonIcon(
      "git-commit",
      "Commit local changes",
      this.commit.bind(this),
    );
    // 2.0.2-beta2: if [Sync] is currently hidden, the depth badge
    // moves to this newly-shown [Commit] icon.
    this.applyPendingBatchesBadge();
  }

  hideCommitRibbonIcon(): void {
    this.commitRibbonPendingBatchesBadge?.remove();
    this.commitRibbonPendingBatchesBadge = null;
    this.commitRibbonIcon?.remove();
    this.commitRibbonIcon = null;
    // 2.0.2-beta2: ensure no stale badge sticks around.
    this.applyPendingBatchesBadge();
  }

  // ── diff-panel ribbon (E3, R2.7.4 / TODO §9) ─────────────────────────

  // Separate ribbon icon (NOT the sync icon) — always-available entry to the
  // diff-panel (Conflicts / Deleted / Compare), independent of whether there
  // are conflicts. Carries a red conflict-count badge + a count-aware tooltip.
  showDiffRibbonIcon(): void {
    if (this.diffRibbonIcon) return;
    this.diffRibbonIcon = this.addRibbonIcon(
      "git-merge", // distinct from the sync icon's refresh-cw
      // ⚠️ A STABLE title (owner, 2026-10-10): Obsidian remembers a ribbon
      // item's place under "<plugin id>:<title>". With the conflict count
      // in the title, every reload with a different count registered a
      // "new" item with no saved place, and the icon jumped to the top of
      // the ribbon. The count lives in the tooltip only (set just below).
      diffTooltip(0),
      () => void this.activateDiffEditView(),
    );
    // Seed badge + tooltip on creation (correct on a cold onload AND when the
    // settings toggle creates this icon mid-session — ConflictAnalyzer is live).
    this.refreshDiffRibbonBadge();
  }

  hideDiffRibbonIcon(): void {
    this.diffRibbonConflictBadge?.remove();
    this.diffRibbonConflictBadge = null;
    this.diffRibbonIcon?.remove();
    this.diffRibbonIcon = null;
  }

  // Repaint the diff icon's conflict badge + tooltip. The ICON stays visible at
  // 0 conflicts (its value is Deleted/Compare access, R2.7.4) — only the badge
  // is removed. Called from refreshConflictUI (ConflictAnalyzer subscribe).
  private refreshDiffRibbonBadge(): void {
    const icon = this.diffRibbonIcon;
    if (!icon) return;
    const count = this.conflictAnalyzer?.filesInConflict() ?? 0;
    setTooltip(icon, diffTooltip(count)); // tooltip tracks the count even at 0
    if (count <= 0) {
      this.diffRibbonConflictBadge?.remove();
      this.diffRibbonConflictBadge = null;
      return;
    }
    if (!this.diffRibbonConflictBadge) {
      this.diffRibbonConflictBadge = this.createRibbonBadgeOn(
        icon,
        // red — conflicts need attention (mirrors the pending badge's
        // --color-green; --color-red is the background-intent token + hex fallback).
        "var(--color-red, #dc2626)",
      );
    }
    this.diffRibbonConflictBadge.setText(String(count));
  }

  // Click handler for [Commit]: enqueue local changes to .push-queue
  // without triggering drain. Uses Sync2Manager.commitOnly() which
  // runs the change-detection + enqueue path and stops there.
  async commit(): Promise<void> {
    if (this.queuedForReload({ commit: true, user: true })) return;
    // ⚠️ The .gitignore gate, as before a sync (owner, 2026-09-28): a
    // commit builds its batch FROM the .gitignore rules, so committing
    // while those rules are in dispute — or while the one-time analysis is
    // still deciding them — enqueues files chosen by rules that are about
    // to change. This path used to skip the gate entirely, which is also
    // how a [Commit] during the background analysis could put a second
    // enforce() on the same files. NOT the tracked-conflict reminder (owner,
    // 2026-10-31): a commit sends nothing, and that window is about sending.
    if (!(await this.connectionGate("user"))) return;
    if (!(await this.gitignoreGate())) return;
    try {
      await this.sync2Manager.commitOnly();
    } catch (err) {
      this.logger?.error("Commit ribbon click failed", {
        error: String(err),
      });
      // ⚠️ Take the shared notice down BEFORE the error toast. A
      // standalone commit has neither of the events the sync teardown
      // hangs on (drain → idle, onSyncCompleted), so a throw mid-commit
      // is the one path that could leave "Committing…" on screen until
      // Obsidian restarts — the notice has duration 0 by design.
      this.clearSyncNotice();
      new Notice(commitWaitsNoticeText(err) ?? `Commit failed: ${err}`, 10000);
    }
  }

  // Stage 7: pure drain entry point — uploads pending commits to
  // GitHub without first running change-detection / enqueue. Mirrors
  // backgroundDrain() but as a user-facing command so the toast +
  // log path goes through the same error-handling shape as sync().
  async uploadOnly(): Promise<void> {
    if (this.queuedForReload({ drain: true, user: true })) return;
    if (!(await this.connectionGate("user"))) return;
    if (!this.isConfigured()) {
      this.logger?.warn("Sync plugin not configured — command ignored");
      new Notice("Sync plugin not configured");
      return;
    }
    // 2.0.2-beta2: silently ignore if a drain is already running.
    // The existing drain's tail re-check loop will catch any
    // batches that landed since it started; we don't need to
    // queue another drain attempt. The Settings drain-status
    // section + the [Cancel sync] command remain available for
    // direct control.
    // The SAME guard as Sync (owner, 2026-10-09): a running Sync — its
    // commit part included — or drain means this drain is not started.
    if (this.sync2Manager.isSyncBusy()) {
      this.logger?.warn(
        "uploadOnly command: a sync is already running, ignoring",
      );
      return;
    }
    // §35 — user path (status-menu "Pull from repo and push stored commits"):
    // a latched token short-circuits before any network → recovery modal.
    if (this.gateOnTokenExpired("user")) return;
    if (!(await this.confirmPendingConflictsBeforeSync())) return;
    try {
      const ran = await this.sync2Manager.resumeQueue({ summary: true }); // the full summary (owner, 2026-10-31)
      // §35: drain-only path — a successful sync never clears the latch. SET on
      // an auth error below.
      // DOT-FILES §8.1.6, on the same terms as in sync() (owner, 2026-12-02).
      if (ran === "done" && !this.sync2Manager.wasLastDrainCancelled() && !this.sync2Manager.wasLastDrainFailed()) {
        await this.cleanupMigratedGitignoresOnRemote();
      }
    } catch (err) {
      this.logger?.error("Upload-only command failed", {
        err: describeError(err),
      });
      this.sync2Manager.recordDrainError(err);
      this.tokenExpiredFlag?.note(err); // §35: AuthError → latch the marker
      if (err instanceof AuthError) {
        this.showTokenExpiredModal(); // §35: user → modal, suppress the raw toast
      } else {
        new Notice(`Upload failed: ${err}`, 10000);
      }
    }
    this.conflictAnalyzer?.invalidate();
  }

  // 2.0.2-beta2: commit a single file (typically the file in the
  // active tab). Surfaces an explicit Notice when the path is in
  // .gitignore so the user understands why their explicit commit
  // was a no-op.
  // `pathArg`: a file queued while our own reload was pending; otherwise the
  // active file.
  async commitFile(pathArg?: string): Promise<void> {
    // Only while our own reload is pending is the file read before the
    // connection window (which otherwise goes first — owner, 2026-11-21).
    if (this.selfReloadPending) {
      const asked = pathArg ?? this.activeFilePath();
      if (asked !== null && this.queuedForReload({ file: asked, user: true })) return;
    }
    if (!(await this.connectionGate("user"))) return;
    if (!this.isConfigured()) {
      this.logger?.warn("Sync plugin not configured — command ignored");
      new Notice("Sync plugin not configured");
      return;
    }
    const path = pathArg ?? this.activeFilePath();
    if (path === null) {
      new Notice("No active file to commit", 5000);
      return;
    }
    // Same gate as commit() above — one file or all of them, the rules
    // deciding what may travel are the same rules (and no reminder either).
    if (!(await this.gitignoreGate())) return;
    try {
      const outcome = await this.sync2Manager.commitFile(path);
      if (outcome.kind === "ignored") {
        this.logger?.warn("commit-file: the file is ignored by .gitignore — not committed", { path });
        new Notice("File is in git-ignore list", 6000);
      }
      // No own notice for "no-change" / "committed" (owner, 2026-10-10): the
      // commit pass already says "Nothing to commit" / "Committed 1 file" —
      // a second toast for the same thing was noise.
    } catch (err) {
      this.logger?.error("commit-file command failed", {
        err: describeError(err),
        path,
      });
      // The same words as [Commit] (owner, 2026-11-29, chapter 3).
      new Notice(commitWaitsNoticeText(err) ?? `Commit failed: ${err}`, 10000);
    }
  }

  // 2.0.2-beta2 BRAT-style auto-reload handler. Called by Sync2Manager
  // at end of a successful drain with the IDs of plugins whose files
  // were just written. For each enabled affected plugin, reload it via
  // `reloadPluginById` (reloadPlugin on desktop; disable+enable on
  // Mobile, where reloadPlugin does NOT exist — the field-reported
  // 2026-05-31 bug). Scheduled on a 500ms timeout so the drain stack
  // frame unwinds before a self-reload tears this instance down.
  // `ownBuild`: how a new build of THIS plugin stands — "staged" by the
  // drain (the bootloader of the reload's start installs it; the only way a
  // drain brings it), or "installed" already by the start-up sweep.
  private handlePluginsAffectedReload(ids: string[], ownBuild: "staged" | "installed" = "staged"): void {
    const plugins = pluginManagerOf(this.app);
    if (!canReloadPlugins(plugins)) {
      this.logger?.warn(
        "BRAT-style reload requested but no reload mechanism is available " +
          "(neither app.plugins.reloadPlugin nor disablePlugin+enablePlugin)",
        { ids },
      );
      return;
    }
    const enabled = plugins?.enabledPlugins;
    const willReload: string[] = [];
    for (const id of ids) {
      // Skip disabled plugins — reload would just enable them, which
      // is surprising. Self (git-easy-sync) is treated the same as
      // any other plugin: the new main.js is already on disk (the
      // marker swap completed), so disable+enable loads the new code.
      if (enabled !== undefined && !enabled.has(id)) {
        // INFO (owner, 2026-10-25): the update of a disabled plugin just
        // arrived — nothing changed or lost on this device.
        this.logger?.info(
          "BRAT-style reload skipped: plugin not enabled",
          { id },
        );
        continue;
      }
      willReload.push(id);
    }
    if (willReload.length === 0) return;
    // ⚠️ Anything that wants the network AFTER this point will be cut off
    // mid-flight: the reload tears this instance down, taking the
    // WorkerClient with it (field log 2026-09-28 —
    // "gitignore remote cleanup failed … WorkerClient terminated").
    if (willReload.includes(manifest.id)) this.selfReloadPending = true;
    this.logger?.info("BRAT-style reload scheduled", { ids: willReload });
    // Scheduled on a 500 ms timeout so the drain stack frame unwinds
    // before a self-reload tears this instance down. Our OWN windows are
    // restored by the SEPARATE onunload→onload marker
    // (saveDiff2Layout/restoreDiff2Layout, §4.5.3) — untouched by this.
    // A reloaded plugin's OWN windows close (same as when BRAT itself
    // updates it — expected).
    // Our OWN reload is held back further, past the summary's linger:
    // it tears this instance down, and the summary notice with it.
    const selfNotBefore = Date.now() + SELF_RELOAD_DELAY_MS;
    if (this.reloadTimer !== null) window.clearTimeout(this.reloadTimer);
    this.reloadTimer = window.setTimeout(() => {
      this.reloadTimer = null;
      void this.reloadAffectedPlugins(willReload, selfNotBefore, ownBuild);
    }, 500);
  }

  private async pluginManifestExists(id: string): Promise<boolean> {
    try {
      return await this.app.vault.adapter.exists(
        normalizePath(`${this.app.vault.configDir}/plugins/${id}/manifest.json`),
      );
    } catch {
      // Unknown is not "gone": never unload a plugin on a failed check.
      return true;
    }
  }

  // Is a build of this plugin still staged for the next start? Unknown (a
  // failed check) counts as yes: the reload then happens as it always did.
  private async ownBuildStaged(): Promise<boolean> {
    try {
      return await hasStagedSelfUpdate(
        this.app.vault.adapter,
        normalizePath(`${this.app.vault.configDir}/plugins/${manifest.id}`),
      );
    } catch {
      return true;
    }
  }

  // A plugin's manifest AS IT IS ON DISK right now. `null` when it is
  // missing or unreadable — the caller treats that as "do not touch",
  // which is the fail-safe direction (§4.1).
  private async readPluginManifest(id: string): Promise<string | null> {
    const path = normalizePath(
      `${this.app.vault.configDir}/plugins/${id}/manifest.json`,
    );
    try {
      if (!(await this.app.vault.adapter.exists(path))) return null;
      return await this.app.vault.adapter.read(path);
    } catch {
      return null;
    }
  }

  // Reload each plugin and SAY what happened (§4.2, §4.3).
  //
  // Sequential, and OUR OWN id goes last. Reloading self tears this
  // instance down mid-loop, so anything after it would never run —
  // with the old per-plugin timers that was a race, and a race whose
  // losers are silently not-updated plugins.
  private async reloadAffectedPlugins(
    ids: string[],
    selfNotBefore = 0,
    ownBuild: "staged" | "installed" = "staged",
  ): Promise<void> {
    const ordered = [
      ...ids.filter((id) => id !== manifest.id),
      ...ids.filter((id) => id === manifest.id),
    ];
    const pm = pluginManagerOf(this.app);
    for (const id of ordered) {
      // REMOVED by the sync (owner, 2026-10-05): its manifest.json is
      // gone, so the "new version" is "no plugin". Unload it now and drop
      // it from the enabled list — before this it kept running from
      // memory until a restart, then vanished silently. Never our own:
      // the drain refuses a remote deletion of our folder.
      if (id !== manifest.id && !(await this.pluginManifestExists(id))) {
        const unload = pm?.disablePluginAndSave ?? pm?.disablePlugin;
        try {
          await unload?.call(pm, id);
          this.logger?.warn("Plugin removed by sync: unloaded", { id });
          new Notice(`Plugin "${id}" removed`, 3000);
        } catch (err) {
          this.logger?.error("Plugin removed by sync: unload FAILED", {
            id,
            err: describeError(err),
          });
        }
        continue;
      }
      if (id === manifest.id) {
        const wait = selfNotBefore - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
      // A copy switched off meanwhile touches no plugin (chapter 6, two
      // copies): it would re-enable ours, or reload others for a copy that
      // no longer exists.
      if (isRetiredCopy()) {
        this.logger?.info("Plugin reload skipped: this plugin copy was switched off", { id });
        return;
      }
      // A Reset since the Sync threw our staged build away (owner,
      // 2026-11-27, chapter 6): nothing new to load. Reloading would only
      // close Settings under the person's hands — skip, and release what was
      // asked meanwhile. Only for a build the drain STAGED: one the start-up
      // sweep installed itself leaves nothing staged and still needs the
      // reload (the running code is older than main.js on disk).
      if (id === manifest.id && ownBuild === "staged" && !(await this.ownBuildStaged())) {
        this.logger?.info("Plugin reload skipped: no new build of this plugin is waiting any more", { id });
        await this.releaseSelfReload();
        continue;
      }
      // §4.1 — the gate, and it has to be HERE: before `disablePlugin`,
      // which is the act that does the damage. Read at reload time, from
      // disk, because the disk holds the version Obsidian will actually
      // load (the resolver may have kept ours, §28) — not the manifest
      // cache Obsidian filled at ITS startup.
      const manifestText = await this.readPluginManifest(id);
      const skip = reloadSkipReason(manifestText, Platform.isDesktopApp);
      if (skip !== null) {
        this.logger?.warn("BRAT-style reload skipped", { id, reason: skip });
        if (id === manifest.id) await this.releaseSelfReload();
        continue;
      }
      // The RUNNING version, read before the reload replaces it.
      const oldVersion = runningPluginVersion(pm, id);
      let outcome: ReloadOutcome;
      if (id === manifest.id) this.selfReloadInProgress = true;
      try {
        outcome = await reloadPluginById(this.app, id);
      } catch (err) {
        // `describeError` gives a structured object; `reason` is one
        // log line, so stringify here rather than widen the type for a
        // single call site.
        outcome = { ok: false, reason: JSON.stringify(describeError(err)) };
      }
      if (outcome.ok) {
        this.logger?.info("BRAT-style reload done", { id });
        // One toast PER plugin, after the fact (owner, 2026-10-05) —
        // they stack, and three seconds each is enough to read them.
        // ⚠️ Not for OUR OWN id: the bootloader in the new instance
        // announces an applied stage (with its version), and this loop
        // keeps running in the torn-down old instance — both spoke, and
        // the owner saw two toasts for one update. A self-reload with no
        // stage behind it changed no code, so it says nothing.
        if (id === manifest.id) continue;
        new Notice(
          pluginUpdatedText(
            id,
            oldVersion,
            manifestText === null ? null : readPluginVersion(manifestText),
          ),
          3000,
        );
        continue;
      }
      // ⚠️ error, not warn: a plugin the user was running is now
      // unloaded, and only a restart brings it back. The 2026-08-02
      // investigation ran entirely on the log — without this line the
      // next one starts from nothing.
      this.logger?.error("BRAT-style reload FAILED", {
        id,
        reason: outcome.reason,
      });
      // Still running (the disable failed) → what was asked runs here; a
      // copy the failed reload switched off runs nothing (retired).
      if (id === manifest.id) await this.releaseSelfReload();
      new Notice(
        `"${id}" could not be reloaded after an update. Restart ` +
          `Obsidian to finish updating it.`,
        10000,
      );
    }
    // ⚰️ The aggregated "N plugins updated" toast lived here. The count
    // moved to the sync summary's plugin line; the toasts are per plugin.
  }

  // 2.0.2-beta2: cancel the currently-running drain. Silently
  // no-ops if nothing is running — a single keystroke shouldn't
  // surface a toast for the "nothing to cancel" case.
  async cancelSync(): Promise<void> {
    if (this.sync2Manager.getDrainStatus().state !== "running") {
      return;
    }
    this.syncCancelRequested = true;
    this.sync2Manager.cancelDrain();
  }

  // §35 — the pre-flight token-expired GATE. Every GitHub-touching sync surface
  // calls this FIRST; it returns true when the token-expired latch is set, in
  // which case the caller must abort BEFORE any network. The reaction forks on
  // WHO triggered the sync:
  //   • "user"  (ribbon / menu Sync All / Pull-push) → the
  //     recovery modal, EVERY time (unthrottled — the field-reported reshow bug);
  //   • "auto"  (interval tick / startup) → a brief "Sync skipped: token expired"
  //     Notice, never the modal (they run silently, §35 addition).
  // AuthError is non-retriable, so on a latched token this short-circuit is why a
  // repeat Sync "finishes fast" with no failing network call (and no more of the
  // ugly "Failed to get branch head sha, status 401" toast).
  private gateOnTokenExpired(origin: "user" | "auto"): boolean {
    if (!(this.tokenExpiredFlag?.isExpiredCached() ?? false)) return false;
    // The token was there and is gone: an ERROR, not a WARN (owner, 2026-10-08).
    this.logger?.error("Sync skipped: the GitHub token has expired", { origin });
    if (origin === "user") this.showTokenExpiredModal();
    else new Notice("Sync skipped: token expired", SYNC_SKIPPED_NOTICE_MS);
    return true;
  }

  // Open the TokenExpiredModal with step-by-step recovery guidance. No throttle
  // (§35): a user-initiated Sync re-opens it every time. A single open-flag
  // stops a duplicate stacking while one is already up; it clears via the
  // modal's onClosed hook so the NEXT Sync gets a fresh modal.
  private showTokenExpiredModal(): void {
    if (this.tokenExpiredModalOpen) return;
    try {
      const modal = new TokenExpiredModal(
        this.app,
        () => {
          // Reveal the plugin's settings tab. Obsidian's
          // setting.open + openTabById API gives us the deep link.
          const setting = (
            this.app as unknown as {
              setting: {
                open(): void;
                openTabById(id: string): void;
              };
            }
          ).setting;
          try {
            setting.open();
            setting.openTabById(manifest.id);
          } catch {
            // Best effort — older Obsidian versions may not expose
            // openTabById. The modal still ran, the user can open
            // settings manually.
          }
        },
        // §35 — auto-dismiss when the latch clears (the user edited a
        // Remote-Repository field or a Test-connection probe succeeded).
        () => this.tokenExpiredFlag?.isExpiredCached() ?? false,
        // §35 — clear the open-guard so the next Sync can re-open it.
        () => {
          this.tokenExpiredModalOpen = false;
        },
        // §35 — 401/403 class picks the modal's intro paragraph.
        this.tokenExpiredFlag?.getKind() ?? "invalid",
      );
      this.tokenExpiredModalOpen = true;
      modal.open();
    } catch (modalErr) {
      this.tokenExpiredModalOpen = false;
      this.logger?.warn("TokenExpiredModal open failed", {
        err: String(modalErr),
      });
    }
  }

  // ── auto-sync interval ──────────────────────────────────────────────

  startSyncInterval(): void {
    if (this.syncIntervalId !== null) return;
    // The tick + startup decisions all live in IntervalScheduler so
    // its branches (interval tick, startup) can be
    // unit-tested without spinning up a real Obsidian. main.ts only
    // wires the settings predicates, the Sync2Manager ops, and the
    // OS-level setInterval handle.
    this.intervalScheduler = new IntervalScheduler({
      // Changed connection settings count too (owner, 2026-11-21): the
      // timer reaches sync(), whose first step is the window.
      // Damaged plugin data stops it until a Reset (owner, 2026-11-23).
      isConfigured: () =>
        !this.pluginDataDamaged && (this.isConfigured() || this.connectionChangedFromRecord()),
      intervalEnabled: () => this.settings.syncStrategy === "interval",
      intervalMinutes: () => this.settings.syncInterval,
      syncStartsWithCommit: () => this.settings.syncStartsWithCommit ?? true,
      // Background drain skips the pre-sync confirmation modal —
      // interval timers and the startup pulse are not user-driven,
      // so a blocking dialog would surprise the user. Detection
      // still runs; conflicts still land as siblings in the vault.
      drain: () => this.backgroundDrain(),
      // §35 — interval/startup full-sync is automatic: a token-expired
      // short-circuit stays silent (a brief Notice, not the recovery modal).
      // The periodic sync skips too-large files silently; the startup sync
      // reports them like a manual one (owner, 2026-10-11).
      fullSync: (reason) =>
        this.sync(false, { background: true, quietTooLarge: reason === "interval" }),
      logError: (label, err) => {
        void this.logger.error(label, err);
      },
      settingsBeingEdited: () => this.connectionSettingsBeingEdited,
      logInfo: (msg) => this.logger.info(msg),
      setInterval: (fn, ms) => window.setInterval(fn, ms),
      clearInterval: (id) => window.clearInterval(id),
    });
    this.intervalScheduler.start();
    const active = this.intervalScheduler.getTimerId();
    if (active !== null) {
      this.syncIntervalId = active;
      this.registerInterval(active);
    }
  }

  // Startup hook for `syncOnStartup: true`. Same autoCommit gate as
  // interval, but with one extra step in the off-case: drain pending
  // queue batches that survived the previous Obsidian session
  // (offline pushes that never went through). The user explicitly
  // opted into "sync on startup" — pushing whatever they had queued
  // last time is the obvious right thing.
  private dotSpaceScope(): DotSpaceScope {
    return {
      configDir: this.app.vault.configDir,
      syncConfigDir: () => this.settings.syncConfigDir ?? true,
    };
  }

  // THE cleanup of synthetic conflict copies (sync2/synthetic-conflicts.ts):
  // at plugin start, when the Diff Panel opens and on Ctrl/Cmd+R in it.
  // Returns the copies that remain, for the panel's list. Never throws.
  private async cleanSyntheticCopies(): Promise<SyntheticCopy[]> {
    if (!this.conflictStoreV2) return [];
    try {
      const r = await cleanSyntheticConflicts({
        vault: this.app.vault,
        store: this.conflictStoreV2,
        scope: this.dotSpaceScope(),
        computeSha: (bytes: ArrayBuffer) => this.workerClient.computeGitBlobSHA(bytes),
        logger: this.logger,
      });
      if (r.removed.length > 0) this.conflictAnalyzer?.invalidate();
      return r.survivors;
    } catch (err) {
      this.logger.error("Could not look for leftover conflict copies", `${err}`);
      return [];
    }
  }

  private async runStartupSync(): Promise<void> {
    await this.intervalScheduler.runStartup();
  }

  stopSyncInterval(): void {
    if (this.intervalScheduler) this.intervalScheduler.stop();
    this.syncIntervalId = null;
  }

  restartSyncInterval(): void {
    this.stopSyncInterval();
    this.startSyncInterval();
  }

  // Opens the Diff-Edit view in a workspace tab, reusing an existing
  // leaf if one is already open (single-view model — R2.0). Standard
  // Obsidian pattern: query workspace.getLeavesOfType, fall back to
  // getLeaf("tab") + setViewState. Returns once the leaf is revealed.
  // LOG-VIEWER, from Settings → Logging → "View log" (owner, 2026-10-08):
  // desktop → its own OS window, ABOVE the Settings dialog (close it and
  // Settings are still there; drag its tab into the main window to keep
  // it); phone → no pop-outs, so a FULL-SCREEN modal above Settings —
  // closing it returns to Settings. An open viewer is brought
  // forward, never doubled. See log-open-target.ts.
  // The window "View plugin's log" was pressed in (Settings — its own
  // window when Obsidian's "settingsPopoutWindow" is on): it gets the
  // focus back when the viewer's pop-out closes.
  private logViewerOpenedFrom: Window | null = null;

  async openLogViewer(): Promise<void> {
    const { workspace } = this.app;
    this.logViewerOpenedFrom = activeWindow;
    const open = workspace.getLeavesOfType(LOG_VIEWER_VIEW_TYPE)[0];
    const target = logViewerTarget({
      hasOpenViewer: open !== undefined,
      canPopout: Platform.isDesktopApp,
    });
    if (target === "reveal" && open) {
      await bringLeafToFront(open, {
        mainWindow: window,
        revealLeaf: (l) => workspace.revealLeaf(l),
        closeSettings: () => this.closeSettingsDialog(),
      });
      return;
    }
    if (target === "popout") {
      try {
        const leaf = workspace.openPopoutLeaf({ size: { width: 1000, height: 700 } });
        await leaf.setViewState({ type: LOG_VIEWER_VIEW_TYPE, active: true });
        return;
      } catch (err) {
        // An Electron too old for pop-outs: the phone's modal works there too.
        this.logger.warn("log viewer: pop-out window unavailable, opening the modal", {
          err: `${err}`,
        });
      }
    }
    new LogViewerModal(this.app, this.logViewerDeps()).open();
  }

  // LOG-VIEWER §2.23: the "log" extension follows Settings → Logging →
  // "Open any *.log file in the plugin log viewer". "taken" = another
  // plugin holds it; "restart" = turning it off needs a restart here.
  private logExtensionRegistered = false;

  setLogFileExtension(on: boolean): LogExtensionResult {
    const registry = (this.app as unknown as {
      viewRegistry?: { unregisterExtensions?: (exts: string[]) => void };
    }).viewRegistry;
    const r = switchLogExtension(on, this.logExtensionRegistered, {
      register: () => this.registerExtensions(["log"], LOG_FILE_VIEW_TYPE),
      unregister: registry?.unregisterExtensions
        ? () => registry.unregisterExtensions!(["log"])
        : undefined,
    });
    this.logExtensionRegistered = r.registered;
    return r.result;
  }

  private logViewerDeps(): LogViewerDeps {
    return {
      adapter: this.app.vault.adapter,
      logPath: this.logger.logPath,
      logger: () => this.logger,
    };
  }

  async activateDiffEditView(): Promise<WorkspaceLeaf> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(DIFF2_PANEL_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: DIFF2_PANEL_VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
    return leaf;
  }

  // 7a.2 — dependencies for the diff2-history list view. client + queue live inside
  // sync2Manager (constructed in onload); reached via the same cast pattern
  // resetPluginState uses. The thunks return null when sync2 isn't configured yet,
  // so a restored history leaf renders "not configured" rather than throwing.
  private historyViewDeps(): DiffHistoryViewDeps {
    // Live-read sync2Manager INSIDE each thunk (not captured once) — the CLAUDE.md
    // deps-thunk idiom: opening the view while unconfigured then configuring must
    // start working without reopening, and survives a reset/reconfigure that
    // reconstructs sync2Manager.
    return {
      queue: () => this.batchHistorySource ?? null,
      client: () => this.githubClient ?? null,
      branch: () => (this.engineSettings ?? this.settings).githubBranch,
      localDeviceLabel: () => this.settings.deviceLabel ?? "Obsidian",
      logger: this.logger,
      // §35 — history is a GitHub interaction: gate it on the marker + latch on 401.
      isTokenExpired: () => this.tokenExpiredFlag?.isExpiredCached() ?? false,
      noteAuthError: (err) => this.tokenExpiredFlag?.note(err),
      openHistoryVersion: (path, version, toRight) =>
        this.openHistoryVersion(path, version, toRight),
      isVersionDeleted: (path, id) => this.deletedHistoryVersions.has(`${path}\0${id}`),
      onClosed: (leaf) => void this.releaseClosedHistoryTabs({ startup: false, except: leaf }),
      // TODO 63 step 5 — the tab's whole list lives in its History-cache json.
      savedList: () => this.historyCache ?? null,
    };
  }

  // TODO 63 — the files of the open History tabs, from each leaf's SERIALIZED
  // state (a background leaf is a deferred stub with no view — the same rule
  // as sweepHistoryDeletedOrphans). `except`: the tab closing right now,
  // which may still be listed while it closes.
  private openHistoryTabPaths(except?: WorkspaceLeaf): string[] {
    const out: string[] = [];
    for (const l of this.app.workspace.getLeavesOfType(DIFF2_HISTORY_VIEW_TYPE)) {
      if (l === except) continue;
      const p = (l.getViewState()?.state as { path?: unknown } | undefined)?.path;
      if (typeof p === "string") out.push(p);
    }
    return out;
  }

  // TODO 63/64 — release the History cache of files with no History tab,
  // then the standalone sweep (which a running drain cancels — the drain
  // sweeps by itself). On a tab close the sweep runs only when a json went;
  // at startup always: it also clears what a crash left in sync_store.
  // Never during a disable (see `unloading`). Never throws.
  private async releaseClosedHistoryTabs(opts: {
    startup: boolean;
    except?: WorkspaceLeaf;
  }): Promise<void> {
    if (this.unloading) return;
    try {
      const removed = this.historyCache
        ? await this.historyCache.reconcile(this.openHistoryTabPaths(opts.except), {
            startup: opts.startup,
          })
        : 0;
      if (removed > 0) this.logger.info("History cache: released closed tabs", { removed });
      if (opts.startup || removed > 0) await this.sync2Manager?.sweepStore();
    } catch (err) {
      this.logger.warn("History cache: release failed", { err: `${err}` });
    }
  }

  // 7a.2 — open (or reveal) the per-file diff2-history tab for `path`. Command-level
  // 7a.4 — shared by the command + the status-bar item (both act on the ACTIVE file).
  // The file-menu entry acts on its clicked TFile directly, so it calls openHistoryView.
  openHistoryOfActiveFile(): void {
    const path = this.activeFilePath();
    if (!path) {
      new Notice("No active file to show history for.");
      return;
    }
    void this.openHistoryView(path);
  }

  // dup-guard: one tab per file — if one is already open for this path, reveal it
  // instead of spawning a second (the in-view collapse handles the drag/split case).
  async openHistoryView(path: string): Promise<void> {
    const { workspace } = this.app;
    const leaves = workspace.getLeavesOfType(DIFF2_HISTORY_VIEW_TYPE);
    const paths = leaves.map((l) =>
      l.view instanceof DiffHistoryView ? l.view.currentPath() : null,
    );
    const which = findExistingHistoryLeaf(paths, path);
    if (which >= 0) {
      this.revealAndFocusHistory(leaves[which]);
      return;
    }
    const leaf = workspace.getLeaf("tab");
    await leaf.setViewState({
      type: DIFF2_HISTORY_VIEW_TYPE,
      active: true,
      state: { path },
    });
    this.revealAndFocusHistory(leaf);
  }

  // Reveal a diff2-history leaf AND deterministically hand keyboard focus to its list. This is
  // the reliable path for the editor `[←]` back-nav: relying on active-leaf-change alone left
  // the list unfocused (no keyboard, low-contrast cursor) when the editor closed in a DIFFERENT
  // split. setActiveLeaf(focus) makes the leaf active; the rAF focuses the list once the reveal
  // layout has settled (a fresh view's list is rendered by then).
  private revealAndFocusHistory(leaf: WorkspaceLeaf): void {
    // Match the panel back-nav EXACTLY (which works cleanly across splits): revealLeaf +
    // an rAF focus of the list. An earlier setActiveLeaf(focus:true) here — which the panel
    // path does NOT do — was the one structural difference and interfered across splits.
    this.app.workspace.revealLeaf(leaf);
    requestAnimationFrame(() => {
      // Return the cursor to the LAUNCH position (the version [←] came from), scroll it into
      // view, and focus the list — not merely focus wherever the list was last navigated.
      if (leaf.view instanceof DiffHistoryView) leaf.view.restoreLaunchedSelection();
    });
  }

  // 7a.3 — open a historical version in a diff2-editor tab (origin=history), behind
  // the SAME write-set open-guard as conflicts (openEditorForPair). Two versions of one
  // file share the write-set [currentFile] → different autosaveId → "busy" dialog (you
  // can't merge two versions into one file at once); the SAME version reopened → focus.
  async openHistoryVersion(
    path: string,
    version: HistoryVersion,
    toRight = false,
  ): Promise<void> {
    const entry: ConflictEntry = {
      basePath: path,
      siblingPath: path, // history: base===sibling===currentFile
      deviceLabel: version.deviceLabel,
      isoTimestamp: historyIsoTimestamp(version.date),
      kind: "synthetic",
      historyVersionSha: version.id,
    };
    const autosaveId = autosaveIdForEntry(entry);
    if (this.openingPairs.has(autosaveId)) return;
    this.openingPairs.add(autosaveId);
    try {
      const { workspace } = this.app;
      const leaves = workspace.getLeavesOfType(DIFF2_EDITOR_VIEW_TYPE);
      const open = alignOpenDescs(
        leaves.map((l) => (l.view instanceof DiffEditorView ? l.view.openDesc() : null)),
      );
      const req = openDescFor("history", path, path, autosaveId);
      const result = openGuard(open, req);
      const state: EditorTabState = {
        origin: "history",
        basePath: path,
        siblingPath: path,
        historyVersion: version,
        openMode: "user", // user-initiated → resume modal; restart-restore is silent
      };
      // TODO §21 — history uses ONE per-file autosaveId, so opening ANY version of F while F's
      // history editor is open is a "focus" (same key). Compare the actual VERSION to decide:
      //   • same version → just reveal (even if dirty — same pair, nothing to reload);
      //   • different version, CLEAN → reload the (shared-dir) editor with this version;
      //   • different version, DIRTY → the "already modified" warning.
      if (result.action === "focus") {
        const busyLeaf = leaves[result.which];
        const openVer =
          busyLeaf.view instanceof DiffEditorView
            ? busyLeaf.view.historyVersionSha()
            : undefined;
        if (openVer === version.id) {
          // SAME version. Ctrl (toRight) → move it right, preserving the session (clean or dirty);
          // plain → reveal.
          if (toRight && busyLeaf.view instanceof DiffEditorView) {
            void this.moveEditorPreservingSession(busyLeaf, state);
            return;
          }
          this.revealAndFocusEditor(busyLeaf);
          return;
        }
        const dirty =
          busyLeaf.view instanceof DiffEditorView
            ? await busyLeaf.view.hasUnsavedChanges()
            : true;
        if (overlapAction(dirty) === "reload") {
          // SAME per-file dir → pass sharedDir so reopenEditor clears it ORDERED before mount.
          void this.reopenEditor(busyLeaf, state, toRight, autosaveDir(autosaveId));
          return;
        }
        const choice = await new EditorBusyModal(this.app, path, true).prompt();
        if (choice === "switch") this.revealAndFocusEditor(busyLeaf);
        return;
      }
      // "dialog" — a DIFFERENT session (a conflict on F) holds F → DIFFERENT dir, no shared clear.
      if (result.action === "dialog") {
        const busyLeaf = leaves[result.which];
        const dirty =
          busyLeaf.view instanceof DiffEditorView
            ? await busyLeaf.view.hasUnsavedChanges()
            : true;
        if (overlapAction(dirty) === "reload") {
          void this.reopenEditor(busyLeaf, state, toRight);
          return;
        }
        const choice = await new EditorBusyModal(this.app, result.busyFile, true).prompt();
        if (choice === "switch") this.revealAndFocusEditor(busyLeaf);
        return;
      }
      const leaf = this.createEditorLeaf(toRight);
      await leaf.setViewState({
        type: DIFF2_EDITOR_VIEW_TYPE,
        state: state as unknown as Record<string, unknown>,
        active: true,
      });
      workspace.revealLeaf(leaf);
    } finally {
      this.openingPairs.delete(autosaveId);
    }
  }

  // 7a.3 — fetch a version's RAW bytes: a local (unpushed) version comes from the
  // push-queue snapshot (queue.readFile); a GitHub version from the Contents API at its
  // commit-sha (getContentsAtRef, base64-decoded). RAW (no EOL normalization — the model
  // normalizes; startSession keeps the snapshot byte-exact). Throws if sync isn't
  // configured or the fetch fails (the controller's fresh path surfaces it).
  private async fetchHistoryVersionBytes(
    path: string,
    version: HistoryVersion,
  ): Promise<{ bytes: ArrayBuffer; deleted: boolean }> {
    if (!this.githubClient || !this.batchHistorySource) {
      throw new Error("GitHub sync is not configured");
    }
    if (version.local) {
      return { bytes: await this.batchHistorySource.readFileBytes(version.id, path), deleted: false };
    }
    // TODO 63: a version already downloaded while this History tab is open
    // comes from sync_store with NO request; otherwise one request, and the
    // version is kept for the next open (HistoryCache.versionBytes).
    const client = this.githubClient;
    const got = await this.historyCache.versionBytes(path, version.id, async () => {
      const remote = await fetchRemoteVersionContent(client, path, version.id);
      if (remote.deleted) return null;
      // content is base64 (Contents API / Blobs-API fallback) → decode on the cpu-worker.
      return { bytes: await this.workerClient.decodeBase64(remote.content), sha: remote.sha };
    });
    if (got.deleted) {
      // The file is ABSENT in this version — open it as an EMPTY side, the way a
      // delete-vs-modify conflict shows a deleted file (owner, 2026-10-08).
      this.markHistoryVersionDeleted(path, version.id);
      return { bytes: new ArrayBuffer(0), deleted: true };
    }
    return { bytes: got.bytes, deleted: false };
  }

  // History rows whose commit DELETED the file, found by opening them (a 404) —
  // in memory until restart; the row then says so (owner, 2026-10-08).
  private readonly deletedHistoryVersions = new Set<string>();

  private markHistoryVersionDeleted(path: string, id: string): void {
    if (this.deletedHistoryVersions.has(`${path}\0${id}`)) return;
    this.logger.warn("History: the file is absent in this version (deleted) — opened as empty", {
      path,
      version: id.slice(0, 7),
    });
    this.deletedHistoryVersions.add(`${path}\0${id}`);
    for (const leaf of this.app.workspace.getLeavesOfType(DIFF2_HISTORY_VIEW_TYPE)) {
      if (leaf.view instanceof DiffHistoryView) leaf.view.refreshDeletedMarks(path);
    }
  }

  // ── §4.5.3 (B3) cross-fast-reload layout restore ─────────────────────────────

  // The marker is a file in the `.runtime/` SUBFOLDER of the plugin dir, NEVER a top-level
  // file. A top-level marker was fatal: BRAT watches the plugin folder's top level and
  // reacted to the file being created (onunload) + deleted (onload) each cycle → reload →
  // an INFINITE ~2s loop (device-confirmed: disabling BRAT stopped it). Runtime state in a
  // SUBFOLDER doesn't trigger it — which is exactly why ALL runtime state now lives under
  // `.runtime/` (device-verified 2026-07-03).
  private static readonly LAYOUT_RESTORE_SUBDIR = ".runtime";
  private static readonly LAYOUT_RESTORE_FILE = "diff2-layout-restore.json";

  private diff2RuntimePaths(): { dir: string; file: string } {
    const base = `${this.app.vault.configDir}/plugins/${manifest.id}/${GitHubSyncPlugin.LAYOUT_RESTORE_SUBDIR}`;
    return {
      dir: normalizePath(base),
      file: normalizePath(`${base}/${GitHubSyncPlugin.LAYOUT_RESTORE_FILE}`),
    };
  }

  private hasOpenDiff2Leaf(): boolean {
    const ws = this.app.workspace;
    return [DIFF2_PANEL_VIEW_TYPE, DIFF2_EDITOR_VIEW_TYPE, DIFF2_HISTORY_VIEW_TYPE].some(
      (t) => ws.getLeavesOfType(t).length > 0,
    );
  }

  // Debounced snapshot of the FULL workspace layout, taken only when the layout has been
  // STABLE for a moment — so the rapid layout-changes during a disable teardown (our
  // leaves closing one by one) never overwrite the good pre-teardown snapshot. Captured
  // only while at least one diff2 leaf is open (nothing to restore otherwise).
  private scheduleLayoutCapture(): void {
    if (this.layoutCaptureTimer !== null) window.clearTimeout(this.layoutCaptureTimer);
    this.layoutCaptureTimer = window.setTimeout(() => {
      this.layoutCaptureTimer = null;
      try {
        this.lastStableLayout = this.hasOpenDiff2Leaf()
          ? this.app.workspace.getLayout()
          : null; // no diff2 window open → nothing to restore
      } catch {
        /* best-effort */
      }
    }, 500);
  }

  // onunload: persist the last stable snapshot (with our leaves) + a timestamp to a file
  // in the `.runtime/` SUBFOLDER (see the class-field note re: BRAT + top-level files).
  private async saveDiff2Layout(): Promise<void> {
    if (this.lastStableLayout === null) return;
    try {
      const { dir, file } = this.diff2RuntimePaths();
      if (!(await this.app.vault.adapter.exists(dir))) {
        await this.app.vault.adapter.mkdir(dir);
      }
      await this.app.vault.adapter.write(
        file,
        JSON.stringify({ savedAt: Date.now(), layout: this.lastStableLayout }),
      );
    } catch (err) {
      this.logger?.warn("saveDiff2Layout failed", { err: `${err}` });
    }
  }

  // onload: if a FRESH marker exists (a fast reload — self-update / BRAT / disable+enable),
  // replay the saved layout so our windows return exactly where they were. The marker is
  // ALWAYS consumed (fresh → restore, stale → clean start). No-op when absent.
  private async restoreDiff2Layout(): Promise<void> {
    const { file } = this.diff2RuntimePaths();
    try {
      if (!(await this.app.vault.adapter.exists(file))) return;
      const raw = await this.app.vault.adapter.read(file);
      await this.app.vault.adapter.remove(file); // one-shot: consume regardless
      const { savedAt, layout } = JSON.parse(raw) as { savedAt: number; layout: unknown };
      if (!isLayoutRestoreFresh(savedAt, Date.now(), GitHubSyncPlugin.LAYOUT_RESTORE_TTL_MS)) {
        this.logger?.info("diff2 layout marker stale → clean start");
        return;
      }
      await (this.app.workspace as unknown as {
        changeLayout: (l: unknown) => Promise<void>;
      }).changeLayout(layoutForRestore(layout)); // windows only — never the ribbon order
      this.logger?.info("diff2 layout restored (fast reload)");
    } catch (err) {
      this.logger?.warn("restoreDiff2Layout failed", { err: `${err}` });
    }
  }

  // §4.5.3 (B1) — the accumulation GUARANTEE. At layout-ready (AFTER the layout restore +
  // Obsidian's native restore, so every open editor's leaf is present), wipe every
  // history-/deleted- autosave dir with NO open editor tab. Conflict dirs (tracked-/
  // synthetic-) are never touched (prefix — handled by the §4.2 sweep instead). This is
  // what makes ephemeral History/Deleted sessions unable to pile up on disk.
  //
  // The "live" set is derived from each leaf's SERIALIZED STATE, NOT `l.view instanceof
  // DiffEditorView`: under Obsidian 1.7.7+ a BACKGROUND leaf is a DEFERRED stub (no view
  // yet → instanceof would be false), so an instanceof-gated collect would miss it and
  // wrongly wipe its still-open dir. getViewState().state is present even for a deferred
  // leaf → its dir stays claimed. (Benign today — History mounts force-fresh — but load-
  // bearing once History resume/draft-survival lands.)
  private async sweepHistoryDeletedOrphans(): Promise<void> {
    try {
      const a = this.app.vault.adapter;
      if (!(await a.exists(AUTOSAVE_ROOT))) return;
      const { folders } = await a.list(AUTOSAVE_ROOT);
      const dirIds = folders.map((f) => f.slice(f.lastIndexOf("/") + 1));
      const liveIds = new Set<string>();
      for (const l of this.app.workspace.getLeavesOfType(DIFF2_EDITOR_VIEW_TYPE)) {
        const state = l.getViewState()?.state as unknown as EditorTabState | undefined;
        const id = state ? ephemeralAutosaveIdFromState(state) : null;
        if (id) liveIds.add(id);
      }
      const orphans = historyDeletedOrphans(dirIds, liveIds);
      for (const id of orphans) {
        await a.rmdir(autosaveDir(id), true).catch(() => {});
      }
      if (orphans.length > 0) {
        this.logger?.info("diff2 history/deleted orphan sweep", { wiped: orphans.length });
      }
    } catch (err) {
      this.logger?.warn("sweepHistoryDeletedOrphans failed", { err: `${err}` });
    }
  }

  // The editor's [←] removed a conflict copy (owner, 2026-10-18): every open
  // Diff Panel drops its row now, before the editor tab closes and the panel
  // comes back on screen.
  private forgetRemovedCopy(siblingPath: string): void {
    for (const leaf of this.app?.workspace?.getLeavesOfType(DIFF2_PANEL_VIEW_TYPE) ?? []) {
      if (leaf.view instanceof DiffPanelView) leaf.view.forgetCopy(siblingPath);
    }
  }

  // S5 — the editor's `[←]` committed: navigate back to the singleton panel and scroll
  // to the resolved base group (R-D). `baseHasConflicts` is read AFTER the commit, so a
  // base whose last sibling was just resolved → no scroll (planBackNav returns null).
  private async onEditorCommitted(
    origin: DiffEditorOrigin,
    anchorPath: string,
  ): Promise<void> {
    const baseHasConflicts = (
      await findAllConflicts(this.app.vault, this.conflictStoreV2)
    ).byBasePath.has(anchorPath);
    const nav = planBackNav(origin, anchorPath, baseHasConflicts);
    // 7a.3 — a history `[←]` returns to the per-file diff2-history list (reveal existing
    // via the per-file dup-guard, or open a fresh one — the origin tab may be closed).
    if (nav.kind === "history") {
      await this.openHistoryView(nav.anchorPath);
      return;
    }
    const leaf = await this.activateDiffEditView();
    if (leaf.view instanceof DiffPanelView) {
      await leaf.view.applyBackNav(nav);
      // Return the cursor to the LAUNCH position + focus the list (same reason as history —
      // active-leaf-change alone is unreliable across splits).
      const panel = leaf.view;
      requestAnimationFrame(() => panel.restoreLaunchedConflict());
    }
  }

  // The dependency object both diff2 hosts take. Live-reads settings via thunks so
  // a deviceLabel / Touch-mode / diff-mode change is picked up on the next view
  // open (same pattern Sync2Manager uses for commit messages).
  private diffViewDeps(): DiffEditViewDeps {
    return {
      // History deleting a file (a deletion version taken whole): its current
      // bytes go to the Deleted bin first (owner, 2026-10-08). Best-effort.
      captureForDelete: async (path) => {
        try {
          await this.deletedStore?.captureForDelete(path);
        } catch (err) {
          this.logger.warn("History delete: could not keep a copy in the Deleted bin", { path, err: `${err}` });
        }
      },
      afterHistoryWrite: async (path) => {
        try {
          const restored = await enforceIfRootGitignore(normalizePath(path), async () => {
            await this.invariants?.enforce();
          });
          if (restored) this.logger.warn("History save over the root .gitignore — managed blocks restored");
        } catch (err) {
          // The save itself succeeded — do not report it as failed; the next
          // Sync restores the blocks anyway.
          this.logger.error("Could not restore the .gitignore blocks after a History save", `${err}`);
        }
      },
      vault: this.app.vault,
      conflictStore: this.conflictStoreV2,
      conflictAnalyzer: this.conflictAnalyzer,
      reconcileConflicts: () => this.reconcileConflictsV2(),
      isCopyResolved: (basePath: string, copyPath: string) => this.isCopyResolved(basePath, copyPath),
      computeSha: (bytes: ArrayBuffer) => this.workerClient.computeGitBlobSHA(bytes),
      showDiffPanel: () => void this.activateDiffEditView(),
      // DOT-FILES §4.3 — bound here because this is where configDir and
      // the per-device toggle live; the panel stays ignorant of both.
      scanDotSpaceConflicts: async (clean: boolean) =>
        clean
          ? toEntries(this.conflictStoreV2, await this.cleanSyntheticCopies())
          : syntheticFromDotSpace(this.app.vault, this.conflictStoreV2, this.dotSpaceScope()),
      // §5.0.e one-side-silent exit logs here instead of a Notice.
      logger: this.logger,
      localDeviceLabel: () => this.settings.deviceLabel ?? "Obsidian",
      // The three per-situation settings (owner, 2026-10-31), read at each view open for
      // the situation the editor was opened in (diff-editor-defaults.ts).
      touchOnly: (situation) => !editingFor(this.settings, situation, Platform.isMobile),
      diffWordLevel: (situation) => highlightFor(this.settings, situation) === "words",
      // DIFF-EDITOR-V2.md §2.1.1 — the editor's line comparison, off the main thread.
      diffLines: (base, sibling, signal) => this.workerClient.diffLines(base, sibling, signal),
      // §2.2.15 Auto-focus, per situation (toggleable per-document in the toolbar).
      autoFocus: (situation) => autoFocusFor(this.settings, situation),
      // S4 — the panel's conflicts-list routes a row-click here instead of its own
      // (now-bypassed, S6-deleted) detail-mode.
      openEditor: (entry, toRight) => void this.openEditorForPair(entry, toRight),
      // S5 — the editor's `[←]` routes here to navigate back to the panel.
      onEditorCommitted: (origin, anchorPath) => void this.onEditorCommitted(origin, anchorPath),
      onCopyRemoved: (siblingPath) => this.forgetRemovedCopy(siblingPath),
      // 7a.3 — lazy version-bytes fetch for a history editor's fresh mount.
      fetchHistoryVersionBytes: (path, version) =>
        this.fetchHistoryVersionBytes(path, version),
    };
  }

  // Pairs whose `openEditorForPair` is mid-flight. `getLeavesOfType` can't see an
  // in-flight leaf until its awaited `setViewState` resolves, so a fast double-click
  // on a row would otherwise pass the guard twice → two editors on one autosave dir
  // (the §3 write-race). Keyed on the SAME autosaveId the guard uses so the two
  // layers agree.
  private readonly openingPairs = new Set<string>();

  // Open a `diff2-editor-view` tab for one conflict pair, behind the write-set
  // open-guard (SPLIT-PANEL-EDITOR-FEASIBILITY.md §3 R-B):
  //   - same pair already open → focus it (no new tab, no dialog);
  //   - a DIFFERENT pair sharing a file → EditorBusyModal [Switch]/[Cancel];
  //   - otherwise → a fresh tab.
  // The descriptor array MUST stay index-aligned with `getLeavesOfType` so the
  // guard's `which` resolves to the right leaf — `alignOpenDescs` enforces that
  // (never `.filter`). Both the request and every open descriptor route through
  // `openDescFor` so the overlap compare only ever sees normalized write-sets.
  // Create the leaf a diff-editor opens into. Normally a new tab in the active group. With
  // toRight (Ctrl/⌘ + click / Enter on a list row): open to the RIGHT of the panel/history
  // window — a new tab in the CLOSEST right-neighbour window, or a fresh right split when there
  // is none. All of it is best-effort over semi-private geometry/API: mobile (no splits) and any
  // failure fall back to the plain tab, so the open never breaks.
  private createEditorLeaf(toRight: boolean): WorkspaceLeaf {
    const { workspace } = this.app;
    if (!toRight || Platform.isMobile) return workspace.getLeaf("tab");
    try {
      // The origin is the leaf the keyboard is in — not Obsidian's active
      // leaf, which after a tear-off is often still a tab in the main window
      // (owner, 2026-10-25: a torn-off History opened the editor THERE).
      const all = allLeaves<WorkspaceLeaf>(workspace);
      const focusEl = activeDocument.activeElement;
      const origin = openOriginLeaf(
        all,
        (l) => focusEl !== null && (l.view?.containerEl?.contains(focusEl) ?? false),
        workspace.activeLeaf,
      );
      const originEl = origin?.view?.containerEl;
      if (origin && originEl) {
        const originRect = originEl.getBoundingClientRect() as Rect;
        const cands: WorkspaceLeaf[] = [];
        const rects: Rect[] = [];
        // In the origin's OWN window (a pop-out has its own root); a sidebar
        // has a root of its own too, so it never swallows the editor.
        for (const l of sameWindowLeaves(origin, all)) {
          const el = l.view?.containerEl;
          if (!el) continue;
          const rc = el.getBoundingClientRect();
          if (rc.width === 0 || rc.height === 0) continue; // inactive/hidden tab
          cands.push(l);
          rects.push(rc as Rect);
        }
        const idx = findRightNeighborIndex(originRect, rects);
        if (idx >= 0) {
          // Rule 2/3 — new tab in the closest right-neighbour window's group.
          const parent = cands[idx].parent;
          const make = (workspace as unknown as {
            createLeafInParent?: (p: unknown, i: number) => WorkspaceLeaf | undefined;
          }).createLeafInParent;
          const leaf = make ? make.call(workspace, parent, -1) : undefined;
          if (leaf) return leaf;
        }
        // Rule 1 — no right neighbour (or createLeafInParent unavailable) → split the ORIGIN
        // right (getLeaf("split") would split the ACTIVE leaf — maybe in another window).
        // "vertical" = side-by-side in Obsidian.
        return workspace.createLeafBySplit(origin, "vertical");
      }
    } catch (e) {
      this.logger?.info?.("diff2 open-to-right failed → plain tab", { err: String(e) });
    }
    return workspace.getLeaf("tab");
  }

  // TODO §21 — reload the busy editor tab with a new pair (caller already checked it's CLEAN).
  // PLACEMENT by modifier:
  //   • plain → in the OLD tab's group (where the user created/dragged it);
  //   • toRight (Ctrl) → to the RIGHT of the panel/history (createEditorLeaf, same as a fresh open).
  // DIR SAFETY (the load-bearing part):
  //   • CONFLICTS — old + new have DIFFERENT per-pair dirs, so the old's normal abandon-wipe (on
  //     detach) can't touch the new. sharedDir omitted; order-independent.
  //   • HISTORY — one PER-FILE dir hosts every version, so old + new share it. We MUST NOT let the
  //     old's async abandon-wipe race the new startSession: disposeForReload() (no wipe) → detach →
  //     AWAIT an explicit rmdir(sharedDir) → THEN mount. Ordered → no wipe-vs-write corruption.
  private async reopenEditor(
    oldLeaf: WorkspaceLeaf,
    state: EditorTabState,
    toRight: boolean,
    sharedDir?: string,
  ): Promise<void> {
    const { workspace } = this.app;
    const mount = (leaf: WorkspaceLeaf) =>
      void leaf.setViewState({
        type: DIFF2_EDITOR_VIEW_TYPE,
        state: state as unknown as Record<string, unknown>,
        active: true,
      });
    // Destination leaf, created BEFORE detaching the old so a single-tab group's split survives.
    let newLeaf: WorkspaceLeaf;
    if (toRight) {
      newLeaf = this.createEditorLeaf(true);
    } else {
      let placed: WorkspaceLeaf | undefined;
      try {
        const make = (workspace as unknown as {
          createLeafInParent?: (p: unknown, i: number) => WorkspaceLeaf | undefined;
        }).createLeafInParent;
        placed = make ? make.call(workspace, oldLeaf.parent, -1) : undefined;
      } catch (e) {
        this.logger?.info?.("diff2: could not open the editor next to the previous tab; opening a new tab", { err: String(e) });
      }
      newLeaf = placed ?? workspace.getLeaf("tab");
    }
    if (sharedDir) {
      // HISTORY same-file: no async wipe on the shared dir; clear it (awaited) before the mount.
      (oldLeaf.view instanceof DiffEditorView
        ? oldLeaf.view
        : null
      )?.disposeForReload();
      oldLeaf.detach();
      await this.app.vault.adapter.rmdir(sharedDir, true).catch(() => {});
    } else {
      oldLeaf.detach();
    }
    mount(newLeaf);
    workspace.revealLeaf(newLeaf);
  }

  // TODO §21 resume-move — MOVE an already-open editor (SAME pair) to the right, keeping its
  // session whether CLEAN or DIRTY. Obsidian has no programmatic leaf-move, so: flush pending
  // edits to the autosave dir → dispose WITHOUT the wipe (keep the dir) → detach → mount the SAME
  // pair to the right as a SILENT RESUME (openMode stripped). The proven 1B/crash resume path
  // restores the edits at the new location → nothing is lost even with unsaved changes.
  private async moveEditorPreservingSession(
    oldLeaf: WorkspaceLeaf,
    state: EditorTabState,
  ): Promise<void> {
    const { workspace } = this.app;
    const ov = oldLeaf.view instanceof DiffEditorView ? oldLeaf.view : null;
    await ov?.flushEdits();
    const newLeaf = this.createEditorLeaf(true);
    ov?.disposeForReload(); // no wipe — the dir keeps the edits for the resume
    oldLeaf.detach();
    const resumeState = { ...state, openMode: undefined }; // no openMode → silent resume
    await newLeaf.setViewState({
      type: DIFF2_EDITOR_VIEW_TYPE,
      state: resumeState as unknown as Record<string, unknown>,
      active: true,
    });
    workspace.revealLeaf(newLeaf);
  }

  async openEditorForPair(entry: ConflictEntry, toRight = false): Promise<void> {
    const autosaveId = autosaveIdForEntry(entry);
    // Synchronous re-entrancy guard closing the check-then-act window across the
    // `setViewState` await (double-click → two tabs → write-race).
    if (this.openingPairs.has(autosaveId)) return;
    this.openingPairs.add(autosaveId);
    try {
      const { workspace } = this.app;
      const leaves = workspace.getLeavesOfType(DIFF2_EDITOR_VIEW_TYPE);
      const open = alignOpenDescs(
        leaves.map((l) => (l.view instanceof DiffEditorView ? l.view.openDesc() : null)),
      );
      const req = openDescFor("conflict", entry.basePath, entry.siblingPath, autosaveId);
      const result = openGuard(open, req);

      const state: EditorTabState = {
        origin: "conflict",
        basePath: entry.basePath,
        siblingPath: entry.siblingPath,
        // 1B (R-C2) — a USER-initiated open gets the resume modal; getState strips this so
        // a later restart-restore of the same leaf is silent.
        openMode: "user",
      };

      if (result.action === "focus") {
        // SAME conflict already open. Plain → reveal. Ctrl (toRight) → MOVE it right, preserving
        // the session (CLEAN or DIRTY) via the flush + silent-resume path.
        const busyLeaf = leaves[result.which];
        if (toRight && busyLeaf.view instanceof DiffEditorView) {
          void this.moveEditorPreservingSession(busyLeaf, state);
          return;
        }
        this.revealAndFocusEditor(busyLeaf);
        return;
      }
      if (result.action === "dialog") {
        // TODO §21 — the busy editor shares a write-set file with this request (e.g. two
        // conflicts of the same base). If it's CLEAN → reload it in place with the new pair
        // (fast browsing). If it has unsaved edits → the "already modified" warning.
        const busyLeaf = leaves[result.which];
        const dirty =
          busyLeaf.view instanceof DiffEditorView
            ? await busyLeaf.view.hasUnsavedChanges()
            : true;
        if (overlapAction(dirty) === "reload") {
          void this.reopenEditor(busyLeaf, state, toRight);
          return;
        }
        const choice = await new EditorBusyModal(this.app, result.busyFile, true).prompt();
        // Between building `open[]` and the click the target leaf could be closed;
        // revealLeaf on a detached leaf is a benign Obsidian no-op.
        if (choice === "switch") this.revealAndFocusEditor(busyLeaf);
        return;
      }

      // result.action === "open"
      const leaf = this.createEditorLeaf(toRight);
      await leaf.setViewState({
        type: DIFF2_EDITOR_VIEW_TYPE,
        state: state as unknown as Record<string, unknown>,
        active: true,
      });
      workspace.revealLeaf(leaf);
    } finally {
      this.openingPairs.delete(autosaveId);
    }
  }

  // Reveal an already-open editor leaf AND put the caret back in its text. revealLeaf
  // alone activates the tab but leaves the editor un-focused (the user would have to
  // click the text) — focusEditor defers the CM6 focus past Obsidian's own reveal
  // focus handling.
  private revealAndFocusEditor(leaf: WorkspaceLeaf): void {
    this.app.workspace.revealLeaf(leaf);
    if (leaf.view instanceof DiffEditorView) leaf.view.focusEditor();
  }

  // ── helpers ─────────────────────────────────────────────────────────

  private activeFilePath(): string | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    return view?.file?.path ?? null;
  }
}
