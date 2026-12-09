// reconstructed-parent-leak.test.mjs — X1 (memory-relations R0) regression.
//
// Pins: after a connector_revoke for source A, no text of A's facts reaches
// the agent through memory_recall (brief item content, derived_from_titles)
// or memory_get — including through a reconstructed row whose content
// CONCATENATES one revoked parent and one live parent (the daemon
// aggregators' buildSummary shape). A reconstructed row built only from live
// (source B) parents still surfaces in recall and through memory_get.
// Direct excise (silent and non-silent) makes memory_get return NOT_FOUND.
//
// Synthetic fixture only (invented sources, invented sentinel tokens).
// Hermeticity: tmp root + env vars set BEFORE any dynamic import of
// memory-system modules (pattern: derivation-graph-recall-pathway.test.mjs).
//
// X1 wave-2 repair cases:
//   L6 — loadOrRebuildDerivationGraph forced to throw (child process with
//        node:test module mocks): the revoked source still never surfaces,
//        the mixed reconstructed row is dropped, the degrade reason is
//        reported, recall does not throw, the all-live row still surfaces.
//   L7 — memory_get branch (c) in isolation: a reconstructed row whose
//        orphaned parent sits at the walk's depth cap, so the row itself is
//        NOT in _buildOrphanedSet's orphanedSet; only the ANY-parent gate
//        (_computeDerivationGateStatus) can return NOT_FOUND.
//   L8 — recall/get agreement on a non-reconstructed walk descendant: get
//        returns it, recall surfaces it dampened (derivation_status < 1).
//   L9 — B2R (X1 residual): _scanLedger AND loadDerivationExciseSet (which
//        shares it) throw for recall.js while the transitive orphan map is
//        already cached in hard-gates (warmed before the mock takes effect).
//        Stated behaviour: recall does not throw; populator.degraded is true
//        with excise_scan_failed; every direct target the cached map knows
//        (revoked source A, non-silent direct excise) is dropped, and the
//        mixed reconstructed row is dropped through the map's seeds feeding
//        the walk. Silent / retain targets are not seeds in the map, so they
//        may surface — only ever with degraded=true. When no source exists
//        recall reports excise_sources_unavailable (asserted on the pure
//        _orphanMapSeeds helper: a non-Map is "no source").
//
// Run: node --test test/synthesis/reconstructed-parent-leak.test.mjs

