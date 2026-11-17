// TODO 63 step 5 (owner, 2026-11-14) — the WHOLE list of a file's GitHub
// versions. History used to read one default page (30 commits): older
// versions could not be reached. Now:
//   - opening/restoring a tab and Ctrl/Cmd+R read the whole list — page 1
//     shown at once, the rest in the background; a restored tab shows its
//     saved list until the new one is whole;
//   - after a Sync only the top is read: page 1, and the next page only
//     while every commit on it is new;
//   - no refresh downloads a version again (the SHAs carry over — see
//     history-cache.test.ts) and the json is written only for a WHOLE list.

import { describe, it, expect, beforeEach } from "vitest";
import { HistoryList, historyProblemText, mergeTop, type HistoryListProblem } from "../../src/diff2/history-list";
import { HISTORY_PAGE_SIZE, remoteVersion, type GithubCommit, type HistoryVersion } from "../../src/diff2/history-versions";

const row = (id: string): HistoryVersion => ({ local: false, date: 0, id, deviceLabel: "unknown" });
const ids = (rows: readonly HistoryVersion[] | null) => rows?.map((r) => r.id) ?? null;

describe("mergeTop — the refresh after a Sync", () => {
  const old = [row("c3"), row("c2"), row("c1")];

  it("new commits go on top of the first known one", () => {
    expect(mergeTop(old, [row("c5"), row("c4"), row("c3"), row("c2")], false)).toEqual({
      list: [row("c5"), row("c4"), row("c3"), row("c2"), row("c1")],
      needMore: false,
    });
  });

  it("nothing new → the same list", () => {
    expect(ids(mergeTop(old, [row("c3"), row("c2"), row("c1")], false).list)).toEqual(["c3", "c2", "c1"]);
  });

  it("what the old list had above the first known commit is gone from the branch → dropped", () => {
    // c3 was rewritten away; c9 replaced it.
    expect(ids(mergeTop(old, [row("c9"), row("c2"), row("c1")], false).list)).toEqual(["c9", "c2", "c1"]);
  });

  it("🔑 a whole page and not one known commit → read the next page", () => {
    expect(mergeTop(old, [row("n2"), row("n1")], true).needMore).toBe(true);
  });

  it("a short page with no known commit → the old list is gone: the new one is the page", () => {
    expect(mergeTop(old, [row("n2"), row("n1")], false)).toEqual({ list: [row("n2"), row("n1")], needMore: false });
  });

  // Realistic ceiling (owner, 2026-11-15): up to 500 commits per file. At
  // 10× that the cost must grow about 10× — no hidden quadratic work.
  it("scale: 500 and 5 000 versions — linear", () => {
    const input = (n: number) => {
      const o = Array.from({ length: n }, (_, i) => row(`o${i}`));
      return { o, f: [row("new"), ...o.slice(0, HISTORY_PAGE_SIZE - 1)] };
    };
    const small = input(500);
    const big = input(5000);
    const cpuMs = (): number => {
      const u = process.cpuUsage();
      return (u.user + u.system) / 1000;
    };
    // CPU time of THIS process, not the wall clock (2026-11-17): vitest runs
    // each test file in its own process, so other programs and the files
    // running beside this one do not count — only our own work, quadratic
    // or not. The wall clock failed these checks under a load average of
    // 60-280 from other programs.
    const run = ({ o, f }: { o: HistoryVersion[]; f: HistoryVersion[] }) => {
      const t0 = cpuMs();
      for (let k = 0; k < 20; k++) mergeTop(o, f, true);
      return cpuMs() - t0;
    };
    // Interleaved rounds, the best of each size (2026-11-17): a busy
    // machine only ever ADDS time, and taking turns spreads it over both
    // sizes, while a quadratic cost is there in every round. A single try
    // each failed under a load average of 60-90 from other programs.
    run(small);
    let bestSmall = Infinity;
    let bestBig = Infinity;
    for (let round = 0; round < 5; round++) {
      bestSmall = Math.min(bestSmall, run(small));
      bestBig = Math.min(bestBig, run(big));
    }
    expect(bestBig).toBeLessThan(Math.max(bestSmall, 1) * 40);
  });
});

describe("historyProblemText — the banner", () => {
  it("names each case; a latched token says so first", () => {
    expect(historyProblemText({ kind: "local-only", tokenExpired: false })).toBe(
      "Couldn't load GitHub history — showing local unpushed versions only.",
    );
    expect(historyProblemText({ kind: "saved", tokenExpired: false })).toBe(
      "Couldn't load GitHub history — showing the saved list.",
    );
    expect(historyProblemText({ kind: "incomplete", tokenExpired: true })).toBe(
      "TOKEN EXPIRED! Couldn't load all of the GitHub history — the list is incomplete.",
    );
  });
});

// A fake GitHub: the file's commits newest-first, served a page at a time
// exactly as GitHub does (page n = items (n-1)*per_page … n*per_page).
class FakeGithub {
  commits: GithubCommit[] = [];
  pages: number[] = [];
  failPage: number | null = null;
  // A page held until released (to act in the middle of a load).
  gate: { page: number; open: Promise<void> } | null = null;
  ignorePage = false; // a server that answers page 1 to every page

