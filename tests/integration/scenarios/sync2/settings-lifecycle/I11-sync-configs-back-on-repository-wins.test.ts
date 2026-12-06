import { describe, it, beforeAll, beforeEach, afterEach, expect, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import {
  createBranchFromHead,
  deleteBranchIfExists,
  ensureRepoNotBare,
  getBranchHead,
  getDefaultBranchHead,
  integrationEnabled,
  readRemoteFile,
  uniqueBranchName,
} from "../../../helpers";
import {
  conflictEntryCount,
  createSync2Client,
  Sync2TestClient,
  sync2AllAndAssertNoErrors,
} from "../helpers";

// I11 — Sync configs turned back on over a config file changed while it
// was off: the repository wins.
//
// How the file comes to be on both sides, different, with no record:
//   1. ON: this device sends `.obsidian/appearance.json`; the file now has
//      a record (the common version both sides agree on).
//   2. OFF (as the toggle does it: data.json forced off, the managed
//      .gitignore files rewritten), then a sync. Out of scope means no
//      record: that sync drops the file's record (change-detector Pass 2,
//      "seenIgnored"), and sends nothing.
//   3. The file is changed on this device while still OFF.
//   4. ON again, and a sync. Both sides have the file, they differ, and
//      there is no record to tell who moved. For the config folder the
//      REPOSITORY wins: the disk takes GitHub's copy, GitHub is untouched,
//      no conflict and no conflict copy — and the decision is logged once,
//      WARN "Conflict resolved automatically" {path, how:
//      "repository-without-base"}.
//
// Without the sync in step 2 the record survives, and step 4 is an
// ordinary local edit that is sent — the second case below pins that, so
// the rule's boundary is a tested fact: a sync while OFF is what makes
// the repository win.
//
// Every sync goes through sync2AllAndAssertNoErrors, so the scenario runs
// as [Sync] and as [Commit]-then-[Sync] (pnpm test:integration:split).

const AUTO = "Conflict resolved automatically";
const FILE = ".obsidian/appearance.json";
const REPO_TEXT = `{"theme":"obsidian"}\n`;
const DISK_TEXT = `{"theme":"moonstone"}\n`;

describe.skipIf(!integrationEnabled())(
  "sync2 I11 — Sync configs back on over a config file changed while off",
  () => {
    let client: Sync2TestClient | undefined;
    let branch: string;

    beforeAll(async () => {
      await ensureRepoNotBare();
    });

    beforeEach(async () => {
      branch = uniqueBranchName("sync2-i11-cfg-back-on");
      const head = await getDefaultBranchHead();
      if (!head) throw new Error("default branch missing");
      await createBranchFromHead(branch, head);
    });

    afterEach(async () => {
      client?.cleanup();
      await deleteBranchIfExists(branch);
    });

    it(
      "OFF → sync → config file changed on disk → ON → the repository's copy replaces it, logged once",
      async () => {
        const c = await createSync2Client({ branch, syncConfigDir: true });
        client = c;
        const abs = path.join(c.vaultPath, FILE);

        // 1. ON: the file travels and gets its record.
        await c.vault.adapter.write(FILE, REPO_TEXT);
        await sync2AllAndAssertNoErrors(c);
        expect(await readRemoteFile(branch, FILE)).toBe(REPO_TEXT);
        expect(await c.baselines.get(FILE), "step 1: the file has a record").toBeDefined();

        // 2. OFF, as the toggle does it, and a sync: the record goes.
        c.settings.syncConfigDir = false;
        c.settings.pushPluginsDataJson = false;
        await c.invariants.enforce();
        await sync2AllAndAssertNoErrors(c);
        expect(await c.baselines.get(FILE), "step 2: out of scope, no record").toBeUndefined();

        // 3. Changed on this device while OFF.
        await c.vault.adapter.write(FILE, DISK_TEXT);
        await sync2AllAndAssertNoErrors(c);
        expect(await readRemoteFile(branch, FILE), "step 3: OFF sends nothing").toBe(REPO_TEXT);

        // 4. ON again.
        c.settings.syncConfigDir = true;
        await c.invariants.enforce();
        const warn = vi.spyOn(c.logger, "warn");
        await sync2AllAndAssertNoErrors(c);

        expect(fs.readFileSync(abs, "utf8"), "the disk takes the repository's copy").toBe(REPO_TEXT);
        expect(await readRemoteFile(branch, FILE), "the repository is untouched").toBe(REPO_TEXT);
        const auto = warn.mock.calls
          .filter(([m]) => m === AUTO)
          .map(([, d]) => d as { path?: string; how?: string });
        expect(auto, "one WARN, for this file").toEqual([{ path: FILE, how: "repository-without-base" }]);
        expect(conflictEntryCount(c), "no conflict is registered").toBe(0);
        const copies = fs.readdirSync(path.dirname(abs)).filter((n) => n.includes(".conflict-from-"));
        expect(copies, "no conflict copy is written").toEqual([]);
        expect(await c.baselines.get(FILE), "the file has a record again").toBeDefined();

        // The next sync is quiet: nothing sent, nothing decided again.
        const head = await getBranchHead(branch);
        const mark = warn.mock.calls.length;
        await sync2AllAndAssertNoErrors(c);
        expect(await getBranchHead(branch), "the next sync sends nothing").toBe(head);
        expect(fs.readFileSync(abs, "utf8")).toBe(REPO_TEXT);
        expect(warn.mock.calls.slice(mark).filter(([m]) => m === AUTO), "and decides nothing again").toEqual([]);
      },
      300_000,
    );

    it(
      "OFF → config file changed on disk → ON with no sync in between → the record survived, the change is sent",
      async () => {
        const c = await createSync2Client({ branch, syncConfigDir: true });
        client = c;
        const abs = path.join(c.vaultPath, FILE);

        // 1. ON: the file travels and gets its record.
        await c.vault.adapter.write(FILE, REPO_TEXT);
        await sync2AllAndAssertNoErrors(c);
        expect(await readRemoteFile(branch, FILE)).toBe(REPO_TEXT);
        const record = await c.baselines.get(FILE);
        expect(record, "step 1: the file has a record").toBeDefined();

        // 2. OFF, as the toggle does it — and NO sync while OFF.
        c.settings.syncConfigDir = false;
        c.settings.pushPluginsDataJson = false;
        await c.invariants.enforce();

        // 3. Changed on this device while OFF.
        await c.vault.adapter.write(FILE, DISK_TEXT);

        // 4. ON again: the record is still the one from step 1.
        c.settings.syncConfigDir = true;
        await c.invariants.enforce();
        expect(await c.baselines.get(FILE), "the toggle alone keeps the record").toEqual(record);
        const warn = vi.spyOn(c.logger, "warn");
        await sync2AllAndAssertNoErrors(c);

        expect(await readRemoteFile(branch, FILE), "the change is sent").toBe(DISK_TEXT);
        expect(fs.readFileSync(abs, "utf8"), "the disk keeps it").toBe(DISK_TEXT);
        expect(warn.mock.calls.filter(([m]) => m === AUTO), "nothing to decide, nothing logged").toEqual([]);
        expect(conflictEntryCount(c), "no conflict is registered").toBe(0);
        const copies = fs.readdirSync(path.dirname(abs)).filter((n) => n.includes(".conflict-from-"));
        expect(copies, "no conflict copy is written").toEqual([]);
      },
      300_000,
    );
  },
);
