/**
 * LLM preflight — prove a chosen AI setup actually works BEFORE the bot
 * goes live on it.
 *
 * First-run UX contract: the user picks one of three ways
 * to run the brain — Gemini (cloud), Gemma (local), or Qwen (local) —
 * and the bot must not operate on an unverified choice. Every check here
 * is end-to-end: for cloud, a real (tiny) completion against Gemini with
 * the pasted key; for local, the server must be reachable, the model
 * must exist on it, and a tiny completion must round-trip. No check, no
 * engine — "configured" and "working" are different claims.
 *
 * Results carry a `soft` flag for the one failure that isn't the user's
 * fault: Gemini's free tier returns 429/503 at peak with a perfectly
 * valid key. A hard fail (bad key, unreachable server, missing model)
 * blocks setup; a soft fail warns but lets the user continue, because
 * waiting out Google congestion is not "setting it wrong".
 */

import { normalizeLlmBaseUrl } from "./localTarget.js";
import { ensureOllamaRunning, isDefaultOllamaUrl, type EnsureResult } from "./ollama.js";
import { GEMINI_ENDPOINT } from "./adapter.js";

export interface PreflightRequest {
  /** Cloud key. Used when no baseUrl is present. Empty = cloud_key_missing. */
  apiKey?: string;
  /** Local server root (Ollama etc.). Presence switches to the local flow. */
  baseUrl?: string;
  /** Local model tag, e.g. "gemma4:12b". */
  model?: string;
  /** Cloud model to probe (defaults to the reply default). */
  cloudModel?: string;
}

type PreflightStage =
  | "nothing_configured"
  | "cloud_key_missing"
  | "cloud_bad_key"
  | "cloud_busy"
  | "local_unreachable"
  | "local_model_missing"
  | "local_chat_failed"
  | "local_start_failed"
  | "ok";

export interface PreflightResult {
  ok: boolean;
  /** true = failure is transient/external, not a setup mistake (Google busy). */
  soft: boolean;
  stage: PreflightStage;
  /** One-line human summary of what was checked / what broke. */
  detail: string;
  /** The concrete next step for the user. */
  fixHint: string;
  /** What was probed, for display ("gemma4:12b @ http://localhost:11434"). */
  target: string;
  /** True when this check started the Ollama server itself. */
  autoStarted?: boolean;
  /** Set when the requested tag was missing but a same-family model
   *  already on the PC was adopted — the UI writes this back into the
   *  model field so what was checked is what gets saved. */
  resolvedModel?: string;
}

const CLOUD_PROBE_MODEL = "gemini-3.5-flash-lite";
const CLOUD_TIMEOUT_MS = 15_000;
const LOCAL_LIST_TIMEOUT_MS = 8_000;
// A big local model loading off disk for the first time can take a minute
// — the probe must not fail a valid setup because of cold load.
const LOCAL_CHAT_TIMEOUT_MS = 120_000;

export async function preflightLlm(
  req: PreflightRequest,
  deps: { ensureOllamaRunning?: typeof ensureOllamaRunning } = {},
): Promise<PreflightResult> {
  const baseUrlRaw = (req.baseUrl ?? "").trim();
  const model = (req.model ?? "").trim();
  const apiKey = (req.apiKey ?? "").trim();

  if (baseUrlRaw || model) {
    return preflightLocal(baseUrlRaw, model, deps.ensureOllamaRunning ?? ensureOllamaRunning);
  }
  return preflightCloud(apiKey, req.cloudModel?.trim() || CLOUD_PROBE_MODEL);
}

