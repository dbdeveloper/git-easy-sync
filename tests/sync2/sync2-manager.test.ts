import WorkerClient from "../../src/worker/worker-client";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import { Sync2Manager, Sync2ManagerDeps } from "../../src/sync2/sync2-manager";
import { DrainResult, DrainStatus as DrainOutcome } from "../../src/sync2/drain";
import SyncStore, { PIN_OWNER_COMMIT } from "../../src/sync2/sync-store";
import DrainJournal, { emptyDrainState } from "../../src/sync2/drain-journal";
import { DELETED } from "../../src/sync2/diff3";
import { CancelSignal } from "../../src/cancel-signal";
import { DELETED_SHA_HASH } from "../../src/sync2/discovery";
import ConflictStoreV2 from "../../src/sync2/conflict-store-v2";
import SiblingTx from "../../src/sync2/sibling-tx";
import BatchWriter from "../../src/sync2/batch-writer";
import HotMetadataStore from "../../src/sync2/hot-metadata";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import { appendProgress, progressFilePath } from "../../src/sync2/vault-step-progress";
import ChangeDetector from "../../src/sync2/change-detector";
import GI from "../../src/gi";
import { FileChange } from "../../src/sync2/types";
import { calculateGitBlobSHA } from "../../src/utils";
import { mergeText } from "../../src/sync2/three-way-merge";
import { AuthError, BranchMissingError, CancelledError, IdentityUnverifiedError, NetworkError, PushesRacingError, RateLimitError, SwitchDeferredError, UnknownRepoError } from "../../src/errors";
import BatchClaimer from "../../src/sync2/get-batch";
import { resetRuntimeState } from "../../src/sync2/reset";
import { ATTEMPTED_COMMIT_MARKER } from "../../src/sync2/batch-metafile";
import { readNetworkErrorMark } from "../../src/sync2/network-boundary";
import manifest from "../../manifest.json";

// THE SWITCH shell (Phase 5.5 step 4): the manager is a thin
// composition over drainOnce — these tests pin the SHELL's own
// session-scoped behavior with a FAKE engine (drainFn seam): the R3a
// commit singleton + bell, the H3 drain collapse, the status/latch
// mapping, the vault-step→UI signal derivation, the zero-byte guard,
// and the ≤100 batch slicing. The ENGINE's behavior is pinned by the
// drain suites; the real composition by the integration gate.

const PLUGIN_ID = manifest.id;
const CONFIG_DIR = ".obsidian";

const okResult = (over?: Partial<DrainResult>): DrainResult => ({
  status: "ok",
  layer2Corrections: [],
  conflictVerdicts: [],
  vaultStepErrors: [],
  cancelledConflicts: [],
  newConflictCopies: [],
  pushedCommits: [],
  finalizedMergeSha: null,
  vaultStepWrites: [],
  vaultStepRemoves: [],
  selfUpdateStaged: [],
  pushedPaths: [],
  ...over,
});

