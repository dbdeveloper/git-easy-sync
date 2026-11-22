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
import { RepositoryMismatchError } from "../../../../../src/errors";

// Owner, 2026-11-22 (chapter 6). The record of which repository a vault
// syncs with lives in the hot metadata slots. If BOTH are damaged or removed
// while the rest of the sync state stays (baselines, journal, queue), the
// engine sees "nothing recorded" — and before this guard it took the
// Settings fields as the repository, silently. With the fields unchanged
// that is harmless; with the fields naming another branch, the old branch's
// baselines run against the new branch's tree: every file the new branch
// lacks reads as "deleted on GitHub" and leaves the vault.
//
// Now the copy of the last working connection (.runtime/data.json, made
// after every successful sync) decides: same owner / repository / branch →
// the sync goes on and records it again; otherwise the sync is refused
// before anything is touched, and the way out is the window's Reset.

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
      // The copy exists, made by the real code after the drain.
      expect(JSON.parse(fs.readFileSync(runtime(c, "data.json"), "utf8"))).toMatchObject({ githubBranch: A });
      fs.writeFileSync(path.join(c.vaultPath, "local.md"), "local\n");
      for (const slot of ["metadata-a.json", "metadata-b.json"]) fs.rmSync(runtime(c, slot), { force: true });
      await c.hotMeta.load();
      expect(c.hotMeta.getRemoteIdentity()).toBeNull();
      expect((await c.baselines.allPaths()).length).toBeGreaterThan(0);
      return c;
    };

    it("the fields name the same repository as the copy → the sync goes on, records it again, nothing lost", async () => {
      const c = await loseRecord();
      await sync2AllAndAssertNoErrors(c);
      expect(c.hotMeta.getRemoteIdentity()).toMatchObject({ branch: A });
      expect(fs.existsSync(path.join(c.vaultPath, "a-only.md"))).toBe(true);
      expect(await readRemoteFile(A, "local.md")).toBe("local\n");
    });

    it("the fields name another branch → refused before anything is touched; Reset is the way out", async () => {
      const c = await loseRecord();
      const headA = await getBranchHead(A);
      const headB = await getBranchHead(B);
      c.settings.githubBranch = B;

      // Both shapes refuse: a Commit and a Sync.
      await expect(c.manager.commitOnly()).rejects.toBeInstanceOf(RepositoryMismatchError);
      await expect(c.manager.syncAll()).rejects.toBeInstanceOf(RepositoryMismatchError);

      // Without the guard the vault lost a-only.md here (B lacks it).
      expect(fs.readFileSync(path.join(c.vaultPath, "a-only.md"), "utf8")).toBe("a0\n");
      expect(fs.existsSync(path.join(c.vaultPath, "b-only.md"))).toBe(false);
      expect(c.hotMeta.getRemoteIdentity()).toBeNull();
      expect(await getBranchHead(A)).toBe(headA);
      expect(await getBranchHead(B)).toBe(headB);

      // [Reset and continue]: the state is cleared, B is recorded, nothing
      // in the vault is lost.
      await resetKeepingSettings(c);
      await sync2AllAndAssertNoErrors(c);
      expect(c.hotMeta.getRemoteIdentity()).toMatchObject({ branch: B });
      expect(fs.existsSync(path.join(c.vaultPath, "a-only.md"))).toBe(true);
      expect(fs.existsSync(path.join(c.vaultPath, "b-only.md"))).toBe(true);
    });
  },
);
