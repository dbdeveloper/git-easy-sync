// E2 — status-bar text + menu pure models (TODO §6–§7 / R2.7.3).

import { describe, it, expect } from "vitest";
import {
  CONFLICT_GLYPH,
  buildStatusMenu,
  diffTooltip,
  statusBarSuffix,
  statusMenuState,
  syncTooltip,
  syncRibbonTooltip,
  networkErrorCardText,
  type StatusMenuItem,
} from "../src/status-bar-model";

const text = (segs: { text: string }[]) => segs.map((s) => s.text).join("");

describe("statusBarSuffix — §6 text assembly", () => {
  it("0 batches, 0 conflicts → no suffix", () => {
    expect(statusBarSuffix(0, 0)).toEqual([]);
  });

  it("N batches, 0 conflicts → ' (↑ N)' with the arrow segment green", () => {
    const s = statusBarSuffix(3, 0);
    expect(text(s)).toBe(" (↑ 3)");
    expect(s.find((x) => x.text === "↑ 3")?.cls).toBe("up");
  });

  it("0 batches, M conflicts → ' (M ⁇)' with the conflict segment red", () => {
    const s = statusBarSuffix(0, 20);
    expect(text(s)).toBe(` (20 ${CONFLICT_GLYPH})`);
    expect(s.find((x) => x.text.includes(CONFLICT_GLYPH))?.cls).toBe("conflict");
  });

  it("N batches, M conflicts → ' (↑ N | M ⁇)' — space after the arrow, glyph", () => {
    const s = statusBarSuffix(3, 20);
    expect(text(s)).toBe(" (↑ 3 | 20 ⁇)");
    expect(s.find((x) => x.text === "↑ 3")?.cls).toBe("up");
    expect(s.find((x) => x.text === "20 ⁇")?.cls).toBe("conflict");
  });
});

describe("statusMenuState — precedence", () => {
  it("not configured → uninitialized (even if 'expired')", () => {
    expect(statusMenuState(false, false)).toBe("uninitialized");
    expect(statusMenuState(false, true)).toBe("uninitialized");
  });
  it("configured + expired → token-expired", () => {
    expect(statusMenuState(true, true)).toBe("token-expired");
  });
  it("configured + ok → normal", () => {
    expect(statusMenuState(true, false)).toBe("normal");
  });
});

