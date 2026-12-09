// thread-index.test.mjs — lib/recall/thread-index.js: thread keys, ordering,
// duplicate collapse, incremental fold, cache round-trip, prefix-drift and
// torn-tail safety, source backfill. Hermetic: temp dirs only.
//
// Run: node --test test/recall/thread-index.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  THREAD_INDEX_CAPS, _resetThreadIndexMemo, awaitThreadIndexPersists, flushThreadIndex, loadThreadIndex,
  normalizeConversationId, threadIndexStatus, threadKeyOf, threadNeighbours, threadPosition, threadWindow,
} from "../../lib/recall/thread-index.js";

const tg = (id, ts, peer, extra = {}) => ({ id, kind: "fact", ts, source: "telegram", source_refs: [{ source_msg_id: `tg_${id}` }], provenance: { conversation_id: null }, features: { attribution: { peer_id: peer } }, ...extra });
const line = (r) => `${JSON.stringify(r)}\n`;
function fixture(rows) {
  const dir = mkdtempSync(join(tmpdir(), "thread-index-"));
  const ledgerPath = join(dir, "memory.jsonl");
  writeFileSync(ledgerPath, rows.map(line).join(""));
  return { dir, ledgerPath, cachePath: join(dir, "thread-index.cache.json"), sourcesDir: join(dir, "sources") };
}

test("T1: thread keys per source, day buckets collapse to the chat", () => {
  assert.equal(normalizeConversationId("daemon:thread:chat:123@s.whatsapp.net:day:2026-11-30"), "chat:123@s.whatsapp.net");
  const k = (row) => threadKeyOf({ kind: "fact", id: "x", ...row });
  assert.equal(k({ source: "whatsapp", provenance: { conversation_id: "daemon:thread:chat:J:day:2026-11-30" } }), "c:chat:J");
  assert.equal(k({ source: "whatsapp", provenance: { conversation_id: "daemon:thread:chat:J:day:2026-12-01" } }), "c:chat:J");
  assert.equal(k({ source: "imessage", features: { thread_keys: { chat_guid: "any;-;+1" } } }), "c:chat:any;-;+1");
  assert.equal(k({ source: "git-log", source_refs: [{ source_msg_id: "git:abc123:deadbeef" }], provenance: { conversation_id: "daemon:thread:repo:/r:author:a@b:day:2026-01-01" } }), "c:repo:/r:author:a@b");
  assert.equal(k({ source: "git-log", source_refs: [{ source_msg_id: "git:deadbeef" }] }), null);
  assert.equal(k({ source: "codex-cli", source_refs: [{ source_msg_id: "codex:0199-aa:12" }] }), "codex:0199-aa");
  assert.equal(k({ source: "slack", source_refs: [{ source_msg_id: "slack:T1:C9:1700.1" }] }), "slack:T1:C9");
  assert.equal(k({ source: "telegram", features: { attribution: { peer_id: 42 } } }), "telegram:peer:42");
  assert.equal(k({ source: "github-events", features: { thread_keys: { repo: "o/r", actor_login: "me" } } }), "c:repo:o/r");
  assert.equal(k({ source: "mail", source_refs: [{ source_msg_id: "gmail:1" }], features: { attribution: { sender_id: "a@b" } } }), null);
});

test("T2: order by time, duplicate copies collapse, any copy resolves", () => {
  _resetThreadIndexMemo();
  const dup = { ...tg("a2copy", "2026-01-02T00:00:00Z", 1), source_refs: [{ source_msg_id: "tg_a2" }] };
  const f = fixture([tg("a3", "2026-01-03T00:00:00Z", 1), tg("a1", "2026-01-01T00:00:00Z", 1), tg("b1", "2026-01-02T00:00:00Z", 2), tg("a2", "2026-01-02T00:00:00Z", 1), dup, { id: "p", kind: "policy" }, tg("a4", "2026-01-04T00:00:00Z", 1)]);
  const idx = loadThreadIndex(f);
  assert.equal(threadIndexStatus().via, "full-rebuild");
  assert.deepEqual(threadNeighbours(idx, tg("a2", "", 1), 1).sort(), ["a1", "a3"]);
  assert.deepEqual(threadNeighbours(idx, dup, 2).sort(), ["a1", "a3", "a4"]);
  assert.deepEqual(threadPosition(idx, tg("a4", "", 1)), { key: "telegram:peer:1", pos: 3, size: 4 });
  // threadWindow: oldest first, the row itself left out, clipped at the ends.
  assert.deepEqual(threadWindow(idx, tg("a2", "", 1), 2), ["a1", "a3", "a4"]);
  assert.deepEqual(threadWindow(idx, tg("a4", "", 1), 2), ["a2", "a3"]);
  assert.deepEqual(threadWindow(idx, { kind: "fact", id: "m", source: "mail" }, 2), []);
  assert.deepEqual(threadNeighbours(idx, tg("b1", "", 2), 2), []);
  assert.deepEqual(threadNeighbours(idx, { kind: "fact", id: "m", source: "mail" }, 2), []);
});

