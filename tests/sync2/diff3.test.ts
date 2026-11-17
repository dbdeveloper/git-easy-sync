import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import SyncStore from "../../src/sync2/sync-store";
import {
  _diff3,
  DELETED,
  Diff3Deps,
  FileInfo,
  emptyFileInfo,
  mergeBlobsWithMainThreadDiff3,
  needsObsidianMtimeTiebreak,
} from "../../src/sync2/diff3";
import { DELETED_SHA_HASH } from "../../src/sync2/discovery";
import {
  MergeTimeoutError,
  BaseFileNotInRepoError,
  CompareWrongFilesError,
  LocalFileNotFoundError,
  NetworkError,
  RemoteFileNotInRepoError,
} from "../../src/errors";
import { calculateGitBlobSHA } from "../../src/utils";
import { beginMarker, endMarker, versionLine } from "../../src/sync2/gitignore-markers";

// §VIII category A (29) — _diff3 rules §II.1 п.2-4 as a pure-ish
// function; A.1 (п.1-20) — the .obsidian/ + plugins/** branch;
// P.20-22 — rule 7's lazy remote.size. A.1 п.21-25 (main-loop mtime
// sourcing) belong to the loop-assembly step, not here.

const PLUGIN_ID = "git-easy-sync";
const HEAD = "headsha";

const enc = (s: string): ArrayBuffer =>
  new TextEncoder().encode(s).buffer as ArrayBuffer;
const dec = (b: ArrayBuffer): string => new TextDecoder().decode(b);

const fi = (over: Partial<FileInfo>): FileInfo => ({
  ...emptyFileInfo(),
  ...over,
});
// An ordinary side with content available inline (skips the store).
const side = (p: string, content: string, over?: Partial<FileInfo>): FileInfo =>
  fi({
    path: p,
    sha: `sha(${content})`,
    size: content.length,
    blob: enc(content),
    mode: "",
    ...over,
  });
const deletedSide = (p: string): FileInfo =>
  fi({ path: p, sha: "pre-sentinel", mode: DELETED });

