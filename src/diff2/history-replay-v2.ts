// V2 replay (DIFF-EDITOR.md §0.5.3) — RE-RUN COMMANDS. Parallel to the §1
// `history-replay.ts`, which dies at Phase 6 (its `syntheticRange` caret-trim is
// the #10 throwaway the explicit-`resolveCaret` model replaces).
//
// `scanHistoryV2` / `assessHistoryV2` / `replayStep` are PURE (parse + verify +
// classify, no CM6). `replayHistoryV2` is the CM6 EDGE: it drives a MOUNTED view,
// re-running each block exactly as the live editor produced it:
//   edit → view.dispatch(change + [setStructure(structure)?, resolveCaret(caret)?]
//          + userEvent:"input.type" + (newGroup ? isolateHistory.of("before")) +
//          replayDispatch.of(true))
//   undo → undo(view) ; redo → redo(view)
//
// This reproduces doc + structure + undo-depth + granularity + resolution caret
// (the 1b + mixed-recovery gates). The annotation strategy is the 1b spike's —
// `userEvent:"input.type"` on EVERY edit, `isolateHistory` ONLY on `newGroup`
// blocks — which is the superset that reproduces coalesced typing bursts (the
// mixed-recovery "isolate every block" strategy only works without bursts).
//
// The view must be a real (happy-dom / DOM) EditorView carrying the diff-pane-v2
// extensions (`history()` etc.). Per the gate spikes, undo/redo replay needs CM6's
// history machinery, so a headless `{state, dispatch}` target is NOT used here.

