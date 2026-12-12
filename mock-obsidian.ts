import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  statSync,
  appendFileSync,
  promises as fs,
  constants as fsConstants,
} from "fs";
import * as path from "path";

// One directory entry as Node's readdir(withFileTypes) gives it.
type IndexEntry = {
  name: string;
  isFile: () => boolean;
  isDirectory: () => boolean;
  isSymbolicLink: () => boolean;
};

// ── MOCK_PLATFORM mode ───────────────────────────────────────────────────────
// Tests can set the simulated platform to expose Capacitor-vs-POSIX
// divergences that would otherwise be invisible under Node fs.
//
// ⚠️ THE ADAPTER IS OBSIDIAN-SHAPED ON BOTH PLATFORMS (owner, 2026-11-30).
// Read from Obsidian 1.14.5's own adapters — the desktop FileSystemAdapter
// on Node fs, the phone's CapacitorAdapter (the phone is inferred from the
// calls it makes, not tried on a device):
//   - write / writeBinary / append make no folder: a missing parent → ENOENT;
//   - remove, rmdir, list of what is not there → ENOENT;
//   - rename refuses an existing target — "Destination file already
//     exists!" — on the computer too (its adapter checks first), unless only
//     the letter case differs; a missing source or target folder → ENOENT;
//   - copy refuses an existing target (COPYFILE_EXCL) and makes no folder;
//   - mkdir makes the whole chain and accepts an existing folder;
//   - rmdir on the computer is fs.rm: non-recursive on a folder is refused
//     even when it is empty; on the phone it is always recursive;
//   - list on the computer stats each entry, which follows a link: a link
//     to a folder is listed as a folder, and one whose target is gone
//     fails the whole listing (ENOENT). The phone has no links.
// The mock used to be lenient on every one of these (it made folders,
// ignored what was missing, overwrote on rename), and production code that
// leaned on that passed every test and failed on a device. Pinned in
// tests/mock-obsidian-platform.test.ts.
//
// What MOCK_PLATFORM still switches is what differs between the two:
// the phone's rmdir is always recursive. (2026-05-21 mobile incident: code
// that assumed the computer's rename overwrites crashed on the phone — and,
// it turned out on 2026-11-30, would have on the computer as well.)
//
// Usage:
//   setMockPlatform("mobile")
//   setMockPlatform("desktop")  // default
//
// Tests should reset to "desktop" in afterEach to avoid cross-test
// leak. A test that exercises both should use describe.each with the
// two values.

import { compareSemver } from "./src/sync2/semver";

export type MockPlatform = "desktop" | "mobile";

let currentPlatform: MockPlatform = "desktop";

export function setMockPlatform(mode: MockPlatform): void {
  currentPlatform = mode;
}

export function getMockPlatform(): MockPlatform {
  return currentPlatform;
}

// `Platform`, driven by the SAME switch as the rename semantics above —
// one knob, not two. Production reads `isMobile` (touch-mode defaults,
// leaf placement, the token modal's layout) and PLUGIN-UPDATE-COMPAT
// §4.1 reads `isDesktopApp`, which is half of Obsidian's own real gate:
// `!isDesktopApp && manifest.isDesktopOnly → refuse to enable`.
export const Platform = {
  get isDesktopApp(): boolean {
    return currentPlatform === "desktop";
  },
  get isMobileApp(): boolean {
    return currentPlatform === "mobile";
  },
  get isMobile(): boolean {
    return currentPlatform === "mobile";
  },
  get isDesktop(): boolean {
    return currentPlatform === "desktop";
  },
};

