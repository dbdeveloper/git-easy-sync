// Hot sync metadata — 2-slot ping-pong pair (METAFILE-REFACTOR §2.1).
//
// The handful of tiny, critical global sync parameters (§1.A):
// lastSyncCommitSha / remoteIdentity / conflictBranch / heldPluginUpdates / recheckLinks. Losing them means the plugin "forgets where it is"
// relative to GitHub, so they get the most conservative storage in the
// project: two slots `.runtime/metadata-a.json` / `metadata-b.json`, each
// carrying a monotonic `seq` — the same protocol already battle-tested by
// the diff-editor's cursor persistence (src/diff2/cursor-store.ts).
//
// ⚠ CRASH-SAFETY INVARIANT (§2.1): every write targets the slot that holds
// the SMALLER seq at the moment the target is chosen — the max-seq slot is
// NEVER written. That slot is the recovery fallback; a plain (non-atomic)
// adapter.write is only safe because the fallback stays intact while the
// stale slot is being replaced. A torn write costs one update, never the
// last good state. Do not "optimize" the slot selection or cache it in
// memory — hot-metadata.test.ts asserts the invariant.
//
// Target slot and next seq are derived from DISK on every write, never
// from memory (§2.1): the disk is the only source of truth about which
// slot is currently the fallback — it can change in ways RAM cannot see
// (torn slot after a crash, `.runtime/` wiped by reset, a restored
// backup, a plugin restart between writes).
//
// One blob per write, not per field (§2.1.2): callers that mutate
// several fields for one logical event (the drain's epilogue writes the
// anchor commit and the conflict-branch name together) MUST pass them in
// a single update() call, so a crash never leaves half of the event.
//
// The seq discriminator is a counter, deliberately NOT a clock, and the
// payload carries NO timestamp field (§2.1.1) — the slot file's own mtime
// answers "when was this written" per slot, and an absent field cannot be
// mistaken for a discriminator.

import { normalizePath, type Vault } from "obsidian";
import type { HeldPluginUpdate, HeldPluginUpdates } from "./held-plugins";
import { refuseIfRetired } from "./live-drains";

// (owner, repo, branch) the metadata was built against. The manager
// compares this to current settings at the start of every syncAll; a
// mismatch means the user pointed the plugin at a different remote and
// the local baseline is no longer authoritative.
export interface RemoteIdentity {
  owner: string;
  repo: string;
  branch: string;
}

// Per-device conflict branch state (pseudo-merge mode). `name` is the
// bare branch name (no `refs/heads/` prefix). Its head is NOT stored:
// the drain always reads it live (§II.7). `null` = no active conflict
// branch on this device.
export interface ConflictBranchState {
  name: string;
}

export interface HotFields {
  lastSyncCommitSha: string | null;
  remoteIdentity: RemoteIdentity | null;
  conflictBranch: ConflictBranchState | null;
  // PLUGIN-UPDATE-COMPAT §5.5 — plugin updates held back because this
  // Obsidian cannot load them yet. Keyed by plugin id; `{}` means
  // nothing is held, which is the normal state.
  //
  // ⚠️ It lives HERE, beside the sync pointers, rather than in a file of
  // its own — and that is the reason, not the convenience: the record
  // and the per-file baselines it rescues have to change TOGETHER
  // (erase a baseline only when the copy is safe; drop the record only
  // once the baseline is back). Two files would leave a window where a
  // crash lands between those halves.
  heldPluginUpdates: HeldPluginUpdates;
  // The re-ask (docs/tasks/LINKS.md, section 7, step 1): the links under
  // which a drain skipped a change from GitHub, one name per link. `[]` is
  // the normal state. Beside the pointer for the same reason as the holds:
  // the drain drops a name only in the write that moves the pointer past
  // the change it stood for, so no crash can lose one without the other.
  recheckLinks: string[];
}

const DEFAULTS: HotFields = {
  lastSyncCommitSha: null,
  remoteIdentity: null,
  conflictBranch: null,
  heldPluginUpdates: {},
  recheckLinks: [],
};

