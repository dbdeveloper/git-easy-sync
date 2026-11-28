// Typed error classes — SYNC2 §5.
//
// Catch sites in the sync engine previously duck-typed on
// `(err as { status?: number }).status` and ad-hoc message-string
// matching. The same status code carried different meanings in
// different contexts (404 = "not found" or "bare repo"; 422 =
// "malformed request" or "remote state drifted under us"). This
// module replaces those tagless tuples with a class hierarchy:
// catch sites dispatch on `instanceof X` (the client's retries too:
// utils.ts isRetriableError / retryUntil), and the logger records the
// class name automatically through `describeError`'s `ctor` field.
//
//   SyncError                  (base — never thrown directly)
//   ├── NetworkError           (transient — retry)
//   ├── GithubAPIError         (typed HTTP response from GitHub)
//   │   ├── NotFoundError      (404)
//   │   ├── ConflictError      (409 — bare repo, ref mismatch)
//   │   ├── ValidationError    (422 — malformed request OR stale
//   │   │                        state per body.message; see
//   │   │                        SYNC2 §5 — both go here)
//   │   ├── AuthError          (401, 403)
//   │   └── RateLimitError     (GitHub's request limit: a 429, or a
//   │                            403 whose headers say it is spent)
//   ├── PlatformError          (Capacitor / WebView; user-visible,
//   │                            non-retriable — e.g. Android's
//   │                            FILE_NOTCREATED from the
//   │                            2026-05-25 field bug)
//   └── StaleStateError        (compare diff says path exists at
//                                currentHead but a follow-up fetch
//                                returns null; covers 1.4 + the
//                                422 BadObjectState sub-case from
//                                1.5 when the catch site wants to
//                                distinguish — see SYNC2 §5)
//
// Migration policy (SYNC2 §3): zero-cycle. New code throws
// typed errors immediately; old code paths migrate as bugs touch
// them. The hierarchy can absorb new subclasses without breaking
// existing `instanceof` checks at parent classes.

// ── base ──────────────────────────────────────────────────────────

export abstract class SyncError extends Error {
  // The underlying error, if any. Carried for diagnostic transparency
  // — useful when the typed error was raised from a more primitive
  // failure (network exception, JSON-parse error inside a 4xx body,
  // etc.). describeError() walks this chain so the log gets the
  // ground-truth shape.
  readonly cause: unknown;

  constructor(message: string, opts?: { cause?: unknown }) {
    super(message);
    // Preserves the class name in the .name field so
    // `error.toString()` and serialised forms read intuitively
    // ("StaleStateError: ..." rather than "Error: ...").
    this.name = new.target.name;
    this.cause = opts?.cause;
  }
}

// ── transport ─────────────────────────────────────────────────────

// Network-level failure (timeout, connection drop, DNS) — the
// request never produced an HTTP response. The GitHub client turns
// every such failure into one (client.ts asTransportError), and its
// retryUntil retries it by type (utils.ts isRetriableError).
export class NetworkError extends SyncError {}

// The user pressed "Cancel sync" (CancelSignal). Never retried; the drain
// maps it to its ordinary "cancelled" status (owner, 2026-10-11: cancel
// must leave EVERY loop of sync/drain, retries and requests in flight
// included).
export class CancelledError extends SyncError {
  constructor(message = "Sync cancelled") {
    super(message);
  }
}

// This plugin copy was replaced or switched off (chapter 6, two plugin
// copies; owner, 2026-11-27). Obsidian does not wait for onunload, so an old
// copy's code can run on after a disable + enable or a reload; every write it
// still tries is refused with this. A CancelledError on purpose: every loop
// that already leaves on "Cancel sync" leaves on this too, silently.
export class RetiredCopyError extends CancelledError {
  constructor() {
    super("Stopped: the plugin was reloaded or switched off");
  }
}

// A three-way merge ran past its time limit (docs/tasks/DIFF3-MYERS.md
// step C, owner 2026-10-30: one minute). Its worker was stopped; the
// engine treats the file as a manual conflict. NOT a CancelledError: the
// user did not leave, the merge was just too big.
export class MergeTimeoutError extends SyncError {
  constructor(message = "Merge took too long") {
    super(message);
  }
}

// ── GitHub HTTP responses ─────────────────────────────────────────

// Generic HTTP-error envelope from GitHub. Carries `status` and the
// parsed body when available. Most direct catch sites should prefer
// the specific subclass (NotFoundError, ValidationError, etc.);
// this class is used as the throw type when no subclass matches
// (e.g. unexpected 500-class status).
export class GithubAPIError extends SyncError {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
    opts?: { cause?: unknown },
  ) {
    super(message, opts);
  }
}

