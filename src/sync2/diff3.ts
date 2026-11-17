// _diff3(tracked, local, head_hash) — the new drain's resolution core
// (NEW-DRAIN §II.1 rules 2-4 + the §III pseudocode, Phase 4 step 1).
// Faithful to the spec's control flow; comments cite rule numbers.
//
// Outcome model: the winning/merged FileInfo, MANUAL_CONFLICT (a
// VERDICT, not an error), or PLUGIN_DISPATCH (§II.1 п.3.a — a plugin's
// core files changed on both sides; the drain decides them by the
// plugin's version, resolvePluginCollision in drain.ts). The four
// per-path domain errors (CompareWrongFiles / LocalFileNotFound /
// RemoteFileNotInRepo / BaseFileNotInRepo) THROW, as do
// NetworkError/AuthError/RateLimitError from the injected network deps —
// the drain owns per-path skip semantics and the token latch (both its
// batch loop and its Vault-step); this function never swallows either.
//
// §VI.0 (decided, not new): the RULES below are cheap SHA logic and
// run on the main thread; the BYTE merge goes through the injected
// `mergeBlobs` — production wires the worker three-way-merge, tests
// wire the main-thread mergeText (same algorithm, same CRLF
// restore-local's-EOL behaviour — §VIII A.27-29 pin it end-to-end).
//
// Normative subtlety (§III comment at rules 3/4): when one side is
// unchanged the OTHER side is returned VERBATIM, never routed through
// diff3() "for symmetry" — a re-merge yields semantically identical
// content with a DIFFERENT sha (EOL normalisation), and everything in
// this algorithm keys on shas.

import {
  CancelledError,
  BaseFileNotInRepoError,
  CompareWrongFilesError,
  LocalFileNotFoundError,
  RemoteFileNotInRepoError,
} from "../errors";
import { hasTextExtension } from "../utils";
import { DELETED_SHA_HASH } from "./discovery";
import SyncStore from "./sync-store";
import { isGitkeep, utf8RoundTrip } from "./text-normalize";
import { highestVersionIn, restampVersionLines, withoutVersionLines } from "./gitignore-markers";
import { compareSemver } from "./semver";
import { mergeText, type MergeOutcome } from "./three-way-merge";

// The spec's DELETED mode sentinel. `mode: ""` = ordinary file;
// `mode: null` = unknown/empty FileInfo.
export const DELETED = "DELETED" as const;

// §III FileInfo — one side of a resolution. `blob` is lazily filled
// (sync_store → network) only on the paths that truly merge.
export interface FileInfo {
  path: string | null;
  size: number | null;
  mtime: number | null;
  sha: string | null;
  blob: ArrayBuffer | null;
  mode: "" | typeof DELETED | null;
  // Device that produced THIS content — populated lazily via
  // getCommitInfoForPath at the conflict-birth sites only (§III);
  // base/local never carry it.
  deviceLabel: string | null;
  // CONFLICT SIBLINGS ONLY: the sha of the main-branch version this sibling
  // was last made from (its birth remote, or the remote last folded into it).
  // It is the fold's ANCESTOR (§II.6 STEP3 п.4, owner 2026-10-09): a fresh
  // remote descends on main from exactly this version. Every sibling record
  // carries it from birth; the sibling's own `sha` is NOT a stand-in — it
  // is the content cache of the copy's file (owner, 2026-10-11).
  originSha?: string | null;
  // (For a conflict sibling `sha`/`size`/`mtime` describe its FILE as last
  // measured — trusted while size and mtime are unchanged, re-read
  // otherwise; process_conflicts keeps them current.)
  // CONFLICT SIBLINGS ONLY: the timestamp in the copy's FILE NAME. With
  // deviceLabel it is the copy's identity — the path is built from the
  // pair. Not a modification time (owner, 2026-10-11: `mtime` means the
  // file's modification time everywhere).
  timeLabel?: number | null;
}

export function emptyFileInfo(): FileInfo {
  return {
    path: null,
    size: null,
    mtime: null,
    sha: null,
    blob: null,
    mode: null,
    deviceLabel: null,
  };
}

export type Diff3Result =
  // The resolved side (or the fresh merge product). The drain loop
  // decides push/pull/no-op by comparing its sha to the sides.
  | { kind: "file"; file: FileInfo }
  // A real collision only the user can resolve: the drain registers it
  // as a conflict (STEP1 in the batch loop, a conflict copy in the
  // Vault-step).
  | { kind: "manual-conflict" }
  // §II.1 п.3.a: plugins/<id>/{manifest.json,main.js,styles.css} changed
  // on both sides — the drain decides by the plugin's version
  // (resolvePluginCollision), the newer edit only as a fallback.
  | { kind: "plugin-dispatch" };

