import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {runOwnedRepair} from '../../../daemons/reembed-drain.mjs';
const moduleUrl = new URL('../../../daemons/reembed-drain.mjs',import.meta.url).href;
async function until(fn) {const end=Date.now()+6000;while(!fn()){if(Date.now()>end)throw Error('deadline');await wait(10)}}
function fixture(t){const dir=mkdtempSync(join(tmpdir(),'reembed-owner-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}
function opts(dir, code, timeoutMs=2000){return {command:process.execPath,args:['-e',code],lockPath:join(dir,'stable.flock'),cwd:dir,timeoutMs};}
test('orphaned repair retains kernel ownership after Node parent SIGKILL',async t=>{
 const dir=fixture(t), ready=join(dir,'ready'), done=join(dir,'done');
 const o=opts(dir,`require('fs').writeFileSync(${JSON.stringify(ready)},String(process.pid));setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(done)},'done'),1200)`);
 const parent=spawn(process.execPath,['--input-type=module','-e',`import {runOwnedRepair} from ${JSON.stringify(moduleUrl)};await runOwnedRepair(${JSON.stringify(o)})`],{stdio:'ignore'});
 t.after(()=>{if(parent.exitCode===null && parent.signalCode===null)parent.kill('SIGKILL')});
 await until(()=>existsSync(ready));const closed=new Promise(r=>parent.once('close',r));parent.kill('SIGKILL');await closed;
 const denied=await runOwnedRepair(opts(dir,"process.exit(0)"));assert.equal(denied.status,75);
 await until(()=>existsSync(done));await wait(100);
 assert.equal((await runOwnedRepair(opts(dir,'process.exit(0)'))).status,0);
 assert.ok(existsSync(join(dir,'stable.flock')));
});
test('independent guard timeout kills and reaps repair then releases ownership',async t=>{
 const dir=fixture(t),pidFile=join(dir,'pid');
 const result=await runOwnedRepair(opts(dir,`require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`,200));
 assert.equal(result.status,124);const pid=Number(readFileSync(pidFile,'utf8'));assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
 assert.equal((await runOwnedRepair(opts(dir,'process.exit(0)'))).status,0);
});
test('shutdown cancellation waits for guard cleanup and does not leave repair running',async t=>{
 const dir=fixture(t),pidFile=join(dir,'pid'),controller=new AbortController();
 const pending=runOwnedRepair({...opts(dir,`require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`),signal:controller.signal});
 await until(()=>existsSync(pidFile));controller.abort();const result=await pending;assert.ok(result.error);
 assert.throws(()=>process.kill(Number(readFileSync(pidFile,'utf8')),0),{code:'ESRCH'});
 assert.equal((await runOwnedRepair(opts(dir,'process.exit(0)'))).status,0);
});
test('unsafe lock symlink refuses without executing repair',async t=>{
 const dir=fixture(t);const {symlinkSync}=await import('node:fs');writeFileSync(join(dir,'target'),'');symlinkSync(join(dir,'target'),join(dir,'stable.flock'));
 assert.notEqual((await runOwnedRepair(opts(dir,'process.exit(0)'))).status,0);
});
test('actual repair inherits flock even when guard itself is killed',async t=>{
 const dir=fixture(t),ready=join(dir,'ready'),done=join(dir,'done');
 const guardPath=new URL('../../../daemons/reembed-worker-guard.py',import.meta.url).pathname;
 const code=`require('fs').writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(done)},'done'),800)`;
 const guard=spawn('/usr/bin/python3',[guardPath,join(dir,'stable.flock'),'2',process.execPath,'-e',code],{stdio:'ignore'});
 t.after(()=>{if(guard.exitCode===null&&guard.signalCode===null)guard.kill('SIGKILL')});
 await until(()=>existsSync(ready));const closed=new Promise(r=>guard.once('close',r));guard.kill('SIGKILL');await closed;
 assert.equal((await runOwnedRepair(opts(dir,'process.exit(0)'))).status,75);
 await until(()=>existsSync(done));await wait(100);
 assert.equal((await runOwnedRepair(opts(dir,'process.exit(0)'))).status,0);
});
