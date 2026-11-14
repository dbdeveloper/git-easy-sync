import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { Vault } from "../../mock-obsidian";
import { historyReferencedShas } from "../../src/diff2/history-cache";

// TODO 63 step 2 (owner, 2026-11-14): History keeps the versions it
// downloads in sync_store, held by `.runtime/history/<tab>.json` — one per
// open History tab. This file tests the sweep's view of those jsons: the
// SHAs they name are references, so the sweep keeps those blobs.

const PLUGIN_ID = "git-easy-sync";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

describe("historyReferencedShas — the History tabs as a sweep source", () => {
  let dir: string;
  let vault: Vault;
  const warnings: string[] = [];
  const logger = { warn: (m: string) => warnings.push(m) };

  const historyAbs = (): string =>
    path.join(dir, ".obsidian", "plugins", PLUGIN_ID, ".runtime", "history");
  const putJson = (name: string, body: unknown): void => {
    fs.mkdirSync(historyAbs(), { recursive: true });
    fs.writeFileSync(
      path.join(historyAbs(), name),
      typeof body === "string" ? body : JSON.stringify(body),
    );
  };
  const tab = (p: string, blobs: Array<string | null>) => ({
    path: p,
    versions: blobs.map((blob, i) => ({ commit: `commit-${i}`, blob })),
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "history-cache-test-"));
    fs.mkdirSync(path.join(dir, ".obsidian"), { recursive: true });
    vault = new Vault(dir);
    warnings.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const read = () =>
    historyReferencedShas(vault as never, PLUGIN_ID, logger);

  it("no history folder (first run, or after a RESET) → no references, no error", async () => {
    expect(await read()).toEqual(new Set());
  });

  it("collects every downloaded version's SHA across all tabs", async () => {
    putJson("tab1.json", tab("a.md", [SHA_A, null, SHA_B]));
    putJson("tab2.json", tab("b.md", [SHA_B, SHA_C]));
    expect(await read()).toEqual(new Set([SHA_A, SHA_B, SHA_C]));
  });

  it("'not downloaded yet' and 'absent in that commit' are not references", async () => {
    putJson("tab1.json", tab("a.md", [null, "absent", SHA_A]));
    expect(await read()).toEqual(new Set([SHA_A]));
  });

  it("🔑 the half-way files of an atomic write count too: a rewrite in progress never drops a tab's versions", async () => {
    // atomicWriteFile renames the old file aside (.ges-bak) BEFORE it
    // renames the new one (.ges-tmp) into place. A sweep that reads in
    // between finds no `tab1.json` at all; without these the tab's
    // versions would be reaped.
    putJson("tab1.ges-bak.json", tab("a.md", [SHA_A]));
    putJson("tab1.ges-tmp.json", tab("a.md", [SHA_A, SHA_B]));
    expect(await read()).toEqual(new Set([SHA_A, SHA_B]));
  });

  it("a damaged json reads as empty — LOUDLY — and the other tabs still count", async () => {
    // History versions can always be downloaded again, so losing one
    // tab's cache costs requests, never data (plan, TODO 63).
    putJson("broken.json", '{"path":"a.md","versions":[{"commit":');
    putJson("tab2.json", tab("b.md", [SHA_B]));
    expect(await read()).toEqual(new Set([SHA_B]));
    expect(warnings.length).toBe(1);
  });

  it("a SHA that is not 40 hex characters is ignored", async () => {
    putJson("tab1.json", tab("a.md", ["not-a-sha", SHA_A.toUpperCase(), SHA_C]));
    expect(await read()).toEqual(new Set([SHA_C]));
  });

  // Owner's sizes (2026-11-14): normally 3-5 open History tabs with up to
  // ~100 versions each; 1000 tabs is the extreme. Measured at 1000 tabs ×
  // 100 versions (the extreme × the realistic depth) — one pass, linear.
  it("1000 tabs × 100 versions: every SHA collected", async () => {
    const hex = (n: number) => n.toString(16).padStart(40, "0");
    for (let t = 0; t < 1000; t++) {
      putJson(
        `tab${t}.json`,
        tab(`f${t}.md`, Array.from({ length: 100 }, (_, v) => hex(t * 100 + v))),
      );
    }
    const t0 = Date.now();
    const got = await read();
    expect(got.size).toBe(100_000);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
