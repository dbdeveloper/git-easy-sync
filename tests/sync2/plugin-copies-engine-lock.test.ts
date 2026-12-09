// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// The lock in the engine's own stores (chapter 6, two plugin copies; owner,
// 2026-11-27, the "small" variant: the crash-safe write plus the engine
// modules). A retired copy — one whose place a newer copy has taken, or that
// was switched off — starts no write: every write operation of the engine
// begins with refuseIfRetired().
//
// Two layers:
//   - behaviour, for the entry points a test can build cheaply: the retired
//     copy's call rejects with RetiredCopyError and the disk is unchanged;
//   - a pin over EVERY guarded function, read from the source, so a guard
//     that goes missing (or a new write function without one) is seen here.
//
// The test's own module graph plays the OLD copy; a fresh graph
// (vi.resetModules + import) plays the NEW one, which only claims.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { setMockPlatform, Vault } from "../../mock-obsidian";
import { claimCurrentCopy } from "../../src/sync2/live-drains";
import { RetiredCopyError } from "../../src/errors";
import { addRecheckPaths, clearRecheckPaths, dropRecheckPath } from "../../src/sync2/recheck-paths";
import { appendProgress, clearProgress, replayProgress } from "../../src/sync2/vault-step-progress";
import { makeVaultFileReader } from "../../src/sync2/vault-file-reader";
import SyncStore from "../../src/sync2/sync-store";
import DrainJournal from "../../src/sync2/drain-journal";
import HotMetadataStore from "../../src/sync2/hot-metadata";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import CommitStats from "../../src/sync2/commit-stats";
import ConflictStoreV2 from "../../src/sync2/conflict-store-v2";
import { writeSettingsCopyIfChanged } from "../../src/sync2/settings-copy";
import { writeNetworkErrorMark } from "../../src/sync2/network-boundary";
import { removeResetMarker, wipeRuntimeDir } from "../../src/sync2/reset";
import { discardStagedSelfUpdate } from "../../src/sync2/plugin-update-bootloader";
import BatchClaimer, { takeBatchOutOfQueue } from "../../src/sync2/get-batch";
import { rmdirIfPresent } from "../../src/sync2/cross-platform";
import { ensureParentDir } from "../../src/sync2/vault-file-reader";
import { atomicWriteFile } from "../../src/sync2/atomic-write";
import { calculateGitBlobSHA } from "../../src/utils";

const ID = "git-easy-sync";
const PD = `.obsidian/plugins/${ID}`;
const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const KEYS = [
  "git-easy-sync.current-copy",
  "git-easy-sync.atomic-writes-in-flight",
  "git-easy-sync.batch-writes-in-flight",
  "git-easy-sync.drains-in-flight",
];

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const p = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        out[`${p}/`] = "";
        walk(p);
      } else out[p] = fs.readFileSync(path.join(root, p), "utf8");
    }
  };
  walk("");
  return out;
}

