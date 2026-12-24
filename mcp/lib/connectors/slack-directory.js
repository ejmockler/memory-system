// Slack display names: workspace, member and channel names read from the
// desktop cache, kept in a sidecar next to the connector state. Slack rows
// carry only ids (user U…, channel C…/D…); this is what turns them into names
// at read time. Derived data: deleting the file is safe, the next refresh
// rebuilds it. The cache evicts members, so a refresh MERGES and never drops a
// name it learned earlier. Names only: no emails, phones or message text.
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectorStatePath, sourceLedgerPath } from '../config.js';
import { streamLedgerLines } from '../synthesis/_ledger-stream.js';

const ID = /^[A-Z][A-Z0-9]+$/;
const KINDS = new Set(['im', 'mpim', 'public_channel', 'private_channel']);
const MAX_NAME = 80;
const MAX_OUTPUT = 8 * 1024 * 1024;
const script = fileURLToPath(new URL('./slack-cache/read_directory.py', import.meta.url));
const pythonDefault = fileURLToPath(new URL('../../../.venv-slack/bin/python', import.meta.url));

export function slackDirectoryPath() {
  return join(dirname(connectorStatePath('slack')), 'directory.json');
}

const name = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, MAX_NAME) : null);
const id = (v) => (typeof v === 'string' && ID.test(v) ? v : null);

/** Keep only well-formed entries of a directory object (file or reader output). */
export function sanitizeDirectory(value) {
  const out = { teams: {} };
  const teams = value && typeof value === 'object' && value.teams && typeof value.teams === 'object' ? value.teams : {};
  for (const [team, t] of Object.entries(teams)) {
    if (!id(team) || t == null || typeof t !== 'object') continue;
    const entry = { self: id(t.self), name: name(t.name), users: {}, channels: {}, authors: {} };
    for (const [u, n] of Object.entries(t.users && typeof t.users === 'object' ? t.users : {})) {
      if (id(u) && name(n)) entry.users[u] = name(n);
    }
    for (const [c, m] of Object.entries(t.channels && typeof t.channels === 'object' ? t.channels : {})) {
      if (!id(c) || m == null || typeof m !== 'object') continue;
      const ch = {};
      if (KINDS.has(m.kind)) ch.kind = m.kind;
      if (name(m.name)) ch.name = name(m.name);
      if (id(m.user)) ch.user = id(m.user);
      entry.channels[c] = ch;
    }
    for (const [c, list] of Object.entries(t.authors && typeof t.authors === 'object' ? t.authors : {})) {
      if (id(c) && Array.isArray(list)) entry.authors[c] = [...new Set(list.filter(id))].sort();
    }
    out.teams[team] = entry;
  }
  return out;
}

/** Merge a fresh read into what is already known. Nothing known is dropped. */
export function mergeDirectory(previous, fresh) {
  const a = sanitizeDirectory(previous), b = sanitizeDirectory(fresh);
  for (const [team, t] of Object.entries(b.teams)) {
    const base = a.teams[team] || { self: null, name: null, users: {}, channels: {}, authors: {} };
    base.self = t.self || base.self;
    base.name = t.name || base.name;
    Object.assign(base.users, t.users);
    for (const [c, m] of Object.entries(t.channels)) base.channels[c] = { ...(base.channels[c] || {}), ...m };
    for (const [c, list] of Object.entries(t.authors)) base.authors[c] = [...new Set([...(base.authors[c] || []), ...list])].sort();
    a.teams[team] = base;
  }
  return a;
}

