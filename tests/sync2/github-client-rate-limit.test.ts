// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// Owner, 2026-11-15: when GitHub's request limit is used up, the person
// must hear "wait, try later" — not "your token expired". GitHub answers a
// used-up limit with 403 (or 429) and says so in its headers:
// x-ratelimit-remaining: 0 with x-ratelimit-reset (epoch seconds), or
// retry-after (seconds). The client used to turn every 403 into an
// AuthError, which latched "token expired". Now it recognises the limit
// at its boundary, as a RateLimitError carrying when to try again, and
// does not hammer GitHub with retries that cannot succeed.

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import GithubClient from "../../src/github/client";
import Logger from "../../src/logger";
import { DEFAULT_SETTINGS } from "../../src/settings/settings";
import { AuthError, RateLimitError } from "../../src/errors";
import { Vault, installRequestFaultInjector, type FakeResponse } from "../../mock-obsidian";

function makeClient() {
  const root = path.join(os.tmpdir(), `rate-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(path.join(root, ".obsidian"), { recursive: true });
  const vault = new Vault(root);
  const settings = { ...DEFAULT_SETTINGS, githubToken: "t", githubOwner: "o", githubRepo: "r", githubBranch: "main" };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const logger = new Logger(vault as any, "git-easy-sync", false);
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(async () => {});
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client = new GithubClient(settings, logger as any);
  return { client, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

describe("GithubClient — GitHub's request limit is not an expired token", () => {
  let cleanup = () => {};
  let calls = 0;
  const answer = (r: FakeResponse) => {
    calls = 0;
    installRequestFaultInjector({
      intercept: () => {
        calls++;
        return r;
      },
    });
  };
  afterEach(() => {
    installRequestFaultInjector(null);
    cleanup();
  });

  it("🔑 403 + x-ratelimit-remaining: 0 → RateLimitError with the reset time; asked ONCE (no pointless retries)", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    answer({ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" }, body: "{}" });
    const err = await f.client.getBranchHeadSha({ retry: true }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err).not.toBeInstanceOf(AuthError);
    expect((err as RateLimitError).retryAt).toBe(1_800_000_000_000);
    expect(calls).toBe(1);
  });

  it("🔑 429 + retry-after → RateLimitError, retry time = now + the seconds", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    const before = Date.now();
    answer({ status: 429, headers: { "Retry-After": "60" }, body: "{}" });
    const err = await f.client.getBranchHeadSha({ retry: true }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    const at = (err as RateLimitError).retryAt!;
    expect(at).toBeGreaterThanOrEqual(before + 60_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(calls).toBe(1);
  });

  // Refined the same day (owner): when GitHub itself says "try again in a
  // second", the client waits exactly that and asks again — within the
  // half minute it waits between attempts anyway. A longer, unknown or
  // hourly wait stops at once.
  it("🔑 a SHORT retry-after is honoured: the client waits it out and the request succeeds", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    calls = 0;
    installRequestFaultInjector({
      intercept: () => {
        calls++;
        return calls <= 2
          ? { status: 429, headers: { "Retry-After": "0" }, body: "{}" }
          : { status: 200, body: JSON.stringify({ object: { sha: "abc" } }) };
      },
    });
    expect(await f.client.getBranchHeadSha({ retry: true })).toBe("abc");
    expect(calls).toBe(3);
  });

  it("a short retry-after that never lifts stops after the client's attempts — bounded", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    answer({ status: 429, headers: { "Retry-After": "0" }, body: "{}" });
    const err = await f.client.getBranchHeadSha({ retry: true }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(calls).toBe(6); // the first try + the client's five retries
  });

  it("429 with no hint → RateLimitError, retry time unknown", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    answer({ status: 429, body: "{}" });
    const err = await f.client.getBranchHeadSha({ retry: true }).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAt).toBeNull();
  });

  it("a plain 403 (no limit headers) is still the token's problem", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    answer({ status: 403, headers: { "x-ratelimit-remaining": "4999" }, body: "{}" });
    const err = await f.client.getBranchHeadSha({ retry: true }).catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
  });
});

// Owner, 2026-11-17: before the plugin wipes its local state for a new
// repository or branch, GitHub must confirm the repository exists
// (variant "в"). One question, answered by GET /repos/{owner}/{repo}.
describe("GithubClient.repoExists", () => {
  let cleanup = () => {};
  afterEach(() => {
    installRequestFaultInjector(null);
    cleanup();
  });
  const answerOnce = (r: FakeResponse | Error) => {
    let n = 0;
    installRequestFaultInjector({
      intercept: (url) => {
        if (!/\/repos\/o\/r$/.test(url)) return null;
        n++;
        return r;
      },
    });
    return () => n;
  };

  it("🔑 200 → true; 404 → false", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    answerOnce({ status: 200, body: JSON.stringify({ full_name: "o/r" }) });
    expect(await f.client.repoExists({ retry: false })).toBe(true);
    answerOnce({ status: 404, body: "{}" });
    expect(await f.client.repoExists({ retry: false })).toBe(false);
  });

  it("🔑 no network → NetworkError, asked ONCE without retry (a Commit must not wait half a minute)", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    const calls = answerOnce(new Error("Failed to fetch"));
    const err = await f.client.repoExists({ retry: false }).catch((e) => e);
    expect(err?.constructor?.name).toBe("NetworkError");
    expect(calls()).toBe(1);
  });

  it("a token problem is not 'no such repo': 401 throws AuthError", async () => {
    const f = makeClient();
    cleanup = f.cleanup;
    answerOnce({ status: 401, body: "{}" });
    const err = await f.client.repoExists({ retry: false }).catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
  });
});
