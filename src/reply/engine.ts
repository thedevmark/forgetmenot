/**
 * Reply engine — decides whether to reply, builds prompt, calls LLM.
 *
 * Three modes:
 *   shadow        — full pipeline, writes to bot_messages, does NOT send.
 *   mentions_only — live, but only replies when bot name is mentioned.
 *   live          — full probabilistic replies.
 *
 * All blocked attempts are logged to action_logs for observability.
 * Cooldowns run in shadow mode too so cadence matches production.
 */

import { getDb } from "../db/index.js";
import { buildReplyContext, type ReplyContext } from "../memory/context.js";
import { chatCompletion, type LlmMessage } from "../llm/adapter.js";
import { getLocalLlmTarget, resolveLlm } from "../llm/localTarget.js";
import { checkReplyPolicy, isMentionOfBot, isOptOutRequest, setViewerOptOut, isViewerOptedOut, recordReply, validateReplyText } from "./policy.js";
import { resolveTier, replyChance, countWithinWindow, velocityRestraint, REPLY_CAP_WINDOW_MS, VELOCITY_WINDOW_MS, LAST_SPEAKER_BRAKE_MS, type ReplyTier } from "./tiers.js";
import { assemblePrompt, detectTimeoutBait, detectAbstractMusicAsk, detectSpecificMusicAsk, isSkipSentinel, type PromptMetrics, type PromptOptions } from "./budget.js";
import { getNowPlaying, getRecentSpeech } from "../runtime/liveContext.js";
import { trackChatMessage as trackSrChatMessage } from "../music/sr-tracker.js";
import { pickSongFromVibe } from "../music/picker.js";
import {
  shouldAutonomousChime, recordAutonomousChime,
  shouldAskedChime, recordAskedChime,
} from "../music/chime.js";
import { getRecentSrRequests } from "../music/sr-tracker.js";
import { applyPostGenFilters } from "./postprocess.js";
import { captureChatSession, isConnected, type ChatSession } from "../gateway/twitch.js";
import { parseReplyWithAction } from "../actions/proposals.js";
import { processAction } from "../actions/executor.js";
import { enforceMentionAddressee } from "./addressee.js";
import { claimsActionAccepted } from "./truthfulness.js";
import {
  getResearchProvider,
  parseResearchSentinel,
  pickResearchFallbackModel,
  pickResearchModel,
} from "../research/provider.js";
import { baitWillExecute } from "../actions/policy.js";
import type { BotSettings, RuntimeBundle } from "../runtime/config.js";
import crypto from "node:crypto";

export type EngineMode = "shadow" | "mentions_only" | "live";

export interface EngineConfig {
  mode: EngineMode;
  apiKey: string;
}

let config: EngineConfig | null = null;
let currentBundle: RuntimeBundle | null = null;

/**
 * Per-hour cap on TARS research re-runs. Each research call hits
 * the pro tier with maxTokens=4000 — roughly 5–10× the cost of a normal
 * flash-lite reply. A confused chat (or a viewer baiting factual unknowns)
 * can amplify spend by triggering the [RESEARCH:] sentinel repeatedly. The
 * cap is global rather than per-login so a single chatty viewer can't burn
 * the operator's budget by sock-puppeting from multiple accounts. Default
 * 6/hr matches the cost of ~6 expensive gemini-pro calls vs ~60 flash-lite
 * — a spend ceiling the operator can budget against.
 *
 * Counter is in-process; resets on runtime restart (acceptable — cap is a
 * spend guardrail, not a security boundary). Hour bucket = floor(now/3600s)
 * so the window slides cleanly without setInterval.
 */
const RESEARCH_PER_HOUR_CAP = 6;
let _researchHourBucket = -1;
let _researchHourCount = 0;

function checkAndConsumeResearchBudget(): boolean {
  const bucket = Math.floor(Date.now() / 3_600_000);
  if (bucket !== _researchHourBucket) {
    _researchHourBucket = bucket;
    _researchHourCount = 0;
  }
  if (_researchHourCount >= RESEARCH_PER_HOUR_CAP) {
    return false;
  }
  _researchHourCount += 1;
  return true;
}

// Reply-frequency tiers — probability, the conversation amplifier, cooldowns,
// and the per-minute reply ceiling all scale together off settings.replyFrequency.
// See ./tiers.ts (single source of truth).

// Timestamps of replies the bot actually sent, for the per-minute cap. Counts
// mentions too, so a hyped chat can't @-spam past the streamer's tier. Bounded
// in noteReplySent.
const recentReplyTimestamps: number[] = [];

// Human chat-message timestamps for velocity restraint (slow chat → quieter).
const humanMsgTimestamps: number[] = [];

// Last-speaker brake: after an unprompted autonomous reply, if no one engages
// (mention/conversation) within LAST_SPEAKER_BRAKE_MS, hold further autonomous
// replies so the bot doesn't monologue into dead chat.
let lastAutonomousReplyAt = 0;
let engagedSinceLastAutonomous = true;

// Record a sent reply: tier-scaled cooldowns + a timestamp for the rate cap.
// `wasAutonomous` (not a mention or conversation follow-up) arms the
// last-speaker brake until someone engages.
function noteReplySent(login: string, tier: ReplyTier, wasAutonomous: boolean): void {
  recordReply(login, tier.globalCooldownMs, tier.perUserCooldownMs);
  const now = Date.now();
  recentReplyTimestamps.push(now);
  if (recentReplyTimestamps.length > 256) {
    recentReplyTimestamps.splice(0, recentReplyTimestamps.length - 256);
  }
  if (wasAutonomous) {
    lastAutonomousReplyAt = now;
    engagedSinceLastAutonomous = false;
  }
}

