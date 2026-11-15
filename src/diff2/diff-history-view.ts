// Phase 7 §4.7 stage 7a.2 — the `diff2-history` view: a PER-FILE list of a
// file's versions (local unpushed push-queue batches + GitHub commits, merged
// by the 7a.0 data layer). List-only: plain "Loading…", click a row → 7a.3.
// NO filter / skeleton / infinite-scroll (those are 7b). One tab per file
// (per-file dup-guard, §4.2) — many DIFFERENT files can be open at once.
//
// Two template patterns are borrowed verbatim from diff-editor-view.ts (they
// solve the same ItemView hazards):
//   - a BOTH-READY gate: onOpen and setState arrive in an unguaranteed order (a
//     cold-restart restore often hits setState first), so a single `render()` is
//     called from both and no-ops until `contentEl` AND `state.path` exist;
//   - a TRANSIENT empty state: a split/move rebuilds the leaf with `{}` before the
//     real `{path}` lands, so `currentPath()` returns null then (the dup-guard
//     treats null as "no match").

import { holdEscapeWhileActive } from "../ui/esc-scope";
import { keepLeafFocus } from "../ui/keep-focus";
import { ItemView, WorkspaceLeaf, setIcon } from "obsidian";
import {
  historyIsoTimestamp,
  HISTORY_DELETED_MARK,
  historyRowWhoText,
  type HistoryCommitSource,
  type HistoryVersion,
  type QueueVersionSource,
} from "./history-versions";
import {
  HistoryList,
  historyProblemText,
  type HistoryListDeps,
  type HistoryListProblem,
} from "./history-list";
import { formatConflictTimestamp } from "./strip-conflict-suffix";

// The trash icon on a row whose version deleted the file; the hint says so.
// Inside the "who" span, after its text — the row is a two-ended flex line.
function addDeletedMark(row: HTMLElement): void {
  const who = row.querySelector<HTMLElement>(".diff2-history-who");
  if (!who) return;
  const mark = who.createEl("span", { cls: "diff2-history-deleted" });
  setIcon(mark, HISTORY_DELETED_MARK.icon);
  mark.setAttr("aria-label", HISTORY_DELETED_MARK.hint);
}

export const DIFF2_HISTORY_VIEW_TYPE = "diff2-history-view";

export interface DiffHistoryViewDeps {
  // Thunks return null when GitHub sync is not configured (sync2Manager absent) —
  // a restored history leaf on an unconfigured vault renders "not configured"
  // rather than throwing in the view factory.
  queue: () => QueueVersionSource | null;
  client: () => HistoryCommitSource | null;
  branch: () => string;
  localDeviceLabel: () => string;
  logger?: { info(message: string, o?: unknown): void; error?(message: string, o?: unknown): void };
  // §35 — token-expired gate for the GitHub history load: skip the network when
  // set (→ "TOKEN EXPIRED!" message), and latch the marker on a first-time 401.
  isTokenExpired?: () => boolean;
  noteAuthError?: (err: unknown) => void;
  // Wired in 7a.3 — open the clicked version in a diff2-editor (origin=history). toRight
  // (Ctrl/⌘): open to the right of this history window (see main.createEditorLeaf).
  openHistoryVersion: (
    path: string,
    version: HistoryVersion,
    toRight?: boolean,
  ) => void;
  // A version found, on opening, to be a DELETION of the file (a 404) — the row
  // reads "deleted in this version" from then on (owner, 2026-10-08).
  isVersionDeleted?: (path: string, id: string) => boolean;
  // TODO 63 — this tab closed: main.ts releases the History cache of every
  // file that no longer has a tab (the reconcile) and runs the sweep.
  onClosed?: (leaf: WorkspaceLeaf) => void;
  // TODO 63 step 5 — where the tab's whole list is kept (the History
  // cache's json); null → not kept.
  savedList?: () => HistoryListDeps["saved"];
}

interface HistoryViewState {
  path?: string;
  // Persisted selection (the last-viewed / about-to-open version) so returning to the tab —
  // or reopening it after a restart — restores the focus bar and keyboard position.
  selectedKey?: string;
}

