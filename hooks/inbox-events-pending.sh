#!/bin/sh
# Claude Code UserPromptSubmit hook. Prints the events no session has handled yet, but only
# into a session that opted in to triage; every other session gets nothing, so focused work
# stays clean. Opt in by starting the session with INBOX_TRIAGE=1, or by listing its session
# id in storage/inbox-events/triage.sessions. The daemon renders the file; this only prints it.
# Never blocks: always exits 0.
d="${MEMORY_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}/storage/inbox-events"
[ -s "$d/pending.txt" ] || exit 0
if [ "$INBOX_TRIAGE" != "1" ]; then
  [ -s "$d/triage.sessions" ] || exit 0
  in=$(cat)
  hit=0
  while read -r id; do
    [ -n "$id" ] && case "$in" in *"$id"*) hit=1; break;; esac
  done < "$d/triage.sessions"
  [ "$hit" = 1 ] || exit 0
fi
cat "$d/pending.txt"
exit 0
