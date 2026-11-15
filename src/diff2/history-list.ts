// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// The list of a History tab (TODO 63 step 5, owner 2026-11-14).
//
// GitHub lists a file's commits a page at a time. Before this step History
// read one default page — the 30 newest commits — and older versions could
// not be reached at all. Now the WHOLE list is read and kept in the tab's
// json (HistoryCache), so a restored tab shows it at once:
//
//   - opening a tab (or restoring it), and Ctrl/Cmd+R — the WHOLE list:
//     page 1 shown at once, the rest read in the background, one page after
//     another, then the loading stops. A restored tab shows its saved list
//     until the new one is whole;
//   - after a Sync — only the TOP: page 1; if every commit on it is new,
//     the next page, until a known commit turns up. New rows go on top;
//   - no refresh deletes a version from sync_store or downloads one again:
//     what was known of each version carries over by commit hash (in
//     HistoryCache.writeList). A commit no longer listed (a rewritten
//     branch) leaves the list together with its SHA.
//
// The GitHub rows stay in GitHub's ORDER: the top refresh looks for the
// first known commit in that order. Display sorts by authoring time
// (`mergeVersionList`), which can tie for commits made within a second.
//
// Kept apart from the ItemView so tests — and the integration test against
// real GitHub — drive the same code the tab runs.

import {
  enumeratePushQueueVersions,
  HISTORY_GITHUB_TIMEOUT_MS,
  HISTORY_PAGE_SIZE,
  loadHistoryVersions,
  mergeVersionList,
  type HistoryCommitSource,
  type HistoryVersion,
  type QueueVersionSource,
} from "./history-versions";

/**
 * The top refresh's merge. `old` — the known list; `fetched` — the pages
 * read so far, deduplicated, GitHub's order; `lastPageFull` — the last page
 * read was a whole page. The first commit of `fetched` that `old` knows
 * joins the two: the new commits above it go on top, and whatever `old`
 * had above that commit is gone from the branch. No known commit and the
 * page was whole → read the next page. No known commit on a short page →
 * none of `old` is in the branch any more: the list is `fetched`.
 */
export function mergeTop(
  old: readonly HistoryVersion[],
  fetched: readonly HistoryVersion[],
  lastPageFull: boolean,
): { list: HistoryVersion[]; needMore: boolean } {
  const at = new Map<string, number>();
  old.forEach((v, i) => at.set(v.id, i));
  for (let k = 0; k < fetched.length; k++) {
    const i = at.get(fetched[k].id);
    if (i !== undefined) return { list: [...fetched.slice(0, k), ...old.slice(i)], needMore: false };
  }
  return { list: [...fetched], needMore: lastPageFull };
}

/** Why the GitHub part of the list is missing, old or short; null when current. */
export type HistoryListProblem = null | {
  // nothing of GitHub's list is known — local versions only;
  // the list shown is the saved one (the load failed);
  // a new tab's load failed after some pages — the list is short.
  kind: "local-only" | "saved" | "incomplete";
  tokenExpired: boolean;
};

/** The banner above the list. */
export function historyProblemText(p: NonNullable<HistoryListProblem>): string {
  const text =
    p.kind === "local-only"
      ? "Couldn't load GitHub history — showing local unpushed versions only."
      : p.kind === "saved"
        ? "Couldn't load GitHub history — showing the saved list."
        : "Couldn't load all of the GitHub history — the list is incomplete.";
  // §35 — say WHY when the token is the reason.
  return p.tokenExpired ? `TOKEN EXPIRED! ${text}` : text;
}

export interface HistoryListDeps {
  path: string;
  queue: QueueVersionSource;
  client: HistoryCommitSource;
  branch(): string;
  deviceLabel(): string;
  isTokenExpired?: () => boolean;
  noteAuthError?: (err: unknown) => void;
  // The tab's json (HistoryCache); null → nothing is saved.
  saved: {
    readList(path: string): Promise<HistoryVersion[] | null>;
    writeList(path: string, rows: readonly HistoryVersion[], stillWanted: () => boolean): Promise<boolean>;
  } | null;
  // Every change of what the tab shows: the timeline (local + GitHub rows,
  // newest-first) and the banner's reason.
  show(versions: HistoryVersion[], problem: HistoryListProblem): void;
  logger?: {
    error?(message: string, o?: unknown): void;
    warn?(message: string, o?: unknown): void;
  };
  timeoutMs?: number;
}

type Op = "full" | "top";

// One per History tab (per file). Loads run one at a time; a load asked for
// while another runs waits for it, and loads asked for while one already
// waits join that one (a whole-list load covers a top refresh). A Sync during
// the whole-list load thus refreshes the top right after it.
export class HistoryList {
  // GitHub's list, GitHub's order — null until a WHOLE list is known.
  private known: HistoryVersion[] | null = null;
  private chain: Promise<void> = Promise.resolve();
  private waiting: Promise<void> | null = null;
  private waitingOp: Op = "top";
  private closed = false;

  constructor(private readonly deps: HistoryListDeps) {}

  get path(): string {
    return this.deps.path;
  }

