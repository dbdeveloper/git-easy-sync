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
// Format:
//   { "path": "notes/a.md",
//     "complete": true,
//     "versions": [ { "commit": "<commit hash>", "date": <ms>,
//                     "device": "<label>", "blob": <b> }, … ] }
// where <b> is the version's blob SHA (40 hex), "absent" (the file does
// not exist in that commit), or null (not downloaded yet).
//
// `versions` is the file's whole GitHub list in GitHub's order (step 5);
// `date`/`device` are what the row shows (parsed from the commit message
// once — the message itself is not kept). `complete` says the list is the
// WHOLE list: a version opened before the list was first saved writes a
// bare `{commit, blob}` entry, and such a fragment must never pass for a
// list (a refresh after Sync would find a "known" commit in it and stop).
//
// The engine must not import diff2 (architecture test): main.ts hands
// `historyReferencedShas` to Sync2Manager as an injected sweep source,
// the way the Deleted bin's `referencedShas` reaches it.

import { normalizePath, type Vault } from "obsidian";
import type SyncStore from "../sync2/sync-store";
import { atomicWriteFile } from "../sync2/atomic-write";
import { calculateGitBlobSHA } from "../utils";
import type { HistoryVersion } from "./history-versions";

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

// ── Opening a version (TODO 63 step 3) ──────────────────────────────────

/** What one GitHub version is: its bytes, or "the file is absent there". */
export type HistoryVersionBytes =
  | { deleted: false; bytes: ArrayBuffer }
  | { deleted: true };

type VersionBlob = string | "absent" | null;
interface TabEntry {
  commit: string;
  blob: VersionBlob;
  // Only on entries the list wrote (see the format above).
  date?: number;
  device?: string;
}
interface TabFile {
  path: string;
  complete?: boolean;
  versions: TabEntry[];
}

export interface HistoryCacheDeps {
  vault: Vault;
  selfPluginId: string;
  syncStore: SyncStore;
  computeSha(bytes: ArrayBuffer): Promise<string>;
  logger?: { info(msg: string, data?: unknown): void; warn(msg: string, data?: unknown): void };
}

