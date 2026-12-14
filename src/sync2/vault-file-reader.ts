// Production VaultFileReader (Phase 5.5 step 2b) — the drain's live
// vault surface (drain.ts VaultFileReader contract). Four operations,
// each mapped onto the battle-tested primitives the old engine used
// for the same job:
//
//   stat   — adapter.stat, the Vault-step's read short-circuit (§5.4
//            precedent: unchanged {mtime,size} vs the stored baseline
//            proves baseline content, no read/hash needed).
//   read   — adapter.readBinary ALWAYS (mobile rule: the text path
//            silently corrupts binary content on iOS) + injected SHA
//            (worker-routed in production).
//   write  — ensureParentDir + atomicWriteFile (crash-safe, preserves
//            an open editor's cursor via the modify-in-place fast
//            path) + the PULL-SIDE CANONICALIZE (text-normalize.ts
//            names three sites that MUST agree — push enqueue, push
//            merge, and this one; a file normalized on one side and
//            passed raw on the other "would re-sync forever").
//            Restored at THE SWITCH gate: the new drain writes remote
//            bytes verbatim, so a CRLF/BOM file authored on the web
//            landed raw and never converged (integration
//            pull-of-{crlf,bom}-from-web). Convergence is the
//            documented one-round-trip shape: the vault holds the
//            canonical bytes while the baseline holds the remote sha
//            → the next findChanges emits the path → the next drain
//            pushes the clean version.
//   remove — best-effort trash capture (R3.4 pull-delete window),
//            then adapter.remove; already-gone = success.

import { normalizePath, type Vault } from "obsidian";
import { atomicWriteFile } from "./atomic-write";
import { canonicalizeForPath, GITKEEP_SHA, isGitkeep, shouldCanonicalize } from "./text-normalize";
import { isOrdinaryFolderGitkeep } from "./change-detector";
import type { TrashHooks } from "./trash-hooks";
import type { VaultFileReader } from "./drain";
import {
  markerNameFor,
  stagingNameFor,
} from "./plugin-update-bootloader";
import { refuseIfRetired } from "./live-drains";
import { removeIfPresent } from "./cross-platform";
import { isLinkOnDisk, listFolder as listOwnFolder } from "./link-check";

export interface VaultFileReaderDeps {
  vault: Vault;
  // Live settings getter (autoCanonicalizeTextFiles). Production
  // default is OFF; when ON, pull-side writes land canonical.
  autoCanonicalize?: () => boolean;
  // Worker-routed in production (WorkerClient.computeSha); the
  // threshold routing lives there, not here.
  computeSha(bytes: ArrayBuffer): Promise<string>;
  // The Deleted bin's ONE touchpoint in the engine: remove() captures
  // the file's last bytes here just before a received deletion removes
  // it (R3.4 / §5.2.1; the other three hooks died with the re-platform —
  // see trash-hooks.ts). Optional — the bin is a safety net, not a hard
  // dependency: failures are logged and swallowed.
  trashHooks?: TrashHooks | null;
  logger?: { warn(message: string, data?: unknown): void };
  // Our own plugin's id — the ONE folder whose loadable files are
  // staged instead of written (see `stageSelfUpdate`).
  selfPluginId: string;
  // GITKEEP I4: mark a folder in the commit's folder journal — a
  // non-empty `.gitkeep` from the server in an ORDINARY folder must go
  // back empty with the next commit. Marking only; the commit writes.
  markFolder?: (folder: string) => void;
  // GITKEEP I25a: every `.gitkeep` this drain removes is added here, so
  // a commit running beside the drain does not put one straight back.
  // The owner (Sync2Manager) clears it when the drain ends.
  gitkeepsBeingRemoved?: Set<string>;
}

