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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiffPanelView } from "../src/diff2/diff-panel-view";
import { trackEditorWindow } from "../src/diff2/recovery-dialog";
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

// Owner, 2026-11-21: ANY Reset — the Settings one and the "Repository
// settings changed" window's — closes every diff editor (conflict, History,
// any origin) and every History list, without saving: .runtime/ goes, and
// with it their autosave sessions, the History caches and the conflict
// ledger. An editor in the middle of its own [←] is let finish — the wipe
// waits for it — and is closed after, if it is still open.
describe("🔑 every Reset closes the diff editors and the History lists", () => {
  let dir: string;
  let p: any;
  let leaves: Record<string, Array<{ detached: boolean; beforeWipe: boolean; committing: boolean; detachedWhileCommitting: boolean; aborted: boolean; detach(): void; view: unknown }>>;
  const runtimeExists = () => fs.existsSync(path.join(dir, ".obsidian/plugins/git-easy-sync/.runtime"));
  const leaf = (committing = false) => {
    const l = {
      detached: false,
      beforeWipe: false,
      committing,
      detachedWhileCommitting: false,
      detach() {
        l.detached = true;
        l.beforeWipe = runtimeExists();
        if (l.committing) l.detachedWhileCommitting = true;
      },
      aborted: false,
      // `committing` here = the [←]'s few milliseconds of writing the vault.
      view: { isWritingVault: () => l.committing, abortForReset: () => void (l.aborted = true) },
    };
    return l;
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "main-reset-tabs-"));
    fs.mkdirSync(path.join(dir, ".obsidian/plugins/git-easy-sync/.runtime"), { recursive: true });
    leaves = {
      "diff2-editor-view": [leaf(), leaf()],
      "diff2-history-view": [leaf()],
      "diff2-panel-view": [leaf()],
    };
    p = Object.create(GitHubSyncPlugin.prototype);
    p.app = {
      vault: new Vault(dir),
      workspace: { getLeavesOfType: (t: string) => (leaves[t] ?? []).filter((l) => !l.detached) },
    };
    p.logger = { info() {}, warn() {}, error() {} };
    p.settings = { ...DEFAULT_SETTINGS, githubToken: "t" };
    p.saveData = async () => {};
    p.sync2Manager = {
      cancelDrain: () => {},
      isDrainRunning: () => false,
      holdForReset: () => {},
      releaseResetHold: () => {},
      isIdleForReset: () => true,
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  for (const which of ["resetPluginState", "resetKeepingSettings"] as const) {
    // Advisor review: the tabs closed BEFORE the Reset was certain; a sync
    // that did not stop left nothing wiped but every tab gone.
    it(`${which}: a sync that does not stop in time → nothing wiped, NO tab closed`, async () => {
      vi.useFakeTimers();
      try {
        p.sync2Manager.isIdleForReset = () => false;
        const run = p[which]();
        await vi.advanceTimersByTimeAsync(61_000);
        await run;
      } finally {
        vi.useRealTimers();
      }
      expect(leaves["diff2-editor-view"].some((l) => l.detached)).toBe(false);
      expect(leaves["diff2-history-view"].some((l) => l.detached)).toBe(false);
    });

    // tracked → synthetic shows at once: the analyzer's signature does not
    // change on it, so the open panel is told explicitly.
    it(`${which}: an open Diff Panel re-reads its conflicts`, async () => {
      const panel = Object.create(DiffPanelView.prototype) as { refreshConflicts: () => Promise<void> };
      let refreshed = 0;
      panel.refreshConflicts = async () => void (refreshed += 1);
      leaves["diff2-panel-view"][0].view = panel;
      await p[which]();
      expect(refreshed).toBe(1);
    });

    it(`${which}: every editor and History list closes; the Diff Panel stays`, async () => {
      await p[which]();
      expect(leaves["diff2-editor-view"].every((l) => l.detached)).toBe(true);
      expect(leaves["diff2-history-view"].every((l) => l.detached)).toBe(true);
      // Closed BEFORE the wipe: whatever a closing editor still writes lands
      // in a folder that exists, and goes with it.
      expect(leaves["diff2-editor-view"].every((l) => l.beforeWipe)).toBe(true);
      expect(leaves["diff2-panel-view"][0].detached).toBe(false);
    });

    // Owner, 2026-11-22: "a tsunami". The ONE thing a Reset lets finish is a
    // [←] already writing the vault (milliseconds): the wipe waits for it,
    // then that editor is killed and closed too.
    it(`${which}: an editor writing the vault is let finish — the wipe waits, then it is killed and closed`, async () => {
      const busy = leaf(true);
      leaves["diff2-editor-view"].push(busy);
      let wipedWhileWriting: boolean | null = null;
      setTimeout(() => {
        wipedWhileWriting = !runtimeExists();
        busy.committing = false;
      }, 60);
      await p[which]();
      await new Promise((r) => setTimeout(r, 80));
      expect(wipedWhileWriting).toBe(false);
      expect(busy.detachedWhileCommitting, "never closed in the middle of its write").toBe(false);
      expect(busy.aborted && busy.detached).toBe(true);
    });

    it(`${which}: every window an editor opened closes (a closed one means "do nothing")`, async () => {
      let closed = 0;
      const untrack = trackEditorWindow({ close: () => void (closed += 1) });
      await p[which]();
      untrack();
      expect(closed).toBe(1);
    });

    // Anything else an editor is doing — waiting in one of its windows,
    // preparing its [←] — is not waited for: killed at the moment of quiet.
    it(`${which}: every other editor is killed at once — told first (abortForReset), then closed`, async () => {
      await p[which]();
      for (const l of leaves["diff2-editor-view"]) expect(l.aborted && l.detached).toBe(true);
    });
  }
});
