import test from 'node:test';
import assert from 'node:assert/strict';
import {validateRecallScope, partitionRecallScope} from '../../lib/recall/explicit-source-scope.js';
const item = (id, score) => ({candidate:{memory_id:id},score_components:{final_score:score}});
const rows = new Map([
 ['assistant', {content:'Telegram tax favor Alex',source_refs:[{source:'codex-cli'}]}],
 ['right', {content:'tax paperwork',source_refs:[{source:'telegram'}]}],
 ['wrong-person', {content:'tax paperwork',source_refs:[{source:'telegram'}]}],
 ['email', {content:'Telegram',source_refs:[{source:'mail'}]}],
]);
const scored = [item('assistant',1),item('right',.8),item('wrong-person',.7),item('email',.6)];
test('explicit provenance scope removes discussion of source, retains original ordering',()=>{
 const out=partitionRecallScope(scored,validateRecallScope({sources:['telegram'],lexical_query:'tax favor'}),rows);
 assert.deepEqual(out.kept.map(s=>s.candidate.memory_id),['right','wrong-person']);
 assert.equal(out.kept[0],scored[1]); assert.equal(scored.length,4);
});
test('source constraint does not pretend to establish person identity or subject relevance',()=>{
 const out=partitionRecallScope(scored,validateRecallScope({sources:['telegram']}),rows);
 assert.equal(out.kept.length,2); // Both people survive: downstream semantic ranking is still required.
});
test('ambiguous free text and multiple-platform ordinary queries remain byte-identical',()=>{
 for(const query of ['what did my email say about Telegram?','Compare Slack and Telegram conversations']){
  assert.ok(query);const out=partitionRecallScope(scored,validateRecallScope(undefined),rows);assert.equal(out.kept,scored);
 }
});
test('explicit mail scope for email about Telegram is provenance-correct',()=>{
 assert.deepEqual(partitionRecallScope(scored,validateRecallScope({sources:['mail']}),rows).kept.map(x=>x.candidate.memory_id),['email']);
});
test('multi-source explicit scope preserves mixed ranking',()=>{
 assert.deepEqual(partitionRecallScope(scored,validateRecallScope({sources:['telegram','mail']}),rows).kept,scored.slice(1));
});
test('policy-excluded candidate cannot be reintroduced; missing provenance fails closed',()=>{
 const admitted=[scored[0], item('missing',2)];
 assert.deepEqual(partitionRecallScope(admitted,validateRecallScope({sources:['telegram']}),rows).kept,[]);
});
test('closed shape, source enum, count and query length are bounded',()=>{
 for(const bad of [null,[],{}, {sources:['unknown']},{sources:['mail','mail']},{sources:['mail'],party:'guess'},{sources:['mail'],lexical_query:'x'.repeat(257)},{sources:['mail'],lexical_query:' '}])assert.throws(()=>validateRecallScope(bad));
});
test('exact dialog uses canonical typed native identity, never text or index attribution',()=>{
 const canonical=new Map([['right',{source_refs:[{source:'telegram'}],features:{attribution:{peer_type:'user',peer_id:123}}}],['wrong',{source_refs:[{source:'telegram'}],features:{attribution:{peer_type:'user',peer_id:456}}}],['group',{source_refs:[{source:'telegram'}],features:{attribution:{peer_type:'group',peer_id:123}}}],['mixed',{source_refs:[{source:'telegram'},{source:'mail'}],features:{attribution:{peer_type:'user',peer_id:123}}}],['missing',{content:'Alex user:123',source_refs:[{source:'telegram'}]}]]);
 const candidates=[...canonical.keys()].map(id=>({...item(id,1),candidate:{memory_id:id,features:{attribution:{peer_type:'user',peer_id:123}}}}));
 const scope=validateRecallScope({sources:['telegram'],telegram_dialog:'user:123'});
 assert.deepEqual(partitionRecallScope(candidates,scope,canonical).kept.map(x=>x.candidate.memory_id),['right']);
 assert.deepEqual(partitionRecallScope(candidates.slice(1),scope,canonical).kept,[]);
});
test('dialog identity rejects aliases, unsafe number spelling and cross-platform scopes',()=>{
 for(const dialog of ['Alex','user:01','user:-1','user:1.5','user:1e2','dm:123','user:12345678901234567'])assert.throws(()=>validateRecallScope({sources:['telegram'],telegram_dialog:dialog}));
 for(const sources of [['mail'],['telegram','mail']])assert.throws(()=>validateRecallScope({sources,telegram_dialog:'user:123'}));
});
