// Runs the live cold-start driver (tests/integration/live/live-cold-start.test.ts)
// end to end on a fresh copy of a real vault, against a scratch branch of the
// live test repo (OBSIDIAN_TEST_{TOKEN,OWNER,REPO} in .env.test):
//
//   pnpm test:live <vault>         the vault to copy (or LIVE_SOURCE_VAULT)
//   pnpm test:live:split <vault>   the same, every sync as [Commit] then [Sync]
//
// 1. One look at the hourly GitHub limit; below LIMIT_FLOOR the round does
//    not start.
// 2. The vault is copied into a new folder of the system's temp dir — the
//    driver is only ever aimed at that copy. Our plugin's folder keeps its
//    four synced files and a data.json holding only the two scope settings:
//    the device's settings carry its GitHub token, and a copy must not.
// 3. A branch live-<mode>-<date>-<time> is made off the repo's default branch.
// 4. adoption (with planted drift), gate, scope-ladder, one after another;
//    the first one that does not pass ends the round.
// 5. Always — after a failure or Ctrl-C too — the scratch branch and the
//    conflict branches made during the round are deleted, then the copy.
//
// Exit code 0 only when all three shapes passed and the clean-up finished.
// Logs, vitest's JSON reports and summary.txt land in
// tmp/live/<mode>-<date>-<time>/ (tmp/ is gitignored). One round at a time:
// a round deletes the conflict branches made while it ran, and it cannot
// tell another round's from its own.

import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import dotenv from "dotenv";
import { fileStatuses, FileStatus, ReportFile } from "./integration-blocks-plan";
import {
  branchesToDelete,
  driverEnv,
  expandHome,
  keepInCopy,
  LIMIT_FLOOR,
  LIVE_FILE,
  LiveMode,
  liveSyncMode,
  runStamp,
  scopeSettingsOnly,
  scratchBranchName,
  Shape,
  SHAPES,
} from "./live-test-plan";

const REPO = path.resolve(__dirname, "..");
const CONFIG_DIR = ".obsidian";
const SELF = "git-easy-sync";

dotenv.config({ path: path.join(REPO, ".env.test"), quiet: true });

function clock(): string {
  return new Date().toTimeString().slice(0, 8);
}

function log(line: string): void {
  // eslint-disable-next-line no-console
  console.log(`[${clock()}] ${line}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const MODE_TEXT: Record<LiveMode, string> = {
  sync: "sync — every sync is [Sync]",
  split: "split — every sync is [Commit], then [Sync]",
};

const TOKEN = process.env.OBSIDIAN_TEST_TOKEN ?? "";
const OWNER = process.env.OBSIDIAN_TEST_OWNER ?? "";
const REPO_NAME = process.env.OBSIDIAN_TEST_REPO ?? "";

async function gh(method: string, urlPath: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`https://api.github.com${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "live-test",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const repoPath = (): string => `/repos/${OWNER}/${REPO_NAME}`;

async function remaining(): Promise<{ remaining: number; reset: number }> {
  const r = await gh("GET", "/rate_limit");
  if (r.status !== 200) throw new Error(`GET /rate_limit answered ${r.status}`);
  const core = (r.json as { resources: { core: { remaining: number; reset: number } } }).resources.core;
  return { remaining: core.remaining, reset: core.reset };
}

/** Every branch of the repo, page by page. */
async function listBranches(): Promise<string[]> {
  const out: string[] = [];
  for (let page = 1; ; page++) {
    const r = await gh("GET", `${repoPath()}/branches?per_page=100&page=${page}`);
    if (r.status !== 200) throw new Error(`listing branches answered ${r.status}`);
    const names = (r.json as { name: string }[]).map((b) => b.name);
    out.push(...names);
    if (names.length < 100) return out;
  }
}

async function makeScratchBranch(name: string): Promise<void> {
  const repo = await gh("GET", repoPath());
  if (repo.status !== 200) throw new Error(`reading the repo answered ${repo.status}`);
  const base = (repo.json as { default_branch: string }).default_branch;
  const ref = await gh("GET", `${repoPath()}/git/ref/heads/${encodeURIComponent(base)}`);
  if (ref.status !== 200) throw new Error(`reading ${base} answered ${ref.status}`);
  const sha = (ref.json as { object: { sha: string } }).object.sha;
  const made = await gh("POST", `${repoPath()}/git/refs`, { ref: `refs/heads/${name}`, sha });
  if (made.status !== 201) throw new Error(`creating ${name} answered ${made.status}`);
  // GitHub reads are eventually consistent: wait until the branch reads back.
  for (let i = 0; ; i++) {
    const back = await gh("GET", `${repoPath()}/git/ref/heads/${encodeURIComponent(name)}`);
    if (back.status === 200 && (back.json as { object: { sha: string } }).object.sha === sha) break;
    if (i >= 20) throw new Error(`${name} never read back`);
    await sleep(1000);
  }
  log(`branch ${name} made off ${base} at ${sha.slice(0, 8)}`);
}

/** A copy of the vault with our plugin's folder cut down to what syncs, plus
 *  a data.json carrying only the two scope settings. */
function copyVault(source: string, dest: string): void {
  fs.cpSync(source, dest, {
    recursive: true,
    preserveTimestamps: true,
    filter: (src) => keepInCopy(path.relative(source, src).split(path.sep).join("/"), CONFIG_DIR, SELF),
  });
  const settingsPath = path.join(CONFIG_DIR, "plugins", SELF, "data.json");
  let raw: unknown = null;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(source, settingsPath), "utf8"));
  } catch {
    log("the vault has no readable settings of ours — the driver's defaults apply");
    return;
  }
  const scope = scopeSettingsOnly(raw);
  fs.writeFileSync(path.join(dest, settingsPath), JSON.stringify(scope, null, 2) + "\n");
  log(`scope settings copied: ${JSON.stringify(scope)}`);
}

