#!/usr/bin/env node
// run-recall-replay.mjs — E1 (memory-relations R8): replay a goldset through
// the REAL dispatch-routed memory_recall handler, read-only against the live
// data, once per named flag variant, and report counts/rates only.
//
//   guard.sh node mcp/scripts/run-recall-replay.mjs --set contextual \
//       [--limit N] [--variant baseline] [--variant name:K=V,K=V ...] \
//       [--queryd live|off] [--time ISO] [--out path] [--detail]
//
// WHY A NEW RUNNER (the existing ones do not see the handler)
//   run-contextual-eval.mjs / run-contextual-eval-ab.mjs replay the goldset
//   through single retrieval LEGS (bm25.search, hnsw.search, hybridRetrieve):
//   the populator entities, entity_overlap, priors, rerank, MMR, density_flag
//   and the brief are invisible to them. run-held-out-eval.mjs scores held-out
//   labels against the ALREADY-LOGGED ledgers/recall.jsonl and issues no
//   recall. This runner issues real recalls through lib/dispatch.js.
//
// QUERY SETS
//   --set contextual  ledgers/contextual-eval-goldset.jsonl (query text +
//                     golden_fact_id) — the only REPLAYABLE set.
//   --set ranking|heldout parse (replay-overlay.js loaders) but carry NO query
//                     text: their rows point at recall events, and recall.jsonl
//                     logs only a surrounding_context_hash. The runner reports
//                     replayable:false and exits 2 rather than inventing a query.
//
// ISOLATION (see mcp/lib/recall/replay-overlay.js for the full argument)
//   Each variant gets a FRESH overlay root (APFS clonefile of ledgers/ policy/
//   storage/ telemetry/ connectors/), so one variant's recall-log, damping-log,
//   recall-feedback and cache writes can never leak into the next variant or
//   into the live tree. MEMORY_ROOT stays the live root (indices/ is read
//   from there). Inside the child a process-wide write guard refuses and
//   records any write whose realpath is outside the overlay; a non-empty
//   violation list fails the run (exit 3). Run it under guard.sh as well — the
//   sandbox denies live writes independently.
//
// VARIANTS (CAPS bind at module load, so each variant is its own child pid)
//   baseline       = the operator's live MCP env: the env VALUES of the user-
//                    scope `mcpServers.memory` entry in ~/.claude.json (only the
//                    key names are ever printed), minus MEMORY_ROOT (the overlay
//                    owns it). --claude-config overrides the file.
//   name:K=V,...   = the baseline map plus these keys.
//   child env      = process.env + overlay env (OVERLAY_ENV_KEYS) + variant map.
//                    The runner sets nothing else; the key names it set are
//                    reported per variant.
//
// QUERYD
//   --queryd live (default) symlinks the overlay's storage/queryd/queryd.sock
//   to the live daemon socket, so MEMORY_QUERYD=auto (the production default)
//   resolves exactly as the live MCP server does. If the live socket is absent
//   the run FAILS; it never silently loads the ~1.9 GB HNSW in-process.
//   --queryd off leaves the socket out (auto then resolves in-process) and is
//   reported as a deviation. The mode the handler actually resolved
//   (resolveQuerydMode, memoized per process) is recorded per variant.
//
// METRICS (per variant; counts and rates only)
//   n, query_entity_rate (populator.entities_count > 0), entity_overlap_nonzero
//   _rate (surfaced items whose recall-event feature_breakdown.entity_overlap
//   _jaccard > 0 — read back from the OVERLAY recall.jsonl row of that recall),
//   hub_share (entity-overlap weight on match keys with df >= 1000 over all
//   attributed overlap weight; df source reported), linked_pair_rate (surfaced
//   pairs sharing an entity match key with 2 <= df < 1000, a thread_keys
//   (key,value), the same provenance.conversation_id, or a party that passes
//   brief-relations.js isLinkingParty — the ONE party rule: no role markers
//   user/assistant/self, no operator identifier (selfKeys built in the child
//   from getOperatorIdentities(); only its size is reported), no row-own
//   is_self sender id/name, nor is_outgoing on a source whose sender_id is
//   the sender: brief-relations.js OUTGOING_SENDER_IS_SELF), recall_at_12,
//   mrr (golden rolled up
//   via baseFactId), latency_p50/p95 (wall ms per handler call), degraded_rate.
//   strata.{all,clean}: n, golden_hits, recall_at_12, mrr, latency p50/p95/
//   mean over warm queries (the cold first query is excluded and reported as
//   latency_first_ms); clean = ok envelope AND no degraded flag.
//   embedder: GET /health before EVERY query (never a restart); per-query
//   status embed_up | ECONNREFUSED | embed_error, plus a counts-only
//   clustering summary (max consecutive-refusal run, first refusal index).
//   ledger_bytes_pinned: live memory.jsonl size at overlay build (the clone is
//   a point-in-time cp -c copy).
//   loadavg_1m {start,end}: os.loadavg()[0] around each variant (a read).
//   paired (>= 2 variants in one invocation, run back to back): over queries
//   clean in EVERY variant — n_paired, per-variant golden_hits/recall_at_12/
//   mrr, wins/losses/ties of golden rank vs the first variant. A repeated
//   variant name is auto-suffixed (_b, ...) for a same-config self-pairing.
//   Per-query golden ranks appear only in --detail output.
//   --detail adds per-query memory ids (never query text, never people); a
//   --detail output may not be written under a maps/ directory.
//
// EXIT: 0 ok; 1 hard failure (bad args, missing live root/goldset, child
// crash, overlay build failure); 2 set not replayable; 3 write-guard violation.

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, loadavg } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  OVERLAY_ENV_KEYS,
  baseDirKeysOutside,
  baseFactId,
  buildOverlayRoot,
  diffSnapshots,
  installWriteGuard,
  loadGoldsetBySet,
  statSnapshot,
  surroundingContextForRow,
} from "../lib/recall/replay-overlay.js";
import {
  attributionSelfPartyKeys,
  isLinkingParty,
  normPartyKey,
} from "../lib/recall/brief-relations.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..", "..");
const HUB_DF = 1000;
const LINK_DF_MIN = 2;
const RECALL_K = 12;
const HUB_DF_SOURCE =
  "storage/entity-index.cache.json `entries` (overlay clone of the live cache): " +
  "df(match key) = sum of bucket lengths over canonical_ids sharing that entityMatchKey; " +
  "keys absent from the cache count as df=1";

