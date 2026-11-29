// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Two copies of the plugin in one Obsidian window (chapter 6; owner,
// 2026-11-27). Obsidian does not wait for a plugin's onunload: after a
// disable + enable, an update by another tool, or our own reload, the OLD
// copy's code runs on until its next await fails, while the NEW copy starts.
// Two rules close that:
//   - the lock: from the moment the new copy claims, the old copy cannot
//     start a write (a write already started finishes whole);
//   - the gate: the new copy's start waits until no other copy has work in
//     flight — a drain, or a crash-safe write.
//
// How a second copy is made here: production evaluates main.js afresh for
// every copy, so module state is per copy and globalThis is shared.
// vi.resetModules() + import() is the same shape. Each copy's mock
// "obsidian" is its own module too, so the platform is set in every copy.

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { setMockPlatform, Vault } from "../../mock-obsidian";
import type { FileChange } from "../../src/sync2/types";

type Live = typeof import("../../src/sync2/live-drains");
type Atomic = typeof import("../../src/sync2/atomic-write");
type Errors = typeof import("../../src/errors");
type Writer = typeof import("../../src/sync2/batch-writer");
type Claimer = typeof import("../../src/sync2/get-batch");
type Store = typeof import("../../src/sync2/sync-store");
type Workers = typeof import("../../src/worker/worker-client");
interface Copy {
  live: Live;
  atomic: Atomic;
  errors: Errors;
  writer: Writer;
  claimer: Claimer;
  store: Store;
  workers: Workers;
}

const GLOBAL_KEYS = [
  "git-easy-sync.drains-in-flight",
  "git-easy-sync.current-copy",
  "git-easy-sync.atomic-writes-in-flight",
  "git-easy-sync.batch-writes-in-flight",
];

async function newCopy(platform: "desktop" | "mobile"): Promise<Copy> {
  vi.resetModules();
  const obsidian = (await import("obsidian")) as unknown as { setMockPlatform(p: string): void };
  obsidian.setMockPlatform(platform);
  return {
    live: await import("../../src/sync2/live-drains"),
    atomic: await import("../../src/sync2/atomic-write"),
    errors: await import("../../src/errors"),
    writer: await import("../../src/sync2/batch-writer"),
    claimer: await import("../../src/sync2/get-batch"),
    store: await import("../../src/sync2/sync-store"),
    workers: await import("../../src/worker/worker-client"),
  };
}

const PLUGIN_ID = "git-easy-sync";

// A change the detector hands over without a sha: the writer reads the file.
const edited = (p: string): FileChange => ({ kind: "added", path: p, size: 0, mtime: 1 });

// One copy's Commit writer, built from THAT copy's modules — as in
// production, where every copy has its own BatchWriter.
function writerOf(c: Copy, vault: Vault) {
  const syncStore = new c.store.default({ vault: vault as never, selfPluginId: PLUGIN_ID });
  return new c.writer.default({
    vault: vault as never,
    selfPluginId: PLUGIN_ID,
    syncStore,
    workerClient: new c.workers.default(),
    logger: { info: () => {}, warn: () => {} },
  });
}

// The start-up repair of commit claims, as the new copy runs it after its gate.
function claimerOf(c: Copy, vault: Vault) {
  const syncStore = new c.store.default({ vault: vault as never, selfPluginId: PLUGIN_ID });
  return new c.claimer.default({ vault: vault as never, selfPluginId: PLUGIN_ID, syncStore });
}

// Every commit claim left anywhere under the queue (and its staging area).
function claimsLeft(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === ".attempted-commit") out.push(path.relative(root, p));
    }
  };
  walk(path.join(root, ".obsidian", "plugins", PLUGIN_ID));
  return out;
}

const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

