import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
test('actual hook and durable drain preserve scoped surfacing identity across interleaved sessions',()=>{
 const home=fs.mkdtempSync(join(tmpdir(),'engagement-identity-')),root=join(home,'memory-system');
 try {
  const env={...process.env,HOME:home,MEMORY_ROOT:root,POLICY_BASE_DIR:join(root,'policy'),STORAGE_BASE_DIR:join(root,'storage'),LEDGERS_BASE_DIR:join(root,'ledgers')};
  delete env.GEMINI_API_KEY;delete env.GEMINI_API_KEYS;
  const p=spawnSync(process.execPath,[new URL('../fixtures/engagement-identity-probe.mjs',import.meta.url).pathname],{env,encoding:'utf8',timeout:30000});
  assert.equal(p.status,0,p.stderr);const result=JSON.parse(p.stdout.trim());assert.equal(result.rows,3);assert.equal(result.interleavedWindowsExact,true);
 } finally {fs.rmSync(home,{recursive:true,force:true});}
});
