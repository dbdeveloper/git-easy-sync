// A vault whose adapter behaves as Obsidian's own does where mock-obsidian is
// lenient (owner, 2026-11-30). Read from Obsidian 1.14.5's code — the
// desktop FileSystemAdapter (Node fs); the phone's CapacitorAdapter makes the
// same calls without `recursive`, so the phone is inferred:
//   - write / writeBinary / append: the parent folder must exist (ENOENT);
//   - remove: the file must exist (ENOENT);
//   - rmdir: the folder must exist (ENOENT);
//   - rename: the target must not exist — "Destination file already
//     exists!" — on the computer too; the source must exist (ENOENT);
//   - list: the folder must exist (ENOENT).
// Everything else is the mock's. The red tests of the defects the lenient
// mock hid run on this.
import * as fs from "fs";
import * as path from "path";

type AnyFn = (...a: unknown[]) => Promise<unknown>;

const enoent = (op: string, p: string): Error =>
  Object.assign(new Error(`ENOENT: no such file or directory, ${op} '${p}'`), { code: "ENOENT" });

export function strictVault<V extends object>(vault: V, root: string): V {
  const real = (vault as unknown as { adapter: Record<string, AnyFn> }).adapter;
  const abs = (p: unknown) => path.join(root, String(p));
  const parentThere = (p: unknown) => fs.existsSync(path.dirname(abs(p)));
  const strict: Record<string, AnyFn> = {
    ...real,
    write: async (p, ...a) => {
      if (!parentThere(p)) throw enoent("open", String(p));
      return real.write(p, ...a);
    },
    writeBinary: async (p, ...a) => {
      if (!parentThere(p)) throw enoent("open", String(p));
      return real.writeBinary(p, ...a);
    },
    append: async (p, ...a) => {
      if (!parentThere(p)) throw enoent("open", String(p));
      return real.append(p, ...a);
    },
    remove: async (p) => {
      if (!fs.existsSync(abs(p))) throw enoent("unlink", String(p));
      return real.remove(p);
    },
    rmdir: async (p, ...a) => {
      if (!fs.existsSync(abs(p))) throw enoent("rm", String(p));
      return real.rmdir(p, ...a);
    },
    rename: async (from, to) => {
      if (!fs.existsSync(abs(from))) throw enoent("rename", String(from));
      if (fs.existsSync(abs(to)) && abs(from).toLowerCase() !== abs(to).toLowerCase()) {
        throw new Error("Destination file already exists!");
      }
      return real.rename(from, to);
    },
    list: async (p) => {
      if (!fs.existsSync(abs(p))) throw enoent("scandir", String(p));
      return real.list(p);
    },
  };
  return new Proxy(vault, {
    get: (t, k) => (k === "adapter" ? strict : Reflect.get(t, k, t)),
  });
}
