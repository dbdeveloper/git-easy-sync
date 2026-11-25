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
  it("the copy-replacement recovery is guarded by the live-drain count in both", () => {
    expect(fixture).toMatch(/if \(drainsInFlight\(\) === 0\) await siblingTx\.recoverIfNeeded\(\);/);
    expect(main).toMatch(/if \(drainsInFlight\(\) === 0\) \{\s*try \{\s*await siblingTx\.recoverIfNeeded\(\);/);
  });
});
