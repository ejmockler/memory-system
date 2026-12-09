import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,appendFileSync,statSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root=mkdtempSync(join(tmpdir(),'slack-watermark-'));
process.env.MEMORY_ROOT=root;
for(const [key,leaf] of Object.entries({POLICY_BASE_DIR:'policy',STORAGE_BASE_DIR:'storage',LEDGERS_BASE_DIR:'ledgers',HOOKS_BASE_DIR:'hooks',DAEMONS_BASE_DIR:'daemons'})){
 process.env[key]=join(root,leaf);mkdirSync(join(root,leaf),{recursive:true});
}
process.env.MEMORY_QUERYD='off';process.env.MEMORY_TEST_STUB_EMBEDDER='1';
const wm=await import('../../../daemons/watermark.js');
mkdirSync(wm.SOURCES_DIR,{recursive:true});mkdirSync(wm.WATERMARK_STATE_DIR,{recursive:true});
after(()=>rmSync(root,{recursive:true,force:true}));
test('caught-up source avoids cascade access; new durable bytes still enter it',async()=>{
 const path=join(wm.SOURCES_DIR,'slack.jsonl');writeFileSync(path,'');let accesses=0;
 const mods=new Proxy({stage0:{dispatch:()=>({decision:'DROP',reason:'fixture'})},salience:null,promote:null,normalizeSourceEvent:null,localEmbedBatch:null,indexCache:null},{get(target,key){accesses++;return target[key];}});wm._setCascadeModsForTest(mods);
 assert.deepEqual(await wm.drainSourceLedgerOnce('slack'),{backlog:false,progress:false});assert.equal(accesses,0);
 appendFileSync(path,JSON.stringify({id:'one',source:'slack',source_msg_id:'one',ts:new Date().toISOString(),raw_content:{text:'synthetic'},parties:['user'],attachments:[],checksum:'synthetic'})+'\n');
 const result=await wm.drainSourceLedgerOnce('slack');assert.equal(result.progress,true);assert.ok(accesses>0);const before=accesses;assert.equal((await wm.drainSourceLedgerOnce('slack')).backlog,false);assert.equal(accesses,before);
});