describe("Sync2Manager (THE SWITCH shell)", () => {
  let dir: string;
  let vault: Vault;
  let deps: Sync2ManagerDeps;
  let manager: Sync2Manager;
  let drainCalls: number;
  let drainResult: DrainResult;
  let drainGate: Promise<void> | null;
  let findChangesResult: FileChange[];
  let detectorCalls: number;
  let writtenBatches: FileChange[][];
  let notices: { committed: number[]; noChanges: number };
  let pluginReloads: string[][];
  let cancelledConflicts: string[];
  let conflictsTouched: number;
  let completed: Array<{
    pushedFiles: number;
    pulledFiles: number;
    pluginsUpdated?: number;
    pluginsRemoved?: number;
    conflicts: number;
    ok: boolean;
    cancelled: boolean;
  }>;
  let latched: Array<401 | 403>;
  let hotMetaRef: HotMetadataStore;
  let baselinesRef: FileBaselinesStore;

  const put = (p: string, content: string): void => {
    const abs = path.join(dir, p);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };

  const modified = (p: string, size = 1): FileChange => ({
    kind: "modified",
    path: p,
    size,
    mtime: 0,
    previousRemoteSha: "prev",
  });

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "mgr-shell-test-"));
    fs.mkdirSync(path.join(dir, CONFIG_DIR), { recursive: true });
    vault = new Vault(dir);
    const syncStore = new SyncStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    const journal = new DrainJournal({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    const conflictStore = new ConflictStoreV2({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await conflictStore.load();
    const siblingTx = new SiblingTx({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      store: conflictStore,
      computeSha: calculateGitBlobSHA,
      generateGuid: () => "g",
    });
    const hotMeta = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await hotMeta.load();
    const baselines = new FileBaselinesStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    const gi = new GI(dir);
    const detector = new ChangeDetector({
      vault: vault as never,
      hotMeta,
      baselines,
      gi,
      configDir: CONFIG_DIR,
      selfPluginId: PLUGIN_ID,
      vaultRoot: dir,
      syncConfigDir: () => true,
    });
    // The shell suite fakes findChanges — detector mechanics have
    // their own suite.
    detectorCalls = 0;
    findChangesResult = [];
    detector.findChanges = async () => {
      detectorCalls += 1;
      return findChangesResult;
    };
    const realWriter = new BatchWriter({
      workerClient: new WorkerClient(),
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      autoCanonicalize: () => false,
      logger: { info: () => {}, warn: () => {} },
    });
    writtenBatches = [];
    const batchWriter = {
      writeBatch: async (changes: FileChange[]) => {
        writtenBatches.push(changes);
        return realWriter.writeBatch(changes);
      },
      consolidateIntoTail: async () => null,
    } as unknown as BatchWriter;

    drainCalls = 0;
    drainResult = okResult();
    drainGate = null;
    notices = { committed: [], noChanges: 0 };
    pluginReloads = [];
    cancelledConflicts = [];
    conflictsTouched = 0;
    completed = [];
    latched = [];

    deps = {
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      configDir: CONFIG_DIR,
      client: {} as never,
      worker: {
        computeGitBlobSHA: calculateGitBlobSHA,
        decodeBase64: async (b64) =>
          Uint8Array.from(Buffer.from(b64, "base64")).buffer as ArrayBuffer,
        mergeText: async (o, b, t) => mergeText(o, b, t),
      },
      hotMeta,
      baselines,
      detector,
      batchWriter,
      syncStore,
      journal,
      conflictStore,
      siblingTx,
      isSyncable: () => true,
      // §8.0: no markers in the shell suite — the rule simply doesn't
      // fire, which is what the pre-§8.0 behaviour was.
      gitignoreSeeds: { matches: () => false },
      mainBranch: () => "main",
      deviceLabel: () => "shell-test",
      maxAutoMergeFileSize: () => 1_000_000,
      accumulateOfflineSyncs: () => false,
      tokenExpired: async () => false,
      onTokenExpired: (s) => latched.push(s),
      onLocalCommitted: (n) => notices.committed.push(n),
      onNoLocalChanges: () => (notices.noChanges += 1),
      onSyncCompleted: (s) => completed.push(s),
      onPluginsAffected: (ids) => pluginReloads.push(ids),
      onConflictCancelled: (p) => cancelledConflicts.push(p),
      onConflictsTouched: () => conflictsTouched++,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      drainFn: async () => {
        drainCalls += 1;
        if (drainGate) await drainGate;
        return drainResult;
      },
    };
    hotMetaRef = hotMeta;
    baselinesRef = baselines;
    manager = new Sync2Manager(deps);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // H15 (2026-11-20, probed): Reset waited only for a DRAIN. A commit pass
  // in flight went on after the wipe and wrote into the fresh `.runtime/`
  // — stale baselines (its stat refreshes), a batch counted against the
  // old baselines, their bytes — and the first Sync after the reset kept
  // them. With a new repository the cold-start discovery then took a stale
  // baseline's path as deleted on GitHub (the file left the vault) or as
  // changed there (the person's content silently replaced). Owner,
  // 2026-11-20, option (b): Reset HOLDS every Sync and Commit from its
  // start to its end, cancels the one in flight — the scan now stops on a
  // cancel between files — and wipes only once nothing runs.
  describe("🔑 Reset holds syncs and commits, and never wipes under a commit (H15)", () => {
    const runtime = () => path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime");
    const walk = (d: string, base = d): string[] =>
      fs.existsSync(d)
        ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
            e.isDirectory() ? walk(path.join(d, e.name), base) : [path.relative(base, path.join(d, e.name))],
          )
        : [];
    const realScanner = () =>
      new ChangeDetector({
        vault: vault as never,
        hotMeta: hotMetaRef,
        baselines: baselinesRef,
        gi: new GI(dir),
        configDir: CONFIG_DIR,
        selfPluginId: PLUGIN_ID,
        vaultRoot: dir,
        syncConfigDir: () => true,
      });
    const resetDeps = () => ({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      cancelDrain: () => manager.cancelDrain(),
      isDrainRunning: () => manager.isDrainRunning(),
      holdForReset: () => manager.holdForReset(),
      releaseResetHold: () => manager.releaseResetHold(),
      isIdleForReset: () => manager.isIdleForReset(),
      reinitStores: async () => {
        await hotMetaRef.load();
        await baselinesRef.clear();
      },
    });
    const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;

    it("a Reset during the commit scan leaves NOTHING of that commit in the fresh .runtime/", async () => {
      // a.md: same content, older mtime → a stat refresh; b.md changed → a batch.
      fs.writeFileSync(path.join(dir, "a.md"), "a\n");
      fs.writeFileSync(path.join(dir, "b.md"), "b-changed\n");
      fs.writeFileSync(path.join(dir, "c.md"), "c\n");
      await baselinesRef.setMany([
        { path: "a.md", baselineSha: await calculateGitBlobSHA(enc("a\n")), mtime: 1, size: 2 },
        { path: "b.md", baselineSha: await calculateGitBlobSHA(enc("b\n")), mtime: 1, size: 2 },
        { path: "c.md", baselineSha: await calculateGitBlobSHA(enc("c\n")), mtime: 1, size: 2 },
      ]);
      deps.detector = realScanner();
      deps.batchWriter = new BatchWriter({
        workerClient: new WorkerClient(),
        vault: vault as never,
        selfPluginId: PLUGIN_ID,
        syncStore: deps.syncStore,
        autoCanonicalize: () => false,
        logger: { info: () => {}, warn: () => {} },
      });
      manager = new Sync2Manager(deps);
      // The reset starts while the scan reads its first file.
      const adapter = vault.adapter as unknown as Record<string, unknown>;
      const realRead = (adapter.readBinary as (p: string) => Promise<ArrayBuffer>).bind(adapter);
      let reset: Promise<unknown> | null = null;
      adapter.readBinary = async (p: string) => {
        if (reset === null) reset = resetRuntimeState(resetDeps(), { drainWaitMs: 5000, pollMs: 5 });
        return realRead(p);
      };
      Object.defineProperty(vault, "adapter", { get: () => adapter, configurable: true });
      await manager.commitOnly().catch(() => {});
      expect(await reset).toBe("done");
      expect(walk(runtime())).toEqual([]);
    });

    it("a cancel before ANY file of the scan, then a clean commit → the queue and the baselines of an uncancelled commit", async () => {
      // Changed files (read in the check stage) and one with only a newer
      // mtime (a stat refresh), so every file of the scan is a stop point.
      const seed = async () => {
        for (const n of ["a", "b", "c", "d"]) {
          fs.writeFileSync(path.join(dir, `${n}.md`), `${n}-changed\n`);
          await baselinesRef.setMany([{ path: `${n}.md`, baselineSha: await calculateGitBlobSHA(enc(`${n}\n`)), mtime: 1, size: 2 }]);
        }
        fs.writeFileSync(path.join(dir, "same.md"), "same\n");
        await baselinesRef.setMany([{ path: "same.md", baselineSha: await calculateGitBlobSHA(enc("same\n")), mtime: 1, size: 5 }]);
      };
      const queueEntries = () => {
        const q = path.join(runtime(), "push-queue");
        if (!fs.existsSync(q)) return [];
        return fs.readdirSync(q).flatMap((d) => {
          const meta = JSON.parse(fs.readFileSync(path.join(q, d, "meta.json"), "utf8")) as { entries: Array<{ path: string; sha: string }> };
          return meta.entries.map((e) => `${e.path}@${e.sha}`);
        }).sort();
      };
      const baselineView = async () => {
        const out: string[] = [];
        for (const p of (await baselinesRef.allPaths()).sort()) {
          const b = await baselinesRef.get(p);
          out.push(`${p}@${b?.baselineSha}/${b?.size}`);
        }
        return out;
      };
      const fresh = () => {
        deps.detector = realScanner();
        deps.batchWriter = new BatchWriter({
          workerClient: new WorkerClient(), vault: vault as never, selfPluginId: PLUGIN_ID,
          syncStore: deps.syncStore, autoCanonicalize: () => false, logger: { info: () => {}, warn: () => {} },
        });
        manager = new Sync2Manager(deps);
      };
      const wipe = async () => {
        fs.rmSync(runtime(), { recursive: true, force: true });
        await baselinesRef.clear();
      };
      const adapter = vault.adapter as unknown as Record<string, unknown>;
      const realRead = (adapter.readBinary as (p: string) => Promise<ArrayBuffer>).bind(adapter);
      Object.defineProperty(vault, "adapter", { get: () => adapter, configurable: true });

      await seed();
      fresh();
      await manager.commitOnly();
      const wantQueue = queueEntries();
      const wantBaselines = await baselineView();
      expect(wantQueue.length).toBe(4);

      for (let k = 1; k <= 5; k++) {
        await wipe();
        await seed();
        fresh();
        let reads = 0;
        adapter.readBinary = async (p: string) => {
          if (/\.md$/.test(p) && ++reads === k) manager.cancelDrain();
          return realRead(p);
        };
        // A cancel reaches the scan only inside a Sync's commit part.
        drainResult = okResult();
        await manager.syncAll();
        adapter.readBinary = realRead;
        await manager.commitOnly();
        expect(queueEntries(), `k=${k}`).toEqual(wantQueue);
        expect(await baselineView(), `k=${k}`).toEqual(wantBaselines);
      }
    });

    it("while the hold stands, a Sync is refused and a Commit does nothing; after release they run", async () => {
      manager.holdForReset();
      expect(await manager.syncAll()).toBe("busy");
      await manager.commitOnly();
      expect(detectorCalls).toBe(0);
      manager.releaseResetHold();
      expect(await manager.syncAll()).toBe("done");
      expect(detectorCalls).toBe(1);
    });

    it("a Reset that gives up (a drain that will not stop) releases the hold: the next Sync runs", async () => {
      let release!: () => void;
      drainGate = new Promise<void>((r) => (release = r));
      const sync = manager.syncAll();
      await new Promise((r) => setTimeout(r, 20));
      expect(await resetRuntimeState(resetDeps(), { drainWaitMs: 30, pollMs: 5 })).toBe("drain-stuck");
      release();
      await sync;
      drainGate = null;
      expect(await manager.syncAll()).toBe("done");
    });

    it("Cancel in a Sync's commit part stops the scan, starts no drain, and ends as cancelled", async () => {
      // Three CHANGED files (they have baselines), so the scan reads and
      // hashes each in its check stage. (New files are read by the batch
      // write, which checks the cancel between batches of 100.)
      for (const n of ["a", "b", "c"]) {
        fs.writeFileSync(path.join(dir, `${n}.md`), `${n}-changed\n`);
        await baselinesRef.setMany([{ path: `${n}.md`, baselineSha: await calculateGitBlobSHA(enc(`${n}\n`)), mtime: 1, size: 2 }]);
      }
      deps.detector = realScanner();
      manager = new Sync2Manager(deps);
      const adapter = vault.adapter as unknown as Record<string, unknown>;
      const realRead = (adapter.readBinary as (p: string) => Promise<ArrayBuffer>).bind(adapter);
      let reads = 0;
      adapter.readBinary = async (p: string) => {
        if (/^[abc]\.md$/.test(p)) {
          reads++;
          if (reads === 1) manager.cancelDrain();
        }
        return realRead(p);
      };
      Object.defineProperty(vault, "adapter", { get: () => adapter, configurable: true });
      await manager.syncAll();
      expect(reads).toBe(1); // the scan stopped at the next file
      expect(drainCalls).toBe(0);
      expect(completed.at(-1)?.cancelled).toBe(true);
    });
  });

  // H6 (2026-11-20, chapter 6 inventory): a commit that throws INSIDE a
  // batch write — a full disk, an I/O error, or the cancel signal (it
  // fires only while a drain runs) stopping the worker that hashes a NEW
  // file of 100 KB or more, read and hashed only there — left the
  // batch's `.attempted-commit` claim up. Only the start-up recovery
  // removed it, so until Obsidian restarted every drain waited 30 s on
  // that dir and took NOTHING, a healthy later batch included. The
  // commit now repairs its own leftover before it lets go of the commit
  // section — the same repair the start-up runs.
  describe("🔑 a commit that fails inside a batch write leaves the queue claimable (H6)", () => {
    const claimer = () => {
      let vclock = 0;
      const c = new BatchClaimer({
        vault: vault as never,
        selfPluginId: PLUGIN_ID,
        syncStore: deps.syncStore,
        logger: { info: () => {}, warn: () => {} },
        pollMs: 300,
        warnAfterMs: 5000,
        giveUpAfterMs: 30_000,
        sleep: async (ms) => {
          vclock += ms;
        },
        now: () => vclock,
      });
      return { c, waited: () => vclock };
    };
    const queueDirs = () => {
      const q = path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "push-queue");
      return fs.existsSync(q) ? fs.readdirSync(q) : [];
    };
    const markersLeft = () => {
      const q = path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "push-queue");
      return queueDirs().filter((d) => fs.existsSync(path.join(q, d, ATTEMPTED_COMMIT_MARKER)));
    };

    it("the hash of a NEW file refused mid-write (as the cancel signal does): no claim is left, and the next drain claims the healthy batch at once", async () => {
      // A writer whose worker refuses the hash once, as a Cancel does.
      let cancelOnce = true;
      const worker = new WorkerClient();
      const realHash = worker.hashGitBlob.bind(worker);
      worker.hashGitBlob = async (b: ArrayBuffer) => {
        if (cancelOnce) {
          cancelOnce = false;
          throw new CancelledError();
        }
        return realHash(b);
      };
      deps.batchWriter = new BatchWriter({
        workerClient: worker,
        vault: vault as never,
        selfPluginId: PLUGIN_ID,
        syncStore: deps.syncStore,
        autoCanonicalize: () => false,
        logger: { info: () => {}, warn: () => {} },
      });
      deps.recoverStaleCommitClaims = () =>
        new BatchClaimer({
          vault: vault as never,
          selfPluginId: PLUGIN_ID,
          syncStore: deps.syncStore,
          logger: { info: () => {}, warn: () => {} },
        }).recoverStaleCommitClaims();
      manager = new Sync2Manager(deps);

      fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(120 * 1024, 7));
      findChangesResult = [{ kind: "added", path: "big.bin", size: 120 * 1024, mtime: 1 }];
      await manager.commitOnly().catch(() => {});
      expect(markersLeft()).toEqual([]);

      // A later, healthy commit.
      fs.writeFileSync(path.join(dir, "b.md"), "b\n");
      findChangesResult = [{ kind: "added", path: "b.md", size: 2, mtime: 1 }];
      await manager.commitOnly();

      const { c, waited } = claimer();
      const first = await c.getBatch();
      expect(first).not.toBeNull();
      expect(waited()).toBe(0); // no 30-second wait on a dead claim
    });
  });

  // ── ONE guard for Sync and a standalone drain (owner, 2026-10-09) ──
  // Field report: two Sync clicks 107 ms apart both ran. The old guard
  // (in main.ts) only checked "is a DRAIN running?", and a Sync spends its
  // first ~0.4 s in the commit pass — the second click walked in, rang the
  // commit bell and started a drain beside the first Sync's commit pass.
  // Owner's rule: protect the SYNC, not the drain. A Sync (commit+drain)
  // and a standalone drain exclude each other; a standalone COMMIT is not
  // part of it (it only rings the bell of the commit inside).
  describe("one guard: a Sync and a standalone drain exclude each other", () => {
    const gateCommit = () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      deps.detector.findChanges = async () => {
        detectorCalls += 1;
        await gate;
        return findChangesResult;
      };
      return () => release();
    };
    const until = async (cond: () => boolean) => {
      while (!cond()) await new Promise((r) => setTimeout(r, 1));
    };

    it("🔑 a second Sync during the FIRST Sync's commit pass → busy: no 2nd commit pass, no drain of its own", async () => {
      const release = gateCommit();
      const p1 = manager.syncAll();
      await until(() => detectorCalls === 1);
      expect(await manager.syncAll()).toBe("busy");
      expect(detectorCalls).toBe(1);
      expect(drainCalls).toBe(0);
      release();
      expect(await p1).toBe("done");
      expect(detectorCalls).toBe(1); // no bell re-run either
      expect(drainCalls).toBe(1);
    });

    it("🔑 a standalone drain during a Sync → busy (not started)", async () => {
      const release = gateCommit();
      const p1 = manager.syncAll();
      await until(() => detectorCalls === 1);
      expect(await manager.resumeQueue()).toBe("busy");
      release();
      await p1;
      expect(drainCalls).toBe(1);
    });

    it("🔑 a Sync during a standalone drain → busy (not started)", async () => {
      let release!: () => void;
      drainGate = new Promise<void>((r) => (release = r));
      const p1 = manager.resumeQueue();
      await until(() => drainCalls === 1);
      expect(await manager.syncAll()).toBe("busy");
      expect(detectorCalls).toBe(0);
      release();
      expect(await p1).toBe("done");
      expect(drainCalls).toBe(1);
    });

    it("isSyncBusy() covers the whole Sync, its commit pass included", async () => {
      const release = gateCommit();
      expect(manager.isSyncBusy()).toBe(false);
      const p1 = manager.syncAll();
      await until(() => detectorCalls === 1);
      expect(manager.isSyncBusy()).toBe(true);
      expect(manager.isDrainRunning()).toBe(false); // the old guard's blind spot
      release();
      await p1;
      expect(manager.isSyncBusy()).toBe(false);
    });

    // Owner, 2026-10-09: Cancel SYNC while the Sync is in its commit part —
    // the commit finishes, the drain does NOT start, the Sync ends cancelled.
    it("🔑 Cancel during the Sync's commit part: the commit finishes, NO drain, the Sync ends cancelled", async () => {
      const release = gateCommit();
      const p1 = manager.syncAll();
      await until(() => detectorCalls === 1);
      manager.cancelDrain();
      release();
      await p1;
      expect(drainCalls).toBe(0);
      expect(completed.at(-1)).toMatchObject({ ok: false, cancelled: true });
      // ...and the NEXT Sync is not cancelled by the old request.
      deps.detector.findChanges = async () => findChangesResult;
      await manager.syncAll();
      expect(drainCalls).toBe(1);
      expect(completed.at(-1)).toMatchObject({ ok: true, cancelled: false });
    });

    it("a standalone COMMIT during a Sync is not refused — it rings the bell of the commit inside", async () => {
      const release = gateCommit();
      const p1 = manager.syncAll();
      await until(() => detectorCalls === 1);
      const c = manager.commitOnly();
      release();
      await Promise.all([p1, c]);
      expect(detectorCalls).toBe(2); // the bell re-ran the commit pass
    });
  });

  // Found 2026-11-20 (probed): the shared cancel signal was raised by a
  // Cancel and lowered only when the NEXT drain started. In between every
  // request through the GitHub client was refused at once as "Sync
  // cancelled" — the History list of versions, the repository check of a
  // Commit. Owner: the drain stopped, the task is done, the signal comes
  // down at its end, whatever the end.
  describe("🔑 the cancel signal comes down when a drain ends", () => {
    let sig: CancelSignal;
    const withSignal = (fn: () => Promise<DrainResult>): void => {
      sig = new CancelSignal();
      (deps as never as { cancelSignal: CancelSignal }).cancelSignal = sig;
      (deps as never as { drainFn: () => Promise<DrainResult> }).drainFn = async () => {
        drainCalls += 1;
        return fn();
      };
      manager = new Sync2Manager(deps);
    };
    const startAndCancel = async (): Promise<Promise<unknown>> => {
      const run = manager.resumeQueue().catch((e) => e);
      while (drainCalls === 0) await new Promise((r) => setTimeout(r, 1));
      manager.cancelDrain();
      expect(sig.isCancelled).toBe(true);
      return run;
    };

    it("a cancelled drain", async () => {
      withSignal(async () => {
        while (!sig.isCancelled) await new Promise((r) => setTimeout(r, 1));
        return okResult({ status: "cancelled" });
      });
      await (await startAndCancel());
      expect(sig.isCancelled).toBe(false);
    });

    it("a drain that throws after the cancel", async () => {
      withSignal(async () => {
        while (!sig.isCancelled) await new Promise((r) => setTimeout(r, 1));
        throw new Error("disk full");
      });
      expect(await (await startAndCancel())).toBeInstanceOf(Error);
      expect(sig.isCancelled).toBe(false);
    });

    it("a drain that finished ok although a cancel arrived", async () => {
      withSignal(async () => {
        while (!sig.isCancelled) await new Promise((r) => setTimeout(r, 1));
        return okResult();
      });
      await (await startAndCancel());
      expect(sig.isCancelled).toBe(false);
    });
  });

  // ── H3: drain re-entrancy collapse ─────────────────────────────────

  it("H3: a second entry point arriving MID-DRAIN collapses into the running drain", async () => {
    let release!: () => void;
    drainGate = new Promise<void>((r) => (release = r));
    const p1 = manager.syncAll();
    // Wait until p1's drain is genuinely in flight, THEN try again.
    while (drainCalls === 0) await new Promise((r) => setTimeout(r, 1));
    expect(manager.isDrainRunning()).toBe(true);
    const p2 = manager.resumeQueue(); // collapses — returns without a 2nd engine call
    await p2;
    expect(drainCalls).toBe(1);
    release();
    await p1;
    expect(drainCalls).toBe(1); // still one
    expect(manager.isDrainRunning()).toBe(false);
  });

  // ── invariants run before EVERY operation (owner, 2026-09-20) ──────
  //
  // "цей .gitignore повинен завжди повертатись до свого констатного
  // виду, наприклад перед кожним commit та drain". Until now enforce()
  // ran only on the commit path, so with `syncStartsWithCommit=false`
  // the interval tick, the startup pulse and the watchdog all pushed
  // without checking the invariants at all — and a foreign copy of
  // <self>/.gitignore pulled from another device stayed in force until
  // someone happened to commit. (What enforce() then DOES to that file
  // is pinned by the gitignore-invariants suite; this pins that it is
  // called at all.)

  it("a DRAIN-ONLY entry point enforces the invariants first", async () => {
    let enforced = 0;
    deps.invariants = {
      enforce: async () => {
        enforced += 1;
      },
    };
    await manager.resumeQueue();
    expect(drainCalls).toBe(1);
    expect(enforced).toBe(1);
  });

  // Owner, 2026-10-12: the commit pass does not re-derive "is this conflict
  // still in force?" — it asks the ConflictAnalyzer for a FRESH model
  // (refresh(), awaited) BEFORE detecting changes, and the
  // detector reads that model.
  it("🔑 a COMMIT pass refreshes the conflict analyzer BEFORE detecting changes", async () => {
    const order: string[] = [];
    (deps as unknown as { conflictAnalyzer: unknown }).conflictAnalyzer = {
      refresh: async () => {
        order.push("refresh");
      },
    };
    deps.detector.findChanges = async () => {
      order.push("detect");
      return [];
    };
    await manager.commitOnly();
    expect(order).toEqual(["refresh", "detect"]);
  });

  it("a COMMIT pass enforces the invariants BEFORE detecting changes — so a file enforce() fixes rides in THAT commit", async () => {
    // Probed 2026-09-23 while answering "does the syncConfigDir toggle
    // need its own enforce() call?": removing this call outright, or
    // moving it after change detection, left the entire suite green.
    // Both the call AND its position were unpinned.
    //
    // The position is the whole answer to that question. Because
    // enforce() runs FIRST, a user who flips a setting and then hits
    // [commit] gets the .gitignore rewrite in that very commit — no
    // separate toggle-time call needed, and no lone commit afterwards.
    // Move it one line down and the rewrite misses the scan, surfacing
    // a commit later: exactly the detached commit the owner objected
    // to. So this asserts ORDER, not just that it was called.
    const order: string[] = [];
    deps.invariants = {
      enforce: async () => {
        order.push("enforce");
      },
    };
    deps.detector.findChanges = async () => {
      order.push("detect");
      return [modified("a.md")];
    };
    await manager.commitOnly();
    expect(order).toEqual(["enforce", "detect"]);
  });

  // §II.19 — the previous drain's progress log reaches the baselines
  // BEFORE the commit pass looks at the vault; otherwise the files that
  // drain already settled read as local additions (field: 345, then 7).
  it("§II.19: a COMMIT pass replays the progress log into the baselines BEFORE detecting changes", async () => {
    const SELF = `${CONFIG_DIR}/plugins/${PLUGIN_ID}`;
    await appendProgress(vault.adapter as never, SELF, [{ path: "a.md", sha: "sa", size: 5 }]);
    let seen: unknown = "not called";
    deps.detector.findChanges = async () => {
      seen = await baselinesRef.get("a.md");
      return [];
    };
    await manager.commitOnly();
    expect(seen).toEqual({ baselineSha: "sa", mtime: 0, size: 5 });
    expect(await vault.adapter.exists(progressFilePath(SELF))).toBe(false);
  });

  it("§II.19: a commit pass does NOT replay while a drain runs (that drain is appending to the log)", async () => {
    const SELF = `${CONFIG_DIR}/plugins/${PLUGIN_ID}`;
    await appendProgress(vault.adapter as never, SELF, [{ path: "a.md", sha: "sa", size: 5 }]);
    deps.detector.findChanges = async () => [];
    (manager as unknown as { running: boolean }).running = true;
    await manager.commitOnly();
    (manager as unknown as { running: boolean }).running = false;
    expect(await vault.adapter.exists(progressFilePath(SELF))).toBe(true);
    expect(await baselinesRef.get("a.md")).toBeUndefined();
  });

  it("§II.19: a drain starting while a commit-pass replay is in flight WAITS for it (no append racing the delete)", async () => {
    const SELF = `${CONFIG_DIR}/plugins/${PLUGIN_ID}`;
    await appendProgress(vault.adapter as never, SELF, [{ path: "a.md", sha: "sa", size: 5 }]);
    deps.detector.findChanges = async () => [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const origSetMany = baselinesRef.setMany.bind(baselinesRef);
    baselinesRef.setMany = async (e) => {
      await gate; // the replay is stuck mid-apply
      return origSetMany(e);
    };
    let replayDoneWhenDrainStarted: boolean | null = null;
    deps.drainFn = async () => {
      replayDoneWhenDrainStarted = !(await vault.adapter.exists(progressFilePath(SELF)));
      return okResult();
    };
    const commit = manager.commitOnly();
    await new Promise((r) => setTimeout(r, 20)); // the replay is now waiting on the gate
    const drain = manager.resumeQueue();
    await new Promise((r) => setTimeout(r, 20));
    release();
    await commit;
    await drain;
    expect(replayDoneWhenDrainStarted).toBe(true);
  });

  // Owner, 2026-11-15: a sync that ends without a network leaves the
  // `.sync_network_error` mark (red sync icon + Settings line). The
  // manager writes it, for a network-error status AND for a NetworkError
  // that left the drain as an exception.
  it("🔑 a drain that ends with network-error writes the mark (kind network); the pop-up error is a NetworkError", async () => {
    deps.drainFn = async () => okResult({ status: "network-error", networkErrorMessage: "Load failed" });
    const err = await manager.resumeQueue().catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
    const mark = await readNetworkErrorMark(vault as never, PLUGIN_ID);
    expect(mark?.kind).toBe("network");
    expect(mark?.message).toBe("Load failed");
  });

  it("🔑 five refusals → mark kind busy; the error is a PushesRacingError", async () => {
    deps.drainFn = async () => okResult({ status: "too-many-concurrent-pushes" });
    const err = await manager.resumeQueue().catch((e) => e);
    expect(err).toBeInstanceOf(PushesRacingError);
    expect((await readNetworkErrorMark(vault as never, PLUGIN_ID))?.kind).toBe("busy");
  });

  it("🔑 GitHub's request limit → mark kind rate-limit with the retry time; the error is a RateLimitError, NOT token-expired", async () => {
    let tokenLatched = false;
    deps.onTokenExpired = () => {
      tokenLatched = true;
    };
    deps.drainFn = async () => okResult({ status: "rate-limited", rateLimitRetryAt: 1_800_000_000_000 });
    const err = await manager.resumeQueue().catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAt).toBe(1_800_000_000_000);
    const mark = await readNetworkErrorMark(vault as never, PLUGIN_ID);
    expect(mark?.kind).toBe("rate-limit");
    expect(mark?.retryAt).toBe(1_800_000_000_000);
    expect(tokenLatched).toBe(false);
  });

  it("a NetworkError thrown out of the drain writes the mark too", async () => {
    deps.drainFn = async () => {
      throw new NetworkError("Failed to fetch");
    };
    await manager.resumeQueue().catch(() => {});
    expect((await readNetworkErrorMark(vault as never, PLUGIN_ID))?.message).toBe("Failed to fetch");
  });

  it("any other end writes no mark", async () => {
    deps.drainFn = async () => okResult();
    await manager.resumeQueue();
    expect(await readNetworkErrorMark(vault as never, PLUGIN_ID)).toBeNull();
  });

  it("§II.16 🔑: a new drain starts with a CLEARED progress snapshot — no stale counters from the last run", async () => {
    // Field bug 2026-09-26: a sync with nothing to do painted
    // "Pushing 1 of 1" — counters from a drain that had finished
    // minutes earlier. The status object outlives a drain, so anything
    // left in it is read as current by whatever paints next.
    const seen: Array<unknown> = [];
    manager.setDrainStatusListener((s) => seen.push(s.progress));
    deps.drainFn = async (d) => {
      d.onProgress?.({
        pullDone: 0,
        pullTotal: 0,
        pushDone: 1,
        pushTotal: 1,
        conflicts: 0,
        path: "a.md",
      });
      return okResult();
    };
    await manager.syncAll();
    expect(manager.getDrainStatus().progress).not.toBeNull(); // it reported

    // A second run that reports NOTHING must not inherit the first's numbers.
    deps.drainFn = async () => okResult();
    seen.length = 0;
    await manager.syncAll();
    expect(seen[0]).toBeNull(); // the "running" emit cleared it
    expect(manager.getDrainStatus().progress).toBeNull();
  });

  it("🔑 the commit acknowledges FIRST, then plan → one counter over stages 2 and 3 → settles", async () => {
    // COMMIT-PASS-PERF §3.1 (owner, 2026-10-05). The acknowledgement
    // comes before anything is knowable; the plan (M = candidates +
    // deletions) before any read; then ONE counter: every stage-2 check,
    // then stage 3's deletions as their batches land; the settled number
    // last.
    const order: string[] = [];
    deps.onCommitStarted = (full) => order.push(`started:${full}`);
    deps.onCommitPlan = (_p, total) => order.push(`plan:${total}`);
    deps.onCommitChecked = (d, t) => order.push(`checked:${d}/${t}`);
    deps.onLocalCommitted = (n) => order.push(`committed:${n}`);
    const changes: FileChange[] = [
      modified("a.md"),
      modified("b.md"),
      { kind: "deleted", path: "gone.md", previousRemoteSha: "x" },
    ];
    put("a.md", "a");
    put("b.md", "b");
    deps.detector.findChanges = async (hooks) => {
      hooks?.onPlan?.({ checks: 2, checkBytes: 2, unhashedAdds: 0, deletions: 1 });
      hooks?.onChecked?.(1, 2);
      hooks?.onChecked?.(2, 2);
      return changes;
    };

    await manager.commitOnly();

    expect(order).toEqual([
      "started:true",
      "plan:3",
      "checked:1/3",
      "checked:2/3",
      "checked:3/3", // stage 3: the deletion's batch landed
      "committed:3",
    ]);
  });

  it("a single-file commit says it is not a full scan, and carries no plan", async () => {
    const order: string[] = [];
    deps.onCommitStarted = (full) => order.push(`started:${full}`);
    deps.onCommitPlan = () => order.push("plan");
    put("one.md", "x");
    await manager.commitFile("one.md");
    expect(order[0]).toBe("started:false");
    expect(order).not.toContain("plan");
  });

  it("🔑 a commit that produces NO result still closes its notice section", async () => {
    // Field report 2026-10-03: "Committing…" hung on screen after
    // "Sync done" and stayed until the next sync.
    //
    // ⚠️ The cause is structural, not cosmetic: the section is opened
    // by a call that ALWAYS happens (`onCommitStarted`, first line of
    // the pass) and was closed by calls that only SOMETIMES do. Two
    // reachable paths produce neither:
    //   • the R3a bell — a trigger landing mid-pass returns 0 at once;
    //   • no local changes WITH a non-empty queue — `onNoLocalChanges`
    //     is deliberately silent there.
    // So the closing half is now a `finally`, like every other
    // "this must always happen" in this file.
    const events: string[] = [];
    deps.onCommitStarted = () => events.push("started");
    deps.onCommitFinished = () => events.push("finished");
    deps.onLocalCommitted = () => events.push("committed");
    deps.onNoLocalChanges = () => events.push("nothing");

    // Path 1: the R3a bell. A commit is already running, so this one
    // rings and returns without touching anything.
    findChangesResult = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = (async () => {
      findChangesResult = [modified("a.md")];
      const p1 = manager.commitOnly();
      await gate;
      return p1;
    })();
    await manager.commitOnly(); // may or may not collapse; either way:
    release();
    await slow;

    // Whatever the interleaving, every `started` has its `finished`.
    expect(
      events.filter((e) => e === "started").length,
      "every opened section must be closed",
    ).toBe(events.filter((e) => e === "finished").length);
  });

  it("🔑 …including the no-changes-with-a-queued-batch path", async () => {
    // The second path that may say nothing, isolated: the scan finds
    // nothing but the queue is NOT empty. The manager now REPORTS that
    // (owner 2026-10-05) and the notice layer decides — silent inside a
    // sync, "Nothing to commit" for a standalone commit — so the
    // `finally` must still close the section either way.
    const events: string[] = [];
    deps.onCommitStarted = () => events.push("started");
    deps.onCommitFinished = () => events.push("finished");
    deps.onNoLocalChanges = (queued) => events.push(`nothing queued=${queued}`);

    // Leave a batch in the queue, then commit with nothing to find.
    findChangesResult = [modified("queued.md")];
    await manager.commitOnly();
    expect((await manager.queueDepth()) > 0).toBe(true);

    events.length = 0;
    findChangesResult = [];
    await manager.commitOnly();

    expect(events).toContain("started");
    expect(events).toContain("finished");
    expect(events, "reported WITH the queue state, for the notice layer to decide").toContain(
      "nothing queued=true",
    );
  });

  it("🔴 a repo switch must not sync with baselines from the PREVIOUS repo", async () => {
    // The guard the surviving comment in hot-metadata.ts already
    // promises: "(owner, repo, branch) the metadata was built against.
    // The manager compares this to current settings at the start of
    // every syncAll; a mismatch means the user pointed the plugin at a
    // different remote and the local baseline is no longer
    // authoritative."
    //
    // ⚠️ The FIELD IS WRITTEN AND READ BY NOBODY — `reconcileRemoteIdentity`
    // was deleted at THE SWITCH and its storage survived. What the
    // comment describes does not exist.
    //
    // Why it matters is pinned separately in
    // `repo-substitution-data-loss.test.ts`: with foreign baselines, an
    // empty repo reads as "everything was deleted remotely", and rule
    // 4.3 turns that into a clean pull — i.e. the vault is emptied. The
    // owner only escaped because §II.7.1 skipped discovery entirely.
    await hotMetaRef.update({
      remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
      lastSyncCommitSha: "commit-from-repo-A",
    });
    await baselinesRef.setMany([
      { path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 },
      { path: "b.md", baselineSha: "sha-b", mtime: 0, size: 1 },
    ]);
    // The user retyped owner/repo in Settings — a different remote.
    (deps as never as { remoteIdentity: () => unknown }).remoteIdentity =
      () => ({ owner: "me", repo: "repo-B", branch: "main" });

    await manager.syncAll();

    // The local baseline is no longer authoritative, so it must be gone
    // BEFORE anything compares the vault against the new remote.
    expect(
      await baselinesRef.allPaths(),
      "baselines built against repo-A may not describe repo-B",
    ).toEqual([]);
    expect(
      hotMetaRef.getLastSyncCommitSha(),
      "an anchor from repo-A is meaningless in repo-B",
    ).toBeNull();
    expect(hotMetaRef.getRemoteIdentity()).toEqual({
      owner: "me",
      repo: "repo-B",
      branch: "main",
    });
  });

  // Owner, 2026-11-17 (variant "в"): the device records or changes which
  // repository it syncs with ONLY after GitHub confirmed the repository
  // exists. Until then nothing is recorded and nothing is wiped.
  describe("the repository must be confirmed before it is recorded or switched to", () => {
    type Deps = { remoteIdentity: () => unknown; repoExists?: (o: { retry: boolean }) => Promise<boolean> };
    let asked: boolean[];
    const answer = (r: boolean | Error) => {
      asked = [];
      (deps as never as Deps).repoExists = async (o) => {
        asked.push(o.retry);
        if (r instanceof Error) throw r;
        return r;
      };
    };
    const onRepoA = async () => {
      await hotMetaRef.update({
        remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
        lastSyncCommitSha: "commit-from-repo-A",
      });
      await baselinesRef.setMany([{ path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 }]);
    };
    const switchTo = (repo: string, branch = "main") => {
      (deps as never as Deps).remoteIdentity = () => ({ owner: "me", repo, branch });
    };
    const untouched = async () => {
      expect(await baselinesRef.allPaths()).toEqual(["a.md"]);
      expect(hotMetaRef.getRemoteIdentity()).toEqual({ owner: "me", repo: "repo-A", branch: "main" });
      expect(hotMetaRef.getLastSyncCommitSha()).toBe("commit-from-repo-A");
    };

    it("🔑 nothing changed → GitHub is NOT asked (a Commit stays offline)", async () => {
      await onRepoA();
      switchTo("repo-A");
      answer(true);
      await manager.commitOnly();
      expect(asked).toEqual([]);
    });

    it("🔑 Commit, repository changed, no network → waits: nothing recorded, nothing wiped; asked ONCE", async () => {
      await onRepoA();
      switchTo("repo-B");
      answer(new NetworkError("Failed to fetch"));
      let scanned = false;
      deps.detector.findChanges = async () => {
        scanned = true;
        return [];
      };
      const err = await manager.commitOnly().catch((e) => e);
      expect(err).toBeInstanceOf(IdentityUnverifiedError);
      expect((err as IdentityUnverifiedError).what).toBe("repository changed");
      expect(asked).toEqual([false]);
      expect(scanned).toBe(false);
      await untouched();
    });

    it("Commit, only the branch changed, no network → 'branch changed'", async () => {
      await onRepoA();
      switchTo("repo-A", "notes");
      answer(new NetworkError("Failed to fetch"));
      const err = await manager.commitOnly().catch((e) => e);
      expect((err as IdentityUnverifiedError).what).toBe("branch changed");
      await untouched();
    });

    it("🔑 first sync of a fresh install, no network → 'initial commit', nothing recorded", async () => {
      switchTo("repo-B");
      answer(new NetworkError("Failed to fetch"));
      const err = await manager.commitOnly().catch((e) => e);
      expect((err as IdentityUnverifiedError).what).toBe("initial commit");
      expect(hotMetaRef.getRemoteIdentity()).toBeNull();
    });

    it("🔑 Sync, no such repository → UnknownRepoError, nothing wiped, the red-icon mark names the repo", async () => {
      await onRepoA();
      switchTo("repo-B");
      answer(false);
      const err = await manager.syncAll().catch((e) => e);
      expect(err).toBeInstanceOf(UnknownRepoError);
      expect(asked).toEqual([true]); // a Sync retries as usual
      await untouched();
      const mark = await readNetworkErrorMark(vault as never, PLUGIN_ID);
      expect(mark?.kind).toBe("unknown-repo");
      expect(mark?.message).toBe("me/repo-B");
    });

    it("Sync, no network → the ordinary network failure (NetworkError + mark), nothing wiped", async () => {
      await onRepoA();
      switchTo("repo-B");
      answer(new NetworkError("Failed to fetch"));
      const err = await manager.syncAll().catch((e) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect((await readNetworkErrorMark(vault as never, PLUGIN_ID))?.kind).toBe("network");
      await untouched();
    });

    it("🔑 confirmed (200) → switched: old state wiped, the new repository recorded", async () => {
      await onRepoA();
      switchTo("repo-B");
      answer(true);
      await manager.syncAll();
      expect(await baselinesRef.allPaths()).toEqual([]);
      expect(hotMetaRef.getRemoteIdentity()).toEqual({ owner: "me", repo: "repo-B", branch: "main" });
    });

    it("the same gate guards a drain-only run", async () => {
      await onRepoA();
      switchTo("repo-B");
      answer(false);
      const err = await manager.resumeQueue().catch((e) => e);
      expect(err).toBeInstanceOf(UnknownRepoError);
      await untouched();
    });
  });

  // Repository switched while another Sync, drain or Commit runs (found
  // writing SYNC2 chapter 6, 2026-11-20, probed). The identity check saw
  // the new repository, GitHub confirmed it, and the wipe ran UNDER the
  // other run — which then wrote repo A's anchor and baselines next to
  // identity B. Owner, 2026-11-20: a PERSON's Commit or Sync after the
  // change stops whatever runs, unconditionally, waits for it, and only
  // then switches (stopForRepoSwitch, called by the click handlers). An
  // automatic run — or anything slipping into a gap — never switches
  // beside another run: it is refused as "waiting for GitHub", nothing
  // changed. One switch at a time.
  describe("🔑 a repository switch never runs beside another Sync, drain or Commit", () => {
    type Deps = {
      remoteIdentity: () => unknown;
      repoExists?: (o: { retry: boolean }) => Promise<boolean>;
      cancelSignal?: CancelSignal;
      drainFn?: unknown;
    };
    let sig: CancelSignal;
    let exists: boolean;
    let releaseOld: () => void;
    let oldDrainCancelled: boolean;
    let honourCancel: boolean;
    let noOldDrain: boolean;
    const setup = async (): Promise<void> => {
      await hotMetaRef.update({
        remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
        lastSyncCommitSha: "commit-from-repo-A",
      });
      await baselinesRef.setMany([{ path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 }]);
      const d = deps as never as Deps;
      d.remoteIdentity = () => ({ owner: "me", repo: "repo-A", branch: "main" });
      sig = new CancelSignal();
      d.cancelSignal = sig;
      exists = true;
      // Like the real client: a request asked while the signal stands is
      // refused at once (WorkerClient.httpRequest → throwIfCancelled).
      d.repoExists = async () => {
        sig.throwIfCancelled();
        return exists;
      };
      oldDrainCancelled = false;
      honourCancel = true;
      noOldDrain = false;
      const gate = new Promise<void>((r) => (releaseOld = r));
      // The FIRST drain is the old, long one; it ends on Cancel (persisting
      // nothing, as the real one does) or, released, records what a real
      // batch end records for repo A. Later drains end at once.
      d.drainFn = async () => {
        drainCalls += 1;
        if (noOldDrain || drainCalls > 1) return okResult();
        await Promise.race([gate, new Promise<void>((r) => honourCancel && sig.onCancel(r))]);
        if (honourCancel && sig.isCancelled) {
          oldDrainCancelled = true;
          return okResult({ status: "cancelled" });
        }
        await hotMetaRef.update({ lastSyncCommitSha: "A-anchor-after-batch" });
        await baselinesRef.setMany([{ path: "pulled-from-A.md", baselineSha: "sha-A2", mtime: 0, size: 1 }]);
        return okResult();
      };
      manager = new Sync2Manager(deps);
    };
    const switchToB = (): void => {
      (deps as never as Deps).remoteIdentity = () => ({ owner: "me", repo: "repo-B", branch: "main" });
    };
    // Returns the run wrapped: an async function returning a bare promise
    // would wait for it — i.e. for the very drain the test is holding.
    const startOldDrain = async (): Promise<{ done: Promise<unknown> }> => {
      const done = manager.resumeQueue();
      let failed: unknown = null;
      done.then((v) => (failed = `resolved ${v}`), (e) => (failed = e ?? "rejected"));
      while (drainCalls === 0) {
        if (failed !== null) throw new Error(`the old drain did not start: ${failed}`);
        await new Promise((r) => setTimeout(r, 1));
      }
      return { done };
    };
    const cleanForB = async (): Promise<void> => {
      expect(hotMetaRef.getRemoteIdentity()).toEqual({ owner: "me", repo: "repo-B", branch: "main" });
      expect(hotMetaRef.getLastSyncCommitSha()).toBeNull();
      expect(await baselinesRef.allPaths()).toEqual([]);
    };
    const stillA = async (): Promise<void> => {
      expect(hotMetaRef.getRemoteIdentity()).toEqual({ owner: "me", repo: "repo-A", branch: "main" });
      expect(hotMetaRef.getLastSyncCommitSha()).toBe("commit-from-repo-A");
      expect(await baselinesRef.allPaths()).toEqual(["a.md"]);
    };

    it("Commit during a long drain: the drain is stopped first, then the switch, then the commit runs", async () => {
      await setup();
      const old = (await startOldDrain()).done;
      switchToB();
      expect(await manager.stopForRepoSwitch()).toBe(true);
      await old;
      expect(oldDrainCancelled).toBe(true);
      findChangesResult = [modified("x.md")];
      put("x.md", "x");
      await manager.commitOnly();
      await cleanForB();
      expect(writtenBatches.length, "the commit really ran — not silently cancelled").toBe(1);
    });

    it("Sync during a long drain: the old one ends cancelled, ONE new Sync runs", async () => {
      await setup();
      const old = (await startOldDrain()).done;
      switchToB();
      await manager.stopForRepoSwitch();
      await old;
      expect(await manager.syncAll()).toBe("done");
      await cleanForB();
      expect(oldDrainCancelled).toBe(true);
      expect(drainCalls).toBe(2);
    });

    it("Sync during a long standalone Commit: the commit stops, the Sync's commit and drain both run", async () => {
      await setup();
      noOldDrain = true; // the first drain here is the Sync's own
      let releaseScan!: () => void;
      const scanGate = new Promise<void>((r) => (releaseScan = r));
      const realFind = deps.detector.findChanges;
      let scans = 0;
      deps.detector.findChanges = async (hooks) => {
        scans += 1;
        if (scans === 1) {
          while (!hooks?.cancelled?.()) {
            await Promise.race([scanGate, new Promise((r) => setTimeout(r, 5))]);
          }
          throw new CancelledError();
        }
        return realFind.call(deps.detector, hooks);
      };
      const commit = manager.commitOnly();
      while (scans === 0) await new Promise((r) => setTimeout(r, 1));
      switchToB();
      expect(await manager.stopForRepoSwitch()).toBe(true);
      await commit;
      expect(await manager.syncAll()).toBe("done");
      await cleanForB();
      expect(scans).toBe(2);
      expect(drainCalls).toBe(1);
      releaseScan();
    });

    it("an AUTOMATIC drain beside a running Commit is refused: nothing cancelled, nothing switched", async () => {
      await setup();
      releaseOld(); // if it did start, it must not hang the test
      let releaseScan!: () => void;
      const scanGate = new Promise<void>((r) => (releaseScan = r));
      let cancelledSeen = false;
      deps.detector.findChanges = async (hooks) => {
        await scanGate;
        cancelledSeen = !!hooks?.cancelled?.();
        return [];
      };
      const commit = manager.commitOnly();
      await new Promise((r) => setTimeout(r, 5));
      switchToB();
      // Its own type: the click handlers stay quiet about it; a Commit still
      // words it as "Commit waits for GitHub" (it IS an IdentityUnverifiedError).
      await expect(manager.resumeQueue()).rejects.toBeInstanceOf(SwitchDeferredError);
      releaseScan();
      await commit;
      expect(cancelledSeen).toBe(false);
      expect(drainCalls).toBe(0);
      await stillA();
    });

    it("GitHub does not know the new repository: the old drain is stopped anyway, nothing is wiped", async () => {
      await setup();
      const old = (await startOldDrain()).done;
      switchToB();
      exists = false;
      await manager.stopForRepoSwitch();
      await old;
      await expect(manager.commitOnly()).rejects.toBeInstanceOf(UnknownRepoError);
      expect(oldDrainCancelled).toBe(true);
      await stillA();
    });

    it("the old drain does not stop in time: nothing wiped, the hold is released, a later Sync runs", async () => {
      await setup();
      honourCancel = false;
      const old = (await startOldDrain()).done;
      switchToB();
      expect(await manager.stopForRepoSwitch({ waitMs: 30, pollMs: 5 })).toBe(false);
      await stillA();
      releaseOld();
      await old;
      // The person presses Sync again: everything is quiet now.
      expect(await manager.stopForRepoSwitch()).toBe(true);
      expect(await manager.syncAll()).toBe("done");
      await cleanForB();
    });

    it("a newcomer while the switch waits is refused; a Reset during it keeps its hold", async () => {
      await setup();
      honourCancel = false;
      const old = (await startOldDrain()).done;
      switchToB();
      // A wide poll: three awaited calls below must land before the
      // waiter looks again (the suite runs under load).
      const stopping = manager.stopForRepoSwitch({ waitMs: 5_000, pollMs: 1_500 });
      // The old drain is gone, and the waiter has not looked yet: without
      // the hold a newcomer would start here, and the person's click would
      // then wait for IT too.
      releaseOld();
      await old;
      expect(await manager.resumeQueue()).toBe("busy");
      const scansBefore = detectorCalls;
      expect(await manager.commitOnly()).toBeUndefined();
      expect(detectorCalls, "a commit is not started under the hold").toBe(scansBefore);
      manager.holdForReset();
      expect(await stopping).toBe(true);
      expect(await manager.syncAll(), "the Reset's hold survives the switch's release").toBe("busy");
      manager.releaseResetHold();
    });

    it("one switch at a time: a Commit arriving while a Sync is switching is refused", async () => {
      await setup();
      noOldDrain = true;
      switchToB();
      let answer!: () => void;
      const asked = new Promise<void>((r) => (answer = r));
      let askedOnce = false;
      (deps as never as Deps).repoExists = async () => {
        askedOnce = true;
        await asked; // GitHub is slow to confirm
        return true;
      };
      const sync = manager.syncAll();
      while (!askedOnce) await new Promise((r) => setTimeout(r, 1));
      const refused = await manager.commitOnly().then(() => null, (e) => e);
      expect(refused).toBeInstanceOf(SwitchDeferredError);
      expect(refused).toBeInstanceOf(IdentityUnverifiedError);
      answer();
      expect(await sync).toBe("done");
      await cleanForB();
    });

    // Owner, 2026-11-20: no "Stopping…" line, provided an avalanche of
    // Commit and Sync clicks and timer ticks during the wait is safe. Each
    // press goes the way main.ts sends it: stopForRepoSwitch, then the run.
    it("an avalanche of Commits, Syncs and drains during the switch: one wipe, clean for B, nothing escapes", async () => {
      await setup();
      const realClear = baselinesRef.clear.bind(baselinesRef);
      let wipes = 0;
      baselinesRef.clear = async () => {
        wipes += 1;
        return realClear();
      };
      const old = (await startOldDrain()).done;
      switchToB();
      // Each outcome is caught at once: a press may be refused while the
      // loop below is still pressing, before anything awaits it.
      const press = (run: () => Promise<unknown>) =>
        manager.stopForRepoSwitch({ pollMs: 5 }).then(run).then(
          () => null,
          (e: unknown) => e,
        );
      const presses: Array<Promise<unknown>> = [];
      for (let i = 0; i < 6; i++) {
        presses.push(press(() => manager.commitOnly()));
        presses.push(press(() => manager.syncAll()));
        presses.push(press(() => manager.resumeQueue()));
        await new Promise((r) => setTimeout(r, 2));
      }
      await old;
      const errors = (await Promise.all(presses)).filter((e) => e !== null);
      const escaped = errors.filter((e) => !(e instanceof SwitchDeferredError));
      expect(escaped).toEqual([]);
      expect(wipes, "exactly one switch").toBe(1);
      await cleanForB();
      expect(await manager.syncAll()).toBe("done");
    });

    // Advisor review 2026-11-21: the stop raised the COMMIT's cancel flag
    // even when only a drain ran; with the wait timed out nothing lowered
    // it, and the next Commit stopped its own scan — silently, nothing
    // committed.
    it("a timed-out stop leaves no cancel behind: the next Commit commits", async () => {
      await setup();
      honourCancel = false;
      const old = (await startOldDrain()).done;
      switchToB();
      expect(await manager.stopForRepoSwitch({ waitMs: 30, pollMs: 5 })).toBe(false);
      releaseOld();
      await old;
      findChangesResult = [modified("x.md")];
      put("x.md", "x");
      expect(await manager.stopForRepoSwitch()).toBe(true);
      await manager.commitOnly();
      expect(writtenBatches.length).toBe(1);
      await cleanForB();
    });

    // Advisor review 2026-11-21: the run that is SWITCHING is not an old
    // run. A Commit waiting for GitHub's confirmation still leaves the
    // switch pending; a tick then cancelled that very Commit — it finished
    // the switch and dropped its scan.
    it("the run that is switching is not stopped: a tick during its confirmation leaves the Commit alone", async () => {
      await setup();
      noOldDrain = true;
      switchToB();
      let answer!: () => void;
      const asked = new Promise<void>((r) => (answer = r));
      let askedOnce = false;
      (deps as never as Deps).repoExists = async () => {
        askedOnce = true;
        await asked;
        return true;
      };
      findChangesResult = [modified("x.md")];
      put("x.md", "x");
      const commit = manager.commitOnly();
      while (!askedOnce) await new Promise((r) => setTimeout(r, 1));
      expect(await manager.stopForRepoSwitch({ waitMs: 50, pollMs: 5 })).toBe(true);
      answer();
      await commit;
      expect(writtenBatches.length).toBe(1);
      await cleanForB();
    });

    it("same repository: stopForRepoSwitch does nothing — the running drain goes on", async () => {
      await setup();
      const old = (await startOldDrain()).done;
      expect(await manager.stopForRepoSwitch()).toBe(true);
      expect(sig.isCancelled).toBe(false);
      releaseOld();
      await old;
      expect(oldDrainCancelled).toBe(false);
    });
  });

  // Owner, 2026-11-17 — what the manager does with the drain's answers
  // about a missing head of main.
  describe("a missing head of main", () => {
    it("🔑 unknown-repo → UnknownRepoError naming the repo + the red-icon mark", async () => {
      (deps as never as { remoteIdentity: () => unknown }).remoteIdentity = () => ({ owner: "me", repo: "gone", branch: "main" });
      deps.drainFn = async () => okResult({ status: "unknown-repo" });
      const err = await manager.syncAll().catch((e) => e);
      expect(err).toBeInstanceOf(UnknownRepoError);
      expect((err as UnknownRepoError).repo).toBe("me/gone");
      const mark = await readNetworkErrorMark(vault as never, PLUGIN_ID);
      expect(mark?.kind).toBe("unknown-repo");
    });

    it("🔑 branch-missing → BranchMissingError (the click asks the person); nothing marked red", async () => {
      deps.drainFn = async () => okResult({ status: "branch-missing" });
      const err = await manager.syncAll().catch((e) => e);
      expect(err).toBeInstanceOf(BranchMissingError);
      expect(await readNetworkErrorMark(vault as never, PLUGIN_ID)).toBeNull();
    });

    it("🔑 the person said Yes → the next drain may create the branch; once it exists, no longer", async () => {
      const seen: boolean[] = [];
      deps.drainFn = async (d) => {
        seen.push(d.mayCreateBranch?.() ?? false);
        return okResult();
      };
      await manager.syncAll();
      manager.allowBranchCreation(deps.mainBranch());
      await manager.syncAll();
      await manager.syncAll();
      expect(seen).toEqual([false, true, false]);
    });

    it("🔑 rebuild-needed → sync state cleared (vault and queue kept), and the SAME Sync records and sends everything again", async () => {
      await hotMetaRef.update({ lastSyncCommitSha: "old-anchor" });
      await baselinesRef.setMany([{ path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 }]);
      let scans = 0;
      deps.detector.findChanges = async () => {
        scans += 1;
        return [];
      };
      const drains: Array<{ mayCreate: boolean }> = [];
      deps.drainFn = async (d) => {
        drains.push({ mayCreate: d.mayCreateBranch?.() ?? false });
        return okResult({ status: drains.length === 1 ? "rebuild-needed" : "ok" });
      };
      await manager.syncAll();
      expect(drains).toHaveLength(2);
      expect(scans).toBe(2); // the second Commit pass records the whole vault
      expect(drains[1].mayCreate).toBe(true); // no question asked: this device had synced the branch
      expect(await baselinesRef.allPaths()).toEqual([]);
      expect(hotMetaRef.getLastSyncCommitSha()).toBeNull();
    });
  });

  // §II.19 — the same class through the progress log: a drain against
  // repo A died and left its lines; the user switches to repo B; the next
  // commit pass would replay A's lines into B's freshly wiped baselines.
  it("🔴 a repo switch also drops the PREVIOUS repo's progress log — its lines never reach the new baselines", async () => {
    const SELF = `${CONFIG_DIR}/plugins/${PLUGIN_ID}`;
    await hotMetaRef.update({
      remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
      lastSyncCommitSha: "commit-from-repo-A",
    });
    await appendProgress(vault.adapter as never, SELF, [
      { path: "a.md", sha: "sha-a-from-repo-A", size: 1 },
    ]);
    (deps as never as { remoteIdentity: () => unknown }).remoteIdentity =
      () => ({ owner: "me", repo: "repo-B", branch: "main" });
    let seen: string[] | null = null;
    deps.detector.findChanges = async () => {
      seen = await baselinesRef.allPaths();
      return [];
    };

    await manager.syncAll();

    expect(seen, "repo-A's progress lines may not seed repo-B's baselines").toEqual([]);
    expect(await vault.adapter.exists(progressFilePath(SELF))).toBe(false);
  });

  // Probed 2026-10-10 against the real engine: a drain on repo A died
  // after A had deleted P.md (the deletion not yet applied); the user
  // switched to repo B, where P.md does not exist. The surviving journal
  // still carried "P.md: remote DELETED", no delta from B touched it, and
  // the Vault-step DELETED the user's file. The journal belongs to repo A
  // exactly as the baselines do.
  it("🔴 a repo switch also drops the PREVIOUS repo's drain journal — its pending deletions never reach the vault", async () => {
    await hotMetaRef.update({
      remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
      lastSyncCommitSha: "commit-from-repo-A",
    });
    const journal = (deps as unknown as { journal: DrainJournal }).journal;
    const state = emptyDrainState();
    state.trackedFiles.set("P.md", {
      base: { path: "P.md", sha: "sha-p", size: 1, mtime: 0, blob: null, mode: "", deviceLabel: null },
      remote: { path: "P.md", sha: DELETED_SHA_HASH, size: null, mtime: null, blob: null, mode: DELETED, deviceLabel: null },
      isManualConflict: false,
    });
    await journal.persist(state);
    (deps as never as { remoteIdentity: () => unknown }).remoteIdentity =
      () => ({ owner: "me", repo: "repo-B", branch: "main" });
    let journalAtDrain: unknown = "drain not reached";
    deps.drainFn = async () => {
      journalAtDrain = await journal.load();
      return okResult();
    };

    await manager.syncAll();

    expect(journalAtDrain, "repo-A's journal may not drive a drain against repo-B").toBeNull();
  });

  // Found 2026-10-10 while closing the journal hole above: only syncAll
  // checked the identity. A standalone drain (startup pulse, watchdog, the
  // interval with commit off) and a standalone commit went straight to
  // repo B with repo A's journal, anchor and baselines.
  const switchToRepoB = async (): Promise<DrainJournal> => {
    await hotMetaRef.update({
      remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
      lastSyncCommitSha: "commit-from-repo-A",
    });
    await baselinesRef.setMany([{ path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 }]);
    const journal = (deps as unknown as { journal: DrainJournal }).journal;
    await journal.persist(emptyDrainState());
    (deps as never as { remoteIdentity: () => unknown }).remoteIdentity =
      () => ({ owner: "me", repo: "repo-B", branch: "main" });
    return journal;
  };

  it("🔴 a STANDALONE drain (startup pulse / commit-off interval) checks the identity first", async () => {
    const journal = await switchToRepoB();
    let seen: unknown = "drain not reached";
    deps.drainFn = async () => {
      seen = {
        journal: await journal.load(),
        baselines: await baselinesRef.allPaths(),
        anchor: hotMetaRef.getLastSyncCommitSha(),
      };
      return okResult();
    };
    await manager.resumeQueue();
    expect(seen).toEqual({ journal: null, baselines: [], anchor: null });
  });

  it("🔴 a STANDALONE commit checks the identity first (no batch is built on repo A's baselines)", async () => {
    await switchToRepoB();
    let seen: unknown = "detector not reached";
    deps.detector.findChanges = async () => {
      seen = await baselinesRef.allPaths();
      return [];
    };
    await manager.commitOnly();
    expect(seen).toEqual([]);
  });

  // Owner, 2026-10-11: "Cancel sync" must reach the retry loops and the
  // request in flight, through ONE signal. The manager fires it on cancel and
  // re-arms it at the start of every drain.
  it("wasLastDrainCancelled: true after a cancelled drain, false after the next ordinary one (the UI's 'Sync canceled' asks this)", async () => {
    deps.drainFn = async () => okResult({ status: "cancelled" });
    await manager.resumeQueue();
    expect(manager.wasLastDrainCancelled()).toBe(true);
    deps.drainFn = async () => okResult();
    await manager.resumeQueue();
    expect(manager.wasLastDrainCancelled()).toBe(false);
  });

  // Owner, 2026-11-14: a failed drain must not end in "Sync done". The
  // idle transition fires before the error reaches the caller, so the UI
  // asks THIS. Set by a failed outcome AND by a throw before any outcome.
  it("wasLastDrainFailed: true after a failed or throwing drain, false after an ordinary or a cancelled one", async () => {
    deps.drainFn = async () => okResult({ status: "network-error" as DrainOutcome });
    await expect(manager.resumeQueue()).rejects.toThrow();
    expect(manager.wasLastDrainFailed()).toBe(true);
    deps.drainFn = async () => okResult();
    await manager.resumeQueue();
    expect(manager.wasLastDrainFailed()).toBe(false);
    deps.drainFn = async () => {
      throw new Error("an unexpected throw inside the engine");
    };
    await expect(manager.resumeQueue()).rejects.toThrow();
    expect(manager.wasLastDrainFailed()).toBe(true);
    deps.drainFn = async () => okResult({ status: "cancelled" });
    await manager.resumeQueue();
    expect(manager.wasLastDrainFailed()).toBe(false);
  });

  it("cancelDrain fires the shared cancel signal; the next drain starts with it re-armed", async () => {
    const signal = new CancelSignal();
    signal.cancel(); // left over (before 2026-11-20 a cancelled drain left it up)
    (deps as unknown as { cancelSignal: CancelSignal }).cancelSignal = signal;
    let armedAtStart: boolean | null = null;
    let firedInside: boolean | null = null;
    deps.drainFn = async () => {
      armedAtStart = !signal.isCancelled;
      await signal.sleep(10_000); // "a retry pause" — must end on cancel
      firedInside = signal.isCancelled;
      return okResult({ status: signal.isCancelled ? "cancelled" : "ok" });
    };
    const t0 = Date.now();
    const p = manager.resumeQueue();
    await new Promise((r) => setTimeout(r, 30));
    manager.cancelDrain();
    await p;
    expect(armedAtStart).toBe(true);
    expect(firedInside).toBe(true);
    // ...and lowered again once the drain is over (owner, 2026-11-20).
    expect(signal.isCancelled).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("🔑 the FIRST observation records the identity and wipes NOTHING", async () => {
    // ⚠️ The branch that makes this safe to ship. Every install that
    // upgrades from a build without `remoteIdentity` arrives here with
    // `recorded === null`, and treating that as a mismatch would wipe
    // the baselines of EVERY existing user once — a full re-adoption
    // for nothing.
    //
    // Added after a probe: deleting the `recorded === null` branch left
    // all 28 tests green, so the condition was implemented and
    // unchecked — the same shape as the defect this whole guard exists
    // to fix.
    await baselinesRef.setMany([
      { path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 },
      { path: "b.md", baselineSha: "sha-b", mtime: 0, size: 1 },
    ]);
    expect(hotMetaRef.getRemoteIdentity()).toBeNull(); // the upgrade state
    (deps as never as { remoteIdentity: () => unknown }).remoteIdentity =
      () => ({ owner: "me", repo: "repo-A", branch: "main" });

    await manager.syncAll();

    expect(
      (await baselinesRef.allPaths()).sort(),
      "an upgrade must not cost the user their baselines",
    ).toEqual(["a.md", "b.md"]);
    expect(hotMetaRef.getRemoteIdentity()).toEqual({
      owner: "me",
      repo: "repo-A",
      branch: "main",
    });
  });

  it("the SAME identity is a no-op — no wipe on an ordinary sync", async () => {
    await hotMetaRef.update({
      remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
    });
    await baselinesRef.setMany([
      { path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 },
    ]);
    (deps as never as { remoteIdentity: () => unknown }).remoteIdentity =
      () => ({ owner: "me", repo: "repo-A", branch: "main" });

    await manager.syncAll();

    expect(await baselinesRef.allPaths()).toEqual(["a.md"]);
  });

  // Found 2026-11-11 while documenting the check (owner: fix it). A held
  // plugin update carries a COPY of that plugin's baselines — repo A's — and
  // the hold lift puts them back FIRST. Surviving the switch, it would write
  // repo A's agreements into repo B's freshly wiped baselines: the same
  // repo-substitution class as the progress log and the journal above.
  it("🔴 a repo switch also drops the PREVIOUS repo's held plugin updates (their baseline copies are repo A's)", async () => {
    await hotMetaRef.update({
      remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
      lastSyncCommitSha: "commit-from-repo-A",
      heldPluginUpdates: {
        "some-plugin": {
          minAppVersion: "99.0.0",
          heldVersion: "2.0.0",
          baselines: [
            { path: ".obsidian/plugins/some-plugin/main.js", baselineSha: "sha-from-repo-A", mtime: 0, size: 1 },
          ],
        },
      },
    });
    (deps as never as { remoteIdentity: () => unknown }).remoteIdentity =
      () => ({ owner: "me", repo: "repo-B", branch: "main" });

    await manager.syncAll();

    expect(hotMetaRef.getHeldPluginUpdates(), "repo A's held updates may not reach repo B").toEqual({});
  });

  // Found 2026-11-11 while documenting the check. The wipe is idempotent ONLY
  // while the new identity is not yet recorded: once "repo-B" is written, the
  // next sync sees B == B and never wipes again. The identity used to be
  // written BEFORE the queue and the conflict ledger were cleared, so a power
  // loss between the two left repo A's batches (pushed into B as new files —
  // a file the user deleted could reappear in B) and repo A's ledger (a clean
  // file held as a manual conflict in B) — for good. The identity must be the
  // LAST write; a crash anywhere before it repeats the whole wipe.
  it.each([
    ["the queue removal", "queue"],
    ["the conflict-ledger save", "ledger"],
  ] as const)(
    "🔴 a power loss during %s leaves the OLD identity, and the next sync finishes the wipe",
    async (_label, where) => {
      const QUEUE_ROOT = `${CONFIG_DIR}/plugins/${PLUGIN_ID}/.runtime/push-queue`;
      await hotMetaRef.update({
        remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" },
        lastSyncCommitSha: "commit-from-repo-A",
      });
      await baselinesRef.setMany([{ path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 }]);
      // A batch committed against repo A, still waiting to be pushed.
      fs.mkdirSync(path.join(dir, QUEUE_ROOT, "batch-from-repo-A"), { recursive: true });
      fs.writeFileSync(path.join(dir, QUEUE_ROOT, "batch-from-repo-A", "meta.json"), "{}");
      // A conflict recorded against repo A.
      const f = (mtime: number) => ({ path: "note.md", size: 1, mtime, sha: `s${mtime}`, blob: null, mode: "" as const, deviceLabel: "X" });
      const ledger = await deps.conflictStore.load();
      ledger.entries.set("note.md", { conflictBase: f(1), siblings: [f(2)] });
      await deps.conflictStore.save(ledger);
      (deps as never as { remoteIdentity: () => unknown }).remoteIdentity =
        () => ({ owner: "me", repo: "repo-B", branch: "main" });

      // The power loss: the chosen step throws, and nothing after it runs.
      // mock-obsidian's `adapter` getter builds a fresh object per access —
      // pin one so the patched rmdir is the one the manager calls.
      const adapter = vault.adapter as unknown as { rmdir: (p: string, r: boolean) => Promise<void> };
      Object.defineProperty(vault, "adapter", { get: () => adapter, configurable: true });
      const realRmdir = adapter.rmdir.bind(adapter);
      const realSave = deps.conflictStore.save.bind(deps.conflictStore);
      if (where === "queue") {
        adapter.rmdir = async (p, r) => {
          if (p === QUEUE_ROOT) throw new Error("power loss");
          return realRmdir(p, r);
        };
      } else {
        deps.conflictStore.save = async () => {
          throw new Error("power loss");
        };
      }
      await expect(manager.syncAll()).rejects.toThrow("power loss");

      expect(
        hotMetaRef.getRemoteIdentity(),
        "the new identity may be recorded only after everything of repo A is gone",
      ).toEqual({ owner: "me", repo: "repo-A", branch: "main" });

      // Power is back.
      adapter.rmdir = realRmdir;
      deps.conflictStore.save = realSave;
      await manager.syncAll();

      expect(fs.existsSync(path.join(dir, QUEUE_ROOT, "batch-from-repo-A")), "repo A's batch").toBe(false);
      expect((await deps.conflictStore.load()).entries.size, "repo A's conflict records").toBe(0);
      expect(await baselinesRef.allPaths()).toEqual([]);
      expect(hotMetaRef.getRemoteIdentity()).toEqual({ owner: "me", repo: "repo-B", branch: "main" });
    },
  );

  it("🔑 §II.16: the progress snapshot is cleared at the SYNC start, not at the drain start", async () => {
    // FIELD REPORT 2026-10-03 — the owner glimpsed "258" in the notice
    // on a sync that did nothing, and said it confused them. The log
    // showed the engine idle: `nothing to commit`, every counter zero.
    // The numbers were the PREVIOUS run's, painted by the notice.
    //
    // ⚠️ THE EXISTING RESET IS IN THE WRONG PLACE, and the test above
    // cannot see it: `lastProgress = null` happens when the DRAIN
    // starts, while main.ts arms the 2 s progress timer at
    // `onSyncStarted` — deliberately, so the wait is measured from the
    // CLICK ("a slow commit pass is silence too"). Between those two
    // points sits the commit pass, which took ~3 s over 264 files. The
    // timer fired inside that gap and read a snapshot nobody had
    // cleared yet.
    //
    // So the assertion has to be taken AT `onSyncStarted`, which is the
    // first instant the notice can paint. Checking after `syncAll`
    // returns — what the neighbouring test does — passes either way.
    deps.drainFn = async (d) => {
      d.onProgress?.({
        pullDone: 0,
        pullTotal: 0,
        pushDone: 258,
        pushTotal: 258,
        conflicts: 0,
        path: "a.md",
      });
      return okResult();
    };
    await manager.syncAll();
    expect(manager.getDrainStatus().progress).not.toBeNull(); // armed

    const atSyncStart: Array<unknown> = [];
    deps.onSyncStarted = () => {
      atSyncStart.push(manager.getDrainStatus().progress);
    };
    deps.drainFn = async () => okResult();
    await manager.syncAll();
    expect(
      atSyncStart[0],
      "the notice must not be able to read the previous run's counters",
    ).toBeNull();
  });

  it("§II.17: a CANCELLED sync does not report success — the summary must not say 'Sync done'", async () => {
    // A cancelled drain returns normally (it is not an error), so the
    // summary's `ok` flag would have been true and the user would have
    // been told the sync finished — right after they stopped it.
    deps.drainFn = async () => okResult({ status: "cancelled" });
    await manager.syncAll();
    expect(completed).toHaveLength(1);
    expect(completed[0].ok).toBe(false);
    // …and it is distinguishable from an ERROR, because the two get
    // different words: a cancel is confirmed ("Sync canceled"), an
    // error already has its own notice.
    expect(completed[0].cancelled).toBe(true);
  });

  it("§II.17: an ordinary successful sync still reports ok — the cancel flag does not leak between runs", async () => {
    deps.drainFn = async () => okResult({ status: "cancelled" });
    await manager.syncAll();
    deps.drainFn = async () => okResult();
    await manager.syncAll();
    expect(completed[1].ok).toBe(true);
    expect(completed[1].cancelled).toBe(false);
  });

  it("§II.16: the queue depth is reported as EACH batch lands, not once at the end", async () => {
    // Found 2026-09-25 while wiring the progress notice: fireQueueDepth
    // ran once after the WHOLE drain, so a four-batch run showed a
    // frozen "↑ 4" and then jumped to zero. That matters more now than
    // it did: the push counter legitimately restarts per batch
    // ("100 of 100" → "101 of 200"), and the falling badge is what
    // tells the user those restarts mean "more to come" rather than
    // "something went wrong".
    const depths: number[] = [];
    deps.onQueueDepthChanged = (d) => depths.push(d);
    // A drain that removes two batch dirs, as the engine would.
    deps.drainFn = async (d) => {
      await d.removeBatchDir("queue/b1");
      await d.removeBatchDir("queue/b2");
      return okResult();
    };
    await manager.resumeQueue();
    // At least one report PER removal — the point is that the depth
    // moves during the run, not only after it.
    expect(depths.length).toBeGreaterThanOrEqual(2);
  });

  it("a failing enforce() never blocks the sync — hygiene, not a gate", async () => {
    deps.invariants = {
      enforce: async () => {
        throw new Error("disk full");
      },
    };
    await manager.resumeQueue();
    expect(drainCalls).toBe(1); // the drain still ran
  });

  // ── §5.2.1 retention: the bin is bounded by the drain ─────────────

  it("a fully successful drain prunes the bin with its OWN start time", async () => {
    const pruned: string[] = [];
    deps.deletedBin = {
      referencedShas: () => new Set<string>(),
      pruneBefore: async (iso) => {
        pruned.push(iso);
      },
    };
    await manager.resumeQueue();
    expect(pruned).toHaveLength(1);
    // The boundary is the drain's own start, so anything captured
    // WHILE it ran (a pull-delete, say) survives to be seen.
    expect(Date.parse(pruned[0])).toBeLessThanOrEqual(Date.now());
  });

  it("a drain that did NOT finish cleanly leaves the bin alone", async () => {
    const pruned: string[] = [];
    deps.deletedBin = {
      referencedShas: () => new Set<string>(),
      pruneBefore: async (iso) => {
        pruned.push(iso);
      },
    };
    drainResult = okResult({ status: "network-error" as DrainOutcome });
    // The shell surfaces a failed drain by throwing — the point here is
    // what happened to the bin before it did.
    await expect(manager.resumeQueue()).rejects.toThrow();
    expect(pruned).toEqual([]);
  });

  // ── R3a: commit singleton + coalescing bell ────────────────────────

  it("R3a: a commit trigger during a running pass rings the bell — the RUNNER loops once more, the second caller returns 0", async () => {
    put("a.md", "x");
    findChangesResult = [modified("a.md")];
    let releaseFirstScan!: () => void;
    const firstScanGate = new Promise<void>((r) => (releaseFirstScan = r));
    let scans = 0;
    deps.detector.findChanges = async () => {
      scans += 1;
      if (scans === 1) await firstScanGate;
      return scans <= 2 ? [modified("a.md")] : [];
    };

    const first = manager.commitOnly();
    // Second trigger while the first pass is mid-scan.
    const second = manager.commitOnly();
    releaseFirstScan();
    await Promise.all([first, second]);
    // The bell made the RUNNER do a second pass (scans >= 2); the
    // coalesced trigger itself never ran a pass of its own.
    expect(scans).toBeGreaterThanOrEqual(2);
  });

  it("R3a: a THROWING pass releases the singleton (no deadlock) and does NOT auto-restart", async () => {
    let scans = 0;
    deps.detector.findChanges = async () => {
      scans += 1;
      throw new Error("scan boom");
    };
    await expect(manager.commitOnly()).rejects.toThrow("scan boom");
    expect(scans).toBe(1); // no blind restart on error (I6)
    // The singleton was released — the next commit runs.
    deps.detector.findChanges = async () => [];
    await manager.commitOnly();
    expect(notices.noChanges).toBe(1);
  });

  // COMMIT-PASS-PERF Крок 2: the detector pins blobs it stores before
  // any metafile names them; the pass must release those pins when it
  // ends — on success AND on a throw — or they outlive their purpose
  // and the sweep can never reap a blob the pass then abandoned.
  it("in-flight pins are released when the commit pass ends — the next sweep can reap an abandoned blob", async () => {
    const sha = await calculateGitBlobSHA(
      new TextEncoder().encode("abandoned").buffer as ArrayBuffer,
    );
    deps.detector.findChanges = async () => {
      await deps.syncStore.retain(
        PIN_OWNER_COMMIT,
        sha,
        async () => new TextEncoder().encode("abandoned").buffer as ArrayBuffer,
      );
      return []; // e.g. the zero-byte guard dropped the change
    };
    await manager.commitOnly();
    await deps.syncStore.sweep([async () => new Set()]);
    expect(await deps.syncStore.existInSyncStore(sha)).toBe(false);
  });

  it("in-flight pins are released by a THROWING pass too", async () => {
    const sha = await calculateGitBlobSHA(
      new TextEncoder().encode("half-done").buffer as ArrayBuffer,
    );
    deps.detector.findChanges = async () => {
      await deps.syncStore.retain(
        PIN_OWNER_COMMIT,
        sha,
        async () => new TextEncoder().encode("half-done").buffer as ArrayBuffer,
      );
      throw new Error("scan boom");
    };
    await expect(manager.commitOnly()).rejects.toThrow("scan boom");
    await deps.syncStore.sweep([async () => new Set()]);
    expect(await deps.syncStore.existInSyncStore(sha)).toBe(false);
  });

  // R3b at the commit pass (SYNC2-FIX §6; owner, 2026-10-04: one of the
  // short commit↔drain interaction points resolved on the spot). With
  // "Consolidate commits into one (if possible)" ON, a commit folds into
  // the queue TAIL — unless the drain has already claimed that tail
  // (`.attempted`). Then the commit must NOT wait and must NOT write into
  // it: it appends a NEW batch, which the running drain's loop claims
  // next. BatchWriter's back-off is pinned in its own suite; this pins
  // the requirement end to end through the pass.
  describe("consolidate ON + a tail the drain already claimed", () => {
    const queueDirs = (): string[] => {
      const root = path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "push-queue");
      return fs.existsSync(root) ? fs.readdirSync(root).filter((d) => /^\d{17}$/.test(d)).sort() : [];
    };
    const metaShas = (id: string): Record<string, string | null> => {
      const raw = fs.readFileSync(
        path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "push-queue", id, "meta.json"),
        "utf8",
      );
      return Object.fromEntries(
        (JSON.parse(raw).entries as Array<{ path: string; sha: string | null }>).map((e) => [e.path, e.sha]),
      );
    };
    const sha = (t: string): Promise<string> =>
      calculateGitBlobSHA(new TextEncoder().encode(t).buffer as ArrayBuffer);

    const setup = async (drainClaimedTail: boolean): Promise<string> => {
      const writer = new BatchWriter({
        workerClient: new WorkerClient(),
        vault: vault as never,
        selfPluginId: PLUGIN_ID,
        syncStore: deps.syncStore,
        autoCanonicalize: () => false,
        logger: { info: () => {}, warn: () => {} },
      });
      put("a.md", "v1\n");
      const tail = (await writer.writeBatch([modified("a.md")]))!;
      if (drainClaimedTail) {
        fs.writeFileSync(
          path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "push-queue", tail, ".attempted"),
          "",
        );
      }
      deps.batchWriter = writer;
      deps.accumulateOfflineSyncs = () => true;
      put("a.md", "v2\n");
      findChangesResult = [modified("a.md")];
      return tail;
    };

    it("control — tail NOT claimed: the commit folds into it (the setting really is on)", async () => {
      const tail = await setup(false);
      await manager.commitOnly();
      expect(queueDirs()).toEqual([tail]);
      expect(metaShas(tail)["a.md"]).toBe(await sha("v2\n"));
    });

    it("🔑 tail claimed by the drain: a NEW batch is appended; the claimed tail is untouched", async () => {
      const tail = await setup(true);
      await manager.commitOnly();
      const dirs = queueDirs();
      expect(dirs).toHaveLength(2);
      expect(dirs[0]).toBe(tail);
      expect(metaShas(tail)["a.md"]).toBe(await sha("v1\n"));
      expect(metaShas(dirs[1])["a.md"]).toBe(await sha("v2\n"));
    });
  });

  // Owner, 2026-10-10: a forbidden file name (: ? * | < > " \ # ^ [ ]) is
  // made safe BEFORE the commit on the ONE-FILE path too ("Commit/Sync
  // active file") — it used to happen only in the full pass, so the file went
  // to the server under its forbidden name. A safe name that is TAKEN gets
  // the first free " (N)" (N from 2) — the same rule on both paths — and a
  // WARN in the log.
  describe("forbidden file names on the one-file path", () => {
    const renames: Array<[string, string]> = [];
    const warns: string[] = [];
    const wire = () => {
      renames.length = 0;
      warns.length = 0;
      deps.renameFile = async (from: string, to: string) => {
        renames.push([from, to]);
        fs.renameSync(path.join(dir, from), path.join(dir, to));
      };
      deps.logger = { ...deps.logger, warn: (m: string) => warns.push(m) };
      manager = new Sync2Manager(deps);
    };

    it("🔑 the active file is renamed to the safe name, and THAT name is committed", async () => {
      wire();
      put("a:b.md", "x");
      await manager.commitFile("a:b.md");
      expect(renames).toEqual([["a:b.md", "a꞉b.md"]]);
      expect(writtenBatches.flat().map((c) => c.path)).toEqual(["a꞉b.md"]);
    });

    it("🔑 the safe name is taken → \" (2)\", a WARN, and the numbered name is committed", async () => {
      wire();
      put("a:b.md", "x");
      put("a꞉b.md", "already here");
      await manager.commitFile("a:b.md");
      expect(renames).toEqual([["a:b.md", "a꞉b (2).md"]]);
      expect(writtenBatches.flat().map((c) => c.path)).toEqual(["a꞉b (2).md"]);
      expect(warns.some((w) => w.includes("taken"))).toBe(true);
    });

    it("the full pass uses the same rule (a taken safe name → \" (2)\", not a skip)", async () => {
      wire();
      put("c:d.md", "x");
      put("c꞉d.md", "already here");
      (vault as unknown as { getFiles: () => Array<{ path: string }> }).getFiles = () => [{ path: "c:d.md" }, { path: "c꞉d.md" }];
      await manager.commitOnly();
      expect(renames).toEqual([["c:d.md", "c꞉d (2).md"]]);
    });
  });

  // COMMIT-PASS-PERF (2026-10-05): one timing line per commit pass, so a
  // device run says which phase is slow; syncAll also times the remote
  // identity check that sits before the pass.
  it("each commit pass logs its phases (and the detector's breakdown for a full scan); syncAll logs the identity check", async () => {
    const lines: Array<{ m: string; d: unknown }> = [];
    deps.logger = { ...deps.logger, info: (m: string, d?: unknown) => lines.push({ m, d }) };
    put("x.md", "x");
    findChangesResult = [modified("x.md")];
    await manager.syncAll();
    const identity = lines.find((l) => l.m === "Sync2 syncAll: remote identity checked");
    expect(identity).toBeDefined();
    const timing = lines.find((l) => l.m === "Sync2 commit pass timing")?.d as Record<string, unknown>;
    expect(timing).toBeDefined();
    expect(timing.changes).toBe(1);
    for (const k of ["totalMs", "enforceMs", "sanitizeMs", "queueIndexMs", "detectMs", "zeroByteGuardMs", "writeBatchesMs"]) {
      expect(typeof timing[k], k).toBe("number");
    }
  });

  it("…a pass with nothing to commit logs its timing too", async () => {
    const lines: Array<{ m: string; d: unknown }> = [];
    deps.logger = { ...deps.logger, info: (m: string, d?: unknown) => lines.push({ m, d }) };
    findChangesResult = [];
    await manager.commitOnly();
    const timing = lines.find((l) => l.m === "Sync2 commit pass timing")?.d as Record<string, unknown>;
    expect(timing).toBeDefined();
    expect(timing.changes).toBe(0);
    expect(typeof timing.detectMs).toBe("number");
  });

  describe("COMMIT-PASS-PERF 3a: commit statistics", () => {
    it("the timing line carries the stats summary, and the stats are flushed after the pass", async () => {
      const lines: Array<{ m: string; d: unknown }> = [];
      deps.logger = { ...deps.logger, info: (m: string, d?: unknown) => lines.push({ m, d }) };
      let flushed = 0;
      deps.commitStats = {
        summary: () => ({ hash: { overheadMs: 1, mbPerSec: 50 } }),
        flush: async () => {
          flushed += 1;
        },
      };
      findChangesResult = [];
      await manager.commitOnly();
      const timing = lines.find((l) => l.m === "Sync2 commit pass timing")?.d as Record<string, unknown>;
      expect(timing.stats).toEqual({ hash: { overheadMs: 1, mbPerSec: 50 } });
      expect(flushed).toBe(1);
    });

    // Owner, 2026-10-10: a ONE-FILE pass reads one file — the stats block
    // (learned from the last FULL scan: dot entries, read/hash rates) is
    // not its work and misled in the log. Only the full pass carries it.
    it("🔑 a one-file pass (commit active file) logs NO stats block", async () => {
      const lines: Array<{ m: string; d: unknown }> = [];
      deps.logger = { ...deps.logger, info: (m: string, d?: unknown) => lines.push({ m, d }) };
      deps.commitStats = {
        summary: () => ({ dot: { entries: 53, ms: 12.8 } }),
        flush: async () => {},
      };
      put("one.md", "x");
      await manager.commitFile("one.md");
      const timing = lines.find((l) => l.m === "Sync2 commit pass timing")?.d as Record<string, unknown>;
      expect(timing).toBeDefined();
      expect("stats" in timing).toBe(false);
    });

    it("a THROWING pass still flushes", async () => {
      let flushed = 0;
      deps.commitStats = { summary: () => ({}), flush: async () => void (flushed += 1) };
      deps.detector.findChanges = async () => {
        throw new Error("scan boom");
      };
      await expect(manager.commitOnly()).rejects.toThrow("scan boom");
      expect(flushed).toBe(1);
    });

    it("a failing flush is a warning, never a failed commit", async () => {
      const warns: string[] = [];
      deps.logger = { ...deps.logger, warn: (m: string) => warns.push(m) };
      deps.commitStats = {
        summary: () => ({}),
        flush: async () => {
          throw new Error("disk full");
        },
      };
      findChangesResult = [];
      await manager.commitOnly(); // must not throw
      expect(warns.some((w) => w.includes("commit stats: flush failed"))).toBe(true);
    });
  });

  it("R3a bell escalation: a FULL-scan trigger during a single-file pass re-loops as a FULL scan, never the runner's file", async () => {
    put("a.md", "x");
    put("b.md", "y");
    let releaseSingle!: () => void;
    const singleGate = new Promise<void>((r) => (releaseSingle = r));
    const scans: Array<string | null> = [];
    deps.detector.findChangeForPath = async (p: string) => {
      scans.push(p);
      await singleGate; // hold the single-file pass mid-flight
      return modified(p);
    };
    deps.detector.checkSyncable = async () => true;
    deps.detector.findChanges = async () => {
      scans.push(null);
      return [];
    };

    const single = manager.commitFile("a.md");
    // Wait until the single-file pass is genuinely mid-scan…
    while (scans.length === 0) await new Promise((r) => setTimeout(r, 1));
    // …then land the FULL-scan trigger — without the escalation the
    // runner would re-loop "a.md" and the full request would be
    // silently swallowed (advisor catch).
    const full = manager.commitOnly();
    releaseSingle();
    await Promise.all([single, full]);
    expect(scans[0]).toBe("a.md"); // the runner's own pass
    expect(scans).toContain(null); // the escalated FULL re-loop ran
  });

  // ── commit pass mechanics ──────────────────────────────────────────

  it("slices >100 changes into ≤100-entry batches (MAX_BATCH_ENTRIES)", async () => {
    const changes: FileChange[] = [];
    for (let i = 0; i < 205; i++) {
      const p = `f${String(i).padStart(3, "0")}.md`;
      put(p, `c${i}`);
      changes.push(modified(p));
    }
    findChangesResult = changes;
    await manager.commitOnly();
    expect(writtenBatches.map((b) => b.length)).toEqual([100, 100, 5]);
    expect(notices.committed).toEqual([205]);
  });

  it("zero-byte guard: a 0-byte 'modified' whose baseline was non-empty is RESTORED from sync_store and dropped from the commit", async () => {
    // Baseline says 5 bytes; the blob is in sync_store; the vault
    // file collapsed to 0 bytes (the mobile corruption shape).
    const good = new TextEncoder().encode("good\n").buffer as ArrayBuffer;
    const sha = await calculateGitBlobSHA(good);
    await deps.syncStore.saveBlobToSyncStore(sha, good);
    await deps.baselines.setMany([
      { path: "note.md", baselineSha: sha, mtime: 10, size: 5 },
    ]);
    put("note.md", "");
    findChangesResult = [modified("note.md", 0)];
    const warns: Array<[string, unknown]> = [];
    deps.logger = { info: () => {}, warn: (m: string, d?: unknown) => warns.push([m, d]), error: () => {} };
    manager = new Sync2Manager(deps);

    await manager.commitOnly();
    expect(writtenBatches).toEqual([]); // change dropped
    expect(fs.readFileSync(path.join(dir, "note.md"), "utf8")).toBe("good\n");
    // Owner, 2026-10-30: the log line says what happened.
    expect(warns).toContainEqual([
      "Sync2 detected an unexpected zero-byte file — the last good version restored by the guard",
      expect.objectContaining({ path: "note.md", source: expect.stringMatching(/^sync_store:/) }),
    ]);
  });

  // ── GITKEEP: the folder journal inside the commit pass (I20-I26, I36, I37)
  describe("GITKEEP — the .gitkeep phase of the commit pass", () => {
    const EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
    const mkdir = (p: string) => fs.mkdirSync(path.join(dir, p), { recursive: true });
    const exists = (p: string) => fs.existsSync(path.join(dir, p));
    const size = (p: string) => fs.statSync(path.join(dir, p)).size;
    const batchPaths = () => writtenBatches.flat().map((c) => `${c.kind} ${c.path}`).sort();
    let warns: string[];
    let infos: Array<[string, unknown]>;
    const withLog = () => {
      warns = [];
      infos = [];
      deps.logger = {
        info: (m: string, d?: unknown) => infos.push([m, d]),
        warn: (m: string) => warns.push(m),
        error: () => {},
      };
      manager = new Sync2Manager(deps);
    };

    it("🔑 a marked new folder: .gitkeep put into it and every subfolder, committed as ordinary additions", async () => {
      withLog();
      mkdir("notes/sub/deep");
      mkdir("other");
      manager.markFolder("notes");
      await manager.commitOnly();
      for (const p of ["notes/.gitkeep", "notes/sub/.gitkeep", "notes/sub/deep/.gitkeep"]) {
        expect(exists(p)).toBe(true);
        expect(size(p)).toBe(0);
      }
      expect(exists("other/.gitkeep")).toBe(false); // not marked
      expect(batchPaths()).toEqual([
        "added notes/.gitkeep",
        "added notes/sub/.gitkeep",
        "added notes/sub/deep/.gitkeep",
      ]);
    });

    it("🔑 I37 (owner, 2026-10-29): .gitkeep counts like any file — the true number", async () => {
      withLog();
      mkdir("notes");
      manager.markFolder("notes");
      await manager.commitOnly();
      expect(writtenBatches.flat()).toHaveLength(1);
      expect(notices.committed).toEqual([1]);
      expect(notices.noChanges).toBe(0);
    });

    it("I37: with a real change beside it, both are counted", async () => {
      withLog();
      mkdir("notes");
      put("a.md", "x");
      findChangesResult = [modified("a.md")];
      manager.markFolder("notes");
      await manager.commitOnly();
      expect(batchPaths()).toEqual(["added notes/.gitkeep", "modified a.md"]);
      expect(notices.committed).toEqual([2]);
    });

    it("🔑 I1/I35: an excluded subfolder gets its .gitkeep on disk, but it is not sent", async () => {
      withLog();
      put(".gitignore", "/notes/private/\n");
      mkdir("notes/private");
      manager.markFolder("notes");
      await manager.commitOnly();
      expect(exists("notes/private/.gitkeep")).toBe(true);
      expect(batchPaths()).toEqual(["added notes/.gitkeep"]);
    });

    it("🔑 a marked folder that is gone: its recorded .gitkeep — and its subfolders' — are deleted", async () => {
      withLog();
      await baselinesRef.setMany([
        { path: "gone/.gitkeep", baselineSha: EMPTY, mtime: 1, size: 0 },
        { path: "gone/sub/.gitkeep", baselineSha: EMPTY, mtime: 1, size: 0 },
      ]);
      manager.markFolder("gone");
      await manager.commitOnly();
      expect(batchPaths()).toEqual(["deleted gone/.gitkeep", "deleted gone/sub/.gitkeep"]);
    });

    it("an excluded folder's record is forgotten silently — nothing sent", async () => {
      withLog();
      put(".gitignore", "/secret/\n");
      mkdir("secret");
      await baselinesRef.setMany([{ path: "secret/.gitkeep", baselineSha: EMPTY, mtime: 1, size: 0 }]);
      manager.markFolder("secret");
      await manager.commitOnly();
      expect(writtenBatches.flat()).toEqual([]);
      expect(await baselinesRef.get("secret/.gitkeep")).toBeFalsy();
    });

    it("🔑 I4: a non-empty .gitkeep in a marked folder is truncated, with its WARN", async () => {
      withLog();
      put("notes/.gitkeep", "someone wrote here");
      await baselinesRef.setMany([{ path: "notes/.gitkeep", baselineSha: EMPTY, mtime: 1, size: 0 }]);
      manager.markFolder("notes");
      await manager.commitOnly();
      expect(size("notes/.gitkeep")).toBe(0);
      expect(warns).toEqual([".gitkeep must be empty — truncated to zero bytes"]);
      expect(writtenBatches.flat()).toEqual([]); // record already empty: nothing to send
    });

    it("🔑 I24: a folder gone between the walk and the write gets no .gitkeep, stays marked, is not sent", async () => {
      withLog();
      mkdir("real");
      const v = deps.vault as unknown as { getAllFolders: () => Array<{ path: string }> };
      const original = v.getAllFolders.bind(v);
      v.getAllFolders = () => [...original(), { path: "ghost" }];
      manager.markFolder("real");
      manager.markFolder("ghost");
      await manager.commitOnly();
      expect(exists("ghost")).toBe(false); // not resurrected
      expect(batchPaths()).toEqual(["added real/.gitkeep"]);
      expect([...manager.markedFolders()]).toEqual(["ghost"]);
    });

    it("🔑 I21: the journal is emptied by a written commit and put back by a failed one", async () => {
      withLog();
      mkdir("a");
      manager.markFolder("a");
      await manager.commitOnly();
      expect([...manager.markedFolders()]).toEqual([]);

      mkdir("b");
      manager.markFolder("b");
      const w = deps.batchWriter as unknown as { writeBatch: (c: FileChange[]) => Promise<string | null> };
      w.writeBatch = async () => {
        throw new Error("disk full");
      };
      await expect(manager.commitOnly()).rejects.toThrow("disk full");
      expect([...manager.markedFolders()]).toEqual(["b"]);
    });

    it("I36: ONE info line for the phase, only when something was done; the committed line lists the paths", async () => {
      withLog();
      await manager.commitOnly();
      expect(infos.filter(([m]) => m.startsWith(".gitkeep"))).toEqual([]);

      mkdir("x/y");
      manager.markFolder("x");
      await manager.commitOnly();
      const lines = infos.filter(([m]) => m.startsWith(".gitkeep"));
      expect(lines).toHaveLength(1);
      expect(lines[0][1]).toMatchObject({ placed: 2, added: 2 });
      // The ordinary "committed" line lists them, like any file — so a
      // user who wonders about the count finds the answer in the log.
      const committed = infos.find(([m]) => m === "Sync2 commit pass: committed");
      expect(JSON.stringify(committed ?? "")).toContain("x/y/.gitkeep");
    });

    it("🔑 the start scan marks; the next commit places and sends — a second scan finds nothing", async () => {
      withLog();
      mkdir("a/b");
      mkdir("c");
      expect(await manager.scanFolders()).toBe(3);
      await manager.commitOnly();
      expect(batchPaths()).toEqual(["added a/.gitkeep", "added a/b/.gitkeep", "added c/.gitkeep"]);
      // The drain would record them; simulate the epilogue's baselines.
      await baselinesRef.setMany(
        ["a/.gitkeep", "a/b/.gitkeep", "c/.gitkeep"].map((p) => ({ path: p, baselineSha: EMPTY, mtime: 1, size: 0 })),
      );
      expect(await manager.scanFolders()).toBe(0);
    });

    it("🔑 I25a: while a drain removes a folder's .gitkeep, the commit does not put one back there", async () => {
      withLog();
      mkdir("notes");
      put("notes/.gitkeep", "");
      const built = (manager as unknown as { buildDeps(): { vaultFiles: { remove(p: string): Promise<void> } } }).buildDeps();
      await built.vaultFiles.remove("notes/.gitkeep"); // the drain's Vault step, mid-run
      manager.markFolder("notes");
      await manager.commitOnly();
      expect(exists("notes/.gitkeep")).toBe(false);
      expect(writtenBatches.flat()).toEqual([]);
      expect([...manager.markedFolders()]).toEqual(["notes"]); // looked at again next time
    });

    it("I4 wiring: the drain's reader marks into THIS manager's journal (buildDeps → buildDrainDeps → reader)", async () => {
      const built = (manager as unknown as { buildDeps(): { vaultFiles: { write(p: string, b: ArrayBuffer): Promise<void> } } }).buildDeps();
      await built.vaultFiles.write("notes/.gitkeep", new TextEncoder().encode("junk").buffer as ArrayBuffer);
      expect([...manager.markedFolders()]).toEqual(["notes"]);
    });

    it("a one-file commit (Commit active file) leaves the journal alone", async () => {
      withLog();
      mkdir("n");
      put("a.md", "x");
      manager.markFolder("n");
      await manager.commitFile("a.md").catch(() => {});
      expect([...manager.markedFolders()]).toEqual(["n"]);
      expect(exists("n/.gitkeep")).toBe(false);
    });
  });

  it("🔑 GITKEEP I7: the zero-byte guard never restores a .gitkeep — it is empty by definition", async () => {
    // The server once held a non-empty .gitkeep (record = its sha); the
    // plugin truncated the local one. Restoring it would undo exactly that.
    const junk = new TextEncoder().encode("junk").buffer as ArrayBuffer;
    const sha = await calculateGitBlobSHA(junk);
    await deps.syncStore.saveBlobToSyncStore(sha, junk);
    await deps.baselines.setMany([
      { path: ".mydir/.gitkeep", baselineSha: sha, mtime: 10, size: 4 },
    ]);
    put(".mydir/.gitkeep", "");
    findChangesResult = [modified(".mydir/.gitkeep", 0)];
    await manager.commitOnly();
    expect(writtenBatches).toHaveLength(1); // the empty one goes out
    expect(fs.readFileSync(path.join(dir, ".mydir/.gitkeep"), "utf8")).toBe("");
  });

  it("a genuinely-new 0-byte file (no baseline) commits normally — the guard only fires on a collapse", async () => {
    put("fresh.md", "");
    findChangesResult = [
      { kind: "added", path: "fresh.md", size: 0, mtime: 0 },
    ];
    await manager.commitOnly();
    expect(writtenBatches).toHaveLength(1);
  });

  // ── drain status/result mapping ────────────────────────────────────

  it("ok drain: lastError cleared, vaultStepWrites/Removes feed pulledFiles + onPluginsAffected", async () => {
    manager.recordDrainError(new Error("old error"));
    expect(manager.getDrainStatus().lastError).not.toBeNull();
    drainResult = okResult({
      vaultStepWrites: [
        "note.md",
        `${CONFIG_DIR}/plugins/other-plugin/main.js`,
      ],
      vaultStepRemoves: [`${CONFIG_DIR}/plugins/dead-plugin/styles.css`],
    });
    await manager.syncAll();
    expect(manager.getDrainStatus().lastError).toBeNull();
    // §II.16 widened the summary: `ok` so the notice never claims
    // success over an error, and `conflicts` (tracked BASE paths, not
    // sibling files) for its third clause.
    expect(completed[0]).toEqual({
      pushedFiles: 0,
      pulledFiles: 3,
      // other-plugin got a write; dead-plugin lost only styles.css (its
      // manifest.json is still there) — both are "updated".
      pluginsUpdated: 2,
      pluginsRemoved: 0,
      conflicts: 0,
      ok: true,
      cancelled: false,
    });
    expect(pluginReloads).toEqual([["other-plugin", "dead-plugin"]]);
  });

  // Owner, 2026-10-05: "sent" is what the drain REALLY changed on the
  // server, never the commit pass's queued count. Field case: 19 queued,
  // 18 of them already on the server byte for byte → "1 sent".
  it("🔑 sent comes from the drain's confirmed pushes, NOT from the commit count", async () => {
    for (const p of ["a.md", "b.md", "c.md"]) put(p, `${p}\n`);
    findChangesResult = ["a.md", "b.md", "c.md"].map((p) => ({
      kind: "added" as const,
      path: p,
      size: 5,
      mtime: 1,
    }));
    drainResult = okResult({ pushedPaths: ["c.md"] });
    await manager.syncAll();
    expect(writtenBatches).toHaveLength(1); // three were queued…
    expect(completed[0].pushedFiles).toBe(1); // …one changed the server
  });

  it("received counts our own staged self-update too; a path is one file however often it is touched", async () => {
    drainResult = okResult({
      vaultStepWrites: ["note.md", "note.md"],
      selfUpdateStaged: [`${CONFIG_DIR}/plugins/${PLUGIN_ID}/main.js`],
      pushedPaths: ["x.md", "x.md"],
    });
    await manager.syncAll();
    expect(completed[0].pulledFiles).toBe(2);
    expect(completed[0].pushedFiles).toBe(1);
  });

  it("the counts start from zero for every sync", async () => {
    drainResult = okResult({ pushedPaths: ["x.md"], vaultStepWrites: ["y.md"] });
    await manager.syncAll();
    drainResult = okResult();
    await manager.syncAll();
    expect(completed[1]).toMatchObject({ pushedFiles: 0, pulledFiles: 0 });
  });

  // REGRESSION (owner, 2026-10-05): "Раніше оновлення відбувалось
  // динамічно в автоматичному (BRAT) режимі і для нашого плагіну!" Since
  // 86c808e (2026-10-01) our own loadable files are STAGED, not written —
  // the bootloader alone replaces the live file, at the top of onload. But
  // the reload that RUNS that onload was derived from the written paths
  // only, so a staged self-update sat on disk until the user restarted
  // Obsidian by hand. The design (bcc2cbe: "We treat self the same as any
  // other plugin") reloads us, and the bootloader applies the stage.
  it("🔑 a STAGED self-update triggers our own BRAT-style reload (the bootloader then applies it)", async () => {
    drainResult = okResult({
      selfUpdateStaged: [
        `${CONFIG_DIR}/plugins/${PLUGIN_ID}/main.js`,
        `${CONFIG_DIR}/plugins/${PLUGIN_ID}/manifest.json`,
      ],
    });
    await manager.syncAll();
    expect(pluginReloads).toEqual([[PLUGIN_ID]]);
  });

  it("staged self-update + another plugin written in the same drain → both reloaded, each once", async () => {
    drainResult = okResult({
      vaultStepWrites: [`${CONFIG_DIR}/plugins/cmdr/main.js`],
      selfUpdateStaged: [`${CONFIG_DIR}/plugins/${PLUGIN_ID}/main.js`],
    });
    await manager.syncAll();
    expect(pluginReloads).toHaveLength(1);
    expect([...pluginReloads[0]].sort()).toEqual(["cmdr", PLUGIN_ID].sort());
  });

  it("🔑 the summary counts plugins whose files changed — ALL of them, enabled or not — and removed ones apart", async () => {
    drainResult = okResult({
      vaultStepWrites: [
        `${CONFIG_DIR}/plugins/cmdr/main.js`,
        `${CONFIG_DIR}/plugins/cmdr/manifest.json`,
        `${CONFIG_DIR}/plugins/linter/styles.css`,
        "note.md",
      ],
      vaultStepRemoves: [
        `${CONFIG_DIR}/plugins/gone/main.js`,
        `${CONFIG_DIR}/plugins/gone/manifest.json`,
        `${CONFIG_DIR}/plugins/linter/old.css`,
      ],
      selfUpdateStaged: [`${CONFIG_DIR}/plugins/${PLUGIN_ID}/main.js`],
    });
    await manager.syncAll();
    // cmdr, linter and our own (staged) are updated; "gone" lost its
    // manifest.json, so it is removed. A note is not a plugin.
    expect(completed[0]).toMatchObject({ pluginsUpdated: 3, pluginsRemoved: 1 });
  });

  // Owner, 2026-10-31: sent / received / plugins / conflicts are the
  // DRAIN's numbers, so a Sync with "Sync starts with commit" off — a drain
  // only — must end in the same summary as a full sync. The phone (commit
  // off) said a bare "Sync done" while B said "1 plugin updated".
  it("🔑 a user's drain-only sync reports the same summary as a full sync", async () => {
    drainResult = okResult({
      vaultStepWrites: ["note.md"],
      selfUpdateStaged: [`${CONFIG_DIR}/plugins/${PLUGIN_ID}/main.js`],
      pushedPaths: ["x.md"],
    });
    await manager.resumeQueue({ summary: true });
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      pushedFiles: 1,
      pulledFiles: 2,
      pluginsUpdated: 1,
      pluginsRemoved: 0,
      ok: true,
      cancelled: false,
    });
  });

  it("a background drain (no summary asked) stays quiet — no summary", async () => {
    drainResult = okResult({ vaultStepWrites: ["note.md"] });
    await manager.resumeQueue();
    expect(completed).toHaveLength(0);
  });

  // ── Which vault-step failures the USER hears about ────────────────
  //
  // Owner's rule, 2026-10-02: «там де є сподівання, що наступна
  // ітерація виправить помилку — можна просто писати в лог. Якщо ж це
  // зміна поведінки, яку користувач не очікує — писати хоча б щось».
  //
  // The two tests below are that rule's two halves, and they are a
  // PAIR on purpose: the second is what stops the first from being
  // satisfied by notifying about everything.
  describe("vault-step failures: log vs tell", () => {
    it("🔑 an ordinary skip is SILENT — the next sync retries it", async () => {
      // The commonest cause of this class is GitHub's own eventual
      // consistency (the open 422 BadObjectState note), which clears
      // in minutes; the path is also written into `.recheck-paths`, so
      // the next sync asks about it again without being told to. A
      // notice here would be noise that teaches the user to ignore the
      // channel — which costs us the one below.
      drainResult = okResult({
        vaultStepErrors: [
          { path: "note.md", error: "remote blob abc not in repo" },
        ],
      });
      await manager.syncAll();
      expect(cancelledConflicts).toEqual([]);
    });

    it("🔑 a CANCELLED conflict is told — nothing will retry it", async () => {
      // The other half: the engine deleted a conflict record on
      // purpose (so a later restore cannot resurrect it), and what
      // disappeared is something the user was looking at. No mechanism
      // brings it back, so silence here is the engine changing its
      // mind behind their back.
      drainResult = okResult({
        vaultStepErrors: [
          { path: "a.md", error: "remote blob abc not in repo" },
          { path: "b.md", error: "conflict content vanished from the repo" },
        ],
        cancelledConflicts: ["b.md"],
      });
      await manager.syncAll();
      // ONLY the cancelled one — the neighbour stays a log line.
      expect(cancelledConflicts).toEqual(["b.md"]);
    });

    it("reported even when the drain later FAILED — the cancel already happened", async () => {
      // Status-independent by design: the record was deleted and saved
      // before the abort, so a later failure does not un-cancel it.
      // Reporting only on `ok` would hide exactly the runs that went
      // worst.
      drainResult = okResult({
        status: "network-error" as DrainOutcome,
        cancelledConflicts: ["b.md"],
      });
      // The manager turns this status into a throw — which is exactly
      // the path the report must survive, so the rejection is part of
      // the scenario rather than something to work around.
      await expect(manager.syncAll()).rejects.toThrow(/network/i);
      expect(cancelledConflicts).toEqual(["b.md"]);
    });
  });

  // Owner, 2026-10-09: the drain leaves a "message" whenever it touched a
  // conflict, and the Diff Panel reloads on it. The panel used to reload
  // only when the conflict COUNT changed — a conflict copy REPLACED by a
  // newer server version keeps the count (1 → 1), so the panel kept the
  // old file name and a click opened a file that was gone.
  // Owner, 2026-10-09: "Sync2 drain done" used to print `conflicts:` = the
  // number of conflict DECISIONS this run — read as "conflicts", it misled.
  // Now three real numbers: files in conflict (the diff badge's number),
  // tracked conflict copies in all, and the copies that are NEW this run.
  it("🔑 the drain-done log line: filesInConflict / trackedConflicts / newTrackedConflicts", async () => {
    const lines: Array<{ m: string; d: unknown }> = [];
    deps.logger = { info: (m: string, d?: unknown) => lines.push({ m, d }), warn: () => {}, error: () => {} };
    manager = new Sync2Manager(deps);
    const state = await deps.conflictStore.load();
    const f = (p: string, mtime: number) => ({ path: p, size: 1, mtime, sha: `s${mtime}`, blob: null, mode: "" as const, deviceLabel: "X" });
    state.entries.set("a.md", { conflictBase: f("a.md", 1), siblings: [f("a.md", 2), f("a.md", 3), f("a.md", 4)] });
    state.entries.set("b.md", { conflictBase: f("b.md", 1), siblings: [f("b.md", 5)] });
    await deps.conflictStore.save(state);
    drainResult = okResult({ newConflictCopies: ["b.md"], conflictVerdicts: [{ path: "b.md", site: "vault-step" }] });
    await manager.syncAll();
    const done = lines.find((l) => l.m === "Sync2 drain done")!.d as Record<string, unknown>;
    expect(done).toMatchObject({ filesInConflict: 2, trackedConflicts: 4, newTrackedConflicts: 1 });
    expect("conflicts" in done).toBe(false);
  });

  // Owner, 2026-10-24: a file the drain could not write or apply (a disk
  // error, a blob missing on GitHub) is an ERROR line of its own — it used
  // to live only inside the INFO "Sync2 drain done" summary, invisible to
  // the log viewer's WARN + ERROR filter. Also when the drain then failed.
  it("🔑 files the drain could not apply → an ERROR line naming them, whatever the outcome", async () => {
    for (const status of ["ok", "network-error"] as const) {
      const errors: Array<{ m: string; d: unknown }> = [];
      deps.logger = { info: () => {}, warn: () => {}, error: (m: string, d?: unknown) => errors.push({ m, d }) };
      manager = new Sync2Manager(deps);
      drainResult = okResult({
        status: status as DrainOutcome,
        vaultStepErrors: [{ path: "notes/x.md", error: "EACCES: permission denied" }],
      });
      await manager.syncAll().catch(() => {});
      const line = errors.find((e) => e.m.startsWith("Sync2: files that could not be applied"));
      expect(line, status).toBeDefined();
      expect(JSON.stringify(line!.d)).toContain("notes/x.md");
      expect(JSON.stringify(line!.d)).toContain("EACCES");
    }
  });

  describe("the drain's message: conflicts touched", () => {
    it("🔑 any conflict verdict → the message (also when the count stays the same)", async () => {
      drainResult = okResult({ conflictVerdicts: [{ path: "a.md", site: "vault-step" }] });
      await manager.syncAll();
      expect(conflictsTouched).toBe(1);
    });
    it("a cancelled conflict → the message", async () => {
      drainResult = okResult({ cancelledConflicts: ["b.md"] });
      await manager.syncAll();
      expect(conflictsTouched).toBe(1);
    });
    it("a finalized conflict branch (all resolved) → the message", async () => {
      drainResult = okResult({ finalizedMergeSha: "abc" });
      await manager.syncAll();
      expect(conflictsTouched).toBe(1);
    });
    it("a drain that touched no conflict → no message", async () => {
      drainResult = okResult();
      await manager.syncAll();
      expect(conflictsTouched).toBe(0);
    });
    it("sent even when the drain later FAILED — what it changed already happened", async () => {
      drainResult = okResult({
        status: "network-error" as DrainOutcome,
        conflictVerdicts: [{ path: "a.md", site: "vault-step" }],
      });
      await expect(manager.syncAll()).rejects.toThrow(/network/i);
      expect(conflictsTouched).toBe(1);
    });
  });

  it("token-expired drain: onTokenExpired fires with the 401/403 class AND an AuthError is thrown for the caller's note()", async () => {
    drainResult = { ...okResult(), status: "token-expired" as DrainOutcome, authErrorStatus: 403 };
    await expect(manager.resumeQueue()).rejects.toBeInstanceOf(AuthError);
    expect(latched).toEqual([403]);
  });

  it("cancelled drain: returns quietly (no throw, no error recorded); running flag drops", async () => {
    drainResult = { ...okResult(), status: "cancelled" as DrainOutcome };
    await manager.resumeQueue();
    expect(manager.getDrainStatus().lastError).toBeNull();
    expect(manager.getDrainStatus().state).toBe("idle");
  });

  // Owner, 2026-11-15 (replaces 2026-11-14's "it is the network"): other
  // devices syncing at the same time has its own words — wait a minute.
  it("too-many-concurrent-pushes surfaces as a PushesRacingError carrying the reason", async () => {
    drainResult = {
      ...okResult(),
      status: "too-many-concurrent-pushes" as DrainOutcome,
    };
    const err = await manager.resumeQueue().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PushesRacingError);
    expect((err as Error).message).toMatch(/^Sync deferred: other devices kept syncing/i);
  });

  it("cancelDrain flips status to 'cancelling' while running and is a no-op when idle", async () => {
    manager.cancelDrain(); // idle — no-op
    expect(manager.getDrainStatus().state).toBe("idle");
    let release!: () => void;
    drainGate = new Promise<void>((r) => (release = r));
    const p = manager.resumeQueue();
    expect(manager.getDrainStatus().state).toBe("running");
    manager.cancelDrain();
    expect(manager.getDrainStatus().state).toBe("cancelling");
    release();
    await p;
    expect(manager.getDrainStatus().state).toBe("idle");
  });

  // ── queue surfaces ─────────────────────────────────────────────────

  it("queueDepth reads the new-format queue dirs; peekLatestPathSha serves the detector", async () => {
    expect(await manager.queueDepth()).toBe(0);
    put("a.md", "content");
    findChangesResult = [modified("a.md")];
    await manager.commitOnly();
    expect(await manager.queueDepth()).toBe(1);
    expect(await manager.peekLatestPathSha("a.md")).toBe(
      await calculateGitBlobSHA(
        new TextEncoder().encode("content").buffer as ArrayBuffer,
      ),
    );
    expect(await manager.peekLatestPathSha("other.md")).toBeNull();
  });

  // ── the standalone sweep (TODO 63 step 1, owner 2026-11-14) ─────────
  // The drain writes sync_store blobs WITHOUT pins, so a sweep beside a
  // running drain could reap a blob the drain has just written. The
  // owner's rule: a drain running → a standalone sweep is CANCELLED (not
  // queued — the drain sweeps at its own start and end anyway); a
  // standalone sweep running → the drain WAITS for it.
  describe("standalone sweep: never beside a drain", () => {
    const until = async (cond: () => boolean) => {
      while (!cond()) await new Promise((r) => setTimeout(r, 1));
    };
    // Gate SyncStore.sweep; count its calls.
    let sweepCalls: number;
    let releaseSweep: () => void;
    const gateSweep = (opts: { throws?: boolean } = {}) => {
      sweepCalls = 0;
      const gate = new Promise<void>((r) => (releaseSweep = r));
      const store = deps.syncStore as unknown as { sweep: () => Promise<unknown> };
      store.sweep = async () => {
        sweepCalls += 1;
        await gate;
        if (opts.throws) throw new Error("disk went away");
        return { removed: 0, kept: 0 };
      };
    };

    it("runs one sweep over the sync store", async () => {
      gateSweep();
      const p = manager.sweepStore();
      releaseSweep();
      await p;
      expect(sweepCalls).toBe(1);
    });

    it("🔑 a sweep requested while a drain runs does NOT run", async () => {
      let release!: () => void;
      drainGate = new Promise<void>((r) => (release = r));
      const d = manager.resumeQueue();
      await until(() => drainCalls === 1);
      gateSweep();
      releaseSweep();
      await manager.sweepStore();
      expect(sweepCalls).toBe(0);
      release();
      await d;
    });

    it("🔑 a drain requested during a sweep does not reach the engine until the sweep ends", async () => {
      gateSweep();
      const s = manager.sweepStore();
      await until(() => sweepCalls === 1);
      const d = manager.resumeQueue();
      await new Promise((r) => setTimeout(r, 20));
      expect(drainCalls).toBe(0);
      releaseSweep();
      await s;
      await d;
      expect(drainCalls).toBe(1);
    });

    it("a second drain request during that wait collapses into the first", async () => {
      gateSweep();
      const s = manager.sweepStore();
      await until(() => sweepCalls === 1);
      const d1 = manager.resumeQueue();
      const d2 = manager.resumeQueue();
      releaseSweep();
      await Promise.all([s, d1, d2]);
      expect(drainCalls).toBe(1);
    });

    it("concurrent sweep requests share ONE sweep", async () => {
      gateSweep();
      const a = manager.sweepStore();
      const b = manager.sweepStore();
      releaseSweep();
      await Promise.all([a, b]);
      expect(sweepCalls).toBe(1);
    });

    it("a sweep does not make the plugin look busy to Sync", async () => {
      gateSweep();
      const s = manager.sweepStore();
      await until(() => sweepCalls === 1);
      expect(manager.isSyncBusy()).toBe(false);
      releaseSweep();
      await s;
    });

    it("a sweep that fails leaves no stuck flag: the next drain runs, the next sweep runs", async () => {
      gateSweep({ throws: true });
      const s = manager.sweepStore();
      releaseSweep();
      await s; // hygiene: the failure is logged, never thrown
      await manager.resumeQueue();
      expect(drainCalls).toBe(1);
      gateSweep();
      const s2 = manager.sweepStore();
      releaseSweep();
      await s2;
      expect(sweepCalls).toBe(1);
    });

    // Not stubbed: the real store, the real sources, through buildDeps.
    it("🔑 a real standalone sweep: keeps what the queue and the History tabs name, removes the rest", async () => {
      put("a.md", "queued content");
      findChangesResult = [modified("a.md")];
      await manager.commitOnly(); // the queue now names a.md's blob
      const queued = await calculateGitBlobSHA(
        new TextEncoder().encode("queued content").buffer as ArrayBuffer,
      );
      const storeAbs = path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "sync_store");
      const held = "1".repeat(40);
      const orphan = "2".repeat(40);
      fs.writeFileSync(path.join(storeAbs, held), "a History version");
      fs.writeFileSync(path.join(storeAbs, orphan), "nobody's");
      (deps as { historyReferencedShas?: () => Promise<Set<string>> })
        .historyReferencedShas = async () => new Set([held]);
      await manager.sweepStore();
      expect(fs.readdirSync(storeAbs).sort()).toEqual([queued, held].sort());
    });

    it("a Cancel while the drain waits for the sweep is honoured", async () => {
      gateSweep();
      const s = manager.sweepStore();
      await until(() => sweepCalls === 1);
      let cancelSeen: boolean | null = null;
      deps.drainFn = async (dd) => {
        drainCalls += 1;
        cancelSeen = dd.cancelRequested?.() ?? null;
        return okResult({ status: "cancelled" });
      };
      const d = manager.resumeQueue();
      await new Promise((r) => setTimeout(r, 5));
      manager.cancelDrain();
      releaseSweep();
      await Promise.all([s, d]);
      expect(cancelSeen).toBe(true);
      expect(manager.wasLastDrainCancelled()).toBe(true);
    });
  });
});
