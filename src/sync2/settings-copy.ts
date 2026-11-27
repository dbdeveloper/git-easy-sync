// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// A copy of the plugin's data.json in `.runtime/` — the settings of the LAST
// WORKING connection (owner, 2026-11-21). The "connection settings changed"
// window puts its owner / repository / branch / token back on [Restore].
//
// - Written after a drain ends ok, and only when the copy is missing or its
//   CONTENT differs from data.json (not its date: the copy is always newer).
//   The caller writes it only while the connection fields still match the
//   recorded repository and nobody is editing them — a sync that started
//   before a field was retyped still ends ok, against the old repository,
//   and must not copy the unconfirmed values.
// - No success yet → no copy. Its presence says this device has reached its
//   repository at least once.
// - Never removed on its own; it goes with `.runtime/` (a Reset).
// - It holds the token: never logged, and `.runtime/` never syncs
//   (change-detector.ts, OWN_PLUGIN_SYNCED_FILES).
//
// A torn or unreadable copy reads as "no copy" — the window then restores
// from the recorded identity alone.

import { normalizePath, type Vault } from "obsidian";
import { atomicWriteFile } from "./atomic-write";
import type { GitHubSyncSettings } from "../settings/settings";
import type { RemoteIdentity } from "./hot-metadata";
import { fieldsMatchRecord } from "./engine-connection";
import { refuseIfRetired } from "./live-drains";

export function settingsCopyPath(configDir: string, selfPluginId: string): string {
  return normalizePath(`${configDir}/plugins/${selfPluginId}/.runtime/data.json`);
}

function dataJsonPath(configDir: string, selfPluginId: string): string {
  return normalizePath(`${configDir}/plugins/${selfPluginId}/data.json`);
}

async function readText(vault: Vault, p: string): Promise<string | null> {
  try {
    if (!(await vault.adapter.exists(p))) return null;
    return await vault.adapter.read(p);
  } catch {
    return null;
  }
}

// true when it wrote. Throws only on a failed write (the caller logs it and
// the drain's outcome stays as it was). `accept` judges the very text that
// would be copied, as read from disk — not the settings in memory, which the
// Settings tab changes BEFORE it saves (a check on memory could pass while a
// newer, unconfirmed data.json is the one copied).
export async function writeSettingsCopyIfChanged(
  vault: Vault,
  selfPluginId: string,
  accept?: (onDisk: Partial<GitHubSyncSettings>) => boolean,
): Promise<boolean> {
  refuseIfRetired();
  const source = await readText(vault, dataJsonPath(vault.configDir, selfPluginId));
  if (source === null) return false;
  if (accept) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      return false;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    if (!accept(parsed as Partial<GitHubSyncSettings>)) return false;
  }
  const copyPath = settingsCopyPath(vault.configDir, selfPluginId);
  if ((await readText(vault, copyPath)) === source) return false;
  const dir = normalizePath(`${vault.configDir}/plugins/${selfPluginId}/.runtime`);
  if (!(await vault.adapter.exists(dir))) await vault.adapter.mkdir(dir);
  const bytes = new TextEncoder().encode(source);
  await atomicWriteFile(vault, copyPath, bytes.buffer as ArrayBuffer);
  return true;
}

// After a drain that ended ok: copy data.json — only for the connection that
// just WORKED. Not while the connection fields are being edited, not when
// nothing is recorded, and only when owner / repository / branch name the
// recorded repository — checked in memory AND on the very bytes copied
// (the Settings tab changes memory before it saves). Called by main.ts
// copySettingsAfterSuccessfulSync; the copy is what [Put back old settings]
// restores. true when it wrote.
export async function copySettingsIfWorking(
  vault: Vault,
  selfPluginId: string,
  opts: {
    settings: Partial<GitHubSyncSettings>;
    recorded: RemoteIdentity | null;
    editing: boolean;
  },
): Promise<boolean> {
  if (opts.editing) return false;
  if (!fieldsMatchRecord(opts.settings, opts.recorded)) return false;
  return writeSettingsCopyIfChanged(vault, selfPluginId, (onDisk) =>
    fieldsMatchRecord(onDisk, opts.recorded),
  );
}

export async function readSettingsCopy(
  vault: Vault,
  selfPluginId: string,
): Promise<Partial<GitHubSyncSettings> | null> {
  const text = await readText(vault, settingsCopyPath(vault.configDir, selfPluginId));
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Partial<GitHubSyncSettings>;
  } catch {
    return null;
  }
}
