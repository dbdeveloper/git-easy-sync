// @vitest-environment happy-dom
// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-22: a Reset is "a tsunami" — it closes every diff editor and
// every window they opened, and asks nothing: from that moment none of it
// matters. The [←] in flight stops BEFORE it writes the vault, says nothing
// and navigates nowhere. The one exception: a write already begun — a few
// milliseconds — is let finish, silently; the Reset waits for that alone.
// Driven through the REAL DiffDetailController (a CM6 view under happy-dom).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import type { App, Vault } from "obsidian";
import { Vault as MockVault, clearRecordedNotices, recordedNotices } from "../../mock-obsidian";
import { DiffDetailController, type DiffDetailHost } from "../../src/diff2/diff-detail-controller";
import type { DiffEditViewDeps } from "../../src/diff2/diff-panel-view";
import { autosaveIdForEntry, type ConflictEntry } from "../../src/diff2/synthetic-detector";
import { clearLineDiffCache } from "../../src/diff2/line-diff";

// The "delete the emptied file?" window, scripted: it waits until it is
// closed and, closed, answers "cancel" — as the real one does — and it sits
// in the REAL registry a Reset closes.
const asked = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/diff2/recovery-dialog", async (orig) => {
  const real = await orig<typeof import("../../src/diff2/recovery-dialog")>();
  class EmptyDeleteModal {
    constructor(_app: unknown, _path: string) {}
    prompt(): Promise<string> {
      asked.count += 1;
      return new Promise((resolve) => {
        const untrack = real.trackEditorWindow({
          close: () => {
            untrack();
            resolve("cancel");
          },
        });
      });
    }
  }
  return { ...real, EmptyDeleteModal };
});
import { closeAllEditorWindows } from "../../src/diff2/recovery-dialog";

const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);

type DomInfo = string | { cls?: string | string[]; text?: string; attr?: Record<string, string> };
const proto = HTMLElement.prototype as unknown as {
  createEl?: (tag: string, info?: DomInfo) => HTMLElement;
  createDiv?: (info?: DomInfo) => HTMLElement;
};
if (!proto.createEl) {
  proto.createEl = function (this: HTMLElement, tag: string, info?: DomInfo) {
    const el = document.createElement(tag);
    if (typeof info === "string") el.className = info;
    else if (info) {
      if (info.cls) el.className = Array.isArray(info.cls) ? info.cls.join(" ") : info.cls;
      if (info.text != null) el.textContent = info.text;
    }
    this.appendChild(el);
    return el;
  };
  proto.createDiv = function (this: HTMLElement, info?: DomInfo) {
    return (this as unknown as { createEl: (t: string, i?: DomInfo) => HTMLElement }).createEl("div", info);
  };
}

const BASE = "Notes/g.md";
const COPY = "Notes/g.conflict-from-Phone-2026-06-03T10-30-00Z.md";
const entry: ConflictEntry = { basePath: BASE, siblingPath: COPY, deviceLabel: "Phone", isoTimestamp: "2026-06-03T10-30-00Z", kind: "synthetic" };

