# Recall rethink — running record

Started 2026-11-29. The record of how `memory_recall` was changed: what was
measured, what was built, what was rejected and why. For how recall behaves
today read `recall.md`; for how to measure it read `evaluation.md`. The four
working principles are in `recall.md` § Principles. Keep each measurement here
with the command or script that produced it, and add to the log at the bottom.

## Why reranking is the wrong frame

Reranking sorts a fixed candidate list by one scalar per item, for a reader who
starts at the top and stops. Here:

- the reader takes in the whole brief at once, so order carries nothing;
- the loss is in which memories reach the list, not in their order;
- recalled spaces differ in shape: a single fact, a timeline, a thread or
  person, a coverage question ("did anyone message me"). One relevance score
  flattens them.

So the server returns a cheap, faithful **map of the recalled space** and the
agent chooses where to look closer.

## Measurements

Gold set: `ledgers/contextual-eval-goldset.jsonl`, 237 queries built to be
hard (keyword search misses 92% of them), one correct memory each, no
conversation turns. Absolute rates are pessimistic; compare arms, not levels.

Runner: `node mcp/scripts/run-recall-replay.mjs --set contextual --variant baseline [--variant name:K=V] --detail`
(real handler, isolated overlay; `baseline` = the env in `~/.claude.json`).

| What | Result | Date |
|---|---|---|
| Rerank off, 12-item brief | 40 of 127 correct memories surfaced; p50 0.25 s | 11-30 |
| Rerank on (fixed reranker), 12 items | 45 of 127; p50 1.3 s, p95 2.7 s | 11-30 |
| Rerank off, 15-item brief | 45 of 127, the same 45; p50 0.32 s | 11-30 |
| Where correct memories are lost (rerank off, 161 clean queries) | surfaced 27%; in top 12 but cut by size caps 2%; rank 13-15 3%; rank 16+ in scored pool 6%; never reached scoring 61% | 11-30 |
| Correct memory within top N of the scored pool | N=15: 32.3%; N=20: 34.8%; N=30: 37.3%; N=40: 38.5% (pool median 29, max 50) | 11-30 |
| Position of the correct memory inside a 15-item brief | top 1: 33%; top 5: 60%; top 8: 71%; no knee | 11-30 |
| Response size, full envelope | content is 24% of characters; null/empty fields 28%; source_refs 20%; diagnostics 6% | 11-30 |
| Response size, compact wire form | 52% of full (gold-set sample), 59% (four realistic queries); content 46-53% | 11-30 |
| Headline tail, default 15 (real server, 149 clean queries) | correct memory in brief 34.2%, in tail a further 5.4% (8 queries, tail positions 2-13), reachable 39.6%; tail costs a median 2,057 characters (about a quarter of the response); 60% of heads are the whole content | 11-30 |
| `memory_get` on a short memory | full 1,323-1,364 characters, compact 280-298; `features` (extractor output) was 44-71% of the full form | 11-30 |
| Gold-set audit (124 clean queries, brief + tail) | the exact gold memory reachable 40.3%; the gold memory **or one with identical text** 55.6%. 102 of 237 gold memories share their first line with another gold memory; 167 of 237 are git-log commits | 11-30 |
| Follow-up recalls on 16 missed queries (clean in all calls) | same query again with damping: exact gold memory found for 1 of 16, 72% of the second brief is new; rephrased query with damping: 4 of 16, 96% new; a second rephrase added nothing | 11-30 |
| By query type, never reached scoring | giant_internal 88% (0 of 17 surfaced); whole_fact_entity 71%; semantic_paraphrase 65%; whole_fact_general 44% | 11-30 |

### Gold set v2 (use this one)

`ledgers/recall-eval-goldset-v2.jsonl`: 132 hand-written queries, phrased the
way an agent would ask, over nine sources (telegram 14, imessage 12, whatsapp
16, mail 22, slack 14, chat-claude-code 14, codex-cli 14, git-log 16,
github-events 10). 20 carry conversation turns. A hit is the gold memory or
one with the same text (exact, or a cut prefix of at least 40 characters).

Runner: `node mcp/scripts/run-recall-eval-v2.mjs [--env K=V] [--limit N] [--out file]`
(real stdio server in an overlay, compact wire form, waits out embed-server
recycles, retries degraded calls). Scoring helpers are tested in
`mcp/test/recall/recall-eval-v2.test.mjs`.

| What (rerank off, 15-item brief, tail 15) | Result | Date |
|---|---|---|
| All 132 | in brief 105 (80%); in tail a further 24; reachable 98%; missed 3; 0 degraded | 11-30 |
| Position | brief 1-3: 60; brief 4-8: 25; brief 9-15: 20; tail: 24 (positions spread 1-15) | 11-30 |
| With conversation turns (20) | in brief 70%; reachable 90% (2 of the 3 misses are here) | 11-30 |
| Brief rate by source | github-events 50%; telegram 57%; whatsapp 69%; the rest higher. Reach is 90-100% for every source | 11-30 |
| Cost | median response 10,122 characters, of which tail 2,558; p50 402 ms, p95 651 ms | 11-30 |

Reading: on realistic queries the correct memory is almost always in the
candidate pool. What is left is placement (one in five sits in the tail, not
the brief) and queries that lean on conversation turns. The tail earns its
characters here: 18 points of reach.

### Step 10: why correct memories miss the brief

Trace: `--env RECALL_SCORE_TRACE_PATH=/path/trace.jsonl` writes one line per
recall with every ranked candidate's score components (diagnostic, off by
default). Recomputing the ranking from the trace for the 113 queries whose gold
id is in the pool:

| Ranking | gold in top 15 | top 3 | top 1 | mean rank |
|---|---|---|---|---|
| As shipped | 89 | 57 | 36 | 8.0 |
| Without the consent dampener | 105 | 63 | 42 | 5.3 |
| Without consent, valence, salience | 108 | 95 | 76 | 2.9 |
| Embedding similarity alone | 110 | 101 | 85 | 2.4 |

The gold memory's embedding similarity averages 0.67 against 0.48 for the
other candidates. The other terms push it down:

- **Consent dampener.** A memory whose consent basis is `third_party_inferred`
  (what other people wrote in groups and channels; 35% of candidates) has its
  similarity multiplied by 0.6. It still surfaces, only lower.
- **Valence match** adds up to 0.2 when a memory's sentiment sign matches the
  query's. Only 16% of candidates carry a valence, so it lifts an arbitrary few.
- **Salience** multiplies by the square root of an extractor-assigned score.
- **Episodicity** was already known to act as an unchosen prior (see
  `EPISODICITY_ABLATE_ENV`).
- Entity overlap was 0 for every candidate of every query (no query produced a
  gazetteer entity), and the time anchor fired on 1%. Both are inert here.
- Duplicates are not the cause: the gold memory's rank before and after
  content dedup differs by 0-1 places in most queries.

Confirmed on the real server with `MEMORY_SCORE_ABLATE` (default off):

| Arm | In brief | Top 3 | Reach | With turns: in brief |
|---|---|---|---|---|
| As shipped | 105 (80%) | 60 | 98% | 70% |
| `consent` | 121 (92%) | 69 | 98% | 80% |
| `consent,valence` | 122 (92%) | 86 | 98% | 70% |
| `consent,valence,salience` | 125 (95%) | 102 | 98% | 85% |
| all three + `MEMORY_SCORE_EPISODICITY_ABLATE=1` | 127 (96%) | 109 | 99% | 85% |

Limit of this evidence: the queries were written by reading each memory and
asking for it, which favours similarity. They test "find this known thing".
They do not test vague questions where importance or recency should break
ties, so this supports neutralising the terms, not deleting them.

### LoCoMo (external benchmark, retrieval only)

`node mcp/scripts/run-locomo-bench.mjs ingest` then `... run [--env K=V] [--out file]`.
Data `~/datasets/locomo/locomo10.json` (snap-research/locomo); one isolated
root per conversation under `~/datasets/locomo/roots` (606 MB), built through
memory_put and the production embed and index scripts; one memory per dialogue
turn (369-689 per conversation). Evidence = the dataset's turn ids. No reader
or judge model. Run 11-30 with the configured env (score terms neutralised):

