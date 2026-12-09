import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

export function readCleanCoverage(url,ledger) {
  const db=new DatabaseSync(url,{readOnly:true,allowExtension:false,timeout:0});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-1024; BEGIN');
    const get=db.prepare('SELECT substr(value,1,4097) AS value FROM state WHERE key=?');
    if(get.get('path')?.value!==ledger || get.get('schema')?.value!=='resident-v1:ledger')return null;
    const coverageText = db.prepare("SELECT substr(value,1,65537) AS value FROM state WHERE key='coverage'").get()?.value;
    if (typeof coverageText !== 'string' || coverageText.length > 65536) return null;
    // LIMIT before selection bounds both work and memory on a long policy history.
    const events=db.prepare('SELECT active, length(event) AS length, substr(event,1,513) AS event FROM exclusions LIMIT 257').all();
    if(events.length>256)return null;
    const rescinded=db.prepare('SELECT 1 FROM rescinds WHERE event=?');
    for(const event of events) {
      if(event.active && (event.length > 512 || !rescinded.get(event.event)))return null;
    }
    return coverageText;
  } finally { db.close(); }
}

// Run only as the no-write sandbox child. Its bounded output is the canonical
// checkpoint of an exclusion-free transaction, or null when policy is active.
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [path,ledger]=process.argv.slice(2);
  try {process.stdout.write(JSON.stringify(readCleanCoverage(pathToFileURL(path).href,ledger)));}
  catch {process.exitCode=1;}
}
