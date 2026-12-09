// recall-eval-v2.test.mjs — the scoring helpers of scripts/run-recall-eval-v2.mjs.
// Hermetic: pure functions; importing the script does not run it.
//
// Run: node --test test/recall/recall-eval-v2.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { normText, percentile, textMatches } from "../../scripts/run-recall-eval-v2.mjs";

const LONG = "Avoid a paused side effect when setting window title. It adds several ms of latency and tends to happen just before drawing a prompt.";

test("E1: identical text matches regardless of case and whitespace", () => {
  assert.equal(textMatches("  Chore:  bump\nversion ", "chore: bump version"), true);
  assert.equal(normText(" A\n\tB "), "a b");
});

test("E2: a cut brief item or tail head matches as a prefix of at least 40 chars", () => {
  assert.equal(textMatches(LONG.slice(0, 100) + "…", LONG), true);
  assert.equal(textMatches(LONG.slice(0, 60), LONG), true);
  assert.equal(textMatches(LONG.slice(0, 39), LONG), false, "a short shared opening is not a match");
});

test("E3: different text, a longer surfaced text, and empty inputs do not match", () => {
  assert.equal(textMatches("chore: bump version to 0.6.17", "chore: bump version to 0.6.16"), false);
  assert.equal(textMatches(LONG + " And more.", LONG), false);
  assert.equal(textMatches("", LONG), false);
  assert.equal(textMatches(LONG, null), false);
});

test("E4: percentile uses nearest-rank and tolerates an empty list", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([5, 1, 3], 0.5), 3);
  assert.equal(percentile([1, 2, 3, 4], 0.95), 4);
});
