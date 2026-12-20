import WorkerClient from "../../src/worker/worker-client";
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { failListingAt } from "../helpers/listing-faults";
import * as crypto from "crypto";
import GI, { whitelistedGitignoreDirs } from "../../src/gi";
import HotMetadataStore from "../../src/sync2/hot-metadata";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import ChangeDetector, {
  isUnhonouredGitignore,
  isSyncable,
  isOrdinaryFolderGitkeep,
  MAX_SYNC_FILE_BYTES,
} from "../../src/sync2/change-detector";
import { Vault, setMockPlatform } from "../../mock-obsidian";
import { calculateGitBlobSHA } from "../../src/utils";
import GitignoreInvariants, { INVARIANTS_END } from "../../src/sync2/gitignore-invariants";
import GitignoreSeedStore from "../../src/sync2/gitignore-seeds";
import SyncStore, { PIN_OWNER_COMMIT } from "../../src/sync2/sync-store";
import BatchWriter from "../../src/sync2/batch-writer";
import { DELETED_SHA_HASH } from "../../src/sync2/discovery";
import { sanitizeFilename } from "../../src/sync2/cross-platform";
import { buildQueueShaIndex } from "../../src/sync2/queue-sha-index";
import {
  BATCH_META_FILE,
  QUEUE_DIRNAME,
  parseBatchMetafile,
} from "../../src/sync2/batch-metafile";

const CONFIG_DIR = ".obsidian";
const SELF_PLUGIN_ID = "git-easy-sync";

// The two per-device settings, read live by the detector as in the plugin.
// A test that flips one mid-operation passes its own object.
interface Settings {
  syncConfigDir: boolean;
  pushPluginsDataJson: boolean;
}

function fixture(
  settings?: Settings,
  // `logger`: the detector's log (absent = silent, as before).
  // `pluginGitignores`: the matcher reads the .gitignore files the plugin
  // reads — root, config folder and each plugin folder — as main.ts builds
  // it. Off by default: the tests above were written against root only.
  // `phone`: the matcher's own reader finds nothing, as on a phone (no
  // Node there): only the detector's vault reader can load a level.
  opts?: { logger?: { warn(message: string, data?: unknown): void }; pluginGitignores?: boolean; phone?: boolean },
): {
  root: string;
  vault: Vault;
  hot: HotMetadataStore;
  store: FileBaselinesStore;
  gi: GI;
  detector: ChangeDetector;
} {
  const root = path.join(
    os.tmpdir(),
    `change-detector-test-${crypto.randomBytes(4).toString("hex")}`,
  );
  fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true });
  const vault = new Vault(root);
  const hot = new HotMetadataStore({
    vault: vault as unknown as import("obsidian").Vault,
    selfPluginId: SELF_PLUGIN_ID,
  });
  const store = new FileBaselinesStore({
    vault: vault as unknown as import("obsidian").Vault,
    selfPluginId: SELF_PLUGIN_ID,
  });
  const gi = opts?.pluginGitignores
    ? new GI(root, opts.phone ? () => null : undefined, whitelistedGitignoreDirs(CONFIG_DIR))
    : new GI(root);
  const detector = new ChangeDetector({
    vault: vault as unknown as import("obsidian").Vault,
    hotMeta: hot,
    baselines: store,
    gi,
    configDir: CONFIG_DIR,
    selfPluginId: SELF_PLUGIN_ID,
    vaultRoot: root,
    syncConfigDir: () => settings?.syncConfigDir ?? true,
    pushPluginsDataJson: () => settings?.pushPluginsDataJson ?? false,
    logger: opts?.logger,
  });
  return { root, vault, hot, store, gi, detector };
}

function writeFile(root: string, rel: string, content: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

async function shaOf(content: string): Promise<string> {
  const buf = new TextEncoder().encode(content).buffer as ArrayBuffer;
  return await calculateGitBlobSHA(buf);
}

// Helper to set a file's mtime to a specific timestamp so tests can
// drive the stat comparison deterministically.
function setMtime(root: string, rel: string, msEpoch: number): void {
  const abs = path.join(root, rel);
  fs.utimesSync(abs, new Date(msEpoch), new Date(msEpoch));
}

describe("ChangeDetector", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  describe("findChanges() — first sync (no baselines)", () => {
    it("emits added for every syncable file when there are no baselines", async () => {
      writeFile(f.root, "Notes/x.md", "hello");
      writeFile(f.root, "Notes/y.md", "world");
      const out = await f.detector.findChanges();
      const paths = out.map((c) => c.path).sort();
      expect(paths).toEqual(["Notes/x.md", "Notes/y.md"]);
      expect(out.every((c) => c.kind === "added")).toBe(true);
    });

    it("hardcoded deny: skips our plugin's data.json", async () => {
      writeFile(
        f.root,
        `${CONFIG_DIR}/plugins/${SELF_PLUGIN_ID}/data.json`,
        "{}",
      );
      const out = await f.detector.findChanges();
      expect(out).toEqual([]);
    });

    it("hardcoded deny: skips anything inside .git/", async () => {
      writeFile(f.root, ".git/HEAD", "ref: refs/heads/main");
      writeFile(f.root, ".git/objects/ab/cdef", "binary");
      const out = await f.detector.findChanges();
      expect(out).toEqual([]);
    });

    it("§4.5.3 (C2/G2): the WHOLE .runtime/ subtree is excluded (single prefix, no gitignore needed)", async () => {
      // The reorg put ALL per-device runtime state under one `.runtime/` folder; the
      // single hardcoded prefix must exclude every current + future artifact — even with
      // syncConfigDir ON and NO plugin .gitignore seeded (the un-seeded window this
      // safety-net exists for). A regression here feedback-loops per-device state to GitHub.
      const pdir = `${CONFIG_DIR}/plugins/${SELF_PLUGIN_ID}`;
      writeFile(f.root, `${pdir}/.runtime/push-queue/b1/vault/note.md`, "q");
      writeFile(f.root, `${pdir}/.runtime/conflicts/c1/meta.json`, "{}");
      writeFile(f.root, `${pdir}/.runtime/trash/t1/meta.json`, "{}");
      writeFile(f.root, `${pdir}/.runtime/pending-deletions/p1/meta.json`, "{}");
      writeFile(f.root, `${pdir}/.runtime/diff2-autosave/history-x/meta.json`, "{}");
      writeFile(f.root, `${pdir}/.runtime/push-inflight.json`, "{}");
      writeFile(f.root, `${pdir}/.runtime/token_expired`, "x");
      writeFile(f.root, `${pdir}/.runtime/diff2-layout-restore.json`, "{}");
      // Control: a real plugin file is NOT over-blocked (main.js still syncs).
      writeFile(f.root, `${pdir}/main.js`, "code");
      const paths = (await f.detector.findChanges()).map((c) => c.path);
      expect(paths.filter((p) => p.includes("/.runtime/"))).toEqual([]);
      expect(paths).toContain(`${pdir}/main.js`);
    });

    it("respects gitignore at root", async () => {
      writeFile(f.root, ".gitignore", "*.log\n");
      writeFile(f.root, "x.log", "noise");
      writeFile(f.root, "x.md", "kept");
      const out = await f.detector.findChanges();
      // .gitignore itself is syncable — it propagates rules between
      // devices, so it's expected to show up as added too.
      // (Picked up as a named dot-file of the opt-in set — always
      // `.gitignore` — since production Obsidian's vault.getFiles()
      // omits root-level dotfiles.)
      const paths = out.map((c) => c.path).sort();
      expect(paths).toEqual([".gitignore", "x.md"]);
    });

    it("root `.gitignore` is picked up — the control file always is", async () => {
      // Real bug from production: desktop and mobile root `.gitignore`
      // drifted apart for weeks because findChanges never saw edits to
      // it. vault.getFiles() in production Obsidian does not index root
      // dotfiles, and the mock mirrors that gap, so this fails the
      // moment the compensation breaks.
      //
      // ⚠️ INVERTED at Крок B2 for its NEIGHBOURS. It used to assert
      // that EVERY root dotfile syncs — which was D1 turned inside out.
      // Dot-space is invisible by default now; only the control file is
      // structurally a member, and the rest need a `!`-rule (D2/D7).
      writeFile(f.root, ".gitignore", "rule\n");
      writeFile(f.root, ".gitattributes", "* text=auto\n");
      writeFile(f.root, ".editorconfig", "root = true\n");
      writeFile(f.root, "regular.md", "body");
      const out = await f.detector.findChanges();
      expect(out.map((c) => c.path).sort()).toEqual([".gitignore", "regular.md"]);
    });

    it("a root dotfile syncs once a `!`-rule names it, and not before", async () => {
      // D2 source 3 end to end: the opt-in mechanism the whole dot-space
      // design rests on. Without the rule the file is simply invisible —
      // not an error, not a warning, just not ours to carry.
      writeFile(f.root, ".editorconfig", "root = true\n");
      writeFile(f.root, ".gitignore", "rule\n");
      expect((await f.detector.findChanges()).map((c) => c.path).sort()).toEqual(
        [".gitignore"],
      );

      writeFile(f.root, ".gitignore", "rule\n!.editorconfig\n");
      expect((await f.detector.findChanges()).map((c) => c.path).sort()).toEqual(
        [".editorconfig", ".gitignore"],
      );
    });

    it("dotfile coverage: .gitignore, .gitkeep, .blabla sync; .git blocked", async () => {
      // The bug that prompted this test family: walking the vault on
      // mobile, root .gitignore stayed device-local for weeks
      // because vault.getFiles() never returned it. Comprehensive
      // dotfile coverage so future regressions surface immediately.
      writeFile(f.root, ".gitignore", "user rule\n");
      writeFile(f.root, ".gitkeep", ""); // standard git placeholder
      writeFile(f.root, ".blabla", "arbitrary dotfile content");
      writeFile(f.root, ".editorconfig", "[*]\n");
      // .git file at root would normally indicate a git submodule
      // pointer. It must NEVER sync (it's git internals).
      writeFile(f.root, ".git", "gitdir: ../actual/.git");

      const out = await f.detector.findChanges();
      const paths = out.map((c) => c.path).sort();

      // ⚠️ INVERTED at Крок B2. This used to assert all four flow
      // through, which is exactly the default-visible behaviour D1
      // replaces. Now: the control file is a structural member, the
      // others wait for a `!`-rule, and `.git` stays blocked by the
      // hardcoded denylist regardless of any rule.
      expect(paths).toEqual([".gitignore"]);

      // Name two of them and they appear; `.git` still cannot be opted
      // in, because the denylist is checked before any of this.
      writeFile(
        f.root,
        ".gitignore",
        "user rule\n!.gitkeep\n!.blabla\n!.git\n",
      );
      expect(
        (await f.detector.findChanges()).map((c) => c.path).sort(),
      ).toEqual([".blabla", ".gitignore", ".gitkeep"]);
    });

    it("an opted-in root dotfile is found; a dotfile inside a subfolder is not walked for", async () => {
      // Dotfiles inside subdirs (`<vault>/Notes/.todo.md`) are NOT a
      // concern here — vault.getFiles() in production may or may
      // not pick them up, but they aren't the user's "vault config"
      // shape. The root `.gitignore` is always a named file of the
      // opt-in set (statOptInDotFiles, which replaced the old root walk).
      writeFile(f.root, ".gitignore", "rule\n");
      writeFile(f.root, "Notes/.hidden.md", "hidden note");
      const out = await f.detector.findChanges();
      const paths = out.map((c) => c.path).sort();
      // .gitignore picked up by its opt-in. Notes/.hidden.md
      // would only be picked up if Obsidian's index returns it via
      // getFiles(); the mock mirrors production by also omitting
      // dotfiles inside subdirectories. Test asserts root dotfile
      // only — keeps the contract narrow.
      expect(paths).toContain(".gitignore");
      // Whether subdir-dotfile shows up is unspecified at this
      // layer; we assert only what the opt-in set guarantees.
    });
  });

  describe("findChanges() — incremental (stat short-circuit)", () => {
    it("a file whose mtime + size equal its baseline is NOT read and NOT emitted (stat short-circuit)", async () => {
      writeFile(f.root, "Notes/old.md", "untouched");
      const oldStat = fs.statSync(path.join(f.root, "Notes/old.md"));
      const sha = await shaOf("untouched");
      await f.store.set("Notes/old.md", {
        baselineSha: sha,
        mtime: oldStat.mtimeMs,
        size: oldStat.size,
      });

      // mock-obsidian's `adapter` getter builds a fresh object per access,
      // so a patch on one copy is never seen — pin one copy first. (Until
      // 2026-11-11 this test patched a throwaway copy and passed with the
      // stat short-circuit switched off.)
      const adapter = f.vault.adapter as unknown as {
        readBinary: (p: string) => Promise<Buffer>;
      };
      Object.defineProperty(f.vault, "adapter", { configurable: true, get: () => adapter });
      const original = adapter.readBinary;
      const calls: string[] = [];
      adapter.readBinary = async (p: string) => {
        calls.push(p);
        return original.call(adapter, p);
      };
      const out = await f.detector.findChanges();
      expect(out).toEqual([]);
      expect(calls, "an unchanged file must not be read").toEqual([]);
    });

    it("an unchanged file stays out; a new file is emitted as added", async () => {
      // Old file: baseline stat matches the disk.
      writeFile(f.root, "Notes/old.md", "v1");
      setMtime(f.root, "Notes/old.md", 1_000_000_000_000);
      const oldSha = await shaOf("v1");
      await f.store.set("Notes/old.md", {
        baselineSha: oldSha,
        mtime: 1_000_000_000_000,
        size: 2,
      });

      // New file: no baseline.
      writeFile(f.root, "Notes/new.md", "fresh");
      setMtime(f.root, "Notes/new.md", 2_000_000_000_000);


      const out = await f.detector.findChanges();
      expect(out).toMatchObject([
        { kind: "added", path: "Notes/new.md" },
      ]);
    });

    it("emits modified when the stat moved and the content changed", async () => {
      writeFile(f.root, "Notes/x.md", "v1");
      setMtime(f.root, "Notes/x.md", 1_000_000_000_000);
      const oldSha = await shaOf("v1");
      await f.store.set("Notes/x.md", {
        baselineSha: oldSha,
        mtime: 1_000_000_000_000,
        size: 2,
      });

      // Edit. The stat moves.
      writeFile(f.root, "Notes/x.md", "v2-bigger");
      setMtime(f.root, "Notes/x.md", 2_000_000_000_000);

      const out = await f.detector.findChanges();
      expect(out).toMatchObject([
        {
          kind: "modified",
          path: "Notes/x.md",
        },
      ]);
    });

    it("ENOENT mid-walk (file vanished after listing): skips it, sync survives, other changes still detected", async () => {
      // Two modified candidates; one's readBinary throws ENOENT (an external
      // writer — e.g. Obsidian rewriting .obsidian/* — removed it for a moment
      // between listing and read on Android). SYNC2 §6 skip-class: skip the
      // vanished one, don't fail findChanges, still emit the healthy one.
      for (const name of ["Notes/vanish.md", "Notes/ok.md"]) {
        writeFile(f.root, name, "v1");
        setMtime(f.root, name, 1_000_000_000_000);
        await f.store.set(name, {
          baselineSha: await shaOf("v1"),
          mtime: 1_000_000_000_000,
          size: 2,
        });
      }
      // Edit both → modified candidates.
      writeFile(f.root, "Notes/vanish.md", "v2-bigger");
      setMtime(f.root, "Notes/vanish.md", 2_000_000_000_000);
      writeFile(f.root, "Notes/ok.md", "o2-bigger");
      setMtime(f.root, "Notes/ok.md", 2_000_000_000_000);

      // mock-obsidian's `adapter` is a fresh-literal getter, so override the
      // getter to re-wrap readBinary on every access (a plain reassignment is
      // lost). Throw ENOENT only for the "vanished" path.
      const proto = Object.getPrototypeOf(f.vault);
      const origGet = Object.getOwnPropertyDescriptor(proto, "adapter")!.get!;
      Object.defineProperty(f.vault, "adapter", {
        configurable: true,
        get() {
          const real = origGet.call(this) as {
            readBinary: (p: string) => Promise<unknown>;
          };
          const orig = real.readBinary;
          real.readBinary = async (p: string) => {
            if (p === "Notes/vanish.md") {
              const e = new Error("File does not exist") as Error & { code?: string };
              e.code = "ENOENT";
              throw e;
            }
            return orig(p);
          };
          return real;
        },
      });

      try {
        const out = await f.detector.findChanges(); // must NOT throw
        expect(out.find((c) => c.path === "Notes/ok.md")?.kind).toBe("modified");
        expect(out.find((c) => c.path === "Notes/vanish.md")).toBeUndefined();
      } finally {
        Object.defineProperty(f.vault, "adapter", { configurable: true, get: origGet });
      }
    });

    it("touched-but-unchanged: refreshes mtime in snapshot, emits nothing", async () => {
      writeFile(f.root, "Notes/x.md", "same");
      setMtime(f.root, "Notes/x.md", 1_000_000_000_000);
      const sha = await shaOf("same");
      await f.store.set("Notes/x.md", {
        baselineSha: sha,
        mtime: 1_000_000_000_000,
        size: 4,
      });

      // Bump mtime without changing content.
      setMtime(f.root, "Notes/x.md", 3_000_000_000_000);

      const out = await f.detector.findChanges();
      expect(out).toEqual([]);
      const refreshed = await f.store.get("Notes/x.md");
      expect(refreshed?.mtime).toBe(3_000_000_000_000);
    });
  });

  // H7 (2026-11-20, found writing SYNC2 chapter 6). The scan finds a
  // file whose stat moved but whose bytes still equal the baseline (X),
  // and records the new stat at the end. A drain running at the same
  // time pulls a newer version Y in between: writes the file and the
  // baseline Y. The stat refresh used to write X back over Y, and the
  // NEXT commit then saw Y as a local edit (a spurious change the drain
  // later found to be nothing). The refresh now writes only while the
  // baseline is still the one the scan read.
  describe("🔑 the stat refresh never writes over a newer baseline (H7)", () => {
    const P = "Notes/h7.md";
    const setup = async (): Promise<{ shaY: string }> => {
      writeFile(f.root, P, "x-text");
      setMtime(f.root, P, 1_000_000_000_000);
      await f.store.set(P, { baselineSha: await shaOf("x-text"), mtime: 900_000_000_000, size: 6 });
      const shaY = await shaOf("y-newer-text");
      // The drain lands right after the scan has read the file.
      const adapter = f.vault.adapter as unknown as { readBinary: (p: string) => Promise<ArrayBuffer> };
      Object.defineProperty(f.vault, "adapter", { configurable: true, get: () => adapter });
      const original = adapter.readBinary;
      let fired = false;
      adapter.readBinary = async (p: string) => {
        const bytes = await original.call(adapter, p);
        if (p === P && !fired) {
          fired = true;
          writeFile(f.root, P, "y-newer-text");
          setMtime(f.root, P, 2_000_000_000_000);
          await f.store.set(P, { baselineSha: shaY, mtime: 2_000_000_000_000, size: 12 });
        }
        return bytes;
      };
      return { shaY };
    };

    it("full scan: the baseline stays Y and the next scan sees nothing", async () => {
      const { shaY } = await setup();
      expect(await f.detector.findChanges()).toEqual([]);
      expect((await f.store.get(P))?.baselineSha).toBe(shaY);
      expect(await f.detector.findChanges()).toEqual([]);
    });

    it("single-path check: the baseline stays Y and the next check sees nothing", async () => {
      const { shaY } = await setup();
      expect(await f.detector.findChangeForPath(P)).toBeNull();
      expect((await f.store.get(P))?.baselineSha).toBe(shaY);
      expect(await f.detector.findChangeForPath(P)).toBeNull();
    });
  });

  describe("findChanges() — Pass 2: snapshot-only paths", () => {
    it("emits deleted when snapshot exists and file is gone", async () => {
      await f.store.set("Notes/gone.md", {
        baselineSha: "abc",
        mtime: 1,
        size: 1,
      });
      const out = await f.detector.findChanges();
      expect(out).toMatchObject([
        { kind: "deleted", path: "Notes/gone.md" },
      ]);
    });

    it("path now ignored: snapshot dropped silently, no delete emitted", async () => {
      writeFile(f.root, "old.log", "still here");
      writeFile(f.root, ".gitignore", "*.log\n");
      await f.store.set("old.log", {
        baselineSha: "stalesha",
        mtime: 1,
        size: 10,
      });

      const out = await f.detector.findChanges();
      expect(out.find((c) => c.path === "old.log")).toBeUndefined();
      expect(await f.store.get("old.log")).toBeUndefined();
    });

    it("path now syncable: surfaces as added on next findChanges", async () => {
      writeFile(f.root, ".gitignore", "*.log\n");
      writeFile(f.root, "kept.log", "ignored at first");

      let out = await f.detector.findChanges();
      expect(out.find((c) => c.path === "kept.log")).toBeUndefined();

      // User edits .gitignore so *.log is no longer ignored.
      fs.writeFileSync(path.join(f.root, ".gitignore"), "");
      // Layer A: tell GI to refresh on next query (Sync2Manager wires
      // this via gi.invalidate after a pulled .gitignore lands; tests
      // simulate it directly).
      f.gi.invalidate("");

      out = await f.detector.findChanges();
      const kept = out.find((c) => c.path === "kept.log");
      expect(kept).toMatchObject({ kind: "added", path: "kept.log" });
    });
  });

  describe("findChangeForPath()", () => {
    it("file present, no snapshot → added", async () => {
      writeFile(f.root, "Notes/x.md", "v1");
      const out = await f.detector.findChangeForPath("Notes/x.md");
      expect(out).toMatchObject({ kind: "added", path: "Notes/x.md" });
    });

    it("file present, snapshot matches stat → null (cache hit)", async () => {
      writeFile(f.root, "Notes/x.md", "v1");
      const stat = fs.statSync(path.join(f.root, "Notes/x.md"));
      await f.store.set("Notes/x.md", {
        baselineSha: await shaOf("v1"),
        mtime: stat.mtimeMs,
        size: stat.size,
      });
      expect(await f.detector.findChangeForPath("Notes/x.md")).toBeNull();
    });

    it("file present, mtime moved but content unchanged → null + snapshot mtime refreshed", async () => {
      writeFile(f.root, "Notes/x.md", "v1");
      const sha = await shaOf("v1");
      await f.store.set("Notes/x.md", {
        baselineSha: sha,
        mtime: 0,
        size: 2,
      });
      expect(await f.detector.findChangeForPath("Notes/x.md")).toBeNull();
      const stat = fs.statSync(path.join(f.root, "Notes/x.md"));
      expect((await f.store.get("Notes/x.md"))?.mtime).toBe(stat.mtimeMs);
    });

    it("file present, content changed → modified", async () => {
      writeFile(f.root, "Notes/x.md", "v1");
      await f.store.set("Notes/x.md", {
        baselineSha: await shaOf("v1"),
        mtime: 1,
        size: 2,
      });
      writeFile(f.root, "Notes/x.md", "v2-different");
      const out = await f.detector.findChangeForPath("Notes/x.md");
      expect(out?.kind).toBe("modified");
    });

    it("file absent, snapshot exists → deleted", async () => {
      await f.store.set("Notes/gone.md", {
        baselineSha: "OLD",
        mtime: 1,
        size: 1,
      });
      const out = await f.detector.findChangeForPath("Notes/gone.md");
      expect(out).toMatchObject({
        kind: "deleted",
        path: "Notes/gone.md",
      });
    });

    it("file absent, no snapshot → null", async () => {
      expect(
        await f.detector.findChangeForPath("Notes/never.md"),
      ).toBeNull();
    });

    it("ignored path → null even if file changed", async () => {
      writeFile(f.root, ".gitignore", "*.log\n");
      writeFile(f.root, "noise.log", "growing");
      expect(await f.detector.findChangeForPath("noise.log")).toBeNull();
    });

    it("hardcoded deny: data.json → null", async () => {
      const dataJson = `${CONFIG_DIR}/plugins/${SELF_PLUGIN_ID}/data.json`;
      writeFile(f.root, dataJson, "{}");
      expect(await f.detector.findChangeForPath(dataJson)).toBeNull();
    });
  });

  describe("rename × gitignore matrix", () => {
    // The four matrix cases are observed end-to-end via findChanges:
    // there is no rename hook, only state shifts that the algorithm
    // reads naturally from getFiles() + snapshot store.

    it("syncable → syncable: emits deleted(old) + added(new)", async () => {
      writeFile(f.root, "drafts/a.md", "content");
      const sha = await shaOf("content");
      const stat = fs.statSync(path.join(f.root, "drafts/a.md"));
      await f.store.set("drafts/a.md", {
        baselineSha: sha,
        mtime: stat.mtimeMs,
        size: stat.size,
      });

      // Rename a.md → b.md. The new path's mtime is fresh (bumped on
      // rename in most filesystems, but we set it explicitly to be
      // robust on those that don't).
      fs.renameSync(
        path.join(f.root, "drafts/a.md"),
        path.join(f.root, "drafts/b.md"),
      );
      setMtime(f.root, "drafts/b.md", stat.mtimeMs + 1000);

      const out = await f.detector.findChanges();
      const kinds = out.map((c) => `${c.kind}:${c.path}`).sort();
      expect(kinds).toContain("added:drafts/b.md");
      expect(kinds).toContain("deleted:drafts/a.md");
    });

    it("syncable → ignored: emits deleted(old) only", async () => {
      writeFile(f.root, ".gitignore", "archive/\n");
      writeFile(f.root, "drafts/note.md", "content");
      const sha = await shaOf("content");
      const stat = fs.statSync(path.join(f.root, "drafts/note.md"));
      await f.store.set("drafts/note.md", {
        baselineSha: sha,
        mtime: stat.mtimeMs,
        size: stat.size,
      });
      // Snapshot also for .gitignore so the test starts from a "synced"
      // baseline and we can isolate the rename effect.
      const giStat = fs.statSync(path.join(f.root, ".gitignore"));
      const giSha = await shaOf("archive/\n");
      await f.store.set(".gitignore", {
        baselineSha: giSha,
        mtime: giStat.mtimeMs,
        size: giStat.size,
      });

      fs.mkdirSync(path.join(f.root, "archive"), { recursive: true });
      fs.renameSync(
        path.join(f.root, "drafts/note.md"),
        path.join(f.root, "archive/note.md"),
      );

      const out = await f.detector.findChanges();
      const remoteAffecting = out.filter(
        (c) => c.path === "drafts/note.md" || c.path === "archive/note.md",
      );
      expect(remoteAffecting).toMatchObject([
        { kind: "deleted", path: "drafts/note.md" },
      ]);
    });

    it("ignored → syncable: emits added(new) only", async () => {
      writeFile(f.root, ".gitignore", "archive/\n");
      writeFile(f.root, "archive/note.md", "content");
      // Snapshot only .gitignore (archive/* never tracked).
      const giStat = fs.statSync(path.join(f.root, ".gitignore"));
      const giSha = await shaOf("archive/\n");
      await f.store.set(".gitignore", {
        baselineSha: giSha,
        mtime: giStat.mtimeMs,
        size: giStat.size,
      });

      fs.mkdirSync(path.join(f.root, "drafts"), { recursive: true });
      fs.renameSync(
        path.join(f.root, "archive/note.md"),
        path.join(f.root, "drafts/note.md"),
      );
      // Bump mtime so the stat differs from any baseline deterministically.
      setMtime(f.root, "drafts/note.md", giStat.mtimeMs + 5000);

      const out = await f.detector.findChanges();
      const remoteAffecting = out.filter(
        (c) =>
          c.path === "drafts/note.md" || c.path === "archive/note.md",
      );
      expect(remoteAffecting).toMatchObject([
        { kind: "added", path: "drafts/note.md" },
      ]);
    });

    it("ignored → ignored: emits nothing for the renamed file", async () => {
      writeFile(f.root, ".gitignore", "trash/\narchive/\n");
      writeFile(f.root, "archive/note.md", "content");
      const giStat = fs.statSync(path.join(f.root, ".gitignore"));
      const giSha = await shaOf("trash/\narchive/\n");
      await f.store.set(".gitignore", {
        baselineSha: giSha,
        mtime: giStat.mtimeMs,
        size: giStat.size,
      });

      fs.mkdirSync(path.join(f.root, "trash"), { recursive: true });
      fs.renameSync(
        path.join(f.root, "archive/note.md"),
        path.join(f.root, "trash/note.md"),
      );

      const out = await f.detector.findChanges();
      const affected = out.filter(
        (c) =>
          c.path === "archive/note.md" || c.path === "trash/note.md",
      );
      expect(affected).toEqual([]);
    });
  });

  // ── push-queue dedup (TODO §40) ──────────────────────────────────────
  // When a queue is wired, findChanges must suppress re-emitting a file
  // whose current bytes match its LAST commit (the newest queued batch),
  // but MUST still emit it when the bytes differ — even a revert to an
  // older version. The bug: with an expired token the queue never drains
  // (recordSync never advances the snapshot), so every commit re-detected
  // the same file → an unbounded pile of identical commits.
  describe("findChanges() — push-queue dedup (TODO §40)", () => {
    const AHEAD = 2_000_000_000_000;

    const detectorWithQueue = (
      peek: (path: string) => Promise<string | null>,
    ): ChangeDetector =>
      new ChangeDetector({
        vault: f.vault as unknown as import("obsidian").Vault,
        hotMeta: f.hot,
        baselines: f.store,
        gi: f.gi,
        configDir: CONFIG_DIR,
        selfPluginId: SELF_PLUGIN_ID,
        vaultRoot: f.root,
        syncConfigDir: () => true,
        queue: { peekLatestPathSha: peek },
      });

    // Stage a modified candidate: stat differs from the baseline, snapshot at a
    // DIFFERENT (stale) sha so it reaches the queue-dedup check.
    const stageModified = async (content: string): Promise<void> => {
      writeFile(f.root, "a.md", content);
      setMtime(f.root, "a.md", AHEAD);
      await f.store.set("a.md", { baselineSha: "STALE_REMOTE_SHA", mtime: 1, size: 1 });
    };

    it("modified: current bytes == last commit → NOT re-emitted", async () => {
      await stageModified("current");
      const det = detectorWithQueue(async () => await shaOf("current"));
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")).toBeUndefined();
    });

    it("modified: current bytes != last commit → emitted", async () => {
      await stageModified("current");
      const det = detectorWithQueue(async () => "A_DIFFERENT_SHA");
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("modified");
    });

    it("revert: current == an OLD version but the last commit is a newer, different version → emitted (preserve-all-commits)", async () => {
      await stageModified("v1"); // disk reverted to v1
      // The queue's LATEST commit of a.md is v3, not v1.
      const det = detectorWithQueue(async () => await shaOf("v3"));
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("modified");
    });

    it("added (no snapshot): current bytes == last commit → NOT re-emitted", async () => {
      writeFile(f.root, "a.md", "current");
      setMtime(f.root, "a.md", AHEAD);
      const det = detectorWithQueue(async () => await shaOf("current"));
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")).toBeUndefined();
    });

    it("added (no snapshot): current bytes != last commit → emitted as added", async () => {
      writeFile(f.root, "a.md", "current");
      setMtime(f.root, "a.md", AHEAD);
      const det = detectorWithQueue(async () => "A_DIFFERENT_SHA");
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("added");
    });

    it("no queue wired → falls back to snapshot-only (emits the change)", async () => {
      await stageModified("current");
      // f.detector has NO queue → no dedup, the change flows through.
      const out = await f.detector.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("modified");
    });

    it("revert to the last-PUSHED bytes while a NEWER version is queued → emitted (TODO §40 step 3)", async () => {
      // Disk reverted to v1; snapshot.remoteSha == sha(v1) (v1 is the last
      // PUSH). But the newest queued commit is v2 → the revert v2→v1 is a
      // real change and must be emitted even though it matches the remote.
      writeFile(f.root, "a.md", "v1");
      setMtime(f.root, "a.md", AHEAD);
      await f.store.set("a.md", { baselineSha: await shaOf("v1"), mtime: 1, size: 1 });
      const det = detectorWithQueue(async () => await shaOf("v2")); // last commit = v2
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("modified");
    });

    it("matches the last push AND nothing newer is queued → NOT emitted", async () => {
      writeFile(f.root, "a.md", "v1");
      setMtime(f.root, "a.md", AHEAD);
      await f.store.set("a.md", { baselineSha: await shaOf("v1"), mtime: 1, size: 1 });
      const det = detectorWithQueue(async () => null); // nothing queued for a.md
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")).toBeUndefined();
    });
  });

  // ── §26: tracked-conflict base reference is the conflict-branch value,
  // not main. Only consult main to know it's tracked.
  describe("findChanges() — §26 tracked-conflict base", () => {
    const AHEAD_TS = 2_000_000_000_000;

    const detectorWithConflictBase = (
      resolver: (path: string) => string | null | undefined,
    ): ChangeDetector =>
      new ChangeDetector({
        vault: f.vault as unknown as import("obsidian").Vault,
        hotMeta: f.hot,
        baselines: f.store,
        gi: f.gi,
        configDir: CONFIG_DIR,
        selfPluginId: SELF_PLUGIN_ID,
        vaultRoot: f.root,
        syncConfigDir: () => true,
        conflictBaseSha: resolver,
      });

    const stage = async (content: string, remoteSha: string): Promise<void> => {
      writeFile(f.root, "a.md", content);
      setMtime(f.root, "a.md", AHEAD_TS);
      await f.store.set("a.md", { baselineSha: remoteSha, mtime: 1, size: 1 });
    };

    it("UNCHANGED base (disk == branch value) → NOT emitted, even though disk ≠ main", async () => {
      await stage("V1", "MAIN-SHA");
      const v1 = await shaOf("V1"); // branch value == disk sha
      const det = detectorWithConflictBase(() => v1);
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")).toBeUndefined();
    });

    it("EDITED base (disk ≠ branch value) → emitted", async () => {
      await stage("V2", "MAIN-SHA");
      const det = detectorWithConflictBase(() => "OLD-BRANCH-SHA"); // ≠ disk
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("modified");
    });

    it("disk == MAIN but ≠ branch value → emitted (main is NOT the reference)", async () => {
      // The essence of §26: matching main does not make a conflict base
      // "unchanged" — only its branch value does.
      const v1 = await shaOf("V1");
      await stage("V1", v1); // snapshot.remoteSha == disk (matches main)
      const det = detectorWithConflictBase(() => "DIFFERENT-BRANCH-SHA");
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("modified");
    });

    it("resolver returns undefined (not a conflict base) → normal §40 behavior (unchanged vs main → skip)", async () => {
      const v1 = await shaOf("V1");
      await stage("V1", v1); // disk == main
      const det = detectorWithConflictBase(() => undefined);
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")).toBeUndefined();
    });

    // Field, 2026-10-11: the same churn for a delete-vs-modify conflict —
    // the base was deleted locally, the branch records that deletion
    // (conflictBase.sha null), the baseline is main's version, so every
    // pass reported "deleted" again.
    it("🔑 base DELETED and the branch records the deletion → NOT reported again", async () => {
      await f.store.set("a.md", { baselineSha: "MAIN-SHA", mtime: 1, size: 1 });
      const det = detectorWithConflictBase((p) => (p === "a.md" ? null : undefined));
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")).toBeUndefined();
    });

    it("base deleted but the branch still holds our version → the deletion IS reported", async () => {
      await f.store.set("a.md", { baselineSha: "MAIN-SHA", mtime: 1, size: 1 });
      const det = detectorWithConflictBase((p) => (p === "a.md" ? "BRANCH-SHA" : undefined));
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("deleted");
    });
  });

  // Owner, 2026-11-29 (chapter 3): a deletion the queue already holds as the
  // file's newest entry is not recorded again. The baseline stays until the
  // drain sends it, so every Commit used to report the same deletion: a new
  // batch each time ("Committed 1 file", the badge growing), and with
  // "Consolidate commits" on the fold replaced the tail entry and lost the
  // Deleted-bin reference. The rule mirrors the one for a file that exists:
  // the queue's newest entry decides when there is one; without one, the
  // conflict branch decides while a conflict is in force.
  describe("a deletion already in the queue", () => {
    const detectorWith = (opts: {
      peek: (path: string) => Promise<string | null>;
      conflict?: (path: string) => string | null | undefined;
    }): ChangeDetector =>
      new ChangeDetector({
        vault: f.vault as unknown as import("obsidian").Vault,
        hotMeta: f.hot,
        baselines: f.store,
        gi: f.gi,
        configDir: CONFIG_DIR,
        selfPluginId: SELF_PLUGIN_ID,
        vaultRoot: f.root,
        syncConfigDir: () => true,
        queue: { peekLatestPathSha: opts.peek },
        ...(opts.conflict ? { conflictBaseSha: opts.conflict } : {}),
      });

    it("🔑 file gone, the queue's newest entry is its deletion → NOT reported again; the baseline stays", async () => {
      await f.store.set("gone.md", { baselineSha: "BASE-SHA", mtime: 1, size: 1 });
      const det = detectorWith({ peek: async (p) => (p === "gone.md" ? DELETED_SHA_HASH : null) });
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "gone.md")).toBeUndefined();
      // The drain removes it after sending the deletion — not the Commit.
      expect(await f.store.get("gone.md")).toBeDefined();
    });

    it("file gone, the queue's newest entry is a version (re-created, committed, deleted again) → reported", async () => {
      await f.store.set("gone.md", { baselineSha: "BASE-SHA", mtime: 1, size: 1 });
      const det = detectorWith({ peek: async (p) => (p === "gone.md" ? "RECREATED-SHA" : null) });
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "gone.md")?.kind).toBe("deleted");
    });

    it("🔑 in conflict, the branch records the deletion, but the queue holds a newer version → reported (the queue decides)", async () => {
      await f.store.set("a.md", { baselineSha: "MAIN-SHA", mtime: 1, size: 1 });
      const det = detectorWith({
        peek: async (p) => (p === "a.md" ? "RECREATED-SHA" : null),
        conflict: (p) => (p === "a.md" ? null : undefined),
      });
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")?.kind).toBe("deleted");
    });

    // Owner, 2026-11-29 (chapter 3): a file with no baseline was never on
    // GitHub, so pass 2 (which walks the baselines) never saw it go — a new
    // file committed and then deleted before the drain went up anyway, and
    // its deletion only one Sync later. Its addition waiting in the queue is
    // what makes its going a change.
    it("🔑 a new file committed (its addition queued), then deleted → reported as deleted", async () => {
      const det = new ChangeDetector({
        vault: f.vault as unknown as import("obsidian").Vault,
        hotMeta: f.hot,
        baselines: f.store,
        gi: f.gi,
        configDir: CONFIG_DIR,
        selfPluginId: SELF_PLUGIN_ID,
        vaultRoot: f.root,
        syncConfigDir: () => true,
        queue: {
          peekLatestPathSha: async (p) => (p === "new.md" ? "QUEUED-SHA" : null),
          paths: async () => ["new.md"],
        },
      });
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "new.md")).toEqual({
        kind: "deleted",
        path: "new.md",
      });
    });

    it("a new file whose newest queued entry is already its deletion → nothing", async () => {
      const det = new ChangeDetector({
        vault: f.vault as unknown as import("obsidian").Vault,
        hotMeta: f.hot,
        baselines: f.store,
        gi: f.gi,
        configDir: CONFIG_DIR,
        selfPluginId: SELF_PLUGIN_ID,
        vaultRoot: f.root,
        syncConfigDir: () => true,
        queue: {
          peekLatestPathSha: async (p) => (p === "new.md" ? DELETED_SHA_HASH : null),
          paths: async () => ["new.md"],
        },
      });
      expect(await det.findChanges()).toEqual([]);
    });

    it("a new file still on disk, its addition queued → not a deletion", async () => {
      writeFile(f.root, "new.md", "n");
      const det = new ChangeDetector({
        vault: f.vault as unknown as import("obsidian").Vault,
        hotMeta: f.hot,
        baselines: f.store,
        gi: f.gi,
        configDir: CONFIG_DIR,
        selfPluginId: SELF_PLUGIN_ID,
        vaultRoot: f.root,
        syncConfigDir: () => true,
        queue: {
          peekLatestPathSha: async (p) => (p === "new.md" ? await shaOf("n") : null),
          paths: async () => ["new.md"],
        },
      });
      expect(await det.findChanges()).toEqual([]);
    });

    it("in conflict, the branch holds a version and the queue holds the deletion → NOT reported again", async () => {
      await f.store.set("a.md", { baselineSha: "MAIN-SHA", mtime: 1, size: 1 });
      const det = detectorWith({
        peek: async (p) => (p === "a.md" ? DELETED_SHA_HASH : null),
        conflict: (p) => (p === "a.md" ? "BRANCH-SHA" : undefined),
      });
      const out = await det.findChanges();
      expect(out.find((c) => c.path === "a.md")).toBeUndefined();
    });
  });
});

