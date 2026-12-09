import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LABELS, QUERYD_LABEL, render, mergeConfiguration, slackDecoderPins, prepare, apply, rollback } from '../../scripts/install-event-ingestion.mjs';
const label=LABELS.find(x=>x.endsWith('slack-connector'));
function fixture(labels=[label]) {
 const files=new Map(), jobs=new Map(), backups=new Map(), calls=[], journals=[];
 const options={labels,approvedLabels:labels,parameters:{REPO:'/fixture/repo',NODE:'/fixture/node',HOME:'/fixture/home'}};
 for(const l of labels){const d={Label:l,ProgramArguments:['/old/node','/old/entry','--once'],EnvironmentVariables:{SECRET:'do-not-output-this',HOME:'/custom/home'},SoftResourceLimits:{NumberOfFiles:1024},StartInterval:60};files.set(l,JSON.stringify(d));jobs.set(l,{argv:d.ProgramArguments,pid:10,runs:1});}
 let locked=false;
 const io={template:l=>JSON.stringify({Label:l,ProgramArguments:['@@NODE@@','@@REPO@@/entry','--watch'],WorkingDirectory:'@@REPO@@',EnvironmentVariables:{HOME:'@@HOME@@'},KeepAlive:true}),read:l=>files.get(l)??null,decode:b=>JSON.parse(b),xml:d=>JSON.stringify(d),lint:()=>{},checkExecutables:()=>{},loaded:l=>jobs.get(l)??null,lock:()=>{assert.equal(locked,false);locked=true;return()=>{locked=false;};},begin:()=> '12345678-1234-1234-1234-123456789abc',backup:(id,l,b)=>backups.set(l,b),backupRead:(id,l)=>backups.get(l),journal:t=>journals.push(JSON.parse(JSON.stringify(t))),write:(l,b)=>{calls.push(['write',l]);if(b===null)files.delete(l);else files.set(l,b);},unload:l=>{calls.push(['unload',l]);jobs.delete(l);},load:l=>{calls.push(['load',l]);jobs.set(l,{argv:JSON.parse(files.get(l)).ProgramArguments,pid:20,runs:1});},wait:()=>{calls.push(['wait']);}};
 return {io,options,files,jobs,calls,journals,backups};
}
test('all twelve portable templates have resident schedule, no secrets or local developer path',()=>{
 assert.equal(LABELS.length,12);
 for(const l of LABELS){const s=fs.readFileSync(new URL(`../../daemons/${l}.plist`,import.meta.url),'utf8');assert.match(s,new RegExp(`<string>${l.replaceAll('.','\\.')}</string>`));assert.match(s,/<key>KeepAlive<\/key><true\/>/);assert.doesNotMatch(s,/StartInterval|StartCalendarInterval|\/Users\/|--once|--check/);assert.match(s,/@@HOME@@/);assert.match(s,/@@REPO@@/);}
 assert(!LABELS.some(x=>x.includes('github')));
});
test('render XML escapes paths and refuses missing parameters',()=>{assert.equal(render('@@REPO@@',{REPO:'/a&<b'}),'/a&amp;&lt;b');assert.throws(()=>render('@@NODE@@',{}));});
test('merge preserves opaque environment/resource overrides and removes discovery triggers',()=>{const d=mergeConfiguration({Label:label,ProgramArguments:['/node'],WorkingDirectory:'/repo'},{Label:label,EnvironmentVariables:{TOKEN:'opaque'},HardResourceLimits:{CPU:50},StartCalendarInterval:{Minute:0},WatchPaths:['/old'],KeepAlive:false});assert.equal(d.EnvironmentVariables.TOKEN,'opaque');assert.deepEqual(d.HardResourceLimits,{CPU:50});assert.equal(d.KeepAlive,true);assert(!('WatchPaths'in d));assert(!('StartCalendarInterval'in d));});
test('dry-run is mutation-free, concrete and redacted',async()=>{const f=fixture();const p=await prepare(f.options,f.io);assert.equal(f.calls.length,0);assert.equal(f.backups.size,0);assert(!JSON.stringify(p.publicPlan).includes('do-not-output-this'));assert.deepEqual(p.publicPlan.rows[0].removedTriggers,['StartInterval']);assert.deepEqual(p.publicPlan.rows[0].preservedEnvironmentKeys,['HOME','SECRET']);});
test('unknown, duplicate or not-approved labels fail closed',async()=>{const f=fixture();for(const labels of [[label,label],['com.user.memory-system.github-connector'],[]])await assert.rejects(prepare({...f.options,labels},f.io));await assert.rejects(prepare({...f.options,approvedLabels:[]},f.io));});
test('invalid XML prevents all mutation',async()=>{const f=fixture();f.io.lint=()=>{throw Error('invalid');};await assert.rejects(prepare(f.options,f.io));assert.equal(f.calls.length,0);});
test('loaded argv differs from disk: refuse instead of claiming rollback coverage',async()=>{const f=fixture();f.jobs.get(label).argv=['/other'];await assert.rejects(prepare(f.options,f.io));});
test('hash-bound install backs up exact bytes, preserves env and observes repeated PID',async()=>{const f=fixture(),before=f.files.get(label),p=await prepare(f.options,f.io);await assert.rejects(apply(p,'wrong',f.io));const r=await apply(p,p.planHash,f.io);assert.equal(r.outcome,'installed_observed');assert.equal(f.backups.get(label),before);assert.equal(JSON.parse(f.files.get(label)).EnvironmentVariables.SECRET,'do-not-output-this');assert.equal(f.calls.filter(x=>x[0]==='wait').length,2);assert(!JSON.stringify(r).includes('do-not-output-this'));});
test('unchanged loaded configuration is idempotently retained',async()=>{const f=fixture();let p=await prepare(f.options,f.io);await apply(p,p.planHash,f.io);f.calls.length=0;p=await prepare(f.options,f.io);await apply(p,p.planHash,f.io);assert.equal(f.calls.filter(x=>['load','unload','write'].includes(x[0])).length,0);});
test('file drift and loaded-state drift before apply refuse before mutation',async()=>{for(const kind of ['file','loaded']){const f=fixture(),p=await prepare(f.options,f.io);if(kind==='file')f.files.set(label,'drift');else f.jobs.delete(label);await assert.rejects(apply(p,p.planHash,f.io));assert.equal(f.calls.length,0);}});
test('partial failure restores every touched label and previous loaded state',async()=>{const second=LABELS.find(x=>x.endsWith('mail-connector')),f=fixture([label,second]),before=new Map(f.files),p=await prepare(f.options,f.io);const load=f.io.load;let n=0;f.io.load=l=>{if(++n===2)throw Error('failed bootstrap');load(l);};await assert.rejects(apply(p,p.planHash,f.io));for(const [l,b]of before){assert.equal(f.files.get(l),b);assert(f.jobs.has(l));}assert(f.journals.at(-1).rollback.every(x=>x.restored));});
test('PID/runs churn during bounded acceptance causes rollback, not success',async()=>{const f=fixture(),before=f.files.get(label),p=await prepare(f.options,f.io);f.io.wait=()=>{f.jobs.get(label).runs++;};await assert.rejects(apply(p,p.planHash,f.io));assert.equal(f.files.get(label),before);});
test('rollback refuses unrelated intervening edits and records failure',async()=>{const f=fixture(),p=await prepare(f.options,f.io),r=await apply(p,p.planHash,f.io);f.files.set(label,'operator edit');assert.equal(await rollback(r,f.io),false);assert.equal(f.files.get(label),'operator edit');assert.equal(r.rollback[0].restored,false);});
test('new unloaded label restores absence after failed acceptance',async()=>{const f=fixture();f.files.delete(label);f.jobs.delete(label);const p=await prepare(f.options,f.io);f.io.wait=()=>{f.jobs.delete(label);};await assert.rejects(apply(p,p.planHash,f.io));assert(!f.files.has(label));assert(!f.jobs.has(label));});
test('rollback missing/corrupt/invalid backup never unloads current service',async()=>{
 for(const kind of ['missing','corrupt','invalid']){const f=fixture(),p=await prepare(f.options,f.io),r=await apply(p,p.planHash,f.io);f.calls.length=0;
 if(kind==='missing')f.backups.delete(label);
 if(kind==='corrupt')f.backups.set(label,'corrupt');
 if(kind==='invalid')f.io.decode=()=>{throw Error('invalid backup');};
 assert.equal(await rollback(r,f.io),false);assert.equal(f.calls.length,0);assert(f.jobs.has(label));assert.equal(r.rollback[0].restored,false);
 }
});

