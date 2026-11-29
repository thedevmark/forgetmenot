import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);

// Execute the production gateway with fixture transports. No sockets, database,
// credentials, provider requests or reply generation are used by this harness.
function harness() {
  const clients = [], health = [], events = [], replies = [], sends = [];
  class Client {
    handlers = new Map();
    constructor(options) { this.options = options; clients.push(this); }
    on(name, fn) { this.handlers.set(name, fn); }
    emit(name, ...args) { this.handlers.get(name)?.(...args); }
    connect() { return new Promise((resolve, reject) => { this.resolveConnect = resolve; this.rejectConnect = reject; }); }
    disconnect() { this.emit("disconnected", "closed synchronously"); return Promise.resolve(); }
    readyState() { return "OPEN"; }
    say(channel, text) { sends.push({ channel, text }); return Promise.resolve(); }
  }
  const fixtures = {
    "tmi.js": { Client },
    "node:crypto": require("node:crypto"),
    "../db/index.js": { getDb: () => ({ prepare: (sql) => ({ run: (...args) => {
      events.push({ sql, args }); return { changes: 1 };
    } }) }) },
    "../api/health.js": { setHealthFlags: (flags) => health.push(flags) },
    "../reply/engine.js": { onChatMessage: async (...args) => replies.push(args) },
    "./badges.js": { deriveIsMod: () => false },
  };
  const source = readFileSync(new URL("../src/gateway/twitch.ts", import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "ts", format: "cjs", target: "node22" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)((id) => {
    assert.ok(id in fixtures, `unexpected dependency: ${id}`);
    return fixtures[id];
  }, module, module.exports);
  const config = (channel) => ({ broadcasterLogin: channel, botAccount: { twitchId: "900", login: "fixturebot", accessToken: "fixture-only" } });
  const chat = (client, channel, id = "fixture-message") => client.emit("message", channel,
    { "user-id": "123", username: "viewer", "display-name": "Viewer", id }, "@fixturebot hello", false);
  return { gateway: module.exports, clients, health, events, replies, sends, config, chat };
}

function loadFixtureOwner(relative, fixtures) {
  const source = readFileSync(new URL(relative, import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "ts", format: "cjs", target: "node22" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)((id) => {
    assert.ok(id in fixtures, `unexpected dependency: ${id}`);
    return fixtures[id];
  }, module, module.exports);
  return module.exports;
}

function replyEngine(h, options = {}) {
  let resolve, entered, resolvePicker, pickerEntered;
  const generated = new Promise(yes => { resolve = yes; });
  const started = new Promise(yes => { entered = yes; });
  const pickerGenerated = new Promise(yes => { resolvePicker = yes; });
  const pickerStarted = new Promise(yes => { pickerEntered = yes; });
  const actions = [];
  const noop = () => {};
  const engine = loadFixtureOwner("../src/reply/engine.ts", {
    "../db/index.js": { getDb: () => ({ prepare: () => ({ run: noop, get: () => undefined }) }) },
    "../memory/context.js": { buildReplyContext: () => ({ recentBotReplies: [] }) },
    "../llm/adapter.js": { chatCompletion: () => { entered(); return generated; } },
    "../llm/localTarget.js": { resolveLlm: value => value, getLocalLlmTarget: () => null },
    "../runtime/liveContext.js": { getNowPlaying: () => null, getRecentSpeech: () => [] },
    "./policy.js": { checkReplyPolicy: () => ({ allowed: true }), isMentionOfBot: () => true,
      isOptOutRequest: () => false, setViewerOptOut: noop, isViewerOptedOut: () => false,
      recordReply: noop, validateReplyText: text => text },
    "./tiers.js": { resolveTier: () => ({ convWindowMs: 1000, maxRepliesPerMin: 10 }),
      countWithinWindow: () => 0, velocityRestraint: () => 1 },
    "./budget.js": { isSkipSentinel: () => false, detectTimeoutBait: () => false, detectSpecificMusicAsk: () => false,
      detectAbstractMusicAsk: () => options.music === "asked", assemblePrompt: () => ({ systemContent: "fixture", userContent: "fixture",
        metrics: { estimatedInputTokens: 1, stablePrefixTokens: 1, finalSectionCounts: {}, sectionsDropped: [] } }) },
    "../music/sr-tracker.js": { trackChatMessage: noop, getRecentSrRequests: () => [] },
    "../music/picker.js": { pickSongFromVibe: () => { entered(); pickerEntered(); return options.music === "autonomous" ? pickerGenerated : generated; } },
    "../music/chime.js": { shouldAutonomousChime: () => options.music === "autonomous", recordAutonomousChime: noop,
      shouldAskedChime: () => true, recordAskedChime: noop },
    "./postprocess.js": { applyPostGenFilters: value => value },
    "../gateway/twitch.js": h.gateway,
    "../actions/proposals.js": { parseReplyWithAction: text => ({ text, proposal: options.proposal ?? null }) },
    "../actions/executor.js": { processAction: async (...args) => actions.push(args) },
    "./addressee.js": { enforceMentionAddressee: text => text }, "./truthfulness.js": { claimsActionAccepted: () => false },
    "../research/provider.js": {}, "../actions/policy.js": { baitWillExecute: () => false }, "node:crypto": require("node:crypto"),
  });
  const bundle = { installationId: "installation-A", broadcasterTwitchId: "100", broadcasterLogin: "first", botAccount: h.config("first").botAccount,
    expiresAt: "2030-01-01T00:00:00Z", settings: { botName: "fixturebot", aiModel: "fixture-model", aiProvider: "fixture", maxReplyLength: 100 }, policy: {} };
  engine.initEngine({ mode: options.mode ?? "live", apiKey: "fixture-key" }, bundle);
  return { engine, bundle, started, resolve, pickerStarted, resolvePicker, actions };
}

function runtime(h) {
  // Run the actual operational-mode callback, without the CLI's main() and
  // startup I/O. Unrelated engine/compaction work remains a local no-op.
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  const start = source.indexOf("function startOperationalMode(");
  const end = source.indexOf("\nmain().catch", start);
  assert.ok(start > 0 && end > start);
  const { code } = transformSync(`export ${source.slice(start, end)}`, { loader: "ts", format: "cjs" });
  let acceptBundle;
  const noop = () => {};
  const fixtures = {
    startConfigRefreshLoop: (_config, onBundle) => { acceptBundle = onBundle; return { stop: noop }; },
    setHealthFlags: noop, localTargetFrom: () => null, setLocalLlmTarget: noop,
    getLocalLlmTarget: () => null, setLocalProfileOverrides: noop,
    setRuntimeContext: noop, updateCompactionBundle: noop, stopCompaction: noop,
    startNowPlayingPoller: noop, stopNowPlayingPoller: noop,
    startGateway: h.gateway.startGateway, stopGateway: h.gateway.stopGateway,
    process: { env: {} },
  };
  const module = { exports: {} };
  new Function("module", "exports", ...Object.keys(fixtures), code)(module, module.exports, ...Object.values(fixtures));
  const stop = module.exports.startOperationalMode({}, noop);
  return { acceptBundle, stop };
}

test("replaced gateway ignores late health events and connection rejection", async () => {
  const h = harness();
  h.gateway.startGateway(h.config("first"));
  const old = h.clients[0];
  h.gateway.startGateway(h.config("second"));
  h.clients[1].emit("connected", "fixture", 443);
  h.health.length = 0;
  old.emit("disconnected", "late old close");
  old.emit("connected", "late old open", 443);
  old.rejectConnect(new Error("late old failure"));
  await Promise.resolve();
  assert.deepEqual(h.health, [], "old transports cannot replace the current health state");
});

test("only the current gateway and configured channel admit chat or viewer joins", async () => {
  const h = harness();
  h.gateway.startGateway(h.config("first"));
  const old = h.clients[0];
  h.gateway.startGateway(h.config("second"));
  const active = h.clients[1];
  h.chat(old, "#first");
  old.emit("join", "#first", "viewer", false);
  h.chat(active, "#first");
  active.emit("join", "#first", "viewer", false);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.replies, []);
  h.chat(active, "#SECOND");
  assert.equal(h.events.length, 2, "current channel chat persists the event and viewer");
  assert.deepEqual(h.replies, [["viewer", "123", "@fixturebot hello"]]);
});

test("a refreshed bundle without a bot stops admission and ignores all late callbacks", async () => {
  const h = harness();
  h.gateway.startGateway(h.config("first"));
  const old = h.clients[0];
  h.gateway.startGateway(null);
  assert.equal(h.gateway.isConnected(), false);
  h.health.length = 0;
  old.emit("connected", "late open", 443);
  h.chat(old, "#first");
  old.emit("join", "#first", "viewer", false);
  assert.deepEqual(h.health, []);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.replies, []);
});

