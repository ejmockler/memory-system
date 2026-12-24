// migrate-vectors-to-packed.test.mjs — scripts/migrate-vectors-to-packed.mjs.
//
// A small synthetic vectors.jsonl (a chunk id, a duplicate id, a row whose
// values are not float32-exact) is converted to vectors.f32 and verified.
// Also pinned: --dry-run writes nothing, --root has no default, and the
// refusals (pending intent, existing store, malformed or unterminated source)
// leave the directory as it was. vectors.jsonl is never modified.
//
// Hermetic: every arm builds its own mkdtemp root; the CLI arms pass that
// root explicitly and the script has no default root to fall back on.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { MigrationRefused, migrateVectors, verifyVectors } from "../../scripts/migrate-vectors-to-packed.mjs";
import {
  VECTOR_DIMS,
  VECTOR_HEADER_BYTES,
  VECTOR_RECORD_BYTES,
  decodeVector,
  forEachVectorRecord,
  openVectorStore,
} from "../../lib/recall/vector-store.js";

const SCRIPT = fileURLToPath(new URL("../../scripts/migrate-vectors-to-packed.mjs", import.meta.url));
const MODEL = "qwen3-embedding-8b-fp16";

// Float32-exact components (multiples of 1/256).
function exactVec(seed) {
  return Array.from({ length: VECTOR_DIMS }, (_, i) => ((seed * 31 + i) % 257) / 256 - 0.5);
}
// Float64 components that are NOT float32-exact.
function float64Vec(seed) {
  return Array.from({ length: VECTOR_DIMS }, (_, i) => Math.sin(seed + i) / 3);
}

const ROWS = [
  { id: "mem_00000000000000a1", v: exactVec(1) },
  { id: "mem_00000000000000b2#0", v: exactVec(2) }, // chunk id
  { id: "mem_00000000000000b2#1", v: float64Vec(3) }, // float64-valued row
  { id: "mem_00000000000000a1", v: exactVec(4) }, // duplicate id, kept in place
];