type Slot = "a" | "b";

// Lenient per-field reads: a malformed field degrades to its default
// instead of poisoning the whole slot (carries snapshot-store's
// "tolerates missing/malformed values in raw JSON" contract). Only a
// missing/invalid `seq` or unparseable JSON disqualifies the slot.
function fieldsFromRaw(raw: Record<string, unknown>): HotFields {
  const out: HotFields = { ...DEFAULTS };
  if (typeof raw.lastSyncCommitSha === "string") {
    out.lastSyncCommitSha = raw.lastSyncCommitSha;
  }
  const ri = raw.remoteIdentity as Partial<RemoteIdentity> | undefined;
  if (
    ri &&
    typeof ri === "object" &&
    typeof ri.owner === "string" &&
    typeof ri.repo === "string" &&
    typeof ri.branch === "string"
  ) {
    out.remoteIdentity = { owner: ri.owner, repo: ri.repo, branch: ri.branch };
  }
  const cb = raw.conflictBranch as Partial<ConflictBranchState> | undefined;
  // A slot from an older build also carries `head` (always "") — ignored.
  if (cb && typeof cb === "object" && typeof cb.name === "string") {
    out.conflictBranch = { name: cb.name };
  }
  out.heldPluginUpdates = heldFromRaw(raw.heldPluginUpdates);
  // Only the names that are text: a malformed entry is dropped, not read
  // as a path.
  if (Array.isArray(raw.recheckLinks)) {
    out.recheckLinks = raw.recheckLinks.filter(
      (n): n is string => typeof n === "string" && n !== "",
    );
  }
  return out;
}

// Per-RECORD leniency, not per-field: a record missing `minAppVersion`
// has no condition to ever lift it, and one missing `baselines` cannot
// restore what freezing erased — so a half-record is dropped whole.
//
// Fail-safe direction (§5.4): forgetting a hold costs one re-decision,
// because the condition is recomputed from the incoming manifest anyway.
// ACTING on half a record would hold paths whose baselines we no longer
// have, and that is the downgrade this record exists to prevent.
function heldFromRaw(raw: unknown): HeldPluginUpdates {
  const out: HeldPluginUpdates = {};
  if (raw === null || typeof raw !== "object") return out;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== "object") continue;
    const v = value as Partial<HeldPluginUpdate>;
    if (typeof v.minAppVersion !== "string") continue;
    if (!Array.isArray(v.baselines)) continue;
    out[id] = {
      minAppVersion: v.minAppVersion,
      heldVersion: typeof v.heldVersion === "string" ? v.heldVersion : "",
      baselines: v.baselines.filter(
        (b): b is HeldPluginUpdate["baselines"][number] =>
          b !== null &&
          typeof b === "object" &&
          typeof (b as { path?: unknown }).path === "string" &&
          typeof (b as { baselineSha?: unknown }).baselineSha === "string",
      ),
    };
  }
  return out;
}

export default class HotMetadataStore {
  private readonly vault: Vault;
  private readonly selfPluginId: string;
  private state: HotFields = { ...DEFAULTS };

  constructor(deps: { vault: Vault; selfPluginId: string }) {
    this.vault = deps.vault;
    this.selfPluginId = deps.selfPluginId;
  }

  private runtimeDir(): string {
    return normalizePath(
      `${this.vault.configDir}/plugins/${this.selfPluginId}/.runtime`,
    );
  }

  private slotPath(slot: Slot): string {
    return normalizePath(`${this.runtimeDir()}/metadata-${slot}.json`);
  }

  // One slot → { seq, fields }, or null on missing / corrupt / wrong
  // shape. A torn ping-pong write lands here and reads as seq −1 at the
  // call sites — which makes the broken slot the next write target, so
  // it heals itself without a dedicated repair path (§2.1).
  private async readSlot(
    slot: Slot,
  ): Promise<{ seq: number; fields: HotFields } | null> {
    const p = this.slotPath(slot);
    if (!(await this.vault.adapter.exists(p))) return null;
    try {
      const raw = JSON.parse(await this.vault.adapter.read(p)) as Record<
        string,
        unknown
      >;
      if (typeof raw !== "object" || raw === null) return null;
      // `typeof === "number"` so a fresh slot's `seq: 0` is accepted
      // (a truthiness check would wrongly reject it).
      if (typeof raw.seq !== "number") return null;
      return { seq: raw.seq, fields: fieldsFromRaw(raw) };
    } catch {
      return null; // corrupt / torn → this slot loses
    }
  }

