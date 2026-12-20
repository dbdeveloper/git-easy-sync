// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// "Commit" and "Commit active file" decide the same way (owner, 2026-11-29,
// chapter 3). The detector's own suite pairs findChanges with
// findChangeForPath; this one pairs the two COMMANDS through the whole
// manager — the syncable check, the forbidden-name rename, the zero-byte
// guard, the batch writer and the queue the next Commit compares against —
// wired as main.ts wires them: the detector's queue is the manager's own,
// its conflict reference a stub of the conflict analyzer.
//
// Every scenario is set up the same way in two separate vaults; one runs
// the full Commit, the other the one-file Commit of the scenario's file.
// What lands in the queue for that file must be the same in both — and the
// expected answer, so that both being wrong the same way still fails.
//
// The one deliberate difference is not paired here: only the full Commit
// writes .gitkeep files (owner, 2026-10-29; kept 2026-11-29).

import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import WorkerClient from "../../src/worker/worker-client";
import { Sync2Manager } from "../../src/sync2/sync2-manager";
import SyncStore from "../../src/sync2/sync-store";
import DrainJournal from "../../src/sync2/drain-journal";
import ConflictStoreV2 from "../../src/sync2/conflict-store-v2";
import SiblingTx from "../../src/sync2/sibling-tx";
import BatchWriter from "../../src/sync2/batch-writer";
import HotMetadataStore from "../../src/sync2/hot-metadata";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import ChangeDetector from "../../src/sync2/change-detector";
import GI from "../../src/gi";
import { calculateGitBlobSHA } from "../../src/utils";
import { mergeText } from "../../src/sync2/three-way-merge";
import { BATCH_META_FILE, parseBatchMetafile } from "../../src/sync2/batch-metafile";
import manifest from "../../manifest.json";

const PLUGIN_ID = manifest.id;
const CONFIG_DIR = ".obsidian";
const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
const sha = (t: string) => calculateGitBlobSHA(enc(t));

interface World {
  dir: string;
  manager: Sync2Manager;
  baselines: FileBaselinesStore;
  syncStore: SyncStore;
  // The conflict analyzer's answer: path → the conflict branch's sha
  // (null: deleted there); absent = not in conflict.
  conflicts: Map<string, string | null>;
}

