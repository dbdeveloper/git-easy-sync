// @vitest-environment happy-dom
// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// H15 (owner, 2026-11-20, option b): the plugin's Reset must hand the
// manager's hold to the reset — hold, wait for idle, release — or the
// manager-level guarantee never reaches a real Reset. The two worst finds
// of this round sat in main.ts paths no test ran, so the wiring is pinned
// here. Object.create(prototype), as in project-main-ts-unit-testable.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import GitHubSyncPlugin from "../src/main";
import { Vault } from "../mock-obsidian";
import { DEFAULT_SETTINGS } from "../src/settings/settings";

describe("resetPluginState hands the manager's hold to the reset", () => {
  let dir: string;
  let calls: string[];
  let p: any;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "main-reset-hold-"));
    fs.mkdirSync(path.join(dir, ".obsidian/plugins/git-easy-sync/.runtime"), { recursive: true });
    calls = [];
    p = Object.create(GitHubSyncPlugin.prototype);
    p.app = { vault: new Vault(dir), workspace: { getLeavesOfType: () => [] } };
    p.logger = { info() {}, warn() {}, error() {} };
    p.settings = { ...DEFAULT_SETTINGS, githubToken: "t" };
    p.saveData = async () => {};
    p.sync2Manager = {
      cancelDrain: () => calls.push("cancelDrain"),
      isDrainRunning: () => false,
      holdForReset: () => calls.push("hold"),
      releaseResetHold: () => calls.push("release"),
      isIdleForReset: () => {
        calls.push("idle?");
        return true;
      },
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("🔑 hold → idle? → (wipe) → release, in that order", async () => {
    await p.resetPluginState().catch(() => {});
    const hold = calls.indexOf("hold");
    const idle = calls.indexOf("idle?");
    const release = calls.lastIndexOf("release");
    expect(hold).toBeGreaterThanOrEqual(0);
    expect(idle).toBeGreaterThan(hold);
    expect(release).toBeGreaterThan(idle);
  });
});

// Owner, 2026-11-21: the window's Reset — everything EXCEPT the settings.
// Same hold, same wipe, same in-memory re-init as the full Reset; the
// token and the connection fields stay exactly as the person typed them.
describe("resetKeepingSettings", () => {
  let dir: string;
  let p: any;
  let reinits: number;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "main-reset-keep-"));
    fs.mkdirSync(path.join(dir, ".obsidian/plugins/git-easy-sync/.runtime"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".obsidian/plugins/git-easy-sync/.runtime/conflicts.json"), "{}");
    reinits = 0;
    p = Object.create(GitHubSyncPlugin.prototype);
    p.app = { vault: new Vault(dir), workspace: { getLeavesOfType: () => [] } };
    p.logger = { info() {}, warn() {}, error() {} };
    p.settings = { ...DEFAULT_SETTINGS, githubToken: "new-token", githubRepo: "new-repo" };
    p.saveData = async () => {
      throw new Error("the settings must not be saved by this reset");
    };
    p.hotMeta = { load: async () => void (reinits += 1) };
    p.sync2Manager = {
      cancelDrain: () => {},
      isDrainRunning: () => false,
      holdForReset: () => {},
      releaseResetHold: () => {},
      isIdleForReset: () => true,
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("🔑 .runtime/ wiped, stores re-read, settings untouched", async () => {
    expect(await p.resetKeepingSettings()).toBe("done");
    expect(fs.existsSync(path.join(dir, ".obsidian/plugins/git-easy-sync/.runtime"))).toBe(false);
    expect(reinits).toBe(1);
    expect(p.settings.githubToken).toBe("new-token");
    expect(p.settings.githubRepo).toBe("new-repo");
  });
});
