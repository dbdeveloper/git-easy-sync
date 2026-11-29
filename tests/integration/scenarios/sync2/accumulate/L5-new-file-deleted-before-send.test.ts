import {
  describe,
  it,
  beforeAll,
  beforeEach,
  afterEach,
  expect,
} from "vitest";
import {
  countBranchCommits,
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getDefaultBranchHead,
  getRemoteFileSha,
  integrationEnabled,
  uniqueBranchName,
} from "../../../helpers";
import {
  createSync2Client,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
} from "../helpers";

// L5 — a new file committed, then deleted before it was sent (owner,
// 2026-11-29, chapter 3). The Commit used to look for deletions only among
// files GitHub already has (baselines), so the queued addition was never
// withdrawn: the next Sync sent the file, and its deletion went one Sync
// later — other devices got a note that no longer existed.
//
// Now the next Commit records the deletion. With "Consolidate commits" ON it
// folds over the addition in the same batch, so the file never reaches
// GitHub; with it OFF the addition and the deletion are two batches sent in
// the same Sync. Either way the file is not on GitHub after that Sync.

describe.skipIf(!integrationEnabled())(
  "sync2 L5 — a new file committed, then deleted before it was sent",
  () => {
    let client: Sync2TestClient | undefined;
    let branch: string;

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-l5-new-file-deleted");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
    });

    afterEach(async () => {
      client?.cleanup();
      await deleteBranchIfExists(branch);
    });

    it.each([
      { consolidateCommits: true },
      { consolidateCommits: false },
    ])(
      "🔑 consolidate=$consolidateCommits: the file is not on GitHub after the next Sync",
      async ({ consolidateCommits }) => {
        client = await createSync2Client({ branch, consolidateCommits });
        // Prime: invariants land in their own commit.
        await sync2AllAndAssertNoErrors(client);
        const commitsBefore = await countBranchCommits(branch);

        await client.vault.adapter.write("fleeting.md", "here for a moment\n");
        await client.manager.commitOnly(); // its addition waits in the queue
        await client.vault.adapter.remove("fleeting.md");

        await sync2AllAndAssertNoErrors(client);

        expect(await getRemoteFileSha(branch, "fleeting.md")).toBeNull();
        if (consolidateCommits) {
          // Folded over its addition: nothing of it was ever sent.
          expect(await countBranchCommits(branch)).toBe(commitsBefore);
        }
      },
      240_000,
    );
  },
);
