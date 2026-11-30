// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import * as os from "os";
import * as path from "path";
import { Vault as MockVault } from "../../mock-obsidian";
import * as fs from "fs";
import { strictVault } from "../helpers/strict-adapter";
import {
  runSelfUpdateBootloader,
  systemReplaceFile,
  extractAffectedPluginId,
  isOwnPluginRecoverableFile,
} from "../../src/sync2/plugin-update-bootloader";
import type { DataAdapter } from "obsidian";
import { calculateGitBlobSHA } from "../../src/utils";

// The git-blob sha a staged file's marker carries (required since
// 2026-11-25: an empty marker proves nothing and is not applied).
const shaOf = async (text: string): Promise<string> =>
  calculateGitBlobSHA(new TextEncoder().encode(text).buffer as ArrayBuffer);

function makeFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "bootloader-test-"));
  const vault = new MockVault(root) as unknown as { adapter: DataAdapter };
  const pluginDir = ".obsidian/plugins/git-easy-sync";
  return {
    root,
    adapter: vault.adapter,
    pluginDir,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function setup(
  adapter: DataAdapter,
  pluginDir: string,
  files: Record<string, string>,
): Promise<void> {
  // The plugin's folder exists, as it does wherever the plugin runs;
  // Obsidian makes no folder for a write (1.14.5 code).
  await adapter.mkdir(pluginDir);
  for (const [name, content] of Object.entries(files)) {
    await adapter.write(`${pluginDir}/${name}`, content);
  }
}

interface CapturedReload {
  count: number;
  delays: number[];
}

function captureReload(): {
  reloadPlugin: () => void;
  scheduleReload: (cb: () => void, delay: number) => void;
  fireDeferred: () => void;
  captured: CapturedReload;
} {
  let pending: (() => void) | null = null;
  const captured: CapturedReload = { count: 0, delays: [] };
  return {
    reloadPlugin: () => {
      captured.count += 1;
    },
    scheduleReload: (cb, delay) => {
      pending = cb;
      captured.delays.push(delay);
    },
    fireDeferred: () => {
      if (pending) {
        const cb = pending;
        pending = null;
        cb();
      }
    },
    captured,
  };
}

// Filenames used throughout. Bootloader handles main.js, manifest.json,
// and styles.css (data.json is excluded — never synced from remote).
const FILES = {
  main: {
    final: "main.js",
    tmp: "main.ges-tmp.js",
    marker: ".main.js.ges-tmp.",
    bak: "main.ges-bak.js",
  },
  manifest: {
    final: "manifest.json",
    tmp: "manifest.ges-tmp.json",
    marker: ".manifest.json.ges-tmp.",
    bak: "manifest.ges-bak.json",
  },
  styles: {
    final: "styles.css",
    tmp: "styles.ges-tmp.css",
    marker: ".styles.css.ges-tmp.",
    bak: "styles.ges-bak.css",
  },
};

describe("runSelfUpdateBootloader — marker-based recovery for main.js + manifest.json + styles.css", () => {
  it("Case D: clean state (nothing pending) → 'no-pending', no reload", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "current-code",
        [FILES.manifest.final]: "{}",
        [FILES.styles.final]: "/* css */",
      });
      const r = captureReload();

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(result).toEqual({ action: "no-pending" });
      expect(r.captured.count).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("Case C (main.js only): ges-tmp without marker → DROPPED (NOT applied), 'no-pending'", async () => {
    // The bug fix: previous SHA-comparison bootloader applied
    // unverified bytes. Marker-based bootloader drops ges-tmp
    // when marker is absent (safe — write may have been partial).
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "current-code",
        [FILES.main.tmp]: "POTENTIALLY-CORRUPTED-BYTES",
      });
      const r = captureReload();

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      // No files applied → overall result is no-pending (the
      // per-file cleanup happened but isn't surfaced in the
      // aggregated action).
      expect(result).toEqual({ action: "no-pending" });
      expect(r.captured.count).toBe(0);
      // Sync-tmp gone, main.js untouched (correctness — did NOT
      // apply unverified bytes).
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.tmp}`)).toBe(
        false,
      );
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "current-code",
      );
    } finally {
      f.cleanup();
    }
  });

  it("Case B (main.js only): marker without ges-tmp → orphan cleaned, 'no-pending'", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "post-apply-code",
        [FILES.main.marker]: "",
      });
      const r = captureReload();

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(result).toEqual({ action: "no-pending" });
      expect(r.captured.count).toBe(0);
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.marker}`)).toBe(
        false,
      );
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "post-apply-code",
      );
    } finally {
      f.cleanup();
    }
  });

  it("Case A (main.js only): marker + ges-tmp + main.js → applied, reload scheduled", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "old-code-bytes",
        [FILES.main.tmp]: "new-code-bytes",
        [FILES.main.marker]: await shaOf("new-code-bytes"),
      });
      const r = captureReload();
      const notices: string[] = [];

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        notice: (msg) => notices.push(msg),
      });

      expect(result.action).toBe("applied");
      if (result.action === "applied") {
        expect(result.appliedFiles).toEqual(["main.js"]);
      }
      expect(r.captured.delays).toEqual([500]);
      r.fireDeferred();
      expect(r.captured.count).toBe(1);
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "new-code-bytes",
      );
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.tmp}`)).toBe(
        false,
      );
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.marker}`)).toBe(
        false,
      );
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.bak}`)).toBe(
        false,
      );
      expect(notices[0].toLowerCase()).toContain("updated");
    } finally {
      f.cleanup();
    }
  });

  it("Case A (manifest.json only): pending manifest update → applied, reload scheduled", async () => {
    // Same protocol works for manifest.json (Obsidian re-reads it
    // on plugin enable; reload picks up the new declared version /
    // permissions / etc).
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "code",
        [FILES.manifest.final]: '{"version":"1.0.0"}',
        [FILES.manifest.tmp]: '{"version":"2.0.0"}',
        [FILES.manifest.marker]: await shaOf('{"version":"2.0.0"}'),
      });
      const r = captureReload();

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(result.action).toBe("applied");
      if (result.action === "applied") {
        expect(result.appliedFiles).toEqual(["manifest.json"]);
      }
      expect(r.captured.delays).toEqual([500]);
      expect(
        await f.adapter.read(`${f.pluginDir}/${FILES.manifest.final}`),
      ).toBe('{"version":"2.0.0"}');
    } finally {
      f.cleanup();
    }
  });

  it("Case A (styles.css only): pending styles update → applied, reload scheduled", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "code",
        [FILES.styles.final]: "/* old */",
        [FILES.styles.tmp]: "/* new */",
        [FILES.styles.marker]: await shaOf("/* new */"),
      });
      const r = captureReload();

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(result.action).toBe("applied");
      if (result.action === "applied") {
        expect(result.appliedFiles).toEqual(["styles.css"]);
      }
      expect(r.captured.delays).toEqual([500]);
      expect(
        await f.adapter.read(`${f.pluginDir}/${FILES.styles.final}`),
      ).toBe("/* new */");
    } finally {
      f.cleanup();
    }
  });

  it("multiple files pending simultaneously: ALL applied, ONE reload scheduled", async () => {
    // Drain pulled a new plugin version where main.js + manifest.json +
    // styles.css all changed. Each gets its own marker + ges-tmp.
    // Bootloader applies all three, schedules ONE reload (Obsidian's
    // reload re-reads everything anyway).
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "old-main",
        [FILES.main.tmp]: "new-main",
        [FILES.main.marker]: await shaOf("new-main"),
        [FILES.manifest.final]: "{}",
        [FILES.manifest.tmp]: '{"new":true}',
        [FILES.manifest.marker]: await shaOf('{"new":true}'),
        [FILES.styles.final]: "/* old */",
        [FILES.styles.tmp]: "/* new */",
        [FILES.styles.marker]: await shaOf("/* new */"),
      });
      const r = captureReload();
      const notices: { msg: string; duration?: number }[] = [];

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        pluginLabel: "git-easy-sync",
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        notice: (msg, d) => notices.push({ msg, duration: d }),
      });

      expect(result.action).toBe("applied");
      if (result.action === "applied") {
        expect(result.appliedFiles).toEqual([
          "main.js",
          "manifest.json",
          "styles.css",
        ]);
      }
      // ONE reload, not three.
      expect(r.captured.delays).toEqual([500]);
      // ONE notice that names the plugin (not a per-file count), even
      // though three files were applied.
      expect(notices.length).toBe(1);
      expect(notices[0].msg).toBe(`Plugin "git-easy-sync" updated`);
      // All applied
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "new-main",
      );
      expect(
        await f.adapter.read(`${f.pluginDir}/${FILES.manifest.final}`),
      ).toBe('{"new":true}');
      expect(
        await f.adapter.read(`${f.pluginDir}/${FILES.styles.final}`),
      ).toBe("/* new */");
    } finally {
      f.cleanup();
    }
  });

  it("mixed cases: main.js applied + manifest.json incomplete (no marker) + styles.css clean", async () => {
    // Drain wrote main.js fully (marker present), but crashed
    // while writing manifest.ges-tmp (no marker landed).
    // Bootloader: applies main.js, drops the incomplete
    // manifest ges-tmp, leaves styles.css alone.
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "old-main",
        [FILES.main.tmp]: "new-main",
        [FILES.main.marker]: await shaOf("new-main"),
        [FILES.manifest.final]: '{"version":"1"}',
        [FILES.manifest.tmp]: "INCOMPLETE-BYTES",
        // no manifest marker
        [FILES.styles.final]: "/* css */",
      });
      const r = captureReload();

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(result.action).toBe("applied");
      if (result.action === "applied") {
        expect(result.appliedFiles).toEqual(["main.js"]);
      }
      // main.js applied
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "new-main",
      );
      // manifest.json untouched (incomplete ges-tmp was dropped)
      expect(
        await f.adapter.read(`${f.pluginDir}/${FILES.manifest.final}`),
      ).toBe('{"version":"1"}');
      expect(
        await f.adapter.exists(`${f.pluginDir}/${FILES.manifest.tmp}`),
      ).toBe(false);
      // styles.css untouched
      expect(
        await f.adapter.read(`${f.pluginDir}/${FILES.styles.final}`),
      ).toBe("/* css */");
    } finally {
      f.cleanup();
    }
  });

  it("Case A variant: marker + ges-tmp, main.js absent (crash between bak rename and tmp rename) → applied", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.tmp]: "new-code-bytes",
        [FILES.main.marker]: await shaOf("new-code-bytes"),
        [FILES.main.bak]: "old-code-bytes",
      });
      const r = captureReload();

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(result.action).toBe("applied");
      expect(r.captured.delays).toEqual([500]);
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "new-code-bytes",
      );
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.bak}`)).toBe(
        false,
      );
    } finally {
      f.cleanup();
    }
  });

  it("apply failure (rename throws) → returns 'failed' with failedFile, no reload", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "old",
        [FILES.main.tmp]: "new",
        [FILES.main.marker]: await shaOf("new"),
      });
      const adapter: DataAdapter = {
        ...f.adapter,
        exists: f.adapter.exists.bind(f.adapter),
        remove: f.adapter.remove.bind(f.adapter),
        rename: async (): Promise<void> => {
          throw new Error("simulated rename failure");
        },
      } as DataAdapter;
      const r = captureReload();

      const result = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(result).toEqual({
        action: "failed",
        reason: "apply-failed",
        failedFile: "main.js",
      });
      expect(r.captured.count).toBe(0);
      expect(r.captured.delays).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it("notice names the plugin regardless of how many files applied", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.tmp]: "x",
        [FILES.main.marker]: await shaOf("x"),
        [FILES.manifest.tmp]: "{}",
        [FILES.manifest.marker]: await shaOf("{}"),
      });
      const r = captureReload();
      const notices: { msg: string; duration?: number }[] = [];

      await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        pluginLabel: "git-easy-sync",
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        notice: (msg, d) => notices.push({ msg, duration: d }),
      });

      // Always names the plugin, never counts files — a single reload
      // picks up any combination of applied files.
      expect(notices.length).toBe(1);
      expect(notices[0].msg).toBe(`Plugin "git-easy-sync" updated`);
      expect(notices[0].duration).toBe(3000);
    } finally {
      f.cleanup();
    }
  });
});

