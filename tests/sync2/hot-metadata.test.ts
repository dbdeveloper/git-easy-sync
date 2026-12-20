import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import HotMetadataStore from "../../src/sync2/hot-metadata";

// Hot-pair ping-pong (METAFILE-REFACTOR §2.1). The load-bearing test is
// the crash-safety invariant: the max-seq slot is NEVER the write
// target — same contract cursor-store.test.ts pins for the cursor pair.
// The rest carries the behavior contracts the old snapshot-store tests
// pinned for these fields (round-trips, lenient reads), so the Phase 1
// swap commit only has fixture-level test edits left.

const PLUGIN_ID = "git-easy-sync";

describe("HotMetadataStore", () => {
  let dir: string;
  let vault: Vault;
  let store: HotMetadataStore;

  const slotFile = (slot: "a" | "b"): string =>
    path.join(
      dir,
      ".obsidian",
      "plugins",
      PLUGIN_ID,
      ".runtime",
      `metadata-${slot}.json`,
    );

  const readRawSlot = (slot: "a" | "b"): Record<string, unknown> | null => {
    const p = slotFile(slot);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  };

  const seqOf = (slot: "a" | "b"): number => {
    const raw = readRawSlot(slot);
    return raw === null || typeof raw.seq !== "number" ? -1 : raw.seq;
  };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "hot-metadata-test-"));
    vault = new Vault(dir);
    store = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await store.load();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts with all-null fields when no slot files exist", () => {
    expect(store.getLastSyncCommitSha()).toBeNull();
    expect(store.getRemoteIdentity()).toBeNull();
    expect(store.getConflictBranch()).toBeNull();
  });

  it("first update writes slot a with seq 0", async () => {
    await store.update({ lastSyncCommitSha: "sha-1" });
    expect(seqOf("a")).toBe(0);
    expect(readRawSlot("b")).toBeNull();
    expect(store.getLastSyncCommitSha()).toBe("sha-1");
  });

  it("round-trips every field through a fresh instance", async () => {
    await store.update({
      lastSyncCommitSha: "commit-sha",
      remoteIdentity: { owner: "o", repo: "r", branch: "main" },
      conflictBranch: { name: "conf-branch" },
    });

    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    expect(fresh.getLastSyncCommitSha()).toBe("commit-sha");
    expect(fresh.getRemoteIdentity()).toEqual({
      owner: "o",
      repo: "r",
      branch: "main",
    });
    expect(fresh.getConflictBranch()).toEqual({ name: "conf-branch" });
  });

  it("update merges: untouched fields survive a partial update", async () => {
    await store.update({
      lastSyncCommitSha: "sha-1",
      remoteIdentity: { owner: "o", repo: "r", branch: "b" },
    });
    await store.update({
      heldPluginUpdates: { p: { minAppVersion: "1.13.0", heldVersion: "1", baselines: [] } },
    });

    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    expect(fresh.getLastSyncCommitSha()).toBe("sha-1");
    expect(fresh.getRemoteIdentity()).toEqual({
      owner: "o",
      repo: "r",
      branch: "b",
    });
    expect(Object.keys(fresh.getHeldPluginUpdates())).toEqual(["p"]);
  });

  it("setting a field back to null persists the null", async () => {
    await store.update({
      conflictBranch: { name: "cb" },
    });
    await store.update({ conflictBranch: null });
    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    expect(fresh.getConflictBranch()).toBeNull();
  });

  it("INVARIANT: always writes the lower-seq slot — the max-seq slot is never touched", async () => {
    // update #1 → a(seq 0). update #2: max is a → must write b.
    await store.update({ lastSyncCommitSha: "s1" });
    const aBytesBefore = fs.readFileSync(slotFile("a"), "utf8");
    await store.update({ lastSyncCommitSha: "s2" });
    expect(seqOf("b")).toBe(1);
    expect(fs.readFileSync(slotFile("a"), "utf8")).toBe(aBytesBefore); // untouched

    // update #3: max is b(1) → must write a, seq 2; b untouched.
    const bBytesBefore = fs.readFileSync(slotFile("b"), "utf8");
    await store.update({ lastSyncCommitSha: "s3" });
    expect(seqOf("a")).toBe(2);
    expect(fs.readFileSync(slotFile("b"), "utf8")).toBe(bBytesBefore);

    // update #4: max is a(2) → b, seq 3.
    await store.update({ lastSyncCommitSha: "s4" });
    expect(seqOf("b")).toBe(3);
    expect(seqOf("a")).toBe(2);
  });

  it("a torn slot reads as seq −1: load falls back to the intact slot, the next write heals the torn one", async () => {
    await store.update({ lastSyncCommitSha: "s1" }); // a seq 0
    await store.update({ lastSyncCommitSha: "s2" }); // b seq 1
    // Tear the max-seq slot b — recovery must fall back to a ("s1").
    fs.writeFileSync(slotFile("b"), '{"seq": 1, "lastSyncCom'); // torn write
    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    expect(fresh.getLastSyncCommitSha()).toBe("s1");

    // The torn slot reads as −1 → it is the smaller one → next write
    // targets it (self-healing, §2.1: the broken slot needs no separate
    // repair or deletion).
    await fresh.update({ lastSyncCommitSha: "s3" });
    expect(seqOf("b")).toBe(1); // 0 (valid a) + 1
    expect(readRawSlot("b")!.lastSyncCommitSha).toBe("s3");
    expect(seqOf("a")).toBe(0); // untouched fallback
  });

  it("both slots invalid → next write is seq 0 into a", async () => {
    fs.mkdirSync(path.dirname(slotFile("a")), { recursive: true });
    fs.writeFileSync(slotFile("a"), "garbage");
    fs.writeFileSync(slotFile("b"), '{"noSeq": true}');
    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    expect(fresh.getLastSyncCommitSha()).toBeNull();
    await fresh.update({ lastSyncCommitSha: "s1" });
    expect(seqOf("a")).toBe(0);
  });

  it("seq and target come from DISK, not memory: an external write between updates is respected", async () => {
    await store.update({ lastSyncCommitSha: "s1" }); // a seq 0
    // Another instance (same device, e.g. plugin restart) writes b seq 1.
    const other = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await other.load();
    await other.update({ lastSyncCommitSha: "other" }); // b seq 1

    // The FIRST instance's memory thinks the max is a(0); disk says the
    // max is b(1). Its next write must target a (the on-disk smaller
    // slot) with seq 2 — never clobber b, the freshest completed state.
    await store.update({ lastSyncCommitSha: "mine" });
    expect(seqOf("a")).toBe(2);
    expect(seqOf("b")).toBe(1);
    expect(readRawSlot("b")!.lastSyncCommitSha).toBe("other");
  });

  it("a grouped update lands as ONE slot write carrying all fields (the drain epilogue's anchor + branch name)", async () => {
    await store.update({ lastSyncCommitSha: "seed" }); // a seq 0
    await store.update({
      lastSyncCommitSha: "c2",
      conflictBranch: { name: "cb-2" },
    });
    // Everything landed in the single b write; a untouched.
    const b = readRawSlot("b")!;
    expect(b.seq).toBe(1);
    expect(b.lastSyncCommitSha).toBe("c2");
    expect(b.conflictBranch).toEqual({ name: "cb-2" });
    expect(seqOf("a")).toBe(0);
  });

  it("a slot from an older build that still carries removed fields loads, and the next write drops them", async () => {
    // Removed 2026-11-11, each with no reader left:
    //  - `lastCommitMtime` — the change detector's mtime watermark, unwritten
    //    since THE SWITCH (2026-08-31); a device that ran a build from the day
    //    before may still carry a number (every write re-persists the state);
    //  - `lastSyncTreeSha` — the anchor commit's tree, read only to skip its
    //    own getCommit;
    //  - `conflictBranch.head` — always written as "", the head is read live.
    fs.mkdirSync(path.dirname(slotFile("a")), { recursive: true });
    fs.writeFileSync(
      slotFile("a"),
      JSON.stringify({
        seq: 3,
        lastSyncCommitSha: "kept",
        lastCommitMtime: 1_700_000_000_000,
        lastSyncTreeSha: "old-tree",
        conflictBranch: { name: "cb-kept", head: "" },
      }),
    );
    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    expect(fresh.getLastSyncCommitSha()).toBe("kept");
    expect(fresh.getConflictBranch(), "the branch name must survive the upgrade").toEqual({ name: "cb-kept" });
    await fresh.update({ remoteIdentity: { owner: "o", repo: "r", branch: "b" } });
    const written = readRawSlot("b")!;
    expect(written.lastSyncCommitSha).toBe("kept");
    expect(written.conflictBranch).toEqual({ name: "cb-kept" });
    expect("lastCommitMtime" in written).toBe(false);
    expect("lastSyncTreeSha" in written).toBe(false);
  });

  it("lenient reads: malformed field values degrade to null without disqualifying the slot", async () => {
    fs.mkdirSync(path.dirname(slotFile("a")), { recursive: true });
    fs.writeFileSync(
      slotFile("a"),
      JSON.stringify({
        seq: 4,
        lastSyncCommitSha: "good-sha",
        remoteIdentity: { owner: "o" }, // missing repo/branch
        conflictBranch: "garbage",
      }),
    );
    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    expect(fresh.getLastSyncCommitSha()).toBe("good-sha");
    expect(fresh.getRemoteIdentity()).toBeNull();
    expect(fresh.getConflictBranch()).toBeNull();
  });

  it("a failed write propagates AND leaves memory unchanged (nothing to roll back)", async () => {
    await store.update({ lastSyncCommitSha: "s1" });
    // The mock Vault's `adapter` getter builds a fresh object per
    // access, so the failure is injected by spying the getter itself.
    const realAdapter = vault.adapter;
    const spy = vi.spyOn(vault, "adapter", "get").mockReturnValue({
      ...realAdapter,
      write: async () => {
        throw new Error("disk full");
      },
    } as never);
    await expect(
      store.update({ lastSyncCommitSha: "s2" }),
    ).rejects.toThrow("disk full");
    expect(store.getLastSyncCommitSha()).toBe("s1"); // memory untouched
    spy.mockRestore();

    // Next attempt re-reads the disk and succeeds normally.
    await store.update({ lastSyncCommitSha: "s2" });
    expect(store.getLastSyncCommitSha()).toBe("s2");
    expect(seqOf("b")).toBe(1);
  });

  // PLUGIN-UPDATE-COMPAT §5.5 — the held-updates record lives HERE,
  // beside the sync pointers, and not in a file of its own. The record
  // and the baselines it rescues must move together: erase a baseline
  // and you must already hold the copy; restore it and you must drop
  // the record. Two files would leave a window where a crash lands
  // between those halves.
  it("heldPluginUpdates survives a reload, record and rescued baselines together", async () => {
    await store.update({
      heldPluginUpdates: {
        "templater-obsidian": {
          minAppVersion: "1.13.0",
          heldVersion: "2.24.3",
          baselines: [
            {
              path: ".obsidian/plugins/templater-obsidian/main.js",
              baselineSha: "abc",
              mtime: 111,
              size: 222,
            },
          ],
        },
      },
    });
    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    const held = fresh.getHeldPluginUpdates();
    expect(Object.keys(held)).toEqual(["templater-obsidian"]);
    expect(held["templater-obsidian"].minAppVersion).toBe("1.13.0");
    expect(held["templater-obsidian"].baselines).toHaveLength(1);
    expect(held["templater-obsidian"].baselines[0].baselineSha).toBe("abc");
  });

  it("🔑 a malformed held record degrades to 'nothing held', not to garbage", async () => {
    // Fail-safe direction: forgetting a hold costs one re-decision (the
    // condition is recomputed from the incoming manifest anyway), while
    // acting on half a record could hold paths whose baselines we no
    // longer have — and THAT is the downgrade §5.4 is about.
    fs.mkdirSync(path.dirname(slotFile("a")), { recursive: true });
    fs.writeFileSync(
      slotFile("a"),
      JSON.stringify({
        seq: 3,
        heldPluginUpdates: {
          ok: { minAppVersion: "1.13.0", heldVersion: "1", baselines: [] },
          brokenNoVersion: { heldVersion: "1", baselines: [] },
          brokenBaselines: { minAppVersion: "1.13.0", heldVersion: "1" },
          notAnObject: 42,
        },
      }),
    );
    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    expect(Object.keys(fresh.getHeldPluginUpdates())).toEqual(["ok"]);
  });

  // The re-ask's names (docs/tasks/LINKS.md, section 7, step 1): beside the
  // pointer, so the drain drops a consumed name in the same write that moves
  // the pointer.
  it("🔑 the links to ask again about: empty by default; survive a reload; written with the pointer in ONE slot write", async () => {
    expect(store.getRecheckLinks()).toEqual([]);
    await store.update({ recheckLinks: ["Notes/ext", ".obsidian/snippets"] });
    await store.update({ lastSyncCommitSha: "c1", recheckLinks: ["Notes/ext"] });
    expect(readRawSlot("b")).toMatchObject({ lastSyncCommitSha: "c1", recheckLinks: ["Notes/ext"] });
    const fresh = new HotMetadataStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    await fresh.load();
    expect(fresh.getRecheckLinks()).toEqual(["Notes/ext"]);
    expect(fresh.getLastSyncCommitSha()).toBe("c1");
    // A partial update of another field keeps them.
    await fresh.update({ remoteIdentity: { owner: "o", repo: "r", branch: "b" } });
    const again = new HotMetadataStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    await again.load();
    expect(again.getRecheckLinks()).toEqual(["Notes/ext"]);
  });

  it("the links to ask again about: a malformed value keeps only the names that are text; garbage reads as none", async () => {
    fs.mkdirSync(path.dirname(slotFile("a")), { recursive: true });
    fs.writeFileSync(
      slotFile("a"),
      JSON.stringify({ seq: 3, lastSyncCommitSha: "kept", recheckLinks: ["Notes/ext", 42, "", null, "B"] }),
    );
    const fresh = new HotMetadataStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    await fresh.load();
    expect(fresh.getRecheckLinks()).toEqual(["Notes/ext", "B"]);
    expect(fresh.getLastSyncCommitSha()).toBe("kept");
    fs.writeFileSync(slotFile("a"), JSON.stringify({ seq: 4, recheckLinks: "Notes/ext" }));
    await fresh.load();
    expect(fresh.getRecheckLinks()).toEqual([]);
  });

  it("seq tie (externally seeded identical slots) → target is a", async () => {
    // The only legitimate tie: both slots carry identical bytes (§2.1
    // NOTE 1) — rewriting either loses nothing.
    fs.mkdirSync(path.dirname(slotFile("a")), { recursive: true });
    const blob = JSON.stringify({ seq: 0, lastSyncCommitSha: "seeded" });
    fs.writeFileSync(slotFile("a"), blob);
    fs.writeFileSync(slotFile("b"), blob);
    const fresh = new HotMetadataStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    await fresh.load();
    await fresh.update({ lastSyncCommitSha: "next" });
    expect(seqOf("a")).toBe(1);
    expect(seqOf("b")).toBe(0);
  });
});

