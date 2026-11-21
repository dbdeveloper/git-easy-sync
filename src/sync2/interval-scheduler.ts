// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// IntervalScheduler — the timer + startup orchestration that drives
// background syncs. Lives outside main.ts so its decision branches
// (interval tick, startup) can be unit-tested without spinning up a real
// Obsidian instance.
//
// Two modes:
//
//   1. Interval-enabled (syncStrategy === "interval")
//      Every tick: a full sync (commit + drain) like a manual Sync click
//      when "Sync starts with commit" is ON, a drain only when it is OFF.
//
//   2. Interval-disabled ("Manually")
//      NO timer at all — nothing syncs on its own (owner, 2026-11-14).
//      A 5-min "watchdog" that drained whenever the queue held batches
//      lived here until then: it pushed AND pulled into the vault in the
//      background after a "Sync failed" had already told the person that
//      nothing happened. Removed; the next Sync the person starts
//      finishes the work.
//
// The startup pulse ("Sync on startup") is the same decision as an
// interval tick, whatever the strategy: the person opted into it.

export interface IntervalSchedulerDeps {
  // Settings predicates. Read live so the scheduler picks up settings
  // changes on the next tick without rebuilding.
  isConfigured: () => boolean;
  intervalEnabled: () => boolean;
  intervalMinutes: () => number;
  syncStartsWithCommit: () => boolean;

  // Sync2Manager ops the scheduler drives. All async; rejections are
  // caught and routed to logError so a single failed tick doesn't
  // tear down the interval.
  drain: () => Promise<void>;
  // Why it runs (owner, 2026-10-11): the periodic sync skips files too
  // large for the repo SILENTLY; the startup sync shows the pop-up like a
  // manual one.
  fullSync: (reason: "interval" | "startup") => Promise<void>;

  logError: (label: string, err: string) => void;
  // Owner, 2026-11-20/21: while the connection fields (token, owner,
  // repository, branch) are being edited in Settings, nothing starts on
  // its own — a tick would read a half-typed name and, since a changed
  // repository stops the run in progress, kill it for nothing. Each
  // deferred run is logged.
  settingsBeingEdited?: () => boolean;
  logInfo?: (msg: string) => void;

  // Timer hooks. Defaults wire to window.setInterval/clearInterval in
  // production; tests inject a fake-timer so they can advance time
  // and assert tick behaviour without real sleeps.
  setInterval: (fn: () => void, ms: number) => number;
  clearInterval: (id: number) => void;
}

export class IntervalScheduler {
  private timerId: number | null = null;
  private startupDeferred = false;

  constructor(private readonly deps: IntervalSchedulerDeps) {}

  // Returns the active timer id (or null when stopped). Plugin code
  // uses this to hand the id to Obsidian's registerInterval() so the
  // timer is cleaned up on plugin disable, parallel to our own stop().
  getTimerId(): number | null {
    return this.timerId;
  }

  // Wire up the timer — only for the interval strategy; in manual mode
  // there is no timer (see the header). Subsequent start() calls while a
  // timer is already active are no-ops.
  start(): void {
    if (this.timerId !== null) return;
    if (!this.deps.intervalEnabled()) return;
    const minutes = Math.max(1, this.deps.intervalMinutes());
    const ms = minutes * 60 * 1000;
    this.timerId = this.deps.setInterval(() => {
      void this.tick();
    }, ms);
  }

  stop(): void {
    if (this.timerId === null) return;
    this.deps.clearInterval(this.timerId);
    this.timerId = null;
  }

  // One interval iteration. Exposed (not just private) so tests can
  // drive it directly without juggling fake timers.
  async tick(): Promise<void> {
    if (!this.deps.isConfigured()) return;
    // A timer left over from before a switch to "Manually" must not sync.
    if (!this.deps.intervalEnabled()) return;
    await this.fullCycle("Interval");
  }

  // Plugin-onload entry point: same decision as a manual interval tick
  // when intervalEnabled would have been true, regardless of the
  // actual syncStrategy setting. "Sync on startup" means "behave as if
  // I clicked Sync right now"; the strategy switch governs subsequent
  // ticks, not the one-shot startup pulse.
  // Settings closed. A start-up sync deferred while they were open runs
  // now, once: it fires 5 s after the layout is ready, Settings may be
  // open by then, and in manual mode no tick would ever catch it up.
  async settingsEditEnded(): Promise<void> {
    if (!this.startupDeferred) return;
    this.startupDeferred = false;
    await this.runStartup();
  }

  async runStartup(): Promise<void> {
    if (!this.deps.isConfigured()) return;
    await this.fullCycle("Startup");
  }

  private async fullCycle(label: "Interval" | "Startup"): Promise<void> {
    if (this.deps.settingsBeingEdited?.()) {
      this.deps.logInfo?.(`${label} sync deferred: the connection settings are being edited`);
      // A deferred tick needs nothing: the next one comes. The start-up
      // sync comes once — it runs when Settings close (settingsEditEnded).
      if (label === "Startup") this.startupDeferred = true;
      return;
    }
    if (this.deps.syncStartsWithCommit()) {
      try {
        await this.deps.fullSync(label === "Interval" ? "interval" : "startup");
      } catch (err) {
        this.deps.logError(`${label} sync failed`, `${err}`);
      }
      return;
    }
    try {
      await this.deps.drain();
    } catch (err) {
      this.deps.logError(`${label} drain failed`, `${err}`);
    }
  }
}
