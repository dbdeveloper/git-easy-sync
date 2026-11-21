// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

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
  uniqueBranchName,
  writeRemoteFile,
} from "../../../helpers";
import { findAllConflicts } from "../../../../../src/diff2/synthetic-detector";
import {
  createSync2Client,
  Sync2TestClient,
  resetKeepingSettings,
  sync2AllAndAssertNoErrors,
  trackedSiblingPathsFor,
} from "../helpers";

// I7 — owner, 2026-11-19 (option b'): a change of repository or branch
// clears the ledger, the baselines, the anchor and the branch name, but the
// vault keeps its conflict copies — possibly one the person wrote into. The
// first sync against the new branch makes the same conflict again for the
// same version, so the new copy's name is that copy's name. It used to be
// written over (the person's edit gone, not even in the Deleted bin); now
// the file under the name is kept as the copy. The unit suite models the
// wipe by hand (drain-conflicts.test.ts, "a leftover copy under the new
// copy's name is kept"); this is the real path: the identity check of a
// settings change, end to end.

describe.skipIf(!integrationEnabled())(
  "sync2 I7 — a branch switch keeps an edited conflict copy",
  () => {
    let client: Sync2TestClient | undefined;
    let branchA: string;
    let branchB: string;
    const conflictBranches: string[] = [];

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branchA = uniqueBranchName("sync2-i7-A");
      branchB = uniqueBranchName("sync2-i7-B");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branchA, head);
      conflictBranches.length = 0;
    });

    afterEach(async () => {
      client?.cleanup();
      await deleteBranchIfExists(branchA);
      await deleteBranchIfExists(branchB);
      for (const b of conflictBranches) await deleteBranchIfExists(b);
    });

    // Owner, 2026-11-21: the switch to B is the "Repository settings
    // changed" window's [Reset and continue] (resetKeepingSettings) — never
    // a field changed on the fly.
    it(
      "🔑 conflict on A, the person writes into the copy, switch to B (same version): the edited copy is kept",
      async () => {
        await writeRemoteFile(branchA, "note.md", "shared baseline\n", "[seed] baseline");
        client = await createSync2Client({ branch: branchA });
        await sync2AllAndAssertNoErrors(client);
        fs.writeFileSync(path.join(client.vaultPath, "note.md"), "ours version\n", "utf8");
        await writeRemoteFile(branchA, "note.md", "theirs version\n", "[web] divergent edit");
        await sync2AllAndAssertNoErrors(client);
        const copies = trackedSiblingPathsFor(client, "note.md");
        expect(copies).toHaveLength(1);
        const copy = copies[0];
        const cb = client.hotMeta.getConflictBranch()?.name;
        if (cb) conflictBranches.push(cb);

        const EDITED = "theirs version\nplus my own line\n";
        fs.writeFileSync(path.join(client.vaultPath, copy), EDITED, "utf8");

        // Branch B from A's head: the same version of note.md, by the same commit.
        const headA = await getBranchHead(branchA);
        if (!headA) throw new Error("branch A head missing");
        await createBranchFromHead(branchB, headA);
        client.settings.githubBranch = branchB;
        await resetKeepingSettings(client);
        // Right after the Reset, before any sync (owner, 2026-11-21: "check
        // that tracked becomes synthetic"): the record is gone, the copy is
        // still in the vault, and the conflict model now calls it synthetic.
        expect((await client.conflictStore.load()).entries.size).toBe(0);
        expect(fs.existsSync(path.join(client.vaultPath, copy))).toBe(true);
        const found = await findAllConflicts(client.vault, client.conflictStore);
        expect(found.entries.find((e) => e.siblingPath === copy)?.kind).toBe("synthetic");

        await sync2AllAndAssertNoErrors(client);
        const cb2 = client.hotMeta.getConflictBranch()?.name;
        if (cb2) conflictBranches.push(cb2);

        // The copy is still there, with the person's line.
        expect(fs.readFileSync(path.join(client.vaultPath, copy), "utf8")).toBe(EDITED);
        // And it is the conflict's tracked copy again.
        expect(trackedSiblingPathsFor(client, "note.md")).toEqual([copy]);
        expect(fs.readFileSync(path.join(client.vaultPath, "note.md"), "utf8")).toBe("ours version\n");
      },
      360_000,
    );
  },
);
