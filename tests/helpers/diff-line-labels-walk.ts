// The tests' oracle for the diff editor's gutter numbers: the pure §1.10 /
// §2.2.10 "sibling-wins" logic as a FULL WALK from line 1. Production never
// walks — the gutter uses the per-line formula in src/diff2/diff-line-numbers.ts
// (getDiffLineNumber / gutterCellAt over lineNumberIndex), and the property
// tests pin that formula EQUAL to this walk on every line. Kept here, not in
// src/, because only tests call it.

import type { Text } from "@codemirror/state";
import type { VerRange } from "../../src/diff2/diff-model";
import type { LineLabel } from "../../src/diff2/diff-line-numbers";

export function computeLineLabels(doc: Text, ranges: VerRange[]): Map<number, LineLabel> {
  // classify each ver-block line: which side, and whether it's the BARE terminal
  // (an empty terminal line — gets no number). EOL-less terminal lines have
  // content ⇒ not bare ⇒ numbered.
  const role = new Map<number, { ver: 1 | 2; bareTerminal: boolean }>();
  for (const r of ranges) {
    const firstLine = doc.lineAt(r.from).number;
    const termLine = doc.lineAt(r.to - 1).number;
    for (let n = firstLine; n <= termLine; n++) {
      const isTerminal = n === termLine;
      const bareTerminal = isTerminal && doc.line(n).length === 0;
      role.set(n, { ver: r.ver, bareTerminal });
    }
  }
  // §1.10 / §2.2.10 "sibling-wins": ONE through-counter advanced by normal + ver2
  // (the sibling sequence); a ver1 (local-only) line is numbered in PARALLEL,
  // continuing from the line above (through + offset) WITHOUT advancing through.
  // (My earlier base-file `ours` counter was a divergence — §1.10 numbers ver1 as
  // through+offset = CM6-line# − ver1-lines-above, NOT the base file's own #.) The
  // text carries NO sign here; the −/+ side glyph is rendered by the gutter marker.
  const out = new Map<number, LineLabel>();
  let through = 0; // last normal/ver2 number emitted
  let ver1Offset = 0; // parallel position within the current ver1 run
  for (let n = 1; n <= doc.lines; n++) {
    const r = role.get(n);
    if (r?.bareTerminal) continue; // hidden terminal — no number, counters unchanged
    if (r?.ver === 1) {
      ver1Offset += 1;
      out.set(n, { text: String(through + ver1Offset), side: "ver1" });
    } else {
      // normal or ver2 → advance the through-counter; end any ver1 run.
      through += 1;
      ver1Offset = 0;
      out.set(n, { text: String(through), side: r?.ver === 2 ? "ver2" : "normal" });
    }
  }
  return out;
}