export interface Diff3Deps {
  syncStore: SyncStore;
  // Caller-owned hash-on-load trust scope (per-drain) — same
  // ownership rule as everywhere else in Phase 2+.
  verifiedShas: Set<string>;
  // Git Blobs API fetch: bytes, or null when GitHub has no such blob.
  // Throws NetworkError/AuthError — propagated, never swallowed.
  getBlobFromRepo(sha: string): Promise<ArrayBuffer | null>;
  // Layer-2 metadata call for the ONE gap where remote.size is
  // legitimately unknown (rule 7's lazy fetch, §III). null = the path
  // vanished from remote between discovery and now.
  getContentsMetadataAtRef(
    path: string,
    ref: string,
  ): Promise<{ sha: string; size: number } | null>;
  // Settings live-getter: maximum_auto_merge_file_size (rule 4.7).
  maxAutoMergeFileSize(): number;
  // Byte merge seam (§VI.0). "conflict" covers both marker-conflicts
  // and any merge failure (spec: ANY_DIFF3_ERROR → MANUAL_CONFLICT).
  mergeBlobs(
    path: string,
    base: ArrayBuffer,
    ours: ArrayBuffer,
    theirs: ArrayBuffer,
  ): Promise<{ kind: "clean"; merged: ArrayBuffer } | { kind: "conflict" }>;
  computeSha(bytes: ArrayBuffer): Promise<string>;
  // The vault's config folder (vault.configDir) — NOT the literal
  // ".obsidian": Obsidian lets a vault rename it (owner, 2026-10-18: the
  // literal sent a renamed folder's files to MANUAL_CONFLICT).
  configDir: string;
  // Our plugin id — its own `.gitignore` is a constant and stays in the
  // config branch (see takesConfigBranch).
  selfPluginId: string;
  // Told about every AUTOMATIC resolution of a real collision — both
  // sides moved and a rule, not the user, picked the result (owner,
  // 2026-10-24: "the natural course is no conflicts at all", so the
  // drain logs these as WARN). One-sided changes are not collisions and
  // are not reported.
  onAutoResolve?: (path: string, how: AutoResolution) => void;
}

export type AutoResolution =
  | "merged" // 3-way line merge of both sides
  | "newer-local" // config folder: both changed, the local file was newer
  | "newer-remote" // config folder: both changed, the remote file was newer (or no usable mtime)
  | "repository-without-base" // config folder: both created with no base — the repository won
  | "live-beats-delete" // config folder: deleted on one side, edited on the other — the live file won
  | "edit-beats-delete"; // standard rule 4.6.a

// Under the config folder at ANY depth.
function inConfigDir(path: string, configDir: string): boolean {
  return path.startsWith(`${configDir}/`);
}

// `.gitignore` files people write under the config folder:
// <configDir>/.gitignore and <configDir>/plugins/<id>/.gitignore of any
// plugin but ours. They follow the STANDARD rules (owner, 2026-10-24 —
// NEW-DRAIN §II.1 п.3 exception): the config branch's "no base -> the
// repository wins" made a user's rule vanish silently on a device that
// had config sync off. Ours is the plugin's constant, rewritten whole.
const PLUGIN_GITIGNORE = /^plugins\/([^/]+)\/\.gitignore$/;
function isUserGitignoreInConfigDir(path: string, configDir: string, selfPluginId: string): boolean {
  if (!inConfigDir(path, configDir)) return false;
  const rest = path.slice(configDir.length + 1);
  if (rest === ".gitignore") return true;
  const m = PLUGIN_GITIGNORE.exec(rest);
  return m !== null && m[1] !== selfPluginId;
}

// The managed .gitignore files that carry our `# ===== plugin version: … =====`
// lines: <vault>/.gitignore and <configDir>/.gitignore. A difference ONLY
// in those lines is not a conflict (owner, 2026-10-24): the newer wins.
function carriesVersionLines(path: string, configDir: string): boolean {
  return path === ".gitignore" || path === `${configDir}/.gitignore`;
}

// UTF-8 text of each blob, or null when any of them does not round-trip
// (then the version rule simply does not apply — never guess at bytes).
function asTexts(...blobs: ArrayBuffer[]): string[] | null {
  const out: string[] = [];
  for (const b of blobs) {
    const text = utf8RoundTrip(b);
    if (text === null) return null;
    out.push(text);
  }
  return out;
}

// Of two sides whose texts differ only in version lines: the one with the
// higher version (local on a tie).
function newerOf<T>(local: T, remote: T, localText: string, remoteText: string): T {
  const lv = highestVersionIn(localText);
  const rv = highestVersionIn(remoteText);
  if (rv === null) return local;
  if (lv === null) return remote;
  return compareSemver(rv, lv) === 1 ? remote : local;
}

