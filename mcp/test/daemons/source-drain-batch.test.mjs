import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readNativeSourceBatch} from '../../../daemons/source-drain-batch.js';
const root=fs.mkdtempSync(join(tmpdir(),'source-bounds-'));
after(()=>fs.rmSync(root,{recursive:true,force:true}));
const file=join(root,'input.jsonl');
const row=(n,size=0)=>JSON.stringify({id:n,text:'語😀'.repeat(size)})+'\n';
function readMeasured(start=0){
 const original=fs.readSync;let total=0,max=0;
 fs.readSync=function(fd,buf,off,len,pos){max=Math.max(max,len);const n=original(fd,buf,off,len,pos);total+=n;return n;};syncBuiltinESMExports();
 try{return {...readNativeSourceBatch(file,start,fs.statSync(file).size),total,max};}
 finally{fs.readSync=original;syncBuiltinESMExports();}
}
test('16 rows, small read-ahead, no historical reads on continuation',()=>{
 fs.writeFileSync(file,Array.from({length:10000},(_,i)=>row(i)).join(''));
 const a=readMeasured();assert.equal(a.rows.length,16);assert.ok(a.total<=4096);assert.ok(a.max<=4096);
 const b=readMeasured(a.completeEnd);assert.equal(b.rows[0].event.id,16);assert.equal(b.rows.length,16);assert.ok(b.total<=4096);
});
test('ordinary bytes bound; complete oversized row admitted once, unicode intact',()=>{
 const lines=[row(0,2000),row(1,2000),row(2,2000),row(3,180000),row(4)];fs.writeFileSync(file,lines.join(''));
 const a=readMeasured();assert.equal(a.rows.length,2);assert.ok(a.total<=32768);
 const b=readMeasured(a.completeEnd);assert.equal(b.rows.length,1);assert.equal(b.rows[0].event.id,2);assert.ok(b.total<=32768);
 const c=readMeasured(b.completeEnd);assert.equal(c.rows.length,1);assert.equal(c.rows[0].event.text,'語😀'.repeat(180000));assert.ok(c.total<=Buffer.byteLength(lines[3])+4096);assert.ok(c.max<=4096);
 assert.equal(readMeasured(c.completeEnd).rows[0].event.id,4);
});
test('blank progress, malformed row, partial UTF8, and over-limit line stay honest',()=>{
 fs.writeFileSync(file,' \n\n{bad}\n'+row(1).slice(0,-1));let a=readMeasured();assert.equal(a.rows.length,1);assert.ok(a.rows[0].parse_error);assert.equal(a.completeEnd,9);
 fs.writeFileSync(file,' \n\n');assert.equal(readMeasured().completeEnd,3);
 const bytes=Buffer.from(row(2,10));fs.writeFileSync(file,bytes.subarray(0,bytes.length-3));assert.equal(readMeasured().completeEnd,0);
 fs.writeFileSync(file,'x'.repeat(2*1024*1024+10));a=readMeasured();assert.equal(a.completeEnd,0);assert.equal(a.total,2*1024*1024);assert.ok(a.max<=4096);
});
