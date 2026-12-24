// score-window.js — the scored window between Layer-2 scoring and MMR.
//
// recall.js sorts the gated, deduped candidates by final_score and takes the
// top CAPS.RECALL_SCORE_WINDOW_SIZE: the scored window. Propensities are
// computed over that window, and the brief pool handed to MMR is cut from it
// here. No model is called and no request leaves the process.
//
// History: until 2026-12-09 a listwise reranker ("Layer 3") sat at this point
// and could reorder the window. It was switched off in the deployed config
// (RECALL_RERANK_ENABLED=0) and then removed. selectBriefPool is the order
// that switched-off path produced, kept exactly. The env switches
// RECALL_RERANK_ENABLED, LOCAL_RERANKER_ENABLED, LOCAL_RERANKER_URL and
// LOCAL_RERANKER_TIMEOUT_MS are no longer read by anything.

import { CAPS, SALIENCE_WEIGHTS_V1_HASH } from "../validation.js";

// selectBriefPool — order the scored window for MMR.
//
// Input: scored entries ({ candidate: {memory_id, ...}, score_components:
// {final_score, ...} }), normally already final_score-descending. Only the
// first RECALL_SCORE_WINDOW_SIZE are considered. They are sorted by
// final_score descending (ties: memory_id ascending, the same tiebreak as the
// Layer-2 sort in recall.js) and the first RECALL_BRIEF_POOL_SIZE returned.
//
// The sort is not redundant: recent-recall damping re-sorts before the window
// is taken, but the experimental derived-memory cap (MEMORY_RECALL_DERIVED_MAX)
// reorders `scored` afterwards, so the window can arrive out of score order.
//
// Returns the same entry objects, never copies, and never drops one on its
// own judgement: an entry leaves only by falling outside the two size caps.
export function selectBriefPool(scoredWindow) {
  if (!Array.isArray(scoredWindow) || scoredWindow.length === 0) return [];
  return scoredWindow
    .slice(0, CAPS.RECALL_SCORE_WINDOW_SIZE)
    .sort((a, b) => {
      const aS = a.score_components.final_score;
      const bS = b.score_components.final_score;
      if (bS !== aS) return bS - aS;
      return a.candidate.memory_id < b.candidate.memory_id ? -1 : 1;
    })
    .slice(0, CAPS.RECALL_BRIEF_POOL_SIZE);
}

// capsSnapshot — the caps stamped on every recall event as `caps_snapshot`,
// so ledgers/recall.jsonl records which window sizes and which salience
// weights produced a row. An explicit list: adding a cap to validation.js does
// not change this block.
//
// Rows written before 2026-12-09 carry the two window sizes under their old
// names (RECALL_RERANK_INPUT_SIZE, RECALL_RERANK_OUTPUT_SIZE) plus five
// reranker-only keys. The salience triple is unchanged across that boundary,
// and it is the part other code compares.
export function capsSnapshot() {
  return {
    RECALL_SCORE_WINDOW_SIZE: CAPS.RECALL_SCORE_WINDOW_SIZE,
    RECALL_BRIEF_POOL_SIZE: CAPS.RECALL_BRIEF_POOL_SIZE,
    SALIENCE_VERSION:
      typeof CAPS.SALIENCE_VERSION === "string" ? CAPS.SALIENCE_VERSION : null,
    // The hash is a module-level export of validation.js (derived from the
    // canonical JSON of SALIENCE_WEIGHTS_V1), not a key on the frozen CAPS.
    SALIENCE_WEIGHTS_V1_HASH:
      typeof SALIENCE_WEIGHTS_V1_HASH === "string"
        ? SALIENCE_WEIGHTS_V1_HASH
        : null,
    SALIENCE_ALPHA:
      typeof CAPS.SALIENCE_ALPHA === "number" ? CAPS.SALIENCE_ALPHA : null,
  };
}
