// recall-replay-harness.test.mjs — E1 (memory-relations R8).
//
// Hermetic suite for mcp/scripts/run-recall-replay.mjs + mcp/lib/recall/
// replay-overlay.js. Builds a SYNTHETIC live root in a temp dir (6-row memory
// ledger, tiny goldset, fake entity-index cache, pre-existing recall log /
// damping log / recall-context sidecar), runs the harness with two variants
// through a stub handler (the real handler needs indices), and asserts:
//   - metrics equal hand-computed values on the 6-row fixture;
//   - every byte and mtime of the synthetic live root is unchanged;
//   - the handler's recall-log / damping-log / recall-context writes landed in
//     the overlay (kept with --keep-overlay so they can be inspected);
//   - each variant ran in its own child pid, and the harness set only the
//     overlay base dirs + the variant map;
//   - a write aimed outside the overlay is refused and fails the run (exit 3);
//   - goldset parsing matches run-contextual-eval.mjs (meta skipped, chunk ids
//     rolled up by baseFactId); ranking/heldout sets report replayable:false.
//
// No live data, no network (the embed URL points at a closed port), no
// queryd (--queryd off). All fixture values are invented.
//
// Run: node test/recall/recall-replay-harness.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  baseFactId,
  loadContextualGoldset,
  loadHeldOutLabels,
  loadRankingGoldset,
} from "../../lib/recall/replay-overlay.js";
import { extractEntities } from "../../lib/synthesis/entity-extractor.js";
import { entityMatchKey } from "../../lib/recall/multi-feature-score.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP = resolve(HERE, "..", "..");
const SCRIPT = join(MCP, "scripts", "run-recall-replay.mjs");

// ---------------------------------------------------------------------------
// Fixture.
// ---------------------------------------------------------------------------

const ROWS = [
  { id: "m1", ents: ["topic:telegram:alpha", "topic:telegram:hubtopic"], tk: { chat_id: "c1" }, conv: "conv-a", parties: ["user", "Ola Testperson"] },
  { id: "m2", ents: ["topic:mail:hubtopic"], tk: { chat_id: "c2" }, conv: "conv-b", parties: ["user"] },
  { id: "m3", ents: ["topic:telegram:alpha", "topic:mail:gamma"], tk: { chat_id: "c1" }, conv: null, parties: ["user"] },
  { id: "m4", ents: ["topic:telegram:beta"], tk: {}, conv: "conv-c", parties: ["user", "Ola Testperson"] },
  { id: "m5", ents: ["topic:telegram:beta", "topic:mail:gamma"], tk: {}, conv: "conv-c", parties: ["Ola Testperson"] },
  { id: "m6", ents: [], tk: {}, conv: null, parties: [] },
];

const Q1 = "status of #alpha and #hubtopic";
const Q2 = "notes on #beta";
const Q3 = "an unrelated question";

// Stub behaviour per query: surfaced order, per-item entity_overlap_jaccard,
// populator.entities_count.
const PLAN = {
  [Q1]: { order: ["m2", "m1", "m3"], alt: ["m1", "m2", "m3"], j: { m2: 0.5, m1: 1.0, m3: 0.25 }, ents: 2 },
  [Q2]: { order: ["m4", "m5"], alt: ["m4", "m5"], j: { m4: 0.5, m5: 0 }, ents: 1 },
  [Q3]: { order: ["m1", "m2"], alt: ["m1", "m2"], j: { m1: 0, m2: 0 }, ents: 0 },
};

