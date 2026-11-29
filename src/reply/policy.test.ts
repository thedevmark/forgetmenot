import { test } from "node:test";
import assert from "node:assert/strict";
import { stripStageDirections, checkReplyPolicy, isOptOutRequest } from "./policy.js";
import type { BotPolicy, BotSettings } from "../runtime/config.js";

// Minimal stand-ins. checkReplyPolicy only reads botName / safeMode /
// autonomousRepliesEnabled / denylist, and the rate-cap + mention paths below
// return before any DB-backed cooldown check, so no SQLite is needed.
const settings = { botName: "auto_mark" } as unknown as BotSettings;
const policy = { safeMode: false, autonomousRepliesEnabled: true, denylist: [] } as unknown as BotPolicy;

test("strips a leading stage direction up to the first real sentence", () => {
  assert.equal(stripStageDirections("tilts head slightly Let's see it."), "Let's see it.");
  assert.equal(stripStageDirections("sighs Fine, you win."), "Fine, you win.");
  assert.equal(stripStageDirections("shrugs No idea."), "No idea.");
});

test("leaves normal replies untouched", () => {
  assert.equal(stripStageDirections("No cats appeared."), "No cats appeared.");
  assert.equal(stripStageDirections("Heard. What's the update?"), "Heard. What's the update?");
});

test("does not eat the whole reply when no capitalized sentence follows", () => {
  assert.equal(stripStageDirections("nods slowly"), "nods slowly");
});

test("rate cap denies an AUTONOMOUS reply once the window is full", () => {
  assert.equal(checkReplyPolicy(settings, policy, "viewer", false, false, 6, 6).reason, "rate_cap");
  assert.equal(checkReplyPolicy(settings, policy, "viewer", false, false, 9, 6).reason, "rate_cap");
});

test("rate cap NEVER blocks a mention — relevant direct asks always answered", () => {
  // even well over the ceiling, a mention is allowed; it only counts toward
  // the window so autonomous chatter backs off, it is never itself blocked
  const r = checkReplyPolicy(settings, policy, "viewer", true, false, 99, 6);
  assert.equal(r.allowed, true);
  assert.equal(r.reason, "ok");
});

test("an autonomous reply under the ceiling is allowed", () => {
  const r = checkReplyPolicy(settings, policy, "viewer", false, false, 2, 6);
  assert.equal(r.allowed, true);
});

test("rate cap of 0 disables the ceiling", () => {
  const r = checkReplyPolicy(settings, policy, "viewer", false, false, 999, 0);
  assert.equal(r.allowed, true);
});

test("isOptOutRequest detects bot-directed stop phrases, not benign ones", () => {
  assert.equal(isOptOutRequest("stop responding to me"), true);
  assert.equal(isOptOutRequest("@auto_mark stop replying to me"), true);
  assert.equal(isOptOutRequest("leave me alone"), true);
  assert.equal(isOptOutRequest("i love this stream"), false);
  assert.equal(isOptOutRequest("don't stop the music"), false);
});

test("opted-out viewer gets no autonomous reply, but a mention still lands", () => {
  // autonomous + opted out → denied
  assert.equal(checkReplyPolicy(settings, policy, "viewer", false, false, 0, 6, true).reason, "viewer_optout");
  // mention + opted out → allowed (they explicitly re-addressed the bot)
  assert.equal(checkReplyPolicy(settings, policy, "viewer", true, false, 0, 6, true).allowed, true);
});

// ─── Local-model gate additions (v0.1.75) ───
// validateReplyText must survive reasoning traces, quote-wrapping, and
// label preambles that local models (Ollama-class) emit far more often
// than cloud flash-lite.
import { validateReplyText } from "./policy.js";
const gateSettings = { maxReplyLength: 250 } as unknown as BotSettings;

test("validateReplyText strips a closed think block", () => {
  assert.equal(
    validateReplyText("<think>the viewer is joking about cats</think>Cats remain undefeated.", gateSettings),
    "Cats remain undefeated.",
  );
});

test("validateReplyText drops everything after an unclosed think block", () => {
  assert.equal(
    validateReplyText("Cats remain undefeated.<think>and now I am reasoning forever", gateSettings),
    "Cats remain undefeated.",
  );
});

test("validateReplyText returns null for think-only output", () => {
  assert.equal(validateReplyText("<think>just thinking, no reply</think>", gateSettings), null);
});

test("validateReplyText strips symmetric wrapping quotes", () => {
  assert.equal(validateReplyText("\"Cats remain undefeated.\"", gateSettings), "Cats remain undefeated.");
  assert.equal(validateReplyText("''quotes within' stay'", gateSettings), "'quotes within' stay");
});

test("validateReplyText strips a leading Reply:-style label", () => {
  assert.equal(validateReplyText("Reply: Cats remain undefeated.", gateSettings), "Cats remain undefeated.");
  assert.equal(validateReplyText("Bot — Cats remain undefeated.", gateSettings), "Cats remain undefeated.");
});

test("validateReplyText does not eat normal sentences starting with label-ish words", () => {
  assert.equal(validateReplyText("Messages like this stay intact.", gateSettings), "Messages like this stay intact.");
});
