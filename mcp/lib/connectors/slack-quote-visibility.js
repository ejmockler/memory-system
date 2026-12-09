import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

const stem = 'https_app.slack.com_0.indexeddb';
const roots = [stem + '.leveldb', stem + '.blob'];
const hash = /^[a-f0-9]{64}$/;
export function validQuoteVisibility(receipt) {
  if (!receipt || receipt.version !== 2 || Object.keys(receipt).length !== 3 ||
      !Array.isArray(receipt.hashes) || receipt.hashes.length > 4096 ||
      !receipt.hashes.every(value => typeof value === 'string' && value.length === 64 && hash.test(value)) ||
      !receipt.pins || typeof receipt.pins !== 'object' || Array.isArray(receipt.pins)) return false;
  const pins = Object.entries(receipt.pins);
  if (pins.length > 1024 || !['@profile','@index',...roots].every(k => Object.hasOwn(receipt.pins,k))) return false;
  return pins.every(([name,stamp]) => {
    const root = name==='@profile' || name==='@index';
    if (!Array.isArray(stamp) || stamp.length!==(root?3:6) ||
        !stamp.every(v=>typeof v==='string' && v.length<=24 && /^\d+$/.test(v))) return false;
    if (root) return stamp[2]==='16384';
    const parts=name.split('/');
    if (!roots.includes(parts[0]) || name.length>512 || parts.length>16 ||
        parts.some(p=>!p || p==='.' || p==='..' || !/^[A-Za-z0-9._-]+$/.test(p))) return false;
    if (parts.length===1) return stamp[2]==='16384';
    const parent=parts.slice(0,-1).join('/');
    return receipt.pins[parent]?.[2]==='16384' && (stamp[2]==='16384' || stamp[2]==='32768');
  });
}
export function broadcastParentPrecedes(raw) {
  return typeof raw.thread_ts === 'string' && /^[0-9]{1,16}\.[0-9]{6}$/.test(raw.thread_ts) &&
    typeof raw.ts === 'string' && /^[0-9]{1,16}\.[0-9]{6}$/.test(raw.ts) &&
    BigInt(raw.thread_ts.replace('.', '')) < BigInt(raw.ts.replace('.', ''));
}
export function quoteVisibilityGate(receipt) {
  if (!validQuoteVisibility(receipt)) return null;
  const hashes=new Set(receipt.hashes);
  const verify=()=>sameCache(receipt);
  if (!verify()) return null;
  return {verify, matches(row,base) {
    const raw=row.raw_content;
    if (!raw || typeof raw.text !== 'string' || typeof raw.user !== 'string' ||
        !['im','mpim','public_channel','private_channel'].includes(raw.channel_kind) ||
        raw.consent_classification !== row.source_policy?.consent_basis ||
        typeof raw.is_bot !== 'boolean' || !Array.isArray(row.parties))return false;
    const digest=createHash('sha256').update(raw.text).digest('hex');
    const isRevision=raw.subtype==='message_changed' && raw.original_source_msg_id===base;
    const hasNative=isRevision && Object.hasOwn(raw,'native_subtype');
    const kind=hasNative ? raw.native_subtype : raw.subtype;
    const subtype=kind==null || kind==='message_changed' ? 'message' : kind;
    const fields=[base,raw.user,raw.channel_kind,raw.consent_classification,subtype,
      row.parties.includes('self')?'1':'0',raw.is_bot?'1':'0',raw.thread_ts||'',digest];
    const matches=()=>hashes.has(createHash('sha256').update(fields.join('\0')).digest('hex'));
    if (matches()) return true;
    // A retained top-level message can acquire replies after capture. Slack then
    // supplies its own timestamp as thread_ts. Prove that one exact current tuple.
    if (!Object.hasOwn(raw,'thread_ts') && raw.subtype == null && raw.is_bot === false &&
        raw.capture_method === 'desktop_cache' && row.source_msg_id === base &&
        typeof raw.ts === 'string' && base === `slack:${raw.workspace_id}:${raw.channel_id}:${raw.ts}`) {
      fields[7]=raw.ts;
      return matches();
    }
    // A legacy revision stored only the synthetic message_changed subtype.
    // Admit a broadcast only if the fresh native tuple proves its exact parent.
    if (!isRevision || hasNative || !broadcastParentPrecedes(raw)) return false;
    fields[4]='thread_broadcast';
    return matches();
  }};
}
function sameCache(receipt) {
  const profile=process.env.SLACK_CACHE_PROFILE || join(homedir(),'Library/Application Support/Slack');
  const index=join(profile,'IndexedDB');
  return Object.entries(receipt.pins).every(([name,pin])=>{
    const path=name==='@profile'?profile:name==='@index'?index:join(index,name);
    const st=lstatSync(path,{bigint:true});
    const values=[st.dev,st.ino,st.mode & 0o170000n];
    if (pin.length===6) values.push(st.size,st.mtimeNs,st.ctimeNs);
    return values.every((value,i)=>String(value)===pin[i]);
  });
}