function makeRoot(t, rows = ROWS, { raw = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "migrate-vectors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const indexDir = join(root, "indices", MODEL);
  mkdirSync(indexDir, { recursive: true });
  const source = join(indexDir, "vectors.jsonl");
  writeFileSync(source, raw !== null ? raw : rows.map((r) => JSON.stringify(r) + "\n").join(""));
  return { root, indexDir, source, dest: join(indexDir, "vectors.f32") };
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const refused = (c) => (e) => e instanceof MigrationRefused && e.code === c;

test("migrate: row order, duplicates and chunk ids kept; values are Math.fround(source)", (t) => {
  const fx = makeRoot(t);
  const sourceBefore = readFileSync(fx.source);
  const report = migrateVectors({ root: fx.root });

  assert.equal(report.mode, "migrate");
  assert.equal(report.written, true);
  assert.equal(report.rows, 4);
  assert.equal(report.rows_not_exact_float32, 1, "only the float64-valued row is inexact");
  assert.equal(report.packed_bytes, VECTOR_HEADER_BYTES + 4 * VECTOR_RECORD_BYTES);
  assert.equal(statSync(fx.dest).size, report.packed_bytes);
  assert.equal(report.packed_sha256, sha256(fx.dest));

  const store = openVectorStore(fx.dest);
  t.after(() => store.close());
  assert.equal(store.records, 4);
  assert.equal(store.tornBytes, 0);
  const got = [];
  forEachVectorRecord(store, {}, (id, record) => { got.push({ id, v: decodeVector(record) }); });
  assert.deepEqual(got.map((r) => r.id), ROWS.map((r) => r.id));
  for (let k = 0; k < ROWS.length; k++) {
    for (let i = 0; i < VECTOR_DIMS; i++) {
      if (got[k].v[i] !== Math.fround(ROWS[k].v[i])) assert.fail(`row ${k} component ${i} is not Math.fround(source)`);
    }
  }
  assert.notEqual(got[2].v[0], ROWS[2].v[0], "the float64 row really was narrowed");

  assert.deepEqual(readFileSync(fx.source), sourceBefore, "vectors.jsonl is byte-identical");
  assert.deepEqual(readdirSync(fx.indexDir).sort(), ["vectors.f32", "vectors.jsonl"], "no temp file is left behind");
});

test("verify: passes on a faithful store and reports rows, inexact rows and the sha256", (t) => {
  const fx = makeRoot(t);
  const migrated = migrateVectors({ root: fx.root });
  const report = verifyVectors({ root: fx.root });
  assert.equal(report.ok, true);
  assert.equal(report.rows, 4);
  assert.equal(report.packed_records, 4);
  assert.equal(report.rows_not_exact_float32, 1);
  assert.equal(report.packed_sha256, migrated.packed_sha256);
  assert.equal(report.mismatch, undefined);
});

test("verify: a changed value, a changed id, a missing record and a torn tail each fail", (t) => {
  const fx = makeRoot(t);
  migrateVectors({ root: fx.root });
  const good = readFileSync(fx.dest);
  const at = (k) => VECTOR_HEADER_BYTES + k * VECTOR_RECORD_BYTES;

  const value = Buffer.from(good);
  value.writeFloatLE(value.readFloatLE(at(1) + 64 + 4 * 9) + 0.25, at(1) + 64 + 4 * 9);
  writeFileSync(fx.dest, value);
  let r = verifyVectors({ root: fx.root });
  assert.equal(r.ok, false);
  assert.equal(r.mismatch.reason, "value differs");
  assert.equal(r.mismatch.row, 2);
  assert.equal(r.mismatch.index, 9);

  const id = Buffer.from(good);
  id.write("z", at(2) + 4, "latin1");
  writeFileSync(fx.dest, id);
  r = verifyVectors({ root: fx.root });
  assert.equal(r.ok, false);
  assert.equal(r.mismatch.reason, "id differs");
  assert.equal(r.mismatch.row, 3);

  writeFileSync(fx.dest, good.subarray(0, at(3)));
  r = verifyVectors({ root: fx.root });
  assert.equal(r.ok, false);
  assert.match(r.mismatch.reason, /source has more rows/);

  writeFileSync(fx.dest, Buffer.concat([good, Buffer.alloc(7, 1)]));
  r = verifyVectors({ root: fx.root });
  assert.equal(r.ok, false);
  assert.match(r.mismatch.reason, /torn tail of 7 bytes/);

  // Swapped rows: same multiset of records, wrong order.
  const swapped = Buffer.from(good);
  good.copy(swapped, at(0), at(3), at(4));
  good.copy(swapped, at(3), at(0), at(1));
  writeFileSync(fx.dest, swapped);
  r = verifyVectors({ root: fx.root });
  assert.equal(r.ok, false, "the duplicate-id rows are compared in order, not by id");
  assert.equal(r.mismatch.row, 1);
});

test("dry-run: validates and reports the same figures, writes nothing", (t) => {
  const fx = makeRoot(t);
  const dry = migrateVectors({ root: fx.root, dryRun: true });
  assert.equal(dry.mode, "dry-run");
  assert.equal(dry.written, false);
  assert.equal(dry.rows, 4);
  assert.equal(dry.rows_not_exact_float32, 1);
  assert.deepEqual(readdirSync(fx.indexDir), ["vectors.jsonl"]);
  const real = migrateVectors({ root: fx.root });
  assert.equal(dry.packed_sha256, real.packed_sha256, "the dry run hashed the bytes the real run wrote");
});

test("refusals: pending intent, existing store, malformed rows, unterminated tail", (t) => {
  const intent = makeRoot(t);
  writeFileSync(join(intent.indexDir, ".resident-vector-intent.json"), "{}");
  assert.throws(() => migrateVectors({ root: intent.root }), refused("intent_pending"));
  assert.throws(() => migrateVectors({ root: intent.root, dryRun: true }), refused("intent_pending"));
  assert.deepEqual(readdirSync(intent.indexDir).sort(), [".resident-vector-intent.json", "vectors.jsonl"]);

  const exists = makeRoot(t);
  migrateVectors({ root: exists.root });
  const first = readFileSync(exists.dest);
  assert.throws(() => migrateVectors({ root: exists.root }), refused("dest_exists"));
  assert.deepEqual(readFileSync(exists.dest), first, "the existing store is not replaced");

  const line = (r) => JSON.stringify(r) + "\n";
  const cases = {
    "not JSON": line(ROWS[0]) + "{not json}\n",
    "short vector": line(ROWS[0]) + line({ id: "mem_00000000000000c3", v: [0.1, 0.2] }),
    "no id": line({ v: exactVec(1) }),
    "over-long id": line({ id: "m".repeat(65), v: exactVec(1) }),
    "null component": line({ id: "mem_00000000000000c3", v: exactVec(1).map((x, i) => (i === 5 ? null : x)) }),
    "beyond float32 range": line({ id: "mem_00000000000000c3", v: exactVec(1).map((x, i) => (i === 5 ? 1e300 : x)) }),
    "blank line": line(ROWS[0]) + "\n" + line(ROWS[1]),
  };
  for (const [name, raw] of Object.entries(cases)) {
    const fx = makeRoot(t, null, { raw });
    assert.throws(() => migrateVectors({ root: fx.root }), refused("source_malformed"), name);
    assert.deepEqual(readdirSync(fx.indexDir), ["vectors.jsonl"], `${name}: nothing written, temp removed`);
    assert.equal(readFileSync(fx.source, "utf8"), raw, `${name}: source untouched`);
  }

  const torn = makeRoot(t, null, { raw: line(ROWS[0]) + JSON.stringify(ROWS[1]).slice(0, 500) });
  assert.throws(() => migrateVectors({ root: torn.root }), refused("source_unterminated"));
  assert.deepEqual(readdirSync(torn.indexDir), ["vectors.jsonl"]);

  const missing = mkdtempSync(join(tmpdir(), "migrate-vectors-"));
  t.after(() => rmSync(missing, { recursive: true, force: true }));
  assert.throws(() => migrateVectors({ root: missing }), refused("source_unreadable"));
});

test("an empty 0-byte store placeholder is replaced; an empty source yields a header-only store", (t) => {
  const fx = makeRoot(t);
  writeFileSync(fx.dest, "");
  assert.equal(migrateVectors({ root: fx.root }).rows, 4);
  assert.equal(verifyVectors({ root: fx.root }).ok, true);

  const none = makeRoot(t, []);
  const report = migrateVectors({ root: none.root });
  assert.equal(report.rows, 0);
  assert.equal(statSync(none.dest).size, VECTOR_HEADER_BYTES);
  assert.equal(verifyVectors({ root: none.root }).ok, true);
  const store = openVectorStore(none.dest); // not "unmigrated": the header makes it non-empty
  assert.equal(store.records, 0);
  store.close();
});

test("CLI: --root is required and has no default; migrate then --verify exit 0", (t) => {
  const fx = makeRoot(t);
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, MEMORY_ROOT: fx.root } });

  const noRoot = run();
  assert.equal(noRoot.status, 2);
  assert.match(noRoot.stderr, /--root is required/);
  assert.deepEqual(readdirSync(fx.indexDir), ["vectors.jsonl"], "MEMORY_ROOT is not a fallback root");

  const both = run("--root", fx.root, "--dry-run", "--verify");
  assert.equal(both.status, 2);

  const dry = run("--root", fx.root, "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).written, false);
  assert.deepEqual(readdirSync(fx.indexDir), ["vectors.jsonl"]);

  const unverifiable = run("--root", fx.root, "--verify");
  assert.equal(unverifiable.status, 1, "verify before migrate fails");

  const migrate = run(`--root=${fx.root}`, "--model", MODEL);
  assert.equal(migrate.status, 0, migrate.stderr);
  const report = JSON.parse(migrate.stdout);
  assert.equal(report.rows, 4);
  assert.equal(report.packed_sha256, sha256(fx.dest));

  const verify = run("--root", fx.root, "--verify");
  assert.equal(verify.status, 0, verify.stderr);
  const verified = JSON.parse(verify.stdout);
  assert.equal(verified.ok, true);
  assert.equal(verified.rows_not_exact_float32, 1);
  assert.equal(verified.packed_sha256, report.packed_sha256);

  const again = run("--root", fx.root);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /REFUSED \(dest_exists\)/);
});
