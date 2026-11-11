// Diff-Panel — the singleton list view (S6 of the panel/editor split,
// docs/tasks/SPLIT-PANEL-EDITOR-FEASIBILITY.md §12).
//
// Since S2–S5 the DETAIL engine (DiffPaneOwner, recovery, toolbar, `[←]` commit)
// lives in `DiffDetailController`, driven by the multi-tab `DiffEditorView`. The
// panel no longer hosts detail mode at all — a conflicts-list row-click opens a
// dedicated `diff2-editor-view` tab (behind the open-guard). So this view is now a
// PURE list: sub-tabs (Conflicts / Deleted), the conflicts list, the ConflictAnalyzer
// subscription, the singleton guard, and the `[←]` back-nav target (applyBackNav).
// S6 deleted the dead detail code (controller, the DiffDetailHost callbacks, the
// Mod+F search hook, the ESC scope, the dynamic-title flip) that the slim-down made
// unreachable.
//
// View-type STRING stays `diff2-edit-view` (stable so saved panel leaves resolve);
// the class is `DiffPanelView`.
//
// Future phases: Phase 9b — Deleted-mode UI; Phase 7/8 — History/Compare (via the
// editor + their own entry points, not a panel sub-tab — R-A).
//
// Canonical specs:
//   - docs/DIFF2_IMPLEMENTATION_PLAN.md §R2.2 (conflicts list), §R2.7.5 (default tab)
//   - docs/tasks/SPLIT-PANEL-EDITOR-FEASIBILITY.md §12 (the split), R-A/R-D (panel/[←])

import type { LineDiffPart } from "../worker/types";
import type { DiffEditorSituation } from "../settings/diff-editor-defaults";
import { ItemView, type Vault, WorkspaceLeaf } from "obsidian";
import { holdEscapeWhileActive } from "../ui/esc-scope";
import { keepLeafFocus } from "../ui/keep-focus";
import type { ConflictAnalyzer } from "../sync2/conflict-analyzer";
import type ConflictStoreV2 from "../sync2/conflict-store-v2";
import {
  conflictKey,
  nextSurvivingKey,
  renderConflictsList,
  type ConflictRowRef,
} from "./conflicts-list";
import { nextHistorySelection } from "./diff-history-view";
import { DiffEditSubTab } from "./events";
import type Logger from "../logger";
import {
  assembleResult,
  findAllConflicts,
  keepLiveEntries,
  mergeDotSpaceFindings,
  type ConflictEntry,
} from "./synthetic-detector";
import type { BackNav, DiffEditorOrigin } from "./editor-tabs";
import type { HistoryVersion } from "./history-versions";
import { isConflictPair } from "../sync2/conflict-siblings";
import { isDotPath } from "../sync2/change-detector";
import { ConflictResolvedModal } from "./recovery-dialog";

export const DIFF2_PANEL_VIEW_TYPE = "diff2-panel-view";

