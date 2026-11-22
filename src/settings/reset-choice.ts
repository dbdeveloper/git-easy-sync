// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// The Settings Reset offers two ways (owner, 2026-11-23):
// - "all"      [Reset all data] — everything the plugin keeps, the token and
//              the repository settings included (resetPluginState);
// - "settings" [Reinit plugin using Settings] — only .runtime/; Settings
//              stay as they are, and the next sync rebuilds the data from
//              GitHub with them (resetKeepingSettings).
// Returns the words the person sees when it is over. "drain-stuck": a sync
// did not stop in time and nothing was changed.

export type ResetChoice = "all" | "settings";
export type ResetOutcome = "done" | "drain-stuck";

export async function runSettingsReset(
  plugin: {
    resetPluginState(): Promise<ResetOutcome>;
    resetKeepingSettings(): Promise<ResetOutcome>;
  },
  choice: ResetChoice,
): Promise<string> {
  const outcome =
    choice === "all" ? await plugin.resetPluginState() : await plugin.resetKeepingSettings();
  if (outcome === "drain-stuck") return "Reset aborted: a sync is still finishing. Try again in a moment.";
  return choice === "all"
    ? "Plugin reset complete. Re-enter your GitHub settings."
    : "Plugin reset complete. The next sync rebuilds its data from GitHub.";
}
