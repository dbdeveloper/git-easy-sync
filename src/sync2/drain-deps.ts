// Production DrainDeps builder — composes the real engine surfaces into
// the DrainDeps contract drainOnce was built and tested against.
// Sync2Manager.buildDeps calls it for every drain; this module is the one
// place that knows how every seam maps onto production:
//
//   DrainClient        ← GithubClient (+ worker base64) via
//                        makeDrainClient below
//   getGuardedHead     ← MainHeadGuard, the SYNC2 §7.10 monotonic-head
//                        guard; its STATE outlives a drain (replica lag
//                        is a session concern), so the manager owns the
//                        instance
//   explainMissingHead ← why there is no head: empty repo / missing
//                        branch / unknown repo (owner, 2026-11-17)
//   baselines          ← FileBaselinesStore group ops (§2.2.1)
//   hot                ← HotMetadataStore (the conflict branch is
//                        stored by NAME only; its head is always read
//                        live, §II.7)
//   vaultFiles         ← makeVaultFileReader (step 2b)
//   mergeBlobs         ← makeWorkerMergeBlobs (step 2b)
//   discovery          ← discovery.ts Layer 1 + getCommitInfoForPath
//   claimBatch         ← BatchClaimer (R3b), one instance per build
//   Layer-2 transport  ← getContentsMetadataAtRef with the
//                        sync_store as blobSink (§II.13)
//
// Commit messages and the author come from the manager: one message per
// batch from its createdAt, and the author identity from Settings
// (gitAuthor) with date = batch.createdAt on main pushes — so the
// committedAt the mtime invariant reads is the moment of the Commit.

import type { CancelSignal } from "../cancel-signal";
import { type Vault } from "obsidian";
import { NotFoundError, ConflictError } from "../errors";
import type { NewTreeRequestItem } from "../github/client";
import type {
  DrainDeps,
  DrainClient,
  DrainProgress,
  VaultFileReader,
} from "./drain";
import {
  getChangedFilesFromGitHubRepo,
  getCommitInfoForPath,
} from "./discovery";
import { makeWorkerMergeBlobs } from "./diff3";
import { makeVaultFileReader } from "./vault-file-reader";
import BatchClaimer, { takeBatchOutOfQueue } from "./get-batch";
import { collectQueueReferencedShas } from "./queue-sha-index";
import NetworkBoundary from "./network-boundary";
import SyncStore from "./sync-store";
import type { HeldPluginUpdates } from "./held-plugins";
import DrainJournal from "./drain-journal";
import ConflictStoreV2 from "./conflict-store-v2";
import SiblingTx from "./sibling-tx";
import {
  formatSyncMessage,
  formatConflictMessage,
  formatInitMessage,
  formatMergeConflictBranchMessage,
} from "./commit-message";
import type { TrashHooks } from "./trash-hooks";
import { refuseIfRetired } from "./live-drains";

interface Logger {
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error?(message: string, data?: unknown): void;
}

// ── MainHeadGuard — SYNC2 §7.10, ported verbatim ────────────────────
// Never trust a head read that matches a head we confirmed earlier
// this session and have already superseded — that is a replica-lagged
// read of our own past push. Back off and re-read until the replica
// catches up; past the window, accept a still-behind read as reality
// (append-only assumption). State spans drains: the caller owns one
// instance per session.

const MONOTONIC_HEAD_WINDOW_MS = 10_000;
const MONOTONIC_HEAD_BASE_DELAY_MS = 500;
const MONOTONIC_HEAD_MAX_DELAY_MS = 4_000;

export class MainHeadGuard {
  private recentConfirmedHeads: Array<{ sha: string; at: number }> = [];
  private readonly windowMs: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger?: Logger;

  constructor(opts?: {
    windowMs?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    logger?: Logger;
  }) {
    this.windowMs = opts?.windowMs ?? MONOTONIC_HEAD_WINDOW_MS;
    this.baseDelayMs = opts?.baseDelayMs ?? MONOTONIC_HEAD_BASE_DELAY_MS;
    this.maxDelayMs = opts?.maxDelayMs ?? MONOTONIC_HEAD_MAX_DELAY_MS;
    this.now = opts?.now ?? (() => Date.now());
    this.sleep =
      opts?.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.logger = opts?.logger;
  }

