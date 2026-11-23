// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-23: the Settings Reset offers [Reset all data] (everything,
// the settings too) and [Reinit plugin using Settings] (only .runtime/).

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { runSettingsReset, type ResetOutcome } from "../src/settings/reset-choice";

const plugin = (outcome: ResetOutcome) => {
  const calls: string[] = [];
  return {
    calls,
    resetPluginState: async () => {
      calls.push("all");
      return outcome;
    },
    resetKeepingSettings: async () => {
      calls.push("settings");
      return outcome;
    },
  };
};

describe("🔑 the Settings Reset — two ways", () => {
  it("[Reset all data] → the full reset; re-enter the settings", async () => {
    const p = plugin("done");
    expect(await runSettingsReset(p, "all")).toBe("Plugin reset complete. Re-enter your GitHub settings.");
    expect(p.calls).toEqual(["all"]);
  });
  it("[Reinit plugin using Settings] → only .runtime/; the settings stay", async () => {
    const p = plugin("done");
    expect(await runSettingsReset(p, "settings")).toBe("Plugin reset complete. The next sync rebuilds its data from GitHub.");
    expect(p.calls).toEqual(["settings"]);
  });
  it.each(["all", "settings"] as const)("%s, a sync does not stop in time → nothing changed, said so", async (c) => {
    expect(await runSettingsReset(plugin("drain-stuck"), c)).toBe(
      "Reset aborted: a sync is still finishing. Try again in a moment.",
    );
  });
});

// The modal and its wiring need a real Obsidian; read from the source.
describe("🔑 the Settings Reset window", () => {
  const tab = fs.readFileSync(path.join(__dirname, "../src/settings/tab.ts"), "utf8");
  it("two buttons, in the owner's order, both behind the typed RESET", () => {
    expect(tab).toMatch(
      /const all = buttonRow\.createEl\("button", \{ text: "Reset all data", cls: "mod-warning" \}\);\s*const settings = buttonRow\.createEl\("button", \{ text: "Reinit plugin using Settings", cls: "mod-warning" \}\);/,
    );
    expect(tab).toMatch(/for \(const b of \[all, settings\]\) b\.disabled = inputEl\.value\.trim\(\) !== this\.phrase;/);
  });
  it("the button row is the other windows' one and wraps on a phone", () => {
    expect(tab).toMatch(/const buttonRow = contentEl\.createDiv\(\{ cls: "modal-button-container" \}\);\s*buttonRow\.style\.flexWrap = "wrap";/);
  });
  it("each button runs its own reset", () => {
    expect(tab).toMatch(/all\.addEventListener\("click", \(\) => this\.choose\("all"\)\);/);
    expect(tab).toMatch(/settings\.addEventListener\("click", \(\) => this\.choose\("settings"\)\);/);
    expect(tab).toMatch(/new Notice\(await runSettingsReset\(this\.plugin, choice\), 10000\);/);
  });
});
