import test from 'node:test';
import assert from 'node:assert/strict';
import { evalMailConversation, evalWhatsappSession, boxKind } from './stores.mjs';
import { openItems, diff, scopeOf } from './reduce.mjs';

const K = (...k) => new Set(k);
const ctx = { me: new Set(['me@x.com']), lastSentTo: new Map([['naji@u.ac.jp', 100]]) };
const inbound = (o = {}) => ({ id: 2, conv: '9', ts: 200, addr: 'naji@u.ac.jp', name: 'Naji', subj: 'Follow-up', kinds: K('all', 'inbox'), toMe: 'to', ...o });
const sent = (o = {}) => ({ id: 3, conv: '9', ts: 300, addr: 'me@x.com', kinds: K('all', 'sent'), ...o });
const draftCopy = (o = {}) => ({ id: 4, conv: '9', ts: 300, addr: 'me@x.com', kinds: K('all', 'drafts'), ...o });

test('mailbox kinds', () => {
  assert.equal(boxKind('imap://A/%5BGmail%5D/Sent%20Mail'), 'sent');
  assert.equal(boxKind('imap://A/%5BGmail%5D/All%20Mail'), 'all');
  assert.equal(boxKind('imap://A/INBOX'), 'inbox');
  assert.equal(boxKind('imap://A/%5BGmail%5D/Spam'), 'spam');
});

test('inbound from a contact with no reply is owed', () => {
  const r = evalMailConversation([sent({ ts: 100 }), inbound()], ctx);
  assert.equal(r.status, 'owed'); assert.equal(r.tier, 'contact'); assert.equal(r.prov.rowid, 2);
});

test('a draft does not answer the thread, and is reported', () => {
  const r = evalMailConversation([inbound(), draftCopy()], ctx);
  assert.equal(r.status, 'owed'); assert.equal(r.draft_ts, 300);
});

test('a sent reply closes the thread', () => {
  assert.equal(evalMailConversation([inbound(), sent()], ctx).status, 'answered');
});

test('a later message to the same person in another thread closes it', () => {
  const c = { ...ctx, lastSentTo: new Map([['naji@u.ac.jp', 250]]) };
  assert.equal(evalMailConversation([inbound()], c).status, 'answered_elsewhere');
});

test('a contact filed as spam is still surfaced, a stranger in spam is dropped', () => {
  assert.equal(evalMailConversation([inbound({ kinds: K('spam') })], ctx).spam, true);
  assert.equal(evalMailConversation([inbound({ kinds: K('spam'), addr: 'cold@seller.com' })], ctx).status, 'dropped');
});

test('a stranger writing directly to the inbox is a new person; role addresses are not', () => {
  assert.equal(evalMailConversation([inbound({ addr: 'pat@uni.example' })], ctx).tier, 'new_person');
  assert.equal(evalMailConversation([inbound({ addr: 'noreply@shop.com' })], ctx).status, 'dropped');
});

test('calendar invitations are not owed replies', () => {
  assert.equal(evalMailConversation([inbound({ pre: 'Updated invitation: ', subj: 'Pre-IC' })], ctx).status, 'invite');
});

const wa = (o) => ({ pk: 1, mt: 0, sid: 's', ts: 100, me: false, text: 'hi', ...o });
test('whatsapp direct chat: a question is firm, a bare link is soft, my reply closes', () => {
  const s = { type: 0, label: 'Robin', jid: 'k@s' }, c = { spokeEver: true, nowS: 1000, groupActiveS: 600 };
  assert.equal(evalWhatsappSession(s, [wa({ text: 'What would be the agenda?' })], c).soft, false);
  assert.equal(evalWhatsappSession(s, [wa({ text: 'https://example.com/v' })], c).soft, true);
  assert.equal(evalWhatsappSession(s, [wa({}), wa({ me: true, ts: 200 })], c).status, 'answered');
  assert.equal(evalWhatsappSession(s, [wa({})], { ...c, spokeEver: false }).status, 'dropped');
});

test('whatsapp group: only a question after my recent message counts', () => {
  const s = { type: 1, label: 'COLLAB', jid: 'g@g' }, c = { spokeEver: true, nowS: 1000, groupActiveS: 600 };
  assert.equal(evalWhatsappSession(s, [wa({ me: true, ts: 900 }), wa({ ts: 950, text: 'Who is Sam?', name: 'Pat' })], c).who.name, 'Pat in COLLAB');
  assert.equal(evalWhatsappSession(s, [wa({ ts: 950, text: 'anyone?' })], c).status, 'dropped');
});

test('diff emits open, close with reason, and draft changes; dismissal reopens on a newer message', () => {
  const scope = { mail_domains: ['u.ac.jp'], mail_addresses: [], whatsapp_labels: [] };
  const t1 = { key: 'mail:9', channel: 'mail', ...evalMailConversation([inbound()], ctx) };
  const a = openItems([t1], scope, new Map());
  assert.equal(a[0].scope, 'project');
  assert.deepEqual(diff([], a, [t1], new Map(), 1).map(e => e.kind), ['owed_opened']);
  const t2 = { key: 'mail:9', channel: 'mail', ...evalMailConversation([inbound(), sent()], ctx) };
  const closed = diff(a, openItems([t2], scope, new Map()), [t2], new Map(), 2);
  assert.equal(closed[0].kind, 'owed_closed'); assert.equal(closed[0].reason, 'replied'); assert.equal(closed[0].closed_by, 3);
  const dis = new Map([['mail:9', 200]]);
  assert.equal(openItems([t1], scope, dis).length, 0);
  const newer = { key: 'mail:9', channel: 'mail', ...evalMailConversation([inbound(), inbound({ id: 5, ts: 400 })], ctx) };
  assert.equal(openItems([newer], scope, dis).length, 1);
  assert.equal(scopeOf({ channel: 'whatsapp', who: { name: 'Mom' } }, scope), 'unscoped');
});
