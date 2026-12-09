// Native notifications are wake hints, never message acknowledgements. The
// connector commits its durable ID cursor only after the corresponding append.
import { watch as nativeWatch, lstatSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

export function watchLedgerFile({ path, sourceName, drain, watch = nativeWatch, stat = lstatSync,
  now = () => performance.now(), wallNow = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  minIntervalMs = 250, debounceMs = 25, retryMs = 1000, maxRetries = 3,
  onError = () => {}, onFatal = () => {}, onResult = () => {} }) {
  if (typeof drain !== 'function') throw new TypeError('drain required');
  for (const n of [minIntervalMs, debounceMs, retryMs, maxRetries]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('invalid wake bound');
  }
  const file = resolve(path);
  const root = dirname(file);
  const identity = stat(root);
  if (!identity.isDirectory() || identity.isSymbolicLink()) throw new Error(`${sourceName}_unsafe_profile`);
  let stopped = false, active = null, timer = null, scheduledAt = null, dirty = false;
  let lastStart = -Infinity, cooldownUntil = -Infinity, failures = 0, retryPending = false;
  const observers = [];
  let causes = new Set(['startup']), nativeSignals = 0, sequence = 0, lastReconcile = null;
  const record = (success, started, wake) => ({sequence, causes:wake.causes, nativeSignals:wake.nativeSignals,
    success, durationMs:Math.max(0, now()-started)});
  const safe = (fn, value) => { try { fn(value); } catch {} };
  function schedule(delay = debounceMs) {
    if (stopped || active || timer !== null || !dirty) return;
    // First event sets the timer; subsequent events never postpone it.
    const wait = Math.max(delay, lastStart + minIntervalMs - now(), cooldownUntil - now(), 0);
    scheduledAt = wallNow() + wait;
    timer = setTimer(run, wait);
  }
  function wake() {
    if (stopped) return;
    causes.add('filesystem'); nativeSignals = Math.min(1000000, nativeSignals+1);
    dirty = true;
    schedule();
  }
  async function run() {
    timer = null; scheduledAt = null;
    if (stopped || active || !dirty) return;
    dirty = false;
    retryPending = false;
    lastStart = now();
    sequence = Math.min(Number.MAX_SAFE_INTEGER, sequence+1);
    const wake = {causes:[...causes],nativeSignals}; causes = new Set(); nativeSignals = 0;
    active = Promise.resolve().then(drain);
    try {
      const result = await active;
      if (result?.retryable) throw new Error(`${sourceName}_drain_failed`);
      if (result?.hasMore) { dirty = true; causes.add('continuation'); }
      failures = 0;
      lastReconcile = record(true,lastStart,wake);
      try { onResult(result,lastReconcile); } catch {}
    } catch {
      failures++;
      lastReconcile = record(false,lastStart,wake);
      safe(onError, `${sourceName}_drain_failed`);
      // Finite retries are causally attached to a failed drain, not a scan
      // interval. After exhaustion only a new native event/start can retry.
      if (!stopped && failures <= maxRetries) { dirty = true; retryPending = true; causes.add('retry'); }
    } finally {
      // Reserve nine times this drain's measured wall duration as rest. Under
      // continuous hints, drain wall time is at most10% of start-to-start time.
      // Only a pending causal wake allocates a timer; quiet idle still has none.
      cooldownUntil = now() + 9 * Math.max(0, now() - lastStart);
      active = null;
      if (!stopped && dirty) schedule(retryPending ? retryMs : debounceMs);
    }
  }
  function fatal() {
    if (stopped) return;
    void stop();
    safe(onFatal, `${sourceName}_observer_failed`);
  }
  async function stop() {
    stopped = true; dirty = false;
    if (timer !== null) clearTimer(timer);
    timer = null; scheduledAt = null;
    for (const observer of observers.splice(0)) { try { observer.close(); } catch {} }
    if (active) { try { await active; } catch {} }
  }
  try {
    // Attach the directory before draining: append/create/rename of the staging
    // file stays observable even when its inode changes. Ignore sibling churn.
    const tree = watch(root, { recursive: false }, (_event, filename) => {
      if (filename == null || String(filename) === basename(file)) wake();
    });
    observers.push(tree); tree.on('error', fatal);
    const parent = watch(dirname(root), { recursive: false }, (_event, filename) => {
      if (filename == null || String(filename) === basename(root)) {
        try {
          const current = stat(root);
          if (!current.isDirectory() || current.isSymbolicLink() ||
              current.dev !== identity.dev || current.ino !== identity.ino) fatal();
        } catch { fatal(); }
      }
    });
    observers.push(parent); parent.on('error', fatal);
    const attached = stat(root);
    if (!attached.isDirectory() || attached.isSymbolicLink() ||
        attached.dev !== identity.dev || attached.ino !== identity.ino)
      throw new Error(`${sourceName}_changed_during_attach`);
  } catch (error) {
    void stop();
    throw error;
  }
  // Attach before initial reconciliation to cover changes during the snapshot.
  dirty = true; schedule(0);
  return { stop, wake, status: () => ({ stopped, active: active !== null, dirty,
    scheduled: timer !== null, nextScheduledAt: timer !== null ? scheduledAt : null,
    retryState: stopped ? 'none' : timer !== null && failures > 0 ? (retryPending ? 'scheduled' : 'event_pending') :
      failures > maxRetries && !active ? 'exhausted' : 'none', failures, lastReconcile, observers: observers.length }) };
}
