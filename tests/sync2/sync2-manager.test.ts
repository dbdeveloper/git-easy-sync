import WorkerClient from "../../src/worker/worker-client";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault, setMockPlatform } from "../../mock-obsidian";
import { Sync2Manager, Sync2ManagerDeps } from "../../src/sync2/sync2-manager";
import { DrainResult, DrainStatus as DrainOutcome } from "../../src/sync2/drain";
import SyncStore, { PIN_OWNER_COMMIT } from "../../src/sync2/sync-store";
import DrainJournal, { emptyDrainState } from "../../src/sync2/drain-journal";
import { CancelSignal } from "../../src/cancel-signal";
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
import { AuthError, BranchMissingError, CancelledError, RetiredCopyError, IdentityUnverifiedError, NetworkError, PushesRacingError, RateLimitError, PluginDataDamagedError, RepositoryMismatchError, UnknownRepoError } from "../../src/errors";
import BatchClaimer from "../../src/sync2/get-batch";
import { resetRuntimeState } from "../../src/sync2/reset";
import { ATTEMPTED_COMMIT_MARKER } from "../../src/sync2/batch-metafile";
import { readNetworkErrorMark } from "../../src/sync2/network-boundary";
import { claimCurrentCopy, retireThisCopy } from "../../src/sync2/live-drains";
import manifest from "../../manifest.json";

// THE SWITCH shell (Phase 5.5 step 4): the manager is a thin
// composition over drainOnce — these tests pin the SHELL's own
// session-scoped behavior with a FAKE engine (drainFn seam): the R3a
// commit singleton + bell, the H3 drain collapse, the status/latch
// mapping, the vault-step→UI signal derivation, the zero-byte guard,
// and the ≤100 batch slicing. The ENGINE's behavior is pinned by the
// drain suites; the real composition by the integration gate.

