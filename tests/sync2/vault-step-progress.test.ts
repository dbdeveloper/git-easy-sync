// The progress log (SYNC2-NEW-DRAIN §II.19, owner 2026-10-10): one line per
// path whose outcome a drain has already fixed — "the common base is now
// this remote version, and it is on disk". Replayed into the baselines
// before the next commit pass, so an interrupted run (cancel, network
// drop, battery) does not leave those files looking like local additions.

import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import * as os from "os";
import * as path from "path";
import { Vault as MockVault } from "../../mock-obsidian";
import {
  appendProgress,
  replayProgress,
  progressFilePath,
} from "../../src/sync2/vault-step-progress";
import type { DataAdapter } from "obsidian";
import { calculateGitBlobSHA } from "../../src/utils";

// A file on disk and the {sha, size} a progress line for it carries. Since
// 2026-11-23 (chapter 6, H4) a line is settled only when the disk holds it.
async function put(adapter: DataAdapter, p: string, text: string): Promise<{ sha: string; size: number }> {
  await adapter.write(p, text);
  const bytes = new TextEncoder().encode(text);
  return { sha: await calculateGitBlobSHA(bytes.buffer as ArrayBuffer), size: bytes.byteLength };
}

const PLUGIN_DIR = ".obsidian/plugins/git-easy-sync";

