import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Vault } from "../../mock-obsidian";
import SyncStore from "../../src/sync2/sync-store";
import DrainJournal from "../../src/sync2/drain-journal";
import NetworkBoundary from "../../src/sync2/network-boundary";
import ConflictStoreV2 from "../../src/sync2/conflict-store-v2";
import SiblingTx from "../../src/sync2/sibling-tx";
import HotMetadataStore from "../../src/sync2/hot-metadata";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import DeletedStore from "../../src/diff2/deleted-store";
import ChangeDetector, { type ScanScope } from "../../src/sync2/change-detector";
import BatchWriter from "../../src/sync2/batch-writer";
import BatchClaimer, { takeBatchOutOfQueue } from "../../src/sync2/get-batch";
import WorkerClient from "../../src/worker/worker-client";
import GI from "../../src/gi";
import { drainOnce, DrainDeps, DrainResult } from "../../src/sync2/drain";
import { makeVaultFileReader } from "../../src/sync2/vault-file-reader";
import { mergeBlobsWithMainThreadDiff3 } from "../../src/sync2/diff3";
import { getChangedFilesFromGitHubRepo, DiscoveryClient } from "../../src/sync2/discovery";
import { calculateGitBlobSHA } from "../../src/utils";
import { FakeWorld, sha } from "./drain-harness";

// LINKS-TESTS.md §3, items 2–6 and 8 — the drain with REAL links on disk.
// Only GitHub is a fake (the drain suites' world). Everything between
// GitHub and the disk is production code: discovery's filter
// (getChangedFilesFromGitHubRepo asks isSyncable), the question "is this
// path a link, or behind one?" (ChangeDetector.checkSyncable with the
// drain's own scope, as Sync2Manager.drain opens it), and the writer and
// remover the drain writes through (makeVaultFileReader over a vault on
// disk, with the Deleted bin's capture before a removal, as main.ts wires
// it). The in-memory FakeVaultFiles never meets a link, and an honest
// discovery that skips isSyncable would hand the drain paths production
// never gives it — so neither is used here.
//
// S — the settings folder: a live link there is the vault's own folder or
// file (docs/tasks/LINKS.md Р15); N — an ordinary folder: a link is held.

const PLUGIN_ID = "git-easy-sync";
const CONFIG_DIR = ".obsidian";

// GitHub's compare and tree, read from the fake world: what discovery asks.
function discoveryClientOf(world: FakeWorld): DiscoveryClient {
  return {
    compare: async ({ base, head }) => {
      const status =
        base === head
          ? "identical"
          : world.isReachable(base, head)
            ? "ahead"
            : world.isReachable(head, base)
              ? "behind"
              : "diverged";
      const before = world.filesAt(base);
      const after = world.filesAt(head);
      const files: Array<{
        filename: string;
        status: string;
        sha: string | null;
        previous_filename?: string;
      }> = [];
      for (const p of new Set([...before.keys(), ...after.keys()])) {
        const was = before.get(p);
        const now = after.get(p);
        if (was?.sha === now?.sha) continue;
        files.push({
          filename: p,
          status: now === undefined ? "removed" : was === undefined ? "added" : "modified",
          sha: now?.sha ?? null,
        });
      }
      // As GitHub does: a file that left one path and appeared, unchanged,
      // under another is ONE entry, "renamed", the old path in
      // previous_filename (docs/sync2/04-drain.md, "Two ways to ask").
      for (const added of files.filter((f) => f.status === "added")) {
        const removed = files.find(
          (f) => f.status === "removed" && before.get(f.filename)?.sha === added.sha,
        );
        if (removed === undefined) continue;
        files.splice(files.indexOf(removed), 1);
        added.status = "renamed";
        added.previous_filename = removed.filename;
      }
      return { status, files };
    },
    // Counted with the drain's own reads: every read of the whole list.
    getRepoTree: async ({ sha: at }) => {
      world.treeReads.push(at);
      return {
        files: [...world.filesAt(at)].map(([p, f]) => ({ path: p, sha: f.sha, size: f.bytes.byteLength })),
        truncated: world.truncateTrees,
      };
    },
  };
}

