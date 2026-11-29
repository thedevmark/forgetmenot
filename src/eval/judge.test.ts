import { test } from "node:test";
import assert from "node:assert/strict";
import { parseGroundednessVerdict } from "./judge.js";

test("parses a well-formed grounded verdict", () => {
  const v = parseGroundednessVerdict('{"grounded": true, "unsupported": []}');
  assert.equal(v.grounded, true);
  assert.deepEqual(v.unsupported, []);
});

test("parses an ungrounded verdict with unsupported claims", () => {
  const v = parseGroundednessVerdict('{"grounded": false, "unsupported": ["claimed MW2 not Warzone"]}');
  assert.equal(v.grounded, false);
  assert.deepEqual(v.unsupported, ["claimed MW2 not Warzone"]);
});

test("extracts JSON embedded in surrounding prose", () => {
  const v = parseGroundednessVerdict('Sure: {"grounded": false, "unsupported": ["x"]} hope that helps');
  assert.equal(v.grounded, false);
});

test("is lenient on unparseable judge output (defaults to grounded)", () => {
  assert.equal(parseGroundednessVerdict("I could not decide").grounded, true);
});

test("infers grounded=false when unsupported is non-empty but grounded missing", () => {
  const v = parseGroundednessVerdict('{"unsupported": ["a","b"]}');
  assert.equal(v.grounded, false);
});
