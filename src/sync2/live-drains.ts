// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// Drains in flight in this window, across plugin INSTANCES (owner,
// 2026-11-24, chapter 6 H13). Obsidian does not await a plugin's
// onunload: after a disable + enable (or our own self-update reload) the
// new instance's onload can run while the old instance's drain is still
// stopping. A module variable cannot see that — main.js is evaluated again
// and starts from zero — so the count lives on the global object, under a
// registry symbol shared by every copy of this module. A killed process
// starts from zero, which is right: then no drain can be running.
//
// A counter, not a flag: two reloads in a row must not see a stale clear.

import { RetiredCopyError } from "../errors";

const KEY = Symbol.for("git-easy-sync.drains-in-flight");

type Holder = { [KEY]?: number };

export function drainsInFlight(): number {
  return (globalThis as Holder)[KEY] ?? 0;
}

export function enterDrain(): void {
  (globalThis as Holder)[KEY] = drainsInFlight() + 1;
}

export function leaveDrain(): void {
  (globalThis as Holder)[KEY] = Math.max(0, drainsInFlight() - 1);
}

// ── Two plugin copies (chapter 6; owner, 2026-11-27) ─────────────────
//
// Obsidian does not wait for onunload, so after a disable + enable, an
// update by another tool, or our own reload, the OLD copy's code runs on
// until its next await fails — while the NEW copy starts. Two rules:
//
//   THE LOCK. The new copy claims the "current copy" place on the first line
//   of its onload; onunload gives the place up. A copy that has claimed and
//   is no longer current is retired: every write it still tries is refused
//   (RetiredCopyError) — at the START of the write, so a write already
//   started finishes whole. A copy that never claimed (unit tests) is never
//   refused.
//
//   THE GATE. Right after claiming, the new copy waits until no copy has
//   work in flight — a drain (above) or a crash-safe write (below) — and
//   only then repairs, sweeps or syncs. Nothing of its own runs yet, so what
//   it waits for is the old copy's.
//
// The copy's identity is module state: main.js is evaluated afresh for every
// copy, so every copy has its own. The place and the counts live on the
// global object, which all copies in the window share; a killed process
// starts from nothing, as it should.

const CURRENT = Symbol.for("git-easy-sync.current-copy");
const WRITES = Symbol.for("git-easy-sync.atomic-writes-in-flight");
type Shared = { [CURRENT]?: object | null; [WRITES]?: number };
const shared = globalThis as Shared;

const THIS_COPY: object = {};
let claimed = false;

export function claimCurrentCopy(): void {
  shared[CURRENT] = THIS_COPY;
  claimed = true;
}

// onunload. Only gives the place up if it is still ours: an old copy whose
// onunload runs after the new copy claimed must not take it back.
export function retireThisCopy(): void {
  if (shared[CURRENT] === THIS_COPY) shared[CURRENT] = null;
}

export function isRetiredCopy(): boolean {
  return claimed && shared[CURRENT] !== THIS_COPY;
}

export function refuseIfRetired(): void {
  if (isRetiredCopy()) throw new RetiredCopyError();
}

export function atomicWritesInFlight(): number {
  return shared[WRITES] ?? 0;
}

export function enterAtomicWrite(): void {
  shared[WRITES] = atomicWritesInFlight() + 1;
}

export function leaveAtomicWrite(): void {
  shared[WRITES] = Math.max(0, atomicWritesInFlight() - 1);
}

// No time limit (owner, 2026-11-27): the old copy's awaits fail as soon as
// its onunload has run (the drain is cancelled, requests are aborted, the
// worker client refuses), so the wait is the length of one write. Something
// that keeps it waiting is a defect to fix, not a case to wait out.
export async function untilPreviousCopyStopped(pollMs = 50): Promise<void> {
  while (drainsInFlight() > 0 || atomicWritesInFlight() > 0) {
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
