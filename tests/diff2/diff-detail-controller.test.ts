// @vitest-environment happy-dom
//
// S2 of the panel/editor split (docs/tasks/SPLIT-PANEL-EDITOR-FEASIBILITY.md §12).
//
// Drives the EXTRACTED detail engine through its host seam — the coverage the old
// diff-panel-view-v2-glue.test.ts couldn't reach ("private ItemView glue with no mount
// harness"). DiffDetailController is now a plain class, and getView() (added for the
// host Mod+F hook) doubles as a test handle, so we can:
//   - mount(connectedDiv, entry) → edit via getView().dispatch → exit(entry)
//   - assert WHICH host callback fired (onCommitExit vs onLeaveDetail) + the disk effect.
// This guards the panel-host path against a cancel-path inversion or an S3–S6 regression.
//
// Scope (advisor caveat): only the modal-FREE paths — fresh mount, net>0 commit, net-0
// discard, no-session leave. The Resume/Empty/Alt modals need real `app` wiring and aren't
// worth faking here; their decisions are pinned by diff-panel-view-v2-glue.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diffLines as jsdiffLines } from "diff";
import { CancelledError } from "../../src/errors";
import { cachedLineDiff, clearLineDiffCache } from "../../src/diff2/line-diff";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import { undo } from "@codemirror/commands";
import { applyResolve } from "../../src/diff2/diff-resolve";
import type { App } from "obsidian";
import type { Vault } from "obsidian";
import { Vault as MockVault } from "../../mock-obsidian";
import {
  DiffDetailController,
  type DiffDetailHost,
} from "../../src/diff2/diff-detail-controller";
import type { DiffEditViewDeps } from "../../src/diff2/diff-panel-view";
import {
  autosaveIdForEntry,
  type ConflictEntry,
} from "../../src/diff2/synthetic-detector";
import { autosaveDir, startSession } from "../../src/diff2/autosave-store";
import { DiffPaneOwner } from "../../src/diff2/diff-pane-owner";

const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);

// Obsidian patches HTMLElement with createDiv/createEl at runtime; happy-dom has neither.
// The controller's mount() uses them for the toolbar/body scaffold (the owner itself mounts
// via document.createElement, so this minimal subset — cls + text — is enough). Guarded so it
// never double-installs and stays scoped to this file's environment.
type DomInfo = string | { cls?: string | string[]; text?: string; attr?: Record<string, string> };
function applyInfo(el: HTMLElement, info?: DomInfo): HTMLElement {
  if (!info) return el;
  if (typeof info === "string") {
    el.className = info;
    return el;
  }
  if (info.cls) el.className = Array.isArray(info.cls) ? info.cls.join(" ") : info.cls;
  if (info.text != null) el.textContent = info.text;
  if (info.attr) for (const k of Object.keys(info.attr)) el.setAttribute(k, info.attr[k]);
  return el;
}
const proto = HTMLElement.prototype as unknown as {
  createEl?: (tag: string, info?: DomInfo) => HTMLElement;
  createDiv?: (info?: DomInfo) => HTMLElement;
};
if (!proto.createEl) {
  proto.createEl = function (this: HTMLElement, tag: string, info?: DomInfo) {
    const el = applyInfo(document.createElement(tag), info);
    this.appendChild(el);
    return el;
  };
  proto.createDiv = function (this: HTMLElement, info?: DomInfo) {
    return (this as unknown as { createEl: (t: string, i?: DomInfo) => HTMLElement }).createEl("div", info);
  };
}

