# Phase 3 v0 — Authoritative Shape Contracts

> **Status: CURRENT IN PART (checked against the code 2026-12-02).** This file
> holds the shape contracts for the recall scoring stack. The shapes in §§ 1,
> 3, 5 and 6 are canonical blocks that tests check byte for byte, so their
> text is frozen at the June 2026 design. Where the code has moved on, a
> "Now" note follows the block. How recall works end to end is in `recall.md`;
> that page wins where the two differ. The wire contract is `mcp-surface.md`
> § `memory_recall`.

The original spec source, `research-retrieval-frontiers.md`, is superseded.
Field names that contain `3072` or `768` are legacy names. They now carry
4096-dim vectors from the local embed server.

---

## 0. Pipeline summary

- Layer 1: hybrid candidate generation. BM25 plus HNSW over 4096-dim vectors,
  fused by reciprocal rank (`RRF_K` 60), cut to a pool of 50. The query
  (`current_query`, recent turns, `agent_role`) is embedded once. The
  per-segment MaxSim code in `hybrid-retriever.js` remains but receives a
  single segment.
- Layer 2: hard gates, then score. Predicate exclusion (snapshot-embedding
  match), `consent_blocked`, and derivation orphans. Cosine at full 4096
  dims. Multi-feature score per `ScoreComponents` below: multiplicative gates
  around additive soft features.
- Layer 3: rerank. The code exists (`phase3-v1-rerank-contracts.md`) and is
  switched off in the deployed config (`RECALL_RERANK_ENABLED=0`).
- Layer 4: MMR diversification (`lambda=0.7`). Brief ≤ 15 items, ≤ 6000
  chars total, ≤ 600 chars per item, then a headline tail of up to 15 further
  candidates.

Embedding: the local Qwen3-Embedding-8B server (`ACTIVE_EMBED_MODEL_VERSION`
= `qwen3-embedding-8b-fp16`), 4096 dims, unit norm, no MRL slice. Memories are
embedded as documents and the recall query with the query instruction
(`isQuery: true`). There are no Gemini task types on this path and the query
intent is not passed to the embedder.

L2-norm invariant: assert `||v|| = 1.0 ± 1e-6`
(`CAPS.L2_NORM_INVARIANT_EPSILON`); fail closed on violation.

---

## 1. IndexEntry shape

<!-- BEGIN-CANONICAL: phase3_v0_index_entry_shape -->
What the per-version indices store for each memory. Built at promote-time
(distill-promote-fact.js) and at backfill-time (scripts/backfill-embeddings.mjs).

```js
{
  memory_id: string,            // event.id (the ledger event id)
  kind: "fact" | "policy" | "recall" | "reconstructed",
  content: string,              // event.content; full text for BM25 indexing
  embedding_768: Float32Array,  // MRL-sliced from 3072d gemini-embedding-001
                                // RETRIEVAL_DOCUMENT vec, then L2-renormalized
  embedding_3072: Float32Array, // full 3072d, NOT renormalized (already unit
                                // norm at 3072)
  embedding_model_version: string, // "gemini-embedding-001" or similar
  ts: string,                   // event.ts (ISO-8601, RFC 3339)
  entities: string[],           // event.features.entities, lowercased + deduped
  valence: number | null,       // event.features.valence; -1.0 to +1.0;
                                // null if unset
  derivation_distance: number | null,
                                // null when the candidate is NOT a transitive
                                // orphan (NORMAL); 0..MAX_DERIVATION_DEPTH for
                                // the BFS-shortest-path distance to the
                                // nearest active excise seed. Derived boolean
                                // accessor: is_orphan = derivation_distance != null.
                                // d=1 (direct orphan) is the v0 anchor case;
                                // d>1 is transitive — propagated via the
                                // reverse-adjacency walk in
                                // mcp/lib/recall/hard-gates.js
                                // (loadTransitiveOrphanMap). Corroboration
                                // rescue can re-set this to null mid-walk.
                                // Authoritative: kb/transitive-orphan-design.md.
  consent_basis: "first_party" | "third_party_inferred" | string
}
```

Invariants:
- `||embedding_768|| = 1.0 ± 1e-6` (after MRL slice + L2 renorm).
- `||embedding_3072|| = 1.0 ± 1e-6` (native unit norm at default dim).
- `embedding_model_version` matches the per-version index directory:
  `indices/<embedding_model_version>/{hnsw.bin,bm25.json}`.
