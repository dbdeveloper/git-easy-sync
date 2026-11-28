// @vitest-environment happy-dom
//
// A Commit or Sync asked while OUR OWN reload is pending (chapter 6, two
// plugin copies; owner, 2026-11-27, option б). After a Sync brings a new
// build of this plugin, the plugin reloads itself ~3 s later; a Commit or
// Sync started in that window was torn down mid-run by the reload. Now it
// is not started: it is remembered in the window and the NEW copy runs it.
//   - nothing is shown when it is queued (owner, 1 б);
//   - automatic runs are queued too (owner, 2 б);
//   - however many were asked: ONE Commit, then ONE drain (owner, 3 а +
//     "10 commits and 10 syncs = one commit, then one drain");
//   - the reload may not happen (an incompatible build is kept back, or the
//     reload fails while this copy still runs): then the queue is released
//     and this copy runs it — otherwise every Commit and Sync would wait
//     for ever;
//   - switched off with no reload pending: nothing is carried.
//
// Harness: Object.create(GitHubSyncPlugin.prototype) — the real methods, no
// onload (see tests/main-pre-sync-gate.test.ts). The gates in front of a
// Sync are stubbed to "go"; the manager records what is started.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import GitHubSyncPlugin from "../src/main";
import { clearRecordedNotices, recordedNotices } from "../mock-obsidian";
import { claimCurrentCopy, retireThisCopy } from "../src/sync2/live-drains";
import manifest from "../manifest.json";

const KEYS = ["git-easy-sync.after-reload", "git-easy-sync.current-copy"];

type P = {
  selfReloadPending: boolean;
  sync(forceCommit?: boolean, opts?: { background?: boolean }): Promise<void>;
  backgroundDrain(): Promise<void>;
  commit(): Promise<void>;
  uploadOnly(): Promise<void>;
  commitFile(path?: string): Promise<void>;
  runQueuedAfterReload(): Promise<void>;
  reloadAffectedPlugins(ids: string[], selfNotBefore?: number): Promise<void>;
  onunload(): Promise<void>;
  [k: string]: unknown;
};

function plugin(opts: { pending: boolean; syncStartsWithCommit?: boolean }, proto: object = GitHubSyncPlugin.prototype) {
  const started: string[] = [];
  const p = Object.create(proto) as P;
  p.logger = { info() {}, warn() {}, error() {} };
  p.settings = { syncStartsWithCommit: opts.syncStartsWithCommit ?? true };
  p.selfReloadPending = opts.pending;
  // The gates in front of a Commit / Sync: all "go".
  p.connectionGate = async () => true;
  p.isConfigured = () => true;
  p.gateOnTokenExpired = () => false;
  p.confirmPendingConflictsBeforeSync = async () => true;
  p.gitignoreGate = async () => true;
  p.learnGitIdentityOnce = async () => {};
  p.activeFilePath = () => "active.md";
  p.cleanupMigratedGitignoresOnRemote = async () => {};
  p.copySettingsAfterSuccessfulSync = async () => {};
  p.sync2Manager = {
    isSyncBusy: () => false,
    getDrainStatus: () => ({ state: "idle" }),
    wasLastDrainCancelled: () => false,
    wasLastDrainFailed: () => false,
    recordDrainError: (err: unknown) => {
      throw err; // a harness gap must fail loudly, not hide behind a Notice
    },
    syncAll: async () => void started.push("commit+drain"),
    resumeQueue: async () => void started.push("drain"),
    commitOnly: async () => void started.push("commit"),
    commitFile: async (path: string) => {
      started.push(`commit ${path}`);
      return { kind: "committed", count: 1 };
    },
  };
  return { p, started };
}

const asked = (p: P): Array<[string, () => Promise<void>]> => [
  ["Sync", () => p.sync()],
  ["Sync with commit forced", () => p.sync(true)],
  ["the automatic Sync", () => p.sync(false, { background: true })],
  ["the automatic drain", () => p.backgroundDrain()],
  ["Commit", () => p.commit()],
  ["drain only (upload)", () => p.uploadOnly()],
  ["commit the active file", () => p.commitFile()],
];