let memo = null; // { path, mtimeMs, size, dir }
/** The directory on disk, or an empty one. Never throws. Reloads when the file changes. */
export function loadSlackDirectory({ path = slackDirectoryPath() } = {}) {
  try {
    const st = statSync(path);
    if (memo && memo.path === path && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.dir;
    const dir = sanitizeDirectory(JSON.parse(readFileSync(path, 'utf8')));
    dir.stamp = `${st.mtimeMs}:${st.size}`;
    memo = { path, mtimeMs: st.mtimeMs, size: st.size, dir };
    return dir;
  } catch {
    return { teams: {}, stamp: 'absent' };
  }
}

/** "slack:<team>:<channel>:<ts>" -> {team, channel}, else null. */
export function parseSlackMsgId(sourceMsgId) {
  if (typeof sourceMsgId !== 'string') return null;
  const p = sourceMsgId.split(':');
  return p.length >= 4 && p[0] === 'slack' && id(p[1]) && id(p[2]) ? { team: p[1], channel: p[2] } : null;
}

/**
 * Names for one message. `user` is the author id, or "self" for the operator.
 * Every field is null when unknown; ids are never returned as names.
 */
export function resolveSlack(dir, { team, channel, user }) {
  const t = dir && dir.teams ? dir.teams[team] : null;
  const ch = t ? t.channels[channel] : null;
  const kind = (ch && ch.kind) || (typeof channel === 'string' && channel.startsWith('D') ? 'im' : null);
  const isSelf = user === 'self' || (t != null && t.self != null && user === t.self);
  const peer = kind === 'im' && ch && ch.user && t ? t.users[ch.user] || null : null;
  return {
    is_self: isSelf,
    sender_name: isSelf ? null : (t && typeof user === 'string' ? t.users[user] || null : null),
    workspace_name: t ? t.name : null,
    channel_name: ch && ch.name ? ch.name : null,
    dm_with: peer,
    kind,
  };
}

/** A label for the chat: "#channel (Workspace)", "DM with X (Workspace)", or null. */
export function slackChatLabel(r) {
  const base = r.channel_name ? `#${r.channel_name}` : r.kind === 'im' && r.dm_with ? `DM with ${r.dm_with}` : null;
  if (base == null) return r.workspace_name ? `Slack ${r.workspace_name}` : null;
  return r.workspace_name ? `${base} (${r.workspace_name})` : base;
}

/** [[name, threadKey]] for the thread index: channel names, DM partners, authors. */
export function slackThreadNames(dir) {
  const out = [];
  for (const [team, t] of Object.entries((dir && dir.teams) || {})) {
    const keys = new Set([...Object.keys(t.channels), ...Object.keys(t.authors)]);
    for (const c of keys) {
      const key = `slack:${team}:${c}`;
      const ch = t.channels[c] || {};
      if (ch.name) out.push([ch.name, key]);
      if (ch.user && t.users[ch.user]) out.push([t.users[ch.user], key]);
      for (const u of t.authors[c] || []) if (u !== t.self && t.users[u]) out.push([t.users[u], key]);
    }
  }
  return out;
}

/** Who wrote in which channel, from the Slack source ledger (ids only). */
export function authorsFromLedger(ledgerPath = sourceLedgerPath('slack')) {
  const teams = {};
  streamLedgerLines(ledgerPath, (row) => {
    const rc = row && row.raw_content;
    if (!rc || !id(rc.workspace_id) || !id(rc.channel_id) || !id(rc.user)) return;
    const t = (teams[rc.workspace_id] ||= { authors: {} });
    (t.authors[rc.channel_id] ||= new Set()).add(rc.user);
  });
  for (const t of Object.values(teams)) for (const c of Object.keys(t.authors)) t.authors[c] = [...t.authors[c]];
  return { teams };
}

function readCacheDirectory({ python, profile, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(python || process.env.SLACK_CACHE_PYTHON || pythonDefault,
      [script, profile || process.env.SLACK_CACHE_PROFILE || join(homedir(), 'Library/Application Support/Slack')],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = []; let size = 0, failed = false;
    const cancel = () => { failed = true; child.kill('SIGKILL'); };
    const deadline = setTimeout(cancel, 120000);
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('error', (e) => { clearTimeout(deadline); reject(e); });
    child.stdout.on('data', (c) => { size += c.length; if (size > MAX_OUTPUT) cancel(); else chunks.push(c); });
    child.once('close', (status) => {
      clearTimeout(deadline);
      if (failed || status !== 0) return reject(new Error('slack_directory_read_failed'));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('slack_directory_read_failed')); }
    });
  });
}

/** Read the cache, merge with the file and the ledger's authors, write 0600. */
export async function refreshSlackDirectory({ path = slackDirectoryPath(), ledgerPath, readCache = readCacheDirectory, ...opts } = {}) {
  const fresh = await readCache(opts);
  let previous = { teams: {} };
  try { previous = JSON.parse(readFileSync(path, 'utf8')); } catch { /* first run */ }
  const merged = mergeDirectory(mergeDirectory(previous, fresh), authorsFromLedger(ledgerPath));
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  const teams = Object.values(merged.teams);
  return { teams: teams.length, users: teams.reduce((n, t) => n + Object.keys(t.users).length, 0),
    channels: teams.reduce((n, t) => n + Object.keys(t.channels).length, 0) };
}

let lastRefresh = 0, running = null;
/** Best-effort refresh for the connector loop: at most one per `minIntervalMs`. Never throws. */
export function maybeRefreshSlackDirectory({ minIntervalMs = 10 * 60 * 1000, now = Date.now(), ...opts } = {}) {
  if (running || now - lastRefresh < minIntervalMs) return running || Promise.resolve(null);
  lastRefresh = now;
  running = refreshSlackDirectory(opts).catch(() => null).finally(() => { running = null; });
  return running;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { console.log(JSON.stringify(await refreshSlackDirectory())); }
  catch { console.error('slack_directory_read_failed'); process.exitCode = 1; }
}
