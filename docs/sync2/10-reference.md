# 10. Reference

Part of the SYNC2 reference ([overview](../SYNC2.md)). Lookup tables for the whole
reference. Each chapter adds its rows when it is written, so a row that names chapter
7, 8 or 9 says "(not written)" until that chapter exists.

- §10.1 lists the terms: where each is defined and its name in the code.
- §10.2 maps the code's modules to the chapters that describe them.
- §10.3 maps rules to the tests that pin them.
- §10.4 maps the sections of the first edition of this reference and of the design
  documents that code comments cite to the sections that now state their content.

---

## 10.1 Terms

The section that defines each term, and the name the code uses when it differs. Where a
term has a short definition in the overview and a full one in a chapter, both are
given.

| Term | Defined in | Code name |
|---|---|---|
| 422 restart | §4.1; §4.8 | the restart block; `ERROR_422_CAP` = 5 |
| Accepted (limit, risk) | §6.9 | — |
| Ahead / behind / diverged | §4.5 | — |
| Anchor | §1.1; §1.5.1 | `lastSyncCommitSha`; the record: `src/sync2/hot-metadata.ts` (`metadata-a.json` / `metadata-b.json`) |
| Anchored (a `.gitignore` rule) | §2.1 | — (not the anchor of §1.1) |
| Announce (a conflict copy) | §5.4; §5.7 | `announceCopy` (`ConflictStoreV2`) |
| Applying resolutions | §5.6 | `processConflicts` (`src/sync2/process-conflicts.ts`; rules 2.1–2.4 in its comments) |
| `.attempted` (claim marker) | §1.5.3; §3.9 | `.attempted` |
| `.attempted-commit` (Commit marker) | §1.5.3; §3.9 | `.attempted-commit` |
| Auto-merge limit | §4.3 | row 10 = 4.7 in `diff3.ts` |
| Automatic run | §2.10 | the interval tick and the start-up pulse (`IntervalScheduler`, `src/sync2/interval-scheduler.ts`) |
| Background thread | §0.2; §3.4 | `WorkerClient.hashGitBlob` (`src/worker/worker-client.ts`, `SHA_WORKER_THRESHOLD` = 100 KiB); `src/worker/cpu-worker.ts` |
| Backup (crash-safe write) | §6.3 | `<stem>.ges-bak<ext>` |
| Base | §0.5; §0.9 | `TrackedFile.base` |
| Baseline | §0.9; §1.5.2 | `FileBaseline {baselineSha, mtime, size}` (`src/sync2/file-baselines.ts`) |
| Baseline bucket | §1.7.2 | `.runtime/file-baselines/<id>.json`; `getMany` / `setMany` / `removeMany`, `forEachBucket` |
| Batch | §0.5; §0.9; §1.5.3 | `BatchMetafile` / `BatchEntry`; `push-queue/<id>/`; `MAX_BATCH_ENTRIES` (100) |
| Batch id | §3.7 | `id` (`BatchMetafile`); ids in `src/sync2/timestamp-id.ts` |
| Batch repair (the repair; start-up repair) | §3.9; §6.4 (step 7) | `recoverStaleCommitClaims` (`duringSession` after a failed Commit), `repairDir`, `restoreMetaFromStaging`; label H6 |
| Batch writer | §3.8 | `BatchWriter` (`src/sync2/batch-writer.ts`): `writeBatch`, `consolidateIntoTail` |
| Batch writes in flight | §6.4 (step 0); §6.11.2 | `batchWritesInFlight` (`Symbol.for("git-easy-sync.batch-writes-in-flight")`) — `BatchWriter.writeBatch` / `consolidateIntoTail` |
| Bell | §3.10 | `restartCommit`, `bellTarget`; label R3a |
| Birth in a batch | §4.9; §5.10.2 | STEP1 (`drainOnce`) |
| Blob SHA (fingerprint) | §0.9; §1.3 | `sha`; `WorkerClient.hashGitBlob` |
| Bootloader | §6.4 (step 2) | `runSelfUpdateBootloader` (`src/sync2/plugin-update-bootloader.ts`) |
| Bottom block | §2.5; §6.3 | the `final` section (`src/sync2/gitignore-invariants.ts`); "final block" in other chapters |
| Branch version | §1.5.6; §5.10.2 | `conflictBase` |
| Cancel (of a drain) | §4.12; §6.7 | — |
| Cancel signal | §3.9; §3.10; §4.12 | `cancelCpuJobs` |
| Cancelled conflict | §5.8 | — |
| Canonical text (canonical form) | §1.3; §3.6 | `canonicalizeForPath`, `shouldCanonicalize` (`src/sync2/text-normalize.ts`) |
| Change without a fingerprint | §3.6; §3.8 | a sha-less `FileChange` |
| Check before a Sync | §5.8; §5.6 | `confirmTrackedConflicts` (`src/main.ts`); `PreSyncConflictModal` |
| Claim (a batch) | §3.9 | `getBatch` (`BatchClaimer`, `src/sync2/get-batch.ts`) |
| Clean send / clean receive | §0.5; §4.3 (rows 6–7) | rows 6–7 = 4.3–4.5.d in `diff3.ts` |
| Closing pass | §5.6 | `processConflicts` at the drain's end (the *epilogue*, step 2) |
| Commit (the step) | §0.5; §0.9; §3.1 | a commit pass |
| Commit active file | §3.2 | `commitFile(path)`; command `commit-file` |
| Commit all changed files (the full Commit) | §3.2 | `commitOnly()`; command `commit-all` |
| Commit ends | §3.12 | — |
| Commit message | §3.7; §4.7; §4.14.1 | `formatSyncMessage` (`src/sync2/commit-message.ts`) |
| Comparison (GitHub compare) | §4.5 | `getChangedFilesFromGitHubRepo` (`src/sync2/discovery.ts`); `COMPARE_FILES_CAP` = 300 |
| configDir | §0.9; §2.6; §1.2 | — |
| Conflict | §0.3; §5.1 | the `"manual-conflict"` answer of `_diff3` |
| Conflict branch | §0.4; §0.9; §5.3 | `conflictBranch` (anchor field), `conflictBranchName` (journal); `buildConflictBranchName`, `CONFLICT_BRANCH_PREFIX` |
| Conflict copy (sibling) | §0.4; §0.9; §5.4 | *sibling* (`siblings` in the ledger entry); `buildSiblingFilePath`, `saveConflictSiblingFile` |
| Conflict counter | §1.5.6 | the count `ConflictAnalyzer` (`src/sync2/conflict-analyzer.ts`) gives; shown by `refreshConflictUI` (`src/main.ts`) |
| Conflict ledger | §1.1; §1.5.6; §1.7.5 | `ConflictStoreV2` (`src/sync2/conflict-store-v2.ts`), `.runtime/conflicts.json` |
| Conflict model | §5.6 | `buildConflictModel` (`src/sync2/conflict-model.ts`), held by `ConflictAnalyzer`; `ConflictWatcher` |
| Conflict resolved automatically | §0.4; §5.4 | the reason `remote-deleted` |
| Copy work | §5.10.2 | STEP3 (in the Vault-step) |
| Copy's name time | §5.4 | `timeLabel` |
| Crash-safe write | §6.3 | `atomicWriteFile` (`src/sync2/atomic-write.ts`) |
| Crash-safe writes in flight | §6.4 (step 0); §6.11.2 | `atomicWritesInFlight` (`Symbol.for("git-easy-sync.atomic-writes-in-flight")`) |
| Current copy / retired copy | §6.4 (step 0); §6.7; §3.14.2 | a plugin copy, retired / current; `claimCurrentCopy` / `retireThisCopy` (`Symbol.for("git-easy-sync.current-copy")`); `RetiredCopyError`; `isRetiredCopy`, `refuseIfRetired` |
| Data files / marker files | §1.5.7 | — |
| `data.json` (last working connection) | §1.5.1; §1.5.7 | `.runtime/data.json` |
| Decision rule | §4.3 | `_diff3` (`src/sync2/diff3.ts`); answers `{kind: "file"}`, `"manual-conflict"`, `"plugin-dispatch"` |
| Deleted bin | §0.4; §1.5.3; §1.5.7 | `deleted.json`; `deletedSha` in a batch entry |
| Deleted version | §1.3; §4.3 | the `DELETED` mode and `DELETED_SHA_HASH` (40 zeros); `sha: null` in `BatchEntry` |
| Deletion from GitHub not applied (what a deletion never removes) | §2.8 | the self-protection guards in `VaultFileReader.remove` (`src/sync2/vault-file-reader.ts`) |
| Deletions (deletion pass) | §3.4 | pass 2 |
| Device (device name, device label) | §0.1; §5.3; §5.4 | — |
| Device's own records (`.runtime/`) | §1.2 | `.runtime/` |
| `diff2-layout-restore.json` | §1.5.7 | `.runtime/diff2-layout-restore.json` |
| Diff editor (conflict editor; `[←]`, the ← arrow) | §1.5.1 | `DiffEditorView` (`src/diff2/diff-editor-view.ts`) |
| Diff Panel (conflict panel; conflict views) | §1.5.1; §1.5.6; §5.6 | `DiffPanelView` (`src/diff2/diff-panel-view.ts`) |
| Discovery (layer 1) | §4.5; §4.6 (named layer 1) | `src/sync2/discovery.ts` |
| Dot-path rules D1–D3, D5–D7, D6a | §2.15.2 | labels in comments and tests: the dot-path rules of §2.3 and §2.4 ("D4" in the code is a step of the Reset) |
| Dot-paths (opted-in) | §2.3; §3.4 | `isDotPath` (`src/sync2/change-detector.ts`); the opt-in set (`OptInSet`, in `ScanScope`) |
| Drain | §0.5; §0.9; §4.1 | `drainOnce` (`src/sync2/drain.ts`); `resumeQueue()` |
| Drain journal | §1.1; §1.5.4; §1.7.4 | `DrainState {trackedFiles, conflicts, conflictBranchName}`; `src/sync2/drain-journal.ts` (`tracked-files-a.json` / `tracked-files-b.json`) |
| Drain phases | §4.2 | the restart block; `FINALIZE`; the *Vault-step*; the *epilogue* |
| Drain results | §4.12 | — |
| Drains in flight (count of running drains) | §6.4 (step 0); §6.11.2; §6.11.4 | `drainsInFlight` (a `globalThis` value under `Symbol.for("git-easy-sync.drains-in-flight")`) |
| Duplicates; survivor order | §5.6 | `survivorOf` (`conflict-model.ts`) |
| Empty-note guard | §3.6; §6.8 | the zero-byte guard; `applyZeroByteRestoreGuard`, `lastRecordedSha` |
| File already in conflict | §4.9; §5.10.2 | STEP2 |
| FileInfo | §1.7.4 | `FileInfo` |
| Final block (root `.gitignore`; the bottom block) | §2.5; §6.3 | the `final` section (`src/sync2/gitignore-invariants.ts`) |
| Finalize | §4.10 | the `FINALIZE` block; `createMergeCommit`, `updateMainRef` |
| First sync | §1.5.1; §3.2; §4.5 | — |
| Folding (*Consolidate commits*) | §1.5.3; §3.8 | consolidation; setting `consolidateCommits`, manager dep `accumulateOfflineSyncs`; `consolidateIntoTail` → `foldIntoTail` |
| Folding (in the drain) | §4.5 (unnamed); §4.14.1 | folding (the restart block) |
| Forbidden names (safe name) | §3.5 | `sanitizeFilename`, `needsSanitization`, `freeNameFor` (`src/sync2/cross-platform.ts`); `sanitizeOne`, `removeEmptiedFolders` |
| Forecast | §1.5.7; §3.11; §3.14.1 | `CommitStats` (`src/sync2/commit-stats.ts`); `COMMIT_FORECAST_MS` (1500); `.runtime/commit-stats.json` |
| Forward / backward (replacement recovery) | §5.5 | `recoverIfNeeded` (`SiblingTx`) |
| Full Commit | §2.2 | `findChanges` (command *Commit all changed files*; the Commit part of a Sync) |
| Full file list | §4.5 | — |
| Full resend | §4.7; §6.7 | — |
| `.gitignore` gate | §2.10 | `gitignoreGate` (`src/main.ts`); `findGitignoreDisputes` (`src/diff2/synthetic-detector.ts`) |
| `.gitignore` migration (one-time; the collection of older `.gitignore` files) | §2.10; §1.5.7; §6.4 (step 8) | the migration, the analysis; `runMigrationFull`, `runMigrationResume` (`src/sync2/gitignore-migration.ts`); markers `.gitignore-migration-done`, `../.gitignore-migration-in-progress`, `../.gitignore-migration-unoffered`; in the settings, *Check all .gitignore files* |
| `.gitignore` places (the four places where a `.gitignore` counts) | §2.4 | the honoured or whitelisted levels; `isWhitelistedGitignoreDir`, `whitelistedGitignoreDirs` (`src/gi.ts`) |
| `.gitkeep` | §2.11; §3.2; §3.6; §4.3 | `gitkeepPhase`, `ordinaryGitkeepRecords`, `planGitkeeps` (`src/sync2/gitkeep-plan.ts`) |
| `.gitkeep` rules I1–I38 | §2.15.2 | labels in comments and tests for the rules of §2.11; not the promises I1–I7 |
| Guarded head read | §4.8 | `MainHeadGuard` (`src/sync2/drain-deps.ts`, 10-second window) |
| H1–H18, Q4 | §6.11.2 | — |
| Head (of `main`) | §1.4 | — |
| Held plugin update | §1.5.1 | `heldPluginUpdates` (anchor field); `liftHolds`, `applyHolds` |
| History (view, tab) | §1.5.1; §1.5.3; §1.5.7 | `.runtime/history/<tab>.json` |
| Hot metadata slots | §1.5.1; §1.7.1 | `metadata-a.json` / `metadata-b.json` (`src/sync2/hot-metadata.ts`) |
| I1 — No local change is lost silently | §0.7 | — |
| I2 — No remote change is overwritten silently | §0.7 | — |
| I3 — Synchronization settles | §0.7 | — |
| I4 — A batch is all-or-nothing for the drain | §0.7 | — |
| I5 — The bookkeeping stays consistent | §0.7 | — |
| I6 — Nothing retries forever | §0.7 | — |
| I7 — A crash after any batch is harmless | §0.7 | — |
| I10 (an integration test, not a promise) | §3.12; §3.14.3 | `settings-lifecycle/I10-sync-configs-on-mid-commit` |
| Identity (remote identity; identity check) | §1.5.1 | `remoteIdentity`; `Sync2Manager.reconcileRemoteIdentity`; `src/sync2/engine-connection.ts` |
| Idle conflict (record placeholder) | §5.10.2 | the seeded tracked record with an empty remote half |
| "In conflict" mark | §4.9; §5.10.2 | `isManualConflict` on the tracked file |
| In force | §1.5.6; §5.6 | per copy: `copyMatchesBase`, `copyAtPathMatchesBase`, `baseFacts` (`src/sync2/conflict-live.ts`); the picture: `buildConflictModel` |
| In-place way | §6.3 | modify-in-place (`MODIFY_IN_PLACE_MAX_BYTES` = 256 KiB) |
| Instance of the plugin (old / new) | §3.10; §3.14.2 | a plugin copy; retired / current |
| Invariants | §0.7 | — |
| Kill | §0.6; §6.1 | — |
| Labels R3a, R3b, §40, §26, H6, H7, H15 b | §3.14.2 | — |
| Layer 2 | §4.6 | `LAYER2_TREE_THRESHOLD` = 4; `getContentsMetadataAtRef` (`src/github/client.ts`) |
| Layer 2 correction | §4.6 | `Layer2Correction`, returned as `layer2Corrections` |
| Leaving the synchronized set (and coming back) | §2.9 | the deletion pass drops the baseline (`ChangeDetector`); coming back = widening, label D8 |
| List of folders to look at again | §2.11; §3.6 | the folder journal (`FolderJournal`, `src/sync2/folder-journal.ts`) |
| Local | §0.5; §0.9 | — |
| `main` | §0.4; §0.9 | — |
| Managed `.gitignore` (managed rules; restoring) | §2.5; §1.2; §4.3 | the managed files; `GitignoreInvariants` (`src/sync2/gitignore-invariants.ts`); restoring = the restore pass |
| Manual conflict | §1.4 | `isManualConflict`; `"manual-conflict"` |
| Marker (in-place write) | §6.3 | `.<name>.ges-tmp.` |
| Matcher | §2.2; §2.4 | `GI` (`src/gi.ts`) |
| Merge commit | §0.4; §4.10 | `createMergeCommit`; message `Merge conflict-branch at …` |
| Metafile | §1.5.3; §1.7.3 | `BatchMetafile` in `push-queue/<id>/meta.json` (`src/sync2/batch-metafile.ts`) |
| mtime 0 (times after a drain) | §1.7.2; §4.11 | `keepProvenStats` |
| Network error (no network) | §4.12 | `asTransportError` (`GithubClient.timed`, `src/github/client.ts`); `NetworkBoundary` |
| Newest-edit rule (newer edit wins) | §0.5; §4.3 | rows 3.a–3.b in `diff3.ts` |
| No change on the fly | §1.5.1 | `src/sync2/engine-connection.ts` |
| No version | §4.3 | — |
| `Old gitignore files` (reserved device label) | §2.10; §5.7 | `MIGRATION_DEVICE_LABEL` (`src/sync2/conflict-siblings.ts`) |
| Older build leaves the file alone | §2.5 | the yield; log kinds `yielded-to-newer`, `floor-restored`, `yield-refused`; `newerVersionIn` (`src/sync2/gitignore-markers.ts`) |
| One-file Commit | §2.2 | `Sync2Manager.commitFile`, `findChangeForPath` (command *Commit active file*) |
| Opt-in set (named dot-files, opted-in folders) | §2.3; §2.2 | `OptInSet` (`optIn.dotFiles`, `optIn.walkTargets`); `readRootGitignore` (`src/sync2/dot-space.ts`) |
| Opted-in folder (walk target) | §2.3 | `optIn.walkTargets`; `walkDotDir` (`src/sync2/dot-space.ts`) |
| Ordinary folder | §2.11; §3.2 | — |
| Origin (of a conflict copy) | §1.7.4; §5.4 | `originSha` |
| Periodic Sync | §3.11 | the interval tick of `IntervalScheduler` (`src/sync2/interval-scheduler.ts`); `fullSync("interval")` |
| Person's file | §5.10.2 | the *base* file (`basePath`) |
| Pin | §1.5.3; §3.7; §6.3 | `retain(owner, sha, produce)`, `releaseOwner`, `PIN_OWNER_COMMIT` (`SyncStore`) |
| Plain write | §1.7.3; §6.3 | — |
| Plugin data damaged | §1.5.1; §6.8 | `isDataDamaged`, `PluginDataDamagedError`; `src/ui/plugin-data-damaged-modal.ts` |
| Plugin version rule (ask the plugin's version) | §0.5; §4.3 | `resolvePluginCollision` (`drain.ts`); the answer `"plugin-dispatch"` |
| Power loss (stop (b)) | §0.6; §6.1 | (b) in code comments and tests |
| Process stop (stop (a)) | §6.1 | (a) in code comments and tests |
| Progress log | §1.1; §1.5.5; §1.7.5 | `.runtime/vault-step-progress.jsonl` (`src/sync2/vault-step-progress.ts`) |
| Proposal (of the `.gitignore` migration) | §2.10 | the migration proposal, a synthetic copy with the label `Old gitignore files`; `buildMigrationProposal` (`src/sync2/gitignore-migrate.ts`) |
| Proved text | §4.7 | — |
| Pull | §0.9 | — |
| Push | §0.9 | — |
| Put back old settings | §1.5.1 | — |
| Queue | §0.5; §0.9; §1.5.3 | `.runtime/push-queue/<id>/` |
| Queue index | §3.3 | `buildQueueShaIndex` (`src/sync2/queue-sha-index.ts`); `peekLatestPathSha`, `queuedPaths` |
| Queued deletion as a version | §3.3 | `DELETED_SHA_HASH`, answered by the queue index |
| Rate limited (request limit) | §4.12 | — |
| Recheck list | §1.5.7; §4.5; §6.3 | `.runtime/.recheck-paths` (and `.recheck-paths.rewriting`); `src/sync2/recheck-paths.ts` |
| Re-ask (links to ask again about) | §1.5.1; §2.3; §4.5; §6.3 | `recheckLinks` (anchor field); `changesUnderLink` (`discovery.ts`); `ChangeDetector.heldBy`, `linkHolding`; `LinkCheck.holder` |
| Records (the six records) | §1.1 | — |
| Reference (what a file is compared with) | §3.3 | `queuedSha ?? conflictRef`, `queuedSha ?? baselineSha` in `checkOne`; labels §40, §26 |
| Refresh of size and time (conditional refresh) | §1.7.2; §3.3 | `FileBaselinesStore.refreshStatsIfUnchanged`; label H7 |
| Reinit plugin using Settings | §1.5.1; §6.4 (step 1) | `resetKeepingSettings`; marker `.reset-keep-settings-in-progress` |
| Reload queue | §3.2; §6.7 | `queueForAfterReload` / `takeQueuedForAfterReload` (`Symbol.for("git-easy-sync.after-reload")`); `runQueuedAfterReload` |
| Remote | §0.5; §0.9; §1.5.4 | `TrackedFile.remote` |
| Remote half | §4.5; §5.4 | `TrackedFile.remote` |
| Removal from GitHub (of the migrated `.gitignore` files) | §2.10 | `deleteMigratedFromRemote` (`src/sync2/gitignore-remote-cleanup.ts`); `cleanupMigratedGitignoresOnRemote` (`src/main.ts`) |
| Rename way | §6.3 | rename strategy |
| Replacement mark (`.sibling-tx-mark`) | §1.5.7; §5.5 | `.runtime/.sibling-tx-mark`; `lastSiblingTxGuid` (the last completed replacement) |
| Replacement transaction (copy replacement) | §1.5.7; §5.5 | `SiblingTx` (`src/sync2/sibling-tx.ts`): `runReplaceTransaction`, `recoverIfNeeded` |
| Repo | §0.1; §0.9; §1.2 | `remoteIdentity` |
| "Repository settings changed" window | §1.5.1 | — |
| Reset | §1.5.1; §1.5.7; §6.7 | `resetPluginState`; `resetKeepingSettings`; `resetRuntimeState` with `keepSettings`; `src/sync2/reset.ts` |
| Reset all data | §1.5.1 | `resetPluginState`; marker `.reset-in-progress` |
| Reset markers | §1.5.7; §6.7 | `.reset-in-progress`, `.reset-keep-settings-in-progress` |
| Reset's hold | §3.10; §6.7 | label H15 b |
| Restore pass (restoring the managed `.gitignore` files) | §2.5 | `GitignoreInvariants.enforce()` → `enforceNow` (also "the invariants") |
| Rolling base | §4.4; §1.5.4 | — |
| Rows of §4.3 | §4.3 | comments in `diff3.ts`: row 1 = 2.a, row 2 = 2.b, rows 3–5 = 4.1.a–d and 4.2, rows 6–7 = 4.3–4.5.d, rows 8–9 = 4.6.a–b, row 10 = 4.7, row 11 = the merge after 4.7 (`mergeBlobs`); `.gitkeep` = 2.c; configDir = 3.a–3.b |
| Rule A | §1.5.5 (unnamed); §6.8 | in `src/sync2/vault-step-progress.ts` |
| Rules in the engine; rules in text | §2.7; §2.2 (rules 1–9) | the unconditional rules in `isSyncable` (`src/sync2/change-detector.ts`); the text: the managed `.gitignore` files |
| Same after normalization | §4.11 | `samePulledForm` |
| Scan | §3.4 | `ChangeDetector` (`src/sync2/change-detector.ts`): `findChanges` → `scan` |
| Scope settings (one per operation) | §2.2; §3.4 | `beginScan` / `endScan`, `ScanScope` (`optIn`, `syncConfigDir`, `pushPluginsDataJson`, `open`) |
| Second copy | §0.4; §5.4 | — |
| Seeds (`gitignore-seeds.json`) | §2.5; §1.5.7 | seed markers, `.runtime/gitignore-seeds.json`; `GitignoreSeedStore` (`src/sync2/gitignore-seeds.ts`); `applySeedAncestor` (`drain.ts`) |
| Self-update | §1.5.1; §1.5.2; §1.5.7 | `.self-update-applied`; `src/sync2/self-update-applied.ts` |
| Settled | §0.6 | a line in the progress log (`noteProgress` in `drain.ts`) |
| Shortcut (equal size and time) | §1.3; §3.3 | the stat short-circuit, in `planFor` |
| Silencer (the two lines in another plugin's `.gitignore`) | §2.6; §2.5 | the silencer; `applyForeignSilencer` (`src/sync2/gitignore-assemble.ts`); `foreignSilencerComment`, `parseForeignSilencer` (`src/sync2/gitignore-markers.ts`) |
| Size proves a difference | §1.3 | — |
| Stage 1 | §3.4 | pass 1 |
| Stage 2 | §3.4 | the check |
| Staged build | §6.4 (step 2); §6.9 | — |
| Staged copy | §6.3 | `<stem>.ges-tmp<ext>` |
| Staging folder (`push-queue-staging/`) | §1.5.7 | `.runtime/push-queue-staging/` |
| Stale head read | §4.1; §4.8 | — |
| Standalone Commit | §3.10 | `commitOnly()` / `commitFile(path)` outside `syncAll()` |
| Start-up recovery (the plugin's start) | §6.4 | `src/main.ts` (`onload`, `initSync2`) |
| Start-up sweep | §6.4 (step 9) | `AtomicWriteRecovery.sweep` |
| Start-up sync | §1.5.1; §6.4 | — |
| Start-up wait | §6.4 (step 0); §6.7 | `untilPreviousCopyStopped` |
| Status bar ↑ N | §3.11 | — |
| Sweep (of the sync store) | §1.5.3; §6.3 | `sweepSyncStore` |
| Sync | §0.5 | `syncAll()` |
| *Sync configs* | §2.6; §3.4 | setting `syncConfigDir`; part of `ScanScope` |
| *Sync plugins data.json* | §2.6; §3.4 | setting `pushPluginsDataJson`; part of `ScanScope`; `pluginsDataJsonToggleState` (`src/settings/toggle-rules.ts`) |
| *Sync starts with commit* | §0.5; §3.2 | — |
| Sync state | §1.5.1; §6.8 | — |
| Sync store | §1.1; §1.4; §1.5.3 | `SyncStore` (`src/sync2/sync-store.ts`); `.runtime/sync_store/<sha>` |
| Sync/drain guard | §3.10; §4.14.1 | — |
| `.sync_network_error` (last network error) | §1.5.7; §4.12 | `.runtime/.sync_network_error`; written by `Sync2Manager.drain`, read by `refreshNetworkErrorUI` (`main.ts`) |
| Synchronized set ("is this path synchronized?") | §2.2 | syncable; `ChangeDetector.checkSyncable` → `isSyncable` (`src/sync2/change-detector.ts`) |
| Synthetic clean-up | §5.7 | `cleanSyntheticConflicts` (`src/sync2/synthetic-conflicts.ts`) |
| Synthetic copy (synthetic conflict) | §1.5.6; §5.7 | finders in `src/sync2/synthetic-conflicts.ts`; `findAllConflicts` |
| Taking a batch out of the queue | §3.8; §6.3 | `takeBatchOutOfQueue` (`get-batch.ts`) |
| Text (for merging) | §4.3 | `TEXT_EXTENSIONS` (`src/utils.ts`) |
| Three-way merge | §0.5; §0.9; §4.3 | `mergeBlobs` (worker); line endings in `three-way-merge.ts` |
| Timing line | §3.14.1; §3.11 | `Sync2 commit pass timing` |
| Token | §1.5.1 | `githubToken` (the setting *GitHub token*) |
| Token expired | §4.12; §1.5.7 | `.runtime/.token_expired` |
| Too many pushes (five refusals) | §4.8; §4.12 | `ERROR_422_CAP` = 5 |
| Too-large file | §0.8; §3.6 | `MAX_SYNC_FILE_BYTES` (40 000 000) |
| Top block | §2.5 | the `invariants` section (`src/sync2/gitignore-invariants.ts`) |
| Tracked conflict / tracked copy | §1.5.1; §5.6; §5.7 | — |
| Tracked file | §1.5.4; §4.2 | `TrackedFile {base, remote, isManualConflict}` in `state.trackedFiles` |
| Tree (partial tree, final tree) | §4.3; §4.7 | `src/sync2/tree-accumulator.ts` (`addFileToTree`, `MAX_INLINE_BYTES` = 1 000 000); `pushCommitFromTree` |
| Two alternating copies | §0.6; §1.7.1; §6.3 | `seq`; `metadata-a.json` / `metadata-b.json` (`hot-metadata.ts`); `tracked-files-a.json` / `tracked-files-b.json` |
| Unknown repo | §4.12; §4.7 | — |
| Uploaded blobs record | §1.5.7; §4.7 | `UploadedBlobs` in `push-queue/<batch>/uploaded-blobs.json` |
| Vault | §0.1; §0.9; §1.2 | — |
| Vault phase | §4.2; §4.11 | the *Vault-step* (the loop over `state.trackedFiles`) |
| Version line (managed `.gitignore`) | §2.5; §4.3; §5.4 | `versionLine`, `parseVersionLine` (`src/sync2/gitignore-markers.ts`); in the drain, managed `.gitignore` version lines = inside 4.2 and before the merge (`diff3.ts`) |
| Worker | §6.4 (step 0) | `WorkerClient` (`src/worker/worker-client.ts`): a pool of CPU workers and one network worker |
| Working copy | §1.5.4; §1.5.6 | — |
| Wrap-up | §4.2; §4.11 | the *epilogue*, steps 1–5 |

## 10.2 Module → chapter

The engine's code and the chapters that describe it. The first chapter in a row is
where the module's own part is described; the others use it. A chapter in brackets is
not written yet. Each chapter's own table names the functions: §1.7, §2.15.1, §3.14.1,
§4.14.1, §5.10.1, §6.11.1.

### `src/sync2/`

| Module | Chapter |
|---|---|
| `atomic-write.ts` | 6 |
| `batch-history-source.ts` | (9) |
| `batch-metafile.ts` | 1, 3 |
| `batch-writer.ts` | 3, 1, 6 |
| `change-detector.ts` | 3, 2 |
| `commit-message.ts` | 4, 3 |
| `commit-stats.ts` | 3, 1 |
| `conflict-analyzer.ts` | 5, 3 |
| `conflict-branch.ts` | 5 |
| `conflict-live.ts` | 5 |
| `conflict-model.ts` | 5 |
| `conflict-siblings.ts` | 5, 2 |
| `conflict-store-v2.ts` | 1, 5 |
| `conflict-watcher.ts` | 5 |
| `cross-platform.ts` | 3, (8) |
| `diff3-merge.ts` | 4 |
| `diff3.ts` | 4 |
| `discovery.ts` | 4, 2 |
| `dot-space.ts` | 2 |
| `drain-deps.ts` | 4 |
| `drain-journal.ts` | 1, 6 |
| `drain.ts` | 4, 5, 6, 2 |
| `engine-connection.ts` | 1 |
| `eol.ts` | 4, 3, 1 |
| `file-baselines.ts` | 1, 3 |
| `folder-journal.ts` | 2, 3 |
| `folder-scan.ts` | 2 |
| `folder-sweep.ts` | 2, 4 |
| `folder-watcher.ts` | 2 |
| `get-batch.ts` | 3, 1, 6 |
| `git-identity.ts` | 4 |
| `gitignore-assemble.ts` | 2 |
| `gitignore-invariants.ts` | 2 |
| `gitignore-markers.ts` | 2 |
| `gitignore-migrate.ts` | 2 |
| `gitignore-migration.ts` | 2, 6 |
| `gitignore-remote-cleanup.ts` | 2 |
| `gitignore-seeds.ts` | 2, 1 |
| `gitkeep-plan.ts` | 2, 3 |
| `held-plugins.ts` | (7), 1, 2 |
| `hot-metadata.ts` | 1, 6 |
| `interval-scheduler.ts` | 1, (9) |
| `live-drains.ts` | 6, 3 |
| `network-boundary.ts` | 4 |
| `plugin-js.ts` | (7) |
| `plugin-update-bootloader.ts` | (7), 6 |
| `process-conflicts.ts` | 5, 4 |
| `queue-sha-index.ts` | 3 |
| `recheck-paths.ts` | 4, 6 |
| `reset.ts` | 6, (9) |
| `self-update-applied.ts` | (7), 6 |
| `semver.ts` | (7) |
| `settings-copy.ts` | 1 |
| `sibling-tx.ts` | 5, 6 |
| `sync-store.ts` | 1, 3, 6 |
| `sync2-manager.ts` | 3, 4, 6, 2 |
| `synthetic-conflicts.ts` | 5 |
| `text-normalize.ts` | 3, 2 |
| `three-way-merge.ts` | 4 |
| `timestamp-id.ts` | 3, 1 |
| `trash-hooks.ts` | (9) |
| `tree-accumulator.ts` | 4, 6 |
| `types.ts` | — (shared types) |
| `vault-file-reader.ts` | 4, 3, 6, 2 |
| `vault-step-progress.ts` | 1, 4, 6 |
| `views/pre-sync-conflict-modal.ts` | 5 |
| `views/*` (other windows) | (9) |

### Outside `src/sync2/`

| Module | Chapter |
|---|---|
| `src/main.ts` | 3, 4, 5, 6, 2; (9) |
| `src/github/client.ts` | 4, 3, 5; (8) |
| `src/worker/worker-client.ts`, `src/worker/cpu-worker.ts` | 3, 4; (8) |
| `src/worker/network-worker.ts` | (8) |
| `src/gi.ts` | 2 |
| `src/errors.ts` | 6; (9) |
| `src/utils.ts` (`retryUntil`) | 4 |
| `src/cancel-signal.ts` | 3, 4 |
| `src/sync-progress-model.ts` | 3; (9) |
| `src/settings/reset-choice.ts` | 6 |
| `src/ui/plugin-data-damaged-modal.ts` | 6; 1 |
| `src/ui/connection-changed-modal.ts` | 1 |
| `src/ui/create-branch-modal.ts` | 4 |

## 10.3 Rules and their tests

The promises I1–I7 (§0.7) are kept by the parts listed in each chapter's table of
promises: §1.6, §2.14, §3.13, §4.13, §5.9, §6.10. The tests are listed by chapter:
§2.15.3, §3.14.3 and §6.11.3.

## 10.4 Old sections → new sections

Code comments cite sections of the first edition of this reference and of the design
documents it replaces. Each row gives the section that now states the old section's
content. "not carried" marks content this reference does not keep: a plan, a test log,
a design the code does not have, or a superseded decision.

The design documents behind chapter 2 — `SYNC2-DOT-FILES-REFACTOR.md`, `GITKEEP.md`
and `GITIGNORE-EDITOR.md` — have the last three tables. Code comments cite them as
`DOT-FILES §…` (its rules as `D1`–`D8`), `GITKEEP §…` (its rules as `I1`–`I38`, which are
not the promises I1–I7) and by the file's name.

### `docs/archive/SYNC2-v1.md`

| Old section | New section |
|---|---|
| `SYNC2 Abstract` — what the engine reference covers | §0.2; partly §0.1 |
| `SYNC2 §1` — what changes state, and what only reads it | §0.5, §5.6, §3.6 |
| `SYNC2 §2` — crash protection: staged copies, backups, one start-up sweep | §6.3, §6.4 |
| `SYNC2 §2.1` — which writes go through the staged-copy protocol | §6.3 |
| `SYNC2 §2.2` — names of staged copies and backups | §6.3 |
| `SYNC2 §2.3` — replacing a file by rename, step by step | §6.3 |
| `SYNC2 §2.4` — writing a new conflict copy safely | §5.4, §6.3 |
| `SYNC2 §2.5` — the start-up sweep and how it decides | §6.3, §6.4 |
| `SYNC2 §2.6` — why staged copies sit next to their target | §6.3 |
| `SYNC2 §2.7` — files on disk, not the records, decide a resolution | §5.6 |
| `SYNC2 §2.8` — a batch committed during a drain is never left behind | §3.10, §3.9 |
| `SYNC2 §2.9` — a note that suddenly became empty | §3.6, §6.8 |
| `SYNC2 §3` — platform contracts: forbidden characters, URL encoding, rename | chapter 8 (not written); partly §3.5, §6.3 |
| `SYNC2 §3.3` — (no such section in v1) one scope rule for push and pull | §2.2; partly §4.5 |
| `SYNC2 §4` — sending a batch to GitHub | §4.7 |
| `SYNC2 §4.1` — checks before sending; the two kinds of 422 | §4.6, §4.7, §4.12 |
| `SYNC2 §4.2` | not carried |
| `SYNC2 §4.3` — queue length shown to the person | chapter 9 (not written); partly §3.11 |
| `SYNC2 §4.4` — commit message, its date, the git author | §3.7, §4.7, §3.14.4 |
| `SYNC2 §4.5` — uploads one at a time, remembered across a stop | §4.7, §4.14.3; chapter 9 (not written) |
| `SYNC2 §5` — error classes and retry policy | chapter 9 (not written); partly §4.12, §4.7 |
| `SYNC2 §6` — skip classes in loops | chapter 9 (not written); partly §3.4, §4.5 |
| `SYNC2 §7` | not carried |
| `SYNC2 §7.1` — forbidden characters in names from another platform | §3.5 |
| `SYNC2 §7.2` — an error logged as an empty object | chapter 9 (not written) |
| `SYNC2 §7.3` — paths with `?` or `#` broke GitHub URLs | chapter 8 (not written) |
| `SYNC2 §7.4` — a silent skip lost a file for good | §4.5 |
| `SYNC2 §7.5` — a 422 on deleting a path GitHub no longer has | §4.7 |
| `SYNC2 §7.6` — files over 1 MB read as empty through the contents API | chapter 8 (not written) |
| `SYNC2 §7.7` — a settings file vanished between listing and reading | §3.4 |
| `SYNC2 §7.8` — plugin code tie-break took the head's date | §4.3; chapter 7 (not written) |
| `SYNC2 §7.9` | not carried |
| `SYNC2 §7.10` — a head read right after a push returns the previous head | §4.8 |
| `SYNC2 §7.11` — a conflict copy inside a plugin folder | §4.3; chapter 7 (not written) |
| `SYNC2 §7.12` — the same unsent edit committed again and again | §3.3 |
| `SYNC2 §7.13` — an untouched file in conflict committed every time | §3.3, §5.6 |
| `SYNC2 §7.14` | not carried |
| `SYNC2 §8` — work in background threads | chapter 8 (not written); partly §0.2, §3.4 |
| `SYNC2 §8.1` — how the worker code is built into one bundle | chapter 8 (not written) |
| `SYNC2 §8.2` — size thresholds for moving work to a thread | chapter 8 (not written); partly §3.4 |
| `SYNC2 §8.3` — what a worker can and cannot do | chapter 8 (not written) |
| `SYNC2 §8.4` — Cancel: stopping requests and pauses | §4.12, §6.7, §3.10; chapter 8 (not written) |
| `SYNC2 §8.5` — falling back to the main thread | chapter 8 (not written) |
| `SYNC2 §8.6` — size limit for automatic merges | §4.3 |
| `SYNC2 §9` — decide by fingerprints before downloading | §4.3, §4.6 |
| `SYNC2 §10` — writing a note Obsidian has open, in place | §6.3 |
| `SYNC2 §10.1` — in-place steps and the marker | §6.3 |
| `SYNC2 §10.2` — the sweep for in-place markers | §6.3, §6.4 |
| `SYNC2 §10.3` — why the rename way has no marker | §6.3 |
| `SYNC2 §11` — reloading a plugin whose files changed | chapter 7 (not written); partly §6.4 |
| `SYNC2 §11.1` — which plugin files trigger a reload | chapter 7 (not written) |
| `SYNC2 §11.2` — reload after a drain and after the start-up sweep | chapter 7 (not written); partly §6.4 |
| `SYNC2 §11.3` — when the reload is scheduled | chapter 7 (not written) |
| `SYNC2 §11.4` — reloading this plugin itself | chapter 7 (not written); partly §6.4, §6.7 |
| `SYNC2 §11.5` — two copies of the plugin during a reload | §6.7, §6.4 |
| `SYNC2 §12` — installing this plugin's own update safely | chapter 7 (not written); partly §6.3, §6.4 |
| `SYNC2 §12.1` | not carried |
| `SYNC2 §12.2` — the marker file | chapter 7 (not written); partly §6.3 |
| `SYNC2 §12.3` | not carried |
| `SYNC2 §12.4` — what the start does with marker and staged copy | chapter 7 (not written); partly §6.4 |
| `SYNC2 §12.5` — a stop at each step of the self-update | chapter 7 (not written) |
| `SYNC2 §12.6` — what the self-update protocol does not cover | chapter 7 (not written); partly §6.3 |
| `SYNC2 §13` — which dot-paths sync | §2.3; partly §3.4 |
| `SYNC2 §13.1` — the rules D1–D7 | §2.3, §2.2, §2.4, §2.5 |
| `SYNC2 §13.2` — the two managed sections of `.gitignore` | §2.5; partly §6.3 |
| `SYNC2 §13.3` — listing opted-in dot-paths; scope per operation | §2.3, §2.2; partly §3.4 |
| `SYNC2 §13.4` — a failed folder walk concludes no deletion | §2.3, §3.4 |
| `SYNC2 §13.5` — leaving the synced set is not a deletion | §2.9, §3.4 |
| `SYNC2 §13.6` — where scope differs from git | §2.12 |
| `SYNC2 §14` — glossary | §0.9, §10.1 |

### `docs/tasks/SYNC2-NEW-DRAIN.md`

| Old section | New section |
|---|---|
| `NEW-DRAIN "9."` | not carried |
| `NEW-DRAIN §I` — base info: baselines, change detection, the queue | §1.5.2, §1.5.3, §3.3 |
| `NEW-DRAIN §I п.1` — per-file baseline: agreed SHA, size, mtime | §1.5.2 |
| `NEW-DRAIN §I п.2` — how a changed vault file is detected (size, then SHA; queue before baseline) | §3.3 |
| `NEW-DRAIN §I п.3` — queued batches carry the committed fingerprints | §1.5.3 |
| `NEW-DRAIN §II` — drain principles: tracked files, push chaining, one transaction | §4.2 |
| `NEW-DRAIN §II.1` — `_diff3(base, local, remote)`: the decision rule | §4.3 |
| `NEW-DRAIN §II.1 п.1` — which files may be resolved at all (`.gitignore` scope) | §2.2 |
| `NEW-DRAIN §II.1 п.2` — equality rules (same on both sides; neither side) | §4.3 |
| `NEW-DRAIN §II.1 п.3` — configDir branch: no conflict copies; user `.gitignore` exception; managed `.gitignore` version lines | §4.3 |
| `NEW-DRAIN §II.1 п.3.a` — plugin code files resolved by plugin version | §4.3 |
| `NEW-DRAIN §II.1 п.3.b.e` — newest-edit tie-break and where each time comes from | §4.3 |
| `NEW-DRAIN §II.1 п.4` — standard rules for ordinary files (4.1–4.6) | §4.3 |
| `NEW-DRAIN §II.1 п.4.7` (rule 7) — auto-merge size limit; 0 turns merging off | §4.3 |
| `NEW-DRAIN §II.2` — four drain scenarios per file | §4.4, §4.11 |
| `NEW-DRAIN §II.3` — rolling base when both sides changed; 422 redo; vault step; crash replay | §4.4, §4.8 |
| `NEW-DRAIN §II.4` — no remote changes: chained sends, vault untouched | §4.4, §4.11 |
| `NEW-DRAIN §II.5` — remote changes only: received in the vault phase; a conflict found there | §4.11, §4.9 |
| `NEW-DRAIN §II.6` — manual-conflict mode across a drain | §5.2 |
| `NEW-DRAIN §II.6 STEP1` — a conflict born in a batch | §4.9, §5.2 |
| `NEW-DRAIN §II.6 STEP2` — a file already in conflict: edits go to the branch; the Commit compares with the branch version | §5.6, §3.3 |
| `NEW-DRAIN §II.6 STEP3` — vault phase: first copy, replace or append; origin as ancestor | §5.4 |
| `NEW-DRAIN §II.6 п.8` — network failure aborts; a confirmed-missing version cancels or skips | §5.8 |
| `NEW-DRAIN §II.7` — crash-safe conflict-branch push: name before network, live check | §5.3, §5.10.4 |
| `NEW-DRAIN §II.7.1` — lazy minting of the branch name; empty sync = 1 request | §5.3, §5.10.4 |
| `NEW-DRAIN §II.8` — taking a batch: the R3b claim protocol and its crash repair | §3.9, §6.3 |
| `NEW-DRAIN §II.9` — sync-store reads: hash on load, name is no proof | §6.3, §1.5.3 |
| `NEW-DRAIN §II.10` — network retries: one helper | §4.12 |
| `NEW-DRAIN §II.11` — crash-safe replacement of a conflict copy (mark transaction, no fsync) | §5.5 |
| `NEW-DRAIN §II.12` — hybrid discovery (layer 1): compare, else the full tree | §4.5 |
| `NEW-DRAIN §II.13` — push-side per-path check (layer 2) | §4.6, §4.14.3 |
| `NEW-DRAIN §II.13.1` — layer 2 clears the remote time; refetch it for the configDir tie-break | §4.3 |
| `NEW-DRAIN §II.13.2` — read the head's file list ourselves for larger batches | §4.6 |
| `NEW-DRAIN §II.13.2` — the ≥ 4-entry rule | §4.6 |
| `NEW-DRAIN §II.13.2` — a commit's tree is the answer, not a cache | §4.6 |
| `NEW-DRAIN §II.13.2 "truncated"` — a cut-off tree is never used | §4.6 |
| `NEW-DRAIN §II.13.2` — the tree request and its cost | §4.5 |
| `NEW-DRAIN §II.13.2` — the ~20 000-file ceiling is the plugin's limit | §4.5 |
| `NEW-DRAIN §II.13.2` — compare plus tree in one run is accepted | §4.6 |
| `NEW-DRAIN §II.13.2` — layer 2 is not narrowed | §4.14.3 |
| `NEW-DRAIN §II.14` — finalize: reachability merge, not content merge | §4.10 |
| `NEW-DRAIN §II.15` — main push: inline content, tree accumulator, uploaded blobs | §4.7 |
| `NEW-DRAIN §II.15` — why one upload per file is unacceptable | §4.7 |
| `NEW-DRAIN §II.15` — inline only for proven UTF-8 text | §4.7 |
| `NEW-DRAIN §II.15` — partial trees at 1 MB | §4.7 |
| `NEW-DRAIN §II.15` — large text uploaded as text, SHA checked | §4.7 |
| `NEW-DRAIN §II.15 "uploadedBlobs"` — resume uploads; 422 forgets them | §4.7 |
| `NEW-DRAIN §II.15` — empty batch compared with the original tree | §4.7 |
| `NEW-DRAIN §II.15` — the conflict branch keeps the simple push | §4.9 |
| `NEW-DRAIN §II.15` — trees discarded, uploads kept | §4.8 |
| `NEW-DRAIN §II.15` — 100-file batches | §3.7 |
| `NEW-DRAIN §II.16` — progress notice: two counters, one timer | chapter 9 (not written) |
| `NEW-DRAIN §II.16` — two counters that grow on the fly | chapter 9 (not written) |
| `NEW-DRAIN §II.16` — when the pull counter moves | chapter 9 (not written) |
| `NEW-DRAIN §II.16` — the 2-second rule | chapter 9 (not written) |
| `NEW-DRAIN §II.16` — the notice's lines | chapter 9 (not written) |
| `NEW-DRAIN §II.16` — one notice for the whole operation | chapter 9 (not written) |
| `NEW-DRAIN §II.16` — the summary counts real changes | chapter 9 (not written) |
| `NEW-DRAIN §II.16` — status bar queue depth | chapter 9 (not written) |
| `NEW-DRAIN §II.17` — Cancel: where the drain checks; epilogue has none | §4.12, §6.7 |
| `NEW-DRAIN §II.17` — a cancelled sync reports no success | chapter 9 (not written) |
| `NEW-DRAIN §II.17` | not carried |
| `NEW-DRAIN §II.18` — one guard for Sync and a standalone drain | §3.10, §4.14.1 |
| `NEW-DRAIN §II.19` — progress log: one line per settled file | §1.5.5, §6.6, §6.8 |
| `NEW-DRAIN §II.20` — "same content" after the user's normalization | §4.11 |
| `NEW-DRAIN §II.21` — files over GitHub's size limit are not synced | §3.6, §4.7 |
| `NEW-DRAIN §III` — approximate pseudocode of the whole drain | §4.2, §4.14.1 |
| `NEW-DRAIN §III "TrackedFile / FileInfo"` — shape of a tracked file and a file version | §1.7.4 |
| `NEW-DRAIN §III "_diff3()"` (incl. CRLF residual case, the proof, rule-7 lazy size) — the rule as code | §4.3 |
| `NEW-DRAIN §III` (sibling helpers: names, write, read, find) — conflict-copy file helpers | §5.4 |
| `NEW-DRAIN §III getCommitInfoForPath` / "lazy sites" — device label and commit date fetched per path | §4.5 |
| `NEW-DRAIN §III STEP3 replace-transaction helpers` — mark, verify, recover | §5.5 |
| `NEW-DRAIN §III process_conflicts()` (rules 2.1–2.4, TRACKED vs SYNTHETIC) — ledger vs disk | §5.6, §5.7 |
| `NEW-DRAIN §III restoreTrackedFilesFromDiskOrCreateNewOne` (seeding, RECONCILE) — resume from journal + ledger | §1.5.4, §5.6, §6.6 |
| `NEW-DRAIN §III` drain prologue (step 0: copy-replacement recovery, sweep, replay) | §4.2 |
| `NEW-DRAIN §III restart_batch` block (token, guarded head, cold start, discovery) | §4.2, §4.8 |
| `NEW-DRAIN §III pull-folding` — discovered changes replace the remote half | §4.5 |
| `NEW-DRAIN §III "for each local in batch"` prologue — load local from the store, else repair from the vault | §4.7, §6.3 |
| `NEW-DRAIN §III STEP1 / STEP2` (batch loop) — conflict branch pushes | §4.9, §5.3 |
| `NEW-DRAIN §III` — a 422 on the private branch: re-read, 3 attempts | §5.3 |
| `NEW-DRAIN §III 422-CAP` — at most five refusals in a row, save nothing | §4.8 |
| `NEW-DRAIN §III mtime invariant` — remote time = the pushed commit's date | §4.7 |
| `NEW-DRAIN §III` — end-of-batch saves and batch removal | §6.6 |
| `NEW-DRAIN §III FINALIZE` — join the conflict branch once, after the batches | §4.10 |
| `NEW-DRAIN §III Vault-step` (incl. STEP3, conflicts born there, annotations) — write the vault last | §4.11, §5.4 |
| `NEW-DRAIN §III epilogue steps 1–5` — baselines, ledger, anchor, journal, sweep | §4.11 |
| `NEW-DRAIN §III` progress-indicator note — never pay a request per file for a progress bar | chapter 9 (not written) |
| `NEW-DRAIN §IV` — crash recovery matrix | §6.6 |
| `NEW-DRAIN §IV.1` — idempotency of each side effect | §6.6 |
| `NEW-DRAIN §IV.2` — crash points over one batch | §6.6 |
| `NEW-DRAIN §IV.2 row 7a` — the vault already holds the journal's remote → it is the base | §4.5 |
| `NEW-DRAIN §IV.2 row 12` — journal removed, final sweep not run | §6.6 |
| `NEW-DRAIN §IV.3` | not carried |
| `NEW-DRAIN §IV.4` — skip matrix: a skipped path must not keep a lying baseline | §6.11.4, §4.11 |
| `NEW-DRAIN §IV.4` | not carried |
| `NEW-DRAIN §IV.4` — every new skip un-tracks and rechecks | §6.11.4 |
| `NEW-DRAIN §V` — drain-journal persistence: two alternating copies, ledger first | §1.5.4, §1.7.1, §1.7.4, §6.6 |
| `NEW-DRAIN §VI` — parallelism and performance model | §4.2, §4.14.3 |
| `NEW-DRAIN §VI.0` — the three-way merge never runs on the main thread | §4.3 |
| `NEW-DRAIN §VI.1` — two hard limits: batches in order; one tree per batch after the loop | §4.2 |
| `NEW-DRAIN §VI.2` — files inside a batch are sequential | §4.14.3 |
| `NEW-DRAIN §VI.3` — what stays sequential: creating copies | §4.14.3 |
| `NEW-DRAIN §VI.4` — guard condition: a path at most once per batch | §3.8 |
| `NEW-DRAIN §VII` | not carried |
| `NEW-DRAIN §VII.1` — compare's silent 300-file cap; layers 1 and 2 | §4.5, §4.6, §4.14.3 |
| `NEW-DRAIN §VII.2` — a file deleted mid-drain is DELETED, not absent | §4.11 |
| `NEW-DRAIN §VII.3` — journal scale; rewrite whole per batch | §1.7.4 |
| `NEW-DRAIN §VII.4` — copy name time = remote commit date | §5.4 |
| `NEW-DRAIN §VII.5` — tracked remote time = the commit's stored date | §4.7, §4.14.3 |
| `NEW-DRAIN §IX` | not carried |
| `NEW-DRAIN §IX.1` | not carried |
| `NEW-DRAIN §IX.2` | not carried |
| `NEW-DRAIN §IX.3` | not carried |
| `NEW-DRAIN §IX.3.1` | not carried |
| `NEW-DRAIN §IX.3.1 "L.1"` | not carried |
| `NEW-DRAIN §IX.3.2` | not carried |
| `NEW-DRAIN §IX.4` | not carried |
| `NEW-DRAIN §VIII` | not carried |
| `NEW-DRAIN §VIII A` | not carried |
| `NEW-DRAIN §VIII A.1` | not carried |
| `NEW-DRAIN §VIII B` | not carried |
| `NEW-DRAIN §VIII C` | not carried |
| `NEW-DRAIN §VIII D` | not carried |
| `NEW-DRAIN §VIII D.21–D.22` | not carried |
| `NEW-DRAIN §VIII E` | not carried |
| `NEW-DRAIN §VIII F` | not carried |
| `NEW-DRAIN §VIII G` | not carried |
| `NEW-DRAIN §VIII H` | not carried |
| `NEW-DRAIN §VIII I` | not carried |
| `NEW-DRAIN §VIII J` | not carried |
| `NEW-DRAIN §VIII K` | not carried |
| `NEW-DRAIN §VIII L` | not carried |
| `NEW-DRAIN §VIII M` | not carried |
| `NEW-DRAIN §VIII O` | not carried |
| `NEW-DRAIN §VIII P` | not carried |
| `NEW-DRAIN §VIII Q` | not carried |
| `NEW-DRAIN §VIII N` | not carried |

### `docs/tasks/SYNC2-FIX.md`

| Old section | New section |
|---|---|
| `SYNC2-FIX §0` | not carried |
| `SYNC2-FIX §1` | not carried |
| `SYNC2-FIX §1.1` | not carried |
| `SYNC2-FIX §1.2` | not carried |
| `SYNC2-FIX §2` — invariants I1–I7 | §0.7 |
| `SYNC2-FIX §3` | not carried |
| `SYNC2-FIX §3.1` | not carried |
| `SYNC2-FIX §3.2` | not carried |
| `SYNC2-FIX §3.3` — weak spot: eventually consistent head read | §4.1, §4.8 |
| `SYNC2-FIX §4` | not carried |
| `SYNC2-FIX §4.1` — three cooperative §7.10 fixes | §4.2, §4.8 |
| `SYNC2-FIX §4.2` | not carried |
| `SYNC2-FIX §4.3` | not carried |
| `SYNC2-FIX §5` — local commit and concurrency | §3.2, §3.9, §3.10 |
| `SYNC2-FIX §5.1` | not carried |
| `SYNC2-FIX §5.2` — recent commit rules: §40, §26, commit timestamp | §3.3, §3.7 |
| `SYNC2-FIX §5.3` — concurrency matrix, commit beside drain | §3.9 |
| `SYNC2-FIX §5.4` — size-first short-circuit; the mtime∧size shortcut | §1.3, §3.3 |
| `SYNC2-FIX §5.4` "Three references the SHA is compared with" | §3.3 |
| `SYNC2-FIX §5.4` | not carried |
| `SYNC2-FIX §5.4` "Why it is worth it" | not carried |
| `SYNC2-FIX §6` — requirements R1–R6 for the new algorithm (cited 7×) | §3.9, §3.10, §4.6, §4.8 |
| `SYNC2-FIX §6 R1` — check batch paths against the live remote before push | §4.6 |
| `SYNC2-FIX §6 R2` — an unfinished state is finished by the next sync | §0.7 |
| `SYNC2-FIX §6 R3` — commit and drain never mutate shared state at once | §3.9 |
| `SYNC2-FIX §6 R3a` — commit singleton with a coalescing bell | §3.10 |
| `SYNC2-FIX §6 R3b` — commit↔drain markers `.attempted-commit` / `.attempted` | §3.9 |
| `SYNC2-FIX §6 R3b` "TOCTOU on the claim" + "Claim protocol (Peterson)" | §3.9, §3.14.4 |
| `SYNC2-FIX §6 R3b` "Consequence — batch writes stay plain" | §3.8 |
| `SYNC2-FIX §6 R3b` "Open gap — the drain is also an appender" | §3.14.4 |
| `SYNC2-FIX §6 R4` — every retry bounded | §4.12 |
| `SYNC2-FIX §6 R5` — keep "what goes into the next commit" | §3.3 |
| `SYNC2-FIX §6 R6` — keep the stale-read guard; chaining allowed | §4.8 |
| `SYNC2-FIX §6` | not carried |
| `SYNC2-FIX §7` | not carried |
| `SYNC2-FIX §7` "Level 1" | not carried |
| `SYNC2-FIX §7` "Level 2" | not carried |
| `SYNC2-FIX §7` "Level 3" | not carried |
| `SYNC2-FIX §7` "Level 4" | not carried |
| `SYNC2-FIX §7` "Level 5" | not carried |
| `SYNC2-FIX §7` "Level 6" | not carried |
| `SYNC2-FIX §8` — conflict resolution in the drain | §4.9, §5.2 |
| `SYNC2-FIX §8.0` | not carried |
| `SYNC2-FIX §8.1` — three places a conflict lives | §5.1 |
| `SYNC2-FIX §8.2` — birth of a conflict: the auto-merge gate | §4.3 |
| `SYNC2-FIX §8.2.1` — merge does not keep line endings; the short-circuit is normative (cited 3×) | §4.3 |
| `SYNC2-FIX §8.3` — registering a conflict: three writes | §5.2 |
| `SYNC2-FIX §8.4` — who resolves: two phases at drain start | §5.6 |
| `SYNC2-FIX §8.5` — finalize gate | §4.10 |
| `SYNC2-FIX §8.6` | not carried |
| `SYNC2-FIX §8.7` | not carried |
| `SYNC2-FIX §8.8` — successive remote versions: fold, not pile-up | §5.4 |
| `SYNC2-FIX §8.8.1` — two independent tracks while a conflict lives | §5.2 |
| `SYNC2-FIX §8.8.2` — problem: a pile of copies | §5.10.4 |
| `SYNC2-FIX §8.8.3` — fold by chained three-way merge | §5.4 |
| `SYNC2-FIX §8.8.4` — why the base is the copy's origin | §5.4 |
| `SYNC2-FIX §8.8.5` — availability of the origin | §5.4 |
| `SYNC2-FIX §8.8.6` — what to store; the copy changing under the person | §5.4, §5.6 |
| `SYNC2-FIX §9` | not carried |
| `SYNC2-FIX §10` — chained rebase, rolling base (cited 1×) | §4.4 |
| `SYNC2-FIX §10.0` — I7 decides for the chain | §4.4 |
| `SYNC2-FIX §10.1` | not carried |
| `SYNC2-FIX §10.2` — the chain with a rolling pair | §4.4 |
| `SYNC2-FIX §10.3` | not carried |
| `SYNC2-FIX §10.4` — two chain variants; (B) chosen | §4.4 |
| `SYNC2-FIX §10.5` | not carried |
| `SYNC2-FIX §10.6` | not carried |
| `SYNC2-FIX §10.7` | not carried |
| `SYNC2-FIX §11` | not carried |
| `SYNC2-FIX §11 П1` | not carried |
| `SYNC2-FIX §11 П2` — the queue is the durable list of unfinished work | §1.5.3 |
| `SYNC2-FIX §11 П3` | not carried |
| `SYNC2-FIX §11 П4` | not carried |
| `SYNC2-FIX §11 П5` | not carried |
| `SYNC2-FIX §11 П6` — nothing precomputed for future batches | §4.4 |
| `SYNC2-FIX §11 П7` | not carried |
| `SYNC2-FIX §11 П8` — merged result written back to the vault | §4.11 |
| `SYNC2-FIX §11 П9` — merge quality is node-diff3 as it is | §4.3 |
| `SYNC2-FIX §11 П10` — a 422 is a soft crash of one batch | §4.8 |
| `SYNC2-FIX §11 П11` — no empty commits | §4.7 |
| `SYNC2-FIX §12` — content-addressed sync store (cited 1×) | §1.5.3 |
| `SYNC2-FIX §12.1` — storage model (cited 1× named, 1× bare) | §1.5.3, §1.7.3 |
| `SYNC2-FIX §12.2` — what the store gives and does not (cited 2× bare) | §1.5.3 |
| `SYNC2-FIX §12.3` — name: two kinds of content, a store not a cache (cited 1× bare) | §1.5.3 |
| `SYNC2-FIX §12.4` — write order: metadata before content (cited 14× bare) | §3.8 |
| `SYNC2-FIX §12.5` — lifetime and sweep (cited 1× named, ~15× bare) | §1.5.3, §6.3 |
| `SYNC2-FIX §12.5.A` — sweep beside a Commit without a lock (cited 1× bare) | §3.9 |
| `SYNC2-FIX §12.5.B` — the dedup window ordering cannot close (cited 2× bare) | §3.14.1 |
| `SYNC2-FIX §12.5.C` — third run point: plugin start | §6.4 |
| `SYNC2-FIX §12.5.D` — fourth source: bases of open conflicts (cited 2× bare) | §1.5.3, §1.7.5 |
| `SYNC2-FIX §12.6` — crash recovery: repair, else the path stays behind (cited 4× bare) | §6.3 |
| `SYNC2-FIX §12.7` — what the Commit compares with while a drain is deferred (cited 1×) | §1.5.5, §3.3 |
| `SYNC2-FIX §12.8` | not carried |
| `SYNC2-FIX §12.9` — two-stage compare: size, then SHA (cited 5× bare) | §1.3 |

### `docs/tasks/SYNC2-MASTER-PLAN.md`

| Old section | New section |
|---|---|
| `MASTER-PLAN §0` | not carried |
| `MASTER-PLAN §1` | not carried |
| `MASTER-PLAN §2` | not carried |
| `MASTER-PLAN Phase 0` | not carried |
| `MASTER-PLAN Phase 0 §0.1` | not carried |
| `MASTER-PLAN Phase 0 §0.2` | not carried |
| `MASTER-PLAN Phase 0 §0.3` | not carried |
| `MASTER-PLAN Phase 1` | not carried |
| `MASTER-PLAN Phase 1.5` — cold start, no separate bootstrap | §4.5 |
| `MASTER-PLAN Phase 1.5` "Three first-run cases" | §4.3, §4.5, §4.7 |
| `MASTER-PLAN Phase 1.6` | not carried |
| `MASTER-PLAN Phase 2` | not carried |
| `MASTER-PLAN Phase 2 §2.1` — batch folders stay; only `vault/` goes (cited 2×) | §1.5.3, §1.7.3 |
| `MASTER-PLAN Phase 2 §2.2` — the batch metafile's fields (cited 3×) | §1.7.3 |
| `MASTER-PLAN Phase 2 §2.2 п.4` — data files without a dot, markers with one (cited 1× named, 2× bare) | §1.5.7 |
| `MASTER-PLAN Phase 2 §2.2 п.5` — mobile byte transport in the sync store (cited 1×) | chapter 8 (not written) |
| `MASTER-PLAN Phase 3` | not carried |
| `MASTER-PLAN Phase 4` | not carried |
| `MASTER-PLAN Phase 4 §4.0` | not carried |
| `MASTER-PLAN Phase 4 §4.1` — progress indicator, no request for counters | chapter 9 (not written) |
| `MASTER-PLAN Phase 4 §4.2` | not carried |
| `MASTER-PLAN Phase 5` | not carried |
| `MASTER-PLAN Phase 5 §5.0` | not carried |
| `MASTER-PLAN Phase 5.5` | not carried |
| `MASTER-PLAN Phase 5.5 §5.5.0` — approved cutover plan (cited 5×) | §3.7, §4.7, §4.11, §6.4 |
| `MASTER-PLAN Phase 5.5 §5.5.0` starting decisions and steps 1–3 | not carried |
| `MASTER-PLAN Phase 5.5 §5.5.0 п.4` — the switch, questions 1–2 (cited `§5.5.0/4`) | §3.7, §4.7, §4.9 |
| `MASTER-PLAN Phase 5.5 §5.5.0 п.4 decision 3` — canonical names in the vault phase, honest baseline (cited `main.ts:1789`) | §4.11, §3.5 |
| `MASTER-PLAN Phase 5.5 §5.5.0 п.5` — wiring: start-up batch repair, sweep at both ends | §6.4, §3.8 |
| `MASTER-PLAN Phase 5.5 §5.5.0 п.6` and the gate (cited `live-cold-start.test.ts:5`) | not carried |
| `MASTER-PLAN` "Size without a request — done" | §4.3, §4.11 |
| `MASTER-PLAN` | not carried |
| `MASTER-PLAN Phase 6` — crash matrix; what a skipped vault write tells the person | §5.8 |
| `MASTER-PLAN Phase 6` | not carried |
| `MASTER-PLAN Phase 7` | not carried |
| `MASTER-PLAN §3` | not carried |
| `MASTER-PLAN §4` | not carried |
| `MASTER-PLAN §5` | not carried |
| `MASTER-PLAN §6` | not carried |
| `MASTER-PLAN §6.1` | not carried |
| `MASTER-PLAN §6.2` | not carried |
| `MASTER-PLAN §6.3` — what the Commit compares with while a drain is deferred (bare `main.ts:1716`) | §1.5.5, §3.3 |
| `MASTER-PLAN §6.4` — both sides present, different, no base: conflict (cited 5×, bare `drain.ts:2101`) | §4.3 |
| `MASTER-PLAN §6.5` — plugin holds in this engine | chapter 7 (not written) |
| `MASTER-PLAN §6.6` — bootstrap: no separate mechanism (cited `sync2-manager.ts:30`) | §4.5 |
| `MASTER-PLAN §6.7` | not carried |
| `MASTER-PLAN §7` | not carried |
| `MASTER-PLAN §7.1` — line-ending fix already done | §4.3 |
| `MASTER-PLAN §7.2` — a fold must refresh the time (bare in `batch-writer.ts`, `batch-metafile.ts`) | §3.8 |
| `MASTER-PLAN §7.3` — explicit dedup by path (bare in `batch-writer.ts`, `batch-metafile.ts`) | §3.8 |
| `MASTER-PLAN §7.6 (first)` — a skipped path got an unearned baseline | §4.11, §4.5 |
| `MASTER-PLAN §7.7 (first)` | not carried |
| `MASTER-PLAN §7.7 (first)` "Bin 1" | not carried |
| `MASTER-PLAN §7.7 (first)` "Bin 2" | not carried |
| `MASTER-PLAN §7.7 (first)` "Bin 3" | not carried |
| `MASTER-PLAN §7.4` — plugin-update bootloader exists | chapter 7 (not written) |
| `MASTER-PLAN §7.5` — disk peak on a first sync | chapter 8 (not written) |
| `MASTER-PLAN §7.5.1` — a restart is not cheaper without upload records | §4.7 |
| `MASTER-PLAN §7.6 (second)` — re-deriving a lost baseline map is not needed | §1.5.2 |
| `MASTER-PLAN §7.7 (second)` — inline text and upload records restored | §4.7 |
| `MASTER-PLAN §7.7.1` — inline-content mechanics | §4.7 |
| `MASTER-PLAN §7.7.1 Q1` — how a file is known to be text | §4.7 |
| `MASTER-PLAN §7.7.1 Q2` — hold text, flush at a threshold | §4.7 |
| `MASTER-PLAN §7.7.1 Q3` — at most 100 files per commit | §3.7 |
| `MASTER-PLAN §7.8` | not carried |
| `MASTER-PLAN §7.8.1` | not carried |
| `MASTER-PLAN §7.8.2` — the queue rule exists; the journal as a third tier | §3.3 |
| `MASTER-PLAN §7.8.3` | not carried |
| `MASTER-PLAN §7.8.4` | not carried |
| `MASTER-PLAN §7.8.6` | not carried |
| `MASTER-PLAN §7.8.5` — a per-batch sweep frees no disk during a drain | chapter 8 (not written) |
| `MASTER-PLAN §8` | not carried |
| `MASTER-PLAN §8.1` | not carried |
| `MASTER-PLAN §8.1.1` | not carried |
| `MASTER-PLAN §8.1.2` | not carried |
| `MASTER-PLAN §8.1.3` | not carried |
| `MASTER-PLAN §8.1.4` | not carried |
| `MASTER-PLAN §8.1.5` | not carried |
| `MASTER-PLAN §8.2` | not carried |

### `docs/tasks/SYNC2-METAFILE-REFACTOR.md`

| Old section | New section |
|---|---|
| `METAFILE §1` — what the data is and why it is hard to store (cited 4×) | §1.5.1, §1.5.2 |
| `METAFILE §1.A` — global sync parameters, "hot" (cited 1× bare) | §1.5.1 |
| `METAFILE §1.B` | not carried |
| `METAFILE §1.C` — per-file baseline map, "cold" (cited 3× bare) | §1.5.2 |
| `METAFILE §1` "Storage problem — write amplification" | §1.7.6 |
| `METAFILE §1` "Recovery — not a local rescan" (with its open problem) | §1.5.1, §1.5.2 |
| `METAFILE §2` — storage design | §1.7.1, §1.7.2 |
| `METAFILE §2.1` — hot: two-slot ping-pong with `seq` (cited 2× named, more bare) | §1.7.1 |
| `METAFILE §2.1.1` — a counter, not a clock (cited 2× bare) | §1.7.1 |
| `METAFILE §2.1.2` — the rest of the record shape (cited 1× named, 1× bare) | §1.7.1, §1.7.4 |
| `METAFILE §2.2` — cold: hash buckets and an MRU cache (cited 2×) | §1.7.2 |
| `METAFILE §2.2.1` — group operations by bucket first (cited 1× named, ~16× bare) | §1.7.2 |
| `METAFILE §2.4` — on-disk layout | §1.2, §1.7.1, §1.7.2 |
| `METAFILE §3` — strengths | §1.7.6 |
| `METAFILE §4` | not carried |
| `METAFILE §5` — questions, open and closed | §1.7.2, §1.5.1 |

### `docs/tasks/SYNC2-COMMIT-PASS-PERF.md`

| Old section | New section |
|---|---|
| `COMMIT-PASS-PERF §0` | not carried |
| `COMMIT-PASS-PERF §1` — where a Commit spends its time | §3.4, §3.3 |
| `COMMIT-PASS-PERF §1.1` — listing the files; dot-paths cost more | §3.4 |
| `COMMIT-PASS-PERF §1.2` — files a drain wrote are read once more, not a phase | §3.3 |
| `COMMIT-PASS-PERF §1.3` | not carried |
| `COMMIT-PASS-PERF §2` — what each phase knows at its start | §3.4 |
| `COMMIT-PASS-PERF §3` | not carried |
| `COMMIT-PASS-PERF §3 Step 1` — fingerprints in a background thread | §3.4, §3.14.4, §3.14.1 |
| `COMMIT-PASS-PERF §3 Step 2` — store the content when it is fingerprinted | §3.4, §3.14.4 |
| `COMMIT-PASS-PERF §2.1` — one transform for scan and writer; pins | §3.6, §3.7, §3.14.1 |
| `COMMIT-PASS-PERF §3 Step 3` — measurements as a time budget | §3.11, §3.14.1 |
| `COMMIT-PASS-PERF §3.1` — the Commit's phases and their lines | §3.11, §3.4 |
| `COMMIT-PASS-PERF §3.2` — what the statistics keep | §3.14.1, §3.14.4 |
| `COMMIT-PASS-PERF §3 Step 4` — no "Committed N files" inside a Sync | §3.11 |
| `COMMIT-PASS-PERF §4` — one notice for Commit and drain | §3.11, §3.14.4 |
| `COMMIT-PASS-PERF §4.0` | not carried |
| `COMMIT-PASS-PERF §5` | not carried |
| `COMMIT-PASS-PERF §5.1` | not carried |
| `COMMIT-PASS-PERF §5.2` | not carried |
| `COMMIT-PASS-PERF §6` — sweep races with reused contents | §6.3, §3.14.1 |
| `COMMIT-PASS-PERF §6.1` — a lock per removal; pins per owner | §3.14.1, §6.3, §3.14.4 |
| `COMMIT-PASS-PERF §6.2` — the lock and pins as built; measurements | §6.3, §3.14.1, §3.14.4 |

### `docs/tasks/SYNC2-RESET-PLUGIN.md`

| Old section | New section |
|---|---|
| `RESET-PLUGIN §1` — a Reset must remove the files, not rewrite them | §6.7, §1.7.1 |
| `RESET-PLUGIN §2` | not carried |
| `RESET-PLUGIN §2.1` | not carried |
| `RESET-PLUGIN §3` — what a Reset destroys (D1–D4) | §6.7, §1.5.1 |
| `RESET-PLUGIN §4` — order, waiting, marker, window text (O1–O6) | §6.7, §6.4, §1.5.7; chapter 9 (not written) |

### `docs/tasks/SYNC2-PLUGIN-UPDATE-COMPAT.md`

| Old section | New section |
|---|---|
| `PLUGIN-UPDATE-COMPAT` note A — the plugin-code rule and the base | §4.3 |
| `PLUGIN-UPDATE-COMPAT` note B — the plugin's own staged update | §6.7; chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT` note C — an installed self-update and the next Commit | §6.4, §6.3; chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT` note D — a file the device never had | §4.3, §4.7 |
| `PLUGIN-UPDATE-COMPAT §1` | not carried |
| `PLUGIN-UPDATE-COMPAT §2` — checked facts about Obsidian's plugin loader | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §2.1` — minAppVersion is not checked at load | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §2.2` — why the plugin failed: a class extends a missing API | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §2.3` — enablePlugin returns false, does not throw | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §2.4` — reloadPlugin does not exist | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §2.5` — the enabled state is not ours to lose | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §2.6` — a failed load at start keeps the enabled state | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §2.7` — this loader surface is undocumented | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §3` — what is our fault and what is not | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §4` — Phase 1: honest reload | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §4.1` — skip a reload the new build cannot survive | chapter 7 (not written); partly §6.7 |
| `PLUGIN-UPDATE-COMPAT §4.2` — check that the reload worked | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §4.3` — what the person is told about reloads | chapter 7 (not written); chapter 9 (not written) |
| `PLUGIN-UPDATE-COMPAT §4.4` — our own plugin; removing it is local only | chapter 7 (not written); partly §6.4, §6.7 |
| `PLUGIN-UPDATE-COMPAT §5` — Phase 2: holding plugin updates | chapter 7 (not written); partly §1.5.1 |
| `PLUGIN-UPDATE-COMPAT §5.1` — the hold condition is a heuristic; desktop-only is not one | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.2` — when a hold is decided; the whole folder | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.3` — a held path is invisible both ways | §3.6, §4.6, §4.7; chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.4` — the hold record keeps the baselines | §1.5.1; chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.5` — shape of the hold record | §1.5.1, §1.7.1 |
| `PLUGIN-UPDATE-COMPAT §5.6` — releasing a hold inside the drain | chapter 7 (not written); partly §4.2 |
| `PLUGIN-UPDATE-COMPAT §5.7` — local plugin changes while held | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.8` — no UI, only log lines | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.9` | not carried |
| `PLUGIN-UPDATE-COMPAT §5.9.1` — our own plugin at a first sync | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.10` — how an incompatible build can still land | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.11` — a version line in each managed `.gitignore` | §2.5; partly §4.3, §5.4 |
| `PLUGIN-UPDATE-COMPAT §5.12` — revision for the current engine | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.12.1` — one hold gate; no separate first-sync path | §4.5; chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.12.2` — where the hold is decided; held entries in queued batches | chapter 7 (not written); partly §4.7, §4.14.1 |
| `PLUGIN-UPDATE-COMPAT §5.12.3` — releasing by comparing state, without a commit base | chapter 7 (not written); partly §4.14.1 |
| `PLUGIN-UPDATE-COMPAT §5.12.4` — baselines kept in the anchor record | §1.5.1; chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §5.12.5` — version rule for plugin code; its one-sided limit | §4.3; chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §6` | not carried |
| `PLUGIN-UPDATE-COMPAT §6.0` — test doubles: version check, plugin manager | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §6.1` | not carried |
| `PLUGIN-UPDATE-COMPAT §6.2` | not carried |
| `PLUGIN-UPDATE-COMPAT §6.3` | not carried |
| `PLUGIN-UPDATE-COMPAT §6.4` | not carried |
| `PLUGIN-UPDATE-COMPAT §6.5` | not carried |
| `PLUGIN-UPDATE-COMPAT §6.6` | not carried |
| `PLUGIN-UPDATE-COMPAT §6.7` | not carried |
| `PLUGIN-UPDATE-COMPAT §6.8` | not carried |
| `PLUGIN-UPDATE-COMPAT §7` — decisions | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §7.1` — the decisions table | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §7.1.1` — an unreadable incoming manifest: local wins, no hold | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §7.1.2` — a plugin deleted in the repository while held | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §7.2` — open: a plugin's files may come from both sides | chapter 7 (not written) |
| `PLUGIN-UPDATE-COMPAT §8` | not carried |
| `PLUGIN-UPDATE-COMPAT §8.1` | not carried |
| `PLUGIN-UPDATE-COMPAT §8.2` | not carried |
| `PLUGIN-UPDATE-COMPAT §8.3` | not carried |
| `PLUGIN-UPDATE-COMPAT §8.4` | not carried |
| `PLUGIN-UPDATE-COMPAT §8.5` | not carried |
| `PLUGIN-UPDATE-COMPAT §9` | not carried |
| `PLUGIN-UPDATE-COMPAT §9` note — the version rule as built | §4.3; chapter 7 (not written) |

### `docs/tasks/SPIKE-COMPARE-300.md`

| Old section | New section |
|---|---|
| `SPIKE-COMPARE-300 §1` — the comparison lists at most 300 files, silently | §4.5, §4.14.3 |
| `SPIKE-COMPARE-300 §2` | not carried |
| `SPIKE-COMPARE-300 §2.1` — the comparison detects a rewritten history | §4.5 |
| `SPIKE-COMPARE-300 §2.2` — "renamed" comes from similarity, not needed | §4.5 |
| `SPIKE-COMPARE-300 §2.3` — the full list's cut-off flag | §4.5 |
| `SPIKE-COMPARE-300 §3` — ways to read past 300 files | §4.5, §4.14.3 |
| `SPIKE-COMPARE-300 §3.а` — walk the commits one by one | §4.14.3 |
| `SPIKE-COMPARE-300 §3.б` — the head's full list against the baselines | §4.5, §4.14.3 |
| `SPIKE-COMPARE-300 §3.в` — comparison first; full list at exactly 300 | §4.5 |
| `SPIKE-COMPARE-300 §3.4` — check each sent file against the head | §4.6 |
| `SPIKE-COMPARE-300 §4` — a remote change's time, fetched only when needed | §4.5 |
| `SPIKE-COMPARE-300 §5` | not carried |
| `SPIKE-COMPARE-300 §6` — the decision: two independent layers | §4.5, §4.6 |
| `SPIKE-COMPARE-300 §6 Layer 1` — discovery | §4.5 |
| `SPIKE-COMPARE-300 §6 Layer 2` — per-file check before sending | §4.6 |
| `SPIKE-COMPARE-300 §7` | not carried |

### `docs/tasks/SPIKE-TREES-LIMIT.md`

| Old section | New section |
|---|---|
| `SPIKE-TREES-LIMIT §1` | not carried |
| `SPIKE-TREES-LIMIT §2` | not carried |
| `SPIKE-TREES-LIMIT §3` — results | chapter 8 (not written); partly §4.5 |
| `SPIKE-TREES-LIMIT §3 POST trees` — no entry limit up to 20 000 | chapter 8 (not written); partly §4.7 |
| `SPIKE-TREES-LIMIT §3 GET trees` — the read side reaches ~80 % of 7 MB | §4.5; chapter 8 (not written) |
| `SPIKE-TREES-LIMIT §4` — conclusions: a declared size limit | §4.5, §4.14.3, §0.8 |
| `SPIKE-TREES-LIMIT §4.1` — no count flush; only the 1 MB text flush | §4.7 |
| `SPIKE-TREES-LIMIT §4.2` — a cut-off list must fail loudly | §4.5, §0.8 |
| `SPIKE-TREES-LIMIT §4.3` | not carried |

### `docs/tasks/SYNC2-DOT-FILES-REFACTOR.md`

| Old section | New section |
|---|---|
| `DOT-FILES §0` — Obsidian's file index lists no dot-path; dot-paths stay out unless the root `.gitignore` names them | §2.3, §2.1 |
| `DOT-FILES §1` — one question for both directions makes per-device scopes safe; the cost follows what is opted in | §2.2, §2.3 |
| `DOT-FILES §1` | not carried |
| `DOT-FILES §2` — dot-paths: the model and its rules D1–D7 | §2.3, §2.2, §2.4 |
| `DOT-FILES D1` — a dot-path is outside the synchronized set unless permitted | §2.3 |
| `DOT-FILES D2` — three ways in, one opt-in set | §2.3 |
| `DOT-FILES D2.1` — the root `.gitignore` is always read; whether it travels is up to its rules | §2.3, §2.5 |
| `DOT-FILES D3` — an opted-in folder brings in its ordinary content; a nested dot-path needs a rule of its own | §2.3 |
| `DOT-FILES D4` — one question for both directions | §2.2 |
| `DOT-FILES D5` — a `.gitignore` counts in four places only; each file's rules are relative to its folder | §2.4 |
| `DOT-FILES D6` — no other `.gitignore` is synchronized | §2.4, §2.2 |
| `DOT-FILES D6a` — a rules file kept on one device, what that costs, how the person learns of it; secrets | §2.5, §2.7; chapter 9 (not written) |
| `DOT-FILES D7` — a dot-path is permitted only if the Commit can find it; the exception for an ordinary folder's `.gitkeep` | §2.3, §2.2, §2.11 |
| `DOT-FILES D8` — a file that comes back to the synchronized set | §2.9 |
| `DOT-FILES §3` — how a path is permitted | §2.2, §2.5 |
| `DOT-FILES §3.1` — the two blocks of the root `.gitignore`: their rules and their strength | §2.5, §2.3, §2.6, §2.12 |
| `DOT-FILES §3.1.1` — the blocks of `<configDir>/.gitignore`; the lines in other plugins' `.gitignore` files | §2.5, §2.6 |
| `DOT-FILES §3.1.1` "kill-switch syncConfigDir=false" — *Sync configs* off, written as text | §2.6 |
| `DOT-FILES §3.1.2` — the restore pass: what it restores, and when | §2.5 |
| `DOT-FILES §3.1.2` "two separate stores" — the seeds | §2.5 |
| `DOT-FILES §3.1.2` "freshness-mark store" | not carried |
| `DOT-FILES §3.1.3` — finding a block by its markers; markers that never change | §2.5 |
| `DOT-FILES §3.1.3` "spliceSection" — a block is taken out wherever it is and put in its place | §2.5 |
| `DOT-FILES §3.1.3` "if END is not found" — a marker without its partner never removes more than its own line | §2.5 |
| `DOT-FILES §3.1.3` "why {mtime, size} is not enough" | not carried |
| `DOT-FILES §3.1.3` "kill-switch — no separate mechanism" — the switch's lines come and go with the blocks | §2.6 |
| `DOT-FILES §3.1.4` — *Sync plugins data.json*: per device, written as `<configDir>/plugins/.gitignore` | §2.6, §2.5 |
| `DOT-FILES §3.1.4` "writing a `.gitignore` must be crash-safe" | §2.5, §6.3 |
| `DOT-FILES §3.1.4` "two entry points — commit and drain" — the restore pass before every Commit and drain | §2.5 |
| `DOT-FILES §3.1.5` — the blocks are found and put back line by line | §2.5 |
| `DOT-FILES §3.1.5` "why the block model was weak" | not carried |
| `DOT-FILES §3.1.5` "two presuppositions" — a second copy of a plugin line is removed and logged | §2.5 |
| `DOT-FILES §3.1.5` "algorithm" | §2.5 |
| `DOT-FILES §3.1.5` "blank lines" — one blank line beside a block, one line break at the end | §2.5 |
| `DOT-FILES §3.1.5` "cleaning up after a removal" | §2.5 |
| `DOT-FILES §3.1.5` "dependency on order" | §2.5 |
| `DOT-FILES §3.1.5` "transition between versions" — a found block's lines are replaced; a changed marker stays as the person's text | §2.5 |
| `DOT-FILES §3.1.5` "another plugin's `.gitignore`" — two lines, recognised strictly | §2.6, §2.5 |
| `DOT-FILES §3.1.5` "what disappears" | not carried |
| `DOT-FILES §3.1.5` "requirement for the seed reference" — a seed is exactly what this build writes for a missing file | §2.5 |
| `DOT-FILES §3.2` — `isSyncable`, the one question, and the order of its rules | §2.2 |
| `DOT-FILES §3.3` — both directions ask one question; the local file decides; queued batches are not narrowed | §2.2, §2.4, §2.9, §2.12 |
| `DOT-FILES §3.4` — where the plugin deliberately differs from git | §2.12 |
| `DOT-FILES §3.4.1` — secrets: rules that hold without any `.gitignore`; Settings shows the switch as it is set | §2.7, §2.6 |
| `DOT-FILES §3.4.1` | not carried |
| `DOT-FILES §3.4.2` — the unconditional rules in the engine | §2.2, §2.7 |
| `DOT-FILES §3.4.3` — deletions from GitHub that are not applied | §2.8 |
| `DOT-FILES §3.4.3` | not carried |
| `DOT-FILES §3.5` — a file that leaves the synchronized set and comes back | §2.9, §2.13 |
| `DOT-FILES §3.5` "what happens today" — the baseline is dropped; a file that comes back is recorded as new | §2.9 |
| `DOT-FILES §3.5` "how git does it" | not carried |
| `DOT-FILES §3.5` "decision" — what a file that comes back meets: sent, nothing to do, a conflict, or the plugin's version | §2.9 |
| `DOT-FILES §3.5` "decision": reconciling at the moment of widening | not carried |
| `DOT-FILES §4` — how the Commit finds dot-paths | §2.3, §3.4 |
| `DOT-FILES §4.1` — listing an opted-in folder: folders seen, an unfinished listing | §2.3 |
| `DOT-FILES §4.1` — the depth limit | not carried |
| `DOT-FILES §4.2` — the opt-in set from the root file's `!` rules; which forms grant something | §2.3 |
| `DOT-FILES §4.3` — conflict copies under opted-in dot-folders; the conflict counter | §5.7; chapter 9 (not written) |
| `DOT-FILES §4.3.1` — the conflict panel's two searches | §5.7; chapter 9 (not written) |
| `DOT-FILES §5` — the four places; each file's rules relative to its folder; when the opt-in set and the rules are read | §2.4, §2.2 |
| `DOT-FILES §6` — Obsidian's settings folder | §2.6 |
| `DOT-FILES §7` — rules that surprise people in git and here alike | §2.12, §2.4 |
| `DOT-FILES §8` — what changes for an existing vault: older `.gitignore` files, hidden dot-paths, dropped baselines | §2.10, §2.3, §2.9 |
| `DOT-FILES §8` | not carried |
| `DOT-FILES §8.0` — the first sync with an existing repository: seeds; the restore pass before every operation | §2.5 |
| `DOT-FILES §8.0` "diagnosis history" | not carried |
| `DOT-FILES §8.1` — the one-time collection of older `.gitignore` files | §2.10 |
| `DOT-FILES §8.1.1` — which `.gitignore` files are collected; rules kept from `<configDir>/plugins/.gitignore` | §2.10 |
| `DOT-FILES §8.1.1a` — the walk: every folder git would enter; a walk that cannot finish | §2.10 |
| `DOT-FILES §8.1.2` — how a rule is moved to the root file | §2.10 |
| `DOT-FILES §8.1.3` — the proposal and its name | §2.10 |
| `DOT-FILES §8.1.4` — the order of steps; a stop in the middle | §2.10, §6.4 |
| `DOT-FILES §8.1.5` — when it runs: once by itself, and on Check now | §2.10; chapter 9 (not written) |
| `DOT-FILES §8.1.5a` — no Commit or Sync while a `.gitignore` is in dispute; the reserved label | §2.10, §5.7 |
| `DOT-FILES §8.1.5b` — a Commit or Sync waits for the collection | §2.10 |
| `DOT-FILES §8.1.6` — removing the moved files from GitHub | §2.10 |
| `DOT-FILES §8.1.7` | not carried |
| `DOT-FILES §9` | not carried |
| `DOT-FILES §10` — probes of git's rules and of the plugin's matcher | §2.15.3, §2.4, §2.6 |
| `DOT-FILES §11` | not carried |
| `DOT-FILES §12` — decisions made in the implementation steps: one scope per operation, the listing, an unfinished listing, the panel's search | §2.2, §2.3, §5.7 |
| `DOT-FILES §12` | not carried |
| `DOT-FILES §13` (D1–D8, §3.1, §4/§5, §7) — the rule → test map | §2.15.3 |
| `DOT-FILES §14` — the cost of listing dot-folders on a computer and a phone | §2.3 |

### `docs/tasks/GITKEEP.md`

| Old section | New section |
|---|---|
| `GITKEEP §1` — why every ordinary folder has a `.gitkeep` | §2.11 |
| `GITKEEP §2` — ordinary folder, dot-folder, the list of folders to look at | §2.11, §2.3, §2.15.2 |
| `GITKEEP §3` — the rules I1–I38 | §2.11 |
| `GITKEEP §3.1` (I1–I3) — which folders get a `.gitkeep` | §2.11 |
| `GITKEEP §3.2` (I4–I7, I5a–I5c) — always empty; one from GitHub that is not; a deletion beats a change | §2.11, §4.3, §6.8 |
| `GITKEEP §3.3` (I8–I10) — the Commit owns an ordinary folder's `.gitkeep`; anywhere else it is an ordinary file | §2.11, §2.2 |
| `GITKEEP §3.4` (I11–I15) — the list of folders to look at | §2.11 |
| `GITKEEP §3.5` (I16–I19) — the scan after start | §2.11 |
| `GITKEEP §3.6` (I20–I26) — the full Commit writes them | §2.11, §3.2, §3.6, §3.9 |
| `GITKEEP §3.6.1` — what becomes of a listed folder's `.gitkeep`: sent, sent as deleted, dropped | §2.11 |
| `GITKEEP §3.7` (I27–I28) — receiving a `.gitkeep` | §2.11 |
| `GITKEEP §3.8` (I29–I33) — removing folders the drain emptied | §2.11 |
| `GITKEEP §3.9` (I34–I35) — `!.gitkeep`; hiding a folder's name | §2.11, §2.5 |
| `GITKEEP §3.10` (I36–I38) — log lines, counts, the Deleted bin | §2.11, §3.8; chapter 9 (not written) |
| `GITKEEP §4` — how the rules work together; a folder that comes back | §2.11 |
| `GITKEEP §5` — facts about Obsidian the design relies on, checked on a computer and a phone | §2.11; chapter 8 (not written) |
| `GITKEEP §5` | not carried |
| `GITKEEP §6` | not carried |
| `GITKEEP §7` | not carried |
| `GITKEEP §8` — an ordinary folder's `.gitkeep` is permitted by its path; `!.gitkeep` in the bottom block | §2.2, §2.11, §2.5 |
| `GITKEEP §8` | not carried |
| `GITKEEP §9` | not carried |

### `docs/tasks/GITIGNORE-EDITOR.md`

| Old section | New section |
|---|---|
| `GITIGNORE-EDITOR §1` — why the root `.gitignore` has its own editor | chapter 9 (not written) |
| `GITIGNORE-EDITOR §2` — the editor: decisions 2.1–2.10 | chapter 9 (not written); partly §2.5 |
| `GITIGNORE-EDITOR §2.1` — where it opens | chapter 9 (not written) |
| `GITIGNORE-EDITOR §2.2` — the warning before every opening | chapter 9 (not written); partly §2.5 |
| `GITIGNORE-EDITOR §2.3` — an editor already open is brought to the front | chapter 9 (not written) |
| `GITIGNORE-EDITOR §2.4` — a plain text field | chapter 9 (not written) |
| `GITIGNORE-EDITOR §2.5` — Cancel discards the changes | chapter 9 (not written) |
| `GITIGNORE-EDITOR §2.6` — Save: nothing written when unchanged, refused when the file changed on disk; a crash-safe write, then the restore pass | chapter 9 (not written); partly §2.5 |
| `GITIGNORE-EDITOR §2.7` — the History button | chapter 9 (not written) |
| `GITIGNORE-EDITOR §2.8` — no History for other dot-files | chapter 9 (not written) |
| `GITIGNORE-EDITOR §2.9` | not carried |
| `GITIGNORE-EDITOR §2.10` — Esc and focus | chapter 9 (not written) |
| `GITIGNORE-EDITOR §3` — a save from History: no warning; the restore pass right after it | §2.5; chapter 9 (not written) |
