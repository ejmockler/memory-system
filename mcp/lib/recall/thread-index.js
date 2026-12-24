// thread-index.js — thread key -> time-ordered memory ids, for "what came just
// before / after this memory in its thread" (follow-up-links.js).
//
// A DERIVED PROJECTION over the append-only ledger; fact rows are never
// mutated and deleting the cache is always safe.
//
// THREAD KEY (threadKeyOf, derivable from the row alone, first match wins):
//   codex-cli  source_msg_id codex:<session>:<n>        -> "codex:<session>"
//   slack      source_msg_id slack:<team>:<chan>:<ts>   -> "slack:<team>:<chan>"
//   provenance.conversation_id, minus the "daemon:thread:" prefix and the
//     ":day:<date>" bucket suffix                       -> "c:<rest>"
//   features.thread_keys chat_identifier / chat_guid    -> "c:chat:<value>"
//   features.thread_keys conversation_id                -> "c:<source>:<value>"
//   features.thread_keys repo (github-events)           -> "c:repo:<value>"
//   features.attribution.peer_id (Telegram)             -> "<source>:peer:<id>"
// Rows older than the forward conversation stamp (2026-07) carry none of
// these for iMessage, Claude Code, Telegram, WhatsApp, GitHub events and
// git-log (whose new rows thread on "c:repo:<path>:author:<email>" via the
// conversation id). A FULL rebuild recovers their key by joining the source
// ledgers on source_msg_id (buildSourceBackfill) and records it per MESSAGE
// in extraKeyByHash (one entry per message however many copies exist). Mail
// threads on the root of its reply chain (first References id, else
// In-Reply-To, else its own Message-ID), read from the mail source ledger.
// Rows that arrive LATER without a key (mail always; other sources only if a
// connector stops stamping) are resolved during the incremental fold from the
// last BACKFILL_TAIL_BYTES of their source ledger; anything older than that
// window waits for the next full rebuild.
//
// FRESHNESS / COST: the cache file embeds a ledger-checkpoint (newline-safe
// eof + sampled prefix witness). A load verifies the prefix, then folds ONLY
// the appended bytes. A full rebuild streams the whole ledger: it runs inline
// only for small ledgers (INLINE_REBUILD_MAX_BYTES) or when the caller passes
// allowFullRebuild (scripts/rebuild-thread-index.mjs). On a large ledger with
// no usable cache the load returns null and the caller goes without links.
//
// DUPLICATES: many ledger rows are repeat copies of one source message. A
// thread keeps one entry per message (48-bit hash of source_msg_id), the
// earliest by (ts, ledger order). Lookups go by (key, message hash), so any
// copy of an anchor resolves to the same position.

import { loadSlackDirectory, slackThreadNames } from "../connectors/slack-directory.js";
import { imessageChatNames, loadImessageDirectory } from "../connectors/imessage-directory.js";
import { loadWhatsAppDirectory, whatsappChatName } from "../connectors/whatsapp-directory.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  captureCheckpoint,
  deserializeCheckpoint,
  emptyCheckpoint,
  readAppended,
  serializeCheckpoint,
  verifyPrefix,
} from "../synthesis/ledger-checkpoint.js";
import { streamLedgerLines, streamLedgerLinesWithOffset } from "../synthesis/_ledger-stream.js";
import { __internal as threadInternal } from "../synthesis/thread-aggregator.js";

export const THREAD_INDEX_VERSION = 1;
export const THREAD_INDEX_CAPS = Object.freeze({
  INLINE_REBUILD_MAX_BYTES: 64 * 1024 * 1024,
  PERSIST_DELTA_BYTES: 16 * 1024 * 1024,
  BACKFILL_TAIL_BYTES: 32 * 1024 * 1024,
});
export const THREAD_INDEX_CACHE_FILE = "thread-index.cache.json";
const BACKFILL_SOURCES = Object.freeze(["imessage", "chat-claude-code", "telegram", "whatsapp", "github-events", "git-log", "mail"]);

