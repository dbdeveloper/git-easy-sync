// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// Owner, 2026-11-15 (chapter 4 gap: "a dropped connection is not a
// network error"): a request that never got an HTTP answer must reach the
// engine as a NetworkError, whatever words the platform used. The worker
// hands back only the message text — "Failed to fetch" (Chromium),
// "Load failed" (WebKit, iOS) — and the client threw it as a plain Error:
// the drain's network handling, the "Sync failed: network error" pop-up
// and the Settings mark never saw it. One place classifies now: the
// client's transport boundary. Cancel stays Cancel.

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import GithubClient from "../../src/github/client";
import Logger from "../../src/logger";
import { DEFAULT_SETTINGS } from "../../src/settings/settings";
import { CancelledError, NetworkError } from "../../src/errors";
import { isRetriableError } from "../../src/utils";
import { Vault, installRequestFaultInjector } from "../../mock-obsidian";

function makeClient(workerClient?: unknown) {
  const root = path.join(os.tmpdir(), `net-err-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(path.join(root, ".obsidian"), { recursive: true });
  const vault = new Vault(root);
  const settings = { ...DEFAULT_SETTINGS, githubToken: "t", githubOwner: "o", githubRepo: "r", githubBranch: "main" };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const logger = new Logger(vault as any, "git-easy-sync", false);
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(async () => {});
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client = new GithubClient(settings, logger as any, workerClient as any);
  return { client, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const failingWorker = (err: Error) => ({
  httpRequest: async () => {
    throw err;
  },
  cancelSignalRef: undefined,
});

describe("GithubClient — a request with no HTTP answer is a NetworkError", () => {
  let cleanup = () => {};
  afterEach(() => {
    installRequestFaultInjector(null);
    cleanup();
  });

  for (const message of ["Failed to fetch", "Load failed", "net::ERR_INTERNET_DISCONNECTED"]) {
    it(`🔑 worker path: "${message}" → NetworkError, with the original as its cause`, async () => {
      const original = new Error(message);
      const f = makeClient(failingWorker(original));
      cleanup = f.cleanup;
      const err = await f.client.getContentsAtRef({ path: "a.md", ref: "abc", retry: false }).catch((e) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect((err as NetworkError).cause).toBe(original);
    });
  }

  it("main-thread path (requestUrl) classifies the same way", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    installRequestFaultInjector({ intercept: () => new Error("Load failed") });
    const err = await f.client.getContentsAtRef({ path: "a.md", ref: "abc", retry: false }).catch((e) => e);
    expect(err).toBeInstanceOf(NetworkError);
  });

  it("Cancel stays Cancel — never a network error", async () => {
    const f = makeClient(failingWorker(new CancelledError()));
    cleanup = f.cleanup;
    const err = await f.client.getContentsAtRef({ path: "a.md", ref: "abc", retry: false }).catch((e) => e);
    expect(err).toBeInstanceOf(CancelledError);
  });

  it("🔑 the client's retries recognise it by TYPE, so WebKit's wording is retried too", () => {
    expect(isRetriableError(new NetworkError("Load failed"))).toBe(true);
  });
});