// Owner, 2026-11-29 (chapter 3): "Commit current file" decides "changed?" by
// the same rule as the full Commit. It used to compare with the baseline only
// — no queue, no conflict branch, no dedup of a new file — so it skipped a
// revert after a queued edit (and refreshed the baseline's stat, hiding the
// revert from the full Commit too), recorded an unchanged conflicted file on
// every use, and re-recorded deletions already recorded.
// Each scenario runs in two fresh vaults, one per way, so neither run's stat
// refresh or baseline removal can steer the other.
describe("Commit current file decides like the full Commit", () => {
  type Fx = ReturnType<typeof fixture>;
  interface Scenario {
    name: string;
    setup: (g: Fx) => Promise<void>;
    peek?: (path: string) => Promise<string | null>;
    conflict?: (path: string) => string | null | undefined;
    expected: "added" | "modified" | "deleted" | null;
  }
  const OLD_DATE = 1_700_000_000_000;
  const movedBaseline = async (g: Fx, content: string, baselineSha: string): Promise<void> => {
    writeFile(g.root, "a.md", content);
    await g.store.set("a.md", { baselineSha, mtime: 1, size: 1 });
  };
  const baselineOnly = async (g: Fx): Promise<void> => {
    await g.store.set("a.md", { baselineSha: "BASE-SHA", mtime: 1, size: 1 });
  };
  const sha = (s: string) => async (p: string) => (p === "a.md" ? await shaOf(s) : null);
  const deletedInQueue = async (p: string) => (p === "a.md" ? DELETED_SHA_HASH : null);

  const scenarios: Scenario[] = [
    { name: "a plain edit → modified", setup: (g) => movedBaseline(g, "v2", "V1-SHA"), expected: "modified" },
    { name: "a plain deletion → deleted", setup: baselineOnly, expected: "deleted" },
    { name: "a new file → added", setup: async (g) => writeFile(g.root, "a.md", "n"), expected: "added" },
    {
      name: "🔑 a revert to the baseline after a queued edit → modified",
      setup: async (g) => movedBaseline(g, "v1", await shaOf("v1")),
      peek: sha("v2"),
      expected: "modified",
    },
    {
      name: "the file equals the queued edit → nothing",
      setup: (g) => movedBaseline(g, "v2", "V1-SHA"),
      peek: sha("v2"),
      expected: null,
    },
    {
      name: "🔑 in conflict, unchanged against the conflict branch → nothing",
      setup: (g) => movedBaseline(g, "V1", "MAIN-SHA"),
      conflict: (p) => (p === "a.md" ? "PLACEHOLDER" : undefined),
      expected: null,
    },
    {
      name: "🔑 in conflict, the branch records the deletion, file gone → nothing",
      setup: baselineOnly,
      conflict: (p) => (p === "a.md" ? null : undefined),
      expected: null,
    },
    { name: "🔑 the deletion already queued, file gone → nothing", setup: baselineOnly, peek: deletedInQueue, expected: null },
    {
      name: "🔑 a new file equal to the one already queued → nothing",
      setup: async (g) => writeFile(g.root, "a.md", "n"),
      peek: sha("n"),
      expected: null,
    },
    {
      name: "🔑 a new file committed, then deleted before it was sent → deleted",
      setup: async () => {},
      peek: sha("n"),
      expected: "deleted",
    },
    {
      name: "🔑 put back with its old date after a queued deletion → modified",
      setup: async (g) => {
        writeFile(g.root, "a.md", "v1");
        setMtime(g.root, "a.md", OLD_DATE);
        const st = fs.statSync(path.join(g.root, "a.md"));
        await g.store.set("a.md", { baselineSha: await shaOf("v1"), mtime: st.mtimeMs, size: st.size });
      },
      peek: deletedInQueue,
      expected: "modified",
    },
  ];

  const decide = async (s: Scenario, way: "one" | "full"): Promise<string | null> => {
    const g = fixture();
    try {
      await g.hot.load();
      await s.setup(g);
      // The conflict branch's version of "V1" is only known once hashed.
      const v1 = await shaOf("V1");
      const det = new ChangeDetector({
        vault: g.vault as unknown as import("obsidian").Vault,
        hotMeta: g.hot,
        baselines: g.store,
        gi: g.gi,
        configDir: CONFIG_DIR,
        selfPluginId: SELF_PLUGIN_ID,
        vaultRoot: g.root,
        syncConfigDir: () => true,
        queue: { peekLatestPathSha: s.peek ?? (async () => null), paths: async () => ["a.md"] },
        ...(s.conflict
          ? { conflictBaseSha: (p: string) => (s.conflict!(p) === "PLACEHOLDER" ? v1 : s.conflict!(p)) }
          : {}),
      });
      if (way === "one") return (await det.findChangeForPath("a.md"))?.kind ?? null;
      return (await det.findChanges()).find((c) => c.path === "a.md")?.kind ?? null;
    } finally {
      fs.rmSync(g.root, { recursive: true, force: true });
    }
  };

  it.each(scenarios)("$name", async (s) => {
    expect(await decide(s, "full"), "full Commit").toBe(s.expected);
    expect(await decide(s, "one"), "Commit current file").toBe(s.expected);
  });

  it("🔑 the revert after a queued edit does not refresh the baseline's stat (it would hide the revert from the full Commit)", async () => {
    const g = fixture();
    try {
      await g.hot.load();
      await movedBaseline(g, "v1", await shaOf("v1"));
      const det = new ChangeDetector({
        vault: g.vault as unknown as import("obsidian").Vault,
        hotMeta: g.hot,
        baselines: g.store,
        gi: g.gi,
        configDir: CONFIG_DIR,
        selfPluginId: SELF_PLUGIN_ID,
        vaultRoot: g.root,
        syncConfigDir: () => true,
        queue: { peekLatestPathSha: sha("v2") },
      });
      await det.findChangeForPath("a.md");
      expect((await g.store.get("a.md"))?.mtime).toBe(1);
    } finally {
      fs.rmSync(g.root, { recursive: true, force: true });
    }
  });
});