// The dependency object both diff2 hosts (this panel + the editor) take. Most fields
// are consumed by the editor's DiffDetailController; the panel itself uses only vault,
// conflictStore, conflictAnalyzer, and openEditor.
export interface DiffEditViewDeps {
  vault: Vault;
  conflictStore: ConflictStoreV2;
  // One of the three UI refresh points (onload / panel open / editor
  // close): the panel calls this on open so the list reflects the disk
  // even between drains (a conflict resolved by hand, a copy deleted in
  // the file explorer, …). READ-ONLY since 2026-10-11 (owner):
  // conflicts.json is the drain's ledger and only the drain writes it.
  // main.ts binds this to a counter refresh + closing editor tabs whose
  // copy is gone.
  reconcileConflicts?: () => Promise<void>;
  // The conflict model's per-copy verdict (owner, 2026-10-12): the copy is
  // gone or byte-equal to its base. Used before a diff editor mounts.
  isCopyResolved?: (basePath: string, copyPath: string) => Promise<boolean>;
  // The hash the conflict model uses (production: the worker's).
  computeSha?: (bytes: ArrayBuffer) => Promise<string>;
  // Back to the Diff Panel after a focused editor closes (owner,
  // 2026-10-12: the user must land in the panel again).
  showDiffPanel?: () => void;
  // DOT-FILES §4.3 — the SLOW half of the conflicts list: siblings that
  // live in permitted dot-space, which Obsidian's index cannot see.
  // Injected as a thunk so the panel never has to know about configDir
  // or the settings toggle; main.ts binds it. Optional: without it the
  // panel simply shows the fast half, which is the pre-Крок-C list.
  // `clean` (panel open, Ctrl/Cmd+R): the slow pass is the synthetic-copy
  // cleanup (sync2), which removes copies with nothing left to say and
  // returns the rest — one walk, not two (owner, 2026-10-12).
  scanDotSpaceConflicts?: (clean: boolean) => Promise<ConflictEntry[]>;
  conflictAnalyzer: ConflictAnalyzer;
  // Snapshot store passed to atomicWriteFile so the post-write
  // recordSync step lines up with the snapshot's expectations.
  // Optional in test fixtures; required in production for
  // crash-safety per PSEUDO-MERGE-MODE.md §9.3 5-step protocol.
  // Local device label for the top-marker / "Keep all local
  // (<label>)" button text. Falls back to "local" when undefined.
  localDeviceLabel?: () => string;
  // §2.2.14 — read-only (the inverse of Settings' "Editor mode") for the situation the editor
  // was opened in; read at view open. Optional (test fixtures omit it → editable).
  touchOnly?: (situation: DiffEditorSituation) => boolean;
  // Diff highlight granularity for the situation: true → word-level. Read at open.
  diffWordLevel?: (situation: DiffEditorSituation) => boolean;
  // DIFF-EDITOR-V2.md §2.1.1 — the line comparison off the main thread (the
  // CPU worker): null = gave up (over three minutes); rejects with CancelledError
  // when `signal` aborts. Optional (test fixtures omit it → compared inline,
  // within the same limits).
  diffLines?: (base: string, sibling: string, signal?: AbortSignal) => Promise<LineDiffPart[] | null>;
  // §2.2.15 Auto-focus for the situation (scroll to the first remaining difference on each
  // resolve). Read at open; toggled per-session in the toolbar.
  autoFocus?: (situation: DiffEditorSituation) => boolean;
  // Plugin logger — the §5.0.e one-side-silent exit logs here instead of
  // nagging the user with a Notice (no-op when logging is disabled). Optional
  // in test fixtures.
  logger?: Logger;
  // S4 — open a dedicated `diff2-editor-view` tab for a conflict (behind the
  // open-guard). The panel routes a conflicts-list row-click here. Optional so test
  // fixtures / the editor host (which never lists) can omit it.
  openEditor?: (entry: ConflictEntry, toRight?: boolean) => void;
  // S5 — the editor host calls this on a committed `[←]` so the host (main.ts) can
  // navigate back: reveal the singleton panel + scroll to the base group (R-D). origin
  // routes the destination; anchorPath = base for a conflict.
  onEditorCommitted?: (origin: DiffEditorOrigin, anchorPath: string) => void;
  // The editor's [←] removed this conflict copy (owner, 2026-10-18): main.ts
  // has every open panel drop its row at once, before the editor tab closes.
  onCopyRemoved?: (siblingPath: string) => void;
  // 7a.3 (History) — fetch a version's RAW bytes (commit-sha → getContentsAtRef; local
  // batchId → queue.readFile). Called LAZILY by the controller's fresh path only (a
  // resume reads snapshots). Lives in main.ts (has client + queue). Optional (conflict-
  // only hosts / test fixtures omit it).
  // `deleted`: the file is ABSENT in that version (its commit deleted it) — the
  // bytes are then empty and the session records it (owner, 2026-10-08).
  fetchHistoryVersionBytes?: (
    path: string,
    version: HistoryVersion,
  ) => Promise<{ bytes: ArrayBuffer; deleted: boolean }>;
  // Park a file's current bytes in the Deleted bin before History deletes it
  // (best-effort). Optional for test fixtures.
  captureForDelete?: (path: string) => Promise<void>;
  // After a History save wrote `path` (main.ts restores the root .gitignore's
  // managed blocks at once — owner, 2026-10-08). Optional for test fixtures.
  afterHistoryWrite?: (path: string) => Promise<void>;
}

// Which sub-tab is active. (The pre-split list↔detail state machine is gone — the
// panel is list-only; detail lives in `DiffEditorView`.)
interface PanelViewState {
  tab: DiffEditSubTab;
}