describe("_diff3 (§VIII A + A.1 + P.20-22)", () => {
  let dir: string;
  let vault: Vault;
  let syncStore: SyncStore;
  let repoFetches: string[];
  let metaCalls: string[];

  const makeDeps = (over?: Partial<Diff3Deps>): Diff3Deps => ({
    syncStore,
    verifiedShas: new Set(),
    getBlobFromRepo: async (sha) => {
      repoFetches.push(sha);
      return null;
    },
    getContentsMetadataAtRef: async (p) => {
      metaCalls.push(p);
      return null;
    },
    maxAutoMergeFileSize: () => 10_000_000,
    mergeBlobs: mergeBlobsWithMainThreadDiff3,
    computeSha: calculateGitBlobSHA,
    configDir: ".obsidian",
    selfPluginId: PLUGIN_ID,
    ...over,
  });

  const t = (base: FileInfo, remote: FileInfo) => ({ base, remote });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "diff3-test-"));
    vault = new Vault(dir);
    syncStore = new SyncStore({
      vault: vault as never,
      selfPluginId: PLUGIN_ID,
    });
    repoFetches = [];
    metaCalls = [];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // ── A: standard rules ────────────────────────────────────────────

  it("A.1: base=null, only local → local (4.1.a)", async () => {
    const local = side("n.md", "L");
    const r = await _diff3(makeDeps(), null, local, HEAD);
    expect(r).toEqual({ kind: "file", file: local });
  });

  // 2026-11-17, found by integration A7 after the owner's "rebuild" rule:
  // a queued DELETION of a path nobody has (no base, nothing on GitHub)
  // went out as a tree deletion — and GitHub refuses to delete a path its
  // tree lacks (422 BadObjectState), five times, every sync. A deletion
  // with no base and no remote change is not "only local has the file":
  // neither side has it. The result is the remote side (nothing to push).
  it("A.1b: base=null, local DELETED, remote unknown → nothing to send (not a deletion)", async () => {
    const r = await _diff3(makeDeps(), t(emptyFileInfo(), emptyFileInfo()), deletedSide("n.md"), HEAD);
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.mode).not.toBe(DELETED);
    expect((r as { file: FileInfo }).file.sha).toBeNull();
  });

  it("A.2: base=null, only remote → remote (4.1.b)", async () => {
    const remote = side("n.md", "R");
    const r = await _diff3(makeDeps(), t(emptyFileInfo(), remote), null, HEAD);
    expect(r).toEqual({ kind: "file", file: remote });
  });

  it("A.3: base=null, local + remote=deleted → local (4.1.c)", async () => {
    const local = side("n.md", "L");
    const r = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), deletedSide("n.md")),
      local,
      HEAD,
    );
    expect(r).toEqual({ kind: "file", file: local });
  });

  it("A.4: base=null, local=deleted + remote → remote (4.1.d)", async () => {
    const remote = side("n.md", "R");
    const r = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), remote),
      deletedSide("n.md"),
      HEAD,
    );
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(remote.sha);
  });

  it("A.5: base=null, local==remote → that content, no conflict (2.a)", async () => {
    const local = side("n.md", "same");
    const remote = side("n.md", "same");
    const r = await _diff3(makeDeps(), t(emptyFileInfo(), remote), local, HEAD);
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(local.sha);
  });

  it("A.6: base=null, both deleted → deleted, no conflict (2.a via equal sentinels)", async () => {
    const r = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), deletedSide("n.md")),
      deletedSide("n.md"),
      HEAD,
    );
    expect(r.kind).toBe("file");
    const f = (r as { file: FileInfo }).file;
    expect(f.mode).toBe(DELETED);
    expect(f.sha).toBe(DELETED_SHA_HASH);
  });

  it("A.7: base=null, local≠remote, both real → MANUAL_CONFLICT (4.2)", async () => {
    const r = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), side("n.md", "R")),
      side("n.md", "L"),
      HEAD,
    );
    expect(r).toEqual({ kind: "manual-conflict" });
  });

  it("A.8: base=A local=A remote=A → A, no push (2.a)", async () => {
    const a = side("n.md", "A");
    const r = await _diff3(makeDeps(), t(a, side("n.md", "A")), a, HEAD);
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(a.sha);
  });

  it("A.9: base=A local=A remote=B → B, clean pull (4.3)", async () => {
    const b = side("n.md", "B");
    const r = await _diff3(
      makeDeps(),
      t(side("n.md", "A"), b),
      side("n.md", "A"),
      HEAD,
    );
    expect(r).toEqual({ kind: "file", file: b });
  });

  it("A.10: base=A local=B remote=A → B, clean push (4.4)", async () => {
    const b = side("n.md", "B");
    const r = await _diff3(
      makeDeps(),
      t(side("n.md", "A"), side("n.md", "A")),
      b,
      HEAD,
    );
    expect(r).toEqual({ kind: "file", file: b });
  });

  it("A.11: base=A local=B remote=B → B, both agreed (2.a)", async () => {
    const b = side("n.md", "B");
    const r = await _diff3(makeDeps(), t(side("n.md", "A"), side("n.md", "B")), b, HEAD);
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(b.sha);
  });

  it("A.12: base=A local=null remote=null → A (2.b, null-as-base)", async () => {
    const a = side("n.md", "A");
    const r = await _diff3(makeDeps(), t(a, emptyFileInfo()), null, HEAD);
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(a.sha);
  });

  it("A.13: base=A local=B remote=null → B (4.5.a)", async () => {
    const b = side("n.md", "B");
    const r = await _diff3(makeDeps(), t(side("n.md", "A"), emptyFileInfo()), b, HEAD);
    expect(r).toEqual({ kind: "file", file: b });
  });

  it("A.14: base=A local=null remote=B → B (4.5.b)", async () => {
    const b = side("n.md", "B");
    const r = await _diff3(makeDeps(), t(side("n.md", "A"), b), null, HEAD);
    expect(r).toEqual({ kind: "file", file: b });
  });

  // FIELD BUG 2026-10-05 (owner's vault): the STANDARD branch lacked
  // the two "one side null, the other unchanged" rules the .obsidian/
  // branch got on 2026-08-28 (A1.15/16). local == base with remote ==
  // null fell through every rule to the merge path and fetched a blob
  // for a null sha (TypeError in getBlob). Reached when the canonical
  // write-back produced a batch entry equal to its own baseline.
  it("A.30: base=A local=A remote=null → A, nothing fetched (4.5.c — null-as-base, local unchanged)", async () => {
    const base = side("n.md", "A");
    const r = await _diff3(
      makeDeps({ getContentsMetadataAtRef: async () => ({ sha: "live", size: 2 }) }),
      t(base, emptyFileInfo()),
      side("n.md", "A"),
      HEAD,
    );
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(base.sha);
    expect(repoFetches).toEqual([]);
    expect(metaCalls).toEqual([]);
  });

  it("A.31: base=A local=null remote=A → A (4.5.d — the mirror; no caller reaches it today, pinned for totality)", async () => {
    const base = side("n.md", "A");
    const r = await _diff3(makeDeps(), t(base, side("n.md", "A")), null, HEAD);
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(base.sha);
  });

  it("A.15: base=A local=B remote=deleted → B wins (4.6.a, edit beats delete)", async () => {
    const b = side("n.md", "B");
    const r = await _diff3(
      makeDeps(),
      t(side("n.md", "A"), deletedSide("n.md")),
      b,
      HEAD,
    );
    expect(r).toEqual({ kind: "file", file: b });
  });

  it("A.16: base=A local=deleted remote=B → MANUAL_CONFLICT (4.6.b — the deliberate asymmetry of A.15)", async () => {
    const r = await _diff3(
      makeDeps(),
      t(side("n.md", "A"), side("n.md", "B")),
      deletedSide("n.md"),
      HEAD,
    );
    expect(r).toEqual({ kind: "manual-conflict" });
  });

  it("A.17: base=A both deleted → deleted, no conflict (sentinel equality, 2.a)", async () => {
    const r = await _diff3(
      makeDeps(),
      t(side("n.md", "A"), deletedSide("n.md")),
      deletedSide("n.md"),
      HEAD,
    );
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(DELETED_SHA_HASH);
  });

  it("A.18: size gate — max smaller than max(sizes) → MANUAL_CONFLICT even though diff3 would merge cleanly (4.7)", async () => {
    // Non-overlapping edits — a real diff3 merges this cleanly.
    const base = side("n.md", "one\ntwo\nthree\n");
    const local = side("n.md", "ONE\ntwo\nthree\n");
    const remote = side("n.md", "one\ntwo\nTHREE\n");
    const deps = makeDeps({ maxAutoMergeFileSize: () => 5 });
    expect(await _diff3(deps, t(base, remote), local, HEAD)).toEqual({
      kind: "manual-conflict",
    });
    // Sanity: with a permissive limit the same inputs DO merge.
    const ok = await _diff3(makeDeps(), t(base, remote), local, HEAD);
    expect(ok.kind).toBe("file");
  });

  it("A.19: maximum_auto_merge_file_size=0 → diff3 never runs, every differing pair conflicts", async () => {
    let merges = 0;
    const deps = makeDeps({
      maxAutoMergeFileSize: () => 0,
      mergeBlobs: async (...args) => {
        merges += 1;
        return mergeBlobsWithMainThreadDiff3(...args);
      },
    });
    const r = await _diff3(
      deps,
      t(side("n.md", "one\n"), side("n.md", "two\n")),
      side("n.md", "three\n"),
      HEAD,
    );
    expect(r).toEqual({ kind: "manual-conflict" });
    expect(merges).toBe(0);
  });

  it("A.20: sides disagree on path → COMPARE_WRONG_FILES", async () => {
    await expect(
      _diff3(
        makeDeps(),
        t(side("a.md", "A"), side("b.md", "R")),
        side("a.md", "L"),
        HEAD,
      ),
    ).rejects.toThrow(CompareWrongFilesError);
  });

  it("A.21: local.blob absent and not in sync_store → LOCAL_FILE_IS_NOT_FOUND_ERROR", async () => {
    const local = fi({ path: "n.md", sha: "sha-l", size: 3, mode: "" });
    await expect(
      _diff3(
        makeDeps(),
        t(side("n.md", "A"), side("n.md", "R")),
        local,
        HEAD,
      ),
    ).rejects.toThrow(LocalFileNotFoundError);
  });

  it("A.22: remote.blob missing from store, fetched from GitHub → merge succeeds, blob SAVED to store", async () => {
    const base = side("n.md", "one\ntwo\nthree\n");
    const local = side("n.md", "ONE\ntwo\nthree\n");
    const remoteContent = "one\ntwo\nTHREE\n";
    const remoteSha = await calculateGitBlobSHA(enc(remoteContent));
    const remote = fi({
      path: "n.md",
      sha: remoteSha,
      size: remoteContent.length,
      mode: "",
    });
    const deps = makeDeps({
      getBlobFromRepo: async (sha) => {
        repoFetches.push(sha);
        return sha === remoteSha ? enc(remoteContent) : null;
      },
    });
    const r = await _diff3(deps, t(base, remote), local, HEAD);
    expect(r.kind).toBe("file");
    expect(dec((r as { file: FileInfo }).file.blob!)).toBe(
      "ONE\ntwo\nTHREE\n",
    );
    expect(repoFetches).toEqual([remoteSha]);
    expect(await syncStore.existInSyncStore(remoteSha)).toBe(true);
  });

  it("A.23: remote blob NOT in store and NOT on GitHub → REMOTE_FILE_IS_NOT_EXIST_IN_REPO_ERROR", async () => {
    const remote = fi({ path: "n.md", sha: "gone-sha", size: 3, mode: "" });
    await expect(
      _diff3(
        makeDeps(),
        t(side("n.md", "A"), remote),
        side("n.md", "L"),
        HEAD,
      ),
    ).rejects.toThrow(RemoteFileNotInRepoError);
  });

  it("A.24: base blob NOT in store and NOT on GitHub → BASE_FILE_IS_NOT_EXIST_IN_REPO_ERROR", async () => {
    const base = fi({ path: "n.md", sha: "gone-base", size: 3, mode: "" });
    await expect(
      _diff3(
        makeDeps(),
        t(base, side("n.md", "R")),
        side("n.md", "L"),
        HEAD,
      ),
    ).rejects.toThrow(BaseFileNotInRepoError);
  });

  it("A.25: NETWORK_ERROR during blob download propagates — never swallowed into a domain error", async () => {
    const remote = fi({ path: "n.md", sha: "sha-r", size: 3, mode: "" });
    const deps = makeDeps({
      getBlobFromRepo: async () => {
        throw new NetworkError("net down");
      },
    });
    await expect(
      _diff3(deps, t(side("n.md", "A"), remote), side("n.md", "L"), HEAD),
    ).rejects.toThrow(NetworkError);
  });

  it("A.26: a clean merge gets a fresh sha, is stored exactly once (skip when present), mtime=null", async () => {
    const base = side("n.md", "one\ntwo\nthree\n");
    const local = side("n.md", "ONE\ntwo\nthree\n");
    const remote = side("n.md", "one\ntwo\nTHREE\n");
    let saves = 0;
    const origSave = syncStore.saveBlobToSyncStore.bind(syncStore);
    syncStore.saveBlobToSyncStore = async (sha, bytes) => {
      saves += 1;
      return origSave(sha, bytes);
    };
    const r1 = await _diff3(makeDeps(), t(base, remote), local, HEAD);
    expect(r1.kind).toBe("file");
    const f = (r1 as { file: FileInfo }).file;
    expect(f.mtime).toBeNull();
    expect(f.sha).toBe(await calculateGitBlobSHA(f.blob!));
    expect(f.size).toBe(f.blob!.byteLength);
    expect(saves).toBe(1);
    // Second identical merge: the blob is already content-addressed
    // in the store — no second write.
    await _diff3(makeDeps(), t(base, remote), local, HEAD);
    expect(saves).toBe(1);
  });

  it("A.27: CRLF base, LF local + LF remote truly diverged → merge keeps LF (local's style)", async () => {
    const base = side("n.md", "one\r\ntwo\r\nthree\r\n");
    const local = side("n.md", "ONE\ntwo\nthree\n");
    const remote = side("n.md", "one\ntwo\nTHREE\n");
    const r = await _diff3(makeDeps(), t(base, remote), local, HEAD);
    expect(r.kind).toBe("file");
    const text = dec((r as { file: FileInfo }).file.blob!);
    expect(text).toBe("ONE\ntwo\nTHREE\n");
    expect(text).not.toContain("\r");
  });

  it("A.28: mirror — CRLF local, LF base/remote → merge keeps CRLF (local's style)", async () => {
    const base = side("n.md", "one\ntwo\nthree\n");
    const local = side("n.md", "ONE\r\ntwo\r\nthree\r\n");
    const remote = side("n.md", "one\ntwo\nTHREE\n");
    const r = await _diff3(makeDeps(), t(base, remote), local, HEAD);
    expect(r.kind).toBe("file");
    expect(dec((r as { file: FileInfo }).file.blob!)).toBe(
      "ONE\r\ntwo\r\nTHREE\r\n",
    );
  });

  it("A.29: local with MIXED line endings → dominant style wins (detectEol tie-break)", async () => {
    // local: 2×CRLF + 1×LF → CRLF dominant.
    const base = side("n.md", "one\ntwo\nthree\nfour\n");
    const local = side("n.md", "ONE\r\ntwo\r\nthree\nfour\n");
    const remote = side("n.md", "one\ntwo\nthree\nFOUR\n");
    const r = await _diff3(makeDeps(), t(base, remote), local, HEAD);
    expect(r.kind).toBe("file");
    expect(dec((r as { file: FileInfo }).file.blob!)).toBe(
      "ONE\r\ntwo\r\nthree\r\nFOUR\r\n",
    );
  });

  // ── A.1: the .obsidian/ + plugins/** branch ─────────────────────

  const OB = ".obsidian/app.json";
  const HK = ".obsidian/hotkeys.json";

  it("A1.1/A1.2: .obsidian, base=null, single side → that side; NO deps touched (never reaches the standard/merge machinery)", async () => {
    const local = side(OB, "L");
    const deps = makeDeps({
      mergeBlobs: async () => {
        throw new Error("A1.1: merge must not run");
      },
    });
    expect(await _diff3(deps, null, local, HEAD)).toEqual({
      kind: "file",
      file: local,
    });
    const remote = side(OB, "R");
    expect(
      await _diff3(deps, t(emptyFileInfo(), remote), null, HEAD),
    ).toEqual({ kind: "file", file: remote });
    expect(repoFetches).toEqual([]);
    expect(metaCalls).toEqual([]);
  });

  it("A1.3/A1.4: .obsidian, base=null, delete-vs-real → the LIVE side wins, mtime not consulted (3.b.1.c/d)", async () => {
    const remote = side(OB, "R");
    const r1 = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), remote),
      deletedSide(OB),
      HEAD,
    );
    expect(r1.kind).toBe("file");
    expect((r1 as { file: FileInfo }).file.sha).toBe(remote.sha);

    const local = side(OB, "L");
    const r2 = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), deletedSide(OB)),
      local,
      HEAD,
    );
    expect(r2).toEqual({ kind: "file", file: local });
  });

  // Owner, 2026-10-10 (field: a NEW phone vault's default
  // .obsidian/core-plugins.json overwrote the repo's on the first Sync,
  // because the freshly created file was "newer"). With NO record to
  // compare against (base=null — both sides created the file on their
  // own), the REPOSITORY wins: a new device adopts the vault's settings
  // instead of imposing its defaults. With a common base, "newer wins"
  // stays (3.b.2.e, A1.13/A1.14).
  it("A1.5/A1.6: .obsidian, base=null, both real and different → the REMOTE wins whatever the mtimes, NO conflict (3.b.1.e)", async () => {
    const localNewer = side(OB, "L", { mtime: 2000 });
    const remoteOlder = side(OB, "R", { mtime: 1000 });
    const r1 = await _diff3(makeDeps(), t(emptyFileInfo(), remoteOlder), localNewer, HEAD);
    expect(r1).toEqual({ kind: "file", file: remoteOlder });

    const r2 = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), side(OB, "R2", { mtime: 3000 })),
      side(OB, "L2", { mtime: 1000 }),
      HEAD,
    );
    expect(r2.kind).toBe("file");
    expect((r2 as { file: FileInfo }).file.mtime).toBe(3000);
  });

  it("A1.5b: base=null needs NO remote mtime — no network fill is asked for", () => {
    expect(
      needsObsidianMtimeTiebreak(t(emptyFileInfo(), side(OB, "R", { mtime: null })), side(OB, "L", { mtime: 2000 }), ".obsidian", PLUGIN_ID),
    ).toBe(false);
  });

  it("A1.7/A1.8: .obsidian, base=A, one side unchanged → the changed side wins (3.b.2.a/b)", async () => {
    const base = side(HK, "A");
    const local = side(HK, "B");
    // remote unchanged as remote==base
    const r1 = await _diff3(makeDeps(), t(base, side(HK, "A")), local, HEAD);
    expect(r1).toEqual({ kind: "file", file: local });
    // remote unchanged as remote=null
    const r2 = await _diff3(makeDeps(), t(base, emptyFileInfo()), local, HEAD);
    expect(r2).toEqual({ kind: "file", file: local });

    const remote = side(HK, "C");
    const r3 = await _diff3(makeDeps(), t(base, remote), side(HK, "A"), HEAD);
    expect(r3).toEqual({ kind: "file", file: remote });
    const r4 = await _diff3(makeDeps(), t(base, remote), null, HEAD);
    expect(r4).toEqual({ kind: "file", file: remote });
  });

  it("A1.9: STRONGEST contrast — .obsidian, base=A, local=deleted, remote edited → remote wins, NO conflict (3.b.2.c inverts 4.6.b)", async () => {
    const remote = side(HK, "edited");
    const r = await _diff3(
      makeDeps(),
      t(side(HK, "A"), remote),
      deletedSide(HK),
      HEAD,
    );
    expect(r).toEqual({ kind: "file", file: remote }); // A.16's shape → conflict OUTSIDE .obsidian
  });

  it("A1.10: mirror — remote=deleted, local edited → local wins (3.b.2.d)", async () => {
    const local = side(HK, "edited");
    const r = await _diff3(
      makeDeps(),
      t(side(HK, "A"), deletedSide(HK)),
      local,
      HEAD,
    );
    expect(r).toEqual({ kind: "file", file: local });
  });

  it("A1.11/A1.12: boundary — deletion with the OTHER side unchanged propagates QUIETLY via a/b, not the DELETED branch", async () => {
    const base = side(HK, "A");
    // local=deleted, remote==base → 3.b.2.a returns LOCAL (the deletion).
    const del = deletedSide(HK);
    const r1 = await _diff3(makeDeps(), t(base, side(HK, "A")), del, HEAD);
    expect(r1.kind).toBe("file");
    expect((r1 as { file: FileInfo }).file.mode).toBe(DELETED);
    // remote=deleted, local==base → 3.b.2.b returns REMOTE (the deletion).
    const r2 = await _diff3(
      makeDeps(),
      t(base, deletedSide(HK)),
      side(HK, "A"),
      HEAD,
    );
    expect(r2.kind).toBe("file");
    expect((r2 as { file: FileInfo }).file.mode).toBe(DELETED);
  });

  it("A1.13/A1.14: .obsidian, base=A, both changed differently → newer mtime wins, no diff3, no conflict (3.b.2.e)", async () => {
    const base = side(HK, "A");
    let merges = 0;
    const deps = makeDeps({
      mergeBlobs: async () => {
        merges += 1;
        return { kind: "conflict" };
      },
    });
    const newerLocal = side(HK, "B", { mtime: 2000 });
    const r1 = await _diff3(deps, t(base, side(HK, "C", { mtime: 1000 })), newerLocal, HEAD);
    expect(r1).toEqual({ kind: "file", file: newerLocal });

    const newerRemote = side(HK, "C", { mtime: 5000 });
    const r2 = await _diff3(deps, t(base, newerRemote), side(HK, "B", { mtime: 1000 }), HEAD);
    expect(r2).toEqual({ kind: "file", file: newerRemote });
    expect(merges).toBe(0);
  });

  it("A1.15/A1.16 (regression 2026-08-28): base=A with one side null and the other unchanged → base's value, no assert/fall-through", async () => {
    const base = side(OB, "A");
    // local=null, remote==base → 3.b.2.b returns remote (== base value).
    const remoteAsBase = side(OB, "A");
    const r1 = await _diff3(makeDeps(), t(base, remoteAsBase), null, HEAD);
    expect(r1.kind).toBe("file");
    expect((r1 as { file: FileInfo }).file.sha).toBe(base.sha);
    // local==base, remote=null → 3.b.2.a returns local (== base value).
    const r2 = await _diff3(
      makeDeps(),
      t(base, emptyFileInfo()),
      side(OB, "A"),
      HEAD,
    );
    expect(r2.kind).toBe("file");
    expect((r2 as { file: FileInfo }).file.sha).toBe(base.sha);
  });

  // Owner, 2026-10-18: the config folder is the VAULT's (vault.configDir),
  // not the literal ".obsidian" — Obsidian lets a vault rename it. The
  // auto-resolve branch, the plugin-core seam and the mtime gate follow it;
  // a folder merely NAMED ".obsidian" in such a vault is an ordinary one.
  // Owner, 2026-10-24: `.gitignore` files under the config folder follow the
  // STANDARD rules (merge / conflict copy) — people write them, and the
  // config branch's "no base -> repository wins" made a user's rule vanish
  // silently (field, three vaults). Everything else in the folder, and OUR
  // plugin's own constant .gitignore, keep the config branch.
  describe("A1 — .gitignore files under the config folder follow the standard rules", () => {
    const CD = ".obsidian/.gitignore";
    const OTHER = ".obsidian/plugins/some-plugin/.gitignore";
    const SELF_GI = `.obsidian/plugins/${PLUGIN_ID}/.gitignore`;

    it("🔑 no base, both sides different → a CONFLICT, not 'the repository wins'", async () => {
      for (const p of [CD, OTHER]) {
        const r = await _diff3(makeDeps(), t(emptyFileInfo(), side(p, "R\n")), side(p, "L\n"), HEAD);
        expect(r, p).toEqual({ kind: "manual-conflict" });
      }
    });

    it("🔑 both changed, apart → a clean line merge", async () => {
      for (const p of [CD, OTHER]) {
        const base = side(p, "a\nb\nc\nd\ne\n");
        const r = await _diff3(
          makeDeps(),
          t(base, side(p, "a\nb\nc\nd\nE\n")),
          side(p, "A\nb\nc\nd\ne\n"),
          HEAD,
        );
        expect(r.kind, p).toBe("file");
        expect(new TextDecoder().decode((r as { file: FileInfo }).file.blob!), p).toBe("A\nb\nc\nd\nE\n");
      }
    });

    it("both changed the same line → a conflict", async () => {
      const base = side(CD, "a\n");
      const r = await _diff3(makeDeps(), t(base, side(CD, "R\n", { mtime: 9 })), side(CD, "L\n", { mtime: 1 }), HEAD);
      expect(r).toEqual({ kind: "manual-conflict" });
    });

    it("our OWN plugin .gitignore and other config files keep the config branch (newest wins)", async () => {
      for (const p of [SELF_GI, ".obsidian/app.json"]) {
        const newerLocal = side(p, "B", { mtime: 2000 });
        const r = await _diff3(makeDeps(), t(side(p, "A"), side(p, "C", { mtime: 1000 })), newerLocal, HEAD);
        expect(r, p).toEqual({ kind: "file", file: newerLocal });
      }
    });

    it("needsObsidianMtimeTiebreak is false for them, true for the rest", () => {
      const both = (p: string) =>
        needsObsidianMtimeTiebreak(t(side(p, "A"), side(p, "C", { mtime: null })), side(p, "B"), ".obsidian", PLUGIN_ID);
      expect(both(CD)).toBe(false);
      expect(both(OTHER)).toBe(false);
      expect(both(SELF_GI)).toBe(true);
      expect(both(".obsidian/app.json")).toBe(true);
    });
  });

  // Owner, 2026-10-24: a difference ONLY in our `# ===== plugin version: … =====`
  // lines is not a conflict — the newer version wins. Otherwise a device on an
  // older build that switches config sync ON (no base) would get a conflict
  // copy for the version alone. Applies to the files that carry such lines:
  // <vault>/.gitignore and <configDir>/.gitignore.
  describe("A1 — managed .gitignore: a difference only in version lines is not a conflict", () => {
    const at = (version: string, extra = "") =>
      [
        beginMarker("invariants"),
        versionLine("invariants", version),
        "plugins/*/*",
        endMarker("invariants"),
        "",
        "*.ab",
        ...(extra ? [extra] : []),
        "",
        beginMarker("final"),
        versionLine("final", version),
        "workspace.json",
        endMarker("final"),
        "",
      ].join("\n");
    const text = (r: unknown) => new TextDecoder().decode((r as { file: FileInfo }).file.blob!);

    for (const p of [".obsidian/.gitignore", ".gitignore"]) {
      it(`🔑 ${p}: no base, only the version differs → the NEWER side, both ways`, async () => {
        const older = side(p, at("2.0.3-beta"));
        const newer = side(p, at("2.0.4-beta"));
        expect(await _diff3(makeDeps(), t(emptyFileInfo(), newer), older, HEAD)).toEqual({ kind: "file", file: newer });
        expect(await _diff3(makeDeps(), t(emptyFileInfo(), older), newer, HEAD)).toEqual({ kind: "file", file: newer });
      });

      it(`${p}: no base, a RULE differs too → still a conflict`, async () => {
        const r = await _diff3(
          makeDeps(),
          t(emptyFileInfo(), side(p, at("2.0.4-beta", "*.remote"))),
          side(p, at("2.0.3-beta", "*.local")),
          HEAD,
        );
        expect(r).toEqual({ kind: "manual-conflict" });
      });

      it(`🔑 ${p}: both sides bumped the version differently, one also added a rule → merged, highest version`, async () => {
        const base = side(p, at("2.0.3-beta"));
        const r = await _diff3(
          makeDeps(),
          t(base, side(p, at("2.0.4-beta", "*.remote"))),
          side(p, at("2.0.5-beta")),
          HEAD,
        );
        expect(r.kind).toBe("file");
        expect(text(r)).toBe(at("2.0.5-beta", "*.remote"));
      });
    }

    it("an ordinary file is not touched by this rule", async () => {
      const p = "notes/x.md";
      const r = await _diff3(
        makeDeps(),
        t(emptyFileInfo(), side(p, at("2.0.4-beta"))),
        side(p, at("2.0.3-beta")),
        HEAD,
      );
      expect(r).toEqual({ kind: "manual-conflict" });
    });
  });

  // Owner, 2026-10-24: "the natural course of events is no conflicts at
  // all" — an AUTOMATIC resolution of a real collision (both sides moved)
  // is reported, so the WARN filter of the log viewer finds it. Ordinary
  // one-sided changes are not.
  describe("onAutoResolve — every automatic resolution of a collision is reported", () => {
    const calls: Array<[string, string]> = [];
    const deps = () => makeDeps({ onAutoResolve: (p: string, how: string) => calls.push([p, how]) });
    beforeEach(() => calls.splice(0));

    it("🔑 a clean 3-way merge", async () => {
      const p = "n.md";
      await _diff3(deps(), t(side(p, "a\nb\nc\nd\ne\n"), side(p, "a\nb\nc\nd\nE\n")), side(p, "A\nb\nc\nd\ne\n"), HEAD);
      expect(calls).toEqual([[p, "merged"]]);
    });

    it("🔑 config folder: both changed → the newer file won", async () => {
      await _diff3(deps(), t(side(HK, "A"), side(HK, "C", { mtime: 1000 })), side(HK, "B", { mtime: 2000 }), HEAD);
      expect(calls).toEqual([[HK, "newer-local"]]);
    });

    it("config folder: no base, both created → the repository won", async () => {
      await _diff3(deps(), t(emptyFileInfo(), side(OB, "R")), side(OB, "L"), HEAD);
      expect(calls).toEqual([[OB, "repository-without-base"]]);
    });

    it("an edit beats a deletion (standard rule 4.6.a)", async () => {
      const p = "n.md";
      await _diff3(deps(), t(side(p, "A"), deletedSide(p)), side(p, "B"), HEAD);
      expect(calls).toEqual([[p, "edit-beats-delete"]]);
    });

    it("a one-sided change is NOT reported", async () => {
      const p = "n.md";
      await _diff3(deps(), t(side(p, "A"), side(p, "B")), side(p, "A"), HEAD);
      expect(calls).toEqual([]);
    });
  });

  it("A1 🔑 a renamed config folder gets the auto-resolve branch; '.obsidian/' there is ordinary", async () => {
    const CFG = ".obsidian-mobile";
    const deps = makeDeps({
      configDir: CFG,
      mergeBlobs: async () => ({ kind: "conflict" }),
    });
    const p = `${CFG}/hotkeys.json`;
    const newerLocal = side(p, "B", { mtime: 2000 });
    expect(await _diff3(deps, t(side(p, "A"), side(p, "C", { mtime: 1000 })), newerLocal, HEAD)).toEqual({
      kind: "file",
      file: newerLocal,
    });
    expect(
      needsObsidianMtimeTiebreak(t(side(p, "A"), side(p, "C", { mtime: 1000 })), newerLocal, CFG, PLUGIN_ID),
    ).toBe(true);

    const plugin = `${CFG}/plugins/some-plugin/main.js`;
    expect(
      await _diff3(deps, t(side(plugin, "A"), side(plugin, "R", { mtime: 9 })), side(plugin, "L", { mtime: 1 }), HEAD),
    ).toEqual({ kind: "plugin-dispatch" });

    const plain = ".obsidian/hotkeys.json"; // NOT the config folder in this vault
    const r = await _diff3(deps, t(side(plain, "A\n"), side(plain, "C\n")), side(plain, "B\n"), HEAD);
    expect(r.kind).not.toBe("file");
    expect(
      needsObsidianMtimeTiebreak(t(side(plain, "A"), side(plain, "C")), side(plain, "B"), CFG, PLUGIN_ID),
    ).toBe(false);
  });

  it("A1.17/A1.18: plugins/<id>/{manifest.json,main.js,styles.css} → plugin-dispatch stub, NOT mtime-tiebreak, NOT standard rules", async () => {
    for (const name of ["manifest.json", "main.js", "styles.css"]) {
      const p = `.obsidian/plugins/some-plugin/${name}`;
      const r = await _diff3(
        makeDeps(),
        t(side(p, "A"), side(p, "R", { mtime: 9000 })),
        side(p, "L", { mtime: 1 }),
        HEAD,
      );
      expect(r).toEqual({ kind: "plugin-dispatch" });
    }
  });

  it("🔑 FIELD BUG 2026-09-28: remote UNCHANGED + local edited is NOT a collision", async () => {
    // Reproduces a one-device, one-user data loss.
    //
    // Two batches went out in one drain (an older one had been stuck
    // behind an expired token). Batch 1 pushed the OLD main.js, moving the
    // head. Batch 2 then read main.js at the NEW head — our own bytes from
    // seconds earlier — and 3.a called it a collision, because
    // isPluginCoreCollision asks only whether BOTH SIDES EXIST, never
    // whether the remote actually MOVED. The mtime tiebreak then handed
    // the vault the stale build, overwriting the fresh one.
    //
    // `base === remote` is the whole point: the server did not change.
    // That is an ordinary local edit, which 3.b already answers
    // correctly — the seam must not intercept it.
    //
    // mtimes are set so that reaching the tiebreak GIVES REMOTE THE WIN,
    // exactly as in the field: if this ever regresses, it fails loudly
    // rather than passing by luck.
    const p = ".obsidian/plugins/some-plugin/main.js";
    const unchanged = side(p, "OLD", { mtime: 9999 });
    const r = await _diff3(
      makeDeps(),
      t(side(p, "OLD"), unchanged),
      side(p, "NEW", { mtime: 1 }),
      HEAD,
    );
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(side(p, "NEW").sha);
  });

  it("…and the mirror: local UNCHANGED + remote moved is an ordinary pull", async () => {
    // The other one-sided case, stated so a fix cannot satisfy the test
    // above by simply always returning local.
    const p = ".obsidian/plugins/some-plugin/main.js";
    const r = await _diff3(
      makeDeps(),
      t(side(p, "OLD"), side(p, "NEW", { mtime: 1 })),
      side(p, "OLD", { mtime: 9999 }),
      HEAD,
    );
    expect(r.kind).toBe("file");
    expect((r as { file: FileInfo }).file.sha).toBe(side(p, "NEW").sha);
  });

  it("gate fix 2026-08-31: a ONE-SIDED plugin-core change is ordinary 3.b traffic, NOT a dispatch (the wide seam made plugin files never sync — I2)", async () => {
    const p = ".obsidian/plugins/some-plugin/main.js";
    // New local plugin file, remote absent → local wins (3.b.1.a).
    const push = await _diff3(
      makeDeps(),
      null,
      side(p, "L", { mtime: 100 }),
      HEAD,
    );
    expect(push.kind).toBe("file");
    expect((push as { file: FileInfo }).file.sha).toBe(
      side(p, "L", {}).sha,
    );
    // Remote-only plugin update, local absent → remote wins (3.b.1.b).
    const pull = await _diff3(
      makeDeps(),
      t(side(p, "A"), side(p, "R", { mtime: 200 })),
      null,
      HEAD,
    );
    expect(pull.kind).toBe("file");
    expect((pull as { file: FileInfo }).file.sha).toBe(side(p, "R", {}).sha);
  });

  // FIELD BUG 2026-10-05 (owner's fresh test vault, reproduced twice):
  // every core file of a plugin that existed ONLY on the server went
  // through the plugin-collision resolver — one extra commits-for-path
  // request each (~11 s for 26 files) and a log line claiming a
  // collision that never was. The Vault-step hands _diff3 an absent
  // local file as DELETED (B.9); the DELETED sentinel is a non-null sha,
  // so isPluginCoreCollision read "never had it" as "deleted it".
  //
  // Owner's rule: with NO BASE for the path there is nothing anyone could
  // have deleted — the side that EXISTS wins, no collision. With a base,
  // a deletion on either side IS a genuine collision and stays with the
  // version resolver (pinned below, so a fix cannot simply exclude
  // DELETED everywhere).
  describe("plugin core: an absent side with no base is not a collision", () => {
    const names = ["manifest.json", "main.js", "styles.css"];

    it("🔑 no base, NOT on disk (the Vault-step's DELETED form), on the server → the server's file, no dispatch", async () => {
      for (const name of names) {
        const p = `.obsidian/plugins/cmdr/${name}`;
        const remote = side(p, "R", { mtime: 200 });
        const r = await _diff3(makeDeps(), t(emptyFileInfo(), remote), deletedSide(p), HEAD);
        expect(r, name).toEqual({ kind: "file", file: remote });
      }
    });

    it("…mirror: no base, on disk, the server's side DELETED → the local file, no dispatch", async () => {
      for (const name of names) {
        const p = `.obsidian/plugins/cmdr/${name}`;
        const local = side(p, "L", { mtime: 100 });
        const r = await _diff3(makeDeps(), t(emptyFileInfo(), deletedSide(p)), local, HEAD);
        expect(r, name).toEqual({ kind: "file", file: local });
      }
    });

    it("no base, BOTH sides exist and differ → still a genuine collision (version decides)", async () => {
      const p = ".obsidian/plugins/cmdr/main.js";
      const r = await _diff3(
        makeDeps(),
        t(emptyFileInfo(), side(p, "R", { mtime: 200 })),
        side(p, "L", { mtime: 100 }),
        HEAD,
      );
      expect(r).toEqual({ kind: "plugin-dispatch" });
    });

    it("🔑 WITH a base: deleted locally vs edited on the server IS a collision (owner: deletion is possible)", async () => {
      const p = ".obsidian/plugins/cmdr/main.js";
      const r = await _diff3(
        makeDeps(),
        t(side(p, "A"), side(p, "R", { mtime: 200 })),
        deletedSide(p),
        HEAD,
      );
      expect(r).toEqual({ kind: "plugin-dispatch" });
    });

    it("🔑 WITH a base: edited locally vs deleted on the server IS a collision", async () => {
      const p = ".obsidian/plugins/cmdr/main.js";
      const r = await _diff3(
        makeDeps(),
        t(side(p, "A"), deletedSide(p)),
        side(p, "L", { mtime: 100 }),
        HEAD,
      );
      expect(r).toEqual({ kind: "plugin-dispatch" });
    });
  });

  it("A1.19: plugins/<id>/data.json → NOT the plugin branch; resolves via mtime-tiebreak (3.b)", async () => {
    const p = ".obsidian/plugins/some-plugin/data.json";
    const newerRemote = side(p, "R", { mtime: 2000 });
    const r = await _diff3(
      makeDeps(),
      t(side(p, "A"), newerRemote),
      side(p, "L", { mtime: 1000 }),
      HEAD,
    );
    expect(r).toEqual({ kind: "file", file: newerRemote });
  });

  it("A1.20: the SAME input shapes as A1.5/A1.13 but OUTSIDE .obsidian → standard resolution (conflict / real diff3)", async () => {
    // Shape of A1.5 (base=null, both real, differing) outside .obsidian
    // → rule 4.2 MANUAL_CONFLICT, mtime ignored.
    const r1 = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), side("n.md", "R", { mtime: 1 })),
      side("n.md", "L", { mtime: 9000 }),
      HEAD,
    );
    expect(r1).toEqual({ kind: "manual-conflict" });

    // Shape of A1.13 (base=A, both changed) outside .obsidian → REAL
    // diff3 merge, never an mtime auto-win.
    const r2 = await _diff3(
      makeDeps(),
      t(
        side("n.md", "one\ntwo\nthree\n"),
        side("n.md", "one\ntwo\nTHREE\n", { mtime: 1 }),
      ),
      side("n.md", "ONE\ntwo\nthree\n", { mtime: 9000 }),
      HEAD,
    );
    expect(r2.kind).toBe("file");
    expect(dec((r2 as { file: FileInfo }).file.blob!)).toBe(
      "ONE\ntwo\nTHREE\n",
    );
  });

  it("A1 mtime fallback (owner rule, pure-function half of A.1 п.22/23): unknown mtime on EITHER side → remote wins", async () => {
    // remote.mtime null (§II.12 tree-fallback), local.mtime real: a
    // naive JS `local.mtime > remote.mtime` coerces null to 0 and
    // hands the win to local — the exact inversion of the owner's
    // "ambiguity → remote" rule. The explicit null guard is what this
    // test pins.
    const remoteNoMtime = side(OB, "R", { mtime: null });
    const r1 = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), remoteNoMtime),
      side(OB, "L", { mtime: 5000 }),
      HEAD,
    );
    expect(r1.kind).toBe("file");
    expect((r1 as { file: FileInfo }).file.sha).toBe(remoteNoMtime.sha);
    // local.mtime 0 (legacy batch / stat null fallback) → remote too.
    const remoteOld = side(OB, "R2", { mtime: 1 });
    const r2 = await _diff3(
      makeDeps(),
      t(emptyFileInfo(), remoteOld),
      side(OB, "L2", { mtime: 0 }),
      HEAD,
    );
    expect((r2 as { file: FileInfo }).file.sha).toBe(remoteOld.sha);
  });

  // ── A1 mtime-sensitivity: the exhaustive cross-check ────────────

  it("A1 🔑 exhaustive: a verdict depends on mtime IF AND ONLY IF needsObsidianMtimeTiebreak says so", async () => {
    // THE guard against the 2026-09-23 class of defect, which no
    // mutation probe could have caught: every line did what its own
    // comment said, and the bug lived in the SEAM — _diff3 decides
    // 3.b.e internally using a mtime that the drain is responsible for
    // fetching, and the two sides disagreed about when that was needed.
    // A hand-written list of "cases that need a mtime" is the same
    // hand-copying that caused it, so this enumerates the whole input
    // space instead and derives the answer empirically: run _diff3
    // twice with the mtimes SWAPPED, and see whether the winner moved.
    //
    // If it moved, the outcome depends on mtime — and the predicate the
    // drain consults MUST have said so, or the drain would hand _diff3
    // a null and the null guard would silently pick remote every time.
    // If it did not move, the predicate must NOT claim a fetch is
    // needed, or every ordinary .obsidian file pays a network request
    // (the owner has 46 of them in one commit).
    const SHAS = [null, "BASE", "A", "B"] as const;
    const MODES = ["", DELETED] as const;
    const PATHS = [
      OB, // plain .obsidian file
      ".obsidian/plugins/p/main.js", // plugin-core seam (3.a)
      ".obsidian/plugins/p/data.json", // under plugins/, NOT core
      "note.md", // outside .obsidian entirely
    ];
    // Any network use at all would mean the branch fell through to the
    // standard rules, which this matrix is not modelling.
    const deps = makeDeps({
      mergeBlobs: async () => {
        throw new Error("mtime matrix: merge must not run");
      },
      getBlobFromRepo: async () => {
        throw new Error("mtime matrix: no blob fetch expected");
      },
      getContentsMetadataAtRef: async () => {
        throw new Error("mtime matrix: no metadata fetch expected");
      },
    });

    let sensitiveCases = 0;
    for (const p of PATHS) {
      for (const baseSha of [null, "BASE"] as const) {
        for (const localSha of SHAS) {
          for (const remoteSha of SHAS) {
            for (const localMode of MODES) {
              for (const remoteMode of MODES) {
                // A DELETED side with a sha is incoherent input.
                if (localMode === DELETED && localSha !== null) continue;
                if (remoteMode === DELETED && remoteSha !== null) continue;
                const mk = (lm: number, rm: number) => ({
                  tracked: {
                    base: fi({ path: p, sha: baseSha }),
                    remote: fi({
                      path: p,
                      sha: remoteSha,
                      mode: remoteMode,
                      mtime: rm,
                    }),
                  },
                  local: fi({
                    path: p,
                    sha: localSha,
                    mode: localMode,
                    mtime: lm,
                  }),
                });
                const label = `${p} base=${baseSha} local=${localSha}/${localMode || "live"} remote=${remoteSha}/${remoteMode || "live"}`;

                // Outside .obsidian/ the standard rules take over, and
                // those need sizes and blobs this matrix deliberately
                // does not model (they are covered by A.1-A.29). mtime
                // has no say anywhere in them, so the expected answer
                // is a flat false and running _diff3 would only assert
                // the setup.
                let mtimeSensitive = false;
                if (p.startsWith(".obsidian/")) {
                  const younger = mk(1000, 2000); // remote is newer
                  const older = mk(2000, 1000); // local is newer
                  const v1 = await _diff3(
                    deps,
                    younger.tracked,
                    younger.local,
                    HEAD,
                  );
                  const v2 = await _diff3(
                    deps,
                    older.tracked,
                    older.local,
                    HEAD,
                  );
                  const winner = (v: Awaited<ReturnType<typeof _diff3>>) =>
                    v.kind === "file" ? `file:${v.file.sha}` : v.kind;
                  mtimeSensitive = winner(v1) !== winner(v2);
                }

                // The predicate is asked with a null remote.mtime —
                // exactly the state Layer 2 leaves behind, and the only
                // state in which the drain has a decision to make.
                const asked = needsObsidianMtimeTiebreak(
                  {
                    base: fi({ path: p, sha: baseSha }),
                    remote: fi({
                      path: p,
                      sha: remoteSha,
                      mode: remoteMode,
                      mtime: null,
                    }),
                  },
                  fi({ path: p, sha: localSha, mode: localMode, mtime: 2000 }),
                  ".obsidian",
                  PLUGIN_ID,
                );
                expect(asked, label).toBe(mtimeSensitive);
                if (mtimeSensitive) sensitiveCases += 1;
              }
            }
          }
        }
      }
    }
    // Sanity on the matrix itself: a run that exercised NO mtime-
    // sensitive case would pass the iff vacuously and guard nothing.
    expect(sensitiveCases).toBeGreaterThan(0);
  });

  it("A1: the predicate is false outside .obsidian/, whatever the shas", () => {
    // `note.md` collisions become MANUAL_CONFLICT; mtime has no say
    // anywhere in the standard rules, and asking for one would buy a
    // network request that changes nothing.
    expect(
      needsObsidianMtimeTiebreak(
        { base: fi({ path: "note.md", sha: "BASE" }), remote: side("note.md", "R") },
        side("note.md", "L"),
        ".obsidian",
        PLUGIN_ID,
      ),
    ).toBe(false);
  });

  it("A1: a KNOWN remote mtime still reports as needing the tiebreak — the fetch is the caller's no-op, not ours", () => {
    // The predicate answers "does this path resolve by 3.b.e", not "is
    // a request required". Folding the null check in here would split
    // one question into two and invite a caller to skip the fill for
    // the wrong reason; the drain's fillRemoteMtime no-ops on a known
    // mtime instead.
    expect(
      needsObsidianMtimeTiebreak(
        {
          base: fi({ path: OB, sha: "BASE" }),
          remote: side(OB, "R", { mtime: 777 }),
        },
        side(OB, "L", { mtime: 888 }),
        ".obsidian",
        PLUGIN_ID,
      ),
    ).toBe(true);
  });

  // ── P.20-22: rule 7's lazy remote.size ──────────────────────────

  it("P.20/P.21: remote.size=null with NO bytes anywhere → exactly ONE metadata call, rule 7 uses the FETCHED size", async () => {
    const base = side("n.md", "one\ntwo\nthree\n");
    const local = side("n.md", "ONE\ntwo\nthree\n");
    // No blob in hand and nothing in the store → the genuine gap.
    const remote = fi({
      path: "n.md",
      sha: "sha-remote",
      size: null,
      mode: "",
    });
    // Fetched size 200 > max 100 → conflict; the decision came from
    // the fetched size, not a guess.
    const deps = makeDeps({
      maxAutoMergeFileSize: () => 100,
      getContentsMetadataAtRef: async (p) => {
        metaCalls.push(p);
        return { sha: "sha-remote", size: 200 };
      },
    });
    expect(await _diff3(deps, t(base, remote), local, HEAD)).toEqual({
      kind: "manual-conflict",
    });
    expect(metaCalls).toEqual(["n.md"]);
  });

  it("P.20b (free size): bytes in hand OR a blob already in sync_store → rule 7 costs ZERO metadata calls", async () => {
    const base = side("n.md", "one\ntwo\nthree\n");
    const local = side("n.md", "ONE\ntwo\nthree\n");
    const remoteText = "one\ntwo\nTHREE\n";

    // (a) blob in hand.
    const withBlob = fi({
      path: "n.md",
      sha: "sha-remote",
      size: null,
      blob: enc(remoteText),
      mode: "",
    });
    const r1 = await _diff3(makeDeps(), t(base, withBlob), local, HEAD);
    expect(r1.kind).toBe("file");
    expect(metaCalls).toEqual([]); // no network for a size we hold

    // (b) no blob, but the store already has it (pull-folding, a
    // previous drain, a Layer-2 inline fetch).
    metaCalls = [];
    const storedSha = await calculateGitBlobSHA(enc(remoteText));
    await syncStore.saveBlobToSyncStore(storedSha, enc(remoteText));
    const fromStore = fi({
      path: "n.md",
      sha: storedSha,
      size: null,
      mode: "",
    });
    const r2 = await _diff3(makeDeps(), t(base, fromStore), local, HEAD);
    expect(r2.kind).toBe("file");
    expect(metaCalls).toEqual([]); // the store's stat answered it

    // (c) the gate still bites when the free size is over the limit —
    // the shortcut changes the SOURCE of the number, not the rule.
    metaCalls = [];
    const tight = makeDeps({ maxAutoMergeFileSize: () => 5 });
    const r3 = await _diff3(tight, t(base, { ...fromStore }), local, HEAD);
    expect(r3).toEqual({ kind: "manual-conflict" });
    expect(metaCalls).toEqual([]);
  });

  it("P.20a: the path vanished from remote between discovery and the size fetch → RemoteFileNotInRepoError", async () => {
    const remote = fi({ path: "n.md", sha: "sha-r", size: null, mode: "" });
    await expect(
      _diff3(
        makeDeps(), // getContentsMetadataAtRef → null
        t(side("n.md", "A"), remote),
        side("n.md", "L"),
        HEAD,
      ),
    ).rejects.toThrow(RemoteFileNotInRepoError);
  });

  it("P.22: remote.size already present (Layer 2 / tree-fallback filled it) → ZERO extra metadata calls", async () => {
    const base = side("n.md", "one\ntwo\nthree\n");
    const local = side("n.md", "ONE\ntwo\nthree\n");
    const remote = side("n.md", "one\ntwo\nTHREE\n"); // size set by side()
    const r = await _diff3(makeDeps(), t(base, remote), local, HEAD);
    expect(r.kind).toBe("file");
    expect(metaCalls).toEqual([]);
  });

  it("mergeBlobs seam: non-text extension → conflict; invalid-UTF-8 under a text extension → conflict (round-trip gate, never silent corruption)", async () => {
    expect(
      await mergeBlobsWithMainThreadDiff3("img.png", enc("a"), enc("b"), enc("c")),
    ).toEqual({ kind: "conflict" });
    // cp1251-style bytes under a text extension: 0xEF alone is not
    // valid UTF-8 — decode/encode would not round-trip.
    const bad = new Uint8Array([0xef, 0xe0, 0xe1]).buffer as ArrayBuffer;
    expect(
      await mergeBlobsWithMainThreadDiff3("data.csv", bad, enc("x\n"), enc("y\n")),
    ).toEqual({ kind: "conflict" });
  });
});

