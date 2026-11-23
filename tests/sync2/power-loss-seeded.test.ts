// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// POWER LOSS, seeded (chapter 6). Obsidian Mobile has no fsync: after a
// power loss the disk can hold a later write while missing an earlier one.
// Throwing at a write point cannot produce these states, so each test lays
// the disk out as the power loss left it and runs the REAL start-up
// recovery (AtomicWriteRecovery.sweep) and the REAL replay.

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { Vault } from "../../mock-obsidian";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import { AtomicWriteRecovery, stagingPathFor } from "../../src/sync2/atomic-write";
import { appendProgress, replayProgress } from "../../src/sync2/vault-step-progress";
import { calculateGitBlobSHA } from "../../src/utils";

const PLUGIN_DIR = ".obsidian/plugins/git-easy-sync";
const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const sha = (s: string) => calculateGitBlobSHA(enc(s));

function fixture() {
  const root = path.join(os.tmpdir(), `power-loss-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(path.join(root, PLUGIN_DIR, ".runtime"), { recursive: true });
  const vault = new Vault(root);
  const baselines = new FileBaselinesStore({ vault: vault as never, selfPluginId: "git-easy-sync" });
  return { root, vault, baselines, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// H4 (owner, 2026-11-23). A pulled note was written by the rename strategy
// (old → .ges-bak, new in place); the power loss kept the progress line but
// lost the removal of .ges-bak. The sweep puts the OLD note back (its
// baseline is still old). A blind replay then recorded the NEW sha as the
// baseline: disk old, baseline new — and the next Commit sent the old note
// over GitHub's newer one.
describe("🔑 H4: the sweep restores the old note, the progress line claims the new one", () => {
  it("the baseline stays with what the disk holds; the drain asks GitHub again", async () => {
    const f = fixture();
    try {
      const oldSha = await sha("old\n");
      await f.baselines.setMany([{ path: "n.md", baselineSha: oldSha, mtime: 1, size: 4 }]);
      fs.writeFileSync(path.join(f.root, "n.md"), "new from github\n");
      fs.writeFileSync(path.join(f.root, stagingPathFor("n.md", "bak")), "old\n");
      await appendProgress(f.vault.adapter as never, PLUGIN_DIR, [
        { path: "n.md", sha: await sha("new from github\n"), size: 16 },
      ]);

      await new AtomicWriteRecovery(f.vault as never, f.baselines).sweep(); // onload
      await replayProgress(f.vault.adapter as never, PLUGIN_DIR, f.baselines); // first commit pass

      expect(fs.readFileSync(path.join(f.root, "n.md"), "utf8")).toBe("old\n");
      expect((await f.baselines.get("n.md"))?.baselineSha).toBe(oldSha); // consistent: no local edit
    } finally {
      f.cleanup();
    }
  });
});