function initialState(): PanelViewState {
  // R2.7.5 — default sub-tab is always Conflicts (deterministic UX regardless of
  // pending-count). Even when N === 0 the conflicts tab opens; user switches to Deleted.
  return { tab: "conflicts" };
}

export class DiffPanelView extends ItemView {
  private viewState: PanelViewState = initialState();
  private readonly deps: DiffEditViewDeps;
  // Unsubscribe handle from ConflictAnalyzer.subscribe — set on open, called on close.
  private unsubscribeCounter: (() => void) | null = null;
  // Keyboard-driven conflict-list selection (mirrors the history view). The nav walks the FLAT
  // ref list (file-name group headers aren't refs → skipped). selectedKey persists across
  // re-renders + tab-return so [←] back lands you on the row you opened.
  private conflictRefs: ConflictRowRef[] = [];
  // The list the panel RENDERS, kept in memory and refreshed
  // asynchronously (DOT-FILES §4.3: "async/eventual"). render() stays
  // synchronous and paints whatever is here right now; a refresh that
  // finds more — the dot-space branch especially, which costs a real
  // walk — tops this up and repaints.
  //
  // ⚠️ Synthetic findings live HERE and NOWHERE ELSE (§4.3.1 п.3).
  // conflicts.json holds only what the engine created; scan results are
  // view state, and a future dot-branch must not be tempted to cache
  // them to disk.
  private conflictEntries: ConflictEntry[] = [];
  // Set while a refresh is in flight, so repeated triggers coalesce
  // instead of stacking walks.
  private refreshing = false;
  private refreshAgain = false;
  // A refresh asked to clean up synthetic copies (open, Ctrl/Cmd+R); survives coalescing.
  private cleanPending = false;
  private conflictSelectedIndex = 0;
  private conflictSelectedKey: string | null = null;
  // The conflict LAST OPENED from this list (the "launch position"). [←] returns the cursor
  // here even if the list was navigated elsewhere while the editor was open. See the history view.
  private conflictLaunchedKey: string | null = null;
  // The list's order when that conflict was launched: if [←] finds it gone,
  // the cursor goes to the next one after it (owner, 2026-10-18).
  private conflictLaunchedOrder: string[] = [];
  private conflictListEl: HTMLElement | null = null;

  constructor(leaf: WorkspaceLeaf, deps: DiffEditViewDeps) {
    super(leaf);
    this.deps = deps;
  }

  getViewType(): string {
    return DIFF2_PANEL_VIEW_TYPE;
  }

  getDisplayText(): string {
    // Static (S6 — the dynamic detail-title flip + refreshHeader hack are gone; the
    // file title lives on the editor tab now). "Diff Panel", not "Conflict Panel" —
    // Conflicts is only one of its roles (Deleted sub-tab too).
    return "Diff Panel";
  }

  getIcon(): string {
    return "git-merge";
  }

