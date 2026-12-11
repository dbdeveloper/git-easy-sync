import { describe, it, beforeAll, beforeEach, afterEach, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getDefaultBranchHead,
  integrationEnabled,
  uniqueBranchName,
  writeRemoteFile,
} from "../../../helpers";
import { createSync2Client, Sync2TestClient, sync2AllAndAssertNoErrors } from "../helpers";
import { readDoneMarker, runMigrationFull, type MigrationDeps } from "../../../../../src/sync2/gitignore-migration";
import {
  deleteMigratedFromRemote,
  type RemoteCleanupClient,
} from "../../../../../src/sync2/gitignore-remote-cleanup";
import { removeResetMarker, resetRuntimeState } from "../../../../../src/sync2/reset";

// A nested `.gitignore` the collection moved aside is removed from GitHub
// by the first sync after it — even when a Reset came in between (owner,
// 2026-12-09: "collection → Reset → Sync → gone").
//
// The list of what GitHub still owes a removal lives in `.runtime/`, which
// a Reset wipes. Before the fix the Reset lost it, and the old file stayed
// on GitHub for good: the plugin never sends or pulls a nested `.gitignore`,
// so nothing else ever touches it. Every collection now rebuilds the list
// from the `.bak` files on disk.
//
// Only this test sees the whole path on real GitHub. The nested file is
// planted on GitHub directly — the plugin itself never sends one — as a
// repository that git wrote would have it, and the vault holds the same
// file, as a clone of it would.
//
// Each step is the one main.ts takes: the collection runs before any sync
// (the gate); the person accepts its proposal (sync waits until then); the
// Reset is the Reset button's core; the gate runs the collection again
// (no done marker after the Reset); the removal follows a sync that ended
// done, neither cancelled nor failed.

const SELF = "git-easy-sync";

describe.skipIf(!integrationEnabled())(
  "a nested .gitignore moved aside leaves GitHub after a Reset",
  () => {
    let client: Sync2TestClient | undefined;
    let branch: string;

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("gi-nested-reset");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
    });

    afterEach(async () => {
      client?.cleanup();
      await deleteBranchIfExists(branch);
    });

    it(
      "🔑 collection → proposal accepted → Reset → collection → Sync → the old file is gone from GitHub",
      async () => {
        await writeRemoteFile(branch, "a/.gitignore", "build\n", "nested .gitignore, as git wrote it");
        await writeRemoteFile(branch, "a/note.md", "n\n", "a note beside it");

        client = await createSync2Client({ branch });
        const c = client;
        fs.mkdirSync(path.join(c.vaultPath, "a"), { recursive: true });
        fs.writeFileSync(path.join(c.vaultPath, "a/.gitignore"), "build\n");
        fs.writeFileSync(path.join(c.vaultPath, "a/note.md"), "n\n");

        const deps: MigrationDeps = {
          vault: c.vault,
          configDir: c.vault.configDir,
          selfPluginId: SELF,
          // Which folders git would skip: none here, and the walk's own
          // reading of the rules is not what this test is about.
          dirIgnored: () => false,
          nowMs: () => Date.now(),
          enforce: () => c.invariants.enforce(),
        };

        // 1. The collection, before any sync.
        const first = await runMigrationFull(deps);
        expect(first.kind).toBe("migrated");
        expect(fs.existsSync(path.join(c.vaultPath, "a/.gitignore.bak"))).toBe(true);
        expect(fs.existsSync(path.join(c.vaultPath, "a/.gitignore"))).toBe(false);

        // 2. The person accepts the proposal: it becomes the root file.
        const proposal = first.conflictPath!;
        const proposed = fs.readFileSync(path.join(c.vaultPath, proposal), "utf8");
        expect(proposed).toContain("a/**/build");
        fs.writeFileSync(path.join(c.vaultPath, ".gitignore"), proposed);
        fs.rmSync(path.join(c.vaultPath, proposal));

        // 3. Reset, before any sync — the list of what GitHub owes goes
        // with `.runtime/`.
        const outcome = await resetRuntimeState({
          vault: c.vault,
          selfPluginId: SELF,
          cancelDrain: () => c.manager.cancelDrain(),
          isDrainRunning: () => c.manager.isDrainRunning(),
          reinitStores: async () => {
            await c.hotMeta.load();
            await c.baselines.clear();
            await c.conflictStore.load();
          },
        });
        expect(outcome).toBe("done");
        await removeResetMarker(c.vault, SELF);
        expect(await readDoneMarker(deps)).toBeNull();

        // 4. The gate runs the collection again: nothing new to collect,
        // and the list comes back from `a/.gitignore.bak`.
        expect((await runMigrationFull(deps)).kind).toBe("nothing-found");
        expect((await readDoneMarker(deps))?.remotePending).toEqual(["a/.gitignore"]);

        // 5. The sync, then the removal — on main.ts's terms.
        await sync2AllAndAssertNoErrors(c);
        expect(c.manager.wasLastDrainCancelled()).toBe(false);
        expect(c.manager.wasLastDrainFailed()).toBe(false);

        // The tree is read by the SHA of the removal's own commit: a read
        // of the branch by name may still answer the commit before it.
        let removalCommit: string | null = null;
        const gh = c.client;
        const spy: RemoteCleanupClient = {
          getBranchHeadSha: (a) => gh.getBranchHeadSha(a),
          getCommit: (a) => gh.getCommit(a),
          getRepoTree: (a) => gh.getRepoTree(a),
          pushCommitToBranch: async (a) => {
            const r = await gh.pushCommitToBranch(a);
            removalCommit = r.sha;
            return r;
          },
        };
        const r = await deleteMigratedFromRemote({
          migration: deps,
          client: spy,
          branch,
          deviceLabel: "int-test",
        });
        expect(r.outcome).toBe("deleted");
        expect(r.deleted).toEqual(["a/.gitignore"]);
        expect((await readDoneMarker(deps))?.remotePending).toEqual([]);

        expect(removalCommit).not.toBeNull();
        const commit = await gh.getCommit({ sha: removalCommit!, retry: true });
        const tree = await gh.getRepoTree({ sha: commit.tree.sha, retry: true });
        const files = tree.files.map((f) => f.path);
        expect(files).not.toContain("a/.gitignore");
        // Only that file: its neighbour and the root file stay.
        expect(files).toContain("a/note.md");
        expect(files).toContain(".gitignore");
      },
      240_000,
    );
  },
);
