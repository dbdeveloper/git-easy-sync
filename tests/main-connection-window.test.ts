// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-21: no change of owner / repository / branch on the fly.
// A Commit or Sync — a click or the timer — whose Settings fields no longer
// name the recorded repository first opens a window: put the old values
// back (token included) and go on, or reset everything except the settings
// and start again. GitHub is asked about the new repository BEFORE anything
// is wiped. X / Esc / back cancels this run and changes nothing.
// The instance comes from Object.create(prototype); the window, the branch
// question and the probe are scripted.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import GitHubSyncPlugin from "../src/main";
import { Vault } from "../mock-obsidian";
import manifest from "../manifest.json";
import { settingsCopyPath } from "../src/sync2/settings-copy";

const ui = vi.hoisted(() => ({
  opened: 0,
  texts: [] as unknown[],
  // What the person does, in order: "restore" | "dismiss" | "reset" (press
  // [Reset and continue]; the window then closes on success, or stays and
  // takes the next step on a reason).
  steps: [] as string[],
  reasons: [] as Array<string | null>,
  branchAnswer: false,
  branchAsked: 0,
  probeKind: "ok" as string,
  probeArgs: [] as unknown[],
}));

vi.mock("../src/ui/connection-changed-modal", () => ({
  ConnectionChangedModal: class {
    constructor(_app: unknown, texts: unknown, private onReset: () => Promise<string | null>) {
      ui.texts.push(texts);
    }
    async ask(): Promise<string> {
      ui.opened += 1;
      for (;;) {
        const step = ui.steps.shift() ?? "dismiss";
        if (step !== "reset") return step;
        const why = await this.onReset();
        ui.reasons.push(why);
        if (why === null) return "reset";
      }
    }
  },
}));
vi.mock("../src/ui/create-branch-modal", () => ({
  CreateBranchModal: class {
    async ask(): Promise<boolean> {
      ui.branchAsked += 1;
      return ui.branchAnswer;
    }
  },
}));
vi.mock("../src/settings/connection-probe", async (orig) => ({
  ...(await orig<object>()),
  probeGitHubConnection: async (args: unknown) => {
    ui.probeArgs.push(args);
    return { level: ui.probeKind === "ok" ? "ok" : "err", kind: ui.probeKind, message: "" };
  },
}));

const RECORDED = { owner: "me", repo: "vault", branch: "main" };