function isInActiveConversation(twitchId: string, windowMs: number): boolean {
  if (!twitchId) return false;
  try {
    const row = getDb()
      .prepare(
        `SELECT 1 FROM bot_messages
         WHERE viewer_target_id = ?
           AND occurred_at > datetime('now', ?)
         LIMIT 1`,
      )
      .get(twitchId, `-${Math.round(windowMs / 1000)} seconds`);
    return Boolean(row);
  } catch {
    return false;
  }
}

// Re-roll path for canned-fallback recovery on mentions. Escalates to
// the pro model and TRUSTS its output.
//
// Conceptually this is the same trade Anthropic / OpenAI made with
// reasoning models: when the cheap model can't get there, you spend
// more tokens on a smarter model rather than layer more guardrails on
// the cheap one. Flash leaks AI tropes despite the prompt's hard rules;
// re-rolling on Flash with extra nag is whack-a-mole. Pro follows the
// persona reliably, so we send its output through basic Twitch chat
// compat (validateReplyText: newlines, length cap, action-leak strip)
// and skip the Flash-era substrate scrubs. The substrate scrubs exist
// because Flash needed them — Pro doesn't.
//
// The cost of not thinking of something is sending it to a higher model.
// The re-roll only fires on the rare path where surgical-strip in
// postprocess.ts already failed AND the original reply was canned, so
// the Pro spend is bounded.
//
// Reasoning-model token budget: Pro spends tokens on hidden thinking
// before the visible reply. 4000 mirrors the TARS-mode budget (~3500
// thinking, ~500 chat). Lower budgets risk an empty visible reply.
const REROLL_MODEL = "gemini-3.1-pro-preview";
const REROLL_MAX_TOKENS = 4000;

