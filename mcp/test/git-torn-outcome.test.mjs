import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {syncBuiltinESMExports} from 'node:module';
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'git-torn-')));process.env.MEMORY_ROOT=root;process.env.STORAGE_BASE_DIR=path.join(root,'storage');process.env.POLICY_BASE_DIR=path.join(root,'policy');process.env.CONNECTORS_BASE_DIR=path.join(root,'connectors');
const {quarantineRow}=await import('../lib/ingest/quarantine.js');const {GitLogConnector}=await import('../lib/connectors/git-log-local.js');
test('strict quarantine refuses a prior partial durable outcome without concatenation',()=>{
 const row={source:'git-log',source_msg_id:'fixture:torn',raw_content:{text:'synthetic'}};const original=fs.writeSync;let count=0;
 fs.writeSync=(fd,buf,...args)=>{if(++count===1)return original(fd,buf,0,10);throw Object.assign(new Error('injected'),{code:'EIO'});};syncBuiltinESMExports();
 try{assert.throws(()=>quarantineRow(row,'fixture',{requireDurable:true}),e=>e.code==='EIO');}finally{fs.writeSync=original;syncBuiltinESMExports();}
 const dir=path.join(root,'storage/quarantine/git-log'),file=path.join(dir,fs.readdirSync(dir)[0]),before=fs.readFileSync(file);assert.equal(before.length,10);
 assert.throws(()=>quarantineRow(row,'fixture',{requireDurable:true}),e=>e.code==='QUARANTINE_INCOMPLETE_TAIL');assert.deepEqual(fs.readFileSync(file),before);
});
test('strict quarantine rejects zero-progress writes without spinning',()=>{
 const original=fs.writeSync;fs.writeSync=()=>0;syncBuiltinESMExports();
 try{assert.throws(()=>quarantineRow({source:'git-log-zero',source_msg_id:'fixture:zero'},'fixture',{requireDurable:true}),e=>e.code==='QUARANTINE_WRITE_STALLED');}finally{fs.writeSync=original;syncBuiltinESMExports();}
});
test('Git append retries never concatenate onto unknown torn source bytes',async()=>{
 const c=new GitLogConnector({repoRoots:[]}),row={source_msg_id:'fixture:source',raw_content:{text:'synthetic'}};
 c._appendPreparedLedgerBytes=async bytes=>{fs.mkdirSync(path.dirname(c.sourceLedgerPath),{recursive:true});fs.appendFileSync(c.sourceLedgerPath,bytes.subarray(0,17));throw Object.assign(new Error('injected'),{code:'EIO'});};
 await assert.rejects(()=>c.appendLedgerRow(row),e=>e.code==='EIO');const before=fs.readFileSync(c.sourceLedgerPath);
 await assert.rejects(()=>c.appendLedgerRow(row),e=>e.code==='GIT_SOURCE_INCOMPLETE_TAIL');assert.deepEqual(fs.readFileSync(c.sourceLedgerPath),before);
});
test('complete bytes after failed fsync cannot become a durable dedup ACK',async()=>{
 fs.rmSync(path.join(root,'storage/sources/git-log.jsonl'),{force:true});
 const c=new GitLogConnector({repoRoots:[]}),row={source_msg_id:'fixture:sync',raw_content:{text:'synthetic'}};
 const original=fs.fsyncSync;fs.fsyncSync=()=>{throw Object.assign(new Error('injected'),{code:'EIO'});};syncBuiltinESMExports();
 try {
   await assert.rejects(()=>c.appendLedgerRow(row),e=>e.code==='EIO');
   await assert.rejects(()=>c.appendLedgerRow(row),e=>e.code==='EIO');
   await assert.rejects(()=>new GitLogConnector({repoRoots:[]}).appendLedgerRow(row),e=>e.code==='EIO');
 }finally{fs.fsyncSync=original;syncBuiltinESMExports();}
 const r=await new GitLogConnector({repoRoots:[]}).appendLedgerRow(row);assert.equal(r.appended,false);
 assert.equal(fs.readFileSync(c.sourceLedgerPath,'utf8').trim().split('\n').length,1);
});
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
