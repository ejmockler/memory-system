import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { createContactLookup, CONTACT_LOOKUP_SCHEMA } from '../lib/messaging/contact-lookup.js';
const args = name => ({contact_lookup:{platform:'telegram',name}});
const unique = {matches:[{dialog:'user:123',aliases:['Example']}],ambiguous:false};
test('bounded input rejects mixed modes, platform, blank and control characters',async()=>{
  assert.equal(CONTACT_LOOKUP_SCHEMA.additionalProperties,false);
  for(const value of [{...args('Example'),limit:1},args(''),args('@'),args('a'.repeat(129)),args('a\0b'),{contact_lookup:{platform:'slack',name:'x'}}])await assert.rejects(createContactLookup(async()=>{throw Error("must not run");})(value));
});
test('command boundary receives literal name and projects only exact scope',async()=>{
  let received;const lookup=createContactLookup(async name=>{received=name;return unique;});
  const r=await lookup(args('Example; echo nope'));
  assert.equal(received,'Example; echo nope');assert.equal(r.status,'resolved');
  assert.deepEqual(r.retrieval_scope,{sources:['telegram'],telegram_dialog:'user:123'});
  assert.equal(JSON.stringify(r).includes('Example'),false);assert.equal(r.account_absence_proven,false);
});
test('ambiguity, absence, and unavailable state never provide a dialog',async()=>{
  for(const [raw,status] of [[{matches:[],ambiguous:false},'no_local_match'],[{matches:[unique.matches[0],{dialog:'user:456',aliases:[]}],ambiguous:true},'ambiguous'],[{status:'store_missing'},'store_missing'],[{status:'store_uninitialized'},'store_uninitialized'],[{},'store_unavailable'],[{matches:unique.matches,ambiguous:true},'store_unavailable'],[{matches:[{dialog:'invalid',aliases:[]}],ambiguous:false},'store_unavailable']]){
    const r=await createContactLookup(async()=>raw)(args("Example"));assert.equal(r.status,status);assert.equal(r.retrieval_scope,undefined);assert.equal(r.account_absence_proven,false);
  }
});
test('one in-flight lookup, timeout/error redaction, recovery after rejection',async()=>{
  let release;let calls=0;const lookup=createContactLookup(()=>{calls++;return new Promise(resolve=>{release=resolve;});});
  const pending=lookup(args('Example'));assert.equal((await lookup(args('Example'))).status,'busy');assert.equal(calls,1);
  release(unique);assert.equal((await pending).status,'resolved');
  const fails=createContactLookup(async()=>{throw Error('SECRET_SENTINEL');});
  const r=await fails(args('Example'));assert.equal(r.status,'store_unavailable');assert.equal(JSON.stringify(r).includes('SECRET_SENTINEL'),false);
  assert.equal((await fails(args('Example'))).status,'store_unavailable');
});

test('catch-up keeps inherited platform-neutral module contract',()=>{assert.equal(/whatsapp|imessage|telegram|\bmail\b|@g\.us|@s\.whatsapp|chat_guid|cache_roomnames|@lid|jid/i.test(readFileSync(new URL('../lib/messaging/catchup.js',import.meta.url),'utf8')),false);});

test('platform-unspecified exact lookup reports the one inventory checked', async () => {
  assert.deepEqual(CONTACT_LOOKUP_SCHEMA.required, ['name']);
  for (const [raw, expected] of [[unique, 'resolved'], [{matches:[],ambiguous:false}, 'no_local_match'], [{matches:[unique.matches[0], {dialog:'user:456',aliases:[]}],ambiguous:true}, 'ambiguous']]) {
    const lookup = createContactLookup(async name => {assert.equal(name, 'Example');return raw;});
    const result = await lookup({contact_lookup:{name:'Example'}});
    assert.equal(result.status, expected);
    assert.equal(result.platform, 'telegram');
    assert.equal(result.other_platforms_searched, false);
    assert.equal(result.history_completeness_proven, false);
    assert.equal(result.account_absence_proven, false);
    assert.equal(Boolean(result.retrieval_scope), expected === 'resolved');
    const explicit = await lookup(args('Example'));
    assert.equal(Object.hasOwn(explicit,'other_platforms_searched'), false);
  }
});
