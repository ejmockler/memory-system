// Finite, separately scheduled bootstrap/update. Never invoked by recall.
import {advanceSlackSupport} from '../lib/recall/slack-revision-support.js';
let rows=0,pages=0,done=false;
const started=performance.now();
try {
 while(pages<4096 && performance.now()-started<120000) {
  const result=advanceSlackSupport({maxBytes:1024*1024});pages++;rows+=result.rows;
  if(result.hold)throw Error('bounded_support_hold');
  if(result.complete){done=true;break;}
  await new Promise(resolve=>setImmediate(resolve));
 }
 console.log(JSON.stringify({complete:done,pages,rows}));
 if(!done)process.exitCode=2;
}catch {console.error('slack_support_refresh_held');process.exitCode=2;}
