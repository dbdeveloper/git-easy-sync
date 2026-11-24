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
import { TFile, Vault } from "../../mock-obsidian";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import { AtomicWriteRecovery, atomicWriteFile, modifyMarkerPathFor, stagingPathFor } from "../../src/sync2/atomic-write";
import { appendProgress, replayProgress } from "../../src/sync2/vault-step-progress";
import { calculateGitBlobSHA } from "../../src/utils";
import { runSelfUpdateBootloader } from "../../src/sync2/plugin-update-bootloader";

const PLUGIN_DIR = ".obsidian/plugins/git-easy-sync";
const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const sha = (s: string) => calculateGitBlobSHA(enc(s));

function fixture() {
  const root = path.join(os.tmpdir(), `power-loss-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(path.join(root, PLUGIN_DIR, ".runtime"), { recursive: true });
  const vault = new Vault(root);
  const baselines = new FileBaselinesStore({ vault: vault as never, selfPluginId: "git-easy-sync" });
  const abs = (p: string) => path.join(root, p);
  return { root, vault, baselines, abs, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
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

// H5 (owner, 2026-11-23). The in-place write stages the new bytes in
// .ges-tmp, then raises a marker, then modifies the note. The marker used
// to be empty: its presence alone sent the sweep to install the staged file
// — and after a power loss the marker can be durable while the staged
// bytes are not, so a torn file went over a good note (and the next Commit
// sent it). The marker now carries the sha the staged bytes must hash to,
// as the self-update marker always did; the sweep installs only on a match.
describe("🔑 H5: the in-place write's marker proves the staged bytes complete", () => {
  it("a torn staged file is never installed: the note stays, the leftovers go", async () => {
    const f = fixture();
    try {
      fs.writeFileSync(path.join(f.root, "m.md"), "good old content\n");
      fs.writeFileSync(path.join(f.root, stagingPathFor("m.md", "tmp")), "new cont"); // torn
      fs.writeFileSync(path.join(f.root, modifyMarkerPathFor("m.md")), await sha("new content, complete\n"));
      const r = await new AtomicWriteRecovery(f.vault as never, f.baselines).sweep();
      expect(fs.readFileSync(path.join(f.root, "m.md"), "utf8")).toBe("good old content\n");
      expect(fs.existsSync(path.join(f.root, stagingPathFor("m.md", "tmp")))).toBe(false);
      expect(fs.existsSync(path.join(f.root, modifyMarkerPathFor("m.md")))).toBe(false);
      expect(r.appliedPaths).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  it("an empty marker proves nothing: not installed", async () => {
    const f = fixture();
    try {
      fs.writeFileSync(path.join(f.root, "m.md"), "good old content\n");
      fs.writeFileSync(path.join(f.root, stagingPathFor("m.md", "tmp")), "whatever\n");
      fs.writeFileSync(path.join(f.root, modifyMarkerPathFor("m.md")), "");
      await new AtomicWriteRecovery(f.vault as never, f.baselines).sweep();
      expect(fs.readFileSync(path.join(f.root, "m.md"), "utf8")).toBe("good old content\n");
    } finally {
      f.cleanup();
    }
  });

  it("the write itself puts the staged bytes' sha into the marker", async () => {
    const f = fixture();
    try {
      fs.writeFileSync(path.join(f.root, "m.md"), "old\n");
      const v = f.vault as unknown as {
        getAbstractFileByPath: (p: string) => unknown;
        modifyBinary: (file: unknown, b: ArrayBuffer) => Promise<void>;
        adapter: { write: (p: string, d: string) => Promise<void> };
      };
      v.getAbstractFileByPath = (p) => (fs.existsSync(path.join(f.root, p)) ? new TFile(p) : null);
      const markers: string[] = [];
      v.modifyBinary = async () => {
        markers.push(fs.readFileSync(path.join(f.root, modifyMarkerPathFor("m.md")), "utf8"));
        throw new Error("power loss mid-modify");
      };
      await expect(atomicWriteFile(f.vault as never, "m.md", enc("new\n"))).rejects.toThrow("power loss");
      expect(markers).toEqual([await sha("new\n")]);
    } finally {
      f.cleanup();
    }
  });
});

// H8 (owner, 2026-11-24: accepted, pinned). A self-update apply that fails
// once (the bootloader returns "failed" at main.js, manifest.json or
// styles.css) is FINISHED by the same start's sweep: all three files new,
// nothing left over, the staged bytes sha-checked. Not a mix of versions —
// so the sweep must keep installing our own staged pairs; skipping them
// would leave an old manifest.json beside a new main.js. (A rename that
// fails for good, in the sweep too, leaves main.js missing — the H14 class,
// a stated limit.)
describe("🔑 H8: a failed self-update apply is finished by the sweep", () => {
  const NAMES: Array<[string, string, string]> = [
    ["main.js", "main.ges-tmp.js", ".main.js.ges-tmp."],
    ["manifest.json", "manifest.ges-tmp.json", ".manifest.json.ges-tmp."],
    ["styles.css", "styles.ges-tmp.css", ".styles.css.ges-tmp."],
  ];
  for (const k of [0, 1, 2]) {
    it(`fails at ${NAMES[k][0]} → after the sweep all three are new, nothing left`, async () => {
      const f = fixture();
      try {
        for (const [final, tmp, marker] of NAMES) {
          fs.writeFileSync(f.abs(`${PLUGIN_DIR}/${final}`), `OLD ${final}`);
          fs.writeFileSync(f.abs(`${PLUGIN_DIR}/${tmp}`), `NEW ${final}`);
          fs.writeFileSync(f.abs(`${PLUGIN_DIR}/${marker}`), await sha(`NEW ${final}`));
        }
        const real = f.vault.adapter;
        const failing = new Proxy(real, {
          get(t, prop, recv) {
            if (prop === "rename") {
              return async (a: string, b: string) => {
                if (a.endsWith(NAMES[k][1])) throw new Error("rename refused");
                return (t as unknown as { rename: (x: string, y: string) => Promise<void> }).rename(a, b);
              };
            }
            const v = Reflect.get(t, prop, recv);
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        const res = await runSelfUpdateBootloader({
          adapter: failing as never,
          pluginDir: PLUGIN_DIR,
          computeSha: calculateGitBlobSHA,
          reloadPlugin: () => {},
          scheduleReload: () => {},
          log: () => {},
        });
        expect(res).toMatchObject({ action: "failed", failedFile: NAMES[k][0] });

        await new AtomicWriteRecovery(f.vault as never, f.baselines).sweep(); // later on the same start

        for (const [final] of NAMES) {
          expect(fs.readFileSync(f.abs(`${PLUGIN_DIR}/${final}`), "utf8")).toBe(`NEW ${final}`);
        }
        expect(fs.readdirSync(f.abs(PLUGIN_DIR)).filter((x) => x.includes("ges-"))).toEqual([]);
      } finally {
        f.cleanup();
      }
    });
  }
});

// H10 (owner, 2026-11-24). The canonical write-back now goes through
// atomicWriteFile. For a small note that already exists that is the
// in-place path: staged copy, marker with sha, then the note itself. A
// process killed INSIDE that last write can leave the note torn — the next
// start's sweep installs the staged, checked bytes.
describe("🔑 H10: a kill inside the in-place write is repaired at the next start", () => {
  it("the note torn mid-write → after the sweep it holds the complete new bytes", async () => {
    const f = fixture();
    try {
      fs.writeFileSync(f.abs("n.md"), "one\r\ntwo\r\n");
      const v = f.vault as unknown as {
        getAbstractFileByPath: (p: string) => unknown;
        modifyBinary: (file: { path: string }, b: ArrayBuffer) => Promise<void>;
      };
      v.getAbstractFileByPath = (p) => (fs.existsSync(f.abs(p)) ? new TFile(p) : null);
      let reached!: () => void;
      const atModify = new Promise<void>((r) => (reached = r));
      v.modifyBinary = async (file, b) => {
        fs.writeFileSync(f.abs(file.path), Buffer.from(b).subarray(0, 3)); // half of it
        reached();
        await new Promise(() => {}); // the process dies here
      };
      void atomicWriteFile(f.vault as never, "n.md", enc("one\ntwo\n"));
      await atModify;
      expect(fs.readFileSync(f.abs("n.md"), "utf8")).toBe("one"); // torn

      await new AtomicWriteRecovery(f.vault as never, f.baselines).sweep(); // next start
      expect(fs.readFileSync(f.abs("n.md"), "utf8")).toBe("one\ntwo\n");
    } finally {
      f.cleanup();
    }
  });
});
