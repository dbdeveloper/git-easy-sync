// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// DOT-FILES §8.1 Крок E4 — the procedure and every crash window in it.
//
// The forward path is six steps and recovery has six cases, so the tests
// are organised by STATE rather than by function: each one seeds the disk
// as a crash would have left it, runs recovery, and asserts what came out.
// A test that only ran the happy path would say nothing about the windows
// this module exists for.

import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { Vault } from "../../mock-obsidian";
import {
  runMigrationFull,
  runMigrationResume,
  readDoneMarker,
  isMigrationDone,
  migrationReportText,
  IN_PROGRESS_MARKER_NAME,
  DONE_MARKER_NAME,
  type MigrationDeps,
  type FullRunResult,
} from "../../src/sync2/gitignore-migration";
import {
  serializeMigrationList,
  parseMigrationList,
  splitAtFinalSection,
  buildMigrationProposal,
} from "../../src/sync2/gitignore-migrate";
import {
  PLUGINS_DIR_MANAGED_LINES,
  FINAL_END,
  INVARIANTS_END,
} from "../../src/sync2/gitignore-invariants";
import { beginMarker } from "../../src/sync2/gitignore-markers";
import { MIGRATION_DEVICE_LABEL } from "../../src/sync2/conflict-siblings";
import { wipeRuntimeDir } from "../../src/sync2/reset";
import { deleteMigratedFromRemote, type RemoteCleanupClient } from "../../src/sync2/gitignore-remote-cleanup";

const INVARIANTS_BEGIN = beginMarker("invariants");
const FINAL_BEGIN = beginMarker("final");
const CONFIG_DIR = ".obsidian";
const SELF = "git-easy-sync";
const PLUGIN_DIR = `${CONFIG_DIR}/plugins/${SELF}`;
const AT = 1_700_000_000_000;
// buildSiblingFilePath's shape for this moment and the reserved label.
const PROPOSAL =
  `.gitignore.conflict-from-${MIGRATION_DEVICE_LABEL}-2023-11-14T22-13-20Z`;

// An ASSEMBLED root file — enforce() has run, which is a precondition of
// the full pass (§8.1.4 phase 2).
const ROOT = [
  INVARIANTS_BEGIN,
  ".*",
  ".*/",
  "!/.gitignore",
  INVARIANTS_END,
  "",
  "*.log",
  "",
  FINAL_BEGIN,
  "*.conflict-from-*",
  FINAL_END,
  "",
].join("\n");

