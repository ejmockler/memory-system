# Architecture

Eight layers, bottom up. Each writes to the next; recall reads across.

## 1. Source ledgers

Per-app append-only JSONL files, one per source:

```
storage/sources/telegram.jsonl
storage/sources/whatsapp.jsonl
storage/sources/mail.jsonl
storage/sources/chat-claude-code.jsonl
```

Schema per event:

```
{
  id,
  ts,
  source,
  source_msg_id,
  parties: [],
  raw_content,
  attachments: [],
  source_policy: {
    deletion_semantics: "tombstone_only" | "full_excise" | "follows_upstream",
    consent_basis: "first_party" | "third_party_inferred" | "third_party_explicit"
  },
  checksum: "<blake2b512 truncated to 16 bytes, lowercase hex (32 hex chars), of the canonical_json of all fields ABOVE (excluding `checksum` itself); see mcp-surface.md § Consumed-nonce store for the discipline rationale>"
}
```

Connectors run as background daemons, one process per source. Untransformed at this layer; the raw stream is preserved indefinitely (subject to `source_policy`). The connector contract, per-source mechanisms, liveness timescales, and failure modes are specified in `ingestion.md`.

The `checksum` field enables the corrupt-tail-truncation discipline (`ingestion.md § Failure modes`) — on startup or after a crash, the connector (and the watermark daemon for chat ledgers) scans backwards from EOF, verifies each line's checksum, and truncates at the first mismatch. Without the field, the discipline is unimplementable; with it, the discipline is mechanical. Checksum is computed BEFORE the row is written (so the writer can verify its own write before committing the lock release) and is part of the byte-equality identity of the row (a checksum mismatch on re-verify is a corrupt-row signal, not a "different but valid" row signal).

## 2. Sensitive-material gate

At ingestion, regex + small classifier filter credentials, tokens, identifiers, and content flagged by source_policy. Quarantined material does not promote. The quarantine action itself is logged.

## 3. Salience filter (promotion)

Decides which raw events become memory events. Conservative default — most do not promote. Inputs: event content, source, parties, recency of related memories, explicit "remember this" signals from the user.

Tuned against the replay set (see `build-plan.md`).

**This is the actual product.** Everything else is plumbing.

## 4. Memory ledger

Single append-only stream: `ledgers/memory.jsonl`. Mixed kinds:

- `fact` — promoted from a source
- `policy` — `exclude` / `replace` / `substitute` / `corroboration` / `rescind` operations
- `recall` — logged retrieval (carries the query embedding for predicate snapshotting). The recall handler writes these to `ledgers/recall.jsonl`, not to `memory.jsonl`.
- `reconstructed` — agent-emitted recall-time summarization (may diverge from source)

Common shape (every entry):

```
{
  id,                       # unique ledger event id
  ts,                       # server-stamped
  kind: "fact" | "policy" | "recall" | "reconstructed",
  provenance: {
    agent_id,
    conversation_id,
    confidence
  }
}
```

Per-kind extensions:

```
fact:
  content                   # the distilled fact
  source_refs: [ { source, source_msg_id, via, corroboration_event_id, consent_basis } ]
                            # consent_basis forwarded from source_policy.consent_basis
                            # at promotion time (mcp-surface.md § memory_distill_promote_fact
                            # handler step 3e); enables downstream salience-weighting
                            # (recall ranking damping, retention cap, no-verbatim-quoting
                            # for third_party_inferred) without re-walking the source ledger
  derived_from: [ id, ... ]
  features: {
    embedding,              # the fact's own embedding; null on most rows — vectors live in indices/<version>/ (§ 5)
    embedding_model_version,
    entities: [],
    time_anchors: [],
    valence
  }
  superseded_by: id | null  # set when a replace-policy points here
  reframed_by: id | null    # set when a substitute-policy points here
  rescinded_at: null        # facts are not rescinded; this field is only on policy kinds

policy:
  policy_kind: "exclude" | "replace" | "substitute" | "corroboration" | "rescind"
  applied_at
  scope                     # for exclude/replace
  targets: [ id, ... ]      # which facts/policies this policy acts on
  payload                   # kind-specific (predicate body, new_event_id, content_transform, source_ref for corroboration, target policy_event_id for rescind)
  rescinded_at: ts | null   # filled by a memory_rescind_policy event targeting this

recall:
  query: {
    context_embedding,            # the recall's query vector (NOT a fact embedding)
    embedding_model_version,      # tag from the embedding model used
    surrounding_context_hash      # canonical hash of the surrounding_context for replay
  }
  surfaced: [ { memory_id, score, position } ]   # which memories the brief returned
  density_flag: "ok" | "crowded" | "sparse"
  truncated: boolean

reconstructed:
  content                   # agent-emitted summarization
  derived_from: [ id, ... ]
  features: { embedding, embedding_model_version, entities, time_anchors }
```