describe("extractAffectedPluginId — plugin file path detection", () => {
  const cfg = ".obsidian";

  it("matches each of main.js / manifest.json / styles.css / data.json", () => {
    expect(
      extractAffectedPluginId(".obsidian/plugins/some-plugin/main.js", cfg),
    ).toBe("some-plugin");
    expect(
      extractAffectedPluginId(
        ".obsidian/plugins/some-plugin/manifest.json",
        cfg,
      ),
    ).toBe("some-plugin");
    expect(
      extractAffectedPluginId(
        ".obsidian/plugins/some-plugin/styles.css",
        cfg,
      ),
    ).toBe("some-plugin");
    expect(
      extractAffectedPluginId(".obsidian/plugins/some-plugin/data.json", cfg),
    ).toBe("some-plugin");
  });

  it("rejects subdirectory files, unknown filenames, non-plugin paths", () => {
    expect(
      extractAffectedPluginId(
        ".obsidian/plugins/some-plugin/data/file.json",
        cfg,
      ),
    ).toBeNull();
    expect(
      extractAffectedPluginId(
        ".obsidian/plugins/some-plugin/somethingelse.txt",
        cfg,
      ),
    ).toBeNull();
    expect(extractAffectedPluginId("notes/abc.md", cfg)).toBeNull();
    expect(extractAffectedPluginId(".obsidian/themes/x.css", cfg)).toBeNull();
  });

  it("rejects bare directories + respects custom configDir + handles special IDs", () => {
    expect(
      extractAffectedPluginId(".obsidian/plugins/some-plugin/", cfg),
    ).toBeNull();
    expect(
      extractAffectedPluginId("my-config/plugins/x/main.js", "my-config"),
    ).toBe("x");
    expect(
      extractAffectedPluginId(
        ".obsidian/plugins/com.example.my-plugin/main.js",
        cfg,
      ),
    ).toBe("com.example.my-plugin");
  });
});