// A blob for a side of the version rule: inline, the sync store, or (for
// the remote) the repository. null when it cannot be had — the rule then
// does not apply and the ordinary outcome stands.
async function blobFor(deps: Diff3Deps, f: FileInfo, fromRepo: boolean): Promise<ArrayBuffer | null> {
  if (f.blob !== null) return f.blob;
  if (f.sha === null) return null;
  const stored = await deps.syncStore.getBlobFromSyncStore(f.sha, deps.verifiedShas);
  if (stored !== null) return stored;
  return fromRepo ? deps.getBlobFromRepo(f.sha) : null;
}

// Does this path take the §II.1 п.3 config branch (no merge, never a
// conflict copy)?
function takesConfigBranch(path: string, configDir: string, selfPluginId: string): boolean {
  return inConfigDir(path, configDir) && !isUserGitignoreInConfigDir(path, configDir, selfPluginId);
}

// <configDir>/plugins/<id>/{manifest.json,main.js,styles.css}
const PLUGIN_CORE_TAIL = /^plugins\/[^/]+\/(manifest\.json|main\.js|styles\.css)$/;
function isPluginCoreFile(path: string, configDir: string): boolean {
  return inConfigDir(path, configDir) && PLUGIN_CORE_TAIL.test(path.slice(configDir.length + 1));
}

// The §II.1 п.3.b branch conditions, named once and used by _diff3
// below AND by needsObsidianMtimeTiebreak at the bottom of this file.
//
// ⚠️ They are functions, not inline expressions, for one reason: the
// 3.b.e fallback needs a remote mtime that only the NETWORK can supply,
// so its precondition has to be answerable from OUTSIDE this decision
// function — and a second, hand-copied version of that precondition is
// precisely the defect this replaced (field log 2026-09-23: Layer 2
// nulls remote.mtime, nothing refilled it for plain .obsidian/ paths,
// and "newest wins" silently degenerated into "remote always wins").
// One definition, two readers.
function isPluginCoreCollision(
  path: string,
  base: FileInfo,
  local: FileInfo,
  remote: FileInfo,
  configDir: string,
): boolean {
  return (
    isPluginCoreFile(path, configDir) &&
    local.sha !== null &&
    remote.sha !== null &&
    // ⚠️ BOTH sides must have MOVED from the base. Existing-and-differing
    // is not a collision — it is what an ordinary one-sided change looks
    // like, and 3.b below already answers those correctly.
    //
    // Field bug, 2026-09-28, one device and one user: a drain pushed two
    // accumulated batches in a row (an older one had been stuck behind an
    // expired token). Batch 1 moved the head; batch 2 read the file at the
    // NEW head — our own bytes from seconds earlier — and this predicate
    // called it a collision, because it never asked whether the remote had
    // moved. The mtime tiebreak then handed the vault the stale build,
    // overwriting the fresh one.
    //
    // The chaining and the rolling base were doing their job: batch 2 read
    // the correct new head, and `tracked.remote` carried our own push. All
    // of that reasoning lives in 3.b — which this seam was jumping in
    // front of. The comment below has claimed "a genuine two-sided
    // collision" since THE SWITCH; the code only checked that both sides
    // EXIST, and "differ" is not "both changed".
    local.sha !== base.sha &&
    remote.sha !== base.sha &&
    // ⚠️ …and with NO base, an absent side is not a side at all. Field
    // bug, 2026-10-05, the owner's fresh vault: the Vault-step hands an
    // absent local file over as DELETED (B.9), the DELETED sentinel is a
    // non-null sha, and so every core file of a plugin that existed ONLY
    // on the server read as "deleted here, present there" — one extra
    // commits-for-path request each and a collision logged that never
    // was. Without a base nobody can have deleted anything: the side
    // that EXISTS wins, through 3.b. With a base, a deletion on either
    // side IS a genuine collision and stays with the version resolver
    // (owner: "Видалення можливе! І локально і віддалено").
    !(
      base.sha === null &&
      (local.mode === DELETED || remote.mode === DELETED)
    )
  );
}

function remoteUnmovedLocalLive(
  base: FileInfo,
  local: FileInfo,
  remote: FileInfo,
): boolean {
  return (remote.sha === null || remote.sha === base.sha) && local.sha !== null;
}

function localUnmovedRemoteLive(
  base: FileInfo,
  local: FileInfo,
  remote: FileInfo,
): boolean {
  return (local.sha === null || local.sha === base.sha) && remote.sha !== null;
}

