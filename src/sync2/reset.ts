// RESET-PLUGIN core (SYNC2-RESET-PLUGIN.md, Phase 1.6).
//
// D1: reset destroys the whole `.runtime/` directory — not per-store
// API cleanup — so every current AND future runtime artifact dies
// without being individually remembered here. D4 (reversed by the
// owner, 2026-08-30): the vault is NOT touched — `*.conflict-from-*`
// sibling files stay in place; a later re-enable picks them up as
// synthetic conflicts.
//
// O6 crash protocol (owner's final design): reset STARTS by writing
// `<configDir>/plugins/<id>/.reset-in-progress` — TOP-LEVEL in the
// plugin dir, dot-prefixed — and the marker dies LAST, after the
// settings (data.json) cleanup, so it covers the WHOLE reset. Why
// top-level is safe despite the 2026-07-03 BRAT reload-loop history
// (autosave-store.ts): the leading dot hides the file from Obsidian's
// index/watcher, and the self-plugin gitignore is an allowlist
// (`*` + !main.js/!manifest.json/!styles.css/!.gitignore), so sync
// can never pick it up. Living OUTSIDE `.runtime/` also collapses the
// wipe to a single recursive rmdir — no ordering games.
//
// Onload: a surviving marker means an interrupted reset the user had
// already confirmed — the caller (main.ts, BEFORE any store loads and
// BEFORE the token latch is constructed) replays the tail:
// staged build of ours removed → wipe → settings = DEFAULTS →
// removeResetMarker — all before the self-update bootloader.
//
// O4: reset creates NOTHING — every store re-creates its directories
// lazily on first write.

import { normalizePath, type Vault } from "obsidian";
import { refuseIfRetired } from "./live-drains";
import { discardStagedSelfUpdate } from "./plugin-update-bootloader";

export const RESET_MARKER_NAME = ".reset-in-progress";
// The "repository settings changed" window's Reset — everything EXCEPT the
// settings (owner, 2026-11-21). Its OWN marker, never a kind written into
// the one above: a power loss can leave a marker file empty, and an empty
// .reset-in-progress means the full Reset — the next start would erase the
// token and the connection fields the person just typed.
export const KEEP_SETTINGS_RESET_MARKER_NAME = ".reset-keep-settings-in-progress";

function pluginDir(vault: Vault, selfPluginId: string): string {
  return normalizePath(`${vault.configDir}/plugins/${selfPluginId}`);
}

function runtimeDir(vault: Vault, selfPluginId: string): string {
  return normalizePath(`${pluginDir(vault, selfPluginId)}/.runtime`);
}

function markerPath(vault: Vault, selfPluginId: string): string {
  return normalizePath(
    `${pluginDir(vault, selfPluginId)}/${RESET_MARKER_NAME}`,
  );
}

function keepSettingsMarkerPath(vault: Vault, selfPluginId: string): string {
  return normalizePath(
    `${pluginDir(vault, selfPluginId)}/${KEEP_SETTINGS_RESET_MARKER_NAME}`,
  );
}

export async function hasKeepSettingsResetMarker(
  vault: Vault,
  selfPluginId: string,
): Promise<boolean> {
  return vault.adapter.exists(keepSettingsMarkerPath(vault, selfPluginId));
}

export async function removeKeepSettingsResetMarker(
  vault: Vault,
  selfPluginId: string,
): Promise<void> {
  refuseIfRetired();
  const marker = keepSettingsMarkerPath(vault, selfPluginId);
  if (await vault.adapter.exists(marker)) await vault.adapter.remove(marker);
}

export async function hasResetMarker(
  vault: Vault,
  selfPluginId: string,
): Promise<boolean> {
  return vault.adapter.exists(markerPath(vault, selfPluginId));
}

async function writeResetMarker(
  vault: Vault,
  selfPluginId: string,
  keepSettings = false,
): Promise<void> {
  refuseIfRetired();
  // The plugin dir always exists in production (our own code runs
  // from it); the segment walk covers tests.
  const dir = pluginDir(vault, selfPluginId);
  let acc = "";
  for (const part of dir.split("/")) {
    acc = acc === "" ? part : `${acc}/${part}`;
    if (!(await vault.adapter.exists(acc))) await vault.adapter.mkdir(acc);
  }
  await vault.adapter.write(
    keepSettings ? keepSettingsMarkerPath(vault, selfPluginId) : markerPath(vault, selfPluginId),
    "",
  );
}

