# R38 Phase 2c — Telegram + Slack connector contracts

> **Status 2026-12-02: CURRENT.** Both connectors shipped and are live (`ingestion.md` § Live sources). Telegram shipped as planned. Slack was planned as a Web API poller; what runs is the Slack Desktop cache reader described below, and the API connector (`mcp/lib/connectors/slack.js`) is manual-only. Not built from the Phase 2c plan: Telegram history backfill (takeout or export import) and capture of Telegram deletes.

Authoritative shape contracts for the two source-tier connectors that land
in Phase 2c: Telegram (MTProto via Telethon Python helper + Node tail) and
Slack (the local Slack Desktop cache). These canonical blocks are consumed by
the connector implementations + tests; do NOT edit the inside of a block
without (1) updating its consumers and (2) updating the matching `sha256`
entry in `mcp/policy/canonical-allowlist.json` and the
`canonical-allowlist.sha256.sentinel` (B13).

## Telegram

### Architecture

Two-process design:

1. `mcp/lib/connectors/telegram/telegram_tail.py` (Python 3 + Telethon)
   - Owns the MTProto subscription. KeepAlive launchd daemon.
   - Reads its session string from `~/.config/memory-system/telegram.session`
     (0600) — created once by `telegram_login.py`. Optionally from
     `TELEGRAM_SESSION_STRING` env. Refuses to start if missing.
   - Emits one JSONL line per `NewMessage` and per `MessageEdited` event to
     `<MEMORY_ROOT>/storage/tmp/telegram-staging.jsonl` (env-overridable via
     `TELEGRAM_STAGING_FILE`).

2. `mcp/lib/connectors/telegram.js` (Node, ConnectorBase subclass)
   - Watches the staging file and acknowledges complete lines using the durable byte cursor in
     `connectors/telegram/state.json` (`staging_byte_offset` key).
   - Normalises each event into the canonical source-row shape below,
     runs Stage-0 hard-drops, and appends to
     `storage/sources/telegram.jsonl`.

The installed subscriber checks for missed human direct messages once per authenticated connection. It compares dialog heads against durable per-dialog checkpoints, reads changed dialogs in pages of 25 and stages eligible messages through the same deduplication path as live events. A newly discovered dialog is eligible from the previous census window. A healthy connection performs no recurring census. A transport loss lets launchd restart the subscriber.

For recovery status, run `local-embedder/.venv/bin/python3 mcp/lib/connectors/telegram/telegram_tail.py --coverage` under the subscriber's configured paths. Inspect `connection_recovery` for a pending or exhausted census and `history_generation` for page errors and settled dialogs. Coverage describes messages still accessible to the account. Edits to older messages and messages deleted during the outage can remain missing.

### Per-kind consent map

| `peer_type`  | direction      | `consent_basis`           |
|--------------|----------------|---------------------------|
| `user`       | any (1:1 DM)   | `first_party`             |
| `group`      | operator-sent  | `first_party`             |
| `group`      | other          | `third_party_inferred`    |
| `supergroup` | operator-sent  | `first_party`             |
| `supergroup` | other          | `third_party_inferred`    |
| `channel`    | any (broadcast)| `public_observation`      |

### Stage-0 hard-drops

| Rule                              | Reason                            |
|-----------------------------------|-----------------------------------|
| sender_name ends `/bot$/i`        | `bot_message`                     |
| `fwd_from.kind == "bot"`          | `bot_forward`                     |
| `0 < ttl_seconds <= 7 days`, not the operator's own message | `ephemeral_short_ttl` |
| `media_type` in {voice,video_note} AND text empty | `voice_video_metadata_only` |
| `media_type` in {sticker,animation} AND text empty | `sticker_only` |
| forwarded from a channel, not outgoing | `channel_forward_echo` |

The rule set has grown; the header of `mcp/lib/ingest/stage0/telegram.js` is the full list.

### Canonical row shape

<!-- BEGIN-CANONICAL: telegram_row_shape -->
{
  "id": "ulid_<24chars>",
  "ts": "<ISO-8601 UTC>",
  "source": "telegram",
  "source_msg_id": "tg_<sha256(tg:+peer_id+:+message_id+:+edit_seq)[:32]>",
  "parties": ["<sender_name>", "<peer_name?>"],
  "raw_content": {
    "peer_type": "user|group|supergroup|channel",
    "peer_id": "<int>",
    "peer_name": "<str|null>",
    "peer_aliases": ["<str>"],
    "sender_aliases": ["<str>"],
    "capture_origin": "live_event|history_snapshot",
    "message_id": "<int>",
    "sender_id": "<int|null>",
    "sender_name": "<str|null>",
    "is_outgoing": "<bool>",
    "is_self": "<bool>",
    "text": "<str>",
    "media_type": "<str|null>",
    "fwd_from": "<{kind,id}|null>",
    "reply_to": "<int|null>",
    "ttl_seconds": "<int|null>",
    "is_edit": "<bool>",
    "edit_seq": "<int; 0 for the original message>",
    "_consent_basis": "<consent hint for the source-policy classifier>"
  },
  "attachments": [],
  "source_policy": {
    "deletion_semantics": "full_excise",
    "consent_basis": "first_party|third_party_inferred|public_observation"
  },
  "content": "<text>",
  "checksum": "<blake2b512-trunc-16-hex>"
}
<!-- END-CANONICAL: telegram_row_shape -->

