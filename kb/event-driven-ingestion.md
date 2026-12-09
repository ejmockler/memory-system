# Operating local event-driven ingestion

Run the commands from the installed memory-system checkout on the launchd host. The checked-in launchd templates use the selected checkout, Node binary and home directory. Keep private configuration in the installed plists. The installer prints a redacted plan.

## Check the running source

This request reads the resident connector's status. A healthy idle source can have an old last-message timestamp. A timeout means the running process did not answer in the request window. Inspect its PID and workload before treating it as dead.

```sh
SOURCE=slack vendor/node/bin/node --input-type=module - <<'JS'
import {eventHealthConfig, probeEventHealth} from './mcp/lib/connectors/event-health.js';
const config = eventHealthConfig({source:process.env.SOURCE, memoryRoot:process.cwd()});
const h = await probeEventHealth(config);
console.log({outcome:h.outcome, pid:h.pid, watches:h.watcherCount,
  cause:h.lastProgressReconcile?.causes, sequence:h.lastReconcile?.sequence,
  retry:h.retryState, cursorAdvancedAt:h.lastCursorProgressAt});
JS
```

Available source names include slack, telegram, mail, imessage, whatsapp, screentime, codex-cli and git-log. `github-events` is a once-a-day scheduled job and Granola writes its own store; neither is among the eight capture runners below (`ingestion.md` § Live sources). Telegram also has a separate subscription process. Its writer and drainer must select the same private persistent staging file. Confirm matching device/inode and compare the drainer's byte offset with file size after a restart. A downstream source watermark measures the separate promotion step. Screen Time currently provides capture only. `memory_health` reports all eight capture runners and both downstream workers in its `event_runner` notes. For detailed downstream status, use the same on-demand probe with `watermark` or `reembed` as the source name. For watermark, `lastCursorProgressAt` records a committed source offset advance. A maintenance job can complete while that timestamp stays unchanged.

## Read an exact Slack message

When a search result includes a Slack `source_msg_id`, pass that ID to `memory_catchup` to read the current public-channel message.

```json
{"message_lookup":{"source_msg_id":"slack:<workspace_id>:<channel_id>:<timestamp>"}}
```

Use the ID as returned, including its fractional timestamp. A base ID follows the current edit. A revision ID returns text only while that revision is current. A `found` response includes the source ID, text and timestamp. `unavailable` means the tool could not verify a quote within its public-channel scope. The message may still exist.

Ordinary Slack catch-up and recall retain desktop history across cache eviction. Capture records confirmed deletions and access restrictions in `connectors/slack/slack-history-exclusions.json`. Back up this file together with `connectors/slack/state.json` and the source ledger. Recovery requires their latest trusted versions. Restoring a matching older pair can restore older permissions. Loss of the authorization files with a retained source, or an overflow of the bounded exclusion store, puts Slack history on hold. The watermark keeps source offsets and checksums for temporarily restricted messages in `storage/watermark-state/slack.json`. Back up that cursor with the ledger. When access returns, the Slack connector’s cursor update wakes the watermark to reconsider these records, even during a quiet conversation. Replay shares the source drain’s byte budget with new messages. If the cursor reaches 8,192 deferred records, the next restricted record holds source advancement until space becomes available.

## Find a named Telegram conversation

When someone asks about messages from a particular person, check the local dialog inventory even if catch-up is empty or recall ranks other sources first. The public tool accepts an exact display alias or username:

```json
{"contact_lookup":{"platform":"telegram","name":"display alias"}}
```

Call `memory_catchup` with this argument alone. A `resolved` response supplies `contact_lookup.retrieval_scope`; pass that object to `memory_recall` with the original question. Do not invent a dialog ID from the name. `ambiguous`, `no_local_match`, `store_missing`, `store_uninitialized`, `store_unavailable`, or `busy` supplies no exact scope. Narrow an ambiguous alias using the exact username when known. The default catch-up behavior is unchanged.

The operator CLI remains available and shares the same local read-only lookup:

```sh
python3 -B mcp/lib/connectors/telegram/telegram_tail.py --resolve-name 'display alias'
```

The lookup checks locally inventoried aliases and reports ambiguous matches. A unique match identifies the local dialog. An empty result describes only the local inventory. A missing or unavailable store leaves coverage unknown. Catch-up selects threads awaiting a reply, so a conversation can disappear from that view after an outgoing message.

