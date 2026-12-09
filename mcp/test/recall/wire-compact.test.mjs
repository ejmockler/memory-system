// wire-compact.test.mjs — the compact memory_recall wire form
// (lib/recall/wire-compact.js). Hermetic: pure functions, no I/O.
//
// Run: node --test test/recall/wire-compact.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DIAGNOSTIC_KEYS,
  compactRecallEnvelope,
  compactRecallItem,
  wantsCompactRecall,
} from "../../lib/recall/wire-compact.js";

const NULL_PROV = {
  source: "git-log", ts: "2026-06-01T21:32:58.274Z", parties: [], direction: null,
  authored_by: null, chat_type: null, reply_to: null, fwd_from: null,
  conversation_id: null, confidence: "pre_distilled", confidence_score: null,
  strictest_consent_basis: null,
};
function fullItem(over = {}) {
  return {
    id: "mem_a", content: "mt76: update hash", provenance: { ...NULL_PROV },
    freshness: "stale", derivation_chain: [], derived_from: [], derived_from_titles: [],
    source_refs: [{ source: "git-log", source_msg_id: "git:abc", event_id: null, consent_basis: "third_party_inferred" }],
    source_refs_count: 1,
    ...over,
  };
}
function fullEnvelope(memories, over = {}) {
  return {
    ok: true, error: null, meta: { tool: "memory_recall", version: 1 },
    data: {
      recall_id: "rec_1", memories, density_flag: null, bounded_by: { max_chars: 6000, max_items: 15 },
      truncated: false, degraded_recall: false, candidate_set_size: 30, candidate_pool_size: 50,
      deduped_count: 19, degraded_recall_layer3: false, rerank_failed_reason: null, layer3_latency_ms: 0,
      rerank_input_count: 15, rerank_output_count: 15, recent_surfaced_damped_count: 0,
      populator: { degraded: false, entity_extractor_version: "v0.1.0" }, index_source: "queryd", generation: 659,
      ...over,
    },
  };
}

test("W1: an item with nothing but content, source, time and one ref collapses to seven keys", () => {
  assert.deepEqual(compactRecallItem(fullItem()), {
    id: "mem_a", content: "mt76: update hash", source: "git-log", ts: "2026-06-01T21:32:58Z",
    freshness: "stale", consent: "third_party_inferred", ref: "git:abc",
  });
});

test("W2: every provenance value that is set survives, flattened; non-default confidence is kept", () => {
  const it = compactRecallItem(fullItem({
    provenance: { ...NULL_PROV, source: "telegram", parties: ["Ana"], direction: "incoming", authored_by: "Ana",
      chat_type: "dm", reply_to: 4872, conversation_id: "tg:1", confidence: "medium", confidence_score: 0.4,
      strictest_consent_basis: "second_party_dm" },
    source_refs: [{ source: "telegram", source_msg_id: "tg:9", event_id: null, consent_basis: "second_party_dm" }],
  }));
  for (const [k, v] of Object.entries({ parties: ["Ana"], direction: "incoming", authored_by: "Ana", chat_type: "dm",
    reply_to: 4872, conversation_id: "tg:1", confidence: "medium", confidence_score: 0.4,
    strictest_consent_basis: "second_party_dm", consent: "second_party_dm", ref: "tg:9", source: "telegram" })) {
    assert.deepEqual(it[k], v, k);
  }
  assert.ok(!("provenance" in it) && !("source_refs" in it) && !("fwd_from" in it));
});

