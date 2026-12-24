// Read-only Slack desktop ingestion. Uses the canonical Slack row/policy and
// ledger and health cursor; cache IDs do not change API channel watermarks.
import {quoteVisibilityGate} from './slack-quote-visibility.js';
import {readSlackSourceRecord} from './slack-source-transaction.js';
import {mergeHistoryExclusions,openHistoryAuthority,publishHistoryAuthority} from './slack-history-exclusions.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDesktopSnapshot, readDesktopCache } from './slack-cache-stream.js';
export { readDesktopCache };
import { withSlackSourceTransaction, activeSlackTransaction } from './slack-source-transaction.js';
import { projectCacheRevisions, revisionRow, textDigest, providerStamp, compareStamp } from './slack-cache-revisions.js';
import { SlackConnector, buildRow } from './slack.js';
import { stage0 } from '../ingest/stage0/slack.js';
import { MEMORY_ROOT } from '../config.js';
import { startObservedEventRunner } from './event-health.js';
import { watchSlackCache } from './slack-cache-events.js';
import { maybeRefreshSlackDirectory } from './slack-directory.js';

export class SlackCacheConnector extends SlackConnector {
  constructor(opts = {}) {
    super(opts);
    this.readCache = opts.readCache || (() => openDesktopSnapshot({...opts,quoteVisibility:true,historyExclusions:true,allowLegacyHistory:!!opts.python}));
  }

  async pollOnce() {
    return withSlackSourceTransaction(this, () => this._pollCacheOnce());
  }

  async _pollCacheOnce() {
    const state = (await this.readCursor()) || {};
    const held = activeSlackTransaction(this);
    const priorAuthority = openHistoryAuthority(this.cursorPath);
    const acknowledged = state.cache_history_digest ?? null;
    if (acknowledged !== priorAuthority.digest) {
      if (!priorAuthority.value || priorAuthority.previous !== acknowledged)
        throw Error('slack_history_authority_unrecognized');
      // The forward authority remains pending throughout replay. Only the
      // ordinary cursor commit may acknowledge it with rebuilt observations.
    }
    if (held.size && !priorAuthority.value && !state.cache_revision_index && !state.cache_snapshots)
      throw Error('slack_history_restore_required');
    const projection = projectCacheRevisions(held, state.cache_revision_index);
    const index = projection.index;
    if (projection.hasMore) {
      await this.writeCursor({ ...state, cache_revision_index: index });
      return { appended: 0, errors: 0, hasMore: true, revisionBaselineOffset: index.offset };
    }
    const observations = { ...(state.cache_revision_observations || {}) };
    let snapshot;
    try { snapshot = await this.readCache(); }
    catch {
      await this.tagError('slack_cache_read_failed');
      return { appended: 0, errors: 1, snapshots: 0 };
    }
    try {
      if (!snapshot.history && acknowledged !== priorAuthority.digest) {
        const value=priorAuthority.value;
        if (value.overflow || value.removed.length || value.restricted.length ||
            Object.keys(value.members).length || Object.keys(value.channels).length)
          throw Error('slack_history_native_replay_required');
      }
      return await this._applyCacheSnapshot(state, held, index, observations, snapshot);
    } finally {
      await snapshot.close?.();
    }
  }

