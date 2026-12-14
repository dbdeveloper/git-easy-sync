import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import GitignoreInvariants, {
  INVARIANTS_END,
  FINAL_END,
  type SectionAnomalyReport,
  selfPluginGitignore,
} from "../../src/sync2/gitignore-invariants";
import GitignoreSeedStore from "../../src/sync2/gitignore-seeds";
import FileBaselinesStore from "../../src/sync2/file-baselines";
import {
  AtomicWriteRecovery,
  stagingPathFor,
} from "../../src/sync2/atomic-write";
import { Vault } from "../../mock-obsidian";
import GI, { whitelistedGitignoreDirs } from "../../src/gi";
import {
  beginMarker,
  foreignSilencerComment,
  versionLine,
} from "../../src/sync2/gitignore-markers";
import { isUnhonouredGitignore, isSyncable } from "../../src/sync2/change-detector";
import { calculateGitBlobSHA } from "../../src/utils";

const CONFIG_DIR = ".obsidian";
const SELF = "git-easy-sync";

// What the seed store recorded for `p`, read from its file — the store
// itself has no getter (production asks `matches`).
function seedOf(f: { root: string }, p: string): string | undefined {
  const file = path.join(f.root, CONFIG_DIR, "plugins", SELF, ".runtime", "gitignore-seeds.json");
  if (!fs.existsSync(file)) return undefined;
  return (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>)[p];
}
// §5.11 — the version this fixture stamps into the BEGIN markers.
// PINNED, not `manifest.version`: these tests assert bytes, and reading
// the shipped version would rewrite every expectation on each release.
const TEST_VERSION = "2.1.0";
// A BEGIN line with no version line under it — what a file an OLDER build
// left behind carries. It still names the same section and is still
// recognised; used below wherever a fixture stands in for such a file.
const INVARIANTS_BEGIN = beginMarker("invariants");
const FINAL_BEGIN = beginMarker("final");
// What enforce() WRITES. Since 2026-10-24 that is TWO lines: the constant
// BEGIN and the version line under it (PLUGIN-UPDATE-COMPAT §5.11).
const I_BEGIN = `${beginMarker("invariants")}\n${versionLine("invariants", TEST_VERSION)}`;
const F_BEGIN = `${beginMarker("final")}\n${versionLine("final", TEST_VERSION)}`;

function fixture(syncConfigDir = true, pushDataJson = false) {
  const root = path.join(
    os.tmpdir(),
    `gi-inv-test-${crypto.randomBytes(4).toString("hex")}`,
  );
  fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, CONFIG_DIR, "plugins", SELF), {
    recursive: true,
  });
  const vault = new Vault(root);
  const anomalies: SectionAnomalyReport[] = [];
  const seeds = new GitignoreSeedStore({
    vault: vault as unknown as import("obsidian").Vault,
    selfPluginId: SELF,
  });
  const inv = new GitignoreInvariants({
    vault: vault as unknown as import("obsidian").Vault,
    configDir: CONFIG_DIR,
    selfPluginId: SELF,
    seeds,
    pushPluginsDataJson: () => pushDataJson,
    syncConfigDir: () => syncConfigDir,
    gi: { invalidate: () => {} },
    onAnomaly: (report) => anomalies.push(report),
    pluginVersion: TEST_VERSION,
  });
  return { root, vault, seeds, inv, anomalies };
}

const cdGitignore = (root: string) =>
  path.join(root, CONFIG_DIR, ".gitignore");
const selfGitignore = (root: string) =>
  path.join(root, CONFIG_DIR, "plugins", SELF, ".gitignore");

// `sect` mirrors what enforce() composes, so the expectations below
// read as "what lands on disk". Markers and body are separate values
// in the product (DOT-FILES §3.1.3) and so they are here.
const sect = (body: string) =>
  `${I_BEGIN}\n${body}\n${INVARIANTS_END}`;

