// score-ablate.test.mjs — MEMORY_SCORE_ABLATE, the default-off measurement
// switch in lib/recall/multi-feature-score.js. Hermetic: pure scorer calls.
//
// Run: node --test test/recall/score-ablate.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { computeScore, resolveScoreAblation } from "../../lib/recall/multi-feature-score.js";
import { CAPS } from "../../lib/validation.js";

const NOW = "2026-11-30T00:00:00.000Z";
const score = (env, gates = {}) => computeScore({
  s_emb_full3072: 0.8,
  gates: { predicate_mask: 1, consent_dampener: CAPS.CONSENT_DAMPENER_THIRD_PARTY_INFERRED, derivation_status: CAPS.DERIVATION_STATUS_NORMAL, ...gates },
  candidate: {
    memory_id: "mem_x", kind: "fact", ts: NOW, entities: [], valence: 1,
    features: { salience: { score: 0.49 } },
  },
  surrounding_context: { entities: [], time_anchor: null, valence: 1 },
  opts: { now: NOW, env },
});

test("A1: unset, empty and unknown words leave the score bit-identical", () => {
  const base = score({});
  assert.deepEqual(score({ MEMORY_SCORE_ABLATE: "" }), base);
  assert.deepEqual(score({ MEMORY_SCORE_ABLATE: "predicate, nonsense" }), base);
  assert.equal(base.consent_dampener, 0.6);
  assert.equal(base.valence_compat, 1);
  assert.ok(Math.abs(base.salience_multiplier - 0.7) < 1e-9);
});

test("A2: each term is neutralised alone and reported at its neutral value", () => {
  const base = score({});
  const c = score({ MEMORY_SCORE_ABLATE: "consent" });
  assert.equal(c.consent_dampener, 1);
  assert.equal(c.valence_compat, base.valence_compat);
  assert.ok(c.final_score > base.final_score);
  const v = score({ MEMORY_SCORE_ABLATE: "valence" });
  assert.equal(v.valence_compat, 0);
  assert.ok(Math.abs(base.final_score - v.final_score - CAPS.SCORE_WEIGHT_VALENCE * base.salience_multiplier) < 1e-9);
  const s = score({ MEMORY_SCORE_ABLATE: "salience" });
  assert.equal(s.salience_multiplier, 1);
  assert.ok(Math.abs(s.final_score - base.final_score / base.salience_multiplier) < 1e-9);
});

test("A3: the list form is tolerant of spaces and case", () => {
  assert.deepEqual([...resolveScoreAblation({ MEMORY_SCORE_ABLATE: " Consent , SALIENCE" })].sort(), ["consent", "salience"]);
  const all = score({ MEMORY_SCORE_ABLATE: "consent,valence,salience" });
  assert.equal(all.consent_dampener, 1);
  assert.equal(all.valence_compat, 0);
  assert.equal(all.salience_multiplier, 1);
});

test("A4: ablating consent never revives a masked candidate", () => {
  const m = score({ MEMORY_SCORE_ABLATE: "consent,valence,salience" }, { predicate_mask: 0 });
  assert.equal(m.predicate_mask, 0);
  const expected = CAPS.SCORE_WEIGHT_TIME_DECAY * m.power_law_decay;
  assert.ok(Math.abs(m.final_score - expected) < 1e-9, "only the additive branch remains, as without the switch");
});

// --- MEMORY_SCORE_FUSION_WEIGHT -------------------------------------------
import { resolveFusionWeight } from "../../lib/recall/multi-feature-score.js";

const fused = (env, fusion_signal) => computeScore({
  s_emb_full3072: 0.5,
  gates: { predicate_mask: 1, consent_dampener: 1, derivation_status: CAPS.DERIVATION_STATUS_NORMAL },
  candidate: { memory_id: "mem_f", kind: "fact", ts: NOW, entities: [], valence: null },
  surrounding_context: { entities: [], time_anchor: null, valence: null },
  opts: { now: NOW, env, fusion_signal },
});

test("B1: off by default — the signal changes nothing and adds no key", () => {
  const base = fused({}, 0);
  assert.deepEqual(fused({}, 1), base);
  assert.deepEqual(fused({ MEMORY_SCORE_FUSION_WEIGHT: "" }, 1), base);
  assert.deepEqual(fused({ MEMORY_SCORE_FUSION_WEIGHT: "abc" }, 1), base);
  assert.deepEqual(fused({ MEMORY_SCORE_FUSION_WEIGHT: "-1" }, 1), base);
  assert.equal("fusion_signal" in base, false);
});

test("B2: with a weight, the score rises by weight x signal and both are reported", () => {
  const base = fused({}, 0);
  const on = fused({ MEMORY_SCORE_FUSION_WEIGHT: "0.3" }, 0.5);
  assert.ok(Math.abs(on.final_score - base.final_score - 0.15) < 1e-9);
  assert.equal(on.fusion_weight, 0.3);
  assert.equal(on.fusion_signal, 0.5);
  assert.equal(fused({ MEMORY_SCORE_FUSION_WEIGHT: "0.3" }, 7).fusion_signal, 1, "signal is clamped to 1");
  assert.equal(fused({ MEMORY_SCORE_FUSION_WEIGHT: "0.3" }, undefined).fusion_signal, 0);
});

test("B3: the weight is capped at 2", () => {
  assert.equal(resolveFusionWeight({ MEMORY_SCORE_FUSION_WEIGHT: "50" }), 2);
  assert.equal(resolveFusionWeight({}), 0);
});
