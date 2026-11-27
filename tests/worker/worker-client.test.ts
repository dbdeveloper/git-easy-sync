// Authored and tested by Claude Code under the attentive guidance of
// Vladyslav Kozlovskyy <dbdevelop@gmail.com>, 2026.
// AGPL-3.0 — see LICENSE.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { CancelSignal } from "../../src/cancel-signal";
import { MergeTimeoutError } from "../../src/errors";
import { mergeText as realMergeText } from "../../src/sync2/three-way-merge";
import { CancelledError } from "../../src/errors";
import WorkerClient, {
  computeCpuPoolSize,
} from "../../src/worker/worker-client";
import type {
  WorkerRequest,
  WorkerResponse,
} from "../../src/worker/types";

// Node doesn't have the Web Worker API. These tests simulate it with
// a hand-rolled `FakeWorker` that mirrors the postMessage / message
// event contract closely enough for WorkerClient's purposes — plus
// a `__deliverRequest` hook so a test can choose what reply to send
// for each incoming message. Each FakeWorker has its own message
// handler list, so a pool of them models the orchestra correctly.

class FakeWorker {
  static instances: FakeWorker[] = [];
  static replyMode:
    | "echo"
    | "pong"
    | "error"
    | "noop"
    | "swap-id"
    | "drop"
    | "merge" = "pong";

  url: string;
  terminated = false;
  private listeners: Array<(e: MessageEvent) => void> = [];

  constructor(url: string) {
    this.url = url;
    FakeWorker.instances.push(this);
  }

  addEventListener(_type: "message", h: (e: MessageEvent) => void): void {
    this.listeners.push(h);
  }

  removeEventListener(_type: "message", h: (e: MessageEvent) => void): void {
    this.listeners = this.listeners.filter((x) => x !== h);
  }

  postMessage(msg: WorkerRequest): void {
    // Simulate worker behaviour according to the static replyMode.
    // Use queueMicrotask so the reply is asynchronous like a real
    // Worker (the client's dispatch must work even when the reply
    // doesn't arrive synchronously).
    queueMicrotask(() => {
      if (this.terminated) return;
      let reply: WorkerResponse | null = null;
      switch (FakeWorker.replyMode) {
        case "pong":
          reply = { id: msg.id, ok: true, result: "pong" };
          break;
        case "echo":
          reply = {
            id: msg.id,
            ok: true,
            result: (msg as Extract<WorkerRequest, { op: "echo" }>).payload,
          };
          break;
        case "error":
          reply = { id: msg.id, ok: false, error: "fake-error" };
          break;
        case "swap-id":
          reply = { id: "wrong-id", ok: true, result: "stray" };
          break;
        case "merge": {
          // A worker that really merges — what cpu-worker.ts does.
          const m = msg as Extract<WorkerRequest, { op: "merge-text" }>;
          reply = { id: msg.id, ok: true, result: realMergeText(m.ours, m.base, m.theirs) };
          break;
        }
        case "drop":
        case "noop":
          // Don't reply at all.
          return;
      }
      if (reply === null) return;
      const event = { data: reply } as MessageEvent;
      for (const l of this.listeners) l(event);
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

// URL.createObjectURL stand-in. Node 18+ doesn't expose it as a
// browser-style API on URL, so set up a stub that returns a fake
// URL and supports revoke. The WorkerClient uses these only to feed
// into FakeWorker which doesn't actually parse the URL.
class StubBlob {
  parts: BlobPart[];
  type: string;
  constructor(parts: BlobPart[], opts?: { type?: string }) {
    this.parts = parts;
    this.type = opts?.type ?? "";
  }
}
const createdUrls: string[] = [];
const revokedUrls: string[] = [];
let urlCounter = 0;

function setupGlobals(): void {
  (globalThis as { Blob: typeof Blob }).Blob =
    StubBlob as unknown as typeof Blob;
  (globalThis as { URL: typeof URL }).URL = {
    ...URL,
    createObjectURL: ((_blob: Blob) => {
      const u = `blob:fake/${++urlCounter}`;
      createdUrls.push(u);
      return u;
    }) as typeof URL.createObjectURL,
    revokeObjectURL: ((url: string) => {
      revokedUrls.push(url);
    }) as typeof URL.revokeObjectURL,
  } as typeof URL;
}

function resetGlobals(): void {
  FakeWorker.instances = [];
  FakeWorker.replyMode = "pong";
  createdUrls.length = 0;
  revokedUrls.length = 0;
  urlCounter = 0;
}

const FAKE_CPU = "self.addEventListener('message', () => {});";
const FAKE_NETWORK = "self.addEventListener('message', () => {});";

describe("computeCpuPoolSize", () => {
  it("returns 2 when hardware concurrency is undefined", () => {
    expect(computeCpuPoolSize(undefined)).toBe(2);
  });
  it("returns 2 when hardware concurrency is 1 (single-core phone)", () => {
    expect(computeCpuPoolSize(1)).toBe(2);
  });
  it("returns 2 when hardware concurrency is 3 (subtract one)", () => {
    expect(computeCpuPoolSize(3)).toBe(2);
  });
  it("returns 3 when hardware concurrency is 4", () => {
    expect(computeCpuPoolSize(4)).toBe(3);
  });
  it("caps at 4 even with 16 cores", () => {
    expect(computeCpuPoolSize(16)).toBe(4);
  });
});

describe("WorkerClient — orchestra pool", () => {
  beforeEach(() => {
    setupGlobals();
    resetGlobals();
  });

  afterEach(() => {
    resetGlobals();
  });

  it("constructs CPU pool sized to hardwareConcurrency rule", () => {
    const client = new WorkerClient({
      hardwareConcurrency: 8,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    expect(client.cpuPoolSize).toBe(4);
    // One network worker on top of the pool.
    expect(FakeWorker.instances.length).toBe(5);
    expect(client.isFallback).toBe(false);
    client.terminate();
  });

  it("falls back to main-thread mode when Worker constructor is missing", () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: undefined as unknown as typeof Worker,
    });
    expect(client.isFallback).toBe(true);
    expect(FakeWorker.instances.length).toBe(0);
  });

  it("falls back to main-thread mode when worker source is empty", () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    expect(client.isFallback).toBe(true);
  });

  it("falls back to main-thread when Worker constructor throws", () => {
    class ThrowingWorker {
      constructor() {
        throw new Error("nope");
      }
    }
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: ThrowingWorker as unknown as typeof Worker,
    });
    expect(client.isFallback).toBe(true);
  });

  it("revokes all Blob URLs after terminate()", () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    expect(createdUrls.length).toBe(2); // one cpu + one network blob
    client.terminate();
    expect(revokedUrls.length).toBe(2);
    expect(revokedUrls.sort()).toEqual(createdUrls.sort());
  });
});

