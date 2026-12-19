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

// Which dot-paths an operation covers is read when it starts and kept to its
// end (owner, 2026-11-30, chapter 3). It used to be ONE set for the whole
// plugin, replaced by every operation that started: here device A's Commit
// lists its vault before the person's opt-in of `.myconfig/` reaches A; two
// drains run while that Commit is held between its listing and its baseline
// pass — the first pulls the new root .gitignore, the second (now covering
// `.myconfig/`) pulls `.myconfig/a.md` from device B. Judged by the second
// drain's set, the Commit took the file it never listed for deleted; the
// next drain deleted it on GitHub, and B deleted its own copy. (A full Sync
// would hide it: its Commit records the file again before the drain sends
// the deletion — so the scenario sends with a drain alone.) With its own
// set, the Commit forgets the path, and the next Commit records the file
// again: GitHub and B keep it.

describe.skipIf(!integrationEnabled())("sync2 — the dot-path set belongs to each operation", () => {
  let a: Sync2TestClient | undefined;
  let b: Sync2TestClient | undefined;
  let branch: string;

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  beforeEach(async () => {
    branch = uniqueBranchName("sync2-dot-scope");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
  });

  afterEach(async () => {
    a?.cleanup();
    b?.cleanup();
    await deleteBranchIfExists(branch);
  });

  it("🔑 drains pull an opt-in and its file while A's Commit is mid-scan → the file is not deleted on GitHub", async () => {
    a = await createSync2Client({ branch });
    b = await createSync2Client({ branch });
    await sync2AllAndAssertNoErrors(a);
    await sync2AllAndAssertNoErrors(b);
    await sync2AllAndAssertNoErrors(a);

    // B opts `.myconfig/` in; the file under it comes later.
    const rules = await b.vault.adapter.read(".gitignore");
    await b.vault.adapter.write(".gitignore", `${rules.replace(/\n*$/, "\n")}!/.myconfig/\n`);
    await sync2AllAndAssertNoErrors(b);

    // A's Commit: held at its first "is this path synced?" — after its
    // listing, before its baseline pass. That question is the rules one,
    // which Pass 1 asks of every listed file (checkSyncable adds the link
    // question, which Pass 1 asks only of the files it acts on — so a hold
    // there would never come here, and the test would wait forever).
    const detector = a.detector as unknown as {
      rulesAllow(p: string, scope: unknown): Promise<boolean>;
    };
    const askRules = detector.rulesAllow.bind(detector);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    detector.rulesAllow = async (p, scope) => {
      if (!held) {
        held = true;
        await gate;
      }
      return askRules(p, scope);
    };
    const commit = a.manager.commitOnly();
    while (!held) await new Promise((r) => setTimeout(r, 10));

    expect(await a.manager.resumeQueue()).toBe("done"); // pulls the opt-in
    expect(await a.vault.adapter.read(".gitignore")).toContain("!/.myconfig/");
    await b.vault.adapter.mkdir(".myconfig");
    await b.vault.adapter.write(".myconfig/a.md", "B's settings\n");
    await sync2AllAndAssertNoErrors(b);
    expect(await readRemoteFile(branch, ".myconfig/a.md")).toBe("B's settings\n");
    expect(await a.manager.resumeQueue()).toBe("done"); // pulls the file
    expect(fs.readFileSync(path.join(a.vaultPath, ".myconfig/a.md"), "utf8")).toBe("B's settings\n");

    release();
    await commit;
    // A drain alone sends what that Commit recorded — before any later
    // Commit could record the file again.
    expect(await a.manager.resumeQueue()).toBe("done");
    expect(await listRemoteFiles(branch)).toContain(".myconfig/a.md");
    await sync2AllAndAssertNoErrors(b);
    expect(fs.readFileSync(path.join(b.vaultPath, ".myconfig/a.md"), "utf8")).toBe("B's settings\n");

    await sync2AllAndAssertNoErrors(a);
    await sync2AllAndAssertNoErrors(a);
    expect(await readRemoteFile(branch, ".myconfig/a.md")).toBe("B's settings\n");
    expect(fs.readFileSync(path.join(a.vaultPath, ".myconfig/a.md"), "utf8")).toBe("B's settings\n");
  });
});
