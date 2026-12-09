#!/usr/bin/env node
// inbox-events: turns appends to the mail and WhatsApp ledgers into typed events
// ("a known person is waiting on a reply", "that reply was sent", "a source went quiet").
//
// Energy budget, by construction:
//   - no interval timers; the process sleeps in the kernel until a ledger file is written
//     or a browser connects. The only timer is a one-shot debounce after a write.
//   - a drain is two read-only SQLite queries over a bounded window (about 30 ms of CPU),
//     measured and reported in state.meta so a regression is visible.
//   - bursts coalesce: the first write after a quiet spell drains at once, later writes
//     within MIN_GAP_MS share one drain.
//   - state is written and pushed only when it changed.
import { watch, readFileSync, writeFileSync, appendFileSync, renameSync, mkdirSync, statSync, existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMail, readWhatsapp } from './stores.mjs';
import { openItems, diff, coverageDiff } from './reduce.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(process.env.MEMORY_ROOT || join(HERE, '..'));
const OUT = join(ROOT, 'storage', 'inbox-events');
const SOURCES = join(ROOT, 'storage', 'sources');
const cfg = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const F = { state: join(OUT, 'state.json'), events: join(OUT, 'events.jsonl'), dismissed: join(OUT, 'dismissed.jsonl'), pending: join(OUT, 'pending.txt'), cursor: join(OUT, 'triage.cursor') };
const MIN_GAP_MS = 5000, SETTLE_MS = 300;
mkdirSync(OUT, { recursive: true });

let state = existsSync(F.state) ? JSON.parse(readFileSync(F.state, 'utf8')) : null;
const dismissed = new Map();
if (existsSync(F.dismissed)) for (const l of readFileSync(F.dismissed, 'utf8').split('\n')) {
  if (!l) continue; const d = JSON.parse(l); d.undo ? dismissed.delete(d.key) : dismissed.set(d.key, d.last_ts);
}
let recent = existsSync(F.events) ? readFileSync(F.events, 'utf8').trim().split('\n').filter(Boolean).slice(-40).map(l => JSON.parse(l)) : [];
const meta = { started_at: Date.now() / 1000, drains: 0, cpu_ms_total: 0, last_cpu_ms: 0, last_wall_ms: 0, last_error: null, writes: 0 };
const clients = new Set();

function coverage(nowS) {
  return Object.entries(cfg.sources).map(([source, s]) => {
    if (s.captured === false) return { source, state: 'not_captured', rules: false, note: s.note, last_ts: null };
    const path = s.ledger ? join(SOURCES, s.ledger) : join(ROOT, s.path);
    let last = null;
    try {
      const st = statSync(path);
      last = st.isDirectory() ? Math.max(0, ...readdirSync(path).map(n => statSync(join(path, n)).mtimeMs)) / 1000 || st.mtimeMs / 1000 : st.mtimeMs / 1000;
    } catch { /* missing path reads as stale */ }
    const stale = last == null || nowS - last > s.stale_hours * 3600;
    return { source, state: stale ? 'stale' : 'live', rules: !!s.rules, last_ts: last && Math.round(last), stale_hours: s.stale_hours, path: path.replace(ROOT, '.') };
  });
}

// What a session has not handled yet, rendered once here so the prompt hook only has to print a file.
// Only firm project events are listed; a session acknowledges with --ack once it has triaged them.
const WAKES = e => (['owed_opened', 'owed_updated'].includes(e.kind) && e.scope === 'project' && !e.soft) ||
  (e.kind === 'owed_closed' && e.scope === 'project' && e.channel === 'mail') || e.kind === 'source_stale';
function writePending() {
  const lines = existsSync(F.events) ? readFileSync(F.events, 'utf8').split('\n').filter(Boolean) : [];
  const from = existsSync(F.cursor) ? parseInt(readFileSync(F.cursor, 'utf8'), 10) || 0 : 0;
  const todo = lines.slice(from).map(l => JSON.parse(l)).filter(WAKES);
  const text = todo.length ? `[inbox-events] ${todo.length} unhandled since the last triage. Triage these before anything else, then run: ${process.execPath} ${join(HERE, 'eventd.mjs')} --ack\n` +
    todo.map(e => `- ${new Date(e.ts * 1000).toISOString().slice(0, 16)}Z ${e.kind} | ${e.channel || ''} | ${e.who || e.key}${e.reason ? ' | ' + e.reason : ''} | ${e.key}`).join('\n') + '\n' : '';
  const was = existsSync(F.pending) ? readFileSync(F.pending, 'utf8') : '';
  if (was !== text) writeFileSync(F.pending, text);
}

