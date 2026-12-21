import { describe, it, beforeAll, beforeEach, afterEach, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import type { NewTreeRequestItem } from "../../../../../src/github/client";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getBranchHead,
  getDefaultBranchHead,
  integrationEnabled,
  listRemoteEntries,
  uniqueBranchName,
} from "../../../helpers";
import { createSync2Client, Sync2TestClient, sync2AllAndAssertNoErrors } from "../helpers";

// LINKS-TESTS.md I7 and the two-entries trap (docs/tasks/LINKS.md Р19) —
// a link written to GitHub the way git writes one (mode 120000), as another
// tool would. Until the receiving side knows types, this device holds such a
// link as an ordinary file with the link's path in it, and sends nothing
// back: the file's bytes are the link's bytes, so the record matches.
//
// The plugin's default is used: text is written as received (the test
// helper's default normalizes it). The last test turns normalizing on — a
// known defect, marked as such.
//
// A name whose type changes — a note becomes a link, or a link a note — is
// TWO entries in GitHub's comparison, "removed" and "added". Each such test
// first checks that GitHub really reported two, so the test exercises them.
describe.skipIf(!integrationEnabled())(
  "sync2 links — a link written to GitHub as git writes it (I7)",
  () => {
    let deviceA: Sync2TestClient | undefined;
    let branch: string;

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-links-from-git");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
    });

    afterEach(async () => {
      deviceA?.cleanup();
      deviceA = undefined;
      await deleteBranchIfExists(branch);
    });

    const write = (c: Sync2TestClient, rel: string, content: string): void => {
      fs.mkdirSync(path.dirname(path.join(c.vaultPath, rel)), { recursive: true });
      fs.writeFileSync(path.join(c.vaultPath, rel), content, "utf-8");
    };
    const onDisk = (c: Sync2TestClient, rel: string): string | null => {
      const abs = path.join(c.vaultPath, rel);
      return fs.existsSync(abs) ? fs.readFileSync(abs, "utf-8") : null;
    };
    const isFileOnDisk = (c: Sync2TestClient, rel: string): boolean =>
      fs.lstatSync(path.join(c.vaultPath, rel)).isFile();
    const modeOnGitHub = async (rel: string): Promise<string | null> =>
      (await listRemoteEntries(branch)).find((e) => e.path === rel)?.mode ?? null;
    const link = (rel: string, target: string): NewTreeRequestItem => ({
      path: rel,
      mode: "120000",
      type: "blob",
      content: target,
    });
    const note = (rel: string, content: string): NewTreeRequestItem => ({
      path: rel,
      mode: "100644",
      type: "blob",
      content,
    });
    // Another tool's commit on top of the branch, written as git writes it.
    const pushAsGit = async (entries: NewTreeRequestItem[]): Promise<void> => {
      const client = deviceA!.client;
      const head = await getBranchHead(branch);
      if (head === null) throw new Error("no head");
      const parent = await client.getCommit({ sha: head, retry: true });
      const tree = await client.createTree({
        tree: { tree: entries, base_tree: parent.tree.sha },
        retry: true,
      });
      const commit = await client.createCommit({
        message: "written as git writes it",
        treeSha: tree,
        parent: head,
        retry: true,
      });
      await client.updateReference({ ref: `heads/${branch}`, sha: commit, retry: true });
    };
    // What device A's next drain will be told about one name: the statuses
    // of its entries in the comparison from A's last synced commit.
    const entriesSeenByA = async (rel: string): Promise<string[]> => {
      const base = deviceA!.hotMeta.getLastSyncCommitSha();
      const head = await getBranchHead(branch);
      if (base === null || head === null) throw new Error("no anchor or no head");
      const cmp = await deviceA!.client.compare({ base, head, retry: true });
      return cmp.files.filter((f) => f.filename === rel).map((f) => f.status).sort();
    };

    it(
      "🔑 a link to a note in the vault: arrives as a file holding the link's path; the next Sync sends nothing; on GitHub it stays a link",
      async () => {
        deviceA = await createSync2Client({ branch, autoCanonicalize: false });
        write(deviceA, "Notes/target.md", "t\n");
        await sync2AllAndAssertNoErrors(deviceA);

        await pushAsGit([link("Notes/lnk", "target.md")]);
        expect(await modeOnGitHub("Notes/lnk")).toBe("120000");
        const head = await getBranchHead(branch);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(onDisk(deviceA, "Notes/lnk")).toBe("target.md");
        expect(isFileOnDisk(deviceA, "Notes/lnk")).toBe(true);
        expect(await getBranchHead(branch)).toBe(head);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getBranchHead(branch)).toBe(head);
        expect(await modeOnGitHub("Notes/lnk")).toBe("120000");
      },
      300_000,
    );

    it(
      "🔑 a note became a link on GitHub (two entries, one name): the device holds the link's path in place of the note; nothing in the Deleted bin; nothing sent",
      async () => {
        deviceA = await createSync2Client({ branch, autoCanonicalize: false });
        write(deviceA, "Notes/swap.md", "a note\n");
        await sync2AllAndAssertNoErrors(deviceA);

        await pushAsGit([link("Notes/swap.md", "target.md")]);
        expect(await entriesSeenByA("Notes/swap.md")).toEqual(["added", "removed"]);
        const head = await getBranchHead(branch);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(onDisk(deviceA, "Notes/swap.md")).toBe("target.md");
        expect(deviceA.deletedStore.list().filter((d) => d.path === "Notes/swap.md")).toEqual([]);
        expect(await getBranchHead(branch)).toBe(head);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getBranchHead(branch)).toBe(head);
        expect(await modeOnGitHub("Notes/swap.md")).toBe("120000");
      },
      300_000,
    );

    it(
      "🔑 a link became a note on GitHub (two entries, one name): the device holds the note; nothing sent",
      async () => {
        deviceA = await createSync2Client({ branch, autoCanonicalize: false });
        write(deviceA, "Notes/plain.md", "p\n");
        await sync2AllAndAssertNoErrors(deviceA);
        await pushAsGit([link("Notes/old", "plain.md")]);
        await sync2AllAndAssertNoErrors(deviceA);
        expect(onDisk(deviceA, "Notes/old")).toBe("plain.md");

        await pushAsGit([note("Notes/old", "now a note\n")]);
        expect(await entriesSeenByA("Notes/old")).toEqual(["added", "removed"]);
        const head = await getBranchHead(branch);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(onDisk(deviceA, "Notes/old")).toBe("now a note\n");
        expect(await getBranchHead(branch)).toBe(head);
        expect(await modeOnGitHub("Notes/old")).toBe("100644");
      },
      300_000,
    );

    // KNOWN DEFECT (docs/tasks/LINKS.md, section 6; removed at section 7 step 4).
    // With "Auto-canonicalize text files" on, a link named like a note arrives
    // as a note with a newline added at the end; the next Commit then sends it
    // as an ordinary file, and the link on GitHub is gone. What fails today:
    // the head moves on the second Sync. The body asserts only what holds
    // after the switch too (the arrival form changes there: a real link on
    // the computer, a .ges-link on the phone), so the switch makes `it.fails`
    // itself fail and the marker comes off.
    // CAVEAT of it.fails: an unrelated failure (network, setup) also reads as
    // green — if in doubt, run this test without the marker to see the error.
    it.fails(
      "with \"Auto-canonicalize text files\" on: a link named like a note — nothing is sent; on GitHub it stays a link",
      async () => {
        deviceA = await createSync2Client({ branch, autoCanonicalize: true });
        write(deviceA, "Notes/target.md", "t\n");
        await sync2AllAndAssertNoErrors(deviceA);

        await pushAsGit([link("Notes/lnk.md", "target.md")]);
        const head = await getBranchHead(branch);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getBranchHead(branch)).toBe(head);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getBranchHead(branch)).toBe(head);
        expect(await modeOnGitHub("Notes/lnk.md")).toBe("120000");
      },
      300_000,
    );
  },
);
