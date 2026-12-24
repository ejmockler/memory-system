// vector-store.test.mjs — the packed float32 vector store (vectors.f32).
//
// Pins the format owned by lib/recall/vector-store.js: a 64-byte header and
// fixed 16,448-byte records (64-byte NUL-padded id + 4096 LE float32).
// Covered: round trip, range iteration on record boundaries, id-only scans,
// reads for a set of ids, the torn-tail report, header validation, the
// encoder's refusals, and the loud refusal when a legacy vectors.jsonl sits
// beside a missing store.
//
// Hermetic: every arm works in its own mkdtemp directory; vectors are
// synthetic.

import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  VECTOR_DIMS,
  VECTOR_HEADER_BYTES,
  VECTOR_ID_BYTES,
  VECTOR_RECORD_BYTES,
  VECTOR_STORE_FILENAME,
  VectorStoreError,
  appendVectorRows,
  assertVectorStoreMigrated,
  checkVectorStoreHeader,
  decodeVector,
  decodeVectorId,
  encodeVectorRecords,
  encodeVectorStoreHeader,
  forEachVectorId,
  forEachVectorRecord,
  isVectorRecordBoundary,
  openVectorStore,
  openVectorStoreForAppend,
  readVectorsForIds,
  vectorStoreLayout,
  vectorStorePath,
} from "../../lib/recall/vector-store.js";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "vector-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Deterministic synthetic vector; every component is float32-exact.
function vec(seed) {
  return Float32Array.from({ length: VECTOR_DIMS }, (_, i) => ((seed * 31 + i) % 257) / 256 - 0.5);
}

const code = (c) => (e) => e instanceof VectorStoreError && e.code === c;

test("format constants: 64-byte header, 16,448-byte records", () => {
  assert.equal(VECTOR_STORE_FILENAME, "vectors.f32");
  assert.equal(VECTOR_HEADER_BYTES, 64);
  assert.equal(VECTOR_ID_BYTES, 64);
  assert.equal(VECTOR_RECORD_BYTES, 64 + 4 * 4096);
  const header = encodeVectorStoreHeader();
  assert.equal(header.length, 64);
  assert.equal(header.toString("latin1", 0, 8), "MEMVECF1");
  assert.equal(header.readUInt32LE(8), 1);
  assert.equal(header.readUInt32LE(12), 4096);
  assert.equal(header.readUInt32LE(16), 16448);
});

test("round trip: appended rows come back in order, duplicates kept, values as float32", (t) => {
  const path = vectorStorePath(scratch(t));
  const rows = [
    { id: "mem_0000000000000001", v: vec(1) },
    { id: "mem_0000000000000002#0", v: Array.from(vec(2)) }, // a plain array is accepted
    { id: "mem_0000000000000001", v: vec(3) }, // duplicate id, newer vector
  ];
  assert.equal(appendVectorRows(path, rows.slice(0, 2)), 2);
  assert.equal(appendVectorRows(path, rows.slice(2), { sync: true }), 1);
  assert.equal(statSync(path).size, VECTOR_HEADER_BYTES + 3 * VECTOR_RECORD_BYTES);

  const store = openVectorStore(path);
  t.after(() => store.close());
  assert.equal(store.records, 3);
  assert.equal(store.tornBytes, 0);
  const seen = [];
  forEachVectorRecord(store, {}, (id, record, offset) => {
    seen.push({ id, v: decodeVector(record), offset });
  });
  assert.deepEqual(seen.map((r) => r.id), rows.map((r) => r.id));
  for (let k = 0; k < rows.length; k++) {
    assert.deepEqual(seen[k].v, Float32Array.from(rows[k].v));
    assert.equal(seen[k].offset, VECTOR_HEADER_BYTES + k * VECTOR_RECORD_BYTES);
  }
});

test("a float64 value is stored as its nearest float32", (t) => {
  const path = vectorStorePath(scratch(t));
  const v = new Array(VECTOR_DIMS).fill(0.1); // 0.1 is not float32-exact
  appendVectorRows(path, [{ id: "mem_00000000000000aa", v }]);
  const store = openVectorStore(path);
  t.after(() => store.close());
  const [got] = readVectorsForIds(store, new Set(["mem_00000000000000aa"]));
  assert.equal(got.v[0], Math.fround(0.1));
  assert.notEqual(got.v[0], 0.1);
});

