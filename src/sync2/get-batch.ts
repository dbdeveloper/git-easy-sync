// getBatch() — the drain-side batch claim, implementing R3b
// (NEW-DRAIN §II.8; the protocol was DECIDED in SYNC2-FIX §6 — this
// implements it, it does not reinvent it).
//
// push_queue/ is shared between commit (appends batches at the tail)
// and drain (claims the oldest from the head). The two-flag
// Peterson-style mutex: `.attempted-commit` is the commit side's
// claim (consolidation in progress), `.attempted` is the drain's.
// The drain sets ITS flag BEFORE the decisive re-check, so the
// TOCTOU window (commit claiming between the first check and the
// mark) resolves by waiting, never by both proceeding.
//
// Waiting is deliberate, not skipping: skipping a non-empty older
// dir would break FIFO and with it I1. The one exception is a batch
// that LEFT the queue while the drain waited on it (owner, 2026-11-29,
// chapter 3): a Commit whose batch ended with nothing in it, or the
// repair after a failed Commit discarding a batch whose list never
// finished, took it out — the drain takes the next one. Such a batch
// leaves in ONE step (takeBatchOutOfQueue), never file by file.
//
// CRASH_RECOVERY (a `.attempted-commit` left by a crashed commit):
// - metafile incomplete → nothing in the dir can be trusted; the dir
//   is discarded LOUDLY (log) and the next batch is claimed. The
//   discarded changes are not lost silently: they still live in the
//   vault, and the next commit-detection re-emits them (§12.6's
//   "repair impossible ⟺ detection must fire" equivalence).
// - metafile complete → per-entry repair: a blob missing from
//   sync_store is re-copied from the LIVE vault when size-then-SHA
//   still matches (§12.9 order: stat is cheap, hashing is not — a
//   size mismatch already proves repair impossible, no hash needed);
//   an unrepairable entry is dropped from the batch (metafile
//   rewritten), the rest proceeds. A batch whose every entry dropped
//   is returned empty — the caller skips it (§11 П11).

import { normalizePath, type Vault } from "obsidian";
import { calculateGitBlobSHA } from "../utils";
import SyncStore from "./sync-store";
import { atomicWriteFile, stagingPathFor } from "./atomic-write";
import {
  ATTEMPTED_COMMIT_MARKER,
  ATTEMPTED_MARKER,
  BATCH_META_FILE,
  BatchMetafile,
  parseBatchMetafile,
  QUEUE_DIRNAME,
  QUEUE_STAGING_DIRNAME,
} from "./batch-metafile";
import { refuseIfRetired } from "./live-drains";

export interface GetBatchLogger {
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
}

export interface GetBatchDeps {
  vault: Vault;
  selfPluginId: string;
  syncStore: SyncStore;
  logger?: GetBatchLogger;
  // Peterson-wait tuning — injectable so tests never sleep real time.
  pollMs?: number; // default 300 (§II.8)
  warnAfterMs?: number; // default 5000 — "commit can't be this long"
  giveUpAfterMs?: number; // default 30000 — return null, drain retries next run
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface ClaimedBatch {
  id: string;
  dir: string;
  meta: BatchMetafile;
}

export default class BatchClaimer {
  private readonly vault: Vault;
  private readonly selfPluginId: string;
  private readonly syncStore: SyncStore;
  private readonly logger: GetBatchLogger | undefined;
  private readonly pollMs: number;
  private readonly warnAfterMs: number;
  private readonly giveUpAfterMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(deps: GetBatchDeps) {
    this.vault = deps.vault;
    this.selfPluginId = deps.selfPluginId;
    this.syncStore = deps.syncStore;
    this.logger = deps.logger;
    this.pollMs = deps.pollMs ?? 300;
    this.warnAfterMs = deps.warnAfterMs ?? 5000;
    this.giveUpAfterMs = deps.giveUpAfterMs ?? 30_000;
    this.sleep =
      deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? (() => Date.now());
  }

  private queueRoot(): string {
    return normalizePath(
      `${this.vault.configDir}/plugins/${this.selfPluginId}/${QUEUE_DIRNAME}`,
    );
  }

