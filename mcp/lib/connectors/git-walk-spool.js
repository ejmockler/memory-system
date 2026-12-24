// Private durable enumeration. No payloads: fixed 65-byte SHA records only.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
const WIDTH=65, MAX_IDS=1000000;
const fail=code=>Object.assign(new Error('Git walk spool refused'),{code});
const identity=s=>({dev:s.dev,ino:s.ino,size:s.size,mtimeMs:s.mtimeMs,ctimeMs:s.ctimeMs});
const same=(s,p)=>Object.entries(identity(s)).every(([k,v])=>p[k]===v);
const binding=p=>createHash('sha256').update(JSON.stringify([p.tips,p.exclude])).digest('hex');
export async function createGitWalkSpool(repo,pending,cursorPath) {
 const dir=path.join(path.dirname(cursorPath),'git-walks');fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const name=randomUUID()+'.ids',file=path.join(dir,name);
 const fd=fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);
 let count=0,carry='',failure=null;
 try {
  await new Promise((resolve,reject)=>{
   const child=spawn('git',['-C',repo,'rev-list','--topo-order','--stdin'],{stdio:['pipe','pipe','pipe']});
   const stop=code=>{failure ||= fail(code);child.kill('SIGKILL');};
   const timer=setTimeout(()=>stop('GIT_PENDING_ENUMERATION_TIMEOUT'),30000);
   child.stdout.on('data',chunk=>{
    if(failure)return;
    try {
     carry+=chunk.toString('ascii');let end;
     while((end=carry.indexOf('\n'))>=0){
      const id=carry.slice(0,end);carry=carry.slice(end+1);
      if(!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(id))throw fail('GIT_PENDING_INVALID');
      if(++count>MAX_IDS)throw fail('GIT_PENDING_ENUMERATION_LIMIT');
      const bytes=Buffer.from(id.padEnd(64,' ')+'\n');
      for(let at=0;at<bytes.length;){const n=fs.writeSync(fd,bytes,at,bytes.length-at);if(!n)throw fail('GIT_PENDING_WRITE_FAILED');at+=n;}
     }
     if(carry.length>64)throw fail('GIT_PENDING_INVALID');
    }catch(err){failure=err;child.kill('SIGKILL');}
   });
   // Drain stderr without retaining repo names or arbitrary diagnostics.
   child.stderr.resume();child.stdin.on('error',()=>stop('GIT_PENDING_READ_FAILED'));
   child.on('error',err=>{failure ||= fail('GIT_PENDING_READ_FAILED');});
   child.on('close',code=>{clearTimeout(timer);if(failure||code!==0||carry)reject(failure||fail('GIT_PENDING_READ_FAILED'));else resolve();});
   child.stdin.end([...pending.tips,...pending.exclude.map(x=>'^'+x)].join('\n')+'\n');
  });
  fs.fsyncSync(fd);fs.closeSync(fd);
  for(const directory of [dir,path.dirname(dir)]){const d=fs.openSync(directory,'r');try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}
  return {name,binding:binding(pending),...identity(fs.lstatSync(file)),count};
 }catch(err){try{fs.closeSync(fd);}catch{}try{fs.unlinkSync(file);}catch{}throw err;}
}
export function readGitWalkSpool(pending,cursorPath) {
 const p=pending.spool;
 if(!p||!/^[-a-f0-9]{36}\.ids$/.test(p.name)||p.binding!==binding(pending)||!Number.isSafeInteger(p.count)||p.count<0||p.count>MAX_IDS||p.size!==p.count*WIDTH||pending.offset>p.count)throw fail('GIT_PENDING_SPOOL_INVALID');
 const file=path.join(path.dirname(cursorPath),'git-walks',p.name);
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
 try {
  const before=fs.fstatSync(fd);if(!before.isFile()||before.nlink!==1||!same(before,p))throw fail('GIT_PENDING_SPOOL_CHANGED');
  const bytes=Buffer.alloc(Math.min(33,p.count-pending.offset)*WIDTH);let n=0;
  while(n<bytes.length){const got=fs.readSync(fd,bytes,n,bytes.length-n,pending.offset*WIDTH+n);if(!got)throw fail('GIT_PENDING_SPOOL_CHANGED');n+=got;}
  if(!same(fs.fstatSync(fd),p))throw fail('GIT_PENDING_SPOOL_CHANGED');
  const ids=[];for(let at=0;at<bytes.length;at+=WIDTH){const row=bytes.subarray(at,at+WIDTH).toString('ascii');if(row[64]!=='\n'||!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(row.slice(0,64).trimEnd()))throw fail('GIT_PENDING_SPOOL_INVALID');ids.push(row.slice(0,64).trimEnd());}return ids;
 }finally{fs.closeSync(fd);}
}
export function removeGitWalkSpool(spool,cursorPath){
 if(!spool||!/^[-a-f0-9]{36}\.ids$/.test(spool.name))return;
 const file=path.join(path.dirname(cursorPath),'git-walks',spool.name);
 try{const s=fs.lstatSync(file);if(s.isFile()&&same(s,spool))fs.unlinkSync(file);}catch{}
}