test("T3: appended rows are folded without a rebuild; cache round-trips in a new process", async () => {
  _resetThreadIndexMemo();
  const f = fixture([tg("a1", "2026-01-01T00:00:00Z", 1), tg("a2", "2026-01-02T00:00:00Z", 1)]);
  loadThreadIndex(f); await awaitThreadIndexPersists();
  assert.equal(loadThreadIndex(f) != null && threadIndexStatus().via, "memo");
  appendFileSync(f.ledgerPath, line(tg("a3", "2026-01-03T00:00:00Z", 1)));
  let idx = loadThreadIndex(f);
  assert.equal(threadIndexStatus().via, "memo+delta");
  assert.deepEqual(threadNeighbours(idx, tg("a2", "", 1), 1).sort(), ["a1", "a3"]);
  // Fresh process: the cache on disk predates a3; the delta is folded on load.
  _resetThreadIndexMemo();
  idx = loadThreadIndex(f);
  assert.equal(threadIndexStatus().via, "cache+delta");
  assert.deepEqual(threadNeighbours(idx, tg("a2", "", 1), 1).sort(), ["a1", "a3"]);
  // Flushed cache covers a3: reloading with the same bytes folds nothing new.
  assert.equal(await flushThreadIndex(f.ledgerPath, f.cachePath), true);
  _resetThreadIndexMemo();
  idx = loadThreadIndex(f);
  assert.deepEqual(threadPosition(idx, tg("a3", "", 1)), { key: "telegram:peer:1", pos: 2, size: 3 });
});

test("T4: a torn final line is not applied until it completes", () => {
  _resetThreadIndexMemo();
  const f = fixture([tg("a1", "2026-01-01T00:00:00Z", 1)]);
  const whole = line(tg("a2", "2026-01-02T00:00:00Z", 1));
  appendFileSync(f.ledgerPath, whole.slice(0, 40));
  let idx = loadThreadIndex(f);
  assert.equal(threadPosition(idx, tg("a2", "", 1)), null);
  appendFileSync(f.ledgerPath, whole.slice(40));
  idx = loadThreadIndex(f);
  assert.deepEqual(threadPosition(idx, tg("a2", "", 1)), { key: "telegram:peer:1", pos: 1, size: 2 });
});

test("T5: a rewritten ledger invalidates memo and cache (no stale threads)", async () => {
  _resetThreadIndexMemo();
  const f = fixture([tg("a1", "2026-01-01T00:00:00Z", 1), tg("a2", "2026-01-02T00:00:00Z", 1)]);
  loadThreadIndex(f); await awaitThreadIndexPersists();
  writeFileSync(f.ledgerPath, [tg("z1", "2026-01-01T00:00:00Z", 9), tg("z2", "2026-01-02T00:00:00Z", 9), tg("z3", "2026-01-03T00:00:00Z", 9)].map(line).join(""));
  let idx = loadThreadIndex(f);
  assert.equal(threadIndexStatus().via, "full-rebuild");
  assert.equal(threadPosition(idx, tg("a1", "", 1)), null);
  await awaitThreadIndexPersists();
  writeFileSync(f.ledgerPath, [tg("y1", "2026-01-01T00:00:00Z", 7), tg("y2", "2026-01-02T00:00:00Z", 7), tg("y3", "2026-01-03T00:00:00Z", 7), tg("y4", "2026-01-04T00:00:00Z", 7)].map(line).join(""));
  _resetThreadIndexMemo(); // new process, stale cache on disk
  idx = loadThreadIndex(f);
  assert.equal(threadIndexStatus().via, "full-rebuild");
  assert.equal(threadPosition(idx, tg("z1", "", 9)), null);
  assert.equal(threadPosition(idx, tg("y4", "", 7)).size, 4);
});

