import WorkerClient from "../../src/worker/worker-client";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault, setMockPlatform } from "../../mock-obsidian";
import SyncStore from "../../src/sync2/sync-store";
import BatchWriter from "../../src/sync2/batch-writer";
import BatchClaimer from "../../src/sync2/get-batch";
import {
  ATTEMPTED_COMMIT_MARKER,
  ATTEMPTED_MARKER,
  BATCH_META_FILE,
  BatchMetafile,
  parseBatchMetafile,
} from "../../src/sync2/batch-metafile";
import { calculateGitBlobSHA } from "../../src/utils";
import { buildQueueShaIndex, collectQueueReferencedShas } from "../../src/sync2/queue-sha-index";
import { FileChange } from "../../src/sync2/types";

// Phase 2 group B — the COMMIT side of the new batch format
// (MASTER-PLAN §2.2). Pins the §12.4 write order, the R3b
// commit-side claim, the §7.2 mtime-through-consolidation fix and
// the §7.3 explicit path dedup (§VIII L), plus the crash pairing
// with BatchClaimer's recovery.

const PLUGIN_ID = "git-easy-sync";

const enc = (s: string): ArrayBuffer =>
  new TextEncoder().encode(s).buffer as ArrayBuffer;

describe("BatchWriter (Phase 2 group B)", () => {
  let dir: string;
  let vault: Vault;
  let syncStore: SyncStore;
  let warnings: string[];
  let clock: number;

  const queueAbs = (): string =>
    path.join(dir, ".obsidian", "plugins", PLUGIN_ID, ".runtime", "push-queue");
  const storeAbs = (): string =>
    path.join(dir, ".obsidian", "plugins", PLUGIN_ID, ".runtime", "sync_store");

  const makeWriter = (opts?: {
    autoCanonicalize?: boolean;
    vault?: unknown;
    syncStore?: SyncStore;
    deletedBin?: {
      peek(path: string): string | null;
      release(paths: string[]): Promise<void>;
    };
  }): BatchWriter =>
    new BatchWriter({
      workerClient: new WorkerClient(),
      vault: (opts?.vault ?? vault) as never,
      selfPluginId: PLUGIN_ID,
      syncStore: opts?.syncStore ?? syncStore,
      deletedBin: opts?.deletedBin,
      autoCanonicalize: () => opts?.autoCanonicalize ?? true,
      logger: { info: () => {}, warn: (m) => warnings.push(m) },
      // Advancing clock: unique ids without real-time collisions.
      now: () => new Date((clock += 1000)),
    });

  // The mock Vault's `get adapter()` mints a FRESH object per access,
  // so stubbing instance methods is a no-op. This wrapper exposes a
  // STABLE proxy adapter that logs each op and lets a test override
  // individual methods.
  type AnyFn = (...a: unknown[]) => unknown;
  const wrapVault = (
    overrides: Record<string, AnyFn> = {},
    ops?: string[],
  ): unknown => {
    const adapter = new Proxy(
      {},
      {
        get: (_t, m: string) => {
          return (...a: unknown[]) => {
            if (ops && typeof a[0] === "string") ops.push(`${m}:${a[0]}`);
            const ov = overrides[m];
            if (ov) return ov(...a);
            return (
              vault.adapter as unknown as Record<string, AnyFn>
            )[m](...a);
          };
        },
      },
    );
    return { configDir: vault.configDir, adapter };
  };

  const modified = (p: string): FileChange => ({
    kind: "modified",
    path: p,
    size: 0,
    mtime: 0,
    previousRemoteSha: "prev",
  });
  const deleted = (p: string): FileChange => ({
    kind: "deleted",
    path: p,
    previousRemoteSha: "prev",
  });

  const putVaultFile = (p: string, content: string, mtimeMs?: number): void => {
    const abs = path.join(dir, p);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    if (mtimeMs !== undefined) {
      fs.utimesSync(abs, mtimeMs / 1000, mtimeMs / 1000);
    }
  };

  const readMeta = (id: string): BatchMetafile => {
    const raw = fs.readFileSync(
      path.join(queueAbs(), id, BATCH_META_FILE),
      "utf8",
    );
    const meta = parseBatchMetafile(raw);
    expect(meta).not.toBeNull();
    return meta!;
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "batch-writer-test-"));
    vault = new Vault(dir);
    syncStore = new SyncStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    warnings = [];
    clock = Date.UTC(2026, 7, 30, 12, 0, 0);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // ── writeBatch basics ─────────────────────────────────────────────

  it("writeBatch: meta.json entries carry {path, sha, size, mtime}; bytes land in sync_store; no markers left", async () => {
    putVaultFile("note.md", "hello\n", 1_700_000_000_000);
    const id = await makeWriter().writeBatch([modified("note.md")]);
    expect(id).toMatch(/^\d{17}$/);

    const meta = readMeta(id!);
    expect(meta.id).toBe(id);
    expect(meta.entries).toHaveLength(1);
    const entry = meta.entries[0];
    const expectedSha = await calculateGitBlobSHA(enc("hello\n"));
    expect(entry).toEqual({
      path: "note.md",
      sha: expectedSha,
      size: 6,
      mtime: 1_700_000_000_000,
      // §5.2.1: a content entry never carries one — nothing was deleted.
      deletedSha: null,
    });

    expect(fs.existsSync(path.join(storeAbs(), expectedSha))).toBe(true);
    expect(
      fs.existsSync(path.join(queueAbs(), id!, ATTEMPTED_COMMIT_MARKER)),
    ).toBe(false);
    // The batch dir holds exactly meta.json — no vault/ copy, no
    // deleted-paths.txt.
    expect(fs.readdirSync(path.join(queueAbs(), id!))).toEqual([
      BATCH_META_FILE,
    ]);
  });

  it("writeBatch: a deletion is the sha:null sentinel entry — no blob written", async () => {
    const id = await makeWriter().writeBatch([deleted("gone.md")]);
    const meta = readMeta(id!);
    expect(meta.entries).toEqual([
      { path: "gone.md", sha: null, size: null, mtime: null, deletedSha: null },
    ]);
    expect(fs.existsSync(storeAbs())).toBe(false);
  });

  it("writeBatch: empty changes → null, nothing on disk", async () => {
    expect(await makeWriter().writeBatch([])).toBeNull();
    expect(fs.existsSync(queueAbs())).toBe(false);
  });

  it("writeBatch: file vanished between detection and commit → entry skipped LOUDLY, rest survives", async () => {
    putVaultFile("stays.md", "a\n");
    const id = await makeWriter().writeBatch([
      modified("stays.md"),
      modified("ghost.md"),
    ]);
    const meta = readMeta(id!);
    expect(meta.entries.map((e) => e.path)).toEqual(["stays.md"]);
    expect(warnings.some((w) => w.includes("file gone"))).toBe(true);
  });

  // Owner, 2026-11-29 (chapter 3): "Committed N files" counts what was
  // really written, and no batch is made with nothing in it. The writer
  // tells its caller which files it recorded; a file it skipped or dropped
  // is not among them.
  describe("what the writer really recorded", () => {
    const queued = (): string[] => (fs.existsSync(queueAbs()) ? fs.readdirSync(queueAbs()) : []);
    const staged = (): string[] => {
      const s = path.join(queueAbs(), "..", "push-queue-staging");
      return fs.existsSync(s) ? fs.readdirSync(s) : [];
    };
    // A vault whose second read of `hot` returns other bytes: a live edit
    // landing between the writer's two reads.
    const editedBetweenReads = (hot: string) => {
      let reads = 0;
      return wrapVault({
        readBinary: async (p: unknown) => {
          if (p === hot && ++reads === 2) return enc("edited again\n");
          return (vault.adapter as { readBinary: (q: string) => Promise<ArrayBuffer> }).readBinary(p as string);
        },
      });
    };

    it("🔑 names only the files that made it into the batch", async () => {
      putVaultFile("stays.md", "a\n");
      putVaultFile("hot.md", "pass1\n");
      const recorded: string[] = [];
      const id = await makeWriter({ vault: editedBetweenReads("hot.md") }).writeBatch(
        [modified("stays.md"), modified("ghost.md"), modified("hot.md")],
        (paths) => recorded.push(...paths),
      );
      expect(readMeta(id!).entries.map((e) => e.path)).toEqual(["stays.md"]);
      expect(recorded).toEqual(["stays.md"]);
    });

    it("🔑 every file gone before the writer read it → no batch at all, nothing recorded", async () => {
      const recorded: string[] = [];
      const id = await makeWriter().writeBatch([modified("ghost.md")], (paths) => recorded.push(...paths));
      expect(id).toBeNull();
      expect(queued()).toEqual([]);
      expect(staged()).toEqual([]);
      expect(recorded).toEqual([]);
    });

    it("a fold names only its own files that made it in; the batch's earlier files stay", async () => {
      putVaultFile("a.md", "a\n");
      const id = await makeWriter().writeBatch([modified("a.md")]);
      putVaultFile("c.md", "c\n");
      const recorded: string[] = [];
      expect(
        await makeWriter().consolidateIntoTail([modified("ghost.md"), modified("c.md")], (paths) =>
          recorded.push(...paths),
        ),
      ).toBe(id);
      expect(readMeta(id!).entries.map((e) => e.path)).toEqual(["a.md", "c.md"]);
      expect(recorded).toEqual(["c.md"]);
    });

    // A batch already in the queue that ends with nothing in it (owner,
    // 2026-11-29, chapter 3): it leaves the queue at once — in one step,
    // with its marker still up, so a drain waiting on it takes the next
    // batch (get-batch.ts) — and the next Commit records the files.
    it("🔑 every file edited between the two reads → no batch at all, nothing recorded", async () => {
      putVaultFile("hot.md", "pass1\n");
      const recorded: string[] = [];
      const id = await makeWriter({ vault: editedBetweenReads("hot.md") }).writeBatch(
        [modified("hot.md")],
        (paths) => recorded.push(...paths),
      );
      expect(id).toBeNull();
      expect(queued()).toEqual([]);
      expect(staged()).toEqual([]);
      expect(recorded).toEqual([]);
    });

    it("🔑 a fold that leaves the last batch with nothing in it removes that batch", async () => {
      putVaultFile("hot.md", "v1\n");
      const id = await makeWriter().writeBatch([modified("hot.md")]);
      putVaultFile("hot.md", "v2\n");
      const recorded: string[] = [];
      // Its new version replaces the old one in the batch, then is dropped:
      // edited again between the two reads. The next Commit records it.
      expect(
        await makeWriter({ vault: editedBetweenReads("hot.md") }).consolidateIntoTail(
          [modified("hot.md")],
          (paths) => recorded.push(...paths),
        ),
      ).toBe(id);
      expect(queued()).toEqual([]);
      expect(staged()).toEqual([]);
      expect(recorded).toEqual([]);
    });

    it("…also with no staging area left (the start-up repair removes it)", async () => {
      putVaultFile("hot.md", "v1\n");
      await makeWriter().writeBatch([modified("hot.md")]);
      fs.rmSync(path.join(queueAbs(), "..", "push-queue-staging"), { recursive: true, force: true });
      putVaultFile("hot.md", "v2\n");
      await makeWriter({ vault: editedBetweenReads("hot.md") }).consolidateIntoTail([modified("hot.md")]);
      expect(queued()).toEqual([]);
      expect(staged()).toEqual([]);
    });

    it("🔑 the emptied batch leaves the queue in ONE step, its marker never taken down first", async () => {
      putVaultFile("hot.md", "pass1\n");
      const ops: string[] = [];
      let reads = 0;
      const logged = wrapVault(
        {
          readBinary: async (p: unknown) => {
            if (p === "hot.md" && ++reads === 2) return enc("edited again\n");
            return (vault.adapter as { readBinary: (q: string) => Promise<ArrayBuffer> }).readBinary(p as string);
          },
        },
        ops,
      );
      expect(await makeWriter({ vault: logged }).writeBatch([modified("hot.md")])).toBeNull();
      const inQueue = ops.filter((o) => /^(write|writeBinary|remove|rmdir|rename|mkdir):.*\/push-queue\/\d{17}/.test(o));
      expect(inQueue.filter((o) => o.startsWith("remove:") && o.endsWith("/.attempted-commit")), "marker taken down in place").toEqual([]);
      expect(inQueue.filter((o) => o.startsWith("rmdir:")), "folder removed in place").toEqual([]);
      expect(inQueue.filter((o) => /^rename:.*\/push-queue\/\d{17}$/.test(o)), "out of the queue by one rename").toHaveLength(1);
      expect(queued()).toEqual([]);
    });
  });

  // ── §12.4 order + R3b claim ───────────────────────────────────────

  it("§12.4: .attempted-commit first, meta.json before ANY sync_store blob, marker removed last", async () => {
    putVaultFile("a.md", "aaa\n");
    putVaultFile("b.png", "\x89PNG-bytes");
    const ops: string[] = [];
    const instrumented = wrapVault({}, ops);
    // The SyncStore must ride the SAME instrumented vault so blob
    // writes land in the op log too.
    const loggedStore = new SyncStore({
      vault: instrumented as never,
      selfPluginId: PLUGIN_ID,
    });

    const id = await makeWriter({
      vault: instrumented,
      syncStore: loggedStore,
    }).writeBatch([modified("a.md"), modified("b.png")]);

    const queueOps = ops.filter((o) => o.includes(".runtime"));
    const markerWrite = queueOps.findIndex(
      (o) => o.startsWith("write:") && o.includes(ATTEMPTED_COMMIT_MARKER),
    );
    const metaWrite = queueOps.findIndex(
      (o) => o.startsWith("write:") && o.includes(BATCH_META_FILE),
    );
    const firstBlob = queueOps.findIndex((o) => o.includes("sync_store"));
    const markerRemove = queueOps.findIndex(
      (o) => o.startsWith("remove:") && o.includes(ATTEMPTED_COMMIT_MARKER),
    );
    expect(markerWrite).toBeGreaterThanOrEqual(0);
    expect(metaWrite).toBeGreaterThan(markerWrite);
    expect(firstBlob).toBeGreaterThan(metaWrite);
    expect(markerRemove).toBeGreaterThan(firstBlob);
    expect(id).not.toBeNull();
  });

  it("🔑 R3b: a drain claiming the head while a NEW batch is being created never sees it half-made (no 'crash leftover' discard)", async () => {
    // The batch dir used to appear in the queue BEFORE its
    // `.attempted-commit`: mkdir, one await, then the marker. A drain's
    // getBatch() landing in that gap on an otherwise empty queue took
    // the embryo for a crashed commit's leftover and DISCARDED it. Reachable
    // from inside the plugin: commit and drain do not exclude each other,
    // and the drain calls getBatch() after every batch. Now the dir is
    // made in staging with its marker and enters the queue by ONE rename.
    putVaultFile("n.md", "new\n");
    const claimerWarnings: string[] = [];
    const claimer = new BatchClaimer({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      logger: { info: () => {}, warn: (m) => claimerWarnings.push(m) },
      sleep: async () => {},
    });
    let claimed: unknown = "not called";
    const racing = wrapVault({
      write: async (p: unknown, data: unknown) => {
        // The drain's getBatch() runs right before the writer's marker.
        if (typeof p === "string" && p.endsWith(ATTEMPTED_COMMIT_MARKER) && claimed === "not called") {
          claimed = await claimer.getBatch();
        }
        return (vault.adapter as unknown as { write: (a: unknown, b: unknown) => Promise<void> }).write(p, data);
      },
    });

    const id = await makeWriter({ vault: racing }).writeBatch([modified("n.md")]);

    expect(claimed).toBeNull(); // nothing claimable yet — not a "leftover"
    expect(claimerWarnings).toEqual([]);
    expect(readMeta(id!).entries.map((e) => e.path)).toEqual(["n.md"]);
  });

  it("R3b staging on MOBILE semantics (rename never overwrites): writeBatch still lands the batch", async () => {
    setMockPlatform("mobile");
    try {
      putVaultFile("m1.md", "one\n");
      putVaultFile("m2.md", "two\n");
      const w = makeWriter();
      const a = await w.writeBatch([modified("m1.md")]);
      const b = await w.writeBatch([modified("m2.md")]);
      expect(a).not.toBe(b);
      expect(readMeta(a!).entries.map((e) => e.path)).toEqual(["m1.md"]);
      expect(readMeta(b!).entries.map((e) => e.path)).toEqual(["m2.md"]);
    } finally {
      setMockPlatform("desktop");
    }
  });

  it("R3b: writeBatch leaves nothing behind in staging", async () => {
    putVaultFile("s.md", "s\n");
    await makeWriter().writeBatch([modified("s.md")]);
    const staging = path.join(dir, ".obsidian", "plugins", PLUGIN_ID, ".runtime", "push-queue-staging");
    expect(fs.existsSync(staging) ? fs.readdirSync(staging) : []).toEqual([]);
  });

  it("sync_store dedup: a blob already present is not rewritten", async () => {
    putVaultFile("one.md", "same\n");
    putVaultFile("two.md", "same\n");
    let saves = 0;
    const origSave = syncStore.saveBlobToSyncStore.bind(syncStore);
    syncStore.saveBlobToSyncStore = async (sha, bytes) => {
      saves += 1;
      return origSave(sha, bytes);
    };
    await makeWriter().writeBatch([modified("one.md"), modified("two.md")]);
    expect(saves).toBe(1); // identical content → one blob
  });

  // ── crash pairing with BatchClaimer (RED-first for the §12.4 gap) ──

  it("crash between meta.json and blobs → claimer's onload recovery repairs from the live vault", async () => {
    putVaultFile("big.md", "content-v1\n");
    const origSave = syncStore.saveBlobToSyncStore.bind(syncStore);
    syncStore.saveBlobToSyncStore = async () => {
      throw new Error("power loss");
    };
    await expect(
      makeWriter().writeBatch([modified("big.md")]),
    ).rejects.toThrow("power loss");

    // The torn state §12.4 promises: manifest complete, marker
    // standing, blob missing.
    const ids = fs.readdirSync(queueAbs());
    expect(ids).toHaveLength(1);
    const batchDir = path.join(queueAbs(), ids[0]);
    expect(fs.existsSync(path.join(batchDir, ATTEMPTED_COMMIT_MARKER))).toBe(
      true,
    );
    expect(fs.existsSync(storeAbs())).toBe(false);

    syncStore.saveBlobToSyncStore = origSave;
    const claimer = new BatchClaimer({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      logger: { info: () => {}, warn: (m) => warnings.push(m) },
    });
    await claimer.recoverStaleCommitClaims();

    expect(fs.existsSync(path.join(batchDir, ATTEMPTED_COMMIT_MARKER))).toBe(
      false,
    );
    const sha = await calculateGitBlobSHA(enc("content-v1\n"));
    expect(fs.existsSync(path.join(storeAbs(), sha))).toBe(true);

    const claimed = await claimer.getBatch();
    expect(claimed!.meta.entries).toHaveLength(1);
    expect(claimed!.meta.entries[0].sha).toBe(sha);
  });

  it("crash: an entry whose blob already LANDED needs no repair — it survives a later vault edit; the unlanded one repairs from the unchanged vault", async () => {
    putVaultFile("volatile.md", "v1\n");
    putVaultFile("stable.md", "s\n");
    const origSave = syncStore.saveBlobToSyncStore.bind(syncStore);
    let failed = false;
    syncStore.saveBlobToSyncStore = async (sha, bytes) => {
      // First blob succeeds, second "crashes" — order within the
      // batch is entry order (stable.md listed second below).
      if (failed) throw new Error("power loss");
      failed = true;
      return origSave(sha, bytes);
    };
    await expect(
      makeWriter().writeBatch([modified("volatile.md"), modified("stable.md")]),
    ).rejects.toThrow("power loss");
    syncStore.saveBlobToSyncStore = origSave;

    putVaultFile("volatile.md", "v2 — changed after the crash\n");

    const claimer = new BatchClaimer({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      logger: { info: () => {}, warn: (m) => warnings.push(m) },
    });
    await claimer.recoverStaleCommitClaims();
    const claimed = await claimer.getBatch();
    const paths = claimed!.meta.entries.map((e) => e.path);
    // volatile.md was the one whose blob landed before the crash —
    // it needs no repair. stable.md's blob is repairable from the
    // unchanged vault copy. Neither is dropped here; the drop case
    // needs BOTH a missing blob AND a changed vault file:
    expect(paths).toContain("stable.md");
    expect(paths).toContain("volatile.md");
  });

  it("crash where the missing blob's vault file changed → THAT entry is dropped", async () => {
    putVaultFile("volatile.md", "v1\n");
    syncStore.saveBlobToSyncStore = async () => {
      throw new Error("power loss");
    };
    await expect(
      makeWriter().writeBatch([modified("volatile.md")]),
    ).rejects.toThrow("power loss");
    syncStore.saveBlobToSyncStore = new SyncStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    }).saveBlobToSyncStore.bind(syncStore);

    putVaultFile("volatile.md", "v2 — different size\n");

    const claimer = new BatchClaimer({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      logger: { info: () => {}, warn: (m) => warnings.push(m) },
    });
    await claimer.recoverStaleCommitClaims();
    const claimed = await claimer.getBatch();
    expect(claimed!.meta.entries).toHaveLength(0); // П11 empty-batch skip is the caller's job
    expect(warnings.some((w) => w.includes("unrepairable"))).toBe(true);
  });


  // ── §5.2.1 metafile contract: deletedSha ──────────────────────────
  //
  // The Deleted-bin re-platform puts the last LIVE bytes of a deleted
  // file in sync_store and records the sha on the batch's deletion
  // entry, so the bin can still offer a restore after the delete is
  // committed. `sha: null` stays the deletion sentinel (tree API);
  // `deletedSha` is a separate, bin-only field.
  //
  // It is NOT an additive on-disk field, which is the whole reason this
  // lands first: the parser REBUILDS every entry from the fields it
  // knows, and two paths rewrite meta.json from that parsed structure —
  // the claimer's crash repair, and (the decisive one) consolidation,
  // which runs on the ordinary offline-accumulate path. A field the
  // parser ignores is therefore erased by normal operation, not just by
  // a crash.

  it("§5.2.1: a deletion entry's deletedSha survives parse → write round-trip", async () => {
    const id = await makeWriter().writeBatch([deleted("gone.md")]);
    const metaPath = path.join(queueAbs(), id!, BATCH_META_FILE);
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    raw.entries[0].deletedSha = "cafebabe";
    fs.writeFileSync(metaPath, JSON.stringify(raw));

    const parsed = parseBatchMetafile(fs.readFileSync(metaPath, "utf8"));
    expect(parsed!.entries[0].deletedSha).toBe("cafebabe");
    // …and the sentinel is untouched: deletedSha never replaces `sha`.
    expect(parsed!.entries[0].sha).toBeNull();
  });

  it("§5.2.1: consolidation must NOT erase deletedSha on an untouched entry", async () => {
    const id = await makeWriter().writeBatch([deleted("gone.md")]);
    const metaPath = path.join(queueAbs(), id!, BATCH_META_FILE);
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    raw.entries[0].deletedSha = "cafebabe";
    fs.writeFileSync(metaPath, JSON.stringify(raw));

    // An ORDINARY offline-accumulate fold of a DIFFERENT path.
    putVaultFile("other.md", "x\n");
    const tail = await makeWriter().consolidateIntoTail([modified("other.md")]);
    expect(tail).toBe(id);

    const after = readMeta(id!);
    const gone = after.entries.find((e) => e.path === "gone.md")!;
    expect(gone.deletedSha).toBe("cafebabe");
  });


  // ── §5.2.1 step 3: the hand-off from the bin to the batch ─────────
  //
  // A deletion's last-live bytes are protected by deleted.json only
  // until the deletion is committed. At that moment the protection has
  // to MOVE into the batch — the entry carries `deletedSha`, the bin
  // drops its record, and the queue's sweep source takes over. The
  // order matters as much as it did at capture time: the metafile must
  // be durable BEFORE the record is released, or a crash in between
  // loses both the record and the reference.

  const fakeBin = () => {
    const shas = new Map<string, string>();
    const released: string[] = [];
    return {
      shas,
      released,
      api: {
        peek: (p: string) => shas.get(p) ?? null,
        release: async (paths: string[]) => {
          released.push(...paths);
          for (const p of paths) shas.delete(p);
        },
      },
    };
  };

  it("§5.2.1: a committed deletion carries deletedSha and the bin releases its record", async () => {
    const bin = fakeBin();
    bin.shas.set("gone.md", "beefcafe");

    const id = await makeWriter({ deletedBin: bin.api }).writeBatch([
      deleted("gone.md"),
    ]);

    const entry = readMeta(id!).entries[0];
    expect(entry.sha).toBeNull(); // the deletion sentinel is untouched
    expect(entry.deletedSha).toBe("beefcafe");
    expect(bin.released).toEqual(["gone.md"]);
  });

  it("§5.2.1: no capture (a delete outside our hooks) → deletedSha stays null, nothing released", async () => {
    const bin = fakeBin();
    const id = await makeWriter({ deletedBin: bin.api }).writeBatch([
      deleted("untracked.md"),
    ]);

    expect(readMeta(id!).entries[0].deletedSha).toBeNull();
    expect(bin.released).toEqual([]);
  });

  it("🔑 §5.2.1: the metafile is DURABLE before the record is released", async () => {
    // If the metafile write fails, the bin must still hold the record:
    // releasing first would leave the bytes referenced by nothing while
    // the deletion never reached a batch.
    const bin = fakeBin();
    bin.shas.set("gone.md", "beefcafe");
    const failing = wrapVault({
      write: (p: unknown, c: unknown) => {
        if (typeof p === "string" && p.endsWith(BATCH_META_FILE)) {
          throw new Error("disk full");
        }
        return (vault.adapter as never as Record<string, AnyFn>).write(p, c);
      },
    });

    await expect(
      makeWriter({ vault: failing, deletedBin: bin.api }).writeBatch([
        deleted("gone.md"),
      ]),
    ).rejects.toThrow("disk full");

    expect(bin.released).toEqual([]);
    expect(bin.shas.get("gone.md")).toBe("beefcafe");
  });

  it("§5.2.1: a deletion folded into the TAIL hands off too", async () => {
    const bin = fakeBin();
    putVaultFile("first.md", "x\n");
    const id = await makeWriter({ deletedBin: bin.api }).writeBatch([
      modified("first.md"),
    ]);

    bin.shas.set("gone.md", "d00d");
    const tail = await makeWriter({ deletedBin: bin.api }).consolidateIntoTail([
      deleted("gone.md"),
    ]);
    expect(tail).toBe(id);

    const entries = readMeta(id!).entries;
    expect(entries.find((e) => e.path === "gone.md")!.deletedSha).toBe("d00d");
    expect(bin.released).toEqual(["gone.md"]);
  });

  // ── §7.3 explicit dedup = §VIII L.2 ──────────────────────────────
  // L.2's invariant ("the same path never appears twice in one batch")
  // is a property of the WRITER, so it is pinned here and not in the
  // drain suites — that is why a grep for "L.2" in drain.test.ts finds
  // nothing.

  it("§7.3 / L.2: duplicate paths in one writeBatch dedupe explicitly, last wins", async () => {
    putVaultFile("dup.md", "final\n");
    const id = await makeWriter().writeBatch([
      modified("dup.md"),
      deleted("dup.md"),
      modified("dup.md"),
    ]);
    const meta = readMeta(id!);
    expect(meta.entries).toHaveLength(1);
    expect(meta.entries[0].sha).toBe(await calculateGitBlobSHA(enc("final\n")));
  });

  it("§7.3 / L.2: modified-then-deleted collapses to the single sha:null entry", async () => {
    putVaultFile("doomed.md", "x\n");
    const id = await makeWriter().writeBatch([
      modified("doomed.md"),
      deleted("doomed.md"),
    ]);
    expect(readMeta(id!).entries).toEqual([
      { path: "doomed.md", sha: null, size: null, mtime: null, deletedSha: null },
    ]);
  });

  // ── consolidateIntoTail ──────────────────────────────────────────

  it("consolidateIntoTail: appends new paths, replaces same-path entries in place (no duplicates)", async () => {
    putVaultFile("a.md", "a1\n");
    const writer = makeWriter();
    const id = await writer.writeBatch([modified("a.md")]);

    putVaultFile("a.md", "a2\n");
    putVaultFile("b.md", "b\n");
    const target = await writer.consolidateIntoTail([
      modified("a.md"),
      modified("b.md"),
    ]);
    expect(target).toBe(id);

    const meta = readMeta(id!);
    expect(meta.entries.map((e) => e.path)).toEqual(["a.md", "b.md"]);
    expect(meta.entries[0].sha).toBe(await calculateGitBlobSHA(enc("a2\n")));
    // Both content generations remain in the store — a1 is still
    // referenced by nothing but harmless until a sweep (Phase 4).
    expect(
      fs.existsSync(
        path.join(storeAbs(), await calculateGitBlobSHA(enc("a2\n"))),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(queueAbs(), id!, ATTEMPTED_COMMIT_MARKER)),
    ).toBe(false);
  });

  it("§7.2: consolidation refreshes mtime for the path it touches", async () => {
    putVaultFile("note.md", "v1\n", 1_700_000_000_000);
    const writer = makeWriter();
    const id = await writer.writeBatch([modified("note.md")]);
    expect(readMeta(id!).entries[0].mtime).toBe(1_700_000_000_000);

    putVaultFile("note.md", "v2\n", 1_700_000_999_000);
    await writer.consolidateIntoTail([modified("note.md")]);
    expect(readMeta(id!).entries[0].mtime).toBe(1_700_000_999_000);
  });

  it("consolidateIntoTail: modified→deleted transition replaces the upload entry with the sentinel", async () => {
    putVaultFile("note.md", "v1\n");
    const writer = makeWriter();
    const id = await writer.writeBatch([modified("note.md")]);
    await writer.consolidateIntoTail([deleted("note.md")]);
    expect(readMeta(id!).entries).toEqual([
      { path: "note.md", sha: null, size: null, mtime: null, deletedSha: null },
    ]);
  });

  it("consolidateIntoTail: empty queue → null; caller appends instead", async () => {
    putVaultFile("a.md", "a\n");
    expect(await makeWriter().consolidateIntoTail([modified("a.md")])).toBe(
      null,
    );
    expect(fs.existsSync(queueAbs())).toBe(false);
  });

  // Owner, 2026-11-29 (chapter 3): a batch id IS the queue's order — the
  // drain sends batches oldest first, and the Commit's "newest entry" and
  // the fold's tail are the last id. Ids came from the wall clock alone, so
  // a clock moved back while batches waited gave the new batch a SMALLER id:
  // sent before the older one, which then put the older version back on
  // GitHub. A new id is never below the queue's last one.
  describe("the queue's order when the device clock moves back", () => {
    const HOUR = 3_600_000;

    it("🔑 a batch written after the clock moved back still sorts last; its createdAt stays the device's clock", async () => {
      const w = makeWriter();
      putVaultFile("a.md", "v1\n");
      const first = await w.writeBatch([modified("a.md")]);
      clock -= HOUR;
      putVaultFile("a.md", "v2\n");
      const second = await w.writeBatch([modified("a.md")]);
      expect(fs.readdirSync(queueAbs()).sort()).toEqual([first, second]);
      expect(readMeta(second!).createdAt).toBeLessThan(readMeta(first!).createdAt);
    });

    it("🔑 the Commit's 'newest entry' for a path is the one written last", async () => {
      const w = makeWriter();
      putVaultFile("a.md", "v1\n");
      await w.writeBatch([modified("a.md")]);
      clock -= HOUR;
      putVaultFile("a.md", "v2\n");
      await w.writeBatch([modified("a.md")]);
      const index = await buildQueueShaIndex(vault as never, PLUGIN_ID);
      expect(await index.peekLatestPathSha("a.md")).toBe(await calculateGitBlobSHA(enc("v2\n")));
    });

    it("🔑 'Consolidate commits': the fold goes into the batch written last", async () => {
      const w = makeWriter();
      putVaultFile("a.md", "a\n");
      await w.writeBatch([modified("a.md")]);
      clock -= HOUR;
      putVaultFile("b.md", "b\n");
      const second = await w.writeBatch([modified("b.md")]);
      putVaultFile("c.md", "c\n");
      expect(await w.consolidateIntoTail([modified("c.md")])).toBe(second);
    });
  });

  it("R3b: tail claimed by the drain (.attempted) → back off, release own marker, tail untouched", async () => {
    putVaultFile("a.md", "a1\n");
    const writer = makeWriter();
    const id = await writer.writeBatch([modified("a.md")]);
    const before = fs.readFileSync(
      path.join(queueAbs(), id!, BATCH_META_FILE),
      "utf8",
    );
    fs.writeFileSync(path.join(queueAbs(), id!, ATTEMPTED_MARKER), "");

    putVaultFile("a.md", "a2\n");
    expect(await writer.consolidateIntoTail([modified("a.md")])).toBeNull();

    expect(
      fs.existsSync(path.join(queueAbs(), id!, ATTEMPTED_COMMIT_MARKER)),
    ).toBe(false);
    expect(
      fs.readFileSync(path.join(queueAbs(), id!, BATCH_META_FILE), "utf8"),
    ).toBe(before);
  });

  it("R3b: only the TAIL is considered — older pending batches are never touched", async () => {
    putVaultFile("a.md", "a\n");
    putVaultFile("b.md", "b\n");
    const writer = makeWriter();
    const first = await writer.writeBatch([modified("a.md")]);
    const second = await writer.writeBatch([modified("b.md")]);

    putVaultFile("a.md", "a-updated\n");
    const target = await writer.consolidateIntoTail([modified("a.md")]);
    expect(target).toBe(second); // folded into the tail, NOT into first
    expect(readMeta(first!).entries.map((e) => e.path)).toEqual(["a.md"]);
    expect(readMeta(second!).entries.map((e) => e.path)).toEqual([
      "b.md",
      "a.md",
    ]);
  });

  it("batch cap: consolidation that would exceed 100 paths → back off (split), tail untouched; same-path replacement does NOT count against the cap", async () => {
    const writer = makeWriter();
    // Tail at exactly the cap.
    const first = Array.from({ length: 100 }, (_, i) => {
      putVaultFile(`f-${i}.md`, `v${i}\n`);
      return modified(`f-${i}.md`);
    });
    const id = await writer.writeBatch(first);
    expect(readMeta(id!).entries).toHaveLength(100);

    // Same-path replacement: count stays 100 → merges fine.
    putVaultFile("f-0.md", "v0-updated\n");
    expect(await writer.consolidateIntoTail([modified("f-0.md")])).toBe(id);
    expect(readMeta(id!).entries).toHaveLength(100);

    // A genuinely new path would make 101 → back off, marker released,
    // tail byte-identical; the caller appends a fresh batch.
    const before = fs.readFileSync(
      path.join(queueAbs(), id!, BATCH_META_FILE),
      "utf8",
    );
    putVaultFile("new.md", "new\n");
    expect(await writer.consolidateIntoTail([modified("new.md")])).toBeNull();
    expect(
      fs.readFileSync(path.join(queueAbs(), id!, BATCH_META_FILE), "utf8"),
    ).toBe(before);
    expect(
      fs.existsSync(path.join(queueAbs(), id!, ATTEMPTED_COMMIT_MARKER)),
    ).toBe(false);
  });

  it("consolidateIntoTail: corrupt tail metafile → back off cleanly (repair is the claimer's job)", async () => {
    putVaultFile("a.md", "a\n");
    const writer = makeWriter();
    const id = await writer.writeBatch([modified("a.md")]);
    fs.writeFileSync(
      path.join(queueAbs(), id!, BATCH_META_FILE),
      "{ torn json",
    );
    expect(await writer.consolidateIntoTail([modified("a.md")])).toBeNull();
    expect(
      fs.existsSync(path.join(queueAbs(), id!, ATTEMPTED_COMMIT_MARKER)),
    ).toBe(false);
    expect(warnings.some((w) => w.includes("unreadable"))).toBe(true);
  });

  // ── canonicalization + size semantics ────────────────────────────

  it("text canonicalization: CRLF/multibyte → LF bytes stored; size is BYTE length; live file written back", async () => {
    putVaultFile("ua.md", "як\r\nтак"); // 2-byte chars + CRLF, no trailing NL
    const id = await makeWriter().writeBatch([modified("ua.md")]);
    const canonical = "як\nтак\n";
    const sha = await calculateGitBlobSHA(enc(canonical));
    const entry = readMeta(id!).entries[0];
    expect(entry.sha).toBe(sha);
    expect(entry.size).toBe(new TextEncoder().encode(canonical).byteLength);
    expect(fs.existsSync(path.join(storeAbs(), sha))).toBe(true);
    // Write-back: the live vault file is canonical now.
    expect(fs.readFileSync(path.join(dir, "ua.md"), "utf8")).toBe(canonical);
  });

  // Owner, 2026-11-24 (chapter 6, H10). The write-back rewrites the
  // PERSON'S note; the canonical bytes exist only in memory. A plain write
  // truncates the file first, so a process killed mid-write left the note
  // cut short — its unsent edits gone, and the next Commit sending the
  // remains. It goes through atomicWriteFile: after a kill the next start
  // finishes or undoes the write, so the note is the old one or the new one.
  // Both platforms: a phone's rename cannot replace a file (chapter 6).
  it.each(["desktop", "mobile"] as const)("🔑 H10 (%s): the write-back never writes the note in place with a plain write; a kill mid-write keeps the old note", async (platform) => {
    setMockPlatform(platform);
    putVaultFile("crlf.md", "one\r\ntwo\r\n");
    const ops: string[] = [];
    const killed = wrapVault(
      {
        // The process dies while the new bytes are being written — wherever
        // they are written.
        write: async (...a: unknown[]) => {
          if (typeof a[0] === "string" && !a[0].includes(".runtime")) throw new Error("killed mid-write");
          return (vault.adapter as unknown as Record<string, AnyFn>).write(...a);
        },
        writeBinary: async (...a: unknown[]) => {
          if (typeof a[0] === "string" && !a[0].includes(".runtime")) throw new Error("killed mid-write");
          return (vault.adapter as unknown as Record<string, AnyFn>).writeBinary(...a);
        },
      },
      ops,
    );
    try {
      await makeWriter({ vault: killed }).writeBatch([modified("crlf.md")]).catch(() => {});
      expect(ops.filter((o) => o === "write:crlf.md" || o === "writeBinary:crlf.md")).toEqual([]);
      expect(fs.readFileSync(path.join(dir, "crlf.md"), "utf8")).toBe("one\r\ntwo\r\n");
    } finally {
      setMockPlatform("desktop");
    }
  });

  it("🔑 GITKEEP I4: a non-empty .gitkeep is truncated to zero ON DISK and committed empty, with its own WARN", async () => {
    for (const p of ["notes/.gitkeep", ".mydir/.gitkeep"]) {
      warnings = [];
      putVaultFile(p, "keep me");
      // Toggle OFF: .gitkeep is empty regardless of the user's setting.
      const id = await makeWriter({ autoCanonicalize: false }).writeBatch([modified(p)]);
      const entry = readMeta(id!).entries[0];
      expect(entry.sha).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
      expect(entry.size).toBe(0);
      expect(fs.readFileSync(path.join(dir, p)).byteLength).toBe(0);
      expect(warnings).toEqual([".gitkeep must be empty — truncated to zero bytes"]);
    }
  });

  it("🔑 GITKEEP I38: a .gitkeep deletion carries no Deleted-bin reference", async () => {
    const peeked: string[] = [];
    const id = await makeWriter({
      deletedBin: {
        peek: (p) => (peeked.push(p), "bin-sha"),
        release: async () => {},
      },
    }).writeBatch([
      { kind: "deleted", path: "notes/.gitkeep", previousRemoteSha: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391" },
    ]);
    expect(readMeta(id!).entries[0].deletedSha).toBeNull();
    expect(peeked).toEqual([]);
  });

  it("GITKEEP: an empty .gitkeep is committed as is — no write-back, no WARN", async () => {
    putVaultFile("notes/.gitkeep", "");
    const id = await makeWriter().writeBatch([modified("notes/.gitkeep")]);
    expect(readMeta(id!).entries[0].sha).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(warnings).toEqual([]);
  });

  it("autoCanonicalize off → byte-exact snapshot, no write-back", async () => {
    putVaultFile("raw.md", "a\r\nb");
    const id = await makeWriter({ autoCanonicalize: false }).writeBatch([
      modified("raw.md"),
    ]);
    const sha = await calculateGitBlobSHA(enc("a\r\nb"));
    expect(readMeta(id!).entries[0].sha).toBe(sha);
    expect(fs.readFileSync(path.join(dir, "raw.md"), "utf8")).toBe("a\r\nb");
  });

  it("text canonicalization: invalid UTF-8 under a text extension passes through BYTE-EXACT (no lossy decode)", async () => {
    // cp1251 "Привіт\r\n" — not valid UTF-8. The old text-mode read
    // decoded it with U+FFFD substitutions and committed the damage.
    const cp1251 = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xb3, 0xf2, 0x0d, 0x0a]);
    fs.writeFileSync(path.join(dir, "legacy.csv"), cp1251);
    const id = await makeWriter().writeBatch([modified("legacy.csv")]);
    const ab = cp1251.buffer.slice(
      cp1251.byteOffset,
      cp1251.byteOffset + cp1251.byteLength,
    ) as ArrayBuffer;
    expect(readMeta(id!).entries[0].sha).toBe(await calculateGitBlobSHA(ab));
    expect(fs.readFileSync(path.join(dir, "legacy.csv"))).toEqual(cp1251);
  });

  it("file mutated between hash pass and blob pass → entry dropped LOUDLY, store never poisoned, the emptied batch gone", async () => {
    putVaultFile("hot.md", "pass1\n");
    let reads = 0;
    const mutatingVault = wrapVault({
      readBinary: async (p: unknown) => {
        if (p === "hot.md") {
          reads += 1;
          // Simulate a live edit landing between the two passes.
          if (reads === 2) return enc("pass2 — mutated\n");
        }
        return (
          vault.adapter as { readBinary: (q: string) => Promise<ArrayBuffer> }
        ).readBinary(p as string);
      },
    });

    const id = await makeWriter({ vault: mutatingVault }).writeBatch([
      modified("hot.md"),
    ]);
    // Nothing left in the batch → it left the queue (owner, 2026-11-29).
    expect(id).toBeNull();
    expect(fs.existsSync(queueAbs()) ? fs.readdirSync(queueAbs()) : []).toEqual([]);
    expect(fs.existsSync(storeAbs())).toBe(false);
    expect(warnings.some((w) => w.includes("between hash and blob"))).toBe(
      true,
    );
  });
});

