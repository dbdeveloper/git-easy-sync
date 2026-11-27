// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import { normalizePath, TFile, Vault } from "obsidian";
import { calculateGitBlobSHA } from "../utils";
import type FileBaselinesStore from "./file-baselines";
import { safeRename } from "./cross-platform";
import { enterAtomicWrite, leaveAtomicWrite, refuseIfRetired } from "./live-drains";

// Atomic-with-backup write of a vault file. Crash-safe sequence:
//
//   1. writeBinary(<path>.ges-tmp, newBytes)
//   2. if exists(<path>): rename(<path>, <path>.ges-bak)
//   3. rename(<path>.ges-tmp, <path>)
//   4. remove(<path>.ges-bak)
//
// A crash between 3 and 4 leaves both files; the recovery sweep on the
// next start compares the file with its baseline to decide which one
// stays — or, for a person's save (`finishAfterStop`), with the sha its
// marker carries, so the save is finished rather than undone. See AtomicWriteRecovery below. (Step 4 was once a caller's
// afterCommit hook — recordSync — between 3 and 5; no caller has passed
// one since THE SWITCH, and it was removed 2026-11-25.)
//
// Files involved are always within the same vault directory, so the
// renames are POSIX-atomic on the underlying filesystem. ConflictStore
// uses the same primitive at `conflict-store.ts:persistRecord`.

export const SYNC_TMP_SUFFIX = ".ges-tmp";
export const SYNC_BAK_SUFFIX = ".ges-bak";

// Stage 7 modify-in-place marker. Zero-byte file in the same
// folder as the target. Format:
//
//   `.<filename-with-ext>.ges-tmp.`
//
// Examples:
//   `notes/folder/note.md`   → `notes/folder/.note.md.ges-tmp.`
//   `.obsidian/.gitignore`    → `.obsidian/..gitignore.ges-tmp.`
//
// Two distinguishing signals:
//   - LEADING dot — file is invisible in Obsidian's file
//     explorer (which hides dotfiles by default).
//   - TRAILING dot — makes the marker syntactically distinct
//     from the existing staging-file shape `.eslintrc.json.ges-tmp`
//     (no trailing dot). The existing `parseStagingPath` /
//     `findCandidates` recognisers won't claim a marker as a
//     staging file because both forms it checks (`<stem>.ges-tmp.<ext>`
//     and `<file>.ges-tmp`) require NO trailing dot after
//     `.ges-tmp`.
//
// Semantics: the marker's PRESENCE is the signal. Empty bytes
// intentionally; the actual rollback bytes live in the matching
// `.ges-bak` sibling (existing convention). Recovery:
//   - marker present, bak present → restore in-place via
//     modifyBinary (rollback to pre-modify state).
//   - marker present, bak missing → defensive cleanup of marker.
//   - marker missing, bak present → existing
//     snapshot-SHA-based recovery handles the orphan bak.
//
// Cross-platform note: trailing dot in filenames is supported by
// POSIX (Linux, macOS, iOS APFS, Android ext4). Windows strips
// trailing dots in the WinAPI layer; Obsidian on Windows desktop
// would silently drop the trailing dot and we'd lose the
// disambiguation. Acceptable tradeoff for the rework — the
// target user is Capacitor mobile + macOS/Linux desktop where
// trailing dots work cleanly.
export const SYNC_MOD_MARKER_SUFFIX = ".ges-tmp.";

// A file the rename strategy was caught writing: the old one already moved
// to its .ges-bak, the new one not yet renamed in — only the backup is on
// disk. Put it back (chapter 6 Q4, owner 2026-11-23). Run at the very top of
// initSync2, before any store reads these files: a store that loaded one
// then saw it EMPTY, and the self-update settle wrote a baseline bucket back
// with only its own rows — the others were lost. Scope: the given files and
// the files directly in the given folders; only "target missing, backup
// present". Everything else (both present, any .ges-tmp, every other path)
// stays for AtomicWriteRecovery.sweep, which runs later. Returns the paths
// put back.
export async function restoreMissingFromBackup(
  vault: Vault,
  scope: { dirs: string[]; files: string[] },
): Promise<string[]> {
  const candidates = new Set(scope.files.map((f) => normalizePath(f)));
  for (const dir of scope.dirs) {
    try {
      if (!(await vault.adapter.exists(dir))) continue;
      for (const file of (await vault.adapter.list(dir)).files) {
        const parsed = parseStagingPath(file);
        // Only backups name a candidate (an I/O shortcut — the check below
        // asks for the backup again anyway).
        if (parsed?.which === "bak") candidates.add(normalizePath(parsed.finalPath));
      }
    } catch {
      // unreadable folder: the sweep tries again later
    }
  }
  const restored: string[] = [];
  for (const target of candidates) {
    const bak = stagingPathFor(target, "bak");
    try {
      if (!(await vault.adapter.exists(bak))) continue;
      if (await vault.adapter.exists(target)) continue; // both: the sweep decides
      await vault.adapter.rename(bak, target);
      restored.push(target);
    } catch {
      // best-effort: the sweep tries again later
    }
  }
  return restored;
}

