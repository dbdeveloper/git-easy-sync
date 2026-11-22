// Diff-editor dialogs.
//
// Recovery / exit-TOCTOU (DIFF-EDITOR.md §3.2 / §3.2.a / §5.0.e):
// ResumeRecoveryModal — interrupted-session resume (§3.2, reused by §3.2.a).
// SaveToAltModal       — both vault inputs changed under the session, on `[←]`
//                        exit (§5.0.e): save the resolution under a fresh name
//                        (fail-closed on a colliding name) or discard.
//
// Open-guard (SPLIT-PANEL-EDITOR-FEASIBILITY.md §3 R-B, S4):
// EditorBusyModal      — opening a pair whose write-set partially overlaps an
//                        already-open diff-editor (a shared file): switch to that
//                        tab, or cancel. The new tab is never opened either way.
//
// Both follow the proven `prompt(): Promise<choice>` pattern
// (PreSyncConflictModal): the promise resolves on `onClose`, default choice is
// "cancel", explicit button clicks overwrite it before close. MAXIMALLY COMPACT
// (fit an average phone) yet informative — short labels, no scrolling.
//
//   §3.2   ResumeRecoveryModal — interrupted session: replay-resume vs fresh.
//          [Continue editing] / [Start over] / ×(cancel).
//   §3.2.a one vault side changed under the session → the SAME modal (it is just
//          crash recovery — no scary "files changed" dialog); a "*" + footnote
//          marks the changed file, and Continue carries the user's edit for the
//          UNCHANGED side onto the new version (mechanics in the view).

import { App, Modal, normalizePath } from "obsidian";

// Every window a diff editor opens is tracked here, so a Reset can close them
// all at once (owner, 2026-11-22: a Reset is "a tsunami" — it closes
// everything and asks nothing, because from that moment none of it matters).
// Closing each of these windows means "do nothing": cancel, continue, or no
// choice at all — never a write.
const openEditorWindows = new Set<{ close(): void }>();

export function trackEditorWindow(w: { close(): void }): () => void {
  openEditorWindows.add(w);
  return () => {
    openEditorWindows.delete(w);
  };
}

export function closeAllEditorWindows(): number {
  const all = [...openEditorWindows];
  for (const w of all) {
    try {
      w.close();
    } catch {
      // a window that cannot close is left; the rest still go
    }
  }
  return all.length;
}

export type ResumeChoice = "continue" | "start-over" | "cancel";

// §5.0.e both-changed save-to-alt result.
export type SaveAltChoice =
  | { choice: "save"; name: string }
  | { choice: "discard" }
  | { choice: "cancel" };

// Row-3 / case-4 — the user emptied a base file that HAD content. Three ways out:
//   - Delete file  → remove it (resolving to empty = deletion).
//   - Keep empty   → keep it as an empty file. Stored as a 1-byte "\n", NOT a
//     true 0-byte file: a 0-byte file would be resurrected by the sync engine's
//     zero-byte guard (SYNC2 §2.9), so "\n" is the agreed benign compromise.
//   - Cancel       → return to the editor (put content back).
export type EmptyDeleteChoice = "delete" | "keep" | "cancel";

export class EmptyDeleteModal extends Modal {
  private choice: EmptyDeleteChoice = "cancel";

  constructor(
    app: App,
    private readonly basePath: string,
  ) {
    super(app);
  }

  prompt(): Promise<EmptyDeleteChoice> {
    return new Promise((resolve) => {
      const untrack = trackEditorWindow(this);
      this.onClose = () => {
        untrack();
        resolve(this.choice);
      };
      const c = this.contentEl;
      this.titleEl.setText("File is empty");
      c.empty();

      c.createEl("p").setText(
        `You emptied "${this.basePath}". Delete the file, or keep it as an ` +
          "empty file?",
      );
      c.createEl("p", { cls: "diff2-recovery-footnote" }).setText(
        "An empty file is stored with a single newline (a true 0-byte file " +
          "would be restored on the next sync).",
      );

      const row = c.createDiv({ cls: "modal-button-container" });
      const del = row.createEl("button", {
        text: "Delete file",
        cls: "mod-warning",
      });
      del.addEventListener("click", () => {
        this.choice = "delete";
        this.close();
      });
      const keep = row.createEl("button", { text: "Keep empty", cls: "mod-cta" });
      keep.addEventListener("click", () => {
        this.choice = "keep";
        this.close();
      });
      const cancel = row.createEl("button", { text: "Cancel" });
      cancel.addEventListener("click", () => {
        this.choice = "cancel";
        this.close();
      });

      this.open();
    });
  }
}