describe("GitignoreInvariants.enforce", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  // Owner, 2026-10-24: <configDir>/.gitignore carries BOTH managed blocks —
  // the plugin-folder allowlist on top (`invariants`, overridable by rules the
  // user writes below it), the data-protection rules at the bottom (`final`).
  // No recommended defaults in the user's zone any more.
  it("🔑 creates configDir/.gitignore as two blocks: the allowlist on top, final at the bottom", async () => {
    expect(fs.existsSync(cdGitignore(f.root))).toBe(false);
    await f.inv.enforce();
    const content = fs.readFileSync(cdGitignore(f.root), "utf8");
    expect(content).toContain(I_BEGIN);
    expect(content).toContain(F_BEGIN);
    const top = content.slice(content.indexOf(I_BEGIN), content.indexOf(INVARIANTS_END));
    for (const rule of ["plugins/*/*", "!plugins/*/", "!plugins/*/main.js", "!plugins/*/manifest.json", "!plugins/*/styles.css"]) {
      expect(top.split("\n"), rule).toContain(rule);
    }
    expect(top).toContain("Write your own rules BELOW this block");
    expect(content.indexOf(INVARIANTS_END)).toBeLessThan(content.indexOf(F_BEGIN));
    expect(content).toContain("workspace.json");
    expect(content).not.toContain("Recommended defaults");
    // `*.log` lives in the root file.
    expect(content).not.toContain("*.log");
  });

  // Owner, 2026-10-24, option (b): an existing file seeded by an older
  // version has the allowlist as "Recommended defaults" in the user's zone.
  // Those RULES become a second copy of ours and go (§3.1.5); the comments
  // above them stay — the user removes them.
  it("🔑 an old seeded file: the duplicate allowlist rules leave the user's zone, comments stay", async () => {
    const cdPath = cdGitignore(f.root);
    fs.writeFileSync(
      cdPath,
      [
        "# Recommended defaults - feel free to edit.",
        "",
        "# Plugin folder allowlist - old comment.",
        "plugins/*/*",
        "!plugins/*/",
        "!plugins/*/main.js",
        "!plugins/*/manifest.json",
        "!plugins/*/styles.css",
        "*.user-rule",
        "",
        F_BEGIN,
        "workspace.json",
        FINAL_END,
        "",
      ].join("\n"),
    );
    await f.inv.enforce();
    const content = fs.readFileSync(cdPath, "utf8");
    const lines = content.split("\n");
    expect(lines.filter((l) => l === "plugins/*/*")).toHaveLength(1); // ours, in the block
    expect(lines.indexOf("plugins/*/*")).toBeLessThan(lines.indexOf(INVARIANTS_END));
    expect(content).toContain("# Recommended defaults - feel free to edit.");
    expect(content).toContain("# Plugin folder allowlist - old comment.");
    expect(content).toContain("*.user-rule");
    expect(content.indexOf("*.user-rule")).toBeGreaterThan(content.indexOf(INVARIANTS_END));
    expect(content.indexOf("*.user-rule")).toBeLessThan(content.indexOf(F_BEGIN));
    // One copy before, one after: the rule MOVED into the block — not
    // reported as a removal (same as `*.log` in the root file, §3.1).
    expect(f.anomalies.filter((a) => a.anomaly === "duplicate-removed")).toEqual([]);
  });

  it("creates root .gitignore with conflict-sibling + atomic-write artifact invariants + *.log default when absent", async () => {
    const rootGitignorePath = path.join(f.root, ".gitignore");
    expect(fs.existsSync(rootGitignorePath)).toBe(false);
    await f.inv.enforce();
    const content = fs.readFileSync(rootGitignorePath, "utf8");
    // Invariant block: conflict-sibling files + atomic-write
    // staging/backup artifacts must never propagate across devices.
    expect(content).toContain(I_BEGIN);
    expect(content).toContain("*.conflict-from-*");
    expect(content).toContain("*.ges-tmp");
    expect(content).toContain("*.ges-bak");
    // Recommended defaults: *.log (the plugin's own log lives at
    // <vault>/<plugin-id>.log; remove the rule to opt into log
    // sync).
    expect(content).toContain("*.log");
    // OS noise + editor junk seeded too.
    expect(content).toContain(".DS_Store");
    expect(content).toContain("*.swp");
  });

  it("creates self-plugin/.gitignore with canonical allowlist when absent", async () => {
    expect(fs.existsSync(selfGitignore(f.root))).toBe(false);
    await f.inv.enforce();
    const content = fs.readFileSync(selfGitignore(f.root), "utf8");
    expect(content).toContain("*\n");
    expect(content).toContain("!main.js");
    expect(content).toContain("!manifest.json");
    expect(content).toContain("!styles.css");
    expect(content).toContain("!.gitignore");
  });

  it("preserves user content above and below the invariant block on rewrite", async () => {
    const cdPath = cdGitignore(f.root);
    fs.writeFileSync(
      cdPath,
      `# my header\n\n${INVARIANTS_BEGIN}\ntampered\n${INVARIANTS_END}\n\n# my footer\n*.tmp\n`,
    );
    await f.inv.enforce();
    const content = fs.readFileSync(cdPath, "utf8");
    expect(content).toContain("# my header");
    expect(content).toContain("# my footer");
    expect(content).toContain("*.tmp");
    expect(content).toContain("workspace.json");
    expect(content).not.toContain("tampered");
  });

  it("an `invariants` section with a stale body is rewritten to the canonical allowlist (no longer removed)", async () => {
    const cdPath = cdGitignore(f.root);
    fs.writeFileSync(
      cdPath,
      `${INVARIANTS_BEGIN}\nstale-per-device-rule\n${INVARIANTS_END}\n\n*.user-rule\n`,
    );
    await f.inv.enforce();
    const content = fs.readFileSync(cdPath, "utf8");
    expect(content).toContain(I_BEGIN);
    expect(content).not.toContain("stale-per-device-rule");
    expect(content).toContain("!plugins/*/main.js");
    expect(content).toContain("*.user-rule"); // the user's own line stays
    expect(content).toContain(F_BEGIN);
  });

  it("puts the blocks AROUND a pre-existing user file: allowlist above, final below", async () => {
    const cdPath = cdGitignore(f.root);
    fs.writeFileSync(cdPath, "*.user-rule\n");
    await f.inv.enforce();
    const content = fs.readFileSync(cdPath, "utf8");
    expect(content).toContain(F_BEGIN);
    expect(content).toContain(I_BEGIN);
    expect(content.indexOf(I_BEGIN)).toBeLessThan(content.indexOf("*.user-rule"));
    expect(content).toContain("*.user-rule");
    expect(content.indexOf("*.user-rule")).toBeLessThan(
      content.indexOf(F_BEGIN),
    );
    // Recommended defaults should NOT appear — file existed beforehand.
    expect(content).not.toContain("Recommended defaults");
  });

  it("self-plugin gitignore is fully overwritten regardless of prior content", async () => {
    fs.writeFileSync(selfGitignore(f.root), "completely\nbogus\ncontent\n");
    await f.inv.enforce();
    const content = fs.readFileSync(selfGitignore(f.root), "utf8");
    expect(content).not.toContain("bogus");
    expect(content).toContain("!main.js");
  });

  it("cache hit: second enforce with unchanged mtime makes no writes", async () => {
    await f.inv.enforce();
    const stat1 = fs.statSync(cdGitignore(f.root));

    await new Promise((r) => setTimeout(r, 30));
    await f.inv.enforce();
    const stat2 = fs.statSync(cdGitignore(f.root));
    // mtime should NOT have moved (no rewrite happened).
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs);
  });

  it("touched-but-unchanged: a file whose mtime moved but whose content did not is NOT rewritten", async () => {
    await f.inv.enforce();
    const cdPath = cdGitignore(f.root);
    const original = fs.readFileSync(cdPath, "utf8");

    // Bump mtime without changing content.
    fs.utimesSync(cdPath, new Date(), new Date(Date.now() + 5_000));
    await f.inv.enforce();
    expect(fs.readFileSync(cdPath, "utf8")).toBe(original);

  });

  it("real edit: hash mismatch triggers splice rewrite", async () => {
    await f.inv.enforce();
    const cdPath = cdGitignore(f.root);
    // User tampers with the invariant block.
    fs.writeFileSync(
      cdPath,
      `${INVARIANTS_BEGIN}\nGOTCHA\n${INVARIANTS_END}\n*.user-rule\n`,
    );
    fs.utimesSync(cdPath, new Date(), new Date(Date.now() + 10_000));

    await f.inv.enforce();
    const content = fs.readFileSync(cdPath, "utf8");
    expect(content).not.toContain("GOTCHA");
    expect(content).toContain("workspace.json");
    expect(content).toContain("*.user-rule");
  });



  // ─── enforce() applies new canonical block on plugin upgrade ────────
  //
  // GitignoreInvariants.enforce always reads, splices, and compares
  // against the current canonical constant. There is no
  // mtime/hash short-circuit, so a plugin upgrade that introduces
  // new canonical-block lines reaches the on-disk gitignore even
  // when the user's file mtime hasn't changed.
  it("enforce applies a new canonical block even when mtime matches recorded", async () => {
    const cdPath = cdGitignore(f.root);

    // Plant a STALE on-disk gitignore: structured like a canonical
    // block but missing a hypothetical "future-canonical-rule"
    // (stand-in for `*.ges-bak*` after a plugin upgrade — any line
    // a future canonical adds that the recorded snapshot was unaware
    // of).
    const staleBody = [
      INVARIANTS_BEGIN,
      "# old block",
      "git-easy-sync-metadata.json",
      "plugins/*/data.json",
      INVARIANTS_END,
    ].join("\n");
    fs.writeFileSync(cdPath, staleBody + "\n");
    const staleStat = fs.statSync(cdPath);

    // Nothing about the FILE changed — same mtime, same size. It has
    // to be rewritten anyway, because what changed is what WE want.
    // (The cache that used to have to be tricked here is gone.)
    void staleStat;

    // enforce() must re-splice the file and rewrite to current
    // canonical (which is wider than staleBody — contains
    // workspace.json + workspace-mobile.json + community-plugins.json
    // invariants that staleBody omits).
    await f.inv.enforce();

    const after = fs.readFileSync(cdPath, "utf8");

    // The current canonical block carries lines staleBody didn't.
    // Pick any line known to be in the current block but missing
    // from our stale stand-in.
    expect(after).toContain("workspace.json");
    expect(after).toContain("community-plugins.json");
    // Stale marker line removed (canonical block fully rewritten).
    expect(after).not.toContain("# old block");
  });
});

// ⚰️ The `extractSection` / `blockHasAllowLine` block lived here until
// 2026-10-02. It tested reading the "Sync plugins data.json" toggle out
// of a managed section — a path replaced by the per-device
// `<configDir>/plugins/.gitignore` (D6a) long before. The helpers are
// gone; the toggle's live behaviour is covered by the D6a tests below.

