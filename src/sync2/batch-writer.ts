// BatchWriter — the COMMIT side of the new batch format (Phase 2
// group B, MASTER-PLAN §2.1/§2.2). Counterpart of BatchClaimer
// (get-batch.ts): the writer appends new-format batches to the queue
// tail, the claimer takes them from the head. The old engine's
// PushQueue is deliberately NOT adapted (owner decision, §2.2 п.1) —
// the live path switches to this writer once, at the Phase 4 cutover.
//
// On-disk shape it produces (batch-metafile.ts):
//   .runtime/push-queue/<batchid>/
//     meta.json          ← BatchMetafile v1 — THE only content list
//     .attempted-commit  ← commit's claim, held for the whole write
//   bytes → .runtime/sync_store/{sha}
//
// Write order is §12.4 — metadata BEFORE blobs — a correctness
// condition, not style: the sweep can never reap a blob whose
// reference already exists, and crash recovery always has the
// manifest of what should have been written. The price: each file is
// read TWICE (hash pass, then blob pass) so peak memory stays one
// file's bytes, never the whole batch.
// COMMIT-PASS-PERF Крок 2: a change that arrives WITH a sha skips both
// passes — ChangeDetector stored its blob while hashing it, pinned
// (SyncStore.retain, owner PIN_OWNER_COMMIT) in place of the reference §12.4 would give;
// the blob pass finds it present. Only sha-less changes pay the two
// reads now.
//
// R3b commit-side protocol (SYNC2-FIX §6):
// - a NEW dir gets `.attempted-commit` immediately on creation and
//   drops it only after the last blob — the claimer waits on the
//   marker instead of reading a half-written dir;
// - consolidation touches ONLY the tail dir, claims it with
//   `.attempted-commit` FIRST, then checks the drain's `.attempted`:
//   present → back off (caller appends a new batch instead), absent →
//   merge and release. Commit never blocks and never writes to a dir
//   the drain is processing.
// A NEW dir is born in QUEUE_STAGING_DIRNAME with its
// `.attempted-commit` already inside and enters the queue by ONE
// rename (owner 2026-10-04). This closed a TOCTOU once accepted as
// unreachable: with mkdir-then-marker IN the queue, a drain's
// getBatch() landing in the one-await gap on an otherwise empty queue
// took the embryo for a crashed commit's leftover and discarded it —
// and it IS reachable, because commit and drain do not exclude each
// other and the drain calls getBatch() after every batch.
//
// Two defects of the old queue are impossible here by construction,
// with tests pinning them:
// - §7.3: the metafile is an array, so consolidation dedupes by
//   `path` EXPLICITLY (the old code leaned on the filesystem
//   overwriting same-named snapshot files);
// - §7.2: consolidation updates `mtime` for every path it touches
//   (the old mergeIntoLatestPending silently kept enqueue-time
//   mtimes, handing .obsidian/ tie-breaks to remote).

import { normalizePath, type Vault } from "obsidian";
import type WorkerClient from "../worker/worker-client";
import SyncStore, { PIN_OWNER_COMMIT } from "./sync-store";
import { canonicalizeForPath, GITKEEP_TRUNCATED, isGitkeep, shouldCanonicalize } from "./text-normalize";
import { newBatchId, parseTimestampId } from "./timestamp-id";
import { FileChange } from "./types";
import { atomicWriteFile } from "./atomic-write";
import {
  ATTEMPTED_COMMIT_MARKER,
  ATTEMPTED_MARKER,
  BATCH_META_FILE,
  BatchEntry,
  BatchMetafile,
  parseBatchMetafile,
  QUEUE_DIRNAME,
  QUEUE_STAGING_DIRNAME,
} from "./batch-metafile";
import { enterBatchWrite, leaveBatchWrite, refuseIfRetired } from "./live-drains";
import { takeBatchOutOfQueue } from "./get-batch";