function fixture() {
  const root = path.join(os.tmpdir(), `ctrl-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(root, { recursive: true });
  // The notes' folder: Obsidian makes no folder for a write (1.14.5 code).
  fs.mkdirSync(path.join(root, "Notes"), { recursive: true });
  return { root, vault: new MockVault(root) as unknown as Vault };
}

function entryFor(basePath: string, siblingPath: string): ConflictEntry {
  return { basePath, siblingPath, deviceLabel: "Phone", isoTimestamp: "2026-06-03T10-30-00Z", kind: "synthetic" };
}

// A host that records which navigation callback fired. isStillTargeting always true (one
// pair, no concurrent re-mount in these tests).
function recordingHost(): DiffDetailHost & {
  leaveCount: number;
  commitCount: number;
  copyRemoved: boolean | undefined;
} {
  return {
    leaveCount: 0,
    commitCount: 0,
    copyRemoved: undefined,
    isStillTargeting: () => true,
    onLeaveDetail() {
      this.leaveCount++;
    },
    onCommitExit(_entry, opts) {
      this.commitCount++;
      this.copyRemoved = opts?.copyRemoved;
    },
  };
}

describe("DiffDetailController host seam (S2)", () => {
  let fx: ReturnType<typeof fixture>;
  let container: HTMLElement;

  beforeEach(() => {
    fx = fixture();
    container = document.createElement("div");
    document.body.appendChild(container); // owner mounts a real CM6 view → needs layout
  });
  afterEach(() => {
    clearLineDiffCache();
    container.remove();
    fs.rmSync(fx.root, { recursive: true, force: true });
  });

  // deps the controller actually touches: vault + the optional read-fns. conflictStore /
  // conflictAnalyzer are list-host concerns the controller never reads → cast past them.
  // autoFocus:false avoids the rAF-deferred focusFirstConflict (happy-dom has no layout).
  function deps(): DiffEditViewDeps {
    return {
      vault: fx.vault,
      autoFocus: () => false,
    } as unknown as DiffEditViewDeps;
  }

  async function writeInputs(base: string, sibling: string) {
    const basePath = "Notes/g.md";
    const siblingPath = "Notes/g.conflict-from-Phone-2026-06-03T10-30-00Z.md";
    await fx.vault.adapter.writeBinary(basePath, enc(base));
    await fx.vault.adapter.writeBinary(siblingPath, enc(sibling));
    const entry = entryFor(basePath, siblingPath);
    return { basePath, siblingPath, entry, conflictId: autosaveIdForEntry(entry) };
  }

  it("TODO §17 — conflict mode labels the Vault (ver1) side 'Local', not the device label", async () => {
    const { entry } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const host = recordingHost();
    // deps DELIBERATELY provides a local device label — the conflict view must IGNORE it for
    // the local side (that's the whole point: "Obsidian" vs "Obsidian" was useless) and show
    // the literal "Local". The remote side keeps entry.deviceLabel ("Phone").
    const labelDeps = {
      vault: fx.vault,
      autoFocus: () => false,
      localDeviceLabel: () => "MyDesktop",
    } as unknown as DiffEditViewDeps;
    const ctl = new DiffDetailController({} as unknown as App, labelDeps, host);
    await ctl.mount(container, entry);

    // Toolbar "Keep all" hint reads "Local", not the device label.
    const keepBtn = container.querySelector(".diff2-btn-keep-local") as HTMLElement | null;
    expect(keepBtn?.title).toBe("Keep all Local changes");

    // The ver1 (top) marker is labelled "Local"; the ver2 (bottom) marker keeps "Phone"
    // (the marker renders the label parenthesized).
    const labels = Array.from(container.querySelectorAll(".diff2-marker-label")).map(
      (e) => e.textContent,
    );
    expect(labels).toContain("(Local)");
    expect(labels.some((l) => l?.includes("MyDesktop"))).toBe(false);
    expect(labels).toContain("(Phone)");
    ctl.dispose();
  });

  // Field, 2026-10-11 (owner, ~/Obsidian-test): a plugin reload restored an editor tab
  // while the onload conflict reconcile — fire-and-forget — deleted its copy, which by
  // then matched the base. The view's own "copy exists?" check passed a few ms earlier;
  // the session start then hit ENOENT and the tab showed "Failed to start the edit
  // session". A copy that is gone means the conflict was resolved: close, silently.
  it("the copy vanished before the session read it → the tab closes silently, no error body", async () => {
    const { siblingPath, entry } = await writeInputs("a\nSAME\nc\n", "a\nSAME\nc\n");
    await fx.vault.adapter.remove(siblingPath); // the reconcile won the race
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, deps(), host);

    await ctl.mount(container, entry);

    expect(host.leaveCount).toBe(1);
    expect(container.querySelector(".diff2-detail-error")).toBeNull();
    ctl.dispose();
  });

  it("fresh mount → edit → exit() commits: onCommitExit fires, base written, dir wiped", async () => {
    const base = "a\nMINE\nc\n";
    const sibling = "a\nTHEIRS\nc\n";
    const { basePath, entry, conflictId } = await writeInputs(base, sibling);
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, deps(), host);

    await ctl.mount(container, entry); // fresh (no autosave dir) → startFreshAndMount
    const view = ctl.getView();
    expect(view).not.toBeNull();
    // A real edit → net>0 → commitOrDiscardExit → committed.
    view!.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });

    await ctl.exit(entry);

    expect(host.commitCount).toBe(1);
    expect(host.leaveCount).toBe(0);
    // The committed base reflects the edit, and the autosave dir is gone (commit7Step rmdir).
    expect(dec(await fx.vault.adapter.readBinary(basePath))).toContain("x");
    expect(await fx.vault.adapter.exists(autosaveDir(conflictId))).toBe(false);
    ctl.dispose();
  });

  // Owner, 2026-10-18: the Diff Panel drops the row of a copy that [←]
  // removed BEFORE it is shown again — so the editor's host must learn that
  // the commit removed the copy (step 6.5), and only then.
  it("🔑 [←] that removes the copy tells the host: copyRemoved", async () => {
    const { siblingPath, entry } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, deps(), host);
    await ctl.mount(container, entry);
    const owner = (ctl as unknown as { owner: { applyResolveAll(k: string): boolean } }).owner;
    expect(owner.applyResolveAll("keep1")).toBe(true); // both sides converge

    await ctl.exit(entry);

    expect(await fx.vault.adapter.exists(siblingPath)).toBe(false);
    expect(host.commitCount).toBe(1);
    expect(host.copyRemoved).toBe(true);
    ctl.dispose();
  });

  it("[←] that saves with conflicts left does not claim the copy is gone", async () => {
    const { entry } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, deps(), host);
    await ctl.mount(container, entry);
    ctl.getView()!.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });

    await ctl.exit(entry);

    expect(host.commitCount).toBe(1);
    expect(host.copyRemoved).not.toBe(true);
    ctl.dispose();
  });

  // Owner, 2026-10-18: "Files changed outside the editor". The controller
  // reports both files at session start vs on disk, and [Reload and start
  // over] drops the session — edits AND autosave dir — without touching the
  // files.
  it("🔑 diskVersusStart sees a change; discardSession wipes the edits, not the files", async () => {
    const { basePath, siblingPath, entry, conflictId } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const ctl = new DiffDetailController({} as unknown as App, deps(), recordingHost());
    await ctl.mount(container, entry);
    ctl.getView()!.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });

    const before = await ctl.diskVersusStart();
    expect(before!.now).toBe(before!.start);
    await fx.vault.adapter.writeBinary(basePath, enc("changed outside\n"));
    const after = await ctl.diskVersusStart();
    expect(after!.now).not.toBe(after!.start);

    await ctl.discardSession();
    expect(ctl.getView()).toBeNull();
    expect(await fx.vault.adapter.exists(autosaveDir(conflictId))).toBe(false);
    expect(dec(await fx.vault.adapter.readBinary(basePath))).toBe("changed outside\n");
    expect(dec(await fx.vault.adapter.readBinary(siblingPath))).toBe("a\nTHEIRS\nc\n");
  });

  it("fresh mount → edit → undo → exit() discards: onCommitExit fires, inputs untouched, dir wiped", async () => {
    const base = "a\nMINE\nc\n";
    const sibling = "a\nTHEIRS\nc\n";
    const { basePath, siblingPath, entry, conflictId } = await writeInputs(base, sibling);
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, deps(), host);

    await ctl.mount(container, entry);
    const view = ctl.getView()!;
    view.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    undo(view); // net 0 → recordCount 0 → discarded (silent wipe, still a success → onCommitExit)

    await ctl.exit(entry);

    expect(host.commitCount).toBe(1);
    expect(host.leaveCount).toBe(0);
    // Discard is byte-non-destructive: both inputs are untouched, dir wiped.
    expect(dec(await fx.vault.adapter.readBinary(basePath))).toBe(base);
    expect(dec(await fx.vault.adapter.readBinary(siblingPath))).toBe(sibling);
    expect(await fx.vault.adapter.exists(autosaveDir(conflictId))).toBe(false);
    ctl.dispose();
  });

  // Owner, 2026-10-11: a conflict RESOLVED OUTSIDE the editor (its copy gone — deleted,
  // renamed onto the base, both files deleted — or the copy byte-equal to the base) makes
  // the editor's unsaved work moot: "the train has left". [←] then writes NOTHING, asks
  // NOTHING (the TOCTOU writers and the "Saved files changed" modal are for a conflict
  // that is still alive), wipes the autosave and closes the tab — silently. The `{}` app
  // here would throw if any modal were opened.
  describe("[←] over a conflict resolved outside the editor", () => {
    async function editedSession(base: string, sibling: string) {
      const inputs = await writeInputs(base, sibling);
      const host = recordingHost();
      const ctl = new DiffDetailController({} as unknown as App, deps(), host);
      await ctl.mount(container, inputs.entry);
      ctl.getView()!.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
      return { ...inputs, host, ctl };
    }

    it("🔑 the copy is gone, the base unchanged → the base is NOT overwritten, the tab closes", async () => {
      const s = await editedSession("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
      await fx.vault.adapter.remove(s.siblingPath);

      await s.ctl.exit(s.entry);

      expect(dec(await fx.vault.adapter.readBinary(s.basePath))).toBe("a\nMINE\nc\n");
      expect(await fx.vault.adapter.exists(s.siblingPath)).toBe(false);
      expect(await fx.vault.adapter.exists(autosaveDir(s.conflictId))).toBe(false);
      expect(s.host.leaveCount + s.host.commitCount).toBe(1);
      s.ctl.dispose();
    });

    it("the copy renamed onto the base → nothing is written, no modal", async () => {
      const s = await editedSession("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
      await fx.vault.adapter.remove(s.basePath);
      await fx.vault.adapter.rename(s.siblingPath, s.basePath);

      await s.ctl.exit(s.entry);

      expect(dec(await fx.vault.adapter.readBinary(s.basePath))).toBe("a\nTHEIRS\nc\n");
      expect(await fx.vault.adapter.exists(s.siblingPath)).toBe(false);
      expect(s.host.leaveCount + s.host.commitCount).toBe(1);
      s.ctl.dispose();
    });

    it("both files deleted → nothing is created, no modal", async () => {
      const s = await editedSession("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
      await fx.vault.adapter.remove(s.basePath);
      await fx.vault.adapter.remove(s.siblingPath);

      await s.ctl.exit(s.entry);

      expect(await fx.vault.adapter.exists(s.basePath)).toBe(false);
      expect(await fx.vault.adapter.exists(s.siblingPath)).toBe(false);
      expect(s.host.leaveCount + s.host.commitCount).toBe(1);
      s.ctl.dispose();
    });

    it("the copy made byte-equal to the base elsewhere → nothing is written, the tab closes", async () => {
      const s = await editedSession("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
      await fx.vault.adapter.writeBinary(s.siblingPath, enc("a\nMINE\nc\n"));

      await s.ctl.exit(s.entry);

      expect(dec(await fx.vault.adapter.readBinary(s.basePath))).toBe("a\nMINE\nc\n");
      expect(dec(await fx.vault.adapter.readBinary(s.siblingPath))).toBe("a\nMINE\nc\n");
      expect(s.host.leaveCount + s.host.commitCount).toBe(1);
      s.ctl.dispose();
    });
  });

  it("exit() with no active session → onLeaveDetail (no commit)", async () => {
    const { entry } = await writeInputs("a\n", "b\n");
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, deps(), host);

    // No mount → no owner / no activeSession → the bare-leave branch.
    await ctl.exit(entry);

    expect(host.leaveCount).toBe(1);
    expect(host.commitCount).toBe(0);
    ctl.dispose();
  });

  it("dispose() is idempotent (gap-2 — old host calls it from render() AND onClose())", async () => {
    const { entry } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, deps(), host);
    await ctl.mount(container, entry);
    expect(() => {
      ctl.dispose();
      ctl.dispose();
    }).not.toThrow();
    expect(ctl.getView()).toBeNull();
  });

  // REGRESSION: a partial resolve (conflict count N→N-1, still >0) with Auto-focus ON must
  // not blow the stack. focusFirstConflict()'s scrollToConflict dispatches a selection-set
  // transaction that RE-ENTERS refreshToolbar synchronously (CM6 fires updateListeners on
  // selectionSet even for a same-position cursor). If prevConflictCount is updated AFTER the
  // focus call (the original bug) the count-decrease guard never trips on re-entry → infinite
  // recursion → RangeError "Maximum call stack size exceeded" (device crash while editing a
  // small multi-conflict file). NOTE the overflow is SWALLOWED: CM6 wraps updateListener
  // calls in try/catch and routes the exception to console.error ("update listener: …"), so
  // the resolve dispatch does NOT throw to the caller — we must assert on that logged error.
  // deps() here forces autoFocus ON (the device default; the other tests use false).
  it("partial resolve with Auto-focus ON does NOT recurse (refreshToolbar re-entrancy)", async () => {
    // Two conflict groups so resolving one leaves the count at 1 (>0 → auto-focus fires).
    const base = "a\nMINE1\nb\nMINE2\nc\n";
    const sibling = "a\nTHEIRS1\nb\nTHEIRS2\nc\n";
    const { entry } = await writeInputs(base, sibling);
    const host = recordingHost();
    const focusDeps = { vault: fx.vault, autoFocus: () => true } as unknown as DiffEditViewDeps;
    const ctl = new DiffDetailController({} as unknown as App, focusDeps, host);

    await ctl.mount(container, entry);
    const view = ctl.getView()!;

    // Resolve group 1 → count 2→1. The dispatch drives owner.onUpdate → refreshToolbar →
    // focusFirstConflict → re-entrant refreshToolbar. Capture CM6's swallowed listener errors.
    const errs: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => void errs.push(args.map(String).join(" "));
    try {
      applyResolve(view, 1, "keep1");
    } finally {
      console.error = origError;
    }

    // Pre-fix: errs is full of "update listener: RangeError: Maximum call stack size exceeded".
    expect(errs.join("\n")).not.toMatch(/call stack/i);
    ctl.dispose();
  });

  it("1B silentResume: a restart-restore REPLAYS the recorded edit with NO modal", async () => {
    const base = "a\nMINE\nc\n";
    const sibling = "a\nTHEIRS\nc\n";
    const { basePath, siblingPath, entry, conflictId } = await writeInputs(base, sibling);

    // Build a resumable session on disk (the glue-test pattern): start a session, drive a
    // recorded edit through a real owner, drain it to history.jsonl, dispose. The dir is now
    // a mid-session (resumable) state — exactly what a restored leaf finds at restart.
    await startSession(fx.vault, conflictId, basePath, siblingPath);
    const setupEl = document.createElement("div");
    document.body.appendChild(setupEl);
    const owner = new DiffPaneOwner(
      fx.vault,
      conflictId,
      setupEl,
      base,
      sibling,
      { localLabel: "local", remoteLabel: "Phone", date: "", isMarkdown: true },
      0,
    );
    owner.getView().dispatch({ changes: { from: 0, insert: "Z" }, userEvent: "input.type" });
    await owner.drainHistory();
    owner.dispose();
    setupEl.remove();

    // Restore mount with silentResume — `{} as App` proves no ResumeRecoveryModal is even
    // constructed (it would need a real App), and the resumed doc carries the "Z" edit (so it
    // replayed, NOT silently started fresh — the bug a silentResume mis-wire would cause).
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, deps(), host);
    await ctl.mount(container, entry, { silentResume: true });

    const view = ctl.getView();
    expect(view).not.toBeNull();
    expect(view!.state.doc.toString()).toContain("Z");
    expect(host.commitCount).toBe(0);
    expect(host.leaveCount).toBe(0);
    expect(await fx.vault.adapter.exists(autosaveDir(conflictId))).toBe(true); // resume KEEPS the dir
    ctl.dispose();
  });

  // ── DIFF-EDITOR-V2.md §2.1.1 (owner, 2026-10-30) ─────────────────────────────
  // Field: a 2 MB note with ~12 500 changed lines froze Obsidian for minutes on
  // open — the line comparison ran with no limit, on the main thread, twice. Now
  // it runs in a worker (deps.diffLines), once per pair, within a time limit and
  // a limit on diff groups; over a limit the tab shows a message, no session.

  function limitDeps(diffLines: NonNullable<DiffEditViewDeps["diffLines"]>): DiffEditViewDeps {
    return { vault: fx.vault, autoFocus: () => false, diffLines } as unknown as DiffEditViewDeps;
  }
  const realLines: NonNullable<DiffEditViewDeps["diffLines"]> = async (a, b) => jsdiffLines(a, b);

  it("🔑 the comparison gives up (time) → a message instead of the editor, no session, toolbar hidden", async () => {
    const { entry, conflictId } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(async () => null), recordingHost());
    await ctl.mount(container, entry);

    const msg = container.querySelector(".diff2-detail-too-big")?.textContent ?? "";
    expect(msg).toContain("took over three minutes");
    expect(msg).toContain("deleting the conflict copy");
    expect(ctl.getView()).toBeNull();
    expect(container.classList.contains("diff2-detail-too-big-host")).toBe(true); // hides the toolbar
    expect(container.querySelector(".diff2-detail-loading-overlay")).toBeNull();
    expect(await fx.vault.adapter.exists(autosaveDir(conflictId))).toBe(false);
    ctl.dispose();
  });

  // Owner, 2026-10-31: the message must fit WHY the editor was opened.
  it("🔑 History: the message speaks of this version and the current file, not of a conflict copy", async () => {
    const path = "Notes/h.md";
    await fx.vault.adapter.writeBinary(path, enc("a\nNOW\nc\n"));
    const entry: ConflictEntry = { basePath: path, siblingPath: path, deviceLabel: "", isoTimestamp: "2026-06-03T10-30-00Z", kind: "synthetic" };
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(async () => null), recordingHost());
    await ctl.mount(container, entry, {
      history: { versionSha: "v1", fetchBytes: async () => ({ bytes: enc("a\nTHEN\nc\n"), deleted: false }) },
    });
    const msg = container.querySelector(".diff2-detail-too-big p")?.textContent ?? "";
    expect(msg).toContain("this version with the current file");
    expect(msg).toContain("took over three minutes");
    expect(msg).not.toContain("conflict");
    ctl.dispose();
  });

  it("🔑 two ordinary files: the message speaks of the two files, never of a conflict", async () => {
    await fx.vault.adapter.writeBinary("Notes/one.md", enc("a\nX\nc\n"));
    await fx.vault.adapter.writeBinary("Notes/two.md", enc("a\nY\nc\n"));
    const entry: ConflictEntry = { basePath: "Notes/one.md", siblingPath: "Notes/two.md", deviceLabel: "", isoTimestamp: "2026-06-03T10-30-00Z", kind: "synthetic" };
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(async () => null), recordingHost());
    await ctl.mount(container, entry);
    const msg = container.querySelector(".diff2-detail-too-big p")?.textContent ?? "";
    expect(msg).toContain("these two files");
    expect(msg).not.toContain("conflict");
    ctl.dispose();
  });

  // Owner, 2026-10-31: Editor mode, Diff highlight mode and Auto-focus are read for the
  // situation the editor was opened in.
  it("🔑 each open reads the three settings for ITS situation: conflict / history / other", async () => {
    const seen: string[] = [];
    const sDeps = (): DiffEditViewDeps =>
      ({
        vault: fx.vault,
        touchOnly: (s: string) => (seen.push(`edit:${s}`), false),
        diffWordLevel: (s: string) => (seen.push(`hl:${s}`), false),
        autoFocus: (s: string) => (seen.push(`af:${s}`), false),
      }) as unknown as DiffEditViewDeps;

    const conflict = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    let ctl = new DiffDetailController({} as unknown as App, sDeps(), recordingHost());
    await ctl.mount(container, conflict.entry);
    ctl.dispose();
    expect(new Set(seen)).toEqual(new Set(["edit:conflict", "hl:conflict", "af:conflict"]));

    seen.length = 0;
    container.replaceChildren();
    await fx.vault.adapter.writeBinary("Notes/h.md", enc("a\nNOW\nc\n"));
    const hist: ConflictEntry = { basePath: "Notes/h.md", siblingPath: "Notes/h.md", deviceLabel: "", isoTimestamp: "2026-06-03T10-30-00Z", kind: "synthetic" };
    ctl = new DiffDetailController({} as unknown as App, sDeps(), recordingHost());
    await ctl.mount(container, hist, {
      history: { versionSha: "v1", fetchBytes: async () => ({ bytes: enc("a\nTHEN\nc\n"), deleted: false }) },
    });
    ctl.dispose();
    expect(new Set(seen)).toEqual(new Set(["edit:history", "hl:history", "af:history"]));

    seen.length = 0;
    container.replaceChildren();
    await fx.vault.adapter.writeBinary("Notes/one.md", enc("a\nX\nc\n"));
    await fx.vault.adapter.writeBinary("Notes/two.md", enc("a\nY\nc\n"));
    const two: ConflictEntry = { basePath: "Notes/one.md", siblingPath: "Notes/two.md", deviceLabel: "", isoTimestamp: "2026-06-03T10-30-00Z", kind: "synthetic" };
    ctl = new DiffDetailController({} as unknown as App, sDeps(), recordingHost());
    await ctl.mount(container, two);
    ctl.dispose();
    expect(new Set(seen)).toEqual(new Set(["edit:other", "hl:other", "af:other"]));
  });

  it("🔑 the message stays until the user closes it: [Close] → back (the host leaves the detail)", async () => {
    const { entry } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(async () => null), host);
    await ctl.mount(container, entry);
    expect(host.leaveCount).toBe(0); // nothing closes on its own
    const btn = container.querySelector(".diff2-detail-too-big button") as HTMLButtonElement | null;
    expect(btn?.textContent).toBe("Close");
    btn!.click();
    expect(host.leaveCount).toBe(1);
    ctl.dispose();
  });

  it("the next pair in the same view gets its toolbar back", async () => {
    const big = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const first = new DiffDetailController({} as unknown as App, limitDeps(async () => null), recordingHost());
    await first.mount(container, big.entry);
    expect(container.classList.contains("diff2-detail-too-big-host")).toBe(true);
    first.dispose();
    container.replaceChildren();
    const second = new DiffDetailController({} as unknown as App, limitDeps(realLines), recordingHost());
    await second.mount(container, big.entry);
    expect(container.classList.contains("diff2-detail-too-big-host")).toBe(false);
    expect(second.getView()).not.toBeNull();
    second.dispose();
  });

  it("closing ANOTHER tab does not drop this tab's prepared comparison", async () => {
    const { entry } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const spy = vi.fn(realLines);
    const other = new DiffDetailController({} as unknown as App, limitDeps(spy), recordingHost());
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(spy), recordingHost());
    await ctl.mount(container, entry);
    other.dispose(); // another editor tab closes
    expect(cachedLineDiff("a\nMINE\nc\n", "a\nTHEIRS\nc\n")).toBeDefined();
    ctl.dispose();
  });

  it("🔑 more diff groups than the old 1000 limit open the editor (no group limit any more)", async () => {
    let base = "";
    let sibling = "";
    for (let i = 0; i < 1200; i++) {
      base += `same ${i}\nmine ${i}\n`;
      sibling += `same ${i}\ntheirs ${i}\n`;
    }
    const { entry } = await writeInputs(base, sibling);
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(realLines), recordingHost());
    await ctl.mount(container, entry);
    expect(container.querySelector(".diff2-detail-too-big")).toBeNull();
    expect(ctl.getView()).not.toBeNull();
    ctl.dispose();
  }, 30_000);

  it("🔑 closing the tab mid-comparison stops it: no session, no editor, no message", async () => {
    const { entry, conflictId } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    let aborted = false;
    const never: NonNullable<DiffEditViewDeps["diffLines"]> = (_a, _b, signal) =>
      new Promise((_res, rej) => {
        started();
        signal?.addEventListener("abort", () => {
          aborted = true;
          rej(new CancelledError());
        });
      });
    const host = recordingHost();
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(never), host);
    const mounting = ctl.mount(container, entry);
    await running;
    ctl.dispose(); // the tab closes
    await mounting;

    expect(aborted).toBe(true);
    expect(ctl.getView()).toBeNull();
    expect(container.querySelector(".diff2-detail-too-big")).toBeNull();
    expect(container.querySelector(".diff2-detail-error")).toBeNull();
    expect(await fx.vault.adapter.exists(autosaveDir(conflictId))).toBe(false);
    expect(host.leaveCount).toBe(0);
  });

  it("🔑 a comparison past 3 s says so under the spinner, with the seconds", async () => {
    const { entry } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    let finish!: () => void;
    const slow: NonNullable<DiffEditViewDeps["diffLines"]> = (a, b) =>
      new Promise((res) => {
        started();
        finish = () => res(jsdiffLines(a, b));
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    try {
      const ctl = new DiffDetailController({} as unknown as App, limitDeps(slow), recordingHost());
      const mounting = ctl.mount(container, entry);
      await running;
      vi.advanceTimersByTime(1_000);
      const text = () => container.querySelector(".diff2-detail-loading-overlay")?.textContent ?? "";
      expect(text()).toContain("Loading");
      expect(text()).not.toContain("comparing");
      vi.advanceTimersByTime(2_500);
      expect(text()).toContain("Large file with many changes — comparing… 3 s");
      vi.advanceTimersByTime(2_000);
      expect(text()).toContain("comparing… 5 s");
      finish();
      vi.useRealTimers();
      await mounting;
      expect(container.querySelector(".diff2-detail-loading-overlay")).toBeNull();
      expect(ctl.getView()).not.toBeNull();
      ctl.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("🔑 a normal open compares ONCE (session fingerprint and the editor share it)", async () => {
    const { entry } = await writeInputs("a\nMINE\nc\n", "a\nTHEIRS\nc\n");
    const spy = vi.fn(realLines);
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(spy), recordingHost());
    await ctl.mount(container, entry);
    expect(ctl.getView()).not.toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    ctl.dispose();
  });

  it("🔑 the restore path (session snapshots) is limited too", async () => {
    const base = "a\nMINE\nc\n";
    const sibling = "a\nTHEIRS\nc\n";
    const { basePath, siblingPath, entry } = await writeInputs(base, sibling);
    await startSession(fx.vault, autosaveIdForEntry(entry), basePath, siblingPath);
    const ctl = new DiffDetailController({} as unknown as App, limitDeps(async () => null), recordingHost());
    await ctl.mount(container, entry, { silentResume: true });
    expect(container.querySelector(".diff2-detail-too-big")).not.toBeNull();
    expect(ctl.getView()).toBeNull();
    ctl.dispose();
  });
});