// Owner, 2026-11-29 (chapter 3): a forbidden name is made safe on the very
// list the Commit records — Obsidian's files and the synced dot-paths alike,
// files .gitignore keeps out of sync never. The scan asks the hook (the
// manager renames) right after listing, and lists once more if anything was
// renamed, so the recorded names are the new ones.
describe("forbidden names: renamed on the Commit's own list", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("🔑 asked for every syncable forbidden name, dot-paths included, ignored files not; the safe names are recorded", async () => {
    writeFile(f.root, ".gitignore", "private/\n");
    writeFile(f.root, "private/e:f.md", "x");
    writeFile(f.root, "c:d.md", "x");
    writeFile(f.root, ".obsidian/snippets/a#b.css", "x");
    const asked: string[] = [];
    const out = await f.detector.findChanges({
      renameForbidden: async (p) => {
        asked.push(p);
        const to = sanitizeFilename(p);
        fs.renameSync(path.join(f.root, p), path.join(f.root, to));
        return true;
      },
    });
    expect(asked.sort()).toEqual([".obsidian/snippets/a#b.css", "c:d.md"]);
    const added = out.filter((c) => c.kind === "added").map((c) => c.path);
    expect(added).toEqual(expect.arrayContaining(["c꞉d.md", ".obsidian/snippets/a＃b.css"]));
    expect(added).not.toContain("c:d.md");
    expect(added).not.toContain(".obsidian/snippets/a#b.css");
  });

  it("nothing renamed (the hook says so) → the first list stands", async () => {
    writeFile(f.root, "c:d.md", "x");
    const out = await f.detector.findChanges({ renameForbidden: async () => false });
    expect(out.map((c) => c.path)).toContain("c:d.md");
  });
});

// Owner, 2026-11-29 (chapter 3): an equal mtime + size proves a file
// unchanged only against its BASELINE. While the queue holds something newer
// for the path, the baseline is not the file's last recorded state — a note
// put back with its old date (Finder "Put Back", Time Machine, `cp -p`) after
// its deletion or edit was committed matches the baseline's stat exactly and
// used to go unseen until the drain had sent the queued change.
describe("the stat shortcut and the queue", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const detectorWith = (peek: (path: string) => Promise<string | null>): ChangeDetector =>
    new ChangeDetector({
      vault: f.vault as unknown as import("obsidian").Vault,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      queue: { peekLatestPathSha: peek },
    });

  // The file on disk with a baseline whose mtime + size equal its own stat.
  const atBaselineStat = async (rel: string, content: string, baselineSha: string): Promise<void> => {
    writeFile(f.root, rel, content);
    setMtime(f.root, rel, 1_700_000_000_000);
    const st = fs.statSync(path.join(f.root, rel));
    await f.store.set(rel, { baselineSha, mtime: st.mtimeMs, size: st.size });
  };

  it("🔑 a queued edit, then the file put back to the baseline version with its old date → recorded", async () => {
    await atBaselineStat("a.md", "v1", await shaOf("v1"));
    const v2 = await shaOf("v2");
    const out = await detectorWith(async (p) => (p === "a.md" ? v2 : null)).findChanges();
    expect(out.find((c) => c.path === "a.md")?.kind).toBe("modified");
  });

  it("🔑 a queued deletion, then the file put back with its old date → recorded", async () => {
    await atBaselineStat("a.md", "v1", await shaOf("v1"));
    const out = await detectorWith(async (p) => (p === "a.md" ? DELETED_SHA_HASH : null)).findChanges();
    expect(out.find((c) => c.path === "a.md")?.kind).toBe("modified");
  });

  it("the queue's newest entry equals the file → read, and not recorded again", async () => {
    await atBaselineStat("a.md", "v1", await shaOf("v1"));
    const v1 = await shaOf("v1");
    const out = await detectorWith(async (p) => (p === "a.md" ? v1 : null)).findChanges();
    expect(out.find((c) => c.path === "a.md")).toBeUndefined();
  });

  it("nothing queued for the file → the shortcut still holds: the file is not read", async () => {
    // A baseline sha the file does not have: a read would report a change.
    await atBaselineStat("a.md", "v1", "NOT-THE-FILES-SHA");
    const out = await detectorWith(async (p) => (p === "other.md" ? "X" : null)).findChanges();
    expect(out.find((c) => c.path === "a.md")).toBeUndefined();
  });
});

// The same rule end to end over the real queue on disk: the detector asks the
// index the Commit builds from the batches' metafiles, and the writer folds or
// appends what is left. Before 2026-11-29 the second Commit re-emitted the
// deletion: a second batch with "Consolidate commits" off, and with it on the
// fold replaced the tail entry and set its Deleted-bin reference to null.
describe("a deletion already in the queue — two Commits over the real queue", () => {
  let f: ReturnType<typeof fixture>;
  let writer: BatchWriter;
  let binRecords: Map<string, string>;

  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
    binRecords = new Map([["gone.md", "BIN-SHA"]]);
    let clock = Date.UTC(2026, 10, 29);
    writer = new BatchWriter({
      workerClient: new WorkerClient(),
      vault: f.vault as unknown as import("obsidian").Vault,
      selfPluginId: SELF_PLUGIN_ID,
      syncStore: new SyncStore({
        vault: f.vault as unknown as import("obsidian").Vault,
        selfPluginId: SELF_PLUGIN_ID,
      }),
      deletedBin: {
        peek: (p) => binRecords.get(p) ?? null,
        release: async (ps) => {
          for (const p of ps) binRecords.delete(p);
        },
      },
      now: () => new Date((clock += 1000)),
    });
    await f.store.set("gone.md", { baselineSha: "BASE-SHA", mtime: 1, size: 1 });
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const queueRoot = (): string =>
    path.join(f.root, CONFIG_DIR, "plugins", SELF_PLUGIN_ID, QUEUE_DIRNAME);
  const batchIds = (): string[] =>
    fs.existsSync(queueRoot()) ? fs.readdirSync(queueRoot()).sort() : [];
  const entriesOf = (id: string) =>
    parseBatchMetafile(fs.readFileSync(path.join(queueRoot(), id, BATCH_META_FILE), "utf8"))!.entries;

  // One Commit's detection, the way the manager wires it: a fresh index of
  // the queue on disk for this pass.
  const detect = async () => {
    const index = await buildQueueShaIndex(
      f.vault as unknown as import("obsidian").Vault,
      SELF_PLUGIN_ID,
    );
    return new ChangeDetector({
      vault: f.vault as unknown as import("obsidian").Vault,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      queue: index,
    }).findChanges();
  };

  it("🔑 consolidate ON: the second Commit folds only the new file, and the tail keeps the Deleted-bin reference", async () => {
    const first = await detect();
    expect(first.map((c) => [c.kind, c.path])).toEqual([["deleted", "gone.md"]]);
    const id = await writer.writeBatch(first);
    expect(entriesOf(id!).find((e) => e.path === "gone.md")?.deletedSha).toBe("BIN-SHA");

    writeFile(f.root, "n.md", "new\n");
    const second = await detect();
    expect(second.map((c) => [c.kind, c.path])).toEqual([["added", "n.md"]]);
    expect(await writer.consolidateIntoTail(second)).toBe(id);
    expect(batchIds()).toEqual([id]);
    const gone = entriesOf(id!).find((e) => e.path === "gone.md");
    expect(gone?.sha).toBeNull();
    expect(gone?.deletedSha).toBe("BIN-SHA");
  });

  it("consolidate OFF: no second batch for the same deletion", async () => {
    await writer.writeBatch(await detect());
    const second = await detect();
    expect(second).toEqual([]);
    expect(batchIds()).toHaveLength(1);
  });

  // A new file committed, then deleted before the drain (owner, 2026-11-29).
  it("🔑 a new file committed then deleted: the next Commit records its deletion; consolidate ON folds it over the addition", async () => {
    writeFile(f.root, "new.md", "n\n");
    const first = await detect();
    expect(first.map((c) => [c.kind, c.path]).sort()).toEqual([["added", "new.md"], ["deleted", "gone.md"]]);
    const id = await writer.writeBatch(first);
    fs.rmSync(path.join(f.root, "new.md"));
    const second = await detect();
    expect(second.map((c) => [c.kind, c.path])).toEqual([["deleted", "new.md"]]);
    expect(await writer.consolidateIntoTail(second)).toBe(id);
    expect(entriesOf(id!).find((e) => e.path === "new.md")?.sha).toBeNull();
    // ...and the Commit after that has nothing more to say about it.
    expect(await detect()).toEqual([]);
  });
});

describe("D6 backstop — a .gitignore syncs only where it is honoured", () => {
  // DOT-FILES §3.2 step 4. `gi` reads exactly three locations (D5), so a
  // .gitignore anywhere else is a control file we do not execute, and
  // shipping one would put a file that LOOKS authoritative on every
  // other device. The managed sections already hide nested ones through
  // the matcher; this holds in the window where the root file is missing
  // or hand-edited, because it does not depend on any file's contents.
  const CD = ".obsidian";

  it("honoured locations: root, configDir, one level under plugins/", () => {
    expect(isUnhonouredGitignore(".gitignore", CD)).toBe(false);
    expect(isUnhonouredGitignore(`${CD}/.gitignore`, CD)).toBe(false);
    expect(isUnhonouredGitignore(`${CD}/plugins/brat/.gitignore`, CD)).toBe(
      false,
    );
  });

  it("everywhere else: hidden", () => {
    expect(isUnhonouredGitignore("notes/.gitignore", CD)).toBe(true);
    expect(isUnhonouredGitignore(".myconfig/.gitignore", CD)).toBe(true);
    expect(isUnhonouredGitignore(`${CD}/snippets/.gitignore`, CD)).toBe(true);
    expect(isUnhonouredGitignore(`${CD}/themes/x/.gitignore`, CD)).toBe(true);
    // Deeper than one segment under plugins/ is not a node `gi` reads.
    expect(
      isUnhonouredGitignore(`${CD}/plugins/brat/sub/.gitignore`, CD),
    ).toBe(true);
  });

  it("only exact basenames — a file merely ending in .gitignore is not one", () => {
    expect(isUnhonouredGitignore("notes/my.gitignore", CD)).toBe(false);
    expect(isUnhonouredGitignore("notes/.gitignore.bak", CD)).toBe(false);
  });
});

describe("conflict siblings: the device label is NOT restricted to [A-Za-z0-9_-]", () => {
  // buildSiblingFilePath only swaps parentheses for brackets — a space,
  // an apostrophe, Cyrillic, all pass through into the filename. The
  // hardcoded belt in isSyncable used to demand [A-Za-z0-9_-] for the
  // label, so any such sibling was invisible to it and rode on the
  // `*.conflict-from-*` gitignore rule alone. Two layers, one broken.
  const syncable = async (p: string) => {
    const gi = new GI("");
    return isSyncable(
      p,
      ".obsidian",
      "git-easy-sync",
      true,
      gi,
      async () => null,
      // Siblings are ordinary (non-dot) paths, so D7 never looks at the
      // set here; it only has to exist.
      { dotFiles: new Set(), walkTargets: new Set() },
    );
  };
  const TS = "2026-01-01T00-00-00Z";

  it.each([
    ["Home iMac", "a space — the case that started this"],
    ["Вовин ноут", "Cyrillic"],
    ["Bob's Mac", "an apostrophe"],
    ["[work]", "brackets, what parentheses become"],
    ["plain-Label_1", "the alphabet the old pattern allowed"],
  ])("label %j (%s) → sibling is NOT syncable", async (label) => {
    expect(await syncable(`note.conflict-from-${label}-${TS}.md`)).toBe(false);
    // ...at any depth, and with no extension either.
    expect(await syncable(`deep/dir/note.conflict-from-${label}-${TS}`)).toBe(
      false,
    );
  });

  it("still does not swallow ordinary files that merely look similar", async () => {
    // What makes the shape unambiguous is the trailing ISO timestamp,
    // not the label's alphabet — so widening the label cannot widen the
    // false-positive surface.
    expect(await syncable("notes/conflict-from-someone.md")).toBe(true);
    expect(await syncable(`notes/a.conflict-from-x-2026-01-01.md`)).toBe(true);
    expect(await syncable(`notes/a.conflict-from-x-${TS}/inside.md`)).toBe(
      true,
    );
  });
});

describe("D7 — no permission without discoverability (DOT-FILES §3.2 step 5)", () => {
  // The most important invariant in the dot-space design, and the one
  // that is destructive when absent: a path that answers "syncable" but
  // that no scan ever visits sits in the baselines, misses Pass 1, and
  // Pass 2 reads it as deleted — propagating the delete to every device.
  // Losing the anchor off `!/.myconfig/` is a one-character edit.
  const CD = ".obsidian";
  const set = (dotFiles: string[], walkTargets: string[]) => ({
    dotFiles: new Set(dotFiles),
    walkTargets: new Set(walkTargets),
  });
  const ask = (p: string, optIn: ReturnType<typeof set> | null) =>
    isSyncable(p, CD, "git-easy-sync", true, new GI(""), async () => null, optIn);

  it("TD7.1 — an unanchored dot-dir rule grants nothing", async () => {
    // `!.myconfig/` would have matched at any depth; the set that comes
    // out of it is empty, so the path is not permitted either.
    expect(await ask(".myconfig/foo.md", set([], []))).toBe(false);
  });

  it("TD7.2 — a glob grants nothing", async () => {
    expect(await ask(".foo", set([], []))).toBe(false);
    expect(await ask("notes/.foo/x.md", set([], []))).toBe(false);
  });

  it("TD7.3 — a dot-file in an ordinary subfolder is not reachable", async () => {
    expect(await ask("notes/.secret", set([], []))).toBe(false);
  });

  it("TD7.4 — an anchored dot-dir IS a walk target, so its content is permitted", async () => {
    const s = set([], [".myconfig"]);
    expect(await ask(".myconfig/foo.md", s)).toBe(true);
    expect(await ask(".myconfig/deep/bar.md", s)).toBe(true);
    // ...and a sibling that merely shares the prefix is not.
    expect(await ask(".myconfigX/foo.md", s)).toBe(false);
  });

  it("a named dot-FILE is permitted; its neighbours are not", async () => {
    const s = set([".editorconfig"], []);
    expect(await ask(".editorconfig", s)).toBe(true);
    expect(await ask(".gitattributes", s)).toBe(false);
  });

  it("ordinal paths never consult the set at all", async () => {
    expect(await ask("notes/a.md", set([], []))).toBe(true);
  });

  it("TD7.5 — an unpopulated set THROWS; it does not quietly answer false", async () => {
    // Fail-loud is the point. Answering "false" would take the whole
    // dot-space out of scope, Pass 2 would treat every dot-path as
    // gone, and the cause would be a missing call several layers away.
    await expect(ask(".editorconfig", null)).rejects.toThrow(/beginScan/);
    // ...but an ordinal path never reaches the check, so a caller that
    // only handles ordinary files is not punished for someone else's
    // lifecycle bug.
    await expect(ask("notes/a.md", null)).resolves.toBe(true);
  });

  it("`<configDir>/` is answered by the hardcoded gate, not by the set", async () => {
    // Step 3 is the real authority there. Keeping step 5's exemption
    // explicit means it does not depend on how the set was built.
    expect(await ask(`${CD}/app.json`, set([], []))).toBe(true);
    expect(
      await isSyncable(
        `${CD}/app.json`,
        CD,
        "git-easy-sync",
        false, // syncConfigDir OFF
        new GI(""),
        async () => null,
        set([], []),
      ),
    ).toBe(false);
  });
});

describe("pass 3 — walkDotDir: only what was opted in, and no way to hang", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const paths = async () =>
    (await f.detector.findChanges()).map((c) => c.path).sort();

  it("an anchored `!/.myconfig/` is walked; an unanchored one is not", async () => {
    writeFile(f.root, ".myconfig/note.md", "a");
    writeFile(f.root, ".myconfig/deep/inner.md", "b");

    writeFile(f.root, ".gitignore", "!.myconfig/\n"); // unanchored
    expect(await paths()).toEqual([".gitignore"]);

    writeFile(f.root, ".gitignore", "!/.myconfig/\n"); // anchored
    expect(await paths()).toEqual([
      ".gitignore",
      ".myconfig/deep/inner.md",
      ".myconfig/note.md",
    ]);
  });

  it("D3: a dot-SUBdirectory inside a target is entered exactly when git would enter it", async () => {
    // The root file's `.*/` (always in its managed top block) keeps a
    // nested dot-folder out until a rule brings it back: not entered, not
    // listed. Real git agrees (checked with `git add -A`).
    writeFile(f.root, ".myconfig/ok.md", "a");
    writeFile(f.root, ".myconfig/.secret/hidden.md", "b");
    writeFile(f.root, ".gitignore", ".*\n.*/\n!/.gitignore\n!/.myconfig/\n");
    expect(await paths()).toEqual([".gitignore", ".myconfig/ok.md"]);

    // Named again → its own target → walked, and listed once.
    writeFile(f.root, ".gitignore", ".*\n.*/\n!/.gitignore\n!/.myconfig/\n!/.myconfig/.secret/\n");
    expect(await paths()).toEqual([
      ".gitignore",
      ".myconfig/.secret/hidden.md",
      ".myconfig/ok.md",
    ]);
  });

  it("D3: with no rule keeping a nested dot-folder out, it is entered — git tracks what is in it", async () => {
    // A root file without `.*/` (the restore pass puts it back; this is
    // the moment before): git enters `.myconfig/.secret/`, so the walk
    // does too, and the file it lets in is listed.
    writeFile(f.root, ".myconfig/ok.md", "a");
    writeFile(f.root, ".myconfig/.secret/hidden.md", "b");
    writeFile(f.root, ".gitignore", "!/.myconfig/\n");
    expect(await paths()).toEqual([
      ".gitignore",
      ".myconfig/.secret/hidden.md",
      ".myconfig/ok.md",
    ]);
  });

  // No depth cap: the walk never enters a link (link-check.ts), so no
  // loop can keep it going, and a deep tree is listed to the bottom.
  it("🔑 a tree 70 levels deep is listed to the bottom, and the walk finishes", async () => {
    let deep = ".myconfig";
    for (let i = 0; i < 70; i++) deep += `/d${i}`;
    writeFile(f.root, `${deep}/far.md`, "x");
    writeFile(f.root, ".myconfig/near.md", "y");
    writeFile(f.root, ".gitignore", "!/.myconfig/\n");
    expect(await paths()).toEqual([".gitignore", `${deep}/far.md`, ".myconfig/near.md"].sort());
    const { walkDotDir } = await import("../../src/sync2/dot-space");
    expect((await walkDotDir(f.vault as never, ".myconfig", async () => true)).completed).toBe(true);
  });
});

