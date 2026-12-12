---
paths:
  - "tests/**"
---

# Testing reference

Loaded automatically when you work under `tests/`. The high-level command list
(`pnpm test`, `test:integration`, etc.) lives in the root `CLAUDE.md`; the deep detail
lives here so it only costs context when you're actually writing tests.

The three suites: **Unit** (pure helpers, store/queue/classifier invariants,
orchestrator under a fake client — no network, ~5 s), **Integration** (`Sync2Manager`
end-to-end against real GitHub, ~20 min), **Perf baselines** (wall-clock signal on real
GitHub upload paths, ~1 min). `pnpm build` runs `tsc -noEmit` before bundling — keep it
green.

---

Three independent suites — each in its own directory, own vitest config, own `pnpm` script. All run against the same `mock-obsidian.ts` alias (fs-backed vault stand-in); integration + perf hit the real GitHub API on top of that.

| Suite | Scope | Network | Command | Wall-clock |
|---|---|---|---|---|
| Unit | Pure helpers, store/queue/classifier invariants, orchestrator under a fake client | No | `pnpm test` | ~5 s |
| Integration | `Sync2Manager` end-to-end against real GitHub | Yes | `pnpm test:integration` | ~20 min full |
| Perf baselines | Wall-clock signal on real GitHub upload paths | Yes | `pnpm test:perf` | ~1 min |

`pnpm build` runs `tsc -noEmit` before bundling — keep it green.

### Integration env (`.env.test` at repo root)

- `GITHUB_TOKEN` — fine-grained PAT on the persistent int-test repo. Permissions: Contents R/W, Metadata R. Cannot create or delete repos — leak blast radius is one repo's contents.
- `INT_TEST_OWNER` / `INT_TEST_REPO` — that private int-test repo. Tests use branch-per-test (`int-test-<scenario>-<timestamp>-<n>`), deleted in `afterEach`. Default branch is bootstrapped lazily on first run via `ensureRepoNotBare`.
- `GITHUB_BOOTSTRAP_TOKEN` — classic PAT with `public_repo` + `delete_repo`. Only for the bootstrap suite, which must delete+recreate to regain bare state. The two-token split exists because fine-grained PATs can't create repos.
- `INT_BOOTSTRAP_TEST_REPO` — public ephemeral repo the bootstrap suite recreates. Dropped at end of run via `tests/integration/teardown.ts`.
- `INT_TEST_BRANCH_PREFIX` — defaults to `int-test`; override if multiple users share the same int-test repo.

### Test layout (`tests/integration/scenarios/sync2/`)

```
sync2/
├── bootstrap/             # A-series: bare-repo bootstrap (uses BOOTSTRAP_TOKEN)
├── adoption/              # B-series: first sync against non-bare remote
├── normalization/         # C-series: CRLF/BOM round-trips, resume strategies
├── incremental/           # D-series: post-adoption incremental flows
├── conflicts-misc/        # E-series: reconcile-onload, binary, plugin-js semver/mtime
├── edges/                 # F: special chars in paths + content edge cases; big-files (40 MiB limit,
│                          #    Cancel in flight, the real 422 — ~40-60 MB uploaded per test)
├── multi-device/          # G-series: rotation, multi-device conflicts
├── drift/                 # H-series: out-of-band drift, transient PATCH retry
├── settings-lifecycle/    # I-series: reset, syncConfigDir toggle, deviceLabel change, repo switch
├── api-failures/          # J-series: 401/429/404/network drop
├── manifest-corruption/   # K-series: corrupted snapshot manifest scenarios
├── accumulate/            # L-series: accumulate semantics + .attempted marker
├── conflicts/             # Pseudo-merge end-to-end (branch lifecycle, edit-while-in-conflict, etc.)
├── rename/                # gitignore + rename interaction
└── empty-progression.test.ts
```

Tests use **branch-per-test** on the persistent private int-test repo. Bootstrap is the exception — it needs delete+recreate, so uses the public ephemeral repo. The suite's global teardown (`tests/integration/teardown.ts`) sweeps what tests leave behind on the int-test repo: `<INT_TEST_BRANCH_PREFIX>-*` branches a crashed test failed to delete, and the engine's **conflict branches** (`CONFLICT_BRANCH_PREFIX`), which no test deletes — 715 had piled up by 2026-10-10. ⚠️ So two suite runs must not overlap on one int-test repo: one's teardown would sweep the other's live branches.

On the `diff2` branch, additional buckets exist: `tests/diff2/` (unit + crash-resilience for the diff-editor and the Deleted bin) and `tests/integration/scenarios/diff2/` (end-to-end against real GitHub). They run automatically under `pnpm test` / `pnpm test:integration`. ⚠️ The bin's storage was re-platformed 2026-09-21 — `deleted-store.test.ts` is its suite; the old `trash-store*` / `trash-recovery` suites and the n01-n03 layer tests were deleted with the mechanism they pinned (n04/n04b survive, retargeted).

### Single-spec runs

```
pnpm vitest run tests/sync2/conflict-store.test.ts
pnpm vitest run --config vitest.integration.config.ts tests/integration/scenarios/sync2/conflicts
```

The bucket form takes a glob — `tests/integration/scenarios/sync2/conflicts*` matches both `conflicts/` and `conflicts-misc/`.

### Sync2-specific test helpers

`tests/integration/scenarios/sync2/helpers.ts`: `createSync2Client`, `Sync2TestClient`, `sync2AllAndAssertNoErrors`.