let root: string;
afterEach(() => {
  if (root && fs.existsSync(root)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function setup(files: Record<string, string>): MigrationDeps {
  root = path.join(os.tmpdir(), `mig-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(path.join(root, `${PLUGIN_DIR}/.runtime`), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return {
    vault: new Vault(root) as unknown as import("obsidian").Vault,
    configDir: CONFIG_DIR,
    selfPluginId: SELF,
    dirIgnored: () => false,
    nowMs: () => AT,
  };
}

const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel: string) => fs.existsSync(path.join(root, rel));

describe("§8.1.4 the forward path", () => {
  it("🔑 migrates: proposal raised, sources renamed, markers settled", async () => {
    const deps = setup({
      ".gitignore": ROOT,
      "a/.gitignore": "build\n",
      "a/b/.gitignore": "/dist\n",
    });
    const r = await runMigrationFull(deps);

    expect(r.kind).toBe("migrated");
    expect(r.sources).toEqual(["a/.gitignore", "a/b/.gitignore"]);
    expect(r.conflictPath).toBe(PROPOSAL);

    // Sources are gone from git's and our reach, but reversibly.
    expect(exists("a/.gitignore")).toBe(false);
    expect(read("a/.gitignore.bak")).toBe("build\n");
    expect(read("a/b/.gitignore.bak")).toBe("/dist\n");

    // The proposal is wrapped in the root file's own halves, so the diff
    // editor shows one insertion in the right place.
    const proposal = read(PROPOSAL);
    expect(proposal.startsWith(INVARIANTS_BEGIN)).toBe(true);
    expect(proposal).toContain("# rules from a/.gitignore");
    expect(proposal).toContain("a/**/build");
    expect(proposal).toContain("/a/b/dist");
    expect(proposal.trimEnd().endsWith(FINAL_END)).toBe(true);

    // Step 5 then 6: done down, in-progress lifted. No staging left.
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(true);
    expect(exists(`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`)).toBe(false);
    expect(exists(`${PROPOSAL}.ges-tmp`)).toBe(false);

    // §8.1.6 — the drain needs to know what to delete remotely.
    const marker = await readDoneMarker(deps);
    expect(marker?.remotePending).toEqual(r.sources);
  });

  it("🔑 the rescued plugins/.gitignore is NOT queued for remote deletion", async () => {
    // It never travels: its own canonical content begins with
    // `/.gitignore`, which hides it. Queuing it was harmless — the tree
    // filter drops what is not on the server — but the field log showed it
    // sitting in `pending`, where a reader would reasonably wonder what it
    // was doing there.
    const deps = setup({
      ".gitignore": ROOT,
      [`${CONFIG_DIR}/plugins/.gitignore`]: "/mine.md\n",
      "a/.gitignore": "build\n",
    });
    deps.enforce = async () => {};
    const r = await runMigrationFull(deps);

    // Reported to the user…
    expect(r.sources).toContain(`${CONFIG_DIR}/plugins/.gitignore`);
    // …but not asked about on the server.
    const marker = await readDoneMarker(deps);
    expect(marker?.remotePending).toEqual(["a/.gitignore"]);
  });

  it("🔑 deeper rules land LATER in the proposal — last-match-wins", async () => {
    // Order is the whole reason the walk sorts. If `a/b` came first, its
    // rules would stop overriding `a`'s, silently.
    const deps = setup({
      ".gitignore": ROOT,
      "a/b/.gitignore": "deep\n",
      "a/.gitignore": "shallow\n",
    });
    await runMigrationFull(deps);
    const body = read(PROPOSAL);
    expect(body.indexOf("a/**/shallow")).toBeLessThan(
      body.indexOf("a/b/**/deep"),
    );
  });

  it("nothing found: marked done, no proposal, silent", async () => {
    const deps = setup({ ".gitignore": ROOT });
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("nothing-found");
    expect(r.conflictPath).toBeNull();
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(true);
    expect(exists(`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`)).toBe(false);
  });

  it("a second run is a no-op — the done marker is the gate", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "x\n" });
    await runMigrationFull(deps);
    const again = await runMigrationFull(deps);
    expect(again.kind).toBe("already-done");
  });

  it("🔑 REFUSES when the root file has no final section", async () => {
    // The proposal BECOMES the root file when accepted. Without the bottom
    // half it would drop the absolute rules — `*.conflict-from-*` among
    // them — and every sibling in the vault would become pushable. Doing
    // nothing is strictly better.
    const deps = setup({ ".gitignore": ".*\n", "a/.gitignore": "x\n" });
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("refused");
    expect(exists("a/.gitignore")).toBe(true); // untouched
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(false);
  });

  it("🔑 an INCOMPLETE walk is not marked done", async () => {
    // "A .gitignore may have been missed" and "there were none" must not
    // collapse: marking done on the first reading means never looking
    // again.
    const deps = setup({ ".gitignore": ROOT });
    deps.vault = {
      ...deps.vault,
      adapter: {
        ...deps.vault.adapter,
        list: async () => {
          throw new Error("EIO");
        },
      },
    } as unknown as import("obsidian").Vault;
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("incomplete");
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(false);
  });

  it("🔑 an incomplete walk's reason names the folder it stopped at, for the log", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "x\n", "locked/n.md": "n\n" });
    const real = deps.vault.adapter;
    deps.vault = {
      ...deps.vault,
      adapter: {
        ...real,
        list: async (dir: string) => {
          if (dir === "locked") throw new Error("EACCES");
          return real.list(dir);
        },
      },
    } as unknown as import("obsidian").Vault;
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("incomplete");
    expect(r.reason).toBe('the vault walk could not finish: the folder "locked" could not be listed');
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(false);
  });

  it("the vault's root folder unreadable is said in words, not as an empty name", async () => {
    const deps = setup({ ".gitignore": ROOT });
    deps.vault = {
      ...deps.vault,
      adapter: {
        ...deps.vault.adapter,
        list: async () => {
          throw new Error("EIO");
        },
      },
    } as unknown as import("obsidian").Vault;
    const r = await runMigrationFull(deps);
    expect(r.reason).toBe("the vault walk could not finish: the vault's root folder could not be listed");
  });

  it("🔑 an existing .bak is never overwritten — .bak2 is used", async () => {
    // A previous migration's backup plus a newly created `.gitignore` in
    // the same folder. POSIX rename would clobber the old backup silently;
    // Capacitor would throw. Neither is acceptable.
    const deps = setup({
      ".gitignore": ROOT,
      "a/.gitignore": "new\n",
      "a/.gitignore.bak": "older backup\n",
    });
    await runMigrationFull(deps);
    expect(read("a/.gitignore.bak")).toBe("older backup\n");
    expect(read("a/.gitignore.bak2")).toBe("new\n");
  });

  it("whitelisted files are left alone; plugins/.gitignore is taken", async () => {
    const deps = setup({
      ".gitignore": ROOT,
      [`${CONFIG_DIR}/.gitignore`]: "keep\n",
      [`${CONFIG_DIR}/plugins/.gitignore`]: "moved\n",
    });
    const r = await runMigrationFull(deps);
    expect(r.sources).toEqual([`${CONFIG_DIR}/plugins/.gitignore`]);
    expect(exists(`${CONFIG_DIR}/.gitignore`)).toBe(true);
    expect(exists(`${CONFIG_DIR}/plugins/.gitignore`)).toBe(false);
  });

  it("🔑 FIELD BUG: a user rule in plugins/.gitignore survives enforce()", async () => {
    // Field report 2026-09-28: a rule added to that file was silently
    // replaced by our template — no .bak, no mention in the modal.
    //
    // The cause was ORDER, not detection: main.ts called enforce() before
    // the migration, and enforce rewrites that file WHOLE ("no user
    // content here to preserve"), so the walk arrived after the evidence
    // was gone. The migration now calls enforce ITSELF, after the rescue.
    //
    // This test seeds the exact shape by supplying an `enforce` that does
    // what the real one does to this file: overwrite it with the template.
    let enforceCalls = 0;
    const deps = setup({
      ".gitignore": ROOT,
      [`${CONFIG_DIR}/plugins/.gitignore`]: [
        ...PLUGINS_DIR_MANAGED_LINES.slice(0, 4),
        "/github-easy-sync/test.md",
      ].join("\n"),
    });
    deps.enforce = async () => {
      enforceCalls++;
      fs.writeFileSync(
        path.join(root, `${CONFIG_DIR}/plugins/.gitignore`),
        PLUGINS_DIR_MANAGED_LINES.slice(0, 4).join("\n") + "\n",
      );
    };

    const r = await runMigrationFull(deps);

    expect(enforceCalls).toBe(1);
    expect(r.kind).toBe("migrated");
    expect(r.sources).toContain(`${CONFIG_DIR}/plugins/.gitignore`);
    // 1. the rule reached the proposal
    expect(read(PROPOSAL)).toContain("github-easy-sync/test.md");
    // 2. the ORIGINAL is in the .bak — not the template
    expect(read(`${CONFIG_DIR}/plugins/.gitignore.bak`)).toContain(
      "/github-easy-sync/test.md",
    );
    // 3. our template took its place, live
    const live = read(`${CONFIG_DIR}/plugins/.gitignore`);
    expect(live).toContain("Managed file");
    expect(live).not.toContain("github-easy-sync/test.md");
  });

  it("🔑 …and an UNCHANGED plugins/.gitignore is dropped from the process", async () => {
    // The other half of the owner's rule: identical to our template →
    // out of the process entirely. No .bak, no proposal entry, and the
    // file left exactly where enforce put it.
    const deps = setup({
      ".gitignore": ROOT,
      [`${CONFIG_DIR}/plugins/.gitignore`]: PLUGINS_DIR_MANAGED_LINES.slice(
        0,
        4,
      ).join("\n"),
    });
    deps.enforce = async () => {};
    const r = await runMigrationFull(deps);

    expect(r.kind).toBe("nothing-found");
    expect(exists(`${CONFIG_DIR}/plugins/.gitignore`)).toBe(true);
    expect(exists(`${CONFIG_DIR}/plugins/.gitignore.bak`)).toBe(false);
  });

  it("🔑 the rescue happens BEFORE enforce, not after", async () => {
    // The ordering itself, pinned: if enforce ran first the file it saw
    // would already be the template. Asserted by recording what was on
    // disk at the moment enforce was called.
    let seenAtEnforce: string | null = null;
    const deps = setup({
      ".gitignore": ROOT,
      [`${CONFIG_DIR}/plugins/.gitignore`]: "/mine.md\n",
    });
    deps.enforce = async () => {
      const p = path.join(root, `${CONFIG_DIR}/plugins/.gitignore`);
      seenAtEnforce = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    };
    await runMigrationFull(deps);
    // Already moved aside by the time enforce ran — which is why enforce
    // recreating it is harmless.
    expect(seenAtEnforce).toBeNull();
    expect(read(`${CONFIG_DIR}/plugins/.gitignore.bak`)).toBe("/mine.md\n");
  });

  it("🔑 OUR OWN template in plugins/.gitignore is not migrated, and the file is not renamed", async () => {
    // Field report 2026-09-28: the whole managed file was hoisted into
    // the proposal. Not a leak — measured against git, the deeper
    // per-device file still speaks last so the data.json toggle held —
    // but it duplicated our rules into the SHARED root file and showed
    // the user lines they cannot judge.
    //
    // The file must also stay PUT: enforce() owns it and recreates it on
    // the next pass, so renaming it would be churn plus a stray `.bak`.
    const deps = setup({
      ".gitignore": ROOT,
      [`${CONFIG_DIR}/plugins/.gitignore`]: PLUGINS_DIR_MANAGED_LINES.slice(
        0,
        4,
      ).join("\n"),
    });
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("nothing-found");
    expect(r.sources).toEqual([]);
    expect(exists(`${CONFIG_DIR}/plugins/.gitignore`)).toBe(true);
    expect(exists(`${CONFIG_DIR}/plugins/.gitignore.bak`)).toBe(false);
  });

  it("🔑 …but USER content in that same file still travels", async () => {
    // The half that makes the filter a filter rather than a skip: the
    // file is in scope precisely because enforce() would destroy anything
    // a user put there.
    const deps = setup({
      ".gitignore": ROOT,
      [`${CONFIG_DIR}/plugins/.gitignore`]: [
        ...PLUGINS_DIR_MANAGED_LINES.slice(0, 4),
        "my-own-rule",
      ].join("\n"),
    });
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("migrated");
    const body = read(PROPOSAL);
    expect(body).toContain("my-own-rule");
    // Ours is gone from the proposal — including BOTH toggle spellings.
    expect(body).not.toContain("data.json");
    expect(body).not.toContain("Managed file");
  });

  it("a nested file with no rules is left in place, not renamed", async () => {
    // Renaming is the destructive half; doing it for a file whose rules
    // we did not take buys nothing.
    const deps = setup({
      ".gitignore": ROOT,
      "a/.gitignore": "# just a comment\n",
      "b/.gitignore": "real\n",
    });
    const r = await runMigrationFull(deps);
    expect(r.sources).toEqual(["b/.gitignore"]);
    expect(exists("a/.gitignore")).toBe(true);
    expect(exists("b/.gitignore.bak")).toBe(true);
  });
});

describe("§8.1.4 recovery — one test per crash window", () => {
  // Seed the disk exactly as a crash at each point would have left it.
  const seedAfterStep1 = () =>
    setup({
      ".gitignore": ROOT,
      "a/.gitignore": "build\n",
      [`${PROPOSAL}.ges-tmp`]: "staged bytes\n",
    });

  const seedAfterStep2 = (list = "a/.gitignore\n1\n") =>
    setup({
      ".gitignore": ROOT,
      "a/.gitignore": "build\n",
      [`${PROPOSAL}.ges-tmp`]: "staged bytes\n",
      [`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`]: list,
    });

  it("case 1 — done marker present, in-progress left behind → step 6 finishes", async () => {
    const deps = setup({
      ".gitignore": ROOT,
      [`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`]: "a/.gitignore\n1\n",
      [`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`]: "{}",
    });
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("already-done");
    expect(exists(`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`)).toBe(false);
  });

  it("🔑 case 2 — staging but NO marker: resume must not touch anything", async () => {
    // The sweep performs exactly the deletion this state wants, and the
    // full run then starts fresh. Acting here would duplicate it, and
    // acting on an unverified staging file is how a half-built proposal
    // becomes the root file.
    const deps = seedAfterStep1();
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("already-done");
    expect(exists(`${PROPOSAL}.ges-tmp`)).toBe(true);
    expect(exists("a/.gitignore")).toBe(true);
  });

  it("🔑 case 3/4 — marker complete + staging intact → the run finishes", async () => {
    const deps = seedAfterStep2();
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("resumed");
    expect(r.conflictPath).toBe(PROPOSAL);
    expect(read(PROPOSAL)).toBe("staged bytes\n");
    expect(read("a/.gitignore.bak")).toBe("build\n");
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(true);
    expect(exists(`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`)).toBe(false);
  });

  it("case 4 — sources ALREADY renamed: step 3 is idempotent, not repeated", async () => {
    // Cases 3 and 4 deliberately share one action; this is why they can.
    const deps = setup({
      ".gitignore": ROOT,
      "a/.gitignore.bak": "build\n",
      [`${PROPOSAL}.ges-tmp`]: "staged bytes\n",
      [`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`]: "a/.gitignore\n1\n",
    });
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("resumed");
    // No second backup invented for a file that was already moved.
    expect(exists("a/.gitignore.bak2")).toBe(false);
  });

  it("🔑 a TORN marker is discarded, never read as an empty list", async () => {
    // The difference between the two readings is everything: one re-scans,
    // the other marks a migration done having moved nothing.
    const deps = seedAfterStep2("a/.gitignore\nb/.gitignore\n5\n");
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("already-done");
    expect(exists(`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`)).toBe(false);
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(false);
    expect(exists("a/.gitignore")).toBe(true); // nothing renamed
  });

  it("case 3 with a `0` marker — nothing was staged, so only 5 and 6 remain", async () => {
    const deps = setup({
      ".gitignore": ROOT,
      [`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`]: "0\n",
    });
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("resumed");
    expect(r.sources).toEqual([]);
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(true);
  });

  it("case 5 — proposal already renamed, marker still down → finish", async () => {
    const deps = setup({
      ".gitignore": ROOT,
      [PROPOSAL]: "already renamed\n",
      "a/.gitignore.bak": "build\n",
      [`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`]: "a/.gitignore\n1\n",
    });
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("resumed");
    expect(r.conflictPath).toBe(PROPOSAL);
    expect(read(PROPOSAL)).toBe("already renamed\n");
  });

  it("🔑 STALLED is reported, not papered over", async () => {
    // Sources renamed, staging gone. Unreachable while resume precedes the
    // sweep — but if it ever happens this run cannot finish: the marker is
    // KEPT and the state named, and the next full run offers the rules
    // again from the `.bak` files (the STALL test further down).
    const errors: string[] = [];
    const deps = setup({
      ".gitignore": ROOT,
      "a/.gitignore.bak": "build\n",
      [`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`]: "a/.gitignore\n1\n",
    });
    deps.logger = {
      info: () => {},
      warn: () => {},
      error: (m) => errors.push(m),
    };
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("stalled");
    expect(r.sources).toEqual(["a/.gitignore"]);
    // The log says what happens next (owner, 2026-12-09) — not "restore by
    // hand", which was false once the next full run re-reads the `.bak`.
    expect(errors).toEqual([
      "gitignore migration: an earlier run stopped before its proposal was saved — the next check offers its rules again",
    ]);
    // Kept deliberately: a forgotten stall is a silent one.
    expect(exists(`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`)).toBe(true);
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(false);
  });

  it("🔑 a crash BETWEEN steps 5 and 6 leaves BOTH markers, never neither", async () => {
    // Found by mutation probe, 2026-09-27: reversing finish()'s two
    // writes passed every other test in this file, and the order is
    // load-bearing. With NEITHER marker on disk the next run re-scans,
    // sees no live nested `.gitignore` (they are already `*.bak`), and
    // records `sources: []` — so `remotePending` comes out EMPTY and
    // §8.1.6 never deletes them from the remote. The divergence §8.1
    // exists to remove would persist forever, silently.
    //
    // Writing `done` FIRST makes the only reachable in-between state
    // "both present", which recovery case 1 resolves by finishing step 6.
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "build\n" });
    const realRemove = deps.vault.adapter.remove.bind(deps.vault.adapter);
    deps.vault = {
      ...deps.vault,
      adapter: {
        ...deps.vault.adapter,
        remove: async (p: string) => {
          if (p.endsWith(IN_PROGRESS_MARKER_NAME)) throw new Error("crash");
          return realRemove(p);
        },
      },
    } as unknown as import("obsidian").Vault;

    await expect(runMigrationFull(deps)).rejects.toThrow("crash");
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(true);
    expect(exists(`${PLUGIN_DIR}/${IN_PROGRESS_MARKER_NAME}`)).toBe(true);

    // …and the state is benign: case 1 completes it, with the source list
    // intact so the remote deletion still has its work.
    const marker = await readDoneMarker(deps);
    expect(marker?.remotePending).toEqual(["a/.gitignore"]);
  });

  it("no marker at all — resume is a no-op", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "x\n" });
    const r = await runMigrationResume(deps);
    expect(r.kind).toBe("already-done");
    expect(exists("a/.gitignore")).toBe(true);
  });
});

describe("the marker format is provably complete or discarded", () => {
  it("round-trips a list and an empty list", () => {
    expect(parseMigrationList(serializeMigrationList(["a", "b"]))).toEqual([
      "a",
      "b",
    ]);
    expect(parseMigrationList(serializeMigrationList([]))).toEqual([]);
  });

  it("🔑 rejects every shape that is not provably complete", () => {
    // Each of these is a torn write, and each must read as "discard",
    // never as "empty" — the reading is what separates re-scanning from
    // marking a migration done having moved nothing.
    expect(parseMigrationList("")).toBeNull(); // nothing written
    expect(parseMigrationList("a/.gitignore\n")).toBeNull(); // no count
    expect(parseMigrationList("a\nb\n3\n")).toBeNull(); // count too high
    expect(parseMigrationList("a\nb\n1\n")).toBeNull(); // count too low
    expect(parseMigrationList("a\n\nb\n3\n")).toBeNull(); // hole in the list
    expect(parseMigrationList("a\nnotanumber\n")).toBeNull();
  });
});

describe("§8.1.3 the proposal's shape", () => {
  it("splits at the final marker, and refuses when it is absent", () => {
    const split = splitAtFinalSection(ROOT);
    expect(split?.top).toContain("*.log");
    expect(split?.top).not.toContain(FINAL_BEGIN);
    expect(split?.bottom.startsWith(FINAL_BEGIN)).toBe(true);
    expect(splitAtFinalSection(".*\n")).toBeNull();
  });

  it("🔑 the rules land BETWEEN the halves, both kept verbatim", () => {
    // That placement is the trick: because both ends are the root file
    // itself, the diff editor shows one insertion after the user's rules
    // and before the absolute ones.
    const split = splitAtFinalSection(ROOT);
    if (!split) throw new Error("fixture must split");
    const out = buildMigrationProposal(split, [["# rules from a", "a/**/x"]]);
    expect(out.indexOf("*.log")).toBeLessThan(out.indexOf("a/**/x"));
    expect(out.indexOf("a/**/x")).toBeLessThan(out.indexOf(FINAL_BEGIN));
  });

  it("with no rules the halves rejoin unchanged", () => {
    const split = splitAtFinalSection(ROOT);
    if (!split) throw new Error("fixture must split");
    expect(buildMigrationProposal(split, [[]])).toBe(ROOT);
  });
});

describe("§8.1.5 what the Settings button reports", () => {
  // An `incomplete` result always carries where its walk stopped.
  const r = (
    kind: FullRunResult["kind"],
    sources: string[] = [],
    conflictPath: string | null = null,
  ): FullRunResult =>
    kind === "incomplete"
      ? { kind, sources, conflictPath, stopped: { folder: "Notes", more: 0 } }
      : { kind, sources, conflictPath };

  it("🔑 nothing found AND nothing open → reassurance, not silence", async () => {
    // A button that says nothing reads as broken, which is why the owner
    // asked for this case explicitly.
    const out = migrationReportText(r("nothing-found"), null);
    expect(out.title).toContain("No problems");
    expect(out.resolvePath).toBeNull();
  });

  it("🔑 nothing found but a proposal STILL open → reminds, with a way in", async () => {
    // The reason the button matters beyond the first run: it is the only
    // surface that reports this, since the badge counts tracked only.
    const out = migrationReportText(r("nothing-found"), "prop");
    expect(out.title).toContain("still open");
    expect(out.resolvePath).toBe("prop");
  });

  it("migrated → says what moved and that sync is paused", async () => {
    const out = migrationReportText(r("migrated", ["a/.gitignore"], "prop"), null);
    expect(out.body).toContain("1 .gitignore file");
    expect(out.body).toContain(".bak");
    expect(out.body).toContain("paused");
    expect(out.resolvePath).toBe("prop");
  });

  it("the failure kinds say what to do, and offer no resolve link", async () => {
    // Each of these means "nothing changed"; offering a Resolve button
    // would point at nothing.
    for (const kind of ["incomplete", "refused"] as const) {
      const out = migrationReportText(r(kind, ["a/.gitignore"]), null);
      expect(out.resolvePath, kind).toBeNull();
      expect(out.body.length, kind).toBeGreaterThan(40);
    }
  });

  // Owner, 2026-12-09: the window names the folder, so the person can find
  // what keeps the check from finishing, and says the check is not done
  // and comes back by itself — "try again" misled when the cause stays.
  describe("an unfinished check names the folder it stopped at", () => {
    const tail =
      ", so a .gitignore file may have been missed. " +
      "The check is not marked as done and runs again before each sync.";

    it("🔑 one folder", () => {
      const out = migrationReportText({ ...r("incomplete"), stopped: { folder: "Notes", more: 0 } }, null);
      expect(out.title).toBe("Could not check the whole vault");
      expect(out.body).toBe(`Could not check the folder "Notes"${tail}`);
    });

    it("several folders: the first one, and how many more", () => {
      const out = migrationReportText({ ...r("incomplete"), stopped: { folder: "a/b", more: 2 } }, null);
      expect(out.body).toBe(`Could not check the folder "a/b" (and 2 more)${tail}`);
    });

    it("the vault's root folder is said in words", () => {
      const out = migrationReportText({ ...r("incomplete"), stopped: { folder: "", more: 0 } }, null);
      expect(out.body).toBe(`Could not check the vault's root folder${tail}`);
    });

    it("🔑 the walk's own stop reaches the window: a real run, not a hand-built result", async () => {
      const deps = setup({ ".gitignore": ROOT, "locked/n.md": "n\n" });
      const real = deps.vault.adapter;
      deps.vault = {
        ...deps.vault,
        adapter: {
          ...real,
          list: async (dir: string) => {
            if (dir === "locked") throw new Error("EACCES");
            return real.list(dir);
          },
        },
      } as unknown as import("obsidian").Vault;
      const out = migrationReportText(await runMigrationFull(deps), null);
      expect(out.body).toBe(`Could not check the folder "locked"${tail}`);
    });
  });
});

