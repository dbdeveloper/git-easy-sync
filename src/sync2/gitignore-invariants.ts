// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import { Vault } from "obsidian";
import { calculateGitBlobSHA } from "../utils";
import GitignoreSeedStore from "./gitignore-seeds";
import {
  assembleManagedSections,
  applyForeignSilencer,
  ManagedSection,
} from "./gitignore-assemble";
import { atomicWriteFile } from "./atomic-write";
import {
  beginMarker,
  beginPattern,
  endMarker,
  foreignSilencerComment,
  newerVersionIn,
  versionLine,
  versionLinePattern,
  parseForeignSilencer,
  parseBeginMarker,
  parseVersionLine,
} from "./gitignore-markers";
import { refuseIfRetired } from "./live-drains";

// Markers of the managed `invariants` section. Editing anything between
// BEGIN and END on disk triggers a rewrite back to canonical on the next
// sync.
//
// 🔒 FROZEN FOREVER (DOT-FILES §3.1.3). Not the punctuation, not the case,
// not the number of `=`. These two lines are the ONLY bridge between plugin
// versions: a version that rewrites a marker finds no section in any
// existing install, appends a second one, and leaves the first behind as
// litter that can override it by last-match-wins.
//
// ⚠️ They were redefined ONCE, on 2026-09-21, while the plugin still had a
// single user (the owner) — ASCII instead of the em dash, and the plugin
// name in the closing line too, so the section's boundaries read clearly.
// Same class of act as the rename: cheap then, impossible after. Em-dash
// sections already on disk are NOT recognised and are removed by hand; no
// legacy-marker list lives in this code, by decision.
//
// ⚙️ PLUGIN-UPDATE-COMPAT §5.11: the version this build writes lives in
// the VERSION LINE right under BEGIN (since 2026-10-24; before that it
// was inside BEGIN). BEGIN and END are constants, matched exactly. The
// shapes live in gitignore-markers.ts, the one place that knows them.
export const INVARIANTS_BEGIN = beginMarker("invariants");
export const INVARIANTS_END = endMarker("invariants");

// Markers of the managed `final` section — the one nothing may override.
// Same 🔒 frozen contract as the pair above, same 2026-09-21 birthday.
// It is a SEPARATE pair because the two sections mean opposite things
// about user authority (§3.1): `invariants` is a default the user is
// invited to tune from below, `final` is not up for discussion. One pair
// could not express that, since in gitignore position IS strength.
// ⚠️ FINAL_BEGIN is also what `selfPluginGitignore` composes into
// <self>/.gitignore, and THAT one stays UNVERSIONED: in that file the
// version lives in the owned-file HEADER instead (§5.11), which is what
// the yield rule reads there. Two stamps in one file would be two
// answers to one question.
export const FINAL_BEGIN = beginMarker("final");
export const FINAL_END = endMarker("final");

// Markers + body are DELIBERATELY separate values (DOT-FILES §3.1.3). The
// two halves have opposite life cycles — markers are frozen forever, bodies
// change freely with every redesign of the rules — and while they lived in
// one template nothing structurally stopped an edit to the content from
// nicking the "brackets" and silently orphaning the section on every
// install. Composition happens at the write site, here:
function composeSection(begin: string, body: string, end: string): string {
  return `${begin}\n${body}\n${end}`;
}

// Body of the invariant block in <configDir>/.gitignore. The plugin
// rewrites this block in place; the user keeps full ownership of any
// content above or below it.
// Whole content of `<configDir>/plugins/.gitignore` — the per-device
// "Sync plugins data.json" switch, materialised (DOT-FILES §3.1.4).
// Ours outright, rewritten from the setting on every pass; no markers,
// because there is no user content here to preserve.
//
// Three things about it are load-bearing, each measured against real
// git as well as our matcher:
//
//   `*/data.json` — NOT `plugins/*/data.json`. A .gitignore anchors to
//   its OWN directory, so at this level the second form would mean
//   `<configDir>/plugins/plugins/*/data.json` and match nothing.
//
//   the level — one ABOVE the plugin folders, which is what lets a
//   plugin's own `.gitignore` speak last and overrule the switch in
//   either direction. That is intended: the user asked for it, and a
//   hardcoded gate (the syncConfigDir shape) could not provide it.
//
//   the first line — ANCHORED `/.gitignore`, hiding this file alone.
//   The bare form would match a `.gitignore` at ANY depth below here,
//   i.e. every plugin's own one, and since this node is above them it
//   would silently undo `!/plugins/*/.gitignore` from <configDir>.
//   Exactly the trap §3.1.1 documents for the configDir node; caught
//   here by an existing test rather than by reading. The file must not
//   travel (the switch is per-device), and because this node is the
//   deepest one speaking about its own path, no rule above can undo
//   that — verified against git with `!`-rules planted in the root
//   file, in <configDir>/.gitignore, and in both at once.
// Every line we have ever written into `<configDir>/plugins/.gitignore`,
// BOTH toggle states at once.
//
// Exported for the §8.1 migration, which must not carry OUR OWN template
// into the root file. Both states, deliberately: the file on disk may sit
// in either, and a device that last wrote the other one is not a special
// case — it is the ordinary state of a per-device switch.
//
// Field report 2026-09-28: without this the migration hoisted the whole
// managed file into the proposal. Not a leak — measured against git, the
// deeper per-device file still speaks last, so the toggle held — but it
// duplicated our rules into the SHARED root file, which is exactly what
// §8.1's second presupposition forbids, and it put lines in front of the
// user that they have no way to judge.
export const PLUGINS_DIR_MANAGED_LINES: readonly string[] = [
  '# git-easy-sync: per-device switch "Sync plugins data.json".',
  "# Managed file - edit the setting, not this.",
  "/.gitignore",
  "!*/data.json",
  "*/data.json",
];

