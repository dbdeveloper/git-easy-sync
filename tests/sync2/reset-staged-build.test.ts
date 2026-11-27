// A Reset throws the staged build of our own plugin away (chapter 6; owner,
// 2026-11-27, option б: "if we restore everything, we do it totally").
//
// The defect it closes (found 2026-11-25, reproduced on a seeded disk): a
// Sync brings a new build of this plugin; the drain only STAGES it
// (main.ges-tmp.js + its marker) and our own reload is planned a few seconds
// later. A Reset in those seconds wiped .runtime/ but left the stage. The
// reload's start installed it, recorded it, and the start after that wrote
// the baselines of the new files — sync state with no repository recorded,
// which the plugin reads as "Plugin data damaged", right after a Reset.
//
// Now: both Resets remove the stage right after writing their marker; the
// plugin stays on the build it runs, and a later Sync brings the newer one
// by the version rule (tests/sync2/drain.test.ts, "after a Reset").
//
// The stage here is made by the drain's own stageSelfUpdate, and the first
// test proves the bootloader WOULD install it — so "nothing installed" below
// is the Reset's doing, not a seed the bootloader rejects anyway.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { setMockPlatform, Vault } from "../../mock-obsidian";
import { calculateGitBlobSHA } from "../../src/utils";
import { makeVaultFileReader } from "../../src/sync2/vault-file-reader";
import {
  discardStagedSelfUpdate,
  hasStagedSelfUpdate,
  runSelfUpdateBootloader,
} from "../../src/sync2/plugin-update-bootloader";
import {
  KEEP_SETTINGS_RESET_MARKER_NAME,
  RESET_MARKER_NAME,
  resetRuntimeState,
} from "../../src/sync2/reset";
import {
  SELF_UPDATE_APPLIED_MARKER,
  settleSelfUpdateBaselines,
} from "../../src/sync2/self-update-applied";

const ID = "git-easy-sync";
const PD = `.obsidian/plugins/${ID}`;
const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const RUNNING = {
  "main.js": "RUNNING CODE",
  "manifest.json": JSON.stringify({ id: ID, version: "1.0.0" }),
  "styles.css": ".old {}",
};
const NEW = {
  "main.js": "NEW CODE",
  "manifest.json": JSON.stringify({ id: ID, version: "2.0.0" }),
  "styles.css": ".new {}",
};