export async function _diff3(
  deps: Diff3Deps,
  tracked: { base: FileInfo; remote: FileInfo } | null,
  localIn: FileInfo | null,
  // null = empty repo (no branch yet). Legitimate for every sha-only
  // rule; reaching the rule-7 lazy size fetch with it is a caller bug
  // and throws LOUDLY (an empty repo cannot hold remote content).
  headHash: string | null,
): Promise<Diff3Result> {
  // Shallow copies — the DELETED-sentinel substitution and lazy
  // size/blob fills below must never mutate the caller's records.
  const base: FileInfo = { ...(tracked?.base ?? emptyFileInfo()) };
  const remote: FileInfo = { ...(tracked?.remote ?? emptyFileInfo()) };
  const local: FileInfo = { ...(localIn ?? emptyFileInfo()) };

  // Path coherence — a mismatch is a caller bug (COMPARE_WRONG_FILES).
  const paths = [base.path, local.path, remote.path].filter(
    (p): p is string => p !== null,
  );
  if (new Set(paths).size > 1) {
    throw new CompareWrongFilesError(
      `_diff3: sides disagree on path: ${paths.join(" vs ")}`,
    );
  }

  // DELETED sentinel substitution — makes every later rule a pure
  // sha comparison (the "ДОВЕДЕННЯ" block below relies on it).
  if (local.mode === DELETED) local.sha = DELETED_SHA_HASH;
  if (remote.mode === DELETED) remote.sha = DELETED_SHA_HASH;

  // 2.a — base equality rule (covers both-deleted: equal sentinels).
  if (local.sha !== null && remote.sha !== null && local.sha === remote.sha) {
    return { kind: "file", file: local };
  }
  // 2.b — neither side exists → base (null-as-base semantics).
  if (local.sha === null && remote.sha === null) {
    return { kind: "file", file: base };
  }

  const path = base.path ?? local.path ?? remote.path;
  if (path === null) {
    // Unreachable: at least one sha is non-null past 2.b, and a side
    // with content always carries its path.
    throw new CompareWrongFilesError("_diff3: no side carries a path");
  }

  // 2.c — GITKEEP I5c (docs/tasks/GITKEEP.md): the content of a
  // `.gitkeep` means nothing (it is always empty, I4), so a content
  // change on one side never beats a deletion on the other — the
  // deletion wins, silently, in every folder. Without it, the window
  // between a GitHub edit of a `.gitkeep` and our commit that empties it
  // again (record = the server's non-empty sha, disk empty) turned a
  // folder deleted on GitHub into one kept alive by our marker alone,
  // and a folder the user deleted came back. Only with a LIVE base: a
  // re-creation after a deleted (or absent) base is a real folder
  // re-creation and takes the ordinary rules.
  if (
    isGitkeep(path) &&
    base.sha !== null &&
    base.mode !== DELETED &&
    base.sha !== DELETED_SHA_HASH
  ) {
    if (remote.mode === DELETED) return { kind: "file", file: remote };
    if (local.mode === DELETED) return { kind: "file", file: local };
  }

  // ── §II.1 п.3 — the .obsidian/ special branch ───────────────────
  if (takesConfigBranch(path, deps.configDir, deps.selfPluginId)) {
    if (isPluginCoreCollision(path, base, local, remote, deps.configDir)) {
      // 3.a — plugin core files route to their own rules
      // (SYNC2-PLUGIN-UPDATE-COMPAT). ⚠️ NARROWED at THE SWITCH gate
      // (2026-08-31, gate finding): the seam fires ONLY on a genuine
      // two-sided collision (both exist, differ — equality returned
      // at 2.a). One-sided cases (new plugin file, deletion, plain
      // pull/push) are ordinary 3.b traffic — the old wide seam made
      // drainOnce skip them, so plugin files never synced AT ALL
      // (integration I2). The drain decides the dispatch by the plugin's
      // version (resolvePluginCollision, §28), pickNewestForObsidian only
      // when the versions are equal or unreadable.
      return { kind: "plugin-dispatch" };
    }
    // 3.b — MANUAL_CONFLICT never happens here; every collision
    // resolves silently. (The .gitignore files people write never reach
    // this branch — see takesConfigBranch.) No separate base=null case needed: when
    // base.sha==null, (remote.sha == base.sha) narrows to
    // (remote.sha == null) by itself.
    if (remoteUnmovedLocalLive(base, local, remote)) {
      return { kind: "file", file: local }; // 3.b.1.a / 3.b.2.a
    }
    if (localUnmovedRemoteLive(base, local, remote)) {
      return { kind: "file", file: remote }; // 3.b.1.b / 3.b.2.b
    }
    // 3.b.0 — NO record (base=null) and one side ABSENT: not a collision
    // but a one-sided move, exactly as 4.1.c/d in the standard branch
    // (owner, 2026-10-28). Field: the drain removed a plugin's files (gone
    // from the repo) together with their records; when another device put
    // the same files back, each one landed in the delete-vs-edit rule
    // below and logged WARN "Conflict resolved automatically …
    // live-beats-delete" for files this device never deleted itself.
    if (base.sha === null && local.mode === DELETED) {
      return { kind: "file", file: remote };
    }
    if (base.sha === null && remote.mode === DELETED) {
      return { kind: "file", file: local };
    }
    // Real collision, delete-vs-edit → the LIVE side wins, mtime not
    // consulted (3.b.*.c/d) — deliberately NO 4.6.b asymmetry here.
    if (local.mode === DELETED) {
      deps.onAutoResolve?.(path, "live-beats-delete");
      return { kind: "file", file: remote };
    }
    if (remote.mode === DELETED) {
      deps.onAutoResolve?.(path, "live-beats-delete");
      return { kind: "file", file: local };
    }
    // 3.b.1.e with NO record to compare against (base=null — both sides
    // created the file on their own, e.g. a NEW device's default config on
    // its first Sync) → the REPOSITORY wins (owner, 2026-10-10). The
    // newer-mtime rule handed it to the freshly created local defaults: a
    // new phone vault overwrote the repo's .obsidian/core-plugins.json.
    // A new device adopts the vault's settings; it does not impose its own.
    if (base.sha === null) {
      deps.onAutoResolve?.(path, "repository-without-base");
      return { kind: "file", file: remote };
    }
    // 3.b.*.e — THE ONLY place in the whole algorithm where mtimes
    // are compared ("зроблено СВІДОМО"). Fallback semantics (owner):
    // ambiguity → remote wins. local.mtime==0 (legacy batch, stat
    // null) and remote.mtime==null (§II.12 tree-fallback) must BOTH
    // land in the remote branch — hence the explicit null guard: a
    // bare `>` would coerce null to 0 in JS and hand `5 > null` to
    // local, silently inverting the owner's fallback rule.
    const winner = pickNewestForObsidian(local, remote);
    deps.onAutoResolve?.(path, winner === local ? "newer-local" : "newer-remote");
    return { kind: "file", file: winner };
  }

  // ── §II.1 п.4 — standard resolution ─────────────────────────────
  if (base.sha === null) {
    // A local DELETION is not "the local side has the file" (2026-11-17):
    // with no base and no remote change, neither side has it — it falls
    // to 4.1.d, nothing to send. Sent, it was a tree deletion of a path
    // GitHub never had: 422 BadObjectState, every sync.
    if (local.sha !== null && local.mode !== DELETED && remote.sha === null) {
      return { kind: "file", file: local }; // 4.1.a
    }
    if (local.sha === null && remote.sha !== null) {
      return { kind: "file", file: remote }; // 4.1.b
    }
    if (remote.mode === DELETED) return { kind: "file", file: local }; // 4.1.c
    if (local.mode === DELETED) return { kind: "file", file: remote }; // 4.1.d
    // 4.2 — both created the same path independently with different
    // content; without a base there is nothing to merge against.
    // ...unless they differ ONLY in our version lines (owner, 2026-10-24):
    // a device on an older build that switches config sync on has no base
    // for <configDir>/.gitignore, and must not get a conflict copy for the
    // version alone.
    if (carriesVersionLines(path, deps.configDir)) {
      const lb = await blobFor(deps, local, false);
      const rb = await blobFor(deps, remote, true);
      const texts = lb !== null && rb !== null ? asTexts(lb, rb) : null;
      if (texts !== null && withoutVersionLines(texts[0]) === withoutVersionLines(texts[1])) {
        return { kind: "file", file: newerOf(local, remote, texts[0], texts[1]) };
      }
    }
    return { kind: "manual-conflict" };
  }

  // base != null. Rules 3/4 return the side VERBATIM — normative, see
  // the header comment (sha stability under EOL normalisation).
  if (
    remote.sha !== null &&
    local.sha === base.sha &&
    remote.sha !== base.sha
  ) {
    return { kind: "file", file: remote }; // 4.3 — clean pull
  }
  if (
    local.sha !== null &&
    local.sha !== base.sha &&
    remote.sha === base.sha
  ) {
    return { kind: "file", file: local }; // 4.4 — clean push
  }
  if (local.sha !== null && local.sha !== base.sha && remote.sha === null) {
    return { kind: "file", file: local }; // 4.5.a — null-as-base
  }
  if (local.sha === null && remote.sha !== null && remote.sha !== base.sha) {
    return { kind: "file", file: remote }; // 4.5.b — null-as-base
  }
  // 4.5.c / 4.5.d — one side null-as-base, the other UNCHANGED: nothing
  // moved, the answer is base's value. Field bug 2026-10-05: without
  // these the pair fell through every rule to the merge path — 4.5.c
  // fetched a blob for a null sha (the canonical write-back produced a
  // batch entry equal to its own baseline while Layer 2 had confirmed the
  // remote unchanged), 4.5.d hit the rules-1-6 assert. The .obsidian/
  // branch had exactly this pair since 2026-08-28 (3.b.*.a/b via the
  // "unmoved" helpers); the standard branch never got it. A null local
  // is NOT a deletion here — callers pass DELETED for that (B.9) — and
  // remote equals base, so 4.5.d resurrects nothing.
  if (local.sha === base.sha && remote.sha === null) {
    return { kind: "file", file: local }; // 4.5.c
  }
  if (local.sha === null && remote.sha === base.sha) {
    return { kind: "file", file: remote }; // 4.5.d
  }
  if (local.sha !== base.sha && remote.mode === DELETED) {
    deps.onAutoResolve?.(path, "edit-beats-delete");
    return { kind: "file", file: local }; // 4.6.a — edit beats delete
  }
  if (remote.sha !== base.sha && local.mode === DELETED) {
    // 4.6.b — the deliberate ASYMMETRY of 4.6.a: a locally-deleted,
    // remotely-edited file is only resolvable by a human.
    return { kind: "manual-conflict" };
  }

  // ДОВЕДЕННЯ (§III): no side can be DELETED here — every DELETED
  // combination already returned in rules 2.a/4.3/4.4/4.6. So both
  // sides are ordinary files, and an ordinary local always has a size
  // (batch metafile / live stat). A violation is a bug in the rules
  // above, not a data condition.
  if (local.size === null) {
    throw new CompareWrongFilesError(
      `_diff3: local.size missing past rule 6 for ${path} — rules 1-6 bug`,
    );
  }

  // Rule 7's ONE legitimate size gap (§III): the path changed only on
  // remote (no batch entry → Layer 2 never ran) while the user edited
  // it in the vault uncommitted → Vault-step lands here with
  // remote.size == null. LAZY fetch — pay the network only for an
  // actual divergence, never per changed remote file.
  if (remote.size === null) {
    // Free first (MASTER-PLAN free-size inventory): the bytes may
    // already be in hand, or the blob may already sit in the
    // content-addressed store from pull-folding / a previous drain /
    // a Layer-2 inline fetch. Either way the size costs nothing and
    // the ~300 ms round-trip below is skipped — on exactly the paths
    // where a conflict already lives.
    // PREFERENCE ORDER (owner, 2026-08-31): in-memory bytes FIRST —
    // they are already hash-proven (getBlobFromSyncStore verifies on
    // load; a freshly fetched/merged blob is the content by
    // construction), so `byteLength` is not just free but STRONGER
    // than any stat: it cannot be wrong. The store's stat is the
    // weaker second choice (it trusts the file name, see
    // SyncStore.sizeOf), and the network is the last resort.
    if (remote.blob !== null) {
      remote.size = remote.blob.byteLength;
    } else if (remote.sha !== null) {
      const stored = await deps.syncStore.sizeOf(remote.sha);
      if (stored !== null) remote.size = stored;
    }
  }
  if (remote.size === null) {
    if (headHash === null) {
      // Unreachable-but-loud (advisor 2026-08-30): an empty repo has
      // no remote content, so no side can need a live size fetch —
      // a null ref here means the caller fed inconsistent sides, and
      // a garbage URL would fail silently where this fails loudly.
      throw new CompareWrongFilesError(
        `_diff3: rule-7 size fetch for ${path} with no head ref — caller bug`,
      );
    }
    const live = await deps.getContentsMetadataAtRef(path, headHash);
    if (live === null) {
      // Vanished from remote between discovery and now.
      throw new RemoteFileNotInRepoError(
        `_diff3: ${path} disappeared from remote before the size fetch`,
      );
    }
    remote.size = live.size;
  }
  // 4.7 — the size gate. maximum_auto_merge_file_size = 0 disables
  // diff3 entirely: every differing pair becomes a manual conflict.
  if (deps.maxAutoMergeFileSize() < Math.max(local.size, remote.size)) {
    return { kind: "manual-conflict" };
  }

  // ── blob acquisition (§II.9 semantics throughout) ───────────────
  if (local.blob === null) {
    local.blob = await deps.syncStore.getBlobFromSyncStore(
      local.sha!,
      deps.verifiedShas,
    );
    if (local.blob === null) {
      throw new LocalFileNotFoundError(
        `_diff3: local blob for ${path} (${local.sha}) not found in sync_store`,
      );
    }
  }
  if (remote.blob === null) {
    remote.blob = await deps.syncStore.getBlobFromSyncStore(
      remote.sha!,
      deps.verifiedShas,
    );
    if (remote.blob === null) {
      remote.blob = await deps.getBlobFromRepo(remote.sha!);
      if (remote.blob === null) {
        throw new RemoteFileNotInRepoError(
          `_diff3: remote blob for ${path} (${remote.sha}) missing from repo`,
        );
      }
      if (!(await deps.syncStore.existInSyncStore(remote.sha!))) {
        await deps.syncStore.saveBlobToSyncStore(remote.sha!, remote.blob);
      }
    }
  }
  if (base.blob === null) {
    base.blob = await deps.syncStore.getBlobFromSyncStore(
      base.sha!,
      deps.verifiedShas,
    );
    if (base.blob === null) {
      base.blob = await deps.getBlobFromRepo(base.sha!);
      if (base.blob === null) {
        throw new BaseFileNotInRepoError(
          `_diff3: base blob for ${path} (${base.sha}) missing from repo`,
        );
      }
      if (!(await deps.syncStore.existInSyncStore(base.sha!))) {
        await deps.syncStore.saveBlobToSyncStore(base.sha!, base.blob);
      }
    }
  }

  // Our version lines are compared and merged as ONE placeholder, and the
  // result gets the highest version of the two sides (owner, 2026-10-24):
  // two devices that bumped to different versions are not in conflict
  // over that line, and sides that differ only there need no merge.
  const versioned = carriesVersionLines(path, deps.configDir)
    ? asTexts(base.blob, local.blob, remote.blob)
    : null;
  const highest = versioned === null ? null : highestVersionIn(versioned[1], versioned[2]);
  if (versioned !== null && highest !== null) {
    if (withoutVersionLines(versioned[1]) === withoutVersionLines(versioned[2])) {
      return { kind: "file", file: newerOf(local, remote, versioned[1], versioned[2]) };
    }
  }

  // ── the actual 3-way merge (spec: ANY_DIFF3_ERROR → conflict) ───
  let merged: ArrayBuffer;
  try {
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
    const outcome =
      versioned !== null && highest !== null
        ? await deps.mergeBlobs(
            path,
            enc(withoutVersionLines(versioned[0])),
            enc(withoutVersionLines(versioned[1])),
            enc(withoutVersionLines(versioned[2])),
          )
        : await deps.mergeBlobs(path, base.blob, local.blob, remote.blob);
    if (outcome.kind === "conflict") return { kind: "manual-conflict" };
    merged =
      versioned !== null && highest !== null
        ? enc(restampVersionLines(new TextDecoder().decode(outcome.merged), highest))
        : outcome.merged;
  } catch (err) {
    // "Cancel sync" stopped the merge (field 2026-10-30): that is the
    // user leaving, not a merge that failed — it must end the drain as a
    // cancel. Turned into a conflict it would leave a conflict copy the
    // user never caused.
    if (err instanceof CancelledError) throw err;
    return { kind: "manual-conflict" };
  }

  const mergedSha = await deps.computeSha(merged);
  const mergedFile: FileInfo = {
    path,
    size: merged.byteLength,
    mtime: null, // not committed, not written to the vault yet (§II.6)
    sha: mergedSha,
    blob: merged,
    mode: "",
    deviceLabel: null,
  };
  if (!(await deps.syncStore.existInSyncStore(mergedSha))) {
    await deps.syncStore.saveBlobToSyncStore(mergedSha, merged);
  }
  deps.onAutoResolve?.(path, "merged");
  return { kind: "file", file: mergedFile };
}

