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

// I10 — "Sync configs" turned back on while a Commit is mid-scan.
//
// An operation reads "Sync configs" and "Sync plugins data.json" when it
// starts and keeps them to its end (owner, 2026-11-30, chapter 3). Read
// live, the first Commit after the person turned "Sync configs" off
// listed the vault without the config folder; the person turned it back
// on (the settings tab rewrites the managed .gitignore at once) before
// that Commit's baseline pass, which then took every config file with a
// baseline for deleted. A drain alone sent the deletions to GitHub. (A
// full Sync would hide it: its Commit records the files again before its
// drain sends.)

describe.skipIf(!integrationEnabled())("sync2 I10 — \"Sync configs\" turned back on mid-Commit", () => {
  let a: Sync2TestClient | undefined;
  let branch: string;

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  beforeEach(async () => {
    branch = uniqueBranchName("sync2-i10-cfg-mid");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
  });

  afterEach(async () => {
    a?.cleanup();
    await deleteBranchIfExists(branch);
  });

  it("🔑 turned back on between the Commit's listing and its baseline pass → the config files stay on GitHub", async () => {
    const css = "p { color: teal; }\n";
    a = await createSync2Client({ branch });
    await a.vault.adapter.mkdir(".obsidian/snippets");
    await a.vault.adapter.write(".obsidian/snippets/a.css", css);
    await a.vault.adapter.write("note.md", "a note\n");
    await sync2AllAndAssertNoErrors(a);
    expect(await readRemoteFile(branch, ".obsidian/snippets/a.css")).toBe(css);

    // The person turns "Sync configs" off — as the settings tab does it:
    // the value (which also turns "Sync plugins data.json" off), then the
    // managed .gitignore files.
    a.settings.syncConfigDir = false;
    a.settings.pushPluginsDataJson = false;
    await a.invariants.enforce();

    // The first Commit after that: held at its first "is this path
    // synced?" — after its listing, before its baseline pass.
    const detector = a.detector;
    const check = detector.checkSyncable.bind(detector);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    detector.checkSyncable = async (p, scope) => {
      if (!held) {
        held = true;
        await gate;
      }
      return check(p, scope);
    };
    const commit = a.manager.commitOnly();
    while (!held) await new Promise((r) => setTimeout(r, 10));

    // …and back on, before that Commit goes on.
    a.settings.syncConfigDir = true;
    await a.invariants.enforce();
    release();
    await commit;

    // A drain alone sends what that Commit recorded — before any later
    // Commit could record the files again.
    expect(await a.manager.resumeQueue()).toBe("done");
    expect(await listRemoteFiles(branch)).toContain(".obsidian/snippets/a.css");

    await sync2AllAndAssertNoErrors(a);
    await sync2AllAndAssertNoErrors(a);
    expect(await readRemoteFile(branch, ".obsidian/snippets/a.css")).toBe(css);
    expect(fs.readFileSync(path.join(a.vaultPath, ".obsidian/snippets/a.css"), "utf8")).toBe(css);
  });
});
