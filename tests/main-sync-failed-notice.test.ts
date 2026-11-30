// @vitest-environment happy-dom
//
// "Sync failed: …" — the ONE pop-up a person gets when a Sync they started
// fails (owner, 2026-11-14). Short: just the engine's own reason, no
// "Error syncing." in front and no error-class prefix ("Error: …").
//
// The method under test is the plugin's real sync(); the instance comes
// from Object.create(prototype) (no onload graph — see
// project-main-ts-unit-testable) with only the fields sync() reads.

import { beforeEach, describe, expect, it } from "vitest";
import GitHubSyncPlugin from "../src/main";
import { IdentityUnverifiedError, NetworkError, PluginDataDamagedError, PushesRacingError, RateLimitError, UnknownRepoError } from "../src/errors";
import { commitWaitsNoticeText, syncFailedNoticeText } from "../src/sync-progress-model";
import { recordedNotices, clearRecordedNotices } from "../mock-obsidian";
import { EMPTY_NOTICE_STATE } from "../src/sync-progress-model";

function makePlugin(failure: unknown, startsWithCommit = true) {
  const p = Object.create(GitHubSyncPlugin.prototype) as any;
  p.settings = { syncStartsWithCommit: startsWithCommit };
  p.isConfigured = () => true;
  // The repository window is its own suite (main-connection-window.test.ts).
  p.connectionGate = async () => true;
  p.gateOnTokenExpired = () => false;
  p.confirmPendingConflictsBeforeSync = async () => true;
  p.learnGitIdentityOnce = async () => {};
  p.cleanupMigratedGitignoresOnRemote = async () => {};
  p.logger = { info() {}, warn() {}, error() {} };
  p.conflictAnalyzer = null;
  p.tokenExpiredFlag = null;
  p.sync2Manager = {
    isSyncBusy: () => false,
    recordDrainError: () => {},
    syncAll: async () => { throw failure; },
    resumeQueue: async () => { throw failure; },
  };
  return p;
}

describe("syncFailedNoticeText — two texts only (owner, 2026-11-14)", () => {
  it("a network failure → \"Sync failed: network error\"", () => {
    expect(syncFailedNoticeText(new NetworkError("Sync failed: network error"))).toBe(
      "Sync failed: network error",
    );
  });

  // Owner, 2026-11-15: the two other "try later" causes get their own words.
  it("other devices syncing at the same time → wait a minute", () => {
    expect(syncFailedNoticeText(new PushesRacingError("x"))).toBe(
      "Sync failed: other devices are syncing. Try again in a minute",
    );
  });

  // Owner, 2026-11-17.
  it("🔑 an unknown repository → \"Sync failed - unknown repo. See Settings for details\"", () => {
    expect(syncFailedNoticeText(new UnknownRepoError("me/x"))).toBe("Sync failed - unknown repo. See Settings for details");
  });

  it("🔑 [Commit] waiting for GitHub says why; an ordinary failure is not reworded", () => {
    expect(commitWaitsNoticeText(new IdentityUnverifiedError("initial commit"))).toBe("Commit waits for GitHub: initial commit");
    expect(commitWaitsNoticeText(new UnknownRepoError("me/x"))).toBe("Commit waits for GitHub: unknown repo. See Settings for details");
    expect(commitWaitsNoticeText(new Error("disk full"))).toBeNull();
  });

  // Owner, 2026-11-23: damaged plugin data says the owner's sentence, on a
  // Sync and on a Commit alike.
  it("plugin data damaged → the owner's sentence, Sync and Commit", () => {
    const text = "Plugin data damaged. Please open Settings and press [Reset] to recreate all needed data.";
    expect(syncFailedNoticeText(new PluginDataDamagedError())).toBe(text);
    expect(commitWaitsNoticeText(new PluginDataDamagedError())).toBe(text);
  });

  it("GitHub's request limit → when to try again, or 'later'", () => {
    const at = new Date(2026, 10, 15, 11, 15).getTime();
    expect(syncFailedNoticeText(new RateLimitError("x", undefined, { retryAt: at }))).toBe(
      "Sync failed: GitHub request limit. Try again after 11:15",
    );
    expect(syncFailedNoticeText(new RateLimitError("x"))).toBe(
      "Sync failed: GitHub request limit. Try again later",
    );
  });

  it.each([
    ["a full disk", new Error("ENOSPC: no space left on device, write")],
    ["the engine's conflict-branch anomaly", new Error("Sync failed: the conflict-branch push kept failing (anomaly — the branch is device-owned)")],
    ["a thrown non-Error", "boom"],
  ])("anything else (%s) → \"Sync failed - see Settings\"", (_label, err) => {
    expect(syncFailedNoticeText(err)).toBe("Sync failed - see Settings");
  });
});

describe("a failed Sync shows ONE short pop-up", () => {
  beforeEach(() => clearRecordedNotices());

  for (const startsWithCommit of [true, false]) {
    it(`🔴 network failure (Sync starts with commit = ${startsWithCommit}) → "Sync failed: network error"`, async () => {
      const p = makePlugin(new NetworkError("Sync failed: network error"), startsWithCommit);
      await p.sync();
      expect(recordedNotices.map((n) => n.message)).toEqual(["Sync failed: network error"]);
    });
  }
});