  add(n: number, prefix = "c"): void {
    const start = this.commits.length;
    const fresh = Array.from({ length: n }, (_, i) => ({
      sha: `${prefix}${start + i}`,
      date: new Date(Date.UTC(2026, 0, 1) + (start + i) * 1000).toISOString(),
      message: "edit",
    }));
    this.commits = [...fresh.reverse(), ...this.commits];
  }

  listCommitsForPath = async (a: { perPage?: number; page?: number }): Promise<GithubCommit[]> => {
    const page = a.page ?? 1;
    this.pages.push(page);
    // A loader that never stops would spin on resolved promises, and no
    // test timeout could end it: fail it here instead.
    if (this.pages.length > 50) throw new Error("runaway paging");
    if (this.gate?.page === page) await this.gate.open;
    if (this.failPage === page) throw new Error("offline");
    const per = a.perPage ?? 30;
    const from = this.ignorePage ? 0 : (page - 1) * per;
    return this.commits.slice(from, from + per);
  };
}

class FakeSaved {
  list: HistoryVersion[] | null = null;
  writes = 0;
  readList = async () => (this.list ? [...this.list] : null);
  writeList = async (_p: string, rows: readonly HistoryVersion[], stillWanted: () => boolean) => {
    if (!stillWanted()) return false;
    this.list = [...rows];
    this.writes += 1;
    return true;
  };
}