function pluginsDirGitignore(pushPluginsDataJson: boolean): string {
  return `# git-easy-sync: per-device switch "Sync plugins data.json".
# Managed file - edit the setting, not this.
/.gitignore
${pushPluginsDataJson ? "!*/data.json" : "*/data.json"}
`;
}

// BODY (no markers) of the managed `final` section in
// <configDir>/.gitignore — the SINGLE place that decides what it looks
// like, so there is no duplication and no per-call drift.
//
// There is no `invariants` section in this file at all (DOT-FILES
// §3.1.1): everything we write here protects data, and nothing in it is
// a default the user is invited to overrule. Being last is what makes
// that true — and it is also what closes both pinned toggle defects
// (§3.4.1), since our data.json line now outranks both the recommended
// catch-all `plugins/*/*` above it and any relic allow-line from an
// older install.
//
// The two `!` lines re-admit control files at their OWN node: root `.*`
// catches `.gitignore` by basename at any depth, and re-admitting the
// DIRECTORY does not rescue a dot-FILE inside it (measured — §10 probe
// 4). Both are ANCHORED: bare `!.gitignore` would also resurrect
// `<configDir>/snippets/.gitignore`, a direct D6 violation.
function configDirFinalBody(opts: { syncConfigDir: boolean }): string {
  if (!opts.syncConfigDir) {
    // syncConfigDir=OFF. `/.gitignore` takes this file itself out of
    // sync (so the OFF decision does not travel), `*` silences the whole
    // subtree. Purely for git consistency: the hardcoded configDir gate
    // in isSyncable cuts all of <configDir>/ regardless of this text.
    //
    // ⚠️ The data.json line is carried through the OFF state even though
    // `*` below makes it inert. This gitignore is the ONLY store of that
    // toggle (that is what lets it travel between devices), so dropping
    // the line would silently reset the user's opt-in every time they
    // turned configDir sync off and on again. Inert, not absent.
    return `# Editing this block triggers a rewrite to canonical on next load.

# syncConfigDir is OFF on this device.
/.gitignore
*`;
  }
  return `# Editing this block triggers a rewrite to canonical on next load.

# Control files, re-admitted at their own node (anchored - bare forms
# would also resurrect nested ones).
!/.gitignore
!/plugins/*/.gitignore

# Per-device state - never propagate between machines.
workspace.json
workspace-mobile.json
community-plugins.json
core-plugins.json`;
}

// BODY of our `final` section inside a THIRD-PARTY plugin's .gitignore.
// null = the section must not be there at all.
//
// Only the OFF silencer ever goes here. Their node speaks last for
// everything under their folder, so an allowlist of theirs (`!main.js`
// and friends) would otherwise survive the `*` we put in <configDir>.
// The one line that marks the silencer as OURS in a file that is not.
//
// Unversioned, as every silencer comment is since 2026-10-25.
const FOREIGN_SILENCER_COMMENT = foreignSilencerComment(null);

function foreignPluginFinalBodyFor(syncConfigDir: boolean): string | null {
  if (syncConfigDir) return null;
  return `${FOREIGN_SILENCER_COMMENT}\n*`;
}

// BODY of the `invariants` section at the TOP of <configDir>/.gitignore
// (owner, 2026-10-24 — DOT-FILES §3.1.1): the plugin-folder allowlist.
// These are the plugin's safety rules and stay in sight; a user who wants
// to bend them writes rules BELOW this block (last-match), instead of
// deleting ours without a trace. Overridable on purpose — the same class
// as `.*` at the top of the root file. The data-protection rules stay in
// `final` at the bottom: `!/plugins/*/.gitignore` there outranks the
// catch-all `plugins/*/*` here, which is why this order works where the
// 2026-09-21 one (the catch-all BELOW a top block) did not.
//
// Until 2026-10-24 these lines were "recommended defaults" seeded into the
// user's zone of a NEW file only. In existing files they are now a second
// copy of our rules and leave the user's zone (§3.1.5); the comments above
// them stay — the user removes those.
const CONFIG_DIR_INVARIANTS_BODY = `# Plugin folder allowlist - sync only main.js, manifest.json, styles.css of each plugin.
# data.json follows the per-device switch "Sync plugins data.json" (Settings).
# Write your own rules BELOW this block to override it.
plugins/*/*
!plugins/*/
!plugins/*/main.js
!plugins/*/manifest.json
!plugins/*/styles.css`;

// Canonical content of <configDir>/plugins/<self>/.gitignore — OURS
// OUTRIGHT: two constants, rewritten whole every time, no user content
// carried over, no version, no yield (owner, 2026-10-25: "Occam's
// razor" — a version stamp and a yield rule here only complicated an
// already complex system). The header says what the file is; the rules
// keep the token and everything else in our folder off GitHub.
//   ON  — only the files that ARE the plugin travel;
//   OFF — nothing in our folder travels. Our own node speaks last for our
//         own folder, so without `*` here the ON allowlist would keep
//         main.js visible even with `*` in <configDir> (§3.1.1).
// (Until 2026-10-25 the header carried the build's version and a newer
// stamp made this file yield; OFF was the ON allowlist plus a marked
// `final` section.)
const SELF_HEADER = [
  "# ===== git-easy-sync - managed file, DO NOT EDIT =====",
  "# This is the plugin's own folder. Everything here is local state -",
  "# your token, the sync queue, conflict records - and must never",
  "# leave this device. Only the files that ARE the plugin travel.",
  "# Edit the plugin's settings, not this file: it is rewritten whole",
  "# on every load.",
].join("\n");

export function selfPluginGitignore(syncConfigDir: boolean): string {
  if (syncConfigDir) {
    return `${SELF_HEADER}
*
!main.js
!manifest.json
!styles.css
!.gitignore
`;
  }
  return `${SELF_HEADER}
# syncConfigDir is OFF on this device: nothing here travels.
*
`;
}

