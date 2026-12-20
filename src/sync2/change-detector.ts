// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import { Vault } from "obsidian";
import { isHeldPath } from "./held-plugins";
import GI, { isWhitelistedGitignoreDir } from "../gi";
import {
  OptInSet,
  readRootGitignore,
  underWalkTarget,
  walkDotDir,
} from "./dot-space";
import { calculateGitBlobSHA } from "../utils";
import { CancelledError } from "../errors";
import HotMetadataStore from "./hot-metadata";
import FileBaselinesStore, {
  FileBaseline,
  bucketIdForPath,
} from "./file-baselines";
import { FileChange } from "./types";
import { canonicalizeForPath, shouldCanonicalize } from "./text-normalize";
import { PIN_OWNER_COMMIT } from "./sync-store";
import { DELETED_SHA_HASH } from "./discovery";
import { needsSanitization } from "./cross-platform";
import WorkerClient from "../worker/worker-client";
import { createLinkCheck, desktopLister, type LinkCheck } from "./link-check";

// isSyncable for sync2: hardcoded deny list + per-device configDir
// gate + gi.ignoredAsync. The configDir gate (`syncConfigDir`) is
// per-device by design — see settings.ts where it lives. When OFF,
// every path under `<configDir>/` is gated — symmetrically, so neither
// push nor pull touches configDir. Invariant gitignore content stays
// canonical on each device via GitignoreInvariants.enforce(), which
// rewrites the two managed files locally on plugin load; nothing
// about that mechanism depends on cross-device propagation.
// What of OUR plugin's own folder may ever sync (owner, 2026-10-05):
// the plugin itself and the managed .gitignore that describes it for
// foreign git clients. Never data.json (token, settings), never
// .runtime/ (queue, conflicts), never anything else.
const OWN_PLUGIN_SYNCED_FILES = new Set([
  "main.js",
  "manifest.json",
  "styles.css",
  ".gitignore",
]);

// `<configDir>/plugins/<id>/data.json` — a plugin's settings file.
function isPluginDataJson(path: string, configDir: string): boolean {
  const prefix = `${configDir}/plugins/`;
  if (!path.startsWith(prefix) || !path.endsWith("/data.json")) return false;
  const id = path.slice(prefix.length, path.length - "/data.json".length);
  return id.length > 0 && !id.includes("/");
}

export async function isSyncable(
  path: string,
  configDir: string,
  selfPluginId: string,
  syncConfigDir: boolean,
  gi: GI,
  asyncReader: (
    abs: string,
  ) => Promise<{ content: string; mtime: number } | null>,
  // The opt-in set for THIS scan (DOT-FILES §3.2 step 5 / §5). `null`
  // means nobody computed it, which is a lifecycle bug, not a state —
  // see the throw below.
  optIn: OptInSet | null,
  // "Push plugins data.json". Defaults to the SAFE answer: off.
  pushPluginsDataJson = false,
): Promise<boolean> {
  // ── THE UNCONDITIONAL RULES (owner, 2026-10-05) ──────────────────
  // They hold whether or not any .gitignore exists: the managed
  // .gitignore blocks are written for FOREIGN git clients, and a remote
  // clean-up that deletes every .gitignore must not widen what this
  // device sends or accepts. The .gitignore rules at the end may only
  // NARROW what these allow. Both directions — a path refused here is
  // neither pushed nor pulled.
  //   1. "Sync .obsidian/" off → nothing under the config dir (below);
  //   2. "Push plugins data.json" off → no plugin's data.json;
  //   3. OUR folder → only OWN_PLUGIN_SYNCED_FILES (any subfolder too).
  if (path === `${configDir}/plugins/${selfPluginId}/data.json`) return false;
  // Per-device configDir gate — symmetric: OFF blocks the whole
  // <configDir>/ subtree on both push and pull.
  if (!syncConfigDir && path.startsWith(`${configDir}/`)) return false;
  // ALL of our plugin's per-device runtime state lives under a SINGLE `.runtime/`
  // subfolder (push-queue snapshots, conflict-store meta + theirs-backups, trash,
  // pending-deletions, autosave sessions, push-inflight / token-expired / layout
  // markers). None of it may ever be uploaded — vault.getFiles() surfaces it as user
  // content, and pushing per-device state feedback-loops onto other devices. The
  // strict-allowlist `<self>/.gitignore` (`* !main.js !manifest.json !styles.css
  // !.gitignore`) already blocks the whole plugin dir, but this ONE hardcoded prefix
  // guards the un-seeded window (tests, partial init) — and by gating the `.runtime/`
  // ROOT it covers every current AND future runtime artifact without a per-item list.
  if (path.startsWith(`${configDir}/plugins/${selfPluginId}/.runtime/`)) return false;
  // Rule 3. The managed `<self>/.gitignore` above says the same thing to
  // foreign git clients; this is what makes it hold without the file.
  const ownDir = `${configDir}/plugins/${selfPluginId}/`;
  if (path.startsWith(ownDir) && !OWN_PLUGIN_SYNCED_FILES.has(path.slice(ownDir.length))) {
    return false;
  }
  // Rule 2. Until 2026-10-05 this lived ONLY in the managed
  // .obsidian/plugins/.gitignore (re-written by enforce() before each
  // operation) — gone with that file, gone with the rule.
  if (!pushPluginsDataJson && isPluginDataJson(path, configDir)) return false;
  if (path === ".git" || path.startsWith(".git/")) return false;
  if (path.includes("/.git/")) return false;
  // Conflict sibling files (`<base>.conflict-from-<label>-<ts>.<ext>`,
  // with an optional `.deleted` suffix for modify-vs-delete) are
  // per-device markers — they sit visibly in the vault for the user
  // to reconcile, but pushing them to GitHub via main would
  // propagate one device's pending-conflict state to others. The
  // user's "ours" copy DOES land on the conflict branch, pushed there by
  // the drain (STEP1 / STEP2 in drain.ts).
  if (CONFLICT_SIBLING_PATTERN.test(path)) return false;
  // D6 (DOT-FILES §3.2 step 4): a `.gitignore` is syncable only where it
  // is HONOURED. `gi` consults exactly four places — root,
  // `<configDir>`, `<configDir>/plugins` and each plugin's own folder
  // (D5) — so a `.gitignore` anywhere else is a control file we do not
  // execute. Syncing one would ship a file that looks like it governs
  // something and does not, on every device that receives it.
  //
  // This is a BACKSTOP, not the mechanism: the anchored `!/.gitignore`
  // in the managed sections already hides nested ones through the
  // matcher itself (§10 probe 4-A). It earns its place in the window
  // where the root file is missing or hand-edited, since it does not
  // depend on any file's contents to be true.
  if (isUnhonouredGitignore(path, configDir)) return false;
  // D7 (DOT-FILES §3.2 step 5) — THE load-bearing one. A dot-path may
  // be permitted only if push-discovery can actually reach it.
  //
  // Without this, a rule that grants permission without addressing a
  // concrete path (an unanchored `!.myconfig/`, a glob) would leave the
  // path in the baselines, answering "syncable", while no scan ever
  // visits it. Pass 2 reads that as "deleted" and propagates the delete
  // to every device. Losing the anchor off `!/.myconfig/` — one
  // character — would wipe the directory everywhere. So "permitted" and
  // "discoverable" are ONE set.
  // GITKEEP §8: an ordinary-folder `.gitkeep` is admitted by its PATH,
  // with no scan — the folder journal asks outside any scan scope (the
  // `.gitkeep` phase runs even when findChanges found nothing). gi below
  // keeps the last word.
  if (isDotPath(path) && !isOrdinaryFolderGitkeep(path)) {
    if (optIn === null) {
      // FAIL LOUD (§5). Silently answering "false" here would be worse
      // than a crash: the whole dot-space would quietly leave scope,
      // Pass 2 would treat every dot-path as gone, and the cause would
      // be a missing call several layers away. A caller that reaches
      // isSyncable outside a scan is a bug in the caller.
      throw new Error(
        `isSyncable(${path}): the dot-space opt-in set was never computed ` +
          `for this operation — call ChangeDetector.beginScan() first`,
      );
    }
    // `<configDir>/` is answered by step 3 above, which is the real
    // authority for it; keeping the exemption explicit means step 5 does
    // not depend on how the set happened to be built.
    const underConfigDir =
      path === configDir || path.startsWith(`${configDir}/`);
    if (!underConfigDir) {
      const discoverable =
        optIn.dotFiles.has(path) ||
        underWalkTarget(path, optIn.walkTargets);
      if (!discoverable) return false;
    }
  }
  return !(await gi.ignoredAsync(path, asyncReader));
}

