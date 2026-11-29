import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initDb, closeDb, getDb } from "../db/index.js";
import { buildReplyContext, getChannelFacts, getRecentBotReplies } from "./context.js";

let tempDir: string;
before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fmn-ctx-test-"));
  initDb(tempDir);
});
after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("getChannelFacts returns nulls/zero on an empty sessions table", () => {
  const f = getChannelFacts();
  assert.equal(f.firstStreamAt, null);
  assert.equal(f.streamCount, 0);
});

test("getChannelFacts returns earliest started_at and the count", () => {
  const db = getDb();
  db.prepare("INSERT INTO stream_sessions (started_at) VALUES (?)").run("2026-02-10 18:00:00");
  db.prepare("INSERT INTO stream_sessions (started_at) VALUES (?)").run("2025-11-02 19:30:00");
  db.prepare("INSERT INTO stream_sessions (started_at) VALUES (?)").run("2026-01-05 20:00:00");
  const f = getChannelFacts();
  assert.equal(f.firstStreamAt, "2025-11-02 19:30:00");
  assert.equal(f.streamCount, 3);
});

test("getRecentBotReplies returns only replies to the given viewer, oldest first", () => {
  const db = getDb();
  db.prepare("INSERT INTO bot_messages (reply_text, viewer_target_id) VALUES (?, ?)").run("to A first", "AAA");
  db.prepare("INSERT INTO bot_messages (reply_text, viewer_target_id) VALUES (?, ?)").run("to B", "BBB");
  db.prepare("INSERT INTO bot_messages (reply_text, viewer_target_id) VALUES (?, ?)").run("to A second", "AAA");
  const a = getRecentBotReplies("AAA");
  assert.deepEqual(a, ["to A first", "to A second"]);
  assert.deepEqual(getRecentBotReplies("BBB"), ["to B"]);
  assert.deepEqual(getRecentBotReplies("CCC"), []);
});

test("confidence-weighted decay: high-confidence old note survives, low-confidence old note drops", () => {
  const db = getDb();
  // A viewer who spoke, so buildReplyContext finds the viewer row.
  db.prepare("INSERT INTO viewers (twitch_user_id, login, display_name) VALUES ('900', 'decaytest', 'decaytest')").run();
  // Both notes last confirmed 120 days ago. With staleDays=90:
  //   high conf 0.9 → window 90*1.4 = 126 days → 120 <= 126 → SURVIVES
  //   low  conf 0.45 → window 90*0.95 = 85.5 days → 120 > 85.5 → DROPS
  db.prepare(`INSERT INTO semantic_notes (scope, subject_type, subject_id, category, fact, confidence, status, last_confirmed_at)
              VALUES ('viewer','viewer','decaytest','viewer','high confidence durable fact', 0.9, 'active', datetime('now','-120 days'))`).run();
  db.prepare(`INSERT INTO semantic_notes (scope, subject_type, subject_id, category, fact, confidence, status, last_confirmed_at)
              VALUES ('viewer','viewer','decaytest','viewer','low confidence stale fact', 0.45, 'active', datetime('now','-120 days'))`).run();

  const ctx = buildReplyContext("decaytest", "900", 20, 90);
  const facts = ctx.targetViewer?.notes ?? [];
  assert.ok(facts.includes("high confidence durable fact"), "high-confidence old note should survive");
  assert.ok(!facts.includes("low confidence stale fact"), "low-confidence old note should have decayed out");
});

test("running_joke notes are retrieved in runningJokes and runningJokeIds", () => {
  const db = getDb();
  db.prepare(`
    INSERT INTO semantic_notes (scope, subject_type, subject_id, category, fact, confidence, status, last_confirmed_at)
    VALUES ('running_joke', 'channel', 'cute_tax', 'running_joke', 'Viewers joke about paying cute tax.', 0.9, 'active', datetime('now'))
  `).run();

  const ctx = buildReplyContext("decaytest", "900", 20, 90);
  assert.ok((ctx.runningJokes ?? []).includes("Viewers joke about paying cute tax."));
  assert.ok((ctx.runningJokeIds?.length ?? 0) >= 1);
});

test("buildReplyContext interleaves bot replies into recentMessages and skips Hm.", () => {
  const db = getDb();
  db.prepare("INSERT INTO viewers (twitch_user_id, login, display_name) VALUES ('901', 'chatter1', 'chatter1')").run();
  db.prepare("INSERT INTO events (event_type, twitch_user_id, message_text, occurred_at) VALUES ('chat_message', '901', 'first line', '2026-11-28 10:00:00')").run();
  db.prepare("INSERT INTO bot_messages (reply_text, viewer_target_id, occurred_at) VALUES ('bot real reply', '901', '2026-11-28 10:00:05')").run();
  db.prepare("INSERT INTO bot_messages (reply_text, viewer_target_id, occurred_at) VALUES ('Hm.', '901', '2026-11-28 10:00:07')").run();
  db.prepare("INSERT INTO events (event_type, twitch_user_id, message_text, occurred_at) VALUES ('chat_message', '901', 'second line', '2026-11-28 10:00:10')").run();

  const ctx = buildReplyContext("chatter1", "901", 20, 90, "auto_mark");
  const texts = ctx.recentMessages.map((m) => `${m.login}: ${m.text}`);
  const firstIdx = texts.indexOf("chatter1: first line");
  const botIdx = texts.indexOf("auto_mark: bot real reply");
  const secondIdx = texts.indexOf("chatter1: second line");
  assert.ok(firstIdx !== -1 && botIdx !== -1 && secondIdx !== -1);
  assert.ok(firstIdx < botIdx && botIdx < secondIdx, "bot reply should land chronologically between viewer lines");
  assert.ok(!texts.some((t) => t.endsWith("Hm.")), "canned Hm. replies must not pollute CHAT");
});

test("schema v6 columns exist on episodes and viewers", () => {
  const db = getDb();
  const epCols = (db.prepare("PRAGMA table_info(episodes)").all() as Array<{ name: string }>).map((c) => c.name);
  const viewerCols = (db.prepare("PRAGMA table_info(viewers)").all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(epCols.includes("notes_extracted_at"));
  assert.ok(viewerCols.includes("message_count"));
  assert.ok(viewerCols.includes("visit_days"));
  assert.ok(viewerCols.includes("last_visit_day"));
});
