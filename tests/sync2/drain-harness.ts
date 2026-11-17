// Shared fake-GitHub harness for drainOnce test suites (Phase 4 B/P/L/E
// + Phase 5 C/E conflict suites). A WORLD with real tree/commit/422
// semantics on the MAIN ref plus a branch map for the conflict
// branches; two independent eyes (truth vs discoveryAnswer) are the
// callers' business — the world only serves truth.

import { canonicalizeForPath, GITKEEP_SHA, isGitkeep, shouldCanonicalize } from "../../src/sync2/text-normalize";
import { calculateGitBlobSHA } from "../../src/utils";
import { DrainClient } from "../../src/sync2/drain";
import { ValidationError } from "../../src/errors";

export const enc = (s: string): ArrayBuffer =>
  new TextEncoder().encode(s).buffer as ArrayBuffer;
export const dec = (b: ArrayBuffer): string => new TextDecoder().decode(b);
export const sha = (s: string): Promise<string> =>
  calculateGitBlobSHA(enc(s));


export type RepoFiles = Map<string, { sha: string; bytes: ArrayBuffer }>;

export class FakeWorld {
  head: string | null = null;
  commitSeq = 0;
  private treeSeq = 0;
  readonly commitTrees = new Map<string, string>(); // commit → tree
  readonly trees = new Map<string, RepoFiles>(); // tree → files
  readonly blobs = new Map<string, ArrayBuffer>();
  readonly commits: string[] = [];
  readonly branchHeads = new Map<string, string>(); // conflict branches
  // Layer 2 transport accounting (§II.13.2 cost tests): which paths
  // were asked one at a time, and which commits were read in bulk.
  readonly metadataReads: string[] = [];
  readonly treeReads: string[] = [];
  // Blob transport accounting — what the drain actually DOWNLOADED.
  // A pending self-update must not be re-fetched on every sync while
  // it waits for the user's next restart.
  readonly blobReads: string[] = [];
  // Models GitHub's truncated response — a tree that must be refused.
  truncateTrees = false;
  readonly commitParents = new Map<string, string[]>();
  committedAt = 1_700_000_000_000;
  // Why there is no head (owner, 2026-11-17): "empty" — no commits at
  // all; "branch-missing" — the repo has other branches, not this one;
  // "unknown-repo" — GitHub does not know the repository.
  missingHead: "empty" | "branch-missing" | "unknown-repo" = "empty";
  // Can a deleted branch be put back at an old commit? (GitHub keeps
  // unreferenced commits for a while.)
  restorable = true;
  restoreCalls: string[] = [];