test("the actual runtime refresh callback retires the gateway when bot access is removed", () => {
  const h = harness();
  const r = runtime(h);
  const bundle = { broadcasterLogin: "first", botAccount: h.config("first").botAccount,
    expiresAt: "2030-01-01T00:00:00Z", safeMode: true, settings: { showTerminal: true, botName: "Fixture" } };
  r.acceptBundle(bundle);
  assert.equal(h.gateway.isConnected(), true);
  r.acceptBundle({ ...bundle, botAccount: null });
  assert.equal(h.gateway.isConnected(), false, "revoked bot access closes the prior transport");
  h.chat(h.clients[0], "#first");
  assert.deepEqual(h.replies, []);
  r.stop();
});

test("unchanged runtime refresh keeps its transport, input and automatic reconnect lifecycle", () => {
  const h = harness();
  const config = h.config("first");
  h.gateway.startGateway(config);
  const gateway = h.clients[0];
  const session = h.gateway.captureChatSession();
  h.health.length = 0;
  for (let i = 0; i < 5; i++) h.gateway.startGateway({
    broadcasterLogin: "FIRST",
    botAccount: { ...config.botAccount, login: "FIXTUREBOT", expiresAt: 2_000_000_000_000 + i },
  });
  assert.equal(h.clients.length, 1, "fresh bundle objects with unchanged credentials do not reopen IRC");
  assert.deepEqual(h.health, [], "refresh does not introduce a disconnected interval");
  assert.equal(session.isCurrent(), true);
  h.chat(gateway, "#first");
  assert.equal(h.replies.length, 1, "the original transport still admits input");
  assert.equal(gateway.options.connection.reconnect, true);
  gateway.emit("disconnected", "fixture network drop");
  h.gateway.startGateway(config);
  assert.equal(h.clients.length, 1, "the existing client retains responsibility for automatic reconnect");
  gateway.emit("connected", "fixture", 443);
  assert.deepEqual(h.health.at(-1), { twitchConnected: true });
});