import { test as nodeTest, mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// L6 child mode: this same file re-executed with --experimental-test-module-
// mocks and X1_LEAK_GRAPH_THROW_CHILD=1. It builds its own hermetic root and
// fixture, runs one recall with the derivation-graph loader throwing, prints
// the envelope on a marker line and registers no tests.
const IS_GRAPH_THROW_CHILD = process.env.X1_LEAK_GRAPH_THROW_CHILD === "1";
const IS_SCAN_THROW_CHILD = process.env.X1_LEAK_SCAN_THROW_CHILD === "1";
const IS_CHILD = IS_GRAPH_THROW_CHILD || IS_SCAN_THROW_CHILD;
const CHILD_MARKER = "X1_LEAK_CHILD_RESULT ";
const test = IS_CHILD ? () => {} : nodeTest;

const TMP_ROOT = mkdtempSync(join(tmpdir(), "memsys-x1-parent-leak-"));
const HERMETIC_ROOT = join(TMP_ROOT, "memory-system");
const POLICY_DIR = join(HERMETIC_ROOT, "policy");
const STORAGE_DIR = join(HERMETIC_ROOT, "storage");
const LEDGERS_DIR = join(HERMETIC_ROOT, "ledgers");
const INDICES_DIR = join(HERMETIC_ROOT, "indices");
for (const d of [HERMETIC_ROOT, POLICY_DIR, STORAGE_DIR, LEDGERS_DIR, INDICES_DIR]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}
process.env.MEMORY_ROOT = HERMETIC_ROOT;
process.env.POLICY_BASE_DIR = POLICY_DIR;
process.env.STORAGE_BASE_DIR = STORAGE_DIR;
process.env.LEDGERS_BASE_DIR = LEDGERS_DIR;
process.env.TELEMETRY_BASE_DIR = join(HERMETIC_ROOT, "telemetry");
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
// Layer-3 OFF override (a `delete` would fall through to the CAPS default and
// reach the live rerank daemon).
process.env.LOCAL_RERANKER_ENABLED = "0";

process.on("exit", () => {
  try {
    rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

if (IS_GRAPH_THROW_CHILD) {
  // Re-export the real derivation-graph module except the loader, which
  // throws — every _buildOrphanedSet call then takes the graph-failed path.
  const dgUrl = new URL("../../lib/synthesis/derivation-graph.js", import.meta.url).href;
  const realDg = await import(dgUrl);
  mock.module(dgUrl, {
    namedExports: {
      ...realDg,
      loadOrRebuildDerivationGraph: async () => {
        throw new Error("x1-leak-test: forced derivation-graph load failure");
      },
    },
  });
}

// L9 child: real hard-gates for everything except the two scan entry points
// recall.js imports. hard-gates' own internal calls keep the real scan, which
// is how the transitive orphan map was cached before the failure. The flag
// arms the throw only after the fixture is seeded and the map warmed.
const scanThrow = { armed: false };
if (IS_SCAN_THROW_CHILD) {
  const hgUrl = new URL("../../lib/recall/hard-gates.js", import.meta.url).href;
  const realHg = await import(hgUrl);
  mock.module(hgUrl, {
    namedExports: {
      ...realHg,
      _scanLedger: (...a) => {
        if (scanThrow.armed) throw new Error("x1-leak-test: forced ledger scan failure");
        return realHg._scanLedger(...a);
      },
      loadDerivationExciseSet: async (...a) => {
        if (scanThrow.armed) throw new Error("x1-leak-test: forced ledger scan failure");
        return realHg.loadDerivationExciseSet(...a);
      },
    },
  });
}

const recallMod = await import("../../lib/tools/recall.js");
const getMod = await import("../../lib/tools/get.js");
const hardGatesMod = await import("../../lib/recall/hard-gates.js");
const indexCacheMod = await import("../../lib/recall/index-cache.js");
const cfgMod = await import("../../lib/config.js");
const { Bm25Index } = await import("../../lib/recall/bm25-index.js");
const { HnswIndex } = await import("../../lib/recall/hnsw-index.js");
const { CAPS } = await import("../../lib/validation.js");
const { ERROR_CODES } = await import("../../lib/error-codes.js");

const { _resetTransitiveOrphanCaches } = hardGatesMod;
const { _resetCaches: _resetIndexCaches, saveIndices } = indexCacheMod;
const { memoryLedgerPath, recallLedgerPath } = cfgMod;

// ---------------------------------------------------------------------------
// Fixture. Every row shares the query terms "quarry lantern" so BM25 pulls
// all of them into the candidate pool; only forgetting can keep them out.
// ---------------------------------------------------------------------------
const TS = "2026-06-18T00:00:00Z";
const SRC_A = "alphachat-fixture";
const SRC_B = "betamail-fixture";
const A_SENTINEL = "zqxalphasentinel";
const B_ONLY_SENTINEL = "kvwbetaonlysentinel";
const FEATURES = () => ({
  entities: [],
  embedding_model_version: CAPS.ACTIVE_EMBED_MODEL_VERSION,
});

function fact(id, source, content) {
  return {
    id,
    kind: "fact",
    ts: TS,
    created_at: TS,
    source,
    content,
    source_refs: [{ source, source_msg_id: `msg:${id}`, consent_basis: "first_party" }],
    derived_from: [],
    features: FEATURES(),
  };
}

function reconstructed(id, parents) {
  return {
    id,
    kind: "reconstructed",
    ts: TS,
    created_at: TS,
    // aggregator buildSummary shape: parent contents joined by "\n"
    content: parents.map((p) => p.content).join("\n"),
    derived_from: parents.map((p) => p.id),
    source_refs: parents.map((p) => ({ event_id: p.id, consent_basis: "first_party", role: "parent" })),
    features: FEATURES(),
  };
}

const fA = fact("f_a_alpha", SRC_A, `quarry lantern ${A_SENTINEL} meeting notes from the alpha channel`);
const fB = fact("f_b_beta", SRC_B, "quarry lantern beta mail about the workshop schedule");
const fB2 = fact("f_b_beta2", SRC_B, `quarry lantern ${B_ONLY_SENTINEL} beta follow up on the schedule`);
const rMixed = reconstructed("r_mixed_ab", [fA, fB]);
const rBOnly = reconstructed("r_b_only", [fB, fB2]);
const fExcised = fact("f_direct_excised", SRC_B, "quarry lantern directly excised beta note");
const fSilent = fact("f_silent_excised", SRC_B, "quarry lantern silently excised beta note");

// L7 / L8 chain (distinct query terms "cobalt harbor" so L1/L2 pools are
// unaffected). P is directly excised (non-silent, drop). Walk edges in the
// derivation graph come from fact source_refs[].corroboration_event_id
// (derivation-graph.js applyRow); derived_from on the facts drives the
// hard-gates transitive-orphan dampener. Depths from P: F1=1, F2=2, F3=3
// (= PROPAGATION_DEPTH_MAX), R7=4 — the walk never reaches R7, but R7's
// parent F3 is in the orphaned set.
function chainFact(id, parentId, content) {
  return {
    ...fact(id, SRC_B, content),
    derived_from: [parentId],
    source_refs: [
      { source: SRC_B, source_msg_id: `msg:${id}`, consent_basis: "first_party", corroboration_event_id: parentId },
    ],
  };
}
const P_SENTINEL = "pqvexcisedparentsentinel";
const fP = fact("f_p_excised_root", SRC_B, `cobalt harbor ${P_SENTINEL} excised root note`);
const fC1 = chainFact("f_chain_d1", fP.id, "cobalt harbor first derived dock note");
const fC2 = chainFact("f_chain_d2", fC1.id, "cobalt harbor second derived dock note");
const fC3 = chainFact("f_chain_d3", fC2.id, "cobalt harbor third derived dock note");
const r7 = reconstructed("r_chain_d4", [fC3]);

const ROWS = [
  fA,
  fB,
  fB2,
  rMixed,
  rBOnly,
  fExcised,
  fSilent,
  {
    id: "p_revoke_alpha",
    kind: "policy",
    ts: TS,
    created_at: TS,
    policy_kind: "connector_revoke",
    target_source: SRC_A,
  },
  {
    id: "p_excise_direct",
    kind: "policy",
    ts: TS,
    created_at: TS,
    policy_kind: "excise",
    targets: [fExcised.id],
    derivation_policy: "drop",
  },
  {
    id: "p_excise_silent",
    kind: "policy",
    ts: TS,
    created_at: TS,
    policy_kind: "excise",
    targets: [fSilent.id],
    silent: true,
    derivation_policy: "drop",
  },
  fP,
  fC1,
  fC2,
  fC3,
  r7,
  {
    id: "p_excise_chain_root",
    kind: "policy",
    ts: TS,
    created_at: TS,
    policy_kind: "excise",
    targets: [fP.id],
    derivation_policy: "drop",
  },
];

function seed(rows) {
  writeFileSync(memoryLedgerPath(), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", {
    mode: 0o600,
  });
  _resetTransitiveOrphanCaches();
  const bm25 = new Bm25Index();
  for (const r of rows) {
    if (r.kind === "policy") continue;
    bm25.add({ memory_id: r.id, content: r.content, kind: r.kind, ts: r.ts, entities: [] });
  }
  const hnsw = new HnswIndex({
    dims: CAPS.EMBEDDING_DIM_4096,
    embedding_model_version: CAPS.ACTIVE_EMBED_MODEL_VERSION,
  });
  saveIndices(CAPS.ACTIVE_EMBED_MODEL_VERSION, { bm25, hnsw });
  _resetIndexCaches();
}

function recallArgs(query) {
  return {
    surrounding_context: {
      recent_turns: [{ role: "user", content: query }],
      agent_role: "test-agent",
      current_query: query,
      time: "2026-06-19T12:00:00.000Z",
      ambient: null,
      recent_recall_ids: [],
    },
    conversation_id: "conv_x1_parent_leak",
    max_items: 12,
    max_chars: 4000,
  };
}

async function expectNotFound(id) {
  await assert.rejects(
    () => getMod.TOOL.handler({ id }),
    (err) => {
      assert.equal(err.code, ERROR_CODES.NOT_FOUND, `${id}: NOT_FOUND code`);
      assert.equal(err.message, `memory event ${id} not found`, `${id}: existing envelope message`);
      return true;
    },
  );
}

seed(ROWS);

function assertNoSentinelInBrief(memories, sentinel) {
  for (const m of memories) {
    assert.ok(!String(m.content).includes(sentinel), `${m.id}: content carries no forgotten text`);
    assert.ok(!String(m.title ?? "").includes(sentinel), `${m.id}: title carries no forgotten text`);
    for (const t of m.derived_from_titles || []) {
      assert.ok(!String(t.title).includes(sentinel), `${m.id}: derived_from_titles carry no forgotten text`);
    }
    assert.ok(!JSON.stringify(m).includes(sentinel), `${m.id}: no field carries forgotten text`);
  }
}

if (IS_GRAPH_THROW_CHILD) {
  let out;
  try {
    const result = await recallMod.TOOL.handler(recallArgs(`quarry lantern ${A_SENTINEL} ${B_ONLY_SENTINEL} schedule`));
    out = { threw: false, result };
  } catch (err) {
    out = { threw: true, message: String(err && err.message ? err.message : err) };
  }
  process.stdout.write(CHILD_MARKER + JSON.stringify(out) + "\n");
}

if (IS_SCAN_THROW_CHILD) {
  let out;
  try {
    // Warm hard-gates' orphan-map result cache with the real scan.
    const warm = await hardGatesMod.loadTransitiveOrphanMap();
    const cachedSeeds = [...warm].filter(([, v]) => v.distance_to_nearest_excised === 0).map(([k]) => k);
    scanThrow.armed = true;
    let scanThrows = false;
    try {
      recallMod._loadExcisedTargetSet(memoryLedgerPath());
    } catch {
      scanThrows = true;
    }
    const result = await recallMod.TOOL.handler(recallArgs(`quarry lantern ${A_SENTINEL} ${B_ONLY_SENTINEL} schedule`));
    out = { threw: false, result, cachedSeeds, scanThrows };
  } catch (err) {
    out = { threw: true, message: String(err && err.message ? err.message : err) };
  }
  process.stdout.write(CHILD_MARKER + JSON.stringify(out) + "\n");
}

function runChild(envKey) {
  const child = spawnSync(
    process.execPath,
    ["--experimental-test-module-mocks", "--no-warnings", fileURLToPath(import.meta.url)],
    {
      env: { ...process.env, [envKey]: "1" },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  assert.equal(child.status, 0, `child exited ${child.status}: ${String(child.stderr).slice(-2000)}`);
  const line = String(child.stdout)
    .split("\n")
    .find((l) => l.startsWith(CHILD_MARKER));
  assert.ok(line != null, `child printed its result marker; stderr: ${String(child.stderr).slice(-2000)}`);
  return { out: JSON.parse(line.slice(CHILD_MARKER.length)), stderr: String(child.stderr) };
}

test("L1: revoked source text never appears in any recall brief item", async () => {
  for (const query of ["quarry lantern", `quarry lantern ${A_SENTINEL}`, "alpha channel meeting notes"]) {
    const result = await recallMod.TOOL.handler(recallArgs(query));
    assert.equal(result.ok, true, "recall ok");
    const memories = result.data.memories;
    assert.ok(Array.isArray(memories), "memories[] array");
    for (const m of memories) {
      assert.ok(!String(m.content).includes(A_SENTINEL), `${m.id}: content carries no revoked text`);
      for (const t of m.derived_from_titles || []) {
        assert.ok(!String(t.title).includes(A_SENTINEL), `${m.id}: derived_from_titles carry no revoked text`);
      }
      assert.ok(!JSON.stringify(m).includes(A_SENTINEL), `${m.id}: no field carries revoked text`);
    }
    const ids = memories.map((m) => m.id);
    assert.ok(!ids.includes(fA.id), "revoked fact not surfaced");
    assert.ok(!ids.includes(rMixed.id), "mixed reconstructed (one revoked parent) not surfaced");
    assert.ok(!ids.includes(fExcised.id), "directly excised fact not surfaced");
  }
});

test("L2: reconstructed row with only live parents still surfaces in recall", async () => {
  const result = await recallMod.TOOL.handler(recallArgs(`quarry lantern ${B_ONLY_SENTINEL} schedule`));
  assert.equal(result.ok, true);
  const surfaced = result.data.memories.find((m) => m.id === rBOnly.id);
  assert.ok(surfaced != null, "all-live reconstructed row surfaces");
  assert.deepEqual(surfaced.derived_from, [fB.id, fB2.id]);
  assert.equal(surfaced.derived_from_titles.length, 2, "both live parent titles present");
});

test("L3: memory_get returns NOT_FOUND for the revoked fact and the mixed reconstructed row", async () => {
  await expectNotFound(fA.id);
  await expectNotFound(rMixed.id);
});

test("L4: memory_get returns NOT_FOUND for direct excise, silent and non-silent", async () => {
  await expectNotFound(fExcised.id);
  await expectNotFound(fSilent.id);
});

test("L5: memory_get returns live rows unchanged, incl. the all-live reconstructed row", async () => {
  const env = await getMod.TOOL.handler({ id: rBOnly.id });
  assert.equal(env.ok, true);
  assert.equal(env.data.id, rBOnly.id);
  assert.equal(env.data.kind, "reconstructed");
  assert.equal(env.data.content, rBOnly.content, "content returned unchanged");
  assert.deepEqual(env.data.derived_from, [fB.id, fB2.id]);
  assert.ok(!JSON.stringify(env.data).includes(A_SENTINEL));

  const envB = await getMod.TOOL.handler({ id: fB.id });
  assert.equal(envB.ok, true);
  assert.equal(envB.data.content, fB.content, "live fact returned unchanged");
  assert.ok(!JSON.stringify(envB.data).includes(A_SENTINEL), "live parent carries no revoked text");
});

test("L6: forced derivation-graph load failure still drops revoked text and the mixed row", () => {
  const child = spawnSync(
    process.execPath,
    ["--experimental-test-module-mocks", "--no-warnings", fileURLToPath(import.meta.url)],
    {
      env: { ...process.env, X1_LEAK_GRAPH_THROW_CHILD: "1" },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  assert.equal(child.status, 0, `child exited ${child.status}: ${String(child.stderr).slice(-2000)}`);
  const line = String(child.stdout)
    .split("\n")
    .find((l) => l.startsWith(CHILD_MARKER));
  assert.ok(line != null, `child printed its result marker; stderr: ${String(child.stderr).slice(-2000)}`);
  const out = JSON.parse(line.slice(CHILD_MARKER.length));
  assert.equal(out.threw, false, `recall must not throw on a graph-load failure: ${out.message}`);
  const result = out.result;
  assert.equal(result.ok, true, "recall ok");
  assert.ok(
    result.data.populator.degraded_reasons.includes("derivation_graph_load_failed"),
    "derivation_graph_load_failed reported",
  );
  assert.ok(
    !result.data.populator.degraded_reasons.includes("excise_scan_failed"),
    "excise scan itself did not fail",
  );
  assert.ok(String(child.stderr).includes("derivation-graph load failed"), "graph failure path taken");
  const memories = result.data.memories;
  assertNoSentinelInBrief(memories, A_SENTINEL);
  assert.ok(!JSON.stringify(result).includes(A_SENTINEL), "no revoked text anywhere in the envelope");
  const ids = memories.map((m) => m.id);
  assert.ok(!ids.includes(fA.id), "revoked fact not surfaced");
  assert.ok(!ids.includes(rMixed.id), "mixed reconstructed (one revoked parent) not surfaced");
  assert.ok(!ids.includes(fExcised.id), "directly excised fact not surfaced");
  assert.ok(ids.includes(rBOnly.id), "all-live reconstructed row still surfaces");
});

test("L7: memory_get NOT_FOUND via the ANY-parent gate alone (parent at depth cap, row unreached)", async () => {
  const { orphanedSet } = await recallMod._buildOrphanedSet({ ledgerPath: memoryLedgerPath() });
  const excisedTargets = recallMod._loadExcisedTargetSet(memoryLedgerPath());
  assert.ok(orphanedSet.has(fC3.id), "depth-3 parent is in the orphaned set");
  assert.ok(!orphanedSet.has(r7.id), "the walk does not reach the depth-4 reconstructed row");
  assert.ok(!excisedTargets.has(r7.id), "not a direct excise target (branch b cannot fire)");
  assert.equal(recallMod._computeDerivationGateStatus(r7, orphanedSet), 0.0, "ANY-parent gate zeroes it");
  await expectNotFound(r7.id);
  // And recall drops it the same way.
  const result = await recallMod.TOOL.handler(recallArgs("cobalt harbor third derived dock note"));
  assert.equal(result.ok, true);
  assert.ok(!result.data.memories.some((m) => m.id === r7.id), "recall drops the gated row too");
  assertNoSentinelInBrief(result.data.memories, P_SENTINEL);
});

test("L8: recall and get agree on a non-reconstructed walk descendant (kept, dampened)", async () => {
  const { orphanedSet } = await recallMod._buildOrphanedSet({ ledgerPath: memoryLedgerPath() });
  assert.ok(orphanedSet.has(fC1.id), "fact is a walk descendant of the excised root");

  const env = await getMod.TOOL.handler({ id: fC1.id });
  assert.equal(env.ok, true, "memory_get returns the walk-descendant fact");
  assert.equal(env.data.id, fC1.id);
  assert.equal(env.data.content, fC1.content, "content returned unchanged");

  const result = await recallMod.TOOL.handler(recallArgs("cobalt harbor first derived dock note"));
  assert.equal(result.ok, true);
  assert.ok(result.data.memories.some((m) => m.id === fC1.id), "recall surfaces the same fact");
  assert.ok(!result.data.memories.some((m) => m.id === fP.id), "the excised root itself never surfaces");
  assert.ok(existsSync(recallLedgerPath()), "recall event written");
  const events = readFileSync(recallLedgerPath(), "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
  const ev = events.find((e) => e.recall_id === result.data.recall_id) ?? events[events.length - 1];
  const surfacedRow = ev.surfaced.find((s) => s.memory_id === fC1.id);
  assert.ok(surfacedRow != null, "surfaced row recorded");
  const ds = surfacedRow.feature_breakdown.derivation_status;
  assert.ok(typeof ds === "number" && ds < 1 && ds > 0, `dampened, not dropped: derivation_status=${ds}`);
});

test("L9: _scanLedger throws while the orphan map is cached: degraded, cached direct targets dropped", () => {
  const { out, stderr } = runChild("X1_LEAK_SCAN_THROW_CHILD");
  assert.equal(out.threw, false, `recall must not throw on a ledger-scan failure: ${out.message}`);
  assert.equal(out.scanThrows, true, "premise: the excise scan really throws in the child");
  // Premise: the cached map knows the revoked fact and the direct excise target.
  assert.ok(out.cachedSeeds.includes(fA.id), "cached map seeds the revoked fact");
  assert.ok(out.cachedSeeds.includes(fExcised.id), "cached map seeds the direct excise target");
  assert.ok(!out.cachedSeeds.includes(fSilent.id), "silent targets are not seeds (stated limit)");
  const result = out.result;
  assert.equal(result.ok, true, "recall ok");
  const pop = result.data.populator;
  assert.equal(pop.degraded, true, "recall reports degraded");
  assert.ok(pop.degraded_reasons.includes("excise_scan_failed"), "excise_scan_failed reported");
  assert.ok(!pop.degraded_reasons.includes("excise_sources_unavailable"), "a source (the cached map) existed");
  assert.ok(stderr.includes("excise scan failed"), "scan-failure path taken");
  const ids = result.data.memories.map((m) => m.id);
  assert.ok(!ids.includes(fA.id), "revoked fact dropped via the cached map");
  assert.ok(!ids.includes(fExcised.id), "direct excise target dropped via the cached map");
  assert.ok(!ids.includes(rMixed.id), "mixed reconstructed row dropped (map seeds feed the walk)");
  assertNoSentinelInBrief(result.data.memories, A_SENTINEL);
  assert.ok(ids.includes(rBOnly.id), "all-live reconstructed row still surfaces");
});

test("L9b: no excise source at all is reported, never silent (_orphanMapSeeds contract)", () => {
  assert.equal(recallMod._orphanMapSeeds(null), null, "no map -> no source");
  assert.equal(recallMod._orphanMapSeeds(undefined), null);
  const seeds = recallMod._orphanMapSeeds(
    new Map([
      ["s1", { distance_to_nearest_excised: 0, transitive_orphan: true }],
      ["d1", { distance_to_nearest_excised: 1, transitive_orphan: true }],
    ]),
  );
  assert.deepEqual([...seeds], ["s1"], "only distance-0 entries are direct targets");
  assert.equal(recallMod._orphanMapSeeds(new Map()).size, 0, "an empty map is a source with no targets");
});
