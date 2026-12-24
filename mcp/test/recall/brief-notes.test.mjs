// brief-notes: source freshness and thread_more (lib/recall/brief-notes.js).
import assert from "node:assert/strict";
import { test } from "node:test";

import { appRunning, sourceFreshness, threadMore, upstreamClosedHealthNotes } from "../../lib/recall/brief-notes.js";
import { applyThreadRow, makeEmptyThreadIndex } from "../../lib/recall/thread-index.js";
import { queryDateWindow } from "../../lib/recall/expand.js";

const H = 3600000;
const snap = (over) => ({ source: "mail", installed: true, append_age_ms: 2 * H, ledger_age_ms: 3 * H, threshold_ms: 48 * H, reason: "fresh", ...over });

test("a fresh source with its application running says nothing", () => {
  assert.deepEqual(sourceFreshness({ snapshot: [snap()], isRunning: () => true }), []);
});

test("a closed application is reported even when the last capture is recent", () => {
  assert.deepEqual(sourceFreshness({ snapshot: [snap()], isRunning: () => false }),
    [{ source: "mail", state: "upstream_closed", app: "Mail", last_capture_h: 2 }]);
});

test("an unknown probe result is not reported as closed", () => {
  assert.deepEqual(sourceFreshness({ snapshot: [snap()], isRunning: () => null }), []);
});

test("a stale source is reported with its threshold; uninstalled ones are not", () => {
  const out = sourceFreshness({
    snapshot: [snap({ source: "whatsapp", append_age_ms: 30 * H, ledger_age_ms: 31 * H, threshold_ms: 12 * H, reason: "stale" }),
               snap({ source: "slack", installed: false, reason: "not_installed" })],
    isRunning: () => true,
  });
  assert.deepEqual(out, [{ source: "whatsapp", state: "stale", last_capture_h: 30, threshold_h: 12 }]);
});

test("only restricts the answer to the named sources", () => {
  const s = [snap(), snap({ source: "whatsapp", reason: "stale", threshold_ms: 12 * H, append_age_ms: 30 * H })];
  assert.deepEqual(sourceFreshness({ snapshot: s, isRunning: () => false, only: ["whatsapp"] }).map((e) => e.source), ["whatsapp"]);
});

test("appRunning maps pgrep exit codes and is null off macOS", () => {
  assert.equal(appRunning("Mail", { platform: "linux" }), null);
  assert.equal(appRunning("Mail", { platform: "darwin", exec: () => "1\n" }), true);
  assert.equal(appRunning("Mail", { platform: "darwin", exec: () => { const e = new Error("x"); e.status = 1; throw e; } }), false);
  assert.equal(appRunning("Mail", { platform: "darwin", exec: () => { throw new Error("timeout"); } }), null);
});

test("health note line for a closed application", () => {
  assert.deepEqual(upstreamClosedHealthNotes([{ source: "mail", state: "upstream_closed", app: "Mail", last_capture_h: 2 }, { source: "x", state: "stale" }]),
    ["source_upstream_closed: mail app=Mail last_append_h=2"]);
});

function fixture() {
  const index = makeEmptyThreadIndex(); const rows = new Map();
  const add = (id, conv, iso, content) => {
    const row = { id, kind: "fact", source: "whatsapp", content, ts: iso, provenance: { conversation_id: conv } };
    rows.set(id, row); applyThreadRow(index, row, null);
  };
  for (let i = 0; i < 8; i++) add(`a${i}`, "conv-a", `2026-12-19T02:0${i}:00.000Z`, `message a ${i}`);
  add("a-mid", "conv-a", "2026-12-10T02:00:00.000Z", "between");
  add("a-old", "conv-a", "2026-12-01T02:00:00.000Z", "old message");
  add("b0", "conv-b", "2026-12-19T05:00:00.000Z", "lone message");
  return { index, rows };
}

test("thread_more reports a thread with unshown nearby messages", () => {
  const { index, rows } = fixture();
  assert.deepEqual(threadMore(index, rows, ["a0", "b0"]), [{ around: "a0", shown: 1, nearby: 8 }]);
});

test("thread_more keeps brief order and reports at most three threads", () => {
  const { index, rows } = fixture();
  for (const c of ["c", "d", "e", "f"]) for (let i = 0; i < 3; i++) {
    const row = { id: `${c}${i}`, kind: "fact", source: "whatsapp", content: `m ${c} ${i}`, ts: `2026-12-19T03:0${i}:00.000Z`, provenance: { conversation_id: `conv-${c}` } };
    rows.set(row.id, row); applyThreadRow(index, row, null);
  }
  assert.deepEqual(threadMore(index, rows, ["c0", "a0", "d0", "e0", "f0"]).map((e) => e.around), ["c0", "a0", "d0"]);
});

test("thread_more is empty when the brief shows the whole nearby exchange", () => {
  const { index, rows } = fixture();
  assert.deepEqual(threadMore(index, rows, ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "b0"]), []);
});

test("thread_more does not count what lies between two distant hits", () => {
  const { index, rows } = fixture();
  assert.deepEqual(threadMore(index, rows, ["a-old", "a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7"]), []);
});

test("thread_more tolerates a missing index, missing rows and unthreaded rows", () => {
  const { index, rows } = fixture();
  assert.deepEqual(threadMore(null, rows, ["a0"]), []);
  assert.deepEqual(threadMore(index, new Map(), ["a0"]), []);
  rows.set("n1", { id: "n1", kind: "fact", source: "note", content: "no thread", ts: "2026-12-19T02:00:00.000Z" });
  assert.deepEqual(threadMore(index, rows, ["n1"]), []);
});

test("queryDateWindow reads 'today' against the given clock", () => {
  const w = queryDateWindow("what did they say today", "2026-12-19T03:08:00.000Z");
  assert.equal(w.label, "today");
  assert.ok(w.fromMs <= Date.parse("2026-12-18T20:00:00.000Z") && w.toMs >= Date.parse("2026-12-19T03:08:00.000Z"));
  assert.equal(queryDateWindow("what did they say today", undefined), null);
});