// Owner decision 2026-08-30: `[commit]` slices changes into batches of
// at most 100 paths. Consolidation honours the same cap — a merge that
// would grow the tail past it BACKS OFF (returns null) and the caller
// appends a fresh batch instead ("Consolidate commits" must still
// split once the rolling commit reaches the split size). Same-path
// replacements don't grow the count — only genuinely new paths do.
export const MAX_BATCH_ENTRIES = 100;

export interface BatchWriterLogger {
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
}

export interface BatchWriterDeps {
  vault: Vault;
  selfPluginId: string;
  syncStore: SyncStore;
  logger?: BatchWriterLogger;
  // When the toggle is off, text files are stored byte-exact — no
  // CRLF/BOM rewrite. Default on; production passes the same getter
  // as the detector's (main.ts).
  autoCanonicalize?: () => boolean;
  // The plugin's ONE worker orchestra (main.ts owns and terminates it).
  // REQUIRED (owner, 2026-10-11): an omitted client used to be replaced by
  // `new WorkerClient()` — assumed to be the main-thread fallback, as in
  // tests, but in Obsidian it started a second pool of 5 REAL workers that
  // nobody terminated; every plugin reload leaked 5 more.
  workerClient: WorkerClient;
  // Clock override for deterministic batch ids in tests.
  now?: () => Date;
  // HISTORY-DELETED §5.2.1 — the Deleted bin's hand-off seam. A
  // committed deletion carries the sha of the file's last LIVE bytes
  // so the bin can still offer a restore afterwards; the bin then
  // releases its own record and the protection of that blob moves to
  // the queue's sweep source.
  //
  // Optional: with no bin wired, deletions simply carry null — which
  // is also the permanent, honest answer for a delete made outside our
  // hooks (external fs, another plugin, a dot-file).
  deletedBin?: {
    peek(path: string): string | null;
    release(paths: string[]): Promise<void>;
  };
}

export default class BatchWriter {
  private readonly vault: Vault;
  private readonly syncStore: SyncStore;
  private readonly logger: BatchWriterLogger | undefined;
  private readonly autoCanonicalize: () => boolean;
  private readonly workerClient: WorkerClient;
  private readonly now: () => Date;
  private readonly deletedBin: BatchWriterDeps["deletedBin"];

  constructor(deps: BatchWriterDeps) {
    this.vault = deps.vault;
    this.syncStore = deps.syncStore;
    this.logger = deps.logger;
    this.autoCanonicalize = deps.autoCanonicalize ?? (() => true);
    this.workerClient = deps.workerClient;
    this.now = deps.now ?? (() => new Date());
    this.deletedBin = deps.deletedBin;
    this.queueRoot = normalizePath(
      `${deps.vault.configDir}/plugins/${deps.selfPluginId}/${QUEUE_DIRNAME}`,
    );
    this.stagingRoot = normalizePath(
      `${deps.vault.configDir}/plugins/${deps.selfPluginId}/${QUEUE_STAGING_DIRNAME}`,
    );
    this.selfPluginId = deps.selfPluginId;
  }

  private readonly queueRoot: string;
  private readonly stagingRoot: string;
  private readonly selfPluginId: string;

  // Append a NEW batch for `changes`. Returns the batch id, or null when
  // nothing was written: `changes` is empty, every file in it was gone
  // before the writer read it (no batch is made), or every file was edited
  // again between the writer's two reads (the batch leaves the queue at
  // once) — no batch is left with nothing in it.
  // `recorded` gets the paths that made it into the batch: what the Commit
  // counts (owner, 2026-11-29, chapter 3). A file skipped (gone) or dropped
  // (edited again between the two reads) is not among them.
  async writeBatch(
    changes: FileChange[],
    recorded?: (paths: string[]) => void,
  ): Promise<string | null> {
    refuseIfRetired();
    if (changes.length === 0) return null;
    // Counted for a new plugin copy's start (live-drains.ts): its repair
    // of commit claims waits until this write has ended.
    enterBatchWrite();
    try {
      return await this.writeNewBatch(changes, recorded);
    } finally {
      leaveBatchWrite();
    }
  }

