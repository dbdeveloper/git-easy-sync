import {
  describe,
  it,
  beforeAll,
  beforeEach,
  afterEach,
  expect,
} from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getBranchHead,
  getDefaultBranchHead,
  getRemoteFileSha,
  integrationEnabled,
  listRemoteEntries,
  readRemoteFile,
  uniqueBranchName,
} from "../../../helpers";
import {
  createSync2Client,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
} from "../helpers";

// LINKS-TESTS.md §5, I1–I3 — a link in the settings folder against the real
// GitHub. On the computer such a link counts as the vault's own folder
// (docs/tasks/LINKS.md Р15): its content travels as ordinary files, other
// devices get ordinary files, it never goes to GitHub as a link. A dead one
// is held: nothing sent, nothing deleted. A target that is there but empty,
// or a link removed by hand, deletes its files everywhere.
//
// The suite helper's leftover check does not enter a link (it lists with
// readdir's types), so each test looks into the target itself.

const SNIPPETS = ".obsidian/snippets";
const S = `${SNIPPETS}/s.css`;
const T = `${SNIPPETS}/t.css`;

describe.skipIf(!integrationEnabled())(
  "sync2 links — a link in the settings folder (I1–I3)",
  () => {
    let deviceA: Sync2TestClient | undefined;
    let deviceB: Sync2TestClient | undefined;
    let branch: string;
    const outside: string[] = [];

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-links-settings");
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

    // A folder outside every vault, e.g. one shared by two vaults.
    const outsideFolder = (files: Record<string, string>): string => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), "git-easy-sync-int-ext-"));
      outside.push(d);
      for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(d, name), content, "utf-8");
      }
      return d;
    };
    const linkSnippets = (c: Sync2TestClient, target: string): void => {
      fs.mkdirSync(path.join(c.vaultPath, ".obsidian"), { recursive: true });
      fs.symlinkSync(target, path.join(c.vaultPath, SNIPPETS));
    };
    const isLink = (c: Sync2TestClient, rel: string): boolean =>
      fs.lstatSync(path.join(c.vaultPath, rel)).isSymbolicLink();
    const onDisk = (c: Sync2TestClient, rel: string): string | null => {
      const abs = path.join(c.vaultPath, rel);
      return fs.existsSync(abs) ? fs.readFileSync(abs, "utf-8") : null;
    };
    const leftovers = (dir: string): string[] =>
      fs.readdirSync(dir).filter((n) => n.includes(".ges-tmp") || n.includes(".ges-bak"));
    const linksOnGitHub = async (): Promise<string[]> =>
      (await listRemoteEntries(branch)).filter((e) => e.mode === "120000").map((e) => e.path);

    it(
      "I1 — the link's content goes as ordinary files; the other device gets ordinary files; its edit comes back into the target, the link stays",
      async () => {
        const ext = outsideFolder({ "s.css": "body{}\n" });
        deviceA = await createSync2Client({ branch });
        linkSnippets(deviceA, ext);
        await sync2AllAndAssertNoErrors(deviceA);
        expect(await readRemoteFile(branch, S)).toBe("body{}\n");
        expect((await listRemoteEntries(branch)).find((e) => e.path === S)?.mode).toBe("100644");
        expect(await linksOnGitHub()).toEqual([]);

        deviceB = await createSync2Client({ branch });
        await sync2AllAndAssertNoErrors(deviceB);
        expect(isLink(deviceB, SNIPPETS)).toBe(false);
        expect(onDisk(deviceB, S)).toBe("body{}\n");

        fs.writeFileSync(path.join(deviceB.vaultPath, S), "body{color:red}\n", "utf-8");
        await sync2AllAndAssertNoErrors(deviceB);
        expect(await readRemoteFile(branch, S)).toBe("body{color:red}\n");

        await sync2AllAndAssertNoErrors(deviceA);
        expect(fs.readFileSync(path.join(ext, "s.css"), "utf-8")).toBe("body{color:red}\n");
        expect(isLink(deviceA, SNIPPETS)).toBe(true);
        expect(fs.readlinkSync(path.join(deviceA.vaultPath, SNIPPETS))).toBe(ext);
        expect(leftovers(ext)).toEqual([]);

        // Nothing goes back: the version written into the target is the
        // version on record.
        const head = await getBranchHead(branch);
        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getBranchHead(branch)).toBe(head);
        expect(await linksOnGitHub()).toEqual([]);
      },
      300_000,
    );

    it(
      "I2 — a dead link: nothing deleted on GitHub, no error; the target back: nothing sent",
      async () => {
        const ext = outsideFolder({ "s.css": "body{}\n" });
        deviceA = await createSync2Client({ branch });
        linkSnippets(deviceA, ext);
        await sync2AllAndAssertNoErrors(deviceA);
        const sha = await getRemoteFileSha(branch, S);
        expect(sha).not.toBeNull();
        const head = await getBranchHead(branch);

        const unplugged = `${ext}-unplugged`;
        fs.renameSync(ext, unplugged); // the disk is gone: the link is dead
        outside.push(unplugged);
        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getRemoteFileSha(branch, S)).toBe(sha);
        expect(await getBranchHead(branch)).toBe(head);
        expect(isLink(deviceA, SNIPPETS)).toBe(true);
        expect(fs.existsSync(ext)).toBe(false); // nothing made where the target was

        fs.renameSync(unplugged, ext);
        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getBranchHead(branch)).toBe(head);
        expect(fs.readFileSync(path.join(ext, "s.css"), "utf-8")).toBe("body{}\n");
      },
      300_000,
    );

    it(
      "I3 — the target there but emptied: its files are deleted on GitHub and on the other device; the link and the target stay",
      async () => {
        const ext = outsideFolder({ "s.css": "body{}\n", "t.css": "p{}\n" });
        deviceA = await createSync2Client({ branch });
        linkSnippets(deviceA, ext);
        await sync2AllAndAssertNoErrors(deviceA);
        deviceB = await createSync2Client({ branch });
        await sync2AllAndAssertNoErrors(deviceB);
        expect(onDisk(deviceB, S)).toBe("body{}\n");
        expect(onDisk(deviceB, T)).toBe("p{}\n");

        fs.rmSync(path.join(ext, "s.css"));
        fs.rmSync(path.join(ext, "t.css"));
        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getRemoteFileSha(branch, S)).toBeNull();
        expect(await getRemoteFileSha(branch, T)).toBeNull();
        expect(isLink(deviceA, SNIPPETS)).toBe(true);
        expect(fs.statSync(ext).isDirectory()).toBe(true);

        await sync2AllAndAssertNoErrors(deviceB);
        expect(onDisk(deviceB, S)).toBeNull();
        expect(onDisk(deviceB, T)).toBeNull();
      },
      300_000,
    );

    it(
      "I3 — the link removed by hand: its files are deleted on GitHub and on the other device; the target outside is untouched",
      async () => {
        const ext = outsideFolder({ "s.css": "body{}\n" });
        deviceA = await createSync2Client({ branch });
        linkSnippets(deviceA, ext);
        await sync2AllAndAssertNoErrors(deviceA);
        deviceB = await createSync2Client({ branch });
        await sync2AllAndAssertNoErrors(deviceB);
        expect(onDisk(deviceB, S)).toBe("body{}\n");

        fs.unlinkSync(path.join(deviceA.vaultPath, SNIPPETS));
        await sync2AllAndAssertNoErrors(deviceA);
        expect(await getRemoteFileSha(branch, S)).toBeNull();
        expect(fs.readFileSync(path.join(ext, "s.css"), "utf-8")).toBe("body{}\n");

        await sync2AllAndAssertNoErrors(deviceB);
        expect(onDisk(deviceB, S)).toBeNull();
      },
      300_000,
    );
  },
);
