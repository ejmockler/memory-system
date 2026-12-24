import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';import {createGitWalkSpool,readGitWalkSpool,removeGitWalkSpool} from '../lib/connectors/git-walk-spool.js';
test('long immutable history enumerates once; late pages use direct bounded reads',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'git-spool-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const git=(args,options={})=>{const r=spawnSync('git',['-C',root,...args],{encoding:'utf8',...options});assert.equal(r.status,0,r.stderr);assert(!r.error);return r.stdout.trim();};git(['init','-q']);
 let input='';for(let i=0;i<30000;i++)input+=`commit refs/heads/main\ncommitter Fixture <fixture@example.test> ${1600000000+i} +0000\ndata 1\nx\n\n`;git(['fast-import','--quiet'],{input,maxBuffer:65536});
 const pending={version:1,tips:[git(['rev-parse','refs/heads/main'])],exclude:[],offset:0},cursor=path.join(root,'state/state.json');
 const start=performance.now();pending.spool=await createGitWalkSpool(root,pending,cursor);assert.equal(pending.spool.count,30000);
 const first=readGitWalkSpool(pending,cursor);assert.equal(first.length,33);assert.equal(first[0],pending.tips[0]);
 pending.offset=29990;const last=readGitWalkSpool(pending,cursor);assert.equal(last.length,10);assert.notEqual(first[0],last[0]);assert.equal(new Set(last).size,10);
 const expected=git(['rev-list','--topo-order','--skip=29990','refs/heads/main']).split('\n');assert.deepEqual(last,expected);
 t.diagnostic(JSON.stringify({commits:30000,spoolBytes:pending.spool.size,enumerationAndChecksMs:Math.round(performance.now()-start),pageBytesMaximum:33*65}));
 const f=path.join(root,'state/git-walks',pending.spool.name);fs.appendFileSync(f,'bad');assert.throws(()=>readGitWalkSpool(pending,cursor),e=>e.code==='GIT_PENDING_SPOOL_CHANGED');
});
test('failed enumeration leaves no completed spool',async t=>{
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'git-spool-fail-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 spawnSync('git',['-C',root,'init','-q']);await assert.rejects(()=>createGitWalkSpool(root,{tips:['f'.repeat(40)],exclude:[]},path.join(root,'state/state.json')));assert.deepEqual(fs.readdirSync(path.join(root,'state/git-walks')),[]);
});
