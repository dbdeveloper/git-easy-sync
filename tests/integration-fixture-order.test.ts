// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// The integration fixture runs the plugin's start-up recovery (owner,
// 2026-11-25, chapter 6) — and in the SAME order as main.ts initSync2, or
// a scenario that restarts a client would prove an order the product does
// not have. Read from both sources.

import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

const steps: Array<[string, string, string]> = [
  // Two plugin copies (chapter 6; owner, 2026-11-27): the place first, then
  // the wait for the older copy — before ANY recovery touches the disk.
  ["claim the current-copy place", "claimCurrentCopy();", "claimCurrentCopy();"],
  ["wait for the older copy to stop", "await untilPreviousCopyStopped();", "await untilPreviousCopyStopped();"],
  ["restore store files from their backup", "await restoreMissingFromBackup(", "await restoreMissingFromBackup("],
  ["the hot metadata", "const hotMeta = new HotMetadataStore(", "const hotMeta = new HotMetadataStore("],
  ["the Deleted bin reconciled", "await deletedStore.reconcile();", "await deletedStore.reconcile();"],
  ["stale commit claims repaired", ".recoverStaleCommitClaims();", "}).recoverStaleCommitClaims();"],
  ["the ledger loaded", "await conflictStoreV2.load();", "await conflictStoreV2.load();"],
  ["the atomic-write sweep", ".sweep();", "await recovery.sweep();"],
  ["the copy-replacement recovery", "await siblingTx.recoverIfNeeded();", "await siblingTx.recoverIfNeeded();"],
];

describe("🔑 the integration fixture starts the plugin as main.ts does", () => {
  const fixture = fs.readFileSync(path.join(__dirname, "integration/scenarios/sync2/helpers.ts"), "utf8");
  const main = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
  const order = (src: string, which: 1 | 2) =>
    steps.map((s) => {
      const at = src.indexOf(s[which]);
      expect(at, `${s[0]} in ${which === 1 ? "the fixture" : "main.ts"}`).toBeGreaterThan(0);
      return at;
    });
  it("every step is there, in the same order, in both", () => {
    for (const positions of [order(fixture, 1), order(main, 2)]) {
      for (let i = 1; i < positions.length; i++) {
        expect(positions[i], steps[i][0]).toBeGreaterThan(positions[i - 1]);
      }
    }
  });
  // The gate replaces the old special case: once the older copy has
  // stopped, the copy-replacement recovery runs like every other one.
  it("no recovery keeps its own live-drain check — the gate covers them all", () => {
    expect(fixture).not.toMatch(/drainsInFlight\(\)/);
    expect(main).not.toMatch(/drainsInFlight\(\)/);
  });

  // Code only: the comments next to these lines talk about "await" too.
  const code = (src: string) => src.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");

  it("main.ts claims and waits on the FIRST lines of onload, before the interrupted-reset catch-up", () => {
    const onload = code(main.slice(main.indexOf("async onload(): Promise<void> {")));
    const claim = onload.indexOf("claimCurrentCopy();");
    const gate = onload.indexOf("await untilPreviousCopyStopped();");
    const reset = onload.indexOf("if (await hasResetMarker(");
    const boot = onload.indexOf("await runSelfUpdateBootloader(");
    expect(claim).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(claim);
    expect(reset).toBeGreaterThan(gate);
    expect(boot).toBeGreaterThan(gate);
    // Nothing that awaits comes before the claim.
    expect(onload.slice(0, claim)).not.toMatch(/await /);
  });

  it("the fixture's unload stops the engine in main.ts onunload's order: place, drain, worker", () => {
    const at = fixture.indexOf("export function unloadAsObsidianWould(");
    const body = fixture.slice(at, fixture.indexOf("\n}\n", at));
    const retire = body.indexOf("retireThisCopy();");
    const cancel = body.indexOf("c.manager.cancelDrain();");
    const terminate = body.indexOf("c.worker?.terminate();");
    expect(retire).toBeGreaterThan(0);
    expect(cancel).toBeGreaterThan(retire);
    expect(terminate).toBeGreaterThan(cancel);
    const onunload = main.slice(main.indexOf("async onunload(): Promise<void> {"));
    expect(onunload.indexOf("this.sync2Manager?.cancelDrain();")).toBeLessThan(onunload.indexOf("this.workerClient?.terminate();"));
  });

  it("main.ts onunload gives the place up first and stops everything before its one await", () => {
    const start = main.indexOf("async onunload(): Promise<void> {");
    const body = code(main.slice(start, main.indexOf("\n  }\n", start)));
    const retire = body.indexOf("retireThisCopy();");
    const cancel = body.indexOf("this.sync2Manager?.cancelDrain();");
    const terminate = body.indexOf("this.workerClient?.terminate();");
    const firstAwait = body.indexOf("await ");
    expect(retire).toBeGreaterThan(0);
    expect(body.slice(0, retire)).not.toMatch(/this\.\w+/); // the very first statement
    expect(cancel).toBeGreaterThan(retire);
    expect(terminate).toBeGreaterThan(retire);
    // Obsidian does not await onunload: whatever comes after an await runs
    // only later, beside the new copy. So every stop comes before it.
    expect(firstAwait).toBeGreaterThan(cancel);
    expect(firstAwait).toBeGreaterThan(terminate);
  });
});
