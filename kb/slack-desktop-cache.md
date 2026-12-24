# Slack desktop cache integration

The Slack LaunchAgent runs `mcp/lib/connectors/slack-cache.js --watch`. It reconciles the cache at startup and when macOS reports a relevant file change. Concurrent notifications share a pending read. Use `--once` for a manual reconciliation when needed. A Python helper reads a private temporary copy of Slack Desktop's
IndexedDB and projects current Redux message snapshots. It does not open Slack's
DB for writing, read cookies, extract tokens, or call Slack APIs.

This follows WhatsApp's local-source ingestion and Telegram's Python/Node split:
Python handles the desktop format; Node owns the canonical Slack source ledger,
Stage-0 filtering, consent policy, checksums, health, and cursor persistence.
The messaging adapter is registered alongside WhatsApp, Telegram, Mail and
Messages, making retained Slack rows available to the common attention pipeline.

## Paths and configuration

- Source: `~/Library/Application Support/Slack/IndexedDB`
- Ledger: `storage/sources/slack.jsonl`
- Cursor/health: `connectors/slack/state.json` (`cache_seen_ids`)
- Cascade cursor: `storage/watermark-state/slack.json`
- Agent template: `daemons/com.user.memory-system.slack-connector.plist`
- Optional overrides: `SLACK_CACHE_PROFILE`, `SLACK_CACHE_PYTHON`

The API connector in `slack.js` supports manual `--check` and `--once` operations. The cache and API writers acquire the same lock before reading the cursor or appending. After an interrupted append, the next writer uses the durable byte checkpoint and append journal to recover the ledger before advancing the cursor. Cache ingestion uses the same native IDs
as the API connector, and preserves its per-channel watermarks. Cache progress
uses message IDs, not timestamps: opening old history must not lose those rows.

## Installation

Use a Python 3.12 installation with functioning `venv`/`ensurepip`:

```sh
python3.12 -m venv .venv-slack
.venv-slack/bin/pip install -r mcp/lib/connectors/slack-cache/requirements.txt
vendor/node/bin/node mcp/lib/connectors/slack-cache.js --check
```

Select `com.user.memory-system.slack-connector` in the installer. It renders the host paths in the template, preserves private settings and removes inherited polling triggers. Review the plan, retain the previous configuration for rollback, then verify that the resident `--watch` process handles a cache change and settles when the cache is quiet. [Operating local event-driven ingestion](event-driven-ingestion.md)

## Cache format and limits

The pinned [CCL Chromium reader](https://github.com/cclgroupltd/ccl_chromium_reader/tree/ad37443541dd91dac3ac1fb2eecaeb8693f36815)
handles Chromium's Snappy/Blink/V8 serialization. Its forensic iterator includes
old versions, so the helper selects the highest LevelDB sequence for each key,
including tombstones, before decoding. It also adapts blob directory sharding
for this profile's large blob numbers. Decoder internals are pinned intentionally;
upgrading requires rechecking both behaviors.

Only current `reduxPersistence` snapshots are read. Other databases, session
credentials, drafts and arbitrary Redux state are excluded. Unknown channel
privacy is classified conservatively as private. A changing or unreadable copy
fails reconciliation without advancing the cursor. Only counts/error codes reach logs.

Coverage depends on what Slack Desktop has cached. Evicted or never-opened
conversations can be absent. An eligible text edit with a newer Slack edit
timestamp appends a revision linked to the original message. The attention
adapter uses the current revision. A message disappearing from the cache
does not establish that Slack deleted it. Attachment contents and reply-target
authorship remain outside coverage. Mentions retain the referenced Slack IDs.

The decoder checks each projected row against a 32 MiB UTF-8 limit. It skips
an oversized row, records the count in `cache_oversized_rows`, and continues
with valid neighbors. The skipped version remains eligible for a later read.
`--check` reports the count and exits nonzero when a snapshot contains such a
row. A corrupt or incomplete decoder stream invalidates the entire snapshot
before any ledger writes. The Chromium reader still materializes the underlying
Redux record, so the row limit does not cap total decoder memory.

At the default settings, reconciliation runs one pass at a time, with at least
60 seconds between starts and a cooldown of nine times the preceding pass
duration. Notifications arriving during a pass set one pending wake. A failed
pass can trigger up to three retries. After exhaustion, a new relevant event or
process startup can trigger recovery. A settled watcher has no scan timer.

## Finding a Slack message

When the caller knows a phrase came from Slack, pass the phrase as
`surrounding_context.current_query` to `memory_recall` and include this
optional field in the same call:

```json
{"retrieval_scope":{"sources":["slack"],"lexical_query":"words from the message"}}
```

Scoped recall ranks eligible candidates with matching source references.
Coverage is bounded. A message can corroborate a differently worded canonical
fact during promotion, so the fact's wording alone cannot establish what
someone wrote on Slack. Use the current Slack message for a quotation.
`memory_catchup` uses current revisions for its waiting-on-you view.
`memory_get` retrieves a historical memory by its exact ID.

## Validation

```sh
node --test mcp/test/slack-cache-connector.test.mjs mcp/test/slack-cache-events.test.mjs
.venv-slack/bin/python mcp/test/slack-cache-reader.test.py
node mcp/test/slack-connector.test.mjs
node mcp/test/messaging/slack-adapter.test.mjs
node --test mcp/test/messaging/n10-integration.test.mjs
```

Initial host validation: 11 snapshots, 480 cached messages; 352 appended,
128 Stage-0 drops, zero errors. Immediate replay appended zero rows. The
original installation completed its first cache reconciliation.

## Display names (added 2026-12-24)

Slack rows carry ids only: `user` (U…), `channel_id` (C…/D…), `workspace_id`
(T…). Until this date nothing turned them into names, so a recalled Slack
message had no author and no chat name, catchup reported the sender as
unnamed, and scoped search could not find a Slack thread by person.

`mcp/lib/connectors/slack-directory.js` keeps a sidecar,
`connectors/slack/directory.json` (mode 0600, derived, safe to delete). Per
workspace it holds the workspace name, the operator's own user id, member
display names, channel names and kinds, the partner of each DM channel, and
which user ids wrote in which channel (from the Slack source ledger). The
names come from the same desktop cache, read by
`slack-cache/read_directory.py`: names only, no emails, phones or message
text, no network call.

- Refresh: the connector loop refreshes after a poll that appended rows (at
  most once per 10 minutes), otherwise every 6 hours. By hand:
  `vendor/node/bin/node mcp/lib/connectors/slack-directory.js`.
- The cache evicts members it has not shown recently, so a refresh merges and
  never drops a name. A user the cache no longer holds stays an id until
  Slack loads that person again. First run, 2026-12-24: 573 members and 197
  channels in 11 workspaces; of the last 1,849 promoted Slack facts, 77% name
  the author, 20% still show an id, 3% are the operator's own.
- Readers: recall attribution (`parties`, `authored_by`, `direction`,
  `chat_type` on Slack items), the thread index (channel, DM partner and
  author names, so scoped search can select a Slack thread by person), and
  the catchup envelope (`sender.name`). All three resolve at read time, so
  rows and facts written before this date are covered without a rewrite.
- Not done: `<@U…>` mentions inside message text are not rewritten; the
  entity stamped on a Slack fact still has the id as its surface.

Test: `mcp/test/connectors/slack-directory.test.mjs`.
