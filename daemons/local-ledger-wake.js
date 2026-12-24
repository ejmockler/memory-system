import { TASK_KEYS, failureKind, taskFailure, projectTaskFailures } from '../mcp/lib/connectors/task-failures.js';
// One bounded fair queue for configured local ledgers; native hints and durable
// progress are the only source-drain triggers. Named maintenance jobs follow their durable inputs.
import { watch as nativeWatch, lstatSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { watchOptionalFiles } from './optional-file-wake.js';

export function startLocalLedgerWake({ sources, directory, cursorDirectory, policyPath, blocked = () => false, drain,
  jobs = {}, jobFloors = {}, jobLanes = {}, laneShares = {main:0.1}, ledgerJobs = [], sourceJobs = [], cursorJobs = [], jobFiles = [], optionalFileRoot,
  watch = nativeWatch, stat = lstatSync, now = () => performance.now(),
  setTimer = setTimeout, clearTimer = clearTimeout, minIntervalMs = 250,
  debounceMs = 25, retryMs = 1000, maxRetries = 3,
  onError = () => {}, onFatal = () => {} }) {
  for (const n of [minIntervalMs, debounceMs, retryMs, maxRetries])
    if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('invalid wake bound');
  if (!Array.isArray(sources) || sources.length > 128 || !sources.length ||
      new Set(sources).size !== sources.length || sources.some(s => typeof s !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(s)))
    throw new TypeError('invalid bounded source set');
  const policyRoot = policyPath == null ? null : dirname(resolve(policyPath));
  const policyName = policyPath == null ? null : basename(policyPath);
  const policyIdentity = policyRoot == null ? null : stat(policyRoot);
  if (policyIdentity && (!policyIdentity.isDirectory() || policyIdentity.isSymbolicLink())) throw new Error('unsafe_policy_directory');
  const jobNames = Object.keys(jobs);
  if (jobNames.length > 16 || jobNames.some(n => !/^@[a-z][a-z0-9-]*$/.test(n) || n === '@policy' || typeof jobs[n] !== 'function') ||
      [...ledgerJobs, ...sourceJobs, ...cursorJobs].some(n => !jobNames.includes(n)) || jobFiles.flatMap(f => f.tasks).some(n => !jobNames.includes(n) && !sources.includes(n)) || jobFiles.length > 8) throw new TypeError('invalid bounded job set');
  const fileRoots = [...new Set(jobFiles.filter(f => !f.optional).map(f => dirname(resolve(f.path))))].map(path => ({path, identity:stat(path)}));
  for (const {identity:i} of fileRoots) if (!i.isDirectory() || i.isSymbolicLink()) throw new Error('unsafe_job_directory');
  const tasks = [...sources, '@policy', ...jobNames];
  const laneNames = Object.keys(laneShares);
  if (!laneNames.includes('main') || laneNames.length > 2 || Object.values(laneShares).some(s => !Number.isFinite(s) || s <= 0 || s > 0.1) || Object.values(laneShares).reduce((a,b)=>a+b,0) > 0.100000001 || Object.entries(jobLanes).some(([n,l])=>!jobNames.includes(n)||!laneNames.includes(l)) || Object.entries(jobFloors).some(([n,f])=>!jobNames.includes(n)||!Number.isSafeInteger(f)||f<0)) throw new TypeError('invalid lane cost/floor bounds');
  const laneOf = name => jobLanes[name] || 'main';
  const eligible = new Map(laneNames.map(l => [l,0]));
  const nextAllowed = new Map(tasks.map(t => [t,0]));

  const states = new Map(sources.map(source => [source, { dirty: false, due: 0, failures: 0, wasBlocked: blocked(source) }]));
  for (const name of ['@policy', ...jobNames]) states.set(name, {dirty:false,due:0,failures:0,wasBlocked:false});
  // Maintenance may run between any two source batches. Each lane must
  // retain its own place in its queue when the other lane dispatches.
  const laneTasks = laneNames.map(lane => tasks.filter(name => laneOf(name) === lane));
  const nextTask = laneNames.map(() => 0);
  let nextLane = 0;
  function takeReadyTask(time) {
    for (let i = 0; i < laneNames.length; i++) {
      const laneIndex = (nextLane + i) % laneNames.length;
      const lane = laneNames[laneIndex];
      if (active.has(lane) || time < eligible.get(lane)) continue;
      const names = laneTasks[laneIndex];
      for (let step = 0; step < names.length; step++) {
        const index = (nextTask[laneIndex] + step) % names.length;
        const name = names[index];
        const state = states.get(name);
        if (!state.dirty || time < nextAllowed.get(name) || time < state.due) continue;
        nextTask[laneIndex] = (index + 1) % names.length;
        nextLane = (laneIndex + 1) % laneNames.length;
        return name;
      }
    }
    return null;
  }
  const root = resolve(directory), identity = stat(root);
  const cursorRoot = cursorDirectory == null ? null : resolve(cursorDirectory);
  const cursorIdentity = cursorRoot == null ? null : stat(cursorRoot);
  if (cursorIdentity && (!cursorIdentity.isDirectory() || cursorIdentity.isSymbolicLink())) throw new Error('unsafe_cursor_directory');
  if (!identity.isDirectory() || identity.isSymbolicLink()) throw new Error('unsafe_sources_directory');
  const activeTasks = new Set();
  let lastSuccessfulReconcileAt = null;
  let lastCursorProgressAt = null;
  let lastReconcile = null;
  let sequence = 0;
  let stopped = false, active = new Map(), timer = null, timerAt = null;
  const observers = [];
  const safe = (fn, v) => { try { fn(v); } catch {} };
  function schedule() {
    if (stopped) return;
    const pending = [...states].filter(([n,s]) => s.dirty && !active.has(laneOf(n)));
    const dates = pending.map(([n,s]) => Math.max(now(), eligible.get(laneOf(n)), nextAllowed.get(n), s.due));
    const at = dates.length ? Math.min(...dates) : null;
    // Retain an already earlier timer: hints never allocate once per event.
    if (timer !== null && at !== null && timerAt <= at) return;
    if (timer !== null) clearTimer(timer);
    timer = null; timerAt = null;
    if (at !== null) { timerAt = at; timer = setTimer(run, Math.min(2 ** 31 - 1, Math.max(0, at - now()))); }
  }
  function wake(source, companionOnly = false) {
    if (stopped) return;
    for (const name of source == null ? sources : [source]) {
      const state = states.get(name); if (!state) continue;
      state.companionOnly = state.dirty ? state.companionOnly && companionOnly : companionOnly;
      state.due = state.dirty ? Math.min(state.due, now() + debounceMs) : now() + debounceMs;
      state.dirty = true;
    }
    schedule();
  }
  function policyChanged(source) {
    for (const name of source == null ? sources : [source]) {
      const state = states.get(name); if (!state) continue;
      try {
        const next = blocked(name);
        if (state.wasBlocked && !next) wake(name);
        state.wasBlocked = next;
      } catch { safe(onError, 'watermark_policy_check_failed'); }
    }
  }
  // Companion notifications may be the only named event in a coalesced native
  // batch. Recheck the ledger once per scheduled turn, not once per raw hint.
  const observedSource = new Map();
  function sourceSignature(source) {
    try { const s = stat(resolve(root, source + '.jsonl'));
      if (!s.isFile() || s.isSymbolicLink()) throw new Error('unsafe_source_file');
      return `${s.dev}:${s.ino}:${s.size}`;
    } catch (error) { if (error.code === 'ENOENT') return 'absent'; throw error; }
  }
  async function run() {
    timer = null; timerAt = null;
    if (stopped) return;
    const source = takeReadyTask(now());
    if (source == null) { schedule(); return; }
    const state = states.get(source);
    const companionOnly = state.companionOnly;
    state.dirty = false; state.companionOnly = false;
    const start = now();
    const lane = laneOf(source);
    nextAllowed.set(source,start+(jobFloors[source] || 0));
    const work = Promise.resolve().then(async () => {
      if (!sources.includes(source)) return source === '@policy' ? policyChanged() : jobs[source]();
      const signature = source === 'slack' ? sourceSignature(source) : null;
      if (companionOnly && observedSource.get(source) === signature) return {};
      if (companionOnly) for (const job of sourceJobs) wake(job);
      const result = await drain(source);
      if (source === 'slack') observedSource.set(source, signature);
      return result;
    });
    active.set(lane, work);
    activeTasks.add(source);
    schedule(); // An independent lane can run while a bounded child is active.
    try {
      const result = await work;
      if (result?.backlog && !result?.progress && !result?.blocked) throw taskFailure('no_cursor_progress');
      // Durable source progress remains true even if a later policy check fails.
      if (sources.includes(source) && result?.progress) lastCursorProgressAt = Date.now();
      if (Number.isFinite(result?.nextDelayMs) && result.nextDelayMs > 0 && !result?.blocked) {
        const due = now() + result.nextDelayMs;
        state.due = state.dirty ? Math.min(state.due, due) : due;
        state.dirty = true;
      }
      if (sources.includes(source)) state.wasBlocked = blocked(source);
      // A committed byte advance authorizes another bounded batch. No new
      // notification is needed for the remainder of an already observed tail.
      if (result?.backlog && result?.progress && !result?.blocked) {
        state.dirty = true; state.companionOnly = false; state.due = now();
      }
      state.failures = 0; state.failureKind = null; state.lastFailureAt = null;
      lastSuccessfulReconcileAt = Date.now();
      lastReconcile = { sequence: ++sequence, success: true, durationMs: Math.max(0, now() - start) };
    } catch (error) {
      state.failureKind = failureKind(error?.taskFailureKind);
      state.failureOrder = sequence + 1;
      state.lastFailureAt = Date.now();
      state.companionOnly = false;
      lastReconcile = { sequence: ++sequence, success: false, durationMs: Math.max(0, now() - start) };
      safe(onError, 'local_watermark_drain_failed');
      const due = [];
      if (++state.failures <= maxRetries) due.push(now() + retryMs * 2 ** (state.failures - 1));
      // This is a retained-input transition, not an additional failure retry.
      // Native hints that arrived in-flight retain their earlier causal wake.
      if (Number.isFinite(error?.nextDelayMs) && error.nextDelayMs > 0)
        due.push(now() + error.nextDelayMs);
      if (state.dirty) due.push(state.due);
      if (due.length) { state.dirty = true; state.due = Math.min(...due); }
    } finally {
      eligible.set(lane,Math.max(start + minIntervalMs, now() + (1/laneShares[lane]-1) * Math.max(0, now() - start)));
      active.delete(lane);
      activeTasks.delete(source);
      schedule();
    }
  }
  async function stop() {
    stopped = true; for (const state of states.values()) state.dirty = false;
    if (timer !== null) clearTimer(timer);
    timer = null;
    for (const o of observers.splice(0)) { try { o.close(); } catch {} }
    await Promise.allSettled([...active.values()]);
  }
  function fatal() { if (!stopped) { void stop(); safe(onFatal, 'local_watermark_observer_failed'); } }
  try {
    const ledgerNames = new Map(sources.map(source => [source + '.jsonl', source]));
    const observer = watch(root, (_event, filename) => {
      const name = filename == null ? null : String(filename);
      const source = ledgerNames.get(name);
      if (name == null || source !== undefined) {
        for (const job of sourceJobs) wake(job);
        wake(source);
      } else if (ledgerNames.has('slack.jsonl') && /^slack\.jsonl\.(?:reconcile\.json|append-intent)(?:\.tmp\.[0-9a-f]+)?$/.test(name)) {
        wake('slack', true);
      }
    });
    observers.push(observer); observer.on('error', fatal);
    const parent = watch(dirname(root), (_event, filename) => {
      const named = filename == null ? null : String(filename);
      if (named !== null && named !== basename(root) && (!cursorRoot || named !== basename(cursorRoot))) return;
      try {
        for (const [path, original] of [[root, identity], ...(cursorRoot ? [[cursorRoot, cursorIdentity]] : [])]) {
          const current = stat(path);
          if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== original.ino || current.dev !== original.dev) fatal();
        }
      } catch { fatal(); }
    });
    observers.push(parent); parent.on('error', fatal);
    if (policyRoot) {
      const policy = watch(policyRoot, (_event, filename) => {
        if (filename == null || String(filename) === policyName) { wake('@policy'); for (const job of ledgerJobs) wake(job); }
      });
      observers.push(policy); policy.on('error', fatal);
      const policyParent = watch(dirname(policyRoot), (_event, filename) => {
        if (filename != null && String(filename) !== basename(policyRoot)) return;
        try { const current = stat(policyRoot);
          if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== policyIdentity.ino || current.dev !== policyIdentity.dev) fatal();
        } catch { fatal(); }
      });
      observers.push(policyParent); policyParent.on('error', fatal);
    }
    if (cursorRoot) {
      if (dirname(cursorRoot) !== dirname(root)) throw new Error('cursor_parent_mismatch');
      const cursor = watch(cursorRoot, (_event, filename) => {
        if (filename == null || (String(filename).endsWith('.json') && sources.includes(String(filename).slice(0, -5)))) { wake('@policy'); for (const job of cursorJobs) wake(job); }
      });
      observers.push(cursor); cursor.on('error', fatal);
    }
    for (const {path, identity:original} of fileRoots) {
      const observer = watch(path, (_event, filename) => {
        for (const f of jobFiles) if (dirname(resolve(f.path)) === path && (filename == null || String(filename) === basename(f.path) || (f.suffixPrefixes?.some(suffix=>String(filename).startsWith(basename(f.path)+suffix))))) for (const job of f.tasks) wake(job);
      });
      observers.push(observer); observer.on('error', fatal);
      const parent = watch(dirname(path), (_event, filename) => {
        if (filename != null && String(filename) !== basename(path)) return;
        try { const current = stat(path);
          if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== original.ino || current.dev !== original.dev) fatal();
        } catch { fatal(); }
      });
      observers.push(parent); parent.on('error', fatal);
    }
    if (jobFiles.some(f => f.optional)) observers.push(watchOptionalFiles({anchor:optionalFileRoot, files:jobFiles.filter(f => f.optional), wake, onFatal:fatal, watch, stat}));
    // Close the attachment race: registration on a retired inode is not coverage.
    for (const [path, original] of [[root, identity], ...(cursorRoot ? [[cursorRoot, cursorIdentity]] : []), ...(policyRoot ? [[policyRoot, policyIdentity]] : []), ...fileRoots.map(f => [f.path,f.identity])]) {
      const current = stat(path);
      if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== original.ino || current.dev !== original.dev) throw new Error('observer_root_changed_during_attachment');
    }
  } catch (error) { void stop(); throw error; }
  // Attach before startup recovery: covers data appended during initial drain.
  for (const source of [...sources, ...jobNames]) { const state = states.get(source); state.dirty = true; state.due = now(); } schedule();
  // Optional watcher count methods read their in-memory observer collection.
  const watcherCount = () => observers.reduce((count, observer) =>
    count + (observer.count ? observer.count() : 1), 0);

  function healthStatus() {
    let failures = 0;
    let pending = false;
    let failedWorkPending = false;
    let soonestRetry = Infinity;
    for (const [name, state] of states) {
      failures += state.failures;
      pending ||= state.dirty;
      if (state.failures === 0) continue;
      failedWorkPending ||= state.dirty || activeTasks.has(name);
      if (state.dirty && !active.has(laneOf(name))) {
        const due = Math.max(state.due, nextAllowed.get(name), eligible.get(laneOf(name)));
        soonestRetry = Math.min(soonestRetry, due);
      }
    }
    const scheduled = timer !== null;
    const backoff = scheduled && Number.isFinite(soonestRetry);
    let retryState = 'none';
    if (failures > 0) {
      retryState = 'exhausted';
      if (failedWorkPending) retryState = 'event_pending';
      if (backoff) retryState = 'scheduled';
    }
    const monotonicNow = now();
    const wallNow = Date.now();
    const deadline = due => wallNow + Math.max(0, due - monotonicNow);
    const count = watcherCount();
    return {
      runState: stopped ? 'stopping' : 'ready',
      watcherReady: !stopped && count > 0,
      watcherCount: count,
      watcherError: stopped ? 'observer_failed' : 'none',
      running: active.size > 0,
      pending,
      backoff,
      consecutiveFailures: failures,
      nextScheduledAt: scheduled ? deadline(timerAt) : null,
      nextRetryAt: backoff ? deadline(soonestRetry) : null,
      retryState,
      ...projectTaskFailures([...states]
        .filter(([name, state]) => TASK_KEYS.includes(name) && state.failures > 0)
        .sort((a, b) => b[1].failureOrder - a[1].failureOrder)
        .map(([task, state]) => ({task, failures: state.failures, kind: state.failureKind, lastFailureAt: state.lastFailureAt}))),
      lastSuccessfulReconcileAt,
      lastCursorProgressAt,
      lastReconcile,
    };
  }
  return { wake, stop, healthStatus,
    status: () => ({ stopped, active: active.size > 0, activeLanes: [...active.keys()], dirty: [...states.values()].some(s => s.dirty),
      timer: timer !== null, sources: Object.fromEntries([...states].map(([name,s]) => [name, {dirty:s.dirty,failures:s.failures}])), observers: watcherCount() }) };
}

// Keep lease heartbeat live while an owned graceful drain completes. Actual
// ownership loss bypasses this helper and hard-exits without releasing a lock.
export async function finishOwnedLedgerShutdown({ stop, clearHeartbeat, releaseLock }) {
  await stop();
  clearHeartbeat();
  releaseLock();
}

// Always attempt endpoint cleanup, including a failed scheduler shutdown. The
// caller retains the ownership file on failure and exits for dead-owner recovery.
export async function stopWatermarkObservers(runner, health) {
  try { await runner?.stop(); } finally { await health?.close(); }
}
