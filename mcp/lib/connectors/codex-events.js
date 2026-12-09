import {createRolloutLeafWatches} from './codex-leaf-watches.js';
import { watch } from 'node:fs';
import { opendir, lstat, stat, realpath } from 'node:fs/promises';
import { resolve, dirname, basename, relative, join, sep } from 'node:path';
import { homedir } from 'node:os';
import { performance } from 'node:perf_hooks';

export function watchCodexFiles({ globs, drain, minIntervalMs = 1000, maxPending = 4096, maxLeafWatches = 32768, maxEntries = 1000000, retryBaseMs = 1000, onError = async () => {}, onResult = () => {}, onFatal = () => {}, watchFn = watch, now = () => performance.now(), epochNow = () => Date.now(), maxColdBatch = 64, coldSliceMs = 20 }) {
  if(!Number.isInteger(maxLeafWatches)||maxLeafWatches<1||maxLeafWatches>100000)throw Error('codex_leaf_watch_limit');
  if(!Number.isInteger(maxColdBatch)||maxColdBatch<1||maxColdBatch>128||!Number.isFinite(coldSliceMs)||coldSliceMs<=0||coldSliceMs>100) throw new Error('codex_cold_slice_limits');
  if(!Number.isInteger(maxPending)||maxPending<2||maxPending>100000||!Number.isFinite(minIntervalMs)||minIntervalMs<0) throw new Error('codex_queue_limits');
  if (!Array.isArray(globs) || !globs.length || globs.length > 8) throw new Error('codex_glob_limit');
  const patterns = globs.map(g => resolve(g.startsWith('~/') ? join(homedir(), g.slice(2)) : g));
  const roots = [...new Set(patterns.map(g => { const i = g.search(/[?*]/); return i < 0 ? dirname(g) : dirname(g.slice(0, i) + (g.slice(0,i).endsWith('/') ? '_' : '')); }))];
  if (roots.some(r => r === '/' || r === homedir())) throw new Error('codex_watch_root_too_broad');
  const regex = patterns.map(g => new RegExp('^' + g.split('/').map(s => s === '**' ? '.*' : s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')).join('/') + '$'));
  const match = f => regex.some(r => r.test(f));
  const pending = new Map(), handles = [], identities = new Map(), targets = new Map();
  const stats = { hints: 0, drains: 0, scans: 0, targetedScans: 0, discoverySteps: 0, errors: 0, bytes: 0, maxActive: 0, lastError: null };
  let closed = false, timer = null, timerAt = null, active = null, scan = null, targetScan = null, discoveryTurn = false, rescan = true, alternate = false, nextStart = 0, hotTurn = true, lastReconcile = null;
  let initialCoverage=false;
  const leaves=createRolloutLeafWatches({watchFn,limit:maxLeafWatches,onHint:hint,onError:fail,onCapacityAvailable:force=>{if(force||!scan){rescan=true;schedule();}}});
  function rootOf(file){return roots.find(r=>file.startsWith(r+sep));}
  function watchLeaf(file){const root=rootOf(file);return root&&leaves.verify(file,root,identities.get(root).canonical);}
  let resolveDone, rejectDone; const done = new Promise((a,b) => { resolveDone=a; rejectDone=b; });
  // Iterators yield at every filesystem boundary, including empty directories.
  // A named event retains only its affected path; unknown/overflow events retain
  // a full scan. No directory census is cached or copied per native callback.
  async function* discover(start = null, root = null) {
    if (start === null) stats.scans++; else stats.targetedScans++;
    let entries = 0;
    async function* walk(file, depth) {
      if (depth > 64) throw new Error('codex_directory_depth_limit');
      let info;
      try { info = await (identities.has(file) ? stat(file) : lstat(file)); }
      catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return; throw e; }
      yield null;
      if (info.isSymbolicLink()) return;
      if (info.isFile()) { if (match(file)) yield { file, genuine: start === file }; return; }
      if (!info.isDirectory()) return;
      let directory;
      try { directory = await opendir(file); }
      catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return; throw e; }
      try {
        yield null;
        // Refuse replacement between classification and opening. Native hints
        // during this traversal remain separate obligations in targets.
        let current;
        try { current = await (identities.has(file) ? stat(file) : lstat(file)); }
        catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return; throw e; }
        if (!current.isDirectory() || current.dev !== info.dev || current.ino !== info.ino) {
          if (!current.isSymbolicLink()) offerTarget(root || roots.find(r => file === r || file.startsWith(r + sep)), file);
          return;
        }
        yield null;
        for (;;) {
          const item = await directory.read();
          yield null;
          if (!item) break;
          if (++entries > maxEntries) throw new Error('codex_discovery_limit');
          const child = join(file, item.name);
          if (item.isFile() && match(child)) yield child;
          else if (item.isDirectory()) yield* walk(child, depth + 1);
        }
      } finally { await directory.close(); }
    }
    // The recursive stream can report only a renamed/deleted directory. Retire
    // stale descendant subscriptions even when the subtree no longer exists.
    // The iterator spends one discovery step per previously registered path.
    for(const base of start===null?roots:[start]){
      for(const existing of leaves.tree(base)){
        if(!existing){yield null;continue;}
        const previousRoot=rootOf(existing);
        leaves.verify(existing,previousRoot,identities.get(previousRoot).canonical);
        yield null;
      }
    }
    if (start !== null) {
      const parts = relative(root, start).split(sep).filter(Boolean);
      if (parts.length > 64) throw new Error('codex_directory_depth_limit');
      let ancestor = root;
      for (const part of parts.slice(0, -1)) {
        ancestor = join(ancestor, part);
        let info;
        try { info = await lstat(ancestor); }
        catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return; throw e; }
        yield null;
        if (!info.isDirectory() || info.isSymbolicLink()) return;
      }
      yield* walk(start, parts.length);
    } else {
      for (const base of roots) yield* walk(base, 0);
    }
  }
  function offerTarget(root, file) {
    const queue = targets;
    if (queue.has(file)) return;
    if (queue.size >= maxPending) {
      // Overflow is explicit full recovery, not silent dropping of a subtree.
      rescan = true;
      return;
    }
    queue.set(file, root);
  }
  function enqueue(file, genuine = false) {
    if (pending.has(file)) { if(genuine) pending.set(file, { attempts:0, due:0, hot:true, signals:Math.min(1000000,(pending.get(file).signals||0)+1) }); return; }
    if (pending.size >= maxPending - (active ? 1 : 0)) {
      rescan = true;
      if(!genuine) return;
      // Preserve a bounded prompt lane even while discovery fills the queue.
      // Evicted discovery work is reoffered by the retained rescan obligation.
      const entries=[...pending];
      const victim=entries.findLast(([,v])=>!v.hot) || entries.at(-1);
      if(!victim)return;
      pending.delete(victim[0]);
    }
    pending.set(file, { attempts:0, due:0, hot:genuine, signals:genuine?1:0 });
  }
  function selectReady() {
    const ready=[...pending].filter(([,v])=>v.due<=now());
    return ready.find(([,v])=>Boolean(v.hot)===hotTurn) || ready[0];
  }
  function schedule() {
    if (closed || active) return;
    // A full queue cannot advance discovery. Wait for its real retry deadline,
    // rather than repeatedly waking just because an iterator remains open.
    let due = (rescan || scan || targetScan || targets.size) && pending.size < maxPending - 1 ? 0 : Infinity;
    for (const v of pending.values()) due = Math.min(due, v.due);
    if (!Number.isFinite(due)) return;
    const at = Math.max(now(), nextStart, due);
    if (timer && timerAt <= at) return;
    if (timer) clearTimeout(timer);
    timerAt=at; timer=setTimeout(() => { timer=null;timerAt=null; active=step().catch(fail).finally(() => { active=null; if(closed) finish(); else schedule(); }); }, Math.max(0, Math.ceil(at-now())));
  }
  function hint(root, event, name) {
    if(closed) return; stats.hints++;leaves.retryOnHint(name==null);
    if(name == null) rescan=true;
    else {
      const f=resolve(root,String(name)), rel=relative(root,f);
      if(rel.startsWith('..'+sep)||rel==='..'||rel.startsWith(sep)) return;
      if (f === root) rescan = true;
      else if (match(f)) enqueue(f, true);
      else if (event === 'rename') offerTarget(root, f);
    }
    schedule();
  }
  async function validateNamed(file) {
    const root = roots.find(r => file.startsWith(r + sep));
    if (!root) return false;
    const parts = relative(root, file).split(sep);
    if (parts.length > 64) throw new Error('codex_directory_depth_limit');
    let path = root;
    for (let i = 0; i < parts.length; i++) {
      path = join(path, parts[i]);
      let info;
      try { info = await lstat(path); }
      catch (e) {
        // Preserve the drain's existing deletion/missing-file contract.
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return true;
        throw e;
      }
      if (info.isSymbolicLink()) return false;
      if (i === parts.length - 1 && info.isDirectory()) {
        if (targets.size >= maxPending) rescan = true;
        else targets.set(file, root);
        return false;
      }
      if (i === parts.length - 1) return info.isFile();
      if (!info.isDirectory()) return true;
    }
    return true;
  }
  async function checkRoots() {
    for (const [root, identity] of identities) {
      const link = await lstat(root);
      const target = await stat(root);
      if (link.dev !== identity.link.dev || link.ino !== identity.link.ino ||
          link.isSymbolicLink() !== identity.link.isSymbolicLink() ||
          target.dev !== identity.target.dev || target.ino !== identity.target.ino ||
          !target.isDirectory()) throw new Error('codex_watch_root_replaced');
    }
  }
  async function step() {
    const begin=now();
    try{return await stepWork();}
    finally{nextStart=Math.max(nextStart,begin+minIntervalMs,begin+10*(now()-begin));}
  }
  async function stepWork() {
    await checkRoots();
    if (!scan && rescan) { leaves.beginCensus();scan = discover(); rescan = false; }
    if (!targetScan && targets.size) {
      const [file, root] = targets.entries().next().value;
      targets.delete(file);
      targetScan = discover(file, root);
    }
    const ready=[...pending].find(([,v]) => v.due<=now());
    alternate=!alternate;
    if((scan || targetScan) && (!ready || alternate)) {
      // Bound discovery to 128 directory entries per scheduled slice.
      for (let i = 0; i < 128; i++) {
        if (pending.size >= maxPending - 1) break;
        discoveryTurn = !discoveryTurn;
        const targeted = Boolean(targetScan && (!scan || discoveryTurn));
        const iterator = targeted ? targetScan : scan;
        if (!iterator) break;
        const x = await iterator.next();
        stats.discoverySteps++;
        if (x.done) { if (targeted) targetScan = null; else {scan = null;leaves.finishCensus();initialCoverage = !rescan;} }
        else if(x.value){
          const file=x.value.file||x.value;
          if(watchLeaf(file))enqueue(file,Boolean(x.value.genuine));
        }
      }
    }
    const batchBegin=now();
    for(let batch=0;batch<maxColdBatch;batch++){
    const selected=selectReady();
    if(!selected) return;
    const [file,work]=selected; pending.delete(file); hotTurn=!Boolean(work.hot);
    const begin=now();stats.drains++;stats.maxActive=1;
    lastReconcile={sequence:stats.drains,causes:[work.hot?"filesystem":work.attempts?"retry":work.continuation||stats.scans>1?"continuation":"startup"],nativeSignals:work.signals||0,success:false,durationMs:null};
    // Registration failure is a coverage fault and must reach the owner, even
    // when the ordinary drain could read the file successfully on this turn.
    if(work.hot)watchLeaf(file);
    try {
      if (work.hot && !await validateNamed(file)) continue;
      const result=await drain(file); stats.bytes+=result?.bytes||0; stats.lastError=null;
      lastReconcile={...lastReconcile,success:!result?.errors,durationMs:now()-begin};onResult(result,lastReconcile);
      if(result?.hasMore && !pending.has(file)) pending.set(file,{attempts:0,due:0,continuation:true});
      // Only the connector's metadata-validated legacy no-read result can
      // share a slice. A real read, hot append or error ends the batch.
      if(!work.hot && result?.legacyUnchanged === true && result.bytes === 0 && result.sourceBytesRead === 0 && !result.hasMore && !result.errors && now()-batchBegin<coldSliceMs) continue;
    } catch(e) {
      stats.errors++;stats.lastError=e.code||e.message; await onError(e);
      if(e.code !== 'ENOENT' && work.attempts<3 && !pending.has(file)) pending.set(file,{attempts:work.attempts+1,due:now()+Math.min(60000,retryBaseMs*2**work.attempts)});
    }
    // Discovery and validated cold files can precede this actual drain.
    // Space the next slice from this service, even when discovery took time.
    nextStart = Math.max(nextStart, now() + minIntervalMs);
    return;
    }
  }
  let failure=null;
  function fail(e){failure=e;stats.lastError=e.code||e.message;void stop().catch(()=>{});onFatal(stats.lastError);}
  function finish() {
    pending.clear(); targets.clear();
    const iterators = [scan, targetScan].filter(Boolean);
    scan = null; targetScan = null;
    Promise.all(iterators.map(s => s.return())).then(
      () => failure ? rejectDone(failure) : resolveDone(stats), rejectDone);
  }
  function stop(){if(closed)return done;closed=true;if(timer)clearTimeout(timer);timer=null;timerAt=null;leaves.close();for(const h of handles)h.close();pending.clear();if(!active)finish();return done;}
  (async()=>{
    for(const root of roots){if(closed)return;const link=await lstat(root);const target=await stat(root);if(closed)return;if(!target.isDirectory())throw new Error('codex_root_missing');identities.set(root,{link,target,canonical:await realpath(root)});
      const h=watchFn(root,{recursive:true},(e,n)=>hint(root,e,n));h.on('error',fail);handles.push(h);
      const p=watchFn(dirname(root),{},(e,n)=>{if(n==null||String(n)===basename(root)){rescan=true;schedule();}});p.on('error',fail);handles.push(p);
    }
    await checkRoots();if(!closed)schedule();
  })().catch(fail);
  return { done, stop, status:()=>({...stats, pending:pending.size, scanning:!!scan||!!targetScan, discoveryPending:targets.size, timer:!!timer, active:!!active, closed, stopped:closed, registeredLeafWatches:leaves.size,coverageFault:leaves.reason,coverageReady:!closed&&initialCoverage&&!rescan&&!scan&&!leaves.incomplete,observers:closed||!initialCoverage||rescan||scan||leaves.incomplete?0:handles.length+leaves.size, scheduled:!!timer, dirty:pending.size>0||!!scan||!!targetScan||targets.size>0||rescan, nextScheduledAt:timerAt===null?null:epochNow()+Math.ceil(Math.max(0,timerAt-now())), retryState:stats.lastError?(timer?"scheduled":"exhausted"):"none", lastReconcile}), hint };
}
