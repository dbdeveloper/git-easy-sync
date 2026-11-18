// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// ConflictAnalyzer (owner, 2026-10-12; was "ConflictCounter" — it stopped
// being just a counter when it began to hold the conflict model). The ONE
// module that decides, for TRACKED conflicts, what is still in force: it
// reads the drain's ledger (conflicts.json) plus the disk, builds the
// conflict model (conflict-model.ts), keeps it in memory and tells its
// subscribers whenever the picture changes. It never writes the ledger or
// a file. Synthetic copies are not its business — the Diff Panel finds
// those itself, only where they are needed.
//
// Contract:
//
//   - invalidate() is O(1): marks the model stale, schedules at most ONE
//     debounced recompute via the supplied microtask scheduler.
//     Back-to-back calls coalesce into one scheduled task. Anyone may call
//     it — the vault-event watcher, the drain, the commit pass, the UI.
//
//   - refresh() is async: recomputes NOW (does not wait for the
//     scheduler), looping until quiescent. Callers that must act on a
//     fresh picture (the commit pass, the drain) await it.
//
//   - filesInConflict(): the cached model's count (the badge's number) —
//     O(1); conflictBaseShaFor() reads the cached model for the commit pass.
//
//   - subscribe(cb) fires after a recompute whenever the PICTURE changed
//     (not only the number). Status bar, ribbon, Diff Panel and the
//     editor-tab cleaner subscribe.

import { Vault } from "obsidian";
import ConflictStoreV2 from "./conflict-store-v2";
import { buildConflictModel, type ConflictModel } from "./conflict-model";
import { calculateGitBlobSHA } from "../utils";

export interface ConflictAnalyzerDeps {
  vault: Vault;
  store: ConflictStoreV2;
  // Override microtask scheduler for deterministic tests (default
  // queueMicrotask). Tests inject a synchronous flushable scheduler.
  scheduleMicrotask?: (fn: () => void) => void;
  // The hash the conflict model uses (production: the worker's).
  computeSha?: (bytes: ArrayBuffer) => Promise<string>;
}

export type ModelChangeCallback = (count: number) => void;

export class ConflictAnalyzer {
  private readonly vault: Vault;
  private readonly store: ConflictStoreV2;
  private readonly scheduleMicrotask: (fn: () => void) => void;

  private cachedValue: number = 0;
  // The conflict model (owner, 2026-10-12): ONE read-only picture of the
  // ledger plus the disk, rebuilt on every recompute; the count is its
  // filesInConflict. Readers take it from here instead of re-deriving.
  private model: ConflictModel | null = null;
  private modelSignature = "";
  private readonly computeSha: (bytes: ArrayBuffer) => Promise<string>;
  private dirty: boolean = false;
  // True while a microtask is queued but hasn't fired yet. Prevents
  // bulk invalidate() from queueing N tasks for one debounce window.
  private scheduled: boolean = false;
  // Non-null while a recompute is actually running. flush() awaits
  // this; invalidate() does not re-schedule if it's set (the in-flight
  // run will re-arm via the post-await dirty-check loop below).
  private currentRun: Promise<void> | null = null;
  private readonly subscribers: Set<ModelChangeCallback> = new Set();

  constructor(deps: ConflictAnalyzerDeps) {
    this.vault = deps.vault;
    this.store = deps.store;
    this.scheduleMicrotask =
      deps.scheduleMicrotask ?? ((fn) => queueMicrotask(fn));
    this.computeSha = deps.computeSha ?? calculateGitBlobSHA;
  }

  // The commit pass's "unchanged?" reference for a file with a conflict
  // record (owner, 2026-10-12), read from the model in memory — the caller
  // refresh()es first. While the conflict is in force: its conflict-branch
  // version (conflictBase.sha; null = the branch records a deletion). Once
  // it is not (copies gone / equal to the base / only duplicates left):
  // undefined, so the file is compared with its baseline like any other and
  // a resolution made through the file system is sent in the same sync. A
  // record whose copy is not written yet (siblings == []) stays in force.
  conflictBaseShaFor(path: string): string | null | undefined {
    const entry = this.store.getCachedState().entries.get(path);
    if (entry === undefined) return undefined;
    if (entry.siblings.length === 0) return entry.conflictBase.sha;
    return this.model?.entries.get(path)?.inForce ? entry.conflictBase.sha : undefined;
  }

