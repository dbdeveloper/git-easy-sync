// The drain's network boundary (NEW-DRAIN §II.10; owner, 2026-11-15).
// Every network call of the drain goes through `run`. It does NOT
// retry: a request without an HTTP answer has already been retried by
// the GitHub client (6 attempts, 1-16 s apart, client.ts retryUntil),
// which classifies it as a NetworkError at its transport boundary. A
// second layer of retries on top multiplied the wait without a network
// to about three minutes (owner chose variant (a): one layer, the
// client's). What stays here:
//
//   - the error is returned, never thrown, so the drain ends with a
//     status ("network-error" for a NetworkError);
//   - the `.runtime/.sync_network_error` mark is removed ONCE per run,
//     on the FIRST successful network call — not on run start (that
//     would claim "network is fine" before the first real attempt), and
//     not on every success;
//   - a cancelled run returns CancelledError before the call.
//
// The mark is WRITTEN in one place: by the manager, whenever a drain ends
// with a network failure (Sync2Manager.drain → writeNetworkErrorMark) —
// whichever drain request failed, including the ones that do not pass
// through here (tree building, uploads, the merge's downloads).
//
// The mark is what the user sees after the drain is over, even after a
// restart: the sync ribbon icon turns red with the reason and the time
// in its tooltip, and Settings → GitHub sync status shows the same
// (owner, 2026-11-15). The next successful sync clears both. The mark is
// dot-prefixed per the §2.2 п.4 naming rule (MARKER files keep the dot,
// data files don't).
//
// One instance = one run scope (a drain / a syncAll), same ownership
// rule as sync-store's verifiedShas: the clear-once state must die
// with the run that earned it.

import type { CancelSignal } from "../cancel-signal";
import { normalizePath, type Vault } from "obsidian";
import { CancelledError } from "../errors";

export const NETWORK_ERROR_MARK_NAME = ".sync_network_error";

export function networkErrorMarkPath(
  vault: Vault,
  selfPluginId: string,
): string {
  return normalizePath(
    `${vault.configDir}/plugins/${selfPluginId}/.runtime/${NETWORK_ERROR_MARK_NAME}`,
  );
}

export async function hasNetworkErrorMark(
  vault: Vault,
  selfPluginId: string,
): Promise<boolean> {
  return vault.adapter.exists(networkErrorMarkPath(vault, selfPluginId));
}

export interface NetworkRetryDeps {
  vault: Vault;
  selfPluginId: string;
  // "Cancel sync" (owner, 2026-10-11): no call starts once cancelled,
  // and run() returns a CancelledError.
  cancelSignal?: CancelSignal;
}

// What the mark says (owner, 2026-11-15): why the last sync could not
// reach GitHub — no network, other devices kept syncing at the same time
// (five refusals in a row), or GitHub's request limit — when it happened,
// and for the limit when GitHub said to try again (epoch ms, null when it
// did not say).
export type SyncFailureKind = "network" | "busy" | "rate-limit";
export interface NetworkErrorMark {
  kind: SyncFailureKind;
  message: string;
  at: number;
  retryAt: number | null;
}

// The mark as it is on disk, or null when there is none (or it cannot be
// read — a torn write reads as "no mark", never as an error).
export async function readNetworkErrorMark(
  vault: Vault,
  selfPluginId: string,
): Promise<NetworkErrorMark | null> {
  const p = networkErrorMarkPath(vault, selfPluginId);
  try {
    if (!(await vault.adapter.exists(p))) return null;
    const raw = JSON.parse(await vault.adapter.read(p)) as Partial<NetworkErrorMark>;
    if (typeof raw.message !== "string" || typeof raw.at !== "number") return null;
    const kind: SyncFailureKind =
      raw.kind === "busy" || raw.kind === "rate-limit" ? raw.kind : "network";
    const retryAt = typeof raw.retryAt === "number" ? raw.retryAt : null;
    return { kind, message: raw.message, at: raw.at, retryAt };
  } catch {
    return null;
  }
}

export type RetryOutcome<T> =
  | { result: T; error: null }
  | { result: null; error: unknown };

export default class NetworkRetry {
  private readonly vault: Vault;
  private readonly selfPluginId: string;
  private readonly cancelSignal: CancelSignal | undefined;
  // Clear-once-per-run latch (see header).
  private clearedThisRun = false;

  constructor(deps: NetworkRetryDeps) {
    this.vault = deps.vault;
    this.selfPluginId = deps.selfPluginId;
    this.cancelSignal = deps.cancelSignal;
  }

  // Returns (result, error) — error null on success; the error untouched.
  async run<T>(op: () => Promise<T>): Promise<RetryOutcome<T>> {
    if (this.cancelSignal?.isCancelled) {
      return { result: null, error: new CancelledError() };
    }
    try {
      const result = await op();
      await this.markNetworkRecoveredIfNeeded();
      return { result, error: null };
    } catch (e) {
      return { result: null, error: e };
    }
  }

  private async markNetworkRecoveredIfNeeded(): Promise<void> {
    if (this.clearedThisRun) return;
    this.clearedThisRun = true;
    const p = networkErrorMarkPath(this.vault, this.selfPluginId);
    if (await this.vault.adapter.exists(p)) {
      await this.vault.adapter.remove(p);
    }
  }
}

// Record why the last sync could not reach GitHub (owner, 2026-11-15):
// the mark behind the red sync icon and the Settings line. Written by the
// manager when a drain ends that way; removed by the next run's first
// successful request (NetworkRetry).
export async function writeNetworkErrorMark(
  vault: Vault,
  selfPluginId: string,
  mark: NetworkErrorMark,
): Promise<void> {
  const p = networkErrorMarkPath(vault, selfPluginId);
  const dir = p.slice(0, p.lastIndexOf("/"));
  let acc = "";
  for (const part of dir.split("/")) {
    acc = acc === "" ? part : `${acc}/${part}`;
    if (!(await vault.adapter.exists(acc))) {
      await vault.adapter.mkdir(acc);
    }
  }
  await vault.adapter.write(p, JSON.stringify(mark));
}
