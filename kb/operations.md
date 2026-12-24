# Operations

Concrete semantics for recall and forgetting.

## recall(surrounding_context) → brief

How recall works is in `recall.md`. The wire contract, field by field, is in `mcp-surface.md` § `memory_recall`. This section is the short form. Code: `mcp/lib/tools/recall.js`.

### Inputs

```
surrounding_context: {
  recent_turns: [],            # required; up to 8 turns of {role, content}
  agent_role,                  # required
  current_query,               # required; the immediate utterance
  time,                        # required; ISO timestamp, the clock for freshness
  ambient: {                   # optional
    calendar_state,
    inferred_mood,
    parties_present
  },
  recent_recall_ids: [],       # optional, up to 16; makes the call a follow-up recall
  focus_ids: []                # optional, up to 5; ids of earlier hits that were useful
}
conversation_id                # required
max_items, max_chars           # optional; at most 15 items / 6,000 characters
tail_items                     # optional; 0-25, default 15
retrieval_scope                # optional; restricts the sources searched
verbose                        # optional; true returns the full envelope
```

`current_query`, the last three `recent_turns` and `agent_role` are embedded once by the local embed server. No other model is called on the read path.

### Output

The brief, in the compact wire form (`mcp/lib/recall/wire-compact.js`). A key that is absent was null, empty or false.

```
{
  recall_id,                         # pass it in recent_recall_ids on a follow-up recall
  memories: [                        # the brief: up to 15 items / 6,000 characters of content
    {
      id,
      content,
      source, ts, parties, ...       # provenance, flattened onto the item
      freshness: "fresh" | "stale",  # "potentially_outdated" reserved, never emitted
      derivation_chain: [id, ...],   # if derived
      consent, ref | refs            # consent basis and source message ids
    }
  ],
  tail: [ { id, source, ts, head } ],  # up to 15 further candidates as one-line heads; open one with memory_get
  density_flag: "crowded" | "sparse",  # only when set
  truncated, degraded_recall           # only when true
}
```

`verbose: true` returns the full envelope, which adds nested `provenance` and `source_refs`, `bounded_by`, `candidate_set_size`, `candidate_pool_size` and other counters. The same counters are logged in `ledgers/recall.jsonl` under the `recall_id`.

`freshness` is the age of `provenance.ts` measured against the caller's `surrounding_context.time`, thresholded at `CAPS.RECALL_FRESHNESS_STALE_AFTER_MS` (30 days, `mcp/lib/validation.js`). It is produced by `freshnessLabel` in `mcp/lib/recall/multi-feature-score.js` and consumed at exactly one site — the `memories[]` projection in `mcp/lib/tools/recall.js`. `age <= threshold` is `"fresh"` (boundary inclusive), otherwise `"stale"`; an absent, empty, or unparseable timestamp or clock yields `"stale"`, never `"fresh"`. No ambient clock is read: `Date.now()` and `serverTs()` are not on this path, so the label is a total function of (`ts`, `time`).

`"potentially_outdated"` is **reserved and never emitted**. The only honest producer of "outdated" is supersession / derivation state, which is not built; age cannot distinguish *old* from *outdated*. See `mcp-surface.md` § `memory_recall` for the full statement, and its § *Deferred: temporal scoping of the candidate set* for the measurement (`anchored_rate` = 7/272) behind that deferral.

### Scoring

Candidates come from a dense (HNSW) and a keyword (BM25) search, fused by reciprocal rank and cut to a pool of 50. Hard gates then drop candidates outright: active `exclude` predicates, consent blocks and orphaned derivations. The rest are scored:

```
final = embedding_similarity
      + 0.7  * entity_overlap
      + 1.5  * time_anchor_match        (only when the query resolves a time anchor)
      + 0.3  * time_decay
      + 0.15 * keyword_agreement        (fusion weight)
      + 0.2  * link                     (follow-up recall only)
```

