import { describe, it, beforeAll, afterEach, expect } from "vitest";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getDefaultBranchHead,
  integrationEnabled,
  requireEnv,
  uniqueBranchName,
} from "../../helpers";
import { createSync2Client, intSyncMode, Sync2TestClient } from "../sync2/helpers";
import { HistoryList } from "../../../../src/diff2/history-list";
import { HistoryCache } from "../../../../src/diff2/history-cache";
import type { HistoryCommitSource } from "../../../../src/diff2/history-versions";
import { calculateGitBlobSHA } from "../../../../src/utils";
import manifest from "../../../../manifest.json";

// TODO 63 step 5 (owner, 2026-11-14: "так, додай всі чотири в інтеграцію")
// — a file with a LONG history against real GitHub. History used to read one
// default page (30 commits); now it reads the whole list, 100 per page, and
// after a Sync only the top. The same code the History tab runs
// (HistoryList + HistoryCache) against GitHub's real paging:
//   1. 150 commits → the whole list, page 100 + page 50, GitHub's order,
//      no duplicate, no gap;
//   2. versions opened from both pages, then a whole reload (Ctrl/Cmd+R, or
//      the tab restored): their SHAs stay in the json — no download again;
//   3. one more commit → the top refresh reads ONLY page 1; 151 rows;
//   4. 101 more commits → the top refresh reads page 2 too, until a known
//      commit turns up.
//
// The commits are made through the Contents API, ONE request each (the
// previous PUT's blob SHA is the next one's `sha`), strictly one after
// another, paced under GitHub's limit for content-creating requests
// (80 a minute). ~252 commits ≈ 5 minutes.
//
// Skipped in the split run (owner, 2026-11-15: "так, пропускай у split"):
// it never syncs, so the second shape would only repeat it — and spend
// another ~250 of GitHub's ~500 content-creating requests an hour.

const PATH = "History/long.md";
const GH = "https://api.github.com";
const PACE_MS = 1000;