The connector folds an edit sequence into the id: `source_msg_id` is the hash of `tg:<peer_id>:<message_id>:<edit_seq>`, with `edit_seq` 0 for the original message. Each edit is therefore its own source row. Rows written before the edit sequence was added keep the id they were written with.

### Operator one-time auth

1. From the checkout selected for launchd, verify that its Python environment can import Telethon with `local-embedder/.venv/bin/python3 -c 'import telethon'`. Install Telethon in that environment if needed.
2. Create the Telegram application in the API development tools at https://my.telegram.org.
3. Save `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` as shell assignments in the private file `~/.config/memory-system/telegram.env` with mode 0600. To select a different session file, set `TELEGRAM_SESSION_FILE` there as well.
4. Run the interactive login once from this checkout using the same environment as the subscription.

   ```sh
   (
     set -a
     . "${TELEGRAM_ENV_FILE:-$HOME/.config/memory-system/telegram.env}" || exit 1
     exec local-embedder/.venv/bin/python3 mcp/lib/connectors/telegram/telegram_login.py
   )
   ```

5. Enter the phone number, verification code and optional 2FA password when prompted. The helper saves the authorized session at `TELEGRAM_SESSION_FILE` or its default `~/.config/memory-system/telegram.session` with mode 0600.
6. Select both `com.user.memory-system.telegram` (Python subscription) and `com.user.memory-system.telegram-connector` (Node staging reader) in the installer. Verify that both use the same persistent staging file. Preserve the session and cursors, then check both services and confirm the reader advances after a message arrives. [Operating local event-driven ingestion](event-driven-ingestion.md)

## Slack
### Architecture

The installed launch agent runs `mcp/lib/connectors/slack-cache.js --watch`.
It watches Slack Desktop's IndexedDB directory and reconciles the cache at
startup and after local changes. A burst shares one pending decode. A failed
read or append receives bounded retries. Once work settles, the connector
waits for the next filesystem notification.

The Python decoder reads workspace snapshots from the signed-in desktop
profile. Cache contents can include older messages when someone opens a
conversation. The connector tracks acknowledged source message IDs, applies
the Slack retention policy, and appends retained rows to
`storage/sources/slack.jsonl`. Coverage depends on the local profile.

### Per-kind consent map

| `channel_kind`     | author     | `consent_basis`        |
|--------------------|------------|------------------------|
| `im` (1:1 DM)      | any        | `first_party`          |
| `mpim`             | self       | `first_party`          |
| `mpim`             | other      | `third_party_inferred` |
| `private_channel`  | self       | `first_party`          |
| `private_channel`  | other      | `third_party_inferred` |
| `public_channel`   | self       | `first_party`          |
| `public_channel`   | other      | `public_observation`   |

The desktop decoder reads the operator's user ID from the workspace snapshot.

### Stage-0 hard-drops

| Rule                                                | Reason                    |
|-----------------------------------------------------|---------------------------|
| `raw_content.is_bot === true` OR subtype `bot_message` | `bot_message`          |
| subtype in `channel_join`/`channel_leave`/`channel_topic`/`channel_purpose`/`channel_name`/`channel_archive`/`channel_unarchive` (and `group_*` variants) | `channel_lifecycle` |
| subtype `thread_broadcast` AND empty text          | `thread_broadcast_empty`  |
| subtype `file_share` AND empty text                | `file_share_no_text`      |
| empty text AND `has_files === false`               | `empty_message`           |

### Canonical row shape

<!-- BEGIN-CANONICAL: slack_row_shape -->
{
  "id": "ulid_<24chars>",
  "ts": "<ISO-8601 UTC>",
  "source": "slack",
  "source_msg_id": "slack:<workspace_id>:<channel_id>:<slack_ts>",
  "parties": ["self|<user_id>"],
  "raw_content": {
    "workspace_id": "<str>",
    "channel_id": "<str>",
    "channel_kind": "im|mpim|private_channel|public_channel",
    "ts": "<slack-ts seconds.microseconds>",
    "user": "<user_id|null>",
    "subtype": "<str|null>",
    "text": "<str>",
    "is_bot": "<bool>",
    "has_files": "<bool>",
    "thread_ts": "<slack-ts|absent>",
    "consent_classification": "first_party|third_party_inferred|public_observation"
  },
  "attachments": [],
  "source_policy": {
    "deletion_semantics": "full_excise",
    "consent_basis": "first_party|third_party_inferred|public_observation"
  },
  "content": "<text>",
  "checksum": "<blake2b512-trunc-16-hex>"
}
<!-- END-CANONICAL: slack_row_shape -->

### Checking the installed connector

Sign in to Slack Desktop and open the workspaces to capture. The default
profile is `~/Library/Application Support/Slack`. The launch agent uses the
repository's `.venv-slack/bin/python` to decode cache snapshots. Run
`node mcp/lib/connectors/slack-cache.js --check` for a one-time decoder
check. It reports snapshot and message counts. The connector health endpoint
reports whether the resident watcher is ready and when it last made progress.
