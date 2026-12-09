import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HnswIndex } from '../../lib/recall/hnsw-index.js';
const make = () => new HnswIndex({ dims: 2, embedding_model_version: 'private-overlay-test', maxElements: 32 });
test('mixed native and exact delta rank, removal, replacement and incremental consolidation', () => {
  const h = make(); h.add('base', [1, 0]); h.addRecovered('delta', [0, 1]);
  assert.equal(h.search([0, 1], 2)[0].memory_id, 'delta');
  assert.deepEqual(h.getVectorByMemoryId('delta'), [0, 1]);
  h.remove('base'); h.addRecovered('base', [-1, 0]);
  assert.equal(h.search([-1, 0], 2)[0].memory_id, 'base');
  const before = h.search([0, 1], 2);
  assert.deepEqual(h.consolidateDelta(1), { completed: 1, remaining: 1 });
  assert.deepEqual(h.search([0, 1], 2), before);
  h.consolidateDelta(1); assert.deepEqual(h.search([0, 1], 2), before);
  h.remove('delta'); h.add('delta', [1, 0]);
  assert.equal(h.search([1, 0], 2)[0].memory_id, 'delta');
});
test('failed consolidation retains searchable delta and retry; save/restart exact vectors', () => {
  const h = make(); h.addRecovered('a', [1, 0]); h.addRecovered('b', [0, 1]);
  const insert = h._nativeInsert.bind(h);
  h._nativeInsert = () => { throw new Error('injected'); };
  assert.throws(() => h.consolidateDelta(1), /injected/);
  assert.equal(h._delta.size, 2); assert.equal(h.search([0, 1], 1)[0].memory_id, 'b');
  h._nativeInsert = insert;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overlay-'));
  try {
    const file = path.join(dir, 'hnsw.bin'); h.save(file);
    const loaded = HnswIndex.load(file);
    assert.equal(loaded.size(), 2);
    assert.deepEqual(loaded.getVectorByMemoryId('b'), [0, 1]);
    assert.equal(loaded.search([0, 1], 1)[0].memory_id, 'b');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('bounded overlay spills before admitting extra rows and rejects invalid vectors', () => {
  const h = make(); h._deltaMaxRows = 2;
  h.addRecovered('a', [1, 0]); h.addRecovered('b', [0, 1]); h.addRecovered('c', [-1, 0]);
  assert.equal(h._delta.size, 2); assert.equal(h.size(), 3);
  assert.equal(h.search([-1, 0], 3)[0].memory_id, 'c');
  assert.throws(() => h.addRecovered('wrong', [1, 0, 0]));
  assert.equal(h.size(), 3);
});
test('mixed ranking matches brute force on small native baseline across mutation and flush', () => {
  const h = make(); const expected = new Map();
  for (let i = 0; i < 24; i++) {
    const angle = i * .24; const v = [Math.cos(angle), Math.sin(angle)];
    (i < 12 ? h.add.bind(h) : h.addRecovered.bind(h))('v' + i, v);
    expected.set('v' + i, Array.from(Float32Array.from(v)));
  }
  h.remove('v2'); expected.delete('v2');
  h.remove('v3'); h.addRecovered('v3', [0, -1]); expected.set('v3', [0, -1]);
  for (const phase of [0, 1]) {
    if (phase) while (h._delta.size) h.consolidateDelta(3);
    for (let i = 0; i < 10; i++) {
      const q = [Math.cos(i * .51317), Math.sin(i * .51317)];
      const exact = [...expected].sort((a, b) => (b[1][0]*q[0]+b[1][1]*q[1])-(a[1][0]*q[0]+a[1][1]*q[1])).slice(0, 5).map(x => x[0]);
      assert.deepEqual(h.search(q, 5).map(x => x.memory_id), exact);
    }
  }
});
test('native insertion followed by failure preserves overlay and deduplicates search on retry', () => {
  const h = make(); h.addRecovered('a', [1, 0]);
  const insert = h._nativeInsert.bind(h);
  h._nativeInsert = (...args) => { insert(...args); throw new Error('after-insert'); };
  assert.throws(() => h.consolidateDelta(1), /after-insert/);
  assert.deepEqual(h.search([1, 0], 3).map(x => x.memory_id), ['a']);
  h._nativeInsert = insert; h.consolidateDelta(1);
  assert.equal(h.size(), 1); assert.equal(h._native.getCurrentCount(), 1);
});