test("T6: a corrupt cache is ignored; a large ledger without a cache is refused inline", () => {
  _resetThreadIndexMemo();
  const f = fixture([tg("a1", "2026-01-01T00:00:00Z", 1)]);
  writeFileSync(f.cachePath, "{not json");
  assert.ok(loadThreadIndex(f) != null);
  assert.equal(threadIndexStatus().via, "full-rebuild");
  _resetThreadIndexMemo();
  const big = fixture([tg("a1", "2026-01-01T00:00:00Z", 1)]);
  const pad = line({ id: "pad", kind: "policy", blob: "x".repeat(1024 * 1024) });
  for (let i = 0; i <= THREAD_INDEX_CAPS.INLINE_REBUILD_MAX_BYTES / pad.length; i++) appendFileSync(big.ledgerPath, pad);
  assert.equal(loadThreadIndex(big), null);
  assert.match(threadIndexStatus().reason, /too-large/);
  assert.ok(loadThreadIndex({ ...big, allowFullRebuild: true }) != null);
});

test("T7: old rows with no key are recovered from the source ledgers on a full rebuild", async () => {
  _resetThreadIndexMemo();
  const old = (id, ts, source, mid) => ({ id, kind: "fact", ts, source, source_refs: [{ source_msg_id: mid }], provenance: { conversation_id: null }, features: {} });
  const rows = [old("t1", "2026-06-01T00:00:00Z", "telegram", "tg_1"), old("t2", "2026-06-02T00:00:00Z", "telegram", "tg_2"), old("i1", "2025-01-01T10:00:00Z", "imessage", "im-1"), old("i2", "2025-01-02T10:00:00Z", "imessage", "im-2"), old("m1", "2025-01-01T00:00:00Z", "mail", "gmail:1")];
  const f = fixture(rows);
  mkdirSync(f.sourcesDir);
  writeFileSync(join(f.sourcesDir, "telegram.jsonl"), [1, 2].map((n) => line({ source: "telegram", source_msg_id: `tg_${n}`, ts: "2026-06-01T00:00:00Z", raw_content: { peer_id: 77 } })).join(""));
  writeFileSync(join(f.sourcesDir, "imessage.jsonl"), [1, 2].map((n) => line({ source: "imessage", source_msg_id: `im-${n}`, ts: `2025-01-0${n}T10:00:00Z`, raw_content: { chat_guid: "any;-;+15550001" } })).join(""));
  let idx = loadThreadIndex(f);
  assert.deepEqual(threadNeighbours(idx, rows[0], 1), ["t2"]);
  assert.deepEqual(threadPosition(idx, rows[3]), { key: "c:chat:any;-;+15550001", pos: 1, size: 2 });
  assert.equal(threadPosition(idx, rows[4]), null);
  // A newer row stamped the modern way lands in the SAME thread as the backfilled ones.
  appendFileSync(f.ledgerPath, line({ id: "i3", kind: "fact", ts: "2026-08-01T00:00:00Z", source: "imessage", source_refs: [{ source_msg_id: "im-3" }], provenance: { conversation_id: "daemon:thread:chat:any;-;+15550001:day:2026-08-01" }, features: { thread_keys: { chat_guid: "any;-;+15550001" } } }));
  idx = loadThreadIndex(f);
  assert.deepEqual(threadNeighbours(idx, rows[3], 1).sort(), ["i1", "i3"]);
  // The backfilled keys survive the cache round-trip.
  await awaitThreadIndexPersists(); await flushThreadIndex(f.ledgerPath, f.cachePath);
  _resetThreadIndexMemo();
  idx = loadThreadIndex(f);
  assert.deepEqual(threadNeighbours(idx, rows[3], 1).sort(), ["i1", "i3"]);
  assert.equal(JSON.parse(readFileSync(f.cachePath, "utf8")).extra["telegram:peer:77"].length, 2);
  // A later duplicate COPY of a backfilled message (new row id, no key) joins its thread on an incremental fold.
  appendFileSync(f.ledgerPath, line(old("t1copy", "2026-06-01T00:00:00Z", "telegram", "tg_1")));
  idx = loadThreadIndex(f);
  assert.deepEqual(threadNeighbours(idx, old("t1copy", "", "telegram", "tg_1"), 1), ["t2"]);
  assert.equal(threadPosition(idx, rows[0]).size, 2);
});