// modifyMarkerPathFor: returns the modify-in-place marker path
// for a given target. Same folder, dot-prefixed basename,
// `.ges-tmp.` suffix.
export function modifyMarkerPathFor(targetPath: string): string {
  const slashIdx = targetPath.lastIndexOf("/");
  const dir = slashIdx >= 0 ? targetPath.slice(0, slashIdx + 1) : "";
  const basename = slashIdx >= 0 ? targetPath.slice(slashIdx + 1) : targetPath;
  return `${dir}.${basename}${SYNC_MOD_MARKER_SUFFIX}`;
}

// Inverse of modifyMarkerPathFor. Recognises a marker by its
// shape — basename starts with `.`, ends with `.ges-tmp.` (literal
// trailing dot), middle slice non-empty.
//
// The rename strategy writes this same marker only for a person's save
// (`finishAfterStop`, owner 2026-11-27): there it proves the new bytes, so
// the sweep keeps a target that hashes to it instead of putting the backup
// back. For the engine's own rename-way writes the `.ges-bak` alone signals
// "rename in progress", and the baseline decides.
export function parseModifyMarkerPath(markerPath: string): string | null {
  if (!markerPath.endsWith(SYNC_MOD_MARKER_SUFFIX)) return null;
  const slashIdx = markerPath.lastIndexOf("/");
  const dir = slashIdx >= 0 ? markerPath.slice(0, slashIdx + 1) : "";
  const basename = slashIdx >= 0 ? markerPath.slice(slashIdx + 1) : markerPath;
  if (!basename.startsWith(".")) return null;
  // strip leading dot and trailing .ges-tmp.
  const inner = basename.slice(1, -SYNC_MOD_MARKER_SUFFIX.length);
  if (inner.length === 0) return null;
  return `${dir}${inner}`;
}

// Computes the staging path for a target file by inserting `.ges-bak`
// (or `.ges-tmp` if `which="tmp"`) BEFORE the file extension instead
// of appending after it. This preserves the original extension's
// visibility in Obsidian's file explorer (a `.md.ges-bak` file is
// hidden under "Show all file types: false" but a `note.ges-bak.md`
// is still indexed as markdown).
//
// See docs/PSEUDO-MERGE-MODE.md §9.2 for the naming convention.
// Examples:
//   - "Folder/note.md"                  → "Folder/note.ges-bak.md"
//   - "Plugins/foo/manifest.json"       → "Plugins/foo/manifest.ges-bak.json"
//   - ".gitignore"                      → ".gitignore.ges-bak"
//   - "README" (no ext)                 → "README.ges-bak"
//   - ".obsidian/.gitignore"            → ".obsidian/.gitignore.ges-bak"
//   - "note.conflict-from-Phone-X.md"   → "note.conflict-from-Phone-X.ges-bak.md"
//   - "file.tar.gz"                     → "file.tar.ges-bak.gz"  (uses LAST extension)
//
// Hidden + extensionless files append the suffix (no extension to
// insert before). Files like ".gitignore" or "README" can't be
// extensioned without becoming a different filename shape, so the
// suffix appends.
export function stagingPathFor(
  finalPath: string,
  which: "bak" | "tmp" = "bak",
): string {
  const suffix = which === "tmp" ? SYNC_TMP_SUFFIX : SYNC_BAK_SUFFIX;
  const slashIdx = finalPath.lastIndexOf("/");
  const dotIdx = finalPath.lastIndexOf(".");

  // Conditions that mean "no extension to insert before":
  //   - dotIdx < 0 → no dot at all (e.g., "README", "Folder/Makefile")
  //   - dotIdx <= slashIdx → the only dot is in a directory segment
  //     above the file, not in the filename itself
  //   - dotIdx === slashIdx + 1 → the dot is the leading character of
  //     the filename (hidden file like ".gitignore")
  if (dotIdx < 0 || dotIdx <= slashIdx || dotIdx === slashIdx + 1) {
    return finalPath + suffix;
  }

  // Normal file with extension. Insert suffix before the LAST extension.
  const stem = finalPath.slice(0, dotIdx);
  const ext = finalPath.slice(dotIdx);
  return stem + suffix + ext;
}