async function attemptRerollForCannedFallback(
  settings: BotSettings,
  config: { mode: EngineMode; apiKey: string },
  originalMessages: LlmMessage[],
  originalResponse: { model: string; text: string },
  isMention: boolean,
  login: string,
  message: string,
  context: ReplyContext,
): Promise<string | null> {
  try {
    const guidance: LlmMessage = {
      role: "system",
      content:
        "Your previous attempt was rejected by post-processing. Likely cause: AI-substrate language ('my circuits', 'my training', 'my programming', 'i don't have a body'), invented honorifics, or exact-duplicate of a recent reply. "
        + "Rewrite. ANSWER THE VIEWER'S ACTUAL QUESTION. No AI tropes, no references to your nature, no '/me' narration, no honorifics, no repeating recent reply shapes. "
        + "If the question is mundane (pets, food, weather, opinions), give a real direct answer in character. The viewer is owed substance — they asked, they get an answer, not a deflection. Never reply with 'Hm.' alone.",
    };
    const rerollMessages: LlmMessage[] = [...originalMessages, guidance];
    const response = await chatCompletion(
      resolveLlm({ provider: settings.aiProvider, model: REROLL_MODEL, apiKey: config.apiKey }),
      { messages: rerollMessages, maxTokens: REROLL_MAX_TOKENS, temperature: 0.85, mode: "creative" },
    );
    // Trust Pro. Run ONLY validateReplyText (Twitch chat compat — newlines,
    // length cap, action-leak strip). No substrate scrubs — those exist for
    // Flash failure modes Pro doesn't share.
    const parsed = parseReplyWithAction(response.text);
    return validateReplyText(parsed.text, settings, response.finishReason);
  } catch (err) {
    console.warn(`[reply:reroll] failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Mentions get a fuller model than autonomous probabilistic replies.
 *
 * Reasoning: direct @-mentions are user-
 * initiated asks where quality matters most and volume is bounded by
 * actual viewer demand. Probabilistic chime-ins fire on every Nth chat
 * line and need to stay cheap. Routing the two paths to different
 * models lets us spend tokens where the experience benefit is highest
 * without inflating cost on the high-volume path.
 *
 * Model choice:
 *   - mention   → the full (non-lite) flash tier derived from the
 *                 configured model. More headroom for instruction
 *                 following, cleaner register, fewer substrate /
 *                 honorific / refusal leaks observed in the user's
 *                 own A/B testing. Derived rather than hardcoded so a
 *                 Google model rotation that changes settings.aiModel
 *                 carries the mention tier with it — a hardcoded name
 *                 rots independently and 404s.
 *   - non-mention (probabilistic) → settings.aiModel (the configured
 *                 default, normally the current flash-lite). Cheap
 *                 enough for autonomous chatter.
 *
 * Token budget:
 *   The default settings.maxReplyLength=250 is tuned for flash-lite's
 *   typically short outputs. Flash-full can produce slightly longer
 *   replies; we bump to max(600, settings.maxReplyLength * 2) on
 *   mentions to prevent finish_reason="length" truncation. The
 *   downstream validateReplyText still hard-caps the visible character
 *   count at min(500, maxReplyLength * 4) so chat never sees a wall of
 *   text — the bump is purely the model's generation budget, not the
 *   send-to-chat cap.
 */
function mentionModelFor(configured: string): string {
  // gemini-3.5-flash-lite → gemini-3.5-flash (same generation, full
  // tier). Anything without a -lite suffix is already the full tier —
  // custom/unknown model names just pass through, which is always a
  // value the user's key can actually call.
  if (configured.endsWith("-lite")) return configured.slice(0, -"-lite".length);
  return configured;
}
function pickReplyModel(
  settings: { aiModel: string; maxReplyLength: number },
  isMention: boolean,
): { model: string; maxTokens: number } {
  if (isMention) {
    return {
      model: mentionModelFor(settings.aiModel),
      maxTokens: Math.max(600, settings.maxReplyLength * 2),
    };
  }
  return { model: settings.aiModel, maxTokens: settings.maxReplyLength };
}

export function initEngine(engineConfig: EngineConfig, bundle: RuntimeBundle): void {
  config = engineConfig;
  currentBundle = bundle;
  console.log(`[reply] Engine initialized (mode: ${engineConfig.mode})`);
}

export function updateBundle(bundle: RuntimeBundle): void {
  currentBundle = bundle;
}

/** Get current engine mode (used by /health and /control endpoints). */
export function getEngineMode(): EngineMode | null {
  return config?.mode || null;
}

// Pause state — when paused, mode is forced to "shadow" but previous mode is preserved.
let pausedFromMode: EngineMode | null = null;

export function isPaused(): boolean {
  return pausedFromMode !== null;
}

/** Returns the previous mode that was saved, or null if not paused. */
export function pause(): EngineMode | null {
  if (!config || pausedFromMode !== null) return pausedFromMode;
  pausedFromMode = config.mode;
  config.mode = "shadow";
  console.log(`[reply] Paused (was ${pausedFromMode})`);
  return pausedFromMode;
}

/** Returns the restored mode, or null if not paused. */
export function resume(): EngineMode | null {
  if (!config || pausedFromMode === null) return null;
  config.mode = pausedFromMode;
  const restored = pausedFromMode;
  pausedFromMode = null;
  console.log(`[reply] Resumed → ${restored}`);
  return restored;
}

/**
 * Called for every incoming chat message.
 */
export async function onChatMessage(
  login: string,
  twitchId: string,
  message: string,
): Promise<void> {
  if (!config || !currentBundle) return;
  const bundle = currentBundle;
  const chatSession = captureChatSession();
  const stillCurrent = () => currentBundle?.installationId === bundle.installationId
    && currentBundle?.broadcasterTwitchId === bundle.broadcasterTwitchId
    && currentBundle?.botAccount?.twitchId === bundle.botAccount?.twitchId
    && (config?.mode === "shadow" || chatSession.isCurrent());
  const { settings, policy } = currentBundle;

  // Music: every chat message — including the bot's own !sr echo —
  // gets passed through the !sr tracker so the picker has a vibe
  // signal to read. Cheap, returns immediately when the message
  // doesn't start with !sr. Done before any policy/mention gating
  // so even messages from known-chat-bots' !sr broadcasts (rare)
  // can contribute, and so the bot's own emissions are recorded.
  trackSrChatMessage(login, message, currentBundle.botAccount?.login || settings.botName);

  // Determine if this is a mention — checks botName plus any configured aliases
  const isMention = isMentionOfBot(message, settings);

  // Resolve the talkativeness tier once — it scales probability, the
  // conversation amplifier, cooldowns, and the per-minute cap together.
  const tier = resolveTier(settings.replyFrequency);

  // Per-viewer opt-out: if this viewer told the bot to stop, record it (TTL).
  // Opted-out viewers get no autonomous replies and no conversation follow-up;
  // a direct mention still gets answered.
  if (isOptOutRequest(message)) setViewerOptOut(login);
  const viewerOptedOut = isViewerOptedOut(login);

  const now = Date.now();

  // Chat velocity (human messages/min). Slow chat → the bot should be MORE
  // thoughtful, not a bigger share of the room.
  humanMsgTimestamps.push(now);
  if (humanMsgTimestamps.length > 256) {
    humanMsgTimestamps.splice(0, humanMsgTimestamps.length - 256);
  }
  const restraintFactor = velocityRestraint(
    countWithinWindow(humanMsgTimestamps, now, VELOCITY_WINDOW_MS),
  );

  // Should we attempt a reply?
  // Conversation continuity: if the bot replied to this viewer recently,
  // their next message is likely a follow-up. Treat it as a soft mention —
  // unless they've opted out, in which case we don't follow up either.
  const inConversation =
    !isMention && !viewerOptedOut && isInActiveConversation(twitchId, tier.convWindowMs);

  // Someone engaging with the bot clears the last-speaker brake.
  if (isMention || inConversation) engagedSinceLastAutonomous = true;
  // Last-speaker brake: the bot chimed unprompted and nobody engaged within
  // the window → hold further autonomous chatter.
  const lastSpeakerBrake =
    !engagedSinceLastAutonomous &&
    lastAutonomousReplyAt > 0 &&
    now - lastAutonomousReplyAt < LAST_SPEAKER_BRAKE_MS;

  if (!shouldAttemptReply(message, config.mode, isMention, inConversation, tier, restraintFactor, lastSpeakerBrake)) return;

  // Per-minute reply ceiling — counts every reply the bot sends, mentions
  // included, so @-spam in hyped chat can't blow past the streamer's tier.
  const repliesLastMinute = countWithinWindow(recentReplyTimestamps, now, REPLY_CAP_WINDOW_MS);

  // Policy check — mentions bypass cooldowns and the autonomous-replies gate,
  // but NOT the rate cap or opt-out. Conversation follow-ups bypass per-user
  // cooldown.
  const policyResult = checkReplyPolicy(settings, policy, login, isMention, inConversation, repliesLastMinute, tier.maxRepliesPerMin, viewerOptedOut);
  if (!policyResult.allowed) {
    logBlockedAttempt(login, twitchId, "policy", policyResult.reason, isMention);
    return;
  }

  // Fail-closed: refuse to send if credentials are stale
  const bundleExpired = new Date(currentBundle.expiresAt).getTime() < Date.now();
  if (config.mode !== "shadow" && bundleExpired) {
    logBlockedAttempt(login, twitchId, "runtime", "bundle_expired", isMention);
    return;
  }

  // Fail-closed: refuse if Twitch is disconnected (live modes only)
  if (config.mode !== "shadow" && !isConnected()) {
    logBlockedAttempt(login, twitchId, "runtime", "twitch_disconnected", isMention);
    return;
  }

  // Music ask intercept — only on direct @-mention. Specific named-song
  // asks ("play X by Y") get a short redirect to !sr; abstract vibe asks
  // ("play something chill") get answered by the picker. Skipped for
  // non-mention chat so the bot doesn't step on viewer-to-viewer talk
  // where someone happens to say "play something chill" to a friend.
  if (isMention && config.mode === "live") {
    const musicHandled = await handleMusicAsk(login, message, settings.botName, chatSession);
    if (!stillCurrent()) return;
    if (musicHandled) {
      // Music ask consumed the turn — record it as a reply for cooldown
      // and rate-limit purposes, then fire the post-message autonomous
      // chime tick (it'll be cooldown-blocked because we just chimed,
      // but the tick is cheap and gating is centralized in chime.ts).
      noteReplySent(login, tier, false);
      void maybeFireAutonomousChime();
      return;
    }
  }

  // Build context — stale filter uses memoryRetentionDays from settings so
  // notes that haven't been reconfirmed within the retention window drop
  // out of the retrieval set. Pass bot login so bot replies interleave in CHAT.
  const botLogin = currentBundle.botAccount?.login || settings.botName;
  const context = buildReplyContext(login, twitchId, 20, settings.memoryRetentionDays, botLogin);

  const willExecuteBait =
    detectTimeoutBait(message)
    && policy.funModerationEnabled
    && policy.funnyTimeoutEnabled
    && baitWillExecute(policy, login, twitchId, currentBundle?.broadcasterTwitchId);

  const nowPlaying = getNowPlaying();
  const recentSpeech = getRecentSpeech();
  const promptOptions: PromptOptions = {
    isAutonomous: !isMention,
    nowPlaying,
    recentSpeech,
  };

  // Build prompt (with token budget + prioritized drops)
  const { messages, metrics } = buildPrompt(settings, context, login, message, willExecuteBait, promptOptions);

  // One-line structured log per reply — evidence for future tuning.
  // Parseable later: estimated input tokens, stable prefix size, drops.
  console.log(
    `[llm] prompt est_in=${metrics.estimatedInputTokens} stable=${metrics.stablePrefixTokens}`
    + ` chat=${metrics.finalSectionCounts.recentChat}`
    + ` lore=${metrics.finalSectionCounts.viewerLore}`
    + ` notes=${metrics.finalSectionCounts.channelNotes}`
    + ` jokes=${metrics.finalSectionCounts.runningJokes ?? 0}`
    + ` sessions=${metrics.finalSectionCounts.recentEpisodes}`
    + (metrics.overridesFired?.length ? ` overrides=${metrics.overridesFired.join(",")}` : "")
    + (metrics.sectionsDropped.length ? ` dropped=${metrics.sectionsDropped.join(",")}` : ""),
  );

  // Context fingerprint for debugging
  const contextHash = crypto
    .createHash("sha256")
    .update(messages.map((m) => m.content).join("||"))
    .digest("hex")
    .slice(0, 12);

  try {
    // Route mentions to a fuller model (derived from settings.aiModel) with a bumped
    // maxTokens budget so we don't truncate. Probabilistic non-mention
    // replies stay on whatever's configured (typically flash-lite) for
    // cost. See pickReplyModel comment block for full reasoning.
    const reply = pickReplyModel(settings, isMention);
    console.log(`[reply] model=${reply.model} maxTokens=${reply.maxTokens} isMention=${isMention}`);
    let response = await chatCompletion(
      resolveLlm({ provider: settings.aiProvider, model: reply.model, apiKey: config.apiKey }),
      { messages, maxTokens: reply.maxTokens, temperature: 0.9, mode: "creative" },
    );
    if (!stillCurrent()) return;

    // Autonomous [SKIP] gate: when nobody @-mentioned the bot and the model
    // chose silence over filler, exit cleanly without arming cooldowns or
    // posting to chat. Logged to action_logs for live observability.
    if (!isMention && isSkipSentinel(response.text)) {
      console.log(`[reply:skip] Autonomous chime skipped for ${login} on "${message.slice(0, 60)}"`);
      try {
        getDb().prepare(`
          INSERT INTO action_logs (action_type, target_twitch_user_id, target_login, reason, policy_result, proposed_by, executed)
          VALUES ('reply_skipped', ?, ?, ?, 'skip', 'llm', 0)
        `).run(twitchId, login, `autonomous_skip: ${message.slice(0, 100)}`);
      } catch { /* non-fatal observability log */ }
      if (stillCurrent()) void maybeFireAutonomousChime();
      return;
    }

    // TARS-mode research gate. Fires only when the operator enabled
    // thinkingAllowed AND the main model emitted the [RESEARCH:] sentinel.
    // One re-run with the reasoning model. We don't loop — if the reasoning
    // model also punts, that's a real gap and we fall through to fallback
    // handling like any other short reply.
    let researchFired = false;
    let researchSource = "none";
    if (settings.thinkingAllowed) {
      const sentinel = parseResearchSentinel(response.text);
      if (sentinel && !checkAndConsumeResearchBudget()) {
        // Over the per-hour cap. Strip the sentinel from the cheap reply
        // so we don't ship a "[RESEARCH: …]" string to chat, and fall
        // through to the normal post-processing path with whatever the
        // flash model already produced. Logging this lets the operator
        // see when the cap is biting in real chat.
        console.log(`[reply] RESEARCH cap exceeded (${RESEARCH_PER_HOUR_CAP}/hr) — suppressing sentinel for "${sentinel.query.slice(0, 60)}"`);
        response = { ...response, text: response.text.replace(/\[RESEARCH:[^\]]*\]/gi, "").trim() };
      } else if (sentinel) {
        researchFired = true;
        const provider = getResearchProvider();
        const research = await provider.research(sentinel.query);
        if (!stillCurrent()) return;
        researchSource = research.source;

        // Re-assert the date header inside the research note. The reasoning
        // model (pro tier) ignores the top-of-system timeAnchor and deflects
        // 2024 F1 / Oasis questions as "future data" / "temporal spoiler".
        // Putting the anchor ALSO at the end of the prompt, right before
        // generation, catches that bleed.
        const todayHeader = `TODAY: ${new Date().toISOString().slice(0, 10)}. 2024 and 2025 events are PAST — do NOT claim they "haven't happened" or "aren't over yet". If you don't know, say "I don't know" plainly.`;
        const researchNote = research.snippets.length > 0
          ? `${todayHeader}\n\nRESEARCH CONTEXT for "${sentinel.query}":\n${research.snippets.map((s) => `• ${s}`).join("\n")}\nUse this to answer naturally. Do not cite or mention that research happened.`
          : `${todayHeader}\n\nRESEARCH CONTEXT for "${sentinel.query}": no external data available — answer from your own knowledge, or say "I don't know" if you genuinely don't. Do not mention the gap or that research happened. Keep your voice (HARD RULES still apply).`;

        // Swap the system message to strip the RESEARCH MODE block (no
        // sentinel on the re-run) and keep HARD RULES + persona intact.
        // Append the research note as a second system turn so the model
        // sees it as instruction, not chat content.
        const reasoningMessages: LlmMessage[] = [
          ...messages,
          { role: "system", content: researchNote },
        ];

        const reasoningModel = pickResearchModel();
        console.log(`[reply] TARS re-run: model=${reasoningModel} source=${researchSource} query="${sentinel.query.slice(0, 80)}"`);

        // Try the primary reasoning model, then fall back to a lighter
        // model if it 503s or returns empty text. Pro is congested enough
        // that ~5-10% of re-runs 503 even after the adapter's retries;
        // Pro's hidden-thinking budget can also fully consume max_tokens
        // on borderline queries, yielding a zero-character visible reply.
        // A mediocre Flash answer beats a silent drop on either path.
        let reasoningResult: Awaited<ReturnType<typeof chatCompletion>> | null = null;
        let reasoningError: unknown = null;
        try {
          reasoningResult = await chatCompletion(
            resolveLlm({ provider: settings.aiProvider, model: reasoningModel, apiKey: config.apiKey }),
            // Reasoning models (pro tier) spend tokens on hidden
            // thinking before they produce the visible reply. If we only
            // allot ~500 they blow the whole budget on thinking and return
            // an empty message — which looks identical to a silent failure.
            // 4000 gives thinking ~3500 and a normal chat reply ~500.
            { messages: reasoningMessages, maxTokens: 4000, temperature: 0.8, mode: "creative" },
          );
        } catch (err) {
          reasoningError = err;
        }
        if (!stillCurrent()) return;

        const primaryEmpty = reasoningResult !== null && !reasoningResult.text.trim();
        if (reasoningError !== null || primaryEmpty) {
          const fallbackModel = pickResearchFallbackModel();
          const cause = reasoningError
            ? `error: ${reasoningError instanceof Error ? reasoningError.message.slice(0, 120) : String(reasoningError).slice(0, 120)}`
            : "empty_reply";
          console.log(`[reply] TARS fallback: ${fallbackModel} (${cause})`);
          researchSource = `${researchSource}+fallback`;
          reasoningResult = await chatCompletion(
            resolveLlm({ provider: settings.aiProvider, model: fallbackModel, apiKey: config.apiKey }),
            // Flash has no hidden thinking — normal budget is fine.
            { messages: reasoningMessages, maxTokens: settings.maxReplyLength, temperature: 0.8, mode: "creative" },
          );
          if (!stillCurrent()) return;
        }

        response = reasoningResult!;
      }
    }

    // Parse reply text and optional action proposal.
    // All deterministic post-generation filters are applied through
    // applyPostGenFilters so the eval runner and the live engine share
    // one code path — any filter that lives only in this function is
    // invisible to the eval harness and will regress silently.
    const rawParsed = parseReplyWithAction(response.text);
    const rawReplyBeforeScrub = rawParsed.text;
    const filtersFired: string[] = [];
    const parsed = applyPostGenFilters(
      rawParsed,
      {
        login,
        message,
        recentReplies: context.recentBotReplies ?? [],
        botNames: [currentBundle.botAccount?.login ?? "", settings.botName, ...(settings.botAliases ?? [])],
        chatLogins: (context.recentMessages ?? []).map((m) => m.login),
        log: (m) => console.log(`[reply] ${m}`),
        onFilter: (filter) => { filtersFired.push(filter); },
      },
    );

    // Bait fallback: if the viewer explicitly demanded a timeout AND fun
    // moderation is enabled AND the LLM produced reply text but didn't
    // include the action block, synthesize the proposal in code. The
    // prompt instructs the LLM to include it, but gemini frequently
    // ignores that and just verbally agrees ('Fine, you asked for it')
    // without the [ACTION:] tag. Without this fallback the bait sequence
    // dies at the LLM step every time.
    if (
      !parsed.proposal
      && willExecuteBait
    ) {
      parsed.proposal = {
        action: "timeout_funny",
        target: login,
        targetId: twitchId,
        duration: 5,
        reason: "bait_accepted",
        confidence: 1,
      };
      console.log(`[reply] Synthesized timeout_funny proposal for ${login} (bait detected, LLM omitted action)`);
    }

    const replyText = validateReplyText(parsed.text, settings, response.finishReason);

    if (!replyText) {
      const reason =
        response.finishReason === "length" ? "truncated_reply" : "empty_reply";
      logBlockedAttempt(login, twitchId, "validation", reason, isMention);
      return;
    }

    // Write to bot_messages (always). token_usage_json gets real provider
    // counts AND our estimate/drops so we can compare them later.
    const db = getDb();
    db.prepare(`
      INSERT INTO bot_messages (reply_text, trigger_type, viewer_target_id, model_name, token_usage_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      replyText,
      isMention ? "mention" : "probabilistic",
      twitchId,
      response.model,
      JSON.stringify({
        ...(response.tokensUsed || {}),
        estInput: metrics.estimatedInputTokens,
        stablePrefix: metrics.stablePrefixTokens,
        sectionsDropped: metrics.sectionsDropped,
        finalCounts: metrics.finalSectionCounts,
        // Real SQLite row IDs the LLM actually saw — for cross-referencing
        // production replies against the eval baseline.
        retainedNoteIds: metrics.retainedNoteIds,
        overridesFired: metrics.overridesFired ?? [],
        filtersFired,
        rawReplyBeforeScrub: filtersFired.length > 0 && rawReplyBeforeScrub !== replyText
          ? rawReplyBeforeScrub.slice(0, 300)
          : undefined,
        nowPlaying: nowPlaying ? `${nowPlaying.title}${nowPlaying.artist ? " - " + nowPlaying.artist : ""}` : undefined,
        speechLines: recentSpeech.length > 0 ? recentSpeech.length : undefined,
        triggerMessage: message.slice(0, 200),
        targetLogin: login,
        contextHash,
        mode: config.mode,
        hasAction: parsed.proposal !== null,
        researchFired,
        researchSource,
      }),
    );

    // Record cooldown in ALL modes (tier-scaled) + count toward the rate cap.
    // Pure autonomous chimes (no mention, no conversation) arm the
    // last-speaker brake; mentions/follow-ups don't.
    noteReplySent(login, tier, !isMention && !inConversation);

    // Canned-fallback handling — two-tier escalation.
    // Multiple post-gen scrubs canonize parsed.text to a small set of
    // canned shorts ("Hm." / "I can't open links.") when surgical strip
    // in postprocess.ts couldn't preserve any content.
    //
    // Tier 1 (probabilistic chimes): skip the send. The viewer wasn't
    //   expecting a reply; "Hm." showing up unprompted reads as bot-noise.
    // Tier 2 (mentions): try ONE re-roll with anti-trope guidance. If the
    //   re-roll also gets stripped, send the canned "Hm." with a loud log.
    //   There is no tier-3 dry-ack list ("Go on.", "Specifics?"): that's
    //   just "Hm." with extra steps and reads as dismissive
    //   on real questions. If both surgical strip AND re-roll fail, the
    //   bot genuinely had nothing — pretending otherwise is worse.
    const CANNED_FALLBACKS = new Set(["Hm.", "I can't open links."]);
    let finalReplyText = replyText;
    if (CANNED_FALLBACKS.has(replyText.trim())) {
      if (!isMention) {
        // Tier 1 — silent skip on probabilistic
        console.log(`[reply:${config.mode}] Skipping canned fallback "${replyText}" on probabilistic chime to ${login}`);
        if (parsed.proposal && currentBundle) {
          const isShadow = config.mode === "shadow";
          processAction(parsed.proposal, currentBundle.policy, isShadow);
        }
        void maybeFireAutonomousChime();
        return;
      }

      // Tier 2 — re-roll for mentions
      console.log(`[reply:${config.mode}] Canned fallback "${replyText}" on mention from ${login} — attempting one re-roll with anti-trope guidance`);
      const rerolledText = await attemptRerollForCannedFallback(
        settings, config, messages, response, isMention, login, message, context,
      );
      if (!stillCurrent()) return;
      if (rerolledText && !CANNED_FALLBACKS.has(rerolledText.trim())) {
        console.log(`[reply:${config.mode}] Re-roll succeeded: "${rerolledText.slice(0, 80)}"`);
        finalReplyText = rerolledText;
      } else {
        // Re-roll also produced canned. Surgical strip + re-roll both
        // failed — send the canned reply as-is with a loud log so this
        // can be tracked in production. If it's frequent, the model or
        // prompt needs work; a hardcoded ack list won't fix it.
        console.warn(`[reply:${config.mode}] BOTH surgical strip AND re-roll failed for ${login} on "${message.slice(0, 60)}" — sending "${replyText}" as last resort`);
      }
    }

    // When the bot is answering a specific viewer, prepend @login so the
    // reply is visibly addressed. Skip if the LLM already @-tagged someone,
    // or if this is a /me action message — /me renders as "auto_mark ..."
    // so an @ prefix would land inside the narration text awkwardly.
    const isMeAction = /^\s*\/me\s/.test(finalReplyText);
    // On a direct mention, force the reply to address the mentioner — the LLM
    // sometimes tags a different chatter from the CHAT block (D2). Skip /me
    // lines (the @ would land inside the narration).
    const addressed = isMention && !isMeAction
      ? enforceMentionAddressee(finalReplyText, login, message)
      : finalReplyText;
    const alreadyTagged = /^\s*@/.test(addressed);
    const prefixed = isMeAction || alreadyTagged
      ? addressed
      : `@${login} ${addressed}`;

    // Send the reply
    if (config.mode === "shadow") {
      console.log(`[reply:shadow] → ${login}: ${prefixed}`);
    } else {
      chatSession.sendMessage(prefixed);
      console.log(`[reply:${config.mode}] → ${login}: ${prefixed}`);
    }

    // Process action proposal (if any). AWAITED so execution can't trail the
    // reply silently. Suppress helix's "sentenced to silence" line only when
    // the outbound reply ALREADY announces the timeout: either the bait
    // override drove an acknowledgment (willExecuteBait), or the reply text
    // itself claims the action (catches spontaneous non-bait timeouts the LLM
    // narrates). A non-bait timeout whose reply doesn't mention it still gets
    // helix's announcement, so the action is never silent and never doubled.
    //
    // Mention guard: a viewer @-mentioning the bot is asking a question. The
    // LLM is over-eager about reading mentions as "challenging your authority"
    // and proposes timeout_funny in response. Bait phrases still pass through;
    // anything else, an @-mention is an ask, not a fight to win.
    if (parsed.proposal && currentBundle) {
      const dropTimeoutOnMention =
        isMention
        && parsed.proposal.action === "timeout_funny"
        && parsed.proposal.target?.toLowerCase() === login.toLowerCase()
        && !detectTimeoutBait(message);
      if (dropTimeoutOnMention) {
        console.log(`[reply] Dropping timeout_funny on @-mention from ${login} (no bait detected) — mention is an ask, not a challenge`);
      } else {
        const isShadow = config.mode === "shadow";
        const replyAnnouncesAction = willExecuteBait || claimsActionAccepted(finalReplyText);
        await processAction(parsed.proposal, currentBundle.policy, isShadow, { suppressAnnouncement: replyAnnouncesAction });
      }
    }
  } catch (err) {
    if (!stillCurrent()) return;
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error("[reply] LLM call failed:", errMsg);
    logBlockedAttempt(login, twitchId, "llm_error", errMsg.slice(0, 200), isMention);
  }

  // Autonomous music chime tick — fired AFTER the normal reply flow so
  // the bot's chime can occasionally land in addition to whatever it
  // was already doing. Internally cooldown / probability / cap gated;
  // this call is cheap and almost always returns without firing.
  if (stillCurrent()) void maybeFireAutonomousChime();
}

/**
 * Music-ask handler. Called from onChatMessage when a direct @-mention
 * is detected and engineMode is live. Returns true if it consumed the
 * turn (sent a reply or redirect) so the caller can short-circuit the
 * normal LLM reply path.
 *
 *   SPECIFIC ask ("play X by Y"): bot redirects with a short canned
 *     "use !sr <song> <artist> yourself" line. The bot doesn't queue
 *     specific named songs for users.
 *
 *   ABSTRACT ask ("play something chill"): bot calls pickSongFromVibe
 *     with the recent chat !sr buffer + the viewer's own message as
 *     hint. Sends `!sr <pick>` if the picker returned something. May
 *     also send a brief "got you" line so chat sees the bot acted.
 */
async function handleMusicAsk(
  login: string,
  message: string,
  botName: string,
  chatSession: ChatSession,
): Promise<boolean> {
  if (!config) return false;

  // Specific ask → redirect (always; no cooldown)
  if (detectSpecificMusicAsk(message)) {
    const m = message.match(/\b(?:play|queue|put on|throw on|drop|add)\s+([\w\s'.,!?&-]{2,80})/i);
    const songHint = m ? m[1].trim().slice(0, 80) : "your song";
    const reply = `@${login} type \`!sr ${songHint}\` yourself — i don't queue specific named tracks for people.`;
    chatSession.sendMessage(reply);
    console.log(`[music:redirect] ${login} asked for specific song; redirected to !sr`);
    return true;
  }

  // Abstract ask → pick from vibe
  if (detectAbstractMusicAsk(message)) {
    if (!shouldAskedChime()) {
      // Cooldown — bot recently chimed. Acknowledge briefly without queueing
      // so the user knows it heard them.
      chatSession.sendMessage(`@${login} just queued one a sec ago — let it cook.`);
      console.log(`[music:asked-cooldown] ${login} asked but cooldown active`);
      return true;
    }
    const apiKey = config.apiKey;
    if (!apiKey && !getLocalLlmTarget()) {
      console.warn("[music] No LLM API key or local LLM — can't pick a song");
      return false; // fall through to normal reply path
    }
    recordAskedChime(); // record BEFORE the LLM call so concurrent asks don't double-fire
    const result = await pickSongFromVibe({
      recentRequests: getRecentSrRequests(60 * 60 * 1000, /*excludeBotEmissions*/ false),
      abstractAskHint: message,
      nowPlaying: getNowPlaying(),
      apiKey,
    });
    if (!chatSession.isCurrent()) return true;
    if (!result.query) {
      console.log(`[music:asked-pick-empty] picker returned no song (raw: "${result.raw.slice(0, 80)}")`);
      chatSession.sendMessage(`@${login} blanking on a pick — try again in a bit.`);
      return true;
    }
    // Send the !sr line. !sr is a command, not a reply.
    chatSession.sendMessage(`!sr ${result.query}`);
    console.log(`[music:asked-fire] picked "${result.query}" for ${login}`);
    return true;
  }

  // Not a music ask — let normal reply path handle it
  void botName; // botName is reserved for future use (e.g. "play yourself")
  return false;
}

