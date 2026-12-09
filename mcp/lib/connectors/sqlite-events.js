// SQLite/WAL and media notifications are hints, never message acknowledgements.
// Fixed native subscriptions; no directory enumeration or idle source scans.
import { watch as nativeWatch, lstatSync } from 'node:fs';
import { createSqliteFileWatches } from './sqlite-file-watches.js';
import { basename, dirname, resolve, relative, sep } from 'node:path';

export function watchSqliteInputs({ dbPath, mediaRoot, pauseFlag, voiceEnabled = false, additionalPaths = [], sourceName = "sqlite", drain,
  watch = nativeWatch, stat = lstatSync, now = () => performance.now(), epochNow = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout, minIntervalMs = 1000,
  debounceMs = 25, retryMs = 1000, maxRetries = 3, onError = () => {}, onFatal = () => {}, onResult = () => {} }) {
  if (typeof drain !== 'function') throw new TypeError('drain required');
  for (const n of [minIntervalMs, debounceMs, retryMs, maxRetries])
    if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('invalid wake bound');
  if (!Array.isArray(additionalPaths) || additionalPaths.length > 8 || additionalPaths.some(p => typeof p !== 'string' || !p)) throw new TypeError('invalid additional input paths');
  additionalPaths = [...new Set(additionalPaths.map(p => resolve(p)))];
  const observers = [], anchors = [];
  const db = resolve(dbPath);
  const files = createSqliteFileWatches({dbPath:db,additionalPaths,watch,stat,onChange:nativeWake,onRescan:wake,onFatal:fatal});
  let stopped = false, active = null, timer = null, timerAt = null, dirty = false;
  let eligible = -Infinity, failures = 0, retryDue = null, durableDue = null;
  let causes = new Set(['startup']), nativeSignals = 0, sequence = 0;
  let lastReconcile = null, lastSourceProgress = null, timerRetry = false;
  const safe = (fn, ...args) => { try { fn(...args); } catch {} };
  function schedule() {
    if (stopped || active) return;
    const causal = dirty ? now() + debounceMs : retryDue;
    const deadline = durableDue == null ? null : now() + Math.max(0, durableDue - epochNow());
    const dates = [causal, deadline].filter(x => x != null);
    const at = dates.length ? Math.max(eligible, Math.min(...dates)) : null;
    if (timer !== null && at !== null && timerAt <= at) return;
    if (timer !== null) clearTimer(timer);
    timer = null; timerAt = null;
    if (at !== null) {
      timerRetry = (deadline !== null && deadline <= at) || (!dirty && retryDue !== null && retryDue <= at);
      timerAt = at; timer = setTimer(run, Math.max(0, at - now())); }
  }
  function wake() { if (!stopped) { dirty = true; schedule(); } }
  function nativeWake() {
    if (stopped) return;
    causes.add('filesystem');
    nativeSignals = Math.min(1_000_000, nativeSignals + 1);
    wake();
  }
  async function run() {
    timer = null; timerAt = null;
    if (stopped || active) return;
    const started = now();
    // Both durable obligation deadlines and failed-page retries use the
    // protocol's retry cause. A native hint can preempt a future retry.
    if (timerRetry || (retryDue !== null && retryDue <= started) ||
        (durableDue !== null && durableDue <= epochNow())) causes.add('retry');
    const runCauses = [...causes], runSignals = nativeSignals;
    sequence++; causes = new Set(); nativeSignals = 0; timerRetry = false;
    dirty = false; retryDue = null; durableDue = null;
    let result;
    function record(success) {
      lastReconcile = {sequence, causes:runCauses, nativeSignals:runSignals,
        success, durationMs:Math.max(0, now() - started)};
      if (result?.appended > 0) lastSourceProgress = {at:epochNow(), reconcile:lastReconcile};
    }
    active = Promise.resolve().then(drain);
    try {
      result = await active;
      // Durable source obligations survive a fail-soft result with errors.
      if (Number.isFinite(result?.retryAt)) durableDue = result.retryAt;
      if (result?.retryable || result?.errors > 0) throw new Error(`${sourceName}_drain_failed`);
      failures = 0;
      if (result?.hasMore) { dirty = true; causes.add('continuation'); }
      if (Number.isFinite(result?.retryAt)) durableDue = result.retryAt;
      record(true);
      safe(onResult, result, lastReconcile);
    } catch {
      record(false);
      safe(onError, `${sourceName}_drain_failed`);
      // Retry only a known failed drain. Exhaustion waits for a native hint or
      // restart, rather than silently turning into periodic empty SQL scans.
      if (++failures <= maxRetries) retryDue = now() + retryMs * 2 ** (failures - 1);
    } finally {
      eligible = Math.max(started + minIntervalMs, now() + 9 * Math.max(0, now() - started));
      active = null; schedule();
    }
  }
  async function stop() {
    stopped = true; dirty = false; retryDue = durableDue = null;
    if (timer !== null) clearTimer(timer);
    timer = null; timerAt = null;
    files.close();
    for (const observer of observers.splice(0)) { try { observer.close(); } catch {} }
    if (active) { try { await active; } catch {} }
  }
  function fatal() { if (!stopped) { void stop(); safe(onFatal, `${sourceName}_observer_failed`); } }
  function check(anchor) {
    const current = stat(anchor.path);
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== anchor.identity.dev || current.ino !== anchor.identity.ino)
      throw new Error(`${sourceName}_observer_root_changed`);
  }
  // Missing descendants are covered by a recursive subscription on the nearest
  // existing ancestor. No global filesystem fallback: callers must provision
  // each input's parent within at most one absent path component.
  function attach(target, tree = false, names = null) {
    const desired = tree ? resolve(target) : dirname(resolve(target));
    let path = desired, identity, missing = 0;
    while (true) {
      try { identity = stat(path); break; }
      catch (e) { if (e.code !== 'ENOENT' || ++missing > 1 || dirname(path) === path) throw e; path = dirname(path); }
    }
    if (!identity.isDirectory() || identity.isSymbolicLink()) throw new Error(`unsafe_${sourceName}_input_root`);
    const anchor = {path, identity}; anchors.push(anchor);
    const observer = watch(path, {recursive: tree || missing > 0}, (_event, filename) => {
      if (filename == null) { try { files.refresh(); nativeWake(); } catch { fatal(); } return; }
      const changed = resolve(path, String(filename));
      if (tree) {
        const rel = relative(resolve(target), changed);
        if (rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep))) nativeWake();
        // Creation of an absent intermediate ancestor is also a causal hint.
        else if (resolve(target).startsWith(changed + sep)) nativeWake();
      } else if ((names || [basename(target)]).some(name => changed === resolve(desired, name))
        || desired.startsWith(changed + sep) || changed === desired) {
          try { files.refresh(); nativeWake(); } catch { fatal(); }
        }
    });
    observers.push(observer); observer.on('error', fatal);
    const guard = watch(dirname(path), {recursive:false}, (_event, filename) => {
      if (filename != null && String(filename) !== basename(path)) return;
      try { check(anchor); } catch { fatal(); }
    });
    observers.push(guard); guard.on('error', fatal);
  }
  try {
    // Read-only SQLite connections update SHM reader coordination. SHM is
    // not committed content: watching it would wake on our own SELECT.
    attach(db, false, [basename(db), `${basename(db)}-wal`, `${basename(db)}-journal`]);
    if (voiceEnabled) { attach(mediaRoot, true); attach(pauseFlag); }
    for (const path of additionalPaths) attach(path);
    files.refresh();
    for (const anchor of anchors) check(anchor);
  } catch (error) { void stop(); throw error; }
  dirty = true; schedule();
  return {wake, stop, status: () => ({stopped, active: active !== null, dirty, failures,
    lastReconcile, lastSourceProgress, scheduled: timer !== null, nextScheduledAt: timerAt == null ? null : epochNow() + Math.max(0, timerAt - now()), retryAt: durableDue, durableRetryAt: durableDue,
    retryState: stopped ? 'none' : timer !== null && failures > 0 ? 'scheduled' : failures > maxRetries ? 'exhausted' : 'none', observers: observers.length + files.size()})};
}