Then, in order: content dedup, follow-up damping, MMR diversity, the brief caps. There is no reranker in the path. The consent dampener for `third_party_inferred`, valence, the salience multiplier and episodicity exist in the code and are neutralised in the deployed configuration. Weights, switches and the reasons are in `recall.md` § Score and § Switches.

### Density flag

`density_flag` describes the brief. It never withholds memories.

- `"crowded"` — the selected items are near-duplicates of each other (average pairwise cosine above 0.85), or more than 6 of the top candidates score within 5% of the best one.
- `"sparse"` — fewer than 3 items were selected.
- absent — neither.

Producer: `emitDensityFlag` in `mcp/lib/recall/mmr.js`. A crowded or sparse brief is a reason to ask again with a follow-up recall.

A separate internal signal, `crowded_neighborhood`, is written to the damping log when at least 30 of the 50 pool candidates score within 5% of the best one (`_computeDensityNeighborhood` in `recall.js`). It is not returned to the caller.

## Forgetting operations

Of the operations below, `exclude` has an MCP tool today (`memory_exclude`), with `memory_rescind_policy` as its inverse and `memory_connectors_revoke` for a whole source. `replace`, `substitute` and `excise` are specified here and have no tool.

### exclude(recall_id, predicate)

The agent passes a server-issued `recall_id` (from a prior `memory_recall` within `RECALL_LOG_TTL_SECONDS`) plus the predicate body. The server snapshots `context_embedding` and `embedding_model_version` directly from the logged recall event — the agent never supplies a vector. This is the discipline that makes "the agent does not invent context_embedding" mechanical rather than aspirational: there is no field for a hand-crafted vector.

```
input: {
  recall_id,                # server resolves embedding + model_version from this
  predicate: {
    context_entities: [],   # agent-derived from the recall
    similarity_threshold,
    scope: "global" | {     # "global" requires a confirmation token; see mcp-surface.md
      agent_role,
      parties,
      time_range
    }
  }
}
```

Stored predicate (after server snapshot):

```
predicate: {
  context_embedding,            # snapshotted from recall_id's logged event
  embedding_model_version,      # tag from same event; supports drift detection
  context_entities: [],         # echoed from input
  similarity_threshold,
  scope
}
```

Recall-time check (a hard gate): drop a memory whose vector matches the captured `context_embedding` above the threshold (default 0.85, compared only in the same embedding dimension) **or** which shares any captured entity tag. Scope is not enforced yet: `memory_exclude` rejects `parties` and `time_range`, and a predicate with an `agent_role` scope gates everywhere.

Covers what was tombstone, contextual suppression, and "stop bringing up X."

### replace(old_id, new_event, scope)

Append `new_event` as a fact. Link `old_id` as superseded. Recall-time: when both could surface and scope matches, projection picks `new_event`. Outside scope, `old_id` may still surface ("where did you live in 2019" can legitimately return the old address even after a replace recording the move).

### substitute(target, content_transform)

Append a reframe event linking `target`. Recall projects the transformed content under provenance "reframed at time T from original". The original stays in the ledger; current recall surfaces the reframed version.

Distinct from `replace` because replace wins the projection cleanly between two facts. Substitute rewrites the content of one fact under audit.

### excise(target, scope)

Privileged. Mutates the ledger:

- Tombstone `target` in the memory ledger
- Propagate through derivation graph — derivatives are marked epistemically orphaned (configurable: drop, retain, or re-derive without the excised parent)
- If `scope` includes source: also mutate the source ledger
- May or may not emit a policy event — the *silent excise* class refuses to log the excision itself

This is the only operation that violates append-only. It needs its own audit channel that is itself privileged. See `open-problems.md` for the silent-excise paradox.

## Damping

Damping applies to follow-up recalls only. A call that passes earlier `recall_id`s in `recent_recall_ids` has every memory those recalls surfaced multiplied by 0.25 (`CAPS.RECALL_RECENT_SURFACED_DAMPING_FACTOR`) after scoring. It is damping, not paging: a memory reappears if it out-scores fresh candidates by a factor of four. Code: `mcp/lib/recall/recent-surfaced-damping.js`.

