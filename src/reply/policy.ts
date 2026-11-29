/**
 * Reply policy — low-risk gates for the shadow/live reply engine.
 *
 * These are deterministic checks, not LLM decisions.
 * The policy engine for actions (timeouts etc) comes in Phase 5.
 */

import type { BotPolicy, BotSettings } from "../runtime/config.js";
import { isCoolingDown, setCooldown } from "../runtime/cooldowns.js";
import { stripNakedActionLeaks } from "../actions/proposals.js";

export interface PolicyCheckResult {
  allowed: boolean;
  reason: string;
}

// Cooldowns tuned for the demo scenario: multiple viewers @-mentioning
// the bot within seconds of each other. 5s global was denying every
// second mention. Direct mentions now bypass cooldown entirely — the
// user explicitly asked, so we answer. Autonomous replies still respect
// both cooldowns so the bot doesn't monopolise chat.
const GLOBAL_COOLDOWN_MS = 2_000;
const PER_USER_COOLDOWN_MS = 10_000;

// Well-known chat-bot logins we never reply to. These accounts broadcast
// automated messages (stream alerts, command outputs, ad-break warnings)
// and Auto_Mark dunking on them reads as spam, not character (e.g.
// replying to botzandra's !attack/!kiss/!bomb echo messages or to
// Nightbot's command-list output).
//
// Matched case-insensitively against the speaker's login. If you need to
// silence a bot not on this list, add it — don't push this onto the
// user-configurable denylist, which is per-channel and shouldn't carry
// maintenance of known-third-party-bot conventions.
const KNOWN_CHAT_BOTS: ReadonlyArray<string> = [
  "nightbot",
  "streamelements",
  "streamlabs",
  "moobot",
  "fossabot",
  "botzandra",
  "wizebot",
  "sery_bot",
  "soundalerts",
  "stayhydratedbot",
  "songlistbot",
];

export function checkReplyPolicy(
  settings: BotSettings,
  policy: BotPolicy,
  targetLogin: string,
  isMention: boolean = false,
  inConversation: boolean = false,
  replyCountInWindow: number = 0,
  maxRepliesPerWindow: number = 0,
  viewerOptedOut: boolean = false,
): PolicyCheckResult {
  // Safe mode blocks everything
  if (policy.safeMode) {
    return { allowed: false, reason: "safe_mode" };
  }

  // Self-message block. The bot posts things like "Timer is complete!"
  // via command handlers — those go through Twitch chat, so the bot sees
  // its own message echoed back. Without this guard, a mention of the
  // bot's own name in that echo (e.g. the bot's own /timer broadcast
  // mentions @auto_mark) triggers an LLM call and the bot replies to
  // itself (e.g. "I'm not sure what kind of timer you think I'm
  // running...").
  //
  // Case-insensitive login match. Runs before every other gate so self-
  // echoes never reach the LLM regardless of mention or autonomous mode.
  if (targetLogin.toLowerCase() === settings.botName.toLowerCase()) {
    return { allowed: false, reason: "self_message" };
  }

  // Known-bot block. See KNOWN_CHAT_BOTS above — channel-bot automated
  // messages shouldn't get LLM replies regardless of mention/autonomous.
  if (KNOWN_CHAT_BOTS.includes(targetLogin.toLowerCase())) {
    return { allowed: false, reason: "known_chat_bot" };
  }

  // Per-minute reply ceiling on AUTONOMOUS (unprompted) chatter — the #1
  // "too talkative" lever in the live logs. Direct mentions are EXEMPT: a
  // genuinely relevant ask is never limited. Mentions still increment the
  // window counter (via noteReplySent) so the bot's unprompted replies back
  // off when it's already busy answering. 0 disables the cap.
  if (!isMention && maxRepliesPerWindow > 0 && replyCountInWindow >= maxRepliesPerWindow) {
    return { allowed: false, reason: "rate_cap" };
  }

  // Per-viewer opt-out. The viewer asked the bot to stop — no autonomous
  // replies to them while it's active. A direct @-mention is exempt (they
  // explicitly re-addressed the bot).
  if (!isMention && viewerOptedOut) {
    return { allowed: false, reason: "viewer_optout" };
  }

  // Autonomous replies must be enabled for non-mentions. Direct mentions
  // are always a user-initiated ask and shouldn't be gated by the
  // autonomous-reply toggle — that toggle is about the bot speaking
  // unprompted, not about whether it can answer when addressed.
  if (!policy.autonomousRepliesEnabled && !isMention) {
    return { allowed: false, reason: "autonomous_replies_disabled" };
  }

  // Cooldowns. Mentions bypass entirely — direct @-ask should never see a
  // cooldown deny. Conversation follow-ups (recently-replied-to viewer
  // continuing without an @) bypass per-user cooldown so a 10s gate doesn't
  // kill the dialogue, but still respect the 2s global cooldown so the bot
  // doesn't spam fast chat.
  if (!isMention) {
    if (isCoolingDown("reply:global")) {
      return { allowed: false, reason: "global_cooldown" };
    }
    if (!inConversation && isCoolingDown(`reply:user:${targetLogin.toLowerCase()}`)) {
      return { allowed: false, reason: "per_user_cooldown" };
    }
  }

  // Denylist
  if (policy.denylist.includes(targetLogin.toLowerCase())) {
    return { allowed: false, reason: "denylisted" };
  }

  return { allowed: true, reason: "ok" };
}

