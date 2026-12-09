// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// GI ↔ real git parity.
//
// Every other GI test asserts our model against our own expectations,
// which cannot catch a shared misconception. This one feeds the same
// fixture to `GI.ignored()` and to the `git` binary and demands the same
// answer. git is the only oracle here that is not us.
//
// Method: `git init` + `git add -A` + `git diff --cached --name-only`.
// ⚠️ NOT `git check-ignore -v` — it prints the LAST rule that matched
// even when that rule is a negation, so its output reads backwards. Only
// the index tells the truth. (Learned the hard way, 2026-08-31.)
//
// The fixtures below are the ones that motivated no-descent
// (SYNC2-DOT-FILES-REFACTOR §10 probe 5) plus the multi-level cases that
// predate it, so parity is asserted where we merely BELIEVED we agreed.

import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import GI, { whitelistedGitignoreDirs } from "../src/gi";
import { translateFile } from "../src/sync2/gitignore-migrate";

function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) {
    try {
      fs.rmSync(r, { recursive: true, force: true });
    } catch {}
  }
});

// Build the fixture on disk, ask git what it would track, ask GI about
// every file, and return both verdict sets keyed by path.
function bothVerdicts(files: Record<string, string>): {
  git: Map<string, boolean>;
  gi: Map<string, boolean>;
} {
  const root = path.join(
    os.tmpdir(),
    `gi-parity-${crypto.randomBytes(4).toString("hex")}`,
  );
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const run = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" });
  run(["init", "-q", "."]);
  run(["config", "core.quotepath", "false"]);
  run(["add", "-A"]);
  const staged = new Set(
    run(["diff", "--cached", "--name-only"])
      .split("\n")
      .filter((s) => s.length > 0),
  );

  // The shipped D5 whitelist — the matcher the plugin actually runs.
  const gi = new GI(root, undefined, whitelistedGitignoreDirs(".obsidian"));
  const gitMap = new Map<string, boolean>();
  const giMap = new Map<string, boolean>();
  for (const rel of Object.keys(files)) {
    gitMap.set(rel, !staged.has(rel)); // ignored == not tracked
    giMap.set(rel, gi.ignored(rel));
  }
  return { git: gitMap, gi: giMap };
}

function expectParity(files: Record<string, string>): void {
  const { git, gi } = bothVerdicts(files);
  // Compare as objects so a mismatch prints the whole picture, not just
  // the first differing path.
  expect(Object.fromEntries(gi)).toEqual(Object.fromEntries(git));
}

// D5 makes us DIVERGE from git on purpose (DOT-FILES §3.4): a
// `.gitignore` outside the three whitelisted locations is not read at
// all, while git reads every level. Such cases cannot be parity
// assertions any more — but deleting them would leave the divergence
// unwatched, and they are the only tests that would notice git changing
// behaviour underneath it. So both verdicts are stated explicitly.
function expectDivergence(
  files: Record<string, string>,
  expectations: Record<string, { git: boolean; gi: boolean }>,
): void {
  const { git, gi } = bothVerdicts(files);
  for (const [p, want] of Object.entries(expectations)) {
    expect(git.get(p), `git verdict for ${p}`).toBe(want.git);
    expect(gi.get(p), `our verdict for ${p}`).toBe(want.gi);
  }
}

const SELF_ALLOWLIST = "*\n!main.js\n!manifest.json\n!styles.css\n!.gitignore\n";

