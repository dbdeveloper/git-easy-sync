import { describe, it, expect, beforeEach } from "vitest";
import {
  IntervalScheduler,
  IntervalSchedulerDeps,
} from "../../src/sync2/interval-scheduler";

// A tiny fake-timer harness: tracks each setInterval call so a test
// can fire the registered callback by hand. clearInterval marks the
// timer dead; subsequent fire() calls are silent no-ops.
function fakeTimer() {
  let nextId = 1;
  const fns = new Map<number, () => void>();
  const intervals = new Map<number, number>();
  return {
    setInterval: (fn: () => void, ms: number): number => {
      const id = nextId++;
      fns.set(id, fn);
      intervals.set(id, ms);
      return id;
    },
    clearInterval: (id: number): void => {
      fns.delete(id);
      intervals.delete(id);
    },
    fire: (id: number): void => {
      const fn = fns.get(id);
      if (fn) fn();
    },
    activeIds: (): number[] => [...fns.keys()],
    intervalOf: (id: number): number | undefined => intervals.get(id),
  };
}

// Spy-ops that record every call. Each op resolves immediately unless
// the test rejects() it to simulate a failure.
function makeOps() {
  const calls: string[] = [];
  let drainError: Error | null = null;
  let fullSyncError: Error | null = null;
  const errors: { label: string; err: string }[] = [];
  return {
    calls,
    setDrainError(e: Error | null) {
      drainError = e;
    },
    setFullSyncError(e: Error | null) {
      fullSyncError = e;
    },
    errors,
    deps: {
      drain: async (): Promise<void> => {
        calls.push("drain");
        if (drainError) throw drainError;
      },
      fullSync: async (): Promise<void> => {
        calls.push("fullSync");
        if (fullSyncError) throw fullSyncError;
      },
      logError: (label: string, err: string) => {
        errors.push({ label, err });
      },
    },
  };
}

function makeDeps(
  ops: ReturnType<typeof makeOps>,
  timer: ReturnType<typeof fakeTimer>,
  cfg: {
    isConfigured?: boolean;
    intervalEnabled?: boolean;
    intervalMinutes?: number;
    autoCommit?: boolean;
  } = {},
): IntervalSchedulerDeps {
  return {
    isConfigured: () => cfg.isConfigured ?? true,
    intervalEnabled: () => cfg.intervalEnabled ?? false,
    intervalMinutes: () => cfg.intervalMinutes ?? 5,
    syncStartsWithCommit: () => cfg.autoCommit ?? false,
    drain: ops.deps.drain,
    fullSync: ops.deps.fullSync,
    logError: ops.deps.logError,
    setInterval: timer.setInterval,
    clearInterval: timer.clearInterval,
  };
}

describe("IntervalScheduler — start/stop", () => {
  let ops: ReturnType<typeof makeOps>;
  let timer: ReturnType<typeof fakeTimer>;

  beforeEach(() => {
    ops = makeOps();
    timer = fakeTimer();
  });

  it("start registers a setInterval; cadence is intervalMinutes when enabled", () => {
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true, intervalMinutes: 3 }),
    );
    s.start();
    expect(timer.activeIds()).toHaveLength(1);
    const [id] = timer.activeIds();
    expect(timer.intervalOf(id)).toBe(3 * 60 * 1000);
  });

  // 🔴 Owner, 2026-11-14: in manual mode NOTHING syncs on its own. There
  // used to be a 5-min "watchdog" timer here that drained (pushed AND
  // pulled into the vault) whenever the queue held batches — a background
  // sync the person never asked for, after a "Sync failed" had already
  // told them nothing happened. It is removed: no timer at all.
  it("🔴 interval OFF → start registers NO timer (manual mode never syncs on its own)", () => {
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: false, intervalMinutes: 1 }),
    );
    s.start();
    expect(timer.activeIds()).toEqual([]);
    expect(s.getTimerId()).toBeNull();
  });

  it("intervalMinutes < 1 clamps to 1 min (sanity floor)", () => {
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true, intervalMinutes: 0 }),
    );
    s.start();
    const [id] = timer.activeIds();
    expect(timer.intervalOf(id)).toBe(1 * 60 * 1000);
  });

  it("second start() while a timer is active is a no-op", () => {
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true }),
    );
    s.start();
    s.start();
    expect(timer.activeIds()).toHaveLength(1);
  });

  it("stop() clears the registered timer", () => {
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true }),
    );
    s.start();
    expect(timer.activeIds()).toHaveLength(1);
    s.stop();
    expect(timer.activeIds()).toHaveLength(0);
  });
});