const str = (v) => (typeof v === "string" && v.length > 0 ? v : null);

/** "daemon:thread:chat:<jid>:day:2026-11-30" -> "chat:<jid>" (chat, not day). */
export function normalizeConversationId(conv) {
  const s = str(conv);
  if (s == null) return null;
  const out = s.replace(/^daemon:thread:/, "").replace(/:day:\d{4}-\d{2}-\d{2}$/, "");
  return out.length > 0 ? out : null;
}

function sourceMsgId(row) {
  const ref = Array.isArray(row.source_refs) ? row.source_refs[0] : null;
  return ref != null ? str(ref.source_msg_id) : null;
}

export function threadKeyOf(row) {
  if (row == null || typeof row !== "object") return null;
  const src = str(row.source);
  const mid = sourceMsgId(row);
  if (mid != null) {
    const p = mid.split(":");
    if (src === "codex-cli" && p.length >= 3 && p[0] === "codex" && p[1]) return `codex:${p[1]}`;
    if (src === "slack" && p.length >= 4 && p[0] === "slack" && p[1] && p[2]) return `slack:${p[1]}:${p[2]}`;
  }
  const conv = normalizeConversationId(row.provenance && row.provenance.conversation_id);
  if (conv != null) return `c:${conv}`;
  const f = row.features && typeof row.features === "object" ? row.features : {};
  const tk = f.thread_keys && typeof f.thread_keys === "object" ? f.thread_keys : {};
  const chat = str(tk.chat_identifier) || str(tk.chat_guid);
  if (chat != null) return `c:chat:${chat}`;
  if (str(tk.conversation_id) != null && src != null) return `c:${src}:${tk.conversation_id}`;
  if (src === "github-events" && str(tk.repo) != null) return `c:repo:${tk.repo}`;
  const a = f.attribution && typeof f.attribution === "object" ? f.attribution : {};
  if (src != null && (str(a.peer_id) != null || Number.isFinite(a.peer_id))) return `${src}:peer:${a.peer_id}`;
  return null;
}

/** 48-bit message identity: source_msg_id when present, else the row id. */
export function messageHash(row) {
  const mid = sourceMsgId(row) || str(row.id) || "";
  return createHash("sha1").update(mid).digest().readUIntBE(0, 6);
}

function tsMs(row) {
  const t = Date.parse(str(row.ts) || str(row.created_at) || "");
  return Number.isFinite(t) ? t : 0;
}

export function makeEmptyThreadIndex() {
  return { threads: new Map(), extraKeyByHash: new Map(), entries: 0, names: new Map() };
}

/** Display names a row attaches to its thread: who sent it (unless the
 *  operator did) and the chat it belongs to. Connector metadata only; never
 *  read from message text. */
export function rowNames(row) {
  const a = row && row.features && row.features.attribution;
  if (a == null || typeof a !== "object") return [];
  const out = [];
  if (a.is_outgoing !== true && str(a.sender_name) != null) out.push(a.sender_name.trim());
  if (str(a.peer_name) != null) out.push(a.peer_name.trim());
  return out.filter((n) => n.length >= 3 && n.length <= 80);
}
/** Slack rows carry ids, not names. Attach the names the Slack directory
 *  knows (channel, DM partner, authors) to the Slack threads present here.
 *  Additive and repeated only when the directory file changes. */
export function applySlackNames(index, dir = loadSlackDirectory()) {
  try {
    if (index == null || dir == null || index._slackNamesStamp === dir.stamp) return;
    index._slackNamesStamp = dir.stamp;
    for (const [name, key] of slackThreadNames(dir)) {
      if (index.threads.has(key) && name.length >= 3 && name.length <= 80) addName(index, name, key);
    }
  } catch { /* names are optional */ }
}
/** iMessage facts carry the handle, not the contact. Attach the names the
 *  iMessage directory knows (contact of a 1:1 chat; subject and members of a
 *  group) to the iMessage threads present here. */
