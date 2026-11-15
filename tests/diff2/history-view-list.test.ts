// @vitest-environment happy-dom
// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// TODO 63 step 5 — the History TAB's wiring of its list (HistoryList is
// tested on its own in history-list.test.ts). What only the tab can break:
//   - onOpen and setState both render: ONE load of the list, not two;
//   - after a Sync only the top is read (page 1), not the whole list;
//   - Ctrl/Cmd+R reads the whole list again — also from an EMPTY list (a
//     tab opened offline, with no local versions);
//   - a tab first built by a Sync does not take the focus from the note;
//   - a closed tab asks GitHub for nothing more.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DiffHistoryView } from "../../src/diff2/diff-history-view";
import type { GithubCommit } from "../../src/diff2/history-versions";

// Obsidian's HTMLElement helpers, the subset the view uses (happy-dom has none).
type Info = { cls?: string; text?: string };
const P = HTMLElement.prototype as unknown as Record<string, unknown>;
if (!P.createEl) {
  P.createEl = function (this: HTMLElement, tag: string, info?: Info) {
    const el = document.createElement(tag);
    if (info?.cls) el.className = info.cls;
    if (info?.text != null) el.textContent = info.text;
    this.appendChild(el);
    return el;
  };
  P.empty = function (this: HTMLElement) {
    this.replaceChildren();
  };
  P.addClass = function (this: HTMLElement, c: string) {
    this.classList.add(c);
  };
}

class FakeGithub {
  commits: GithubCommit[] = [];
  pages: number[] = [];
  offline = false;
  gate: { page: number; open: Promise<void> } | null = null;
  add(n: number): void {
    const start = this.commits.length;
    const fresh = Array.from({ length: n }, (_, i) => ({
      sha: `c${start + i}`,
      date: new Date(Date.UTC(2026, 0, 1) + (start + i) * 1000).toISOString(),
      message: "edit",
    }));
    this.commits = [...fresh.reverse(), ...this.commits];
  }
  listCommitsForPath = async (a: { perPage?: number; page?: number }): Promise<GithubCommit[]> => {
    const page = a.page ?? 1;
    this.pages.push(page);
    if (this.pages.length > 50) throw new Error("runaway paging");
    if (this.gate?.page === page) await this.gate.open;
    if (this.offline) throw new Error("offline");
    const per = a.perPage ?? 30;
    return this.commits.slice((page - 1) * per, page * per);
  };
}

interface ViewInternals {
  contentEl: HTMLElement;
  app: unknown;
  state: { path?: string };
  render(quiet?: boolean): Promise<void>;
  refresh(): void;
  onClose(): Promise<void>;
}

// Let every queued load run to its end.
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

describe("History tab — the list's wiring", () => {
  let gh: FakeGithub;
  let view: ViewInternals;
  let closed: number;
  const leaf = {};
  let activeLeaf: unknown;

  beforeEach(() => {
    gh = new FakeGithub();
    closed = 0;
    activeLeaf = leaf;
    const v = new DiffHistoryView(leaf as never, {
      queue: () => ({ list: async () => [] as string[], read: async () => ({ id: "", createdAt: 0, files: [] }) }),
      client: () => gh,
      branch: () => "main",
      localDeviceLabel: () => "Mac",
      openHistoryVersion: () => {},
      onClosed: () => {
        closed += 1;
      },
    });
    view = v as unknown as ViewInternals;
    view.contentEl = document.body.appendChild(document.createElement("div"));
    view.app = {
      workspace: {
        getLeavesOfType: () => [],
        get activeLeaf() {
          return activeLeaf;
        },
      },
    };
    view.state = { path: "a.md" };
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  const rows = () => view.contentEl.querySelectorAll(".diff2-history-row").length;
  const listEl = () => view.contentEl.querySelector<HTMLElement>(".diff2-history-list");
  const ctrlR = () =>
    listEl()!.dispatchEvent(new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true, cancelable: true }));

  it("🔑 onOpen and setState both render → ONE load of the whole list", async () => {
    gh.add(150);
    void view.render(); // onOpen
    await new Promise((r) => setTimeout(r, 0)); // page 1 asked for
    void view.render(); // setState, a moment later
    await settle();
    expect(gh.pages).toEqual([1, 2]);
    expect(rows()).toBe(150);
  });

  it("🔑 after a Sync only the top is read; Ctrl/Cmd+R reads the whole list", async () => {
    gh.add(150);
    await view.render();
    gh.pages = [];
    gh.add(1);
    view.refresh();
    await settle();
    expect(gh.pages).toEqual([1]);
    expect(rows()).toBe(151);

    gh.pages = [];
    ctrlR();
    await settle();
    expect(gh.pages).toEqual([1, 2]);
    expect(rows()).toBe(151);
  });

  it("🔑 Ctrl/Cmd+R works on an EMPTY list (opened offline, no local versions)", async () => {
    gh.add(3);
    gh.offline = true;
    await view.render();
    expect(view.contentEl.textContent).toContain("No local history for this file.");
    expect(listEl()).not.toBeNull();
    expect(document.activeElement).toBe(listEl()); // the keys reach it

    gh.offline = false;
    gh.pages = [];
    ctrlR();
    await settle();
    expect(gh.pages).toEqual([1]);
    expect(rows()).toBe(3);
  });

  it("a tab first built by a Sync does not take the focus from the note", async () => {
    gh.add(3);
    activeLeaf = {}; // the note's tab is active
    const note = document.body.appendChild(document.createElement("input"));
    note.focus();
    view.refresh(); // no list yet → a quiet render
    await settle();
    expect(rows()).toBe(3);
    expect(document.activeElement).toBe(note);
  });

  it("opening the tab takes the focus", async () => {
    gh.add(3);
    activeLeaf = {};
    const note = document.body.appendChild(document.createElement("input"));
    note.focus();
    await view.render();
    expect(document.activeElement).toBe(listEl());
  });

  it("a closed tab asks GitHub for nothing more and paints nothing", async () => {
    gh.add(150);
    let open!: () => void;
    gh.gate = { page: 1, open: new Promise<void>((r) => (open = r)) };
    void view.render();
    await settle();
    await view.onClose();
    open();
    await settle();
    expect(gh.pages).toEqual([1]);
    expect(rows()).toBe(0);
    expect(closed).toBe(1);
  });
});