test('failure journal preserves sanitized apply and rollback phases without secret messages',async()=>{
 const f=fixture(),p=await prepare(f.options,f.io);let n=0;
 f.io.load=()=>{n++;throw Object.assign(Error('private-token-do-not-store'),{status:5,code:'CUTOVER_COMMAND_FAILED'});};
 await assert.rejects(apply(p,p.planHash,f.io));const t=f.journals.at(-1);
 assert.equal(n,2);assert.deepEqual(t.failure,{phase:'apply_load',code:'CUTOVER_COMMAND_FAILED',commandStatus:5});
 assert.equal(t.rollback[0].phase,'rollback_load');assert.equal(t.rollback[0].commandStatus,5);
 assert(!JSON.stringify(f.journals).includes('private-token-do-not-store'));
 assert(f.journals.some(x=>x.failure&&!x.rollback),'original failure persisted before rollback');
});
test('rollback verification failure is distinguished from completed restore write',async()=>{
 const f=fixture(),p=await prepare(f.options,f.io);let n=0;const load=f.io.load;
 f.io.load=l=>{load(l);if(++n===1)throw Error('initial');f.jobs.get(l).argv=['/foreign'];};
 await assert.rejects(apply(p,p.planHash,f.io));assert.equal(f.journals.at(-1).rollback[0].phase,'rollback_verify');
});