// DOT-FILES §8.0 — the seed markers. The claim they carry is narrow
// and must stay narrow: "this file, right now, is byte-identical to
// what WE seed". Everything else about the file — who wrote it, when,
// which plugin version — is deliberately not recorded, because the
// only consumer asks exactly that one question.
describe("§8.0 seed markers", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const r of roots.splice(0)) {
      fs.rmSync(r, { recursive: true, force: true });
    }
  });

  const fresh = async () => {
    const f = fixture();
    roots.push(f.root);
    await f.seeds.load();
    return f;
  };

  const rootPath = (root: string) => path.join(root, ".gitignore");

  it("a file we seeded from nothing is marked — both managed files", async () => {
    const f = await fresh();
    await f.inv.enforce();

    const rootSha = seedOf(f, ".gitignore");
    const cdSha = seedOf(f, `${CONFIG_DIR}/.gitignore`);
    expect(rootSha).toBeDefined();
    expect(cdSha).toBeDefined();
    // The recorded sha is the git blob sha of what is actually on disk
    // — that is what the drain compares a batch entry against.
    expect(rootSha).toBe(
      await calculateGitBlobSHA(
        new TextEncoder().encode(fs.readFileSync(rootPath(f.root), "utf8"))
          .buffer as ArrayBuffer,
      ),
    );
  });

  it("our own plugin's .gitignore is NEVER marked — it is a constant, not a proposal", async () => {
    const f = await fresh();
    await f.inv.enforce();
    expect(
      seedOf(f, `${CONFIG_DIR}/plugins/${SELF}/.gitignore`),
    ).toBeUndefined();
  });

  it("a user edit OUTSIDE our block drops the claim on the next pass", async () => {
    const f = await fresh();
    await f.inv.enforce();
    expect(seedOf(f, ".gitignore")).toBeDefined();

    // enforce() deliberately leaves user content alone, so the file is
    // no longer ours — the claim must go, and the path returns to
    // ordinary rules (including a legitimate conflict).
    fs.appendFileSync(rootPath(f.root), "\n# mine\n*.bak\n");
    await f.inv.enforce();
    expect(seedOf(f, ".gitignore")).toBeUndefined();
  });

  it("a plugin upgrade that rewrites the block KEEPS the claim — the file is still 100% ours", async () => {
    const f = await fresh();
    await f.inv.enforce();
    const first = seedOf(f, ".gitignore");

    // Simulate the upgrade shape: the on-disk block drifts from
    // canonical, enforce() rewrites it, and the result is again
    // exactly our seed. A marker written once at seed time would have
    // gone stale here; recomputing every pass keeps it honest.
    const body = fs.readFileSync(rootPath(f.root), "utf8");
    fs.writeFileSync(
      rootPath(f.root),
      body.replace("*.conflict-from-*", "*.conflict-from-*\n# stray"),
    );
    await f.inv.enforce();

    expect(seedOf(f, ".gitignore")).toBe(first);
  });

  it("a user edit INSIDE our block leaves the file ours-plus-theirs → no claim", async () => {
    const f = await fresh();
    await f.inv.enforce();
    // Mangle the block AND add content below it. enforce() restores
    // the block, but the extra line stays — so the file is no longer
    // byte-identical to the seed.
    fs.writeFileSync(
      rootPath(f.root),
      `${INVARIANTS_BEGIN}\nhand-written\n${INVARIANTS_END}\n# theirs\n*.zip\n`,
    );
    await f.inv.enforce();
    expect(seedOf(f, ".gitignore")).toBeUndefined();
  });

  it("markers survive a restart — a fresh store reads them back", async () => {
    const f = await fresh();
    await f.inv.enforce();
    const sha = seedOf(f, ".gitignore");

    const reopened = new GitignoreSeedStore({
      vault: f.vault as unknown as import("obsidian").Vault,
      selfPluginId: SELF,
    });
    await reopened.load();
    expect(sha).toBeDefined();
    expect(reopened.matches(".gitignore", sha!)).toBe(true);
    expect(reopened.matches(".gitignore", "deadbeef")).toBe(false);
  });
});

describe("managed .gitignore writes are crash-safe (DOT-FILES §3.1.3)", () => {
  // A .gitignore is not an ordinary data file: a truncated one DEFINES
  // SCOPE. Lose the tail of the root file and the user's `!` opt-ins go
  // with it, so paths silently leave sync. Hence the write goes through
  // atomicWriteFile, and an interrupted one is forward-completed by the
  // onload sweep BEFORE the first enforce() ever reads the file.
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("no raw adapter.write is left behind: staging appears and is cleaned up", async () => {
    // mock-obsidian exposes `adapter` as a GETTER that builds a fresh
    // object each access, so assigning onto it is lost. Shadow the
    // getter with an own property returning one wrapped adapter.
    const seen: string[] = [];
    const real = f.vault.adapter;
    const wrapped = {
      ...real,
      writeBinary: async (p: string, b: ArrayBuffer) => {
        seen.push(p);
        return real.writeBinary(p, b);
      },
    };
    Object.defineProperty(f.vault, "adapter", { get: () => wrapped });

    await f.inv.enforce();

    // The root file was staged under .ges-tmp before being renamed into
    // place — the proof the crash-safe path ran at all.
    expect(seen).toContain(stagingPathFor(".gitignore", "tmp"));
    // ...and nothing was left lying around.
    expect(fs.existsSync(path.join(f.root, ".gitignore.ges-tmp"))).toBe(false);
    expect(fs.existsSync(path.join(f.root, ".gitignore.ges-bak"))).toBe(false);
  });

  it("a write interrupted mid-flight is forward-completed, and enforce() then sees a WHOLE file", async () => {
    await f.inv.enforce();
    const rootPath = path.join(f.root, ".gitignore");
    const canonical = fs.readFileSync(rootPath, "utf8");
    const withUserRule = `${canonical}\n!.editorconfig\n`;

    // Simulate a crash between "rename original → .ges-bak" and
    // "rename .ges-tmp → original": the target path does not exist at
    // all, and the two halves of the write sit beside it.
    fs.writeFileSync(path.join(f.root, ".gitignore.ges-bak"), canonical);
    fs.writeFileSync(path.join(f.root, ".gitignore.ges-tmp"), withUserRule);
    fs.rmSync(rootPath);

    const baselines = new FileBaselinesStore({
      vault: f.vault as unknown as import("obsidian").Vault,
      selfPluginId: SELF,
    });
    await new AtomicWriteRecovery(
      f.vault as unknown as import("obsidian").Vault,
      baselines,
    ).sweep();

    // Whatever the sweep chose, the file exists and is not truncated:
    // the invariant section is intact, markers and all.
    const recovered = fs.readFileSync(rootPath, "utf8");
    expect(recovered).toContain(I_BEGIN);
    expect(recovered).toContain(INVARIANTS_END);
    expect(recovered).toContain("*.conflict-from-*");

    // And the pass that follows reads a whole file, so the user's rule
    // below our section survives rather than being re-seeded over.
    await f.inv.enforce();
    const after = fs.readFileSync(rootPath, "utf8");
    expect(after).toContain(I_BEGIN);
    expect(after).toContain("*.log"); // recommended defaults still there
    expect(fs.existsSync(path.join(f.root, ".gitignore.ges-tmp"))).toBe(false);
  });
});