The `recall` kind's `query.context_embedding` is the canonical source `memory_exclude` reads when it server-snapshots a predicate's embedding from a `recall_id`. This field is distinct from `fact.features.embedding` and exists only on recall-kind events.

The `policy` kind's `corroboration` variant is the non-mutating dedupe path: when the salience filter detects that a new source event corroborates an already-promoted fact, it emits `{policy_kind: "corroboration", targets: [existing_memory_id], payload: {source_ref: <new>}}` instead of mutating the existing fact's `source_refs[]`. The projection joins the fact with all its corroboration events to compute the effective source set.

The `policy` kind's `rescind` variant deactivates another policy event. `targets: [policy_event_id]`. Emitted by `memory_rescind_policy`. Idempotent: a second rescind of an already-rescinded policy is a no-op (`was_active: false` on the return).

`excise` operations mutate the ledger (tombstone the entry, remove sensitive content where policy demands). Other ops are pure appends.

## 5. Index

Every index and cache is a projection of the memory ledger (some also join the source ledgers). None is authoritative. Any of them can be deleted and rebuilt.

### Search indexes — `indices/<embedding_model_version>/`

The active version is `qwen3-embedding-8b-fp16` (local Qwen3-Embedding-8B, 4096 dims; `CAPS.ACTIVE_EMBED_MODEL_VERSION`). Recall loads the active version only. `indices/gemini-embedding-001/` is the retired Gemini tree, last written 2026-08-17; nothing serves from it.

| Index | File | Built or refreshed by | Recall reads it |
|---|---|---|---|
| Dense index (HNSW over 4096-dim vectors) | `hnsw.bin`, `hnsw.bin.meta.json` | Full build: `scripts/reembed-local-4096.mjs --build-hnsw`. Kept current by the `reembed-drain` daemon and the promote path, through the index WAL. | Yes. Dense candidates, and the stored vector for `embedding_similarity`. |
| Keyword index (BM25, plus an entity posting list) | `bm25.json` | Adds through the index WAL. Full rebuild from the ledger by the watermark daemon's BM25 maintenance (`mcp/lib/recall/bm25-rebuild.js`) or `scripts/rebuild-bm25-index.mjs`. | Yes. Keyword candidates, and rare-word links on a follow-up recall. |
| Generation manifest | `index-manifest.json`, `index-digest-cache.json`, `hnsw.gen-N.bin*`, `bm25.gen-N.json` | Each save publishes one checksummed generation by a single rename and keeps one prior generation (`index-manifest.js`). | Yes. A member that fails its checksum is refused. |
| Index WAL | `index-wal.jsonl`, `index-wal.applied.json` | Appended by every index add; retired by a flush under a single-writer lease (`index-wal.js`). | Yes. The unapplied tail is folded in on load. |
| Vector sidecar | `vectors.f32` | Packed float32 store: a 64-byte header, then fixed 16,448-byte records (64-byte NUL-padded id, 4096 little-endian float32), append-only. Format owned by `mcp/lib/recall/vector-store.js`. Written by the re-embed scripts and the `reembed-drain` daemon. Input to an HNSW rebuild. Replaces the JSON-text `vectors.jsonl`; `mcp/scripts/migrate-vectors-to-packed.mjs` converts one, and readers refuse to start while only the old file exists. | No. |