describe("IntervalScheduler.tick — interval ON + autoCommit ON", () => {
  it("calls fullSync, nothing else", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true, autoCommit: true }),
    );
    await s.tick();
    expect(ops.calls).toEqual(["fullSync"]);
  });

  it("logs but doesn't throw when fullSync rejects", async () => {
    const ops = makeOps();
    ops.setFullSyncError(new Error("boom"));
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true, autoCommit: true }),
    );
    await expect(s.tick()).resolves.not.toThrow();
    expect(ops.errors).toEqual([
      { label: "Interval sync failed", err: "Error: boom" },
    ]);
  });
});

describe("IntervalScheduler.tick — interval ON + autoCommit OFF", () => {
  it("calls drain (which pulls + pushes internally)", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true, autoCommit: false }),
    );
    await s.tick();
    expect(ops.calls).toEqual(["drain"]);
  });

  it("logs but doesn't throw when drain rejects", async () => {
    const ops = makeOps();
    ops.setDrainError(new Error("net"));
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true, autoCommit: false }),
    );
    await expect(s.tick()).resolves.not.toThrow();
    expect(ops.errors).toEqual([
      { label: "Interval drain failed", err: "Error: net" },
    ]);
  });
});

describe("IntervalScheduler.tick — manual mode (interval OFF)", () => {
  // The scheduler no longer even asks whether the queue holds batches:
  // a tick in manual mode (a timer left over from before a switch to
  // "Manually") must start nothing — no drain, no commit.
  it("🔴 interval OFF → tick does nothing (no drain, no commit)", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: false, autoCommit: true }),
    );
    await s.tick();
    expect(ops.calls).toEqual([]);
    expect(ops.errors).toEqual([]);
  });
});

describe("IntervalScheduler.tick — gating", () => {
  it("unconfigured plugin → tick is a no-op", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, {
        isConfigured: false,
        intervalEnabled: true,
        autoCommit: true,
      }),
    );
    await s.tick();
    expect(ops.calls).toEqual([]);
  });
});

describe("IntervalScheduler.runStartup", () => {
  it("autoCommit ON → fullSync", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { autoCommit: true }),
    );
    await s.runStartup();
    expect(ops.calls).toEqual(["fullSync"]);
  });

  it("autoCommit OFF → drain (which pulls + pushes)", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { autoCommit: false }),
    );
    await s.runStartup();
    expect(ops.calls).toEqual(["drain"]);
  });

  it("startup ignores intervalEnabled (always fullCycle)", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, {
        intervalEnabled: false,
        autoCommit: false,
      }),
    );
    await s.runStartup();
    expect(ops.calls).toEqual(["drain"]);
  });

  it("unconfigured plugin → runStartup is a no-op", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { isConfigured: false }),
    );
    await s.runStartup();
    expect(ops.calls).toEqual([]);
  });

  it("logs Startup-prefixed error label when drain rejects", async () => {
    const ops = makeOps();
    ops.setDrainError(new Error("oops"));
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { autoCommit: false }),
    );
    await s.runStartup();
    expect(ops.errors).toEqual([
      { label: "Startup drain failed", err: "Error: oops" },
    ]);
  });
});

