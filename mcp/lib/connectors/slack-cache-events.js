// Native notifications are wake hints, never message acknowledgements. The
// connector commits its durable ID cursor only after the corresponding append.
import { watch as nativeWatch, lstatSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createSlackFileWatches } from './slack-cache-file-watches.js';
import { basename, dirname, resolve, sep } from 'node:path';

export function watchSlackCache({ profile, drain, watch = nativeWatch, stat = lstatSync,
  now = () => performance.now(), wallNow = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  minIntervalMs = 60000, debounceMs = 250, retryMs = 1000, maxRetries = 3,
  onError = () => {}, onFatal = () => {}, onResult = () => {} }) {
  if (typeof drain !== 'function') throw new TypeError('drain required');
  for (const n of [minIntervalMs, debounceMs, retryMs, maxRetries]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('invalid wake bound');
  }
  const root = resolve(profile);
  const identity = stat(root);
  if (!identity.isDirectory() || identity.isSymbolicLink()) throw new Error('slack_cache_unsafe_profile');
  let stopped = false, active = null, timer = null, scheduledAt = null, dirty = false;
  let lastStart = -Infinity, cooldownUntil = -Infinity, failures = 0, retryPending = false;
  const observers = [];
  const files = createSlackFileWatches({root, watch, onChange:wake, onFatal:fatal});
  let causes = new Set(['startup']), nativeSignals = 0, sequence = 0, lastReconcile = null, lastSourceProgress = null;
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
    let attached;
    try {
      const current = stat(root);
      if (current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino)
        throw new Error('slack_cache_profile_replaced');
      attached = files.refresh();
    } catch { fatal(); return; }
    // libuv installs pending vnode subscriptions at its next I/O turn. Let the
    // loop pass through I/O before taking the snapshot that covers attachment.
    active = attached ? nextTurn().then(nextTurn).then(() => stopped ? {} : drain()) : Promise.resolve().then(drain);
    let result;
    function complete(success) {
      lastReconcile = record(success,lastStart,wake);
      if (result?.appended > 0) lastSourceProgress = {at:wallNow(),reconcile:lastReconcile};
    }
    try {
      result = await active;
      if (result?.errors) throw new Error('slack_cache_drain_failed');
      failures = 0;
      if (result?.hasMore) { dirty = true; causes.add('continuation'); }
      complete(true);
      try { onResult(result,lastReconcile); } catch {}
    } catch {
      failures++;
      complete(false);
      safe(onError, 'slack_cache_drain_failed');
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
    safe(onFatal, 'slack_cache_observer_failed');
  }
  async function stop() {
    stopped = true; dirty = false;
    if (timer !== null) clearTimer(timer);
    timer = null; scheduledAt = null;
    files.close();
    for (const observer of observers.splice(0)) { try { observer.close(); } catch {} }
    if (active) { try { await active; } catch {} }
  }
  try {
    // Observe the stable profile, including future IndexedDB children. Watching
    // only existing DB leaves loses rename/recreation and newly loaded history.
    const tree = watch(root, { recursive: true }, (_event, filename) => {
      const name = filename == null ? null : String(filename);
      if (name === null || name === 'IndexedDB') { files.hint(name); wake(); return; }
      const stem = `IndexedDB${sep}https_app.slack.com_0.indexeddb`;
      if (!['.leveldb', '.blob'].some(suffix => name === stem + suffix ||
          name.startsWith(stem + suffix + sep))) return;
      if (['LOCK', 'LOG', 'LOG.old'].includes(basename(name))) {
        if (_event === 'rename' && files.hintNamespace(name)) wake();
        return;
      }
      files.hint(name);
      wake();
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
    // Close the registration gap: the profile may have been replaced after
    // recursive attachment but before its parent watcher became active.
    const attached = stat(root);
    if (!attached.isDirectory() || attached.isSymbolicLink() ||
        attached.dev !== identity.dev || attached.ino !== identity.ino) {
      throw new Error('slack_cache_profile_changed_during_attach');
    }
  } catch (error) {
    void stop();
    throw error;
  }
  // Attach before initial reconciliation to cover changes during the snapshot.
  dirty = true; schedule(0);
  return { stop, status: () => ({ stopped, active: active !== null, dirty,
    scheduled: timer !== null, nextScheduledAt: timer !== null ? scheduledAt : null,
    retryState: stopped ? 'none' : timer !== null && failures > 0 ? (retryPending ? 'scheduled' : 'event_pending') :
      failures > maxRetries && !active ? 'exhausted' : 'none', failures, lastReconcile, lastSourceProgress, observers: observers.length + files.size(), coverageIncomplete: files.partial() }) };
}
