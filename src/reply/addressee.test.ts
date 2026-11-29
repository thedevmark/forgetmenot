import { test } from "node:test";
import assert from "node:assert/strict";
import { enforceMentionAddressee } from "./addressee.js";

test("rewrites a wrong leading @tag to the mentioner", () => {
  assert.equal(
    enforceMentionAddressee("@nightmareul most people don't. why would they?", "thedeutschmark"),
    "@thedeutschmark most people don't. why would they?",
  );
});

test("leaves a correct leading @tag untouched (case-insensitive)", () => {
  assert.equal(enforceMentionAddressee("@thedeutschmark sure.", "thedeutschmark"), "@thedeutschmark sure.");
  assert.equal(enforceMentionAddressee("@Surf hi", "surf"), "@Surf hi");
});

test("leaves replies with no leading @tag untouched", () => {
  assert.equal(enforceMentionAddressee("no tag here", "surf"), "no tag here");
  assert.equal(enforceMentionAddressee("that's wild lol", "surf"), "that's wild lol");
});

test("relay guard: keeps a third-party @tag the mentioner explicitly referenced (M1)", () => {
  // thedeutschmark asked the bot to address @nightmareul — keep it.
  assert.equal(
    enforceMentionAddressee("@nightmareul he's right, you know", "thedeutschmark", "@auto_mark tell @nightmareul he's right"),
    "@nightmareul he's right, you know",
  );
  // But if the mentioner did NOT reference that third party, still rewrite (D2).
  assert.equal(
    enforceMentionAddressee("@nightmareul most people don't", "thedeutschmark", "cause its fun pussy @auto_mark"),
    "@thedeutschmark most people don't",
  );
});