describe("IntervalScheduler — timer integration", () => {
  it("fire() on the registered timer triggers a tick", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true, autoCommit: true }),
    );
    s.start();
    const [id] = timer.activeIds();
    timer.fire(id);
    // The setInterval callback is `void this.tick()`; let async land.
    await new Promise((r) => setTimeout(r, 0));
    expect(ops.calls).toEqual(["fullSync"]);
  });

  it("multiple fires invoke tick multiple times", async () => {
    const ops = makeOps();
    const timer = fakeTimer();
    const s = new IntervalScheduler(
      makeDeps(ops, timer, { intervalEnabled: true, autoCommit: true }),
    );
    s.start();
    const [id] = timer.activeIds();
    timer.fire(id);
    timer.fire(id);
    timer.fire(id);
    await new Promise((r) => setTimeout(r, 0));
    expect(ops.calls).toEqual(["fullSync", "fullSync", "fullSync"]);
  });
});

// Owner, 2026-10-11: the "too large for the repo" pop-up shows for a manual
// Commit/Sync and for the sync at plugin start, but the PERIODIC sync must
// skip big files SILENTLY. Both automatic paths reach the same fullSync, so
// the scheduler now says which one it is.
describe("IntervalScheduler — fullSync says why it runs", () => {
  it("a periodic tick calls fullSync('interval'); the startup pulse calls fullSync('startup')", async () => {
    const reasons: string[] = [];
    const ops = makeOps();
    const timer = fakeTimer();
    const deps = makeDeps(ops, timer, { intervalEnabled: true, autoCommit: true });
    deps.fullSync = async (reason?: string) => {
      reasons.push(String(reason));
    };
    const s = new IntervalScheduler(deps);
    await s.tick();
    await s.runStartup();
    expect(reasons).toEqual(["interval", "startup"]);
  });
});

// Owner, 2026-11-20/21: while the connection fields (token, owner,
// repository, branch) are being edited in Settings, nothing starts on its
// own — a tick would read a half-typed name (a repository GitHub does not
// know, or worse, a real but wrong one) and, since a changed repository
// now stops the run in progress, kill it for nothing. The edit ends when
// Settings close. Every deferred run is logged.
describe("🔑 IntervalScheduler — nothing automatic while the connection fields are being edited", () => {
  for (const autoCommit of [true, false]) {
    const shape = autoCommit ? "Sync with a Commit" : "drain only";

    it(`a tick is deferred and logged; the next tick after the edit runs (${shape})`, async () => {
      const ops = makeOps();
      const timer = fakeTimer();
      let editing = true;
      const info: string[] = [];
      const s = new IntervalScheduler({
        ...makeDeps(ops, timer, { intervalEnabled: true, autoCommit }),
        settingsBeingEdited: () => editing,
        logInfo: (m) => info.push(m),
      });
      await s.tick();
      expect(ops.calls).toEqual([]);
      expect(info.length).toBe(1);
      editing = false;
      await s.tick();
      expect(ops.calls).toEqual([autoCommit ? "fullSync" : "drain"]);
    });

    // The start-up sync fires 5 s after the layout is ready, and Settings
    // can be open by then. Dropping it would lose it for the session in
    // manual mode (no tick to catch up), so it runs when Settings close —
    // once.
    it(`the start-up sync is deferred, then runs ONCE when Settings close (${shape})`, async () => {
      const ops = makeOps();
      const timer = fakeTimer();
      let editing = true;
      const s = new IntervalScheduler({
        ...makeDeps(ops, timer, { autoCommit }),
        settingsBeingEdited: () => editing,
        logInfo: () => {},
      });
      await s.runStartup();
      expect(ops.calls).toEqual([]);
      editing = false;
      await s.settingsEditEnded();
      expect(ops.calls).toEqual([autoCommit ? "fullSync" : "drain"]);
      await s.settingsEditEnded();
      expect(ops.calls.length, "only once").toBe(1);
    });

    it(`closing Settings runs nothing when no start-up sync was deferred (${shape})`, async () => {
      const ops = makeOps();
      const timer = fakeTimer();
      const s = new IntervalScheduler({
        ...makeDeps(ops, timer, { intervalEnabled: true, autoCommit }),
        settingsBeingEdited: () => true,
        logInfo: () => {},
      });
      await s.tick(); // a deferred TICK is not replayed: the next one comes anyway
      await s.settingsEditEnded();
      expect(ops.calls).toEqual([]);
    });
  }
});
