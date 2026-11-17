# Architecture

The map of the codebase and its design docs. Read on demand — this file is not loaded
into every Claude Code session (that's deliberate: it keeps the always-on `CLAUDE.md`
small). For behavioral rules, see the root `CLAUDE.md`. For module-specific constraints,
see `.claude/rules/` (they load automatically by path).

## Layers at a glance

- **`src/sync2/`** — the sync engine: change detection, batching, the drain (`drainOnce`:
  pull and push in one pass, conflicts, crash-recovery via journal + progress log), the
  conflict store, atomic writes. Canonical spec: `tasks/SYNC2-NEW-DRAIN.md` (routing map:
  `tasks/SYNC2-MASTER-PLAN.md`); `SYNC2.md` for everything the SWITCH did not replace.
- **`src/diff2/`** — the conflict-resolution UI on top of pseudo-merge mode. Purely
  additive; depends on `sync2`, never the reverse.
- **`src/worker/`** — the Web Worker orchestra (CPU pool + one dedicated network worker);
  keeps hot-path CPU work and every GitHub HTTP call off the main thread.
- **`src/github/`** — the thin GitHub REST client.
- **`src/errors.ts`** — the `SyncError` class hierarchy.

**`main.js` at repo root is the build output Obsidian loads** (`manifest.json` points at
it) — it is not source.

## Design-doc map (which spec covers what)