// Links, on the computer. Obsidian's adapter lists through a link and
// fails whole on a dead one (the mock does too, on "desktop"); the walk
// lists folders itself and never goes through a link (link-check.ts): a
// loop, a second name for a folder of the vault, a folder outside the
// vault, a dead link — none is entered, and none stops the walk. Built
// with real links on disk.
describe("a link to a folder, on the computer", () => {
  let root: string;
  let vault: Vault;
  let store: FileBaselinesStore;
  let detector: ChangeDetector;
  let incomplete: string[];
  const outside: string[] = [];

  const make = async (tag = ""): Promise<void> => {
    root = path.join(os.tmpdir(), `change-detector-links-${tag}${crypto.randomBytes(4).toString("hex")}`);
    fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true });
    root = fs.realpathSync(root);
    vault = new Vault(root);
    const hot = new HotMetadataStore({ vault: vault as unknown as import("obsidian").Vault, selfPluginId: SELF_PLUGIN_ID });
    await hot.load();
    store = new FileBaselinesStore({ vault: vault as unknown as import("obsidian").Vault, selfPluginId: SELF_PLUGIN_ID });
    incomplete = [];
    detector = new ChangeDetector({
      vault: vault as unknown as import("obsidian").Vault,
      hotMeta: hot,
      baselines: store,
      gi: new GI(root),
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: root,
      syncConfigDir: () => true,
      logWalkIncomplete: (t) => incomplete.push(t),
    } as ConstructorParameters<typeof ChangeDetector>[0]);
    writeFile(root, ".gitignore", "!/.myconfig/\n");
  };
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    for (const d of outside.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const link = (target: string, at: string): void => fs.symlinkSync(target, path.join(root, at), "dir");
  const paths = async (): Promise<string[]> => (await detector.findChanges()).map((c) => c.path).sort();
  const syncable = async (p: string): Promise<boolean> => {
    const scope = await detector.beginScan();
    try {
      return await detector.checkSyncable(p, scope);
    } finally {
      detector.endScan(scope);
    }
  };
  const withBaseline = async (rel: string, content: string): Promise<void> => {
    const st = fs.statSync(path.join(root, rel));
    await store.set(rel, { baselineSha: await shaOf(content), mtime: st.mtimeMs, size: st.size });
  };

  it("🔑 a loop inside an opted-in folder: each file is listed once, and the walk finishes", async () => {
    await make();
    writeFile(root, ".myconfig/note.md", "n");
    link(path.join(root, ".myconfig"), ".myconfig/loop");
    expect(await paths()).toEqual([".gitignore", ".myconfig/note.md"]);
    expect(incomplete).toEqual([]);
  });

  it("🔑 a link into the vault: the files behind it are not listed, and a baseline there is held, never read as deleted", async () => {
    await make();
    writeFile(root, "Notes/a.md", "a");
    writeFile(root, ".myconfig/own.md", "o");
    link(path.join(root, "Notes"), ".myconfig/notes");
    // An older listing went through the link and gave `a.md` a baseline
    // under the link's name.
    await withBaseline(".myconfig/notes/a.md", "a");
    writeFile(root, "Notes/b.md", "b");
    const out = await detector.findChanges();
    const listed = out.map((c) => c.path);
    expect(listed).toContain("Notes/b.md");
    expect(listed).toContain(".myconfig/own.md");
    // Neither the new file nor the old one under the link's name: no
    // addition, no deletion — the baseline is held (docs/tasks/LINKS.md
    // Б1б): it describes what GitHub has until the link itself is sent.
    expect(listed.filter((p) => p.startsWith(".myconfig/notes/"))).toEqual([]);
    expect(await store.get(".myconfig/notes/a.md")).toBeDefined();
    expect(incomplete).toEqual([]);
  });

  it("🔑 the drain's question: a path behind a skipped link is not synchronized, without any walk", async () => {
    await make();
    writeFile(root, "Notes/a.md", "a");
    fs.mkdirSync(path.join(root, ".myconfig"));
    link(path.join(root, "Notes"), ".myconfig/notes");
    link(path.join(root, ".myconfig"), ".myconfig/loop");
    expect(await syncable(".myconfig/notes/a.md")).toBe(false);
    expect(await syncable(".myconfig/notes/new.md")).toBe(false);
    expect(await syncable(".myconfig/loop/x.md")).toBe(false);
    expect(await syncable(".myconfig/x.md")).toBe(true);
  });

  it("a link to the vault root itself is skipped", async () => {
    await make();
    writeFile(root, ".myconfig/note.md", "n");
    writeFile(root, "Notes/a.md", "a");
    link(root, ".myconfig/up");
    expect(await paths()).toEqual([".gitignore", ".myconfig/note.md", "Notes/a.md"]);
    expect(incomplete).toEqual([]);
  });

  it("🔑 a link to a folder outside the vault is not followed: nothing behind it is listed or synchronized", async () => {
    await make();
    const ext = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ges-ext-")));
    outside.push(ext);
    fs.writeFileSync(path.join(ext, "x.md"), "x");
    fs.mkdirSync(path.join(root, ".myconfig"));
    link(ext, ".myconfig/ext");
    expect(await paths()).toEqual([".gitignore"]);
    expect(await syncable(".myconfig/ext/x.md")).toBe(false);
    expect(incomplete).toEqual([]);
  });

  it("🔑 a walk target that is itself a link is not entered", async () => {
    await make();
    const ext = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ges-ext-")));
    outside.push(ext);
    fs.writeFileSync(path.join(ext, "x.md"), "x");
    link(ext, ".myconfig");
    expect(await paths()).toEqual([".gitignore"]);
    expect(incomplete).toEqual([]);
  });

  it("a vault whose path has `й` in it: a link into it is still skipped, a plain folder `й` is walked", async () => {
    await make("й-");
    writeFile(root, "Notes/a.md", "a");
    writeFile(root, ".myconfig/й/b.md", "b");
    link(path.join(root, "Notes"), ".myconfig/notes");
    expect(await paths()).toEqual([".gitignore", ".myconfig/й/b.md", "Notes/a.md"]);
  });

  it("🔑 the settings folder: a link to the vault root, to the settings folder itself, and a loop behind a followed link — each file listed once, the walk finishes", async () => {
    await make();
    writeFile(root, `${CONFIG_DIR}/app.json`, "{}");
    writeFile(root, "Notes/a.md", "a");
    const ext = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ges-ext-")));
    outside.push(ext);
    fs.writeFileSync(path.join(ext, "s.css"), "s");
    fs.symlinkSync(ext, path.join(ext, "loop"), "dir");
    fs.symlinkSync(root, path.join(ext, "vault"), "dir");
    link(ext, `${CONFIG_DIR}/snippets`);
    link(root, `${CONFIG_DIR}/up`);
    link(path.join(root, CONFIG_DIR), `${CONFIG_DIR}/self`);
    expect(await paths()).toEqual([
      ".gitignore",
      `${CONFIG_DIR}/app.json`,
      `${CONFIG_DIR}/snippets/s.css`,
      "Notes/a.md",
    ]);
    expect(incomplete).toEqual([]);
  });

  it("🔑 a link whose target is gone: the walk finishes, the link is passed by, nothing is read as deleted", async () => {
    // Obsidian's own list stats every entry with no try, so one dead link
    // fails the listing of its folder (mock-obsidian-platform pins it);
    // the walk's own listing reports it as a link and goes on.
    await make();
    writeFile(root, ".myconfig/note.md", "n");
    await withBaseline(".myconfig/note.md", "n");
    writeFile(root, ".myconfig/new.md", "w");
    fs.symlinkSync(path.join(root, "nowhere"), path.join(root, ".myconfig/dangling"));
    const out = await detector.findChanges();
    expect(out.filter((c) => c.kind === "deleted")).toEqual([]);
    expect(out.map((c) => c.path)).toContain(".myconfig/new.md");
    expect(incomplete).toEqual([]);
  });
});

// Links among ordinary notes, on the computer. Obsidian's index follows a
// link to a file or folder outside the vault (read from its 1.14.5 code;
// the mock does the same — mock-obsidian-platform pins it), so the Commit
// meets those notes in vault.getFiles(). The plugin never goes through a
// link: nothing behind one is sent, deleted, or received. The check costs
// in proportion to the changes — an unchanged note is not asked about.
describe("an ordinary note and a link, on the computer", () => {
  let root: string;
  let vault: Vault;
  let store: FileBaselinesStore;
  let detector: ChangeDetector;
  const outside: string[] = [];

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "change-detector-note-links-")));
    fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true });
    vault = new Vault(root);
    const hot = new HotMetadataStore({ vault: vault as unknown as import("obsidian").Vault, selfPluginId: SELF_PLUGIN_ID });
    await hot.load();
    store = new FileBaselinesStore({ vault: vault as unknown as import("obsidian").Vault, selfPluginId: SELF_PLUGIN_ID });
    detector = new ChangeDetector({
      vault: vault as unknown as import("obsidian").Vault,
      hotMeta: hot,
      baselines: store,
      gi: new GI(root),
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: root,
      syncConfigDir: () => true,
    } as ConstructorParameters<typeof ChangeDetector>[0]);
    writeFile(root, ".gitignore", "!/.editorconfig\n");
    writeFile(root, "Notes/a.md", "a");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
    for (const d of outside.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const outsideFolder = (files: Record<string, string> = {}): string => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ges-note-ext-")));
    outside.push(d);
    for (const [rel, content] of Object.entries(files)) writeFile(d, rel, content);
    return d;
  };
  const linkAt = (target: string, at: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, at)), { recursive: true });
    fs.symlinkSync(target, path.join(root, at));
  };
  const indexed = (): string[] => vault.getFiles().map((f) => f.path);
  const changes = async (): Promise<string[]> =>
    (await detector.findChanges()).map((c) => `${c.kind} ${c.path}`).sort();
  const syncable = async (p: string): Promise<boolean> => {
    const scope = await detector.beginScan();
    try {
      return await detector.checkSyncable(p, scope);
    } finally {
      detector.endScan(scope);
    }
  };
  const baselineOf = async (rel: string, content: string, stat?: { mtime: number; size: number }): Promise<void> => {
    const st = stat ?? (() => {
      const s = fs.statSync(path.join(root, rel));
      return { mtime: s.mtimeMs, size: s.size };
    })();
    await store.set(rel, { baselineSha: await shaOf(content), ...st });
  };

  // The re-ask (docs/tasks/LINKS.md, section 7, step 1) writes down the
  // link that kept a path out — and only a link: a path a rule keeps out
  // stays out when the link goes, so there is nothing to ask again about.
  it("🔑 heldBy: the link that keeps a path out; never for a path a rule keeps out, nor with no open scope", async () => {
    const ext = outsideFolder({ "x.md": "x", "y.tmp": "y", "f.md": "f" });
    linkAt(ext, "Notes/ext");
    linkAt(path.join(ext, "f.md"), "Notes/f.md");
    writeFile(root, ".gitignore", "!/.editorconfig\n*.tmp\n");
    const scope = await detector.beginScan();
    try {
      expect(await detector.heldBy("Notes/ext/x.md", scope)).toBe("Notes/ext");
      expect(await detector.heldBy("Notes/ext/new/deeper.md", scope)).toBe("Notes/ext");
      expect(await detector.heldBy("Notes/ext", scope)).toBe("Notes/ext");
      expect(await detector.heldBy("Notes/f.md", scope)).toBe("Notes/f.md");
      expect(await detector.heldBy("Notes/ext/y.tmp", scope)).toBeNull();
      expect(await detector.heldBy("Notes/a.md", scope)).toBeNull();
    } finally {
      detector.endScan(scope);
    }
    expect(await detector.heldBy("Notes/ext/x.md", scope)).toBeNull();
    expect(await detector.heldBy("Notes/ext/x.md", null)).toBeNull();
  });

  it("🔑 linkHolding: the link alone — a whitelist .gitignore that refuses the bare name still answers with the link; heldBy does not", async () => {
    const ext = outsideFolder({ "x.md": "x" });
    linkAt(ext, "Notes/ext");
    writeFile(root, ".gitignore", "!/.editorconfig\n*\n!*/\n!*.md\n");
    const scope = await detector.beginScan();
    try {
      expect(await detector.heldBy("Notes/ext", scope)).toBeNull();
      expect(await detector.linkHolding("Notes/ext", scope)).toBe("Notes/ext");
      expect(await detector.heldBy("Notes/ext/x.md", scope)).toBe("Notes/ext");
      expect(await detector.linkHolding("Notes/ext/x.md", scope)).toBe("Notes/ext");
      expect(await detector.linkHolding("Notes/a.md", scope)).toBeNull();
    } finally {
      detector.endScan(scope);
    }
    expect(await detector.linkHolding("Notes/ext", scope)).toBeNull();
    expect(await detector.linkHolding("Notes/ext", null)).toBeNull();
  });

  it("heldBy on a phone: no links, nothing held", async () => {
    const ext = outsideFolder({ "x.md": "x" });
    linkAt(ext, "Notes/ext");
    setMockPlatform("mobile");
    try {
      const scope = await detector.beginScan();
      try {
        expect(await detector.heldBy("Notes/ext/x.md", scope)).toBeNull();
      } finally {
        detector.endScan(scope);
      }
    } finally {
      setMockPlatform("desktop");
    }
  });

  it("🔑 a note behind a link to a folder outside the vault is not sent, and the drain's question says no", async () => {
    linkAt(outsideFolder({ "x.md": "x" }), "Notes/ext");
    expect(indexed()).toContain("Notes/ext/x.md"); // Obsidian's index lists it
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await syncable("Notes/ext/x.md")).toBe(false);
    expect(await syncable("Notes/ext/new.md")).toBe(false);
    expect(await syncable("Notes/a.md")).toBe(true);
    expect(await syncable("Notes/new/b.md")).toBe(true); // a folder not there yet
  });

  it("🔑 a note that is itself a link to a file outside the vault is not sent", async () => {
    linkAt(path.join(outsideFolder({ "x.md": "x" }), "x.md"), "Notes/l.md");
    expect(indexed()).toContain("Notes/l.md");
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await syncable("Notes/l.md")).toBe(false);
  });

  it("🔑 an opted-in dot-file that is a link is not sent", async () => {
    linkAt(path.join(outsideFolder({ "e": "root = true" }), "e"), ".editorconfig");
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await syncable(".editorconfig")).toBe(false);
  });

  // A note with a baseline that is now behind a link: never a deletion,
  // never a change, and the drain neither writes nor removes it (its
  // question says no — discovery and the queue's send ask the same). Its
  // baseline is HELD — kept, whatever happened behind the link: a record
  // describes what GitHub has (docs/tasks/LINKS.md Б1б), and GitHub still
  // has the note until the link itself is sent.
  describe.each([
    {
      name: "a folder link, the note changed behind it",
      setup: async (t: { baselineOf: typeof baselineOf; linkAt: typeof linkAt; outsideFolder: typeof outsideFolder }) => {
        await t.baselineOf("Notes/ext/x.md", "x", { mtime: 1, size: 1 });
        t.linkAt(t.outsideFolder({ "x.md": "changed" }), "Notes/ext");
      },
      path: "Notes/ext/x.md",
    },
    {
      name: "a folder link whose target is gone",
      setup: async (t: { baselineOf: typeof baselineOf; linkAt: typeof linkAt; outsideFolder: typeof outsideFolder }) => {
        await t.baselineOf("Notes/ext/x.md", "x", { mtime: 1, size: 1 });
        t.linkAt(path.join(root, "nowhere"), "Notes/ext");
      },
      path: "Notes/ext/x.md",
    },
    {
      name: "a real folder replaced by a link",
      setup: async (t: { baselineOf: typeof baselineOf; linkAt: typeof linkAt; outsideFolder: typeof outsideFolder }) => {
        writeFile(root, "Old/b.md", "b");
        await t.baselineOf("Old/b.md", "b");
        fs.rmSync(path.join(root, "Old"), { recursive: true });
        t.linkAt(t.outsideFolder({ "b.md": "someone else's b" }), "Old");
      },
      path: "Old/b.md",
    },
    {
      name: "a note replaced by a link to a file outside",
      setup: async (t: { baselineOf: typeof baselineOf; linkAt: typeof linkAt; outsideFolder: typeof outsideFolder }) => {
        writeFile(root, "Notes/b.md", "b");
        await t.baselineOf("Notes/b.md", "b");
        fs.rmSync(path.join(root, "Notes/b.md"));
        t.linkAt(path.join(t.outsideFolder({ "b.md": "other" }), "b.md"), "Notes/b.md");
      },
      path: "Notes/b.md",
    },
    {
      name: "a note replaced by a dead link",
      setup: async (t: { baselineOf: typeof baselineOf; linkAt: typeof linkAt; outsideFolder: typeof outsideFolder }) => {
        writeFile(root, "Notes/b.md", "b");
        await t.baselineOf("Notes/b.md", "b");
        fs.rmSync(path.join(root, "Notes/b.md"));
        t.linkAt(path.join(root, "nowhere.md"), "Notes/b.md");
      },
      path: "Notes/b.md",
    },
    {
      // An UNCHANGED note behind a link is not even asked about (asking
      // would list every folder of the vault on every Commit).
      name: "a folder link, the note unchanged since its baseline",
      setup: async (t: { baselineOf: typeof baselineOf; linkAt: typeof linkAt; outsideFolder: typeof outsideFolder }) => {
        t.linkAt(t.outsideFolder({ "x.md": "x" }), "Notes/ext");
        await t.baselineOf("Notes/ext/x.md", "x");
      },
      path: "Notes/ext/x.md",
    },
  ])("🔑 a note with a baseline, now behind a link: $name", ({ setup, path: p }) => {
    it("no change and no deletion, its baseline held; the drain's question says no", async () => {
      await setup({ baselineOf, linkAt, outsideFolder });
      expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
      expect(await store.get(p)).toBeDefined();
      expect(await syncable(p)).toBe(false);
    });
  });

  it("🔑 held, then the link removed and nothing put back: a deletion for every held baseline, changed and unchanged alike", async () => {
    await baselineOf("Notes/ext/x.md", "x", { mtime: 1, size: 1 });
    const ext = outsideFolder({ "x.md": "changed", "y.md": "y" });
    linkAt(ext, "Notes/ext");
    await baselineOf("Notes/ext/y.md", "y"); // its stat read through the link: unchanged
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    fs.unlinkSync(path.join(root, "Notes/ext"));
    expect(await changes()).toEqual([
      "added .gitignore",
      "added Notes/a.md",
      "deleted Notes/ext/x.md",
      "deleted Notes/ext/y.md",
    ]);
  });

  it("🔑 held, then the link removed and the folder put back with the same bytes: no change", async () => {
    writeFile(root, "Old/b.md", "b");
    await baselineOf("Old/b.md", "b");
    const away = path.join(outsideFolder(), "Old");
    fs.renameSync(path.join(root, "Old"), away); // a move keeps the stat
    linkAt(away, "Old");
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    fs.unlinkSync(path.join(root, "Old"));
    fs.renameSync(away, path.join(root, "Old"));
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get("Old/b.md")).toBeDefined();
  });

  it("🔑 a rule beats the link: a baseline behind a link — live or dead — that a .gitignore rule also excludes is dropped silently", async () => {
    writeFile(root, ".gitignore", "!/.editorconfig\n/Notes/ext/x.md\n/Notes/dead/y.md\n");
    await baselineOf("Notes/ext/x.md", "x", { mtime: 1, size: 1 });
    await baselineOf("Notes/dead/y.md", "y", { mtime: 1, size: 1 });
    linkAt(outsideFolder({ "x.md": "changed" }), "Notes/ext"); // listed: Pass 1
    linkAt(path.join(root, "nowhere"), "Notes/dead"); // not listed: Pass 2
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get("Notes/ext/x.md")).toBeUndefined();
    expect(await store.get("Notes/dead/y.md")).toBeUndefined();
  });

  // The settings folder (owner, 2026-12-14): a link there counts as the
  // vault's own file or folder (link-check.ts), as on the owner's devices.
  // Its content travels as ordinary files; a dead one is HELD.

  it("🔑 the settings folder, a file replaced by a link to a file outside the vault: the link's content travels as the file's", async () => {
    writeFile(root, ".gitignore", "!/.editorconfig\n!/.obsidian/.x\n");
    writeFile(root, `${CONFIG_DIR}/.x`, "x");
    await baselineOf(`${CONFIG_DIR}/.x`, "x", { mtime: 1, size: 1 });
    fs.rmSync(path.join(root, CONFIG_DIR, ".x"));
    linkAt(path.join(outsideFolder({ "x": "other" }), "x"), `${CONFIG_DIR}/.x`);
    expect(await syncable(`${CONFIG_DIR}/.x`)).toBe(true);
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md", `modified ${CONFIG_DIR}/.x`]);
    expect(await store.get(`${CONFIG_DIR}/.x`)).toBeDefined();
  });

  it("🔑 the settings folder, a link to a file .gitignore keeps out — directly, or behind a followed link: its content is never sent under the link's name", async () => {
    writeFile(root, ".gitignore", "!/.editorconfig\n!/.obsidian/.x\nPrivate/\n");
    writeFile(root, "Private/diary.md", "secret");
    linkAt(path.join(root, "Private/diary.md"), `${CONFIG_DIR}/.x`);
    const ext = outsideFolder({ "s.css": "s" });
    fs.symlinkSync(path.join(root, "Private/diary.md"), path.join(ext, "diary.css"));
    linkAt(ext, `${CONFIG_DIR}/snippets`);
    expect(await changes()).toEqual([
      "added .gitignore",
      `added ${CONFIG_DIR}/snippets/s.css`,
      "added Notes/a.md",
    ]);
  });

  it("🔑 the settings folder, a link to a file in the vault — as the devices' build recorded it: held — nothing sent, nothing deleted, before or after its target is edited", async () => {
    writeFile(root, ".gitignore", "!/.editorconfig\n!/.obsidian/.x\n");
    writeFile(root, "Notes/x.txt", "x");
    linkAt(path.join(root, "Notes/x.txt"), `${CONFIG_DIR}/.x`);
    await baselineOf(`${CONFIG_DIR}/.x`, "x");
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md", "added Notes/x.txt"]);
    fs.writeFileSync(path.join(root, "Notes/x.txt"), "edited");
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md", "added Notes/x.txt"]);
    expect(await store.get(`${CONFIG_DIR}/.x`)).toBeDefined();
  });

  it("🔑 the settings folder, a folder moved outside the vault and linked back — as the devices' build recorded it: no change, no baseline lost; the link removed: its files deleted", async () => {
    writeFile(root, `${CONFIG_DIR}/snippets/s.css`, "s");
    await baselineOf(`${CONFIG_DIR}/snippets/s.css`, "s");
    const away = path.join(outsideFolder(), "snippets");
    fs.renameSync(path.join(root, CONFIG_DIR, "snippets"), away); // a move keeps the stat
    linkAt(away, `${CONFIG_DIR}/snippets`);
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get(`${CONFIG_DIR}/snippets/s.css`)).toBeDefined();
    // Removing the link removes the folder, as far as the vault can tell.
    fs.unlinkSync(path.join(root, CONFIG_DIR, "snippets"));
    expect(await changes()).toEqual([
      "added .gitignore",
      "added Notes/a.md",
      `deleted ${CONFIG_DIR}/snippets/s.css`,
    ]);
  });

  it("🔑 the settings folder, a link to a folder outside the vault never synced: its files go as ordinary new files", async () => {
    linkAt(outsideFolder({ "s.css": "s", "sub/t.css": "t" }), `${CONFIG_DIR}/snippets`);
    expect(await changes()).toEqual([
      "added .gitignore",
      `added ${CONFIG_DIR}/snippets/s.css`,
      `added ${CONFIG_DIR}/snippets/sub/t.css`,
      "added Notes/a.md",
    ]);
  });

  it("🔑 the settings folder, a dead link: held — no deletion, the baseline kept, the drain's question says no; the target back unchanged: no change", async () => {
    writeFile(root, `${CONFIG_DIR}/snippets/s.css`, "s");
    await baselineOf(`${CONFIG_DIR}/snippets/s.css`, "s");
    const away = path.join(outsideFolder(), "snippets");
    fs.renameSync(path.join(root, CONFIG_DIR, "snippets"), away);
    linkAt(away, `${CONFIG_DIR}/snippets`);
    const gone = `${away}-unplugged`;
    fs.renameSync(away, gone); // the target is gone: the link is dead
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get(`${CONFIG_DIR}/snippets/s.css`)).toBeDefined();
    expect(await syncable(`${CONFIG_DIR}/snippets/s.css`)).toBe(false);
    expect(await syncable(`${CONFIG_DIR}/snippets/new.css`)).toBe(false);
    fs.renameSync(gone, away);
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await syncable(`${CONFIG_DIR}/snippets/new.css`)).toBe(true);
  });

  it("🔑 the settings folder, a link whose target is there but empty: every file under it is deleted (owner: the folder is the vault's own)", async () => {
    writeFile(root, `${CONFIG_DIR}/snippets/s.css`, "s");
    await baselineOf(`${CONFIG_DIR}/snippets/s.css`, "s");
    const away = path.join(outsideFolder(), "snippets");
    fs.renameSync(path.join(root, CONFIG_DIR, "snippets"), away);
    linkAt(away, `${CONFIG_DIR}/snippets`);
    fs.rmSync(path.join(away, "s.css"));
    expect(await changes()).toEqual([
      "added .gitignore",
      "added Notes/a.md",
      `deleted ${CONFIG_DIR}/snippets/s.css`,
    ]);
  });

  it("🔑 the settings folder, a dead link removed by hand: its held baselines become deletions", async () => {
    writeFile(root, `${CONFIG_DIR}/snippets/s.css`, "s");
    await baselineOf(`${CONFIG_DIR}/snippets/s.css`, "s");
    fs.rmSync(path.join(root, CONFIG_DIR, "snippets"), { recursive: true });
    linkAt(path.join(root, "nowhere"), `${CONFIG_DIR}/snippets`);
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    fs.unlinkSync(path.join(root, CONFIG_DIR, "snippets"));
    expect(await changes()).toEqual([
      "added .gitignore",
      "added Notes/a.md",
      `deleted ${CONFIG_DIR}/snippets/s.css`,
    ]);
  });

  // LINKS-TESTS item 29: the disk behind a followed link unplugged in the
  // middle of a Commit. The walk saw a folder and finds nothing to enter;
  // whatever the Commit asks next must see the dead link and hold the path.
  const unpluggedMidCommit = async (): Promise<{ away: string; gone: string }> => {
    writeFile(root, `${CONFIG_DIR}/snippets/s.css`, "s");
    await baselineOf(`${CONFIG_DIR}/snippets/s.css`, "s");
    const away = path.join(outsideFolder(), "snippets");
    fs.renameSync(path.join(root, CONFIG_DIR, "snippets"), away); // a move keeps the stat
    linkAt(away, `${CONFIG_DIR}/snippets`);
    return { away, gone: `${away}-unplugged` };
  };

  it("🔑 the settings folder, a followed link's target unplugged right after the walk listed it: no deletion, the baseline kept; plugged back: no change", async () => {
    const { away, gone } = await unpluggedMidCommit();
    const link = path.join(root, CONFIG_DIR, "snippets");
    const realStat = fs.promises.stat;
    let unpluggedBy: string | null = null;
    vi.spyOn(fs.promises, "stat").mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
      const caller = new Error().stack ?? ""; // taken before any await
      const st = await (realStat as (p: fs.PathLike, o?: unknown) => Promise<fs.Stats>).call(fs.promises, p, opts);
      if (unpluggedBy === null && String(p) === link) {
        unpluggedBy = caller;
        fs.renameSync(away, gone);
      }
      return st;
    }) as never);
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(unpluggedBy).toContain("walkDotDir"); // the walk's own listing classified it
    expect(await store.get(`${CONFIG_DIR}/snippets/s.css`)).toBeDefined();
    vi.restoreAllMocks();
    fs.renameSync(gone, away);
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
  });

  // A link's target can go away — or come back — at any moment of a
  // Commit, and what the operation listed earlier is then out of date.
  // Pass 2 reads "the walk did not see it" as "deleted", so it asks its own
  // questions with listings taken after the walk: behind a link now (dead
  // or not followed) → held; a deletion only when those listings prove the
  // file missing — there after all, or listings that contradict each other
  // (a drive that came and went) → nothing concluded.
  // Found 2026-12-19 (the forbidden-name rename listed the settings folder
  // while the target was there; the walk after it found the link dead;
  // Pass 2 believed the old listing and reported the file DELETED).
  it("🔑 the settings folder, a followed link's target unplugged after the Commit renamed a forbidden name (the folder listed again): no deletion, the baseline kept", async () => {
    const { away, gone } = await unpluggedMidCommit();
    writeFile(root, `${CONFIG_DIR}/a?.json`, "{}");
    const found = await detector.findChanges({
      renameForbidden: async (p) => {
        fs.renameSync(path.join(root, p), path.join(root, p.replace("?", "_")));
        fs.renameSync(away, gone); // unplugged between the two listings
        return true;
      },
    });
    expect(found.map((c) => `${c.kind} ${c.path}`).sort()).toEqual([
      "added .gitignore",
      `added ${CONFIG_DIR}/a_.json`,
      "added Notes/a.md",
    ]);
    expect(await store.get(`${CONFIG_DIR}/snippets/s.css`)).toBeDefined();
  });

  it("🔑 the settings folder, a followed link to a FILE, its target unplugged after the Commit renamed a forbidden name: no deletion, the baseline kept", async () => {
    const away = path.join(outsideFolder({ "x.json": "{}" }), "x.json");
    linkAt(away, `${CONFIG_DIR}/x.json`);
    await baselineOf(`${CONFIG_DIR}/x.json`, "{}");
    writeFile(root, `${CONFIG_DIR}/a?.json`, "{}");
    const found = await detector.findChanges({
      renameForbidden: async (p) => {
        fs.renameSync(path.join(root, p), path.join(root, p.replace("?", "_")));
        fs.renameSync(away, `${away}-unplugged`);
        return true;
      },
    });
    expect(found.map((c) => `${c.kind} ${c.path}`).sort()).toEqual([
      "added .gitignore",
      `added ${CONFIG_DIR}/a_.json`,
      "added Notes/a.md",
    ]);
    expect(await store.get(`${CONFIG_DIR}/x.json`)).toBeDefined();
  });

  it("🔑 the settings folder, a forbidden name renamed inside a followed folder (that folder listed too), then its target unplugged: no deletion at any depth", async () => {
    const { away, gone } = await unpluggedMidCommit();
    writeFile(root, `${CONFIG_DIR}/snippets/sub/t.css`, "t");
    await baselineOf(`${CONFIG_DIR}/snippets/sub/t.css`, "t");
    writeFile(root, `${CONFIG_DIR}/snippets/b?.css`, "b");
    const found = await detector.findChanges({
      renameForbidden: async (p) => {
        fs.renameSync(path.join(root, p), path.join(root, p.replace("?", "_")));
        fs.renameSync(away, gone);
        return true;
      },
    });
    expect(found.map((c) => `${c.kind} ${c.path}`).sort()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get(`${CONFIG_DIR}/snippets/s.css`)).toBeDefined();
    expect(await store.get(`${CONFIG_DIR}/snippets/sub/t.css`)).toBeDefined();
  });

  it("🔑 the settings folder itself a followed link, unplugged right after the root was listed for the walk: no deletion, the baseline kept; plugged back: no change", async () => {
    writeFile(root, `${CONFIG_DIR}/app.json`, "{}");
    await baselineOf(`${CONFIG_DIR}/app.json`, "{}");
    const away = path.join(outsideFolder(), "cfg");
    fs.renameSync(path.join(root, CONFIG_DIR), away);
    linkAt(away, CONFIG_DIR);
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]); // live: nothing to send
    const link = path.join(root, CONFIG_DIR);
    const realStat = fs.promises.stat;
    let unpluggedBy: string | null = null;
    vi.spyOn(fs.promises, "stat").mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
      const caller = new Error().stack ?? "";
      const st = await (realStat as (p: fs.PathLike, o?: unknown) => Promise<fs.Stats>).call(fs.promises, p, opts);
      if (unpluggedBy === null && String(p) === link && caller.includes("mayEnterFolder")) {
        unpluggedBy = caller;
        fs.renameSync(away, `${away}-unplugged`);
      }
      return st;
    }) as never);
    const found = (await detector.findChanges()).map((c) => `${c.kind} ${c.path}`).sort();
    expect(unpluggedBy).not.toBeNull();
    expect(found).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get(`${CONFIG_DIR}/app.json`)).toBeDefined();
    vi.restoreAllMocks();
    fs.renameSync(`${away}-unplugged`, away);
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
  });

  it("🔑 the settings folder, a dead link's target plugged back right after the walk listed it dead: no deletion, the baseline kept; the next Commit: no change", async () => {
    const { away, gone } = await unpluggedMidCommit();
    fs.renameSync(away, gone); // dead before the Commit
    const link = path.join(root, CONFIG_DIR, "snippets");
    const realRealpath = fs.promises.realpath;
    let pluggedBy: string | null = null;
    // The walk's listing asks the link's real path, finds it dead and
    // keeps it a link; the disk goes back in right after that answer.
    vi.spyOn(fs.promises, "realpath").mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
      const caller = new Error().stack ?? "";
      try {
        return await (realRealpath as (p: fs.PathLike, o?: unknown) => Promise<string>).call(fs.promises, p, opts);
      } finally {
        if (pluggedBy === null && String(p) === link && caller.includes("walkDotDir")) {
          pluggedBy = caller;
          fs.renameSync(gone, away);
        }
      }
    }) as never);
    const found = (await detector.findChanges()).map((c) => `${c.kind} ${c.path}`).sort();
    expect(pluggedBy).not.toBeNull();
    expect(found).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get(`${CONFIG_DIR}/snippets/s.css`)).toBeDefined();
    vi.restoreAllMocks();
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
  });

  it("🔑 the settings folder, a drive that comes and goes: dead at the walk, back when Pass 2 lists the settings folder, gone again before it lists the link: no deletion, the baseline kept", async () => {
    const { away, gone } = await unpluggedMidCommit();
    fs.renameSync(away, gone); // dead before the Commit
    const link = path.join(root, CONFIG_DIR, "snippets");
    const realRealpath = fs.promises.realpath;
    const realStat = fs.promises.stat;
    let pluggedBy: string | null = null;
    let unpluggedAgain = false;
    vi.spyOn(fs.promises, "realpath").mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
      const caller = new Error().stack ?? "";
      try {
        return await (realRealpath as (p: fs.PathLike, o?: unknown) => Promise<string>).call(fs.promises, p, opts);
      } finally {
        if (pluggedBy === null && String(p) === link && caller.includes("walkDotDir")) {
          pluggedBy = caller;
          fs.renameSync(gone, away);
        }
      }
    }) as never);
    // Pass 2's listing of the settings folder finds the link live (a
    // folder); the drive goes right after that answer.
    vi.spyOn(fs.promises, "stat").mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
      const st = await (realStat as (p: fs.PathLike, o?: unknown) => Promise<fs.Stats>).call(fs.promises, p, opts);
      if (pluggedBy !== null && !unpluggedAgain && String(p) === link) {
        unpluggedAgain = true;
        fs.renameSync(away, gone);
      }
      return st;
    }) as never);
    const found = (await detector.findChanges()).map((c) => `${c.kind} ${c.path}`).sort();
    expect(pluggedBy).not.toBeNull();
    expect(unpluggedAgain).toBe(true);
    expect(found).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get(`${CONFIG_DIR}/snippets/s.css`)).toBeDefined();
  });

  it("🔑 a forbidden name with a baseline, renamed by the Commit: the old name's deletion goes in the same Commit as the new name (Pass 2 lists after the rename, not before)", async () => {
    writeFile(root, `${CONFIG_DIR}/a?.json`, "{}");
    await baselineOf(`${CONFIG_DIR}/a?.json`, "{}");
    const found = await detector.findChanges({
      renameForbidden: async (p) => {
        fs.renameSync(path.join(root, p), path.join(root, p.replace("?", "_")));
        return true;
      },
    });
    expect(found.map((c) => `${c.kind} ${c.path}`).sort()).toEqual([
      "added .gitignore",
      `added ${CONFIG_DIR}/a_.json`,
      "added Notes/a.md",
      `deleted ${CONFIG_DIR}/a?.json`,
    ]);
  });

  it("🔑 a note on disk that Obsidian's index does not list (yet): not taken for deleted — nothing concluded, the baseline kept (on a computer)", async () => {
    writeFile(root, "Notes/b.md", "b");
    await baselineOf("Notes/b.md", "b");
    const all = vault.getFiles.bind(vault);
    vi.spyOn(vault, "getFiles").mockImplementation(() => all().filter((f: { path: string }) => f.path !== "Notes/b.md"));
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md"]);
    expect(await store.get("Notes/b.md")).toBeDefined();
    vi.restoreAllMocks();
    fs.rmSync(path.join(root, "Notes/b.md"));
    expect(await changes()).toEqual(["added .gitignore", "added Notes/a.md", "deleted Notes/b.md"]);
  });

  it("🔑 the cost: an unchanged note is not asked about; a changed one lists only the folders on its way", async () => {
    writeFile(root, "Notes/A/x.md", "x");
    writeFile(root, "Notes/B/y.md", "y");
    for (const [rel, c] of [["Notes/a.md", "a"], ["Notes/A/x.md", "x"], ["Notes/B/y.md", "y"], [".gitignore", "!/.editorconfig\n"]]) {
      await baselineOf(rel, c);
    }
    const real = fs.promises.readdir;
    const listed: string[] = [];
    vi.spyOn(fs.promises, "readdir").mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
      listed.push(path.relative(root, String(p)).split(path.sep).join("/"));
      return (real as (p: fs.PathLike, o?: unknown) => Promise<unknown>).call(fs.promises, p, opts);
    }) as never);
    // The root and the settings folder are listed by the dot-space walk
    // anyway; what matters is the ordinary folders.
    const ordinary = (): string[] => [...new Set(listed.filter((p) => p !== "" && !p.startsWith(".")))].sort();
    expect(await changes()).toEqual([]);
    expect(ordinary()).toEqual([]);
    // Nothing gone: Pass 2's own listings (taken after the walk) are never
    // made, so no folder is listed twice.
    expect(listed.length).toBe(new Set(listed).size);
    writeFile(root, "Notes/A/x.md", "x2");
    expect(await changes()).toEqual(["modified Notes/A/x.md"]);
    expect(ordinary()).toEqual(["Notes", "Notes/A"]);
    // A deleted note: each folder on its way is listed once more, after
    // the walk — and only once, however many files were in it.
    writeFile(root, "Notes/A/x.md", "x");
    await baselineOf("Notes/A/x.md", "x");
    writeFile(root, "Notes/B/z.md", "z");
    await baselineOf("Notes/B/z.md", "z");
    fs.rmSync(path.join(root, "Notes/B"), { recursive: true });
    listed.splice(0);
    expect(await changes()).toEqual(["deleted Notes/B/y.md", "deleted Notes/B/z.md"]);
    expect(listed.filter((p) => p !== "" && !p.startsWith(".")).sort()).toEqual(["Notes", "Notes/B"]);
  });
});

