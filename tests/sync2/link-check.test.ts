import { describe, it, expect } from "vitest";
import { createLinkCheck, type LinkProbe } from "../../src/sync2/link-check";

// The rule of src/sync2/link-check.ts over a disk described in a table:
// which vault-relative folders are links, and the real path of each
// folder ("" = the vault root). A folder that is not a link and not in
// the table has the real path of its parent plus its name.
function probe(
  links: Record<string, string | null>,
  rootReal = "/home/me/vault",
): LinkProbe & { asked: string[] } {
  const asked: string[] = [];
  const realOf = (folder: string): string | null => {
    if (folder === "") return rootReal;
    if (folder in links) return links[folder];
    const slash = folder.lastIndexOf("/");
    const parent = realOf(slash === -1 ? "" : folder.slice(0, slash));
    return parent === null ? null : `${parent}/${folder.slice(slash + 1)}`;
  };
  return {
    asked,
    isLink: async (folder) => {
      asked.push(folder);
      return folder in links;
    },
    realPath: async (folder) => realOf(folder),
  };
}

describe("createLinkCheck — which folder links a walk does not go through", () => {
  it("a folder that is no link is never skipped, whatever its name", async () => {
    const c = createLinkCheck(probe({}));
    expect(await c.behind(".myconfig/notes")).toBe(false);
    expect(await c.behind(".myconfig/й")).toBe(false);
  });

  it("a link into the vault is skipped — and so is everything behind it", async () => {
    const c = createLinkCheck(probe({ ".myconfig/notes": "/home/me/vault/Notes" }));
    expect(await c.behind(".myconfig/notes")).toBe(true);
    expect(await c.behind(".myconfig/notes/deep")).toBe(true);
    expect(await c.behind(".myconfig")).toBe(false);
  });

  it("a link to the vault root, or to a folder above it, is skipped", async () => {
    expect(await createLinkCheck(probe({ ".myconfig/up": "/home/me/vault" })).behind(".myconfig/up")).toBe(true);
    expect(await createLinkCheck(probe({ ".myconfig/up": "/home/me" })).behind(".myconfig/up")).toBe(true);
    expect(await createLinkCheck(probe({ ".myconfig/up": "/" })).behind(".myconfig/up")).toBe(true);
  });

  it("a link to a folder outside the vault is followed; a loop inside it is skipped", async () => {
    const c = createLinkCheck(
      probe({ ".myconfig/ext": "/data/shared", ".myconfig/ext/back": "/data/shared", ".myconfig/ext/sub/up": "/data" }),
    );
    expect(await c.behind(".myconfig/ext")).toBe(false);
    expect(await c.behind(".myconfig/ext/sub")).toBe(false);
    expect(await c.behind(".myconfig/ext/back")).toBe(true);
    expect(await c.behind(".myconfig/ext/sub/up")).toBe(true);
  });

  it("only a whole path segment overlaps: `/home/me/vault2` is not inside `/home/me/vault`", async () => {
    const c = createLinkCheck(probe({ ".myconfig/other": "/home/me/vault2", ".myconfig/pre": "/home/me/vau" }));
    expect(await c.behind(".myconfig/other")).toBe(false);
    expect(await c.behind(".myconfig/pre")).toBe(false);
  });

  it("a link that cannot be resolved is skipped", async () => {
    const c = createLinkCheck(probe({ ".myconfig/gone": null }));
    expect(await c.behind(".myconfig/gone")).toBe(true);
    expect(await c.behind(".myconfig/gone/x")).toBe(true);
  });

  it("an ordinary folder above the walked one that is a link into the vault counts too", async () => {
    // `notes/.drafts` opted in, `notes` itself a second name for `Notes`.
    const c = createLinkCheck(probe({ notes: "/home/me/vault/Notes" }));
    expect(await c.behind("notes/.drafts")).toBe(true);
  });

  it("each folder is asked of the disk once per check, however many paths go through it", async () => {
    const p = probe({ ".myconfig/ext": "/data/shared" });
    const c = createLinkCheck(p);
    await c.behind(".myconfig/ext/a");
    await c.behind(".myconfig/ext/a/b");
    await c.behind(".myconfig/ext/c");
    expect([...p.asked].sort()).toEqual(
      [".myconfig", ".myconfig/ext", ".myconfig/ext/a", ".myconfig/ext/a/b", ".myconfig/ext/c"].sort(),
    );
  });
});