describe("the restore pass over a DYNAMIC file set (DOT-FILES §3.1.2)", () => {
  let f: ReturnType<typeof fixture>;
  const foreignDir = (root: string) =>
    path.join(root, CONFIG_DIR, "plugins", "brat");
  const foreign = (root: string) => path.join(foreignDir(root), ".gitignore");

  beforeEach(async () => {
    f = fixture();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("a plugin upgrade reaches an UNTOUCHED file — the property the old cache kept getting wrong", async () => {
    // The regression that killed the short-circuit TWICE: a plugin
    // upgrade changes the canonical body while the file on disk never
    // moves, so mtime+size still agree and the new rules never ship.
    // The fix was a fingerprint cache; deleting that cache (2026-09-26)
    // makes the whole class impossible — every pass reads and rebuilds.
    // Kept as a test because the PROPERTY still matters, even though
    // nothing can go wrong on this path any more.
    await f.inv.enforce();
    const rootPath = path.join(f.root, ".gitignore");
    fs.writeFileSync(rootPath, `${sect("# a body from an older version")}\n`);

    await f.inv.enforce();
    const after = fs.readFileSync(rootPath, "utf8");
    expect(after).toContain("*.conflict-from-*");
    expect(after).not.toContain("# a body from an older version");
  });


  it("invalidates the matcher for the level it just wrote", async () => {
    // gi holds a parsed level by mtime for 500 ms, so without this the
    // isSyncable calls LATER IN THE SAME pass answer from the rules we
    // just replaced.
    const invalidated: (string | undefined)[] = [];
    const inv = new GitignoreInvariants({
      vault: f.vault as unknown as import("obsidian").Vault,
      configDir: CONFIG_DIR,
      selfPluginId: SELF,
      seeds: f.seeds,
      pushPluginsDataJson: () => false,
      syncConfigDir: () => true,
      gi: { invalidate: (dir) => invalidated.push(dir) },
      onAnomaly: () => {},
      pluginVersion: TEST_VERSION,
    });
    await inv.enforce();
    expect(invalidated).toContain(""); // root
    expect(invalidated).toContain(CONFIG_DIR);
    expect(invalidated).toContain(`${CONFIG_DIR}/plugins/${SELF}`);
  });

  it("a third-party plugin's file is picked up by listing, not by a hardcoded name", async () => {
    fs.mkdirSync(foreignDir(f.root), { recursive: true });
    fs.writeFileSync(foreign(f.root), "*.map\n");
    // At syncConfigDir=ON we have nothing to write there, so "was it
    // found?" would be unobservable. OFF makes the visit visible: the
    // silencer appears in a file nobody named in any constant.
    const off = fixture(false);
    fs.rmSync(off.root, { recursive: true, force: true });
    fs.cpSync(f.root, off.root, { recursive: true });
    await off.inv.enforce();
    expect(fs.readFileSync(foreign(off.root), "utf8")).toContain(
      foreignSilencerComment(null),
    );
  });

  it("🔑 a dead link in the plugins folder does not hide the other plugins' files", async () => {
    // Obsidian's own listing fails the whole folder on a dead link: no
    // plugin's .gitignore was kept in shape.
    const off = fixture(false);
    fs.mkdirSync(foreignDir(off.root), { recursive: true });
    fs.writeFileSync(foreign(off.root), "*.map\n");
    fs.symlinkSync(path.join(off.root, "nowhere"), path.join(off.root, CONFIG_DIR, "plugins", "dead"));
    await off.inv.enforce();
    expect(fs.readFileSync(foreign(off.root), "utf8")).toContain(foreignSilencerComment(null));
    fs.rmSync(off.root, { recursive: true, force: true });
  });

  it("🔑 a plugin folder that is a link to a folder outside the vault is the vault's own: its .gitignore is kept in shape like any other", async () => {
    // Owner, 2026-12-14: in the settings folder a link counts as the
    // vault's own folder (link-check.ts). The Commit walks it, so its
    // silencer must be there too, or its files would travel.
    const off = fixture(false);
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "inv-out-")));
    try {
      fs.writeFileSync(path.join(outside, ".gitignore"), "*.map\n");
      fs.mkdirSync(path.join(off.root, CONFIG_DIR, "plugins"), { recursive: true });
      fs.symlinkSync(outside, path.join(off.root, CONFIG_DIR, "plugins", "linked"));
      await off.inv.enforce();
      expect(fs.readFileSync(path.join(outside, ".gitignore"), "utf8")).toContain(foreignSilencerComment(null));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(off.root, { recursive: true, force: true });
    }
  });

  it("🔑 a plugin folder that is a link back into the vault is never written through", async () => {
    const off = fixture(false);
    try {
      fs.mkdirSync(path.join(off.root, "Elsewhere"), { recursive: true });
      fs.writeFileSync(path.join(off.root, "Elsewhere", ".gitignore"), "*.map\n");
      fs.mkdirSync(path.join(off.root, CONFIG_DIR, "plugins"), { recursive: true });
      fs.symlinkSync(path.join(off.root, "Elsewhere"), path.join(off.root, CONFIG_DIR, "plugins", "linked"));
      await off.inv.enforce();
      expect(fs.readFileSync(path.join(off.root, "Elsewhere", ".gitignore"), "utf8")).toBe("*.map\n");
    } finally {
      fs.rmSync(off.root, { recursive: true, force: true });
    }
  });

  it("we never CREATE a .gitignore in someone else's plugin folder", async () => {
    // A plugin folder without one has no deeper node, so the configDir
    // rules already cover it. Writing a file there to say something
    // already true would be pure intrusion.
    fs.mkdirSync(foreignDir(f.root), { recursive: true });
    fs.writeFileSync(path.join(foreignDir(f.root), "main.js"), "//");
    await f.inv.enforce();
    expect(fs.existsSync(foreign(f.root))).toBe(false);
  });

  it("our silencer is REMOVED from a third-party file when it should not be there — the two lines and their separator", async () => {
    // Owner rule 2026-09-26: in someone else's file we write exactly
    // two lines and recognise exactly those two back. The separator
    // goes with them, or toggling the setting grows a blank line each
    // time.
    fs.mkdirSync(foreignDir(f.root), { recursive: true });
    fs.writeFileSync(
      foreign(f.root),
      // Written by a build from BEFORE the stamp — removing it is the
      // §5.11 cross-version case, at the level where it runs.
      `*.map\n\n${foreignSilencerComment(null)}\n*\n`,
    );
    await f.inv.enforce();
    expect(fs.readFileSync(foreign(f.root), "utf8")).toBe("*.map\n");
  });

  it("the OLD marker-wrapped form in a third-party file is NOT ours to touch", async () => {
    // Strictness is the point: the recogniser is "last line is `*`,
    // the one above is our comment". A marker block does not match, so
    // the file is left exactly as it is. Owner: "приберу руками" —
    // leftovers are preferable to a looser match that would one day
    // delete a line the plugin's author wrote.
    fs.mkdirSync(foreignDir(f.root), { recursive: true });
    const old = `*.map\n\n${FINAL_BEGIN}\n*\n${FINAL_END}\n`;
    fs.writeFileSync(foreign(f.root), old);
    await f.inv.enforce();
    expect(fs.readFileSync(foreign(f.root), "utf8")).toBe(old);
  });

  it("an EMPTY third-party .gitignore is left alone, exactly like a missing one", async () => {
    fs.mkdirSync(foreignDir(f.root), { recursive: true });
    fs.writeFileSync(foreign(f.root), "");
    await f.inv.enforce();
    expect(fs.readFileSync(foreign(f.root), "utf8")).toBe("");
  });

  it("an uninstalled plugin leaves nothing behind, and no file is resurrected", async () => {
    // There is no record to prune any more — the per-device state file
    // went with the freshness cache (2026-09-26). What still has to hold
    // is the half that was always the point: a vanished plugin folder is
    // not recreated by the pass that used to manage its file.
    fs.mkdirSync(foreignDir(f.root), { recursive: true });
    fs.writeFileSync(foreign(f.root), "*.map\n");
    await f.inv.enforce();

    fs.rmSync(foreignDir(f.root), { recursive: true, force: true });
    await f.inv.enforce();
    expect(fs.existsSync(foreign(f.root))).toBe(false);
    expect(fs.existsSync(foreignDir(f.root))).toBe(false);
  });
});

