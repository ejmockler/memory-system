// mcp/lib/recall/vector-store.js
//
// The packed rebuild vector store, `indices/<model>/vectors.f32`. This module
// is the ONLY place that knows the byte layout; every writer and reader goes
// through it.
//
// LAYOUT (all integers and floats little-endian):
//
//   header   64 bytes
//     [0..8)    magic  "MEMVECF1"
//     [8..12)   u32 format version   (1)
//     [12..16)  u32 dims             (4096)
//     [16..20)  u32 record size      (16448)
//     [20..24)  u32 id field size    (64)
//     [24..64)  zero
//   records  16,448 bytes each, back to back, append-only
//     [0..64)      id, UTF-8, NUL-padded (1..64 bytes, no NUL inside the id)
//     [64..16448)  4096 float32
//
// A valid file is either EMPTY (0 bytes: created, nothing appended yet) or a
// header followed by whole records. Anything else is a TORN TAIL: it is
// measured (`tornBytes`) and reported, never repaired or guessed at here.
// Writers refuse to append behind a torn tail. Read-only scanners see the
// complete records and the torn byte count.
//
// MEMORY: nothing here reads the file whole. Readers hold one record buffer
// (16 KiB) or one id field (64 B) at a time.
//
// WRITERS: every append is whole records in ONE write call on an O_APPEND
// descriptor. Writers are serialized by the callers (reembed-drain.lock); the
// header is written with the first records, so two unserialized first writers
// on an empty file would be detected afterwards as a torn tail, not hidden.
//
// LEGACY: `vectors.jsonl` is the pre-migration format. It is never read here.
// If it exists while `vectors.f32` is missing or empty, the migration
// (mcp/scripts/migrate-vectors-to-packed.mjs) has not been run and
// `assertVectorStoreMigrated` throws instead of letting a caller start empty.

import {
  openSync, closeSync, readSync, writeSync, fstatSync, fsyncSync, lstatSync, constants,
} from "node:fs";
import { dirname, join } from "node:path";
import { endianness } from "node:os";

export const VECTOR_STORE_FILENAME = "vectors.f32";
export const LEGACY_VECTOR_FILENAME = "vectors.jsonl";
export const VECTOR_STORE_MAGIC = "MEMVECF1";
export const VECTOR_STORE_VERSION = 1;
export const VECTOR_DIMS = 4096;
export const VECTOR_ID_BYTES = 64;
export const VECTOR_HEADER_BYTES = 64;
export const VECTOR_RECORD_BYTES = VECTOR_ID_BYTES + 4 * VECTOR_DIMS; // 16,448

const HOST_LITTLE_ENDIAN = endianness() === "LE";

export class VectorStoreError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "VectorStoreError";
    this.code = code;
    this.detail = detail;
  }
}

export function vectorStorePath(indexDir) {
  return join(indexDir, VECTOR_STORE_FILENAME);
}

