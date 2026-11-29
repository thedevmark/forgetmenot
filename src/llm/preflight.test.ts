import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { preflightLlm } from "./preflight.js";

/**
 * Preflight tests — the first-run contract: the bot must not go live on
 * an AI setup that hasn't proven itself. Local flows run against an
 * in-process OpenAI-dialect server (same trick as localIntegration.test.ts);
 * cloud flows intercept global fetch so no real Google call is made.
 */

function startMock(handler: (path: string, body: any) => { status: number; body: unknown }): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      const out = handler(req.url ?? "", body);
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const CHAT_OK = { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };

test("local: healthy server with the model pulled passes end-to-end", async () => {
  const { server, url } = await startMock((path, body) => {
    if (path.endsWith("/models")) {
      return { status: 200, body: { data: [{ id: "gemma4:4b" }, { id: "gemma4:12b" }] } };
    }
    assert.equal(body.model, "gemma4:12b", "chat probe uses the requested tag");
    return { status: 200, body: CHAT_OK };
  });
  try {
    const r = await preflightLlm({ baseUrl: url, model: "gemma4:12b" });
    assert.equal(r.ok, true);
    assert.equal(r.stage, "ok");
    assert.match(r.detail, /round-tripped/);
  } finally {
    server.close();
  }
});

test("local: missing model fails hard with the exact pull command", async () => {
  const { server, url } = await startMock((path) => {
    if (path.endsWith("/models")) {
      return { status: 200, body: { data: [{ id: "qwen3:14b" }] } };
    }
    return { status: 200, body: CHAT_OK };
  });
  try {
    const r = await preflightLlm({ baseUrl: url, model: "gemma4:12b" });
    assert.equal(r.ok, false);
    assert.equal(r.soft, false);
    assert.equal(r.stage, "local_model_missing");
    assert.match(r.fixHint, /ollama pull gemma4:12b/);
    // Points at what IS there instead of a dead end.
    assert.match(r.detail, /qwen3:14b/);
  } finally {
    server.close();
  }
});

test("local: same family different size is ADOPTED, not a homework assignment", async () => {
  const { server, url } = await startMock((path, body) => {
    if (path.endsWith("/models")) {
      return { status: 200, body: { data: [{ id: "gemma4:4b" }] } };
    }
    // The probe must run against the ADOPTED tag, not the requested one.
    assert.equal(body.model, "gemma4:4b");
    return { status: 200, body: CHAT_OK };
  });
  try {
    const r = await preflightLlm({ baseUrl: url, model: "gemma4:12b" });
    assert.equal(r.ok, true);
    assert.equal(r.resolvedModel, "gemma4:4b", "UI writes the adopted tag back into the field");
    assert.match(r.detail, /Using gemma4:4b \(already on this PC\)/);
  } finally {
    server.close();
  }
});

test("local: adoption prefers the family's :latest tag", async () => {
  const { server, url } = await startMock((path, body) => {
    if (path.endsWith("/models")) {
      return { status: 200, body: { data: [{ id: "gemma4:4b" }, { id: "gemma4:latest" }] } };
    }
    assert.equal(body.model, "gemma4:latest");
    return { status: 200, body: CHAT_OK };
  });
  try {
    const r = await preflightLlm({ baseUrl: url, model: "gemma4:12b" });
    assert.equal(r.ok, true);
    assert.equal(r.resolvedModel, "gemma4:latest");
  } finally {
    server.close();
  }
});

test("local: exact tag match never reports resolvedModel", async () => {
  const { server, url } = await startMock((path) => {
    if (path.endsWith("/models")) {
      return { status: 200, body: { data: [{ id: "gemma4:12b" }] } };
    }
    return { status: 200, body: CHAT_OK };
  });
  try {
    const r = await preflightLlm({ baseUrl: url, model: "gemma4:12b" });
    assert.equal(r.ok, true);
    assert.equal(r.resolvedModel, undefined);
  } finally {
    server.close();
  }
});

test("local: unreachable server fails hard with install guidance", async () => {
  const r = await preflightLlm({ baseUrl: "http://127.0.0.1:1", model: "gemma4:12b" });
  assert.equal(r.ok, false);
  assert.equal(r.soft, false);
  assert.equal(r.stage, "local_unreachable");
  assert.match(r.fixHint, /address matches|starts it automatically/);
});

test("local: server without /v1/models still passes via the chat probe alone", async () => {
  const { server, url } = await startMock((path) => {
    if (path.endsWith("/models")) {
      return { status: 404, body: { error: "not found" } }; // llama.cpp-style
    }
    return { status: 200, body: CHAT_OK };
  });
  try {
    const r = await preflightLlm({ baseUrl: url, model: "whatever:7b" });
    assert.equal(r.ok, true);
    assert.equal(r.stage, "ok");
  } finally {
    server.close();
  }
});

test("local: chat 404 on the model reports model_missing even when /models lied", async () => {
  const { server, url } = await startMock((path) => {
    if (path.endsWith("/models")) {
      return { status: 200, body: { data: [{ id: "whatever:7b" }] } }; // stale list
    }
    return { status: 404, body: { error: { message: 'model "whatever:7b" not found' } } };
  });
  try {
    const r = await preflightLlm({ baseUrl: url, model: "whatever:7b" });
    assert.equal(r.ok, false);
    assert.equal(r.stage, "local_model_missing");
    assert.match(r.fixHint, /ollama pull whatever:7b/);
  } finally {
    server.close();
  }
});