let child: ChildProcess | null = null;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (!stopping) log(`${signal} — stopping after the current step, then cleaning up`);
    stopping = true;
    child?.kill(signal);
  });
}

interface ShapeRun {
  shape: Shape;
  status: FileStatus | "not run";
  seconds: number;
  teardownRan: boolean;
}

async function runShape(
  shape: Shape,
  mode: LiveMode,
  vault: string,
  branch: string,
  runDir: string,
): Promise<ShapeRun> {
  const logPath = path.join(runDir, `${shape}.log`);
  const jsonPath = path.join(runDir, `${shape}.json`);
  const out = fs.openSync(logPath, "w");
  const t0 = Date.now();
  log(`── ${shape}`);
  child = spawn(
    path.join(REPO, "node_modules", ".bin", "vitest"),
    [
      "run",
      "--config",
      "vitest.integration.config.ts",
      "--reporter=verbose",
      "--silent=false",
      "--reporter=json",
      `--outputFile.json=${jsonPath}`,
      LIVE_FILE,
    ],
    { cwd: REPO, env: driverEnv(process.env, { vault, branch, shape, mode }), stdio: ["ignore", out, out] },
  );
  const running = child;
  await new Promise<void>((resolve) => {
    running.on("error", () => resolve());
    running.on("close", () => resolve());
  });
  child = null;
  fs.closeSync(out);
  const seconds = Math.round((Date.now() - t0) / 1000);

  const text = fs.readFileSync(logPath, "utf8");
  for (const line of text.split("\n")) {
    if (line.startsWith("LIVE  ") || /AssertionError|^\s*[✓×] /.test(line)) {
      // eslint-disable-next-line no-console
      console.log(`    ${line.replace(/^LIVE {2}/, "")}`);
    }
  }
  // The suite's teardown must have found nothing to do (see SUITE_VARS).
  const teardownRan = text.includes("[integration teardown]");
  let report: ReportFile[] | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    report = (raw.testResults as { name: string; status: string; assertionResults: { status: string }[] }[]).map(
      (r) => ({
        file: path.relative(REPO, r.name).split(path.sep).join("/"),
        status: r.status,
        tests: r.assertionResults.map((a) => a.status),
      }),
    );
  } catch {
    report = null;
  }
  const status = fileStatuses([LIVE_FILE], report).get(LIVE_FILE) ?? "failed";
  log(`   ${shape}: ${status} in ${seconds} s — ${logPath}`);
  return { shape, status, seconds, teardownRan };
}

