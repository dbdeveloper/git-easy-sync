// @vitest-environment happy-dom
//
// Chapter 6 (owner, 2026-11-27): the root .gitignore the person saves from the
// plugin's .gitignore editor is a person's save — a stop after the new file is
// in place must be finished at the next start, never undone. The mechanism
// (`finishAfterStop`) is pinned in tests/sync2/atomic-write.test.ts; this pins
// that the editor's save asks for it, and that the save still lands.
//
// Harness: Object.create(GitHubSyncPlugin.prototype) — the real private method,
// no onload (see tests/main-pre-sync-gate.test.ts).

import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const writes = vi.hoisted(() => [] as Array<{ path: string; opts: unknown }>);
vi.mock("../src/sync2/atomic-write", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sync2/atomic-write")>();
  return {
    ...actual,
    atomicWriteFile: async (...a: Parameters<typeof actual.atomicWriteFile>) => {
      writes.push({ path: a[1], opts: a[3] });
      return actual.atomicWriteFile(...a);
    },
  };
});

import GitHubSyncPlugin from "../src/main";
import { Vault } from "../mock-obsidian";

describe("🔑 the .gitignore editor's save is a person's save", () => {
  let root = "";
  afterEach(() => {
    writes.length = 0;
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("asks the crash-safe write to finish it after a stop, and the file is saved", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gi-editor-save-"));
    fs.mkdirSync(path.join(root, ".obsidian"), { recursive: true });
    fs.writeFileSync(path.join(root, ".gitignore"), "old\n");
    const plugin = Object.create(GitHubSyncPlugin.prototype) as {
      app: unknown;
      invariants: unknown;
      logger: unknown;
      gitignoreEditorDeps(): { save(content: string): Promise<void> };
    };
    plugin.app = { vault: new Vault(root) };
    plugin.invariants = undefined;
    plugin.logger = { error: () => {}, warn: () => {}, info: () => {} };

    await plugin.gitignoreEditorDeps().save("old\nnew\n");

    expect(writes).toEqual([{ path: ".gitignore", opts: { finishAfterStop: true } }]);
    expect(fs.readFileSync(path.join(root, ".gitignore"), "utf8")).toBe("old\nnew\n");
    expect(fs.readdirSync(root).filter((n) => n.includes(".ges-"))).toEqual([]);
  });
});
