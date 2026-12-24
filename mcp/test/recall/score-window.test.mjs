// score-window.test.mjs — the scored window and the brief pool cut from it
// (lib/recall/score-window.js), and the retirement of the reranker.
//
// Until 2026-12-09 a listwise reranker sat between Layer-2 scoring and MMR.
// It was deployed switched off and then removed. This suite pins what is left:
//
//   U1-U5  selectBriefPool: final_score order, memory_id tiebreak, the two
//          size caps, same entry objects; capsSnapshot key set.
//   E1     end to end, with the four retired env switches unset and then set
//          to a range of values: recall returns the same brief every time,
//          the surfaced items come from the top-N scored window in
//          final_score order, and nothing connects to the address the retired
//          LOCAL_RERANKER_URL points at or calls global fetch.
//   E2     neither the response nor the newly written recall row carries a
//          retired reranker field.
//   H1     readers still accept a historical row that carries those fields.
//   X1     the reranker modules are gone from the tree.
//
// HERMETICITY: mkdtempSync root + env set BEFORE any dynamic import of
// memory-system modules. The embedder points at a dead port (BM25-only
// recall). The only listener is this suite's own counter on 127.0.0.1.
//
// Run: node test/recall/score-window.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { skipIfDaemonActive } from "../_hermetic-daemon-skip.mjs";
skipIfDaemonActive("score-window");

const RETIRED_ENV = [
  "RECALL_RERANK_ENABLED",
  "LOCAL_RERANKER_ENABLED",
  "LOCAL_RERANKER_URL",
  "LOCAL_RERANKER_TIMEOUT_MS",
];

// ---------------------------------------------------------------------------
// 1. Hermetic root + env BEFORE any dynamic import.
// ---------------------------------------------------------------------------
const TMP_ROOT = mkdtempSync(join(tmpdir(), "memsys-score-window-"));
const MEMORY_ROOT = join(TMP_ROOT, "memory-system");
const POLICY_DIR = join(MEMORY_ROOT, "policy");
const STORAGE_DIR = join(MEMORY_ROOT, "storage");
const LEDGERS_DIR = join(MEMORY_ROOT, "ledgers");
const INDICES_DIR = join(MEMORY_ROOT, "indices");
for (const d of [POLICY_DIR, STORAGE_DIR, LEDGERS_DIR, INDICES_DIR]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}
process.env.MEMORY_ROOT = MEMORY_ROOT;
process.env.POLICY_BASE_DIR = POLICY_DIR;
process.env.STORAGE_BASE_DIR = STORAGE_DIR;
process.env.LEDGERS_BASE_DIR = LEDGERS_DIR;
process.env.MEMORY_QUERYD = "off";
process.env.LOCAL_EMBED_URL = "http://127.0.0.1:1"; // dead port -> BM25-only recall
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
for (const k of RETIRED_ENV) delete process.env[k];

// A listener standing where a rerank server would be. Any connection to it is
// a rerank request.
let rerankPortConnections = 0;
const rerankPortServer = createServer((req, res) => {
  res.statusCode = 500;
  res.end();
});
rerankPortServer.on("connection", () => {
  rerankPortConnections += 1;
});
await new Promise((resolve) => rerankPortServer.listen(0, "127.0.0.1", resolve));
const RERANK_URL = `http://127.0.0.1:${rerankPortServer.address().port}`;

// Global fetch spy. Nothing on the recall path may use it (the embedder client
// uses node:http against LOCAL_EMBED_URL).
const realFetch = globalThis.fetch;
const fetchCalls = [];
globalThis.fetch = async (input) => {
  fetchCalls.push(String(input && input.url ? input.url : input));
  throw new Error("score-window.test: global fetch is not allowed here");
};