describe.skipIf(!gitAvailable())("GI ↔ real git parity", () => {
  it("probe 5 A: dot-hide with no directory re-inclusion", () => {
    expectParity({
      ".gitignore": ".*\n.*/\n",
      ".obsidian/.gitignore": "!.gitignore\n",
      ".obsidian/app.json": "{}",
      ".obsidian/plugins/git-easy-sync/.gitignore": SELF_ALLOWLIST,
      ".obsidian/plugins/git-easy-sync/main.js": "//",
      ".obsidian/plugins/git-easy-sync/data.json": "{}",
      "note.md": "hi",
    });
  });

  it("probe 5 B/C: dot-hide + `!<configDir>/` (with and without the redundant file line)", () => {
    const base = {
      ".obsidian/.gitignore": "!.gitignore\n",
      ".obsidian/app.json": "{}",
      ".obsidian/plugins/git-easy-sync/.gitignore": SELF_ALLOWLIST,
      ".obsidian/plugins/git-easy-sync/main.js": "//",
      ".obsidian/plugins/git-easy-sync/data.json": "{}",
      "note.md": "hi",
    };
    expectParity({
      ...base,
      ".gitignore": ".*\n.*/\n!.obsidian/\n!.obsidian/.gitignore\n",
    });
    expectParity({ ...base, ".gitignore": ".*\n.*/\n!.obsidian/\n" });
  });

  it("probe 5 C': re-admitted directory, but the configDir node does NOT self-allow", () => {
    expectParity({
      ".gitignore": ".*\n.*/\n!.obsidian/\n",
      ".obsidian/.gitignore": "workspace.json\n",
      ".obsidian/app.json": "{}",
      ".obsidian/workspace.json": "{}",
      "note.md": "hi",
    });
  });

  it("probe 5 D: a file-level ! without the directory re-inclusion", () => {
    expectParity({
      ".gitignore": ".*\n.*/\n!.obsidian/.gitignore\n",
      ".obsidian/.gitignore": "!.gitignore\n",
      ".obsidian/app.json": "{}",
      "note.md": "hi",
    });
  });

  // ── the shipped layout, as of DOT-FILES Крок A ────────────────────
  //
  // Two sections in the root file with DIFFERENT authority, and a single
  // `final` section in configDir and in plugin files. These literals
  // mirror what GitignoreInvariants writes; keeping them here rather
  // than importing the constants is deliberate — an edit to the shipped
  // rules must surface as a failing parity test to be re-measured
  // against git, not ride along silently.
  const ROOT_TOP = ".*\n.*/\n!/.gitignore\n";
  const ROOT_BOTTOM =
    "!/.obsidian/\n!.gitkeep\n*.conflict-from-*\n*.ges-tmp*\n*.ges-bak*\n";
  const ROOT_DEFAULTS = "*.log\n.DS_Store\n.trash/\n";
  const CONFIG_DEFAULTS =
    "plugins/*/*\n!plugins/*/\n" +
    "!plugins/*/main.js\n!plugins/*/manifest.json\n!plugins/*/styles.css\n";
  const CONFIG_FINAL_ON =
    "!/.gitignore\n!/plugins/*/.gitignore\n" +
    "workspace.json\nworkspace-mobile.json\ncommunity-plugins.json\n" +
    "plugins/*/data.json\n";
  // The data.json line rides through OFF, inert below `*` — the toggle
  // has nowhere else to live (see configDirFinalBody).
  const CONFIG_FINAL_OFF = "plugins/*/data.json\n/.gitignore\n*\n";
  const SILENCER = "*\n";

  const VAULT_FILES = {
    ".obsidian/plugins/git-easy-sync/main.js": "//",
    ".obsidian/plugins/git-easy-sync/data.json": "{}",
    ".obsidian/plugins/git-easy-sync/nested/thing.json": "{}",
    ".obsidian/plugins/brat/main.js": "//",
    ".obsidian/plugins/brat/data.json": "{}",
    ".obsidian/plugins/brat/sub/data.json": "{}",
    ".obsidian/app.json": "{}",
    ".obsidian/workspace.json": "{}",
    ".obsidian/snippets/.gitignore": "!secret.css\n",
    ".obsidian/snippets/secret.css": "body{}",
    "note.md": "hi",
    "notes/.gitignore": "!anything\n",
    ".editorconfig": "root = true",
    "note.md.ges-tmp": "staging",
    "note.conflict-from-Mac-2026-01-01T00-00-00Z.md": "sibling",
    "git-easy-sync.log": "log",
    ".trash/gone.md": "trashed",
    // GITKEEP I8/I35: ordinary folders, a synced dot folder (configDir),
    // a plugin folder (hidden by `plugins/*/*`), an unsynced dot folder,
    // a dot folder inside an ordinary one, and the root.
    "notes/.gitkeep": "",
    "notes/deep/.gitkeep": "",
    ".obsidian/snippets/.gitkeep": "",
    ".obsidian/plugins/brat/.gitkeep": "",
    ".trash/.gitkeep": "",
    "notes/.hidden/.gitkeep": "",
    ".gitkeep": "",
  };

  it("the shipped layout at syncConfigDir=ON", () => {
    expectParity({
      ...VAULT_FILES,
      ".gitignore": ROOT_TOP + ROOT_DEFAULTS + ROOT_BOTTOM,
      ".obsidian/.gitignore": CONFIG_DEFAULTS + CONFIG_FINAL_ON,
      ".obsidian/plugins/git-easy-sync/.gitignore": SELF_ALLOWLIST,
      ".obsidian/plugins/brat/.gitignore": "*.map\n",
    });
  });

  it("the shipped layout at syncConfigDir=OFF", () => {
    // The silencer goes into configDir, our own file and EVERY
    // third-party plugin .gitignore that exists — our node and theirs
    // both speak last for their own folders, so <configDir>'s `*` alone
    // would not hold.
    expectParity({
      ...VAULT_FILES,
      ".gitignore": ROOT_TOP + ROOT_DEFAULTS + ROOT_BOTTOM,
      ".obsidian/.gitignore": CONFIG_DEFAULTS + CONFIG_FINAL_OFF,
      ".obsidian/plugins/git-easy-sync/.gitignore":
        SELF_ALLOWLIST + SILENCER,
      ".obsidian/plugins/brat/.gitignore": "*.map\n" + SILENCER,
    });
  });

  it("🔑 the anchored `!/<configDir>/` hides a NESTED .obsidian — measured, not assumed", () => {
    // Raised in review 2026-09-26. Every other `.obsidian` in this file
    // is root-level, so changing ROOT_BOTTOM from `!.obsidian/` to
    // `!/.obsidian/` passed parity TRIVIALLY — green without measuring
    // the one thing the edit changed. A fixture that cannot tell the two
    // spellings apart does not verify a rule about anchoring.
    //
    // `notes/.obsidian/` is the discriminator: unanchored, git re-admits
    // it at any depth; anchored, it stays under `.*` / `.*/`. The walker
    // only ever admits the ROOT config dir, so anchored is the spelling
    // that matches what the plugin actually does.
    const P = "notes/.obsidian/app.json";
    const base = {
      ...VAULT_FILES,
      [P]: "{}",
      ".obsidian/.gitignore": CONFIG_DEFAULTS + CONFIG_FINAL_ON,
      ".obsidian/plugins/git-easy-sync/.gitignore": SELF_ALLOWLIST,
      ".obsidian/plugins/brat/.gitignore": "*.map\n",
    };

    // The shipped spelling: hidden, and our matcher agrees with git.
    const shipped = {
      ...base,
      ".gitignore": ROOT_TOP + ROOT_DEFAULTS + ROOT_BOTTOM,
    };
    expectParity(shipped);
    expect(bothVerdicts(shipped).git.get(P), `git ignores ${P}`).toBe(true);

    // The old spelling, asserted on git ALONE — this is what proves the
    // fixture discriminates. No parity claim here: it is not our config,
    // and D5 is free to diverge from git on a nested config dir.
    const old = {
      ...base,
      ".gitignore":
        ROOT_TOP +
        ROOT_DEFAULTS +
        ROOT_BOTTOM.replace("!/.obsidian/", "!.obsidian/"),
    };
    expect(bothVerdicts(old).git.get(P), `git TRACKS ${P} unanchored`).toBe(
      false,
    );
  });

  it("GITKEEP I34/I35: `/folder/` hides the folder whole, `/folder/*` keeps it visible", () => {
    // `!.gitkeep` sits in the FINAL block (owner, 2026-10-28): no rule
    // blocks it, and the form of the user's exclusion decides — git never
    // descends into `/private/`, while `/visible/*` only hides contents.
    const files = {
      ".gitignore": ROOT_TOP + "/private/\n/visible/*\n" + ROOT_BOTTOM,
      ".obsidian/.gitignore": CONFIG_DEFAULTS + CONFIG_FINAL_ON,
      "private/.gitkeep": "",
      "private/a.md": "a",
      "visible/.gitkeep": "",
      "visible/a.md": "a",
      "open/.gitkeep": "",
    };
    expectParity(files);
    const { git } = bothVerdicts(files);
    expect(git.get("private/.gitkeep")).toBe(true); // ignored
    expect(git.get("visible/.gitkeep")).toBe(false); // tracked
    expect(git.get("visible/a.md")).toBe(true);
    expect(git.get("open/.gitkeep")).toBe(false);
  });

  it("a user rule between the two root sections: overrides the top, not the bottom", () => {
    // The asymmetry the whole two-section split exists for, measured
    // against git rather than against our own matcher.
    expectParity({
      ...VAULT_FILES,
      ".gitignore":
        ROOT_TOP +
        ROOT_DEFAULTS +
        "!.editorconfig\n!*.conflict-from-*\n" +
        ROOT_BOTTOM,
      ".obsidian/.gitignore": CONFIG_DEFAULTS + CONFIG_FINAL_ON,
      ".obsidian/plugins/git-easy-sync/.gitignore": SELF_ALLOWLIST,
      ".obsidian/plugins/brat/.gitignore": "*.map\n",
    });
  });

  it("the data.json toggle ON is honoured BELOW the recommended catch-all", () => {
    // The formerly-pinned defect: with the allow line above
    // `plugins/*/*` the opt-in was a no-op. Asked of git directly.
    expectParity({
      ...VAULT_FILES,
      ".gitignore": ROOT_TOP + ROOT_DEFAULTS + ROOT_BOTTOM,
      ".obsidian/.gitignore":
        CONFIG_DEFAULTS +
        CONFIG_FINAL_ON.replace(
          "plugins/*/data.json",
          "!plugins/*/data.json",
        ),
      ".obsidian/plugins/git-easy-sync/.gitignore": SELF_ALLOWLIST,
      ".obsidian/plugins/brat/.gitignore": "*.map\n",
    });
  });

  it("dir-only patterns and nested exclusion", () => {
    expectParity({
      ".gitignore": "build/\nnode_modules/\n",
      "build/.gitignore": "!keep.js\n",
      "build/keep.js": "//",
      "build/sub/deep.js": "//",
      "node_modules/pkg/index.js": "//",
      "src/app.js": "//",
    });
  });

  // A folder excluded by a HIGHER level and re-included by a LOWER one:
  // git enters it and judges what is inside by its own name.
  it("🔑 a dot-folder re-included by the settings folder's .gitignore, and what is in it", () => {
    for (const rule of ["!.foo/\n", "!/.foo/\n"]) {
      expectParity({
        ".gitignore": ".*\n.*/\n!/.obsidian/\n",
        ".obsidian/.gitignore": rule,
        ".obsidian/app.json": "{}",
        ".obsidian/.foo/x": "x",
        ".obsidian/.foo/sub/z": "z",
        ".obsidian/.foo/.hidden": "h",
        ".obsidian/.bar/y": "y",
      });
    }
  });

  it("a deeper dot-folder re-included by the settings folder's .gitignore", () => {
    expectParity({
      ".gitignore": ".*\n.*/\n!/.obsidian/\n",
      ".obsidian/.gitignore": "!snippets/.bar/\n",
      ".obsidian/snippets/a.css": "a",
      ".obsidian/snippets/.bar/x": "x",
    });
  });

  it("🔑 a plugin's own `!themes/` re-includes a folder the allowlist keeps out", () => {
    expectParity({
      ".gitignore": ".*\n.*/\n!/.obsidian/\n",
      ".obsidian/.gitignore": "plugins/*/*\n!plugins/*/\n!plugins/*/main.js\n",
      ".obsidian/plugins/foo/.gitignore": "!themes/\n",
      ".obsidian/plugins/foo/main.js": "//",
      ".obsidian/plugins/foo/other.txt": "o",
      ".obsidian/plugins/foo/themes/a.css": "a",
    });
  });

  // ── DELIBERATE DIVERGENCE (D5) ─────────────────────────────────────
  //
  // These used to be parity assertions, and passed. Крок B made the
  // matcher read a .gitignore ONLY at the vault root, at <configDir>
  // and one level under <configDir>/plugins/ — so a nested control file
  // now governs nothing for us while git still obeys it.
  //
  // That is §3.4's recorded stance, not an oversight: our scope is
  // narrower and predictable, and a control file we do not execute is
  // also one we refuse to sync (the D6 backstop), so it cannot travel
  // to another device looking authoritative.

  it("DIVERGENCE: a nested `!` rule re-includes for git, not for us", () => {
    expectDivergence(
      {
        ".gitignore": "*.log\n",
        "a/.gitignore": "!keep.log\n",
        "a/keep.log": "x",
        "a/other.log": "x",
        "keep.log": "x",
      },
      {
        // git reads a/.gitignore and lets keep.log back in; we never
        // open that file, so root's `*.log` stands.
        "a/keep.log": { git: false, gi: true },
        // Everything root alone decides still agrees.
        "a/other.log": { git: true, gi: true },
        "keep.log": { git: true, gi: true },
      },
    );
  });

  it("DIVERGENCE: an alternating nested chain resolves for git, collapses to root for us", () => {
    expectDivergence(
      {
        ".gitignore": "a/b/c/file\n",
        "a/.gitignore": "!b/c/file\n",
        "a/b/.gitignore": "c/file\n",
        "a/b/c/.gitignore": "!file\n",
        "a/b/c/file": "x",
      },
      { "a/b/c/file": { git: false, gi: true } },
    );
  });

  it("DIVERGENCE: only the root level speaks for us, at every depth", () => {
    expectDivergence(
      {
        ".gitignore": "*.x\n",
        "a/.gitignore": "!*.x\n",
        "a/b/.gitignore": "*.x\n",
        "a/b/c/.gitignore": "!*.x\n",
        "a/b/c/file.x": "x",
        "a/file.x": "x",
        "a/b/file.x": "x",
      },
      {
        "a/file.x": { git: false, gi: true },
        "a/b/file.x": { git: true, gi: true }, // both hide it, different reasons
        "a/b/c/file.x": { git: false, gi: true },
      },
    );
  });

  it("a user rule below the managed block wins, at any depth", () => {
    expectParity({
      ".gitignore": "*.log\nPrivate/\n!Private/README.md\n",
      "Private/README.md": "x",
      "Private/diary.md": "x",
      "notes/a.log": "x",
      "notes/a.md": "x",
    });
  });
});