// Any segment starting with a dot makes it a dot-path (DOT-FILES §2).
export function isDotPath(path: string): boolean {
  return path.split("/").some((seg) => seg.startsWith("."));
}

// A `.gitkeep` in an ORDINARY folder (no dot segment, not the root) —
// the folder journal's, never this detector's (GITKEEP I9). D7 lets it
// through by its path: push takes these paths from the journal, not from
// a scan, so "permitted" and "discoverable" still coincide (GITKEEP §8).
// A `.gitkeep` in a dot-folder or at the root is NOT one of these: there
// it is an ordinary file the detector monitors (I8).
export function isOrdinaryFolderGitkeep(path: string): boolean {
  const slash = path.lastIndexOf("/");
  if (slash < 0 || path.slice(slash + 1) !== ".gitkeep") return false;
  return !isDotPath(path.slice(0, slash));
}

// True for a `.gitignore` outside the four places D5 reads.
//
// Derived from `isWhitelistedGitignoreDir`, not restated: that function
// answers about a DIRECTORY level and this one about a FILE path, which
// is the same rule one `dirname` apart. Two encodings of one rule drift,
// and the drift would be silent — a file we sync but never honour, or
// the reverse.
export function isUnhonouredGitignore(
  path: string,
  configDir: string,
): boolean {
  const slash = path.lastIndexOf("/");
  if (path.slice(slash + 1) !== ".gitignore") return false;
  const dir = slash < 0 ? "" : path.slice(0, slash);
  return !isWhitelistedGitignoreDir(dir, configDir);
}

// True for a "file vanished" adapter error — Capacitor surfaces ENOENT with
// message "File does not exist"; Node/desktop uses code "ENOENT". Path-agnostic
// (the error rarely names the path). Used to make a mid-walk read fail-soft.
function isMissingFileError(err: unknown): boolean {
  if ((err as { code?: unknown } | null)?.code === "ENOENT") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /does not exist|no such file|enoent/i.test(msg);
}

// Sibling files written by ConflictStore look like
//   `<base>.conflict-from-<safe-label>-<iso-no-colons>Z<ext>`
// (extension preserved when the original had one, missing otherwise).
//
// ⚠️ The label is NOT restricted to [A-Za-z0-9_-]. An earlier version of
// this comment claimed it was, and the pattern below was written to
// match that claim — but `buildSiblingFilePath` (conflict-siblings.ts)
// only swaps parentheses for brackets and passes everything else
// through, spaces included. The [A-Za-z0-9_-] sanitiser lives in
// conflict-branch.ts and applies to BRANCH names, not to filenames. So
// a device labelled "Home iMac" produced a sibling this belt could not
// see, and only the `*.conflict-from-*` gitignore rule kept it from
// being pushed — two layers, one of them broken. Fixed 2026-09-22.
//
// `[^/]+` is the right width: a label can hold anything the user typed
// except a path separator. It does not widen the false-positive surface
// either — what makes the shape unambiguous is the trailing
// `-<iso-timestamp>Z`, not the label's alphabet.
const CONFLICT_SIBLING_PATTERN =
  /\.conflict-from-[^/]+-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z(\.[^./]+)?$/;
// (The trailing-extension group stays optional — files without a
// dotted extension produce no .ext segment, see buildSiblingPath.)

// GitHub's ceiling for a file through the REST API; bigger files need Git
// LFS, which this plugin does not speak. A file over it is never committed —
// decided by its SIZE, before any read (owner, 2026-10-11: a 204 MB video on
// the phone broke every Sync, and a 204 MB re-read each pass cost 32 s).
//
// ⚠️ MEASURED, not the documented "100 MB" (2026-10-11, POST /git/blobs
// with random bytes, base64): 39.96 MiB → 201, exactly 40 MiB → 422 "Sorry,
// your input was too large to process" (a 95 MiB file from the phone got the
// same 422, six times over). 40 000 000 bytes keeps a margin below that.
export const MAX_SYNC_FILE_BYTES = 40_000_000;

export interface ChangeDetectorDeps {
  vault: Vault;
  // Hot pair: the held plugin updates (isHeldPath in checkSyncable).
  hotMeta: HotMetadataStore;
  // Per-file baselines (cold buckets). All group operations in this
  // file follow METAFILE §2.2.1 — bucket-grouped access.
  baselines: FileBaselinesStore;
  gi: GI;
  configDir: string;
  selfPluginId: string;
  vaultRoot: string;
  // Per-device gate for configDir paths. Read from settings when an
  // operation starts (beginScan) and kept in its scope to its end, so
  // toggling the UI checkbox takes effect on the very next operation.
  // The getter pattern (vs. a fixed boolean) keeps the manager from
  // re-instantiating the detector on every settings change.
  syncConfigDir: () => boolean;
  // "Push plugins data.json" — the owner's unconditional rule 2 (see
  // isSyncable), read like syncConfigDir. Absent → off (safe).
  pushPluginsDataJson?: () => boolean;
  // Optional: surfaces the dot-space warnings from readRootGitignore —
  // a `!`-rule that grants nothing is refused by design, and saying so
  // is the difference between a documented limit and a silent feature.
  logger?: { warn(message: string, data?: unknown): void };
  // Optional: when set, findChanges bridges the snapshot store with
  // the live push-queue. A file whose local bytes match what some
  // pending batch already holds is treated as "committed locally"
  // (= waiting for its batch to push) and skipped from re-emission.
  // Without this dep nothing counts as queued (unit tests that build no
  // queue); a new file is still read and hashed, as with one.
  queue?: PeekableQueue;
  // TODO §26 — resolves a path's tracked-conflict base reference: the
  // base's last value on the CONFLICT BRANCH (its "home" while in
  // conflict), or `undefined` when the path is NOT a tracked-conflict
  // base. When present (path is a conflict base), the file is "changed"
  // iff it differs from THIS (or the last queued commit) — NOT from main
  // (snapshot.remoteSha), which only tells us it's a tracked conflict. So
  // an unchanged base never re-commits, and an edited one commits once
  // (routed to the branch by the drain). Wired from
  // ConflictAnalyzer.conflictBaseShaFor (main.ts).
  // The conflicted base's "unchanged?" reference: its CONFLICT BRANCH
  // version, but ONLY while the conflict is still in force (owner,
  // 2026-10-11 — the conflict model, conflict-model.ts, held by
  // ConflictAnalyzer). undefined = compare with the baseline.
  conflictBaseSha?: (path: string) => string | null | undefined | Promise<string | null | undefined>;
  // Called when a walk target could not be fully enumerated. Optional
  // because it is diagnostics — the BELT that protects the data does
  // not depend on anyone listening (§3.3).
  logWalkIncomplete?: (target: string) => void;
  // COMMIT-PASS-PERF Крок 1: the git-blob SHA of a candidate's bytes,
  // with the bytes handed back. Production wires the worker orchestra
  // (`WorkerClient.hashGitBlob`), which MOVES the buffer to the worker
  // and back — the digest leaves the UI thread without a second copy of
  // the file. ⚠️ The argument may come back detached: only the RETURNED
  // bytes are usable afterwards. Optional: absent, the main-thread
  // `calculateGitBlobSHA` runs and the same buffer is returned (unit
  // tests). Both compute the byte-identical SHA.
  hashBlob?: (bytes: ArrayBuffer) => Promise<{ sha: string; bytes: ArrayBuffer }>;
  // COMMIT-PASS-PERF Крок 2 — the commit pass's sync_store. When set, a
  // change the detector PROVED (hash differs from its reference) has its
  // bytes stored right there, pinned against the sweep until the pass
  // releases them, and the FileChange carries their sha — BatchWriter
  // then neither re-reads nor re-hashes the file. Unchanged files are
  // never stored: the post-drain self-heal pass re-reads everything and
  // finds nothing, and storing that would write megabytes for the sweep
  // to reap. Absent → today's shape (sha-less changes).
  syncStore?: {
    retain(
      owner: string,
      sha: string,
      produce: () => Promise<ArrayBuffer | null>,
    ): Promise<boolean>;
  };
  // The canonicalize toggle (autoCanonicalizeTextFiles). MUST be the
  // same getter BatchWriter gets: the detector hashes the canonical form
  // the writer records, and a carried sha is trusted as-is. Absent →
  // off: raw bytes, as before.
  autoCanonicalize?: () => boolean;
  // A syncable file over MAX_SYNC_FILE_BYTES, left out of this pass —
  // the caller tells the user. Optional: absent = silently left out.
  onTooLarge?: (path: string, size: number) => void;
  // COMMIT-PASS-PERF 3a: per-candidate read and SHA-1 times, and the
  // dot-space enumeration — what step 3's forecast learns from
  // (commit-stats.ts). Optional: cosmetic, never part of a decision here.
  stats?: {
    record(action: "read" | "hash", bytes: number, ms: number): void;
    recordDot(entries: number, ms: number): void;
  };
}

