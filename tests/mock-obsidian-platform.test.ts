// Test-infrastructure verification for MOCK_PLATFORM mode in
// mock-obsidian.ts.
//
// Why this exists: 2026-05-21 production incident — ConflictStore.create
// worked on desktop (POSIX fs.rename overwrites) but threw "Destination
// file already exists!" on mobile (Capacitor's Filesystem.rename rejects
// existing dests). Mock-obsidian uses Node fs which inherits POSIX
// semantics, so the divergence was invisible at unit-test time.
//
// MOCK_PLATFORM lets tests simulate Capacitor's stricter rename so
// production code's mobile-safe pattern (explicit remove + rename) is
// covered by unit tests.
//
// ⚠️ 2026-11-30 (owner: "make the mock strict"): Obsidian's DESKTOP rename
// refuses an existing destination too — its FileSystemAdapter checks the
// target before calling fs.rename (read from its 1.14.5 code). The mock
// used to overwrite there, and the self-update swap and the recheck note
// went untested on the path every computer takes. Since then the mock's
// adapter refuses what Obsidian refuses, on both platforms; each rule is
// pinned below ("Obsidian-shaped adapter").

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault, setMockPlatform, getMockPlatform } from "../mock-obsidian";
import { stagingPathFor } from "../src/sync2/atomic-write";

