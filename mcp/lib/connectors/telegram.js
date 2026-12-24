// telegram.js — R38 Phase 2c Telegram source-tier connector.
//
// Tails the Python helper's staging file (default <MEMORY_ROOT>/storage/tmp/telegram-staging.jsonl)
// using a UTF-16 code-unit cursor, normalises each event into the canonical
// source-row shape, runs Stage-0 hard-drops, and appends to
// storage/sources/telegram.jsonl via the shared ConnectorBase.
//
// CURSOR UNITS — WARNING: state.json's staging_offset indexes the utf8-DECODED
// JavaScript string, i.e.
// UTF-16 code units — NOT bytes. Byte arithmetic on it (dd/truncate/seek at
// that offset) is INVALID and will corrupt the tail position: measured on the
// real staging file 2026-07-10, 5,612,615 bytes vs 5,580,471 code units — a
// 32,144-unit divergence — while the live staging_offset equalled the
// code-unit length exactly.
//
// Architecture
// ------------
// The Python helper at mcp/lib/connectors/telegram/telegram_tail.py owns the
// MTProto subscription (Telethon). It writes one JSONL line per event to the
// staging file. This Node module is policy-agnostic over the wire format
// and only cares about the documented per-event JSON shape. Decoupling
// MTProto from Node lets future Telegram API churn land entirely on the
// Telethon side.
//
// Per-row dedup is source_msg_id-based via the base class's bounded tail
// read. source_msg_id is deterministic:
//     source_msg_id = sha256("tg:" + peer_id + ":" + message_id)
// truncated to 32 hex chars (matches the chat-* shape we already use). Net
// effect: a replay of the staging file emits zero new rows on disk.
//
// Per-kind consent_basis (Phase A § Schema per source):
//   user        -> first_party     (1:1 DM; treat both directions as op-owned)
//   group       -> first_party     (outgoing) | third_party_inferred (others)
//   supergroup  -> first_party     (outgoing) | third_party_inferred (others)
//   channel     -> public_observation
//
// HERMETICITY: TELEGRAM_STAGING_FILE env var (default <MEMORY_ROOT>/storage/tmp/telegram-staging.jsonl)
// is the single override point. Tests override + mkdtempSync. Production
// <MEMORY_ROOT>/storage/sources/telegram.jsonl is never written
// by tests because MEMORY_ROOT redirects to TEST_ROOT.
//
// KEY_LEAKAGE_ZERO: the session string lives in the Python helper's env
// only; this module never touches it. Per-row tagError uses enumerated kind
// codes (parse_error, append_error, staging_read_error); no operator dialog
// text reaches stderr.

import { join, dirname } from "node:path";
import { constants as FS, mkdirSync, existsSync, readFileSync, statSync, openSync, fstatSync, closeSync, readSync } from "node:fs";
import { createHash } from "node:crypto";

import { MEMORY_ROOT } from '../config.js';
import { startObservedEventRunner } from './event-health.js';
import { watchTelegramStaging } from "./telegram-events.js";

import { ConnectorBase } from "./index.js";
import { CAPS } from "../validation.js";
import { serverTs } from "../envelope.js";
import { stage0 as telegramStage0 } from "../ingest/stage0/telegram.js";

// A cooperating producer proves an unchanged prefix across its own appends.
// Missing, stale or unsafe metadata never grants the append-only fast path.
function appendGeneration(path, identity, revision) {
  let fd;
  try {
    fd = openSync(path + '.append-proof.json', FS.O_RDONLY | FS.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) || st.size > 4096) return null;
    const bytes = Buffer.alloc(4097);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== st.size) return null;
    const proof = JSON.parse(bytes.subarray(0, count).toString('utf8'));
    return proof.schema === 1 && typeof proof.generation === 'string' && /^[a-f0-9]{64}$/.test(proof.generation) &&
      proof.identity === identity && proof.revision === revision ? proof.generation : null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

const SOURCE = "telegram";

// Staging file the Python helper writes to. Operator-overridable for tests.
export function defaultStagingFile() {
  const env = process.env.TELEGRAM_STAGING_FILE;
  if (typeof env === "string" && env !== "") return env;
  return join(MEMORY_ROOT, "storage", "tmp", "telegram-staging.jsonl");
}