// Where a commit scan's time goes (COMMIT-PASS-PERF, 2026-10-05). Logged
// by the manager after every commit pass, so a measurement on a real
// device says WHICH part is slow instead of one total; the same numbers
// are what step 3's forecast will learn from. All times in ms.
export interface ScanTiming {
  totalMs: number;
  // readRootGitignore — the opt-in set (beginScan).
  beginScanMs: number;
  // getFiles + dot-space files and walks + the bucket sort.
  enumerateMs: number;
  indexFiles: number;
  dotEntries: number;
  // Stage 1's classify loop (stat short-circuits, building the plan).
  pass1Ms: number;
  // Files actually read and hashed, and their bytes.
  candidates: number;
  candidateBytes: number;
  readMs: number;
  hashMs: number;
  // The share of hashing spent on files at or above the worker
  // threshold — the ones that cross to the worker and back.
  hashedLarge: number;
  hashLargeMs: number;
  // Proven changes put into sync_store while hashing (Крок 2).
  stored: number;
  storedBytes: number;
  storeMs: number;
  // Pass 2 over the baseline buckets (finds the deletions; part of
  // stage 1 since 3b).
  pass2Ms: number;
  // Stage 2 — reading, hashing and storing the planned candidates.
  checkMs: number;
}

const emptyTiming = (): ScanTiming => ({
  totalMs: 0,
  beginScanMs: 0,
  enumerateMs: 0,
  indexFiles: 0,
  dotEntries: 0,
  pass1Ms: 0,
  candidates: 0,
  candidateBytes: 0,
  readMs: 0,
  hashMs: 0,
  hashedLarge: 0,
  hashLargeMs: 0,
  stored: 0,
  storedBytes: 0,
  storeMs: 0,
  pass2Ms: 0,
  checkMs: 0,
});

const now = (): number => performance.now();

// Stage 1's verdict for one file that stage 2 must look at (§3.1).
type PlanItem =
  | {
      kind: "added-check";
      file: FileLike;
      addConflictRef: string | null | undefined;
    }
  | { kind: "modified-check"; file: FileLike; snap: FileBaseline };

// What stage 1 knows before a single file is read — the forecast and
// the "Checking N of M files" denominator (§3.1). Deletions count toward
// the commit too; they need no reads.
export interface ScanPlan {
  // Files stage 2 will read + hash, and their bytes (from the stat).
  checks: number;
  checkBytes: number;
  deletions: number;
}

export interface ScanHooks {
  // After stage 1, before any read.
  onPlan?(plan: ScanPlan): void;
  // After each stage-2 check, whatever its outcome (unchanged, stored,
  // vanished): `done` of `total` checks.
  onChecked?(done: number, total: number): void;
  // Asked before each file of both stages (owner, 2026-11-20, H15 option
  // b): true stops the scan with a CancelledError — before the grouped
  // stat-refresh write, so a stopped scan writes nothing.
  cancelled?(): boolean;
  // A forbidden name (cross-platform.ts) is made safe on the list this
  // scan records (owner, 2026-11-29, chapter 3): asked right after the
  // listing for every syncable file whose name needs it — Obsidian's
  // files and the synced dot-paths alike. true = renamed; the scan then
  // lists once more, so the new names are the ones recorded. The scan
  // itself still writes nothing: the caller renames.
  renameForbidden?(path: string): Promise<boolean>;
}

// One candidate's bytes in the form a commit records, and their sha.
// `needsWriteBack`: the live file is not canonical yet.
type HashedCandidate = {
  sha: string;
  bytes: ArrayBuffer;
  needsWriteBack: boolean;
};

// Minimal surface ChangeDetector consumes from PushQueue. Lets
// tests inject a stub without dragging the full queue (which would
// also drag its disk layout).
export interface PeekableQueue {
  // SHA of `path` as it sits in the LATEST queued batch containing it
  // (its "last commit"). Newest-first is load-bearing — see
  // PushQueue.peekLatestPathSha (TODO §40).
  peekLatestPathSha(path: string): Promise<string | null>;
  // Every path some queued batch holds. Pass 2 needs it for a file that
  // has no baseline (never on GitHub) but whose addition waits in the
  // queue: its going is a change too (owner, 2026-11-29, chapter 3).
  // Optional for unit fixtures that build no list.
  paths?(): Iterable<string> | Promise<Iterable<string>>;
}

// Path + stat tuple findChanges' main loop consumes. Identical shape
// for both sources (vault.getFiles() TFiles and adapter.list-derived
// configDir entries). Kept as a private alias so future renames don't
// have to chase TFile types through the loop body.
type FileLike = {
  path: string;
  stat: { mtime: number; size: number };
};

// One operation's scope (beginScan → endScan): the dot-space opt-in set
// and the two per-device settings, read when the operation started and
// kept to its end. Each operation holds its own — a drain and a Commit
// may run at the same time (R3b).
export interface ScanScope {
  readonly optIn: OptInSet;
  readonly syncConfigDir: boolean;
  readonly pushPluginsDataJson: boolean;
  // The operation's link answers (link-check.ts), so its listing and its
  // questions about single paths agree; null on a phone, which has no
  // links to ask about.
  readonly links: LinkCheck | null;
  open: boolean;
}

export default class ChangeDetector {
  private readonly vault: Vault;
  private readonly hotMeta: HotMetadataStore;
  private readonly baselines: FileBaselinesStore;
  private readonly gi: GI;
  private readonly configDir: string;
  private readonly selfPluginId: string;
  private readonly vaultRoot: string;
  private readonly syncConfigDir: () => boolean;
  private readonly pushPluginsDataJson: () => boolean;
  private readonly logger?: { warn(message: string, data?: unknown): void };
  private readonly queue: PeekableQueue | undefined;
  private readonly conflictBaseSha: ChangeDetectorDeps["conflictBaseSha"];
  private readonly logWalkIncomplete:
    | ((target: string) => void)
    | undefined;
  // Files already named in the log as kept out by a .gitignore rule —
  // once per file for the detector's life, i.e. per session (keptOutLine).
  private readonly keptOutLogged = new Set<string>();
  private readonly hashBlob: (
    bytes: ArrayBuffer,
  ) => Promise<{ sha: string; bytes: ArrayBuffer }>;
  private readonly syncStore: ChangeDetectorDeps["syncStore"];
  private readonly autoCanonicalize: () => boolean;
  private readonly onTooLarge: ((path: string, size: number) => void) | undefined;
  private readonly stats: ChangeDetectorDeps["stats"];
  // The last findChanges' breakdown (null before the first one). The
  // in-progress one accumulates in `timing`; a single-path
  // findChangeForPath does not touch either.
  lastScanTiming: ScanTiming | null = null;
  private timing: ScanTiming | null = null;

  constructor(deps: ChangeDetectorDeps) {
    this.vault = deps.vault;
    this.hotMeta = deps.hotMeta;
    this.baselines = deps.baselines;
    this.gi = deps.gi;
    this.configDir = deps.configDir;
    this.selfPluginId = deps.selfPluginId;
    this.vaultRoot = deps.vaultRoot;
    this.syncConfigDir = deps.syncConfigDir;
    this.pushPluginsDataJson = deps.pushPluginsDataJson ?? (() => false);
    this.logger = deps.logger;
    this.queue = deps.queue;
    this.conflictBaseSha = deps.conflictBaseSha;
    this.logWalkIncomplete = deps.logWalkIncomplete;
    this.hashBlob =
      deps.hashBlob ??
      (async (bytes) => ({ sha: await calculateGitBlobSHA(bytes), bytes }));
    this.syncStore = deps.syncStore;
    this.autoCanonicalize = deps.autoCanonicalize ?? (() => false);
    this.onTooLarge = deps.onTooLarge;
    this.stats = deps.stats;
  }

