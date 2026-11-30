import { describe, it, beforeAll, beforeEach, afterEach, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getDefaultBranchHead,
  integrationEnabled,
  listRemoteFiles,
  readRemoteFile,
  uniqueBranchName,
} from "../../../helpers";
import { createSync2Client, Sync2TestClient, sync2AllAndAssertNoErrors } from "../helpers";

// A forbidden char in a FOLDER's name (owner, 2026-11-30, option б). The
// Commit makes every path safe, folders included, so the notes of
// "Проєкти [2024]/" go to "Проєкти ［2024］/". Obsidian's rename makes no
// folder (read from its 1.14.5 code) and since 2026-11-30 neither does the
// fixture; before the fix the rename failed inside the scan and every Commit
// failed. Now the safe folder is made, only the files that sync move into it,
// and the old folder goes once nothing is left in it — a file .gitignore
// keeps out of sync stays under the rule that names it.
describe.skipIf(!integrationEnabled())("sync2 — a forbidden char in a folder name", () => {
  let client: Sync2TestClient | undefined;
  let branch: string;
  const OLD = "Проєкти [2024]";
  const SAFE = "Проєкти ［2024］";

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  beforeEach(async () => {
    branch = uniqueBranchName("sync2-forbidden-folder");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
  });

  afterEach(async () => {
    client?.cleanup();
    client = undefined;
    await deleteBranchIfExists(branch);
  });

  const put = (c: Sync2TestClient, p: string, s: string) => {
    fs.mkdirSync(path.dirname(path.join(c.vaultPath, p)), { recursive: true });
    fs.writeFileSync(path.join(c.vaultPath, p), s);
  };

  it("🔑 its notes reach GitHub under the safe folder name; the emptied old folder goes; the next Sync sends nothing", async () => {
    const c = await createSync2Client({ branch });
    client = c;
    put(c, `${OLD}/a.md`, "a\n");
    put(c, `${OLD}/sub/b.md`, "b\n");
    await sync2AllAndAssertNoErrors(c);

    expect(await readRemoteFile(branch, `${SAFE}/a.md`)).toBe("a\n");
    expect(await readRemoteFile(branch, `${SAFE}/sub/b.md`)).toBe("b\n");
    expect((await listRemoteFiles(branch)).filter((p) => p.startsWith(`${OLD}/`))).toEqual([]);
    expect(fs.existsSync(path.join(c.vaultPath, OLD))).toBe(false);
    expect(fs.readFileSync(path.join(c.vaultPath, `${SAFE}/sub/b.md`), "utf8")).toBe("b\n");

    const before = await listRemoteFiles(branch);
    await sync2AllAndAssertNoErrors(c);
    expect((await listRemoteFiles(branch)).sort()).toEqual(before.sort());
  }, 300_000);

  it("🔑 a file .gitignore keeps out of sync stays in the old folder; only the synced note moves", async () => {
    const c = await createSync2Client({ branch });
    client = c;
    await sync2AllAndAssertNoErrors(c);
    await c.vault.adapter.write(".gitignore", "secret.md\n");
    put(c, `${OLD}/a.md`, "a\n");
    put(c, `${OLD}/secret.md`, "s\n");
    await sync2AllAndAssertNoErrors(c);

    expect(await readRemoteFile(branch, `${SAFE}/a.md`)).toBe("a\n");
    const remote = await listRemoteFiles(branch);
    expect(remote.some((p) => p.endsWith("secret.md"))).toBe(false);
    expect(fs.readFileSync(path.join(c.vaultPath, `${OLD}/secret.md`), "utf8")).toBe("s\n");
  }, 300_000);
});
