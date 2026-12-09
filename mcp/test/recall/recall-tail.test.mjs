// recall-tail.test.mjs — the headline tail (kb/recall-rethink.md step 6):
// buildRecallTail in lib/tools/recall.js and its compact wire form.
// Hermetic: pure functions, no ledger, no index, no network.
//
// Run: node --test test/recall/recall-tail.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRecallTail } from "../../lib/tools/recall.js";
import { compactRecallEnvelope } from "../../lib/recall/wire-compact.js";
import { CAPS } from "../../lib/validation.js";

const mk = (id, content, ts = "2026-11-01T10:00:00.123Z") => ({ candidate: { memory_id: id, content, ts } });

test("T1: lists candidates beyond the brief, in the given order, up to the limit", () => {
  const scored = ["a", "b", "c", "d", "e"].map((id) => mk(id, `text ${id}`));
  const tail = buildRecallTail({ scored, briefIds: ["a", "b"], limit: 2, sourceOf: () => "mail" });
  assert.deepEqual(tail, [
    { id: "c", source: "mail", ts: "2026-11-01T10:00:00.123Z", head: "text c" },
    { id: "d", source: "mail", ts: "2026-11-01T10:00:00.123Z", head: "text d" },
  ]);
});

test("T2: limit 0 and an empty or missing pool give an empty tail", () => {
  assert.deepEqual(buildRecallTail({ scored: [mk("a", "x")], briefIds: [], limit: 0 }), []);
  assert.deepEqual(buildRecallTail({ scored: [], briefIds: [], limit: 5 }), []);
  assert.deepEqual(buildRecallTail({ limit: 5 }), []);
});

test("T3: a chunk of a memory already in the brief, or already listed, is not repeated", () => {
  const scored = [mk("a#1", "chunk of a"), mk("b#2", "first b"), mk("b#5", "second b"), mk("c", "c")];
  const tail = buildRecallTail({ scored, briefIds: ["a#0"], limit: 10 });
  assert.deepEqual(tail.map((e) => e.id), ["b#2", "c"]);
});

test("T4: a candidate the revision check refuses never appears", () => {
  const tail = buildRecallTail({ scored: [mk("a", "x"), mk("b", "y")], briefIds: [], limit: 10, verify: (id) => id !== "a" });
  assert.deepEqual(tail.map((e) => e.id), ["b"]);
});

test("T5: head is the whole content when short, one line; long content is cut and marked", () => {
  const whole = "w".repeat(CAPS.RECALL_TAIL_HEAD_WHOLE_CHARS);
  const long = "L".repeat(CAPS.RECALL_TAIL_HEAD_WHOLE_CHARS + 1);
  const tail = buildRecallTail({ scored: [mk("a", "two\n  lines\there"), mk("b", whole), mk("c", long)], briefIds: [], limit: 10 });
  assert.equal(tail[0].head, "two lines here");
  assert.equal(tail[1].head, whole, "exactly at the bound is still whole");
  assert.equal(tail[2].head, "L".repeat(CAPS.RECALL_TAIL_HEAD_CUT_CHARS) + "…");
});

test("T6: a throwing or absent source lookup degrades to null, never fails the tail", () => {
  const tail = buildRecallTail({ scored: [mk("a", "x")], briefIds: [], limit: 1, sourceOf: () => { throw new Error("no row"); } });
  assert.equal(tail[0].source, null);
  assert.equal(buildRecallTail({ scored: [mk("a", "x")], briefIds: [], limit: 1 })[0].source, null);
});

test("T7: default and maximum sizes are the measured ones", () => {
  assert.equal(CAPS.RECALL_TAIL_DEFAULT_ITEMS, 15);
  assert.equal(CAPS.RECALL_TAIL_MAX_ITEMS, 25);
});

test("T8: compact wire form keeps the tail, drops null source, trims milliseconds", () => {
  const env = { ok: true, error: null, meta: {}, data: { recall_id: "r", memories: [], tail: [
    { id: "c", source: null, ts: "2026-11-01T10:00:00.123Z", head: "text c" },
    { id: "d", source: "mail", ts: "2026-11-01T10:00:00.123Z", head: "text d" }] } };
  assert.deepEqual(compactRecallEnvelope(env).data.tail, [
    { id: "c", ts: "2026-11-01T10:00:00Z", head: "text c" },
    { id: "d", source: "mail", ts: "2026-11-01T10:00:00Z", head: "text d" },
  ]);
  const none = compactRecallEnvelope({ ok: true, data: { recall_id: "r", memories: [], tail: [] } });
  assert.ok(!("tail" in none.data));
});