test("W3: refs — several with one consent become id strings; mixed consent, a foreign source or an event_id keep objects", () => {
  const same = compactRecallItem(fullItem({ source_refs: [
    { source: "git-log", source_msg_id: "a", event_id: null, consent_basis: "first_party" },
    { source: "git-log", source_msg_id: "b", event_id: null, consent_basis: "first_party" }], source_refs_count: 7 }));
  assert.deepEqual(same.refs, ["a", "b"]);
  assert.equal(same.consent, "first_party");
  assert.equal(same.refs_total, 7, "truncation of the ref list stays visible");
  const mixed = compactRecallItem(fullItem({ source_refs: [
    { source: "git-log", source_msg_id: "a", event_id: null, consent_basis: "first_party" },
    { source: "mail", source_msg_id: "b", event_id: null, consent_basis: "third_party_inferred" }], source_refs_count: 2 }));
  assert.deepEqual(mixed.refs, [
    { source_msg_id: "a", consent_basis: "first_party" },
    { source: "mail", source_msg_id: "b", consent_basis: "third_party_inferred" }]);
  assert.ok(!("consent" in mixed) && !("refs_total" in mixed), "per-ref consent is never merged away");
  const recon = compactRecallItem(fullItem({ source_refs: [{ event_id: "mem_p", consent_basis: "first_party", role: "parent" }] }));
  assert.deepEqual(recon.refs, [{ event_id: "mem_p", consent_basis: "first_party", role: "parent" }]);
});

test("W4: derivation fields and unknown item keys pass through when set; empty content is still a key", () => {
  const it = compactRecallItem(fullItem({ content: "", derived_from: ["mem_p"], derived_from_titles: ["parent"],
    related: [{ id: "mem_b", via: ["entity"] }], entities: [], some_future_field: { a: 1, b: null } }));
  assert.equal(it.content, "");
  assert.deepEqual(it.derived_from, ["mem_p"]);
  assert.deepEqual(it.related, [{ id: "mem_b", via: ["entity"] }]);
  assert.deepEqual(it.some_future_field, { a: 1 });
  assert.ok(!("entities" in it) && !("derivation_chain" in it));
});

test("W5: a healthy response is {ok, data:{recall_id, memories}}; diagnostics and false flags are gone", () => {
  const out = compactRecallEnvelope(fullEnvelope([fullItem()]));
  assert.deepEqual(Object.keys(out), ["ok", "data"]);
  assert.deepEqual(Object.keys(out.data), ["recall_id", "memories"]);
  for (const k of DIAGNOSTIC_KEYS) assert.ok(!(k in out.data), k);
});

test("W6: what the agent must act on is never dropped", () => {
  const out = compactRecallEnvelope(fullEnvelope([], {
    truncated: true, degraded_recall: true, degraded_recall_layer3: true, rerank_failed_reason: "timeout",
    density_flag: "sparse", retrieval_scope: { sources: ["mail"], excluded_candidates: 3 },
    relations: { groups: [] , n: 2 }, future_notice: "x",
  })).data;
  assert.equal(out.truncated, true);
  assert.equal(out.degraded_recall, true);
  assert.equal(out.degraded_recall_layer3, true);
  assert.equal(out.rerank_failed_reason, "timeout");
  assert.equal(out.density_flag, "sparse");
  assert.deepEqual(out.retrieval_scope, { sources: ["mail"], excluded_candidates: 3 });
  assert.deepEqual(out.relations, { n: 2 });
  assert.equal(out.future_notice, "x", "unknown keys pass through");
  assert.deepEqual(out.memories, []);
});

test("W7: error envelopes are returned untouched", () => {
  const err = { ok: false, data: null, error: { code: "INVALID_ARGUMENTS", message: "m" }, meta: { tool: "memory_recall" } };
  assert.equal(compactRecallEnvelope(err), err);
});

test("W8: the full envelope is not mutated", () => {
  const env = fullEnvelope([fullItem()]);
  const before = JSON.stringify(env);
  compactRecallEnvelope(env);
  assert.equal(JSON.stringify(env), before);
});

test("W9: compact is the default; verbose:true or MEMORY_RECALL_WIRE=full opts out", () => {
  assert.equal(wantsCompactRecall({}, {}), true);
  assert.equal(wantsCompactRecall({ verbose: false }, {}), true);
  assert.equal(wantsCompactRecall({ verbose: true }, {}), false);
  assert.equal(wantsCompactRecall({}, { MEMORY_RECALL_WIRE: "full" }), false);
  assert.equal(wantsCompactRecall({}, { MEMORY_RECALL_WIRE: "compact" }), true);
});

