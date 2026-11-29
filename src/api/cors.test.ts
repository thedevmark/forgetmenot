import { test } from "node:test";
import assert from "node:assert/strict";
import { isTrustedMutationOrigin } from "./cors.js";

// A "simple" cross-origin POST (text/plain) skips the CORS preflight, so
// the origin gate is what stops a random website from reconfiguring the bot.

test("trusts requests with no Origin (tray, curl, direct navigation)", () => {
  assert.equal(isTrustedMutationOrigin(undefined), true);
});

test("trusts the runtime's own loopback pages", () => {
  assert.equal(isTrustedMutationOrigin("http://127.0.0.1:7331"), true);
  assert.equal(isTrustedMutationOrigin("http://localhost:7331"), true);
  assert.equal(isTrustedMutationOrigin("http://[::1]:7331"), true);
});

test("trusts the allowlisted Streamer Online origin", () => {
  assert.equal(isTrustedMutationOrigin("https://streamer.deutschmark.online"), true);
});

test("rejects arbitrary websites and lookalike hosts", () => {
  assert.equal(isTrustedMutationOrigin("https://evil.example"), false);
  assert.equal(isTrustedMutationOrigin("https://streamer.deutschmark.online.evil.example"), false);
  assert.equal(isTrustedMutationOrigin("http://127.0.0.1.evil.example"), false);
  assert.equal(isTrustedMutationOrigin("null"), false);
});