// BODY of the `invariants` section at the TOP of <vault>/.gitignore:
// the dot-hide policy (DOT-FILES §3.1, D1).
//
// ⚠️ This section is OVERRIDABLE ON PURPOSE, and its position is what
// makes it so. `!`-rules the user writes BELOW it win by last-match —
// that is the entire opt-in mechanism for dot-space (D2 source 3), the
// set §4.2 builds from, and the per-device control file of D6a.
// Measured 2026-09-21: moving these three lines to the bottom silently
// kills all three at once.
//
//   `.*`  hides any dot-BASENAME at any depth
//   `.*/` hides dot-DIRECTORIES (redundant - `.*` catches those too;
//         kept for explicitness, §10 probe 5-E)
//   `!/.gitignore` ANCHORED to root, so only the root control file
//         comes back. NOT `!.gitignore` (would un-hide `notes/.gitignore`
//         and break D6) and NOT `!./.gitignore` (matches nothing at all).
const ROOT_INVARIANTS_BODY = `# Editing this block triggers a rewrite to canonical on next load.
# Rules BELOW this block override it - that is how you opt a dot-file
# or an anchored dot-directory back into sync.

# Everything starting with a dot is invisible to sync by default.
.*
.*/

# ...except this file, the one that decides the rest.
!/.gitignore

# Ignores every *.log file. To keep logs in the repository, add
# below this block e.g.: !/git-easy-sync-*.log
*.log`;

// BODY of the `final` section at the END of <vault>/.gitignore: the
// rules that are NOT up for discussion (DOT-FILES §3.1).
//
// A `!`-rule of the user's must not be able to resurrect any of these,
// which is precisely why they live at the bottom rather than beside the
// dot-hide policy above. Conflict siblings are per-device markers, and
// propagating them creates feedback loops where one device's deferred
// state lands on the others as unrelated files; the staging artifacts
// are transient files of the crash-safe write protocol.
//
// `!.gitkeep` UNANCHORED on purpose (GITKEEP I34): every folder's
// `.gitkeep`, at any depth, and HERE so no rule can block it (owner,
// 2026-10-28). That is what tells the two ways of excluding a folder
// apart: `/private/` hides the folder whole — git never descends into
// it, so nothing below can bring its `.gitkeep` back; `/private/*` hides
// only its contents — the folder stays visible through its `.gitkeep`.
// A rule in the overridable top block could not tell them apart. For
// the walker the rule names only the root `/.gitkeep` (classifyRule);
// the ordinary-folder ones come through the folder journal.
//
// `!<configDir>/` re-admits the config subtree UNCONDITIONALLY — it does
// NOT follow the syncConfigDir toggle. Switching that off acts one level
// down, inside <configDir>/.gitignore and the plugin files, so both root
// sections stay constants and all the state lives in one place.
function rootFinalBody(configDir: string): string {
  return `# Editing this block triggers a rewrite to canonical on next load.
# These rules are final - nothing below or above overrides them.

# The config subtree, governed by its own .gitignore files from here on.
!/${configDir}/

# .gitkeep keeps a folder in git. To hide a folder WHOLE, exclude it as
# /folder/ ; /folder/* hides its contents and keeps the folder visible.
!.gitkeep

# Conflict-resolver sibling files - per-device markers that must
# never propagate via sync.
*.conflict-from-*

# Atomic-write staging + backup artifacts.
# Transient files written by the crash-safe write protocol; the
# onload recovery sweep cleans them up. Must never reach GitHub.
*.ges-tmp*
*.ges-bak*`;
}

// Recommended root-level defaults seeded ONLY when sync2 first
// creates <vault>/.gitignore. They sit BETWEEN the two managed
// sections: overridable like everything in the user's zone.
// (`*.log` moved to the top section on 2026-10-08 — owner: a default
// reaches only NEW files, so vaults with their own rules, or an emptied
// file, sent the plugin's own log to GitHub.)
const ROOT_RECOMMENDED_DEFAULTS = `# Recommended defaults - feel free to edit.

# OS noise
.DS_Store
.AppleDouble
.LSOverride
Icon
._*
Thumbs.db
ehthumbs.db
desktop.ini

# Trash can and deleted files
$RECYCLE.BIN/
.trash/
.trashed-*

# Editor/backup junk
*~
*.swp
*.swo
.vscode/
.idea/`;

export interface GitignoreInvariantsDeps {
  vault: Vault;
  configDir: string;
  selfPluginId: string;
  // DOT-FILES §8.0 seed markers. REQUIRED, not optional — learned the
  // hard way on 2026-09-20: an earlier shape of this fix shipped as an
  // optional dep with a harmless default, the integration harness
  // (which builds its own composition) never passed it, and the fix
  // was inert everywhere except main.ts. A mandatory dep turns that
  // class of mistake into a compile error at every construction site.
  seeds: GitignoreSeedStore;
  // Called when a managed section could not be brought to canonical
  // cleanly (DOT-FILES §3.1.3). REQUIRED for the same reason `seeds` is:
  // an optional reporter with a silent default is a reporter nobody
  // wires, and "unrepairable" is exactly the case the user has to be
  // told about — we deliberately do NOT guess where a damaged section
  // ended, so only they can finish the repair.
  onAnomaly: (report: SectionAnomalyReport) => void;
  // The rule matcher whose parse we are about to invalidate. Narrow on
  // purpose: this owner writes .gitignore files, it does not ask
  // questions of them.
  //
  // Required because the alternative is a silent, same-pass bug: `gi`
  // keys a parsed level on its mtime and trusts it for 500 ms
  // (gi.ts STAT_COOLDOWN_MS), so without this the isSyncable calls that
  // FOLLOW this pass, inside the same commit or drain, would answer from
  // the rules we just replaced.
  gi: GitignoreMatcherCache;
  // Per-device configDir gate, read LIVE (a getter, not a boolean) so
  // flipping the settings checkbox takes effect on the very next pass
  // without re-instantiating anything. Same shape ChangeDetector uses.
  syncConfigDir: () => boolean;
  // Per-device "Sync plugins data.json", read live for the same reason
  // (DOT-FILES §3.1.4). Materialised as <configDir>/plugins/.gitignore
  // rather than enforced in isSyncable, so a plugin's own .gitignore
  // can still overrule it.
  pushPluginsDataJson: () => boolean;
  // This build's version, from the manifest — stamped into the BEGIN
  // marker and compared against whatever stamp the file already carries
  // (PLUGIN-UPDATE-COMPAT §5.11).
  //
  // REQUIRED, for the same reason `seeds` and `onAnomaly` are: a default
  // would be a version that is nobody's, so every device would either
  // always yield or never yield — and the silence would look exactly
  // like the rule working.
  pluginVersion: string;
  // Every managed .gitignore the plugin writes (owner, 2026-10-24: a file
  // modified without a person's direct action is a WARN in the log).
  onWritten?: (path: string) => void;
}