// H6 (2026-11-20): whatever disk operation of a batch write fails, the
// repair the commit pass now runs at once (recoverStaleCommitClaims, the
// same one the start-up runs) leaves NO commit claim, an empty staging
// area, and a queue the drain claims without waiting — and nothing of the
// change is lost: it is either in a claimable batch with its bytes, or
// still in the vault for the next commit. Every write of writeBatch and
// of consolidateIntoTail is tried, in two stop modes: "throws once" (the
// process lives on, as after a Cancel) and "dead after k" (nothing more
// happens until a restart).
describe("🔑 a batch write stopped at ANY disk operation is repaired to a claimable queue (H6)", () => {
  const PLUGIN = "git-easy-sync";
  const MUTATING = new Set(["write", "writeBinary", "rename", "remove", "mkdir", "rmdir", "append"]);

  const fixture = () => {
    const root = mkdtempSync(path.join(tmpdir(), "bw-h6-"));
    fs.mkdirSync(path.join(root, ".obsidian"), { recursive: true });
    const vault = new Vault(root);
    const store = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN });
    return { root, vault, store };
  };
  // A stable adapter whose k-th MUTATING call fails; "dead" fails all after.
  // `hot`: that file reads differently the second time — edited again
  // between the writer's two reads.
  const faulty = (vault: Vault, k: number, mode: "once" | "dead", hot?: string) => {
    let n = 0;
    let dead = false;
    let hotReads = 0;
    const adapter = new Proxy({}, {
      get: (_t, m: string) => (...a: unknown[]) => {
        if (m === "readBinary" && a[0] === hot && ++hotReads === 2) {
          return Promise.resolve(new TextEncoder().encode("edited again\n").buffer as ArrayBuffer);
        }
        if (MUTATING.has(m)) {
          n++;
          if (dead || n === k) {
            if (mode === "dead") dead = true;
            throw new Error(`EIO at ${m} #${n}`);
          }
        }
        return (vault.adapter as unknown as Record<string, (...x: unknown[]) => unknown>)[m](...a);
      },
    });
    return { v: { configDir: vault.configDir, adapter }, ops: () => n };
  };
  const writerOn = (v: unknown, store: SyncStore) =>
    new BatchWriter({
      workerClient: new WorkerClient(),
      vault: v as never,
      selfPluginId: PLUGIN,
      syncStore: store,
      autoCanonicalize: () => false,
      logger: { info: () => {}, warn: () => {} },
    });
  const added = (p: string, size: number): FileChange => ({ kind: "added", path: p, size, mtime: 1 });

  const check = async (root: string, vault: Vault, store: SyncStore, label: string, files: Record<string, string>) => {
    await new BatchClaimer({ vault: vault as never, selfPluginId: PLUGIN, syncStore: store, logger: { info: () => {}, warn: () => {} } }).recoverStaleCommitClaims();
    const q = path.join(root, ".obsidian/plugins", PLUGIN, ".runtime/push-queue");
    const staging = path.join(root, ".obsidian/plugins", PLUGIN, ".runtime/push-queue-staging");
    const dirs = fs.existsSync(q) ? fs.readdirSync(q) : [];
    for (const d of dirs) expect(fs.existsSync(path.join(q, d, ATTEMPTED_COMMIT_MARKER)), `${label}: claim left in ${d}`).toBe(false);
    if (fs.existsSync(staging)) expect(fs.readdirSync(staging), `${label}: staging`).toEqual([]);
    let vclock = 0;
    const claimer = new BatchClaimer({ vault: vault as never, selfPluginId: PLUGIN, syncStore: store,
      logger: { info: () => {}, warn: () => {} }, pollMs: 300, warnAfterMs: 5000, giveUpAfterMs: 30_000,
      sleep: async (ms) => { vclock += ms; }, now: () => vclock });
    const claimed = await claimer.getBatch();
    expect(vclock, `${label}: the drain waited on a dead claim`).toBe(0);
    // Nothing lost: every file is in the claimed batch with its bytes, or
    // untouched in the vault (the next commit re-detects it).
    for (const [p, content] of Object.entries(files)) {
      expect(fs.readFileSync(path.join(root, p), "utf8"), `${label}: ${p} in the vault`).toBe(content);
      const e = claimed?.meta.entries.find((x) => x.path === p);
      if (e) expect(await store.existInSyncStore(e.sha!), `${label}: ${p}'s bytes`).toBe(true);
    }
  };

  for (const mode of ["once", "dead"] as const) {
    it(`writeBatch, every disk operation, mode "${mode}"`, async () => {
      const files = { "big.bin": "x".repeat(120 * 1024), "n.md": "note\n" };
      // Reference run: how many mutating operations a whole write makes.
      const ref = fixture();
      for (const [p, c] of Object.entries(files)) fs.writeFileSync(path.join(ref.root, p), c);
      const r = faulty(ref.vault, -1, mode);
      await writerOn(r.v, ref.store).writeBatch(Object.entries(files).map(([p, c]) => added(p, c.length)));
      const total = r.ops();
      expect(total).toBeGreaterThan(3);
      rmSync(ref.root, { recursive: true, force: true });
      for (let k = 1; k <= total; k++) {
        const f = fixture();
        for (const [p, c] of Object.entries(files)) fs.writeFileSync(path.join(f.root, p), c);
        const w = faulty(f.vault, k, mode);
        await writerOn(w.v, f.store).writeBatch(Object.entries(files).map(([p, c]) => added(p, c.length))).catch(() => {});
        await check(f.root, f.vault, f.store, `writeBatch k=${k}`, files);
        rmSync(f.root, { recursive: true, force: true });
      }
    });

    it(`consolidateIntoTail, every disk operation, mode "${mode}"`, async () => {
      const files = { "a.md": "a\n", "big.bin": "y".repeat(120 * 1024) };
      const seedTail = async (f: ReturnType<typeof fixture>) => {
        fs.writeFileSync(path.join(f.root, "a.md"), files["a.md"]);
        fs.writeFileSync(path.join(f.root, "big.bin"), files["big.bin"]);
        await writerOn(f.vault, f.store).writeBatch([added("a.md", 2)]);
      };
      const ref = fixture();
      await seedTail(ref);
      const r = faulty(ref.vault, -1, mode);
      await writerOn(r.v, ref.store).consolidateIntoTail([added("big.bin", files["big.bin"].length)]);
      const total = r.ops();
      expect(total).toBeGreaterThan(2);
      rmSync(ref.root, { recursive: true, force: true });
      for (let k = 1; k <= total; k++) {
        const f = fixture();
        await seedTail(f);
        const w = faulty(f.vault, k, mode);
        await writerOn(w.v, f.store).consolidateIntoTail([added("big.bin", files["big.bin"].length)]).catch(() => {});
        await check(f.root, f.vault, f.store, `consolidate k=${k}`, files);
        rmSync(f.root, { recursive: true, force: true });
      }
    });

    // The emptied batch (owner, 2026-11-29): its only file is edited again
    // between the writer's two reads, so the batch leaves the queue — the
    // staging folder made, the rename out and the removal there are write
    // points too. A failed removal there is not repaired at once: the
    // folder is already out of the queue, and the next start clears it
    // (check() runs that repair before it looks).
    it(`writeBatch emptied by an edit between the reads, every disk operation, mode "${mode}"`, async () => {
      const files = { "hot.md": "pass1\n" };
      const ref = fixture();
      fs.writeFileSync(path.join(ref.root, "hot.md"), files["hot.md"]);
      const r = faulty(ref.vault, -1, mode, "hot.md");
      expect(await writerOn(r.v, ref.store).writeBatch([added("hot.md", 6)])).toBeNull();
      const total = r.ops();
      expect(total).toBeGreaterThan(5);
      rmSync(ref.root, { recursive: true, force: true });
      for (let k = 1; k <= total; k++) {
        const f = fixture();
        fs.writeFileSync(path.join(f.root, "hot.md"), files["hot.md"]);
        const w = faulty(f.vault, k, mode, "hot.md");
        await writerOn(w.v, f.store).writeBatch([added("hot.md", 6)]).catch(() => {});
        await check(f.root, f.vault, f.store, `emptied writeBatch k=${k}`, files);
        rmSync(f.root, { recursive: true, force: true });
      }
    });

    it(`a fold that empties the tail, every disk operation, mode "${mode}"`, async () => {
      const files = { "hot.md": "v2\n" };
      const seedTail = async (f: ReturnType<typeof fixture>) => {
        fs.writeFileSync(path.join(f.root, "hot.md"), "v1\n");
        await writerOn(f.vault, f.store).writeBatch([added("hot.md", 3)]);
        // The start-up repair removed the staging folder since.
        rmSync(path.join(f.root, ".obsidian/plugins", PLUGIN, ".runtime/push-queue-staging"), { recursive: true, force: true });
        fs.writeFileSync(path.join(f.root, "hot.md"), files["hot.md"]);
      };
      const ref = fixture();
      await seedTail(ref);
      const r = faulty(ref.vault, -1, mode, "hot.md");
      expect(await writerOn(r.v, ref.store).consolidateIntoTail([added("hot.md", 3)])).not.toBeNull();
      expect(fs.readdirSync(path.join(ref.root, ".obsidian/plugins", PLUGIN, ".runtime/push-queue"))).toEqual([]);
      const total = r.ops();
      expect(total).toBeGreaterThan(5);
      rmSync(ref.root, { recursive: true, force: true });
      for (let k = 1; k <= total; k++) {
        const f = fixture();
        await seedTail(f);
        const w = faulty(f.vault, k, mode, "hot.md");
        await writerOn(w.v, f.store).consolidateIntoTail([added("hot.md", 3)]).catch(() => {});
        await check(f.root, f.vault, f.store, `emptying fold k=${k}`, files);
        rmSync(f.root, { recursive: true, force: true });
      }
    });
  }
});

