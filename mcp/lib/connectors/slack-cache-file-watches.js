// Darwin's recursive FSEvents path reports held-open writes only at close. Direct
// file watches report vnode content changes before close. The profile watcher
// discovers new paths; topology reconciliation runs before the next bounded drain.
import {lstatSync, opendirSync, watch as nativeWatch} from 'node:fs';
import {basename, dirname, join, sep} from 'node:path';

const stem = join('IndexedDB', 'https_app.slack.com_0.indexeddb');
const level = stem + '.leveldb';
const blobs = stem + '.blob';
const within = (path, parent) => path === parent || path.startsWith(parent + sep);
const wal = name => /^\d+\.log$|^MANIFEST-\d+$/.test(name);
const missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const cap = Symbol('slack_cache_subscription_bound');
const changed = Symbol('slack_cache_replaced');
const unavailable = e => ['ENOENT','ENOTDIR','ENOTSUP','EOPNOTSUPP','ENOSYS','EPERM','EACCES','EMFILE','ENFILE'].includes(e?.code);
const limit = () => { throw cap; };

export function createSlackFileWatches({root, onChange, onFatal, watch = nativeWatch,
  stat = lstatSync, openDir = opendirSync, maxFiles = 128, maxEntries = 32768}) {
  const files = new Map(), pending = new Set(), incomplete = new Map();
  const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
  let scanAll = true, closed = false;
  // An entry cap can hide a held WAL or blob behind unrelated entries.
  // Remember only the enumerated prefix's directory stamps; shrinking that
  // prefix can reveal an omitted file. File writes leave these stamps intact.
  let budgetDirs = new Map();
  const checkDirs = new Set();
  const directoryStamp = info => info && info.isDirectory() && !info.isSymbolicLink()
    ? [info.dev, info.ino, info.mtimeMs].join('/') : null;
  function hintNamespace(name) {
    if (closed || scanAll || !budgetDirs.size || !name ||
        !(within(name, level) || within(name, blobs))) return false;
    for (let dir = name; dir !== '.'; dir = dirname(dir)) {
      if (budgetDirs.has(dir)) { checkDirs.add(dir); return true; }
    }
    return false;
  }
  function hint(name) {
    hintNamespace(name);
    if (closed || scanAll) return;
    if (name == null || name === 'IndexedDB' || pending.size >= 64) {
      scanAll = true; pending.clear(); return;
    }
    if (name.split(sep).some(part => !part || part === '.' || part === '..')) return;
    if (within(name, blobs) || name === level || (dirname(name) === level && wal(basename(name)))) pending.add(name);
  }
  function drop(name) {
    const previous = files.get(name);
    if (previous) { files.delete(name); previous.observer.close(); }
  }
  function readStat(name) {
    try { return stat(join(root, name)); } catch (error) { if (!missing(error)) throw error; }
  }
  function safeAncestors(name) {
    const parts = name.split(sep);
    if (parts.length > 16) limit();
    let current = '';
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      const info = readStat(current);
      if (!info) return false;
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unsafe_slack_cache_input');
    }
    return true;
  }
  function file(name, identity) {
    const previous = files.get(name);
    if (previous?.dev === identity.dev && previous.ino === identity.ino) return false;
    drop(name);
    if (files.size >= maxFiles && dirname(name) === level) {
      const optional = [...files.keys()].find(path => within(path, blobs));
      if (optional) { drop(optional); incomplete.set(blobs, optional); }
    }
    if (files.size >= maxFiles) limit();
    // The Darwin volume namespace names the observed inode across rename. A
    // path swap and restoration during registration cannot redirect this watch.
    const path = process.platform === 'darwin' ? '/.vol/' + identity.dev + '/' + identity.ino : join(root, name);
    const observer = watch(path, {recursive:false}, event => {
      // Ignore stale callbacks queued by an observer removed during rotation.
      if (closed || files.get(name)?.observer !== observer) return;
      if (event !== 'change') hint(name);
      onChange();
    });
    files.set(name, {dev:identity.dev, ino:identity.ino, observer});
    observer.on('error', () => { if (!closed && files.get(name)?.observer === observer) onFatal(); });
    const after = safeAncestors(name) && readStat(name);
    if (!after) { drop(name); return; }
    if (after.isSymbolicLink() || after.dev !== identity.dev || after.ino !== identity.ino) {
      drop(name); throw changed;
    }
    return true;
  }
  function refresh(refill = true) {
    if (closed) return;
    for (const dir of checkDirs) {
      if (!safeAncestors(dir) || directoryStamp(readStat(dir)) !== budgetDirs.get(dir)) {
        scanAll = true;
        break;
      }
    }
    checkDirs.clear();
    if (!scanAll && !pending.size) return;
    const fullInventory = scanAll;
    const visitedDirs = new Map();
    let entryLimitHit = false;
    const targets = scanAll ? [level, blobs] : [...pending].sort((a,b) => Number(within(a, blobs))-Number(within(b, blobs)));
    scanAll = false; pending.clear();
    let entries = 0;
    let attached = false, verifyCoverage = false;
    // One known omitted file per tree bounds recovery state even on large
    // caches. While that file exists unwatched, unrelated deletions cannot
    // prove full coverage and need no directory walk.
    function witnessResolved(tree, target) {
      if (!incomplete.has(tree)) return false;
      const witness = incomplete.get(tree);
      // Traversal limits and inaccessible directories have no known omitted
      // file. An arbitrary missing name cannot establish a topology change.
      if (witness == null) return false;
      return within(witness, target) || files.has(witness) ||
        !safeAncestors(witness) || !readStat(witness);
    }
    const additions = new Map();
    const removals = new Set();
    for (const target of targets) {
      const found = new Set();
      const tree = within(target, blobs) ? blobs : level;
      let complete = true, topology = true, omitted = null;
      function visit(name) {
        const info = readStat(name);
        if (!info) return;
        if (info.isSymbolicLink()) throw new Error('unsafe_slack_cache_input');
        if (info.isFile()) {
          if (name === target) topology = false;
          if (name !== blobs && (within(name, blobs) || (dirname(name) === level && wal(basename(name))))) {
            if (!additions.has(name) && additions.size >= maxFiles) { omitted = name; limit(); }
            found.add(name); additions.set(name, info);
          }
          return;
        }
        if (!info.isDirectory()) return;
        if (name.split(sep).length >= 16) limit();
        if (fullInventory) visitedDirs.set(name, directoryStamp(info));
        let directory;
        try { directory = openDir(join(root, name)); } catch (error) { if (missing(error)) return; throw error; }
        try {
          if (!same(info, readStat(name))) throw changed;
          let child;
          while ((child = directory.readSync()) !== null) {
            if (++entries > maxEntries) { entryLimitHit = true; limit(); }
            if (name !== level || wal(child.name)) visit(join(name, child.name));
          }
          if (!same(info, readStat(name))) throw changed;
        } finally { directory.closeSync(); }
      }
      try {
        if (safeAncestors(target)) visit(target);
      } catch (error) {
        if (error !== cap && error !== changed && !unavailable(error)) throw error;
        complete = false; incomplete.set(tree, omitted);
      }
      if (complete && target === tree) incomplete.delete(tree);
      else if (complete && topology && witnessResolved(tree, target)) verifyCoverage = true;
      for (const name of files.keys()) {
        if (!within(name, target) || found.has(name)) continue;
        // An incomplete walk cannot establish that an unvisited path is gone.
        if (complete || !safeAncestors(name) || !readStat(name)) removals.add(name);
      }
    }
    if (fullInventory) budgetDirs = entryLimitHit ? visitedDirs : new Map();
    // A targeted inventory can be the first observation of a new oversized
    // subtree. Establish the shared budget's prefix with one bounded full pass.
    else if (entryLimitHit) verifyCoverage = true;
    for (const name of removals) if (!additions.has(name)) drop(name);
    for (const name of additions.keys()) {
      const tree = within(name, blobs) ? blobs : level;
      // One targeted retry covers a normal rotation during attachment. A
      // continuously changing or unavailable vnode leaves recursive capture
      // running and exposes partial direct coverage through connector health.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!safeAncestors(name)) { drop(name); break; }
        const current = readStat(name);
        if (!current) { drop(name); break; }
        if (current.isSymbolicLink()) throw new Error('unsafe_slack_cache_input');
        if (!current.isFile()) { incomplete.set(tree, null); break; }
        try {
          if (file(name, current)) {
            attached = true;
            if (!targets.includes(tree) && incomplete.has(tree) &&
                (incomplete.get(tree) == null || witnessResolved(tree, name))) verifyCoverage = true;
          }
          break;
        } catch (error) {
          if (error !== cap && error !== changed && !unavailable(error)) throw error;
          const newest = readStat(name);
          if (attempt === 0 && (error === changed || !same(current, newest))) continue;
          incomplete.set(tree, name);
          break;
        }
      }
    }
    if (refill && incomplete.size && (verifyCoverage || (removals.size && files.size < maxFiles))) {
      scanAll = true;
      if (refresh(false)) attached = true;
    }
    return attached;
  }
  function close() { closed = true; pending.clear(); for (const name of files.keys()) drop(name); }
  return {hint, hintNamespace, refresh, close, size: () => files.size, partial: () => incomplete.size > 0};
}