export function applyImessageNames(index, dir = loadImessageDirectory()) {
  try {
    if (index == null || dir == null || index._imessageNamesStamp === dir.stamp) return;
    index._imessageNamesStamp = dir.stamp;
    for (const key of index.threads.keys()) {
      if (!key.startsWith("c:chat:")) continue;
      for (const name of imessageChatNames(dir, key.slice(7))) {
        if (name.length >= 3 && name.length <= 80) addName(index, name, key);
      }
    }
  } catch { /* names are optional */ }
}
/** WhatsApp facts written before the chat name was carried name only the
 *  sender. Attach the chat name (group subject, 1:1 contact) the WhatsApp
 *  directory knows to the WhatsApp threads present here. */
export function applyWhatsAppNames(index, dir = loadWhatsAppDirectory()) {
  try {
    if (index == null || dir == null || index._whatsappNamesStamp === dir.stamp) return;
    index._whatsappNamesStamp = dir.stamp;
    for (const key of index.threads.keys()) {
      if (!key.startsWith("c:chat:")) continue;
      const name = whatsappChatName(dir, key.slice(7));
      if (name != null && name.length >= 3 && name.length <= 80) addName(index, name, key);
    }
  } catch { /* names are optional */ }
}
function addName(index, name, key) {
  const k = name.toLowerCase();
  let e = index.names.get(k);
  if (!e) { e = { surface: name, keys: new Set() }; index.names.set(k, e); }
  e.keys.add(key);
}

const NAME_TOKEN = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;
/**
 * Thread keys whose participants a query names. A name matches when the query
 * contains it whole, or contains its first word capitalised ("Reshma" for
 * "Reshma K"); the capital is what keeps "may" and "will" from matching.
 * Returns [{name, keys}] (one per matched name, longest names first).
 */
export function threadsNamedIn(index, query) {
  if (index == null || !(index.names instanceof Map) || index.names.size === 0 || str(query) == null) return [];
  const lower = query.toLowerCase();
  const caps = new Set((query.match(NAME_TOKEN) || []).filter((w) => /^\p{Lu}/u.test(w) && w.length >= 3).map((w) => w.toLowerCase()));
  const bounded = (needle) => {
    for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
      const before = i === 0 ? "" : lower[i - 1]; const after = lower[i + needle.length] ?? "";
      if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true;
    }
    return false;
  };
  const out = [];
  for (const [k, e] of index.names) {
    const firstWord = (k.match(NAME_TOKEN) || [""])[0];
    if ((k.includes(" ") && bounded(k)) || caps.has(k) || (firstWord.length >= 3 && caps.has(firstWord))) out.push({ name: e.surface, keys: [...e.keys] });
  }
  return out.sort((a, b) => b.name.length - a.name.length);
}

/** Ids of the given threads, optionally only those sent within [fromMs, toMs]. */
export function threadIds(index, keys, { fromMs = null, toMs = null } = {}) {
  const out = [];
  if (index == null) return out;
  for (const key of keys) {
    const t = index.threads.get(key);
    if (!t) continue;
    normalizeThread(index, t);
    for (let i = 0; i < t.id.length; i++) {
      if (fromMs != null && t.ts[i] < fromMs) continue;
      if (toMs != null && t.ts[i] > toMs) continue;
      out.push(t.id[i]);
    }
  }
  return out;
}
/** Ids sent within [fromMs, toMs] in any thread. */
export function idsInWindow(index, fromMs, toMs) {
  return index == null ? [] : threadIds(index, index.threads.keys(), { fromMs, toMs });
}

/** Fold one ledger row. `backfill(row)` (optional) supplies a key for rows
 *  that carry none; such messages are remembered in extraKeyByHash. */