describe("WorkerClient — dispatch round-trip", () => {
  beforeEach(() => {
    setupGlobals();
    resetGlobals();
  });

  afterEach(() => {
    resetGlobals();
  });

  it("resolves ping with pong from a CPU worker", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const result = await client.dispatch<string>({
      id: client.newRequestId(),
      op: "ping",
    });
    expect(result).toBe("pong");
    client.terminate();
  });

  it("echoes a payload via the echo op", async () => {
    FakeWorker.replyMode = "echo";
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const out = await client.dispatch<{ x: number }>({
      id: client.newRequestId(),
      op: "echo",
      payload: { x: 42 },
    });
    expect(out).toEqual({ x: 42 });
    client.terminate();
  });

  it("rejects when the worker replies with ok: false", async () => {
    FakeWorker.replyMode = "error";
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    await expect(
      client.dispatch({ id: client.newRequestId(), op: "ping" }),
    ).rejects.toThrow("fake-error");
    client.terminate();
  });

  it("multiplexes 10 concurrent pings — every promise resolves", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const pongs = await Promise.all(
      Array.from({ length: 10 }, () =>
        client.dispatch<string>({
          id: client.newRequestId(),
          op: "ping",
        }),
      ),
    );
    expect(pongs).toHaveLength(10);
    expect(new Set(pongs)).toEqual(new Set(["pong"]));
    client.terminate();
  });

  it("ignores replies with unknown request IDs (drops silently)", async () => {
    FakeWorker.replyMode = "swap-id";
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    // Race the dispatch against a short timeout; we expect it to
    // STILL be pending (no resolver hit) because the worker
    // returned a reply with a non-matching id.
    const dispatched = client.dispatch({
      id: client.newRequestId(),
      op: "ping",
    });
    const flagged = Promise.race([
      dispatched.then(() => "resolved"),
      new Promise((r) => setTimeout(() => r("still-pending"), 30)),
    ]);
    expect(await flagged).toBe("still-pending");
    client.terminate();
  });

  it("rejects pending promises when terminate() runs mid-flight", async () => {
    FakeWorker.replyMode = "drop";
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const dispatched = client.dispatch({
      id: client.newRequestId(),
      op: "ping",
    });
    client.terminate();
    await expect(dispatched).rejects.toThrow("WorkerClient terminated");
  });

  it("fallback mode handles ping via main-thread handler", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    expect(client.isFallback).toBe(true);
    const out = await client.dispatch<string>({
      id: client.newRequestId(),
      op: "ping",
    });
    expect(out).toBe("pong-main-fallback");
  });

  it("fallback mode echoes payload via main-thread handler", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const out = await client.dispatch<{ s: string }>({
      id: client.newRequestId(),
      op: "echo",
      payload: { s: "hi" },
    });
    expect(out).toEqual({ s: "hi" });
  });
});