describe("the drain with real links on disk (LINKS-TESTS §3)", () => {
  let root: string;
  let vault: Vault;
  let world: FakeWorld;
  let baselines: FileBaselinesStore;
  let detector: ChangeDetector;
  let syncStore: SyncStore;
  let journal: DrainJournal;
  let conflictStore: ConflictStoreV2;
  let siblingTx: SiblingTx;
  let deletedStore: DeletedStore;
  let hotStore: HotMetadataStore;
  let writer: BatchWriter;
  let claimer: BatchClaimer;
  let baseCommit: string | null;
  let logLines: string[];
  const outside: string[] = [];

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drain-links-")));
    fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true });
    vault = new Vault(root);
    world = new FakeWorld();
    const hot = new HotMetadataStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    await hot.load();
    hotStore = hot;
    baselines = new FileBaselinesStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    detector = new ChangeDetector({
      vault: vault as never,
      hotMeta: hot,
      baselines,
      gi: new GI(root),
      configDir: CONFIG_DIR,
      selfPluginId: PLUGIN_ID,
      vaultRoot: root,
      syncConfigDir: () => true,
    } as ConstructorParameters<typeof ChangeDetector>[0]);
    syncStore = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    journal = new DrainJournal({ vault: vault as never, selfPluginId: PLUGIN_ID });
    conflictStore = new ConflictStoreV2({ vault: vault as never, selfPluginId: PLUGIN_ID });
    await conflictStore.load();
    siblingTx = new SiblingTx({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      store: conflictStore,
      computeSha: calculateGitBlobSHA,
      generateGuid: () => `guid-${Math.random().toString(36).slice(2)}`,
    });
    deletedStore = new DeletedStore({ vault: vault as never, selfPluginId: PLUGIN_ID, syncStore });
    await deletedStore.load();
    writer = new BatchWriter({
      workerClient: new WorkerClient(),
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      autoCanonicalize: () => false,
      logger: { info: () => {}, warn: () => {} },
      now: () => new Date(1_700_000_400_000),
    });
    claimer = new BatchClaimer({ vault: vault as never, selfPluginId: PLUGIN_ID, syncStore });
    baseCommit = null;
    logLines = [];
    put(root, ".gitignore", "!/.editorconfig\n");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    for (const d of outside.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function put(base: string, rel: string, content: string): void {
    const abs = path.join(base, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const outsideFolder = (files: Record<string, string> = {}): string => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drain-links-ext-")));
    outside.push(d);
    for (const [rel, content] of Object.entries(files)) put(d, rel, content);
    return d;
  };
  const linkAt = (target: string, at: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, at)), { recursive: true });
    fs.symlinkSync(target, path.join(root, at));
  };
  const isLink = (rel: string): boolean => fs.lstatSync(path.join(root, rel)).isSymbolicLink();
  const exists = (abs: string): boolean => {
    try {
      fs.lstatSync(abs);
      return true;
    } catch {
      return false;
    }
  };
  const read = (abs: string): string => fs.readFileSync(abs, "utf8");
  // The device and GitHub agree on a path: its baseline as a Commit records
  // it, from the file's stat on disk (through the link, as the walk sees it).
  const agreed = async (rel: string, content: string): Promise<void> => {
    const st = fs.statSync(path.join(root, rel));
    await baselines.set(rel, { baselineSha: await sha(content), mtime: st.mtimeMs, size: st.size });
  };
  const leftovers = (dir: string): string[] =>
    fs.readdirSync(dir).filter((n) => n.includes(".ges-tmp") || n.includes(".ges-bak"));

  // The drain's dependencies for one operation, as Sync2Manager builds them:
  // "is this path synchronized?" and "which link holds it?" answered with
  // the drain's own scope; the device's records (the pointer is `baseCommit`,
  // the links to ask again about are the real records store); the real queue.
  const deps = (scope: ScanScope, client = world.makeClient()): DrainDeps => {
    const isSyncable = (p: string): Promise<boolean> => detector.checkSyncable(p, scope);
    const heldBy = (p: string): Promise<string | null> => detector.heldBy(p, scope);
    const linkHolding = (p: string): Promise<string | null> => detector.linkHolding(p, scope);
    return {
    vault: vault as never,
    selfPluginId: PLUGIN_ID,
    client,
    syncStore,
    journal,
    network: new NetworkBoundary({ vault: vault as never, selfPluginId: PLUGIN_ID }),
    claimBatch: () => claimer.getBatch(),
    removeBatchDir: (dir) => takeBatchOutOfQueue(vault as never, PLUGIN_ID, dir),
    baselines: {
      get: (p) => baselines.get(p),
      getMany: (paths) => baselines.getMany(paths),
      setMany: (entries) => baselines.setMany(entries),
      removeMany: (paths) => baselines.removeMany(paths),
      hasAny: async () => (await baselines.allPaths()).length > 0,
      listUnder: async (prefix) => {
        const under = (await baselines.allPaths()).filter((p) => p.startsWith(prefix));
        const found = await baselines.getMany(under);
        return under.flatMap((p) => {
          const b = found.get(p);
          return b === undefined ? [] : [{ path: p, ...b }];
        });
      },
    },
    discoverChangedFiles: (base, head) =>
      getChangedFilesFromGitHubRepo(
        { client: discoveryClientOf(world), baselines, isSyncable, heldBy },
        base,
        head,
      ),
    hot: {
      getLastSyncCommitSha: () => baseCommit,
      getConflictBranch: () => null,
      getHeldPluginUpdates: () => ({}) as never,
      getRecheckLinks: () => hotStore.getRecheckLinks(),
      update: async (f) => {
        // One write, as the records store makes it: the names first, so a
        // failed write leaves the pointer where it was.
        if (f.recheckLinks !== undefined) await hotStore.update({ recheckLinks: f.recheckLinks });
        if (f.lastSyncCommitSha !== undefined) baseCommit = f.lastSyncCommitSha;
      },
    },
    conflictStore,
    siblingTx,
    tokenExpired: async () => false,
    isSyncable,
    heldBy,
    linkHolding,
    vaultFiles: makeVaultFileReader({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      autoCanonicalize: () => false,
      computeSha: calculateGitBlobSHA,
      trashHooks: { captureForDelete: async (p) => void (await deletedStore.captureForDelete(p)) },
    }),
    mergeBlobs: mergeBlobsWithMainThreadDiff3,
    computeSha: calculateGitBlobSHA,
    maxAutoMergeFileSize: () => 10_000_000,
    deviceLabel: () => "test-device",
    commitMessage: () => "Sync at test (test-device)",
    mergeMessage: () => "Merge conflict branch (test-device)",
    now: () => 1_700_000_500_000,
    logger: { info: (m) => void logLines.push(m), warn: (m) => void logLines.push(m) },
    };
  };

  // One drain, as Sync2Manager.drain runs it: its own scope, opened after
  // the links are in place (the link sets are kept per operation), closed
  // at its end. `adjust` changes a dependency for one test (a fault, a race).
  const drain = async (adjust?: (d: DrainDeps) => DrainDeps): Promise<DrainResult> => {
    const scope = await detector.beginScan();
    try {
      const d = deps(scope);
      return await drainOnce(adjust ? adjust(d) : d);
    } finally {
      detector.endScan(scope);
    }
  };
  // A full Commit, as the manager's: the changes the detector finds, written
  // into the queue as one batch.
  const commit = async (): Promise<void> => {
    await writer.writeBatch(await detector.findChanges());
  };

  // GitHub at C0 holds `files`; the device recorded C0 as its last sync.
  const agreedAt = async (files: Record<string, string>): Promise<void> => {
    baseCommit = await world.commitFiles(files);
    for (const [rel, content] of Object.entries(files)) await agreed(rel, content);
  };

  describe("S — a live link to a folder outside the vault", () => {
    it("🔑 a change from GitHub under it is written into the target; the link stays; the next Commit has nothing to send", async () => {
      const ext = outsideFolder({ "s.css": "s" });
      linkAt(ext, `${CONFIG_DIR}/snippets`);
      put(root, "Notes/a.md", "a");
      await agreedAt({ "Notes/a.md": "a", [`${CONFIG_DIR}/snippets/s.css`]: "s" });
      const c1 = await world.commitFiles({ [`${CONFIG_DIR}/snippets/s.css`]: "s2" });

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(read(path.join(ext, "s.css"))).toBe("s2");
      expect(isLink(`${CONFIG_DIR}/snippets`)).toBe(true);
      expect(fs.readlinkSync(path.join(root, CONFIG_DIR, "snippets"))).toBe(ext);
      expect(leftovers(ext)).toEqual([]);
      expect((await baselines.get(`${CONFIG_DIR}/snippets/s.css`))?.baselineSha).toBe(await sha("s2"));
      expect(baseCommit).toBe(c1);
      const after = (await detector.findChanges()).map((c) => `${c.kind} ${c.path}`);
      expect(after).not.toContain(`modified ${CONFIG_DIR}/snippets/s.css`);
      expect(after.filter((c) => c.includes("snippets"))).toEqual([]);
    });

    it("🔑 a deletion from GitHub of its last file removes the file in the target; the link and the emptied target stay", async () => {
      const ext = outsideFolder({ "s.css": "s" });
      linkAt(ext, `${CONFIG_DIR}/snippets`);
      await agreedAt({ [`${CONFIG_DIR}/snippets/s.css`]: "s" });
      await world.commitFiles({ [`${CONFIG_DIR}/snippets/s.css`]: null });

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(exists(path.join(ext, "s.css"))).toBe(false);
      expect(isLink(`${CONFIG_DIR}/snippets`)).toBe(true);
      expect(fs.readlinkSync(path.join(root, CONFIG_DIR, "snippets"))).toBe(ext);
      expect(fs.statSync(ext).isDirectory()).toBe(true);
      expect(await baselines.get(`${CONFIG_DIR}/snippets/s.css`)).toBeUndefined();
      // The Deleted bin kept what was removed, read through the link.
      expect(deletedStore.list().find((d) => d.path === `${CONFIG_DIR}/snippets/s.css`)?.sha).toBe(await sha("s"));
    });
  });

  describe("S — a dead link", () => {
    it("🔑 a change from GitHub under it is not written: nothing appears where the target was, the link and the baseline are as they were", async () => {
      const ext = outsideFolder({ "s.css": "s" });
      linkAt(ext, `${CONFIG_DIR}/snippets`);
      await agreedAt({ [`${CONFIG_DIR}/snippets/s.css`]: "s" });
      const unplugged = `${ext}-unplugged`;
      fs.renameSync(ext, unplugged); // the disk is gone: the link is dead
      outside.push(unplugged);
      await world.commitFiles({ [`${CONFIG_DIR}/snippets/s.css`]: "s2" });

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(exists(ext)).toBe(false);
      expect(isLink(`${CONFIG_DIR}/snippets`)).toBe(true);
      expect(fs.readlinkSync(path.join(root, CONFIG_DIR, "snippets"))).toBe(ext);
      expect(read(path.join(unplugged, "s.css"))).toBe("s");
      expect((await baselines.get(`${CONFIG_DIR}/snippets/s.css`))?.baselineSha).toBe(await sha("s"));
    });
  });

  describe("S — a live link to a file outside the vault", () => {
    it("🔑 a deletion from GitHub of the link's own path removes the link; the target is untouched", async () => {
      const ext = outsideFolder({ "t.css": "t" });
      put(root, `${CONFIG_DIR}/themes/keep.css`, "k");
      linkAt(path.join(ext, "t.css"), `${CONFIG_DIR}/themes/t.css`);
      await agreedAt({ [`${CONFIG_DIR}/themes/keep.css`]: "k", [`${CONFIG_DIR}/themes/t.css`]: "t" });
      await world.commitFiles({ [`${CONFIG_DIR}/themes/t.css`]: null });

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(exists(path.join(root, CONFIG_DIR, "themes", "t.css"))).toBe(false);
      expect(read(path.join(ext, "t.css"))).toBe("t");
      expect(await baselines.get(`${CONFIG_DIR}/themes/t.css`)).toBeUndefined();
      expect(deletedStore.list().find((d) => d.path === `${CONFIG_DIR}/themes/t.css`)?.sha).toBe(await sha("t"));
    });

    // INTERIM — as on the devices' build. The file-link step changes it
    // (owner, 2026-12-14): a live target gets the version, the link stays.
    it("🔑 a change from GitHub of the link's own path: an ordinary file takes the link's place; the target keeps its bytes (interim)", async () => {
      const ext = outsideFolder({ "t.css": "t" });
      linkAt(path.join(ext, "t.css"), `${CONFIG_DIR}/themes/t.css`);
      await agreedAt({ [`${CONFIG_DIR}/themes/t.css`]: "t" });
      await world.commitFiles({ [`${CONFIG_DIR}/themes/t.css`]: "t2" });

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(isLink(`${CONFIG_DIR}/themes/t.css`)).toBe(false);
      expect(read(path.join(root, CONFIG_DIR, "themes", "t.css"))).toBe("t2");
      expect(read(path.join(ext, "t.css"))).toBe("t");
      expect(leftovers(path.join(root, CONFIG_DIR, "themes"))).toEqual([]);
      expect(leftovers(ext)).toEqual([]);
    });
  });

  // A note moved on GitHub into a path this device does not synchronize.
  // GitHub's comparison reports the move as one entry, "renamed"; for the
  // drain it is a deletion of the old name and a change of the new one, and
  // the old name — synchronized here — is deleted like any other deletion
  // from GitHub. The new name is not written: behind a link nothing is, and
  // a rule keeps it out.
  describe("a note moved on GitHub into a path this device does not synchronize", () => {
    const moved = async (from: string, to: string, content: string): Promise<string> => {
      const before = baseCommit!;
      const head = await world.commitFiles({ [from]: null, [to]: content });
      // The comparison reports the move as GitHub does: one entry.
      expect((await discoveryClientOf(world).compare({ base: before, head })).files).toEqual([
        { filename: to, status: "renamed", sha: await sha(content), previous_filename: from },
      ]);
      return head;
    };

    it("🔑 into a folder behind a live link: the old note is deleted (into the Deleted bin); nothing is written into the target", async () => {
      const ext = outsideFolder({ "x.md": "x" });
      linkAt(ext, "Notes/ext");
      put(root, "Notes/a.md", "a");
      await agreedAt({ "Notes/a.md": "a" });
      const c1 = await moved("Notes/a.md", "Notes/ext/a.md", "a");

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(exists(path.join(root, "Notes/a.md"))).toBe(false);
      expect(deletedStore.list().find((d) => d.path === "Notes/a.md")?.sha).toBe(await sha("a"));
      expect(await baselines.get("Notes/a.md")).toBeUndefined();
      expect(isLink("Notes/ext")).toBe(true);
      expect(fs.readdirSync(ext)).toEqual(["x.md"]);
      expect(await baselines.get("Notes/ext/a.md")).toBeUndefined();
      expect(baseCommit).toBe(c1);
      // The next Commit has nothing to send for either name.
      const after = (await detector.findChanges()).map((c) => `${c.kind} ${c.path}`);
      expect(after.filter((c) => c.includes("a.md"))).toEqual([]);
    });

    it("🔑 into a folder behind a dead link: the old note is deleted; nothing appears where the target was", async () => {
      const ext = outsideFolder({ "x.md": "x" });
      linkAt(ext, "Notes/ext");
      put(root, "Notes/a.md", "a");
      await agreedAt({ "Notes/a.md": "a" });
      const unplugged = `${ext}-unplugged`;
      fs.renameSync(ext, unplugged); // the disk is gone: the link is dead
      outside.push(unplugged);
      await moved("Notes/a.md", "Notes/ext/a.md", "a");

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(exists(path.join(root, "Notes/a.md"))).toBe(false);
      expect(await baselines.get("Notes/a.md")).toBeUndefined();
      expect(exists(ext)).toBe(false);
      expect(isLink("Notes/ext")).toBe(true);
      expect(fs.readdirSync(unplugged)).toEqual(["x.md"]);
    });

    it("🔑 into a folder a .gitignore rule keeps out: the old note is deleted; the new one is not written", async () => {
      put(root, ".gitignore", "!/.editorconfig\nArchive/\n");
      put(root, "Notes/a.md", "a");
      await agreedAt({ "Notes/a.md": "a" });
      await moved("Notes/a.md", "Archive/a.md", "a");

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(exists(path.join(root, "Notes/a.md"))).toBe(false);
      expect(await baselines.get("Notes/a.md")).toBeUndefined();
      expect(exists(path.join(root, "Archive"))).toBe(false);
    });

    it("the old note edited here and not yet sent: the edit is kept (an edit beats a deletion), and the next Commit sends it", async () => {
      const ext = outsideFolder({ "x.md": "x" });
      linkAt(ext, "Notes/ext");
      put(root, "Notes/a.md", "a");
      await agreedAt({ "Notes/a.md": "a" });
      put(root, "Notes/a.md", "a-local");
      await moved("Notes/a.md", "Notes/ext/a.md", "a");

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(read(path.join(root, "Notes/a.md"))).toBe("a-local");
      expect(fs.readdirSync(ext)).toEqual(["x.md"]);
      const after = (await detector.findChanges()).map((c) => `${c.kind} ${c.path}`);
      expect(after.filter((c) => c.endsWith(" Notes/a.md") && !c.startsWith("deleted"))).toHaveLength(1);
    });
  });

  // A name whose type changed on GitHub — a file became a link, or a link a
  // file — is two entries in GitHub's comparison, "removed" and "added", in
  // an order it does not promise (docs/tasks/LINKS.md Р19, section 6). The
  // fake world keeps no types, so the comparison here reports the change as
  // GitHub does, in the order the test asks. Until the receiving side knows
  // types, a link from GitHub arrives as an ordinary file holding its path.
  describe("a name GitHub reports twice (its type changed): the device gets what GitHub holds, in either order", () => {
    const reportedTwice = (name: string, order: "removed first" | "added first") =>
      (d: DrainDeps): DrainDeps => ({
        ...d,
        discoverChangedFiles: (base, head) => {
          const plain = discoveryClientOf(world);
          return getChangedFilesFromGitHubRepo(
            {
              client: {
                ...plain,
                compare: async (a) => {
                  const r = await plain.compare(a);
                  const files = r.files.flatMap((f) => {
                    if (f.filename !== name || f.status !== "modified") return [f];
                    const pair = [
                      { filename: name, status: "removed", sha: null },
                      { filename: name, status: "added", sha: f.sha },
                    ];
                    return order === "removed first" ? pair : [pair[1], pair[0]];
                  });
                  expect(files.filter((f) => f.filename === name)).toHaveLength(2);
                  return { ...r, files };
                },
              },
              baselines,
              isSyncable: (p) => d.isSyncable(p),
              heldBy: d.heldBy,
            },
            base,
            head,
          );
        },
      });

    for (const order of ["removed first", "added first"] as const) {
      it(`🔑 ${order}: a note became a link on GitHub — the device holds the link's path as a file; nothing in the Deleted bin; nothing to send`, async () => {
        put(root, "Notes/x.md", "a note\n");
        await agreedAt({ "Notes/x.md": "a note\n" });
        const c1 = await world.commitFiles({ "Notes/x.md": "target.md" });

        const r = await drain(reportedTwice("Notes/x.md", order));

        expect(r.status).toBe("ok");
        expect(read(path.join(root, "Notes/x.md"))).toBe("target.md");
        expect((await baselines.get("Notes/x.md"))?.baselineSha).toBe(await sha("target.md"));
        expect(deletedStore.list().filter((d) => d.path === "Notes/x.md")).toEqual([]);
        expect(baseCommit).toBe(c1);
        expect((await detector.findChanges()).filter((c) => c.path === "Notes/x.md")).toEqual([]);
      });

      it(`🔑 ${order}: a link became a note on GitHub — the device holds the note`, async () => {
        // The link arrived earlier as what it is on this build: a file
        // holding its path.
        put(root, "Notes/l", "plain.md");
        await agreedAt({ "Notes/l": "plain.md" });
        const c1 = await world.commitFiles({ "Notes/l": "now a note\n" });

        const r = await drain(reportedTwice("Notes/l", order));

        expect(r.status).toBe("ok");
        expect(read(path.join(root, "Notes/l"))).toBe("now a note\n");
        expect((await baselines.get("Notes/l"))?.baselineSha).toBe(await sha("now a note\n"));
        expect(baseCommit).toBe(c1);
        expect((await detector.findChanges()).filter((c) => c.path === "Notes/l")).toEqual([]);
      });

      // The note edited here and not yet sent when GitHub's change arrives:
      // the outcome is the ordinary one — the same as for a note GitHub
      // changed in place (one "modified" entry, the control) — in a drain
      // alone and in a Commit, then a drain. Read in the wrong order, the
      // name was a deletion, the edit beat it, and the device sent the note
      // over what GitHub holds.
      for (const shape of ["a drain alone", "a Commit, then a drain"] as const) {
        it(`🔑 ${order}, ${shape}: the note edited here, unsent — the same outcome as for a note GitHub changed in place`, async () => {
          put(root, "Notes/x.md", "a note\n");
          put(root, "Plain/x.md", "a note\n");
          await agreedAt({ "Notes/x.md": "a note\n", "Plain/x.md": "a note\n" });
          await world.commitFiles({ "Notes/x.md": "target.md", "Plain/x.md": "target.md" });
          put(root, "Notes/x.md", "edited here\n");
          put(root, "Plain/x.md", "edited here\n");

          if (shape === "a Commit, then a drain") await commit();
          const r = await drain(reportedTwice("Notes/x.md", order));

          expect(r.status).toBe("ok");
          const holds = (dir: string): string[] =>
            fs
              .readdirSync(path.join(root, dir))
              .map((n) => `${n.includes(".conflict-") ? "copy" : n}: ${read(path.join(root, dir, n))}`)
              .sort();
          const atHead = (p: string): string | null => {
            const f = world.headFiles().get(p);
            return f === undefined ? null : Buffer.from(f.bytes).toString("utf8");
          };
          expect(holds("Plain").join(" | ")).toContain("edited here");
          expect(holds("Notes")).toEqual(holds("Plain"));
          expect(atHead("Notes/x.md")).toBe(atHead("Plain/x.md"));
          expect(deletedStore.list().filter((d) => d.path === "Notes/x.md")).toEqual([]);
        });
      }
    }
  });

  describe("the whole tree read from GitHub (first Sync, Reset, a rewritten history)", () => {
    // GitHub holds files under both links and one ordinary note.
    const REMOTE = {
      "Notes/b.md": "b",
      "Notes/ext/a.md": "remote-a",
      "Notes/ext/c.md": "c",
      [`${CONFIG_DIR}/snippets/s.css`]: "s",
    };

    it("🔑 a first Sync: nothing is written behind the link in an ordinary folder; under the live settings link the file lands in the target", async () => {
      const extN = outsideFolder({ "a.md": "local-a" });
      const extS = outsideFolder();
      linkAt(extN, "Notes/ext");
      linkAt(extS, `${CONFIG_DIR}/snippets`);
      await world.commitFiles(REMOTE); // baseCommit stays null: no sync yet

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(read(path.join(root, "Notes/b.md"))).toBe("b");
      expect(fs.readdirSync(extN)).toEqual(["a.md"]);
      expect(read(path.join(extN, "a.md"))).toBe("local-a");
      expect(read(path.join(extS, "s.css"))).toBe("s");
      expect(isLink("Notes/ext")).toBe(true);
      expect(isLink(`${CONFIG_DIR}/snippets`)).toBe(true);
      expect(await baselines.get("Notes/ext/a.md")).toBeUndefined();
      expect(await baselines.get("Notes/ext/c.md")).toBeUndefined();
    });

    it("🔑 a rewritten history (the whole tree again, baselines kept): behind the ordinary-folder link nothing is written and its baseline is kept; under the settings link the file lands in the target", async () => {
      const extN = outsideFolder({ "a.md": "a" });
      const extS = outsideFolder();
      linkAt(extN, "Notes/ext");
      linkAt(extS, `${CONFIG_DIR}/snippets`);
      // Recorded before the link appeared: GitHub and the device agreed on
      // Notes/ext/a.md.
      baseCommit = await world.commitFiles({ "Notes/ext/a.md": "a" });
      await baselines.set("Notes/ext/a.md", { baselineSha: await sha("a"), mtime: 1, size: 1 });
      // A force push: a new root, the old base no longer behind the head.
      world.head = null;
      await world.commitFiles(REMOTE);

      const r = await drain();

      expect(r.status).toBe("ok");
      expect(read(path.join(root, "Notes/b.md"))).toBe("b");
      expect(fs.readdirSync(extN)).toEqual(["a.md"]);
      expect(read(path.join(extN, "a.md"))).toBe("a");
      expect((await baselines.get("Notes/ext/a.md"))?.baselineSha).toBe(await sha("a"));
      expect(read(path.join(extS, "s.css"))).toBe("s");
      expect(isLink("Notes/ext")).toBe(true);
      expect(isLink(`${CONFIG_DIR}/snippets`)).toBe(true);
    });
  });

  // LINKS-TESTS.md item 22 — the re-ask (docs/tasks/LINKS.md, section 7,
  // step 1). While a link holds a path, the drain skips GitHub's change to
  // it and moves its pointer on: no later comparison names that change
  // again. So the drain writes down the link's name, and once the name is
  // reachable again it reads the repository list once, compares the
  // records under the name with it, and receives what it missed as an
  // ordinary receive would. Each test runs in the shapes a device runs:
  // a drain alone (an automatic run with "Sync starts with commit" off) and
  // a Commit, then a drain.
  describe("the re-ask: what GitHub changed while a link held the path arrives once the link is gone", () => {
    const noted = (): string[] => hotStore.getRecheckLinks();
    const SHAPES = [
      ["a drain alone", () => drain()],
      [
        "a Commit, then a drain",
        async () => {
          await commit();
          return drain();
        },
      ],
    ] as const;
    // Notes/ext — a link to a folder outside the vault, holding notes the
    // device and GitHub agreed on (recorded before the link appeared; a held
    // path keeps its record).
    const heldFolder = async (files: Record<string, string>): Promise<string> => {
      const ext = outsideFolder(files);
      linkAt(ext, "Notes/ext");
      await agreedAt(Object.fromEntries(Object.entries(files).map(([k, v]) => [`Notes/ext/${k}`, v])));
      return ext;
    };
    // The link removed and its folder put back as it was.
    const putBack = (ext: string): void => {
      fs.unlinkSync(path.join(root, "Notes/ext"));
      fs.cpSync(ext, path.join(root, "Notes/ext"), { recursive: true });
    };
    const atHead = (p: string): string | null => {
      const f = world.headFiles().get(p);
      return f === undefined ? null : Buffer.from(f.bytes).toString("utf8");
    };
    // A fresh start of the plugin over the same vault: the records read back
    // from disk.
    const restart = async (): Promise<void> => {
      hotStore = new HotMetadataStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
      await hotStore.load();
    };
    // The power goes as the drain writes its pointer at the end.
    const powerLossAtThePointer = (d: DrainDeps): DrainDeps => ({
      ...d,
      hot: {
        ...d.hot,
        update: async (f) => {
          if (f.lastSyncCommitSha !== undefined) throw new Error("power loss");
          return d.hot.update(f);
        },
      },
    });
    const reaskLines = (): string[] => logLines.filter((l) => l.startsWith("asked GitHub again about"));

    it.each(SHAPES)(
      "🔑 %s: the link removed, its folder put back unchanged → GitHub's version arrives; the line is dropped; one read of the list, one log line",
      async (_shape, sync) => {
        const ext = await heldFolder({ "a.md": "base\n" });
        await world.commitFiles({ "Notes/ext/a.md": "B\n" });

        expect((await sync()).status).toBe("ok");
        // (A Commit sends the vault's root .gitignore, new to GitHub here.)
        const h1 = world.head!;
        expect(baseCommit).toBe(h1);
        expect(read(path.join(ext, "a.md"))).toBe("base\n");
        expect(noted()).toEqual(["Notes/ext"]);
        expect(world.treeReads).toEqual([]);

        putBack(ext);
        expect((await sync()).status).toBe("ok");
        expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
        expect((await baselines.get("Notes/ext/a.md"))?.baselineSha).toBe(await sha("B\n"));
        expect(noted()).toEqual([]);
        expect(world.treeReads).toEqual([h1]);
        expect(world.head).toBe(h1);
        expect(reaskLines()).toEqual(["asked GitHub again about Notes/ext: 1 changed, 0 deleted, 0 new"]);

        // Nothing more: the next Sync asks nothing and sends nothing.
        expect((await sync()).status).toBe("ok");
        expect(world.treeReads).toEqual([h1]);
        expect(world.head).toBe(h1);
      },
    );

    it.each(SHAPES)(
      "🔑 %s: put back and edited here → a three-way merge on the real base, as an ordinary receive",
      async (shape, sync) => {
        const ext = await heldFolder({ "a.md": "1\n2\n3\n" });
        await world.commitFiles({ "Notes/ext/a.md": "1B\n2\n3\n" });
        await sync();
        expect(noted()).toEqual(["Notes/ext"]);

        putBack(ext);
        put(root, "Notes/ext/a.md", "1\n2\n3A\n");
        expect((await sync()).status).toBe("ok");
        expect(read(path.join(root, "Notes/ext/a.md"))).toBe("1B\n2\n3A\n");
        expect(fs.readdirSync(path.join(root, "Notes/ext"))).toEqual(["a.md"]);
        expect(noted()).toEqual([]);
        if (shape === "a Commit, then a drain") expect(atHead("Notes/ext/a.md")).toBe("1B\n2\n3A\n");
      },
    );

    it.each(SHAPES)(
      "🔑 %s: the link removed and nothing put back → the same outcome as for an ordinary folder removed here while GitHub changed its note",
      async (_shape, sync) => {
        const ext = outsideFolder({ "a.md": "base\n" });
        linkAt(ext, "Notes/ext");
        put(root, "Plain/a.md", "base\n");
        await agreedAt({ "Notes/ext/a.md": "base\n", "Plain/a.md": "base\n" });
        await world.commitFiles({ "Notes/ext/a.md": "B\n", "Plain/a.md": "B\n" });
        // The control: an ordinary folder, removed here.
        fs.rmSync(path.join(root, "Plain"), { recursive: true });
        expect((await sync()).status).toBe("ok");
        expect(noted()).toEqual(["Notes/ext"]);

        fs.unlinkSync(path.join(root, "Notes/ext"));
        expect((await sync()).status).toBe("ok");
        // What each folder holds: the note, and conflict copies by content.
        const holds = (dir: string): string[] => {
          const abs = path.join(root, dir);
          if (!exists(abs)) return [];
          return fs
            .readdirSync(abs)
            .map((n) => `${n.includes(".conflict-") ? "copy" : n}: ${read(path.join(abs, n))}`)
            .sort();
        };
        expect(holds("Plain").length).toBeGreaterThan(0);
        expect(holds("Notes/ext")).toEqual(holds("Plain"));
        expect(atHead("Notes/ext/a.md")).toBe(atHead("Plain/a.md"));
        expect(noted()).toEqual([]);
        expect(read(path.join(ext, "a.md"))).toBe("base\n");
      },
    );

    it.each(SHAPES)(
      "🔑 %s: a file GitHub deleted goes to the Deleted bin; a file GitHub added arrives",
      async (_shape, sync) => {
        const ext = await heldFolder({ "a.md": "a\n", "gone.md": "g\n" });
        await world.commitFiles({ "Notes/ext/gone.md": null, "Notes/ext/new.md": "n\n" });
        await sync();
        expect(noted()).toEqual(["Notes/ext"]);
        expect(fs.readdirSync(ext).sort()).toEqual(["a.md", "gone.md"]);

        putBack(ext);
        expect((await sync()).status).toBe("ok");
        expect(fs.readdirSync(path.join(root, "Notes/ext")).sort()).toEqual(["a.md", "new.md"]);
        expect(read(path.join(root, "Notes/ext/new.md"))).toBe("n\n");
        expect(deletedStore.list().find((d) => d.path === "Notes/ext/gone.md")?.sha).toBe(await sha("g\n"));
        expect(await baselines.get("Notes/ext/gone.md")).toBeUndefined();
        expect((await baselines.get("Notes/ext/new.md"))?.baselineSha).toBe(await sha("n\n"));
        expect(noted()).toEqual([]);
        expect(reaskLines()).toEqual(["asked GitHub again about Notes/ext: 0 changed, 1 deleted, 1 new"]);
      },
    );

    it("🔑 while the link holds the path: nothing is asked of GitHub, however many drains and changes; the name is one line", async () => {
      const ext = await heldFolder({ "a.md": "base\n" });
      await world.commitFiles({ "Notes/ext/a.md": "B1\n" });
      await drain();
      await world.commitFiles({ "Notes/ext/a.md": "B2\n", "Notes/ext/c.md": "c\n" });
      await drain();
      await drain();
      expect(noted()).toEqual(["Notes/ext"]);
      expect(world.treeReads).toEqual([]);
      expect(world.metadataReads).toEqual([]);
      expect(world.blobReads).toEqual([]);
      expect(fs.readdirSync(ext)).toEqual(["a.md"]);
      expect(read(path.join(ext, "a.md"))).toBe("base\n");
    });

    // The question "is the name still held?" is the link's alone: a rule
    // that refuses the name itself (a dot-folder opted in by `!/.cfg/`
    // reads the bare name as a file) must not turn a standing link into
    // "gone" — that would read the whole list on every Sync.
    it.each([
      ["a dot-folder opted in by a rule", ".cfg", "!/.editorconfig\n!/.cfg/\n"],
      ["a folder in the settings folder", `${CONFIG_DIR}/snippets`, "!/.editorconfig\n"],
      ["an ordinary folder", "Notes/ext", "!/.editorconfig\n"],
      // Everything out, folders and notes back in: the bare name reads as a
      // file with no extension and is refused; the notes under it are not.
      ["an ordinary folder under a whitelist .gitignore", "Notes/ext", "!/.editorconfig\n*\n!*/\n!*.md\n"],
    ])("🔑 %s held by a link: drain after drain, nothing is asked of GitHub while the link stands", async (_kind, name, rules) => {
      put(root, ".gitignore", rules);
      const ext = outsideFolder({ "x.md": "x\n" });
      linkAt(ext, name);
      await agreedAt({ [`${name}/x.md`]: "x\n" });
      const unplugged = `${ext}-unplugged`;
      fs.renameSync(ext, unplugged); // dead: held in the settings folder too
      outside.push(unplugged);
      await world.commitFiles({ [`${name}/x.md`]: "x2\n" });
      expect((await drain()).status).toBe("ok");
      expect(noted()).toEqual([name]);
      await drain();
      await drain();
      expect(world.treeReads).toEqual([]);
      expect(noted()).toEqual([name]);
      fs.renameSync(unplugged, ext); // the disk is back
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(ext, "x.md"))).toBe(name.startsWith(CONFIG_DIR) ? "x2\n" : "x\n");
    });

    it("🔑 a dead link in the settings folder: the disk back → GitHub's version lands in the target", async () => {
      const ext = outsideFolder({ "s.css": "s" });
      linkAt(ext, `${CONFIG_DIR}/snippets`);
      await agreedAt({ [`${CONFIG_DIR}/snippets/s.css`]: "s" });
      const unplugged = `${ext}-unplugged`;
      fs.renameSync(ext, unplugged); // the disk is gone: the link is dead
      outside.push(unplugged);
      await world.commitFiles({ [`${CONFIG_DIR}/snippets/s.css`]: "s2" });
      expect((await drain()).status).toBe("ok");
      expect(noted()).toEqual([`${CONFIG_DIR}/snippets`]);

      fs.renameSync(unplugged, ext); // the disk is back
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(ext, "s.css"))).toBe("s2");
      expect(isLink(`${CONFIG_DIR}/snippets`)).toBe(true);
      expect(noted()).toEqual([]);
    });

    it("🔑 a first Sync (the whole list) with a file under a link: the link is written down; once it is gone, the file arrives", async () => {
      const ext = outsideFolder();
      linkAt(ext, "Notes/ext");
      const c0 = await world.commitFiles({ "Notes/ext/c.md": "c\n", "Notes/b.md": "b\n" });
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(root, "Notes/b.md"))).toBe("b\n");
      expect(fs.readdirSync(ext)).toEqual([]);
      expect(noted()).toEqual(["Notes/ext"]);
      expect(world.treeReads).toEqual([c0]);

      fs.unlinkSync(path.join(root, "Notes/ext")); // nothing put back
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(root, "Notes/ext/c.md"))).toBe("c\n");
      expect(noted()).toEqual([]);
    });

    it("🔑 a rewritten history after the link went: the list discovery reads serves the re-ask too — one read", async () => {
      const ext = await heldFolder({ "a.md": "base\n" });
      await world.commitFiles({ "Notes/ext/a.md": "B\n" });
      await drain();
      expect(noted()).toEqual(["Notes/ext"]);
      putBack(ext);
      world.head = null; // a force push: a new root, the old base no longer behind the head
      const c2 = await world.commitFiles({ "Notes/ext/a.md": "B\n" });
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
      expect(world.treeReads).toEqual([c2]);
      expect(noted()).toEqual([]);
    });

    it("a path under a link that a rule keeps out: nothing is written down", async () => {
      put(root, ".gitignore", "!/.editorconfig\n*.tmp\n");
      linkAt(outsideFolder(), "Notes/ext");
      put(root, "Notes/b.md", "b\n");
      await agreedAt({ "Notes/b.md": "b\n" });
      await world.commitFiles({ "Notes/ext/x.tmp": "t" });
      expect((await drain()).status).toBe("ok");
      expect(noted()).toEqual([]);
    });

    it("🔑 a deeper link inside the folder put back: its own line; nothing is written behind it", async () => {
      const ext = outsideFolder({ "a.md": "base\n", "sub/b.md": "b\n" });
      linkAt(ext, "Notes/ext");
      await agreedAt({ "Notes/ext/a.md": "base\n", "Notes/ext/sub/b.md": "b\n" });
      await world.commitFiles({ "Notes/ext/a.md": "B\n", "Notes/ext/sub/b.md": "B2\n" });
      await drain();
      expect(noted()).toEqual(["Notes/ext"]);

      // Notes/ext an ordinary folder again, with Notes/ext/sub a link.
      const ext2 = outsideFolder({ "b.md": "b\n" });
      fs.unlinkSync(path.join(root, "Notes/ext"));
      put(root, "Notes/ext/a.md", "base\n");
      linkAt(ext2, "Notes/ext/sub");
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
      expect(fs.readdirSync(ext2)).toEqual(["b.md"]);
      expect(read(path.join(ext2, "b.md"))).toBe("b\n");
      expect(noted()).toEqual(["Notes/ext/sub"]);
    });

    it("🔑 a link to a file: the name is the file; replaced by the file itself → GitHub's version", async () => {
      const ext = outsideFolder({ "f.md": "base\n" });
      linkAt(path.join(ext, "f.md"), "Notes/f.md");
      await agreedAt({ "Notes/f.md": "base\n" });
      await world.commitFiles({ "Notes/f.md": "B\n" });
      await drain();
      expect(noted()).toEqual(["Notes/f.md"]);
      expect(read(path.join(ext, "f.md"))).toBe("base\n");

      fs.unlinkSync(path.join(root, "Notes/f.md"));
      put(root, "Notes/f.md", "base\n");
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(root, "Notes/f.md"))).toBe("B\n");
      expect(read(path.join(ext, "f.md"))).toBe("base\n");
      expect(noted()).toEqual([]);
    });

    it("🔑 power loss after the name was written, before the pointer moved: the name survives; once the link goes, the change arrives", async () => {
      const ext = await heldFolder({ "a.md": "base\n" });
      const c0 = baseCommit;
      await world.commitFiles({ "Notes/ext/a.md": "B\n" });
      await expect(drain(powerLossAtThePointer)).rejects.toThrow("power loss");
      expect(baseCommit).toBe(c0);
      await restart();
      expect(noted()).toEqual(["Notes/ext"]);

      expect((await drain()).status).toBe("ok");
      expect(noted()).toEqual(["Notes/ext"]);
      putBack(ext);
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
      expect(noted()).toEqual([]);
    });

    it("🔑 power loss after the re-ask wrote the file, before the end of the drain: the line stays; the next drain asks again and makes no conflict copy", async () => {
      const ext = await heldFolder({ "a.md": "base\n" });
      await world.commitFiles({ "Notes/ext/a.md": "B\n" });
      await drain();
      putBack(ext);
      await expect(drain(powerLossAtThePointer)).rejects.toThrow("power loss");
      expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
      await restart();
      expect(noted()).toEqual(["Notes/ext"]);

      expect((await drain()).status).toBe("ok");
      expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
      expect(fs.readdirSync(path.join(root, "Notes/ext"))).toEqual(["a.md"]);
      expect([...(await conflictStore.load()).entries.keys()]).toEqual([]);
      expect(noted()).toEqual([]);
    });

    // The journal carries the re-ask's answer into the next drain: the
    // power goes after the Vault-step wrote GitHub's version and before the
    // drain recorded it, so the next drain meets a journal record for the
    // path and the same answer again.
    it.each(SHAPES)(
      "🔑 %s: power loss after the re-ask wrote the file, before its record: the next drain makes no conflict copy, sends nothing and drops the name",
      async (_shape, sync) => {
        const ext = await heldFolder({ "a.md": "base\n" });
        await world.commitFiles({ "Notes/ext/a.md": "B\n" });
        await sync();
        const head = world.head;
        putBack(ext);
        let failed = false;
        const powerLossAtTheRecord = (d: DrainDeps): DrainDeps => ({
          ...d,
          baselines: {
            ...d.baselines,
            setMany: async (entries) => {
              if (!failed && entries.some((e) => e.path === "Notes/ext/a.md")) {
                failed = true;
                throw new Error("power loss");
              }
              return d.baselines.setMany(entries);
            },
          },
        });
        if (_shape === "a Commit, then a drain") await commit();
        await expect(drain(powerLossAtTheRecord)).rejects.toThrow("power loss");
        expect(failed).toBe(true);
        expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
        expect((await baselines.get("Notes/ext/a.md"))?.baselineSha).toBe(await sha("base\n"));
        await restart();
        expect(noted()).toEqual(["Notes/ext"]);

        expect((await sync()).status).toBe("ok");
        expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
        expect(fs.readdirSync(path.join(root, "Notes/ext"))).toEqual(["a.md"]);
        expect([...(await conflictStore.load()).entries.keys()]).toEqual([]);
        expect((await baselines.get("Notes/ext/a.md"))?.baselineSha).toBe(await sha("B\n"));
        expect(world.head).toBe(head);
        expect(noted()).toEqual([]);
      },
    );

    it("🔑 GitHub refuses a push after the re-ask (another device sent first): the drain starts the batch again and the missed change still arrives", async () => {
      put(root, "Notes/b.md", "b\n");
      const ext = outsideFolder({ "a.md": "base\n" });
      linkAt(ext, "Notes/ext");
      await agreedAt({ "Notes/ext/a.md": "base\n", "Notes/b.md": "b\n" });
      await world.commitFiles({ "Notes/ext/a.md": "B\n" });
      await commit();
      await drain();
      expect(noted()).toEqual(["Notes/ext"]);

      putBack(ext);
      put(root, "Notes/b.md", "b2\n");
      await commit();
      let raced = false;
      const r = await drain((d) => ({
        ...d,
        client: {
          ...d.client,
          pushCommitFromTree: async (a) => {
            if (!raced) {
              raced = true;
              await world.commitFiles({ "Notes/c.md": "c\n" });
            }
            return d.client.pushCommitFromTree(a);
          },
        },
      }));
      expect(raced).toBe(true);
      expect(r.status).toBe("ok");
      expect(read(path.join(root, "Notes/ext/a.md"))).toBe("B\n");
      expect(read(path.join(root, "Notes/c.md"))).toBe("c\n");
      expect(atHead("Notes/b.md")).toBe("b2\n");
      expect(atHead("Notes/ext/a.md")).toBe("B\n");
      expect(noted()).toEqual([]);
    });

    it("🔑 a list GitHub cut short: the drain stops, as on a first Sync; the line stays, the pointer and the file are as they were", async () => {
      const ext = await heldFolder({ "a.md": "base\n" });
      const c1 = await world.commitFiles({ "Notes/ext/a.md": "B\n" });
      await drain();
      putBack(ext);
      world.truncateTrees = true;
      await expect(drain()).rejects.toThrow(/too large/);
      expect(noted()).toEqual(["Notes/ext"]);
      expect(baseCommit).toBe(c1);
      expect(read(path.join(root, "Notes/ext/a.md"))).toBe("base\n");
    });

    // The guard of the epilogue: a name is dropped only when this drain did
    // not write it down again. A link check is one per operation, so a real
    // disk cannot answer "reachable" for the name and "held by it" for a
    // path under it in one drain; the name's own answer is changed here to
    // reach the guard.
    it("a name asked again and written down again by the same drain stays", async () => {
      const ext = await heldFolder({ "a.md": "base\n" });
      await world.commitFiles({ "Notes/ext/a.md": "B\n" });
      await drain();
      expect(noted()).toEqual(["Notes/ext"]);
      const reads = world.treeReads.length;
      expect(
        (
          await drain((d) => ({
            ...d,
            linkHolding: async (p) => (p === "Notes/ext" ? null : d.linkHolding!(p)),
          }))
        ).status,
      ).toBe("ok");
      expect(world.treeReads.length).toBe(reads + 1);
      expect(noted()).toEqual(["Notes/ext"]);
      expect(read(path.join(ext, "a.md"))).toBe("base\n");
    });

    it("🔑 no links in the vault: nothing is written down, and nothing more is asked of GitHub", async () => {
      put(root, "Notes/a.md", "a\n");
      await agreedAt({ "Notes/a.md": "a\n" });
      await world.commitFiles({ "Notes/a.md": "a2\n" });
      expect((await drain()).status).toBe("ok");
      expect(read(path.join(root, "Notes/a.md"))).toBe("a2\n");
      expect(noted()).toEqual([]);
      expect(world.treeReads).toEqual([]);
      expect(world.metadataReads).toEqual([]);
      expect(reaskLines()).toEqual([]);
    });
  });
});