describe.each(["desktop", "mobile"] as const)("🔑 a retired copy's engine writes nothing (%s)", (platform) => {
  let root = "";
  let vault: Vault;

  beforeEach(async () => {
    setMockPlatform(platform);
    root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-lock-"));
    vault = new Vault(root);
    // A disk with something in every store, written while this copy was
    // still current.
    claimCurrentCopy();
    fs.mkdirSync(path.join(root, PD, ".runtime"), { recursive: true });
    fs.writeFileSync(path.join(root, "note.md"), "note");
    // A batch in the queue (what taking a batch out of the queue would move).
    fs.mkdirSync(path.join(root, PD, ".runtime/push-queue/20260101000000000"), { recursive: true });
    fs.writeFileSync(path.join(root, PD, ".runtime/push-queue/20260101000000000/meta.json"), "{}");
    // A staged build of ours (what a Reset throws away).
    fs.writeFileSync(path.join(root, PD, "main.ges-tmp.js"), "new build");
    fs.writeFileSync(path.join(root, PD, ".main.js.ges-tmp."), "sha");
    await addRecheckPaths(vault.adapter as never, PD, ["a.md"]);
    await appendProgress(vault.adapter as never, PD, [{ path: "note.md", sha: "1".repeat(40) } as never]);
    await new SyncStore({ vault: vault as never, selfPluginId: ID }).saveBlobToSyncStore(await calculateGitBlobSHA(enc("x")), enc("x"));
    // The newer copy starts: it only claims.
    vi.resetModules();
    const newer = await import("../../src/sync2/live-drains");
    newer.claimCurrentCopy();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    for (const k of KEYS) delete (globalThis as Record<symbol, unknown>)[Symbol.for(k)];
    setMockPlatform("desktop");
    vi.resetModules();
  });

  const cases: Array<[string, () => Promise<unknown>]> = [
    ["crash-safe write", () => atomicWriteFile(vault as never, "note.md", enc("changed"))],
    ["re-ask list: add", () => addRecheckPaths(vault.adapter as never, PD, ["b.md"])],
    ["re-ask list: drop", () => dropRecheckPath(vault.adapter as never, PD, "a.md")],
    ["re-ask list: clear", () => clearRecheckPaths(vault.adapter as never, PD)],
    ["progress: append", () => appendProgress(vault.adapter as never, PD, [{ path: "b.md", sha: "2".repeat(40) } as never])],
    ["progress: clear", () => clearProgress(vault.adapter as never, PD)],
    ["progress: replay (removes the file)", () => replayProgress(vault.adapter as never, PD, (async () => {}) as never) as Promise<unknown>],
    ["vault files: write", () => makeVaultFileReader({ vault: vault as never, selfPluginId: ID, computeSha: calculateGitBlobSHA }).write("note.md", enc("changed"))],
    ["vault files: remove", () => makeVaultFileReader({ vault: vault as never, selfPluginId: ID, computeSha: calculateGitBlobSHA }).remove("note.md")],
    ["vault files: stage a self-update", () => makeVaultFileReader({ vault: vault as never, selfPluginId: ID, computeSha: calculateGitBlobSHA }).stageSelfUpdate(`${PD}/main.js`, enc("build"))],
    ["vault files: remove an empty folder", () => makeVaultFileReader({ vault: vault as never, selfPluginId: ID, computeSha: calculateGitBlobSHA }).removeFolderIfEmpty!(PD)],
    ["blob store: save", async () => new SyncStore({ vault: vault as never, selfPluginId: ID }).saveBlobToSyncStore(await calculateGitBlobSHA(enc("y")), enc("y"))],
    ["blob store: sweep", () => new SyncStore({ vault: vault as never, selfPluginId: ID }).sweep([async () => new Set<string>()]) as Promise<unknown>],
    ["journal: persist", () => new DrainJournal({ vault: vault as never, selfPluginId: ID }).persist({ v: 1 } as never)],
    ["journal: clear", () => new DrainJournal({ vault: vault as never, selfPluginId: ID }).clear()],
    ["hot metadata: update", () => new HotMetadataStore({ vault: vault as never, selfPluginId: ID }).update({ lastSyncCommitSha: "3".repeat(40) } as never)],
    ["baselines: set", () => new FileBaselinesStore({ vault: vault as never, selfPluginId: ID }).setMany([{ path: "note.md", baselineSha: "4".repeat(40), mtime: 1, size: 4 }])],
    ["baselines: clear", () => new FileBaselinesStore({ vault: vault as never, selfPluginId: ID }).clear()],
    ["commit stats: flush", async () => {
      const s = new CommitStats({ vault: vault as never, selfPluginId: ID });
      s.record("read" as never, 10, 1);
      await s.flush();
    }],
    ["conflict ledger: save", () => new ConflictStoreV2({ vault: vault as never, selfPluginId: ID }).save({ v: 2, entries: new Map() } as never)],
    ["settings copy", () => writeSettingsCopyIfChanged(vault as never, ID)],
    ["network failure mark", () => writeNetworkErrorMark(vault as never, ID, { kind: "network", at: 1, message: "x" } as never)],
    ["reset: wipe .runtime", () => wipeRuntimeDir(vault as never, ID)],
    ["reset: remove its marker", () => removeResetMarker(vault as never, ID)],
    ["reset: throw the staged build of ours away", () => discardStagedSelfUpdate(vault.adapter as never, PD)],
    ["batch claimer: claim", () => new BatchClaimer({ vault: vault as never, selfPluginId: ID, syncStore: new SyncStore({ vault: vault as never, selfPluginId: ID }) } as never).getBatch()],
    ["batch claimer: start-up repair", () => new BatchClaimer({ vault: vault as never, selfPluginId: ID, syncStore: new SyncStore({ vault: vault as never, selfPluginId: ID }) } as never).recoverStaleCommitClaims()],
    ["batch queue: take a batch out", () => takeBatchOutOfQueue(vault as never, ID, `${PD}/.runtime/push-queue/20260101000000000`)],
    ["make the folders a file needs", () => ensureParentDir(vault as never, "new-folder/sub/x.md")],
    ["a folder another part may remove too", () => rmdirIfPresent(vault.adapter as never, `${PD}/.runtime/push-queue/20260101000000000`)],
  ];

  it.each(cases)("%s → refused, the disk unchanged", async (_name, call) => {
    const before = snapshot(root);
    await expect(call()).rejects.toBeInstanceOf(RetiredCopyError);
    expect(snapshot(root)).toEqual(before);
  });
});

