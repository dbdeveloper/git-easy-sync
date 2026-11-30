import { describe, it, beforeAll, beforeEach, afterEach, expect } from "vitest";
import * as fs from "fs";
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

// L6 — a Commit with "Consolidate commits" on, run while the drain takes its
// SENT batch out of the queue (owner, 2026-11-30). The drain used to remove
// the batch in place, and Obsidian's desktop removal goes entry by entry: a
// fold landing between the entries wrote into a folder about to vanish and
// its files left the queue with it. Now the batch leaves in one step (a
// rename into the staging area), removed there. The drain is held at each of
// those two steps while the Commit runs: the Commit's file must reach GitHub,
// and the sent batch must not be sent twice.
//
// Honest limit: the old in-place removal was ONE adapter call (fs.rm inside
// it), so no hold can stop it in the middle; this scenario pins the new
// steps end to end on real GitHub, it cannot go red on the old code. The
// interleaving itself is pinned in sync2-manager.test.ts (entry by entry).

type Adapter = Record<string, (...a: unknown[]) => Promise<unknown>>;
const MUTATING = ["write", "writeBinary", "append", "rename", "remove", "mkdir", "rmdir"];

function holdDiskWrite(c: Sync2TestClient, match: (method: string, p: string) => boolean) {
  // mock-obsidian's `adapter` is a getter that builds a NEW object on every
  // read: wrap one and pin it, or the plugin never meets the wrapper.
  const adapter = c.vault.adapter as unknown as Adapter;
  Object.defineProperty(c.vault, "adapter", { get: () => adapter, configurable: true });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const state = { held: null as string | null };
  for (const m of MUTATING) {
    const real = adapter[m].bind(adapter);
    adapter[m] = async (...a: unknown[]) => {
      const p = String(a[0]);
      if (state.held === null && match(m, p)) {
        state.held = p;
        await gate;
      }
      return real(...a);
    };
  }
  return { state, release: () => release() };
}

async function waitFor(cond: () => boolean, ms = 60_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!integrationEnabled())("sync2 L6 — a Commit while the drain takes its sent batch out", () => {
  let client: Sync2TestClient | undefined;
  let branch: string;

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  beforeEach(async () => {
    branch = uniqueBranchName("sync2-l6-commit-during-removal");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
  });

  afterEach(async () => {
    client?.cleanup();
    client = undefined;
    await deleteBranchIfExists(branch);
  });

  const steps = [
    ["before the batch leaves the queue", (m: string, p: string) => m === "rename" && /\/\.runtime\/push-queue\/\d{17}$/.test(p)],
    ["after it left, before it is removed", (m: string, p: string) => m === "rmdir" && /\/push-queue-staging\/\d{17}\.removed$/.test(p)],
  ] as const;

  it.each(steps)(
    "🔑 the drain held %s → the Commit's file reaches GitHub, the sent one is not sent again",
    async (_step, match) => {
      const c = await createSync2Client({ branch, consolidateCommits: true });
      client = c;
      await sync2AllAndAssertNoErrors(c);
      fs.writeFileSync(path.join(c.vaultPath, "sent.md"), "sent\n");
      await c.manager.commitOnly();

      const hold = holdDiskWrite(c, match);
      const drain = c.manager.resumeQueue().then(
        () => "settled",
        (e) => `failed: ${e}`,
      );
      await waitFor(() => hold.state.held !== null);
      const headAfterPush = await getBranchHead(branch);
      expect(await readRemoteFile(branch, "sent.md")).toBe("sent\n");

      fs.writeFileSync(path.join(c.vaultPath, "late.md"), "late\n");
      await c.manager.commitOnly(); // the fold runs while the drain is held
      hold.release();
      expect(await drain).toBe("settled");

      await sync2AllAndAssertNoErrors(c);
      expect(await readRemoteFile(branch, "late.md")).toBe("late\n");
      const head = await getBranchHead(branch);
      await sync2AllAndAssertNoErrors(c);
      expect(await getBranchHead(branch), "nothing left to send").toBe(head);
      expect(headAfterPush, "the sent batch was pushed once, before the hold").not.toBeNull();
    },
    300_000,
  );
});
