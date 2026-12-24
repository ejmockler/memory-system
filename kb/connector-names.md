# Names for people and chats (added 2026-12-24)

Connector rows identify people and chats by id: a Slack user id, an iMessage
phone number or email, a WhatsApp jid. An audit on 2026-12-24 of the facts in
the last 500 MB of the memory ledger found how often recall could put a name on
the sender:

| Source | Facts | Sender named | Chat named |
|---|---|---|---|
| Telegram | 16,337 | effectively all | all |
| Mail | 518 | 511 | not applicable |
| WhatsApp | 23,506 | 18,799 (2,930 showed a raw jid) | none |
| iMessage | 329 | 10 | none |
| Slack | 1,849 | none | none |
| GitHub events | 1,045 pull request events | title and author empty on all | |

Telegram and mail carry names on the row. The other four are fixed as below.
Each fix has the same three parts, so that facts already in the ledger are
covered without rewriting them:

1. A names sidecar per connector, `connectors/<source>/directory.json`: mode
   0600, derived, safe to delete, rebuilt by the connector. A refresh merges and
   never drops a name it learned. Names only, keyed by the ids the ledger
   already holds.
2. Read time: `__resolveProvenanceAttribution` in `mcp/lib/tools/recall.js`
   replaces ids with names in `parties` and `authored_by`. An id the sidecar
   does not know stays as it is. `loadThreadIndex` adds the names to the thread
   index, so scoped search can find a thread by person or chat name.
3. Write time: new facts carry the name in `features.attribution` where the
   connector stamps one on the source row.

## Slack

See `kb/slack-desktop-cache.md` § Display names.

## iMessage

`mcp/lib/connectors/imessage-directory.js`, sidecar
`connectors/imessage/directory.json`. Handles (last 10 digits of a phone,
lowercased email) map to the Contacts name; group chats (`chat<digits>`) map
to their subject and the names of members who are in Contacts. Sources, both
read-only: the AddressBook databases and `chat.db`, through
`_imessage-name-recovery.js`.

- Refresh: the connector's poll, at most hourly, on the production `chat.db`
  only. By hand: `vendor/node/bin/node mcp/lib/connectors/imessage-directory.js`.
- Read time: step (I) in the resolver names the handle in `parties` and
  `authored_by`. `applyImessageNames` names 1:1 threads by contact and group
  threads by subject and members.
- Write time: the connector has stamped `raw_content.recovered_handle_name` on
  inbound rows since June 2026; `extractAttributionFromSourceRow` now carries it
  as `sender_name`.
- First run: 344 handles, 11 groups. Of the last 326 iMessage facts, 36 now
  name the sender (was 10). The other 280 are senders that are not in Contacts:
  181 email-style handles and 99 phone numbers, mostly automated senders and
  short codes. Contacts is the only source of iMessage names, so a sender gets
  a name only by being added there.

## WhatsApp

`mcp/lib/connectors/whatsapp-directory.js`, sidecar
`connectors/whatsapp/directory.json`. `chats` maps a chat jid to its name
(group subject, or the contact of a 1:1 chat); `senders` maps a sender jid to
a display name. Sources: the names the connector stamped on source rows
(`session_label`, `sender_name`), and `ChatStorage.sqlite` read-only (session
names, group member names, push names). A formatted phone number is not kept
as a name.

- Refresh: the connector's poll, at most hourly, on the production database
  only. By hand: `vendor/node/bin/node mcp/lib/connectors/whatsapp-directory.js`.
- Read time: step (W) in the resolver. A WhatsApp fact's stored `parties` are
  jids (`[sender jid, "user"]` or `["user", chat jid]`) even when the row has
  the sender's name. Recall now returns `[sender, group name]` for a group
  message, as Telegram does, and `[sender, "user"]` for a 1:1 message. Older
  group rows that recorded the group jid as the sender are typed `group` and
  take the sender from the sender index when it has one.
  `applyWhatsAppNames` names each WhatsApp thread by its chat name.
- Write time: `extractAttributionFromSourceRow` carries `session_label` as
  `peer_name`.
- First run: 1,728 chats, 2,642 senders. Of the last 23,511 WhatsApp facts,
  20,882 name the sender (was 18,799) and 878 still show a jid (was 2,930); of
  18,811 group facts, 18,538 name the group (was none).

## GitHub events

The events API stopped sending the full `pull_request` object: the payload
carries the number, head and base, and no title or author. Every
`PullRequestEvent` and `PullRequestReviewEvent` row therefore had
`pr_title` and `pr_author` null.

`mcp/lib/connectors/github-events.js` now makes one
`gh api /repos/{owner}/{repo}/pulls/{number}` call per pull request for a new
event, fills both fields, and adds the author to `parties` as `gh:<login>`.
Results are cached per pull request for the life of the process (a hit for an
hour, a miss for five minutes). A failed lookup leaves the fields null and the
row lands as before.

This applies to new events only. The text of a fact is fixed when it is
promoted, so the pull request facts already in the ledger keep their titleless
text.

## Tests

`mcp/test/connectors/slack-directory.test.mjs`,
`mcp/test/connectors/imessage-directory.test.mjs`,
`mcp/test/connectors/whatsapp-directory.test.mjs`, and section T-PR of
`mcp/test/github-events-connector.test.mjs`.
