import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REPLY_TIERS,
  CONVERSATION_CHANCE_CAP,
  resolveTier,
  replyChance,
  countWithinWindow,
  velocityRestraint,
} from "./tiers.js";

test("resolveTier falls back to medium for unknown/undefined", () => {
  assert.equal(resolveTier("nonsense"), REPLY_TIERS.medium);
  assert.equal(resolveTier(undefined), REPLY_TIERS.medium);
  assert.equal(resolveTier("low"), REPLY_TIERS.low);
});

test("tiers are monotonic: quieter tier = lower chance, longer cooldowns, smaller cap", () => {
  const { low, medium, high } = REPLY_TIERS;
  assert.ok(low.baseChance < medium.baseChance && medium.baseChance < high.baseChance);
  assert.ok(low.maxRepliesPerMin < medium.maxRepliesPerMin && medium.maxRepliesPerMin < high.maxRepliesPerMin);
  // quieter = longer gaps
  assert.ok(low.globalCooldownMs > high.globalCooldownMs);
  assert.ok(low.perUserCooldownMs > high.perUserCooldownMs);
  // conversation amplifier is gentler on quieter tiers
  assert.ok(low.convMultiplier < high.convMultiplier);
});

test("replyChance returns base out of conversation, multiplied (and capped) in conversation", () => {
  assert.equal(replyChance(REPLY_TIERS.low, false), 0.03);
  // low in-conversation: 0.03 * 1.5 = 0.045, under the cap
  assert.ok(Math.abs(replyChance(REPLY_TIERS.low, true) - 0.045) < 1e-9);
  // a hot tier that would exceed the cap is clamped
  const hot = { ...REPLY_TIERS.high, baseChance: 0.5, convMultiplier: 4 };
  assert.equal(replyChance(hot, true), CONVERSATION_CHANCE_CAP);
});

test("countWithinWindow counts only timestamps inside the window", () => {
  const now = 1_000_000;
  const ts = [now - 70_000, now - 30_000, now - 5_000, now];
  assert.equal(countWithinWindow(ts, now, 60_000), 3); // drops the 70s-old one
  assert.equal(countWithinWindow([], now, 60_000), 0);
});

test("velocityRestraint brakes hard in dead chat, eases as chat speeds up", () => {
  assert.equal(velocityRestraint(1), 0.25); // dead
  assert.equal(velocityRestraint(2), 0.25);
  assert.equal(velocityRestraint(5), 0.6); // slow
  assert.equal(velocityRestraint(20), 1.0); // lively
  // non-decreasing as chat gets busier
  assert.ok(velocityRestraint(1) <= velocityRestraint(5));
  assert.ok(velocityRestraint(5) <= velocityRestraint(20));
});