  private async writeNewBatch(
    changes: FileChange[],
    recorded: ((paths: string[]) => void) | undefined,
  ): Promise<string | null> {
    // The entries FIRST, before the batch folder exists. Reading the files
    // writes nothing to the queue (only a note owed its canonical form is
    // rewritten in the vault), so the claim below still comes before any
    // content of the batch; and when every file was gone, no folder is
    // made at all (owner, 2026-11-29, chapter 3).
    const entries = await this.buildEntries(changes);
    if (entries.length === 0) return null;
    await this.ensureDir(this.queueRoot);
    await this.ensureDir(this.stagingRoot);
    const id = await this.allocateUniqueId();
    const dir = `${this.queueRoot}/${id}`;
    // Claim BEFORE any content lands (R3b step 5) — and before the dir
    // is even visible to the claimer: born in staging WITH its marker,
    // it enters the queue by one rename, so getBatch() can never meet
    // it unclaimed. The id is unique in the queue (allocateUniqueId),
    // so the rename never meets an occupied target — which matters on
    // mobile, where rename does not overwrite.
    const staged = `${this.stagingRoot}/${id}`;
    await this.vault.adapter.mkdir(staged);
    await this.vault.adapter.write(`${staged}/${ATTEMPTED_COMMIT_MARKER}`, "");
    await this.vault.adapter.rename(staged, dir);

    const meta: BatchMetafile = {
      v: 1,
      id,
      // Same injected clock as the id — createdAt feeds the commit
      // message timestamp in Phase 4, so it must be deterministic in
      // tests too.
      createdAt: this.now().getTime(),
      entries,
    };
    // §12.4: the complete manifest FIRST…
    await this.vault.adapter.write(
      `${dir}/${BATCH_META_FILE}`,
      JSON.stringify(meta),
    );
    // …the bin hand-off SECOND (§5.2.1): the metafile now references
    // every deletedSha, so the queue's sweep source protects those
    // blobs and the bin may let go. Releasing earlier would open a
    // window where a crash loses both the record and the reference.
    await this.releaseHandedOff(meta);
    // …then the bytes.
    const kept = await this.writeBlobs(dir, meta);
    if (kept.length === 0) {
      // Every file was edited again between the two reads (a deletion is
      // never dropped, so none was in it). The batch leaves the queue in one
      // step with its marker still up — a drain waiting on it takes the
      // next one — and the next Commit records the files (owner,
      // 2026-11-29, chapter 3).
      await takeBatchOutOfQueue(this.vault, this.selfPluginId, dir);
      return null;
    }

    await this.vault.adapter.remove(`${dir}/${ATTEMPTED_COMMIT_MARKER}`);
    recorded?.(kept.map((e) => e.path));
    return id;
  }

  // Fold `changes` into the TAIL batch (offline-accumulate: a streak
  // of commits while disconnected coalesces into one). Returns the
  // tail id (also when the fold left it empty and took it out of the
  // queue), or null when the caller must append a new batch instead:
  // queue empty, tail claimed by the drain (`.attempted`), tail
  // vanished mid-claim, or tail's metafile unreadable (left for the
  // claimer's crash recovery — the writer never repairs).
  //
  // ONLY the tail dir is ever considered (R3b: "commit консолідує
  // лише в незаclaim-ований ОСТАННІЙ каталог"). The old backward walk
  // past claimed batches is gone: commit claims only the tail, drain
  // only the head — they can collide only at queue length 1.
  // `recorded`: as in writeBatch — the paths of `changes` that made it
  // into the batch, not the ones it held already.
  async consolidateIntoTail(
    changes: FileChange[],
    recorded?: (paths: string[]) => void,
  ): Promise<string | null> {
    refuseIfRetired();
    if (changes.length === 0) return null;
    enterBatchWrite(); // as in writeBatch
    try {
      return await this.foldIntoTail(changes, recorded);
    } finally {
      leaveBatchWrite();
    }
  }

