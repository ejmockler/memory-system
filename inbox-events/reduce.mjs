// Pure functions: scope, coverage and the diff that turns two snapshots into events.
import { createHash } from 'node:crypto';

export function scopeOf(t, scope) {
  if (t.channel === 'mail') {
    const addr = t.who?.addr || '';
    if (t.toCompany || scope.mail_addresses.includes(addr) || scope.mail_domains.includes(addr.split('@')[1])) return 'project';
  } else if (t.channel === 'whatsapp') {
    if (scope.whatsapp_labels.some(l => t.who?.name === l || t.who?.name?.endsWith(` in ${l}`))) return 'project';
  }
  return 'unscoped';
}

// dismissed: Map(key -> last_ts at the time of dismissal). A newer inbound reopens the item.
export function openItems(threads, scope, dismissed) {
  return threads.filter(t => t.status === 'owed' && dismissed.get(t.key) !== t.last_ts)
    .map(t => ({ ...t, scope: scopeOf(t, scope) }))
    .sort((a, b) => rank(a) - rank(b) || b.last_ts - a.last_ts);
}
const rank = t => (t.scope === 'project' ? 0 : 2) + (t.soft || t.tier === 'new_person' ? 1 : 0);

const CLOSE_REASON = { answered: 'replied', answered_elsewhere: 'replied_in_another_thread', invite: 'became_invite', dropped: 'dropped_by_rule' };

export function diff(prevOpen, nextOpen, threads, dismissed, nowS) {
  const events = [];
  const prev = new Map(prevOpen.map(i => [i.key, i])), next = new Map(nextOpen.map(i => [i.key, i]));
  const byKey = new Map(threads.map(t => [t.key, t]));
  const ev = (kind, item, extra = {}) => events.push(stamp({ kind, key: item.key, channel: item.channel, who: item.who?.name, scope: item.scope, ts: nowS, item_ts: item.last_ts, prov: item.prov, ...extra }));
  for (const [k, i] of next) {
    const p = prev.get(k);
    if (!p) ev('owed_opened', i, { tier: i.tier, spam: !!i.spam, soft: !!i.soft });
    else if (p.last_ts !== i.last_ts) ev('owed_updated', i);
    if ((p?.draft_ts || null) !== (i.draft_ts || null)) ev(i.draft_ts ? 'draft_present' : 'draft_gone', i);
  }
  for (const [k, p] of prev) {
    if (next.has(k)) continue;
    const t = byKey.get(k);
    const reason = dismissed.get(k) === p.last_ts ? 'dismissed' : t ? (CLOSE_REASON[t.status] || t.status) : 'aged_out_of_window';
    ev('owed_closed', p, { reason, closed_by: t?.by ?? null });
  }
  return events;
}

export function coverageDiff(prev, next, nowS) {
  const was = new Map((prev || []).map(c => [c.source, c.state]));
  return next.filter(c => was.has(c.source) && was.get(c.source) !== c.state)
    .map(c => stamp({ kind: c.state === 'live' ? 'source_live' : 'source_stale', key: `source:${c.source}`, ts: nowS, item_ts: c.last_ts, prov: { store: 'ledger.mtime', path: c.path } }));
}

function stamp(e) { return { id: createHash('sha1').update(`${e.kind}|${e.key}|${e.item_ts}|${e.reason || ''}`).digest('hex').slice(0, 16), ...e }; }
