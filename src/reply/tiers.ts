/**
 * Reply-frequency tiers.
 *
 * One knob (`replyFrequency` low/medium/high) scales EVERY talkativeness
 * lever together, so picking a tier changes how the bot actually behaves —
 * not just a single probability. Before this, the tier moved only
 * `baseChance`; the conversation amplifier, cooldowns, and (absent) rate cap
 * were hardcoded and tier-blind, which let a "low" setting still flood chat
 * once a conversation started or chat @-spammed the bot.
 *
 * Levers per tier:
 *  - baseChance         autonomous reply probability per eligible message
 *  - convMultiplier     boost while a viewer is "in conversation" (recently
 *                       replied-to) so they don't have to keep @-ing — but
 *                       this was the main over-talk source at 4× flat, so it
 *                       now scales down with the tier
 *  - convWindowMs       how long a viewer stays "in conversation"
 *  - globalCooldownMs   min gap between ANY two autonomous replies
 *  - perUserCooldownMs  min gap between autonomous replies to one viewer
 *  - maxRepliesPerMin   hard ceiling on replies/minute, counts mentions too
 *
 * Values are deliberately dialed down from the pre-2026-06-01 hardcoded set
 * (base 0.05/0.15/0.35, conv ×4 flat, global 2s, per-user 10s, no cap) to cut
 * the bot's measured ~19% share of chat. Tune here — this is the single
 * source of truth.
 */

export interface ReplyTier {
  baseChance: number;
  convMultiplier: number;
  convWindowMs: number;
  globalCooldownMs: number;
  perUserCooldownMs: number;
  maxRepliesPerMin: number;
}

export const REPLY_TIERS: Record<string, ReplyTier> = {
  low: {
    baseChance: 0.03,
    convMultiplier: 1.5,
    convWindowMs: 90_000,
    globalCooldownMs: 8_000,
    perUserCooldownMs: 45_000,
    maxRepliesPerMin: 3,
  },
  medium: {
    baseChance: 0.08,
    convMultiplier: 2.5,
    convWindowMs: 120_000,
    globalCooldownMs: 5_000,
    perUserCooldownMs: 25_000,
    maxRepliesPerMin: 6,
  },
  high: {
    baseChance: 0.2,
    convMultiplier: 4,
    convWindowMs: 180_000,
    globalCooldownMs: 3_000,
    perUserCooldownMs: 12_000,
    maxRepliesPerMin: 12,
  },
};

/** Upper bound on the in-conversation probability regardless of tier. */
export const CONVERSATION_CHANCE_CAP = 0.85;

/** Rolling window the per-minute reply cap is measured over. */
export const REPLY_CAP_WINDOW_MS = 60_000;

/** Resolve a frequency string to its tier, defaulting to medium. */
export function resolveTier(freq: string | undefined): ReplyTier {
  return REPLY_TIERS[freq ?? ""] ?? REPLY_TIERS.medium;
}

/**
 * Autonomous reply probability for a tier. In-conversation viewers get the
 * tier's multiplier (capped) so dialogue flows without @-mentions, but the
 * multiplier is much gentler than the old flat 4×.
 */
export function replyChance(tier: ReplyTier, inConversation: boolean): number {
  if (!inConversation) return tier.baseChance;
  return Math.min(CONVERSATION_CHANCE_CAP, tier.baseChance * tier.convMultiplier);
}

/** Count timestamps within `windowMs` of `now`. Pure — drives the rate cap. */
export function countWithinWindow(timestamps: number[], now: number, windowMs: number): number {
  let n = 0;
  for (const t of timestamps) {
    if (now - t < windowMs) n++;
  }
  return n;
}

/** Window for measuring chat velocity (human messages/min). */
export const VELOCITY_WINDOW_MS = 60_000;

/** How long the bot stays braked after an unanswered autonomous chime. */
export const LAST_SPEAKER_BRAKE_MS = 90_000;

/**
 * Slow chat = the bot should be MORE thoughtful, not a bigger share of the
 * room. Scales the autonomous reply chance DOWN when human chat is slow.
 * Returns a multiplier in [0,1] applied on top of the tier's base chance.
 */
export function velocityRestraint(humanMsgsLastMin: number): number {
  if (humanMsgsLastMin <= 2) return 0.25; // dead chat — heavy brake
  if (humanMsgsLastMin <= 6) return 0.6; // slow
  return 1.0; // lively — no brake
}