describe("§8.1.6 remotePending accumulates across runs", () => {
  it("🔑 a manual re-run MERGES the pending list instead of replacing it", async () => {
    // A forced run can land before the drain that consumes the previous
    // list. Replacing it would silently drop those paths, and the nested
    // `.gitignore` files would stay on the remote forever — the one thing
    // the deletion step exists to prevent.
    const deps = setup({
      ".gitignore": ROOT,
      "a/.gitignore": "one\n",
    });
    await runMigrationFull(deps);
    // A second source appears, and the user presses the button.
    fs.mkdirSync(path.join(root, "b"), { recursive: true });
    fs.writeFileSync(path.join(root, "b/.gitignore"), "two\n");
    await runMigrationFull(deps, { force: true });

    const marker = await readDoneMarker(deps);
    expect(marker?.remotePending?.sort()).toEqual([
      "a/.gitignore",
      "b/.gitignore",
    ]);
  });

  it("force is what lets the button work at all", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "x\n" });
    await runMigrationFull(deps);
    expect((await runMigrationFull(deps)).kind).toBe("already-done");
    fs.writeFileSync(path.join(root, "a/.gitignore"), "again\n");
    expect((await runMigrationFull(deps, { force: true })).kind).toBe(
      "migrated",
    );
  });
});

