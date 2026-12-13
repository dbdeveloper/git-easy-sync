import { describe, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Vault } from "../../mock-obsidian";
import HotMetadataStore from "../../src/sync2/hot-metadata";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import ChangeDetector from "../../src/sync2/change-detector";
import GI from "../../src/gi";
import { createLinkCheck, desktopLister } from "../../src/sync2/link-check";
import { emit } from "./perf-helpers";

// P10 — what the link question costs a Commit (item 11: never go through a
// link). Local, no network, desktop only (a phone has no links to ask).
//
// The Commit asks "is this a link, or behind one?" only of the files it
// acts on, so an unchanged vault costs no listing. The other shape — ask
// every file — costs one readdir per folder per Commit. This measures both
// on an UNCHANGED vault of N notes, 10 per folder, three levels deep:
//   P10-findChanges-<N>     today's Commit scan (pass timings from the scan)
//   P10-ask-every-<N>       the extra cost of asking every indexed file
// ⚠️ The mock's getFiles() reads the disk on every call; Obsidian's index
// is in memory. So enumerateMs here is NOT Obsidian's — pass1Ms / pass2Ms
// and the link-question time are the comparable numbers.
//
// Run with `pnpm test:perf tests/perf/p10-link-check-cost.test.ts`.

const SELF = "git-easy-sync";
const SIZES = [20_000, 200_000];

describe("P10 — the link question's cost on an unchanged vault", () => {
  for (const n of SIZES) {
    it(`N=${n}`, async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "p10-links-")));
      try {
        fs.mkdirSync(path.join(root, ".obsidian"), { recursive: true });
        const per = 10;
        const folders = Math.ceil(n / per);
        const rows: Array<{ path: string; baselineSha: string; mtime: number; size: number }> = [];
        for (let i = 0; i < folders; i++) {
          const f = `a${i % 10}/b${Math.floor(i / 10) % 10}/c${i}`;
          fs.mkdirSync(path.join(root, f), { recursive: true });
          for (let j = 0; j < per; j++) {
            const rel = `${f}/n${j}.md`;
            fs.writeFileSync(path.join(root, rel), "x");
            const st = fs.statSync(path.join(root, rel));
            rows.push({ path: rel, baselineSha: "0".repeat(40), mtime: st.mtimeMs, size: st.size });
          }
        }
        const vault = new Vault(root);
        const hot = new HotMetadataStore({ vault: vault as never, selfPluginId: SELF });
        await hot.load();
        const store = new FileBaselinesStore({ vault: vault as never, selfPluginId: SELF });
        await store.setMany(rows);
        const detector = new ChangeDetector({
          vault: vault as never,
          hotMeta: hot,
          baselines: store,
          gi: new GI(root),
          configDir: ".obsidian",
          selfPluginId: SELF,
          vaultRoot: root,
          syncConfigDir: () => false,
        } as ConstructorParameters<typeof ChangeDetector>[0]);

        // Warm the caches (disk, baseline buckets), then measure.
        await detector.findChanges();
        const t0 = performance.now();
        const out = await detector.findChanges();
        const total = performance.now() - t0;
        const t = detector.lastScanTiming!;
        emit({
          name: `P10-findChanges-${n}`,
          totalMs: Math.round(total),
          enumerateMs: Math.round(t.enumerateMs),
          pass1Ms: Math.round(t.pass1Ms),
          pass2Ms: Math.round(t.pass2Ms),
          changes: out.length,
        } as never);

        const paths = vault.getFiles().map((f) => f.path);
        const t1 = performance.now();
        const links = createLinkCheck(desktopLister(vault as never)!);
        for (const p of paths) await links.behind(p);
        emit({
          name: `P10-ask-every-${n}`,
          ms: Math.round(performance.now() - t1),
          files: paths.length,
          folders,
        } as never);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
