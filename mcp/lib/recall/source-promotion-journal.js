// Watermark-only durable outbox. The watermark's existing exclusive owner
// serializes producers/recovery; manual promotion does not use this outbox.
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { POLICY_DIR, STORAGE_DIR, memoryLedgerPath } from '../config.js';
import { journalIndexAdd } from './index-cache.js';

const dir = join(STORAGE_DIR, 'source-promotion-pending');
const flags = fs.constants;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_RECOVERY_ENTRIES = 64;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const privateOwner = stat => !(stat.mode & 0o077) &&
  (!process.getuid || stat.uid === process.getuid());

function syncDir(path) {
  const fd = fs.openSync(path, flags.O_RDONLY | flags.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function writeAll(fd, bytes) {
  let written = 0;
  while (written < bytes.length) {
    const count = fs.writeSync(fd, bytes, written, bytes.length - written);
    if (count <= 0) throw Error('promotion short write');
    written += count;
  }
}

function safeDir() {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !privateOwner(stat)) {
    throw Error('promotion outbox permission refused');
  }
  syncDir(dirname(dir));
}

function load(path) {
  const fd = fs.openSync(path, flags.O_RDONLY | flags.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !privateOwner(stat) || stat.size > MAX_RECORD_BYTES) {
      throw Error('promotion intent refused');
    }
    let record;
    try { record = JSON.parse(fs.readFileSync(fd, 'utf8')); }
    catch { throw Error('promotion intent parse refused'); }
    if (record.version !== 1 || digest(JSON.stringify(record.payload)) !== record.sha256) {
      throw Error('promotion intent integrity refused');
    }
    return record.payload;
  } finally { fs.closeSync(fd); }
}

// Confirm a NEW append is a complete JSONL row before publishing its index.
// An external append can land after the final size check, including between a
// torn prefix and our suffix. Never acknowledge such an interleaving.
function verifyAppendedRow(fd, bytes, expectedOffset, scanOffset) {
  const observed = Buffer.alloc(bytes.length);
  let read = 0;
  while (read < observed.length) {
    const count = fs.readSync(fd, observed, read,
      Math.min(65536, observed.length - read), expectedOffset + read);
    if (!count) break;
    read += count;
  }
  if (read === bytes.length && observed.equals(bytes)) return;
  const end = fs.fstatSync(fd).size;
  let position = scanOffset;
  let tail = Buffer.alloc(0);
  const chunk = Buffer.alloc(65536);
  let found = false;
  while (position < end) {
    const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
    if (!count) throw Error('promotion append readback short read');
    position += count;
    if (tail.length + count > MAX_RECORD_BYTES) throw Error('promotion append readback exceeds limit');
    tail = Buffer.concat([tail, chunk.subarray(0, count)]);
    let newline;
    while ((newline = tail.indexOf(10)) >= 0) {
      const line = tail.subarray(0, newline + 1);
      tail = tail.subarray(newline + 1);
      try { JSON.parse(line); }
      catch { throw Error('promotion append interleaved; explicit ledger repair required'); }
      if (line.equals(bytes)) found = true;
    }
  }
  if (!found) throw Error('promotion append incomplete; explicit ledger repair required');
}

const sweepPath = join(POLICY_DIR, 're-embed-sweep.jsonl');

// The exclusive watermark owner is the sole sweep producer. Pin the file and
// append position in the same intent as the fact, so recovery never scans
// historical repair requests or queues the same fact twice.
function finishSweep(checkpoint, factId, ts) {
  const line = Buffer.from(JSON.stringify({fact_id: factId, ts}) + '\n');
  const fd = fs.openSync(sweepPath, flags.O_RDWR | flags.O_APPEND | flags.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !Number.isSafeInteger(checkpoint.offset) ||
        checkpoint.offset < 0 || stat.dev !== checkpoint.dev ||
        stat.ino !== checkpoint.ino || stat.size < checkpoint.offset) {
      throw Error('repair queue identity changed');
    }
    const size = Math.min(stat.size - checkpoint.offset, line.length);
    const prefix = Buffer.alloc(size);
    if (fs.readSync(fd, prefix, 0, size, checkpoint.offset) !== size ||
        !prefix.equals(line.subarray(0, size))) throw Error('repair queue conflicting bytes');
    if (size < line.length) {
      const identity = Buffer.from('{"fact_id":' + JSON.stringify(factId) + ',');
      if (size && size < identity.length) throw Error('repair queue ambiguous partial row');
      writeAll(fd, line.subarray(size));
    }
    fs.fsyncSync(fd);
    const observed = Buffer.alloc(line.length);
    if (fs.readSync(fd, observed, 0, line.length, checkpoint.offset) !== line.length ||
        !line.equals(observed)) throw Error('repair queue append interleaved');
    const current = fs.lstatSync(sweepPath);
    if (current.dev !== stat.dev || current.ino !== stat.ino) throw Error('repair queue replaced');
  } finally { fs.closeSync(fd); }
  syncDir(dirname(sweepPath));
}

