// follow-up-links.test.mjs — the follow-up link switches and the link score
// weight (lib/recall/follow-up-links.js). Hermetic: pure calls.
//
// Run: node --test test/recall/follow-up-links.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { followUpLinksEnabled, resolveDerivedMax, resolveLinkWeight } from "../../lib/recall/follow-up-links.js";
import { computeScore } from "../../lib/recall/multi-feature-score.js";
import { CAPS } from "../../lib/validation.js";

test("K3: switches default off; link weight only moves linked candidates", () => {
  assert.equal(followUpLinksEnabled({}), false);
  assert.equal(followUpLinksEnabled({ MEMORY_RECALL_FOLLOWUP_LINKS: "1" }), true);
  assert.equal(resolveLinkWeight({}), 0);
  assert.equal(resolveLinkWeight({ MEMORY_SCORE_LINK_WEIGHT: "nope" }), 0);
  const NOW = "2026-12-02T00:00:00.000Z";
  const score = (env, link_signal) => computeScore({
    s_emb_full3072: 0.5,
    gates: { predicate_mask: 1, consent_dampener: 1, derivation_status: CAPS.DERIVATION_STATUS_NORMAL },
    candidate: { memory_id: "mem_x", kind: "fact", ts: NOW, entities: [], valence: 0, features: {} },
    surrounding_context: { entities: [], time_anchor: null, valence: 0 },
    opts: { now: NOW, env, link_signal },
  });
  const base = score({}, 1);
  assert.deepEqual(score({ MEMORY_SCORE_LINK_WEIGHT: "0" }, 1), base);
  const on = { MEMORY_SCORE_LINK_WEIGHT: "0.2" };
  assert.ok(Math.abs(score(on, 0).final_score - base.final_score) < 1e-12);
  assert.ok(score(on, 1).final_score > score(on, 0).final_score);
});

test("K4: derived cap is off unless set to a non-negative integer", () => {
  assert.equal(resolveDerivedMax({}), null);
  assert.equal(resolveDerivedMax({ MEMORY_RECALL_DERIVED_MAX: "" }), null);
  assert.equal(resolveDerivedMax({ MEMORY_RECALL_DERIVED_MAX: "-1" }), null);
  assert.equal(resolveDerivedMax({ MEMORY_RECALL_DERIVED_MAX: "six" }), null);
  assert.equal(resolveDerivedMax({ MEMORY_RECALL_DERIVED_MAX: "0" }), 0);
  assert.equal(resolveDerivedMax({ MEMORY_RECALL_DERIVED_MAX: "6" }), 6);
});