// Chapter 6, item 7 (owner, 2026-11-22): consolidating into the tail used
// to REWRITE its meta.json with a plain write — truncate, then write. A
// process killed inside that write (not even a power loss) left it torn;
// the drain's repair then discards the whole batch, and the Deleted-bin
// copies HANDED OFF in an earlier pass — whose only reference lives in that
// meta.json, the bin having released them — were reaped for good. Now the
// tail meta.json is written by atomicWriteFile; the batch repair puts a
// whole meta.json back from its .ges-tmp / .ges-bak first; and the store
// sweep's reference reader also reads those staging files, since during
// the rename meta.json does not exist for a moment.
describe.each([{ platform: "desktop" as const }, { platform: "mobile" as const }])(
  "🔑 a handed-off deletion survives a consolidation stopped anywhere ($platform)",
  ({ platform }) => {
    const PLUGIN = "git-easy-sync";
    const MUTATING = new Set(["write", "writeBinary", "rename", "remove", "mkdir", "rmdir", "append"]);
    const S = "d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0";
    beforeEach(() => setMockPlatform(platform));
    afterEach(() => setMockPlatform("desktop"));

    const fixture = async () => {
      const root = mkdtempSync(path.join(tmpdir(), "bw-item7-"));
      fs.mkdirSync(path.join(root, ".obsidian"), { recursive: true });
      const vault = new Vault(root);
      const store = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN });
      // The tail: a kept file, plus a deletion whose bin copy was handed
      // off in that earlier pass (the bin no longer holds it).
      fs.writeFileSync(path.join(root, "a.md"), "a\n");
      const shas = new Map([["gone.md", S]]);
      const bin = { peek: (p: string) => shas.get(p) ?? null, release: async (ps: string[]) => ps.forEach((p) => shas.delete(p)) };
      const writer = new BatchWriter({ workerClient: new WorkerClient(), vault: vault as never, selfPluginId: PLUGIN,
        syncStore: store, autoCanonicalize: () => false, logger: { info: () => {}, warn: () => {} }, deletedBin: bin });
      await writer.writeBatch([{ kind: "added", path: "a.md", size: 2, mtime: 1 }, { kind: "deleted", path: "gone.md" } as FileChange]);
      expect(shas.size).toBe(0);
      fs.writeFileSync(path.join(root, "b.md"), "b\n");
      return { root, vault, store, bin };
    };
    // The k-th mutating call stops the process; a write is TORN first (the
    // file truncated and half written), as a kill inside the write leaves it.
    const killedAt = (vault: Vault, k: number, onEachOp?: () => Promise<void>) => {
      let n = 0;
      let dead = false;
      const real = vault.adapter as unknown as Record<string, (...x: unknown[]) => unknown>;
      const adapter = new Proxy({}, {
        get: (_t, m: string) => async (...a: unknown[]) => {
          if (MUTATING.has(m)) {
            if (onEachOp) await onEachOp();
            if (dead) throw new Error("process gone");
            n++;
            if (n === k) {
              dead = true;
              if (m === "write" && typeof a[1] === "string") await real.write(a[0], (a[1] as string).slice(0, Math.floor((a[1] as string).length / 2)));
              if (m === "writeBinary" && a[1] instanceof ArrayBuffer) await real.writeBinary(a[0], (a[1] as ArrayBuffer).slice(0, Math.floor((a[1] as ArrayBuffer).byteLength / 2)));
              throw new Error(`killed at ${m} #${n}`);
            }
          }
          return real[m](...a);
        },
      });
      return { v: { configDir: vault.configDir, adapter }, ops: () => n };
    };
    const consolidate = (v: unknown, store: SyncStore, bin: unknown) =>
      new BatchWriter({ workerClient: new WorkerClient(), vault: v as never, selfPluginId: PLUGIN, syncStore: store,
        autoCanonicalize: () => false, logger: { info: () => {}, warn: () => {} }, deletedBin: bin as never })
        .consolidateIntoTail([{ kind: "added", path: "b.md", size: 2, mtime: 1 }]);

    it("killed at every disk operation, repaired in onload's order → the deletion's copy is still referenced", async () => {
      const ref = await fixture();
      const r = killedAt(ref.vault, -1);
      await consolidate(r.v, ref.store, ref.bin);
      const total = r.ops();
      rmSync(ref.root, { recursive: true, force: true });
      expect(total).toBeGreaterThan(2);
      for (let k = 1; k <= total; k++) {
        const f = await fixture();
        await consolidate(killedAt(f.vault, k).v, f.store, f.bin).catch(() => {});
        await new BatchClaimer({ vault: f.vault as never, selfPluginId: PLUGIN, syncStore: f.store,
          logger: { info: () => {}, warn: () => {} } }).recoverStaleCommitClaims();
        const refs = await collectQueueReferencedShas(f.vault as never, PLUGIN);
        expect(refs.has(S), `k=${k}: the handed-off deletion's copy is still referenced`).toBe(true);
        rmSync(f.root, { recursive: true, force: true });
      }
    });

    // The OTHER metafile rewrite (advisor review): the batch repair drops
    // entries it cannot complete and rewrites meta.json — with a plain write
    // it tore the same way. Killed at every disk op of the repair itself,
    // repaired again: the reference survives.
    it("the repair's own rewrite, killed at every disk operation, then repaired again → still referenced", async () => {
      const seed = async () => {
        const f = await fixture();
        await consolidate(f.vault, f.store, f.bin); // a tail with gone.md(S), a.md, b.md
        const q = path.join(f.root, ".obsidian/plugins", PLUGIN, ".runtime/push-queue");
        const dir = path.join(q, fs.readdirSync(q)[0]);
        const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
        // b.md's bytes went missing and the vault now holds something else:
        // the repair cannot complete it and drops the entry, rewriting meta.json.
        const b = meta.entries.find((e: { path: string }) => e.path === "b.md");
        fs.rmSync(path.join(f.root, ".obsidian/plugins", PLUGIN, ".runtime/sync_store", b.sha), { force: true });
        fs.writeFileSync(path.join(f.root, "b.md"), "changed since\n");
        fs.writeFileSync(path.join(dir, ATTEMPTED_COMMIT_MARKER), "");
        return f;
      };
      const repair = (v: unknown, store: SyncStore) =>
        new BatchClaimer({ vault: v as never, selfPluginId: PLUGIN, syncStore: store,
          logger: { info: () => {}, warn: () => {} } }).recoverStaleCommitClaims();
      const ref = await seed();
      const r = killedAt(ref.vault, -1);
      await repair(r.v, ref.store);
      const total = r.ops();
      rmSync(ref.root, { recursive: true, force: true });
      expect(total, "the repair rewrites the metafile").toBeGreaterThan(1);
      for (let k = 1; k <= total; k++) {
        const f = await seed();
        await repair(killedAt(f.vault, k).v, f.store).catch(() => {});
        await repair(f.vault, f.store);
        const refs = await collectQueueReferencedShas(f.vault as never, PLUGIN);
        expect(refs.has(S), `repair k=${k}: the handed-off deletion's copy is still referenced`).toBe(true);
        rmSync(f.root, { recursive: true, force: true });
      }
    });

    it("a sweep reading the queue at ANY moment of a consolidation sees the reference", async () => {
      const f = await fixture();
      const seen: boolean[] = [];
      const w = killedAt(f.vault, -1, async () => {
        seen.push((await collectQueueReferencedShas(f.vault as never, PLUGIN)).has(S));
      });
      await consolidate(w.v, f.store, f.bin);
      seen.push((await collectQueueReferencedShas(f.vault as never, PLUGIN)).has(S));
      expect(seen.length).toBeGreaterThan(2);
      expect(seen.every(Boolean), `seen: ${seen.join(",")}`).toBe(true);
      rmSync(f.root, { recursive: true, force: true });
    });
  },
);

