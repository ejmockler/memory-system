// ---------------------------------------------------------------------------
// brief-relations.js — turn the surfaced items of a recall brief (plus their
// ledger rows) into RELATION GROUPS over discriminative links, so the agent
// receives a small graph instead of a list of disconnected items.
//
// PURE: no I/O, no clock, no randomness, no env reads. Inputs are never
// mutated. Same input -> same output.
//
// Link kinds:
//   entity       shared entityMatchKey (source-agnostic), 2 <= df < hubDf,
//                not read-side noise, not an operator identifier
//                (isSelfEntity vs opts.selfKeys). A key with no df entry
//                never links (counted in entities_without_df).
//   thread       equal features.thread_keys value on a conversation-
//                identifying field (chat_guid, chat_identifier,
//                conversation_id). author_email / actor_login are the
//                operator on every git/github row (hubs) and never link;
//                repo / repo_path link only when opts.threadRepoKeys is true.
//   conversation equal non-empty row.provenance.conversation_id.
//   party        shared row.parties[] entry (trimmed, lowercased) that passes
//                isLinkingParty: not a role marker ('user', 'assistant',
//                'self'), not in opts.selfKeys (operator identifiers injected
//                by the caller), below opts.partyHubDf, and not the row's own
//                sender id/name when features.attribution.is_self marks
//                the operator, or is_outgoing does on a source whose
//                sender_id is the sender (OUTGOING_SENDER_IS_SELF).
//   derived      row.derived_from contains another brief item's id (either
//                direction).
//
// Privacy: labels carry only surfaces already present on the brief's rows.
// Nothing is looked up and no new data is introduced.
//
// Wired into recall.js by B2 behind MEMORY_RECALL_RELATIONS_ENABLED (default off).
// ---------------------------------------------------------------------------

import { entityMatchKey } from "./multi-feature-score.js";
import { isNoiseEntityMatchKey } from "../synthesis/entity-extractor.js";

export const BRIEF_RELATION_KINDS = Object.freeze([
  "entity",
  "thread",
  "conversation",
  "party",
  "derived",
]);

const KIND_ORDER = new Map(BRIEF_RELATION_KINDS.map((k, i) => [k, i]));

const THREAD_CONVERSATION_FIELDS = Object.freeze([
  "chat_guid",
  "chat_identifier",
  "conversation_id",
]);
const THREAD_REPO_FIELDS = Object.freeze(["repo", "repo_path"]);

// Party markers that name a ROLE, not a person, and so never link two rows.
// Who writes them (M1, memory-relations FB1):
//   "user", "assistant" — hooks/stop-hook.sh: every chat-claude-code row
//                         carries parties ["user","assistant"];
//   "self"              — connectors/slack.js: the operator's own messages.
// Operator identifiers that are real values (mail addresses on every mail
// row's From/To/Cc, telegram display names) are not constants: the caller
// injects them as opts.selfKeys, so this module never reads identity data.
// Frozen and read-only (Object.freeze alone leaves Set#add working).
export const NON_LINKING_PARTY_MARKERS = (() => {
  const s = new Set(["user", "assistant", "self"]);
  for (const m of ["add", "delete", "clear"]) {
    Object.defineProperty(s, m, {
      value() {
        throw new TypeError("NON_LINKING_PARTY_MARKERS is read-only");
      },
    });
  }
  return Object.freeze(s);
})();

function lookupDf(df, key) {
  if (df == null) return undefined;
  if (df instanceof Map) return df.get(key);
  if (typeof df === "object" && Object.prototype.hasOwnProperty.call(df, key)) {
    return df[key];
  }
  return undefined;
}