// PLUGIN-UPDATE-COMPAT §5.11 — at the level where it actually runs.
// The pure rule is pinned in gitignore-markers.test.ts; what is checked
// here is that enforce() OBEYS it: nothing written, the log says why,
// and the seed claim is dropped because the file is no longer ours.
describe("§5.11 the yield: a section stamped by a NEWER plugin is left alone", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const newerRootFile = () =>
    [
      beginMarker("invariants"),
      versionLine("invariants", "9.9.9"),
      "# rules this build has never heard of",
      ".*",
      ".*/",
      "!/.future-thing",
      INVARIANTS_END,
      "",
      "*.user-rule",
    ].join("\n") + "\n";

  it("🔑 writes NOTHING — not the body, not the layout, not a trailing newline", async () => {
    const rootPath = path.join(f.root, ".gitignore");
    const before = newerRootFile();
    fs.writeFileSync(rootPath, before);
    await f.inv.enforce();
    expect(fs.readFileSync(rootPath, "utf8")).toBe(before);
    // The rule it did NOT do: our own `final` section is missing from
    // this file and stays missing. Half-enforcing would be the worst
    // outcome — the newer device's layout, our bottom half.
    expect(fs.readFileSync(rootPath, "utf8")).not.toContain(F_BEGIN);
  });

  it("reports the version it yielded to — ONCE, not once per pass", async () => {
    fs.writeFileSync(path.join(f.root, ".gitignore"), newerRootFile());
    await f.inv.enforce();
    await f.inv.enforce();
    await f.inv.enforce();
    const yields = f.anomalies.filter((a) => a.anomaly === "yielded-to-newer");
    expect(yields).toHaveLength(1);
    expect(yields[0].version).toBe("9.9.9");
    expect(yields[0].path).toBe(".gitignore");
  });

  it("drops the seed claim — a file we did not write is not our proposal", async () => {
    // §8.0's marker means "byte-identical to what WE would seed". While
    // yielding that is false, and a stale claim would let the drain use
    // someone else's bytes as a fake ancestor.
    fs.writeFileSync(path.join(f.root, ".gitignore"), newerRootFile());
    await f.seeds.load();
    await f.inv.enforce();
    expect(seedOf(f, ".gitignore")).toBeUndefined();
  });

  // Owner, 2026-10-25: <self>/.gitignore is OURS OUTRIGHT — two constants
  // (Sync configs ON / OFF), rewritten whole, with no version and no
  // yield ("Occam's razor"). A file stamped by any build, newer or older,
  // is brought to this build's constant.
  it("🔑 <self>/.gitignore is rewritten whole — even under a NEWER build's stamp", async () => {
    const selfPath = selfGitignore(f.root);
    fs.writeFileSync(
      selfPath,
      "# ===== git-easy-sync v9.9.9 - managed file, DO NOT EDIT =====\n*\n!main.js\n!something-new\n",
    );
    await f.inv.enforce();
    expect(fs.readFileSync(selfPath, "utf8")).toBe(selfPluginGitignore(true));
    expect(f.anomalies.filter((a) => a.anomaly === "yielded-to-newer")).toHaveLength(0);
  });

  it("🔑 <self>/.gitignore says what it is and carries NO version", async () => {
    await f.inv.enforce();
    const self = fs.readFileSync(selfGitignore(f.root), "utf8");
    expect(self.split("\n")[0]).toBe("# ===== git-easy-sync - managed file, DO NOT EDIT =====");
    expect(self).toContain("must never");
    expect(self).not.toMatch(/v\d+\.\d+/);
    // The rules follow, in order: this file is what keeps the token off GitHub.
    expect(self).toContain("*\n!main.js\n!manifest.json\n!styles.css\n!.gitignore");
  });

  it("🔑 the OFF constant: the header, one comment, `*` — no allowlist, no markers", () => {
    const off = selfPluginGitignore(false);
    const lines = off.trimEnd().split("\n");
    expect(lines[lines.length - 1]).toBe("*");
    expect(off).toContain("syncConfigDir is OFF on this device");
    expect(off).not.toContain("!main.js");
    expect(off).not.toContain("DO NOT EDIT =====\n# =====");
    expect(off).not.toMatch(/end of git-easy-sync/);
  });

  it("any other content in <self>/.gitignore is overwritten", async () => {
    const selfPath = selfGitignore(f.root);
    fs.writeFileSync(selfPath, "*\n!main.js\n!data.json\n");
    await f.inv.enforce();
    expect(fs.readFileSync(selfPath, "utf8")).toBe(selfPluginGitignore(true));
  });

  it("an OLDER or equal stamp does not yield — the file is brought to canonical", async () => {
    const rootPath = path.join(f.root, ".gitignore");
    fs.writeFileSync(
      rootPath,
      [
        beginMarker("invariants"),
        versionLine("invariants", "1.0.0"),
        "ancient-rule",
        INVARIANTS_END,
        "",
        "*.user-rule",
      ].join("\n") + "\n",
    );
    await f.inv.enforce();
    const after = fs.readFileSync(rootPath, "utf8");
    expect(after).toContain(I_BEGIN);
    expect(after).not.toContain("ancient-rule");
    expect(after).toContain("*.user-rule");
    expect(
      f.anomalies.filter((a) => a.anomaly === "yielded-to-newer"),
    ).toHaveLength(0);
  });
});

// Owner, 2026-12-03 (level 2). Two holes in the yield, both closed here:
//  - a version line pasted among the person's own rules froze the whole
//    file — only OUR version line (right under our BEGIN) counts now;
//  - while yielding to a newer build, `.*` and `.*/` may still go missing
//    from the root top block, and nothing put them back. They are
//    PERMANENT: every build keeps them in its top block, so an older one
//    inserts them even into a newer one's block — and only them.
describe("the yield keeps `.*` and `.*/`; a pasted version line freezes nothing", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });
  const rootPath = () => path.join(f.root, ".gitignore");

  it("🔑 a pasted version line no longer freezes the file — our block is repaired", async () => {
    // Our block lost `.*` (a hand edit, a bad merge); below it, the
    // person pasted rules that carry a stray version line. Both of our
    // blocks are there, as in any file this plugin has written.
    await f.inv.enforce();
    const written = fs.readFileSync(rootPath(), "utf8");
    fs.writeFileSync(
      rootPath(),
      written
        .replace("\n.*\n", "\n")
        .replace(
          `${INVARIANTS_END}\n`,
          `${INVARIANTS_END}\n\n# pasted from another vault\n# ===== plugin version: 9.9.9 =====\n*.tmp\n`,
        ),
    );
    await f.inv.enforce();
    const after = fs.readFileSync(rootPath(), "utf8");
    const top = after.slice(after.indexOf(I_BEGIN), after.indexOf(INVARIANTS_END));
    expect(top).toContain("\n.*\n");
    expect(top).toContain("\n.*/\n");
    expect(after).toContain("*.tmp");
    expect(f.anomalies.filter((a) => a.anomaly === "yielded-to-newer")).toHaveLength(0);
    // The pasted line itself is a copy of our version line: removed, and
    // the removal is in the log (as for any copy of our lines).
    expect(after).not.toContain("9.9.9");
    expect(f.anomalies.filter((a) => a.anomaly === "duplicate-removed")).toHaveLength(1);
    // …and a second pass changes nothing.
    await f.inv.enforce();
    expect(fs.readFileSync(rootPath(), "utf8")).toBe(after);
  });

  const newerTop = (rules: string[]) =>
    [
      beginMarker("invariants"),
      versionLine("invariants", "9.9.9"),
      "# a newer build's top block",
      ...rules,
      "!/.future-thing",
      INVARIANTS_END,
      "",
      "*.user-rule",
    ].join("\n") + "\n";

  it("🔑 under a NEWER build's stamp, a missing `.*` and `.*/` are put back — at the top of its block, nothing else touched", async () => {
    fs.writeFileSync(rootPath(), newerTop(["!/.gitignore"]));
    await f.inv.enforce();
    expect(fs.readFileSync(rootPath(), "utf8")).toBe(
      [
        beginMarker("invariants"),
        versionLine("invariants", "9.9.9"),
        // Above every `!` rule of the block, or `.*` would hide the very
        // file `!/.gitignore` admits.
        ".*",
        ".*/",
        "# a newer build's top block",
        "!/.gitignore",
        "!/.future-thing",
        INVARIANTS_END,
        "",
        "*.user-rule",
      ].join("\n") + "\n",
    );
    const put = f.anomalies.filter((a) => a.anomaly === "floor-restored");
    expect(put.map((a) => a.line)).toEqual([".*", ".*/"]);
    expect(f.anomalies.some((a) => a.anomaly === "yielded-to-newer")).toBe(true);
  });

  it("only the missing one goes in, and a second pass writes nothing", async () => {
    fs.writeFileSync(rootPath(), newerTop([".*"]));
    await f.inv.enforce();
    const once = fs.readFileSync(rootPath(), "utf8");
    expect(once.split("\n").filter((l) => l === ".*")).toHaveLength(1);
    expect(once.split("\n").filter((l) => l === ".*/")).toHaveLength(1);
    await f.inv.enforce();
    expect(fs.readFileSync(rootPath(), "utf8")).toBe(once);
    expect(f.anomalies.filter((a) => a.anomaly === "floor-restored")).toHaveLength(1);
  });

  it("🔑 a newer stamp with NO top block is not trusted — the file is brought to this build's form", async () => {
    fs.writeFileSync(
      rootPath(),
      [
        "*.user-rule",
        "",
        beginMarker("final"),
        versionLine("final", "9.9.9"),
        "!.gitkeep",
        FINAL_END,
      ].join("\n") + "\n",
    );
    await f.inv.enforce();
    const after = fs.readFileSync(rootPath(), "utf8");
    expect(after).toContain(I_BEGIN);
    expect(after).toContain(F_BEGIN);
    expect(after).not.toContain("9.9.9");
    expect(after).toContain("*.user-rule");
    expect(f.anomalies.some((a) => a.anomaly === "yield-refused" && a.version === "9.9.9")).toBe(true);
    expect(f.anomalies.some((a) => a.anomaly === "yielded-to-newer")).toBe(false);
  });

  it("🔒 every build keeps `.*` and `.*/` in its root top block — older builds put them back into ours", async () => {
    // Never remove these two lines from ROOT_INVARIANTS_BODY: an older
    // device yields to our block except for them, and would insert them
    // back on every pass — the rewrite war the yield exists to prevent.
    await f.inv.enforce();
    const after = fs.readFileSync(rootPath(), "utf8");
    const top = after.slice(after.indexOf(I_BEGIN), after.indexOf(INVARIANTS_END)).split("\n");
    expect(top).toContain(".*");
    expect(top).toContain(".*/");
  });

  it("the configDir file has no such pair — its yield is unchanged", async () => {
    const cdPath = path.join(f.root, ".obsidian", ".gitignore");
    fs.mkdirSync(path.dirname(cdPath), { recursive: true });
    const before =
      [
        beginMarker("invariants"),
        versionLine("invariants", "9.9.9"),
        "plugins/*/*",
        INVARIANTS_END,
      ].join("\n") + "\n";
    fs.writeFileSync(cdPath, before);
    await f.inv.enforce();
    expect(fs.readFileSync(cdPath, "utf8")).toBe(before);
  });
});