async function main(): Promise<number> {
  const arg = process.argv.slice(2).find((a) => !a.startsWith("-"));
  const source = path.resolve(expandHome(arg ?? process.env.LIVE_SOURCE_VAULT ?? "", os.homedir()));
  if (!arg && !process.env.LIVE_SOURCE_VAULT) {
    log("usage: pnpm test:live <vault>   (or LIVE_SOURCE_VAULT)");
    return 2;
  }
  if (!fs.existsSync(path.join(source, CONFIG_DIR))) {
    log(`${source} is not a vault (no ${CONFIG_DIR}/ in it)`);
    return 2;
  }
  if (!TOKEN || !OWNER || !REPO_NAME) {
    log("the live repo is not configured: OBSIDIAN_TEST_{TOKEN,OWNER,REPO} in .env.test");
    return 2;
  }

  const limit = await remaining();
  if (limit.remaining < LIMIT_FLOOR) {
    const at = new Date(limit.reset * 1000).toTimeString().slice(0, 5);
    log(`${limit.remaining} GitHub requests left this hour, ${LIMIT_FLOOR} needed — try again after ${at}`);
    return 1;
  }

  const mode = liveSyncMode(process.env);
  const stamp = runStamp(new Date());
  const runDir = path.join(REPO, "tmp", "live", `${mode}-${stamp}`);
  fs.mkdirSync(runDir, { recursive: true });
  const copyRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ges-live-${stamp}-`));
  const vault = path.join(copyRoot, path.basename(source));
  const branch = scratchBranchName(mode, stamp);
  // Said before anything is made, so a run killed hard can be cleaned by hand.
  log(`repo ${OWNER}/${REPO_NAME}, ${limit.remaining} requests left`);
  log(`mode:   ${MODE_TEXT[mode]}`);
  log(`copy:   ${vault}`);
  log(`branch: ${branch}`);
  log(`logs:   ${runDir}`);

  const runs: ShapeRun[] = [];
  const problems: string[] = [];
  let before: Set<string> | null = null;
  try {
    copyVault(source, vault);
    log("vault copied");
    before = new Set(await listBranches());
    await makeScratchBranch(branch);
    for (const shape of SHAPES) {
      if (stopping) break;
      const run = await runShape(shape, mode, vault, branch, runDir);
      runs.push(run);
      if (run.teardownRan) problems.push(`${shape}: the integration suite's teardown ran — it must not`);
      if (run.status !== "passed") break;
    }
  } catch (e) {
    problems.push(`round stopped: ${String(e)}`);
    log(`round stopped: ${String(e)}`);
  } finally {
    if (stopping) problems.push("interrupted — the last shape's result says where it stopped, not what it found");
    // ── Clean-up, on every path ───────────────────────────────────────
    const deleted: string[] = [];
    if (before !== null) {
      try {
        const doomed = branchesToDelete(before, await listBranches(), branch);
        for (const name of doomed) {
          const r = await gh("DELETE", `${repoPath()}/git/refs/heads/${encodeURIComponent(name)}`);
          if (r.status === 204 || r.status === 404 || r.status === 422) deleted.push(name);
          else problems.push(`deleting ${name} answered ${r.status}`);
        }
        const left = (await listBranches()).filter((b) => doomed.includes(b));
        if (left.length > 0) problems.push(`still on GitHub: ${left.join(", ")}`);
        log(`branches deleted: ${deleted.join(", ") || "—"}`);
      } catch (e) {
        problems.push(`branch clean-up failed: ${String(e)} — delete ${branch} and new conflict branches by hand`);
      }
    }
    try {
      fs.rmSync(copyRoot, { recursive: true, force: true });
      log("copy deleted");
    } catch (e) {
      problems.push(`deleting the copy failed: ${String(e)} — remove ${copyRoot} by hand`);
    }
    let spent = "?";
    try {
      const end = await remaining();
      if (end.reset === limit.reset) spent = String(limit.remaining - end.remaining);
    } catch {
      // the summary says "?" — nothing depends on it
    }
    const summary = [
      `live round ${stamp}`,
      `mode:   ${MODE_TEXT[mode]}`,
      `source: ${source}`,
      `repo:   ${OWNER}/${REPO_NAME}   branch: ${branch}`,
      ...SHAPES.map((s) => {
        const r = runs.find((x) => x.shape === s);
        return r ? `${s.padEnd(13)} ${r.status} (${r.seconds} s)` : `${s.padEnd(13)} not run`;
      }),
      `branches deleted: ${deleted.join(", ") || "—"}`,
      `requests spent: ${spent}`,
      ...problems.map((p) => `⚠️ ${p}`),
    ].join("\n");
    fs.writeFileSync(path.join(runDir, "summary.txt"), summary + "\n");
    // eslint-disable-next-line no-console
    console.log(`\n${summary}\n`);
  }
  const allPassed = runs.length === SHAPES.length && runs.every((r) => r.status === "passed");
  return allPassed && problems.length === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    log(`failed: ${String(e)}`);
    process.exit(1);
  },
);