describe("🔑 a Commit or Sync asked while our own reload is pending runs in the new copy", () => {
  beforeEach(() => clearRecordedNotices());
  afterEach(() => {
    for (const k of KEYS) delete (globalThis as Record<symbol, unknown>)[Symbol.for(k)];
    // A test may have retired this graph's copy; the next test starts with
    // it current again (a claimed copy stays claimed for the module's life).
    claimCurrentCopy();
  });

  it.each([0, 1, 2, 3, 4, 5, 6])("entry %i: not started, nothing shown — and the new copy runs it", async (i) => {
    const old = plugin({ pending: true });
    const [name, ask] = asked(old.p)[i];
    await ask();
    expect(old.started, name).toEqual([]);
    expect(recordedNotices, name).toEqual([]);
    const fresh = plugin({ pending: false });
    await fresh.p.runQueuedAfterReload();
    expect(fresh.started.length, name).toBeGreaterThan(0);
  });

  it("10 Commits and 10 Syncs = one Commit, then one drain — and only once", async () => {
    const old = plugin({ pending: true });
    for (let i = 0; i < 10; i++) {
      await old.p.commit();
      await old.p.sync();
    }
    expect(old.started).toEqual([]);
    const fresh = plugin({ pending: false });
    await fresh.p.runQueuedAfterReload();
    expect(fresh.started).toEqual(["commit+drain"]);
    await fresh.p.runQueuedAfterReload();
    expect(fresh.started).toEqual(["commit+drain"]);
  });

  it.each([
    ["Commit only", (p: P) => p.commit(), ["commit"]],
    ["drain only", (p: P) => p.uploadOnly(), ["drain"]],
    ["the automatic drain", (p: P) => p.backgroundDrain(), ["drain"]],
    ["Sync with 'Sync starts with commit' on", (p: P) => p.sync(), ["commit+drain"]],
    ["the active file, then a drain", async (p: P) => {
      await p.commitFile();
      await p.uploadOnly();
    }, ["commit active.md", "drain"]],
    ["the active file and a full Commit: the full Commit covers it", async (p: P) => {
      await p.commitFile();
      await p.commit();
    }, ["commit"]],
  ] as const)("%s → %j", async (_name, ask, expected) => {
    const old = plugin({ pending: true });
    await ask(old.p);
    const fresh = plugin({ pending: false });
    await fresh.p.runQueuedAfterReload();
    expect(fresh.started).toEqual(expected);
  });

  it("Commit, then Sync with 'Sync starts with commit' OFF → one Commit, then one drain", async () => {
    const old = plugin({ pending: true, syncStartsWithCommit: false });
    await old.p.commit();
    await old.p.sync();
    const fresh = plugin({ pending: false, syncStartsWithCommit: false });
    await fresh.p.runQueuedAfterReload();
    expect(fresh.started).toEqual(["commit+drain"]);
  });

  it("nothing pending → a Commit runs at once, nothing is queued", async () => {
    const now = plugin({ pending: false });
    await now.p.commit();
    expect(now.started).toEqual(["commit"]);
    const fresh = plugin({ pending: false });
    await fresh.p.runQueuedAfterReload();
    expect(fresh.started).toEqual([]);
  });

  describe("the reload does not happen", () => {
    const appWith = (pm: Record<string, unknown>) => ({
      plugins: { enabledPlugins: new Set([manifest.id]), plugins: {}, ...pm },
      vault: { configDir: ".obsidian" },
    });

    it("🔑 an incompatible build is kept back: the queue is released and THIS copy runs it", async () => {
      const old = plugin({ pending: true });
      await old.p.commit();
      old.p.app = appWith({ disablePlugin: async () => {}, enablePlugin: async () => true });
      old.p.readPluginManifest = async () => null; // skip: "manifest.json not readable"
      await old.p.reloadAffectedPlugins([manifest.id], 0);
      expect(old.p.selfReloadPending).toBe(false);
      expect(old.started).toEqual(["commit"]);
      // And a Commit asked now runs at once.
      await old.p.commit();
      expect(old.started).toEqual(["commit", "commit"]);
    });

    it("🔑 the reload failed while this copy still runs: released and run here", async () => {
      const old = plugin({ pending: true });
      await old.p.uploadOnly();
      old.p.app = appWith({
        disablePlugin: async () => {
          throw new Error("disable failed");
        },
        enablePlugin: async () => true,
      });
      old.p.readPluginManifest = async () => "{}";
      await old.p.reloadAffectedPlugins([manifest.id], 0);
      expect(old.p.selfReloadPending).toBe(false);
      expect(old.started).toEqual(["drain"]);
    });

    it("🔑 the reload failed AFTER this copy was switched off: nothing runs here, the queue waits for the next copy", async () => {
      claimCurrentCopy();
      const old = plugin({ pending: true });
      await old.p.commit();
      old.p.app = appWith({
        disablePlugin: async () => retireThisCopy(), // the disable ran our onunload
        enablePlugin: async () => false,
      });
      old.p.readPluginManifest = async () => "{}";
      await old.p.reloadAffectedPlugins([manifest.id], 0);
      expect(old.started).toEqual([]);
      claimCurrentCopy(); // the next copy starts (the same code: this test's module graph)
      const next = plugin({ pending: false });
      await next.p.runQueuedAfterReload();
      expect(next.started).toEqual(["commit"]);
    });
  });

  it("switched off with NO reload pending: nothing is carried to a later copy", async () => {
    const old = plugin({ pending: true });
    await old.p.commit();
    old.p.selfReloadPending = false; // e.g. released, then the person disables the plugin
    old.p.onunload = GitHubSyncPlugin.prototype.onunload;
    old.p.app = { workspace: { getLeavesOfType: () => [] }, vault: { adapter: {}, configDir: ".obsidian" } };
    old.p.clearSyncNotice = () => {};
    old.p.saveDiff2Layout = async () => {};
    await old.p.onunload().catch(() => {});
    const fresh = plugin({ pending: false });
    await fresh.p.runQueuedAfterReload();
    expect(fresh.started).toEqual([]);
  });
});