  /** GitHub's rows as last loaded or restored, GitHub's order; null when none whole. */
  get rows(): readonly HistoryVersion[] | null {
    return this.known;
  }

  /** The whole list — opening/restoring the tab, Ctrl/Cmd+R. */
  full(): Promise<void> {
    return this.enqueue("full");
  }

  /** The top only — after a Sync. A whole list must be known; else a whole load. */
  top(): Promise<void> {
    return this.enqueue("top");
  }

  /** The tab closed: stop loading, never write its json again. */
  close(): void {
    this.closed = true;
  }

  private enqueue(op: Op): Promise<void> {
    if (this.waiting !== null) {
      if (op === "full") this.waitingOp = "full";
      return this.waiting;
    }
    this.waitingOp = op;
    const run = this.chain
      .then(async () => {
        this.waiting = null;
        if (this.closed) return;
        if (this.waitingOp === "full" || this.known === null) await this.loadFull();
        else await this.loadTop(this.known);
      })
      .catch((err) => {
        // Never thrown at a caller: the tab keeps what it shows.
        this.deps.logger?.error?.("diff2 history: loading the list failed", { path: this.deps.path, err: `${err}` });
      });
    this.waiting = run;
    this.chain = run;
    return run;
  }

  private page(n: number) {
    const d = this.deps;
    return loadHistoryVersions(
      d.queue,
      d.client,
      d.path,
      d.branch(),
      d.deviceLabel(),
      d.isTokenExpired,
      d.noteAuthError,
      d.timeoutMs ?? HISTORY_GITHUB_TIMEOUT_MS,
      n,
    );
  }

  private failed(r: { githubErrorText?: string; tokenExpired: boolean }, page: number): void {
    // The user sees "Couldn't load GitHub history" — an ERROR (owner, 2026-10-08).
    this.deps.logger?.error?.("diff2 history: could not load the GitHub history", {
      path: this.deps.path,
      page,
      tokenExpired: r.tokenExpired,
      err: r.githubErrorText,
    });
  }

  private async save(rows: readonly HistoryVersion[]): Promise<void> {
    try {
      await this.deps.saved?.writeList(this.deps.path, rows, () => !this.closed);
    } catch (err) {
      this.deps.logger?.warn?.("History cache: the list was not saved", { path: this.deps.path, err: `${err}` });
    }
  }

  private async loadFull(): Promise<void> {
    // A restored tab: its saved list at once, kept until the new one is whole.
    if (this.known === null && this.deps.saved) {
      const saved = await this.deps.saved.readList(this.deps.path).catch(() => null);
      if (this.closed) return;
      if (saved !== null) {
        this.known = saved;
        const local = await enumeratePushQueueVersions(this.deps.queue, this.deps.path, this.deps.deviceLabel());
        if (this.closed) return;
        this.deps.show(mergeVersionList(local, saved), null);
      }
    }
    const hadList = this.known !== null;
    const acc: HistoryVersion[] = [];
    const seen = new Set<string>();
    for (let n = 1; ; n++) {
      const r = await this.page(n);
      if (this.closed) return;
      if (r.githubError) {
        this.failed(r, n);
        if (this.known !== null) this.deps.show(mergeVersionList(r.local, this.known), { kind: "saved", tokenExpired: r.tokenExpired });
        else this.deps.show(mergeVersionList(r.local, acc), { kind: acc.length > 0 ? "incomplete" : "local-only", tokenExpired: r.tokenExpired });
        return;
      }
      let added = 0;
      for (const v of r.remote) {
        if (seen.has(v.id)) continue; // a commit pushed meanwhile shifts the pages down by one
        seen.add(v.id);
        acc.push(v);
        added += 1;
      }
      // A short page ends the list; so does a page that brought nothing new.
      const more = r.remote.length === HISTORY_PAGE_SIZE && added > 0;
      if (!more) {
        this.known = acc;
        this.deps.show(mergeVersionList(r.local, acc), null);
        await this.save(acc);
        return;
      }
      // A new tab grows as pages arrive; a restored one keeps its saved list.
      if (!hadList) this.deps.show(mergeVersionList(r.local, acc), null);
    }
  }

  private async loadTop(old: HistoryVersion[]): Promise<void> {
    const fetched: HistoryVersion[] = [];
    const seen = new Set<string>();
    for (let n = 1; ; n++) {
      const r = await this.page(n);
      if (this.closed) return;
      if (r.githubError) {
        this.failed(r, n);
        this.deps.show(mergeVersionList(r.local, old), { kind: "saved", tokenExpired: r.tokenExpired });
        return;
      }
      let added = 0;
      for (const v of r.remote) {
        if (seen.has(v.id)) continue;
        seen.add(v.id);
        fetched.push(v);
        added += 1;
      }
      const m = mergeTop(old, fetched, r.remote.length === HISTORY_PAGE_SIZE && added > 0);
      if (m.needMore) continue;
      const changed = m.list.length !== old.length || m.list.some((v, i) => v.id !== old[i].id);
      this.known = m.list;
      this.deps.show(mergeVersionList(r.local, m.list), null);
      if (changed) await this.save(m.list);
      return;
    }
  }
}
