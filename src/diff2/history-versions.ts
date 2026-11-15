// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy.
//
// Phase 7 (History) data layer — DIFF-EDITOR-HISTORY-DELETED.md §4.7 stage 7a.0.
//
// A file's history is assembled from TWO sources:
//   - GitHub commits touching the path (`GithubClient.listCommitsForPath`),
//     identified by COMMIT-sha;
//   - local, not-yet-pushed versions sitting in `.push-queue/`
//     (`enumeratePushQueueVersions`), identified by their batch id.
//
// Merge design (with the user, 2026-07-03):
//   - Uniform row = { local, date, id, deviceLabel }. `id` is the
//     open-handle: a batchId when local (bytes via
//     `PushQueue.readFile(id, path)`), a commit-sha when remote (bytes via
//     `getContentsAtRef(id)`); `local` tells the opener which.
//   - `date` is the TRUE local authoring moment, not the push moment: for
//     GitHub rows we parse it out of the sync2 commit message
//     (`parseLocalTimestamp`) and fall back to the git committer date only
//     for commits this plugin didn't write. `deviceLabel` = provenance
//     (`parseDeviceSuffix`, "unknown" for foreign commits).
//   - NO lossy dedup. GitHub commit-shas and local push-queue blob-shas
//     are different namespaces, so "dedup by sha" across sources can never
//     match; and per [[feedback-preserve-all-commits]] two local edits at
//     different moments with identical bytes are two real artifacts.
//     Merge = concat + chronological sort (newest-first). In normal
//     operation the lists are disjoint anyway — the push-queue holds only
//     UNpushed batches; once pushed a batch leaves the queue and reappears
//     as a GitHub commit.

import {
  parseDeviceSuffix,
  parseLocalTimestamp,
} from "../sync2/commit-message";
import { AuthError } from "../errors";

/** One row in a file's history timeline. */
export interface HistoryVersion {
  // true  → `id` is a push-queue batchId (open via readFile(id, path));
  // false → `id` is a commit-sha    (open via getContentsAtRef(id)).
  local: boolean;
  // Epoch-ms local authoring moment (see module header).
  date: number;
  id: string;
  // Provenance ("who") — device label; "unknown" for foreign commits.
  deviceLabel: string;
}

/** Raw shape returned by `GithubClient.listCommitsForPath`. */
export type GithubCommit = { sha: string; date: string; message: string };

/**
 * 7a.3 — format a version's epoch-ms into the 20-char conflict-timestamp shape
 * ("YYYY-MM-DDTHH-MM-SSZ") that `formatConflictTimestamp` renders. Used for a
 * history editor's display fields (tab title + diff-marker date); display-only,
 * not part of any id. Both entry builders (main.ts open + the view's remount)
 * call this so the title can't drift.
 */
export function historyIsoTimestamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/T(\d{2}):(\d{2}):(\d{2})/, "T$1-$2-$3");
}

/** Minimal PushQueue surface this module reads — `list()` + `read(id)`. */
export interface QueueVersionSource {
  list(): Promise<string[]>;
  read(id: string): Promise<{ id: string; createdAt: number; files: string[] }>;
}

/** Minimal GithubClient surface the history list needs. */
export interface HistoryCommitSource {
  listCommitsForPath(args: {
    path: string;
    branch: string;
    perPage?: number;
    page?: number;
  }): Promise<GithubCommit[]>;
}

// GitHub's largest page of a commit list (TODO 63 step 5, owner 2026-11-14):
// one request holds the whole history of most files. A page this long means
// there may be more.
export const HISTORY_PAGE_SIZE = 100;

/**
 * Local, not-yet-pushed versions of `path` from the push-queue, one per
 * batch whose snapshot includes the path. `deviceLabel` is this device's
 * current label (the batch has no commit message yet — it is written at
 * push time from the same label). Ordering is left to `mergeVersionList`.
 */
export async function enumeratePushQueueVersions(
  queue: QueueVersionSource,
  path: string,
  deviceLabel: string,
): Promise<HistoryVersion[]> {
  const out: HistoryVersion[] = [];
  for (const id of await queue.list()) {
    const batch = await queue.read(id);
    if (batch.files.includes(path)) {
      out.push({ local: true, date: batch.createdAt, id, deviceLabel });
    }
  }
  return out;
}

/** One GitHub commit as a History row (see the module header). */
export function remoteVersion(c: GithubCommit): HistoryVersion {
  return {
    local: false,
    // Prefer the authoring moment from the message; fall back to the git
    // committer date. `Date.parse` yields NaN (not null) on a malformed
    // date, so `|| 0` keeps the row sortable (sorts as oldest) — GitHub
    // always returns a date, so this is belt-and-braces.
    date: parseLocalTimestamp(c.message) ?? (Date.parse(c.date) || 0),
    id: c.sha,
    deviceLabel: parseDeviceSuffix(c.message),
  };
}

/**
 * Merge local (push-queue) + GitHub rows (`remoteVersion` of each commit:
 * its `date`/`deviceLabel` parsed from the message — true authoring moment
 * + provenance — with the git committer date as a fallback for commits
 * this plugin didn't write) into one newest-first timeline. The History
 * list keeps its GitHub rows in GitHub's own order (TODO 63 step 5) and
 * sorts only here, for display. No lossy dedup — see the module header.
 * Pure; does not mutate its inputs.
 */
