import { lstatSync, opendirSync, openSync, fstatSync, readSync, closeSync, watch, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {readCleanCoverage} from './slack-policy-sql.js';
const run=promisify(execFile);
import { POLICY_DIR, STORAGE_DIR, memoryLedgerPath } from '../config.js';
import { CAPS } from '../validation.js';
import { deserializeCheckpoint, verifyPrefix } from '../synthesis/ledger-checkpoint.js';

const hash = createHash('sha256').update(JSON.stringify([CAPS.ACTIVE_EMBED_MODEL_VERSION,'ledger','ledgers/memory.jsonl'])).digest('hex');


function stat(path) {
  try { return lstatSync(path,{bigint:true}); }
  catch (error) { if(error.code==='ENOENT')return null; throw error; }
}
function stamp(st) {
  return st && [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join('/');
}
function factSuffix(ledger, pin, eof, end=Number(pin.size)) {
  const remaining = end - eof;
  if (remaining === 0) return 'empty';
  if (!eof || remaining < 0 || remaining > 64 * 1024) return false;
  const fd = openSync(ledger, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(fstatSync(fd, {bigint:true})) !== stamp(pin)) return false;
    const bytes = Buffer.alloc(remaining);
    if (readSync(fd, bytes, 0, remaining, eof) !== remaining || bytes.at(-1) !== 10) return false;
    const lines = new TextDecoder('utf-8', {fatal:true}).decode(bytes).split('\n');
    lines.pop();
    const facts=lines.every(line => {
      const row = JSON.parse(line);
      return row?.kind === 'fact' && typeof row.id === 'string' && !Object.hasOwn(row,'policy_kind');
    });
    return facts && createHash('sha256').update(bytes).digest('hex');
  } finally { closeSync(fd); }
}
function readSlackQuotePolicy(root, previous, onBusyWal, walView) {
  // A source row can corroborate an excised fact under an unrelated ID.
  // Without a verified reverse association, any such exclusion prohibits quoting.
  const storage = root ? join(root, 'storage') : STORAGE_DIR;
  const policy = root ? join(root, 'policy') : POLICY_DIR;
  const ledger = root ? join(root, 'ledgers/memory.jsonl') : memoryLedgerPath();
  const predicates = join(policy, 'predicates.jsonl');
  const drops = join(storage, 'salience-sidecars');
  const projection = join(storage, 'repair-projections', hash + '.sqlite');
  const pins=new Map();
  function pin(path) { const st=stat(path);pins.set(path,stamp(st));return st; }
  const ls=pin(ledger), pred=pin(predicates), dir=pin(drops);
  if(!pin(policy)?.isDirectory() || !ls?.isFile() || (pred && (!pred.isFile() || pred.size!==0n)))return null;
  if(dir) {
    if(!dir.isDirectory())return null;
    const handle=opendirSync(drops);
    try {
      let count=0;
      for(let entry;(entry=handle.readSync());) {
        if(++count>1024 || /^retroactive-drop-.*\.jsonl$/.test(entry.name))return null;
      }
    } finally {handle.closeSync();}
  }
  // A new clean policy database must still describe the same source ledger.
  // A directory mutation can be an unrelated atomic policy-sidecar write.
  // Hold its identity while checking the named predicate and enumerating drops
  // again. The refreshed generation must then remain stable through return.
  if (previous) {
    if (ls.dev!==previous.ledger.dev || ls.ino!==previous.ledger.ino ||
        ls.size<previous.ledger.size ||
        [...pins].some(([path,after])=>{
          if(path===ledger || previous.pins.get(path)===after)return false;
          if(path!==policy && path!==drops)return true;
          const before=previous.pins.get(path);
          return !before || !after || before.split('/').slice(0,2).join('/')!==after.split('/').slice(0,2).join('/');
        })) return null;
    if (stamp(ls)!==stamp(previous.ledger) && (!verifyPrefix(ledger,previous.checkpoint).ok ||
        factSuffix(ledger,ls,previous.checkpoint.eof,Number(previous.ledger.size))!==previous.suffix ||
        !factSuffix(ledger,ls,Number(previous.ledger.size)))) return null;
  }
  const ds=pin(projection);
  // immutable=1 never creates SQLite WAL/SHM files. An uncheckpointed WAL
  // or rollback journal would make the main file alone insufficient.
  if (walView) {
    if (walView.path!==projection || walView.ledger!==ledger) return null;
    for (const [path,old] of walView.pins) if (stamp(pin(path))!==old) return null;
  }
  for(const suffix of ['-wal','-journal']) {
    const journal=pin(projection+suffix);
    if (journal && (!journal.isFile() || journal.size!==0n)) {
      if (walView && suffix==='-wal') continue;
      if (suffix==='-wal' && journal.isFile() && journal.size>0n) onBusyWal?.(projection+suffix);
      return null;
    }
  }
  if(!ds?.isFile() || ds.nlink!==1n || ds.uid!==BigInt(process.getuid()) || (ds.mode & 0o077n))return null;
  if (walView && [...walView.pins].some(([path,old])=>pins.get(path)!==old)) return null;
  const url=pathToFileURL(projection);
  url.searchParams.set('immutable','1');
  const coverageText=walView ? walView.coverage : readCleanCoverage(url.href,ledger);
  if (!coverageText) return null;
  const coverage=JSON.parse(coverageText), checkpoint=deserializeCheckpoint(coverage.checkpoint);
  let suffix;
  if (!checkpoint || coverage.identity!==ls.dev+':'+ls.ino || !verifyPrefix(ledger,checkpoint).ok ||
      !(suffix=factSuffix(ledger,ls,checkpoint.eof))) return null;
  return {lineage:{ledger:ls,pins,checkpoint,suffix},
    verify() {
      try { return [...pins].every(([path, before]) => stamp(stat(path)) === before); }
      catch { return false; }
    },
  };
}
// Build one authority snapshot for the entire batch; callers recheck it before disclosure.
export function openSlackQuotePolicy({root} = {}) {
  try { return readSlackQuotePolicy(root); }
  catch { return null; }
}

// An ordinary catch-up request also serves first-run systems where the
// canonical memory ledger has never been created. Existing projection or
// policy evidence makes a missing ledger unverifiable.
export function openSlackHistoryPolicy(options={}) {return historyPolicy(options);}
function historyPolicy({root, onBusyWal}={},walView) {
  let prior;
  try { prior=readSlackQuotePolicy(root, undefined, onBusyWal,walView); } catch { return null; }
  if (prior) {
    let attempted=false, busyWal=null;
    function refresh(onBusy,view) {
      try {
        const refreshed=readSlackQuotePolicy(root,prior.lineage,onBusy,view);
        if (!refreshed?.verify()) return false;
        prior=refreshed;
        return true;
      } catch {return false;}
    }
    return {async settle(){
      if (!busyWal) return;
      const path=busyWal;
      busyWal=null;
      if (await waitForWalCheckpoint(path)) refresh();
      else {
        const view=await readSandboxedWal(path,root);
        if (!view || !refresh(undefined,view)) refresh();
      }
    }, verify(){
      if(prior.verify())return true;
      if(attempted)return false;
      attempted=true;
      return refresh(path => {busyWal=path;});
    }};
  }
  const storage=root ? join(root,'storage') : STORAGE_DIR;
  const policy=root ? join(root,'policy') : POLICY_DIR;
  const ledger=root ? join(root,'ledgers/memory.jsonl') : memoryLedgerPath();
  try {
    const absent=[ledger,join(storage,'repair-projections'),join(storage,'salience-sidecars')];
    if (absent.some(path=>stat(path))) return null;
    const policyPin=stat(policy);
    if (policyPin) {
      if (!policyPin.isDirectory()) return null;
      const dir=opendirSync(policy);
      try {if(dir.readSync())return null;}finally{dir.closeSync();}
    }
    return {verify(){try{return absent.every(path=>!stat(path)) && stamp(stat(policy))===stamp(policyPin);}catch{return false;}}};
  } catch {return null;}
}

// This wait exists only for a catch-up request that observed a nonempty WAL.
// Prefer the native truncate/unlink signal. A single deadline handles a
// missed event or an open writer that never checkpoints. No SQLite locks.
function waitForWalCheckpoint(path) {
  const cleared=()=>{
    try {const current=stat(path);return !current || (current.isFile() && current.size===0n);}
    catch {return false;}
  };
  if (cleared()) return Promise.resolve(true);
  return new Promise(resolve=>{
    let handle, events=0;
    const finish=()=>{clearTimeout(deadline);handle?.close();resolve(cleared());};
    const deadline=setTimeout(finish,150);
    try {
      handle=watch(path,()=>{
        if (cleared()) finish();
        else if (++events>=8) handle.close();
      });
      handle.on('error',()=>handle.close());
      if (cleared()) finish();
    } catch {if (cleared()) finish();}
  });
}

export async function openSlackHistoryPolicyForCatchup({root}={}) {
  let busyWal;
  const policy=openSlackHistoryPolicy({root,onBusyWal:path=>{busyWal=path;}});
  if (policy || !busyWal) return policy;
  if (await waitForWalCheckpoint(busyWal)) return openSlackHistoryPolicy({root});
  const view=await readSandboxedWal(busyWal,root);
  return (view && historyPolicy({root},view)) || openSlackHistoryPolicy({root});
}

// mode=ro can still create or modify SQLite's WAL index. The OS sandbox
// denies that even if a sidecar is swapped between inspection and open.
// The public server has one production authority. Concurrent queries may share
// its in-flight SQL transaction, then each verifies its own source and pins.
// A second root cannot start another child while the slot is occupied.
let inFlightWal=null;
function readSandboxedWal(wal,root) {
  if (inFlightWal) return inFlightWal.wal===wal && inFlightWal.root===root ? inFlightWal.promise : null;
  const promise=readWalTransaction(wal,root).finally(()=>{inFlightWal=null;});
  inFlightWal={wal,root,promise};
  return promise;
}
async function readWalTransaction(wal,root) {
  if (process.platform!=='darwin') return null;
  const path=wal.slice(0,-4), ledger=root ? join(root,'ledgers/memory.jsonl') : memoryLedgerPath();
  try {
    const pins=new Map();
    for (const [file,limit] of [[path,Infinity],[wal,4*1024*1024],[path+'-shm',128*1024]]) {
      const st=stat(file);
      if (!st?.isFile() || st.nlink!==1n || st.uid!==BigInt(process.getuid()) ||
          (st.mode & 0o022n) || st.size===0n || Number(st.size)>limit) return null;
      pins.set(file,stamp(st));
    }
    const {stdout}=await run('/usr/bin/sandbox-exec',['-p',
      '(version 1)(allow default)(deny file-write*)(deny network*)',
      process.execPath,fileURLToPath(new URL('./slack-policy-sql.js',import.meta.url)),path,ledger],
      {timeout:750,killSignal:'SIGKILL',maxBuffer:128*1024,env:{},encoding:'utf8'});
    const coverage=JSON.parse(stdout);
    if (typeof coverage!=='string' || coverage.length>65536) return null;
    return {path,ledger,pins,coverage};
  } catch {return null;}
}