describe("isOwnPluginRecoverableFile — write-side bootloader routing", () => {
  const cfg = ".obsidian";
  const self = "git-easy-sync";

  it("returns true for main.js, manifest.json, styles.css under own plugin dir", () => {
    expect(
      isOwnPluginRecoverableFile(
        `${cfg}/plugins/${self}/main.js`,
        cfg,
        self,
      ),
    ).toBe(true);
    expect(
      isOwnPluginRecoverableFile(
        `${cfg}/plugins/${self}/manifest.json`,
        cfg,
        self,
      ),
    ).toBe(true);
    expect(
      isOwnPluginRecoverableFile(
        `${cfg}/plugins/${self}/styles.css`,
        cfg,
        self,
      ),
    ).toBe(true);
  });

  it("returns false for data.json (never synced from remote)", () => {
    expect(
      isOwnPluginRecoverableFile(
        `${cfg}/plugins/${self}/data.json`,
        cfg,
        self,
      ),
    ).toBe(false);
  });

  it("returns false for OTHER plugins' files", () => {
    expect(
      isOwnPluginRecoverableFile(
        `${cfg}/plugins/other-plugin/main.js`,
        cfg,
        self,
      ),
    ).toBe(false);
  });

  it("returns false for subdirectory files and non-plugin paths", () => {
    expect(
      isOwnPluginRecoverableFile(
        `${cfg}/plugins/${self}/data/x.json`,
        cfg,
        self,
      ),
    ).toBe(false);
    expect(isOwnPluginRecoverableFile("notes/a.md", cfg, self)).toBe(false);
  });
});