<!-- END-CANONICAL: phase3_v0_index_entry_shape -->

Now: rows embedded by the local model carry `embedding_4096` (unit norm) and
`embedding_model_version` = `qwen3-embedding-8b-fp16`. `embedding_768` and
`embedding_3072` exist only on legacy Gemini rows and are not used for
scoring. A row promoted during an embed-server outage has no vector on the
ledger row; its vector is written later to the index sidecar and HNSW by
`mcp/scripts/reembed-local-4096.mjs`. The index directory is
`indices/qwen3-embedding-8b-fp16/`.

---

## 2. SegmentVector shape

> **Superseded (2026-12-02).** Recall builds one query vector, not one per
> segment. `recall.js` joins the segment texts, embeds them once (4096 dims,
> `isQuery: true`) and passes a single entry
> `{ segment_role: "surrounding_context", vector_mrl_768: <4096-dim vector> }`.
> The field name is legacy. There is no `task_type`. The shape below is the
> June 2026 design.

One vector per `surrounding_context` segment at recall time. The recall
layer never collapses segments into a single pooled query embedding for
ranking; per-segment MaxSim preserves the distinct contribution of each
segment.

```js
{
  segment_role: "current_query" | "recent_turn_<i>" | "agent_role" | "time_anchor",
  vector: Float32Array,         // 3072d at recall time. NO MRL slice yet —
                                // slicing to 768d happens only at ANN-query
                                // time inside the HNSW retriever.
  task_type: "RETRIEVAL_QUERY" | "QUESTION_ANSWERING" | "FACT_VERIFICATION"
}
```

Notes:
- `recent_turn_<i>` indexes match the position in
  `surrounding_context.recent_turns[]` (0-indexed).
- The HNSW retriever slices to 768d + L2-renormalizes for ANN; the rescore
  layer (Layer 2) uses the full 3072d vector for cosine rescore.

---

## 3. ScoreComponents shape

<!-- BEGIN-CANONICAL: phase3_v0_score_components_shape -->
One per candidate per recall. Persisted in the recall ledger event under
`surfaced[].feature_breakdown` (without `final_score`).

```js
{
  memory_id: string,
  s_emb_full3072: number,         // full-dim cosine; the gate's primary signal
  predicate_mask: 0 | 1,          // 0 if excluded by any active predicate
  consent_dampener: number,       // 1.0 first_party; 0.6 third_party_inferred;
                                  // additional values per CAPS table
  derivation_status: number,      // 1.0 normal; depth-aware orphan dampener
                                  // otherwise. Formula (kb/transitive-orphan-
                                  // design.md § 4):
                                  //   max(FLOOR, exp(-LAMBDA*(d-1)) * ORPHAN)
                                  // d=1 -> 0.5 (v0 anchor); d=2 -> ~0.335;
                                  // d>=3 -> 0.25 (FLOOR). Backward compat:
                                  // the v0 boolean orphan flag at 0.5
                                  // remains the d=1 number exactly.
  episodicity_match: number,      // 1.0 default v0 (episodicity feature is v2)
  entity_overlap_jaccard: number, // |A intersect B| / |A union B| over entities
  time_anchor_match: number,      // 0..1 if surrounding_context has a time
                                  // anchor AND candidate matches; else 0
  power_law_decay: number,        // Wixted m*(1+h*t)^(-f) per kind
  valence_compat: number,         // -1..+1
  engagement_prior: number,       // 0 in v0; updates from recall-log in v3
  final_score: number             // computed via the multi-feature formula:
                                  //  base = s_emb_full3072
                                  //       * predicate_mask
                                  //       * consent_dampener
                                  //       * derivation_status
                                  //       * episodicity_match
                                  //  add  = w_ent * entity_overlap_jaccard
                                  //       + w_t1  * time_anchor_match  (gated
                                  //                                     to 0
                                  //                                     if no
                                  //                                     anchor)
                                  //       + w_t2  * power_law_decay
                                  //       + w_val * valence_compat
                                  //       + w_eng * engagement_prior
                                  //  final_score = base + add
}
```