describe.skipIf(!integrationEnabled() || intSyncMode() === "split")("diff2 — History of a file with a long history", () => {
  let client: Sync2TestClient | undefined;
  let branch: string;
  let blobSha: string | null = null;
  const made: string[] = []; // commit SHAs, oldest first
  let lastPut = 0;

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  afterEach(async () => {
    client?.cleanup();
    await deleteBranchIfExists(branch);
  });

  // One commit of PATH — one request.
  const commit = async (n: number): Promise<void> => {
    const { token, owner, repo } = requireEnv();
    const wait = lastPut + PACE_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastPut = Date.now();
    const body: Record<string, unknown> = {
      message: `long history ${n}`,
      content: Buffer.from(`version ${n}\n`).toString("base64"),
      branch,
    };
    if (blobSha) body.sha = blobSha;
    const res = await fetch(`${GH}/repos/${owner}/${repo}/contents/${PATH}`, {
      method: "PUT",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (res.status === 403 || res.status === 429) {
      // A limit of GitHub's, not a defect of ours.
      throw new Error(`GitHub limit while making commit ${n} (${res.status}): ${text}`);
    }
    if (res.status !== 200 && res.status !== 201) throw new Error(`commit ${n} → ${res.status}: ${text}`);
    const json = JSON.parse(text) as { content: { sha: string }; commit: { sha: string } };
    blobSha = json.content.sha;
    made.push(json.commit.sha);
  };
  const commits = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) await commit(made.length);
  };

  // The commit list of a branch is read eventually-consistently: wait until
  // its top is the last commit made.
  const settled = async (): Promise<void> => {
    const last = made[made.length - 1];
    for (let i = 0; i < 30; i++) {
      const top = await client!.client.listCommitsForPath({ path: PATH, branch, perPage: 1, retry: true });
      if (top[0]?.sha === last) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("GitHub's commit list never showed the last commit");
  };

  it(
    "150 → 151 → 252 versions: the whole list, then only the top",
    async () => {
      // Fresh on every attempt (the integration config retries a failed test).
      made.length = 0;
      blobSha = null;
      branch = uniqueBranchName("diff2-history-long");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
      client = await createSync2Client({ branch });
      const c = client;

      // What the tab asks GitHub for: pages of the list, versions' bytes.
      let pages: number[] = [];
      let downloads = 0;
      const source: HistoryCommitSource = {
        listCommitsForPath: (a) => {
          pages.push(a.page ?? 1);
          return c.client.listCommitsForPath({ ...a, retry: true });
        },
      };
      const cache = (): HistoryCache =>
        new HistoryCache({
          vault: c.vault,
          selfPluginId: manifest.id,
          syncStore: c.syncStore,
          computeSha: calculateGitBlobSHA,
        });
      const tab = (hc: HistoryCache): HistoryList =>
        new HistoryList({
          path: PATH,
          queue: c.queue,
          client: source,
          branch: () => branch,
          deviceLabel: () => "int",
          saved: hc,
          show: () => {},
        });
      const open = async (hc: HistoryCache, commitSha: string): Promise<string> => {
        const got = await hc.versionBytes(PATH, commitSha, async () => {
          downloads += 1;
          const r = await c.client.getContentsAtRef({ path: PATH, ref: commitSha, retry: true });
          // A COPY: a small Buffer sits in Node's shared pool, and its
          // `.buffer` is the whole pool — other requests' bytes included.
          return r === null ? null : { bytes: Uint8Array.from(Buffer.from(r.content, "base64")).buffer, sha: r.sha };
        });
        if (got.deleted) throw new Error(`version ${commitSha} reads as absent`);
        return new TextDecoder().decode(got.bytes);
      };
      const newestFirst = () => [...made].reverse();

      // ── 1. 150 commits → the whole list: page 100 + page 50 ───────────
      await commits(150);
      await settled();
      const hc1 = cache();
      const list1 = tab(hc1);
      await list1.full();
      expect(pages).toEqual([1, 2]);
      expect(list1.rows?.map((r) => r.id)).toEqual(newestFirst()); // GitHub's order, no gap, no duplicate
      expect(new Set(list1.rows?.map((r) => r.id)).size).toBe(150);

      // ── 2. versions from both pages, then a whole reload ─────────────
      const onPage1 = made[149]; // the newest
      const onPage2 = made[10]; // deep in page 2
      expect(await open(hc1, onPage1)).toBe("version 149\n");
      expect(await open(hc1, onPage2)).toBe("version 10\n");
      expect(downloads).toBe(2);
      // The tab restored after a restart: a new cache and list, the json
      // on disk. The saved list comes back whole, then is reloaded whole.
      pages = [];
      const hc2 = cache();
      expect((await hc2.readList(PATH))?.length).toBe(150);
      const list2 = tab(hc2);
      await list2.full();
      expect(pages).toEqual([1, 2]);
      expect(await open(hc2, onPage1)).toBe("version 149\n");
      expect(await open(hc2, onPage2)).toBe("version 10\n");
      expect(downloads).toBe(2); // no version downloaded again

      // ── 3. one more commit → the top refresh reads ONLY page 1 ───────
      await commits(1);
      await settled();
      pages = [];
      await list2.top();
      expect(pages).toEqual([1]);
      expect(list2.rows).toHaveLength(151);
      expect(list2.rows?.map((r) => r.id)).toEqual(newestFirst());

      // ── 4. 101 more → page 2 too, until a known commit ───────────────
      await commits(101);
      await settled();
      pages = [];
      await list2.top();
      expect(pages).toEqual([1, 2]);
      expect(list2.rows).toHaveLength(252);
      expect(list2.rows?.map((r) => r.id)).toEqual(newestFirst());
      // The SHAs opened in step 2 are still in the json after both refreshes.
      expect(await open(hc2, onPage2)).toBe("version 10\n");
      expect(downloads).toBe(2);
    },
    20 * 60_000,
  );
});
