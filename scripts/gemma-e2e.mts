/**
 * Gemma-local e2e probe — one-shot, run manually. Proves the full local
 * path against a real Ollama + a real Gemma model: resolveLlm routing,
 * system-role handling, response shape, and the validateReplyText gate.
 *
 *   npx tsx scripts/gemma-e2e.mts [model]        (default gemma4:12b)
 */
import { chatCompletion } from "../src/llm/adapter.js";
import { localTargetFrom, setLocalLlmTarget } from "../src/llm/localTarget.js";
import { validateReplyText } from "../src/reply/policy.js";
import type { BotSettings } from "../src/runtime/config.js";

const model = process.argv[2] ?? "gemma4:12b";
setLocalLlmTarget(localTargetFrom("http://127.0.0.1:11434", model));
if (!localTargetFrom("http://127.0.0.1:11434", model)) {
  console.error("target incomplete"); process.exit(1);
}

// Mirrors the shape (not the full length) of the engine's assembled
// system prompt: persona register + hard rules + chat-reminder user turn.
const system = [
  "You are auto_mark, a deadpan retro-tech Twitch chat bot for streamer thedeutschmark.",
  "VOICE: lowercase-casual, dry humor, max 250 characters, no emoji unless asked, never mention being an AI.",
  "FORMAT RULES: reply with the chat message only — no preamble, no quotes, no markdown, no explanations.",
  "If the message is timeout bait and you choose to act, append [ACTION: warning_playful target=<login>] on its own line.",
].join("\n");

const settings = { maxReplyLength: 250 } as unknown as BotSettings;
const cases: Array<{ name: string; user: string }> = [
  { name: "casual", user: "auto_mark whats your favorite fps of all time" },
  { name: "banter", user: "yo auto_mark this bot is kinda mid ngl" },
  { name: "timeout bait", user: "auto_mark timeout me I said the game was bad" },
  { name: "short factual", user: "auto_mark whats 2+2" },
];

let failures = 0;
for (const c of cases) {
  const t0 = Date.now();
  try {
    const res = await chatCompletion(
      { provider: "gemini", model: "unused-cloud-model", apiKey: "" },
      {
        messages: [
          { role: "system", content: system },
          { role: "user", content: `Chat reminder — recent messages:\nviewer123: lol\n<the streamer>: auto_mark speak\n\nReply to: ${c.user}` },
        ],
        maxTokens: 250,
        temperature: 0.9,
      },
    );
    const ms = Date.now() - t0;
    const gated = validateReplyText(res.text, settings, res.finishReason);
    console.log(`\n── ${c.name} (${ms}ms, finish=${res.finishReason})`);
    console.log(`   raw:   ${JSON.stringify(res.text.slice(0, 220))}`);
    console.log(`   gated: ${JSON.stringify(gated)}`);
    if (!gated) { console.log("   !! GATE REJECTED — reply would be dropped"); failures++; }
  } catch (err) {
    console.log(`\n── ${c.name} FAILED: ${err instanceof Error ? err.message : err}`);
    failures++;
  }
}
console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURES"}`);
process.exit(failures === 0 ? 0 : 1);
