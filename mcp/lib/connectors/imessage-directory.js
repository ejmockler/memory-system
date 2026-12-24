// iMessage display names: handle (phone / email) -> Contacts name, and group
// chat -> subject and member names, kept in a sidecar next to the connector
// state. iMessage facts carry the handle only; this is what turns it into a
// name at read time, for facts written before and after the sidecar existed.
// Derived data: deleting the file is safe, the next refresh rebuilds it. A
// refresh MERGES, so a contact removed from the address book keeps the name
// already learned. Names only: the keys are the normalized handles the ledger
// already holds (last 10 digits of a phone, lowercased email).
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectorStatePath } from '../config.js';
import {
  DEFAULT_CHAT_DB_PATH, buildContactMaps, isAppleAutoToken, isEmailHandle, normalizeEmail,
  normalizePhone, readChatThreads, resolveAddressBookDbPaths, resolveHandleName,
} from './_imessage-name-recovery.js';

const MAX_NAME = 80;
const MAX_MEMBERS = 32;
const GROUP_STYLE = 43;

export function imessageDirectoryPath() {
  return join(dirname(connectorStatePath('imessage')), 'directory.json');
}

const name = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, MAX_NAME) : null);

/** "+1 (909) 555-0100" -> "p:9095550100"; "A@B.com" -> "e:a@b.com"; else null. */
export function handleKey(handle) {
  if (typeof handle !== 'string' || handle.length === 0) return null;
  if (isEmailHandle(handle)) { const e = normalizeEmail(handle); return e ? `e:${e}` : null; }
  const p = normalizePhone(handle);
  return p ? `p:${p}` : null;
}

/** "iMessage;+;chat123" -> "chat123"; "any;-;+1909…" -> "+1909…"; bare ids pass through. */
export function chatTail(chatGuid) {
  if (typeof chatGuid !== 'string' || chatGuid.length === 0) return null;
  const tail = chatGuid.slice(chatGuid.lastIndexOf(';') + 1);
  return tail.length > 0 ? tail : null;
}

export function sanitizeImessageDirectory(value) {
  const out = { handles: {}, groups: {} };
  const v = value && typeof value === 'object' ? value : {};
  for (const [k, n] of Object.entries(v.handles && typeof v.handles === 'object' ? v.handles : {})) {
    if (/^[pe]:.+/.test(k) && name(n)) out.handles[k] = name(n);
  }
  for (const [k, g] of Object.entries(v.groups && typeof v.groups === 'object' ? v.groups : {})) {
    if (!/^chat\d+$/.test(k) || g == null || typeof g !== 'object') continue;
    const entry = { members: [...new Set((Array.isArray(g.members) ? g.members : []).map(name).filter(Boolean))].slice(0, MAX_MEMBERS) };
    if (name(g.name)) entry.name = name(g.name);
    if (entry.name || entry.members.length > 0) out.groups[k] = entry;
  }
  return out;
}

/** Merge a fresh read into what is already known. Fresh names win; nothing known is dropped. */
export function mergeImessageDirectory(previous, fresh) {
  const a = sanitizeImessageDirectory(previous), b = sanitizeImessageDirectory(fresh);
  Object.assign(a.handles, b.handles);
  for (const [k, g] of Object.entries(b.groups)) {
    const base = a.groups[k] || { members: [] };
    const merged = { members: [...new Set([...g.members, ...base.members])].slice(0, MAX_MEMBERS) };
    if (g.name || base.name) merged.name = g.name || base.name;
    a.groups[k] = merged;
  }
  return a;
}

let memo = { path: null, key: null, dir: null };
/** The directory on disk, memoized by mtime and size. Empty when absent or unreadable. */
export function loadImessageDirectory({ path = imessageDirectoryPath() } = {}) {
  try {
    const st = statSync(path);
    const key = `${st.mtimeMs}:${st.size}`;
    if (memo.path === path && memo.key === key) return memo.dir;
    const dir = sanitizeImessageDirectory(JSON.parse(readFileSync(path, 'utf8')));
    dir.stamp = key;
    memo = { path, key, dir };
    return dir;
  } catch {
    return { handles: {}, groups: {}, stamp: 'absent' };
  }
}

/** Contact name for a handle, or null. */
export function resolveImessageHandle(dir, handle) {
  const k = handleKey(handle);
  return (k && dir && dir.handles && dir.handles[k]) || null;
}

/** Names that identify a chat: the contact for a 1:1 chat; the subject and the
 *  member names for a group. Accepts a chat guid or its tail. */
export function imessageChatNames(dir, chatGuid) {
  const tail = chatTail(chatGuid);
  if (tail == null || dir == null) return [];
  const g = dir.groups && dir.groups[tail];
  if (g) return [...(g.name ? [g.name] : []), ...g.members];
  const n = resolveImessageHandle(dir, tail);
  return n ? [n] : [];
}

/** Build the directory from contact maps and (optionally) chat.db threads. */
export function projectImessageDirectory(contactMaps, threads = []) {
  const out = { handles: {}, groups: {} };
  const maps = contactMaps || {};
  for (const [k, n] of maps.phoneToName instanceof Map ? maps.phoneToName : []) out.handles[`p:${k}`] = n;
  for (const [k, n] of maps.emailToName instanceof Map ? maps.emailToName : []) out.handles[`e:${k}`] = n;
  for (const t of Array.isArray(threads) ? threads : []) {
    const tail = chatTail(t && t.guid);
    const handles = Array.isArray(t && t.handles) ? t.handles : [];
    if (tail == null || !/^chat\d+$/.test(tail) || !(t.style === GROUP_STYLE || handles.length > 1)) continue;
    const entry = { members: [] };
    if (typeof t.display_name === 'string' && !isAppleAutoToken(t.display_name)) entry.name = t.display_name.trim();
    for (const h of handles) {
      const n = resolveHandleName(h, maps);
      if (n && !entry.members.includes(n)) entry.members.push(n);
    }
    out.groups[tail] = entry;
  }
  return sanitizeImessageDirectory(out);
}

/** Read Contacts and chat.db (both read-only), merge with the file, write 0600. */
export async function refreshImessageDirectory({
  path = imessageDirectoryPath(), contactMaps = null, addressBookDbPaths = null, chatDbPath = DEFAULT_CHAT_DB_PATH,
} = {}) {
  const maps = contactMaps || await buildContactMaps(addressBookDbPaths || resolveAddressBookDbPaths());
  const threads = await readChatThreads(chatDbPath);
  const fresh = projectImessageDirectory(maps, threads);
  let previous = {};
  try { previous = JSON.parse(readFileSync(path, 'utf8')); } catch { /* first run */ }
  const merged = mergeImessageDirectory(previous, fresh);
  const body = JSON.stringify(merged);
  const counts = { handles: Object.keys(merged.handles).length, groups: Object.keys(merged.groups).length };
  if (body === JSON.stringify(sanitizeImessageDirectory(previous))) return { ...counts, changed: false };
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return { ...counts, changed: true };
}

let lastRefresh = 0, running = null;
/** Best-effort refresh for the connector loop: at most one per `minIntervalMs`. Never throws. */
export function maybeRefreshImessageDirectory({ minIntervalMs = 60 * 60 * 1000, now = Date.now(), ...opts } = {}) {
  if (running || now - lastRefresh < minIntervalMs) return running || Promise.resolve(null);
  lastRefresh = now;
  running = refreshImessageDirectory(opts).catch(() => null).finally(() => { running = null; });
  return running;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { console.log(JSON.stringify(await refreshImessageDirectory())); }
  catch { console.error('imessage_directory_read_failed'); process.exitCode = 1; }
}