// Inverse of stagingPathFor: tries to recognize `stagingPath` as a
// `.ges-bak` / `.ges-tmp` staging file and returns its target final
// path. Returns null if `stagingPath` doesn't match the staging shape
// (regular user file). Used by AtomicWriteRecovery.sweep when walking
// the vault for orphan staging entries — we can't determine "is this
// a staging file?" by suffix alone because the pre-suffix form
// (`note.ges-bak.md`) doesn't end in `.ges-bak`.
//
// Recognition logic:
//   1. Pre-suffix form: `<stem>.ges-bak.<ext>` — look for the literal
//      `.ges-bak.` infix in the filename portion (after the last
//      slash). The portion after the infix is a single extension
//      segment with no further slashes.
//   2. Suffix form: `<file>.ges-bak` — filename ends in `.ges-bak`
//      with no further extension (hidden file or extensionless).
// Both forms reconstruct the final path by removing the suffix.
export function parseStagingPath(
  stagingPath: string,
): { finalPath: string; which: "bak" | "tmp" } | null {
  const candidates: Array<{ suffix: string; which: "bak" | "tmp" }> = [
    { suffix: SYNC_BAK_SUFFIX, which: "bak" },
    { suffix: SYNC_TMP_SUFFIX, which: "tmp" },
  ];
  const slashIdx = stagingPath.lastIndexOf("/");
  const fileStart = slashIdx + 1;
  for (const { suffix, which } of candidates) {
    // Pre-suffix form: look for the LAST `.ges-bak.` inside the
    // filename portion. The matched position must be > fileStart
    // (don't allow zero-length stem) and the segment after must
    // contain no `/` AND at least one character.
    const infix = `${suffix}.`;
    const infixIdx = stagingPath.lastIndexOf(infix);
    if (infixIdx > fileStart) {
      const afterStart = infixIdx + infix.length;
      const after = stagingPath.slice(afterStart);
      if (after.length > 0 && !after.includes("/")) {
        const finalPath =
          stagingPath.slice(0, infixIdx) + stagingPath.slice(infixIdx + suffix.length);
        return { finalPath, which };
      }
    }
    // Suffix form: filename ends in `.ges-bak` (no extension after).
    if (
      stagingPath.endsWith(suffix) &&
      stagingPath.length > fileStart + suffix.length
    ) {
      const finalPath = stagingPath.slice(0, -suffix.length);
      return { finalPath, which };
    }
  }
  return null;
}

// TODO(perf) diagnostic — atomicWriteFile has no logger of its own (it's a low-level engine
// helper called from many places). This module-level sink bridges per-write step timing to
// the file log; main.ts wires it to logger.info at onload. Fires only for SLOW writes
// (totalMs ≥ AW_PERF_LOG_MS), so normal small writes stay silent. Pins where a large-file
// write blocks (staging I/O vs Obsidian's modifyBinary re-index). Keep until the large-file
// write path is understood/fixed.
export interface AtomicWritePerf {
  path: string;
  bytes: number;
  strategy: "modify" | "rename";
  stageMs: number;
  modifyMs: number;
  restMs: number;
  totalMs: number;
}
let awPerfSink: ((p: AtomicWritePerf) => void) | null = null;
export function setAtomicWritePerfSink(fn: ((p: AtomicWritePerf) => void) | null): void {
  awPerfSink = fn;
}
const AW_PERF_LOG_MS = 200;

// The modifyBinary fast-path (below) preserves an open editor's cursor/scroll, but on a
// LARGE file Obsidian's modifyBinary re-reads + re-renders/re-indexes the open MarkdownView
// SYNCHRONOUSLY and spins for minutes with "File system operation timed out" retries
// (device: 693 KB → 28 s, 1.1 MB → 112 s — superlinear). Above this size the cursor
// preservation is not worth that freeze, so we fall through to the rename strategy: it
// writes the new bytes to a `.ges-tmp` (NOT into the open file) then renames it over the
// target — the open view reloads (losing cursor) but there is no modifyBinary storm. Normal
// notes (< 256 KB) keep the editor-friendly fast path.
// Exported so exit-commit.ts's promoteInPlace (commit7Step's in-place promote — the SAME
// modifyBinary path in another function) uses the identical threshold. ONE source of truth.
export const MODIFY_IN_PLACE_MAX_BYTES = 262_144;

// View-preserve hook — the ONE place windows are touched. Registered by main.ts with
// app.workspace. atomicWriteFile/promoteInPlace make ONE size decision:
//   - SMALL existing file → modifyBinary in place → the open tab is UNTOUCHED (cursor kept,
//     no flash), and the hook is NEVER invoked.
//   - LARGE existing file OR new file → the rename strategy, RUN THROUGH this hook: it closes
//     any tab showing `path` BEFORE the rename (so the rename's "file vanished" can't leave a
//     dead/frozen tab), then reopens it fresh + cursor after.
// This is what makes a background sync-pull into a file you're reading safe: small updates
// land in place; a large one blinks the tab closed→reopen instead of freezing or vanishing.
// null → passthrough (headless / unit tests / nothing open).
export type ViewPreserveHook = (path: string, write: () => Promise<void>) => Promise<void>;
let viewPreserveHook: ViewPreserveHook | null = null;
export function setViewPreserveHook(h: ViewPreserveHook | null): void {
  viewPreserveHook = h;
}
export function withViewPreserve(path: string, write: () => Promise<void>): Promise<void> {
  return viewPreserveHook ? viewPreserveHook(path, write) : write();
}

