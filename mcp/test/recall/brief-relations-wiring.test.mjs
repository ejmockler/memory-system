// brief-relations-wiring.test.mjs — B2 (memory-relations R4/R8): the wiring of
// mcp/lib/recall/brief-relations.js into memory_recall (mcp/lib/tools/recall.js).
//
// Pins:
//   (a) flag OFF (MEMORY_RECALL_RELATIONS_ENABLED unset): the brief's
//       top-level and per-item key sets equal the pre-B2 snapshot of this
//       same fixture — no `relations`, `related` or `entities` key at all.
//   (b) flag ON: rows sharing a 2 <= df < 1000 entity, or a
//       provenance.conversation_id, form groups; a df >= 1000 hub entity, an
//       operator identifier and the role markers user/assistant/self never
//       link; caps hold (<= 6 groups, <= 3 labels, <= 5 entities per item).
//   (c) ranking: surfaced ids and their order are identical flag OFF vs ON.
//   (d) every recall-log row carries relations_stats in both modes, with
//       numeric leaves only (no ids, no surfaces).
//   (a') B2R flag OFF with NO df cache: the brief's VALUES deep-equal the
//       flag-off brief with a cache (only recall_id differs); no relations_*
//       degraded reason.
//   (e) storage/entity-index.cache.json missing: recall succeeds, the cache
//       file is NOT recreated (no entity-index rebuild on the recall path);
//       flag ON reports relations_df_unavailable with populator.degraded true,
//       flag OFF reports nothing (B2R).
//
// Synthetic fixture only (invented project names, example.com). The operator
// identifier used in (b) is read at run time from getOperatorIdentities() and
// never written here.
//
// Hermeticity: tmp root + env set BEFORE any dynamic import of memory-system
// modules; queryd off, dead embedder port.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP_ROOT = mkdtempSync(join(tmpdir(), "memsys-b2-relations-"));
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
// Synthetic operator identity: the self-party case needs one address, and a
// hermetic root has no config of its own.
mkdirSync(join(HERMETIC_ROOT, "config"), { recursive: true });
process.env.MEMORY_OPERATOR_IDENTITY_FILE = join(HERMETIC_ROOT, "config", "operator-identity.json");
writeFileSync(process.env.MEMORY_OPERATOR_IDENTITY_FILE,
  JSON.stringify({ schema: "operator-identity-config/v1", emails: ["alex@example.com"] }));
process.env.MEMORY_QUERYD = "off";
process.env.LOCAL_EMBED_URL = "http://127.0.0.1:1"; // dead port -> deterministic degraded dense leg
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
delete process.env.MEMORY_RECALL_RELATIONS_ENABLED;