  // Compute the dot-space opt-in set for the operation about to run, and
  // hand it to that operation: its every checkSyncable passes it back.
  //
  // Called at the start of EVERY sync operation, not just commit: pull
  // and bootstrap ask isSyncable too, and a pull whose set was never
  // built would silently fail to fetch opted-in dot-content — a
  // one-sided break that only shows up on the second device (§5).
  // findChanges/findChangeForPath call it themselves; the manager calls
  // it for the paths it owns (drain, bootstrap).
  //
  // ONE SET PER OPERATION, fixed to its end (owner, 2026-11-30, chapter
  // 3). A drain and a Commit may run at the same time (R3b). The set used
  // to be one field on this object that every beginScan replaced: a drain
  // starting during a Commit's scan changed the Commit's set between its
  // listing and its baseline pass — a set that WIDENED there made a file
  // the scan never listed look deleted (D7) — and a Commit starting
  // during a drain changed the drain's discovery. An operation's scope is
  // now its own object, so no other operation can replace or end it.
  //
  // "Sync configs" and "Sync plugins data.json" are kept the same way
  // (owner, 2026-11-30, chapter 3). Read live, "Sync configs" turned back
  // on between a Commit's listing — made without the config folder — and
  // its baseline pass made every config file with a baseline look
  // deleted. Both are read once, here, and the walk target below takes
  // the same value as the gate.
  async beginScan(): Promise<ScanScope> {
    const syncConfigDir = this.syncConfigDir();
    const pushPluginsDataJson = this.pushPluginsDataJson();
    // §5: drop the matcher's parse of the ROOT level first. The set is
    // read from that file directly (so it is always fresh), but `gi`
    // holds a level by mtime for up to 500 ms, and step 6 asks `gi`.
    // Without this the set and the matcher could answer from different
    // generations of the same file for the first half-second of an
    // operation the user started BECAUSE they just edited it.
    this.gi.invalidate("");
    // readRootGitignore never throws (a failed read is "no file").
    const optIn = await readRootGitignore({
      vault: this.vault,
      configDir: this.configDir,
      syncConfigDir: () => syncConfigDir,
      logger: this.logger,
    });
    return { optIn, syncConfigDir, pushPluginsDataJson, links: this.newLinkCheck(), open: true };
  }

  // Owner, 2026-12-02 (chapter 2, item 7): two files a person expects to
  // sync can be kept out by a .gitignore rule without a word — the root
  // .gitignore made local by a `/.gitignore` line in it, and a plugin's
  // data.json hidden (by its own folder's .gitignore or any other rule)
  // while BOTH toggles are on. Said in the log, once per file per session;
  // no notice. Asked only for a path checkSyncable just refused, and only
  // where a .gitignore rule IS the cause: for the root file every other
  // rule lets it through; for data.json the toggles, our own file and a
  // held plugin are refused for other reasons and are left out here.
  private logKeptOut(path: string, scope: ScanScope): void {
    if (this.logger === undefined || this.keptOutLogged.has(path)) return;
    let line: string | null = null;
    if (path === ".gitignore") {
      line = "root .gitignore not synced — a rule in it keeps it on this device";
    } else if (
      scope.syncConfigDir &&
      scope.pushPluginsDataJson &&
      isPluginDataJson(path, this.configDir) &&
      path !== `${this.configDir}/plugins/${this.selfPluginId}/data.json` &&
      !isHeldPath(path, this.configDir, this.hotMeta.getHeldPluginUpdates())
    ) {
      line =
        "plugin data.json not synced although Sync plugins data.json is on — a .gitignore rule keeps it out";
    }
    if (line === null) return;
    this.keptOutLogged.add(path);
    this.logger.warn(line, { path });
  }

  // End an operation's scope. Load-bearing for the fail-loud: a scope
  // kept past its operation would let a later lifecycle bug silently
  // reuse the PREVIOUS operation's set — the stale-set state TD7.5
  // exists to make loud. An ended scope answers like none. Always called
  // from a `finally`.
  endScan(scope: ScanScope): void {
    scope.open = false;
  }

  // Walk the vault, return everything that needs to flow remote-ward,
  // and silently reconcile snapshot entries whose paths are now ignored.
  //
  // Enumeration strategy: vault.getFiles() returns Obsidian's *indexed*
  // file list — fast (in-memory) but excludes everything under
  // <configDir>/ in production. (Confirmed against a real ~/otest5
  // vault: getFiles returned Welcome.md but not .obsidian/.gitignore,
  // even though the file existed on disk. Legacy used adapter.list()
  // recursively for the same reason.)
  //
  // When syncConfigDir is ON (as read at this operation's start, in its
  // scope), we additionally walk <configDir>/ via
  // adapter.list() so push-side picks up snippets, theme files, etc.
  // When OFF, we skip that walk entirely. The gate is symmetric:
  // OFF means configDir is fully off-limits on BOTH push and pull
  // (the drain's isSyncable dep — this detector's checkSyncable —
  // filters incoming changes the same way). Each device keeps its own invariant gitignores
  // canonical via GitignoreInvariants.enforce(), no cross-device
  // propagation needed for that.
  //
  // Every enumerated file is classified by stat alone first: a file whose
  // mtime + size equal its baseline's, with nothing queued for it, is
  // unchanged and is never read. Only the rest pay for read + SHA.
  async findChanges(hooks?: ScanHooks): Promise<FileChange[]> {
    const t = emptyTiming();
    this.timing = t;
    const t0 = now();
    const scope = await this.beginScan();
    t.beginScanMs = now() - t0;
    try {
      return await this.scan(scope, hooks);
    } finally {
      this.endScan(scope);
      t.totalMs = now() - t0;
      this.lastScanTiming = t;
      this.timing = null;
    }
  }

