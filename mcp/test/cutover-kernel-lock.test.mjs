import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const guard=fileURLToPath(new URL('../../scripts/cutover-lock-guard.py',import.meta.url));
const launch=(root,code)=>spawn('/usr/bin/python3',[guard,root,process.execPath,'-e',code],{stdio:['ignore','pipe','pipe']});
const exited=p=>new Promise((resolve,reject)=>{p.once('error',reject);p.once('exit',(code,signal)=>resolve({code,signal}));});
const ready=p=>new Promise((resolve,reject)=>{let s='';p.stdout.on('data',x=>{s+=x;if(s.includes('READY'))resolve();});p.once('exit',()=>reject(Error('early exit')));});
test('exec-inherited kernel lock excludes contender and releases after actual owner SIGKILL',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cutover-lock-'));let owner;
 try{
 // Historical stale pathname is irrelevant; permanent flock inode owns exclusion.
 await writeFile(join(root,'lock'),'historical dead PID');
 owner=launch(root,"require('fs').fstatSync(Number(process.env.MEMORY_CUTOVER_LOCK_FD));console.log('READY');setInterval(()=>{},1000)");const done=exited(owner);await ready(owner);
 const before=await stat(join(root,'controller.flock'));
 const denied=launch(root,"process.exit(0)");assert.equal((await exited(denied)).code,73);
 owner.kill('SIGKILL');assert.equal((await done).signal,'SIGKILL');owner=null;
 for(const action of ['apply','rollback']){const next=launch(root,`require('fs').fstatSync(Number(process.env.MEMORY_CUTOVER_LOCK_FD));console.log('${action}')`);assert.equal((await exited(next)).code,0);}
 const after=await stat(join(root,'controller.flock'));assert.equal(after.ino,before.ino);assert.equal(after.dev,before.dev);
 }finally{if(owner&&owner.exitCode===null&&owner.signalCode===null){owner.kill('SIGKILL');await new Promise(r=>owner.once('exit',r));}await rm(root,{recursive:true,force:true});}
});
test('in-flight subprocess retains inherited lock after controller SIGKILL',async()=>{
 const root=await mkdtemp(join(tmpdir(),'cutover-child-lock-'));let owner,childPid;
 try{
 const code=`const {spawn}=require('child_process');const fd=Number(process.env.MEMORY_CUTOVER_LOCK_FD);const c=spawn(process.execPath,['-e',"console.log('CHILD_READY');setTimeout(()=>process.exit(0),700)"],{stdio:['ignore','pipe','ignore',fd]});c.stdout.on('data',()=>console.log('READY '+c.pid));setInterval(()=>{},1000);`;
 owner=launch(root,code);const done=exited(owner);owner.stdout.on('data',b=>{const m=String(b).match(/READY (\d+)/);if(m)childPid=Number(m[1]);});await ready(owner);assert(childPid);
 owner.kill('SIGKILL');await done;owner=null;
 assert.equal((await exited(launch(root,'process.exit(0)'))).code,73);
 await new Promise(r=>setTimeout(r,800));assert.equal((await exited(launch(root,'process.exit(0)'))).code,0);childPid=null;
 }finally{if(owner&&owner.exitCode===null&&owner.signalCode===null){owner.kill('SIGKILL');await new Promise(r=>owner.once('exit',r));}if(childPid){try{process.kill(childPid,'SIGKILL');}catch{}}await rm(root,{recursive:true,force:true});}
});
