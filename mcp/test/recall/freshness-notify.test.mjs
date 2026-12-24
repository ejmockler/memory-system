// freshness-notify: when the operator is told a source is behind
// (lib/recall/freshness-notify.js).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  FRESHNESS_NOTIFY_CAPS as CAPS, describeBehindSource, notificationText, planFreshnessNotifications,
  postMacNotification, runFreshnessNotify, sanitizeNotifyState, behindWithCause, connectorJob, staleCause,
} from "../../lib/recall/freshness-notify.js";

const H = 3600000;
const T0 = Date.UTC(2026, 0, 10);
const stale = (source, h = 30) => ({ source, state: "stale", last_capture_h: h, threshold_h: 24 });
const closed = { source: "mail", state: "upstream_closed", app: "Mail", last_capture_h: 1 };

test("a source newly behind is recorded and not announced inside the grace period", () => {
  const p = planFreshnessNotifications([closed], {}, T0);
  assert.deepEqual(p.notify, []);
  assert.deepEqual(p.sources.mail, { state: "upstream_closed", since_ms: T0, notified_ms: null });
  const later = planFreshnessNotifications([closed], p.sources, T0 + CAPS.GRACE_MS - 1);
  assert.deepEqual(later.notify, []);
});

test("it is announced once after the grace period, then only at the reminder interval", () => {
  let s = planFreshnessNotifications([closed], {}, T0).sources;
  const first = planFreshnessNotifications([closed], s, T0 + CAPS.GRACE_MS);
  assert.equal(first.notify.length, 1);
  assert.equal(first.notify[0].behind_h, 6);
  s = first.sources;
  assert.deepEqual(planFreshnessNotifications([closed], s, T0 + CAPS.GRACE_MS + H).notify, []);
  const again = planFreshnessNotifications([closed], s, T0 + CAPS.GRACE_MS + CAPS.REMIND_MS);
  assert.equal(again.notify.length, 1);
});

test("a source that recovers is dropped, and a later lapse starts a new episode", () => {
  let s = planFreshnessNotifications([closed, stale("slack")], {}, T0).sources;
  s = planFreshnessNotifications([stale("slack")], s, T0 + H).sources;
  assert.deepEqual(Object.keys(s), ["slack"]);
  const back = planFreshnessNotifications([closed, stale("slack")], s, T0 + 10 * H);
  assert.deepEqual(back.notify.map((e) => e.source), ["slack"]);
  assert.equal(back.sources.mail.since_ms, T0 + 10 * H);
});

test("a clock that moved backwards restarts the episode instead of announcing", () => {
  const s = { mail: { state: "upstream_closed", since_ms: T0 + 100 * H, notified_ms: T0 + 200 * H } };
  const p = planFreshnessNotifications([closed], s, T0);
  assert.deepEqual(p.notify, []);
  assert.deepEqual(p.sources.mail, { state: "upstream_closed", since_ms: T0, notified_ms: null });
});

test("the text names each source and its cause", () => {
  assert.equal(describeBehindSource(closed), "mail: Mail is closed");
  assert.equal(describeBehindSource({ ...stale("slack", 120), cause: "job not loaded" }), "slack: nothing for 5 d (job not loaded)");
  assert.equal(notificationText([closed]).title, "Memory: 1 source is behind");
  const many = notificationText(Array.from({ length: 30 }, (_, i) => stale(`source-${i}`)));
  assert.equal(many.title, "Memory: 30 sources are behind");
  assert.ok(many.body.length <= CAPS.MAX_BODY_CHARS);
});

test("the notification command escapes quotes and is skipped off macOS", () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, args]); };
  assert.equal(postMacNotification({ title: 'a "b"', body: "c\\d\ne" }, { platform: "darwin", exec }), true);
  assert.deepEqual(calls[0], ["/usr/bin/osascript", ["-e", 'display notification "c\\\\d e" with title "a \\"b\\""']]);
  assert.equal(postMacNotification({ title: "t", body: "b" }, { platform: "linux", exec }), false);
  assert.equal(postMacNotification({ title: "t", body: "b" }, { platform: "darwin", exec: () => { throw new Error("x"); } }), false);
});

test("state from disk is sanitized", () => {
  assert.deepEqual(sanitizeNotifyState({ sources: { a: { state: "odd", since_ms: 5 }, b: { since_ms: "x" }, c: null } }),
    { a: { state: "stale", since_ms: 5, notified_ms: null } });
  assert.deepEqual(sanitizeNotifyState("nope"), {});
});

