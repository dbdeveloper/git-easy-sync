// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

// What the ENGINE addresses on GitHub (owner, 2026-11-21: "there will be NO
// support for changing branches or repositories on the fly").
//
// owner / repository / branch are the cornerstone of a vault's link to its
// repository; changing them is in effect a Reset. So the engine never reads
// them from the Settings fields while something is recorded: it addresses
// the RECORDED repository (hot metadata's `remoteIdentity`). The fields are
// used only when nothing is recorded — the first sync of a device, and the
// first after a Reset — and that first sync records them.
//
// Found by probe (2026-11-21, real GitHub): GithubClient read the fields
// LIVE. A person editing Branch while a sync ran — no click needed —
// redirected the rest of that sync: with another existing branch the edits
// landed there and the vault LOST every file that branch lacks (read as
// "deleted on GitHub"); with a name that did not exist the engine CREATED
// that branch on GitHub with the whole vault, unasked.
//
// Everything else — the token included — is read from the settings object,
// by reference: a Reset mutates that object in place and the client must see
// it (the 2026-10-03 defect, main.ts resetSettingsInPlace).
//
// ONE builder for every reader, so the plugin and the integration fixture
// address GitHub the same way: the GitHub client, the drain's main branch,
// the identity check, History and the remote .gitignore cleanup.

import type { GitHubSyncSettings } from "../settings/settings";
import type { RemoteIdentity } from "./hot-metadata";

export function engineConnection(
  settings: GitHubSyncSettings,
  recorded: () => RemoteIdentity | null,
): GitHubSyncSettings {
  return new Proxy(settings, {
    get(target, key, receiver) {
      if (key === "githubOwner" || key === "githubRepo" || key === "githubBranch") {
        const r = recorded();
        if (r !== null) {
          if (key === "githubOwner") return r.owner;
          if (key === "githubRepo") return r.repo;
          return r.branch;
        }
      }
      return Reflect.get(target, key, receiver);
    },
  });
}

// Do these Settings fields name the recorded repository? Owner / repository
// / branch only — the token is not part of a repository's identity. An empty
// or missing branch IS "main" (the drain's main branch and the load-time
// normalisation read it the same way). Nothing recorded → false.
export function fieldsMatchRecord(
  fields: Partial<GitHubSyncSettings>,
  recorded: RemoteIdentity | null,
): boolean {
  if (recorded === null) return false;
  return (
    (fields.githubOwner ?? "") === recorded.owner &&
    (fields.githubRepo ?? "") === recorded.repo &&
    (fields.githubBranch || "main") === recorded.branch
  );
}

// The identity a settings object names (owner / repository / branch).
export function identityOf(fields: Partial<GitHubSyncSettings>): RemoteIdentity {
  return {
    owner: fields.githubOwner ?? "",
    repo: fields.githubRepo ?? "",
    branch: fields.githubBranch || "main",
  };
}

// May a FIRST observation (nothing recorded) record these fields as the
// repository? (owner, 2026-11-22, chapter 6). Nothing recorded normally
// means a fresh install or a Reset: no sync state, and the fields are the
// ones to use. But the record can be LOST while the state stays — both hot
// slots damaged or removed — and taking the fields then runs the old
// repository's baselines, journal and queue against whatever they name now:
// the foreign-baselines class that can empty the vault
// (repo-substitution-data-loss.test.ts). Then the copy of the last working
// connection (.runtime/data.json, settings-copy.ts) decides: same owner /
// repository / branch → yes; otherwise no — the "Repository settings
// changed" window, whose Reset clears the state. `copy` names what the
// copy says, for the window's text.
export type FirstObservation = { allow: true } | { allow: false; copy: RemoteIdentity | null };

export function mayRecordFirst(
  hasState: boolean,
  fields: Partial<GitHubSyncSettings>,
  copy: Partial<GitHubSyncSettings> | null,
): FirstObservation {
  if (!hasState) return { allow: true };
  if (copy !== null && fieldsMatchRecord(fields, identityOf(copy))) return { allow: true };
  return { allow: false, copy: copy === null ? null : identityOf(copy) };
}

// The identity the engine works against, in the shape the identity check
// compares. With something recorded it IS the record, so the check never
// sees a change: a changed field is decided in the window, never by a
// silent switch.
export function engineIdentity(view: GitHubSyncSettings): RemoteIdentity {
  return {
    owner: view.githubOwner ?? "",
    repo: view.githubRepo ?? "",
    // `||`, not `??`: an empty Branch IS "main", as everywhere else
    // (fieldsMatchRecord, the drain's main branch, the load-time
    // normalisation) — never recorded as "".
    branch: view.githubBranch || "main",
  };
}