// 🔑 TOTALITY (2026-10-05). The A.30 hole sat in the standard branch for
// weeks after the .obsidian/ branch had the same one fixed (A1.15/16):
// a rule table checked case by case misses the combination nobody
// listed. This walks EVERY combination — path class × base × local ×
// remote over {absent, A, B, C, deleted} — and pins the two properties
// a fall-through breaks: no store or repo access with a null sha, and
// no "rules 1-6 bug" assert. The metadata fake answers like a live
// repo, which is exactly what made the null fetch reachable in the field.
describe("_diff3 totality — every (base, local, remote) combination", () => {
  type S = "none" | "A" | "B" | "C" | "DEL";
  const STATES: S[] = ["none", "A", "B", "C", "DEL"];
  const mk = (p: string, st: S): FileInfo | null => {
    if (st === "none") return null;
    if (st === "DEL") return fi({ path: p, sha: "pre-sentinel", mode: DELETED });
    return side(p, st);
  };

  it("no combination fetches by a null sha or falls through to the rules-1-6 assert", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "diff3-total-"));
    const store = new SyncStore({ vault: new Vault(dir) as never, selfPluginId: PLUGIN_ID });
    const problems: string[] = [];
    try {
      for (const p of ["notes/a.md", ".obsidian/app.json"]) {
        for (const b of ["none", "A", "B"] as S[]) {
          for (const l of STATES) {
            for (const r of STATES) {
              const nulls: string[] = [];
              const guardedStore = new Proxy(store, {
                get(target, key) {
                  const v = Reflect.get(target, key);
                  if (typeof v !== "function") return v;
                  return (...a: unknown[]) => {
                    if (a[0] === null || a[0] === undefined) nulls.push(`store.${String(key)}`);
                    return (v as (...x: unknown[]) => unknown).apply(target, a);
                  };
                },
              });
              const deps: Diff3Deps = {
                syncStore: guardedStore as never,
                verifiedShas: new Set(),
                getBlobFromRepo: async (sha) => {
                  if (sha === null || sha === undefined) nulls.push("getBlobFromRepo");
                  return enc("X\n");
                },
                getContentsMetadataAtRef: async () => ({ sha: "live", size: 2 }),
                maxAutoMergeFileSize: () => 10_000_000,
                mergeBlobs: mergeBlobsWithMainThreadDiff3,
                computeSha: calculateGitBlobSHA,
                configDir: ".obsidian",
                selfPluginId: PLUGIN_ID,
              };
              const baseF = mk(p, b);
              const remF = mk(p, r);
              const tracked =
                baseF === null && remF === null
                  ? null
                  : { base: baseF ?? emptyFileInfo(), remote: remF ?? emptyFileInfo() };
              const label = `${p} base=${b} local=${l} remote=${r}`;
              try {
                await _diff3(deps, tracked, mk(p, l), HEAD);
              } catch (e) {
                if (e instanceof CompareWrongFilesError) problems.push(`${label}: ${e.message}`);
                else throw e;
              }
              if (nulls.length > 0) problems.push(`${label}: null sha → ${[...new Set(nulls)].join(", ")}`);
            }
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(problems).toEqual([]);
  });
});

// DIFF3-MYERS step C (owner, 2026-10-30): a merge stopped by its time
// limit is a manual conflict — while a user's Cancel still ends the drain.
describe("_diff3 — a merge past its time limit is a manual conflict", () => {
  it("🔑 MergeTimeoutError from the merge → manual-conflict", async () => {
    const deps: Diff3Deps = {
      syncStore: null as never,
      verifiedShas: new Set(),
      getBlobFromRepo: async () => null,
      getContentsMetadataAtRef: async () => null,
      maxAutoMergeFileSize: () => 10_000_000,
      mergeBlobs: async () => {
        throw new MergeTimeoutError();
      },
      computeSha: calculateGitBlobSHA,
      configDir: ".obsidian",
      selfPluginId: PLUGIN_ID,
    };
    const base = side("n.md", "a\nb\nc\n");
    const local = side("n.md", "A\nb\nc\n");
    const remote = side("n.md", "a\nb\nC\n");
    expect(await _diff3(deps, { base, remote }, local, HEAD)).toEqual({ kind: "manual-conflict" });
  });
});

// GITKEEP I5c (docs/tasks/GITKEEP.md): the content of a `.gitkeep` means
// nothing, so a content change on one side never beats a deletion on the
// other — the deletion wins, silently, in any folder. Only when the base
// exists: a re-creation after a deleted base is a real folder
// re-creation and takes the ordinary rules.
describe("_diff3 — GITKEEP: a deletion beats a content change (I5c)", () => {
  const deps = (): Diff3Deps => ({
    syncStore: null as never,
    verifiedShas: new Set(),
    getBlobFromRepo: async () => null,
    getContentsMetadataAtRef: async () => null,
    maxAutoMergeFileSize: () => 10_000_000,
    mergeBlobs: mergeBlobsWithMainThreadDiff3,
    computeSha: calculateGitBlobSHA,
    configDir: ".obsidian",
    selfPluginId: PLUGIN_ID,
  });
  const auto: string[] = [];
  const withAuto = (): Diff3Deps => ({
    ...deps(),
    onAutoResolve: (_p, how) => auto.push(how),
  });
  beforeEach(() => {
    auto.length = 0;
  });

  for (const p of ["notes/.gitkeep", ".mydir/.gitkeep", ".obsidian/snippets/.gitkeep", ".gitkeep"]) {
    it(`🔑 ${p}: remote deleted, local differs from base → the deletion wins`, async () => {
      // The heal window: record = the server's non-empty sha, disk empty.
      const base = side(p, "junk");
      const remote = deletedSide(p);
      const local = side(p, "");
      const r = await _diff3(withAuto(), { base, remote }, local, HEAD);
      expect(r.kind).toBe("file");
      expect((r as { file: FileInfo }).file.mode).toBe(DELETED);
      expect(auto).toEqual([]); // silent — no "conflict resolved" line
    });

    it(`🔑 ${p}: local deleted, remote changed its content → the deletion wins`, async () => {
      const base = side(p, "");
      const remote = side(p, "junk");
      const local = deletedSide(p);
      const r = await _diff3(withAuto(), { base, remote }, local, HEAD);
      expect(r).not.toEqual({ kind: "manual-conflict" });
      expect((r as { file: FileInfo }).file.mode).toBe(DELETED);
      expect(auto).toEqual([]);
    });
  }

  it("no base: a remote deletion of a .gitkeep this device has but never recorded — ordinary rules", async () => {
    const local = side("notes/.gitkeep", "");
    const r = await _diff3(deps(), { base: emptyFileInfo(), remote: deletedSide("notes/.gitkeep") }, local, HEAD);
    expect(r).toEqual({ kind: "file", file: local }); // 4.1.c
  });

  it("a file merely NAMED like it (`x.gitkeep`) keeps the ordinary rules", async () => {
    const base = side("notes/x.gitkeep", "a");
    const local = side("notes/x.gitkeep", "b");
    const r = await _diff3(deps(), { base, remote: deletedSide("notes/x.gitkeep") }, local, HEAD);
    expect(r).toEqual({ kind: "file", file: local }); // 4.6.a edit beats delete
  });
});
