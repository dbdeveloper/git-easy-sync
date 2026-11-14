// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// The History cache (TODO 63, owner 2026-11-14).
//
// History keeps the versions it downloads in sync_store — the same
// content-addressed folder the engine uses, so a version stored once
// serves every tab, the queue and the journal alike. What holds a version
// there is `.runtime/history/<tab>.json`, one per open History tab: the
// file's path and, per commit, the blob SHA of that version once it has
// been downloaded. Closing a tab deletes its json and a sweep then removes
// whatever nothing else refers to. Files are never deleted directly.
//
// Format (version entries grow the list's own fields in step 5):
//   { "path": "notes/a.md",
//     "versions": [ { "commit": "<commit hash>", "blob": <b> }, … ] }
// where <b> is the version's blob SHA (40 hex), "absent" (the file does
// not exist in that commit), or null (not downloaded yet).
//
// The engine must not import diff2 (architecture test): main.ts hands
// `historyReferencedShas` to Sync2Manager as an injected sweep source,
// the way the Deleted bin's `referencedShas` reaches it.

import { normalizePath, type Vault } from "obsidian";

export function historyDir(vault: Vault, selfPluginId: string): string {
  return normalizePath(
    `${vault.configDir}/plugins/${selfPluginId}/.runtime/history`,
  );
}

const SHA_RE = /^[0-9a-f]{40}$/;

// The sweep's view of the open History tabs: every blob SHA any tab's json
// names.
//
// ⚠️ It reads EVERY file in the folder, not only `*.json`: the tab's json
// is rewritten with atomicWriteFile, which renames the old file aside
// (`<tab>.ges-bak.json`) before it renames the new one (`<tab>.ges-tmp.json`)
// into place. A sweep that reads in that gap finds no `<tab>.json`; the
// staging files are what keep the tab's versions referenced. A leftover
// staging file only keeps a few blobs longer — never removes one.
//
// A damaged file reads as empty, with a warning, and the others still
// count (TODO 63 plan; the conflict ledger does the same). A History
// version can always be downloaded again, so the cost is requests, never
// data — while failing the whole sweep would let one bad file stop all
// garbage collection for good.
//
// No folder (first run, after a RESET) → no references.
export async function historyReferencedShas(
  vault: Vault,
  selfPluginId: string,
  logger?: { warn(msg: string, data?: unknown): void },
): Promise<Set<string>> {
  const out = new Set<string>();
  const dir = historyDir(vault, selfPluginId);
  if (!(await vault.adapter.exists(dir))) return out;
  const listing = await vault.adapter.list(dir);
  for (const file of listing.files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await vault.adapter.read(file));
    } catch (err) {
      logger?.warn("History cache: a damaged tab file was ignored", {
        file,
        err: `${err}`,
      });
      continue;
    }
    const versions = (parsed as { versions?: unknown } | null)?.versions;
    if (!Array.isArray(versions)) continue;
    for (const v of versions) {
      const blob = (v as { blob?: unknown } | null)?.blob;
      if (typeof blob === "string" && SHA_RE.test(blob)) out.add(blob);
    }
  }
  return out;
}