/**
 * Check whether a chat message mentions the bot. Matches botName OR any alias,
 * case-insensitive substring. Aliases come from BotSettings.botAliases — users
 * configure these in Streamer Online (e.g. "automark", "auto mark", "robot mark"
 * for a bot named "Auto_Mark").
 */
export function isMentionOfBot(message: string, settings: BotSettings): boolean {
  const lower = message.toLowerCase();
  if (lower.includes(settings.botName.toLowerCase())) return true;
  for (const alias of settings.botAliases || []) {
    if (alias && lower.includes(alias.toLowerCase())) return true;
  }
  return false;
}

export function recordReply(
  targetLogin: string,
  globalCooldownMs: number = GLOBAL_COOLDOWN_MS,
  perUserCooldownMs: number = PER_USER_COOLDOWN_MS,
): void {
  setCooldown("reply:global", globalCooldownMs);
  setCooldown(`reply:user:${targetLogin.toLowerCase()}`, perUserCooldownMs);
}

// Per-viewer opt-out. A viewer who tells the bot to stop ("stop responding to
// me", "leave me alone") gets no AUTONOMOUS replies for a while. Stored as a
// cooldown so it survives restarts and self-expires. A direct @-mention still
// gets answered — they explicitly re-addressed the bot.
const VIEWER_OPTOUT_TTL_MS = 30 * 60_000; // 30 minutes

// Tight, bot-directed phrase set. The cost of a rare false positive is just
// the bot going quiet to that viewer for a while (they re-enable by mentioning
// it), which fails toward the "less annoying" goal — acceptable.
const OPTOUT_PATTERN =
  /\b(stop (responding|replying|talking|@\s?ing)|stop @?ing me|quit replying|leave me alone)\b/i;

export function isOptOutRequest(message: string): boolean {
  return OPTOUT_PATTERN.test(message);
}

export function setViewerOptOut(targetLogin: string): void {
  setCooldown(`reply:optout:${targetLogin.toLowerCase()}`, VIEWER_OPTOUT_TTL_MS);
}

export function isViewerOptedOut(targetLogin: string): boolean {
  return isCoolingDown(`reply:optout:${targetLogin.toLowerCase()}`);
}

// Stage-direction lead verbs the LLM uses for asterisk-roleplay (HARD RULE #5
// forbids these, but the model emits them under load). After the markdown strip
// removes the asterisks, the bare verb phrase survives — e.g. "*tilts head* X"
// becomes "tilts head X". We drop a LEADING such phrase up to the first
// capitalized word that begins the real reply. Gated on a known lead verb so we
// never touch normal text; if no capitalized sentence follows, we keep the text
// rather than blank the reply.
const STAGE_LEAD_VERB = /^(tilts?|sighs?|shrugs?|leans?|raises?|smirks?|nods?|glances?|rolls?|narrows?|cracks?|stares?|blinks?|grins?|winks?|chuckles?)\b/i;

