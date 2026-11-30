import { describe, it, beforeAll, beforeEach, afterEach, expect } from "vitest";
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
import { createSync2Client, Sync2TestClient, sync2AllAndAssertNoErrors, trackedSiblingPathsFor } from "../helpers";

// D9 — the note's FOLDER is gone here, the note was edited on another device
// (owner, 2026-11-30). Rule 4.6.b makes it a manual conflict, and the drain
// writes the other device's version as a copy where the note was — in a
// folder that no longer exists. Obsidian makes no folder for a write (read
// from its 1.14.5 code), and since 2026-11-30 neither does the fixture. Before
// the fix the copy's write failed outside the merge's error handling, and
// every later Sync failed the same way. Now the folder is made again for the
// copy; this Sync and the next succeed.
describe.skipIf(!integrationEnabled())("sync2 D9 — the note's folder is gone here, the note edited there", () => {
  let client: Sync2TestClient | undefined;
  let branch: string;

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  beforeEach(async () => {
    branch = uniqueBranchName("sync2-d9-folder-gone");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
  });

  afterEach(async () => {
    client?.cleanup();
    client = undefined;
    await deleteBranchIfExists(branch);
  });

  it.each([
    ["deleted", (root: string) => fs.rmSync(path.join(root, "Folder"), { recursive: true, force: true })],
    ["renamed", (root: string) => fs.renameSync(path.join(root, "Folder"), path.join(root, "Moved"))],
  ] as const)(
    "🔑 the folder was %s → the copy lands in the folder made again; this Sync and the next succeed",
    async (_how, gone) => {
      const c = await createSync2Client({ branch });
      client = c;
      fs.mkdirSync(path.join(c.vaultPath, "Folder"), { recursive: true });
      fs.writeFileSync(path.join(c.vaultPath, "Folder/x.md"), "x v1\n");
      await sync2AllAndAssertNoErrors(c);

      gone(c.vaultPath);
      await writeRemoteFile(branch, "Folder/x.md", "x v2 from other device\n", "[other] modify Folder/x.md");
      await sync2AllAndAssertNoErrors(c);

      const copies = trackedSiblingPathsFor(c, "Folder/x.md");
      expect(copies).toHaveLength(1);
      expect(copies[0].startsWith("Folder/")).toBe(true);
      expect(fs.readFileSync(path.join(c.vaultPath, copies[0]), "utf8")).toBe("x v2 from other device\n");
      expect(fs.existsSync(path.join(c.vaultPath, "Folder/x.md")), "the person's deletion stands here").toBe(false);
      expect(await readRemoteFile(branch, "Folder/x.md")).toBe("x v2 from other device\n");

      await sync2AllAndAssertNoErrors(c); // the next Sync does not fail either
    },
    300_000,
  );
});
