// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import { describe, it, beforeAll, beforeEach, afterEach, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getBranchHead,
  getDefaultBranchHead,
  integrationEnabled,
  readRemoteFile,
  uniqueBranchName,
  writeRemoteFile,
} from "../../../helpers";
import {
  createSync2Client,
  resetKeepingSettings,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
} from "../helpers";
import { PluginDataDamagedError } from "../../../../../src/errors";

// Owner, 2026-11-23 (chapter 6). The record of which repository a vault
// syncs with lives in the two hot metadata slots. If BOTH are damaged or
// removed while the rest of the sync state stays (baselines, journal,
// queue), the engine sees "nothing recorded". Before the guard it took the
// Settings fields as the repository, silently: with the fields naming
// another branch, the old branch's baselines ran against the new branch's
// tree — every file the new branch lacks read as "deleted on GitHub" and
// left the vault (probed 2026-11-22 with the guard disabled).
//
// In normal operation and after a kill the plugin does not get there by
// itself (a power loss or something outside it can); nothing in .runtime/ can be
// trusted then, the settings neither. Every Commit and Sync is refused
// before anything is touched ("Plugin data damaged"), whatever the fields
// say; the way out is a Reset in Settings — here the one that keeps them.

describe.skipIf(!integrationEnabled())(
  "sync2 I9 — the repository record lost, the sync state kept",
  () => {
    let client: Sync2TestClient | undefined;
    let A: string;
    let B: string;

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      A = uniqueBranchName("sync2-i9-A");
      B = uniqueBranchName("sync2-i9-B");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(A, head);
      await createBranchFromHead(B, head);
      await writeRemoteFile(A, "a-only.md", "a0\n", "[seed A]");
      await writeRemoteFile(B, "b-only.md", "b0\n", "[seed B]");
    });

    afterEach(async () => {
      client?.cleanup();
      client = undefined;
      await deleteBranchIfExists(A);
      await deleteBranchIfExists(B);
    });

    const runtime = (c: Sync2TestClient, name: string) =>
      path.join(c.vaultPath, c.vault.configDir, "plugins", "git-easy-sync", ".runtime", name);

    // A synced vault, then both hot slots gone — the baselines stay.
    const loseRecord = async (): Promise<Sync2TestClient> => {
      const c = await createSync2Client({ branch: A });
      client = c;
      await sync2AllAndAssertNoErrors(c);
      expect(fs.existsSync(path.join(c.vaultPath, "a-only.md"))).toBe(true);
      fs.writeFileSync(path.join(c.vaultPath, "local.md"), "local\n");
      for (const slot of ["metadata-a.json", "metadata-b.json"]) fs.rmSync(runtime(c, slot), { force: true });
      await c.hotMeta.load();
      expect(c.hotMeta.getRemoteIdentity()).toBeNull();
      expect((await c.baselines.allPaths()).length).toBeGreaterThan(0);
      expect(await c.manager.isDataDamaged()).toBe(true);
      return c;
    };

    it.each([
      ["the same settings as before", false],
      ["Branch changed to another branch", true],
    ])("%s → refused before anything is touched", async (_label, switchBranch) => {
      const c = await loseRecord();
      const headA = await getBranchHead(A);
      const headB = await getBranchHead(B);
      if (switchBranch) c.settings.githubBranch = B;

      // Both shapes refuse: a Commit and a Sync.
      await expect(c.manager.commitOnly()).rejects.toBeInstanceOf(PluginDataDamagedError);
      await expect(c.manager.syncAll()).rejects.toBeInstanceOf(PluginDataDamagedError);

      // Without the guard, with another branch, the vault lost a-only.md here.
      expect(fs.readFileSync(path.join(c.vaultPath, "a-only.md"), "utf8")).toBe("a0\n");
      expect(fs.existsSync(path.join(c.vaultPath, "b-only.md"))).toBe(false);
      expect(c.hotMeta.getRemoteIdentity()).toBeNull();
      expect(await getBranchHead(A)).toBe(headA);
      expect(await getBranchHead(B)).toBe(headB);
    });

    it("[Reinit plugin using Settings] is the way out: the state is rebuilt from GitHub, nothing in the vault is lost", async () => {
      const c = await loseRecord();
      c.settings.githubBranch = B;
      await resetKeepingSettings(c);
      expect(await c.manager.isDataDamaged()).toBe(false);
      await sync2AllAndAssertNoErrors(c);
      expect(c.hotMeta.getRemoteIdentity()).toMatchObject({ branch: B });
      expect(fs.existsSync(path.join(c.vaultPath, "a-only.md"))).toBe(true);
      expect(fs.existsSync(path.join(c.vaultPath, "b-only.md"))).toBe(true);
      expect(await readRemoteFile(B, "local.md")).toBe("local\n");
    });
  },
);
