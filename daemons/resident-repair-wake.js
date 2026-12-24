import {CAPS} from '../mcp/lib/validation.js';
// One scheduler receives source and policy hints. This observer reads metadata
// only; it never authorizes publication or drives an independent source scan.
import {watch as nativeWatch} from 'node:fs';
import {join,resolve} from 'node:path';
import {watchOptionalFiles} from './optional-file-wake.js';
import {VECTOR_STORE_FILENAME} from '../mcp/lib/recall/vector-store.js';
export function watchResidentRepairAuthority({root,modelVersion,wake,onFatal,watch=nativeWatch}) {
  if(modelVersion!==CAPS.ACTIVE_EMBED_MODEL_VERSION)throw Error('resident watcher requires active model');
  const drops=join(root,'storage/salience-sidecars');
  return watchOptionalFiles({anchor:root,
    files:['ledgers/memory.jsonl','storage/sources/telegram.jsonl',
      `indices/${modelVersion}/${VECTOR_STORE_FILENAME}`,'policy/predicates.jsonl',
      'storage/salience-sidecars/.resident-repair-inventory'].map(path=>({path:join(root,path),tasks:['repair']})),
    wake,onFatal,
    watch:(path,callback)=>watch(path,(event,name)=>{
      // The exact-parent watcher already handles absent/replaced ancestors.
      // At the drop directory, any matching inventory member is relevant.
      callback(event,resolve(path)===resolve(drops)&&name!=null&&/^retroactive-drop-.*\.jsonl$/.test(String(name))?null:name);
    }),
  });
}
