import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveIsMod } from "./badges.js";

// Regression: 3rd recurrence of bot misidentifying non-mods as mods.
// userstate.mod is the legacy IRC tag; Twitch sometimes reports it true
// for users who aren't channel moderators (lag after demod, etc.).
// badges.moderator is the canonical per-message source.

test("ignores the legacy userstate.mod tag when badges say otherwise", () => {
  assert.equal(deriveIsMod({ mod: true, badges: {} }), false);
});

test("returns true when badges.moderator is set", () => {
  assert.equal(deriveIsMod({ mod: false, badges: { moderator: "1" } }), true);
});

test("returns true when both badge and legacy field agree", () => {
  assert.equal(deriveIsMod({ mod: true, badges: { moderator: "1" } }), true);
});

test("returns false when neither badge nor legacy field is set", () => {
  assert.equal(deriveIsMod({ mod: false, badges: {} }), false);
});

test("returns false when badges is missing entirely", () => {
  assert.equal(deriveIsMod({ mod: false }), false);
});

test("returns false for an empty userstate", () => {
  assert.equal(deriveIsMod({}), false);
});

test("ignores unrelated badges (vip, subscriber, founder)", () => {
  assert.equal(
    deriveIsMod({ badges: { vip: "1", subscriber: "12", founder: "0" } }),
    false,
  );
});
