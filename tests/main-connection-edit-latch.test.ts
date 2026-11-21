// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-20/21: the token, owner, repository and branch fields RAISE
// a latch; leaving Settings LOWERS it; while it stands the timer and the
// start-up sync do not start (IntervalScheduler). A latch that sticks would
// kill automatic sync silently, so both ends are pinned here. Obsidian
// 1.14.5 runs the tab's hide() on every way the page closes — the modal
// closing, another tab, the phone's back, the pop-out window closing, quit
// (read from app.js) — and the latch lives in memory only, so a restart
// clears it too.

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import GitHubSyncPlugin from "../src/main";
import GitHubSyncSettingsTab from "../src/settings/tab";

describe("🔑 the connection-fields edit latch", () => {
  it("a field edit raises it", () => {
    const p = Object.create(GitHubSyncPlugin.prototype) as any;
    p.connectionSettingsBeingEdited = false;
    p.noteConnectionSettingEdited();
    expect(p.connectionSettingsBeingEdited).toBe(true);
  });

  it("leaving Settings (hide) lowers it and lets a deferred start-up sync run", () => {
    const plugin = Object.create(GitHubSyncPlugin.prototype) as any;
    plugin.settings = {};
    plugin.logger = null;
    plugin.connectionSettingsBeingEdited = true;
    let resumed = 0;
    plugin.intervalScheduler = { settingsEditEnded: async () => void (resumed += 1) };
    const tab = Object.create(GitHubSyncSettingsTab.prototype) as any;
    tab.plugin = plugin;
    tab.drainStatusTickTimer = null;
    tab.logSizeTimer = null;
    tab.hide();
    expect(plugin.connectionSettingsBeingEdited).toBe(false);
    expect(resumed).toBe(1);
  });

  // The tab's fields cannot be driven under mock-obsidian (its Setting does
  // not call addText's callback), so the wiring is read from the source:
  // each of the four handlers raises the latch right after it stores the
  // new value.
  it.each(["githubToken", "githubOwner", "githubRepo", "githubBranch"])(
    "the %s field's handler raises it",
    (field) => {
      const src = fs.readFileSync(path.join(__dirname, "../src/settings/tab.ts"), "utf8");
      const re = new RegExp(
        `this\\.plugin\\.settings\\.${field} = value\\.trim\\(\\);\\s*\\n\\s*this\\.plugin\\.noteConnectionSettingEdited\\(\\);`,
      );
      expect(src).toMatch(re);
    },
  );

  it("main.ts hands the latch to the scheduler", () => {
    const src = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
    expect(src).toMatch(/new IntervalScheduler\(\{[\s\S]*?settingsBeingEdited: \(\) => this\.connectionSettingsBeingEdited,[\s\S]*?\}\);/);
  });
});
