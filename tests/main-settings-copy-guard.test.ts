// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-21: after a drain ends ok the plugin copies data.json into
// .runtime/ — the LAST WORKING connection's settings, what the "connection
// settings changed" window restores. Only while owner / repository / branch
// still equal the recorded repository and nobody is editing them in
// Settings: a sync that started before a field was retyped still ends ok
// against the OLD repository, and copying then would store values GitHub
// never confirmed. The instance comes from Object.create(prototype).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import GitHubSyncPlugin from "../src/main";
import { Vault } from "../mock-obsidian";
import manifest from "../manifest.json";
import { settingsCopyPath } from "../src/sync2/settings-copy";

describe("🔑 the settings copy is written only for the connection that just worked", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "main-copy-guard-"));
    fs.mkdirSync(path.join(root, `.obsidian/plugins/${manifest.id}/.runtime`), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const plugin = (fields: { repo: string; branch: string }, editing = false) => {
    const p = Object.create(GitHubSyncPlugin.prototype) as any;
    p.app = { vault: new Vault(root) };
    p.settings = { githubOwner: "me", githubRepo: fields.repo, githubBranch: fields.branch, githubToken: "t" };
    fs.writeFileSync(path.join(root, `.obsidian/plugins/${manifest.id}/data.json`), JSON.stringify(p.settings));
    p.hotMeta = { getRemoteIdentity: () => ({ owner: "me", repo: "vault", branch: "main" }) };
    p.connectionSettingsBeingEdited = editing;
    p.logger = { info() {}, warn() {}, error() {} };
    return p;
  };
  const copied = () => fs.existsSync(path.join(root, settingsCopyPath(".obsidian", manifest.id)));

  it("fields equal the recorded repository, Settings closed → copied", async () => {
    await plugin({ repo: "vault", branch: "main" }).copySettingsAfterSuccessfulSync();
    expect(copied()).toBe(true);
  });

  it("a field differs from the recorded repository → not copied", async () => {
    await plugin({ repo: "other", branch: "main" }).copySettingsAfterSuccessfulSync();
    expect(copied()).toBe(false);
  });

  it("the branch differs → not copied", async () => {
    await plugin({ repo: "vault", branch: "dev" }).copySettingsAfterSuccessfulSync();
    expect(copied()).toBe(false);
  });

  it("the fields are being edited in Settings → not copied", async () => {
    await plugin({ repo: "vault", branch: "main" }, true).copySettingsAfterSuccessfulSync();
    expect(copied()).toBe(false);
  });

  // Advisor review 2026-11-21: the guard checked the fields in MEMORY, the
  // copy takes data.json from DISK. The tab changes memory first and saves
  // after; a keystroke between the check and the read would slip an
  // unconfirmed value into the copy. The bytes copied are the bytes checked.
  it("memory matches the record but data.json on disk names another repository → not copied", async () => {
    const p = plugin({ repo: "vault", branch: "main" });
    fs.writeFileSync(
      path.join(root, `.obsidian/plugins/${manifest.id}/data.json`),
      JSON.stringify({ ...p.settings, githubRepo: "half-ty" }),
    );
    await p.copySettingsAfterSuccessfulSync();
    expect(copied()).toBe(false);
  });

  it("nothing recorded yet (no sync has reached a repository) → not copied", async () => {
    const p = plugin({ repo: "vault", branch: "main" });
    p.hotMeta = { getRemoteIdentity: () => null };
    await p.copySettingsAfterSuccessfulSync();
    expect(copied()).toBe(false);
  });

  it("main.ts hands it to the manager as the after-a-successful-drain hook", () => {
    const src = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
    expect(src).toMatch(/afterSuccessfulDrain: \(\) => this\.copySettingsAfterSuccessfulSync\(\),/);
  });
});