⚠️ **Two sync shapes, not one** (owner, 2026-10-12). `sync2AllAndAssertNoErrors` drives ONE user sync as `syncAll` by default, or — with `INT_SYNC_MODE=split` (`pnpm test:integration:split`) — as `commitOnly()` then `resumeQueue()`, the [Commit]-then-[Sync] shape with "Sync starts with commit" off. Most suites assumed the first shape only, and defects that live between the commit and the drain hid there. A test that needs a specific shape calls the manager directly. **Never do work for the plugin before a sync**: `reconcileConflictsForTest` (which ran the drain's reconcile and saved `conflicts.json`) is deleted — production has no such step outside the drain, and calling it hid the double-sync defect. `conflicts.json` is the drain's ledger: before a sync, assert it UNCHANGED; assert the resolution after the sync. The client owns its vault temp dir by default; pass `ownsVaultPath: false` (first instance) + `ownsVaultPath: true` (second) to share a vault across two test "sessions". Pass `autoCanonicalize: true` to opt into canonicalize for tests that exercise that codepath (helper default is `true` for back-compat with the C-series; production default is `false`).

Pass `cancelSignal: new CancelSignal()` to put the client on the **production HTTP path**: it wires a real `WorkerClient` carrying that signal (under Node it runs its main-thread fallback: `fetch` + an `AbortController` per request), and hands the same signal to the manager, so `manager.cancelDrain()` aborts a request in flight exactly as in Obsidian. Without it the client talks through mock-obsidian's `requestUrl`, which the fault injector sees — and `fetch` on the production path is NOT seen by `installRequestFaultInjector`; wrap `globalThis.fetch` instead (see `edges/big-files.test.ts`).

### The fixture is Obsidian-shaped (owner, 2026-11-25, chapter 6)

- **In-place writes.** The fixture's vault answers `getAbstractFileByPath` with a `TFile` for an existing file
  Obsidian would index (no path segment starting with `.`) and has `modifyBinary`, so `atomicWriteFile` takes its
  in-place path for small notes, as on a device; dot-paths stay on the rename strategy, as Obsidian 1.14.5 does.
- **A client over an existing vault is the plugin's next start.** `createSync2Client` runs the start-up recovery
  in `main.ts initSync2`'s order (pinned by `tests/integration-fixture-order.test.ts`): `restoreMissingFromBackup`
  → stores → `recoverStaleCommitClaims` → ledger → `AtomicWriteRecovery.sweep` → copy-replacement recovery.
- **A "kill"** is a write that never returns: abandon that client, call `forgetLiveDrainsAsAKillWould()`, and start a
  new one over the same vault (`ownsVaultPath: true`). See `crash-safety/crash-safety.test.ts`.
- `sync2AllAndAssertNoErrors` fails when a sync leaves a NEW `*.ges-tmp*` / `*.ges-bak*` / in-place marker.

### Fault injection

`tests/integration/helpers.ts` exports the test-side wrappers; `mock-obsidian.ts` carries the `RequestFaultInjector` itself:

- `failOnNthMatch(matcher, n, message)` — throws on the Nth matching request.
- `respondForFirstN(matcher, n, fakeResponse)` — short-circuits the first N matching requests with a synthesized HTTP response (exercises retry logic without rate-limiting the live PAT).

**Always reset in `afterEach`** via `installRequestFaultInjector(null)` — the injector is global to the vitest worker and would leak between tests otherwise.

### MOCK_PLATFORM-paired tests

`tests/mock-obsidian-platform.test.ts` parametrises a `describe.each([{platform: "desktop"}, {platform: "mobile"}])` so the same body runs under both platforms. ⚠️ Since 2026-11-30 the mock's adapter is Obsidian-shaped on BOTH (read from Obsidian 1.14.5's code): rename refuses an existing destination on the computer too, a write makes no missing folder, and `remove` / `rmdir` / `list` of what is missing throw — so a test puts its folders in place first (`adapter.mkdir`, or `fs.mkdirSync`), and never relies on the mock to make one. What still differs per platform: the phone's `rmdir` is always recursive; the computer's refuses a non-recursive removal of a folder; the computer's `list` stats each entry, so it goes through a link (a linked folder is listed as a folder) and a link whose target is gone fails the whole listing. That is why the plugin's own walks do NOT use it on the computer: they list a folder with Node's readdir from the adapter's `basePath` (`src/sync2/link-check.ts`, `listFolder`), and the mock carries `basePath` as Obsidian's adapters do. So a test that needs a folder that cannot be listed makes that readdir fail (`failListingAt` in `tests/helpers/listing-faults.ts`, restored by `vi.restoreAllMocks()`); a stub of `adapter.list` is never reached on "desktop", and a test watching which folders a walk lists watches `fs.promises.readdir`. The test vault's INDEX (`getFiles`, `getAllFolders`) follows a link as Obsidian's does (read from its 1.14.5 code, `reconcileSymbolicLinkCreation`; pinned in `mock-obsidian-platform.test.ts`): on "desktop" a link to a file or folder outside the vault is indexed under the link's name, a dead link and a link into the vault (or into a folder link already followed) are not; on "mobile" no link is. So a test of a note behind a link builds a real link and lets the index list it — no `getFiles` stub. `tests/helpers/strict-adapter.ts` (`strictVault`) gives the same rules over any mock vault for a red test. Use the paired pattern for any new test touching `adapter.rename`.