export interface GitignoreMatcherCache {
  invalidate(dir?: string): void;
}

// What a managed file is made of: the sections it carries, and the ones
// it must NOT carry (an older version put an `invariants` block into
// <configDir>/.gitignore; §3.1.1 says that file has none).
type ManagedSectionSet = {
  invariants?: ManagedSection;
  final?: ManagedSection;
  remove?: ManagedSection[];
};

// Which of the two managed sections a report or a marker set refers to.
// Lived in invariant-state.ts until that store was deleted; it was never
// about state, only about naming a section.
export type SectionId = "invariants" | "final";

export interface SectionAnomalyReport {
  path: string;
  section: SectionId;
  anomaly: SpliceAnomaly;
  // Set for "duplicate-removed": the line we deleted from the user's
  // own space. The removal is deliberate (§3.1.5) and therefore has to
  // be legible — which means naming the line, not just the event.
  line?: string;
  // Set for "yielded-to-newer": the version stamped in the file, which
  // is what a future investigation needs — "why is this device's
  // .gitignore not canonical" has exactly one answer here, and it is
  // this number.
  version?: string;
}

// The two rules every build keeps in the root file's top block (owner,
// 2026-12-03). An older build yields to a newer build's block except for
// these: it puts a missing one back. So NO build may drop them from
// ROOT_INVARIANTS_BODY, or an older device would insert them on every
// pass — the rewrite war the yield exists to prevent (pinned in
// gitignore-invariants.test.ts).
const PERMANENT_TOP_RULES = [".*", ".*/"] as const;

// `content` with any missing PERMANENT_TOP_RULES inserted at the top of
// its top block — under BEGIN and our version line, above every rule of
// the block, or `.*` would hide the very file `!/.gitignore` admits.
// Nothing else moves. null when there is no top block (BEGIN, then END).
function withPermanentTopRules(
  content: string,
): { content: string; inserted: string[] } | null {
  const lines = content.split("\n");
  const begin = lines.findIndex((l) => parseBeginMarker(l)?.kind === "invariants");
  if (begin === -1) return null;
  const norm = (l: string) => l.replace(/\s+$/, "");
  const end = lines.findIndex((l, i) => i > begin && norm(l) === INVARIANTS_END);
  if (end === -1) return null;
  const inside = new Set(lines.slice(begin + 1, end).map(norm));
  const inserted = PERMANENT_TOP_RULES.filter((rule) => !inside.has(rule));
  if (inserted.length === 0) return { content, inserted: [] };
  const eol = lines[begin].endsWith("\r") ? "\r" : "";
  const at = parseVersionLine(lines[begin + 1] ?? "") !== null ? begin + 2 : begin + 1;
  lines.splice(at, 0, ...inserted.map((rule) => `${rule}${eol}`));
  return { content: lines.join("\n"), inserted: [...inserted] };
}

// Owner of the two managed gitignore files. Public surface:
//   - enforce(): bring both files into canonical state, skipping work
//                when on-disk mtime+hash match the cached state.
export default class GitignoreInvariants {
  private readonly vault: Vault;
  private readonly configDirGitignorePath: string;
  private readonly selfPluginGitignorePath: string;
  // Root <vault>/.gitignore. Bare ".gitignore" — relative to vault root.
  private readonly rootGitignorePath = ".gitignore";
  private readonly seeds: GitignoreSeedStore;
  private readonly onAnomaly: (report: SectionAnomalyReport) => void;
  private readonly gi: GitignoreMatcherCache;
  private readonly pluginsDir: string;
  private readonly syncConfigDir: () => boolean;
  private readonly pushPluginsDataJson: () => boolean;
  private readonly configDir: string;
  private readonly pluginsDirGitignorePath: string;
  private readonly pluginVersion: string;
  private readonly onWritten: ((path: string) => void) | undefined;
  // Last version we yielded to, per path — so the log records the STATE
  // CHANGE rather than one line per sync for as long as this device
  // stays behind. A yield is a normal, possibly long-lived condition,
  // and a message repeated every pass would be noise in the one place we
  // go looking when asking "why is this device's .gitignore different".
  private readonly yieldedTo = new Map<string, string>();

  constructor(deps: GitignoreInvariantsDeps) {
    this.vault = deps.vault;
    this.seeds = deps.seeds;
    this.onAnomaly = deps.onAnomaly;
    this.gi = deps.gi;
    this.syncConfigDir = deps.syncConfigDir;
    this.pushPluginsDataJson = deps.pushPluginsDataJson;
    this.pluginVersion = deps.pluginVersion;
    this.onWritten = deps.onWritten;
    this.configDir = deps.configDir;
    this.configDirGitignorePath = `${deps.configDir}/.gitignore`;
    this.pluginsDir = `${deps.configDir}/plugins`;
    this.pluginsDirGitignorePath = `${this.pluginsDir}/.gitignore`;
    this.selfPluginGitignorePath = `${this.pluginsDir}/${deps.selfPluginId}/.gitignore`;
  }


  get selfPluginPath(): string {
    return this.selfPluginGitignorePath;
  }

  get rootPath(): string {
    return this.rootGitignorePath;
  }