process.on("exit", () => {
  try {
    rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

const recallMod = await import("../../lib/tools/recall.js");
const hardGatesMod = await import("../../lib/recall/hard-gates.js");
const indexCacheMod = await import("../../lib/recall/index-cache.js");
const cfgMod = await import("../../lib/config.js");
const { Bm25Index } = await import("../../lib/recall/bm25-index.js");
const { HnswIndex } = await import("../../lib/recall/hnsw-index.js");
const { CAPS } = await import("../../lib/validation.js");
const { getOperatorIdentities } = await import("../../lib/identity/operator-identity.js");
const { NON_LINKING_PARTY_MARKERS } = await import("../../lib/recall/brief-relations.js");

const { memoryLedgerPath, recallLedgerPath } = cfgMod;
const FLAG = "MEMORY_RECALL_RELATIONS_ENABLED";
const DF_CACHE = join(STORAGE_DIR, "entity-index.cache.json");

// Operator identifier for the self-party case: read at run time, never
// written into this file. Mixed case + whitespace exercises normalisation.
const OP_EMAIL = (getOperatorIdentities().emails || []).find((e) => typeof e === "string" && e.includes("@"));
assert.ok(OP_EMAIL, "operator identity module exposes at least one email");
const OP_EMAIL_NOISY = `  ${OP_EMAIL.toUpperCase()} `;

// ---------------------------------------------------------------------------
// Fixture. Every row carries the query terms "ember quarry".
// ---------------------------------------------------------------------------
const TS = "2026-06-18T00:00:00Z";
const SRC = "fixturechat";
const DISC = ["lanternworks", "cobaltmill", "tidegate", "saltpan", "reedloom", "fernvale", "mossbank"];
const SURF = (slug) => slug.charAt(0).toUpperCase() + slug.slice(1);
const ent = (kind, slug, surface = SURF(slug)) => ({
  kind,
  canonical_id: `${kind}:${SRC}:${slug}`,
  surface,
  evidence: "structural",
  confidence: 1,
});
const HUB = ent("topic", "hubtopic", "Hubtopic");
const NOISE = ent("person", "user", "user");
const SINGLETON = ent("project", "singletonwork", "Singletonwork");
// B2R: the operator's own address as an ENTITY with a linkable df (3). Built at
// run time from getOperatorIdentities(); never written into this file.
const SELF_ENT = { ...ent("email", OP_EMAIL.toLowerCase(), OP_EMAIL), canonical_id: `email:${SRC}:${OP_EMAIL.toLowerCase()}` };

function fact(id, content, extra = {}) {
  const { entities = [], ...rest } = extra;
  return {
    id,
    kind: "fact",
    ts: TS,
    created_at: TS,
    source: SRC,
    content,
    source_refs: [{ source: SRC, source_msg_id: `msg:${id}`, consent_basis: "first_party" }],
    derived_from: [],
    features: { entities, embedding_model_version: CAPS.ACTIVE_EMBED_MODEL_VERSION },
    ...rest,
  };
}

const ROWS = [
  // entity pair: share five discriminative entities (labels must cap at 3);
  // e1 carries seven (per-item entities must cap at 5) plus a hub, a noise
  // key and a df=1 singleton, none of which may surface.
  fact("b2_e1", "ember quarry kiln inventory for the north shed", {
    entities: [SELF_ENT, ...DISC.map((s) => ent("project", s)), HUB, NOISE, SINGLETON],
  }),
  fact("b2_e2", "ember quarry glaze notes from the river workshop", {
    entities: [SELF_ENT, ...DISC.slice(0, 5).map((s) => ent("project", s))],
  }),
  // conversation pair
  fact("b2_c1", "ember quarry ferry timetable question", {
    provenance: { conversation_id: "conv-fixture-alpha" },
  }),
  fact("b2_c2", "ember quarry ferry timetable answer with platform", {
    provenance: { conversation_id: "conv-fixture-alpha" },
  }),
  // hub pair: share only a df >= 1000 entity (and a noise key) -> never link
  fact("b2_h1", "ember quarry orchard pruning checklist", { entities: [HUB, NOISE] }),
  fact("b2_h2", "ember quarry violin bow rehair receipt", { entities: [HUB, NOISE] }),
  // self pair: share only the operator identifier and role markers -> never link
  fact("b2_s1", "ember quarry bicycle chain lubrication", {
    parties: [OP_EMAIL_NOISY, "user", "assistant", "self"],
  }),
  fact("b2_s2", "ember quarry telescope collimation steps", {
    parties: [OP_EMAIL, "User", " ASSISTANT ", "self"],
  }),
  // loner
  fact("b2_l1", "ember quarry seed library opening hours"),
];
// Distinct timestamps (one day apart) separate the scores well beyond the
// sub-1e-8 wall-clock drift between calls, so the order is a function of the
// fixture alone and the flag OFF/ON comparison in (c) is meaningful.
ROWS.forEach((r, i) => {
  const ts = new Date(Date.parse(TS) - i * 86_400_000).toISOString();
  r.ts = ts;
  r.created_at = ts;
});
const ID_SET = new Set(ROWS.map((r) => r.id));

function writeDfCache() {
  const entries = {};
  for (const s of DISC) entries[`project:${SRC}:${s}`] = ["b2_e1", "b2_e2", "pad_disc_0"];
  entries[HUB.canonical_id] = Array.from({ length: 5000 }, (_, i) => `pad_hub_${i}`);
  entries[NOISE.canonical_id] = ["b2_e1", "b2_h1", "b2_h2", "pad_noise_0"];
  entries[SINGLETON.canonical_id] = ["b2_e1"];
  entries[SELF_ENT.canonical_id] = ["b2_e1", "b2_e2", "pad_self_0"];
  writeFileSync(
    DF_CACHE,
    JSON.stringify({ schema_version: "v1", ledger_mtime_ms: 0, entries, built_at: TS }),
    { mode: 0o600 },
  );
}

function seed() {
  writeFileSync(memoryLedgerPath(), ROWS.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  hardGatesMod._resetTransitiveOrphanCaches();
  const bm25 = new Bm25Index();
  for (const r of ROWS) bm25.add({ memory_id: r.id, content: r.content, kind: r.kind, ts: r.ts, entities: [] });
  const hnsw = new HnswIndex({
    dims: CAPS.EMBEDDING_DIM_4096,
    embedding_model_version: CAPS.ACTIVE_EMBED_MODEL_VERSION,
  });
  indexCacheMod.saveIndices(CAPS.ACTIVE_EMBED_MODEL_VERSION, { bm25, hnsw });
  indexCacheMod._resetCaches();
  writeDfCache();
}
seed();

const QUERY = "ember quarry";
function recallArgs(query = QUERY) {
  return {
    surrounding_context: {
      recent_turns: [{ role: "user", content: query }],
      agent_role: "test-agent",
      current_query: query,
      time: "2026-06-19T12:00:00.000Z",
      ambient: null,
      recent_recall_ids: [],
    },
    conversation_id: "conv_b2_relations_wiring",
    max_items: 12,
    max_chars: 4000,
  };
}

async function recallWith(flagOn) {
  if (flagOn) process.env[FLAG] = "1";
  else delete process.env[FLAG];
  try {
    const res = await recallMod.TOOL.handler(recallArgs());
    assert.equal(res.ok, true, "recall ok");
    return res.data;
  } finally {
    delete process.env[FLAG];
  }
}

function readRecallLog() {
  const p = recallLedgerPath();
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l));
}

const sortedKeys = (o) => Object.keys(o).sort();
function itemKeyUnion(memories) {
  const s = new Set();
  for (const m of memories) for (const k of Object.keys(m)) s.add(k);
  return [...s].sort();
}

// Pre-B2 snapshot: key sets of this exact fixture's brief, captured by running
// this suite's flag-off recall against recall.js before the B2 edit. The five
// reranker keys (degraded_recall_layer3, layer3_latency_ms,
// rerank_failed_reason, rerank_input_count, rerank_output_count) left the
// response when the reranker was retired on 2026-12-09.
const PRE_B2_TOP_KEYS = [
  "bounded_by",
  "candidate_pool_size",
  "candidate_set_size",
  "deduped_count",
  "degraded_reason",
  "degraded_recall",
  "density_flag",
  "index_unservable",
  "memories",
  "populator",
  "recall_id",
  "recent_surfaced_damped_count",
  "truncated",
];
const PRE_B2_ITEM_KEYS = [
  "content",
  "derivation_chain",
  "derived_from",
  "derived_from_titles",
  "freshness",
  "id",
  "provenance",
  "source_refs",
  "source_refs_count",
];

let offBrief = null;
let onBrief = null;

test("(a) flag OFF: brief key sets equal the pre-B2 snapshot; no relations keys", async () => {
  const before = readRecallLog().length;
  offBrief = await recallWith(false);
  assert.ok(offBrief.memories.length >= 8, `fixture surfaces its rows (got ${offBrief.memories.length})`);
  assert.deepEqual(sortedKeys(offBrief), PRE_B2_TOP_KEYS, "top-level keys unchanged");
  assert.deepEqual(itemKeyUnion(offBrief.memories), PRE_B2_ITEM_KEYS, "per-item keys unchanged");
  for (const m of offBrief.memories) {
    assert.deepEqual(sortedKeys(m), PRE_B2_ITEM_KEYS, `${m.id}: per-item keys unchanged`);
  }
  assert.ok(!("relations" in offBrief));
  assert.equal(readRecallLog().length, before + 1, "one recall-log row");
});

// Per-call values that legitimately differ between two identical recalls.
const VOLATILE_TOP = ["recall_id"];
function stripVolatile(b) {
  const o = { ...b };
  for (const k of VOLATILE_TOP) delete o[k];
  return o;
}

test("(a') B2R flag OFF: brief VALUES identical with and without a df cache", async () => {
  const withCache = await recallWith(false);
  unlinkSync(DF_CACHE);
  let noCache;
  try {
    noCache = await recallWith(false);
  } finally {
    writeDfCache();
  }
  for (const b of [withCache, noCache]) {
    assert.ok(
      !b.populator.degraded_reasons.some((r) => r.startsWith("relations_")),
      "no relations_* degraded reason with the flag off",
    );
  }
  assert.deepEqual(stripVolatile(noCache), stripVolatile(withCache), "brief values identical");
  const rows = readRecallLog();
  const [a, b] = rows.slice(-2);
  assert.equal(a.relations_stats.df_available, 1, "df loaded for the first");
  assert.equal(b.relations_stats.df_available, 0, "no df for the second");
  assert.equal(b.relations_stats.df_cache_age_days, null, "no cache -> null age");
  assert.equal(a.relations_stats.exposed_pairs, 0, "flag off: nothing exposed");
});

test("(b) flag ON: linked rows group; hubs, self and role markers never link; caps hold", async () => {
  onBrief = await recallWith(true);
  const rel = onBrief.relations;
  assert.ok(rel != null && typeof rel === "object", "brief.relations present");
  assert.deepEqual(sortedKeys(rel), ["groups", "ungrouped_count"]);
  assert.ok(Array.isArray(rel.groups) && rel.groups.length >= 1, "at least one group");
  assert.ok(rel.groups.length <= 6, "<= 6 groups");

  const groupOf = new Map();
  for (const g of rel.groups) {
    assert.deepEqual(sortedKeys(g), ["labels", "links", "members"]);
    assert.ok(g.labels.length <= 3, "<= 3 labels");
    for (const l of g.labels) {
      assert.deepEqual(sortedKeys(l), ["kind", "surface"], "labels are {kind, surface} only");
      assert.equal(typeof l.surface, "string");
    }
    for (const id of g.members) groupOf.set(id, g);
  }
  const surfacedIds = new Set(onBrief.memories.map((m) => m.id));
  const grouped = rel.groups.reduce((n, g) => n + g.members.length, 0);
  assert.equal(rel.ungrouped_count, surfacedIds.size - grouped, "ungrouped_count partitions the brief");

  // entity pair and conversation pair each form a group
  if (surfacedIds.has("b2_e1") && surfacedIds.has("b2_e2")) {
    const g = groupOf.get("b2_e1");
    assert.ok(g && g.members.includes("b2_e2"), "entity-linked rows grouped");
    assert.ok(g.links.entity >= 2, "entity links counted");
    assert.equal(g.labels.length, 3, "labels capped at 3 of 5 shared entities");
    for (const l of g.labels) {
      assert.equal(l.kind, "entity");
      assert.ok(DISC.map(SURF).includes(l.surface), "label surface is a row's own discriminative surface");
    }
  }
  if (surfacedIds.has("b2_c1") && surfacedIds.has("b2_c2")) {
    const g = groupOf.get("b2_c1");
    assert.ok(g && g.members.includes("b2_c2"), "conversation-linked rows grouped");
    assert.equal(g.links.conversation, 1);
  }
  // hub / self / role markers never link
  for (const id of ["b2_h1", "b2_h2", "b2_s1", "b2_s2", "b2_l1"]) {
    if (!surfacedIds.has(id)) continue;
    assert.ok(!groupOf.has(id), `${id} is ungrouped`);
  }
  const briefJson = JSON.stringify(rel);
  assert.ok(!briefJson.toLowerCase().includes(OP_EMAIL.toLowerCase()), "operator identifier never a label");
  assert.ok(!briefJson.includes("Hubtopic"), "hub entity never a label");

  for (const m of onBrief.memories) {
    assert.ok(Array.isArray(m.related), `${m.id}: related[]`);
    assert.ok(Array.isArray(m.entities), `${m.id}: entities[]`);
    assert.ok(m.entities.length <= 5, `${m.id}: <= 5 entities`);
    for (const e of m.entities) {
      assert.deepEqual(sortedKeys(e), ["kind", "surface"]);
      assert.ok(!e.surface.toLowerCase().includes(OP_EMAIL.toLowerCase()), "operator identifier never a per-item entity");
      assert.notEqual(e.surface, "Hubtopic", "hub never a per-item entity");
      assert.notEqual(e.surface, "Singletonwork", "df=1 never a per-item entity");
      assert.notEqual(e.surface, "user", "noise key never a per-item entity");
    }
    for (const r of m.related) {
      assert.deepEqual(sortedKeys(r), ["id", "via"]);
      assert.ok(ID_SET.has(r.id) && surfacedIds.has(r.id), "related ids are brief ids");
      for (const v of r.via) assert.ok(v !== "party", "no party link in this fixture");
    }
    if (["b2_h1", "b2_h2", "b2_s1", "b2_s2", "b2_l1"].includes(m.id)) {
      assert.deepEqual(m.related, [], `${m.id}: no related`);
    }
  }
  const e1 = onBrief.memories.find((m) => m.id === "b2_e1");
  if (e1) {
    assert.equal(e1.entities.length, 5, "e1 has 7 discriminative entities, capped at 5");
    for (const e of e1.entities) assert.equal(e.kind, "project");
  }
  for (const marker of NON_LINKING_PARTY_MARKERS) {
    assert.ok(!briefJson.includes(`"${marker}"`), `role marker ${marker} never a label`);
  }
});

test("(c) ranking: surfaced ids and order identical flag OFF vs ON", async () => {
  assert.ok(offBrief && onBrief, "prior cases ran");
  const off2 = await recallWith(false);
  const on2 = await recallWith(true);
  const ids = (b) => b.memories.map((m) => m.id);
  assert.deepEqual(ids(onBrief), ids(offBrief), "first pair identical");
  assert.deepEqual(ids(on2), ids(off2), "second pair identical");
  // the flag changes no pre-existing value on an item
  for (let i = 0; i < off2.memories.length; i++) {
    const { related, entities, ...rest } = on2.memories[i];
    void related;
    void entities;
    assert.deepEqual(rest, off2.memories[i], `${off2.memories[i].id}: pre-existing fields identical`);
  }
});

// df_cache_age_days is the one leaf that may be null (no df cache, B2R).
function assertNumericLeaves(v, path) {
  if (v === null && path.endsWith(".df_cache_age_days")) return;
  if (v != null && typeof v === "object") {
    assert.ok(!Array.isArray(v), `${path}: no arrays in relations_stats`);
    for (const [k, x] of Object.entries(v)) assertNumericLeaves(x, `${path}.${k}`);
    return;
  }
  assert.equal(typeof v, "number", `${path}: numeric leaf`);
  assert.ok(Number.isFinite(v), `${path}: finite`);
}

test("(d) every recall-log row carries counts-only relations_stats in both modes", async () => {
  const rows = readRecallLog();
  assert.ok(rows.length >= 4, `recall-log rows written (got ${rows.length})`);
  for (const r of rows) {
    assert.ok(r.relations_stats != null, "relations_stats present");
    assert.deepEqual(sortedKeys(r.relations_stats), [
      "by_kind",
      "df_available",
      "df_cache_age_days",
      "entities_without_df",
      "exposed_pairs",
      "groups",
      "largest_group",
      "linked_pairs",
      "n_items",
      "query_entities",
    ]);
    assert.deepEqual(sortedKeys(r.relations_stats.by_kind), ["conversation", "derived", "entity", "party", "thread"]);
    assertNumericLeaves(r.relations_stats, "relations_stats");
    assert.ok(r.relations_stats.exposed_pairs <= r.relations_stats.linked_pairs, "exposed <= linked");
    assert.ok([0, 1].includes(r.relations_stats.df_available));
    assert.equal(r.relations_stats.n_items, offBrief.memories.length);
    assert.equal(r.relations_stats.query_entities, r.populator.entities_count);
    const s = JSON.stringify(r.relations_stats);
    for (const id of ID_SET) assert.ok(!s.includes(id), "no ids logged");
  }
  // the fixture has exactly an entity pair and a conversation pair
  const last = rows[rows.length - 1].relations_stats;
  assert.equal(last.linked_pairs, 2);
  assert.equal(last.groups, 2);
  assert.equal(last.largest_group, 2);
  assert.deepEqual(last.by_kind, { entity: 1, thread: 0, conversation: 1, party: 0, derived: 0 });
  // B2R: last row is flag ON with a fresh df cache; both pairs are shown.
  assert.equal(last.exposed_pairs, 2);
  assert.equal(last.df_available, 1);
  assert.equal(typeof last.df_cache_age_days, "number");
  assert.ok(last.df_cache_age_days >= 0);
  assert.equal(last.entities_without_df, 0, "every fixture entity has a df entry");
  const offRows = rows.filter((r) => r.relations_stats.linked_pairs > 0 && r.relations_stats.exposed_pairs === 0);
  assert.ok(offRows.length >= 1, "flag-off rows: linked counted, exposed 0");
});

test("(e) missing df cache: recall degrades, never throws, never rebuilds the entity index", async () => {
  unlinkSync(DF_CACHE);
  assert.ok(!existsSync(DF_CACHE));
  for (const flagOn of [true, false]) {
    const b = await recallWith(flagOn);
    assert.equal(
      b.populator.degraded_reasons.includes("relations_df_unavailable"),
      flagOn,
      "degraded reason reported only with the flag on",
    );
    if (flagOn) assert.equal(b.populator.degraded, true, "a pushed reason sets populator.degraded");
    assert.ok(!existsSync(DF_CACHE), "entity-index cache not recreated");
    if (flagOn) {
      // conversation links still form; entity links do not
      for (const g of b.relations.groups) assert.equal(g.links.entity, 0, "no entity links without df");
      for (const m of b.memories) assert.deepEqual(m.entities, [], "no per-item entities without df");
    } else {
      assert.ok(!("relations" in b));
    }
  }
  const rows = readRecallLog();
  const [onRow, last] = rows.slice(-2);
  assert.ok(onRow.populator.degraded_reasons.includes("relations_df_unavailable"), "logged degraded reason (flag on)");
  assert.ok(!last.populator.degraded_reasons.includes("relations_df_unavailable"), "not logged with the flag off");
  assertNumericLeaves(last.relations_stats, "relations_stats");
  assert.equal(last.relations_stats.by_kind.entity, 0);
  assert.equal(last.relations_stats.df_available, 0);
  assert.equal(last.relations_stats.df_cache_age_days, null);
  assert.ok(last.relations_stats.entities_without_df > 0, "fixture entities counted as without df");
  // the cache returns -> the memo refreshes on the new fingerprint
  writeDfCache();
  const b = await recallWith(true);
  assert.ok(!b.populator.degraded_reasons.includes("relations_df_unavailable"));
  assert.ok(b.relations.groups.some((g) => g.links.entity > 0), "entity links back with the cache");
});