/**
 * Autonomous chime — runs after every chat message. The shouldAutonomousChime
 * gate handles cooldown / probability / cap / vibe-signal gating, so this
 * call is cheap when it isn't going to fire (returns synchronously after
 * a few cheap checks). When it DOES fire, the LLM picker runs and the
 * !sr is sent without any addressed-to-viewer text.
 */
async function maybeFireAutonomousChime(): Promise<void> {
  if (!config || !currentBundle) return;
  if (config.mode !== "live") return; // never autonomously chime in shadow / mentions_only modes
  const chatSession = captureChatSession();
  if (!chatSession.isCurrent()) return;
  if (!shouldAutonomousChime()) return;

  const apiKey = config.apiKey;
  if (!apiKey && !getLocalLlmTarget()) {
    console.warn("[music:auto] No LLM API key or local LLM — skipping autonomous chime");
    return;
  }

  recordAutonomousChime(); // record before the call so a concurrent message can't double-fire
  const result = await pickSongFromVibe({
    recentRequests: getRecentSrRequests(60 * 60 * 1000, /*excludeBotEmissions*/ true),
    nowPlaying: getNowPlaying(),
    apiKey,
  });
  if (!chatSession.isCurrent()) return;
  if (!result.query) {
    console.log(`[music:auto-pick-empty] autonomous chime picked nothing (raw: "${result.raw.slice(0, 80)}")`);
    return;
  }
  chatSession.sendMessage(`!sr ${result.query}`);
  console.log(`[music:auto-fire] autonomous chime picked "${result.query}"`);
}

