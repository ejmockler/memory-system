# Recall program: where we are and what comes next

Written 2026-12-19 as the handoff from the working session of 12-09 to 12-19.
It records what was decided, what was measured, what is missing, the planned
work, how we intend to learn from use, and the decisions still open. Read
`STATUS.md` for what is live; read `kb/recall.md` for how recall works.

No names of contacts and no message text appear here; real cases are cited by
recall id, memory id and time only.

## 1. How to pick this up

Update 2026-12-21: steps 2 and 3 below are done, scoped search is deployed,
and decisions 1 and 4 of § 8 are taken. See § 10. What is next: the rest of
§ 8, then step 4 below. LongMemEval is done (§ 11).

1. Answer the open decisions in § 8. Three of them shape the first workstream.
2. Start workstream 1 (freshness signals) and the log audit in § 6, loop 2.
   Neither needs a decision first.
3. Add the case in § 5 to the gold set as the first entry taken from real use.
4. When a batch of live changes is ready, port it to the release clone and
   publish through the seven gates (recipe in the memory note
   `memory-release-hypergraph-program`), then watch CI.

## 2. State on 2026-12-19

| Area | State |
|---|---|
| Recall pipeline | Dense and keyword search fused, hard gates, score, dedup, MMR. Brief of 15 items or 6,000 characters, plus 15 headlines. |
| Expansion | `MEMORY_RECALL_EXPAND=windows,hop` is set for Claude Code and Codex. Confirmed in the environment of the running servers. The Claude desktop app does not use this memory system (its `memory` entry is a different server). |
| Scoped search | Built, measured, not deployed. |
| Reranker | Removed (2026-12-09). |
| Vector store | Packed `vectors.f32`; `vectors.jsonl` deleted after verification. |
| Thread index | Healthy: loads from cache and folds new ledger rows in memory. Checked 12-19: every keyed WhatsApp row of the last week, including the same day, is in the index with neighbours. The cache file date (12-08) is not a staleness sign; the file is rewritten only after 16 MB of new ledger. |
| Mail | Depends on Apple Mail running. Outage 12-07 to 12-09 (454 messages late). No alert exists. 65% of mail rows in a seven-day sample had no body. |
| Public copy | Published as d970d8a on 12-09, CI green. The live changes since then are not ported. |
| Uncommitted in the live tree | `project-context` tool files and edits to `config.js`, `dispatch.js`, `recall.js` and four tests. They belong to other work and were left alone. |

## 3. Measurements from this session

### Expansion, truly off against `windows,hop`

LoCoMo, 900 questions, merged store of 5,882 messages.

| Measure | Off | On |
|---|---|---|
| Brief holds all the evidence | 47.2% | 66.4% |
| Brief holds none of it | 42.1% | 20.6% |
| Multi-hop, all evidence | 6% | 15% |
| Single-hop, all evidence | 64% | 87% |
| Temporal, all evidence | 48% | 70% |
| Open-domain, all evidence | 24% | 39% |
| Multi-hop answers correct (173 questions, Haiku reads, Sonnet grades) | 19.7% | 28.9% |
| Brief size, median | 15 items, 2,588 chars | 33 items, 5,961 chars |
| Mean recall time (busy machine) | 1.4 s | 3.1 s |

173 questions gained full evidence and none lost it. On multi-hop answers 21
were fixed and 5 broken (p = 0.002). Answers for the other three categories
were not re-scored with expansion off. On the live gold set of 132 queries,
expansion changes no outcome and adds about 2 s.

Recommendation: keep expansion on. Not yet decided by the operator.

### Against published systems (LoCoMo answer accuracy)

| System | Score | Note |
|---|---|---|
| Ours, as deployed | 63.2% | `windows,hop` on |
| Ours, with scoped search | 69.3% | not deployed |
| Ours, dreams plus expansion | 75.3% | not deployed |
| Ours, full conversation in context | 79.4% | ceiling for the Haiku reader |
| Mem0 (its paper) | 66.9% | |
| Zep (as run in the Mem0 paper) | 66.0% | |
| Full context (Mem0 paper) | 72.9% | |
| Zep (third-party rerun) | 75.1% | |
| Letta, filesystem agent | 74.0% | |

Vendor claims of 88% to 96% could not be reproduced by others. About 6.4% of
the LoCoMo answer key is wrong, so differences of a few points mean little.
Readers and judges differ between rows; treat the table as a rough placing.
Our clear gap is multi-hop: 28.9% against about 51% in the Mem0 paper (that
figure is from recollection and should be checked before it is quoted).

