import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
const moduleURL=new URL('../../lib/tools/distill-promote-fact.js',import.meta.url).href;
const walURL=new URL('../../lib/recall/index-wal.js',import.meta.url).href;
const configURL=new URL('../../lib/validation.js',import.meta.url).href;
const child=`
import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
const mode=process.env.FIXTURE_MODE;const names=new Map();let ledgerSyncs=0;let fired=false;
const open=fs.openSync,close=fs.closeSync,write=fs.writeSync,sync=fs.fsyncSync,rename=fs.renameSync,unlink=fs.unlinkSync;
fs.openSync=function(p,...args){if(mode==='wal-failure'&&String(p).endsWith('/index-wal.jsonl')){const e=Error('private injected WAL I/O failure');e.code='EIO';throw e;}const fd=open(p,...args);names.set(fd,String(p));return fd;};
fs.closeSync=function(fd){names.delete(fd);return close(fd);};
fs.writeSync=function(fd,b,...args){if(mode==='recover-interleave'&&!fired&&names.get(fd)?.endsWith('/memory.jsonl')){fired=true;const foreign=Buffer.from(JSON.stringify({id:'racing-manual'})+String.fromCharCode(10));write(fd,foreign,0,foreign.length);}if(mode==='partial-ledger'&&!fired&&names.get(fd)?.endsWith('/memory.jsonl')){fired=true;write(fd,b,args[0],Math.floor(args[1]/2));process.kill(process.pid,'SIGKILL');}return write(fd,b,...args);};
fs.fsyncSync=function(fd){const name=names.get(fd)||'';if(name.endsWith('/memory.jsonl')){ledgerSyncs++;if(mode==='before-ledger-fsync'&&fs.fstatSync(fd).size>0)process.kill(process.pid,'SIGKILL');}const result=sync(fd);if(mode==='after-wal-fsync'&&name.endsWith('/index-wal.jsonl'))process.kill(process.pid,'SIGKILL');return result;};
fs.renameSync=function(a,b){if(mode==='before-intent-rename'&&String(b).includes('/source-promotion-pending/'))process.kill(process.pid,'SIGKILL');const r=rename(a,b);if(mode==='after-intent'&&String(b).includes('/source-promotion-pending/')&&String(b).endsWith('.json'))process.kill(process.pid,'SIGKILL');return r;};
fs.unlinkSync=function(p){if(mode==='before-retire'&&String(p).includes('/source-promotion-pending/')&&String(p).endsWith('.json'))process.kill(process.pid,'SIGKILL');return unlink(p);};
syncBuiltinESMExports();
const promote=await import(${JSON.stringify(moduleURL)});const {CAPS}=await import(${JSON.stringify(configURL)});
if(mode.startsWith('recover')){const result=promote.recoverSourcePromotions();console.log(JSON.stringify({recovered:result.length,ledgerSyncs}));}
else {try {await promote.promoteSourceRow({source:'git-log',event:{id:'private-event',source_msg_id:'private-source',ts:'2026-11-21T00:00:00Z',raw_content:{subject:'private durable promotion fixture'},source_policy:{consent_basis:'first_party'}},salience:{decision:'PROMOTE',score:0.8,embedding_4096:process.env.FIXTURE_NO_VECTOR==='1'?null:Array.from({length:4096},(_,i)=>i===0?1:0)}});console.log(JSON.stringify({ok:true}));}catch(e){console.log(JSON.stringify({error:e.code}));process.exitCode=2;}}
`;
function setup(){const root=fs.mkdtempSync(join(tmpdir(),'promotion-durable-'));const env={...process.env,HOME:root,TMPDIR:root,MEMORY_ROOT:root};for(const[k,v]of Object.entries({POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',TELEMETRY_BASE_DIR:'telemetry'})){env[k]=join(root,v);fs.mkdirSync(env[k],{recursive:true});}return{root,env};}
function run(c,mode){return spawnSync(process.execPath,['--input-type=module','-e',child],{env:{...c.env,FIXTURE_MODE:mode},encoding:'utf8',timeout:20000,maxBuffer:256*1024});}
function rows(c){return fs.readFileSync(join(c.root,'ledgers/memory.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);}
function inspect(c){const code=`const {CAPS}=await import(${JSON.stringify(configURL)});const w=await import(${JSON.stringify(walURL)});const a=[];const result=w.readWalTail(process.env.MEMORY_ROOT+'/indices/'+CAPS.ACTIVE_EMBED_MODEL_VERSION,{afterSeq:0,fromOffset:0},r=>a.push(r));console.log(JSON.stringify({records:a,error:result.error}));`;const r=spawnSync(process.execPath,['--input-type=module','-e',code],{env:c.env,encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout.trim());}
for(const mode of ['after-intent','partial-ledger','before-ledger-fsync','after-wal-fsync','before-retire','wal-failure'])test(`real promotion recovers ${mode} without losing vector or duplicating fact`,()=>{
 const c=setup();try{const first=run(c,mode);if(mode==='wal-failure'){assert.equal(first.status,2,first.stderr);assert.equal(JSON.parse(first.stdout).error,'SOURCE_PROMOTION_DURABILITY');}else assert.equal(first.signal,'SIGKILL',first.stderr);
 const intents=fs.readdirSync(join(c.root,'storage/source-promotion-pending')).filter(x=>x.endsWith('.json'));assert.equal(intents.length,1);
 const old=JSON.parse(fs.readFileSync(join(c.root,'storage/source-promotion-pending',intents[0]),'utf8')).payload;
 // Actual WAL writer crash can leave its append mutex. Existing lock policy
 // requires dead owner plus age; age ONLY this private fixture lock.
 const indexRoot=join(c.root,'indices');if(fs.existsSync(indexRoot))for(const m of fs.readdirSync(indexRoot))for(const f of fs.readdirSync(join(indexRoot,m)))if(f.includes('lock')){const time=new Date(Date.now()-120000);fs.utimesSync(join(indexRoot,m,f),time,time);}
 const recovered=run(c,'recover');assert.equal(recovered.status,0,recovered.stderr);const proof=JSON.parse(recovered.stdout);assert.equal(proof.recovered,1);assert.ok(proof.ledgerSyncs>=1);assert.equal(rows(c).length,1);assert.equal(rows(c)[0].id,old.id);
 const journal=inspect(c);assert.equal(journal.error,null);assert.ok(journal.records.length>=1);assert.ok(journal.records.every(r=>r.fact_id===old.id));assert.deepEqual(journal.records.at(-1).vector,old.index.add.vector);
 assert.equal(run(c,'recover').status,0);assert.equal(rows(c).length,1);assert.equal(fs.readdirSync(join(c.root,'storage/source-promotion-pending')).filter(x=>x.endsWith('.json')).length,0);
 assert.equal(fs.statSync(join(c.root,'storage/source-promotion-pending')).mode&0o077,0);
 }finally{fs.rmSync(c.root,{recursive:true,force:true});}
});
test('replaced ledger fails closed and retains intent',()=>{const c=setup();try{assert.equal(run(c,'wal-failure').status,2);const p=join(c.root,'ledgers/memory.jsonl');fs.renameSync(p,p+'.old');fs.writeFileSync(p,'',{mode:0o600});assert.notEqual(run(c,'recover').status,0);assert.equal(fs.statSync(p).size,0);assert.equal(fs.readdirSync(join(c.root,'storage/source-promotion-pending')).filter(x=>x.endsWith('.json')).length,1);}finally{fs.rmSync(c.root,{recursive:true,force:true});}});
test('death before intent rename leaves no target writes and recovery durably removes orphan',()=>{
 const c=setup();try{
  assert.equal(run(c,'before-intent-rename').signal,'SIGKILL');
  const dir=join(c.root,'storage/source-promotion-pending');
  assert.equal(fs.readdirSync(dir).filter(x=>x.endsWith('.tmp')).length,1);
  assert.equal(fs.statSync(join(c.root,'ledgers/memory.jsonl')).size,0);
  const recovered=run(c,'recover');assert.equal(recovered.status,0,recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).recovered,0);assert.deepEqual(fs.readdirSync(dir),[]);
  assert.equal(run(c,'normal').status,0);assert.equal(rows(c).length,1);
 }finally{fs.rmSync(c.root,{recursive:true,force:true});}
});
test('oversized unterminated suffix is refused without concatenating beyond budget or changing ledger',()=>{
 const c=setup();try{
  assert.equal(run(c,'after-intent').signal,'SIGKILL');
  const path=join(c.root,'ledgers/memory.jsonl');
  fs.writeFileSync(path,Buffer.alloc(16*1024*1024+65536,120));
  const before=fs.readFileSync(path);
  const result=run(c,'recover');assert.notEqual(result.status,0);assert.match(result.stderr,/record exceeds recovery limit/);
  assert.deepEqual(fs.readFileSync(path),before);
  assert.equal(fs.readdirSync(join(c.root,'storage/source-promotion-pending')).filter(x=>x.endsWith('.json')).length,1);
 }finally{fs.rmSync(c.root,{recursive:true,force:true});}
});
test('recovery preserves unrelated complete rows before its identifiable partial prefix',()=>{
 const c=setup();try{
  assert.equal(run(c,'after-intent').signal,'SIGKILL');
  const dir=join(c.root,'storage/source-promotion-pending');
  const p=JSON.parse(fs.readFileSync(join(dir,fs.readdirSync(dir)[0]),'utf8')).payload;
  const unrelated=JSON.stringify({id:'manual-other',content:'private fixture'})+'\n';
  const ledger=join(c.root,'ledgers/memory.jsonl');
  fs.writeFileSync(ledger,unrelated+p.row.slice(0,Math.floor(p.row.length/2)));
  const recovered=run(c,'recover');assert.equal(recovered.status,0,recovered.stderr);
  assert.equal(fs.readFileSync(ledger,'utf8'),unrelated+p.row);
 }finally{fs.rmSync(c.root,{recursive:true,force:true});}
});
test('generic short prefix and interleaved foreign row fail closed without rewriting bytes',()=>{
 for(const suffix of ['{"id":', '{"id":"foreign"}\n']){
  const c=setup();try{
   assert.equal(run(c,'partial-ledger').signal,'SIGKILL');
   const ledger=join(c.root,'ledgers/memory.jsonl');
   if(suffix==='{"id":')fs.writeFileSync(ledger,suffix);else fs.appendFileSync(ledger,suffix);
   const before=fs.readFileSync(ledger);const result=run(c,'recover');assert.notEqual(result.status,0);
   assert.deepEqual(fs.readFileSync(ledger),before);
  }finally{fs.rmSync(c.root,{recursive:true,force:true});}
 }
});
test('external append after final fstat during partial completion cannot falsely acknowledge WAL',()=>{
 const c=setup();try{
  assert.equal(run(c,'partial-ledger').signal,'SIGKILL');
  const ledger=join(c.root,'ledgers/memory.jsonl');const before=fs.readFileSync(ledger);
  const result=run(c,'recover-interleave');assert.notEqual(result.status,0);assert.match(result.stderr,/append interleaved/);
  const after=fs.readFileSync(ledger);assert.deepEqual(after.subarray(0,before.length),before);
  assert.ok(after.includes(Buffer.from('racing-manual')));
  assert.equal(fs.readdirSync(join(c.root,'storage/source-promotion-pending')).filter(x=>x.endsWith('.json')).length,1);
  const journal=inspect(c);assert.equal(journal.records.length,0);
 }finally{fs.rmSync(c.root,{recursive:true,force:true});}
});

for (const boundary of ['after-intent', 'before-retire']) {
  test(`null-vector queue publication recovers exactly once across ${boundary}`, () => {
    const c = setup();
    try {
      c.env.FIXTURE_NO_VECTOR = '1';
      c.env.MEMORY_BM25_DECOUPLE_EMBED = '1';
      assert.equal(run(c, boundary).signal, 'SIGKILL');
      const queue = join(c.root, 'policy/re-embed-sweep.jsonl');
      assert.equal(fs.statSync(queue).size > 0, boundary === 'before-retire');
      assert.equal(run(c, 'recover').status, 0);
      assert.equal(run(c, 'recover').status, 0);
      const facts = rows(c);
      assert.equal(facts.length, 1);
      const requests = fs.readFileSync(queue, 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(requests, [{fact_id: facts[0].id, ts: facts[0].ts}]);
      assert.equal(inspect(c).records.at(-1).fact_id, facts[0].id);
    } finally { fs.rmSync(c.root, {recursive: true, force: true}); }
  });
}

for (const failure of ['replaced', 'foreign', 'short-prefix', 'identified-prefix']) {
  test(`repair queue recovery handles ${failure} without losing its intent`, () => {
    const c = setup();
    try {
      c.env.FIXTURE_NO_VECTOR = '1';
      assert.equal(run(c, 'after-intent').signal, 'SIGKILL');
      const queue = join(c.root, 'policy/re-embed-sweep.jsonl');
      const dir = join(c.root, 'storage/source-promotion-pending');
      const intent = JSON.parse(fs.readFileSync(join(dir, fs.readdirSync(dir)[0]))).payload;
      const row = {fact_id: intent.id, ts: JSON.parse(intent.row).ts};
      if (failure === 'replaced') {
        fs.renameSync(queue, queue + '.old');
        fs.writeFileSync(queue, '');
      } else {
        const prefix = failure === 'foreign' ? '{"other":true}\n' :
          failure === 'short-prefix' ? '{"fact_id":' : JSON.stringify(row).slice(0, -4);
        fs.appendFileSync(queue, prefix);
      }
      const before = fs.readFileSync(queue);
      const recovered = run(c, 'recover');
      if (failure === 'identified-prefix') {
        assert.equal(recovered.status, 0, recovered.stderr);
        assert.equal(fs.readFileSync(queue, 'utf8'), JSON.stringify(row) + '\n');
      } else {
        assert.notEqual(recovered.status, 0);
        assert.deepEqual(fs.readFileSync(queue), before);
        assert.equal(fs.readdirSync(dir).length, 1);
      }
    } finally { fs.rmSync(c.root, {recursive: true, force: true}); }
  });
}