`embeddings-sidecar.jsonl` and `pending-adds.jsonl.migrated-*` in the same directory are superseded artifacts. Nothing reads them.

Index loading and candidate search run in the resident query daemon (queryd, `mcp/daemon/queryd.js`, socket under `storage/queryd/`) when it is deployed, and in the MCP server process otherwise (`mcp/lib/recall/index-cache.js`).

### Ledger projections — `storage/` and `ledgers/`

| Index | File | Built or refreshed by | Recall reads it |
|---|---|---|---|
| Ledger offset index (memory id → byte offset) | `ledgers/memory.jsonl.offsets` | One ledger scan per process, then only the appended bytes. The sidecar is written off the recall path, or by `scripts/build-ledger-offset-sidecar.mjs`. | Yes. Candidate rows are read by seek. `memory_get` uses it too. |
| Hard-gate scan (excise and connector-revoke seeds, rescinds, memory ids by source, derivation edges) | `storage/hard-gates-scan.cache.json` | `mcp/lib/recall/hard-gates.js`: seeded from the cache, then folds appended ledger bytes; re-persisted after 16 MiB of new ledger. | Yes. Every recall. |
| Derivation graph (parent ↔ child edges, kind of each row) | `storage/derivation-graph.cache.json` | `mcp/lib/synthesis/derivation-graph.js`: same seed-and-fold discipline. | Yes. Orphaned-derivation gate and `derivation_chain`. |
| Thread index (thread key → time-ordered memory ids) | `storage/thread-index.cache.json` | `mcp/lib/recall/thread-index.js`: folds appended ledger bytes on load. Full rebuild, which joins the source ledgers: `scripts/rebuild-thread-index.mjs`. | Only on a follow-up recall, for thread neighbours. If it is unavailable the recall uses rare-word links alone. |
| Entity index (canonical entity id → memory ids) | `storage/entity-index.cache.json` | `mcp/lib/synthesis/entity-index.js`: rebuilt from the ledger when the cache does not match it. | Only as a fallback, when a recall has fewer than 5 candidates and the query has entities. Also read, without rebuilding, for relation groups (off). |
| Time index (time anchor → memory ids) | `storage/time-index.cache.json` | `mcp/lib/synthesis/time-index.js`: rebuilt from the ledger on first use. | Only as a fallback, when a recall has fewer than 5 candidates and the query resolves a time anchor. |
| Content index (normalised content hash → first memory id) | `storage/content-index.cache.json` | The watermark daemon, on every promote pass (`mcp/lib/synthesis/content-index.js`). | No. It is the promote-time duplicate gate. Recall collapses identical text itself. |
| Conversation index (memory id → conversation id and thread label, for rows promoted before the conversation stamp) | `storage/conversation-index.cache.json` | `scripts/build-conversation-index.mjs`, by hand. | No. Only the contextual BM25 and contextual re-embed builds read it, and both are off (`CONTEXTUAL_BM25_ENABLED`, `CONTEXTUAL_DENSE_ENABLED`). |
| Prior maps (engagement prior, feature-backfill overlay) | `storage/engagement-prior-agg.cache.json`, `storage/feature-backfill-map.cache.json` | Folded from the ledger by the recall process. | Yes, but the three prior weights are 0.0, so the engagement prior does not change ranking. |

State of the live system on 2026-12-02:

- `storage/conversation-index.cache.json` was last built 2026-06-22. It is stale, and nothing on the recall path reads it.
- There is no `storage/time-index.cache.json`. The time fallback has not built one. Its first use will scan the whole ledger.
- `storage/entity-index.cache.json` was last written 2026-06-22. The entity fallback will rebuild it from the ledger the next time it fires.

Active `exclude` predicates are not an index: they are stored in `policy/predicates.jsonl` and loaded into an in-process registry when the server starts (`mcp/lib/tools/exclude.js`).

