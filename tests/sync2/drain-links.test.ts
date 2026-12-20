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
import ChangeDetector from "../../src/sync2/change-detector";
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
    getRepoTree: async ({ sha: at }) => ({
      files: [...world.filesAt(at)].map(([p, f]) => ({ path: p, sha: f.sha, size: f.bytes.byteLength })),
      truncated: false,
    }),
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
  let baseCommit: string | null;
  const outside: string[] = [];

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drain-links-")));
    fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true });
    vault = new Vault(root);
    world = new FakeWorld();
    const hot = new HotMetadataStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    await hot.load();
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
    baseCommit = null;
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

  const deps = (isSyncable: (p: string) => Promise<boolean>): DrainDeps => ({
    vault: vault as never,
    selfPluginId: PLUGIN_ID,
    client: world.makeClient(),
    syncStore,
    journal,
    network: new NetworkBoundary({ vault: vault as never, selfPluginId: PLUGIN_ID }),
    claimBatch: async () => null,
    removeBatchDir: async () => {},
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
        { client: discoveryClientOf(world), baselines, isSyncable },
        base,
        head,
      ),
    hot: {
      getLastSyncCommitSha: () => baseCommit,
      getConflictBranch: () => null,
      getHeldPluginUpdates: () => ({}) as never,
      update: async (f) => {
        if (f.lastSyncCommitSha !== undefined) baseCommit = f.lastSyncCommitSha;
      },
    },
    conflictStore,
    siblingTx,
    tokenExpired: async () => false,
    isSyncable,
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
  });

  // One drain, as Sync2Manager.drain runs it: its own scope, opened after
  // the links are in place (the link sets are kept per operation), closed
  // at its end.
  const drain = async (): Promise<DrainResult> => {
    const scope = await detector.beginScan();
    try {
      return await drainOnce(deps((p) => detector.checkSyncable(p, scope)));
    } finally {
      detector.endScan(scope);
    }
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
});
