// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// The "Repository settings changed" window's words are the owner's
// (2026-11-21). The third line (2026-11-22): a Reset closes every open diff
// editor and History tab without saving — the person must know before
// pressing it, as the Settings Reset's confirmation already says.

import { describe, expect, it } from "vitest";
import { connectionChangedMessage } from "../src/ui/connection-changed-modal";

describe("the \"Repository settings changed\" window's text", () => {
  // Owner, 2026-11-23: one short line that fits a phone screen, naming the
  // NEW settings.
  it("names the new settings in one line", () => {
    expect(connectionChangedMessage({ owner: "me", repo: "notes", branch: "dev" })).toEqual([
      "New settings (owner: me, repo: notes, branch: dev) need a full re-initialization from GitHub.",
    ]);
  });
  it("an emptied field reads (empty)", () => {
    expect(connectionChangedMessage({ owner: "me", repo: "", branch: "main" })).toEqual([
      "New settings (owner: me, repo: (empty), branch: main) need a full re-initialization from GitHub.",
    ]);
  });

  // Owner, 2026-11-22: sync state on disk, nothing recorded and no copy —
  // there is no repository to name and nothing to put back.
  it("no repository to name → says the records were damaged, Reset only", () => {
    expect(connectionChangedMessage(null)).toEqual([
      "This vault keeps sync records, but they no longer say which repository they belong to — the plugin's own records were damaged or removed.",
      "To sync with the repository in Settings, the plugin starts over: everything it keeps is cleared — commits not yet sent, the Deleted bin, conflict records — and the whole vault is checked again. Your files stay as they are.",
      "Open conflict editors and History tabs close; edits not yet applied in them are lost.",
    ]);
  });
});
