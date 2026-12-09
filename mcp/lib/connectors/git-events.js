// Native notifications are wake hints, never message acknowledgements. The
// connector commits its durable ID cursor only after the corresponding append.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
const readGitPaths = repo => new Promise(resolve=>execFile('git',['-C',repo,'rev-parse','--path-format=absolute','--absolute-git-dir','--git-common-dir'],{encoding:'utf8',timeout:10000,maxBuffer:65536},(error,stdout)=>resolve(error?[]:stdout.trim().split('\n').filter(Boolean))));
const yieldLoop = () => new Promise(resolve=>setImmediate(resolve));
import { basename, dirname, resolve, sep } from 'node:path';

export const GIT_SERVICE_MIN_INTERVAL_MS = 10_000;

export function watchGitInputs({ repoRoots, walkDepth = 3, drain, watch, stat = lstatSync,
  now = () => performance.now(), wallNow = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  boundedCapture = false, minIntervalMs = 60000, debounceMs = 250, retryMs = 1000, maxRetries = 3,
  readBackgroundPosition, afterRefresh = async () => {}, readDirectory = readdirSync, onObserverFailure = () => {}, resolveMetadata = readGitPaths, yieldControl = yieldLoop, maxObservers = 20000, onError = () => {}, onFatal = () => {}, onResult = () => {} }) {
  if (typeof drain !== 'function' || typeof watch !== 'function') throw new TypeError('drain and explicit observer backend required');
  for (const n of [minIntervalMs, debounceMs, retryMs, maxRetries, maxObservers]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('invalid wake bound');
  }
  if (!Array.isArray(repoRoots) || !repoRoots.length || !Number.isSafeInteger(walkDepth) || walkDepth < 0)
    throw new TypeError('invalid discovery roots');
  const roots = [...new Set(repoRoots.map(p => resolve(p)))];
  let stopped = false, active = null, timer = null, scheduledAt = null, dirty = false;
  let lastStart = -Infinity, cooldownUntil = -Infinity, failures = 0, retryPending = false;
  const observers = new Map();
  let surfaces = [], fullPending = true, refreshPending = false;
  let lossQueued = false, lossSweepActive = false, lossScans = 0, completedLossScans = 0;
  function requestFullRescan() {
    if (stopped) return;
    lossQueued = true;
    if (!lossSweepActive) {
      dirty = true;
      causes.add('filesystem');
      schedule();
    }
  }
  const selectedPending = new Set();
  const backgroundPending = new Set();
  let preferBackground = false;
  let initialBackground = true;
  const surfaceFailures = new Map();
  const plans = new Map();
  const planConflicts = new Set();
  let topologyPending = true, lastObserverFailure = null;
  const MAX_ATTACHMENT_ROUNDS = 3;
  let causes = new Set(['startup']), nativeSignals = 0, sequence = 0, lastReconcile = null;
  const record = (success, started, wake) => ({sequence, causes:wake.causes, nativeSignals:wake.nativeSignals,
    success, durationMs:Math.max(0, now()-started)});
  const safe = (fn, value) => { try { fn(value); } catch {} };
  const earliestStart = () => Math.max(lastStart + minIntervalMs, cooldownUntil);
  function schedule(delay = debounceMs) {
    if (stopped || active || timer !== null || !dirty) return;
    // First event sets the timer; subsequent events never postpone it.
    const wait = Math.ceil(Math.max(delay, earliestStart() - now(), 0));
    scheduledAt = wallNow() + wait;
    timer = setTimer(run, wait);
  }
  function wake(selected = null, refresh = false, discoveryOnly = false) {
    refreshPending ||= refresh;
    if(selected?.size || discoveryOnly) {
      for(const repo of selected) {selectedPending.add(repo);surfaceFailures.delete(repo);}
    } else {fullPending=true;surfaceFailures.clear();}
    if (stopped) return;
    causes.add('filesystem'); nativeSignals = Math.min(1000000, nativeSignals+1);
    dirty = true;
    schedule();
  }
  async function run() {
    timer = null; scheduledAt = null;
    if (stopped || active || !dirty) return;
    // A host timer can run early; keep the pending work intact until eligible.
    if (now() < earliestStart()) { schedule(0); return; }
    dirty = false;
    retryPending = false;
    lastStart = now();
    sequence = Math.min(Number.MAX_SAFE_INTEGER, sequence+1);
    const wake = {causes:[...causes],nativeSignals}; causes = new Set(); nativeSignals = 0;
    if (lossQueued && !lossSweepActive) {
      lossQueued = false;
      lossSweepActive = true;
      lossScans++;
      // Enumerate the whole permitted namespace again, keeping its existing
      // native handles. No cached discovery plan can stand in for this scan.
      plans.clear();
      fullPending = true;
      surfaceFailures.clear();
    }
    const full=fullPending, refreshPlan=full || refreshPending, selected=[...selectedPending];
    fullPending=false; refreshPending=false;
    if (!boundedCapture) selectedPending.clear();
    let scope=full?{kind:'full'}:{kind:'selected_surfaces',surfaces:selected};
    let captureStarted = null;
    active = Promise.resolve().then(async () => {
      // Ordinary metadata changes retain the attached plan and avoid thousands
      // of discovery stats and rev-parse subprocesses. Topology ambiguity
      // refreshes the whole plan before capture, as does every failed drain.
      if (refreshPlan) {
        // Validate retained coverage before reusing any cached subtree. New
        // membership invalidates only the plans that own that dependency.
        const previousSurfaces = new Set(surfaces);
        let changed = await validateAttached();
        queueChangedOwners(changed);
        invalidatePlans(changed);
        let stable = false;
        for (let round = 0; round < MAX_ATTACHMENT_ROUNDS; round++) {
          await refresh();
          await afterRefresh();
          changed = await validateAttached();
          if (!changed.size) { stable = true; topologyPending = false; break; }
          queueChangedOwners(changed);
          invalidatePlans(changed);
          topologyPending = true;
        }
        if (!stable) throw new Error('git_log_topology_catchup_pending');
        // Full capture already schedules every surface. Reserve the foreground
        // queue for fresh hints while the initial inventory drains.
        if (!full) {
          for (const repo of surfaces) {
            if (!previousSurfaces.has(repo)) selectedPending.add(repo);
          }
        }
      }
      if (!boundedCapture) {
        if (!full && selectedPending.size) {
          scope = {kind:'selected_surfaces', surfaces:[...new Set([...selected, ...selectedPending])]};
        }
        selectedPending.clear();
        if (!full) {
          scope.surfaces = scope.surfaces.filter(repo => surfaces.includes(repo));
          if (!scope.surfaces.length) return {errors:0, repos:0};
        }
      }
      if (boundedCapture) {
        const allowed = new Set(surfaces);
        for (const queue of [selectedPending, backgroundPending]) {
          for (const repo of queue) if (!allowed.has(repo)) queue.delete(repo);
        }
        if (full) {
          let ordered = surfaces;
          if (initialBackground && readBackgroundPosition) {
            const previous = await readBackgroundPosition();
            // A removed surface still has an insertion point in the sorted census.
            const pivot = typeof previous === 'string' ? surfaces.findIndex(repo => repo > previous) : 0;
            if (pivot > 0) ordered = surfaces.slice(pivot).concat(surfaces.slice(0, pivot));
            preferBackground = true;
          }
          initialBackground = false;
          for (const repo of ordered) {
            if ((surfaceFailures.get(repo) || 0) <= maxRetries) backgroundPending.add(repo);
          }
        }
        const queue = selectedPending.size && (!preferBackground || !backgroundPending.size)
          ? selectedPending : backgroundPending;
        const repo = queue.values().next().value;
        if (!repo) return {errors:0, repos:0};
        queue.delete(repo);
        // A current snapshot satisfies both obligations. A hint delivered
        // during the await below re-adds its independent newer obligation.
        selectedPending.delete(repo);
        backgroundPending.delete(repo);
        preferBackground = queue === selectedPending;
        scope = {kind:'selected_surfaces', surfaces:[repo], boundedPage:true};
        if (readBackgroundPosition && queue === backgroundPending) scope.backgroundPage = true;
      }
      captureStarted = now();
      return drain(scope);
    });
    try {
      const result = await active;
      if (lastObserverFailure) throw new Error('git_log_capture_finished_without_observer');
      if (result?.errors) throw new Error('git_log_drain_failed');
      if(result?.hasMore) {
        if(!Array.isArray(result.continuationSurfaces) || !result.continuationSurfaces.length || result.continuationSurfaces.some(p=>typeof p!=="string"||!p.startsWith("/"))) throw new Error("invalid Git continuation");
        for(const repo of result.continuationSurfaces)(boundedCapture ? backgroundPending : selectedPending).add(repo);
        dirty=true;causes.add(boundedCapture ? "continuation" : "backlog");
      }
      if (boundedCapture && (selectedPending.size || backgroundPending.size)) {
        dirty=true; causes.add('continuation');
      }
      if (boundedCapture && captureStarted !== null) surfaceFailures.delete(scope.surfaces[0]);
      if (lossSweepActive && !backgroundPending.size) {
        lossSweepActive = false;
        if (!surfaceFailures.size) completedLossScans++;
        if (lossQueued) {dirty = true; causes.add('filesystem');}
      }
      failures = 0;
      lastReconcile = record(true,lastStart,wake);
      try { onResult(result,lastReconcile); } catch {}
    } catch {
      failures++;
      lastReconcile = record(false,lastStart,wake);
      safe(onError, 'git_log_drain_failed');
      if (boundedCapture && captureStarted !== null) {
        const repo = scope.surfaces[0];
        const count = (surfaceFailures.get(repo) || 0) + 1;
        surfaceFailures.set(repo, count);
        if (count <= maxRetries) backgroundPending.add(repo);
        // A failed surface does not restart the whole census or prevent
        // independent repositories from consuming their existing obligations.
        if (!stopped && (selectedPending.size || backgroundPending.size)) {
          dirty=true; retryPending=true; causes.add('retry');
        }
      } else {
        fullPending=true;
        // Finite retries are attached to this failed coverage operation.
        if (!stopped && failures <= maxRetries) {
          dirty=true; retryPending=true; causes.add('retry');
        }
      }
    } finally {
      // Reserve nine times this drain's measured wall duration as rest. Under
      // continuous hints, drain wall time is at most10% of start-to-start time.
      // Only a pending causal wake allocates a timer; quiet idle still has none.
      // Discovery is not repeated per surface and must not impose a
      // multi-minute capture cooldown on the next eligible repository.
      const chargedStart = boundedCapture
        ? (captureStarted ?? (failures === 0 ? now() : lastStart))
        : lastStart;
      const finished = now();
      // A slow discovery can put the first history capture much later than
      // its reconcile start. Its successor also observes the capture floor.
      cooldownUntil = Math.max(
        finished + 9 * Math.max(0, finished - chargedStart),
        captureStarted === null ? -Infinity : captureStarted + minIntervalMs,
      );
      if (lossSweepActive && !dirty && failures > 0) {
        lossSweepActive = false;
        if (lossQueued) {dirty = true; causes.add('filesystem');}
      }
      active = null;
      if (!stopped && dirty) schedule(retryPending ? retryMs : debounceMs);
    }
  }
  function fatal(error) {
    if (stopped) return;
    const reason = error?.message;
    lastObserverFailure = typeof reason === 'string' && /^git_(?:log|native)_[a-z_]{1,60}$/.test(reason)
      ? reason : 'git_log_observer_failed';
    // Report lost observation immediately, even while a legitimate sampled
    // capture is still completing. No path or OS exception is exposed.
    safe(onObserverFailure, lastObserverFailure);
    void stop();
    safe(onFatal, lastObserverFailure);
  }
  async function stop() {
    stopped = true; dirty = false;
    if (timer !== null) clearTimer(timer);
    timer = null; scheduledAt = null;
    for (const entry of observers.values()) { try { entry.observer.close(); } catch {} }
    observers.clear();
    if (active) { try { await active; } catch {} }
  }
  const identity = path => { try { return stat(path); } catch(e) { if(e.code==='ENOENT'||e.code==='ENOTDIR')return null; throw e; } };
  // A directory marker guards which directory is attached. Ordinary content
  // writes inside that same directory do not replace the observer.
  const stamp = st => !st ? null : (st.isDirectory() ? [st.dev,st.ino,st.mode] :
    [st.dev,st.ino,st.mode,st.size,st.mtimeMs,st.ctimeMs]).join(':');
  const discoverable = entry => entry.isDirectory() && !entry.name.startsWith('.') &&
    entry.name !== 'node_modules' && entry.name !== 'Library';
  function queueChangedOwners(changed) {
    // Validation is positive causal evidence, including changes whose native
    // hint was missed during attachment. Preserve the complete shared-owner
    // union before invalidation discards the old plans. Discovery ancestry
    // alone does not reopen unrelated repository holds.
    const affected = new Set();
    for (const key of changed) {
      for (const repo of observers.get(key)?.repos || []) affected.add(repo);
      for (const [path, plan] of plans) {
        const entry = plan.entries.get(key);
        if (!entry) continue;
        for (const repo of entry.repos) affected.add(repo);
        if (surfaces.includes(path)) affected.add(path);
      }
    }
    for (const repo of affected) {
      selectedPending.add(repo);
      surfaceFailures.delete(repo);
    }
  }
  function invalidatePlans(changed) {
    if (!changed.size) return;
    // This pass is memory-only. Physical reads are limited to the changed
    // dependency owners on refresh, not a new census of stable subtrees.
    const affected = new Set();
    for (const [path, plan] of plans) {
      if ([...plan.entries.keys()].some(key => changed.has(key))) affected.add(path);
    }
    for (const [path, plan] of plans) {
      if (plan.descendants.some(child => affected.has(child))) plans.delete(path);
    }
    for (const path of affected) plans.delete(path);
    // Root guards can change before a missing root has any own dependency.
    for (const root of roots) plans.delete(root);
  }
  async function validateAttached() {
    let checked = 0;
    const changed = new Set(planConflicts);
    if (stopped) throw new Error('git_log_stopped_before_capture');
    for (const [key, entry] of observers) {
      if (++checked % 64 === 0) await yieldControl();
      if (stopped) throw new Error('git_log_stopped_before_capture');
      const st = identity(entry.path);
      if (!st || !st.isDirectory() || st.isSymbolicLink() || st.dev !== entry.dev || st.ino !== entry.ino) {
        changed.add(key);
        continue;
      }
      if (entry.scannedChildren && (st.mtimeMs !== entry.snapshot.mtimeMs || st.ctimeMs !== entry.snapshot.ctimeMs)) {
        const children = readDirectory(entry.path, {withFileTypes:true}).filter(discoverable);
        if (children.length !== entry.children.size || children.some(child => !entry.children.has(child.name))) changed.add(key);
      }
      for (const [path, expected] of entry.markers) {
        if (stamp(identity(path)) !== expected) changed.add(key);
      }
    }
    return changed;
  }
  async function refresh() {
    planConflicts.clear();
    let visited=0;
    const usedPlans = new Set(), found = new Set();
    let currentPlan = null;
    const newPlan = path => ({path, entries:new Map(), descendants:[], surfaces:[]});
    const rootPlan = newPlan('@root-guards');
    const desired = new Map();
    function attach(path, recursive, role) {
      path = resolve(path);
      const st = identity(path);
      if (!st || !st.isDirectory() || st.isSymbolicLink()) return null;
      const key = `${recursive?'tree':'dir'}:${path}`;

      let entry = observers.get(key);
      if(entry && (entry.dev!==st.dev || entry.ino!==st.ino)) {
        entry.observer.close(); observers.delete(key); entry=null;
      }
      if(!entry) {
        if(observers.size>=maxObservers)throw new Error('git_log_observer_limit');
        entry={path,dev:st.dev,ino:st.ino,repos:new Set(),roles:new Set(),children:new Set(),guardNames:new Set(),markers:new Map(),snapshot:st};
        const observer=watch(path,{recursive,getRules:()=>({discovery:entry.roles.has('discovery'),guardOnly:[...entry.roles].every(x=>x==='guard'),children:[...entry.children].sort(),names:[...new Set([...entry.guardNames,'.git',...(entry.roles.has('metadata')?['HEAD','refs','logs','packed-refs','config','shallow','commondir','worktrees','info']:[]),...(entry.roles.has('graph-info')?['grafts']:[])])].sort()})},(event,filename)=>{
          if(stopped)return;
          if(filename==null){
            // An unnamed event from a detached discovery-only directory is
            // positive subtree-topology evidence, not unknown repository work.
            // Keep the broad fallback for a still-current inode and mixed roles.
            if (event==='rename' && !entry.refreshing && entry.roles.size===1 && entry.roles.has('discovery')) {
              try {
                const current=identity(path);
                if (!current || current.dev!==entry.dev || current.ino!==entry.ino) {
                  wake(new Set(surfaces.filter(repo => repo===path || repo.startsWith(path+sep))), true, true);
                  return;
                }
              } catch {fatal();return;}
            }
            // A boundary vnode reports every sibling create/unlink without a name.
            // Only the guarded components can change this subscription's coverage.
            if(!entry.refreshing && entry.roles.size===1 && entry.roles.has('guard') && entry.markers.size){
              try {
                const current=identity(path);
                if(current?.dev===entry.dev && current.ino===entry.ino &&
                    [...entry.markers].every(([marker,expected])=>stamp(identity(marker))===expected))return;
              } catch {fatal();return;}
            }
            wake();return;
          }
          const name=String(filename);
          if(recursive) {
            // Only refs/logs/worktrees are subscribed recursively. Object
            // databases are never watched or enumerated by this adapter.
            if(!name.endsWith('.lock'))wake(entry.roles.has('worktrees')?null:entry.repos);
          } else if(entry.roles.has('metadata') && entry.repos.size && ['refs','logs','info'].includes(name)) {
            // A named metadata topology hint invalidates attachment coverage,
            // but its capture obligation belongs only to these known surfaces.
            // Do not restart completed repositories or reopen unrelated holds.
            wake(entry.repos, true);
          } else if(entry.guardNames.has(name) || name==='.git' || ['commondir','worktrees','refs','logs','info'].includes(name)) wake();
          else if(entry.roles.has('graph-info') && name==='grafts') wake(entry.repos);
          else if(entry.roles.has('metadata') && ['HEAD','packed-refs','config','shallow'].includes(name)) wake(entry.repos);
          else if(entry.roles.has('discovery') && event==='rename' && !name.startsWith('.') && !['Library','node_modules'].includes(name)) {
            try {const child=identity(resolve(path,name));
              if(entry.children.has(name) || (child?.isDirectory()&&!child.isSymbolicLink())) {
                // Membership changes require attachment refresh, not a full
                // capture census or reopening unrelated exhausted surfaces.
                const subtree = resolve(path,name);
                wake(new Set(surfaces.filter(repo => repo === subtree || repo.startsWith(subtree + sep))), true, true);
              }
            } catch {fatal();}
          }
        });
        entry.observer=observer; observers.set(key,entry); observer.on('error',fatal);
        const after=identity(path);
        if(!after || after.dev!==st.dev || after.ino!==st.ino)throw new Error('git_log_attachment_race');
      }
      let contribution = currentPlan.entries.get(key);
      if (!contribution) {
        contribution = {path, dev:st.dev, ino:st.ino, repos:new Set(), roles:new Set(),
          children:new Set(), guardNames:new Set(), markers:new Map(), snapshot:st, scannedChildren:false};
        currentPlan.entries.set(key, contribution);
      }
      contribution.roles.add(role);
      return contribution;
    }
    function anchor(target) {
      // Watch only the next component toward the intended root, never all
      // home-directory events. Creation walks the chain on the next drain.
      let path=dirname(target);
      while(!identity(path)?.isDirectory()) {const parent=dirname(path);if(parent===path)return;path=parent;}
      const entry=attach(path,false,'guard');
      if(entry){const name=target.slice(path.length+(path.endsWith(sep)?0:1)).split(sep)[0];entry.guardNames.add(name);entry.markers.set(resolve(path,name),stamp(identity(resolve(path,name))));}
    }
    async function metadata(repo) {
      let paths=await resolveMetadata(repo);
      if(stopped)throw new Error('git_log_stopped_during_discovery');
      if(!paths.length) {
        const dot=resolve(repo,'.git'),st=identity(dot);
        if(st?.isDirectory())paths=[dot];
        else if(st?.isFile()&&!st.isSymbolicLink()) {
          if(st.size>65536)throw new Error('git_log_pointer_limit');
          const match=/^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(dot,'utf8'));
          if(match)paths=[resolve(repo,match[1])];
        }
      }
      // A temporarily broken linked-worktree common directory can heal
      // outside discovery roots without changing its .git pointer. Preserve
      // that causal path even when rev-parse currently refuses the surface.
      const metadataPaths=new Set(paths);
      for(const path of paths) {
        const common=resolve(path,'commondir'),st=identity(common);
        if(st?.isFile()&&!st.isSymbolicLink()) {
          if(st.size>65536)throw new Error('git_log_common_pointer_limit');
          const value=readFileSync(common,'utf8').trim();
          if(value && !/[\r\n\0]/.test(value))metadataPaths.add(resolve(path,value));
        }
      }
      for(const path of metadataPaths) {
        const st=identity(path);let target=path;
        if(st?.isSymbolicLink())target=realpathSync(path);
        if(resolve(target)===resolve(homedir()) || dirname(target)===target)throw new Error('git_log_unsafe_metadata_root');
        const meta=attach(target,false,'metadata');if(meta)meta.repos.add(repo);
        if(meta)for(const name of ['refs','logs','worktrees','commondir','info'])meta.markers.set(resolve(target,name),stamp(identity(resolve(target,name))));
        for(const name of ['refs','logs','worktrees']){const entry=attach(resolve(target,name),true,name==='worktrees'?'worktrees':'frontier');if(entry)entry.repos.add(repo);}
        // Grafts alter the positive history without changing HEAD or refs.
        // Observe only this metadata directory, never the object database.
        const info=attach(resolve(target,'info'),false,'graph-info');
        if(info)info.repos.add(repo);
        anchor(path);if(target!==path)anchor(target);
      }
    }
    async function walk(path, depth) {
      if (++visited % 64 === 0) await yieldControl();
      if (stopped) throw new Error('git_log_stopped_during_discovery');
      if (depth > walkDepth) return [];
      const cached = plans.get(path);
      if (cached && cached.depth === depth) {
        for (const name of [path, ...cached.descendants]) usedPlans.add(name);
        for (const repo of cached.surfaces) found.add(repo);
        return [path, ...cached.descendants];
      }
      const parentPlan = currentPlan;
      const plan = newPlan(path);
      plan.depth = depth;
      currentPlan = plan;
      try {
        const entry = attach(path, false, 'discovery');
        if (entry) {
          const dot = resolve(path, '.git'), marker = identity(dot);
          entry.markers.set(dot, stamp(marker));
          if (marker) {
            found.add(path); plan.surfaces.push(path);
            entry.roles.delete('discovery'); entry.roles.add('surface');
            await metadata(path);
          } else if (depth < walkDepth) {
            entry.scannedChildren = true;
            for (const ent of readDirectory(path, {withFileTypes:true})) {
              if (!discoverable(ent)) continue;
              entry.children.add(ent.name);
              const children = await walk(resolve(path, ent.name), depth + 1);
              plan.descendants.push(...children);
              for (const child of children) {
                for (const repo of plans.get(child)?.surfaces || []) {
                  if (!plan.surfaces.includes(repo)) plan.surfaces.push(repo);
                }
              }
            }
          }
        }
        plans.set(path, plan); usedPlans.add(path);
        return [path, ...plan.descendants];
      } finally { currentPlan = parentPlan; }
    }
    function combine(plan) {
      for (const [key, input] of plan.entries) {
        let output = desired.get(key);
        if (!output) {
          output = {...input, repos:new Set(), roles:new Set(), children:new Set(),
            guardNames:new Set(), markers:new Map(), scannedChildren:false};
          desired.set(key, output);
        }
        if (output.dev !== input.dev || output.ino !== input.ino) planConflicts.add(key);
        if (output.scannedChildren && input.scannedChildren &&
            (output.children.size !== input.children.size || [...input.children].some(name => !output.children.has(name)))) {
          planConflicts.add(key);
        }
        for (const [path, value] of input.markers) {
          if (output.markers.has(path) && output.markers.get(path) !== value) planConflicts.add(key);
        }
        for (const field of ['repos','roles','children','guardNames']) {
          for (const value of input[field]) output[field].add(value);
        }
        for (const [path, value] of input.markers) output.markers.set(path, value);
        output.scannedChildren ||= input.scannedChildren;
      }
    }
    try {
      currentPlan = rootPlan;
      for (const root of roots) { anchor(root); await walk(root, 0); }
      combine(rootPlan);
      for (const name of usedPlans) combine(plans.get(name));
      for (const [key, entry] of observers) {
        const wanted = desired.get(key);
        if (!wanted) { entry.observer.close(); observers.delete(key); continue; }
        Object.assign(entry, wanted, {refreshing:false});
      }
      for (const name of plans.keys()) if (!usedPlans.has(name)) plans.delete(name);
      surfaces = [...found].sort();
    } catch (error) {
      // A path replaced while a logical observer is being added is a finite
      // catch-up obligation. Native observer errors and unsafe bounds still
      // close the runner; no capture is admitted after either kind of error.
      if (error?.message !== 'git_log_attachment_race') fatal(error);
      throw error;
    }
  }
  // Attach before initial reconciliation to cover changes during the snapshot.
  dirty = true; schedule(0);
  return { stop, requestFullRescan, coverage: () => [...surfaces], status: () => ({ stopped, active: active !== null, dirty,
    scheduled: timer !== null, nextScheduledAt: timer !== null ? scheduledAt : null,
    lossScans, completedLossScans, lossSweepActive, lossQueued, retryState: stopped ? 'none' : timer !== null && failures > 0 ? (retryPending ? 'scheduled' : 'event_pending') :
      (failures > maxRetries || [...surfaceFailures.values()].some(n=>n>maxRetries)) && !active ? 'exhausted' : 'none', failures, topologyPending, lastObserverFailure, lastReconcile, pendingSurfaces:selectedPending.size + backgroundPending.size, failedSurfaces:surfaceFailures.size, exhaustedSurfaces:[...surfaceFailures.values()].filter(n=>n>maxRetries).length, observers: observers.size, surfaces: surfaces.length }) };
}