// Stable per-version identity for persisting the selection across re-renders / reopen. `id` is
// a batchId (local) or a commit-sha (remote); `local` disambiguates the two id-spaces.
function versionKey(v: HistoryVersion): string {
  return `${v.local ? "L" : "R"}:${v.id}`;
}

// Rows to jump for PageUp / PageDown.
const HISTORY_PAGE = 10;

// Pure keyboard-nav resolver (obsidian-runtime-free → unit-testable). Maps a key + the current
// index + list length to the NEXT selected index (clamped), "open" ([Enter]), or null (a key we
// don't handle → let it pass through).
export function nextHistorySelection(
  key: string,
  current: number,
  len: number,
): number | "open" | null {
  if (len === 0) return null;
  const clamp = (n: number) => Math.max(0, Math.min(n, len - 1));
  switch (key) {
    case "ArrowDown": return clamp(current + 1);
    case "ArrowUp": return clamp(current - 1);
    case "Home": return 0;
    case "End": return len - 1;
    case "PageDown": return clamp(current + HISTORY_PAGE);
    case "PageUp": return clamp(current - HISTORY_PAGE);
    case "Enter": return "open";
    default: return null;
  }
}

// After a render, does the list take the keyboard? A full render (opening)
// does; a QUIET one (a sync refreshing open History tabs) did only if the
// list held the focus at that instant — a focus that had slipped for a
// moment was lost for good: pale cursor, dead arrows (owner, 2026-10-25).
// Now also whenever THIS tab is the active one; never otherwise, so a
// background refresh does not steal the keyboard.
export function historyTakesFocus(s: { quiet: boolean; hadFocus: boolean; active: boolean }): boolean {
  return !s.quiet || s.hadFocus || s.active;
}

// The pure per-file dup-guard (`findExistingHistoryLeaf`) lives in editor-tabs.ts
// (obsidian-runtime-free → unit-testable); main.ts uses it in openHistoryView.

// Row date in the standard "YYYY-MM-DD HH:MM:SS" (24-hour) form used everywhere else (the
// conflicts list, the detail-view title/labels) — via the SAME historyIsoTimestamp →
// formatConflictTimestamp derivation, so the list and the opened editor read identically.
function formatRowDate(ms: number): string {
  return formatConflictTimestamp(historyIsoTimestamp(ms));
}

export class DiffHistoryView extends ItemView {
  private readonly deps: DiffHistoryViewDeps;
  private state: HistoryViewState = {};
  // The list's loader (TODO 63 step 5), one per shown file. A load from a
  // loader that was replaced (a path change) or closed shows nothing.
  private list: HistoryList | null = null;
  // The next paint is the tab's first: it takes the focus and starts at the top.
  private firstPaint = true;
  // Keyboard-driven selection state (rebuilt each renderList; selectedKey persists).
  private versions: readonly HistoryVersion[] = [];
  private rows: HTMLElement[] = [];
  private listEl: HTMLElement | null = null;
  private selectedIndex = 0;
  private selectedKey: string | null = null;
  // The version LAST OPENED from this list (the "launch position"). Distinct from selectedKey:
  // you may navigate the list (v3 → v10) while the editor is open, but [←] must return the
  // cursor to the version you launched (v3), not wherever you roamed. Set on open.
  private launchedKey: string | null = null;

  constructor(leaf: WorkspaceLeaf, deps: DiffHistoryViewDeps) {
    super(leaf);
    this.deps = deps;
  }

  getViewType(): string {
    return DIFF2_HISTORY_VIEW_TYPE;
  }

  getIcon(): string {
    return "history";
  }

  getDisplayText(): string {
    // `state.path` is available synchronously from setState (no async entry like the
    // editor). Full path per the user. setState also writes it into the title inside
    // the tab, which Obsidian sets only once, before the state arrives.
    return this.state.path ? `History of ${this.state.path}` : "History";
  }

  // The path this leaf shows, or null when its state hasn't resolved yet (transient
  // empty getState on a split/move). Read by main.ts's per-file dup-guard.
  currentPath(): string | null {
    return this.state.path ?? null;
  }

