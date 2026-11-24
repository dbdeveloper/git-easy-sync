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