// Chapter 6 (the owner's 2026-11-22 decision, applied 2026-11-27): the
// SECOND metafile rewrite. When a file
// changes between the Commit's hash pass and its blob pass, writeBlobs drops
// that entry and rewrites meta.json — and it did so with a plain write, a
// site the 2026-11-22 decision missed. The Deleted bin has already released
// the batch's deletions by then (the hand-off runs before the bytes, in a new
// batch and in a fold alike), so a process killed inside that write tore the
// only reference to their copies: the repair discards the batch, and the
// store sweep reaps them. Now the rewrite is crash-safe too. (The FIRST
// write of a new batch's meta.json stays plain: it runs before the hand-off,
// so tearing it discards a batch the next Commit simply builds again.)
describe.each([{ platform: "desktop" as const }, { platform: "mobile" as const }])(
  "🔑 a handed-off deletion survives a stop inside the rewrite after a dropped entry ($platform)",
  ({ platform }) => {
    const PLUGIN = "git-easy-sync";
    const MUTATING = new Set(["write", "writeBinary", "rename", "remove", "mkdir", "rmdir", "append"]);
    const S = "d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0";
    beforeEach(() => setMockPlatform(platform));
    afterEach(() => setMockPlatform("desktop"));

    type Bin = { peek: (p: string) => string | null; release: (ps: string[]) => Promise<void>; holds: () => boolean };
    const makeBin = (handedOffAlready: boolean): Bin => {
      const shas = new Map(handedOffAlready ? [] : [["gone.md", S]]);
      return {
        peek: (p) => shas.get(p) ?? null,
        release: async (ps) => ps.forEach((p) => shas.delete(p)),
        holds: () => shas.has("gone.md"),
      };
    };
    // hot.md reads "hot\n" in the hash pass and something else in the blob
    // pass (an edit landing between them); the k-th mutating call stops the
    // process, a write TORN first, as a kill inside the write leaves it.
    const live = (vault: Vault, k: number) => {
      let n = 0;
      let dead = false;
      let hotReads = 0;
      const real = vault.adapter as unknown as Record<string, (...x: unknown[]) => unknown>;
      const adapter = new Proxy({}, {
        get: (_t, m: string) => async (...a: unknown[]) => {
          if (m === "readBinary" && a[0] === "hot.md" && ++hotReads >= 2) {
            return new TextEncoder().encode("hot, edited meanwhile\n").buffer;
          }
          if (MUTATING.has(m)) {
            if (dead) throw new Error("process gone");
            n++;
            if (n === k) {
              dead = true;
              if (m === "write" && typeof a[1] === "string") await real.write(a[0], (a[1] as string).slice(0, Math.floor((a[1] as string).length / 2)));
              if (m === "writeBinary" && a[1] instanceof ArrayBuffer) await real.writeBinary(a[0], (a[1] as ArrayBuffer).slice(0, Math.floor((a[1] as ArrayBuffer).byteLength / 2)));
              throw new Error(`killed at ${m} #${n}`);
            }
          }
          return real[m](...a);
        },
      });
      return { v: { configDir: vault.configDir, adapter }, ops: () => n };
    };
    const writer = (v: unknown, store: SyncStore, bin: Bin) =>
      new BatchWriter({ workerClient: new WorkerClient(), vault: v as never, selfPluginId: PLUGIN, syncStore: store,
        autoCanonicalize: () => false, logger: { info: () => {}, warn: () => {} }, deletedBin: bin as never });
    const changes: FileChange[] = [
      { kind: "added", path: "a.md", size: 2, mtime: 1 },
      { kind: "added", path: "hot.md", size: 4, mtime: 1 },
      { kind: "deleted", path: "gone.md" } as FileChange,
    ];

    const shapes = [
      {
        name: "a new batch",
        seed: async (root: string, vault: Vault, store: SyncStore) => ({ bin: makeBin(false), store, root, vault }),
        run: (v: unknown, s: SyncStore, bin: Bin) => writer(v, s, bin).writeBatch(changes),
      },
      {
        name: "a fold into the tail",
        seed: async (root: string, vault: Vault, store: SyncStore) => {
          // The tail already holds the deletion, handed off in that earlier pass.
          const bin = makeBin(false);
          await writer(vault, store, bin).writeBatch([changes[0], changes[2]]);
          expect(bin.holds()).toBe(false);
          return { bin, store, root, vault };
        },
        run: (v: unknown, s: SyncStore, bin: Bin) => writer(v, s, bin).consolidateIntoTail([changes[1]]),
      },
    ];

    it.each(shapes)("$name, killed at every disk operation, repaired → the deletion's copy is still referenced", async (shape) => {
      const fixture = async () => {
        const root = mkdtempSync(path.join(tmpdir(), "bw-reduced-"));
        fs.mkdirSync(path.join(root, ".obsidian"), { recursive: true });
        fs.writeFileSync(path.join(root, "a.md"), "a\n");
        fs.writeFileSync(path.join(root, "hot.md"), "hot\n");
        const vault = new Vault(root);
        const store = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN });
        return shape.seed(root, vault, store);
      };
      // The reference run: the entry IS dropped, so the rewrite IS reached.
      const ref = await fixture();
      const r = live(ref.vault, -1);
      await shape.run(r.v, ref.store, ref.bin);
      const total = r.ops();
      const q = path.join(ref.root, ".obsidian/plugins", PLUGIN, ".runtime/push-queue");
      const meta = JSON.parse(fs.readFileSync(path.join(q, fs.readdirSync(q)[0], "meta.json"), "utf8"));
      expect(meta.entries.map((e: { path: string }) => e.path).sort()).toEqual(["a.md", "gone.md"]);
      rmSync(ref.root, { recursive: true, force: true });

      for (let k = 1; k <= total; k++) {
        const f = await fixture();
        await shape.run(live(f.vault, k).v, f.store, f.bin).catch(() => {});
        await new BatchClaimer({ vault: f.vault as never, selfPluginId: PLUGIN, syncStore: f.store,
          logger: { info: () => {}, warn: () => {} } }).recoverStaleCommitClaims();
        const refs = await collectQueueReferencedShas(f.vault as never, PLUGIN);
        expect(refs.has(S) || f.bin.holds(), `k=${k}/${total}: the deletion's copy is still referenced or in the bin`).toBe(true);
        rmSync(f.root, { recursive: true, force: true });
      }
    });
  },
);
