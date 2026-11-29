import { test } from "node:test";
import assert from "node:assert/strict";
import { detectTimeoutBait, assemblePrompt, isSkipSentinel } from "./budget.js";
import type { BotSettings, BotPolicy } from "../runtime/config.js";
import type { ReplyContext } from "../memory/context.js";

test("detectTimeoutBait matches explicit dares", () => {
  assert.equal(detectTimeoutBait("ban me please"), true);
  assert.equal(detectTimeoutBait("I dare you"), true);
  assert.equal(detectTimeoutBait("bet you won't"), true);
});

test("detectTimeoutBait does not fire on substrings inside other words", () => {
  assert.equal(detectTimeoutBait("urban memes are great"), false);
  assert.equal(detectTimeoutBait("the timeout meeting ran long"), false);
});

test("detectTimeoutBait is case-insensitive", () => {
  assert.equal(detectTimeoutBait("BAN ME"), true);
});

const settings = { personaSummary: "P", botName: "auto_mark", maxReplyLength: 250 } as unknown as BotSettings;
const policy = {
  autonomousRepliesEnabled: true, funModerationEnabled: true, funnyTimeoutEnabled: true,
  maxTimeoutDurationSeconds: 30, perViewerCooldownMinutes: 30, globalCooldownMinutes: 5,
  optInRequired: true, allowlist: [], denylist: [], sensitiveTopics: [], safeMode: false,
} as BotPolicy;
const emptyCtx = {
  channelTitle: null, channelCategory: null, recentNotes: [], recentNoteIds: [], recentNoteKinds: [],
  episodes: [], previousStream: null, recentMessages: [], recentBotReplies: [],
  targetViewer: { notes: [], noteIds: [], noteKinds: [], recentOwnMessages: [], isMod: false, isVip: false, isRegular: true },
} as unknown as ReplyContext;