  // Record a head we just CONFIRMED (pushCommitFromTree 200, or the
  // FINALIZE merge's main PATCH — BOTH movers of main feed the guard).
  noteConfirmedHead(sha: string): void {
    const nowMs = this.now();
    this.recentConfirmedHeads.push({ sha, at: nowMs });
    const cutoff = nowMs - this.windowMs;
    this.recentConfirmedHeads = this.recentConfirmedHeads.filter(
      (h) => h.at >= cutoff,
    );
  }

  async guardedRead(read: () => Promise<string>): Promise<string> {
    let delay = this.baseDelayMs;
    let waited = 0;
    for (;;) {
      const got = await read();
      const cutoff = this.now() - this.windowMs;
      this.recentConfirmedHeads = this.recentConfirmedHeads.filter(
        (h) => h.at >= cutoff,
      );
      const idx = this.recentConfirmedHeads.findIndex((h) => h.sha === got);
      const superseded =
        idx >= 0 && idx < this.recentConfirmedHeads.length - 1;
      if (!superseded) return got;
      if (waited >= this.windowMs) {
        this.logger?.warn(
          "monotonic-head: read stuck behind a confirmed head past the window — accepting as real (append-only assumption)",
          { read: got },
        );
        return got;
      }
      // A retry the normal course does not take — WARN (owner, 2026-10-08).
      this.logger?.warn(
        "monotonic-head: read is a SUPERSEDED confirmed head (replica lag) — backoff + re-read",
        { read: got, delayMs: delay },
      );
      await this.sleep(delay);
      waited += delay;
      delay = Math.min(delay * 2, this.maxDelayMs);
    }
  }
}

// ── makeDrainClient — GithubClient → DrainClient ────────────────────

// Structural subset of GithubClient the adapter touches — kept
// explicit so unit tests fake exactly this surface and nothing more.
export interface DrainGithubClient {
  getBranchHeadSha(args?: {
    retry?: boolean;
    maxRetries?: number;
  }): Promise<string>;
  getBranchHeadShaByName(args: {
    branch: string;
    retry?: boolean;
  }): Promise<string | null>;
  getCommit(args: {
    sha: string;
    retry?: boolean;
  }): Promise<{ tree: { sha: string } }>;
  createTree(args: {
    tree: { tree: NewTreeRequestItem[]; base_tree?: string };
    retry?: boolean;
  }): Promise<string>;
  createBlob(args: {
    content: string;
    encoding?: "utf-8" | "base64";
    retry?: boolean;
  }): Promise<{ sha: string }>;
  createCommit(args: {
    message: string;
    treeSha: string;
    parents?: string[];
    author?: { name: string; email: string; date: string };
    retry?: boolean;
  }): Promise<string>;
  pushCommitFromTree(args: {
    treeSha: string;
    parent: string | null;
    message: string;
    author?: { name: string; email: string; date: string };
    retry?: boolean;
  }): Promise<{ sha: string; committedAt: number }>;
  pushCommitToBranch(args: {
    branch: string;
    parent: string | null;
    // A fresh branch (parent null) is rooted here: the main head the
    // drain already holds. The client reads nothing about main itself.
    root?: string;
    entries: Array<{ path: string; sha: string | null }>;
    message: string;
    author?: { name: string; email: string; date: string };
    retry?: boolean;
  }): Promise<{ sha: string }>;
  getContentsMetadataAtRef(args: {
    path: string;
    ref: string;
    blobSink?: {
      has(sha: string): Promise<boolean>;
      save(sha: string, bytes: ArrayBuffer): Promise<void>;
    };
    retry?: boolean;
  }): Promise<{ sha: string; size: number; blob: ArrayBuffer | null } | null>;
  getBlob(args: {
    sha: string;
    retry?: boolean;
  }): Promise<{ content: string; encoding: string }>;
  createFile(args: {
    path: string;
    content: string;
    message: string;
    retry?: boolean;
  }): Promise<{ commitSha: string }>;
  updateReference(args: {
    ref: string;
    sha: string;
    retry?: boolean;
  }): Promise<void>;
  deleteReference(args: { ref: string; retry?: boolean }): Promise<void>;
  createReference(args: { ref: string; sha: string; retry?: boolean }): Promise<void>;
  repoExists(args: { retry?: boolean }): Promise<boolean>;
  compare(args: {
    base: string;
    head: string;
    retry?: boolean;
  }): Promise<{
    status: "ahead" | "behind" | "identical" | "diverged";
    files: Array<{
      filename: string;
      status: string;
      sha: string | null;
      previous_filename?: string;
    }>;
  }>;
  getRepoTree(args: { sha: string; retry?: boolean }): Promise<{
    files: Array<{ path: string; sha: string; size: number | null }>;
    truncated: boolean;
  }>;
  listCommitsForPath(args: {
    path: string;
    branch: string;
    perPage?: number;
    retry?: boolean;
  }): Promise<Array<{ sha: string; date: string; message: string }>>;
}