// ────────────────────────────────────────────────────────────────
// Stage 4 — typed convenience wrappers for the CPU ops. Tests use
// the same fallback path (no real Worker) so the math is verified
// without depending on a browser environment. Production Stage 4
// behaviour where the work actually runs in a Worker is exercised
// by the integration suite (Stage 4 follow-up commits).
// ────────────────────────────────────────────────────────────────

describe("WorkerClient.decodeBase64", () => {
  beforeEach(() => {
    setupGlobals();
    resetGlobals();
  });

  it("small payloads run inline (below worker threshold)", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    // "Hello, World!" → base64
    const buf = await client.decodeBase64("SGVsbG8sIFdvcmxkIQ==");
    expect(new TextDecoder().decode(buf)).toBe("Hello, World!");
    client.terminate();
  });

  it("strips MIME-style whitespace (\\n every 60 chars) before atob", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    // GitHub Blobs API returns base64 with newlines inserted
    // every 60 chars. Newlines must be stripped before atob —
    // atob doesn't accept whitespace per spec.
    // "Hello, World!" → SGVsbG8sIFdvcmxkIQ==
    // Insert \n between groups of base64 chars (the strip+decode
    // produces the original string).
    const wrapped = "SGVsbG8s\nIFdvcmxk\nIQ==";
    const buf = await client.decodeBase64(wrapped);
    expect(new TextDecoder().decode(buf)).toBe("Hello, World!");
    client.terminate();
  });

  it("fallback mode uses same atob path", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const buf = await client.decodeBase64("aGVsbG8=");
    expect(new TextDecoder().decode(buf)).toBe("hello");
  });
});

describe("WorkerClient.computeGitBlobSHA", () => {
  beforeEach(() => {
    setupGlobals();
    resetGlobals();
  });

  it("matches the known SHA for an empty blob", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    // `git hash-object /dev/null` = e69de29bb2d1d6434b8b29ae775ad8c2e48c5391
    const sha = await client.computeGitBlobSHA(new Uint8Array(0).buffer);
    expect(sha).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    client.terminate();
  });

  it("matches the known SHA for a single 'a' byte", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    // `printf 'a' | git hash-object --stdin`
    //   = 2e65efe2a145dda7ee51d1741299f848e5bf752e
    const a = new TextEncoder().encode("a");
    const sha = await client.computeGitBlobSHA(a.buffer);
    expect(sha).toBe("2e65efe2a145dda7ee51d1741299f848e5bf752e");
    client.terminate();
  });

  it("worker and main-thread fallback produce the same SHA byte-exact", async () => {
    const workerClient = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const fallbackClient = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const bytes = new TextEncoder().encode(
      "The quick brown fox jumps over the lazy dog",
    ).buffer;
    // Note: below threshold, so both go through fallback path —
    // but the invariant we care about is the algorithm matches.
    // Above threshold one would go through worker dispatch; the
    // result must remain identical.
    const a = await workerClient.computeGitBlobSHA(bytes);
    const b = await fallbackClient.computeGitBlobSHA(bytes);
    expect(a).toBe(b);
    workerClient.terminate();
    fallbackClient.terminate();
  });
});