test("persona tokens: {{botName}} and {{broadcaster}} both substitute; others pass through", () => {
  const tokened = { ...settings, personaSummary: "You are {{botName}} on {{broadcaster}}'s channel. {{futureToken}} stays." } as unknown as BotSettings;
  const p = assemblePrompt(tokened, policy, emptyCtx, "surf", "hi", "Auto_Mark", "thedeutschmark", 1500, false);
  assert.match(p.systemContent, /You are Auto_Mark on thedeutschmark's channel\./);
  assert.match(p.systemContent, /\{\{futureToken\}\} stays/, "unknown tokens are NOT substituted");
});

test("persona token: {{broadcaster}} falls back when no broadcaster login is known", () => {
  const tokened = { ...settings, personaSummary: "You watch {{broadcaster}}." } as unknown as BotSettings;
  const p = assemblePrompt(tokened, policy, emptyCtx, "surf", "hi", "Auto_Mark", null, 1500, false);
  assert.match(p.systemContent, /You watch the broadcaster\./);
});

test("bait override is injected when the timeout will execute", () => {
  const p = assemblePrompt(settings, policy, emptyCtx, "surf", "timeout me", "auto_mark", null, 1500, true);
  assert.match(p.systemContent, /BAIT DETECTED/);
});

test("bait override is suppressed when the timeout will NOT execute", () => {
  const p = assemblePrompt(settings, policy, emptyCtx, "surf", "timeout me", "auto_mark", null, 1500, false);
  assert.doesNotMatch(p.systemContent, /BAIT DETECTED/);
});

test("short tier yields the one-landing-line rule with the flatness ban", () => {
  const p = assemblePrompt(settings, policy, emptyCtx, "surf", "lol", "auto_mark", null, 1500, false);
  assert.match(p.systemContent, /ONE short line that LANDS/);
  assert.match(p.systemContent, /Never a flat dismissal/);
});

test("long substantive question yields the 2-4 sentence length rule", () => {
  const q = "can you explain in detail how your memory system decides what to keep across streams";
  const p = assemblePrompt(settings, policy, emptyCtx, "surf", q, "auto_mark", null, 1500, false);
  assert.match(p.systemContent, /2-4 sentences/);
});

test("channel history line appears in the prompt when facts are present", () => {
  const ctx = { ...emptyCtx, channelFacts: { firstStreamAt: "2025-11-02 19:30:00", streamCount: 7 } } as unknown as ReplyContext;
  const p = assemblePrompt(settings, policy, ctx, "thedeutschmark", "when was my first stream?", "auto_mark", null, 1500, false);
  assert.match(p.userContent, /first stream on record 2025-11-02, 7 stream\(s\) tracked/);
});

test("no channel history line when facts are absent", () => {
  const p = assemblePrompt(settings, policy, emptyCtx, "surf", "hi", "auto_mark", null, 1500, false);
  assert.doesNotMatch(p.userContent, /CHANNEL HISTORY/);
});

test("default 4500 budget retains episodes, running jokes, viewer lore, and 20 chat lines", () => {
  const richCtx = {
    ...emptyCtx,
    channelTitle: "Valheim Ashlands grind",
    channelCategory: "Valheim",
    recentNotes: ["Channel plays late-night co-op", "Audio nerd crowd", "Friday dev streams"],
    recentNoteIds: [1, 2, 3],
    recentNoteKinds: ["reported", "inferred", "reported"],
    runningJokes: ["Viewers joke about cute tax", "Bot is called mommy bot"],
    runningJokeIds: [10, 11],
    runningJokeKinds: ["reported", "reported"],
    episodes: [
      { summary: "Mark died twice in Ashlands and lost his boat.", startedAt: "2026-11-28 20:00:00", stream: "current" },
      { summary: "Chat debated synthwave vs emo rap playlists.", startedAt: "2026-11-28 21:00:00", stream: "current" },
    ],
    previousStream: { recap: "GTA V chaos run with overlay bug hunt.", title: "Chaos", category: "GTA V", endedAt: "2026-11-27 02:00:00" },
    recentMessages: Array.from({ length: 20 }, (_, i) => ({ login: `viewer${i}`, text: `chat message number ${i}`, at: "2026-11-28 21:10:00" })),
    targetViewer: {
      notes: ["Loves dark souls", "Asks audio questions", "Has two cats"],
      noteIds: [20, 21, 22],
      noteKinds: ["self_claim", "inferred", "self_claim"],
      recentOwnMessages: ["whats the move tonight"],
      isMod: false,
      isVip: false,
      isRegular: true,
      visitDays: 6,
    },
  } as unknown as ReplyContext;

  const p = assemblePrompt(settings, policy, richCtx, "surf", "whats new", "auto_mark", "thedeutschmark");
  assert.deepEqual(p.metrics.sectionsDropped, []);
  assert.equal(p.metrics.finalSectionCounts.recentEpisodes, 2);
  assert.equal(p.metrics.finalSectionCounts.runningJokes, 2);
  assert.equal(p.metrics.finalSectionCounts.recentChat, 20);
  assert.match(p.userContent, /RUNNING JOKES:/);
  assert.match(p.userContent, /THIS STREAM:/);
  assert.match(p.userContent, /LAST STREAM/);
});

test("isSkipSentinel matches [SKIP] variants and rejects normal prose", () => {
  assert.equal(isSkipSentinel("[SKIP]"), true);
  assert.equal(isSkipSentinel("SKIP"), true);
  assert.equal(isSkipSentinel("  [skip]  "), true);
  assert.equal(isSkipSentinel("[SKIP] dull message"), true);
  assert.equal(isSkipSentinel(""), false);
  assert.equal(isSkipSentinel("skip that song"), false);
  assert.equal(isSkipSentinel("I will skip it"), false);
});

test("autonomous prompt injects AUTONOMOUS CHIME override and tracks overridesFired", () => {
  const auto = assemblePrompt(settings, policy, emptyCtx, "surf", "nice", "auto_mark", null, undefined, false, { isAutonomous: true });
  assert.match(auto.systemContent, /AUTONOMOUS CHIME:/);
  assert.ok((auto.metrics.overridesFired ?? []).includes("autonomous_skip"));

  const mention = assemblePrompt(settings, policy, emptyCtx, "surf", "nice", "auto_mark", null, undefined, false, { isAutonomous: false });
  assert.doesNotMatch(mention.systemContent, /AUTONOMOUS CHIME:/);
});

test("nowPlaying, recentSpeech, and regular visitDays render into userContent", () => {
  const ctx = {
    ...emptyCtx,
    targetViewer: {
      ...emptyCtx.targetViewer!,
      isRegular: true,
      visitDays: 6,
    },
  } as unknown as ReplyContext;

  const p = assemblePrompt(settings, policy, ctx, "surf", "this track slaps", "auto_mark", null, undefined, false, {
    nowPlaying: { title: "After Dark", artist: "Mr.Kitty" },
    recentSpeech: ["we are fighting the boss now"],
  });
  assert.match(p.userContent, /NOW PLAYING: "After Dark" by Mr\.Kitty/);
  assert.match(p.userContent, /STREAMER SPEECH/);
  assert.match(p.userContent, /we are fighting the boss now/);
  assert.match(p.userContent, /regular \(6 days seen\)/);
});
