// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import { baseFacts, copyMatchesBase } from "../../src/sync2/conflict-live";
import { buildSiblingFilePath } from "../../src/sync2/conflict-siblings";
import { FileInfo, emptyFileInfo } from "../../src/sync2/diff3";
import { calculateGitBlobSHA } from "../../src/utils";
import ConflictStoreV2, { emptyConflictsState } from "../../src/sync2/conflict-store-v2";
import { processConflicts } from "../../src/sync2/process-conflicts";

// "Is this conflict still in force?" — the owner's rule (2026-10-11), READ
// ONLY: a tracked copy exists on disk AND differs from the base. A copy
// that is gone, or byte-equal to the base, no longer holds the conflict.
// Base deleted while a copy exists: still in force. The drain's reconcile
// and the synthetic detector ask copyMatchesBase per copy; the conflict
// model applies the same rule in its own code (conflict-model.test.ts).
// (The aggregate isConflictInForce had no production caller and was
// removed 2026-11-17; its "any of several copies" case lives in
// conflict-model.test.ts now.)

const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const sha = (s: string) => calculateGitBlobSHA(enc(s));

describe("copyMatchesBase — one tracked copy against its base", () => {
  let dir: string;
  let vault: Vault;
  const reads: string[] = [];
  const deps = () => {
    const adapter = vault.adapter;
    return {
      adapter: {
        stat: (p: string) => adapter.stat(p),
        readBinary: async (p: string) => {
          reads.push(p);
          return adapter.readBinary(p);
        },
      },
      computeSha: calculateGitBlobSHA,
    };
  };
  const put = (p: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), content);
  };
  const copy = async (content: string | null, timeLabel = 2000, label = "phone"): Promise<FileInfo> => {
    const p = buildSiblingFilePath("note.md", timeLabel, label);
    if (content !== null) put(p, content);
    return {
      ...emptyFileInfo(),
      path: "note.md",
      timeLabel,
      deviceLabel: label,
      sha: await sha("born as this\n"),
      size: "born as this\n".length,
      originSha: await sha("born as this\n"),
    };
  };
  const verdict = async (c: FileInfo) =>
    copyMatchesBase(deps(), "note.md", c, await baseFacts(deps(), "note.md"));

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "conflict-live-"));
    vault = new Vault(dir);
    reads.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a copy that differs from the base → false (in force)", async () => {
    put("note.md", "ours\n");
    expect(await verdict(await copy("theirs\n"))).toBe(false);
  });

  it("🔑 the copy made byte-equal to the base → true (no longer in force)", async () => {
    put("note.md", "ours\n");
    expect(await verdict(await copy("ours\n"))).toBe(true);
  });

  it("the copy gone from disk → 'gone'", async () => {
    put("note.md", "ours\n");
    expect(await verdict(await copy(null))).toBe("gone");
  });

  it("base deleted, copy present → false (the conflict goes on)", async () => {
    expect(await verdict(await copy("theirs\n"))).toBe(false);
  });

  it("both files gone → 'gone'", async () => {
    expect(await verdict(await copy(null))).toBe("gone");
  });

  it("a copy of another size than the base is decided WITHOUT reading anything", async () => {
    put("note.md", "o\n");
    expect(await verdict(await copy("a much longer copy\n"))).toBe(false);
    expect(reads).toEqual([]);
  });

  it("a copy unchanged since measured (size+mtime match the record) is not read", async () => {
    put("note.md", "same size!\n");
    const c = await copy("SAME SIZE!\n");
    const st = fs.statSync(path.join(dir, buildSiblingFilePath("note.md", 2000, "phone")));
    c.sha = await sha("SAME SIZE!\n");
    c.size = st.size;
    c.mtime = st.mtimeMs;
    expect(await verdict(c)).toBe(false);
    expect(reads).not.toContain(buildSiblingFilePath("note.md", 2000, "phone"));
  });

  it("never writes the record (read-only): a stale cache stays as it was", async () => {
    put("note.md", "ours\n");
    const c = await copy("ours\n");
    const before = { ...c };
    await verdict(c);
    expect(c).toEqual(before);
  });

  // The drain must agree with every reader: the same fixture through the
  // drain's reconcile keeps the entry exactly when the copy still differs.
  it("🔑 agrees with the drain's reconcile on the same files", async () => {
    const store = new ConflictStoreV2({ vault: vault as never, selfPluginId: "git-easy-sync" });
    for (const [label, files] of [
      ["equal", { base: "ours\n", copy: "ours\n" }],
      ["differs", { base: "ours\n", copy: "theirs\n" }],
      ["gone", { base: "ours\n", copy: null }],
    ] as const) {
      put("note.md", files.base);
      const c = await copy(files.copy, label === "equal" ? 11000 : label === "differs" ? 12000 : 13000);
      const state = emptyConflictsState();
      state.entries.set("note.md", {
        conflictBase: { ...emptyFileInfo(), path: "note.md", sha: "cb" },
        siblings: [c],
      });
      const inForce = (await verdict(c)) === false;
      const after = await processConflicts(
        { vault: vault as never, store, computeSha: calculateGitBlobSHA },
        state,
      );
      expect(after.entries.has("note.md")).toBe(inForce);
      if (files.copy !== null) fs.rmSync(path.join(dir, buildSiblingFilePath("note.md", c.timeLabel!, "phone")), { force: true });
    }
  });
});