test("range iteration: [A, B) on record boundaries visits exactly those records", (t) => {
  const path = vectorStorePath(scratch(t));
  const ids = ["a", "b", "c", "d", "e"];
  appendVectorRows(path, ids.map((id, k) => ({ id, v: vec(k) })));
  const store = openVectorStore(path);
  t.after(() => store.close());
  const at = (k) => VECTOR_HEADER_BYTES + k * VECTOR_RECORD_BYTES;

  const middle = [];
  assert.equal(forEachVectorRecord(store, { start: at(1), end: at(4) }, (id) => { middle.push(id); }), 3);
  assert.deepEqual(middle, ["b", "c", "d"]);

  const fromZero = [];
  forEachVectorId(store, { start: 0, end: at(2) }, (id) => { fromZero.push(id); });
  assert.deepEqual(fromZero, ["a", "b"], "start 0 means the first record");

  const tail = [];
  forEachVectorId(store, { start: at(3) }, (id) => { tail.push(id); });
  assert.deepEqual(tail, ["d", "e"]);

  const stopped = [];
  forEachVectorId(store, {}, (id) => { stopped.push(id); return id === "b" ? false : undefined; });
  assert.deepEqual(stopped, ["a", "b"], "returning false stops the scan");

  assert.equal(forEachVectorId(store, { start: at(2), end: at(2) }, () => assert.fail("empty range")), 0);
  assert.throws(() => forEachVectorId(store, { start: at(1) + 1 }, () => {}), code("vector_store_range"));
  assert.throws(() => forEachVectorRecord(store, { end: at(2) - 8 }, () => {}), code("vector_store_range"));
  assert.throws(() => forEachVectorId(store, { end: at(6) }, () => {}), code("vector_store_range"));
  assert.equal(isVectorRecordBoundary(at(0)), true);
  assert.equal(isVectorRecordBoundary(at(0) + 1), false);
  assert.equal(isVectorRecordBoundary(0), false);
});

test("id scan and reads for a set of ids, chunk ids included", (t) => {
  const path = vectorStorePath(scratch(t));
  appendVectorRows(path, [
    { id: "mem_0000000000000001", v: vec(1) },
    { id: "mem_0000000000000002#0", v: vec(2) },
    { id: "mem_0000000000000002#1", v: vec(3) },
    { id: "mem_0000000000000003", v: vec(4) },
  ]);
  const store = openVectorStore(path);
  t.after(() => store.close());
  const ids = [];
  assert.equal(forEachVectorId(store, {}, (id) => { ids.push(id); }), 4);
  assert.deepEqual(ids, ["mem_0000000000000001", "mem_0000000000000002#0", "mem_0000000000000002#1", "mem_0000000000000003"]);

  const got = readVectorsForIds(store, (id) => id.startsWith("mem_0000000000000002#"));
  assert.deepEqual(got.map((r) => r.id), ["mem_0000000000000002#0", "mem_0000000000000002#1"]);
  assert.deepEqual(got[1].v, vec(3));
  assert.deepEqual(readVectorsForIds(store, new Set(["absent"])), []);
});

test("torn tail: readers count whole records and report the torn bytes; appenders refuse", (t) => {
  const path = vectorStorePath(scratch(t));
  appendVectorRows(path, [{ id: "a", v: vec(1) }, { id: "b", v: vec(2) }]);
  appendFileSync(path, encodeVectorRecords([{ id: "c", v: vec(3) }]).subarray(0, 1000));

  const store = openVectorStore(path);
  assert.equal(store.records, 2);
  assert.equal(store.tornBytes, 1000);
  assert.equal(store.dataEnd, VECTOR_HEADER_BYTES + 2 * VECTOR_RECORD_BYTES);
  const ids = [];
  forEachVectorId(store, {}, (id) => { ids.push(id); });
  assert.deepEqual(ids, ["a", "b"], "the partial record is not guessed at");
  store.close();

  const before = readFileSync(path);
  assert.throws(() => openVectorStoreForAppend(path), code("vector_store_torn_tail"));
  assert.throws(() => appendVectorRows(path, [{ id: "d", v: vec(4) }]), code("vector_store_torn_tail"));
  assert.deepEqual(readFileSync(path), before, "a refused append writes nothing");

  assert.deepEqual(vectorStoreLayout(0), { empty: true, records: 0, dataEnd: 0, tornBytes: 0 });
  assert.deepEqual(vectorStoreLayout(10), { empty: false, records: 0, dataEnd: 0, tornBytes: 10 });
  assert.deepEqual(vectorStoreLayout(64), { empty: false, records: 0, dataEnd: 64, tornBytes: 0 });
});

