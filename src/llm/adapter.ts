/**
 * LLM adapter — Gemini cloud, or any local OpenAI-compatible server.
 *
 * Cloud is Gemini-only: provider A/B showed Gemini flash-lite ties or
 * beats the alternatives on the deterministic voice-discipline rubric, and
 * carrying extra provider branches is maintenance cost without a quality
 * win. The Gemini OpenAI-compatible endpoint keeps the request/response
 * shape simple — one fetch, one JSON, one path.
 *
 * Local path is opt-in: when the config carries a baseUrl
 * (Ollama / LM Studio / llama.cpp / vLLM — anything speaking
 * /v1/chat/completions), requests go there with no auth header. The
 * wire shape is identical, so this stays one code path with two
 * endpoints. Local servers get a much longer timeout — a big model
 * loading off disk on first request can take over a minute, and a
 * 20s cloud-style cap would kill every cold reply.
 */

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmRequest {
  messages: LlmMessage[];
  maxTokens?: number;
  temperature?: number;
  /** What the call is for. "creative" = persona output (replies, research
   *  re-runs, music picks) — a local profile's temperature/penalties
   *  replace the site's. "deterministic" = JSON extraction / summaries —
   *  the site's low temperature is load-bearing, so only headroom, system
   *  folding, and timeout apply. Defaults to "deterministic" so future
   *  call sites that forget the tag keep their own sampling. */
  mode?: "creative" | "deterministic";
}

export interface LlmResponse {
  text: string;
  model: string;
  tokensUsed: { prompt: number; completion: number; total: number } | null;
  /** OpenAI-compatible finish reason. `"length"` means max_tokens was hit —
   *  caller should assume the reply is a truncated fragment and handle it. */
  finishReason: "stop" | "length" | "content_filter" | "tool_calls" | null;
}

type LlmProvider = "gemini";

interface ProviderConfig {
  provider: LlmProvider;
  model: string;
  apiKey: string;
  /** Local OpenAI-compatible server root (already /v1-normalized by
   *  llm/localTarget.ts). Absent = Gemini cloud. */
  baseUrl?: string;
}

import { resolveLlm } from "./localTarget.js";
import { resolveLocalProfile } from "./profiles.js";

// Exported for llm/preflight.ts — one source of truth for the cloud URL.
export const GEMINI_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

/** Cloud round-trips should be quick; local models legitimately take
 *  far longer (cold model load, CPU inference). The local value here is
 *  the floor — profiles.ts raises it by model size (a 70b prefill can
 *  legitimately take minutes). */
const CLOUD_TIMEOUT_MS = 20_000;
const LOCAL_TIMEOUT_MS = 120_000;

/** Hard ceiling on headroom-inflated max_tokens for thinking models.
 *  Local throughput is ~20-60 tok/s — an unbounded 4000×6 budget could
 *  generate for ten minutes. 8192 tokens ≈ 2-7 min, inside even the
 *  longest profile timeout. */
const MAX_THINKING_TOKENS_CAP = 8192;

// Track consecutive failures for health reporting
let consecutiveLlmFailures = 0;

/** Google's deprecation notice: from Gemini 3.6, sampling parameters are
 *  fixed at their defaults (custom values have no effect), and upcoming
 *  models reject them. Older Gemini models still honor temperature, so the
 *  bot keeps its tuning there. An alias or a future naming takes the new
 *  rules. Exported for the adapter test. */
export function geminiHonorsSampling(model: string): boolean {
  const version = /^(?:models\/)?gemini-(\d+)\.(\d+)/.exec(model.trim().toLowerCase());
  if (!version) return false;
  const major = Number(version[1]);
  const minor = Number(version[2]);
  return major < 3 || (major === 3 && minor < 6);
}

/** Fold system content into the first user turn — Gemma's convention for
 *  models without a native system role. Pure: returns a new array. */