function shouldAttemptReply(
  message: string,
  mode: EngineMode,
  isMention: boolean,
  inConversation: boolean,
  tier: ReplyTier,
  restraintFactor: number,
  lastSpeakerBrake: boolean,
): boolean {
  if (isMention) return true;

  // mentions_only mode: only reply to mentions — even active conversations
  // don't override this, because the operator explicitly chose mentions-only.
  if (mode === "mentions_only") return false;

  // Skip commands
  if (message.startsWith("!")) return false;

  // Last-speaker brake — the bot chimed unprompted and nobody engaged. Stay
  // quiet rather than monologue into dead chat.
  if (lastSpeakerBrake) return false;

  // Skip probabilistic replies on messages with too little signal. Without
  // this, an emoji-only message like "🐊" can trigger a probabilistic
  // reply, and the LLM — having no actual content to react to — falls back
  // to riffing on whatever was in the prior chat thread, producing
  // nonsensical replies addressed to someone who said nothing meaningful.
  // Heuristics:
  //   - Strip emoji/punctuation/whitespace, count remaining alpha chars
  //   - Require >= 8 chars OR >= 2 distinct words
  const stripped = message.replace(/[\p{Emoji}\p{Punctuation}\s]+/gu, "");
  const wordCount = message.trim().split(/\s+/).filter((w) => w.length > 1).length;
  if (stripped.length < 8 && wordCount < 2) return false;

  // Probabilistic reply. Conversation follow-up gets a multiplier so the
  // viewer doesn't have to keep typing @-mentions to keep the dialogue
  // going — the bot just naturally responds for a few minutes after each
  // reply.
  return Math.random() < replyChance(tier, inConversation) * restraintFactor;
}