  // Oldest batch dir (FIFO): batch ids are timestamp-ids, so
  // lexicographic order IS chronological order.
  private async oldestBatchDir(): Promise<string | null> {
    const root = this.queueRoot();
    if (!(await this.vault.adapter.exists(root))) return null;
    const listing = await this.vault.adapter.list(root);
    const ids = listing.folders
      .map((f) => {
        const slash = f.lastIndexOf("/");
        return slash >= 0 ? f.slice(slash + 1) : f;
      })
      .sort();
    return ids.length === 0 ? null : normalizePath(`${root}/${ids[0]}`);
  }

  // Poll until the commit-side marker disappears. Warns once past
  // warnAfterMs (a healthy consolidation is milliseconds — a long
  // hold smells like a crashed commit, which onload recovery and the
  // corrupted-metafile branch below both handle). Gives up past
  // giveUpAfterMs → false (caller returns null; the next drain
  // retries).
  private async waitForCommitMarker(dir: string): Promise<boolean> {
    const marker = `${dir}/${ATTEMPTED_COMMIT_MARKER}`;
    const started = this.now();
    let warned = false;
    while (await this.vault.adapter.exists(marker)) {
      const elapsed = this.now() - started;
      if (!warned && elapsed >= this.warnAfterMs) {
        warned = true;
        this.logger?.warn(
          "getBatch: commit-side claim held suspiciously long",
          { dir, elapsedMs: elapsed },
        );
      }
      if (elapsed >= this.giveUpAfterMs) return false;
      await this.sleep(this.pollMs);
    }
    return true;
  }

  async getBatch(): Promise<ClaimedBatch | null> {
    refuseIfRetired();
    const dir = await this.oldestBatchDir();
    if (dir === null) return null;

    // Commit is consolidating into this dir right now — wait, don't
    // skip (FIFO / I1).
    if (await this.vault.adapter.exists(`${dir}/${ATTEMPTED_COMMIT_MARKER}`)) {
      if (!(await this.waitForCommitMarker(dir))) return null;
      // The Commit may have taken the batch out of the queue meanwhile
      // (see the header) → the next one.
      if (!(await this.vault.adapter.exists(dir))) return this.getBatch();
    }

    // Our claim BEFORE the decisive check (Peterson). Never into a folder
    // that is gone: Obsidian's write throws there on the computer (fs
    // writeFile, read from its 1.14.5 code) and — inferred, not tried on a
    // device — on the phone (Capacitor writeFile without `recursive`).
    // Taken out in the gap since the look above → the next batch.
    try {
      await this.vault.adapter.write(`${dir}/${ATTEMPTED_MARKER}`, "");
    } catch (err) {
      if (!(await this.vault.adapter.exists(dir))) return this.getBatch();
      throw err;
    }

    // TOCTOU window: commit claimed between our first check and
    // markAttempted → both flags up → we wait for commit to finish
    // (consolidate-and-release, back off to a NEW dir and release, or
    // take an emptied batch out of the queue → the next one).
    if (await this.vault.adapter.exists(`${dir}/${ATTEMPTED_COMMIT_MARKER}`)) {
      if (!(await this.waitForCommitMarker(dir))) return null;
      if (!(await this.vault.adapter.exists(dir))) return this.getBatch();
    }

    // Safe to read — commit either never touched this dir or has
    // finished with it.
    const metaPath = `${dir}/${BATCH_META_FILE}`;
    const rawMeta = (await this.vault.adapter.exists(metaPath))
      ? await this.vault.adapter.read(metaPath)
      : null;
    const meta = rawMeta === null ? null : parseBatchMetafile(rawMeta);
    if (meta === null) {
      return this.crashRecovery(dir);
    }
    return { id: meta.id, dir, meta };
  }