  async onOpen(): Promise<void> {
    // Singleton via MOVE, not clone (R-A): exactly ONE diff-panel — the editor's `[←]`
    // reveals "the" panel, so a second would make back-nav ambiguous. Obsidian's
    // drag-to-split / "Open in new window" spawns a 2nd leaf whose onOpen fires HERE.
    // THIS leaf is the just-opened one (the drag target), so KEEP it and detach any
    // older panel(s) — the panel MOVES to where the user put it instead of snapping back.
    // Using `this.leaf` (not getLeavesOfType ORDER) means no tree-traversal assumption →
    // correct for both in-window split and popout. The collapse-on-open holds the
    // invariant (any open → exactly one panel), so only one is ever persisted; the old
    // "two onOpens race to zero panels" case is thus unreachable (no layout-ready dedup
    // needed), and even if it somehow occurred it's recoverable by reopening.
    for (const l of this.app.workspace
      .getLeavesOfType(DIFF2_PANEL_VIEW_TYPE)
      .filter((l) => l !== this.leaf)) {
      l.detach();
    }

    // UI refresh point 2 of 3: opening the panel re-reads the CURRENT
    // vault reality before the first render (read-only — conflicts.json
    // is the drain's) — fire-and-forget so a slow scan never blocks the
    // view mount; the counter subscription below repaints when it lands.
    void this.deps.reconcileConflicts?.();

    // ConflictAnalyzer notifies on any sibling-event vault change → re-render the list.
    // Deferred to a microtask so multiple rapid changes collapse into one re-render.
    this.unsubscribeCounter = this.deps.conflictAnalyzer.subscribe(() => {
      queueMicrotask(() => void this.refreshConflicts());
    });

    // Re-focus the conflict list when this tab becomes active again (e.g. after opening an
    // entry in the editor and clicking [←] back), so the cursor returns to high-contrast AND
    // the arrow keys work. Also on any mousedown in the body → clicking anywhere activates it.
    // No-ops on the Deleted tab (conflictListEl is null there). Same fix as the history view.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf === this.leaf) this.onActivated();
      }),
    );
    // Esc must not throw the focus out to another tab (owner, 2026-10-25):
    // Obsidian's own Esc does that for a view that is not "navigation" —
    // swallowed while this tab is active, as in the diff-editor (TODO #8).
    holdEscapeWhileActive(this);
    keepLeafFocus(this, () => this.focusConflictList());

    this.viewState = initialState();
    this.render();
    void this.refreshConflicts({ clean: true });
  }

  // Rebuild the conflict list. Paints the cheap half immediately
  // (tracked from the store, synthetic from Obsidian's index), so the
  // panel is never blank while a slower pass runs.
  //
  // Re-entrant-safe by coalescing rather than queueing: a second
  // trigger during a running refresh sets a flag and the current run
  // repeats once at the end. Stacking them would let a few impatient
  // refreshes queue several walks.
  // Existence pass over the list ALREADY in memory. Deliberately not a
  // re-scan: §4.3.1 п.4 makes disappearance the trivial half, and the
  // expensive half (the dot-space walk) has nothing to say about a file
  // that is gone.
  // Returns whether anything went, and does NOT render: it has two
  // callers now and they want different things — one repaints for the
  // fast-path feel, the other is about to repaint anyway.
  private async pruneVanishedEntries(): Promise<boolean> {
    if (this.conflictEntries.length === 0) return false;
    const alive: ConflictEntry[] = [];
    for (const e of this.conflictEntries) {
      if (await this.deps.vault.adapter.exists(e.siblingPath)) alive.push(e);
    }
    if (alive.length === this.conflictEntries.length) return false;
    this.conflictEntries = alive;
    return true;
  }

  // A copy the editor's [←] just removed (owner, 2026-10-18): its row goes
  // from the list NOW, without reading the disk, so the panel never shows
  // it again. The next refresh from disk confirms it. Only this one case —
  // any other change reaches the list through a refresh.
  forgetCopy(siblingPath: string): void {
    const kept = this.conflictEntries.filter((e) => e.siblingPath !== siblingPath);
    if (kept.length === this.conflictEntries.length) return;
    this.conflictEntries = kept;
    this.render();
  }

  // Every time this tab gets the focus it works as Ctrl/Cmd+R (owner,
  // 2026-10-12): the files it shows are re-read — new conflicts of any kind
  // appear, resolved or vanished ones go, also in dot-folders where Obsidian
  // sends no events. Back from a diff editor included.
  onActivated(): void {
    this.focusConflictList();
    void this.refreshConflicts({ clean: true });
  }

  async refreshConflicts(opts: { clean?: boolean } = {}): Promise<void> {
    if (opts.clean) {
      this.cleanPending = true;
      // A full refresh re-reads the disk; the badge and the status bar
      // follow (a tracked copy edited in a dot-folder sends no event).
      this.deps.conflictAnalyzer?.invalidate();
    }
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.refreshAgain = false;
        const clean = this.cleanPending;
        this.cleanPending = false;
        // Cheapest first (§4.3.1 п.4): drop rows whose sibling file is
        // already gone, straight off the list we are holding. No walk,
        // no store read — so a conflict the user just resolved leaves
        // the panel immediately instead of lingering until the slow
        // half finishes.
        if (await this.pruneVanishedEntries()) this.render();
        const { entries } = await findAllConflicts(
          this.deps.vault,
          this.deps.conflictStore,
        );
        // The fast half never sees dot-paths (Obsidian's index hides them),
        // so a dot-space row the panel already shows is CARRIED over until
        // the scan below speaks (owner, 2026-10-18 — replacing the list
        // without it made that row vanish and come back on every refresh).
        // keepLiveEntries below still drops it if its copy is gone or equal
        // to its base.
        const fast = new Set(entries.map((e) => e.siblingPath));
        const carried = this.conflictEntries.filter(
          (e) => e.kind === "synthetic" && isDotPath(e.siblingPath) && !fast.has(e.siblingPath),
        );
        // Only LIVE copies (the conflict model, owner 2026-10-12): one the
        // user made equal to its base, or a duplicate, leaves the list at
        // once; the drain removes the file on the next sync.
        this.conflictEntries = await keepLiveEntries(
          this.deps.vault,
          this.deps.conflictStore,
          carried.length > 0 ? assembleResult([...entries, ...carried]).entries : entries,
          this.deps.computeSha,
        );
        this.render();

        // Then the expensive half. The user sees the fast list first and
        // the dot-space findings arrive a moment later — explicitly
        // accepted (§4.3): open the panel, see 10 rows, then 11. The
        // alternative is blocking the view on a directory walk.
        const fromDotSpace = await this.deps.scanDotSpaceConflicts?.(clean);
        if (fromDotSpace) {
          // The scan has the last word on the dot-space rows: a carried row
          // it no longer finds (out of scope now, say) goes.
          const found = new Set(fromDotSpace.map((e) => e.siblingPath));
          const dropped = new Set(
            carried.filter((e) => !found.has(e.siblingPath)).map((e) => e.siblingPath),
          );
          const kept = this.conflictEntries.filter((e) => !dropped.has(e.siblingPath));
          const merged = mergeDotSpaceFindings(kept, fromDotSpace);
          if (merged.added > 0) {
            this.conflictEntries = await keepLiveEntries(
              this.deps.vault,
              this.deps.conflictStore,
              merged.entries,
              this.deps.computeSha,
            );
            this.render();
          } else if (kept.length !== this.conflictEntries.length) {
            this.conflictEntries = kept;
            this.render();
          }
        }
      } while (this.refreshAgain);
    } finally {
      this.refreshing = false;
    }
  }

  async onClose(): Promise<void> {
    if (this.unsubscribeCounter) {
      this.unsubscribeCounter();
      this.unsubscribeCounter = null;
    }
  }

  // S5 — execute a back-nav the editor host produced via planBackNav: switch to the
  // sub-tab, re-render the (now-fresher) list, and scroll to the resolved base group.
  // Only PANEL back-navs reach the panel; a history back-nav is routed to the
  // diff2-history view by the caller (7a.1 narrowing — the panel never renders it).
  async applyBackNav(nav: Extract<BackNav, { kind: "panel" }>): Promise<void> {
    this.viewState = { tab: nav.tab };
    // ⚠️ Prune BEFORE repainting. This used to render straight from the
    // in-memory list, so a conflict the user had just resolved came back
    // on screen — a row that did nothing when clicked, because the file
    // behind it was gone (field report 2026-09-28).
    //
    // It did not bite for ordinary files: ConflictWatcher hears
    // `vault.on('delete')` and drives a refresh. It bites for DOT-paths —
    // `.gitignore` and its sibling — because Obsidian's indexer hides any
    // path with a dotted segment, so that event never fires at all. The
    // `[←]` return is the one moment we KNOW something may have gone, so
    // it is where the check belongs.
    //
    // The cheap half only: one `exists` per row, no walk. The expensive
    // dot-space scan has nothing to say about a file that is gone, and
    // running it here would cost seconds on Android for no answer.
    await this.pruneVanishedEntries();
    this.render();
    if (nav.scrollToBase) this.scrollToBase(nav.scrollToBase);
  }

  // Scroll the conflicts list to a base group's first row. Deferred past layout: the
  // panel was just revealed / re-rendered, so its geometry isn't measured yet and a
  // synchronous scrollIntoView would no-op or mis-target (same reason the editor's
  // auto-focus and focus-on-reveal defer). rAF also lets the ConflictAnalyzer re-render
  // settle first, so the scroll targets the final DOM. `row?.` covers "the base group is
  // already gone" — the last-sibling-resolved path (planBackNav passed null, but a
  // racing re-render can drop the row too) falls out as a no-op.
  private scrollToBase(basePath: string): void {
    requestAnimationFrame(() => {
      const row = this.contentEl.querySelector<HTMLElement>(
        `.diff2-conflicts-row[data-base-path="${CSS.escape(basePath)}"]`,
      );
      row?.scrollIntoView({ block: "center" });
    });
  }

  // ── render dispatch ───────────────────────────────────────────────

  private render(): void {
    const container = this.contentEl;
    container.empty();
    container.addClass("diff2-edit-view-root");
    this.renderHeader(container, this.viewState.tab);
    this.renderListBody(container, this.viewState.tab);
  }

  private renderHeader(parent: HTMLElement, activeTab: DiffEditSubTab): void {
    const header = parent.createDiv({ cls: "diff2-view-header" });
    const tabs: { id: DiffEditSubTab; label: string }[] = [
      { id: "conflicts", label: "Conflicts" },
      { id: "deleted", label: "Deleted" },
    ];
    for (const t of tabs) {
      const tabEl = header.createDiv({
        cls:
          `diff2-tab diff2-tab-${t.id}` +
          (t.id === activeTab ? " diff2-tab-active" : ""),
        text: t.label,
      });
      tabEl.style.cursor = "pointer";
      tabEl.addEventListener("click", () => {
        if (this.viewState.tab !== t.id) {
          this.viewState = { tab: t.id };
          this.render();
        }
      });
    }
  }

  private renderListBody(parent: HTMLElement, tab: DiffEditSubTab): void {
    const body = parent.createDiv({ cls: "diff2-view-body" });

    if (tab === "conflicts") {
      const { entries } = assembleResult(this.conflictEntries);
      const shownBefore = (this.conflictRefs ?? []).map((r) => conflictKey(r.entry));
      this.conflictRefs = renderConflictsList(
        body,
        entries,
        {
          // A row-click SELECTS (shows the cursor) then opens a dedicated diff2-editor tab
          // (behind the open-guard in main). Production always wires openEditor via diffViewDeps.
          onEntryClick: (entry, toRight) => {
            const key = conflictKey(entry);
            // applyConflictSelection highlights BY INDEX, so update the index too — not just the
            // key — or the cursor stays on the previously-selected row (bug: click 2nd conflict,
            // cursor stuck on the 1st). [←] restore already sets the index; the click path missed it.
            const i = this.conflictRefs.findIndex((r) => conflictKey(r.entry) === key);
            if (i >= 0) this.conflictSelectedIndex = i;
            this.conflictSelectedKey = key;
            this.conflictLaunchedKey = key; // launch position for [←]
            this.conflictLaunchedOrder = this.conflictRefs.map((r) => conflictKey(r.entry));
            this.applyConflictSelection();
            void this.launchEntry(entry, toRight);
          },
        },
        this.conflictSelectedKey,
      );
      // Keyboard-driven, header-skipping (nav walks conflictRefs, not the DOM). Restore the
      // selected index from the persisted key; a selected row that left the list hands
      // the cursor to the next one after it (owner, 2026-10-18); default to the first row.
      const shownNow = this.conflictRefs.map((r) => conflictKey(r.entry));
      let restored = this.conflictSelectedKey ? shownNow.indexOf(this.conflictSelectedKey) : -1;
      if (restored < 0 && this.conflictSelectedKey) {
        const next = nextSurvivingKey(shownBefore, this.conflictSelectedKey, shownNow);
        restored = next === null ? -1 : shownNow.indexOf(next);
      }
      this.conflictSelectedIndex = restored >= 0 ? restored : 0;
      if (this.conflictRefs.length > 0) {
        this.conflictSelectedKey = conflictKey(
          this.conflictRefs[this.conflictSelectedIndex].entry,
        );
      }
      this.conflictListEl = body;
      body.tabIndex = 0; // focusable → arrows / Home / End / PgUp / PgDn / Enter
      this.applyConflictSelection();
      // Plain listener on the per-render body → GC'd with the element (no Component-list growth).
      body.addEventListener("keydown", (e) => this.onConflictKeyDown(e));
      body.focus({ preventScroll: true });
      return;
    }
    // Not the conflicts tab → no conflict list to keyboard-drive.
    this.conflictListEl = null;
    this.conflictRefs = [];

    // tab === "deleted" — Phase 9b placeholder.
    body.createEl("p", {
      cls: "diff2-deleted-placeholder",
      text:
        "Viewing deleted files is not available yet.",
    });
  }

  // Focus the conflict list so the keyboard cursor is active. Queries the LIVE list element
  // (not the possibly-stale `this.conflictListEl`, which a split/layout rebuild can detach).
  // Public so the `[←]` back-nav (main.ts) can focus DETERMINISTICALLY — active-leaf-change
  // alone leaves it unfocused when the editor closes in a DIFFERENT split. No-op on the
  // Deleted tab (no conflict list rendered).
  focusConflictList(): void {
    const list =
      this.contentEl?.querySelector<HTMLElement>(".diff2-conflicts-list") ??
      this.conflictListEl;
    list?.focus({ preventScroll: true });
  }

  // Paint the selection cursor on the selected conflict row and reveal it.
  private applyConflictSelection(): void {
    this.conflictRefs.forEach((r, i) =>
      r.row.classList.toggle(
        "diff2-conflicts-row-selected",
        i === this.conflictSelectedIndex,
      ),
    );
    this.conflictRefs[this.conflictSelectedIndex]?.row.scrollIntoView({
      block: "nearest",
    });
  }

  private selectConflict(i: number): void {
    if (this.conflictRefs.length === 0) return;
    this.conflictSelectedIndex = Math.max(
      0,
      Math.min(i, this.conflictRefs.length - 1),
    );
    this.conflictSelectedKey = conflictKey(
      this.conflictRefs[this.conflictSelectedIndex].entry,
    );
    this.applyConflictSelection();
  }

  private openSelectedConflict(toRight = false): void {
    const ref = this.conflictRefs[this.conflictSelectedIndex];
    if (!ref) return;
    this.conflictSelectedKey = conflictKey(ref.entry);
    this.conflictLaunchedKey = this.conflictSelectedKey; // launch position for [←]
    this.conflictLaunchedOrder = this.conflictRefs.map((r) => conflictKey(r.entry));
    void this.launchEntry(ref.entry, toRight);
  }

  // Open a row's conflict — but first ask the disk, here in the panel (owner,
  // 2026-10-12): a conflict already resolved (its copy gone, or identical to
  // its file — e.g. removed outside Obsidian) does not open an editor tab at
  // all. Opening one first blanked the panel and only then said "resolved".
  // The window shows over the panel as it is; after it the list is re-read
  // and the row goes. Two separate files are not a conflict: they just open.
  private async launchEntry(entry: ConflictEntry, toRight?: boolean): Promise<void> {
    if (
      isConflictPair(entry.basePath, entry.siblingPath) &&
      this.deps.isCopyResolved &&
      (await this.deps.isCopyResolved(entry.basePath, entry.siblingPath))
    ) {
      await this.showResolved(entry.basePath);
      await this.refreshConflicts({ clean: true });
      return;
    }
    this.deps.openEditor?.(entry, toRight);
  }

  private showResolved(basePath: string): Promise<void> {
    return new ConflictResolvedModal(this.app, basePath, "open").prompt();
  }

  // On [←] back-nav: return the cursor to the conflict we LAUNCHED (not wherever the list was
  // navigated since), scroll it into view, and take keyboard focus. Public — called from main.ts.
  restoreLaunchedConflict(): void {
    if (this.conflictLaunchedKey) {
      const shown = this.conflictRefs.map((r) => conflictKey(r.entry));
      // Resolved and gone → the next one after it, or the new last (owner, 2026-10-18).
      const key = shown.includes(this.conflictLaunchedKey)
        ? this.conflictLaunchedKey
        : nextSurvivingKey(this.conflictLaunchedOrder, this.conflictLaunchedKey, shown);
      const i = key === null ? -1 : shown.indexOf(key);
      if (i >= 0) {
        this.conflictSelectedIndex = i;
        this.conflictSelectedKey = key;
        this.applyConflictSelection(); // scrolls the row into view
      }
    }
    this.focusConflictList();
  }

  private onConflictKeyDown(e: KeyboardEvent): void {
    // Ctrl/Cmd+R — re-scan (§4.3). Bound to the LIST element, not to a
    // global hotkey: a global one would fire in unrelated tabs, and
    // Obsidian already owns some chords. Refresh coalesces, so holding
    // it down cannot stack directory walks.
    if ((e.ctrlKey || e.metaKey) && (e.key === "r" || e.key === "R")) {
      e.preventDefault();
      void this.refreshConflicts({ clean: true });
      return;
    }
    const r = nextHistorySelection(
      e.key,
      this.conflictSelectedIndex,
      this.conflictRefs.length,
    );
    if (r === null) return;
    e.preventDefault();
    if (r === "open") this.openSelectedConflict(e.ctrlKey); // Ctrl+Enter → right
    else this.selectConflict(r);
  }
}