  // Reachability over recorded parents (BFS) — powers compareStatus.
  isReachable(ancestor: string, from: string): boolean {
    const queue = [from];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const c = queue.pop()!;
      if (c === ancestor) return true;
      if (seen.has(c)) continue;
      seen.add(c);
      for (const p of this.commitParents.get(c) ?? []) queue.push(p);
    }
    return false;
  }

  filesAt(ref: string): RepoFiles {
    const tree = this.commitTrees.get(ref);
    if (!tree) throw new Error(`fake world: unknown ref ${ref}`);
    return this.trees.get(tree)!;
  }

  headFiles(): RepoFiles {
    if (this.head === null) return new Map();
    return this.filesAt(this.head);
  }

  async commitFiles(
    changes: Record<string, string | null>,
  ): Promise<string> {
    const base: RepoFiles = this.head === null ? new Map() : this.headFiles();
    const next: RepoFiles = new Map(base);
    for (const [p, content] of Object.entries(changes)) {
      if (content === null) {
        next.delete(p);
        continue;
      }
      const s = await sha(content);
      next.set(p, { sha: s, bytes: enc(content) });
      this.blobs.set(s, enc(content));
    }
    const treeSha = `tree-${++this.treeSeq}`;
    this.trees.set(treeSha, next);
    const commitSha = `commit-${++this.commitSeq}`;
    this.commitTrees.set(commitSha, treeSha);
    this.commitParents.set(commitSha, this.head === null ? [] : [this.head]);
    this.commits.push(commitSha);
    this.head = commitSha;
    return commitSha;
  }

  makeClient(): DrainClient {
    const applyEntries = (
      baseTree: string | undefined,
      entries: Array<{
        path: string;
        sha?: string | null;
        content?: string;
      }>,
    ): string => {
      const base: RepoFiles = baseTree
        ? new Map(this.trees.get(baseTree)!)
        : new Map();
      for (const e of entries) {
        if (e.sha === null) {
          base.delete(e.path);
          continue;
        }
        if (typeof e.content === "string") {
          const bytes = enc(e.content);
          // GitHub assigns the sha server-side for inline entries.
          base.set(e.path, { sha: `pending-${e.path}`, bytes });
          continue;
        }
        const blob = this.blobs.get(e.sha!);
        if (!blob) {
          throw new ValidationError(
            `tree references unknown blob ${e.sha} (GC-ed?)`,
          );
        }
        base.set(e.path, { sha: e.sha!, bytes: blob });
      }
      const treeSha = `tree-${++this.treeSeq}`;
      this.trees.set(treeSha, base);
      return treeSha;
    };

    return {
      getGuardedHead: async () => this.head,
      explainMissingHead: async () => (this.head !== null ? "present" : this.missingHead),
      restoreBranch: async (sha: string) => {
        this.restoreCalls.push(sha);
        if (!this.restorable || !this.commitTrees.has(sha)) {
          throw new ValidationError("422: Object does not exist");
        }
        this.head = sha;
      },
      getCommit: async ({ sha: commitSha }) => ({
        tree: { sha: this.commitTrees.get(commitSha)! },
      }),
      createTree: async ({ tree }) =>
        applyEntries(tree.base_tree, tree.tree as never),
      createBlob: async ({ content }) => {
        const bytes = Buffer.from(content, "base64");
        const buf = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;
        const s = await calculateGitBlobSHA(buf);
        this.blobs.set(s, buf);
        return { sha: s };
      },
      pushCommitFromTree: async ({ treeSha, parent }) => {
        if (parent !== this.head) {
          throw new ValidationError(
            `422: head moved (${this.head}), commit built on ${parent}`,
          );
        }
        // Resolve pending inline shas now (the server computed them).
        const files = this.trees.get(treeSha)!;
        for (const [p, f] of files) {
          if (f.sha.startsWith("pending-")) {
            f.sha = await calculateGitBlobSHA(f.bytes);
            this.blobs.set(f.sha, f.bytes);
          }
          void p;
        }
        const commitSha = `commit-${++this.commitSeq}`;
        this.commitTrees.set(commitSha, treeSha);
        this.commitParents.set(commitSha, parent === null ? [] : [parent]);
        this.commits.push(commitSha);
        this.head = commitSha;
        return { sha: commitSha, committedAt: (this.committedAt += 1000) };
      },
      getContentsMetadataAtRef: async (p, ref) => {
        this.metadataReads.push(p);
        const f = this.filesAt(ref).get(p);
        return f ? { sha: f.sha, size: f.bytes.byteLength } : null;
      },
      // §II.13.2 — the real thing: EVERY blob at that commit, in one
      // answer. `truncateTrees` models GitHub's 100k/7MB cap, which is
      // the one response shape that must NOT become a snapshot.
      getRepoTreeAtCommit: async (sha) => {
        this.treeReads.push(sha);
        const files = [...this.filesAt(sha)].map(([path, f]) => ({
          path,
          sha: f.sha,
          size: f.bytes.byteLength as number | null,
        }));
        return { files, truncated: this.truncateTrees };
      },
      getBlobFromRepo: async (s) => {
        this.blobReads.push(s);
        return this.blobs.get(s) ?? null;
      },
      getBranchHeadSha: async (branch) => this.branchHeads.get(branch) ?? null,
      // Bare-repo seed (Contents API in production): creates the
      // FIRST commit carrying exactly that file, exactly like
      // GithubClient.createFile does on an empty repo.
      seedBareRepoWithFile: async ({ path, contentBase64 }) => {
        const bytes = Uint8Array.from(
          Buffer.from(contentBase64, "base64"),
        ).buffer as ArrayBuffer;
        const s = await calculateGitBlobSHA(bytes);
        this.blobs.set(s, bytes);
        const treeSha = `tree-seed-${++this.commitSeq}`;
        this.trees.set(treeSha, new Map([[path, { sha: s, bytes }]]));
        const commitSha = `seed-${this.commitSeq}`;
        this.commitTrees.set(commitSha, treeSha);
        this.commitParents.set(commitSha, []);
        this.commits.push(commitSha);
        this.head = commitSha;
        return { commitSha, treeSha };
      },
      pushCommitToBranch: async ({ branch, parent, root, entries }) => {
        const cur = this.branchHeads.get(branch) ?? null;
        if (parent !== cur) {
          throw new ValidationError("422: conflict branch head moved");
        }
        // Fresh branch is ROOTED AT the main head the drain hands in
        // (`root`; SWITCH gate finding: unrelated histories 404 GitHub's
        // compare) — same as prod, which reads nothing about main itself.
        if (cur === null && root === undefined) {
          throw new Error("pushCommitToBranch: a fresh branch needs a root");
        }
        const effParent = cur ?? root ?? null;
        const baseTree =
          effParent === null ? undefined : this.commitTrees.get(effParent);
        const treeSha = applyEntries(
          baseTree,
          entries.map((e) => ({ path: e.path, sha: e.sha })),
        );
        const commitSha = `cbranch-${++this.commitSeq}`;
        this.commitTrees.set(commitSha, treeSha);
        this.commitParents.set(
          commitSha,
          effParent === null ? [] : [effParent],
        );
        this.branchHeads.set(branch, commitSha);
        return { sha: commitSha };
      },
      getCommitInfoForPath: async () => ({
        deviceLabel: "other-device",
        committedAtMs: this.committedAt,
      }),
      createMergeCommit: async ({ treeSha, parents }) => {
        const commitSha = `merge-${++this.commitSeq}`;
        this.commitTrees.set(commitSha, treeSha);
        this.commitParents.set(commitSha, [...parents]);
        return { sha: commitSha };
      },
      updateMainRef: async (sha) => {
        // Non-force fast-forward semantics: the new commit must have
        // the CURRENT head among its ancestors.
        if (this.head !== null && !this.isReachable(this.head, sha)) {
          throw new ValidationError("422: not a fast forward");
        }
        this.commits.push(sha);
        this.head = sha;
      },
      compareStatus: async (base, head) => {
        if (base === head) return "identical";
        if (this.isReachable(base, head)) return "ahead";
        if (this.isReachable(head, base)) return "behind";
        return "diverged";
      },
      deleteBranch: async (branch) => {
        this.branchHeads.delete(branch); // 404-tolerant by construction
      },
    };
  }
}

