import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import {
  ensureOllamaRunning,
  isDefaultOllamaUrl,
  locateOllama,
  type EnsureDeps,
} from "./ollama.js";

/**
 * Ollama auto-start tests. Everything spawns REAL processes only through
 * injected deps — the default locate/spawn never run here (this machine
 * has a real Ollama install; the tests must never touch it).
 */

function startMockOllama(port = 0): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gemma4:12b" }] }));
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("isDefaultOllamaUrl: only localhost:11434 counts", () => {
  assert.equal(isDefaultOllamaUrl("http://localhost:11434"), true);
  assert.equal(isDefaultOllamaUrl("http://127.0.0.1:11434"), true);
  assert.equal(isDefaultOllamaUrl("http://127.0.0.1:11434/v1"), true);
  // Other products and custom ports must never be auto-started.
  assert.equal(isDefaultOllamaUrl("http://localhost:1234"), false);
  assert.equal(isDefaultOllamaUrl("http://192.168.1.5:11434"), false);
  assert.equal(isDefaultOllamaUrl("not a url"), false);
});

test("ensureOllamaRunning: already-up server is a no-op start", async () => {
  const { server, url } = await startMockOllama();
  try {
    const r = await ensureOllamaRunning(url, { locate: async () => ({ path: null, source: null }) });
    assert.deepEqual(r, { ok: true, started: false });
  } finally {
    server.close();
  }
});

test("ensureOllamaRunning: no install found reports not-installed", async () => {
  // Port 1: nothing ever listens there, so the first probe can't be
  // answered by this machine's REAL Ollama on 11434.
  const r = await ensureOllamaRunning("http://127.0.0.1:1", {
    locate: async () => ({ path: null, source: null }),
    waitMs: 50,
  });
  assert.equal(r.ok, false);
  assert.equal(r.started, false);
  assert.equal(r.detail, "not-installed");
});

test("ensureOllamaRunning: spawns, waits for the server, then succeeds", async () => {
  // Reserve a port, then free it — the "binary" comes up on that port
  // only when spawned, so the first probe genuinely finds nothing and
  // the wait loop does real work.
  const { server: holder } = await startMockOllama();
  const reservedPort = (holder.address() as { port: number }).port;
  await new Promise<void>((r) => holder.close(() => r()));

  let spawned = 0;
  let srv: Server | null = null;
  const deps: EnsureDeps = {
    locate: async () => ({ path: "C:\\fake\\ollama.exe", source: "env" }),
    spawnFn: () => {
      spawned++;
      void startMockOllama(reservedPort).then(({ server }) => { srv = server; });
      return { on: () => {}, kill: () => {} } as never;
    },
    waitMs: 5_000,
  };
  try {
    const r = await ensureOllamaRunning(`http://127.0.0.1:${reservedPort}`, deps);
    assert.equal(r.ok, true);
    assert.equal(r.started, true);
    assert.equal(spawned, 1, "one spawn, no retry storms");
  } finally {
    // Assigned only inside an async callback — TS can't see it, hence the cast.
    (srv as Server | null)?.close();
  }
});

test("ensureOllamaRunning: server that never answers times out honestly", async () => {
  // Nothing listens on this URL; the spawn stub does nothing either.
  const r = await ensureOllamaRunning("http://127.0.0.1:1", {
    locate: async () => ({ path: "C:\\fake\\ollama.exe", source: "env" }),
    spawnFn: () => ({ on: () => {}, kill: () => {} }) as never,
    waitMs: 300,
  });
  assert.equal(r.ok, false);
  assert.equal(r.started, true);
  assert.equal(r.detail, "start-timeout");
});

test("locateOllama: OLLAMA_PATH env override wins when the file exists", async () => {
  const real = process.env.OLLAMA_PATH;
  process.env.OLLAMA_PATH = process.execPath; // definitely exists
  try {
    const loc = await locateOllama();
    assert.equal(loc.source, "env");
    assert.equal(loc.path, process.execPath);
  } finally {
    if (real === undefined) delete process.env.OLLAMA_PATH;
    else process.env.OLLAMA_PATH = real;
  }
});

test("isOllamaUp tolerates already-/v1-normalized URLs", async () => {
  // Regression: preflight hands ensureOllamaRunning the /v1-normalized
  // base; the probe must not append another /v1 and 404 against a
  // perfectly healthy server.
  const { server, url } = await startMockOllama();
  try {
    const { isOllamaUp } = await import("./ollama.js");
    assert.equal(await isOllamaUp(url), true);
    assert.equal(await isOllamaUp(`${url}/v1`), true, "normalized spelling must not double the prefix");
  } finally {
    server.close();
  }
});
