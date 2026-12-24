import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'git-status-'));
process.env.MEMORY_ROOT=root;process.env.POLICY_BASE_DIR=path.join(root,'policy');
const {classifyRepo,GitLogConnector}=await import('../lib/connectors/git-log-local.js');
const original=cp.spawnSync;
function withResult(result,fn){cp.spawnSync=()=>result;syncBuiltinESMExports();try{return fn();}finally{cp.spawnSync=original;syncBuiltinESMExports();}}
const partial={status:0,error:Object.assign(new Error('overflow'),{code:'ENOBUFS'}),stdout:'a'.repeat(40)+'\n',stderr:''};
test('classification never trusts status zero with subprocess error',()=>withResult({...partial,stdout:'operator@example.test\n'},()=>{const c=classifyRepo('/fixture',['operator@example.test']);assert.equal(c.classification,'mixed');assert.equal(c.total_count,0);assert(c.error);}));
test('tip reader never accepts partial refs from status zero plus error',()=>withResult(partial,()=>assert.throws(()=>GitLogConnector.prototype._repoWalkTips('/fixture'),e=>e.code==='GIT_TIPS_FAILED')));
test('full log refuses status zero plus ENOBUFS before parsing partial output',()=>withResult(partial,()=>{const c=Object.create(GitLogConnector.prototype);c.logMaxBufferBytes=128;let parsed=false;c._parseGitLogOutput=()=>{parsed=true;return [];};const info={};const log=console.error;console.error=()=>{};try{assert.throws(()=>c._gitLogForRepo('/fixture',null,{repoHasPriorHistory:true,walkInfo:info}),e=>e.code==='GIT_LOG_ENOBUFS');assert.equal(parsed,false);assert.equal(info.enobufs.mode,'full');}finally{console.error=log;}}));
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
