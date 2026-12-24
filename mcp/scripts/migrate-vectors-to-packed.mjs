#!/usr/bin/env node
// migrate-vectors-to-packed.mjs — one-time conversion of the JSON-text vector
// sidecar `indices/<model>/vectors.jsonl` into the packed float32 store
// `indices/<model>/vectors.f32` (format owned by ../lib/recall/vector-store.js).
//
//   node mcp/scripts/migrate-vectors-to-packed.mjs --root <memory root> [--model <name>] [--dry-run | --verify]
//
//   --root <dir>   REQUIRED, no default: the memory root holding `indices/`.
//   --model <name> index directory under `indices/` (default qwen3-embedding-8b-fp16).
//   --dry-run      read and validate every source row, report what would be
//                  written (rows, bytes, sha256); write nothing.
//   --verify       re-read BOTH files and check, row by row in order, that the
//                  ids match and every stored value equals Math.fround(source).
//
// The source is streamed and split on the "\n" BYTE (never node:readline, which
// also splits on U+2028/U+2029). Row order and duplicate ids are preserved: one
// source row becomes one record, nothing is deduplicated.
//
// It REFUSES — writing nothing, or removing only its own temp file — when:
//   - a resident append intent (.resident-vector-intent.json) is pending;
//   - `vectors.f32` already exists and is non-empty;
//   - any source row is not `{"id": <string ≤ 64 UTF-8 bytes>, "v": [4096
//     numbers finite as float32]}`, or the file does not end in "\n";
//   - the source changes size or mtime while it is being read.
// A malformed row is never skipped: the count in equals the count out.
//
// The output is written to `vectors.f32.tmp-*`, fsynced, linked into place
// (never over an existing non-empty store), and the directory is fsynced.
// `vectors.jsonl` is opened read-only and is never modified or deleted.

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  LEGACY_VECTOR_FILENAME,
  VECTOR_DIMS,
  VECTOR_ID_BYTES,
  VECTOR_STORE_FILENAME,
  encodeVectorRecords,
  encodeVectorStoreHeader,
  forEachVectorRecord,
  openVectorStore,
} from "../lib/recall/vector-store.js";

const DEFAULT_MODEL = "qwen3-embedding-8b-fp16";
const INTENT_FILENAME = ".resident-vector-intent.json";
const READ_BYTES = 8 * 1024 * 1024;
// One row is ~90 KB of JSON text; a "line" far beyond that is not a row.
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const WRITE_BATCH_RECORDS = 128;

export class MigrationRefused extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "MigrationRefused";
    this.code = code;
    this.detail = detail;
  }
}

function paths(root, model) {
  const indexDir = join(resolve(root), "indices", model);
  return {
    indexDir,
    source: join(indexDir, LEGACY_VECTOR_FILENAME),
    dest: join(indexDir, VECTOR_STORE_FILENAME),
    intent: join(indexDir, INTENT_FILENAME),
  };
}

