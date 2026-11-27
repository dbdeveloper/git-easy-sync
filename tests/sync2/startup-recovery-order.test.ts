// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Start-up recovery order (chapter 6, Q4; owner 2026-11-23). Two stores are
// read before the atomic-write sweep: the self-update settle writes into the
// baseline buckets, and the conflict ledger is loaded. A store written by the
// rename strategy can be caught between "old renamed to .ges-bak" and "new
// renamed in" by a killed process: the file is MISSING, only its .ges-bak is
// there. A store that read it then saw it empty — and the settle wrote the
// bucket back with only its own rows, losing the rest. restoreMissingFromBackup
// runs first and puts such a file back; nothing else.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { setMockPlatform, Vault } from "../../mock-obsidian";
import FileBaselinesStore, { BASELINES_DIRNAME, bucketIdForPath } from "../../src/sync2/file-baselines";
import ConflictStoreV2, { CONFLICTS_FILE } from "../../src/sync2/conflict-store-v2";
import { AtomicWriteRecovery, restoreMissingFromBackup, stagingPathFor } from "../../src/sync2/atomic-write";
import { settleSelfUpdateBaselines } from "../../src/sync2/self-update-applied";
import { calculateGitBlobSHA } from "../../src/utils";
import { emptyFileInfo } from "../../src/sync2/diff3";

const PD = ".obsidian/plugins/git-easy-sync";
const RT = `${PD}/.runtime`;
const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const sha = (s: string) => calculateGitBlobSHA(enc(s));

