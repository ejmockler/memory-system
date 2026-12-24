# Ingestion

How raw events from connected sources reach the memory ledger. The KB principles — provenance, source policy, append-only, mediated writes — bind tightly to this layer because the connectors are the highest-privilege components in the system. They hold credentials and see all raw content.

Status 2026-12-02: checked against the code. § Live sources is the list of what runs. Parts of the original design that were never built are marked "Not built" where they appear.

## Pipeline (canonical order)

```
external app
    → connector (daemon, per source)
        → source ledger (append-only JSONL)
            → sensitive-material gate
                → salience filter
                    → memory ledger
                        ↑
                    recall, policy ops
```

Each arrow is async. Each stage is the only writer of its output. No stage decides what the next stage cares about. The connector does not classify salience; the gate does not promote; the salience filter does not authenticate.

In the code the two middle stages are one process. The watermark daemon (`daemons/watermark.js`) reads each `storage/sources/<source>.jsonl` past a per-source cursor (`storage/watermark-state/<source>.json`) and runs the cascade in `mcp/lib/ingest/salience.js`: Stage-0 per-source hard drops and OTP redaction (dropped rows are kept recoverable under `storage/quarantine/`), component scoring, then embed + nearest-neighbour check. The outcome is drop, corroborate an existing memory, or promote a new fact row to `ledgers/memory.jsonl`. Embedding is done by the local embed server (`local-embedder/embed_server.py`, Qwen3-Embedding-8B, 4096 dims). No hosted model is called during ingestion. Each promoted row is stamped with a conversation id of the form `daemon:thread:<bucket>:day:<date>` (`mcp/lib/synthesis/conversation-stamp.js`); recall derives thread keys from it (`mcp/lib/recall/thread-index.js`). Mail rows carry no thread key and are threaded from the mail headers in the source ledger.

## Live sources

Live means: code present, a launchd job installed and loaded (or a registered hook), checked 2026-12-02. All launchd labels are `com.user.memory-system.<name>`. Templates are in `daemons/`; `scripts/install-event-ingestion.mjs` installs them.

| Source | How it is captured | Status |
|---|---|---|
| `chat-claude-code` | Claude Code `Stop` hook (`hooks/stop-hook.sh`) appends one row per turn | Live |
| `codex-cli` | `mcp/lib/connectors/codex-cli.js` tails `~/.codex/sessions/**/rollout-*.jsonl` (job `codex-cli-connector`) | Live |
| `imessage` | `mcp/lib/connectors/imessage.js` reads `~/Library/Messages/chat.db` read-only on file change (job `imessage-connector`, needs Full Disk Access) | Live |
| `whatsapp` | `mcp/lib/connectors/whatsapp.js` reads WhatsApp Desktop's local `ChatStorage.sqlite` read-only (job `whatsapp-connector`, Full Disk Access). No network protocol client | Live |
| `whatsapp` voice notes | Same connector. 1:1 voice notes are transcribed on-device (`whatsapp-voice.js` → `scripts/stt/stt_batch.py`, mlx-whisper) and the transcript is written into the voice row, or appended as a separate `voice_transcript` row when the audio file arrives after the message row was written. Group and broadcast audio is never transcribed. Kill switch `WHATSAPP_VOICE_STT=0`; `whatsapp.js --backfill-voice` covers older rows | Live |
| `telegram` | Two jobs. `telegram` runs the Telethon subscriber (`mcp/lib/connectors/telegram/telegram_tail.py`) that writes a staging file; `telegram-connector` (`telegram.js`) drains it into the source ledger. See `connectors-phase2c.md` | Live |
| `slack` | `mcp/lib/connectors/slack-cache.js --watch` decodes Slack Desktop's local IndexedDB cache (job `slack-connector`). No Slack API call. See `slack-desktop-cache.md` | Live |
| `mail` | `mcp/lib/connectors/mail.js` reads Apple Mail's Envelope Index and `.emlx` files read-only (job `mail-connector`, Full Disk Access). No IMAP | Live |
| `screentime` | `daemons/screentime-connector.js` reads `knowledgeC.db` plus Focus assertions (job `screentime-connector`, Full Disk Access) | Live |
| `git-log` | `mcp/lib/connectors/git-log-local.js` watches local repositories through a native file-event helper (job `git-log-connector`) | Live |
| `github-events` | `mcp/lib/connectors/github-events.js --once` polls `gh api /users/<self>/events` once a day at 04:17 (job `github-events-connector`; installed plist only, no template in `daemons/`) | Live, daily |
| Granola meetings | `daemons/granola-connector.mjs` watches the Granola app profile, decrypts its local cache and fetches transcripts with the app's own access token (job `granola-connector`). Writes `storage/granola/meetings.sqlite`, not a source ledger. Read through the `memory_granola` tool, not `memory_recall` | Live, separate store |
| Slack Web API | `mcp/lib/connectors/slack.js`, manual `--check` / `--once` only | Not scheduled |
| Calendar, zsh history, browser history, Notes, Photos | — | Not built |