  private async scan(scope: ScanScope, hooks?: ScanHooks): Promise<FileChange[]> {
    const out: FileChange[] = [];
    const t = this.timing ?? emptyTiming();
    const tEnum = now();
    let { allFiles, incompleteTargets } = await this.enumerate(t, scope);
    if (hooks?.renameForbidden && (await this.renameForbiddenNames(allFiles, hooks, scope))) {
      ({ allFiles, incompleteTargets } = await this.enumerate(t, scope));
    }
    t.enumerateMs = now() - tEnum;

    // ── STAGE 1 — classify, NO reads (COMMIT-PASS-PERF §3.1) ─────────
    // The same decisions the single read-as-you-go loop used to make,
    // in the same order — but every file that has to be READ goes into
    // `plan` instead of being read on the spot. That is what makes the
    // number of candidates and their bytes known BEFORE the expensive
    // part starts: the commit's forecast and "Checking N of M files"
    // need them up front. Nothing below the line changes WHAT is
    // emitted; only WHEN the reads happen.
    const tPass1 = now();
    // Track syncable paths we examined this pass so Pass 2 can tell
    // apart "snapshot points at a path that's still tracked but
    // unchanged" from "snapshot points at a path that's gone or
    // newly-ignored". Files that exist on disk but are ignored go
    // here too (as ignored entries) so Pass 2 knows to drop their
    // stale snapshot rows silently rather than emit `deleted`.
    const seenSyncable = new Set<string>();
    const seenIgnored = new Set<string>();
    // Stat-cache refreshes discovered during the check — flushed as one
    // grouped setMany after the scan (§2.2.1).
    const statRefreshes: Array<{ path: string } & FileBaseline> = [];
    const plan: PlanItem[] = [];

    for (const file of allFiles) {
      if (hooks?.cancelled?.()) throw new CancelledError();
      // GITKEEP I9: the journal's, not ours. Obsidian's index never lists
      // a dot-file, so this only holds the line if that ever changes.
      if (isOrdinaryFolderGitkeep(file.path)) continue;
      // The rules are asked for EVERY file, unchanged ones included: a
      // gitignore rule may have flipped the path since the last sync, and
      // Pass 2 needs to know (seenIgnored → the baseline is dropped
      // silently, the two-way mute).
      if (!(await this.rulesAllow(file.path, scope))) {
        seenIgnored.add(file.path);
        this.logKeptOut(file.path, scope);
        continue;
      }

      // Over GitHub's limit: left out BEFORE any read. Stays "seen", so a
      // file that was synced and then grew past the limit is not reported
      // as deleted either — the repo keeps its last pushed version.
      const tooLarge = file.stat.size > MAX_SYNC_FILE_BYTES;
      const item = tooLarge ? null : await this.planFor(file, await this.baselines.get(file.path));

      // A file this Commit acts on is asked whether it is a link or behind
      // one (link-check.ts) — and only such a file: asking of every file
      // would list every folder of the vault on every Commit. Obsidian's
      // index lists what a link to outside the vault leads to. Behind a
      // link nothing is sent, and the file is HELD (docs/tasks/LINKS.md
      // Б1б): seen, its baseline kept, nothing recorded. A baseline
      // describes what GitHub has, and GitHub keeps the note until the link
      // itself is sent. An unchanged one is not asked; it keeps its baseline
      // the same way. The drain — which asks checkSyncable — leaves both
      // alone. No file of the settings folder gets here behind a link:
      // Obsidian's index lists no dot-path, and the folder walk enters only
      // the links there the computer follows (link-check.ts) — what lies
      // behind those is the vault's own, not behind a link — so Pass 2
      // meets the baseline behind any other link.
      if ((tooLarge || item !== null) && (await this.behindLink(file.path, scope))) {
        seenSyncable.add(file.path);
        continue;
      }
      seenSyncable.add(file.path);
      if (tooLarge) {
        this.onTooLarge?.(file.path, file.stat.size);
        continue;
      }
      if (item !== null) plan.push(item);
    }
    t.pass1Ms = now() - tPass1;

    // Pass 2 (still stage 1 — no file reads): baseline paths stage 1
    // didn't claim as still-syncable. It needs only seenSyncable /
    // seenIgnored, so it runs BEFORE the check: the deletions are part
    // of the commit's M. Its emits are still appended AFTER the check's,
    // so the changes list keeps its old order.
    //   - seenIgnored: file exists on disk but is now ignored → silent
    //     cleanup (gitignore is a two-way mute).
    //   - neither seen: file is genuinely gone from disk → emit `deleted`,
    //     unless its last recorded state already is a deletion.
    //   - seenSyncable: nothing to do here.
    // §2.2.1 full scan: forEachBucket reads every bucket exactly once
    // (cached buckets served from cache, disk-only ones NOT inserted),
    // removals are collected and flushed as one grouped removeMany.
    const tPass2 = now();
    const deletions: FileChange[] = [];
    const removals: string[] = [];
    // Pass 2 reads "the walk did not see it" as "deleted", so it asks
    // about links with listings of its own, taken after the walk
    // (link-check.ts): a link's target that went away or came back during
    // this Commit — a drive unplugged or plugged back — is seen as it is
    // now, not as an earlier step of the Commit listed it. Behind a link
    // now: held. Otherwise a deletion only when those listings show the
    // file missing; a file there after all (the walk missed it), or
    // listings that contradict each other (a drive that came and went),
    // conclude nothing — the next Commit looks again. A folder is listed
    // only when a path in it is asked about, so a Commit with nothing gone
    // lists nothing more.
    const late: ScanScope = { ...scope, links: this.newLinkCheck() };
    const provenMissing = async (path: string): Promise<boolean> =>
      late.links === null || (await late.links.missing(path));
    await this.baselines.forEachBucket(async (files) => {
      for (const [path, snap] of files) {
        // GITKEEP I9: an ordinary-folder `.gitkeep` is never seen by Pass
        // 1, and its record belongs to the folder journal. Reading it as
        // "gone" here would send one deletion per folder on the second
        // commit after the upgrade — every folder gone on every device;
        // reading it as "out of scope" would silently drop the record the
        // journal relies on. So: neither.
        if (isOrdinaryFolderGitkeep(path)) continue;
        if (seenSyncable.has(path)) continue;
        if (seenIgnored.has(path)) {
          removals.push(path);
          continue;
        }
        // BELT (§3.3), separate from D7 and doing a different job. D7
        // answers "is this path reachable in principle"; this answers
        // "did we actually manage to look, THIS pass". A configured
        // walk target whose walk died half-way leaves its subtree
        // unvisited, and unvisited is indistinguishable from deleted
        // from here — so we conclude NOTHING: no delete, and no
        // baseline removal either, because the row is still true as far
        // as we know. The next pass looks again.
        if (underWalkTarget(path, incompleteTargets)) continue;
        // Path not in vault at all. Could be deleted, or could have
        // become ignored at a path that no longer exists. Re-check
        // syncability one more time: if ignored, drop silently;
        // otherwise emit deleted. A path the rules exclude is dropped even
        // behind a link. Behind a link (a dead one too — Obsidian's index
        // leaves it out) the path is HELD, as in Pass 1: no deletion, the
        // baseline kept. In the settings folder only a link the computer
        // does not follow gets here (a dead one, one back into the vault —
        // link-check.ts); it is held the same way.
        if (!(await this.checkSyncable(path, late))) {
          if (!(await this.rulesAllow(path, late))) removals.push(path);
          continue;
        }
        if (!(await provenMissing(path))) continue;
        const gone = await this.changeForGone(path, snap);
        if (gone !== null) deletions.push(gone);
      }
    });
    if (removals.length > 0) await this.baselines.removeMany(removals);
    // The queue's paths with NO baseline — new files never on GitHub,
    // whose addition waits in the queue. The walk above never meets
    // them, so a new file committed and then deleted before the drain
    // went up anyway and its deletion only one Sync later (owner,
    // 2026-11-29, chapter 3). Same exclusions as above.
    const queuedPaths = this.queue?.paths ? [...(await this.queue.paths())] : [];
    for (const path of queuedPaths) {
      if (seenSyncable.has(path) || seenIgnored.has(path)) continue;
      if (isOrdinaryFolderGitkeep(path)) continue;
      if (underWalkTarget(path, incompleteTargets)) continue;
      if ((await this.baselines.get(path)) !== undefined) continue; // the walk above
      if (!(await this.checkSyncable(path, late))) continue;
      if (!(await provenMissing(path))) continue;
      const gone = await this.changeForGone(path, undefined);
      if (gone !== null) deletions.push(gone);
    }
    t.pass2Ms = now() - tPass2;

    hooks?.onPlan?.({
      checks: plan.length,
      checkBytes: plan.reduce((n, p) => n + p.file.stat.size, 0),
      deletions: deletions.length,
    });

    // ── STAGE 2 — check: read + SHA-1 + store the proven changes ──────
    const tCheck = now();
    let checked = 0;
    for (const item of plan) {
      if (hooks?.cancelled?.()) throw new CancelledError();
      const emitted = await this.checkOne(item, statRefreshes);
      checked += 1;
      hooks?.onChecked?.(checked, plan.length);
      if (emitted !== null) out.push(emitted);
    }
    t.checkMs = now() - tCheck;

    out.push(...deletions);
    if (statRefreshes.length > 0) await this.baselines.refreshStatsIfUnchanged(statRefreshes);
    return out;
  }