| Questions | n | evidence in top 5 | top 10 | brief (15) | all evidence in brief | reachable with tail |
|---|---|---|---|---|---|---|
| Categories 1-4 | 1,535 | 65.4% | 75.5% | 79.3% | 65.6% | 88.4% |
| Single-hop | 841 | 69.4% | 78.8% | 81.2% | 79.1% | 90.7% |
| Temporal | 320 | 62.8% | 73.1% | 78.1% | 72.8% | 86.9% |
| Multi-hop | 282 | 63.5% | 75.2% | 81.2% | 25.9% | 90.1% |
| Open-domain | 92 | 43.5% | 54.4% | 59.8% | 39.1% | 67.4% |
| Adversarial (cat. 5) | 446 | 52.0% | 63.9% | 67.0% | 65.5% | 78.3% |

Median response 8,751 characters; p50 237 ms. Where the first evidence turn
sits (trace run): ranked 1-15 79.3%; 16-30 9.1%; 31+ 4.0%; not in the
50-candidate pool 7.6% (open-domain 28%). In these roots every score term but
similarity is constant, so the ranking IS embedding similarity: the result
measures the embedder on single turns plus pool recall. Adding the fused
dense+keyword score, which the final score ignores, would lift brief placement
79.3% -> 82.3% (recomputed from the trace, not run). Queries do use the
model's query instruction. Comparators: none like-for-like; published
headline numbers are answer accuracy with a reader and judge.

Fusion weight (`MEMORY_SCORE_FUSION_WEIGHT`, default off in code): adds each
candidate's fused dense+keyword score, as a share of the pool's largest, to
its ranking. Offline sweep from the trace peaked at 0.1-0.2. Real runs at 0.15:

| | top 1 | top 5 | top 10 | brief (15) | all evidence in brief | reachable |
|---|---|---|---|---|---|---|
| LoCoMo 1-4, without | 38.2% | 65.4% | 75.5% | 79.3% | 65.6% | 88.4% |
| LoCoMo 1-4, 0.15 | 40.2% | 70.7% | 79.3% | 83.4% | 69.8% | 88.8% |

Gold set v2 at 0.15: brief 127 of 132 (unchanged), top 3 113 (was 109).
Multi-hop "all evidence in brief" stays at 25.9%: ranking does not fix it.
Set to 0.15 in the Claude Code and Codex configs on 11-30.

Neighbour-context embedding (11-30, negative result): each turn's vector
computed from the turn plus the two turns before it, stored content and
keyword index unchanged (`~/datasets/locomo/bench/ctx_roots.py 2`, then
`run --roots`). Against the fusion-0.15 run: top 1 40.2% -> 29.2%, top 5
70.7% -> 58.2%, brief 83.4% -> 80.1%, reachable 88.8% -> 87.2%, multi-hop all
evidence 25.9% -> 17.7%. Only adversarial improved (74.2% -> 83.0%). Adjacent
turns end up with near-identical vectors, so neighbours of the evidence crowd
it out. Not adopted. The repo's existing `--contextual` mode is a metadata
prefix (thread, project, date); it is constant within a LoCoMo conversation
and was not tested.

Hazard: `rebuild-bm25-index.mjs --memory-root=DIR` alone still reads the LIVE
ledger; set `MEMORY_ROOT` in the environment as well.

Hazards when measuring:

- A replay overlay clones `storage/sources/slack.jsonl`, the clone has a new
  file identity, and the Slack revision gate then withholds every Slack memory.
  `run-recall-eval-v2.mjs` points the overlay's `storage/sources` at the live
  directory by symlink. `run-recall-replay.mjs` does not: it is blind to Slack.
  Never hard-link the live file (the gate requires a link count of 1; a hard
  link makes live Slack recall fail closed until it is removed).

- The embed server recycles every 128 requests
  (`EMBED_RECYCLE_AFTER_REQUESTS=128`), 15-40 s of refused connections. A burst
  replay loses about a third of its queries to degraded retrieval, and recall
  finds nothing while degraded. Compare only queries clean in every arm.
- `--tmp-root` outside the default breaks the overlay clone.
- `mcp/scripts/run-contextual-eval-ab.mjs` returns `no_result_record` for most
  cells; the per-leg question (does a missed memory sit just outside the
  50-candidate pool?) is still unanswered.

## The gold set is weak

Found 11-30 while writing follow-up queries by hand. The queries are
synonym-swapped commit messages ("mac80211 refresh build identifier" for a
version-bump commit), and the ledger holds many commits with the same text.
Scoring counts only one of them as correct. Consequences:

- Counting a memory with identical text as a hit moves reach from 40.3% to
  55.6%. The "61% never reached scoring" figure above overstates the retrieval
  problem by a similar amount; treat it as an upper bound.
- 70% of the set is git-log. Messages, mail and meetings are barely measured.
- No query has conversation turns, so nothing that depends on context
  (entities in play, paraphrase of recent turns) can be measured.

Step 8b (done 11-30) replaced it with gold set v2, above. Keep the old set only
for comparing arms against earlier runs; do not quote its absolute rates.

## The ledger is mostly duplicate rows

Found 11-30 while sampling for v2. 1.67M fact rows hold about 260k distinct
texts. git-log has 1,291,961 rows for 37,052 commits (about 35 each), nearly
all written 06-01/02 by a bulk ingest; codex-cli is 1.8x, imessage 1.9x.
Ingest dedup has been correct since August. The vector index (~282k) is close
to the distinct count, which answers the old coverage question. Duplicates
still take candidate-pool slots (12-19 of 50 are removed by dedup per query)
and most of the ledger's 2 GB.

## Status

| # | Step | State |
|---|---|---|
| 1 | Bound the reranker's memory (watchdog; then unpadded passes + cache ceiling) | done 11-29/30 |
| 2 | Fix the local reranker (short query, one document per pass, deadline, cancellation) | done 11-30; dormant |
| 3 | Real off switch `RECALL_RERANK_ENABLED=0`, set in Claude Code and Codex configs | done 11-30 |
| 4 | Brief 12 -> 15 items, 4000 -> 6000 content characters | done 11-30 |
| 5 | Compact wire form for `memory_recall` (`mcp/lib/recall/wire-compact.js`, `verbose: true` for full) | done 11-30 |
| 6 | **Headline tail**: one line per scored candidate beyond the brief (`tail`, `tail_items`) | done 11-30 |
| 7 | **Expand by id**: `memory_get` opens a tail entry; compact wire form added (`verbose: true` for full) | done 11-30 |
| 8 | Facet queries: "call once per turn" replaced by "rephrase and recall again, at most twice, with `recent_recall_ids`" | done 11-30 |
| 8b | **Fix the gold set**: v2 set, text-equivalence scoring, nine sources, 20 queries with turns | done 11-30 |
| 9 | Shape hints: surface crowded/sparse, truncated and relations groups as guidance the agent can act on | planned; relation groups exist behind `MEMORY_RECALL_RELATIONS_ENABLED`, never enabled or measured |
| 10 | Placement: diagnosed 11-30 (consent dampener, valence, salience, episodicity; not duplicates). `MEMORY_SCORE_ABLATE` built, default off; 80% -> 96% in brief when set | done 11-30: all four terms neutralised in the Claude Code and Codex configs |
| 11 | Agent feedback as labels (which ids were used) | partly: `focus_ids` lets the agent name useful hits for a follow-up (12-02); nothing is logged as a label yet |
| 12 | Compact form for the other tools (catch-up first) | planned |
| 13 | Retire the reranker server, watchdog and Gemini rerank path | done 2026-12-09: code, job files, tests and docs removed; jobs had been stopped and disabled 12-02 |
| 14 | Storage: binary vectors (18 GB text -> ~1.8 GB), previous-generation index copies, old Gemini index, duplicate ledger rows (~84%) | separate track; do not rewrite the ledger without the operator's go-ahead |
| 15 | Keyword agreement in the score (`MEMORY_SCORE_FUSION_WEIGHT`) | done 11-30, set to 0.15 |
| 16 | Pool refill on follow-up recalls | done 12-01 |
| 17 | Follow-up links (thread neighbours, shared rare words, `focus_ids`) | done 12-02, enabled in both client configs at weight 0.2 |
| 18 | Thread index (checkpointed, incremental, all sources) | done 12-02 |
| 19 | End-to-end answer accuracy on LoCoMo, fixed reader and judge | done 12-02 for LoCoMo (63.2% raw, 70.7-71.6% with dreams, n=900); LongMemEval not run |
| 20 | Multi-query recall (several facet queries, one merged brief) | built 12-04 as the `queries` input; no measurable gain once windows and the hop are on |
| 21 | Thread windows and the link hop on a first recall | built 12-04 (`MEMORY_RECALL_EXPAND`); deployed 12-05; live 63.4% -> 69.2% (66.3% -> 72.6% lenient reader) |
| 22 | Context on demand (`around`: the messages around named hits) | built 12-04, always available; about +1.5 points attributable for 3-7% more characters; always-on is worth +6 for 120% more |
| 23 | Selective expansion (neighbours of the top hits only) | measured offline 12-04: +3.4 points for 1,000 extra characters, +4.9 for 1,800 (always-on: +6.3 for 3,300); not built |
| 24 | Dreams together with expansion | measured 12-04 on the benchmark copy: 75.3% (dreams alone 72.7%, raw expansion 71.6-72.6%, raw off 66.3%); not on real data |