test("local: scheme-less address gets http:// prepended", async () => {
  const { server, url } = await startMock(() => ({ status: 200, body: CHAT_OK }));
  try {
    const host = url.replace("http://", "");
    const r = await preflightLlm({ baseUrl: host, model: "gemma4:12b" });
    assert.equal(r.ok, true);
  } finally {
    server.close();
  }
});

test("local: missing half of the pair fails with fill-both-fields guidance", async () => {
  const r = await preflightLlm({ baseUrl: "http://127.0.0.1:1", model: "" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "local_chat_failed");
  assert.match(r.fixHint, /server address .* model tag|address.*model/i);
});

// ── Cloud (fetch intercepted — no real Google calls) ──

function withFetchMock(handler: (url: string, body: any) => { status: number; body: unknown }, fn: () => Promise<void>): Promise<void> {
  const realFetch = globalThis.fetch;
  return (async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const out = handler(String(input), JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(out.body), { status: out.status, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = realFetch;
    }
  })();
}

test("cloud: accepted key passes", async () => {
  await withFetchMock(
    (url, body) => {
      assert.match(url, /generativelanguage\.googleapis\.com/);
      assert.equal(body.messages[0].content.includes("ok"), true);
      return { status: 200, body: CHAT_OK };
    },
    async () => {
      const r = await preflightLlm({ apiKey: "AIzaFake" });
      assert.equal(r.ok, true);
      assert.equal(r.stage, "ok");
    },
  );
});

test("cloud: empty key fails hard pointing at the key page", async () => {
  const r = await preflightLlm({ apiKey: "" });
  assert.equal(r.ok, false);
  assert.equal(r.soft, false);
  assert.equal(r.stage, "cloud_key_missing");
  assert.match(r.fixHint, /aistudio\.google\.com/);
});

test("cloud: rejected key fails hard with fresh-copy guidance", async () => {
  await withFetchMock(
    () => ({ status: 400, body: { error: { message: "API key not valid" } } }),
    async () => {
      const r = await preflightLlm({ apiKey: "AIzaWrong" });
      assert.equal(r.ok, false);
      assert.equal(r.soft, false);
      assert.equal(r.stage, "cloud_bad_key");
      assert.match(r.fixHint, /Copy it fresh/);
    },
  );
});

test("cloud: persistent 503 is soft — warn, don't block", async () => {
  await withFetchMock(
    () => ({ status: 503, body: { error: { message: "overloaded" } } }),
    async () => {
      const r = await preflightLlm({ apiKey: "AIzaProbablyFine" });
      assert.equal(r.ok, false);
      assert.equal(r.soft, true, "Google congestion must not brick first-run setup");
      assert.equal(r.stage, "cloud_busy");
    },
  );
});

// ── Ollama auto-start (stage 0) ──
// Deps are always injected: the default ensure would look for a REAL
// Ollama on this machine (there is one) and could spawn it.

test("local: default Ollama URL gets auto-started before the verdict", async () => {
  // Fetch is intercepted so the test is deterministic even on machines
  // where a REAL Ollama is listening on 11434.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gemma4:12b" }] }), { status: 200 });
    }
    return new Response(JSON.stringify(CHAT_OK), { status: 200 });
  }) as typeof fetch;
  try {
    let calledWith = "";
    const r = await preflightLlm(
      { baseUrl: "http://localhost:11434", model: "gemma4:12b" },
      {
        ensureOllamaRunning: async (u: string) => {
          calledWith = u;
          return { ok: true, started: true };
        },
      },
    );
    assert.equal(calledWith, "http://localhost:11434/v1");
    assert.equal(r.ok, true);
    assert.equal(r.autoStarted, true, "success carries the auto-started flag for the UI");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("local: not-installed at the default URL keeps install guidance", async () => {
  const r = await preflightLlm(
    { baseUrl: "http://127.0.0.1:11434", model: "gemma4:12b" },
    {
      ensureOllamaRunning: async () => ({ ok: false, started: false, detail: "not-installed" }),
    },
  );
  assert.equal(r.ok, false);
  assert.equal(r.stage, "local_unreachable");
  assert.match(r.fixHint, /ollama\.com/);
  assert.match(r.fixHint, /starts it by itself/);
});

test("local: start-timeout gets its own honest stage", async () => {
  const r = await preflightLlm(
    { baseUrl: "http://127.0.0.1:11434", model: "gemma4:12b" },
    {
      ensureOllamaRunning: async () => ({ ok: false, started: true, detail: "start-timeout" }),
    },
  );
  assert.equal(r.ok, false);
  assert.equal(r.stage, "local_start_failed");
  assert.match(r.fixHint, /still be loading/);
});

test("local: non-default ports never auto-start", async () => {
  // Port 1234 = LM Studio's default — preflight must not spawn anything.
  let ensureCalled = false;
  const r = await preflightLlm(
    { baseUrl: "http://127.0.0.1:1234", model: "gemma4:12b" },
    {
      ensureOllamaRunning: async () => {
        ensureCalled = true;
        return { ok: true, started: false };
      },
    },
  );
  assert.equal(ensureCalled, false, "LM Studio ports are left alone");
  assert.equal(r.stage, "local_unreachable");
});
