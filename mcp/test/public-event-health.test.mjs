import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'public-event-health-'));
process.env.MEMORY_ROOT=root;
for(const name of ['POLICY','STORAGE','LEDGERS','TELEMETRY','CONNECTORS']) process.env[name+'_BASE_DIR']=join(root,name.toLowerCase());
after(()=>rmSync(root,{recursive:true,force:true}));
const {createHealthHandler}=await import('../lib/tools/health.js');
const {EVENT_RUNNER_SOURCES,observeConnectorRunners,startEventHealth,eventHealthConfig}=await import('../lib/connectors/event-health.js');
const {computeSourceCaptureStaleness,buildCaptureStalenessHealthNotes}=await import('../lib/synthesis/connector-staleness.js');
const now=new Date('2026-11-21T12:00:00Z');
for(const source of [...EVENT_RUNNER_SOURCES,'legacy-poller']){
 const dir=join(root,'connectors',source);mkdirSync(dir,{recursive:true});
 writeFileSync(join(dir,'state.json'),JSON.stringify({last_appended_ts:'2026-01-01T00:00:00Z',last_polled_ts:now.toISOString()}));
}
const opts={now,scheduleRebuild:()=>{},envelopeCacheBucketMs:1};
test('public handler separates stale capture from healthy idle and probes complete canonical registry',async()=>{
 const seen=[];
 const handler=createHealthHandler({healthOptions:opts,memoryRoot:root,observe:(entries,options)=>observeConnectorRunners(entries,{...options,probe:async config=>{seen.push(config.source);return {outcome:'healthy_idle'};}})});
 const response=await handler({});assert.equal(response.ok,true);
 assert.deepEqual(seen,[...EVENT_RUNNER_SOURCES,'watermark','reembed']);
 for(const source of EVENT_RUNNER_SOURCES){
  const capture=response.data.health_notes.find(n=>n.startsWith(`source_capture_stale: ${source} `));
  assert.ok(capture,source);assert.doesNotMatch(capture,/poll_liveness|polled_h/);
  assert.ok(response.data.health_notes.includes(`event_runner: ${source} healthy_idle; source freshness/backlog are separate`));
 }
 assert.match(response.data.health_notes.find(n=>n.startsWith('source_capture_stale: legacy-poller ')),/poll_liveness=live/);
});
test('unreachable/backoff runner is never promoted by a recent legacy poll',async()=>{
 for(const outcome of ['unreachable','backoff']){
  const response=await createHealthHandler({healthOptions:opts,observe:entries=>observeConnectorRunners(entries,{memoryRoot:root,probe:async()=>({outcome})})})({});
  assert.ok(response.data.health_notes.includes(`event_runner: slack ${outcome}; source freshness/backlog are separate`));
  assert.doesNotMatch(response.data.health_notes.find(n=>n.startsWith('source_capture_stale: slack ')),/poll_liveness/);
 }
});
test('legacy computation and default formatter retain polling evidence without mutation',()=>{
 const snapshot=computeSourceCaptureStaleness({now,sourcesDir:join(root,'storage','sources')});
 const before=JSON.stringify(snapshot);
 const note=buildCaptureStalenessHealthNotes(snapshot).find(n=>n.startsWith('source_capture_stale: slack '));
 assert.match(note,/poll_liveness=live/);
 buildCaptureStalenessHealthNotes(snapshot,{eventSources:EVENT_RUNNER_SOURCES});
 assert.equal(JSON.stringify(snapshot),before);
});

test('public health reports downstream readiness and a stopped worker through the real sockets', async () => {
 const names = ['watermark', 'reembed'];
 const responders = [];
 const configs = names.map(source => eventHealthConfig({memoryRoot: root, source}));
 try {
  for (const [index,config] of configs.entries()) {
   const status = {runState: 'ready', watcherReady: true, watcherError: 'none',
     watcherCount: 1, consecutiveFailures: index, backoff: index === 1};
   responders.push(await startEventHealth({...config,getStatus: () => status}));
  }
  const handler = createHealthHandler({healthOptions: opts, memoryRoot: root});
  const checkOutcomes = async (outcomes) => {
   const response = await handler({});
   for (const [index,name] of names.entries()) {
    assert.ok(response.data.health_notes.some(note => note.startsWith(
      'event_runner: ' + name + ' ' + outcomes[index] + ';')), name);
    assert.ok(!response.data.health_notes.some(note => note.startsWith('source_capture_stale: ' + name + ' ')));
   }
  };
  await checkOutcomes(['healthy_idle', 'backoff']);
  await responders.pop().close();
  await checkOutcomes(['healthy_idle', 'unreachable']);
 } finally {
  await Promise.all(responders.map(server => server.close()));
  rmSync(configs[0].runtimeDir, {recursive: true, force: true});
 }
});

test('one unavailable worker is isolated and all ten bounded probes can start together', {timeout: 2000}, async () => {
 const seen = [];
 const releases = [];
 const handler = createHealthHandler({healthOptions: opts, memoryRoot: root,
  observe: (entries, options) => observeConnectorRunners(entries, {...options, probe: config => {
   seen.push(config.source);
   return new Promise((resolve, reject) => {
    releases.push(() => config.source === 'watermark' ? reject(new Error('fixture'))
      : resolve({outcome: 'healthy_idle'}));
    if (releases.length === 10) for (const release of releases) release();
   });
  }})});
 const response = await handler({});
 assert.deepEqual(seen, [...EVENT_RUNNER_SOURCES, 'watermark', 'reembed']);
 assert.ok(response.data.health_notes.some(note => note.startsWith('event_runner: watermark unreachable;')));
 assert.ok(response.data.health_notes.some(note => note.startsWith('event_runner: reembed healthy_idle;')));
});
