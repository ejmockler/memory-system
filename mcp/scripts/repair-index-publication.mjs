#!/usr/bin/env node
// Explicit selected facts only. No discovery or fact ledger writes.
import {linkSync, mkdirSync, lstatSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {publishRepair} from '../lib/recall/reembed-publication.js';
import {embedSelectedRepairText} from './reembed-local-4096.mjs';
const args=process.argv.slice(2);
const root=process.env.MEMORY_ROOT||decodeURIComponent(new URL('../..',import.meta.url).pathname);
const lock=join(root,'policy','reembed-drain.lock');
let claim, held;
try {
  if(args.length!==3 || args[0]!=='--ids-file' || !['--lexical-only','--sidecar','--embed-local'].includes(args[2]))throw Error('expected --ids-file PATH --lexical-only|--sidecar|--embed-local');
  const ids=readFileSync(args[1],'utf8').split('\n').map(s=>s.trim()).filter(Boolean);
  if (args[2]==='--embed-local') {
    // Publish an already populated lock body for the normal drain's PID check.
    mkdirSync(join(root,'policy'),{recursive:true,mode:0o700});
    const temp=lock+'.'+randomUUID();
    writeFileSync(temp,JSON.stringify({pid:process.pid,ts:new Date().toISOString()}),{flag:'wx',mode:0o600});
    claim=temp;
    try { linkSync(claim,lock); }
    catch (error) { if(error.code==='EEXIST')throw Error('repair writer already active');throw error; }
    held=lstatSync(claim);
    unlinkSync(claim);claim=null;
  }
  const result=await publishRepair(ids,{root,modelVersion:process.env.ACTIVE_EMBED_MODEL_VERSION||'qwen3-embedding-8b-fp16',lexicalOnly:args[2]==='--lexical-only',embedSelected:args[2]==='--embed-local'?embedSelectedRepairText:null});
  console.log(JSON.stringify({published:result.published,excluded:result.excluded.length,lexicalOnly:result.lexicalOnly}));
}catch(e){console.error(e.message);process.exitCode=1;}
finally {
  if(held) {
    try {
      const owner=lstatSync(lock);
      if(owner.dev===held.dev&&owner.ino===held.ino)unlinkSync(lock);
    } catch(error) { if(error.code!=='ENOENT')throw error; }
  }
  if(claim)unlinkSync(claim);
}