async function preflightLocal(
  baseUrlRaw: string,
  model: string,
  ensure: typeof ensureOllamaRunning,
): Promise<PreflightResult> {
  // Be forgiving with hand-typed addresses: "localhost:11434" → http://…
  let baseUrl = baseUrlRaw;
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) baseUrl = `http://${baseUrl}`;
  baseUrl = normalizeLlmBaseUrl(baseUrl);
  const target = model ? `${model} @ ${baseUrlRaw || baseUrl}` : baseUrlRaw || baseUrl;

  if (!baseUrlRaw || !model) {
    return {
      ok: false, soft: false, stage: "local_chat_failed",
      detail: "Local server needs both an address and a model name.",
      fixHint: "Fill the server address (http://localhost:11434) and the model tag (e.g. gemma4:12b).",
      target,
    };
  }

  // Stage 0 — if this is the default Ollama endpoint and nothing answers,
  // try to start it. "Ollama isn't running" stops being a user step: it's
  // either started automatically, or the machine genuinely has no
  // install. Non-default URLs (LM Studio, llama.cpp, custom ports) are
  // other products — never spawn an Ollama binary at them.
  let autoStarted = false;
  if (isDefaultOllamaUrl(baseUrl)) {
    const ensured: EnsureResult = await ensure(baseUrl);
    autoStarted = ensured.started;
    if (!ensured.ok) {
      if (ensured.detail === "not-installed") {
        return {
          ok: false, soft: false, stage: "local_unreachable",
          detail: `No server at ${baseUrlRaw} and no Ollama install found on this PC.`,
          fixHint: "Install Ollama from ollama.com (one time). After that ForgetMeNot starts it by itself — no need to keep the app open.",
          target,
        };
      }
      return {
        ok: false, soft: false, stage: "local_start_failed",
        detail: `Ollama was started but never answered at ${baseUrlRaw}.`,
        fixHint: "It may still be loading — wait a few seconds and check again. If it keeps failing, run \"ollama serve\" in a terminal once to see its error.",
        target, autoStarted,
      };
    }
  }

  // Stage 1 — reachable? Some servers don't implement /v1/models
  // (llama.cpp variants); a 404/405 there is not fatal, we just skip the
  // presence check and let the chat probe decide.
  let listedModels: string[] | null = null;
  try {
    const listRes = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(LOCAL_LIST_TIMEOUT_MS) });
    if (listRes.ok) {
      const data = (await listRes.json()) as { data?: Array<{ id?: string }> };
      const ids = (data.data ?? []).map((m) => (m.id ?? "").toLowerCase()).filter(Boolean);
      if (ids.length > 0) listedModels = ids;
    }
  } catch {
    // fall through to the explicit reachability verdict below
  }

  if (listedModels === null) {
    // Either /models failed to parse or the server was unreachable. A
    // chat probe decides which — it's the real contract anyway.
    const chat = await probeLocalChat(baseUrl, model);
    if (chat.stage === "unreachable") {
      return {
        ok: false, soft: false, stage: "local_unreachable",
        detail: `No server responding at ${baseUrlRaw}.`,
        fixHint: "Make sure your local server is running and the address matches. (At Ollama's default address ForgetMeNot starts it automatically; custom addresses are left alone.)",
        target, autoStarted,
      };
    }
    return finishLocalChat(chat, target, model, autoStarted);
  }

  // Stage 2 — model present? Exact tag first; when it's missing but a
  // same-family model is already pulled, ADOPT it instead of failing.
  // The user's intent is "run Gemma locally" — the size already on the
  // PC is the answer, not a homework assignment. A family with nothing
  // pulled is the only real miss.
  const wanted = model.toLowerCase();
  const family = wanted.split(":")[0];
  const present = listedModels.some((id) => id === wanted);
  let effectiveModel = model;
  let adoptedFrom: string | undefined;
  if (!present) {
    const sameFamily = listedModels.filter((id) => id === family || id.startsWith(`${family}:`));
    if (sameFamily.length > 0) {
      effectiveModel = sameFamily.includes(`${family}:latest`) ? `${family}:latest` : sameFamily[0];
      adoptedFrom = model;
    } else {
      const available = listedModels.slice(0, 6).join(", ");
      return {
        ok: false, soft: false, stage: "local_model_missing",
        detail: `"${model}" is not pulled on this PC.${available ? ` Present: ${available}.` : ""}`,
        fixHint: `Run "ollama pull ${model}", then check again.`,
        target, autoStarted,
      };
    }
  }

  // Stage 3 — end-to-end chat probe against the effective model.
  const chat = await probeLocalChat(baseUrl, effectiveModel);
  return finishLocalChat(chat, target, effectiveModel, autoStarted, adoptedFrom);
}