function buildLiveRoot(root) {
  for (const d of ["ledgers", "policy", "storage", "telemetry", "connectors/demo", "indices"]) {
    mkdirSync(join(root, d), { recursive: true });
  }
  const mem = ROWS.map((r) => JSON.stringify({
    id: r.id,
    kind: "fact",
    ts: "2026-01-02T03:04:05.000Z",
    content: `synthetic fact ${r.id}`,
    parties: r.parties,
    provenance: { conversation_id: r.conv },
    features: {
      entities: r.ents.map((c) => ({ kind: "topic", canonical_id: c })),
      thread_keys: r.tk,
    },
  })).join("\n") + "\n";
  writeFileSync(join(root, "ledgers", "memory.jsonl"), mem);
  writeFileSync(join(root, "ledgers", "recall.jsonl"), JSON.stringify({ id: "rec_pre", kind: "recall" }) + "\n");
  const gold = [
    JSON.stringify({ kind: "contextual_eval_goldset_meta", built_at: "2026-05-01T00:00:00.000Z" }),
    JSON.stringify({ id: "g1", query: Q1, golden_fact_id: "m1" }),
    JSON.stringify({ id: "g2", query: Q2, golden_fact_id: "m4#2" }),
    JSON.stringify({ id: "gx", query: "missing golden" }),
    "not json",
    JSON.stringify({ id: "g3", query: Q3, golden_fact_id: "m6" }),
  ].join("\n") + "\n";
  writeFileSync(join(root, "ledgers", "contextual-eval-goldset.jsonl"), gold);
  writeFileSync(join(root, "ledgers", "ranking-eval-goldset.jsonl"), [
    JSON.stringify({ kind: "ranking_eval_goldset_meta" }),
    JSON.stringify({ id: "l1", kind: "held_out_label", derived_from: ["rec_x"], payload: { expected_ids: ["m1", "m2"], forbidden_ids: [], abstain: false } }),
  ].join("\n") + "\n");
  writeFileSync(join(root, "ledgers", "held-out-labels.jsonl"),
    JSON.stringify({ id: "l2", kind: "held_out_label", derived_from: ["rec_y"], payload: { expected_ids: ["m3"], forbidden_ids: ["m6"], abstain: false } }) + "\n");
  const hub = [];
  for (let i = 0; i < 1500; i++) hub.push(`h${i}`);
  writeFileSync(join(root, "storage", "entity-index.cache.json"), JSON.stringify({
    schema_version: "v1",
    ledger_mtime_ms: 0,
    built_at: "2026-01-01T00:00:00.000Z",
    entries: {
      "topic:telegram:hubtopic": hub,
      "topic:telegram:alpha": ["m1", "m3", "a1", "a2"],
      "topic:mail:alpha": ["a3"],
      "topic:telegram:beta": ["m4", "m5", "b1"],
      "topic:mail:gamma": ["m3"],
    },
  }));
  writeFileSync(join(root, "storage", "derivation-graph.cache.json"), "{}");
  writeFileSync(join(root, "policy", "damping-log.jsonl"), JSON.stringify({ seed: true }) + "\n");
  writeFileSync(join(root, "policy", "recall-context.json"), JSON.stringify({ prior: "seed" }));
  writeFileSync(join(root, "telemetry", "telemetry.ndjson"), "");
  writeFileSync(join(root, "connectors", "demo", "state.json"), "{}");
}

function stubSource() {
  const recallLog = pathToFileURL(join(MCP, "lib", "recall-log.js")).href;
  const config = pathToFileURL(join(MCP, "lib", "config.js")).href;
  return `
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendRecallEvent } from ${JSON.stringify(recallLog)};
import { POLICY_DIR, MEMORY_ROOT, STORAGE_DIR } from ${JSON.stringify(config)};
const PLAN = ${JSON.stringify(PLAN)};
const ROWS = ${JSON.stringify(Object.fromEntries(ROWS.map((r) => [r.id, r])))};
let n = 0;
export async function executeTool(name, args) {
  if (name !== "memory_recall") throw new Error("unexpected tool " + name);
  const mode = process.env.REPLAY_STUB_ORDER || "base";
  const q = args.surrounding_context.current_query;
  const p = PLAN[q];
  const ids = mode === "alt" ? p.alt : p.order;
  const recallId = "rec_stub_" + (n++);
  appendRecallEvent({ id: recallId, kind: "recall", query: { surrounding_context_hash: "h" },
    surfaced: ids.map((id, i) => ({ memory_id: id, position: i, feature_breakdown: { entity_overlap_jaccard: p.j[id] } })) });
  appendFileSync(join(POLICY_DIR, "damping-log.jsonl"), JSON.stringify({ recall_id: recallId }) + "\\n");
  writeFileSync(join(POLICY_DIR, "recall-context.json.tmp"), JSON.stringify({ prior_recall_id: recallId }));
  renameSync(join(POLICY_DIR, "recall-context.json.tmp"), join(POLICY_DIR, "recall-context.json"));
  writeFileSync(join(STORAGE_DIR, "stub-touch.json"), JSON.stringify({ recall_id: recallId }));
  if (mode === "evil") {
    try { writeFileSync(join(MEMORY_ROOT, "ledgers", "escaped.txt"), "x"); } catch { /* swallowed, like the real best-effort writers */ }
  }
  return { ok: true, data: {
    recall_id: recallId,
    memories: ids.map((id) => ({ id, provenance: { conversation_id: ROWS[id].conv, parties: ROWS[id].parties } })),
    density_flag: null,
    degraded_recall: mode === "alt" && q === ${JSON.stringify(Q3)},
    degraded_recall_layer3: false,
    populator: { entities_count: p.ents, degraded: false },
  } };
}
`;
}