// A background drain (interval ON, "Sync starts with commit" OFF) spins the
// Sync icon and ends in the shared notice like any drain. When it FAILS it
// must say so (owner, 2026-11-14) — it used to swallow the error and, since
// the idle transition fires before the throw arrives, even said "Sync done".
describe("a failed BACKGROUND drain (interval tick, commit off)", () => {
  beforeEach(() => clearRecordedNotices());

  function makeBackgroundPlugin(failure: unknown) {
    const p = Object.create(GitHubSyncPlugin.prototype) as any;
    p.app = { vault: { getFiles: () => [] }, workspace: { getLeavesOfType: () => [] } };
    p.settings = {};
    p.isConfigured = () => true;
    // The repository window is its own suite (main-connection-window.test.ts).
    p.connectionGate = async () => true;
    p.gateOnTokenExpired = () => false;
    p.logger = { info() {}, warn() {}, error() {} };
    p.conflictAnalyzer = null;
    p.tokenExpiredFlag = null;
    p.inFullSync = false;
    p.syncCancelRequested = false;
    p.syncProgressActive = false;
    p.syncProgressTimer = null;
    p.syncNotice = null;
    p.syncNoticeHideTimer = null;
    p.noticeState = EMPTY_NOTICE_STATE;
    p.noticeDeadlineTimer = null;
    p.lastDrainState = null;
    p.applyRibbonSyncingState = () => {};
    p.closeVanishedCopyEditors = async () => {};
    p.closeCancelSyncModal = () => {};
    p.commitStats = undefined;
    p.commitCounterOn = false;
    p.sync2Manager = {
      getDrainStatus: () => ({ progress: null }),
      wasLastDrainCancelled: () => false,
      wasLastDrainFailed: () => true,
      recordDrainError: () => {},
      // The real order: the drain's finally emits idle, THEN the error
      // reaches the caller.
      resumeQueue: async () => {
        p.handleDrainStatus({ state: "running" });
        p.handleDrainStatus({ state: "idle" });
        throw failure;
      },
    };
    return p;
  }

  it("🔴 network failure → \"Sync failed: network error\", and never \"Sync done\"", async () => {
    const p = makeBackgroundPlugin(new NetworkError("Sync failed: network error"));
    await p.backgroundDrain();
    const messages = recordedNotices.map((n) => n.message);
    expect(messages).toContain("Sync failed: network error");
    expect(messages.some((m) => String(m).includes("Sync done"))).toBe(false);
  });
});

// Owner, 2026-11-17: asked once, on a click, before a new branch is made.
import { createBranchQuestion } from "../src/ui/create-branch-modal";
describe("the create-branch question", () => {
  it("names the branch", () => {
    expect(createBranchQuestion("notes2")).toBe('Branch "notes2" does not exist on GitHub. Create it from this vault?');
  });
});

// Owner, 2026-11-25: the zero-byte guard restores from the plugin's own
// store first, from GitHub only when it is missing there — the notice no
// longer says "from GitHub". Owner, 2026-11-30 (chapter 3): it puts back
// the version the Commit compares with, which may be a committed edit not
// yet sent — so "committed", not "synced".
describe("the zero-byte restore notice", () => {
  it("names what was restored without naming a source", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const main = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
    expect(main).toContain('`"${name}" suddenly became empty — restored its last committed version.`');
    expect(main).not.toContain("restored its last synced version");
    expect(main).not.toContain("restored the previous version from GitHub");
  });
});

// Owner, 2026-11-29 (chapter 3): "Commit current file" says what [Commit]
// says. It used to show the raw "Commit failed:\n<error>" for the cases
// [Commit] words as "Commit waits for GitHub: …".
describe("[Commit] and \"Commit current file\" use the same words", () => {
  beforeEach(() => clearRecordedNotices());

  function makeCommitPlugin(failure: unknown) {
    const p = Object.create(GitHubSyncPlugin.prototype) as any;
    p.settings = {};
    p.isConfigured = () => true;
    p.connectionGate = async () => true;
    p.gitignoreGate = async () => true;
    p.queuedForReload = () => false;
    p.selfReloadPending = false;
    p.activeFilePath = () => "a.md";
    p.clearSyncNotice = () => {};
    p.logger = { info() {}, warn() {}, error() {} };
    p.sync2Manager = {
      commitOnly: async () => { throw failure; },
      commitFile: async () => { throw failure; },
    };
    return p;
  }

  it.each([
    ["the repository not confirmed by GitHub yet", new IdentityUnverifiedError("initial commit")],
    ["an unknown repository", new UnknownRepoError("me/x")],
    ["damaged plugin data", new PluginDataDamagedError()],
    ["any other failure", new Error("disk full")],
  ])("🔑 %s → the same notice from both", async (_label, err) => {
    await makeCommitPlugin(err).commit();
    await makeCommitPlugin(err).commitFile();
    const messages = recordedNotices.map((n) => n.message);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toBe(messages[0]);
    expect(messages[0]).toBe(commitWaitsNoticeText(err) ?? `Commit failed: ${err}`);
  });
});