describe("WorkerClient.mergeText", () => {
  beforeEach(() => {
    setupGlobals();
    resetGlobals();
    // Since DIFF3-MYERS step C every merge goes to a worker, small ones
    // too: the fake worker really merges.
    FakeWorker.replyMode = "merge";
  });

  it("clean merge of non-overlapping edits", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    // 5-line base with "middle" separator between the two edit
    // zones so node-diff3 treats them as separate hunks (same
    // pattern as sync2-manager.test.ts's clean-merge tests).
    const base = "header\nalpha\nmiddle\noriginal\nfooter";
    const ours = "header\nALPHA-OURS\nmiddle\noriginal\nfooter";
    const theirs = "header\nalpha\nmiddle\nORIGINAL-THEIRS\nfooter";
    const result = await client.mergeText(ours, base, theirs);
    expect(result.kind).toBe("clean");
    if (result.kind === "clean") {
      expect(result.content).toContain("ALPHA-OURS");
      expect(result.content).toContain("ORIGINAL-THEIRS");
    }
    client.terminate();
  });

  it("conflict on overlapping edits emits markers", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    // Both sides change the same line — diff3 must report a
    // conflict.
    const base = "header\nbeta\nfooter";
    const ours = "header\nBETA-OURS\nfooter";
    const theirs = "header\nBETA-THEIRS\nfooter";
    const result = await client.mergeText(ours, base, theirs);
    expect(result.kind).toBe("conflict");
    if (result.kind === "conflict") {
      expect(result.conflictMarkedContent).toContain("BETA-OURS");
      expect(result.conflictMarkedContent).toContain("BETA-THEIRS");
    }
    client.terminate();
  });

  it("CRLF inputs preserve CRLF in clean-merge output", async () => {
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const base = "header\r\nalpha\r\nmiddle\r\noriginal\r\nfooter";
    const ours = "header\r\nALPHA-OURS\r\nmiddle\r\noriginal\r\nfooter";
    const theirs = "header\r\nalpha\r\nmiddle\r\nORIGINAL-THEIRS\r\nfooter";
    const result = await client.mergeText(ours, base, theirs);
    expect(result.kind).toBe("clean");
    if (result.kind === "clean") {
      expect(result.content.includes("\r\n")).toBe(true);
    }
    client.terminate();
  });

  it("worker and fallback paths produce identical results", async () => {
    // One merges in a (fake, really merging) worker, the other inline in
    // fallback mode — both run the same mergeText.
    const workerClient = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const fallbackClient = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    const base = "x\ny\nz";
    const ours = "x\nY-OURS\nz";
    const theirs = "x\ny\nZ-THEIRS";
    const a = await workerClient.mergeText(ours, base, theirs);
    const b = await fallbackClient.mergeText(ours, base, theirs);
    expect(a).toEqual(b);
    workerClient.terminate();
    fallbackClient.terminate();
  });
});