test("an in-flight reply and action cannot transfer to a replacement channel", async () => {
  const h = harness(); h.gateway.startGateway(h.config("first"));
  const r = replyEngine(h, { proposal: { action: "reply_extra", message: "extra" } });
  const pending = r.engine.onChatMessage("viewer", "123", "@fixturebot hello"); await r.started;
  h.gateway.startGateway(h.config("second"));
  r.engine.updateBundle({ ...r.bundle, installationId: "installation-B", broadcasterTwitchId: "200", broadcasterLogin: "second" });
  r.resolve({ text: "reply to first", model: "fixture-model", finishReason: "stop" }); await pending;
  assert.deepEqual(h.sends, []); assert.deepEqual(r.actions, []);
});

test("same-channel credential refresh preserves an in-flight reply", async () => {
  const h = harness(); h.gateway.startGateway(h.config("first")); const r = replyEngine(h);
  const pending = r.engine.onChatMessage("viewer", "123", "@fixturebot hello"); await r.started;
  h.gateway.startGateway({ ...h.config("first"), botAccount: { ...h.config("first").botAccount, accessToken: "rotated-fixture" } });
  assert.equal(h.clients.length, 2, "changed credentials replace the transport");
  r.engine.updateBundle({ ...r.bundle, settingsVersion: "next" });
  r.resolve({ text: "same channel reply", model: "fixture-model", finishReason: "stop" }); await pending;
  assert.deepEqual(h.sends, [{ channel: "first", text: "@viewer same channel reply" }]);
});