test("bad header: wrong magic, version, dims or record size is refused on open", (t) => {
  const dir = scratch(t);
  const record = encodeVectorRecords([{ id: "a", v: vec(1) }]);
  const mutations = {
    magic: (h) => h.write("NOTAVECS", 0, "latin1"),
    version: (h) => h.writeUInt32LE(2, 8),
    dims: (h) => h.writeUInt32LE(1024, 12),
    recordSize: (h) => h.writeUInt32LE(4160, 16),
    padding: (h) => h.writeUInt8(1, 63),
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const header = encodeVectorStoreHeader();
    mutate(header);
    const path = join(dir, `${name}.f32`);
    writeFileSync(path, Buffer.concat([header, record]));
    assert.throws(() => openVectorStore(path), code("vector_store_bad_header"), name);
    assert.throws(() => openVectorStoreForAppend(path), code("vector_store_bad_header"), name);
    assert.throws(() => checkVectorStoreHeader(header), /header invalid/, name);
  }
  // JSON text (the legacy format under the new name) is not a store either.
  const jsonl = join(dir, "text.f32");
  writeFileSync(jsonl, JSON.stringify({ id: "a", v: Array.from(vec(1)) }) + "\n");
  assert.throws(() => openVectorStore(jsonl), code("vector_store_bad_header"));
});

test("encoder refusals: over-long id, wrong length, non-finite, out of float32 range", (t) => {
  const path = vectorStorePath(scratch(t));
  const ok = "x".repeat(64);
  assert.equal(appendVectorRows(path, [{ id: ok, v: vec(1) }]), 1);
  const sizeAfterOk = statSync(path).size;

  assert.throws(() => appendVectorRows(path, [{ id: "x".repeat(65), v: vec(1) }]), code("vector_store_id_too_long"));
  assert.throws(() => appendVectorRows(path, [{ id: "é".repeat(33), v: vec(1) }]), code("vector_store_id_too_long"), "the limit is bytes, not characters");
  assert.throws(() => appendVectorRows(path, [{ id: "", v: vec(1) }]), code("vector_store_bad_id"));
  assert.throws(() => appendVectorRows(path, [{ id: "a", v: new Float32Array(4095) }]), code("vector_store_bad_length"));
  assert.throws(() => appendVectorRows(path, [{ id: "a", v: [1, 2, 3] }]), code("vector_store_bad_length"));
  for (const badValue of [NaN, Infinity, -Infinity, 1e39, "0.5", null]) {
    const v = Array.from(vec(1));
    v[17] = badValue;
    assert.throws(() => appendVectorRows(path, [{ id: "a", v }]), code("vector_store_non_finite"), String(badValue));
  }
  // A batch with one bad row writes none of its rows.
  assert.throws(
    () => appendVectorRows(path, [{ id: "good", v: vec(2) }, { id: "x".repeat(65), v: vec(3) }]),
    code("vector_store_id_too_long"),
  );
  assert.equal(statSync(path).size, sizeAfterOk, "no refused append changed the file");

  const store = openVectorStore(path);
  t.after(() => store.close());
  const ids = [];
  forEachVectorId(store, {}, (id) => { ids.push(id); });
  assert.deepEqual(ids, [ok], "a full 64-byte id round-trips with no terminator");
  assert.equal(decodeVectorId(Buffer.alloc(VECTOR_ID_BYTES)), null, "an all-NUL id field is not an id");
});

test("missing and empty stores; an unmigrated vectors.jsonl is refused loudly", (t) => {
  const dir = scratch(t);
  const path = vectorStorePath(dir);
  assert.equal(openVectorStore(path, { optional: true }), null);
  assert.throws(() => openVectorStore(path), (e) => e.code === "ENOENT");
  assert.doesNotThrow(() => assertVectorStoreMigrated(path));

  writeFileSync(path, "");
  const empty = openVectorStore(path);
  assert.equal(empty.empty, true);
  assert.equal(forEachVectorId(empty, {}, () => assert.fail("no records")), 0);
  empty.close();

  writeFileSync(join(dir, "vectors.jsonl"), '{"id":"a","v":[]}\n');
  assert.throws(() => assertVectorStoreMigrated(path), code("vector_store_unmigrated"));
  assert.throws(() => openVectorStore(path), /not migrated/, "an empty store beside the legacy file");
  assert.throws(() => openVectorStoreForAppend(path), /not migrated/);
  rmSync(path);
  assert.throws(() => openVectorStore(path, { optional: true }), /not migrated/, "a missing store beside the legacy file");
  assert.throws(() => appendVectorRows(path, [{ id: "a", v: vec(1) }]), /not migrated/);
  assert.equal(statSync(join(dir, "vectors.jsonl")).size, 18, "the legacy file is untouched");

  // Once the packed store holds data the legacy file no longer matters.
  rmSync(join(dir, "vectors.jsonl"));
  appendVectorRows(path, [{ id: "a", v: vec(1) }]);
  writeFileSync(join(dir, "vectors.jsonl"), '{"id":"a","v":[]}\n');
  const store = openVectorStore(path);
  assert.equal(store.records, 1);
  store.close();
});