describe("🔑 a Reset kills a diff editor's [←]", () => {
  let root: string;
  let vault: Vault;
  let container: HTMLElement;
  let host: DiffDetailHost & { leaves: number; commits: number };

  beforeEach(async () => {
    root = path.join(os.tmpdir(), `reset-kill-${crypto.randomBytes(4).toString("hex")}`);
    fs.mkdirSync(root, { recursive: true });
    // The notes' folder: Obsidian makes no folder for a write (1.14.5 code).
    fs.mkdirSync(path.join(root, "Notes"), { recursive: true });
    vault = new MockVault(root) as unknown as Vault;
    await vault.adapter.writeBinary(BASE, enc("a\nMINE\nc\n"));
    await vault.adapter.writeBinary(COPY, enc("a\nTHEIRS\nc\n"));
    container = document.createElement("div");
    document.body.appendChild(container);
    asked.count = 0;
    clearRecordedNotices();
    host = {
      leaves: 0,
      commits: 0,
      isStillTargeting: () => true,
      onLeaveDetail() {
        this.leaves++;
      },
      onCommitExit() {
        this.commits++;
      },
    };
  });
  afterEach(() => {
    clearLineDiffCache();
    container.remove();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const mount = async () => {
    const ctl = new DiffDetailController({} as unknown as App, { vault, autoFocus: () => false } as unknown as DiffEditViewDeps, host);
    await ctl.mount(container, entry);
    return ctl;
  };
  const base = async () => dec(await vault.adapter.readBinary(BASE));
  const untouched = async () => {
    expect(await base()).toBe("a\nMINE\nc\n");
    expect(await vault.adapter.exists(COPY)).toBe(true);
    expect(host.commits).toBe(0);
    expect(host.leaves).toBe(0);
    expect(recordedNotices).toEqual([]);
  };

  it("killed as [←] starts → nothing written, nothing said, nowhere navigated", async () => {
    const ctl = await mount();
    ctl.getView()!.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    const exiting = ctl.exit(entry);
    ctl.abortForReset();
    await exiting;
    await untouched();
    ctl.dispose();
  });

  it("killed while it asks \"delete the emptied file?\" → the window closes, nothing written", async () => {
    // Files that differ everywhere: "neither" empties both sides.
    await vault.adapter.writeBinary(BASE, enc("MINE\n"));
    await vault.adapter.writeBinary(COPY, enc("THEIRS\n"));
    const ctl = await mount();
    const owner = (ctl as unknown as { owner: { applyResolveAll(k: string): boolean; getResolved(): { base: string; sibling: string } } }).owner;
    expect(owner.applyResolveAll("neither")).toBe(true);
    expect(owner.getResolved()).toEqual({ base: "", sibling: "" });
    const exiting = ctl.exit(entry);
    for (let i = 0; i < 50 && asked.count === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(asked.count).toBe(1);
    // The Reset's order: the windows close, then the editor is killed.
    expect(closeAllEditorWindows()).toBe(1);
    ctl.abortForReset();
    await exiting;
    expect(await base()).toBe("MINE\n");
    expect(await vault.adapter.exists(COPY)).toBe(true);
    expect(host.commits).toBe(0);
    expect(host.leaves).toBe(0);
    expect(recordedNotices).toEqual([]);
    ctl.dispose();
  });

  it("killed while it writes → the write finishes, silently; the Reset sees it writing until then", async () => {
    const ctl = await mount();
    ctl.getView()!.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    // The moment the base is written: kill the editor right there.
    const adapter = vault.adapter as unknown as { writeBinary: (p: string, d: ArrayBuffer) => Promise<void> };
    Object.defineProperty(vault, "adapter", { configurable: true, get: () => adapter });
    const real = adapter.writeBinary.bind(adapter);
    let writingSeen = false;
    adapter.writeBinary = async (p, d) => {
      if (!writingSeen && ctl.isWritingVault()) {
        writingSeen = true;
        ctl.abortForReset();
      }
      return real(p, d);
    };
    await ctl.exit(entry);
    expect(writingSeen, "the write window was marked").toBe(true);
    expect(ctl.isWritingVault()).toBe(false);
    expect(await base()).toContain("x"); // the write was let finish
    expect(host.commits).toBe(0); // …and nothing after it: no navigation
    expect(recordedNotices).toEqual([]); // …no "Saved"
    ctl.dispose();
  });

  it("not killed → the ordinary [←]: saved, said, navigated (control)", async () => {
    const ctl = await mount();
    ctl.getView()!.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    await ctl.exit(entry);
    expect(await base()).toContain("x");
    expect(host.commits).toBe(1);
    expect(recordedNotices.map((n) => n.message)).toEqual([`Saved ${BASE}`]);
    expect(autosaveIdForEntry(entry)).toMatch(/^synthetic-/);
    ctl.dispose();
  });
});