  private async foldIntoTail(
    changes: FileChange[],
    recorded: ((paths: string[]) => void) | undefined,
  ): Promise<string | null> {
    const tailDir = await this.tailBatchDir();
    if (tailDir === null) return null;

    const marker = `${tailDir}/${ATTEMPTED_COMMIT_MARKER}`;
    try {
      // Our claim FIRST, decisive check second (Peterson).
      await this.vault.adapter.write(marker, "");
    } catch {
      // Tail vanished between list and claim (drain finished it and
      // rmdir-ed) — back off to a fresh batch.
      return null;
    }
    if (await this.vault.adapter.exists(`${tailDir}/${ATTEMPTED_MARKER}`)) {
      // Drain claimed it — commit NEVER writes to a dir the drain is
      // processing. Release and append instead.
      await this.removeIfExists(marker);
      return null;
    }

    const metaPath = `${tailDir}/${BATCH_META_FILE}`;
    const raw = (await this.vault.adapter.exists(metaPath))
      ? await this.vault.adapter.read(metaPath)
      : null;
    const meta = raw === null ? null : parseBatchMetafile(raw);
    if (meta === null) {
      // Torn leftover of a crashed commit. Repair belongs to the
      // claimer (getBatch / onload sweep), not the writer — release
      // WITHOUT removing the marker's crash evidence? No: our own
      // fresh marker would masquerade as that crash. Remove ours and
      // back off; the dir keeps whatever state it had.
      this.logger?.warn(
        "consolidateIntoTail: tail metafile unreadable — backing off to a new batch",
        { dir: tailDir },
      );
      await this.removeIfExists(marker);
      return null;
    }

    const fresh = await this.buildEntries(changes);
    const merged = this.mergeEntries(meta.entries, fresh);
    if (merged.length > MAX_BATCH_ENTRIES) {
      // The rolling commit reached the split size — the new changes go
      // to a fresh batch (the caller's writeBatch) instead of growing
      // this one without bound. The tail keeps its current content.
      this.logger?.info?.(
        "consolidateIntoTail: merge would exceed the batch cap — splitting",
        { tail: meta.id, mergedCount: merged.length },
      );
      await this.removeIfExists(marker);
      return null;
    }
    const updated: BatchMetafile = { ...meta, entries: merged };
    // §12.4 again: manifest first, bytes second — and the §5.2.1
    // hand-off in between, for the same reason as in writeBatch.
    // ⚠️ Atomic (chapter 6, owner 2026-11-22). A plain write truncates
    // first, so a process killed inside it left meta.json torn; the repair
    // then discards the batch, and the Deleted-bin copies handed off in an
    // EARLIER pass — referenced only here, the bin having released them —
    // were reaped for good. The staging files atomicWriteFile leaves behind
    // a stop are put back by the batch repair (get-batch.ts
    // restoreMetaFromStaging), and the sweep's reference reader reads them
    // too, since meta.json is absent for a moment during the rename.
    await atomicWriteFile(
      this.vault,
      metaPath,
      new TextEncoder().encode(JSON.stringify(updated)).buffer as ArrayBuffer,
    );
    await this.releaseHandedOff(updated);
    const kept = await this.writeBlobs(tailDir, updated);
    if (kept.length === 0) {
      // Every entry was replaced by one of `changes` and dropped (edited
      // again between the two reads): the batch is empty. It leaves the
      // queue as in writeBatch, and the tail id is still returned — the
      // changes were dealt with, nothing to append; the next Commit records
      // them.
      await takeBatchOutOfQueue(this.vault, this.selfPluginId, tailDir);
      return meta.id;
    }

    await this.removeIfExists(marker);
    const mine = new Set(fresh.map((e) => e.path));
    recorded?.(kept.filter((e) => mine.has(e.path)).map((e) => e.path));
    return meta.id;
  }