describe("TD4.3 — a root dotfile that is no longer opted in leaves scope SILENTLY", () => {
  // The behaviour change that came with deleting `walkRootDotfiles`.
  // That walk listed the vault root and took every dotfile it found,
  // which made dot-space default-VISIBLE there — the opposite of D1. So
  // a `.editorconfig` synced by an older version is now out of scope.
  //
  // Out of scope must mean a silent `store.remove`, NOT a `deleted`
  // change: emitting the delete would erase the file from the remote
  // and from every other device, over a rule the user never wrote.
  let f: ReturnType<typeof fixture>;

  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("drops the baseline row and emits nothing", async () => {
    writeFile(f.root, ".editorconfig", "root = true\n");
    writeFile(f.root, ".gitignore", "");
    // It was synced once, by a version that took every root dotfile.
    await f.store.set(".editorconfig", {
      baselineSha: await shaOf("root = true\n"),
      mtime: 1,
      size: 1,
    });

    const out = await f.detector.findChanges();
    expect(out.map((c) => c.path)).not.toContain(".editorconfig");
    expect(out.some((c) => c.kind === "deleted")).toBe(false);
    // ...and the stale row is gone, so it stops being reconsidered.
    expect(await f.store.get(".editorconfig")).toBeFalsy();
    // The file itself is untouched on disk — leaving scope is not
    // deleting.
    expect(fs.existsSync(path.join(f.root, ".editorconfig"))).toBe(true);
  });

  it("naming it again brings it back without any special case", async () => {
    writeFile(f.root, ".editorconfig", "root = true\n");
    writeFile(f.root, ".gitignore", "!/.editorconfig\n");
    const out = await f.detector.findChanges();
    expect(out.map((c) => c.path)).toContain(".editorconfig");
  });
});

describe("Pass 2 belt — an interrupted walk is not a mass deletion (§3.3)", () => {
  // D7 answers "is this path reachable in principle". The belt answers
  // a different question: "did we actually manage to look, this pass".
  // A configured target whose walk dies half-way leaves its subtree
  // unvisited, and from Pass 2's seat unvisited is indistinguishable
  // from deleted — so the belt makes it conclude nothing at all.
  let f: ReturnType<typeof fixture>;

  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  // Make ONE directory's listing throw, leaving the rest of the vault
  // enumerable — the shape of a folder vanishing mid-walk on Android.
  const breakListingOf = (dir: string) => failListingAt(f.root, [dir]);

  it("a failed target's snapshot paths are neither deleted nor forgotten", async () => {
    writeFile(f.root, ".myconfig/note.md", "a");
    writeFile(f.root, ".gitignore", "!/.myconfig/\n");
    await f.store.set(".myconfig/note.md", {
      baselineSha: await shaOf("a"),
      mtime: 1,
      size: 1,
    });

    breakListingOf(".myconfig");
    const out = await f.detector.findChanges();

    expect(out.some((c) => c.path === ".myconfig/note.md")).toBe(false);
    expect(out.some((c) => c.kind === "deleted")).toBe(false);
    // The row survives: it is still true as far as we know, and the
    // next pass looks again.
    expect(await f.store.get(".myconfig/note.md")).toBeTruthy();
  });

  it("configDir is a target like any other, and the belt covers it", async () => {
    // The one that historically threw: Obsidian rewriting its own
    // config mid-walk on Android. Before B2 configDir was walked by a
    // hardcoded branch; it is a walk target now, and the belt has to
    // reach it or a transient listing failure deletes the user's
    // config from every device.
    writeFile(f.root, `${CONFIG_DIR}/app.json`, "{}");
    writeFile(f.root, ".gitignore", "");
    await f.store.set(`${CONFIG_DIR}/app.json`, {
      baselineSha: await shaOf("{}"),
      mtime: 1,
      size: 1,
    });
    breakListingOf(CONFIG_DIR);

    const out = await f.detector.findChanges();
    expect(out.some((c) => c.kind === "deleted")).toBe(false);
    expect(await f.store.get(`${CONFIG_DIR}/app.json`)).toBeTruthy();
  });

  it("PER TARGET: a healthy target still reports its real deletions", async () => {
    // A single boolean would have protected both targets, masking a
    // genuine delete under the one that walked fine. That is why the
    // belt is keyed by target.
    writeFile(f.root, ".myconfig/note.md", "a");
    writeFile(f.root, ".other/gone.md", "b");
    writeFile(f.root, ".gitignore", "!/.myconfig/\n!/.other/\n");
    await f.store.set(".myconfig/note.md", {
      baselineSha: await shaOf("a"),
      mtime: 1,
      size: 1,
    });
    await f.store.set(".other/gone.md", {
      baselineSha: await shaOf("b"),
      mtime: 1,
      size: 1,
    });
    // `.other` walks fine, and its file really is gone from disk.
    fs.rmSync(path.join(f.root, ".other/gone.md"));
    breakListingOf(".myconfig");

    const out = await f.detector.findChanges();
    const deleted = out.filter((c) => c.kind === "deleted").map((c) => c.path);
    expect(deleted).toEqual([".other/gone.md"]);
  });

  it("reports the incomplete target, so a persistent failure is visible", async () => {
    const seen: string[] = [];
    const detector = new ChangeDetector({
      vault: f.vault as unknown as import("obsidian").Vault,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      logWalkIncomplete: (t) => seen.push(t),
    });
    writeFile(f.root, ".myconfig/note.md", "a");
    writeFile(f.root, ".gitignore", "!/.myconfig/\n");
    breakListingOf(".myconfig");
    await detector.findChanges();
    expect(seen).toEqual([".myconfig"]);
  });
});