// Per-poll bound on lines processed. A long-running session can backfill
// thousands of stored messages on first attach; we chunk them so the cursor
// advances incrementally.
const POLL_LINE_HARD_CAP = 2000;

// All staging reads in one poll share a 1 MiB budget, including verification.
// No recurring history scan; offsets refer to
// the same opened inode. Exceptional long records assemble incrementally in
// memory until complete; the durable cursor stays at their preceding newline.
export const STAGING_READ_BYTES = 1024 * 1024;
export function readStagingChunk(fd, position, size, read = readSync) {
  const buffer = Buffer.alloc(Math.min(STAGING_READ_BYTES, Math.max(0, size - position)));
  if (!buffer.length) return {text:"", bytes:0, examinedEnd:position};
  let n = 0;
  while (n < buffer.length) {
    const count = read(fd, buffer, n, buffer.length - n, position + n);
    if (!count) break;
    n += count;
  }
  let end = n;
  // Leave an incomplete final UTF8 sequence unconsumed for the next append.
  let lead = n - 1;
  while (lead >= 0 && (buffer[lead] & 0xc0) === 0x80) lead--;
  if (lead >= 0) {
    const b = buffer[lead];
    const width = b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    if (n - lead < width) end = lead;
  }
  return {text: new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(buffer.subarray(0,end)), bytes:end, examinedEnd:position+n};
}

// =============================================================================
// Consent classifier
// =============================================================================

// classifyConsent: encode the Phase A consent table. Pure function over the
// per-event peer_type + is_outgoing pair.
export function classifyConsent({ peer_type, is_outgoing, is_self }) {
  if (peer_type === "channel") {
    // Broadcast channels are public-observation regardless of who posted.
    return "public_observation";
  }
  if (peer_type === "user") {
    // 1:1 DM: operator is one of the two parties; treat both directions as
    // first_party for the operator's own view (same discipline as imessage
    // is_from_me=1 + the post-R20 brutalist C1 ratification for two-party DMs).
    return "first_party";
  }
  // group / supergroup
  if (is_outgoing || is_self) return "first_party";
  return "third_party_inferred";
}

// =============================================================================
// TelegramConnector
// =============================================================================

export class TelegramConnector extends ConnectorBase {
  constructor(opts = {}) {
    const {
      stagingFile,
      now,
      sourceLedgerPath,
      cursorPath,
    } = opts;

    function sourcePolicyForRow(row) {
      // The per-row consent_basis was already resolved at row-build time and
      // stamped onto raw_content._consent_basis as a hint to the classifier
      // closure. We honour it verbatim; the row.kind/parties shape downstream
      // never reads this transient field.
      const hint = row && row.raw_content && row.raw_content._consent_basis;
      const cb = typeof hint === "string" && hint !== "" ? hint : "first_party";
      return {
        deletion_semantics: "full_excise",
        consent_basis: cb,
      };
    }

    super({
      source: SOURCE,
      sourceLedgerPath,
      cursorPath,
      sourcePolicyForRow,
    });

    this.stagingFile = stagingFile || defaultStagingFile();
    this._readStaging = opts.readStaging || readSync;
    this._now = typeof now === "function" ? now : serverTs;
  }

  // ---------------------------------------------------------------------------
  // pollOnce — read new UTF-16 code units from the staging file + normalise + append.
  // ---------------------------------------------------------------------------

