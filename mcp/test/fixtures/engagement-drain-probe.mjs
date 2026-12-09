import fs from 'node:fs';
import {join} from 'node:path';

const root = process.env.MEMORY_ROOT;
for (const name of ['policy', 'storage', 'ledgers', 'indices']) {
  fs.mkdirSync(join(root, name), {recursive: true});
}
const {enqueueEngagementSignal} = await import('../../lib/synthesis/engagement-detector.js');
const {runEngagementQueueDrain} = await import('../../../daemons/watermark.js');
enqueueEngagementSignal({
  conversation_id: 'fixture',
  turn_index: 1,
  prior_recall_id: 'recall-fixture',
  prior_recall_brief: {surfaced: [{memory_id: 'memory-fixture', content: 'synthetic durable engagement example'}]},
  current_turn_text: 'synthetic durable engagement example',
});
const first = await runEngagementQueueDrain();
const second = await runEngagementQueueDrain();
const rows = fs.readFileSync(join(root, 'policy/damping-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
console.log(JSON.stringify({first, second, count: rows.length}));