describe.each(["desktop", "mobile"] as const)("🔑 a Reset throws the staged build of our plugin away (%s)", (platform) => {
  let root = "";
  let vault: Vault;
  const abs = (p: string) => path.join(root, p);
  const live = (f: keyof typeof RUNNING) => fs.readFileSync(abs(`${PD}/${f}`), "utf8");
  // Every staged file and every marker of a staged file, by name.
  const stageLeft = () => fs.readdirSync(abs(PD)).filter((n) => n.includes("ges-tmp")).sort();

  const stage = async (files: Array<keyof typeof NEW> = ["main.js", "manifest.json", "styles.css"]) => {
    const reader = makeVaultFileReader({ vault: vault as never, selfPluginId: ID, computeSha: calculateGitBlobSHA });
    for (const f of files) await reader.stageSelfUpdate(`${PD}/${f}`, enc(NEW[f]));
  };
  const bootloader = () =>
    runSelfUpdateBootloader({
      adapter: vault.adapter as never,
      pluginDir: PD,
      computeSha: calculateGitBlobSHA,
      reloadPlugin: () => {},
      scheduleReload: () => {},
      log: () => {},
    });
  const resetDeps = (running = false) => ({
    vault: vault as never,
    selfPluginId: ID,
    cancelDrain: () => {},
    isDrainRunning: () => running,
    reinitStores: async () => {},
  });

  beforeEach(() => {
    setMockPlatform(platform);
    root = fs.mkdtempSync(path.join(os.tmpdir(), "reset-staged-"));
    vault = new Vault(root);
    fs.mkdirSync(abs(`${PD}/.runtime`), { recursive: true });
    for (const [f, c] of Object.entries(RUNNING)) fs.writeFileSync(abs(`${PD}/${f}`), c);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    setMockPlatform("desktop");
  });

  it("the seed is a real stage: with no Reset the next start installs it", async () => {
    await stage();
    expect(await hasStagedSelfUpdate(vault.adapter as never, PD)).toBe(true);
    const r = await bootloader();
    expect(r.action).toBe("applied");
    expect(live("main.js")).toBe(NEW["main.js"]);
    expect(fs.existsSync(abs(`${PD}/.runtime/${SELF_UPDATE_APPLIED_MARKER}`))).toBe(true);
  });

  it.each([
    ["the full Reset", false],
    ["the window's Reset, which keeps the settings", true],
  ] as const)("🔑 %s: the stage is gone, the next start installs nothing, nothing is settled", async (_name, keepSettings) => {
    await stage();
    expect(await resetRuntimeState(resetDeps(), { keepSettings, pollMs: 1 })).toBe("done");
    expect(stageLeft()).toEqual([]);
    expect(await hasStagedSelfUpdate(vault.adapter as never, PD)).toBe(false);

    // The planned reload's start: the bootloader finds nothing.
    expect((await bootloader()).action).toBe("no-pending");
    for (const f of Object.keys(RUNNING) as Array<keyof typeof RUNNING>) expect(live(f), f).toBe(RUNNING[f]);
    expect(fs.existsSync(abs(`${PD}/.runtime/${SELF_UPDATE_APPLIED_MARKER}`))).toBe(false);

    // The start after it writes no baseline: nothing to read as "damaged".
    const written: unknown[] = [];
    const settled = await settleSelfUpdateBaselines({
      adapter: vault.adapter as never,
      pluginDir: PD,
      computeSha: calculateGitBlobSHA,
      baselines: { setMany: async (e) => void written.push(...e) },
    });
    expect(settled).toEqual([]);
    expect(written).toEqual([]);
  });

  it("🔑 the stage goes AFTER the Reset's marker and before .runtime/ is wiped", async () => {
    await stage();
    const order: string[] = [];
    const adapter = vault.adapter;
    const realRemove = adapter.remove.bind(adapter);
    adapter.remove = async (p: string) => {
      if (p.includes("ges-tmp")) {
        order.push(fs.existsSync(abs(`${PD}/${RESET_MARKER_NAME}`)) ? "stage removed, marker present" : "stage removed, NO marker");
      }
      return realRemove(p);
    };
    const realRmdir = adapter.rmdir.bind(adapter);
    adapter.rmdir = async (p: string, recursive: boolean) => {
      if (p.endsWith("/.runtime")) order.push(".runtime wiped");
      return realRmdir(p, recursive);
    };
    // mock-obsidian's `get adapter()` returns a new object per read: pin this one.
    const pinned = new Proxy(vault, { get: (t, k, r) => (k === "adapter" ? adapter : Reflect.get(t, k, r)) });
    await resetRuntimeState({ ...resetDeps(), vault: pinned as never }, { pollMs: 1 });
    expect(order.length).toBeGreaterThan(1);
    expect(new Set(order.slice(0, -1))).toEqual(new Set(["stage removed, marker present"]));
    expect(order[order.length - 1]).toBe(".runtime wiped");
  });

  it("a Reset that gives up (a sync that does not stop) leaves the stage alone", async () => {
    await stage();
    const r = await resetRuntimeState(resetDeps(true), { drainWaitMs: 20, pollMs: 5 });
    expect(r).toBe("drain-stuck");
    expect(await hasStagedSelfUpdate(vault.adapter as never, PD)).toBe(true);
    expect(fs.existsSync(abs(`${PD}/${RESET_MARKER_NAME}`))).toBe(false);
    expect(fs.existsSync(abs(`${PD}/${KEEP_SETTINGS_RESET_MARKER_NAME}`))).toBe(false);
  });

  describe("discardStagedSelfUpdate", () => {
    it("removes every staged file and every marker; the running files and a backup stay", async () => {
      await stage();
      fs.writeFileSync(abs(`${PD}/main.ges-bak.js`), RUNNING["main.js"]); // an apply's scaffolding — not the stage's
      await discardStagedSelfUpdate(vault.adapter as never, PD);
      expect(stageLeft()).toEqual([]);
      expect(fs.existsSync(abs(`${PD}/main.ges-bak.js`))).toBe(true);
      for (const f of Object.keys(RUNNING) as Array<keyof typeof RUNNING>) expect(live(f), f).toBe(RUNNING[f]);
    });

    it("nothing staged → nothing to do", async () => {
      await discardStagedSelfUpdate(vault.adapter as never, PD);
      expect(stageLeft()).toEqual([]);
    });

    // A staged file without its marker is never installed (bootloader case C).
    it("🔑 all markers go before any staged file", async () => {
      await stage();
      const removed: string[] = [];
      const adapter = vault.adapter;
      const realRemove = adapter.remove.bind(adapter);
      adapter.remove = async (p: string) => {
        removed.push(path.basename(p));
        return realRemove(p);
      };
      await discardStagedSelfUpdate(adapter as never, PD);
      const lastMarker = Math.max(...removed.map((n, i) => (n.startsWith(".") ? i : -1)));
      const firstFile = removed.findIndex((n) => !n.startsWith("."));
      expect(removed).toHaveLength(6);
      expect(lastMarker).toBeLessThan(firstFile);
    });

    it("🔑 a removal that fails does not stop the others, and the failure is reported", async () => {
      await stage();
      const adapter = vault.adapter;
      const realRemove = adapter.remove.bind(adapter);
      adapter.remove = async (p: string) => {
        if (p.endsWith(".main.js.ges-tmp.")) throw new Error("disk says no");
        return realRemove(p);
      };
      await expect(discardStagedSelfUpdate(adapter as never, PD)).rejects.toThrow("disk says no");
      // main.js's marker stayed, but its staged file is gone: no pair is left whole.
      expect(stageLeft()).toEqual([".main.js.ges-tmp."]);
      expect(await hasStagedSelfUpdate(vault.adapter as never, PD)).toBe(false);
    });
  });

  describe("hasStagedSelfUpdate", () => {
    it("a staged file without its marker, or a marker without its file, is not a build", async () => {
      fs.writeFileSync(abs(`${PD}/main.ges-tmp.js`), "half");
      expect(await hasStagedSelfUpdate(vault.adapter as never, PD)).toBe(false);
      fs.rmSync(abs(`${PD}/main.ges-tmp.js`));
      fs.writeFileSync(abs(`${PD}/.styles.css.ges-tmp.`), "sha");
      expect(await hasStagedSelfUpdate(vault.adapter as never, PD)).toBe(false);
    });

    it("one whole pair is enough", async () => {
      await stage(["styles.css"]);
      expect(await hasStagedSelfUpdate(vault.adapter as never, PD)).toBe(true);
    });
  });
});
