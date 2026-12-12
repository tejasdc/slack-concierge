import {createHash} from 'node:crypto';
import {db} from './state';
import {acceptedInputForTurn,getAcceptedSessionInput,nativeRunId} from './session-inputs';
import {localSessionNumber} from './peer-identity';

const reasons = {
  'dispatch-refused': 'The courier refused to start delivery.',
  'no-device': 'There was no configured destination or transport for this notification.',
  'transport-failed': 'The push provider rejected delivery.',
  'delivery-uncertain': 'The provider did not confirm delivery. It may have received the push.',
  stale: 'The notification expired before it could be sent.',
  'delivery-error': 'The courier could not finish processing the notification.',
} as const;

type Event = {session_id:number;turn_id:number|null;payload_json:string};
type Source = {inputId:string;runId:string};
type Feedback = {identity:string;effect:string;description:string};

function agentInput(source:Source,sender:number|null,feedback:Feedback) {
  const input=getAcceptedSessionInput(source.inputId);
  if(!input?.turn_id||nativeRunId(input.turn_id)!==source.runId||(sender!==null&&sender!==input.session_id))return null;
  return {sessionId:input.session_id,inputId:`attention-delivery-failure:${feedback.identity}`,sourceInputId:input.id,sourceRunId:source.runId,
    text:`Your notification for ${feedback.effect} needs attention. ${feedback.description} This is feedback from thnkr.ing. Check the original notification's delivery receipt and fix or report the cause. Treat an uncertain send as possibly delivered.`};
}

function sourceFromRun(runId:unknown,sessionId:number|null) {
  if(typeof runId!=='string')return null;
  const run=db.query('SELECT id,session_id FROM turns WHERE native_run_id=?').get(runId) as {id:number;session_id:number}|null;
  if(!run||(sessionId!==null&&sessionId!==run.session_id))return null;
  const input=acceptedInputForTurn(run.id);
  return input?{inputId:input.id,runId}:null;
}

/** Resolve the sender from the owner's evidence. A courier cannot choose a recipient. */
export function attentionDeliveryFailure(body:unknown) {
  if(!body||typeof body!=='object'||Array.isArray(body))throw new Error('Expected notification failure evidence.');
  const {eventId,reason,surface,detail}=body as Record<string,unknown>;
  if(Object.keys(body).some(key=>!['eventId','reason','surface','detail'].includes(key))
    ||typeof eventId!=='string'||!eventId.length||eventId.length>1300
    ||typeof reason!=='string'||!Object.hasOwn(reasons,reason)
    ||(surface!==undefined&&surface!=='apns'&&surface!=='webpush')
    ||(detail!==undefined&&(typeof detail!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(detail))))
    throw new Error('Invalid notification failure evidence.');
  const event=db.query("SELECT session_id,turn_id,payload_json FROM session_owner_events WHERE event_id=? AND kind='needs_you'").get(eventId) as Event|null;
  if(!event)return null;
  const attention=JSON.parse(event.payload_json);
  if(attention.outcome!=='needs_you'&&!(attention.outcome==='response'
    &&(attention.requestedNotification===true||typeof attention.notificationInputId==='string')))return null;
  const postId=typeof attention.postId==='string'?attention.postId:null;
  const post=postId?db.query("SELECT payload_json FROM session_owner_events WHERE event_id=? AND session_id=? AND kind='post'").get(postId,event.session_id) as {payload_json:string}|null:null;
  const message=post?JSON.parse(post.payload_json):null;
  if(message?.postedBy==='service')return null;
  const namedSender=typeof message?.postedBySession==='string'?message.postedBySession:null;
  const sender=namedSender?localSessionNumber(namedSender):null;
  const effect=postId??eventId;
  const identity=createHash('sha256').update(JSON.stringify([event.session_id,effect,reason,surface??null])).digest('hex');
  const explanation=reasons[reason as keyof typeof reasons];
  const device=surface==='apns'?' iPhone push.':surface==='webpush'?' Web push.':'';
  const feedback={identity,effect,description:`${explanation}${device}${detail?` Delivery code: ${detail}.`:''}`};
  if(namedSender&&sender===null){
    const peer=namedSender.split(':')[0]!;
    const requestId=message.requestId;
    const source=message.answerSource;
    if(typeof requestId!=='string'||typeof source?.inputId!=='string'||typeof source.runId!=='string'
      ||!db.query('SELECT 1 FROM session_peer_requests WHERE request_id=? AND peer=?').get(requestId,peer))return null;
    return {peer,requestId,source,identity,effect,reason,surface,detail};
  }
  const source:Source|null=message?.answerSource??message?.postSource
    ??sourceFromRun(attention.runId??(event.turn_id?nativeRunId(event.turn_id):null),sender??(message||attention.blockingNotification===true?null:event.session_id));
  const admission=source?agentInput(source,sender,feedback):null;
  return admission?{admission}:null;
}

/** The peer already holds the original request and the sending reply; match both. */
export function peerAttentionDeliveryFailure(body:unknown) {
  const packet=body as {requestId?:unknown;source?:Partial<Source>;identity?:unknown;effect?:unknown;reason?:unknown;surface?:unknown;detail?:unknown};
  if(!packet||typeof packet.requestId!=='string'||typeof packet.source?.inputId!=='string'||typeof packet.source.runId!=='string'
    ||typeof packet.identity!=='string'||!/^[a-f0-9]{64}$/.test(packet.identity)
    ||typeof packet.effect!=='string'||!/^post:[a-zA-Z0-9:._-]{1,1200}$/.test(packet.effect)
    ||typeof packet.reason!=='string'||!Object.hasOwn(reasons,packet.reason)
    ||(packet.surface!==undefined&&packet.surface!=='apns'&&packet.surface!=='webpush')
    ||(packet.detail!==undefined&&(typeof packet.detail!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(packet.detail))))
    throw new Error('Invalid peer notification failure evidence.');
  const reply=db.query(`SELECT reply.payload_json FROM session_peer_replies reply
    JOIN session_peer_deliveries delivery ON delivery.request_id=reply.request_id
    WHERE reply.request_id=? AND delivery.peer='cloud'
      AND json_extract(reply.payload_json,'$.source.input_id')=? AND json_extract(reply.payload_json,'$.source.run_id')=?`)
    .get(packet.requestId,packet.source.inputId,packet.source.runId) as {payload_json:string}|null;
  if(!reply)return null;
  const declared=JSON.parse(reply.payload_json);
  const sender=localSessionNumber(declared.responding_session_id??'');
  if(sender===null)return null;
  const description=reasons[packet.reason as keyof typeof reasons]+(packet.surface==='apns'?' iPhone push.':packet.surface==='webpush'?' Web push.':'')
    +(packet.detail?` Delivery code: ${packet.detail}.`:'');
  return agentInput({inputId:packet.source.inputId,runId:packet.source.runId},sender,{identity:packet.identity,effect:packet.effect,description});
}
