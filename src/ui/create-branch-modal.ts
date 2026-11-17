// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.
//
// Owner, 2026-11-17: the branch in Settings does not exist in a
// repository that has other branches, and this device never synced it.
// Asked once, on a click, before the plugin creates a new branch from the
// vault — a mistyped branch name must not quietly become a new branch.

import { App, Modal } from "obsidian";

export function createBranchQuestion(branch: string): string {
  return `Branch "${branch}" does not exist on GitHub. Create it from this vault?`;
}

export class CreateBranchModal extends Modal {
  private yes = false;

  constructor(
    app: App,
    private readonly branch: string,
  ) {
    super(app);
  }

  // true = [Yes]; [Cancel] or closing the window = false.
  ask(): Promise<boolean> {
    return new Promise((resolve) => {
      this.onClose = () => resolve(this.yes);
      this.contentEl.empty();
      this.contentEl.createEl("p").setText(createBranchQuestion(this.branch));
      const row = this.contentEl.createDiv({ cls: "modal-button-container" });
      const yes = row.createEl("button", { text: "Yes", cls: "mod-cta" });
      yes.addEventListener("click", () => {
        this.yes = true;
        this.close();
      });
      const cancel = row.createEl("button", { text: "Cancel" });
      cancel.addEventListener("click", () => this.close());
      this.open();
    });
  }
}
