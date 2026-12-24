// replay-overlay.js — E1 (memory-relations R8): the read-only overlay data
// root + goldset loaders behind mcp/scripts/run-recall-replay.mjs.
//
// WHAT THIS IS
//   The replay harness drives the REAL dispatch-routed memory_recall handler
//   against the live data. That handler WRITES on every call, so it can never
//   be pointed at the live ledgers/policy/storage directly:
//     - ledgers/recall.jsonl          appendRecallEvent (recall-log.js), opened
//                                     O_APPEND|O_NOFOLLOW — a SYMLINKED
//                                     recall.jsonl fails ELOOP and the handler
//                                     returns INTERNAL_ERROR;
//     - ledgers/memory.jsonl          recall-feedback-emitter.js appends one
//                                     policy row per recall (fire-and-forget,
//                                     errors swallowed);
//     - policy/damping-log.jsonl      damping-log.js appends surfacing rows;
//     - policy/recall-context.json    tmp + rename sidecar;
//     - storage/*.cache.json, ledgers/memory.jsonl.offsets
//                                     tmp + rename cache rebuilds;
//     - storage/telemetry/embed-cost-<day>.jsonl, telemetry/telemetry.ndjson
//                                     appends.
//   Because memory.jsonl (3.8 GB) is itself an APPEND target, a symlink
//   overlay cannot isolate it (an append follows the link into the live
//   file), and copying it is not acceptable. The overlay therefore CLONES the
//   redirected directories with APFS clonefile(2) (`cp -c`): O(1) per file,
//   copy-on-write, mtime-preserving (so every mtime-keyed cache validates
//   exactly as it does against the live tree), and every write — append,
//   in-place or atomic rename — lands on overlay-local blocks. If clonefile is
//   unavailable (non-APFS / cross-volume) buildOverlayRoot FAILS LOUDLY; it
//   never falls back to symlinks or to a full copy.
//
//   indices/ is NOT redirected: queryd.js and index-cache.js resolve it from
//   MEMORY_ROOT, which stays the live root and is only read. The one symlink
//   the overlay ever creates is storage/queryd/queryd.sock -> the live queryd
//   socket (queryd=live), because a unix socket cannot be cloned and the
//   client derives the socket path from STORAGE_DIR (queryd.js querydPaths).
//
// WRITE GUARD
//   installWriteGuard(tmpDir) wraps the write-capable node:fs entry points
//   (sync, callback and promises forms) and re-binds the ESM named exports via
//   module.syncBuiltinESMExports(), so `import { writeFileSync } from
//   "node:fs"` in any later-imported module sees the wrapper. Every write
//   target is realpath'd (following symlinks for open/append/write, the
//   parent dir for rename/unlink/mkdir) and must resolve under tmpDir;
//   anything else is recorded AND refused with code EREPLAYGUARD. The caller
//   reports the recorded list — a refused write is never silent even when the
//   library code that attempted it swallows the throw.
//
// GOLDSET LOADERS
//   loadContextualGoldset / baseFactId are moved verbatim (semantics) from
//   run-contextual-eval.mjs (loadGoldset / baseFactId), which calls main() at
//   module scope and so cannot be imported. A later node may switch that
//   script to import from here. The ranking-eval and held-out label sets carry
//   NO query text (their derived_from points at recall events that log only a
//   surrounding_context_hash), so their loaders parse the rows and report
//   replayable:false — they cannot drive a handler replay.
//
// Node stdlib only.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";

// The directories the overlay redirects, and the env var that redirects each
// (mcp/lib/config.js resolution order: per-dir env var wins over MEMORY_ROOT).
export const OVERLAY_DIRS = Object.freeze({
  ledgers: "LEDGERS_BASE_DIR",
  policy: "POLICY_BASE_DIR",
  storage: "STORAGE_BASE_DIR",
  telemetry: "TELEMETRY_BASE_DIR",
  connectors: "CONNECTORS_BASE_DIR",
});

// The keys buildOverlayRoot's env map may contain — nothing else.
export const OVERLAY_ENV_KEYS = Object.freeze([
  "MEMORY_ROOT",
  ...Object.values(OVERLAY_DIRS),
]);