describe("WorkerClient.httpRequest", () => {
  beforeEach(() => {
    setupGlobals();
    resetGlobals();
  });

  afterEach(() => {
    resetGlobals();
  });

  it("fallback path uses globalThis.fetch + parses JSON body", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push({ url: input.toString(), init });
      return new Response(JSON.stringify({ ok: true, n: 7 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    try {
      const out = await client.httpRequest({
        url: "https://api.example.com/x",
        method: "GET",
        headers: { Authorization: "Bearer t" },
      });
      expect(out.status).toBe(200);
      expect(out.json).toEqual({ ok: true, n: 7 });
      expect(out.text).toContain("\"n\":7");
      expect(out.headers["content-type"]).toBe("application/json");
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("https://api.example.com/x");
      expect(
        (calls[0].init?.headers as Record<string, string>)?.Authorization,
      ).toBe("Bearer t");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("returns json: null when response is not JSON-parseable", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("not-json-content", { status: 200 })) as typeof fetch;
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    try {
      const out = await client.httpRequest({
        url: "https://api.example.com/y",
      });
      expect(out.status).toBe(200);
      expect(out.text).toBe("not-json-content");
      expect(out.json).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("forwards POST body to fetch", async () => {
    let captured: RequestInit | undefined;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      captured = init;
      return new Response("{}", { status: 201 });
    }) as typeof fetch;
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    try {
      const out = await client.httpRequest({
        url: "https://api.example.com/z",
        method: "POST",
        body: '{"hello":"world"}',
      });
      expect(out.status).toBe(201);
      expect(captured?.method).toBe("POST");
      expect(captured?.body).toBe('{"hello":"world"}');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// Owner, 2026-10-11: "Cancel sync" could not stop a 127 MB upload — the
// request in flight had no way to be interrupted, so cancel waited for it
// (47 s, six times over). With a CancelSignal the in-flight request is
// aborted at once, and no new request starts until the next sync resets it.
describe("WorkerClient + CancelSignal — a request in flight stops at once", () => {
  it("fallback mode (main-thread fetch): cancel aborts the fetch and rejects with CancelledError", async () => {
    const signal = new CancelSignal();
    const client = new WorkerClient({ workerCtor: undefined as unknown as typeof Worker, cancelSignal: signal });
    expect(client.isFallback).toBe(true);
    const origFetch = globalThis.fetch;
    let aborted = false;
    globalThis.fetch = ((_u: string, init?: RequestInit) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          rej(new DOMException("aborted", "AbortError"));
        });
      })) as typeof fetch;
    try {
      const t0 = Date.now();
      const p = client.httpRequest({ url: "https://api.github.com/x", method: "POST", body: "big" });
      setTimeout(() => signal.cancel(), 20);
      await expect(p).rejects.toBeInstanceOf(CancelledError);
      expect(aborted).toBe(true);
      expect(Date.now() - t0).toBeLessThan(1000);
      // While cancelled, a new request does not even start…
      await expect(client.httpRequest({ url: "https://api.github.com/y" })).rejects.toBeInstanceOf(CancelledError);
      // …and the next sync (reset) can make requests again.
      signal.reset();
      globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
      expect((await client.httpRequest({ url: "https://api.github.com/z" })).status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("worker mode: cancel posts an http-abort for the request in flight and rejects at once", async () => {
    const signal = new CancelSignal();
    FakeWorker.instances = [];
    FakeWorker.replyMode = "drop"; // the upload never answers on its own
    const posted: WorkerRequest[] = [];
    class RecordingWorker extends FakeWorker {
      postMessage(msg: WorkerRequest): void {
        posted.push(msg);
        super.postMessage(msg);
      }
    }
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: RecordingWorker as unknown as typeof Worker,
      cancelSignal: signal,
    });
    const p = client.httpRequest({ url: "https://api.github.com/x", method: "POST", body: "big" });
    const sent = posted.find((m) => m.op === "http-request")!;
    signal.cancel();
    await expect(p).rejects.toBeInstanceOf(CancelledError);
    expect(posted.some((m) => m.op === "http-abort" && (m as { target: string }).target === sent.id)).toBe(true);
    client.terminate();
  });

  // Field 2026-10-30: a 3-way merge of a 2 MB note ran on in a CPU worker
  // and "Cancel sync" waited for it — only HTTP requests listened to the
  // signal. A pure computation cannot be told to stop, so the worker that
  // runs it is terminated and a fresh one takes its place in the pool.
  // Any merge goes to a worker now (DIFF3-MYERS step C), however small.
  const big = "x\n";
  const cpuClient = (signal: CancelSignal) =>
    new WorkerClient({
      hardwareConcurrency: 4, // pool of 3
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
      cancelSignal: signal,
    });

  it("🔑 cancel stops a CPU job in flight: rejected at once, its worker terminated and replaced", async () => {
    const signal = new CancelSignal();
    FakeWorker.instances = [];
    FakeWorker.replyMode = "drop"; // the merge never answers on its own
    const client = cpuClient(signal);
    const before = FakeWorker.instances.length; // 3 cpu + 1 network
    const p = client.mergeText(big, big, big);
    signal.cancel();
    await expect(p).rejects.toBeInstanceOf(CancelledError);
    const dead = FakeWorker.instances.filter((w) => w.terminated);
    expect(dead).toHaveLength(1); // only the worker that ran it
    expect(FakeWorker.instances.length).toBe(before + 1); // a replacement
    expect(client.cpuPoolSize).toBe(3);
    client.terminate();
  });

  it("🔑 every CPU kind is covered: hash, sha, base64 decode", async () => {
    for (const call of [
      (c: WorkerClient) => c.hashGitBlob(new ArrayBuffer(WorkerClient.SHA_WORKER_THRESHOLD + 1)),
      (c: WorkerClient) => c.computeGitBlobSHA(new ArrayBuffer(WorkerClient.SHA_WORKER_THRESHOLD + 1)),
      (c: WorkerClient) => c.decodeBase64("A".repeat(WorkerClient.BASE64_WORKER_THRESHOLD + 4)),
    ]) {
      const signal = new CancelSignal();
      FakeWorker.instances = [];
      FakeWorker.replyMode = "drop";
      const client = cpuClient(signal);
      const p = call(client);
      signal.cancel();
      await expect(p).rejects.toBeInstanceOf(CancelledError);
      client.terminate();
    }
  });

  it("after a cancel the pool keeps working — the next job runs on a live worker", async () => {
    const signal = new CancelSignal();
    FakeWorker.instances = [];
    FakeWorker.replyMode = "drop";
    const client = cpuClient(signal);
    const p = client.mergeText(big, big, big);
    signal.cancel();
    await expect(p).rejects.toBeInstanceOf(CancelledError);
    signal.reset();
    FakeWorker.replyMode = "pong";
    await expect(client.computeGitBlobSHA(new ArrayBuffer(WorkerClient.SHA_WORKER_THRESHOLD + 1))).resolves.toBe("pong");
    client.terminate();
  });

  it("a CPU job started AFTER a cancel (UI hashing a file) is not refused — only jobs in flight are stopped", async () => {
    const signal = new CancelSignal();
    FakeWorker.instances = [];
    FakeWorker.replyMode = "pong";
    const client = cpuClient(signal);
    signal.cancel();
    await expect(client.computeGitBlobSHA(new ArrayBuffer(WorkerClient.SHA_WORKER_THRESHOLD + 1))).resolves.toBe("pong");
    client.terminate();
  });
});

// docs/tasks/DIFF3-MYERS.md B2: ONE merge for every path. The main-thread
// fallback kept its own copy of node-diff3 with the OLD end-of-line rule
// ("CRLF if any input has CRLF"), fixed elsewhere on 2026-08-28: a CRLF
// remote turned a local LF note into CRLF. It now runs mergeText itself —
// Myers, and the local file's own line endings.
describe("WorkerClient fallback merge = mergeText", () => {
  it("🔑 an LF local file stays LF when the remote side is CRLF", async () => {
    const client = new WorkerClient({ workerCtor: undefined as unknown as typeof Worker });
    expect(client.isFallback).toBe(true);
    // Edits one unchanged line apart (adjacent lines would conflict).
    const base = "a\nb\nc\nd\ne\n";
    const ours = "a\nB\nc\nd\ne\n";
    const theirs = "a\r\nb\r\nc\r\nD\r\ne\r\n";
    const r = await client.mergeText(ours, base, theirs);
    expect(r).toEqual({ kind: "clean", content: "a\nB\nc\nD\ne\n" });
  });

  it("a big blank-heavy note merges at once (Myers, not node-diff3)", async () => {
    const client = new WorkerClient({ workerCtor: undefined as unknown as typeof Worker });
    const lines = Array.from({ length: 4000 }, (_, i) => (i % 2 === 0 ? "" : `paragraph ${i}`));
    const ours = [...lines];
    const theirs = [...lines];
    ours[3] = "OURS";
    theirs[3995] = "THEIRS";
    const t0 = performance.now();
    const r = await client.mergeText(ours.join("\n"), lines.join("\n"), theirs.join("\n"));
    expect(r.kind).toBe("clean");
    expect(performance.now() - t0).toBeLessThan(2000); // node-diff3: ~40 s
  });
});

// docs/tasks/DIFF3-MYERS.md step C (owner, 2026-10-30): every merge runs
// in a CPU worker — so Obsidian never freezes and Cancel / the time limit
// always apply — and a merge that runs past one minute stops: its worker
// is terminated and replaced, the merge rejects with MergeTimeoutError,
// which the engine turns into a manual conflict.
describe("WorkerClient merge — always in a worker, never longer than the limit", () => {
  it("🔑 a SMALL merge goes to a worker too (no main-thread merge any more)", async () => {
    FakeWorker.instances = [];
    FakeWorker.replyMode = "echo";
    const posted: WorkerRequest[] = [];
    class RecordingWorker extends FakeWorker {
      postMessage(msg: WorkerRequest): void {
        posted.push(msg);
        super.postMessage(msg);
      }
    }
    const client = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: RecordingWorker as unknown as typeof Worker,
    });
    void client.mergeText("a\n", "a\n", "b\n").catch(() => {});
    await Promise.resolve();
    expect(posted.some((m) => m.op === "merge-text")).toBe(true);
    client.terminate();
  });

  it("🔑 past the limit: MergeTimeoutError, its worker terminated and replaced", async () => {
    vi.useFakeTimers();
    try {
      FakeWorker.instances = [];
      FakeWorker.replyMode = "drop"; // a merge that never ends
      const client = new WorkerClient({
        hardwareConcurrency: 4,
        cpuWorkerSource: FAKE_CPU,
        networkWorkerSource: FAKE_NETWORK,
        workerCtor: FakeWorker as unknown as typeof Worker,
        mergeTimeoutMs: 60_000,
      });
      const before = FakeWorker.instances.length;
      const p = client.mergeText("a\n", "a\n", "b\n");
      const caught = p.catch((e) => e);
      vi.advanceTimersByTime(59_000);
      expect(FakeWorker.instances.filter((w) => w.terminated)).toHaveLength(0);
      vi.advanceTimersByTime(2_000);
      expect(await caught).toBeInstanceOf(MergeTimeoutError);
      expect(FakeWorker.instances.filter((w) => w.terminated)).toHaveLength(1);
      expect(FakeWorker.instances.length).toBe(before + 1);
      expect(client.cpuPoolSize).toBe(3);
      client.terminate();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a merge that answers in time is not touched by the limit", async () => {
    vi.useFakeTimers();
    try {
      FakeWorker.instances = [];
      FakeWorker.replyMode = "pong";
      const client = new WorkerClient({
        hardwareConcurrency: 4,
        cpuWorkerSource: FAKE_CPU,
        networkWorkerSource: FAKE_NETWORK,
        workerCtor: FakeWorker as unknown as typeof Worker,
        mergeTimeoutMs: 60_000,
      });
      await expect(client.mergeText("a\n", "a\n", "b\n")).resolves.toBe("pong");
      vi.advanceTimersByTime(120_000);
      expect(FakeWorker.instances.filter((w) => w.terminated)).toHaveLength(0);
      client.terminate();
    } finally {
      vi.useRealTimers();
    }
  });
});

// DIFF-EDITOR-V2.md §2.1.1 (owner, 2026-10-30): the diff editor's line
// comparison runs in a CPU worker — Obsidian stays alive and the loading
// spinner turns — within three minutes (owner, 2026-10-31); closing the tab
// stops it at once.
describe("WorkerClient diffLines — the diff editor's comparison, off the main thread", () => {
  function client(extra?: { diffTimeoutMs?: number }) {
    return new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: FakeWorker as unknown as typeof Worker,
      ...extra,
    });
  }

  it("🔑 posts a diff-lines job carrying the three-minute budget", async () => {
    FakeWorker.instances = [];
    FakeWorker.replyMode = "drop";
    const posted: WorkerRequest[] = [];
    class RecordingWorker extends FakeWorker {
      postMessage(msg: WorkerRequest): void {
        posted.push(msg);
        super.postMessage(msg);
      }
    }
    const c = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: FAKE_CPU,
      networkWorkerSource: FAKE_NETWORK,
      workerCtor: RecordingWorker as unknown as typeof Worker,
    });
    void c.diffLines("a\n", "b\n").catch(() => {});
    await Promise.resolve();
    const job = posted.find((m) => m.op === "diff-lines") as Extract<WorkerRequest, { op: "diff-lines" }> | undefined;
    expect(job).toBeDefined();
    expect(job!.timeout).toBe(180_000);
    c.terminate();
  });

  it("🔑 closing the tab (abort) stops the job at once: CancelledError, worker replaced", async () => {
    FakeWorker.instances = [];
    FakeWorker.replyMode = "drop"; // a comparison that never ends
    const c = client();
    const before = FakeWorker.instances.length;
    const abort = new AbortController();
    const caught = c.diffLines("a\n", "b\n", abort.signal).catch((e) => e);
    await Promise.resolve();
    abort.abort();
    expect(await caught).toBeInstanceOf(CancelledError);
    expect(FakeWorker.instances.filter((w) => w.terminated)).toHaveLength(1);
    expect(FakeWorker.instances.length).toBe(before + 1);
    expect(c.cpuPoolSize).toBe(3);
    c.terminate();
  });

  it("an already-aborted signal never posts the job", async () => {
    FakeWorker.instances = [];
    FakeWorker.replyMode = "drop";
    const c = client();
    const abort = new AbortController();
    abort.abort();
    await expect(c.diffLines("a\n", "b\n", abort.signal)).rejects.toBeInstanceOf(CancelledError);
    expect(FakeWorker.instances.filter((w) => w.terminated)).toHaveLength(0);
    c.terminate();
  });

  it("🔑 a worker silent past the budget: stopped and replaced, the answer is 'gave up' (null)", async () => {
    vi.useFakeTimers();
    try {
      FakeWorker.instances = [];
      FakeWorker.replyMode = "drop";
      const c = client({ diffTimeoutMs: 60_000 });
      const p = c.diffLines("a\n", "b\n");
      vi.advanceTimersByTime(60_000);
      expect(FakeWorker.instances.filter((w) => w.terminated)).toHaveLength(0);
      vi.advanceTimersByTime(6_000);
      await expect(p).resolves.toBeNull();
      expect(FakeWorker.instances.filter((w) => w.terminated)).toHaveLength(1);
      expect(c.cpuPoolSize).toBe(3);
      c.terminate();
    } finally {
      vi.useRealTimers();
    }
  });

  it("without workers (fallback) it compares inline", async () => {
    const c = new WorkerClient({
      hardwareConcurrency: 4,
      cpuWorkerSource: "",
      networkWorkerSource: "",
      workerCtor: FakeWorker as unknown as typeof Worker,
    });
    expect(c.isFallback).toBe(true);
    const parts = await c.diffLines("a\nb\n", "a\nc\n");
    expect(parts?.map((p) => [p.added ?? false, p.removed ?? false, p.value])).toEqual([
      [false, false, "a\n"],
      [false, true, "b\n"],
      [true, false, "c\n"],
    ]);
    c.terminate();
  });
});

// Chapter 6, two plugin copies (owner, 2026-11-27: "kill everything you can").
// Obsidian does not wait for a plugin's onunload: the OLD copy's code goes on
// running after a disable + enable until its next await fails. onunload
// terminates this client, so every await on it must fail at once — including
// the main-thread fallback, where nothing is a worker (a WebView without
// Worker, and the integration harness under Node), and the inline paths for
// small inputs, which never reach a worker in any mode.
describe("🔑 terminate() stops everything — a retired plugin copy computes and sends nothing", () => {
  beforeEach(() => {
    setupGlobals();
    resetGlobals();
  });
  afterEach(() => {
    resetGlobals();
  });

  const fallbackClient = (cancelSignal?: CancelSignal) =>
    new WorkerClient({ workerCtor: undefined as unknown as typeof Worker, cancelSignal });

  it.each([
    ["without a cancel signal", false],
    ["with a cancel signal that nobody fires", true],
  ] as const)("fallback mode: the request in flight is aborted and rejects at once (%s)", async (_label, withSignal) => {
    const client = fallbackClient(withSignal ? new CancelSignal() : undefined);
    expect(client.isFallback).toBe(true);
    const origFetch = globalThis.fetch;
    let aborted = false;
    globalThis.fetch = ((_u: string, init?: RequestInit) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          rej(new DOMException("aborted", "AbortError"));
        });
      })) as typeof fetch;
    try {
      const t0 = Date.now();
      const p = client.httpRequest({ url: "https://api.github.com/x", method: "POST", body: "big" });
      setTimeout(() => client.terminate(), 20);
      await expect(p).rejects.toThrow(/WorkerClient terminated/);
      expect(aborted).toBe(true);
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it.each(["fallback", "workers"] as const)("%s: after terminate() no call runs — every one rejects, fetch is never called", async (mode) => {
    const client =
      mode === "fallback"
        ? fallbackClient()
        : new WorkerClient({
            hardwareConcurrency: 4,
            cpuWorkerSource: FAKE_CPU,
            networkWorkerSource: FAKE_NETWORK,
            workerCtor: FakeWorker as unknown as typeof Worker,
          });
    expect(client.isFallback).toBe(mode === "fallback");
    const origFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched++;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      client.terminate();
      const small = new TextEncoder().encode("a small file").buffer as ArrayBuffer;
      const calls: Array<[string, () => Promise<unknown>]> = [
        ["httpRequest", () => client.httpRequest({ url: "https://api.github.com/y" })],
        ["computeGitBlobSHA (inline size)", () => client.computeGitBlobSHA(small)],
        ["hashGitBlob (inline size)", () => client.hashGitBlob(small.slice(0))],
        ["decodeBase64 (inline size)", () => client.decodeBase64("YQ==")],
        ["mergeText", () => client.mergeText("a\n", "a\n", "a\n")],
        ["diffLines", () => client.diffLines("a\n", "b\n")],
        ["sha1Engine", () => client.sha1Engine()],
      ];
      for (const [name, call] of calls) {
        await expect(call(), name).rejects.toThrow(/WorkerClient terminated/);
      }
      expect(fetched).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("🔑 the terminated error is a stop, not a network failure", () => {
  beforeEach(() => {
    setupGlobals();
    resetGlobals();
  });
  afterEach(() => {
    resetGlobals();
  });

  // A plain Error became a NetworkError in the GitHub client
  // (asTransportError): retried with pauses, then "network error" with the
  // red mark written on disk — by a plugin copy that was going away.
  it.each(["fallback", "workers"] as const)("%s: a call after terminate() and a call in flight both reject with CancelledError", async (mode) => {
    FakeWorker.instances = [];
    FakeWorker.replyMode = "drop";
    const client =
      mode === "fallback"
        ? new WorkerClient({ workerCtor: undefined as unknown as typeof Worker })
        : new WorkerClient({
            hardwareConcurrency: 4,
            cpuWorkerSource: FAKE_CPU,
            networkWorkerSource: FAKE_NETWORK,
            workerCtor: FakeWorker as unknown as typeof Worker,
          });
    const origFetch = globalThis.fetch;
    globalThis.fetch = ((_u: string, init?: RequestInit) =>
      new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))))) as typeof fetch;
    try {
      const inFlight = client.httpRequest({ url: "https://api.github.com/x" });
      client.terminate();
      await expect(inFlight).rejects.toBeInstanceOf(CancelledError);
      await expect(client.httpRequest({ url: "https://api.github.com/y" })).rejects.toBeInstanceOf(CancelledError);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
