/**
 * Per-model local-LLM tuning profiles.
 *
 * The cloud path (Gemini Flash) has months of live tuning behind its
 * sampling: temperature 0.9 on Flash's flat logits, no penalties, tight
 * max_tokens. That combination is WRONG for most local models — a 12b
 * at 0.9 rambles past the SHAPE caps, repeats openers, and thinking
 * models (Qwen3, R1 distills) burn the whole max_tokens budget inside
 * <think> and return an empty reply that the gate silently drops.
 *
 * This module resolves a concrete profile from the model tag alone
 * (family + size, e.g. "gemma4:12b") and the adapter applies it ONLY
 * when a local target routes the call. The Gemini path never consults
 * this file — its payload stays byte-identical.
 *
 * Resolution order:
 *   family base (table below, longest-prefix match)
 *   → size modifier (small models get tighter sampling + longer
 *     timeouts; big models get slack)
 *   → "*" override (config.json llmProfileOverrides — applies to all)
 *   → exact-model override ("gemma4:12b" — most specific wins)
 *
 * Everything is a starting point: any field can be overridden from
 * config.json without a code change, and the resolved profile is
 * logged once per change so the operator can see what applied.
 */

export interface LocalLlmProfile {
  /** Human-readable family name for logs. */
  label: string;
  /** Model inlines <think>…</think> reasoning in content. Adapter strips
   *  it, but max_tokens must leave headroom or the visible reply (or the
   *  JSON payload) never materializes. */
  thinking: boolean;
  /** No native system role — fold system into the first user turn
   *  proactively instead of waiting for the server's 400. */
  foldSystem: boolean;
  /** Replaces the call-site temperature on CREATIVE calls only
   *  (replies, research re-runs, music picks). Deterministic calls
   *  (JSON extraction, summaries) keep their low site temperature. */
  temperature: number;
  /** Sent as top_p. Applies to both call modes. */
  topP?: number;
  /** Sent as frequency_penalty. CREATIVE calls only — penalizing token
   *  repetition on JSON output risks mangling repeated keys/braces. */
  frequencyPenalty?: number;
  /** Sent as presence_penalty. CREATIVE calls only, same reason. */
  presencePenalty?: number;
  /** max_tokens multiplier for thinking models. Applied to ALL calls. */
  thinkingHeadroomMult: number;
  /** Absolute max_tokens floor for thinking models. Applied to ALL calls. */
  thinkingMaxTokensFloor: number;
  /** Per-request timeout. Scaled by size tier — a 70b on a single GPU
   *  legitimately takes minutes on a 1500-token prefill. */
  timeoutMs: number;
}

/** What config.json may pin per model. Label is cosmetic and ignored. */
export type LocalLlmProfileOverride = Partial<Omit<LocalLlmProfile, "label">>;

