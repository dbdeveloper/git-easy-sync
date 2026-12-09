// Folder links on the computer (chapter 2 §2.3).
//
// Obsidian's desktop adapter lists THROUGH a link — it stats each entry,
// and a stat follows the link — so a walk of a folder walks a link in it
// like a folder of its own. A link back to a folder above it is a loop: a
// new path on every turn. A link to a folder elsewhere in the vault is a
// second name for files that already sync under their own: listed twice,
// and a write through the second name changes the first.
//
// The rule, which depends on the path and the disk alone, so that a
// Commit's listing and a drain's question about one path give the same
// answer: a folder that IS a link is skipped when its real path equals,
// contains or lies inside the real path of one of its own ancestor
// folders, the vault root included, or when it cannot be resolved. That
// covers a link into the vault, a link to a folder above the vault, and
// a loop anywhere. A link to a folder outside the vault that overlaps no
// ancestor is followed. A path behind a skipped link is not synchronized
// on this device: nothing is sent, nothing is deleted, and the drain
// writes nothing through it. (Obsidian's own file index skips the same
// links; it also skips a second link to a folder another link already
// reached — this rule follows both.)
//
// The phone has no links and gets no probe: no check, no cost.

export interface LinkProbe {
  // Is this vault-relative folder a link? Asked of the disk (lstat), never
  // inferred from a real path that differs from the expected one: the OS
  // may spell a real path in another letter case or Unicode form.
  isLink(folder: string): Promise<boolean>;
  // The OS's real path of this vault-relative folder ("" = the vault
  // root), with "/" separators; null when it cannot be resolved.
  realPath(folder: string): Promise<string | null>;
}

export interface LinkCheck {
  // Is this vault-relative folder, or any folder above it, a link the
  // walks do not go through?
  behind(folder: string): Promise<boolean>;
}

// One check per operation (a Commit, a drain, one listing of conflict
// copies): each folder is asked of the disk once, and every question in
// the operation gets the same answer.
export function createLinkCheck(probe: LinkProbe): LinkCheck {
  const isLink = new Map<string, Promise<boolean>>();
  const real = new Map<string, Promise<string | null>>();
  const skipped = new Map<string, Promise<boolean>>();
  const once = <T>(memo: Map<string, Promise<T>>, key: string, ask: () => Promise<T>): Promise<T> => {
    let answer = memo.get(key);
    if (answer === undefined) {
      answer = ask();
      memo.set(key, answer);
    }
    return answer;
  };
  const realOf = (folder: string): Promise<string | null> => once(real, folder, () => probe.realPath(folder));
  // The folder's own level: is IT a link that overlaps an ancestor?
  const ownLevel = (folder: string): Promise<boolean> =>
    once(skipped, folder, async () => {
      if (!(await once(isLink, folder, () => probe.isLink(folder)))) return false;
      const target = await realOf(folder);
      if (target === null) return true;
      for (const ancestor of foldersAbove(folder)) {
        const above = await realOf(ancestor);
        if (above === null || overlaps(target, above)) return true;
      }
      return false;
    });
  return {
    behind: async (folder) => {
      for (const level of [...foldersAbove(folder).slice(1), folder]) {
        if (await ownLevel(level)) return true;
      }
      return false;
    },
  };
}

// "", "a", "a/b" for "a/b/c": the vault root and every folder above.
function foldersAbove(folder: string): string[] {
  const parts = folder.split("/");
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

// The probe on the computer: Node's fs, reached inside the function so a
// phone (no Node) never evaluates it at load. null when there is no Node.
export function desktopLinkProbe(basePath: string): LinkProbe | null {
  let fsp: typeof import("fs").promises;
  try {
    fsp = require("fs").promises;
  } catch {
    return null;
  }
  const abs = (folder: string): string => (folder === "" ? basePath : `${basePath}/${folder}`);
  return {
    isLink: async (folder) => {
      try {
        return (await fsp.lstat(abs(folder))).isSymbolicLink();
      } catch {
        return false;
      }
    },
    realPath: async (folder) => {
      try {
        return (await fsp.realpath(abs(folder))).replace(/\\/g, "/");
      } catch {
        return null;
      }
    },
  };
}
