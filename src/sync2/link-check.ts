// Links on the computer (chapter 2 §2.3).
//
// The plugin does not go through a link: to a file or to a folder, whether
// its target is there or gone. Obsidian's desktop listing stats each entry,
// and a stat follows the link — a link to a folder is listed as a folder (a
// loop, a second name for a folder of the vault, or a folder elsewhere on
// the disk), and a link whose target is gone fails the listing of its
// whole folder. So on the computer the walks list a folder themselves, with
// one readdir that reports each entry's own type: a link is listed as a
// link, never entered, and a dead one breaks nothing. The phone's listing
// keeps only files and folders already, so a phone needs nothing here.
//
// The settings folder is the one exception (owner, 2026-12-14): there a
// link — and the settings folder itself — counts as the vault's own file
// or folder, and its content travels as ordinary files. Only a link the
// computer can follow safely: its target is there, and its real path
// neither lies inside nor holds the real path of the vault root or of any
// folder above the link. That leaves out a second name for a file or
// folder of the vault — which would also carry a file .gitignore keeps
// out past its rules, under the link's name — a second name inside a
// followed folder, and every loop. Any other link there stays a link. The
// listing decides, so every walk and every "behind a link?" question gives
// the same answer.
//
// A path at or behind a link is not synchronized on this device: nothing
// is sent, nothing is deleted on GitHub, and the drain writes nothing
// through it. Each such link is logged once per run of the plugin.

import { Platform, normalizePath, type Vault } from "obsidian";

export interface FolderListing {
  files: string[];
  folders: string[];
  // Entries that are links, to anything, alive or dead. No walk enters
  // them; a question "is this folder empty?" counts them.
  links: string[];
}

export type ListFolder = (folder: string) => Promise<FolderListing>;

// One folder of the vault ("" = the root), in the paths Obsidian's own
// listing returns (it passes each through normalizePath). Throws, as
// Obsidian's does, when the folder is gone or cannot be read.
export async function listFolder(vault: Vault, folder: string): Promise<FolderListing> {
  const own = desktopLister(vault);
  if (own !== null) return own(folder);
  const { files, folders } = await vault.adapter.list(folder);
  return { files, folders, links: [] };
}

// The computer's listing: Node's fs, reached inside the function so a phone
// (no Node) never evaluates it at load. null on a phone, and wherever there
// is no Node or no folder on disk to list.
export function desktopLister(vault: Vault): ListFolder | null {
  if (!Platform.isDesktopApp) return null;
  const base = (vault.adapter as unknown as { basePath?: unknown }).basePath;
  if (typeof base !== "string" || base === "") return null;
  let fsp: typeof import("fs").promises;
  try {
    fsp = require("fs").promises;
  } catch {
    return null;
  }
  const abs = (rel: string): string => (rel === "" ? base : `${base}/${rel}`);
  const settings = vault.configDir;
  // The OS's real path of a vault path, "/" separators; null when it
  // cannot be resolved (a dead link on the way). Asked once per path for
  // the life of this lister.
  const real = new Map<string, Promise<string | null>>();
  const realOf = (rel: string): Promise<string | null> => {
    let answer = real.get(rel);
    if (answer === undefined) {
      answer = fsp.realpath(abs(rel)).then(
        (r) => r.replace(/\\/g, "/"),
        () => null,
      );
      real.set(rel, answer);
    }
    return answer;
  };
  // A link in the settings folder that the computer follows: "folder" or
  // "file"; null to keep it a link.
  const followed = async (p: string): Promise<"folder" | "file" | null> => {
    if (p !== settings && !p.startsWith(`${settings}/`)) return null;
    const target = await realOf(p);
    if (target === null) return null;
    for (const above of foldersAbove(p)) {
      const at = await realOf(above);
      if (at === null || overlaps(target, at)) return null;
    }
    try {
      const st = await fsp.stat(abs(p));
      return st.isDirectory() ? "folder" : st.isFile() ? "file" : null;
    } catch {
      return null;
    }
  };
  return async (folder) => {
    const rel = folder === "/" ? "" : folder;
    const out: FolderListing = { files: [], folders: [], links: [] };
    for (const entry of await fsp.readdir(abs(rel), { withFileTypes: true })) {
      const p = normalizePath(rel === "" ? entry.name : `${rel}/${entry.name}`);
      if (entry.isSymbolicLink()) {
        const kind = await followed(p);
        if (kind === "folder") out.folders.push(p);
        else if (kind === "file") out.files.push(p);
        else {
          out.links.push(p);
          noteSkippedLink(p);
        }
      } else if (entry.isDirectory()) out.folders.push(p);
      else if (entry.isFile()) out.files.push(p);
    }
    return out;
  };
}

