// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// DOT-FILES §8.1.6: the nested .gitignore files the migration consolidated
// are deleted from GitHub by the first SUCCESSFUL drain afterwards
// (gitignore-remote-cleanup.ts). sync() ran the step after any Sync that
// did not throw — a cancelled one included. Until 2026-11-20 a cancelled
// drain left the shared cancel signal raised, which refused the step's
// requests by accident; once the signal comes down at the drain's end
// (owner, 2026-11-20), only this gate keeps it from running after a stopped
// or failed drain. The instance comes from Object.create(prototype), as in
// main-sync-failed-notice.test.ts.

import { describe, expect, it } from "vitest";
import GitHubSyncPlugin from "../src/main";

function makePlugin(
  last: { cancelled: boolean; failed: boolean; throws?: boolean; busy?: boolean },
  startsWithCommit = true,
) {
  const p = Object.create(GitHubSyncPlugin.prototype) as any;
  p.settings = { syncStartsWithCommit: startsWithCommit };
  p.isConfigured = () => true;
  // The repository window is its own suite (main-connection-window.test.ts).
  p.connectionGate = async () => true;
  p.gateOnTokenExpired = () => false;
  p.confirmPendingConflictsBeforeSync = async () => true;
  p.gitignoreGate = async () => true;
  p.learnGitIdentityOnce = async () => {};
  p.logger = { info() {}, warn() {}, error() {} };
  p.conflictAnalyzer = null;
  p.tokenExpiredFlag = null;
  let cleanups = 0;
  p.cleanupMigratedGitignoresOnRemote = async () => void (cleanups += 1);
  p.sync2Manager = {
    isSyncBusy: () => false,
    recordDrainError: () => {},
    // "busy": another drain holds the claim, so THIS call drained nothing
    // and the two flags below still describe an earlier drain.
    syncAll: async () => (last.busy ? "busy" : "done"),
    resumeQueue: async () => {
      if (last.throws) throw new Error("drain threw");
      return last.busy ? "busy" : "done";
    },
    wasLastDrainCancelled: () => last.cancelled,
    wasLastDrainFailed: () => last.failed,
  };
  return { p, cleanups: () => cleanups };
}

describe("🔑 the remote .gitignore cleanup runs only after a successful drain", () => {
  for (const startsWithCommit of [true, false]) {
    const shape = startsWithCommit ? "Sync with a Commit" : "drain-only Sync";

    it(`${shape}, ok → the cleanup runs`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: false, failed: false }, startsWithCommit);
      await p.sync();
      expect(cleanups()).toBe(1);
    });

    it(`${shape}, cancelled → no cleanup`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: true, failed: false }, startsWithCommit);
      await p.sync();
      expect(cleanups()).toBe(0);
    });

    it(`${shape}, failed → no cleanup`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: false, failed: true }, startsWithCommit);
      await p.sync();
      expect(cleanups()).toBe(0);
    });

    it(`${shape}, another drain was running ("busy") → no cleanup`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: false, failed: false, busy: true }, startsWithCommit);
      await p.sync();
      expect(cleanups()).toBe(0);
    });
  }
});

// The other two drains run the cleanup too (owner, 2026-12-02): the
// automatic drain without a Commit, and "Pull … push stored commits".
// Otherwise a device that never runs a full Sync would keep the nested
// .gitignore files on GitHub for good.
describe("🔑 …and after the other two drains, on the same terms", () => {
  const drains = [
    ["the automatic drain without a Commit", "backgroundDrain"],
    ["Pull … push stored commits", "uploadOnly"],
  ] as const;
  for (const [name, method] of drains) {
    it(`${name}, ok → the cleanup runs`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: false, failed: false });
      await p[method]();
      expect(cleanups()).toBe(1);
    });

    it(`${name}, cancelled → no cleanup`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: true, failed: false });
      await p[method]();
      expect(cleanups()).toBe(0);
    });

    it(`${name}, failed → no cleanup`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: false, failed: true });
      await p[method]();
      expect(cleanups()).toBe(0);
    });

    it(`${name}, another drain was running ("busy") → no cleanup`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: false, failed: false, busy: true });
      await p[method]();
      expect(cleanups()).toBe(0);
    });

    it(`${name}, threw → no cleanup`, async () => {
      const { p, cleanups } = makePlugin({ cancelled: false, failed: false, throws: true });
      await p[method]();
      expect(cleanups()).toBe(0);
    });
  }
});
