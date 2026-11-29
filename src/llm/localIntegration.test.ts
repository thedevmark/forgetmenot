import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { chatCompletion, geminiHonorsSampling, type LlmMessage } from "./adapter.js";
import { localTargetFrom, setLocalLlmTarget } from "./localTarget.js";
import { setLocalProfileOverrides } from "./profiles.js";

/**
 * Local-LLM integration tests — no GPU, no Ollama install. Spins an
 * in-process HTTP server speaking the OpenAI-compatible dialect
 * (Ollama's /v1/chat/completions contract) and drives the REAL adapter
 * through it via the local target. Covers the wire behaviors that
 * decide "plugging in a local model works":
 *
 *  1. routing — baseUrl honored, no Authorization header sent
 *  2. Gemma's missing system role — proactive fold from the profile
 *     table, plus the reactive fold-retry for servers that reject the
 *     system role on models the table doesn't know (llama.cpp / some
 *     LM Studio builds)
 *  3. output quirks — <think> traces survive the adapter's containment
 *     strip
 *  4. per-model tuning (llm/profiles.ts) — sampling lands in the wire
 *     payload, deterministic calls keep their low temperature, thinking
 *     models get max_tokens headroom, and the cloud payload stays
 *     byte-identical to the pre-profile shape
 *  5. thinking control — non-thinking families send think:false (Gemma 4
 *     reasons by default in Ollama and burns the reply budget inside the
 *     trace), thinking families ride the server default with headroom,
 *     and a server that rejects the unknown field gets a stripped retry
 */

interface SeenRequest {
  authHeader: string | null;
  messages: Array<{ role: string; content: string }>;
  payload: Record<string, unknown>;
}