// ── apiVersion / requireApiVersion (PLUGIN-UPDATE-COMPAT §6.0) ───────
//
// The reload gate asks "is this Obsidian new enough for the plugin whose
// files just landed?", so a test has to be able to SAY which Obsidian it
// is. Default is a version recent enough that tests which do not care
// are unaffected.
//
// ⚠️ The comparison is the plugin's OWN `compareSemver`, deliberately.
// The rejected alternative is a stub that truncates to major.minor: it
// turns the whole §6.2 table green while testing nothing, because
// `1.13.4` and `1.13.0` would fold into "1.13" and compare equal — the
// exact false-pass the gate must not have. Sharing the real comparison
// means the mock cannot be wrong in a way the product is right.
let currentApiVersion = "1.13.4";

export let apiVersion = currentApiVersion;

export function setMockApiVersion(version: string): void {
  currentApiVersion = version;
  apiVersion = version;
}

export function requireApiVersion(version: string): boolean {
  const c = compareSemver(currentApiVersion, version);
  // Unreadable input is NOT "new enough" — the fail-safe direction, and
  // the same one `newerVersionIn` takes for a corrupt stamp.
  return c !== null && c >= 0;
}

// Obsidian patches Array.prototype with `.contains()` (an alias for
// `.includes()`). Production source code uses it, so polyfill here so
// the same code runs under Node during unit + integration tests.
// Done idempotently and non-enumerably to avoid surprising for-in
// loops in unrelated test code.
if (!(Array.prototype as unknown as { contains?: unknown }).contains) {
  Object.defineProperty(Array.prototype, "contains", {
    value: function <T>(this: T[], item: T): boolean {
      return this.indexOf(item) !== -1;
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

// Mock Obsidian's Vault class.
//
// Backed by the real filesystem so SyncManager / GitignoreCache /
// MetadataStore / Logger can run end-to-end against a temp directory.
// Used by both unit tests (via vitest alias) and integration tests
// (which point it at an isolated tmpdir per test).
export class Vault {
  configDir: string;
  private rootPath: string;
  private listeners: { event: string; cb: (...args: unknown[]) => void }[] = [];

  constructor(rootPath: string) {
    this.rootPath = rootPath;
    this.configDir = ".obsidian";

    if (!existsSync(this.rootPath)) {
      mkdirSync(this.rootPath, { recursive: true });
    }

    if (!existsSync(path.join(this.rootPath, this.configDir))) {
      mkdirSync(path.join(this.rootPath, this.configDir), { recursive: true });
    }
  }

  getRoot() {
    // Real Obsidian's TFolder for root has path "" — paths returned by
    // adapter.list are vault-root-relative. Returning the absolute
    // tempdir here would corrupt downstream walks (analyzeLocalState,
    // compareForAdoption, helpers.listVaultFiles) because they push
    // this back into adapter.list and end up with absolute paths that
    // isSyncable then rejects.
    return { path: "" };
  }

  // Mirrors Obsidian's vault.getFiles(): a flat list of every file
  // (TFile, never TFolder) under the vault, with `stat` pre-populated
  // from disk so callers can filter by mtime/size without doing their
  // own syscalls. Real Obsidian keeps an in-memory index updated by
  // its FS-watcher; the mock recomputes from disk each call.
  //
  // CRITICAL: production Obsidian does NOT index files under
  // <configDir>/ — getFiles() in a real vault skips the entire
  // .obsidian/ tree. We mirror that here so tests catch any sync2
  // code path that wrongly assumes getFiles() returns configDir
  // content. (Earlier the walk also descended into configDir, which
  // masked a real bug where findChanges silently skipped
  // .obsidian/.gitignore in production. The fix lives in
  // change-detector's walkConfigDir helper.)
  getFiles(): TFile[] {
    const out: TFile[] = [];
    const kindOf = this.indexKind();
    const walk = (relDir: string) => {
      const absDir = relDir === "" ? this.rootPath : path.join(this.rootPath, relDir);
      if (!existsSync(absDir)) return;
      const entries = require("fs").readdirSync(absDir, {
        withFileTypes: true,
      });
      for (const entry of entries as IndexEntry[]) {
        const childRel =
          relDir === "" ? entry.name : `${relDir}/${entry.name}`.replace(/\\/g, "/");
        // Skip configDir to match real Obsidian's index behaviour.
        if (childRel === this.configDir) continue;
        // Skip dot-names at ANY depth — production Obsidian's file
        // indexer omits every path with a dot segment (`Dl` in 1.13.4's
        // app.js walks the segments): <vault>/.gitignore, but also
        // `notes/.gitkeep` and `notes/.hidden/x.md`. The dot-space scan
        // (readRootGitignore + walkDotDir) is the production codepath
        // that picks the opted-in ones up; mirroring the gap here
        // ensures unit tests catch any code path that wrongly assumes
        // getFiles() returns dot-files. (Until GITKEEP step 1 only the
        // ROOT level was skipped.)
        if (entry.name.startsWith(".")) continue;
        const kind = kindOf(entry, childRel);
        if (kind === "file") {
          const fullPath = path.join(this.rootPath, childRel);
          const s = statSync(fullPath);
          const file = new TFile(childRel);
          file.stat = { ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size };
          file.name = entry.name;
          const dot = entry.name.lastIndexOf(".");
          file.basename = dot > 0 ? entry.name.slice(0, dot) : entry.name;
          file.extension = dot > 0 ? entry.name.slice(dot + 1) : "";
          out.push(file);
        } else if (kind === "folder") {
          walk(childRel);
        }
      }
    };
    walk("");
    return out;
  }

  // What Obsidian's index makes of one directory entry (read from its
  // 1.14.5 code, reconcileFileInternal → reconcileSymbolicLinkCreation): a
  // file or a folder is itself. A LINK, on the computer, is followed when
  // its target exists (a dead link is not indexed) and the target does not
  // overlap the vault or a folder link already followed — the same folder,
  // one inside it or one holding it (Obsidian compares the link's real path
  // with every watched folder's); a link into the vault is therefore not
  // indexed, a link to a file or folder outside it is, under the link's
  // name. Only a followed FOLDER link is watched, so only it joins the
  // list. On a phone the listing keeps only files and folders. One call per
  // walk: the followed folders are that walk's.
  private indexKind(): (entry: IndexEntry, rel: string) => "file" | "folder" | null {
    const fsSync = require("fs") as typeof import("fs");
    const desktop = getMockPlatform() === "desktop";
    let watched: string[] | null = null;
    return (entry, rel) => {
      if (entry.isFile()) return "file";
      if (entry.isDirectory()) return "folder";
      if (!desktop || !entry.isSymbolicLink()) return null;
      watched ??= [fsSync.realpathSync(this.rootPath)];
      const abs = path.join(this.rootPath, rel);
      let real: string;
      try {
        real = fsSync.realpathSync(abs);
      } catch {
        return null; // dead link
      }
      const overlaps = (w: string) => real === w || real.startsWith(w + path.sep) || w.startsWith(real + path.sep);
      if (watched.some(overlaps)) return null;
      const st = fsSync.statSync(abs);
      if (st.isFile()) return "file";
      if (!st.isDirectory()) return null;
      watched.push(real);
      return "folder";
    };
  }

  // Mirrors Obsidian's vault.getAllFolders(includeRoot = false): every
  // folder in the index — and the index holds no path with a dot segment
  // (1.13.4 `Dl`), so no `.obsidian/`, `.trash/` or `notes/.hidden/`.
  // Recomputed from disk on each call, like getFiles().
  getAllFolders(includeRoot = false): TFolder[] {
    const out: TFolder[] = includeRoot ? [new TFolder("/")] : [];
    const kindOf = this.indexKind();
    const walk = (relDir: string) => {
      const absDir = relDir === "" ? this.rootPath : path.join(this.rootPath, relDir);
      if (!existsSync(absDir)) return;
      const entries = require("fs").readdirSync(absDir, { withFileTypes: true });
      for (const entry of entries as IndexEntry[]) {
        if (entry.name.startsWith(".")) continue;
        const childRel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
        if (kindOf(entry, childRel) !== "folder") continue;
        out.push(new TFolder(childRel));
        walk(childRel);
      }
    };
    walk("");
    return out;
  }

  // Subscribe to vault events. ConflictWatcher relies on this for
  // its delete/modify/rename triggers — tests fire events
  // synchronously via the test helper `fireEvent` below.
  on(event: string, cb: (...args: unknown[]) => void): EventRef {
    const ref = { event, cb };
    this.listeners.push(ref);
    return ref;
  }

  off(_event: string, _cb: (...args: unknown[]) => void): void {
    // no-op — kept for legacy callers; offref is the modern API.
  }

  // Remove a previously-registered listener via its EventRef.
  // Mirrors Obsidian's vault.offref(ref). ConflictWatcher.stop()
  // calls this for every listener it registered.
  offref(ref: EventRef): void {
    const i = this.listeners.indexOf(ref as { event: string; cb: (...args: unknown[]) => void });
    if (i !== -1) this.listeners.splice(i, 1);
  }

  // Test-only helper: fire a vault event synchronously to every
  // registered listener for that event. Production Obsidian fires
  // these from native code; in tests we drive them manually.
  // Returns the number of listeners that received the event.
  fireEvent(event: string, ...args: unknown[]): number {
    let n = 0;
    // Snapshot to avoid mutation-during-iteration if a listener
    // unsubscribes itself in response.
    const snapshot = [...this.listeners];
    for (const ref of snapshot) {
      if (ref.event === event) {
        ref.cb(...args);
        n++;
      }
    }
    return n;
  }

  get adapter() {
    const enoent = (op: string, p: string) => Object.assign(new Error(`ENOENT: no such file or directory, ${op} '${p}'`), { code: "ENOENT" });
    return {
      // The vault's folder on disk, as Obsidian's adapters carry it (the
      // computer's lists folders itself from it: link-check.ts).
      basePath: this.rootPath,
      read: async (filePath: string) => {
        const fullPath = path.join(this.rootPath, filePath);
        return readFileSync(fullPath, "utf8");
      },

      write: async (filePath: string, data: string) => {
        const fullPath = path.join(this.rootPath, filePath);
        if (!existsSync(path.dirname(fullPath))) throw enoent("open", filePath);
        writeFileSync(fullPath, data);
      },

      // A standalone ArrayBuffer, exactly what Obsidian returns
      // (verified in obsidian-1.13.4.asar: desktop slices the Buffer's
      // backing store — `e.buffer.slice(e.byteOffset, e.byteOffset +
      // e.byteLength)`; mobile returns `Uint8Array(...).buffer` or
      // `fetch(...).arrayBuffer()`). This used to return the Node Buffer
      // itself — a Uint8Array VIEW, which cannot be TRANSFERRED to a
      // worker and hid how the real result behaves (COMMIT-PASS-PERF,
      // 2026-10-04).
      readBinary: async (filePath: string) => {
        const fullPath = path.join(this.rootPath, filePath);
        const b = readFileSync(fullPath);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },

      writeBinary: async (filePath: string, data: ArrayBuffer) => {
        const fullPath = path.join(this.rootPath, filePath);
        if (!existsSync(path.dirname(fullPath))) throw enoent("open", filePath);
        writeFileSync(fullPath, Buffer.from(data));
      },

      append: async (filePath: string, data: string) => {
        const fullPath = path.join(this.rootPath, filePath);
        if (!existsSync(path.dirname(fullPath))) throw enoent("open", filePath);
        appendFileSync(fullPath, data);
      },

      exists: async (filePath: string) => {
        const fullPath = path.join(this.rootPath, filePath);
        return existsSync(fullPath);
      },

      mkdir: async (dirPath: string) => {
        const fullPath = path.join(this.rootPath, dirPath);
        if (!existsSync(fullPath)) {
          mkdirSync(fullPath, { recursive: true });
        }
      },

      remove: async (filePath: string) => {
        const fullPath = path.join(this.rootPath, filePath);
        if (!existsSync(fullPath)) throw enoent("unlink", filePath);
        await fs.unlink(fullPath);
      },

      // Mirrors Obsidian's adapter.rename(oldPath, newPath) on BOTH
      // platforms: an existing `newPath` is refused with "Destination
      // file already exists!" (Obsidian's desktop adapter checks before
      // fs.rename; Capacitor refuses too). Code that replaces a file must
      // remove(newPath) first — or, for our own main.js on the computer,
      // use the system rename (plugin-update-bootloader.ts).
      rename: async (oldPath: string, newPath: string) => {
        const fromAbs = path.join(this.rootPath, oldPath);
        const toAbs = path.join(this.rootPath, newPath);
        if (existsSync(toAbs) && fromAbs.toLowerCase() !== toAbs.toLowerCase()) {
          throw new Error("Destination file already exists!");
        }
        await fs.rename(fromAbs, toAbs);
      },

      // Mirrors Obsidian's adapter.copy. Non-destructive to the
      // SOURCE — which is the whole reason the self-update swap uses
      // it for the backup step instead of a rename: a rename would
      // take the live file away and leave a window in which
      // `main.js` does not exist, and no code of ours can recover
      // from that (every recovery mechanism we have lives inside the
      // file being replaced).
      copy: async (src: string, dst: string) => {
        const fromAbs = path.join(this.rootPath, src);
        const toAbs = path.join(this.rootPath, dst);
        await fs.copyFile(fromAbs, toAbs, fsConstants.COPYFILE_EXCL);
      },

      // Mirrors Obsidian's adapter.rmdir(path, recursive): a missing
      // folder → ENOENT; on the computer fs.rm, which refuses a
      // non-recursive removal of a folder even when it is empty; on the
      // phone always recursive.
      rmdir: async (dirPath: string, recursive?: boolean) => {
        const fullPath = path.join(this.rootPath, dirPath);
        if (!existsSync(fullPath)) throw enoent("rm", dirPath);
        await fs.rm(fullPath, { recursive: currentPlatform === "mobile" ? true : !!recursive });
      },

      // Returns an object shaped like Obsidian's Stat. We populate the
      // fields GitignoreCache.fileChanged actually reads (mtime); the
      // others are mostly cosmetic.
      stat: async (filePath: string) => {
        const fullPath = path.join(this.rootPath, filePath);
        if (!existsSync(fullPath)) {
          return null;
        }
        const s = statSync(fullPath);
        return {
          type: s.isDirectory() ? "folder" : "file",
          ctime: s.ctimeMs,
          mtime: s.mtimeMs,
          size: s.size,
        };
      },

      list: async (dirPath: string) => {
        const fullPath = path.join(this.rootPath, dirPath);
        if (!existsSync(fullPath)) throw enoent("scandir", dirPath);

        const entries = await fs.readdir(fullPath, { withFileTypes: true });
        // Match Obsidian's behaviour: paths returned are relative to
        // vault root, with forward slashes regardless of OS.
        const join = (name: string) =>
          dirPath === "" || dirPath === "/"
            ? name
            : `${dirPath.replace(/\\/g, "/")}/${name}`.replace(/^\/+/, "");
        if (currentPlatform === "desktop") {
          // Obsidian 1.14.5's desktop adapter: readdir, then fs.stat of
          // each entry — which FOLLOWS a link, so a link to a folder is
          // listed as a folder and a link to a file as a file. No try
          // around the stat: a link whose target is gone (ENOENT) fails
          // the whole listing.
          const files: string[] = [];
          const folders: string[] = [];
          for (const entry of entries) {
            const s = await fs.stat(path.join(fullPath, entry.name));
            if (s.isFile()) files.push(join(entry.name));
            if (s.isDirectory()) folders.push(join(entry.name));
          }
          return { files, folders };
        }
        const files = entries
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.name));
        const folders = entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(entry.name));
        return { files, folders };
      },
    };
  }
}

// Mock Notice
//
// Tests can inspect `recordedNotices` to verify what messages the
// plugin showed. Useful because SyncManager.sync() catches errors and
// surfaces them only via Notice — without capturing, integration
// tests would silently treat failed syncs as successful.
// `duration` is the constructor's timeout (undefined for setMessage).
export const recordedNotices: {
  message: string;
  timestamp: number;
  duration?: number;
}[] = [];

export function clearRecordedNotices(): void {
  recordedNotices.length = 0;
}

export class Notice {
  // Obsidian's public noticeEl. Under happy-dom it is a real element on the
  // page, so a test can take it off — what a TAP on a notice does in Obsidian
  // (it hides the notice). Without a DOM it is absent.
  noticeEl?: HTMLElement;

  constructor(message: string, timeout?: number) {
    recordedNotices.push({ message, timestamp: Date.now(), duration: timeout });
    if (process.env.MOCK_OBSIDIAN_NOTICE_LOG === "1") {
      console.log(`NOTICE: ${message}`);
    }
    if (typeof document !== "undefined") {
      this.noticeEl = document.createElement("div");
      document.body.appendChild(this.noticeEl);
    }
  }

  setMessage(message: string): void {
    recordedNotices.push({ message, timestamp: Date.now() });
  }

  hide() {
    this.noticeEl?.remove();
  }
}

// Stub TAbstractFile / TFile / TFolder used by EventsListener's
// instanceof checks. Integration tests don't use real Obsidian events
// so these only need to be constructible classes.
export class TAbstractFile {
  path: string;
  constructor(p: string) {
    this.path = p;
  }
}

export interface FileStats {
  ctime: number;
  mtime: number;
  size: number;
}

export class TFile extends TAbstractFile {
  // Real Obsidian populates this from its FS index and keeps it in
  // memory — `stat` reads are O(1) without syscalls. The mock fills
  // these from a one-shot fs.statSync at the time getFiles() is
  // called, which is "close enough" for tests: production code that
  // filters by stat.mtime sees plausible values either way.
  stat: FileStats = { ctime: 0, mtime: 0, size: 0 };
  name = "";
  basename = "";
  extension = "";
}
export class TFolder extends TAbstractFile {}

// Plugin stub. main.ts extends the real one; integration tests don't
// instantiate it, but the file is imported transitively, so the symbol
// must exist at least as a class.
export class Plugin {
  app: unknown;
  registerEvent(_ref: EventRef): void {
    // no-op
  }
  registerInterval(_id: number): void {
    // no-op
  }
  addStatusBarItem(): HTMLElement {
    // jsdom is not loaded; return a thin stub.
    return { setText: () => {}, remove: () => {} } as unknown as HTMLElement;
  }
  addRibbonIcon(_icon: string, _title: string, _cb: () => void): HTMLElement {
    return { remove: () => {} } as unknown as HTMLElement;
  }
  addCommand(_cfg: unknown): void {
    // no-op
  }
  addSettingTab(_tab: unknown): void {
    // no-op
  }
  registerView(_type: string, _factory: unknown): void {
    // no-op
  }
}

// ItemView stub: the diff2 view classes (DiffPanelView / DiffEditorView /
// DiffHistoryView) extend it. Only needs to be a constructable base so those
// modules load under vitest; tests that actually exercise a view construct it
// explicitly. containerEl is created lazily so this is safe in the node env
// (no document) as well as happy-dom.
export class ItemView {
  app: unknown;
  leaf: unknown;
  containerEl: unknown;
  constructor(leaf?: unknown) {
    this.leaf = leaf;
    this.containerEl =
      typeof document !== "undefined"
        ? document.createElement("div")
        : { empty: () => {} };
  }
  registerEvent(_ref: EventRef): void {}
  registerInterval(_id: number): void {}
  addAction(_icon: string, _title: string, _cb: () => void): HTMLElement {
    return { remove: () => {} } as unknown as HTMLElement;
  }
  addChild<T>(child: T): T {
    return child;
  }
  getViewType(): string {
    return "";
  }
  getDisplayText(): string {
    return "";
  }
}

// Scope stub: a keymap scope records its registrations (key + handler) so
// tests can find and call them.
export class Scope {
  keys: Array<{ modifiers: unknown; key: string; func: (evt?: unknown) => unknown }> = [];
  constructor(public parent?: unknown) {}
  register(modifiers: unknown, key: string, func: (evt?: unknown) => unknown) {
    const k = { modifiers, key, func };
    this.keys.push(k);
    return k;
  }
  unregister(): void {}
}

// FileView stub: the log-file tab (log-file-view.ts) extends it.
export class FileView extends ItemView {
  file: TFile | null = null;
  allowNoFile = false;
  navigation = true;
}

// MarkdownView stub: writePreservingOpenViews does `view instanceof MarkdownView` +
// reads view.file?.path. Tests never construct one (no real workspace), so a bare
// constructable class with a `file` field is enough for the import + instanceof.
export class MarkdownView extends ItemView {
  file: TFile | null = null;
  getEphemeralState(): unknown {
    return null;
  }
}

// PluginSettingTab stub: the settings/tab.ts class extends it.
export class PluginSettingTab {
  app: unknown;
  containerEl: { empty: () => void };
  constructor(app: unknown, _plugin: unknown) {
    this.app = app;
    this.containerEl = { empty: () => {} };
  }
}

export class Setting {
  constructor(_containerEl: unknown) {}
  setName(_n: string) { return this; }
  setDesc(_d: string) { return this; }
  setHeading() { return this; }
  setDisabled(_b: boolean) { return this; }
  addText(_cb: (t: unknown) => void) { return this; }
  addToggle(_cb: (t: unknown) => void) { return this; }
  addDropdown(_cb: (t: unknown) => void) { return this; }
  addButton(_cb: (t: unknown) => void) { return this; }
}

export class Modal {
  app: unknown;
  contentEl: { empty: () => void };
  constructor(app: unknown) {
    this.app = app;
    this.contentEl = { empty: () => {} };
  }
  setTitle(_t: string) {}
  setContent(_c: string) {}
  open() {}
  close() {}
}

interface RequestUrlParam {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  contentType?: string;
  body?: string | ArrayBuffer;
  throw?: boolean;
}

// Fault injection for integration tests that need to simulate crashes
// or transient failures mid-sync. Tests install an injector that
// inspects every requestUrl call. Three return shapes:
//   - `null` — pass through to the real fetch
//   - an `Error` — throw instead of fetching (network drop, killed
//     mid-flight). C-series resume tests use this.
//   - a `FakeResponse` — short-circuit the request and return the
//     given status/body to the caller as if GitHub had responded.
//     Used by J-series to feed deterministic 429/5xx responses
//     into retryUntil's loop without actually rate-limiting our PAT.
//
// The injector is global because mock-obsidian itself is loaded
// once per vitest worker, but tests must always reset it in
// afterEach (helpers.installFaultInjector(null)) — otherwise a
// stale injector leaks into subsequent tests.
export interface FakeResponse {
  status: number;
  /** Response headers; defaults to empty. */
  headers?: Record<string, string>;
  /** Response body as a UTF-8 string. JSON-shaped bodies should be JSON.stringify'd. */
  body?: string;
}

export interface RequestFaultInjector {
  /**
   * Decide what to do with this request.
   * Return null to pass through, an Error to throw, or a FakeResponse
   * to short-circuit with a synthesized HTTP response. callIndex is
   * monotonically increasing across the lifetime of the injector
   * (1-based).
   */
  intercept(
    url: string,
    method: string,
    callIndex: number,
  ): Error | FakeResponse | null;
}

let activeInjector: RequestFaultInjector | null = null;
let interceptorCallIndex = 0;

export function installRequestFaultInjector(
  injector: RequestFaultInjector | null,
): void {
  activeInjector = injector;
  interceptorCallIndex = 0;
}

export async function requestUrl(options: RequestUrlParam) {
  // Fault injection hook — runs BEFORE the real fetch so tests can
  // simulate "Obsidian killed mid-sync" or transient HTTP failures
  // without burning API quota. Three branches mirror the injector
  // contract: pass-through (null), throw (Error), or short-circuit
  // with a fake HTTP response.
  if (activeInjector) {
    interceptorCallIndex += 1;
    const decision = activeInjector.intercept(
      options.url,
      options.method || "GET",
      interceptorCallIndex,
    );
    if (decision instanceof Error) throw decision;
    if (decision !== null && decision !== undefined) {
      const fake = decision;
      const bodyStr = fake.body ?? "";
      const buffer = new TextEncoder().encode(bodyStr).buffer;
      let json: unknown = undefined;
      try {
        json = bodyStr ? JSON.parse(bodyStr) : undefined;
      } catch {
        // not JSON, leave undefined
      }
      return {
        status: fake.status,
        headers: fake.headers ?? {},
        arrayBuffer: buffer,
        text: bodyStr,
        json,
      };
    }
  }

  // Mirror Obsidian's requestUrl behaviour: when there's a body and
  // the caller didn't set Content-Type, default to application/json.
  // Without this default, GitHub PUT /contents/{path} returns 404 on
  // bare repos because it can't parse the body to find the `branch`
  // parameter that tells it which branch to create.
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (
    options.body !== undefined &&
    !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")
  ) {
    headers["Content-Type"] = options.contentType || "application/json";
  }

  const response = await fetch(options.url, {
    method: options.method || "GET",
    headers,
    body: options.body,
  });

  // Always read body into both buffer + text + json (best-effort) so
  // callers can pick whichever shape they need without re-issuing the
  // request. Mirrors Obsidian's requestUrl behaviour.
  const buffer = await response.arrayBuffer();
  const decoder = new TextDecoder("utf-8");
  const text = decoder.decode(buffer);
  let json: unknown = undefined;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON, leave undefined
  }

  const responseHeaders: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    responseHeaders[k] = v;
  });

  return {
    status: response.status,
    headers: responseHeaders,
    arrayBuffer: buffer,
    text,
    json,
  };
}