test("offline shadow evaluation remains available without a chat session", async () => {
  const h = harness(); const r = replyEngine(h, { mode: "shadow", proposal: { action: "reply_extra", message: "fixture extra" } });
  const pending = r.engine.onChatMessage("viewer", "123", "@fixturebot hello"); await r.started;
  r.resolve({ text: "shadow reply", model: "fixture-model", finishReason: "stop" }); await pending;
  assert.deepEqual(h.sends, []); assert.equal(r.actions.length, 1); assert.equal(r.actions[0][2], true);
});

test("removing and restoring the same bot does not revive its old pending reply", async () => {
  const h = harness(); h.gateway.startGateway(h.config("first")); const r = replyEngine(h);
  const pending = r.engine.onChatMessage("viewer", "123", "@fixturebot hello"); await r.started;
  h.gateway.startGateway(null); h.gateway.startGateway(h.config("first"));
  r.resolve({ text: "retired reply", model: "fixture-model", finishReason: "stop" }); await pending;
  assert.deepEqual(h.sends, []);
});

test("a pending music selection cannot send its request to a replacement channel", async () => {
  const h = harness(); h.gateway.startGateway(h.config("first")); const r = replyEngine(h, { music: "asked" });
  const pending = r.engine.onChatMessage("viewer", "123", "@fixturebot play something mellow"); await r.started;
  h.gateway.startGateway(h.config("second"));
  r.engine.updateBundle({ ...r.bundle, broadcasterTwitchId: "200", broadcasterLogin: "second" });
  r.resolve({ query: "fixture song", raw: "fixture song" }); await pending;
  assert.deepEqual(h.sends, []);
});

test("an autonomous music pick cannot finish in a replacement channel", async () => {
  const h = harness(); h.gateway.startGateway(h.config("first")); const r = replyEngine(h, { music: "autonomous" });
  const pending = r.engine.onChatMessage("viewer", "123", "@fixturebot hello"); await r.started;
  r.resolve({ text: "first reply", model: "fixture-model", finishReason: "stop" }); await pending; await r.pickerStarted;
  assert.equal(h.sends.length, 1);
  h.gateway.startGateway(h.config("second"));
  r.engine.updateBundle({ ...r.bundle, broadcasterTwitchId: "200", broadcasterLogin: "second" });
  r.resolvePicker({ query: "fixture song", raw: "fixture song" }); await new Promise(setImmediate);
  assert.deepEqual(h.sends, [{ channel: "first", text: "@viewer first reply" }]);
});

test("a delayed moderation announcement cannot transfer to the next channel", async () => {
  const h = harness(); h.gateway.startGateway(h.config("first"));
  let resolve;
  const response = new Promise(yes => { resolve = yes; });
  const priorFetch = globalThis.fetch;
  globalThis.fetch = () => response;
  try {
    const helix = loadFixtureOwner("../src/actions/helix.ts", {
      "../gateway/twitch.js": h.gateway,
      "../db/index.js": { getDb: () => ({ prepare: () => ({ run() {}, get: () => ({ twitch_user_id: "123", login: "viewer", trust_level: "regular" }) }) }) },
    });
    const pending = helix.executeFunnyTimeout({ proposal: { target: "viewer", reason: "fixture", duration: 5 },
      policy: { optInRequired: false, maxTimeoutDurationSeconds: 10 }, policyResult: {}, botAccount: h.config("first").botAccount,
      broadcasterTwitchId: "100", clientId: "fixture-client", mode: "live" });
    h.gateway.startGateway(h.config("second"));
    resolve(new Response("{}", { status: 200 }));
    assert.equal((await pending).executed, true, "the already-issued fixture action still has its real result");
    assert.deepEqual(h.sends, [], "its announcement does not enter the replacement channel");
  } finally { globalThis.fetch = priorFetch; }
});
