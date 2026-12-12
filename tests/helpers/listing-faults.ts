import * as fs from "fs";
import * as path from "path";
import { vi } from "vitest";

// On the computer the walks list a vault folder themselves, with Node's
// readdir (src/sync2/link-check.ts), not with the adapter's list. A test
// that needs a folder that cannot be listed makes that readdir fail, for
// the given vault folders ("" = the root) while `when()` says so. The
// caller restores it (vi.restoreAllMocks in afterEach).
export function failListingAt(root: string, folders: string[], when: () => boolean = () => true): void {
  const real = fs.promises.readdir;
  vi.spyOn(fs.promises, "readdir").mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
    const rel = path.relative(root, String(p)).split(path.sep).join("/");
    if (when() && folders.includes(rel)) {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(p)}'`), { code: "EACCES" });
    }
    return (real as (p: fs.PathLike, o?: unknown) => Promise<unknown>).call(fs.promises, p, opts);
  }) as never);
}