export function applyThreadRow(index, row, backfill) {
  if (row == null || row.kind !== "fact" || str(row.id) == null) return;
  let key = threadKeyOf(row);
  const h = messageHash(row);
  if (key == null) {
    key = index.extraKeyByHash.get(h) || null; // a later copy of a backfilled message
    if (key == null && typeof backfill === "function") {
      key = backfill(row);
      if (key != null) index.extraKeyByHash.set(h, key);
    }
  }
  if (key == null) return;
  let t = index.threads.get(key);
  if (!t) { t = { ts: [], id: [], h: [], dirty: false }; index.threads.set(key, t); }
  t.ts.push(tsMs(row)); t.id.push(row.id); t.h.push(h);
  t.dirty = true; index.entries += 1;
  for (const name of rowNames(row)) addName(index, name, key);
}

/** Sort a thread by (ts, arrival) and keep the first entry per message. */
function normalizeThread(index, t) {
  if (!t.dirty) return;
  const n = t.id.length;
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => t.ts[a] - t.ts[b] || a - b);
  const seen = new Set(); const ts = []; const id = []; const h = [];
  for (const i of order) {
    if (seen.has(t.h[i])) continue;
    seen.add(t.h[i]); ts.push(t.ts[i]); id.push(t.id[i]); h.push(t.h[i]);
  }
  index.entries -= n - id.length;
  t.ts = ts; t.id = id; t.h = h; t.dirty = false;
}

/** Thread key for a row against this index (row-derived, else backfilled). */
export function threadKeyFor(index, row) {
  const k = threadKeyOf(row);
  if (k != null) return k;
  return index != null && row != null ? index.extraKeyByHash.get(messageHash(row)) || null : null;
}

/** Ids within `span` positions of the anchor ROW in its thread, nearest
 *  first, excluding the anchor's own message. [] when it has no thread. */
export function threadNeighbours(index, row, span = 2) {
  if (index == null || row == null) return [];
  const key = threadKeyFor(index, row);
  const t = key != null ? index.threads.get(key) : null;
  if (!t) return [];
  normalizeThread(index, t);
  const pos = t.h.indexOf(messageHash(row));
  if (pos < 0) return [];
  const out = [];
  for (let d = 1; d <= span; d++) {
    if (pos - d >= 0) out.push(t.id[pos - d]);
    if (pos + d < t.id.length) out.push(t.id[pos + d]);
  }
  return out;
}

/** Ids of the messages around a row in its thread, oldest first, the row itself left out. */
export function threadWindow(index, row, span = 2) {
  if (index == null || row == null) return [];
  const key = threadKeyFor(index, row);
  const t = key != null ? index.threads.get(key) : null;
  if (!t) return [];
  normalizeThread(index, t);
  const pos = t.h.indexOf(messageHash(row));
  if (pos < 0) return [];
  const out = [];
  for (let i = Math.max(0, pos - span); i <= Math.min(t.id.length - 1, pos + span); i++) if (i !== pos) out.push(t.id[i]);
  return out;
}

/** Position of a row in its thread: {key, pos, size} or null. */
export function threadPosition(index, row) {
  if (index == null || row == null) return null;
  const key = threadKeyFor(index, row);
  const t = key != null ? index.threads.get(key) : null;
  if (!t) return null;
  normalizeThread(index, t);
  const pos = t.h.indexOf(messageHash(row));
  return pos < 0 ? null : { key, pos, size: t.id.length };
}

