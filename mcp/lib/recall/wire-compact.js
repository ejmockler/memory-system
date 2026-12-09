// wire-compact.js — the compact form of a memory_recall result, as sent to
// the calling agent over MCP.
//
// WHY. Measured 2026-11-30 on 30 real recalls: memory content was 24% of the
// characters an agent received. 28% were null/empty fields (every item carried
// twelve provenance keys and four arrays whether or not they held anything),
// 20% were source_refs repeating what provenance already said, 6% were
// response-level diagnostics the agent cannot act on. The agent's context is
// the scarce resource a recall spends, so the wire carries only what has a
// value.
//
// SCOPE. A presentation step at the MCP boundary (server.js). The handler's
// envelope — what dispatch.js returns, what the tests, the replay runner and
// the recall log see — is unchanged. Pass `verbose: true` to memory_recall, or
// set MEMORY_RECALL_WIRE=full in the server env, to get that full envelope.
//
// LOSSLESS RULES (compact -> full is mechanical):
//   - a key that is absent was null, [], {} or "" in the full envelope;
//   - provenance is flattened onto the item; `ts` loses only its milliseconds;
//   - `confidence` is omitted when it is "pre_distilled" (every promoted fact);
//   - source_refs: nulls dropped; a ref's `source` dropped when it equals the
//     item's. When every ref is then just {source_msg_id, consent_basis} with
//     ONE shared consent basis, the basis is hoisted to `consent` and the ids
//     become `ref` (one) or `refs` (several). Otherwise `refs` keeps objects.
//     `refs_total` appears only when the row has more refs than are listed.
//   - response level: `truncated`, `degraded_recall`, `degraded_recall_layer3`
//     appear only when true; `rerank_failed_reason`, `density_flag`,
//     `retrieval_scope`, `relations` only when set. Counters, versions and
//     timings (DIAGNOSTIC_KEYS) are dropped; they are in ledgers/recall.jsonl
//     under the same recall_id.
//   - envelope: {ok, data}. `error: null` and `meta` are dropped.
//   - `tail` (headline entries beyond the brief): nulls dropped, `ts` trimmed.
// An unknown key is passed through (minus empties), never silently dropped.

const DEFAULT_CONFIDENCE = "pre_distilled";

// Response-level keys that describe the server's internals, not the memories.
export const DIAGNOSTIC_KEYS = Object.freeze([
  "bounded_by",
  "candidate_set_size",
  "candidate_pool_size",
  "deduped_count",
  "layer3_latency_ms",
  "rerank_input_count",
  "rerank_output_count",
  "recent_surfaced_damped_count",
  "populator",
  "index_source",
  "generation",
]);
const ONLY_WHEN_TRUE = ["truncated", "degraded_recall", "degraded_recall_layer3"];

function isEmpty(v) {
  if (v === null || v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  return false;
}

// Recursively drop empty values. Arrays keep their length (positions can
// carry meaning); only object keys are removed.
function prune(v) {
  if (Array.isArray(v)) return v.map(prune);
  if (v !== null && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const p = prune(x);
      if (!isEmpty(p)) out[k] = p;
    }
    return out;
  }
  return v;
}

function compactTs(ts) {
  return typeof ts === "string" ? ts.replace(/\.\d+(?=Z$|[+-]\d\d:?\d\d$)/, "") : ts;
}

function compactRefs(item, out) {
  const refs = Array.isArray(item.source_refs) ? item.source_refs : [];
  if (refs.length === 0) return;
  const itemSource = out.source;
  const slim = refs.map((r) => {
    const p = prune(r && typeof r === "object" ? r : {});
    if (p.source === itemSource) delete p.source;
    return p;
  });
  const simple = slim.every((r) => {
    const keys = Object.keys(r);
    return keys.length === 2 && typeof r.source_msg_id === "string" && typeof r.consent_basis === "string";
  });
  const oneConsent = simple && new Set(slim.map((r) => r.consent_basis)).size === 1;
  if (oneConsent) {
    out.consent = slim[0].consent_basis;
    if (slim.length === 1) out.ref = slim[0].source_msg_id;
    else out.refs = slim.map((r) => r.source_msg_id);
  } else {
    out.refs = slim;
  }
  if (typeof item.source_refs_count === "number" && item.source_refs_count > refs.length) {
    out.refs_total = item.source_refs_count;
  }
}