// The folders the commit's .gitkeep journal holds — a test's window into
// the manager's private journal (production only marks and takes).
const markedFoldersOf = (m: Sync2Manager): string[] => [
  ...(m as unknown as { folderJournal: { paths(): Iterable<string> } }).folderJournal.paths(),
];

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
  // "Sync configs", read live by the detector as in the plugin.
  let syncConfigsOn: boolean;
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
      syncConfigDir: () => syncConfigsOn,
    });
    syncConfigsOn = true;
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
      writeBatch: async (changes: FileChange[], recorded?: (paths: string[]) => void) => {
        writtenBatches.push(changes);
        return realWriter.writeBatch(changes, recorded);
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
      heldBy: async () => null,
      linkHolding: async () => null,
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

    // Owner, 2026-11-29 (chapter 3): switching the plugin off (or a reload)
    // stops a standalone Commit's scan too. onunload's cancelDrain() reaches
    // only a Sync's commit part, so a [Commit] click's scan in the retired
    // copy went on reading and hashing until its first write was refused.
    // The scan now asks the copy lock itself; the stop is silent, as for
    // Cancel (RetiredCopyError is a CancelledError).
    it("🔑 the copy retired (plugin switched off) during a standalone Commit's scan → it stops at the next file, quietly", async () => {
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
          if (reads === 1) retireThisCopy(); // what onunload does first
        }
        return realRead(p);
      };
      Object.defineProperty(vault, "adapter", { get: () => adapter, configurable: true });
      claimCurrentCopy();
      try {
        await expect(manager.commitOnly()).resolves.toBeUndefined();
      } finally {
        claimCurrentCopy(); // this test file's later tests run as the current copy
      }
      expect(reads).toBe(1); // the scan stopped at the next file
      expect(writtenBatches).toEqual([]);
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

    // The writer reads a change without a fingerprint twice: once to build
    // the entry (before the batch folder exists) and once to store the
    // bytes (the folder in the queue, its claim up). Refusing the SECOND
    // hash is what leaves a claim behind; refusing the first leaves nothing
    // to repair (it stopped pinning the repair when the entries moved ahead
    // of the folder, 1280991 — caught by a review, 2026-11-30).
    const refusingSecondHash = () => {
      let calls = 0;
      const worker = new WorkerClient();
      const realHash = worker.hashGitBlob.bind(worker);
      worker.hashGitBlob = async (b: ArrayBuffer) => {
        if (++calls === 2) throw new CancelledError(); // as the cancel signal does
        return realHash(b);
      };
      return new BatchWriter({
        workerClient: worker,
        vault: vault as never,
        selfPluginId: PLUGIN_ID,
        syncStore: deps.syncStore,
        autoCanonicalize: () => false,
        logger: { info: () => {}, warn: () => {} },
      });
    };

    it("without the repair, the stop below WOULD leave the claim up (the stop lands where the repair is needed)", async () => {
      deps.batchWriter = refusingSecondHash();
      deps.recoverStaleCommitClaims = undefined;
      manager = new Sync2Manager(deps);
      fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(120 * 1024, 7));
      findChangesResult = [{ kind: "added", path: "big.bin", size: 120 * 1024, mtime: 1 }];
      await manager.commitOnly().catch(() => {});
      expect(markersLeft()).toHaveLength(1);
    });

    it("the hash of a NEW file refused mid-write (as the cancel signal does): no claim is left, and the next drain claims the healthy batch at once", async () => {
      deps.batchWriter = refusingSecondHash();
      deps.recoverStaleCommitClaims = () =>
        new BatchClaimer({
          vault: vault as never,
          selfPluginId: PLUGIN_ID,
          syncStore: deps.syncStore,
          logger: { info: () => {}, warn: () => {} },
        }).recoverStaleCommitClaims({ duringSession: true }); // as main.ts wires it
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
    // the drain does NOT start, the Sync ends cancelled. (The faked scan
    // here has no files to stop between; that the real scan stops at its
    // next file is pinned in the H15 block above.)
    it("🔑 Cancel during the Sync's commit part: NO drain, the Sync ends cancelled", async () => {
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

  // Owner, 2026-11-21: the copy of data.json (the last WORKING connection's
  // settings) is written after a drain that ended ok — every drain, so the
  // hook lives in the manager, not in one click handler. A failure to write
  // it never changes how the drain ended.
  describe("🔑 afterSuccessfulDrain — only after a drain that ended ok", () => {
    const withHook = (impl: () => Promise<void> = async () => {}) => {
      let calls = 0;
      (deps as never as { afterSuccessfulDrain: () => Promise<void> }).afterSuccessfulDrain = async () => {
        calls += 1;
        await impl();
      };
      manager = new Sync2Manager(deps);
      return () => calls;
    };

    it("ok → called once", async () => {
      const calls = withHook();
      await manager.resumeQueue();
      expect(calls()).toBe(1);
    });

    it.each([
      ["cancelled", { status: "cancelled" }],
      ["token-expired", { status: "token-expired", authErrorStatus: 401 }],
    ])("%s → not called", async (_label, over) => {
      const calls = withHook();
      drainResult = okResult(over as Partial<DrainResult>);
      await manager.resumeQueue().catch(() => {});
      expect(calls()).toBe(0);
    });

    it("a drain that throws → not called", async () => {
      const calls = withHook();
      deps.drainFn = async () => {
        drainCalls += 1;
        throw new Error("disk full");
      };
      manager = new Sync2Manager(deps);
      await manager.resumeQueue().catch(() => {});
      expect(calls()).toBe(0);
    });

    it("the hook failing leaves the drain ok", async () => {
      withHook(async () => {
        throw new Error("copy write failed");
      });
      expect(await manager.resumeQueue()).toBe("done");
      expect(manager.wasLastDrainFailed()).toBe(false);
    });
  });

  // A Reset closes the History tabs, and closing one releases its cache and
  // asks for a standalone sync_store sweep — which would then run while the
  // Reset wipes .runtime/. Under the Reset's hold no sweep starts.
  it("🔑 no standalone sync_store sweep under a Reset's hold", async () => {
    const sha = "a".repeat(40);
    const blob = path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "sync_store", sha);
    fs.mkdirSync(path.dirname(blob), { recursive: true });
    fs.writeFileSync(blob, "orphan");
    manager.holdForReset();
    await manager.sweepStore();
    expect(fs.existsSync(blob), "untouched under the hold").toBe(true);
    manager.releaseResetHold();
  });

  // Owner, 2026-11-30 (chapter 3): the drain asks "is this path synced?"
  // with the dot-path set read when IT started. A Commit starting during
  // the drain reads the set again; that must not change the drain's.
  it("🔑 the drain keeps its own dot-path set when a Commit starts during it", async () => {
    fs.writeFileSync(path.join(dir, ".gitignore"), "");
    deps.isSyncable = (p, scope) => deps.detector.checkSyncable(p, scope);
    manager = new Sync2Manager(deps);
    // GitHub reports a new file under `.myconfig/`; the drain's discovery
    // keeps only what the drain's set covers.
    deps.client = {
      compare: async () => ({
        status: "ahead",
        files: [{ filename: ".myconfig/a.md", status: "added", sha: "1".repeat(40) }],
      }),
    } as never;
    manager = new Sync2Manager(deps);
    let discovered: string[] | null = null;
    deps.drainFn = async (d) => {
      fs.writeFileSync(path.join(dir, ".gitignore"), "!/.myconfig/\n");
      const commit = await deps.detector.beginScan(); // a Commit starts
      discovered = (await d.discoverChangedFiles("base", "head")).changes.map((c) => c.path);
      deps.detector.endScan(commit);
      return okResult();
    };
    await manager.syncAll();
    expect(discovered).toEqual([]);
  });

  // …and the "Sync configs" read when it started (owner, 2026-11-30,
  // chapter 3): turned back on during the drain, it does not let in a
  // config file the drain began without.
  it("🔑 the drain keeps the \"Sync configs\" it started with", async () => {
    fs.writeFileSync(path.join(dir, ".gitignore"), "");
    syncConfigsOn = false;
    deps.isSyncable = (p, scope) => deps.detector.checkSyncable(p, scope);
    deps.client = {
      compare: async () => ({
        status: "ahead",
        files: [{ filename: `${CONFIG_DIR}/snippets/a.css`, status: "added", sha: "1".repeat(40) }],
      }),
    } as never;
    manager = new Sync2Manager(deps);
    let discovered: string[] | null = null;
    deps.drainFn = async (d) => {
      syncConfigsOn = true; // the person turns it back on
      discovered = (await d.discoverChangedFiles("base", "head")).changes.map((c) => c.path);
      return okResult();
    };
    await manager.resumeQueue();
    expect(discovered).toEqual([]);
  });

  // The two places that hand the manager its "is this path synced?" — the
  // plugin and the integration fixture — pass the operation's set on.
  // Integration never runs main.ts, so its copy is pinned here.
  it.each(["src/main.ts", "tests/integration/scenarios/sync2/helpers.ts"])(
    "🔑 %s hands the operation's dot-path set to checkSyncable",
    (file) => {
      const src = fs.readFileSync(path.join(__dirname, "..", "..", file), "utf8");
      expect(src).toContain("isSyncable: (p, scope) => detector.checkSyncable(p, scope),");
      // The re-ask's question, with the same scope.
      expect(src).toContain("heldBy: (p, scope) => detector.heldBy(p, scope),");
      expect(src).toContain("linkHolding: (p, scope) => detector.linkHolding(p, scope),");
    },
  );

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
    put("a.md", "aaaa\n"); // a line is settled only when the disk holds it (H4)
    const SA = await calculateGitBlobSHA(new TextEncoder().encode("aaaa\n").buffer as ArrayBuffer);
    await appendProgress(vault.adapter as never, SELF, [{ path: "a.md", sha: SA, size: 5 }]);
    let seen: unknown = "not called";
    deps.detector.findChanges = async () => {
      seen = await baselinesRef.get("a.md");
      return [];
    };
    await manager.commitOnly();
    expect(seen).toEqual({ baselineSha: SA, mtime: 0, size: 5 });
    expect(await vault.adapter.exists(progressFilePath(SELF))).toBe(false);
  });

  it("§II.19: a commit pass does NOT replay while a drain runs (that drain is appending to the log)", async () => {
    const SELF = `${CONFIG_DIR}/plugins/${PLUGIN_ID}`;
    put("a.md", "aaaa\n"); // a line is settled only when the disk holds it (H4)
    const SA = await calculateGitBlobSHA(new TextEncoder().encode("aaaa\n").buffer as ArrayBuffer);
    await appendProgress(vault.adapter as never, SELF, [{ path: "a.md", sha: SA, size: 5 }]);
    deps.detector.findChanges = async () => [];
    (manager as unknown as { running: boolean }).running = true;
    await manager.commitOnly();
    (manager as unknown as { running: boolean }).running = false;
    expect(await vault.adapter.exists(progressFilePath(SELF))).toBe(true);
    expect(await baselinesRef.get("a.md")).toBeUndefined();
  });

  it("§II.19: a drain starting while a commit-pass replay is in flight WAITS for it (no append racing the delete)", async () => {
    const SELF = `${CONFIG_DIR}/plugins/${PLUGIN_ID}`;
    put("a.md", "aaaa\n"); // a line is settled only when the disk holds it (H4)
    const SA = await calculateGitBlobSHA(new TextEncoder().encode("aaaa\n").buffer as ArrayBuffer);
    await appendProgress(vault.adapter as never, SELF, [{ path: "a.md", sha: SA, size: 5 }]);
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
      { kind: "deleted", path: "gone.md" },
    ];
    put("a.md", "a");
    put("b.md", "b");
    deps.detector.findChanges = async (hooks) => {
      hooks?.onPlan?.({ checks: 2, checkBytes: 2, deletions: 1 });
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

  // The one-file Commit says why it did not commit a file (docs/tasks/LINKS.md
  // Р23): a .gitignore rule, the file being a link, or a link above it. The
  // rules are asked first — a path they exclude is "ignored" even behind a link.
  describe("🔑 a single-file commit says why a file is not committed", () => {
    let ext: string;
    beforeEach(() => {
      ext = fs.realpathSync(mkdtempSync(path.join(tmpdir(), "mgr-commitfile-ext-")));
      fs.writeFileSync(path.join(ext, "x.md"), "x");
      fs.mkdirSync(path.join(dir, "Notes"), { recursive: true });
    });
    afterEach(() => fs.rmSync(ext, { recursive: true, force: true }));

    it("a .gitignore rule → ignored", async () => {
      put(".gitignore", "/secret.md\n");
      put("secret.md", "s");
      expect(await manager.commitFile("secret.md")).toEqual({ kind: "ignored" });
    });
    it("a note behind a folder link → behind-link", async () => {
      fs.symlinkSync(ext, path.join(dir, "Notes/ext"));
      expect(await manager.commitFile("Notes/ext/x.md")).toEqual({ kind: "behind-link" });
    });
    it("a note that is itself a link — live or dead → link", async () => {
      fs.symlinkSync(path.join(ext, "x.md"), path.join(dir, "Notes/l.md"));
      fs.symlinkSync(path.join(dir, "nowhere.md"), path.join(dir, "Notes/dead.md"));
      expect(await manager.commitFile("Notes/l.md")).toEqual({ kind: "link" });
      expect(await manager.commitFile("Notes/dead.md")).toEqual({ kind: "link" });
    });
    it("a rule beats the link → ignored", async () => {
      put(".gitignore", "/Notes/ext/\n");
      fs.symlinkSync(ext, path.join(dir, "Notes/ext"));
      expect(await manager.commitFile("Notes/ext/x.md")).toEqual({ kind: "ignored" });
    });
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

    // Leave a batch in the queue, then commit with nothing to find. (The
    // file must be there: a change whose file is gone makes no batch.)
    fs.writeFileSync(path.join(dir, "queued.md"), "q\n");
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

  // Owner, 2026-11-29 (chapter 3): a file found changed but gone before the
  // writer read it is not sent — and is not counted either.
  describe("🔑 'Committed N files' counts what was really written", () => {
    // The shell's writer folds nothing; this one is the real writer whole.
    const realWriterFor = () =>
      new BatchWriter({
        workerClient: new WorkerClient(),
        vault: vault as never,
        selfPluginId: PLUGIN_ID,
        syncStore: deps.syncStore,
        autoCanonicalize: () => false,
        logger: { info: () => {}, warn: () => {} },
      });

    it("a file gone before the writer read it is not counted", async () => {
      fs.writeFileSync(path.join(dir, "here.md"), "here\n");
      findChangesResult = [modified("here.md"), modified("gone.md")];
      await manager.commitOnly();
      expect(notices.committed).toEqual([1]);
    });

    it("the log's 'committed' line lists what was written, as the count says", async () => {
      const infos: Array<[string, unknown]> = [];
      deps.logger = { info: (m: string, d?: unknown) => infos.push([m, d]), warn: () => {}, error: () => {} };
      manager = new Sync2Manager(deps);
      fs.writeFileSync(path.join(dir, "here.md"), "here\n");
      findChangesResult = [modified("here.md"), modified("gone.md")];
      await manager.commitOnly();
      expect(infos.find(([m]) => m === "Sync2 commit pass: committed")?.[1]).toEqual({
        count: 1,
        changes: ["modified here.md"],
      });
    });

    it("every file gone → 'Nothing to commit', and no batch waits to be sent", async () => {
      findChangesResult = [modified("gone.md")];
      await manager.commitOnly();
      expect(notices.committed).toEqual([]);
      expect(notices.noChanges).toBe(1);
      expect(await manager.queueDepth()).toBe(0);
    });

    // The batch was already in the queue when its only file was dropped
    // (edited again between the writer's two reads): it leaves the queue at
    // once, so nothing waits to be sent and the badge shows nothing.
    it("every file edited again between the writer's two reads → 'Nothing to commit', and no batch waits to be sent", async () => {
      fs.writeFileSync(path.join(dir, "hot.md"), "pass1\n");
      let reads = 0;
      const real = vault.adapter as unknown as { readBinary: (p: string) => Promise<ArrayBuffer> };
      const editedBetweenReads = {
        configDir: vault.configDir,
        adapter: {
          ...real,
          readBinary: async (p: string) =>
            p === "hot.md" && ++reads === 2 ? (new TextEncoder().encode("edited again\n").buffer as ArrayBuffer) : real.readBinary(p),
        },
      };
      deps.batchWriter = new BatchWriter({
        workerClient: new WorkerClient(),
        vault: editedBetweenReads as never,
        selfPluginId: PLUGIN_ID,
        syncStore: deps.syncStore,
        autoCanonicalize: () => false,
        logger: { info: () => {}, warn: () => {} },
      });
      manager = new Sync2Manager(deps);
      findChangesResult = [modified("hot.md")];
      await manager.commitOnly();
      expect(reads).toBe(2);
      expect(notices.committed).toEqual([]);
      expect(notices.noChanges).toBe(1);
      expect(await manager.queueDepth()).toBe(0);
    });

    // 'Consolidate commits' on: the fold replaces the batch's only file and
    // drops it, so the batch an EARLIER Commit made leaves the queue — the
    // badge is told 0 at once (it reads what the Commit reports), and the
    // file is recorded by the next Commit.
    it("'Consolidate commits' on: a fold that empties the last batch → the badge is told 0", async () => {
      deps.accumulateOfflineSyncs = () => true;
      const depths: number[] = [];
      deps.onQueueDepthChanged = (d) => depths.push(d);
      deps.batchWriter = realWriterFor();
      manager = new Sync2Manager(deps);
      fs.writeFileSync(path.join(dir, "hot.md"), "v1\n");
      findChangesResult = [modified("hot.md")];
      await manager.commitOnly();
      expect(depths).toEqual([1]);

      fs.writeFileSync(path.join(dir, "hot.md"), "v2\n");
      let reads = 0;
      const real = vault.adapter as unknown as { readBinary: (p: string) => Promise<ArrayBuffer> };
      deps.batchWriter = new BatchWriter({
        workerClient: new WorkerClient(),
        vault: {
          configDir: vault.configDir,
          adapter: {
            ...real,
            readBinary: async (p: string) =>
              p === "hot.md" && ++reads === 2 ? (new TextEncoder().encode("edited again\n").buffer as ArrayBuffer) : real.readBinary(p),
          },
        } as never,
        selfPluginId: PLUGIN_ID,
        syncStore: deps.syncStore,
        autoCanonicalize: () => false,
        logger: { info: () => {}, warn: () => {} },
      });
      manager = new Sync2Manager(deps);
      await manager.commitOnly();
      expect(notices.committed).toEqual([1]);
      expect(notices.noChanges).toBe(1);
      expect(depths).toEqual([1, 0]);
    });

    // Owner, 2026-11-30: the drain removes a SENT batch in one step. Obsidian's
    // desktop rmdir (fs.rm) takes a folder apart entry by entry; at queue
    // length 1 a Commit's fold could claim the batch in between — `.attempted`
    // already gone, meta.json still there — and its changes vanished with
    // the folder. `entryByEntry` removes as fs.rm does, in either order, and
    // runs the Commit after the first entry goes.
    it.each([
      ["the drain's claim first", [".attempted", "meta.json"]],
      ["the list first", ["meta.json", ".attempted"]],
    ] as const)("🔑 a Commit's fold while the drain removes a sent batch (%s) → its file waits in the queue", async (_n, order) => {
      deps.accumulateOfflineSyncs = () => true;
      deps.batchWriter = realWriterFor();
      manager = new Sync2Manager(deps);
      fs.writeFileSync(path.join(dir, "sent.md"), "sent\n");
      findChangesResult = [modified("sent.md")];
      await manager.commitOnly();
      const q = path.join(dir, ".obsidian/plugins", PLUGIN_ID, ".runtime/push-queue");
      const [id] = fs.readdirSync(q);
      fs.writeFileSync(path.join(q, id, ".attempted"), ""); // the drain claimed and sent it

      fs.writeFileSync(path.join(dir, "late.md"), "late\n");
      findChangesResult = [modified("late.md")];
      let commitDuringRemoval: Promise<void> | null = null;
      const real = vault.adapter as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const entryByEntry = async (p: string) => {
        const abs = path.join(dir, p);
        const names: string[] = [...order].filter((n) => fs.existsSync(path.join(abs, n)));
        for (const n of fs.readdirSync(abs)) if (!names.includes(n)) names.push(n);
        for (const [i, n] of names.entries()) {
          fs.rmSync(path.join(abs, n), { recursive: true, force: true });
          if (i === 0 && commitDuringRemoval === null) {
            commitDuringRemoval = manager.commitOnly();
            await commitDuringRemoval;
          }
        }
        fs.rmdirSync(abs); // ENOTEMPTY when the fold wrote into it
      };
      const strictRmdir = { ...real, rmdir: (p: unknown) => entryByEntry(String(p)) };
      Object.defineProperty(vault, "adapter", { get: () => strictRmdir, configurable: true });

      const built = (manager as unknown as { buildDeps(): { removeBatchDir(d: string): Promise<void> } }).buildDeps();
      await built.removeBatchDir(`.obsidian/plugins/${PLUGIN_ID}/.runtime/push-queue/${id}`);
      expect(commitDuringRemoval).not.toBeNull(); // the Commit really ran in the middle

      const left = fs.existsSync(q) ? fs.readdirSync(q) : [];
      const queuedPaths = left.flatMap((b) =>
        (JSON.parse(fs.readFileSync(path.join(q, b, "meta.json"), "utf8")) as { entries: Array<{ path: string }> }).entries.map((e) => e.path),
      );
      expect(queuedPaths).toEqual(["late.md"]);
    });

    it("'Consolidate commits' on: the fold counts only its own files that made it in", async () => {
      deps.accumulateOfflineSyncs = () => true;
      deps.batchWriter = realWriterFor();
      manager = new Sync2Manager(deps);
      fs.writeFileSync(path.join(dir, "first.md"), "1\n");
      findChangesResult = [modified("first.md")];
      await manager.commitOnly();
      fs.writeFileSync(path.join(dir, "here.md"), "here\n");
      findChangesResult = [modified("here.md"), modified("gone.md")];
      await manager.commitOnly();
      expect(notices.committed).toEqual([1, 1]);
      expect(await manager.queueDepth()).toBe(1);
    });

    // Owner, 2026-11-30 (chapter 3): a stop asked for after the scan — here
    // a Reset's hold — is honoured before the fold too, not only between new
    // batches. The batch an earlier Commit wrote is left exactly as it was.
    it("🔑 'Consolidate commits' on: a stop asked for after the scan leaves the last batch untouched", async () => {
      deps.accumulateOfflineSyncs = () => true;
      deps.batchWriter = realWriterFor();
      manager = new Sync2Manager(deps);
      fs.writeFileSync(path.join(dir, "first.md"), "1\n");
      findChangesResult = [modified("first.md")];
      await manager.commitOnly();
      const q = path.join(dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "push-queue");
      const queueView = (): Record<string, string> => {
        const out: Record<string, string> = {};
        const walk = (d: string): void => {
          for (const n of fs.readdirSync(d)) {
            const p = path.join(d, n);
            if (fs.statSync(p).isDirectory()) walk(p);
            else out[path.relative(q, p)] = fs.readFileSync(p, "utf8");
          }
        };
        walk(q);
        return out;
      };
      const before = queueView();
      expect(Object.keys(before).length).toBeGreaterThan(0);

      fs.writeFileSync(path.join(dir, "late.md"), "late\n");
      deps.detector.findChanges = async () => {
        manager.holdForReset(); // the stop arrives as the scan ends
        return [modified("late.md")];
      };
      await manager.commitOnly();
      manager.releaseResetHold();

      expect(queueView()).toEqual(before);
      expect(notices.committed).toEqual([1]);
    });
  });

  // Owner, 2026-11-17 (variant "в"): the device records or changes which
  // repository it syncs with ONLY after GitHub confirmed the repository
  // exists. Until then nothing is recorded and nothing is wiped.
  describe("the repository must be confirmed before it is recorded", () => {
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

    it("🔑 first sync of a fresh install, no network → 'initial commit', nothing recorded", async () => {
      switchTo("repo-B");
      answer(new NetworkError("Failed to fetch"));
      const err = await manager.commitOnly().catch((e) => e);
      expect((err as IdentityUnverifiedError).what).toBe("initial commit");
      expect(hotMetaRef.getRemoteIdentity()).toBeNull();
    });

    it("🔑 first Sync, no such repository → UnknownRepoError, nothing recorded, the red-icon mark names the repo", async () => {
      switchTo("repo-B");
      answer(false);
      const err = await manager.syncAll().catch((e) => e);
      expect(err).toBeInstanceOf(UnknownRepoError);
      expect(asked).toEqual([true]); // a Sync retries as usual
      expect(hotMetaRef.getRemoteIdentity()).toBeNull();
      const mark = await readNetworkErrorMark(vault as never, PLUGIN_ID);
      expect(mark?.kind).toBe("unknown-repo");
      expect(mark?.message).toBe("me/repo-B");
    });

    it("first Sync, no network → the ordinary network failure (NetworkError + mark), nothing recorded", async () => {
      switchTo("repo-B");
      answer(new NetworkError("Failed to fetch"));
      const err = await manager.syncAll().catch((e) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect((await readNetworkErrorMark(vault as never, PLUGIN_ID))?.kind).toBe("network");
      expect(hotMetaRef.getRemoteIdentity()).toBeNull();
    });

    it("🔑 first Sync, confirmed (200) → the repository is recorded", async () => {
      switchTo("repo-B");
      answer(true);
      await manager.syncAll();
      expect(hotMetaRef.getRemoteIdentity()).toEqual({ owner: "me", repo: "repo-B", branch: "main" });
    });

    it("the same gate guards a drain-only run", async () => {
      switchTo("repo-B");
      answer(false);
      const err = await manager.resumeQueue().catch((e) => e);
      expect(err).toBeInstanceOf(UnknownRepoError);
      expect(hotMetaRef.getRemoteIdentity()).toBeNull();
    });

    // Owner, 2026-11-21: no change of owner / repository / branch on the
    // fly. The plugin hands the check the RECORD (engine-connection.ts); a
    // person's change is the "Repository settings changed" window's
    // question, whose Reset clears the record. Handed another repository,
    // the manager refuses and changes NOTHING — every Sync, Commit and drain
    // alike, before a scan, a drain or a request. What once went wrong when
    // it switched on the spot (a wipe under a running drain; repo A's
    // baselines, progress lines, journal or held plugin updates reaching
    // repo B) cannot start here.
    describe("🔑 another repository than the recorded one is refused — never a switch", () => {
      const SELF = `${CONFIG_DIR}/plugins/${PLUGIN_ID}`;
      const seedRepoA = async () => {
        await onRepoA();
        await hotMetaRef.update({
          heldPluginUpdates: {
            "some-plugin": { minAppVersion: "99.0.0", heldVersion: "2.0.0", baselines: [] },
          },
        });
        await appendProgress(vault.adapter as never, SELF, [{ path: "a.md", sha: "sha-a-from-repo-A", size: 1 }]);
        const journal = (deps as unknown as { journal: DrainJournal }).journal;
        await journal.persist(emptyDrainState());
        return journal;
      };
      it.each([
        ["Sync", () => manager.syncAll()],
        ["Commit", () => manager.commitOnly()],
        ["a standalone drain", () => manager.resumeQueue()],
      ] as const)("%s", async (_label, run) => {
        const journal = await seedRepoA();
        switchTo("repo-B");
        answer(true);
        let reached = "";
        deps.detector.findChanges = async () => {
          reached += "scan;";
          return [];
        };
        deps.drainFn = async () => {
          reached += "drain;";
          return okResult();
        };
        const err = await run().catch((e) => e);
        expect(err).toBeInstanceOf(RepositoryMismatchError);
        expect(reached).toBe("");
        expect(asked, "GitHub is not even asked").toEqual([]);
        await untouched();
        expect(hotMetaRef.getHeldPluginUpdates()).toHaveProperty("some-plugin");
        expect(await vault.adapter.exists(progressFilePath(SELF))).toBe(true);
        expect(await journal.load()).not.toBeNull();
      });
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

  // Owner, 2026-11-23 (chapter 6): nothing recorded but the vault holds sync
  // state (baselines, a journal, a queued batch) — both hot slots were lost.
  // In normal operation and after a kill the plugin does not get there by
  // itself (a power loss or something outside it can); nothing in .runtime/ can be
  // trusted then, the settings neither: refused before GitHub is asked,
  // whatever the fields say, and the way out is a Reset. Taking the fields
  // ran the old repository's state against whatever they named (probed
  // 2026-11-22: a branch B recorded over branch A's baselines, the vault
  // lost the files B lacks).
  describe("🔑 plugin data damaged: sync state on disk, no repository recorded", () => {
    type Deps = {
      remoteIdentity: () => unknown;
      repoExists?: () => Promise<boolean>;
    };
    let asked: number;
    let drained: boolean;
    const seed = async (what: "baselines" | "journal" | "queue" | "progress log") => {
      if (what === "progress log") {
        // A pull-only first drain killed mid-way leaves only this: no
        // journal (nothing pushed), no baselines yet (written at the end).
        await appendProgress(vault.adapter as never, `${CONFIG_DIR}/plugins/${PLUGIN_ID}`, [{ path: "a.md", sha: "sa", size: 5 }]);
      } else if (what === "baselines") {
        await baselinesRef.setMany([
          { path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 },
          { path: "b.md", baselineSha: "sha-b", mtime: 0, size: 1 },
        ]);
      } else if (what === "journal") {
        await (deps as unknown as { journal: DrainJournal }).journal.persist(emptyDrainState());
      } else {
        findChangesResult = [modified("q.md")];
        put("q.md", "q");
        (deps as never as Deps).remoteIdentity = () => ({ owner: "me", repo: "repo-A", branch: "main" });
        (deps as never as Deps).repoExists = async () => true;
        await manager.commitOnly(); // a batch built for repo A …
        await hotMetaRef.update({ remoteIdentity: null }); // … then the record is lost
        findChangesResult = [];
      }
      expect(hotMetaRef.getRemoteIdentity()).toBeNull();
      asked = 0;
      drained = false;
      const d = deps as never as Deps;
      d.remoteIdentity = () => ({ owner: "me", repo: "repo-A", branch: "main" });
      d.repoExists = async () => {
        asked += 1;
        return true;
      };
      deps.drainFn = async () => {
        drained = true;
        return okResult();
      };
      manager = new Sync2Manager(deps);
    };

    it.each(["baselines", "journal", "queue", "progress log"] as const)(
      "%s left → damaged; Sync and Commit refused before GitHub is asked; nothing recorded, nothing touched",
      async (what) => {
        await seed(what);
        expect(await manager.isDataDamaged()).toBe(true);
        for (const run of [() => manager.syncAll(), () => manager.commitOnly()]) {
          const err = await run().catch((e) => e);
          expect(err).toBeInstanceOf(PluginDataDamagedError);
          expect(err.message).toBe("Plugin data damaged. Please open Settings and press [Reset] to recreate all needed data.");
        }
        expect(asked).toBe(0);
        expect(drained).toBe(false);
        expect(hotMetaRef.getRemoteIdentity()).toBeNull();
        if (what === "baselines") expect((await baselinesRef.allPaths()).sort()).toEqual(["a.md", "b.md"]);
      },
    );

    it("no state at all (a fresh install, after a Reset) → not damaged, recorded as before", async () => {
      (deps as never as Deps).remoteIdentity = () => ({ owner: "me", repo: "repo-A", branch: "main" });
      (deps as never as Deps).repoExists = async () => true;
      manager = new Sync2Manager(deps);
      expect(await manager.isDataDamaged()).toBe(false);
      await manager.syncAll();
      expect(hotMetaRef.getRemoteIdentity()).toEqual({ owner: "me", repo: "repo-A", branch: "main" });
    });

    it("a repository recorded → never damaged, the state is not even read", async () => {
      await hotMetaRef.update({ remoteIdentity: { owner: "me", repo: "repo-A", branch: "main" } });
      await baselinesRef.setMany([{ path: "a.md", baselineSha: "sha-a", mtime: 0, size: 1 }]);
      manager = new Sync2Manager(deps);
      (manager as unknown as { hasRepoState: () => Promise<boolean> }).hasRepoState = async () => {
        throw new Error("read");
      };
      expect(await manager.isDataDamaged()).toBe(false);
    });
  });

  // Owner, 2026-11-24 (chapter 6 H13): a NEW plugin instance's start-up
  // must see an older instance's drain still stopping (live-drains.ts).
  it("🔑 a drain is counted in the live-drain count while it runs — and uncounted after, even when it throws", async () => {
    const { drainsInFlight } = await import("../../src/sync2/live-drains");
    let seen = -1;
    deps.drainFn = async () => {
      seen = drainsInFlight();
      return okResult();
    };
    manager = new Sync2Manager(deps);
    await manager.resumeQueue();
    expect(seen).toBe(1);
    expect(drainsInFlight()).toBe(0);
    deps.drainFn = async () => {
      seen = drainsInFlight();
      throw new Error("boom");
    };
    manager = new Sync2Manager(deps);
    await manager.resumeQueue().catch(() => {});
    expect(seen).toBe(1);
    expect(drainsInFlight()).toBe(0);
  });

  // Chapter 6, two plugin copies (owner, 2026-11-27): a retired copy's write
  // is refused with RetiredCopyError (a CancelledError) wherever the drain
  // happens to be — often a step that returns no status, so it leaves the
  // drain as an exception. That is a stop, like "Cancel sync": the commit
  // pass already treats it so; the drain recorded it as a FAILED sync.
  it.each([
    ["Cancel reaching a step without a status", () => new CancelledError()],
    ["a retired plugin copy's refused write", () => new RetiredCopyError()],
  ] as const)("🔑 a stop thrown out of the drain (%s) ends it as cancelled, not failed", async (_n, make) => {
    deps.drainFn = async () => {
      throw make();
    };
    manager = new Sync2Manager(deps);
    await expect(manager.resumeQueue()).resolves.not.toThrow();
    expect(manager.wasLastDrainCancelled()).toBe(true);
    expect(manager.wasLastDrainFailed()).toBe(false);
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

  it("🔑 §II.16: the progress snapshot is cleared at the SYNC start, not at the drain start", async () => {
    // FIELD REPORT 2026-10-03 — the owner glimpsed "258" in the notice
    // on a sync that did nothing, and said it confused them. The log
    // showed the engine idle: `nothing to commit`, every counter zero.
    // The numbers were the PREVIOUS run's, painted by the notice.
    //
    // ⚠️ THE EXISTING RESET IS IN THE WRONG PLACE, and the test above
    // cannot see it: the snapshot is cleared when the DRAIN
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
    // Real folders: a sent batch leaves the queue by a rename (owner,
    // 2026-11-30), which needs the folder to be there.
    fs.mkdirSync(path.join(dir, "queue/b1"), { recursive: true });
    fs.mkdirSync(path.join(dir, "queue/b2"), { recursive: true });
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
    // The full pass with a REAL scan: the rename happens on the list the
    // scan makes (owner, 2026-11-29, chapter 3), so a faked findChanges
    // would hide it.
    const wireFullScan = () => {
      deps.detector = new ChangeDetector({
        vault: vault as never,
        hotMeta: hotMetaRef,
        baselines: baselinesRef,
        gi: new GI(dir),
        configDir: CONFIG_DIR,
        selfPluginId: PLUGIN_ID,
        vaultRoot: dir,
        syncConfigDir: () => true,
      });
      wire();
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

    // Owner, 2026-11-30 (option б): a forbidden char in a FOLDER's name. The
    // test's rename is a plain fs rename, which — like Obsidian's (read from
    // its 1.14.5 code) — makes no folder. Only the files that sync move, into
    // the safe folder made for them; a file .gitignore keeps out stays under
    // the rule that names it, and the old folder goes only once it is empty.
    const committed = () => writtenBatches.flat().map((c) => c.path).filter((p) => p !== ".gitignore").sort();
    it("🔑 a folder with a forbidden name: its synced files move into the safe folder, the emptied old folder goes", async () => {
      wireFullScan();
      put("Проєкти [2024]/a.md", "a");
      put("Проєкти [2024]/sub/b.md", "b");
      await manager.commitOnly();
      expect(fs.readFileSync(path.join(dir, "Проєкти ［2024］/a.md"), "utf8")).toBe("a");
      expect(fs.readFileSync(path.join(dir, "Проєкти ［2024］/sub/b.md"), "utf8")).toBe("b");
      expect(fs.existsSync(path.join(dir, "Проєкти [2024]"))).toBe(false);
      expect(committed()).toEqual(["Проєкти ［2024］/a.md", "Проєкти ［2024］/sub/b.md"]);
    });

    it("🔑 … a link left in the old folder keeps it: the synced files move, the link and its folder stay", async () => {
      // Obsidian's own listing fails on a dead link, and the look before
      // the removal then failed the whole Commit.
      wireFullScan();
      put("Проєкти [2024]/a.md", "a");
      fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "Проєкти [2024]/dead"));
      await manager.commitOnly();
      expect(fs.readFileSync(path.join(dir, "Проєкти ［2024］/a.md"), "utf8")).toBe("a");
      expect(fs.lstatSync(path.join(dir, "Проєкти [2024]/dead")).isSymbolicLink()).toBe(true);
      expect(committed()).toEqual(["Проєкти ［2024］/a.md"]);
    });

    it("🔑 … in the settings folder, a followed link with a forbidden name: its synced files move, the link stays (removed only as a link)", async () => {
      // In the settings folder a link to a folder outside the vault counts
      // as the vault's own folder (link-check.ts), so its files move like
      // any others — but the emptied "folder" is a link (LINKS Б5).
      wireFullScan();
      const ext = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "mgr-ext-")));
      try {
        fs.writeFileSync(path.join(ext, "a.css"), "a");
        fs.mkdirSync(path.join(dir, CONFIG_DIR), { recursive: true });
        fs.symlinkSync(ext, path.join(dir, CONFIG_DIR, "snippets [old]"));
        await manager.commitOnly();
        expect(fs.readFileSync(path.join(dir, CONFIG_DIR, "snippets ［old］/a.css"), "utf8")).toBe("a");
        expect(fs.lstatSync(path.join(dir, CONFIG_DIR, "snippets [old]")).isSymbolicLink()).toBe(true);
        expect(fs.statSync(ext).isDirectory()).toBe(true);
      } finally {
        fs.rmSync(ext, { recursive: true, force: true });
      }
    });

    it("🔑 … a file .gitignore keeps out of sync stays where it is, and so does its folder", async () => {
      wireFullScan();
      put(".gitignore", "secret.md\n");
      put("Проєкти [2024]/a.md", "a");
      put("Проєкти [2024]/secret.md", "s");
      await manager.commitOnly();
      expect(fs.existsSync(path.join(dir, "Проєкти ［2024］/a.md"))).toBe(true);
      expect(fs.readFileSync(path.join(dir, "Проєкти [2024]/secret.md"), "utf8")).toBe("s");
      expect(committed()).toEqual(["Проєкти ［2024］/a.md"]);
    });

    it("… and on the one-file path: the active file moves, the rest of its folder waits", async () => {
      wire();
      put("Проєкти [2024]/a.md", "a");
      put("Проєкти [2024]/b.md", "b");
      await manager.commitFile("Проєкти [2024]/a.md");
      expect(renames).toEqual([["Проєкти [2024]/a.md", "Проєкти ［2024］/a.md"]]);
      expect(fs.existsSync(path.join(dir, "Проєкти [2024]/b.md"))).toBe(true);
      expect(committed()).toEqual(["Проєкти ［2024］/a.md"]);
    });

    it("the full pass uses the same rule (a taken safe name → \" (2)\", not a skip)", async () => {
      wireFullScan();
      put("c:d.md", "x");
      put("c꞉d.md", "already here");
      await manager.commitOnly();
      expect(renames).toEqual([["c:d.md", "c꞉d (2).md"]]);
    });

    // Owner, 2026-11-29 (chapter 3): only a file the Commit records is
    // renamed. The full pass walked every file Obsidian lists — a file
    // .gitignore keeps out of sync was renamed too (and Obsidian rewrote the
    // links to it), though it never travels.
    it("🔑 the full pass leaves a file .gitignore keeps out of sync under its own name", async () => {
      wireFullScan();
      put(".gitignore", "private/\n");
      put("private/a:b.md", "x");
      put("c:d.md", "x");
      await manager.commitOnly();
      expect(renames).toEqual([["c:d.md", "c꞉d.md"]]);
    });

    // Owner, 2026-11-29 (chapter 3, «1 - так»): a synced dot-path is renamed
    // too. Obsidian's link-aware rename cannot reach it (it indexes no path
    // with a segment starting with "."), so the engine renames it plainly;
    // and it was never on the list the old pass walked (Obsidian's index).
    it("🔑 the full pass renames a synced dot-path too, plainly — and commits the safe name", async () => {
      wireFullScan();
      put(".obsidian/snippets/my#style.css", "body {}\n");
      await manager.commitOnly();
      expect(fs.existsSync(path.join(dir, ".obsidian/snippets/my＃style.css"))).toBe(true);
      expect(fs.existsSync(path.join(dir, ".obsidian/snippets/my#style.css"))).toBe(false);
      expect(renames).toEqual([]); // not through Obsidian's rename
      const paths = writtenBatches.flat().map((c) => c.path);
      expect(paths).toContain(".obsidian/snippets/my＃style.css");
      expect(paths).not.toContain(".obsidian/snippets/my#style.css");
    });

    // A phone's rename throws when the target exists (Capacitor); the
    // engine renames a dot-path only to a FREE name, so it never meets one.
    it("on a phone's rename semantics, a dot-path whose safe name is taken goes to \" (2)\"", async () => {
      setMockPlatform("mobile");
      try {
        wireFullScan();
        put(".obsidian/snippets/my#style.css", "body {}\n");
        put(".obsidian/snippets/my＃style.css", "already here\n");
        await manager.commitOnly();
        expect(fs.readFileSync(path.join(dir, ".obsidian/snippets/my＃style (2).css"), "utf8")).toBe("body {}\n");
        expect(fs.readFileSync(path.join(dir, ".obsidian/snippets/my＃style.css"), "utf8")).toBe("already here\n");
        expect(fs.existsSync(path.join(dir, ".obsidian/snippets/my#style.css"))).toBe(false);
      } finally {
        setMockPlatform("desktop");
      }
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

    // Obsidian's index lists a folder link to outside the vault and every
    // folder behind it (mock-obsidian-platform pins it). The phase never
    // writes through a link, and a record behind one is held — kept, never
    // sent as deleted: it describes what GitHub still has (LINKS.md Б1б).
    const outsideDir = (): string => fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "mgr-gitkeep-ext-")));
    it("🔑 a link to a folder outside the vault: no .gitkeep is written through it", async () => {
      withLog();
      const ext = outsideDir();
      try {
        fs.mkdirSync(path.join(ext, "sub"));
        mkdir("notes");
        fs.symlinkSync(ext, path.join(dir, "notes/ext"));
        manager.markFolder("notes");
        await manager.commitOnly();
        expect(fs.existsSync(path.join(ext, ".gitkeep"))).toBe(false);
        expect(fs.existsSync(path.join(ext, "sub/.gitkeep"))).toBe(false);
        expect(batchPaths()).toEqual(["added notes/.gitkeep"]);
      } finally {
        fs.rmSync(ext, { recursive: true, force: true });
      }
    });

    it("🔑 a recorded .gitkeep now behind a link — live or dead — is held: kept, never deleted or sent", async () => {
      withLog();
      const ext = outsideDir();
      try {
        mkdir("notes");
        fs.symlinkSync(ext, path.join(dir, "notes/ext"));
        fs.symlinkSync(path.join(dir, "nowhere"), path.join(dir, "notes/dead"));
        await baselinesRef.setMany([
          { path: "notes/ext/.gitkeep", baselineSha: "1111111111111111111111111111111111111111", mtime: 1, size: 1 },
          { path: "notes/dead/.gitkeep", baselineSha: EMPTY, mtime: 1, size: 0 },
        ]);
        manager.markFolder("notes");
        await manager.commitOnly();
        expect(fs.existsSync(path.join(ext, ".gitkeep"))).toBe(false);
        expect(batchPaths()).toEqual(["added notes/.gitkeep"]);
        expect(await baselinesRef.get("notes/ext/.gitkeep")).toBeTruthy();
        expect(await baselinesRef.get("notes/dead/.gitkeep")).toBeTruthy();
      } finally {
        fs.rmSync(ext, { recursive: true, force: true });
      }
    });

    it("🔑 a held .gitkeep record, then the link removed and nothing put back: its deletion is recorded", async () => {
      withLog();
      const ext = outsideDir();
      try {
        mkdir("notes");
        fs.symlinkSync(ext, path.join(dir, "notes/ext"));
        await baselinesRef.setMany([{ path: "notes/ext/.gitkeep", baselineSha: EMPTY, mtime: 1, size: 0 }]);
        manager.markFolder("notes");
        await manager.commitOnly();
        expect(batchPaths()).toEqual(["added notes/.gitkeep"]);
        fs.unlinkSync(path.join(dir, "notes/ext"));
        manager.markFolder("notes");
        await manager.commitOnly();
        expect(batchPaths()).toContain("deleted notes/ext/.gitkeep");
      } finally {
        fs.rmSync(ext, { recursive: true, force: true });
      }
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
      expect(markedFoldersOf(manager)).toEqual(["ghost"]);
    });

    it("🔑 I21: the journal is emptied by a written commit and put back by a failed one", async () => {
      withLog();
      mkdir("a");
      manager.markFolder("a");
      await manager.commitOnly();
      expect(markedFoldersOf(manager)).toEqual([]);

      mkdir("b");
      manager.markFolder("b");
      const w = deps.batchWriter as unknown as { writeBatch: (c: FileChange[]) => Promise<string | null> };
      w.writeBatch = async () => {
        throw new Error("disk full");
      };
      await expect(manager.commitOnly()).rejects.toThrow("disk full");
      expect(markedFoldersOf(manager)).toEqual(["b"]);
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
      expect(markedFoldersOf(manager)).toEqual(["notes"]); // looked at again next time
    });

    it("I4 wiring: the drain's reader marks into THIS manager's journal (buildDeps → buildDrainDeps → reader)", async () => {
      const built = (manager as unknown as { buildDeps(): { vaultFiles: { write(p: string, b: ArrayBuffer): Promise<void> } } }).buildDeps();
      await built.vaultFiles.write("notes/.gitkeep", new TextEncoder().encode("junk").buffer as ArrayBuffer);
      expect(markedFoldersOf(manager)).toEqual(["notes"]);
    });

    it("a one-file commit (Commit active file) leaves the journal alone", async () => {
      withLog();
      mkdir("n");
      put("a.md", "x");
      manager.markFolder("n");
      await manager.commitFile("a.md").catch(() => {});
      expect(markedFoldersOf(manager)).toEqual(["n"]);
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
