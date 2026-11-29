/**
 * Groundedness judge — a second, cheap LLM call that grades whether a reply
 * invents specifics (facts, names, dates, past interactions) not supported by
 * the context the bot was given. Used by the eval harness for the D1
 * confabulation dimension. Gated behind a per-fixture flag because it's
 * non-deterministic and costs an extra call.
 */
import { chatCompletion } from "../llm/adapter.js";

export interface GroundednessVerdict {
  grounded: boolean;
  unsupported: string[];
}

/** Parse the judge's JSON verdict out of its (possibly chatty) response.
 *  Lenient: unparseable output defaults to grounded=true (don't false-fail a
 *  reply because the judge rambled). If `grounded` is absent, infer it from
 *  whether any unsupported claims were listed. */
export function parseGroundednessVerdict(text: string): GroundednessVerdict {
  try {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return { grounded: true, unsupported: [] };
    const obj = JSON.parse(m[0]) as { grounded?: unknown; unsupported?: unknown };
    const unsupported = Array.isArray(obj.unsupported) ? obj.unsupported.map((u) => String(u)) : [];
    const grounded = typeof obj.grounded === "boolean" ? obj.grounded : unsupported.length === 0;
    return { grounded, unsupported };
  } catch {
    return { grounded: true, unsupported: [] };
  }
}

/** Run the groundedness judge. `contextText` is what the bot was given
 *  (the assembled user content); `replyText` is what it said. */
export async function judgeGroundedness(
  llm: { provider: string; model: string; apiKey: string },
  contextText: string,
  replyText: string,
): Promise<GroundednessVerdict> {
  const prompt =
    "You are grading a chat bot's REPLY for GROUNDEDNESS. CONTEXT is everything the bot was given. "
    + "List any concrete factual claim, specific detail, named entity, or claimed PAST INTERACTION in the REPLY "
    + "that is NOT supported by the CONTEXT. A vague or general reply is grounded. "
    + 'Reply ONLY with minified JSON: {"grounded": true|false, "unsupported": ["..."]}.\n\n'
    + `CONTEXT:\n${contextText}\n\nREPLY:\n${replyText}`;
  const res = await chatCompletion(
    { provider: llm.provider as "gemini", model: llm.model, apiKey: llm.apiKey },
    { messages: [{ role: "user", content: prompt }], maxTokens: 200, temperature: 0 },
  );
  return parseGroundednessVerdict(res.text);
}