## 4. What is missing

In priority order after weighing the external evidence:

1. Freshness signals. Nothing tells the caller that a source is behind. The
   Mail outage and the case in § 5 were both found by other agents going to
   the live source.
2. Scoped search is not deployed, though it is the largest measured gain.
3. No second benchmark. LongMemEval has knowledge-update and abstention
   categories that LoCoMo does not test.
4. The benchmark reader answers in one shot. Real agents call recall several
   times; that is not measured.
5. No curated layer over raw messages. Updated facts are not superseded.

Further gaps: no linking or consolidation at write time; capture gaps (mail
bodies, 96% of Claude Code rows empty, no merge of one person across
platforms, relative time phrases do not scope a search); the gold set is 132
queries that are mostly single-fact lookups; abstention is unmeasured; there
is no fallback to the live source; the recall log does not record whether
expansion ran or what it added.

## 5. First failure logged from real use (2026-12-19)

Another agent was asked for a contact's exact words on WhatsApp. It called
`memory_recall` twice, then reported that it had found the first message of
the day but the thread around it had not come back, and read the rest from
the local WhatsApp store.

What the logs show (`ledgers/recall.jsonl`, 03:08:56Z and 03:09:30Z):

- The first recall put the right message at position 0 (`mem_67cc1c…`,
  02:06:21Z). Seven more messages of the same conversation, sent in the next
  eight minutes, were already in the ledger an hour before the recall.
- None of those seven was among the 15 ranked items. The ranking is by
  similarity to the query, so short replies in the same exchange do not rank.
- The second recall returned 15 items from four different conversations.

What was ruled out: the thread index was current, the rows carried thread
keys, and expansion was enabled in the server.

Cause, read from the code and not replayed: the window step adds one
neighbour on each side of a hit (`WINDOW_SPAN: 1`), through a restricted
sub-recall, inside the same 6,000-character budget. For the first message of
an exchange that is at most one following message. Nothing in a plain recall
returns "the rest of this conversation today". The `around` argument returns
two neighbours each side of named hits; the agent did not use it, and two
would still not have covered eight messages.

Not checked: whether the same-day rows had embeddings at recall time (their
ledger rows say `embed_state: false`, which is the state at write time).

What it argues for:

- A way to fetch a conversation over a period: either deploy scoped search
  (a named person plus "today" would scope it) or add a thread read to
  `memory_get` or `around` with a wider span.