// Chapter 6 (2026-11-22): the store had no queue. A Commit recording the
// identity on a device's first sync and a drain recording its anchor at a
// batch end could overlap: update() merged its partial into `this.state`
// BEFORE its first await, so the later write carried the earlier state and
// one field was lost — the anchor (the next drain re-discovers) or the
// identity (then "nothing recorded" — the engine takes the Settings fields).
// Now every update — the merge included — and load run one at a time.
describe("🔑 HotMetadataStore — one operation at a time", () => {
  let dir: string;
  let vault: Vault;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "hot-queue-"));
    fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
    vault = new Vault(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const fresh = async () => {
    const s = new HotMetadataStore({ vault: vault as never, selfPluginId: PLUGIN_ID });
    await s.load();
    return s;
  };

  it("two overlapping updates of different fields → both kept, in memory and on disk", async () => {
    const s = await fresh();
    await Promise.all([
      s.update({ remoteIdentity: { owner: "me", repo: "vault", branch: "main" } }),
      s.update({ lastSyncCommitSha: "anchor-1" }),
    ]);
    expect(s.getRemoteIdentity()).toEqual({ owner: "me", repo: "vault", branch: "main" });
    expect(s.getLastSyncCommitSha()).toBe("anchor-1");
    const again = await fresh();
    expect(again.getRemoteIdentity()).toEqual({ owner: "me", repo: "vault", branch: "main" });
    expect(again.getLastSyncCommitSha()).toBe("anchor-1");
  });

  it("a failed write rejects only its own caller; the next update lands", async () => {
    const s = await fresh();
    const real = vault.adapter;
    let failOnce = true;
    const spy = vi.spyOn(vault, "adapter", "get").mockReturnValue({
      ...real,
      write: async (p: string, d: string) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("disk full");
        }
        return real.write(p, d);
      },
    } as never);
    const r = await Promise.allSettled([
      s.update({ lastSyncCommitSha: "lost" }),
      s.update({ remoteIdentity: { owner: "me", repo: "vault", branch: "main" } }),
    ]);
    spy.mockRestore();
    expect(r.map((x) => x.status)).toEqual(["rejected", "fulfilled"]);
    const again = await fresh();
    expect(again.getRemoteIdentity()).toEqual({ owner: "me", repo: "vault", branch: "main" });
    expect(again.getLastSyncCommitSha()).toBeNull();
  });
});
