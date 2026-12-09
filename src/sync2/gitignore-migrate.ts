// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// DOT-FILES §8.1 Крок E2 — the PURE half of the `.gitignore`
// consolidation: which files must move, and what each of their rules
// becomes once it lives in the root file instead of its own directory.
//
// Nothing here touches the vault, the network or any marker. The
// procedure that does (§8.1.4, Крок E4) composes these two functions;
// keeping them separate is what makes the only genuinely tricky logic —
// rule translation — testable without a crash protocol around it.
//
// Canonical spec: docs/tasks/SYNC2-DOT-FILES-REFACTOR.md §8.1.1–§8.1.3.

import { isWhitelistedGitignoreDir } from "../gi";

// Is this `.gitignore` one the migration must consolidate into the root?
//
// Expressed THROUGH D5's single definition rather than restating the
// honoured set — two encodings of one rule drift, and gi.ts says so
// itself. So the answer is "not honoured", with exactly one addition:
//
// ⚠️ `<configDir>/plugins/.gitignore` IS honoured and STILL migrates.
// It is the one place where "git reads it" and "safe to leave alone"
// come apart: `enforce()` rewrites that file WHOLE (its own comment: "no
// user content here to preserve" — it carries only the per-device
// data.json switch), so any user content there is destroyed on the next
// commit or drain. Being legible to git is no protection from us.
export function needsMigration(
  gitignorePath: string,
  configDir: string,
): boolean {
  const slash = gitignorePath.lastIndexOf("/");
  const name = slash === -1 ? gitignorePath : gitignorePath.slice(slash + 1);
  // The walk hands us whatever it found, and "ends with .gitignore" is
  // not "is one" — `my.gitignore` and `.gitignore.bak` are ordinary
  // files that git never consults.
  if (name !== ".gitignore") return false;
  const dir = slash === -1 ? "" : gitignorePath.slice(0, slash);
  if (dir === `${configDir}/plugins`) return true;
  return !isWhitelistedGitignoreDir(dir, configDir);
}

// Does any segment of this pattern name a dot-path?
function addressesDotPath(pattern: string): boolean {
  return pattern.split("/").some((seg) => seg.startsWith("."));
}

const GLOB_CHARS = /[*?[\]\\]/;

// Translate ONE line of `<dir>/.gitignore` into the form it must take in
// the root file. Comments and blank lines pass through: they are what
// makes the resulting conflict readable, and the user has to understand
// these rules well enough to accept or reject them.
export function translateRule(rule: string, dir: string): string {
  const line = rule.trim();
  if (line === "" || line.startsWith("#")) return line;

  const negated = line.startsWith("!");
  let body = negated ? line.slice(1) : line;

  // A leading backslash escapes `#` or `!`, which are only special at
  // position 0. Once we prefix the pattern they stop being leading, so
  // keeping the escape would make it a LITERAL backslash and the rule
  // would quietly stop matching.
  if (body.startsWith("\\#") || body.startsWith("\\!")) body = body.slice(1);

  const dirOnly = body.endsWith("/");
  if (dirOnly) body = body.slice(0, -1);
  const anchored = body.startsWith("/");
  if (anchored) body = body.slice(1);

  // git: a pattern containing a slash other than a trailing one is
  // relative to its own `.gitignore`'s directory — i.e. already
  // anchored. Treating `a/b` like a bare name would turn a one-place
  // rule into an any-depth one.
  const hasInternalSlash = body.includes("/");

  // ⚠️ The one place translation is deliberately NOT literal (§8.1.2).
  // A negated dot-path MUST come out anchored and glob-free, because
  // `addressedPath` rejects globs ("a glob addresses a shape, not a
  // path") and D7 would then grant nothing — the rule would be inert,
  // which is exactly what the dot-space warning shouts about. Anchoring
  // narrows it to one depth, and that narrowing costs nothing real: the
  // rule was never honoured by THIS plugin at any depth before the
  // migration, so nothing that worked stops working.
  //
  // Only for `!`-rules: granting permission is the only thing anchoring
  // affects. A plain dot-pattern merely hides, and hiding runs through
  // the ordinary matcher where `**` is fine.
  const forceAnchor =
    negated && addressesDotPath(body) && !GLOB_CHARS.test(body);

  const prefix = negated ? "!" : "";
  const suffix = dirOnly ? "/" : "";
  const path =
    anchored || hasInternalSlash || forceAnchor
      ? `/${dir}/${body}`
      : `${dir}/**/${body}`;
  return `${prefix}${path}${suffix}`;
}

