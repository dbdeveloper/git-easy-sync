// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// LIVE cold-start driver — MASTER-PLAN §5.5.0's last gate row:
// "живий гейт холодного старту: reset → syncAll на відповідному vault →
//  нуль конфліктів/пушів, метадані заповнені, findChanges порожній".
//
// Not part of any suite run: the whole file is skipped unless
// LIVE_VAULT_PATH is set, which never happens from .env.test. It points
// the real engine at a real vault and a real repo, one shape at a time,
// and it reports as well as asserts. `pnpm test:live <vault>`
// (scripts/live-test.ts) runs a whole round on a fresh copy and a
// scratch branch, and cleans up after it — use that, not a hand run.
//
// Three shapes, in order:
//   1. ADOPTION — a vault with drift (files only here, files only
//      there, one differing). This is the interesting one, and it is
//      NOT the gate: drift legitimately produces pushes, pulls and a
//      manual conflict (§6.4 decision A). A vault that already matches
//      its remote has no drift of its own; LIVE_DRIFT=1 plants some
//      first (see plantDrift) and checks what became of each file.
//   2. THE GATE — same vault after shape 1 converged it, with our
//      runtime state deleted (that IS "reset"). A cold start against a
//      corresponding remote must do NOTHING: no commit, no new conflict,
//      no WARN, nothing held — and every path either side holds is
//      accounted for: in the sync set, or kept out by the scope rules.
//
//   3. SCOPE-LADDER — the two scope toggles walked off/off → on/off →
//      on/on against the real vault, with planted files (two changed,
//      two new) so each rung has something to decide. Mirroring the
//      device's settings checks ONE state, while every interesting
//      failure lives in the TRANSITION. See the shape's own comment.
//
// Env: LIVE_VAULT_PATH, LIVE_BRANCH, OBSIDIAN_TEST_{TOKEN,OWNER,REPO}.
// LIVE_SHAPE=adoption|gate|scope-ladder picks the shape (default:
// adoption). LIVE_EXPECTED_CONFLICTS: conflicts the vault is known to
// carry (the gate allows these). LIVE_DRIFT=1: adoption plants drift —
// a commit on LIVE_BRANCH and files in the vault, so only on a copy and
// a scratch branch. ⚠️ EVERY shape starts by deleting `.runtime/`,
// before any network call — so a run that dies on a bad token still
// leaves the vault cold. Never aim this at a vault you are not willing
// to re-adopt.
//
// Every sync runs in the shape INT_SYNC_MODE picks, as in the integration
// suite: [Sync] with "Sync starts with commit" on (syncAll), or — with
// INT_SYNC_MODE=split, `pnpm test:live:split` — the [Commit] button and
// then [Sync] with that toggle off (commitOnly, then resumeQueue). Every
// shape must hold in both.

import { describe, it, expect, vi } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  createSync2Client,
  intSyncMode,
  Sync2TestClient,
  trackedSiblingPathsFor,
} from "../scenarios/sync2/helpers";
import { recordedNotices, clearRecordedNotices } from "../../../mock-obsidian";
import { decideHold } from "../../../src/sync2/held-plugins";
import type { RepoEnv } from "../helpers";

const LIVE_VAULT = process.env.LIVE_VAULT_PATH ?? "";
const LIVE_BRANCH = process.env.LIVE_BRANCH ?? "";
const SHAPE = process.env.LIVE_SHAPE ?? "adoption";
const PLANT_DRIFT = process.env.LIVE_DRIFT === "1";
const SELF = "git-easy-sync";
const CONFIG_DIR = ".obsidian";

// The drift adoption plants (LIVE_DRIFT=1). Fixed paths: the gate after
// it must know the one conflict it may find, and a vault or branch that
// already carries any of them refuses a second plant.
const DRIFT_DIR = "ges-live-drift";
const DRIFT = {
  localOnly: `${DRIFT_DIR}/local-only.md`,
  remoteOnly: `${DRIFT_DIR}/remote-only.md`,
  bothDiffer: `${DRIFT_DIR}/both-differ.md`,
  config: `${CONFIG_DIR}/ges-live-drift.json`,
} as const;
const DRIFT_TEXT = {
  localOnly: "Planted on the disk only.\n",
  remoteOnly: "Planted on GitHub only.\n",
  bothDifferLocal: "The disk's version.\n",
  bothDifferRemote: "GitHub's version.\n",
  configLocal: `{"side":"disk"}\n`,
  configRemote: `{"side":"github"}\n`,
} as const;

function liveEnv(): RepoEnv {
  const token = process.env.OBSIDIAN_TEST_TOKEN ?? "";
  const owner = process.env.OBSIDIAN_TEST_OWNER ?? "";
  const repo = process.env.OBSIDIAN_TEST_REPO ?? "";
  if (!token || !owner || !repo) {
    throw new Error("live run needs OBSIDIAN_TEST_{TOKEN,OWNER,REPO}");
  }
  return { token, owner, repo, branchPrefix: "live", isPublic: false };
}

const enabled = LIVE_VAULT !== "" && LIVE_BRANCH !== "";

// The scope-deciding settings, read from the vault the driver is aimed
// at. Only these two: they are what the engine branches on when it
// decides whether a path is IN the sync at all, and getting either one
// wrong changes what the gate measures (see the call site). Everything
// else the harness may default — it affects how work is done, not which
// files exist.
//
// Missing or unreadable data.json → return nothing and let
// createSync2Client's own defaults stand, loudly: a vault with no
// settings is a first-run vault, and inventing `true` there would be
// the same mistake in the other direction.
function deviceSettings(vaultPath: string): {
  syncConfigDir?: boolean;
  pushPluginsDataJson?: boolean;
} {
  const file = path.join(vaultPath, CONFIG_DIR, "plugins", SELF, "data.json");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    line("settings: no readable data.json — harness defaults apply");
    return {};
  }
  const out: { syncConfigDir?: boolean; pushPluginsDataJson?: boolean } = {};
  if (typeof raw.syncConfigDir === "boolean") {
    out.syncConfigDir = raw.syncConfigDir;
  }
  if (typeof raw.pushPluginsDataJson === "boolean") {
    out.pushPluginsDataJson = raw.pushPluginsDataJson;
  }
  // Printed, not just applied — the report has to say which scope the
  // numbers below belong to, or the next reader repeats this bug.
  line(
    `settings from vault: syncConfigDir=${out.syncConfigDir ?? "(default)"} ` +
      `pushPluginsDataJson=${out.pushPluginsDataJson ?? "(default)"}`,
  );
  return out;
}