test("T8: mail threads on the reply-chain root, at full rebuild and for rows that arrive later", () => {
  _resetThreadIndexMemo();
  const mail = (id, ts, mid) => ({ id, kind: "fact", ts, source: "mail", source_refs: [{ source_msg_id: mid }], provenance: { conversation_id: null }, features: { attribution: { sender_id: "a@b" } } });
  const src = (mid, headers) => line({ source: "mail", source_msg_id: mid, ts: "2026-01-01T00:00:00Z", raw_content: { headers } });
  const rows = [mail("m1", "2026-01-01T00:00:00Z", "gmail:1"), mail("m2", "2026-01-02T00:00:00Z", "gmail:2"), mail("x1", "2026-01-02T00:00:00Z", "gmail:9")];
  const f = fixture(rows);
  mkdirSync(f.sourcesDir);
  const mailLedger = join(f.sourcesDir, "mail.jsonl");
  writeFileSync(mailLedger, src("gmail:1", { "message-id": "<root@x>" }) + src("gmail:2", { "message-id": "<r2@x>", "in-reply-to": "<root@x>", references: "<root@x>" }) + src("gmail:9", { "message-id": "<other@x>" }));
  let idx = loadThreadIndex(f);
  assert.deepEqual(threadNeighbours(idx, rows[0], 2), ["m2"]);
  assert.deepEqual(threadPosition(idx, rows[2]), { key: "mail:<other@x>", pos: 0, size: 1 });
  // A reply promoted later: its source row is appended, then the fact row.
  appendFileSync(mailLedger, src("gmail:3", { "message-id": "<r3@x>", "in-reply-to": "<r2@x>", references: "<root@x> <r2@x>" }));
  appendFileSync(f.ledgerPath, line(mail("m3", "2026-01-03T00:00:00Z", "gmail:3")));
  idx = loadThreadIndex(f);
  assert.equal(threadIndexStatus().via, "memo+delta");
  assert.deepEqual(threadNeighbours(idx, rows[1], 1).sort(), ["m1", "m3"]);
});

test("names: a thread is found by a participant the query names; capitals guard common words", async () => {
  const { makeEmptyThreadIndex, applyThreadRow, threadsNamedIn, threadIds, idsInWindow } = await import("../../lib/recall/thread-index.js");
  const i = makeEmptyThreadIndex();
  const row = (id, name, ts, out = false) => ({ kind: "fact", id, ts, provenance: { conversation_id: "t-" + name.split(" ")[0] }, features: { attribution: { sender_name: name, is_outgoing: out } } });
  applyThreadRow(i, row("a", "Reshma K", "2026-01-01T00:00:00Z"));
  applyThreadRow(i, row("b", "May Lee", "2026-02-01T00:00:00Z"));
  applyThreadRow(i, row("c", "The Operator", "2026-02-02T00:00:00Z", true));
  assert.deepEqual(threadsNamedIn(i, "what did Reshma say about agents").map((n) => n.name), ["Reshma K"]);
  assert.deepEqual(threadsNamedIn(i, "what may happen"), []);
  assert.deepEqual(threadsNamedIn(i, "ask May about it").map((n) => n.name), ["May Lee"]);
  assert.deepEqual(threadsNamedIn(i, "notes from may lee").map((n) => n.name), ["May Lee"]);
  assert.deepEqual(threadsNamedIn(i, "The Operator"), []); // outgoing rows name nobody
  assert.deepEqual(threadIds(i, ["c:t-Reshma"]), ["a"]);
  assert.deepEqual(idsInWindow(i, Date.parse("2026-01-15"), Date.parse("2026-03-01")), ["b", "c"]);
});