  // The restore pass (DOT-FILES §3.1.2). Runs at the start of BOTH
  // commit and drain — they are separate operations and either can be
  // the first thing a session does.
  //
  // The file set is DYNAMIC, which is the whole reason this stopped
  // being three hardcoded calls: third-party `plugins/*/.gitignore`
  // appear and vanish with their plugins, and at syncConfigDir=OFF our
  // section has to reach every one of them that exists.
  //
  // Cost when nothing moved is one `adapter.list` of the plugins folder
  // plus one `stat` per file — no reads, no hashing. That is what makes
  // it affordable on every operation.
  // ⚠️ SERIALISED. enforce() rewrites several managed files through
  // atomicWriteFile, which is NOT safe for two writers on one path — they
  // share the same `.ges-tmp` staging name, so one renames it away and the
  // other finds it gone. Callers are plural and independent: the commit
  // pass, the drain, the migration (which calls it between its own steps),
  // the Settings editor and the data.json toggle. Nothing coordinated
  // them, and the moment the migration started running in the BACKGROUND
  // a user pressing [Commit] would have produced exactly that collision —
  // `commit()` does not go through the pre-sync gate.
  //
  // Same shape and same reasoning as ConflictStoreV2.save: put the guard
  // where the invariant lives, not in whichever caller happened to be
  // noticed. QUEUED, because each pass must actually run — a later one may
  // be writing a different toggle state than the one before it.
  private enforceChain: Promise<void> = Promise.resolve();

  async enforce(): Promise<void> {
    const run = this.enforceChain.then(() => this.enforceNow());
    // The `.catch` keeps a failure from freezing every later pass while
    // still handing THIS caller its own error.
    this.enforceChain = run.catch(() => {});
    return run;
  }

  private async enforceNow(): Promise<void> {
    await this.enforceConfigDirGitignore();
    await this.enforceSelfPluginGitignore();
    await this.enforcePluginsDirGitignore();
    await this.enforceRootGitignore();
    for (const path of await this.foreignPluginGitignores()) {
      await this.enforceForeignPluginGitignore(path);
    }
  }

  // Third-party `<configDir>/plugins/<id>/.gitignore` files that EXIST
  // right now. We never create one: a plugin folder without its own
  // .gitignore has no deeper node, so the `*` in <configDir> already
  // hides it (measured — `plugins/plain/main.js` → hidden). Writing a
  // file into someone else's folder to say something already true would
  // be pure intrusion.
  private async foreignPluginGitignores(): Promise<string[]> {
    let entries: { folders: string[] };
    try {
      entries = await this.vault.adapter.list(this.pluginsDir);
    } catch {
      // No plugins folder yet (fresh vault), or unreadable. Nothing to
      // enumerate; the three files we own are handled above.
      return [];
    }
    const out: string[] = [];
    for (const folder of entries.folders) {
      const candidate = `${folder}/.gitignore`;
      if (candidate === this.selfPluginGitignorePath) continue;
      if (candidate === this.pluginsDirGitignorePath) continue;
      if (await this.vault.adapter.exists(candidate)) out.push(candidate);
    }
    return out;
  }

  // ── internal ────────────────────────────────────────────────────────

  // `<configDir>/.gitignore`: user content untouched, our `final`
  // section placed at the end. There is no `invariants` section here —
  // everything we write into configDir protects data, and none of it is
  // a default the user is invited to overrule (DOT-FILES §3.1.1).
  //
  // The body no longer depends on the data.json toggle: that switch is
  // per-device now and lives in its own file one level down
  // (§3.1.4), so this one is a plain function of `syncConfigDir`.
  private async enforceConfigDirGitignore(): Promise<void> {
    const path = this.configDirGitignorePath;
    const body = configDirFinalBody({ syncConfigDir: this.syncConfigDir() });

    const stat = await this.vault.adapter.stat(path);
    if (!stat) {
      // Fresh install: the recommended defaults, then our section BELOW
      // them — the order that makes our rules outrank the catch-all
      // those defaults contain. Taken from seedFor so the bytes we write
      // and the bytes the marker expects cannot disagree.
      //
      // ⚠️ MISSING is not EMPTY. A zero-length .gitignore is the user's
      // decision ("I do not want your recommendations") and takes the
      // ordinary path below, which adds our sections and nothing else.
      const content = this.seedFor(path)!;
      await this.write(path, content);
      await this.noteSeedState(path, content);
      return;
    }

    // Freshness gate (§3.1.2): skip the read when the file has not moved
    // AND the section we want is the section we recorded. The second
    // half is the one that was missing before — mtime+size cannot see a
    // plugin upgrade that changes the constant while the file sits
    // untouched, which is why the short-circuit had to be removed and
    // can now come back.

    const content = await this.vault.adapter.read(path);

    const fixed = this.assemble(path, content);
    if (fixed === content) {
      await this.noteSeedState(path, content);
      return;
    }
    await this.write(path, fixed);
    await this.noteSeedState(path, fixed);
  }

  // Same shape as enforceConfigDirGitignore but for the ROOT vault
  // gitignore. The forced rule here is `*.conflict-from-*`, which
  // pins per-device conflict-sibling files to local-only.
  private async enforceRootGitignore(): Promise<void> {
    const path = this.rootGitignorePath;

    const finalBody = rootFinalBody(this.configDir);
    const sections = {
      invariants: ROOT_INVARIANTS_BODY,
      final: finalBody,
    };

    const stat = await this.vault.adapter.stat(path);
    if (!stat) {
      // Fresh install: dot-hide policy on top, recommended OS/editor
      // noise defaults in the middle (the user's zone), the final rules
      // at the bottom — from seedFor, the single source (see there).
      //
      // ⚠️ MISSING is not EMPTY: an empty file is the user's decision
      // and takes the ordinary path.
      const content = this.seedFor(path)!;
      await this.write(path, content);
      await this.noteSeedState(path, content);
      return;
    }

    // Same freshness gate as configDir — see the comment there for why
    // the fingerprint half is load-bearing (a plugin upgrade changes a
    // body while the file on disk never moves).

    const content = await this.vault.adapter.read(path);

    const fixed = this.assemble(path, content);
    if (fixed === content) {
      await this.noteSeedState(path, content);
      return;
    }
    await this.write(path, fixed);
    await this.noteSeedState(path, fixed);
  }