function logBlockedAttempt(
  login: string,
  twitchId: string,
  blockType: string,
  reason: string,
  wasMention: boolean,
): void {
  try {
    getDb().prepare(`
      INSERT INTO action_logs (action_type, target_twitch_user_id, target_login, reason, policy_result, proposed_by, executed)
      VALUES (?, ?, ?, ?, ?, ?, 0)
    `).run(
      wasMention ? "reply_mention_blocked" : "reply_blocked",
      twitchId,
      login,
      `${blockType}: ${reason}`,
      "deny",
      "reply_engine",
    );
  } catch { /* don't let logging failures break the reply pipeline */ }
}

function buildPrompt(
  settings: BotSettings,
  context: ReplyContext,
  targetLogin: string,
  currentMessage: string,
  willExecuteBait: boolean,
  options?: PromptOptions,
): { messages: LlmMessage[]; metrics: PromptMetrics } {
  // {{botName}} in the persona is substituted at prompt time so changes to
  // the bot's connected Twitch account flow through automatically.
  const effectiveName = (settings.botName && settings.botName.trim()) || "the bot";

  // Policy is required for the action schema — fall back to empty if bundle
  // hasn't loaded yet (first tick) to keep the prompt assemblable.
  const policy = currentBundle?.policy ?? {
    autonomousRepliesEnabled: false, funModerationEnabled: false, funnyTimeoutEnabled: false,
    maxTimeoutDurationSeconds: 0, perViewerCooldownMinutes: 0, globalCooldownMinutes: 0,
    optInRequired: true, allowlist: [], denylist: [], sensitiveTopics: [], safeMode: true,
  };

  const assembled = assemblePrompt(
    settings, policy, context, targetLogin, currentMessage, effectiveName,
    currentBundle?.broadcasterLogin ?? null, undefined, willExecuteBait, options,
  );

  return {
    messages: [
      { role: "system", content: assembled.systemContent },
      { role: "user", content: assembled.userContent },
    ],
    metrics: assembled.metrics,
  };
}
