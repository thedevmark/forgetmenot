import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  addSpeechLine,
  getRecentSpeech,
  clearSpeechBuffer,
  setManualNowPlaying,
  getNowPlaying,
} from "./liveContext.js";

beforeEach(() => {
  clearSpeechBuffer();
  setManualNowPlaying(null);
});

afterEach(() => {
  clearSpeechBuffer();
  setManualNowPlaying(null);
});

test("speech buffer trims, dedupes back-to-back repeats, caps at 8, and expires after 90s", () => {
  const t0 = 1_000_000;
  assert.equal(addSpeechLine(" ", "mic", t0), null);
  assert.equal(addSpeechLine("a", "mic", t0), null);

  addSpeechLine("  hello   chat  ", "mic", t0);
  addSpeechLine("HELLO chat", "mic", t0 + 1_000);
  assert.deepEqual(getRecentSpeech(t0 + 2_000), ["hello chat"]);

  for (let i = 1; i <= 10; i++) {
    addSpeechLine(`line number ${i}`, "mic", t0 + 2_000 + i * 1_000);
  }
  const lines = getRecentSpeech(t0 + 20_000);
  assert.equal(lines.length, 8);
  assert.equal(lines[0], "line number 3");
  assert.equal(lines[7], "line number 10");

  // Expire all lines after 90s past the last line
  assert.deepEqual(getRecentSpeech(t0 + 200_000), []);
});

test("clearSpeechBuffer removes all buffered speech lines", () => {
  addSpeechLine("testing clear", "mic", 10_000);
  assert.equal(getRecentSpeech(10_500).length, 1);
  clearSpeechBuffer();
  assert.deepEqual(getRecentSpeech(10_500), []);
});

test("manual Now Playing sets, clears, and expires when stale", () => {
  const state = setManualNowPlaying({ isPlaying: true, title: "After Dark", artist: "Mr.Kitty" });
  assert.ok(state);
  assert.deepEqual(getNowPlaying(state.updatedAt + 10_000), { title: "After Dark", artist: "Mr.Kitty" });
  assert.equal(getNowPlaying(state.updatedAt + 200_000), null);

  setManualNowPlaying({ isPlaying: false });
  assert.equal(getNowPlaying(), null);
});