// §3 R-B (S4) — opening a pair that shares a file with an already-open diff-editor.
export type EditorBusyChoice = "switch" | "cancel";

export class EditorBusyModal extends Modal {
  private choice: EditorBusyChoice = "cancel";

  constructor(
    app: App,
    private readonly busyFile: string,
    // TODO §21 — `modified` variant: the file is open AND has unsaved edits. A CLEAN overlap
    // now reloads in place silently, so this modal is only reached when there IS unsaved work.
    private readonly modified = false,
  ) {
    super(app);
  }

  prompt(): Promise<EditorBusyChoice> {
    return new Promise((resolve) => {
      const untrack = trackEditorWindow(this);
      this.onClose = () => {
        untrack();
        resolve(this.choice);
      };
      const c = this.contentEl;
      c.empty();
      if (this.modified) {
        this.titleEl.setText("File already modified in a different diff-editor");
        c.createEl("p").setText(
          `"${this.busyFile}" is already being edited in another diff editor tab. ` +
            "Finish or revoke your changes to open it in another conflict.",
        );
      } else {
        this.titleEl.setText("File already open in a diff-editor");
        c.createEl("p").setText(
          `"${this.busyFile}" is being resolved in another diff-editor tab. ` +
            "Finish there first, or switch to it now.",
        );
      }

      const row = c.createDiv({ cls: "modal-button-container" });
      const sw = row.createEl("button", {
        text: this.modified ? "Go to that tab" : "Switch to that tab",
        cls: "mod-cta",
      });
      sw.addEventListener("click", () => {
        this.choice = "switch";
        this.close();
      });
      const cancel = row.createEl("button", { text: "Cancel" });
      cancel.addEventListener("click", () => {
        this.choice = "cancel";
        this.close();
      });

      this.open();
    });
  }
}

export interface ResumeInfo {
  basePath: string;
  siblingPath: string;
  startedAtIso: string;
  editCount: number;
  // Optional "Last:" clock (last edit / cursor save). Omitted if absent.
  lastEditIso?: string;
  // Marks a side with "*" + a footnote when that vault file changed under the
  // session. §3.2.a one-side-changed recovery REUSES this modal (no separate
  // "files changed" dialog — it is just crash recovery). Both false on a plain
  // resume.
  baseChanged?: boolean;
  siblingChanged?: boolean;
  // Injected for deterministic relative-time rendering (caller: Date.now()).
  nowMs: number;
}

