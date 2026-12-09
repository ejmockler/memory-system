import { createHash } from 'node:crypto';
import { readSlackSourcePage, readSlackSourceRecord } from './slack-source-transaction.js';
export const textDigest = text => createHash('sha256').update(text).digest('hex');
export function providerStamp(value) {
  return typeof value === 'string' && /^\d{1,16}\.\d{6}$/.test(value) ? value : null;
}
export function compareStamp(a, b) {
  const numeric = x => BigInt(x.replace('.', ''));
  return numeric(a) < numeric(b) ? -1 : numeric(a) > numeric(b) ? 1 : 0;
}
function entry(record) {
  const { row, offset, length } = record;
  return { digest: textDigest(row.raw_content.text || ''), sourceId: row.source_msg_id,
    edited: providerStamp(row.raw_content.provider_edited_ts), offset, length };
}
export function projectCacheRevisions(held, previous) {
  const identity = JSON.stringify(held.identity);
  let index = previous;
  if (!index) index = { version: 1, identity, offset: 0, entries: {} };
  if (index.version !== 1 || index.identity !== identity || !index.entries || typeof index.entries !== 'object' || Array.isArray(index.entries)) throw new Error('slack_revision_projection_changed');
  const page = readSlackSourcePage(held, index.offset);
  const entries = { ...index.entries };
  for (const record of page.rows) {
    const row = record.row;
    const raw = row.raw_content;
    const base = raw.original_source_msg_id || row.source_msg_id;
    const next = entry(record), prior = entries[base];
    if (raw.original_source_msg_id) {
      const original = providerStamp(raw.ts);
      if (raw.subtype !== 'message_changed' || raw.capture_method !== 'desktop_cache' ||
          raw.revision_digest_version !== 1 || raw.revision_text_sha256 !== next.digest ||
          !next.edited || !original || compareStamp(next.edited, original) <= 0 ||
          row.source_msg_id !== `${base}:edit:v1:${next.edited}:${next.digest}` ||
          typeof raw.previous_revision_source_msg_id !== 'string') {
        throw new Error('slack_revision_invalid_lineage');
      }
    }
    // Recovered rows must not make an older provider edit current again.
    if (prior?.edited && (!next.edited || compareStamp(next.edited, prior.edited) < 0)) continue;
    if (prior?.edited && next.edited === prior.edited && prior.digest !== next.digest) throw new Error('slack_revision_conflicting_stamp');
    entries[base] = next;
  }
  return { index: { ...index, entries, offset: page.offset }, hasMore: page.hasMore };
}
export function revisionRow(held, row, prior, stamp) {
  const old = readSlackSourceRecord(held, prior.offset, prior.length);
  if (old.source_msg_id !== prior.sourceId || textDigest(old.raw_content.text || '') !== prior.digest) throw new Error('slack_revision_baseline_mismatch');
  const digest = textDigest(row.raw_content.text || '');
  const base = row.source_msg_id;
  return { ...row, source_msg_id: `${base}:edit:v1:${stamp}:${digest}`,
    raw_content: { ...row.raw_content, native_subtype: row.raw_content.subtype ?? null, subtype: 'message_changed', previous_text: old.raw_content.text || '',
      original_source_msg_id: base, previous_revision_source_msg_id: prior.sourceId,
      provider_edited_ts: stamp, revision_digest_version: 1, revision_text_sha256: digest } };
}