// Is this vault path itself a link on disk? A link is removed only as a
// link, never by a folder removal (docs/tasks/LINKS.md Б5), and a followed
// link in the settings folder is listed as a folder — so a function that
// removes an emptied folder asks this first. false on a phone (no links)
// and wherever there is no folder on disk to ask.
export async function isLinkOnDisk(vault: Vault, p: string): Promise<boolean> {
  if (!Platform.isDesktopApp) return false;
  const base = (vault.adapter as unknown as { basePath?: unknown }).basePath;
  if (typeof base !== "string" || base === "") return false;
  try {
    const fsp: typeof import("fs").promises = require("fs").promises;
    return (await fsp.lstat(p === "" ? base : `${base}/${p}`)).isSymbolicLink();
  } catch {
    return false;
  }
}

// "", "a", "a/b" for "a/b/c": the vault root and every folder above.
function foldersAbove(p: string): string[] {
  const parts = p.split("/");
  const out = [""];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

// Equal, or one inside the other — at a "/" boundary, so `/a/vault2` is
// not inside `/a/vault`.
function overlaps(a: string, b: string): boolean {
  if (a === b) return true;
  const inside = (x: string, y: string): boolean => x.startsWith(y.endsWith("/") ? y : `${y}/`);
  return inside(a, b) || inside(b, a);
}

// The log line for a skipped link, once per link per run of the plugin.
// main.ts sets the writer at start and clears it at unload.
let skippedLinkLog: ((link: string) => void) | null = null;
const loggedLinks = new Set<string>();

export function logSkippedLinksWith(log: ((link: string) => void) | null): void {
  skippedLinkLog = log;
  loggedLinks.clear();
}

function noteSkippedLink(link: string): void {
  if (skippedLinkLog === null || loggedLinks.has(link)) return;
  loggedLinks.add(link);
  skippedLinkLog(link);
}

export interface LinkCheck {
  // Is this path a link, or is a folder above it one?
  behind(path: string): Promise<boolean>;
  // The link that holds this path — the topmost link on the way, the path
  // itself included — spelled as `path` spells it; null when behind()
  // would say false. What the drain writes down for the re-ask
  // (docs/tasks/LINKS.md, section 7, step 1).
  holder(path: string): Promise<string | null>;
  // Is there no file at this path, by listings that worked? Down from the
  // vault root, each folder on the way listed as a folder by the one above
  // it, until one is not there, or at the end the path is no file in its
  // folder. A link on the way proves nothing, and neither does a folder
  // listed as a folder that then cannot be listed itself (a drive that
  // came and went): both answer false.
  missing(path: string): Promise<boolean>;
}

// One check per operation (a Commit, a drain, one listing of conflict
// copies): each folder on the way is listed once, and every question in
// the operation gets the same answer. A folder that is gone has nothing in
// it to go through; any other failure to list one is a failed check and
// throws. The answers are those of the moment each folder was listed: a
// link's target can go or come back later in the operation, so a question
// that must see the disk as it is after some step (the Commit's Pass 2,
// after the walk) takes a new check.
export function createLinkCheck(list: ListFolder): LinkCheck {
  type Listed = { files: Set<string>; folders: Set<string>; links: Set<string> };
  const listed = new Map<string, Promise<Listed | null>>();
  const listingOf = (folder: string): Promise<Listed | null> => {
    let answer = listed.get(folder);
    if (answer === undefined) {
      answer = list(folder).then(
        (listing) => ({
          files: new Set(listing.files),
          folders: new Set(listing.folders),
          links: new Set(listing.links),
        }),
        (err: unknown) => {
          if (isGone(err)) return null;
          throw err;
        },
      );
      listed.set(folder, answer);
    }
    return answer;
  };
  return {
    behind: async (path) => {
      let folder = "";
      for (const name of path.split("/")) {
        const here = folder === "" ? name : `${folder}/${name}`;
        const listing = await listingOf(folder);
        if (listing === null) return false;
        if (listing.links.has(here)) return true;
        folder = here;
      }
      return false;
    },
    // The same walk as behind(), returning the link it stops at (pinned to
    // agree with behind() for every path in link-check.test.ts).
    holder: async (path) => {
      let folder = "";
      for (const name of path.split("/")) {
        const here = folder === "" ? name : `${folder}/${name}`;
        const listing = await listingOf(folder);
        if (listing === null) return null;
        if (listing.links.has(here)) return here;
        folder = here;
      }
      return null;
    },
    missing: async (path) => {
      const names = path.split("/");
      let folder = "";
      for (let i = 0; i < names.length; i++) {
        const listing = await listingOf(folder);
        if (listing === null) return false;
        const here = folder === "" ? names[i] : `${folder}/${names[i]}`;
        if (listing.links.has(here)) return false;
        if (i === names.length - 1) return !listing.files.has(here);
        if (!listing.folders.has(here)) return true;
        folder = here;
      }
      return false;
    },
  };
}

// The folder is not there (ENOENT), or a file stands where a folder on the
// way should be (ENOTDIR).
function isGone(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