function finishLocalChat(
  chat: { stage: "ok" | "unreachable" | "chat_failed" | "model_missing"; detail: string },
  target: string,
  model: string,
  autoStarted = false,
  adoptedFrom?: string,
): PreflightResult {
  if (chat.stage === "ok") {
    return {
      ok: true, soft: false, stage: "ok",
      detail: adoptedFrom
        ? `Using ${model} (already on this PC) — server reachable, test reply round-tripped.`
        : `${target}: server reachable, model present, test reply round-tripped.`,
      fixHint: "", target, autoStarted,
      resolvedModel: adoptedFrom ? model : undefined,
    };
  }
  if (chat.stage === "model_missing") {
    return { ok: false, soft: false, stage: "local_model_missing", detail: chat.detail, fixHint: `Download it first: run "ollama pull ${model}", then check again.`, target, autoStarted };
  }
  if (chat.stage === "unreachable") {
    return { ok: false, soft: false, stage: "local_unreachable", detail: chat.detail, fixHint: "Make sure your local server is running and the address matches. (At Ollama's default address ForgetMeNot starts it automatically.)", target, autoStarted };
  }
  return {
    ok: false, soft: false, stage: "local_chat_failed",
    detail: chat.detail,
    fixHint: "The server answered but the test chat failed. Check the server's own logs — a corrupted pull or a GPU memory shortage shows up there. Re-pulling the model usually fixes it.",
    target,
  };
}

async function probeLocalChat(
  baseUrl: string,
  model: string,
): Promise<{ stage: "ok" | "unreachable" | "chat_failed" | "model_missing"; detail: string }> {
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with the single word: ok" }],
        max_tokens: 8,
      }),
      signal: AbortSignal.timeout(LOCAL_CHAT_TIMEOUT_MS),
    });
    if (res.ok) {
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = data.choices?.[0]?.message?.content ?? "";
      return { stage: "ok", detail: `Test reply: "${text.trim().slice(0, 40) || "(empty)"}"` };
    }
    const body = await res.text().catch(() => "");
    if (res.status === 404 || /model.*not\s*(found|exist)/i.test(body)) {
      return { stage: "model_missing", detail: `Server reports model "${model}" not found.` };
    }
    return { stage: "chat_failed", detail: `Server returned ${res.status}: ${body.slice(0, 120)}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { stage: "unreachable", detail: `Could not reach the local server: ${msg.slice(0, 120)}` };
  }
}

async function preflightCloud(apiKey: string, cloudModel: string): Promise<PreflightResult> {
  if (!apiKey) {
    return {
      ok: false, soft: false, stage: "cloud_key_missing",
      detail: "No API key entered.",
      fixHint: "Get a free key at aistudio.google.com/apikey and paste it, or switch to a local model below.",
      target: `Gemini (${cloudModel})`,
    };
  }

  // One retry on rate-limit/overload — then report soft.
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response;
    try {
      res = await fetch(GEMINI_ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: cloudModel,
          messages: [{ role: "user", content: "Reply with the single word: ok" }],
          max_tokens: 8,
        }),
        signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false, soft: false, stage: "cloud_busy",
        // Network-level failure to reach Google at all reads as transient —
        // offline machines are a thing and the key is unverifiable, not wrong.
        detail: `Could not reach Google: ${msg.slice(0, 100)}`,
        fixHint: "Check your internet connection, then check again.",
        target: `Gemini (${cloudModel})`,
      };
    }

    if (res.ok) {
      return { ok: true, soft: false, stage: "ok", detail: `Key accepted — test completion round-tripped on ${cloudModel}.`, fixHint: "", target: `Gemini (${cloudModel})` };
    }

    if (res.status === 400 || res.status === 401 || res.status === 403) {
      return {
        ok: false, soft: false, stage: "cloud_bad_key",
        detail: `Google rejected the key (${res.status}).`,
        fixHint: "The key is wrong, expired, or copied with extra characters. Copy it fresh from aistudio.google.com/apikey and paste again.",
        target: `Gemini (${cloudModel})`,
      };
    }

    if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }

    return {
      ok: false, soft: true, stage: "cloud_busy",
      detail: `Google answered ${res.status} (free tier is busy at peak). The key format itself was not rejected.`,
      fixHint: "This is usually temporary — check again in a minute, or continue and verify later from the setup page.",
      target: `Gemini (${cloudModel})`,
    };
  }

  return {
    ok: false, soft: true, stage: "cloud_busy",
    detail: "Google's free tier is busy right now.",
    fixHint: "This is usually temporary — check again in a minute, or continue and verify later from the setup page.",
    target: `Gemini (${cloudModel})`,
  };
}