Weights are sourced from CAPS (§ 8):
- `w_ent` = `CAPS.SCORE_WEIGHT_ENTITY_OVERLAP` (0.7)
- `w_t1`  = `CAPS.SCORE_WEIGHT_TIME_ANCHOR`    (1.5)
- `w_t2`  = `CAPS.SCORE_WEIGHT_TIME_DECAY`     (0.3)
- `w_val` = `CAPS.SCORE_WEIGHT_VALENCE`        (0.2)
- `w_eng` = `CAPS.SCORE_WEIGHT_ENGAGEMENT_PRIOR` (0.0 in v0)

Multiplicative gates wrap the embedding signal; additive soft features
contribute on top. This is intentional and contrasts with Park-style
equal-weight additive scoring.
<!-- END-CANONICAL: phase3_v0_score_components_shape -->

Now (`computeScore` in `mcp/lib/recall/multi-feature-score.js`):

```
base  = s_emb_full3072 * predicate_mask * consent_dampener
        * derivation_status * episodicity_match
add   = 0.7 * entity_overlap_jaccard
      + 1.5 * time_anchor_match
      + 0.3 * power_law_decay
      + 0.2 * valence_compat
      + w_eng * engagement_prior + w_damping * damping_coefficient
      + w_corro * corroboration_boost          (all three weights 0.0)
pre   = base + add
      + MEMORY_SCORE_FUSION_WEIGHT * fusion_signal   (keyword agreement)
      + MEMORY_SCORE_LINK_WEIGHT   * link_signal     (follow-up link)
final_score = pre * salience_multiplier
```

- `s_emb_full3072` is a legacy name. It holds the cosine at 4096 dims.
- Keyword agreement and link are env weights, both 0 when unset. Deployed:
  0.15 and 0.2. `fusion_signal` is the candidate's share of the best fused
  rank; `link_signal` is set only on a follow-up recall, for a candidate
  linked to an anchor. Both are clamped to [0, 1].
- Four terms are neutralised in the deployed config. The code for them
  remains. `MEMORY_SCORE_ABLATE=consent,valence,salience` forces
  `consent_dampener` to 1.0 (the 0.6 for `third_party_inferred` does not
  apply), `valence_compat` to 0 and `salience_multiplier` to 1.0.
  `MEMORY_SCORE_EPISODICITY_ABLATE=1` forces `episodicity_match` to 1.0.
  `consent_blocked` is a hard gate and is not affected.
- With the switches unset, `salience_multiplier` is `salience^0.5`
  (`CAPS.SALIENCE_ALPHA`; 1.0 for rows without a salience block) and
  `episodicity_match` comes from the synthesis scorer when both the memory
  and the query carry an episodicity value. It is no longer a constant 1.0.
- `derivation_status` floor is 0.05, not 0.25: d=1 0.5, d=2 0.335, d=3
  0.225, d=4 0.151, floor reached at d≥7 (`transitive-orphan-design.md` § 4).
- A candidate with no vector anywhere scores on `add` alone and is dropped
  when `add` < `CAPS.RECALL_ADDITIVE_FLOOR_FALLBACK` (0.10).
- The returned object also carries `damping_coefficient`,
  `corroboration_boost`, `salience_score`, `salience_source`,
  `salience_multiplier`, `salience_caps_drift`, `had_embedding_at_recall`,
  `embedding_source`, `fallback_branch_used`, `dropped_by_additive_floor`,
  and `fusion_*` / `link_*` when their weight is above 0.

---

## 4. Brief envelope (recall.js return type)

This is the v0 `brief` block of the handler's full envelope. Over MCP the
server answers in the compact wire form, with a headline tail after the
brief. The field-by-field contract is `mcp-surface.md` § `memory_recall`.

```js
{
  brief: Array<{
    memory_id: string,
    content_excerpt: string,     // truncated to RECALL_BRIEF_MAX_CHARS_PER_ITEM
    score: number,               // final_score from ScoreComponents
    position: number,            // 0-indexed position in the surfaced brief
    propensity: number,          // Plackett-Luce probability for this item
                                 // at its observed position
    kind: "fact" | "policy" | "recall" | "reconstructed",
    ts: string                   // memory's original ts
  }>,
  density_flag: "ok" | "crowded" | "sparse",
                                 // "crowded" if avg pairwise cosine over the
                                 //   surfaced brief > 0.85, OR if >6 items
                                 //   pass the relevance bar at similar scores
                                 // "sparse" if surfaced brief is empty or
                                 //   substantially smaller than caller's
                                 //   max_items
                                 // "ok" otherwise
  degraded_recall: boolean,      // true if BM25-only fallback fired (embed
                                 // server unreachable at recall-time)
  recall_id: string,             // the ledger event id of this recall
  candidate_set_size: number     // pre-truncation count (before MMR + caps)
}
```

