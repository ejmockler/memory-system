// Reads the live Mail and WhatsApp stores read-only and returns one evaluated
// record per conversation. The ledgers are not used as truth here: they cannot
// tell a sent reply from a draft autosave, and they never see a draft deleted.
// Each connection is opened for one drain and closed, so no lock or descriptor
// is held while idle.
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const RULES = { mail: 'mail.last_inbound_unanswered@1', whatsapp: 'whatsapp.last_inbound_unanswered@1' };
const COREDATA_EPOCH = 978307200;
const ROLE_LOCAL = /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|postmaster|bounces?|calendar-noreply|news(letter)?|marketing|billing|receipts?|alerts?|updates?|digest|service|support|info|hello|team)([+._-].*)?$/i;
const INVITE_SUBJECT = /^(updated invitation|invitation|accepted|declined|tentatively accepted|new response|canceled event|notes):/i;

export function mailIndexPath() {
  const root = join(homedir(), 'Library', 'Mail');
  const v = readdirSync(root).filter(n => /^V\d+$/.test(n)).sort((a, b) => +b.slice(1) - +a.slice(1))[0];
  return join(root, v, 'MailData', 'Envelope Index');
}
export const whatsappPath = () => join(homedir(), 'Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared', 'ChatStorage.sqlite');

export function boxKind(url) {
  const tail = decodeURIComponent(String(url || '').split('/').slice(3).join('/')).toLowerCase();
  if (/sent/.test(tail)) return 'sent';
  if (/draft/.test(tail)) return 'drafts';
  if (/spam|junk/.test(tail)) return 'spam';
  if (/trash|deleted|bin$/.test(tail)) return 'trash';
  if (/^inbox$/.test(tail)) return 'inbox';
  if (/all mail|archive/.test(tail)) return 'all';
  return 'other';
}

// Pure. msgs: one conversation, any order. Returns null when no human inbound is involved.
export function evalMailConversation(msgs, ctx) {
  const live = msgs.filter(m => !m.kinds.has('trash')).sort((a, b) => a.ts - b.ts);
  const drafts = live.filter(m => m.kinds.has('drafts'));
  const real = live.filter(m => !m.kinds.has('drafts'));
  if (!real.length) return null;
  const last = real[real.length - 1];
  const fromMe = m => m.kinds.has('sent');
  if (fromMe(last)) return { status: 'answered', by: last.id, last_ts: last.ts };
  if (INVITE_SUBJECT.test(`${last.pre || ''}${last.subj || ''}`) || /calendar-noreply|gemini-notes/.test(last.addr)) return { status: 'invite', last_ts: last.ts };
  const spam = last.kinds.has('spam');
  const isContact = ctx.lastSentTo.has(last.addr);
  const isReply = real.some(fromMe);
  const local = last.addr.split('@')[0];
  let tier;
  if (isContact) tier = 'contact';
  else if (isReply) tier = 'reply';
  else if (!spam && last.kinds.has('inbox') && !ROLE_LOCAL.test(local) && last.toMe) tier = 'new_person';
  else return { status: 'dropped', spam, last_ts: last.ts };
  const sentAfter = ctx.lastSentTo.get(last.addr);
  if (sentAfter && sentAfter > last.ts) return { status: 'answered_elsewhere', last_ts: last.ts };
  const draft = drafts.length ? drafts[drafts.length - 1] : null;
  return {
    status: 'owed', tier, spam, last_ts: last.ts, addressed: last.toMe === 'to' ? 'direct' : last.toMe === 'cc' ? 'cc' : 'unknown',
    who: { name: last.name || last.addr, addr: last.addr }, subject: `${last.pre || ''}${last.subj || ''}`.trim(),
    snippet: clip(last.snip), draft_ts: draft ? draft.ts : null, toCompany: !!last.toCompany,
    prov: { store: 'mail.envelope_index', rowid: last.id, conversation_id: last.conv, ledger: 'mail', ledger_source_msg_id: `rowid:${last.id}`, rule: RULES.mail },
  };
}

