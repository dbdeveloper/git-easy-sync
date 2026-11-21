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
  uniqueBranchName,
  writeRemoteFile,
} from "../../../helpers";
import { createSync2Client, Sync2TestClient, sync2AllAndAssertNoErrors } from "../helpers";

// Probed 2026-11-21 against real GitHub: GithubClient read owner / repo /
// branch LIVE from the Settings object. A person editing the Branch field
// while a sync ran (no click needed) changed where the REST of that sync
// went: with another existing branch, the edits landed there and the vault
// LOST every file that branch lacks (read as "deleted on GitHub"); with a
// name that did not exist, the engine CREATED that branch on GitHub with the
// whole vault, unasked. Owner, 2026-11-21: no on-the-fly change of these
// parameters — the engine addresses the RECORDED repository; a changed field
// does nothing until the person decides in the window (put back / Reset).
//
// Device on branch A: a web edit (pull work) and two local edits (push
// work). The reference sync makes nine requests; the push's ref update is
// the 8th. The field flips at the first request and at the 7th — the last
// one before the push.

describe.skipIf(!integrationEnabled())(
  "sync2 I8 — a connection field edited during a sync changes nothing in that sync",
  () => {
    let client: Sync2TestClient | undefined;
    let A: string;
    let B: string;
    const extra: string[] = [];

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      A = uniqueBranchName("sync2-i8-A");
      B = uniqueBranchName("sync2-i8-B");
      extra.length = 0;
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(A, head);
      await createBranchFromHead(B, head);
      await writeRemoteFile(A, "note.md", "n0\n", "[seed]");
      await writeRemoteFile(A, "a.md", "a0\n", "[seed]");
      await writeRemoteFile(A, "keep.md", "k0\n", "[seed]");
      await writeRemoteFile(B, "b-only.md", "b0\n", "[seed B]");
    });

    afterEach(async () => {
      installRequestFaultInjector(null);
      client?.cleanup();
      await deleteBranchIfExists(A);
      await deleteBranchIfExists(B);
      for (const b of extra) await deleteBranchIfExists(b);
    });

    const prepare = async (): Promise<Sync2TestClient> => {
      const c = await createSync2Client({ branch: A });
      await sync2AllAndAssertNoErrors(c);
      await writeRemoteFile(A, "a.md", "a1\n", "[web] edit a");
      fs.writeFileSync(path.join(c.vaultPath, "note.md"), "n-local\n");
      fs.writeFileSync(path.join(c.vaultPath, "new.md"), "new\n");
      return c;
    };

    const syncFlippingAt = async (
      c: Sync2TestClient,
      k: number,
      to: string,
    ): Promise<string[]> => {
      const urls: string[] = [];
      let calls = 0;
      installRequestFaultInjector({
        intercept: (url) => {
          calls += 1;
          urls.push(url);
          if (calls === k) c.settings.githubBranch = to;
          return null;
        },
      });
      await sync2AllAndAssertNoErrors(c);
      installRequestFaultInjector(null);
      return urls;
    };

    const vaultFile = (c: Sync2TestClient, f: string): string | null => {
      const p = path.join(c.vaultPath, f);
      return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    };

    for (const k of [1, 7]) {
      it(
        `🔑 the field switched to another existing branch at request ${k}: A gets the edits, B is untouched, the vault is whole`,
        async () => {
          client = await prepare();
          const headB = await getBranchHead(B);
          const urls = await syncFlippingAt(client, k, B);
          expect(urls.filter((u) => u.includes(B)), "no request addressed B").toEqual([]);
          expect(await getBranchHead(B)).toBe(headB);
          expect(await readRemoteFile(A, "note.md")).toBe("n-local\n");
          expect(await readRemoteFile(A, "new.md")).toBe("new\n");
          expect(vaultFile(client, "a.md")).toBe("a1\n");
          expect(vaultFile(client, "keep.md")).toBe("k0\n");
          expect(vaultFile(client, "b-only.md")).toBeNull();
        },
        360_000,
      );
    }

    it(
      "🔑 the field switched to a branch that does not exist: nothing is created on GitHub",
      async () => {
        client = await prepare();
        const ghost = uniqueBranchName("sync2-i8-ghost");
        extra.push(ghost);
        await syncFlippingAt(client, 1, ghost);
        // A second sync with the field still on the unknown name.
        await sync2AllAndAssertNoErrors(client).catch(() => {});
        expect(await getBranchHead(ghost)).toBeNull();
        expect(await readRemoteFile(A, "new.md")).toBe("new\n");
        expect(vaultFile(client, "keep.md")).toBe("k0\n");
      },
      360_000,
    );
  },
);