export interface MakeDrainClientDeps {
  client: DrainGithubClient;
  // The configured main branch — updateMainRef needs the name and the
  // adapter deliberately doesn't know settings.
  mainBranch(): string;
  headGuard: MainHeadGuard;
  decodeBase64(b64: string): Promise<ArrayBuffer>;
  // sync_store — the §II.13 blobSink for inline GET-fallback bytes.
  blobSink: {
    has(sha: string): Promise<boolean>;
    save(sha: string, bytes: ArrayBuffer): Promise<void>;
  };
}

export function makeDrainClient(deps: MakeDrainClientDeps): DrainClient {
  const { client, headGuard } = deps;
  return {
    // Owner, 2026-11-17: asked only when getGuardedHead() said "no head".
    async explainMissingHead() {
      try {
        await client.getBranchHeadSha({ retry: true });
        return "present" as const; // a stale "not found"
      } catch (err) {
        if (err instanceof ConflictError) return "empty" as const; // 409: no commits at all
        if (!(err instanceof NotFoundError)) throw err;
      }
      return (await client.repoExists({ retry: true }))
        ? ("branch-missing" as const)
        : ("unknown-repo" as const);
    },

    async restoreBranch(sha: string) {
      await client.createReference({ ref: `refs/heads/${deps.mainBranch()}`, sha, retry: true });
      headGuard.noteConfirmedHead(sha);
    },

    async getGuardedHead() {
      try {
        return await headGuard.guardedRead(() =>
          client.getBranchHeadSha({ retry: true }),
        );
      } catch (err) {
        // Bare repo: 404 (no such ref) or 409 ("Git Repository is
        // empty") — the drain's legal head==null cold-start signal.
        if (err instanceof NotFoundError || err instanceof ConflictError) {
          return null;
        }
        throw err;
      }
    },

    // ⚠️ EVERY adapter method forces `retry: true` (gate finding
    // 2026-08-31, H2): the drain's NetworkBoundary wrapper only retries
    // NetworkError, so a RETRIABLE HTTP status (503/502/429 on a ref
    // PATCH) must be retried by the client's own retryUntil — exactly
    // as the old engine did. Without it a transient 503 aborted the
    // whole drain.
    getCommit: (args) => client.getCommit({ ...args, retry: true }),
    createTree: (args) => client.createTree({ ...args, retry: true }),
    createBlob: (args) => client.createBlob({ ...args, retry: true }),

    async pushCommitFromTree(args) {
      const r = await client.pushCommitFromTree({ ...args, retry: true });
      headGuard.noteConfirmedHead(r.sha); // we MOVED main — feed the guard
      return r;
    },

    async getContentsMetadataAtRef(path, ref) {
      const r = await client.getContentsMetadataAtRef({
        path,
        ref,
        blobSink: deps.blobSink,
        retry: true,
      });
      return r === null ? null : { sha: r.sha, size: r.size };
    },

    // §II.13.2 — Layer 2's bulk source. Straight passthrough on
    // purpose: `truncated` is the DRAIN's decision to act on (fall
    // back to per-path), not something to swallow here.
    async getRepoTreeAtCommit(sha) {
      return client.getRepoTree({ sha, retry: true });
    },

    async getBlobFromRepo(sha) {
      let blob: { content: string; encoding: string };
      try {
        blob = await client.getBlob({ sha, retry: true });
      } catch (err) {
        if (err instanceof NotFoundError) return null; // GC'd / never existed
        throw err;
      }
      return deps.decodeBase64(blob.content);
    },

    getBranchHeadSha: (branch) =>
      client.getBranchHeadShaByName({ branch, retry: true }),

    pushCommitToBranch: (args) =>
      client.pushCommitToBranch({ ...args, retry: true }),

    async seedBareRepoWithFile({ path, contentBase64, message }) {
      const r = await client.createFile({
        path,
        content: contentBase64,
        message,
        retry: true,
      });
      headGuard.noteConfirmedHead(r.commitSha); // the seed MOVED main
      return { commitSha: r.commitSha };
    },

    getCommitInfoForPath: (path, atSha) =>
      getCommitInfoForPath(client, path, atSha),

    async createMergeCommit({ treeSha, parents, message, author }) {
      const sha = await client.createCommit({
        message,
        treeSha,
        parents: [...parents],
        author,
        retry: true,
      });
      return { sha };
    },

    async updateMainRef(sha) {
      await client.updateReference({
        ref: `heads/${deps.mainBranch()}`,
        sha,
        retry: true,
      });
      headGuard.noteConfirmedHead(sha); // FINALIZE moves main too
    },

    async compareStatus(base, head) {
      try {
        const r = await client.compare({ base, head, retry: true });
        return r.status;
      } catch (err) {
        // GitHub answers 404 for UNRELATED histories (and for a GC'd
        // sha). Either way the base is certainly NOT an ancestor of
        // head — exactly what FINALIZE's idempotence check wants to
        // know (gate finding, G3/G4).
        if (err instanceof NotFoundError) return "diverged";
        throw err;
      }
    },

    async deleteBranch(branch) {
      // deleteReference already treats "ref does not exist" (422 on
      // this endpoint) as success — "already gone" is the drain's
      // idempotent-FINALIZE case.
      await client.deleteReference({ ref: `heads/${branch}`, retry: true });
    },
  };
}

