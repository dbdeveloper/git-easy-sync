// The pure half of scripts/live-test.ts (`pnpm test:live`), unit-tested in
// tests/scripts/live-test-plan.test.ts.

import * as path from "path";
import { CONFLICT_BRANCH_PREFIX } from "../src/sync2/conflict-branch";

export const LIVE_FILE = "tests/integration/live/live-cold-start.test.ts";

/** The driver's shapes, in the order a round runs them: each one starts from
 *  the vault the one before it left. */
export const SHAPES = ["adoption", "gate", "scope-ladder"] as const;
export type Shape = (typeof SHAPES)[number];

/** How the driver runs one user sync — the integration suite's two shapes:
 *  "sync" is [Sync] (syncAll); "split" is [Commit], then [Sync] with "Sync
 *  starts with commit" off (commitOnly, then resumeQueue). */
export type LiveMode = "sync" | "split";

/** The round's mode, read as the suite reads it (`pnpm test:live:split`
 *  sets INT_SYNC_MODE=split). */
export function liveSyncMode(env: NodeJS.ProcessEnv): LiveMode {
  return env.INT_SYNC_MODE === "split" ? "split" : "sync";
}

/** Requests a round may need, with room to spare: a measured round of all
 *  three shapes took about 140. */
export const LIMIT_FLOOR = 500;

/** The integration suite's variables. In the driver's environment they are
 *  present and EMPTY: with them set, the suite's teardown sweeps the int-test
 *  repo's branches and deletes the bootstrap repo — which would break an
 *  integration run going on at the same time. Removing them is not enough:
 *  the integration config loads .env.test, which fills in a key that is
 *  missing but never one that is set. */
export const SUITE_VARS = [
  "GITHUB_TOKEN",
  "GITHUB_BOOTSTRAP_TOKEN",
  "INT_TEST_OWNER",
  "INT_TEST_REPO",
  "INT_BOOTSTRAP_TEST_REPO",
] as const;

/** The environment of one shape's run. The vault, the branch and the sync
 *  mode are always the round's own, whatever the caller's environment says. */
export function driverEnv(
  base: NodeJS.ProcessEnv,
  run: { vault: string; branch: string; shape: Shape; mode: LiveMode },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of SUITE_VARS) env[key] = "";
  env.LIVE_VAULT_PATH = run.vault;
  env.LIVE_BRANCH = run.branch;
  env.LIVE_SHAPE = run.shape;
  env.LIVE_DRIFT = "1";
  env.INT_SYNC_MODE = run.mode;
  return env;
}

function two(n: number): string {
  return (n < 10 ? "0" : "") + n;
}

/** `20261205-013012` — local time, for folder and branch names. */
export function runStamp(d: Date): string {
  return (
    `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-` +
    `${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`
  );
}

export function scratchBranchName(mode: LiveMode, stamp: string): string {
  return `live-${mode}-${stamp}`;
}

/** The branches a round deletes: its own scratch branch, and the conflict
 *  branches that did not exist before it (a manual conflict makes one).
 *  Nothing else — the repository may hold branches of other devices. */
export function branchesToDelete(
  before: ReadonlySet<string>,
  now: readonly string[],
  scratch: string,
): string[] {
  return now
    .filter((b) => b === scratch || (b.startsWith(CONFLICT_BRANCH_PREFIX) && !before.has(b)))
    .sort();
}

/** What of our plugin's own folder the copy keeps: the files that sync.
 *  Its settings hold the device's GitHub token, and its runtime folder holds
 *  the device's state — neither goes into a temporary copy. */
export const OWN_KEPT = new Set(["main.js", "manifest.json", "styles.css", ".gitignore"]);

/** Whether a vault-relative path ("/"-separated, "" for the root) is copied. */
export function keepInCopy(rel: string, configDir: string, self: string): boolean {
  const own = `${configDir}/plugins/${self}`;
  if (rel === own || !rel.startsWith(`${own}/`)) return true;
  return OWN_KEPT.has(rel.slice(own.length + 1));
}

/** The two scope settings of our data.json — all the driver reads from it.
 *  Anything else, the token first, is left behind. */
export function scopeSettingsOnly(raw: unknown): { syncConfigDir?: boolean; pushPluginsDataJson?: boolean } {
  const out: { syncConfigDir?: boolean; pushPluginsDataJson?: boolean } = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.syncConfigDir === "boolean") out.syncConfigDir = r.syncConfigDir;
  if (typeof r.pushPluginsDataJson === "boolean") out.pushPluginsDataJson = r.pushPluginsDataJson;
  return out;
}

export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}