Two more things the code keeps that are logs, not indexes: the recall log (`ledgers/recall.jsonl`, one event per recall, plus an in-process map with a 24-hour TTL that `recent_recall_ids` and `memory_exclude` resolve against) and the damping log (`policy/damping-log.jsonl`).

## 6. Recall service

`recall(surrounding_context) → brief`. How it works: `recall.md`. Short signature: `operations.md`. Wire contract: `mcp-surface.md` § `memory_recall`.

Logs each recall as a `recall` event in `ledgers/recall.jsonl` (`mcp/lib/recall-log.js`).

## 7. Policy operations

Narrow MCP surface for the agent:

- `exclude(recall_id, predicate, scope)`
- `replace(old_id, new_event, scope)`
- `substitute(target, content_transform)`
- `rescind_policy(policy_event_id)` — unified inverse for the apply-only verbs above
- `excise(target, scope)` — privileged, mutates the ledger

Of these, only `exclude` (as `memory_exclude`, scoped form) and `rescind_policy` (as `memory_rescind_policy`) are implemented today; the others are design. See `mcp-surface.md` § Current status.

The salience filter additionally emits `corroboration` policy events through `memory_distill_emit_policy` (planned, not implemented; see `mcp-surface.md` § Planned, not implemented) when a new source corroborates a previously promoted fact — this is the non-mutating alternative to in-place `source_refs[]` extension; agents do not emit corroboration directly.

Semantics and predicate language in `operations.md`. MCP surface in `mcp-surface.md`.

Of these, `exclude` and `rescind_policy` have MCP tools today (`memory_exclude`, `memory_rescind_policy`), and `memory_connectors_revoke` revokes a whole source. `replace`, `substitute` and `excise` are specified and have no tool.

## 8. Promotion path (row-by-row salience cascade)

Promotion is performed continuously by the watermark daemon over each per-source ledger, not at conversation end. Per-source cursors advance through `storage/sources/<src>.jsonl` row by row; each row is judged by the cascade defined in `kb/salience-design.md`:

- Stage-0 dispatch (per-source admission)
- Stage-1 score (cheap signals)
- Stage-2 embed + kNN (local Qwen3 embed, 4096 dims, against the existing fact set)
- Outcome: CORROBORATE / PROMOTE / EMBED_DEFERRED / DROP

PROMOTE calls `promoteSourceRow` directly (in-process); CORROBORATE emits a `policy.corroboration` event without mutating the existing fact; EMBED_DEFERRED parks the cursor for the next tick.

### Trigger sources

Source rows enter the cascade through two paths, both writing rows into `storage/sources/<src>.jsonl`:

- **`Stop` hook** (per-turn) — `stop-hook.sh` appends one combined-turn row to `chat-claude-code.jsonl`. Fastest path; runs while the turn is fresh.
- **Connector daemons** — per-source background processes append their own rows. The current list, with what each reads and needs, is in `docs/CONNECTORS.md`.

The watermark daemon observes the directory containing source ledgers. A source append wakes reconciliation for that source. Startup reconciles saved byte offsets and bounded continuations drain an observed backlog. Capture-only sources retain their ledger without entering the cascade. Ledger, queue and cursor changes also schedule derived work such as aggregation and lexical indexing. The separate Phase-1 conversational-distillation pipeline was retired in R32. See `kb/legacy-archive.md`.

`memory_distill_promote_fact` survives as a manual promote surface — useful for promoting auto-memory `pre_distilled` entries or for a manual recovery — and carries a daemon-signed confirmation token minted from `<data root>/policy/distillation-signing-key.json` (minting flow and verification path in `mcp-surface.md § Privilege levels → Daemon-signed token`). The watermark daemon itself does NOT mint or consume these tokens; the cascade's `promoteSourceRow` is an in-process call.

The watermark daemon's per-source cursors and last-processed byte offsets persist in `storage/watermark-state/<source>.json`; cascade events and recall/audit events stream to `~/memory-system/policy/policy-events-<YYYY-MM>.jsonl` (separate from the memory ledger — the policy log is operational audit, not memory state).

**Schema cross-links.** Cascade event payloads and the per-source watermark state shape are specified in:

