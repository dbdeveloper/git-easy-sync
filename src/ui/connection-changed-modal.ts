// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// "Repository settings changed" (owner, 2026-11-21). Owner / repository /
// branch in Settings no longer name the repository this vault syncs with.
// There is no change on the fly: the person either puts the old values back
// or resets everything except the settings and starts again.
//
// - [Put back the old settings] → "restore": the Commit / Sync goes on.
// - [Reset and continue] → `onReset()` runs while the window stays open.
//   It checks the new repository with GitHub first; a string it returns is
//   the reason nothing was changed — shown here, the window stays, the
//   person can still choose. null → reset done → "reset".
// - X, Esc, the phone's back → "dismiss": this Commit / Sync is cancelled
//   and nothing changes.
//
// No repository to name (owner, 2026-11-22): sync state on disk, nothing
// recorded and no copy of the last working connection — the plugin's own
// records were damaged. Only [Reset and continue] is offered: there is
// nothing to put back.
//
// The plain-word texts are the owner's (2026-11-21); no engine terms.

import { App, Modal } from "obsidian";

export type ConnectionChoice = "restore" | "reset" | "dismiss";

export interface ConnectionChangedTexts {
  // "me/vault", "main" — what this vault syncs with now.
  recordedRepo: string;
  recordedBranch: string;
}

export function connectionChangedMessage(t: ConnectionChangedTexts | null): string[] {
  const editors = "Open conflict editors and History tabs close; edits not yet applied in them are lost.";
  if (t === null) {
    return [
      "This vault keeps sync records, but they no longer say which repository they belong to — the plugin's own records were damaged or removed.",
      "To sync with the repository in Settings, the plugin starts over: everything it keeps is cleared — commits not yet sent, the Deleted bin, conflict records — and the whole vault is checked again. Your files stay as they are.",
      editors,
    ];
  }
  return [
    `Owner, repository or branch in Settings no longer match the repository this vault syncs with (${t.recordedRepo}, branch ${t.recordedBranch}).`,
    "Switching starts over: everything the plugin keeps about the old repository is cleared — commits not yet sent, the Deleted bin, conflict records — and the whole vault is checked again. Your files stay as they are.",
    editors,
  ];
}

export class ConnectionChangedModal extends Modal {
  private choice: ConnectionChoice = "dismiss";
  private busy = false;

  constructor(
    app: App,
    private readonly texts: ConnectionChangedTexts | null,
    private readonly onReset: () => Promise<string | null>,
  ) {
    super(app);
  }

  // While [Reset and continue] works, closing is held back: "X changes
  // nothing" must stay true, and a reset half-done in the background would
  // not be "nothing" (advisor review, 2026-11-21). It takes seconds — a
  // GitHub request and the wipe.
  close(): void {
    if (this.busy) return;
    super.close();
  }

  ask(): Promise<ConnectionChoice> {
    return new Promise((resolve) => {
      this.onClose = () => resolve(this.choice);
      this.titleEl.setText("Repository settings changed");
      this.contentEl.empty();
      for (const line of connectionChangedMessage(this.texts)) {
        this.contentEl.createEl("p").setText(line);
      }
      const reason = this.contentEl.createEl("p", { cls: "mod-warning" });
      reason.hide();
      const row = this.contentEl.createDiv({ cls: "modal-button-container" });
      const restore = row.createEl("button", { text: "Put back the old settings" });
      if (this.texts === null) restore.hide();
      const reset = row.createEl("button", { text: "Reset and continue", cls: "mod-warning" });
      restore.addEventListener("click", () => {
        if (this.busy) return;
        this.choice = "restore";
        this.close();
      });
      reset.addEventListener("click", () => {
        if (this.busy) return;
        this.busy = true;
        restore.disabled = true;
        reset.disabled = true;
        reason.hide();
        void this.onReset()
          .then((why) => {
            if (why === null) {
              this.choice = "reset";
              this.busy = false;
              this.close();
              return;
            }
            if (why !== "") {
              reason.setText(why);
              reason.show();
            }
          })
          .catch((err) => {
            reason.setText(`Nothing was changed: ${String((err as Error)?.message ?? err)}`);
            reason.show();
          })
          .finally(() => {
            this.busy = false;
            restore.disabled = false;
            reset.disabled = false;
          });
      });
      this.open();
    });
  }
}