describe("scope belongs to the OPERATION, not to the detector", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("the fail-loud fires for a scope that has ended", async () => {
    // A scope kept past its operation would let a later lifecycle bug
    // silently reuse the PREVIOUS operation's set — the stale-set state
    // TD7.5 exists to make loud.
    writeFile(f.root, ".gitignore", "");
    const scope = await f.detector.beginScan();
    await expect(f.detector.checkSyncable(".editorconfig", scope)).resolves.toBe(false);
    f.detector.endScan(scope);
    await expect(f.detector.checkSyncable(".editorconfig", scope)).rejects.toThrow(/beginScan/);
    await expect(f.detector.checkSyncable(".editorconfig", null)).rejects.toThrow(/beginScan/);
  });

  it("a scan that throws still ends its scope", async () => {
    writeFile(f.root, ".gitignore", "");
    const real = f.vault.adapter;
    const wrapped = {
      ...real,
      list: async () => {
        throw new Error("boom");
      },
    };
    Object.defineProperty(f.vault, "adapter", {
      get: () => wrapped,
      configurable: true,
    });
    const ended: unknown[] = [];
    const endScan = f.detector.endScan.bind(f.detector);
    f.detector.endScan = (s) => {
      ended.push(s);
      endScan(s);
    };
    await f.detector.findChanges().catch(() => undefined);
    Object.defineProperty(f.vault, "adapter", {
      get: () => real,
      configurable: true,
    });
    expect(ended).toHaveLength(1);
    await expect(
      f.detector.checkSyncable(".editorconfig", ended[0] as never),
    ).rejects.toThrow(/beginScan/);
  });

  // Owner's field report (2026-10-09, ~/Obsidian-test): a drain and a
  // commit pass ran at the same time — by design they may (R3b) — and both
  // opened a scope on the ONE detector. The drain ended first and dropped
  // the scope under the commit pass still scanning: "the dot-space opt-in
  // set was never computed for this operation".
  it("🔑 overlapping operations: one ending does not end the other's scope", async () => {
    writeFile(f.root, ".gitignore", "");
    const drain = await f.detector.beginScan();
    const commit = await f.detector.beginScan();
    f.detector.endScan(drain); // the drain ends first
    await expect(f.detector.checkSyncable(".editorconfig", commit)).resolves.toBe(false);
    f.detector.endScan(commit); // the commit pass ends
    await expect(f.detector.checkSyncable(".editorconfig", commit)).rejects.toThrow(/beginScan/);
  });

  // Owner, 2026-11-30 (chapter 3): which dot-paths an operation covers is
  // read once, when it starts, and kept to its end. The set used to be ONE
  // field on the detector that every later beginScan replaced — a drain
  // starting during a Commit (or the other way round) changed the running
  // operation's set.
  it("🔑 a set read later does not change an earlier operation's", async () => {
    writeFile(f.root, ".editorconfig", "root = true\n");
    writeFile(f.root, ".gitignore", "");
    const first = await f.detector.beginScan();
    writeFile(f.root, ".gitignore", "!/.editorconfig\n");
    const second = await f.detector.beginScan();
    expect(await f.detector.checkSyncable(".editorconfig", second)).toBe(true);
    expect(await f.detector.checkSyncable(".editorconfig", first)).toBe(false);
    f.detector.endScan(second);
    f.detector.endScan(first);
  });

  // The destructive direction (D7): a set that WIDENS between the scan's
  // listing and its baseline pass. The Commit listed the vault without
  // `.myconfig/`; a drain starting meanwhile read a root .gitignore that
  // opts it in. Judged by the drain's set, a file the Commit never listed
  // but whose baseline exists looked deleted — and its deletion went to
  // every device.
  it("🔑 a drain starting mid-scan with a wider set → no deletion of a file the scan did not list", async () => {
    writeFile(f.root, ".gitignore", "");
    writeFile(f.root, ".myconfig/a.md", "kept\n");
    writeFile(f.root, "note.md", "n\n");
    await f.store.setMany([
      { path: ".myconfig/a.md", baselineSha: "1".repeat(40), mtime: 1, size: 5 },
    ]);
    const check = f.detector.checkSyncable.bind(f.detector);
    let drainScope: unknown = null;
    f.detector.checkSyncable = async (p, scope) => {
      if (drainScope === null) {
        writeFile(f.root, ".gitignore", "!/.myconfig/\n"); // pulled by a drain
        drainScope = await f.detector.beginScan(); // …that starts now
      }
      return check(p, scope);
    };
    const changes = await f.detector.findChanges();
    expect(drainScope).not.toBeNull();
    expect(changes.filter((c) => c.path === ".myconfig/a.md")).toEqual([]);
    f.detector.endScan(drainScope as never);
  });

  it("a fresh scan sees a rule added since the last one", async () => {
    // The matcher holds a parsed level by mtime for up to 500 ms, so
    // without invalidating the root node at scan start the set and `gi`
    // could answer from different generations of the file the user just
    // edited.
    writeFile(f.root, ".editorconfig", "root = true\n");
    writeFile(f.root, ".gitignore", "");
    expect((await f.detector.findChanges()).map((c) => c.path)).not.toContain(
      ".editorconfig",
    );
    writeFile(f.root, ".gitignore", "!/.editorconfig\n");
    expect((await f.detector.findChanges()).map((c) => c.path)).toContain(
      ".editorconfig",
    );
  });
});