export class FakeVaultFiles {
  readonly files = new Map<string, { content: string; mtime: number }>();
  reads = 0;
  writes: string[] = [];
  removed: string[] = [];

  // Self-update staging (owner, 2026-10-01). Modelled, not stubbed:
  // the drain must be able to prove it put the bytes BESIDE the live
  // file rather than over it, and a stub returning void would let a
  // regression through unseen.
  readonly staged = new Map<string, { content: string; sha: string }>();

  async stageSelfUpdate(p: string, bytes: ArrayBuffer): Promise<void> {
    this.staged.set(p, {
      content: dec(bytes),
      sha: await calculateGitBlobSHA(bytes),
    });
  }

  async isSelfUpdateStaged(p: string, sha: string): Promise<boolean> {
    return this.staged.get(p)?.sha === sha;
  }

  async stat(p: string): Promise<{ size: number; mtime: number } | null> {
    const f = this.files.get(p);
    return f
      ? { size: new TextEncoder().encode(f.content).byteLength, mtime: f.mtime }
      : null;
  }

  async read(p: string) {
    const f = this.files.get(p);
    if (!f) return null;
    this.reads += 1;
    // As the production reader (GITKEEP I5a): a .gitkeep reads empty.
    if (isGitkeep(p)) return { size: 0, mtime: f.mtime, sha: GITKEEP_SHA, blob: new ArrayBuffer(0) };
    const bytes = enc(f.content);
    return {
      size: bytes.byteLength,
      mtime: f.mtime,
      sha: await calculateGitBlobSHA(bytes),
      blob: bytes,
    };
  }

  // The user's "Auto-canonicalize text files" (§II.20): when on, a pull
  // write lands CANONICAL bytes — through the real canonicalizeBytes, the
  // same transform the production reader uses.
  canonicalizeOn = false;

  canonicalizesOnWrite(p: string): boolean {
    return isGitkeep(p) || (this.canonicalizeOn && shouldCanonicalize(p, ".obsidian"));
  }

  canonicalize(p: string, bytes: ArrayBuffer): ArrayBuffer {
    return canonicalizeForPath(p, bytes, this.canonicalizesOnWrite(p)).bytes;
  }

  async write(p: string, bytes: ArrayBuffer): Promise<void> {
    this.writes.push(p);
    this.files.set(p, { content: dec(this.canonicalize(p, bytes)), mtime: 999_999 });
  }

  async remove(p: string): Promise<boolean> {
    this.removed.push(p);
    this.files.delete(p);
    // A real file system keeps the emptied folder (GITKEEP I29).
    for (let d = p.slice(0, Math.max(0, p.lastIndexOf("/"))); d !== ""; d = d.slice(0, Math.max(0, d.lastIndexOf("/")))) {
      this.folders.add(d);
    }
    return true;
  }

  // Folders as a file system has them: implied by the files, plus the
  // ones that exist empty (seeded by a test, or left behind by remove).
  readonly folders = new Set<string>();
  removedFolders: string[] = [];
  failRemoveFolder: ((folder: string) => boolean) | null = null;

  async listFolder(folder: string): Promise<string[] | null> {
    const prefix = `${folder}/`;
    const names = new Set<string>();
    let exists = this.folders.has(folder);
    for (const p of [...this.files.keys(), ...this.folders]) {
      if (!p.startsWith(prefix)) continue;
      exists = true;
      names.add(p.slice(prefix.length).split("/")[0]);
    }
    return exists ? [...names] : null;
  }

  // As production: list, and remove only when empty (the platforms'
  // rmdir itself is recursive or refuses everything — no guarantee).
  async removeFolderIfEmpty(folder: string): Promise<boolean> {
    if (this.failRemoveFolder?.(folder)) throw new Error(`power loss at rmdir ${folder}`);
    const entries = await this.listFolder(folder);
    if (entries !== null && entries.length > 0) return false;
    this.folders.delete(folder);
    this.removedFolders.push(folder);
    return true;
  }
}