// §II.1 п.3.b.e — the ONE place mtimes are compared. Shared by the
// 3.b fallback above and the drain's INTERIM plugin-dispatch
// resolution (gate decision 2026-08-31): newest wins, ambiguity
// (either mtime null/0-legacy) → remote — with the explicit null
// guard, because a bare `>` would coerce `5 > null` to local and
// silently invert the owner's fallback rule.
// Would _diff3 resolve this path by the 3.b.e mtime tiebreak?
//
// The caller needs this BEFORE calling _diff3, because _diff3 decides
// 3.b.e internally and cannot fetch a mtime: reaching the tiebreak with
// `remote.mtime === null` is not a fallback, it is a silent inversion —
// the null guard in pickNewestForObsidian hands EVERY such path to
// remote, so the documented "newest wins" never runs at all.
//
// That is exactly what the field log of 2026-09-23 showed: Layer 2
// (§II.13) replaces the remote half wholesale and nulls its mtime by
// design, and for plain `.obsidian/` paths nothing put it back. The
// plugin-core seam already had this lazy fill (gate finding E4, which
// names the degeneration in so many words) — 3.b.e simply never got
// the same treatment.
//
// Mirrors _diff3's early returns in order, on the SAME normalised
// values (DELETED → sentinel sha). `plugin-dispatch` answers false: it
// needs a mtime too, but the drain resolves that verdict itself and
// fills it there.
export function needsObsidianMtimeTiebreak(
  tracked: { base: FileInfo; remote: FileInfo } | null,
  localIn: FileInfo | null,
  configDir: string,
  selfPluginId: string,
): boolean {
  const base: FileInfo = { ...(tracked?.base ?? emptyFileInfo()) };
  const remote: FileInfo = { ...(tracked?.remote ?? emptyFileInfo()) };
  const local: FileInfo = { ...(localIn ?? emptyFileInfo()) };
  if (local.mode === DELETED) local.sha = DELETED_SHA_HASH;
  if (remote.mode === DELETED) remote.sha = DELETED_SHA_HASH;

  const path = base.path ?? local.path ?? remote.path;
  if (path === null || !takesConfigBranch(path, configDir, selfPluginId)) return false;
  // 2.a / 2.b — decided before the .obsidian branch is entered.
  if (local.sha !== null && remote.sha !== null && local.sha === remote.sha) {
    return false;
  }
  if (local.sha === null && remote.sha === null) return false;
  if (isPluginCoreCollision(path, base, local, remote, configDir)) return false; // 3.a
  if (remoteUnmovedLocalLive(base, local, remote)) return false; // 3.b.1.a
  if (localUnmovedRemoteLive(base, local, remote)) return false; // 3.b.1.b
  // delete-vs-edit (3.b.*.c/d) — the LIVE side wins, no mtime involved.
  if (local.mode === DELETED || remote.mode === DELETED) return false;
  // base=null → the repository wins, no mtime involved (owner, 2026-10-10).
  if (base.sha === null) return false;
  return true; // 3.b.*.e
}

