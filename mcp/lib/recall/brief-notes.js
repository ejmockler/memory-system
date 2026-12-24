// brief-notes.js: two notes a recall result carries so the caller knows what
// the brief cannot show.
//
//   source_freshness  sources whose capture is behind. A brief says nothing
//                     about a message that was never ingested; without this
//                     the caller cannot tell "nothing was said" from "the
//                     connector stopped". Two real cases: Apple Mail closed
//                     for 54 hours (2026-12-07), and agents going to the live
//                     source after an incomplete recall (2026-12-19).
//   thread_more       threads that hold more messages near a shown hit than
//                     the brief shows, with the ids to pass to `around`.
//
// Both are exception channels: nothing is emitted when there is nothing to
// say. Neither changes which memories are returned.

import { execFileSync } from "node:child_process";

import { computeSourceCaptureStaleness } from "../synthesis/connector-staleness.js";
import { messageHash, threadIds, threadKeyFor } from "./thread-index.js";

export const BRIEF_NOTES_CAPS = Object.freeze({
  FRESHNESS_TTL_MS: 60 * 1000,        // how long one freshness reading is reused
  UPSTREAM_PROBE_TIMEOUT_MS: 500,
  THREAD_NEARBY_MS: 60 * 60 * 1000,   // "near a hit": one hour each side. Half a day
                                      // counted thousands of messages in busy groups.
  THREAD_MORE_MAX: 3,                 // threads reported per brief
});

// Sources whose connector reads another application's local store and gets
// nothing while that application is closed. The value is the process name.
const UPSTREAM_APPS = Object.freeze({ mail: "Mail" });

const hours = (ms) => (typeof ms === "number" && Number.isFinite(ms) ? Math.round((ms / 3600000) * 10) / 10 : null);

/** True, false, or null when it cannot be told (not macOS, probe failed). */
export function appRunning(name, { platform = process.platform, exec = execFileSync } = {}) {
  if (platform !== "darwin") return null;
  try {
    exec("/usr/bin/pgrep", ["-x", name], { timeout: BRIEF_NOTES_CAPS.UPSTREAM_PROBE_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch (err) {
    return err && err.status === 1 ? false : null; // pgrep exits 1 on no match
  }
}

/**
 * Sources that are behind, as [{source, state, last_capture_h, threshold_h?, app?}].
 *   state "upstream_closed": the application the connector reads is not
 *         running, so nothing new can arrive however recent the last row is.
 *   state "stale": nothing captured for longer than the source's threshold.
 *         Not reported when the connector is known to have polled since.
 * `only` (optional array) restricts the answer to those sources.
 */
export function sourceFreshness({ now = new Date(), only = null, snapshot = null, isRunning = appRunning, ...dirs } = {}) {
  const snap = Array.isArray(snapshot) ? snapshot : computeSourceCaptureStaleness({ now, ...dirs });
  const want = Array.isArray(only) && only.length > 0 ? new Set(only) : null;
  const out = [];
  for (const e of snap) {
    if (!e || typeof e.source !== "string" || e.installed !== true) continue;
    if (want && !want.has(e.source)) continue;
    const ages = [e.append_age_ms, e.ledger_age_ms].filter((v) => typeof v === "number" && Number.isFinite(v));
    const last = ages.length > 0 ? hours(Math.min(...ages)) : null;
    const app = UPSTREAM_APPS[e.source];
    if (app !== undefined && ages.length > 0 && isRunning(app) === false) {
      out.push({ source: e.source, state: "upstream_closed", app, last_capture_h: last });
    } else if (e.reason === "stale" && e.poll_liveness !== "live") {
      // A connector that polled recently and found nothing is not behind.
      out.push({ source: e.source, state: "stale", last_capture_h: last, threshold_h: hours(e.threshold_ms) });
    }
  }
  return out;
}

let _cached = null; // { atMs, value }
/** sourceFreshness for the live install, reused for FRESHNESS_TTL_MS. Never throws. */
export function sourceFreshnessCached({ nowMs = Date.now(), only = null } = {}) {
  try {
    if (_cached == null || nowMs - _cached.atMs > BRIEF_NOTES_CAPS.FRESHNESS_TTL_MS || nowMs < _cached.atMs) {
      _cached = { atMs: nowMs, value: sourceFreshness({ now: new Date(nowMs) }) };
    }
    const want = Array.isArray(only) && only.length > 0 ? new Set(only) : null;
    return want ? _cached.value.filter((e) => want.has(e.source)) : _cached.value;
  } catch {
    return [];
  }
}
export function _resetBriefNotesCache() { _cached = null; }

/** Health-note lines for sources whose application is closed. */
export function upstreamClosedHealthNotes(entries) {
  return (Array.isArray(entries) ? entries : [])
    .filter((e) => e && e.state === "upstream_closed")
    .map((e) => `source_upstream_closed: ${e.source} app=${e.app} last_append_h=${e.last_capture_h == null ? "unknown" : e.last_capture_h}`);
}

/**
 * Threads with more messages near a shown hit than the brief shows.
 * `rows` maps memory id -> ledger row for the shown ids. Returns
 * [{around, shown, nearby}] in brief order (the best-ranked hit first):
 * `around` is the shown id to pass to `around`, `nearby` the thread's
 * message count within THREAD_NEARBY_MS of its shown messages, `shown` how
 * many of those are in the brief.
 */
export function threadMore(index, rows, shownIds, { nearbyMs = BRIEF_NOTES_CAPS.THREAD_NEARBY_MS, max = BRIEF_NOTES_CAPS.THREAD_MORE_MAX } = {}) {
  if (index == null || rows == null || !Array.isArray(shownIds)) return [];
  const byKey = new Map(); // key -> { first, times, msgs }
  for (const id of shownIds) {
    const row = rows.get(id);
    const key = row ? threadKeyFor(index, row) : null;
    const ts = row ? Date.parse(row.ts) : NaN;
    if (key == null || !Number.isFinite(ts)) continue;
    const g = byKey.get(key);
    // Distinct messages, not ids: the thread keeps one entry per message and
    // the brief may show a later copy of it.
    if (!g) byKey.set(key, { first: id, times: [ts], msgs: new Set([messageHash(row)]) });
    else { g.times.push(ts); g.msgs.add(messageHash(row)); }
  }
  const out = [];
  for (const [key, g] of byKey) {
    // Near any shown message, not between the first and the last of them:
    // two hits months apart do not make everything in between "nearby".
    const ids = new Set();
    for (const ts of g.times) for (const id of threadIds(index, [key], { fromMs: ts - nearbyMs, toMs: ts + nearbyMs })) ids.add(id);
    if (ids.size > g.msgs.size) out.push({ around: g.first, shown: g.msgs.size, nearby: ids.size });
  }
  return out.slice(0, max);
}