// `finishAfterStop` — for a save the PERSON made (owner, 2026-11-27, chapter
// 6): the rename way then carries the in-place way's marker, so a stop after
// the new file is in place is finished at the next start, not undone. Without
// it, the sweep keeps a rename-way file only when it matches its baseline —
// right for what the engine writes from an agreed version (the drain redoes
// an undone write), wrong for a person's save, which nothing would redo.
export async function atomicWriteFile(
  vault: Vault,
  path: string,
  bytes: ArrayBuffer,
  opts: { finishAfterStop?: boolean } = {},
): Promise<void> {
  // Two plugin copies (chapter 6; owner, 2026-11-27): a retired copy starts
  // no write, and a write in flight is counted so the new copy's start
  // waits for it (live-drains.ts). Checked once, here: a write already
  // started finishes whole.
  refuseIfRetired();
  enterAtomicWrite();
  try {
    await writeAtomically(vault, path, bytes, opts);
  } finally {
    leaveAtomicWrite();
  }
}

async function writeAtomically(
  vault: Vault,
  path: string,
  bytes: ArrayBuffer,
  opts: { finishAfterStop?: boolean },
): Promise<void> {
  // Editor-friendly fast path: when the target file already exists
  // in the vault (TFile present) and the runtime exposes the
  // Obsidian-idiomatic vault.modifyBinary API, write in place. This
  // crucially preserves any open MarkdownView's cursor + scroll
  // position — the rename strategy below would otherwise close the
  // view because Obsidian sees the rename as "the file at this path
  // disappeared". The atomic-rename safety only matters for creating
  // brand-new files; for modify-in-place, `modifyBinary` is what
  // Obsidian's own pull/sync flows use.
  //
  // Defensive: mock-obsidian (unit tests) doesn't expose
  // getAbstractFileByPath / modifyBinary, so the typeof checks
  // gate the fast path. Production Obsidian on desktop + mobile
  // ships both APIs.
  const getter = (
    vault as { getAbstractFileByPath?: (p: string) => unknown }
  ).getAbstractFileByPath;
  const modBin = (
    vault as { modifyBinary?: (f: TFile, b: ArrayBuffer) => Promise<void> }
  ).modifyBinary;
  if (
    typeof getter === "function" &&
    typeof modBin === "function" &&
    bytes.byteLength <= MODIFY_IN_PLACE_MAX_BYTES // large files → rename strategy (avoid the modifyBinary freeze)
  ) {
    const existing = getter.call(vault, path);
    if (existing instanceof TFile) {
      // Crash-safe modify protocol — forward-complete recovery:
      //
      //   1. writeBinary(`.ges-tmp`, newBytes) — stage the NEW
      //      bytes (the FUTURE state). Marker is NOT yet present,
      //      so a crash here looks like a Path A transient ges-tmp
      //      and the existing orphan sweep drops it on next onload.
      //   2. write(marker, "") — the marker's presence signals to
      //      recovery: "the ges-tmp next to me is the authoritative
      //      target state — forward-complete by renaming it."
      //   3. modifyBinary(target, newBytes) — in-place write that
      //      preserves any open editor's cursor + scroll.
      //   4. remove(`.ges-tmp`) — staging file no longer needed.
      //   5. remove(marker) — flips recovery's signal off LAST,
      //      so the marker is a true "this was in progress" signal
      //      throughout its lifetime (never present without
      //      forward-recovery context).
      //
      // Crash recovery (AtomicWriteRecovery.sweep):
      //   - marker + ges-tmp present, the tmp hashes to the marker's
      //     sha → remove(target), rename ges-tmp → target,
      //     remove(marker). Forward-completes the operation. Any other
      //     tmp (torn, or an empty marker) → dropped, the target stays.
      //   - marker without ges-tmp → just remove(marker). Step 4
      //     ran (ges-tmp gone) but step 5 crashed; the modify
      //     completed successfully and the marker is a stale
      //     leftover.
      //   - ges-tmp without marker → existing Path A logic drops
      //     it as a transient (crash before step 2).
      const tmpPath = stagingPathFor(path, "tmp");
      const markerPath = modifyMarkerPathFor(path);
      // TODO(perf) diagnostic — a 693 KB history [←] write blocked the UI ~28 s (device log).
      // Time each sub-step: the suspect is modifyBinary (Obsidian re-indexes the large file
      // synchronously), NOT our staging I/O. Shared by diff2 [←] AND sync's large-file
      // writes. Logs only when the whole write is slow (≥ threshold). See awPerfSink.
      const tStage0 = performance.now();
      // Step 1: stage new bytes in .ges-tmp. Existing transient
      // staging path / file shape, reused — the marker is the
      // signal that distinguishes this from a rename-strategy
      // in-flight tmp.
      await vault.adapter.writeBinary(tmpPath, bytes);
      // Step 2: drop the marker, carrying the sha the staged bytes MUST
      // hash to (owner, 2026-11-23, chapter 6 H5) — as the self-update
      // marker always did (vault-file-reader.ts). Its presence alone would
      // prove only that step 1 RETURNED; on a phone (no fsync) the marker
      // can be durable while the staged bytes are not, and the sweep then
      // installed a torn file over a good note. Small files only (≤ the
      // size gate), so the hash is cheap.
      const wantSha = await calculateGitBlobSHA(bytes);
      await vault.adapter.write(markerPath, wantSha);
      const tModify0 = performance.now();
      let modified = false;
      try {
        // Step 3: write new bytes in place. Editor stays attached.
        try {
          await modBin.call(vault, existing, bytes);
        } catch (err) {
          // H18 (owner, 2026-11-24, chapter 6): the in-place write failed
          // while the plugin keeps running (an I/O error, not a kill) —
          // the note may now be torn. Write the new bytes once more and
          // read them back; only then is the write done. If that fails
          // too, the staged copy and its marker stay for the next start's
          // sweep (removing them here left a torn note with no good copy,
          // read by the next Commit as an edit).
          await rewriteAndCheck(vault, path, bytes, wantSha, err);
        }
        modified = true;
        const tRest0 = performance.now();
        // Step 4: remove staging FIRST. If we crash between this
        // and step 5, the marker alone remains and recovery's
        // "marker without ges-tmp → cleanup" branch drops it.
        await vault.adapter.remove(tmpPath);
        // Step 5: remove marker last. The marker's presence has
        // always been a true "in progress" signal up to this point.
        await vault.adapter.remove(markerPath);
        if (awPerfSink) {
          const now = performance.now();
          const totalMs = Math.round(now - tStage0);
          if (totalMs >= AW_PERF_LOG_MS) {
            awPerfSink({
              path,
              bytes: bytes.byteLength,
              strategy: "modify",
              stageMs: Math.round(tModify0 - tStage0),
              modifyMs: Math.round(tRest0 - tModify0),
              restMs: Math.round(now - tRest0),
              totalMs,
            });
          }
        }
      } catch (err) {
        // The note never got the new bytes (rewriteAndCheck failed too):
        // keep the staged copy and its marker for the next start's sweep.
        if (!modified) throw err;
        // The note holds the new bytes; a later step failed (a cleanup
        // remove). It is the person's note again
        // now — an editor may already have saved over it — so it is never
        // touched; best-effort cleanup, and the error goes to the caller.
        try {
          await vault.adapter.remove(markerPath);
        } catch {
          // ignore
        }
        try {
          await vault.adapter.remove(tmpPath);
        } catch {
          // ignore
        }
        throw err;
      }
      return;
    }
  }

  // LARGE existing file OR a brand-new file → the crash-safe rename strategy, RUN THROUGH the
  // view-preserve hook. ONE size decision (above) chose this branch, so the hook runs ONLY
  // here — a SMALL file's in-place modify never touches its open tab. For a large file open in
  // a tab, the hook closes it BEFORE the rename (the rename's "file vanished" would otherwise
  // leave a dead tab) and reopens it fresh + cursor after; no-op for new files / nothing open
  // / no hook. This is what makes a background sync-pull into an open file safe too.
  await withViewPreserve(path, () => renameStrategyWrite(vault, path, bytes, opts.finishAfterStop === true));
}

