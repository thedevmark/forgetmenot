import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPostGenFilters } from "./postprocess.js";

test("onFilter reports structured filter names for openers, substrate, and non-bait timeouts", () => {
  const openerHits: string[] = [];
  const openerRes = applyPostGenFilters(
    { text: "Oh, nice shot.", proposal: null },
    { login: "viewer", message: "did you see that", onFilter: (f) => openerHits.push(f) },
  );
  assert.equal(openerRes.text, "Nice shot.");
  assert.deepEqual(openerHits, ["banned_opener"]);

  const subHits: string[] = [];
  const subRes = applyPostGenFilters(
    { text: "My circuits are overloaded.", proposal: null },
    { login: "viewer", message: "whats up", onFilter: (f) => subHits.push(f) },
  );
  assert.equal(subRes.text, "Hm.");
  assert.deepEqual(subHits, ["substrate_tier1_full"]);

  const gateHits: string[] = [];
  const gateRes = applyPostGenFilters(
    {
      text: "nice try.",
      proposal: { action: "timeout_funny", target: "viewer", duration: 5, reason: "spontaneous", confidence: 0.9 },
    },
    { login: "viewer", message: "whats for dinner", onFilter: (f) => gateHits.push(f) },
  );
  assert.equal(gateRes.proposal, null);
  assert.deepEqual(gateHits, ["timeout_non_bait_gate"]);
});

test("PROMPT_LABEL_REGEX scrubs new live-context and running-joke headers", () => {
  for (const leak of [
    "RUNNING JOKES: cute tax",
    "NOW PLAYING: After Dark",
    "STREAMER SPEECH: hello",
    "AUTONOMOUS CHIME: sure",
  ]) {
    const hits: string[] = [];
    const res = applyPostGenFilters(
      { text: leak, proposal: null },
      { login: "viewer", message: "hi", onFilter: (f) => hits.push(f) },
    );
    assert.equal(res.text, "Hm.", `expected "${leak}" to be scrubbed`);
    assert.ok(hits.includes("prompt_label"));
  }
});