describe("section CONTENT: two strengths in the root file (DOT-FILES §3.1)", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  const rootFile = () => fs.readFileSync(path.join(f.root, ".gitignore"), "utf8");

  it("lays the root file out as policy / user zone / final", async () => {
    await f.inv.enforce();
    const c = rootFile();
    expect(c.indexOf(I_BEGIN)).toBe(0);
    expect(c).toContain(".*\n");
    expect(c).toContain("!/.gitignore");
    // GITKEEP I34: `!.gitkeep` in the FINAL block — no rule can block it
    // (owner, 2026-10-28); `/folder/` vs `/folder/*` decides visibility.
    expect(c).toContain("\n!.gitkeep\n");
    expect(c.indexOf("\n!.gitkeep\n")).toBeGreaterThan(c.indexOf(F_BEGIN));
    expect(c.indexOf("\n!.gitkeep\n")).toBeLessThan(c.indexOf(FINAL_END));
    // The user's zone sits between the two sections.
    expect(c.indexOf("Recommended defaults")).toBeGreaterThan(
      c.indexOf(INVARIANTS_END),
    );
    expect(c.indexOf(F_BEGIN)).toBeGreaterThan(
      c.indexOf("Recommended defaults"),
    );
    // The final rules, and nothing of them left up top.
    // ANCHORED on purpose: unanchored, it promises git a match at any
    // depth while the walker only ever admits the root one, and the
    // dot-space reader then warns about our own line on every pass.
    expect(c).toContain(`!/${CONFIG_DIR}/`);
    expect(c).toContain("*.conflict-from-*");
    expect(c.indexOf("*.conflict-from-*")).toBeGreaterThan(
      c.indexOf(F_BEGIN),
    );
    expect(c.trimEnd().endsWith(FINAL_END)).toBe(true);
  });

  it("a user rule between the sections overrides the policy but NOT the final rules", async () => {
    // This is the asymmetry the whole two-section split exists for, and
    // it is checked through the REAL matcher over the REAL file we just
    // wrote — not against our idea of what the file says.
    await f.inv.enforce();
    const rootPath = path.join(f.root, ".gitignore");
    const c = rootFile();
    fs.writeFileSync(
      rootPath,
      c.replace(
        F_BEGIN,
        `!.editorconfig\n!*.conflict-from-*\n\n${F_BEGIN}`,
      ),
    );

    const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
    // Overrides the dot-hide policy above: opt-in works.
    expect(gi.ignored(".editorconfig")).toBe(false);
    // Cannot touch the final rules below: the sibling stays hidden.
    expect(
      gi.ignored("note.conflict-from-Mac-2026-01-01T00-00-00Z.md"),
    ).toBe(true);
  });

  it("the dot-hide policy actually hides dot-space, and configDir survives it", async () => {
    await f.inv.enforce();
    const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
    expect(gi.ignored(".editorconfig")).toBe(true);
    expect(gi.ignored("notes/.hidden/x.md")).toBe(true);
    expect(gi.ignored("notes/.gitignore")).toBe(true); // D6, natively
    expect(gi.ignored(".gitignore")).toBe(false);
    expect(gi.ignored("note.md")).toBe(false);
    // `!<configDir>/` in the final section keeps the config subtree in
    // play; its own files decide the rest from there.
    expect(gi.ignored(`${CONFIG_DIR}/app.json`)).toBe(false);
    expect(gi.ignored(`${CONFIG_DIR}/.gitignore`)).toBe(false);
    expect(gi.ignored(`${CONFIG_DIR}/plugins/${SELF}/main.js`)).toBe(false);
    expect(gi.ignored(`${CONFIG_DIR}/plugins/${SELF}/data.json`)).toBe(true);
  });
});

// Owner, 2026-10-08: `*.log` lives in the root file's OVERRIDABLE top
// section, not only among the recommended defaults. A recommended default
// is seeded only into a NEW file, so a vault with its own rules — or an
// emptied file — never got it, and the plugin's own log went to GitHub.
// In the top section it is always there, and the user can still opt
// logs back in below it (`!*.log` / `!/git-easy-sync.log`).
// Owner, 2026-10-10: core-plugins.json is PER DEVICE. Obsidian keeps the
// core-plugin state in memory, does not re-read the file while running (no
// "reload" for core plugins, unlike community plugins) and rewrites it from
// memory on the next toggle — a pulled change was silently undone and sent
// back (field: ~/Obsidian-test turned "Sync" off, ~/obsidian-test2 turned it
// back on). Phones also have a different core-plugin set. Each machine sets
// its own; the rule is in the FINAL section, so it cannot be overridden.
describe("core-plugins.json is per device", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("🔑 the configDir final section lists it, and the matcher ignores it", async () => {
    await f.inv.enforce();
    const c = fs.readFileSync(cdGitignore(f.root), "utf8");
    expect(c.slice(c.indexOf(F_BEGIN))).toContain("\ncore-plugins.json\n");
    const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
    expect(gi.ignored(`${CONFIG_DIR}/core-plugins.json`)).toBe(true);
    expect(gi.ignored(`${CONFIG_DIR}/app.json`)).toBe(false); // the rest still syncs
  });
});