// ---------------------------------------------------------------------------
// Pure metric helpers (exported for the hermetic suite).
// ---------------------------------------------------------------------------

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const s = values.slice().sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(p * s.length) - 1);
  return s[Math.min(idx, s.length - 1)];
}

// The shared party rule (brief-relations.js isLinkingParty) with the same
// normalisation; rowSelf = attributionSelfPartyKeys(features, source).
function partyKey(p, selfKeys, rowSelf) {
  const k = normPartyKey(p);
  if (k == null || rowSelf.has(k) || !isLinkingParty(k, { selfKeys })) return null;
  return k;
}

function threadPairs(tk) {
  const out = new Set();
  if (tk == null || typeof tk !== "object" || Array.isArray(tk)) return out;
  for (const [k, v] of Object.entries(tk)) {
    if (v == null) continue;
    if (Array.isArray(v)) {
      for (const x of v) if (x != null) out.add(`${k}=${String(x)}`);
    } else if (typeof v !== "object") {
      out.add(`${k}=${String(v)}`);
    }
  }
  return out;
}

/**
 * observeQuery — one query's metric facts from the envelope, the recall-event
 * row read back from the overlay recall log, the surfaced ledger rows and the
 * query's entity match keys. Pure.
 */
export function observeQuery({
  envelope,
  logRow,
  rowsById,
  queryKeys,
  dfOf,
  matchKey,
  golden,
  latencyMs,
  selfKeys = null,
  embedStatus = null,
}) {
  const ok = envelope != null && envelope.ok === true && envelope.data != null;
  const data = ok ? envelope.data : {};
  const memories = Array.isArray(data.memories) ? data.memories : [];
  const surfacedIds = memories.map((m) => (m && typeof m.id === "string" ? m.id : null)).filter(Boolean);
  const populator = data.populator && typeof data.populator === "object" ? data.populator : {};
  const entitiesCount = Number.isInteger(populator.entities_count) ? populator.entities_count : 0;

  const degradedFlags = [];
  if (!ok) degradedFlags.push("envelope_error");
  if (data.degraded_recall === true) degradedFlags.push("degraded_recall");
  if (data.degraded_recall_layer3 === true) degradedFlags.push("degraded_recall_layer3");
  if (typeof data.degraded_reason === "string") degradedFlags.push(`reason:${data.degraded_reason}`);
  if (populator.degraded === true) degradedFlags.push("populator_degraded");
  const errCode = !ok && envelope && envelope.error ? String(envelope.error.code || "") : "";
  const errDetails = !ok && envelope && envelope.error && envelope.error.details ? envelope.error.details : null;
  if (/queryd/i.test(errCode) || (errDetails && /queryd/i.test(JSON.stringify(errDetails)))) {
    degradedFlags.push("queryd_unavailable");
  }

  // Per-item entity_overlap from the recall-event row (overlay recall.jsonl).
  const fbById = new Map();
  if (logRow && Array.isArray(logRow.surfaced)) {
    for (const s of logRow.surfaced) {
      if (s && typeof s.memory_id === "string") fbById.set(s.memory_id, s.feature_breakdown || null);
    }
  }
  const keysOf = (id) => {
    const row = rowsById.get(id);
    const ents = row && row.features && Array.isArray(row.features.entities) ? row.features.entities : [];
    const ks = new Set();
    for (const e of ents) {
      const k = matchKey(e && typeof e.canonical_id === "string" ? e.canonical_id : null);
      if (k != null) ks.add(k);
    }
    return ks;
  };

  let itemsWithBreakdown = 0;
  let overlapNonzero = 0;
  let attrWeight = 0;
  let hubWeight = 0;
  let unattributed = 0;
  const itemKeys = new Map();
  for (const id of surfacedIds) itemKeys.set(id, keysOf(id));
  for (const id of surfacedIds) {
    const fb = fbById.get(id);
    if (fb == null) continue;
    itemsWithBreakdown += 1;
    const j = typeof fb.entity_overlap_jaccard === "number" ? fb.entity_overlap_jaccard : 0;
    if (!(j > 0)) continue;
    overlapNonzero += 1;
    const shared = [...itemKeys.get(id)].filter((k) => queryKeys.has(k));
    if (shared.length === 0) {
      unattributed += 1;
      continue;
    }
    const per = j / shared.length;
    for (const k of shared) {
      attrWeight += per;
      if (dfOf(k) >= HUB_DF) hubWeight += per;
    }
  }

  // Linked pairs among surfaced items.
  let pairs = 0;
  let linked = 0;
  const byKind = { entity: 0, thread: 0, conversation: 0, party: 0 };
  const memById = new Map(memories.filter((m) => m && typeof m.id === "string").map((m) => [m.id, m]));
  const info = surfacedIds.map((id) => {
    const m = memById.get(id) || {};
    const prov = m.provenance || {};
    const row = rowsById.get(id);
    // Same source field brief-relations.js reads (row.source, then
    // provenance.source); the envelope's provenance is the last fallback.
    const src =
      (row && typeof row.source === "string" && row.source) ||
      (row && row.provenance && typeof row.provenance.source === "string" && row.provenance.source) ||
      (typeof prov.source === "string" ? prov.source : null);
    const rowSelf = attributionSelfPartyKeys(row ? row.features : null, src);
    return {
      keys: itemKeys.get(id),
      thread: threadPairs(row && row.features ? row.features.thread_keys : null),
      conv: typeof prov.conversation_id === "string" && prov.conversation_id.length > 0 ? prov.conversation_id : null,
      parties: new Set(
        (Array.isArray(prov.parties) ? prov.parties : [])
          .map((p) => partyKey(p, selfKeys, rowSelf))
          .filter(Boolean),
      ),
    };
  });
  for (let a = 0; a < info.length; a++) {
    for (let b = a + 1; b < info.length; b++) {
      pairs += 1;
      const A = info[a];
      const B = info[b];
      const kinds = [];
      for (const k of A.keys) {
        if (B.keys.has(k)) {
          const df = dfOf(k);
          if (df >= LINK_DF_MIN && df < HUB_DF) { kinds.push("entity"); break; }
        }
      }
      for (const t of A.thread) if (B.thread.has(t)) { kinds.push("thread"); break; }
      if (A.conv != null && A.conv === B.conv) kinds.push("conversation");
      for (const p of A.parties) if (B.parties.has(p)) { kinds.push("party"); break; }
      if (kinds.length > 0) {
        linked += 1;
        for (const k of kinds) byKind[k] += 1;
      }
    }
  }

  // Golden rank (1-based) within the first RECALL_K surfaced ids.
  const goldBase = baseFactId(golden);
  let rank = null;
  for (let i = 0; i < Math.min(RECALL_K, surfacedIds.length); i++) {
    if (baseFactId(surfacedIds[i]) === goldBase) { rank = i + 1; break; }
  }

  return {
    ok,
    surfaced_ids: surfacedIds,
    entities_count: entitiesCount,
    query_keys_count: queryKeys.size,
    density_flag: data.density_flag == null ? null : String(data.density_flag),
    index_source: typeof data.index_source === "string" ? data.index_source : null,
    degraded_flags: degradedFlags,
    items_with_breakdown: itemsWithBreakdown,
    overlap_nonzero: overlapNonzero,
    attr_weight: attrWeight,
    hub_weight: hubWeight,
    unattributed_overlap_items: unattributed,
    pairs,
    linked_pairs: linked,
    linked_by_kind: byKind,
    rows_missing: surfacedIds.filter((id) => !rowsById.has(id)).length,
    // B2R: the recall-log row's counts-only relations_stats (numbers only).
    relations_stats:
      logRow && logRow.relations_stats && typeof logRow.relations_stats === "object"
        ? logRow.relations_stats
        : null,
    golden_rank: rank,
    latency_ms: latencyMs,
    embed_status: embedStatus,
  };
}