export function pickNewestForObsidian(
  local: FileInfo,
  remote: FileInfo,
): FileInfo {
  const localWins =
    remote.mtime !== null && local.mtime !== null && local.mtime > remote.mtime;
  return localWins ? local : remote;
}

// ── The mergeBlobs seam (ONE body, two wirings) ─────────────────────
//
// Everything a `Diff3Deps["mergeBlobs"]` does APART from the merge
// itself: the text-extension gate, the UTF-8 round-trip gate, and the
// encode-back. The three-way merge is the only parameter, because it
// is the only thing the two wirings disagree about.
//
// It was two hand-written copies until 2026-10-02, and the duplication
// was never benign: the copies differ by one `await`, so any change to
// a GATE had to be made twice, and a miss would be a silent divergence
// between what the tests merge and what the field merges — the one
// place where that is most expensive.
//
// THE GATES, and why each exists:
//
//   • TEXT EXTENSION — a line-based merge of binary content is not a
//     merge, it is corruption. No bytes are even read.
//   • UTF-8 ROUND-TRIP (same rule as §II.15's inline gate) — if
//     decoding and re-encoding ANY of the three inputs changes its
//     bytes, the file is not the UTF-8 its extension claims (the
//     cp1251 `.csv` class). Merging it would write back a decoded
//     approximation and silently destroy the original encoding, so the
//     answer is `conflict`: the user sees it and decides.
//
// ⚠️ BOTH GATES FAIL TOWARD `conflict`, never toward a merge. A
// conflict costs the user one decision; a wrong clean merge costs them
// content, and they may not notice for weeks.
//
// The round-trip gate stays on THIS side of the worker boundary on
// purpose: it is a decode+encode pass the transfer would pay for
// anyway, and it decides whether to call the worker at all.
function makeMergeBlobs(
  mergeTextFn: (
    ours: string,
    base: string,
    theirs: string,
  ) => MergeOutcome | Promise<MergeOutcome>,
): Diff3Deps["mergeBlobs"] {
  return async (path, base, ours, theirs) => {
    if (!hasTextExtension(path)) return { kind: "conflict" };
    const baseText = utf8RoundTrip(base);
    const oursText = utf8RoundTrip(ours);
    const theirsText = utf8RoundTrip(theirs);
    if (baseText === null || oursText === null || theirsText === null) {
      return { kind: "conflict" };
    }
    // ⚠️ ARGUMENT ORDER (ours, base, theirs) — node-diff3's own, and
    // NOT the (base, ours, theirs) of the signature above. Swapping
    // the outer pair still merges, still passes a parity check, and
    // quietly picks the wrong side on every one-sided change.
    const outcome = await mergeTextFn(oursText, baseText, theirsText);
    if (outcome.kind === "conflict") return { kind: "conflict" };
    const encoded = new TextEncoder().encode(outcome.content);
    return {
      kind: "clean",
      merged: encoded.buffer.slice(
        encoded.byteOffset,
        encoded.byteOffset + encoded.byteLength,
      ) as ArrayBuffer,
    };
  };
}

// ⚠️ TEST-ONLY WIRING — §VI.0 forbids running diff3 on the main
// thread in production, and `tests/architecture-boundaries.test.ts`
// enforces that nothing under `src/` imports this name. It exists so
// the unit suite (§VIII A.27-29, the bug-59 EOL cases) exercises the
// REAL mergeText rather than a stub, with no worker to stand up.
export const mergeBlobsWithMainThreadDiff3: Diff3Deps["mergeBlobs"] =
  makeMergeBlobs(mergeText);

// The production wiring (Phase 5.5 step 2b): the merge routes through
// the worker orchestra — WorkerClient.mergeText, CPU pool above its
// size threshold, inline fallback below it. Both of those run the SAME
// node-diff3 call as `mergeText`, which is what makes the two wirings
// above and below one function in behaviour as well as in code.
export function makeWorkerMergeBlobs(worker: {
  mergeText(ours: string, base: string, theirs: string): Promise<MergeOutcome>;
}): Diff3Deps["mergeBlobs"] {
  return makeMergeBlobs((ours, base, theirs) =>
    worker.mergeText(ours, base, theirs),
  );
}
