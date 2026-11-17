import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import NetworkBoundary, {
  networkErrorMarkPath,
  readNetworkErrorMark,
  writeNetworkErrorMark,
} from "../../src/sync2/network-boundary";
import { NetworkError, AuthError, ValidationError } from "../../src/errors";

// §VIII category E п.6-8 — the drain's network boundary (NEW-DRAIN
// §II.10). Owner, 2026-11-15 (variant a): it no longer retries — the
// GitHub client already did — it writes the mark behind the red sync
// icon and the Settings card, and clears it on the next success.

const PLUGIN_ID = "git-easy-sync";

describe("NetworkBoundary (§VIII E.6-E.8)", () => {
  let dir: string;
  let vault: Vault;

  const markAbs = (): string =>
    path.join(
      dir,
      ".obsidian",
      "plugins",
      PLUGIN_ID,
      ".runtime",
      ".sync_network_error",
    );

  const makeRetry = (): NetworkBoundary =>
    new NetworkBoundary({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "network-boundary-test-"));
    vault = new Vault(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("E.6: a NetworkError is NOT retried here — one call, the error returned, no mark (the manager writes it)", async () => {
    const retry = makeRetry();
    let calls = 0;
    const { result, error } = await retry.run(async () => {
      calls += 1;
      throw new NetworkError("socket died");
    });
    expect(result).toBeNull();
    expect(error).toBeInstanceOf(NetworkError);
    expect(calls).toBe(1);
    expect(fs.existsSync(markAbs())).toBe(false);
  });

  it("the mark: written with message and time, read back the same", async () => {
    await writeNetworkErrorMark(vault as never, PLUGIN_ID, { kind: "network", message: "socket died", at: 1_234_567, retryAt: null });
    const mark = JSON.parse(fs.readFileSync(markAbs(), "utf8"));
    expect(mark).toEqual({ kind: "network", message: "socket died", at: 1_234_567, retryAt: null });
    expect(await readNetworkErrorMark(vault as never, PLUGIN_ID)).not.toBeNull();
    expect(await readNetworkErrorMark(vault as never, PLUGIN_ID)).toEqual({ kind: "network", message: "socket died", at: 1_234_567, retryAt: null });
  });

  it("E.7: TOKEN_EXPIRED / 422 are NOT retried — immediate return, no sleep, no mark", async () => {
    for (const err of [
      new AuthError("token expired", 401),
      new ValidationError("not a fast forward"),
    ]) {
      const retry = makeRetry();
      let calls = 0;
      const { result, error } = await retry.run(async () => {
        calls += 1;
        throw err;
      });
      expect(result).toBeNull();
      expect(error).toBe(err);
      expect(calls).toBe(1);
    }
    expect(fs.existsSync(markAbs())).toBe(false);
  });

  it("E.8: a pre-existing mark is cleared on the FIRST success of the run — once, not on start, not on every success", async () => {
    // Mark left by a previous run.
    fs.mkdirSync(path.dirname(markAbs()), { recursive: true });
    fs.writeFileSync(markAbs(), '{"message":"old outage","at":1}');

    const retry = makeRetry();
    // Construction alone must NOT clear ("network is fine" would be a
    // lie before the first real attempt).
    expect(fs.existsSync(markAbs())).toBe(true);

    await retry.run(async () => "ok");
    expect(fs.existsSync(markAbs())).toBe(false); // cleared on first success

    // Re-seed and succeed again within the SAME run scope: the
    // clear-once latch must not touch it (no redundant FS writes —
    // and a mark written by a later exhaustion in this run survives).
    fs.writeFileSync(markAbs(), '{"message":"newer","at":2}');
    await retry.run(async () => "ok again");
    expect(fs.existsSync(markAbs())).toBe(true);

    // A FRESH run scope clears it again on its first success.
    await makeRetry().run(async () => "ok");
    expect(fs.existsSync(markAbs())).toBe(false);
  });

  it("a failed call leaves an existing mark; the next run's first success clears it", async () => {
    await writeNetworkErrorMark(vault as never, PLUGIN_ID, { kind: "network", message: "down", at: 1, retryAt: null });
    await makeRetry().run(async () => {
      throw new NetworkError("still down");
    });
    expect(await readNetworkErrorMark(vault as never, PLUGIN_ID)).not.toBeNull();

    await makeRetry().run(async () => "recovered");
    expect(await readNetworkErrorMark(vault as never, PLUGIN_ID)).toBeNull();
  });

  it("a torn or foreign mark reads as no mark, never as an error", async () => {
    fs.mkdirSync(path.dirname(markAbs()), { recursive: true });
    fs.writeFileSync(markAbs(), '{"message":');
    expect(await readNetworkErrorMark(vault as never, PLUGIN_ID)).toBeNull();
    fs.writeFileSync(markAbs(), '{"message":5}');
    expect(await readNetworkErrorMark(vault as never, PLUGIN_ID)).toBeNull();
  });

  it("mark path helper points inside .runtime (never a top-level plugin file)", () => {
    expect(networkErrorMarkPath(vault as never, PLUGIN_ID)).toBe(
      `.obsidian/plugins/${PLUGIN_ID}/.runtime/.sync_network_error`,
    );
  });
});
