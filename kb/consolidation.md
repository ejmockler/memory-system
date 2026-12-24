# Consolidation ("dreaming") — design

Status 2026-12-02: **design, not built.** The pilot that motivates it is in
`recall-rethink.md` § Dreaming pilot. Nothing here has run on the operator's
own data.

**2026-12-03: probably not needed.** A brief built from raw messages alone
(thread windows, the link hop and several queries per recall) reaches the same
answer accuracy as dreams on the same 900 questions: 72.1% against 71.6%
composed offline, 69.2-69.7% as built in the server (not significantly below
the dreams; `recall-rethink.md` § Raw-data alternatives). That route has no faithfulness
problem and sends nothing to a model in bulk. Dreaming stays on file as an
option because the two fail on different questions.

**2026-12-04: measured together.** Under one reader wording, dreams alone
reach 72.7% at the ordinary brief size, level with raw expansion (71.6-72.6%)
at twice the size; dreams plus windows and the hop reach 75.3%, the best
measured (`recall-rethink.md` § Dreams on top of expansion). So dreaming is
the context-efficient route and is not replaced by raw expansion; the gates
below (faithfulness, operator consent) are unchanged.

## Why

Recall retrieves raw messages. Three measured gaps come from that: evidence for
an aggregation question is spread over many messages (one recall finds all of
it for 26% of LoCoMo multi-hop questions); messages do not sound like the
questions asked about them; nothing marks a fact as replaced. On three LoCoMo
conversations, adding dreamed statements took "all evidence in the brief" from
73% to 85-88% (crediting a dream for the turns it cites). End-to-end on all
ten conversations, with a fixed reader and judge on 900 questions, answer
accuracy went from 63.2% to 70.7-71.6% (125 answers fixed, 58 broken;
p < 0.001). The gain is in multi-hop (35% to 51-56%) and temporal questions
(63% to 73-74%).

## Rules

1. **A dream is a pointer, not a replacement.** Every dreamed statement names
   the memories it came from (`derived_from`). The raw layer stays recallable,
   and `memory_get` walks from a dream to its sources.
2. **The ledger is still the authority.** Dreams are `reconstructed` rows:
   derived, disposable, re-derivable. Deleting every dream loses nothing.
3. **Constant means earned.** A profile statement exists only when several
   grounded facts support it.
4. **Dream where it pays.** Recent and recurring threads first; threads whose
   recalls needed follow-ups next; everything else as budget allows.
5. **Forgetting flows through.** A dream inherits the strictest consent of its
   sources and is dropped or dampened when a source is excluded or excised.

## What already exists

- `mcp/lib/synthesis/reconstruction-emitter.js` is the sole writer of
  `kind: "reconstructed"`. Its daemon mode needs no token and already does
  parent checks, the orphan walk, consent inheritance, idempotency, feature
  extraction and the atomic append. Caps: content 24-16,384 chars, at most 16
  parents, confidence at least 0.6.
- The thread and project aggregators already emit through it: 6,047 rows since
  July. Their "summary" is the first 500 characters of a day's messages joined
  together. That is figment-free and adds no information; whether those rows
  help or crowd recall has not been measured.
- The derivation graph, the orphan dampening and `derived_from` in the recall
  wire form are live.
- `mcp/lib/recall/thread-index.js` gives every message's thread and position.

So a dreamer is a new producer on an existing path, not a new write surface.

## Shape

Two levels, matching the 16-parent cap:

| Level | Made from | Content | `derived_from` |
|---|---|---|---|
| Fact dream | a segment of one thread (a few hundred messages at most) | one self-contained statement: full names, absolute dates, concrete details | the messages that support it |
| Profile dream | the fact dreams of one thread | related facts about one person and one topic gathered into one statement | the fact dreams it merges (split when more than 16) |

Emitted with `mode: "daemon"`, `agent_id` and `aggregator_name`
`daemon:dreamer`, `bucket_key` `dream:<thread key>:<segment or topic id>`,
`scope: "cross_session"`.

