// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// CRASH SAFETY on real GitHub (owner, 2026-11-25, chapter 6). The fixture
// now writes a small indexed note IN PLACE (modifyBinary), as Obsidian
// does, and a client over an existing vault runs the plugin's start-up
// recovery in main.ts's order — so these scenarios reach what the unit
// tests could only stub. A "kill" is a write that never returns: the old
// client is abandoned there and a new one starts over the same vault.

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
  writeRemoteFile,
} from "../../../helpers";
import {
  createSync2Client,
  forgetLiveDrainsAsAKillWould,
  stagingLeftovers,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
} from "../helpers";
import { appendProgress } from "../../../../../src/sync2/vault-step-progress";
import { stagingPathFor } from "../../../../../src/sync2/atomic-write";
import { calculateGitBlobSHA } from "../../../../../src/utils";
import { modifyMarkerPathFor } from "../../../../../src/sync2/atomic-write";
import { progressFilePath } from "../../../../../src/sync2/vault-step-progress";
import { setMockPlatform } from "../../../../../mock-obsidian";

const PLUGIN_DIR = ".obsidian/plugins/git-easy-sync";
const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const sha = (s: string) => calculateGitBlobSHA(enc(s));

type InPlace = { modifyBinary: (f: { path: string }, b: ArrayBuffer) => Promise<void> };

