import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Vault, setMockPlatform } from "../../mock-obsidian";
import {
  createLinkCheck,
  desktopLister,
  listFolder,
  logSkippedLinksWith,
  type FolderListing,
  type ListFolder,
} from "../../src/sync2/link-check";

// The plugin never goes through a link (src/sync2/link-check.ts). Built
// with real links on disk: the computer's listing is Node's own readdir.

let root: string;
let outside: string;
let vault: import("obsidian").Vault;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "link-check-")));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "link-check-out-")));
  vault = new Vault(root) as unknown as import("obsidian").Vault;
});
afterEach(() => {
  setMockPlatform("desktop");
  logSkippedLinksWith(null);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const put = (rel: string, content = "x"): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};
const link = (target: string, at: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, at)), { recursive: true });
  fs.symlinkSync(target, path.join(root, at));
};
const sorted = (l: FolderListing): FolderListing => ({
  files: [...l.files].sort(),
  folders: [...l.folders].sort(),
  links: [...l.links].sort(),
});

describe("the computer's listing reports a link as a link", () => {
  it("🔑 files, folders and links — to a file, to a folder, alive or dead — each in its own list", async () => {
    put("Notes/a.md");
    put("Notes/sub/b.md");
    fs.writeFileSync(path.join(outside, "x.md"), "x");
    link(outside, "Notes/ext");
    link(path.join(outside, "x.md"), "Notes/x.md");
    link(path.join(root, "Notes/sub"), "Notes/again");
    link(path.join(root, "nowhere"), "Notes/dead");
    expect(sorted(await listFolder(vault, "Notes"))).toEqual({
      files: ["Notes/a.md"],
      folders: ["Notes/sub"],
      links: ["Notes/again", "Notes/dead", "Notes/ext", "Notes/x.md"],
    });
  });

  it("🔑 a dead link does not fail the listing of its folder (Obsidian's own listing fails whole)", async () => {
    put("a.md");
    link(path.join(root, "nowhere"), "dead.md");
    await expect(vault.adapter.list("")).rejects.toThrow();
    expect(sorted(await listFolder(vault, ""))).toEqual({
      files: ["a.md"],
      folders: [".obsidian"],
      links: ["dead.md"],
    });
  });

  it("the root is listed as \"\" and as \"/\", with paths as Obsidian gives them", async () => {
    put("a.md");
    expect((await listFolder(vault, "/")).files).toEqual(["a.md"]);
    expect((await listFolder(vault, "")).files).toEqual(["a.md"]);
  });

  it("a folder that is gone throws, as Obsidian's listing does", async () => {
    await expect(listFolder(vault, "missing")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("on a phone the listing is Obsidian's own, and it keeps no links", async () => {
    setMockPlatform("mobile");
    put("Notes/a.md");
    link(outside, "Notes/ext");
    link(path.join(root, "nowhere"), "Notes/dead");
    expect(desktopLister(vault)).toBeNull();
    expect(sorted(await listFolder(vault, "Notes"))).toEqual({ files: ["Notes/a.md"], folders: [], links: [] });
  });

  it("a vault with no folder on disk to list (no base path) gets Obsidian's listing", async () => {
    const bare = { adapter: { list: async () => ({ files: ["a.md"], folders: [] }) } } as unknown as import("obsidian").Vault;
    expect(desktopLister(bare)).toBeNull();
    expect(await listFolder(bare, "")).toEqual({ files: ["a.md"], folders: [], links: [] });
  });
});

describe("each skipped link is logged once per run of the plugin", () => {
  it("🔑 listed twice, logged once; a new run logs it again", async () => {
    const lines: string[] = [];
    logSkippedLinksWith((l) => lines.push(l));
    link(path.join(root, "nowhere"), "Notes/dead");
    await listFolder(vault, "Notes");
    await listFolder(vault, "Notes");
    expect(lines).toEqual(["Notes/dead"]);
    logSkippedLinksWith((l) => lines.push(l));
    await listFolder(vault, "Notes");
    expect(lines).toEqual(["Notes/dead", "Notes/dead"]);
  });

  it("with no writer set, nothing is logged and the listing still works", async () => {
    link(path.join(root, "nowhere"), "dead");
    expect((await listFolder(vault, "")).links).toEqual(["dead"]);
  });
});

describe("createLinkCheck — is a path a link, or behind one?", () => {
  const counting = (): ListFolder & { asked: string[] } => {
    const list = desktopLister(vault) as ListFolder;
    const asked: string[] = [];
    return Object.assign(async (folder: string) => {
      asked.push(folder);
      return list(folder);
    }, { asked });
  };

  it("🔑 a link to a folder outside the vault, a second name for a vault folder, a loop: the link and all behind it", async () => {
    put("Notes/a.md");
    link(outside, "ext");
    link(path.join(root, "Notes"), "again");
    link(root, "Notes/loop");
    const c = createLinkCheck(counting());
    for (const p of ["ext", "ext/x.md", "again", "again/a.md", "Notes/loop", "Notes/loop/Notes/a.md"]) {
      expect(await c.behind(p)).toBe(true);
    }
    expect(await c.behind("Notes/a.md")).toBe(false);
    expect(await c.behind("Notes")).toBe(false);
  });

  it("🔑 a file that is a link — alive or dead — is behind a link itself", async () => {
    fs.writeFileSync(path.join(outside, "x.md"), "x");
    link(path.join(outside, "x.md"), ".editorconfig");
    link(path.join(root, "nowhere"), "Notes/dead.md");
    const c = createLinkCheck(counting());
    expect(await c.behind(".editorconfig")).toBe(true);
    expect(await c.behind("Notes/dead.md")).toBe(true);
  });

  it("a path whose folder is gone is behind nothing: there is nothing there to go through", async () => {
    const c = createLinkCheck(counting());
    expect(await c.behind("gone/deeper/a.md")).toBe(false);
  });

  // The re-ask writes down the link that held a path (docs/tasks/LINKS.md,
  // section 7, step 1): the topmost link on the way, spelled as the path
  // asked about spells it.
  it("🔑 holder: the topmost link on the way — the link itself for a file that is a link; null behind nothing", async () => {
    put("Notes/a.md");
    fs.writeFileSync(path.join(outside, "x.md"), "x");
    fs.mkdirSync(path.join(outside, "sub"));
    link(outside, "Notes/ext");
    link(path.join(outside, "x.md"), "Notes/x.md");
    link(path.join(root, "nowhere"), "Notes/dead");
    const c = createLinkCheck(counting());
    expect(await c.holder("Notes/ext")).toBe("Notes/ext");
    expect(await c.holder("Notes/ext/a.md")).toBe("Notes/ext");
    expect(await c.holder("Notes/ext/sub/deeper/b.md")).toBe("Notes/ext");
    expect(await c.holder("Notes/x.md")).toBe("Notes/x.md");
    expect(await c.holder("Notes/dead/c.md")).toBe("Notes/dead");
    expect(await c.holder("Notes/a.md")).toBeNull();
    expect(await c.holder("Notes")).toBeNull();
    expect(await c.holder("gone/deeper/a.md")).toBeNull();
  });

  it("holder and behind agree for every path, and share the listings", async () => {
    put("Notes/a.md");
    link(outside, "Notes/ext");
    link(path.join(root, "Notes"), "again");
    const list = counting();
    const c = createLinkCheck(list);
    for (const p of ["Notes/a.md", "Notes/ext", "Notes/ext/x.md", "again/a.md", "gone/a.md", "Notes/new.md"]) {
      expect(await c.behind(p)).toBe((await c.holder(p)) !== null);
    }
    // Each folder on the way once, for both questions — "gone" too, found
    // not there.
    expect([...list.asked].sort()).toEqual(["", "Notes", "gone"]);
  });

  it("holder: a folder that cannot be listed for any other reason is a failed check: it throws", async () => {
    const failing: ListFolder = async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    await expect(createLinkCheck(failing).holder("Notes/a.md")).rejects.toMatchObject({ code: "EACCES" });
  });

  it("a folder that cannot be listed for any other reason is a failed check: it throws", async () => {
    const failing: ListFolder = async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    await expect(createLinkCheck(failing).behind("Notes/a.md")).rejects.toMatchObject({ code: "EACCES" });
  });

  it("each folder on the way is listed once per check, however many paths go through it", async () => {
    put("a/b/c.md");
    put("a/d.md");
    const list = counting();
    const c = createLinkCheck(list);
    await c.behind("a/b/c.md");
    await c.behind("a/b/e.md");
    await c.behind("a/d.md");
    expect([...list.asked].sort()).toEqual(["", "a", "a/b"]);
  });

  it("🔑 missing: no file at the path by listings that worked — no such file, a folder on the way not there, a file standing on the way, a folder at the path", async () => {
    put("Notes/a.md");
    put("Notes/sub/b.md");
    const c = createLinkCheck(counting());
    expect(await c.missing("Notes/a.md")).toBe(false);
    for (const p of ["Notes/none.md", "gone/a.md", "Notes/gone/deeper/a.md", "Notes/a.md/x.md", "Notes/sub"]) {
      expect(await c.missing(p)).toBe(true);
    }
  });

  it("🔑 missing: a link at the path or on the way — alive or dead — proves nothing", async () => {
    fs.writeFileSync(path.join(outside, "x.md"), "x");
    link(path.join(outside, "x.md"), "Notes/x.md");
    link(path.join(root, "nowhere"), "Notes/dead.md");
    link(outside, "Notes/ext");
    const c = createLinkCheck(counting());
    for (const p of ["Notes/x.md", "Notes/dead.md", "Notes/ext/x.md", "Notes/ext/none.md"]) {
      expect(await c.missing(p)).toBe(false);
    }
  });

  it("🔑 missing in the settings folder: a followed link to a file is there; behind a followed folder a file not there is missing", async () => {
    fs.writeFileSync(path.join(outside, "x.json"), "{}");
    link(path.join(outside, "x.json"), ".obsidian/x.json");
    link(outside, ".obsidian/snippets");
    const c = createLinkCheck(counting());
    expect(await c.missing(".obsidian/x.json")).toBe(false);
    expect(await c.missing(".obsidian/snippets/x.json")).toBe(false);
    expect(await c.missing(".obsidian/snippets/none.css")).toBe(true);
  });

  it("🔑 missing: a folder its parent lists as a folder that then cannot be listed (a drive that came and went) proves nothing; behind() still reads it as nothing to go through", async () => {
    const flapping: ListFolder = async (folder) => {
      if (folder === "") return { files: [], folders: ["a"], links: [] };
      if (folder === "a") return { files: [], folders: ["a/b"], links: [] };
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    };
    const c = createLinkCheck(flapping);
    expect(await c.missing("a/b/c.md")).toBe(false);
    expect(await c.behind("a/b/c.md")).toBe(false);
  });

  it("missing and behind share the listings: each folder is listed once per check", async () => {
    put("a/b/c.md");
    const list = counting();
    const c = createLinkCheck(list);
    await c.behind("a/b/c.md");
    await c.missing("a/b/c.md");
    await c.missing("a/b/e.md");
    await c.missing("a/gone/e.md");
    expect([...list.asked].sort()).toEqual(["", "a", "a/b"]);
  });

  it("missing: a folder that cannot be listed for any other reason is a failed check: it throws", async () => {
    const failing: ListFolder = async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    };
    await expect(createLinkCheck(failing).missing("Notes/a.md")).rejects.toMatchObject({ code: "EACCES" });
  });
});

// The settings folder is the one exception (owner, 2026-12-14): a link in
// it — to a file or a folder, and the settings folder itself — counts as
// the vault's own file or folder, as the build on the owner's devices
// treats it. Its content travels as ordinary files; on another device it
// is an ordinary file or folder. A link the computer cannot follow safely
// stays a link: a dead one, one back into the vault (a second name for a
// vault folder), one that holds the vault (a loop) — and behind a
// followed link the same rule applies at every level.
describe("in the settings folder a link counts as the vault's own", () => {
  const S = ".obsidian";

  it("🔑 a live link to a file or a folder outside the vault is listed as a file or a folder, never as a link", async () => {
    fs.mkdirSync(path.join(outside, "snips"));
    fs.writeFileSync(path.join(outside, "snips/s.css"), "s");
    fs.writeFileSync(path.join(outside, "x.json"), "{}");
    link(path.join(outside, "snips"), `${S}/snippets`);
    link(path.join(outside, "x.json"), `${S}/x.json`);
    put(`${S}/app.json`, "{}");
    expect(sorted(await listFolder(vault, S))).toEqual({
      files: [`${S}/app.json`, `${S}/x.json`],
      folders: [`${S}/snippets`],
      links: [],
    });
    expect(sorted(await listFolder(vault, `${S}/snippets`))).toEqual({
      files: [`${S}/snippets/s.css`],
      folders: [],
      links: [],
    });
  });

  it("🔑 a dead link, a link to a folder in the vault, to the vault root or to a folder holding the vault: each stays a link", async () => {
    put("Notes/a.md");
    link(path.join(root, "nowhere"), `${S}/dead`);
    link(path.join(root, "nowhere.css"), `${S}/dead.css`);
    link(path.join(root, "Notes"), `${S}/notes`);
    link(root, `${S}/up`);
    link(path.dirname(root), `${S}/above`);
    link(path.join(root, S), `${S}/self`);
    expect(sorted(await listFolder(vault, S))).toEqual({
      files: [],
      folders: [],
      links: [`${S}/above`, `${S}/dead`, `${S}/dead.css`, `${S}/notes`, `${S}/self`, `${S}/up`].sort(),
    });
  });

  it("🔑 a live link to a file in the vault — a note, a settings file — stays a link: the file has a place of its own, and the link would carry it past .gitignore", async () => {
    put("Notes/a.md");
    put(`${S}/themes/t.css`);
    link(path.join(root, "Notes/a.md"), `${S}/a.md`);
    link(path.join(root, S, "themes/t.css"), `${S}/t.css`);
    expect(sorted(await listFolder(vault, S))).toEqual({
      files: [],
      folders: [`${S}/themes`],
      links: [`${S}/a.md`, `${S}/t.css`],
    });
  });

  it("🔑 behind a followed link, a link to a file back in the vault, or to a file of the followed folder itself (a second name), stays a link; one to a file elsewhere is followed", async () => {
    put("Private/diary.md", "secret");
    fs.mkdirSync(path.join(outside, "snips"));
    fs.writeFileSync(path.join(outside, "snips/s.css"), "s");
    fs.writeFileSync(path.join(outside, "elsewhere.css"), "e");
    fs.symlinkSync(path.join(root, "Private/diary.md"), path.join(outside, "snips/diary.css"));
    fs.symlinkSync(path.join(outside, "snips/s.css"), path.join(outside, "snips/again.css"));
    fs.symlinkSync(path.join(outside, "elsewhere.css"), path.join(outside, "snips/other.css"));
    link(path.join(outside, "snips"), `${S}/snippets`);
    const p = `${S}/snippets`;
    expect(sorted(await listFolder(vault, p))).toEqual({
      files: [`${p}/other.css`, `${p}/s.css`],
      folders: [],
      links: [`${p}/again.css`, `${p}/diary.css`],
    });
  });

  it("🔑 behind a followed link the same rule holds: a loop, or a link back into the vault, stays a link", async () => {
    fs.mkdirSync(path.join(outside, "plug"));
    fs.writeFileSync(path.join(outside, "plug/main.js"), "m");
    fs.symlinkSync(path.join(outside, "plug"), path.join(outside, "plug/again"));
    fs.symlinkSync(outside, path.join(outside, "plug/parent"));
    fs.symlinkSync(root, path.join(outside, "plug/vault"));
    fs.mkdirSync(path.join(outside, "other"));
    fs.symlinkSync(path.join(outside, "other"), path.join(outside, "plug/sibling"));
    link(path.join(outside, "plug"), `${S}/plugins/foo`);
    const p = `${S}/plugins/foo`;
    expect(sorted(await listFolder(vault, p))).toEqual({
      files: [`${p}/main.js`],
      // A folder outside the vault that holds none of the folders above it
      // is followed at any depth.
      folders: [`${p}/sibling`],
      links: [`${p}/again`, `${p}/parent`, `${p}/vault`],
    });
  });

  it("🔑 the settings folder itself, a link to a folder outside the vault: the root lists it as a folder", async () => {
    fs.rmSync(path.join(root, S), { recursive: true, force: true });
    fs.mkdirSync(path.join(outside, "cfg"));
    fs.writeFileSync(path.join(outside, "cfg/app.json"), "{}");
    link(path.join(outside, "cfg"), S);
    link(outside, "ext");
    expect(sorted(await listFolder(vault, ""))).toEqual({ files: [], folders: [S], links: ["ext"] });
    expect((await listFolder(vault, S)).files).toEqual([`${S}/app.json`]);
  });

  it("🔑 outside the settings folder nothing changes: the same link elsewhere, or in a folder whose name only starts the same, stays a link", async () => {
    link(outside, "Notes/ext");
    link(outside, ".myconfig/ext");
    link(outside, `${S}-old/ext`);
    expect((await listFolder(vault, "Notes")).links).toEqual(["Notes/ext"]);
    expect((await listFolder(vault, ".myconfig")).links).toEqual([".myconfig/ext"]);
    expect((await listFolder(vault, `${S}-old`)).links).toEqual([`${S}-old/ext`]);
  });

  it("🔑 the check agrees: behind a followed link is not behind a link — a path there now or not yet; behind a dead one is", async () => {
    fs.mkdirSync(path.join(outside, "plug"));
    fs.writeFileSync(path.join(outside, "plug/main.js"), "m");
    fs.writeFileSync(path.join(outside, "x.json"), "{}");
    link(path.join(outside, "plug"), `${S}/plugins/foo`);
    link(path.join(outside, "x.json"), `${S}/x.json`);
    link(path.join(root, "nowhere"), `${S}/plugins/dead`);
    const c = createLinkCheck(desktopLister(vault) as ListFolder);
    expect(await c.behind(`${S}/plugins/foo`)).toBe(false);
    expect(await c.behind(`${S}/plugins/foo/main.js`)).toBe(false);
    expect(await c.behind(`${S}/plugins/foo/new/data.json`)).toBe(false);
    expect(await c.behind(`${S}/x.json`)).toBe(false);
    expect(await c.behind(`${S}/plugins/dead`)).toBe(true);
    expect(await c.behind(`${S}/plugins/dead/main.js`)).toBe(true);
    // The link that holds a path: none behind a followed one; the dead one.
    expect(await c.holder(`${S}/plugins/foo/main.js`)).toBeNull();
    expect(await c.holder(`${S}/x.json`)).toBeNull();
    expect(await c.holder(`${S}/plugins/dead/main.js`)).toBe(`${S}/plugins/dead`);
  });

  it("a followed link is not logged as skipped; a dead one in the settings folder is", async () => {
    const lines: string[] = [];
    logSkippedLinksWith((l) => lines.push(l));
    link(outside, `${S}/ext`);
    link(path.join(root, "nowhere"), `${S}/dead`);
    await listFolder(vault, S);
    expect(lines).toEqual([`${S}/dead`]);
  });

  it("on a phone the listing is Obsidian's own, as before", async () => {
    setMockPlatform("mobile");
    expect(desktopLister(vault)).toBeNull();
  });
});

// The loop rule is the only thing that ends a walk behind a followed link
// (the walks have no depth cap). It compares real paths, so it must hold
// when the vault's own path is not its real path (macOS: /var is a link to
// /private/var) and when a link spells the vault in another letter case,
// in another Unicode form, or relatively. Node's fs.promises.realpath
// (the OS's realpath) returns the stored spelling on macOS — checked
// 2026-12-14; the synchronous JS realpath does not fold the case.
describe("the settings folder: the loop rule holds whatever spelling reaches the vault", () => {
  let base: string;
  let unresolved: string;
  let v: import("obsidian").Vault;
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "link-unres-")); // NOT realpath'd
    unresolved = path.join(base, "VaultЙ");
    fs.mkdirSync(path.join(unresolved, ".obsidian"), { recursive: true });
    v = new Vault(unresolved) as unknown as import("obsidian").Vault;
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("🔑 the vault reached through an unresolved path, another letter case, another Unicode form, or relatively: each stays a link", async () => {
    const at = (n: string): string => path.join(unresolved, ".obsidian", n);
    fs.symlinkSync(unresolved, at("plain"));
    fs.symlinkSync(fs.realpathSync(unresolved), at("real"));
    fs.symlinkSync("../..", at("relative"));
    fs.symlinkSync("..", at("relative-self"));
    if (process.platform === "darwin") {
      fs.symlinkSync(unresolved.replace("VaultЙ", "vaultй"), at("case"));
      fs.symlinkSync(unresolved.normalize("NFD"), at("nfd"));
    }
    const listing = await listFolder(v, ".obsidian");
    expect(listing.folders).toEqual([]);
    expect(listing.files).toEqual([]);
    expect(listing.links.length).toBe(process.platform === "darwin" ? 6 : 4);
  });

  it("a relative link to a folder outside the vault is followed like an absolute one", async () => {
    fs.mkdirSync(path.join(base, "shared"));
    fs.writeFileSync(path.join(base, "shared/s.css"), "s");
    fs.symlinkSync("../../shared", path.join(unresolved, ".obsidian/snippets"));
    expect((await listFolder(v, ".obsidian")).folders).toEqual([".obsidian/snippets"]);
    expect((await listFolder(v, ".obsidian/snippets")).files).toEqual([".obsidian/snippets/s.css"]);
  });
});