// 404 — resource not found. Catch sites: bare-repo detection on
// branch-head reads, pull-side legitimate-deletion-skip in
// safeFetchContents, and the orphan-prevention path in
// applyRemoteAddOrModify (which converts a null to a more specific
// StaleStateError when the compare diff disagrees with the fetch).
export class NotFoundError extends GithubAPIError {
  constructor(message: string, body?: unknown, opts?: { cause?: unknown }) {
    super(message, 404, body, opts);
  }
}

// 409 — conflict. GitHub returns this on bare-repo HEAD reads and
// on ref-mismatch updates. Catch sites typically pair the handling
// with NotFoundError ("404 or 409 → bare repo").
export class ConflictError extends GithubAPIError {
  constructor(message: string, body?: unknown, opts?: { cause?: unknown }) {
    super(message, 409, body, opts);
  }
}

// 422 — semantic validation failure. Two sub-causes in practice:
// (a) client sent malformed payload; (b) request was well-formed but
// remote state drifted (`GitRPC::BadObjectState`, the 1.5 sub-case).
// SYNC2 §5 decided to model both as one class; catch sites
// that need the distinction inspect `body.message` directly.
//
// Retriable=false at this level — Phase 1's pre-flight validation
// already drops the stale-deletion 422 sub-case at push time, so a
// 422 that escapes the validator is most likely a genuine malformed
// request that retry can't fix.
// GitHub's 422 "Sorry, your input was too large to process" on a blob —
// final, never retried (a 95 MiB upload was retried six times, ~47 s each,
// field 2026-10-11). Deliberately NOT a ValidationError: the drain reads that
// as "head moved" and restarts the batch, which re-uploaded the same blob in
// a loop. Measured ceiling: 40 MiB (change-detector MAX_SYNC_FILE_BYTES).
export class BlobTooLargeError extends GithubAPIError {
  constructor(message: string, body?: unknown) {
    super(message, 422, body);
  }
}

export class ValidationError extends GithubAPIError {
  constructor(message: string, body?: unknown, opts?: { cause?: unknown }) {
    super(message, 422, body, opts);
  }
}

// 401 / 403 — auth (missing token, bad token, scope refusal, repo
// permission). Non-retriable from the client's POV — the operator
// must update the token or repo settings.
export class AuthError extends GithubAPIError {
  constructor(
    message: string,
    status: 401 | 403,
    body?: unknown,
    opts?: { cause?: unknown },
  ) {
    super(message, status, body, opts);
  }
}

// GitHub's limit is used up (owner, 2026-11-15): a 429, or a 403 whose
// headers say the limit is spent — NOT a token problem. `retryAt` is when
// GitHub says to try again (epoch ms), null when it did not say.
export class RateLimitError extends GithubAPIError {
  readonly retryAt: number | null;
  constructor(
    message: string,
    body?: unknown,
    opts?: { cause?: unknown; status?: 403 | 429; retryAt?: number | null },
  ) {
    super(message, opts?.status ?? 429, body, opts);
    this.retryAt = opts?.retryAt ?? null;
  }
}

// Other devices kept moving main while this one tried to push: the
// drain gave up after five refusals in a row (owner, 2026-11-15). Not a
// network failure and not a fault — "try again in a minute".
export class PushesRacingError extends SyncError {}

// The repository in Settings has not been confirmed by GitHub yet — the
// first sync of a device, or the first after a Reset — and GitHub could
// not be asked (no network). Nothing was recorded (owner, 2026-11-17,
// variant "в"). A CHANGED repository is never confirmed here: it is the
// "Repository settings changed" window's question (owner, 2026-11-21).
export class IdentityUnverifiedError extends SyncError {
  constructor(readonly what: "initial commit", opts?: { cause?: unknown }) {
    super(`waiting for GitHub: ${what}`, opts);
  }
}

// Sync state on disk (baselines, a drain journal, a queued batch, the
// progress log) but no
// repository recorded: both hot metadata slots were lost (owner, 2026-11-23).
// In normal operation and after a kill the plugin does not get there by
// itself; a power loss can (a Reset cut off, or the first sync's record of
// the repository lost while later state survives — chapter 1, §1.5.1; chapter
// 6, §6.8), and so can something outside it (a hand deletion, a partial
// backup restore, another sync tool). Nothing in
// .runtime/ can be trusted then, the settings neither: refused, nothing
// changed; the way out is a Reset in Settings. The message is the owner's
// and is what the person reads.
export const PLUGIN_DATA_DAMAGED_TITLE = "Plugin data damaged";
export const PLUGIN_DATA_DAMAGED_ADVICE = "Please open Settings and press [Reset] to recreate all needed data.";
export const PLUGIN_DATA_DAMAGED_TEXT = `${PLUGIN_DATA_DAMAGED_TITLE}. ${PLUGIN_DATA_DAMAGED_ADVICE}`;

export class PluginDataDamagedError extends SyncError {
  constructor() {
    super(PLUGIN_DATA_DAMAGED_TEXT);
  }
}

