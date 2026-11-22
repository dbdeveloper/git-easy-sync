// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-21: no on-the-fly change of owner / repository / branch.
// The engine addresses the RECORDED repository; the Settings fields only
// while nothing is recorded. End to end against GitHub:
// integration/…/settings-lifecycle/I8-fields-edited-mid-sync.test.ts.

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { engineConnection, engineIdentity, fieldsMatchRecord, mayRecordFirst } from "../../src/sync2/engine-connection";
import { DEFAULT_SETTINGS, type GitHubSyncSettings } from "../../src/settings/settings";
import type { RemoteIdentity } from "../../src/sync2/hot-metadata";

const fields = (): GitHubSyncSettings => ({
  ...DEFAULT_SETTINGS,
  githubToken: "tok-1",
  githubOwner: "me",
  githubRepo: "typed-repo",
  githubBranch: "typed-branch",
});

describe("🔑 engineConnection — what the engine addresses", () => {
  it("nothing recorded (first sync, after a Reset): the fields", () => {
    const view = engineConnection(fields(), () => null);
    expect(engineIdentity(view)).toEqual({ owner: "me", repo: "typed-repo", branch: "typed-branch" });
  });

  it("something recorded: the record, whatever the fields say — a retyped field changes nothing", () => {
    const settings = fields();
    const recorded: RemoteIdentity = { owner: "me", repo: "vault", branch: "main" };
    const view = engineConnection(settings, () => recorded);
    expect(engineIdentity(view)).toEqual(recorded);
    settings.githubRepo = "half-ty";
    settings.githubBranch = "oth";
    expect(view.githubRepo).toBe("vault");
    expect(view.githubBranch).toBe("main");
  });

  it("the token and every other setting are read from the object itself, live (a Reset mutates it in place)", () => {
    const settings = fields();
    const view = engineConnection(settings, () => ({ owner: "me", repo: "vault", branch: "main" }));
    settings.githubToken = "tok-2";
    settings.deviceLabel = "Phone";
    expect(view.githubToken).toBe("tok-2");
    expect(view.deviceLabel).toBe("Phone");
  });

  it("the record is read on every access: once a Reset clears it, the fields count again", () => {
    let recorded: RemoteIdentity | null = { owner: "me", repo: "vault", branch: "main" };
    const view = engineConnection(fields(), () => recorded);
    expect(view.githubRepo).toBe("vault");
    recorded = null;
    expect(view.githubRepo).toBe("typed-repo");
  });
});

// The plugin's readers, read from the source (initSync2 cannot run under
// the unit harness): every place that addresses GitHub for the engine goes
// through the view — never this.settings.github{Owner,Repo,Branch}.
describe("🔑 main.ts addresses GitHub only through the engine view", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../src/main.ts"), "utf8");
  it.each([
    ["the GitHub client", /new GithubClient\(\s*engineSettings,/],
    ["the drain's main branch", /mainBranch: \(\) => engineSettings\.githubBranch \|\| "main",/],
    ["the identity check", /remoteIdentity: \(\) => engineIdentity\(engineSettings\),/],
    ["the remote .gitignore cleanup", /branch: \(this\.engineSettings \?\? this\.settings\)\.githubBranch \|\| "main",/],
    ["History", /branch: \(\) => \(this\.engineSettings \?\? this\.settings\)\.githubBranch,/],
  ])("%s", (_label, re) => {
    expect(src).toMatch(re);
  });
});

describe("🔑 fieldsMatchRecord — do the Settings fields name the recorded repository?", () => {
  const rec: RemoteIdentity = { owner: "me", repo: "vault", branch: "main" };
  it("same owner, repository and branch → yes; the token does not count", () => {
    expect(fieldsMatchRecord({ githubOwner: "me", githubRepo: "vault", githubBranch: "main", githubToken: "x" }, rec)).toBe(true);
  });
  it.each([
    ["owner", { githubOwner: "you", githubRepo: "vault", githubBranch: "main" }],
    ["repository", { githubOwner: "me", githubRepo: "vaul", githubBranch: "main" }],
    ["branch", { githubOwner: "me", githubRepo: "vault", githubBranch: "dev" }],
  ])("another %s → no", (_l, f) => {
    expect(fieldsMatchRecord(f, rec)).toBe(false);
  });
  // The same rule as the drain's main branch (`|| "main"`) and the load-time
  // normalisation: an empty Branch IS "main".
  it("an empty or missing branch reads as main", () => {
    expect(fieldsMatchRecord({ githubOwner: "me", githubRepo: "vault", githubBranch: "" }, rec)).toBe(true);
    expect(fieldsMatchRecord({ githubOwner: "me", githubRepo: "vault" }, rec)).toBe(true);
  });
  it("nothing recorded → no", () => {
    expect(fieldsMatchRecord({ githubOwner: "me", githubRepo: "vault", githubBranch: "main" }, null)).toBe(false);
  });
});

// An empty Branch must never be RECORDED as "": the window would then open
// on every run and [Put back] could not clear it (advisor review).
describe("🔑 engineIdentity — an empty branch is main", () => {
  it("nothing recorded, the Branch field emptied → main", () => {
    const view = engineConnection({ ...DEFAULT_SETTINGS, githubOwner: "me", githubRepo: "vault", githubBranch: "" }, () => null);
    expect(engineIdentity(view).branch).toBe("main");
  });
});

// Owner, 2026-11-22 (chapter 6): nothing recorded but the vault holds sync
// state (baselines, a journal, a queue) — the record was lost (both hot
// slots damaged or removed). Taking the Settings fields then would run the
// old repository's state against whatever the fields name now: the
// foreign-baselines class (repo-substitution-data-loss.test.ts). The copy of
// the last working connection (.runtime/data.json) decides.
describe("🔑 mayRecordFirst — may a first observation record these fields?", () => {
  const f = { githubOwner: "me", githubRepo: "vault", githubBranch: "main" };
  it("no state → yes (a fresh install, after a Reset)", () => {
    expect(mayRecordFirst(false, f, null)).toEqual({ allow: true });
  });
  it("state, the copy names the same repository → yes (the record was lost, nothing changed)", () => {
    expect(mayRecordFirst(true, f, { ...f, githubToken: "old" })).toEqual({ allow: true });
  });
  it("state, no copy → no, and nothing to name", () => {
    expect(mayRecordFirst(true, f, null)).toEqual({ allow: false, copy: null });
  });
  it("state, the copy names another branch → no, and the copy's repository is named", () => {
    expect(mayRecordFirst(true, f, { ...f, githubBranch: "dev" })).toEqual({
      allow: false,
      copy: { owner: "me", repo: "vault", branch: "dev" },
    });
  });
});