test('apply revalidates planned process presence before touching any label', async () => {
  for (const runningBefore of [false, true]) {
    const f = fixture();
    f.jobs.get(label).pid = runningBefore ? 10 : 0;
    const plan = await prepare(f.options, f.io);
    f.jobs.get(label).pid = runningBefore ? 0 : 20;
    await assert.rejects(apply(plan, plan.planHash, f.io), err =>
      err.phase === 'apply_prevalidate');
    assert.equal(f.calls.length, 0);
    assert.equal(f.journals.length, 0);
  }
});

test('rollback verifies that an originally running job has a process', async () => {
  const f = fixture();
  const plan = await prepare(f.options, f.io);
  const transaction = await apply(plan, plan.planHash, f.io);
  const load = f.io.load;
  f.io.load = l => {
    load(l);
    f.jobs.get(l).pid = 0;
  };
  assert.equal(await rollback(transaction, f.io), false);
  assert.equal(transaction.rollback[0].phase, 'rollback_verify');
});

function queryFixture(priority='Interactive') {
 const f=fixture([QUERYD_LABEL]);
 const config={Label:QUERYD_LABEL,ProgramArguments:['/fixture/node','--max-old-space-size=8192','/fixture/repo/mcp/daemon/queryd.js'],WorkingDirectory:'/fixture/repo',KeepAlive:true,ProcessType:priority,EnvironmentVariables:{HOME:'/fixture/home',MEMORY_ROOT:'/fixture/repo',QUERYD_MODEL_VERSIONS:'model-a',TOKEN:'private-do-not-report'}};
 f.files.set(QUERYD_LABEL,JSON.stringify(config,null,3));f.jobs.set(QUERYD_LABEL,{argv:config.ProgramArguments,pid:10,runs:1});
 f.options.parameters.QUERYD_MODEL='model-a';
 f.io.template=()=>JSON.stringify({...config,ProcessType:'Interactive',EnvironmentVariables:{HOME:'@@HOME@@',MEMORY_ROOT:'@@REPO@@',QUERYD_MODEL_VERSIONS:'@@QUERYD_MODEL@@'}});
 f.io.checkExecutables=argv=>argv.filter(x=>x.startsWith('/')).map(path=>({path,sha256:'fixture'}));
 return f;
}
test('queryd opt-in leaves twelve defaults intact and requires explicit approval',async()=>{assert.equal(LABELS.length,12);assert(!LABELS.includes(QUERYD_LABEL));const f=queryFixture();await assert.rejects(prepare({...f.options,approvedLabels:[]},f.io));});
test('semantic equality retains exact bytes and running service without restart',async()=>{const f=queryFixture(),p=await prepare(f.options,f.io);assert.equal(p.publicPlan.rows[0].changed,false);assert.equal(p.rows[0].xml,f.files.get(QUERYD_LABEL));assert.deepEqual(p.publicPlan.rows[0].executablePins.map(x=>x.path),['/fixture/node','/fixture/repo/mcp/daemon/queryd.js']);await apply(p,p.planHash,f.io);assert.equal(f.calls.filter(x=>['write','load','unload'].includes(x[0])).length,0);assert(!JSON.stringify(p.publicPlan).includes('private-do-not-report'));});
test('prior Standard upgrades to Interactive preserving heap and selected model',async()=>{const f=queryFixture('Standard'),p=await prepare(f.options,f.io),c=JSON.parse(p.rows[0].xml);assert.equal(c.ProcessType,'Interactive');assert.equal(c.ProgramArguments[1],'--max-old-space-size=8192');assert.equal(c.EnvironmentVariables.QUERYD_MODEL_VERSIONS,'model-a');assert.equal(p.publicPlan.rows[0].changed,true);});
test('model mismatch and malformed selection refuse before mutations',async()=>{for(const model of ['other','a,b','../x','']){const f=queryFixture();f.options.parameters.QUERYD_MODEL=model;await assert.rejects(prepare(f.options,f.io));assert.equal(f.calls.length,0);}});
test('unrecognized heap flags refuse rather than silently drop options',async()=>{const f=queryFixture(),c=JSON.parse(f.files.get(QUERYD_LABEL));c.ProgramArguments[1]='--require=/foreign';f.files.set(QUERYD_LABEL,JSON.stringify(c));await assert.rejects(prepare(f.options,f.io));});
test('failed queryd upgrade restores exact prior bytes and running job',async()=>{const f=queryFixture('Standard'),before=f.files.get(QUERYD_LABEL),p=await prepare(f.options,f.io),load=f.io.load;let n=0;f.io.load=l=>{if(++n===1)throw Error('private-error');return load(l);};await assert.rejects(apply(p,p.planHash,f.io));assert.equal(f.files.get(QUERYD_LABEL),before);assert(f.jobs.get(QUERYD_LABEL).pid);assert.equal(f.journals.at(-1).rollback[0].restored,true);});

