// Cross-platform contracts — single home for the differences between
// the platforms `git-easy-sync` runs on. Each piece below used to
// live in a different module and was authored independently; adding a
// new platform constraint required touching N files and trusting
// nobody missed one. This module consolidates the lot so the
// invariant "any new cross-platform quirk goes here first" is
// enforceable by code review.
//
// Three concerns currently centralised (SYNC2 §3):
//
//   1. Filename character constraints (Obsidian Android rejects
//      `< > : " | ? * \` because of Windows FAT/NTFS compatibility;
//      Obsidian itself rejects `# ^ [ ]` because they collide with
//      wiki-link grammar). Canonicalised by sanitizeFilename().
//
//   2. URL-encoding for GitHub Contents-API paths. The endpoint
//      embeds the path in the URL, so URL-syntax characters in vault
//      paths (`?`, `#`, ` `, `%`, ...) need percent-encoding per
//      segment to avoid 404. Provided by encodePathForGithub().
//
//   3. Capacitor `adapter.rename` does not overwrite an existing
//      destination — iOS and Android throw "Destination file already
//      exists" where POSIX would silently overwrite. The portable
//      pattern is `if (exists(dst)) remove(dst); rename(src, dst)`.
//      Provided by safeRename().
//
// Future additions will likely include Platform.isDesktopApp /
// isMobile predicates (once the diff2 external-diff-tool work lands;
// see DIFF2_IMPLEMENTATION_PLAN.md R6). When that arrives, it goes
// here too.

import type { DataAdapter } from "obsidian";
import { refuseIfRetired } from "./live-drains";

// ── 1. Filename character constraints ─────────────────────────────

// Two distinct families:
//
// Family 1 — Windows FAT/NTFS-forbidden ASCII (`< > : " | ? * \`).
// Allowed by Desktop Obsidian (POSIX/APFS/NTFS-on-modern-Windows) but
// rejected by Obsidian Android's file-create path as a cross-platform-
// compatibility safeguard. The asymmetric failure motivated the
// 2026-05-25 filename-sanitizer hotfix (2.0.1-beta2).
//
// Family 2 — Obsidian-app-level forbidden across all platforms
// (`# ^ [ ]`). Obsidian Desktop AND Mobile reject file-create with
// these because they collide with wiki-link grammar
// (`[[note#heading]]`, `[[note^block-id]]`, `[[link]]`). The plugin
// can never see them in a local vault, but they can land on GitHub
// from outside (raw git, web UI, another tool) — pull-side handling
// is the only defence.
//
// Mapping was selected for visual fidelity in the original character's
// typographic role: curly quote for `"`, modifier-letter colon for
// `:`, fullwidth glyphs for the rest. All replacements are single
// Unicode codepoints outside both forbidden sets and accepted by
// every vault adapter we ship to.
export const FORBIDDEN_TO_CANONICAL: Record<string, string> = {
  // Family 1.
  '"': "“",   // U+201C LEFT DOUBLE QUOTATION MARK
  "<": "＜",  // U+FF1C FULLWIDTH LESS-THAN SIGN
  ">": "＞",  // U+FF1E FULLWIDTH GREATER-THAN SIGN
  ":": "꞉",   // U+A789 MODIFIER LETTER COLON
  "|": "｜",  // U+FF5C FULLWIDTH VERTICAL LINE
  "?": "？",  // U+FF1F FULLWIDTH QUESTION MARK
  "*": "＊",  // U+FF0A FULLWIDTH ASTERISK
  "\\": "＼", // U+FF3C FULLWIDTH REVERSE SOLIDUS
  // Family 2.
  "#": "＃",  // U+FF03 FULLWIDTH NUMBER SIGN
  "^": "＾",  // U+FF3E FULLWIDTH CIRCUMFLEX ACCENT
  "[": "［",  // U+FF3B FULLWIDTH LEFT SQUARE BRACKET
  "]": "］",  // U+FF3D FULLWIDTH RIGHT SQUARE BRACKET
};