// The engine was handed a repository other than the one this vault syncs
// with. It never switches (owner, 2026-11-21: no change on the fly): the
// plugin hands it the RECORD (engine-connection.ts), and a person's change
// is decided in the window. Reaching this means a composition handed it the
// Settings fields — refused, nothing changed, because switching here is the
// foreign-baselines class (repo-substitution-data-loss.test.ts).
export class RepositoryMismatchError extends SyncError {
  constructor(
    readonly recorded: string,
    readonly given: string,
  ) {
    super(`this vault syncs with ${recorded}, not ${given}`);
  }
}

// GitHub answered 404 for the repository in Settings: it does not exist,
// or the token cannot see it (GitHub does not tell the two apart). `repo`
// is "owner/repo".
export class UnknownRepoError extends SyncError {
  constructor(readonly repo: string) {
    super(`unknown repository ${repo}`);
  }
}

// The branch in Settings does not exist in the repository (which has
// other branches), this device never synced it, and creating it was not
// confirmed (owner, 2026-11-17). A click asks the person once; automatic
// runs only log it.
export class BranchMissingError extends SyncError {
  constructor(readonly branch: string) {
    super(`branch ${branch} does not exist on GitHub`);
  }
}

// ── platform-level ────────────────────────────────────────────────

// Failure from the host platform's filesystem / WebView, not from
// GitHub. The 2026-05-25 field bug FILE_NOTCREATED from Android's
// `win.androidBridge.onmessage` is the canonical example: Obsidian
// Mobile refuses to materialise a file with Windows-forbidden chars
// in the name regardless of the underlying filesystem. Non-
// retriable (the rejection is deterministic until the input
// changes); should surface as a user-visible message describing
// what the user can do about it (rename the file, etc.).
export class PlatformError extends SyncError {}

// ── derived from observed inconsistency ──────────────────────────

// Two pieces of remote state observed within one sync click no
// longer agree with each other. The classic instance is the 1.4
// bug: compare diff lists a path as added/modified at currentHead,
// the subsequent getContentsAtRef returns null. Other plausible
// causes (in decreasing frequency): client URL-encoding bug, token
// permission drift between calls, GitHub replica eventual
// consistency, concurrent force-push that rewrote currentHead.
//
// Catch policy: log at error level with the conflicting facts
// (paths, request-ids, observed states); retry one drain. If the
// shape repeats, the underlying cause needs operator attention —
// the log entries with class=StaleStateError are the signal.
export class StaleStateError extends SyncError {}

// NEW-DRAIN §II.12 / SPIKE-TREES-LIMIT §4.2: the recursive tree GET
// came back with `truncated: true` — discovery past this point is
// structurally impossible with this mechanism (the response is capped
// at a documented 100k entries OR 7 MB, and 20k entries already
// measure ~5.6 MB). A HARD error, never a silent partial return:
// continuing with a cut list would be defect-A-class silent loss for
// every path past the cut. The named (unbuilt) fallback is a
// non-recursive per-directory walk — an owner decision when a real
// vault ever hits this.
export class TreeTruncatedError extends SyncError {}

// ── _diff3 domain errors (NEW-DRAIN §III, Phase 4) ────────────────
// Per-path skip-class errors: the drain loop catches them for ONE
// path and continues the batch; they never abort the whole drain the
// way NetworkError/AuthError do. Names mirror the spec's error codes.

// The three sides handed to _diff3 carry different paths — a caller
// bug, not a data condition (spec: COMPARE_WRONG_FILES).
export class CompareWrongFilesError extends SyncError {}

// local.blob absent AND not recoverable from sync_store — the batch
// references content that no longer exists anywhere locally
// (spec: LOCAL_FILE_IS_NOT_FOUND_ERROR).
export class LocalFileNotFoundError extends SyncError {}

// remote blob absent from sync_store AND from GitHub (spec:
// REMOTE_FILE_IS_NOT_EXIST_IN_REPO_ERROR). Also raised when the path
// vanished from remote between discovery and the rule-7 size fetch.
export class RemoteFileNotInRepoError extends SyncError {}

// base blob absent from sync_store AND from GitHub (spec:
// BASE_FILE_IS_NOT_EXIST_IN_REPO_ERROR).
export class BaseFileNotInRepoError extends SyncError {}

// ── client construction helper ────────────────────────────────────

// Translates a GitHub HTTP response into the correct typed error.
// Used at the single point in src/github/client.ts where 4xx/5xx
// responses convert into thrown exceptions. Keeps the mapping
// table in one place rather than scattering `new XError` calls
// across every endpoint method.
export function makeGithubAPIError(
  status: number,
  message: string,
  body?: unknown,
): GithubAPIError {
  if (status === 404) return new NotFoundError(message, body);
  if (status === 409) return new ConflictError(message, body);
  if (status === 422) return new ValidationError(message, body);
  if (status === 401 || status === 403) {
    return new AuthError(message, status as 401 | 403, body);
  }
  return new GithubAPIError(message, status, body);
}
