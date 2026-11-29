/**
 * Heuristic reply-length tier. Cheap, deterministic, no LLM call — picks how
 * long the reply should be from signal in the message. Swapped into HARD RULE
 * #1 by the prompt assembler. Thresholds are tunable; the eval harness is the
 * place to refine them, not vibes.
 */
export type LengthTier = "short" | "medium" | "long";

const INTERROGATIVE = /\b(what|whats|why|how|when|who|whose|where|which|can you|could you|do you|did you|are you|is it|should i|tell me|explain)\b/i;
const IDENTITY_PROBE = /\b(are you (alive|real|sentient|conscious|a bot|an ai|human)|you a bot|what (model|are you)|which model|is this an ai|do you (think|feel|dream))\b/i;

export function classifyLengthTier(message: string, hasViewerContext: boolean): LengthTier {
  const text = message.trim();
  const wordCount = text.split(/\s+/).filter((w) => w.length > 0).length;
  const isQuestion = text.includes("?") || INTERROGATIVE.test(text);

  // Identity probes deserve a witty, non-hollow reply — but not an essay.
  if (IDENTITY_PROBE.test(text)) return "medium";

  if (isQuestion) {
    // A long, substantive question earns a real answer.
    return wordCount >= 14 ? "long" : "medium";
  }

  // Non-questions default terse (the persona is measured). Engage a bit more
  // only when there's something specific to engage AND the message has heft.
  if (hasViewerContext && wordCount >= 10) return "medium";
  return "short";
}
