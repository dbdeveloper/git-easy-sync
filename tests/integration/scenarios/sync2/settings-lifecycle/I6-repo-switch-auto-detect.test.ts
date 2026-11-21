import {
  describe,
  it,
  beforeAll,
  beforeEach,
  afterEach,
  expect,
} from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getDefaultBranchHead,
  integrationEnabled,
  readRemoteFile,
  uniqueBranchName,
  writeRemoteFile,
} from "../../../helpers";
import {
  createSync2Client,
  Sync2TestClient,
  resetKeepingSettings,
  sync2AllAndAssertNoErrors,
} from "../helpers";

// I6 — pointing the plugin at a different remote (here: a different branch
// on the same int-test repo) must re-adopt cleanly, without leaking content
// from the previous one.
//
// Owner, 2026-11-21: there is no change on the fly. A changed field alone
// changes nothing — the engine addresses the RECORDED branch
// (engine-connection.ts) — and the person's way over is the "Repository
// settings changed" window's [Reset and continue]: everything of the old
// branch goes, the settings stay, and the next sync is a COLD START — no
// anchor, discovery diffs the full tree against the (empty) baselines, and
// per-path rules decide. (The older automatic switch in
// reconcileRemoteIdentity, 2026-10-03 to 2026-11-21, is gone: a mismatch is
// now refused.)

describe.skipIf(!integrationEnabled())(
  "sync2 I6 — a branch switch through the window's Reset re-adopts cleanly",
  () => {
    let client: Sync2TestClient | undefined;
    let branchA: string;
    let branchB: string;

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branchA = uniqueBranchName("sync2-i6-A");
      branchB = uniqueBranchName("sync2-i6-B");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branchA, head);
      await createBranchFromHead(branchB, head);
    });

    afterEach(async () => {
      client?.cleanup();
      await deleteBranchIfExists(branchA);
      await deleteBranchIfExists(branchB);
    });

    // Owner, 2026-11-21: no change of owner / repository / branch on the
    // fly. A changed field alone changes nothing — the engine keeps the
    // RECORDED branch — and the person's way to the new one is the
    // "Repository settings changed" window's [Reset and continue] (here:
    // resetKeepingSettings, the same wipe the plugin runs).
    it(
      "branch changed in Settings: nothing moves until the window's Reset; then the vault adopts the new branch",
      async () => {
        // Pre-populate branchA with content unique to that branch.
        await writeRemoteFile(
          branchA,
          "from-A.md",
          "content from branch A\n",
          "[seed] branchA payload",
        );
        // Pre-populate branchB with DIFFERENT content.
        await writeRemoteFile(
          branchB,
          "from-B.md",
          "content from branch B\n",
          "[seed] branchB payload",
        );

        // Sync once against branchA — pulls A's content.
        client = await createSync2Client({ branch: branchA });
        await sync2AllAndAssertNoErrors(client);
        expect(
          fs.readFileSync(path.join(client.vaultPath, "from-A.md"), "utf8"),
        ).toBe("content from branch A\n");

        // The person changes Branch from A to B in Settings.
        client.settings.githubBranch = branchB;

        // A sync now still works with branch A (the plugin would show the
        // window first): nothing of B arrives.
        await sync2AllAndAssertNoErrors(client);
        expect(fs.existsSync(path.join(client.vaultPath, "from-B.md"))).toBe(false);

        // [Reset and continue], then the Sync starts again.
        await resetKeepingSettings(client);
        await sync2AllAndAssertNoErrors(client);

        expect(
          fs.readFileSync(path.join(client.vaultPath, "from-B.md"), "utf8"),
        ).toBe("content from branch B\n");
        // Remote branchA stayed untouched — we didn't leak B's
        // content back to A via a stale push-queue batch.
        expect(await readRemoteFile(branchA, "from-A.md")).toBe(
          "content from branch A\n",
        );
        try {
          await readRemoteFile(branchA, "from-B.md");
          throw new Error("from-B.md should not exist on branch A");
        } catch (err) {
          expect(String(err)).toMatch(/not in branch/);
        }
      },
      360_000,
    );
  },
);