type B = { baselineSha: string; mtime: number; size: number };

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "progress-"));
  const vault = new MockVault(root) as unknown as { adapter: DataAdapter };
  const map = new Map<string, B>();
  const baselines = {
    getMany: async (paths: string[]) => {
      const out = new Map<string, B>();
      for (const p of paths) {
        const b = map.get(p);
        if (b !== undefined) out.set(p, b);
      }
      return out;
    },
    setMany: async (entries: Array<{ path: string } & B>) => {
      for (const { path: p, ...b } of entries) map.set(p, b);
    },
    removeMany: async (paths: string[]) => {
      for (const p of paths) map.delete(p);
    },
  };
  return {
    adapter: vault.adapter,
    map,
    baselines,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("the Vault-step progress log", () => {
  it("is a DATA file in .runtime (not a marker): ordinary name, .jsonl", () => {
    expect(progressFilePath(PLUGIN_DIR)).toBe(
      `${PLUGIN_DIR}/.runtime/vault-step-progress.jsonl`,
    );
  });

  it("replay: each line becomes a baseline with mtime 0; a deletion removes the baseline; the file is gone afterwards", async () => {
    const f = fixture();
    try {
      f.map.set("gone.md", { baselineSha: "old", mtime: 9, size: 3 });
      const a = await put(f.adapter, "a.md", "aaaa\n");
      const b = await put(f.adapter, "b.md", "bbbbbb\n");
      await appendProgress(f.adapter, PLUGIN_DIR, [
        { path: "a.md", ...a },
        { path: "gone.md", deleted: true },
      ]);
      await appendProgress(f.adapter, PLUGIN_DIR, [{ path: "b.md", ...b }]);

      const n = await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
      expect(n).toBe(3);
      expect(f.map.get("a.md")).toEqual({ baselineSha: a.sha, mtime: 0, size: 5 });
      expect(f.map.get("b.md")).toEqual({ baselineSha: b.sha, mtime: 0, size: 7 });
      expect(f.map.has("gone.md")).toBe(false);
      expect(await f.adapter.exists(progressFilePath(PLUGIN_DIR))).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  it("replay: the LAST line of a path wins (a path settled twice in one run)", async () => {
    const f = fixture();
    try {
      const later = await put(f.adapter, "a.md", "pulled later\n");
      await appendProgress(f.adapter, PLUGIN_DIR, [
        { path: "a.md", sha: "pushed", size: 1 },
        { path: "a.md", ...later },
      ]);
      await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
      expect(f.map.get("a.md")?.baselineSha).toBe(later.sha);
    } finally {
      f.cleanup();
    }
  });

  it("replay keeps a PROVEN stat of the same sha (keepProvenStats), never lends one to another sha", async () => {
    const f = fixture();
    try {
      const s1 = await put(f.adapter, "same.md", "same\n");
      const s2 = await put(f.adapter, "other.md", "other!\n");
      f.map.set("same.md", { baselineSha: s1.sha, mtime: 77, size: 4 });
      f.map.set("other.md", { baselineSha: "older", mtime: 55, size: 6 });
      await appendProgress(f.adapter, PLUGIN_DIR, [
        // size 0: the writer's honest fallback when it did not know it
        { path: "same.md", sha: s1.sha, size: 0 },
        { path: "other.md", ...s2 },
      ]);
      await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
      expect(f.map.get("same.md")).toEqual({ baselineSha: s1.sha, mtime: 77, size: 4 });
      expect(f.map.get("other.md")).toEqual({ baselineSha: s2.sha, mtime: 0, size: 7 });
    } finally {
      f.cleanup();
    }
  });

  it("a torn last line (no newline — a crash mid-append) is ignored, the complete lines still apply", async () => {
    const f = fixture();
    try {
      const a = await put(f.adapter, "a.md", "aaaa\n");
      await appendProgress(f.adapter, PLUGIN_DIR, [{ path: "a.md", ...a }]);
      await f.adapter.append(progressFilePath(PLUGIN_DIR), '{"path":"b.md","sha":"s');
      const n = await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
      expect(n).toBe(1);
      expect(f.map.has("a.md")).toBe(true);
      expect(f.map.has("b.md")).toBe(false);
    } finally {
      f.cleanup();
    }
  });

  it("a double replay (crash between applying and deleting) changes nothing the second time", async () => {
    const f = fixture();
    try {
      const a = await put(f.adapter, "a.md", "aaaa\n");
      await appendProgress(f.adapter, PLUGIN_DIR, [{ path: "a.md", ...a }]);
      const raw = await f.adapter.read(progressFilePath(PLUGIN_DIR));
      await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
      const after1 = new Map(f.map);
      // the file "survived" the crash
      await f.adapter.write(progressFilePath(PLUGIN_DIR), raw);
      await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
      expect(f.map).toEqual(after1);
    } finally {
      f.cleanup();
    }
  });

  // Owner, 2026-11-23 (chapter 6, H4). Without fsync (Obsidian Mobile) a
  // line can reach the disk while the write it describes does not. Replay
  // settles a line only when the disk holds it: a file with the line's
  // content, or — for a deletion — no file. A dropped line is the module's
  // own safe direction ("a crash between the write and the line loses one
  // line"): the drain asks again.
  describe("🔑 a line is settled only when the disk holds it", () => {
    it("the file holds other content (the write was lost) → the baseline stays, the line goes", async () => {
      const f = fixture();
      try {
        f.map.set("n.md", { baselineSha: "old-sha", mtime: 9, size: 4 });
        const nw = await put(f.adapter, "n.md", "new from github\n");
        await f.adapter.write("n.md", "old\n"); // what the disk really holds
        await appendProgress(f.adapter, PLUGIN_DIR, [{ path: "n.md", ...nw }]);
        await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
        expect(f.map.get("n.md")).toEqual({ baselineSha: "old-sha", mtime: 9, size: 4 });
        expect(await f.adapter.exists(progressFilePath(PLUGIN_DIR))).toBe(false);
      } finally {
        f.cleanup();
      }
    });
    it("the same size, other bytes → not settled (the size is not the proof)", async () => {
      const f = fixture();
      try {
        const nw = await put(f.adapter, "n.md", "abc\n");
        await f.adapter.write("n.md", "xyz\n");
        await appendProgress(f.adapter, PLUGIN_DIR, [{ path: "n.md", ...nw }]);
        await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
        expect(f.map.has("n.md")).toBe(false);
      } finally {
        f.cleanup();
      }
    });
    it("the file is absent → not settled", async () => {
      const f = fixture();
      try {
        await appendProgress(f.adapter, PLUGIN_DIR, [{ path: "n.md", sha: "s", size: 3 }]);
        await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
        expect(f.map.has("n.md")).toBe(false);
      } finally {
        f.cleanup();
      }
    });
    it("a deletion whose file is still there (the removal was lost) → the baseline stays", async () => {
      const f = fixture();
      try {
        f.map.set("gone.md", { baselineSha: "old", mtime: 9, size: 3 });
        await put(f.adapter, "gone.md", "still here\n");
        await appendProgress(f.adapter, PLUGIN_DIR, [{ path: "gone.md", deleted: true }]);
        await replayProgress(f.adapter, PLUGIN_DIR, f.baselines);
        expect(f.map.get("gone.md")).toEqual({ baselineSha: "old", mtime: 9, size: 3 });
      } finally {
        f.cleanup();
      }
    });
  });

  it("an unreadable file proves nothing: neither its write nor its deletion is settled", async () => {
    const f = fixture();
    try {
      f.map.set("gone.md", { baselineSha: "old", mtime: 9, size: 3 });
      await appendProgress(f.adapter, PLUGIN_DIR, [
        { path: "a.md", sha: "sa", size: 5 },
        { path: "gone.md", deleted: true },
      ]);
      await replayProgress(f.adapter, PLUGIN_DIR, f.baselines, async () => {
        throw new Error("EIO");
      });
      expect(f.map.has("a.md")).toBe(false);
      expect(f.map.get("gone.md")).toEqual({ baselineSha: "old", mtime: 9, size: 3 });
    } finally {
      f.cleanup();
    }
  });

  it("no file → nothing to do, nothing written", async () => {
    const f = fixture();
    try {
      expect(await replayProgress(f.adapter, PLUGIN_DIR, f.baselines)).toBe(0);
      expect(f.map.size).toBe(0);
    } finally {
      f.cleanup();
    }
  });
});
