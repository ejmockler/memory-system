// Explicit caller intent only. Platform words in free text never imply scope.
export const RECALL_SCOPE_SOURCES = Object.freeze([
  'telegram', 'slack', 'whatsapp', 'imessage', 'mail', 'codex-cli',
  'chat-claude-code', 'git-log',
]);
export function validateRecallScope(value) {
  if (value === undefined) return null;
  const fail = () => { throw new TypeError('invalid retrieval_scope'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  if (Object.keys(value).some(k => !['sources', 'lexical_query', 'telegram_dialog'].includes(k))) fail();
  if (!Array.isArray(value.sources) || value.sources.length < 1 || value.sources.length > 4) fail();
  if (value.sources.some(s => !RECALL_SCOPE_SOURCES.includes(s))) fail();
  if (new Set(value.sources).size !== value.sources.length) fail();
  if (value.lexical_query !== undefined && (typeof value.lexical_query !== 'string' || !value.lexical_query.trim() || value.lexical_query.length > 256)) fail();
  if (value.telegram_dialog !== undefined && (typeof value.telegram_dialog !== 'string' || !/^(user|group|supergroup|channel):[1-9][0-9]{0,15}$/.test(value.telegram_dialog) || value.sources.length !== 1 || value.sources[0] !== 'telegram')) fail();
  return {sources: value.sources.slice(), lexical_query: value.lexical_query?.trim(), telegram_dialog: value.telegram_dialog};
}
export function partitionRecallScope(scored, scope, canonicalRows) {
  if (!scope) return {kept: scored, dropped: []};
  const allowed = new Set(scope.sources);
  const kept = [], dropped = [];
  for (const item of scored) {
    const row = canonicalRows.get(item.candidate.memory_id);
    // Never infer provenance from content, or grant a policy exception.
    let matches = Array.isArray(row?.source_refs) && row.source_refs.some(ref => allowed.has(ref?.source));
    if (matches && scope.telegram_dialog !== undefined) {
      const attribution = row.features?.attribution;
      const peer = attribution?.peer_id;
      const validPeer = typeof peer === 'string' ? /^[1-9][0-9]{0,15}$/.test(peer) : Number.isSafeInteger(peer) && peer > 0;
      // Only canonical attribution with unambiguous Telegram provenance.
      // No display-name, text, sender, or cross-source corroboration inference.
      matches = validPeer && row.source_refs.every(ref => ref?.source === 'telegram') &&
        `${attribution.peer_type}:${peer}` === scope.telegram_dialog;
    }
    (matches ? kept : dropped).push(item);
  }
  return {kept, dropped};
}
