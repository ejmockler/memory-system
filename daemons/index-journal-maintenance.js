// Only the guarded child calls compaction. Fixed configured model set, never
// scan arbitrary directories. Idle checks do not deserialize index members.
import {join} from 'node:path';
import {MEMORY_ROOT} from '../mcp/lib/config.js';
import {CAPS} from '../mcp/lib/validation.js';
import {compactIndexJournal} from '../mcp/lib/recall/index-cache.js';
export const journalModels = [...new Set([CAPS.ACTIVE_EMBED_MODEL_VERSION, CAPS.GEMINI_EMBEDDING_MODEL_DEFAULT])];
export const indexWalPaths = journalModels.map(model=>join(MEMORY_ROOT,'indices',model,'index-wal.jsonl'));
export function compactIndexJournals() {
  let progress=false, backlog=false;
  const failures=[];
  for (const model of journalModels) {
    try {
      const result=compactIndexJournal(model);
      progress ||= result.progress; backlog ||= result.backlog;
    } catch { failures.push(model); }
  }
  if(failures.length) throw new Error(`index journal maintenance refused ${failures.length} model(s)`);
  return {progress,backlog};
}
