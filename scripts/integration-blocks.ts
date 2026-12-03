// Runs the integration suite in blocks — one folder of tests/integration/ at
// a time — so the test account's hourly GitHub limit never runs out mid-run.
// Before each block it asks GitHub how many requests are left and, if the
// block may not fit, waits for the hour to end. Each block's real cost is
// remembered in tmp/integration-blocks/costs.json (per mode), so the next run
// plans with it. Blocks run one after another, never two at once: the suite's
// teardown sweeps the int-test repo's branches, and an overlapping run's
// teardown would sweep the other's live ones.
//
//   pnpm test:integration:blocks               Sync mode
//   pnpm test:integration:blocks:split         Commit, then a standalone drain
//   pnpm test:integration:blocks --list        print the blocks, touch nothing
//   pnpm test:integration:blocks --only gitkeep,conflicts
//                                              only these blocks (full block
//                                              name or its last folder name)
//
// A block that runs the limit dry has not shown a fault in the code: its
// failed and skipped files run again after the reset, one file at a time,
// each waiting for its own budget. A file that runs dry a second time does
// not fit one hour and is reported as failed. Any other failure is real: it
// is reported, never retried, and the exit code is 1.
//
// Logs, vitest's JSON reports and summary.txt land in
// tmp/integration-blocks/<mode>-<date>-<time>/ (tmp/ is gitignored).

import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import dotenv from "dotenv";
import {
  Block,
  budgetFor,
  FileStatus,
  fileStatuses,
  groupIntoBlocks,
  LimitSample,
  ranDry,
  ReportFile,
  spentBetween,
  splitOversized,
} from "./integration-blocks-plan";

const REPO = path.resolve(__dirname, "..");
const OUT = path.join(REPO, "tmp", "integration-blocks");
const COSTS = path.join(OUT, "costs.json");
const POLL_MS = 30_000;

type Mode = "sync" | "split";

interface BlockRun {
  statuses: Map<string, FileStatus>;
  samples: LimitSample[];
  exitCode: number;
  ms: number;
  logPath: string;
}

function two(n: number): string {
  return (n < 10 ? "0" : "") + n;
}

function clock(ms = Date.now()): string {
  return new Date(ms).toTimeString().slice(0, 8);
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h${two(m)}m` : `${m}m${two(s % 60)}s`;
}

function log(line: string): void {
  // eslint-disable-next-line no-console
  console.log(`[${clock()}] ${line}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Every `*.test.ts` under tests/integration/ — the integration config's
 *  `include`, repo-relative with "/". */
function listTestFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(abs);
      } else if (entry.name.endsWith(".test.ts")) {
        out.push(path.relative(REPO, abs).split(path.sep).join("/"));
      }
    }
  };
  walk(path.join(REPO, "tests", "integration"));
  return out.sort();
}

function loadCosts(): Record<Mode, Record<string, number>> {
  try {
    const raw = JSON.parse(fs.readFileSync(COSTS, "utf8"));
    return { sync: raw.sync ?? {}, split: raw.split ?? {} };
  } catch {
    return { sync: {}, split: {} };
  }
}

function saveCosts(costs: Record<Mode, Record<string, number>>): void {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(COSTS, JSON.stringify(costs, null, 2) + "\n");
}

/** GitHub's core request limit. `GET /rate_limit` itself costs nothing. */
async function readLimit(token: string, attempts: number): Promise<LimitSample> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch("https://api.github.com/rate_limit", {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "integration-blocks",
        },
      });
      if (!res.ok) throw new Error(`GET /rate_limit answered ${res.status}`);
      const core = (await res.json()).resources.core;
      return { remaining: core.remaining, reset: core.reset, limit: core.limit };
    } catch (err) {
      if (attempt >= attempts) throw err;
      log(`limit check failed (${String(err)}); trying again in 30 s`);
      await sleep(30_000);
    }
  }
}

/** Waits until at least `budget` requests are left. Sleeps in steps of at
 *  most five minutes and asks again, so a laptop that napped through the
 *  reset does not oversleep. */