- Per-source watermark state shape: `agent-integration.md § Watermark daemon`.
- Cascade outcomes and event ownership: `kb/salience-design.md` and `agent-integration.md § Token-event ownership table (AUTHORITATIVE)`.

This document references those sections; implementers MUST read the authoritative section, not this summary.

## Interface boundaries

How each boundary in the system is mediated. The protocol choice per boundary is a design commitment, not a default.

| Boundary | Protocol | Why |
|---|---|---|
| Agent ↔ memory system | MCP | Request/response inside a conversation lifetime; agent-initiated; bounded surface. Matches MCP's home territory. |
| Pipeline stage ↔ pipeline stage | Filesystem + local process | No agent in the loop. Files on disk; processes tailing them. |
| Connector ↔ external source | Native protocol or local store (MTProto, SQLite databases, Apple Mail's local message store, etc.) | Source-initiated push; long-running stateful sessions; 24/7 lifecycle. MCP's shape inverts these. |

### MCP-mediated surfaces (agent boundary)

- `recall(surrounding_context) → brief`
- `exclude(predicate, scope)`, `replace(old_id, new_event, scope)`, `substitute(target, content_transform)`, `excise(target, scope)`
- Distillation: reads transcripts, emits promotion and policy events
- Control plane: list connectors, pause ingestion, inspect quarantine, approve entries

### Not MCP-mediated

- Source ledger writes (connectors, directly)
- Sensitive-material gate (filesystem reader, writes to quarantine ledger)
- Salience filter (filesystem reader, writes to memory ledger)
- Index rebuilds (background process)
- Consumed-nonce store (`~/memory-system/policy/consumed-nonces.jsonl`) — verifier-internal single-use enforcement; no agent or hook reaches it directly
- Policy-events audit log (`~/memory-system/policy/policy-events-<YYYY-MM>.jsonl`) — operational timeline for token mint/consume/reject and watermark-daemon cascade events

### Hosted-MCP privacy regression

Hosted MCP servers — for example Anthropic-hosted Gmail / Calendar / Drive integrations — route raw content through a third-party service. Using one of these as an ingestion path would invert the local-first commitment in `thesis.md`. The whole point of local source ledgers is that raw content stays on your machine until you decide what to do with it. **Hosted MCPs are out of scope as connectors for this system.**

### Hybrid pattern (local MCP under connector)

Where a locally-running MCP server cleanly implements a protocol you would otherwise hand-roll, it can sit *underneath* a connector daemon as a protocol library. The connector remains the architectural unit — it still maintains the cursor, writes to the source ledger, attaches `source_policy`, decides `consent_basis`, handles backfill throttling. The local MCP just provides the wire protocol.

Acceptable when: MCP runs locally, supports streaming or acceptable polling latency, stable enough to honor the connector contract.

Not acceptable when: MCP is remote, polling-only with seconds-of-latency requirements, or unstable enough to put the contract at risk.

See `agent-integration.md` for the per-runtime mechanics of the agent boundary — hook patterns, watermark fallback, per-runtime chat ledgers, and the bridge to Claude Code's existing auto-memory.

### acquireExclusiveLockFile (canonical lock discipline)

Three modules in this codebase guard a shared on-disk resource with an exclusive file lock: the consumed-nonce store (`mcp/lib/nonce-store.js` against `consumed-nonces.lock`), the policy-events audit log (`mcp/lib/policy-events.js` against `policy-events.lock`), and the watermark daemon's single-writer lock (`daemons/watermark.js` against `<data root>/policy/distillation-state.lock`, a legacy name kept for compatibility). Without a single normative pattern, each module reinvents a slightly different recipe and the differences become race-condition gradients. The pattern is named **acquireExclusiveLockFile** and every implementation MUST follow it byte-for-byte:

1. **Sidecar file as the lock.** `<resource>.lock` lives in the same directory as the resource. File presence IS the lock. Body is `JSON.stringify({pid: process.pid, heartbeat_ts: <ISO-8601>})` for diagnostics. Mode `0600`.
2. **Atomic create.** Open with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`. The atomic create + refuse-symlink combination is what makes acquisition single-winner across processes. `O_EXCL` returning `EEXIST` is the "someone else holds the lock" signal; `EEXIST` is the ONLY error that triggers retry-with-backoff. Any other errno propagates.
3. **Post-open `nlink === 1` check.** Immediately `fstat(fd)` and assert `st.nlink === 1`. This defeats a swap-during-acquire pathology where another process unlinks-and-recreates the lock file between our open and our write — our fd would still write to a now-orphaned inode while a competing winner held the new one.
4. **Heartbeat for long holds.** If the critical section is bounded sub-millisecond (typical: nonce-store check-and-append, policy-events single-line append) the heartbeat is optional. For longer holds (watermark daemon's full state-rewrite) the holder MUST `utimesSync` the lock every `STALE_LOCK_RECOVERY_SECONDS / 2` while holding it.
5. **Stale reclaim.** On acquisition failure, check the lock file's mtime. If `(now_ms - mtimeMs) > STALE_LOCK_RECOVERY_SECONDS * 1000` AND (best-effort) the recorded PID is non-live (`process.kill(pid, 0)` → `ESRCH`), `unlinkSync` the sidecar and retry. The PID check is best-effort because cross-host scenarios (NFS, container restart) can have live PIDs in a different process namespace; mtime is the load-bearing predicate.
6. **Bounded retry.** Cap retries at `STALE_LOCK_RECOVERY_SECONDS` wall-clock. Beyond that, throw — the caller surfaces via `memory_health.health_notes` rather than hanging the request.
7. **Release on close.** Release MUST `closeSync` then `unlinkSync` the sidecar. Closing without unlinking would leave a stale lock; unlinking without closing leaks the fd (harmless but noisy under load). Wrap the body in `try { ... } finally { releaseLock(fd); }` and tolerate `ENOENT` on the unlink (another process's stale-reclaim may have already removed it).

Caps are shared: `STALE_LOCK_RECOVERY_SECONDS = 60` (the timeout AND the stale threshold) and the 25ms backoff between retry attempts. Both live in `mcp/lib/validation.js § CAPS`.

Reference implementation: `mcp/lib/nonce-store.js → acquireLock / reclaimStaleLockIfDead / releaseLock`. `policy-events.js` and the watermark daemon implement the same three functions with identical semantics. New modules MUST link to this section in their header comment and MUST NOT invent variant rules (e.g. retry-forever, `O_TRUNC` lock body, omitted `O_NOFOLLOW`).

**Sanctioned deviations (index-WAL flush lease, `mcp/lib/recall/index-wal.js`).** Two documented deviations, both scoped to the `index-wal.lock` flush lease only (the append micro-lock stays fully canonical):

1. *Non-blocking acquire.* `acquireFlushLease` is a try-acquire: contention returns `null` and the caller skips the flush instead of retry-with-backoff (step 6). Safe because the WAL retains every record — a skipped flush defers persistence, never loses data.
2. *Single heartbeat before a long save.* Step 4 mandates a heartbeat every `STALE_LOCK_RECOVERY_SECONDS / 2` during long holds; `_flushPendingSaves` (`index-cache.js`) heartbeats exactly once immediately before `saveIndices`. A periodic timer cannot close the gap: `saveIndices` is fully synchronous, so nothing fires on the blocked event loop while it runs, and its internals are contractually unchanged. Example measurement (2026-07-14, one development machine): saving an `hnsw.bin` of about 1.9 GB took ~0.83 s wall for the dominant write+fsync+rename, ~70x inside the 60 s ttl; at that install's index growth (~30 MB/day) the margin is decades. Your index size and timings will differ. The gap is additionally only *latent* single-host: stale reclaim requires mtime age > ttl AND a dead pid (step 5), and the flushing process is alive mid-save, so its lease cannot be reclaimed under it. Cross-host the pid check is best-effort and mtime is the load-bearing predicate — if the per-version index trees ever move to shared storage, this deviation MUST be closed by threading heartbeats into the save itself.