function sourceRowKey(source, row) {
  const rc = row.raw_content && typeof row.raw_content === "object" ? row.raw_content : {};
  if (source === "telegram") {
    return str(rc.peer_id) != null || Number.isFinite(rc.peer_id) ? `telegram:peer:${rc.peer_id}` : null;
  }
  if (source === "github-events") {
    const repo = str(rc.repo) || str(rc.repo_path) || str(rc.repo_name);
    return repo != null ? `c:repo:${repo}` : null;
  }
  if (source === "mail") {
    const hd = rc.headers && typeof rc.headers === "object" ? rc.headers : {};
    const refs = str(hd.references);
    const root = (refs != null ? refs.trim().split(/\s+/)[0] : null) || str(hd["in-reply-to"]) || str(hd["message-id"]);
    return root != null ? `mail:${root.trim()}` : null;
  }
  let k = null;
  try { k = threadInternal.extractThreadKey(row); } catch { k = null; }
  const bucket = k != null ? normalizeConversationId(k.bucket_key) : null;
  return bucket != null ? `c:${bucket}` : null;
}

/** "<source>\0<source_msg_id>" -> thread key, read from the source ledgers,
 *  for fact rows that carry no key. Streams each ledger (never loads it
 *  whole); `tailBytes` limits the read to the end of each file. A missing
 *  ledger contributes nothing. */
export function buildSourceBackfill(sourcesDir, { sources = BACKFILL_SOURCES, tailBytes = null } = {}) {
  const byMsg = new Map();
  if (str(sourcesDir) == null) return byMsg;
  for (const source of sources) {
    const p = join(sourcesDir, `${source}.jsonl`);
    let size;
    try { size = statSync(p).size; } catch { continue; }
    const onRow = (row) => {
      if (row == null || typeof row !== "object") return;
      const mid = str(row.source_msg_id);
      if (mid == null) return;
      const key = sourceRowKey(source, row);
      if (key != null) byMsg.set(`${source}\u0000${mid}`, key);
    };
    if (tailBytes != null && size > tailBytes) {
      // Starting mid-line is fine: the partial first line fails to parse and is skipped.
      streamLedgerLinesWithOffset(p, (text) => { try { onRow(JSON.parse(text)); } catch { /* partial or bad line */ } }, { startOffset: size - tailBytes });
    } else {
      streamLedgerLines(p, onRow);
    }
  }
  return byMsg;
}

function extraByKey(index) {
  const out = {};
  for (const [h, key] of index.extraKeyByHash) (out[key] ||= []).push(h);
  return out;
}
function serializeIndex(index, cp) {
  const threads = {};
  for (const [key, t] of index.threads) { normalizeThread(index, t); threads[key] = [t.id, t.ts, t.h]; }
  return JSON.stringify({
    v: THREAD_INDEX_VERSION, built_at: new Date().toISOString(), checkpoint: serializeCheckpoint(cp),
    threads, extra: extraByKey(index),
    names: Object.fromEntries([...index.names.values()].map((e) => [e.surface, [...e.keys]])),
  });
}

function readCache(cachePath) {
  if (str(cachePath) == null || !existsSync(cachePath)) return null;
  let parsed;
  try { parsed = JSON.parse(readFileSync(cachePath, "utf8")); } catch { return null; }
  if (parsed == null || parsed.v !== THREAD_INDEX_VERSION || parsed.threads == null || typeof parsed.threads !== "object") return null;
  const cp = deserializeCheckpoint(parsed.checkpoint);
  if (cp == null) return null;
  const index = makeEmptyThreadIndex();
  for (const [key, v] of Object.entries(parsed.threads)) {
    if (!Array.isArray(v) || v.length !== 3 || !Array.isArray(v[0]) || !Array.isArray(v[1]) || !Array.isArray(v[2])) return null;
    if (v[0].length !== v[1].length || v[0].length !== v[2].length) return null;
    index.threads.set(key, { id: v[0], ts: v[1], h: v[2], dirty: false });
    index.entries += v[0].length;
  }
  if (parsed.extra != null && typeof parsed.extra === "object") {
    for (const [key, hs] of Object.entries(parsed.extra)) {
      if (!Array.isArray(hs)) return null;
      for (const h of hs) if (Number.isFinite(h)) index.extraKeyByHash.set(h, key);
    }
  }
  // Optional (added 2026-12-07): caches written before it have no names, and
  // gain them only for rows folded afterwards or on a full rebuild.
  if (parsed.names != null && typeof parsed.names === "object") {
    for (const [name, keys] of Object.entries(parsed.names)) {
      if (Array.isArray(keys)) for (const key of keys) if (typeof key === "string") addName(index, name, key);
    }
  }
  return { index, cp };
}