  // O(1). Sets the dirty flag. Schedules at most one debounced
  // recompute via the microtask scheduler. Back-to-back calls
  // coalesce into one scheduled callback.
  invalidate(): void {
    this.dirty = true;
    if (this.scheduled || this.currentRun !== null) return;
    this.scheduled = true;
    this.scheduleMicrotask(() => {
      this.scheduled = false;
      void this.runIfDirty();
    });
  }

  // O(1). Returns the cached count. UI surfaces (status bar, ribbon)
  // either subscribe() or check this after their own flush().
  filesInConflict(): number {
    return this.cachedValue;
  }

  // Subscribe to changes. The callback fires after a recompute when the
  // count OR the picture (a copy's state) changed — see runIfDirty.
  // Returns an unsubscribe function.
  subscribe(callback: ModelChangeCallback): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  // "Recompute NOW and let me wait" (owner, 2026-10-12) — with or without a
  // prior invalidate(): whoever needs a fresh picture to ACT on (commit,
  // drain, the pre-sync gates) calls just this. Bypasses the microtask
  // debounce; loops until quiescent so invalidate() calls landing during a
  // recompute are picked up.
  async refresh(): Promise<void> {
    this.dirty = true;
    while (this.dirty || this.currentRun !== null) {
      if (this.currentRun !== null) {
        await this.currentRun;
      } else {
        await this.runIfDirty();
      }
    }
  }

  // ── internals ─────────────────────────────────────────────────────

  private async runIfDirty(): Promise<void> {
    if (!this.dirty) return;
    if (this.currentRun !== null) {
      // A run is already in progress — await it. The post-await
      // dirty-check loop in flush() will start another if needed.
      await this.currentRun;
      return;
    }
    this.dirty = false;
    this.currentRun = (async () => {
      const newCount = await this.computeCount();
      const signature = this.signatureOf(this.model);
      // Subscribers hear a change of the PICTURE, not only of the number:
      // one of two copies resolved leaves the count at 1, but the panel
      // and the editor-tab cleaner must still react.
      const changed = newCount !== this.cachedValue || signature !== this.modelSignature;
      this.cachedValue = newCount;
      this.modelSignature = signature;
      if (changed) {
        // Snapshot so subscribers can unsubscribe during the loop
        // without invalidating iteration.
        for (const cb of [...this.subscribers]) {
          try {
            cb(newCount);
          } catch {
            // Best-effort: a throwing subscriber doesn't stop the rest.
          }
        }
      }
    })();
    try {
      await this.currentRun;
    } finally {
      this.currentRun = null;
    }
  }

  private async computeCount(): Promise<number> {
    // FILES IN CONFLICT, not conflict copies (owner, 2026-10-09): the badge
    // says how many files are kept from the server until resolved — now as
    // the conflict model sees them (owner, 2026-10-12): a file counts while
    // it has a LIVE tracked copy, i.e. on disk and different from its base.
    // A copy deleted or made equal to the base by hand stops counting as
    // soon as a recompute sees it; the drain then prunes the ledger.
    this.model = await buildConflictModel(
      { adapter: this.vault.adapter as never, computeSha: this.computeSha },
      this.store.getCachedState(),
      [],
    );
    return this.model.filesInConflict;
  }

  private signatureOf(model: ConflictModel | null): string {
    if (model === null) return "";
    const parts: string[] = [];
    for (const e of model.entries.values()) {
      for (const c of e.copies) parts.push(`${c.path}=${c.state}`);
    }
    return parts.sort().join("\n");
  }
}
