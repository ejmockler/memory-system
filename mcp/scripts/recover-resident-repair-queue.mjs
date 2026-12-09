#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {prepareQueueRecovery} from '../lib/recall/resident-queue-recovery.mjs';
const args=process.argv.slice(2),value=key=>args[args.indexOf(key)+1];
if(!args.includes('--root')||!args.includes('--old-queue'))throw Error('usage: --root ROOT --old-queue RETAINED_OLD_QUEUE [--backup-proof JSON] [--apply]');
const result=prepareQueueRecovery({root:value('--root'),oldQueue:value('--old-queue'),backupProof:args.includes('--backup-proof')?JSON.parse(readFileSync(value('--backup-proof'),'utf8')):null,apply:args.includes('--apply')});
console.log(JSON.stringify(result,null,2));
