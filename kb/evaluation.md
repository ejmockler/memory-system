# Evaluation — how recall is measured

Recipes and their hazards. Results live in `recall-rethink.md`; the current
headline numbers are in `recall.md` § Where it stands.

## The rule

A gate must be able to fail. Measure what the calling agent receives (the
compact wire response of the real server), on real data, and report counts.
Unit tests that only exercise the apparatus are not evidence of recall quality.

## Own gold set

- Data: `ledgers/recall-eval-goldset-v2.jsonl`, 132 hand-written queries with
  the memory that answers each.
- Runner: `node mcp/scripts/run-recall-eval-v2.mjs [--env K=V] [--followup] [--out file]`.
  It drives the real stdio server inside a replay overlay, with the env from
  `~/.claude.json` plus overrides, and scores by text (identical text counts as
  a hit; brief and tail counted separately).
- Limits: the queries were written by the same hands that tuned the system, 5
  misses leave little headroom, and there are no follow-up or multi-hop cases.
- The older `ranking-eval-goldset.jsonl` / `run-recall-replay.mjs` pair scores
  by memory id and understated reach by 15 points on duplicated text. Do not
  use it for decisions.

## LoCoMo (external, retrieval only)

- Data: `~/datasets/locomo/locomo10.json` (10 conversations, 1,986 questions
  with evidence turn ids). Categories: 1 multi-hop, 2 temporal, 3 open-domain,
  4 single-hop, 5 adversarial. Report categories 1-4.
- Runner: `node mcp/scripts/run-locomo-bench.mjs ingest|run`. One memory per
  dialogue turn, one isolated root per conversation under
  `~/datasets/locomo/roots/`, no reader or judge model.
- Follow-up and link experiments: `~/datasets/locomo/bench/` (`followup.mjs`,
  `links_live.mjs`, and the offline `deep.py`, `links.py`, `focus_sim.py`).
  These are scratch scripts outside the repo.
- Limits: two-person chat only; timestamps are ingest time, so time terms are
  not exercised; the entity extractor finds nothing in this text.

## LoCoMo end to end (reader plus judge)

- Haiku answers from one brief, Sonnet grades; 900 questions, categories 1-4.
  Results are in `recall.md` § Where it stands and `recall-rethink.md`.
- Harness: `x/qa1.py` in the benchmark scratch directory. One question per
  call, four retries, a failed call is recorded as ERROR. Use this one.
- Do not use `x/qaL.py`. It reads four questions per call keyed by position
  and was confirmed to assign a neighbour's answer to the wrong question; it
  also turns failed reader calls into "unknown" and drops failed judge
  batches. Results from it were re-scored on `qa1.py` on 2026-12-07 and the
  large effects held, but its small deltas are not evidence.
- Reader wording moves the score 3-5 points. Compare arms only under the same
  reader and judge prompts.
- Calibration (2026-12-06): Haiku given the whole conversation scores 79.4%;
  Sonnet on the deployed brief 76.0%. The gap between the brief and full
  context for the same reader is about 10 points.

## Not yet measured

LongMemEval and BEAM. Recall latency and brief size on the live ledger with
`MEMORY_RECALL_EXPAND=windows,hop` (deployed 2026-12-05 on benchmark evidence
only). Scoped search against a large distractor store: every scope result so
far is from a 5,882-row merged store.

## Isolated root recipe

Never benchmark against the live ledger.

1. Create the directory skeleton: `ledgers`, `policy` (mode 0700),
   `storage/sources`, `telemetry`, `connectors`, `daemons`, `hooks`.
2. Start the real server with `MEMORY_ROOT=<root>`, `MEMORY_QUERYD=off`,
   `MEMORY_PUT_ENABLED=1`, and no `*_BASE_DIR` variables.
3. Write with `memory_put`; `source_refs[].source` must be a known source
   (`manual` works).
4. Build indexes with `MEMORY_ROOT` set in the environment for every step:
   content index, `scripts/reembed-local-4096.mjs`, the same with
   `--build-hnsw`, `scripts/rebuild-bm25-index.mjs --memory-root=<root>`.

## Hazards

- **`rebuild-bm25-index.mjs --memory-root=DIR` without `MEMORY_ROOT` in the
  environment reads the live ledger** and writes a 1 GB index of it into DIR.
  Always set both.
- **Replay overlay and Slack.** The overlay's `storage/sources` must be a
  symlink to the live directory. Never hard-link live `slack.jsonl`: the Slack
  revision gate requires a link count of 1 and live Slack recall fails closed
  until the extra link is removed.
- **Embed server recycling.** As deployed it restarts every 128 requests
  (`EMBED_RECYCLE_AFTER_REQUESTS` in its launchd job; the code default is off). A runner must
  wait for `/health` before each query or it silently loses about a third of
  them to degraded recalls.
- **Sampling.** Tuning and reporting on the same quarter sample overstates
  nothing dramatic here (the link weight was flat from 0.1 to 0.4) but say so
  when it happens.