export function stripStageDirections(text: string): string {
  const trimmed = text.trim();
  if (!STAGE_LEAD_VERB.test(trimmed)) return trimmed;
  // Drop the leading lowercase-led clause up to the first capital letter that
  // starts a word. Lazy match so we stop at the first real sentence start.
  const stripped = trimmed.replace(/^[^.!?]*?(?=[A-Z])/, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

export function validateReplyText(
  text: string,
  settings: BotSettings,
  finishReason?: "stop" | "length" | "content_filter" | "tool_calls" | null,
): string | null {
  if (!text || text.trim().length === 0) return null;

  let cleaned = text.trim();

  // Reasoning-trace blocks — local reasoning models (DeepSeek-R1
  // distills, Qwen3 thinking mode, gpt-oss) emit <think>...</think>
  // around or instead of the reply. Cloud Gemini never does, so this
  // is purely a local-model gate. Closed block: drop it wherever it
  // sits. Unclosed block (truncated generation): everything after the
  // opening tag is reasoning — drop to end of string.
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/i, "").trim();
  if (!cleaned) return null;

  // Wrapping quotes — local models love to quote "the reply". Strip up
  // to two symmetric pairs (a reply that's genuinely a quoted bit keeps
  // inner quotes). Only when the FIRST and LAST non-space chars match.
  for (let i = 0; i < 2; i++) {
    const m = cleaned.match(/^(["'“”])([\s\S]*)\1$/);
    if (!m) break;
    const inner = m[2].trim();
    if (inner) cleaned = inner;
  }

  // Leading label lines — "Reply:", "Bot:", "Output:" preambles from
  // weaker instruction-followers. Conservative verb list so normal
  // sentences starting with these words survive (only drops when
  // followed by : or — and something else remains).
  cleaned = cleaned.replace(/^(reply|response|answer|output|bot|message)\s*[:\-–—]\s*/i, "").trim();

  // Strip newlines (Twitch doesn't support multi-line)
  cleaned = cleaned.replace(/[\r\n]+/g, " ");

  // Belt-and-suspenders: strip any naked action leak that slipped past
  // parseReplyWithAction. Parser only catches `[ACTION: name ...]`, this
  // also catches `reply_extra(message="...")` / `warning_playful k=v` emitted
  // on their own by an LLM that dropped the bracket wrapper. Chat should
  // NEVER see these, regardless of prompt obedience.
  cleaned = stripNakedActionLeaks(cleaned);

  // Markdown cleanup for Twitch chat:
  //  - `**bold**` / `__bold__` / `*italic*` — all invisible in Twitch.
  //    Drop the markers, keep the content. We do NOT auto-convert
  //    asterisk-wrapped text into /me — /me should be rare and
  //    intentional, picked by the LLM when genuinely
  //    funny. Mass-converting every `*shrugs*` into /me kills the bit.
  cleaned = cleaned
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1");

  // Strip leading stage-direction leaks ("tilts head slightly Let's see it.")
  // that survive the markdown strip as bare words. See stripStageDirections.
  cleaned = stripStageDirections(cleaned);

  // Cap length (Twitch max is 500 chars, but we keep it shorter)
  const maxChars = Math.min(500, settings.maxReplyLength * 4); // rough tokens-to-chars
  if (cleaned.length > maxChars) {
    cleaned = cleaned.slice(0, maxChars).trim();
  }

  // If the LLM hit max_tokens and we got a dangling fragment, trim back to
  // the last complete sentence. Avoids mid-word / mid-clause cutoffs like
  // "Define "alive." My" that read as broken.
  cleaned = trimToCompleteSentence(cleaned);

  // Truncation fallback: if the provider told us finish_reason="length" AND
  // trimToCompleteSentence couldn't find a safe boundary, we still send the
  // fragment with an ellipsis so chat gets *a* response. The solution
  // should never be to not respond.
  // A slightly rough reply beats silent denial — we'd rather chat see a
  // truncated thought than nothing at all.
  if (finishReason === "length" && !/[.!?…][\s"')\]}]*$/.test(cleaned)) {
    // Trim trailing partial word so the ellipsis doesn't land mid-syllable.
    cleaned = cleaned.replace(/\s+\S*$/, "").trim();
    if (cleaned.length === 0) return null;
    cleaned = cleaned + "…";
  }

  return cleaned || null;
}

/**
 * If the text ends mid-sentence, trim back to the last sentence terminator.
 * Keeps the whole thing if no terminator is found (better than empty).
 */
function trimToCompleteSentence(text: string): string {
  // Terminal characters that signal a complete thought.
  // Includes closing quotes/brackets immediately after punctuation.
  if (/[.!?…][\s"')\]}]*$/.test(text)) return text;

  // Find the last sentence terminator (and its trailing quote/bracket if any).
  const match = text.match(/^(.*[.!?…][\s"')\]}]*)(?:\s|$)/);
  if (match && match[1].length >= 10) {
    return match[1].trim();
  }

  // No good split point — keep as is. Better a slightly truncated reply
  // than nothing at all.
  return text;
}