describe("MOCK_PLATFORM", () => {
  let tmp: string;
  let vault: Vault;

  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "mock-platform-"));
    vault = new Vault(tmp);
    setMockPlatform("desktop"); // default each test
  });

  afterEach(() => {
    setMockPlatform("desktop"); // leave clean for next file
    rmSync(tmp, { recursive: true, force: true });
  });

  it("defaults to desktop", () => {
    expect(getMockPlatform()).toBe("desktop");
  });

  it("desktop: rename REFUSES an existing destination too — Obsidian's adapter checks first (1.14.5 code)", async () => {
    await vault.adapter.write("a.txt", "from-a");
    await vault.adapter.write("b.txt", "from-b");

    await expect(vault.adapter.rename("a.txt", "b.txt")).rejects.toThrow(
      "Destination file already exists",
    );
    expect(await vault.adapter.read("a.txt")).toBe("from-a");
    expect(await vault.adapter.read("b.txt")).toBe("from-b");
  });

  it("mobile: rename throws when destination exists (Capacitor semantics)", async () => {
    await vault.adapter.write("a.txt", "from-a");
    await vault.adapter.write("b.txt", "from-b");
    setMockPlatform("mobile");

    await expect(vault.adapter.rename("a.txt", "b.txt")).rejects.toThrow(
      "Destination file already exists",
    );

    // Both files still on disk untouched
    expect(await vault.adapter.read("a.txt")).toBe("from-a");
    expect(await vault.adapter.read("b.txt")).toBe("from-b");
  });

  it("mobile: rename succeeds when destination does NOT exist", async () => {
    await vault.adapter.write("a.txt", "from-a");
    setMockPlatform("mobile");

    // Destination doesn't exist → mobile path is identical to desktop
    await vault.adapter.rename("a.txt", "b.txt");

    expect(await vault.adapter.exists("a.txt")).toBe(false);
    expect(await vault.adapter.exists("b.txt")).toBe(true);
    expect(await vault.adapter.read("b.txt")).toBe("from-a");
  });

  it("mobile: explicit remove-before-rename is the portable pattern", async () => {
    await vault.adapter.write("a.txt", "from-a");
    await vault.adapter.write("b.txt", "from-b");
    setMockPlatform("mobile");

    // The portable pattern: explicitly remove destination first
    if (await vault.adapter.exists("b.txt")) {
      await vault.adapter.remove("b.txt");
    }
    await vault.adapter.rename("a.txt", "b.txt");

    expect(await vault.adapter.exists("a.txt")).toBe(false);
    expect(await vault.adapter.exists("b.txt")).toBe(true);
    expect(await vault.adapter.read("b.txt")).toBe("from-a");
  });

  // Pattern for paired desktop/mobile coverage of rename-touching
  // code. Any test exercising adapter.rename should parametrise
  // like this so a Capacitor-only regression cannot slip through.
  describe.each([{ platform: "desktop" as const }, { platform: "mobile" as const }])(
    "describe.each pattern (under $platform)",
    ({ platform }) => {
      beforeEach(() => setMockPlatform(platform));

      it("a fresh rename into empty destination always works", async () => {
        await vault.adapter.write("src.txt", "x");
        await vault.adapter.rename("src.txt", "dst.txt");
        expect(await vault.adapter.read("dst.txt")).toBe("x");
      });
    },
  );

  // ── ASCII quote / apostrophe in filename ────────────────────────────
  // Field-reported mobile failure (2026-05-25): pulling a file named
  // `Штрихи до "святої" книги "Віра в Лад".md` triggered an error from
  // the vault adapter that mock-obsidian's POSIX-backed paths don't
  // reproduce. mock-obsidian uses Node fs which allows `"` and `'` in
  // filenames everywhere, so these tests PASS regardless of platform
  // (they're regression insurance for the upper layers — path
  // normalization, URL encoding, atomic-write staging-path derivation —
  // not a reproduction of the Capacitor-side issue itself). Confirms
  // that the plugin doesn't OWN code that mangles paths with these
  // characters; if a test here ever fails, the bug is in our code, not
  // in the platform.
  describe.each([{ platform: "desktop" as const }, { platform: "mobile" as const }])(
    "ASCII quote/apostrophe in filename (under $platform)",
    ({ platform }) => {
      beforeEach(async () => {
        setMockPlatform(platform);
        // Obsidian makes no folder for a write (1.14.5 code).
        await vault.adapter.mkdir("Notes");
        await vault.adapter.mkdir("assets");
      });

      it("write + read + exists round-trip for path with double quotes", async () => {
        const filePath = `Notes/Штрихи до "святої" книги "Віра в Лад".md`;
        const content = `body with "quoted" word\n`;
        await vault.adapter.write(filePath, content);
        expect(await vault.adapter.exists(filePath)).toBe(true);
        expect(await vault.adapter.read(filePath)).toBe(content);
      });

      it("write + read + exists round-trip for path with apostrophes", async () => {
        const filePath = `Notes/Don't worry it's fine.md`;
        const content = `body with 'apostrophes' inside\n`;
        await vault.adapter.write(filePath, content);
        expect(await vault.adapter.exists(filePath)).toBe(true);
        expect(await vault.adapter.read(filePath)).toBe(content);
      });

      it("writeBinary + readBinary round-trip for path with double quotes", async () => {
        // The pull-side path for non-text files uses writeBinary; cover
        // it explicitly because text-vs-binary is a different code path
        // in both mock-obsidian and the real Obsidian adapter.
        const filePath = `assets/"quoted name".bin`;
        const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer as ArrayBuffer;
        await vault.adapter.writeBinary(filePath, bytes);
        expect(await vault.adapter.exists(filePath)).toBe(true);
        const out = await vault.adapter.readBinary(filePath);
        expect(new Uint8Array(out)).toEqual(new Uint8Array(bytes));
      });

      it("atomic-write staging-path for quoted filename is well-formed", async () => {
        // Pull-replace routes through atomicWriteFile which derives
        // staging paths via stagingPathFor. Verify the derivation
        // doesn't drop / re-encode the quotes — staging must round-trip
        // back to final when AtomicWriteRecovery.sweep reverses it.
        const finalPath = `Notes/Штрихи до "святої" книги "Віра в Лад".md`;
        const tmpStaging = stagingPathFor(finalPath, "tmp");
        const bakStaging = stagingPathFor(finalPath, "bak");
        expect(tmpStaging).toBe(`Notes/Штрихи до "святої" книги "Віра в Лад".ges-tmp.md`);
        expect(bakStaging).toBe(`Notes/Штрихи до "святої" книги "Віра в Лад".ges-bak.md`);
      });

      it("rename quoted filename to other quoted filename round-trips", async () => {
        // Models a user renaming `"foo".md` → `"bar".md` while one of
        // them is a sibling-file in a conflict resolution flow.
        const src = `Notes/"old name".md`;
        const dst = `Notes/"new name".md`;
        await vault.adapter.write(src, "content\n");
        await vault.adapter.rename(src, dst);
        expect(await vault.adapter.exists(src)).toBe(false);
        expect(await vault.adapter.exists(dst)).toBe(true);
        expect(await vault.adapter.read(dst)).toBe("content\n");
      });
    },
  );
  // ── Obsidian-shaped adapter (owner, 2026-11-30) ─────────────────────
  // Each rule is what Obsidian 1.14.5's own adapter does, read from its
  // code: the desktop FileSystemAdapter on Node fs; the phone's
  // CapacitorAdapter makes the same calls without `recursive` (inferred —
  // not tried on a device). Production code must not lean on anything
  // more lenient; these pins keep the mock from drifting back.
  describe.each([{ platform: "desktop" as const }, { platform: "mobile" as const }])(
    "Obsidian-shaped adapter ($platform)",
    ({ platform }) => {
      beforeEach(() => setMockPlatform(platform));

      it("write / writeBinary / append into a folder that does not exist → ENOENT, nothing made", async () => {
        await expect(vault.adapter.write("no/such/a.md", "x")).rejects.toThrow("ENOENT");
        await expect(vault.adapter.writeBinary("no/b.bin", new ArrayBuffer(1))).rejects.toThrow("ENOENT");
        await expect(vault.adapter.append("no/c.log", "x")).rejects.toThrow("ENOENT");
        expect(fs.existsSync(path.join(tmp, "no"))).toBe(false);
      });

      it("mkdir makes the whole chain and accepts a folder that exists", async () => {
        await vault.adapter.mkdir("x/y/z");
        await vault.adapter.mkdir("x/y/z");
        await vault.adapter.write("x/y/z/a.md", "a");
        expect(await vault.adapter.read("x/y/z/a.md")).toBe("a");
      });

      it("remove / rmdir / list of what is not there → ENOENT", async () => {
        await expect(vault.adapter.remove("gone.md")).rejects.toThrow("ENOENT");
        await expect(vault.adapter.rmdir("gone", true)).rejects.toThrow("ENOENT");
        await expect(vault.adapter.list("gone")).rejects.toThrow("ENOENT");
      });

      it("rename: a missing source or a missing target folder → ENOENT", async () => {
        await vault.adapter.write("a.md", "a");
        await expect(vault.adapter.rename("gone.md", "b.md")).rejects.toThrow("ENOENT");
        await expect(vault.adapter.rename("a.md", "no/b.md")).rejects.toThrow("ENOENT");
        expect(await vault.adapter.read("a.md")).toBe("a");
      });

      it.skipIf(platform !== "desktop")("list on the computer goes through links, as Obsidian's stat does", async () => {
        fs.mkdirSync(path.join(tmp, "real/inner"), { recursive: true });
        fs.writeFileSync(path.join(tmp, "real/a.md"), "a");
        fs.mkdirSync(path.join(tmp, "box"));
        fs.symlinkSync(path.join(tmp, "real"), path.join(tmp, "box/linked-folder"), "dir");
        fs.symlinkSync(path.join(tmp, "real/a.md"), path.join(tmp, "box/linked-file.md"), "file");
        const listed = await vault.adapter.list("box");
        expect(listed.folders).toEqual(["box/linked-folder"]);
        expect(listed.files).toEqual(["box/linked-file.md"]);
        expect((await vault.adapter.list("box/linked-folder")).files).toEqual(["box/linked-folder/a.md"]);
      });

      it.skipIf(platform !== "desktop")("list on the computer fails whole when a link's target is gone", async () => {
        fs.mkdirSync(path.join(tmp, "box"));
        fs.writeFileSync(path.join(tmp, "box/ok.md"), "x");
        fs.symlinkSync(path.join(tmp, "nowhere"), path.join(tmp, "box/dangling"));
        await expect(vault.adapter.list("box")).rejects.toThrow("ENOENT");
      });

      it("the index follows a link as Obsidian's does: outside the vault yes; dead, or into the vault, no; on a phone never", async () => {
        // Read from Obsidian 1.14.5's code (reconcileSymbolicLinkCreation).
        const ext = fs.realpathSync(mkdtempSync(path.join(tmpdir(), "mock-index-ext-")));
        const extFile = fs.realpathSync(mkdtempSync(path.join(tmpdir(), "mock-index-file-")));
        try {
          fs.mkdirSync(path.join(ext, "sub"));
          fs.writeFileSync(path.join(ext, "sub/x.md"), "x");
          fs.writeFileSync(path.join(ext, "one.md"), "1");
          fs.writeFileSync(path.join(extFile, "two.md"), "2");
          fs.mkdirSync(path.join(tmp, "Notes"));
          fs.writeFileSync(path.join(tmp, "Notes/a.md"), "a");
          fs.symlinkSync(ext, path.join(tmp, "Notes/ext"), "dir");
          fs.symlinkSync(path.join(extFile, "two.md"), path.join(tmp, "Notes/two.md"), "file");
          fs.symlinkSync(path.join(tmp, "Notes"), path.join(tmp, "again"), "dir");
          // Inside a folder link already followed (`ext` lists before them):
          // Obsidian compares the real path with the watched ones, for a
          // file link as for a folder link.
          fs.symlinkSync(path.join(ext, "sub"), path.join(tmp, "Notes/ext-sub"), "dir");
          fs.symlinkSync(path.join(ext, "one.md"), path.join(tmp, "Notes/ext-one.md"), "file");
          fs.symlinkSync(path.join(tmp, "nowhere"), path.join(tmp, "Notes/dead"));
          const files = vault.getFiles().map((f) => f.path).sort();
          const folders = vault.getAllFolders().map((f) => f.path).sort();
          if (platform === "desktop") {
            expect(files).toEqual(["Notes/a.md", "Notes/ext/one.md", "Notes/ext/sub/x.md", "Notes/two.md"]);
            expect(folders).toEqual(["Notes", "Notes/ext", "Notes/ext/sub"]);
          } else {
            expect(files).toEqual(["Notes/a.md"]);
            expect(folders).toEqual(["Notes"]);
          }
        } finally {
          rmSync(ext, { recursive: true, force: true });
          rmSync(extFile, { recursive: true, force: true });
        }
      });

      it("copy: an existing target is refused, a missing target folder is not made", async () => {
        await vault.adapter.write("a.md", "a");
        await vault.adapter.write("b.md", "b");
        await expect(vault.adapter.copy("a.md", "b.md")).rejects.toThrow();
        await expect(vault.adapter.copy("a.md", "no/b.md")).rejects.toThrow("ENOENT");
        expect(await vault.adapter.read("b.md")).toBe("b");
      });
    },
  );

  it("desktop: a non-recursive rmdir of a folder is refused even when empty (fs.rm without recursive)", async () => {
    await vault.adapter.mkdir("empty");
    await expect(vault.adapter.rmdir("empty", false)).rejects.toThrow();
    expect(fs.existsSync(path.join(tmp, "empty"))).toBe(true);
  });

  it("mobile: rmdir is always recursive (Capacitor's rmdir is called with recursive: true)", async () => {
    await vault.adapter.mkdir("full");
    await vault.adapter.write("full/a.md", "a");
    setMockPlatform("mobile");
    await vault.adapter.rmdir("full", false);
    expect(fs.existsSync(path.join(tmp, "full"))).toBe(false);
  });

});

// (The v1 ConflictStore.create staging-flow describe died at THE
// SWITCH; the v2 sibling write path goes through the standard
// atomicWriteFile, whose desktop/mobile pairing is covered by
// atomic-write.test.ts and vault-file-reader.test.ts.)