function startMock(handler: (body: any, seen: SeenRequest) => { status: number; body: unknown }): Promise<{ server: Server; url: string; seen: SeenRequest[] }> {
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      const entry: SeenRequest = {
        authHeader: req.headers.authorization ?? null,
        messages: body.messages,
        payload: body,
      };
      seen.push(entry);
      const out = handler(body, entry);
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${addr.port}/v1`, seen });
    });
  });
}

function completion(content: string) {
  return { choices: [{ message: { content }, finish_reason: "stop" }], model: "mock", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
}

const MESSAGES: LlmMessage[] = [
  { role: "system", content: "You are auto_mark, a deadpan Twitch bot." },
  { role: "user", content: "whats your favorite fps" },
];

test("local target routes to baseUrl with no auth header", async () => {
  const { server, url, seen } = await startMock(() => ({ status: 200, body: completion("counter-strike 1.6, obviously") }));
  setLocalLlmTarget(localTargetFrom(url.replace(/\/v1$/, ""), "gemma4:12b")!);
  try {
    const out = await chatCompletion({ provider: "gemini", model: "cloud", apiKey: "sk-should-not-be-sent" }, { messages: MESSAGES });
    assert.equal(out.text, "counter-strike 1.6, obviously");
    assert.equal(out.model, "mock");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].authHeader, null, "no Bearer header on the local path");
    assert.equal(out.tokensUsed?.total, 15);
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("gemma profile folds the system turn proactively — one request, no system role", async () => {
  const { server, url, seen } = await startMock(() => ({ status: 200, body: completion("folded before send") }));
  setLocalLlmTarget(localTargetFrom(url, "gemma4:12b")!);
  try {
    const out = await chatCompletion({ provider: "gemini", model: "cloud", apiKey: "" }, { messages: MESSAGES });
    assert.equal(out.text, "folded before send");
    assert.equal(seen.length, 1, "no 400 round-trip — the fold happened before the first send");
    assert.ok(!seen[0].messages.some((m) => m.role === "system"), "no system role on the wire");
    assert.match(seen[0].messages[0].content, /auto_mark/);
    assert.match(seen[0].messages[0].content, /favorite fps/);
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("creative calls carry the tuned sampling profile on the wire", async () => {
  const { server, url, seen } = await startMock(() => ({ status: 200, body: completion("hm.") }));
  setLocalLlmTarget(localTargetFrom(url, "gemma4:12b")!);
  try {
    // Site asks for Gemini's temp 0.9 — the profile must replace it.
    await chatCompletion(
      { provider: "gemini", model: "cloud", apiKey: "" },
      { messages: MESSAGES, maxTokens: 250, temperature: 0.9, mode: "creative" },
    );
    const p = seen[0].payload;
    assert.equal(p.temperature, 0.7, "profile temp replaces the site's 0.9");
    assert.equal(p.top_p, 0.9);
    assert.equal(p.frequency_penalty, 0.3);
    assert.equal(p.presence_penalty, 0.2);
    assert.equal(p.max_tokens, 250, "non-thinking model keeps the site budget");
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("deterministic calls keep their low temperature and skip penalties", async () => {
  const { server, url, seen } = await startMock(() => ({ status: 200, body: completion("[]") }));
  setLocalLlmTarget(localTargetFrom(url, "gemma4:12b")!);
  try {
    await chatCompletion(
      { provider: "gemini", model: "cloud", apiKey: "" },
      { messages: MESSAGES, maxTokens: 400, temperature: 0.2, mode: "deterministic" },
    );
    const p = seen[0].payload;
    assert.equal(p.temperature, 0.2, "JSON paths keep their load-bearing low temp");
    assert.equal("frequency_penalty" in p, false, "penalties off — they can mangle JSON");
    assert.equal("presence_penalty" in p, false);
    assert.equal(p.top_p, 0.9, "top_p is mode-safe and still applies");
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("thinking models get max_tokens headroom so reasoning doesn't eat the reply", async () => {
  const { server, url, seen } = await startMock(() => ({
    status: 200,
    body: completion("<think>the viewer asked a question</think>979."),
  }));
  setLocalLlmTarget(localTargetFrom(url, "qwen3:14b")!);
  try {
    const out = await chatCompletion(
      { provider: "gemini", model: "cloud", apiKey: "" },
      { messages: MESSAGES, maxTokens: 250, temperature: 0.9, mode: "creative" },
    );
    assert.equal(seen[0].payload.max_tokens, 2048, "floor beats 250×6 — thinking needs room");
    assert.equal(out.text, "979.", "think trace still stripped after the fatter budget");
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("non-thinking families explicitly disable thinking on the wire", async () => {
  // Gemma 4 thinks BY DEFAULT in Ollama when `think` is omitted — the
  // trace generates against the same max_tokens budget and eats the
  // reply. The adapter must say think:false for every family the table
  // marks non-thinking.
  const { server, url, seen } = await startMock(() => ({ status: 200, body: completion("hm.") }));
  setLocalLlmTarget(localTargetFrom(url, "gemma4:12b")!);
  try {
    await chatCompletion(
      { provider: "gemini", model: "cloud", apiKey: "" },
      { messages: MESSAGES, maxTokens: 500, mode: "creative" },
    );
    assert.equal(seen[0].payload.think, false, "gemma4:12b sends think:false — no default reasoning");
    assert.equal(seen[0].payload.max_tokens, 500, "no headroom inflation when thinking is off");
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("thinking families never send the think field — default stays on with headroom", async () => {
  const { server, url, seen } = await startMock(() => ({
    status: 200,
    body: completion("<think>…</think>ok"),
  }));
  setLocalLlmTarget(localTargetFrom(url, "qwen3:14b")!);
  try {
    await chatCompletion(
      { provider: "gemini", model: "cloud", apiKey: "" },
      { messages: MESSAGES, maxTokens: 500, mode: "creative" },
    );
    assert.equal("think" in seen[0].payload, false, "thinking families ride the server default");
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("server that rejects the think field gets a clean retry without it", async () => {
  // llama.cpp-style unknown-field rejection: first request (with think)
  // 400s, the compat retry strips the field and succeeds.
  const { server, url, seen } = await startMock((body) => {
    if ("think" in body) {
      return { status: 400, body: { error: { message: "field \"think\" not allowed" } } };
    }
    return { status: 200, body: completion("working without think") };
  });
  setLocalLlmTarget(localTargetFrom(url, "gemma4:12b")!);
  try {
    const out = await chatCompletion({ provider: "gemini", model: "cloud", apiKey: "" }, { messages: MESSAGES });
    assert.equal(out.text, "working without think");
    assert.equal(seen.length, 2, "one rejected attempt + one stripped retry");
    assert.equal("think" in seen[1].payload, false, "retry carries no think field");
    assert.equal(seen[0].messages.length, seen[1].messages.length, "message shape untouched by the strip");
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("config profile overrides land on the wire", async () => {
  const { server, url, seen } = await startMock(() => ({ status: 200, body: completion("hm.") }));
  setLocalLlmTarget(localTargetFrom(url, "gemma4:12b")!);
  setLocalProfileOverrides({ "gemma4:12b": { temperature: 0.55 } });
  try {
    await chatCompletion(
      { provider: "gemini", model: "cloud", apiKey: "" },
      { messages: MESSAGES, temperature: 0.9, mode: "creative" },
    );
    assert.equal(seen[0].payload.temperature, 0.55, "config override beats the family default");
  } finally {
    setLocalProfileOverrides(null);
    setLocalLlmTarget(null);
    server.close();
  }
});

test("system-role rejection on an unlisted model still gets the fold retry", async () => {
  const { server, url, seen } = await startMock((body) => {
    if (body.messages.some((m: { role: string }) => m.role === "system")) {
      // llama.cpp-style: hard 400 on system role — model NOT in the
      // profile table, so no proactive fold happened
      return { status: 400, body: { error: { message: "template: this model does not support system role" } } };
    }
    return { status: 200, body: completion("folded and working") };
  });
  setLocalLlmTarget(localTargetFrom(url, "unknownmodel:7b")!);
  try {
    const out = await chatCompletion({ provider: "gemini", model: "cloud", apiKey: "" }, { messages: MESSAGES });
    assert.equal(out.text, "folded and working");
    assert.equal(seen.length, 2, "one rejected attempt + one folded retry");
    assert.ok(!seen[1].messages.some((m) => m.role === "system"), "retry carries no system role");
    assert.match(seen[1].messages[0].content, /auto_mark/);
    assert.match(seen[1].messages[0].content, /favorite fps/);
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("server that rejects even folded messages still fails loudly", async () => {
  const { server, url } = await startMock(() => ({ status: 400, body: { error: { message: "nope" } } }));
  setLocalLlmTarget(localTargetFrom(url, "gemma4:12b")!);
  try {
    await assert.rejects(
      () => chatCompletion({ provider: "gemini", model: "cloud", apiKey: "" }, { messages: MESSAGES }),
      /local llm .*400/,
    );
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("adapter strips think traces and passes clean text to the gate", async () => {
  const { server, url } = await startMock(() => ({
    status: 200,
    body: completion("<think>viewer wants an fps</think>**counter-strike 1.6**, obviously"),
  }));
  setLocalLlmTarget(localTargetFrom(url, "gemma4:12b")!);
  try {
    const out = await chatCompletion({ provider: "gemini", model: "cloud", apiKey: "" }, { messages: MESSAGES });
    assert.equal(out.text, "**counter-strike 1.6**, obviously", "think stripped, bold left for the reply gate");
    assert.ok(!out.text.includes("<think>"));
  } finally {
    setLocalLlmTarget(null);
    server.close();
  }
});

test("cloud path still targets gemini endpoint with bearer auth", async () => {
  // No local target — must NOT touch any local server. If it tried, the
  // fetch would go to generativelanguage.googleapis.com (unreachable
  // without network in CI is fine — we assert the error mentions gemini,
  // proving routing, before the request can succeed/fail).
  setLocalLlmTarget(null);
  await assert.rejects(
    () => chatCompletion({ provider: "gemini", model: "gemini-3.5-flash-lite", apiKey: "" }, { messages: MESSAGES }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return /gemini/.test(msg);
    },
  );
});

test("cloud payload stays byte-identical — no profile keys leak, network errors format cleanly", async () => {
  // Intercept fetch itself: capture the exact URL + payload a cloud call
  // would send, then reject. No network, no key, full payload visibility.
  const realFetch = globalThis.fetch;
  let captured: { url: string; body: Record<string, unknown> } | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured = { url: String(input), body: JSON.parse(String(init?.body)) };
    throw new Error("offline test shim");
  }) as typeof fetch;
  setLocalLlmTarget(null);
  try {
    await assert.rejects(
      () => chatCompletion(
        { provider: "gemini", model: "gemini-3.6-flash", apiKey: "k" },
        { messages: MESSAGES, maxTokens: 250, temperature: 0.9, mode: "creative" },
      ),
      /gemini failed \(timeout or unreachable\)/,
      "network-level failure surfaces the formatted message, not a raw TypeError",
    );
    assert.equal(captured!.url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");
    // Gemini 3.6 ignores sampling and upcoming models reject it: no
    // temperature, and creative mode and profile machinery must not add
    // top_p / penalties here either.
    assert.deepEqual(
      Object.keys(captured!.body).sort(),
      ["max_tokens", "messages", "model"],
    );

    // A model that still honors sampling keeps the site's temperature.
    await assert.rejects(() => chatCompletion(
      { provider: "gemini", model: "gemini-3.5-flash-lite", apiKey: "k" },
      { messages: MESSAGES, maxTokens: 250, temperature: 0.9, mode: "creative" },
    ));
    assert.deepEqual(Object.keys(captured!.body).sort(), ["max_tokens", "messages", "model", "temperature"]);
    assert.equal(captured!.body.temperature, 0.9, "site temp rules where the model honors it");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("only Gemini models before 3.6 take sampling parameters", () => {
  for (const model of ["gemini-2.5-flash", "gemini-3.1-pro-preview", "gemini-3.5-flash-lite", "models/gemini-3.5-flash"]) {
    assert.equal(geminiHonorsSampling(model), true, model);
  }
  for (const model of ["gemini-3.6-flash", "gemini-3.8-flash", "gemini-4.0-pro", "gemini-flash-latest"]) {
    assert.equal(geminiHonorsSampling(model), false, model);
  }
});