import { isolateHistory, redo, undo } from "@codemirror/commands";
import { ChangeSet, EditorSelection, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { resolveCaret, setStructure, toRangeSet } from "./diff-structure";
import {
  buildCommandBlock,
  parseBlock,
  replayDispatch,
  reseal,
  serializeBlock,
  verifyBlock,
} from "./history-log-v2";
import type { EditBlock, HistoryBlockV2 } from "./history-log-v2";

// Parse + verify the trustworthy PREFIX of `jsonl`, stopping at the first blank-
// after-content / unparseable / failed-checksum line (a torn final append leaves
// a clean prefix; everything past the tear is discarded).
export function scanHistoryV2(jsonl: string): {
  blocks: HistoryBlockV2[];
  stoppedAtCorrupt: boolean;
} {
  const blocks: HistoryBlockV2[] = [];
  for (const line of jsonl.split("\n")) {
    if (line.trim() === "") continue;
    const b = parseBlock(line);
    if (!b || !verifyBlock(b)) {
      return { blocks, stoppedAtCorrupt: true };
    }
    blocks.push(b);
  }
  return { blocks, stoppedAtCorrupt: false };
}

// ── §0.5.5 carousel — CONSERVATIVE compaction (pure) ─────────────────────────
//
// Remove ONLY dead history: groups that were undone AND whose redo branch was then
// truncated by a later edit, plus the undo commands that cancelled them. Reachable
// state — the live undo stack AND the live redo stack — is preserved, so after
// recovery the user can undo to the base AND redo exactly as before the crash
// (user 2026-06-20: "10 edits → undo 7 → +1 edit → exactly 4 survive").
//
// Simulate CM6's undo model over the clean prefix: a group = one `newGroup` edit +
// its `newGroup:false` continuations; undo moves the top group undo→redo; redo
// reverses; ANY edit clears the redo stack (the dead groups vanish). Then emit the
// live groups in CHRONOLOGICAL order — undoStack bottom→top, then redoStack
// top→bottom (redo pops the top, so top→bottom IS chronological) — followed by
// `undo × redoCount` to push the redo groups back onto the redo stack.
//
// POSITION-SAFETY (why dropping dead edits can't corrupt the survivors): undo is
// LIFO, so a dead group could only be popped after every later group was already
// undone — i.e. at the moment any surviving later edit was applied, the dead
// edits were fully reverted and absent from the doc. So every survivor's ChangeSet
// is already positioned against a doc that excludes the dead edits. seq is part of
// the checksum, so renumber via `reseal`. Replay-equivalent BOTH directions
// (undo-to-base + redo-to-top), proven by the lockstep oracle on the real log.
export function compactHistoryV2(jsonl: string): string {
  const { blocks } = scanHistoryV2(jsonl);
  const undoStack: EditBlock[][] = [];
  const redoStack: EditBlock[][] = [];
  let lastAt = "";
  for (const b of blocks) {
    if (b.kind === "edit") {
      lastAt = b.at;
      if (b.newGroup || undoStack.length === 0) undoStack.push([b]);
      else undoStack[undoStack.length - 1].push(b);
      redoStack.length = 0; // an edit truncates the redo branch → dead groups dropped
    } else if (b.kind === "undo") {
      const g = undoStack.pop();
      if (g) redoStack.push(g);
    } else {
      const g = redoStack.pop();
      if (g) undoStack.push(g);
    }
  }
  // chronological order of all reachable edits.
  const liveGroups: EditBlock[][] = [...undoStack, ...redoStack.slice().reverse()];
  const out: HistoryBlockV2[] = [];
  let seq = 0;
  for (const g of liveGroups) for (const e of g) out.push(reseal(e, ++seq));
  for (let i = 0; i < redoStack.length; i++) out.push(buildCommandBlock("undo", ++seq, lastAt));
  return out.length ? out.map(serializeBlock).join("\n") + "\n" : "";
}

// What the recovery dialog needs BEFORE committing to a replay (§3.5).
export interface HistoryAssessmentV2 {
  edits: number; // NET live count: #edit − #undo + #redo, clamped ≥0 (see below)
  stoppedAtCorrupt: boolean; // a corrupt block truncated the log → "recovered K of N"
  empty: boolean; // nothing to restore + clean log → stale session, NO modal
  firstBlockCorrupt: boolean; // corruption at block 1 → "0 edits", [Continue] disabled
}

// `edits` is the NET count `#edit − #undo + #redo`, not the raw edit-block count
// (carry-into-step-2 #3): a raw count reports a typed-then-undone session as
// non-empty and pops a bogus "N edits saved" modal. The net count is a HEURISTIC,
// not exact — CM6 coalesces a typing burst into ONE undo group, so a single `undo`
// can cancel several `edit` blocks (net over-reports by the burst length). It is
// only ever the modal's cosmetic "N" + the `empty` gate; the authoritative restore
// is the replay itself. `empty` (net 0 + clean log) is the one decision that
// matters: a fresh/stale session shows no modal.
export function assessHistoryV2(jsonl: string): HistoryAssessmentV2 {
  const { blocks, stoppedAtCorrupt } = scanHistoryV2(jsonl);
  // (bug-31/32) Count only `newGroup` edits — that is the live UNDO DEPTH, which is
  // what "edits saved" means to the user. CM6 coalesces a typing burst into ONE
  // undo group but the log keeps one edit block per keystroke (`newGroup:false`
  // continuations); counting ALL edit blocks over-reports wildly (the real log:
  // 275 edits / 133 newGroup → net 162, but only 20 live undo-groups). Each newGroup
  // pushes a group (+1); undo moves one group to the redo stack (−1); redo reverses
  // (+1); truncation clears only the redo stack (never undo) → not in this formula.
  // Result === CM6's undoDepth after replay.
  let net = 0;
  for (const b of blocks) {
    if (b.kind === "edit") net += b.newGroup ? 1 : 0;
    else if (b.kind === "undo") net -= 1;
    else net += 1; // redo
  }
  const edits = Math.max(0, net);
  return {
    edits,
    stoppedAtCorrupt,
    empty: edits === 0 && !stoppedAtCorrupt,
    firstBlockCorrupt: blocks.length === 0 && stoppedAtCorrupt,
  };
}

// Pure classifier (§0.5.3): a block maps to one replay action.
export type ReplayAction = "dispatch" | "undo" | "redo";
export function replayStep(block: HistoryBlockV2): ReplayAction {
  return block.kind === "edit" ? "dispatch" : block.kind;
}

export interface ReplayResultV2 {
  replayed: number; // blocks applied (edit + undo + redo)
  stoppedAtCorrupt: boolean; // stopped before EOF on a corrupt block
  // Replay STOPS (does not throw) at the first block whose recorded change can't apply to the
  // current doc — a divergence (the doc + base/sibling are the ground truth; the user re-resolves
  // the rest). Null when the whole log replayed cleanly. The caller logs this for monitoring.
  stoppedAtError: { block: number; seq: number; docLen: number; message: string } | null;
}

// EDGE: replay `jsonl` into a mounted `view`. The caller MUST pause its history-
// recording listener around this call: edit re-dispatches carry
// `replayDispatch.of(true)`, but `undo(view)`/`redo(view)` build their own
// un-annotatable transactions — so a `replaying` flag (step-2 wiring) is what
// keeps those out of the log. Returns counts; the final caret comes from
// `cursor.json` (§2.9), NOT from replay.
export function replayHistoryV2(view: EditorView, jsonl: string): ReplayResultV2 {
  const { blocks, stoppedAtCorrupt } = scanHistoryV2(jsonl);
  // ONE time for every replayed edit (2026-11-17). CM6 history joins a
  // coalescing edit to the previous group only within newGroupDelay
  // (500 ms) of it, by the transaction's time — the wall clock by
  // default. A pause of the process between two replayed edits (a busy
  // machine, a slow phone) then split a group, and the replay ended with
  // more undo steps than the session it reproduces. With a shared time
  // the groups come from the log alone: `newGroup` blocks isolate, the
  // others coalesce — as they did live.
  const replayTime = Date.now();
  let stoppedAtError: ReplayResultV2["stoppedAtError"] = null;
  let i = 0;
  for (; i < blocks.length; i++) {
    const block = blocks[i];
    const docLenBefore = view.state.doc.length;
    try {
    const action = replayStep(block);
    if (action === "undo") {
      undo(view);
      continue;
    }
    if (action === "redo") {
      redo(view);
      continue;
    }
    const b = block as EditBlock;
    const effects = [];
    if (b.structure) effects.push(setStructure.of(toRangeSet(b.structure)));
    if (b.caret) effects.push(resolveCaret.of(b.caret));
    // §0.5.x cursor fidelity — an ORDINARY edit carries `sel` (before/after selection)
    // so the reconstructed CM6 history has the SAME per-step undo/redo selections as
    // live (the wander fix). The BEFORE is restored ONLY at a group boundary
    // (newGroup) — that's where CM6 captures a group's startSelection (the undo
    // target); it's set as a NO-HISTORY tx so it doesn't create its own undo step. A
    // coalescing edit just rides the AFTER. RESOLUTIONS keep `caret`/resolveCaret
    // (no `sel`); legacy blocks without `sel` fall back to today's map-only behavior.
    if (b.sel && b.newGroup) {
      view.dispatch({
        selection: EditorSelection.range(b.sel.before.a, b.sel.before.h),
        annotations: Transaction.addToHistory.of(false),
      });
    }
    const annotations = b.newGroup
      ? [Transaction.userEvent.of("input.type"), isolateHistory.of("before"), replayDispatch.of(true), Transaction.time.of(replayTime)]
      : [Transaction.userEvent.of("input.type"), replayDispatch.of(true), Transaction.time.of(replayTime)];
    // `change` is stored as ChangeSet.toJSON() (what the Phase-6 updateListener
    // reads from `tr.changes`); reconstruct the ChangeSet before re-dispatch.
    view.dispatch({
      changes: ChangeSet.fromJSON(b.change),
      ...(b.sel ? { selection: EditorSelection.range(b.sel.after.a, b.sel.after.h) } : {}),
      effects,
      annotations,
    });
    } catch (e) {
      // STOP, don't throw — replay only as far as it's safe. A divergence here means a later
      // block can't apply; the doc + base/sibling snapshots are the ground truth, so we keep
      // the safe prefix and let the user re-resolve the rest. (Crash here would brick the view.)
      stoppedAtError = { block: i, seq: (block as EditBlock).seq ?? -1, docLen: docLenBefore, message: String(e) };
      break;
    }
  }
  return { replayed: i, stoppedAtCorrupt, stoppedAtError };
}
