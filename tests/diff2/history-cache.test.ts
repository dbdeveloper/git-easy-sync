import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import { HistoryCache, historyReferencedShas } from "../../src/diff2/history-cache";
import SyncStore from "../../src/sync2/sync-store";
import { calculateGitBlobSHA } from "../../src/utils";

// TODO 63 step 2 (owner, 2026-11-14): History keeps the versions it
// downloads in sync_store, held by `.runtime/history/<tab>.json` — one per
// open History tab. This file tests the sweep's view of those jsons: the
// SHAs they name are references, so the sweep keeps those blobs.

const PLUGIN_ID = "git-easy-sync";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

describe("historyReferencedShas — the History tabs as a sweep source", () => {
  let dir: string;
  let vault: Vault;
  const warnings: string[] = [];
  const logger = { warn: (m: string) => warnings.push(m) };

  const historyAbs = (): string =>
    path.join(dir, ".obsidian", "plugins", PLUGIN_ID, ".runtime", "history");
  const putJson = (name: string, body: unknown): void => {
    fs.mkdirSync(historyAbs(), { recursive: true });
    fs.writeFileSync(
      path.join(historyAbs(), name),
      typeof body === "string" ? body : JSON.stringify(body),
    );
  };
  const tab = (p: string, blobs: Array<string | null>) => ({
    path: p,
    versions: blobs.map((blob, i) => ({ commit: `commit-${i}`, blob })),
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "history-cache-test-"));
    fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
    vault = new Vault(dir);
    warnings.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const read = () =>
    historyReferencedShas(vault as never, PLUGIN_ID, logger);

  it("no history folder (first run, or after a RESET) → no references, no error", async () => {
    expect(await read()).toEqual(new Set());
  });

  it("collects every downloaded version's SHA across all tabs", async () => {
    putJson("tab1.json", tab("a.md", [SHA_A, null, SHA_B]));
    putJson("tab2.json", tab("b.md", [SHA_B, SHA_C]));
    expect(await read()).toEqual(new Set([SHA_A, SHA_B, SHA_C]));
  });

  it("'not downloaded yet' and 'absent in that commit' are not references", async () => {
    putJson("tab1.json", tab("a.md", [null, "absent", SHA_A]));
    expect(await read()).toEqual(new Set([SHA_A]));
  });

  it("🔑 the half-way files of an atomic write count too: a rewrite in progress never drops a tab's versions", async () => {
    // atomicWriteFile renames the old file aside (.ges-bak) BEFORE it
    // renames the new one (.ges-tmp) into place. A sweep that reads in
    // between finds no `tab1.json` at all; without these the tab's
    // versions would be reaped.
    putJson("tab1.ges-bak.json", tab("a.md", [SHA_A]));
    putJson("tab1.ges-tmp.json", tab("a.md", [SHA_A, SHA_B]));
    expect(await read()).toEqual(new Set([SHA_A, SHA_B]));
  });

  it("a damaged json reads as empty — LOUDLY — and the other tabs still count", async () => {
    // History versions can always be downloaded again, so losing one
    // tab's cache costs requests, never data (plan, TODO 63).
    putJson("broken.json", '{"path":"a.md","versions":[{"commit":');
    putJson("tab2.json", tab("b.md", [SHA_B]));
    expect(await read()).toEqual(new Set([SHA_B]));
    expect(warnings.length).toBe(1);
  });

  it("a SHA that is not 40 hex characters is ignored", async () => {
    putJson("tab1.json", tab("a.md", ["not-a-sha", SHA_A.toUpperCase(), SHA_C]));
    expect(await read()).toEqual(new Set([SHA_C]));
  });

  // Owner's sizes (2026-11-14): normally 3-5 open History tabs with up to
  // ~100 versions each; 1000 tabs is the extreme. Measured at 1000 tabs ×
  // 100 versions (the extreme × the realistic depth) — one pass, linear.
  it("1000 tabs × 100 versions: every SHA collected", async () => {
    const hex = (n: number) => n.toString(16).padStart(40, "0");
    for (let t = 0; t < 1000; t++) {
      putJson(
        `tab${t}.json`,
        tab(`f${t}.md`, Array.from({ length: 100 }, (_, v) => hex(t * 100 + v))),
      );
    }
    const t0 = Date.now();
    const got = await read();
    expect(got.size).toBe(100_000);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

// TODO 63 step 3: opening a version. A version known in the tab's json and
// present in sync_store opens with NO network request.
describe("HistoryCache.versionBytes — opening a History version", () => {
  let dir: string;
  let vault: Vault;
  let syncStore: SyncStore;
  let cache: HistoryCache;
  let downloads: number;
  const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
  const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);
  const storeAbs = () =>
    path.join(dir, ".obsidian", "plugins", PLUGIN_ID, ".runtime", "sync_store");
  const make = () =>
    new HistoryCache({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      computeSha: calculateGitBlobSHA,
    });
  const from = (text: string | null) => async () => {
    downloads += 1;
    return text === null ? null : { bytes: enc(text) };
  };
  const historySource = () => historyReferencedShas(vault as never, PLUGIN_ID);

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "history-open-test-"));
    fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
    vault = new Vault(dir);
    syncStore = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    cache = make();
    downloads = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("first open downloads once, stores the blob and names it in the tab's json", async () => {
    const got = await cache.versionBytes("a.md", "c1", from("v1"));
    expect(got.deleted).toBe(false);
    expect(dec((got as { bytes: ArrayBuffer }).bytes)).toBe("v1");
    expect(downloads).toBe(1);
    const sha = await calculateGitBlobSHA(enc("v1"));
    expect(fs.readdirSync(storeAbs())).toEqual([sha]);
    expect(await historySource()).toEqual(new Set([sha]));
  });

  it("🔑 a second open — even after a restart — makes NO network request", async () => {
    await cache.versionBytes("a.md", "c1", from("v1"));
    const again = await make().versionBytes("a.md", "c1", from("SHOULD NOT BE ASKED"));
    expect(downloads).toBe(1);
    expect(dec((again as { bytes: ArrayBuffer }).bytes)).toBe("v1");
  });

  it("a version where the file is absent is remembered: no request the second time", async () => {
    expect(await cache.versionBytes("a.md", "c9", from(null))).toEqual({ deleted: true });
    expect(await make().versionBytes("a.md", "c9", from("x"))).toEqual({ deleted: true });
    expect(downloads).toBe(1);
  });

  it("named in the json but gone from the store → downloaded again", async () => {
    await cache.versionBytes("a.md", "c1", from("v1"));
    fs.rmSync(storeAbs(), { recursive: true });
    const got = await cache.versionBytes("a.md", "c1", from("v1"));
    expect(downloads).toBe(2);
    expect(dec((got as { bytes: ArrayBuffer }).bytes)).toBe("v1");
  });

  it("🔑 the pin is released: once the json is gone, a sweep removes the version", async () => {
    await cache.versionBytes("a.md", "c1", from("v1"));
    expect((await syncStore.sweep([historySource])).removed).toBe(0);
    fs.rmSync(path.join(dir, ".obsidian", "plugins", PLUGIN_ID, ".runtime", "history"), { recursive: true });
    expect((await syncStore.sweep([historySource])).removed).toBe(1);
  });

  it("two versions opened at once both end up in the json (writes are queued)", async () => {
    await Promise.all([
      cache.versionBytes("a.md", "c1", from("v1")),
      cache.versionBytes("a.md", "c2", from("v2")),
    ]);
    expect((await historySource()).size).toBe(2);
  });

  it("a SHA that disagrees with GitHub's is not cached, but the version still opens", async () => {
    const got = await cache.versionBytes("a.md", "c1", async () => {
      downloads += 1;
      return { bytes: enc("v1"), sha: "f".repeat(40) };
    });
    expect(dec((got as { bytes: ArrayBuffer }).bytes)).toBe("v1");
    expect(fs.existsSync(storeAbs()) ? fs.readdirSync(storeAbs()) : []).toEqual([]);
    expect(await historySource()).toEqual(new Set());
  });

  it("a failure to write the json never fails the open, and the pin is released", async () => {
    // mock-obsidian builds a NEW adapter object on every `vault.adapter`
    // read, so pin one patched adapter on the vault for this test.
    const base = vault.adapter;
    let failing = true;
    Object.defineProperty(vault, "adapter", {
      configurable: true,
      value: {
        ...base,
        writeBinary: async (p: string, data: ArrayBuffer) => {
          if (failing && p.includes("/history/")) throw new Error("disk full");
          return base.writeBinary(p, data);
        },
      },
    });
    const got = await cache.versionBytes("a.md", "c1", from("v1"));
    expect(got.deleted).toBe(false);
    expect(await historySource()).toEqual(new Set()); // the json was NOT written
    failing = false;
    expect((await syncStore.sweep([historySource])).removed).toBe(1);
  });

  it("🔑 power lost between storing the blob and naming it: the next sweep removes it, the next open downloads again", async () => {
    const sha = await calculateGitBlobSHA(enc("v1"));
    // The state a crash leaves: the blob written, the json not (pins die with the process).
    await syncStore.retain("history:a.md", sha, async () => enc("v1"));
    const fresh = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    expect((await fresh.sweep([historySource])).removed).toBe(1);
    syncStore = fresh;
    await make().versionBytes("a.md", "c1", from("v1"));
    expect(downloads).toBe(1);
  });

  it("🔑 a sweep already past its reference reading does not reap a version stored meanwhile", async () => {
    // The blob is in the store but referenced by nothing (say the queue
    // just let it go) — so it is in the sweep's listing as a candidate.
    const sha = await calculateGitBlobSHA(enc("v1"));
    fs.mkdirSync(storeAbs(), { recursive: true });
    fs.writeFileSync(path.join(storeAbs(), sha), "v1");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let collected = false;
    const sweep = syncStore.sweep([
      async () => {
        const s = await historySource(); // does not name sha yet
        collected = true;
        await gate;
        return s;
      },
    ]);
    while (!collected) await new Promise((r) => setTimeout(r, 1));
    await cache.versionBytes("a.md", "c1", from("v1")); // retain → json → unpin
    release();
    expect((await sweep).removed).toBe(0);
    expect(fs.existsSync(path.join(storeAbs(), sha))).toBe(true);
  });
});

// TODO 63 step 4: the reconcile — the ONE way History's cache is released.
// Every json whose file has no open History tab is deleted; the sweep that
// follows removes the blobs nothing names any more.
describe("HistoryCache.reconcile — dropping the jsons of closed tabs", () => {
  let dir: string;
  let vault: Vault;
  let syncStore: SyncStore;
  let cache: HistoryCache;
  const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
  const historyAbs = () =>
    path.join(dir, ".obsidian", "plugins", PLUGIN_ID, ".runtime", "history");
  const names = () => (fs.existsSync(historyAbs()) ? fs.readdirSync(historyAbs()).sort() : []);
  const nameOf = async (p: string) => path.basename(await cache.jsonPath(p));
  const open = (p: string, commit: string, text: string) =>
    cache.versionBytes(p, commit, async () => ({ bytes: enc(text) }));
  const historySource = () => historyReferencedShas(vault as never, PLUGIN_ID);

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "history-reconcile-test-"));
    fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
    vault = new Vault(dir);
    syncStore = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    cache = new HistoryCache({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      computeSha: calculateGitBlobSHA,
    });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("no folder → nothing to do", async () => {
    expect(await cache.reconcile(["a.md"], { startup: false })).toBe(0);
  });

  it("🔑 keeps the jsons of open tabs, deletes the rest; the sweep then frees only the closed tab's versions", async () => {
    await open("a.md", "c1", "a1");
    await open("b.md", "c1", "b1");
    expect(await cache.reconcile(["a.md"], { startup: false })).toBe(1);
    expect(names()).toEqual([await nameOf("a.md")]);
    expect((await syncStore.sweep([historySource])).removed).toBe(1);
    expect(await historySource()).toEqual(new Set([await calculateGitBlobSHA(enc("a1"))]));
  });

  it("a version still named by another source survives its tab closing", async () => {
    await open("a.md", "c1", "same");
    await cache.reconcile([], { startup: false });
    const sha = await calculateGitBlobSHA(enc("same"));
    // e.g. the queue still names this content
    expect((await syncStore.sweep([async () => new Set([sha])])).removed).toBe(0);
  });

  it("a download that finished after its tab closed leaves a json the next reconcile removes", async () => {
    await cache.reconcile([], { startup: false }); // the tab closed …
    await open("a.md", "c1", "late"); // … then its download landed
    expect(names().length).toBe(1);
    await cache.reconcile([], { startup: false });
    expect(names()).toEqual([]);
    expect((await syncStore.sweep([historySource])).removed).toBe(1);
  });

  it("staging leftovers: those of closed tabs always go; those of open tabs only at startup", async () => {
    await open("a.md", "c1", "a1");
    const a = (await nameOf("a.md")).replace(/\.json$/, "");
    const b = (await nameOf("b.md")).replace(/\.json$/, "");
    for (const f of [`${a}.ges-tmp.json`, `${a}.ges-bak.json`, `${b}.ges-tmp.json`]) {
      fs.writeFileSync(path.join(historyAbs(), f), "{}");
    }
    // At a tab close another tab may be mid-write: its staging files stay.
    await cache.reconcile(["a.md"], { startup: false });
    expect(names()).toEqual([`${a}.ges-bak.json`, `${a}.ges-tmp.json`, `${a}.json`]);
    // At startup nothing is mid-write.
    await cache.reconcile(["a.md"], { startup: true });
    expect(names()).toEqual([`${a}.json`]);
  });

  it("🔑 a reconcile never lands inside a write of the same json (they share one queue)", async () => {
    // Hold the json write at its first disk write (the staging file).
    const base = vault.adapter;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let writing = false;
    Object.defineProperty(vault, "adapter", {
      configurable: true,
      value: {
        ...base,
        writeBinary: async (p: string, data: ArrayBuffer) => {
          if (p.includes("/history/")) {
            writing = true;
            await gate;
          }
          return base.writeBinary(p, data);
        },
      },
    });
    const w = open("a.md", "c1", "a1");
    while (!writing) await new Promise((r) => setTimeout(r, 1));
    const r = cache.reconcile([], { startup: false }); // the tab closed meanwhile
    release();
    await Promise.all([w, r]);
    // The write finished whole, THEN the reconcile removed it: no json
    // brought back, no staging file left behind.
    expect(names()).toEqual([]);
  });

  // Owner's sizes: 3-5 tabs normally, 1000 the extreme.
  it("1000 jsons, 5 tabs open: one pass", async () => {
    fs.mkdirSync(historyAbs(), { recursive: true });
    for (let i = 0; i < 1000; i++) {
      fs.writeFileSync(path.join(historyAbs(), `${i.toString(16).padStart(40, "0")}.json`), "{}");
    }
    const openPaths = ["1.md", "2.md", "3.md", "4.md", "5.md"];
    for (const p of openPaths) await open(p, "c1", p);
    const t0 = Date.now();
    expect(await cache.reconcile(openPaths, { startup: true })).toBe(1000);
    expect(names().length).toBe(5);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

// TODO 63 step 5: the tab's json holds the file's WHOLE GitHub list, in
// GitHub's order, so a restored tab shows it at once. Rewriting the list
// never forgets what was known of a version.
describe("HistoryCache.readList / writeList — the saved list of versions", () => {
  let dir: string;
  let vault: Vault;
  let syncStore: SyncStore;
  let cache: HistoryCache;
  let downloads: number;
  const enc = (t: string) => new TextEncoder().encode(t).buffer as ArrayBuffer;
  const make = () =>
    new HistoryCache({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
      syncStore,
      computeSha: calculateGitBlobSHA,
    });
  const from = (text: string | null) => async () => {
    downloads += 1;
    return text === null ? null : { bytes: enc(text) };
  };
  const row = (id: string, date = 1000, deviceLabel = "Mac") => ({ local: false, date, id, deviceLabel });
  const open = () => true;
  const jsonOf = async (p: string) => JSON.parse(fs.readFileSync(path.join(dir, await cache.jsonPath(p)), "utf8"));

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "history-list-json-test-"));
    fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
    vault = new Vault(dir);
    syncStore = new SyncStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    cache = make();
    downloads = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("no json → no saved list", async () => {
    expect(await cache.readList("a.md")).toBeNull();
  });

  it("a list written comes back as written — GitHub's order, not sorted by date — after a restart", async () => {
    // c2 is newer than c1 by date, yet GitHub listed c1 first: the order kept is GitHub's.
    const rows = [row("c1", 1000, "Mac"), row("c2", 5000, "phone"), row("c3", 10)];
    expect(await cache.writeList("a.md", rows, open)).toBe(true);
    expect(await make().readList("a.md")).toEqual(rows);
  });

  it("🔑 versions opened BEFORE the first list was saved are not a list (a refresh must not stop on them)", async () => {
    await cache.versionBytes("a.md", "c1", from("v1"));
    expect(await cache.readList("a.md")).toBeNull();
  });

  it("🔑 rewriting the list keeps every version's SHA and 'absent' by commit hash — nothing is downloaded again", async () => {
    await cache.writeList("a.md", [row("c1"), row("c2"), row("c3")], open);
    await cache.versionBytes("a.md", "c1", from("v1"));
    await cache.versionBytes("a.md", "c3", from(null));
    // A refresh: a new commit on top, the old ones below.
    await cache.writeList("a.md", [row("c0"), row("c1"), row("c2"), row("c3")], open);
    const json = await jsonOf("a.md");
    expect(json.versions.map((v: { commit: string; blob: unknown }) => [v.commit, v.blob])).toEqual([
      ["c0", null],
      ["c1", await calculateGitBlobSHA(enc("v1"))],
      ["c2", null],
      ["c3", "absent"],
    ]);
    expect(await cache.versionBytes("a.md", "c1", from("SHOULD NOT BE ASKED"))).toMatchObject({ deleted: false });
    expect(await cache.versionBytes("a.md", "c3", from("SHOULD NOT BE ASKED"))).toEqual({ deleted: true });
    expect(downloads).toBe(2);
  });

  it("🔑 a version opened while the first list was loading keeps its SHA when the list is saved", async () => {
    await cache.versionBytes("a.md", "c2", from("v2")); // bare entry, no list yet
    await cache.writeList("a.md", [row("c1"), row("c2")], open);
    const json = await jsonOf("a.md");
    expect(json.complete).toBe(true);
    expect(json.versions[1]).toMatchObject({ commit: "c2", blob: await calculateGitBlobSHA(enc("v2")) });
  });

  it("a commit no longer listed (a rewritten branch) leaves the json with its SHA", async () => {
    await cache.writeList("a.md", [row("c1"), row("c2")], open);
    await cache.versionBytes("a.md", "c2", from("v2"));
    await cache.writeList("a.md", [row("c1")], open);
    expect((await jsonOf("a.md")).versions).toEqual([{ commit: "c1", date: 1000, device: "Mac", blob: null }]);
    expect(await historyReferencedShas(vault as never, PLUGIN_ID)).toEqual(new Set());
  });

  it("🔑 a tab closed before the write's turn: no write (a json written after its reconcile would never go away)", async () => {
    let tabOpen = true;
    await cache.versionBytes("a.md", "c1", from("v1"));
    // The question is asked when the write's turn comes, not when it is
    // queued: the tab closes after the call, before the turn.
    const write = cache.writeList("a.md", [row("c1")], () => tabOpen);
    tabOpen = false;
    expect(await write).toBe(false);
    expect((await jsonOf("a.md")).complete).toBeUndefined(); // still the bare entry, not a list
  });

  // Realistic ceiling (owner, 2026-11-15): up to 500 commits per file; 10×
  // that must cost about 10× — the carry-over is a map, not a search per row.
  it("scale: a list of 500 and of 5 000 versions — linear", async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => row(`c${i}`, i));
    // Interleaved rounds, the best of each size (2026-11-17): a busy
    // machine only ever ADDS time to a try, and taking turns spreads it
    // over both sizes, while a quadratic cost is in every round. A series
    // per size (best of three) still failed under a load average of 60-90
    // from other programs, because a load spike could cover one size's
    // whole series.
    const cpuMs = (): number => {
      const u = process.cpuUsage();
      return (u.user + u.system) / 1000;
    };
    // CPU time of THIS process, not the wall clock (2026-11-17): vitest runs
    // each test file in its own process, so other programs and the files
    // running beside this one do not count — only our own work, quadratic
    // or not. The wall clock failed these checks under a load average of
    // 60-280 from other programs.
    const once = async (n: number, r: ReturnType<typeof rows>) => {
      const t0 = cpuMs();
      for (let k = 0; k < 5; k++) await cache.writeList(`n${n}.md`, r, open);
      return cpuMs() - t0;
    };
    const r500 = rows(500);
    const r5000 = rows(5000);
    await cache.writeList("n500.md", r500, open);
    await cache.writeList("n5000.md", r5000, open);
    let small = Infinity;
    let big = Infinity;
    for (let round = 0; round < 5; round++) {
      small = Math.min(small, await once(500, r500));
      big = Math.min(big, await once(5000, r5000));
    }
    expect((await cache.readList("n5000.md"))?.length).toBe(5000);
    // Measured 2026-11-15: 3.5 ms → 13 ms (the disk dominates); a search per
    // row instead of the map: 8.6 ms → 179 ms (21×).
    expect(big).toBeLessThan(Math.max(small, 5) * 12);
  });

  it("a version opened after the list was saved keeps the list whole", async () => {
    await cache.writeList("a.md", [row("c1"), row("c2")], open);
    await cache.versionBytes("a.md", "c2", from("v2"));
    expect((await cache.readList("a.md"))?.map((r) => r.id)).toEqual(["c1", "c2"]);
  });
});