Caps:
- `brief.length` ≤ `CAPS.RECALL_BRIEF_MAX_ITEMS` (15)
- sum of `content_excerpt.length` ≤ `CAPS.RECALL_BRIEF_MAX_CHARS_TOTAL` (6000)
- each `content_excerpt.length` ≤ `CAPS.RECALL_BRIEF_MAX_CHARS_PER_ITEM` (600)

The brief envelope is what the MCP `memory_recall` tool returns inside its
`result`. The recall-log ledger event (§ 5) is written in the same handler
call as the brief is computed.

---

## 5. Recall ledger event extension

<!-- BEGIN-CANONICAL: phase3_v0_recall_ledger_event_shape -->
What `recall-log.js` (the recall-substrate ledger writer) appends. This is
the substrate for v3 learning (Plackett-Luce off-policy evaluation).

```js
{
  id: string,                          // recall_id
  ts: string,                          // ISO-8601 recall timestamp
  kind: "recall",
  query: {
    surrounding_context_hash: string,  // sha256 hex of canonical_json(
                                       //   surrounding_context)
    context_embedding: number[],       // the recall-time query vector for
                                       // predicate snapshotting; either the
                                       // first segment vector OR a designated
                                       // pooled embedding; 3072d
    embedding_model_version: string
  },
  surfaced: Array<{
    memory_id: string,
    score: number,                     // final_score
    position: number,
    propensity: number,                // P_j ∝ exp(s_j / tau) over the
                                       // candidate set; logged with the
                                       // 5% deterministic jitter applied
    feature_breakdown: {               // ScoreComponents WITHOUT final_score
      s_emb_full3072: number,
      predicate_mask: 0 | 1,
      consent_dampener: number,
      derivation_status: number,       // depth-aware gate value (see § 3)
      derivation_distance: number | null,
                                       // raw BFS distance to nearest
                                       // active excise seed; null when
                                       // NORMAL. Logged alongside
                                       // derivation_status so v3
                                       // off-policy estimators have both
                                       // the gate output and its preimage.
      episodicity_match: number,
      entity_overlap_jaccard: number,
      time_anchor_match: number,
      power_law_decay: number,
      valence_compat: number,
      engagement_prior: number
    }
  }>,
  candidates_pre_truncation: Array<{
    memory_id: string,
    position: number,                  // 0-indexed in the pre-truncation
                                       // top-K candidate set
    score: number                      // final_score on the same scale as
                                       // surfaced[].score
  }>,                                  // length up to
                                       //   CAPS.RECALL_CANDIDATE_SET_SIZE (50)
  density_flag: "ok" | "crowded" | "sparse",
  degraded_recall: boolean
}
```

Propensity discipline (load-bearing for v3 off-policy estimation):
- Surfaced item `j` with score `s_j` and softmax temperature `tau` has
  `P_j ∝ exp(s_j / tau)` over the candidate set.
- A 5% score jitter (`CAPS.PROPENSITY_JITTER_FRACTION`) is sampled from a
  deterministic-per-`recall_id` source (e.g. seeded xorshift over the
  recall_id bytes). This keeps OPE estimators unbiased.
- Both the jittered score AND the resulting `propensity` are logged.
<!-- END-CANONICAL: phase3_v0_recall_ledger_event_shape -->

Now: `query.context_embedding` is the single 4096-dim query vector, and
`embedding_model_version` names the local model. `recall.js` writes
`feature_breakdown` with the ten score fields plus `damping_coefficient` and
`corroboration_boost`, and a `priors` object beside it. It does not write
`derivation_distance`, and the keyword-agreement, link and salience values
are not in the recall event (`RECALL_SCORE_TRACE_PATH` logs every component
for diagnosis). The rerank fields added in v1 are in
`phase3-v1-rerank-contracts.md` § 3.

