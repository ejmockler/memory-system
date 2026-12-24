// A source-byte anchor makes the append/cursor boundary recoverable without
// relying on ConnectorBase's short dedup tail. All Slack producers share one lock.
import * as fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../validation.js';

const context = new AsyncLocalStorage();
const READ = 64 * 1024;
// Decoder output is capped at 32 MiB. Permit a single exceptional stamped row
// up to 64 MiB; bound every read and reject before accumulating beyond the cap.
const MAX_ROW = 64 * 1024 * 1024;
const fail = code => { throw new Error(code); };
const identity = s => ({ dev: String(s.dev), ino: String(s.ino), birth: String(s.birthtimeMs) });
const sameIdentity = (s, expected) => JSON.stringify(identity(s)) === JSON.stringify(expected);
function syncDir(path) { const fd = fs.openSync(dirname(path), 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function openSource(path) {
  const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  const s = fs.fstatSync(fd);
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid()) { fs.closeSync(fd); fail('slack_source_unsafe'); }
  return fd;
}
function parseRow(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const row = JSON.parse(text);
  if (!row || row.source !== 'slack' || typeof row.source_msg_id !== 'string' || !row.source_msg_id || typeof row.id !== 'string') fail('slack_source_invalid_row');
  const { checksum, ...body } = row;
  const wanted = createHash('blake2b512').update(Buffer.from(canonicalJson(body))).digest().subarray(0, 16).toString('hex');
  if (checksum !== wanted) fail('slack_source_checksum');
  return row;
}
// Reads only the uncheckpointed suffix, never the historical ledger. Pieces
// avoid repeated Buffer.concat growth for an exceptional large complete row.
function scan(fd, start, end) {
  const ids = new Set(); let last = null, pieces = [], length = 0;
  const buf = Buffer.alloc(READ);
  for (let pos = start; pos < end;) {
    const n = fs.readSync(fd, buf, 0, Math.min(READ, end - pos), pos);
    if (!n) fail('slack_source_short_read');
    pos += n;
    let from = 0;
    for (let i = 0; i < n; i++) {
      if (buf[i] !== 10) continue;
      const piece = Buffer.from(buf.subarray(from, i));
      if (length + piece.length > MAX_ROW) fail('slack_source_row_too_large');
      pieces.push(piece);
      last = parseRow(Buffer.concat(pieces, length + piece.length));
      ids.add(last.source_msg_id); pieces = []; length = 0; from = i + 1;
    }
    if (from < n) {
      if (length + n - from > MAX_ROW) fail('slack_source_row_too_large');
      pieces.push(Buffer.from(buf.subarray(from, n))); length += n - from;
    }
  }
  if (length) fail('slack_source_partial_tail');
  return { ids, last };
}
function validateTail(fd, size) {
  if (!size) return;
  const last = Buffer.alloc(1); fs.readSync(fd, last, 0, 1, size - 1);
  if (last[0] !== 10) fail('slack_source_partial_tail');
  const buf = Buffer.alloc(READ); let pos = size - 1, start = 0;
  while (pos > 0) {
    const take = Math.min(READ, pos); pos -= take;
    if (fs.readSync(fd, buf, 0, take, pos) !== take) fail('slack_source_short_read');
    const at = buf.subarray(0, take).lastIndexOf(10);
    if (at !== -1) { start = pos + at + 1; break; }
    if (size - pos > MAX_ROW) fail('slack_source_row_too_large');
  }
  scan(fd, start, size);
}
async function acquire(path) {
  const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1) {
    fs.closeSync(fd); fail('slack_source_lock_unsafe');
  }
  const child = spawn('/usr/bin/python3', [fileURLToPath(new URL('./slack-producer-lock.py', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe', fd] });
  child.stdin.on('error', () => {});
  let alive = true;
  const stopped = new Promise(resolve => child.once('close', () => { alive = false; resolve(); }));
  try {
    await new Promise((resolve, reject) => {
      let output = '';
      child.on('error', reject);
      child.once('exit', () => reject(new Error('slack_source_owner_busy_or_failed')));
      child.stdout.on('data', data => { output += data; if (output === 'READY\n') resolve(); });
    });
  } catch (error) {
    child.stdin.end(); fs.closeSync(fd); throw error;
  }
  return {
    assert() { if (!alive || child.exitCode !== null || child.signalCode !== null) fail('slack_source_owner_lost'); },
    async close() {
      try { child.stdin.end(); await stopped; }
      finally { fs.closeSync(fd); }
    },
  };
}

// Serialize a bounded promotion with the producer's durable exclusion publication.
// Readers never open or acknowledge the source transaction itself.
export function acquireSlackPromotionLease(source) {
  return acquire(source + '.producer.lock');
}

function strictCursor(connector) {
  try {
    const value = JSON.parse(fs.readFileSync(connector.cursorPath, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || (value.cache_seen_ids !== undefined && (!Array.isArray(value.cache_seen_ids) || value.cache_seen_ids.some(id => typeof id !== 'string')))) fail('slack_cursor_invalid');
    return value;
  } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}
function assertSource(path, fd, expected, size) {
  const s = fs.fstatSync(fd), live = fs.lstatSync(path);
  if (!sameIdentity(s, expected) || !sameIdentity(live, expected) || !live.isFile() || s.size !== size) fail('slack_source_changed');
}
async function recover(connector, fd, journalPath, journal, lease) {
  if (journal.version !== 1 || journal.source !== resolve(connector.sourceLedgerPath) || journal.cursor !== resolve(connector.cursorPath) || !Number.isSafeInteger(journal.offset) || journal.offset < 0) fail('slack_journal_invalid');
  await recoverAppendIntent(connector, fd, journal, lease);
  const s = fs.fstatSync(fd);
  if (!sameIdentity(s, journal.identity) || s.size < journal.offset) fail('slack_journal_source_changed');
  const recovered = scan(fd, journal.offset, s.size);
  assertSource(connector.sourceLedgerPath, fd, journal.identity, s.size);
  lease.assert(); fs.fsyncSync(fd);
  const state = strictCursor(connector);
  const ids = new Set(state.cache_seen_ids || []);
  const newIds = [...recovered.ids].filter(id => !ids.has(id));
  if (newIds.length) {
    for (const id of newIds) ids.add(id);
    // Ledger ts is the source message timestamp, not ingestion time. Recovery
    // records when the committed rows became acknowledged; ordinary completion
    // preserves the existing poll's append/progress fields unchanged.
    const now = connector._now();
    await connector.writeCursor({ ...state, cache_seen_ids: [...ids],
      last_appended_id: recovered.last.id, last_appended_ts: now,
      last_cursor_advance_ts: now });
  }
  lease.assert();
  fs.unlinkSync(journalPath); syncDir(journalPath);
}
export function activeSlackTransaction(connector) {
  const held = context.getStore();
  return held?.connector === connector ? held : null;
}
export async function withSlackSourceTransaction(connector, body) {
  const existing = activeSlackTransaction(connector);
  if (existing) { existing.lease.assert(); return body(); }
  const source = resolve(connector.sourceLedgerPath);
  fs.mkdirSync(dirname(source), { recursive: true, mode: 0o700 });
  const lease = await acquire(source + '.producer.lock');
  let fd;
  try {
    fd = openSource(source); fs.fsyncSync(fd); syncDir(source);
    const journalPath = source + '.reconcile.json';
    if (!fs.existsSync(journalPath) && fs.existsSync(source + '.append-intent')) fail('slack_append_intent_without_journal');
    if (fs.existsSync(journalPath)) {
      const jfd = fs.openSync(journalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      let journal;
      try { journal = JSON.parse(fs.readFileSync(jfd, 'utf8')); } finally { fs.closeSync(jfd); }
      await recover(connector, fd, journalPath, journal, lease);
    }
    const state = strictCursor(connector), s = fs.fstatSync(fd);
    validateTail(fd, s.size);
    const journal = { version: 1, id: randomUUID(), source, cursor: resolve(connector.cursorPath), identity: identity(s), offset: s.size };
    await connector._writeAtomic(journalPath, JSON.stringify(journal) + '\n');
    const held = { connector, lease, ids: new Set(state.cache_seen_ids || []), fd, identity: identity(s), size: s.size, offset: s.size, journal };
    const result = await context.run(held, body);
    await recover(connector, fd, journalPath, journal, lease);
    return result;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    await lease.close();
  }
}
export function beforeSlackAppend(held) {
  held.lease.assert(); assertSource(held.connector.sourceLedgerPath, held.fd, held.identity, held.size);
}
export function afterSlackAppend(held) {
  held.lease.assert(); held.size = fs.fstatSync(held.fd).size;
}

export function validateSlackCheckpoint(held) {
  held.lease.assert();
  const size = fs.fstatSync(held.fd).size;
  scan(held.fd, held.offset, size);
  assertSource(held.connector.sourceLedgerPath, held.fd, held.identity, size);
  fs.fsyncSync(held.fd);
}

function readAppendIntent(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.size > MAX_ROW + 4096) fail('slack_append_intent_unsafe');
    const head = Buffer.alloc(Math.min(4096, stat.size));
    if (fs.readSync(fd, head, 0, head.length, 0) !== head.length) fail('slack_append_intent_short');
    const newline = head.indexOf(10);
    if (newline < 0) fail('slack_append_intent_header');
    const header = JSON.parse(head.subarray(0, newline).toString('utf8'));
    const length = stat.size - newline - 1;
    if (header.version !== 1 || header.length !== length || length < 2 || length > MAX_ROW) fail('slack_append_intent_length');
    const bytes = Buffer.alloc(length);
    for (let pos = 0; pos < length;) {
      const n = fs.readSync(fd, bytes, pos, Math.min(READ, length - pos), newline + 1 + pos);
      if (!n) fail('slack_append_intent_short');
      pos += n;
    }
    if (createHash('sha256').update(bytes).digest('hex') !== header.sha256 || bytes[bytes.length - 1] !== 10 || bytes.subarray(0, -1).includes(10)) fail('slack_append_intent_digest');
    parseRow(bytes.subarray(0, -1));
    return { header, bytes };
  } finally { fs.closeSync(fd); }
}
async function recoverAppendIntent(connector, fd, journal, lease, verifyPrior = true) {
  const path = connector.sourceLedgerPath + '.append-intent';
  if (!fs.existsSync(path)) return;
  const { header, bytes } = readAppendIntent(path);
  const stat = fs.fstatSync(fd);
  if (header.transaction !== journal.id || !Number.isSafeInteger(header.offset) || header.offset < journal.offset || JSON.stringify(header.identity) !== JSON.stringify(journal.identity)) fail('slack_append_intent_foreign');
  if (!sameIdentity(stat, header.identity) || stat.size < header.offset || stat.size > header.offset + bytes.length) fail('slack_append_intent_source_changed');
  // Prior rows must be complete, and any written portion of this exact stamped
  // row must match byte for byte. Never truncate a foreign or ambiguous suffix.
  if (verifyPrior) scan(fd, journal.offset, header.offset);
  const prefix = stat.size - header.offset;
  const buffer = Buffer.alloc(READ);
  for (let pos = 0; pos < prefix;) {
    const count = Math.min(READ, prefix - pos);
    if (fs.readSync(fd, buffer, 0, count, header.offset + pos) !== count || !buffer.subarray(0, count).equals(bytes.subarray(pos, pos + count))) fail('slack_append_intent_prefix_mismatch');
    pos += count;
  }
  lease.assert(); assertSource(connector.sourceLedgerPath, fd, header.identity, stat.size);
  for (let pos = prefix; pos < bytes.length;) {
    const n = fs.writeSync(fd, bytes, pos, Math.min(READ, bytes.length - pos), header.offset + pos);
    if (!n) fail('slack_append_zero_write');
    pos += n;
  }
  fs.fsyncSync(fd);
  // Verify the entire completed row, including a foreign writer interleaving
  // between the identity/size check and write. Failure retains the exact intent.
  assertSource(connector.sourceLedgerPath, fd, header.identity, header.offset + bytes.length);
  for (let pos = 0; pos < bytes.length;) {
    const count = Math.min(READ, bytes.length - pos);
    if (fs.readSync(fd, buffer, 0, count, header.offset + pos) !== count || !buffer.subarray(0, count).equals(bytes.subarray(pos, pos + count))) fail('slack_append_readback_mismatch');
    pos += count;
  }
  lease.assert(); fs.unlinkSync(path); syncDir(path);
}
export async function appendPreparedSlackBytes(held, bytes) {
  if (!held) fail('slack_append_without_owner');
  beforeSlackAppend(held);
  if (bytes.length > MAX_ROW) fail('slack_source_row_too_large');
  const path = held.connector.sourceLedgerPath + '.append-intent';
  if (fs.existsSync(path)) fail('slack_append_intent_pending');
  const header = { version: 1, transaction: held.journal.id, identity: held.identity,
    offset: held.size, length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  await held.connector._writeAtomic(path, Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), bytes]));
  await recoverAppendIntent(held.connector, held.fd, held.journal, held.lease, false);
}

// Authenticated bounded source projection for cache-revision migration. The
// exclusive Slack producer lease remains held for every read/checkpoint.
export function readSlackSourcePage(held, start, { maxBytes = 2 * 1024 * 1024, maxRows = 256 } = {}) {
  beforeSlackAppend(held);
  if (!Number.isSafeInteger(start) || start < 0 || start > held.size) fail('slack_revision_offset');
  assertRevisionBoundary(held, start);
  const rows = [], buffer = Buffer.alloc(READ);
  let position = start, rowStart = start, pieces = [], length = 0;
  while (position < held.size) {
    const n = fs.readSync(held.fd, buffer, 0, Math.min(READ, held.size - position), position);
    if (!n) fail('slack_source_short_read');
    let from = 0;
    for (let i = 0; i < n; i++) {
      if (buffer[i] !== 10) continue;
      const piece = Buffer.from(buffer.subarray(from, i));
      if (length + piece.length > MAX_ROW) fail('slack_source_row_too_large');
      pieces.push(piece);
      const end = position + i + 1;
      rows.push({ row: parseRow(Buffer.concat(pieces, length + piece.length)), offset: rowStart, length: end - rowStart });
      rowStart = end; pieces = []; length = 0; from = i + 1;
      if (rows.length >= maxRows || end - start >= maxBytes) return { rows, offset: end, hasMore: end < held.size };
    }
    if (from < n) {
      if (length + n - from > MAX_ROW) fail('slack_source_row_too_large');
      pieces.push(Buffer.from(buffer.subarray(from, n))); length += n - from;
    }
    position += n;
  }
  if (length) fail('slack_source_partial_tail');
  return { rows, offset: position, hasMore: false };
}
export function readSlackSourceRecord(held, offset, length) {
  beforeSlackAppend(held);
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 2 || length > MAX_ROW + 1 || offset + length > held.size) fail('slack_revision_record_bounds');
  assertRevisionBoundary(held, offset);
  const bytes = Buffer.alloc(length);
  for (let at = 0; at < length;) {
    const n = fs.readSync(held.fd, bytes, at, Math.min(READ, length - at), offset + at);
    if (!n) fail('slack_source_short_read');
    at += n;
  }
  if (bytes[length - 1] !== 10) fail('slack_revision_record_boundary');
  return parseRow(bytes.subarray(0, -1));
}

function assertRevisionBoundary(held, offset) {
  if (!offset) return;
  const byte = Buffer.alloc(1);
  if (fs.readSync(held.fd, byte, 0, 1, offset - 1) !== 1 || byte[0] !== 10) fail('slack_revision_record_boundary');
}