Each connector is its own process. Reasons for isolation: credential blast radius differs per source; one crash must not stall the others. The original design named network protocol clients for WhatsApp (whatsmeow / Baileys) and email (IMAP IDLE / Gmail API). Neither was built; both sources are read from the local app's own store.

### Agent-runtime sources

Agentic CLIs the user runs and SDKs write per-session JSONL logs under `$HOME`. These are tailed by file-watch connectors (no protocol, no auth) and produce normalized `{user_text, assistant_text}` turn pairs.

| Source | Default path | Pairing | Classifier default |
|---|---|---|---|
| codex-cli | `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ISO>-<uuid>.jsonl` | Pair `response_item` rows by walking `role:"user"` → next `role:"assistant"`; `source_msg_id = codex:<session_uuid>:<turn_index>`. Developer-role rows go to `raw_content.system_prompt_hash` only. | `first_party` |

The codex-cli connector is launchd-managed (`com.user.memory-system.codex-cli-connector`), no FDA, capture-only (no embedding at connector tier — Stage-0 + cascade run downstream). Operator can override `consent_basis` via env var when tailing a shared session. (R28.1 scope correction retired two other agent-runtime connectors so the operator focuses on Claude Code + Codex only; see `kb/legacy-archive.md § R28.1` for the retired source names. Claude Code turns land in `storage/sources/chat-claude-code.jsonl` via the `Stop` hook, not via an agent-runtime connector; see `agent-integration.md` § Hook bridge.)

## Three timescales of up-to-date

**Live (seconds).** A native file-change notification on the local store (or the Telegram subscription) wakes the connector; there is no polling timer when a source is quiet. New message → source ledger within seconds → gate → salience → memory ledger. Next recall sees it. `github-events` is the exception: it runs once a day. Operating detail: `event-driven-ingestion.md`.

**Catch-up (minutes–hours).** Daemon restart or transient outage. Pulls from cursor (last-ingested `source_msg_id` or timestamp per chat/folder), rate-limited, in-order. Live tail resumes when caught up.

**Backfill (hours–days).** First-connection historical pull. Years of history. Paginated, throttled (Gmail: ~50 reads/sec under quota; Telegram: respect FLOOD_WAIT). Runs in background; does not block live ingestion of *new* messages from the same source. Backfill events carry `backfill: true`; the salience filter applies a stricter promotion threshold to historical content so we do not promote a million ten-year-old messages on day one.

Not built: no connector sets `backfill: true` and the cascade has no stricter threshold for historical rows. Local-store connectors start from what the app's database or cache holds. Telegram has no history backfill; on each new connection it re-reads direct-message dialogs that changed while the subscriber was away (`connectors-phase2c.md`).

## Connector contract

Each connector does exactly six things:

1. **Authenticate** and maintain its session.
2. **Maintain a cursor** per chat/folder (last-ingested `source_msg_id` or timestamp).
3. **Append to its source ledger** at `storage/sources/<source>.jsonl` with idempotent writes keyed by `source_msg_id`. Multiple ingestion attempts of the same message converge.
4. **Attach source_policy** per event:
   ```
   { deletion_semantics, consent_basis }
   ```