  async _applyCacheSnapshot(state, held, index, observations, snapshot) {
    // Establish the independent authority before a new ledger's first append.
    // A process exit during that append has a recoverable predecessor.
    const previous = openHistoryAuthority(this.cursorPath);
    if (!held.size && !previous.value) {
      publishHistoryAuthority(this.cursorPath,previous,{ambiguous:[],channels:{},members:{},removed:[],restricted:[],overflow:false});
    }
    const seen = new Set(state.cache_seen_ids || []);
    let appended = 0, dropped = 0, errors = 0, advanced = false;
    let lastTs = state.last_appended_ts || null, lastId = state.last_appended_id || null;
    // Cache contents can gain OLD messages when a conversation is opened.
    // A timestamp high-water mark would silently lose them. Track IDs instead.
    for await (const event of snapshot.rows) {
      let row;
      try { row = buildRow(event); }
      catch { errors++; continue; }
      if (!row) continue;
      const base = row.source_msg_id;
      const digest = textDigest(row.raw_content.text || '');
      const suppliedStamp = providerStamp(event.msg?.edited?.ts);
      const originalStamp = providerStamp(row.raw_content.ts);
      const stamp = suppliedStamp && originalStamp && compareStamp(suppliedStamp, originalStamp) > 0 ? suppliedStamp : null;
      const prior = index.entries[base];
      const observed = observations[base];
      const observationIsCurrent = observed && (!prior || (observed.edited &&
        (!prior.edited || compareStamp(observed.edited, prior.edited) >= 0)));
      const floor = observationIsCurrent ? observed.edited : prior?.edited;
      const currentDigest = observationIsCurrent ? observed.digest : prior?.digest;
      if (floor && stamp && compareStamp(stamp, floor) < 0) continue;
      if (currentDigest === digest) {
        if (stamp && (!floor || compareStamp(stamp, floor) > 0)) observations[base] = { ...observed, digest, edited: stamp };
        continue;
      }
      row.raw_content.capture_method = 'desktop_cache';
      if (stamp) row.raw_content.provider_edited_ts = stamp;
      if (seen.has(base) && prior) {
        const originalStamp = providerStamp(row.raw_content.ts);
        if (!stamp || !originalStamp || compareStamp(stamp, originalStamp) <= 0 || (floor && compareStamp(stamp, floor) <= 0)) {
          errors++; continue; // Unauthenticated/conflicting observation; never invent an edit.
        }
        row = revisionRow(held, row, prior, stamp);
      }
      const policy = stage0({ source: 'slack', raw_content: row.raw_content });
      // Old content is only an in-memory meaningful-edit input. Its historical
      // consent must never be reassigned to the current snapshot's scope.
      delete row.raw_content.previous_text;
      const knownDroppedEdit = observed?.disposition === 'DROP' && stamp && originalStamp &&
        compareStamp(stamp, originalStamp) > 0 && (!floor || compareStamp(stamp, floor) > 0);
      if (seen.has(base) && !prior && policy.decision !== 'DROP' && !knownDroppedEdit) {
        errors++; continue; // Legacy ACK has no retained body: baseline remains unresolved.
      }
      if (policy.decision === 'DROP') {
        dropped++;
      } else {
        try {
          // A known DROP ACK is not a durable source-row dedup receipt. The
          // fully covered projection proves there is no retained base row.
          if (knownDroppedEdit && !prior) held.ids.delete(base);
          const offset = held.size;
          const result = await this.appendLedgerRow(row);
          if (result.appended) {
            index.entries[base] = { digest, edited: stamp, sourceId: row.source_msg_id, offset, length: held.size - offset };
            index.offset = held.size;
          }
          if (result.appended) {
            appended++;
            lastTs = this._now();
            lastId = result.id;
          }
        } catch {
          errors++;
          break; // Failed ID is unacknowledged and retried next poll.
        }
      }
      observations[base] = { digest, edited: stamp || floor || null,
        disposition: policy.decision === 'DROP' ? 'DROP' : 'RETAINED',
        drop_reason: policy.decision === 'DROP' ? policy.reason : null };
      seen.add(base);
      seen.add(row.source_msg_id);
      advanced = true;
    }
    const now = this._now();
    const oversized = snapshot.oversized || 0;
    const captured = snapshot.count ?? snapshot.rows.length;
    const lastError = errors ? 'slack_cache_row_failed' : oversized ? 'slack_cache_row_too_large' : null;
    errors += oversized;
    const authority = openHistoryAuthority(this.cursorPath);
    if (state.cache_history_digest && authority && !authority.value) throw Error('slack_history_authority_missing');
    const restored = [];
    let coherent=false;
    if (!errors && snapshot.visibility && authority) {
      // Restoring a temporary restriction needs a matching current native
      // tuple and the actual retained head. An ordinary cache eviction cannot
      // restore it. Keep work bounded and preserve an unverified restriction.
      try {
        const proof = quoteVisibilityGate(snapshot.visibility);
        let bytes = 0;
        for (const base of authority.value?.restricted ?? []) {
          if (!proof) break;
          const head = index.entries[base];
          if (!head || head.length > 128*1024 || bytes + head.length > 4*1024*1024) continue;
          bytes += head.length;
          if (proof.matches(readSlackSourceRecord(held,head.offset,head.length),base)) restored.push(base);
        }
        coherent=!!proof?.verify();
        if (!coherent) restored.length=0;
      } catch {restored.length=0;}
    }
    const historyDigest = snapshot.history ? publishHistoryAuthority(this.cursorPath,authority,
      mergeHistoryExclusions(authority.value,snapshot.history,index.entries,restored,coherent),state.cache_history_digest??null) : authority.digest;
    await this.writeCursor({ ...state, ...(historyDigest && {cache_history_digest:historyDigest}), cache_quote_visibility: !errors && !oversized ? (snapshot.visibility ?? null) : null, cache_seen_ids: [...seen], cache_revision_index: index, cache_revision_observations: observations, last_polled_ts: now,
      last_appended_ts: lastTs, last_appended_id: lastId,
      last_cursor_advance_ts: advanced ? now : (state.last_cursor_advance_ts || null),
      error_count: (state.error_count || 0) + errors,
      last_error_kind: lastError, cache_oversized_rows: oversized,
      cache_snapshots: snapshot.snapshots, cache_messages: captured + oversized,
    });
    return { appended, dropped, errors, cursorProgressAt: advanced ? Date.parse(now) : null, snapshots: snapshot.snapshots, cached: captured + oversized, ...(oversized ? { oversized } : {}) };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (process.argv.includes('--check')) {
      const snapshot = await openDesktopSnapshot();
      try {
        console.log(JSON.stringify({ snapshots: snapshot.snapshots, cached: snapshot.count + (snapshot.oversized || 0),
          ...(snapshot.oversized ? { oversized: snapshot.oversized } : {}) }));
        if (snapshot.oversized) process.exitCode = 1;
      }
      finally { await snapshot.close(); }
    } else if (process.argv.includes('--watch')) {
      const lifetime = new AbortController();
      const connector = new SlackCacheConnector({ signal: lifetime.signal });
      const runner = await startObservedEventRunner({
        source: 'slack', memoryRoot: MEMORY_ROOT,
        startRunner: callbacks => watchSlackCache({
          profile: process.env.SLACK_CACHE_PROFILE || join(homedir(), 'Library/Application Support/Slack'), ...callbacks }),
        drain: async () => {
          const result = await connector.pollOnce();
          // Names for the ids just written (slack-directory.js). Best effort,
          // outside the source transaction; never fails the poll.
          void maybeRefreshSlackDirectory({ minIntervalMs: result?.appended ? 10 * 60 * 1000 : 6 * 60 * 60 * 1000, signal: lifetime.signal });
          return result;
        },
        onResult: result => console.log(JSON.stringify(result)),
        onError: code => console.error(code),
        onFatal: code => { console.error(code); process.exitCode = 1; },
      });
      const shutdown = () => { lifetime.abort(); void runner.stop(); };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
    } else {
      const result = await new SlackCacheConnector().pollOnce();
      console.log(JSON.stringify(result));
      if (result.errors) process.exitCode = 1;
    }
  } catch {
    console.error('slack_cache_read_failed');
    process.exitCode = 1;
  }
}
