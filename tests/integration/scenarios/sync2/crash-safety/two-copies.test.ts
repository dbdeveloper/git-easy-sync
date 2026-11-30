// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// TWO PLUGIN COPIES on real GitHub (chapter 6; owner, 2026-11-27). Obsidian
// does not wait for a plugin's onunload: after a disable + enable, an update
// by another tool, or our own reload, the OLD copy's code runs on until its
// next await fails, while the NEW copy starts. The plugin answers with two
// rules (live-drains.ts):
//   - the lock: once the new copy claims, the old copy starts no write;
//   - the gate: the new copy's start waits until no drain, no crash-safe
//     write and no Commit's batch write of any copy is in flight.
//
// A copy here is a client built from its OWN module graph — production
// evaluates main.js afresh for every copy and shares only the window's
// global object; vi.resetModules() + import() is the same shape. The first
// copy is this file's own graph; the second is built fresh. The old copy is
// switched off with unloadAsObsidianWould (main.ts onunload's order), and
// held at a chosen await while the new copy starts.

import { describe, it, beforeAll, beforeEach, afterEach, expect, vi } from "vitest";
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
  writeRemoteFile,
} from "../../../helpers";
import {
  createSync2Client,
  forgetLiveDrainsAsAKillWould,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
  unloadAsObsidianWould,
} from "../helpers";
import { CancelSignal } from "../../../../../src/cancel-signal";
import { drainsInFlight, atomicWritesInFlight, batchWritesInFlight } from "../../../../../src/sync2/live-drains";
import { setMockPlatform } from "../../../../../mock-obsidian";

type Helpers = typeof import("../helpers");
interface NewCopy {
  h: Helpers;
  signal: () => CancelSignal;
}

// The next copy of the plugin: a fresh module graph over the same global
// object. Its mock "obsidian" is its own module too — the platform is set
// there, or a mobile cell would silently run the new copy as desktop.
async function newCopy(platform: "desktop" | "mobile"): Promise<NewCopy> {
  vi.resetModules();
  const obsidian = (await import("obsidian")) as unknown as { setMockPlatform(p: string): void };
  obsidian.setMockPlatform(platform);
  const h = (await import("../helpers")) as Helpers;
  const cs = (await import("../../../../../src/cancel-signal")) as typeof import("../../../../../src/cancel-signal");
  return { h, signal: () => new cs.CancelSignal() };
}

async function waitFor(cond: () => boolean, ms = 60_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The parents of a commit on GitHub — "exactly one new commit" without
// walking the branch's whole history.
async function parentsOf(sha: string): Promise<string[]> {
  const { token, owner, repo } = requireEnv();
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/commits/${sha}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`commit ${sha}: ${res.status}`);
  const body = (await res.json()) as { parents: Array<{ sha: string }> };
  return body.parents.map((p) => p.sha);
}

type Adapter = Record<string, (...a: unknown[]) => Promise<unknown>>;
const MUTATING = ["write", "writeBinary", "append", "rename", "remove", "mkdir", "rmdir"];

// Holds the old copy's FIRST disk write that `match` accepts until released,
// and records every write it starts after the release.
function holdDiskWrite(c: Sync2TestClient, match: (method: string, p: string) => boolean) {
  // mock-obsidian's `adapter` is a getter that builds a NEW object on every
  // read: wrap one and pin it, or the plugin never meets the wrapper.
  const adapter = c.vault.adapter as unknown as Adapter;
  Object.defineProperty(c.vault, "adapter", { get: () => adapter, configurable: true });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const state = { held: null as string | null, released: false, after: [] as string[] };
  for (const m of MUTATING) {
    const real = adapter[m].bind(adapter);
    adapter[m] = async (...a: unknown[]) => {
      const p = String(a[0]);
      if (state.released) state.after.push(`${m} ${p}`);
      if (state.held === null && match(m, p)) {
        state.held = p;
        await gate;
      }
      return real(...a);
    };
  }
  return {
    state,
    release: () => {
      state.released = true;
      release();
    },
  };
}

// Holds the old copy's first request that `match` accepts. `sendFirst`: the
// request reaches GitHub and is applied there, only the answer is held —
// "the ref moved, the answer was lost". Either way the hold ends only by an
// abort (the old copy's onunload terminates its worker client).
function holdRequest(match: (url: string, method: string) => boolean, sendFirst: boolean) {
  const orig = globalThis.fetch;
  const state = { held: false, applied: false };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (state.held || !match(url, method)) return orig(input, init);
    state.held = true;
    if (sendFirst) {
      const res = await orig(input, init);
      state.applied = res.ok;
    }
    return new Promise<Response>((_res, rej) => {
      const abort = () => rej(new DOMException("aborted", "AbortError"));
      if (init?.signal?.aborted) abort();
      init?.signal?.addEventListener("abort", abort);
    });
  }) as typeof fetch;
  return { state, restore: () => (globalThis.fetch = orig) };
}