5. **Emit edit and delete from source as new source-ledger events** (`message_edited`, `message_deleted`) — never mutate prior entries. Source ledger is append-only at this layer too. Not built as specified: no connector emits these two event kinds. Telegram and Slack append a new row for each edit of a message. iMessage, WhatsApp and Mail do not capture edits. No connector records an upstream delete as an event (Slack keeps confirmed deletions in an exclusion file, `event-driven-ingestion.md`).
6. **Expose a health endpoint** for the supervisor. In the code: `ConnectorBase.reportHealth()` over `connectors/<source>/state.json` (shown by `memory_connectors_list`) and the resident-runner probe in `mcp/lib/connectors/event-health.js` (shown by `memory_health`).

The shared implementation of points 2, 3, 4 and 6 is `ConnectorBase` in `mcp/lib/connectors/index.js` (`agent-integration.md` § Connectors).

What the connector deliberately does *not* do: classify salience, detect sensitive material, deduplicate across sources, render content. Those concerns belong to downstream stages.

**Local MCP as protocol library.** A locally-running MCP that wraps a source's protocol cleanly (e.g., a local Telegram MCP, a local IMAP MCP) may sit underneath a connector as a protocol library. The connector remains the architectural unit and continues to satisfy the six-point contract above; it delegates wire-level operations to the local MCP. Hosted MCPs (e.g., claude.ai-hosted Gmail) are out of scope — they route raw content through a third party, inverting the local-first commitment. See `architecture.md` § Interface boundaries.

## State and credentials

- Per-source connector state at `connectors/<source>/state.json`: cursors, session metadata, last-ingested timestamps. Distinct from any of the ledgers; this is operational state, not memory.
- Credentials are never in source ledgers or memory ledgers. Most live connectors hold none: they read a local app store under a Full Disk Access grant. The exceptions are owner-only (mode 0600) files, not keychain items: the Telegram session and API settings under `~/.config/memory-system/`, and the Granola data key under `policy/`. `github-events` uses the `gh` CLI's own login.
- Not built: the `auth_pending` quarantine. A connector that cannot read its source records an error on its cursor and reports `degraded` or `stale` health.

## Source policy as the deletion contract

`source_policy.deletion_semantics`, declared at ingest, binds the system at excise time. When the user excises memory M, the system walks `source_refs[]` and applies each referenced source's policy:

- `tombstone_only` → source ledger entry marked tombstoned-from-re-promotion; remains on disk
- `full_excise` → source ledger entry deleted; quarantine entries deleted; cached attachments deleted
- `follows_upstream` → defer to whether the source app itself reports a delete

This is the only path by which the append-only source ledger is mutated. It requires the privileged excise channel (see `operations.md`).

In the code: every source-ledger connector stamps `full_excise`; `tombstone_only` and `follows_upstream` are unused. Granola stamps `source_bound`. There is no `memory_excise` tool on the MCP server. The per-source kill switch is `memory_connectors_revoke`, which appends a `connector_revoke` policy row and can delete the source ledger file.

## Edit and delete from source as policy-event triggers

Upstream edits and deletes are events, not mutations. The policy-event half of this section is design, not built: connectors capture edits only as described under Connector contract point 5, and `memory_distill_emit_policy` is not a registered tool. Pipeline:

1. Source app reports edit/delete.
2. Connector appends `message_edited` or `message_deleted` to source ledger, referencing original `source_msg_id`. The source-ledger row is append-only; nothing prior is mutated.
3. Salience filter sees the edit/delete event and checks whether the original source event was previously promoted.
4. If yes, the response depends on which:
   - **Edit** — if the change is substantive, the cascade tick observing the edit event would emit `memory_distill_emit_policy` with `kind: "substitute"` (planned, not implemented). The derived memory's content updates under reframe provenance.
   - **Delete** — *no* policy event is emitted. The derived memory remains alive; its provenance points at a source-ledger entry now flagged as tombstoned. The upstream party deleted *their copy*; the user's *memory of having read it* is a separate fact that only the user gets to forget — explicitly, via `memory_excise`.