// macOS sockaddr_un.sun_path is 104 bytes including the NUL; a longer socket
// path makes connect() fail EINVAL (measured: a symlinked socket under the
// session scratchpad path failed EINVAL, the same link under /private/tmp
// connected).
export const MAX_UNIX_SOCKET_PATH = 103;

export const QUERYD_SOCKET_REL = join("storage", "queryd", "queryd.sock");

// ---------------------------------------------------------------------------
// Goldset loaders.
// ---------------------------------------------------------------------------

// Roll a chunk-id (`${factId}#${k}`) back to its parent fact id. Same
// semantics as run-contextual-eval.mjs baseFactId: a bare id is unchanged.
export function baseFactId(id) {
  if (typeof id !== "string") return id;
  const h = id.indexOf("#");
  return h === -1 ? id : id.slice(0, h);
}

function readJsonlRows(path) {
  const rows = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row != null && typeof row === "object") rows.push(row);
  }
  return rows;
}

// Same semantics as run-contextual-eval.mjs loadGoldset: skip the
// contextual_eval_goldset_meta row, keep rows with a string query AND a string
// golden_fact_id. Returns { rows, meta }.
export function loadContextualGoldset(path) {
  const rows = [];
  let meta = null;
  for (const row of readJsonlRows(path)) {
    if (row.kind === "contextual_eval_goldset_meta") {
      meta = row;
      continue;
    }
    if (typeof row.query === "string" && typeof row.golden_fact_id === "string") {
      rows.push(row);
    }
  }
  return { rows, meta };
}

// held_out_label rows (shape written by build-ranking-eval-goldset.mjs and the
// held-out bootstrap): payload.expected_ids / forbidden_ids / abstain, the
// labeled recall event in derived_from[0]. No query text exists in the row or
// in the recall event it points at.
function parseHeldOutLabel(row) {
  const payload = row.payload != null && typeof row.payload === "object" ? row.payload : {};
  return {
    id: typeof row.id === "string" ? row.id : null,
    recall_id: Array.isArray(row.derived_from) && typeof row.derived_from[0] === "string"
      ? row.derived_from[0]
      : null,
    expected_ids: Array.isArray(payload.expected_ids)
      ? payload.expected_ids.filter((x) => typeof x === "string")
      : [],
    forbidden_ids: Array.isArray(payload.forbidden_ids)
      ? payload.forbidden_ids.filter((x) => typeof x === "string")
      : [],
    abstain: payload.abstain === true,
  };
}

const NOT_REPLAYABLE_REASON =
  "rows carry no query text; derived_from names a recall event, and recall.jsonl " +
  "logs only query.surrounding_context_hash (no plaintext), so the query cannot be replayed";

export function loadRankingGoldset(path) {
  const rows = [];
  let meta = null;
  for (const row of readJsonlRows(path)) {
    if (row.kind === "ranking_eval_goldset_meta") {
      meta = row;
      continue;
    }
    if (row.kind === "held_out_label") rows.push(parseHeldOutLabel(row));
  }
  return { rows, meta, replayable: false, reason: NOT_REPLAYABLE_REASON };
}

export function loadHeldOutLabels(path) {
  const rows = [];
  for (const row of readJsonlRows(path)) {
    if (row.kind === "held_out_label") rows.push(parseHeldOutLabel(row));
  }
  return { rows, meta: null, replayable: false, reason: NOT_REPLAYABLE_REASON };
}

export const GOLDSET_FILES = Object.freeze({
  contextual: "contextual-eval-goldset.jsonl",
  ranking: "ranking-eval-goldset.jsonl",
  heldout: "held-out-labels.jsonl",
});

export function loadGoldsetBySet(set, ledgersDir) {
  const file = GOLDSET_FILES[set];
  if (file == null) throw new Error(`unknown --set ${set} (contextual|ranking|heldout)`);
  const path = join(ledgersDir, file);
  if (!existsSync(path)) throw new Error(`goldset missing: ledgers/${file}`);
  if (set === "contextual") return { ...loadContextualGoldset(path), replayable: true, reason: null };
  if (set === "ranking") return loadRankingGoldset(path);
  return loadHeldOutLabels(path);
}