  // `<configDir>/plugins/.gitignore` — ours outright, same ownership
  // mode as the self-plugin file: rewritten from a constant, no user
  // content to preserve. What it says is the per-device switch
  // (DOT-FILES §3.1.4).
  private async enforcePluginsDirGitignore(): Promise<void> {
    const path = this.pluginsDirGitignorePath;
    const canonical = pluginsDirGitignore(this.pushPluginsDataJson());
    const stat = await this.vault.adapter.stat(path);
    if (!stat) {
      await this.write(path, canonical);
      return;
    }
    // No freshness short-circuit, for the same reason as the self-plugin
    // file: it is ~120 bytes, and skipping the read would need a
    // whole-file fingerprint the record does not carry.
    const content = await this.vault.adapter.read(path);
    if (content === canonical) {
      return;
    }
    await this.write(path, canonical);
  }

  private async enforceSelfPluginGitignore(): Promise<void> {
    const path = this.selfPluginGitignorePath;
    const canonical = selfPluginGitignore(this.syncConfigDir());

    const stat = await this.vault.adapter.stat(path);
    if (!stat) {
      await this.write(path, canonical);
      return;
    }

    // Always read+compare against the constant — the file is a few
    // hundred bytes. Ours outright: anything else is overwritten, a file
    // written by another build of ours included (no version here, no
    // yield — owner, 2026-10-25).
    const content = await this.vault.adapter.read(path);
    if (content === canonical) return;
    await this.write(path, canonical);
  }

  // ── DOT-FILES §8.0 seed markers ─────────────────────────────────
  // "This file, right now, is byte-identical to what WE would seed"
  // — the claim that lets the drain use it as a fake ancestor so the
  // repo's own .gitignore reads as an edit on top of ours instead of
  // an unrelated file (rule 4.3, clean pull) . Recomputed on every
  // pass rather than written once at seed time: a user edit that
  // enforce() deliberately leaves alone (anything outside our block)
  // must drop the claim on the very next pass.
  //
  // THE canonical content of a managed file: what the plugin writes
  // when the file does not exist yet, and — the same bytes, the same
  // call — what §8.0's seed marker compares against.
  //
  // ⚠️ ONE source, and that is the point. This layout used to be spelled
  // out in THREE places, each joining `\n\n` by hand: the fresh-install
  // branch for the root file, the one for <configDir>, and the seed
  // reference. Nothing compared them. A disagreement of a single blank
  // line would not fail anything — it would simply stop the marker from
  // ever being set, and the cold-start manual conflict §8.0 exists to
  // prevent would come back, days later, on another device, with no
  // trace in the log.
  //
  // Returns null for files we do not seed: <self>/.gitignore and
  // <configDir>/plugins/.gitignore are constants the plugin owns
  // outright and never negotiates, so they have no ancestor to offer.
  // Rebuild `content` into canonical form, and SAY what that cost the
  // user's own text.
  //
  // Removal is deliberate (§3.1.5 presupposition 2: a second copy of one
  // of our rules is forbidden), which is exactly why it must be loud —
  // silently deleting a line someone wrote is the defect class §4.2 had
  // to fix, and the owner asked for this one in the log.
  private assemble(path: string, content: string): string {
    const sections = this.sectionsFor(path);
    if (sections === null) return content;

    // §5.11 — THE YIELD. A section stamped by a NEWER plugin than this
    // one is not ours to rewrite: we would replace rules we know nothing
    // about, the newer device would put them straight back, and the two
    // would trade commits on every sync forever, silently (`.obsidian/`
    // collisions resolve without telling anyone).
    //
    // PER FILE, not per section, deliberately. The two sections share
    // lines, so assembling one while preserving the other would have the
    // bottom pass purge a line out of the section we promised not to
    // touch. Per-file is also the owner's rule as stated: an older
    // plugin does not update these conditions AT ALL.
    const newer = newerVersionIn(content, this.pluginVersion);
    if (newer !== null) {
      if (path !== this.rootGitignorePath) {
        this.noteYield(path, newer);
        return content;
      }
      // The root file yields except for `.*` and `.*/` in its top block
      // (owner, 2026-12-03): those two are permanent, whatever build
      // wrote the block. A top block that is not there at all is not a
      // newer build's layout but a damaged file, so the stamp is not
      // trusted and the file takes this build's form below.
      const kept = withPermanentTopRules(content);
      if (kept !== null) {
        this.noteYield(path, newer);
        for (const line of kept.inserted) {
          this.onAnomaly({ path, section: "invariants", anomaly: "floor-restored", line });
        }
        return kept.content;
      }
      this.onAnomaly({ path, section: "invariants", anomaly: "yield-refused", version: newer });
    }

    const r = assembleManagedSections(content, sections);
    for (const line of r.removed) {
      this.onAnomaly({ path, section: "invariants", anomaly: "duplicate-removed", line });
    }
    return r.content;
  }

  // Report a yield once per (path, version) — see `yieldedTo`.
  private noteYield(path: string, version: string): void {
    if (this.yieldedTo.get(path) === version) return;
    this.yieldedTo.set(path, version);
    this.onAnomaly({
      path,
      section: "invariants",
      anomaly: "yielded-to-newer",
      version,
    });
  }

  private seedFor(path: string): string | null {
    const sections = this.sectionsFor(path);
    if (sections === null) return null;
    return assembleManagedSections(this.defaultUserSpaceFor(path), sections)
      .content;
  }