test("a run stores state, announces when due, and retries after a failed post", () => {
  const statePath = join(mkdtempSync(join(tmpdir(), "fresh-notify-")), "state.json");
  const snapshot = [
    { source: "slack", installed: true, append_age_ms: 30 * H, ledger_age_ms: 30 * H, threshold_ms: 6 * H, reason: "stale", poll_liveness: "stale" },
    { source: "git-log", installed: true, append_age_ms: H, ledger_age_ms: H, threshold_ms: 24 * H, reason: "fresh", poll_liveness: "live" },
  ];
  const posts = [];
  const run = (nowMs, ok = true) => runFreshnessNotify({ nowMs, statePath, snapshot, isRunning: () => true, jobFor: () => null, post: (t) => { posts.push(t); return ok; } });

  assert.deepEqual(run(T0).notified, []);
  assert.equal(posts.length, 0);
  const failed = run(T0 + CAPS.GRACE_MS, false);
  assert.deepEqual([failed.posted, failed.notified], [false, []]);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).sources.slack.notified_ms, null);
  const ok = run(T0 + CAPS.GRACE_MS + H);
  assert.deepEqual(ok.notified, ["slack"]);
  assert.match(posts[1].body, /^slack: nothing for 30 h \(connector stopped polling\)$/);
  assert.deepEqual(run(T0 + CAPS.GRACE_MS + 2 * H).notified, []);
  assert.equal(posts.length, 2);

  writeFileSync(statePath, "not json");
  assert.deepEqual(run(T0 + 100 * H).notified, []);
});

test("a stale source is announced only with a cause", () => {
  const up = { loaded: true, pid: 12, exit: 0 };
  assert.equal(staleCause({ poll_liveness: "unmeasurable" }, up), null);
  assert.equal(staleCause({ poll_liveness: "unmeasurable" }, null), null);
  assert.equal(staleCause({ poll_liveness: "unmeasurable" }, { loaded: true, pid: null, exit: 0 }), null); // interval job, last run fine
  assert.equal(staleCause({ poll_liveness: "unmeasurable" }, { loaded: true, pid: null, exit: 1 }), "job exited 1");
  assert.equal(staleCause({ poll_liveness: "unmeasurable" }, { loaded: false, pid: null, exit: null }), "job not loaded");
  assert.equal(staleCause({ poll_liveness: "stale" }, up), "connector stopped polling");
  assert.equal(staleCause({ erroring_now: true, last_error_kind: "auth" }, up), "failing: auth");

  const base = { installed: true, append_age_ms: 30 * H, ledger_age_ms: 30 * H, threshold_ms: 6 * H, reason: "stale", poll_liveness: "unmeasurable" };
  const snap = [
    { ...base, source: "imessage" },                                              // quiet: job up
    { ...base, source: "whatsapp" },                                              // job gone
    { ...base, source: "slack", poll_liveness: "live", erroring_now: true, last_error_kind: "slack_auth" }, // polls and fails
    { ...base, source: "mail", reason: "fresh", append_age_ms: H, ledger_age_ms: H },
  ];
  const jobFor = (s) => (s === "whatsapp" ? { loaded: false, pid: null, exit: null } : up);
  const out = behindWithCause(snap, { nowMs: T0, isRunning: () => false, jobFor });
  assert.deepEqual(out.map((e) => [e.source, e.state, e.cause]), [
    ["whatsapp", "stale", "job not loaded"],
    ["mail", "upstream_closed", undefined],
    ["slack", "stale", "failing: slack_auth"],
  ]);
});

test("the launchd probe reads pid and exit status, and knows a job that is not loaded", () => {
  const opts = (exec, exists = () => true) => ({ platform: "darwin", agentsDir: "/x", exists, exec });
  assert.deepEqual(connectorJob("imessage", opts(() => '{\n\t"LastExitStatus" = 0;\n\t"PID" = 6045;\n};')), { loaded: true, pid: 6045, exit: 0 });
  assert.deepEqual(connectorJob("github-events", opts(() => '{\n\t"LastExitStatus" = 256;\n};')), { loaded: true, pid: null, exit: 256 });
  assert.deepEqual(connectorJob("slack", opts(() => { throw Object.assign(new Error("x"), { status: 113 }); })), { loaded: false, pid: null, exit: null });
  assert.equal(connectorJob("slack", opts(() => { throw new Error("timeout"); })), null);
  assert.equal(connectorJob("chat-claude-code", opts(() => "", () => false)), null);
  assert.equal(connectorJob("slack", { ...opts(() => ""), platform: "linux" }), null);
  assert.equal(connectorJob("bad/../name", opts(() => "")), null);
});