- **User-facing overview, installation, settings reference, conflict-resolution UX, migration from other plugins**: [`README.md`](../README.md).
- **Per-release notes — RELEASES ONLY** (Keep-a-Changelog format): [`CHANGELOG.md`](../CHANGELOG.md). Per-shipped-version notes, NOT day-to-day development progress. README links here for "What's new"; do NOT add per-release notes back into README. New release → add a section to `CHANGELOG.md` and bump the version in `package.json` + `manifest.json` + `manifest-beta.json` + `versions.json`.
- **Development-path log** (living, compact milestone summary of the diff2 build): [`docs/BUILDLOG.md`](./BUILDLOG.md). One distilled entry per milestone — the *why*/shape that's hard to get from `git log`. The detailed path IS the commit messages (CLAUDE.md §7); BUILDLOG is their narrative. The live "where are we now" pointer is instead memory `project-diff2-resume-point` + `docs/tasks/DIFF-EDITOR-V2.md`.
- **Canonical spec for the conflict-resolution ALGORITHM** — the abstract pseudo-merge model: sibling files, per-device conflict branches, the three kinds of conflict, auto-merge strategies, editing-while-in-conflict, full scenario walk-throughs (A–E), and what the algorithm deliberately does NOT promise: [`docs/PSEUDO-MERGE-MODE.md`](./PSEUDO-MERGE-MODE.md). Read this to understand *what* pseudo-merge does and *why*, independent of implementation. Section numbers: §1–4 (problem + git model + core idea), §5 (three kinds of conflict), §6 (auto-merge strategies), §7 (editing while in conflict), §8 (scenarios A–E), §9 (non-promises), §10 (glossary).
- **Canonical spec for the sync ENGINE** — how the algorithm is realised on top of the GitHub REST API: architecture layers, crash-recovery protocols (three-step / five-step atomic writes, recovery sweep, tail re-check), cross-platform contracts, push pipeline (pre-flight validation, pending-deletions queue, push-queue depth signal — ⚠️ the first two DIED at Phase 5.5 THE SWITCH; Layer 2 subsumes pre-flight, and the vault-step's canonical write plus an honest baseline replace pending-deletions), typed error hierarchy, skip-class discipline, Worker orchestra, SHA-first reconcile, modify-in-place, plugin reload, self-update marker protocol: [`docs/SYNC2.md`](./SYNC2.md). **Read this first** when working on anything under `src/sync2/`, `src/errors.ts`, `src/worker/`, the GitHub client (`src/github/client.ts`), or any test that exercises the engine. Code comments cross-reference its section numbers (`SYNC2 §1` architecture, `§2.4`/`§2.5` staging + recovery, `§2.8` tail re-check, `§3` cross-platform, `§4.1` pre-flight, `§4.2` pending-deletions, `§5` error taxonomy, `§6` skip-class, `§7` field postmortems (incl. `§7.8` plugin-js/adoption HEAD-vs-file-change-date tie-break (⚠️ `getLatestCommitDateForPath` deleted at THE SWITCH; the drain reads dates via `getCommitInfoForPath`), `§7.9` push→record crash marker, `§7.10` eventually-consistent head-read → chaining + monotonic-head guard + 422 reconcile-retry), `§8` worker orchestra, `§9` SHA-first, `§10` modify-in-place, `§11` plugin reload, `§12` self-update marker, `§13` dot-space scope D1-D7 (the two managed `.gitignore` sections, discovery passes, the Pass-2 belt, the recorded divergence from git)). When a SYNC2 mechanism realises an algorithmic guarantee, SYNC2.md cites PSEUDO-MERGE-MODE.md back.
- **Diff2 widget design** (the conflict-resolution UI/UX on top of pseudo-merge mode; `src/diff2/`). The canonical specs:
  - [`docs/tasks/DIFF-EDITOR-V2.md`](./tasks/DIFF-EDITOR-V2.md) — **the diff-edit MODEL + interaction**. The model is a CM6 document with a protected terminal `\n` per ver-block (an empty ver is a real `"\n"`, rendered `height:0` off-focus) + an Inclusive RangeSet `{ver,group}` (`diff-structure.ts`). It is a **"text + Ranges"** model: a live `transactionFilter` computes the resolve / merge / auto-resolve cascade ONCE and records `(change, structure, caret)`, so undo/redo + replay just re-APPLY the recorded change and never re-run the diff (this is what keeps undo/redo balanced and replay deterministic).
  - [`docs/tasks/DIFF-EDITOR.md`](./tasks/DIFF-EDITOR.md) — **the representation-independent commit / recovery / autosave layer**: append-log REDO autosave (`history.jsonl` + snapshots + `cursor.json` + `meta.json`), the **7-step pair-atomic `[←]` `commit7Step`** (a `done.json` barrier hashing the staged bytes + the A–K recovery matrix), and the keyboard hotkeys + byte-match rule the model relies on.
  - [`docs/DIFF2_IMPLEMENTATION_PLAN.md`](./DIFF2_IMPLEMENTATION_PLAN.md) — the surrounding UX architecture: conflict / history / deleted views (R2.2–R2.4), the Deleted bin (R3 — its storage was re-platformed onto
    `sync_store` + `deleted.json` in 2026-09, see HISTORY-DELETED §5.2.1), external-tool integration (R6), the R7.11 exit protocol with proactive sibling cleanup, crash resilience (R8).
  - [`docs/tasks/HISTORY-DELETED.md`](tasks/DIFF-EDITOR-HISTORY-DELETED.md) — **the CANONICAL spec for the History mode (Phase 7) and Deleted mode (Phase 9b)** — the two still-unbuilt diff2 modes. Consolidates + SUPERSEDES the scattered sources for these two modes: PLAN R2.3/R2.4 + feasibility §10/§11 (those now carry a one-line pointer here). Covers the data-source model (`.push-queue` / the Deleted bin / GitHub `listCommitsForPath`), the History↔Deleted mirror (base/sibling roles), shared machinery (one-sided recovery, `resolveOrDeleteUnchangedSide` factoring, write-set open-guard), verified code-state (what's built vs. stub), sequencing, and open decisions. **Read this FIRST when working on History/Deleted.** ⚠️ §5.2.1 is the CURRENT bin design — `.trash/<id>/vault/` + `TrashStore` + `trash-recovery` were deleted 2026-09-21; bytes now live in `sync_store`, the index in `.runtime/deleted.json` (`src/diff2/deleted-store.ts`), retention is a prune at the end of a successful drain, and an open diff-editor holds its subject. The PLAN's R3 prose describes the REMOVED storage. The History cache (TODO 63, 2026-11-15): versions opened in History live in `sync_store` too, held by one `.runtime/history/<tab>.json` per open tab, which also keeps the file's whole list of GitHub versions (`src/diff2/history-cache.ts`, `src/diff2/history-list.ts`) — §4.4.
  - [`docs/tasks/done/DIFF-EDITOR-TODO.md`](./tasks/done/DIFF-EDITOR-TODO.md) — the live bug/improvement backlog (**read FIRST** when fixing a diff-editor bug). [`docs/tasks/DIFF-EDITOR-V2-ANALYSIS.md`](./tasks/DIFF-EDITOR-V2-ANALYSIS.md) — the architecture analysis.

  When working on `src/diff2/`, read these together with [`docs/PSEUDO-MERGE-MODE.md`](./PSEUDO-MERGE-MODE.md) (the conflict-resolution algorithm diff2 renders) and [`docs/SYNC2.md`](./SYNC2.md) (the sync engine), which the specs cross-reference for Phase A/B, the byte-match rule, staging protocols, filesystem-authoritative resolution, scenarios, cross-platform contracts, and the push pipeline.

- **Engine workstream specs** (each canonical for its slice; status in [`docs/tasks/STATUS.md`](./tasks/STATUS.md)):
  [`SYNC2-NEW-DRAIN.md`](./tasks/SYNC2-NEW-DRAIN.md) (the drain algorithm, §II.16 progress + summary),
  [`SYNC2-DOT-FILES-REFACTOR.md`](./tasks/SYNC2-DOT-FILES-REFACTOR.md) (dot-space scope, §3.4 unconditional rules + self-protection guards),
  [`SYNC2-PLUGIN-UPDATE-COMPAT.md`](./tasks/SYNC2-PLUGIN-UPDATE-COMPAT.md) (plugin reloads, held updates, self-update, plugin notices §4.3),
  [`SYNC2-COMMIT-PASS-PERF.md`](./tasks/SYNC2-COMMIT-PASS-PERF.md) (commit-pass cost, forecast-based commit notices),
  [`SYNC2-FIX.md`](./tasks/SYNC2-FIX.md) (§12 sync_store, R3b interaction points), [`SYNC2-MASTER-PLAN.md`](./tasks/SYNC2-MASTER-PLAN.md) (phases and gates).
- **Log viewer** (the plugin's own log inside Obsidian): [`docs/tasks/LOG-VIEWER.md`](./tasks/LOG-VIEWER.md).
- **Root `.gitignore` editor** (Settings → .gitignore, behind a warning): [`docs/tasks/GITIGNORE-EDITOR.md`](./tasks/GITIGNORE-EDITOR.md).

Behaviour described in these two specs is locked in by the unit + integration suites. If you change anything in the engine and a spec disagrees, fix the code OR update the spec — don't let them drift. Algorithm changes land in PSEUDO-MERGE-MODE.md; implementation changes land in SYNC2.md.

## Log levels (owner, 2026-10-08)

The log is for someone debugging alone, later — so the level says what kind of thing happened:

- **ERROR** — something failed. **Every error the user is SHOWN** (a Notice, red text in a
  pane, a tab that closes itself after a failure) is also logged as ERROR, with the
  reason. Also: a token that was there and is gone.
  A Sync that STOPPED (network, timeout, auth, 3 failed pushes) is an ERROR at the place
  that started it (`syncAll click failed`, `Interval drain failed`, `… command failed`); a
  file the drain could not write or apply is its own ERROR line, `Sync2: files that could
  not be applied` (owner, 2026-10-24) — never only a field of the INFO summary.
- **WARN** — not a failure of the system, but **unexpected information that changes the
  normal course**: a file not found, a version that is a deletion, a conflict cancelled,
  a write refused because the file changed meanwhile, a command run while not configured,
  a timeout, no network.
- **INFO** — the normal course.

**WARN is also everything the plugin did ON ITS OWN that a person may later wonder about**
(owner, 2026-10-24) — so that the log viewer filtered to WARN + ERROR answers "what happened?"
without scrolling the whole log:
- something **blocked, skipped, held, deferred or refused** (a sync not started because one is
  running, a held plugin update, a batch entry skipped, a sync paused by a `.gitignore` conflict);
- something **discarded or removed** (unsaved editor work dropped, a conflict copy removed, a
  Deleted-bin record dropped, a plugin removed by sync);
- something **replaced, renamed, rewritten or fallen back to a default** (a file name sanitized, a
  conflict copy replaced, a fallback API path, a value replaced by its default);
- **every conflict event** — a manual conflict appearing, and EVERY automatic resolution of a
  collision (3-way merge, "newer file wins", "repository wins", edit beats delete, plugin files by
  version): the natural course is no conflicts at all, and the user may not have wanted the rule's
  choice (`Conflict resolved automatically` with `how`);
- **the user's data modified by the plugin ON ITS OWN** (owner, 2026-10-25) — our blocks added to
  or repaired in a `.gitignore`, nested `.gitignore` files merged into `<vault>/.gitignore`,
  markdown cleaned up by auto-canonicalize (CRLF/BOM/trailing newline), a file in conflict that
  diff3 resolved itself from changes on BOTH sides.

**A change from ONE side is not a modification** (owner, 2026-10-25): pulling or pushing what
the user changed on one device is the transfer of the user's own change — **INFO**. So is an
update arriving for a plugin that is disabled here (`BRAT-style reload skipped: plugin not
enabled`). A plugin REMOVED by sync stays WARN: it is unloaded from the running Obsidian.

**The plugin's own bookkeeping is INFO** — not something "done on its own" in the sense above,
because it changes no file. Example (owner, 2026-10-25): the drain's Layer 2 corrections — its
record of what the server holds, corrected against the live tree (for any path) — are ONE INFO
line per drain (`Remote check: the change list corrected against the server` with `count` and
`paths`). It used to be a WARN per file: the first sync after "Sync configs" is switched on
corrects the record of every config file the server already holds — 35 WARN lines about the
plugin's own records. The per-path detail stays in the drain result.

The `HTTP <method> <what> … status=N` line of every GitHub request (`httpLogLevel` in
`src/github/client.ts`): 2xx/3xx → INFO; 404, 409, 410, 422 and other 4xx → WARN; 429, or
403 with the rate limit used up / a `Retry-After` → WARN; 401, 403 otherwise, 5xx → ERROR. A
request with no response at all (no network, a timeout) → WARN `HTTP … failed after Nms:
<reason>`.

## Module layout (`src/`)

```
src/
├── main.ts                          # Plugin entry; commands, ribbons, IntervalScheduler wiring,
│                                    #  resetPluginState (calls renameVaultSiblingsToUnresolved
│                                    #  before clearAll), pushPluginsDataJsonCached
├── gi.ts                            # GI (gitignore matcher) — path-browserify, mobile-safe
├── logger.ts                        # JSONL log file (<vault>/<id>-<device label>.log) + console mirror tagged [ges];
│                                    #  an in-memory ring of the last LOG_RING_SIZE exact lines with
│                                    #  sequence numbers + subscribe() — the log viewer's live feed
├── log-viewer/                      # LOG-VIEWER (docs/tasks/LOG-VIEWER.md), opened ONLY from
│   │                                #  Settings → Logging → View log
│   ├── log-parse.ts                 # JSONL → entries (raw lines kept, marked); mergeWithRecent: the
│   │                                #  file + the logger's ring (longest prefix-of-ring = suffix-of-file;
│   │                                #  a newer ring with no overlap → GAP)
│   ├── log-format.ts                # the text table "date | time | level | message", data under the
│   │                                #  message; level marks for colour; entryColumns for the filter
│   ├── log-filter.ts                # the "|" column filter + case / whole word (any script) / regexp
│   ├── log-load.ts                  # stat-first read behind the 10 MB limit
│   ├── log-model.ts                 # openLog / renderLog / LiveFeed / renderAppend — the testable half
│   ├── log-viewer-panel.ts          # the window's content (read-only CM6): filter bar, search toggle,
│   │                                #  copy, live tail + auto-scroll rules, window migration (setRoot)
│   ├── log-viewer-view.ts           # desktop host: a tab opened in its own pop-out window
│   ├── log-viewer-modal.ts          # phone host: a full-screen modal above Settings
│   └── log-open-target.ts           # reveal / popout / modal choice
├── gitignore-editor/                # the root .gitignore editor (docs/tasks/GITIGNORE-EDITOR.md),
│   │                                #  opened ONLY from Settings → .gitignore → Open, after a warning.
│   │                                #  Not a normal tab: Obsidian hides dotted paths (no TFile)
│   ├── gitignore-warning.ts         # the warning shown EVERY time before the editor opens
│   ├── gitignore-editor-panel.ts    # textarea + [Cancel]/[Save]: unchanged → no write; changed on
│   │                                #  disk meanwhile → refused, the text kept
│   ├── gitignore-editor-view.ts     # desktop host: a tab in its own pop-out window
│   └── gitignore-editor-modal.ts    # phone host: a full-screen modal above Settings
├── bring-to-front.ts                # [Open] for an already open window: raise the pop-out
│                                    #  (electronWindow) or close Settings over a main-window tab
├── token-expired-flag.ts            # E1 (TODO §5/§35): sticky .runtime/.token_expired marker
│                                    #  (in-memory authoritative + file mirror; file stores the
│                                    #  401/403 class tag). authErrorKind + tokenExpiredMessage +
│                                    #  onTransition hook (drives the red status-bar/ribbon UI)
├── status-bar-model.ts              # E2 (TODO §6-7): pure statusBarSuffix +
│                                    #  statusMenuState + buildStatusMenu (status-bar text + menu)
├── sync-progress-model.ts           # NEW-DRAIN §II.16: pure progressNoticeText +
│                                    #  syncSummaryText. Every rule here is about what to
│                                    #  HIDE (a zero line, an empty clause), and absence is
│                                    #  what eyeballing a running sync cannot check
├── utils.ts                         # hasTextExtension, retry helpers, calculateGitBlobSHA,
│                                    #  isRetriableStatus / isWriteRetriableStatus / isRetriableError,
│                                    #  describeError (typed-error extractor used by safeStringify),
│                                    #  retryUntil (stops on the CancelSignal), encodeBase64 — native
│                                    #  Uint8Array.toBase64 or chunked btoa; Obsidian's arrayBufferToBase64
│                                    #  builds one string per byte and dies above 128 MiB
├── cancel-signal.ts                 # CancelSignal: ONE per plugin load (main.ts), fired by cancelDrain,
│                                    #  reset at every drain start. Listened to by retryUntil, NetworkBoundary
│                                    #  and WorkerClient.httpRequest (aborts the request in flight)
├── explorer-click.ts                # File-tree click while one of OUR tabs is active: focus the main-area
│                                    #  tab that already shows the file (sidebars excluded)
├── errors.ts                        # SyncError class hierarchy: NetworkError, CancelledError (→ drain
│                                    #  status "cancelled"), GithubAPIError + 6 status subclasses
│                                    #  (BlobTooLargeError = GitHub's 422 "too large": final, deliberately
│                                    #  NOT a ValidationError, whose 422 restarts the batch), PlatformError,
│                                    #  StaleStateError, the drain's own CompareWrongFiles/…NotInRepo errors,
│                                    #  makeGithubAPIError dispatcher. SYNC2 §5.
├── github/client.ts                 # Thin requestUrl wrapper, retryUntil; throws via makeGithubAPIError;
│                                    #  getContentsAtRef does Blobs-API fallback for >1MB files (SYNC2 §7.6);
│                                    #  every HTTP call routes through WorkerClient.httpRequest when one is wired;
│                                    #  createBlob answers "too large" with ONE attempt → BlobTooLargeError
├── settings/
│   ├── settings.ts                  # GitHubSyncSettings + DEFAULT_SETTINGS (syncStartsWithCommit,
│   │                                #  showCommitRibbonButton, consolidateCommits, maxAutoMergedFileSizeKb)
│   ├── log-size.ts                  # "Clean logs" description: the live log size, "1.2 MB (1 234 567 bytes)"
│   ├── auto-merge-size.ts           # "Max size of auto-merged files": field text → KB (0 = auto-merge OFF;
│                                    #  emptied / negative / non-numeric → 0) and KB → the engine's byte limit.
│                                    #  Old key maxAutoMergeSizeBytes ignored
│   ├── toggle-rules.ts              # "Sync plugins data.json" is SUBORDINATE to "Sync configs":
│   │                                #  parent OFF forces it off + greys it, ON only makes it
│   │                                #  reachable. Pure, because tab.ts has no render harness.
│   └── tab.ts                       # Settings UI (trim onChange, Reset modal, GitHub sync status section,
│                                    #  + the `.gitignore` section: [Check now] and the root-file editor).
│                                    #  Conflict resolution group: "Max size of auto-merged files").
│                                    #  ⚠️ ToggleComponent.setValue FIRES onChange (verified vs
│                                    #  obsidian.asar) — driving one toggle from another needs a guard.
├── worker/                          # Web Worker orchestra (SYNC2 §8). esbuild emits each entry
│   ├── types.ts                     #  point as an IIFE, inlines as string via `define`, runtime wraps in Blob URL.
│   ├── cpu-worker.ts                # CPU pool: decode-base64, compute-git-blob-sha (WASM SHA-1; `sha1-engine`
│   │                                #  reports which one runs), merge-text (bundles node-diff3)
│   ├── network-worker.ts            # Single dedicated thread; native fetch executor for every GitHub HTTP call;
│   │                                #  one AbortController per request in flight, `http-abort` cancels it
│   └── worker-client.ts             # Main-thread controller; pool dispatch, request-id multiplex, terminate,
│                                    #  fallback. ⚠️ ONE instance, owned by main.ts and handed to everyone
│                                    #  (BatchWriter's own `new WorkerClient()` leaked 5 workers per reload).
│                                    #  Carries the CancelSignal: a cancel aborts httpRequest in flight
└── sync2/
    │  ⚠️ THE ENGINE WAS REPLACED WHOLESALE at Phase 5.5 THE SWITCH
    │  (2026-08-31, +1317/−15861): the manager's own drain, push-queue,
    │  tree-builder, conflict-store v1, conflict-classifier,
    │  conflict-detection, push-inflight and pending-deletions-store are
    │  DELETED. The live path is: sync2-manager (thin shell) → drainOnce
    │  → buildDrainDeps. Canonical spec: docs/tasks/SYNC2-NEW-DRAIN.md
    │  (+ SYNC2-MASTER-PLAN.md as the routing map over all six docs).
    │
    ├── sync2-manager.ts             # THIN SHELL (~650 lines): syncAll/syncFile/commitOnly/
    │                                #  commitFile/resumeQueue, the R3a commit singleton with its
    │                                #  coalescing bell (SYNC2-FIX §6), the H3 drain-collapse flag,
    │                                #  DrainStatus channel, cancelDrain (fires the CancelSignal) +
    │                                #  wasLastDrainCancelled, MainHeadGuard (§7.10), zero-byte restore
    │                                #  guard, drain-result → UI mapping. Every drain AND every commit
    │                                #  pass first checks the repo identity (a switch drops the journal
    │                                #  and the progress log); the commit pass then replays the
    │                                #  progress log (drainOnce replays it at its own start)
    ├── drain.ts                     # THE ENGINE: drainOnce() — rolling base, batch loop, Layer 2,
    │                                #  STEP1/2/3 conflicts, FINALIZE, Vault-step, the epilogue
    │                                #  (baselines/hot anchor/journal.clear), §12.5 sweep at both
    │                                #  boundaries, bare-repo Contents-API seed
    ├── drain-deps.ts                # Production composition: makeDrainClient (GithubClient →
    │                                #  DrainClient; 404/409 → bare-repo null; every method forces
    │                                #  retry), MainHeadGuard, buildDrainDeps
    ├── drain-journal.ts             # §V ping-pong tracked-files-{a,b}.json (crash story of one drain)
    ├── vault-step-progress.ts       # NEW-DRAIN §II.19: .runtime/vault-step-progress.jsonl — one line per
    │                                #  file the Vault-step finished (written / deleted / already held),
    │                                #  replayed into the baselines at the next start, cleared after the
    │                                #  epilogue. What makes a cancel, a kill and a dead battery resume alike
    ├── diff3.ts                     # _diff3: §II.1 rules 2-4 + rule 7 size gate; verdicts
    │                                #  file / manual-conflict / plugin-dispatch
    ├── discovery.ts                 # §II.12 Layer 1: compare-first + full-tree fallback,
    │                                #  DELETED_SHA_HASH, getCommitInfoForPath
    ├── tree-accumulator.ts          # §II.15: inline content behind a round-trip PROOF, base_tree
    │                                #  chaining, UploadedBlobs resume, deletion-entry guard; text
    │                                #  ≥ 1 MB goes through createBlob (utf-8, SHA-guarded) so the
    │                                #  resume covers it too
    ├── sync-store.ts                # .runtime/sync_store/{sha} content-addressed blobs;
    │                                #  hash-on-load, sizeOf (stat-only), §12.5 sweep
    ├── batch-writer.ts              # §12.4 batch birth: meta.json BEFORE blobs, .attempted-commit;
    │                                #  `workerClient` is a REQUIRED dep (no hidden default pool)
    ├── get-batch.ts                 # R3b Peterson claim protocol + crash repair + stale-claim sweep
    ├── batch-metafile.ts            # meta.json codec; sha:null IS the deletion sentinel
    ├── queue-sha-index.ts           # findChanges dedup reference over the queue (DELETED sentinel)
    ├── batch-history-source.ts      # History's local versions over the new queue format
    ├── conflict-store-v2.ts         # .runtime/conflicts.json: Map<path,{conflictBase,siblings[]}>
    │                                #  — the DRAIN's ledger + cached view; isTrackedCopy (saved ∪
    │                                #  in-memory ∪ ANNOUNCED), announceCopy, removeIfUntracked
    ├── process-conflicts.ts         # §III reconciler, DRAIN ONLY: tracked>synthetic dedup
    │                                #  (survivorOf), copy==base prune, transition-only record prune
    ├── sibling-tx.ts                # §II.11 crash-safe sibling replace (mark transaction)
    ├── conflict-siblings.ts         # buildSiblingFilePath / parseSiblingFilename / isConflictPair /
    │                                #  scan (the ONE naming truth); saveConflictSiblingFile ANNOUNCES
    ├── vault-file-reader.ts         # The drain's live vault surface: stat/readBinary/atomicWriteFile
    │                                #  (+ pull-side canonicalize, and the same canonicalize the drain's
    │                                #  samePulledForm compares with — §II.20) / bin-capturing remove
    ├── network-boundary.ts             # §II.10 bounded backoff + the .sync_network_error mark
    ├── reset.ts                     # RESET-PLUGIN core: drain guard → marker → rmdir .runtime
    ├── hot-metadata.ts              # 2-slot ping-pong metadata-{a,b}.json (monotonic seq)
    ├── file-baselines.ts            # 64 FNV-1a cold buckets + MRU; group ops are the PRIMARY API
    ├── interval-scheduler.ts        # Periodic tick + onload startup (testable in isolation);
    │                                #  fullSync(reason) — "interval" makes the too-large notice quiet
    ├── change-detector.ts           # Vault walk + findChanges + the queue-dedup bridge;
    │                                #  isSyncable (D6/D7) + the Pass-2 belt. SYNC2 §13.
    │                                #  MAX_SYNC_FILE_BYTES = 40 000 000 (GitHub's MEASURED blob ceiling,
    │                                #  NEW-DRAIN §II.21), gated AFTER isSyncable → onTooLarge
    ├── dot-space.ts                 # The opt-in set: `!`-rule classification (§4.2),
    │                                #  readRootGitignore, walkDotDir. Shared by the change
    │                                #  scan and diff2's conflicts panel. SYNC2 §13.3
    ├── cross-platform.ts            # sanitizeFilename (12 forbidden ASCII → Unicode),
    │                                #  encodePathForGithub, safeRename, removeIfPresent (three
    │                                #  deleters of copies: "already gone" = done). SYNC2 §3.
    ├── semver.ts                    # THE single semver comparison (§28 + PLUGIN-UPDATE-COMPAT).
    │                                #  Returns `null`, never 0, for anything unparseable — a tie
    │                                #  and "I cannot tell" must not share a value, because every
    │                                #  caller treats them oppositely
    ├── gitignore-markers.ts         # §5.11 marker shape + the YIELD rule: the BEGIN line carries
    │                                #  the plugin VERSION, an older build leaves a newer-stamped
    │                                #  file entirely alone. What is frozen is the RECOGNIZER
    │                                #  (regexp, version group optional) — not the literal, so every
    │                                #  pre-stamp file still reads as ours. END stays unversioned:
    │                                #  two carriers of one value need a disagreement rule nothing
    │                                #  can supply
    ├── held-plugins.ts              # PLUGIN-UPDATE-COMPAT Фаза 2: what it means for a plugin
    │                                #  update to be HELD on THIS device. The unit is the FOLDER,
    │                                #  matched SEGMENT-wise (`templater-extras` is not `templater`);
    │                                #  held paths are invisible in BOTH directions; decideHold
    │                                #  fails OPEN on a corrupt manifest (§7.1.1)
    ├── recheck-paths.ts             # "Ask again about these paths" — the note one drain leaves the
    │                                #  next (.runtime/.recheck-paths). WRITE-AHEAD, not write-after:
    │                                #  a skip makes a path invisible once the pointer advances past
    │                                #  its commit. Append-per-line so a torn write loses only its
    │                                #  own line; it can never make things worse than its absence
    ├── plugin-update-bootloader.ts  # §12 self-update: the staged bytes live beside the live
    │                                #  main.js and the bootloader applies them at onload, so the
    │                                #  file Obsidian is RUNNING is never overwritten underneath it.
    │                                #  The marker carries the expected SHA and is verified first
    ├── self-update-applied.ts       # The baseline follows an APPLIED self-update: the bootloader
    │                                #  records `path sha` in .runtime/.self-update-applied, the
    │                                #  next onload settles the baseline only if the live bytes
    │                                #  still hash to it (PLUGIN-UPDATE-COMPAT, 2026-10-05)
    ├── commit-stats.ts              # COMMIT-PASS-PERF §3.2: per-device read/SHA/write records
    │                                #  (largest + smallest file) and the dot-scan time — the
    │                                #  forecast behind the commit's notice lines. Cosmetic cache
    ├── gitignore-invariants.ts      # The TWO managed sections (`invariants` top / `final`
    │                                #  bottom) + the per-device plugins/.gitignore switch;
    │                                #  always-write enforce; §8.0 seed markers; runs before
    │                                #  commit AND drain. SYNC2 §13.2
    ├── gitignore-migrate.ts         # §8.1 Крок E2/E3, PURE: needsMigration (scope, through
    │                                #  D5's single definition), translateRule/translateFile
    │                                #  (root-anchoring; a negated dot-rule is forced anchored),
    │                                #  findMigrationCandidates (walk + pruning as CORRECTNESS),
    │                                #  splitAtFinalSection + buildMigrationProposal, marker format
    ├── gitignore-migration.ts       # §8.1 Крок E4, the PROCEDURE: two markers (in-progress in
    │                                #  the PLUGIN DIR so it survives RESET, done in .runtime/),
    │                                #  runMigrationResume (phase 1, BEFORE the sweep) +
    │                                #  runMigrationFull (phase 2, after sweep AND enforce),
    │                                #  six recovery cases, migrationReportText
    ├── git-identity.ts              # The author every push is stamped with. resolveGitIdentity
    │                                #  is TOTAL (never null) because the API refuses a date
    │                                #  without a name+email, and no date = GitHub stamps PUSH
    │                                #  time = the .obsidian mtime tiebreak weighs the wrong
    │                                #  thing. learnGitIdentity fills Settings once from
    │                                #  GET /user — this account ONLY, never the repo's last
    │                                #  committer (that would stamp a colleague on a shared repo)
    ├── gitignore-remote-cleanup.ts  # §8.1.6 Крок E6: deletes the consolidated nested
    │                                #  .gitignore files from the REMOTE on the first
    │                                #  successful drain. Filters against a freshly-read tree
    │                                #  (that IS the 422-guard); defers on `truncated`; keeps
    │                                #  the list on failure; clears AFTER the push, convergently
    ├── gitignore-assemble.ts        # LINE-WISE re-seating of those two sections: each template
    │                                #  line is purged from the rest of the file before being
    │                                #  placed (top anchored to line 1, `final` to EOF), so a
    │                                #  rule of ours can never exist twice. Idempotent — which
    │                                #  is why the old freshness cache (`invariant-state.ts`)
    │                                #  could be deleted rather than fixed.
    ├── commit-message.ts            # Hardcoded format* helpers (Sync/Conflict/Merge/Init at …)
    ├── atomic-write.ts              # 5-step atomicWriteFile + stagingPathFor + AtomicWriteRecovery
    │                                #  (modify-in-place fast path preserves editor cursor/scroll)
    ├── conflict-watcher.ts          # vault.on listener; READ-ONLY analyzer.invalidate()
    ├── conflict-analyzer.ts         # ConflictAnalyzer (was ConflictCounter): THE in-memory model
    │                                #  of TRACKED conflicts — invalidate (O(1)) / refresh (await) /
    │                                #  getModel / subscribe; the commit pass refresh()es it
    ├── conflict-model.ts            # buildConflictModel: copy states live/gone/equals-base/duplicate
    │                                #  over ledger + disk; survivorOf = the ONE twin order (drain too)
    ├── conflict-live.ts             # baseFacts / copyAtPathMatchesBase: "copy equal to its base?"
    │                                #  (size → cache → sha), one answer for everyone
    ├── synthetic-conflicts.ts       # Finder of UNTRACKED copies (index + opted-in dot-space) and
    │                                #  cleanSyntheticConflicts — runs on every Diff-Panel focus and at
    │                                #  plugin start, alongside the drain (safe: re-check + announce)
    ├── conflict-branch.ts           # buildConflictBranchName + CONFLICT_BRANCH_PREFIX
    ├── plugin-js.ts                 # isAtomicPluginFile, readPluginVersion, pluginUpdatedText
    ├── three-way-merge.ts           # mergeText (diff3-style, restores local's own EOL)
    ├── text-normalize.ts            # CRLF→LF, BOM strip, trailing-NL; shouldCanonicalize;
    │                                #  utf8RoundTrip + utf8RoundTripKeepBom (canonicalize sites)
    ├── timestamp-id.ts              # 17-digit sortable ids for queue dirs
    ├── gitignore-seeds.ts           # DOT-FILES §8.0: .runtime/gitignore-seeds.json —
    │                                #  "this managed .gitignore is byte-identical to our seed",
    │                                #  the fake-ancestor claim the drain uses on a cold start
    ├── trash-hooks.ts               # sync2-owned interface the Deleted bin implements —
    │                                #  ONE hook (captureForDelete) since the §5.2.1 re-platform
    ├── types.ts                     # FileChange + shared shapes
    └── views/
        ├── pre-sync-conflict-modal.ts     # Pre-Sync confirmation modal
        ├── gitignore-modal.ts             # §8.1.5 the two .gitignore DECISIONS (migration report /
        │                                  #  blocked sync). A toast reports; both of these ASK.
        ├── gitignore-analysis-modal.ts    # §8.1.5b the wait a Sync click meets while the one-time
        │                                  #  scan is still walking. A RACE, not a question: finishing
        │                                  #  closes it and the click continues, [Back] CANCELS the sync
        └── token-expired-modal.ts         # 401/403 recovery dialog (Stage 7/§35): class-aware intro + shorter mobile layout
```

**Keeping it accurate:** this tree drifts every time a file is added, renamed, or its
responsibility changes. Two honest options: (a) keep updating it by hand as part of
your commit ritual, or (b) let it be a *rough* orientation map and trust the code +
`git` as the real source of truth for "what exists now". Don't let it become a fossil
that quietly disagrees with `src/`.