// The new copy runs the queue once it is ready: in the layout-ready
// callback (it fires at once on a reload, the workspace being ready), after
// initSync2 and before the startup-sync timer.
describe("🔑 pin: the new copy runs the queue once it is ready", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const main = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
  it("onLayoutReady → runQueuedAfterReload, after initSync2, before the startup-sync timer", () => {
    const onload = main.slice(main.indexOf("async onload(): Promise<void> {"));
    const init = onload.indexOf("await this.initSync2();");
    const ready = onload.indexOf("this.app.workspace.onLayoutReady(() => {");
    const run = onload.indexOf("void this.runQueuedAfterReload();");
    const timer = onload.indexOf("this.startupSyncTimer = window.setTimeout(");
    expect(init).toBeGreaterThan(0);
    expect(ready).toBeGreaterThan(init);
    expect(run).toBeGreaterThan(ready);
    expect(timer).toBeGreaterThan(run);
  });
});

// The OLD copy's timers (chapter 6, two plugin copies; owner, 2026-11-27).
// The plugin schedules its reload a few seconds after a Sync; if the person
// switches the plugin off inside that window, the old copy's timer used to
// fire anyway: disable + enable of our own id switched the plugin back ON,
// and other plugins were reloaded by a copy that no longer existed.
describe("🔑 a switched-off copy's reload timer does nothing", () => {
  afterEach(() => {
    for (const k of KEYS) delete (globalThis as Record<symbol, unknown>)[Symbol.for(k)];
    claimCurrentCopy();
  });

  const tornDown = (calls: string[]) => {
    const { p } = plugin({ pending: false });
    p.app = {
      plugins: {
        enabledPlugins: new Set([manifest.id, "other-plugin"]),
        plugins: {},
        disablePlugin: async (id: string) => void calls.push(`disable ${id}`),
        enablePlugin: async (id: string) => {
          calls.push(`enable ${id}`);
          return true;
        },
      },
      workspace: { getLeavesOfType: () => [] },
      vault: { configDir: ".obsidian", adapter: { exists: async () => true, read: async () => "{}" } },
    };
    p.clearSyncNotice = () => {};
    p.saveDiff2Layout = async () => {};
    return p;
  };

  it.each([
    ["our own id", [manifest.id]],
    ["another plugin and our own id", ["other-plugin", manifest.id]],
  ] as const)("%s: switched off inside the window → no disable, no enable, the queue dropped", async (_n, ids) => {
    vi.useFakeTimers();
    try {
      claimCurrentCopy();
      const calls: string[] = [];
      const p = tornDown(calls);
      (p as unknown as { handlePluginsAffectedReload(ids: string[]): void }).handlePluginsAffectedReload([...ids]);
      expect(p.selfReloadPending).toBe(true);
      await p.commit(); // asked in the window → queued
      await p.onunload().catch(() => {}); // the person switches the plugin off
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toEqual([]);
      const next = plugin({ pending: false });
      claimCurrentCopy(); // enabled again later: a new copy
      await next.p.runQueuedAfterReload();
      expect(next.started).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("our own reload still works: the timer fires in the current copy, disable + enable, the queue crosses", async () => {
    vi.useFakeTimers();
    try {
      claimCurrentCopy();
      const calls: string[] = [];
      const p = tornDown(calls);
      // disablePlugin(our id) runs our onunload, as Obsidian does.
      (p.app as { plugins: { disablePlugin: (id: string) => Promise<void> } }).plugins.disablePlugin = async (id: string) => {
        calls.push(`disable ${id}`);
        await p.onunload().catch(() => {});
      };
      (p as unknown as { handlePluginsAffectedReload(ids: string[]): void }).handlePluginsAffectedReload([manifest.id]);
      await p.commit();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toEqual([`disable ${manifest.id}`, `enable ${manifest.id}`]);
      claimCurrentCopy(); // the new copy
      const next = plugin({ pending: false });
      await next.p.runQueuedAfterReload();
      expect(next.started).toEqual(["commit"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The REAL self-update path has three copies, not two (advisor, 2026-11-27):
// the old copy reloads; Obsidian loads main.js again — still the OLD build,
// the new one is only staged — and that copy's onload stops at the
// bootloader, which applies the stage and reloads once more; only then does
// the new build start. The queue must cross BOTH reloads. Each copy here is
// its own module graph, so the lock is real too.
describe("🔑 our self-update: old copy → the old main.js again (stopped at the bootloader) → the new build", () => {
  afterEach(() => {
    for (const k of KEYS) delete (globalThis as Record<symbol, unknown>)[Symbol.for(k)];
    claimCurrentCopy();
  });

  async function mainCopy() {
    vi.resetModules();
    const main = await import("../src/main");
    const live = await import("../src/sync2/live-drains");
    return { proto: main.default.prototype as object, live };
  }
  const unloadable = (p: P, pm: Record<string, unknown>) => {
    p.app = {
      plugins: { enabledPlugins: new Set([manifest.id]), plugins: { [manifest.id]: {} }, ...pm },
      workspace: { getLeavesOfType: () => [] },
      vault: { configDir: ".obsidian", adapter: {} },
    };
    p.clearSyncNotice = () => {};
    p.saveDiff2Layout = async () => {};
    p.readPluginManifest = async () => "{}";
  };

  it("a Commit pressed while the reload was pending runs in the new build — once; both old copies are retired", async () => {
    const c1 = await mainCopy();
    const c2 = await mainCopy();
    const c3 = await mainCopy();
    c1.live.claimCurrentCopy();
    const one = plugin({ pending: true }, c1.proto);
    await one.p.commit(); // asked in the window → queued
    let newBuildStarted = false;
    unloadable(one.p, {
      // Obsidian's disable runs this copy's onunload…
      disablePlugin: async () => void (await one.p.onunload().catch(() => {})),
      // …and enable loads main.js again: still the OLD build. Its onload
      // claims, the bootloader applies the stage and reloads once more.
      enablePlugin: async () => {
        c2.live.claimCurrentCopy();
        const two = plugin({ pending: false }, c2.proto);
        unloadable(two.p, {
          disablePlugin: async () => void (await two.p.onunload().catch(() => {})),
          enablePlugin: async () => {
            c3.live.claimCurrentCopy(); // the new build's onload
            newBuildStarted = true;
            return true;
          },
        });
        (two.p as unknown as { reloadAfterBootloaderApplied(): void }).reloadAfterBootloaderApplied();
        return true;
      },
    });
    await one.p.reloadAffectedPlugins([manifest.id], 0);
    const until = Date.now() + 5000;
    while (!newBuildStarted && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    expect(newBuildStarted).toBe(true);
    await new Promise((r) => setTimeout(r, 50)); // the middle copy's onunload settles

    expect(c1.live.isRetiredCopy()).toBe(true);
    expect(c2.live.isRetiredCopy()).toBe(true);
    expect(c3.live.isRetiredCopy()).toBe(false);
    expect(one.started).toEqual([]);

    const three = plugin({ pending: false }, c3.proto);
    await three.p.runQueuedAfterReload();
    expect(three.started).toEqual(["commit"]);
  });
});

// A Reset in the seconds between the Sync that staged a new build of ours and
// our planned reload throws the staged build away (chapter 6; owner,
// 2026-11-27, option б). The reload then has nothing new to load: it skips
// itself — reloading would only close Settings under the person's hands —
// and releases what was asked meanwhile, as when the reload does not happen
// for any other reason.
describe("🔑 our planned reload skips itself when a Reset removed the staged build", () => {
  afterEach(() => {
    for (const k of KEYS) delete (globalThis as Record<symbol, unknown>)[Symbol.for(k)];
    claimCurrentCopy();
  });

  const withDisk = (staged: boolean, calls: string[]) => {
    const { p, started } = plugin({ pending: false });
    p.app = {
      plugins: {
        enabledPlugins: new Set([manifest.id]),
        plugins: {},
        disablePlugin: async (id: string) => void calls.push(`disable ${id}`),
        enablePlugin: async (id: string) => {
          calls.push(`enable ${id}`);
          return true;
        },
      },
      workspace: { getLeavesOfType: () => [] },
      vault: {
        configDir: ".obsidian",
        // The staged pair of main.js: there, or removed by the Reset.
        adapter: { exists: async (path: string) => (path.includes("ges-tmp") ? staged : true), read: async () => "{}" },
      },
    };
    return { p, started };
  };

  it("🔑 nothing staged any more → no disable, no enable; what was asked runs here", async () => {
    vi.useFakeTimers();
    try {
      claimCurrentCopy();
      const calls: string[] = [];
      const { p, started } = withDisk(false, calls);
      (p as unknown as { handlePluginsAffectedReload(ids: string[]): void }).handlePluginsAffectedReload([manifest.id]);
      await p.commit(); // asked in the window → queued
      expect(started).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toEqual([]);
      expect(p.selfReloadPending).toBe(false);
      expect(started).toEqual(["commit"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the build still staged → the reload happens as before", async () => {
    vi.useFakeTimers();
    try {
      claimCurrentCopy();
      const calls: string[] = [];
      const { p } = withDisk(true, calls);
      (p as unknown as { handlePluginsAffectedReload(ids: string[]): void }).handlePluginsAffectedReload([manifest.id]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toEqual([`disable ${manifest.id}`, `enable ${manifest.id}`]);
    } finally {
      vi.useRealTimers();
    }
  });

  // The other way our own reload is asked for: the start-up sweep finished an
  // install the bootloader could not (it renamed the staged main.js into
  // place itself), so nothing is staged any more — and the running code is
  // OLDER than main.js on disk. That reload must happen (advisor, 2026-11-28:
  // the skip keyed on the disk alone cancelled it).
  it("🔑 the start-up sweep installed our build itself → nothing staged, and the reload still happens", async () => {
    vi.useFakeTimers();
    try {
      claimCurrentCopy();
      const calls: string[] = [];
      const { p } = withDisk(false, calls);
      (p as unknown as { handlePluginsAffectedReload(ids: string[], ownBuild: string): void }).handlePluginsAffectedReload(
        [manifest.id],
        "installed",
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toEqual([`disable ${manifest.id}`, `enable ${manifest.id}`]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("🔑 pin: the start-up sweep's reload says the build is already installed; the drain's does not", () => {
    const src = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
    const sweep = src.indexOf("const result = await recovery.sweep();");
    const sweepCall = src.indexOf("this.handlePluginsAffectedReload(", sweep);
    expect(sweep).toBeGreaterThan(0);
    expect(src.slice(sweepCall, src.indexOf(";", sweepCall))).toMatch(/,\s*"installed"\s*\)$/);
    expect(src).toMatch(/onPluginsAffected: \(ids: string\[\]\) => \{\s*this\.handlePluginsAffectedReload\(ids\);/);
  });

  it("another plugin's reload is not affected", async () => {
    vi.useFakeTimers();
    try {
      claimCurrentCopy();
      const calls: string[] = [];
      const { p } = withDisk(false, calls);
      (p.app as { plugins: { enabledPlugins: Set<string> } }).plugins.enabledPlugins.add("other-plugin");
      (p as unknown as { handlePluginsAffectedReload(ids: string[]): void }).handlePluginsAffectedReload(["other-plugin", manifest.id]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toEqual(["disable other-plugin", "enable other-plugin"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