// H18: after a failed in-place write, write the new bytes once more and
// read them back. A plain write, not a rename of the staged copy: the note
// is never missing (a rename on Capacitor needs the note removed first, and
// a second failure there left NO note in this session — the next Commit
// would read a deletion). Done only when the note reads back as the new
// bytes; otherwise the original error is thrown and the staged pair stays
// for the next start's sweep.
async function rewriteAndCheck(
  vault: Vault,
  path: string,
  bytes: ArrayBuffer,
  wantSha: string,
  original: unknown,
): Promise<void> {
  try {
    await vault.adapter.writeBinary(path, bytes);
    if ((await calculateGitBlobSHA(await vault.adapter.readBinary(path))) === wantSha) return;
  } catch {
    // fall through: the original error is the one the caller sees
  }
  throw original;
}

// The crash-safe atomic write: stage new bytes in .ges-tmp → move any live file aside to
// .ges-bak → rename tmp→path → drop .ges-bak; roll back from .ges-bak on
// error. Extracted so atomicWriteFile runs it INSIDE withViewPreserve without a giant inline
// wrap. Used for large existing files (avoid the modifyBinary freeze) + brand-new files
// (no TFile to modify in place).
async function renameStrategyWrite(
  vault: Vault,
  path: string,
  bytes: ArrayBuffer,
  finishAfterStop: boolean,
): Promise<void> {
  // Pre-suffix staging paths so Obsidian's file explorer still
  // recognizes the staging file by extension (a `.md.ges-tmp`
  // file is hidden under "Show all file types: false" but a
  // `note.ges-tmp.md` stays visible). See stagingPathFor above
  // and docs/PSEUDO-MERGE-MODE.md §9.2.
  const tmpPath = stagingPathFor(path, "tmp");
  const bakPath = stagingPathFor(path, "bak");
  // A person's save: the marker proves the new bytes, so the sweep finishes
  // the save after a stop instead of putting the old file back.
  const markerPath = finishAfterStop ? modifyMarkerPathFor(path) : null;

  // TODO(perf) — time the rename strategy too, so if a large file is STILL slow here (raw
  // adapter.writeBinary / rename) we see it. Expected fast: writes to a tmp, not the open file.
  const tRenStage0 = performance.now();
  // Step 1: stage new bytes in .ges-tmp. A previous crash may have
  // left a stale .ges-tmp behind — overwrite silently; the file is
  // transient by definition.
  await vault.adapter.writeBinary(tmpPath, bytes);
  const tRenPromote0 = performance.now();

  try {
    // Step 1b (finishAfterStop only): the marker, carrying the sha the new
    // bytes must hash to — written after the staged copy, so it never
    // vouches for bytes not yet written (a power loss can still reorder
    // the two; the sweep then checks the sha and finds the copy torn).
    if (markerPath !== null) {
      await vault.adapter.write(markerPath, await calculateGitBlobSHA(bytes));
    }

    // Step 2: move the live path aside under .ges-bak. Skipped when
    // the file doesn't exist (brand-new file case). safeRename
    // handles the "drop stale .ges-bak from a previous crash"
    // step (cross-platform.ts § safeRename).
    if (await vault.adapter.exists(path)) {
      await safeRename(vault.adapter, path, bakPath);
    }

    // Step 3: atomic promote .ges-tmp → live path. Plain rename:
    // step 2 just moved any live file aside, so `path` is empty.
    // No safeRename — the invariant "path is empty here" matters
    // and we want to fail loudly if it isn't.
    await vault.adapter.rename(tmpPath, path);

    // Step 5: cleanup .ges-bak. No-op when the file didn't exist
    // before (no rename happened in step 2).
    if (await vault.adapter.exists(bakPath)) {
      await vault.adapter.remove(bakPath);
    }
    // Step 6 (finishAfterStop only): the marker goes LAST.
    if (markerPath !== null) {
      await vault.adapter.remove(markerPath);
    }
    if (awPerfSink) {
      const now = performance.now();
      const totalMs = Math.round(now - tRenStage0);
      if (totalMs >= AW_PERF_LOG_MS) {
        awPerfSink({
          path,
          bytes: bytes.byteLength,
          strategy: "rename",
          stageMs: Math.round(tRenPromote0 - tRenStage0),
          modifyMs: Math.round(now - tRenPromote0), // promote+cleanup
          restMs: 0,
          totalMs,
        });
      }
    }
  } catch (err) {
    // Best-effort rollback. Restoring from .ges-bak gives us the
    // pre-write state. .ges-tmp goes to the trash either way.
    try {
      if (await vault.adapter.exists(bakPath)) {
        await safeRename(vault.adapter, bakPath, path);
      }
    } catch {
      // Ignore secondary errors — best-effort rollback.
    }
    try {
      if (await vault.adapter.exists(tmpPath)) {
        await vault.adapter.remove(tmpPath);
      }
    } catch {
      // Ignore.
    }
    // The old file is back: nothing is left for the marker to vouch for.
    try {
      if (markerPath !== null && (await vault.adapter.exists(markerPath))) {
        await vault.adapter.remove(markerPath);
      }
    } catch {
      // Ignore — a marker without a staged copy is dropped by the sweep.
    }
    throw err;
  }
}

