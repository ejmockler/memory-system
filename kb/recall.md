# Recall — how it works now

Current state of `memory_recall` as of 2026-12-02. This page is the reference;
`recall-rethink.md` is the running record of how it got here (measurements,
rejected ideas). The wire contract (field by field) is `mcp-surface.md`
§ `memory_recall`. Code: `mcp/lib/tools/recall.js`.

## Principles

1. **The calling agent is the relevance judge.** It has the whole conversation
   and is the stronger model. Recall's job is to put the right candidates in
   front of it cheaply, not to decide for it. There is no reranker in the path.
2. **Context-efficient when called.** A recall returns a bounded brief in a
   compact form; anything further is a one-line head the agent can open.
3. **Lean fundamentals.** No model call on the read path other than one query
   embedding. Every index is a projection that can be deleted and rebuilt.
4. **Honest gates.** A change ships on a measurement that could have failed
   (`evaluation.md`).

## Pipeline

1. **Query.** `surrounding_context.current_query` plus recent turns is embedded
   once by the local embed server (Qwen3-Embedding-8B, 4096 dims, query
   instruction). If the embed server is down the recall degrades to keyword
   only and says so (`degraded_recall`).
2. **Candidates.** Dense (HNSW) and keyword (BM25) searches, fused by
   reciprocal rank (`RRF_K` 60), cut to a pool of 50
   (`RECALL_CANDIDATE_SET_SIZE`). Candidate generation runs in the resident
   query daemon (queryd) when it is deployed, in-process otherwise.
3. **Hard gates.** Exclusion predicates and consent blocks drop candidates
   outright, as do excised targets and reconstructed memories whose parent is
   orphaned. Other descendants of an orphaned memory are dampened, not dropped
   (`transitive-orphan-design.md`).
4. **Score.** See below.
5. **Content dedup.** Rows with identical text collapse to one.
6. **Follow-up adjustments** (only when the call names earlier recalls).
7. **Diversity.** MMR, lambda 0.7.
8. **Brief.** Up to 15 items / 6,000 characters (`RECALL_MAX_ITEMS`,
   `RECALL_MAX_CHARS`), in the compact wire form, then a headline tail of up to
   15 further candidates as one-line heads (`memory_get` opens one).

## Score

```
final = embedding_similarity            (query vs memory, full 4096 dims)
      + 0.7  * entity_overlap           (query entities vs memory entities)
      + 1.5  * time_anchor_match        (only when the query text resolves to a date)
      + 0.3  * time_decay
      + 0.15 * keyword_agreement        (the candidate's share of the best fused rank)
      + 0.2  * link                     (follow-up only: linked to an anchor)
```

Four terms that exist in the code are neutralised in the deployed
configuration because they pushed correct memories out of the brief (gold set
in brief 80% -> 96% without them): the consent dampener for
`third_party_inferred` (x0.6), valence, the salience multiplier, and
episodicity. They describe the memory, not the query. `consent_blocked` is a
hard gate and is untouched.

## Follow-up recalls

A recall is about 0.3 s warm, so the intended way to reach what a first brief
missed is to ask again, at most twice, passing the earlier `recall_id`s in
`recent_recall_ids`. A follow-up differs from a first call in four ways:

- **Damping.** What the named recalls surfaced is multiplied by 0.25, so new
  material rises. It is damping, not paging: a strong enough memory reappears.
- **Pool refill.** The pool is widened by the number of memories already
  surfaced (cap 60), so damped items do not hold candidate slots.
- **Thread neighbours.** The two messages before and after each anchor in its
  thread join the pool (`thread-index.js`, see `architecture.md` § Index).
- **Shared rare words.** The keyword matches for each anchor's text join the
  pool.

Anchors are `focus_ids` (up to five ids the agent found useful) when given,
else the top five of the most recent named recall. Naming the useful hits is
worth about three points of all-evidence recall over the default. What also
helps: adding the wording of a useful hit to the follow-up query.

What does not help (measured, rejected): a reranker; embedding each message
together with its neighbours; anchoring on vector neighbours without the
agent's judgment; session or time proximity beyond two messages; filtering by
the speaker named in the question.

## Context on demand

When a hit is on point but cut off from what was said before or after it, the
agent passes its id in `around` (up to five). The call returns only the two
messages before and after each one in its thread, about 1,000 characters, and
is not a new search. Always available; no switch. Measured with a reader that
may ask once: it asks on about one question in ten, and the asks account for
about 1.5 points of answer accuracy at 3-7% more characters overall
(`recall-rethink.md` § Context on demand).

## Brief expansion (on since 2026-12-05: windows and hop)

The ordinary brief uses about half of its 6,000 characters. With
`MEMORY_RECALL_EXPAND=windows,hop` the rest is spent on raw messages: the
message before and after each hit in its thread (marked `context_of`), and the
result of one link hop from the first brief. A caller can also pass up to
three extra `queries`; their hits join the same brief. Every added item comes
from the ordinary handler, so gates and scoring are unchanged
(`lib/recall/expand.js`; contract in `mcp-surface.md` § Brief expansion).

