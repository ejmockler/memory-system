import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, {spawnSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'git-dedup-hold-')));
for(const [key,sub] of Object.entries({MEMORY_ROOT:'',POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',CONNECTORS_BASE_DIR:'connectors'})) {
  process.env[key]=path.join(root,sub);fs.mkdirSync(process.env[key],{recursive:true});
}
const {GitLogConnector}=await import('../lib/connectors/git-log-local.js');
const group=path.join(root,'repos');
const repos=['a','b'].map(n=>path.join(group,n));
function git(repo,...args) {
  const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_COMMITTER_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_EMAIL:'fixture@example.test'}});
  assert.equal(r.status,0,r.stderr);return r.stdout.trim();
}
for(const repo of repos) {fs.mkdirSync(repo,{recursive:true});git(repo,'init','-q');git(repo,'commit','--allow-empty','-qm','Implement first durable parser action');}
const make=()=>new GitLogConnector({repoRoots:[group],walkDepth:1,operatorEmails:['fixture@example.test'],classifyBypass:true});
let source;
const rows=()=>fs.readFileSync(source,'utf8').trim().split('\n').map(JSON.parse);
test('ordinary source beyond both tail bounds retains exact membership without repeated scans',async()=>{
 const c=make();assert.equal((await c.pollOnce()).appended,2);source=c.sourceLedgerPath;
 for(let i=0;i<300;i++)await c.appendLedgerRow({source_msg_id:`fixture:filler:${i}`,raw_content:{text:'x'.repeat(8000)}});
 assert(fs.statSync(source).size>2*1024*1024);
 const fresh=make();let builds=0;const build=fresh._buildDedupSet.bind(fresh);fresh._buildDedupSet=()=>{builds++;return build();};
 assert.equal((await fresh.appendLedgerRow({source_msg_id:rows()[0].source_msg_id})).appended,false);
 assert.equal((await fresh.appendLedgerRow({source_msg_id:'fixture:filler:0'})).appended,false);
 assert.equal(builds,1);assert.equal(rows().length,302);
});
test('actual read error holds both surfaces, scans once, reports status and same worker recovers',async()=>{
 for(const repo of repos)git(repo,'commit','--allow-empty','-qm','Implement later durable retry action');
 const c=make(),before=await c.readCursor(),ino=fs.statSync(source).ino;let failures=0;
 const read=fs.readSync;
 fs.readSync=(fd,b,...args)=>{if(fs.fstatSync(fd).ino===ino && b.length>1){failures++;throw Object.assign(new Error('injected'),{code:'EIO'});}return read(fd,b,...args);};syncBuiltinESMExports();
 let held;try {held=await c.pollOnce();}finally{fs.readSync=read;syncBuiltinESMExports();}
 assert.equal(held.appended,0);assert.equal(held.errors,2);assert.equal(failures,1);
 const after=await c.readCursor();assert.deepEqual(after.per_repo_ref_tips,before.per_repo_ref_tips);assert.deepEqual(after.per_repo_cursors,before.per_repo_cursors);
 assert.equal(after.last_error_kind,'GIT_DEDUP_UNCERTAIN');assert(c.getDedupStats().fallback_mode);assert.equal(rows().length,302);
 const resumed=await c.pollOnce();assert.equal(resumed.errors,0);assert.equal(resumed.appended,2);assert(!c.getDedupStats().fallback_mode);assert.equal(c.getDedupStats().stream_error,null);
 assert.equal(rows().length,304);assert.equal(new Set(rows().map(r=>r.source_msg_id)).size,304);
 assert.equal((await c.pollOnce()).walked,0);
});
test('checksum uncertainty holds durable frontier; repaired source plus restart restores exact capture',async()=>{
 git(repos[0],'commit','--allow-empty','-qm','Implement checksum recovery boundary');
 const original=fs.readFileSync(source);const lines=original.toString().trimEnd().split('\n');const tail=JSON.parse(lines.at(-1));tail.checksum='0'.repeat(32);lines[lines.length-1]=JSON.stringify(tail);fs.writeFileSync(source,lines.join('\n')+'\n');
 const c=make(),before=await c.readCursor();const r=await c.pollOnce();assert.equal(r.errors,2);assert.equal(r.appended,0);assert.deepEqual((await c.readCursor()).per_repo_ref_tips,before.per_repo_ref_tips);
 fs.writeFileSync(source,original);const fresh=make();assert.equal((await fresh.pollOnce()).appended,1);assert.equal(rows().length,305);assert.equal(new Set(rows().map(r=>r.source_msg_id)).size,305);assert.equal((await fresh.pollOnce()).walked,0);
});
test('nonzero tip walk cannot narrow recovery to a legacy last-SHA exclusion',async()=>{
 const repo=path.join(root,'lineage');fs.mkdirSync(repo);git(repo,'init','-q');
 for(let i=0;i<3;i++)git(repo,'commit','--allow-empty','-qm',`Implement lineage action ${i}`);
 const c=new GitLogConnector({repoRoots:[repo],walkDepth:0,operatorEmails:['fixture@example.test'],classifyBypass:true});
 const last=git(repo,'rev-parse','HEAD');const original=childProcess.spawnSync;let failures=0;const info={};
 childProcess.spawnSync=(exe,args,opts)=>{if(exe==='git' && args.includes('log') && args.includes('--stdin')){failures++;return {status:128,stdout:'',stderr:'fixture invalid exclusion'};}return original(exe,args,opts);};syncBuiltinESMExports();
 let commits;try{commits=c._gitLogForRepo(repo,last,{excludeTips:[],walkInfo:info});}finally{childProcess.spawnSync=original;syncBuiltinESMExports();}
 assert.equal(failures,1);assert.equal(commits.length,3);assert.equal(info.mode,'full');
});
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
