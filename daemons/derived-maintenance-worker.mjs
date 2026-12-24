// Private child entry: same functions, thresholds, durable checkpoints and
// publication policy as the installed manual path. No polling or discovery.
import {runThreadAggregation,runProjectAggregation,runBm25Maintenance} from './watermark.js';
import { compactIndexJournals } from './index-journal-maintenance.js';
const task=process.argv[2];
const fn={thread:runThreadAggregation,project:runProjectAggregation,bm25:runBm25Maintenance,index:compactIndexJournals}[task];
if(!fn)throw new Error('unknown maintenance task');
const result=await fn();
process.stdout.write(JSON.stringify({task,result})+'\n');