Measured on LoCoMo end to end: 63.4% -> 69.2% answer accuracy with windows and
the hop (66.3% -> 72.6% with a more lenient reader), for about one more second
per recall and twice the brief. Context around a hit helps more than further
hits do. Extra queries added nothing measurable on top. Most of the gain is on
questions where the reader did not think anything was missing, which is why
asking on demand recovers only about a quarter of it.

## Switches

Set in the MCP server env in `~/.claude.json` (global and the project entry)
and `~/.codex/config.toml`. All default off in code.

| Variable | Deployed value | Effect |
|---|---|---|
| `RECALL_RERANK_ENABLED` | `0` on the reference install (unset means on) | Reranker off. `LOCAL_RERANKER_ENABLED=0` is not an off switch (it routes to the hosted model). |
| `MEMORY_SCORE_ABLATE` | `consent,valence,salience` | Neutralises those three score terms. |
| `MEMORY_SCORE_EPISODICITY_ABLATE` | `1` | Neutralises episodicity. |
| `MEMORY_SCORE_FUSION_WEIGHT` | `0.15` | Weight of keyword agreement. |
| `MEMORY_RECALL_FOLLOWUP_LINKS` | `1` | Thread and rare-word links on follow-ups. |
| `MEMORY_SCORE_LINK_WEIGHT` | `0.2` | Score added to a linked candidate. |
| `MEMORY_RECALL_EXPAND` | `windows,hop` | Deployed 2026-12-05. Any of `windows`, `hop`, `sources`, `scope` (`scope` built 2026-12-07, not deployed: a second search held to the person or period the query names). Spends the unused brief budget on thread neighbours, one link hop, and the raw messages behind derived hits. |
| `MEMORY_RECALL_SCOPE_SCAN` | unset | Only matters with `scope`. Default on: a scoped sub-recall cuts both legs to the scope before fusion and, up to 5,000 ids, ranks the dense leg by exact cosine. `0` restores filter-after-fusion. No measured difference at 5,882 rows (2026-12-07). |
| `MEMORY_RECALL_DERIVED_MAX` | unset | Experimental: at most N derived memories (`reconstructed`, or with `derived_from`) in the brief; the rest fall behind the raw messages. Only tested on benchmark roots (`recall-rethink.md` § Dreaming pilot). |
| `RECALL_SCORE_TRACE_PATH` | unset | Diagnostic: one JSON line per recall with every candidate's score components. |
| `MEMORY_RECALL_RELATIONS_ENABLED` | unset | Relation groups over the brief's items (built, never enabled). |

A client must reconnect (`/mcp` in Claude Code, restart Codex) to pick up a
change.

## Where it stands

- Own gold set (132 hand-written queries): 96% of answers in the brief, 99%
  reachable with the tail.
- LoCoMo, retrieval only, categories 1-4: evidence in the brief for 83% of
  questions on one call; every evidence turn for 70%. One follow-up with links:
  every evidence turn for 79% (82% with `focus_ids`), on a quarter sample.
- Against published systems this is mid-pack on retrieval: level with a plain
  dense retriever, 5-10 points behind graph-based and tuned hybrid stacks at
  equal depth.
- LoCoMo, end to end (Haiku answers from one brief with no tail and no
  follow-up, Sonnet grades; 900 questions, categories 1-4): 63.2%. With dreamed
  memories on a benchmark copy, 70.7-71.6% (`consolidation.md`). Published
  systems report 65-90% with stronger readers and their own judges, so this
  places the raw system at the low end and is not a like-for-like comparison.
- The same run with the deployed expansion (`windows,hop`): 69.2%. With scoped
  search added (built, not deployed): 69.3% against 63.2% off, on a store with
  names stripped. Dreams plus expansion on a benchmark copy: 75.3%.
- Ceiling for this reader: Haiku given the whole conversation scores 79.4%.
- Not measured: latency and brief size of the deployed expansion on the live
  ledger.

## Known gaps

- Multi-hop: one recall finds all the evidence for about 27% of LoCoMo
  multi-hop questions; three calls reach about half. End to end it is about
  41% with scoped search. Retrieval inside the thread is no longer the limit;
  choosing among the thread's rows and the reader are (`open-problems.md` § 10).
- No consolidation: memories are raw messages. Nothing extracts facts, merges
  them, or marks one as superseded (`replace` exists as a policy op; nothing
  produces it automatically).
- About 84% of ledger rows are duplicate copies (mostly git-log). Recall
  collapses them at read time; the ledger has not been rewritten.
- Cold start: a freshly spawned server takes 5-7 s for its first recall on the
  live ledger.
- The plain-dialogue entity extractor returns nothing on unstructured chat
  text, so entity overlap contributes little there.