- The ids are resolved through the in-process recall log (24-hour TTL). Ids from another server process, or older than the TTL, damp nothing.
- A first recall is not damped. Nothing decays across turns on its own.
- The same call widens the pool by the number of memories already surfaced (cap 60), so damped items do not hold candidate slots.

Engagement does not change ranking today. The engagement hook, the damping log (`policy/damping-log.jsonl`) and the per-memory priors (engagement, damping coefficient, corroboration boost) are recorded and stamped on each recall event, but their score weights are 0.0 in `CAPS`. A calibrated weight overlay exists behind `MEMORY_SCORE_WEIGHTS_ENABLED` and is off by default. Measurements of damping on follow-up recalls are in `recall-rethink.md`.

## Discrimination

There is no mechanism that returns an empty brief when many memories crowd a neighbourhood. The brief always carries the top-scoring items; `density_flag: "crowded"` says they were hard to tell apart. The calling agent is the relevance judge: it reads the brief and the tail, and asks again with a follow-up recall when they miss.

## Activating the iMessage, Screen Time, git-log and GitHub connectors

Phase 2b covers four connector daemons: `imessage`, `screentime`, `git-log`, and `github-events`. Later connectors (Telegram, WhatsApp, mail, Slack, Codex CLI, Granola) are outside this procedure. Two require a macOS Full Disk Access (FDA) grant; two do not. All four launchd plists ship under `~/Library/LaunchAgents/com.user.memory-system.<source>-connector.plist` but are deliberately **not auto-loaded** — the operator activates each one only after confirming the per-source preconditions below.

| Source           | TCC grant required               | Other auth                                     | Storage ledger                          |
|------------------|----------------------------------|------------------------------------------------|-----------------------------------------|
| `imessage`       | FDA on the shared `node` binary  | None                                           | `storage/sources/imessage.jsonl`        |
| `screentime`     | FDA on the shared `node` binary  | None                                           | `storage/sources/screentime.jsonl`      |
| `git-log`        | None                             | None — `git` on PATH                           | `storage/sources/git-log.jsonl`         |
| `github-events`  | None                             | `gh auth status` must report a logged-in user  | `storage/sources/github-events.jsonl`   |

### One-time FDA grant (per Mac, shared by iMessage + ScreenTime)

The iMessage connector reads `~/Library/Messages/chat.db` and the ScreenTime connector reads `~/Library/Application Support/Knowledge/knowledgeC.db`. Both paths are under FDA protection on Ventura+. Both daemons use the same `node` binary as their launchd `ProgramArguments` first element, so a SINGLE FDA toggle covers both — you do not see two prompts.

1. Locate the node binary the launchd plists invoke. Both `~/Library/LaunchAgents/com.user.memory-system.imessage-connector.plist` and `com.user.memory-system.screentime-connector.plist` reference the same absolute path (for example `<checkout>/vendor/node/bin/node`). If that path changes, the grant must be reissued.
2. Open `System Settings → Privacy & Security → Full Disk Access`.
3. Click `+`, press `Cmd-Shift-G`, paste the node binary path, hit Return, select `node`, click Open.
4. Toggle the new `node` row ON. macOS will not prompt you again for FDA on this binary until the binary path changes or you toggle it off.

### Activating the connectors

After the FDA toggle (if applicable), load the launchd jobs in any order:

```
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.user.memory-system.imessage-connector.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.user.memory-system.screentime-connector.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.user.memory-system.git-log-connector.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.user.memory-system.github-events-connector.plist
```

Verify with `launchctl list | grep memory-system` — all four jobs should appear.

### Verifying capture after startup

For iMessage and Screen Time, call `memory_connectors_list` and inspect the on-demand runner status. A healthy idle runner has its native watchers attached. It reconciles once at startup and wakes on changes to the SQLite database or its WAL. Screen Time also observes Focus state. A quiet database can leave the cursor and last append time unchanged indefinitely. Check the source ledger and cursor separately when verifying delivery.

Git and remote GitHub have independent launch configurations. Inspect their installed jobs to determine scheduling. Remote GitHub push setup is deferred and its scheduled activity capture remains in service.

