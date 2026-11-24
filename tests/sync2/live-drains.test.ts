// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Drains in flight across plugin instances (owner, 2026-11-24, chapter 6
// H13): the count lives on the global object under a registry symbol, so a
// re-evaluated main.js (a reload) still sees an older instance's drain.

import { afterEach, describe, expect, it } from "vitest";
import { drainsInFlight, enterDrain, leaveDrain } from "../../src/sync2/live-drains";

const KEY = Symbol.for("git-easy-sync.drains-in-flight");

describe("🔑 live drains — a count that outlives a plugin instance", () => {
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[KEY];
  });

  it("enter / leave count up and down, never below zero", () => {
    expect(drainsInFlight()).toBe(0);
    enterDrain();
    enterDrain();
    expect(drainsInFlight()).toBe(2);
    leaveDrain();
    expect(drainsInFlight()).toBe(1);
    leaveDrain();
    leaveDrain();
    expect(drainsInFlight()).toBe(0);
  });

  it("lives on the global object under a registry symbol (what a fresh copy of the module reads)", () => {
    enterDrain();
    expect((globalThis as Record<symbol, unknown>)[Symbol.for("git-easy-sync.drains-in-flight")]).toBe(1);
  });
});