// "just now" / "12 minutes ago" / "2 hours ago" / "3 days ago". Pure + tested.
export function relativeTimeFromIso(iso: string, nowMs: number): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "some time ago";
  const min = Math.floor(Math.max(0, nowMs - then) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"} ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? "" : "s"} ago`;
  const d = Math.floor(hr / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

// "HH:MM:SS" local-clock for the "Last:" line. "" on an unparseable input.
export function clockFromIso(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// §3.2 — vault unchanged since session start. Offer replay-resume or fresh.
export class ResumeRecoveryModal extends Modal {
  private choice: ResumeChoice = "cancel";

  constructor(
    app: App,
    private readonly info: ResumeInfo,
  ) {
    super(app);
  }

  prompt(): Promise<ResumeChoice> {
    return new Promise((resolve) => {
      const untrack = trackEditorWindow(this);
      this.onClose = () => {
        untrack();
        resolve(this.choice);
      };
      const c = this.contentEl;
      this.titleEl.setText("Resume previous edit session?");
      c.empty();

      c.createEl("p").setText("Unfinished edit session for:");
      const ul = c.createEl("ul");
      // A file changed since the session: its "*" in red (owner, 2026-10-21 —
      // the plain star was easy to miss).
      const fileItem = (label: string, path: string, changed?: boolean) => {
        const li = ul.createEl("li");
        if (changed) li.createSpan({ cls: "diff2-recovery-changed", text: "* " });
        li.appendText(`${label}: ${path}`);
      };
      fileItem("base", this.info.basePath, this.info.baseChanged);
      fileItem("sibling", this.info.siblingPath, this.info.siblingChanged);
      const meta =
        `Started ${relativeTimeFromIso(this.info.startedAtIso, this.info.nowMs)}` +
        ` · ${this.info.editCount} edit${this.info.editCount === 1 ? "" : "s"} saved` +
        (this.info.lastEditIso
          ? ` · last ${clockFromIso(this.info.lastEditIso)}`
          : "");
      c.createEl("p").setText(meta);
      if (this.info.baseChanged || this.info.siblingChanged) {
        c.createEl("p", { cls: "diff2-recovery-footnote" }).setText(
          "* this file changed in the vault since the last editing session!",
        );
      }

      const row = c.createDiv({ cls: "modal-button-container" });
      const cont = row.createEl("button", {
        text: "Continue editing",
        cls: "mod-cta",
      });
      cont.addEventListener("click", () => {
        this.choice = "continue";
        this.close();
      });
      const over = row.createEl("button", { text: "Start over" });
      over.addEventListener("click", () => {
        this.choice = "start-over";
        this.close();
      });
      const cancel = row.createEl("button", { text: "Cancel" });
      cancel.addEventListener("click", () => {
        this.choice = "cancel";
        this.close();
      });

      this.open();
    });
  }
}

// A LIVE conflict's files changed on disk while its editor was open (owner,
// 2026-10-18). The editor keeps its own copies until the user decides.
// Closing the window without a choice = Continue.
export type FilesChangedChoice = "reload" | "continue";

export class FilesChangedModal extends Modal {
  private choice: FilesChangedChoice = "continue";

  constructor(
    app: App,
    private readonly basePath: string,
  ) {
    super(app);
  }

  prompt(): Promise<FilesChangedChoice> {
    return new Promise((resolve) => {
      const untrack = trackEditorWindow(this);
      this.onClose = () => {
        untrack();
        resolve(this.choice);
      };
      const c = this.contentEl;
      this.titleEl.setText("Files changed outside the editor");
      c.empty();
      c.createEl("p").setText(
        `"${this.basePath}" or the file it is compared with changed on disk while this editor was open.`,
      );
      c.createEl("p").setText(
        "Reload to discard your edits here and start over from the files as they are now. " +
          "Continue to keep editing — when you leave with [←], only a file that did not change is saved; " +
          "if both changed, you will be asked where to save your result.",
      );
      const row = c.createDiv({ cls: "modal-button-container" });
      const reload = row.createEl("button", { text: "Reload and start over" });
      reload.addEventListener("click", () => {
        this.choice = "reload";
        this.close();
      });
      const cont = row.createEl("button", { text: "Continue", cls: "mod-cta" });
      cont.addEventListener("click", () => {
        this.choice = "continue";
        this.close();
      });
      this.open();
    });
  }
}

export interface SaveAltInfo {
  // Prefill for the name box. §5.0.e seeds it with the conflict's base path so
  // the user has a sensible starting point to edit.
  defaultName: string;
  // Collision predicate (caller: vault.adapter.exists). Save is blocked on a
  // truthy result — the FAIL-CLOSED invariant "never overwrite a changed
  // original" (the prefill IS the changed original's path). Async because the
  // adapter check is.
  exists: (name: string) => Promise<boolean>;
}

// §5.0.e — BOTH inputs changed in the vault under the session. The only place
// the exit asks anything: save the resolution under a fresh name, or discard.
// An empty / colliding name keeps the modal open with an inline error (so the
// default action — un-edited Save onto the changed original — can't go through).
export class SaveToAltModal extends Modal {
  private result: SaveAltChoice = { choice: "cancel" };

  constructor(
    app: App,
    private readonly info: SaveAltInfo,
  ) {
    super(app);
  }

  prompt(): Promise<SaveAltChoice> {
    return new Promise((resolve) => {
      const untrack = trackEditorWindow(this);
      this.onClose = () => {
        untrack();
        resolve(this.result);
      };
      const c = this.contentEl;
      this.titleEl.setText("Saved files changed — keep your resolution?");
      c.empty();

      c.createEl("p").setText(
        "The files you were reconciling changed in the vault since you opened " +
          "them. Save your resolution under a different name, or discard it. " +
          "The changed files are left untouched.",
      );

      const input = c.createEl("input", { type: "text" });
      input.value = this.info.defaultName;
      input.style.width = "100%";

      const error = c.createEl("p", { cls: "diff2-recovery-footnote" });
      error.style.display = "none";

      const showError = (msg: string) => {
        error.setText(msg);
        error.style.display = "";
      };

      const row = c.createDiv({ cls: "modal-button-container" });
      const save = row.createEl("button", { text: "Save", cls: "mod-cta" });
      save.addEventListener("click", async () => {
        const raw = input.value.trim();
        if (!raw) {
          showError("Enter a file name.");
          return;
        }
        // normalize AFTER the empty-check (normalizePath("") → "/") so the
        // collision check and the path commitToAlt writes are the same.
        const name = normalizePath(raw);
        if (await this.info.exists(name)) {
          showError(`"${name}" already exists — choose another name.`);
          return;
        }
        this.result = { choice: "save", name };
        this.close();
      });
      const discard = row.createEl("button", { text: "Discard" });
      discard.addEventListener("click", () => {
        this.result = { choice: "discard" };
        this.close();
      });
      const cancel = row.createEl("button", { text: "Cancel" });
      cancel.addEventListener("click", () => {
        this.result = { choice: "cancel" };
        this.close();
      });

      this.open();
    });
  }
}

// A conflict resolved OUTSIDE the editor (owner, 2026-10-12): its copy is
// gone or byte-equal to its base — the file system is the ground truth. One
// button, no choice: the editor's work on it is moot.
//   "open"  — the user tried to open it: "already resolved" [Continue];
//   (No window for a tab whose conflict was resolved outside — owner,
//   2026-10-18: too late for one; the tab closes, the Diff Panel shows.
//   The same for a copy the drain REPLACED — owner, 2026-11-04, TODO 59.)
export class ConflictResolvedModal extends Modal {
  constructor(
    app: App,
    private readonly basePath: string,
    // "gone": two SEPARATE files compared, and the one named here vanished.
    private readonly when: "open" | "gone",
  ) {
    super(app);
  }

  prompt(): Promise<void> {
    return new Promise((resolve) => {
      const untrack = trackEditorWindow(this);
      this.onClose = () => {
        untrack();
        resolve();
      };
      const text = {
        open: {
          title: "This conflict is already resolved",
          body: `"${this.basePath}" has no conflict copy left that differs from it, so there is nothing to resolve. The next sync finishes the clean-up.`,
          button: "Continue",
        },
        gone: {
          title: "One of the files is gone",
          body: `"${this.basePath}" no longer exists, so this comparison cannot continue. Your changes here are discarded.`,
          button: "Close",
        },
      }[this.when];
      this.titleEl.setText(text.title);
      this.contentEl.empty();
      this.contentEl.createEl("p").setText(text.body);
      const row = this.contentEl.createDiv({ cls: "modal-button-container" });
      const btn = row.createEl("button", {
        text: text.button,
        cls: "mod-cta",
      });
      btn.addEventListener("click", () => this.close());
      this.open();
    });
  }
}