function sizeOrNull(path) {
  try {
    return lstatSync(path).size;
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

function openSource(source) {
  let fd;
  try {
    fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    throw new MigrationRefused("source_unreadable", `cannot open ${source}: ${e.message}`, { source });
  }
  const st = fstatSync(fd);
  if (!st.isFile()) {
    closeSync(fd);
    throw new MigrationRefused("source_unreadable", `${source} is not a regular file`, { source });
  }
  return { fd, st };
}

function assertSourceUnchanged(fd, before, source) {
  const now = fstatSync(fd);
  if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) {
    throw new MigrationRefused(
      "source_changed",
      `${source} changed while it was being read (size ${before.size} -> ${now.size}); something is still appending`,
      { source, sizeBefore: before.size, sizeAfter: now.size },
    );
  }
}

/** Yield each "\n"-terminated line of `[0, size)` as a Buffer. Splits on the 0x0a byte only. */
function* sourceLines(fd, size, source) {
  const chunk = Buffer.allocUnsafe(READ_BYTES);
  let remainder = null;
  let position = 0;
  while (position < size) {
    const n = readSync(fd, chunk, 0, Math.min(READ_BYTES, size - position), position);
    if (!n) throw new MigrationRefused("source_changed", `${source} ended early at byte ${position} of ${size}`, { source });
    position += n;
    let from = 0;
    let nl;
    while ((nl = chunk.indexOf(0x0a, from)) !== -1 && nl < n) {
      const piece = chunk.subarray(from, nl);
      yield remainder === null ? piece : Buffer.concat([remainder, piece]);
      remainder = null;
      from = nl + 1;
    }
    if (from < n) {
      const rest = Buffer.from(chunk.subarray(from, n));
      remainder = remainder === null ? rest : Buffer.concat([remainder, rest]);
      if (remainder.length > MAX_LINE_BYTES) {
        throw new MigrationRefused("source_malformed", `${source} holds a line over ${MAX_LINE_BYTES} bytes; not a vector row`, { source });
      }
    }
  }
  if (remainder !== null) {
    throw new MigrationRefused(
      "source_unterminated",
      `${source} does not end in a newline (${remainder.length} trailing bytes): a torn or in-flight final row`,
      { source, trailingBytes: remainder.length },
    );
  }
}

/** Parse and validate one source line into `{id, v}`. Never skips: a bad row throws. */
function parseRow(line, rowNumber, source) {
  const bad = (why) =>
    new MigrationRefused("source_malformed", `${source} row ${rowNumber}: ${why}`, { source, row: rowNumber });
  let row;
  try {
    row = JSON.parse(line.toString("utf8"));
  } catch (e) {
    throw bad(`not JSON (${e.message})`);
  }
  if (row === null || typeof row !== "object" || Array.isArray(row)) throw bad("not an object");
  if (typeof row.id !== "string" || row.id.length === 0) throw bad("no string id");
  if (!Array.isArray(row.v) || row.v.length !== VECTOR_DIMS) {
    throw bad(`v has length ${Array.isArray(row.v) ? row.v.length : "n/a"}, expected ${VECTOR_DIMS}`);
  }
  return row;
}

function isExactFloat32(v) {
  for (let i = 0; i < v.length; i++) if (!Object.is(Math.fround(v[i]), v[i])) return false;
  return true;
}

function writeAll(fd, bytes) {
  let used = 0;
  while (used < bytes.length) {
    const n = writeSync(fd, bytes, used, bytes.length - used);
    if (!n) throw new Error("short write to the temp store");
    used += n;
  }
}

function syncDir(dir) {
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Convert `<root>/indices/<model>/vectors.jsonl` to `vectors.f32`. With
 * `dryRun` everything is read, validated and hashed but nothing is written.
 */
export function migrateVectors({ root, model = DEFAULT_MODEL, dryRun = false } = {}) {
  if (typeof root !== "string" || root.length === 0) throw new MigrationRefused("bad_arguments", "--root is required");
  const p = paths(root, model);
  if (existsSync(p.intent)) {
    throw new MigrationRefused(
      "intent_pending",
      `a resident vector append intent is pending at ${p.intent}; let its recovery complete (or resolve it) before migrating`,
      { intent: p.intent },
    );
  }
  const destSize = sizeOrNull(p.dest);
  if (destSize !== null && destSize > 0) {
    throw new MigrationRefused("dest_exists", `${p.dest} already exists (${destSize} bytes); refusing to overwrite it`, { dest: p.dest });
  }

  const { fd: sourceFd, st: before } = openSource(p.source);
  const hash = createHash("sha256");
  const temp = dryRun ? null : `${p.dest}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let tempFd = null;
  let rows = 0;
  let inexactRows = 0;
  let packedBytes = 0;
  let linked = false;
  const emit = (bytes) => {
    hash.update(bytes);
    packedBytes += bytes.length;
    if (tempFd !== null) writeAll(tempFd, bytes);
  };
  try {
    if (temp !== null) tempFd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    // The header is written even for a source with no rows, so the result is
    // a valid (non-empty) store rather than a 0-byte file.
    emit(encodeVectorStoreHeader());
    let batch = [];
    const flush = () => {
      if (batch.length === 0) return;
      emit(Buffer.concat(batch));
      batch = [];
    };
    for (const line of sourceLines(sourceFd, before.size, p.source)) {
      rows += 1;
      const row = parseRow(line, rows, p.source);
      let encoded;
      try {
        // One row per encode call, so a refusal names its row.
        encoded = encodeVectorRecords([row]);
      } catch (e) {
        throw new MigrationRefused("source_malformed", `${p.source} row ${rows}: ${e.message}`, { source: p.source, row: rows });
      }
      if (!isExactFloat32(row.v)) inexactRows += 1;
      batch.push(encoded);
      if (batch.length >= WRITE_BATCH_RECORDS) flush();
    }
    flush();
    assertSourceUnchanged(sourceFd, before, p.source);

    if (tempFd !== null) {
      fsyncSync(tempFd);
      closeSync(tempFd);
      tempFd = null;
      // The checks above are repeated at the moment of publication.
      if (existsSync(p.intent)) throw new MigrationRefused("intent_pending", `an append intent appeared at ${p.intent} during the run`, { intent: p.intent });
      assertSourceUnchanged(sourceFd, before, p.source);
      if (sizeOrNull(p.dest) === 0) unlinkSync(p.dest);
      try {
        linkSync(temp, p.dest); // fails with EEXIST rather than replacing a store
      } catch (e) {
        if (e.code === "EEXIST") throw new MigrationRefused("dest_exists", `${p.dest} appeared during the run; refusing to overwrite it`, { dest: p.dest });
        throw e;
      }
      linked = true;
      unlinkSync(temp);
      syncDir(p.indexDir);
    }
  } catch (e) {
    if (tempFd !== null) closeSync(tempFd);
    if (temp !== null && !linked) {
      try {
        unlinkSync(temp);
      } catch {
        /* never created, or already gone */
      }
    }
    throw e;
  } finally {
    closeSync(sourceFd);
  }

  return {
    mode: dryRun ? "dry-run" : "migrate",
    source: p.source,
    dest: p.dest,
    written: !dryRun,
    source_bytes: before.size,
    rows,
    rows_not_exact_float32: inexactRows,
    packed_bytes: packedBytes,
    packed_sha256: hash.digest("hex"),
  };
}

function sha256OfFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(READ_BYTES);
    let position = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, READ_BYTES, position);
      if (!n) break;
      hash.update(buf.subarray(0, n));
      position += n;
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/**
 * Re-read both files and compare row by row, in order. Returns a report with
 * `ok` false and the first mismatch when they differ; never writes.
 */
export function verifyVectors({ root, model = DEFAULT_MODEL } = {}) {
  if (typeof root !== "string" || root.length === 0) throw new MigrationRefused("bad_arguments", "--root is required");
  const p = paths(root, model);
  const { fd: sourceFd, st: before } = openSource(p.source);
  let store = null;
  let rows = 0;
  let inexactRows = 0;
  let mismatch = null;
  try {
    store = openVectorStore(p.dest);
    const lines = sourceLines(sourceFd, before.size, p.source);
    forEachVectorRecord(store, {}, (id, record, offset) => {
      const next = lines.next();
      if (next.done) {
        mismatch = { row: rows + 1, offset, reason: "the packed store holds more records than the source has rows" };
        return false;
      }
      rows += 1;
      const row = parseRow(next.value, rows, p.source);
      if (id !== row.id) {
        mismatch = { row: rows, offset, reason: "id differs", source_id: row.id, stored_id: id };
        return false;
      }
      let exact = true;
      for (let i = 0; i < VECTOR_DIMS; i++) {
        const want = Math.fround(row.v[i]);
        const got = record.readFloatLE(VECTOR_ID_BYTES + 4 * i);
        if (!Object.is(got, want)) {
          mismatch = { row: rows, offset, reason: "value differs", id, index: i, source: row.v[i], expected: want, stored: got };
          return false;
        }
        if (exact && !Object.is(want, row.v[i])) exact = false;
      }
      if (!exact) inexactRows += 1;
      return undefined;
    });
    if (mismatch === null) {
      const extra = lines.next();
      if (!extra.done) {
        mismatch = { row: rows + 1, reason: "the source has more rows than the packed store holds records" };
      } else if (store.tornBytes !== 0) {
        mismatch = { reason: `the packed store has a torn tail of ${store.tornBytes} bytes` };
      }
    }
    assertSourceUnchanged(sourceFd, before, p.source);
  } finally {
    if (store !== null) store.close();
    closeSync(sourceFd);
  }
  return {
    mode: "verify",
    ok: mismatch === null,
    source: p.source,
    dest: p.dest,
    rows,
    rows_not_exact_float32: inexactRows,
    packed_records: store.records,
    packed_bytes: store.size,
    packed_sha256: sha256OfFile(p.dest),
    ...(mismatch === null ? {} : { mismatch }),
  };
}

const USAGE =
  "usage: migrate-vectors-to-packed.mjs --root <memory root> [--model <name>] [--dry-run | --verify]";

function parseArgs(argv) {
  const out = { root: null, model: DEFAULT_MODEL, dryRun: false, verify: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const valued = (name) => {
      if (a === name) {
        if (i + 1 >= argv.length) throw new MigrationRefused("bad_arguments", `${name} needs a value\n${USAGE}`);
        return argv[++i];
      }
      if (a.startsWith(name + "=")) return a.slice(name.length + 1);
      return undefined;
    };
    let v;
    if ((v = valued("--root")) !== undefined) out.root = v;
    else if ((v = valued("--model")) !== undefined) out.model = v;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--verify") out.verify = true;
    else throw new MigrationRefused("bad_arguments", `unknown argument ${a}\n${USAGE}`);
  }
  if (out.root === null || out.root.length === 0) throw new MigrationRefused("bad_arguments", `--root is required (there is no default)\n${USAGE}`);
  if (out.model.length === 0 || out.model.includes("/") || out.model === "." || out.model === "..") {
    throw new MigrationRefused("bad_arguments", `--model must be a single directory name\n${USAGE}`);
  }
  if (out.dryRun && out.verify) throw new MigrationRefused("bad_arguments", `--dry-run and --verify are separate modes\n${USAGE}`);
  return out;
}

function main() {
  let report;
  try {
    const args = parseArgs(process.argv.slice(2));
    report = args.verify
      ? verifyVectors({ root: args.root, model: args.model })
      : migrateVectors({ root: args.root, model: args.model, dryRun: args.dryRun });
  } catch (e) {
    const code = e && e.code ? e.code : "error";
    process.stderr.write(`REFUSED (${code}): ${e && e.message ? e.message : String(e)}\n`);
    process.exitCode = e instanceof MigrationRefused && e.code === "bad_arguments" ? 2 : 1;
    return;
  }
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (report.mode === "verify" && !report.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