export function mergeVersionList(
  local: readonly HistoryVersion[],
  remote: readonly HistoryVersion[],
): HistoryVersion[] {
  const merged = [...local, ...remote];
  // Newest-first. Deterministic tie-break by `id` so equal timestamps
  // sort stably across engines.
  merged.sort((a, b) => b.date - a.date || b.id.localeCompare(a.id));
  return merged;
}

/**
 * 7a.2 — one load of a file's versions for the diff2-history view: the local
 * ones and ONE page (`page`, HISTORY_PAGE_SIZE rows) of GitHub's list, the
 * GitHub rows in GitHub's order (TODO 63 step 5: the list is paged and kept
 * in that order; `mergeVersionList` sorts for display).
 * Local (push-queue) versions are read FIRST and always returned — they need no
 * network and can't throw. GitHub commits are then loaded, but a failure (offline
 * / token-not-set / rate-limited) is CAUGHT and surfaced as `githubError:true`
 * rather than hiding the local unpushed versions (the view renders local-only +
 * a warning). Extracted from the view so this local-always contract is unit-
 * testable without an Obsidian ItemView runtime.
 */
// How long History waits for GitHub's list of versions before it shows the
// local ones with "GitHub did not answer" (owner, 2026-10-25).
export const HISTORY_GITHUB_TIMEOUT_MS = 30_000;

export async function loadHistoryVersions(
  queue: QueueVersionSource,
  client: HistoryCommitSource,
  path: string,
  branch: string,
  deviceLabel: string,
  // §35 — every GitHub interaction begins by checking the token-expired latch.
  // When set, we DON'T touch the network: return local-only + tokenExpired:true
  // so the view shows the "TOKEN EXPIRED!" variant. noteAuthError latches the
  // marker if a first-time 401/403 slips through here (marker not yet set), so
  // this path becomes a full participant in the §35 gate.
  isTokenExpired?: () => boolean,
  noteAuthError?: (err: unknown) => void,
  // GitHub that does not answer at all ends like an error (owner,
  // 2026-10-25: History sat on "Loading…" for minutes).
  githubTimeoutMs = HISTORY_GITHUB_TIMEOUT_MS,
  page = 1,
): Promise<{
  local: HistoryVersion[];
  // This page's GitHub rows, newest-first as GitHub lists them; how many
  // commits GitHub returned is `remote.length` (HISTORY_PAGE_SIZE → maybe more).
  remote: HistoryVersion[];
  githubError: boolean;
  // Why the GitHub part failed — for the log (owner, 2026-10-08: an error
  // the user sees must reach the log too).
  githubErrorText?: string;
  tokenExpired: boolean;
}> {
  const local = await enumeratePushQueueVersions(queue, path, deviceLabel);
  // Pre-flight gate: a latched token short-circuits before the network.
  if (isTokenExpired?.() ?? false) {
    return {
      local,
      remote: [],
      githubError: true,
      tokenExpired: true,
    };
  }
  let github: GithubCommit[] = [];
  let githubError = false;
  let githubErrorText: string | undefined;
  let tokenExpired = false;
  try {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`GitHub did not answer within ${Math.round(githubTimeoutMs / 1000)} s`)),
        githubTimeoutMs,
      );
    });
    try {
      github = await Promise.race([
        client.listCommitsForPath({ path, branch, perPage: HISTORY_PAGE_SIZE, page }),
        timeout,
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  } catch (err) {
    githubError = true;
    githubErrorText = String(err);
    if (err instanceof AuthError) {
      tokenExpired = true;
      noteAuthError?.(err); // latch the marker so the rest of the UI reflects it
    }
  }
  return { local, remote: github.map(remoteVersion), githubError, githubErrorText, tokenExpired };
}

// ── A row whose commit DELETED the file (owner, 2026-10-08) ─────────────────
// `listCommitsForPath` lists every commit that touched the path, deletions
// included. A deletion is a version too: the file is ABSENT there, so the
// History editor opens it like a delete-vs-modify conflict — an EMPTY side
// against the current file, labelled by its date (no "deleted" mark in the
// editor, the same as delete-vs-modify and the Deleted mode). No up-front
// checks: the 404 on open tells, and the row says "deleted in this version"
// from then on.

/** A GitHub version's content (base64), or `deleted` when the file is absent at that commit. */
export async function fetchRemoteVersionContent(
  client: {
    getContentsAtRef(args: { path: string; ref: string; retry?: boolean }): Promise<{ content: string; sha: string } | null>;
  },
  path: string,
  id: string,
): Promise<{ deleted: false; content: string; sha: string } | { deleted: true }> {
  const contents = await client.getContentsAtRef({ path, ref: id, retry: true });
  // `sha` is GitHub's blob SHA of the version — the History cache checks the
  // SHA it computes from the bytes against it (TODO 63).
  return contents === null
    ? { deleted: true }
    : { deleted: false, content: contents.content, sha: contents.sha };
}

/** The "who" column of a History row. */
export function historyRowWhoText(v: HistoryVersion): string {
  return v.local ? `${v.deviceLabel} · not pushed` : v.deviceLabel;
}

/** A row found (on opening) to be a deletion: an ICON with a hint, not words —
 *  less space (owner, 2026-10-08). */
export const HISTORY_DELETED_MARK = { icon: "trash-2", hint: "Deleted in this version" } as const;
