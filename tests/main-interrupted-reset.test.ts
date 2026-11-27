// @vitest-environment happy-dom
// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// A Reset interrupted between its marker and its end (the app killed, the
// battery gone) leaves `.reset-in-progress`. The very first thing onload
// does is finish that reset: wipe `.runtime/`, put the settings back to
// the defaults, save them, remove the marker. Found while writing chapter 6
// (2026-11-20): that block called resetSettingsInPlace() before
// loadSettings(), when `this.settings` does not exist yet — the throw was
// caught, the marker stayed, and EVERY later start wiped `.runtime/` again
// (the queue, the journal, the baselines, the ledger) while the settings
// were never reset.
//
// The instance comes from Object.create(prototype) (no constructor, as in
// project-main-ts-unit-testable). onload runs for real; whatever it does
// after the reset block needs an Obsidian this harness does not have, so
// its throw is ignored — the test asserts only what the reset block left.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import GitHubSyncPlugin from "../src/main";
import { Vault } from "../mock-obsidian";
import { DEFAULT_SETTINGS } from "../src/settings/settings";

const PLUGIN_DIR = ".obsidian/plugins/git-easy-sync";

describe("onload finishes an interrupted Reset", () => {
  let dir: string;
  let saved: unknown[];
  let p: any;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "main-interrupted-reset-"));
    fs.mkdirSync(path.join(dir, PLUGIN_DIR, ".runtime", "push-queue"), { recursive: true });
    fs.writeFileSync(path.join(dir, PLUGIN_DIR, ".runtime", "conflicts.json"), "{}");
    fs.writeFileSync(path.join(dir, PLUGIN_DIR, ".reset-in-progress"), "");
    saved = [];
    p = Object.create(GitHubSyncPlugin.prototype);
    p.app = { vault: new Vault(dir), workspace: { onLayoutReady: () => {} } };
    // data.json as the user left it before the Reset was cut off.
    p.loadData = async () => ({ ...DEFAULT_SETTINGS, githubToken: "secret", githubRepo: "notes" });
    p.saveData = async (d: unknown) => {
      saved.push(JSON.parse(JSON.stringify(d)));
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const runOnload = async (): Promise<void> => {
    try {
      await p.onload();
    } catch {
      // Steps after the reset block need a real Obsidian; not under test.
    }
  };

  it("🔑 the marker is removed, .runtime/ is wiped, and the saved settings are the defaults", async () => {
    await runOnload();
    expect(fs.existsSync(path.join(dir, PLUGIN_DIR, ".reset-in-progress"))).toBe(false);
    expect(fs.existsSync(path.join(dir, PLUGIN_DIR, ".runtime", "conflicts.json"))).toBe(false);
    const first = saved[0] as Record<string, unknown> | undefined;
    expect(first?.githubToken).toBe(DEFAULT_SETTINGS.githubToken);
    expect(first?.githubRepo).toBe(DEFAULT_SETTINGS.githubRepo);
  });

  it("🔑 a second start does not wipe .runtime/ again", async () => {
    await runOnload();
    // Work done after the reset: a new record appears.
    fs.mkdirSync(path.join(dir, PLUGIN_DIR, ".runtime"), { recursive: true });
    fs.writeFileSync(path.join(dir, PLUGIN_DIR, ".runtime", "conflicts.json"), '{"after":"reset"}');
    await runOnload();
    expect(fs.readFileSync(path.join(dir, PLUGIN_DIR, ".runtime", "conflicts.json"), "utf8")).toBe('{"after":"reset"}');
  });
});

// Owner, 2026-11-21: the window's Reset keeps the settings. Interrupted,
// it is finished at the next start the same way — .runtime/ wiped — and
// the token and the connection fields the person just typed stay.
describe("onload finishes an interrupted settings-keeping Reset", () => {
  let dir: string;
  let saved: unknown[];
  let p: any;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "main-interrupted-keep-"));
    fs.mkdirSync(path.join(dir, PLUGIN_DIR, ".runtime", "push-queue"), { recursive: true });
    fs.writeFileSync(path.join(dir, PLUGIN_DIR, ".runtime", "conflicts.json"), "{}");
    fs.writeFileSync(path.join(dir, PLUGIN_DIR, ".reset-keep-settings-in-progress"), "");
    saved = [];
    p = Object.create(GitHubSyncPlugin.prototype);
    p.app = { vault: new Vault(dir), workspace: { onLayoutReady: () => {} } };
    p.loadData = async () => ({ ...DEFAULT_SETTINGS, githubToken: "new-token", githubRepo: "new-repo" });
    p.saveData = async (d: unknown) => {
      saved.push(JSON.parse(JSON.stringify(d)));
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("🔑 .runtime/ wiped, marker gone, settings untouched", async () => {
    try {
      await p.onload();
    } catch {
      // Steps after the reset block need a real Obsidian; not under test.
    }
    expect(fs.existsSync(path.join(dir, PLUGIN_DIR, ".reset-keep-settings-in-progress"))).toBe(false);
    expect(fs.existsSync(path.join(dir, PLUGIN_DIR, ".runtime", "conflicts.json"))).toBe(false);
    for (const d of saved as Array<Record<string, unknown>>) {
      expect(d.githubToken).toBe("new-token");
      expect(d.githubRepo).toBe("new-repo");
    }
  });
});