// The recall input for one contextual goldset row. The builder
// (build-contextual-eval-goldset.mjs) frames every query as a bare
// current_query with no conversation; agent_role "default" is the value the
// recall integration suites use for an unspecified agent.
export function surroundingContextForRow(row, time) {
  return {
    recent_turns: [],
    agent_role: "default",
    current_query: row.query,
    time,
  };
}

// ---------------------------------------------------------------------------
// Overlay root.
// ---------------------------------------------------------------------------

function cloneTree(src, dst) {
  // -c clonefile(2) (fails instead of copying when cloning is impossible),
  // -p keep mode/mtime, -R recurse. Sockets are skipped by cp with a notice.
  try {
    execFileSync("/bin/cp", ["-c", "-p", "-R", src, dst], {
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch (e) {
    const msg = e && e.stderr ? String(e.stderr).trim().split("\n").filter((l) => !/is a socket/.test(l)).join("; ") : String(e);
    if (msg.length > 0 || !existsSync(dst)) {
      throw new Error(
        `replay-overlay: clonefile copy of ${basename(src)}/ failed (${msg || "cp exited non-zero"}); ` +
          "refusing to fall back to symlinks (append targets would write through) or to a full copy",
      );
    }
  }
}

/**
 * buildOverlayRoot({ liveRoot, tmpDir, queryd }) -> { env, overlayRoot, queryd }
 *
 *   liveRoot — the data root whose ledgers/policy/storage/telemetry/connectors
 *              are cloned. indices/ (and everything else) stays read from here.
 *   tmpDir   — an EMPTY directory that receives the overlay; must be on the
 *              same APFS volume as liveRoot (clonefile).
 *   queryd   — "live": symlink overlay storage/queryd/queryd.sock to the live
 *              socket (must exist); "off": no socket in the overlay, so
 *              MEMORY_QUERYD=auto resolves to in-process index loading.
 *
 * Returns the env map (MEMORY_ROOT stays liveRoot; the *_BASE_DIR keys point
 * into tmpDir) — exactly OVERLAY_ENV_KEYS, nothing else — plus `ledger`
 * {ledger_bytes_pinned, ledger_bytes_cloned, clone}.
 */
export function buildOverlayRoot({ liveRoot, tmpDir, queryd = "live" } = {}) {
  if (typeof liveRoot !== "string" || typeof tmpDir !== "string") {
    throw new Error("buildOverlayRoot: liveRoot and tmpDir are required");
  }
  if (queryd !== "live" && queryd !== "off") {
    throw new Error(`buildOverlayRoot: queryd must be live|off (got ${queryd})`);
  }
  const live = realpathSync(liveRoot);
  const tmp = realpathSync(tmpDir);
  if (tmp === live || tmp.startsWith(live + sep) || live.startsWith(tmp + sep)) {
    throw new Error("buildOverlayRoot: tmpDir must not overlap liveRoot");
  }
  if (readdirSync(tmp).length !== 0) {
    throw new Error("buildOverlayRoot: tmpDir must be empty");
  }
  const env = { MEMORY_ROOT: live };
  // Ledger pin (M1/FE1): the live memory.jsonl size at overlay build. The
  // clone below is a POINT-IN-TIME clonefile copy (cp -c), so rows appended to
  // the live ledger after this instant never reach the overlay; the run reads
  // a fixed ledger of ~ledger_bytes_pinned bytes plus its own appends.
  const ledgerBytesPinned = fileSize(join(live, "ledgers", "memory.jsonl"));
  for (const [dir, key] of Object.entries(OVERLAY_DIRS)) {
    const src = join(live, dir);
    const dst = join(tmp, dir);
    if (existsSync(src)) cloneTree(src, dst);
    else mkdirSync(dst, { recursive: true });
    env[key] = dst;
  }
  // The live daemon's lock/socket never belong to the overlay.
  const qdir = join(tmp, "storage", "queryd");
  rmSync(qdir, { recursive: true, force: true });
  let querydInfo = { mode_requested: queryd, socket_linked: false };
  if (queryd === "live") {
    const liveSock = join(live, QUERYD_SOCKET_REL);
    let isSock = false;
    try {
      isSock = lstatSync(liveSock).isSocket();
    } catch {
      isSock = false;
    }
    if (!isSock) {
      throw new Error(
        "buildOverlayRoot: --queryd=live but the live queryd socket is absent; " +
          "refusing to fall back to in-process loading (pass --queryd=off to choose that explicitly)",
      );
    }
    const linkPath = join(tmp, QUERYD_SOCKET_REL);
    if (Buffer.byteLength(linkPath) > MAX_UNIX_SOCKET_PATH) {
      throw new Error(
        `buildOverlayRoot: overlay socket path is ${Buffer.byteLength(linkPath)} bytes ` +
          `(> ${MAX_UNIX_SOCKET_PATH}, sun_path limit); use a shorter tmpDir`,
      );
    }
    mkdirSync(qdir, { recursive: true, mode: 0o700 });
    symlinkSync(liveSock, linkPath);
    querydInfo = { mode_requested: "live", socket_linked: true };
  }
  return {
    env,
    overlayRoot: tmp,
    queryd: querydInfo,
    ledger: {
      ledger_bytes_pinned: ledgerBytesPinned,
      ledger_bytes_cloned: fileSize(join(tmp, "ledgers", "memory.jsonl")),
      clone: LEDGER_CLONE_NOTE,
    },
  };
}

export const LEDGER_CLONE_NOTE =
  "point-in-time APFS clonefile copy (cp -c) taken at overlay build; live appends after that instant are not visible to the run";

function fileSize(p) {
  try {
    return statSync(p).size;
  } catch {
    return null;
  }
}

// Env keys that redirect a data/code dir (mcp/lib/config.js resolution order:
// a per-dir *_BASE_DIR env var wins over MEMORY_ROOT).
const BASE_DIR_KEY = /_BASE_DIR$/;

/**
 * baseDirKeysOutside(env, root) -> string[] — the NAMES of every *_BASE_DIR
 * key in env whose (realpath'd where it exists) value does not resolve under
 * root. An empty list is the precondition for spawning a replay child. Values
 * are never returned.
 */
export function baseDirKeysOutside(env, root) {
  const realpath = realpathSync.native || realpathSync;
  const real = (p) => {
    const abs = resolve(p);
    try {
      return realpath(abs);
    } catch {
      return abs;
    }
  };
  const r = real(root);
  const bad = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (!BASE_DIR_KEY.test(k)) continue;
    const t = typeof v === "string" && v !== "" ? real(v) : null;
    if (t == null || !(t === r || t.startsWith(r + sep))) bad.push(k);
  }
  return bad.sort();
}

// ---------------------------------------------------------------------------
// Stat snapshots (mtime + size) for the before/after live-untouched check.
// ---------------------------------------------------------------------------

export function statSnapshot(paths) {
  const out = {};
  for (const p of paths) {
    try {
      const s = statSync(p);
      out[p] = s.isDirectory()
        ? `dir:${s.mtimeMs}:${readdirSync(p).length}`
        : `${s.size}:${s.mtimeMs}`;
    } catch {
      out[p] = "absent";
    }
  }
  return out;
}

export function diffSnapshots(before, after) {
  const changed = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[k] !== after[k]) changed.push(k);
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Write guard.
// ---------------------------------------------------------------------------

const WRITE_FLAG_BITS =
  fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND |
  fs.constants.O_CREAT | fs.constants.O_TRUNC;

function flagsWrite(flags) {
  if (flags == null) return false;
  if (typeof flags === "number") return (flags & WRITE_FLAG_BITS) !== 0;
  return /[wa+]/.test(String(flags));
}

function toPathString(p) {
  if (typeof p === "string") return p;
  if (Buffer.isBuffer(p)) return p.toString("utf8");
  if (p instanceof URL) return p.protocol === "file:" ? decodeURIComponent(p.pathname) : null;
  return null; // fd or FileHandle: the open that produced it was checked
}

/**
 * installWriteGuard(tmpDir) -> { violations: string[], checks: number }
 *
 * Process-wide. Call BEFORE importing the code under test (later static and
 * dynamic imports of node:fs / node:fs/promises see the wrappers; earlier
 * ones are re-bound by syncBuiltinESMExports as well).
 */
export function installWriteGuard(tmpDir) {
  const realpath = realpathSync.native || realpathSync;
  const root = realpath(tmpDir);
  const state = { violations: [], checks: 0 };

  function resolveTarget(p, follow) {
    const abs = resolve(p);
    if (follow) {
      try {
        return realpath(abs);
      } catch {
        // missing leaf — fall through to the parent
      }
    }
    let dir = dirname(abs);
    const tail = [basename(abs)];
    for (;;) {
      try {
        return join(realpath(dir), ...tail);
      } catch {
        const up = dirname(dir);
        if (up === dir) return abs;
        tail.unshift(basename(dir));
        dir = up;
      }
    }
  }

  function check(op, p, follow) {
    const s = toPathString(p);
    if (s == null) return;
    state.checks += 1;
    const target = resolveTarget(s, follow);
    if (target === root || target.startsWith(root + sep)) return;
    state.violations.push(`${op}:${target}`);
    const err = new Error(`replay write guard: ${op} outside the overlay refused`);
    err.code = "EREPLAYGUARD";
    throw err;
  }

  const wrap = (obj, name, pre) => {
    const orig = obj[name];
    if (typeof orig !== "function") return;
    const wrapped = function guarded(...args) {
      pre(args);
      return orig.apply(this, args);
    };
    Object.defineProperty(wrapped, "name", { value: name });
    obj[name] = wrapped;
  };

  const P = fs.promises;
  for (const [obj, n] of [[fs, "openSync"], [fs, "open"], [P, "open"]]) {
    wrap(obj, n, (a) => { if (flagsWrite(a[1])) check(n, a[0], true); });
  }
  for (const [obj, n] of [
    [fs, "writeFileSync"], [fs, "writeFile"], [P, "writeFile"],
    [fs, "appendFileSync"], [fs, "appendFile"], [P, "appendFile"],
    [fs, "truncateSync"], [fs, "truncate"], [P, "truncate"],
    [fs, "createWriteStream"],
  ]) {
    wrap(obj, n, (a) => check(n, a[0], true));
  }
  for (const [obj, n] of [
    [fs, "copyFileSync"], [fs, "copyFile"], [P, "copyFile"],
    [fs, "cpSync"], [fs, "cp"], [P, "cp"],
  ]) {
    wrap(obj, n, (a) => check(n, a[1], true));
  }
  for (const [obj, n] of [[fs, "renameSync"], [fs, "rename"], [P, "rename"]]) {
    wrap(obj, n, (a) => { check(n, a[0], false); check(n, a[1], false); });
  }
  for (const [obj, n] of [
    [fs, "unlinkSync"], [fs, "unlink"], [P, "unlink"],
    [fs, "rmSync"], [fs, "rm"], [P, "rm"],
    [fs, "rmdirSync"], [fs, "rmdir"], [P, "rmdir"],
    [fs, "mkdirSync"], [fs, "mkdir"], [P, "mkdir"],
    [fs, "mkdtempSync"], [fs, "mkdtemp"], [P, "mkdtemp"],
  ]) {
    wrap(obj, n, (a) => check(n, a[0], false));
  }
  for (const [obj, n] of [[fs, "symlinkSync"], [fs, "symlink"], [P, "symlink"], [fs, "linkSync"], [fs, "link"], [P, "link"]]) {
    wrap(obj, n, (a) => check(n, a[1], false));
  }
  for (const [obj, n] of [
    [fs, "chmodSync"], [fs, "chmod"], [P, "chmod"],
    [fs, "utimesSync"], [fs, "utimes"], [P, "utimes"],
  ]) {
    wrap(obj, n, (a) => check(n, a[0], true));
  }
  syncBuiltinESMExports();
  return state;
}