### Kill switch — revoking one connector

Two-step revoke. Both steps are required: the launchctl bootout stops new ingestion, the MCP `memory_connectors_revoke` call writes the policy marker that the recall layer's transitive-orphan BFS reads.

1. `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.user.memory-system.<source>-connector.plist`
2. Call the `memory_connectors_revoke` MCP tool with `{source: "<imessage|screentime|git-log|github-events>"}` (`source` is the only required argument; the schema rejects unknown keys such as `reason`). This appends a `kind:"policy"` `policy_kind:"connector_revoke"` row to `ledgers/memory.jsonl` with `target_source: <source>`. The recall layer treats every memory whose `source_refs[].source` matches as a transitive-orphan seed (see `kb/transitive-orphan-design.md`).

The `connectors/<source>/state.json` cursor is **preserved** across revoke — re-activating the connector later resumes from the last-known watermark rather than re-ingesting the historical tail. To deliberately drop the cursor, `rm connectors/<source>/state.json` AFTER step 1 and BEFORE the next bootstrap.

### Kill switch — revoking FDA entirely (both Apple-native sources)

Toggle the node binary off in System Settings → Privacy & Security → Full Disk Access. Reads that require this permission can fail on startup or a subsequent database event. After restoring the grant, restart the affected LaunchAgent so its startup reconciliation resumes from the saved cursor. Verify the runner response and the next eligible append.

### Troubleshooting matrix

| Symptom                                                       | Likely cause                                        | Check                                                                                       | Fix                                                                                                 |
|---------------------------------------------------------------|-----------------------------------------------------|----------------------------------------------------------------------------------------------|-----------------------------------------------------------------------------------------------------|
| `imessage` or `screentime` `status=degraded`, repeated errors | TCC grant missing or revoked                        | `sqlite3 ~/Library/Messages/chat.db ".tables"` from the same node binary — `unable to open` means FDA is off | Re-add the node binary in `System Settings → Privacy & Security → Full Disk Access`                |
| iMessage reports `sqlite_locked` | SQLite contention | Check runner backoff and the latest reconciliation result | Allow the pending retry to run. If contention persists, inspect the process holding the database. |
| `github-events` `status=degraded`, error kind `gh_auth_failed`| `gh` token expired or revoked                       | `gh auth status`                                                                            | `gh auth login` then `launchctl kickstart -k gui/$(id -u)/com.user.memory-system.github-events-connector` |
| `github-events` reports `rate_limited` | GitHub API rate limit reached | Check the remaining request quota and reset time with `gh api rate_limit`. | Allow the quota to reset. The remote capture job runs daily at 04:17 local time via launchd’s `StartCalendarInterval`. |
| `git-log` `status=degraded`, error kind `repo_not_found`      | A configured repo root was moved or deleted         | `cat connectors/git-log/state.json | jq .configured_roots`                                  | Edit the root list, then `launchctl kickstart -k gui/$(id -u)/com.user.memory-system.git-log-connector` |
| Cursor age grows while input is quiet | No new eligible rows, or runner unavailable | Check the on-demand runner outcome for event-driven connectors | Investigate an unreachable or degraded watcher. A healthy idle watcher needs no restart. |
| No connector state appears | The connector has yet to complete its initial reconciliation | Inspect the loaded LaunchAgent and its stderr | Resolve any startup error and verify on-demand runner readiness. |
| iMessage row stamped `decode_error: true` in `raw_content`    | `attributedBody` NSKeyedArchiver blob layout drift   | Inspect the row's `raw_content.attributedBody_b64` (when logged at debug level)             | File a bug — the salience layer still surfaces "user received a message we couldn't decode" without leaking content |

The single-source-of-truth for `error_count`, `error_rate`, and `last_error_kind` is `connectors/<source>/state.json`; the `memory_connectors_list` MCP tool projects the derived `{status, last_appended_ts, last_cursor_advance_ts}` view but deliberately does NOT leak the source-native cursor field or per-kind error counts.