// Owner, 2026-11-30 (chapter 3): "Sync configs" and "Sync plugins
// data.json" are read when an operation starts and kept to its end, like
// the dot-path set. Read live, "Sync configs" turned back on between a
// Commit's listing (which skipped the config folder) and its baseline
// pass made every config file with a baseline look deleted.
describe("the two settings belong to the OPERATION too", () => {
  let f: ReturnType<typeof fixture>;
  let settings: Settings;
  beforeEach(() => {
    settings = { syncConfigDir: true, pushPluginsDataJson: false };
    f = fixture(settings);
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("🔑 \"Sync configs\" turned on mid-scan → no deletion of a config file the scan did not list", async () => {
    settings.syncConfigDir = false;
    writeFile(f.root, ".gitignore", "");
    writeFile(f.root, "note.md", "n\n");
    writeFile(f.root, ".obsidian/snippets/a.css", "p { }\n");
    await f.store.setMany([
      { path: ".obsidian/snippets/a.css", baselineSha: "1".repeat(40), mtime: 1, size: 7 },
    ]);
    const check = f.detector.checkSyncable.bind(f.detector);
    f.detector.checkSyncable = async (p, scope) => {
      settings.syncConfigDir = true; // the person turns it back on
      return check(p, scope);
    };
    const changes = await f.detector.findChanges();
    expect(changes.filter((c) => c.path === ".obsidian/snippets/a.css")).toEqual([]);
  });

  it("🔑 a scope keeps the \"Sync configs\" it started with, both ways", async () => {
    const file = ".obsidian/snippets/a.css";
    settings.syncConfigDir = true;
    const on = await f.detector.beginScan();
    settings.syncConfigDir = false;
    const off = await f.detector.beginScan();
    settings.syncConfigDir = true;
    expect(await f.detector.checkSyncable(file, off)).toBe(false);
    settings.syncConfigDir = false;
    expect(await f.detector.checkSyncable(file, on)).toBe(true);
    f.detector.endScan(on);
    f.detector.endScan(off);
  });

  it("🔑 a scope keeps the \"Sync plugins data.json\" it started with, both ways", async () => {
    const file = ".obsidian/plugins/other/data.json";
    settings.pushPluginsDataJson = false;
    const off = await f.detector.beginScan();
    settings.pushPluginsDataJson = true;
    const on = await f.detector.beginScan();
    expect(await f.detector.checkSyncable(file, off)).toBe(false);
    settings.pushPluginsDataJson = false;
    expect(await f.detector.checkSyncable(file, on)).toBe(true);
    f.detector.endScan(off);
    f.detector.endScan(on);
  });

  // The `.gitkeep` phase asks with no scope (ordinary folders only, which
  // neither setting touches); without a scope nothing is kept, and the
  // answer follows the setting of the moment.
  it("no scope, or an ended one, reads the setting of the moment", async () => {
    const file = ".obsidian/snippets/a.css";
    settings.syncConfigDir = false;
    const scope = await f.detector.beginScan();
    f.detector.endScan(scope);
    expect(await f.detector.checkSyncable(file, null)).toBe(false);
    expect(await f.detector.checkSyncable(file, scope)).toBe(false);
    settings.syncConfigDir = true; // past the setting: a dot-path with no set
    await expect(f.detector.checkSyncable(file, null)).rejects.toThrow(/beginScan/);
    await expect(f.detector.checkSyncable(file, scope)).rejects.toThrow(/beginScan/);
  });
});

describe("D6a end to end — keeping the root .gitignore to one machine", () => {
  // A capability the README documents, so it has to work through the
  // WHOLE path, not just at the matcher. Two gates stand between the
  // user's line and the outcome, and they answer different questions:
  // D7 asks "can discovery reach this?" — and for the root control file
  // the answer is a structural YES, on purpose (B2-1) — while gi asks
  // "is it permitted?", which is where the user's `/.gitignore` line
  // wins by last-match. Only the second one may say no here; if D7 said
  // it, a deliberate per-device choice would be indistinguishable from
  // a discovery hole.
  let f: ReturnType<typeof fixture>;

  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("the file stops being offered for sync, while everything it governs still is", async () => {
    writeFile(f.root, "note.md", "hello");
    writeFile(f.root, ".editorconfig", "root = true\n");
    writeFile(f.root, ".gitignore", "!/.editorconfig\n");

    // Before: the control file syncs, like any shared rule set.
    let paths = (await f.detector.findChanges()).map((c) => c.path).sort();
    expect(paths).toEqual([".editorconfig", ".gitignore", "note.md"]);

    // The user makes it local — the D6a line, written below our
    // managed section the way the README describes.
    writeFile(f.root, ".gitignore", "!/.editorconfig\n/.gitignore\n");

    paths = (await f.detector.findChanges()).map((c) => c.path).sort();
    expect(paths).not.toContain(".gitignore");
    // ...and it is still GOVERNING: its own `!`-rule keeps working, and
    // ordinary files are unaffected.
    expect(paths).toEqual([".editorconfig", "note.md"]);
  });

  it("leaving scope is silent — no `deleted` reaches the remote", async () => {
    // The file was shared before, so a baseline exists for it. Dropping
    // out of scope must not look like the user deleted it.
    writeFile(f.root, ".gitignore", "/.gitignore\n");
    await f.store.set(".gitignore", {
      baselineSha: await shaOf("old"),
      mtime: 1,
      size: 1,
    });
    const out = await f.detector.findChanges();
    expect(out.some((c) => c.kind === "deleted")).toBe(false);
    expect(fs.existsSync(path.join(f.root, ".gitignore"))).toBe(true);
  });
});

// PLUGIN-UPDATE-COMPAT Фаза 2, Крок 4 — a held plugin's paths are
// invisible in BOTH directions (§5.3).
//
// Tested directly rather than only through its consequences. The
// mistake this guards against is implementing the hold as a filter on
// the PULL side alone: everything downstream would look right, while a
// user's hand-installed (therefore OLDER) copy quietly travelled to the
// repo and rolled the update back on every healthy device.
describe("§5.3 a held plugin is invisible to sync, both ways", () => {
  let f: ReturnType<typeof fixture>;
  const HELD = `${CONFIG_DIR}/plugins/templater-obsidian`;

  beforeEach(async () => {
    f = fixture();
    await f.hot.update({
      heldPluginUpdates: {
        "templater-obsidian": {
          minAppVersion: "1.13.0",
          heldVersion: "2.24.3",
          baselines: [],
        },
      },
    });
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("PULL: checkSyncable says no for every path under the held folder", async () => {
    // ⚠️ No `beginScan()` here, on purpose. Every OTHER dot-path answer
    // needs the opt-in set and fails loud without it (DOT-FILES §5);
    // the hold is decided before that, because it is a path rule that
    // no scan could change and the drain asks it from contexts that
    // have not begun one.
    expect(await f.detector.checkSyncable(`${HELD}/main.js`, null)).toBe(false);
    expect(await f.detector.checkSyncable(`${HELD}/manifest.json`, null)).toBe(false);
    expect(await f.detector.checkSyncable(`${HELD}/data.json`, null)).toBe(false);
  });

  // The re-ask writes down only links (docs/tasks/LINKS.md, section 7,
  // step 1): a held plugin has a lift of its own, even when its folder is a
  // dead link.
  it("heldBy: a held plugin's folder behind a dead link is not written down for the re-ask; without the hold it is", async () => {
    fs.mkdirSync(path.join(f.root, CONFIG_DIR, "plugins"), { recursive: true });
    fs.symlinkSync(path.join(f.root, "nowhere"), path.join(f.root, HELD));
    const ask = async (): Promise<string | null> => {
      const scope = await f.detector.beginScan();
      try {
        return await f.detector.heldBy(`${HELD}/main.js`, scope);
      } finally {
        f.detector.endScan(scope);
      }
    };
    expect(await ask()).toBeNull();
    await f.hot.update({ heldPluginUpdates: {} });
    expect(await ask()).toBe(HELD);
  });

  it("PUSH: a local edit under the held folder is not emitted as a change", async () => {
    writeFile(f.root, `${HELD}/main.js`, "locally installed older build");
    const changes = await f.detector.findChanges();
    expect(changes.map((c) => c.path)).not.toContain(`${HELD}/main.js`);
  });

  it("a DIFFERENT plugin is unaffected — the hold is per plugin, not per configDir", async () => {
    const other = `${CONFIG_DIR}/plugins/dataview/main.js`;
    const scope = await f.detector.beginScan();
    expect(await f.detector.checkSyncable(other, scope)).toBe(true);
    f.detector.endScan(scope);
    writeFile(f.root, other, "x");
    const changes = await f.detector.findChanges();
    expect(changes.map((c) => c.path)).toContain(other);
  });
});

// COMMIT-PASS-PERF Крок 1: every hash the detector takes goes through the
// injected `hashBlob` (production: the worker orchestra), never the
// main-thread `calculateGitBlobSHA` directly. Three sites hash: the added
// dedup, the modified verify, and the single-path findChangeForPath. Each
// test proves the injected RESULT drives the decision, not merely that the
// spy was called — a hasher that is called and then ignored would pass a
// call-count check.
describe("COMMIT-PASS-PERF Крок 1 — the detector hashes through the injected hashBlob", () => {
  const AHEAD = 2_000_000_000_000;
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const detectorWith = (
    sha: (bytes: ArrayBuffer) => Promise<string>,
    peek?: (path: string) => Promise<string | null>,
  ): ChangeDetector =>
    new ChangeDetector({
      vault: f.vault as unknown as import("obsidian").Vault,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      hashBlob: async (bytes) => ({ sha: await sha(bytes), bytes }),
      ...(peek ? { queue: { peekLatestPathSha: peek } } : {}),
    });

  it("modified verify: an injected sha equal to the baseline makes the file UNCHANGED", async () => {
    writeFile(f.root, "a.md", "edited on disk");
    setMtime(f.root, "a.md", AHEAD);
    await f.store.set("a.md", { baselineSha: "BASELINE", mtime: 1, size: 1 });
    const seen: string[] = [];
    const det = detectorWith(async (bytes) => {
      seen.push(new TextDecoder().decode(bytes));
      return "BASELINE";
    });
    const out = await det.findChanges();
    expect(seen).toEqual(["edited on disk"]);
    expect(out.find((c) => c.path === "a.md")).toBeUndefined();
  });

  it("added dedup: an injected sha equal to the queued one suppresses the re-emit", async () => {
    writeFile(f.root, "a.md", "queued bytes");
    setMtime(f.root, "a.md", AHEAD);
    const spy = vi.fn(async () => "QUEUED");
    const det = detectorWith(spy, async () => "QUEUED");
    const out = await det.findChanges();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(out.find((c) => c.path === "a.md")).toBeUndefined();
  });

  it("findChangeForPath: an injected sha equal to the baseline returns null", async () => {
    writeFile(f.root, "Notes/x.md", "v2-different");
    await f.store.set("Notes/x.md", { baselineSha: "BASELINE", mtime: 1, size: 2 });
    const spy = vi.fn(async () => "BASELINE");
    const det = detectorWith(spy);
    expect(await det.findChangeForPath("Notes/x.md")).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("without hashBlob the default is the main-thread calculateGitBlobSHA (unit-test path unchanged)", async () => {
    writeFile(f.root, "Notes/x.md", "v1");
    await f.store.set("Notes/x.md", {
      baselineSha: await calculateGitBlobSHA(
        new TextEncoder().encode("v1").buffer as ArrayBuffer,
      ),
      mtime: 1,
      size: 2,
    });
    // f.detector carries no hashBlob; identical bytes must still read
    // as unchanged, i.e. the fallback hasher computes the real git sha.
    expect(await f.detector.findChangeForPath("Notes/x.md")).toBeNull();
  });
});

// COMMIT-PASS-PERF Крок 2: a change the detector PROVED carries its sha,
// and its bytes are already in sync_store (pinned). Unchanged files are
// never stored; a file that still needs its canonical write-back goes
// sha-less, so the writer (not the scan) rewrites it.
describe("COMMIT-PASS-PERF Крок 2 — store the blob while hashing it", () => {
  const AHEAD = 2_000_000_000_000;
  let f: ReturnType<typeof fixture>;
  let saved: Map<string, string>;

  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
    saved = new Map();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const detector = (opts: {
    canonicalize?: boolean;
    peek?: (path: string) => Promise<string | null>;
  } = {}): ChangeDetector =>
    new ChangeDetector({
      vault: f.vault as unknown as import("obsidian").Vault,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      syncStore: {
        retain: async (_owner, sha, produce) => {
          const bytes = await produce();
          saved.set(sha, new TextDecoder().decode(bytes!));
          return true;
        },
      },
      autoCanonicalize: () => opts.canonicalize ?? false,
      ...(opts.peek ? { queue: { peekLatestPathSha: opts.peek } } : {}),
    });

  const stageModified = async (rel: string, content: string, baseline: string): Promise<void> => {
    writeFile(f.root, rel, content);
    setMtime(f.root, rel, AHEAD);
    await f.store.set(rel, { baselineSha: baseline, mtime: 1, size: 1 });
  };

  it("modified, proven: the change carries the sha + byte length, and exactly those bytes were stored", async () => {
    await stageModified("a.md", "new bytes\n", "OLD");
    const out = await detector().findChanges();
    const sha = await shaOf("new bytes\n");
    expect(out).toEqual([
      expect.objectContaining({ kind: "modified", path: "a.md", sha, size: 10 }),
    ]);
    expect(saved.get(sha)).toBe("new bytes\n");
  });

  it("self-heal pass (baseline mtime 0, same content): nothing is stored, nothing emitted", async () => {
    writeFile(f.root, "a.md", "same\n");
    await f.store.set("a.md", { baselineSha: await shaOf("same\n"), mtime: 0, size: 5 });
    const out = await detector().findChanges();
    expect(out).toEqual([]);
    expect(saved.size).toBe(0);
  });

  it("added, proven (queue wired, not in it): carries sha, blob stored", async () => {
    writeFile(f.root, "n.md", "fresh\n");
    const out = await detector({ peek: async () => null }).findChanges();
    const sha = await shaOf("fresh\n");
    expect(out).toEqual([
      expect.objectContaining({ kind: "added", path: "n.md", sha, size: 6 }),
    ]);
    expect(saved.get(sha)).toBe("fresh\n");
  });

  it("added, already queued with these bytes: skipped, nothing stored", async () => {
    writeFile(f.root, "n.md", "fresh\n");
    const sha = await shaOf("fresh\n");
    const out = await detector({ peek: async () => sha }).findChanges();
    expect(out).toEqual([]);
    expect(saved.size).toBe(0);
  });

  it("toggle ON, canonical file changed: the carried sha is of the CANONICAL bytes (what the writer records)", async () => {
    await stageModified("a.md", "v2\n", "OLD");
    const out = await detector({ canonicalize: true }).findChanges();
    expect(out[0]).toMatchObject({ sha: await shaOf("v2\n") });
  });

  it("toggle ON, file needs its write-back (no trailing NL): emitted WITHOUT a sha, nothing stored — even when its canonical form equals the baseline", async () => {
    // Canonical "same\n" == baseline, but the live file lacks the
    // trailing newline. The raw-hash detector emitted this (raw ≠
    // baseline) and the writer rewrote the file; that verdict stays.
    await stageModified("a.md", "same", await shaOf("same\n"));
    const out = await detector({ canonicalize: true }).findChanges();
    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe("modified");
    expect("sha" in out[0] && out[0].sha).toBeFalsy();
    expect(saved.size).toBe(0);
    // The scan itself never writes to the vault.
    expect(fs.readFileSync(path.join(f.root, "a.md"), "utf8")).toBe("same");
  });

  it("toggle OFF: a CRLF file is hashed raw — byte-exact, as before", async () => {
    await stageModified("a.md", "x\r\ny", "OLD");
    const out = await detector().findChanges();
    expect(out[0]).toMatchObject({ sha: await shaOf("x\r\ny") });
  });

  it("findChangeForPath, modified: carries sha, blob stored", async () => {
    writeFile(f.root, "Notes/x.md", "v2\n");
    await f.store.set("Notes/x.md", { baselineSha: "OLD", mtime: 1, size: 1 });
    const out = await detector().findChangeForPath("Notes/x.md");
    const sha = await shaOf("v2\n");
    expect(out).toMatchObject({ kind: "modified", sha, size: 3 });
    expect(saved.get(sha)).toBe("v2\n");
  });

  it("no syncStore wired → sha-less changes, exactly as before", async () => {
    await stageModified("a.md", "new\n", "OLD");
    const out = await f.detector.findChanges();
    expect(out[0].kind).toBe("modified");
    expect("sha" in out[0]).toBe(false);
  });
});

// The point of Крок 2, measured as the one thing it promises: a changed
// file is READ ONCE per commit (was three times — detector, the writer's
// hash pass, the writer's blob pass). Real detector + real BatchWriter +
// real SyncStore over a vault that counts reads.
describe("COMMIT-PASS-PERF Крок 2 — one read per changed file, end to end", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const run = async (canonicalize: boolean): Promise<Map<string, number>> => {
    const reads = new Map<string, number>();
    const real = f.vault as unknown as Record<string | symbol, unknown>;
    const counting = new Proxy(real, {
      get(target, prop) {
        if (prop !== "adapter") {
          const v = Reflect.get(target, prop);
          return typeof v === "function" ? v.bind(target) : v;
        }
        const adapter = Reflect.get(target, "adapter") as Record<string, unknown>;
        return new Proxy(adapter, {
          get(a, m) {
            const fn = Reflect.get(a, m);
            if (typeof fn !== "function") return fn;
            return (...args: unknown[]) => {
              if ((m === "readBinary" || m === "read") && typeof args[0] === "string") {
                reads.set(args[0], (reads.get(args[0]) ?? 0) + 1);
              }
              return (fn as (...x: unknown[]) => unknown).apply(a, args);
            };
          },
        });
      },
    }) as unknown as import("obsidian").Vault;

    const syncStore = new SyncStore({ vault: counting, selfPluginId: SELF_PLUGIN_ID });
    const det = new ChangeDetector({
      vault: counting,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      queue: { peekLatestPathSha: async () => null },
      syncStore,
      autoCanonicalize: () => canonicalize,
    });
    const writer = new BatchWriter({
      workerClient: new WorkerClient(),
      vault: counting,
      selfPluginId: SELF_PLUGIN_ID,
      syncStore,
      autoCanonicalize: () => canonicalize,
    });
    const changes = await det.findChanges();
    expect(changes.length).toBeGreaterThan(0);
    const id = await writer.writeBatch(changes);
    expect(id).not.toBeNull();
    syncStore.releaseOwner(PIN_OWNER_COMMIT);
    return reads;
  };

  it("first commit (no baselines), toggle OFF: every file read exactly once, and every blob landed", async () => {
    writeFile(f.root, "a.md", "alpha\n");
    writeFile(f.root, "b.md", "beta, no trailing newline");
    writeFile(f.root, "img.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    const reads = await run(false);
    expect(reads.get("a.md")).toBe(1);
    expect(reads.get("b.md")).toBe(1);
    expect(reads.get("img.png")).toBe(1);
    const storeDir = path.join(
      f.root, CONFIG_DIR, "plugins", SELF_PLUGIN_ID, ".runtime", "sync_store",
    );
    expect(fs.readdirSync(storeDir).sort()).toEqual(
      [await shaOf("alpha\n"), await shaOf("beta, no trailing newline")]
        .concat([
          await calculateGitBlobSHA(
            new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).buffer as ArrayBuffer,
          ),
        ])
        .sort(),
    );
  });

  it("toggle ON: a canonical file is read once; one needing its write-back keeps the old path and IS rewritten", async () => {
    writeFile(f.root, "a.md", "canonical\n");
    writeFile(f.root, "b.md", "needs newline");
    const reads = await run(true);
    expect(reads.get("a.md")).toBe(1);
    // b.md: the detector's read, then the writer's two (hash + blob).
    expect(reads.get("b.md")).toBe(3);
    expect(fs.readFileSync(path.join(f.root, "b.md"), "utf8")).toBe(
      "needs newline\n",
    );
  });
});

// COMMIT-PASS-PERF (2026-10-05): the scan's breakdown. Counts are pinned
// exactly; times only for being present and non-negative — they are
// what a device run reads, not what a unit test can assert.
describe("ScanTiming — where a commit scan's time goes", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("counts index files, candidates and their bytes, large (worker-sized) hashes, and stored blobs", async () => {
    writeFile(f.root, "small.md", "tiny\n"); // 5 bytes
    writeFile(f.root, "big.bin", Buffer.alloc(150 * 1024, 7)); // >= 100 KB
    const saved: string[] = [];
    const det = new ChangeDetector({
      vault: f.vault as unknown as import("obsidian").Vault,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      queue: { peekLatestPathSha: async () => null },
      syncStore: {
        retain: async (_o, sha) => {
          saved.push(sha);
          return true;
        },
      },
    });
    expect(det.lastScanTiming).toBeNull();
    await det.findChanges();
    const t = det.lastScanTiming!;
    expect(t.indexFiles).toBe(2);
    expect(t.candidates).toBe(2);
    expect(t.candidateBytes).toBe(5 + 150 * 1024);
    expect(t.hashedLarge).toBe(1);
    expect(t.stored).toBe(2);
    expect(t.storedBytes).toBe(5 + 150 * 1024);
    for (const k of ["totalMs", "beginScanMs", "enumerateMs", "pass1Ms", "readMs", "hashMs", "hashLargeMs", "storeMs", "pass2Ms"] as const) {
      expect(t[k], k).toBeGreaterThanOrEqual(0);
    }
    expect(t.totalMs).toBeGreaterThanOrEqual(t.pass1Ms);
  });

  it("a stat short-circuit costs no candidate; a single-path check leaves the last scan's numbers alone", async () => {
    writeFile(f.root, "a.md", "same\n");
    const st = fs.statSync(path.join(f.root, "a.md"));
    await f.store.set("a.md", { baselineSha: await shaOf("same\n"), mtime: st.mtimeMs, size: st.size });
    await f.detector.findChanges(); // size and date equal the baseline's: not read
    expect(f.detector.lastScanTiming!.candidates).toBe(0);
    const before = f.detector.lastScanTiming;
    await f.detector.findChangeForPath("a.md");
    expect(f.detector.lastScanTiming).toBe(before);
  });
});


// COMMIT-PASS-PERF 3a: the detector feeds the forecast statistics.
describe("stats — read and SHA-1 per candidate, one dot-space measurement per scan", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("records read + hash for each candidate with its size, and the dot enumeration once", async () => {
    writeFile(f.root, "a.md", "aaaa\n"); // 5
    writeFile(f.root, "b.bin", Buffer.alloc(300, 1)); // 300
    const rec: string[] = [];
    let dots = 0;
    const det = new ChangeDetector({
      vault: f.vault as unknown as import("obsidian").Vault,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      queue: { peekLatestPathSha: async () => null },
      stats: {
        record: (a, bytes) => rec.push(`${a}:${bytes}`),
        recordDot: () => {
          dots += 1;
        },
      },
    });
    await det.findChanges();
    expect(rec.sort()).toEqual(["hash:300", "hash:5", "read:300", "read:5"]);
    expect(dots).toBe(1);
  });
});

// COMMIT-PASS-PERF 3b (spec §3.1): stage 1 classifies WITHOUT reading,
// so the plan (M and its bytes) is known before the first read; stage 2
// reads, hashes and stores, reporting each check.
describe("3b — classify first, then check", () => {
  const AHEAD = 2_000_000_000_000;
  let f: ReturnType<typeof fixture>;
  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  // A vault whose readBinary calls are counted.
  const countingVault = () => {
    let reads = 0;
    const real = f.vault as unknown as Record<string | symbol, unknown>;
    const v = new Proxy(real, {
      get(t, prop) {
        if (prop !== "adapter") {
          const x = Reflect.get(t, prop);
          return typeof x === "function" ? x.bind(t) : x;
        }
        const a = Reflect.get(t, "adapter") as Record<string, unknown>;
        return new Proxy(a, {
          get(aa, m) {
            const fn = Reflect.get(aa, m) as (...x: unknown[]) => unknown;
            if (typeof fn !== "function") return fn;
            return (...args: unknown[]) => {
              if (m === "readBinary") reads += 1;
              return fn.apply(aa, args);
            };
          },
        });
      },
    }) as unknown as import("obsidian").Vault;
    return { v, reads: () => reads };
  };

  const detectorOn = (v: import("obsidian").Vault): ChangeDetector =>
    new ChangeDetector({
      vault: v,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      queue: { peekLatestPathSha: async () => null },
    });

  it("🔑 the plan arrives BEFORE any file is read, with checks, their bytes and the deletions", async () => {
    writeFile(f.root, "new.md", "new\n"); // 4 bytes, no baseline → check
    writeFile(f.root, "edited.md", "edited!\n"); // 8 bytes, stat moved → check
    setMtime(f.root, "edited.md", AHEAD);
    await f.store.set("edited.md", { baselineSha: "OLD", mtime: 1, size: 1 });
    await f.store.set("gone.md", { baselineSha: "G", mtime: 1, size: 1 }); // deleted
    const { v, reads } = countingVault();
    let readsAtPlan = -1;
    let plan: unknown = null;
    await detectorOn(v).findChanges({
      onPlan: (p) => {
        plan = p;
        readsAtPlan = reads();
      },
    });
    expect(readsAtPlan).toBe(0);
    expect(plan).toEqual({ checks: 2, checkBytes: 12, deletions: 1 });
    expect(reads()).toBe(2);
  });

  it("every check is reported — unchanged, stored or vanished alike — and the count reaches the total", async () => {
    writeFile(f.root, "same.md", "same\n");
    setMtime(f.root, "same.md", AHEAD);
    await f.store.set("same.md", {
      baselineSha: await calculateGitBlobSHA(new TextEncoder().encode("same\n").buffer as ArrayBuffer),
      mtime: 1,
      size: 5,
    }); // stat moved, content unchanged
    writeFile(f.root, "changed.md", "x\n");
    setMtime(f.root, "changed.md", AHEAD);
    await f.store.set("changed.md", { baselineSha: "OLD", mtime: 1, size: 1 });
    const seen: Array<[number, number]> = [];
    const out = await f.detector.findChanges({ onChecked: (d, t) => seen.push([d, t]) });
    expect(seen).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect(out.map((c) => c.path)).toEqual(["changed.md"]);
  });

  it("the changes list keeps its order: added/modified first, deletions last", async () => {
    writeFile(f.root, "a.md", "a\n");
    await f.store.set("zz-gone.md", { baselineSha: "G", mtime: 1, size: 1 });
    await f.store.set("aa-gone.md", { baselineSha: "G2", mtime: 1, size: 1 });
    const out = await detectorOn(f.vault as unknown as import("obsidian").Vault).findChanges();
    const kinds = out.map((c) => c.kind);
    expect(kinds[0]).toBe("added");
    expect(kinds.slice(1).every((k) => k === "deleted")).toBe(true);
    expect(out).toHaveLength(3);
  });

  it("no hooks → same result (the hooks are observation only)", async () => {
    writeFile(f.root, "a.md", "a\n");
    writeFile(f.root, "b.md", "b\n");
    const a = await detectorOn(f.vault as unknown as import("obsidian").Vault).findChanges();
    const b = await detectorOn(f.vault as unknown as import("obsidian").Vault).findChanges({
      onPlan: () => {},
      onChecked: () => {},
    });
    expect(b).toEqual(a);
  });
});

// OWNER'S UNCONDITIONAL RULES (2026-10-05). The managed .gitignore blocks
// are written for FOREIGN git clients; the plugin's own rules hold
// whether any .gitignore exists or not — a remote clean-up that deletes
// every .gitignore must not widen what this device sends:
//   1. "Sync .obsidian/" off → nothing under the config dir;
//   2. "Push plugins data.json" off → no plugin's data.json, ever;
//   3. from OUR plugin's folder only main.js, manifest.json, styles.css
//      and .gitignore — never data.json, never anything else.
// .gitignore rules may only NARROW what these allow. Asked here with NO
// .gitignore at all (the reader returns nothing), which is exactly the
// state a remote deletion leaves behind.
describe("unconditional rules — independent of every .gitignore", () => {
  const CD = ".obsidian";
  const ME = "git-easy-sync";
  const noOptIn = { dotFiles: new Set<string>(), walkTargets: new Set<string>() };
  const ask = (p: string, o: { syncConfigDir?: boolean; pushPluginsDataJson?: boolean } = {}) =>
    (isSyncable as (...a: unknown[]) => Promise<boolean>)(
      p,
      CD,
      ME,
      o.syncConfigDir ?? true,
      new GI(""),
      async () => null,
      noOptIn,
      o.pushPluginsDataJson ?? false,
    );

  it("rule 1 (control): .obsidian/ off → nothing under it, not even our own main.js", async () => {
    expect(await ask(`${CD}/app.json`, { syncConfigDir: false })).toBe(false);
    expect(await ask(`${CD}/plugins/${ME}/main.js`, { syncConfigDir: false })).toBe(false);
    expect(await ask(`${CD}/plugins/other/data.json`, { syncConfigDir: false, pushPluginsDataJson: true })).toBe(false);
  });

  it("🔑 rule 2: data.json off → ANOTHER plugin's data.json is not syncable, with no .gitignore anywhere", async () => {
    expect(await ask(`${CD}/plugins/github-easy-sync/data.json`, { pushPluginsDataJson: false })).toBe(false);
  });

  it("rule 2 (control): data.json ON → another plugin's data.json is syncable", async () => {
    expect(await ask(`${CD}/plugins/templater/data.json`, { pushPluginsDataJson: true })).toBe(true);
  });

  it("rule 2 is about a plugin's data.json only — other files of other plugins are untouched", async () => {
    expect(await ask(`${CD}/plugins/templater/main.js`, { pushPluginsDataJson: false })).toBe(true);
  });

  it("rule 3: our own data.json NEVER syncs — even with data.json ON", async () => {
    expect(await ask(`${CD}/plugins/${ME}/data.json`, { pushPluginsDataJson: true })).toBe(false);
  });

  it("rule 3 (control): our four files sync", async () => {
    for (const f of ["main.js", "manifest.json", "styles.css", ".gitignore"]) {
      expect(await ask(`${CD}/plugins/${ME}/${f}`), f).toBe(true);
    }
  });

  it("🔑 rule 3: ANY other file in our folder is not syncable, with no .gitignore anywhere", async () => {
    expect(await ask(`${CD}/plugins/${ME}/notes.txt`)).toBe(false);
  });

  it("rule 3: nothing in a SUBFOLDER of ours either (not only .runtime/)", async () => {
    expect(await ask(`${CD}/plugins/${ME}/backup/main.js`)).toBe(false);
  });
});


// Owner, 2026-10-11: a 204 MB video added on the phone was committed, then
// every Sync failed (Obsidian's base64 encoder threw "Invalid array length")
// and nothing else reached the server. GitHub does not take files of that
// size through the API at all (measured ceiling: 40 MiB), and this plugin has no LFS. Such a
// file is now left OUT of the commit — decided by its size alone, BEFORE it
// is read or hashed (a 204 MB re-read each pass cost 32 s on the phone).
// The sparse file below has the real size and occupies no disk.
describe("a file over GitHub's size limit", () => {
  function bigSparse(root: string, rel: string, size: number): void {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.closeSync(fs.openSync(abs, "w"));
    fs.truncateSync(abs, size);
  }
  function detectorWith(f: ReturnType<typeof fixture>, tooLarge: Array<[string, number]>): ChangeDetector {
    return new ChangeDetector({
      vault: f.vault as unknown as import("obsidian").Vault,
      hotMeta: f.hot,
      baselines: f.store,
      gi: f.gi,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      vaultRoot: f.root,
      syncConfigDir: () => true,
      onTooLarge: (p, size) => tooLarge.push([p, size]),
    });
  }

  it("is 40 MB — just under the measured GitHub API ceiling (40 MiB → 422)", () => {
    expect(MAX_SYNC_FILE_BYTES).toBe(40_000_000);
    expect(MAX_SYNC_FILE_BYTES).toBeLessThan(40 * 1024 * 1024);
  });

  it("full pass: never emitted, never read, reported once; a normal file beside it still commits", async () => {
    const f = fixture();
    bigSparse(f.root, "video.mp4", MAX_SYNC_FILE_BYTES + 1);
    writeFile(f.root, "note.md", "hello\n");
    const tooLarge: Array<[string, number]> = [];
    const changes = await detectorWith(f, tooLarge).findChanges();
    expect(changes.map((c) => c.path)).toEqual(["note.md"]);
    expect(tooLarge).toEqual([["video.mp4", MAX_SYNC_FILE_BYTES + 1]]);
  });

  it("exactly at the limit is still synced", async () => {
    const f = fixture();
    bigSparse(f.root, "edge.bin", MAX_SYNC_FILE_BYTES);
    const tooLarge: Array<[string, number]> = [];
    const changes = await detectorWith(f, tooLarge).findChanges();
    expect(changes.map((c) => c.path)).toEqual(["edge.bin"]);
    expect(tooLarge).toEqual([]);
  });

  // Owner, 2026-10-11: the nag must stop the moment the user acts. The
  // size check sits AFTER the .gitignore check, so each of these is simply
  // not a candidate any more — no report, no pop-up.
  it.each([
    { label: "moved into a dot-folder", rel: ".media/video.mp4", gitignore: null },
    { label: "moved into an ignored folder", rel: "big/video.mp4", gitignore: "big/\n" },
    { label: "its extension added to .gitignore", rel: "video.mp4", gitignore: "*.mp4\n" },
    { label: "its name added to .gitignore", rel: "video.mp4", gitignore: "video.mp4\n" },
  ])("the user acted — $label — so it is no longer reported", async ({ rel, gitignore }) => {
    const f = fixture();
    if (gitignore !== null) writeFile(f.root, ".gitignore", gitignore);
    bigSparse(f.root, rel, MAX_SYNC_FILE_BYTES + 1);
    const tooLarge: Array<[string, number]> = [];
    const changes = await detectorWith(f, tooLarge).findChanges();
    expect(tooLarge).toEqual([]);
    expect(changes.map((c) => c.path)).not.toContain(rel);
  });

  it("one-file path (Commit active file): null, reported", async () => {
    const f = fixture();
    bigSparse(f.root, "video.mp4", MAX_SYNC_FILE_BYTES + 1);
    const tooLarge: Array<[string, number]> = [];
    expect(await detectorWith(f, tooLarge).findChangeForPath("video.mp4")).toBeNull();
    expect(tooLarge).toEqual([["video.mp4", MAX_SYNC_FILE_BYTES + 1]]);
  });
});

// GITKEEP I8/I9 (docs/tasks/GITKEEP.md): two owners of `.gitkeep`, decided
// by the FOLDER. In an ordinary folder (no dot segment) it belongs to the
// folder journal, never to this detector — neither as an addition nor as
// a deletion. In a dot-folder (and at the root) it is an ordinary file
// the detector monitors like any other.
describe("GITKEEP — who owns a .gitkeep (I8, I9)", () => {
  // The root file reduced to what matters here: `.*` hides every
  // dot-name, `!.gitkeep` (in the shipped FINAL block) lets .gitkeep
  // through again at any depth.
  const ROOT = ".*\n.*/\n!/.gitignore\n!.gitkeep\n";
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
    await f.hot.load();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const EMPTY_SHA = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
  const record = (p: string) =>
    f.store.set(p, { baselineSha: EMPTY_SHA, mtime: 1, size: 0 });

  it("🔑 a recorded ordinary-folder .gitkeep is NOT deleted, and its record survives", async () => {
    // After the first push every folder has such a record. Pass 2 walks
    // all records; without the rule the second commit would send 2000
    // deletions and the folders would vanish on every device.
    writeFile(f.root, ".gitignore", ROOT);
    writeFile(f.root, "notes/a.md", "a");
    writeFile(f.root, "notes/.gitkeep", "");
    await record("notes/.gitkeep");
    const out = await f.detector.findChanges();
    expect(out.find((c) => c.path === "notes/.gitkeep")).toBeUndefined();
    expect(await f.store.get("notes/.gitkeep")).toBeTruthy();
  });

  it("🔑 ...even when the file is gone from disk — the journal decides that, not Pass 2", async () => {
    writeFile(f.root, ".gitignore", ROOT);
    writeFile(f.root, "notes/a.md", "a");
    await record("notes/.gitkeep");
    await record("deep/er/.gitkeep");
    const out = await f.detector.findChanges();
    expect(out.some((c) => c.kind === "deleted")).toBe(false);
    expect(await f.store.get("notes/.gitkeep")).toBeTruthy();
    expect(await f.store.get("deep/er/.gitkeep")).toBeTruthy();
  });

  it("an unrecorded ordinary-folder .gitkeep is not emitted as added", async () => {
    writeFile(f.root, ".gitignore", ROOT);
    writeFile(f.root, "notes/.gitkeep", "");
    writeFile(f.root, "notes/sub/.gitkeep", "");
    const out = await f.detector.findChanges();
    expect(out.map((c) => c.path)).toEqual([".gitignore"]);
  });

  it("in a synced dot-folder .gitkeep is an ordinary file: added, then deleted", async () => {
    // `!/.obsidian/` as the shipped `final` block has it.
    writeFile(f.root, ".gitignore", ROOT + "!/.mydir/\n!/.obsidian/\n");
    writeFile(f.root, ".mydir/.gitkeep", "");
    writeFile(f.root, ".mydir/notes/.gitkeep", "");
    writeFile(f.root, `${CONFIG_DIR}/snippets/.gitkeep`, "");
    let out = await f.detector.findChanges();
    expect(out.filter((c) => c.kind === "added").map((c) => c.path).sort()).toEqual([
      ".gitignore",
      ".mydir/.gitkeep",
      ".mydir/notes/.gitkeep",
      `${CONFIG_DIR}/snippets/.gitkeep`,
    ]);

    await record(".mydir/notes/.gitkeep");
    fs.rmSync(path.join(f.root, ".mydir/notes/.gitkeep"));
    out = await f.detector.findChanges();
    expect(out).toContainEqual(
      expect.objectContaining({ kind: "deleted", path: ".mydir/notes/.gitkeep" }),
    );
  });

  it("🔑 GITKEEP I4: a dot-folder .gitkeep is hashed in its EMPTY form — text in it only asks for the truncation", async () => {
    // Same verdict as any canonical write-back: the file is emitted so
    // the commit truncates it on disk (with its WARN), and what it would
    // send IS the record — the push then has nothing to do.
    writeFile(f.root, ".gitignore", ROOT + "!/.mydir/\n");
    writeFile(f.root, ".mydir/.gitkeep", "someone wrote here");
    await record(".mydir/.gitkeep"); // record: empty
    const out = await f.detector.findChanges();
    const c = out.find((x) => x.path === ".mydir/.gitkeep");
    expect(c).toMatchObject({ kind: "modified" });
    expect((c as { sha?: string }).sha ?? EMPTY_SHA).toBe(EMPTY_SHA);
  });

  it("GITKEEP I4: a dot-folder .gitkeep whose RECORD is the server's non-empty sha → modified (heals the server)", async () => {
    writeFile(f.root, ".gitignore", ROOT + "!/.mydir/\n");
    writeFile(f.root, ".mydir/.gitkeep", "");
    await f.store.set(".mydir/.gitkeep", { baselineSha: await shaOf("junk"), mtime: 1, size: 4 });
    const out = await f.detector.findChanges();
    expect(out).toContainEqual(expect.objectContaining({ kind: "modified", path: ".mydir/.gitkeep" }));
  });

  it("a hand-placed root /.gitkeep is monitored by the detector", async () => {
    writeFile(f.root, ".gitignore", ROOT);
    writeFile(f.root, ".gitkeep", "");
    const out = await f.detector.findChanges();
    expect(out.map((c) => c.path).sort()).toEqual([".gitignore", ".gitkeep"]);
  });
});

describe("GITKEEP — sync membership of a .gitkeep (I8, I34, I35)", () => {
  const CD = ".obsidian";
  const none = { dotFiles: new Set<string>(), walkTargets: new Set<string>() };
  let giRoot = "";
  const giWith = (rules: string) => {
    giRoot = path.join(os.tmpdir(), `gk-gi-${crypto.randomBytes(4).toString("hex")}`);
    fs.mkdirSync(giRoot, { recursive: true });
    fs.writeFileSync(path.join(giRoot, ".gitignore"), rules);
    return new GI(giRoot);
  };
  // Reads the fixture's .gitignore files from disk, as the plugin does.
  const reader = async (p: string) => {
    const abs = path.isAbsolute(p) ? p : path.join(giRoot, p);
    try {
      return { content: fs.readFileSync(abs, "utf8"), mtime: fs.statSync(abs).mtimeMs };
    } catch {
      return null;
    }
  };
  const ask = (p: string, gi: GI, optIn = none) =>
    isSyncable(p, CD, "git-easy-sync", true, gi, reader, optIn);
  const ROOT = ".*\n.*/\n!/.gitignore\n!.gitkeep\n";

  it("🔑 an ordinary-folder .gitkeep passes D7 by its PATH, then .gitignore decides", async () => {
    expect(await ask("notes/.gitkeep", giWith(ROOT))).toBe(true);
    expect(await ask("a/b/c/.gitkeep", giWith(ROOT))).toBe(true);
  });

  it(".gitignore keeps the last word: `/folder/` hides it, `/folder/*` does not", async () => {
    // `!.gitkeep` closes the file, as the shipped FINAL block has it.
    const withUser = (user: string) => giWith(".*\n.*/\n!/.gitignore\n" + user + "!.gitkeep\n");
    expect(await ask("notes/.gitkeep", giWith(".*\n.*/\n"))).toBe(false);
    expect(await ask("private/.gitkeep", withUser("/private/\n"))).toBe(false);
    expect(await ask("visible/.gitkeep", withUser("/visible/*\n"))).toBe(true);
  });

  it("the path rule does NOT open dot-folders — there only the opt-in set does", async () => {
    expect(await ask("notes/.hidden/.gitkeep", giWith(ROOT))).toBe(false);
    expect(await ask(".mydir/.gitkeep", giWith(ROOT))).toBe(false);
    // Opted in the way a user does it: an anchored rule, which also
    // makes `.mydir` a walk target.
    expect(
      await ask(".mydir/.gitkeep", giWith(ROOT + "!/.mydir/\n"), {
        dotFiles: new Set(),
        walkTargets: new Set([".mydir"]),
      }),
    ).toBe(true);
  });

  it("🔑 asked OUTSIDE a scan it answers by path + .gitignore, it does not throw", async () => {
    // The .gitkeep phase of a commit runs even when findChanges found
    // nothing — the scan scope is closed by then (GITKEEP I23).
    expect(await ask("notes/.gitkeep", giWith(ROOT), null as never)).toBe(true);
    expect(await ask("private/.gitkeep", giWith(ROOT + "private/\n"), null as never)).toBe(false);
    // ...while any other dot-path still fails loud (TD7.5).
    await expect(ask(".mydir/.gitkeep", giWith(ROOT), null as never)).rejects.toThrow(/beginScan/);
  });

  it("findChangeForPath never emits an ordinary-folder .gitkeep", async () => {
    const root = path.join(os.tmpdir(), `gk-fcp-${crypto.randomBytes(4).toString("hex")}`);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, ".gitignore"), ROOT);
    fs.mkdirSync(path.join(root, "notes"));
    fs.writeFileSync(path.join(root, "notes/.gitkeep"), "");
    const vault = new Vault(root);
    const hot = new HotMetadataStore({ vault: vault as never, selfPluginId: "git-easy-sync" });
    await hot.load();
    const detector = new ChangeDetector({
      vault: vault as never,
      hotMeta: hot,
      baselines: new FileBaselinesStore({ vault: vault as never, selfPluginId: "git-easy-sync" }),
      gi: new GI(root),
      configDir: CD,
      selfPluginId: "git-easy-sync",
      vaultRoot: root,
      syncConfigDir: () => true,
    });
    expect(await detector.findChangeForPath("notes/.gitkeep")).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("only the exact basename — `x.gitkeep`, `.gitkeep.bak` are not it", async () => {
    expect(await ask("notes/.gitkeep.bak", giWith(ROOT))).toBe(false);
    expect(isOrdinaryFolderGitkeep("notes/x.gitkeep")).toBe(false);
    expect(isOrdinaryFolderGitkeep("notes/.gitkeep")).toBe(true);
    expect(isOrdinaryFolderGitkeep(".gitkeep")).toBe(false); // root: the detector's
    expect(isOrdinaryFolderGitkeep(".mydir/.gitkeep")).toBe(false);
    expect(isOrdinaryFolderGitkeep("notes/.hidden/.gitkeep")).toBe(false);
  });
});

// Owner, 2026-12-02 (chapter 2, item 7a/7b): two files a person expects
// to sync, kept out by a .gitignore rule — said in the log, once per file
// per session, never as a notice.
//   a) the root .gitignore made local by a `/.gitignore` line in it;
//   b) a plugin's data.json while BOTH toggles are on — its own folder's
//      .gitignore (or any other rule) hides it.
// Only where a .gitignore rule IS the cause: a toggle that is off, our own
// data.json and a held plugin are refused for other reasons, and the line
// would name the wrong one.
describe("files kept out by a .gitignore rule are named in the log, once", () => {
  const ROOT_LINE = "root .gitignore not synced — a rule in it keeps it on this device";
  const DATA_LINE =
    "plugin data.json not synced although Sync plugins data.json is on — a .gitignore rule keeps it out";
  const ON = { syncConfigDir: true, pushPluginsDataJson: true };
  let f: ReturnType<typeof fixture>;
  let warns: Array<[string, unknown]>;
  const logger = { warn: (m: string, d?: unknown) => void warns.push([m, d]) };
  const setup = (settings?: Settings): void => {
    warns = [];
    f = fixture(settings, { logger, pluginGitignores: true });
  };
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });
  const ours = (): Array<[string, unknown]> => warns.filter(([m]) => m === ROOT_LINE || m === DATA_LINE);

  it("a) the root .gitignore with `/.gitignore` in it: one line, and not again on the next Commit", async () => {
    setup();
    writeFile(f.root, ".gitignore", "/.gitignore\n");
    await f.detector.findChanges();
    expect(ours()).toEqual([[ROOT_LINE, { path: ".gitignore" }]]);
    await f.detector.findChanges();
    expect(ours()).toHaveLength(1);
  });

  it("a) the same when the file had a record — it leaves the set silently, the log still says why", async () => {
    setup();
    writeFile(f.root, ".gitignore", "/.gitignore\n");
    await f.store.set(".gitignore", { baselineSha: await shaOf("old"), mtime: 1, size: 1 });
    const out = await f.detector.findChanges();
    expect(out.some((c) => c.kind === "deleted")).toBe(false);
    expect(ours()).toEqual([[ROOT_LINE, { path: ".gitignore" }]]);
  });

  it("a) a root .gitignore that syncs: nothing", async () => {
    setup();
    writeFile(f.root, ".gitignore", "*.tmp\n");
    await f.detector.findChanges();
    expect(ours()).toEqual([]);
  });

  it("b) both toggles on, a plugin's own .gitignore hides its data.json: one line for it, none for the plugin beside it", async () => {
    setup(ON);
    writeFile(f.root, `${CONFIG_DIR}/plugins/hider/.gitignore`, "data.json\n");
    writeFile(f.root, `${CONFIG_DIR}/plugins/hider/data.json`, "{}");
    writeFile(f.root, `${CONFIG_DIR}/plugins/plain/data.json`, "{}");
    const out = await f.detector.findChanges();
    expect(out.map((c) => c.path)).toContain(`${CONFIG_DIR}/plugins/plain/data.json`);
    expect(ours()).toEqual([[DATA_LINE, { path: `${CONFIG_DIR}/plugins/hider/data.json` }]]);
    await f.detector.findChanges();
    expect(ours()).toHaveLength(1);
  });

  it("b) nothing when the cause is not a .gitignore rule: a toggle off, our own data.json, a held plugin", async () => {
    for (const settings of [
      { syncConfigDir: true, pushPluginsDataJson: false },
      { syncConfigDir: false, pushPluginsDataJson: false },
    ]) {
      setup(settings);
      writeFile(f.root, `${CONFIG_DIR}/plugins/hider/.gitignore`, "data.json\n");
      writeFile(f.root, `${CONFIG_DIR}/plugins/hider/data.json`, "{}");
      await f.detector.findChanges();
      expect(ours(), JSON.stringify(settings)).toEqual([]);
      fs.rmSync(f.root, { recursive: true, force: true });
    }

    setup(ON);
    writeFile(f.root, `${CONFIG_DIR}/plugins/${SELF_PLUGIN_ID}/data.json`, '{"token":"x"}');
    await f.hot.update({
      heldPluginUpdates: {
        held: { minAppVersion: "9.9.9", heldVersion: "1.0.0", baselines: [] },
      },
    });
    writeFile(f.root, `${CONFIG_DIR}/plugins/held/data.json`, "{}");
    await f.detector.findChanges();
    expect(ours()).toEqual([]);
  });
});


// Behaviour first measured with throw-away probes while writing chapter 2
// of the reference, kept here so it cannot drift (ch.2 §2.15.3). The
// .gitignore files are the ones the plugin itself writes — enforce() runs
// first — with a person's own lines added between the managed blocks, as
// a person would add them.
describe("a rule a person adds: what it opens, the Commit finds", () => {
  let f: ReturnType<typeof fixture>;
  let warns: Array<[string, unknown]>;
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  // Our .gitignore files, then the person's lines right under the top
  // managed block of the root file and of the settings folder's file.
  const setup = async (lines: { root?: string; configDir?: string }, phone = false): Promise<void> => {
    warns = [];
    f = fixture(
      { syncConfigDir: true, pushPluginsDataJson: false },
      { logger: { warn: (m, d) => void warns.push([m, d]) }, pluginGitignores: true, phone },
    );
    fs.mkdirSync(path.join(f.root, CONFIG_DIR, "plugins", SELF_PLUGIN_ID), { recursive: true });
    const vault = f.vault as unknown as import("obsidian").Vault;
    const inv = new GitignoreInvariants({
      vault,
      configDir: CONFIG_DIR,
      selfPluginId: SELF_PLUGIN_ID,
      seeds: new GitignoreSeedStore({ vault, selfPluginId: SELF_PLUGIN_ID }),
      pushPluginsDataJson: () => false,
      syncConfigDir: () => true,
      gi: { invalidate: () => {} },
      onAnomaly: () => {},
      pluginVersion: "0.0.0-test",
    });
    await inv.enforce();
    const addUnderTopBlock = (rel: string, extra: string | undefined): void => {
      if (extra === undefined) return;
      const abs = path.join(f.root, rel);
      const text = fs.readFileSync(abs, "utf8");
      expect(text).toContain(INVARIANTS_END);
      fs.writeFileSync(abs, text.replace(INVARIANTS_END, `${INVARIANTS_END}\n${extra}`));
    };
    addUnderTopBlock(".gitignore", lines.root);
    addUnderTopBlock(`${CONFIG_DIR}/.gitignore`, lines.configDir);
  };
  const committed = async (): Promise<string[]> =>
    (await f.detector.findChanges()).map((c) => c.path);
  const syncable = async (p: string): Promise<boolean> => {
    const scope = await f.detector.beginScan();
    try {
      return await f.detector.checkSyncable(p, scope);
    } finally {
      f.detector.endScan(scope);
    }
  };

  it("root `!/.obsidian/.foo/`: a dot-folder inside the settings folder syncs, and nothing is warned", async () => {
    for (const rule of ["!/.obsidian/.foo/", "!/.obsidian/.foo/\n!/.obsidian/.foo/*"]) {
      await setup({ root: rule });
      writeFile(f.root, `${CONFIG_DIR}/.foo/x`, "hello");
      expect(await syncable(`${CONFIG_DIR}/.foo/x`), rule).toBe(true);
      expect(await committed(), rule).toContain(`${CONFIG_DIR}/.foo/x`);
      expect(warns, rule).toEqual([]);
      fs.rmSync(f.root, { recursive: true, force: true });
    }
    f = fixture(); // afterEach removes this one
  });

  // A dot-folder inside a walked folder is entered exactly when git would
  // enter it — the matcher's answer, the same one that decides whether
  // its files are synchronized. So a file the question lets in is a file
  // the Commit lists: never "synchronized but not found", which a Commit
  // reads as a deletion.
  describe("a dot-folder the rules bring back is walked, as git would enter it", () => {
    const FILE = `${CONFIG_DIR}/.foo/x`;
    const withBaseline = async (rel: string, content: string): Promise<void> => {
      writeFile(f.root, rel, content);
      const st = fs.statSync(path.join(f.root, rel));
      await f.store.set(rel, { baselineSha: await shaOf(content), mtime: st.mtimeMs, size: st.size });
    };

    for (const rules of ["!.foo/", "!/.foo/", "!.foo/\n!.foo/*", "!.foo/\n!.foo/x"]) {
      it(`🔑 settings folder \`${rules.replace("\n", " + ")}\`: the file is synchronized AND listed`, async () => {
        await setup({ configDir: rules });
        writeFile(f.root, FILE, "hello");
        expect(await syncable(FILE)).toBe(true);
        expect(await committed()).toContain(FILE);
      });
    }

    for (const rules of ["!.foo/", "!.foo/\n!.foo/*"]) {
      it(`🔑 \`${rules.replace("\n", " + ")}\`: an unchanged file with a baseline there is not read as deleted`, async () => {
        await setup({ configDir: rules });
        await withBaseline(FILE, "hello");
        const out = await f.detector.findChanges();
        expect(out.filter((c) => c.path === FILE)).toEqual([]);
        expect(await f.store.get(FILE)).toBeDefined();
      });
    }

    it("🔑 root `!/.myconfig/` with an unanchored `!.sub/`: a file in `.myconfig/.sub/` is listed", async () => {
      await setup({ root: "!/.myconfig/\n!.sub/" });
      writeFile(f.root, ".myconfig/.sub/x", "x");
      writeFile(f.root, ".myconfig/note.md", "n");
      expect(await syncable(".myconfig/.sub/x")).toBe(true);
      const out = await committed();
      expect(out).toContain(".myconfig/.sub/x");
      expect(out).toContain(".myconfig/note.md");
    });

    it("🔑 on a phone, started cold: the walk reads the levels itself", async () => {
      // The matcher's own reader finds nothing there. Without the walk
      // reading the levels through the vault, a level it reaches first is
      // taken as "no rules": the walk then enters every dot-folder (the
      // root's `.*/` unknown), or — with the root read and the settings
      // folder's file not yet — none, and a file's baseline there reads
      // as a deletion.
      await setup({ configDir: "!.foo/" }, true);
      await withBaseline(FILE, "hello");
      writeFile(f.root, `${CONFIG_DIR}/.foo/y`, "new");
      writeFile(f.root, `${CONFIG_DIR}/.bar/z`, "out");
      const seen = listedFolders();
      const out = await f.detector.findChanges();
      expect(out.filter((c) => c.path === FILE)).toEqual([]);
      expect(out.map((c) => c.path)).toContain(`${CONFIG_DIR}/.foo/y`);
      expect(seen).toContain(`${CONFIG_DIR}/.foo`);
      expect(seen).not.toContain(`${CONFIG_DIR}/.bar`);
    });

    it("a dot-folder nobody brought back is not entered — and not listed", async () => {
      await setup({ configDir: "!.foo/" });
      writeFile(f.root, `${CONFIG_DIR}/.bar/y`, "y");
      expect(await syncable(`${CONFIG_DIR}/.bar/y`)).toBe(false);
      expect(await committed()).not.toContain(`${CONFIG_DIR}/.bar/y`);
    });

    it("a folder that is a walk target of its own is listed once, not twice", async () => {
      await setup({ root: "!/.obsidian/.foo/", configDir: "!.foo/" });
      writeFile(f.root, FILE, "hello");
      expect((await committed()).filter((p) => p === FILE)).toEqual([FILE]);
    });

    it("the rule taken away again: the next Commit drops the baseline silently — no deletion", async () => {
      await setup({ configDir: "!.foo/" });
      await withBaseline(FILE, "hello");
      const cd = path.join(f.root, `${CONFIG_DIR}/.gitignore`);
      fs.writeFileSync(cd, fs.readFileSync(cd, "utf8").replace("!.foo/\n", ""));
      f.gi.invalidate(CONFIG_DIR);
      const out = await f.detector.findChanges();
      expect(out.filter((c) => c.path === FILE)).toEqual([]);
      expect(await f.store.get(FILE)).toBeUndefined();
    });

    it("a plugin's own `!themes/` brings its subfolder back: the files in it are synchronized and listed", async () => {
      // The settings folder keeps a plugin's folders out (`plugins/*/*`);
      // the plugin's own .gitignore, one level lower, lets `themes/` back
      // in, and git then judges the files in it by their own names.
      await setup({});
      writeFile(f.root, `${CONFIG_DIR}/plugins/foo/main.js`, "m");
      writeFile(f.root, `${CONFIG_DIR}/plugins/foo/.gitignore`, "!themes/\n");
      writeFile(f.root, `${CONFIG_DIR}/plugins/foo/themes/a.css`, "c");
      writeFile(f.root, `${CONFIG_DIR}/plugins/bar/themes/a.css`, "c");
      expect(await syncable(`${CONFIG_DIR}/plugins/foo/themes/a.css`)).toBe(true);
      expect(await syncable(`${CONFIG_DIR}/plugins/bar/themes/a.css`)).toBe(false);
      const out = await committed();
      expect(out).toContain(`${CONFIG_DIR}/plugins/foo/themes/a.css`);
      expect(out).not.toContain(`${CONFIG_DIR}/plugins/bar/themes/a.css`);
    });

    // The folders the walk lists, seen at the disk: on the computer the
    // walk lists a folder itself (link-check.ts), with Node's readdir.
    const listedFolders = (): string[] => {
      const real = fs.promises.readdir;
      const seen: string[] = [];
      vi.spyOn(fs.promises, "readdir").mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
        seen.push(path.relative(f.root, String(p)).split(path.sep).join("/"));
        return (real as (p: fs.PathLike, o?: unknown) => Promise<unknown>).call(fs.promises, p, opts);
      }) as never);
      return seen;
    };

    it("our own `.runtime/` is never entered, even when no .gitignore keeps it out", async () => {
      // Our folder's .gitignore keeps it out today; a person who empties
      // that file (until the next Commit rewrites it) must not send the
      // walk through thousands of stored blobs.
      await setup({ configDir: `!plugins/${SELF_PLUGIN_ID}/.runtime/` });
      const runtime = `${CONFIG_DIR}/plugins/${SELF_PLUGIN_ID}/.runtime`;
      writeFile(f.root, `${runtime}/state.json`, "{}");
      writeFile(f.root, `${CONFIG_DIR}/plugins/${SELF_PLUGIN_ID}/.gitignore`, "");
      f.gi.invalidate(`${CONFIG_DIR}/plugins/${SELF_PLUGIN_ID}`);
      const seen = listedFolders();
      await f.detector.mayEnterDotFolder(runtime).then((v) => expect(v).toBe(false));
      // (the Commit would rewrite our .gitignore first; the walk alone:)
      const { walkDotDir } = await import("../../src/sync2/dot-space");
      await walkDotDir(f.vault as never, CONFIG_DIR, f.detector.folderQuestion());
      expect(seen).not.toContain(runtime);
    });

    it("a `.git` folder is never entered, whatever the rules say", async () => {
      await setup({ root: "!/.myconfig/\n!.git/" });
      writeFile(f.root, ".myconfig/note.md", "n");
      writeFile(f.root, ".myconfig/.git/HEAD", "ref: x");
      const seen = listedFolders();
      const out = await committed();
      expect(out).toContain(".myconfig/note.md");
      expect(out).not.toContain(".myconfig/.git/HEAD");
      expect(seen).not.toContain(".myconfig/.git");
    });
  });

  // How it behaves today, pinned and put to the owner as a question: the
  // one-time collection moves a person's rules out of
  // `<configDir>/plugins/.gitignore` into a `.bak` and lets our template
  // take its place. Until a proposal carrying them is accepted, the rules
  // apply nowhere — and a run that ends without a proposal (refused, a
  // walk that could not finish, a throw) stops nothing: the file they kept
  // home is synchronized.
  it("today: a plugins/.gitignore rule set aside into .bak keeps nothing home until its proposal is accepted", async () => {
    await setup({});
    const plugins = `${CONFIG_DIR}/plugins/.gitignore`;
    const bundle = `${CONFIG_DIR}/plugins/foo/main.js`; // synchronized by default
    const template = fs.readFileSync(path.join(f.root, plugins), "utf8");
    fs.writeFileSync(path.join(f.root, plugins), `${template}foo/\n`); // the person keeps plugin foo home
    writeFile(f.root, bundle, "x");
    f.gi.invalidate(`${CONFIG_DIR}/plugins`);
    expect(await syncable(bundle)).toBe(false);

    fs.renameSync(path.join(f.root, plugins), path.join(f.root, `${plugins}.bak`));
    fs.writeFileSync(path.join(f.root, plugins), template); // enforce() puts the template back
    f.gi.invalidate(`${CONFIG_DIR}/plugins`);
    expect(await syncable(bundle)).toBe(true);
    expect(await committed()).toContain(bundle);
  });

  it("root `!/.myconfig/` alone: a dot-file inside stays out — it needs a rule of its own", async () => {
    await setup({ root: "!/.myconfig/" });
    writeFile(f.root, ".myconfig/note.md", "n");
    writeFile(f.root, ".myconfig/.hidden", "h");
    expect(await syncable(".myconfig/.hidden")).toBe(false);
    const out = await committed();
    expect(out).toContain(".myconfig/note.md");
    expect(out).not.toContain(".myconfig/.hidden");
  });

  it("settings folder `!/.foo` and `!snippets/.bar`: dot-FILES there sync, from that folder's own .gitignore", async () => {
    await setup({ configDir: "!/.foo\n!snippets/.bar" });
    writeFile(f.root, `${CONFIG_DIR}/.foo`, "f");
    writeFile(f.root, `${CONFIG_DIR}/snippets/.bar`, "b");
    writeFile(f.root, `${CONFIG_DIR}/snippets/.other`, "o");
    expect(await syncable(`${CONFIG_DIR}/.foo`)).toBe(true);
    expect(await syncable(`${CONFIG_DIR}/snippets/.bar`)).toBe(true);
    const out = await committed();
    expect(out).toContain(`${CONFIG_DIR}/.foo`);
    expect(out).toContain(`${CONFIG_DIR}/snippets/.bar`);
    expect(out).not.toContain(`${CONFIG_DIR}/snippets/.other`);
  });
});
