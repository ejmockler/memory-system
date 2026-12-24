import { taskFailure } from '../mcp/lib/connectors/task-failures.js';
// Classification, not a second ingestion cursor. Restart always reconciles all
// derived consumers from their own durable inputs/checkpoints before going idle.
import { openSync, closeSync, fstatSync, readSync, constants } from 'node:fs';

export function createDerivedLedgerInput({ path, changed, batchBytes = 64 * 1024, maxLineBytes = 16 * 1024 * 1024 }) {
  if (!Number.isSafeInteger(batchBytes) || batchBytes < 1 || !Number.isSafeInteger(maxLineBytes) || maxLineBytes < batchBytes) throw new TypeError('invalid classifier bounds');
  let identity = null, offset = 0, partial = Buffer.alloc(0), witness = Buffer.alloc(0);
  const read = (fd, start, length) => { const b = Buffer.alloc(length); return b.subarray(0, readSync(fd,b,0,length,start)); };
  function reset(fd, st) {
    identity = `${st.dev}:${st.ino}`;
    // Cold reconciliation consumes historical complete rows. Keep the partial
    // final line eligible so completing it after startup cannot hide a fact.
    const tail = read(fd, Math.max(0, st.size - maxLineBytes), Math.min(st.size,maxLineBytes));
    const end = tail.lastIndexOf(10);
    if (end < 0 && st.size > maxLineBytes) throw new Error('derived_ledger_line_exceeds_bound');
    offset = Math.max(0, st.size - tail.length) + end + 1;
    partial = Buffer.alloc(0);
    witness = read(fd,Math.max(0,offset-128),Math.min(offset,128));
    changed({facts:true,bm25:true});
  }
  function step() {
    let fd;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (e) { if (e.code === 'ENOENT') { identity=null; offset=0; partial=Buffer.alloc(0); witness=Buffer.alloc(0); return {}; } throw e; }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error('unsafe_derived_ledger');
      if (identity !== `${st.dev}:${st.ino}` || st.size < offset || !read(fd,Math.max(0,offset-witness.length),witness.length).equals(witness)) reset(fd,st);
      const bytes = read(fd,offset,Math.min(batchBytes,Math.max(0,st.size-offset)));
      if (!bytes.length) return {};
      const data = Buffer.concat([partial,bytes]);
      let start=0, fact=false, bm25=false;
      for(let end=data.indexOf(10);end>=0;end=data.indexOf(10,start)) {
        if(end-start>maxLineBytes) throw new Error('derived_ledger_line_exceeds_bound');
        try { const row=JSON.parse(data.subarray(start,end).toString('utf8'));
          if(row?.kind === 'fact') fact=true;
          if(typeof row?.id === 'string' && row.id.length && typeof row?.content === 'string' && row.content.length) bm25=true;
        } catch {}
        start=end+1;
      }
      if(data.length-start>maxLineBytes) throw new Error('derived_ledger_line_exceeds_bound');
      // Notify before moving the classifier frontier; a throwing enqueue must
      // leave the chunk retryable. Consumers own their durable acknowledgments.
      if(fact || bm25) changed({facts:fact,bm25});
      partial=Buffer.from(data.subarray(start)); offset+=bytes.length;
      witness=read(fd,Math.max(0,offset-128),Math.min(offset,128));
      return { progress:true, backlog:offset<st.size };
    } finally { closeSync(fd); }
  }
  return { step, status:()=>({offset,partialBytes:partial.length,initialized:identity!==null}) };
}

// Exact production adapter; functions remain injectable for private fixtures.
export function createDerivedMaintenance({ ledgerPath, queuePath, wake, thread, project, bm25, engagement, lag, queueExists, indexCompaction, indexWalPaths = [],
  wallNow = Date.now, paused = () => process.env.MEMORY_WATERMARK_PAUSE_SYNTHESIS === '1' }) {
  const input = createDerivedLedgerInput({path:ledgerPath, changed:({facts,bm25})=>{
    if(facts) for(const name of ['@thread','@project']) wake(name);
    if(bm25) wake('@bm25');
  }});
  const checkResult = (result, acknowledgedErrors = 0) => {
    const nextDelayMs = Number.isFinite(result?.next_transition_ms)
      ? Math.max(1,result.next_transition_ms-wallNow()) : null;
    if(result?.errors > acknowledgedErrors || result?.action === 'rebuild_failed') {
      // A rejected bucket does not revoke other retained facts' eligibility or
      // expiry deadlines. Preserve that independent cause through finite retries.
      const error = taskFailure('derived_result_rejected');
      if(nextDelayMs !== null) error.nextDelayMs = nextDelayMs;
      throw error;
    }
    return nextDelayMs === null ? result : {...result,nextDelayMs};
  };
  const checked = async work => checkResult(await work());
  return {
    jobs: {
      '@classify':()=>input.step(),
      '@thread':()=>paused() ? {blocked:true} : checked(thread),
      '@project':()=>paused() ? {blocked:true} : checked(project),
      '@bm25':()=>checked(bm25),
      '@engagement':async()=>{
        const result = await engagement();
        // A quarantined record has a durable disposition and a committed cursor.
        // Preserve that count for operators. Only outstanding errors need a retry.
        const acknowledged = Number.isSafeInteger(result?.quarantined) &&
          result.quarantined > 0 && result.quarantined <= result.signals
          ? result.quarantined : 0;
        checkResult(result, acknowledged);
        return {backlog:typeof result?.backlog === 'boolean' ? result.backlog : queueExists(),
          progress:result?.signals > 0};
      },
      '@lag':()=>checked(lag),
      ...(indexCompaction ? {'@index':()=>checked(indexCompaction)} : {}),
    },
    ledgerJobs:['@classify'],sourceJobs:['@lag'],cursorJobs:['@lag'],
    jobFiles:[{path:queuePath,suffixPrefixes:['.draining.','.pending.'],tasks:['@engagement']},
      ...indexWalPaths.map(path=>({path,optional:true,tasks:['@index']}))],
  };
}

// Production wiring owns these floors; fixture adapters may use virtual time.
export const DERIVED_JOB_FLOORS = Object.freeze({'@thread':300_000,'@project':300_000,'@lag':300_000,'@bm25':1_200_000,'@index':1_200_000});
