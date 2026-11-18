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
  installRequestFaultInjector,
  integrationEnabled,
  readRemoteFile,
  removeRemoteFile,
  respondForFirstN,
  uniqueBranchName,
  writeRemoteFile,
} from "../../../helpers";
import {
  createSync2Client,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
  trackedSiblingPathsFor,
} from "../helpers";
import { calculateGitBlobSHA } from "../../../../../src/utils";

// Two conflict paths the unit suite pins against a fake GitHub
// (drain-conflicts.test.ts), here end to end in both sync shapes:
//
// 1. Owner, 2026-11-18: the other side's version is DELETED on GitHub
//    while the file is in conflict → nothing is left to choose, our
//    version wins (edited here, deleted there), the conflict closes, and
//    the next sync puts our version back on main and joins the branch.
// 2. A copy update the drain had to skip (the new version's blob
//    answered 404 once) is done by the NEXT sync: the re-ask reaches a
//    path in conflict.

const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

describe.skipIf(!integrationEnabled())(
  "sync2 conflict — the other side deletes; a skipped copy update is redone",
  () => {
    let client: Sync2TestClient | undefined;
    let branch: string;
    let conflictBranch: string | null = null;

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-conflict-rdel");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
      conflictBranch = null;
    });

    afterEach(async () => {
      installRequestFaultInjector(null);
      client?.cleanup();
      await deleteBranchIfExists(branch);
      if (conflictBranch !== null) await deleteBranchIfExists(conflictBranch);
    });

    const intoConflict = async (): Promise<string> => {
      await writeRemoteFile(branch, "note.md", "shared baseline\n", "[seed] baseline");
      client = await createSync2Client({ branch });
      await sync2AllAndAssertNoErrors(client);
      fs.writeFileSync(path.join(client.vaultPath, "note.md"), "ours version\n", "utf8");
      await writeRemoteFile(branch, "note.md", "theirs version\n", "[web] divergent edit");
      await sync2AllAndAssertNoErrors(client);
      const copies = trackedSiblingPathsFor(client, "note.md");
      expect(copies).toHaveLength(1);
      conflictBranch = client.hotMeta.getConflictBranch()?.name ?? null;
      expect(conflictBranch).not.toBeNull();
      return copies[0];
    };

    it(
      "🔑 the other side deletes the file → the conflict closes, the EDITED copy goes to the Deleted bin; the next sync puts ours on main and joins the branch",
      async () => {
        const copy = await intoConflict();
        // The person had already written into the copy (e.g. a partial
        // merge saved with ← in the diff-editor).
        const EDITED = "theirs version\nplus my own line\n";
        fs.writeFileSync(path.join(client!.vaultPath, copy), EDITED, "utf8");
        await removeRemoteFile(branch, "note.md", "[web] withdraw theirs");

        await sync2AllAndAssertNoErrors(client!);
        expect(client!.conflictStore.hasBase("note.md")).toBe(false);
        expect(fs.existsSync(path.join(client!.vaultPath, copy))).toBe(false);
        expect(fs.readFileSync(path.join(client!.vaultPath, "note.md"), "utf8")).toBe("ours version\n");
        // The copy's bytes are in the bin (owner, 2026-11-18), readable
        // after the drain's own sweep.
        const captured = client!.deletedStore.list().find((r) => r.path === copy);
        expect(captured).toBeDefined();
        const blob = path.join(
          client!.vaultPath,
          ".obsidian/plugins/git-easy-sync/.runtime/sync_store",
          captured!.sha,
        );
        expect(fs.readFileSync(blob, "utf8")).toBe(EDITED);

        // In the one-click shape the Commit ran before the drain that
        // closed the conflict, so ours goes out with the next sync.
        await sync2AllAndAssertNoErrors(client!);
        expect(await readRemoteFile(branch, "note.md")).toBe("ours version\n");
        expect(await getBranchHead(conflictBranch!)).toBeNull();
        // DELIBERATE (owner, 2026-11-18: short retention is by design):
        // the next successful drain prunes the record.
        expect(client!.deletedStore.list().find((r) => r.path === copy)).toBeUndefined();
      },
      300_000,
    );

    it(
      "🔑 a copy update skipped once (the new version's blob 404s) is done by the next sync",
      async () => {
        const copy = await intoConflict();
        const V2 = "theirs version 2\n";
        await writeRemoteFile(branch, "note.md", V2, "[web] another edit");
        const v2Sha = await calculateGitBlobSHA(enc(V2));
        installRequestFaultInjector(
          respondForFirstN(
            (url, method) => method === "GET" && url.includes(`/git/blobs/${v2Sha}`),
            1,
            { status: 404, body: '{"message":"Not Found"}' },
          ),
        );

        await sync2AllAndAssertNoErrors(client!);
        // Skipped: the copy still holds the first version.
        expect(fs.readFileSync(path.join(client!.vaultPath, copy), "utf8")).toBe("theirs version\n");

        installRequestFaultInjector(null);
        await sync2AllAndAssertNoErrors(client!);
        const copies = trackedSiblingPathsFor(client!, "note.md");
        expect(copies).toHaveLength(1);
        expect(fs.readFileSync(path.join(client!.vaultPath, copies[0]), "utf8")).toBe(V2);
        expect(fs.readFileSync(path.join(client!.vaultPath, "note.md"), "utf8")).toBe("ours version\n");
      },
      300_000,
    );
  },
);