The "delete → exclude" path was considered and rejected — it would have required the cascade to synthesize a predicate against the deleted source, which means hand-crafting an `embedding` without a live `recall_id`. That reopens exactly the attack surface the agent-side `memory_exclude` spec is rewritten to close. The integrity guarantee survives only if the cascade has no exclude path; see `mcp-surface.md` § memory_distill_emit_policy.

The original promoted memory and the source's edit/delete history both stay in their respective ledgers under audit. Upstream activity informs but does not silently destroy.

## Cross-source dedupe at salience

Connectors never coordinate. If the same fact appears in Telegram and email, both raw events land in their respective source ledgers. The salience filter at promotion-time queries the memory ledger for near-duplicates:

- **Found, high confidence** — emit a `corroboration` policy event linking the new source ref to the existing memory id. The projection joins via that policy event; the prior memory row is *not* mutated. Append-only stays inviolate.
- **Found, ambiguous** — promote separately but link via `derived_from[]` so the derivation graph can surface the relationship later.
- **Not found** — promote normally.

A memory's effective `source_refs[]` grows over time via accumulated corroboration events, computed by joining the original promotion event with every subsequent corroboration. The growing list lives in the projection / index, never as in-place mutation of the original row. Excise walks the full corroboration set and applies each referenced source's deletion policy.

## Consent-aware promotion

Source policy shapes promotion, not just deletion. The salience filter applies caps and surface restrictions based on `consent_basis`:

- `first_party` — full promotion eligible
- `second_party_dm` — 1:1 direct message where the non-operator party is a single identifiable person who has not given explicit consent to memory ingestion, but where the channel itself is unambiguously bilateral (no third audience). Sits between `first_party` (operator authored) and `third_party_inferred` (group / broadcast where multiple non-consenting parties exist). Retention parity with `first_party`; verbatim quoting suppressed by default in promoted memories (subject to recall-time policy override); identifiable for excise / notification flows so the user can honor a counterparty deletion request cleanly. Default ranking dampener: none (parity with `first_party`) — the verbatim-quoting suppression carries the consent posture instead of a ranking dampener. Contrast with `third_party_inferred`'s 0.6 dampener (see `kb/connectors-survey.md § Consent taxonomy extensions`).
- `third_party_inferred` — promote with reduced recall ranking weight (0.6 dampener); never quote verbatim in recall briefs; default retention cap (configurable) unless the user explicitly pins. The 0.6 dampener exists in the code but is neutralised in the deployed recall configuration (`recall.md` § Score).
- `third_party_explicit` — promote normally but tag for "this party has agreed to be remembered"
- `public_observation` — used by the Telegram connector for broadcast channels and by Slack for other people's messages in public channels.
- `operator_authorized` — used only by the Granola connector for its separate store.

OPTIONAL refinement (deferred — introduce only if ranking shows authored content drowning in behavioral traces; see `kb/connectors-survey.md § Consent taxonomy extensions`):

- `first_party_behavioral` — same consent posture as `first_party` (the user is the sole subject) but lets ranking and rendering distinguish "I wrote this" from "this is a trace of what I did." Used for Screen Time `ZOBJECT` rows, zsh `extended_history` entries, Safari / Chromium visit rows, and similar passive behavioral signals. Not load-bearing — connectors can emit plain `first_party` if the taxonomy is kept three-valued.

Source -> consent classification examples:

**Outbound (authored by the user) → always `first_party` regardless of audience.** The "authorship trumps audience" rule is committed. Content the user authored is `first_party` even when the channel has multiple non-consenting recipients; the channel context lives in `parties[]` / `room_id` / `participants[]` as provenance, not in the consent class. Rationale: `consent_basis` classifies the AUTHOR/CHANNEL's consent to ingest; surfacing-time decisions about whose-name-to-mention are a separate rendering concern handled by the recall layer. Implication: the user's group-chat messages get the full `first_party` dampener (1.0) and rank as engineered features intend.

