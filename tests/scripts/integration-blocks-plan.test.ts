import { describe, expect, it } from "vitest";
import {
  budgetFor,
  fileStatuses,
  groupIntoBlocks,
  MARGIN,
  ranDry,
  spentBetween,
  splitOversized,
  UNMEASURED_PER_FILE,
} from "../../scripts/integration-blocks-plan";

const T = "tests/integration/";

describe("groupIntoBlocks", () => {
  it("makes one block per folder, named relative to tests/integration", () => {
    const blocks = groupIntoBlocks([
      `${T}scenarios/sync2/gitkeep/a.test.ts`,
      `${T}scenarios/sync2/conflicts/b.test.ts`,
      `${T}scenarios/sync2/conflicts/a.test.ts`,
    ]);
    expect(blocks).toEqual([
      {
        name: "scenarios/sync2/conflicts",
        files: [`${T}scenarios/sync2/conflicts/a.test.ts`, `${T}scenarios/sync2/conflicts/b.test.ts`],
      },
      { name: "scenarios/sync2/gitkeep", files: [`${T}scenarios/sync2/gitkeep/a.test.ts`] },
    ]);
  });

  it("keeps a folder apart from a sibling whose name starts the same", () => {
    // vitest's own path filter is a substring match: `…/conflicts` would also
    // pick up `…/conflicts-misc`. Blocks hold explicit files, never a prefix.
    const blocks = groupIntoBlocks([
      `${T}scenarios/sync2/conflicts/a.test.ts`,
      `${T}scenarios/sync2/conflicts-misc/E3.test.ts`,
    ]);
    expect(blocks.map((b) => [b.name, b.files.length])).toEqual([
      ["scenarios/sync2/conflicts", 1],
      ["scenarios/sync2/conflicts-misc", 1],
    ]);
  });

  it("puts files lying directly in a folder into that folder's block, and the top level into '.'", () => {
    const blocks = groupIntoBlocks([
      `${T}history-list.test.ts`,
      `${T}scenarios/sync2/empty-progression.test.ts`,
      `${T}scenarios/sync2/edges/x.test.ts`,
    ]);
    expect(blocks.map((b) => b.name)).toEqual([".", "scenarios/sync2", "scenarios/sync2/edges"]);
  });

  it("covers every file exactly once", () => {
    const files = [
      `${T}a.test.ts`,
      `${T}x/b.test.ts`,
      `${T}x/y/c.test.ts`,
      `${T}x/y/d.test.ts`,
      `${T}x/b.test.ts`, // a duplicate in the input must not run twice
    ];
    const all = groupIntoBlocks(files).flatMap((b) => b.files);
    expect(all.slice().sort()).toEqual(Array.from(new Set(files)).sort());
  });
});

describe("budgetFor — how many requests must be left before a block may start", () => {
  const block = { name: "x", files: ["1", "2", "3", "4"] };

  it("guesses from the file count while the block has never been measured", () => {
    expect(budgetFor(block, undefined, 5000)).toBe(Math.ceil(4 * UNMEASURED_PER_FILE * 1.25) + MARGIN);
  });

  it("uses the measured cost with a quarter on top once there is one", () => {
    expect(budgetFor(block, 800, 5000)).toBe(1000 + MARGIN);
  });

  it("never asks for more than a fresh hour gives, so a heavy block still starts after a reset", () => {
    expect(budgetFor(block, 9000, 5000)).toBe(5000 - MARGIN);
  });
});

describe("spentBetween — the block's cost from the limit before and after", () => {
  it("is the drop in `remaining` when both readings are in the same hour", () => {
    expect(spentBetween({ remaining: 4800, reset: 100, limit: 5000 }, { remaining: 4100, reset: 100, limit: 5000 })).toBe(700);
  });

  it("is unknown when the hour rolled over in between — a too-small number would under-budget next time", () => {
    expect(spentBetween({ remaining: 900, reset: 100, limit: 5000 }, { remaining: 4600, reset: 3700, limit: 5000 })).toBeUndefined();
  });
});

describe("ranDry — did the limit run out while the block was running", () => {
  it("is true when any reading saw (almost) nothing left", () => {
    expect(ranDry([{ remaining: 3000, reset: 1, limit: 5000 }, { remaining: 0, reset: 1, limit: 5000 }, { remaining: 5000, reset: 2, limit: 5000 }])).toBe(true);
  });

  it("is false when every reading had requests left", () => {
    expect(ranDry([{ remaining: 3000, reset: 1, limit: 5000 }, { remaining: 900, reset: 1, limit: 5000 }])).toBe(false);
  });
});

describe("fileStatuses — what each file of a block did, from vitest's JSON report", () => {
  const files = ["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"];

  it("tells passed, skipped and failed apart, and counts a file missing from the report as failed", () => {
    const statuses = fileStatuses(files, [
      { file: "a.test.ts", status: "passed", tests: ["passed", "passed"] },
      // vitest marks a file whose tests were all skipped as "passed".
      { file: "b.test.ts", status: "passed", tests: ["skipped", "skipped"] },
      { file: "c.test.ts", status: "failed", tests: ["passed", "failed"] },
      // A file that died before any test ran (import error, beforeAll throw).
      { file: "d.test.ts", status: "failed", tests: [] },
    ]);
    expect(Array.from(statuses)).toEqual([
      ["a.test.ts", "passed"],
      ["b.test.ts", "skipped"],
      ["c.test.ts", "failed"],
      ["d.test.ts", "failed"],
      ["e.test.ts", "failed"],
    ]);
  });

  it("counts a passed file with some skipped tests as passed", () => {
    const statuses = fileStatuses(["a.test.ts"], [{ file: "a.test.ts", status: "passed", tests: ["passed", "skipped"] }]);
    expect(statuses.get("a.test.ts")).toBe("passed");
  });

  it("counts every file as failed when there is no report at all", () => {
    expect(Array.from(fileStatuses(["a.test.ts"], null).values())).toEqual(["failed"]);
  });
});

describe("splitOversized — a block that cannot fit one hour runs file by file", () => {
  it("replaces a block whose measured cost is over a fresh hour with one block per file", () => {
    const blocks = [
      { name: "heavy", files: [`${T}heavy/a.test.ts`, `${T}heavy/b.test.ts`] },
      { name: "light", files: [`${T}light/c.test.ts`] },
    ];
    const out = splitOversized(blocks, { heavy: 6000, light: 100 }, 5000);
    expect(out).toEqual([
      { name: "heavy/a.test.ts", files: [`${T}heavy/a.test.ts`] },
      { name: "heavy/b.test.ts", files: [`${T}heavy/b.test.ts`] },
      { name: "light", files: [`${T}light/c.test.ts`] },
    ]);
  });

  it("leaves unmeasured blocks whole", () => {
    const blocks = [{ name: "new", files: ["a", "b"] }];
    expect(splitOversized(blocks, {}, 5000)).toEqual(blocks);
  });
});
