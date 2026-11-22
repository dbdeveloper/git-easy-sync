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
  it("names the recorded repository and says what a Reset costs", () => {
    expect(connectionChangedMessage({ recordedRepo: "me/vault", recordedBranch: "main" })).toEqual([
      "Owner, repository or branch in Settings no longer match the repository this vault syncs with (me/vault, branch main).",
      "Switching starts over: everything the plugin keeps about the old repository is cleared — commits not yet sent, the Deleted bin, conflict records — and the whole vault is checked again. Your files stay as they are.",
      "Open conflict editors and History tabs close; edits not yet applied in them are lost.",
    ]);
  });
});