function sizeOrNull(path) {
  try {
    return lstatSync(path).size;
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
}

/**
 * Throw `vector_store_unmigrated` when the legacy `vectors.jsonl` sits beside
 * a missing or empty packed store. Call wherever a missing store would
 * otherwise be treated as "no vectors yet".
 */
export function assertVectorStoreMigrated(storePath) {
  const size = sizeOrNull(storePath);
  if (size !== null && size > 0) return;
  const legacy = join(dirname(storePath), LEGACY_VECTOR_FILENAME);
  if (sizeOrNull(legacy) === null) return;
  throw new VectorStoreError(
    "vector_store_unmigrated",
    `vector store not migrated: ${legacy} exists but ${storePath} is ${size === null ? "missing" : "empty"}. ` +
      "Run mcp/scripts/migrate-vectors-to-packed.mjs --root <memory root> before starting anything that " +
      "reads or appends vectors.",
    { storePath, legacy },
  );
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

export function encodeVectorStoreHeader() {
  const header = Buffer.alloc(VECTOR_HEADER_BYTES);
  header.write(VECTOR_STORE_MAGIC, 0, "latin1");
  header.writeUInt32LE(VECTOR_STORE_VERSION, 8);
  header.writeUInt32LE(VECTOR_DIMS, 12);
  header.writeUInt32LE(VECTOR_RECORD_BYTES, 16);
  header.writeUInt32LE(VECTOR_ID_BYTES, 20);
  return header;
}

const HEADER = encodeVectorStoreHeader();

/** Throw `vector_store_bad_header` unless `buf` starts with this format's header. */
export function checkVectorStoreHeader(buf, path = null) {
  if (buf.length < VECTOR_HEADER_BYTES || !buf.subarray(0, VECTOR_HEADER_BYTES).equals(HEADER)) {
    throw new VectorStoreError(
      "vector_store_bad_header",
      `vector store header invalid${path ? ` at ${path}` : ""}: expected magic ${VECTOR_STORE_MAGIC}, ` +
        `version ${VECTOR_STORE_VERSION}, dims ${VECTOR_DIMS}, record size ${VECTOR_RECORD_BYTES}`,
      { path },
    );
  }
}

function encodeId(id, target, offset) {
  if (typeof id !== "string" || id.length === 0 || id.includes("\0")) {
    throw new VectorStoreError("vector_store_bad_id", "vector id must be a non-empty string without NUL");
  }
  const bytes = Buffer.from(id, "utf8");
  if (bytes.length > VECTOR_ID_BYTES) {
    throw new VectorStoreError(
      "vector_store_id_too_long",
      `vector id is ${bytes.length} bytes; the id field holds ${VECTOR_ID_BYTES}`,
      { id },
    );
  }
  if (bytes.toString("utf8") !== id) {
    throw new VectorStoreError("vector_store_bad_id", "vector id is not well-formed UTF-8", { id });
  }
  bytes.copy(target, offset);
}

/**
 * Encode `[{id, v}]` into whole records. Refuses an id over 64 bytes, a vector
 * that is not exactly 4096 long, and any component that is not finite as a
 * float32 (so a float64 beyond float32 range is refused, not stored as Inf).
 */
export function encodeVectorRecords(rows) {
  const out = Buffer.alloc(rows.length * VECTOR_RECORD_BYTES);
  const floats = new Float32Array(VECTOR_DIMS);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const base = r * VECTOR_RECORD_BYTES;
    encodeId(row && row.id, out, base);
    const v = row.v;
    if (!v || typeof v.length !== "number" || v.length !== VECTOR_DIMS) {
      throw new VectorStoreError(
        "vector_store_bad_length",
        `vector for ${row.id} has length ${v && typeof v.length === "number" ? v.length : "n/a"}; expected ${VECTOR_DIMS}`,
        { id: row.id },
      );
    }
    for (let i = 0; i < VECTOR_DIMS; i++) {
      const x = v[i];
      if (typeof x !== "number") {
        throw new VectorStoreError("vector_store_non_finite", `vector for ${row.id} has a non-number at ${i}`, { id: row.id, index: i });
      }
      floats[i] = x;
      if (!Number.isFinite(floats[i])) {
        throw new VectorStoreError("vector_store_non_finite", `vector for ${row.id} is not finite as float32 at ${i}`, { id: row.id, index: i });
      }
    }
    const at = base + VECTOR_ID_BYTES;
    if (HOST_LITTLE_ENDIAN) {
      Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).copy(out, at);
    } else {
      for (let i = 0; i < VECTOR_DIMS; i++) out.writeFloatLE(floats[i], at + 4 * i);
    }
  }
  return out;
}

/** The id held in a 64-byte id field, or null when the field is not a valid id. */
export function decodeVectorId(buf, offset = 0) {
  const field = buf.subarray(offset, offset + VECTOR_ID_BYTES);
  if (field.length !== VECTOR_ID_BYTES) return null;
  let end = field.indexOf(0);
  if (end === -1) end = VECTOR_ID_BYTES;
  if (end === 0) return null;
  for (let i = end + 1; i < VECTOR_ID_BYTES; i++) if (field[i] !== 0) return null;
  const id = field.toString("utf8", 0, end);
  // A lossy decode means the bytes were not UTF-8; refuse rather than rename.
  if (Buffer.byteLength(id, "utf8") !== end || id.includes("�")) return null;
  return id;
}