  async pollOnce() {
    let remaining = STAGING_READ_BYTES;
    const readChunk = (fd, position, end) => {
      if (remaining < 4) return null;
      return readStagingChunk(fd, position, Math.min(end, position + remaining),
        (descriptor, buffer, offset, length, at) => {
          const count = this._readStaging(descriptor, buffer, offset, length, at);
          remaining -= count;
          return count;
        });
    };
    const continuation = () => ({appended:0, errors:0, sessions:1,
      hasMore:true, retryable:false});
    if (this._stagingPendingCommit) return this._stagingPendingCommit(readChunk);
    const state = (await this.readCursor()) || {};
    const startOffset = Number.isInteger(state.staging_offset) && state.staging_offset >= 0
      ? state.staging_offset
      : 0;

    if (!existsSync(this.stagingFile)) {
      // Staging file absent is expected before the Python helper first
      // writes. Not an error — record a poll and return.
      const nowTs = this._now();
      await this.writeCursor({
        ...state,
        staging_offset: startOffset,
        last_polled_ts: nowTs,
        error_count: Number.isInteger(state.error_count) ? state.error_count : 0,
      });
      return { appended: 0, errors: 0, sessions: 0 };
    }

    let raw = "", snapshotIdentity, snapshotRevision, byteStart = 0, unitStart = startOffset;
    let snapshotGeneration = null;
    let snapshotSize = 0, replaced = false, readEnd = 0, examinedEnd = 0;
    try {
      const fd = openSync(this.stagingFile, "r");
      try {
        const st = fstatSync(fd, {bigint:true});
        snapshotSize = Number(st.size);
        if (!Number.isSafeInteger(snapshotSize)) throw Error("staging_size_unsafe");
        snapshotRevision = `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        snapshotIdentity = `${st.dev}:${st.ino}`;
        snapshotGeneration = appendGeneration(this.stagingFile, snapshotIdentity, snapshotRevision);
        const assertSnapshot = () => {
          const after = fstatSync(fd, {bigint:true});
          const named = statSync(this.stagingFile, {bigint:true});
          if (`${after.size}:${after.mtimeNs}:${after.ctimeNs}` !== snapshotRevision ||
              `${named.dev}:${named.ino}` !== snapshotIdentity) {
            throw Error("staging_changed_during_read");
          }
        };
        replaced = typeof state.staging_identity === "string" && state.staging_identity !== snapshotIdentity;
        const hasByte = Number.isSafeInteger(state.staging_byte_offset) && state.staging_byte_offset >= 0;
        if (replaced || (hasByte && state.staging_byte_offset > snapshotSize)) unitStart = 0;
        else if (hasByte && state.staging_identity === snapshotIdentity) byteStart = state.staging_byte_offset;
        else if (startOffset > 0) {
          // Upgrade legacy UTF16 cursors once, in bounded passes. Translation
          // never acknowledges source rows and survives process restarts.
          const prior = state.staging_translation;
          const valid = prior && prior.identity === snapshotIdentity && prior.revision === snapshotRevision &&
            prior.target === startOffset &&
            Number.isSafeInteger(prior.bytes) && prior.bytes >= 0 && prior.bytes <= snapshotSize &&
            Number.isSafeInteger(prior.units) && prior.units >= 0 && prior.units <= startOffset;
          const bytes = valid ? prior.bytes : 0, units = valid ? prior.units : 0;
          const part = readChunk(fd, bytes, snapshotSize);
          const needed = startOffset - units;
          if (part.text.length >= needed) {
            const prefix = part.text.slice(0, needed);
            if (prefix.length && /[\uD800-\uDBFF]$/.test(prefix)) throw Error("invalid_legacy_cursor");
            byteStart = bytes + Buffer.byteLength(prefix);
            assertSnapshot();
            await this.writeCursor({...state, staging_identity:snapshotIdentity,
              staging_byte_offset:byteStart, staging_translation:null});
          } else if (bytes + part.bytes < snapshotSize && part.bytes > 0) {
            assertSnapshot();
            await this.writeCursor({...state, staging_translation: {
              identity: snapshotIdentity, revision: snapshotRevision, target: startOffset, bytes: bytes + part.bytes, units: units + part.text.length,
            }});
            return {appended:0, errors:0, sessions:1, hasMore:true, retryable:false};
          } else {
            // The legacy cursor lies past a truncated file.
            unitStart = 0;
          }
        }
        const cached = this._stagingTail;
        let usable = cached && cached.identity === snapshotIdentity &&
          cached.byteStart === byteStart && cached.readEnd <= snapshotSize;
        // Size growth alone does not prove append: a truncate/regrow can reuse
        // the inode. Verify only the retained, unacknowledged prefix when its
        // revision changes. Each read/allocation remains at most 1 MiB; cost
        // scales with the pending record, never acknowledged source history.
        if (usable && cached.revision !== snapshotRevision &&
            !(snapshotGeneration && cached.generation === snapshotGeneration)) {
          let verification = this._stagingVerification;
          if (!verification || verification.cached !== cached ||
              (verification.revision !== snapshotRevision &&
               !(snapshotGeneration && verification.generation === snapshotGeneration))) {
            verification = {cached, revision:snapshotRevision, generation:snapshotGeneration, bytes:byteStart, units:0};
          }
          while (verification.bytes < cached.readEnd) {
            const part = readChunk(fd, verification.bytes, cached.readEnd);
            if (!part) {
              assertSnapshot();
              this._stagingVerification = verification;
              return continuation();
            }
            if (!part.bytes || part.text !== cached.text.slice(
                verification.units, verification.units + part.text.length)) {
              usable = false;
              break;
            }
            verification.bytes += part.bytes;
            verification.units += part.text.length;
          }
          if (verification.units !== cached.text.length) usable = false;
          this._stagingVerification = null;
          if (usable) { cached.revision = snapshotRevision; cached.generation = snapshotGeneration; }
        }
        raw = usable ? cached.text : "";
        readEnd = usable ? cached.readEnd : byteStart;
        examinedEnd = usable ? cached.examinedEnd : byteStart;
        if (!raw.includes("\n")) {
          const chunk = readChunk(fd, readEnd, snapshotSize);
          if (!chunk) {
            assertSnapshot();
            this._stagingTail = {identity:snapshotIdentity, revision:snapshotRevision, generation:snapshotGeneration,
              byteStart, text:raw, readEnd, examinedEnd};
            return continuation();
          }
          raw += chunk.text;
          readEnd += chunk.bytes;
          examinedEnd = chunk.examinedEnd;
        }
        // Refuse any mutation observed across the selected descriptor read.
        assertSnapshot();
      } finally { closeSync(fd); }
    } catch (err) {
      this._stagingTail = null;
      await this.tagError(err && err.code ? err.code : "staging_read_error");
      return { appended: 0, errors: 1, sessions: 0, retryable: true, hasMore: false };
    }
    let offset = 0;
    let retryable = false;

    let appendedCount = 0;
    let errorCount = 0;
    let lastAppendedTs = state.last_appended_ts || null;
    let lastAppendedId = state.last_appended_id || null;
    let linesProcessed = 0;

    let cursor = offset;
    while (cursor < raw.length && linesProcessed < POLL_LINE_HARD_CAP) {
      const nl = raw.indexOf("\n", cursor);
      if (nl === -1) {
        // Partial line at the tail — leave it for the next poll once newline lands.
        break;
      }
      const line = raw.slice(cursor, nl);
      const lineEnd = nl + 1;
      cursor = lineEnd;
      linesProcessed += 1;
      if (line === "") { offset = lineEnd; continue; }

      let evt;
      try {
        // Keep every byte in cursor accounting, including a file-leading BOM.
        const initialBOM = byteStart === 0 && offset === 0 && line.startsWith("\uFEFF");
        evt = JSON.parse(initialBOM ? line.slice(1) : line);
      } catch {
        errorCount += 1;
        await this.tagError("parse_error");
        offset = lineEnd; // skip the bad line
        continue;
      }
      if (!evt || typeof evt !== "object") {
        offset = lineEnd;
        continue;
      }

      const row = buildRow(evt);
      if (row == null) {
        offset = lineEnd;
        continue;
      }

      // Stage-0 hard drops. We probe BEFORE the expensive append so a DROP
      // short-circuits checksum + atomic-append.
      const probeEvent = {
        source: SOURCE,
        raw_content: row.raw_content,
      };
      const verdict = telegramStage0(probeEvent);
      if (verdict && verdict.decision === "DROP") {
        offset = lineEnd; // skip dropped event but advance cursor
        continue;
      }

      try {
        const res = await this.appendLedgerRow(row);
        if (res.appended) {
          appendedCount += 1;
          lastAppendedTs = this._now();
          lastAppendedId = res.id;
        }
        offset = lineEnd;
      } catch (err) {
        errorCount += 1;
        await this.tagError(err && err.code ? err.code : "append_error");
        retryable = true;
        // Do NOT advance offset on append failure — retry pending work.
        break;
      }
    }

    // A commit verifier may span turns. Keep already appended rows in this
    // transaction rather than appending them again on each continuation.
    let verification = null;
    const commit = async (readChunk) => {
      if (offset > 0) {
        let fd;
        try {
          fd = openSync(this.stagingFile, "r");
          const current = fstatSync(fd, {bigint:true});
          const revision = `${current.size}:${current.mtimeNs}:${current.ctimeNs}`;
          const generation = appendGeneration(this.stagingFile, `${current.dev}:${current.ino}`, revision);
          if (`${current.dev}:${current.ino}` === snapshotIdentity &&
              revision !== snapshotRevision &&
              !(generation && generation === snapshotGeneration)) {
            const end = byteStart + Buffer.byteLength(raw.slice(0, offset));
            if (current.size < BigInt(end)) throw Error("staging_changed_before_commit");
            if (!verification || (verification.revision !== revision &&
                !(generation && generation === verification.generation))) {
              verification = {revision, generation, bytes:byteStart, units:0};
            }
            while (verification.bytes < end) {
              const part = readChunk(fd, verification.bytes, end);
              if (!part) {
                const after = fstatSync(fd, {bigint:true});
                if (`${after.size}:${after.mtimeNs}:${after.ctimeNs}` !== revision) {
                  throw Error("staging_changed_before_commit");
                }
                this._stagingPendingCommit = commit;
                return continuation();
              }
              if (!part.bytes || part.text !== raw.slice(
                  verification.units, verification.units + part.text.length)) {
                throw Error("staging_changed_before_commit");
              }
              verification.bytes += part.bytes;
              verification.units += part.text.length;
            }
            const after = fstatSync(fd, {bigint:true});
            if (verification.units !== offset ||
                `${after.size}:${after.mtimeNs}:${after.ctimeNs}` !== revision) {
              throw Error("staging_changed_before_commit");
            }
            // Include newly observed append bytes in the continuation signal.
            // They are read and checked in their own subsequent snapshot.
            snapshotSize = Number(current.size);
          }
          if (`${current.dev}:${current.ino}` === snapshotIdentity) snapshotSize = Number(current.size);
        } catch (err) {
          this._stagingPendingCommit = null;
          this._stagingTail = null;
          await this.tagError(err?.code || "staging_commit_changed");
          return {appended:appendedCount, errors:errorCount + 1, sessions:1,
            retryable:true, hasMore:false};
        } finally { if (fd !== undefined) closeSync(fd); }
      }
      this._stagingPendingCommit = null;
      const nowTs = this._now();
      // B1 (task-hypergraph) fix: bump last_cursor_advance_ts ONLY when the
      // cursor genuinely advanced this poll (append OR skip-past progress, i.e.
      // offset moved off startOffset). The prior unconditional `nowTs` stamped
      // an advance on EVERY 30s poll even when nothing moved, which refreshed
      // the timestamp forever and defeated the connector-base staleness
      // classifier (index.js metadataFromState / _healthFromState compare
      // last_cursor_advance_ts against CONNECTOR_HEALTH_STALE_SECONDS) — telegram
      // could never go `stale`. last_polled_ts stays unconditional (it means
      // "we ran"); last_appended_ts (above) only moves on a real append.
      const cursorAdvanced = replaced || unitStart + offset !== startOffset;
      const carriedAdvanceTs =
        typeof state.last_cursor_advance_ts === "string" ? state.last_cursor_advance_ts : null;
      const nextState = {
        ...state,
        staging_offset: unitStart + offset,
        staging_byte_offset: byteStart + Buffer.byteLength(raw.slice(0, offset)),
        staging_translation: null,
        staging_identity: snapshotIdentity,
        last_polled_ts: nowTs,
        last_appended_ts: lastAppendedTs,
        last_appended_id: lastAppendedId,
        last_cursor_advance_ts: cursorAdvanced ? nowTs : carriedAdvanceTs,
        error_count: Number.isInteger(state.error_count) ? state.error_count : 0,
      };
      const reloaded = (await this.readCursor()) || {};
      if (Number.isInteger(reloaded.error_count) && reloaded.error_count >= nextState.error_count) {
        nextState.error_count = reloaded.error_count;
        nextState.last_error_kind = reloaded.last_error_kind;
        nextState.last_error_ts = reloaded.last_error_ts;
      }
      await this.writeCursor(nextState);
      this._stagingTail = {identity:snapshotIdentity, revision:snapshotRevision, generation:snapshotGeneration, byteStart:nextState.staging_byte_offset,
        text:raw.slice(offset), readEnd, examinedEnd};
      return { appended: appendedCount, errors: errorCount, sessions: 1, retryable,
        cursorProgressAt: cursorAdvanced ? Date.parse(nowTs) : null,
        hasMore: !retryable && (raw.indexOf("\n", offset) !== -1 ||
          examinedEnd < snapshotSize) };
    };
    const result = await commit(readChunk);
    if (!result.hasMore || result.cursorProgressAt !== undefined) {
      this._stagingPendingCommit = null;
    }
    return result;
  }
}

// =============================================================================
// Helpers (module-private)
// =============================================================================

// computeSourceMsgId: sha256("tg:" + peer_id + ":" + message_id + ":" + edit_seq),
// truncated to 32 hex chars. Deterministic across re-runs of the same staging
// input.
//
// F-NEW-W3-TELEGRAM-F11-INCOMPLETE: edit_seq is folded into the preimage
// so MessageEdited events emit a distinct source_msg_id from the original
// NewMessage row. Pre-W3 the preimage was sha256("tg:"+peer_id+":"+message_id),
// which silently collided across edits — Telethon's MessageEdited fires
// after every edit, and the base-class source_msg_id dedup would skip
// every edit as a duplicate of the original. The edit_seq=0 default for
// NewMessage rows preserves backwards-compat for the on-disk ledger: the
// original sha256(...:0) hash differs from the pre-W3 sha256(...) hash,
// but any historical row stays addressable via its original id and the
// base class's tail-read still dedups correctly because the original
// row's source_msg_id is whatever was already on disk. New emissions
// after the W3 ship use the edit_seq-suffixed shape consistently.
export function computeSourceMsgId(peer_id, message_id, edit_seq) {
  const seqPart = Number.isFinite(edit_seq) ? String(edit_seq) : "0";
  const pre = `tg:${peer_id}:${message_id}:${seqPart}`;
  return "tg_" + createHash("sha256").update(pre).digest("hex").slice(0, 32);
}

// buildRow: normalise a Python-helper event into the canonical source-row
// shape. Returns null for events that lack a stable identity (peer_id or
// message_id missing) — the cursor still advances so we don't loop.
export function buildRow(evt) {
  const peer_id = typeof evt.peer_id === "number" || typeof evt.peer_id === "string"
    ? evt.peer_id
    : null;
  const message_id = typeof evt.message_id === "number" || typeof evt.message_id === "string"
    ? evt.message_id
    : null;
  if (peer_id == null || message_id == null) return null;

  const peer_type = typeof evt.peer_type === "string" ? evt.peer_type : "user";
  const text = typeof evt.text === "string" ? evt.text : "";
  const is_outgoing = !!evt.is_outgoing;
  const is_self = !!evt.is_self;

  const consent_basis = classifyConsent({ peer_type, is_outgoing, is_self });

  const senderName = typeof evt.sender_name === "string" ? evt.sender_name : null;
  const peerName = typeof evt.peer_name === "string" ? evt.peer_name : null;
  const cleanAliases = values => Array.isArray(values)
    ? [...new Set(values.filter(v => typeof v === "string" && v.trim()))] : [];
  const peerAliases = cleanAliases(evt.peer_aliases);
  const senderAliases = cleanAliases(evt.sender_aliases);
  const parties = [...new Set([...peerAliases, ...senderAliases])];
  if (senderName && !parties.includes(senderName)) parties.push(senderName);
  if (peerName && !parties.includes(peerName)) parties.push(peerName);

  // F-NEW-W3-TELEGRAM-F11-INCOMPLETE: edit awareness. The Python
  // telegram_tail.py emits is_edit + edit_seq on every record (0 for
  // NewMessage, >0 for MessageEdited). We stamp them on raw_content so
  // Stage-0 can give edits a salience floor (edits often refine content
  // rather than introducing noise) AND we fold edit_seq into
  // source_msg_id so each edit is a distinct ledger row instead of
  // colliding with the original via the bare sha256(peer_id||message_id)
  // shape.
  const isEdit = evt.is_edit === true;
  const editSeq =
    typeof evt.edit_seq === "number" && Number.isFinite(evt.edit_seq)
      ? evt.edit_seq
      : 0;
  const raw_content = {
    peer_type,
    peer_id,
    peer_name: peerName,
    peer_aliases: peerAliases,
    sender_aliases: senderAliases,
    capture_origin: evt.capture_origin === "history_snapshot" ? "history_snapshot" : "live_event",
    message_id,
    sender_id: evt.sender_id ?? null,
    sender_name: senderName,
    is_outgoing,
    is_self,
    text,
    media_type: typeof evt.media_type === "string" ? evt.media_type : null,
    fwd_from: evt.fwd_from && typeof evt.fwd_from === "object" ? evt.fwd_from : null,
    reply_to: evt.reply_to ?? null,
    ttl_seconds: typeof evt.ttl_seconds === "number" ? evt.ttl_seconds : null,
    // F-NEW-W3-TELEGRAM-F11-INCOMPLETE — edit metadata. is_edit drives a
    // Stage-0 salience floor; edit_seq is the per-edit monotonic counter
    // used inside source_msg_id to keep edits as distinct rows.
    is_edit: isEdit,
    edit_seq: editSeq,
    // Internal hint consumed by sourcePolicyForRow; never embedded in the
    // checksum body because we strip it before stamping... no — it IS in the
    // checksum body because the row is canonicalised whole. That's fine: the
    // consent hint is a deterministic function of the other raw_content
    // fields so it never causes checksum drift on a replay.
    _consent_basis: consent_basis,
  };

  return {
    source_msg_id: computeSourceMsgId(peer_id, message_id, editSeq),
    ts: typeof evt.ts === "string" ? evt.ts : undefined,
    parties,
    raw_content,
    content: text,
  };
}

// =============================================================================
// CLI / daemon entry points
// =============================================================================

export async function runOnce(opts = {}) {
  const c = new TelegramConnector(opts);
  return c.pollOnce();
}

export async function runForever(opts = {}) {
  const c = new TelegramConnector(opts);
  if (!opts.stagingFile && !process.env.TELEGRAM_STAGING_FILE) {
    mkdirSync(dirname(c.stagingFile), { recursive: true, mode: 0o700 });
  }
  let runner, resolveDone, rejectDone;
  const done = new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject;});
  let finishing;
  const finish = error => finishing ??= (async()=>{
    process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop);
    try { await runner?.stop(); if(error)rejectDone(error);else resolveDone(); }
    catch(e){rejectDone(e);}
  })();
  const stop = () => { void finish(); };
  runner = await startObservedEventRunner({source:"telegram",memoryRoot:MEMORY_ROOT,
    startRunner: callbacks => watchTelegramStaging({stagingFile:c.stagingFile,...callbacks}),
    isFailure: result => Boolean(result?.retryable),drain:()=>c.pollOnce(),
    onError:()=>process.stderr.write("telegram drain_retry_pending\n"),
    onFatal:()=>{void finish(new Error("telegram_observer_failed"));}});
  process.once("SIGTERM",stop);process.once("SIGINT",stop);
  return done;
}

export async function main(argv) {
  const args = argv.slice(2);
  if (args.includes("--check")) {
    const c = new TelegramConnector();
    const h = c.reportHealth();
    process.stdout.write(JSON.stringify(h) + "\n");
    return 0;
  }
  if (args.includes("--once")) {
    const res = await runOnce();
    process.stdout.write(JSON.stringify(res) + "\n");
    return 0;
  }
  await runForever();
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`telegram fatal: ${err && err.stack ? err.stack : String(err)}\n`);
      process.exit(1);
    },
  );
}

// Test-only exports.
export const _internals = {
  classifyConsent,
  computeSourceMsgId,
  buildRow,
};

// Suppress unused-cap lint for CAPS — retained as the seam for an operator
// override of POLL_LINE_HARD_CAP via CAPS in a future round.
void CAPS;
void statSync;