// Strip OUR OWN template out of `<configDir>/plugins/.gitignore` before
// translating it.
//
// That file is in migration scope because `enforce()` rewrites it WHOLE,
// so any user content in it would be destroyed — but its ordinary content
// is ours, and carrying that into the root file would duplicate our rules
// into a SHARED file (§8.1 presupposition 2) and put lines in front of the
// user that they cannot judge. What must travel is only what is NOT ours
// (owner, field report 2026-09-28).
//
// Applied ONLY to this path. Every other candidate is a foreign file, and
// a filter that struck familiar-looking lines out of those would remove
// something a user wrote.
export function stripOurPluginsDirTemplate(content: string): string {
  const managed = new Set(PLUGINS_DIR_MANAGED_LINES);
  return content
    .split("\n")
    .filter((line) => !managed.has(line.replace(/\r$/, "").trim()))
    .join("\n");
}

// Translate a whole source file into the lines it contributes, led by a
// provenance header so the user reading the conflict can see WHERE each
// group came from and judge it.
//
// Rule order is preserved: gitignore is last-match-wins, so reordering
// within a file can invert meaning.
export function translateFile(content: string, dir: string): string[] {
  // `\r` would otherwise become part of the pattern — a Windows-authored
  // `.gitignore` in a cross-platform vault is ordinary, not exotic.
  const lines = content.split("\n").map((l) => l.replace(/\r$/, ""));
  const translated = lines.map((l) => translateRule(l, dir));
  // A header over nothing would read as "these rules moved" when none
  // did, so a file carrying no actual rule contributes nothing at all.
  const hasRule = translated.some((l) => l !== "" && !l.startsWith("#"));
  if (!hasRule) return [];
  // Trailing blanks are an artifact of the final newline, not content.
  while (translated.length > 0 && translated[translated.length - 1] === "") {
    translated.pop();
  }
  return [`# rules from ${dir}/.gitignore`, ...translated];
}

// ── §8.1.1a the walk ────────────────────────────────────────────────

import type { Vault } from "obsidian";
import type { LinkCheck } from "./link-check";

export interface MigrationCandidate {
  // Vault-relative path of the source file, e.g. "a/b/.gitignore".
  path: string;
  // The directory it governs, e.g. "a/b" — what translateRule needs.
  dir: string;
}

export interface MigrationWalkDeps {
  vault: Vault;
  configDir: string;
  // "Would git refuse to ENTER this directory?" — i.e. is it excluded by
  // a rule above it.
  //
  // ⚠️ Injected rather than derived here, and the distinction it draws is
  // the subtle one. It must be a DIRECTORY verdict: `gi.ignored(dir)`
  // probes the final segment WITHOUT a trailing slash, so a dir-only
  // pattern (`build/`, `.*/`) would not match — the trap gi.ts documents
  // for exactly this reason. And it must not be "is the .gitignore
  // ignored": `.*` hides every dotted basename, including nested
  // `.gitignore` files, yet git still HONOURS them (ignored ≠ unread).
  // Those two different "true"s would collapse into one.
  //
  // In production this comes from a GI honouring EVERY level — the
  // shipped instance carries the D5 whitelist and structurally cannot
  // answer what git would do (§8.1.1a).
  dirIgnored: (relDir: string) => boolean | Promise<boolean>;
  // Called after each directory is listed, with the running count.
  //
  // DIRECTORIES, not files, and no total: the walk discovers the tree as
  // it goes, so it cannot honestly say "N of M" — and a fake denominator
  // is worse than none. Counting what we actually count is the only
  // number we can stand behind.
  onProgress?: (dirsScanned: number) => void;
  // Folder links on the computer (link-check.ts): a folder the walks do
  // not go through — a loop, a second name for a folder of the vault — is
  // not entered, so a loop cannot keep the walk from finishing and a
  // `.gitignore` is not collected twice. Absent or null = no links, as on
  // a phone.
  links?: LinkCheck | null;
}

