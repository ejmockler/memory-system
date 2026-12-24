# Open problems

What we have not solved. Each is a genuine product risk, not a TODO.

Problems 1-9 date from May 2026. Each now opens with a status line as of 2026-12-02. Problems 10-15 are the open problems of recall today, from `recall.md` § Known gaps and `evaluation.md`.

## 1. Salience filter evaluation at N=1

**Status: open.** Recall has a gold set and an external benchmark (`evaluation.md`). Neither measures the salience filter.

One user. Cannot A/B. The replay set is the proposed answer — labeled data accumulated through use. Sub-questions:

- How much data before the filter is stable? Probably weeks to months.
- Bootstrapping strategy with no data? Conservative heuristics + per-event LLM judge call for the first ~1000 events.
- Detecting filter drift from current preferences? Probably requires periodic explicit "is this still right" check-ins.

This is the genuine product risk. The replay set is hopeful, not proven.

## 2. Which-operation classifier

**Status: open, and not yet reachable.** Only `exclude` has an MCP tool (`memory_exclude`). `replace`, `substitute` and `excise` have none, so there is nothing to classify between.

When the user says "forget that," is it `exclude`, `replace`, `substitute`, or `excise`? This is the actual UX surface.

Proposed pattern: **propose-back** — the agent surfaces its interpretation and asks for confirmation. Sub-questions:

- Where does the proposal live (in-conversation? side-channel? settings UI?)
- How quickly does the system learn defaults so propose-back becomes propose-once for common patterns?
- What about high-confidence vs. ambiguous cases — skip propose-back when confidence is high?

## 3. Third-party consent at ingestion

**Status: partly answered.** At recall, `consent_blocked` is a hard gate. Each brief item carries the consent basis of its source, so the calling agent can avoid quoting verbatim. A score dampener for `third_party_inferred` (x0.6) exists and is neutralised in the deployed configuration, because it pushed correct memories out of the brief (`recall.md` § Score). Retention caps and clean excision of one party's content are still open; `excise` has no tool.

Slurping the user's Telegram contacts' messages and emails from others — those parties never consented to your remembering. `source_policy.consent_basis` is the declared field. Open:

- What does `third_party_inferred` actually mean operationally? Cap on retention? Cap on what surfaces in recall?
- If a third party later objects, can the user excise that party's content cleanly? Yes via excise + derivation graph propagation, but it needs testing under load.
- Does the salience filter need consent-aware caps on third-party content even when the user wants it kept?

## 4. Silent excise vs recall-as-event paradox (resolved)

**Status: resolved in design; unexercised.** The two logs exist: `ledgers/recall.jsonl` and the private damping log `policy/damping-log.jsonl`. `memory_excise` has no tool, so the silent path has never run.

"Recall is logged" + "some excisions must leave no trace" contradict if the excised memory was ever recalled. The recall log itself encodes the memory's existence.

**Resolved via the two-recall-logs option.** The observable recall log is keyed by `{recall_id, memory_id}` and supports surgical row deletion under `silent: true`. A separate private damping log, keyed by `{memory_id, turn_window}` and never inspected by any tool other than the recall scorer, retains the surfacing and engagement signal so co-bucketed memories' reinforcement is unaffected by an excise.

The earlier "drop the bucket" default was rejected during an adversarial design review — it discarded damping state for up to `RECALL_MAX_ITEMS - 1` unrelated co-surfaced memories per affected brief, silently mis-ranking them. Adopting the two-logs split costs one extra append-only file and removes the collateral data loss.

See `mcp-surface.md` § memory_excise for the spec.

## 5. Predicate language is a hopeful sketch

**Status: open.** What is built: a predicate masks a candidate when their vectors match above the predicate's threshold (default 0.85), in the same embedding dimension only, or when they share an entity (`mcp/lib/recall/hard-gates.js`). Scope is not enforced: `memory_exclude` rejects `parties` and `time_range`, and an `agent_role` scope is recorded but the predicate gates everywhere.

Feature-vector + entity-tag predicates for `exclude` are cheap and inspectable. But:

- "Anything about my ex" works if "my ex" is an extracted entity. What about "anything that feels like it's from that period of my life"? No entity, only fuzzy embedding.
- Predicates accumulate. After 100 `exclude` operations, recall does 100 vector compares per candidate. Mostly fine, but eventually needs a predicate index.
- User editability: captured features need to be human-inspectable so the user can refine "no, exclude that broader pattern."

## 6. Reconsolidation policy

**Status: open.** See also problem 11 (no consolidation).

Each recall is a rewrite of the recalled memory in the agent's working understanding. The `reconstructed` kind exists in the ledger to capture this, but the trigger is unclear:

- Agent summarizations during a conversation should produce `reconstructed` events.
- Pure read-and-cite recalls should not.
- The boundary is fuzzy and will need tuning.

## 7. Index discrimination decay model

**Status: partly overtaken.** The embedding model was changed: Gemini (3072 / 768 dims) to a local Qwen3-Embedding-8B server at 4096 dims. Indexes are kept per `embedding_model_version` and only the active one is served (`architecture.md` § 5). The predicate risk named below is real: a predicate is compared only against a candidate vector of its own dimension, so a predicate captured under the old model is skipped for a memory that has only a 4096-dim vector. Whether any such predicates are active was not checked. The density flag no longer has a top-K gap form (`operations.md` § Density flag).