function fingerprint(root) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        out[p] = `dir:${statSync(p).mtimeMs}`;
        walk(p);
      } else {
        const s = statSync(p);
        out[p] = `${s.size}:${s.mtimeMs}:${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
      }
    }
  };
  walk(root);
  return out;
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rrh-"));
  const live = join(base, "live");
  const work = join(base, "work");
  mkdirSync(live);
  mkdirSync(work);
  buildLiveRoot(live);
  const stub = join(work, "stub-handler.mjs");
  writeFileSync(stub, stubSource());
  const claude = join(work, "claude.json");
  writeFileSync(claude, JSON.stringify({
    mcpServers: { memory: { command: "node", args: ["x"], env: {
      MEMORY_ROOT: "/nonexistent/should-be-ignored",
      LOCAL_EMBED_URL: "http://127.0.0.1:9",
      LOCAL_RERANKER_ENABLED: "0",
    } } },
  }));
  return { base, live, work, stub, claude };
}

function run(fx, extra, env = process.env) {
  return spawnSync(process.execPath, [
    SCRIPT,
    "--live-root", fx.live,
    "--claude-config", fx.claude,
    "--tmp-root", fx.work,
    "--queryd", "off",
    "--handler-module", fx.stub,
    "--time", "2026-05-01T00:00:00.000Z",
    ...extra,
  ], { encoding: "utf8", timeout: 120000, env });
}

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-3, `${a} !~ ${b}`);

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

test("fixture premise: the extractor yields the hashtag topics the hand computation assumes", () => {
  const keys = (t) => new Set(extractEntities(t, { source: "chat-claude-code" }).entities.map((e) => entityMatchKey(e.canonical_id)));
  assert.deepEqual([...keys(Q1)].sort(), ["topic:alpha", "topic:hubtopic"]);
  assert.deepEqual([...keys(Q2)], ["topic:beta"]);
  assert.equal(keys(Q3).size, 0);
});

test("goldset loaders match run-contextual-eval.mjs semantics", () => {
  const fx = setup();
  try {
    const { rows, meta } = loadContextualGoldset(join(fx.live, "ledgers", "contextual-eval-goldset.jsonl"));
    assert.equal(meta.kind, "contextual_eval_goldset_meta");
    assert.deepEqual(rows.map((r) => r.id), ["g1", "g2", "g3"]);
    assert.equal(baseFactId("m4#2"), "m4");
    assert.equal(baseFactId("m4"), "m4");
    assert.equal(baseFactId(7), 7);
    const rk = loadRankingGoldset(join(fx.live, "ledgers", "ranking-eval-goldset.jsonl"));
    assert.equal(rk.replayable, false);
    assert.deepEqual(rk.rows[0], { id: "l1", recall_id: "rec_x", expected_ids: ["m1", "m2"], forbidden_ids: [], abstain: false });
    const ho = loadHeldOutLabels(join(fx.live, "ledgers", "held-out-labels.jsonl"));
    assert.equal(ho.rows.length, 1);
    assert.equal(ho.replayable, false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("two variants: hand-computed metrics, separate pids, overlay-only writes, live root byte-unchanged", () => {
  const fx = setup();
  try {
    const before = fingerprint(fx.live);
    const out = join(fx.work, "out.json");
    const r = run(fx, ["--set", "contextual", "--variant", "baseline", "--variant", "alt:REPLAY_STUB_ORDER=alt", "--keep-overlay", "--detail", "--out", out]);
    assert.equal(r.status, 0, r.stderr);
    const res = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(fingerprint(fx.live), before, "synthetic live root changed");

    assert.equal(res.rows_available, 3);
    assert.equal(res.baseline_env_source, "user-scope mcpServers.memory");
    assert.deepEqual(res.baseline_env_keys, ["LOCAL_EMBED_URL", "LOCAL_RERANKER_ENABLED"]);
    const [b, a] = res.variants;
    assert.equal(b.name, "baseline");
    assert.equal(a.name, "alt");
    for (const v of [b, a]) {
      assert.equal(v.handler, "stub");
      assert.equal(v.guard.violations, 0);
      assert.equal(v.embed_server_up, false);
      assert.equal(v.df_cache_present, true);
      assert.equal(v.queryd.mode_requested, "off");
      assert.equal(v.queryd.deviation_from_production, true);
      assert.equal(v.queryd.resolved, "in-process");
      assert.equal(v.n, 3);
      for (const k of ["latency_p50", "latency_p95"]) assert.ok(Number.isFinite(v[k]) && v[k] >= 0);
    }
    assert.notEqual(b.pid, a.pid);
    assert.ok(b.pid !== process.pid && a.pid !== process.pid);
    const overlayKeys = ["CONNECTORS_BASE_DIR", "LEDGERS_BASE_DIR", "MEMORY_ROOT", "POLICY_BASE_DIR", "STORAGE_BASE_DIR", "TELEMETRY_BASE_DIR"];
    assert.deepEqual(b.env_keys_set, [...overlayKeys, "LOCAL_EMBED_URL", "LOCAL_RERANKER_ENABLED"].sort());
    assert.deepEqual(a.env_keys_set, [...overlayKeys, "LOCAL_EMBED_URL", "LOCAL_RERANKER_ENABLED", "REPLAY_STUB_ORDER"].sort());
    assert.deepEqual(a.variant_delta_keys, ["REPLAY_STUB_ORDER"]);

    // Hand-computed (see fixture comments in PLAN / ROWS).
    close(b.query_entity_rate, 2 / 3);
    close(b.entity_overlap_nonzero_rate, 4 / 7);
    close(b.hub_share, 1.0 / 2.25);
    close(b.linked_pair_rate, 2 / 5);
    assert.deepEqual(b.counts.linked_pairs_by_kind, { entity: 2, thread: 1, conversation: 1, party: 1 });
    close(b.recall_at_12, 2 / 3);
    close(b.mrr, (1 / 2 + 1 + 0) / 3);
    assert.equal(b.degraded_rate, 0);
    assert.equal(b.counts.rows_missing, 0);

    // M1 strata: baseline has no degraded query -> clean == all; latency
    // excludes the cold first query.
    for (const k of ["all", "clean"]) {
      assert.equal(b.strata[k].n, 3);
      assert.equal(b.strata[k].golden_hits, 2);
      close(b.strata[k].recall_at_12, 2 / 3);
      close(b.strata[k].mrr, (1 / 2 + 1 + 0) / 3);
      assert.equal(b.strata[k].latency_n, 2);
      assert.ok(Number.isFinite(b.strata[k].latency_first_ms));
    }
    // alt degrades Q3 (index 2) -> clean drops it.
    assert.equal(a.strata.all.n, 3);
    assert.equal(a.strata.clean.n, 2);
    close(a.strata.clean.recall_at_12, 1);
    close(a.strata.clean.mrr, 1);
    assert.equal(a.strata.clean.latency_n, 1);
    // Top-level E1 keys unchanged alongside the strata.
    for (const k of ["recall_at_12", "mrr", "latency_p50", "latency_p95", "latency_mean_ms", "latency_first_ms", "degraded_rate"]) {
      assert.ok(Object.prototype.hasOwnProperty.call(b, k), k);
    }
    // Per-query embedder probe: the embed URL is a closed port, so every
    // query sees a refusal; one run of 3 starting at query 0.
    for (const v of [b, a]) {
      assert.equal(v.embedder.status_counts.embed_up, 0);
      assert.equal(v.embedder.status_counts.ECONNREFUSED + v.embedder.status_counts.embed_error, 3);
      assert.equal(v.embedder.status_counts.unprobed, 0);
    }
    if (b.embedder.status_counts.ECONNREFUSED === 3) {
      assert.equal(b.embedder.max_consecutive_refusal_run, 3);
      assert.equal(b.embedder.refusal_runs, 1);
      assert.equal(b.embedder.first_refusal_query_index, 0);
    }
    assert.ok(["ECONNREFUSED", "embed_error"].includes(b.detail[0].embed_status));
    // Ledger pin: the synthetic live ledger size at overlay build.
    const ledgerBytes = statSync(join(fx.live, "ledgers", "memory.jsonl")).size;
    assert.equal(b.ledger_bytes_pinned, ledgerBytes);
    assert.equal(b.ledger_bytes_cloned, ledgerBytes);
    assert.match(b.ledger_clone, /point-in-time/);
    // Operator identifiers: only a count leaves the child.
    assert.ok(Number.isInteger(b.self_keys_count) && b.self_keys_count >= 0);
    assert.deepEqual(res.baseline_env_dropped_keys, ["MEMORY_ROOT"]);
    assert.equal(b.counts.unattributed_overlap_items, 0);

    close(a.mrr, (1 + 1 + 0) / 3);
    close(a.recall_at_12, 2 / 3);
    close(a.linked_pair_rate, 2 / 5);
    close(a.hub_share, 1.0 / 2.25);
    close(a.degraded_rate, 1 / 3);

    // M1 R2 paired block: alt degrades Q3, so only Q1/Q2 pair; alt ranks the
    // Q1 golden 1st vs baseline 2nd (a win), Q2 ties.
    assert.equal(res.paired.reference, "baseline");
    assert.equal(res.paired.n_queries, 3);
    assert.equal(res.paired.n_paired, 2);
    assert.equal(res.paired.per_variant.baseline.golden_hits, 2);
    close(res.paired.per_variant.baseline.recall_at_12, 1);
    close(res.paired.per_variant.baseline.mrr, 0.75);
    close(res.paired.per_variant.alt.mrr, 1);
    assert.equal(res.paired.per_variant.alt.excluded_not_clean, 1);
    assert.deepEqual(res.paired.vs_first, { alt: { wins: 1, losses: 0, ties: 1 } });
    for (const v of [b, a]) {
      assert.ok(Number.isFinite(v.loadavg_1m.start) && Number.isFinite(v.loadavg_1m.end));
    }
    // No per-query ranks outside --detail.
    assert.ok(!Object.prototype.hasOwnProperty.call(b, "pair_obs"));

    // --detail carries memory ids only; never query text.
    const text = readFileSync(out, "utf8");
    for (const q of [Q1, Q2, Q3]) assert.ok(!text.includes(q), "query text leaked into the output");
    assert.deepEqual(b.detail[0].surfaced_ids, ["m2", "m1", "m3"]);
    assert.equal(b.detail[1].golden_rank, 1);

    // The writes landed in the (kept) overlays: 3 recall rows + 3 damping rows each.
    const kept = readdirSync(fx.work).filter((d) => d.startsWith("rr-"));
    assert.equal(kept.length, 2);
    for (const d of kept) {
      const o = join(fx.work, d, "o");
      const recallRows = readFileSync(join(o, "ledgers", "recall.jsonl"), "utf8").trim().split("\n");
      assert.equal(recallRows.length, 4);
      const damp = readFileSync(join(o, "policy", "damping-log.jsonl"), "utf8").trim().split("\n");
      assert.equal(damp.length, 4);
      assert.match(readFileSync(join(o, "policy", "recall-context.json"), "utf8"), /rec_stub_2/);
      assert.equal(existsSync(join(o, "storage", "queryd")), false);
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("M1 env hardening: a fixture STORAGE_BASE_DIR (baseline config AND ambient env) loses to the overlay", () => {
  const fx = setup();
  try {
    writeFileSync(fx.claude, JSON.stringify({
      mcpServers: { memory: { command: "node", args: ["x"], env: {
        MEMORY_ROOT: "/nonexistent/should-be-ignored",
        STORAGE_BASE_DIR: join(fx.live, "storage"),
        POLICY_BASE_DIR: join(fx.live, "policy"),
        LOCAL_EMBED_URL: "http://127.0.0.1:9",
        LOCAL_RERANKER_ENABLED: "0",
      } } },
    }));
    const before = fingerprint(fx.live);
    const out = join(fx.work, "out.json");
    const env = { ...process.env, STORAGE_BASE_DIR: join(fx.live, "storage"), LEDGERS_BASE_DIR: join(fx.live, "ledgers") };
    const r = run(fx, ["--set", "contextual", "--limit", "2", "--variant", "baseline", "--keep-overlay", "--out", out], env);
    assert.equal(r.status, 0, r.stderr);
    const res = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(res.baseline_env_dropped_keys, ["MEMORY_ROOT", "POLICY_BASE_DIR", "STORAGE_BASE_DIR"]);
    assert.deepEqual(res.baseline_env_keys, ["LOCAL_EMBED_URL", "LOCAL_RERANKER_ENABLED"]);
    assert.equal(res.variants[0].guard.violations, 0);
    assert.deepEqual(fingerprint(fx.live), before, "synthetic live root changed");
    assert.equal(existsSync(join(fx.live, "storage", "stub-touch.json")), false);
    const kept = readdirSync(fx.work).filter((d) => d.startsWith("rr-"));
    assert.equal(kept.length, 1);
    assert.equal(existsSync(join(fx.work, kept[0], "o", "storage", "stub-touch.json")), true, "storage write did not land in the overlay");
    // No value of a dropped key is echoed.
    assert.ok(!readFileSync(out, "utf8").includes(join(fx.live, "storage")));
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("M1 env hardening: a non-overlay *_BASE_DIR in the child env fails the run before spawning", () => {
  const fx = setup();
  try {
    const before = fingerprint(fx.live);
    const env = { ...process.env, HOOKS_BASE_DIR: join(fx.live, "hooks") };
    const r = run(fx, ["--set", "contextual", "--limit", "1", "--variant", "baseline"], env);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /HOOKS_BASE_DIR/);
    assert.ok(!r.stderr.includes(join(fx.live, "hooks")), "value leaked");
    assert.deepEqual(fingerprint(fx.live), before);
    assert.deepEqual(readdirSync(fx.work).filter((d) => d.startsWith("rr-")), [], "overlay not cleaned up");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("M1 --out through a symlink into the live data dirs is refused (parent realpath'd)", () => {
  const fx = setup();
  try {
    const before = fingerprint(fx.live);
    const link = join(fx.work, "sneaky");
    symlinkSync(join(fx.live, "ledgers"), link);
    const r = run(fx, ["--set", "contextual", "--limit", "1", "--out", join(link, "x.json")]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /live data dirs/);
    assert.deepEqual(fingerprint(fx.live), before);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("M1 SIGTERM mid-run removes the active overlay", async () => {
  const fx = setup();
  try {
    // A stub that blocks until killed, so the signal lands mid-variant.
    const slow = join(fx.work, "slow-handler.mjs");
    writeFileSync(slow, "export async function executeTool() { await new Promise(() => setInterval(() => {}, 1000)); }\n");
    const { spawn } = await import("node:child_process");
    const p = spawn(process.execPath, [
      SCRIPT, "--live-root", fx.live, "--claude-config", fx.claude, "--tmp-root", fx.work,
      "--queryd", "off", "--handler-module", slow, "--time", "2026-05-01T00:00:00.000Z",
      "--set", "contextual", "--limit", "1",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d; });
    const deadline = Date.now() + 60000;
    while (readdirSync(fx.work).filter((d) => d.startsWith("rr-")).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    // Let the child start (overlay built, child config written).
    while (!readdirSync(fx.work).some((d) => d.startsWith("rr-") && existsSync(join(fx.work, d, "child-config.json"))) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    p.kill("SIGTERM");
    const code = await new Promise((r) => p.on("exit", (c) => r(c)));
    assert.equal(code, 143, err);
    assert.match(err, /SIGTERM/);
    assert.deepEqual(readdirSync(fx.work).filter((d) => d.startsWith("rr-")), [], "overlay left behind");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("M1 replay party rule: role markers and row-own outgoing sender never link; a genuine third party does", async () => {
  const { observeQuery, aggregate, embedderSummary } = await import(pathToFileURL(SCRIPT).href);
  const rowsById = new Map([
    ["c1", { features: {} }], ["c2", { features: {} }],
    ["t1", { source: "telegram", features: { attribution: { is_outgoing: true, sender_name: "Op Example" } } }],
    ["t2", { source: "telegram", features: { attribution: { is_outgoing: true, sender_name: "Op Example" } } }],
    // iMessage attribution sender_id is the PEER handle (salience.js), so
    // is_outgoing must not suppress it.
    ["i1", { source: "imessage", features: { attribution: { sender_id: "+15550001", is_outgoing: true, is_self: false } } }],
    ["i2", { source: "imessage", features: { attribution: { sender_id: "+15550001", is_outgoing: false, is_self: false } } }],
    ["e1", { features: {} }], ["e2", { features: {} }],
  ]);
  const env = (pairs) => ({ ok: true, data: { memories: pairs.map(([id, parties]) => ({ id, provenance: { parties } })), populator: {} } });
  const base = { logRow: null, rowsById, queryKeys: new Set(), dfOf: () => 1, matchKey: () => null, golden: "zz", latencyMs: 1 };
  const party = (pairs, selfKeys) => observeQuery({ ...base, envelope: env(pairs), selfKeys }).linked_by_kind.party;
  assert.equal(party([["c1", ["user", "assistant"]], ["c2", ["user", "assistant"]]]), 0);
  assert.equal(party([["c1", ["self"]], ["c2", ["SELF"]]]), 0);
  assert.equal(party([["t1", ["Op Example", "Peer Alpha"]], ["t2", ["Op Example", "Peer Beta"]]]), 0);
  assert.equal(party([["i1", ["user", "+15550001"]], ["i2", ["+15550001", "user"]]]), 1);
  // selfKeys as an un-normalised Array still suppresses.
  assert.equal(party([["e1", ["operator.one@example.com"]], ["e2", ["Operator.One@example.com"]]], [" Operator.One@Example.com "]), 0);
  assert.equal(party([["e1", ["operator.one@example.com"]], ["e2", ["Operator.One@example.com"]]], new Set(["operator.one@example.com"])), 0);
  assert.equal(party([["e1", ["operator.one@example.com"]], ["e2", ["Operator.One@example.com"]]]), 1);
  assert.equal(party([["e1", ["Peer.Three@example.com"]], ["e2", ["peer.three@example.com"]]], new Set(["operator.one@example.com"])), 1);
  // embedder clustering summary on a synthetic status sequence.
  const mk = (st, deg) => ({ ...observeQuery({ ...base, envelope: env([]), embedStatus: st }), degraded_flags: deg ? ["degraded_recall"] : [] });
  const seq = [mk("embed_up"), mk("ECONNREFUSED", true), mk("ECONNREFUSED", true), mk("embed_up"), mk("ECONNREFUSED", true), mk(null)];
  const e = embedderSummary(seq);
  assert.deepEqual(e.status_counts, { embed_up: 2, ECONNREFUSED: 3, embed_error: 0, unprobed: 1 });
  assert.equal(e.max_consecutive_refusal_run, 2);
  assert.equal(e.refusal_runs, 2);
  assert.equal(e.first_refusal_query_index, 1);
  assert.equal(e.degraded_by_status.ECONNREFUSED, 3);
  const agg = aggregate(seq);
  assert.equal(agg.strata.all.n, 6);
  assert.equal(agg.strata.clean.n, 3);
  assert.deepEqual(agg.embedder, e);
});

test("M1 R2 pairedComparison: n_paired intersection, W/L/T, a query degraded in one variant is excluded", async () => {
  const { pairedComparison, dedupeVariantNames } = await import(pathToFileURL(SCRIPT).href);
  const o = (rank, degraded = false, ok = true) => ({ ok, degraded_flags: degraded ? ["degraded_recall"] : [], golden_rank: rank, latency_ms: 1 });
  // q0 tie(1,1); q1 B wins (3 -> 1); q2 B loses (2 -> null); q3 degraded in A
  // (excluded); q4 tie (null,null); q5 envelope error in B (excluded).
  const A = [o(1), o(3), o(2), o(1, true), o(null), o(2)];
  const B = [o(1), o(1), o(null), o(5), o(null), o(null, false, false)];
  const p = pairedComparison([{ name: "a", obs: A }, { name: "b", obs: B }]);
  assert.equal(p.n_queries, 6);
  assert.equal(p.n_paired, 4);
  assert.deepEqual(p.vs_first, { b: { wins: 1, losses: 1, ties: 2 } });
  assert.equal(p.per_variant.a.golden_hits, 3);
  close(p.per_variant.a.recall_at_12, 3 / 4);
  close(p.per_variant.a.mrr, (1 + 1 / 3 + 1 / 2) / 4);
  assert.equal(p.per_variant.b.golden_hits, 2);
  close(p.per_variant.b.mrr, (1 + 1) / 4);
  assert.equal(p.per_variant.a.excluded_not_clean, 1);
  assert.equal(p.per_variant.b.excluded_not_clean, 1);
  // Same obs twice: all ties.
  const self = pairedComparison([{ name: "a", obs: A }, { name: "a_b", obs: A }]);
  assert.deepEqual(self.vs_first, { a_b: { wins: 0, losses: 0, ties: 5 } });
  assert.equal(pairedComparison([{ name: "a", obs: A }]), null);
  // No ids / per-query ranks in the block.
  assert.ok(!JSON.stringify(p).includes("golden_rank"));
  // Duplicate variant names are suffixed.
  const d = dedupeVariantNames([{ name: "baseline" }, { name: "baseline" }, { name: "baseline_b" }, { name: "baseline" }]);
  assert.deepEqual(d.map((v) => v.name), ["baseline", "baseline_c", "baseline_b", "baseline_d"]);
  assert.equal(d[1].duplicate_of, "baseline");
});

test("B2R exposureFromStats: sums capped exposure, uncapped links, present pairs and df age from relations_stats", async () => {
  const { exposureFromStats, pairedComparison } = await import(pathToFileURL(SCRIPT).href);
  const kinds = (e, t, c, p, d = 0) => ({ entity: e, thread: t, conversation: c, party: p, derived: d });
  const st = (exposed, linked, byKind, age, without = 0, avail = 1) => ({
    n_items: 6, linked_pairs: linked, exposed_pairs: exposed, groups: 1, largest_group: 2,
    by_kind: byKind, query_entities: 0, df_available: avail, df_cache_age_days: age, entities_without_df: without,
  });
  const rows = [
    { linked_pairs: 3, linked_by_kind: { entity: 1, thread: 2, conversation: 0, party: 0 }, relations_stats: st(2, 4, kinds(1, 1, 2, 0), 110.5, 3) },
    { linked_pairs: 1, linked_by_kind: { entity: 0, thread: 0, conversation: 1, party: 0 }, relations_stats: st(1, 1, kinds(0, 0, 1, 0, 1), 110.75, 0) },
    { linked_pairs: 5, linked_by_kind: { entity: 0, thread: 5, conversation: 0, party: 0 }, relations_stats: null },
    { linked_pairs: 0, linked_by_kind: { entity: 0, thread: 0, conversation: 0, party: 0 }, relations_stats: st(0, 0, kinds(0, 0, 0, 0), null, 2, 0) },
  ];
  const e = exposureFromStats(rows);
  assert.equal(e.n, 4);
  assert.equal(e.n_with_stats, 3, "a row without relations_stats is skipped entirely");
  assert.equal(e.exposed, 3);
  assert.equal(e.uncapped_linked, 5);
  assert.equal(e.present, 4, "present counted only on rows that carry stats");
  assert.deepEqual(e.by_kind.entity, { linked: 1, present: 1 });
  assert.deepEqual(e.by_kind.thread, { linked: 1, present: 2 });
  assert.deepEqual(e.by_kind.conversation, { linked: 3, present: 1 });
  assert.deepEqual(e.by_kind.derived, { linked: 1, present: 0 });
  assert.equal(e.df_cache_age_days, 110.75, "max reported age");
  assert.equal(e.entities_without_df, 5);
  assert.equal(e.df_unavailable_rows, 1);
  close(e.exposed_over_present, 3 / 4);
  close(e.uncapped_over_present, 5 / 4);
  assert.ok(e.exposed <= e.uncapped_linked);
  // Empty / junk input.
  const z = exposureFromStats(null);
  assert.equal(z.n, 0);
  assert.equal(z.exposed_over_present, null);
  assert.equal(z.df_cache_age_days, null);
  // pairedComparison carries it per variant over the paired queries only.
  const o = (rank, stats, degraded = false) => ({ ok: true, degraded_flags: degraded ? ["degraded_recall"] : [], golden_rank: rank, latency_ms: 1, linked_pairs: 1, linked_by_kind: { entity: 1, thread: 0, conversation: 0, party: 0 }, relations_stats: stats });
  const p = pairedComparison([
    { name: "baseline", obs: [o(1, st(0, 1, kinds(1, 0, 0, 0), 5)), o(2, st(0, 1, kinds(1, 0, 0, 0), 5))] },
    { name: "relations", obs: [o(1, st(1, 1, kinds(1, 0, 0, 0), 5)), o(2, st(1, 1, kinds(1, 0, 0, 0), 5), true)] },
  ]);
  assert.equal(p.n_paired, 1);
  assert.equal(p.per_variant.relations.exposure.exposed, 1, "the degraded query is excluded");
  assert.equal(p.per_variant.baseline.exposure.exposed, 0, "flag off exposes nothing");
  assert.equal(p.per_variant.relations.exposure.present, 1);
});

test("M1 R1d signal listeners are removed when the variant loop throws", async () => {
  const { withSignalHandlers } = await import(pathToFileURL(SCRIPT).href);
  const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const h = () => {};
  let inside = null;
  await assert.rejects(
    withSignalHandlers(h, async () => {
      inside = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
      throw new Error("forced");
    }),
    /forced/,
  );
  assert.deepEqual(inside, [before[0] + 1, before[1] + 1]);
  assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
  assert.equal(await withSignalHandlers(h, async () => 7), 7);
  assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], before);
});

test("a write aimed outside the overlay is refused and fails the run loudly", () => {
  const fx = setup();
  try {
    const before = fingerprint(fx.live);
    const r = run(fx, ["--set", "contextual", "--limit", "1", "--variant", "evil:REPLAY_STUB_ORDER=evil"]);
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /REFUSED/);
    assert.equal(existsSync(join(fx.live, "ledgers", "escaped.txt")), false);
    assert.deepEqual(fingerprint(fx.live), before);
    assert.deepEqual(readdirSync(fx.work).filter((d) => d.startsWith("rr-")), [], "overlay not cleaned up");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("ranking/heldout sets are reported as not replayable (exit 2), and --detail may not target maps/", () => {
  const fx = setup();
  try {
    for (const set of ["ranking", "heldout"]) {
      const r = run(fx, ["--set", set]);
      assert.equal(r.status, 2, r.stderr);
      const o = JSON.parse(r.stdout);
      assert.equal(o.replayable, false);
      assert.match(o.reason, /no query text/);
    }
    mkdirSync(join(fx.work, "maps"));
    const r = run(fx, ["--set", "contextual", "--detail", "--out", join(fx.work, "maps", "x.json")]);
    assert.equal(r.status, 1);
    assert.equal(existsSync(join(fx.work, "maps", "x.json")), false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