async function waitForBudget(token: string, budget: number): Promise<LimitSample> {
  let announced = -1;
  for (;;) {
    const s = await readLimit(token, 10);
    if (s.remaining >= budget) return s;
    const wakeAt = s.reset * 1000 + 15_000;
    if (s.reset !== announced) {
      log(`  ${s.remaining} requests left, ${budget} needed — waiting for the limit to reset at ${clock(wakeAt)}`);
      announced = s.reset;
    }
    await sleep(Math.max(5_000, Math.min(wakeAt - Date.now(), 5 * 60_000)));
  }
}

function readReport(jsonPath: string): ReportFile[] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    return (raw.testResults as { name: string; status: string; assertionResults: { status: string }[] }[]).map(
      (r) => ({
        file: path.relative(REPO, r.name).split(path.sep).join("/"),
        status: r.status,
        tests: r.assertionResults.map((a) => a.status),
      }),
    );
  } catch {
    return null;
  }
}

async function runBlock(block: Block, runDir: string, token: string, start: LimitSample): Promise<BlockRun> {
  const slug = block.name.replace(/[^A-Za-z0-9._-]+/g, "_");
  const logPath = path.join(runDir, `${slug}.log`);
  const jsonPath = path.join(runDir, `${slug}.json`);
  const out = fs.openSync(logPath, "w");
  const samples: LimitSample[] = [start];
  const t0 = Date.now();
  const child = spawn(
    path.join(REPO, "node_modules", ".bin", "vitest"),
    [
      "run",
      "--config",
      "vitest.integration.config.ts",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${jsonPath}`,
      ...block.files,
    ],
    { cwd: REPO, env: process.env, stdio: ["ignore", out, out] },
  );
  const poll = setInterval(() => {
    readLimit(token, 1).then(
      (s) => samples.push(s),
      () => undefined,
    );
  }, POLL_MS);
  const exitCode = await new Promise<number>((resolve) => {
    child.on("error", () => resolve(1));
    child.on("close", (code: number | null) => resolve(code ?? 1));
  });
  clearInterval(poll);
  fs.closeSync(out);
  samples.push(await readLimit(token, 10));
  return {
    statuses: fileStatuses(block.files, readReport(jsonPath)),
    samples,
    exitCode,
    ms: Date.now() - t0,
    logPath,
  };
}

function count(statuses: Map<string, FileStatus>, which: FileStatus): number {
  let n = 0;
  statuses.forEach((s) => {
    if (s === which) n++;
  });
  return n;
}

function describeRun(r: BlockRun, cost: number | undefined): string {
  const parts = [`${count(r.statuses, "passed")} passed`];
  if (count(r.statuses, "skipped") > 0) parts.push(`${count(r.statuses, "skipped")} skipped`);
  if (count(r.statuses, "failed") > 0) parts.push(`${count(r.statuses, "failed")} FAILED`);
  return `${parts.join(", ")} — ${cost === undefined ? "cost unknown (the hour rolled over)" : `${cost} requests`}, ${duration(r.ms)}`;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const listOnly = args.includes("--list");
  const onlyIdx = args.indexOf("--only");
  const only = onlyIdx >= 0 ? (args[onlyIdx + 1] ?? "").split(",").filter((s) => s.length > 0) : [];
  const mode: Mode = process.env.INT_SYNC_MODE === "split" ? "split" : "sync";

  dotenv.config({ path: path.join(REPO, ".env.test"), quiet: true });
  const token = process.env.GITHUB_TOKEN ?? "";

  const allCosts = loadCosts();
  const costs = allCosts[mode];
  const limit = listOnly ? 5000 : (await readLimit(token, 10)).limit;
  let blocks = splitOversized(groupIntoBlocks(listTestFiles()), costs, limit);
  if (only.length > 0) {
    const unknown = only.filter((o) => !blocks.some((b) => b.name === o || b.name.endsWith(`/${o}`)));
    if (unknown.length > 0) {
      log(`no block named: ${unknown.join(", ")} (see --list)`);
      return 2;
    }
    blocks = blocks.filter((b) => only.some((o) => b.name === o || b.name.endsWith(`/${o}`)));
  }
  const fileCount = blocks.reduce((n, b) => n + b.files.length, 0);

  if (listOnly) {
    for (const b of blocks) {
      const c = costs[b.name];
      log(`${b.name} — ${b.files.length} files, ${c === undefined ? "not measured yet" : `last cost ${c}`}, needs ${budgetFor(b, c, limit)} left`);
    }
    log(`${blocks.length} blocks, ${fileCount} files (${mode} mode)`);
    return 0;
  }
  if (token === "") {
    log("GITHUB_TOKEN is not set (.env.test) — nothing to run");
    return 2;
  }

  const now = new Date();
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
  const runDir = path.join(OUT, `${mode}-${stamp}`);
  fs.mkdirSync(runDir, { recursive: true });
  const t0 = Date.now();
  log(`${blocks.length} blocks, ${fileCount} files, ${mode} mode; logs in ${path.relative(REPO, runDir)}/`);

  const final = new Map<string, FileStatus>();
  const notes: string[] = [];
  const rows: string[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const budget = budgetFor(block, costs[block.name], limit);
    const before = await waitForBudget(token, budget);
    log(`[${i + 1}/${blocks.length}] ${block.name} (${block.files.length} files) — ${before.remaining} left`);
    const r = await runBlock(block, runDir, token, before);
    const dry = ranDry(r.samples);
    const spent = spentBetween(r.samples[0], r.samples[r.samples.length - 1]);
    if (spent !== undefined) {
      // A block that ran dry spent all it had, not all it needs: keep the
      // larger of that and the last measurement.
      costs[block.name] = dry ? Math.max(costs[block.name] ?? 0, spent) : spent;
      saveCosts(allCosts);
    }
    r.statuses.forEach((s, f) => final.set(f, s));
    const line = `${block.name}: ${describeRun(r, spent)}${dry ? " — the limit ran dry" : ""}`;
    log(`  ${line}`);
    rows.push(line);
    if (r.exitCode !== 0 && count(r.statuses, "failed") === 0) {
      notes.push(`${block.name}: vitest exited with ${r.exitCode} although no file failed — see ${path.relative(REPO, r.logPath)}`);
    }

    if (!dry) continue;
    const again = block.files.filter((f) => r.statuses.get(f) !== "passed");
    for (const file of again) {
      const one: Block = { name: `${block.name}/${file.slice(file.lastIndexOf("/") + 1)}`, files: [file] };
      const b1 = await waitForBudget(token, budgetFor(one, undefined, limit));
      log(`  again after the limit ran dry: ${one.name} — ${b1.remaining} left`);
      const r1 = await runBlock(one, runDir, token, b1);
      const dry1 = ranDry(r1.samples);
      const status = r1.statuses.get(file) ?? "failed";
      final.set(file, status);
      const line1 = `${one.name} (again): ${describeRun(r1, spentBetween(r1.samples[0], r1.samples[r1.samples.length - 1]))}${dry1 ? " — the limit ran dry AGAIN" : ""}`;
      log(`    ${line1}`);
      rows.push(line1);
      if (status === "failed" && dry1) notes.push(`${file}: ran the limit dry twice — it does not fit one hour`);
      if (r1.exitCode !== 0 && status !== "failed") {
        notes.push(`${one.name}: vitest exited with ${r1.exitCode} although the file did not fail — see ${path.relative(REPO, r1.logPath)}`);
      }
    }
  }

  const failed = Array.from(final).filter(([, s]) => s === "failed").map(([f]) => f);
  const skipped = Array.from(final).filter(([, s]) => s === "skipped").map(([f]) => f);
  const summary = [
    `Integration in blocks — ${mode} mode — ${duration(Date.now() - t0)}, finished ${clock()}`,
    `Files: ${count(final, "passed")} passed, ${skipped.length} skipped, ${failed.length} failed (${final.size})`,
    ...(skipped.length > 0 ? ["Skipped:", ...skipped.map((f) => `  ${f}`)] : []),
    ...(failed.length > 0 ? ["FAILED:", ...failed.map((f) => `  ${f}`)] : []),
    ...(notes.length > 0 ? ["Notes:", ...notes.map((n) => `  ${n}`)] : []),
    "Blocks:",
    ...rows.map((r) => `  ${r}`),
    `Logs: ${path.relative(REPO, runDir)}/`,
  ].join("\n");
  fs.writeFileSync(path.join(runDir, "summary.txt"), summary + "\n");
  // eslint-disable-next-line no-console
  console.log("\n" + summary);
  return failed.length > 0 || notes.some((n) => n.includes("exited with")) ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  },
);
