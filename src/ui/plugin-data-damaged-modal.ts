// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// "Plugin data damaged" (owner, 2026-11-23): sync state on disk but no
// repository recorded (errors.ts PluginDataDamagedError). Commit and Sync
// stay stopped until the person resets the plugin in Settings — either
// way of the Reset clears it. Only says so; the words are the owner's.

import { App, Modal } from "obsidian";
import { PLUGIN_DATA_DAMAGED_ADVICE, PLUGIN_DATA_DAMAGED_TITLE } from "../errors";

export class PluginDataDamagedModal extends Modal {
  constructor(
    app: App,
    private readonly onClosed: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(PLUGIN_DATA_DAMAGED_TITLE);
    this.contentEl.empty();
    this.contentEl.createEl("p").setText(PLUGIN_DATA_DAMAGED_ADVICE);
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { text: "OK", cls: "mod-cta" }).addEventListener("click", () => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
    this.onClosed();
  }
}