const _pendingPersists = new Set();
export async function persistThreadIndex(index, cp, cachePath) {
  // Serialise synchronously, before any await: the index and its checkpoint
  // must be captured together (a later fold would otherwise leak rows past cp).
  const payload = serializeIndex(index, cp);
  const tmp = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(dirname(cachePath), { recursive: true });
  try {
    await writeFile(tmp, payload, { mode: 0o600 });
    await rename(tmp, cachePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
function schedulePersist(memo, cachePath) {
  // Serialise now (the index keeps changing), write later, never throw.
  const eof = memo.cp.eof;
  const p = persistThreadIndex(memo.index, memo.cp, cachePath)
    .then(() => { memo.persistedEof = Math.max(memo.persistedEof, eof); })
    .catch(() => {})
    .finally(() => _pendingPersists.delete(p));
  _pendingPersists.add(p);
}
/** Write the in-process index for `ledgerPath` to `cachePath` now. Resolves
 *  false when nothing is loaded for that ledger. */
export async function flushThreadIndex(ledgerPath, cachePath) {
  const memo = _memo.get(ledgerPath);
  if (!memo) return false;
  const eof = memo.cp.eof;
  await persistThreadIndex(memo.index, memo.cp, cachePath);
  memo.persistedEof = Math.max(memo.persistedEof, eof);
  return true;
}
/** Sort and de-duplicate every thread (so `entries` counts messages). */
export function compactThreadIndex(index) {
  for (const t of index.threads.values()) normalizeThread(index, t);
  return index;
}
/** Await in-flight cache writes (tests, scripts). */
export async function awaitThreadIndexPersists() { await Promise.allSettled([..._pendingPersists]); }

function fold(index, ledgerPath, fromCp, toCp, backfill) {
  const res = readAppended(ledgerPath, fromCp, toCp, (text) => {
    // Cheap pre-filter: only fact rows matter, and most rows are huge.
    if (text.indexOf('"kind":"fact"') < 0 && text.indexOf('"kind": "fact"') < 0) return;
    let row;
    try { row = JSON.parse(text); } catch { return; }
    try { applyThreadRow(index, row, backfill); } catch { /* one bad row never aborts the fold */ }
  });
  return res.error;
}

/** Resolver for keyless rows met during an incremental fold: reads the tail of
 *  a source ledger the first time a keyless row of that source appears. */
function tailBackfill(sourcesDir) {
  if (str(sourcesDir) == null) return null;
  const perSource = new Map();
  return (row) => {
    const source = str(row.source); const mid = sourceMsgId(row);
    if (source == null || mid == null || !BACKFILL_SOURCES.includes(source)) return null;
    let m = perSource.get(source);
    if (!m) {
      m = buildSourceBackfill(sourcesDir, { sources: [source], tailBytes: THREAD_INDEX_CAPS.BACKFILL_TAIL_BYTES });
      perSource.set(source, m);
    }
    return m.get(`${source}\u0000${mid}`) || null;
  };
}

const _memo = new Map(); // ledgerPath -> { index, cp, size, mtimeMs, persistedEof }
let _lastStatus = null;
/** How the last loadThreadIndex call was served (diagnostics). */
export function threadIndexStatus() { return _lastStatus; }
export function _resetThreadIndexMemo() { _memo.clear(); _lastStatus = null; }

/**
 * Load the thread index for `ledgerPath`, folding only what was appended
 * since the last load (in-process) or since the cache file was written.
 * Returns null when no index can be served cheaply (see header). Never throws.
 *
 * @param {object} o
 * @param {string} o.ledgerPath
 * @param {string} [o.cachePath]        cache file; omit for memory-only
 * @param {string} [o.sourcesDir]       source ledgers, for the full-rebuild backfill
 * @param {boolean} [o.allowFullRebuild] permit a full ledger scan of any size
 * @param {boolean} [o.forceFullRebuild] ignore memo and cache
 */
export function loadThreadIndex({ ledgerPath, cachePath = null, sourcesDir = null, allowFullRebuild = false, forceFullRebuild = false } = {}) {
  const done = (via, index, extra = {}) => {
    if (index) { applySlackNames(index); applyImessageNames(index); applyWhatsAppNames(index); }
    _lastStatus = { via, threads: index ? index.threads.size : 0, entries: index ? index.entries : 0, ...extra };
    return index;
  };
  try {
    let st;
    try { st = statSync(ledgerPath); } catch { return done("unavailable", null, { reason: "ledger-missing" }); }
    let memo = forceFullRebuild ? null : _memo.get(ledgerPath) || null;
    if (memo && memo.size === st.size && memo.mtimeMs === st.mtimeMs) return done("memo", memo.index);

    let via = "memo+delta";
    if (!memo && !forceFullRebuild) {
      const cached = readCache(cachePath);
      if (cached != null && verifyPrefix(ledgerPath, cached.cp).ok) {
        memo = { index: cached.index, cp: cached.cp, size: -1, mtimeMs: -1, persistedEof: cached.cp.eof };
        via = "cache+delta";
      }
    }
    if (memo) {
      const cpNew = captureCheckpoint(ledgerPath, { prev: memo.cp });
      if (cpNew != null && (cpNew.extendedPrev === true || cpNew.prefixVerified === true) && cpNew.eof >= memo.cp.eof) {
        const err = fold(memo.index, ledgerPath, memo.cp, cpNew, tailBackfill(sourcesDir));
        if (err == null) {
          memo.cp = cpNew; memo.size = st.size; memo.mtimeMs = st.mtimeMs;
          _memo.set(ledgerPath, memo);
          if (cachePath != null && cpNew.eof - memo.persistedEof > THREAD_INDEX_CAPS.PERSIST_DELTA_BYTES) schedulePersist(memo, cachePath);
          return done(via, memo.index);
        }
      }
      _memo.delete(ledgerPath); // prefix drift, shrink or a failed fold: start over
    }

    if (!allowFullRebuild && !forceFullRebuild && st.size > THREAD_INDEX_CAPS.INLINE_REBUILD_MAX_BYTES) {
      return done("unavailable", null, { reason: "no-usable-cache-and-ledger-too-large-for-inline-rebuild" });
    }
    const cp = captureCheckpoint(ledgerPath);
    if (cp == null) return done("unavailable", null, { reason: "checkpoint-failed" });
    const byMsg = buildSourceBackfill(sourcesDir);
    const backfill = byMsg.size === 0 ? null : (row) => {
      const mid = sourceMsgId(row);
      return mid != null && str(row.source) != null ? byMsg.get(`${row.source}\u0000${mid}`) || null : null;
    };
    const index = makeEmptyThreadIndex();
    const err = fold(index, ledgerPath, emptyCheckpoint(), cp, backfill);
    if (err != null) return done("unavailable", null, { reason: `full-rebuild-${err}` });
    const fresh = { index, cp, size: cp.eof === st.size ? st.size : -1, mtimeMs: st.mtimeMs, persistedEof: 0 };
    _memo.set(ledgerPath, fresh);
    if (cachePath != null) schedulePersist(fresh, cachePath);
    return done("full-rebuild", index, { backfill_messages: byMsg.size });
  } catch (err) {
    return done("unavailable", null, { reason: `error:${err && err.message ? err.message : String(err)}` });
  }
}
