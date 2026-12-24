import {openSlackHistoryPolicyForCatchup} from '../slack-quote-policy.js';
import { revisionIdentity } from '../slack-revision-identity.js';
export { revisionIdentity } from '../slack-revision-identity.js';
import { loadSlackDirectory, resolveSlack } from '../../connectors/slack-directory.js';
// Read-only projection of retained Slack rows into the common attention surface.
export const PLATFORM = 'slack';
export const CONTENT_FIELD_SPEC = Object.freeze({ fields: Object.freeze(['text', 'content']), metadata: Object.freeze([]) });
export function _toEnvelope(row) {
  const rc = row?.raw_content;
  if (!rc?.workspace_id || !rc.channel_id || !rc.user || !row.source_msg_id) throw new TypeError('slack_invalid_row');
  if (Object.hasOwn(rc, 'original_source_msg_id') && !revisionIdentity(row)) throw new TypeError('slack_invalid_revision');
  const ns = `slack:${rc.workspace_id}:`;
  const thread_id = ns + rc.channel_id;
  const is_from_me = row.parties?.includes('self') === true;
  const thread_type = rc.channel_kind === 'im' ? 'dm' : rc.channel_kind === 'mpim' ? 'group' : 'channel';
  const content = typeof rc.text === 'string' ? rc.text : '';
  const mentions = [...content.matchAll(/<@([A-Z0-9]+)(?:\|([^>]+))?>/g)]
    .map(m => ({ id: ns + m[1], name: m[2] || null }));
  const ts = Date.parse(row.ts);
  if (!Number.isFinite(ts)) throw new TypeError('slack_invalid_timestamp');
  // Display names from the desktop-cache directory; null when it has none.
  let named = null;
  try { named = resolveSlack(loadSlackDirectory(), { team: rc.workspace_id, channel: rc.channel_id, user: rc.user }); } catch { named = null; }
  return {
    platform: PLATFORM, thread_id, thread_type,
    sender: { id: is_from_me ? 'user' : ns + rc.user, name: is_from_me ? 'user' : (named?.sender_name ?? null),
      kind: rc.is_bot ? 'bot' : rc.user === 'USLACKBOT' ? 'service' : 'person' },
    recipients: is_from_me ? [thread_id] : thread_type === 'dm' ? ['user'] : [],
    is_from_me, ts, content,
    reply_to_id: rc.thread_ts && rc.thread_ts !== rc.ts ? `${thread_id}:${rc.thread_ts}` : null,
    mentions,
    directed_at_me_signals: { mention_me: false, reply_to_me: false, addressed_to_me: !is_from_me && thread_type === 'dm' },
    // Rows identify own authorship, but do not carry the workspace self ID
    // needed to resolve inbound mentions. Do not claim that evidence exists.
    capabilities: { reply_to_available: true, structured_mentions: true,
      self_identity_reliable: false, addressing_first_class: false },
    source_msg_id: row.source_msg_id,
  };
}

// Revision rows retain their own provenance ID but represent the same original
// message for attention. Provider stamps, not append order, select the view.
// This fold is deliberately pure and bounded to the caller's retained rows.

export function foldRows(rows) {
  if (!Array.isArray(rows)) return [];
  const winners = new Map();
  const identities = new Map();
  for (const row of rows) {
    if (!Object.hasOwn(row?.raw_content || {}, 'original_source_msg_id')) continue;
    const identity = revisionIdentity(row);
    if (!identity) continue;
    identities.set(row, identity);
    const current = winners.get(identity.base);
    if (!current || identity.stamp > current.identity.stamp) winners.set(identity.base, { row, identity });
    // Equal-stamp conflicting revisions violate capture's contract: do not
    // invent ordering by append position. Keep neither revision as current.
    else if (identity.stamp === current.identity.stamp && identity.digest !== current.identity.digest) {
      winners.set(identity.base, { row: null, identity, conflict: true });
    }
  }
  const emitted = new Set();
  return rows.filter(row => {
    const identity = identities.get(row);
    if (Object.hasOwn(row?.raw_content || {}, 'original_source_msg_id') && !identity) return false;
    const base = identity?.base || row?.source_msg_id;
    const winner = winners.get(base);
    if (!winner) return true;
    if (winner.conflict) return false;
    if (row !== winner.row || emitted.has(base)) return false;
    emitted.add(base);
    return true;
  });
}

// Only the production ledger loader invokes this capability. Injected rows and
// pure envelope mapping stay stateless. A failed family does not hide peers.
export async function filterLoadedRows(rows, {root, onFailure, onReturnGuard} = {}) {
  const policy = await openSlackHistoryPolicyForCatchup({root});
  if (!policy) {
    onFailure?.('quote_policy');
    return [];
  }
  // The catch-up renderer may await contact and persona data after this read.
  // Pin the same authority through the final public response.
  async function readyPolicy() {
    if (policy.verify()) return true;
    await policy.settle?.();
    return policy.verify();
  }
  let checkedSnapshot;
  const verify = () => {
    if (!policy.verify()) return false;
    try { checkedSnapshot?.verify(); return true; }
    catch { return false; }
  };
  verify.settle = () => policy.settle?.();
  onReturnGuard?.(verify);
  const cacheRows = rows.filter(row => typeof row?.source_msg_id === 'string' && row.source_msg_id.startsWith('slack:'));
  if (!cacheRows.length) return await readyPolicy() ? rows : [];
  const affected = new Set(cacheRows);
  const cacheSet = new Set(cacheRows);
  let snapshot;
  try {
    const {slackRevisionSnapshot} = await import('../../recall/slack-revision-support.js');
    const options = {support: false};
    if (root) {
      const {join} = await import('node:path');
      options.paths = {source: join(root, 'storage/sources/slack.jsonl'),
        cursor: join(root, 'connectors/slack/state.json')};
    }
    snapshot = slackRevisionSnapshot(options);
    if (!snapshot) {
      return await readyPolicy() ? rows : [];
    }
    const rejectedFamilies = new Set();
    const family = row => row.raw_content?.original_source_msg_id || row.source_msg_id;
    for (const row of cacheRows) {
      try {
        const ref = {source: 'slack', source_msg_id: row.source_msg_id};
        if (!snapshot.retainedHistory(ref,row)) affected.delete(row);
      } catch {
        rejectedFamilies.add(family(row));
        onFailure?.();
      }
    }
    if (!await readyPolicy()) { onFailure?.('quote_policy'); return []; }
    snapshot.verify();
    checkedSnapshot = snapshot;
    return rows.filter(row => !cacheSet.has(row) || (affected.has(row) && !rejectedFamilies.has(family(row))));
  } catch {
    onFailure?.();
    return policy.verify() ? rows.filter(row => !cacheSet.has(row)) : [];
  } finally {
    snapshot?.close();
  }
}
