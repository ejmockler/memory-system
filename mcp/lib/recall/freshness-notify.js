// freshness-notify.js: tell the operator when a source falls behind.
//
// `source_freshness` (brief-notes.js) reaches whoever calls recall or health.
// Nobody is told when no one is calling. This module decides, from one
// freshness reading and a small state file, which sources to announce, and
// posts one macOS notification for them. `daemons/freshness-notify.mjs` runs
// it on a timer.
//
// Rules:
//   - A source is announced once per episode: when it has been behind for
//     GRACE_MS (so quitting Mail for an hour says nothing), then again every
//     REMIND_MS while it stays behind.
//   - A source that recovers is dropped from the state and not announced.
//   - "stale" means no new rows for longer than the source's threshold. That
//     alone is not announced: most connectors do not record their polls, so a
//     quiet source looks the same as a stopped one (iMessage over a holiday).
//     A stale source is announced only with a cause: its last poll is too old,
//     it is failing now, or its launchd job is not loaded or exited non-zero.
//     Known limit: a connector that is running but wedged, and records no
//     polls, is not announced. Recall and health still report it as stale.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { MEMORY_ROOT } from "../config.js";
import { computeSourceCaptureStaleness } from "../synthesis/connector-staleness.js";
import { sourceFreshness } from "./brief-notes.js";

const H = 3600000;
export const FRESHNESS_NOTIFY_CAPS = Object.freeze({
  GRACE_MS: 6 * H,
  REMIND_MS: 72 * H,
  NOTIFY_TIMEOUT_MS: 5000,
  MAX_BODY_CHARS: 240,
});

export function freshnessNotifyStatePath() {
  return join(MEMORY_ROOT, "storage", "freshness-notify-state.json");
}

/** {source: {state, since_ms, notified_ms|null}}; anything else is dropped. */
export function sanitizeNotifyState(raw) {
  const out = {};
  const src = raw && typeof raw === "object" && raw.sources && typeof raw.sources === "object" ? raw.sources : {};
  for (const [k, v] of Object.entries(src)) {
    if (!v || typeof v !== "object" || !Number.isFinite(v.since_ms)) continue;
    out[k] = {
      state: v.state === "upstream_closed" ? "upstream_closed" : "stale",
      since_ms: v.since_ms,
      notified_ms: Number.isFinite(v.notified_ms) ? v.notified_ms : null,
    };
  }
  return out;
}

/**
 * Pure. `entries` is behindWithCause() output. Returns the entries to
 * announce now and the state to store.
 */
export function planFreshnessNotifications(entries, prevSources, nowMs, caps = FRESHNESS_NOTIFY_CAPS) {
  const prev = prevSources && typeof prevSources === "object" ? prevSources : {};
  const next = {};
  const notify = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || typeof e.source !== "string") continue;
    const old = prev[e.source];
    // A clock that moved backwards restarts the episode.
    const since = old && old.since_ms <= nowMs ? old.since_ms : nowMs;
    let notified = old && Number.isFinite(old.notified_ms) && old.notified_ms <= nowMs ? old.notified_ms : null;
    const due = notified == null ? nowMs - since >= caps.GRACE_MS : nowMs - notified >= caps.REMIND_MS;
    if (due) {
      notify.push({ ...e, behind_h: Math.round((nowMs - since) / H) });
      notified = nowMs;
    }
    next[e.source] = { state: e.state, since_ms: since, notified_ms: notified };
  }
  return { notify, sources: next };
}

const fmtH = (h) => (h == null ? "unknown" : h >= 48 ? `${Math.round(h / 24)} d` : `${Math.round(h)} h`);

export function describeBehindSource(e) {
  if (e.state === "upstream_closed") return `${e.source}: ${e.app} is closed`;
  return `${e.source}: nothing for ${fmtH(e.last_capture_h)} (${e.cause || "cause unknown"})`;
}

export function notificationText(notify, caps = FRESHNESS_NOTIFY_CAPS) {
  const n = notify.length;
  const title = n === 1 ? "Memory: 1 source is behind" : `Memory: ${n} sources are behind`;
  let body = notify.map(describeBehindSource).join("; ");
  if (body.length > caps.MAX_BODY_CHARS) body = `${body.slice(0, caps.MAX_BODY_CHARS - 1)}…`;
  return { title, body };
}

// AppleScript string literal: only backslash and double quote need escaping.
const asString = (s) => `"${String(s).replace(/[\\"]/g, "\\$&").replace(/[\r\n]+/g, " ")}"`;