  // Keep THIS leaf, detach any OTHER diff2-history leaf showing the same file — the
  // MOVE-not-clone rule (see render). Per-path: a leaf mid-rebuild (null path) never
  // matches, so a split's transient empty phase can't detach a live tab.
  private collapseSameFileDuplicates(path: string): void {
    for (const l of this.app.workspace
      .getLeavesOfType(DIFF2_HISTORY_VIEW_TYPE)
      .filter(
        (l) =>
          l !== this.leaf &&
          l.view instanceof DiffHistoryView &&
          l.view.currentPath() === path,
      )) {
      l.detach();
    }
  }

  getState(): Record<string, unknown> {
    return {
      path: this.state.path,
      selectedKey: this.selectedKey ?? undefined,
    } as unknown as Record<string, unknown>;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async setState(state: any, result: unknown): Promise<void> {
    this.state = (state ?? {}) as HistoryViewState;
    if (typeof this.state.selectedKey === "string") {
      this.selectedKey = this.state.selectedKey;
    }
    await super.setState(state, result as never);
    // The title INSIDE the tab (owner, 2026-10-30: with many tabs the tab's
    // own label is too narrow to read). Obsidian writes it ONCE, when the
    // view loads — before this state, so it said just "History" — and
    // afterwards refreshes only the tab label (checked in app.js 1.13.4:
    // ItemView.load → titleEl.setText; setViewState → leaf.updateHeader).
    const title = this.containerEl.querySelector(".view-header-title");
    if (title) title.textContent = this.getDisplayText();
    void this.render();
  }

  async onClose(): Promise<void> {
    this.list?.close(); // no more requests, never a json write after the reconcile
    this.list = null;
    this.deps.onClosed?.(this.leaf);
  }

  async onOpen(): Promise<void> {
    // Re-focus the list whenever this tab becomes active again — e.g. after opening a version
    // in the editor and clicking [←] back here. Without this the list keeps DOM focus nowhere,
    // so the selection cursor stays low-contrast AND the arrow keys do nothing. Also focus on
    // any mousedown in the body, so clicking ANYWHERE in the view (not just a row) activates
    // the keyboard cursor. registerEvent/registerDomEvent auto-clean on view close.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf === this.leaf) this.focusList();
      }),
    );
    // Esc must not throw the keyboard out to another tab, and after a move
    // (or the window's return from another program) the list gets the
    // focus again — as in every tab of ours (owner, 2026-10-25).
    holdEscapeWhileActive(this);
    // …and a click anywhere in the view (outside the rows) gives the list
    // the keyboard — after the browser's own focus move.
    keepLeafFocus(this, () => this.focusList());
    void this.render();
  }

  // Focus the list so the keyboard cursor is active. Queries the LIVE list element (not the
  // possibly-stale `this.listEl`, which a split/layout rebuild can detach) → we never focus a
  // dead node. Public so the reveal-on-[←] path (main.ts) can focus DETERMINISTICALLY: when the
  // editor closes in a DIFFERENT split, active-leaf-change doesn't reliably target this leaf.
  focusList(): void {
    const list =
      this.contentEl?.querySelector<HTMLElement>(".diff2-history-list") ?? this.listEl;
    list?.focus({ preventScroll: true });
  }

  // After every Sync (owner, 2026-10-08): the commits the sync just made or
  // brought show at once — only the TOP of the list is read (TODO 63 step 5).
  // QUIET — no "Loading…", the scroll position kept, and focus NOT taken: a
  // background sync must not pull the cursor out of the note the user is
  // typing in.
  refresh(): void {
    if (this.list && this.list.path === this.state.path) void this.list.top();
    else void this.render(true);
  }

  // Both-ready gate. Opening (or restoring) the tab reads the WHOLE list:
  // page 1 shown at once, the rest in the background; a restored tab shows
  // its saved list meanwhile (HistoryList). Local unpushed versions are
  // always shown, and a GitHub failure never hides them.
  private async render(quiet = false): Promise<void> {
    if (!this.contentEl || !this.state.path) return;
    const path = this.state.path;
    const container = this.contentEl;

    // Per-file uniqueness via MOVE, not clone — same as the diff-panel (read-only
    // list → no write-race, so we MOVE rather than refuse like the editor). A
    // drag-to-split / "Open in new window" spawns a 2nd leaf for the SAME file whose
    // render fires here once its `{path}` lands; THIS leaf is the drag target, so KEEP
    // it and detach any OTHER diff2-history leaf showing the same path → the tab MOVES
    // to where the user put it. Different files keep their own tabs (§4.2). Runs before
    // the load so a split collapses immediately.
    this.collapseSameFileDuplicates(path);

    // This file's list is already loaded or loading (onOpen and setState
    // both render): nothing to start.
    if (this.list && this.list.path === path) return;

    const queue = this.deps.queue();
    const client = this.deps.client();
    if (quiet && (!queue || !client)) return;
    this.list?.close();
    this.list = null;
    container.empty();
    container.addClass("diff2-history-view-root");
    if (!queue || !client) {
      container.createEl("div", {
        text: "GitHub sync is not configured — open Settings to set it up.",
        cls: "diff2-history-empty",
      });
      return;
    }
    container.createEl("div", { text: "Loading…", cls: "diff2-history-loading" });
    // A quiet render (after a Sync) builds the list without taking the
    // focus from the note the user is typing in.
    this.firstPaint = !quiet;
    const list: HistoryList = new HistoryList({
      path,
      queue,
      client,
      branch: this.deps.branch,
      deviceLabel: this.deps.localDeviceLabel,
      isTokenExpired: this.deps.isTokenExpired,
      noteAuthError: this.deps.noteAuthError,
      saved: this.deps.savedList?.() ?? null,
      logger: this.deps.logger,
      show: (versions, problem) => this.paint(list, path, versions, problem),
    });
    this.list = list;
    await list.full();
  }

  // Show what the list loaded. A tab moved to another window is detached
  // from the page for a moment; it is NOT skipped (owner, 2026-10-25:
  // "Loading…" then stayed for good). Rendering into a tab that was really
  // closed costs nothing.
  private paint(
    list: HistoryList,
    path: string,
    versions: HistoryVersion[],
    problem: HistoryListProblem,
  ): void {
    if (this.list !== list) return; // replaced or closed
    const container = this.contentEl;
    const first = this.firstPaint;
    this.firstPaint = false;
    const hadFocus = container.contains(container.ownerDocument.activeElement);
    const scrollTop = container.scrollTop;
    this.renderList(
      container,
      path,
      versions,
      problem,
      historyTakesFocus({ quiet: !first, hadFocus, active: this.app.workspace.activeLeaf === this.leaf }),
    );
    if (!first) container.scrollTop = scrollTop;
  }

  private renderList(
    container: HTMLElement,
    path: string,
    versions: readonly HistoryVersion[],
    problem: HistoryListProblem,
    takeFocus = true,
  ): void {
    container.empty();
    if (problem) {
      container.createEl("div", { text: historyProblemText(problem), cls: "diff2-history-error" });
    }
    // Keyboard-driven list: the container owns focus; rows carry a persistent selection bar.
    // An EMPTY list is focusable too, so Ctrl/Cmd+R reads it again (a tab
    // opened offline with no local versions).
    const list = container.createEl("div", { cls: "diff2-history-list" });
    list.tabIndex = 0; // focusable → arrows / Home / End / PgUp / PgDn / Enter / Ctrl+R
    list.addEventListener("keydown", (e) => this.onKeyDown(e, path));
    this.listEl = list;
    this.rows = [];
    this.versions = versions;
    if (versions.length === 0) {
      list.createEl("div", {
        text: problem?.kind === "local-only" ? "No local history for this file." : "No history for this file.",
        cls: "diff2-history-empty",
      });
      if (takeFocus) list.focus({ preventScroll: true });
      return;
    }
    const restored = this.selectedKey
      ? versions.findIndex((v) => versionKey(v) === this.selectedKey)
      : -1;
    this.selectedIndex = restored >= 0 ? restored : 0;
    this.selectedKey = versionKey(versions[this.selectedIndex]);

    versions.forEach((v, i) => {
      const row = list.createEl("div", { cls: "diff2-history-row" });
      row.dataset.local = String(v.local);
      row.createEl("span", { text: formatRowDate(v.date), cls: "diff2-history-date" });
      row.createEl("span", {
        text: historyRowWhoText(v),
        cls: "diff2-history-who",
      });
      if (this.deps.isVersionDeleted?.(path, v.id)) addDeletedMark(row);
      // Click both SELECTS (shows the bar) and OPENS. Ctrl+Click → open to the right.
      row.addEventListener("click", (e) => {
        this.select(i);
        this.openSelected(path, e.ctrlKey);
      });
      // macOS turns Ctrl+Click into a system secondary-click → it arrives as `contextmenu`, not
      // `click`. Treat a Ctrl one as open-to-the-right so Ctrl+Click works on Mac too (matching
      // Ctrl+Enter); a plain right-click is left untouched.
      row.addEventListener("contextmenu", (e) => {
        if (e.ctrlKey) {
          e.preventDefault();
          this.select(i);
          this.openSelected(path, true);
        }
      });
      this.rows.push(row);
    });
    this.applySelection();
    // Focus the list so the arrows work the instant the tab is shown / returned to.
    if (takeFocus) list.focus({ preventScroll: true });
  }

  // A version of `path` just turned out to be a deletion: re-label its row in place
  // (no reload — the list and the selection stay).
  refreshDeletedMarks(path: string): void {
    if (this.currentPath() !== path) return;
    this.versions.forEach((v, i) => {
      const row = this.rows[i];
      if (!row || row.querySelector(".diff2-history-deleted")) return;
      if (this.deps.isVersionDeleted?.(path, v.id)) addDeletedMark(row);
    });
  }

  // Paint the selection bar on the selected row and reveal it.
  private applySelection(): void {
    this.rows.forEach((r, i) =>
      r.classList.toggle("diff2-history-row-selected", i === this.selectedIndex),
    );
    this.rows[this.selectedIndex]?.scrollIntoView({ block: "nearest" });
  }

  // Move the selection (clamped), remember it (persists across re-render / reopen).
  private select(i: number): void {
    if (this.versions.length === 0) return;
    this.selectedIndex = Math.max(0, Math.min(i, this.versions.length - 1));
    this.selectedKey = versionKey(this.versions[this.selectedIndex]);
    this.applySelection();
  }

  private openSelected(path: string, toRight = false): void {
    const v = this.versions[this.selectedIndex];
    if (!v) return;
    this.launchedKey = versionKey(v); // remember the launch position for [←] return
    this.deps.openHistoryVersion(path, v, toRight);
  }

  // On [←] back-nav: return the cursor to the version we LAUNCHED (not wherever the list was
  // navigated to since), scroll it into view, and take keyboard focus. Public — called from
  // main.ts's reveal path. Falls back to focus-only if the launch version is gone.
  restoreLaunchedSelection(): void {
    if (this.launchedKey) {
      const i = this.versions.findIndex((v) => versionKey(v) === this.launchedKey);
      if (i >= 0) {
        this.selectedIndex = i;
        this.selectedKey = this.launchedKey;
        this.applySelection(); // scrolls the launched row into view
      }
    }
    this.focusList();
  }

  private onKeyDown(e: KeyboardEvent, path: string): void {
    // Ctrl/Cmd+R — read the WHOLE list again (TODO 63 step 5: "fetch the
    // new data from the repo before a search when there was no Sync").
    // Bound to the LIST element, as in the Diff Panel, not a global hotkey.
    if ((e.ctrlKey || e.metaKey) && (e.key === "r" || e.key === "R")) {
      e.preventDefault();
      void this.list?.full();
      return;
    }
    const r = nextHistorySelection(e.key, this.selectedIndex, this.versions.length);
    if (r === null) return;
    e.preventDefault();
    if (r === "open") this.openSelected(path, e.ctrlKey); // Ctrl+Enter → right
    else this.select(r);
  }
}
