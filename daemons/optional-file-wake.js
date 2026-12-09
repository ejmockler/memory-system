// Exact optional paths: at most eight files, 32 components each. No recursive
// watch, directory creation, polling, or timer. Every relevant hint revalidates
// the chain before offering durable work; hints coalesce within the JS turn.
import { watch as nativeWatch, lstatSync, realpathSync } from 'node:fs';
import { resolve, relative, isAbsolute, basename } from 'node:path';

export function watchOptionalFiles({ anchor, files, wake, onFatal, watch = nativeWatch, stat = lstatSync, enqueue = setImmediate }) {
  if (!Array.isArray(files) || files.length > 8 || files.some(f => !f || typeof f.path !== 'string' || !Array.isArray(f.tasks))) throw new TypeError('optional path bound');
  if (typeof anchor !== 'string' || !anchor) throw new TypeError('optional anchor required');
  const root = resolve(anchor);
  if (realpathSync(root) !== root) throw new Error('unsafe_optional_anchor');
  const anchorIdentity = stat(root);
  if (!anchorIdentity.isDirectory() || anchorIdentity.isSymbolicLink()) throw new Error('unsafe_optional_anchor');
  const paths = files.map(f => ({...f, path:resolve(f.path)}));
  for (const f of paths) {
    const rel = relative(root,f.path);
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new TypeError('optional path outside anchor');
    if (rel.split('/').length > 32) throw new TypeError('optional path depth');
  }
  const handles = new Map();
  let stopped = false, queued = false;
  const same = (a,b) => a.dev === b.dev && a.ino === b.ino;
  function inspect() {
    const current = stat(root);
    if (!current.isDirectory() || current.isSymbolicLink() || !same(current,anchorIdentity) || realpathSync(root) !== root) throw new Error('optional_anchor_replaced');
    const desired = new Map();
    for (const f of paths) {
      const parts = relative(root,f.path).split('/');
      let directory = root;
      for (let i = 0; i < parts.length; i++) {
        const identity = stat(directory);
        if (!identity.isDirectory() || identity.isSymbolicLink()) throw new Error('unsafe_optional_directory');
        let entry = desired.get(directory);
        if (!entry) desired.set(directory, entry = {identity, names:new Set()});
        else if (!same(entry.identity,identity)) throw new Error('optional_directory_changed');
        entry.names.add(parts[i]);
        const child = resolve(directory, parts[i]);
        let info;
        try { info = stat(child); } catch (e) { if(e.code === 'ENOENT') break; throw e; }
        if (info.isSymbolicLink() || (i < parts.length - 1 ? !info.isDirectory() : !info.isFile())) throw new Error('unsafe_optional_path');
        directory = child;
      }
    }
    return desired;
  }
  function stop() { stopped = true; for(const h of handles.values()) { try { h.observer.close(); } catch {} } handles.clear(); }
  function fatal() { if (!stopped) { stop(); onFatal(); } }
  function hint(directory, event, filename) {
    const entry = handles.get(directory);
    if (stopped || !entry || (filename != null && !entry.names.has(String(filename)) && !(directory === root && event === 'rename' && String(filename) === basename(root)))) return;
    if (queued) return;
    queued = true;
    enqueue(() => {
      queued = false;
      if(stopped) return;
      try { reconcile(); for(const f of paths) for(const job of f.tasks) wake(job); }
      catch { fatal(); }
    });
  }
  function reconcile() {
    const desired = inspect();
    for(const [path,entry] of desired) {
      const old = handles.get(path);
      if(old && same(old.identity,entry.identity)) { old.names = entry.names; continue; }
      if(old) { old.observer.close(); handles.delete(path); }
      const observer = watch(path, (event,filename) => hint(path,event,filename));
      handles.set(path,{...entry,observer}); observer.on('error',fatal);
    }
    for(const [path,entry] of handles) if(!desired.has(path)) { entry.observer.close(); handles.delete(path); }
    // Detect both replacement and newly-created missing components during
    // registration. Fail closed; the supervisor can rebuild a fresh observer.
    const after = inspect();
    if(after.size !== desired.size || [...desired].some(([p,e]) => !after.has(p) || !same(e.identity,after.get(p).identity))) throw new Error('optional_attachment_race');
  }
  try { reconcile(); } catch(e) { stop(); throw e; }
  return {close:stop, count:()=>handles.size};
}
