// Fixed direct SQLite content subscriptions. Caller owns a parent directory
// subscription and MUST call refresh on DB/WAL/journal creation/rename or
// unknown-name hints. File subscriptions alone cannot discover a future WAL.
// SHM coordinates readers and is deliberately excluded (SELECT can mutate it).
import {watch as nativeWatch,lstatSync} from 'node:fs';
import {resolve} from 'node:path';
export function createSqliteFileWatches({dbPath,additionalPaths=[],watch=nativeWatch,stat=lstatSync,onChange,onRescan=onChange,onFatal}) {
  if (!Array.isArray(additionalPaths) || additionalPaths.length > 8 || additionalPaths.some(p => typeof p !== "string" || !p)) throw new TypeError("invalid additional input paths");
  const db=resolve(dbPath),filePaths=[...new Set([db,`${db}-wal`,`${db}-journal`,...additionalPaths.map(p=>resolve(p))])],files=new Map();
  let stopped=false;
  function refresh() {
    if (stopped) return;
    for (const path of filePaths) {
      let identity;
      try { identity = stat(path); }
      catch(e) { if (e.code !== 'ENOENT') throw e; }
      const old = files.get(path);
      if (old && identity && old.identity.dev === identity.dev && old.identity.ino === identity.ino) continue;
      if (old) { old.observer.close(); files.delete(path); }
      if (!identity) continue;
      if (identity.isSymbolicLink()) throw new Error('unsafe_sqlite_input_file');
      if (!identity.isFile?.()) continue;
      const observer = watch(path, {recursive:false}, event => {
        try { if (event !== 'change') refresh(); onChange(); } catch { onFatal(); }
      });
      files.set(path, {identity,observer}); observer.on('error', onFatal);
      let after;
      try { after=stat(path); } catch(e) {
        observer.close(); files.delete(path);
        if(e.code==='ENOENT') { onRescan(); continue; } throw e;
      }
      if (after.isSymbolicLink() || after.dev!==identity.dev || after.ino!==identity.ino)
        throw new Error('sqlite_input_changed_during_attach');
    }
  }
  function close() { stopped=true;for(const entry of files.values()){try{entry.observer.close()}catch{}}files.clear(); }
  return {refresh,close,size:()=>files.size};
}