/** A fresh Float32Array holding the 4096 components of the record at `offset`. */
export function decodeVector(buf, offset = 0) {
  const out = new Float32Array(VECTOR_DIMS);
  const at = offset + VECTOR_ID_BYTES;
  if (HOST_LITTLE_ENDIAN) {
    Buffer.from(out.buffer).set(buf.subarray(at, at + 4 * VECTOR_DIMS));
  } else {
    for (let i = 0; i < VECTOR_DIMS; i++) out[i] = buf.readFloatLE(at + 4 * i);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/**
 * Pure size arithmetic. `dataEnd` is the end of the last whole record;
 * `tornBytes` is whatever lies past it (a partial header counts as torn).
 */
export function vectorStoreLayout(size) {
  if (size === 0) return { empty: true, records: 0, dataEnd: 0, tornBytes: 0 };
  if (size < VECTOR_HEADER_BYTES) return { empty: false, records: 0, dataEnd: 0, tornBytes: size };
  const records = Math.floor((size - VECTOR_HEADER_BYTES) / VECTOR_RECORD_BYTES);
  const dataEnd = VECTOR_HEADER_BYTES + records * VECTOR_RECORD_BYTES;
  return { empty: false, records, dataEnd, tornBytes: size - dataEnd };
}

/** True when `offset` is the start of the header's first record or of any later record. */
export function isVectorRecordBoundary(offset) {
  return Number.isSafeInteger(offset) && offset >= VECTOR_HEADER_BYTES &&
    (offset - VECTOR_HEADER_BYTES) % VECTOR_RECORD_BYTES === 0;
}

function readExact(fd, buf, length, position) {
  let used = 0;
  while (used < length) {
    const n = readSync(fd, buf, used, length - used, position + used);
    if (!n) throw new VectorStoreError("vector_store_short_read", `vector store short read at ${position + used}`);
    used += n;
  }
}

function writeAll(fd, bytes) {
  let used = 0;
  while (used < bytes.length) {
    const n = writeSync(fd, bytes, used, bytes.length - used);
    if (!n) throw new VectorStoreError("vector_store_short_write", "vector store short write");
    used += n;
  }
}

function describe(fd, path) {
  const stat = fstatSync(fd);
  if (!stat.isFile()) throw new VectorStoreError("vector_store_not_regular", `vector store is not a regular file: ${path}`, { path });
  const layout = vectorStoreLayout(stat.size);
  if (stat.size >= VECTOR_HEADER_BYTES) {
    const head = Buffer.alloc(VECTOR_HEADER_BYTES);
    readExact(fd, head, VECTOR_HEADER_BYTES, 0);
    checkVectorStoreHeader(head, path);
  }
  return { fd, path, stat, size: stat.size, ...layout };
}

/**
 * Open read-only and validate the header. The returned handle is a snapshot
 * of the size at open: `{fd, path, stat, size, empty, records, dataEnd,
 * tornBytes, close()}`. With `optional`, a missing file returns null — unless
 * the legacy file is present, which throws `vector_store_unmigrated`.
 */
export function openVectorStore(path, { optional = false } = {}) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    if (e.code === "ENOENT") {
      assertVectorStoreMigrated(path);
      if (optional) return null;
    }
    throw e;
  }
  try {
    const handle = describe(fd, path);
    if (handle.empty) assertVectorStoreMigrated(path);
    handle.close = () => closeSync(fd);
    return handle;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

function resolveRange(handle, start, end) {
  const from = start === undefined || start === null || start === 0 ? VECTOR_HEADER_BYTES : start;
  const to = end === undefined || end === null ? handle.dataEnd : end;
  if (handle.empty || handle.dataEnd === 0) {
    if ((start ?? 0) === 0 && (end ?? 0) === 0) return { from: 0, to: 0 };
    throw new VectorStoreError("vector_store_range", "vector store range lies outside an empty store", { start, end });
  }
  if (!isVectorRecordBoundary(from) || !isVectorRecordBoundary(to)) {
    throw new VectorStoreError(
      "vector_store_range",
      `vector store range [${start}, ${end}) does not fall on record boundaries`,
      { start, end },
    );
  }
  if (to < from || to > handle.dataEnd) {
    throw new VectorStoreError("vector_store_range", `vector store range [${from}, ${to}) lies outside the whole records`, { start, end });
  }
  return { from, to };
}

/**
 * Visit the id of every whole record in `[start, end)` reading ONLY the id
 * fields. `start`/`end` are byte offsets on record boundaries (`start` 0 means
 * "from the first record"; defaults cover every whole record). `fn(id,
 * offset)` gets a null id for a field that is not a valid id; returning false
 * stops the scan. Returns the number of records visited.
 */
export function forEachVectorId(handle, { start, end } = {}, fn) {
  const { from, to } = resolveRange(handle, start, end);
  // Many id fields per read would mean reading the vectors between them; one
  // 64-byte positioned read per record keeps the scan at ids only.
  const field = Buffer.alloc(VECTOR_ID_BYTES);
  let visited = 0;
  for (let offset = from; offset < to; offset += VECTOR_RECORD_BYTES) {
    readExact(handle.fd, field, VECTOR_ID_BYTES, offset);
    visited++;
    if (fn(decodeVectorId(field), offset) === false) break;
  }
  return visited;
}

/**
 * Visit every whole record in `[start, end)` (same range rules as
 * `forEachVectorId`). `fn(id, record, offset)`: `record` is the reused
 * 16,448-byte buffer — valid only during the call; use `decodeVector(record)`
 * for a copy of the components. Returning false stops. Returns records visited.
 */
export function forEachVectorRecord(handle, { start, end } = {}, fn) {
  const { from, to } = resolveRange(handle, start, end);
  const record = Buffer.alloc(VECTOR_RECORD_BYTES);
  let visited = 0;
  for (let offset = from; offset < to; offset += VECTOR_RECORD_BYTES) {
    readExact(handle.fd, record, VECTOR_RECORD_BYTES, offset);
    visited++;
    if (fn(decodeVectorId(record), record, offset) === false) break;
  }
  return visited;
}

/** Read the single whole record at `offset` into a fresh buffer. */
export function readVectorRecordAt(handle, offset) {
  resolveRange(handle, offset, offset + VECTOR_RECORD_BYTES);
  const record = Buffer.alloc(VECTOR_RECORD_BYTES);
  readExact(handle.fd, record, VECTOR_RECORD_BYTES, offset);
  return record;
}

/**
 * Vectors for the records whose id satisfies `wants(id)`, in file order,
 * duplicates included: `[{id, v: Float32Array, offset}]`. Two passes — ids
 * only, then the matching records — so memory is bounded by the matches.
 */
export function readVectorsForIds(handle, wants) {
  const test = wants instanceof Set ? (id) => wants.has(id) : wants;
  const offsets = [];
  forEachVectorId(handle, {}, (id, offset) => {
    if (id !== null && test(id)) offsets.push(offset);
  });
  return offsets.map((offset) => {
    const record = readVectorRecordAt(handle, offset);
    return { id: decodeVectorId(record), v: decodeVector(record), offset };
  });
}

// ---------------------------------------------------------------------------
// Appending
// ---------------------------------------------------------------------------

/**
 * Open (creating if absent) for append and validate: empty, or a good header
 * followed by whole records. A torn tail throws `vector_store_torn_tail`.
 * Returns the read handle shape plus `append(rows)`, `sync()`, `close()`.
 */
export function openVectorStoreForAppend(path) {
  assertVectorStoreMigrated(path);
  const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const handle = describe(fd, path);
    if (handle.tornBytes !== 0) {
      throw new VectorStoreError(
        "vector_store_torn_tail",
        `vector store ${path} has a torn tail of ${handle.tornBytes} bytes after ${handle.records} whole records; ` +
          "refusing to append behind it",
        { path, tornBytes: handle.tornBytes, records: handle.records },
      );
    }
    let headerNeeded = handle.empty;
    handle.append = (rows) => {
      if (!rows.length) return 0;
      const records = encodeVectorRecords(rows);
      // Header and first records go out in one write so a crash cannot leave
      // a header-less prefix that looks like data.
      writeAll(fd, headerNeeded ? Buffer.concat([HEADER, records]) : records);
      headerNeeded = false;
      return rows.length;
    };
    handle.sync = () => fsyncSync(fd);
    handle.close = () => closeSync(fd);
    return handle;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

/** Append `[{id, v}]` as whole records. Creates the store (with header) if absent. */
export function appendVectorRows(path, rows, { sync = false } = {}) {
  if (!rows.length) return 0;
  const handle = openVectorStoreForAppend(path);
  try {
    const n = handle.append(rows);
    if (sync) handle.sync();
    return n;
  } finally {
    handle.close();
  }
}