function fixture() {
  const root = path.join(os.tmpdir(), `start-order-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(path.join(root, RT), { recursive: true });
  const vault = new Vault(root);
  const store = () => new FileBaselinesStore({ vault: vault as never, selfPluginId: "git-easy-sync" });
  const abs = (p: string) => path.join(root, p);
  return { root, vault, store, abs, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const scope = { dirs: [`${RT}/${BASELINES_DIRNAME}`], files: [`${RT}/${CONFLICTS_FILE}`] };

// Every cell runs on both platforms: Capacitor (iOS / Android) refuses a
// rename onto an existing file, POSIX replaces it (mock-obsidian.ts).
describe.each(["desktop", "mobile"] as const)("%s", (platform) => {
  beforeEach(() => setMockPlatform(platform));
  afterEach(() => setMockPlatform("desktop"));

  describe("🔑 Q4: a store file caught mid-rename is put back before any store reads it", () => {
    it("a baseline bucket: the settle no longer wipes its other rows", async () => {
      const f = fixture();
      try {
        const target = `${PD}/main.js`;
        const id = bucketIdForPath(target);
        const neighbours: string[] = [];
        for (let i = 0; neighbours.length < 3; i++) if (bucketIdForPath(`n${i}.md`) === id) neighbours.push(`n${i}.md`);
        await f.store().setMany([...neighbours, target].map((p) => ({ path: p, baselineSha: "a".repeat(40), mtime: 1, size: 1 })));
        const bucket = `${RT}/${BASELINES_DIRNAME}/${id}.json`;
        fs.renameSync(f.abs(bucket), f.abs(stagingPathFor(bucket, "bak"))); // killed mid-rename
        fs.writeFileSync(f.abs(target), "NEW BUILD");
        fs.writeFileSync(f.abs(`${RT}/.self-update-applied`), `${target} ${await sha("NEW BUILD")}\n`);

        // initSync2's order: restore → settle → sweep
        expect(await restoreMissingFromBackup(f.vault as never, scope)).toEqual([bucket]);
        const store = f.store();
        await settleSelfUpdateBaselines({ adapter: f.vault.adapter as never, pluginDir: PD, computeSha: calculateGitBlobSHA, baselines: store });
        await new AtomicWriteRecovery(f.vault as never, store).sweep();

        const fresh = f.store();
        expect((await fresh.getMany(neighbours)).size).toBe(3);
        expect((await fresh.get(target))?.baselineSha).toBe(await sha("NEW BUILD"));
      } finally {
        f.cleanup();
      }
    });

    it("the conflict ledger: loaded with its records, not empty", async () => {
      const f = fixture();
      try {
        const ledger = `${RT}/${CONFLICTS_FILE}`;
        const s0 = new ConflictStoreV2({ vault: f.vault as never, selfPluginId: "git-easy-sync" });
        const c = await s0.load();
        c.entries.set("note.md", {
          conflictBase: { ...emptyFileInfo(), path: "note.md", sha: "cb", size: 1, mtime: 1 },
          siblings: [{ ...emptyFileInfo(), path: "note.md", sha: "sib", timeLabel: 200_000 }],
        });
        await s0.save(c);
        fs.renameSync(f.abs(ledger), f.abs(stagingPathFor(ledger, "bak")));
        await restoreMissingFromBackup(f.vault as never, scope);
        const s1 = new ConflictStoreV2({ vault: f.vault as never, selfPluginId: "git-easy-sync" });
        expect((await s1.load()).entries.has("note.md")).toBe(true);
      } finally {
        f.cleanup();
      }
    });

    it("leaves everything else to the sweep: both present, a .ges-tmp, a file outside its scope", async () => {
      const f = fixture();
      try {
        const dir = `${RT}/${BASELINES_DIRNAME}`;
        fs.mkdirSync(f.abs(dir), { recursive: true });
        fs.writeFileSync(f.abs(`${dir}/00.json`), "NEW");
        fs.writeFileSync(f.abs(stagingPathFor(`${dir}/00.json`, "bak")), "OLD");
        fs.writeFileSync(f.abs(stagingPathFor(`${dir}/01.json`, "tmp")), "TMP");
        fs.mkdirSync(f.abs(`${RT}/push-queue/b1`), { recursive: true });
        fs.writeFileSync(f.abs(stagingPathFor(`${RT}/push-queue/b1/meta.json`, "bak")), "META");
        expect(await restoreMissingFromBackup(f.vault as never, scope)).toEqual([]);
        expect(fs.readFileSync(f.abs(`${dir}/00.json`), "utf8")).toBe("NEW");
        expect(fs.existsSync(f.abs(stagingPathFor(`${dir}/00.json`, "bak")))).toBe(true);
        expect(fs.existsSync(f.abs(stagingPathFor(`${dir}/01.json`, "tmp")))).toBe(true);
        expect(fs.existsSync(f.abs(`${dir}/01.json`))).toBe(false);
        expect(fs.existsSync(f.abs(`${RT}/push-queue/b1/meta.json`))).toBe(false);
      } finally {
        f.cleanup();
      }
    });

    it("nothing there (a fresh install) → nothing to do", async () => {
      const f = fixture();
      try {
        fs.rmSync(f.abs(RT), { recursive: true });
        expect(await restoreMissingFromBackup(f.vault as never, scope)).toEqual([]);
      } finally {
        f.cleanup();
      }
    });
  });

  // Why the settle must stay BEFORE the sweep. After a POWER LOSS (the
  // bootloader removes main.ges-bak.js before it writes .self-update-applied,
  // so after a plain kill the two never coexist) the new main.js, its old
  // .ges-bak and the record can all be on disk. The sweep compares main.js with
  // its baseline: settled first, the baseline is the new build → the backup is
  // dropped. Swapped, the baseline is still old → the sweep puts the OLD build
  // back.
  describe("🔑 the self-update settle runs before the sweep (power-loss case)", () => {
    const seed = async (f: ReturnType<typeof fixture>) => {
      const target = `${PD}/main.js`;
      await f.store().setMany([{ path: target, baselineSha: await sha("OLD BUILD"), mtime: 1, size: 9 }]);
      fs.writeFileSync(f.abs(target), "NEW BUILD");
      fs.writeFileSync(f.abs(stagingPathFor(target, "bak")), "OLD BUILD");
      fs.writeFileSync(f.abs(`${RT}/.self-update-applied`), `${target} ${await sha("NEW BUILD")}\n`);
      return target;
    };
    const settle = (f: ReturnType<typeof fixture>, store: FileBaselinesStore) =>
      settleSelfUpdateBaselines({ adapter: f.vault.adapter as never, pluginDir: PD, computeSha: calculateGitBlobSHA, baselines: store });

    it("settle, then sweep → the new build stays", async () => {
      const f = fixture();
      try {
        const target = await seed(f);
        const store = f.store();
        await settle(f, store);
        await new AtomicWriteRecovery(f.vault as never, store).sweep();
        expect(fs.readFileSync(f.abs(target), "utf8")).toBe("NEW BUILD");
      } finally {
        f.cleanup();
      }
    });

    it("swapped (sweep, then settle) → the OLD build is put back — why the order is load-bearing", async () => {
      const f = fixture();
      try {
        const target = await seed(f);
        const store = f.store();
        await new AtomicWriteRecovery(f.vault as never, store).sweep();
        await settle(f, store);
        expect(fs.readFileSync(f.abs(target), "utf8")).toBe("OLD BUILD");
      } finally {
        f.cleanup();
      }
    });
  });
});

// The order in initSync2, read from the source (onload needs Obsidian).
describe("🔑 initSync2 puts store files back before any store is built", () => {
  const main = fs.readFileSync(path.join(__dirname, "../../src/main.ts"), "utf8");
  it("restoreMissingFromBackup comes before the first store, the settle before the sweep", () => {
    const restore = main.indexOf("await restoreMissingFromBackup(");
    const hot = main.indexOf("const hotMeta = new HotMetadataStore(");
    const settle = main.indexOf("await settleSelfUpdateBaselines(");
    const ledger = main.indexOf("await conflictStoreV2.load();");
    const sweep = main.indexOf("await recovery.sweep();");
    expect(restore).toBeGreaterThan(0);
    expect(restore).toBeLessThan(hot);
    expect(hot).toBeLessThan(settle);
    expect(settle).toBeLessThan(ledger);
    expect(ledger).toBeLessThan(sweep);
  });
  // Owner, 2026-11-24 (chapter 6 H13): files the person sees are made whole
  // at start — the conflict-copy replacement too, after the sweep and
  // before anything shows or cleans conflicts. Its own "skipped while an
  // older instance's drain is still stopping" is gone (owner, 2026-11-27):
  // onload waits for the older copy before any recovery
  // (tests/integration-fixture-order.test.ts pins that wait).
  it("the conflict-copy recovery runs at start, after the sweep, before the conflict model — unconditionally", () => {
    const sweep = main.indexOf("await recovery.sweep();");
    const sib = main.indexOf("await siblingTx.recoverIfNeeded();");
    const analyzer = main.indexOf("await conflictAnalyzer.refresh();");
    const reconcile = main.indexOf("void this.reconcileConflictsV2();");
    expect(sweep).toBeGreaterThan(0);
    expect(sweep).toBeLessThan(sib);
    expect(main).not.toContain("drainsInFlight() === 0");
    expect(sib).toBeLessThan(analyzer);
    expect(analyzer).toBeLessThan(reconcile);
  });
});