// Owner, 2026-11-27 (chapter 6, option б): a Reset throws the staged build of
// our own plugin away. A Reset cut off before it finished leaves its marker;
// the start finishes it — the stage included — BEFORE the bootloader runs, so
// a build is never installed after a Reset, and never half of one: the Reset
// removes the markers first, so a cut can leave some files' pairs whole and
// others not. The stage is the drain's own (stageSelfUpdate); the first case
// proves the bootloader would install it.
describe("🔑 a Reset cut off leaves no build of ours to install", () => {
  const RUNNING: Record<string, string> = {
    "main.js": "RUNNING CODE",
    "manifest.json": JSON.stringify({ id: "git-easy-sync", version: "1.0.0" }),
    "styles.css": ".old {}",
  };
  const NEW: Record<string, string> = {
    "main.js": "NEW CODE",
    "manifest.json": JSON.stringify({ id: "git-easy-sync", version: "2.0.0" }),
    "styles.css": ".new {}",
  };
  let dir: string;
  let p: any;
  const abs = (rel: string) => path.join(dir, PLUGIN_DIR, rel);
  const stageLeft = () => fs.readdirSync(path.join(dir, PLUGIN_DIR)).filter((n) => n.includes("ges-tmp")).sort();

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "main-reset-stage-"));
    fs.mkdirSync(path.join(dir, PLUGIN_DIR, ".runtime"), { recursive: true });
    for (const [f, c] of Object.entries(RUNNING)) fs.writeFileSync(abs(f), c);
    p = Object.create(GitHubSyncPlugin.prototype);
    p.app = { vault: new Vault(dir), workspace: { onLayoutReady: () => {} } };
    p.loadData = async () => ({ ...DEFAULT_SETTINGS });
    p.saveData = async () => {};
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const stage = async (files: string[]) => {
    const { makeVaultFileReader } = await import("../src/sync2/vault-file-reader");
    const { calculateGitBlobSHA } = await import("../src/utils");
    const reader = makeVaultFileReader({ vault: p.app.vault, selfPluginId: "git-easy-sync", computeSha: calculateGitBlobSHA });
    for (const f of files) await reader.stageSelfUpdate(`${PLUGIN_DIR}/${f}`, new TextEncoder().encode(NEW[f]).buffer as ArrayBuffer);
  };
  const runOnload = async (): Promise<void> => {
    try {
      await p.onload();
    } catch {
      // Steps after the start-up recovery need a real Obsidian; not under test.
    }
  };
  const expectRunningBuild = () => {
    for (const f of Object.keys(RUNNING)) expect(fs.readFileSync(abs(f), "utf8"), f).toBe(RUNNING[f]);
    expect(stageLeft()).toEqual([]);
    expect(fs.existsSync(abs(".runtime/.self-update-applied"))).toBe(false);
  };

  it("the seed is a real stage: with no Reset marker the start installs it", async () => {
    await stage(["main.js", "manifest.json", "styles.css"]);
    await runOnload();
    expect(fs.readFileSync(abs("main.js"), "utf8")).toBe(NEW["main.js"]);
  });

  it.each([".reset-in-progress", ".reset-keep-settings-in-progress"])(
    "🔑 %s + the whole build staged → the start keeps the running build",
    async (marker) => {
      await stage(["main.js", "manifest.json", "styles.css"]);
      fs.writeFileSync(abs(marker), "");
      await runOnload();
      expectRunningBuild();
      expect(fs.existsSync(abs(marker))).toBe(false);
    },
  );

  it.each([".reset-in-progress", ".reset-keep-settings-in-progress"])(
    "🔑 %s + half a build (the Reset was cut after main.js's marker went) → nothing of it is installed",
    async (marker) => {
      await stage(["main.js", "manifest.json", "styles.css"]);
      fs.rmSync(abs(".main.js.ges-tmp."));
      fs.writeFileSync(abs(marker), "");
      await runOnload();
      expectRunningBuild();
    },
  );
});