// ── §8.1 Крок E2 — does the TRANSLATION preserve meaning? ────────────
//
// The migration's whole purpose is that the plugin and real git agree
// (§8.1). Testing the translator against our own expectations could only
// confirm a shared misconception, so it is measured the only way that
// counts: build the fixture with a NESTED `.gitignore`, ask git what it
// would track; rebuild it with that file's rules TRANSLATED into the root
// file and the nested one deleted, and demand the same answer.
describe.skipIf(!gitAvailable())("§8.1 rule translation ↔ real git", () => {
  // git's verdicts for a fixture, keyed by path. Only `git` is consulted
  // here: for the BEFORE fixture our own matcher deliberately ignores a
  // non-whitelisted `.gitignore` (D5), which is the divergence the
  // migration exists to remove — comparing it would measure the disease.
  function gitVerdicts(files: Record<string, string>): Map<string, boolean> {
    return bothVerdicts(files).git;
  }

  // Assert that moving `<dir>/.gitignore`'s rules into the root file
  // leaves git's verdict on every probe path unchanged.
  function expectTranslationPreservesMeaning(
    dir: string,
    nested: string,
    probes: Record<string, string>,
  ): void {
    const before = gitVerdicts({
      ...probes,
      [`${dir}/.gitignore`]: nested,
    });
    const after = gitVerdicts({
      ...probes,
      ".gitignore": translateFile(nested, dir).join("\n") + "\n",
    });
    for (const path of Object.keys(probes)) {
      expect(after.get(path), `verdict for ${path}`).toBe(before.get(path));
    }
  }

  it("🔑 bare, anchored, dir-only, internal-slash and `**` rules all survive", () => {
    // One fixture covering every row of the §8.1.2 table at once, with
    // probes at BOTH depths — the depth pairs are what catch a bare
    // pattern wrongly anchored or an anchored one wrongly widened.
    expectTranslationPreservesMeaning(
      "dir1",
      "build\n/dist\ncache/\nsub/keep.md\n**/deep.md\n",
      {
        "dir1/build": "x",
        "dir1/nested/build": "x",
        "dir1/dist": "x",
        "dir1/nested/dist": "x",
        "dir1/cache/f.md": "x",
        "dir1/nested/cache/f.md": "x",
        "dir1/sub/keep.md": "x",
        "dir1/nested/sub/keep.md": "x",
        "dir1/deep.md": "x",
        "dir1/a/b/deep.md": "x",
        "dir1/untouched.md": "x",
        // Outside the source directory — nothing may start matching here.
        "other/build": "x",
        "other/dist": "x",
      },
    );
  });

  it("negation survives, including re-inclusion below an ignored name", () => {
    expectTranslationPreservesMeaning(
      "dir1",
      "*.log\n!keep.log\n/only-here.log\n",
      {
        "dir1/a.log": "x",
        "dir1/keep.log": "x",
        "dir1/nested/a.log": "x",
        "dir1/nested/keep.log": "x",
        "dir1/only-here.log": "x",
        "other/a.log": "x",
      },
    );
  });

  it("a deeper source directory translates the same way", () => {
    expectTranslationPreservesMeaning("a/b/c", "tmp\n/fixed\n", {
      "a/b/c/tmp": "x",
      "a/b/c/deep/tmp": "x",
      "a/b/c/fixed": "x",
      "a/b/c/deep/fixed": "x",
      "a/b/tmp": "x",
    });
  });

  it("⚠️ a negated DOT-rule is DELIBERATELY narrowed — measured, not assumed", () => {
    // The one row where translation is not literal (§8.1.2): the faithful
    // `!dir1/**/.cfg/` is rejected by addressedPath as a glob, so D7 would
    // grant nothing and the rule would be inert. Anchoring makes it work
    // for us at the cost of DEPTH, and the cost is pinned here rather than
    // described — so nobody "fixes" the translator later without knowing
    // it was a decision.
    //
    // ⚠️ The fixture needs our own `invariants` section in the root file,
    // and the first version of this test did not have it: with nothing
    // hiding dot-paths, a `!`-rule is a no-op and BOTH forms track
    // everything — the test passed while measuring nothing. Hiding first
    // is also the real-world state, since `.*`/`.*/` are always there.
    const HIDE_DOTS = ".*\n.*/\n";
    const nested = "!.cfg/\n";
    const probes = {
      "dir1/.cfg/f.md": "x",
      "dir1/nested/.cfg/f.md": "x",
    };
    const before = gitVerdicts({
      ...probes,
      ".gitignore": HIDE_DOTS,
      "dir1/.gitignore": nested,
    });
    const after = gitVerdicts({
      ...probes,
      ".gitignore": HIDE_DOTS + translateFile(nested, "dir1").join("\n") + "\n",
    });

    // One level down — identical, and this is the case that occurs in
    // practice (a config dir sits where its rule was written).
    expect(before.get("dir1/.cfg/f.md")).toBe(false); // tracked
    expect(after.get("dir1/.cfg/f.md")).toBe(false);

    // Deeper — the narrowing, measured: the nested form re-included it at
    // ANY depth, the translated form only at the one it names.
    expect(before.get("dir1/nested/.cfg/f.md")).toBe(false); // tracked
    expect(after.get("dir1/nested/.cfg/f.md")).toBe(true); //  hidden
  });
});