export interface MigrationWalkResult {
  // Shallowest-first. ⚠️ ORDER IS SEMANTIC, not presentational: flattened
  // into one file under last-match-wins, a deeper rule must appear LATER
  // or it stops overriding the shallower one it overrode in git.
  candidates: MigrationCandidate[];
  // Reported, not swallowed: §8.1.1a's cost claim rests on pruning, so
  // the procedure has to be able to say what it skipped and why.
  dirsScanned: number;
  dirsPruned: number;
  // false when the walk could not finish (unreadable folder, depth cap).
  // ⚠️ Load-bearing: an incomplete walk means "a `.gitignore` may have
  // been missed", and a migration that marked itself done on that basis
  // would never look again. Same contract walkDotDir carries.
  completed: boolean;
  // Where the walk could not go on (null when it finished): the first
  // such folder, shallowest first, and why — for the log, so a person can
  // find what keeps the collection from finishing — and how many more.
  // Only the first is named: a link loop yields a new path on every turn.
  stopped: { folder: string; cause: WalkStopCause; more: number } | null;
  // `<dir>/.gitignore` for every folder holding a `<dir>/.gitignore.bak*`
  // and no `<dir>/.gitignore`: a file an earlier collection moved aside.
  // Its copy on GitHub is still owed a removal, and the list that said so
  // lives in `.runtime/`, which a Reset wipes — so it is rebuilt from the
  // disk on every run. Only a path the collection itself would move
  // (needsMigration), never `<configDir>/plugins/.gitignore`, the one
  // such file that is ours.
  setAside: string[];
}

const SET_ASIDE_NAME = /^\.gitignore\.bak\d*$/;

export type WalkStopCause = "could not be listed" | "more than 64 levels deep";

// Mirrors walkDotDir's cap. A symlink loop produces endless DISTINCT
// paths, so the visited set alone cannot terminate it — the depth cap is
// what does.
const MIGRATION_WALK_MAX_DEPTH = 64;

// The order rules must land in the proposal: shallowest folder first
// (last-match-wins — a deeper rule must come LATER to keep overriding the
// shallower one it overrode in git), then by folder name. Stable, so two
// files of one folder keep the order they were given in.
export function shallowestFirst(a: { dir: string }, b: { dir: string }): number {
  const d = a.dir.split("/").length - b.dir.split("/").length;
  return d !== 0 ? d : a.dir.localeCompare(b.dir);
}

// Collect every `.gitignore` the migration must consolidate.
//
// Unlike walkDotDir, dot-directories are NOT pruned by name: this walk
// answers "what would git honour", and git has no notion of hidden. A
// dot-directory disappears here only if `dirIgnored` says so — which it
// will for `.*`/`.*/` unless the user opted the directory back in, and
// that is precisely the right answer (§8.1.1a).
export async function findMigrationCandidates(
  deps: MigrationWalkDeps,
): Promise<MigrationWalkResult> {
  const candidates: MigrationCandidate[] = [];
  const setAside = new Set<string>();
  const visited = new Set<string>();
  let dirsScanned = 0;
  let dirsPruned = 0;
  let stopped: MigrationWalkResult["stopped"] = null;
  const stopAt = (folder: string, cause: WalkStopCause): void => {
    if (stopped === null) stopped = { folder, cause, more: 0 };
    else stopped.more++;
  };
  const queue: string[] = [""];

  while (queue.length > 0) {
    const dir = queue.shift() as string;
    if (visited.has(dir)) continue;
    visited.add(dir);
    if (dir !== "" && dir.split("/").length > MIGRATION_WALK_MAX_DEPTH) {
      stopAt(dir, "more than 64 levels deep");
      continue;
    }
    let listing: { files: string[]; folders: string[] };
    try {
      listing = await deps.vault.adapter.list(dir);
    } catch {
      // A folder vanishing mid-walk, a permission error, anything: what
      // we collected stays usable, but the run is no longer a complete
      // picture and must not be recorded as one.
      stopAt(dir, "could not be listed");
      continue;
    }
    dirsScanned++;
    deps.onProgress?.(dirsScanned);
    for (const filePath of listing.files) {
      if (needsMigration(filePath, deps.configDir)) {
        const slash = filePath.lastIndexOf("/");
        candidates.push({
          path: filePath,
          dir: slash === -1 ? "" : filePath.slice(0, slash),
        });
      }
      const slash = filePath.lastIndexOf("/");
      if (!SET_ASIDE_NAME.test(filePath.slice(slash + 1))) continue;
      const source = `${filePath.slice(0, slash + 1)}.gitignore`;
      if (source === `${deps.configDir}/plugins/.gitignore`) continue;
      if (!needsMigration(source, deps.configDir) || listing.files.includes(source)) continue;
      setAside.add(source);
    }
    for (const folder of listing.folders) {
      if (deps.links && (await deps.links.behind(folder))) continue;
      if (await deps.dirIgnored(folder)) {
        // Not entered at all — which is both the cost saving and the
        // correctness: git does not read a `.gitignore` in here, so its
        // rules affect nothing, and hoisting them to the root would
        // ACTIVATE dead rules rather than preserve live ones.
        dirsPruned++;
        continue;
      }
      queue.push(folder);
    }
  }

  // Breadth-first already yields shallow before deep, but the sort makes
  // the guarantee independent of the traversal — a later switch to a
  // stack must not silently invert rule precedence.
  candidates.sort(shallowestFirst);
  return {
    candidates,
    dirsScanned,
    dirsPruned,
    completed: stopped === null,
    stopped,
    setAside: [...setAside].sort(),
  };
}

