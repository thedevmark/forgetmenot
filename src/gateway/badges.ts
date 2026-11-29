/**
 * Per-message viewer-role derivation from a tmi.js Userstate.
 *
 * Mod detection uses badges.moderator (the canonical per-message source
 * Twitch chat servers compute fresh for every PRIVMSG) instead of the
 * legacy userstate.mod IRC tag, which is known to be wrong — for example,
 * it can stay true for several messages after a /unmod, and is treated
 * as deprecated by Twitch in favor of badges/badge-info.
 */

interface BadgeBearingUserstate {
  mod?: boolean;
  badges?: Record<string, string | undefined>;
}

export function deriveIsMod(userstate: BadgeBearingUserstate): boolean {
  return userstate.badges?.moderator === "1";
}