const r4 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);

export const isCleanObservation = (o) => o.ok === true && o.degraded_flags.length === 0;

// One stratum: quality over its queries; latency over its WARM queries (the
// global first query — cold module/cache load — is excluded and reported as
// latency_first_ms when it belongs to the stratum).
function stratum(obs, keep) {
  const idx = [];
  for (let i = 0; i < obs.length; i++) if (keep(obs[i])) idx.push(i);
  const n = idx.length;
  const hits = idx.filter((i) => obs[i].golden_rank != null).length;
  const warm = idx.filter((i) => i > 0).map((i) => obs[i].latency_ms);
  return {
    n,
    golden_hits: hits,
    recall_at_12: n ? r4(hits / n) : null,
    mrr: n ? r4(idx.reduce((s, i) => s + (obs[i].golden_rank != null ? 1 / obs[i].golden_rank : 0), 0) / n) : null,
    latency_n: warm.length,
    latency_p50: percentile(warm, 0.5),
    latency_p95: percentile(warm, 0.95),
    latency_mean_ms: warm.length ? Math.round(warm.reduce((s, x) => s + x, 0) / warm.length) : null,
    latency_first_ms: idx.length > 0 && idx[0] === 0 ? obs[0].latency_ms : null,
  };
}

/**
 * embedderSummary(obs) — counts-only view of the per-query embedder probe
 * (FE1): status counts, the longest run of consecutive ECONNREFUSED queries,
 * the number of refusal runs, the query index of the first refusal, how many
 * queries preceded it, and degraded counts split by embedder status.
 */