/** Post one notification. Returns true when the command ran. Never throws. */
export function postMacNotification({ title, body }, { platform = process.platform, exec = execFileSync } = {}) {
  if (platform !== "darwin") return false;
  try {
    exec("/usr/bin/osascript", ["-e", `display notification ${asString(body)} with title ${asString(title)}`],
      { timeout: FRESHNESS_NOTIFY_CAPS.NOTIFY_TIMEOUT_MS, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const jobLabel = (source) => `com.user.memory-system.${source}-connector`;

/**
 * The source's launchd job: {loaded, pid, exit}, or null when there is no
 * such job to judge (no plist installed, not macOS, probe failed).
 */
export function connectorJob(source, { platform = process.platform, exec = execFileSync, agentsDir = join(homedir(), "Library", "LaunchAgents"), exists = existsSync } = {}) {
  if (platform !== "darwin" || !/^[a-z0-9-]+$/.test(source)) return null;
  const label = jobLabel(source);
  if (!exists(join(agentsDir, `${label}.plist`))) return null;
  let out;
  try {
    out = String(exec("/bin/launchctl", ["list", label], { timeout: FRESHNESS_NOTIFY_CAPS.NOTIFY_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] }));
  } catch (err) {
    return err && typeof err.status === "number" && err.status !== 0 ? { loaded: false, pid: null, exit: null } : null;
  }
  const num = (key) => { const m = new RegExp(`"${key}" = (-?\\d+);`).exec(out); return m ? Number(m[1]) : null; };
  return { loaded: true, pid: num("PID"), exit: num("LastExitStatus") };
}

/** Why a stale source is behind, or null when it may only be quiet. */
export function staleCause(snap, job) {
  if (snap && snap.erroring_now === true) return `failing: ${snap.last_error_kind || "error"}`;
  if (snap && snap.poll_liveness === "stale") return "connector stopped polling";
  if (job && job.loaded === false) return "job not loaded";
  if (job && job.pid == null && Number.isFinite(job.exit) && job.exit !== 0) return `job exited ${job.exit}`;
  return null;
}

/** Entries worth announcing, from one staleness snapshot. */
export function behindWithCause(snap, { nowMs = Date.now(), isRunning, jobFor = connectorJob } = {}) {
  const bySource = new Map(snap.filter((s) => s && typeof s.source === "string").map((s) => [s.source, s]));
  const out = [];
  const seen = new Set();
  for (const e of sourceFreshness({ now: new Date(nowMs), snapshot: snap, ...(isRunning ? { isRunning } : {}) })) {
    seen.add(e.source);
    if (e.state === "upstream_closed") { out.push(e); continue; }
    const cause = staleCause(bySource.get(e.source), jobFor(e.source));
    if (cause) out.push({ ...e, cause });
  }
  // sourceFreshness leaves out a stale source that polled recently; one that
  // polls and fails every time belongs here.
  for (const s of bySource.values()) {
    if (seen.has(s.source) || s.installed !== true || s.erroring_now !== true) continue;
    if (s.reason !== "stale" && s.reason !== "never_appended_erroring") continue;
    const ages = [s.append_age_ms, s.ledger_age_ms].filter((v) => Number.isFinite(v));
    out.push({ source: s.source, state: "stale", last_capture_h: ages.length ? Math.round(Math.min(...ages) / H) : null, cause: staleCause(s, null) });
  }
  return out;
}

function readState(path) {
  try { return sanitizeNotifyState(JSON.parse(readFileSync(path, "utf8"))); } catch { return {}; }
}

/**
 * One check: read freshness, decide, notify, store. A failed post leaves the
 * source unannounced so the next run tries again.
 */
export function runFreshnessNotify({
  nowMs = Date.now(),
  statePath = freshnessNotifyStatePath(),
  snapshot = null,
  isRunning,
  jobFor = connectorJob,
  post = postMacNotification,
} = {}) {
  const snap = Array.isArray(snapshot) ? snapshot : computeSourceCaptureStaleness({ now: new Date(nowMs) });
  const entries = behindWithCause(snap, { nowMs, isRunning, jobFor });
  const prev = readState(statePath);
  const plan = planFreshnessNotifications(entries, prev, nowMs);
  let posted = null;
  if (plan.notify.length > 0) {
    posted = post(notificationText(plan.notify)) === true;
    if (!posted) {
      for (const e of plan.notify) plan.sources[e.source].notified_ms = prev[e.source]?.notified_ms ?? null;
    }
  }
  const tmp = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ checked_ms: nowMs, sources: plan.sources })}\n`, { mode: 0o600 });
  renameSync(tmp, statePath);
  return { behind: entries, notified: posted === true ? plan.notify.map((e) => e.source) : [], posted };
}