---

## 6. Predicate snapshot shape

<!-- BEGIN-CANONICAL: phase3_v0_predicate_snapshot_shape -->
For `memory_exclude` server-snapshot-at-exclude-time semantics. Stored
alongside the existing predicate spec; this shape is the snapshot the
predicate carries forward as it ages.

```js
{
  predicate_id: string,
  query_embedding_3072: number[],     // captured at predicate-creation time;
                                      // 3072d; embedding_model_version-tagged
  embedding_model_version: string,
  scope: { /* matches existing predicate spec — kb/mcp-surface.md */ },
  active: boolean
}
```

Note: the predicate's runtime `embedding` field in the existing predicate
spec stays at <= 1536 dims per `CAPS.PREDICATE_MAX_EMBEDDING_DIMS`. The
3072d `query_embedding_3072` is a separate snapshot used for full-fidelity
match at recall-rescore time. The two coexist; the legacy field is what
older callers see, the new snapshot is what Layer 2 gating uses.
<!-- END-CANONICAL: phase3_v0_predicate_snapshot_shape -->

Now: `memory_exclude` writes the snapshot as `query_embedding` plus
`embedding_dim` and `embedding_model_version`. Legacy rows that carry
`query_embedding_3072` are mapped to that pair on load. A predicate masks a
candidate through either of two channels. Dense: cosine against the
candidate's vector of the same dimension as the predicate (no cross-dimension
comparison), above the predicate's `similarity_threshold`, else
`CAPS.PREDICATE_MATCH_COSINE_THRESHOLD` (0.85). Entity: any overlap between
the predicate's `context_entities` and the candidate's entities, with or
without a vector.

---

## 7. File layout

```
<checkout>/mcp/lib/gemini-client.js
<checkout>/mcp/lib/recall/bm25-index.js
<checkout>/mcp/lib/recall/hnsw-index.js
<checkout>/mcp/lib/recall/hard-gates.js
<checkout>/mcp/lib/recall/multi-feature-score.js
<checkout>/mcp/lib/recall/mmr.js
<checkout>/mcp/lib/recall/propensity.js
<checkout>/mcp/lib/recall/hybrid-retriever.js
<checkout>/mcp/lib/tools/recall.js   (REWRITTEN; replaces
                                                     the Phase 0 stub)
<MEMORY_ROOT>/mcp/lib/local-embedder-client.js
<MEMORY_ROOT>/mcp/lib/recall/rerank.js   (Layer 3; switched off)
<MEMORY_ROOT>/indices/<embedding_model_version>/hnsw.bin
<MEMORY_ROOT>/indices/<embedding_model_version>/bm25.json
<checkout>/mcp/scripts/reembed-local-4096.mjs
<MEMORY_ROOT>/mcp/scripts/rebuild-bm25-index.mjs
```

Per-version index discipline: one index dir per `embedding_model_version`;
never overwrite another version's dir. The active dir is
`indices/qwen3-embedding-8b-fp16/`. `indices/gemini-embedding-001/` is a
leftover projection that recall does not read. `gemini-client.js` remains in
the tree as the legacy embedding client and the shared key pool for the
hosted rerank path.

---

## 8. CAPS (mcp/lib/validation.js)

Values as in `validation.js` today. The three `GEMINI_EMBEDDING_*` entries
are legacy; the active model and dimension are the two entries after them.

