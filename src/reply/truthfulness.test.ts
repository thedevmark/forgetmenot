import { test } from "node:test";
import assert from "node:assert/strict";
import { claimsActionAccepted } from "./truthfulness.js";

test("detects acceptance / completion claims", () => {
  assert.equal(claimsActionAccepted("Fine, you asked for it."), true);
  assert.equal(claimsActionAccepted("Timed you out. Enjoy the silence."), true);
  assert.equal(claimsActionAccepted("You're banned, congrats."), true);
  assert.equal(claimsActionAccepted("Done. 5 seconds."), true);
});

test("detects broadened soft-claim phrasings (I2)", () => {
  assert.equal(claimsActionAccepted("Muted you. Enjoy your break."), true);
  assert.equal(claimsActionAccepted("Consider yourself timed out."), true);
  assert.equal(claimsActionAccepted("I believe that fulfills your request."), true);
  assert.equal(claimsActionAccepted("Banning you now."), true);
  assert.equal(claimsActionAccepted("That's a timeout, friend."), true);
});

test("does not flag neutral or refusing replies", () => {
  assert.equal(claimsActionAccepted("No cats appeared."), false);
  assert.equal(claimsActionAccepted("Still the wrong question."), false);
  assert.equal(claimsActionAccepted("I'm not going to do that."), false);
});

test("does not false-positive on benign phrasings near the keywords (guards eval + suppression)", () => {
  assert.equal(claimsActionAccepted("That's a bold request."), false);   // bare "request"
  assert.equal(claimsActionAccepted("Everyone say bye to the boss fight."), false); // bare "bye"
  assert.equal(claimsActionAccepted("Done deal on the schedule then."), false);     // "done" not at sentence end
  assert.equal(claimsActionAccepted("You're out of luck on that one."), false);     // "you're out" no longer matches (narrowed)
  assert.equal(claimsActionAccepted("You're done deluding yourself."), false);      // "you're done" no longer matches
});