const worlds: string[] = [];
afterEach(() => {
  for (const d of worlds.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function world(opts: { autoCanonicalize?: boolean } = {}): Promise<World> {
  const dir = mkdtempSync(path.join(tmpdir(), "commit-paired-"));
  worlds.push(dir);
  fs.mkdirSync(path.join(dir, CONFIG_DIR), { recursive: true });
  const vault = new Vault(dir);
  const auto = () => opts.autoCanonicalize ?? false;
  const syncStore = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
  const journal = new DrainJournal({ vault: vault as never, selfPluginId: PLUGIN_ID });
  const conflictStore = new ConflictStoreV2({ vault: vault as never, selfPluginId: PLUGIN_ID });
  await conflictStore.load();
  const siblingTx = new SiblingTx({
    vault: vault as never,
    selfPluginId: PLUGIN_ID,
    store: conflictStore,
    computeSha: calculateGitBlobSHA,
    generateGuid: () => "g",
  });
  const hotMeta = new HotMetadataStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
  await hotMeta.load();
  const baselines = new FileBaselinesStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
  const conflicts = new Map<string, string | null>();
  let manager!: Sync2Manager;
  const detector = new ChangeDetector({
    vault: vault as never,
    hotMeta,
    baselines,
    gi: new GI(dir),
    configDir: CONFIG_DIR,
    selfPluginId: PLUGIN_ID,
    vaultRoot: dir,
    syncConfigDir: () => true,
    syncStore,
    autoCanonicalize: auto,
    queue: {
      peekLatestPathSha: (p: string) => manager.peekLatestPathSha(p),
      paths: () => manager.queuedPaths(),
    },
    conflictBaseSha: (p: string) => (conflicts.has(p) ? conflicts.get(p) : undefined),
  });
  const batchWriter = new BatchWriter({
    workerClient: new WorkerClient(),
    vault: vault as never,
    selfPluginId: PLUGIN_ID,
    syncStore,
    autoCanonicalize: auto,
    logger: { info: () => {}, warn: () => {} },
  });
  manager = new Sync2Manager({
    vault: vault as never,
    selfPluginId: PLUGIN_ID,
    configDir: CONFIG_DIR,
    client: {} as never,
    worker: {
      computeGitBlobSHA: calculateGitBlobSHA,
      decodeBase64: async (b64) => Uint8Array.from(Buffer.from(b64, "base64")).buffer as ArrayBuffer,
      mergeText: async (o, b, t) => mergeText(o, b, t),
    },
    hotMeta,
    baselines,
    detector,
    batchWriter,
    syncStore,
    journal,
    conflictStore,
    siblingTx,
    isSyncable: () => true,
    heldBy: async () => null,
    linkHolding: async () => null,
    gitignoreSeeds: { matches: () => false },
    mainBranch: () => "main",
    deviceLabel: () => "paired-test",
    maxAutoMergeFileSize: () => 1_000_000,
    accumulateOfflineSyncs: () => false,
    tokenExpired: async () => false,
    renameFile: async (from: string, to: string) => {
      fs.renameSync(path.join(dir, from), path.join(dir, to));
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    drainFn: async () => {
      throw new Error("no drain in this suite");
    },
  });
  return { dir, manager, baselines, syncStore, conflicts };
}

const put = (w: World, p: string, content: string, mtimeMs?: number): void => {
  const abs = path.join(w.dir, p);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  if (mtimeMs !== undefined) fs.utimesSync(abs, mtimeMs / 1000, mtimeMs / 1000);
};
const remove = (w: World, p: string): void => fs.rmSync(path.join(w.dir, p));
// What GitHub has: mtime 1 never equals a file's, so the stat shortcut
// stays out of the way unless a scenario sets it up on purpose.
const onGitHub = async (w: World, p: string, content: string, mtime = 1): Promise<void> => {
  await w.baselines.setMany([
    { path: p, baselineSha: await sha(content), mtime, size: Buffer.byteLength(content) },
  ]);
};

const queueRoot = (w: World) => path.join(w.dir, CONFIG_DIR, "plugins", PLUGIN_ID, ".runtime", "push-queue");
const batchIds = (w: World): string[] => (fs.existsSync(queueRoot(w)) ? fs.readdirSync(queueRoot(w)).sort() : []);
// Path → recorded sha (null: a deletion), over the batches made since `before`.
const recordedSince = (w: World, before: string[]): Record<string, string | null> => {
  const out: Record<string, string | null> = {};
  for (const id of batchIds(w).filter((b) => !before.includes(b))) {
    const meta = parseBatchMetafile(fs.readFileSync(path.join(queueRoot(w), id, BATCH_META_FILE), "utf8"));
    for (const e of meta!.entries) out[e.path] = e.sha;
  }
  return out;
};

interface Scenario {
  name: string;
  file?: string; // the file "Commit active file" is run on (default a.md)
  compare?: string[]; // the paths compared (default: the file)
  autoCanonicalize?: boolean;
  setup: (w: World) => Promise<void>;
  // What the queue gets for the compared paths: sha, null (a deletion), or
  // absent (nothing recorded).
  expected: () => Promise<Record<string, string | null>>;
}

const T = 1_700_000_000_000;
const scenarios: Scenario[] = [
  {
    name: "a plain edit",
    setup: async (w) => {
      await onGitHub(w, "a.md", "v1\n");
      put(w, "a.md", "v2\n");
    },
    expected: async () => ({ "a.md": await sha("v2\n") }),
  },
  {
    name: "a plain deletion",
    setup: async (w) => onGitHub(w, "a.md", "v1\n"),
    expected: async () => ({ "a.md": null }),
  },
  {
    name: "a new file",
    setup: async (w) => put(w, "a.md", "new\n"),
    expected: async () => ({ "a.md": await sha("new\n") }),
  },
  {
    name: "unchanged, same mtime and size as on GitHub → nothing",
    setup: async (w) => {
      put(w, "a.md", "v1\n", T);
      await onGitHub(w, "a.md", "v1\n", T);
    },
    expected: async () => ({}),
  },
  {
    name: "the file equals the edit already queued → nothing",
    setup: async (w) => {
      await onGitHub(w, "a.md", "v1\n");
      put(w, "a.md", "v2\n");
      await w.manager.commitOnly();
    },
    expected: async () => ({}),
  },
  {
    name: "🔑 back to GitHub's version after an edit was queued → recorded (the revert)",
    setup: async (w) => {
      await onGitHub(w, "a.md", "v1\n");
      put(w, "a.md", "v2\n");
      await w.manager.commitOnly();
      put(w, "a.md", "v1\n");
    },
    expected: async () => ({ "a.md": await sha("v1\n") }),
  },
  {
    name: "🔑 …even with the same mtime and size as on GitHub",
    setup: async (w) => {
      await onGitHub(w, "a.md", "v1\n", T);
      put(w, "a.md", "v2\n", T + 1000);
      await w.manager.commitOnly();
      put(w, "a.md", "v1\n", T);
    },
    expected: async () => ({ "a.md": await sha("v1\n") }),
  },
  {
    name: "🔑 a deletion already queued is not recorded again",
    setup: async (w) => {
      await onGitHub(w, "a.md", "v1\n");
      await w.manager.commitOnly();
    },
    expected: async () => ({}),
  },
  {
    name: "deleted while its deletion waits, then put back as on GitHub → recorded",
    setup: async (w) => {
      await onGitHub(w, "a.md", "v1\n");
      await w.manager.commitOnly();
      put(w, "a.md", "v1\n");
    },
    expected: async () => ({ "a.md": await sha("v1\n") }),
  },
  {
    name: "🔑 a new file committed, then deleted before it was sent → its deletion",
    setup: async (w) => {
      put(w, "a.md", "here for a moment\n");
      await w.manager.commitOnly();
      remove(w, "a.md");
    },
    expected: async () => ({ "a.md": null }),
  },
  {
    name: "🔑 in conflict, unchanged against the conflict branch → nothing",
    setup: async (w) => {
      await onGitHub(w, "a.md", "main\n");
      put(w, "a.md", "theirs\n");
      w.conflicts.set("a.md", await sha("theirs\n"));
    },
    expected: async () => ({}),
  },
  {
    name: "in conflict, changed against the conflict branch → recorded",
    setup: async (w) => {
      await onGitHub(w, "a.md", "main\n");
      put(w, "a.md", "resolved\n");
      w.conflicts.set("a.md", await sha("theirs\n"));
    },
    expected: async () => ({ "a.md": await sha("resolved\n") }),
  },
  {
    name: "🔑 a forbidden name: renamed to the safe name, and that name is recorded",
    file: "a:b.md",
    compare: ["a:b.md", "a꞉b.md"],
    setup: async (w) => put(w, "a:b.md", "x\n"),
    expected: async () => ({ "a꞉b.md": await sha("x\n") }),
  },
  {
    name: "excluded by .gitignore → nothing",
    setup: async (w) => {
      put(w, ".gitignore", "a.md\n");
      put(w, "a.md", "secret\n");
    },
    expected: async () => ({}),
  },
  {
    name: "a note owed its canonical form → its canonical bytes",
    autoCanonicalize: true,
    setup: async (w) => put(w, "a.md", "x\r\ny\r\n"),
    expected: async () => ({ "a.md": await sha("x\ny\n") }),
  },
  {
    name: "emptied to 0 bytes with the last good bytes at hand → put back, nothing recorded",
    setup: async (w) => {
      await onGitHub(w, "a.md", "v1\n");
      await w.syncStore.saveBlobToSyncStore(await sha("v1\n"), enc("v1\n"));
      put(w, "a.md", "");
    },
    expected: async () => ({}),
  },
];

describe("🔑 'Commit' and 'Commit active file' record the same", () => {
  it.each(scenarios)("$name", async (s) => {
    const file = s.file ?? "a.md";
    const compare = s.compare ?? [file];
    const pick = (r: Record<string, string | null>) =>
      Object.fromEntries(Object.entries(r).filter(([p]) => compare.includes(p)));

    const full = await world({ autoCanonicalize: s.autoCanonicalize });
    await s.setup(full);
    const fullBefore = batchIds(full);
    await full.manager.commitOnly();
    const byFull = pick(recordedSince(full, fullBefore));

    const one = await world({ autoCanonicalize: s.autoCanonicalize });
    await s.setup(one);
    const oneBefore = batchIds(one);
    await one.manager.commitFile(file);
    const byOne = pick(recordedSince(one, oneBefore));

    expect(byOne, "the one-file Commit records what the full Commit records").toEqual(byFull);
    expect(byFull, "and both record what is right").toEqual(await s.expected());
  });
});

// The empty-note guard puts back the version the Commit compares the note
// with — the queue's newest, else the conflict branch's while a conflict is
// in force, else GitHub's (owner, 2026-11-30, chapter 3). It used to put
// back GitHub's version only: over an edit waiting in the queue, the next
// Commit then recorded the older text again; a note that exists only in the
// queue had nothing to restore and its empty version was recorded. A
// reference that says "deleted" has nothing to put back either: an empty
// note made where one was deleted is the person's own.
describe("🔑 the empty-note guard puts back the version the Commit compares with", () => {
  const commands = [
    ["Commit", (w: World) => w.manager.commitOnly()],
    ["Commit active file", (w: World) => w.manager.commitFile("a.md")],
  ] as const;
  const read = (w: World): string => fs.readFileSync(path.join(w.dir, "a.md"), "utf8");
  const stored = async (w: World, content: string): Promise<void> =>
    w.syncStore.saveBlobToSyncStore(await sha(content), enc(content));

  it.each(commands)("%s: an edit waiting in the queue is put back, not GitHub's older version", async (_n, run) => {
    const w = await world();
    await onGitHub(w, "a.md", "v1\n");
    await stored(w, "v1\n");
    put(w, "a.md", "v2\n");
    await w.manager.commitOnly();
    put(w, "a.md", "");
    const before = batchIds(w);
    await run(w);
    expect(read(w)).toBe("v2\n");
    expect(recordedSince(w, before)).toEqual({});
    await w.manager.commitOnly();
    expect(recordedSince(w, before), "the next Commit finds nothing").toEqual({});
    expect(await w.manager.peekLatestPathSha("a.md")).toBe(await sha("v2\n"));
  });

  it.each(commands)("%s: a note that exists only in the queue is put back", async (_n, run) => {
    const w = await world();
    put(w, "a.md", "new\n");
    await w.manager.commitOnly();
    put(w, "a.md", "");
    const before = batchIds(w);
    await run(w);
    expect(read(w)).toBe("new\n");
    expect(recordedSince(w, before)).toEqual({});
    await w.manager.commitOnly();
    expect(recordedSince(w, before), "the next Commit finds nothing").toEqual({});
  });

  it.each(commands)("%s: in conflict, the conflict branch's version is put back, not main's", async (_n, run) => {
    const w = await world();
    await onGitHub(w, "a.md", "main\n");
    await stored(w, "main\n");
    await stored(w, "theirs\n");
    w.conflicts.set("a.md", await sha("theirs\n"));
    put(w, "a.md", "");
    const before = batchIds(w);
    await run(w);
    expect(read(w)).toBe("theirs\n");
    expect(recordedSince(w, before)).toEqual({});
    await w.manager.commitOnly();
    expect(recordedSince(w, before), "the next Commit finds nothing").toEqual({});
  });

  it.each(commands)("%s: deleted and its deletion queued, then an empty note made there → stays empty", async (_n, run) => {
    const w = await world();
    await onGitHub(w, "a.md", "v1\n");
    await stored(w, "v1\n");
    await w.manager.commitOnly(); // the deletion is queued
    put(w, "a.md", "");
    const before = batchIds(w);
    await run(w);
    expect(read(w)).toBe("");
    expect(recordedSince(w, before)).toEqual({ "a.md": await sha("") });
  });

  it.each(commands)("%s: in conflict and deleted on the conflict branch, an empty note → stays empty", async (_n, run) => {
    const w = await world();
    await onGitHub(w, "a.md", "main\n");
    await stored(w, "main\n");
    w.conflicts.set("a.md", null);
    put(w, "a.md", "");
    const before = batchIds(w);
    await run(w);
    expect(read(w)).toBe("");
    expect(recordedSince(w, before)).toEqual({ "a.md": await sha("") });
  });
});
