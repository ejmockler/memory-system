import test from 'node:test';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeScopedRecallContext,readRecallContext,scopedContextPath,surfacingIdentity} from '../../lib/synthesis/engagement-context.js';
import {computeConversationIdHash} from '../../lib/synthesis/damping-log.js';
function fixture(fn) { const dir=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'context-store-'))); try{ fn(dir); } finally {fs.rmSync(dir,{recursive:true,force:true});} }
function payload(c) {return {prior_recall_id:'r-'+c,surfacing_identity:surfacingIdentity(c,'r-'+c,8,3),prior_recall_brief:{recall_id:'r-'+c,surfaced:[]}};}
test('1000 scoped sessions add only one policy parent entry and remain individually bound',()=>fixture(p=>{
 const before=fs.readdirSync(p).length;
 for(let i=0;i<1000;i++)writeScopedRecallContext(p,'s'+i,payload('s'+i));
 assert.equal(fs.readdirSync(p).length,before+1);
 assert.equal(fs.readdirSync(join(p,'recall-contexts')).length,1000);
 assert.deepEqual(readRecallContext(p,'s999'),payload('s999'));
 assert.equal(readRecallContext(p,'foreign'),null);
 assert.equal(fs.statSync(join(p,'recall-contexts')).mode&0o777,0o700);
}));
test('matched legacy flat adoption and global fallback never cross conversation',()=>fixture(p=>{
 fs.writeFileSync(join(p,'recall-context.'+computeConversationIdHash('old')+'.json'),JSON.stringify(payload('old')),{mode:0o600});
 fs.writeFileSync(join(p,'recall-context.json'),JSON.stringify(payload('global')),{mode:0o600});
 assert.deepEqual(readRecallContext(p,'old'),payload('old'));
 assert.deepEqual(readRecallContext(p,'global'),payload('global'));
 assert.equal(readRecallContext(p,'other'),null);
 writeScopedRecallContext(p,'old',payload('old'));
 assert.deepEqual(readRecallContext(p,'old'),payload('old'));
}));
test('unsafe directory and symlink redirects refuse writes and reads',()=>fixture(p=>{
 const outside=join(p,'outside');fs.mkdirSync(outside,{mode:0o700});
 fs.symlinkSync(outside,join(p,'recall-contexts'));
 assert.throws(()=>writeScopedRecallContext(p,'a',payload('a')),/unsafe/);
 assert.throws(()=>readRecallContext(p,'a'),/unsafe/);
 assert.equal(fs.readdirSync(outside).length,0);
 fs.unlinkSync(join(p,'recall-contexts'));fs.mkdirSync(join(p,'recall-contexts'),{mode:0o755});
 assert.throws(()=>writeScopedRecallContext(p,'a',payload('a')),/unsafe/);
 fs.chmodSync(join(p,'recall-contexts'),0o700);
 fs.symlinkSync(join(p,'sentinel'),scopedContextPath(p,'a'));
 assert.equal(readRecallContext(p,'a'),null);
 const alias=join(p,'alias');fs.symlinkSync(outside,alias);
 assert.throws(()=>writeScopedRecallContext(alias,'a',payload('a')),/unsafe/);
}));
test('copied replay policy retains nested identity and writes stay in overlay',()=>fixture(p=>{
 const live=join(p,'live'),overlay=join(p,'overlay');fs.mkdirSync(live,{mode:0o700});
 writeScopedRecallContext(live,'a',payload('a'));
 execFileSync('/bin/cp',['-c','-p','-R',live,overlay]);
 assert.deepEqual(readRecallContext(overlay,'a'),payload('a'));
 writeScopedRecallContext(overlay,'b',payload('b'));
 assert.equal(readRecallContext(live,'b'),null);
}));
test('FIFO is rejected without blocking before file validation',()=>fixture(p=>{
 execFileSync('/usr/bin/mkfifo',[join(p,'recall-context.json')]);
 assert.equal(readRecallContext(p,'a'),null);
}));
test('newer matching flat or global receipt supersedes nested; ambiguous ties refuse',()=>fixture(p=>{
 writeScopedRecallContext(p,'a',payload('a'));
 const nested=scopedContextPath(p,'a');fs.utimesSync(nested,100,100);
 const next={...payload('a'),prior_recall_id:'new',surfacing_identity:surfacingIdentity('a','new',11,3),prior_recall_brief:{recall_id:'new',surfaced:[]}};
 const flat=join(p,'recall-context.'+computeConversationIdHash('a')+'.json');
 fs.writeFileSync(flat,JSON.stringify(next),{mode:0o600});fs.utimesSync(flat,200,200);
 assert.equal(readRecallContext(p,'a').prior_recall_id,'new');
 const global=join(p,'recall-context.json');
 fs.writeFileSync(global,JSON.stringify(payload('foreign')),{mode:0o600});fs.utimesSync(global,300,300);
 assert.equal(readRecallContext(p,'a').prior_recall_id,'new');
 fs.writeFileSync(global,JSON.stringify(payload('a')));fs.utimesSync(global,300,300);
 assert.equal(readRecallContext(p,'a').prior_recall_id,'r-a');
 fs.utimesSync(flat,300,300);assert.equal(readRecallContext(p,'a'),null);
}));
test('normal macOS TMPDIR alias supports writer and reader',()=>{
 const p=fs.mkdtempSync(join(tmpdir(),'context-standard-tmp-'));
 try {writeScopedRecallContext(p,'a',payload('a'));assert.deepEqual(readRecallContext(p,'a'),payload('a'));}
 finally {fs.rmSync(p,{recursive:true,force:true});}
});

test('Darwin root-owned /var and /tmp aliases both preserve writer and reader identity', {skip: process.platform !== 'darwin'},()=>{
 for (const base of ['/var/tmp', '/tmp']) {
  const p=fs.mkdtempSync(join(base,'context-system-alias-'));
  try {
   writeScopedRecallContext(p,'a',payload('a'));
   assert.deepEqual(readRecallContext(p,'a'),payload('a'));
   assert.deepEqual(readRecallContext(fs.realpathSync(p),'a'),payload('a'));
  } finally {fs.rmSync(p,{recursive:true,force:true});}
 }
});