describe("HistoryList — loading a tab's list", () => {
  let gh: FakeGithub;
  let saved: FakeSaved;
  let shown: Array<{ ids: string[]; problem: HistoryListProblem }>;
  let tokenExpired: boolean;
  const queue = { list: async () => [] as string[], read: async () => ({ id: "", createdAt: 0, files: [] }) };
  const make = () =>
    new HistoryList({
      path: "a.md",
      queue,
      client: gh,
      branch: () => "main",
      deviceLabel: () => "Mac",
      isTokenExpired: () => tokenExpired,
      saved,
      show: (v, problem) => shown.push({ ids: v.map((r) => r.id), problem }),
    });
  const shas = (from: number, to: number) => gh.commits.slice(from, to).map((c) => c.sha);

  beforeEach(() => {
    gh = new FakeGithub();
    saved = new FakeSaved();
    shown = [];
    tokenExpired = false;
  });

  it("🔑 a new tab: page 1 shown at once, then each further page; the whole list saved ONCE", async () => {
    gh.add(250);
    const list = make();
    await list.full();
    expect(gh.pages).toEqual([1, 2, 3]);
    expect(shown.map((s) => s.ids.length)).toEqual([100, 200, 250]);
    expect(ids(list.rows)).toEqual(shas(0, 250)); // GitHub's order, no gaps, no duplicates
    expect(saved.writes).toBe(1);
    expect(ids(saved.list)).toEqual(shas(0, 250));
  });

  it("a short history is one request", async () => {
    gh.add(40);
    await make().full();
    expect(gh.pages).toEqual([1]);
  });

  it("exactly 100 commits → page 2 is asked and comes back empty", async () => {
    gh.add(100);
    const list = make();
    await list.full();
    expect(gh.pages).toEqual([1, 2]);
    expect(list.rows).toHaveLength(100);
  });

  it("🔑 a commit pushed while the pages load shifts them by one: no duplicate row", async () => {
    gh.add(150);
    let release!: () => void;
    gh.gate = { page: 2, open: new Promise<void>((r) => (release = r)) };
    const list = make();
    const loading = list.full();
    await new Promise((r) => setTimeout(r, 0));
    gh.add(1, "new"); // page 2 now starts one row earlier
    release();
    await loading;
    expect(new Set(ids(list.rows)).size).toBe(list.rows!.length);
    expect(list.rows).toHaveLength(150);
  });

  it("a server that ignores `page` cannot loop forever: a page with nothing new ends the list", async () => {
    gh.add(100);
    gh.ignorePage = true;
    await make().full();
    expect(gh.pages).toEqual([1, 2]);
  });

  it("🔑 a restored tab shows its saved list BEFORE any request, and keeps it until the new list is whole", async () => {
    gh.add(250);
    saved.list = gh.commits.slice(10).map(remoteVersion); // the list as it was before 10 new commits
    const list = make();
    let requestsWhenFirstShown = -1;
    const origShow = shown.push.bind(shown);
    shown.push = (...items) => {
      if (requestsWhenFirstShown < 0) requestsWhenFirstShown = gh.pages.length;
      return origShow(...items);
    };
    await list.full();
    expect(requestsWhenFirstShown).toBe(0);
    // No partial list in between: saved (240) → whole (250).
    expect(shown.map((s) => s.ids.length)).toEqual([240, 250]);
  });

  it("🔑 restored, and GitHub cannot be reached: the saved list stays, with the banner", async () => {
    gh.add(50);
    saved.list = gh.commits.map(remoteVersion);
    gh.failPage = 1;
    await make().full();
    expect(shown.at(-1)).toEqual({ ids: shas(0, 50), problem: { kind: "saved", tokenExpired: false } });
    expect(saved.writes).toBe(0);
  });

  it("a new tab, GitHub unreachable → local versions only", async () => {
    gh.add(50);
    gh.failPage = 1;
    await make().full();
    expect(shown).toEqual([{ ids: [], problem: { kind: "local-only", tokenExpired: false } }]);
  });

  it("🔑 a new tab whose load fails on page 2: the rows shown stay, marked incomplete — and NOTHING is saved", async () => {
    gh.add(250);
    gh.failPage = 2;
    const list = make();
    await list.full();
    expect(shown.at(-1)).toEqual({ ids: shas(0, 100), problem: { kind: "incomplete", tokenExpired: false } });
    expect(saved.writes).toBe(0);
    expect(list.rows).toBeNull();
    // …so the next refresh after a Sync is a whole load, not a top one.
    gh.failPage = null;
    gh.pages = [];
    await list.top();
    expect(gh.pages).toEqual([1, 2, 3]);
    expect(list.rows).toHaveLength(250);
  });

  it("a latched token: no request at all", async () => {
    gh.add(10);
    tokenExpired = true;
    await make().full();
    expect(gh.pages).toEqual([]);
    expect(shown.at(-1)?.problem).toEqual({ kind: "local-only", tokenExpired: true });
  });

  describe("after a Sync — the top only", () => {
    let list: HistoryList;
    beforeEach(async () => {
      gh.add(150);
      list = make();
      await list.full();
      gh.pages = [];
      saved.writes = 0;
      shown = [];
    });

    it("🔑 one new commit → ONE request, the commit on top", async () => {
      gh.add(1, "new");
      await list.top();
      expect(gh.pages).toEqual([1]);
      expect(list.rows).toHaveLength(151);
      expect(ids(list.rows)).toEqual(shas(0, 151));
      expect(saved.writes).toBe(1);
    });

    it("🔑 101 new commits → page 2 too, until a known commit turns up", async () => {
      gh.add(101, "new");
      await list.top();
      expect(gh.pages).toEqual([1, 2]);
      expect(ids(list.rows)).toEqual(shas(0, 251));
    });

    it("nothing new → one request and no write (the local rows are still re-shown)", async () => {
      await list.top();
      expect(gh.pages).toEqual([1]);
      expect(saved.writes).toBe(0);
      expect(shown).toHaveLength(1);
    });

    it("GitHub unreachable → the list stays, with the banner", async () => {
      gh.failPage = 1;
      await list.top();
      expect(shown.at(-1)).toEqual({ ids: shas(0, 150), problem: { kind: "saved", tokenExpired: false } });
      expect(list.rows).toHaveLength(150);
    });

    it("Ctrl/Cmd+R reads the WHOLE list again", async () => {
      await list.full();
      expect(gh.pages).toEqual([1, 2]);
    });
  });

  it("🔑 a Sync during the whole-list load: the top is read right AFTER it", async () => {
    gh.add(150);
    let release!: () => void;
    gh.gate = { page: 2, open: new Promise<void>((r) => (release = r)) };
    const list = make();
    const loading = list.full();
    await new Promise((r) => setTimeout(r, 0));
    gh.add(1, "new"); // the Sync pushed a commit
    const topped = list.top();
    release();
    await loading;
    await topped;
    expect(gh.pages).toEqual([1, 2, 1]);
    expect(list.rows?.[0].id).toBe("new150");
  });

  it("requests made while a load waits join it; a whole-list one wins over a top one", async () => {
    gh.add(150);
    let release!: () => void;
    gh.gate = { page: 2, open: new Promise<void>((r) => (release = r)) };
    const list = make();
    const loading = list.full();
    await new Promise((r) => setTimeout(r, 0));
    const waits = [list.top(), list.top(), list.full(), list.top()];
    gh.gate = null;
    release();
    await Promise.all([loading, ...waits]);
    // The running load (1, 2), then ONE whole load (1, 2).
    expect(gh.pages).toEqual([1, 2, 1, 2]);
  });

  it("🔑 a tab closed during the background load: no more requests, nothing shown or saved", async () => {
    gh.add(250);
    let release!: () => void;
    gh.gate = { page: 2, open: new Promise<void>((r) => (release = r)) };
    const list = make();
    const loading = list.full();
    await new Promise((r) => setTimeout(r, 0));
    const shownBefore = shown.length;
    list.close();
    release();
    await loading;
    expect(gh.pages).toEqual([1, 2]);
    expect(shown).toHaveLength(shownBefore);
    expect(saved.writes).toBe(0);
  });

  it("a failure inside a load never reaches the caller", async () => {
    gh.add(10);
    const list = new HistoryList({
      path: "a.md",
      queue: { list: async () => { throw new Error("disk"); }, read: queue.read },
      client: gh,
      branch: () => "main",
      deviceLabel: () => "Mac",
      saved,
      show: () => {},
    });
    await expect(list.full()).resolves.toBeUndefined();
  });
});