export function readMail(cfg, nowS = Date.now() / 1000) {
  const db = new DatabaseSync(mailIndexPath(), { readOnly: true });
  try {
    const kinds = new Map(db.prepare('select ROWID id, url from mailboxes').all().map(r => [r.id, boxKind(r.url)]));
    const sentIds = [...kinds].filter(([, k]) => k === 'sent').map(([id]) => id);
    const inList = sentIds.join(',') || '0';
    // The address book of people the user has written to changes only when something is sent,
    // so it is cached on the newest Sent row and rebuilt only when that moves.
    const sentMark = db.prepare(`select max(message_id) m, count(*) n from labels where mailbox_id in (${inList})`).get();
    const mark = `${sentMark.m}:${sentMark.n}`;
    if (sentCache.mark === mark) return finishMail(db, cfg, kinds, sentCache.me, sentCache.lastSentTo, nowS);
    const me = new Set(cfg.extra_my_addresses.map(s => s.toLowerCase()));
    for (const r of db.prepare(`select distinct lower(a.address) addr from messages m join addresses a on a.ROWID=m.sender
        where m.mailbox in (${inList}) or m.ROWID in (select message_id from labels where mailbox_id in (${inList}))`).all()) me.add(r.addr);
    const lastSentTo = new Map();
    for (const r of db.prepare(`select lower(a.address) addr, max(m.date_received) ts from recipients r
        join messages m on m.ROWID=r.message join addresses a on a.ROWID=r.address
        where m.mailbox in (${inList}) or m.ROWID in (select message_id from labels where mailbox_id in (${inList})) group by 1`).all())
      if (!me.has(r.addr)) lastSentTo.set(r.addr, r.ts);
    Object.assign(sentCache, { mark, me, lastSentTo });
    return finishMail(db, cfg, kinds, me, lastSentTo, nowS);
  } finally { db.close(); }
}
const sentCache = { mark: null, me: null, lastSentTo: null };

function finishMail(db, cfg, kinds, me, lastSentTo, nowS) {
  {
    const since = Math.floor(nowS - cfg.mail_window_days * 86400);
    // Bulk mail is excluded in SQL by the three flags Mail itself computes.
    const rows = db.prepare(`select m.ROWID id, cast(m.message_id as text) mid, cast(m.conversation_id as text) conv, m.date_received ts, lower(a.address) addr, a.comment name,
        s.subject subj, m.subject_prefix pre, m.mailbox box, sm.summary snip,
        (select group_concat(l.mailbox_id) from labels l where l.message_id=m.ROWID) labels
      from messages m left join addresses a on a.ROWID=m.sender left join subjects s on s.ROWID=m.subject left join summaries sm on sm.ROWID=m.summary
      where m.date_received > ? and m.deleted=0 and coalesce(m.automated_conversation,0)=0 and coalesce(m.unsubscribe_type,0)=0 and coalesce(m.list_id_hash,0)=0`).all(since);
    const convs = new Map(), seen = new Set();
    for (const r of rows) {
      r.addr = r.addr || '';
      r.kinds = new Set([kinds.get(r.box), ...String(r.labels || '').split(',').filter(Boolean).map(id => kinds.get(+id))]);
      // Gmail keeps an unlabelled All Mail copy of every draft. A message from the user counts as
      // sent only when it carries the Sent label; otherwise it is a draft.
      if (me.has(r.addr) && !r.kinds.has('sent')) r.kinds.add('drafts');
      const dedup = r.mid && r.mid !== '0' ? `${r.mid}:${r.kinds.has('drafts') ? 'd' : 'm'}` : `r${r.id}`;
      if (seen.has(dedup) && !r.kinds.has('spam')) continue;
      seen.add(dedup);
      const key = r.conv && r.conv !== '0' ? r.conv : `solo${r.id}`;
      if (!convs.has(key)) convs.set(key, []);
      convs.get(key).push(r);
    }
    const recips = db.prepare('select lower(a.address) addr, r.type type from recipients r join addresses a on a.ROWID=r.address where r.message=?');
    const out = [];
    for (const [key, msgs] of convs) {
      const real = msgs.filter(m => !m.kinds.has('drafts') && !m.kinds.has('trash')).sort((a, b) => a.ts - b.ts);
      const last = real[real.length - 1];
      if (last && !last.kinds.has('sent')) {
        for (const rc of recips.all(last.id)) {
          if (!me.has(rc.addr)) continue;
          last.toMe = rc.type === 0 ? 'to' : (last.toMe || 'cc');
          if (cfg.scope.mail_domains.includes(rc.addr.split('@')[1])) last.toCompany = true;
        }
      }
      const ev = evalMailConversation(msgs, { me, lastSentTo });
      if (ev) out.push({ key: `mail:${key}`, channel: 'mail', ...ev });
    }
    return { threads: out, me: me.size, contacts: lastSentTo.size, rows: rows.length };
  }
}