export function embedderSummary(obs) {
  const counts = { embed_up: 0, ECONNREFUSED: 0, embed_error: 0, unprobed: 0 };
  let maxRun = 0;
  let run = 0;
  let runs = 0;
  let first = null;
  const degradedBy = { embed_up: 0, ECONNREFUSED: 0, embed_error: 0, unprobed: 0 };
  for (let i = 0; i < obs.length; i++) {
    const st = Object.prototype.hasOwnProperty.call(counts, obs[i].embed_status) ? obs[i].embed_status : "unprobed";
    counts[st] += 1;
    if (obs[i].degraded_flags.length > 0) degradedBy[st] += 1;
    if (st === "ECONNREFUSED") {
      if (run === 0) runs += 1;
      run += 1;
      if (first == null) first = i;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  return {
    probe: "GET /health before each query (local-embedder-client health()); never restarts the service",
    status_counts: counts,
    refusal_runs: runs,
    max_consecutive_refusal_run: maxRun,
    first_refusal_query_index: first,
    degraded_by_status: degradedBy,
  };
}

const EXPOSURE_KINDS = ["entity", "thread", "conversation", "party", "derived"];

/**
 * exposureFromStats(rows) — B2R (R4). Pure. rows = observations carrying
 * `relations_stats` (the recall-log row's counts, written by recall.js) and
 * the harness's own `linked_pairs` / `linked_by_kind` (pairs the harness finds
 * linkable among the surfaced items = "present"). Sums, over rows that carry
 * relations_stats:
 *   exposed          relations_stats.exposed_pairs (what the brief SHOWS:
 *                    capped groups + capped related lists; 0 with flag off)
 *   uncapped_linked  relations_stats.linked_pairs
 *   present          harness linked_pairs
 *   by_kind          {kind: {linked, present}} (relations_stats.by_kind vs
 *                    harness linked_by_kind; the harness has no derived kind)
 *   df_cache_age_days max over rows (null when no row reports one)
 *   entities_without_df, df_unavailable_rows
 * n = rows considered, n_with_stats = rows that carried relations_stats.
 */
export function exposureFromStats(rows) {
  const list = Array.isArray(rows) ? rows.filter((r) => r != null && typeof r === "object") : [];
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const out = {
    n: list.length,
    n_with_stats: 0,
    exposed: 0,
    uncapped_linked: 0,
    present: 0,
    by_kind: Object.fromEntries(EXPOSURE_KINDS.map((k) => [k, { linked: 0, present: 0 }])),
    df_cache_age_days: null,
    entities_without_df: 0,
    df_unavailable_rows: 0,
  };
  for (const r of list) {
    const st = r.relations_stats;
    if (st == null || typeof st !== "object") continue;
    out.n_with_stats += 1;
    out.exposed += num(st.exposed_pairs);
    out.uncapped_linked += num(st.linked_pairs);
    out.present += num(r.linked_pairs);
    const bk = st.by_kind && typeof st.by_kind === "object" ? st.by_kind : {};
    const hk = r.linked_by_kind && typeof r.linked_by_kind === "object" ? r.linked_by_kind : {};
    for (const k of EXPOSURE_KINDS) {
      out.by_kind[k].linked += num(bk[k]);
      out.by_kind[k].present += num(hk[k]);
    }
    if (typeof st.df_cache_age_days === "number" && Number.isFinite(st.df_cache_age_days)) {
      out.df_cache_age_days =
        out.df_cache_age_days == null ? st.df_cache_age_days : Math.max(out.df_cache_age_days, st.df_cache_age_days);
    }
    out.entities_without_df += num(st.entities_without_df);
    if (st.df_available === 0) out.df_unavailable_rows += 1;
  }
  out.exposed_over_present = out.present > 0 ? r4(out.exposed / out.present) : null;
  out.uncapped_over_present = out.present > 0 ? r4(out.uncapped_linked / out.present) : null;
  return out;
}

/**
 * pairedComparison(variants) — M1 R2. variants = [{name, obs}] from ONE
 * invocation, run back to back. Over the query indices that are clean
 * (isCleanObservation) in EVERY variant: n_paired, per-variant golden_hits /
 * recall_at_12 / mrr (the stratum() helper on the filtered obs), and, for each
 * variant after the first, wins/losses/ties of golden rank vs variants[0]
 * (no hit = rank Infinity; lower rank wins). Counts only — no ids, no
 * per-query ranks. null when fewer than 2 variants carry obs.
 */
export function pairedComparison(variants) {
  const vs = (Array.isArray(variants) ? variants : []).filter((v) => v && Array.isArray(v.obs));
  if (vs.length < 2) return null;
  const n = Math.min(...vs.map((v) => v.obs.length));
  const idx = [];
  for (let i = 0; i < n; i++) if (vs.every((v) => isCleanObservation(v.obs[i]))) idx.push(i);
  const rankOf = (o) => (o.golden_rank == null ? Infinity : o.golden_rank);
  const per = {};
  for (const v of vs) {
    const st = stratum(idx.map((i) => v.obs[i]), () => true);
    per[v.name] = {
      golden_hits: st.golden_hits,
      recall_at_12: st.recall_at_12,
      mrr: st.mrr,
      excluded_not_clean: v.obs.slice(0, n).filter((o) => !isCleanObservation(o)).length,
      // B2R: relations exposure over the SAME paired queries (counts only).
      exposure: exposureFromStats(idx.map((i) => v.obs[i])),
    };
  }
  const vsFirst = {};
  for (const v of vs.slice(1)) {
    let wins = 0;
    let losses = 0;
    let ties = 0;
    for (const i of idx) {
      const a = rankOf(v.obs[i]);
      const b = rankOf(vs[0].obs[i]);
      if (a < b) wins += 1;
      else if (a > b) losses += 1;
      else ties += 1;
    }
    vsFirst[v.name] = { wins, losses, ties };
  }
  return {
    definition:
      "queries clean (ok envelope, no degraded flag) in EVERY variant of this invocation; " +
      "wins/losses/ties = golden rank vs the first variant (no hit = Infinity, lower wins)",
    reference: vs[0].name,
    n_queries: n,
    n_paired: idx.length,
    per_variant: per,
    vs_first: vsFirst,
  };
}

/**
 * dedupeVariantNames(variants) — a repeated name gets a `_b`, `_c`, ...
 * suffix (first free one), so `--variant baseline --variant baseline` is a
 * paired self-comparison of the same map. Returns new objects.
 */
export function dedupeVariantNames(variants) {
  const used = new Set(variants.map((v) => v.name));
  const seen = new Set();
  return variants.map((v) => {
    if (!seen.has(v.name)) {
      seen.add(v.name);
      return v;
    }
    let name = null;
    for (let c = 1; c < 26 * 26 && name == null; c++) {
      const suf = c < 26 ? String.fromCharCode(97 + c) : `${c}`;
      const cand = `${v.name}_${suf}`;
      if (!used.has(cand)) name = cand;
    }
    used.add(name);
    seen.add(name);
    return { ...v, name, duplicate_of: v.name };
  });
}

/**
 * withSignalHandlers(onSignal, fn) — install onSignal for SIGINT/SIGTERM,
 * await fn(), and ALWAYS remove both listeners (also when fn throws).
 */
export async function withSignalHandlers(onSignal, fn) {
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    return await fn();
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

export function aggregate(obs) {
  const n = obs.length;
  const sum = (f) => obs.reduce((s, o) => s + f(o), 0);
  const surfaced = sum((o) => o.surfaced_ids.length);
  const withFb = sum((o) => o.items_with_breakdown);
  const attr = sum((o) => o.attr_weight);
  const pairs = sum((o) => o.pairs);
  const lat = obs.map((o) => o.latency_ms);
  const degraded = obs.filter((o) => o.degraded_flags.length > 0).length;
  const flagCounts = {};
  for (const o of obs) for (const f of o.degraded_flags) flagCounts[f] = (flagCounts[f] || 0) + 1;
  const densityCounts = {};
  for (const o of obs) {
    const k = o.density_flag == null ? "ok" : o.density_flag;
    densityCounts[k] = (densityCounts[k] || 0) + 1;
  }
  const byKind = { entity: 0, thread: 0, conversation: 0, party: 0 };
  for (const o of obs) for (const k of Object.keys(byKind)) byKind[k] += o.linked_by_kind[k];
  return {
    n,
    query_entity_rate: n ? r4(obs.filter((o) => o.entities_count > 0).length / n) : null,
    entity_overlap_nonzero_rate: withFb ? r4(sum((o) => o.overlap_nonzero) / withFb) : null,
    hub_share: attr > 0 ? r4(sum((o) => o.hub_weight) / attr) : null,
    linked_pair_rate: pairs ? r4(sum((o) => o.linked_pairs) / pairs) : null,
    recall_at_12: n ? r4(obs.filter((o) => o.golden_rank != null).length / n) : null,
    mrr: n ? r4(sum((o) => (o.golden_rank != null ? 1 / o.golden_rank : 0)) / n) : null,
    latency_p50: percentile(lat, 0.5),
    latency_p95: percentile(lat, 0.95),
    latency_mean_ms: n ? Math.round(sum((o) => o.latency_ms) / n) : null,
    latency_first_ms: n ? obs[0].latency_ms : null,
    degraded_rate: n ? r4(degraded / n) : null,
    counts: {
      envelope_errors: obs.filter((o) => !o.ok).length,
      surfaced_items: surfaced,
      items_with_breakdown: withFb,
      overlap_nonzero_items: sum((o) => o.overlap_nonzero),
      unattributed_overlap_items: sum((o) => o.unattributed_overlap_items),
      queries_with_entities: obs.filter((o) => o.entities_count > 0).length,
      queries_with_extracted_keys: obs.filter((o) => o.query_keys_count > 0).length,
      surfaced_pairs: pairs,
      linked_pairs: sum((o) => o.linked_pairs),
      linked_pairs_by_kind: byKind,
      rows_missing: sum((o) => o.rows_missing),
      golden_hits: obs.filter((o) => o.golden_rank != null).length,
      degraded_queries: degraded,
      degraded_flags: flagCounts,
      density_flag: densityCounts,
      index_source_queryd: obs.filter((o) => o.index_source === "queryd").length,
    },
    strata: {
      definition: "clean = ok envelope AND degraded_flags empty; latency excludes the first (cold) query",
      all: stratum(obs, () => true),
      clean: stratum(obs, isCleanObservation),
    },
    embedder: embedderSummary(obs),
  };
}

// ---------------------------------------------------------------------------
// Argument parsing.
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const o = {
    set: "contextual",
    limit: 0,
    variants: [],
    out: null,
    detail: false,
    time: null,
    queryd: "live",
    liveRoot: null,
    claudeConfig: join(homedir(), ".claude.json"),
    tmpRoot: "/private/tmp",
    keepOverlay: false,
    handlerModule: null,
  };
  const a = argv.slice(2);
  const take = (i, name) => {
    if (i + 1 >= a.length) throw new Error(`${name} needs a value`);
    return a[i + 1];
  };
  for (let i = 0; i < a.length; i++) {
    let arg = a[i];
    let val = null;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq > 0) {
      val = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const v = () => {
      if (val != null) return val;
      const x = take(i, arg);
      i += 1;
      return x;
    };
    switch (arg) {
      case "--set": o.set = v(); break;
      case "--limit": o.limit = Number(v()); break;
      case "--variant": o.variants.push(v()); break;
      case "--out": o.out = resolve(v()); break;
      case "--detail": o.detail = true; break;
      case "--time": o.time = v(); break;
      case "--queryd": o.queryd = v(); break;
      case "--live-root": o.liveRoot = resolve(v()); break;
      case "--claude-config": o.claudeConfig = resolve(v()); break;
      case "--tmp-root": o.tmpRoot = resolve(v()); break;
      case "--keep-overlay": o.keepOverlay = true; break;
      case "--handler-module": o.handlerModule = resolve(v()); break;
      case "--help":
      case "-h":
        process.stdout.write(
          "usage: run-recall-replay.mjs --set contextual|ranking|heldout [--limit N] " +
            "[--variant baseline|name:K=V,K=V]... [--queryd live|off] [--time ISO] " +
            "[--out path] [--detail] [--live-root dir] [--claude-config path] [--tmp-root dir] [--keep-overlay]\n",
        );
        process.exit(0);
        break;
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  if (!Number.isInteger(o.limit) || o.limit < 0) throw new Error("--limit must be a non-negative integer");
  if (o.queryd !== "live" && o.queryd !== "off") throw new Error("--queryd must be live|off");
  if (o.time != null && Number.isNaN(Date.parse(o.time))) throw new Error("--time must be ISO-8601");
  if (o.variants.length === 0) o.variants.push("baseline");
  return o;
}

export function parseVariant(spec, baselineMap) {
  const colon = spec.indexOf(":");
  const name = colon === -1 ? spec : spec.slice(0, colon);
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`bad variant name in ${JSON.stringify(spec)}`);
  const map = { ...baselineMap };
  const deltaKeys = [];
  if (colon !== -1) {
    for (const kv of spec.slice(colon + 1).split(",")) {
      if (kv === "") continue;
      const e = kv.indexOf("=");
      if (e <= 0) throw new Error(`bad K=V in variant ${name}`);
      const k = kv.slice(0, e);
      if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error(`bad env key in variant ${name}`);
      if (OVERLAY_ENV_KEYS.includes(k)) throw new Error(`variant ${name} may not set overlay key ${k}`);
      map[k] = kv.slice(e + 1);
      deltaKeys.push(k);
    }
  }
  return { name, map, deltaKeys };
}

// Values are copied into the child env and never printed; only names leave.
export function readBaselineEnv(claudeConfigPath) {
  let j;
  try {
    j = JSON.parse(readFileSync(claudeConfigPath, "utf8"));
  } catch {
    return { map: {}, source: "absent", dropped_keys: [] };
  }
  const entry = j && j.mcpServers && j.mcpServers.memory;
  if (!entry || typeof entry !== "object") return { map: {}, source: "no-memory-server-entry", dropped_keys: [] };
  const env = entry.env && typeof entry.env === "object" ? entry.env : {};
  const map = {};
  const dropped = [];
  for (const [k, v] of Object.entries(env)) {
    // The overlay owns the data root AND every redirected base dir.
    if (OVERLAY_ENV_KEYS.includes(k)) {
      dropped.push(k);
      continue;
    }
    if (typeof v === "string") map[k] = v;
  }
  return { map, source: "user-scope mcpServers.memory", dropped_keys: dropped.sort() };
}

function resolveLiveRoot(opts) {
  const has = (r) => typeof r === "string" && existsSync(join(r, "ledgers", "memory.jsonl"));
  if (opts.liveRoot != null) {
    if (!has(opts.liveRoot)) throw new Error("--live-root has no ledgers/memory.jsonl");
    return { root: opts.liveRoot, source: "--live-root" };
  }
  if (has(process.env.MEMORY_ROOT)) return { root: resolve(process.env.MEMORY_ROOT), source: "MEMORY_ROOT" };
  if (has(REPO_ROOT)) return { root: REPO_ROOT, source: "repo-checkout (MEMORY_ROOT unset or empty)" };
  throw new Error("no live root: pass --live-root or set MEMORY_ROOT to a root with ledgers/memory.jsonl");
}

function liveStampPaths(liveRoot) {
  // Files, not the policy/ directory: the live watermark daemon rewrites
  // policy/distillation-state.lock every few seconds (tmp + rename), which
  // moves the directory mtime regardless of this run.
  const p = [
    join(liveRoot, "ledgers", "recall.jsonl"),
    join(liveRoot, "ledgers", "memory.jsonl"),
    join(liveRoot, "policy", "recall-context.json"),
    join(liveRoot, "policy", "damping-log.jsonl"),
  ];
  try {
    for (const f of readdirSync(join(liveRoot, "policy"))) {
      const full = join(liveRoot, "policy", f);
      if (!f.endsWith(".lock") && !p.includes(full)) p.push(full);
    }
  } catch {
    // no policy dir
  }
  try {
    for (const f of readdirSync(join(liveRoot, "storage"))) {
      if (f.endsWith(".cache.json")) p.push(join(liveRoot, "storage", f));
    }
  } catch {
    // no storage dir
  }
  return p;
}

// ---------------------------------------------------------------------------
// Parent.
// ---------------------------------------------------------------------------

function runChild(cfgPath, env, active = null) {
  return new Promise((res) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, "--child", cfgPath], {
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    if (active) active.child = child;
    child.on("exit", (code, signal) => res({ code, signal, pid: child.pid }));
    child.on("error", (e) => res({ code: 1, signal: null, pid: child.pid, error: e.message }));
  });
}

async function parentMain() {
  let opts;
  try {
    opts = parseArgs(process.argv);
  } catch (e) {
    process.stderr.write(`run-recall-replay: ${e.message}\n`);
    return 1;
  }
  let live;
  try {
    live = resolveLiveRoot(opts);
  } catch (e) {
    process.stderr.write(`run-recall-replay: ${e.message}\n`);
    return 1;
  }
  let gold;
  try {
    gold = loadGoldsetBySet(opts.set, join(live.root, "ledgers"));
  } catch (e) {
    process.stderr.write(`run-recall-replay: ${e.message}\n`);
    return 1;
  }
  if (!gold.replayable) {
    process.stdout.write(JSON.stringify({
      kind: "recall_replay_result",
      set: opts.set,
      replayable: false,
      rows: gold.rows.length,
      reason: gold.reason,
    }) + "\n");
    return 2;
  }
  if (opts.out != null) {
    // realpath the parent first: a symlinked --out dir must not slip past the
    // prefix check into the live data dirs.
    try {
      opts.out = join(realpathSync(dirname(opts.out)), basename(opts.out));
    } catch {
      process.stderr.write("run-recall-replay: --out parent directory does not exist\n");
      return 1;
    }
    let liveReal = live.root;
    try {
      liveReal = realpathSync(live.root);
    } catch {
      // keep as resolved
    }
    const dataDirs = ["ledgers", "storage", "policy", "indices", "telemetry", "connectors"]
      .flatMap((d) => [join(live.root, d) + sep, join(liveReal, d) + sep]);
    if (dataDirs.some((d) => opts.out.startsWith(d))) {
      process.stderr.write("run-recall-replay: --out may not point into the live data dirs\n");
      return 1;
    }
    if (opts.detail && opts.out.split(sep).includes("maps")) {
      process.stderr.write("run-recall-replay: --detail output may not be written under a maps/ directory\n");
      return 1;
    }
  }

  const rows = opts.limit > 0 ? gold.rows.slice(0, opts.limit) : gold.rows;
  const time = opts.time || (gold.meta && typeof gold.meta.built_at === "string" ? gold.meta.built_at : null);
  if (time == null) {
    process.stderr.write("run-recall-replay: no --time and the goldset meta has no built_at\n");
    return 1;
  }
  const baseline = readBaselineEnv(opts.claudeConfig);
  if (baseline.source !== "user-scope mcpServers.memory") {
    process.stderr.write(`run-recall-replay: WARNING baseline env source is ${baseline.source}; baseline != production env\n`);
  }
  let variants;
  try {
    variants = opts.variants.map((s) => parseVariant(s, baseline.map));
  } catch (e) {
    process.stderr.write(`run-recall-replay: ${e.message}\n`);
    return 1;
  }
  // A repeated name (e.g. baseline twice: the paired self-comparison) is
  // auto-suffixed (_b, _c, ...) and reported as duplicate_of.
  variants = dedupeVariantNames(variants);

  const stampPaths = liveStampPaths(live.root);
  const before = statSnapshot(stampPaths);
  const t0 = Date.now();
  const results = [];
  let exit = 0;
  // SIGINT/SIGTERM: stop the active child and remove the active overlay.
  const active = { tmpDir: null, child: null };
  const onSignal = (sig) => {
    try {
      if (active.child && active.child.exitCode == null) active.child.kill("SIGTERM");
    } catch {
      // already gone
    }
    if (active.tmpDir && !opts.keepOverlay) {
      try {
        rmSync(active.tmpDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    process.stderr.write(`run-recall-replay: ${sig}: active overlay removed\n`);
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  // Per-variant per-query {ok, degraded_flags, golden_rank} for the paired
  // block; kept in memory only (never written outside --detail).
  const pairObs = [];
  await withSignalHandlers(onSignal, async () => {
    for (const v of variants) {
      const tmpDir = mkdtempSync(join(opts.tmpRoot, "rr-"));
      active.tmpDir = tmpDir;
      const vres = { name: v.name };
      if (v.duplicate_of) vres.duplicate_of = v.duplicate_of;
      vres.loadavg_1m = { start: Math.round(loadavg()[0] * 100) / 100, end: null };
      try {
        const overlayDir = join(tmpDir, "o");
        // mkdtemp gives tmpDir; the overlay itself lives in an empty child dir.
        mkdirSync(overlayDir);
        const tb = Date.now();
        const overlay = buildOverlayRoot({ liveRoot: live.root, tmpDir: overlayDir, queryd: opts.queryd });
        const overlayBuildMs = Date.now() - tb;
        const cfgPath = join(tmpDir, "child-config.json");
        const resultPath = join(tmpDir, "child-result.json");
        writeFileSync(cfgPath, JSON.stringify({
          variant: v.name,
          guardRoot: tmpDir,
          resultPath,
          time,
          detail: opts.detail,
          handlerModule: opts.handlerModule,
          rows: rows.map((r) => ({ query: r.query, golden: r.golden_fact_id })),
        }), { mode: 0o600 });
        // overlay.env LAST: no ambient or baseline value can redirect a dir.
        const childEnv = { ...process.env, ...v.map, ...overlay.env };
        const outside = baseDirKeysOutside(childEnv, tmpDir);
        if (outside.length > 0) {
          throw new Error(`child env *_BASE_DIR outside the overlay: ${outside.join(", ")} (names only)`);
        }
        const setKeys = [...new Set([...Object.keys(overlay.env), ...Object.keys(v.map)])].sort();
        const cr = await runChild(cfgPath, childEnv, active);
        let child = null;
        try {
          child = JSON.parse(readFileSync(resultPath, "utf8"));
        } catch {
          child = null;
        }
        if (cr.code !== 0 || child == null) {
          process.stderr.write(`run-recall-replay: variant ${v.name} child failed (exit ${cr.code}${cr.signal ? ` signal ${cr.signal}` : ""})\n`);
          exit = 1;
          vres.error = "child_failed";
          vres.pid = cr.pid;
        } else {
          Object.assign(vres, {
            pid: cr.pid,
            env_keys_set: setKeys,
            variant_delta_keys: v.deltaKeys,
            inherits_baseline: true,
            handler: child.handler,
            queryd: {
              mode_requested: overlay.queryd.mode_requested,
              socket_linked: overlay.queryd.socket_linked,
              memory_queryd_env: Object.prototype.hasOwnProperty.call(childEnv, "MEMORY_QUERYD") ? "set" : "unset(auto)",
              resolved: child.queryd_resolved,
              deviation_from_production: overlay.queryd.mode_requested !== "live",
            },
            embed_server_up: child.embed_server_up,
            self_keys_count: child.self_keys_count,
            ledger_bytes_pinned: overlay.ledger.ledger_bytes_pinned,
            ledger_bytes_cloned: overlay.ledger.ledger_bytes_cloned,
            ledger_clone: overlay.ledger.clone,
            overlay_build_ms: overlayBuildMs,
            child_setup_ms: child.setup_ms,
            wall_seconds: child.wall_seconds,
            seconds_per_query: child.seconds_per_query,
            df_cache_present: child.df_cache_present,
            df_cache_age_days: child.df_cache_age_days,
            exposure: child.exposure,
            ...child.metrics,
            guard: { checks: child.guard.checks, violations: child.guard.violations.length },
          });
          if (opts.detail) vres.detail = child.detail;
          if (Array.isArray(child.pair_obs)) pairObs.push({ name: v.name, obs: child.pair_obs });
          if (child.guard.violations.length > 0) {
            process.stderr.write(`run-recall-replay: variant ${v.name}: ${child.guard.violations.length} write(s) outside the overlay were REFUSED:\n`);
            for (const x of child.guard.violations.slice(0, 20)) process.stderr.write(`  ${x}\n`);
            exit = 3;
          }
        }
      } catch (e) {
        process.stderr.write(`run-recall-replay: variant ${v.name}: ${e.message}\n`);
        vres.error = "overlay_or_spawn_failed";
        exit = 1;
      } finally {
        vres.loadavg_1m.end = Math.round(loadavg()[0] * 100) / 100;
        if (!opts.keepOverlay) rmSync(tmpDir, { recursive: true, force: true });
        else vres.overlay_dir_kept = true;
        active.tmpDir = null;
        active.child = null;
      }
      results.push(vres);
    }
  });
  const paired = variants.length >= 2 ? pairedComparison(pairObs) : null;
  const after = statSnapshot(stampPaths);
  const changed = diffSnapshots(before, after).map((p) => p.slice(live.root.length + 1));
  if (changed.length > 0) {
    process.stderr.write(
      `run-recall-replay: NOTE live stamps changed during the run (${changed.join(", ")}); ` +
        "the in-child write guard recorded no write of ours there unless reported above — a concurrent live writer (MCP session/daemon) is the other source\n",
    );
  }
  const out = {
    kind: "recall_replay_result",
    set: opts.set,
    replayable: true,
    rows_available: gold.rows.length,
    limit: opts.limit,
    time,
    time_source: opts.time ? "--time" : "goldset meta built_at",
    live_root_source: live.source,
    baseline_env_source: baseline.source,
    baseline_env_keys: Object.keys(baseline.map).sort(),
    baseline_env_dropped_keys: baseline.dropped_keys,
    hub_df_threshold: HUB_DF,
    link_df_range: [LINK_DF_MIN, HUB_DF],
    hub_df_source: HUB_DF_SOURCE,
    query_framing: "surrounding_context {recent_turns:[], agent_role:'default', current_query:<row.query>, time}; one fresh conversation_id per query",
    variants: results,
    ...(paired ? { paired } : {}),
    live_stamps: { checked: stampPaths.length, changed },
    total_wall_seconds: Math.round((Date.now() - t0) / 100) / 10,
  };
  const text = JSON.stringify(out, null, 2) + "\n";
  process.stdout.write(text);
  if (opts.out != null) writeFileSync(opts.out, text, { mode: 0o600 });
  return exit;
}

// ---------------------------------------------------------------------------
// Child: one variant, one process.
// ---------------------------------------------------------------------------

async function childMain(cfgPath) {
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  // The guard MUST be in place before the handler graph is imported.
  const guard = installWriteGuard(cfg.guardRoot);
  const tSetup = Date.now();
  const fs = await import("node:fs");
  const config = await import("../lib/config.js");
  const { entityMatchKey } = await import("../lib/recall/multi-feature-score.js");
  const { extractEntities } = await import("../lib/synthesis/entity-extractor.js");
  const recallMod = await import("../lib/tools/recall.js");
  const { seekLedgerRowsByIds } = await import("../lib/recall/ledger-offset-index.js");
  const { resolveQuerydMode } = await import("../lib/recall/queryd-client.js");
  const { embedSingle, health: embedHealth } = await import("../lib/local-embedder-client.js");
  const { getOperatorIdentities } = await import("../lib/identity/operator-identity.js");
  let executeTool;
  let handler = "dispatch";
  if (cfg.handlerModule) {
    ({ executeTool } = await import(pathToFileURL(cfg.handlerModule).href));
    handler = "stub";
  } else {
    ({ executeTool } = await import("../lib/dispatch.js"));
  }

  // Embed-server probe, same shape as run-contextual-eval.mjs embedServerUp.
  let embedUp = false;
  try {
    const r = await embedSingle({ text: "healthcheck probe", isQuery: true });
    embedUp = r != null && r.vector_4096 != null && r.vector_4096.length > 0;
  } catch {
    embedUp = false;
  }

  // Per-query embedder status (FE1): a GET /health liveness probe before each
  // query. Never restarts or otherwise touches the service.
  const probeEmbed = async () => {
    try {
      await embedHealth();
      return "embed_up";
    } catch (e) {
      let c = e;
      for (let d = 0; c != null && d < 4; d++, c = c.cause) {
        if (c.code === "ECONNREFUSED" || /ECONNREFUSED/.test(String(c.message || ""))) return "ECONNREFUSED";
      }
      return "embed_error";
    }
  };

  // Operator identifiers as normalised party keys (a read of the identity
  // module; values never leave this process — only the count is reported).
  const selfKeys = new Set();
  try {
    for (const list of Object.values(getOperatorIdentities() || {})) {
      if (!Array.isArray(list)) continue;
      for (const v of list) {
        const k = normPartyKey(v);
        if (k != null) selfKeys.add(k);
      }
    }
  } catch {
    // no identities: role markers still apply
  }

  // df per entity match key, from the overlay's entity-index cache.
  const dfMap = new Map();
  let dfPresent = false;
  // B2R: df staleness. The overlay clone keeps the live mtime (cp -p).
  let dfCacheAgeDays = null;
  try {
    const st = fs.statSync(join(config.STORAGE_DIR, "entity-index.cache.json"));
    dfCacheAgeDays = Math.round(((Date.now() - st.mtimeMs) / 86_400_000) * 100) / 100;
  } catch {
    dfCacheAgeDays = null;
  }
  try {
    const cache = JSON.parse(fs.readFileSync(join(config.STORAGE_DIR, "entity-index.cache.json"), "utf8"));
    const entries = cache && cache.entries && typeof cache.entries === "object" ? cache.entries : {};
    for (const [cid, ids] of Object.entries(entries)) {
      const k = entityMatchKey(cid);
      if (k == null || !Array.isArray(ids)) continue;
      dfMap.set(k, (dfMap.get(k) || 0) + ids.length);
    }
    dfPresent = true;
  } catch {
    dfPresent = false;
  }
  const dfOf = (k) => (dfMap.has(k) ? dfMap.get(k) : 1);

  const queryKeysFor = (text) => {
    const keys = new Set();
    try {
      let { entities } = extractEntities(text, { source: "chat-claude-code" });
      entities = Array.isArray(entities) ? entities : [];
      if (typeof recallMod._applyQueryGazetteer === "function") {
        entities = recallMod._applyQueryGazetteer(entities, text, "chat-claude-code").entities || entities;
      }
      for (const e of entities) {
        const k = entityMatchKey(e && typeof e.canonical_id === "string" ? e.canonical_id : null);
        if (k != null) keys.add(k);
      }
    } catch {
      // degrade: no query keys
    }
    return keys;
  };

  const logPath = config.recallLedgerPath();
  const sizeOf = (p) => {
    try {
      return fs.statSync(p).size;
    } catch {
      return 0;
    }
  };
  const readLogRow = (fromOffset, recallId) => {
    if (typeof recallId !== "string") return null;
    let buf;
    try {
      const fd = fs.openSync(logPath, "r");
      try {
        const len = sizeOf(logPath) - fromOffset;
        if (len <= 0) return null;
        buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, fromOffset);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.id === recallId) return r;
      } catch {
        // torn/partial line
      }
    }
    return null;
  };

  const setupMs = Date.now() - tSetup;
  const obs = [];
  const detail = [];
  const tRun = Date.now();
  let querydResolved = null;
  for (let i = 0; i < cfg.rows.length; i++) {
    const row = cfg.rows[i];
    const ctx = surroundingContextForRow({ query: row.query }, cfg.time);
    const embedStatus = await probeEmbed();
    const offset = sizeOf(logPath);
    const t = Date.now();
    let envelope;
    try {
      envelope = await executeTool("memory_recall", {
        surrounding_context: ctx,
        conversation_id: `replay-${cfg.variant}-${i}`,
      });
    } catch (e) {
      envelope = { ok: false, error: { code: "THREW", message: "handler threw" } };
    }
    const latencyMs = Date.now() - t;
    if (querydResolved == null) {
      try {
        querydResolved = await resolveQuerydMode();
      } catch {
        querydResolved = "unresolved";
      }
    }
    const recallId = envelope && envelope.ok && envelope.data ? envelope.data.recall_id : null;
    const logRow = readLogRow(offset, recallId);
    const ids = envelope && envelope.ok && envelope.data && Array.isArray(envelope.data.memories)
      ? envelope.data.memories.map((m) => m && m.id).filter((x) => typeof x === "string")
      : [];
    let rowsById = new Map();
    try {
      rowsById = seekLedgerRowsByIds(config.memoryLedgerPath(), new Set(ids)).byId;
    } catch {
      rowsById = new Map();
    }
    const o = observeQuery({
      envelope,
      logRow,
      rowsById,
      queryKeys: queryKeysFor(ctx.current_query),
      dfOf,
      matchKey: entityMatchKey,
      golden: row.golden,
      latencyMs,
      selfKeys,
      embedStatus,
    });
    obs.push(o);
    if (cfg.detail) {
      detail.push({
        row_index: i,
        golden_id: row.golden,
        golden_rank: o.golden_rank,
        surfaced_ids: o.surfaced_ids,
        entities_count: o.entities_count,
        overlap_nonzero: o.overlap_nonzero,
        linked_pairs: o.linked_pairs,
        degraded_flags: o.degraded_flags,
        latency_ms: o.latency_ms,
        embed_status: o.embed_status,
      });
    }
  }
  const wall = (Date.now() - tRun) / 1000;
  const result = {
    handler,
    queryd_resolved: querydResolved,
    embed_server_up: embedUp,
    self_keys_count: selfKeys.size,
    setup_ms: setupMs,
    wall_seconds: Math.round(wall * 10) / 10,
    seconds_per_query: cfg.rows.length ? Math.round((wall / cfg.rows.length) * 100) / 100 : null,
    df_cache_present: dfPresent,
    df_cache_age_days: dfCacheAgeDays,
    metrics: aggregate(obs),
    exposure: exposureFromStats(obs),
    pair_obs: obs.map((o) => ({
      ok: o.ok,
      degraded_flags: o.degraded_flags,
      golden_rank: o.golden_rank,
      latency_ms: o.latency_ms,
      linked_pairs: o.linked_pairs,
      linked_by_kind: o.linked_by_kind,
      relations_stats: o.relations_stats,
    })),
    guard: { checks: guard.checks, violations: guard.violations.slice() },
    ...(cfg.detail ? { detail } : {}),
  };
  fs.writeFileSync(cfg.resultPath, JSON.stringify(result), { mode: 0o600 });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (isMain) {
  if (process.argv[2] === "--child") {
    childMain(process.argv[3]).then(
      () => process.exit(0),
      (e) => {
        process.stderr.write(`run-recall-replay(child): ${e && e.stack ? e.stack : e}\n`);
        process.exit(1);
      },
    );
  } else {
    parentMain().then(
      (code) => process.exit(code),
      (e) => {
        process.stderr.write(`run-recall-replay: unhandled ${e && e.stack ? e.stack : e}\n`);
        process.exit(1);
      },
    );
  }
}