describe("buildStatusMenu — §7 three states", () => {
  const keys = (items: StatusMenuItem[]) => items.map((i) => i.key);
  const labelOf = (items: StatusMenuItem[], key: string) =>
    items.find((i) => i.key === key)?.label;

  it("uninitialized → heading + Settings only", () => {
    const m = buildStatusMenu({
      state: "uninitialized",
      pluginName: "Git Easy Sync",
      queueDepth: 0,
      conflictCount: 0,
      hasActiveFile: true,
    });
    expect(keys(m)).toEqual([null, "settings"]);
    expect(m[0].label).toBe("Git Easy Sync: Uninitialized");
    expect(m[1].separatorBefore).toBe(true);
  });

  it("token-expired → heading + actions + Settings; first action + Settings get separators", () => {
    const m = buildStatusMenu({
      state: "token-expired",
      pluginName: "Git Easy Sync",
      queueDepth: 3,
      conflictCount: 2,
      hasActiveFile: true,
    });
    expect(keys(m)).toEqual([
      null,
      "sync-all",
      "commit-all",
      "commit-current",
      "pull-push",
      "open-diff",
      "open-history",
      "settings",
    ]);
    expect(m[0].label).toBe("Git Easy Sync: Token expired");
    expect(m.find((i) => i.key === "sync-all")?.separatorBefore).toBe(true);
    expect(m.find((i) => i.key === "settings")?.separatorBefore).toBe(true);
    // §35 — the two GitHub-network actions are greyed while the token is expired;
    // the local (Commit…) and UI actions stay live.
    expect(m.find((i) => i.key === "sync-all")?.disabled).toBe(true);
    expect(m.find((i) => i.key === "pull-push")?.disabled).toBe(true);
    expect(m.find((i) => i.key === "commit-all")?.disabled).toBeFalsy();
    expect(m.find((i) => i.key === "open-diff")?.disabled).toBeFalsy();
    expect(m.find((i) => i.key === "settings")?.disabled).toBeFalsy();
  });

  it("normal state keeps sync-all + pull-push enabled (§35 disable is expired-only)", () => {
    const m = buildStatusMenu({
      state: "normal",
      pluginName: "x",
      queueDepth: 3,
      conflictCount: 0,
      hasActiveFile: true,
    });
    expect(m.find((i) => i.key === "sync-all")?.disabled).toBeFalsy();
    expect(m.find((i) => i.key === "pull-push")?.disabled).toBeFalsy();
  });

  it("normal → actions + Settings, no heading, no leading separator", () => {
    const m = buildStatusMenu({
      state: "normal",
      pluginName: "Git Easy Sync",
      queueDepth: 0,
      conflictCount: 0,
      hasActiveFile: true,
    });
    expect(keys(m)).toEqual([
      "sync-all",
      "commit-all",
      "commit-current",
      "pull-push",
      "open-diff",
      "open-history",
      "settings",
    ]);
    expect(m.find((i) => i.key === "sync-all")?.separatorBefore).toBeFalsy();
  });

  it("pull-push label shows '(N)' only when N > 0", () => {
    const zero = buildStatusMenu({ state: "normal", pluginName: "x", queueDepth: 0, conflictCount: 0, hasActiveFile: true });
    expect(labelOf(zero, "pull-push")).toBe("Pull from repo and push stored commits");
    const some = buildStatusMenu({ state: "normal", pluginName: "x", queueDepth: 3, conflictCount: 0, hasActiveFile: true });
    expect(labelOf(some, "pull-push")).toBe("Pull from repo and push stored (3) commits");
  });

  it("open-diff label is conflict-count aware (singular/plural/none)", () => {
    const mk = (c: number) =>
      labelOf(buildStatusMenu({ state: "normal", pluginName: "x", queueDepth: 0, conflictCount: c, hasActiveFile: true }), "open-diff");
    expect(mk(0)).toBe("Open diff-panel");
    // Files in conflict, not conflict copies (owner, 2026-10-09).
    expect(mk(1)).toBe("Open diff-panel (1 file in conflict)");
    expect(mk(5)).toBe("Open diff-panel (5 files in conflict)");
  });

  it("7a.4 — open-history is greyed (disabled) exactly when there is no active file", () => {
    const item = (hasActiveFile: boolean) =>
      buildStatusMenu({ state: "normal", pluginName: "x", queueDepth: 0, conflictCount: 0, hasActiveFile })
        .find((i) => i.key === "open-history");
    expect(item(true)?.disabled).toBeFalsy();
    expect(item(false)?.disabled).toBe(true);
  });

  it("commit-current is greyed (disabled) exactly when there is no active file", () => {
    const item = (hasActiveFile: boolean) =>
      buildStatusMenu({ state: "normal", pluginName: "x", queueDepth: 0, conflictCount: 0, hasActiveFile })
        .find((i) => i.key === "commit-current");
    // present in both cases (never hidden) — only the disabled flag flips.
    expect(item(true)?.disabled).toBeFalsy();
    expect(item(false)?.disabled).toBe(true);
    // no active file also holds in the token-expired state.
    const expired = buildStatusMenu({ state: "token-expired", pluginName: "x", queueDepth: 0, conflictCount: 0, hasActiveFile: false })
      .find((i) => i.key === "commit-current");
    expect(expired?.disabled).toBe(true);
  });
});