describe("*.log in the root file's top (overridable) section", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    f = fixture();
  });
  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });
  const rootPath = () => path.join(f.root, ".gitignore");
  const topSection = (c: string) => c.slice(c.indexOf(I_BEGIN), c.indexOf(INVARIANTS_END));

  it("🔑 an EMPTIED file (\"\\n\") still gets *.log — in the top section, once", async () => {
    fs.writeFileSync(rootPath(), "\n");
    await f.inv.enforce();
    const c = fs.readFileSync(rootPath(), "utf8");
    expect(topSection(c)).toContain("\n*.log\n");
    expect(c.split("\n").filter((l) => l === "*.log")).toHaveLength(1);
    const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
    expect(gi.ignored("git-easy-sync.log")).toBe(true);
    expect(gi.ignored("notes/debug.log")).toBe(true);
  });

  it("🔑 a file with the user's own rules gets it too", async () => {
    fs.writeFileSync(rootPath(), "private/\n");
    await f.inv.enforce();
    expect(topSection(fs.readFileSync(rootPath(), "utf8"))).toContain("\n*.log\n");
  });

  // The count of copies is 1 before and 1 after — the rule MOVED, none
  // stopped existing — so this is not reported as a removal (countExtras).
  it("🔑 the old user-zone `*.log` line moves up by itself; its comment stays", async () => {
    fs.writeFileSync(rootPath(), "# Logs (covers the plugin's own log)\n*.log\n");
    await f.inv.enforce();
    const c = fs.readFileSync(rootPath(), "utf8");
    expect(c.split("\n").filter((l) => l === "*.log")).toHaveLength(1);
    expect(topSection(c)).toContain("\n*.log\n");
    expect(c).toContain("# Logs (covers the plugin's own log)");
  });

  it("🔑 the user can still opt logs back in below the section", async () => {
    await f.inv.enforce();
    const c = fs.readFileSync(rootPath(), "utf8");
    fs.writeFileSync(rootPath(), c.replace(F_BEGIN, `!/git-easy-sync-*.log\n\n${F_BEGIN}`));
    const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
    expect(gi.ignored("git-easy-sync-test.log")).toBe(false);
    expect(gi.ignored("git-easy-sync-crash-Mobile.log")).toBe(false);
    expect(gi.ignored("notes/debug.log")).toBe(true);
  });

  // Owner, 2026-10-24: the advice is short and names OUR log by its real
  // name — not a general-looking "<plugin-id>-<device label>.log" rule.
  it("🔑 the block's advice is short and names the plugin's logs plainly", async () => {
    await f.inv.enforce();
    const top = topSection(fs.readFileSync(rootPath(), "utf8"));
    expect(top).toContain("!/git-easy-sync-*.log");
    expect(top).not.toContain("<plugin-id>");
  });

  it("a NEW file: *.log is in the top section, not repeated among the recommended defaults", async () => {
    await f.inv.enforce();
    const c = fs.readFileSync(rootPath(), "utf8");
    expect(c.split("\n").filter((l) => l === "*.log")).toHaveLength(1);
    expect(topSection(c)).toContain("\n*.log\n");
  });
});

describe("section CONTENT: syncConfigDir=OFF silences the config subtree", () => {
  let f: ReturnType<typeof fixture>;
  const foreignDir = () => path.join(f.root, CONFIG_DIR, "plugins", "brat");

  beforeEach(async () => {
    f = fixture(false); // syncConfigDir OFF
    fs.mkdirSync(foreignDir(), { recursive: true });
    fs.writeFileSync(path.join(foreignDir(), ".gitignore"), "*.map\n");
    fs.writeFileSync(path.join(foreignDir(), "main.js"), "//");
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("writes the silencer into configDir, our own file, and every foreign one that exists", async () => {
    await f.inv.enforce();
    const cd = fs.readFileSync(cdGitignore(f.root), "utf8");
    expect(cd).toContain("/.gitignore"); // this file stops syncing too
    expect(cd).toContain("\n*");

    // Our own file: the OFF constant — `*` and nothing re-admitted; our
    // node speaks LAST for our own folder, so an allowlist here would keep
    // main.js visible. No markers: the file is ours outright (2026-10-25).
    const self = fs.readFileSync(selfGitignore(f.root), "utf8");
    expect(self).toBe(selfPluginGitignore(false));
    expect(self).not.toContain("!main.js");
    expect(self).not.toContain(FINAL_BEGIN);

    // A third party's file: TWO lines of ours at the end, their rules
    // untouched, and NO markers — those belong in files that are ours.
    const foreign = fs.readFileSync(
      path.join(foreignDir(), ".gitignore"),
      "utf8",
    );
    expect(foreign).toContain("*.map");
    expect(foreign).not.toContain(FINAL_BEGIN);
    expect(
      // Owner, 2026-10-25: NO version in our comment — the line is local
      // (OFF keeps <configDir> off the server) and a stamp is complexity
      // for nothing.
      foreign.endsWith(`${foreignSilencerComment(null)}\n*\n`),
    ).toBe(true);
  });

  it("and the matcher agrees: nothing under configDir is visible", async () => {
    await f.inv.enforce();
    const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
    expect(gi.ignored(`${CONFIG_DIR}/app.json`)).toBe(true);
    expect(gi.ignored(`${CONFIG_DIR}/plugins/${SELF}/main.js`)).toBe(true);
    expect(gi.ignored(`${CONFIG_DIR}/plugins/brat/main.js`)).toBe(true);
    // ...while the rest of the vault is unaffected.
    expect(gi.ignored("note.md")).toBe(false);
  });

  it("turning it back ON removes the silencer everywhere, including third-party files", async () => {
    await f.inv.enforce();
    // Same vault and same state store, only the toggle flipped — the
    // pass has to converge from the OFF layout to the ON one.
    const inv = new GitignoreInvariants({
      vault: f.vault as unknown as import("obsidian").Vault,
      configDir: CONFIG_DIR,
      selfPluginId: SELF,
      seeds: f.seeds,
      pushPluginsDataJson: () => false,
      syncConfigDir: () => true,
      gi: { invalidate: () => {} },
      onAnomaly: () => {},
      pluginVersion: TEST_VERSION,
    });
    await inv.enforce();

    const foreign = fs.readFileSync(
      path.join(foreignDir(), ".gitignore"),
      "utf8",
    );
    expect(foreign).toBe("*.map\n"); // section gone, not left empty
    expect(fs.readFileSync(selfGitignore(f.root), "utf8")).not.toContain(
      FINAL_BEGIN,
    );
    expect(new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR)).ignored(`${CONFIG_DIR}/app.json`)).toBe(false);
  });
});

describe("§12 Крок A done-criteria that the content tests above do not cover", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(async () => {
    f = fixture();
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("TD2.1a/b — a user `/.gitignore` takes the root file out of sync, and control is unaffected (D6a)", async () => {
    // Reading a control file is ABSOLUTE and does not go through
    // isSyncable (D2.1); membership in the sync set is ordinary and may
    // lapse. Making the root file per-device is a FEATURE — device A
    // shares `!.editorconfig`, device B keeps its own.
    await f.inv.enforce();
    const rootPath = path.join(f.root, ".gitignore");
    const before = fs.readFileSync(rootPath, "utf8");
    fs.writeFileSync(
      rootPath,
      before.replace(F_BEGIN, `/.gitignore\n\n${F_BEGIN}`),
    );

    // (a) the file leaves scope...
    expect(new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR)).ignored(".gitignore")).toBe(true);

    // (b) ...while it keeps governing, and enforce() keeps maintaining
    // it: the user's line survives, our sections stay canonical.
    await f.inv.enforce();
    const after = fs.readFileSync(rootPath, "utf8");
    expect(after).toContain("/.gitignore\n");
    expect(after).toContain(I_BEGIN);
    expect(after).toContain(F_BEGIN);
    expect(new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR)).ignored("notes/.hidden/x.md")).toBe(true);
  });

  it("the configDir re-admission is ANCHORED: a nested .gitignore stays hidden", async () => {
    // Bare `!.gitignore` at this node would also resurrect
    // `<configDir>/snippets/.gitignore` — a direct D6 violation. The
    // anchored form leaves it hidden. (§3.1.1, and §10 probe 4's same
    // conclusion for the root node.)
    fs.mkdirSync(path.join(f.root, CONFIG_DIR, "snippets"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(f.root, CONFIG_DIR, "snippets", ".gitignore"),
      "!x.css\n",
    );
    await f.inv.enforce();

    const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
    expect(gi.ignored(`${CONFIG_DIR}/.gitignore`)).toBe(false);
    expect(gi.ignored(`${CONFIG_DIR}/snippets/.gitignore`)).toBe(true);
    // And the isSyncable backstop agrees independently of the rule text.
    expect(
      isUnhonouredGitignore(`${CONFIG_DIR}/snippets/.gitignore`, CONFIG_DIR),
    ).toBe(true);
  });

  it("`!/plugins/*/.gitignore` works BELOW the catch-all — a third party's file syncs", async () => {
    // Above `plugins/*/*` this line does nothing (the catch-all
    // re-ignores it by last-match). It is only load-bearing because the
    // whole section moved to the bottom of the file.
    fs.mkdirSync(path.join(f.root, CONFIG_DIR, "plugins", "brat"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(f.root, CONFIG_DIR, "plugins", "brat", ".gitignore"),
      "*.map\n",
    );
    await f.inv.enforce();

    const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
    expect(gi.ignored(`${CONFIG_DIR}/plugins/brat/.gitignore`)).toBe(false);
    // ...while the catch-all still does its job for everything else in
    // that folder.
    expect(gi.ignored(`${CONFIG_DIR}/plugins/brat/other.js`)).toBe(true);
  });
});

