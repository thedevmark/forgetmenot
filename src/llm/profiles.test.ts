import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  resolveLocalProfile,
  setLocalProfileOverrides,
} from "./profiles.js";

// Profile resolution mutates module override state — reset between tests
// so a leak in one test can't flavor the next.
beforeEach(() => setLocalProfileOverrides(null));

test("gemma4:12b folds system, tightens sampling, 3-minute timeout", () => {
  const p = resolveLocalProfile("gemma4:12b");
  assert.equal(p.label, "gemma");
  assert.equal(p.foldSystem, true);
  assert.equal(p.thinking, false);
  assert.equal(p.temperature, 0.7); // family base, 12b tier adds nothing
  assert.equal(p.topP, 0.9);
  assert.equal(p.frequencyPenalty, 0.3);
  assert.equal(p.presencePenalty, 0.2);
  assert.equal(p.timeoutMs, 180_000);
});

test("small gemma (4b) gets tighter temp and a longer timeout", () => {
  const p = resolveLocalProfile("gemma3:4b");
  assert.equal(p.temperature, 0.6); // 0.7 - 0.1, small-model tier
  assert.equal(p.timeoutMs, 300_000);
  assert.equal(p.foldSystem, true);
});

test("qwen3:14b is a thinking model with token headroom", () => {
  const p = resolveLocalProfile("qwen3:14b");
  assert.equal(p.thinking, true);
  assert.equal(p.temperature, 0.7);
  assert.equal(p.topP, 0.8); // Qwen's own thinking-mode guidance
  assert.equal(p.thinkingMaxTokensFloor, 2048);
  assert.equal(p.foldSystem, false);
});

test("qwen3-coder tag prefix-matches the qwen3 family", () => {
  const p = resolveLocalProfile("qwen3-coder:30b");
  assert.equal(p.label, "qwen3");
  assert.equal(p.thinking, true);
});

test("deepseek-r1 keeps R1 guidance: no penalties, folded system, big floor", () => {
  const p = resolveLocalProfile("deepseek-r1:14b");
  assert.equal(p.thinking, true);
  assert.equal(p.temperature, 0.6);
  assert.equal(p.topP, 0.95);
  assert.equal(p.frequencyPenalty, undefined, "R1 guidance advises against repetition penalties");
  assert.equal(p.presencePenalty, undefined);
  assert.equal(p.foldSystem, true);
  assert.equal(p.thinkingMaxTokensFloor, 3072);
  assert.equal(p.thinkingHeadroomMult, 8);
});

test("gpt-oss is treated as a thinking model with moderate headroom", () => {
  const p = resolveLocalProfile("gpt-oss:20b");
  assert.equal(p.thinking, true);
  assert.equal(p.temperature, 0.85); // 0.8 family base + 0.05 at the 20b tier
  assert.equal(p.thinkingHeadroomMult, 4);
});

test("big llama (70b) gets slack temp and the longest timeout", () => {
  const p = resolveLocalProfile("llama3.3:70b");
  assert.equal(p.temperature, 0.9); // 0.8 + 0.1, >=40b tier
  assert.equal(p.timeoutMs, 300_000);
  assert.equal(p.thinking, false);
});

test("unknown family falls to the generic profile, sized", () => {
  const p = resolveLocalProfile("weirdmodel:7b");
  assert.equal(p.label, "generic");
  assert.equal(p.thinking, false);
  assert.equal(p.temperature, 0.65); // 0.7 - 0.05, 5-9b tier
  assert.equal(p.timeoutMs, 240_000);
});

test("unknown family with a thinking-style name gets thinking defaults", () => {
  const p = resolveLocalProfile("somenewmodel-think:8b");
  assert.equal(p.thinking, true);
  assert.equal(p.thinkingMaxTokensFloor, 2048);
});

test("tagless model (no size) uses family base with a mid timeout", () => {
  const p = resolveLocalProfile("gemma4:latest");
  assert.equal(p.temperature, 0.7);
  assert.equal(p.timeoutMs, 240_000); // unknown-size default
});

test("auto temp clamps to [0.5, 1.0]", () => {
  // phi base 0.6 at <=4b: 0.6 - 0.1 = 0.5 — at the floor, stays 0.5
  assert.equal(resolveLocalProfile("phi3.5:3.8b").temperature, 0.5);
  // llama base 0.8 at >=40b: 0.8 + 0.1 = 0.9 — fine; a hypothetical
  // 1.0 base would clamp at 1.0.
});

test("MoE total params set the size tier: 30b-a3b lands in the 17-39b tier", () => {
  const p = resolveLocalProfile("qwen3:30b-a3b");
  assert.equal(p.temperature, 0.75); // 0.7 + 0.05
  assert.equal(p.timeoutMs, 240_000);
});

test("exact-model override beats the * wildcard beats auto", () => {
  setLocalProfileOverrides({
    "*": { timeoutMs: 60_000 },
    "gemma4:12b": { temperature: 0.55 },
  });
  const exact = resolveLocalProfile("gemma4:12b");
  assert.equal(exact.temperature, 0.55, "exact override wins");
  assert.equal(exact.timeoutMs, 60_000, "wildcard still applies where exact is silent");

  const other = resolveLocalProfile("qwen3:14b");
  assert.equal(other.timeoutMs, 60_000, "wildcard applies to all models");
  assert.equal(other.temperature, 0.7, "wildcard left temp alone");
});

test("override keys are case/space forgiving", () => {
  setLocalProfileOverrides({ "  Gemma4:12B ": { temperature: 0.5 } });
  assert.equal(resolveLocalProfile("gemma4:12b").temperature, 0.5);
});