test("W10: the saving is real — a null-heavy item is under half its full size", () => {
  const full = JSON.stringify(fullItem()).length;
  const compact = JSON.stringify(compactRecallItem(fullItem())).length;
  assert.ok(compact < full * 0.5, `${compact} vs ${full}`);
});

// ---------------------------------------------------------------------------
// memory_get compact form.
// ---------------------------------------------------------------------------
import { compactGetEnvelope, COMPACT_WIRE } from "../../lib/recall/wire-compact.js";

function fullGet(over = {}) {
  return { ok: true, error: null, meta: { tool: "memory_get", version: 1 }, data: {
    id: "mem_g", kind: "fact", content: "unetd: add missing init script",
    provenance: { source: "git-log", ts: "2026-06-01T22:03:50.210Z", confidence: "pre_distilled",
      agent_id: "daemons/watermark.js", conversation_id: null, parties: [], direction: null,
      authored_by: null, chat_type: null, reply_to: null, fwd_from: null },
    source_refs: [{ source: "git-log", source_msg_id: "git:2b1e", via: "original", corroboration_event_id: null, consent_basis: "third_party_inferred" }],
    derived_from: [], derived_into: [],
    features: { embedding_3072: null, embed_state: true, entity_extractor_version: "v0.1.0", episodicity: 0.4,
      entities: [{ kind: "person", canonical_id: "person:git-log:nbd", surface: "nbd@nbd.name" }, { surface: "nbd@nbd.name" }, { surface: "unetd" }],
      time_anchors: [{ kind: "absolute", instant_iso: "2026-06-01T22:03:50.210Z" }] },
    created_at: "2026-06-01T22:03:50.210Z", superseded_by: null, reframed_by: null, rescinded_at: null,
    ...over } };
}

test("G1: a plain fact opens as content plus the few fields that say where it came from", () => {
  assert.deepEqual(compactGetEnvelope(fullGet()), { ok: true, data: {
    id: "mem_g", content: "unetd: add missing init script", source: "git-log", ts: "2026-06-01T22:03:50Z",
    kind: "fact", consent: "third_party_inferred", ref: "git:2b1e", entities: ["nbd@nbd.name", "unetd"] } });
});

test("G2: lifecycle, derivation, a non-default ref route and a differing created_at are kept", () => {
  const d = compactGetEnvelope(fullGet({
    derived_from: ["mem_p"], derived_into: ["mem_c"], superseded_by: "mem_n", rescinded_at: "2026-07-01T00:00:00.000Z",
    created_at: "2026-06-02T00:00:00.000Z",
    source_refs: [{ source: "git-log", source_msg_id: "git:2b1e", via: "corroboration", corroboration_event_id: "ev1", consent_basis: "first_party" }],
  })).data;
  assert.deepEqual(d.derived_from, ["mem_p"]);
  assert.deepEqual(d.derived_into, ["mem_c"]);
  assert.equal(d.superseded_by, "mem_n");
  assert.equal(d.rescinded_at, "2026-07-01T00:00:00.000Z");
  assert.equal(d.created_at, "2026-06-02T00:00:00Z");
  assert.deepEqual(d.refs, [{ source_msg_id: "git:2b1e", via: "corroboration", corroboration_event_id: "ev1", consent_basis: "first_party" }]);
  assert.ok(!("features" in d) && !("agent_id" in d));
});

test("G3: errors pass through; both tools are registered for the compact wire", () => {
  const err = { ok: false, data: null, error: { code: "NOT_FOUND", message: "m" }, meta: {} };
  assert.equal(compactGetEnvelope(err), err);
  assert.deepEqual(Object.keys(COMPACT_WIRE).sort(), ["memory_get", "memory_recall"]);
});

test("G4: the full envelope is not mutated and the saving is large on a short memory", () => {
  const env = fullGet(); const before = JSON.stringify(env);
  const out = JSON.stringify(compactGetEnvelope(env));
  assert.equal(JSON.stringify(env), before);
  assert.ok(out.length < before.length * 0.3, `${out.length} vs ${before.length}`);
});