## Recall from an exact Telegram conversation

Use the read-only lookup above to resolve the display alias or username. If it returns multiple matches, identify the intended dialog before continuing. Call `memory_recall` with the original question in `surrounding_context.current_query` and include these fields in the request.

```json
{
  "retrieval_scope": {
    "sources": ["telegram"],
    "telegram_dialog": "<dialog returned by the lookup>",
    "lexical_query": "tax favor"
  }
}
```

The keyword search uses the topic terms. Dense retrieval uses the original question. The reranker is off in the deployed configuration (`recall.md` § Switches). The dialog filter admits candidates with matching canonical Telegram attribution after the existing access checks. An empty result means the bounded candidate pool contained no eligible match. Report which topics the returned messages actually cover.

A newly started MCP server advertises the dialog field. Reconnect an older client if its tool schema lacks the field.

## Review a launch configuration

```sh
label=com.user.memory-system.slack-connector
vendor/node/bin/node scripts/install-event-ingestion.mjs \
  --repo "$PWD" --node "$PWD/vendor/node/bin/node" --home "$HOME" \
  --labels "$label" --approved-labels "$label"
```

Check the exact executable, removed triggers, retained local settings, and old owner before applying the reviewed plan hash. Preserve the transaction ID and original files. Verify the old PID has exited, the replacement answers a fresh status request, and a quiet window produces no further source scans. Check the stable ledger cursor and dedup state across restart. For Git, run `scripts/build-git-events-native.sh` on the installation host before planning the cutover. The installer checks the local build receipt, helper protocol and file descriptor limits before unloading the old owner. Back up the prior binary and receipt alongside the launch configuration. A plist rollback alone cannot restore a replaced binary. Verify the installed soft and hard file descriptor limits are at least 4096 and the native watcher child exits with its owner. Remote GitHub push setup is deferred. Check the remote job separately for coverage and freshness. The embed service watchdog supervises process health.

## Follow a source through indexing

The source ledger, source watermark, index journal and query service each have a separate acknowledgement. Compare the ledger size with the source watermark first. An advancing source watermark can precede publication of the index generation that serves the new fact. The watermark journals index additions in the foreground. A native file notification wakes a separate maintenance worker to publish them under the index lease. Each native source drain reads up to 16 complete records with an ordinary 32 KiB budget. One large first record can use up to 64 MiB for Slack and 2 MiB for other sources, including the newline. The installed watermark configuration enables lexical indexing during an embedding outage. For affected historical facts, check the keyword result, stored vector and nearest-neighbor result by exact fact ID through queryd. A vector in a repair sidecar alone does not establish that queryd serves it.

Git keeps capture in a separate worker so the resident listener can answer a health request during discovery. History reads start at least ten seconds apart. On restart, the background repository scan resumes after the path in `last_background_surface`. Commit acknowledgement is recorded separately in `per_repo_cursors`. If macOS reports a userspace event-buffer overflow, the listener keeps its subscriptions and schedules a full repository reconciliation in bounded pages. Further overflows during a scan request one follow-up scan. Kernel drops, event-ID wrap and watched-root loss still trigger reattachment through a supervised restart. A successful startup reconciliation establishes coverage of the attached locations. A later ordinary commit is needed to verify delivery through the running collector.

## Verify actual delivery

1. Record source ledger device/inode and end offset, source cursor, downstream watermark, runner sequence and an index publication marker. Retain metadata only.
2. Observe a genuine source change. Read just the appended byte range. Match the provider identity against its durable acknowledgement. For a messaging source, check that the registered adapter returns the same identity. Quiet sources stay pending until an event occurs.
3. Check downstream watermark advancement past the row, the fact's exact source reference, and an exact memory ID hit through the installed query service. Report lexical and vector results separately. Record policy exclusions explicitly. Provider history outside the cache or census is unknown.
4. Exercise bursts on private copies of the actual source format. Count native signals, decoder or subprocess starts, maximum concurrency, elapsed work and retries. Verify eventual draining, preserved acknowledgement after failures, and zero recurring scans once quiet. For WhatsApp also exercise a late media arrival independently of new messages.

Preserve the last known-good cursor and publication state during recovery. A process start or passing private test alone establishes only that stage of the path.
