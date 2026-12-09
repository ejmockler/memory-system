// follow-up-links.js — link candidates for a FOLLOW-UP recall.
//
// A follow-up recall (one that names earlier recalls in recent_recall_ids)
// can pull in memories LINKED to what the earlier recall surfaced:
//   - thread adjacency: the messages just before / after an anchor in the
//     same thread (threadKeyOf), ordered by timestamp;
//   - lexical: memories sharing rare words with an anchor (the caller runs
//     the anchor's text through BM25, whose IDF does the rarity weighting).
// Measured motivation: kb/recall-rethink.md § Link signal survey (2026-12-02).
//
// Default off (MEMORY_RECALL_FOLLOWUP_LINKS=1 enables). Thread adjacency is
// served by lib/recall/thread-index.js (checkpointed, incremental).


export const FOLLOWUP_LINKS_ENV = Object.freeze({
  ENABLED: "MEMORY_RECALL_FOLLOWUP_LINKS",
  WEIGHT: "MEMORY_SCORE_LINK_WEIGHT",
});
export const FOLLOWUP_LINKS_CAPS = Object.freeze({
  ANCHORS_MAX: 5,
  ADJACENT_SPAN: 2,
  LEXICAL_PER_ANCHOR: 15,
  LEXICAL_QUERY_CHARS: 600,
});

export function followUpLinksEnabled(env) {
  return env != null && env[FOLLOWUP_LINKS_ENV.ENABLED] === "1";
}

/** Additive score weight for a linked candidate; unset/invalid/<=0 -> 0. */
export function resolveLinkWeight(env) {
  const raw = env != null ? env[FOLLOWUP_LINKS_ENV.WEIGHT] : undefined;
  if (typeof raw !== "string" || raw.trim() === "") return 0;
  const w = Number(raw);
  if (!Number.isFinite(w) || w <= 0) return 0;
  return Math.min(w, 2);
}

/** MEMORY_RECALL_DERIVED_MAX: the most derived memories allowed in the brief
 *  window. Unset, empty or not a non-negative integer -> null (no cap). */
export function resolveDerivedMax(env) {
  const raw = env != null ? env.MEMORY_RECALL_DERIVED_MAX : undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return null;
  return Number(raw.trim());
}