// ── Family table ──
// Values follow each family's own usage guidance where it exists
// (Qwen3 recommends temp 0.7 / top_p 0.8 for thinking mode; DeepSeek R1
// recommends temp 0.6, top_p 0.95, and explicitly advises AGAINST
// repetition penalties and system prompts), bent toward this pipeline's
// need: terse, chat-native replies under hard shape constraints.
const FAMILY_PROFILES: Record<string, Omit<LocalLlmProfile, "timeoutMs">> = {
  // Gemma 2/3 — no system role (fold), no thinking. Gemma 4 DOES think
  // by default in Ollama when the `think` field is omitted; the adapter
  // sends think:false for every family marked thinking:false here, so
  // Gemma 4 rides this row with its reasoning off and the site's
  // max_tokens budget reserved for the visible reply. Chatty and opener-
  // repetitive by default; penalties do real work here. Official creative
  // sampling (temp ~1.0, top_p 0.95) suits long-form prose, not
  // one-sentence chat discipline.
  gemma: {
    label: "gemma", thinking: false, foldSystem: true,
    temperature: 0.7, topP: 0.9, frequencyPenalty: 0.3, presencePenalty: 0.2,
    thinkingHeadroomMult: 1, thinkingMaxTokensFloor: 0,
  },
  // Qwen3 — thinking by default in Ollama (<think> inline). Needs budget
  // headroom on every call or the visible reply is empty.
  qwen3: {
    label: "qwen3", thinking: true, foldSystem: false,
    temperature: 0.7, topP: 0.8, frequencyPenalty: 0.3,
    thinkingHeadroomMult: 6, thinkingMaxTokensFloor: 2048,
  },
  // Qwen2.5 family — non-thinking instruct models.
  qwen2: {
    label: "qwen2.5", thinking: false, foldSystem: false,
    temperature: 0.7, topP: 0.9, frequencyPenalty: 0.25, presencePenalty: 0.15,
    thinkingHeadroomMult: 1, thinkingMaxTokensFloor: 0,
  },
  // DeepSeek R1 (+ distills) — heavy reasoners. No penalties (family
  // guidance says they degrade R1), no system role (R1 ignores it).
  "deepseek-r1": {
    label: "deepseek-r1", thinking: true, foldSystem: true,
    temperature: 0.6, topP: 0.95,
    thinkingHeadroomMult: 8, thinkingMaxTokensFloor: 3072,
  },
  // DeepSeek non-R1 (v3 etc. via distills) — standard instruct behavior.
  deepseek: {
    label: "deepseek", thinking: false, foldSystem: false,
    temperature: 0.7, topP: 0.9, frequencyPenalty: 0.2,
    thinkingHeadroomMult: 1, thinkingMaxTokensFloor: 0,
  },
  // gpt-oss — reasoning model; most frontends keep reasoning out of
  // content, but through some OpenAI-compat layers it inlines. Moderate
  // headroom as insurance.
  "gpt-oss": {
    label: "gpt-oss", thinking: true, foldSystem: false,
    temperature: 0.8, topP: 0.95,
    thinkingHeadroomMult: 4, thinkingMaxTokensFloor: 2048,
  },
  // Llama 3.x / 4 — solid instruction following, mild repetition habit.
  llama: {
    label: "llama", thinking: false, foldSystem: false,
    temperature: 0.8, topP: 0.9, frequencyPenalty: 0.15,
    thinkingHeadroomMult: 1, thinkingMaxTokensFloor: 0,
  },
  // Mistral / Nemo / Magnum fine-tunes.
  mistral: {
    label: "mistral", thinking: false, foldSystem: false,
    temperature: 0.7, topP: 0.9, frequencyPenalty: 0.2,
    thinkingHeadroomMult: 1, thinkingMaxTokensFloor: 0,
  },
  // Phi — small models that drift off-format quickly; tightest sampling.
  phi: {
    label: "phi", thinking: false, foldSystem: false,
    temperature: 0.6, topP: 0.9, frequencyPenalty: 0.3, presencePenalty: 0.2,
    thinkingHeadroomMult: 1, thinkingMaxTokensFloor: 0,
  },
};

// Unknown-family models get neutral, conservative settings. Thinking is
// guessed from the name — reasoning model tags almost always say so.
const THINKING_NAME_HINT = /(^|[^a-z])(r1|qwq|gpt-oss|qwen3)([^a-z]|$)|think/i;

const DEFAULT_PROFILE: Omit<LocalLlmProfile, "timeoutMs"> = {
  label: "generic", thinking: false, foldSystem: false,
  temperature: 0.7, topP: 0.9, frequencyPenalty: 0.25, presencePenalty: 0.15,
  thinkingHeadroomMult: 4, thinkingMaxTokensFloor: 2048,
};

// ── Size tiers ──
// Parsed off the Ollama tag suffix ("12b", "30b-a3b", "3.8b"). Smaller
// models follow instructions worse (tighten sampling) and often run on
// CPU (lengthen timeout); bigger models are disciplined but slow.
// Temperature deltas are clamped to [0.5, 1.0] after the modifier.
interface SizeTier {
  tempDelta: number;
  timeoutMs: number;
}

function sizeTier(sizeInB: number): SizeTier {
  if (sizeInB <= 4) return { tempDelta: -0.1, timeoutMs: 300_000 };
  if (sizeInB <= 9) return { tempDelta: -0.05, timeoutMs: 240_000 };
  if (sizeInB <= 16) return { tempDelta: 0, timeoutMs: 180_000 };
  if (sizeInB <= 39) return { tempDelta: 0.05, timeoutMs: 240_000 };
  return { tempDelta: 0.1, timeoutMs: 300_000 };
}

/** Parse the parameter count off a model tag: "qwen3:14b" → 14,
 *  "llama3.3:70b" → 70, "phi4-mini:3.8b" → 3.8, "30b-a3b" → 30 (MoE
 *  total). Null when the tag carries no size ("gemma4:latest"). */