// Makes the folders a file's path needs. Obsidian's write makes none (read
// from its 1.14.5 code: desktop fs.writeFile, the phone's Capacitor writeFile
// without `recursive`), so every write into a folder that may be gone calls
// this first: a pulled file, a conflict copy (conflict-siblings.ts), a
// resolution saved under another name (diff2 exit-commit.ts).
export async function ensureParentDir(vault: Vault, filePath: string): Promise<void> {
  refuseIfRetired();
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return;
  const parent = filePath.substring(0, slash);
  if (await vault.adapter.exists(parent)) return;
  const parts = parent.split("/");
  let acc = "";
  for (const part of parts) {
    acc = acc === "" ? part : `${acc}/${part}`;
    if (!(await vault.adapter.exists(acc))) {
      await vault.adapter.mkdir(acc);
    }
  }
}

export function makeVaultFileReader(
  deps: VaultFileReaderDeps,
): VaultFileReader {
  // Where the bootloader will look at the top of the next onload.
  const stagedPaths = (path: string): { tmp: string; marker: string } => {
    const slash = path.lastIndexOf("/");
    const dir = path.slice(0, slash);
    const name = path.slice(slash + 1);
    return {
      tmp: `${dir}/${stagingNameFor(name, "ges-tmp")}`,
      marker: `${dir}/${markerNameFor(name)}`,
    };
  };

  // §II.20 — the drain asks what a pull WOULD write, so it can compare
  // the vault with the repo the way the user sees them (with "Auto-
  // canonicalize text files" on, CRLF and LF are the same file). `write`
  // below goes through the very same two functions.
  // A `.gitkeep` is always written empty (GITKEEP I4/I5), whatever the
  // toggle says — so for it the answer is always "yes".
  const canonicalizesOnWrite = (path: string): boolean =>
    isGitkeep(normalizePath(path)) ||
    (deps.autoCanonicalize?.() === true &&
      shouldCanonicalize(normalizePath(path), deps.vault.configDir));
  const canonicalize = (path: string, bytes: ArrayBuffer): ArrayBuffer =>
    canonicalizeForPath(normalizePath(path), bytes, canonicalizesOnWrite(path)).bytes;

  return {
    // ⚠️ OUR OWN plugin's loadable files are STAGED, never written.
    //
    // Every other torn write in this vault is repaired at our next
    // onload. This one cannot be: if `main.js` is damaged or missing,
    // Obsidian does not load us, the repair code never runs, and the
    // user is left reinstalling by hand. So the live file is touched at
    // exactly one moment — the top of onload, by the bootloader, while
    // the OLD code is running and healthy.
    //
    // ORDER IS THE INTEGRITY CONTRACT: bytes first, marker second. The
    // marker means "the staging file beside me is COMPLETE"; raised
    // first, it would make the bootloader apply a half-written file
    // over working code (bootloader case C exists for exactly this).
    async stageSelfUpdate(path, bytes) {
      refuseIfRetired();
      const normalized = normalizePath(path);
      const { tmp, marker } = stagedPaths(normalized);
      await ensureParentDir(deps.vault, tmp);
      await deps.vault.adapter.writeBinary(tmp, bytes);
      // The marker carries the sha the staged file MUST hash to
      // (owner, 2026-10-02). Its presence alone would only prove that
      // the write above RETURNED — and on a phone a write can return
      // before its bytes are durable, leaving a complete marker beside
      // a truncated file that the atomic swap would then install
      // flawlessly. Free here: the bytes are already in hand.
      await deps.vault.adapter.write(marker, await deps.computeSha(bytes));
    },

    // Is THIS content already staged and complete? Asked before the
    // blob is fetched, so an update that lands before the user
    // restarts is not re-downloaded on every sync. `false` for a
    // staging file with no marker — that is a torn write, not an
    // update (the bootloader drops it).
    async isSelfUpdateStaged(path, sha) {
      const normalized = normalizePath(path);
      const { tmp, marker } = stagedPaths(normalized);
      if (!(await deps.vault.adapter.exists(marker))) return false;
      if (!(await deps.vault.adapter.exists(tmp))) return false;
      try {
        const bytes = await deps.vault.adapter.readBinary(tmp);
        return (await deps.computeSha(bytes)) === sha;
      } catch {
        return false;
      }
    },

    async stat(path) {
      const s = await deps.vault.adapter.stat(normalizePath(path));
      if (s === null || s.type !== "file") return null;
      return { size: s.size, mtime: s.mtime };
    },

    async read(path) {
      const normalized = normalizePath(path);
      const s = await deps.vault.adapter.stat(normalized);
      if (s === null || s.type !== "file") return null;
      // GITKEEP I5a: a `.gitkeep` READS as the empty file, whatever is
      // on disk — the drain compares it in its canonical form, as the
      // commit does, so text in one never makes a conflict.
      if (isGitkeep(normalized)) {
        return { size: 0, mtime: s.mtime, sha: GITKEEP_SHA, blob: new ArrayBuffer(0) };
      }
      const blob = await deps.vault.adapter.readBinary(normalized);
      return {
        // Sizes from the bytes actually read (the truth), mtime from
        // the stat — a bump BETWEEN the two calls only makes the next
        // detection re-check, never corrupts content.
        size: blob.byteLength,
        mtime: s.mtime,
        sha: await deps.computeSha(blob),
        blob,
      };
    },

    canonicalizesOnWrite,
    canonicalize,

    async write(path, bytes) {
      refuseIfRetired();
      const normalized = normalizePath(path);
      await ensureParentDir(deps.vault, normalized);
      // The SAME canonical form the commit side records
      // (canonicalizeBytes — round-trip PROOF first, the §II.15 rule:
      // invalid UTF-8 under a text extension passes through untouched,
      // never through a lossy decode). One function for both sides is
      // what keeps them agreeing; a file normalized on one side and
      // passed raw on the other would re-sync forever.
      const out = canonicalize(normalized, bytes);
      await atomicWriteFile(deps.vault, normalized, out);
      if (isGitkeep(normalized)) {
        // GITKEEP I4/I27 (owner, 2026-10-28): the server's non-empty one
        // is not written — ours stays empty and goes back with the next
        // commit (the record now holds the server's sha, so the empty
        // file reads as a change). Its own WARN, not "canonicalized".
        if (bytes.byteLength > 0) {
          deps.logger?.warn(
            ".gitkeep from the server is not empty — keeping the empty one and sending it back",
            { path: normalized, serverSize: bytes.byteLength },
          );
          // A dot folder's .gitkeep needs no mark: the detector sees the
          // record differ and sends the empty one itself (I8).
          if (isOrdinaryFolderGitkeep(normalized)) {
            deps.markFolder?.(normalized.slice(0, -"/.gitkeep".length));
          }
        }
      } else if (out !== bytes && !sameBytes(out, bytes)) {
        // WARN (ARCHITECTURE "Log levels"): written not as it came from the server.
        deps.logger?.warn("Pulled text file stored canonicalized (line endings / BOM / final newline)", {
          path: normalized,
        });
      }
    },

    // GITKEEP I29 — the sweep's two primitives. `list` names direct
    // entries, dot-files included (adapter.list sees them; Obsidian's
    // index does not), so a `.DS_Store` keeps its folder.
    // ⚠️ There is no "remove only if empty" on any platform (1.13.4):
    // desktop rmdir(p, false) refuses even an EMPTY folder (Node rm,
    // EISDIR), Capacitor's rmdir is always recursive. So the emptiness
    // check is ours, right before a recursive rmdir, nothing in between
    // — the list-then-rmdir Obsidian Sync itself uses.
    // The walks' own listing (link-check.ts): a link counts as something
    // living in the folder, dead or alive, so a folder holding one is
    // never removed — and a dead one does not fail the look.
    async listFolder(folder) {
      const normalized = normalizePath(folder);
      if (!(await deps.vault.adapter.exists(normalized))) return null;
      const { files, folders, links } = await listOwnFolder(deps.vault, normalized);
      return [...files, ...folders, ...links].map((p) => p.slice(p.lastIndexOf("/") + 1));
    },

    async removeFolderIfEmpty(folder) {
      refuseIfRetired();
      const normalized = normalizePath(folder);
      // A followed link in the settings folder is listed as a folder
      // (link-check.ts); it stays, and so does its folder (LINKS Б5).
      if (await isLinkOnDisk(deps.vault, normalized)) return false;
      const { files, folders, links } = await listOwnFolder(deps.vault, normalized);
      if (files.length + folders.length + links.length > 0) return false;
      await deps.vault.adapter.rmdir(normalized, true);
      return true;
    },

    async remove(path) {
      refuseIfRetired();
      const normalized = normalizePath(path);
      if (!(await deps.vault.adapter.exists(normalized))) return false;
      // Owner, 2026-10-05: a deletion that ARRIVES FROM THE SERVER never
      // removes our own plugin. A clean-up of the repo on GitHub deleted
      // main.js/manifest.json/styles.css here and the running sync plugin
      // uninstalled itself — on a device nobody is looking at, sync just
      // stops. Uninstalling is the user's conscious act (Obsidian's own
      // UI, or the file system), never a sync side effect. The files stay,
      // and the next commit sends them back to the repo (owner's option a).
      // Same for OUR managed .gitignore files (owner, 2026-10-05): they
      // "cannot not exist", so a deletion arriving from the server is
      // suspicious — and in the field it was exactly what exposed
      // formerly ignored, private files to the next commit. Kept with
      // their rules; the next commit sends them back. ONLY ours: the
      // root's and the config dir's — our own plugin folder's is covered
      // by the own-folder guard below, and `<configDir>/plugins/.gitignore`
      // never reaches GitHub (its first rule hides it), so no deletion of
      // it ever arrives. Another plugin's folder .gitignore belongs to the
      // user like the folder itself (owner, correcting this the same day):
      // they may delete it on purpose, and restoring the old one would
      // undo that.
      const cfg = deps.vault.configDir;
      if (normalized === ".gitignore" || normalized === `${cfg}/.gitignore`) {
        deps.logger?.warn(
          "VaultFileReader: remote deletion of a managed .gitignore NOT applied (kept with its rules; the next commit restores it on the server)",
          { path: normalized },
        );
        return false;
      }
      // And Obsidian's own settings — every file DIRECTLY in the config
      // dir (app.json, appearance.json, hotkeys.json, …), owner
      // 2026-10-05: they always exist and Obsidian re-creates them, so
      // a deletion from the server is an accident, not an intent. Not
      // the sub-folders: plugins/, themes/ and snippets/ are what a user
      // installs and removes on purpose, and their deletions must keep
      // reaching every device.
      const cfgPrefix = `${deps.vault.configDir}/`;
      if (
        normalized.startsWith(cfgPrefix) &&
        !normalized.slice(cfgPrefix.length).includes("/")
      ) {
        deps.logger?.warn(
          "VaultFileReader: remote deletion of an Obsidian settings file NOT applied (kept; the next commit restores it on the server)",
          { path: normalized },
        );
        return false;
      }
      const ownDir = `${deps.vault.configDir}/plugins/${deps.selfPluginId}/`;
      if (normalized.startsWith(ownDir)) {
        deps.logger?.warn(
          "VaultFileReader: remote deletion of our own plugin file NOT applied (kept; the next commit restores it on the server)",
          { path: normalized },
        );
        return false;
      }
      if (isGitkeep(normalized)) deps.gitkeepsBeingRemoved?.add(normalized);
      // GITKEEP I38: an empty marker is not worth a place in the Deleted
      // bin — N copies per deleted folder would be noise.
      if (deps.trashHooks && !isGitkeep(normalized)) {
        try {
          await deps.trashHooks.captureForDelete(normalized);
        } catch (err) {
          deps.logger?.warn("VaultFileReader: trash capture failed", {
            path: normalized,
            err: `${err}`,
          });
        }
      }
      // [←] in the conflict editor may have removed the same copy a moment
      // ago (owner, 2026-11-30): gone is the deletion applied.
      await removeIfPresent(deps.vault.adapter, normalized);
      return true;
    },
  };
}

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}
