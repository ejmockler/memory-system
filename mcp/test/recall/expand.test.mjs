// expand.test.mjs — brief expansion: the switch, the merge order and its
// budgets (lib/recall/expand.js), and the wire schema for `queries`.
// Hermetic: pure calls.
//
// Run: node --test test/recall/expand.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { EXPAND_CAPS, pickSources, interleave, mergeExpansion, resolveExpand } from "../../lib/recall/expand.js";
import { TOOL } from "../../lib/tools/recall.js";

const m = (id, n = 10, extra = {}) => ({ id, content: id + "x".repeat(Math.max(0, n - id.length)), ...extra });

test("X1: switch is off by default and reads a comma list", () => {
  assert.deepEqual(resolveExpand({}), { windows: false, hop: false, sources: false, scope: false });
  assert.deepEqual(resolveExpand({ MEMORY_RECALL_EXPAND: "1" }), { windows: false, hop: false, sources: false, scope: false });
  assert.deepEqual(resolveExpand({ MEMORY_RECALL_EXPAND: " Windows , hop " }), { windows: true, hop: true, sources: false, scope: false });
  assert.deepEqual(resolveExpand({ MEMORY_RECALL_EXPAND: "hop" }), { windows: false, hop: true, sources: false, scope: false });
});

test("X2: the first brief is kept whole and in order; queues are spent round-robin", () => {
  const r = mergeExpansion({
    primary: [m("p1"), m("p2")],
    queues: [{ name: "a", items: [m("a1"), m("a2"), m("a3")] }, { name: "b", items: [m("b1")] }, { name: "empty", items: [] }],
    maxItems: 40, maxChars: 6000,
  });
  assert.deepEqual(r.memories.map((x) => x.id), ["p1", "p2", "a1", "b1", "a2", "a3"]);
  assert.deepEqual(r.counts, { a: 3, b: 1 });
});

test("X3: duplicates by id or by exact text never enter twice", () => {
  const r = mergeExpansion({
    primary: [m("p1")],
    queues: [{ name: "a", items: [m("p1"), { id: "dup", content: m("p1").content }, m("a1")] }, { name: "b", items: [m("a1"), m("b1")] }],
    maxItems: 40, maxChars: 6000,
  });
  assert.deepEqual(r.memories.map((x) => x.id), ["p1", "a1", "b1"]);
});

test("X4: budgets hold — an item that does not fit is skipped, a smaller one may still enter", () => {
  const r = mergeExpansion({
    primary: [m("p1", 50)],
    queues: [{ name: "a", items: [m("big", 60), m("s1", 20), m("s2", 20), m("s3", 20)] }],
    maxItems: 40, maxChars: 100,
  });
  assert.deepEqual(r.memories.map((x) => x.id), ["p1", "s1", "s2"]);
  assert.ok(r.memories.reduce((a, x) => a + x.content.length, 0) <= 100);
  const capped = mergeExpansion({ primary: [m("p1")], queues: [{ name: "a", items: [m("a1"), m("a2"), m("a3")] }], maxItems: 2, maxChars: 6000 });
  assert.equal(capped.memories.length, 2);
  const none = mergeExpansion({ primary: [m("p1")], queues: [], maxItems: 40, maxChars: 6000 });
  assert.deepEqual(none.memories.map((x) => x.id), ["p1"]);
  assert.deepEqual(none.counts, {});
});

test("X5: interleave alternates across query lists; extra fields survive the merge", () => {
  assert.deepEqual(interleave([[1, 2, 3], [4], [5, 6]]), [1, 4, 5, 2, 6, 3]);
  const r = mergeExpansion({ primary: [m("p1")], queues: [{ name: "windows", items: [m("n1", 10, { context_of: "p1" })] }], maxItems: 40, maxChars: 6000 });
  assert.equal(r.memories[1].context_of, "p1");
});

test("X6: `queries` is on the wire schema with the module's cap", () => {
  const q = TOOL.inputSchema.properties.queries;
  assert.equal(q.type, "array");
  assert.equal(q.maxItems, EXPAND_CAPS.QUERIES_MAX);
});

test("X7: `around` is on the wire schema; a malformed one is refused before any work", async () => {
  const a = TOOL.inputSchema.properties.around;
  assert.equal(a.type, "array");
  assert.equal(a.minItems, 1);
  assert.equal(a.maxItems, EXPAND_CAPS.AROUND_MAX);
  const ctx = { current_query: "q", recent_turns: [], agent_role: "default", time: "2026-01-01T00:00:00Z" };
  for (const bad of [[], "m1", [""], Array.from({ length: EXPAND_CAPS.AROUND_MAX + 1 }, (_, i) => `m${i}`)]) {
    await assert.rejects(() => TOOL.handler({ surrounding_context: ctx, conversation_id: "c", around: bad }), /around must be/);
  }
  await assert.rejects(() => TOOL.handler({ surrounding_context: ctx, conversation_id: "c", around: ["m1"], queries: ["x"] }), /cannot be combined/);
});

test("X8: sources — each derived hit gets one parent before any gets two; raw hits give none", () => {
  assert.deepEqual(resolveExpand({ MEMORY_RECALL_EXPAND: "sources" }), { windows: false, hop: false, sources: true, scope: false });
  const hits = [{ id: "d1", derivation_chain: ["a", "b", "c"] }, { id: "raw" }, { id: "d2", derivation_chain: ["a", "x"] }];
  assert.deepEqual(pickSources(hits, 2, 15), [["a", "d1"], ["b", "d1"], ["x", "d2"]]);
  assert.deepEqual(pickSources(hits, 2, 1), [["a", "d1"]]);
  assert.deepEqual(pickSources([{ id: "raw" }], 2, 15), []);
});

test("X9: scope — the period a query names; a bare month is not a date", async () => {
  const { queryDateWindow } = await import("../../lib/recall/expand.js");
  assert.equal(resolveExpand({ MEMORY_RECALL_EXPAND: "scope" }).scope, true);
  const iso = (w) => [new Date(w.fromMs).toISOString().slice(0, 10), new Date(w.toMs).toISOString().slice(0, 10)];
  assert.deepEqual(iso(queryDateWindow("as mentioned on 3 June, 2023?")), ["2023-06-02", "2023-06-05"]);
  assert.deepEqual(iso(queryDateWindow("on June 3rd, 2023")), ["2023-06-02", "2023-06-05"]);
  assert.deepEqual(iso(queryDateWindow("what happened in July 2023")), ["2023-07-01", "2023-08-01"]);
  assert.equal(queryDateWindow("what may happen"), null);
  assert.equal(queryDateWindow("what did we say last week"), null); // no clock given
  assert.deepEqual(iso(queryDateWindow("what did we say last week", "2026-12-07T10:00:00Z")), ["2026-11-23", "2026-12-07"]);
});
