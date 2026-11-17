// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// H5 — the head of main is missing (owner, 2026-11-17), against real
// GitHub; the unit tests use a fake, and only GitHub can show what its
// API does with a parentless commit, a missing branch and a deleted one.
//   1. A NEW branch in a repository that has others: nothing is created
//      until the person says Yes; then the vault lands as a root commit.
//   2. A branch this device synced, deleted on GitHub: put back at the
//      device's anchor, and the next edit goes on top of it.

import { describe, it, beforeAll, afterEach, expect } from "vitest";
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
  requireEnv,
  uniqueBranchName,
} from "../../../helpers";
import { createSync2Client, Sync2TestClient } from "../helpers";
import { BranchMissingError } from "../../../../../src/errors";

describe.skipIf(!integrationEnabled())("sync2 H5 — a missing head of main", () => {
  let client: Sync2TestClient | undefined;
  let branch: string;

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  afterEach(async () => {
    client?.cleanup();
    await deleteBranchIfExists(branch);
  });

  it("🔑 a new branch in a non-empty repo: not created without Yes; after Yes the vault is a root commit", async () => {
    branch = uniqueBranchName("sync2-h5-new-branch"); // never created on GitHub
    client = await createSync2Client({ branch });
    fs.writeFileSync(path.join(client.vaultPath, "a.md"), "a\n");
    fs.writeFileSync(path.join(client.vaultPath, "b.md"), "b\n");

    const err = await client.manager.syncAll().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(BranchMissingError);
    expect(await getBranchHead(branch)).toBeNull(); // nothing created

    client.manager.allowBranchCreation(branch); // the person pressed [Yes]
    await client.manager.syncAll();
    expect(await readRemoteFile(branch, "a.md")).toBe("a\n");
    expect(await readRemoteFile(branch, "b.md")).toBe("b\n");
  }, 300_000);

  it("🔑 a synced branch deleted on GitHub is put back at the anchor; the next edit lands on top", async () => {
    branch = uniqueBranchName("sync2-h5-deleted-branch");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
    client = await createSync2Client({ branch });
    fs.writeFileSync(path.join(client.vaultPath, "note.md"), "one\n");
    await client.manager.syncAll();
    const anchor = client.hotMeta.getLastSyncCommitSha();
    expect(anchor).toBe(await getBranchHead(branch));

    await deleteBranchIfExists(branch); // someone deleted it on GitHub
    fs.writeFileSync(path.join(client.vaultPath, "note.md"), "two\n");
    await client.manager.syncAll();

    expect(await readRemoteFile(branch, "note.md")).toBe("two\n");
    // Restored, not rebuilt: the new commit's parent IS the old anchor.
    const { token, owner, repo } = requireEnv();
    const newHead = await getBranchHead(branch);
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/commits/${newHead}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    });
    const commit = (await res.json()) as { parents: Array<{ sha: string }> };
    expect(commit.parents.map((p) => p.sha)).toEqual([anchor]);
  }, 300_000);
});