// ── §8.1.3 assembling the proposal, and §8.1.4's marker format ───────

import {
  findBeginLine,
  PLUGINS_DIR_MANAGED_LINES,
} from "./gitignore-invariants";

// Split the assembled root `.gitignore` into the two halves §8.1.3 wraps
// the migrated rules in: everything ABOVE our `final` section (the
// invariants section plus the whole user space), and the `final` section
// itself.
//
// Returns null when the `final` marker is absent, and the caller MUST
// then refuse to build a proposal. That is not defensiveness for its own
// sake: the proposal becomes the user's `<root>/.gitignore` the moment
// they accept it, so a proposal missing the bottom half would DELETE the
// absolute rules — `*.conflict-from-*` among them, which is what stops
// every conflict sibling in the vault from being pushed to GitHub.
// Producing nothing is strictly better than producing that.
export function splitAtFinalSection(
  rootContent: string,
): { top: string; bottom: string } | null {
  // §5.11: the marker on disk may carry a version stamp, so the split
  // point is found by the frozen recognizer, not by a literal. A
  // version-blind `indexOf` would answer "no final section" for a file
  // written by any other build — and the caller's refusal, correct as it
  // is, would then fire on a perfectly healthy file and block the
  // migration forever.
  const found = findBeginLine(rootContent, "final");
  if (found === null) return null;
  return {
    top: rootContent.slice(0, found.at),
    bottom: rootContent.slice(found.at),
  };
}

// The proposal's bytes: the root file's own top half, the migrated rules,
// then the root file's own bottom half.
//
// Because both ends are the root file verbatim, the diff editor shows a
// single insertion exactly where the rules belong — after the user's own
// rules and before the absolute ones. That is the whole trick: no new UI,
// and the user reviews the change in the place they already understand.
export function buildMigrationProposal(
  split: { top: string; bottom: string },
  blocks: string[][],
): string {
  const rules = blocks.filter((b) => b.length > 0);
  if (rules.length === 0) return split.top + split.bottom;
  // One blank line between groups, and one before the bottom half, so the
  // insertion reads as a block rather than as a run-on.
  const body = rules.map((b) => b.join("\n")).join("\n\n");
  const top = split.top.endsWith("\n") ? split.top : `${split.top}\n`;
  return `${top}${body}\n\n${split.bottom}`;
}

// ── the in-progress marker (§8.1.4) ─────────────────────────────────

// Serialise the processed list: one path per line, then a final line
// holding the count. The count is the completeness check — a torn write
// is detected rather than trusted.
export function serializeMigrationList(paths: string[]): string {
  return paths.length === 0 ? "0\n" : `${paths.join("\n")}\n${paths.length}\n`;
}

// Parse it back. Returns null when the file is NOT provably complete —
// which the caller must treat as "discard and start over", never as
// "empty list". Those two readings differ by everything: one re-scans,
// the other would mark a migration done having moved nothing.
export function parseMigrationList(text: string): string[] | null {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  // A trailing newline leaves one empty element; anything else empty in
  // the middle means a malformed file.
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return null;
  const countLine = lines.pop() as string;
  if (!/^\d+$/.test(countLine)) return null;
  const count = Number(countLine);
  if (count !== lines.length) return null;
  if (lines.some((l) => l === "")) return null;
  return lines;
}