describe("the per-device data.json switch (DOT-FILES §3.1.4)", () => {
  // It used to be a shared line in `<configDir>/.gitignore`, and this
  // suite used to prove the line survived a syncConfigDir round-trip —
  // a problem that only existed because the gitignore was the toggle's
  // ONLY store. The value now lives in settings, so nothing to survive;
  // what needs proving instead is that the FILE materialises the
  // setting, and that a plugin can still overrule it.
  let f: ReturnType<typeof fixture>;
  let push = false;
  let syncConfigDir = true;
  const pluginsGi = () =>
    path.join(f.root, CONFIG_DIR, "plugins", ".gitignore");

  const invWith = () =>
    new GitignoreInvariants({
      vault: f.vault as unknown as import("obsidian").Vault,
      configDir: CONFIG_DIR,
      selfPluginId: SELF,
      seeds: f.seeds,
      pushPluginsDataJson: () => push,
      syncConfigDir: () => syncConfigDir,
      gi: { invalidate: () => {} },
      onAnomaly: () => {},
      pluginVersion: TEST_VERSION,
    });

  const verdict = (p: string) =>
    new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR)).ignored(p);

  beforeEach(async () => {
    f = fixture();
    push = false;
    syncConfigDir = true;
    fs.mkdirSync(path.join(f.root, CONFIG_DIR, "plugins", "brat"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(f.root, CONFIG_DIR, "plugins", "brat", "data.json"),
      "{}",
    );
  });

  afterEach(() => {
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it("the setting decides, and flipping it rewrites the file", async () => {
    const inv = invWith();
    await inv.enforce();
    expect(fs.readFileSync(pluginsGi(), "utf8")).toContain("\n*/data.json");
    expect(verdict(`${CONFIG_DIR}/plugins/brat/data.json`)).toBe(true);

    push = true;
    await inv.enforce();
    expect(fs.readFileSync(pluginsGi(), "utf8")).toContain("\n!*/data.json");
    expect(verdict(`${CONFIG_DIR}/plugins/brat/data.json`)).toBe(false);
  });

  it("the pattern is `*/data.json` — anchored to THIS directory", async () => {
    // `plugins/*/data.json` here would mean
    // `<configDir>/plugins/plugins/*/data.json` and match nothing. The
    // first draft of this design had exactly that, and with it the file
    // did nothing at all.
    push = true;
    await invWith().enforce();
    const body = fs.readFileSync(pluginsGi(), "utf8");
    expect(body).toContain("!*/data.json");
    expect(body).not.toContain("plugins/*/data.json");
  });

  it("a plugin overrules the switch from its OWN .gitignore, both ways", async () => {
    // The requirement that forced this design: it cannot be a hardcoded
    // gate, because a gate returns before the matcher is consulted and
    // nothing could overrule it.
    fs.writeFileSync(
      path.join(f.root, CONFIG_DIR, "plugins", "brat", ".gitignore"),
      "!data.json\n",
    );
    await invWith().enforce(); // switch OFF
    expect(verdict(`${CONFIG_DIR}/plugins/brat/data.json`)).toBe(false);

    fs.writeFileSync(
      path.join(f.root, CONFIG_DIR, "plugins", "brat", ".gitignore"),
      "data.json\n",
    );
    push = true;
    await invWith().enforce(); // switch ON
    expect(verdict(`${CONFIG_DIR}/plugins/brat/data.json`)).toBe(true);
  });

  it("the file hides itself, and no rule from above can undo that", async () => {
    push = true;
    await invWith().enforce();
    expect(verdict(`${CONFIG_DIR}/plugins/.gitignore`)).toBe(true);

    // A user planting an allow-rule in both files above it changes
    // nothing: this file is the deepest node that speaks about its own
    // path, so its first line wins. Verified against real git too.
    const rootPath = path.join(f.root, ".gitignore");
    fs.writeFileSync(
      rootPath,
      fs.readFileSync(rootPath, "utf8") +
        `\n!${CONFIG_DIR}/plugins/.gitignore\n`,
    );
    const cdPath = cdGitignore(f.root);
    fs.writeFileSync(
      cdPath,
      `!plugins/.gitignore\n` + fs.readFileSync(cdPath, "utf8"),
    );
    expect(verdict(`${CONFIG_DIR}/plugins/.gitignore`)).toBe(true);
  });

  it("🔑 the file is never syncable, in every switch state — and enforce() puts it back if it goes", async () => {
    // So no Commit records it and no remote deletion of it reaches the
    // drain (discovery asks the same isSyncable) — which is why the drain
    // keeps no guard for it.
    const reader = async (abs: string) =>
      fs.existsSync(abs)
        ? { content: fs.readFileSync(abs, "utf8"), mtime: fs.statSync(abs).mtimeMs }
        : null;
    for (const configs of [true, false]) {
      for (const dataJson of [false, true]) {
        syncConfigDir = configs;
        push = dataJson;
        await invWith().enforce();
        const gi = new GI(f.root, undefined, whitelistedGitignoreDirs(CONFIG_DIR));
        expect(
          await isSyncable(
            `${CONFIG_DIR}/plugins/.gitignore`,
            CONFIG_DIR,
            SELF,
            configs,
            gi,
            reader,
            // A scan's opt-in set; configDir paths are exempt from it.
            { dotFiles: new Set(), walkTargets: new Set([CONFIG_DIR]) },
            dataJson,
          ),
          `Sync configs ${configs}, data.json ${dataJson}`,
        ).toBe(false);
      }
    }
    fs.rmSync(pluginsGi());
    await invWith().enforce();
    expect(fs.existsSync(pluginsGi())).toBe(true);
  });

  it("our own data.json stays blocked whatever the switch says", async () => {
    push = true;
    await invWith().enforce();
    expect(verdict(`${CONFIG_DIR}/plugins/${SELF}/data.json`)).toBe(true);
  });

  it("the file is ours: a hand-edit is reverted on the next pass", async () => {
    const inv = invWith();
    await inv.enforce();
    fs.writeFileSync(pluginsGi(), "!*/data.json\n# mine now\n");
    await inv.enforce();
    const body = fs.readFileSync(pluginsGi(), "utf8");
    expect(body).not.toContain("# mine now");
    expect(body).toContain("*/data.json");
  });
});

// Owner, 2026-12-02 (chapter 2, item 6): the managed files say WHEN an
// edit to our rules is undone, and say it truly. enforce() runs at the
// plugin's start and again before every Commit and every drain (Sync), so
// "on next load" told a person their edit would last until the next
// start — it lasts until the next Commit or Sync.
describe("the managed files say when an edit to our rules is undone", () => {
  const UNDONE = "# Edits to this block are undone before the next Commit or Sync.";
  for (const syncConfigDir of [true, false]) {
    it(`Sync configs ${syncConfigDir ? "on" : "off"}: every block says it, none says "load"`, async () => {
      const f = fixture(syncConfigDir);
      try {
        await f.inv.enforce();
        const root = fs.readFileSync(path.join(f.root, ".gitignore"), "utf8");
        const cd = fs.readFileSync(cdGitignore(f.root), "utf8");
        const self = fs.readFileSync(selfGitignore(f.root), "utf8");
        const count = (c: string) => c.split("\n").filter((l) => l === UNDONE).length;
        expect(count(root), "root: both blocks").toBe(2);
        expect(count(cd), "config folder: the final block").toBe(1);
        expect(self).toContain("it is rewritten whole\n# before every Commit and Sync.");
        for (const [name, c] of [["root", root], ["config folder", cd], ["own folder", self]]) {
          expect(c, name).not.toMatch(/next load|every load/);
        }
      } finally {
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    });
  }
});
