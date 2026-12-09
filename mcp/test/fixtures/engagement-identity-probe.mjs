import fs from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {writeScopedRecallContext,surfacingIdentity} from '../../lib/synthesis/engagement-context.js';
import {enqueueEngagementSignal} from '../../lib/synthesis/engagement-detector.js';
const root=process.env.MEMORY_ROOT, policy=join(root,'policy');
for(const n of ['policy','storage','ledgers','indices','hooks'])fs.mkdirSync(join(root,n),{recursive:true});
fs.symlinkSync(new URL('../../',import.meta.url).pathname,join(root,'mcp'),'dir');
function context(c,r,index=8){return {prior_recall_id:r,surfacing_identity:surfacingIdentity(c,r,index,3),prior_recall_brief:{recall_id:r,surfaced:[{memory_id:'memory-'+c,content:'synthetic durable engagement example'}]}};}
const a=context('session-a','recall-a'),b=context('session-b','recall-b',14);
writeScopedRecallContext(policy,'session-a',a);
writeScopedRecallContext(policy,'session-b',b);
fs.writeFileSync(join(policy,'recall-context.json'),JSON.stringify(b));
function hook(c){const p=spawnSync('bash',[new URL('../../../hooks/recall-engagement-detect.sh',import.meta.url).pathname],{input:JSON.stringify({session_id:c,prompt:'synthetic durable engagement example'}),env:process.env,encoding:'utf8'});assert.equal(p.status,0,p.stderr);}
hook('session-a');hook('session-b');hook('foreign');
fs.writeFileSync(join(policy,'recall-context.json'),JSON.stringify({prior_recall_id:'unbound',prior_recall_brief:a.prior_recall_brief}));hook('unbound');
enqueueEngagementSignal({conversation_id:'wrong',prior_recall_id:'recall-a',surfacing_identity:a.surfacing_identity,turn_index:0,prior_recall_brief:a.prior_recall_brief,current_turn_text:'synthetic durable engagement example'});
enqueueEngagementSignal({conversation_id:'legacy',prior_recall_id:'legacy-recall',turn_index:4,prior_recall_brief:a.prior_recall_brief,current_turn_text:'synthetic durable engagement example'});
const {runEngagementQueueDrain}=await import('../../../daemons/watermark.js');
const first=await runEngagementQueueDrain(),second=await runEngagementQueueDrain();
const rows=fs.readFileSync(join(policy,'damping-log.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
assert.equal(rows.length,3);assert.equal(first.quarantined,1);assert.equal(second.signals,0);
for(const ctx of [a,b])assert.equal(rows.find(x=>x.recall_id===ctx.prior_recall_id).turn_window_id,ctx.surfacing_identity.turn_window_id);
console.log(JSON.stringify({rows:rows.length,quarantined:first.quarantined,secondSignals:second.signals,interleavedWindowsExact:true,foreignAndUnboundExcluded:true}));