process.on("exit", () => {
  globalThis.fetch = realFetch;
  try {
    rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

// ---------------------------------------------------------------------------
// 2. Dynamic imports AFTER env override.
// ---------------------------------------------------------------------------
const { memoryLedgerPath, recallLedgerPath } = await import("../../lib/config.js");
const recallMod = await import("../../lib/tools/recall.js");
const { selectBriefPool, capsSnapshot } = await import(
  "../../lib/recall/score-window.js"
);
const { saveIndices, _resetCaches } = await import("../../lib/recall/index-cache.js");
const { _resetTransitiveOrphanCaches } = await import("../../lib/recall/hard-gates.js");
const { Bm25Index } = await import("../../lib/recall/bm25-index.js");
const { HnswIndex } = await import("../../lib/recall/hnsw-index.js");
const { CAPS } = await import("../../lib/validation.js");
const { computeRecallObservables } = await import(
  "../../lib/recall/recall-observables.js"
);

const MODEL_VERSION = CAPS.ACTIVE_EMBED_MODEL_VERSION;

function entry(memory_id, final_score) {
  return { candidate: { memory_id }, score_components: { final_score } };
}
const ids = (arr) => arr.map((s) => s.candidate.memory_id);

// ---------------------------------------------------------------------------
// U1-U5 — the module.
// ---------------------------------------------------------------------------
test("U1: window sizes keep their values under the new names", () => {
  assert.equal(CAPS.RECALL_SCORE_WINDOW_SIZE, 15);
  assert.equal(CAPS.RECALL_BRIEF_POOL_SIZE, 15);
  assert.equal("RECALL_RERANK_INPUT_SIZE" in CAPS, false);
  assert.equal("RECALL_RERANK_OUTPUT_SIZE" in CAPS, false);
  assert.equal("LOCAL_RERANKER_ENABLED" in CAPS, false);
});

test("U2: selectBriefPool orders by final_score desc, ties by memory_id asc", () => {
  const a = entry("m_c", 0.2);
  const b = entry("m_b", 0.9);
  const c = entry("m_a", 0.2);
  const d = entry("m_d", 0.5);
  const out = selectBriefPool([a, b, c, d]);
  assert.deepEqual(ids(out), ["m_b", "m_d", "m_a", "m_c"]);
  // Same objects, not copies; the input array is not reordered.
  assert.equal(out[0], b);
  assert.equal(out[3], a);
  assert.deepEqual(ids([a, b, c, d]), ["m_c", "m_b", "m_a", "m_d"]);
});

test("U3: only the first RECALL_SCORE_WINDOW_SIZE entries are considered", () => {
  const n = CAPS.RECALL_SCORE_WINDOW_SIZE;
  const window = [];
  for (let i = 0; i < n; i++) window.push(entry(`in_${String(i).padStart(2, "0")}`, 0.5 - i * 0.01));
  // Entries past the window never enter the pool, whatever their score.
  const past = [entry("out_hi", 99), entry("out_lo", -1)];
  const out = selectBriefPool([...window, ...past]);
  assert.equal(out.length, Math.min(n, CAPS.RECALL_BRIEF_POOL_SIZE));
  assert.equal(ids(out).some((id) => id.startsWith("out_")), false);
  assert.deepEqual(ids(out), ids(window).slice(0, CAPS.RECALL_BRIEF_POOL_SIZE));
});

test("U4: selectBriefPool is defensive on empty / non-array input", () => {
  assert.deepEqual(selectBriefPool([]), []);
  assert.deepEqual(selectBriefPool(null), []);
  assert.deepEqual(selectBriefPool(undefined), []);
});

test("U5: capsSnapshot is the two window sizes plus the salience triple", () => {
  const snap = capsSnapshot();
  assert.deepEqual(Object.keys(snap).sort(), [
    "RECALL_BRIEF_POOL_SIZE",
    "RECALL_SCORE_WINDOW_SIZE",
    "SALIENCE_ALPHA",
    "SALIENCE_VERSION",
    "SALIENCE_WEIGHTS_V1_HASH",
  ]);
  assert.equal(snap.RECALL_SCORE_WINDOW_SIZE, 15);
  assert.equal(snap.RECALL_BRIEF_POOL_SIZE, 15);
  assert.equal(typeof snap.SALIENCE_WEIGHTS_V1_HASH, "string");
});

// ---------------------------------------------------------------------------
// Fixture: 24 distinct facts that all BM25-match the probe, more than one
// window's worth, so the window cap is exercised.
// ---------------------------------------------------------------------------
const TS = "2026-06-01T00:00:00.000Z";
const FILLER = [
  "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
  "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa",
  "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey", "xray",
];
function fixtureRows() {
  return FILLER.map((w, i) => {
    // Ages spread over months so the recency term separates the scores by
    // far more than the drift of the wall clock between two recalls. The
    // order is scrambled against the id order so the tiebreak cannot stand in
    // for the score sort.
    const ageDays = ((i * 7) % FILLER.length) * 9;
    const ts = new Date(Date.parse(TS) - ageDays * 86400000).toISOString();
    return {
    id: `fact_sw_${String(i).padStart(2, "0")}`,
    kind: "fact",
    content:
      `${"wombat burrow ".repeat(1 + (i % 4))}survey note ${w} ` +
      `${`${w} filler `.repeat(i % 5)}entry ${i}`,
    created_at: ts,
    ts,
    source_refs: [{ source: "test", consent_basis: "first_party" }],
    features: { embedding_model_version: MODEL_VERSION },
    };
  });
}
function writeFixture(rows) {
  writeFileSync(memoryLedgerPath(), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", {
    mode: 0o600,
  });
  const bm25 = new Bm25Index();
  for (const r of rows) {
    bm25.add({ memory_id: r.id, content: r.content, kind: r.kind, ts: r.ts, entities: [] });
  }
  const hnsw = new HnswIndex({
    dims: CAPS.EMBEDDING_DIM_4096,
    embedding_model_version: MODEL_VERSION,
  });
  saveIndices(MODEL_VERSION, { bm25, hnsw });
  _resetCaches();
  _resetTransitiveOrphanCaches();
}
function recallArgs(n) {
  return {
    surrounding_context: {
      current_query: "wombat burrow survey note",
      recent_turns: [{ role: "user", content: "wombat burrow survey" }],
      agent_role: "assistant",
      time: "2026-06-02T12:00:00.000Z",
      ambient: null,
      recent_recall_ids: [],
    },
    conversation_id: `conv_score_window_${n}`,
    max_items: 15,
    max_chars: 6000,
  };
}
function readRecallRows() {
  const p = recallLedgerPath();
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

const RETIRED_RESPONSE_KEYS = [
  "degraded_recall_layer3",
  "rerank_failed_reason",
  "layer3_latency_ms",
  "rerank_input_count",
  "rerank_output_count",
];
const RETIRED_EVENT_KEYS = [
  "rerank_attempted",
  "rerank_failed_reason",
  "layer3_latency_ms",
  "degraded_recall_layer3",
  "rerank_instruction_hash",
  "rerank_caps_snapshot",
  "rerank_model_version",
];

// Every setting the switches ever took, plus junk. LOCAL_RERANKER_URL always
// points at this suite's counting listener.
const ENV_VARIANTS = [
  {},
  { RECALL_RERANK_ENABLED: "1" },
  { RECALL_RERANK_ENABLED: "0" },
  { RECALL_RERANK_ENABLED: "1", LOCAL_RERANKER_ENABLED: "1", LOCAL_RERANKER_URL: RERANK_URL },
  { RECALL_RERANK_ENABLED: "1", LOCAL_RERANKER_ENABLED: "0", LOCAL_RERANKER_URL: RERANK_URL },
  { LOCAL_RERANKER_ENABLED: "true", LOCAL_RERANKER_URL: RERANK_URL, LOCAL_RERANKER_TIMEOUT_MS: "1" },
  {
    RECALL_RERANK_ENABLED: "yes please",
    LOCAL_RERANKER_ENABLED: "",
    LOCAL_RERANKER_URL: RERANK_URL,
    LOCAL_RERANKER_TIMEOUT_MS: "not-a-number",
  },
];

test("E1/E2: retired env switches change nothing and cause no rerank request", async () => {
  writeFixture(fixtureRows());

  let reference = null;
  for (let n = 0; n < ENV_VARIANTS.length; n++) {
    const variant = ENV_VARIANTS[n];
    for (const k of RETIRED_ENV) delete process.env[k];
    for (const [k, v] of Object.entries(variant)) process.env[k] = v;
    const label = `variant ${n} ${JSON.stringify(Object.keys(variant))}`;

    const rowsBefore = readRecallRows().length;
    const env = await recallMod.TOOL.handler(recallArgs(n));
    assert.equal(env.ok, true, `${label}: ok envelope`);
    const data = env.data;
    const memIds = data.memories.map((m) => m.id);
    assert.ok(memIds.length >= 2, `${label}: brief is non-trivial (${memIds.length})`);
    assert.ok(memIds.length <= CAPS.RECALL_BRIEF_POOL_SIZE, `${label}: brief within the pool size`);

    // E2 — no retired key on the response.
    for (const k of RETIRED_RESPONSE_KEYS) {
      assert.equal(k in data, false, `${label}: response carries ${k}`);
    }

    // The row this recall wrote.
    const rows = readRecallRows();
    assert.equal(rows.length, rowsBefore + 1, `${label}: exactly one recall row written`);
    const ev = rows[rows.length - 1];
    assert.equal(ev.id, data.recall_id);
    for (const k of RETIRED_EVENT_KEYS) {
      assert.equal(k in ev, false, `${label}: recall row carries ${k}`);
    }
    for (const s of ev.surfaced) {
      assert.equal("rerank_score" in s, false, `${label}: surfaced entry carries rerank_score`);
    }
    for (const c of ev.candidates_pre_truncation) {
      assert.equal("rerank_score" in c, false, `${label}: candidate entry carries rerank_score`);
    }
    assert.deepEqual(ev.caps_snapshot, capsSnapshot(), `${label}: caps_snapshot`);

    // E1 — the scored window is the top RECALL_SCORE_WINDOW_SIZE kept
    // candidates in final_score order (ties: memory_id ascending).
    const kept = ev.candidates_pre_truncation.filter((c) => c.dropped_at_layer2_output !== true);
    assert.ok(
      kept.length > CAPS.RECALL_SCORE_WINDOW_SIZE,
      `${label}: fixture overflows the window (${kept.length} kept)`,
    );
    for (let i = 1; i < kept.length; i++) {
      const prev = kept[i - 1];
      const cur = kept[i];
      assert.ok(
        prev.score > cur.score || (prev.score === cur.score && prev.memory_id < cur.memory_id),
        `${label}: candidates in final_score order at ${i}`,
      );
    }
    const windowIds = kept.slice(0, CAPS.RECALL_SCORE_WINDOW_SIZE).map((c) => c.memory_id);
    const scoreById = new Map(kept.map((c) => [c.memory_id, c.score]));

    // Every surfaced item comes from the window, and the surfaced ids are the
    // response's memories in the same order.
    const surfacedIds = ev.surfaced.map((s) => s.memory_id);
    assert.deepEqual(surfacedIds, memIds, `${label}: surfaced[] matches the response order`);
    for (const id of surfacedIds) {
      assert.ok(windowIds.includes(id), `${label}: ${id} surfaced from outside the scored window`);
    }
    // With no embeddings MMR has nothing to diversify on, so the brief keeps
    // the pool's final_score order.
    const surfacedScores = surfacedIds.map((id) => scoreById.get(id));
    for (let i = 1; i < surfacedScores.length; i++) {
      assert.ok(
        surfacedScores[i - 1] >= surfacedScores[i],
        `${label}: brief in final_score order at ${i} (${surfacedScores.join(",")})`,
      );
    }

    // Same brief and same candidate order as with the switches unset.
    // (Scores themselves carry a wall-clock recency term, so ids are compared.)
    const snapshot = {
      memIds,
      contents: data.memories.map((m) => m.content),
      candidates: ev.candidates_pre_truncation.map((c) => c.memory_id),
      candidate_set_size: data.candidate_set_size,
      degraded_recall: data.degraded_recall,
    };
    if (reference == null) reference = snapshot;
    else assert.deepEqual(snapshot, reference, `${label}: differs from the switches-unset recall`);
  }
  for (const k of RETIRED_ENV) delete process.env[k];

  // No rerank request: nothing connected to the LOCAL_RERANKER_URL address
  // and nothing used global fetch (the hosted path's transport).
  assert.equal(rerankPortConnections, 0, "a connection reached the LOCAL_RERANKER_URL address");
  assert.deepEqual(fetchCalls, [], "global fetch was called during recall");
});

// ---------------------------------------------------------------------------
// H1 — a row written while the reranker existed is still read.
// ---------------------------------------------------------------------------
test("H1: observables accept a historical row carrying reranker fields", () => {
  const dir = mkdtempSync(join(TMP_ROOT, "hist-"));
  const p = join(dir, "recall.jsonl");
  const historical = {
    id: "rec_00000000000000aa",
    ts: "2026-11-01T00:00:00.000Z",
    kind: "recall",
    query: { surrounding_context_hash: "h", context_embedding: [], embedding_model_version: "v" },
    surfaced: [{ memory_id: "m1", rank: 0, propensity: 0.5, rerank_score: null }],
    candidates_pre_truncation: [{ memory_id: "m1", position: 0, score: 1, rerank_score: null }],
    density_flag: "ok",
    degraded_recall: false,
    rerank_attempted: true,
    rerank_failed_reason: "timeout",
    layer3_latency_ms: 8000,
    degraded_recall_layer3: true,
    caps_snapshot: { RECALL_RERANK_INPUT_SIZE: 15, RECALL_RERANK_OUTPUT_SIZE: 15 },
  };
  const current = {
    id: "rec_00000000000000bb",
    ts: "2026-12-10T00:00:00.000Z",
    kind: "recall",
    query: { surrounding_context_hash: "h", context_embedding: [], embedding_model_version: "v" },
    surfaced: [{ memory_id: "m1", rank: 0, propensity: 0.5 }],
    candidates_pre_truncation: [{ memory_id: "m1", position: 0, score: 1 }],
    density_flag: "ok",
    degraded_recall: false,
    caps_snapshot: capsSnapshot(),
  };
  writeFileSync(p, `${JSON.stringify(historical)}\n${JSON.stringify(current)}\n`);
  const obs = computeRecallObservables({ recallLogPath: p, now: "2026-12-11T00:00:00.000Z" });
  const text = JSON.stringify(obs);
  assert.ok(text.includes('"degraded_recall_layer3_count":1'), "historical layer-3 degrade counted once");
  assert.ok(text.includes('"timeout":1'), "historical reason attributed");
});

// ---------------------------------------------------------------------------
// X1 — the modules a rerank request would need do not exist.
// ---------------------------------------------------------------------------
test("X1: reranker modules are gone from the tree", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repo = join(here, "..", "..", "..");
  for (const rel of [
    "mcp/lib/recall/rerank.js",
    "mcp/lib/recall/local-reranker-client.js",
    "mcp/lib/gemini-flash-client.js",
    "local-embedder/rerank_server.py",
    "local-embedder/com.user.memory-system.rerank-server.plist",
    "daemons/com.user.memory-system.rerank-watchdog.plist",
  ]) {
    assert.equal(existsSync(join(repo, rel)), false, `${rel} still exists`);
  }
});

test("Z: close the counting listener", async () => {
  await new Promise((resolve) => rerankPortServer.close(resolve));
});
