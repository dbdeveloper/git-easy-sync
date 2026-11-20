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
  getDefaultBranchHead,
  installRequestFaultInjector,
  integrationEnabled,
  readRemoteFile,
  respondForFirstN,
  uniqueBranchName,
  writeRemoteFile,
} from "../../../helpers";
import {
  createSync2Client,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
} from "../helpers";
import { CONFLICT_BRANCH_PREFIX } from "../../../../../src/sync2/conflict-branch";

// H1 (2026-11-20), end to end. The device's FIRST conflict comes in the
// same batch as a clean edit. Minting the conflict-branch name used to
// save the in-memory journal mid-batch, with the clean edit already
// counted as sent; a stop right after it, or a 422 restart, then lost the
// edit — never pushed, and main's old version written over it in the
// vault. The unit suite enumerates every stop point
// (drain-conflicts.test.ts); these two are the realistic ones on GitHub.

describe.skipIf(!integrationEnabled())(
  "sync2 — a clean edit in the batch of the first conflict is never lost",
  () => {
    let client: Sync2TestClient | undefined;
    let branch: string;
    const created: string[] = [];

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-h1");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
      created.length = 0;
    });

    afterEach(async () => {
      installRequestFaultInjector(null);
      const cb = client?.hotMeta.getConflictBranch()?.name;
      client?.cleanup();
      await deleteBranchIfExists(branch);
      if (cb) await deleteBranchIfExists(cb);
      for (const b of created) await deleteBranchIfExists(b);
    });

    // a.md edited cleanly, note.md edited on both sides on the same line.
    const prepare = async (): Promise<Sync2TestClient> => {
      await writeRemoteFile(branch, "a.md", "a0\n", "[seed] a");
      await writeRemoteFile(branch, "note.md", "shared\n", "[seed] note");
      const c = await createSync2Client({ branch });
      await sync2AllAndAssertNoErrors(c);
      fs.writeFileSync(path.join(c.vaultPath, "a.md"), "a-local\n", "utf8");
      fs.writeFileSync(path.join(c.vaultPath, "note.md"), "ours\n", "utf8");
      await writeRemoteFile(branch, "note.md", "theirs\n", "[web] divergent edit");
      return c;
    };

    it(
      "🔑 the network drops on the first read of the new conflict branch; the next sync sends the clean edit",
      async () => {
        client = await prepare();
        // The whole first sync: the client retries a dropped request by
        // itself, so one dropped request would be invisible to the drain.
        let dropped = 0;
        installRequestFaultInjector({
          intercept: (url) => {
            if (url.includes(`/git/ref/heads/${CONFLICT_BRANCH_PREFIX}`)) {
              dropped++;
              return new Error("Failed to fetch");
            }
            return null;
          },
        });
        await sync2AllAndAssertNoErrors(client).catch(() => {});
        expect(dropped).toBeGreaterThan(1); // retried, then the drain stopped
        expect(await readRemoteFile(branch, "a.md")).toBe("a0\n"); // nothing sent yet
        installRequestFaultInjector(null);
        await sync2AllAndAssertNoErrors(client);
        expect(await readRemoteFile(branch, "a.md")).toBe("a-local\n");
        expect(fs.readFileSync(path.join(client.vaultPath, "a.md"), "utf8")).toBe("a-local\n");
        expect(fs.readFileSync(path.join(client.vaultPath, "note.md"), "utf8")).toBe("ours\n");
      },
      360_000,
    );

    it(
      "🔑 GitHub refuses the first move of main (422); the same sync restarts the batch and sends the clean edit",
      async () => {
        client = await prepare();
        installRequestFaultInjector(
          respondForFirstN(
            (url, method) => method === "PATCH" && url.includes(`/git/refs/heads/${branch}`),
            1,
            { status: 422, body: '{"message":"Update is not a fast forward"}' },
          ),
        );
        await sync2AllAndAssertNoErrors(client);
        installRequestFaultInjector(null);
        expect(await readRemoteFile(branch, "a.md")).toBe("a-local\n");
        expect(fs.readFileSync(path.join(client.vaultPath, "a.md"), "utf8")).toBe("a-local\n");
      },
      360_000,
    );
  },
);
