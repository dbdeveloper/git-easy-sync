import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import {
  COMPARE_FILES_CAP,
  DELETED_SHA_HASH,
  DiscoveryClient,
  DiscoveryDeps,
  RemoteFileChange,
  RemoteTreeSnapshot,
  changesUnderLink,
  fullTreeDiffAgainstColdBaseline,
  getChangedFilesFromGitHubRepo,
  getCommitInfoForPath,
} from "../../src/sync2/discovery";
import { buildSiblingFilePath } from "../../src/sync2/conflict-siblings";
import { NotFoundError, TreeTruncatedError } from "../../src/errors";

// §VIII category O (hybrid discovery, Layer 1) + P.23/24/26
// (getCommitInfoForPath) — unit, fake GitHub client, REAL
// FileBaselinesStore (Phase 1 cold buckets) as `metadata.files`.

const PLUGIN_ID = "git-easy-sync";

type CompareFile = {
  filename: string;
  status: string;
  sha: string | null;
  previous_filename?: string;
};
type TreeFile = { path: string; sha: string; size: number | null };

describe("discovery Layer 1 (§VIII O)", () => {
  let dir: string;
  let vault: Vault;
  let baselines: FileBaselinesStore;
  let warnings: string[];
  let compareCalls: number;
  let treeCalls: number;

  // Fake client state each test crafts:
  let compareResult: CompareFile[] | "404" | Error;
  let compareStatus: "ahead" | "behind" | "identical" | "diverged";
  let treeResult: { files: TreeFile[]; truncated: boolean };

  const client: DiscoveryClient = {
    compare: async () => {
      compareCalls += 1;
      if (compareResult === "404") {
        throw new NotFoundError("compare 404");
      }
      if (compareResult instanceof Error) throw compareResult;
      return { status: compareStatus, files: compareResult };
    },
    getRepoTree: async () => {
      treeCalls += 1;
      return treeResult;
    },
  };

  const deps = (): DiscoveryDeps => ({
    client,
    baselines,
    isSyncable: (p) => !p.startsWith(".obsidian/plugins/"),
    logger: { info: () => {}, warn: (m) => warnings.push(m) },
  });

  const paths = (r: RemoteFileChange[]): string[] =>
    r.map((c) => c.path).sort();

  beforeEach(() => {
    compareStatus = "ahead";
    dir = mkdtempSync(path.join(tmpdir(), "discovery-test-"));
    vault = new Vault(dir);
    baselines = new FileBaselinesStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    warnings = [];
    compareCalls = 0;
    treeCalls = 0;
    compareResult = [];
    treeResult = { files: [], truncated: false };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("O.1: compare() under the cap → its list verbatim, ZERO tree calls", async () => {
    compareResult = [
      { filename: "a.md", status: "modified", sha: "sha-a" },
      { filename: "b.md", status: "added", sha: "sha-b" },
    ];
    const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
    expect(paths(result)).toEqual(["a.md", "b.md"]);
    expect(result.find((c) => c.path === "a.md")).toEqual({
      path: "a.md",
      sha: "sha-a",
      size: null, // compare() has no sizes — Layer 2 / rule 7 fills later
      mtime: null,
      deleted: false,
    });
    expect(treeCalls).toBe(0);
  });

  it("O.1a: removed / renamed statuses → set-difference semantics (deletion candidates)", async () => {
    compareResult = [
      { filename: "gone.md", status: "removed", sha: "old-sha" },
      {
        filename: "new-name.md",
        status: "renamed",
        sha: "sha-r",
        previous_filename: "old-name.md",
      },
    ];
    const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
    expect(paths(result)).toEqual(["gone.md", "new-name.md", "old-name.md"]);
    const gone = result.find((c) => c.path === "gone.md")!;
    expect(gone.deleted).toBe(true);
    expect(gone.sha).toBe(DELETED_SHA_HASH);
    expect(result.find((c) => c.path === "old-name.md")!.deleted).toBe(true);
    expect(result.find((c) => c.path === "new-name.md")).toMatchObject({
      sha: "sha-r",
      deleted: false,
    });
  });

  it("O.2: compare() at exactly 300 → tree fallback REPLACES (not supplements) the partial list", async () => {
    compareResult = Array.from({ length: COMPARE_FILES_CAP }, (_, i) => ({
      filename: `partial-${i}.md`,
      status: "modified",
      sha: `sha-${i}`,
    }));
    treeResult = {
      files: [{ path: "from-tree.md", sha: "tree-sha", size: 7 }],
      truncated: false,
    };
    const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
    // Nothing from the partial compare list survives; the tree diff
    // is the whole answer.
    expect(paths(result)).toEqual(["from-tree.md"]);
    expect(treeCalls).toBe(1);
    expect(warnings.some((w) => w.includes("truncated at 300"))).toBe(true);
  });

  it("O.3: compare() 404 (force-push) → the SAME tree fallback; the error never escapes", async () => {
    compareResult = "404";
    treeResult = {
      files: [{ path: "x.md", sha: "sha-x", size: 3 }],
      truncated: false,
    };
    const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
    expect(paths(result)).toEqual(["x.md"]);
    expect(warnings.some((w) => w.includes("force-push"))).toBe(true);
  });

  it("non-404 compare errors DO escape (the §III call site owns retry/token-latch)", async () => {
    compareResult = new Error("network layer down");
    await expect(
      getChangedFilesFromGitHubRepo(deps(), "base", "head"),
    ).rejects.toThrow("network layer down");
  });

  it("step 0 — cold start: base=null goes straight to the tree; empty baselines → the WHOLE repo", async () => {
    treeResult = {
      files: [
        { path: "a.md", sha: "s1", size: 1 },
        { path: "sub/b.md", sha: "s2", size: 2 },
      ],
      truncated: false,
    };
    const result = (await getChangedFilesFromGitHubRepo(deps(), null, "head")).changes;
    expect(paths(result)).toEqual(["a.md", "sub/b.md"]);
    expect(compareCalls).toBe(0);
  });

  it("O.4: path in tree with sha equal to our baseline → NOT a candidate", async () => {
    await baselines.set("same.md", {
      baselineSha: "sha-same",
      mtime: 1,
      size: 1,
    });
    treeResult = {
      files: [
        { path: "same.md", sha: "sha-same", size: 1 },
        { path: "differs.md", sha: "sha-new", size: 2 },
      ],
      truncated: false,
    };
    const result = (await fullTreeDiffAgainstColdBaseline(deps(), "head")).changes;
    expect(paths(result)).toEqual(["differs.md"]);
  });

  it("O.5: path in baselines, absent from tree → DELETED candidate", async () => {
    await baselines.set("vanished.md", {
      baselineSha: "sha-v",
      mtime: 1,
      size: 1,
    });
    treeResult = { files: [], truncated: false };
    const result = (await fullTreeDiffAgainstColdBaseline(deps(), "head")).changes;
    expect(result).toEqual([
      {
        path: "vanished.md",
        sha: DELETED_SHA_HASH,
        size: null,
        mtime: null,
        deleted: true,
      },
    ]);
  });

  it("O.6: path in tree, never seen in baselines → added candidate, size rides for free", async () => {
    treeResult = {
      files: [{ path: "brand-new.md", sha: "sha-n", size: 42 }],
      truncated: false,
    };
    const result = (await fullTreeDiffAgainstColdBaseline(deps(), "head")).changes;
    expect(result).toEqual([
      {
        path: "brand-new.md",
        sha: "sha-n",
        size: 42,
        mtime: null,
        deleted: false,
      },
    ]);
  });

  it("O.7: tree.truncated → TreeTruncatedError, a hard error, never a silent partial return", async () => {
    treeResult = {
      files: [{ path: "partial.md", sha: "s", size: 1 }],
      truncated: true,
    };
    await expect(
      fullTreeDiffAgainstColdBaseline(deps(), "head"),
    ).rejects.toThrow(TreeTruncatedError);
  });

  // Owner, 2026-11-15 (chapter-4 gap, confirmed against real GitHub the
  // same night): after a force push GitHub often still HAS the old
  // anchor, and compare(anchor...head) answers 200 with status
  // "diverged" — listing the changes from the merge base to the head
  // only. What the force push removed is not in the list, so a device
  // kept those files for good. Anything but "ahead"/"identical" now takes
  // the same full-tree fallback as a 404.
  for (const status of ["diverged", "behind"] as const) {
    it(`🔑 compare says "${status}" → the full tree against our baselines; a file the force push dropped reads as deleted`, async () => {
      await baselines.set("kept.md", { baselineSha: "sha-k", mtime: 1, size: 1 });
      await baselines.set("dropped.md", { baselineSha: "sha-d", mtime: 1, size: 1 });
      compareStatus = status;
      compareResult = status === "diverged" ? [{ filename: "new.md", status: "added", sha: "sha-n" }] : [];
      treeResult = {
        files: [
          { path: "kept.md", sha: "sha-k", size: 1 },
          { path: "new.md", sha: "sha-n", size: 1 },
        ],
        truncated: false,
      };
      const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
      expect(treeCalls).toBe(1);
      expect(paths(result)).toEqual(["dropped.md", "new.md"]);
      expect(result.find((c) => c.path === "dropped.md")!.sha).toBe(DELETED_SHA_HASH);
    });
  }

  it("O.8: force-push that did NOT touch a file (tree sha == baseline) → not in result, no false conflict", async () => {
    await baselines.set("untouched.md", {
      baselineSha: "sha-u",
      mtime: 1,
      size: 1,
    });
    compareResult = "404";
    treeResult = {
      files: [
        { path: "untouched.md", sha: "sha-u", size: 1 },
        { path: "rewritten.md", sha: "sha-r2", size: 5 },
      ],
      truncated: false,
    };
    const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
    expect(paths(result)).toEqual(["rewritten.md"]);
  });

  it("O.9: force-push + local edit → the candidate carries the REAL per-file baseline shape (sha differs from baseline, not from null)", async () => {
    // The point of feeding _diff3 a real base: the fallback reports
    // "changed vs OUR baseline", so downstream diff3 gets base =
    // baselineSha (from the same buckets), never null. Here we pin
    // the discovery half: the candidate appears exactly because
    // baselineSha differs, and the baseline row survives untouched.
    await baselines.set("edited.md", {
      baselineSha: "sha-old-base",
      mtime: 1,
      size: 1,
    });
    compareResult = "404";
    treeResult = {
      files: [{ path: "edited.md", sha: "sha-forced", size: 9 }],
      truncated: false,
    };
    const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
    expect(result).toEqual([
      {
        path: "edited.md",
        sha: "sha-forced",
        size: 9,
        mtime: null,
        deleted: false,
      },
    ]);
    expect((await baselines.get("edited.md"))!.baselineSha).toBe(
      "sha-old-base",
    );
  });

  it("🔑 a remote DELETION of a path out of scope never reaches the drain — compare list and tree diff", async () => {
    compareResult = [
      { filename: ".obsidian/plugins/.gitignore", status: "removed", sha: null },
      { filename: "gone.md", status: "removed", sha: null },
    ];
    expect(
      paths((await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes),
    ).toEqual(["gone.md"]);

    await baselines.set(".obsidian/plugins/.gitignore", { baselineSha: "sha-p", mtime: 1, size: 1 });
    await baselines.set("vanished.md", { baselineSha: "sha-v", mtime: 1, size: 1 });
    treeResult = { files: [], truncated: false };
    expect(paths((await fullTreeDiffAgainstColdBaseline(deps(), "head")).changes)).toEqual([
      "vanished.md",
    ]);
  });

  // A file moved on GitHub across the edge of the synchronized set. GitHub's
  // comparison reports a move of an unchanged file as ONE entry, `renamed`,
  // with the old name in `previous_filename`; for the drain it is a deletion
  // of the old name and a change of the new one (chapter 4, "Two ways to
  // ask"), and each half is judged on its own: the old name's deletion does
  // not depend on whether this device synchronizes the new one. Here a
  // plugin's folder stands for any path out of the set — a rule, a setting,
  // a held plugin, a link.
  describe("a file moved on GitHub across the edge of the synchronized set", () => {
    it("🔑 from a synchronized path to one out of the set: the old name is a deletion; the new one is not reported", async () => {
      compareResult = [
        {
          filename: ".obsidian/plugins/x/a.md",
          status: "renamed",
          sha: "sha-a",
          previous_filename: "Notes/a.md",
        },
      ];
      const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
      expect(result).toEqual([
        { path: "Notes/a.md", sha: DELETED_SHA_HASH, size: null, mtime: null, deleted: true },
      ]);
    });

    it("from a path out of the set to a synchronized one: only the new name, as a change", async () => {
      compareResult = [
        {
          filename: "Notes/a.md",
          status: "renamed",
          sha: "sha-a",
          previous_filename: ".obsidian/plugins/x/a.md",
        },
      ];
      const result = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
      expect(result).toEqual([
        { path: "Notes/a.md", sha: "sha-a", size: null, mtime: null, deleted: false },
      ]);
    });

    it("between two paths out of the set: nothing", async () => {
      compareResult = [
        {
          filename: ".obsidian/plugins/y/a.md",
          status: "renamed",
          sha: "sha-a",
          previous_filename: ".obsidian/plugins/x/a.md",
        },
      ];
      expect((await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes).toEqual([]);
    });

    it("between two synchronized paths: the old name's deletion first, then the new name", async () => {
      compareResult = [
        { filename: "Notes/b.md", status: "renamed", sha: "sha-a", previous_filename: "Notes/a.md" },
      ];
      expect(
        (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes.map(
          (c) => `${c.path} ${c.deleted ? "deleted" : c.sha}`,
        ),
      ).toEqual(["Notes/a.md deleted", "Notes/b.md sha-a"]);
    });

    it("among other entries: each move judged on its own, the order of the list kept", async () => {
      compareResult = [
        { filename: "first.md", status: "modified", sha: "sha-1" },
        {
          filename: ".obsidian/plugins/x/a.md",
          status: "renamed",
          sha: "sha-a",
          previous_filename: "Notes/a.md",
        },
        { filename: "Notes/d.md", status: "renamed", sha: "sha-d", previous_filename: "Notes/c.md" },
        { filename: "last.md", status: "removed", sha: null },
      ];
      expect(
        (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes.map(
          (c) => `${c.path} ${c.deleted ? "deleted" : c.sha}`,
        ),
      ).toEqual([
        "first.md sha-1",
        "Notes/a.md deleted",
        "Notes/c.md deleted",
        "Notes/d.md sha-d",
        "last.md deleted",
      ]);
    });

    it("the same move read from the full tree: the old name, with a baseline, is a deletion; the new one is not reported", async () => {
      await baselines.set("Notes/a.md", { baselineSha: "sha-a", mtime: 1, size: 1 });
      treeResult = {
        files: [{ path: ".obsidian/plugins/x/a.md", sha: "sha-a", size: 1 }],
        truncated: false,
      };
      expect((await fullTreeDiffAgainstColdBaseline(deps(), "head")).changes).toEqual([
        { path: "Notes/a.md", sha: DELETED_SHA_HASH, size: null, mtime: null, deleted: true },
      ]);
    });
  });

  // A name whose type changed — a file became a link, or a link a file — is
  // TWO entries in GitHub's comparison: "removed" for the old and "added"
  // for the new (probed on the real GitHub, docs/tasks/LINKS.md section 6;
  // removed first there, an order GitHub does not promise). The name exists
  // at the head, so what reaches the drain is the entry that is not a
  // deletion, once, whatever the order.
  describe("a name reported twice (its type changed on GitHub): what the head holds wins, once", () => {
    const shape = (r: RemoteFileChange[]): string[] =>
      r.map((c) => `${c.path} ${c.deleted ? "deleted" : c.sha}`);

    for (const order of ["removed first", "added first"] as const) {
      it(`🔑 ${order}: one change, the new entry; its place in the list kept`, async () => {
        const pair: CompareFile[] = [
          { filename: "Notes/x.md", status: "removed", sha: null },
          { filename: "Notes/x.md", status: "added", sha: "sha-link" },
        ];
        compareResult = [
          { filename: "Notes/a.md", status: "modified", sha: "sha-a" },
          ...(order === "removed first" ? pair : [pair[1], pair[0]]),
          { filename: "Notes/z.md", status: "modified", sha: "sha-z" },
        ];
        expect(
          shape((await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes),
        ).toEqual(["Notes/a.md sha-a", "Notes/x.md sha-link", "Notes/z.md sha-z"]);
      });

      it(`🔑 ${order}: a note moved away and something new put under its old name — the old name holds the new entry`, async () => {
        const moved: CompareFile = {
          filename: "Notes/b.md",
          status: "renamed",
          sha: "sha-moved",
          previous_filename: "Notes/a.md",
        };
        const added: CompareFile = { filename: "Notes/a.md", status: "added", sha: "sha-new" };
        compareResult = order === "removed first" ? [moved, added] : [added, moved];
        const changes = (await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes;
        expect(shape(changes).sort()).toEqual(["Notes/a.md sha-new", "Notes/b.md sha-moved"]);
      });
    }

    it("a name only removed stays a deletion", async () => {
      compareResult = [{ filename: "Notes/x.md", status: "removed", sha: null }];
      expect(
        shape((await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes),
      ).toEqual(["Notes/x.md deleted"]);
    });
  });

  it("isSyncable filters BOTH paths — compare list and tree diff", async () => {
    compareResult = [
      { filename: ".obsidian/plugins/x/data.json", status: "modified", sha: "s" },
      { filename: "kept.md", status: "modified", sha: "k" },
    ];
    expect(
      paths((await getChangedFilesFromGitHubRepo(deps(), "base", "head")).changes),
    ).toEqual(["kept.md"]);

    treeResult = {
      files: [
        { path: ".obsidian/plugins/x/data.json", sha: "s", size: 1 },
        { path: "kept.md", sha: "k2", size: 1 },
      ],
      truncated: false,
    };
    expect(paths((await fullTreeDiffAgainstColdBaseline(deps(), "head")).changes)).toEqual(
      ["kept.md"],
    );
  });

  // ── The re-ask (docs/tasks/LINKS.md, section 7, step 1) ──────────────
  //
  // Here `Notes/ext` is a link to a folder and `Notes/f.md` a link to a
  // file, as heldBy reports them; a plugin's folder stands for a path a rule
  // keeps out (heldBy null: nothing to ask again about when the link goes).
  const HELD_BY: Record<string, string> = { "Notes/ext": "Notes/ext", "Notes/f.md": "Notes/f.md" };
  const heldByOf = (p: string): string | null => {
    for (const name of Object.keys(HELD_BY)) {
      if (p === name || p.startsWith(`${name}/`)) return HELD_BY[name];
    }
    return null;
  };
  const linkDeps = (): DiscoveryDeps => ({
    client,
    baselines,
    isSyncable: (p) => !p.startsWith(".obsidian/plugins/") && heldByOf(p) === null,
    heldBy: async (p) => (p.startsWith(".obsidian/plugins/") ? null : heldByOf(p)),
    logger: { info: () => {}, warn: (m) => warnings.push(m) },
  });

  describe("a change skipped because a link holds its path: the link is written down", () => {
    it("🔑 the comparison: a change, a deletion, a new file, a move in — each under a link names that link, once, in first-seen order", async () => {
      compareResult = [
        { filename: "Notes/f.md", status: "modified", sha: "f2" },
        { filename: "Notes/ext/a.md", status: "modified", sha: "a2" },
        { filename: "Notes/ext/gone.md", status: "removed", sha: null },
        { filename: "Notes/ext/new.md", status: "added", sha: "n" },
        { filename: "Notes/ext/b.md", status: "renamed", sha: "b", previous_filename: "Notes/b.md" },
        { filename: "kept.md", status: "modified", sha: "k" },
      ];
      const r = await getChangedFilesFromGitHubRepo(linkDeps(), "base", "head");
      expect(r.heldLinks).toEqual(["Notes/f.md", "Notes/ext"]);
      expect(paths(r.changes)).toEqual(["Notes/b.md", "kept.md"]);
    });

    it("🔑 the comparison: a move OUT of a held folder — its old name's deletion was skipped, so the link is written down", async () => {
      compareResult = [
        { filename: "Notes/b.md", status: "renamed", sha: "b", previous_filename: "Notes/ext/b.md" },
      ];
      const r = await getChangedFilesFromGitHubRepo(linkDeps(), "base", "head");
      expect(r.heldLinks).toEqual(["Notes/ext"]);
      expect(r.changes.map((c) => `${c.path} ${c.deleted}`)).toEqual(["Notes/b.md false"]);
    });

    it("the comparison: a path a rule keeps out writes nothing down; no link held, nothing", async () => {
      compareResult = [
        { filename: ".obsidian/plugins/x/data.json", status: "modified", sha: "s" },
        { filename: "kept.md", status: "modified", sha: "k" },
      ];
      expect((await getChangedFilesFromGitHubRepo(linkDeps(), "base", "head")).heldLinks).toEqual([]);
    });

    it("without the link question (a phone, a fake), nothing is written down and nothing is asked", async () => {
      compareResult = [{ filename: "Notes/ext/a.md", status: "modified", sha: "a2" }];
      const d = { ...linkDeps(), heldBy: undefined };
      const r = await getChangedFilesFromGitHubRepo(d, "base", "head");
      expect(r.heldLinks ?? []).toEqual([]);
      expect(r.changes).toEqual([]);
    });

    it("🔑 the full list: a held path that differs from its record, a held record GitHub no longer has, a held new file — each names its link; a held path equal to its record does not", async () => {
      await baselines.set("Notes/ext/same.md", { baselineSha: "s", mtime: 1, size: 1 });
      await baselines.set("Notes/ext/a.md", { baselineSha: "a1", mtime: 1, size: 1 });
      await baselines.set("Notes/f.md", { baselineSha: "f1", mtime: 1, size: 1 });
      treeResult = {
        files: [
          { path: "Notes/ext/same.md", sha: "s", size: 1 },
          { path: "Notes/ext/a.md", sha: "a2", size: 1 },
          { path: "kept.md", sha: "k", size: 1 },
        ],
        truncated: false,
      };
      // Notes/f.md: recorded, gone from GitHub — its deletion is skipped.
      let r = await fullTreeDiffAgainstColdBaseline(linkDeps(), "head");
      expect(r.heldLinks).toEqual(["Notes/ext", "Notes/f.md"]);
      expect(paths(r.changes)).toEqual(["kept.md"]);

      // Only an unchanged held path: nothing written down.
      treeResult = {
        files: [
          { path: "Notes/ext/same.md", sha: "s", size: 1 },
          { path: "Notes/ext/a.md", sha: "a1", size: 1 },
          { path: "Notes/f.md", sha: "f1", size: 1 },
        ],
        truncated: false,
      };
      r = await fullTreeDiffAgainstColdBaseline(linkDeps(), "head");
      expect(r.heldLinks).toEqual([]);

      // A first Sync (no records): a held file GitHub has is new to us.
      await baselines.removeMany(["Notes/ext/same.md", "Notes/ext/a.md", "Notes/f.md"]);
      treeResult = { files: [{ path: "Notes/ext/c.md", sha: "c", size: 1 }], truncated: false };
      r = await getChangedFilesFromGitHubRepo(linkDeps(), null, "head");
      expect(r.heldLinks).toEqual(["Notes/ext"]);
      expect(r.changes).toEqual([]);
    });

    it("the full list: a path a rule keeps out, changed, writes nothing down", async () => {
      await baselines.set(".obsidian/plugins/x/data.json", { baselineSha: "s1", mtime: 1, size: 1 });
      treeResult = { files: [{ path: ".obsidian/plugins/x/data.json", sha: "s2", size: 1 }], truncated: false };
      expect((await fullTreeDiffAgainstColdBaseline(linkDeps(), "head")).heldLinks).toEqual([]);
    });
  });

  describe("the re-ask: the records under a link's name against the repository list", () => {
    const snapshot = (files: Record<string, string>): RemoteTreeSnapshot => ({
      atCommit: "head",
      paths: new Map(Object.entries(files).map(([p, s]) => [p, { sha: s, size: s.length }])),
    });
    // The link is gone: its paths are synchronized again.
    const freed = (): DiscoveryDeps => ({
      ...linkDeps(),
      isSyncable: (p) => !p.startsWith(".obsidian/plugins/") && !p.startsWith("Notes/ext/sub/"),
      heldBy: async (p) => (p.startsWith("Notes/ext/sub/") ? "Notes/ext/sub" : null),
    });

    it("🔑 a folder: a changed file, a file GitHub no longer has, a new file — against the records; unchanged files and paths outside the name are left alone", async () => {
      await baselines.set("Notes/ext/a.md", { baselineSha: "a1", mtime: 1, size: 1 });
      await baselines.set("Notes/ext/gone.md", { baselineSha: "g", mtime: 1, size: 1 });
      await baselines.set("Notes/ext/same.md", { baselineSha: "s", mtime: 1, size: 1 });
      await baselines.set("Notes/other.md", { baselineSha: "o1", mtime: 1, size: 1 });
      await baselines.set("Notes/ext2/x.md", { baselineSha: "x1", mtime: 1, size: 1 });
      const r = await changesUnderLink(
        freed(),
        "Notes/ext",
        snapshot({
          "Notes/ext/a.md": "a2",
          "Notes/ext/same.md": "s",
          "Notes/ext/deep/new.md": "nn",
          "Notes/other.md": "o2",
          "Notes/ext2/x.md": "x2",
        }),
      );
      expect(r.changes).toEqual([
        { path: "Notes/ext/a.md", sha: "a2", size: 2, mtime: null, deleted: false },
        { path: "Notes/ext/deep/new.md", sha: "nn", size: 2, mtime: null, deleted: false },
        { path: "Notes/ext/gone.md", sha: DELETED_SHA_HASH, size: null, mtime: null, deleted: true },
      ]);
      expect(r.counts).toEqual({ changed: 1, deleted: 1, added: 1 });
      expect(r.heldLinks).toEqual([]);
    });

    it("🔑 the name as a file: changed, gone, or new on GitHub", async () => {
      await baselines.set("Notes/f.md", { baselineSha: "f1", mtime: 1, size: 1 });
      expect((await changesUnderLink(freed(), "Notes/f.md", snapshot({ "Notes/f.md": "f2" }))).changes).toEqual([
        { path: "Notes/f.md", sha: "f2", size: 2, mtime: null, deleted: false },
      ]);
      expect((await changesUnderLink(freed(), "Notes/f.md", snapshot({}))).changes).toEqual([
        { path: "Notes/f.md", sha: DELETED_SHA_HASH, size: null, mtime: null, deleted: true },
      ]);
      await baselines.removeMany(["Notes/f.md"]);
      expect((await changesUnderLink(freed(), "Notes/f.md", snapshot({ "Notes/f.md": "f2" }))).counts).toEqual({
        changed: 0,
        deleted: 0,
        added: 1,
      });
    });

    it("🔑 every path through the same question: one a rule keeps out is left alone; one behind a deeper link names that link, once", async () => {
      await baselines.set("Notes/ext/sub/b.md", { baselineSha: "b1", mtime: 1, size: 1 });
      const r = await changesUnderLink(
        { ...freed(), isSyncable: (p) => !p.startsWith("Notes/ext/sub/") && !p.endsWith(".tmp") },
        "Notes/ext",
        snapshot({ "Notes/ext/sub/b.md": "b2", "Notes/ext/sub/c.md": "c", "Notes/ext/x.tmp": "t" }),
      );
      expect(r.changes).toEqual([]);
      expect(r.heldLinks).toEqual(["Notes/ext/sub"]);
      expect(r.counts).toEqual({ changed: 0, deleted: 0, added: 0 });
    });

    it("nothing differs: nothing to receive", async () => {
      await baselines.set("Notes/ext/a.md", { baselineSha: "a1", mtime: 1, size: 1 });
      const r = await changesUnderLink(freed(), "Notes/ext", snapshot({ "Notes/ext/a.md": "a1" }));
      expect(r.changes).toEqual([]);
      expect(r.counts).toEqual({ changed: 0, deleted: 0, added: 0 });
    });
  });
});

describe("getCommitInfoForPath (§VIII P.23-26)", () => {
  it("P.23: ONE request yields BOTH fields — device label from the message suffix, mtime from committer.date", async () => {
    let calls = 0;
    const info = await getCommitInfoForPath(
      {
        listCommitsForPath: async () => {
          calls += 1;
          return [
            {
              sha: "c1",
              date: "2026-08-30T12:00:00Z",
              message: "Sync at 2026-08-30 12:00 +0000 (laptop)",
            },
          ];
        },
      },
      "note.md",
      "headsha",
    );
    expect(calls).toBe(1);
    expect(info).toEqual({
      deviceLabel: "laptop",
      committedAtMs: Date.parse("2026-08-30T12:00:00Z"),
    });
  });

  it("P.24: foreign commit (no suffix) → UNKNOWN label but a REAL date → sibling name has a timestamp", async () => {
    const info = await getCommitInfoForPath(
      {
        listCommitsForPath: async () => [
          {
            sha: "c1",
            date: "2026-08-30T12:34:56Z",
            message: "edited on github.com web UI",
          },
        ],
      },
      "idea.md",
      "headsha",
    );
    expect(info!.deviceLabel).toBe("unknown");
    const sibling = buildSiblingFilePath(
      "idea.md",
      info!.committedAtMs,
      info!.deviceLabel,
    );
    expect(sibling).toBe(
      "idea.conflict-from-unknown-2026-08-30T12-34-56Z.md",
    );
  });

  it("P.26 (regression 2026-08-29): discovery's mtime is null by design — the conflict site fills it via getCommitInfoForPath, so the sibling name NEVER loses its date", async () => {
    // Discovery half: no source carries dates.
    const discovered: RemoteFileChange = {
      path: "note.md",
      sha: "sha-x",
      size: null,
      mtime: null,
      deleted: false,
    };
    expect(discovered.mtime).toBeNull();
    // Conflict-site half: one lazy call fills the date.
    const info = await getCommitInfoForPath(
      {
        listCommitsForPath: async () => [
          {
            sha: "c9",
            date: "2026-01-02T03:04:05Z",
            message: "Sync at 2026-01-02 03:04 +0000 (phone)",
          },
        ],
      },
      discovered.path,
      "headsha",
    );
    const sibling = buildSiblingFilePath(
      discovered.path,
      info!.committedAtMs,
      info!.deviceLabel,
    );
    expect(sibling).toContain("conflict-from-phone-2026-01-02T03-04-05Z");
  });

  it("path with no commits at the ref → null (caller decides the degraded name)", async () => {
    expect(
      await getCommitInfoForPath(
        { listCommitsForPath: async () => [] },
        "ghost.md",
        "headsha",
      ),
    ).toBeNull();
  });
});
