import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initDb, closeDb, getDb } from "../db/index.js";
import { baitWillExecute } from "./policy.js";
import type { BotPolicy } from "../runtime/config.js";

const basePolicy: BotPolicy = {
  autonomousRepliesEnabled: true, funModerationEnabled: true, funnyTimeoutEnabled: true,
  maxTimeoutDurationSeconds: 30, perViewerCooldownMinutes: 30, globalCooldownMinutes: 5,
  optInRequired: true, allowlist: [], denylist: [], sensitiveTopics: [], safeMode: false,
};

let tempDir: string;
before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fmn-policy-test-"));
  initDb(tempDir);
  const db = getDb();
  db.prepare(`INSERT INTO viewers (twitch_user_id, login, trust_level, is_regular, opt_in_fun_moderation)
              VALUES ('1', 'optedin', 'regular', 1, 1)`).run();
  db.prepare(`INSERT INTO viewers (twitch_user_id, login, trust_level, is_regular, opt_in_fun_moderation)
              VALUES ('2', 'notoptedin', 'regular', 1, 0)`).run();
});
after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("baitWillExecute true for an opted-in trusted viewer", () => {
  assert.equal(baitWillExecute(basePolicy, "optedin", "1"), true);
});

test("baitWillExecute false for a not-opted-in viewer in opt-in mode", () => {
  assert.equal(baitWillExecute(basePolicy, "notoptedin", "2"), false);
});

test("baitWillExecute false for an unknown viewer in opt-in mode", () => {
  assert.equal(baitWillExecute(basePolicy, "ghost", "999"), false);
});

test("baitWillExecute false when funny timeout disabled", () => {
  assert.equal(baitWillExecute({ ...basePolicy, funnyTimeoutEnabled: false }, "optedin", "1"), false);
});

test("baitWillExecute false for an opted-in MOD (helix floor)", () => {
  getDb().prepare(`INSERT INTO viewers (twitch_user_id, login, trust_level, is_regular, is_mod, opt_in_fun_moderation) VALUES ('9','modder','regular',1,1,1)`).run();
  assert.equal(baitWillExecute(basePolicy, "modder", "9"), false);
});