// ── buildDrainDeps — the full production composition ────────────────

export interface BuildDrainDepsArgs {
  vault: Vault;
  selfPluginId: string;
  client: DrainGithubClient;
  mainBranch(): string;
  headGuard: MainHeadGuard;
  worker: {
    computeSha(bytes: ArrayBuffer): Promise<string>;
    decodeBase64(b64: string): Promise<ArrayBuffer>;
    mergeText(
      ours: string,
      base: string,
      theirs: string,
    ): Promise<
      | { kind: "clean"; content: string }
      | { kind: "conflict"; conflictMarkedContent: string }
    >;
  };
  // Long-lived stores — owned by the manager/session, not per drain.
  syncStore: SyncStore;
  journal: DrainJournal;
  conflictStore: ConflictStoreV2;
  siblingTx: SiblingTx;
  hotMeta: {
    getLastSyncCommitSha(): string | null;
    getConflictBranch(): { name: string } | null;
    getHeldPluginUpdates(): HeldPluginUpdates;
    // The re-ask's names (hot-metadata.ts). Absent (a fake): the re-ask
    // is off.
    getRecheckLinks?(): string[];
    // PARTIAL — see the adapter below: a hold writes its own field
    // alone, mid-run, and must not blank the sync pointers.
    update(fields: {
      lastSyncCommitSha?: string | null;
      conflictBranch?: { name: string } | null;
      heldPluginUpdates?: HeldPluginUpdates;
      recheckLinks?: string[];
    }): Promise<void>;
  };
  baselines: {
    get(
      path: string,
    ): Promise<
      { baselineSha: string; mtime: number; size: number } | undefined
    >;
    setMany(
      entries: Array<{
        path: string;
        baselineSha: string;
        mtime: number;
        size: number;
      }>,
    ): Promise<void>;
    removeMany(paths: string[]): Promise<void>;
    allPaths(): Promise<string[]>;
    allPaths(): Promise<string[]>;
    getMany(
      paths: string[],
    ): Promise<Map<string, { baselineSha: string; mtime: number; size: number }>>;
  };
  tokenExpired(): Promise<boolean>;
  // Asynchronous in production (ChangeDetector.checkSyncable): every
  // caller awaits it.
  isSyncable(path: string): boolean | Promise<boolean>;
  // ChangeDetector.heldBy with the same scope — the re-ask's question, for
  // discovery and for the drain. Absent (a fake): the re-ask is off.
  heldBy?(path: string): Promise<string | null>;
  // ChangeDetector.linkHolding with the same scope: is a written-down link
  // still there? Absent (a fake): the re-ask is off.
  linkHolding?(path: string): Promise<string | null>;
  // DOT-FILES §8.0 seed markers (optional: the fake-ancestor rule
  // simply does not fire when absent, which is the pre-§8.0 behaviour).
  gitignoreSeeds?: { matches(path: string, sha: string | null): boolean };
  // Sweep source №5 — the Deleted bin's pending captures (§5.2.1).
  deletedBinReferencedShas?: () => Set<string>;
  // Sweep source — the versions open History tabs hold (TODO 63).
  historyReferencedShas?: () => Promise<Set<string>>;
  deviceLabel(): string;
  maxAutoMergeFileSize(): number;
  // S1: git identity thunk (settings gitAuthor) — drainOnce stamps
  // main pushes with batch.createdAt, conflict/merge with now().
  gitAuthor?: () => { name: string; email: string } | null;
  // The person confirmed creating the branch (owner, 2026-11-17).
  mayCreateBranch?: () => boolean;
  // S1: cooperative cancel (manager's abort flag).
  cancelRequested?: () => boolean;
  // The drain's retries (NetworkBoundary) stop on "Cancel sync".
  cancelSignal?: CancelSignal;
  trashHooks?: TrashHooks | null;
  // Pull-side canonicalize toggle (autoCanonicalizeTextFiles) — the
  // third of text-normalize.ts's three must-agree sites.
  autoCanonicalize?: () => boolean;
  // GITKEEP I4/I31: the commit's folder journal (marking only).
  markFolder?: (folder: string) => void;
  // GITKEEP I25a: the .gitkeep paths this drain removes (owner clears).
  gitkeepsBeingRemoved?: Set<string>;
  onProgress?: (p: DrainProgress) => void;
  logger?: Logger;
  now?: () => number;
}