  // Onload-time sweep (§II.8: "Recovery на старті плагіна вже це
  // лагодить"): a `.attempted-commit` still standing at plugin start
  // can only be a crashed commit's leftover — no live commit exists
  // yet. Repair (or discard) each such dir so getBatch's in-run wait
  // never faces a marker that will never clear.
  //
  // `duringSession` (owner, 2026-11-30): the repair after a failed Commit
  // (H6) runs while a drain may be taking a sent batch out through the
  // staging area at this very moment. Then only this Commit's own dead new
  // batch goes (`<id>`), never a batch being taken out (`<id>.removed`) and
  // never the area itself; at start-up nothing else runs, and all of it goes.
  async recoverStaleCommitClaims(opts: { duringSession?: boolean } = {}): Promise<void> {
    refuseIfRetired();
    // Staged batch dirs (QUEUE_STAGING_DIRNAME) first. One outlives its
    // step only through a stop: a new batch's between its mkdir and the
    // rename into the queue — holding nothing but the `.attempted-commit`
    // marker: no metafile, no content — or a batch taken out of the queue
    // (`<id>.removed`, takeBatchOutOfQueue) before its removal there.
    // Nothing to repair, so the whole staging area goes; the vault still
    // holds the changes and the next commit re-detects them (§12.6).
    const staging = normalizePath(
      `${this.vault.configDir}/plugins/${this.selfPluginId}/${QUEUE_STAGING_DIRNAME}`,
    );
    if (await this.vault.adapter.exists(staging)) {
      const left = await this.vault.adapter.list(staging);
      if (opts.duringSession) {
        const dead = left.folders.filter((f) => !f.endsWith(REMOVED_SUFFIX));
        if (dead.length > 0) {
          this.logger?.warn("recoverStaleCommitClaims: the failed commit's staged batch dir removed", { dirs: dead });
        }
        for (const f of dead) await this.vault.adapter.rmdir(normalizePath(f), true);
      } else {
        if (left.folders.length + left.files.length > 0) {
          this.logger?.warn(
            "recoverStaleCommitClaims: staged batch dir(s) left by a crashed commit — removed",
            { dirs: left.folders },
          );
        }
        await this.vault.adapter.rmdir(staging, true);
      }
    }
    const root = this.queueRoot();
    if (!(await this.vault.adapter.exists(root))) return;
    const listing = await this.vault.adapter.list(root);
    for (const folder of listing.folders) {
      const dir = normalizePath(folder);
      if (
        await this.vault.adapter.exists(`${dir}/${ATTEMPTED_COMMIT_MARKER}`)
      ) {
        await this.repairDir(dir);
      }
    }
  }

  private async crashRecovery(dir: string): Promise<ClaimedBatch | null> {
    const outcome = await this.repairDir(dir);
    if (outcome === null) {
      return this.getBatch(); // dir discarded → next dir, or null
    }
    return { id: outcome.id, dir, meta: outcome };
  }

  // A consolidation rewrites meta.json with atomicWriteFile (chapter 6,
  // owner 2026-11-22): tmp written → meta.json renamed to .ges-bak → tmp
  // renamed in → bak removed. Stopped anywhere, a whole meta.json is put
  // back before anything is decided: the one that parses wins — meta.json
  // itself, else the NEW content (.ges-tmp, written in full before the
  // renames), else the OLD (.ges-bak). The leftovers go. Done here and not
  // by the start-up AtomicWriteRecovery sweep: this repair runs BEFORE that
  // sweep at start and without it mid-session, and that sweep decides
  // vault files by their baselines, which a batch file does not have.
  private async restoreMetaFromStaging(metaPath: string): Promise<BatchMetafile | null> {
    const tmp = stagingPathFor(metaPath, "tmp");
    const bak = stagingPathFor(metaPath, "bak");
    const readMeta = async (p: string): Promise<BatchMetafile | null> => {
      if (!(await this.vault.adapter.exists(p))) return null;
      try {
        return parseBatchMetafile(await this.vault.adapter.read(p));
      } catch {
        return null;
      }
    };
    const removeIfThere = async (p: string): Promise<void> => {
      if (await this.vault.adapter.exists(p)) await this.vault.adapter.remove(p);
    };
    let meta = await readMeta(metaPath);
    if (meta === null) {
      for (const source of [tmp, bak]) {
        const candidate = await readMeta(source);
        if (candidate === null) continue;
        await removeIfThere(metaPath); // torn, or absent (Capacitor's rename never overwrites)
        await this.vault.adapter.rename(source, metaPath);
        this.logger?.warn("getBatch CRASH_RECOVERY: batch metafile put back from its staging copy", {
          from: source,
        });
        meta = candidate;
        break;
      }
    }
    if (meta !== null) {
      await removeIfThere(tmp);
      await removeIfThere(bak);
    }
    return meta;
  }