// Every engine function that writes starts with the guard. The list is the
// "small" variant's scope (owner, 2026-11-27); a function added here without
// a guard, or a guard removed, fails.
describe("🔑 pin: every guarded write function starts with refuseIfRetired()", () => {
  const guarded: Array<[string, RegExp]> = [
    ["atomic-write.ts", /export async function atomicWriteFile\(/],
    ["recheck-paths.ts", /export async function addRecheckPaths\(/],
    ["recheck-paths.ts", /export async function dropRecheckPath\(/],
    ["recheck-paths.ts", /export async function clearRecheckPaths\(/],
    ["vault-step-progress.ts", /export async function appendProgress\(/],
    ["vault-step-progress.ts", /export async function replayProgress\(/],
    ["vault-step-progress.ts", /export async function clearProgress\(/],
    ["vault-file-reader.ts", /async stageSelfUpdate\(path, bytes\) \{/],
    ["vault-file-reader.ts", /async write\(path, bytes\) \{/],
    ["vault-file-reader.ts", /async removeFolderIfEmpty\(folder\) \{/],
    ["vault-file-reader.ts", /async remove\(path\) \{/],
    ["sync-store.ts", /async saveBlobToSyncStore\(sha: string, bytes: ArrayBuffer\)/],
    ["drain-journal.ts", /async persist\(state: DrainState\)/],
    ["drain-journal.ts", /async clear\(\): Promise<void> \{/],
    ["tree-accumulator.ts", /async record\(path: string, sha: string\)/],
    ["tree-accumulator.ts", /async clear\(\): Promise<void> \{/],
    ["hot-metadata.ts", /private async updateNow\(/],
    ["file-baselines.ts", /private async flushBucket\(/],
    ["commit-stats.ts", /async flush\(\): Promise<void> \{/],
    ["sibling-tx.ts", /private async deleteMark\(\)/],
    ["settings-copy.ts", /export async function writeSettingsCopyIfChanged\(/],
    ["gitignore-invariants.ts", /private async write\(path: string, content: string\)/],
    ["conflict-store-v2.ts", /private async writeNow\(payload: ArrayBuffer\)/],
    ["batch-writer.ts", /async writeBatch\(\s*changes: FileChange\[\],/],
    ["batch-writer.ts", /async consolidateIntoTail\(\s*changes: FileChange\[\],/],
    ["batch-writer.ts", /private async removeIfExists\(path: string\)/],
    ["get-batch.ts", /async getBatch\(\): Promise<ClaimedBatch \| null> \{/],
    ["get-batch.ts", /async recoverStaleCommitClaims\(opts: \{ duringSession\?: boolean \} = \{\}\): Promise<void> \{/],
    ["get-batch.ts", /private async repairDir\(dir: string\)/],
    ["get-batch.ts", /export async function takeBatchOutOfQueue\(/],
    ["cross-platform.ts", /export async function rmdirIfPresent\(/],
    ["vault-file-reader.ts", /export async function ensureParentDir\(/],
    ["sync2-manager.ts", /private async removeEmptiedFolders\(oldPath: string\)/],
    ["plugin-update-bootloader.ts", /return async \(from: string, to: string\) => \{/],
    ["gitignore-migration.ts", /^async function finish\(/m],
    ["gitignore-migration.ts", /export async function runMigrationResume\(/],
    ["gitignore-migration.ts", /export async function runMigrationFull\(/],
    ["gitignore-migration.ts", /export async function clearRemotePending\(/],
    ["gitignore-migration.ts", /^async function renameSourcesAway\(/m],
    ["gitignore-migration.ts", /^async function noteUnoffered\(/m],
    ["gitignore-migration.ts", /^async function clearUnoffered\(/m],
    ["reset.ts", /export async function removeKeepSettingsResetMarker\(/],
    ["reset.ts", /^async function writeResetMarker\(/m],
    ["reset.ts", /export async function wipeRuntimeDir\(/],
    ["reset.ts", /export async function removeResetMarker\(/],
    ["plugin-update-bootloader.ts", /export async function discardStagedSelfUpdate\(/],
    ["network-boundary.ts", /export async function writeNetworkErrorMark\(/],
    ["drain-deps.ts", /removeBatchDir: async \(dir\) => \{/],
    // The forbidden-name rename (chapter 3, 2026-11-29: dot-paths renamed
    // plainly by the engine itself); per item inside the scan's loop.
    ["sync2-manager.ts", /private async sanitizeOne\(path: string\): Promise<string> \{/],
  ];
  it.each(guarded)("%s: %s", (file, decl) => {
    const src = fs.readFileSync(path.join(__dirname, "../../src/sync2", file), "utf8");
    const m = decl.exec(src);
    expect(m, "declaration found").not.toBeNull();
    // The body starts after the first line, from the declaration on, that
    // ends with "{" (a parameter list or a return type may hold braces).
    const lines = src.slice(m!.index).split("\n");
    const open = lines.findIndex((l) => l.trimEnd().endsWith("{"));
    const first = lines.slice(open + 1).find((l) => l.trim() !== "" && !l.trim().startsWith("//"));
    expect(first?.trim()).toBe("refuseIfRetired();");
  });

  it("inside loops of independent writes, every item is checked: the store sweep, the .gitkeep placement", () => {
    const store = fs.readFileSync(path.join(__dirname, "../../src/sync2/sync-store.ts"), "utf8");
    expect(store).toMatch(/refuseIfRetired\(\);\s*if \(this\.isPinned\(sha\)\) return false;/);
    const manager = fs.readFileSync(path.join(__dirname, "../../src/sync2/sync2-manager.ts"), "utf8");
    expect(manager).toMatch(/for \(const folder of plan\.visited\) \{\s*refuseIfRetired\(\);/);
  });
});
