import { describe, it, beforeAll, beforeEach, afterEach, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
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
} from "../../../helpers";
import { createSync2Client, Sync2TestClient, sync2AllAndAssertNoErrors } from "../helpers";

// LINKS-TESTS.md item 22 and I4 — the re-ask against the real GitHub
// (docs/tasks/LINKS.md, section 7, step 1). Device A moves a synced folder
// outside the vault and leaves a link in its place: the link holds the
// folder, so another device's change to a note in it is skipped, and A's
// pointer moves past it. A writes the link's name down; once the link is
// gone, A reads the repository list and receives what it missed.
describe.skipIf(!integrationEnabled())(
  "sync2 links — the re-ask: a change made while a link held the folder (I4)",
  () => {
    let deviceA: Sync2TestClient | undefined;
    let deviceB: Sync2TestClient | undefined;
    let branch: string;
    const outside: string[] = [];

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-links-reask");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
    });

    afterEach(async () => {
      deviceA?.cleanup();
      deviceB?.cleanup();
      deviceA = undefined;
      deviceB = undefined;
      for (const d of outside.splice(0)) fs.rmSync(d, { recursive: true, force: true });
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
    // A's Notes/ext moved outside the vault, a link left in its place.
    const moveOutAndLink = (c: Sync2TestClient): string => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), "git-easy-sync-int-ext-"));
      outside.push(parent);
      const ext = path.join(parent, "ext");
      fs.renameSync(path.join(c.vaultPath, "Notes/ext"), ext);
      fs.symlinkSync(ext, path.join(c.vaultPath, "Notes/ext"));
      return ext;
    };
    // A and B agree on Notes/ext/a.md; then A holds the folder by a link, and
    // B changes the note. A's Sync skips the change and writes the link down.
    const heldWhileBChanges = async (): Promise<{ ext: string; head: string }> => {
      deviceA = await createSync2Client({ branch });
      write(deviceA, "Notes/ext/a.md", "base\n");
      write(deviceA, "Notes/b.md", "b\n");
      await sync2AllAndAssertNoErrors(deviceA);
      const ext = moveOutAndLink(deviceA);
      const agreed = await getBranchHead(branch);
      await sync2AllAndAssertNoErrors(deviceA);
      expect(await getBranchHead(branch)).toBe(agreed);

      deviceB = await createSync2Client({ branch });
      await sync2AllAndAssertNoErrors(deviceB);
      expect(onDisk(deviceB, "Notes/ext/a.md")).toBe("base\n");
      write(deviceB, "Notes/ext/a.md", "B\n");
      await sync2AllAndAssertNoErrors(deviceB);
      expect(await readRemoteFile(branch, "Notes/ext/a.md")).toBe("B\n");

      await sync2AllAndAssertNoErrors(deviceA);
      expect(fs.readFileSync(path.join(ext, "a.md"), "utf-8")).toBe("base\n");
      expect(deviceA.hotMeta.getRecheckLinks()).toEqual(["Notes/ext"]);
      const head = await getBranchHead(branch);
      if (head === null) throw new Error("no head");
      return { ext, head };
    };

    it(
      "🔑 the link removed and the folder put back unchanged: the other device's change arrives; nothing is sent; the name is dropped",
      async () => {
        const { ext, head } = await heldWhileBChanges();

        fs.unlinkSync(path.join(deviceA!.vaultPath, "Notes/ext"));
        fs.cpSync(ext, path.join(deviceA!.vaultPath, "Notes/ext"), { recursive: true });
        await sync2AllAndAssertNoErrors(deviceA!);
        expect(onDisk(deviceA!, "Notes/ext/a.md")).toBe("B\n");
        expect(deviceA!.hotMeta.getRecheckLinks()).toEqual([]);
        expect(await getBranchHead(branch)).toBe(head);

        // And it stays so: the next Sync sends nothing.
        await sync2AllAndAssertNoErrors(deviceA!);
        expect(onDisk(deviceA!, "Notes/ext/a.md")).toBe("B\n");
        expect(await getBranchHead(branch)).toBe(head);
        expect(fs.readFileSync(path.join(ext, "a.md"), "utf-8")).toBe("base\n");
      },
      300_000,
    );

    it(
      "the link removed and nothing put back: as an ordinary receive — the other device's version kept on GitHub and as a conflict copy here",
      async () => {
        const { ext } = await heldWhileBChanges();

        fs.unlinkSync(path.join(deviceA!.vaultPath, "Notes/ext"));
        await sync2AllAndAssertNoErrors(deviceA!);
        expect(await readRemoteFile(branch, "Notes/ext/a.md")).toBe("B\n");
        const here = fs.existsSync(path.join(deviceA!.vaultPath, "Notes/ext"))
          ? fs.readdirSync(path.join(deviceA!.vaultPath, "Notes/ext"))
          : [];
        const copies = here.filter((n) => n.includes(".conflict-"));
        expect(copies).toHaveLength(1);
        expect(onDisk(deviceA!, `Notes/ext/${copies[0]}`)).toBe("B\n");
        expect(deviceA!.hotMeta.getRecheckLinks()).toEqual([]);
        expect(fs.readFileSync(path.join(ext, "a.md"), "utf-8")).toBe("base\n");
      },
      300_000,
    );
  },
);
