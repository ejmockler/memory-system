// Closed diagnostic vocabulary; never serialize caller error messages or paths.
export const EVENT_RUNNER_SOURCES = Object.freeze([
  'slack', 'telegram', 'whatsapp', 'imessage', 'mail', 'screentime', 'codex-cli', 'git-log',
]);
export const TASK_KEYS = Object.freeze([
  ...EVENT_RUNNER_SOURCES,
  '@classify', '@thread', '@project', '@bm25', '@engagement', '@lag', '@index', '@policy',
]);
const FAILURE_KINDS = new Set([
  'worker_failed', 'worker_invalid_result', 'worker_no_result',
  'no_cursor_progress', 'derived_result_rejected',
]);
export function failureKind(value) {
  return FAILURE_KINDS.has(value) ? value : 'unclassified';
}
export function taskFailure(kind) {
  const safeKind = failureKind(kind);
  const message = safeKind === 'derived_result_rejected' ? 'derived_work_failed' :
    safeKind.startsWith('worker_') ? 'derived_' + safeKind : safeKind;
  return Object.assign(new Error(message), {taskFailureKind: safeKind});
}
export function projectTaskFailures(values, omitted = 0) {
  const retained = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values.slice(0, TASK_KEYS.length) : []) {
    if (!TASK_KEYS.includes(value?.task) || seen.has(value.task) ||
        !Number.isSafeInteger(value.failures) || value.failures <= 0) continue;
    seen.add(value.task);
    retained.push({task: value.task, failures: Math.min(value.failures, 1000000),
      kind: failureKind(value.kind),
      lastFailureAt: Number.isFinite(value.lastFailureAt) && value.lastFailureAt >= 0 ? value.lastFailureAt : null});
  }
  // Input is newest-first from the owner. Preserve order through repeated wire projection.
  const inherited = Number.isSafeInteger(omitted) && omitted >= 0 ? omitted : 0;
  return {taskFailures: retained.slice(0, 4),
    omittedTaskFailures: Math.min(TASK_KEYS.length - 4, inherited + Math.max(0, retained.length - 4))};
}