The principle says "the index erodes." The operationalization (top-K gap threshold for density flag) is one observable behavior. But actual erosion depends on:

- How many memories share a neighborhood (organic — happens over time)
- Whether the embedding model itself is stable across upgrades

Embedding model upgrades are an underestimated risk. Re-embedding the ledger is mechanically fine, but the prior recall trace and prior `exclude` predicate captures may stop making sense under a different embedding geometry. Tag every embedding with model+version; store old and new during transition; allow gradual cutover.

## 8. Damping calibration

**Status: measured for follow-up recalls; engagement still uncalibrated.** Damping is now explicit: a follow-up recall multiplies what the named earlier recalls surfaced by 0.25 (`operations.md` § Damping). Measured on 16 missed gold-set queries: the same query again found the gold memory for 1 of 16 with 72% of the second brief new; a rephrased query found 4 of 16 with 96% new. On LoCoMo multi-hop, damping alone re-orders a fixed pool, which is why pool refill and follow-up links were added (`recall-rethink.md`). The questions below about turns and engagement are unanswered: engagement is logged and its score weight is 0.0.

Engagement-gated reinforcement is the right *shape*, but the constants are unknown:

- How many turns is "recent" for the anti-reinforcement penalty?
- What counts as engagement? Direct response, paraphrase, contradiction, all of the above?
- How much should engagement boost vs. how much should raw surfacing penalize?

These will need to be tuned through use; the framework supports it but the numbers are not pre-determined.

## 9. Distillation hook latency vs. freshness

**Status: overtaken.** The conversation-end pipeline described below was retired (`legacy-archive.md`). Promotion is now row by row: the watermark daemon is woken by each source-ledger append (`architecture.md` § 8). The remaining delay between a turn and its memory being recallable has not been measured.

The distillation hook runs *outside* the conversation thread. This is correct (avoids inline cost) but creates a window where the just-ended conversation's facts are not yet in the memory ledger. If the user immediately starts a new conversation, recall won't see the prior conversation's content.

Options:
- Eager partial distillation per turn for "remember this" explicit signals
- Lazy full distillation per conversation end
- Mid-conversation tagged events that promote immediately

Probably all three, layered. Not yet specified.

## 10. Multi-hop recall

**Status: open; the limit has moved from retrieval to selection and reading.** One recall finds all the evidence for about 27% of LoCoMo multi-hop questions. Three calls reach about half. Follow-up recalls with links (`recall.md` § Follow-up recalls) are deployed and are not enough. Scoped search (built 2026-12-07, not deployed) raises end-to-end multi-hop accuracy from 28.9% to 41.0%; searching inside the named thread instead of filtering after fusion changes nothing at benchmark scale. Of 94 scoped multi-hop misses, a reader given the whole conversation still misses 48, so retrieval explains at most half of what remains. Dreamed memories took multi-hop from 49.1% to 58.4% on a benchmark copy (`consolidation.md`). Detail: `recall-rethink.md` § Multi-hop review and § Harness fix.

## 11. No consolidation

Memories are raw messages. Nothing extracts facts, merges them, or marks one as superseded. `replace` is specified as a policy operation; nothing produces it, by hand or automatically. `freshness` therefore reports age only, never "outdated".

## 12. The ledger is mostly duplicate rows

About 84% of ledger rows are duplicate copies, mostly git-log. Recall collapses identical text at read time. The ledger has not been rewritten, so every index and scan pays for the copies.

Census 2026-12-09: 1,681,778 rows, 3.9 GB. 1,410,964 fact rows (1.7 GB) repeat an earlier row with the same source, source message id and text: git-log 1,254,798, codex-cli 130,688, imessage 12,126, telegram 4,256, chat-claude-code 3,319. About 5,400 more rows share text with an earlier row but come from a different message, and are distinct events. No row id repeats. In the last 78,243 facts (September to December) only 16 repeats appear, all whatsapp. A further 1.3 GB is `features.embedding_4096` stored inside 14,641 rows.

**Status: declined.** A rewrite frees 1.7 GB and shrinks the file, and the embed work set, ledger checkpoints and offset index refuse or fully rebuild on a shrunk ledger. The operator chose to leave the ledger as it is.

## 13. Cold start

A freshly spawned server takes 5-7 s for its first recall on the live ledger. A warm recall is about 0.3 s. Each client session spawns its own server.

## 14. Entity extraction on plain dialogue

The entity extractor returns nothing on unstructured chat text, so entity overlap contributes little there, and the entity fallback has nothing to look up.

## 15. End-to-end answer accuracy is measured on one benchmark only

**Status: partly answered.** LoCoMo has a fixed reader and judge run (63.2% raw, 69.2% with the deployed expansion; `recall.md` § Where it stands). LongMemEval and BEAM have not been run, and nothing end to end exists on the operator's own data. The own gold set is weak: 132 queries written by the same hands that tuned the system, with no follow-up or multi-hop cases (`evaluation.md`).
