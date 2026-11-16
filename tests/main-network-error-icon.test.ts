// @vitest-environment happy-dom
// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-15: a sync that ended without a network turns the sync
// ribbon icon red; hovering says why and when; a click is an ordinary Sync,
// and once a sync gets through the icon returns to normal. The state comes
// from the `.sync_network_error` mark on disk, so it survives a restart.
// Same Object.create(prototype) harness as main-sync-icon-spin.test.ts.

import { describe, expect, it } from "vitest";
import GitHubSyncPlugin from "../src/main";

const RED = "git-easy-sync-ribbon-network-error";
const TOKEN_RED = "git-easy-sync-ribbon-token-expired";
const MARK = ".obsidian/plugins/git-easy-sync/.runtime/.sync_network_error";

function stubIcon() {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  return {
    classes,
    attrs,
    toggleClass(cls: string, on: boolean) {
      if (on) classes.add(cls);
      else classes.delete(cls);
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
    },
  };
}

interface Handle {
  app: unknown;
  syncRibbonIcon: unknown;
  tokenExpiredFlag: unknown;
  currentQueueDepth: number;
  syncFailure: unknown;
  networkErrorRepaint: (() => void) | null;
  refreshNetworkErrorUI(): Promise<void>;
}

function makePlugin(files: Map<string, string>, expired = false) {
  const p = Object.create(GitHubSyncPlugin.prototype) as unknown as Handle;
  const icon = stubIcon();
  p.app = {
    vault: {
      configDir: ".obsidian",
      adapter: {
        exists: async (path: string) => files.has(path),
        read: async (path: string) => files.get(path)!,
      },
    },
  };
  p.syncRibbonIcon = icon;
  p.tokenExpiredFlag = { isExpiredCached: () => expired };
  p.currentQueueDepth = 0;
  p.syncFailure = null;
  p.networkErrorRepaint = null;
  return { p, icon };
}

const at = new Date(2026, 10, 15, 10, 31).getTime();

describe("the sync icon after a sync without a network", () => {
  it("🔑 a mark on disk → the icon is red and the tooltip says why and when; Settings is told to repaint", async () => {
    const files = new Map([[MARK, JSON.stringify({ kind: "network", message: "Failed to fetch", at, retryAt: null })]]);
    const { p, icon } = makePlugin(files);
    let repaints = 0;
    p.networkErrorRepaint = () => repaints++;
    await p.refreshNetworkErrorUI();
    expect(icon.classes.has(RED)).toBe(true);
    expect(icon.attrs.get("aria-label")).toBe("Sync failed: no network (10:31). Click to try again");
    expect(p.syncFailure).toEqual({ kind: "network", at, retryAt: null, detail: "Failed to fetch" });
    expect(repaints).toBe(1);
  });

  it("🔑 the mark is gone (a sync got through) → the icon is normal again", async () => {
    const files = new Map([[MARK, JSON.stringify({ kind: "network", message: "Failed to fetch", at, retryAt: null })]]);
    const { p, icon } = makePlugin(files);
    await p.refreshNetworkErrorUI();
    files.delete(MARK);
    await p.refreshNetworkErrorUI();
    expect(icon.classes.has(RED)).toBe(false);
    expect(icon.attrs.get("aria-label")).toBe("Sync with GitHub");
    expect(p.syncFailure).toBeNull();
  });

  it("an expired token outranks it: token red, token tooltip", async () => {
    const files = new Map([[MARK, JSON.stringify({ kind: "network", message: "Failed to fetch", at, retryAt: null })]]);
    const { p, icon } = makePlugin(files, true);
    await p.refreshNetworkErrorUI();
    expect(icon.classes.has(TOKEN_RED)).toBe(true);
    expect(icon.classes.has(RED)).toBe(false);
    expect(icon.attrs.get("aria-label")).toBe("Token expired");
  });
});