  // The scan's list: Obsidian's index, then the dot-space the opt-in set
  // permits, sorted by baseline bucket. A function of its own because a
  // scan that renamed forbidden names lists once more.
  private async enumerate(
    t: ScanTiming,
    scope: ScanScope,
  ): Promise<{ allFiles: FileLike[]; incompleteTargets: Set<string> }> {
    const allFiles: FileLike[] = this.vault.getFiles().map((f) => ({
      path: f.path,
      stat: { mtime: f.stat.mtime, size: f.stat.size },
    }));
    t.indexFiles = allFiles.length;
    // Obsidian's file index excludes anything whose name starts with a
    // dot, so `vault.getFiles()` never returns `<vault>/.gitignore` or
    // anything under `<configDir>/`. Dot-space therefore needs its own
    // enumeration — and per D1 that enumeration covers exactly what the
    // opt-in set permits, nothing more:
    //
    //   pass 2 — the named dot-FILES, stat'd by exact path;
    //   pass 3 — the walk TARGETS, listed recursively.
    //
    // This is the other half of D7. Permission and reach are the same
    // set, so there is no way to be permitted here and unreachable.
    const optIn = scope.optIn;
    const tDot = now();
    allFiles.push(...(await this.statOptInDotFiles(optIn.dotFiles)));
    // Targets whose walk did NOT finish. Tracked PER TARGET, never as
    // one flag: if `.myconfig` walked cleanly and `<configDir>` threw,
    // a single boolean would protect both — masking real deletions
    // under the target that was fine (§3.3).
    const incompleteTargets = new Set<string>();
    const targets = new Set(optIn.walkTargets);
    // A dot-folder that is a walk target of its own is walked as one, not
    // again from the target above it.
    const enter = (folder: string, isTarget: boolean): Promise<boolean> =>
      isTarget || !targets.has(folder)
        ? this.mayEnterFolder(folder, scope.links, isTarget)
        : Promise.resolve(false);
    for (const target of optIn.walkTargets) {
      const walked = await walkDotDir(this.vault, target, enter);
      allFiles.push(...walked.files);
      if (!walked.completed) {
        incompleteTargets.add(target);
        this.logWalkIncomplete?.(target);
      }
    }
    const tDotEnd = now();
    // §2.2.1 — Pass 1 walks the files GROUPED BY BASELINE BUCKET, so
    // every bucket is opened exactly once per scan. An unordered walk
    // would page buckets through the 6-slot MRU pathologically (a 20k
    // vault ≈ thousands of bucket re-reads per Commit click). Stable
    // sort (ES2019): bucket id first, original enumeration order
    // within a bucket. Visible form change, same emitted SET: the
    // changes list is now bucket-ordered instead of vault-ordered.
    allFiles.sort((a, b) => {
      const ba = bucketIdForPath(a.path);
      const bb = bucketIdForPath(b.path);
      return ba < bb ? -1 : ba > bb ? 1 : 0;
    });
    t.dotEntries = allFiles.length - t.indexFiles;
    // The dot-space part of the enumeration (named files + walks), for
    // the "Committing…" forecast. The sort is not in it.
    this.stats?.recordDot(t.dotEntries, tDotEnd - tDot);
    return { allFiles, incompleteTargets };
  }

  // Each syncable file on the list whose name some platform cannot hold
  // goes to the caller to be renamed. Only a file the Commit records:
  // one .gitignore keeps out of sync never travels, and renaming it would
  // make Obsidian rewrite the links to it for nothing. The cheap name test
  // goes first. true = at least one was renamed.
  private async renameForbiddenNames(files: FileLike[], hooks: ScanHooks, scope: ScanScope): Promise<boolean> {
    let renamed = false;
    for (const file of files) {
      if (!needsSanitization(file.path)) continue;
      if (hooks.cancelled?.()) throw new CancelledError();
      if (isOrdinaryFolderGitkeep(file.path)) continue;
      if (!(await this.checkSyncable(file.path, scope))) continue;
      if (await hooks.renameForbidden!(file.path)) renamed = true;
    }
    return renamed;
  }

  // Stage 1 for ONE syncable file within the size limit: what the check
  // must do with it, or null when the stat shortcut proves it unchanged.
  // The full scan and "Commit current file" both ask here, so the two
  // decide "changed?" alike (owner, 2026-11-29, chapter 3).
  private async planFor(file: FileLike, snap: FileBaseline | undefined): Promise<PlanItem | null> {
    if (!snap) {
      // Candidate "added". Before emitting, check whether the file
      // is already represented in any pending queue batch with the
      // exact same bytes — if so, it's "committed locally" (waiting
      // for its batch to push) and re-emitting would duplicate work
      // on the very next enqueue. Reading + hashing the bytes is
      // the same cost the upcoming push would pay; we just bring
      // it forward.
      const addConflictRef = this.conflictBaseSha
        ? await this.conflictBaseSha(file.path)
        : undefined;
      return { kind: "added-check", file, addConflictRef };
    }

    if (
      file.stat.mtime === snap.mtime &&
      file.stat.size === snap.size &&
      !(await this.queuedSomething(file.path))
    ) {
      // Stat-cache hit: matches the recorded baseline exactly, and the
      // baseline IS the file's last recorded state — the file is
      // unchanged and is NOT read. While the queue holds something for
      // the path, the baseline is not that state: a file put back with
      // its old date after its edit or deletion was committed matches
      // the baseline's stat exactly (owner, 2026-11-29, chapter 3).
      return null;
    }

    // Stat moved (or the queue holds something newer); the check
    // verifies it's a real content change.
    return { kind: "modified-check", file, snap };
  }

  // Does the queue hold any entry for the path? A lookup in the index the
  // pass built in memory — no disk read.
  private async queuedSomething(path: string): Promise<boolean> {
    return this.queue !== undefined && (await this.queue.peekLatestPathSha(path)) !== null;
  }

  // A syncable file that is gone: its deletion, or null when there is
  // nothing to record. With a baseline (it is on GitHub): unless already
  // recorded (below). Without one (never on GitHub): only while its
  // addition waits in the queue — then the deletion withdraws it.
  private async changeForGone(
    path: string,
    snap: FileBaseline | undefined,
  ): Promise<FileChange | null> {
    if (snap !== undefined) {
      if (await this.deletionAlreadyRecorded(path)) return null;
      return { kind: "deleted", path };
    }
    const queued = this.queue ? await this.queue.peekLatestPathSha(path) : null;
    if (queued === null || queued === DELETED_SHA_HASH) return null;
    return { kind: "deleted", path };
  }

  // A file that is gone is a new change only when its last recorded state
  // is not already "deleted". The reference is the one checkOne uses for a
  // file that exists: the queue's newest entry when there is one, else the
  // conflict branch while a conflict is in force. The baseline stays until
  // the drain sends the deletion, so without this every Commit reported the
  // same deletion again (owner, 2026-11-29, chapter 3; the conflict branch
  // half: owner, 2026-10-11 — the baseline is main's version while a
  // conflict is open).
  private async deletionAlreadyRecorded(path: string): Promise<boolean> {
    const queued = this.queue ? await this.queue.peekLatestPathSha(path) : null;
    if (queued !== null) return queued === DELETED_SHA_HASH;
    return (await this.conflictBaseSha?.(path)) === null;
  }

  // The version a change of this file is measured against, in checkOne's
  // order: the queue's newest entry when there is one; else, while a
  // conflict is in force, the conflict branch's; else the baseline. null =
  // none to put back: never recorded, or recorded as deleted. The empty-note
  // guard restores from it (owner, 2026-11-30, chapter 3).
  async lastRecordedSha(path: string): Promise<string | null> {
    const queued = this.queue ? await this.queue.peekLatestPathSha(path) : null;
    if (queued !== null) return queued === DELETED_SHA_HASH ? null : queued;
    const conflictRef = this.conflictBaseSha ? await this.conflictBaseSha(path) : undefined;
    if (conflictRef !== undefined) return conflictRef;
    return (await this.baselines.get(path))?.baselineSha ?? null;
  }