// One per plugin instance. Holds NO copy of any json in memory (a RESET
// wipes `.runtime/` under open tabs): every lookup reads the file. What it
// does hold is ONE queue for every change to the folder — writes and the
// reconcile's deletions alike — so two writers of one tab's json (two
// versions opened at once; later, the list refresh) never lose each
// other's entry, and a deletion can never land between a write's read and
// its rename (which would bring the json back). Writes are one per
// downloaded version and one per changed list, so a single queue costs
// nothing.
export class HistoryCache {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: HistoryCacheDeps) {}

  // Named by a hash of the file's path, not the path itself: a path has
  // "/" in it and can exceed the length limit of a file name. The path is
  // kept inside the json.
  async jsonPath(filePath: string): Promise<string> {
    const name = await calculateGitBlobSHA(
      new TextEncoder().encode(filePath).buffer as ArrayBuffer,
    );
    return normalizePath(
      `${historyDir(this.deps.vault, this.deps.selfPluginId)}/${name}.json`,
    );
  }

  /**
   * The bytes of a GitHub version of `filePath` at `commit`.
   *
   * Known and on disk → read from sync_store, NO network request.
   * Otherwise `download()` (one request) → the SHA is computed from the
   * bytes → `retain` (a pin; the write is skipped when the blob is already
   * stored) → the SHA goes into the tab's json → unpin. That order is what
   * keeps a sweep from reaping the version: pinned until the json names it,
   * and an unpin during a sweep keeps protecting until that sweep ends.
   * A failure to cache never fails the open — the bytes are returned.
   */
  async versionBytes(
    filePath: string,
    commit: string,
    download: () => Promise<{ bytes: ArrayBuffer; sha?: string } | null>,
  ): Promise<HistoryVersionBytes> {
    const known = await this.lookup(filePath, commit);
    if (known === "absent") return { deleted: true };
    if (known !== null) {
      const bytes = await this.deps.syncStore.getBlobFromSyncStore(known, new Set());
      if (bytes !== null) return { deleted: false, bytes };
      // Named but gone (or damaged): download again below.
    }
    const got = await download();
    if (got === null) {
      await this.record(filePath, commit, "absent").catch((err) =>
        this.deps.logger?.warn("History cache: could not record a deleted version", { filePath, err: `${err}` }),
      );
      return { deleted: true };
    }
    await this.store(filePath, commit, got.bytes, got.sha);
    return { deleted: false, bytes: got.bytes };
  }

  private async store(
    filePath: string,
    commit: string,
    bytes: ArrayBuffer,
    githubSha: string | undefined,
  ): Promise<void> {
    const owner = `history:${filePath}`; // one tab per file → one owner per tab
    let sha: string | null = null;
    try {
      sha = await this.deps.computeSha(bytes);
      if (githubSha !== undefined && githubSha !== sha) {
        // Not what GitHub says it sent — do not file it under either name.
        this.deps.logger?.warn("History cache: version not cached, its SHA does not match GitHub's", {
          filePath,
          commit: commit.slice(0, 7),
        });
        sha = null;
        return;
      }
      await this.deps.syncStore.retain(owner, sha, async () => bytes);
      await this.record(filePath, commit, sha);
    } catch (err) {
      this.deps.logger?.warn("History cache: version not cached", { filePath, err: `${err}` });
    } finally {
      if (sha !== null) this.deps.syncStore.unpin(owner, sha);
    }
  }

  private async lookup(filePath: string, commit: string): Promise<VersionBlob> {
    const tab = await this.readTab(filePath);
    return tab?.versions.find((v) => v.commit === commit)?.blob ?? null;
  }

  private async readTab(filePath: string): Promise<TabFile | null> {
    const p = await this.jsonPath(filePath);
    if (!(await this.deps.vault.adapter.exists(p))) return null;
    try {
      const raw = JSON.parse(await this.deps.vault.adapter.read(p)) as Partial<TabFile>;
      if (raw.path !== filePath || !Array.isArray(raw.versions)) throw new Error("not a tab file");
      return { path: filePath, complete: raw.complete === true, versions: raw.versions };
    } catch (err) {
      // Damaged: read as empty — the next write replaces it.
      this.deps.logger?.warn("History cache: a damaged tab file was ignored", { filePath, err: `${err}` });
      return null;
    }
  }

  // Run `job` after every change queued before it (see the class note).
  private queued<T>(job: () => Promise<T>): Promise<T> {
    const next = this.tail.catch(() => {}).then(job);
    this.tail = next;
    return next;
  }

  // Set one version's blob in the tab's json.
  private record(filePath: string, commit: string, blob: "absent" | string): Promise<void> {
    return this.queued(async () => {
      const tab = (await this.readTab(filePath)) ?? { path: filePath, versions: [] };
      const entry = tab.versions.find((v) => v.commit === commit);
      if (entry) entry.blob = blob;
      else tab.versions.push({ commit, blob }); // the next list write drops it if not listed
      await this.writeTab(tab);
    });
  }

  private async writeTab(tab: TabFile): Promise<void> {
    await this.ensureDir();
    await atomicWriteFile(
      this.deps.vault,
      await this.jsonPath(tab.path),
      new TextEncoder().encode(JSON.stringify(tab)).buffer as ArrayBuffer,
    );
  }

  // ── The list of versions (TODO 63 step 5) ──────────────────────────────

  /**
   * The saved GitHub list of `filePath`, in GitHub's order — or null when
   * no WHOLE list was saved (no json, a damaged one, or only versions
   * opened before the first list arrived).
   */
  readList(filePath: string): Promise<HistoryVersion[] | null> {
    return this.queued(async () => {
      const tab = await this.readTab(filePath);
      if (!tab?.complete) return null;
      const out: HistoryVersion[] = [];
      for (const v of tab.versions) {
        if (typeof v.date !== "number" || typeof v.device !== "string") continue;
        out.push({ local: false, date: v.date, id: v.commit, deviceLabel: v.device });
      }
      return out;
    });
  }

  /**
   * Save `rows` — the WHOLE GitHub list, in GitHub's order — as the tab's
   * list. What was already known of a version (its blob SHA, or "absent")
   * carries over by commit hash; a commit that is no longer listed leaves
   * the json with its SHA (the sweep decides about the blob). Nothing is
   * re-downloaded.
   *
   * `stillWanted` (is the tab still open?) is asked INSIDE the queued job,
   * right before the write. A tab closing between a check made earlier
   * and the queueing would put its reconcile AHEAD of this write — and
   * the write would bring back the json of a closed tab for good.
   * Returns whether it wrote.
   */
  writeList(
    filePath: string,
    rows: readonly HistoryVersion[],
    stillWanted: () => boolean,
  ): Promise<boolean> {
    return this.queued(async () => {
      if (!stillWanted()) return false;
      const old = await this.readTab(filePath);
      const known = new Map<string, VersionBlob>();
      for (const v of old?.versions ?? []) known.set(v.commit, v.blob);
      await this.writeTab({
        path: filePath,
        complete: true,
        versions: rows.map((r) => ({
          commit: r.id,
          date: r.date,
          device: r.deviceLabel,
          blob: known.get(r.id) ?? null,
        })),
      });
      return true;
    });
  }

  /**
   * The reconcile (TODO 63 step 4) — the ONE way the cache is released:
   * delete every file in the folder whose History tab is not open. The
   * caller runs the standalone sweep afterwards; the versions themselves
   * are never deleted here.
   *
   * `openPaths` — the files of the open History tabs. Staging leftovers of
   * atomicWriteFile (`<name>.ges-tmp.json`, `<name>.ges-bak.json`) go with
   * their tab; for an OPEN tab they go only at `startup`, when nothing can
   * be mid-write — at a tab close, another tab's write may be using them.
   *
   * Returns how many files were deleted.
   */
  reconcile(openPaths: Iterable<string>, opts: { startup: boolean }): Promise<number> {
    const paths = [...openPaths];
    return this.queued(async () => {
      const dir = historyDir(this.deps.vault, this.deps.selfPluginId);
      if (!(await this.deps.vault.adapter.exists(dir))) return 0;
      const open = new Set<string>();
      for (const p of paths) {
        const j = await this.jsonPath(p);
        open.add(j.slice(j.lastIndexOf("/") + 1, -".json".length));
      }
      let removed = 0;
      for (const file of (await this.deps.vault.adapter.list(dir)).files) {
        const base = file.slice(file.lastIndexOf("/") + 1);
        const name = base.split(".")[0];
        const isJson = base === `${name}.json`;
        if (open.has(name) && (isJson || !opts.startup)) continue;
        await this.deps.vault.adapter.remove(file);
        removed += 1;
      }
      return removed;
    });
  }

  private async ensureDir(): Promise<void> {
    const dir = historyDir(this.deps.vault, this.deps.selfPluginId);
    if (await this.deps.vault.adapter.exists(dir)) return;
    let acc = "";
    for (const part of dir.split("/")) {
      acc = acc === "" ? part : `${acc}/${part}`;
      if (!(await this.deps.vault.adapter.exists(acc))) await this.deps.vault.adapter.mkdir(acc);
    }
  }
}