  // ── entry building ──────────────────────────────────────────────

  // One entry per change, EXPLICIT last-wins dedup by path (§7.3 —
  // the metafile is an array; the filesystem no longer dedups for
  // us). A deletion is `sha: null` (the tree-API convention); an
  // upload snapshots the CURRENT vault content: fresh mtime, sha and
  // size of the canonical bytes.
  private async buildEntries(changes: FileChange[]): Promise<BatchEntry[]> {
    const byPath = new Map<string, BatchEntry>();
    for (const c of changes) {
      if (c.kind === "deleted") {
        byPath.set(c.path, {
          path: c.path,
          sha: null,
          size: null,
          mtime: null,
          // §5.2.1: the last LIVE bytes of this path, if the bin
          // captured them. Null = nothing to restore later, which is
          // the honest answer for a delete made outside our hooks.
          // GITKEEP I38: a .gitkeep never has a Deleted-bin copy.
          deletedSha: isGitkeep(c.path) ? null : (this.deletedBin?.peek(c.path) ?? null),
        });
        continue;
      }
      if (c.sha !== undefined) {
        // COMMIT-PASS-PERF Крок 2: the detector already read, hashed
        // and stored these exact bytes (pinned in sync_store until the
        // pass ends) — record them as-is. No second read means no
        // window for the file to change between hash and store; a later
        // edit is simply the next commit. mtime is the scan's stat,
        // taken before the read — the same "before any write-back"
        // moment snapshotEntry captures.
        byPath.set(c.path, {
          path: c.path,
          sha: c.sha,
          size: c.size,
          mtime: c.mtime,
          deletedSha: null,
        });
        continue;
      }
      const entry = await this.snapshotEntry(c.path);
      if (entry === null) {
        // File vanished between detection and commit. Not silent
        // loss: the next detection cycle emits the deletion itself.
        this.logger?.warn(
          "BatchWriter: file gone before snapshot — skipped; next detection re-emits",
          { path: c.path },
        );
        continue;
      }
      byPath.set(c.path, entry);
    }
    return [...byPath.values()];
  }

  // Merge consolidation changes into existing entries. Existing order
  // is kept (stable manifest diffs); replaced paths update in place,
  // new paths append. §7.2 fix lives here: an updated path gets a
  // FRESH mtime — never the enqueue-time one.
  private mergeEntries(existing: BatchEntry[], fresh: BatchEntry[]): BatchEntry[] {
    const byPath = new Map<string, BatchEntry>(
      existing.map((e) => [e.path, e]),
    );
    for (const e of fresh) byPath.set(e.path, e);
    return [...byPath.values()];
  }

  // Read + hash one vault file WITHOUT writing anything to the queue
  // (pass 1). mtime is captured BEFORE the canonical write-back,
  // which would bump it (same rule as the old enqueue).
  private async snapshotEntry(path: string): Promise<BatchEntry | null> {
    const stat = await this.vault.adapter.stat(path);
    if (!stat) return null;
    const read = await this.readCanonicalBytes(path, true);
    if (read === null) return null;
    // hashGitBlob may MOVE `read` to the worker: its length must come
    // from the returned buffer (a detached one reads 0 — a zero-byte
    // entry the size checks downstream would trust).
    const { sha, bytes } = await this.workerClient.hashGitBlob(read);
    return {
      path,
      sha,
      size: bytes.byteLength,
      mtime: stat.mtime,
      deletedSha: null, // content entry — nothing was deleted
    };
  }