// ⚠️ THE WINDOW IN WHICH OUR OWN PLUGIN CAN CEASE TO EXIST
// ─────────────────────────────────────────────────────────
// Owner, 2026-10-01, after the question "so the file was there and —
// oops — it's gone?": yes, and that is the one failure no code of ours
// can recover from, because every recovery mechanism we have lives
// INSIDE the file being replaced. If `main.js` is absent, Obsidian
// does not load us, so nothing of ours runs to put it back.
//
// The apply used to be `rename(main.js → bak)` then
// `rename(tmp → main.js)`. Between those two calls the plugin does not
// exist on disk. The backup is now a COPY, which leaves the live file in
// place. The swap itself was believed to be ONE call on desktop because
// POSIX `rename` overwrites — but Obsidian's adapter rename does not: it
// checks the target and refuses, on the computer as on the phone (read
// from its 1.14.5 code; the mock overwrote, which hid it). So the swap
// through the adapter is "remove main.js, then rename", and on the
// computer the system's own rename (`replaceFile`) now does it in one step
// (owner, 2026-11-30). The phone has no such call; there the remove-then-
// rename window is the accepted limit (chapter 6).
describe("the apply never takes the live file away first (owner, 2026-10-01)", () => {
  it("🔑 desktop: main.js is NEVER absent — the backup is a copy, the swap one rename", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "OLD",
        [FILES.main.tmp]: "NEW",
        [FILES.main.marker]: await shaOf("NEW"),
      });

      // Watch the live path across every adapter call. `rename(final →
      // anything)` is the move that creates the window, so its absence
      // IS the property under test — asserting on the end state alone
      // would pass for both implementations.
      const renames: Array<[string, string]> = [];
      const realRename = f.adapter.rename.bind(f.adapter);
      f.adapter.rename = async (from: string, to: string) => {
        renames.push([from, to]);
        return realRename(from, to);
      };

      const r = captureReload();
      const out = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(out.action).toBe("applied");
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "NEW",
      );
      // The live file was never the SOURCE of a rename.
      expect(
        renames.filter(([from]) => from.endsWith(`/${FILES.main.final}`)),
      ).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  // Owner, 2026-11-30 (option б). The test above relied on the mock's desktop
  // rename overwriting. Obsidian's own does not (read from its 1.14.5 code: it
  // checks the target first and refuses, on the computer as on the phone), so
  // through the adapter the swap was always "remove main.js, then rename" —
  // the window this block exists to close. On the computer the system's own
  // rename replaces the file in one step: `replaceFile`.
  const asObsidianIs = async (root: string) => {
    const adapter = strictVault(new MockVault(root), root).adapter as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const live = path.join(root, ".obsidian/plugins/git-easy-sync", FILES.main.final);
    const absentAfter: string[] = [];
    const watched: Record<string, (...a: unknown[]) => Promise<unknown>> = { ...adapter };
    for (const m of ["write", "writeBinary", "remove", "rename", "copy", "rmdir"]) {
      watched[m] = async (...a: unknown[]) => {
        const out = await adapter[m](...a);
        if (!fs.existsSync(live)) absentAfter.push(`${m} ${String(a[0])}`);
        return out;
      };
    }
    return { adapter: watched as unknown as DataAdapter, absentAfter };
  };

  it("🔑 desktop as Obsidian is: main.js is never absent — the system's rename replaces it in one step", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "OLD",
        [FILES.main.tmp]: "NEW",
        [FILES.main.marker]: await shaOf("NEW"),
      });
      const { adapter, absentAfter } = await asObsidianIs(f.root);
      const r = captureReload();
      const out = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        replaceFile: (from: string, to: string) => fs.promises.rename(path.join(f.root, from), path.join(f.root, to)),
      });
      expect(out.action).toBe("applied");
      expect(fs.readFileSync(path.join(f.root, f.pluginDir, FILES.main.final), "utf8")).toBe("NEW");
      expect(absentAfter).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it("desktop: a system rename that fails (Windows: the file held open elsewhere) → the adapter's way still lands it", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "OLD",
        [FILES.main.tmp]: "NEW",
        [FILES.main.marker]: await shaOf("NEW"),
      });
      const { adapter } = await asObsidianIs(f.root);
      const r = captureReload();
      const out = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        replaceFile: async () => {
          throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
        },
      });
      expect(out.action).toBe("applied");
      expect(fs.readFileSync(path.join(f.root, f.pluginDir, FILES.main.final), "utf8")).toBe("NEW");
    } finally {
      f.cleanup();
    }
  });

  // Which platform gets the one-step rename: only where Node sits beside the
  // adapter — the desktop app's `window.require`. The phone's adapter has a
  // full path too, but no Node.
  it("systemReplaceFile: the desktop app (window.require + a full path) replaces an existing file in one step; elsewhere none", async () => {
    const f = makeFixture();
    const g = globalThis as { window?: unknown };
    const hadWindow = "window" in g;
    const before = g.window;
    try {
      await setup(f.adapter, f.pluginDir, { [FILES.main.final]: "OLD", [FILES.main.tmp]: "NEW" });
      const withPath = Object.assign(Object.create(f.adapter as object), {
        getFullPath: (p: string) => path.join(f.root, p),
      }) as DataAdapter;
      g.window = {};
      expect(systemReplaceFile(withPath), "no Node (the phone)").toBeUndefined();
      g.window = { require: (m: string) => (m === "fs" ? fs : undefined) };
      expect(systemReplaceFile(f.adapter), "no full path").toBeUndefined();
      const replace = systemReplaceFile(withPath)!;
      await replace(`${f.pluginDir}/${FILES.main.tmp}`, `${f.pluginDir}/${FILES.main.final}`);
      expect(fs.readFileSync(path.join(f.root, f.pluginDir, FILES.main.final), "utf8")).toBe("NEW");
      expect(fs.existsSync(path.join(f.root, f.pluginDir, FILES.main.tmp))).toBe(false);
    } finally {
      if (hadWindow) g.window = before;
      else delete g.window;
      f.cleanup();
    }
  });

  it("mobile: the refusal to overwrite is caught, and the swap still lands", async () => {
    const f = makeFixture();
    const { setMockPlatform } = await import("../../mock-obsidian");
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "OLD",
        [FILES.main.tmp]: "NEW",
        [FILES.main.marker]: await shaOf("NEW"),
      });
      setMockPlatform("mobile");

      const r = captureReload();
      const out = await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });

      expect(out.action).toBe("applied");
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "NEW",
      );
    } finally {
      setMockPlatform("desktop");
      f.cleanup();
    }
  });

  // keepBackup (kept the old version under .ges-bak after a successful
  // apply) was never set by the plugin and was removed (owner,
  // 2026-11-25): the backup is scaffolding for the swap window only.
  it("a successful apply leaves no .ges-bak behind", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "OLD",
        [FILES.main.tmp]: "NEW",
        [FILES.main.marker]: await shaOf("NEW"),
      });
      const r = captureReload();
      await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
      });
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe("NEW");
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.bak}`)).toBe(false);
    } finally {
      f.cleanup();
    }
  });
});

// ⚠️ THE MARKER NOW CARRIES THE EXPECTED SHA (owner, 2026-10-02).
//
// Presence alone only ever proved that `writeBinary` RETURNED — not
// that the bytes reached the disk. The difference is not theoretical on
// a phone: a write can return before its data is durable, and Android
// kills apps routinely. The marker would then be there beside a
// TRUNCATED staging file, and the atomic rename would install that
// truncation flawlessly over working code. Atomicity guarantees we
// install something COMPLETELY; it says nothing about whether what we
// install is VALID.
//
// The sha is free at staging time (the drain already knows the blob's
// sha) and costs one hash of a few hundred KB at the top of an onload
// that is applying an update anyway.
describe("the marker's sha is what makes the staged bytes trustworthy", () => {

  it("🔑 a staging file TRUNCATED after the marker was written is NOT applied", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "RUNNING CODE",
        // What the marker promises...
        [FILES.main.marker]: await shaOf("COMPLETE NEW CODE"),
        // ...and what is actually there: the write did not survive.
        [FILES.main.tmp]: "COMPLETE NEW C",
      });

      const r = captureReload();
      const out = await runSelfUpdateBootloader({
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        computeSha: calculateGitBlobSHA,
      });

      expect(out.action).toBe("no-pending");
      // The running code is untouched — this is the whole point.
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "RUNNING CODE",
      );
      // And the unusable pair is cleared, so it cannot be retried into
      // the same mistake on the next start.
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.tmp}`)).toBe(
        false,
      );
      expect(
        await f.adapter.exists(`${f.pluginDir}/${FILES.main.marker}`),
      ).toBe(false);
      expect(r.captured.count).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  // Owner, 2026-11-25 (no legacy): an EMPTY marker was accepted as "a
  // pair staged by a build from before 2026-10-02" and applied on its
  // presence alone. It proves nothing — treated like a sha that does not
  // match: not applied, the pair cleared.
  it("🔑 an EMPTY marker proves nothing: the staged file is NOT applied, the pair is cleared", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "RUNNING CODE",
        [FILES.main.tmp]: "NEW CODE",
        [FILES.main.marker]: "",
      });
      const r = captureReload();
      const out = await runSelfUpdateBootloader({
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        computeSha: calculateGitBlobSHA,
      });
      expect(out.action).toBe("no-pending");
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe("RUNNING CODE");
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.tmp}`)).toBe(false);
      expect(await f.adapter.exists(`${f.pluginDir}/${FILES.main.marker}`)).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  it("a pair whose sha matches IS applied", async () => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "RUNNING CODE",
        [FILES.main.tmp]: "COMPLETE NEW CODE",
        [FILES.main.marker]: await shaOf("COMPLETE NEW CODE"),
      });
      const r = captureReload();
      const out = await runSelfUpdateBootloader({
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        computeSha: calculateGitBlobSHA,
      });
      expect(out.action).toBe("applied");
      expect(await f.adapter.read(`${f.pluginDir}/${FILES.main.final}`)).toBe(
        "COMPLETE NEW CODE",
      );
    } finally {
      f.cleanup();
    }
  });

  it("an EMPTY marker still applies — that is what a previous build wrote", async () => {
    // Back-compat, and it costs nothing to state: a build from before
    // this change staged a pair with a contentless marker, and dropping
    // such an update would strand it for no reason.
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, {
        [FILES.main.final]: "RUNNING CODE",
        [FILES.main.tmp]: "NEW CODE",
        [FILES.main.marker]: await shaOf("NEW CODE"),
      });
      const r = captureReload();
      const out = await runSelfUpdateBootloader({
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        computeSha: calculateGitBlobSHA,
      });
      expect(out.action).toBe("applied");
    } finally {
      f.cleanup();
    }
  });
});

// Owner, 2026-10-05: the plugin-updated toasts name the NEW version — the
// same rule as for other plugins (main.ts pluginUpdatedText).
describe("the bootloader's toast names the new version", () => {
  const run = async (files: Record<string, string>, fromVersion?: string) => {
    const f = makeFixture();
    try {
      await setup(f.adapter, f.pluginDir, files);
      const r = captureReload();
      const notices: string[] = [];
      await runSelfUpdateBootloader({
        computeSha: calculateGitBlobSHA,
        adapter: f.adapter,
        pluginDir: f.pluginDir,
        pluginLabel: "git-easy-sync",
        fromVersion,
        reloadPlugin: r.reloadPlugin,
        scheduleReload: r.scheduleReload,
        notice: (msg) => notices.push(msg),
      });
      return notices;
    } finally {
      f.cleanup();
    }
  };

  it("🔑 a staged manifest with a new version → \"updated to <new>\"", async () => {
    const notices = await run(
      {
        [FILES.main.final]: "old-main",
        [FILES.main.tmp]: "new-main",
        [FILES.main.marker]: await shaOf("new-main"),
        [FILES.manifest.final]: '{"version":"2.0.2"}',
        [FILES.manifest.tmp]: '{"version":"2.0.3"}',
        [FILES.manifest.marker]: await shaOf('{"version":"2.0.3"}'),
      },
      "2.0.2",
    );
    expect(notices).toEqual(['Plugin "git-easy-sync" updated to 2.0.3']);
  });

  it("same version on disk (a rebuild), or no running version known → plain \"updated\"", async () => {
    const files = {
      [FILES.main.final]: "old-main",
      [FILES.main.tmp]: "new-main",
      [FILES.main.marker]: await shaOf("new-main"),
      [FILES.manifest.final]: '{"version":"2.0.2-beta"}',
    };
    expect(await run(files, "2.0.2-beta")).toEqual(['Plugin "git-easy-sync" updated']);
    expect(await run(files, undefined)).toEqual(['Plugin "git-easy-sync" updated']);
  });
});