- iMessage outbound in any thread (`is_from_me=1`) → `first_party`
- iMessage 1:1 thread (`is_from_me=0`, chat participant count == 2, `cache_roomnames IS NULL`) → `second_party_dm`
- Telegram outbound (Saved Messages OR any peer) → `first_party`
- Telegram 1:1 DM, either direction → `first_party` (as coded in `telegram.js`; it does not use `second_party_dm`)
- Telegram broadcast channel → `public_observation`
- WhatsApp outbound (`ZISFROMME=1`) → `first_party`
- WhatsApp DM (`ZTOJID` matching `s.whatsapp.net`, `ZISFROMME=0`) → `second_party_dm`
- Slack outbound (`user == authed_user`) → `first_party`
- Slack IM, either direction → `first_party` (as coded; it does not use `second_party_dm`)
- Slack public channel, other author → `public_observation`
- Mail.app sent (operator address in `From`) → `first_party`
- Mail.app message with single non-user `To` and empty `Cc` → `second_party_dm`
- Telegram group/supergroup INBOUND, WhatsApp group `@g.us` INBOUND, Slack private channel / `mpim` INBOUND, Mail.app multi-recipient INBOUND → `third_party_inferred`

The connector records the `consent_basis` it could infer at ingest time (each connector's `sourcePolicyForRow` classifier). The salience filter and recall act on it.

**`consent_basis` is about consent to ingestion, not about authorship.** A user consenting to a chat ledger being ingested makes the entire ledger `first_party`, even though each event also records its speaker (user or assistant) separately in `parties[]`. How to weight assistant turns vs. user turns in recall is a separate concern handled by the recall function's scoring (`operations.md` § Scoring), not by `consent_basis`. This is why design-of-the-system transcripts (`agent-integration.md` § Transcript backfill) are `first_party` despite mixing user and assistant turns — the user consents to the whole conversation being remembered; the speaker dimension is provenance, captured separately.

## Failure modes

- **Connector dies** — supervisor restarts; cursor recovers; catch-up runs.
- **Source API outage** — exponential backoff with jitter; surface a notification after configured threshold.
- **Auth revoked or expired** — applies to Telegram and Granola only. The connector reports unhealthy; there is no `auth_pending` quarantine.
- **Local store format change** — WhatsApp, Slack Desktop, Mail, Messages and Granola can change their on-disk format in an app update. The connector flags itself unhealthy; a code update is required. Other sources unaffected.
- **Disk write torn during append** — source ledger uses fsync per batch + checksum per line; corrupt tail detected and truncated on next start.
- **Cursor drift (connector loses state)** — rebuild cursor by querying the source for "messages since last `source_msg_id` we have on file." The source is the canonical state of itself; the connector is a mirror.

## Deliberately deferred

Not in scope at this layer until later phases force them:

- **Entity resolution across sources** — same person across phone, Telegram, email. Not implemented.
- **Multi-device sync of the connectors themselves** — multiple machines running parallel connectors. Single-machine for now.
- **Outbound** — writing back to the source app (scheduling replies, deleting upstream from the system). Read-only for now.
- **Voice / audio sources** — voice memos, recordings, calls. Two exceptions are live: WhatsApp 1:1 voice notes and Granola meeting transcripts (§ Live sources).
- **File-system sources not listed under § Live sources** — notes apps, docs, browser history. Possible later.

## Stage-0 drops (the quarantine store)

Rows a Stage-0 rule drops are not discarded. They are appended to
`storage/quarantine/<source>/<YYYY-MM-DD>.jsonl` with the rule that dropped
them (`mcp/lib/ingest/quarantine.js`). Measured 2026-12-02: 155,898 dropped
rows in 708 files, 421 MB. The large groups are noise filters doing their job:
git-log boilerplate and initial-commit variants (about 78,000), Codex tool-call
and scaffold blocks (about 35,000), mail marketing, junk-folder and auto-reply
(about 24,000), SMS one-time codes and promotions (about 12,000).

Two things to know. Retention is unbounded: the purge function exists and
nothing calls it, which is a recorded operator decision, not an oversight. And
no tool lists or restores these rows; a wrongly dropped row can only be found
by reading the files. The rule names in each row are the place to start if a
source seems to be missing memories.
