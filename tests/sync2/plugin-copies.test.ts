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

type Live = typeof import("../../src/sync2/live-drains");
type Atomic = typeof import("../../src/sync2/atomic-write");
type Errors = typeof import("../../src/errors");
interface Copy {
  live: Live;
  atomic: Atomic;
  errors: Errors;
}

const GLOBAL_KEYS = [
  "git-easy-sync.drains-in-flight",
  "git-easy-sync.current-copy",
  "git-easy-sync.atomic-writes-in-flight",
];

async function newCopy(platform: "desktop" | "mobile"): Promise<Copy> {
  vi.resetModules();
  const obsidian = (await import("obsidian")) as unknown as { setMockPlatform(p: string): void };
  obsidian.setMockPlatform(platform);
  return {
    live: await import("../../src/sync2/live-drains"),
    atomic: await import("../../src/sync2/atomic-write"),
    errors: await import("../../src/errors"),
  };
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
  });
});
