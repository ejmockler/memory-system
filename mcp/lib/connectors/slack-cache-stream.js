import {validHistoryEvidence} from './slack-history-exclusions.js';
// The parser writes only allowlisted rows to an already-unlinked file descriptor.
// A manifest published after successful decoding seals the entire input before
// ledger writes. Positional reads let validation and ingestion use the same inode.
import {validQuoteVisibility} from './slack-quote-visibility.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./slack-cache/read_cache.py', import.meta.url));
const pythonDefault = fileURLToPath(new URL('../../../.venv-slack/bin/python', import.meta.url));
const MAX_ROW = 32 * 1024 * 1024; // Previous maximum valid single projected row.
const invalid = () => new Error('slack_cache_invalid_output');
const id = /^[A-Z][A-Z0-9]+$/;
const stamp = /^\d{10,}\.[0-9]{6}$/;
const channelKinds = new Set(['im', 'mpim', 'private_channel', 'public_channel']);
const eventKeys = new Set(['workspaceId', 'channelId', 'selfUserId', 'channelKind', 'msg']);
const messageKeys = new Set(['ts', 'user', 'subtype', 'text', 'thread_ts', 'bot_id', 'edited', 'files']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function projectedEvent(event) {
  if (!record(event) || !Object.keys(event).every(k => eventKeys.has(k)) ||
      ![event.workspaceId, event.selfUserId, event.channelId].every(v => typeof v === 'string' && id.test(v)) ||
      !channelKinds.has(event.channelKind) || !record(event.msg)) return false;
  const msg = event.msg;
  if (typeof msg.ts !== 'string' || !stamp.test(msg.ts) ||
      !Array.isArray(msg.files) || !msg.files.every(f => record(f) && Object.keys(f).length === 1 && typeof f.id === 'string')) return false;
  if (Object.hasOwn(msg, 'edited') && !(record(msg.edited) && Object.keys(msg.edited).length === 1 &&
      typeof msg.edited.ts === 'string' && stamp.test(msg.edited.ts))) return false;
  return Object.keys(msg).every(k => messageKeys.has(k) && (k === 'edited' || k === 'files' || typeof msg[k] === 'string'));
}

async function parseToFile(file, { profile, python, signal, quoteVisibility, historyExclusions, allowLegacyHistory }) {
  signal?.throwIfAborted();
  const child = spawn(python || process.env.SLACK_CACHE_PYTHON || pythonDefault,
    [script, profile || process.env.SLACK_CACHE_PROFILE || join(homedir(), 'Library/Application Support/Slack'), '--rows', ...(quoteVisibility ? ['--quote-visibility'] : []), ...(historyExclusions ? ['--history-exclusions'] : [])],
    { stdio: ['ignore', 'pipe', 'ignore', file.fd] });
  let failed = false, size = 0, terminate;
  const result = [];
  const cancel = () => {
    if (failed) return;
    failed = true;
    child.kill('SIGTERM');
    terminate = setTimeout(() => child.kill('SIGKILL'), 1000);
    terminate.unref();
  };
  const deadline = setTimeout(cancel, 60000);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const status = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.stdout.on('error', cancel);
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > (historyExclusions ? 768*1024 : quoteVisibility ? 512*1024 : 1024)) cancel();
        else result.push(chunk);
      });
      child.once('close', resolve);
    });
    signal?.throwIfAborted();
    if (failed || status !== 0) throw new Error('slack_cache_read_failed');
    const output = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(result));
    if (!/^[^\r\n]+\n$/.test(output)) throw invalid();
    const manifest = JSON.parse(output);
    if (!record(manifest) || !Object.keys(manifest).every(k => ['rows', 'snapshots', 'oversized'].includes(k) || (quoteVisibility && k === 'visibility') || (historyExclusions && k === 'history')) || !Object.hasOwn(manifest, 'rows') || !Object.hasOwn(manifest, 'snapshots') ||
        (Object.hasOwn(manifest, 'oversized') && (!Number.isSafeInteger(manifest.oversized) || manifest.oversized < 1 || manifest.oversized > 1000000)) ||
        !Number.isSafeInteger(manifest.rows) || manifest.rows < 0 ||
        !Number.isSafeInteger(manifest.snapshots) || manifest.snapshots < 1) throw invalid();
    if (historyExclusions && !(allowLegacyHistory && !Object.hasOwn(manifest,'history')) && !validHistoryEvidence(manifest.history)) throw invalid();
    if (manifest.visibility != null && !validQuoteVisibility(manifest.visibility)) manifest.visibility = null;
    return manifest;
  } finally {
    clearTimeout(deadline);
    clearTimeout(terminate);
    signal?.removeEventListener('abort', cancel);
  }
}

async function* events(file, signal) {
  const buf = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let position = 0, pieces = [], length = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buf, 0, buf.length, position);
    if (!bytesRead) break;
    position += bytesRead;
    const chunk = buf.subarray(0, bytesRead);
    let offset = 0;
    while (offset < bytesRead) {
      const end = chunk.indexOf(10, offset);
      const piece = chunk.subarray(offset, end < 0 ? bytesRead : end);
      length += piece.length;
      if (length > MAX_ROW) throw invalid();
      if (end < 0) { pieces.push(Buffer.from(piece)); break; }
      const line = pieces.length ? Buffer.concat([...pieces, piece], length) : piece;
      const event = JSON.parse(decoder.decode(line));
      if (!projectedEvent(event)) throw invalid();
      pieces = []; length = 0; offset = end + 1;
      signal?.throwIfAborted();
      yield event;
    }
  }
  if (length) throw invalid(); // A partial final line is never a complete snapshot.
}

export async function openDesktopSnapshot(options = {}) {
  const path = join(tmpdir(), 'memory-slack-rows-' + randomUUID());
  const file = await open(path, 'wx+', 0o600);
  try {
    await unlink(path);
    const { snapshots, rows: count, oversized, visibility, history } = await parseToFile(file, options);
    let verified = 0;
    for await (const row of events(file, options.signal)) verified++;
    if (verified !== count) throw invalid();
    return { snapshots, count, ...(options.quoteVisibility ? {visibility} : {}), ...(options.historyExclusions ? {history} : {}), ...(oversized ? { oversized } : {}), rows: events(file, options.signal), close: () => file.close() };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function readDesktopCache(options) {
  const snapshot = await openDesktopSnapshot(options);
  try {
    const rows = [];
    for await (const row of snapshot.rows) rows.push(row);
    return { snapshots: snapshot.snapshots, rows, ...(snapshot.oversized ? { oversized: snapshot.oversized } : {}) };
  } finally { await snapshot.close(); }
}