// Anchored to the exact ASCII set so the cheap pre-check stays O(n)
// in path length without allocating a stripped copy when nothing
// matches. Built once; reused by sanitizeFilename + needsSanitization.
const FORBIDDEN_REGEX = /["<>:|?*\\#^\[\]]/;

// Returns the canonical form of `path`. Identity-equal (same string
// reference) when no forbidden char is present — the fast path
// matters because most vault paths are clean.
export function sanitizeFilename(path: string): string {
  if (!FORBIDDEN_REGEX.test(path)) return path;
  let out = "";
  for (const ch of path) {
    out += FORBIDDEN_TO_CANONICAL[ch] ?? ch;
  }
  return out;
}

// The first FREE name for `path` (owner, 2026-10-10): `path` itself when
// free; otherwise " (N)" before the extension, N from 2 — or from N+1 when
// the name already ends in " (N)" ("file (2).md" taken → "file (3).md").
// Used when a sanitized name is already taken: skipping the file instead
// would send it to the server under its forbidden name, or never.
export async function freeNameFor(
  path: string,
  exists: (p: string) => boolean | Promise<boolean>,
): Promise<string> {
  if (!(await exists(path))) return path;
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  let stem = dot > 0 ? name.slice(0, dot) : name;
  let n = 2;
  const numbered = / \((\d+)\)$/.exec(stem);
  if (numbered) {
    n = Number(numbered[1]) + 1;
    stem = stem.slice(0, numbered.index);
  }
  for (;; n++) {
    const candidate = `${dir}${stem} (${n})${ext}`;
    if (!(await exists(candidate))) return candidate;
  }
}

// Cheap predicate — short-circuits as soon as one forbidden char is
// found. Use to gate work that's only relevant when a rename is
// actually needed (logging, queueing).
export function needsSanitization(path: string): boolean {
  return FORBIDDEN_REGEX.test(path);
}

// ── 2. GitHub Contents-API URL encoding ───────────────────────────

// Encode a vault path as a GitHub Contents-API URL segment. The
// `/repos/.../contents/<path>` endpoint embeds the path directly in
// the URL — characters that have URL syntax meaning (`?`, `#`, ` `,
// `%`, etc.) must be percent-encoded or the server truncates the
// path at the first syntax char and returns 404. `/` is the path
// separator and must NOT be encoded — encode per-segment and rejoin.
//
// Field bug reference (2026-05-25 — see SYNC2 §7.3): a
// file named `[1] File ^ opa?.md` pushed via GitHub Web UI was
// unreachable by pull because the raw `?` ended the URL path. The
// initial inline fix lived in `src/github/client.ts`; this module
// became its canonical home as part of the cross-platform contracts
// consolidation (SYNC2 §3).
//
// `encodeURIComponent` handles all the Family-1 and Family-2
// forbidden chars correctly. The chars it leaves un-encoded
// (unreserved per RFC 3986: `* ' ( ) ! ~`) are accepted by GitHub
// as URL-path bytes verbatim.
export function encodePathForGithub(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

// ── 3. Adapter.rename portability ─────────────────────────────────

// Rename `src` to `dst`, removing `dst` first if it exists. On
// Capacitor (Obsidian Android + iOS) `adapter.rename` throws
// "Destination file already exists" when the destination is
// occupied — POSIX `rename` would silently overwrite. The
// `if (exists(dst)) remove(dst); rename(src, dst)` dance is the
// portable pattern; this helper makes it a one-liner at call sites
// and centralises the rationale.
//
// Use at every write-then-rename callsite in the codebase. Examples
// (all already follow the pattern; this just gives them a single
// canonical implementation to share):
//
//   - atomic-write.ts — moves the live file aside to `.ges-bak` and
//     puts it back on a failed promote;
//   - gitignore-migration.ts — moves sources aside and promotes the
//     staged proposal;
//   - diff2/exit-commit.ts — promotes the editor's staged result.
//
// Idempotent: calling safeRename(adapter, src, src) is undefined
// behaviour (you've asked the adapter to rename a file to itself);
// don't do that. Callers must ensure `src` and `dst` differ.
export async function safeRename(
  adapter: DataAdapter,
  src: string,
  dst: string,
): Promise<void> {
  if (await adapter.exists(dst)) {
    await adapter.remove(dst);
  }
  await adapter.rename(src, dst);
}

// Remove a file that someone else may be removing at the same moment.
// Three places remove conflict copies independently — the drain, [←] in the
// diff editor and the synthetic-copy cleanup (owner, 2026-10-12) — so a file
// checked a moment ago can be gone by now. That is the goal reached, not a
// failure: true = removed here, false = already gone. A removal that fails
// while the file is still there is a real failure and throws.
// (Obsidian's adapter.remove throws on a missing file.)
export async function removeIfPresent(adapter: DataAdapter, p: string): Promise<boolean> {
  // Asked first, so "removed here" never depends on whether the adapter
  // throws for a missing file (some are lenient about it).
  if (!(await adapter.exists(p))) return false;
  try {
    await adapter.remove(p);
    return true;
  } catch (err) {
    if (await adapter.exists(p)) throw err;
    return false;
  }
}

// The same for a folder (owner, 2026-11-30). The conflict editor's autosave
// folder is wiped by more than one part — the editor's own exit, the
// vanished-copy cleaner, the drain's forget of a replaced copy — so the one
// that comes second finds it gone, and Obsidian's rmdir throws on a missing
// folder (desktop: fs.rm without `force`, read from its 1.14.5 code). Gone is
// the goal reached: true = removed here, false = already gone. A removal
// that fails while the folder is still there throws.
export async function rmdirIfPresent(
  adapter: { exists(p: string): Promise<boolean>; rmdir(p: string, recursive: boolean): Promise<void> },
  p: string,
): Promise<boolean> {
  refuseIfRetired();
  if (!(await adapter.exists(p))) return false;
  try {
    await adapter.rmdir(p, true);
    return true;
  } catch (err) {
    if (await adapter.exists(p)) throw err;
    return false;
  }
}
