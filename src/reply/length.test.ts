import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyLengthTier } from "./length.js";

test("low-signal banter is short", () => {
  assert.equal(classifyLengthTier("lol", false), "short");
  assert.equal(classifyLengthTier("<3", false), "short");
  assert.equal(classifyLengthTier("yea", false), "short");
});

test("identity probes are medium", () => {
  assert.equal(classifyLengthTier("are you alive?", false), "medium");
  assert.equal(classifyLengthTier("what model are you", false), "medium");
  assert.equal(classifyLengthTier("are you a bot", false), "medium");
});

test("short questions are medium, long substantive questions are long", () => {
  assert.equal(classifyLengthTier("when was my first stream?", false), "medium");
  assert.equal(
    classifyLengthTier("can you explain in detail how your memory system decides what to keep across streams", false),
    "long",
  );
});

test("substantive non-question with viewer context is medium; without is short", () => {
  const msg = "i finally beat that boss after like twenty tries it was insane honestly";
  assert.equal(classifyLengthTier(msg, true), "medium");
  assert.equal(classifyLengthTier(msg, false), "short");
});
