// WhatsApp display names: chat jid -> chat name (group subject, or the contact
// of a 1:1 chat) and sender jid -> display name, kept in a sidecar next to the
// connector state. WhatsApp facts carry jids in parties and no chat name; this
// is what lets recall say which group a message is from and lets a group be
// found by name, for facts written before and after the sidecar existed.
// Derived data: deleting the file is safe, the next refresh rebuilds it from
// ChatStorage.sqlite (read-only) and the source ledger. A refresh MERGES and
// never drops a name it learned earlier. Names only, keyed by the jids the
// ledger already holds.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectorStatePath, sourceLedgerPath } from '../config.js';
import { streamLedgerLines } from '../synthesis/_ledger-stream.js';
import { isResolvedName } from './whatsapp-name-recovery.js';
import { buildGroupMemberNamesFromDb, buildPartnerAndPushNameMapsFromDb } from './whatsapp-sender-index.js';

const MAX_NAME = 80;
const JID = /^[^\s@]{1,64}@(g\.us|s\.whatsapp\.net|lid|broadcast|bot|newsletter)$/;

export function whatsappDirectoryPath() {
  return join(dirname(connectorStatePath('whatsapp')), 'directory.json');
}

const name = (v) => {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  return s.length > 0 && isResolvedName(s) ? s : null;
};
const jid = (v) => (typeof v === 'string' && JID.test(v) ? v : null);
const section = (v) => {
  const out = {};
  for (const [k, n] of v instanceof Map ? v : Object.entries(v && typeof v === 'object' ? v : {})) {
    if (jid(k) && name(n)) out[k] = name(n);
  }
  return out;
};

/** Keep only well-formed entries: jid keys, real names (a formatted phone number is not a name). */
export function sanitizeWhatsAppDirectory(value) {
  const v = value && typeof value === 'object' ? value : {};
  return { chats: section(v.chats), senders: section(v.senders) };
}

/** Merge a fresh read into what is already known. Fresh names win; nothing known is dropped. */
export function mergeWhatsAppDirectory(previous, fresh) {
  const a = sanitizeWhatsAppDirectory(previous), b = sanitizeWhatsAppDirectory(fresh);
  return { chats: { ...a.chats, ...b.chats }, senders: { ...a.senders, ...b.senders } };
}

let memo = { path: null, key: null, dir: null };
/** The directory on disk, memoized by mtime and size. Empty when absent or unreadable. */
export function loadWhatsAppDirectory({ path = whatsappDirectoryPath() } = {}) {
  try {
    const st = statSync(path);
    const key = `${st.mtimeMs}:${st.size}`;
    if (memo.path === path && memo.key === key) return memo.dir;
    const dir = sanitizeWhatsAppDirectory(JSON.parse(readFileSync(path, 'utf8')));
    dir.stamp = key;
    memo = { path, key, dir };
    return dir;
  } catch {
    return { chats: {}, senders: {}, stamp: 'absent' };
  }
}

/** Name of a chat (group subject or 1:1 contact), or null. */
export function whatsappChatName(dir, chatJid) {
  return (dir && typeof chatJid === 'string' && dir.chats && dir.chats[chatJid]) || null;
}
/** Display name of a sender jid; a 1:1 chat's name also names its partner. */
export function whatsappSenderName(dir, senderJid) {
  if (dir == null || typeof senderJid !== 'string' || senderJid.endsWith('@g.us')) return null;
  return (dir.senders && dir.senders[senderJid]) || (dir.chats && dir.chats[senderJid]) || null;
}

/** Names the connector already stamped on source rows (works without the database). */
export function namesFromLedger(ledgerPath = sourceLedgerPath('whatsapp')) {
  const out = { chats: {}, senders: {} };
  try {
    streamLedgerLines(ledgerPath, (row) => {
      const rc = row && row.raw_content;
      if (!rc || typeof rc !== 'object') return;
      if (jid(rc.session_jid) && name(rc.session_label)) out.chats[rc.session_jid] = name(rc.session_label);
      if (rc.is_from_me !== 1 && rc.is_from_me !== true && jid(rc.sender_jid) && name(rc.sender_name)) {
        out.senders[rc.sender_jid] = name(rc.sender_name);
      }
    });
  } catch { /* the database read below still applies */ }
  return out;
}

/** Names from an open ChatStorage handle: sessions, group members, push names. */
export function namesFromDb(db) {
  const { partnerByJid, pushByJid } = buildPartnerAndPushNameMapsFromDb(db);
  const members = buildGroupMemberNamesFromDb(db);
  const chats = {};
  for (const [k, n] of pushByJid) if (!k.endsWith('@g.us')) chats[k] = n;
  for (const [k, n] of partnerByJid) chats[k] = n; // a saved name beats a push name
  return { chats, senders: { ...Object.fromEntries(pushByJid), ...Object.fromEntries(members) } };
}

async function readDb(chatStoragePath) {
  if (typeof chatStoragePath !== 'string' || !existsSync(chatStoragePath)) return {};
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(chatStoragePath, { readOnly: true });
    return namesFromDb(db);
  } catch {
    return {};
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** Read the ledger and the database, merge with the file, write 0600. */
export async function refreshWhatsAppDirectory({ path = whatsappDirectoryPath(), ledgerPath, chatStoragePath = null } = {}) {
  let previous = {};
  try { previous = JSON.parse(readFileSync(path, 'utf8')); } catch { /* first run */ }
  const merged = mergeWhatsAppDirectory(mergeWhatsAppDirectory(previous, namesFromLedger(ledgerPath)), await readDb(chatStoragePath));
  const body = JSON.stringify(merged);
  const counts = { chats: Object.keys(merged.chats).length, senders: Object.keys(merged.senders).length };
  if (body === JSON.stringify(sanitizeWhatsAppDirectory(previous))) return { ...counts, changed: false };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return { ...counts, changed: true };
}

let lastRefresh = 0, running = null;
/** Best-effort refresh for the connector loop: at most one per `minIntervalMs`. Never throws. */
export function maybeRefreshWhatsAppDirectory({ minIntervalMs = 60 * 60 * 1000, now = Date.now(), ...opts } = {}) {
  if (running || now - lastRefresh < minIntervalMs) return running || Promise.resolve(null);
  lastRefresh = now;
  running = refreshWhatsAppDirectory(opts).catch(() => null).finally(() => { running = null; });
  return running;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { homedir } = await import('node:os');
  const chatStoragePath = join(homedir(), 'Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared', 'ChatStorage.sqlite');
  try { console.log(JSON.stringify(await refreshWhatsAppDirectory({ chatStoragePath }))); }
  catch { console.error('whatsapp_directory_read_failed'); process.exitCode = 1; }
}
