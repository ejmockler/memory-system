import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,appendFileSync,rmSync,readFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
const daemon=new URL('../../../daemons/reembed-drain.mjs',import.meta.url).href;
const wal=new URL('../../lib/recall/index-wal.js',import.meta.url).href;
for (const historical of [false,true]) test(`actual normal watcher, ${historical?'historical':'foreground'} cursor, HTTP model, WAL publication and quiet idle`,async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'resident-native-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const path of ['ledgers','policy','storage/sources','daemons/logs'])mkdirSync(join(root,path),{recursive:true});
 const rows=Array.from({length:19},(_,i)=>({id:'mem_'+i,kind:'fact',content:'private fixture',source_refs:[{source:'codex-cli',consent_basis:'first_party'}]}));
 rows.push({id:'mem_tg',kind:'fact',content:'private telegram fixture',source_refs:[{source:'telegram',source_msg_id:'fixture-tg',consent_basis:'second_party_dm'}]});
 writeFileSync(join(root,'ledgers/memory.jsonl'),rows.map(r=>JSON.stringify(r)+'\n').join(''));writeFileSync(join(root,'policy/re-embed-sweep.jsonl'),rows.map(r=>JSON.stringify({fact_id:r.id})+'\n').join(''));
 if(historical)writeFileSync(join(root,'policy/re-embed-sweep.cursor'),JSON.stringify({offset:readFileSync(join(root,'policy/re-embed-sweep.jsonl')).length}));
 const health=new URL('../../lib/connectors/event-health.js',import.meta.url).href;
 const code=`import assert from 'node:assert/strict';import {createServer} from 'node:http';import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
 const model='qwen3-embedding-8b-fp16',root=process.env.MEMORY_ROOT;let calls=0;
 const server=createServer((req,res)=>{let data='';req.on('data',c=>data+=c);req.on('end',()=>{calls++;const {texts}=JSON.parse(data);res.end(JSON.stringify({model_version:model,embeddings:texts.map(()=>Array.from({length:4096},(_,i)=>i?0:1))}));});});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));process.env.LOCAL_EMBED_URL='http://127.0.0.1:'+server.address().port;
 const {startReembedWatcher}=await import(${JSON.stringify(daemon)});const {readWalTail}=await import(${JSON.stringify(wal)});
 let fatal=0;const runner=await startReembedWatcher({memoryRoot:root,options:{pageBytes:65536},watcher:{minIntervalMs:1,debounceMs:1},onFatal:()=>fatal++});
 const deadline=Date.now()+10000;let got=[];
 while(Date.now()<deadline){got=[];readWalTail(root+'/indices/'+model,{},r=>got.push(r));if(new Set(got.map(r=>r.fact_id)).size===19)break;await new Promise(r=>setTimeout(r,20));}
 assert.equal(new Set(got.map(r=>r.fact_id)).size,19);
 writeFileSync(root+'/storage/sources/telegram.jsonl',JSON.stringify({source_msg_id:'fixture-tg',raw_content:{},source_policy:{consent_basis:'second_party_dm'}})+'\\n');
 const tgDeadline=Date.now()+7000;while(Date.now()<tgDeadline){got=[];readWalTail(root+'/indices/'+model,{},r=>got.push(r));if(got.some(r=>r.fact_id==='mem_tg'))break;await new Promise(r=>setTimeout(r,20));}
 assert.ok(got.some(r=>r.fact_id==='mem_tg'),'native authority creation must wake deferred repair');
 assert.ok(got.every(r=>r.vector.length===4096&&r.bm25_entry));
 await new Promise(r=>setTimeout(r,200));const quietCalls=calls;await new Promise(r=>setTimeout(r,200));assert.equal(calls,quietCalls);assert.equal(fatal,0);
 const {probeEventHealth,eventHealthConfig}=await import(${JSON.stringify(health)});
 const report=await probeEventHealth(eventHealthConfig({source:'reembed',memoryRoot:root}));
 assert.equal(report.instanceId,runner.instanceId);
 assert.ok(report.lastCursorProgressAt>0,'committed queue cursor progress must appear in health');
 await runner.stop();await new Promise(r=>server.close(r));console.log(JSON.stringify({published:19,httpRequests:calls,quiet:true}));`;
 const child=spawn(process.execPath,['--input-type=module','-e',code],{env:{...process.env,MEMORY_ROOT:root,LEDGERS_BASE_DIR:join(root,'ledgers')},stdio:['ignore','pipe','pipe']});
 let out='',err='';child.stdout.on('data',c=>out+=c);child.stderr.on('data',c=>err+=c);const timer=setTimeout(()=>child.kill('SIGKILL'),15000);
 const result=await new Promise(r=>child.on('exit',(code,signal)=>r({code,signal})));clearTimeout(timer);assert.equal(result.code,0,err);assert.match(out,/"published":19/);
});
