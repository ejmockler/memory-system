import {openSync, readSync, closeSync} from 'node:fs';

// Native drains bound both cascade fan-out and ordinary input. Decode only
// complete newline-delimited bytes, so read boundaries never split UTF-8.
export function readNativeSourceBatch(path, start, snapshotEnd, {source = null} = {}) {
  const rows = [];
  const ordinaryBytes = 32 * 1024;
  // Slack's bounded decoder/transaction permits a stamped row up to 64 MiB including its LF.
  // Admit only one exceptional complete first row; other sources keep 2 MiB.
  const maximumRowBytes = (source === 'slack' ? 64 : 2) * 1024 * 1024;
  const chunk = Buffer.alloc(4096);
  let position = start;
  let lineStart = start;
  let completeEnd = start;
  let pieces = [];
  let length = 0;
  const fd = openSync(path, 'r');
  try {
    outer: while (position < snapshotEnd) {
      // Once a batch contains a row, do not read beyond its ordinary budget.
      // A single exceptional first row may use the existing 2 MiB limit.
      const limit = rows.length ? start + ordinaryBytes : lineStart + maximumRowBytes;
      const remaining = Math.min(snapshotEnd, limit) - position;
      if (remaining <= 0) break;
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, remaining), position);
      if (!n) break;
      let offset = 0;
      while (offset < n) {
        const found = chunk.indexOf(10, offset);
        const end = found >= 0 && found < n ? found + 1 : n;
        const part = Buffer.from(chunk.subarray(offset, end));
        pieces.push(part);
        length += part.length;
        position += part.length;
        offset = end;
        if (found < 0 || found >= n) continue;
        if (rows.length && position - start > ordinaryBytes) break outer;
        const line = Buffer.concat(pieces, length).toString('utf8');
        pieces = [];
        length = 0;
        if (line.trim()) {
          let event, parse_error = null;
          try { event = JSON.parse(line); }
          catch (error) { parse_error = error.message || 'parse_error'; }
          rows.push({event, parse_error, offset_start: lineStart, offset_end: position});
        }
        completeEnd = position;
        lineStart = position;
        if (rows.length === 16 || position - start >= ordinaryBytes) break outer;
      }
    }
  } finally { closeSync(fd); }
  return {rows, completeEnd};
}
