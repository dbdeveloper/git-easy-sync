// Queue-sha index (Phase 5.5 S1) — the findChanges dedup reference
// over the NEW queue format (SYNC2-FIX §12.7 / TODO §40 lineage:
// "changed since the LAST COMMITTED version?", newest batch wins).
// Replaces the old PushQueue.peekLatestPathSha at THE SWITCH; the
// detector's structural dep ({peekLatestPathSha}) is served by ONE
// index built per commit-pass (metafiles are read once, not per
// path).
//
// ⚠️ DELETION-ENTRY CONTRACT (the §40 revert class, pinned by test):
// a deletion entry (sha:null in the metafile) answers with the
// DELETED_SHA_HASH sentinel — DISTINCT from "no queued entry" (null).
// If it answered null, the detector would fall back to baselineSha,
// and a queued-delete followed by re-creating the file with baseline
// content would dedup as "unchanged" — the re-creation silently
// dropped. With the sentinel the current sha never equals it, so the
// detector emits.
//
// Torn/incomplete metafiles contribute nothing (repair belongs to the
// claimer, same read-only rule as BatchHistorySource).

import { normalizePath, type Vault } from "obsidian";
import {
  BATCH_META_FILE,
  QUEUE_DIRNAME,
  parseBatchMetafile,
} from "./batch-metafile";
import { DELETED_SHA_HASH } from "./discovery";
import { stagingPathFor } from "./atomic-write";

export interface QueueShaIndex {
  peekLatestPathSha(path: string): Promise<string | null>;
  // Every path some queued batch holds (GITKEEP: the commit's .gitkeep
  // phase counts queued-but-unpushed additions as "what was").
  paths(): IterableIterator<string>;
}

export async function buildQueueShaIndex(
  vault: Vault,
  selfPluginId: string,
): Promise<QueueShaIndex> {
  const root = normalizePath(
    `${vault.configDir}/plugins/${selfPluginId}/${QUEUE_DIRNAME}`,
  );
  const latest = new Map<string, string>();
  if (await vault.adapter.exists(root)) {
    const listing = await vault.adapter.list(root);
    const ids = listing.folders
      .map((f) => {
        const slash = f.lastIndexOf("/");
        return slash >= 0 ? f.slice(slash + 1) : f;
      })
      .sort(); // timestamp-ids: lexicographic == chronological
    for (const id of ids) {
      // Oldest→newest: a later batch's entry OVERWRITES an earlier
      // one — "latest" by construction.
      // meta.json alone, unlike collectQueueReferencedShas below: this
      // index is built at the start of a commit pass, and the commit pass
      // is the only one that folds into a batch (atomicWriteFile, the
      // moment meta.json is absent). A drain's repair can rewrite one at
      // the same time; missing a batch here only lets the detector queue
      // an equal change again — harmless.
      const p = normalizePath(`${root}/${id}/${BATCH_META_FILE}`);
      if (!(await vault.adapter.exists(p))) continue;
      let meta;
      try {
        meta = parseBatchMetafile(await vault.adapter.read(p));
      } catch {
        continue;
      }
      if (meta === null) continue;
      for (const e of meta.entries) {
        latest.set(e.path, e.sha ?? DELETED_SHA_HASH);
      }
    }
  }
  return {
    peekLatestPathSha: async (path) => latest.get(path) ?? null,
    paths: () => latest.keys(),
  };
}

// Sweep source №1 (§12.5.A): every content sha any queued batch still
// references — while a batch lives, its blobs must never be reaped.
// (The trash re-platform adds deletedSha values here — DIFF-EDITOR-
// HISTORY-DELETED §5.2.1.) Torn metafiles contribute nothing; their
// repair (and the LOUD discard of their dirs) is the claimer's job.
export async function collectQueueReferencedShas(
  vault: Vault,
  selfPluginId: string,
): Promise<Set<string>> {
  const root = normalizePath(
    `${vault.configDir}/plugins/${selfPluginId}/${QUEUE_DIRNAME}`,
  );
  const out = new Set<string>();
  if (!(await vault.adapter.exists(root))) return out;
  const listing = await vault.adapter.list(root);
  for (const folder of listing.folders) {
    const metaPath = normalizePath(`${folder}/${BATCH_META_FILE}`);
    // A consolidation rewrites meta.json with atomicWriteFile, and during
    // its rename meta.json does not exist for a moment — the old content
    // sits in .ges-bak, the new in .ges-tmp. Read all three: a batch must
    // never look unreferenced (chapter 6, owner 2026-11-22).
    for (const p of [metaPath, stagingPathFor(metaPath, "tmp"), stagingPathFor(metaPath, "bak")]) {
      if (!(await vault.adapter.exists(p))) continue;
      let meta;
      try {
        meta = parseBatchMetafile(await vault.adapter.read(p));
      } catch {
        continue;
      }
      if (meta === null) continue;
      for (const e of meta.entries) {
        if (e.sha !== null) out.add(e.sha);
        // §5.2.1: the Deleted-bin's last-live bytes are referenced ONLY
        // here. Miss this and the blob is unreferenced, the sweep reaps
        // it, and the restore window dies between a delete and its push.
        if (e.deletedSha !== null) out.add(e.deletedSha);
      }
    }
  }
  return out;
}
