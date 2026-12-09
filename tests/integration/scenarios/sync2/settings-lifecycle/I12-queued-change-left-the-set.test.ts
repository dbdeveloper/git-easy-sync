import { describe, it, beforeAll, beforeEach, afterEach, expect } from "vitest";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getDefaultBranchHead,
  integrationEnabled,
  readRemoteFile,
  uniqueBranchName,
} from "../../../helpers";
import { createSync2Client, Sync2TestClient, sync2AllAndAssertNoErrors } from "../helpers";

// I12 — a change queued while its path was synchronized, and the path
// taken out of the set before the drain sends it.
//
// The Commit queues what it finds; the drain sent the queue as it was,
// so a plugin's data.json committed with "Sync plugins data.json" on still
// went to GitHub after the person had turned the switch off. The drain
// now asks every queued entry the Commit's own question with its own
// operation's answer, and an entry that is out is not sent (owner,
// 2026-12-06/08). The shape is fixed here — Commit, the switch, then a
// drain alone — because a full Sync commits and drains in one go.

const DATA = ".obsidian/plugins/foo/data.json";

describe.skipIf(!integrationEnabled())("sync2 I12 — a queued change whose path left the set is not sent", () => {
  let a: Sync2TestClient | undefined;
  let branch: string;

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  beforeEach(async () => {
    branch = uniqueBranchName("sync2-i12-queued-out");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
  });

  afterEach(async () => {
    a?.cleanup();
    await deleteBranchIfExists(branch);
  });

  it("🔑 a plugin's data.json committed with the switch on, the switch then off → the drain does not send it; the rest of the batch goes", async () => {
    a = await createSync2Client({ branch, syncConfigDir: true, pushPluginsDataJson: true });
    await a.invariants.enforce();
    await a.vault.adapter.mkdir(".obsidian/plugins/foo");
    await a.vault.adapter.write(DATA, '{"a":1}\n');
    await a.vault.adapter.write("note.md", "a note\n");
    await sync2AllAndAssertNoErrors(a);
    expect(await readRemoteFile(branch, DATA)).toBe('{"a":1}\n');

    // A change to both, committed while the switch is still on…
    await a.vault.adapter.write(DATA, '{"a":2}\n');
    await a.vault.adapter.write("note.md", "a note, edited\n");
    await a.manager.commitOnly();

    // …then the switch off, as the settings tab does it: the value, then
    // the managed .gitignore files.
    a.settings.pushPluginsDataJson = false;
    await a.invariants.enforce();

    expect(await a.manager.resumeQueue()).toBe("done");
    expect(await readRemoteFile(branch, DATA)).toBe('{"a":1}\n');
    expect(await readRemoteFile(branch, "note.md")).toBe("a note, edited\n");

    // And later syncs do not send it either.
    await sync2AllAndAssertNoErrors(a);
    expect(await readRemoteFile(branch, DATA)).toBe('{"a":1}\n');
  });
});
