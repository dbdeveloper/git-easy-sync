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
//   work in flight — a drain (above), a crash-safe write or a Commit's batch
//   write (below) — and only then repairs, sweeps or syncs. Nothing of its
//   own runs yet, so what it waits for is the old copy's.
//
// The copy's identity is module state: main.js is evaluated afresh for every
// copy, so every copy has its own. The place and the counts live on the
// global object, which all copies in the window share; a killed process
// starts from nothing, as it should.

const CURRENT = Symbol.for("git-easy-sync.current-copy");
const WRITES = Symbol.for("git-easy-sync.atomic-writes-in-flight");
const BATCH_WRITES = Symbol.for("git-easy-sync.batch-writes-in-flight");
type Shared = { [CURRENT]?: object | null; [WRITES]?: number; [BATCH_WRITES]?: number };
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

// A Commit's batch write — a new batch or a fold into the last one — counted
// from its first step to its end, however it ends (owner, 2026-11-29,
// chapter 3). It is plain file writes, so the count above does not see it.
// Without this the new copy's start-up repair of commit claims could look
// BEFORE the old copy's batch write ended; refused part-way, that write left
// its claim after the repair, and every drain then waited on it and sent
// nothing until the next start. Counted, the repair runs after it and finds
// what it left.
export function batchWritesInFlight(): number {
  return shared[BATCH_WRITES] ?? 0;
}

export function enterBatchWrite(): void {
  shared[BATCH_WRITES] = batchWritesInFlight() + 1;
}

export function leaveBatchWrite(): void {
  shared[BATCH_WRITES] = Math.max(0, batchWritesInFlight() - 1);
}

// No time limit (owner, 2026-11-27): the old copy's awaits fail as soon as
// its onunload has run (the drain is cancelled, requests are aborted, the
// worker client refuses), so the wait is the length of one write. Something
// that keeps it waiting is a defect to fix, not a case to wait out — and so
// that it is SEEN: onload has no logger yet, so a wait that lasts says what
// it waits for once, in the console. Never a Notice.
export async function untilPreviousCopyStopped(pollMs = 50, sayAfterMs = 3000): Promise<void> {
  const startedAt = Date.now();
  let said = false;
  while (drainsInFlight() > 0 || atomicWritesInFlight() > 0 || batchWritesInFlight() > 0) {
    if (!said && Date.now() - startedAt >= sayAfterMs) {
      said = true;
      console.warn("[git-easy-sync] start waits: the previous copy of the plugin is still stopping", {
        drains: drainsInFlight(),
        crashSafeWrites: atomicWritesInFlight(),
        batchWrites: batchWritesInFlight(),
      });
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// ── What was asked while OUR OWN reload was pending (owner, 2026-11-27,
// option б) ──────────────────────────────────────────────────────────────
//
// After a Sync brings a new build of this plugin, the plugin reloads itself
// a few seconds later. A Commit or Sync started in that window would be torn
// down mid-run, so it is not started: it is remembered here, in the window,
// and the NEW copy runs it. However many were asked, it runs as ONE Commit,
// then ONE drain (owner: "10 commits and 10 syncs = one commit, then one
// drain"). A Commit of single files is kept only while no full Commit is
// asked — the full one covers them. `user`: at least one of them came from
// the person (the new copy then runs it with the usual windows and notices;
// only automatic runs → quietly). A killed window forgets it, as it should:
// the next Commit finds the changes anyway.

export interface AfterReload {
  commit: boolean;
  drain: boolean;
  files: string[];
  user: boolean;
}

const AFTER_RELOAD = Symbol.for("git-easy-sync.after-reload");
const queued = globalThis as { [AFTER_RELOAD]?: AfterReload };

export function queueForAfterReload(req: { commit?: boolean; drain?: boolean; file?: string; user: boolean }): void {
  const q = queued[AFTER_RELOAD] ?? { commit: false, drain: false, files: [], user: false };
  if (req.commit === true) q.commit = true;
  if (req.drain === true) q.drain = true;
  if (req.file !== undefined && !q.files.includes(req.file)) q.files.push(req.file);
  if (req.user) q.user = true;
  queued[AFTER_RELOAD] = q;
}

// Takes it: a second call finds nothing, so it runs once.
export function takeQueuedForAfterReload(): AfterReload | null {
  const q = queued[AFTER_RELOAD] ?? null;
  delete queued[AFTER_RELOAD];
  return q;
}

export function dropQueuedForAfterReload(): void {
  delete queued[AFTER_RELOAD];
}
