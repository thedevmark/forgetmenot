/**
 * Local-LLM target — one module-owned override for every LLM call.
 *
 * When set (config.json llmBaseUrl + llmLocalModel, or the local setup
 * page), ALL runtime LLM calls — replies, mention upgrades, research
 * re-runs, memory compaction, music picks — go to the user's local
 * OpenAI-compatible server instead of Gemini. Ollama is the reference
 * implementation (http://localhost:11434, /v1/chat/completions), but
 * anything speaking that dialect works: LM Studio, llama.cpp server,
 * vLLM, Jan.
 *
 * Trade-off the caller inherits: a single local model serves every
 * tier. Cloud routing picks flash-lite for chatter and pro for
 * reasoning; locally the user's one model IS every tier, so pick
 * generously (see the docs page for per-VRAM recommendations).
 */

export interface LocalLlmTarget {
  /** Server root, e.g. "http://localhost:11434". /v1 is appended when
   *  missing so both Ollama roots and full /v1 prefixes work. */
  baseUrl: string;
  /** Model name on the server, e.g. "qwen3:14b". */
  model: string;
}

export interface CloudLlmConfig {
  provider: "gemini";
  model: string;
  apiKey: string;
}

export type ResolvedLlmConfig = CloudLlmConfig & { baseUrl?: string };

let target: LocalLlmTarget | null = null;

export function setLocalLlmTarget(next: LocalLlmTarget | null): void {
  target = next;
}

export function getLocalLlmTarget(): LocalLlmTarget | null {
  return target;
}

/** Normalize a user-entered base URL to a full OpenAI-compatible root. */
export function normalizeLlmBaseUrl(raw: string): string {
  let url = raw.trim().replace(/\/+$/, "");
  if (!/\/v\d+$/.test(url)) url += "/v1";
  return url;
}

/**
 * Resolve the config a call should use. Local target wins outright —
 * the cloud model/apiKey are ignored so a local setup never bills and
 * never touches Google. Empty apiKey is intentional: local servers
 * don't want a Bearer header at all.
 */
export function resolveLlm(cloud: CloudLlmConfig): ResolvedLlmConfig {
  if (!target) return cloud;
  return { provider: cloud.provider, model: target.model, apiKey: "", baseUrl: target.baseUrl };
}

/** Build the target from a raw config pair; null when incomplete. */
export function localTargetFrom(baseUrl: string, model: string): LocalLlmTarget | null {
  const url = baseUrl.trim();
  const m = model.trim();
  if (!url || !m) return null;
  return { baseUrl: normalizeLlmBaseUrl(url), model: m };
}
