import { createHash } from 'node:crypto';
// Shared pure capture-version identity: no source reads, policy or caches.
const STAMP = /^\d{1,16}\.\d{6}$/;
const stampValue = value => STAMP.test(value) ? BigInt(value.replace('.', '')) : null;
export function revisionIdentity(row) {
  const rc = row?.raw_content;
  if (!rc || typeof rc.workspace_id !== 'string' || !rc.workspace_id || typeof rc.channel_id !== 'string' || !rc.channel_id || typeof rc.text !== 'string' || typeof rc.ts !== 'string' || !STAMP.test(rc.ts)) return null;
  const base = `slack:${rc.workspace_id}:${rc.channel_id}:${rc.ts}`;
  if (rc.original_source_msg_id !== base || rc.revision_digest_version !== 1 ||
      rc.subtype !== 'message_changed' || rc.capture_method !== 'desktop_cache' || typeof rc.provider_edited_ts !== 'string') return null;
  const stamp = stampValue(rc.provider_edited_ts);
  if (stamp === null || stamp <= stampValue(rc.ts)) return null;
  const digest = createHash('sha256').update(rc.text, 'utf8').digest('hex');
  if (rc.revision_text_sha256 !== digest || row.source_msg_id !== `${base}:edit:v1:${rc.provider_edited_ts}:${digest}`) return null;
  const prev = rc.previous_revision_source_msg_id;
  if (prev !== base) {
    const prefix = `${base}:edit:v1:`;
    if (typeof prev !== 'string' || !prev.startsWith(prefix)) return null;
    const match = /^(\d{1,16}\.\d{6}):[a-f0-9]{64}$/.exec(prev.slice(prefix.length));
    if (!match || stampValue(match[1]) <= stampValue(rc.ts) || stampValue(match[1]) >= stamp) return null;
  }
  return { base, stamp, digest };
}

