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
import { engineConnection, engineIdentity } from "../../src/sync2/engine-connection";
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