describe("🔑 the \"repository settings changed\" window", () => {
  let root: string;
  let p: any;
  let saved: any[];
  let resets: number;
  let allowed: string[];
  let repoState: boolean;

  beforeEach(() => {
    Object.assign(ui, { opened: 0, texts: [], steps: [], reasons: [], branchAnswer: false, branchAsked: 0, probeKind: "ok", probeArgs: [] });
    root = mkdtempSync(path.join(tmpdir(), "main-conn-window-"));
    fs.mkdirSync(path.join(root, `.obsidian/plugins/${manifest.id}/.runtime`), { recursive: true });
    saved = [];
    resets = 0;
    allowed = [];
    repoState = false;
    p = Object.create(GitHubSyncPlugin.prototype);
    p.app = { vault: new Vault(root) };
    p.logger = { info() {}, warn() {}, error() {} };
    p.settings = { githubOwner: "me", githubRepo: "other", githubBranch: "main", githubToken: "new-token" };
    p.saveData = async (d: unknown) => void saved.push(JSON.parse(JSON.stringify(d)));
    p.hotMeta = { getRemoteIdentity: () => RECORDED };
    p.connectionSettingsBeingEdited = false;
    p.resetKeepingSettings = async () => {
      resets += 1;
      return "done";
    };
    p.sync2Manager = {
      allowBranchCreation: (b: string) => allowed.push(b),
      hasRepoState: async () => repoState,
    };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const writeCopy = (o: unknown) =>
    fs.writeFileSync(path.join(root, settingsCopyPath(".obsidian", manifest.id)), JSON.stringify(o));
  const gate = (origin: "user" | "auto" = "user") => p.connectionGate(origin);

  it("nothing recorded and no sync state (first sync, after a Reset) → no window, go on", async () => {
    p.hotMeta = { getRemoteIdentity: () => null };
    expect(await gate()).toBe(true);
    expect(ui.opened).toBe(0);
  });

  it("the fields name the recorded repository (a new token alone) → no window, go on", async () => {
    p.settings.githubRepo = "vault";
    expect(await gate()).toBe(true);
    expect(ui.opened).toBe(0);
  });

  it("changed → the window names the NEW settings; X → this run is cancelled, nothing changes", async () => {
    ui.steps = ["dismiss"];
    expect(await gate()).toBe(false);
    expect(ui.texts).toEqual([{ owner: "me", repo: "other", branch: "main" }]);
    expect(p.settings.githubRepo).toBe("other");
    expect(saved).toEqual([]);
    expect(resets).toBe(0);
  });

  // An empty Branch IS main — the same value [Continue] checks with GitHub.
  it("an emptied Branch field is named as main", async () => {
    p.settings.githubBranch = "";
    ui.steps = ["dismiss"];
    await gate();
    expect(ui.texts).toEqual([{ owner: "me", repo: "other", branch: "main" }]);
  });

  it("[Put back] with a copy of the last working connection → all four fields from it, saved, go on", async () => {
    writeCopy({ githubOwner: "me", githubRepo: "vault", githubBranch: "main", githubToken: "old-token", deviceLabel: "x" });
    ui.steps = ["restore"];
    expect(await gate()).toBe(true);
    expect(p.settings).toMatchObject({ githubOwner: "me", githubRepo: "vault", githubBranch: "main", githubToken: "old-token" });
    expect(saved.length).toBe(1);
    expect(p.settings.deviceLabel).toBeUndefined();
  });

  it("[Put back] without a copy → the three from the record, the token as it is", async () => {
    ui.steps = ["restore"];
    expect(await gate()).toBe(true);
    expect(p.settings).toMatchObject({ githubOwner: "me", githubRepo: "vault", githubBranch: "main", githubToken: "new-token" });
  });

  it("[Put back] with a copy of ANOTHER repository → treated as no copy", async () => {
    writeCopy({ githubOwner: "me", githubRepo: "elsewhere", githubBranch: "main", githubToken: "old-token" });
    ui.steps = ["restore"];
    await gate();
    expect(p.settings).toMatchObject({ githubRepo: "vault", githubToken: "new-token" });
  });

  it("[Reset] → GitHub is asked about the NEW repository first, then the reset, go on", async () => {
    ui.steps = ["reset"];
    expect(await gate()).toBe(true);
    expect(ui.probeArgs).toEqual([expect.objectContaining({ owner: "me", repo: "other", branch: "main", token: "new-token" })]);
    expect(resets).toBe(1);
    expect(ui.reasons).toEqual([null]);
  });

  it.each([
    ["not-found", "GitHub does not know the repository me/other. Check the name in Settings."],
    ["auth", "This token cannot read me/other."],
    ["network", "No network — nothing was changed. Try again later."],
    ["server", "GitHub did not answer as expected — nothing was changed. Try again later."],
  ])("[Reset], the check says %s → nothing reset, the reason shown, the window stays", async (kind, reason) => {
    ui.probeKind = kind;
    ui.steps = ["reset", "dismiss"];
    expect(await gate()).toBe(false);
    expect(ui.reasons).toEqual([reason]);
    expect(resets).toBe(0);
  });

  it("[Reset], the branch is missing, the person says no → nothing reset, the window stays", async () => {
    ui.probeKind = "branch-missing";
    ui.steps = ["reset", "dismiss"];
    expect(await gate()).toBe(false);
    expect(ui.branchAsked).toBe(1);
    expect(ui.reasons).toEqual([""]);
    expect(resets).toBe(0);
  });

  it("[Reset], the branch is missing, the person says yes → reset, and the branch may be created without asking again", async () => {
    p.settings.githubRepo = "vault";
    p.settings.githubBranch = "dev";
    ui.probeKind = "branch-missing";
    ui.branchAnswer = true;
    ui.steps = ["reset"];
    expect(await gate()).toBe(true);
    expect(resets).toBe(1);
    expect(allowed).toEqual(["dev"]);
  });

  it("[Reset], a sync does not stop in time → the reason, nothing wiped", async () => {
    p.resetKeepingSettings = async () => "drain-stuck";
    ui.steps = ["reset", "dismiss"];
    expect(await gate()).toBe(false);
    expect(ui.reasons).toEqual(["A sync is still finishing — nothing was changed. Try again in a moment."]);
  });

  it("an emptied repository field with no copy → no window (plain \"not configured\")", async () => {
    p.settings.githubRepo = "";
    expect(await gate()).toBe(true);
    expect(ui.opened).toBe(0);
  });

  it("an emptied repository field with a copy of the last working connection → the window", async () => {
    p.settings.githubRepo = "";
    writeCopy({ githubOwner: "me", githubRepo: "vault", githubBranch: "main", githubToken: "old-token" });
    ui.steps = ["restore"];
    expect(await gate()).toBe(true);
    expect(ui.opened).toBe(1);
    expect(p.settings.githubRepo).toBe("vault");
  });

  // Owner, 2026-11-22 (chapter 6): nothing recorded but sync state on disk
  // — the record was lost. The copy of the last working connection is the
  // reference then (the engine refuses the same case: mayRecordFirst).
  describe("nothing recorded, sync state on disk (the record was lost)", () => {
    beforeEach(() => {
      p.hotMeta = { getRemoteIdentity: () => null };
      repoState = true;
      p.settings.githubRepo = "vault";
    });

    it("the copy names the same repository → no window, go on", async () => {
      writeCopy({ githubOwner: "me", githubRepo: "vault", githubBranch: "main", githubToken: "old-token" });
      expect(await gate()).toBe(true);
      expect(ui.opened).toBe(0);
    });

    it("the copy names another branch → the window names the new settings; [Put back] → the copy's four fields, go on", async () => {
      writeCopy({ githubOwner: "me", githubRepo: "vault", githubBranch: "dev", githubToken: "old-token" });
      ui.steps = ["restore"];
      expect(await gate()).toBe(true);
      expect(ui.texts).toEqual([{ owner: "me", repo: "vault", branch: "main" }]);
      expect(p.settings).toMatchObject({ githubOwner: "me", githubRepo: "vault", githubBranch: "dev", githubToken: "old-token" });
      expect(saved.length).toBe(1);
    });

    it("no copy → the window without a repository to name (nothing to put back); X → cancelled, nothing changes", async () => {
      ui.steps = ["dismiss"];
      expect(await gate()).toBe(false);
      expect(ui.texts).toEqual([null]);
      expect(saved).toEqual([]);
      expect(resets).toBe(0);
    });

    it("no copy, [Reset] → GitHub is asked about the repository in Settings, then the reset, go on", async () => {
      ui.steps = ["reset"];
      expect(await gate()).toBe(true);
      expect(ui.probeArgs).toEqual([expect.objectContaining({ owner: "me", repo: "vault", branch: "main" })]);
      expect(resets).toBe(1);
    });

    // The UI cannot offer [Put back] here (the button is hidden — pinned
    // below); if a choice "restore" came anyway, nothing is put back.
    it("no copy, a \"restore\" anyway → nothing put back, this run is cancelled", async () => {
      ui.steps = ["restore"];
      expect(await gate()).toBe(false);
      expect(saved).toEqual([]);
      expect(p.settings).toMatchObject({ githubRepo: "vault", githubToken: "new-token" });
    });

    it("no engine (onload failed before it was built) → no window, the run goes on and fails on its own", async () => {
      p.sync2Manager = undefined;
      expect(await gate()).toBe(true);
      expect(ui.opened).toBe(0);
    });

    it("no copy, an emptied repository field → no window (plain \"not configured\")", async () => {
      p.settings.githubRepo = "";
      expect(await gate()).toBe(true);
      expect(ui.opened).toBe(0);
    });

    it("the record is there again → the record decides, sync state is not asked", async () => {
      p.hotMeta = { getRemoteIdentity: () => RECORDED };
      p.sync2Manager.hasRepoState = async () => {
        throw new Error("asked");
      };
      expect(await gate()).toBe(true);
    });
  });

  it("the timer while the fields are being edited → no window, the run is skipped", async () => {
    p.connectionSettingsBeingEdited = true;
    expect(await gate("auto")).toBe(false);
    expect(ui.opened).toBe(0);
  });

  it("the timer with Settings closed → the same window", async () => {
    ui.steps = ["dismiss"];
    expect(await gate("auto")).toBe(false);
    expect(ui.opened).toBe(1);
  });

  it("two runs at the same moment (a click and a tick) → ONE window", async () => {
    ui.steps = ["dismiss", "dismiss"];
    const both = await Promise.all([gate(), gate("auto")]);
    expect(ui.opened).toBe(1);
    expect(both).toEqual([false, false]);
  });

  it("one window at a time: a second run while it is open is refused", async () => {
    let release!: () => void;
    const holding = new Promise<void>((r) => (release = r));
    p.resetKeepingSettings = async () => {
      await holding;
      return "done";
    };
    ui.steps = ["reset"];
    const first = gate();
    await new Promise((r) => setTimeout(r, 5));
    expect(await gate()).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(ui.opened).toBe(1);
  });
});

// The window is FIRST in every entry: before "not configured" (an emptied
// field), the token gate, the .gitignore gate and "busy" (Cancel/Keep).
describe("🔑 every Commit and Sync asks the window first", () => {
  const entries: Array<[string, (p: any) => Promise<unknown>, "user" | "auto"]> = [
    ["Sync", (p) => p.sync(), "user"],
    ["the automatic Sync", (p) => p.sync(false, { background: true }), "auto"],
    ["the automatic drain", (p) => p.backgroundDrain(), "auto"],
    ["Commit", (p) => p.commit(), "user"],
    ["Commit current file", (p) => p.commitFile(), "user"],
    ["Pull from repo and push stored commits", (p) => p.uploadOnly(), "user"],
  ];
  it.each(entries)("%s", async (_label, run, origin) => {
    const calls: string[] = [];
    const p = Object.create(GitHubSyncPlugin.prototype) as any;
    p.connectionGate = async (o: string) => {
      calls.push(`gate:${o}`);
      return false;
    };
    for (const m of ["isConfigured", "gateOnTokenExpired", "gitignoreGate", "activeFilePath"]) {
      p[m] = () => {
        calls.push(m);
        return true;
      };
    }
    p.sync2Manager = new Proxy({}, { get: (_t, k) => () => calls.push(`manager.${String(k)}`) });
    p.logger = { info() {}, warn() {}, error() {} };
    p.settings = {};
    await run(p);
    expect(calls).toEqual([`gate:${origin}`]);
  });
});

// Read from the source (onload and the Settings tab need a real Obsidian):
// the timer and the start-up sync count changed connection settings as
// configured, so they reach the window; opening Settings with the fields
// already changed raises the edit latch.
describe("🔑 the automatic runs and the Settings page reach the window", () => {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.ts"), "utf8");
  const tab = fs.readFileSync(path.join(__dirname, "../src/settings/tab.ts"), "utf8");
  it("the engine asks the copy of the last working connection", () => {
    expect(main).toMatch(/lastWorkingSettings: \(\) => readSettingsCopy\(this\.app\.vault, manifest\.id\),/);
  });
  it("the scheduler's isConfigured", () => {
    expect(main).toMatch(/isConfigured: \(\) => this\.isConfigured\(\) \|\| this\.connectionChangedFromRecord\(\),/);
  });
  it("the start-up sync's condition", () => {
    expect(main).toMatch(/this\.settings\.syncOnStartup &&\s*\(this\.isConfigured\(\) \|\| this\.connectionChangedFromRecord\(\)\)/);
  });
  // A window left from an unloaded instance would run its Reset under the
  // NEW instance (a reload, a self-update), whose manager it does not hold.
  it("the window closes with the plugin (onunload)", () => {
    expect(main).toMatch(/async onunload\(\): Promise<void> \{\s*this\.connectionModal\?\.close\(\);/);
  });
  it("X is held back while [Reset and continue] works (\"X changes nothing\")", () => {
    const modal = fs.readFileSync(path.join(__dirname, "../src/ui/connection-changed-modal.ts"), "utf8");
    expect(modal).toMatch(/close\(\): void \{\s*if \(this\.busy\) return;\s*super\.close\(\);/);
  });
  it("no repository to name → [Put back old settings] is hidden, only [Continue]", () => {
    const modal = fs.readFileSync(path.join(__dirname, "../src/ui/connection-changed-modal.ts"), "utf8");
    expect(modal).toMatch(/const restore = row\.createEl\("button", \{ text: "Put back old settings" \}\);\s*if \(this\.texts === null\) restore\.hide\(\);/);
  });
  // Owner, 2026-11-23: [Continue] first, then [Put back old settings].
  it("the buttons: [Continue] then [Put back old settings]", () => {
    const modal = fs.readFileSync(path.join(__dirname, "../src/ui/connection-changed-modal.ts"), "utf8");
    expect(modal).toMatch(/const reset = row\.createEl\("button", \{ text: "Continue", cls: "mod-warning" \}\);\s*const restore = row\.createEl\("button", \{ text: "Put back old settings" \}\);/);
  });
  it("Settings opened with the fields already changed raises the edit latch", () => {
    expect(tab).toMatch(/display\(\): void \{[\s\S]{0,400}if \(this\.plugin\.connectionChangedFromRecord\(\)\) this\.plugin\.noteConnectionSettingEdited\(\);/);
  });
});