describe.skipIf(!integrationEnabled()).each(["desktop", "mobile"] as const)("sync2 two plugin copies (%s)", (platform) => {
  let branch: string;
  const clients: Sync2TestClient[] = [];
  const vaults: string[] = [];
  let restoreFetch: (() => void) | null = null;

  beforeAll(async () => {
    await ensureRepoNotBare();
  });

  beforeEach(async () => {
    setMockPlatform(platform);
    branch = uniqueBranchName("sync2-two-copies");
    const head = await getDefaultBranchHead();
    if (!head) throw new Error("default branch missing");
    await createBranchFromHead(branch, head);
    await writeRemoteFile(branch, "note.md", "version one\n", "[seed]");
  });

  afterEach(async () => {
    restoreFetch?.();
    restoreFetch = null;
    forgetLiveDrainsAsAKillWould();
    for (const c of clients.splice(0)) c.cleanup();
    for (const v of vaults.splice(0)) fs.rmSync(v, { recursive: true, force: true });
    setMockPlatform("desktop");
    await deleteBranchIfExists(branch);
  });

  // The first copy (this file's module graph), on the production HTTP path
  // so that switching it off aborts its requests as in Obsidian.
  const firstCopy = async (): Promise<Sync2TestClient> => {
    const a = await createSync2Client({ branch, ownsVaultPath: false, cancelSignal: new CancelSignal() });
    clients.push(a);
    vaults.push(a.vaultPath);
    await sync2AllAndAssertNoErrors(a);
    return a;
  };

  // Switch the old copy off and start the new one over the same vault. The
  // new copy's start is not awaited here: the test decides when to look.
  const reload = async (a: Sync2TestClient) => {
    unloadAsObsidianWould(a);
    const next = await newCopy(platform);
    let started = false;
    const start = next.h
      .createSync2Client({ branch, vaultPath: a.vaultPath, ownsVaultPath: false, cancelSignal: next.signal() })
      .then((b) => {
        clients.push(b);
        started = true;
        return b;
      });
    return { next, start, started: () => started };
  };

  const local = (c: Sync2TestClient, p: string) => fs.readFileSync(path.join(c.vaultPath, p), "utf8");
  const write = (c: Sync2TestClient, p: string, s: string) => {
    fs.mkdirSync(path.dirname(path.join(c.vaultPath, p)), { recursive: true });
    fs.writeFileSync(path.join(c.vaultPath, p), s);
  };

  it.each([1, 3])(
    "🔑 reload while a pull writes the vault (held at its write %i) → the new copy waits for the old one, then finishes; vault = GitHub, nothing sent",
    async (k) => {
      const a = await firstCopy();
      const notes = ["p1.md", "p2.md", "p3.md", "p4.md", "p5.md"];
      for (const n of notes) await writeRemoteFile(branch, n, `remote ${n}\n`, `[web] ${n}`);
      let seen = 0;
      const hold = holdDiskWrite(a, (m, p) => m === "writeBinary" && !p.startsWith(".obsidian/") && ++seen === k);
      const run1 = a.manager.syncAll().then(
        () => "settled",
        () => "settled",
      );
      await waitFor(() => hold.state.held !== null);

      const r = await reload(a);
      await sleep(500);
      expect(r.started(), "the new copy's start waits for the old copy's drain").toBe(false);
      expect(drainsInFlight()).toBe(1);

      hold.release();
      expect(await run1).toBe("settled");
      const b = await r.start;
      expect(drainsInFlight()).toBe(0);
      expect(atomicWritesInFlight()).toBe(0);
      expect(a.manager.wasLastDrainCancelled()).toBe(true);
      // After the release the old copy only FINISHED the write it had begun
      // (its staged copy renamed in, the marker removed) — nothing new.
      const heldName = path.basename(hold.state.held!).replace(/\.ges-tmp/, "");
      for (const w of hold.state.after) expect(w, "a write the old copy started after the new copy claimed").toContain(heldName.replace(/\.md$/, ""));

      const head = await getBranchHead(branch);
      await r.next.h.sync2AllAndAssertNoErrors(b);
      for (const n of notes) expect(local(b, n)).toBe(`remote ${n}\n`);
      expect(await getBranchHead(branch), "a pull sends nothing").toBe(head);
      expect(r.next.h.conflictEntryCount(b)).toBe(0);
    },
  );

  const pushPoints = [
    ["the tree upload, before it is sent", (u: string, m: string) => m === "POST" && u.endsWith("/git/trees"), false],
    ["the commit, before it is sent", (u: string, m: string) => m === "POST" && u.endsWith("/git/commits"), false],
    ["the branch move — applied on GitHub, the answer lost", (u: string, m: string) => m === "PATCH" && u.includes("/git/refs/heads/"), true],
  ] as const;

  it.each(pushPoints)(
    "🔑 reload while a push is in flight (%s) → exactly one commit on GitHub, vault and GitHub agree",
    async (_name, match, sendFirst) => {
      const a = await firstCopy();
      const files = ["n1.md", "n2.md", "dir/n3.md"];
      for (const f of files) write(a, f, `local ${f}\n`);
      const headBefore = (await getBranchHead(branch))!;
      const hold = holdRequest(match, sendFirst);
      restoreFetch = hold.restore;
      const run1 = a.manager.syncAll().then(
        () => "settled",
        () => "settled",
      );
      await waitFor(() => hold.state.held);
      if (sendFirst) await waitFor(() => hold.state.applied);

      const r = await reload(a);
      // Switching the old copy off aborted the held request: it stops.
      expect(await run1).toBe("settled");
      expect(a.manager.wasLastDrainCancelled()).toBe(true);
      hold.restore();
      restoreFetch = null;
      const b = await r.start;

      await r.next.h.sync2AllAndAssertNoErrors(b);
      const head = (await getBranchHead(branch))!;
      expect(await parentsOf(head), "exactly one commit on top of the old head").toEqual([headBefore]);
      for (const f of files) expect(await readRemoteFile(branch, f)).toBe(`local ${f}\n`);
      await r.next.h.sync2AllAndAssertNoErrors(b);
      expect(await getBranchHead(branch), "the next sync sends nothing").toBe(head);
      expect(r.next.h.conflictEntryCount(b)).toBe(0);
    },
  );

  // Owner, 2026-11-30: a sent batch leaves the queue in one step — renamed
  // into the staging area, removed there. A reload at that step: the old
  // copy's drain finishes the step it began, the new copy waits for that
  // drain, and the batch is not sent a second time.
  it("🔑 reload while the drain takes its sent batch out of the queue → exactly one commit on GitHub, the new copy finishes", async () => {
    const a = await firstCopy();
    const files = ["s1.md", "s2.md"];
    for (const f of files) write(a, f, `sent ${f}\n`);
    const headBefore = (await getBranchHead(branch))!;
    const hold = holdDiskWrite(a, (m, p) => m === "rename" && /\/\.runtime\/push-queue\/\d{17}$/.test(p));
    const run1 = a.manager.syncAll().then(
      () => "settled",
      () => "settled",
    );
    await waitFor(() => hold.state.held !== null);

    const r = await reload(a);
    await sleep(500);
    expect(r.started(), "the new copy waits for the old copy's drain").toBe(false);
    hold.release();
    expect(await run1).toBe("settled");
    const b = await r.start;

    await r.next.h.sync2AllAndAssertNoErrors(b);
    const head = (await getBranchHead(branch))!;
    expect(await parentsOf(head), "exactly one commit on top of the old head").toEqual([headBefore]);
    for (const f of files) expect(await readRemoteFile(branch, f)).toBe(`sent ${f}\n`);
    await r.next.h.sync2AllAndAssertNoErrors(b);
    expect(await getBranchHead(branch), "the next sync sends nothing").toBe(head);
  });

  // Two moments of a Commit's batch: its list being written (the claim
  // marker already there, the list not yet), and its last step — the copy
  // pass done, the claim marker being removed. (The copy pass itself often
  // writes nothing: the change detector already stored the bytes.)
  const commitPoints = [
    ["writing the batch's list", (m: string, p: string) => m === "write" && p.includes("/.runtime/push-queue/") && p.endsWith("/meta.json")],
    ["removing its claim marker, the files already copied", (m: string, p: string) => m === "remove" && p.includes("/.runtime/push-queue/") && p.endsWith("/.attempted-commit")],
  ] as const;

  it.each(commitPoints)(
    "🔑 reload while a Commit (no Sync) is %s → the new copy repairs the batch; the change reaches GitHub once",
    async (_name, match) => {
      const a = await firstCopy();
      const files = ["c1.md", "c2.md", "c3.md"];
      for (const f of files) write(a, f, `committed ${f}\n`);
      const headBefore = (await getBranchHead(branch))!;
      const hold = holdDiskWrite(a, (m, p) => match(m, p));
      const run1 = a.manager.commitOnly().then(
        () => "settled",
        () => "settled",
      );
      await waitFor(() => hold.state.held !== null);

      const r = await reload(a);
      await sleep(500);
      // The new copy's start waits until the old copy's batch write has
      // ended (owner, 2026-11-29): its repair must find the batch as the
      // old copy left it, not one still being written.
      expect(r.started(), "the new copy's start waits for the old copy's batch write").toBe(false);
      expect(batchWritesInFlight()).toBe(1);
      hold.release();
      expect(await run1).toBe("settled");
      const b = await r.start;
      expect(batchWritesInFlight()).toBe(0);

      await r.next.h.sync2AllAndAssertNoErrors(b);
      const head = (await getBranchHead(branch))!;
      expect(await parentsOf(head), "exactly one commit on top of the old head").toEqual([headBefore]);
      for (const f of files) expect(await readRemoteFile(branch, f)).toBe(`committed ${f}\n`);
      await r.next.h.sync2AllAndAssertNoErrors(b);
      expect(await getBranchHead(branch), "the next sync sends nothing").toBe(head);
      expect(r.next.h.conflictEntryCount(b)).toBe(0);
    },
  );
});