// Structural view of the ConflictStore dependency used by sweep.
// Sidesteps the conflict-store.ts ↔ atomic-write.ts circular import
// (conflict-store imports `stagingPathFor` from this file).
// Crash-recovery sweep for `atomicWriteFile` staging artifacts. Runs
// on plugin onload BEFORE the engine starts touching the vault —
// walks the tree for any `.ges-tmp` / `.ges-bak` leftovers and
// reconciles them against the baseline store.
//
// ⚠️ THE SWITCH (Phase 5.5 step 4): the v1 conflict-ownership
// dispatch (`conflictStore.getBySibling` + theirsBlobSha SHA-verify
// resume) is GONE — the write pattern it recovered no longer exists.
// v2 writes sibling files through the STANDARD atomicWriteFile
// protocol (saveConflictSiblingFile), and an interrupted STEP3
// replace transaction is sibling-tx recovery's job (§II.11), not
// this sweep's. Every unmarked `.ges-tmp` is therefore a Path A
// transient: always safe to drop — the next sync repeats the write.
//
// Each suffix has ONE consistent meaning (see
// docs/PSEUDO-MERGE-MODE.md §9 for the full rationale):
//
//   `.ges-tmp` = NEW bytes staged for a target (existing or new).
//      Ambiguous between two callsites; dispatch by ownership via
//      conflictStore.getBySibling(finalPath):
//        record exists, finalPath exists                    → drop tmp
//                                                            [Step 3 done,
//                                                             orphan cleanup]
//        record exists, finalPath missing, SHA matches      → rename(tmp →
//                                                             finalPath)
//                                                            [resume Step 3]
//        record exists, finalPath missing, SHA mismatches   → drop tmp
//                                                            [data integrity
//                                                             > resolution;
//                                                             record dropped
//                                                             on next drain
//                                                             Phase B]
//        no record (Path A transient new bytes)              → drop tmp
//
//   `.ges-bak` = OLD bytes backed up before an overwrite.
//      Only produced by atomicWriteFile (Path A); ConflictStore never
//      writes `.ges-bak`. Recovery is snapshot-based, no ownership
//      dispatch needed:
//        finalPath missing                                  → rename(bak
//                                                             → finalPath)
//                                                            [restore]
//        finalPath exists, baselineSha === SHA(file)       → delete bak
//                                                            [cleanup race]
//        mismatch / no snapshot                             → restore bak
//
// Returns counts so main.ts can log / surface what was recovered.
export class AtomicWriteRecovery {
  constructor(
    private readonly vault: Vault,
    private readonly baselines: FileBaselinesStore,
  ) {}