  // The two managed sections a path carries, or null when the path is
  // not one we seed (<self>/.gitignore and <configDir>/plugins/.gitignore
  // are constants the plugin owns outright — nothing to negotiate, so
  // no ancestor to offer).
  private sectionsFor(path: string): ManagedSectionSet | null {
    if (path === this.rootGitignorePath) {
      return {
        invariants: {
          begin: beginMarker("invariants"),
          beginPattern: beginPattern("invariants"),
          version: { line: versionLine("invariants", this.pluginVersion), pattern: versionLinePattern() },
          end: INVARIANTS_END,
          body: ROOT_INVARIANTS_BODY,
        },
        final: {
          begin: beginMarker("final"),
          beginPattern: beginPattern("final"),
          version: { line: versionLine("final", this.pluginVersion), pattern: versionLinePattern() },
          end: FINAL_END,
          body: rootFinalBody(this.configDir),
        },
      };
    }
    if (path === this.configDirGitignorePath) {
      // Both sections since 2026-10-24 (owner, §3.1.1): the plugin-folder
      // allowlist on top (overridable from below), the data-protection
      // rules at the bottom (absolute).
      return {
        invariants: {
          begin: beginMarker("invariants"),
          beginPattern: beginPattern("invariants"),
          version: { line: versionLine("invariants", this.pluginVersion), pattern: versionLinePattern() },
          end: INVARIANTS_END,
          body: CONFIG_DIR_INVARIANTS_BODY,
        },
        final: {
          begin: beginMarker("final"),
          beginPattern: beginPattern("final"),
          version: { line: versionLine("final", this.pluginVersion), pattern: versionLinePattern() },
          end: FINAL_END,
          body: configDirFinalBody({ syncConfigDir: this.syncConfigDir() }),
        },
      };
    }
    return null;
  }

  // What a managed file contains BEFORE our sections go in, when it does
  // not exist yet — the recommended rules we offer in the user's own
  // zone. Empty for files that carry no such offer.
  //
  // ⚠️ MISSING is not EMPTY. A zero-length .gitignore is the user
  // saying "I do not want your recommendations"; it takes the ordinary
  // path, which adds our sections and nothing else (owner, 2026-09-26).
  private defaultUserSpaceFor(path: string): string {
    if (path === this.rootGitignorePath) return ROOT_RECOMMENDED_DEFAULTS;
    // <configDir>/.gitignore: none since 2026-10-24 — the allowlist that
    // was offered here is the file's `invariants` section now.
    return "";
  }

  private async noteSeedState(path: string, content: string): Promise<void> {
    const seed = this.seedFor(path);
    if (seed === null) return; // not a seeded file
    if (seed !== content) {
      await this.seeds.clear(path);
      return;
    }
    const bytes = new TextEncoder().encode(content);
    const sha = await calculateGitBlobSHA(
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
    );
    await this.seeds.set(path, sha);
  }

  // A third-party plugin's own .gitignore. Ownership mode 3: we touch
  // EXACTLY our `final` section and nothing else — every other line in
  // that file belongs to whoever wrote it.
  //
  // The section only exists to carry the syncConfigDir=OFF silencer
  // (§3.1.1), which arrives with its content in A-6. Until then the
  // desired state is "no section", and that is not a no-op: a file left
  // carrying our section by an earlier version gets it REMOVED, rather
  // than keeping an empty marked block around forever.
  private async enforceForeignPluginGitignore(path: string): Promise<void> {
    const stat = await this.vault.adapter.stat(path);
    if (!stat) return; // vanished between list and stat — pruned below
    const body = this.foreignPluginFinalBody();

    const content = await this.vault.adapter.read(path);
    // Two lines, recognised back as exactly two lines. See
    // applyForeignSilencer for why this file gets no section machinery.
    const fixed = applyForeignSilencer(
      content,
      {
        // Written WITHOUT a version (owner, 2026-10-25): the line only
        // exists while syncConfigDir is OFF, when <configDir> never
        // reaches the server — it is local, and a stamp is complexity for
        // nothing...
        line: foreignSilencerComment(null),
        // ...and recognised WITHOUT regard to version, so a pair an older
        // build stamped is still ours — kept when wanted, removed when not
        // (§5.11 — measured, not supposed).
        matches: (l) => parseForeignSilencer(l) !== null,
      },
      body !== null,
    );
    if (fixed === content) {
      return;
    }
    await this.write(path, fixed);
  }

  // Desired body of our section inside a FOREIGN plugin's .gitignore.
  // null = the section must not be there at all.
  private foreignPluginFinalBody(): string | null {
    return foreignPluginFinalBodyFor(this.syncConfigDir());
  }

  // Every write to a managed .gitignore goes through the crash-safe
  // protocol (DOT-FILES §3.1.3). These are not ordinary data files:
  // a truncated one DEFINES SCOPE. A cut-short root file loses the
  // user's `!` opt-ins, so paths silently leave sync; a cut-short
  // configDir file loses the kill-switch. Nothing is destroyed (Pass 2
  // does store.remove, not a delete), but the engine behaves
  // unpredictably until the next enforce() — and that class of risk has
  // no business being here for the sake of one call.
  //
  // In practice this always takes the rename strategy: atomicWriteFile's
  // modify-in-place fast path needs a TFile, and Obsidian does not index
  // dotfiles — the same blindness that makes a separate dot-space walk
  // necessary at all. So there is also no interaction with open editors.
  //
  // Recovery ordering is already right and must stay that way:
  // AtomicWriteRecovery.sweep (main.ts) runs before any sync operation,
  // hence before the first enforce(), so an interrupted write is settled
  // first (the backup goes back unless the new file matches its baseline;
  // chapter 6, §6.3) rather than read as "the user damaged the block".
  //
  // ⚠️ NOT the state file in .runtime/ — that one stays a plain write
  // on purpose (§3.1.2): an unreadable state file already reads as
  // empty, so atomicity buys nothing there.
  private async write(path: string, content: string): Promise<void> {
    refuseIfRetired();
    await this.ensureParentDir(path);
    const bytes = enc.encode(content);
    await atomicWriteFile(
      this.vault,
      path,
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
    );
    // The rules at this level just changed. Drop the matcher's parse of
    // it, or the isSyncable calls later in THIS same commit/drain answer
    // from what we replaced (gi.ts holds a level by mtime for 500 ms).
    const slash = path.lastIndexOf("/");
    this.gi.invalidate(slash <= 0 ? "" : path.substring(0, slash));
    this.onWritten?.(path);
  }