function drain(cause) {
  const t0 = performance.now(), c0 = process.cpuUsage(), nowS = Math.round(Date.now() / 1000);
  try {
    const mail = readMail(cfg, nowS), wa = readWhatsapp(cfg, nowS);
    const threads = [...mail.threads, ...wa.threads];
    const open = openItems(threads, cfg.scope, dismissed);
    const cov = coverage(nowS);
    const events = state ? [...diff(state.open, open, threads, dismissed, nowS), ...coverageDiff(state.coverage, cov, nowS)]
      : [{ id: `baseline${nowS}`, kind: 'baseline', key: 'baseline', ts: nowS, open: open.length, prov: { store: 'inbox-events', note: 'first run; items already open are not replayed as events' } }];
    const digest = createHash('sha1').update(JSON.stringify([open, cov.map(c => [c.source, c.state])])).digest('hex');
    const changed = !state || state.digest !== digest || events.length > 0;
    if (events.length) { appendFileSync(F.events, events.map(e => JSON.stringify(e)).join('\n') + '\n'); recent = [...recent, ...events].slice(-40); }
    if (events.length) writePending();
    const c = process.cpuUsage(c0);
    Object.assign(meta, { drains: meta.drains + 1, last_cpu_ms: +((c.user + c.system) / 1000).toFixed(1), last_wall_ms: +(performance.now() - t0).toFixed(1), last_cause: cause, last_drain_at: nowS, last_error: null });
    meta.cpu_ms_total = +(meta.cpu_ms_total + meta.last_cpu_ms).toFixed(1);
    if (changed) {
      state = { generated_at: nowS, digest, open, coverage: cov, counts: { mail_threads: mail.threads.length, mail_contacts: mail.contacts, whatsapp_sessions: wa.sessions ?? 0, dropped: threads.filter(t => t.status === 'dropped').length } };
      const tmp = `${F.state}.tmp`; writeFileSync(tmp, JSON.stringify(state)); renameSync(tmp, F.state); meta.writes++;
      push();
    }
  } catch (err) {
    meta.last_error = String(err?.message || err);
    console.error(new Date().toISOString(), 'drain failed:', meta.last_error);
  }
}

// One pending one-shot at most. Leading edge after a quiet spell, trailing edge inside a burst.
let pending = null, lastDrainMs = 0;
function schedule(cause) {
  if (pending) return;
  const wait = Math.max(SETTLE_MS, lastDrainMs + MIN_GAP_MS - Date.now());
  pending = setTimeout(() => { pending = null; lastDrainMs = Date.now(); drain(cause); }, wait);
}

const watchers = new Map();
function arm(name) {
  const path = join(SOURCES, cfg.sources[name].ledger);
  try {
    watchers.get(name)?.close();
    const w = watch(path, { persistent: true }, type => { if (type === 'rename') setTimeout(() => arm(name), 1000); schedule(name); });
    w.on('error', () => setTimeout(() => arm(name), 5000));
    watchers.set(name, w);
  } catch (err) { console.error('cannot watch', path, err.message); }
}

const view = () => ({ ...state, recent: recent.slice().reverse(), meta });
function push() { const frame = `data: ${JSON.stringify(view())}\n\n`; for (const res of clients) res.write(frame); }
const projectOnly = () => ({ generated_at: state.generated_at, open: state.open.filter(i => i.scope === 'project'), coverage: state.coverage,
  recent: recent.filter(e => e.scope === 'project' || e.key?.startsWith('source:')).slice(-40).reverse() });

function record(key, undo) {
  const item = state?.open.find(i => i.key === key);
  if (!undo && !item) return false;
  const row = { key, last_ts: item?.last_ts ?? null, at: Math.round(Date.now() / 1000), undo: !!undo, by: 'user' };
  appendFileSync(F.dismissed, JSON.stringify(row) + '\n');
  undo ? dismissed.delete(key) : dismissed.set(key, row.last_ts);
  drain(undo ? 'restore' : 'dismiss');
  return true;
}

const HOSTS = new Set([`127.0.0.1:${cfg.port}`, `localhost:${cfg.port}`]);
const server = createServer((req, res) => {
  if (!HOSTS.has(req.headers.host)) { res.writeHead(421).end(); return; } // refuses DNS rebinding
  const url = new URL(req.url, 'http://x');
  const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  if (req.method === 'GET' && url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(readFileSync(join(HERE, 'page.html'))); return; }
  if (req.method === 'GET' && url.pathname === '/state') return json(200, view());
  if (req.method === 'GET' && url.pathname === '/export') return json(200, projectOnly());
  if (req.method === 'GET' && url.pathname === '/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(view())}\n\n`);
    clients.add(res); req.on('close', () => clients.delete(res)); return;
  }
  if (req.method === 'POST' && (url.pathname === '/dismiss' || url.pathname === '/restore')) {
    if (req.headers['sec-fetch-site'] !== 'same-origin' && req.headers['x-inbox-events'] !== 'cli') return json(403, { error: 'cross-site request refused' });
    let body = ''; req.on('data', d => { body += d; if (body.length > 4096) req.destroy(); });
    req.on('end', () => { try { const ok = record(String(JSON.parse(body).key), url.pathname === '/restore'); json(ok ? 200 : 404, { ok }); } catch { json(400, { error: 'bad request' }); } });
    return;
  }
  res.writeHead(404).end();
});

if (process.argv.includes('--ack')) {
  const n = existsSync(F.events) ? readFileSync(F.events, 'utf8').split('\n').filter(Boolean).length : 0;
  writeFileSync(F.cursor, String(n)); writeFileSync(F.pending, ''); console.log(`acknowledged through event ${n}`);
}
else if (process.argv.includes('--once')) { drain('once'); console.log(JSON.stringify({ open: state.open.length, project: state.open.filter(i => i.scope === 'project').length, meta }, null, 1)); }
else if (process.argv.includes('--export')) { drain('export'); console.log(JSON.stringify(projectOnly())); }
else {
  drain('start'); lastDrainMs = Date.now(); writePending();
  for (const [name, s] of Object.entries(cfg.sources)) if (s.rules && s.ledger) arm(name);
  server.listen(cfg.port, '127.0.0.1', () => console.error(new Date().toISOString(), `inbox-events on http://127.0.0.1:${cfg.port}`));
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { for (const w of watchers.values()) w.close(); server.close(); process.exit(0); });
}