describe("the done marker has one name", () => {
  it("a file under any other name is not a finished analysis", async () => {
    // No legacy names (owner): only `.gitignore-migration-done` decides.
    const deps = setup({
      ".gitignore": ROOT,
      [`${PLUGIN_DIR}/.runtime/gitignore-migration-done.json`]: JSON.stringify({
        migratedAt: 1,
        sources: [],
        remotePending: ["a/.gitignore"],
      }),
    });
    expect(await isMigrationDone(deps)).toBe(false);
    expect(await readDoneMarker(deps)).toBeNull();
    expect(exists(`${PLUGIN_DIR}/.runtime/${DONE_MARKER_NAME}`)).toBe(false);
  });
});

// Rules moved into a `.bak` are OWED to the person until a named proposal
// carries them (owner, 2026-12-08). Every rename into `.bak` is recorded
// first; a run that stops before its proposal has a name — refused, an
// unfinished walk, a throw, a power loss, a staged proposal that vanished
// — leaves the record, and the next run that gets that far offers them.
describe("rules set aside in a .bak are offered by the next run that finishes", () => {
  const PLUGINS = `${CONFIG_DIR}/plugins/.gitignore`;
  const TEMPLATE = PLUGINS_DIR_MANAGED_LINES.slice(0, 4).join("\n") + "\n";
  const USER_PLUGINS = [...PLUGINS_DIR_MANAGED_LINES.slice(0, 4), "/foo/secret.json"].join("\n");
  const RULE = "/.obsidian/plugins/foo/secret.json";
  const count = (text: string, needle: string) => text.split(needle).length - 1;

  // enforce() as the real one treats this file: the template, whole.
  const withEnforce = (deps: MigrationDeps) => {
    deps.enforce = async () => {
      fs.writeFileSync(path.join(root, PLUGINS), TEMPLATE);
    };
    return deps;
  };
  const wrapAdapter = (deps: MigrationDeps, over: Record<string, unknown>) => {
    deps.vault = {
      ...deps.vault,
      adapter: { ...deps.vault.adapter, ...over },
    } as unknown as import("obsidian").Vault;
  };

  it("🔑 rescued, then REFUSED → the next run that finishes offers the rules; a third offers nothing", async () => {
    const deps = withEnforce(setup({ ".gitignore": "*.log\n", [PLUGINS]: USER_PLUGINS }));
    expect((await runMigrationFull(deps)).kind).toBe("refused");
    expect(read(`${PLUGINS}.bak`)).toContain("/foo/secret.json");

    fs.writeFileSync(path.join(root, ".gitignore"), ROOT);
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("migrated");
    expect(r.sources).toEqual([PLUGINS]);
    expect(count(read(PROPOSAL), RULE)).toBe(1);

    fs.rmSync(path.join(root, PROPOSAL)); // the person resolved it
    const again = await runMigrationFull(deps, { force: true });
    expect(again.kind).toBe("nothing-found");
  });

  it("🔑 rescued, then the walk could not finish → the next run that finishes offers the rules", async () => {
    const deps = withEnforce(setup({ ".gitignore": ROOT, [PLUGINS]: USER_PLUGINS, "locked/n.md": "n\n" }));
    const real = deps.vault.adapter;
    let locked = true;
    wrapAdapter(deps, {
      list: async (dir: string) => {
        if (locked && dir === "locked") throw new Error("EACCES");
        return real.list(dir);
      },
    });
    expect((await runMigrationFull(deps)).kind).toBe("incomplete");
    expect(await isMigrationDone(deps)).toBe(false);
    locked = false;
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("migrated");
    expect(count(read(PROPOSAL), RULE)).toBe(1);
  });

  it("🔑 rescued, then the run threw → the next run offers the rules", async () => {
    const deps = withEnforce(setup({ ".gitignore": ROOT, [PLUGINS]: USER_PLUGINS, "a/n.md": "n\n" }));
    let fail = true;
    deps.dirIgnored = () => {
      if (fail) throw new Error("matcher broke");
      return false;
    };
    await expect(runMigrationFull(deps)).rejects.toThrow("matcher broke");
    fail = false;
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("migrated");
    expect(count(read(PROPOSAL), RULE)).toBe(1);
  });

  it("🔑 a STALL (staged proposal gone after the renames) is not forgotten by the next full run", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "build\n" });
    const real = deps.vault.adapter;
    let powerLoss = true;
    wrapAdapter(deps, {
      rename: async (from: string, to: string) => {
        if (powerLoss && from.endsWith(".ges-tmp")) throw new Error("power loss");
        return real.rename(from, to);
      },
    });
    await expect(runMigrationFull(deps)).rejects.toThrow("power loss");
    powerLoss = false;
    expect(read("a/.gitignore.bak")).toBe("build\n");
    fs.rmSync(path.join(root, `${PROPOSAL}.ges-tmp`)); // the staged proposal vanished

    expect((await runMigrationResume(deps)).kind).toBe("stalled");
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("migrated");
    expect(count(read(PROPOSAL), "a/**/build")).toBe(1);
    expect((await readDoneMarker(deps))?.remotePending).toEqual(["a/.gitignore"]);
  });

  it("🔑 a throw while renaming the sources, then another run in the same session → every renamed file's rules are offered", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "build\n", "b/.gitignore": "dist\n" });
    const real = deps.vault.adapter;
    let fail = true;
    wrapAdapter(deps, {
      rename: async (from: string, to: string) => {
        if (fail && from === "b/.gitignore") throw new Error("disk full");
        return real.rename(from, to);
      },
    });
    await expect(runMigrationFull(deps)).rejects.toThrow("disk full");
    expect(exists("a/.gitignore.bak")).toBe(true);
    fail = false;
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("migrated");
    const text = read(PROPOSAL);
    expect(count(text, "a/**/build")).toBe(1);
    expect(count(text, "b/**/dist")).toBe(1);
    expect(((await readDoneMarker(deps))?.remotePending ?? []).sort()).toEqual(["a/.gitignore", "b/.gitignore"]);
  });

  it("a set-aside file that is gone is dropped with a log line, and the run ends done", async () => {
    const deps = withEnforce(setup({ ".gitignore": "*.log\n", [PLUGINS]: USER_PLUGINS }));
    expect((await runMigrationFull(deps)).kind).toBe("refused");
    fs.rmSync(path.join(root, `${PLUGINS}.bak`)); // the person deleted it
    fs.writeFileSync(path.join(root, ".gitignore"), ROOT);
    const warns: Array<[string, unknown]> = [];
    deps.logger = { info: () => {}, warn: (m, d) => void warns.push([m, d]), error: () => {} };
    const r = await runMigrationFull(deps);
    expect(r.kind).toBe("nothing-found");
    expect(warns).toEqual([
      ["gitignore migration: a file set aside is gone, its rules cannot be offered", { bak: `${PLUGINS}.bak` }],
    ]);
    expect(await isMigrationDone(deps)).toBe(true);
  });

  it("🔑 Check now on a finished device: rescued, walk unfinished → not done, so an automatic run offers the rules", async () => {
    const deps = withEnforce(setup({ ".gitignore": ROOT, "locked/n.md": "n\n" }));
    expect((await runMigrationFull(deps)).kind).toBe("nothing-found");
    expect(await isMigrationDone(deps)).toBe(true);

    fs.writeFileSync(path.join(root, PLUGINS), USER_PLUGINS); // the person adds a rule later
    const real = deps.vault.adapter;
    let locked = true;
    wrapAdapter(deps, {
      list: async (dir: string) => {
        if (locked && dir === "locked") throw new Error("EACCES");
        return real.list(dir);
      },
    });
    expect((await runMigrationFull(deps, { force: true })).kind).toBe("incomplete");
    expect(await isMigrationDone(deps)).toBe(false);
    locked = false;
    const r = await runMigrationFull(deps); // automatic: no force
    expect(r.kind).toBe("migrated");
    expect(count(read(PROPOSAL), RULE)).toBe(1);
  });

  describe("a power loss after each new write: one proposal, each rule once", () => {
    it("after the record, before the rescue's rename", async () => {
      const deps = withEnforce(setup({ ".gitignore": ROOT, [PLUGINS]: USER_PLUGINS }));
      const real = deps.vault.adapter;
      let powerLoss = true;
      wrapAdapter(deps, {
        rename: async (from: string, to: string) => {
          if (powerLoss && from === PLUGINS) throw new Error("power loss");
          return real.rename(from, to);
        },
      });
      await expect(runMigrationFull(deps)).rejects.toThrow("power loss");
      powerLoss = false;
      expect(read(PLUGINS)).toBe(USER_PLUGINS); // nothing moved yet
      expect((await runMigrationResume(deps)).kind).toBe("already-done");
      const r = await runMigrationFull(deps);
      expect(r.kind).toBe("migrated");
      expect(count(read(PROPOSAL), RULE)).toBe(1);
      expect(exists(`${PLUGINS}.bak2`)).toBe(false);
    });

    it("after the record, before a source's rename → the resume finishes; a later run offers nothing again", async () => {
      const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "build\n" });
      const real = deps.vault.adapter;
      let powerLoss = true;
      wrapAdapter(deps, {
        rename: async (from: string, to: string) => {
          if (powerLoss && from === "a/.gitignore") throw new Error("power loss");
          return real.rename(from, to);
        },
      });
      await expect(runMigrationFull(deps)).rejects.toThrow("power loss");
      powerLoss = false;
      expect((await runMigrationResume(deps)).kind).toBe("resumed");
      expect(count(read(PROPOSAL), "a/**/build")).toBe(1);
      expect(await isMigrationDone(deps)).toBe(true);
      fs.rmSync(path.join(root, PROPOSAL));
      expect((await runMigrationFull(deps, { force: true })).kind).toBe("nothing-found");
    });

    it("in the finish, before the done marker → the resume finishes; the rules are not offered twice", async () => {
      const deps = withEnforce(setup({ ".gitignore": ROOT, [PLUGINS]: USER_PLUGINS }));
      const real = deps.vault.adapter;
      let powerLoss = true;
      wrapAdapter(deps, {
        write: async (p: string, data: string) => {
          if (powerLoss && p.endsWith(DONE_MARKER_NAME)) throw new Error("power loss");
          return real.write(p, data);
        },
      });
      await expect(runMigrationFull(deps)).rejects.toThrow("power loss");
      powerLoss = false;
      expect((await runMigrationResume(deps)).kind).toBe("resumed");
      expect(await isMigrationDone(deps)).toBe(true);
      fs.rmSync(path.join(root, PROPOSAL));
      expect((await runMigrationFull(deps, { force: true })).kind).toBe("nothing-found");
    });
  });
});

