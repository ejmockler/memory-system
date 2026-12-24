# inbox-events

Turns new mail and WhatsApp messages into typed events: a known person is waiting on a reply, that reply was sent, a source stopped capturing.

## How it works

1. The daemon sleeps until the mail or WhatsApp ledger file in `storage/sources/` is written. The ledgers are used only as the trigger.
2. On a write it runs two read-only queries, one against the live Mail store (`~/Library/Mail/V*/MailData/Envelope Index`) and one against the WhatsApp store. The live stores are the source of truth because the mail ledger records draft autosaves as mail, never records the Sent label, and never sees a draft deleted.
3. It compares the result with the last snapshot and appends the differences to `storage/inbox-events/events.jsonl`. The current snapshot is `storage/inbox-events/state.json`.
4. A page at http://127.0.0.1:4517 shows the snapshot and updates over a server-sent event stream.

5. Events no session has handled yet are rendered to `storage/inbox-events/pending.txt` at the moment they are appended. A `UserPromptSubmit` hook (`hooks/inbox-events-pending.sh`, registered in a project's `.claude/settings.local.json`) prints that file when it is not empty, but only into a session that opted in to triage (started with `INBOX_TRIAGE=1`, or its session id listed in `storage/inbox-events/triage.sessions`). Every other session gets nothing, so focused work is not interrupted. The session triages, then runs `eventd.mjs --ack`, which moves `triage.cursor` to the end of the log and empties the file. Nothing polls and nothing has to stay running in a session; events raised while the laptop is asleep or offline wait in the file.

Every item and event carries `prov`: the store and row it was read from, the matching ledger row id, and the name and version of the rule that produced it.

## Rules

- `mail.last_inbound_unanswered@1`: in a conversation from the last 45 days, the newest message that is not a draft is from someone else, bulk mail excluded by Mail's own flags. The sender is someone the user has written to before, or the thread contains a sent message, or the message came straight to the inbox from a person. A message from the user counts as sent only with the Sent label. A later sent message to the same address in any thread closes the item.
- `whatsapp.last_inbound_unanswered@1`: in a direct chat where the user has ever written, the newest message is from the other person. A bare link or a short line with no question is marked soft. In a group, only a question that follows the user's own message within 7 days.

Scope is an allowlist in `config.json`. Only project-scope items are returned by `/export`; everything else stays on this machine.

## Energy

No interval timers. One one-shot debounce after a ledger write; the first write after 5 quiet seconds is handled at once and later writes in that window share one check. A check costs about 90 ms of processor time under the Background launchd class. The address book of past recipients is cached on the newest Sent row. State is written and pushed only when it changed. The counters are in `state.meta` and at the foot of the page.

## Operate

```sh
vendor/node/bin/node --disable-warning=ExperimentalWarning --test inbox-events/test.mjs
vendor/node/bin/node --disable-warning=ExperimentalWarning inbox-events/eventd.mjs --once     # one check, print counts
launchctl kickstart -k gui/$(id -u)/com.user.memory-system.inbox-events                        # restart
launchctl bootout gui/$(id -u)/com.user.memory-system.inbox-events                             # stop
rm ~/Library/LaunchAgents/com.user.memory-system.inbox-events.plist                            # uninstall
```

The launch agent is rendered from `daemons/com.user.memory-system.inbox-events.plist`. Log: `daemons/logs/inbox-events.log`.

## Known gaps

- The Sent label can arrive after the ledger write that triggers the check; the item then closes on the next write.
- Slack, iMessage, Telegram, Signal, Notion, Granola, GitHub and the calendar are not read by any rule. The page lists them under "Still to catch up on".
- `state.json` holds a short excerpt of each open message. It is rebuilt on every change, so an excised message leaves it at the next check.
