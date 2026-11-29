import { test } from "node:test";
import assert from "node:assert/strict";
import {
  setLocalLlmTarget,
  getLocalLlmTarget,
  localTargetFrom,
  normalizeLlmBaseUrl,
  resolveLlm,
} from "./localTarget.js";

test("normalizeLlmBaseUrl appends /v1 to a bare Ollama root", () => {
  assert.equal(normalizeLlmBaseUrl("http://localhost:11434"), "http://localhost:11434/v1");
  assert.equal(normalizeLlmBaseUrl("http://localhost:11434/"), "http://localhost:11434/v1");
});

test("normalizeLlmBaseUrl leaves an explicit version root alone", () => {
  assert.equal(normalizeLlmBaseUrl("http://localhost:1234/v1"), "http://localhost:1234/v1");
  assert.equal(normalizeLlmBaseUrl("http://gpu-box:8000/v2"), "http://gpu-box:8000/v2");
});

test("localTargetFrom requires both halves", () => {
  assert.equal(localTargetFrom("", "qwen3:14b"), null);
  assert.equal(localTargetFrom("http://localhost:11434", ""), null);
  const t = localTargetFrom("http://localhost:11434", "qwen3:14b");
  assert.equal(t?.baseUrl, "http://localhost:11434/v1");
  assert.equal(t?.model, "qwen3:14b");
});

test("resolveLlm ignores cloud entirely when a local target is set", () => {
  setLocalLlmTarget({ baseUrl: "http://localhost:11434/v1", model: "qwen3:14b" });
  const resolved = resolveLlm({ provider: "gemini", model: "gemini-3.6-flash", apiKey: "sk-secret" });
  assert.equal(resolved.model, "qwen3:14b");
  assert.equal(resolved.baseUrl, "http://localhost:11434/v1");
  assert.equal(resolved.apiKey, "");
  setLocalLlmTarget(null);
});

test("resolveLlm passes cloud config through when no local target", () => {
  setLocalLlmTarget(null);
  const cloud = { provider: "gemini" as const, model: "gemini-3.5-flash-lite", apiKey: "sk-x" };
  assert.deepEqual(resolveLlm(cloud), cloud);
  assert.equal(getLocalLlmTarget(), null);
});