export function compactRecallItem(item) {
  if (item === null || typeof item !== "object") return item;
  const out = { id: item.id, content: item.content };
  const prov = item.provenance && typeof item.provenance === "object" ? item.provenance : {};
  for (const [k, v] of Object.entries(prov)) {
    if (k === "ts") out.ts = compactTs(v);
    else if (k === "confidence" && v === DEFAULT_CONFIDENCE) continue;
    else out[k] = v;
  }
  for (const [k, v] of Object.entries(item)) {
    if (k === "id" || k === "content" || k === "provenance") continue;
    if (k === "source_refs" || k === "source_refs_count") continue;
    out[k] = v;
  }
  compactRefs(item, out);
  // prune AFTER assembling so hoisted and passed-through keys are treated alike;
  // id and content are always kept, even if content is "".
  const pruned = prune(out);
  if (!("content" in pruned)) pruned.content = typeof item.content === "string" ? item.content : "";
  return pruned;
}

export function compactRecallData(data) {
  if (data === null || typeof data !== "object") return data;
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (DIAGNOSTIC_KEYS.includes(k)) continue;
    if (k === "memories") {
      out.memories = Array.isArray(v) ? v.map(compactRecallItem) : v;
      continue;
    }
    if (k === "tail") {
      // Headline entries: drop nulls, trim ts like the brief items.
      const t = Array.isArray(v) ? v.map((e) => prune({ ...e, ts: compactTs(e && e.ts) })) : [];
      if (t.length > 0) out.tail = t;
      continue;
    }
    if (ONLY_WHEN_TRUE.includes(k)) {
      if (v === true) out[k] = true;
      continue;
    }
    const p = prune(v);
    if (!isEmpty(p)) out[k] = p;
  }
  if (!("memories" in out)) out.memories = [];
  return out;
}

// Full handler envelope -> compact wire envelope. Error envelopes and anything
// unexpected pass through untouched: an error must reach the caller whole.
export function compactRecallEnvelope(envelope) {
  if (!envelope || envelope.ok !== true || envelope.data === null || typeof envelope.data !== "object") {
    return envelope;
  }
  return { ok: true, data: compactRecallData(envelope.data) };
}

// memory_get — the same idea for a single memory opened by id (the way an
// agent expands a tail headline). Measured 2026-11-30: a 30-character memory
// came back as 1,323 characters, 580 of them `features` (extractor output:
// canonical entity ids, version strings, time anchors, episodicity). Compact:
// the recall item form plus `kind`, the lifecycle fields when set, and
// `entities` as a short list of surface strings. Dropped: `features`,
// `provenance.agent_id` (the writing daemon), `created_at` when it equals
// `ts`, and a ref's `via` when it is the default "original".
const GET_ENTITY_SURFACES_MAX = 8;

export function compactGetData(data) {
  if (data === null || typeof data !== "object") return data;
  const prov = data.provenance && typeof data.provenance === "object" ? { ...data.provenance } : {};
  delete prov.agent_id;
  const refs = Array.isArray(data.source_refs)
    ? data.source_refs.map((r) => {
        const c = r && typeof r === "object" ? { ...r } : {};
        if (c.via === "original") delete c.via;
        return c;
      })
    : [];
  const rest = { ...data };
  for (const k of ["features", "provenance", "source_refs", "source_refs_count", "created_at"]) delete rest[k];
  const item = compactRecallItem({ ...rest, provenance: prov, source_refs: refs, source_refs_count: refs.length });
  if (typeof data.created_at === "string" && compactTs(data.created_at) !== item.ts) {
    item.created_at = compactTs(data.created_at);
  }
  const ents = data.features && Array.isArray(data.features.entities) ? data.features.entities : [];
  const surfaces = [...new Set(ents.map((e) => (e && typeof e.surface === "string" ? e.surface : "")).filter(Boolean))];
  if (surfaces.length > 0) item.entities = surfaces.slice(0, GET_ENTITY_SURFACES_MAX);
  return item;
}

export function compactGetEnvelope(envelope) {
  if (!envelope || envelope.ok !== true || envelope.data === null || typeof envelope.data !== "object") {
    return envelope;
  }
  return { ok: true, data: compactGetData(envelope.data) };
}

// Tool name -> compactor. server.js applies one when wantsCompactRecall(args).
export const COMPACT_WIRE = Object.freeze({
  memory_recall: compactRecallEnvelope,
  memory_get: compactGetEnvelope,
});

// Whether a memory_recall / memory_get call should be answered in compact form.
export function wantsCompactRecall(args, env = process.env) {
  if (args && args.verbose === true) return false;
  const raw = env && typeof env.MEMORY_RECALL_WIRE === "string" ? env.MEMORY_RECALL_WIRE.trim().toLowerCase() : "";
  return raw !== "full";
}