test('queryd preserves existing model list and launch preference when adopting the heap default', async () => {
  const f = queryFixture();
  const prior = JSON.parse(f.files.get(QUERYD_LABEL));
  prior.RunAtLoad = false;
  prior.ProgramArguments.splice(1, 1);
  prior.EnvironmentVariables.QUERYD_MODEL_VERSIONS = 'model-a, model-b';
  f.options.parameters.QUERYD_MODEL = 'model-a,model-b';
  f.files.set(QUERYD_LABEL, JSON.stringify(prior));
  f.jobs.get(QUERYD_LABEL).argv = prior.ProgramArguments;
  const plan = await prepare(f.options, f.io);
  const next = JSON.parse(plan.rows[0].xml);
  assert.equal(next.RunAtLoad, false);
  assert.equal(next.EnvironmentVariables.QUERYD_MODEL_VERSIONS, 'model-a, model-b');
  assert.equal(next.ProgramArguments[1], '--max-old-space-size=8192');
});

test('Slack installer verifies the selected interpreter and reader while keeping its settings private', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slack decoder '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'mcp/lib/connectors/slack-cache');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'read_cache.py'), '# fixture');
  const stream = path.join(folder, '..', 'slack-cache-stream.js');
  fs.writeFileSync(stream, '// fixture');
  const config = { WorkingDirectory: root, EnvironmentVariables: {} };
  assert.throws(() => slackDecoderPins(root, root, config), /unavailable/);
  const packageDir = path.join(root, 'private-fixture-name', 'ccl_chromium_reader');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, '__init__.py'), '');
  const reader = path.join(packageDir, 'ccl_chromium_indexeddb.py');
  fs.writeFileSync(reader, 'version = 1');
  config.EnvironmentVariables = { SLACK_CACHE_PYTHON: 'python3', PATH: '/usr/bin:/bin', PYTHONPATH: path.dirname(packageDir) };
  const pins = slackDecoderPins(root, root, config);
  assert.deepEqual(pins.map(pin => pin.role), ['slackDecoder','slackPython','slackIndexedDBReader','slackStream']);
  fs.writeFileSync(stream, '// changed');
  assert.notEqual(slackDecoderPins(root, root, config)[3].sha256, pins[3].sha256);
  assert.ok(pins.every(pin => /^[a-f0-9]{64}$/.test(pin.sha256)));
  assert.ok(!JSON.stringify(pins).includes('private-fixture-name'));
  fs.writeFileSync(reader, 'version = 2');
  assert.notEqual(slackDecoderPins(root, root, config)[2].sha256, pins[2].sha256);
  fs.writeFileSync(reader, 'raise ImportError("fixture")');
  assert.throws(() => slackDecoderPins(root, root, config), /unavailable/);
});

test('apply rechecks the selected decoder configuration before unloading a job', async () => {
  const f = fixture();
  let generation = 1;
  f.io.checkExecutables = (_argv, config) => {
    assert.equal(config.EnvironmentVariables.HOME, '/custom/home');
    return [{ role: 'slackDecoder', sha256: String(generation) }];
  };
  const plan = await prepare(f.options, f.io);
  generation++;
  await assert.rejects(apply(plan, plan.planHash, f.io));
  assert.equal(f.calls.length, 0);
});