function parseSizeB(model: string): number | null {
  const m = model.toLowerCase().match(/(\d+(?:\.\d+)?)([bm])\b/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  return m[2] === "m" ? 0.05 : n; // million-param models land in the ≤4b tier
}

/** Split "family:tag" → family. No tag means the whole string is family. */
function familyOf(model: string): string {
  const colon = model.indexOf(":");
  return (colon === -1 ? model : model.slice(0, colon)).trim().toLowerCase();
}

/** Longest-prefix family match so "qwen3-coder:30b" hits "qwen3" and
 *  "deepseek-r1:14b" hits "deepseek-r1" (not "deepseek"). The full
 *  model string is used for the unknown-family thinking hint — reasoning
 *  tags live in the tag half ("nemotron-…:8b-think") as often as the
 *  family half. */
function matchFamily(family: string, model: string): Omit<LocalLlmProfile, "timeoutMs"> {
  if (FAMILY_PROFILES[family]) return FAMILY_PROFILES[family];
  const prefixes = Object.keys(FAMILY_PROFILES)
    .filter((k) => family.startsWith(k))
    .sort((a, b) => b.length - a.length);
  if (prefixes.length > 0) return FAMILY_PROFILES[prefixes[0]];
  const base = { ...DEFAULT_PROFILE };
  if (THINKING_NAME_HINT.test(model)) base.thinking = true;
  return base;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

// ── Overrides (config.json llmProfileOverrides) ──
let overrides: Record<string, LocalLlmProfileOverride> | null = null;

export function setLocalProfileOverrides(next: Record<string, LocalLlmProfileOverride> | null): void {
  overrides = next && Object.keys(next).length > 0 ? next : null;
}

// Log-once bookkeeping: the adapter resolves a profile on every call;
// re-logging the full line per reply would be noise. Log when the
// resolved shape changes (startup, model swap, config edit).
let lastLoggedProfile: string | null = null;

/**
 * Resolve the concrete profile for a local model tag. Pure apart from
 * the module-level override state; deterministic for a given
 * (model, overrides) pair.
 */
export function resolveLocalProfile(model: string): LocalLlmProfile {
  const raw = model.trim();
  const family = familyOf(raw);
  const base = matchFamily(family, raw);
  const size = parseSizeB(raw);
  const tier = size !== null ? sizeTier(size) : { tempDelta: 0, timeoutMs: 240_000 };

  const profile: LocalLlmProfile = {
    ...base,
    temperature: clamp(round2(base.temperature + tier.tempDelta), 0.5, 1.0),
    timeoutMs: tier.timeoutMs,
  };

  let overridden = false;
  if (overrides) {
    // Keys are hand-typed into config.json — normalize (trim + lowercase)
    // on lookup so "Gemma4:12B" and " gemma4:12b " both hit.
    const normalized = new Map(
      Object.entries(overrides).map(([k, v]) => [k.trim().toLowerCase(), v]),
    );
    const star = normalized.get("*");
    if (star) { Object.assign(profile, stripUndefined(star)); overridden = true; }
    const exact = normalized.get(raw.toLowerCase());
    if (exact) { Object.assign(profile, stripUndefined(exact)); overridden = true; }
  }

  const signature = `${raw}|${JSON.stringify(profile)}|${overridden}`;
  if (signature !== lastLoggedProfile) {
    lastLoggedProfile = signature;
    const parts = [
      `temp=${profile.temperature.toFixed(2)}`,
      profile.topP !== undefined ? `top_p=${profile.topP}` : null,
      profile.frequencyPenalty !== undefined ? `freq_pen=${profile.frequencyPenalty}` : null,
      profile.presencePenalty !== undefined ? `pres_pen=${profile.presencePenalty}` : null,
      `thinking=${profile.thinking}`,
      `fold_system=${profile.foldSystem}`,
      `timeout=${Math.round(profile.timeoutMs / 1000)}s`,
    ].filter(Boolean).join(" ");
    console.log(`[llm] local profile "${raw}" (${profile.label}${size !== null ? ` ${size}b` : ""}): ${parts}${overridden ? " [config overrides applied]" : ""}`);
  }

  return profile;
}

function stripUndefined(o: LocalLlmProfileOverride): LocalLlmProfileOverride {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v !== undefined) out[k] = v; // never let an explicit undefined clobber the profile
  }
  return out as LocalLlmProfileOverride;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