function finish(payload) {
  const bytes = Buffer.from(payload.row, 'utf8');
  const row = JSON.parse(payload.row);
  if (row.id !== payload.id || !payload.row.endsWith('\n') ||
      !Number.isSafeInteger(payload.offset) || payload.offset < 0) {
    throw Error('promotion intent shape refused');
  }
  const ledger = memoryLedgerPath();
  const fd = fs.openSync(ledger, flags.O_RDWR | flags.O_APPEND | flags.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== payload.dev || stat.ino !== payload.ino ||
        stat.size < payload.offset) {
      throw Error('promotion ledger identity changed');
    }
    let position = payload.offset;
    let tail = Buffer.alloc(0);
    let found = false;
    const chunk = Buffer.alloc(65536);
    while (position < stat.size) {
      const count = fs.readSync(fd, chunk, 0,
        Math.min(chunk.length, stat.size - position), position);
      if (!count) throw Error('promotion ledger short read');
      position += count;
      // Check BEFORE allocating. A corrupt unterminated suffix must not grow
      // memory without bound. The conservative budget includes this chunk.
      if (tail.length + count > MAX_RECORD_BYTES) {
        throw Error('promotion ledger record exceeds recovery limit');
      }
      tail = Buffer.concat([tail, chunk.subarray(0, count)]);
      let end;
      while ((end = tail.indexOf(10)) >= 0) {
        const line = tail.subarray(0, end + 1);
        tail = tail.subarray(end + 1);
        if (line.equals(bytes)) {
          found = true;
        } else {
          let other;
          try { other = JSON.parse(line); }
          catch { throw Error('promotion ledger malformed tail'); }
          if (other.id === payload.id) throw Error('promotion fact identity collision');
        }
      }
    }
    if (!found) {
      if (tail.length) {
        // A generic '{"id":' prefix could belong to another writer. Require
        // this intent's COMPLETE ID and exact remaining prefix before repair.
        const identityPrefix = Buffer.from('{"id":' + JSON.stringify(payload.id) + ',');
        if (tail.length < identityPrefix.length ||
            !tail.subarray(0, identityPrefix.length).equals(identityPrefix) ||
            !bytes.subarray(0, tail.length).equals(tail)) {
          throw Error('promotion ambiguous partial tail');
        }
      }
      if (fs.fstatSync(fd).size !== stat.size) {
        throw Error('promotion ledger changed during recovery');
      }
      writeAll(fd, bytes.subarray(tail.length));
      // Preserve ambiguous interleaved bytes durably for explicit repair.
      fs.fsyncSync(fd);
      verifyAppendedRow(fd, bytes, stat.size - tail.length, payload.offset);
    }
    // Complete bytes can still be only in the page cache after writer death.
    if (found) fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  syncDir(dirname(ledger));
  const current = fs.lstatSync(ledger);
  if (current.dev !== payload.dev || current.ino !== payload.ino) {
    throw Error('promotion ledger replaced before index append');
  }
  if (payload.index) journalIndexAdd(payload.index.modelVersion, payload.index.add);
  if (payload.sweep) finishSweep(payload.sweep, row.id, row.ts);
  // Repeated WAL acknowledgement is safe by fact ID, not by WAL sequence.
  return { memory_event_id: payload.id, promoted_at: row.ts, source_key: payload.sourceKey };
}

function retire(path) {
  fs.unlinkSync(path);
  syncDir(dir);
}

export function recoverSourcePromotions() {
  if (!fs.existsSync(dir)) return [];
  safeDir();
  // Only the exclusive watermark owner runs this. A .tmp never authorized
  // target writes; discard even incomplete bytes, never replay them. Refuse
  // foreign ownership/types rather than following or deleting an alias.
  const temporary = fs.readdirSync(dir)
    .filter(name => /^mem_[0-9a-f]{16}\.json\.tmp$/.test(name)).sort();
  for (const name of temporary.slice(0, MAX_RECOVERY_ENTRIES)) {
    const path = join(dir, name);
    const stat = fs.lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || !privateOwner(stat)) {
      throw Error('promotion orphan temporary refused');
    }
    fs.unlinkSync(path);
  }
  if (temporary.length) syncDir(dir);
  if (temporary.length > MAX_RECOVERY_ENTRIES) throw Error('promotion temporary cleanup backlog');
  const names = fs.readdirSync(dir)
    .filter(name => /^mem_[0-9a-f]{16}\.json$/.test(name)).sort();
  const recovered = [];
  for (const name of names.slice(0, MAX_RECOVERY_ENTRIES)) {
    const path = join(dir, name);
    recovered.push(finish(load(path)));
    retire(path);
  }
  if (names.length > MAX_RECOVERY_ENTRIES) throw Error('promotion recovery backlog');
  return recovered;
}

function appendCheckpoint(ledger) {
  const fd = fs.openSync(ledger,
    flags.O_CREAT | flags.O_RDWR | flags.O_APPEND | flags.O_NOFOLLOW, 0o600);
  let stat;
  try {
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Error('promotion ledger refused');
    if (stat.size) {
      const last = Buffer.alloc(1);
      if (fs.readSync(fd, last, 0, 1, stat.size - 1) !== 1 || last[0] !== 10) {
        throw Error('promotion preexisting partial ledger');
      }
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  syncDir(dirname(ledger));
  return {dev: stat.dev, ino: stat.ino, offset: stat.size};
}

export function commitSourcePromotion({ row, bytes, index, sourceKey, queueReembed = false }) {
  safeDir();
  const payload = {
    id: row.id, row: bytes.toString('utf8'), sourceKey, index,
    ...appendCheckpoint(memoryLedgerPath()),
    ...(queueReembed ? {sweep: appendCheckpoint(sweepPath)} : {}),
  };
  const data = Buffer.from(JSON.stringify({
    version: 1, payload, sha256: digest(JSON.stringify(payload)),
  }) + '\n');
  if (data.length > MAX_RECORD_BYTES) throw Error('promotion intent exceeds supported size');
  const path = join(dir, row.id + '.json');
  if (fs.existsSync(path)) throw Error('promotion intent collision');
  const temporary = path + '.tmp';
  const out = fs.openSync(temporary,
    flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o600);
  try { writeAll(out, data); fs.fsyncSync(out); } finally { fs.closeSync(out); }
  fs.renameSync(temporary, path);
  syncDir(dir);
  finish(payload);
  retire(path);
}