  // Recovery/startup read: the slot with the highest VALID seq wins.
  // One operation at a time (chapter 6, 2026-11-22): a Commit recording the
  // identity on a device's first sync and a drain recording its anchor could
  // overlap, and update() merged its partial into `this.state` before its
  // first await — the later write carried the earlier state and one field was
  // lost. Every load and update — the merge included — runs on this chain; an
  // error reaches its own caller only.
  private chain: Promise<unknown> = Promise.resolve();

  private queue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  load(): Promise<void> {
    return this.queue(() => this.loadNow());
  }

  private async loadNow(): Promise<void> {
    const a = await this.readSlot("a");
    const b = await this.readSlot("b");
    const best =
      a === null ? b : b === null ? a : a.seq >= b.seq ? a : b;
    this.state = best === null ? { ...DEFAULTS } : best.fields;
  }

  getLastSyncCommitSha(): string | null {
    return this.state.lastSyncCommitSha;
  }

  getRemoteIdentity(): RemoteIdentity | null {
    return this.state.remoteIdentity;
  }

  // `{}` when nothing is held. Returned by reference — callers READ it;
  // every mutation goes through `update()` so the pair's ping-pong
  // stays the only writer.
  getHeldPluginUpdates(): HeldPluginUpdates {
    return this.state.heldPluginUpdates;
  }

  getConflictBranch(): ConflictBranchState | null {
    return this.state.conflictBranch;
  }

  // `[]` when no link is waiting. Read only; written through `update()`.
  getRecheckLinks(): string[] {
    return this.state.recheckLinks;
  }

  // Merge `partial` into the current fields and persist the WHOLE blob
  // in one slot write. Memory is assigned only after the write succeeds:
  // on an exception there is nothing to roll back (§2.1 — the max-seq
  // slot is intact, recovery reads it, the caller sees the error), and
  // the next attempt re-reads the disk and picks the same target.
  update(partial: Partial<HotFields>): Promise<void> {
    return this.queue(() => this.updateNow(partial));
  }

  private async updateNow(partial: Partial<HotFields>): Promise<void> {
    refuseIfRetired();
    const merged: HotFields = { ...this.state, ...partial };

    // Target + next seq from DISK, never from memory (§2.1).
    const a = await this.readSlot("a");
    const b = await this.readSlot("b");
    const seqA = a === null ? -1 : a.seq;
    const seqB = b === null ? -1 : b.seq;
    const nextSeq = Math.max(seqA, seqB) + 1; // both invalid → 0
    // The smaller-seq slot is the stale one — the write target. A tie
    // (possible only when both slots carry identical bytes) goes to `a`
    // (§2.1 table).
    const target: Slot = seqA <= seqB ? "a" : "b";

    await this.ensureRuntimeDir();
    await this.vault.adapter.write(
      this.slotPath(target),
      JSON.stringify({ seq: nextSeq, ...merged }),
    );
    this.state = merged;
  }

  // The plugin folder always exists in production; the segment-by-segment
  // walk covers tests / a missing `.runtime` (adapter.mkdir is
  // non-recursive on some platforms). No try/catch: a failure MUST
  // propagate — see update() for why that is a handled case, not a
  // failure state.
  private async ensureRuntimeDir(): Promise<void> {
    const dir = this.runtimeDir();
    if (await this.vault.adapter.exists(dir)) return;
    let acc = "";
    for (const part of dir.split("/")) {
      acc = acc === "" ? part : `${acc}/${part}`;
      if (!(await this.vault.adapter.exists(acc))) {
        await this.vault.adapter.mkdir(acc);
      }
    }
  }
}
