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
  getRemoteFileSha,
  integrationEnabled,
  readRemoteFile,
  uniqueBranchName,
} from "../../../helpers";
import { createSync2Client, Sync2TestClient, sync2AllAndAssertNoErrors } from "../helpers";

// D10 — a note moved on another device into a path THIS device does not
// synchronize: a folder behind a link here, or the settings folder with
// "Sync configs" off here. GitHub's comparison reports such a move as ONE
// entry, "renamed", with the old name in previous_filename; each test first
// checks that GitHub really did, so the test exercises that entry. For this
// device the move is a deletion of the old name, which it synchronizes, and
// a change of the new one, which it does not. Until 2026-12-20 the whole
// entry was skipped because of the new name, and the device kept the old
// note for good — and sent it back to GitHub at its next edit.
describe.skipIf(!integrationEnabled())(
  "sync2 D10 — a note moved on another device out of this device's synchronized set",
  () => {
    let deviceA: Sync2TestClient | undefined;
    let deviceB: Sync2TestClient | undefined;
    let branch: string;
    const outside: string[] = [];

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-d10-moved-out");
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

    const outsideFolder = (files: Record<string, string>): string => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), "git-easy-sync-int-ext-"));
      outside.push(d);
      for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(d, name), content, "utf-8");
      }
      return d;
    };
    const write = (c: Sync2TestClient, rel: string, content: string): void => {
      fs.mkdirSync(path.dirname(path.join(c.vaultPath, rel)), { recursive: true });
      fs.writeFileSync(path.join(c.vaultPath, rel), content, "utf-8");
    };
    const move = (c: Sync2TestClient, from: string, to: string): void => {
      fs.mkdirSync(path.dirname(path.join(c.vaultPath, to)), { recursive: true });
      fs.renameSync(path.join(c.vaultPath, from), path.join(c.vaultPath, to));
    };
    const onDisk = (c: Sync2TestClient, rel: string): string | null => {
      const abs = path.join(c.vaultPath, rel);
      return fs.existsSync(abs) ? fs.readFileSync(abs, "utf-8") : null;
    };
    // What device A's next drain will be told: the comparison from its own
    // last synced commit to the head, as GitHub answers it.
    const movesSeenByA = async (): Promise<Array<{ from?: string; to: string }>> => {
      const base = deviceA!.hotMeta.getLastSyncCommitSha();
      const head = await getBranchHead(branch);
      if (base === null || head === null) throw new Error("no anchor or no head");
      const cmp = await deviceA!.client.compare({ base, head, retry: true });
      return cmp.files
        .filter((f) => f.status === "renamed")
        .map((f) => ({ from: f.previous_filename, to: f.filename }));
    };

    it(
      "🔑 into a folder behind a link on this device: the old note is deleted here (into the Deleted bin); nothing is written into the link's target; nothing is sent",
      async () => {
        const ext = outsideFolder({ "x.md": "x\n" });
        deviceA = await createSync2Client({ branch });
        fs.mkdirSync(path.join(deviceA.vaultPath, "Notes"), { recursive: true });
        fs.symlinkSync(ext, path.join(deviceA.vaultPath, "Notes/ext"));
        write(deviceA, "Notes/a.md", "a\n");
        await sync2AllAndAssertNoErrors(deviceA);
        expect(await readRemoteFile(branch, "Notes/a.md")).toBe("a\n");
        expect(await getRemoteFileSha(branch, "Notes/ext/x.md")).toBeNull();

        deviceB = await createSync2Client({ branch });
        await sync2AllAndAssertNoErrors(deviceB);
        move(deviceB, "Notes/a.md", "Notes/ext/a.md");
        await sync2AllAndAssertNoErrors(deviceB);
        expect(await getRemoteFileSha(branch, "Notes/a.md")).toBeNull();
        expect(await readRemoteFile(branch, "Notes/ext/a.md")).toBe("a\n");
        expect(await movesSeenByA()).toEqual([{ from: "Notes/a.md", to: "Notes/ext/a.md" }]);
        const head = await getBranchHead(branch);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(onDisk(deviceA, "Notes/a.md")).toBeNull();
        expect(deviceA.deletedStore.list().some((d) => d.path === "Notes/a.md")).toBe(true);
        expect(fs.lstatSync(path.join(deviceA.vaultPath, "Notes/ext")).isSymbolicLink()).toBe(true);
        expect(fs.readdirSync(ext)).toEqual(["x.md"]);
        expect(await getBranchHead(branch)).toBe(head);

        // And it stays so: the next Sync brings nothing back.
        await sync2AllAndAssertNoErrors(deviceA);
        expect(onDisk(deviceA, "Notes/a.md")).toBeNull();
        expect(await getRemoteFileSha(branch, "Notes/a.md")).toBeNull();
        expect(await getBranchHead(branch)).toBe(head);
      },
      300_000,
    );

    it(
      "🔑 into the settings folder while \"Sync configs\" is off on this device: the old note is deleted here; the new one is not written; nothing is sent",
      async () => {
        deviceA = await createSync2Client({ branch, syncConfigDir: false });
        write(deviceA, "Notes/s.css", "body{}\n");
        await sync2AllAndAssertNoErrors(deviceA);
        expect(await readRemoteFile(branch, "Notes/s.css")).toBe("body{}\n");

        deviceB = await createSync2Client({ branch });
        await sync2AllAndAssertNoErrors(deviceB);
        move(deviceB, "Notes/s.css", ".obsidian/snippets/s.css");
        await sync2AllAndAssertNoErrors(deviceB);
        expect(await getRemoteFileSha(branch, "Notes/s.css")).toBeNull();
        expect(await readRemoteFile(branch, ".obsidian/snippets/s.css")).toBe("body{}\n");
        expect(await movesSeenByA()).toEqual([{ from: "Notes/s.css", to: ".obsidian/snippets/s.css" }]);
        const head = await getBranchHead(branch);

        await sync2AllAndAssertNoErrors(deviceA);
        expect(onDisk(deviceA, "Notes/s.css")).toBeNull();
        expect(onDisk(deviceA, ".obsidian/snippets/s.css")).toBeNull();
        expect(await getBranchHead(branch)).toBe(head);
      },
      300_000,
    );

    it(
      "the old note edited on this device before its Sync: the edit is kept and sent back under the old name (an edit beats a deletion); the moved copy stays",
      async () => {
        const ext = outsideFolder({ "x.md": "x\n" });
        deviceA = await createSync2Client({ branch });
        fs.mkdirSync(path.join(deviceA.vaultPath, "Notes"), { recursive: true });
        fs.symlinkSync(ext, path.join(deviceA.vaultPath, "Notes/ext"));
        write(deviceA, "Notes/a.md", "a\n");
        await sync2AllAndAssertNoErrors(deviceA);

        deviceB = await createSync2Client({ branch });
        await sync2AllAndAssertNoErrors(deviceB);
        move(deviceB, "Notes/a.md", "Notes/ext/a.md");
        await sync2AllAndAssertNoErrors(deviceB);
        expect(await movesSeenByA()).toEqual([{ from: "Notes/a.md", to: "Notes/ext/a.md" }]);

        write(deviceA, "Notes/a.md", "a edited on A\n");
        await sync2AllAndAssertNoErrors(deviceA);
        expect(onDisk(deviceA, "Notes/a.md")).toBe("a edited on A\n");
        expect(await readRemoteFile(branch, "Notes/a.md")).toBe("a edited on A\n");
        expect(await readRemoteFile(branch, "Notes/ext/a.md")).toBe("a\n");
        expect(fs.readdirSync(ext)).toEqual(["x.md"]);
      },
      300_000,
    );
  },
);
