import { ToolError, ERROR_CODES } from '../error-codes.js';
import { openSlackQuotePolicy } from './slack-quote-policy.js';
import { slackRevisionSnapshot } from '../recall/slack-revision-support.js';
import { broadcastParentPrecedes } from '../connectors/slack-quote-visibility.js';
import { modernOtpRegex } from '../predicates/a2p.js';
import { redactRow, URL_QUERY_PARAM_STRIPPER } from '../redaction/predicates.js';

const nativeKey = /^(slack:T[A-Z0-9]{1,31}:C[A-Z0-9]{1,31}):([0-9]{1,16}\.[0-9]{6})(?::edit:v1:[0-9]{1,16}\.[0-9]{6}:[a-f0-9]{64})?$/;
export const MESSAGE_LOOKUP_DESCRIPTION = 'message_lookup retrieves one currently retained public-channel Slack message by its native source_msg_id. A base ID follows the latest retained edit. An explicit revision ID must still be current. Availability depends on verified local capture and exclusion coverage.';
export const MESSAGE_LOOKUP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['source_msg_id'],
  properties: {
    source_msg_id: { type: 'string', maxLength: 200, description: 'Slack source ID containing workspace, channel and timestamp.' },
    thread_id: { type: 'string', maxLength: 72, description: 'Optional known thread ID. Must match the channel in the source ID.' },
  },
};
const unavailable = () => ({ status: 'unavailable' });
function eligibleSubtype(raw) {
  const kind=raw.subtype==='message_changed' && raw.original_source_msg_id &&
    Object.hasOwn(raw,'native_subtype') ? raw.native_subtype : raw.subtype;
  return kind==null || kind==='message_changed' || (kind==='thread_broadcast' && broadcastParentPrecedes(raw));
}
export function lookupMessage(args) {
  const value=args?.message_lookup;
  if(Object.keys(args).length!==1 || !value || typeof value!=='object' || Array.isArray(value) ||
     !Object.hasOwn(value,'source_msg_id') || Object.keys(value).some(k=>k!=='source_msg_id'&&k!=='thread_id') ||
     typeof value.source_msg_id!=='string' || value.source_msg_id.length>200 ||
     (Object.hasOwn(value,'thread_id') && (typeof value.thread_id!=='string' || value.thread_id.length>72))) {
    throw new ToolError(ERROR_CODES.INVALID_ARGUMENTS,'message_lookup requires a bounded source_msg_id and optional thread_id, without filters');
  }
  const match=nativeKey.exec(value.source_msg_id);
  if(!match || match[0]!==value.source_msg_id || (Object.hasOwn(value,'thread_id') && value.thread_id!==match[1]))return unavailable();
  let snapshot;
  try {
    snapshot=slackRevisionSnapshot({support:false,maxCursorBytes:4*1024*1024});
    const row=snapshot?.readRetainedMessage(value.source_msg_id), raw=row?.raw_content;
    if(!raw || raw.capture_method!=='desktop_cache' || raw.channel_kind!=='public_channel' ||
       row.source_policy?.consent_basis!=='public_observation' || raw.consent_classification!=='public_observation' ||
       row.source_policy.deletion_semantics!=='full_excise' || row.expires_at!=null || row.source_policy.expires_at!=null ||
       raw.is_bot!==false || !raw.user || raw.user==='USLACKBOT' || !eligibleSubtype(raw) ||
       'slack:'+raw.workspace_id+':'+raw.channel_id!==match[1] || raw.ts!==match[2] ||
       !Number.isFinite(Date.parse(row.ts)) || typeof raw.text!=='string' || !raw.text.trim() || modernOtpRegex().test(raw.text) ||
       redactRow({text:raw.text}).triggered_redactions.length ||
       [...raw.text.matchAll(/https?:\/\/[^\s<>]+/gi)].some(([url])=>URL_QUERY_PARAM_STRIPPER(url)!==url))return unavailable();
    const stable=openSlackQuotePolicy();
    if(!stable)return unavailable();
    snapshot.verify();
    if(!stable.verify())return unavailable();
    return {status:'found',platform:'slack',thread_id:match[1],source_msg_id:row.source_msg_id,ts:row.ts,text:raw.text};
  } catch {return unavailable();}
  finally {snapshot?.close();}
}