  // Canonical bytes of a vault file. Text files (when the toggle is
  // on) normalize to LF/no-BOM/trailing-NL; `writeBack` additionally
  // enforces "locally everything is canonical" on the live file —
  // only on real change, to spare mtime. size MUST be the byte length
  // of these bytes, not the string length — the crash repair compares
  // vault stat.size against it (§12.9).
  //
  // Always `readBinary` + canonicalizeBytes (COMMIT-PASS-PERF Крок 2):
  // the SAME transform ChangeDetector hashes, so the sha it proved is
  // the sha recorded here. This replaced a text-mode `adapter.read`,
  // which pushed invalid UTF-8 under a text extension through a lossy
  // decode; it now passes through untouched, as on the pull side.
  private async readCanonicalBytes(
    path: string,
    writeBack: boolean,
  ): Promise<ArrayBuffer | null> {
    if (!(await this.vault.adapter.exists(path))) return null;
    const raw = await this.vault.adapter.readBinary(path);
    const previousSize = raw.byteLength; // before hashing may move `raw`
    const canon = canonicalizeForPath(
      path,
      raw,
      shouldCanonicalize(path, this.vault.configDir) &&
        this.autoCanonicalize(),
    );
    if (canon.changed && writeBack) {
      // Crash-safe (owner, 2026-11-24, chapter 6 H10): this rewrites the
      // PERSON'S note, and the canonical bytes exist only here. A plain
      // write truncates first — a process killed mid-write left the note
      // cut short, its unsent edits gone, with nothing to repair it from.
      // Through atomicWriteFile the new bytes are staged first: a large or
      // new note is swapped in by rename (old or new, never half; an open
      // tab is closed and reopened with its cursor); a small one is
      // modified in place and keeps its editor — a kill inside that write
      // can leave it torn until the next start, whose recovery installs
      // the staged, sha-checked new note.
      await atomicWriteFile(this.vault, path, canon.bytes);
      // WARN (ARCHITECTURE "Log levels"): the file changed without a person.
      if (isGitkeep(path)) {
        // GITKEEP I4 (owner, 2026-10-28): its own words, not "canonicalized".
        this.logger?.warn(GITKEEP_TRUNCATED, { path, previousSize });
      } else {
        this.logger?.warn("Text file canonicalized by the plugin (line endings / BOM / final newline)", { path });
      }
    }
    return canon.bytes;
  }

  // Pass 2 (§12.4 "…і ЛИШЕ ПОТІМ blob-и"): re-read each manifest
  // path and store its bytes under the recorded sha. Re-reading (not
  // holding pass-1 bytes) keeps peak memory at one file. If the file
  // changed in the await-gap between the passes, the fresh bytes no
  // longer match the recorded sha — storing them under that name
  // would poison the content-addressed store, so the entry is DROPPED
  // from the manifest instead (loud), and the next detection picks up
  // the file's current state (§12.6 equivalence).
  // Returns the entries the batch keeps — the manifest as it now stands.
  private async writeBlobs(dir: string, meta: BatchMetafile): Promise<BatchEntry[]> {
    const dropped: string[] = [];
    for (const entry of meta.entries) {
      if (entry.sha === null) continue; // deletion — no bytes
      // retain, not "exists → skip" (COMMIT-PASS-PERF §6.1, case E): a
      // blob already present may be one the sweep is about to reap — it
      // collected references before this metafile existed. Under
      // retain's lock the blob is either pinned in time or found gone
      // and written again. The file is read only when the bytes are
      // missing (the common case for a sha the detector carried is a
      // pin already in place and no read at all).
      let actual: string | null = null;
      const ok = await this.syncStore.retain(
        PIN_OWNER_COMMIT,
        entry.sha,
        async () => {
          const read = await this.readCanonicalBytes(entry.path, false);
          if (read === null) return null;
          // Store the RETURNED buffer — `read` may be detached now.
          const hashed = await this.workerClient.hashGitBlob(read);
          actual = hashed.sha;
          return actual === entry.sha ? hashed.bytes : null;
        },
      );
      if (!ok) {
        this.logger?.warn(
          "BatchWriter: file changed between hash and blob pass — entry dropped; next detection re-emits",
          { path: entry.path, expected: entry.sha, actual },
        );
        dropped.push(entry.path);
      }
    }
    if (dropped.length === 0) return meta.entries;
    const reduced: BatchMetafile = {
      ...meta,
      entries: meta.entries.filter((e) => !dropped.includes(e.path)),
    };
    // ⚠️ Atomic (chapter 6) — the owner's 2026-11-22 decision, applied
    // 2026-11-27 to the site it missed. The bin has already handed this batch's deletions
    // off (releaseHandedOff runs before writeBlobs, in a new batch and a
    // fold alike), so a torn meta.json here lost their copies for good:
    // the repair discards the batch, the store sweep reaps them. A stop
    // inside leaves staging files that restoreMetaFromStaging puts back,
    // as for the fold's own rewrite.
    await atomicWriteFile(
      this.vault,
      `${dir}/${BATCH_META_FILE}`,
      new TextEncoder().encode(JSON.stringify(reduced)).buffer as ArrayBuffer,
    );
    return reduced.entries;
  }