function tempVault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-copies-"));
  const vault = new Vault(root);
  const abs = (p: string) => path.join(root, p);
  const leftovers = () => fs.readdirSync(root).filter((n) => n.includes(".ges-"));
  return { root, vault, abs, leftovers, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

// A vault whose FIRST mutating disk call waits until released — a write in
// flight at a moment the test chooses.
function parkFirstWrite(vault: Vault): { vault: Vault; parked: Promise<void>; release(): void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const parked = new Promise<void>((r) => (reached = r));
  let first = true;
  const adapter = new Proxy(vault.adapter, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r);
      if (typeof v !== "function") return v;
      if (!["write", "writeBinary", "rename", "remove", "mkdir"].includes(String(k))) return v.bind(t);
      return async (...a: unknown[]) => {
        if (first) {
          first = false;
          reached();
          await gate;
        }
        return v.apply(t, a);
      };
    },
  });
  const v = new Proxy(vault, { get: (t, k, r) => (k === "adapter" ? adapter : Reflect.get(t, k, r)) });
  return { vault: v as Vault, parked, release };
}

describe.each(["desktop", "mobile"] as const)("two plugin copies (%s)", (platform) => {
  let cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const c of cleanups) c();
    cleanups = [];
    for (const k of GLOBAL_KEYS) delete (globalThis as Record<symbol, unknown>)[Symbol.for(k)];
    setMockPlatform("desktop");
    vi.resetModules();
  });
  const vaultFor = () => {
    setMockPlatform(platform);
    const t = tempVault();
    cleanups.push(t.cleanup);
    return t;
  };

  it("canary: two copies are two module instances over one global object", async () => {
    const a = await newCopy(platform);
    const b = await newCopy(platform);
    expect(a.atomic.atomicWriteFile).not.toBe(b.atomic.atomicWriteFile);
    expect(a.errors.CancelledError).not.toBe(b.errors.CancelledError);
    a.live.enterDrain();
    expect(b.live.drainsInFlight()).toBe(1);
    a.live.leaveDrain();
  });

  it("a copy that never claimed (most unit tests) writes as before", async () => {
    const t = vaultFor();
    const a = await newCopy(platform);
    await a.atomic.atomicWriteFile(t.vault as never, "note.md", enc("hello"));
    expect(fs.readFileSync(t.abs("note.md"), "utf8")).toBe("hello");
  });

  it("🔑 the lock: once the new copy claims, the old copy's crash-safe write is refused and the disk is untouched", async () => {
    const t = vaultFor();
    fs.writeFileSync(t.abs("note.md"), "old");
    const a = await newCopy(platform);
    a.live.claimCurrentCopy();
    await a.atomic.atomicWriteFile(t.vault as never, "note.md", enc("from A, while current"));
    const b = await newCopy(platform);
    b.live.claimCurrentCopy();

    const refused = a.atomic.atomicWriteFile(t.vault as never, "note.md", enc("from A, retired"));
    await expect(refused).rejects.toBeInstanceOf(a.errors.RetiredCopyError);
    await expect(a.atomic.atomicWriteFile(t.vault as never, "new.md", enc("x"))).rejects.toBeInstanceOf(a.errors.CancelledError);
    expect(fs.readFileSync(t.abs("note.md"), "utf8")).toBe("from A, while current");
    expect(fs.existsSync(t.abs("new.md"))).toBe(false);
    expect(t.leftovers()).toEqual([]);
    expect(a.live.atomicWritesInFlight()).toBe(0);

    await b.atomic.atomicWriteFile(t.vault as never, "note.md", enc("from B"));
    expect(fs.readFileSync(t.abs("note.md"), "utf8")).toBe("from B");
  });

  it("🔑 switched off with no successor: the copy retires and writes nothing more", async () => {
    const t = vaultFor();
    const a = await newCopy(platform);
    a.live.claimCurrentCopy();
    a.live.retireThisCopy();
    await expect(a.atomic.atomicWriteFile(t.vault as never, "note.md", enc("x"))).rejects.toBeInstanceOf(a.errors.RetiredCopyError);
    expect(() => a.live.refuseIfRetired()).toThrow(a.errors.RetiredCopyError);
    expect(fs.existsSync(t.abs("note.md"))).toBe(false);
  });

  it("🔑 a retired copy cannot take the place back by retiring after the new copy claimed", async () => {
    const t = vaultFor();
    const a = await newCopy(platform);
    a.live.claimCurrentCopy();
    const b = await newCopy(platform);
    b.live.claimCurrentCopy();
    a.live.retireThisCopy(); // the old copy's onunload runs late
    await b.atomic.atomicWriteFile(t.vault as never, "note.md", enc("from B"));
    expect(() => b.live.refuseIfRetired()).not.toThrow();
    expect(fs.readFileSync(t.abs("note.md"), "utf8")).toBe("from B");
  });

  it("🔑 a write already in flight when the new copy claims finishes whole (checked at the start, not between steps)", async () => {
    const t = vaultFor();
    fs.writeFileSync(t.abs("note.md"), "old");
    const a = await newCopy(platform);
    a.live.claimCurrentCopy();
    const p = parkFirstWrite(t.vault);
    const write = a.atomic.atomicWriteFile(p.vault as never, "note.md", enc("new, whole"));
    await p.parked;
    expect(a.live.atomicWritesInFlight()).toBe(1);
    const b = await newCopy(platform);
    b.live.claimCurrentCopy();
    expect(b.live.atomicWritesInFlight()).toBe(1); // the count is shared
    p.release();
    await write;
    expect(fs.readFileSync(t.abs("note.md"), "utf8")).toBe("new, whole");
    expect(t.leftovers()).toEqual([]);
    expect(b.live.atomicWritesInFlight()).toBe(0);
  });

  it("the in-flight count goes back to zero when a crash-safe write fails inside", async () => {
    const t = vaultFor();
    const a = await newCopy(platform);
    a.live.claimCurrentCopy();
    const broken = new Proxy(t.vault, {
      get: (tv, k, r) =>
        k === "adapter"
          ? new Proxy(tv.adapter, {
              get: (ta, kk, rr) =>
                kk === "writeBinary" || kk === "write"
                  ? async () => {
                      throw new Error("disk full");
                    }
                  : Reflect.get(ta, kk, rr),
            })
          : Reflect.get(tv, k, r),
    });
    await expect(a.atomic.atomicWriteFile(broken as never, "note.md", enc("x"))).rejects.toThrow("disk full");
    expect(a.live.atomicWritesInFlight()).toBe(0);
  });

  describe("🔑 the gate: the new copy's start waits until no other copy has work in flight", () => {
    it("nothing in flight → it goes at once", async () => {
      const b = await newCopy(platform);
      b.live.claimCurrentCopy();
      let done = false;
      await Promise.race([
        b.live.untilPreviousCopyStopped().then(() => (done = true)),
        new Promise((r) => setTimeout(r, 1000)),
      ]);
      expect(done).toBe(true);
    });

    it("an old copy's drain in flight → it waits, and goes when that drain leaves", async () => {
      const a = await newCopy(platform);
      a.live.claimCurrentCopy();
      a.live.enterDrain();
      const b = await newCopy(platform);
      b.live.claimCurrentCopy();
      let done = false;
      const gate = b.live.untilPreviousCopyStopped().then(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      a.live.leaveDrain();
      await Promise.race([gate, new Promise((r) => setTimeout(r, 1000))]);
      expect(done).toBe(true);
    });

    // No time limit (owner, 2026-11-27) — and onload has no logger yet, so a
    // wait that lasts would be invisible. One console line after a few
    // seconds says what the start is waiting for; never a Notice.
    it("a wait that lasts says so once in the console, and still goes when the old drain leaves", async () => {
      const a = await newCopy(platform);
      a.live.claimCurrentCopy();
      a.live.enterDrain();
      const b = await newCopy(platform);
      b.live.claimCurrentCopy();
      const warned: unknown[][] = [];
      const orig = console.warn;
      console.warn = (...args: unknown[]) => void warned.push(args);
      try {
        let done = false;
        const gate = b.live.untilPreviousCopyStopped(20, 200).then(() => (done = true));
        await new Promise((r) => setTimeout(r, 600));
        expect(done).toBe(false);
        expect(warned).toHaveLength(1);
        expect(String(warned[0][0])).toMatch(/previous copy of the plugin is still stopping/);
        a.live.leaveDrain();
        await Promise.race([gate, new Promise((r) => setTimeout(r, 1000))]);
        expect(done).toBe(true);
        expect(warned).toHaveLength(1);
      } finally {
        console.warn = orig;
      }
    });

    it("an old copy's crash-safe write in flight → it waits, and goes when the write is whole", async () => {
      const t = vaultFor();
      const a = await newCopy(platform);
      a.live.claimCurrentCopy();
      const p = parkFirstWrite(t.vault);
      const write = a.atomic.atomicWriteFile(p.vault as never, "note.md", enc("whole"));
      await p.parked;
      const b = await newCopy(platform);
      b.live.claimCurrentCopy();
      let done = false;
      const gate = b.live.untilPreviousCopyStopped().then(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      p.release();
      await write;
      await Promise.race([gate, new Promise((r) => setTimeout(r, 1000))]);
      expect(done).toBe(true);
      expect(fs.readFileSync(t.abs("note.md"), "utf8")).toBe("whole");
    });

    // Owner, 2026-11-29, chapter 3. A batch write is plain file writes, so
    // the crash-safe count did not see it: the new copy's start-up repair
    // could run BEFORE the old copy's batch write ended. That write, refused
    // part-way (the old copy is retired, its next store write throws), left
    // its claim behind after the repair had looked — and every drain then
    // waited 30 s on it and sent nothing, until the next start.
    it("🔑 an old copy's batch write in flight → it waits, so the repair after it finds the claim that write left", async () => {
      const t = vaultFor();
      fs.writeFileSync(t.abs("a.md"), "edited\n");
      const a = await newCopy(platform);
      a.live.claimCurrentCopy();
      const p = parkFirstWrite(t.vault);
      const write = writerOf(a, p.vault)
        .writeBatch([edited("a.md")])
        .catch((e: unknown) => e);
      await p.parked; // before its claim is on disk
      const b = await newCopy(platform);
      b.live.claimCurrentCopy(); // a is retired from here on
      let done = false;
      const start = b.live
        .untilPreviousCopyStopped(10)
        .then(() => claimerOf(b, t.vault).recoverStaleCommitClaims())
        .then(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      p.release();
      const outcome = await write;
      // Refused part-way, at its first store write: a stop, never a failure.
      expect(outcome).toBeInstanceOf(a.errors.RetiredCopyError);
      await Promise.race([start, new Promise((r) => setTimeout(r, 2000))]);
      expect(done).toBe(true);
      expect(claimsLeft(t.root)).toEqual([]);
    });

    it("an old copy's fold into the last batch in flight → it waits, and goes when the fold ends", async () => {
      const t = vaultFor();
      fs.writeFileSync(t.abs("a.md"), "one\n");
      const a = await newCopy(platform);
      a.live.claimCurrentCopy();
      await writerOf(a, t.vault).writeBatch([edited("a.md")]);
      fs.writeFileSync(t.abs("b.md"), "two\n");
      const p = parkFirstWrite(t.vault);
      const fold = writerOf(a, p.vault).consolidateIntoTail([edited("b.md")]);
      await p.parked;
      const b = await newCopy(platform);
      b.live.claimCurrentCopy();
      let done = false;
      const gate = b.live.untilPreviousCopyStopped(10).then(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      p.release();
      await fold.catch(() => {});
      await Promise.race([gate, new Promise((r) => setTimeout(r, 1000))]);
      expect(done).toBe(true);
    });

    it("the batch-write count goes back to zero when the write fails inside", async () => {
      const t = vaultFor();
      fs.writeFileSync(t.abs("a.md"), "edited\n");
      const a = await newCopy(platform);
      a.live.claimCurrentCopy();
      const broken = new Proxy(t.vault, {
        get: (tv, k, r) =>
          k === "adapter"
            ? new Proxy(tv.adapter, {
                get: (ta, kk, rr) =>
                  kk === "rename"
                    ? async () => {
                        throw new Error("disk full");
                      }
                    : Reflect.get(ta, kk, rr),
              })
            : Reflect.get(tv, k, r),
      });
      await expect(
        writerOf(a, broken as Vault).writeBatch([edited("a.md")]),
      ).rejects.toThrow("disk full");
      const b = await newCopy(platform);
      b.live.claimCurrentCopy();
      let done = false;
      await Promise.race([
        b.live.untilPreviousCopyStopped(10).then(() => (done = true)),
        new Promise((r) => setTimeout(r, 1000)),
      ]);
      expect(done).toBe(true);
    });
  });
});
