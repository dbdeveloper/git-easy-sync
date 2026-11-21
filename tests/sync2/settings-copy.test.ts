// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-21: a copy of the plugin's data.json in .runtime/ — the
// settings of the LAST WORKING connection, what the "connection settings
// changed" window puts back on [Restore]. Written after a drain ends ok,
// only when missing or different (content, not dates: the copy is always
// newer than data.json). No success yet → no copy: its presence says this
// device has reached its repository at least once. Removed only with
// .runtime/ itself (a Reset).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault, setMockPlatform } from "../../mock-obsidian";
import {
  readSettingsCopy,
  settingsCopyPath,
  writeSettingsCopyIfChanged,
} from "../../src/sync2/settings-copy";
import { isSyncable } from "../../src/sync2/change-detector";
import GI from "../../src/gi";

const ID = "git-easy-sync";
const DIR = `.obsidian/plugins/${ID}`;

describe.each([{ platform: "desktop" as const }, { platform: "mobile" as const }])(
  "🔑 the settings copy ($platform)",
  ({ platform }) => {
    let root: string;
    let vault: Vault;
    beforeEach(() => {
      setMockPlatform(platform);
      root = mkdtempSync(path.join(tmpdir(), "settings-copy-"));
      fs.mkdirSync(path.join(root, DIR), { recursive: true });
      vault = new Vault(root);
    });
    afterEach(() => {
      setMockPlatform("desktop");
      rmSync(root, { recursive: true, force: true });
    });
    const dataJson = (o: unknown) => fs.writeFileSync(path.join(root, DIR, "data.json"), JSON.stringify(o));
    const copyOnDisk = () => {
      const p = path.join(root, settingsCopyPath(".obsidian", ID));
      return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    };

    it("lives in .runtime/ as data.json", () => {
      expect(settingsCopyPath(".obsidian", ID)).toBe(`${DIR}/.runtime/data.json`);
    });

    it("no copy yet → written; the same content → not written again; changed → written", async () => {
      dataJson({ githubRepo: "vault", githubToken: "t1" });
      expect(await writeSettingsCopyIfChanged(vault as never, ID)).toBe(true);
      expect(JSON.parse(copyOnDisk()!)).toEqual({ githubRepo: "vault", githubToken: "t1" });
      expect(await writeSettingsCopyIfChanged(vault as never, ID)).toBe(false);
      dataJson({ githubRepo: "vault", githubToken: "t2" });
      expect(await writeSettingsCopyIfChanged(vault as never, ID)).toBe(true);
      expect((await readSettingsCopy(vault as never, ID))?.githubToken).toBe("t2");
      expect(fs.readdirSync(path.join(root, DIR, ".runtime")).filter((f) => f.includes(".ges-"))).toEqual([]);
    });

    it("no data.json → nothing written, nothing thrown", async () => {
      expect(await writeSettingsCopyIfChanged(vault as never, ID)).toBe(false);
      expect(copyOnDisk()).toBeNull();
    });

    it("a missing, torn or non-object copy reads as no copy", async () => {
      expect(await readSettingsCopy(vault as never, ID)).toBeNull();
      fs.mkdirSync(path.join(root, DIR, ".runtime"), { recursive: true });
      fs.writeFileSync(path.join(root, settingsCopyPath(".obsidian", ID)), '{"githubRepo": "va');
      expect(await readSettingsCopy(vault as never, ID)).toBeNull();
      fs.writeFileSync(path.join(root, settingsCopyPath(".obsidian", ID)), "[1,2]");
      expect(await readSettingsCopy(vault as never, ID)).toBeNull();
    });
  },
);

// It holds the token: it must never reach GitHub — not even with "sync
// config folder" on, whatever the plugins' data.json toggle says (that one
// is a .gitignore rule; this path is cut before any rule is asked).
describe("🔑 the settings copy never syncs", () => {
  it("isSyncable says no, with the config folder synced", async () => {
    const p = settingsCopyPath(".obsidian", ID);
    expect(await isSyncable(p, ".obsidian", ID, true, new GI(""), async () => null, null)).toBe(false);
  });
});