function isObj(v) {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

function normParty(v) {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return s === "" ? null : s;
}

/** The one party-key normaliser (trim + lowercase; "" -> null). */
export const normPartyKey = normParty;

// selfKeys normalisation (M1 R1b; B2R). Callers may pass an Array, a Set, a
// Map (its KEYS are the identifiers) or any iterable of raw identifiers (any
// casing / surrounding whitespace); the rule compares against normPartyKey
// values. The input is normalised on EVERY call: there is no per-object cache,
// so a caller Set mutated between calls is honoured on the next call (B2R: a
// WeakMap snapshot served the pre-mutation contents). Only a Set this module
// built itself (already normalised, never handed out for mutation) passes
// through unchanged.
const SELF_KEY_SETS = new WeakSet(); // sets this module built (already normalised)

function toSelfKeySet(v) {
  if (v == null || typeof v === "string") return null;
  if (SELF_KEY_SETS.has(v)) return v;
  const src = v instanceof Map ? v.keys() : v;
  if (src == null || typeof src[Symbol.iterator] !== "function") return null;
  const out = new Set();
  for (const x of src) {
    const n = normParty(typeof x === "number" ? String(x) : x);
    if (n != null) out.add(n);
  }
  SELF_KEY_SETS.add(out);
  return out;
}

/**
 * isSelfEntity(matchKey, surface, selfKeys) — B2R: true when an entity names
 * the operator: its entityMatchKey, the key's slug (the part after the first
 * ":"), or its surface string equals (normPartyKey) an entry of the
 * caller-injected selfKeys (Array, Set, Map keys or iterable). Shared by
 * buildBriefRelations (links, labels) and recall.js per-item entities, so
 * the two never drift. False when selfKeys is absent.
 */
export function isSelfEntity(matchKey, surface, selfKeys) {
  const self = toSelfKeySet(selfKeys);
  if (self == null || self.size === 0) return false;
  const k = normParty(matchKey);
  if (k != null && self.has(k)) return true;
  if (typeof matchKey === "string") {
    const i = matchKey.indexOf(":");
    const slug = i >= 0 ? normParty(matchKey.slice(i + 1)) : null;
    if (slug != null && self.has(slug)) return true;
  }
  const s = normParty(surface);
  return s != null && self.has(s);
}

/**
 * isLinkingParty(key, { selfKeys, partyDf, partyHubDf }) — THE party rule,
 * shared by buildBriefRelations and mcp/scripts/run-recall-replay.mjs.
 *
 * False when the key is null/empty, a NON_LINKING_PARTY_MARKERS role marker,
 * in the caller-supplied selfKeys (operator identifiers; an Array, Set or any
 * iterable, normalised here with normPartyKey), or a party hub:
 * partyDf(key) >= partyHubDf. partyDf is a Map / plain object / function; with
 * no partyDf entry or no partyHubDf the hub cap does not apply (parties have
 * no corpus df by default).
 */
export function isLinkingParty(key, opts) {
  const { selfKeys, partyDf, partyHubDf } = isObj(opts) ? opts : {};
  const n = normParty(key);
  if (n == null) return false;
  if (NON_LINKING_PARTY_MARKERS.has(n)) return false;
  const self = toSelfKeySet(selfKeys);
  if (self != null && self.has(n)) return false;
  if (Number.isFinite(partyHubDf) && partyDf != null) {
    const d = typeof partyDf === "function" ? partyDf(n) : lookupDf(partyDf, n);
    if (typeof d === "number" && Number.isFinite(d) && d >= partyHubDf) return false;
  }
  return true;
}

// Sources whose attribution sender_id / sender_name IS the message's sender,
// so is_outgoing:true means those values name the operator (M1 R1). Read from
// mcp/lib/ingest/salience.js extractAttributionFromSourceRow:
//   telegram  — sender_id/sender_name copied from the connector's identity
//               envelope (raw.sender_id / raw.sender_name): the real sender.
// Deliberately absent:
//   imessage  — sender_id = raw.handle_id, the PEER on every row, outbound
//               included (connectors/imessage.js outbound parties
//               ["user", handle_id]); honouring is_outgoing would drop the
//               outbound row's only real party.
//   whatsapp  — forward-captured outbound rows stamp sender_jid = "user"
//               (connectors/whatsapp-sender-index.js resolveSenderForRow), a
//               role marker already non-linking; legacy rows fall back to
//               raw.from_jid, not proven to be the operator on is_from_me rows.
//   mail      — no direction flag at all (inbound corpus).
// is_self:true is honoured for any source.
export const OUTGOING_SENDER_IS_SELF = Object.freeze(["telegram"]);
const OUTGOING_SENDER_IS_SELF_SET = new Set(OUTGOING_SENDER_IS_SELF);

/**
 * attributionSelfPartyKeys(features, source) — the per-row self keys a row's
 * own attribution names: sender_id and sender_name when is_self marks the
 * operator (any source), or when is_outgoing does AND the row's source is in
 * OUTGOING_SENDER_IS_SELF (its sender_id is the sender, not the peer).
 * Normalised; empty Set when none.
 */
export function attributionSelfPartyKeys(features, source) {
  const out = new Set();
  const attr = isObj(features) && isObj(features.attribution) ? features.attribution : null;
  if (!attr) return out;
  const self =
    attr.is_self === true ||
    (attr.is_outgoing === true && typeof source === "string" && OUTGOING_SENDER_IS_SELF_SET.has(source));
  if (!self) return out;
  for (const v of [attr.sender_id, attr.sender_name]) {
    const n = normParty(typeof v === "number" ? String(v) : v);
    if (n) out.add(n);
  }
  return out;
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function capInt(v, dflt) {
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : dflt;
}

/**
 * Extract the per-item key set. Returns { keys: Map<"kind\u0000key", {kind,key}>,
 * surfaces: Map<entityKey, surface>, derivedFrom: string[] }.
 */
function extractKeys(row, ctx) {
  const keys = new Map();
  const surfaces = new Map();
  const derivedFrom = [];
  const add = (kind, key) => {
    const id = kind + "\u0000" + key;
    if (!keys.has(id)) keys.set(id, { kind, key });
  };
  if (!isObj(row)) return { keys, surfaces, derivedFrom };
  const features = isObj(row.features) ? row.features : null;

  // (a) entity
  if (features && Array.isArray(features.entities)) {
    const missingDf = new Set();
    for (const e of features.entities) {
      if (!isObj(e)) continue;
      const k = entityMatchKey(e.canonical_id);
      if (k == null || isNoiseEntityMatchKey(k)) continue;
      const d = lookupDf(ctx.df, k);
      if (typeof d !== "number" || !Number.isFinite(d)) {
        // B2R: a non-noise entity the df cache does not know (built before
        // this row, or no cache at all) — counted once per item, never linked.
        if (!missingDf.has(k)) {
          missingDf.add(k);
          ctx.entitiesWithoutDf += 1;
        }
        continue;
      }
      if (d < 2 || d >= ctx.hubDf) continue;
      // B2R: operator identifiers never link, label or surface as an entity.
      if (ctx.selfKeys != null && isSelfEntity(k, e.surface, ctx.selfKeys)) continue;
      add("entity", k);
      if (!surfaces.has(k) && typeof e.surface === "string" && e.surface !== "") {
        surfaces.set(k, e.surface);
      }
    }
  }

  // (b) thread
  if (features && isObj(features.thread_keys)) {
    const tk = features.thread_keys;
    const fields = ctx.threadRepoKeys
      ? [...THREAD_CONVERSATION_FIELDS, ...THREAD_REPO_FIELDS]
      : THREAD_CONVERSATION_FIELDS;
    for (const f of fields) {
      const v = tk[f];
      if (typeof v === "string" && v !== "") add("thread", `${f}=${v}`);
    }
  }

  // (c) conversation
  if (isObj(row.provenance)) {
    const c = row.provenance.conversation_id;
    if (typeof c === "string" && c !== "") add("conversation", c);
  }

  // (d) party
  if (Array.isArray(row.parties)) {
    const src =
      typeof row.source === "string"
        ? row.source
        : isObj(row.provenance) && typeof row.provenance.source === "string"
          ? row.provenance.source
          : null;
    const rowSelf = attributionSelfPartyKeys(features, src);
    const rule = { selfKeys: ctx.selfKeys, partyDf: ctx.partyDf, partyHubDf: ctx.partyHubDf };
    for (const p of row.parties) {
      const n = normParty(p);
      if (n == null || rowSelf.has(n) || !isLinkingParty(n, rule)) continue;
      add("party", n);
    }
  }

  // (e) derived (resolved against brief ids by the caller)
  if (Array.isArray(row.derived_from)) {
    for (const d of row.derived_from) {
      if (typeof d === "string" && d !== "") derivedFrom.push(d);
    }
  }

  return { keys, surfaces, derivedFrom };
}

/**
 * buildBriefRelations(items, opts)
 *
 * @param {Array<{id:string,row:object|null}>} items — brief order.
 * @param {object} opts
 * @param {Map|object} opts.df — entityMatchKey -> document frequency.
 * @param {number} opts.dfN — corpus size for idf.
 * @param {number} [opts.hubDf=1000] — df at/above which an entity is a hub.
 * @param {number} [opts.maxGroups=6]
 * @param {number} [opts.maxLabels=4]
 * @param {number} [opts.maxRelatedPerItem=4]
 * @param {boolean} [opts.threadRepoKeys=false] — also link on repo/repo_path.
 * @param {Iterable<string>|Map} [opts.selfKeys] — operator identifiers (Array,
 *   Set, Map keys or iterable; normalised here on every call) that never link
 *   as a party and never link / label as an entity (isSelfEntity).
 * @param {Map|object|function} [opts.partyDf] — party key -> df.
 * @param {number} [opts.partyHubDf] — party df at/above which it never links.
 * @returns {{groups:Array, ungrouped:string[], related:Object<string,Array>,
 *   entities_without_df:number}} — entities_without_df counts, per item, the
 *   distinct non-noise entity match keys with no df entry (never linked).
 */
export function buildBriefRelations(items, opts = {}) {
  const o = isObj(opts) ? opts : {};
  const ctx = {
    df: o.df,
    hubDf: Number.isFinite(o.hubDf) ? o.hubDf : 1000,
    threadRepoKeys: o.threadRepoKeys === true,
    selfKeys: toSelfKeySet(o.selfKeys),
    partyDf: o.partyDf,
    partyHubDf: o.partyHubDf,
    entitiesWithoutDf: 0, // B2R counter, written only by extractKeys
  };
  const dfN = Number.isFinite(o.dfN) && o.dfN >= 0 ? o.dfN : 0;
  const maxGroups = capInt(o.maxGroups, 6);
  const maxLabels = capInt(o.maxLabels, 4);
  const maxRelatedPerItem = capInt(o.maxRelatedPerItem, 4);

  // Accepted items: valid, first occurrence of each id.
  const ids = [];
  const rows = [];
  const pos = new Map();
  if (Array.isArray(items)) {
    for (const it of items) {
      if (!isObj(it)) continue;
      const id = it.id;
      if (typeof id !== "string" || id === "" || pos.has(id)) continue;
      pos.set(id, ids.length);
      ids.push(id);
      rows.push(it.row);
    }
  }
  const n = ids.length;
  const related = {};
  if (n === 0) return { groups: [], ungrouped: [], related, entities_without_df: 0 };

  // Inverted index (kind, key) -> positions.
  const index = new Map(); // id -> {kind, key, members:number[]}
  const surfaces = []; // per position: Map<entityKey, surface>
  const addPosting = (kind, key, p) => {
    const id = kind + "\u0000" + key;
    let ent = index.get(id);
    if (!ent) {
      ent = { kind, key, members: [] };
      index.set(id, ent);
    }
    if (ent.members[ent.members.length - 1] !== p) ent.members.push(p);
  };
  const derivedEdges = [];
  for (let p = 0; p < n; p++) {
    const ex = extractKeys(rows[p], ctx);
    surfaces.push(ex.surfaces);
    for (const { kind, key } of ex.keys.values()) addPosting(kind, key, p);
    for (const d of ex.derivedFrom) {
      const q = pos.get(d);
      if (q === undefined || q === p) continue;
      derivedEdges.push([p, q]);
    }
  }
  // Derived edges become a key per unordered pair so counts are distinct.
  for (const [p, q] of derivedEdges) {
    const a = Math.min(p, q);
    const b = Math.max(p, q);
    const key = `${ids[a]}<>${ids[b]}`;
    addPosting("derived", key, a);
    addPosting("derived", key, b);
  }

  // Union-find with lowest-position root.
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };

  // Pair link kinds for `related`.
  const pairKinds = new Map(); // "a,b" (a<b) -> Set<kind>
  const sharedKeys = []; // postings with >= 2 members
  for (const ent of index.values()) {
    const m = ent.members;
    if (m.length < 2) continue;
    m.sort((x, y) => x - y);
    sharedKeys.push(ent);
    for (let i = 1; i < m.length; i++) union(m[0], m[i]);
    for (let i = 0; i < m.length; i++) {
      for (let j = i + 1; j < m.length; j++) {
        const pk = m[i] + "," + m[j];
        let s = pairKinds.get(pk);
        if (!s) {
          s = new Set();
          pairKinds.set(pk, s);
        }
        s.add(ent.kind);
      }
    }
  }

  // Components.
  const comps = new Map(); // root -> positions (ascending)
  for (let p = 0; p < n; p++) {
    const r = find(p);
    let c = comps.get(r);
    if (!c) {
      c = [];
      comps.set(r, c);
    }
    c.push(p);
  }
  const multi = [...comps.entries()]
    .filter(([, c]) => c.length >= 2)
    .sort((a, b) => a[1][0] - b[1][0]);
  const kept = multi.slice(0, maxGroups);
  const keptRoots = new Set(kept.map(([r]) => r));

  // Shared keys per component.
  const keysByRoot = new Map();
  for (const ent of sharedKeys) {
    const r = find(ent.members[0]);
    if (!keptRoots.has(r)) continue;
    let arr = keysByRoot.get(r);
    if (!arr) {
      arr = [];
      keysByRoot.set(r, arr);
    }
    arr.push(ent);
  }

  const groups = kept.map(([r, members]) => {
    const links = { entity: 0, thread: 0, conversation: 0, party: 0, derived: 0 };
    const labels = [];
    for (const ent of keysByRoot.get(r) || []) {
      links[ent.kind] += 1;
      let idf = null;
      let surface = null;
      if (ent.kind === "entity") {
        const d = lookupDf(ctx.df, ent.key);
        idf = Math.log((dfN + 1) / (d + 1));
        for (const p of ent.members) {
          const s = surfaces[p].get(ent.key);
          if (s !== undefined) {
            surface = s;
            break;
          }
        }
      }
      labels.push({ kind: ent.kind, key: ent.key, surface, idf });
    }
    labels.sort((a, b) => {
      const ae = a.kind === "entity";
      const be = b.kind === "entity";
      if (ae !== be) return ae ? -1 : 1;
      if (ae && a.idf !== b.idf) return b.idf - a.idf;
      if (!ae && a.kind !== b.kind) return KIND_ORDER.get(a.kind) - KIND_ORDER.get(b.kind);
      return cmpStr(a.key, b.key);
    });
    return {
      members: members.map((p) => ids[p]),
      links,
      labels: labels.slice(0, maxLabels),
    };
  });

  const ungrouped = [];
  for (let p = 0; p < n; p++) {
    if (!keptRoots.has(find(p))) ungrouped.push(ids[p]);
  }

  // related: per id, linked peers in brief order.
  for (let p = 0; p < n; p++) {
    const list = [];
    for (let q = 0; q < n && list.length < maxRelatedPerItem; q++) {
      if (q === p) continue;
      const pk = p < q ? p + "," + q : q + "," + p;
      const s = pairKinds.get(pk);
      if (!s) continue;
      const via = [...s].sort(cmpStr);
      list.push({ id: ids[q], via });
    }
    if (list.length > 0) related[ids[p]] = list;
  }

  return { groups, ungrouped, related, entities_without_df: ctx.entitiesWithoutDf };
}