```js
GEMINI_EMBEDDING_MODEL_DEFAULT = "gemini-embedding-001"
GEMINI_EMBEDDING_DIMS_FULL = 3072
GEMINI_EMBEDDING_DIMS_MRL = 768
EMBEDDING_DIM_4096 = 4096
ACTIVE_EMBED_MODEL_VERSION = "qwen3-embedding-8b-fp16"
RECALL_BRIEF_MAX_ITEMS = 15
RECALL_BRIEF_MAX_CHARS_TOTAL = 6000
RECALL_BRIEF_MAX_CHARS_PER_ITEM = 600
RECALL_TAIL_DEFAULT_ITEMS = 15
RECALL_TAIL_MAX_ITEMS = 25
RECALL_CANDIDATE_SET_SIZE = 50
RRF_K = 60
MMR_LAMBDA_DEFAULT = 0.7
DENSITY_FLAG_PAIRWISE_COSINE_THRESHOLD = 0.85
PROPENSITY_TEMPERATURE_TAU_DEFAULT = 0.3
PROPENSITY_JITTER_FRACTION = 0.05
POWER_LAW_F_FACT = 0.15
POWER_LAW_F_EPISODIC = 0.35
POWER_LAW_F_AMBIENT = 0.6
POWER_LAW_M_DEFAULT = 1.0
POWER_LAW_H_DEFAULT = 1.0
SCORE_WEIGHT_ENTITY_OVERLAP = 0.7
SCORE_WEIGHT_TIME_ANCHOR = 1.5
SCORE_WEIGHT_TIME_DECAY = 0.3
SCORE_WEIGHT_VALENCE = 0.2
SCORE_WEIGHT_ENGAGEMENT_PRIOR = 0.0
SCORE_WEIGHT_DAMPING_PRIOR = 0.0
SCORE_WEIGHT_CORROBORATION_PRIOR = 0.0
RECALL_ADDITIVE_FLOOR_FALLBACK = 0.10
SALIENCE_ALPHA = 0.5
CONSENT_DAMPENER_FIRST_PARTY = 1.0
CONSENT_DAMPENER_THIRD_PARTY_INFERRED = 0.6  // neutralised when deployed (§ 3)
DERIVATION_STATUS_NORMAL = 1.0
DERIVATION_STATUS_ORPHAN = 0.5             // d=1 anchor (v0 backward-compat)
DERIVATION_STATUS_ORPHAN_FLOOR = 0.05      // depth-aware floor
DERIVATION_ORPHAN_LAMBDA = 0.4             // exp decay in (d-1) edges
MAX_DERIVATION_DEPTH = 16                  // BFS edge bound
TRANSITIVE_ORPHAN_DESCENDANTS_CAP = 10000  // BFS node bound; over-cap emits
                                            // policy.recall.transitive_
                                            // orphan_cap_exceeded
L2_NORM_INVARIANT_EPSILON = 1e-6
PREDICATE_MATCH_COSINE_THRESHOLD = 0.85
```

The keyword-agreement and link weights are not CAPS. They are read from the
environment (`MEMORY_SCORE_FUSION_WEIGHT`, `MEMORY_SCORE_LINK_WEIGHT`), as are
the two ablation switches. See `recall.md` § Switches.

---

## 9. Graceful degrade discipline

- Embed server unreachable at promote-time: the fact is still promoted, with
  no vector. Novelty defaults to 0.5 and embedding-based corroboration does
  not fire; the exact-content duplicate check still does. The fact id is
  queued for the re-embed drain (`daemons/reembed-drain.mjs`), which writes
  the vector to the index later. The ledger row is not rewritten. (The
  earlier park-and-retry outcomes are recorded in `kb/legacy-archive.md`
  § R29.3.)
- Embed server unreachable at recall-time: fallback to BM25-only candidate
  generation; emit `degraded_recall=true` in the brief envelope.
- A candidate with no vector scores on the additive terms only (§ 3).

---

## 10. Config sourcing

The recall path needs no API key. The embed server address comes from
`LOCAL_EMBED_URL` (default `http://127.0.0.1:8359/embed`). Score switches are
environment variables on the MCP server process; see `recall.md` § Switches.
Gemini keys are read from `process.env` only, and only by the hosted rerank
backend and the legacy Gemini client. Production code MUST NOT read a `.env`
file directly.

---

## 11. Hermeticity discipline (standing C-NEW-2 pattern)

All tests MUST set `MEMORY_ROOT`, `POLICY_BASE_DIR`, `STORAGE_BASE_DIR`,
`LEDGERS_BASE_DIR` to `mkdtempSync` paths BEFORE any dynamic import of
memory-system modules. Verified via snapshot-comparison: production
`<MEMORY_ROOT>/{ledgers,policy,indices}/*` mtime+size MUST be
IDENTICAL pre/post `npm test`. The C-NEW-2 hot-fix pattern is now standing
discipline.

spec-sweep gate: zero hits (refine the sweep if new deprecated field names
emerge). No new top-level state fields without updating the frozen schema
in `kb/agent-integration.md` AND the sweep allow-list.
