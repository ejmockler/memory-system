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
   15 further candidates as one-line heads (`memory_get` opens one). A caller
   may raise the budget to 12,000 with `max_chars`. Each item is cut at 600
   characters; a cut item carries `cut_chars`, the number of characters left
   out, and `memory_get` returns it whole (both added 2026-12-23).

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

`around_span` (1 to 20, default 2; added 2026-12-21) widens that to N
messages each side, so one call can return a whole exchange.

## Notes on the brief (2026-12-21)

Two keys are added to a recall result when they have something to say. They
never change which memories are returned. `MEMORY_RECALL_NOTES=0` turns both
off.

- `thread_more`: up to three entries `{around, shown, nearby}`, in brief
  order. `nearby` counts the distinct messages of that hit's thread within
  one hour of any message of it that is shown; the entry appears only when
  `nearby` exceeds `shown`. The caller reads the rest with
  `around: [<around>]` and an `around_span`.
- `source_freshness`: one entry per message source in the recall's scope that
  is behind: `{source, state, last_capture_h}`. `state` is `upstream_closed`
  when the application the connector reads from is not running (today only
  Mail), or `stale` when the last capture is older than the source's
  threshold and its poller has not run recently. Absent when nothing is
  behind. Computed at most once a minute per server
  (`lib/recall/brief-notes.js`).

These answer the 12-19 case in `recall-program.md` § 5: the first message of
an exchange was found, the seven that followed were not shown, and nothing
said they existed.

Every expanded recall also appends a `kind: "recall_expansion"` row to
`ledgers/recall.jsonl`: the modes, the extra queries, the counts per source
and which ids each step added.

A query that says today, tonight or this morning, afternoon or evening now
gives scoped search a period (yesterday 00:00 to now), as dated and "last
week" phrasings already did.

Scoped search was deployed on 2026-12-21 after the gold set showed no change:
129 of 132 in the brief with and without it, the same two misses, p50 2.2 s
without and 1.9 s with. The 12-19 case, added as row `g2-133` (a named
sender, "today", the golden a later message of the exchange than the one
that ranks first), is a miss without scoped search and in the brief with it,
at position 36. One trap when reading such a run: if `storage/sources/slack.jsonl`
is appended while the runner is going, every Slack row after that point is
withheld in the overlay (the Slack revision check fails closed) and Slack
reads 0 of 14. Re-run the Slack rows.

## Brief expansion (windows and hop since 2026-12-05, scope since 2026-12-21)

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
| `MEMORY_SCORE_ABLATE` | `consent,valence,salience` | Neutralises those three score terms. |
| `MEMORY_SCORE_EPISODICITY_ABLATE` | `1` | Neutralises episodicity. |
| `MEMORY_SCORE_FUSION_WEIGHT` | `0.15` | Weight of keyword agreement. |
| `MEMORY_RECALL_FOLLOWUP_LINKS` | `1` | Thread and rare-word links on follow-ups. |
| `MEMORY_SCORE_LINK_WEIGHT` | `0.2` | Score added to a linked candidate. |
| `MEMORY_RECALL_EXPAND` | `windows,hop,scope` | `windows,hop` deployed 2026-12-05, `scope` added 2026-12-21 (a second search held to the person or period the query names). Any of `windows`, `hop`, `sources`, `scope`. Spends the unused brief budget on thread neighbours, one link hop, and the raw messages behind derived hits. |
| `MEMORY_RECALL_ITEM_ROOM` | `ranked` | `ranked` lets the first three items run to 2,400, 1,800 and 1,200 characters; the extra (at most a third of the budget) is on top of `max_chars`, so nothing is displaced. Built 2026-12-23, deployed 2026-12-24 for Claude Code and Codex; measurements in `recall-program.md` § 11. |
| `MEMORY_RECALL_NOTES` | unset | `0` removes `thread_more` and `source_freshness` from recall results (§ Notes on the brief). |
| `MEMORY_RECALL_SCOPE_SCAN` | unset | Only matters with `scope`. Default on: a scoped sub-recall cuts both legs to the scope before fusion and, up to 5,000 ids, ranks the dense leg by exact cosine. `0` restores filter-after-fusion. No measured difference at 5,882 rows (2026-12-07). |
| `MEMORY_RECALL_DERIVED_MAX` | unset | Experimental: at most N derived memories (`reconstructed`, or with `derived_from`) in the brief; the rest fall behind the raw messages. Only tested on benchmark roots (`recall-rethink.md` § Dreaming pilot). |
| `RECALL_SCORE_TRACE_PATH` | unset | Diagnostic: one JSON line per recall with every candidate's score components. |
| `MEMORY_RECALL_RELATIONS_ENABLED` | unset | Relation groups over the brief's items (built, never enabled). |

A client must reconnect (`/mcp` in Claude Code, restart Codex) to pick up a
change.

The reranker was removed on 2026-12-09. `RECALL_RERANK_ENABLED`,
`LOCAL_RERANKER_ENABLED`, `LOCAL_RERANKER_URL` and `LOCAL_RERANKER_TIMEOUT_MS`
are no longer read; a config that still sets them is harmless
(`mcp/test/recall/score-window.test.mjs`).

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
- The 63.2% above was measured with the deployed expansion (`windows,hop`) on:
  the arm was labelled "off" because scoped search was off. With scoped search
  added (deployed 2026-12-21): 69.3% against that 63.2%, on a store with names
  stripped. Dreams plus expansion on a benchmark copy: 75.3%. An earlier
  off-versus-on figure (63.4% to 69.2%) came from the older harness that
  mis-assigned some answers and is superseded by the next item.
- Expansion truly off against `windows,hop`, same 900 questions and store
  (2026-12-09). Evidence in the brief: all of it for 47.2% of questions off and
  66.4% on; none of it for 42.1% off and 20.6% on; 173 questions gained full
  evidence and none lost it. Multi-hop answers (173 questions, Haiku reads,
  Sonnet grades): 19.7% off, 28.9% on (21 fixed, 5 broken, p = 0.002). The
  other categories were not re-scored with expansion off. Cost: the brief goes
  from a median 15 items / 2,588 characters to 33 items / 5,961, and the mean
  recall from 1.4 s to 3.1 s on a busy machine. Multi-hop stays the weak
  category: only 15% of those questions get all their evidence with expansion
  on.
- LongMemEval-S, end to end (2026-12-22; a fixed sample of 110 of the 500
  questions, each with its own history of about 494 turns in its own root;
  Haiku answers from one brief, Sonnet grades with task-specific prompts):
  83.6% as deployed (`windows,hop,scope`), 83.6% with expansion off, 82.7%
  with `windows,hop`; 88.2% when the reader is handed the answer sessions
  themselves. Weighted to the full set's mix of types: about 81% (plus or
  minus 9) against about 88% for the ceiling. Every answer session was in
  the brief for every question in every arm, so what is lost is lost in
  reading 6,000 characters of cut items. With Opus reading one brief: 93.6%;
  with Opus calling `memory_recall` and `memory_get` itself (2026-12-23):
  110 of 110, about 1.7 calls per question. Details in `recall-program.md`
  § 11.
- Ceiling for this reader: Haiku given the whole conversation scores 79.4%.
- On the live ledger the deployed expansion changes no outcome on the 132-query
  gold set and adds about 2 s per recall at the median (`recall-rethink.md`).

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
