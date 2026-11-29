import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initDb, closeDb, getDb } from "../db/index.js";
import { timeoutDenyReason } from "./helix.js";
import type { BotPolicy } from "../runtime/config.js";

const policy: BotPolicy = {
  autonomousRepliesEnabled: true, funModerationEnabled: true, funnyTimeoutEnabled: true,
  maxTimeoutDurationSeconds: 30, perViewerCooldownMinutes: 30, globalCooldownMinutes: 5,
  optInRequired: true, allowlist: [], denylist: [], sensitiveTopics: [], safeMode: false,
};

let tempDir: string;
before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fmn-helix-test-"));
  initDb(tempDir);
  const db = getDb();
  db.prepare(`INSERT INTO viewers (twitch_user_id, login, trust_level, is_regular, is_mod, opt_in_fun_moderation) VALUES ('1','goodtarget','regular',1,0,1)`).run();
  db.prepare(`INSERT INTO viewers (twitch_user_id, login, trust_level, is_regular, is_mod, opt_in_fun_moderation) VALUES ('2','modtarget','regular',1,1,1)`).run();
  db.prepare(`INSERT INTO viewers (twitch_user_id, login, trust_level, is_regular, is_vip, opt_in_fun_moderation) VALUES ('3','viptarget','regular',1,1,1)`).run();
});
after(() => { closeDb(); fs.rmSync(tempDir, { recursive: true, force: true }); });

test("clears all floors for an opted-in trusted regular", () => {
  assert.equal(timeoutDenyReason("goodtarget", policy), null);
});
test("denies a mod even when opted in", () => {
  assert.equal(timeoutDenyReason("modtarget", policy), "target_is_mod");
});
test("denies a vip in opt-in mode", () => {
  assert.equal(timeoutDenyReason("viptarget", policy), "target_is_vip");
});
test("denies an unknown target", () => {
  assert.equal(timeoutDenyReason("ghost", policy), "target_not_found");
});
test("denies the broadcaster when broadcasterTwitchId matches", () => {
  assert.equal(timeoutDenyReason("goodtarget", policy, "1"), "target_is_broadcaster");
});