// D1 wipe: one recursive rmdir. Idempotent — a missing dir is fine.
export async function wipeRuntimeDir(
  vault: Vault,
  selfPluginId: string,
): Promise<void> {
  refuseIfRetired();
  const dir = runtimeDir(vault, selfPluginId);
  if (!(await vault.adapter.exists(dir))) return;
  await vault.adapter.rmdir(dir, true);
}

// The LAST step of reset, called only after the settings (data.json)
// cleanup. Idempotent.
export async function removeResetMarker(
  vault: Vault,
  selfPluginId: string,
): Promise<void> {
  refuseIfRetired();
  const marker = markerPath(vault, selfPluginId);
  if (await vault.adapter.exists(marker)) {
    await vault.adapter.remove(marker);
  }
}

export interface ResetDeps {
  vault: Vault;
  selfPluginId: string;
  // O3 (owner decision): a running drain is CANCELLED, not waited out
  // passively and not a reason to refuse — the user already confirmed
  // the stop. `.runtime/` is never wiped under a live drain.
  cancelDrain(): void;
  isDrainRunning(): boolean;
  // H15 (owner, 2026-11-20, option b): the manager's hold. While it stands
  // no Sync, drain or commit starts and the commit scan in flight stops at
  // its next file; the wipe waits for isIdleForReset() — nothing running
  // and no commit section open — not merely for the drain. Optional for
  // compositions without a manager (they keep the drain-only wait).
  holdForReset?(): void;
  releaseResetHold?(): void;
  isIdleForReset?(): boolean;
  // In-memory re-initialization of every store that caches runtime
  // state (hot metadata, baselines cache, invariant state, conflict
  // index, pending deletions, conflict counter). Runs AFTER the wipe;
  // without it, write-through would resurrect pre-reset ghosts from
  // RAM — the spec §1's original motivating bug.
  reinitStores(): Promise<void>;
  // Called once quiet is reached — the Reset is now certain — right before
  // the marker and the wipe (owner, 2026-11-21: every Reset closes the diff
  // editors and History lists; a Reset that gives up closes nothing).
  onQuiet?(): void;
}

export type ResetOutcome = "done" | "drain-stuck";

// The runtime half of reset (O2/O6 order): drain guard → marker →
// wipe → in-memory re-init. The caller owns the rest, IN THIS ORDER:
// token-latch clear → settings = DEFAULTS → removeResetMarker (dies
// last) → scheduler restart.
export async function resetRuntimeState(
  deps: ResetDeps,
  // keepSettings: the window's Reset (owner, 2026-11-21). Its own marker,
  // and nothing is left for the caller to finish — the settings stay — so
  // the marker goes right after the in-memory re-init.
  opts?: { drainWaitMs?: number; pollMs?: number; keepSettings?: boolean },
): Promise<ResetOutcome> {
  const drainWaitMs = opts?.drainWaitMs ?? 60_000;
  const pollMs = opts?.pollMs ?? 200;

  deps.holdForReset?.();
  try {
    const idle = (): boolean =>
      deps.isIdleForReset ? deps.isIdleForReset() : !deps.isDrainRunning();
    if (deps.isDrainRunning()) deps.cancelDrain();
    const deadline = Date.now() + drainWaitMs;
    while (!idle()) {
      if (Date.now() > deadline) return "drain-stuck";
      await new Promise((r) => setTimeout(r, pollMs));
    }

    deps.onQuiet?.();
    const keepSettings = opts?.keepSettings ?? false;
    await writeResetMarker(deps.vault, deps.selfPluginId, keepSettings);
    // The staged build of our own plugin goes too (owner, 2026-11-27,
    // chapter 6) — after the marker, so a cut is finished at the next start
    // before the bootloader could install any of it.
    await discardStagedSelfUpdate(deps.vault.adapter, pluginDir(deps.vault, deps.selfPluginId));
    await wipeRuntimeDir(deps.vault, deps.selfPluginId);
    await deps.reinitStores();
    if (keepSettings) await removeKeepSettingsResetMarker(deps.vault, deps.selfPluginId);
    return "done";
  } finally {
    // Every way out — done, stuck, or a throw — gives the plugin back.
    deps.releaseResetHold?.();
  }
}