- Telling the caller that more of the thread exists (for example "8 messages
  in this thread today, 1 shown") so that it asks instead of leaving.
- Logging expansion in the recall log, so the next case needs no code reading.
- This is triage class "retrieved, not in brief" (§ 6).

## 6. How we learn from feedback

Principles: the raw ledger stays the source of truth; one change at a time,
with an arm that is truly off; nothing is deployed on benchmark evidence
alone.

Loop 1, benchmarks. LoCoMo now, LongMemEval next, then a multi-turn arm.
Tools are in `~/datasets/locomo/bench/x/` (`capmix.mjs`, `evmix.py`,
`qa1.py`). Pass `"MEMORY_RECALL_EXPAND="` to get a true off arm.

Loop 2, signals after a recall, from logs we already keep
(`ledgers/recall.jsonl`, `storage/feedback/engagement.jsonl`):

- follow-up rate: a second recall soon after the first, as on 12-19;
- open rate: `memory_get` on a surfaced item;
- fallback rate: the agent goes to the live source after a recall;
- empty and abstained recalls.

First step is an audit of what these logs can already answer. Fallback is not
visible in our logs today; it needs either a report from the agent or a
feedback call.

Loop 3, operator judgement. A failure flagged in the moment becomes a gold
set entry with its recall id. Review weekly.

Triage every failure by cause, because the fix differs:

| Class | Meaning | Example |
|---|---|---|
| Not captured | The source never delivered it | Mail closed, empty bodies |
| Not retrieved | In the ledger, not in the candidates | |
| Not in brief | Found or adjacent, cut by ranking or budget | § 5 |
| Misread | In the brief, the reader got it wrong | |

Regression gate: the gold set, as it grows, must not get worse before a
change is deployed. Hold out a third of new entries. No automatic tuning yet:
about 30 recalls a week is too few.

## 7. Workstreams

| # | Work | Measure | Result that changes the plan |
|---|---|---|---|
| 1 | Freshness: alert when Mail is closed; staleness note per source in recall results and `memory_health` | Time from outage to notice; fallback rate | If agents ignore the note, move to a live-source fallback |
| 2 | Deploy scoped search | Gold set unchanged or better; § 5 case passes; added latency | A regression on the gold set blocks it |
| 3 | LongMemEval | Knowledge-update and abstention scores first | Weak knowledge-update moves workstream 5 ahead of 4 |
| 4 | Multi-turn benchmark arm | Answer accuracy with two or three recalls allowed | If multi-turn closes the multi-hop gap, write-time linking matters less |
| 5 | Curated layer, supersession first | Knowledge-update score; stale-fact rate in briefs | |

## 8. Open decisions

For the operator:

1. Expansion on or off. Decided 2026-12-21: on.
2. Will you flag failures in the moment (loop 3)? Without it the gold set
   grows only from cases other agents report.
3. Freshness alert: notify you, or show only in recall and health output?
   Decided 2026-12-24: notify. Built the same day (§ 10, Freshness
   notification).
4. Deploy scoped search now, or after LongMemEval? Decided 2026-12-21: now.
   Deployed the same day after the gold-set gate (§ 10).
5. Keep the previous-generation index copy (5.7 GB)? Approved for deletion
   2026-12-24, not deleted: it is not a leftover. `hnsw.gen-<N>.bin` and
   `bm25.gen-<N>.json` are the fallback generation the index manifest names
   under `previous`; every publication (about hourly) replaces them and
   `gcGenerations` removes anything older. Deleting them frees 6.2 GB until
   the next publication and leaves the manifest pointing at missing files.
   Freeing the space for good means removing the fallback from
   `mcp/lib/recall/index-manifest.js`, which is a design change and still open.
6. Remove `GEMINI_API_KEYS` from the client configuration? Done 2026-12-24:
   removed from `~/.claude.json` and `~/.codex/config.toml`. The server was
   checked to start and list its tools without the variable.
7. Delete `~/.claude.json.bak-pre-rerank-cleanup` (holds API keys) and the
   Codex config backup? Done 2026-12-24, both deleted. Twelve older
   `~/.claude.json` backups and `~/.codex/config.toml.bak-expand-20261205`
   also hold a `GEMINI_API_KEYS` entry and were left in place; they were not
   part of the decision.

Standing decisions, unchanged: the 34 old worktrees stay; the ledger dedupe
rewrite is declined; no secret or personal value goes into the repo; no
Russian text in the public copy; the public copy is one parentless commit and
is pushed only when all seven gates pass.

## 9. Where things are

| Thing | Place |
|---|---|
| Reference install | `<MEMORY_ROOT>` |
| Recall log | `ledgers/recall.jsonl` |
| Gold set | `ledgers/recall-eval-goldset-v2.jsonl` (133 queries; `g2-133` is the § 5 case and carries its own `time`) |
| Expansion code | `mcp/lib/recall/expand.js`; the window step is in `mcp/lib/tools/recall.js` (`if (mode.windows)`) |
| Thread index | `mcp/lib/recall/thread-index.js`; cache `storage/thread-index.cache.json`; rebuild with `scripts/rebuild-thread-index.mjs` |
| Benchmark tools and captures | `~/datasets/locomo/bench/x/`; on-arm answers in `qa1-mix.json` (arm named "off", which means scoped search off) |

The off-arm captures of the expansion comparison were in a scratch directory
and may be gone; the results above and in `kb/recall.md` are the record.

## 10. Done on 2026-12-21

The operator's answer to the lineup was to proceed as recommended.

Built (commit of this date):

- `source_freshness` on recall results and a `source_upstream_closed:` note
  in `memory_health`. A closed Mail is now reported on any recall that covers
  mail. Nothing is pushed to the operator (decision 3).
- `thread_more` on recall results: says when more of a hit's thread exists
  within the hour than was shown, and which id to pass to `around`.
- `around_span` (1 to 20) so `around` can return a whole exchange.
- "today", "tonight", "this morning" and the like give scoped search a period.
- A `recall_expansion` row in the recall log for every expanded recall.
- The eval runner honours a per-row `time`; gold row `g2-133` is the § 5 case.

Details are in `kb/recall.md` § Notes on the brief and `kb/mcp-surface.md`.

The § 5 case, replayed in an overlay at its original time: with the hit's own
text as the query, the brief held 4 of the 7 sibling messages and
`thread_more` reported 7 shown of 10 nearby; `around` with `around_span: 10`
returned all 7. As gold row `g2-133` (named sender plus "today"): a miss with
`windows,hop`, in the brief with `windows,hop,scope`.

Scoped search gate: 129 of 132 in the brief in both arms, same two misses.
Deployed by adding `scope` to `MEMORY_RECALL_EXPAND` in `~/.claude.json` (both
entries) and `~/.codex/config.toml`. Servers already running keep the old
value and the old code until the client reconnects.

Log audit (§ 6, loop 2), from `telemetry/telemetry.ndjson` since 2026-11-21:

| Signal | Value |
|---|---|
| Recalls | 152 over 22 days, from 140 server processes; 10 not ok |
| Followed by another recall within 2 minutes | 74 (49%) |
| Followed by `memory_get` within 10 minutes | 3 (2%) |
| Followed by nothing from the same process | 63 |
| Latency | p50 2.6 s, p90 10.9 s, max 35 s |
| Recall log, all time (562 rows) | 12.6% surfaced nothing, 12.5% degraded |

What it says: about seven recalls a day, so no tuning from live signals yet.
Half of all recalls are followed at once by another, which is the § 5
pattern; `thread_more` and scoped search are aimed at it, and this rate is
the number to watch. Agents almost never open an item with `memory_get`, so
open rate is not a usable signal. Fallback to the live source is still
invisible. The recall log holds no query text, so a failure can be found by
time and recall id but not by what was asked.

### Freshness notification (2026-12-24)

`daemons/freshness-notify.mjs` runs every 30 minutes under the launchd job
`com.user.memory-system.freshness-notify` (template in `daemons/`) and posts
one macOS notification naming the sources that are behind. Logic and rules
are in `mcp/lib/recall/freshness-notify.js`:

- A source is announced after it has been behind for 6 hours, then every 72
  hours while it stays behind. A source that recovers is dropped silently.
- A closed upstream application (Mail) is always a reason.
- A stale source is announced only with a cause: its recorded last poll is
  too old, it is failing now, or its launchd job is not loaded or exited
  non-zero. Without a cause it may only be quiet. On the day this was built
  iMessage, GitHub events and Granola were all past their thresholds and all
  three were quiet, not broken (the iMessage ledger matched the newest
  message in the Messages database).
- Known limit: a connector that is running but wedged, and does not record
  its polls (iMessage, WhatsApp, Mail, GitHub events, Granola, Screen Time),
  is not announced. Recall and health still report it as stale. Closing this
  needs a `last_polled_ts` heartbeat in those connectors.

State is in `storage/freshness-notify-state.json`; the log is
`daemons/logs/freshness-notify.log`. `--dry-run` prints what would count as
behind. Tests: `mcp/test/recall/freshness-notify.test.mjs` (10). A test
notification posted from a shell; the first one from the launchd job itself
has not been observed yet.

Not done: a re-check of the
follow-up rate (needs two or three weeks of use on the new code); the port to
the public copy.

## 11. LongMemEval (2026-12-22)

Tools: `mcp/scripts/run-longmemeval-bench.mjs` (sample, ingest, run, oracle)
and `~/datasets/longmemeval/bench/qa.py` (reader and judge). Data:
`longmemeval_s_cleaned.json`. Roots: `~/datasets/longmemeval/roots/` (2.0 GB;
one per question; never the live ledger).

Setup. A fixed sample of 110 of the 500 questions: 30 knowledge-update, 20
abstention, 12 of each other type. The full set needs about a day of local
embedding; a question takes about 2.4 minutes. One memory per turn,
"[date] role: text", each session its own thread, rows stamped with the
session time; recall is called once at the question's date. Haiku reads one
brief with no tail and no follow-up; Sonnet grades. The judge prompts follow
the task-specific prompts of the official script but were written from memory
of them, and the official judge is GPT-4o.

| Arm | Overall | Know.-update | Abstention | User fact | Assistant fact | Preference | Multi-session | Temporal |
|---|---|---|---|---|---|---|---|---|
| Expansion off | 83.6% | 93.3% | 95% | 91.7% | 75.0% | 50.0% | 66.7% | 91.7% |
| `windows,hop` | 82.7% | 93.3% | 100% | 83.3% | 75.0% | 33.3% | 75.0% | 91.7% |
| `windows,hop,scope` (deployed) | 83.6% | 96.7% | 100% | 83.3% | 75.0% | 41.7% | 66.7% | 91.7% |
| Reader given the answer sessions | 88.2% | 93.3% | 95% | 83.3% | 100% | 58.3% | 75.0% | 100% |
| n | 110 | 30 | 20 | 12 | 12 | 12 | 12 | 12 |

Weighted to the full set's mix of types: off 81.7%, `windows,hop` 81.9%,
deployed 80.9%, ceiling 88.1%; each plus or minus about 9 points (95%). The
three arms cannot be told apart at this size.

Retrieval. In every arm, for every answerable question, an item from every
answer session was in the brief, and 96% of the turns the dataset marks as
holding the answer were there. About 70% of brief items came from an answer
session. Recall took 0.3 s without expansion and 0.7 s with it. A history of
500 turns is not a hard retrieval problem for this pipeline; this benchmark
does not test retrieval from a large store.

Reading the result:

- Knowledge-update is not weak (93 to 97%, equal to the ceiling). Old and new
  values both come back with their dates and the reader picks the newer. So
  this result does not move the curated layer ahead of the multi-turn arm.
  The caveat is that the dates are in the text because the ingest put them
  there; live message rows carry the time as a field.
- Abstention is not a problem with this reader (95 to 100%).
- The distance to the ceiling is in facts stated by the assistant (75%
  against 100%) and in temporal questions (92% against 100%). Assistant turns
  are long and the brief cuts every item to a few hundred characters. That
  points at the per-item cut and the 6,000-character budget, not at ranking.
- Preference questions are poor even at the ceiling (58%), so that is the
  reader and the rubric, not memory. Multi-session is 67 to 75% in every arm
  including the ceiling.
- Of the 18 questions the deployed arm got wrong, the ceiling arm also got 7
  wrong; 6 questions were right from the brief and wrong at the ceiling. With
  12 questions per type, single cells move 8 points per question.

Against published results (GPT-4o reader unless said): full context about
60%, Zep 71.2%, Mastra RAG 80.1%, Supermemory 81.6%, Mastra observational
memory 84.2% (94.9% with GPT-5-mini), Hindsight 83.6 to 91.4% with other
readers. Our about 81% sits in the 80 to 84% group. Not like for like: our
reader and judge are Claude models, the judge prompts are a reconstruction,
and we ran 110 questions. The brief is about 1,500 tokens, which is far less
than those systems hand their readers.

Stronger readers, same briefs, same judge (Sonnet), deployed arm against
the ceiling:

| Reader | Deployed, sample | Ceiling, sample | Deployed, weighted | Ceiling, weighted |
|---|---|---|---|---|
| Haiku | 83.6% | 88.2% | 80.9% | 88.1% |
| Sonnet | 90.0% | 97.3% | 84.9% | 95.7% |
| Opus | 93.6% | 99.1% | 92.1% | 99.5% |

The weighted figures carry about plus or minus 6 to 9 points. With Opus
reading, preference goes from 42% to 83% and multi-session from 67% to 92%,
so those two were the reader. Facts stated by the assistant stay at 75% with
every reader, and it is the same three questions each time (`1de5cff2`,
`3249768e`, `ceb54acb`); every reader gets all twelve at the ceiling. That is
the part the brief loses, and no reader recovers it.

What follows from it:

1. Try a larger per-item allowance or budget on this benchmark and on LoCoMo
   before any curated layer: it is the one gap this run shows, and it is a
   parameter.
2. Run the remaining 390 questions if a tighter number is wanted (about 16
   hours of embedding; the ingest resumes where it stopped and should be run
   under `caffeinate`, since the machine sleeping stalled it once).
3. The multi-turn arm stays next in order; LoCoMo multi-hop is still the
   weakest measured point (28.9 to 41%).

### Brief layout experiment (2026-12-22)

Same retrieved items as the deployed arm, rendered differently
(`~/datasets/longmemeval/bench/render2.py`; nothing in the live recall path
changed). The layout groups turns by chat, oldest chat first, turns in
sequence with a marker where turns are skipped; shares the character budget
(short items whole, ranks 1 to 3 weighted 4, 3, 2) instead of 600 per item;
cuts a long item per paragraph or list entry instead of at the head; and
states each chat's age against the question date.

Why it was tried: 150 of 155 answer-bearing turns are already in the deployed
brief, a typical brief switches chat 10 times across about 15 items, the
three assistant-fact misses have the answer turn at rank 1 with the answer
past the 600-character cut, and the full text of every item in a typical
brief is only about 13,000 characters.

| Reader | Deployed (6,000) | New layout, 6,000 | New layout, 12,000 |
|---|---|---|---|
| Haiku | 83.6% | 87.3% (9 gained, 5 lost) | 85.5% (8 gained, 6 lost) |
| Opus | 93.6% | 93.6% (3 gained, 3 lost) | 96.4% (4 gained, 1 lost) |

Sample of 110, Sonnet judge; a difference of a few questions is within noise.
What repeats across all four runs: the three assistant-fact questions are
answered. What repeats at 6,000 with both readers: two other assistant-fact
questions (`1d4da289`, `eaca4986`) are lost, because the answer sits deep in
a long turn at rank 3 or 4 that the head cut happened to keep and the
per-entry cut did not. In both, the reader says the excerpt is cut off. At
12,000 Opus gets all twelve; Haiku gets worse on multi-session and
abstention with the longer brief.

Reading: the per-entry cut is a trade at a fixed budget, not a gain. The
gain is room for the top-ranked items, and it pays only with a strong
reader. The cases still lost are ones where the reader knows what it is
missing, which is the argument for the multi-turn arm (let the reader fetch
the cut item) over more cutting rules.

### Reader with the tools (2026-12-23)

The multi-turn arm: one session per question with the memory server started
on that question's root, `memory_recall` and `memory_get` allowed and nothing
else (`~/datasets/longmemeval/bench/qa-agent.py`, server wrapper
`mcp-root.mjs`). Deployed configuration, same 110 questions, Sonnet judge.

| Reader | One brief | With the tools | Tool calls per question | Cost per question |
|---|---|---|---|---|
| Haiku | 83.6% | 85.5% (6 gained, 4 lost) | about 1.8 | $0.002 |
| Opus | 93.6% | 100% (7 gained, 0 lost) | about 1.7 | $0.08 |

Opus answers all 110, above its 99.1% when handed the answer sessions. The
answers to the previously missed questions were checked by hand: they cite
retrieved content, in one case a turn the single recall had not returned.
Haiku gains the cut-off answers and loses two abstention questions (it
answers from a near match) and two where it stops after one search. So on
this benchmark the store and the ranking are not the limit for a strong
reader that can search again and open a cut item; one brief read once was.

### Changes to the brief (2026-12-23)

1. `cut_chars` on every item that is cut: the number of characters left out.
   Always on. Before it, a reader could only guess a cut from a broken word.
2. `max_chars` may be raised to 12,000 (`RECALL_MAX_CHARS_CEILING`); the
   default stays 6,000.
3. `MEMORY_RECALL_ITEM_ROOM=ranked`, off by default: items 1 to 3 of the
   caller's own recall may run to 2,400, 1,800 and 1,200 characters, cut at a
   word boundary. The extra is limited to a third of the budget and sits on
   top of it.

The first build of 3 charged the extra to the budget. The gold set caught
it: `g2-133` (the 2026-12-19 thread case, found by scoped expansion at
position 36) fell out of the brief, because the longer leading items took
the room expansion was using. With the extra on top of the budget the gold
set is as with the flat cut: `g2-133` at 36, same misses (2), top-3 112.
One row (`g2-130`) read "tail" in the full ranked run and "brief, position
18" in the flat one; run alone, twice per configuration, it is at 18 in
both, so that was run-to-run variation, not the switch.

LongMemEval, one brief, deployed expansion plus ranked room:

| Reader | Flat cut | Ranked room |
|---|---|---|
| Haiku | 83.6% | 86.4% |
| Opus | 93.6% | 96.4% |

Facts stated by the assistant go from 75% to 100% with both readers; the
rest moves by a question or two either way. Not tried in the live path:
grouping by thread and the per-entry cut, which showed no gain above.

Deployed 2026-12-24 for Claude Code and Codex (`MEMORY_RECALL_ITEM_ROOM=ranked`
beside `MEMORY_RECALL_EXPAND=windows,hop,scope`); a server already running
keeps the flat cut until its client reconnects. For a caller that reads one brief and cannot call back, ranked
room recovers answers from the top hit; for an agent that can call
`memory_get`, `cut_chars` already tells it when to.