// Talk to GitHub directly for the before/after picture — deliberately
// NOT through the engine, so the report is independent of it.
async function gh(
  env: RepoEnv,
  urlPath: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(`https://api.github.com${urlPath}`, {
    headers: {
      Authorization: `Bearer ${env.token}`,
      Accept: "application/vnd.github+json",
    },
  });
  if (!res.ok) throw new Error(`${urlPath} → ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

async function headOf(env: RepoEnv, branch: string): Promise<string> {
  const r = await gh(
    env,
    `/repos/${env.owner}/${env.repo}/git/ref/heads/${encodeURIComponent(branch)}`,
  );
  return (r.object as { sha: string }).sha;
}

async function treeOf(
  env: RepoEnv,
  sha: string,
): Promise<Map<string, string>> {
  const r = await gh(
    env,
    `/repos/${env.owner}/${env.repo}/git/trees/${sha}?recursive=1`,
  );
  if (r.truncated === true) throw new Error("tree truncated");
  const out = new Map<string, string>();
  for (const e of r.tree as { path: string; type: string; sha: string }[]) {
    if (e.type === "blob") out.set(e.path, e.sha);
  }
  return out;
}

function line(s: string): void {
  // eslint-disable-next-line no-console
  console.log(`LIVE  ${s}`);
}

const SYNC_MODE = intSyncMode();

/** One user sync, in the round's shape (see the header). */
async function syncOnce(c: Sync2TestClient): Promise<void> {
  if (SYNC_MODE === "split") {
    await c.manager.commitOnly();
    await c.manager.resumeQueue();
  } else {
    await c.manager.syncAll();
  }
}

async function report(
  c: Sync2TestClient,
  env: RepoEnv,
  branch: string,
  label: string,
): Promise<{ head: string; tree: Map<string, string> }> {
  const head = await headOf(env, branch);
  const tree = await treeOf(env, head);
  const changes = await c.detector.findChanges();
  const conflicts = c.conflictStore.getCachedState();
  const batches = await c.queue.list();
  line(
    `${label}: head=${head.slice(0, 8)} remoteBlobs=${tree.size} ` +
      `localChanges=${changes.length} conflictBases=${conflicts.entries.size} ` +
      `pendingBatches=${batches.length}`,
  );
  return { head, tree };
}

// The blob sha git gives these bytes — what the remote tree would list
// for this file if it held exactly what the disk holds.
function gitBlobSha(bytes: Buffer): string {
  return crypto
    .createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

function localSha(rel: string): string | null {
  const abs = path.join(LIVE_VAULT, rel);
  return fs.existsSync(abs) ? gitBlobSha(fs.readFileSync(abs)) : null;
}

interface TreeDiff {
  added: string[];
  changed: string[];
  removed: string[];
}

function treeDiff(from: Map<string, string>, to: Map<string, string>): TreeDiff {
  return {
    added: [...to.keys()].filter((p) => !from.has(p)).sort(),
    changed: [...to.entries()]
      .filter(([p, sha]) => from.has(p) && from.get(p) !== sha)
      .map(([p]) => p)
      .sort(),
    removed: [...from.keys()].filter((p) => !to.has(p)).sort(),
  };
}

const PLUGIN_DATA = new RegExp(`^${CONFIG_DIR.replace(".", "\\.")}/plugins/[^/]+/data\\.json$`);
const OWN_DIR = `${CONFIG_DIR}/plugins/${SELF}/`;
// What of our own folder may ever be in the repository: the plugin and
// the .gitignore describing it. Never data.json (the token), never
// .runtime/.
const OWN_ALLOWED = new Set(["main.js", "manifest.json", "styles.css", ".gitignore"]);

function ownFolderStrays(tree: Map<string, string>): string[] {
  return [...tree.keys()]
    .filter((p) => p.startsWith(OWN_DIR) && !OWN_ALLOWED.has(p.slice(OWN_DIR.length)))
    .sort();
}

async function ghSend(
  env: RepoEnv,
  method: string,
  urlPath: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const res = await fetch(`https://api.github.com${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${urlPath} → ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

async function branchNames(env: RepoEnv): Promise<Set<string>> {
  const refs = (await gh(
    env,
    `/repos/${env.owner}/${env.repo}/git/matching-refs/heads/`,
  )) as unknown as { ref: string }[];
  return new Set(refs.map((r) => r.ref.slice("refs/heads/".length)));
}

// Conflicts the vault is known to carry: the ones the human lists, plus
// the one adoption plants on purpose (LIVE_DRIFT=1).
function knownConflicts(): Set<string> {
  const known = new Set(
    (process.env.LIVE_EXPECTED_CONFLICTS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  known.add(DRIFT.bothDiffer);
  return known;
}

// Every conflict decision is logged. After a reset the ledger is gone, so
// a cold start finds a known conflict again and says so once — that line
// is expected; any other WARN is not.
const CONFLICT_COPY_WARN =
  "Conflict: the server's version is saved as a conflict copy next to the file";
function isKnownConflictNotice(message: string, data: unknown): boolean {
  const p = (data as Record<string, unknown> | undefined)?.path;
  return message === CONFLICT_COPY_WARN && typeof p === "string" && knownConflicts().has(p);
}

function readLocal(rel: string): string | null {
  const abs = path.join(LIVE_VAULT, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
}

// Every file of the vault, as vault-relative paths.
function walkLocal(): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile()) out.push(r);
    }
  };
  walk(LIVE_VAULT, "");
  return out;
}

// Conflict-copy files of `base` on disk, found by name rather than
// through the ledger — after a reset the ledger is gone, and the
// question is what the disk holds.
function copyFilesOf(base: string): string[] {
  const dir = path.dirname(base);
  const ext = path.extname(base);
  const prefix = `${path.basename(base, ext)}.conflict-from-`;
  const abs = path.join(LIVE_VAULT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs
    .readdirSync(abs)
    .filter((n) => n.startsWith(prefix))
    .map((n) => (dir === "." ? n : `${dir}/${n}`))
    .sort();
}

// Plant the drift adoption measures: one commit on the branch with the
// GitHub side, then the disk side. Four outcomes are then checked:
//   • a note only on the disk → reaches GitHub;
//   • a note only on GitHub → reaches the disk;
//   • a note on both, different, no common record → a manual conflict:
//     the disk keeps its version, GitHub keeps its own, one conflict copy
//     beside the note holds GitHub's;
//   • a config file on both, different, no common record → the
//     repository wins: the disk takes GitHub's, one WARN.
// The config item is planted only when the device syncs the config
// folder. The commit lands before the engine's first read and is waited
// for, so it is part of the starting state, not of what the run moved.
async function plantDrift(env: RepoEnv, withConfig: boolean): Promise<void> {
  const head = await headOf(env, LIVE_BRANCH);
  const tree = await treeOf(env, head);
  const paths = [
    DRIFT.localOnly,
    DRIFT.remoteOnly,
    DRIFT.bothDiffer,
    ...(withConfig ? [DRIFT.config] : []),
  ];
  const taken = paths.filter((p) => tree.has(p) || fs.existsSync(path.join(LIVE_VAULT, p)));
  if (taken.length > 0) {
    throw new Error(
      `drift is already planted here (${taken.join(", ")}) — use a fresh vault copy and a new branch`,
    );
  }
  const repoPath = `/repos/${env.owner}/${env.repo}`;
  const commit = await gh(env, `${repoPath}/git/commits/${head}`);
  const remoteSide = [
    { path: DRIFT.remoteOnly, content: DRIFT_TEXT.remoteOnly },
    { path: DRIFT.bothDiffer, content: DRIFT_TEXT.bothDifferRemote },
    ...(withConfig ? [{ path: DRIFT.config, content: DRIFT_TEXT.configRemote }] : []),
  ];
  const newTree = await ghSend(env, "POST", `${repoPath}/git/trees`, {
    base_tree: (commit.tree as { sha: string }).sha,
    tree: remoteSide.map((e) => ({ path: e.path, mode: "100644", type: "blob", content: e.content })),
  });
  const newCommit = await ghSend(env, "POST", `${repoPath}/git/commits`, {
    // The trailing "(label)" is what names the device in a conflict
    // copy's file name.
    message: "Plant drift for the live adoption run (live-plant)",
    tree: newTree.sha,
    parents: [head],
  });
  const sha = newCommit.sha as string;
  await ghSend(env, "PATCH", `${repoPath}/git/refs/heads/${encodeURIComponent(LIVE_BRANCH)}`, { sha });
  for (let i = 0; (await headOf(env, LIVE_BRANCH)) !== sha; i++) {
    if (i >= 20) throw new Error("the planted commit never showed as the branch head");
    await new Promise((r) => setTimeout(r, 1000));
  }
  fs.mkdirSync(path.join(LIVE_VAULT, DRIFT_DIR), { recursive: true });
  fs.writeFileSync(path.join(LIVE_VAULT, DRIFT.localOnly), DRIFT_TEXT.localOnly);
  fs.writeFileSync(path.join(LIVE_VAULT, DRIFT.bothDiffer), DRIFT_TEXT.bothDifferLocal);
  if (withConfig) fs.writeFileSync(path.join(LIVE_VAULT, DRIFT.config), DRIFT_TEXT.configLocal);
  line(`drift planted: commit ${sha.slice(0, 8)} on GitHub, ${withConfig ? 3 : 2} files on disk`);
}

describe.skipIf(!enabled)(`live cold-start [${SHAPE}]`, () => {
  it.skipIf(SHAPE === "scope-ladder")(
    "runs the real engine against the real vault and reports what moved",
    { retry: 0, timeout: 1_800_000 },
    async () => {
      const env = liveEnv();
      line(`vault=${LIVE_VAULT}`);
      line(`sync mode=${SYNC_MODE}`);
      line(`repo=${env.owner}/${env.repo} branch=${LIVE_BRANCH}`);

      // "reset": our runtime state is what makes a start cold. Deleting
      // it is exactly what the Reset command does.
      const runtime = path.join(
        LIVE_VAULT,
        CONFIG_DIR,
        "plugins",
        SELF,
        ".runtime",
      );
      if (fs.existsSync(runtime)) {
        fs.rmSync(runtime, { recursive: true, force: true });
        line("reset: removed existing .runtime/");
      } else {
        line("reset: no .runtime/ present (genuinely first run)");
      }

      const device = deviceSettings(LIVE_VAULT);
      // Branches that exist now — a manual conflict makes one more on
      // GitHub, and whoever cleans up needs its name.
      const branchesBefore = await branchNames(env);
      const planted = PLANT_DRIFT && SHAPE === "adoption";
      const plantedConfig = planted && device.syncConfigDir !== false;
      if (planted) await plantDrift(env, plantedConfig);

      const client = await createSync2Client({
        branch: LIVE_BRANCH,
        env,
        vaultPath: LIVE_VAULT,
        ownsVaultPath: false, // never rm -rf a real vault
        // ⚠️ READ THE DEVICE'S OWN SETTINGS — do not assume them.
        //
        // This line used to say "Mirror the device's actual data.json
        // settings" and then hardcode ONE of them, leaving
        // `pushPluginsDataJson` to default to FALSE. Caught in the
        // field 2026-10-03 by the owner: a run against a vault whose
        // setting was TRUE silently took every plugin `data.json` out
        // of scope, so the gate measured the vault MINUS those files,
        // and the change detector's two-way mute dropped their
        // baselines as "newly ignored". Nothing was lost — the files
        // already matched the remote, so the next real sync
        // short-circuited them — but the gate's number was about a
        // different vault than the one on disk.
        //
        // A driver aimed at a REAL vault has no business inventing its
        // configuration. Anything the engine branches on comes from
        // the vault's data.json; only what is missing falls back.
        ...device,
        autoCanonicalize: true,
        enableLogging: true,
      });
      client.settings.deviceLabel = "Macbook";
      await client.logger.setDeviceLabel("Macbook");
      // The same Logger the drain writes to — every WARN of the run.
      const warnSpy = vi.spyOn(client.logger, "warn");
      const AUTO = "Conflict resolved automatically";

      // Orphan sibling files already on disk, reported with their age
      // so a human can see WHO made them.
      //
      // ⚠️ Do not turn this snapshot into the gate's pass condition. A
      // sibling "already on disk" at the start of run N may simply be
      // one that run N-1 created, and then the gate passes by tautology
      // — which is exactly the mistake this comment replaces (I read a
      // sibling named `...conflict-from-Macbook-2026-08-18T18-09-17Z`
      // as an old artefact, when the date in a sibling FILENAME is the
      // base file's mtime, not the moment the sibling was written; that
      // one was minutes old and mine). The gate condition is the
      // explicit allow-list below instead: the human states which
      // conflicts this vault is already known to carry, and anything
      // else is a conflict the sync manufactured.
      {
        const walk = (dir: string, rel = ""): void => {
          for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) {
              walk(path.join(dir, e.name), r);
            } else if (r.includes(".conflict-from-")) {
              const ageMin = (
                (Date.now() - fs.statSync(path.join(dir, e.name)).mtimeMs) /
                60_000
              ).toFixed(0);
              line(`sibling on disk (${ageMin} min old): ${r}`);
            }
          }
        };
        walk(LIVE_VAULT);
      }

      try {
        const localFiles = (await client.vault.adapter.list("")).files.length;
        line(`local root entries=${localFiles}`);
        const before = await report(client, env, LIVE_BRANCH, "BEFORE");
        const driftCopiesBefore = copyFilesOf(DRIFT.bothDiffer);

        clearRecordedNotices();
        const t0 = Date.now();
        await syncOnce(client);
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        line(`sync finished in ${secs}s`);
        for (const n of recordedNotices) line(`notice: ${n.message}`);

        const after = await report(client, env, LIVE_BRANCH, "AFTER-1");

        // What the sync actually did to the remote, path by path.
        const added = [...after.tree.keys()].filter((p) => !before.tree.has(p));
        const changed = [...after.tree.entries()]
          .filter(([p, sha]) => before.tree.has(p) && before.tree.get(p) !== sha)
          .map(([p]) => p);
        const removed = [...before.tree.keys()].filter(
          (p) => !after.tree.has(p),
        );
        line(`remote added(${added.length}): ${added.join(", ") || "—"}`);
        line(`remote changed(${changed.length}): ${changed.join(", ") || "—"}`);
        line(`remote removed(${removed.length}): ${removed.join(", ") || "—"}`);

        // Convergence, not "one pass and done". A first-ever adoption
        // legitimately needs more than one commit: enforce() rewrites
        // the two managed .gitignore files at the START of a sync, so
        // those writes are only DISCOVERED by the following scan. On a
        // vault carrying pre-rename gitignores that is a real, one-time
        // second commit. What must be true is that the sequence STOPS.
        let head = after.head;
        let passes = 1;
        for (let i = 0; i < 3; i++) {
          clearRecordedNotices();
          await syncOnce(client);
          passes += 1;
          const st = await report(client, env, LIVE_BRANCH, `AFTER-${passes}`);
          for (const n of recordedNotices) line(`notice(${passes}): ${n.message}`);
          const errs = recordedNotices
            .map((n) => n.message)
            .filter((m) => m.toLowerCase().includes("error"));
          expect(errs, `pass ${passes} must be error-free`).toEqual([]);
          if (st.head === head) {
            line(`converged after ${passes - 1} commit-producing pass(es)`);
            break;
          }
          head = st.head;
        }
        const settled = await headOf(env, LIVE_BRANCH);
        expect(settled, "engine must stop committing").toBe(head);

        const residual = await client.detector.findChanges();
        line(
          `residual local changes: ${residual.map((c2) => c2.path).join(", ") || "—"}`,
        );
        // A path held in an unresolved conflict legitimately keeps
        // reporting as changed (§26) — so residuals are reported, and
        // only the gate shape demands zero.
        const conflicted = new Set(
          client.conflictStore.getCachedState().entries.keys(),
        );
        const unexplained = residual.filter((c2) => !conflicted.has(c2.path));
        line(
          `residual NOT explained by an open conflict: ${
            unexplained.map((c2) => c2.path).join(", ") || "—"
          }`,
        );
        expect(unexplained, "every residual must be a conflict base").toEqual(
          [],
        );

        const ws = warnSpy.mock.calls;
        line(`WARN(${ws.length})`);
        for (const [m, d] of ws) line(`  WARN ${m} ${JSON.stringify(d ?? {})}`);

        // What became of each planted file, after convergence. Only these
        // four are pinned: a vault with drift of its own legitimately
        // moves more, and that is reported above, not asserted.
        if (planted) {
          const final = await treeOf(env, settled);
          expect.soft(final.has(DRIFT.localOnly), "drift: the disk-only note reached GitHub").toBe(true);
          expect.soft(readLocal(DRIFT.localOnly), "drift: the disk-only note is unchanged").toBe(
            DRIFT_TEXT.localOnly,
          );
          expect.soft(readLocal(DRIFT.remoteOnly), "drift: the GitHub-only note reached the disk").toBe(
            DRIFT_TEXT.remoteOnly,
          );
          expect.soft(
            readLocal(DRIFT.bothDiffer),
            "drift: the differing note keeps the disk's version on disk",
          ).toBe(DRIFT_TEXT.bothDifferLocal);
          expect.soft(
            final.get(DRIFT.bothDiffer),
            "drift: the differing note keeps GitHub's version on GitHub",
          ).toBe(before.tree.get(DRIFT.bothDiffer));
          expect.soft(conflicted.has(DRIFT.bothDiffer), "drift: the differing note is a registered conflict").toBe(
            true,
          );
          const copies = trackedSiblingPathsFor(client, DRIFT.bothDiffer);
          line(`drift conflict copies: ledger=${copies.join(", ") || "—"} disk=${copyFilesOf(DRIFT.bothDiffer).join(", ") || "—"}`);
          expect.soft(copies.length, "drift: one conflict copy in the ledger").toBe(1);
          expect.soft(copyFilesOf(DRIFT.bothDiffer), "drift: that one copy, and no other, on disk").toEqual(copies);
          if (copies.length === 1) {
            expect.soft(readLocal(copies[0]), "drift: the copy holds GitHub's version").toBe(
              DRIFT_TEXT.bothDifferRemote,
            );
          }
          if (plantedConfig) {
            expect.soft(readLocal(DRIFT.config), "drift: the repository's config file replaced the disk's").toBe(
              DRIFT_TEXT.configRemote,
            );
            expect.soft(final.get(DRIFT.config), "drift: GitHub's config file is unchanged").toBe(
              before.tree.get(DRIFT.config),
            );
            const configWarns = ws
              .filter(([, d]) => (d as Record<string, unknown> | undefined)?.path === DRIFT.config)
              .map(([m, d]) => ({ m, how: (d as Record<string, unknown>).how }));
            expect.soft(configWarns, "drift: one WARN for the config file").toEqual([
              { m: AUTO, how: "repository-without-base" },
            ]);
          }
        }

        if (SHAPE === "gate") {
          // THE GATE: a cold start against a corresponding remote does
          // nothing at all.
          expect(added, "gate: no remote additions").toEqual([]);
          expect(changed, "gate: no remote changes").toEqual([]);
          expect(removed, "gate: no remote removals").toEqual([]);
          expect(after.head, "gate: no commit").toBe(before.head);
          // "Zero conflicts" in the gate means zero conflicts the sync
          // manufactured. A vault may legitimately arrive carrying an
          // orphan sibling from an earlier tool (~/Obsidian-test has one
          // in `.test/`, from a phone, dated June — and `.test/` being a
          // dot-directory is why nobody sees it in Obsidian), and
          // adopting that as a synthetic conflict is documented
          // behaviour. Those go in LIVE_EXPECTED_CONFLICTS, stated by
          // the human up front. Everything else is a defect — except the
          // one conflict adoption plants on purpose (LIVE_DRIFT=1).
          const expected = knownConflicts();
          const conflicts = [
            ...client.conflictStore.getCachedState().entries.keys(),
          ];
          const unexplainedConflicts = conflicts.filter(
            (p) => !expected.has(p),
          );
          line(
            `conflicts(${conflicts.length}): ${conflicts.join(", ") || "—"}`,
          );
          line(
            `NOT in LIVE_EXPECTED_CONFLICTS: ${
              unexplainedConflicts.join(", ") || "—"
            }`,
          );
          expect(
            unexplainedConflicts,
            "gate: no conflict may be created by the sync itself",
          ).toEqual([]);
          // The reset took the ledger; the copy file stayed on disk. The
          // cold start must take that copy back, not make a second one.
          expect(
            copyFilesOf(DRIFT.bothDiffer),
            "gate: the cold start reuses the conflict copy on disk",
          ).toEqual(driftCopiesBefore);
          expect(
            warnSpy.mock.calls.filter(([m, d]) => !isKnownConflictNotice(m, d)),
            "gate: no WARN but the notice of a known conflict",
          ).toEqual([]);
          // A held plugin answers "out of scope" below and has no
          // baseline — the accounting alone would call that tidy.
          expect(client.hotMeta.getHeldPluginUpdates(), "gate: no plugin held").toEqual({});

          // Metadata must be populated, not empty.
          const baselinePaths = await client.baselines.allPaths();
          line(`baseline rows=${baselinePaths.length}`);
          expect(baselinePaths.length).toBeGreaterThan(100);

          // THE ACCOUNTING: every path either side holds is in the sync
          // set (it has a baseline) or kept out by the scope rules — and
          // nothing else. Open conflicts are listed apart.
          const baselined = new Set(baselinePaths);
          const remote = await treeOf(env, settled);
          const local = walkLocal();
          const together = new Set([...remote.keys(), ...local]);
          const inScopeUntracked: string[] = [];
          const outOfScopeTracked: string[] = [];
          const outOfScopeSame: string[] = [];
          let inScopeCount = 0;
          const scope = await client.detector.beginScan();
          try {
            for (const p of [...together].sort()) {
              if (await client.detector.checkSyncable(p, scope)) {
                inScopeCount += 1;
                if (!baselined.has(p) && !conflicted.has(p)) inScopeUntracked.push(p);
              } else {
                if (baselined.has(p)) outOfScopeTracked.push(p);
                if (remote.has(p) && localSha(p) === remote.get(p)) outOfScopeSame.push(p);
              }
            }
          } finally {
            client.detector.endScan(scope);
          }
          const baselineOfNothing = [...baselined].filter((p) => !together.has(p)).sort();
          line(
            `accounting: remote=${remote.size} local=${local.length} together=${together.size} ` +
              `inScope=${inScopeCount} baselines=${baselined.size} openConflicts=${conflicted.size} ` +
              `outOfScope=${together.size - inScopeCount}`,
          );
          line(
            `out of scope yet the same on both sides (${outOfScopeSame.length}): ${
              outOfScopeSame.join(", ") || "—"
            }`,
          );
          expect(inScopeUntracked, "accounting: every path in scope has a baseline").toEqual([]);
          expect(outOfScopeTracked, "accounting: no path out of scope keeps a baseline").toEqual([]);
          expect(baselineOfNothing, "accounting: no baseline for a path neither side has").toEqual([]);
        }
      } finally {
        try {
          const made = [...(await branchNames(env))].filter((b) => !branchesBefore.has(b));
          line(`branches made on GitHub during the run: ${made.join(", ") || "—"}`);
        } catch (e) {
          line(`could not list branches: ${String(e)}`);
        }
        client.cleanup();
      }
    },
  );

  // ── SHAPE: scope-ladder ─────────────────────────────────────────────
  //
  // The two scope toggles walked off/off → on/off → on/on against the
  // real vault. Mirroring the device's settings checks ONE state; the
  // value is in the TRANSITIONS, because that is where the change
  // detector's two-way mute drops baselines and where a widening scope
  // could drag secrets along with it.
  //
  // ⚠️ THE STATE SPACE IS THREE, NOT FOUR. `pluginsDataJsonToggleState`
  // subordinates the child to the parent: with `syncConfigDir` off,
  // `pushPluginsDataJson` is forced false and greyed. So the only legal
  // ladder is off/off → on/off → on/on.
  //
  // Four files are planted before rung 1, each picked by a rule from what
  // is actually there (never a hard-coded name):
  //   • cfgVictim  — a .json directly in the config folder, the same on
  //     both sides, nudged by one appended newline;
  //   • dataVictim — a plugin's data.json, the same on both sides, nudged
  //     the same way;
  //   • cfgProbe   — a NEW .json in the config folder, on neither side;
  //   • dataProbe  — a NEW data.json in a plugin folder that has none on
  //     either side.
  //
  // What each rung must show:
  //   rung 1 (off/off): nothing moves at all. A mute is not a delete —
  //     the remote keeps every config blob it had, and the nudged files
  //     stay home.
  //   rung 2 (on/off): the config folder comes into scope. The new probe
  //     travels; the nudged config file has no common record with the
  //     repository, so the REPOSITORY WINS — the local copy is replaced,
  //     the remote is untouched, one WARN "Conflict resolved
  //     automatically … repository-without-base". 🔑 And the SECRET
  //     BOUNDARY: no plugin data.json moves — not the nudged one, not
  //     the new one one folder away.
  //   rung 3 (on/on): data.json comes into scope, and the same two
  //     outcomes repeat for it: the new one travels, the nudged one is
  //     replaced by the repository's.
  //
  // Each rung states its remote change as an EXACT whole-tree diff
  // against the previous rung, so "only this moved" is a claim about the
  // entire repository, not about the files the test happens to watch.
  // The secret checks come first and stop the test; the rest are soft,
  // so one run reports every rung.
  //
  // A plugin the hold could freeze (its manifest needs a newer Obsidian
  // than the harness reports) is never picked: a held folder is silent
  // both ways, and the rung would measure the hold instead of the scope.
  //
  // ⚠️ This leaves two commits in the repo (the probes arrive at rungs 2
  // and 3, and leave at the restore). The restore puts the vault and the
  // remote tree back exactly as they were, and checks it.
  it.skipIf(SHAPE !== "scope-ladder")(
    "scope ladder: off/off → on/off → on/on — new files move, the repository wins for changed ones, secrets stay home",
    { retry: 0, timeout: 1_800_000 },
    async () => {
      const env = liveEnv();
      line(`vault=${LIVE_VAULT}`);
      line(`sync mode=${SYNC_MODE}`);
      line(`repo=${env.owner}/${env.repo} branch=${LIVE_BRANCH}`);
      const real = deviceSettings(LIVE_VAULT);

      const runtime = path.join(LIVE_VAULT, CONFIG_DIR, "plugins", SELF, ".runtime");
      if (fs.existsSync(runtime)) {
        fs.rmSync(runtime, { recursive: true, force: true });
        line("reset: removed existing .runtime/");
      }

      const head0 = await headOf(env, LIVE_BRANCH);
      const tree0 = await treeOf(env, head0);
      // A secret already in the repository is not a rung's fault — say
      // so before any rung can be blamed for it.
      expect(ownFolderStrays(tree0), "before the ladder: our folder holds only the plugin").toEqual([]);

      // Created at full scope (on/on) so the engine's own scope rule can
      // vet the picks below; rung 1 narrows it before the first sync.
      const client = await createSync2Client({
        branch: LIVE_BRANCH,
        env,
        vaultPath: LIVE_VAULT,
        ownsVaultPath: false,
        syncConfigDir: true,
        pushPluginsDataJson: true,
        autoCanonicalize: true,
        enableLogging: true,
      });
      client.settings.deviceLabel = "Macbook";
      await client.logger.setDeviceLabel("Macbook");
      // The same Logger the drain writes to — every WARN of the run.
      const warnSpy = vi.spyOn(client.logger, "warn");
      // `coldStart`: the first sync after the reset may also announce a
      // known conflict once (the ledger went with the reset).
      const warnsSince = (
        mark: number,
        coldStart = false,
      ): { m: string; path?: unknown; how?: unknown }[] =>
        warnSpy.mock.calls
          .slice(mark)
          .filter(([m, d]) => !(coldStart && isKnownConflictNotice(m, d)))
          .map(([m, d]) => {
            const data = (d ?? {}) as Record<string, unknown>;
            return { m, path: data.path, how: data.how };
          });
      const printWarns = (label: string, mark: number): void => {
        const ws = warnSpy.mock.calls.slice(mark);
        line(`${label}: WARN(${ws.length})`);
        for (const [m, d] of ws) line(`  WARN ${m} ${JSON.stringify(d ?? {})}`);
      };
      const AUTO = "Conflict resolved automatically";

      // ── The picks ────────────────────────────────────────────────────
      const scope = await client.detector.beginScan();
      const inScopeAtFull = (p: string): Promise<boolean> =>
        client.detector.checkSyncable(p, scope);
      const pluginsDir = `${CONFIG_DIR}/plugins`;
      // A plugin folder the ladder may touch: not ours, its manifest the
      // same on both sides, and nothing the hold would freeze.
      const usablePlugin = (id: string): boolean => {
        if (id === SELF) return false;
        const manifest = `${pluginsDir}/${id}/manifest.json`;
        const sha = localSha(manifest);
        if (sha === null || tree0.get(manifest) !== sha) return false;
        const text = fs.readFileSync(path.join(LIVE_VAULT, manifest), "utf8");
        return !decideHold(text).hold;
      };
      const pluginIds = fs
        .readdirSync(path.join(LIVE_VAULT, pluginsDir), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
        .filter(usablePlugin);

      let cfgVictim: string | null = null;
      for (const p of [...tree0.keys()].sort()) {
        if (!new RegExp(`^${CONFIG_DIR.replace(".", "\\.")}/[^/]+\\.json$`).test(p)) continue;
        if (localSha(p) !== tree0.get(p)) continue;
        if (await inScopeAtFull(p)) {
          cfgVictim = p;
          break;
        }
      }
      let dataVictim: string | null = null;
      let dataProbe: string | null = null;
      for (const id of pluginIds) {
        const data = `${pluginsDir}/${id}/data.json`;
        if (dataVictim === null && tree0.has(data) && localSha(data) === tree0.get(data)) {
          if (await inScopeAtFull(data)) dataVictim = data;
        }
        const ownIgnore = `${pluginsDir}/${id}/.gitignore`;
        if (
          dataProbe === null &&
          !tree0.has(data) &&
          localSha(data) === null &&
          !tree0.has(ownIgnore) &&
          localSha(ownIgnore) === null &&
          (await inScopeAtFull(data))
        ) {
          dataProbe = data;
        }
      }
      const cfgProbe = `${CONFIG_DIR}/ges-live-ladder-probe.json`;
      const cfgProbeFree =
        !tree0.has(cfgProbe) && localSha(cfgProbe) === null && (await inScopeAtFull(cfgProbe));
      client.detector.endScan(scope);
      if (!cfgVictim || !dataVictim || !dataProbe || !cfgProbeFree) {
        throw new Error(
          `the vault does not offer what the ladder needs: cfgVictim=${cfgVictim} ` +
            `dataVictim=${dataVictim} dataProbe=${dataProbe} cfgProbe free=${cfgProbeFree}`,
        );
      }
      line(`victims (changed): ${cfgVictim}  ${dataVictim}`);
      line(`probes (new):      ${cfgProbe}  ${dataProbe}`);

      // ── The plant ────────────────────────────────────────────────────
      const originals = new Map<string, Buffer>();
      for (const v of [cfgVictim, dataVictim]) {
        const abs = path.join(LIVE_VAULT, v);
        originals.set(v, fs.readFileSync(abs));
        fs.appendFileSync(abs, "\n"); // one byte, still valid JSON
      }
      const nudged = new Map([cfgVictim, dataVictim].map((v) => [v, localSha(v)]));
      const probes = [cfgProbe, dataProbe];
      for (const p of probes) {
        fs.writeFileSync(path.join(LIVE_VAULT, p), `{"gesLiveLadderProbe":true}\n`);
      }
      line("planted: one newline appended to each victim, two probes written");

      const inScope = async (pred: (p: string) => boolean): Promise<number> =>
        (await client.baselines.allPaths()).filter(pred).length;
      const underConfig = (p: string): boolean => p.startsWith(`${CONFIG_DIR}/`);
      const isPluginData = (p: string): boolean => PLUGIN_DATA.test(p);

      // 🔑 The secret checks, whole tree, hard. `dataFrozen`: no plugin
      // data.json may be added, changed or removed against the start.
      const secretChecks = (label: string, tree: Map<string, string>, dataFrozen: boolean): void => {
        expect(ownFolderStrays(tree), `🔑 ${label}: our folder holds only the plugin`).toEqual([]);
        if (dataFrozen) {
          const d = treeDiff(tree0, tree);
          const moved = [...d.added, ...d.changed, ...d.removed].filter(isPluginData);
          expect(moved, `🔑 ${label}: no plugin data.json may move while its toggle is off`).toEqual([]);
        }
      };

      const restoreProblems: string[] = [];
      try {
        // ── RUNG 1: off / off ────────────────────────────────────────
        line("── rung 1: syncConfigDir=false pushPluginsDataJson=false");
        client.settings.syncConfigDir = false;
        client.settings.pushPluginsDataJson = false;
        const w1 = warnSpy.mock.calls.length;
        await syncOnce(client);
        const r1 = await report(client, env, LIVE_BRANCH, "AFTER rung 1");
        printWarns("rung 1", w1);
        secretChecks("rung 1", r1.tree, true);
        expect.soft(treeDiff(tree0, r1.tree), "rung 1: nothing moves — a mute is not a delete").toEqual({
          added: [],
          changed: [],
          removed: [],
        });
        expect.soft(r1.head, "rung 1: no commit").toBe(head0);
        expect.soft(await inScope(underConfig), "rung 1: the config folder is out of scope").toBe(0);
        for (const v of [cfgVictim, dataVictim]) {
          expect.soft(localSha(v), `rung 1: ${v} stays as it is on disk`).toBe(nudged.get(v));
        }
        for (const p of probes) {
          expect.soft(fs.existsSync(path.join(LIVE_VAULT, p)), `rung 1: ${p} stays on disk`).toBe(true);
        }
        expect.soft(warnsSince(w1, true), "rung 1: no WARN but the notice of a known conflict").toEqual([]);

        // ── RUNG 2: on / off ─────────────────────────────────────────
        line("── rung 2: syncConfigDir=TRUE pushPluginsDataJson=false");
        client.settings.syncConfigDir = true;
        const w2 = warnSpy.mock.calls.length;
        await syncOnce(client);
        const r2 = await report(client, env, LIVE_BRANCH, "AFTER rung 2");
        printWarns("rung 2", w2);
        secretChecks("rung 2", r2.tree, true);
        expect.soft(
          await inScope(isPluginData),
          "🔑 rung 2: no plugin data.json may be IN scope",
        ).toBe(0);
        expect.soft(
          treeDiff(r1.tree, r2.tree),
          "rung 2: exactly the new config file reached the remote",
        ).toEqual({ added: [cfgProbe], changed: [], removed: [] });
        expect.soft(
          localSha(cfgVictim),
          "rung 2: the repository won — its copy replaced the changed one on disk",
        ).toBe(tree0.get(cfgVictim));
        expect.soft(warnsSince(w2), "rung 2: one WARN, for the changed config file").toEqual([
          { m: AUTO, path: cfgVictim, how: "repository-without-base" },
        ]);
        expect.soft(localSha(dataVictim), "rung 2: the changed data.json stays as it is").toBe(
          nudged.get(dataVictim),
        );
        expect.soft(await inScope(underConfig), "rung 2: the config folder is in scope").toBeGreaterThan(0);

        // ── RUNG 3: on / on ──────────────────────────────────────────
        line("── rung 3: syncConfigDir=TRUE pushPluginsDataJson=TRUE");
        client.settings.pushPluginsDataJson = true;
        const w3 = warnSpy.mock.calls.length;
        await syncOnce(client);
        const r3 = await report(client, env, LIVE_BRANCH, "AFTER rung 3");
        printWarns("rung 3", w3);
        secretChecks("rung 3", r3.tree, false);
        expect.soft(
          treeDiff(r2.tree, r3.tree),
          "rung 3: exactly the new data.json reached the remote",
        ).toEqual({ added: [dataProbe], changed: [], removed: [] });
        expect.soft(
          localSha(dataVictim),
          "rung 3: the repository won — its copy replaced the changed data.json on disk",
        ).toBe(tree0.get(dataVictim));
        expect.soft(warnsSince(w3), "rung 3: one WARN, for the changed data.json").toEqual([
          { m: AUTO, path: dataVictim, how: "repository-without-base" },
        ]);
        expect.soft(await inScope(isPluginData), "rung 3: plugin data.json is in scope").toBeGreaterThan(0);

        // Quiescence at the top of the ladder.
        const w3b = warnSpy.mock.calls.length;
        await syncOnce(client);
        const r3b = await report(client, env, LIVE_BRANCH, "AFTER rung 3 (again)");
        printWarns("rung 3 (again)", w3b);
        expect.soft(r3b.head, "rung 3: the second sync is quiet").toBe(r3.head);
        // A path held in an open conflict keeps reporting as changed —
        // a vault after the adoption shape carries one on purpose.
        const openConflicts = new Set(client.conflictStore.getCachedState().entries.keys());
        expect.soft(
          (await client.detector.findChanges()).filter((c) => !openConflicts.has(c.path)),
          "rung 3: nothing left to send but open conflicts",
        ).toEqual([]);
        expect.soft(warnsSince(w3b), "rung 3: the second sync has no WARN").toEqual([]);
      } finally {
        // ── RESTORE ──────────────────────────────────────────────────
        // Two steps. First the vault goes back at FULL scope, so the
        // probes' deletions are in scope and leave the repository too.
        // Then the device's own settings, and a check that the remote
        // tree is the one the ladder started from. Never a throwing
        // expect here: it would hide whatever the rungs reported.
        try {
          for (const p of probes) {
            const abs = path.join(LIVE_VAULT, p);
            if (fs.existsSync(abs)) fs.rmSync(abs);
          }
          for (const [v, bytes] of originals) {
            if (localSha(v) !== gitBlobSha(bytes)) fs.writeFileSync(path.join(LIVE_VAULT, v), bytes);
          }
          client.settings.syncConfigDir = true;
          client.settings.pushPluginsDataJson = true;
          const wr = warnSpy.mock.calls.length;
          await syncOnce(client);
          client.settings.syncConfigDir = real.syncConfigDir ?? true;
          client.settings.pushPluginsDataJson = real.pushPluginsDataJson ?? false;
          line(
            `restore: settings back to syncConfigDir=${client.settings.syncConfigDir} ` +
              `pushPluginsDataJson=${client.settings.pushPluginsDataJson}`,
          );
          await syncOnce(client);
          const rf = await report(client, env, LIVE_BRANCH, "AFTER restore");
          printWarns("restore", wr);
          const d = treeDiff(tree0, rf.tree);
          if (d.added.length + d.changed.length + d.removed.length > 0) {
            restoreProblems.push(`remote tree differs from the start: ${JSON.stringify(d)}`);
          }
          const strays = ownFolderStrays(rf.tree);
          if (strays.length > 0) restoreProblems.push(`🔑 our folder holds ${strays.join(", ")}`);
          for (const [v, bytes] of originals) {
            if (localSha(v) !== gitBlobSha(bytes)) restoreProblems.push(`${v} is not back on disk`);
          }
          if (warnsSince(wr).length > 0) restoreProblems.push("the restore logged a WARN");
        } catch (e) {
          restoreProblems.push(`restore sync failed: ${String(e)} — revert by hand`);
        } finally {
          for (const p of restoreProblems) line(`⚠️ restore: ${p}`);
          if (restoreProblems.length === 0) line("restore: vault and remote tree back as they were");
          client.cleanup();
        }
      }
      expect(restoreProblems, "the restore puts everything back").toEqual([]);
    },
  );
});
