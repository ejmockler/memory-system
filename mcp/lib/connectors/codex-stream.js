// Incremental rollout parser. Durable checkpoints contain source byte spans,
// never prompt text (including unfinished JSON lines). Commit after emits resolve.
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
export const extractRolloutText = content => typeof content === 'string' ? content : Array.isArray(content)
  ? content.filter(c => c && typeof c === 'object' && typeof c.text === 'string' && c.text !== '').map(c => c.text).join('\n\n') : '';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export async function readRolloutPage(file, previous, emit, { maxBytes = 1024 * 1024, maxTurns = 100, maxLineBytes = 32 * 1024 * 1024 } = {}) {
  if (![maxBytes,maxTurns,maxLineBytes].every(n=>Number.isSafeInteger(n)&&n>0)) throw new Error('rollout_page_limits');
  if(await realpath(file) !== file) throw new Error('rollout_symlink_refused');
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let readBytes=0;
  async function read(start,length) {
    const b=Buffer.alloc(length);let n=0;
    while(n<length){const r=await fd.read(b,n,length-n,start+n);if(!r.bytesRead)throw new Error('rollout_changed_during_read');n+=r.bytesRead;readBytes+=r.bytesRead;}
    return b;
  }
  try {
    const st = await fd.stat();
    if (!st.isFile()) throw new Error('rollout_not_file');
    const old = previous;
    const head = await read(0,Math.min(128,st.size));
    const valid = old?.version === 2 && old.dev === st.dev && old.ino === st.ino && old.offset <= st.size &&
      digest(head.subarray(0, old.headBytes)) === old.headHash && !(old.size === st.size && old.mtime !== st.mtimeMs);
    // Legacy text-bearing checkpoints are replayed once using caller's durable
    // turn watermark; never copy their fragment/user/developer fields forward.
    const s = valid ? structuredClone(old) : { version: 2, offset: 0, lineStart: 0, turn: 0, user: null, developers: [], lastTs: null, session: null, cwd: null };
    const initialOffset=s.offset;
    const bytes=await read(s.offset,Math.min(maxBytes,Math.max(0,st.size-s.offset)));
    let malformed=0,emitted=0;
    async function content(span){
      if(!span)return '';
      const row=JSON.parse((await read(span.start,span.end-span.start)).toString('utf8'));
      return extractRolloutText(row.payload?.content);
    }
    async function turn(assistant,ts,clear){
      const developers=[];for(const span of s.developers)developers.push(await content(span));
      await emit({turn_index:s.turn,ts:ts||s.user?.ts||s.lastTs,user_text:await content(s.user),assistant_text:assistant,developer_texts:developers},s);
      s.turn++;emitted++;if(clear){s.user=null;s.developers=[];}
    }
    let cursor=0;
    while(cursor<bytes.length){
      const newline=bytes.indexOf(10,cursor);
      if(newline<0){s.offset=initialOffset+bytes.length;break;}
      const end=initialOffset+newline;
      if(end-s.lineStart>maxLineBytes)throw new Error('rollout_line_limit');
      const line=s.lineStart>=initialOffset ? bytes.subarray(s.lineStart-initialOffset,newline) : await read(s.lineStart,end-s.lineStart);
      const span={start:s.lineStart,end};s.offset=end+1;s.lineStart=s.offset;cursor=newline+1;
      let row;try{row=JSON.parse(line.toString('utf8'));}catch{if(line.toString('utf8').trim())malformed++;continue;}
      if(row?.type==='session_meta'&&typeof row.payload?.id==='string'){s.session=row.payload.id;s.cwd=row.payload.cwd??null;}
      if(row?.type!=='response_item'||row.payload?.type!=='message')continue;
      const p=row.payload,t=extractRolloutText(p.content),ts=typeof row.timestamp==='string'?row.timestamp:null;
      if(ts)s.lastTs=ts;
      if(p.role==='developer'){if(t)s.developers.push(span);}
      else if(p.role==='user'){if(s.user)await turn('',null,false);s.user={...span,ts};}
      else if(p.role==='assistant')await turn(t,ts,true);
      if(s.developers.reduce((n,x)=>n+x.end-x.start,0)+(s.user?s.user.end-s.user.start:0)>maxLineBytes)throw new Error('rollout_pair_limit');
      if(emitted>=maxTurns)break;
    }
    if(s.offset-s.lineStart>maxLineBytes)throw new Error('rollout_line_limit');
    const final=await fd.stat();
    if(final.size<st.size || (final.size===st.size&&final.mtimeMs!==st.mtimeMs))throw new Error('rollout_changed_during_read');
    Object.assign(s,{dev:st.dev,ino:st.ino,size:st.size,mtime:st.mtimeMs,headHash:digest(head),headBytes:head.length});
    return {state:s,hasMore:s.offset<st.size,malformed,bytes:s.offset-initialOffset,sourceBytesRead:readBytes};
  } finally { await fd.close(); }
}