  private async ensureParentDir(filePath: string): Promise<void> {
    const slash = filePath.lastIndexOf("/");
    if (slash <= 0) return;
    const parent = filePath.substring(0, slash);
    if (await this.vault.adapter.exists(parent)) return;
    const parts = parent.split("/");
    let acc = "";
    for (const part of parts) {
      acc = acc === "" ? part : `${acc}/${part}`;
      if (!(await this.vault.adapter.exists(acc))) {
        await this.vault.adapter.mkdir(acc);
      }
    }
  }
}

// ── section splicing (DOT-FILES §3.1.3) ─────────────────────────────

// Where a section is allowed to live. In gitignore the POSITION of a
// line IS its strength (last-match-wins), so this is semantics, not
// layout: "top" means the user may override us below, "bottom" means
// nothing can.
export type SectionPlacement = "top" | "bottom";

export interface SectionMarkers {
  id: SectionId;
  begin: string;
  end: string;
  placement: SectionPlacement;
}

export const INVARIANTS_SECTION: SectionMarkers = {
  id: "invariants",
  begin: INVARIANTS_BEGIN,
  end: INVARIANTS_END,
  placement: "top",
};

export const FINAL_SECTION: SectionMarkers = {
  id: "final",
  begin: FINAL_BEGIN,
  end: FINAL_END,
  placement: "bottom",
};

const enc = new TextEncoder();
const dec = new TextDecoder();

// Trim the seam left by cutting, then guarantee exactly one trailing
// newline. Load-bearing for IDEMPOTENCE: without it every pass would
// add another blank line at the cut, and the file would never settle —
// and a file that never settles is a diff on every sync.
function normalizeBody(text: string): string {
  const trimmed = text.replace(/^\n+/, "").replace(/\n+$/, "");
  return trimmed === "" ? "" : `${trimmed}\n`;
}

// A section occupies WHOLE LINES, so cutting it must take its own line
// terminator with it. Without this the cut leaves a blank line behind at
// the seam — stable, but it means every removed section quietly donates
// an empty line to the user's file.
function dropLeadingNewline(text: string): string {
  if (text.startsWith("\r\n")) return text.slice(2);
  if (text.startsWith("\n")) return text.slice(1);
  return text;
}

// Why the section was not brought to canonical cleanly. The caller logs
// loudly and shows the user a notice: we will NOT guess where a damaged
// section ended, because the text below a marker is the user's.
export type SpliceAnomaly =
  | "orphan-repaired"
  | "orphan-unrepairable"
  | "multiple-pairs"
  // §3.1.5: a second copy of one of our rules, found in the user's own
  // space and deleted. Deliberate (presupposition 2) and therefore
  // reported — a silent deletion of someone's line is the defect class
  // §4.2 had to fix.
  | "duplicate-removed"
  // A newer build's root top block lacked `.*` or `.*/`, and the line
  // was put back at the top of that block (`line` names it); the rest of
  // the file was left alone, as for "yielded-to-newer".
  | "floor-restored"
  // The root file carries a NEWER stamp but no top block at all: not a
  // newer build's layout but a damaged file, so the stamp was not
  // trusted and the file was brought to this build's form (`version`
  // names the stamp).
  | "yield-refused"
  // §5.11: the file carries a section stamped by a NEWER plugin, so we
  // left the whole file alone. NOT a fault — the rule working — but it
  // is the one condition that makes this device's managed files differ
  // from canonical on purpose, and an investigation that cannot see it
  // starts from zero.
  | "yielded-to-newer";



// ⚰️ `extractSection` and `blockHasAllowLine` lived here until
// 2026-10-02, with `INVARIANTS_SECTION` / `FINAL_SECTION` /
// `SectionMarkers` / `SectionPlacement` as their only consumers. They
// read the "Sync plugins data.json" toggle OUT OF a managed section.
//
// ⚠️ The toggle did not disappear — it MOVED, and that is the thing to
// know here: it is a per-device SETTING now
// (`settings.pushPluginsDataJson`), materialised by `enforce()` into
// `<configDir>/plugins/.gitignore` (DOT-FILES D6a), which is one level
// ABOVE the plugin folders so a plugin's own `.gitignore` can still
// overrule it in either direction. Nothing reads the value back out of
// a block any more, which is why these helpers had tests and no
// callers — green paint over a path that had already been replaced.


// Where our BEGIN line of `kind` starts in `content`, whatever version
// wrote it, plus the exact line found — callers need its LENGTH, which
// is no longer a constant.
export function findBeginLine(
  content: string,
  kind: SectionId,
): { at: number; line: string } | null {
  const re = beginPattern(kind);
  let at = 0;
  for (const line of content.split("\n")) {
    const trimmed = line.replace(/\s+$/, "");
    if (re.test(trimmed)) return { at, line: trimmed };
    at += line.length + 1; // the newline split() consumed
  }
  return null;
}

// Returns the toggle state encoded in `blockContent`:
//   true  → block contains `!plugins/*/data.json` (allow / ON)
//   false → block contains `plugins/*/data.json` (block / OFF)
//   false → neither variant present (malformed; safe default)
//
// Caller passes the body returned by extractInvariantBlock, NOT
// the whole file — the toggle deliberately ignores any matching
// line outside our block (that's user territory).
export function blockHasAllowLine(blockContent: string): boolean {
  return /^!plugins\/\*\/data\.json[ \t]*$/m.test(blockContent);
}