Nothing here is committed to git yet. Running MCP servers pick up changes only
after their client reconnects.

## Decisions and why

- **Follow-up recalls are allowed, bounded at two.** Asking the same question
  again only pages deeper (1 of 16 recovered); rephrasing in the source's own
  wording recovered 4 of 16. The sample is small, so this is direction, not a
  rate.
- **Tail is on by default at 15.** It reaches 5.4 more points of correct
  memories for about 2,000 characters. Its cost is real (on four realistic
  queries the compact response grew 28%), so `tail_items` is the knob to turn
  down if live use shows agents ignoring it.
- **`memory_get` drops `features` in compact form.** Entities survive as a
  short list of surface strings; everything else there is extractor
  bookkeeping, available with `verbose: true`.

- **Reranker switched off first, removed later.** Its entire gain was the rank
  13-15 band, which a wider brief recovers for free. It stayed loadable for
  A/B until step 13 removed it on 2026-12-09.
- **`LOCAL_RERANKER_ENABLED=0` was never the off switch.** While the reranker
  existed, that value selected the hosted Gemini backend, and the server env
  carried Gemini keys. The variable is no longer read.
- **Paraphrase-of-recent-turns check dropped.** The gold set has no
  conversation turns, so its effect cannot be measured.
- **Compact form is lossless.** Dropping `ref` and `conversation_id` would save
  a further ~19% but removes commit hashes and message ids; not taken.
- **In-process GPU cache release is safe only with unpadded passes.** With
  padded half-precision batches it made wrong scores about 10x more frequent.

## Open questions

- Do agents use the headline tail and `focus_ids` in real sessions? Nothing
  measures this yet; step 11 is the instrument.
- Do follow-up links help on the operator's own data? The only evidence is
  LoCoMo; gold set v2 has no follow-up or multi-hop queries.
- Should the tail shrink? On gold set v2 it now adds about 3 points of reach
  for about 2,500 characters; on LoCoMo it adds 5-9.
- What is the end-to-end answer accuracy (step 19)?
- What to do about the duplicate rows and the stale 247 MB conversation index
  (last built 2026-06-22; the thread index does not use it).

## Multi-hop on LoCoMo: what damping cannot do (12-01)

Measured on the 282 multi-hop questions (881 evidence turns), fusion 0.15.
Scripts: `~/datasets/locomo/bench/followup.mjs`, `deep.py`.

Follow-up recalls, all evidence in the union of briefs:

| Calls | All evidence | Evidence recall |
|---|---|---|
| 1 | 25.9% | 52.5% |
| 2, same query + `recent_recall_ids` | 41.1% | 66.7% |
| 3, same query + `recent_recall_ids` | 46.8% | 71.1% |
| 2, query + text of evidence found in call 1 (oracle anchor) | 46.1% | 70.2% |

Where evidence ranks for the question alone (dense, whole conversation):
1-15 46%, 16-50 23%, 51-100 11%, beyond 100 20%.

Of evidence missing from the first 15: 24% is among the 15 nearest neighbours
of an evidence turn already found; 35% has no found turn to anchor on; only
11% is within ten dialogue turns of a found turn (54% is in another session).

Gaps this exposes:
1. Damping re-orders a fixed pool of 50; seen items keep their pool slots, so
   three calls exhaust it and 31% of evidence is unreachable by repetition.
2. Damping is negative and by id only. There is no way to say "more like this
   one"; an anchored second call matched two blind ones at half the context.
3. One query vector cannot cover a set of unrelated facts; a fifth of the
   evidence needs a different query (the agent's job; the server could take
   several queries and return one merged brief).
Not built yet.

### Follow-up levers tested (12-01)

Focus input (agent names useful ids, server adds their vector neighbours):
simulated offline (`bench/focus_sim.py`, dense only, oracle anchors, call 2).

| Call 2 strategy | All evidence | Evidence recall |
|---|---|---|
| next 15 by query | 37.9% | 63.7% |
| query + anchor-vector similarity (best weight) | 42.2% | 65.7% |
| anchor neighbours only | 37.6% | 64.3% |
| same, anchors = top 3 of brief, no judgment | 32.3-36.5% | 57.1-61.5% |

Live, anchor text appended to the query did better (46.1%), so the vector
focus input is NOT built: the agent rewording its query with the wording of
the useful hit already beats it. Anchoring without judgment hurts.

Pool refill (built): a follow-up widens the candidate pool by the number of
memories its `recent_recall_ids` already surfaced (cap 60,
`CAPS.RECALL_POOL_REFILL_MAX`). Live multi-hop, all evidence: call 2
41.1% -> 40.1%, call 3 46.8% -> 50.7%; anchored call 2 46.1% -> 45.7%.

## Link signal survey (12-02)

Offline on LoCoMo categories 1-4, dense only (`bench/links.py`, `links2.py`).
Question: for evidence missing from the first 15, which one-hop link from the
first brief reaches it, at what fan-out, and what does spending the next 15
slots on that link set (ranked by query similarity) buy against plain paging.

Anchors = evidence already found (agent judgment, oracle), all questions:

| Link | Reach | Fan-out | Evidence recall after 15 more slots |
|---|---|---|---|
| none: next 15 by query | 26.3% | 15 | 61.7% |
| within 2 turns | 17.4% | 5.8 | 67.5% |
| shares a rare word | 45.3% | 41.7 | 67.1% |
| 15 nearest vectors | 39.7% | 21.8 | 66.7% |
| within 2 turns + rare word | 53.9% | 45.5 | 71.9% |
| same session | 22.9% | 33.7 | 60.1% |
| adjacent session | 36.8% | 91.4 | 62.7% |

Anchors = top 5 of the brief, no judgment: paging 39.2%; within 2 turns
43.1%; rare word 44.8%; both 48.8%; nearest vectors 28.4% (hurts).
By type (blind top 5, paging -> best link): single-hop 32.5 -> 48.6 (mostly
adjacency), temporal 36.0 -> 50.2, multi-hop 50.9 -> 55.2 (rare word only),
open-domain 23.7 -> 25.6 (nothing).
Speaker named in the question: 96% of evidence is said by that speaker, but
filtering on it moves top-15 recall only 72.6 -> 72.8 (the vector has it).

Live ledger sample (last 60k rows, distinct): entities and parties on 100%
of rows; a thread or conversation key on WhatsApp, Codex, Claude Code,
iMessage, git-log; none on Telegram, Slack, mail; reply-to on 20-26% of
WhatsApp/Telegram. The LoCoMo roots carry no extracted entities (the
extractor returns nothing on plain dialogue text), so "rare word" there is a
stand-in for an entity link, computed from the text.
Not built. No real-data gold set exercises this (v2 has 5 brief misses).

## Follow-up links, built and measured live (12-02)