// Mock utility functions
// Obsidian draws a Lucide icon into the element; tests only need the call
// not to fail.
export function setIcon(_el: unknown, _icon: string): void {}
// Registers a custom SVG icon in Obsidian; nothing to draw in tests.
export function addIcon(_id: string, _svg: string): void {}
// Obsidian's setTooltip puts the text in aria-label (its tooltip reads it).
export function setTooltip(el: HTMLElement, text: string): void {
  el.setAttribute?.("aria-label", text);
}

export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  return Buffer.from(buffer).toString("base64");
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  return Buffer.from(base64, "base64");
}

// Event ref shape for vault.on() — kept intentionally loose so we can
// pass it back in unregister calls without type friction.
export type EventRef = { event: string; cb: (...args: unknown[]) => void };

// Workspace / WorkspaceLeaf stubs — main.ts imports them, but they
// aren't used in integration paths.
export class WorkspaceLeaf {
  view: unknown;
}

export class App {
  vault: Vault;
  workspace: unknown;
  constructor(vault: Vault) {
    this.vault = vault;
    this.workspace = {
      getLeavesOfType: () => [],
      getLeaf: () => new WorkspaceLeaf(),
      revealLeaf: () => {},
      onLayoutReady: (_cb: () => void) => {},
      on: () => ({} as EventRef),
    };
  }
}