export function buildDrainDeps(args: BuildDrainDepsArgs): DrainDeps {
  const now = args.now ?? (() => Date.now());
  const claimer = new BatchClaimer({
    vault: args.vault,
    selfPluginId: args.selfPluginId,
    syncStore: args.syncStore,
    logger: args.logger,
  });
  const computeSha = (bytes: ArrayBuffer): Promise<string> =>
    args.worker.computeSha(bytes);

  return {
    vault: args.vault,
    selfPluginId: args.selfPluginId,
    client: makeDrainClient({
      client: args.client,
      mainBranch: args.mainBranch,
      headGuard: args.headGuard,
      decodeBase64: (b64) => args.worker.decodeBase64(b64),
      blobSink: {
        has: (sha) => args.syncStore.existInSyncStore(sha),
        save: (sha, bytes) => args.syncStore.saveBlobToSyncStore(sha, bytes),
      },
    }),
    syncStore: args.syncStore,
    journal: args.journal,
    // Fresh per build: NetworkBoundary scope belongs to the CALLER
    // (per-drain), never module-global — Phase 2 Group A design fact.
    network: new NetworkBoundary({
      vault: args.vault,
      selfPluginId: args.selfPluginId,
      cancelSignal: args.cancelSignal,
    }),
    claimBatch: () => claimer.getBatch(),
    // A sent batch leaves the queue in ONE step (owner, 2026-11-30): renamed
    // into the staging area, removed there. Removed in place, Obsidian's
    // desktop rmdir (fs.rm) takes it apart entry by entry, and at queue
    // length 1 a Commit's fold could claim it in between — its `.attempted`
    // already gone, meta.json still there — and fold into a batch that then
    // vanishes with the fold's changes.
    removeBatchDir: async (dir) => {
      refuseIfRetired();
      await takeBatchOutOfQueue(args.vault, args.selfPluginId, dir);
    },
    queueReferencedShas: () =>
      collectQueueReferencedShas(args.vault, args.selfPluginId),
    baselines: {
      get: (p) => args.baselines.get(p),
      getMany: (paths) => args.baselines.getMany(paths),
      setMany: (entries) => args.baselines.setMany(entries),
      removeMany: (paths) => args.baselines.removeMany(paths),
      hasAny: async () => (await args.baselines.allPaths()).length > 0,
      listUnder: async (prefix: string) => {
        // §5.4 — every baseline under a plugin folder, so a hold can
        // put them back after the change detector erases them. Built
        // over `allPaths` + ONE `getMany` (§2.2.1 group read) rather than
        // a new store query: it runs once per hold, which is rare by
        // construction. The full entry is kept — a hold has to restore
        // `{mtime, size}` too, or the change detector's stat
        // short-circuit is defeated for that path for good.
        const all = await args.baselines.allPaths();
        const under = all.filter((p: string) => p.startsWith(prefix));
        const found = await args.baselines.getMany(under);
        const out: Array<{
          path: string;
          baselineSha: string;
          mtime: number;
          size: number;
        }> = [];
        for (const path of under) {
          const b = found.get(path);
          if (b === undefined) continue;
          out.push({
            path,
            baselineSha: b.baselineSha,
            mtime: b.mtime,
            size: b.size,
          });
        }
        return out;
      },
    },
    discoverChangedFiles: (base, head) =>
      getChangedFilesFromGitHubRepo(
        {
          client: {
            compare: (a) => args.client.compare({ ...a, retry: true }),
            getRepoTree: (a) => args.client.getRepoTree({ ...a, retry: true }),
          },
          baselines: args.baselines,
          isSyncable: args.isSyncable,
          heldBy: args.heldBy,
          logger: args.logger,
        },
        base,
        head,
      ),
    hot: {
      getLastSyncCommitSha: () => args.hotMeta.getLastSyncCommitSha(),
      getConflictBranch: () => {
        const cb = args.hotMeta.getConflictBranch();
        return cb === null ? null : { name: cb.name };
      },
      getHeldPluginUpdates: () => args.hotMeta.getHeldPluginUpdates(),
      getRecheckLinks:
        args.hotMeta.getRecheckLinks !== undefined
          ? () => args.hotMeta.getRecheckLinks!()
          : undefined,
      // ⚠️ PARTIAL writes are the point (§5.5): the hold gate updates
      // `heldPluginUpdates` ALONE, mid-run, because the record and the
      // baselines it rescues have to land together. Only the fields
      // actually present are forwarded, so a hold write cannot blank
      // the sync pointers.
      update: async (f) => {
        const partial: Parameters<typeof args.hotMeta.update>[0] = {};
        if (f.lastSyncCommitSha !== undefined) {
          partial.lastSyncCommitSha = f.lastSyncCommitSha;
        }
        if (f.conflictBranchName !== undefined) {
          // The NAME only: §II.7 — the conflict head is always read
          // live, never persisted.
          partial.conflictBranch =
            f.conflictBranchName === null ? null : { name: f.conflictBranchName };
        }
        if (f.heldPluginUpdates !== undefined) {
          partial.heldPluginUpdates = f.heldPluginUpdates;
        }
        if (f.recheckLinks !== undefined) {
          partial.recheckLinks = f.recheckLinks;
        }
        await args.hotMeta.update(partial);
      },
    },
    conflictStore: args.conflictStore,
    siblingTx: args.siblingTx,
    tokenExpired: args.tokenExpired,
    isSyncable: args.isSyncable,
    heldBy: args.heldBy,
    linkHolding: args.linkHolding,
    gitignoreSeeds: args.gitignoreSeeds,
    deletedBinReferencedShas: args.deletedBinReferencedShas,
    historyReferencedShas: args.historyReferencedShas,
    vaultFiles: makeVaultFileReader({
      vault: args.vault,
      autoCanonicalize: args.autoCanonicalize,
      computeSha,
      trashHooks: args.trashHooks,
      logger: args.logger,
      // The ONE folder whose loadable files are staged for the
      // bootloader instead of written live.
      selfPluginId: args.selfPluginId,
      markFolder: args.markFolder,
      gitkeepsBeingRemoved: args.gitkeepsBeingRemoved,
    }),
    markFolder: args.markFolder,
    mergeBlobs: makeWorkerMergeBlobs(args.worker),
    computeSha,
    maxAutoMergeFileSize: args.maxAutoMergeFileSize,
    deviceLabel: args.deviceLabel,
    // Per-batch (owner decision, THE SWITCH п.2): drainOnce passes the
    // BATCH's createdAt for main pushes, now() for conflict pushes —
    // formatSyncMessage's uniqueness/greppability contract (§4.4).
    commitMessage: (whenMs) => formatSyncMessage(args.deviceLabel(), whenMs),
    conflictMessage: (whenMs) =>
      formatConflictMessage(args.deviceLabel(), whenMs),
    seedMessage: (whenMs) => formatInitMessage(args.deviceLabel(), whenMs),
    mergeMessage: (whenMs) =>
      formatMergeConflictBranchMessage(args.deviceLabel(), whenMs),
    gitAuthor: args.gitAuthor,
    mayCreateBranch: args.mayCreateBranch,
    cancelRequested: args.cancelRequested,
    now,
    onProgress: args.onProgress,
    logger: args.logger,
  };
}

// Re-exported so the SWITCH commit has one import site for the whole
// production surface.
export type { DrainDeps, DrainClient, VaultFileReader };
