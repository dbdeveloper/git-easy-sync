// The pure half of scripts/integration-blocks.ts: how the integration suite is
// cut into blocks, how many GitHub requests must be left before a block may
// start, and what a finished block did. Kept apart from the runner so the unit
// suite can import it without starting a run.

/** A set of test files that runs as one vitest invocation. */
export interface Block {
  /** The folder under tests/integration/ ("." for files lying directly in
   *  it), or `<folder>/<file>` for a one-file block cut from a heavy one. */
  name: string;
  /** Repo-relative paths with "/". Always explicit files: vitest's own path
   *  filter is a substring match, so `…/conflicts` would also run
   *  `…/conflicts-misc`. */
  files: string[];
}

/** One reading of GitHub's request limit (`GET /rate_limit`, core). */
export interface LimitSample {
  remaining: number;
  /** When the current hour's window ends, epoch seconds. Fixed for the whole
   *  window, so two readings with the same `reset` are in the same hour. */
  reset: number;
  limit: number;
}

/** What vitest's JSON report says about one file. */
export interface ReportFile {
  file: string;
  /** The file's status ("passed" / "failed"). */
  status: string;
  /** Each test's status ("passed", "failed", "skipped", "pending", "todo"). */
  tests: string[];
}

export type FileStatus = "passed" | "skipped" | "failed";

const ROOT = "tests/integration/";

/** Requests one test file is assumed to cost before its block has been
 *  measured. From the runs so far: 17 light files took ~1000 requests (~60
 *  each); the first 46 files of a full run took 5000 (~110 each). A guess that
 *  turns out low is caught: the block runs dry and its failed files run again,
 *  one by one, after the reset. */
export const UNMEASURED_PER_FILE = 150;

/** Left unspent on top of a block's expected cost: costs vary a little from
 *  run to run, and any other client of the same GitHub account draws from the
 *  same hourly pool. */
export const MARGIN = 200;

/** Below this many remaining requests the limit counts as used up. */
export const DRY = 50;

/** One block per folder; every file exactly once, sorted. */
export function groupIntoBlocks(files: readonly string[]): Block[] {
  const byName = new Map<string, string[]>();
  for (const file of files) {
    const rel = file.startsWith(ROOT) ? file.slice(ROOT.length) : file;
    const slash = rel.lastIndexOf("/");
    const name = slash < 0 ? "." : rel.slice(0, slash);
    const list = byName.get(name) ?? [];
    if (!list.includes(file)) list.push(file);
    byName.set(name, list);
  }
  return Array.from(byName.keys())
    .sort()
    .map((name) => ({ name, files: (byName.get(name) ?? []).slice().sort() }));
}

/** How many requests must be left before `block` may start: its measured
 *  cost (or a guess from its file count) with a quarter on top, plus MARGIN —
 *  but never more than a fresh hour gives, so a heavy block still starts
 *  right after a reset. */
export function budgetFor(block: Block, measured: number | undefined, limit: number): number {
  const expected = measured ?? block.files.length * UNMEASURED_PER_FILE;
  return Math.min(Math.ceil(expected * 1.25) + MARGIN, limit - MARGIN);
}

/** The requests spent between two readings, or undefined when the hour rolled
 *  over in between (the spend before the reset is then unknown, and a
 *  too-small number would under-budget the block next time). */
export function spentBetween(before: LimitSample, after: LimitSample): number | undefined {
  return before.reset === after.reset ? before.remaining - after.remaining : undefined;
}

/** Whether the limit ran out while a block was running. A used-up limit stays
 *  used up until the hour ends, so readings taken every half minute see it. */
export function ranDry(samples: readonly LimitSample[]): boolean {
  return samples.some((s) => s.remaining < DRY);
}

/** Each file's outcome. vitest marks a file whose tests were all skipped as
 *  "passed", so "skipped" means: not failed, and no test passed. A file
 *  missing from the report (or no report at all) counts as failed. */
export function fileStatuses(
  files: readonly string[],
  report: readonly ReportFile[] | null,
): Map<string, FileStatus> {
  const out = new Map<string, FileStatus>();
  for (const file of files) {
    const r = report?.find((x) => x.file === file);
    if (!r || r.status === "failed" || r.tests.includes("failed")) out.set(file, "failed");
    else if (!r.tests.includes("passed")) out.set(file, "skipped");
    else out.set(file, "passed");
  }
  return out;
}

/** A block whose measured cost is more than a fresh hour gives cannot pass
 *  in one go: run it file by file instead. Unmeasured blocks stay whole. */
export function splitOversized(
  blocks: readonly Block[],
  costs: Readonly<Record<string, number>>,
  limit: number,
): Block[] {
  const out: Block[] = [];
  for (const block of blocks) {
    const cost = costs[block.name];
    if (cost !== undefined && cost > limit - MARGIN && block.files.length > 1) {
      for (const file of block.files) {
        out.push({ name: `${block.name}/${file.slice(file.lastIndexOf("/") + 1)}`, files: [file] });
      }
    } else {
      out.push(block);
    }
  }
  return out;
}