const WA_SUBSTANTIVE = new Set([0, 1, 2, 3, 4, 5, 7, 8, 9, 11, 12, 13, 15]);
export function evalWhatsappSession(sess, msgs, ctx) {
  const real = msgs.filter(m => WA_SUBSTANTIVE.has(m.mt)).sort((a, b) => a.ts - b.ts);
  if (!real.length) return null;
  const last = real[real.length - 1];
  const base = { last_ts: last.ts };
  const prov = m => ({ store: 'whatsapp.chatstorage', pk: m.pk, stanza_id: m.sid, session_jid: sess.jid, ledger: 'whatsapp', ledger_source_msg_id: m.sid, rule: RULES.whatsapp });
  if (sess.type === 0) {
    if (!ctx.spokeEver) return { status: 'dropped', ...base };
    if (last.me) return { status: 'answered', by: last.pk, ...base };
    const text = (last.text || '').trim();
    const soft = !text || /^https?:\/\/\S+$/.test(text) || (text.length < 25 && !text.includes('?'));
    return { status: 'owed', tier: 'contact', soft, ...base, who: { name: sess.label }, subject: null, snippet: clip(text || '[media]'), prov: prov(last) };
  }
  // Group: only when the user has spoken recently and a question came after their last message.
  const mine = real.filter(m => m.me);
  const lastMine = mine[mine.length - 1];
  if (!lastMine || ctx.nowS - lastMine.ts > ctx.groupActiveS) return { status: 'dropped', ...base };
  const asks = real.filter(m => !m.me && m.ts > lastMine.ts && (m.text || '').includes('?'));
  if (!asks.length) return { status: 'answered', by: lastMine.pk, ...base };
  const q = asks[asks.length - 1];
  return { status: 'owed', tier: 'contact', soft: true, group: true, last_ts: q.ts, who: { name: `${q.name || 'someone'} in ${sess.label}` }, subject: null, snippet: clip(q.text), prov: prov(q) };
}

export function readWhatsapp(cfg, nowS = Date.now() / 1000) {
  const path = whatsappPath();
  if (!existsSync(path)) return { threads: [], missing: true };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const since = nowS - COREDATA_EPOCH - cfg.whatsapp_window_days * 86400;
    const sessions = db.prepare(`select Z_PK pk, ZSESSIONTYPE type, ZPARTNERNAME label, ZCONTACTJID jid from ZWACHATSESSION
      where ZLASTMESSAGEDATE > ? and coalesce(ZHIDDEN,0)=0 and ZSESSIONTYPE in (0,1)`).all(since);
    const recent = db.prepare(`select m.Z_PK pk, m.ZISFROMME me, m.ZMESSAGEDATE d, m.ZTEXT text, m.ZMESSAGETYPE mt, m.ZSTANZAID sid,
        coalesce(g.ZCONTACTNAME, g.ZFIRSTNAME, m.ZPUSHNAME) name
      from ZWAMESSAGE m left join ZWAGROUPMEMBER g on g.Z_PK=m.ZGROUPMEMBER where m.ZCHATSESSION=? and m.ZMESSAGEDATE>? order by m.ZMESSAGEDATE desc limit 60`);
    const spoke = db.prepare('select 1 x from ZWAMESSAGE where ZCHATSESSION=? and ZISFROMME=1 limit 1');
    const out = [];
    for (const s of sessions) {
      if (!s.label) continue;
      const msgs = recent.all(s.pk, since).map(m => ({ ...m, me: !!m.me, ts: m.d + COREDATA_EPOCH }));
      const ev = evalWhatsappSession(s, msgs, { spokeEver: s.type === 1 || !!spoke.get(s.pk), nowS, groupActiveS: cfg.group_active_days * 86400 });
      if (ev) out.push({ key: `whatsapp:${s.jid}`, channel: 'whatsapp', ...ev });
    }
    return { threads: out, sessions: sessions.length };
  } finally { db.close(); }
}

function clip(s, n = 220) { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; }