  // Stage 2 for ONE planned candidate: read, hash, compare against the
  // file's last committed state, store a proven change. Returns the
  // change to emit, or null (unchanged, or vanished mid-walk). The
  // logic is exactly the old in-loop body.
  private async checkOne(
    item: PlanItem,
    statRefreshes: Array<{ path: string } & FileBaseline>,
  ): Promise<FileChange | null> {
    const file = item.file;
    if (item.kind === "added-check") {
      const addConflictRef = item.addConflictRef;
      const h = await this.hashCandidate(file.path);
      if (h === null) return null; // SYNC2 §6 skip-class — vanished mid-walk
      const inQueueSha = this.queue
        ? await this.queue.peekLatestPathSha(file.path)
        : null;
      // Conflict base (§26): unchanged iff it matches its branch value
      // or the last queued commit — never main. Else: plain dedup.
      // A pending canonical write-back is a change either way.
      const ref =
        addConflictRef !== undefined
          ? (inQueueSha ?? addConflictRef)
          : inQueueSha;
      if (h.sha === ref && !h.needsWriteBack) return null;
      return {
        kind: "added",
        path: file.path,
        size: file.stat.size,
        mtime: file.stat.mtime,
        ...(await this.storeProven(h)),
      };
    }

    const snap = item.snap;
    // Stat moved; verify it's a real content change.
    const h = await this.hashCandidate(file.path);
    if (h === null) return null; // SYNC2 §6 skip-class — vanished mid-walk
    const sha = h.sha;

    // The file's LAST COMMITTED state is the newest queued batch that
    // holds it (a pending local commit), falling back to the last
    // PUSHED sha (snapshot.remoteSha) only when nothing is queued.
    // "Changed" = differs from that reference. Comparing against the
    // queue-latest (not just the snapshot) is what makes a REVERT to
    // the last-pushed bytes correctly count as a change when a newer,
    // different version is already queued but hasn't pushed (TODO §40:
    // add char → commit → remove char → must commit the revert, even
    // though it matches the last push). It ALSO subsumes the plain
    // dedup (unchanged since the last commit → skip).
    const queuedSha = this.queue
      ? await this.queue.peekLatestPathSha(file.path)
      : null;

    // TODO §26 — a tracked-conflict base lives on the CONFLICT BRANCH,
    // not main. Its "changed?" reference is the last value pushed there
    // (conflictBaseSha), or the last queued commit if one is pending.
    // snap.remoteSha (main) is NOT a valid unchanged-reference here —
    // the base differs from main by nature, so comparing against it
    // re-committed the unchanged base to the branch on EVERY sync. An
    // edited base differs from its branch value → committed once (then
    // the drain's conflict-branch push makes it the entry's conflictBase).
    const conflictRef = this.conflictBaseSha
      ? await this.conflictBaseSha(file.path)
      : undefined;
    if (conflictRef !== undefined) {
      // unchanged vs branch (and already canonical on disk)
      if (sha === (queuedSha ?? conflictRef) && !h.needsWriteBack) return null;
      return {
        kind: "modified",
        path: file.path,
        size: file.stat.size,
        mtime: file.stat.mtime,
        ...(await this.storeProven(h)),
      };
    }

    const lastCommittedSha = queuedSha ?? snap.baselineSha;
    // A pending canonical write-back keeps the file a change even when
    // its canonical sha matches — the same verdict the raw-byte hash
    // gave before the detector canonicalized (COMMIT-PASS-PERF Крок 2).
    if (sha === lastCommittedSha && !h.needsWriteBack) {
      // Unchanged since the last commit. When it also matches the
      // pushed remote (nothing pending, or the pending IS the remote),
      // refresh the stat-cache so later walks short-circuit cheaply.
      // Collected and flushed as ONE grouped write after the scan
      // (§2.2.1) — a per-file write-through here would re-write the
      // same bucket once per touched file. The write is conditional
      // (H7): a drain may have recorded a newer baseline meanwhile.
      if (sha === snap.baselineSha) {
        statRefreshes.push({
          path: file.path,
          ...snap,
          mtime: file.stat.mtime,
          size: file.stat.size,
        });
      }
      return null;
    }

    return {
      kind: "modified",
      path: file.path,
      size: file.stat.size,
      mtime: file.stat.mtime,
      ...(await this.storeProven(h)),
    };
  }

  // Classify a single path the same way findChanges() would, but
  // without scanning the whole vault. Used by Sync2Manager.commitFile
  // (the "Commit current file" command) to build a one-file batch.
  // Returns null when the path has no work to push: identical to
  // snapshot, missing on both sides, ignored, or hardcoded-blocked.
  async findChangeForPath(path: string): Promise<FileChange | null> {
    // GITKEEP I9: the folder journal's, never ours — in either direction.
    if (isOrdinaryFolderGitkeep(path)) return null;
    // commitFile (the one-file command) is its own operation, so it
    // establishes its own scope — otherwise it would be the fail-loud's
    // first victim rather than its beneficiary.
    const scope = await this.beginScan();
    try {
      return await this.changeForPath(path, scope);
    } finally {
      this.endScan(scope);
    }
  }

  // The same decisions the full scan makes for this one path — stage 1
  // (planFor), the check (checkOne) and pass 2's deletion rule — so
  // "Commit current file" and the full Commit agree (owner, 2026-11-29,
  // chapter 3). It used to compare with the baseline only: a revert after
  // a queued edit was skipped (and its stat refreshed, hiding it from the
  // full Commit too), an unchanged conflicted file was recorded on every
  // use, and a deletion already recorded was recorded again.
  private async changeForPath(path: string, scope: ScanScope): Promise<FileChange | null> {
    if (!(await this.checkSyncable(path, scope))) return null;

    const stat = await this.vault.adapter.stat(path);
    const snap = await this.baselines.get(path);

    if (!stat) return this.changeForGone(path, snap);

    if (stat.size > MAX_SYNC_FILE_BYTES) {
      this.onTooLarge?.(path, stat.size);
      return null;
    }

    const file: FileLike = { path, stat: { mtime: stat.mtime, size: stat.size } };
    const item = await this.planFor(file, snap);
    if (item === null) return null; // cache hit
    // Conditional (H7), as after the scan: a drain may have recorded a
    // newer baseline while this file was being hashed.
    const statRefreshes: Array<{ path: string } & FileBaseline> = [];
    const change = await this.checkOne(item, statRefreshes);
    if (statRefreshes.length > 0) await this.baselines.refreshStatsIfUnchanged(statRefreshes);
    return change;
  }

  // May a walk go into this folder (walkDotDir's question)? A walk target
  // not when it, or a folder above it, is a link (link-check.ts) — which
  // is all that is asked of a target. A folder inside the target was
  // listed as a folder, never as a link, so the walk asks it only, when
  // its name starts with a dot, whether git would enter it
  // (mayEnterDotFolder).
  async mayEnterFolder(folder: string, links: LinkCheck | null, isTarget: boolean): Promise<boolean> {
    if (isTarget) return links === null || !(await links.behind(folder));
    const name = folder.slice(folder.lastIndexOf("/") + 1);
    return !name.startsWith(".") || (await this.mayEnterDotFolder(folder));
  }

  // The same question for a walk outside any operation (the conflict-copy
  // list): one link check for the whole listing.
  folderQuestion(): (folder: string, isTarget: boolean) => Promise<boolean> {
    const links = this.newLinkCheck();
    return (folder, isTarget) => this.mayEnterFolder(folder, links, isTarget);
  }

  // One link check for one operation, on the computer only.
  // A link check of its own, for work with no scope (the `.gitkeep` phase);
  // null where there are no links to ask about (a phone).
  newLinkCheck(): LinkCheck | null {
    const list = desktopLister(this.vault);
    return list !== null ? createLinkCheck(list) : null;
  }

  // Would git enter this dot-folder inside a walked one? The walk's
  // question (walkDotDir), answered by the matcher that decides whether
  // the files in it are synchronized — so the two cannot disagree. Our
  // own `.runtime/` is never entered: the plugin's records, and our own
  // folder's `.gitignore` keeps it out anyway; this makes it certain.
  async mayEnterDotFolder(folder: string): Promise<boolean> {
    if (folder === `${this.configDir}/plugins/${this.selfPluginId}/.runtime`) return false;
    // The levels on the way are read (or refreshed) first: dirIgnored
    // answers from what is loaded, and on a phone only this reader can
    // load them.
    await this.gi.preloadAsync(`${folder}/.gitignore`, this.giReader);
    return !this.gi.dirIgnored(folder);
  }

  // Public so the drain can ask the same question for remote-driven
  // paths (main.ts wires it as the drain's `isSyncable` dep), and the
  // manager for one file. Same predicate that findChanges /
  // findChangeForPath consult internally. `scope` is the asking
  // operation's own (beginScan); null — or one that has ended — answers
  // as no set at all: fine for a path that needs none, loud for a
  // dot-path. The two settings come from an open scope too; with none,
  // from the settings of the moment (the `.gitkeep` phase asks only of
  // ordinary folders, which neither setting touches).
  async checkSyncable(path: string, scope: ScanScope | null): Promise<boolean> {
    if (!(await this.rulesAllow(path, scope))) return false;
    // A path that is a link, or lies behind one, is not synchronized on
    // this device (link-check.ts): the Commit never sends or deletes it,
    // and the drain, asking here, neither writes nor removes it.
    return !(await this.behindLink(path, scope));
  }

  // Why checkSyncable said no — for the one-file Commit's message
  // (docs/tasks/LINKS.md Р23). Asked only after a "no": the rules first (a
  // path they exclude is "rules" even behind a link), then whether a folder
  // above the path is a link; otherwise the path itself is one.
  async notSyncableBecause(path: string, scope: ScanScope): Promise<"rules" | "link" | "behind-link"> {
    if (!(await this.rulesAllow(path, scope))) return "rules";
    const slash = path.lastIndexOf("/");
    if (slash > 0 && (await this.behindLink(path.slice(0, slash), scope))) return "behind-link";
    return "link";
  }