  // Discard-or-repair one batch dir. Returns the (possibly reduced)
  // metafile, or null when the dir was discarded. Always leaves the
  // dir without a `.attempted-commit` marker.
  private async repairDir(dir: string): Promise<BatchMetafile | null> {
    refuseIfRetired();
    const metaPath = `${dir}/${BATCH_META_FILE}`;
    const meta = await this.restoreMetaFromStaging(metaPath);

    if (meta === null) {
      // Metafile never finished — no content in the dir can be
      // trusted; the consolidation wasn't atomic. LOUD discard: the
      // changes still live in the vault and the next detection
      // re-emits them (§12.6 equivalence) — not a silent loss.
      this.logger?.warn(
        "getBatch CRASH_RECOVERY: incomplete metafile — discarding batch dir; " +
          "the vault still holds the content and the next commit re-detects it",
        { dir },
      );
      await takeBatchOutOfQueue(this.vault, this.selfPluginId, dir);
      return null;
    }

    // Metafile complete → per-entry repair.
    const kept = [...meta.entries];
    for (const entry of meta.entries) {
      if (entry.sha === null) continue; // deletion entry — no blob to check
      if (await this.syncStore.existInSyncStore(entry.sha)) continue;

      // Try to repair from the LIVE vault. Size-before-SHA (§12.9):
      // a size mismatch already proves repair impossible — don't hash.
      const stat = await this.vault.adapter.stat(entry.path);
      let repaired = false;
      if (stat && (entry.size === null || stat.size === entry.size)) {
        const bytes = await this.vault.adapter.readBinary(entry.path);
        const sha = await calculateGitBlobSHA(bytes);
        if (sha === entry.sha) {
          await this.syncStore.saveBlobToSyncStore(sha, bytes);
          repaired = true;
        }
      }
      if (!repaired) {
        // Changed or gone since — repair impossible; the next
        // detection cycle picks the CURRENT state up by itself.
        this.logger?.warn(
          "getBatch CRASH_RECOVERY: entry unrepairable — dropped from batch",
          { dir, path: entry.path },
        );
        kept.splice(
          kept.findIndex((e) => e.path === entry.path),
          1,
        );
      }
    }
    const repairedMeta: BatchMetafile = { ...meta, entries: kept };
    if (kept.length !== meta.entries.length) {
      // Crash-safe, like the fold into the tail (chapter 6, 2026-11-22): a
      // plain write truncates first, so a stop inside it tore meta.json and
      // the next repair discarded the whole batch — with the Deleted-bin
      // copies only this metafile still refers to. restoreMetaFromStaging
      // puts a whole one back.
      await atomicWriteFile(
        this.vault,
        metaPath,
        new TextEncoder().encode(JSON.stringify(repairedMeta)).buffer as ArrayBuffer,
      );
    }

    const commitMarker = `${dir}/${ATTEMPTED_COMMIT_MARKER}`;
    if (await this.vault.adapter.exists(commitMarker)) {
      await this.vault.adapter.remove(commitMarker);
    }
    // May be empty if every entry dropped — the claiming caller skips
    // it (§11 П11 empty-batch skip).
    return repairedMeta;
  }
}

// Takes a batch folder out of the queue in ONE step — a rename into the
// staging area — and only then removes it there (owner, 2026-11-29,
// chapter 3). A recursive remove in place takes the folder apart file by
// file (Obsidian's desktop rmdir is fs.rm): a drain waiting on its
// `.attempted-commit` could see the marker gone while the folder still
// stands, claim it, and lose it under its claim. After the rename the
// queue holds the whole folder or none of it, and the folder leaves with
// its marker still up. Used for a batch the repair discards, for one a
// Commit left with nothing in it (batch-writer.ts) and for a batch the drain
// has sent (drain-deps.ts).
const REMOVED_SUFFIX = ".removed";

export async function takeBatchOutOfQueue(vault: Vault, selfPluginId: string, dir: string): Promise<void> {
  refuseIfRetired();
  const staging = normalizePath(`${vault.configDir}/plugins/${selfPluginId}/${QUEUE_STAGING_DIRNAME}`);
  // The start-up repair removes the whole staging area.
  if (!(await vault.adapter.exists(staging))) await vault.adapter.mkdir(staging);
  const out = `${staging}/${dir.slice(dir.lastIndexOf("/") + 1)}${REMOVED_SUFFIX}`;
  // A leftover of an earlier stop between these two steps. Obsidian's
  // rename never overwrites, on the computer either.
  if (await vault.adapter.exists(out)) await vault.adapter.rmdir(out, true);
  await vault.adapter.rename(dir, out);
  try {
    await vault.adapter.rmdir(out, true);
  } catch {
    // Already out of the queue — what is left in staging is cleared by
    // the start-up repair.
  }
}