describe("ribbon tooltips — §8 sync / §9 diff", () => {
  it("syncTooltip surfaces the commit count (singular/plural/none)", () => {
    expect(syncTooltip(0)).toBe("Sync with GitHub");
    expect(syncTooltip(1)).toBe("Sync (1 commit) with GitHub");
    expect(syncTooltip(3)).toBe("Sync (3 commits) with GitHub");
  });
  it("diffTooltip surfaces the open-conflict count (matches the menu suffix)", () => {
    expect(diffTooltip(0)).toBe("Diff-Panel");
    expect(diffTooltip(1)).toBe("Diff-Panel (1 file in conflict)");
    expect(diffTooltip(5)).toBe("Diff-Panel (5 files in conflict)");
  });
});

// Owner, 2026-11-15: a sync that could not reach GitHub turns the sync
// icon red; hovering explains why and when, clicking tries again. The
// same reason is in Settings → GitHub sync status, also after a restart.
describe("the sync icon's tooltip and the Settings line when a sync could not reach GitHub", () => {
  const at = new Date(2026, 10, 15, 10, 31, 7).getTime(); // local time
  const reset = new Date(2026, 10, 15, 11, 15).getTime();
  const tip = (failure: Parameters<typeof syncRibbonTooltip>[0]["failure"], tokenExpired = false) =>
    syncRibbonTooltip({ tokenExpired, failure, queueDepth: 3 });

  it("🔑 no network → reason, local time, what a click does", () => {
    expect(tip({ kind: "network", at, retryAt: null })).toBe("Sync failed: no network (10:31). Click to try again");
  });
  it("🔑 other devices syncing → wait a minute", () => {
    expect(tip({ kind: "busy", at, retryAt: null })).toBe(
      "Sync failed: other devices kept syncing at the same time (10:31). Try again in a minute",
    );
  });
  it("🔑 GitHub's request limit → when it resets, or 'later'", () => {
    expect(tip({ kind: "rate-limit", at, retryAt: reset })).toBe(
      "Sync failed: GitHub's request limit is used up (10:31). Try again after 11:15",
    );
    expect(tip({ kind: "rate-limit", at, retryAt: null })).toBe(
      "Sync failed: GitHub's request limit is used up (10:31). Try again later",
    );
  });
  it("🔑 unknown repository → names it, says where to look", () => {
    expect(tip({ kind: "unknown-repo", at, retryAt: null, detail: "me/my-vualt" })).toBe(
      'Sync failed: repository "me/my-vualt" not found (10:31). Check Settings',
    );
    expect(networkErrorCardText({ kind: "unknown-repo", at, retryAt: null, detail: "me/my-vualt" })).toBe(
      'Last sync failed: repository "me/my-vualt" was not found, or the token has no access to it (2026-11-15 10:31). Check the repository name and the token\'s access.',
    );
  });
  it("an expired token outranks all of them", () => {
    expect(tip({ kind: "network", at, retryAt: null }, true)).toBe("Token expired");
  });
  it("nothing wrong → the ordinary tooltip with the commit count", () => {
    expect(tip(null)).toBe(syncTooltip(3));
  });

  it("🔑 the Settings line for each reason", () => {
    expect(networkErrorCardText({ kind: "network", at, retryAt: null })).toBe(
      "Last sync failed: no network (2026-11-15 10:31). It clears with the next successful sync.",
    );
    expect(networkErrorCardText({ kind: "busy", at, retryAt: null })).toBe(
      "Last sync failed: other devices kept syncing at the same time (2026-11-15 10:31). It clears with the next successful sync.",
    );
    expect(networkErrorCardText({ kind: "rate-limit", at, retryAt: reset })).toBe(
      "Last sync failed: GitHub's request limit was used up (2026-11-15 10:31). It resets at 11:15.",
    );
    expect(networkErrorCardText({ kind: "rate-limit", at, retryAt: null })).toBe(
      "Last sync failed: GitHub's request limit was used up (2026-11-15 10:31). Try again later.",
    );
  });
});