  async sweep(): Promise<{
    cleaned: number;
    restored: number;
    // 2.0.2-beta2: paths where NEW BYTES appeared during recovery
    // (forward-apply cases), so the caller can trigger
    // `app.plugins.reloadPlugin(id)` for affected plugins. Only
    // includes:
    //   - Path B Step 3 (ConflictStore sibling promotion)
    //   - Modify-in-place marker forward-complete
    // Excludes ROLLBACK cases (ges-bak restored over original)
    // because those bring the path BACK to its pre-write state —
    // any running plugin already matches that state.
    appliedPaths: string[];
  }> {
    let cleaned = 0;
    let restored = 0;
    const appliedPaths: string[] = [];

    const { syncTmps, syncBaks, syncModifyMarkers } = await this.findCandidates();

    // 1. .ges-tmp: forward-direction staging. Dispatch by ownership.
    // Path B (ConflictStore.create) → resume Step 3 by renaming to the
    // final sibling path if SHA matches the record's theirsBlobSha.
    // Path A (atomicWriteFile transient — rename strategy) → drop
    // (next sync repeats).
    // Path C (atomicWriteFile modify-in-place strategy — Stage 7):
    // marker is also present, recovery branch 3 below owns the rename.
    // Skip these here to avoid double-handling.
    const markedTmpPaths = new Set<string>(
      syncModifyMarkers.map(({ finalPath }) =>
        stagingPathFor(finalPath, "tmp"),
      ),
    );
    for (const { stagingPath: tmpPath, finalPath: originalPath } of syncTmps) {
      if (markedTmpPaths.has(tmpPath)) {
        // Modify-in-place owns this tmp — sweep branch 3 handles it.
        continue;
      }
      try {
        // Path A transient (THE SWITCH: the only remaining class).
        // Always safe to drop; the next sync repeats the operation.
        await this.vault.adapter.remove(tmpPath);
        cleaned++;
      } catch {
        // Ignore individual failures; sweep is best-effort.
      }
    }

    // 2. .ges-bak: rollback backups, snapshot-based recovery.
    // Produced only by atomicWriteFile's rename strategy (Path A);
    // ConflictStore never writes .ges-bak. The modify-in-place
    // strategy (Stage 7) doesn't touch .ges-bak — it uses
    // forward-recovery via the paired .ges-tmp.
    for (const { stagingPath: bakPath, finalPath: originalPath } of syncBaks) {
      try {
        const fileExists = await this.vault.adapter.exists(originalPath);
        if (!fileExists) {
          // Crash between step 2 and step 3: only backup survived.
          // Restore it to the canonical path.
          await this.vault.adapter.rename(bakPath, originalPath);
          restored++;
          continue;
        }
        // Both files exist. A person's save (finishAfterStop) left its
        // marker: when the target hashes to it, the save was in place and
        // only the cleanup was cut off — keep it (owner, 2026-11-27, chapter
        // 6). The marker itself is dropped by step 3 below (no staged copy
        // is left). A torn target falls through to the baseline rule.
        const markerPath = modifyMarkerPathFor(originalPath);
        if (await this.vault.adapter.exists(markerPath)) {
          const want = (await this.vault.adapter.read(markerPath)).trim();
          const have = await calculateGitBlobSHA(await this.vault.adapter.readBinary(originalPath));
          if (want !== "" && have === want) {
            await this.vault.adapter.remove(bakPath);
            cleaned++;
            continue;
          }
        }
        // Otherwise disambiguate via the baseline SHA.
        const expectedSha = (await this.baselines.get(originalPath))
          ?.baselineSha;
        if (expectedSha === undefined) {
          // No snapshot entry → can't verify the install. Conservative:
          // keep the previous version (we own a known-good backup,
          // worth more than an unverified file).
          await this.vault.adapter.remove(originalPath);
          await this.vault.adapter.rename(bakPath, originalPath);
          restored++;
          continue;
        }
        const bytes = await this.vault.adapter.readBinary(originalPath);
        const actualSha = await calculateGitBlobSHA(bytes);
        if (actualSha === expectedSha) {
          // Install was committed (snapshot matches) — only the
          // cleanup didn't run. Drop the backup.
          await this.vault.adapter.remove(bakPath);
          cleaned++;
        } else {
          // File at original path doesn't match the snapshot. Either
          // the write was partial OR recordSync never fired. Either
          // way, the backup is the trustable copy; restore.
          await this.vault.adapter.remove(originalPath);
          await this.vault.adapter.rename(bakPath, originalPath);
          restored++;
        }
      } catch {
        // Individual failure — keep sweeping.
      }
    }

    // 3. `.ges-tmp.` modify-in-place markers. The marker tells us
    // "this path's modify-in-place was started but the cleanup
    // step never ran." Forward-complete: rename the matching
    // `.ges-tmp` over the target — ONLY when the staged bytes hash to
    // the sha the marker carries (owner, 2026-11-23, chapter 6 H5): after
    // a power loss the marker can be durable while the staged bytes are
    // not. A torn tmp, or an empty marker (nothing to prove it), is
    // dropped and the target left as it is. The self-update staging
    // shares this marker shape and always carried the sha.
    // ⚠️ Usually at onload before any editor is open — but not on a
    // mid-session enable or a self-update reload: then the rename
    // replaces a file an editor may show.
    //
    //   - marker + .ges-tmp present, sha matches → remove target,
    //     rename ges-tmp → target. Forward-completes the modify.
    //   - marker without .ges-tmp → defensive cleanup of marker
    //     (we have no bytes to land; something unexpected
    //     happened upstream).
    for (const { markerPath, finalPath } of syncModifyMarkers) {
      try {
        const tmpPath = stagingPathFor(finalPath, "tmp");
        const tmpExists = await this.vault.adapter.exists(tmpPath);
        const want = tmpExists ? (await this.vault.adapter.read(markerPath)).trim() : "";
        // An empty marker matches no sha: nothing proves the tmp complete.
        const complete =
          tmpExists &&
          (await calculateGitBlobSHA(await this.vault.adapter.readBinary(tmpPath))) === want;
        if (tmpExists && !complete) {
          await this.vault.adapter.remove(tmpPath);
          cleaned++;
        } else if (tmpExists) {
          // remove target (if present) THEN rename — Capacitor on
          // iOS/Android does not overwrite via rename, so the
          // remove is necessary; on POSIX it's a tiny overhead.
          if (await this.vault.adapter.exists(finalPath)) {
            await this.vault.adapter.remove(finalPath);
          }
          await this.vault.adapter.rename(tmpPath, finalPath);
          restored++;
          // 2.0.2-beta2: NEW bytes appeared at finalPath via
          // modify-in-place forward-complete. Caller filters for
          // plugin paths and triggers reloadPlugin.
          appliedPaths.push(finalPath);
        } else {
          cleaned++;
        }
        try {
          await this.vault.adapter.remove(markerPath);
        } catch {
          // ignore — sweep is best-effort
        }
      } catch {
        // Individual failure — keep sweeping.
      }
    }

    return { cleaned, restored, appliedPaths };
  }