`lib/recall/follow-up-links.js`, wired into recall behind
`MEMORY_RECALL_FOLLOWUP_LINKS=1` + `MEMORY_SCORE_LINK_WEIGHT` (both default
off in code; set in both client configs since 12-02, weight 0.2). A recall naming earlier recalls adds to its
pool the thread neighbours (within 2) of, and the BM25 matches for the text
of, its anchors: `surrounding_context.focus_ids` if given, else the top 5 of
the latest named recall. Linked candidates get the additive weight.

Live LoCoMo, every 4th question of categories 1-4 (n=388), one follow-up:

| Link weight | Evidence found | All evidence | With focus ids: found / all |
|---|---|---|---|
| first call only | 75.5% | 68.3% | |
| 0 (follow-up, no links) | 82.6% | 76.0% | 82.6% / 76.0% |
| 0.1 | 85.3% | 78.9% | 85.9% / 80.7% |
| 0.2 | 85.4% | 78.9% | 86.5% / 82.0% |
| 0.4 | 85.6% | 79.4% | 86.2% / 81.4% |

Focus ids here are the gold evidence in the first brief (upper bound on an
agent's choice). Not run on the full 1,535.

Why an index was needed: with the first, row-only thread key, coverage of fact
rows was WhatsApp 99%, Slack 100%, Telegram 85%, Claude Code 85%, Codex 43%,
iMessage 3%, git-log 2%, mail 0%, GitHub events 0%; and thread neighbours are
not physically close in the ledger (WhatsApp: 34% within 64 KiB), so a window
read around a row cannot find them. The next section is what replaced it.

## Thread index (12-02, built)

`mcp/lib/recall/thread-index.js` + `mcp/scripts/rebuild-thread-index.mjs`
(`--full` forces a rebuild) + `storage/thread-index.cache.json` (15 MB).
Thread key -> message ids in time order; one entry per source message however
many duplicate ledger rows exist; lookups go by (thread key, message hash) so
any copy of a memory resolves.

- Key, from the row: codex session and Slack channel from the message id;
  conversation id with the `daemon:thread:` prefix and the `:day:<date>`
  bucket removed (WhatsApp ids were per day: 1,623 "threads" for 127 chats);
  chat guid; Telegram peer; GitHub repo.
- Rows older than the 2026-07 forward stamp carry no key: a full rebuild
  joins the source ledgers on source_msg_id (iMessage, Claude Code, Telegram,
  WhatsApp, GitHub events, git-log, mail). Mail threads on the reply-chain
  root (References / In-Reply-To / Message-ID).
- Freshness: cache embeds a ledger checkpoint (newline-safe eof + prefix
  witness); a load verifies the prefix and folds only appended bytes; a
  rewrite or shrink forces a full rebuild; a torn last line is never applied.
  Keyless rows met while folding are resolved from the last 32 MB of their
  source ledger. A process re-persists once 16 MB of ledger has been folded
  past the cache. Full rebuild never runs inline on a ledger over 64 MB.
- Live: full rebuild 20 s; 13,292 threads, 265,167 messages; load from cache
  61 ms, ~56 MB heap. Coverage of fact rows: git-log, Codex, Telegram, Claude
  Code, Slack, GitHub events, mail 100%; WhatsApp 99.7%; iMessage 99.3%.
- Used only by follow-up links (on in both client configs since 12-02). A
  live smoke test on the real server passed: a first recall and a follow-up
  with focus ids both ok, the follow-up returned 12 new items.

## Dreaming pilot: which dreamer (12-02)

Consolidation tested as an offline pass over three LoCoMo conversations
(conv-26, conv-30, conv-41; 1,451 turns, 383 questions). Scripts in
`~/datasets/locomo/bench/dream/`: `dream.py` (map: a few sessions -> grounded
statements citing turn ids; reduce: per-conversation profile statements citing
the union of what they merge), `ingest_dreams.mjs` (adds them to COPIES of the
roots), `score_dreams.mjs`, `faith.py`. Prompts were first drafts, not tuned.

One recall per question. "Credited" counts a dream in the brief for the turns
it cites; "answer words" is an independent proxy: every content word of the
gold answer appears in the brief.

| Dreamer | All evidence (credited) | Multi-hop | Answer words all present | Dreams in brief (of 15) |
|---|---|---|---|---|
| none | 72.6% | 32.4% | 57.2% | 0 |
| Claude Sonnet | 88.3% | 74.3% | 70.3% | 11.6 |
| Claude Haiku | 84.9% | 64.9% | 68.8% | 11.6 |
| local Qwen3 1.7B (8-bit, MLX) | 70.0% | 35.1% | 55.9% | 4.8 |

conv-26 only (150 questions), to include Codex: none 70.7 / 25.0 / 44.6;
Sonnet 86.7 / 75.0 / 63.5; Haiku 82.7 / 65.6 / 64.9; Codex 87.3 / 65.6 / 57.4;
Qwen 66.0 / 25.0 / 43.2.

Cost per conversation turn dreamed:

| Dreamer | Tokens per turn | Seconds per turn | Notes |
|---|---|---|---|
| Sonnet | 129 | 0.27 | 40 calls, none failed; $1.01 list-equivalent for all three |
| Haiku | 190 | 0.45 | 40 calls, none failed; $0.10 list-equivalent |
| Codex (default model) | 926 | 1.28 | about 26,000 tokens of fixed overhead per call |
| Qwen3 1.7B local | 104 | 0.85 | 24 of 40 calls returned unusable output; 2.2 GB RAM; machine at load 17 |

Faithfulness, judged by Opus against the cited turns, 20 facts + up to 20
profiles per dreamer from conv-26 (supported / partial / unsupported):
Sonnet facts 85/15/0, profiles 56/44/0; Haiku facts 75/25/0, profiles 70/30/0;
Codex facts 90/10/0, profiles 95/5/0; Qwen facts 25/40/35. The usual
"partial" is a wrong resolution of a relative date ("last Friday") or one added
detail. Small samples.

Second run, with the dreamer given each session's weekday and stricter rules
on dates and added detail ("haiku2"), and Haiku for the map step with Sonnet
for the merge ("hybrid2"). Statements with a wrong detail: haiku2 facts 20%,
profiles 15%; hybrid2 facts 10%, profiles 0% (9 profiles; it writes about a
third as many). Credited all-evidence: haiku2 85.1%, hybrid2 84.3%. List
cost for the three conversations: $0.09 and $0.23.

End-to-end (`briefs.mjs`, `qa.py`): Haiku answers from the brief alone (no
tail), Sonnet grades against the gold answer, the same 150 seeded questions
per arm. This is the first answer-accuracy number for the system.

| Arm | Overall | Multi-hop (27) | Temporal (40) | Open-domain (10) | Single-hop (73) |
|---|---|---|---|---|---|
| no dreams | 70.0% | 44.4% | 75.0% | 30.0% | 82.2% |
| haiku2 | 74.0% | 48.1% | 90.0% | 40.0% | 79.5% |
| hybrid2 | 74.7% | 55.6% | 85.0% | 30.0% | 82.2% |
| Sonnet, first run | 75.3% | 63.0% | 77.5% | 20.0% | 86.3% |

Paired against no dreams (questions fixed / broken): haiku2 15 / 9, hybrid2
16 / 9, Sonnet 18 / 10; none is significant on a sign test at this sample
size (p 0.18-0.31). So the answer-accuracy gain is 4-5 points and not yet
distinguishable from noise, where the credited-evidence measure showed 12-16.
Dreams also break some answers that raw messages got right.

Reading: on the credited-evidence measure consolidation is the largest gain in this work, but end-to-end it is modest so far, and
dreams take most of the brief, so recall then depends on their accuracy. The
small local model is not usable. A mid-size local model is untested (none is
installed). The date errors argue for giving
the dreamer the weekday of each session date, computed, not inferred.

### Brief cap on dreams, and all ten conversations (12-02)

`MEMORY_RECALL_DERIVED_MAX=N` (experimental, off) lets at most N derived
memories into the brief and puts the rest behind the raw messages. Dreams were
re-ingested with `derived_from` (Haiku map, Sonnet merge). Sweep on the three
pilot conversations, the same 150 questions: no dreams 68.7%, no cap 77.3%,
cap 4 73.3%, cap 7 79.3%, cap 10 76.0%. The no-dreams arm scored 70.0% on the
earlier run of the same questions, so reader and judge alone move a result by
a point or two.

All ten conversations (1,540 questions in categories 1-4; a seeded sample of
900; Haiku reader from the brief alone, Sonnet judge; `qa10.json`):

| Arm | Overall | Multi-hop (173) | Temporal (187) | Open-domain (57) | Single-hop (483) |
|---|---|---|---|---|---|
| no dreams | 63.2% | 35.3% | 62.6% | 22.8% | 78.3% |
| dreams, no cap | 70.7% | 56.1% | 73.3% | 24.6% | 80.3% |
| dreams, cap 7 | 71.6% | 50.9% | 73.8% | 26.3% | 83.4% |

Paired, questions fixed / broken (sign test):

| Comparison | All | Multi-hop | Temporal | Single-hop |
|---|---|---|---|---|
| no dreams -> no cap | 125 / 58 (p < 0.001) | 44 / 8 | 32 / 12 | 46 / 36 (p 0.32) |
| no dreams -> cap 7 | 118 / 43 (p < 0.001) | 35 / 8 | 31 / 10 | 47 / 22 (p 0.004) |
| no cap -> cap 7 | 53 / 45 (p 0.48) | 7 / 16 (p 0.09) | 12 / 11 | 31 / 16 (p 0.04) |

Reading. Dreams add 7.5 to 8.4 points of answer accuracy, and that is now well
outside noise; every conversation improves or holds under cap 7 (range +3 to
+17). The gain is in multi-hop (+16 to +21) and temporal (+11). The cap is a
trade, not a win: it cuts broken single-hop answers from 36 to 22 and costs
about five points of multi-hop; overall the two dream arms cannot be told
apart. Dreams still break 43 answers that raw messages got right under cap 7.
A fixed cap is the wrong shape: a question that needs a list wants many
dreams, a question that needs exact wording wants few. Open-domain stays near
25% in every arm; those questions need inference the reader does not make from
a brief. The dreaming of the seven further conversations was not
faithfulness-judged.

## Raw-data alternatives to dreaming (12-03)

Question: can the dreaming gain be had without a model writing anything?
Arms are composed offline from captured recalls on the baseline LoCoMo roots
(`~/datasets/locomo/bench/x/`: `cap.mjs`, `compose*.py`), then read by the same
Haiku reader and Sonnet judge on the same 900 questions. Every wider arm fills
the 6,000-character brief (about 31 items); today's brief uses about 2,900.

| Arm | All evidence in brief | Overall | Multi-hop | Temporal | Single-hop |
|---|---|---|---|---|---|
| today's brief, 15 items | 70% | 64.8% | 41.0% | 64.7% | 78.5% |
| + computed dates (weekday, relative phrases resolved) | 70% | 63.4% | 37.6% | 63.1% | 77.4% |
| deeper brief (ranks 16-30) | 76% | 67.4% | 43.9% | 64.7% | 81.8% |
| deeper, grouped display | 76% | 67.1% | 48.6% | 62.0% | 81.2% |
| second hop + deeper | 79% | 66.9% | 46.8% | 64.7% | 79.5% |
| top 15 + one-sentence extracts of ranks 16-50 + hop | 83% | 66.7% | 42.8% | 72.7% | 77.6% |
| thread windows (hit +-1, then +-2) | 79% | 69.1% | 45.7% | 67.4% | 83.2% |
| second hop + windows | 79% | 70.4% | 46.2% | 69.5% | 84.3% |
| multi-query + second hop | 79% | 69.2% | 52.6% | 68.4% | 81.0% |
| multi-query + windows | 78% | 70.6% | 50.9% | 69.0% | 83.4% |
| multi-query + second hop + windows | 79% | 72.1% | 50.3% | 71.7% | 85.3% |
| dreams, cap 7 (run of 12-02, 15 items) | - | 71.6% | 50.9% | 73.8% | 83.4% |

"Second hop" is the blind follow-up with links, merged into the first brief.
"Multi-query" is two or three search queries per question written by Haiku
standing in for the calling agent (query side only), one recall each,
interleaved. Paired, fixed / broken: today -> windows 81 / 42 (p 0.001);
today -> all three 101 / 35 (p < 0.001); second hop + deeper -> second hop +
windows 66 / 34 (p 0.002); all three -> dreams 77 / 82 (p 0.75). The baseline
re-run scored 64.8% against 63.2% the day before (32 / 18), so differences
under two points are noise.

What this says:

- Raw messages match dreams. The best raw arm equals the dream arm with no
  generated text and nothing to keep faithful. It costs about twice the brief
  tokens per recall.
- Context beats breadth. Spending the spare budget on a hit's neighbours beats
  spending it on more hits, and one-sentence extracts had the best evidence
  coverage and no answer gain. Evidence coverage stops predicting answers past
  about 76%.
- Grouped display alone does nothing; the neighbours carry the gain.
- Computed dates alone do nothing. The reader already had the session date.
- Multi-hop is a candidate problem. Only 47% of multi-hop questions have all
  their evidence anywhere in the 50-candidate pool; multi-query is what moves
  it (41% -> 51-53%).
- Raw and dreamed briefs fail on different questions: one or the other is
  right for 80.7%. Of the baseline's wrong answers, 119 of 331 had all the
  evidence in the brief (a reading failure, not a retrieval one).

### Built and measured through the server (12-04)

`lib/recall/expand.js` plus the `recallWithExpansion` wrapper: `queries`
(input), and `MEMORY_RECALL_EXPAND=windows,hop` (off by default). Each source
is a call of the ordinary handler, so gates and scoring are unchanged. Same
900 questions, reader and judge; briefs captured from the real server on the
baseline roots (`x/capx.mjs`).

| Configuration | Brief chars | Items | Warm latency | Overall | Multi-hop | Temporal | Single-hop |
|---|---|---|---|---|---|---|---|
| off | 2,800 | 15 | 0.5 s | 63.4% | 35.3% | 64.7% | 77.4% |
| windows + hop | 6,040 | 33 | 1.6 s | 69.2% | 49.1% | 66.3% | 82.4% |
| windows + hop, 4,000 chars | 4,060 | 23 | 1.7 s | 67.2% | 45.1% | 69.5% | 79.9% |
| windows + hop + queries | 6,010 | 34 | 3.0 s | 69.7% | 50.3% | 68.4% | 82.2% |
| windows + hop + queries, 4,000 chars | 4,070 | 23 | 3.5 s | 67.0% | 48.0% | 67.9% | 78.3% |

Paired, fixed / broken: off -> windows + hop 77 / 25 (p < 0.001); adding
queries on top 42 / 38 (p 0.74); 4,000 against 6,000 characters with queries
37 / 61 (p 0.02); against the dream arm 81 / 98 (p 0.23); against the offline
composition of the same three 44 / 66 (p 0.045).

Reading: windows and the hop give +5.8 points live for one second of latency
and twice the brief. The gain scales with the budget (4,000 characters keeps
about two thirds of it). Extra queries add nothing measurable once windows and
the hop are on, and double the latency; offline they were worth about two
points, so the live build is slightly short of the composition (likely the
windows sub-recall returning at most 15 neighbours). Dreams remain 2 points
ahead, not significantly.

### Context on demand: the reader may ask once (12-04)

Always-on expansion doubles every brief. The alternative tested: the brief
stays as it is and the reader may ask once for more, either the messages
around hits it names (the new `around` input) or a new search (the existing
follow-up). Same 900 questions, Haiku reader, Sonnet judge, real server.

The reader's instructions had to be reworded to allow asking, and the wording
alone moves the score, so the controls were re-run with matching wording
("lenient": answer when the memories suffice, "unknown" only if nothing
helps). Under the earlier strict wording the off and always-on numbers were
63.4% and 69.2%.

| Arm | Overall | Multi-hop | Temporal | Single-hop | Chars per question | Asked |
|---|---|---|---|---|---|---|
| Off, lenient wording | 66.3% | 40.5% | 67.9% | 79.1% | 2,735 | - |
| Always-on windows + hop, lenient | 72.6% | 49.7% | 71.1% | 85.7% | 6,040 | - |
| May ask for surroundings (`around`) | 70.3% | 46.2% | 70.1% | 83.2% | 2,826 | 77 |
| May ask for a new search | 70.4% | 47.4% | 71.1% | 82.8% | 2,965 | 79 |
| May ask for either | 71.2% | 45.1% | 72.7% | 84.1% | 2,932 | 101 |

What the numbers do and do not show:

- Always-on holds up under both wordings: +5.8 and +6.3 points (84 fixed, 28
  broken under the lenient wording).
- The ask arms are 4-5 points above the matched control (p <= 0.001) and not
  significantly below always-on (p 0.09-0.29). But only part of that is the
  feature. On the questions where the reader asked, it went from 9 right to
  19-24 right: 10-15 answers, about 1.5 points. The rest (about 26-29
  answers) is on questions where it did not ask and saw the same brief as the
  control, so it comes from the wording of the instructions, not from recall.
- The reader asks rarely (9-11% of questions) and an ask succeeds about a
  quarter of the time. An `around` ask returns about 1,000 characters, a new
  search about 2,600.
- On the questions where the reader asked, on demand does as well as always-on
  (24 right against 26). Always-on's extra gain is on questions where the
  reader did not think anything was missing: it answered from the first brief
  and was wrong or partial. A reader cannot ask for what it does not know it
  lacks.
- Per character, on demand is about four times cheaper per answer gained
  (roughly 12,000 against 53,000 extra characters), and captures about a
  quarter of always-on's gain.
- Reader wording alone moved the score 3-5 points, as much as any retrieval
  change here. It is the cheapest lever found and belongs to the caller, not
  to recall.

Limits: Haiku is a weaker reader than the agents that call recall, so the ask
rate and the hit rate of an ask are probably both low estimates. One ask only.

### Which neighbours to add: selectors (12-04)

Of what always-on expansion adds, about 1% is marked evidence; the gain comes
from the 14% of questions where it lands one missing evidence message (35 ->
75 right there; the other 771 questions move 559 -> 575). So selectors were
scored offline against the evidence labels (`bench/x/sel.py`, no model), and
the three best run end to end (lenient reader wording, composed offline, 900
questions).

Offline, per question: items added, share that is evidence, questions gaining
an evidence message, questions with all evidence shown (first brief: 632).

| Selector | Items | Evidence | Gain q. | All evidence |
|---|---|---|---|---|
| All neighbours, 1 each side | 23.8 | 0.4% | 76 | 681 |
| All neighbours, 2 each side | 44.4 | 0.5% | 159 | 739 |
| Link hop | 15.0 | 1.1% | 126 | 708 |
| Hit is a question -> next; hit opens as a reply -> previous | 10.0 | 0.6% | 49 | 666 |
| Fill gaps between hits close together | 2.6 | 0.7% | 17 | 642 |
| Neighbour next to two hits | 1.9 | 0.5% | 8 | 637 |
| List or why question -> all neighbours | 9.7 | 0.4% | 34 | 651 |
| Neighbour already in the candidate pool, 2 each side | 6.8 | 1.4% | 79 | 685 |
| Top 2 hits, 2 each side | 5.9 | 1.3% | 71 | 684 |
| Top 3 hits, 2 each side | 8.9 | 1.2% | 91 | 697 |
| Top 3 hits (2 each side) or in the pool | 13.9 | 1.1% | 123 | 719 |
| Next five by score (ranks 16-20) | 5.0 | 1.1% | 46 | 655 |

No selector is precise; evidence is sparse everywhere (ranks 11-15 of the
brief itself are 1.4% evidence). Hit rank is the strongest signal: 44% of the
evidence neighbours sit beside a top-three hit. Two positions away is as
useful as one (in two-person chat that is the same speaker's adjacent turn).
The shape of the hit (question, reply, short) and clustering of hits do not
beat adding everything.

End to end:

| Brief | Extra chars | Overall | Multi-hop | vs off (fixed/broken) |
|---|---|---|---|---|
| Off | 0 | 66.3% | 40.5% | - |
| Top 2 hits, 2 each side | 1,000 | 69.7% | 43.9% | 59 / 29 |
| Top 3 same-speaker neighbours or in the pool | 1,800 | 71.2% | 45.7% | 75 / 31 |
| Top 3 hits or in the pool | 2,400 | 71.1% | 46.2% | 77 / 34 |
| Always-on windows + hop (live) | 3,300 | 72.6% | 49.7% | 84 / 28 |

About half of always-on's gain for a third of its extra characters, about
three quarters for half. The two larger selectors are not significantly below
always-on (p 0.22-0.26); the smallest is (p 0.013). Caveats: the selectors
were chosen on the same questions they are scored on; composed offline (the
live build ran about two points under its offline composition before);
two-person chat only, and the same-speaker rule will not carry to group chat
or mail. Not built.

### Dreams on top of expansion (12-04)

Same 900 questions, lenient reader wording, real server on the dream benchmark
copy (`roots-dream-hyb`, dreams uncapped). A third expansion source was built
for this: `sources`, the raw messages a derived hit was made from (up to two
per hit, a profile followed one level down to its facts' messages, marked
`source_of`).

| Brief | Chars | Overall | Multi-hop | Temporal | Single-hop |
|---|---|---|---|---|---|
| Raw, off | 2,735 | 66.3% | 40.5% | 67.9% | 79.1% |
| Raw + windows + hop (re-run) | 6,030 | 71.6% | 49.1% | 73.3% | 83.4% |
| Dreams alone | 2,800 | 72.7% | 53.8% | 74.9% | 83.4% |
| Dreams + sources | 5,120 | 74.2% | 56.1% | 76.5% | 84.1% |
| Dreams + windows + hop | 5,930 | 75.3% | 58.4% | 75.9% | 86.3% |
| Dreams + sources + windows + hop | 6,080 | 74.6% | 57.8% | 76.5% | 84.5% |

- Dreams alone match raw expansion at half the characters (97 one way, 87 the
  other, p 0.51). They are the context-efficient route; raw expansion is the
  route with no faithfulness risk and no bulk send to a model.
- Stacking adds a little: dreams + windows + hop is 2.6 points over dreams
  alone (62 fixed, 38 broken, p 0.021) and 3.7 over raw expansion (95/61,
  p 0.008). Best measured so far.
- Showing a dream's source messages does not beat windows + hop and adds
  nothing on top of them (p 0.48-0.82). Kept as a switch value, off.
- Either raw expansion or dreams alone is right on 82.3%: the two still fail
  on different questions, and stacking them in one brief recovers only part of
  that (75.3%).
- Bug found while building `sources`: a restricted sub-recall (windows,
  sources, `around`) fell under the entity fallback's trigger, which added
  unrelated candidates that could push the requested ids out. Fixed (the
  fallback is skipped for a restricted sub-recall). The raw re-run after the
  fix is 71.6% against 72.6% before (27/36, p 0.31): no measurable change.

## Calibration and brief layout (12-06)

Same 900 questions, lenient reader wording, Sonnet judge. "Deployed" is the
live brief with windows and the hop, Haiku reader, 71.6% (`x/qaL-wh2.json`).
A first attempt at six of these runs failed when the Claude account was
switched mid-run (empty CLI output recorded as "unknown"); those outputs are in
`x/failed-1206/` and are not used.

| Run | Accuracy | vs deployed (fixed / broken, p) |
|---|---|---|
| Whole conversation in context, Haiku (about 100,000 chars) | 79.4% | 115 / 44, <0.001 |
| Deployed brief, Sonnet reader | 76.0% | 81 / 41, <0.001 |
| Iterative reader (up to 2 asks), Haiku | 74.8% | 67 / 38, 0.006 |
| Iterative reader (up to 2 asks), Sonnet | 81.6% | 112 / 22, <0.001 |
| Layout: flat (same content as deployed, re-run) | 70.7% | 37 / 45, 0.44 |
| Layout: passages (hit merged with its neighbours) | 72.8% | 53 / 42, 0.31 |
| Layout: chronological per session | 72.7% | 60 / 50, 0.39 |
| Layout: short chronological (top 10, 3,900 chars) | 71.8% | 62 / 60, 0.93 |

Readings:

- The retrieval gap at a fixed reader is about 8 points: Haiku with everything
  in context gets 79.4%, with the 6,000-character brief 71.6%. Multi-hop is
  where it sits (66.5% against about 47%).
- A stronger reader on the same brief is worth 4.4 points.
- The iterative numbers overstate what asking buys. Haiku asked on 82 of 900
  questions and got 34 of those right; Sonnet asked on 55. The rest of the gain
  over the single-shot runs (Sonnet iterative 81.6% against Sonnet single-shot
  76.0%, 82 fixed / 32 broken) comes from the different reader prompt, as with
  the 12-04 two-step runs. Reader wording is again worth more than the
  mechanism under test.
- Layout: passages and chronological blocks beat the flat layout of the same
  content by 2 points (49 / 30, p 0.04; 52 / 34, p 0.07), but neither is
  distinguishable from the deployed run, and flat re-run against deployed
  differs by 0.9 points, which is the run-to-run noise. The short brief holds
  the deployed accuracy at two thirds of the characters. Not built.

## Gaps and candidate approaches (12-06)

Failure split of the deployed configuration (raw + windows + hop, lenient
reader, 900 LoCoMo questions, 256 wrong): all evidence in the brief 123 (the
reader said "unknown" in 60), some 73 (54 multi-hop), none 60. Dreams fix 97
of the 256; 142 questions are wrong under raw expansion, dreams, and both.

| Gap | Candidate approaches | First to try | Needs a model on private data |
|---|---|---|---|
| Brief is hard to read (123) | passages: put each window next to its hit, in time order, one header per thread; cut ranks 11-15 (1.4% evidence) to shorten; caller instructions (worth 3-5 points) | passages + shorter brief, offline, reader-only test | no |
| Aggregation and change (73) | dreamer (`consolidation.md`); supersession event; profile dreams for lists and counts | dreamer on one consented source, small budget | yes (per-source consent) |
| Time (32 read, 14 retrieve) | store the event date (deterministic resolver, `bench/x/compose.py`) and index it in the time index so a dated question meets the event, not the send time; dreams state absolute dates | event date in the time index | no |
| Wording gap (60) | fix the chat entity extractor; alias table from `parties` and contacts; caller-side rewrites (`queries` exists, no gain measured); write-time question-like text (dreams do this) | extractor + aliases | no |
| Floor (142) | iterative agent reader; stronger reader | measure first: agent reader with up to three recalls, and a full-context ceiling with the same reader and judge | no (benchmark) |
| Own data unmeasured | LongMemEval; a public mail corpus and a group-chat set for thread shapes; recall-event telemetry (follow-up and `around` rates) | LongMemEval + telemetry | no |
| Coverage and hygiene | Telegram roster and backfill; ledger dedup; cross-source identity from phone, email, handle | operator decisions pending | no |

Order proposed: the two calibration runs, then passages, extractor and
aliases, event dates, then the dreamer on one source. Coverage work is
independent.

## Scoped search: the person or period a query names (12-07)

Steps 3 and 4 of the 12-06 order (extractor and aliases; event dates) were
checked against the failures before building, and replaced.

- Of the 74 questions whose evidence never reached the deployed brief, 12 name
  something other than a speaker, 4 of those names occur in the evidence, and
  in all 4 the evidence was already in the candidate pool. An entity extractor
  or alias table has nothing to reach on LoCoMo.
- Date notes for the reader were measured on 12-03 (no gain). Moving in-window
  candidates to the front of the existing pool of 50 gains 6 and loses 3 of
  105 dated questions; the missed evidence is mostly not in the pool.
- LoCoMo as built hides the real gap: one store per conversation, the speaker
  name in every message, and every row stamped with the import time. Live chat
  rows are the opposite (about 88% of WhatsApp and Telegram rows carry the
  sender only in `features.attribution`).

Test bed (`bench/x/mix_roots.py`, `retime.py`, `capmix.mjs`, `evmix.py`): all
ten conversations in one store (5,882 messages, `roots-mixed/`), rows given
their real send times, in two variants: `named` (text unchanged) and
`stripped` (speaker removed from the text and carried as
`attribution.sender_name`, as the chat connectors do). Metric: share of the
897 questions with evidence whose evidence all reached the brief (windows and
hop on, 6,000 characters). No reader was run.

| Arm | All evidence | None | Items from another conversation |
|---|---|---|---|
| named, scope off | 76.8% | 9.9% | 9.3% |
| named, scope on (leading) | 77.3% | 9.5% | 9.7% |
| stripped, scope off | 66.4% | 20.7% | 18.6% |
| stripped, scope queued behind the other expansions | 67.7% | 19.5% | 17.5% |
| stripped, scope leading, name dropped from the scoped query | 74.6% | 11.1% | 15.1% |

Stripping the names costs 10.4 points (12 gained, 105 lost). Scope leading
recovers 8.2 of them (81 gained, 8 lost, p < 0.001) and does nothing
measurable when names are in the text (6 gained, 2 lost). Queued behind hop
and windows it placed 2.4 items per brief and recovered 1.3 points.

End to end on the stripped store (Haiku reader, Sonnet judge, lenient wording,
sender shown before each item, 880 questions graded in both arms; one judge
batch of 20 failed in the scope arm): 62.5% without scope, 69.0% with scope
leading (91 fixed, 34 broken, p < 0.001); multi-hop 31% -> 44%, temporal
62% -> 69%. Same brief size (6,300 characters).

Built, off: `MEMORY_RECALL_EXPAND` value `scope`.

- The thread index records, per thread, the display names the connectors
  attach to it (`sender_name` of incoming rows, `peer_name`); never read from
  message text. `threadsNamedIn` matches a full name, or a first name when the
  query capitalises it.
- `queryDateWindow` (expand.js) reads the period a query names: a day (padded
  one day each side), a month with a year, and "yesterday", "last week", "this
  week", "last month" against the caller's clock.
- When either matches, one sub-recall retrieves 400 candidates and keeps those
  in the named threads and/or period (`handlerOpts.scopeIds`); the matched name
  is removed from that sub-recall's query. Its results alternate with the first
  brief's from the top; what that displaces is offered again in the spare
  budget. Items carry `scope_of`.
- `MEMORY_RECALL_SCOPE_LEAD=0` and `MEMORY_RECALL_SCOPE_KEEP_NAME=1` restore
  the two weaker behaviours for comparison.

Not known: answer accuracy (coverage only); behaviour on the live ledger,
where 400 retrieved candidates may hold few rows of a small thread and where
thread-index caches written before 12-07 carry no names until
`scripts/rebuild-thread-index.mjs` is run; cost on the live ledger (on this
store 1.9 s -> 2.1 s mean per recall). Two people with one first name are
searched together.

## Log

- 12-07: scoped search (`scope`) built, off; merged-store test bed. Stripped
  names cost 10.4 points of evidence coverage, scope leading recovers 8.2.

- 12-06: calibration and layout runs (section above): full-context Haiku
  79.4%, Sonnet on the deployed brief 76.0%, iterative Sonnet 81.6%; layouts
  within noise of deployed.

Newest first within a day is not guaranteed for the 11-29/30 entries.

- 12-09: reranker removed (step 13). Deleted: the rerank server and its job
  file, the watchdog job file, the model download script, the local and
  hosted rerank clients, `rerank.js`, two probe scripts, their tests and the
  two contract docs. Recall takes the scored window (top 15 by final score)
  straight to MMR, which is what the off switch already did. The caps were
  renamed `RECALL_SCORE_WINDOW_SIZE` and `RECALL_BRIEF_POOL_SIZE` (both 15).
  New recall-log rows and responses no longer carry the reranker fields;
  readers still accept old rows that have them. `RECALL_RERANK_ENABLED` and
  `LOCAL_RERANKER_*` are no longer read.
- 12-05: `MEMORY_RECALL_EXPAND=windows,hop` deployed in `~/.claude.json`
  (global and project entry) and `~/.codex/config.toml` (operator decision).
  Not yet checked on the live ledger: latency and brief size there are
  unmeasured. Backups: `*.bak-expand-20261205`.
- 12-04 (last): dreams on top of expansion measured (75.3%); `sources`
  expansion built, off; entity fallback no longer fires inside a restricted
  sub-recall.
- 12-04 (later still): neighbour selectors scored offline and end to end.
- 12-04 (later): `around` input built (context on demand); two-step reader
  harness; matched-wording controls. Reader wording found to move the score
  3-5 points.
- 12-04: brief expansion built (`expand.js`, `queries`, `MEMORY_RECALL_EXPAND`),
  measured live: 63.4% -> 69.2% with windows + hop. Off by default.
- 12-03: raw-data alternatives to dreaming measured end to end (above): thread
  windows + link hop + multi-query reach 72.1%, level with dreams at 71.6%.
- 12-02 (dreaming, later): derived cap built (off); cap sweep; end-to-end on all
  ten LoCoMo conversations, 900 questions: 63.2% -> 70.7% (no cap) / 71.6% (cap 7).
- 12-02 (dreaming): dreamer pilot on three LoCoMo conversations (above).
- 12-02 (cleanup): two obsolete docs deleted; three canonical blocks re-cut;
  seven unbuilt tool specs removed from the surface spec; reranker jobs stopped
  and disabled; dead session-end hook unregistered.
- 12-02 (docs): knowledge base pass. `recall.md` and `evaluation.md` written as
  the current-state pages; older docs audited against the code.
- 12-02 (links on): follow-up links enabled in both client configs; live smoke
  test passed.
- 12-02 (thread index): checkpointed index built over the live ledger; all
  sources threaded. Full suite 384 of 387 (the usual three).
- 12-02 (links): link signal survey; follow-up links built and measured live.
- 12-01: multi-hop diagnosis; follow-up experiment; vector focus input
  simulated and rejected; pool refill built.
- 11-30 (context embedding): neighbour-window vectors tested on LoCoMo; worse; dropped.
- 11-30 (fusion): `MEMORY_SCORE_FUSION_WEIGHT` built, measured on LoCoMo and
  gold set v2, set to 0.15 in both client configs.
- 11-30 (LoCoMo): benchmark script, ten isolated roots, full run and trace run.
- 11-30 (step 10, decision): operator chose the most performant arm;
  `MEMORY_SCORE_ABLATE=consent,valence,salience` and
  `MEMORY_SCORE_EPISODICITY_ABLATE=1` set in `~/.claude.json` and
  `~/.codex/config.toml`. Remove them and reconnect to revert.
- 11-30 (step 10): score trace and `MEMORY_SCORE_ABLATE`; four ablation arms
  on the real server. Full suite 381 of 385 (the usual three, plus
  `cursor-stamp-class`, which passes alone).
- 11-30 (last): gold set v2 and its runner; baseline 98% reach, 80% in brief.
  Slack overlay artefact found and worked around; ledger duplication measured.
- 11-29: reranker found at 42 GB; watchdog installed.
- 11-30 (later still): follow-up recall experiment; gold-set audit found heavy
  duplication; tool description now allows up to two rephrased follow-ups.
- 11-30 (later): headline tail and compact `memory_get` built and gated on the
  real server over the whole gold set.
- 11-30: reranker fixed and switched off; replay off vs on; brief widened;
  compact wire form; full suite 378 of 382 (failures unrelated: two need a
  valid Gemini key, one launchd roster, one timing-sensitive queryd test that
  passes alone).

## Multi-hop review by Codex and Gemini critics (12-07)

Question put to them: why multi-hop stays near 44% with scope. Claims below were checked against the result files.

- The scope-arm brief is not 15 items: expansion fills it to a median of 33 items / 6,368 chars. "A 15-item brief can't hold the evidence" was the wrong description.
- Of 94 scoped multi-hop misses, the whole-conversation reader fixes 46 and still misses 48. Retrieval can explain at most about half of the residual.
- The two examples used for the diagnosis were misread: "countries a speaker visited" had all 4 evidence turns in the brief; "a speaker's tournaments" had 8 of 9.
- Harness defect: `x/qaL.py` reads 4 questions per call keyed by position. Confirmed mis-assigned answers in the lead arm (conv-50:153 and conv-47:40 carry a neighbour's answer; neighbours fall to "unknown"). Prevalence not counted. Failed reader calls become "unknown", failed judge batches are dropped. Small deltas from this harness are suspect until it reads one question per call with retries.
- Scope filters after global fusion (top 400, then thread filter). Fine at 5,882 rows; at ledger scale 400 is about 0.02% of rows, so a small thread may contribute nothing. Search inside the thread instead.
- Names attach to whole threads: one message from a person scopes an entire group thread; mail splits one person across many threads.
- Earlier results that bear on the choice: dreams took multi-hop 49.1% to 58.4% (row above); one-sentence extracts reached 83% coverage but 42.8% multi-hop; follow-up recalls gained nothing net on the questions where the reader asked.
- Next: fix the harness, then compare (a) current scope, (b) extracts from the same pool, (c) search inside the named thread, with one question per call.

## Harness fix and in-thread scope search (12-07, later)

- New harness `x/qa1.py`: one question per call, 4 retries, failures recorded as ERROR (never "unknown", never dropped). Same reader/judge wording as `qaL.py`. Use it from here on.
- Scope re-scored on the stripped merged store, 900 questions, 0 errors: off 63.2% -> scope 69.3% (90 fixed / 35 broken, p<0.001); multi-hop 28.9% -> 41.0% (27 / 6, p<0.001); temporal 64.2 -> 72.2; single-hop 79.1 -> 82.8. The earlier result holds.
- In-thread search built: a scoped sub-recall cuts both legs to the scope before fusion and, for scopes up to `EXPAND_CAPS.SCOPE_SCAN_MAX` (5,000 ids), ranks the dense leg by exact cosine over the scope's stored vectors. `MEMORY_RECALL_SCOPE_SCAN=0` restores filter-after-fusion. `MEMORY_RECALL_SCOPE_POOL=N` (benchmarks only) limits the global legs to depth N.
- Result at 5,882 rows: no difference. All-evidence coverage 74.7% both; end to end 70.0% vs 69.3% (27 fixed / 21 broken, p 0.47); multi-hop 41.6% vs 41.0%. Recall 2.3 s -> 3.0 s.
- With global depth cut to 20: filter-after 72.9% coverage (multi-hop 24%), in-thread 74.5% (27%). In-thread search is unaffected by global depth; filter-after degrades, though mildly, because the unscoped primary results still carry much of the evidence in this store. Weak proxy for ledger scale; the real test is a large distractor store.
- Multi-hop is unchanged by any of this: about 41% with scope, and 27% of multi-hop questions get all their evidence. Retrieval inside the thread is not the limit; selection among the thread's rows and the reader are.

## Expansion on the live ledger, and the reranker removed (12-09)

- `run-recall-eval-v2.mjs`, 132-query gold set v2, live ledger through the replay overlay. Expansion off (`MEMORY_RECALL_EXPAND=`) against the deployed `windows,hop`:

| | off | `windows,hop` |
|---|---|---|
| brief / tail / miss | 127 / 3 / 2 | 127 / 3 / 2 |
| gold in top 3 | 112 | 112 |
| median brief, characters | 10,257 | 14,953 |
| latency p50 / p95, ms | 639 / 961 | 2,356 / 3,616 |

- No query changed place; two changed position inside the brief. The gold set has one known item per query, so it measures the cost of expansion and not what expansion is for. The multi-hop comparison is the test of benefit.
- The reranker was removed in `fd31670`. Same gold set, expansion off, on the reranker-free code: all 132 queries keep the same place and position. That run gave p50 332 ms, p95 512 ms with little else running; the two runs in the table shared the machine with ledger scans. A second `windows,hop` run later the same day (a test suite was running in another worktree) gave p50 2,609 ms, p95 5,689 ms, median brief 15,151 characters, same outcome counts. Expansion therefore costs roughly 2 s per recall at the median; the exact ratio depends on load and was not measured on an idle machine for both settings.
- queryd `vector_fetch`, 293,557 vectors: 15 ids 20 ms, 45 ids 57 ms, 100 ids 108 ms, 256 ids 325 ms. Linear at about 1.2 ms per vector; the August figure was 3,224 ms for 256.