  // The link that keeps this path out of the set — the topmost link on the
  // way, the path itself included — or null. Null too when the rules keep
  // the path out (a .gitignore rule, a switch, a held plugin): it stays out
  // when the link goes, so there is nothing to ask GitHub again about. What
  // the drain writes down for the re-ask (docs/tasks/LINKS.md, section 7,
  // step 1). Same scope rules as behindLink below.
  async heldBy(path: string, scope: ScanScope | null): Promise<string | null> {
    const kept = scope !== null && scope.open ? scope : null;
    if (kept === null || kept.links === null) return null;
    if (!(await this.rulesAllow(path, kept))) return null;
    return kept.links.holder(path);
  }

  // The link that holds this path, rules aside: the drain's question for a
  // link's name it wrote down — is the link still there? The rules are not
  // asked: they judge the paths under the name, and a name read on its own
  // (a folder as a bare path) can be refused by a rule that lets its notes
  // through. Same scope rules as heldBy.
  async linkHolding(path: string, scope: ScanScope | null): Promise<string | null> {
    const kept = scope !== null && scope.open ? scope : null;
    if (kept === null || kept.links === null) return null;
    return kept.links.holder(path);
  }

  // Is this path a link, or behind one? Asked with the operation's own
  // check, so each folder on the way is listed once per operation. No
  // scope — or one that has ended — and a phone have nothing to ask.
  private async behindLink(path: string, scope: ScanScope | null): Promise<boolean> {
    const kept = scope !== null && scope.open ? scope : null;
    return kept !== null && kept.links !== null && (await kept.links.behind(path));
  }

  // checkSyncable without the link question: the held plugins, the
  // unconditional rules and .gitignore. Pass 1 asks it of every file and
  // the link question only of the files it acts on.
  private async rulesAllow(path: string, scope: ScanScope | null): Promise<boolean> {
    // PLUGIN-UPDATE-COMPAT §5.3 — a plugin update held back for this
    // Obsidian is invisible to sync in BOTH directions, and this one
    // insertion is the whole mechanism: every caller reaches the
    // predicate through here (Pass 1, Pass 2, findChangeForPath, and
    // the drain via main.ts's `isSyncable` dep), so pull discovery and
    // the push scan go blind together.
    //
    // ⚠️ The symmetry is a REQUIREMENT, not a convenience. Under a hold
    // the only version a user can install by hand is a compatible one —
    // i.e. an OLDER one — and a pull-side-only filter would let it
    // travel to the repo and roll the update back on every device that
    // was fine.
    if (isHeldPath(path, this.configDir, this.hotMeta.getHeldPluginUpdates())) {
      return false;
    }
    const kept = scope !== null && scope.open ? scope : null;
    return isSyncable(
      path,
      this.configDir,
      this.selfPluginId,
      kept ? kept.syncConfigDir : this.syncConfigDir(),
      this.gi,
      this.giReader,
      kept ? kept.optIn : null,
      kept ? kept.pushPluginsDataJson : this.pushPluginsDataJson(),
    );
  }

  // Read one candidate, bring it to the form a commit records
  // (canonicalizeBytes — the SAME transform BatchWriter applies) and
  // hash that. null = vanished mid-walk (readBinaryOrSkip).
  private async hashCandidate(path: string): Promise<HashedCandidate | null> {
    const t = this.timing;
    const tRead = now();
    const raw = await this.readBinaryOrSkip(path);
    const readMs = now() - tRead;
    if (t) t.readMs += readMs;
    if (raw === null) return null;
    this.stats?.record("read", raw.byteLength, readMs);
    const canon = canonicalizeForPath(
      path,
      raw,
      shouldCanonicalize(path, this.configDir) && this.autoCanonicalize(),
    );
    // Only the RETURNED buffer is live: hashBlob may have moved
    // canon.bytes (and `raw`, the same object when nothing was
    // canonicalized) to the worker.
    const size = canon.bytes.byteLength; // before hashBlob may move it
    const tHash = now();
    const { sha, bytes } = await this.hashBlob(canon.bytes);
    const hashMs = now() - tHash;
    this.stats?.record("hash", size, hashMs);
    if (t) {
      const ms = hashMs;
      t.candidates += 1;
      t.candidateBytes += size;
      t.hashMs += ms;
      if (size >= WorkerClient.SHA_WORKER_THRESHOLD) {
        t.hashedLarge += 1;
        t.hashLargeMs += ms;
      }
    }
    return { sha, bytes, needsWriteBack: canon.changed };
  }

  // COMMIT-PASS-PERF Крок 2 — store the bytes of a PROVEN change while
  // we still hold them, and hand their sha + length to the FileChange.
  // Returns nothing (the writer reads the file itself, as before) when
  // no store is wired, or when the live file still needs its canonical
  // write-back: the scan never writes to the vault, the writer does.
  //
  // This is what closes the hash→store TOCTOU: the bytes stored are the
  // bytes hashed, so there is no second read for the file to change
  // under.
  private async storeProven(
    h: HashedCandidate,
  ): Promise<{ sha?: string; size?: number }> {
    if (!this.syncStore || h.needsWriteBack) return {};
    // retain, not a plain write: the bytes may ALREADY be in the store
    // (a revert to pushed content) and a sweep may be about to reap them
    // — COMMIT-PASS-PERF §6.1, case D. Pinned as the commit pass's; the
    // pass releases its pins once its metafiles are written.
    const tStore = now();
    await this.syncStore.retain(PIN_OWNER_COMMIT, h.sha, async () => h.bytes);
    const t = this.timing;
    if (t) {
      t.storeMs += now() - tStore;
      t.stored += 1;
      t.storedBytes += h.bytes.byteLength;
    }
    return { sha: h.sha, size: h.bytes.byteLength };
  }

  // SYNC2 §6 skip-class — read a candidate that was just listed in allFiles,
  // tolerating the file VANISHING mid-walk. On Android (Capacitor) an external
  // writer (Obsidian rewriting its own .obsidian/* config at startup, or any
  // app.json/appearance.json/core-plugins.json change) has a brief window where
  // the file is momentarily absent, so a concurrent readBinary throws ENOENT
  // ("File does not exist"). That used to fail the whole syncAll. Treat it as
  // "not a candidate this pass" → null → caller skips; the next sync re-walks
  // and picks up the real state (transient → re-read; truly deleted → next
  // allFiles omits it → Pass-2 emits the delete). Non-missing errors rethrow.
  private async readBinaryOrSkip(path: string): Promise<ArrayBuffer | null> {
    try {
      return await this.vault.adapter.readBinary(path);
    } catch (err) {
      if (isMissingFileError(err)) return null;
      throw err;
    }
  }

  // Pass 2: the opt-in set's dot-FILES, stat'd by their exact path.
  //
  // This replaced `walkRootDotfiles`, which listed the vault root and
  // took EVERY dotfile it found. That made dot-space default-VISIBLE at
  // the root — the opposite of D1 — and it is why `.editorconfig` or
  // `.gitattributes` used to travel without anyone asking. Now a root
  // dotfile syncs when a `!`-rule names it, and not before.
  //
  // A missing file is not an error: the user may have written the rule
  // before creating the file.
  private async statOptInDotFiles(paths: Iterable<string>): Promise<FileLike[]> {
    const out: FileLike[] = [];
    for (const p of paths) {
      const stat = await this.vault.adapter.stat(p);
      if (!stat || stat.type !== "file") continue;
      out.push({ path: p, stat: { mtime: stat.mtime, size: stat.size } });
    }
    return out;
  }


  // Reader for GI: resolves a `.gitignore` absolute path to its
  // content + mtime via vault.adapter. The mtime lets GI auto-skip
  // re-parsing when the file hasn't moved on disk — Layer A's
  // self-keeping-fresh contract from DIFF2_IMPLEMENTATION_PLAN.md.
  private giReader = async (
    absPath: string,
  ): Promise<{ content: string; mtime: number } | null> => {
    const prefix = this.vaultRoot.replace(/\\/g, "/") + "/";
    let rel: string;
    if (absPath === this.vaultRoot.replace(/\\/g, "/")) {
      rel = "";
    } else if (absPath.startsWith(prefix)) {
      rel = absPath.slice(prefix.length);
    } else {
      return null;
    }
    const stat = await this.vault.adapter.stat(rel);
    if (!stat) return null;
    const content = await this.vault.adapter.read(rel);
    return { content, mtime: stat.mtime };
  };
}
