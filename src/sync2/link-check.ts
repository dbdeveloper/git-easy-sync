// Links on the computer (chapter 2 §2.3).
//
// The plugin never goes through a link: to a file or to a folder, whether
// its target is there or gone. Obsidian's desktop listing stats each entry,
// and a stat follows the link — a link to a folder is listed as a folder (a
// loop, a second name for a folder of the vault, or a folder elsewhere on
// the disk), and a link whose target is gone fails the listing of its
// whole folder. So on the computer the walks list a folder themselves, with
// one readdir that reports each entry's own type: a link is listed as a
// link, never entered, and a dead one breaks nothing. The phone's listing
// keeps only files and folders already, so a phone needs nothing here.
//
// A path at or behind a link is not synchronized on this device: nothing
// is sent, nothing is deleted on GitHub, and the drain writes nothing
// through it. Each link is logged once per run of the plugin.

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
  return async (folder) => {
    const rel = folder === "/" ? "" : folder;
    const out: FolderListing = { files: [], folders: [], links: [] };
    for (const entry of await fsp.readdir(rel === "" ? base : `${base}/${rel}`, { withFileTypes: true })) {
      const p = normalizePath(rel === "" ? entry.name : `${rel}/${entry.name}`);
      if (entry.isSymbolicLink()) {
        out.links.push(p);
        noteSkippedLink(p);
      } else if (entry.isDirectory()) out.folders.push(p);
      else if (entry.isFile()) out.files.push(p);
    }
    return out;
  };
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
}

// One check per operation (a Commit, a drain, one listing of conflict
// copies): each folder on the way is listed once, and every question in
// the operation gets the same answer. A folder that is gone has nothing in
// it to go through; any other failure to list one is a failed check and
// throws.
export function createLinkCheck(list: ListFolder): LinkCheck {
  const linksIn = new Map<string, Promise<Set<string> | null>>();
  const linksOf = (folder: string): Promise<Set<string> | null> => {
    let answer = linksIn.get(folder);
    if (answer === undefined) {
      answer = list(folder).then(
        (listing) => new Set(listing.links),
        (err: unknown) => {
          if (isGone(err)) return null;
          throw err;
        },
      );
      linksIn.set(folder, answer);
    }
    return answer;
  };
  return {
    behind: async (path) => {
      let folder = "";
      for (const name of path.split("/")) {
        const here = folder === "" ? name : `${folder}/${name}`;
        const links = await linksOf(folder);
        if (links === null) return false;
        if (links.has(here)) return true;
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