  // Recursively walk the vault for `.ges-tmp` / `.ges-bak` staging
  // files AND `.<basename>.ges-tmp.` modify-in-place markers.
  //
  // Staging files: both pre-suffix form (`note.ges-bak.md`) and
  // suffix form (`.gitignore.ges-bak`) are recognized via
  // `parseStagingPath`.
  //
  // Modify-in-place markers: recognized by the dot-prefix +
  // `.ges-tmp.` trailing-dot pattern via parseModifyMarkerPath.
  // Files that don't match any pattern are normal user files and
  // skipped.
  private async findCandidates(): Promise<{
    syncTmps: Array<{ stagingPath: string; finalPath: string }>;
    syncBaks: Array<{ stagingPath: string; finalPath: string }>;
    syncModifyMarkers: Array<{ markerPath: string; finalPath: string }>;
  }> {
    const syncTmps: Array<{ stagingPath: string; finalPath: string }> = [];
    const syncBaks: Array<{ stagingPath: string; finalPath: string }> = [];
    const syncModifyMarkers: Array<{
      markerPath: string;
      finalPath: string;
    }> = [];
    const stack: string[] = [""];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      let listing: { files: string[]; folders: string[] };
      try {
        listing = await this.vault.adapter.list(dir);
      } catch {
        continue;
      }
      for (const file of listing.files) {
        // Check marker first — staging-shape parseStagingPath
        // doesn't recognise the trailing-dot suffix, but to keep
        // the dispatch unambiguous we order marker → staging.
        const markerTarget = parseModifyMarkerPath(file);
        if (markerTarget !== null) {
          syncModifyMarkers.push({ markerPath: file, finalPath: markerTarget });
          continue;
        }
        const parsed = parseStagingPath(file);
        if (parsed === null) continue;
        const entry = { stagingPath: file, finalPath: parsed.finalPath };
        if (parsed.which === "tmp") syncTmps.push(entry);
        else syncBaks.push(entry);
      }
      stack.push(...listing.folders);
    }
    return { syncTmps, syncBaks, syncModifyMarkers };
  }
}
