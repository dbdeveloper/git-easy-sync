// @vitest-environment happy-dom
//
// TODO 63 — the plugin's side of the History cache: opening a version goes
// through HistoryCache (one request per version while its tab is open), and
// closing a History tab / starting the plugin releases the cache of files
// with no tab, then sweeps.
//
// The instance comes from Object.create(prototype) (no onload graph — see
// project-main-ts-unit-testable) with only the fields the methods read.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import GitHubSyncPlugin from "../src/main";
import { Vault } from "../mock-obsidian";
import SyncStore from "../src/sync2/sync-store";
import { HistoryCache } from "../src/diff2/history-cache";
import { calculateGitBlobSHA } from "../src/utils";

const PLUGIN_ID = "git-easy-sync";
const quiet = { info() {}, warn() {}, error() {} };

describe("fetchHistoryVersionBytes through the History cache", () => {
  let dir: string;
  let requests: number;
  let p: any;
  let remote: string | null;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "main-history-cache-"));
    fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
    const vault = new Vault(dir);
    const syncStore = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    requests = 0;
    remote = "version text";
    p = Object.create(GitHubSyncPlugin.prototype);
    p.logger = quiet;
    p.app = { workspace: { getLeavesOfType: () => [] } };
    p.deletedHistoryVersions = new Set<string>();
    p.batchHistorySource = {};
    p.workerClient = {
      decodeBase64: async (b64: string) =>
        Uint8Array.from(Buffer.from(b64, "base64")).buffer as ArrayBuffer,
      computeGitBlobSHA: calculateGitBlobSHA,
    };
    p.githubClient = {
      getContentsAtRef: async () => {
        requests += 1;
        if (remote === null) return null;
        const bytes = new TextEncoder().encode(remote).buffer as ArrayBuffer;
        return {
          content: Buffer.from(remote).toString("base64"),
          sha: await calculateGitBlobSHA(bytes),
        };
      },
    };
    p.historyCache = new HistoryCache({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      computeSha: calculateGitBlobSHA,
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const version = { local: false, id: "c1", date: 0, deviceLabel: "x" };

  it("🔑 two opens of one version → ONE request; the same bytes both times", async () => {
    const a = await p.fetchHistoryVersionBytes("a.md", version);
    const b = await p.fetchHistoryVersionBytes("a.md", version);
    expect(requests).toBe(1);
    expect(new TextDecoder().decode(b.bytes)).toBe("version text");
    expect(a.deleted).toBe(false);
  });

  it("a version where the file is absent: no second request, and the row is marked deleted both times", async () => {
    remote = null;
    expect((await p.fetchHistoryVersionBytes("a.md", version)).deleted).toBe(true);
    p.deletedHistoryVersions.clear(); // as after a restart: the mark lives in memory
    expect((await p.fetchHistoryVersionBytes("a.md", version)).deleted).toBe(true);
    expect(requests).toBe(1);
    expect(p.deletedHistoryVersions.has("a.md\0c1")).toBe(true);
  });
});

describe("releaseClosedHistoryTabs — tab close and plugin start", () => {
  let reconciled: Array<{ paths: string[]; startup: boolean }>;
  let sweeps: number;
  let removedNext: number;
  let p: any;
  const leaf = (path?: string) => ({ getViewState: () => ({ state: path ? { path } : {} }) });

  beforeEach(() => {
    reconciled = [];
    sweeps = 0;
    removedNext = 1;
    p = Object.create(GitHubSyncPlugin.prototype);
    p.logger = quiet;
    p.unloading = false;
    p.historyCache = {
      reconcile: async (paths: Iterable<string>, opts: { startup: boolean }) => {
        reconciled.push({ paths: [...paths], startup: opts.startup });
        return removedNext;
      },
    };
    p.sync2Manager = { sweepStore: async () => void (sweeps += 1) };
  });

  it("🔑 a tab close: every OTHER History tab counts as open (the closing one may still be listed)", async () => {
    const closing = leaf("a.md");
    p.app = { workspace: { getLeavesOfType: () => [closing, leaf("b.md"), leaf()] } };
    await p.releaseClosedHistoryTabs({ startup: false, except: closing });
    expect(reconciled).toEqual([{ paths: ["b.md"], startup: false }]);
    expect(sweeps).toBe(1);
  });

  it("a tab close that released nothing → no sweep", async () => {
    removedNext = 0;
    p.app = { workspace: { getLeavesOfType: () => [] } };
    await p.releaseClosedHistoryTabs({ startup: false });
    expect(sweeps).toBe(0);
  });

  it("plugin start → always a sweep (it also clears what a crash left)", async () => {
    removedNext = 0;
    p.app = { workspace: { getLeavesOfType: () => [leaf("a.md")] } };
    await p.releaseClosedHistoryTabs({ startup: true });
    expect(reconciled).toEqual([{ paths: ["a.md"], startup: true }]);
    expect(sweeps).toBe(1);
  });

  it("🔑 during a disable nothing is released (a fast reload brings the tabs back)", async () => {
    p.unloading = true;
    p.app = { workspace: { getLeavesOfType: () => [] } };
    await p.releaseClosedHistoryTabs({ startup: false });
    expect(reconciled).toEqual([]);
    expect(sweeps).toBe(0);
  });

  it("a failure never escapes", async () => {
    p.app = { workspace: { getLeavesOfType: () => [] } };
    p.historyCache.reconcile = async () => {
      throw new Error("disk");
    };
    await expect(p.releaseClosedHistoryTabs({ startup: true })).resolves.toBeUndefined();
  });
});