function foldSystem(messages: LlmMessage[]): LlmMessage[] {
  const sys = messages.find((m) => m.role === "system");
  if (!sys) return messages;
  const rest = messages.filter((m) => m !== sys);
  const firstUser = rest.findIndex((m) => m.role === "user");
  if (firstUser === -1) return [{ role: "user", content: sys.content }, ...rest];
  return rest.map((m, i) =>
    i === firstUser ? { role: "user" as const, content: `${sys.content}\n\n${m.content}` } : m,
  );
}

export async function chatCompletion(
  rawConfig: ProviderConfig,
  request: LlmRequest,
): Promise<LlmResponse> {
  // Belt-and-braces: call sites wrap their configs in resolveLlm(), but
  // apply the local override here too when the caller passed a bare
  // cloud config — idempotent when already resolved, and it guarantees
  // no code path can accidentally bill the cloud account while a local
  // target is configured.
  const config = rawConfig.baseUrl ? rawConfig : resolveLlm(rawConfig);

  // Local-model tuning profile — see llm/profiles.ts. Null on the cloud
  // path, so everything below it is a no-op for Gemini: same payload
  // keys, same sampling, byte-identical request.
  const profile = config.baseUrl ? resolveLocalProfile(config.model) : null;
  const creative = request.mode === "creative";

  const baseMaxTokens = request.maxTokens ?? 250;
  const effectiveMaxTokens = profile?.thinking
    ? Math.min(
        Math.max(
          Math.round(baseMaxTokens * profile.thinkingHeadroomMult),
          profile.thinkingMaxTokensFloor,
        ),
        MAX_THINKING_TOKENS_CAP,
      )
    : baseMaxTokens;

  const payload: Record<string, unknown> = {
    model: config.model,
    messages: profile?.foldSystem ? foldSystem(request.messages) : request.messages,
    max_tokens: effectiveMaxTokens,
  };
  // Local models always take a temperature. Gemini 3.6 and later ignore it,
  // and upcoming Gemini models reject it with a 400, so the cloud path sends
  // it only to models that still honor it.
  if (config.baseUrl || geminiHonorsSampling(config.model)) {
    payload.temperature = creative && profile
      ? profile.temperature
      : (request.temperature ?? 0.9);
  }
  if (profile) {
    if (profile.topP !== undefined) payload.top_p = profile.topP;
    // Repetition penalties are creative-only: penalizing repeated tokens
    // on JSON output risks mangling keys and braces on weaker models.
    if (creative && profile.frequencyPenalty !== undefined) payload.frequency_penalty = profile.frequencyPenalty;
    if (creative && profile.presencePenalty !== undefined) payload.presence_penalty = profile.presencePenalty;
    // Ollama turns thinking ON by default for reasoning-capable models
    // (Gemma 4, Qwen3, R1 distills) when the `think` field is omitted.
    // The trace generates against the same max_tokens budget as the
    // reply, so a 500-token cap dies inside reasoning: the visible text
    // truncates, or the trace never closes and the containment strip
    // below deletes the entire completion. Families the table marks
    // non-thinking say so explicitly; thinking families keep the
    // default (on) and get headroom instead. Servers that don't know
    // the field reject it with a 400 — compatFallback below strips it.
    if (!profile.thinking) payload.think = false;
  }

  // Retry 503/429/500s with exponential backoff. Gemini free tier 503s
  // frequently at peak hours, and the bot should never silently deny, so we
  // try a few times before giving up. The backoffs add 1.6 s at most, so chat
  // doesn't feel stalled.
  const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
  const MAX_ATTEMPTS = 3;
  const BACKOFFS_MS = [400, 1200];

  let res: Response | null = null;
  let lastErrBody = "";
  const endpoint = config.baseUrl ? `${config.baseUrl}/chat/completions` : GEMINI_ENDPOINT;
  // No Authorization header on the local path — Ollama and friends don't
  // want one, and an empty Bearer is noise some servers reject.
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (!config.baseUrl && config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  const timeoutMs = profile?.timeoutMs ?? (config.baseUrl ? LOCAL_TIMEOUT_MS : CLOUD_TIMEOUT_MS);

  // Gemma has no native system turn. The profile usually folds proactively
  // (foldSystem: true); compatFallback also folds reactively for models the
  // table doesn't know: some servers (llama.cpp server, LM Studio depending
  // on build) hard-reject the system role with a 400. The same fallback
  // strips the Ollama-only `think` field when a server rejects unknown
  // fields — both incompatibilities surface as a local 400, so one retry
  // with both mitigations covers either without a second round trip.
  function compatFallback(p: Record<string, unknown>): Record<string, unknown> {
    const next = { ...p };
    let changed = false;
    if ("think" in next) {
      delete next.think;
      changed = true;
    }
    const msgs = next.messages as LlmMessage[] | undefined;
    if (msgs?.some((m) => m.role === "system")) {
      next.messages = foldSystem(msgs);
      changed = true;
    }
    return changed ? next : p;
  }

  async function post(body: unknown): Promise<Response> {
    return fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  let activePayload: Record<string, unknown> = payload;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // post() rejects on network-level failure (timeout abort, connection
    // refused, DNS). Flattened to null here — without this, the raw fetch
    // error escapes chatCompletion and the formatted "timeout or
    // unreachable" message below is dead code. Not retried: a timeout
    // already waited out its full budget, and a refused connection is a
    // config problem.
    res = await post(activePayload).catch(() => null);

    // One compat retry on a local 400: strip `think` / fold the system
    // role as needed, then give up on this shape.
    if (res && res.status === 400 && config.baseUrl) {
      const fallback = compatFallback(activePayload);
      if (fallback !== activePayload) {
        activePayload = fallback;
        res = await post(activePayload).catch(() => null);
      }
    }

    if (res === null || res.ok) break;
    lastErrBody = await res.text().catch(() => "");

    if (!RETRY_STATUSES.has(res.status) || attempt === MAX_ATTEMPTS - 1) break;
    await new Promise((r) => setTimeout(r, BACKOFFS_MS[attempt] ?? 1200));
  }

  if (!res || !res.ok) {
    consecutiveLlmFailures++;
    const where = config.baseUrl ? `local llm (${config.baseUrl})` : "gemini";
    const reason = res ? `returned ${res.status}` : "failed (timeout or unreachable)";
    throw new Error(`LLM ${where} ${reason}: ${lastErrBody.slice(0, 200)}`);
  }

  consecutiveLlmFailures = 0; // reset on success

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
    model?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  };

  let text = data.choices?.[0]?.message?.content?.trim() || "";
  // Reasoning-trace containment: local reasoning models (R1 distills,
  // Qwen3 thinking, gpt-oss via some frontends) inline <think> blocks in
  // content. Strip here — before any consumer parses it — so JSON action
  // parsing, compaction, and the reply gate all see clean output. The
  // reply gate re-strips as defense in depth. Unclosed block = truncated
  // generation; everything after it is reasoning.
  text = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/i, "")
    .trim();
  const usage = data.usage;

  // Normalize finish_reason — Gemini's OpenAI-compat layer returns
  // "stop"/"length"/"content_filter"/"tool_calls". Unknown values flatten
  // to null so callers don't have to case on edge strings.
  const rawFinish = data.choices?.[0]?.finish_reason;
  const finishReason: LlmResponse["finishReason"] =
    rawFinish === "stop" || rawFinish === "length" ||
    rawFinish === "content_filter" || rawFinish === "tool_calls"
      ? rawFinish
      : null;

  return {
    text,
    model: data.model || config.model,
    tokensUsed: usage
      ? { prompt: usage.prompt_tokens || 0, completion: usage.completion_tokens || 0, total: usage.total_tokens || 0 }
      : null,
    finishReason,
  };
}