// The list of what to remove from GitHub lives in `.runtime/`, which a
// Reset wipes. The files the collection moved aside are still on disk as
// `<dir>/.gitignore.bak*`, so every run that finishes rebuilds the list
// from them: a `.bak` whose `<dir>/.gitignore` is gone here puts that
// path on the list. Only GitHub's copy is then removed, and only if it
// is there (deleteMigratedFromRemote reads the tree first).
describe("the GitHub-removal list is rebuilt from the .bak files after a Reset", () => {
  const cleanupClient = (treePaths: string[]) => {
    const pushes: Array<Array<{ path: string; sha: string | null }>> = [];
    const client: RemoteCleanupClient = {
      getBranchHeadSha: async () => "head",
      getCommit: async () => ({ tree: { sha: "tree" } }),
      getRepoTree: async () => ({ files: treePaths.map((p) => ({ path: p })), truncated: false }),
      pushCommitToBranch: async (args) => {
        pushes.push(args.entries);
        return { sha: "new" };
      },
    };
    return { client, pushes };
  };
  const pending = async (deps: MigrationDeps) => (await readDoneMarker(deps))?.remotePending ?? [];

  it("🔑 collection → Reset → a new run → the Sync removes the old file from GitHub", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "*.tmp\n", "a/b/.gitignore": "x/\n" });
    expect((await runMigrationFull(deps)).kind).toBe("migrated");
    expect(exists("a/.gitignore.bak")).toBe(true);

    await wipeRuntimeDir(deps.vault, SELF); // what Reset does, before any Sync removed them
    expect(await readDoneMarker(deps)).toBe(null);

    expect((await runMigrationFull(deps)).kind).toBe("nothing-found");
    expect((await pending(deps)).sort()).toEqual(["a/.gitignore", "a/b/.gitignore"]);

    const { client, pushes } = cleanupClient(["a/.gitignore", "a/b/.gitignore", "note.md"]);
    const r = await deleteMigratedFromRemote({ migration: deps, client, branch: "main", deviceLabel: "Mac" });
    expect(r.outcome).toBe("deleted");
    expect(pushes).toEqual([[{ path: "a/.gitignore", sha: null }, { path: "a/b/.gitignore", sha: null }]]);
  });

  it("`.bak2` counts the same; a path already gone from GitHub is cleared without a push", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore.bak2": "*.tmp\n" });
    expect((await runMigrationFull(deps)).kind).toBe("nothing-found");
    expect(await pending(deps)).toEqual(["a/.gitignore"]);
    const { client, pushes } = cleanupClient(["note.md"]);
    expect((await deleteMigratedFromRemote({ migration: deps, client, branch: "main", deviceLabel: "Mac" })).outcome)
      .toBe("nothing-on-remote");
    expect(pushes).toEqual([]);
  });

  it("🔑 the managed files and a plugin's own folder are never put on the list", async () => {
    const deps = setup({
      ".gitignore": ROOT,
      ".gitignore.bak": "x\n",
      [`${CONFIG_DIR}/.gitignore.bak`]: "x\n",
      [`${CONFIG_DIR}/plugins/.gitignore.bak`]: "x\n",
      [`${PLUGIN_DIR}/.gitignore.bak`]: "x\n",
      [`${CONFIG_DIR}/plugins/foo/.gitignore.bak`]: "x\n",
    });
    expect((await runMigrationFull(deps)).kind).toBe("nothing-found");
    expect(await pending(deps)).toEqual([]);
  });

  it("a `.bak` next to a `.gitignore` that is there puts nothing on the list", async () => {
    // `a/.gitignore` is empty: no rule to move, so it stays
    // where it is, and it is not removed from GitHub.
    const deps = setup({ ".gitignore": ROOT, "a/.gitignore": "", "a/.gitignore.bak": "*.tmp\n" });
    expect((await runMigrationFull(deps)).kind).toBe("nothing-found");
    expect(exists("a/.gitignore")).toBe(true);
    expect(await pending(deps)).toEqual([]);
  });

  it("only a name git would read is a source: `my.gitignore.bak` and `.gitignore.bak.old` are not", async () => {
    const deps = setup({ ".gitignore": ROOT, "a/my.gitignore.bak": "x\n", "a/.gitignore.bak.old": "x\n" });
    expect((await runMigrationFull(deps)).kind).toBe("nothing-found");
    expect(await pending(deps)).toEqual([]);
  });
});
