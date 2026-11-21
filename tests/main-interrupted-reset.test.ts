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