## Process

1. **Select.** From the thread index, pick threads with undreamed messages.
   Sources at first: WhatsApp, Telegram, iMessage, Slack, mail, Granola. Not
   git-log, Codex or Claude Code (the project aggregator covers those; revisit).
   Skip rows that are consent-blocked or match an active exclusion.
2. **Segment.** Cut a thread at long gaps, up to about 9,000 characters.
3. **Map.** One model call per segment returns fact statements with the ids of
   their supporting messages. Each session header carries a computed weekday so
   relative dates resolve without guessing.
4. **Check.** Drop any statement citing an id that was not in the segment.
5. **Reduce.** When a thread has new fact dreams, one call re-derives its
   profile dreams from all of them. A changed profile is a new row; the old one
   is marked superseded (see below).
6. **Emit** through `emitReconstruction`. Record the per-thread position in a
   cursor file under `storage/` (same checkpoint discipline as the thread
   index).

## Dreamer and budget

- Model: Claude through the headless CLI, no tools, no MCP servers. Haiku for
  the map step and Sonnet for the reduce step: the most faithful arm tested
  (facts 10% with a wrong detail, profiles 0% of 9), at $0.23 list for 1,451
  messages against $0.09 for Haiku alone.
- Measured cost: about 130-190 tokens per message dreamed and about 600 tokens
  of fixed overhead per call. Codex carries about 26,000 tokens per call and is
  not used. No local fallback (operator decision 2026-12-02).
- A run takes a budget (messages or calls) and stops when it is spent. It is a
  batch job, never part of a recall or of ingestion. Machine load does not
  matter to it; cloud usage limits do, so the default budget is small and
  backfill is newest-first.

## Supersession

Needed for profiles (a re-derived profile replaces its predecessor) and for
facts that change ("moved to Tokyo"). Not built: `reconstructed` rows carry a
`superseded_by` field that nothing sets or reads. The mechanism is a policy
event naming old and new, and a recall gate that drops or dampens the old one
while keeping it reachable from the new one. This is the planned
`memory_replace` mechanism (`mcp-surface.md`). Telegram message edits should
feed the same event.

## Recall

Dreams are ordinary candidates; uncapped they take about 12 of 15 brief slots
on their own merit. That crowds out raw messages when a question needs exact
wording: uncapped, dreams fix 46 single-hop answers and break 36.

`MEMORY_RECALL_DERIVED_MAX` (experimental, off) holds derived memories in the
brief to N. At 7 it cuts the broken single-hop answers to 22 but costs about
five points of multi-hop, and overall it is indistinguishable from no cap
(71.6% against 70.7%, p 0.48). A fixed cap is therefore not the answer. Not
yet tried: showing a dream together with one of its source messages; letting
the caller say which it wants; putting dreams the brief could not hold in the
headline tail first. Stale profiles before supersession exists remain a risk.

## Gates before it runs on real data

1. Faithfulness: the judged share of statements with a wrong detail, by level.
   First run 15-25% for facts and 30-44% for profiles, mostly dates; with
   computed weekdays and stricter rules, 10-20% and 0-15%. Still too high to
   let dreams displace raw messages unchecked.
2. End-to-end: answer accuracy with a fixed reader and judge. Passed on
   LoCoMo: +7.5 to +8.4 points on 900 questions over ten conversations,
   p < 0.001. Still open: dreams break 43-58 answers the raw messages got
   right, and the result is on two-person chat only, not on mail, group chat
   or work threads.
3. **Operator consent to the data flow.** Dreaming sends message text,
   including other people's messages, to a hosted model. That is the same
   boundary a recall into a Claude session already crosses, but in bulk. It
   needs an explicit yes, per source.

## Open

- Cross-thread profiles (one person across WhatsApp, Telegram and mail) need
  identity resolution first.
- What to do with the 6,047 concatenation rows once real dreams exist.
- Whether a verification pass on profiles is worth doubling their cost.
