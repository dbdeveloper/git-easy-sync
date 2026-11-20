// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-20: a PERSON's Commit or Sync after the repository changed
// in Settings stops whatever still runs — no Cancel/Keep question — and
// only then goes on (Sync2Manager.stopForRepoSwitch). The manager suite
// pins what that call does; this one pins WHO calls it: every handler a
// person triggers, before the manager is asked anything, and never the
// automatic Sync. The instance comes from Object.create(prototype), as in
// main-sync-failed-notice.test.ts.

import { describe, expect, it, vi } from "vitest";
import GitHubSyncPlugin from "../src/main";
import { SwitchDeferredError } from "../src/errors";
import { clearRecordedNotices, recordedNotices } from "../mock-obsidian";

// The Cancel/Keep window itself is not under test — only whether it opens.
const opened = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/sync2/views/cancel-sync-modal", () => ({
  CancelSyncModal: class {
    open(): void {
      opened.count += 1;
    }
    close(): void {}
  },
}));

function makePlugin(opts: { stopped?: boolean; busy?: boolean } = {}) {
  const calls: string[] = [];
  opened.count = 0;
  const p = Object.create(GitHubSyncPlugin.prototype) as any;
  p.settings = { syncStartsWithCommit: true };
  p.isConfigured = () => true;
  p.gateOnTokenExpired = () => false;
  p.gitignoreGate = async () => true;
  p.confirmPendingConflictsBeforeSync = async () => true;
  p.learnGitIdentityOnce = async () => {};
  p.cleanupMigratedGitignoresOnRemote = async () => {};
  p.activeFilePath = () => "note.md";
  p.clearSyncNotice = () => {};
  p.logger = { info() {}, warn() {}, error() {} };
  p.conflictAnalyzer = null;
  p.tokenExpiredFlag = null;
  let busy = opts.busy ?? false;
  p.sync2Manager = {
    repoSwitchPending: () => true,
    stopForRepoSwitch: async () => {
      calls.push("stop");
      if (opts.stopped !== false) busy = false;
      return opts.stopped !== false;
    },
    isSyncBusy: () => {
      calls.push("busy?");
      return busy;
    },
    syncAll: async () => void calls.push("syncAll"),
    resumeQueue: async () => void calls.push("resumeQueue"),
    commitOnly: async () => void calls.push("commitOnly"),
    commitFile: async () => {
      calls.push("commitFile");
      return { kind: "no-change" };
    },
    recordDrainError: () => {},
    cancelDrain: () => calls.push("cancelDrain"),
  };
  return { p, calls };
}

describe("🔑 a person's Commit or Sync stops a running sync first when the repository changed", () => {
  it("Sync (ribbon / command): stop first, then the busy check finds nothing — no window, the Sync runs", async () => {
    const { p, calls } = makePlugin({ busy: true });
    await p.sync();
    expect(calls.slice(0, 2)).toEqual(["busy?", "stop"]);
    expect(calls).toContain("syncAll");
    expect(opened.count).toBe(0);
    // The stopped Sync says "Sync canceled", like any cancel.
    expect(p.syncCancelRequested).toBe(true);
  });

  it("Sync whose old run did not stop in time: the Cancel/Keep window opens, as before", async () => {
    const { p, calls } = makePlugin({ busy: true, stopped: false });
    await p.sync();
    expect(calls.slice(0, 2)).toEqual(["busy?", "stop"]);
    expect(calls).not.toContain("syncAll");
    expect(opened.count).toBe(1);
  });

  // Owner, 2026-11-20: the old run works into the void once the repository
  // changed — the timer stops it too (the timer itself waits while Settings
  // are being edited: IntervalScheduler).
  it("the AUTOMATIC Sync stops the old run first too, then runs", async () => {
    const { p, calls } = makePlugin({ busy: true });
    await p.sync(false, { background: true });
    expect(calls.slice(0, 2)).toEqual(["busy?", "stop"]);
    expect(calls).toContain("syncAll");
  });

  it("the automatic drain stops the old run first too, then runs", async () => {
    const { p, calls } = makePlugin({ busy: true });
    await p.backgroundDrain();
    expect(calls.slice(0, 2)).toEqual(["busy?", "stop"]);
    expect(calls).toContain("resumeQueue");
  });

  it("Commit: stop first, then the commit", async () => {
    const { p, calls } = makePlugin();
    await p.commit();
    expect(calls).toEqual(["busy?", "stop", "commitOnly"]);
  });

  it("Commit current file: stop first, then the commit", async () => {
    const { p, calls } = makePlugin();
    await p.commitFile();
    expect(calls).toEqual(["busy?", "stop", "commitFile"]);
  });

  it("'Pull from repo and push stored commits': stop first, then the busy check, then the drain", async () => {
    const { p, calls } = makePlugin({ busy: true });
    await p.uploadOnly();
    expect(calls.slice(0, 4)).toEqual(["busy?", "stop", "busy?", "resumeQueue"]);
  });
});

// A run that meets a repository switch beside another run, in a gap the
// stop did not cover, is refused with SwitchDeferredError: the run in
// progress, or the next one, switches. Owner, 2026-11-20: "Sync failed -
// see Settings" is for real failures (a full disk, a glitch) — this is not
// one. Nothing on screen, nothing recorded as the last error.
describe("🔑 a deferred switch is quiet on every Sync path", () => {
  const deferred = () => new SwitchDeferredError("repository changed");
  const quiet = (p: any) => {
    let recorded = 0;
    p.sync2Manager.recordDrainError = () => void (recorded += 1);
    return () => recorded;
  };
  it.each([
    ["a person's Sync", (p: any) => p.sync(), "syncAll"],
    ["the automatic Sync", (p: any) => p.sync(false, { background: true }), "syncAll"],
    ["the automatic drain", (p: any) => p.backgroundDrain(), "resumeQueue"],
    ["'Pull from repo and push stored commits'", (p: any) => p.uploadOnly(), "resumeQueue"],
  ])("%s", async (_label, run, method) => {
    clearRecordedNotices();
    const { p } = makePlugin();
    p.sync2Manager[method as string] = async () => {
      throw deferred();
    };
    const recorded = quiet(p);
    await run(p);
    expect(recordedNotices.map((n) => n.message)).toEqual([]);
    expect(recorded()).toBe(0);
  });
});