async function waitFor(cond: () => boolean, ms = 60_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

// Both platforms: Capacitor (iOS / Android) refuses a rename onto an
// existing file, POSIX replaces it — the start-up recovery renames.
describe.skipIf(!integrationEnabled()).each(["desktop", "mobile"] as const)("sync2 crash safety — the in-place write and the plugin's start (%s)", (platform) => {
  let branch: string;
  const clients: Sync2TestClient[] = [];
  const vaults: string[] = [];

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  beforeEach(async () => {
    setMockPlatform(platform);
    branch = uniqueBranchName("sync2-crash");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
    await writeRemoteFile(branch, "note.md", "version one\n", "[seed]");
  });

  afterEach(async () => {
    forgetLiveDrainsAsAKillWould();
    const conflictBranches = new Set<string>();
    for (const c of clients) {
      const cb = c.hotMeta.getConflictBranch()?.name;
      if (cb) conflictBranches.add(cb);
    }
    for (const c of clients.splice(0)) c.cleanup();
    for (const v of vaults.splice(0)) fs.rmSync(v, { recursive: true, force: true });
    setMockPlatform("desktop");
    await deleteBranchIfExists(branch);
    for (const cb of conflictBranches) await deleteBranchIfExists(cb);
  });

  // The first session: the vault synced, note.md = "version one".
  const firstSession = async (): Promise<Sync2TestClient> => {
    const a = await createSync2Client({ branch, ownsVaultPath: false });
    clients.push(a);
    vaults.push(a.vaultPath);
    await sync2AllAndAssertNoErrors(a);
    expect(fs.readFileSync(path.join(a.vaultPath, "note.md"), "utf8")).toBe("version one\n");
    return a;
  };
  // The next start of the plugin over the same vault.
  const restart = async (a: Sync2TestClient): Promise<Sync2TestClient> => {
    forgetLiveDrainsAsAKillWould();
    const b = await createSync2Client({ branch, vaultPath: a.vaultPath, ownsVaultPath: true });
    clients.push(b);
    return b;
  };

  it("🔑 H18: the in-place write fails midway during a pull → written again, the note is whole, the next sync sends nothing", async () => {
    const a = await firstSession();
    await writeRemoteFile(branch, "note.md", "version two, from another device\n", "[web] edit");
    const v = a.vault as unknown as InPlace;
    const real = v.modifyBinary;
    let failed = 0;
    v.modifyBinary = async (f, b) => {
      if (f.path === "note.md" && failed === 0) {
        failed++;
        fs.writeFileSync(path.join(a.vaultPath, f.path), Buffer.from(b).subarray(0, 4)); // half of it
        throw new Error("EIO");
      }
      return real(f, b);
    };
    await sync2AllAndAssertNoErrors(a); // also asserts: no staging file left
    expect(failed).toBe(1);
    expect(fs.readFileSync(path.join(a.vaultPath, "note.md"), "utf8")).toBe("version two, from another device\n");
    const head = await getBranchHead(branch);
    await sync2AllAndAssertNoErrors(a);
    expect(await getBranchHead(branch)).toBe(head); // nothing torn was sent
  });

  it("🔑 killed inside the in-place write of a pull → the next start installs the staged note; nothing torn reaches GitHub", async () => {
    const a = await firstSession();
    await writeRemoteFile(branch, "note.md", "version two, from another device\n", "[web] edit");
    let reached = false;
    (a.vault as unknown as InPlace).modifyBinary = async (f, b) => {
      fs.writeFileSync(path.join(a.vaultPath, f.path), Buffer.from(b).subarray(0, 4));
      reached = true;
      await new Promise(() => {}); // the process dies here
    };
    void a.manager.syncAll().catch(() => {});
    await waitFor(() => reached);
    expect(fs.readFileSync(path.join(a.vaultPath, "note.md"), "utf8")).toBe("vers"); // torn
    expect(fs.existsSync(path.join(a.vaultPath, stagingPathFor("note.md", "tmp")))).toBe(true);
    expect(fs.existsSync(path.join(a.vaultPath, modifyMarkerPathFor("note.md")))).toBe(true);

    const b = await restart(a); // the plugin's start repairs it
    expect(fs.readFileSync(path.join(b.vaultPath, "note.md"), "utf8")).toBe("version two, from another device\n");
    const head = await getBranchHead(branch);
    await sync2AllAndAssertNoErrors(b);
    expect(await readRemoteFile(branch, "note.md")).toBe("version two, from another device\n");
    expect(await getBranchHead(branch)).toBe(head);
  });

  it("🔑 H5: a power loss left the marker but tore the staged copy → the next start leaves the good note alone; GitHub keeps its version", async () => {
    const a = await firstSession();
    await writeRemoteFile(branch, "note.md", "version two, from another device\n", "[web] edit");
    // The disk: the good old note, a SHORT staged copy, a marker carrying
    // the sha of the complete new bytes.
    fs.writeFileSync(path.join(a.vaultPath, stagingPathFor("note.md", "tmp")), "versi");
    fs.writeFileSync(path.join(a.vaultPath, modifyMarkerPathFor("note.md")), await sha("version two, from another device\n"));
    const b = await restart(a);
    expect(fs.readFileSync(path.join(b.vaultPath, "note.md"), "utf8")).toBe("version one\n"); // untouched
    expect(stagingLeftovers(b.vaultPath)).toEqual([]);
    await sync2AllAndAssertNoErrors(b);
    expect(await readRemoteFile(branch, "note.md")).toBe("version two, from another device\n");
    expect(fs.readFileSync(path.join(b.vaultPath, "note.md"), "utf8")).toBe("version two, from another device\n");
  });

  it("🔑 H10: killed inside the in-place canonical write-back → the next start installs it; GitHub gets the canonical note, never a torn one", async () => {
    const a = await firstSession();
    fs.writeFileSync(path.join(a.vaultPath, "note.md"), "line one\r\nline two\r\n"); // the person's edit, CRLF
    let reached = false;
    (a.vault as unknown as InPlace).modifyBinary = async (f, b) => {
      fs.writeFileSync(path.join(a.vaultPath, f.path), Buffer.from(b).subarray(0, 5));
      reached = true;
      await new Promise(() => {});
    };
    void a.manager.syncAll().catch(() => {});
    await waitFor(() => reached);
    expect(fs.readFileSync(path.join(a.vaultPath, "note.md"), "utf8")).toBe("line ");
    expect(fs.existsSync(path.join(a.vaultPath, stagingPathFor("note.md", "tmp")))).toBe(true);
    expect(fs.existsSync(path.join(a.vaultPath, modifyMarkerPathFor("note.md")))).toBe(true);

    const b = await restart(a);
    expect(fs.readFileSync(path.join(b.vaultPath, "note.md"), "utf8")).toBe("line one\nline two\n");
    await sync2AllAndAssertNoErrors(b);
    expect(await readRemoteFile(branch, "note.md")).toBe("line one\nline two\n");
  });

  it("🔑 H4: the old note back from its backup beside a progress line for the new one → after the start the other device's version stays on GitHub", async () => {
    const a = await firstSession();
    await writeRemoteFile(branch, "note.md", "version two, from another device\n", "[web] edit");
    // The disk a power loss left: the new note in place, the old one in its
    // .ges-bak (that removal lost), the progress line durable.
    fs.writeFileSync(path.join(a.vaultPath, "note.md"), "version two, from another device\n");
    fs.writeFileSync(path.join(a.vaultPath, stagingPathFor("note.md", "bak")), "version one\n");
    await appendProgress(a.vault.adapter as never, PLUGIN_DIR, [
      { path: "note.md", sha: await sha("version two, from another device\n"), size: enc("version two, from another device\n").byteLength },
    ]);
    const b = await restart(a); // the sweep puts the old note back
    expect(fs.readFileSync(path.join(b.vaultPath, "note.md"), "utf8")).toBe("version one\n");
    await sync2AllAndAssertNoErrors(b);
    expect(await readRemoteFile(branch, "note.md")).toBe("version two, from another device\n");
    expect(fs.readFileSync(path.join(b.vaultPath, "note.md"), "utf8")).toBe("version two, from another device\n");
  });

  it("🔑 rule A: a real Cancel mid-pull, then the person edits the pulled files (text and binary) → the edits reach GitHub, no conflict", async () => {
    await writeRemoteFile(branch, "pic.png", "png-1", "[seed]");
    await writeRemoteFile(branch, "other.md", "other one\n", "[seed]");
    const a = await firstSession();
    await writeRemoteFile(branch, "note.md", "version two\n", "[web]");
    await writeRemoteFile(branch, "pic.png", "png-2", "[web]");
    await writeRemoteFile(branch, "other.md", "other two\n", "[web]");
    const v = a.vault as unknown as InPlace;
    const real = v.modifyBinary;
    const written: string[] = [];
    v.modifyBinary = async (f, b) => {
      await real(f, b);
      written.push(f.path);
      if (written.length === 2) a.manager.cancelDrain();
    };
    await a.manager.syncAll().catch(() => {});
    // The Cancel took effect: the drain stopped after two of the three
    // writes, and its progress log is there for the next pass.
    expect(a.manager.wasLastDrainCancelled()).toBe(true);
    expect(written).toHaveLength(2);
    expect(fs.existsSync(path.join(a.vaultPath, progressFilePath(PLUGIN_DIR)))).toBe(true);
    v.modifyBinary = real;
    const edits: Record<string, string> = {};
    for (const p of written) {
      const now = fs.readFileSync(path.join(a.vaultPath, p), "utf8");
      edits[p] = `${now}+my edit\n`; // a final newline: "Auto-canonicalize" is on in the fixture
      fs.writeFileSync(path.join(a.vaultPath, p), edits[p]);
    }
    await sync2AllAndAssertNoErrors(a);
    for (const [p, text] of Object.entries(edits)) {
      expect(await readRemoteFile(branch, p)).toBe(text);
    }
    expect(a.hotMeta.getConflictBranch()).toBeNull();
    expect(stagingLeftovers(a.vaultPath)).toEqual([]);
  }, 360_000);

  it("🔑 H13: a copy replacement killed after the new copy is written → the next start finishes it; one copy, the newest version, ledger and disk agree", async () => {
    const ver = (n: number) => `head\ngap\nsyncInterval ${n}\ntail\n`;
    await writeRemoteFile(branch, "note.md", ver(6), "[seed]");
    const a = await createSync2Client({ branch, ownsVaultPath: false });
    clients.push(a);
    vaults.push(a.vaultPath);
    await sync2AllAndAssertNoErrors(a);
    // A conflict: here 7, on GitHub 8.
    fs.writeFileSync(path.join(a.vaultPath, "note.md"), ver(7));
    await writeRemoteFile(branch, "note.md", ver(8), "[web] 8");
    await sync2AllAndAssertNoErrors(a);
    expect((await a.conflictStore.load()).entries.get("note.md")?.siblings).toHaveLength(1);
    const copies = () => fs.readdirSync(a.vaultPath).filter((x) => x.startsWith("note.conflict-from-"));
    expect(copies()).toHaveLength(1);
    // Another round: here 9, on GitHub 10 — the copy is REPLACED.
    fs.writeFileSync(path.join(a.vaultPath, "note.md"), ver(9));
    await writeRemoteFile(branch, "note.md", ver(10), "[web] 10");
    // The process dies at the replacement's ledger save (step 3), after the
    // new copy is written (step 2) — the mark is on disk.
    const mark = path.join(a.vaultPath, PLUGIN_DIR, ".runtime", ".sibling-tx-mark");
    const realSave = a.conflictStore.save.bind(a.conflictStore);
    let reached = false;
    a.conflictStore.save = async (c) => {
      if (fs.existsSync(mark)) {
        reached = true;
        await new Promise(() => {});
      }
      return realSave(c);
    };
    void a.manager.syncAll().catch(() => {});
    await waitFor(() => reached);
    // Killed after step 2: the new copy is on disk beside the old one.
    expect(copies()).toHaveLength(2);
    expect(copies().some((x) => fs.readFileSync(path.join(a.vaultPath, x), "utf8") === ver(10))).toBe(true);

    const b = await restart(a); // the start finishes the replacement
    expect(fs.existsSync(mark)).toBe(false);
    await sync2AllAndAssertNoErrors(b);
    const rec = (await b.conflictStore.load()).entries.get("note.md");
    expect(rec?.siblings).toHaveLength(1);
    const left = fs.readdirSync(b.vaultPath).filter((x) => x.startsWith("note.conflict-from-"));
    expect(left).toHaveLength(1);
    expect(fs.readFileSync(path.join(b.vaultPath, left[0]), "utf8")).toBe(ver(10));
  });
});