  // §5.2.1 hand-off, called ONLY after the metafile is durable: the
  // paths whose captured bytes this batch now references can leave the
  // bin. `release` is best-effort — a failure leaves a stale record,
  // which `reconcile()` prunes on the next load, and never loses a
  // blob (both sources would simply reference it).
  private async releaseHandedOff(meta: BatchMetafile): Promise<void> {
    if (!this.deletedBin) return;
    const handed = meta.entries
      .filter((e) => e.sha === null && e.deletedSha !== null)
      .map((e) => e.path);
    if (handed.length === 0) return;
    try {
      await this.deletedBin.release(handed);
    } catch (err) {
      this.logger?.warn(
        "BatchWriter: deleted-bin release failed (stale record, no data lost)",
        { paths: handed, err: `${err}` },
      );
    }
  }

  // ── plumbing ────────────────────────────────────────────────────

  private async tailBatchDir(): Promise<string | null> {
    const id = await this.tailBatchId();
    return id === null ? null : `${this.queueRoot}/${id}`;
  }

  private async tailBatchId(): Promise<string | null> {
    if (!(await this.vault.adapter.exists(this.queueRoot))) return null;
    const listing = await this.vault.adapter.list(this.queueRoot);
    const ids = listing.folders
      .map((f) => {
        const slash = f.lastIndexOf("/");
        return slash >= 0 ? f.slice(slash + 1) : f;
      })
      .filter((name) => /^\d{17}$/.test(name))
      .sort();
    return ids.length === 0 ? null : ids[ids.length - 1];
  }

  private async allocateUniqueId(): Promise<string> {
    let id = newBatchId(this.now());
    // The id IS the queue's order: the drain sends oldest first, and the
    // Commit's "newest entry" and the fold's tail are the last id. A clock
    // moved back while batches wait must not put the new batch before
    // them (owner, 2026-11-29, chapter 3) — so never below the last id.
    // createdAt (the commit's date) stays the device's clock.
    const tail = await this.tailBatchId();
    if (tail !== null && id <= tail) {
      id = newBatchId(new Date(parseTimestampId(tail) + 1));
    }
    // Same collision rule as the old queue: bump the millisecond
    // until the dir doesn't exist (mock clocks can repeat).
    while (await this.vault.adapter.exists(`${this.queueRoot}/${id}`)) {
      id = newBatchId(new Date(parseTimestampId(id) + 1));
    }
    return id;
  }

  private async ensureDir(dirPath: string): Promise<void> {
    if (await this.vault.adapter.exists(dirPath)) return;
    let acc = "";
    for (const part of dirPath.split("/")) {
      acc = acc === "" ? part : `${acc}/${part}`;
      if (!(await this.vault.adapter.exists(acc))) {
        await this.vault.adapter.mkdir(acc);
      }
    }
  }

  private async removeIfExists(path: string): Promise<void> {
    refuseIfRetired();
    if (await this.vault.adapter.exists(path)) {
      await this.vault.adapter.remove(path);
    }
  }
}
