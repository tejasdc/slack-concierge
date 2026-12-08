import {db} from './state';
import {authorSessionOf} from './session-presence';
import {authorCorrection,sessionMetadata,getAcceptedSessionInput,sessionInputProvenance,type AcceptedSessionInput} from './session-inputs';
import type {MessageAuthor} from './provider-history';
import {peerRequestMessage,receiveSessionFromPeer} from './peer-identity';
import {SERVICE_NOTICE_SCOPE,noticeTime} from './provider-free-notice';
import {routedMaterialSource} from './session-routed-material';
import {minutesText,pebbleArrivalWaitMs} from './session-inbox';
import {passiveContributorAuthor} from './inbox-attribution-read';
import {FIXED_PRODUCER_DOORS,readerCaptureVia,readerShareDeliveryDoor,type InboxProducerKind} from './inbox-producer-sources';

/** Who wrote a message, by the one author-session rule in session-presence.ts. */
export function authorSession(id:number):MessageAuthor['session'] {
  return authorSessionOf(db,`concierge:${id}`);
}

/**
 * Prepared Inbox entries keep the author identity they were prepared with, which can predate the
 * presence record or a later rename. Every owner read of them names each author session again by
 * the one rule, so a stored entry never shows an older identity than the sidebar.
 */
export function withCurrentAuthors<T>(displays:readonly T[]):T[] {
  const known=new Map<string,MessageAuthor['session']>();
  const current=(session:any)=>{
    if(!session||typeof session.id!=='string')return session;
    if(!known.has(session.id))known.set(session.id,sessionAuthor(session.id));
    return known.get(session.id)??{...session,provider:session.provider??null,model:session.model??null,reasoningEffort:session.reasoningEffort??null,agentName:session.agentName??null};
  };
  // The prepared conversation can predate the change that made late delivery visible.
  // Refresh only capture provenance, with one indexed lookup per page and no display rebuild.
  const captureIds = [...new Set(displays.flatMap((display:any)=>{
    const message = display?.message ?? display;
    const author = message?.author;
    return author?.kind === "human" && typeof message?.id === "string" && message.id.startsWith("capture:")
      && (author.via?.startsWith("iPhone share") || author.via?.startsWith("Reader · ")) ? [message.id as string] : [];
  }))];
  const captureDoors = new Map<string,string>();
  if (captureIds.length) {
    // Bounded by the page's own capture ids: the interactive read budget refuses an .all() with no
    // LIMIT, and without one every Inbox thread showing an iPhone or Reader share answered Tejas
    // 503 READ_BUDGET_EXCEEDED from a311b74c until this (Dec 8, 2026).
    const captures = db.query(`SELECT id,created_at,json_extract(payload_json,'$.capture.source') AS source
      FROM session_inputs WHERE id IN (${captureIds.map(()=>"?").join(",")}) LIMIT ?`)
      .all(...captureIds, captureIds.length) as {id:string;created_at:string;source:string|null}[];
    for (const capture of captures) {
      if (!capture.source) continue;
      const source = JSON.parse(capture.source);
      const door = readerCaptureVia(source) ?? CAPTURE_DEVICES[source.metadata?.producer];
      if (!door) continue;
      const updated = readerShareDeliveryDoor(door,source,capture.created_at,ms=>noticeTime(db,ms));
      if (updated !== door) captureDoors.set(capture.id,updated);
    }
  }
  return displays.map((display:any)=>{
    const author=display?.message?.author??display?.author;
    if(!author)return display;
    const via = captureDoors.get((display?.message ?? display).id);
    const next={...author,...(via?{via}:{}),...(author.session?{session:current(author.session)}:{}),
      ...(author.originatingHuman?.session?{originatingHuman:{...author.originatingHuman,session:current(author.originatingHuman.session)}}:{}),
      ...(author.quoted?.session?{quoted:{...author.quoted,session:current(author.quoted.session)}}:{})};
    return display.message?.author?{...display,message:{...display.message,author:next}}:{...display,author:next};
  });
}

/**
 * The author session for any identity: a local one from this ledger, another instance's
 * from this instance's last catalogue of that peer. Every hop resolves identities here, so
 * a Mac session and a cloud session read the same way on both machines.
 */
export function sessionAuthor(id:string):MessageAuthor['session'] {
  return authorSessionOf(db,id);
}

function sourceIdentity(inputId:string|null,runId:string|null):Partial<MessageAuthor> {
  if(!inputId||!runId)return {};
  const source=getAcceptedSessionInput(inputId);
  const turn=source?.turn_id?db.query('SELECT native_run_id FROM turns WHERE id=? AND session_id=?').get(source.turn_id,source.session_id) as any:null;
  if(turn?.native_run_id!==runId)return {};
  return {session:authorSession(source!.session_id),inputId,runId};
}

/**
 * Whether a result carries the answering agent's own words: a sibling's reply written for the
 * turn that held this question, or a dedicated turn's output (`answered`, `undetermined`).
 * Everything else the service wrote itself — overdue notes, "ended without a confirmed
 * answer", failures and cancellations — and stays the service's. Tejas saw finals labelled
 * "Service · Result" while the same session's partial replies were named (2026-09-21).
 */
function resultIsAgentText(payload:any) {
  return typeof payload.answered_by_request_id==='string'||payload.outcome==='answered'||payload.outcome==='undetermined';
}

export function communicationEventAuthor(event:any):{author:MessageAuthor;text?:string} {
  const payload=JSON.parse(event.payload_json),base={requestId:event.request_id};
  if(payload.source&&typeof payload.final==='boolean') {
    let identity:Partial<MessageAuthor>={};
    if(payload.source.input_id)identity=sourceIdentity(payload.source.input_id,payload.source.run_id);
    else if(payload.source.channel_id&&payload.source.message_ts) {
      const claims=db.query(`SELECT turn.session_id,turn.native_run_id FROM slack_user_input_claims claim JOIN turns turn ON turn.id=claim.turn_id
        WHERE claim.slack_channel_id=? AND claim.slack_user_msg_ts=?`).all(payload.source.channel_id,payload.source.message_ts) as any[];
      if(claims.length===1)identity={session:authorSession(claims[0].session_id),...(claims[0].native_run_id?{runId:claims[0].native_run_id}:{})};
    }
    if(identity.session?.id!==payload.responding_session_id)return {author:{kind:'unknown',...base}};
    return {author:{kind:'agent',...identity,...base,communication:'reply',replyKind:payload.final?'final':'partial'},text:payload.text};
  }
  if(resultIsAgentText(payload)&&Number.isSafeInteger(payload.output?.turn_id)) {
    // Any turn of the target session, not only the one the request opened: an answer can
    // come from a later run after steering or an interruption.
    const turn=db.query(`SELECT turn.session_id,turn.native_run_id FROM turns turn JOIN session_communication_requests request
      ON request.request_id=? AND request.target_session_id=turn.session_id WHERE turn.id=?`)
      .get(event.request_id,payload.output.turn_id) as any;
    if(turn)return {author:{kind:'agent',session:authorSession(turn.session_id),...(turn.native_run_id?{runId:turn.native_run_id}:{}),...base,communication:'result'},text:payload.text};
  }
  return {author:{kind:'service',...base,communication:event.kind==='overdue'?'overdue':'result'},text:payload.text};
}

/**
 * A delegated message carries its whole retained chain, not only its immediate
 * sender: which of Tejas's own requests it ultimately acts for, and whether it may
 * change anything. The owner already resolves both for the request's receipt, and a
 * reader of the message is owed the same facts. An unknown author gains nothing here.
 */
function withProvenance(input:AcceptedSessionInput,projected:{author:MessageAuthor;text?:string}) {
  if(input.origin==='human'||projected.author.kind==='unknown')return projected;
  const provenance=sessionInputProvenance(input);
  if(!provenance)return projected;
  const human=provenance.originatingHuman,humanSession=human?sessionAuthor(human.sessionId):undefined;
  return {...projected,author:{...projected.author,
    ...(provenance.effectScope?{effectScope:provenance.effectScope}:{}),
    ...(human&&humanSession?{originatingHuman:{session:humanSession,inputId:human.inputId,runId:human.runId,
      ...(human.captureId?{captureId:human.captureId}:{})}}:{})}};
}

/** Retained return identity takes precedence over its delivery envelope's service origin. */
export function acceptedInputAuthor(input:AcceptedSessionInput):{author:MessageAuthor;text?:string} {
  const material=routedMaterialSource(db,input);
  const projected=material.record?acceptedInputAuthorWithoutProvenance(material.record):{author:material.author??{kind:'unknown' as const}};
  return withProvenance(input,material.reference?{...projected,text:material.text}:projected);
}

/**
 * A return from a peer instance (the Mac) is recorded in the peer ledger, not the local
 * one, but it is the same kind of message and projects the same way: the answering
 * session as author, the request it answers, and the answer text rather than its
 * delivery envelope. The answering session lives on the peer, so its title comes from
 * this instance's last catalogue of that peer.
 */
function peerEventAuthor(event:any):{author:MessageAuthor;text?:string} {
  const payload=JSON.parse(event.payload_json),base={requestId:event.request_id};
  const session=typeof payload.responding_session_id==='string'?sessionAuthor(payload.responding_session_id):undefined;
  if(typeof payload.final==='boolean')
    return {author:{kind:'agent',...(session?{session}:{}),...base,communication:'reply',replyKind:payload.final?'final':'partial'},text:payload.text};
  const agent=!!session&&event.kind!=='overdue'&&resultIsAgentText(payload);
  return {author:{kind:agent?'agent':'service',...(agent?{session}:{}),...(agent&&typeof payload.output?.run_id==='string'?{runId:payload.output.run_id}:{}),...base,
    communication:event.kind==='overdue'?'overdue':'result'},text:payload.text};
}

const CAPTURE_DEVICES:Record<string,string>={'ios-share-extension':'iPhone share','ios-action-button':'iPhone Action Button',
  'apple-watch':'Watch','mac-capture':'Mac quick capture'};
/**
 * Which door one of his own messages came through, so an odd one stands out beside the rest
 * ("You · iPhone Action Button", "You · web"). Derived from what the owner recorded when it
 * accepted the input: the capture's source, or the door thnkr.ing named for its own screens.
 */
export function doorOf(input:AcceptedSessionInput):string|null {
  const payload=JSON.parse(input.payload_json),body=input.kind==='create'?{...payload.firstInput,door:payload.door}:payload;
  if(typeof body?.door==='string')return body.door;
  const source=body?.capture?.source;
  if(source?.kind==='pebble'){
    // A note his phone sent late says so beside his name, so a burst of old notes reads as the
    // phone catching up rather than as the Inbox sitting on them.
    const wait=pebbleArrivalWaitMs(source,input.created_at);
    return wait===null?'Pebble':`Pebble · recorded ${noticeTime(db,Date.parse(source.recordedAt))}, reached the server ${minutesText(wait)} later`;
  }
  const readerDoor=readerCaptureVia(source);
  if(readerDoor)return readerShareDeliveryDoor(readerDoor,source,input.created_at,ms=>noticeTime(db,ms));
  const fixedDoor=FIXED_PRODUCER_DOORS[source?.kind as InboxProducerKind];
  if(fixedDoor)return fixedDoor;
  if(source?.kind==='outside-agent'&&typeof source.metadata?.outsideAgent==='string')return `Outside agent · ${source.metadata.outsideAgent}`;
  if(source?.kind==='session-message')return 'saved from a conversation';
  if(source?.kind==='thinkering'){
    const metadata=source.metadata??{};
    if(typeof metadata.producer==='string')return readerShareDeliveryDoor(CAPTURE_DEVICES[metadata.producer]??'thnkr.ing capture',
        source,input.created_at,ms=>noticeTime(db,ms));
    if(metadata.client==='thinkering-bug-report')return 'bug report';
    return 'Send to Inbox';
  }
  if(input.action_id.startsWith('notification-reply:'))return 'notification reply';
  if(input.action_id.startsWith('share-reply:'))return 'quick capture reply';
  if(input.scope.startsWith('slack'))return 'Slack';
  return input.scope==='surface:thinkering'?'thnkr.ing':null;
}

function acceptedInputAuthorWithoutProvenance(input:AcceptedSessionInput):{author:MessageAuthor;text?:string} {
  const contributor=passiveContributorAuthor(input);
  if(contributor)return {author:contributor as MessageAuthor};
  const external=db.query('SELECT agent_name,text,request_id FROM session_external_requests WHERE target_input_id=?').get(input.id) as {agent_name:string;text:string;request_id:string}|null;
  if(external)return {author:{kind:'agent',outsideAgent:{name:external.agent_name,label:`Outside agent · ${external.agent_name}`},requestId:external.request_id,communication:'request'},text:external.text};
  const captureSource=JSON.parse(input.payload_json).capture?.source;
  const capture=captureSource?.metadata?.outsideAgent;
  if(captureSource?.kind==='outside-agent'&&typeof capture==='string')return {author:{kind:'agent',outsideAgent:{name:capture,label:`Outside agent · ${capture}`}}};
  if(captureSource?.kind==='agent-report'&&captureSource.metadata?.agentSource?.peer==='mac')return {author:{kind:'agent',session:authorSessionOf(db,`mac:${captureSource.metadata.agentSource.sessionId}`),runId:captureSource.metadata.agentSource.runId}};
  const corrected=input.origin==='human'?authorCorrection(input.id):null;
  if(corrected){
    const session=corrected.authorSessionId===null?undefined:authorSession(corrected.authorSessionId);
    return {author:{kind:'agent',...(session?{session}:{}),correction:{reason:corrected.reason,at:corrected.createdAt}}};
  }
  const events=db.query('SELECT * FROM session_communication_events WHERE accepted_input_id=? AND request_id=?').all(input.id,input.request_id) as any[];
  if(events.length===1)return communicationEventAuthor(events[0]);
  if(events.length>1)return {author:{kind:'unknown'}};
  const peerEvents=db.query('SELECT * FROM session_peer_events WHERE accepted_input_id=? AND request_id=?').all(input.id,input.request_id) as any[];
  if(peerEvents.length===1)return peerEventAuthor(peerEvents[0]);
  if(peerEvents.length>1)return {author:{kind:'unknown'}};
  // A service notice is the service speaking for itself: no request, no agent, and something
  // he can answer in its thread like any other message.
  if(input.scope===SERVICE_NOTICE_SCOPE)return {author:{kind:'service',communication:'notice'}};
  const author:MessageAuthor={kind:input.origin,...(input.request_id?{requestId:input.request_id}:{})};
  if(input.origin==='human'){const via=doorOf(input);if(via)author.via=via;}
    else{const via=readerCaptureVia(JSON.parse(input.payload_json).capture?.source);if(via)author.via=via;}
  if(input.kind==='inbox-capture'){
    const quoted=JSON.parse(input.payload_json).capture?.source?.metadata?.quoted;
    if(quoted&&quoted.kind!=='human')author.quoted=quoted;
  }
  if(input.origin==='agent')Object.assign(author,sourceIdentity(input.source_input_id,input.source_run_id));
  const request=db.query('SELECT * FROM session_communication_requests WHERE target_input_id=? AND target_session_id=? AND request_id=?').get(input.id,input.session_id,input.request_id) as any;
  if(request){
    const payload=JSON.parse(request.payload_json);
    // His reply in a thread, carried to the agent working on it, is his words: the Inbox only
    // delivered it. With no sending session it read "Unknown agent · Request" (2026-11-02).
    const own=payload.forwardedReply&&request.source_input_id?getAcceptedSessionInput(request.source_input_id):null;
    if(own){
      const original=acceptedInputAuthor(own).author;
      if(original.kind==='human'){
        const door=doorOf(own);
        return {author:{kind:'human',via:door?`${door}, reply in a thread`:'reply in a thread',requestId:request.request_id},text:payload.text};
      }
      return {author:{...original,requestId:request.request_id,communication:'request'},text:payload.text};
    }
    author.communication='request';return {author,text:payload.text};
  }
  // A request another instance delivered: the same sender, request and message a local one shows.
  const delivery=db.query('SELECT * FROM session_peer_deliveries WHERE target_input_id=? AND target_session_id=?').get(input.id,input.session_id) as any;
  if(delivery){
    const retained=delivery.origin_provenance_json?JSON.parse(delivery.origin_provenance_json):{};
    const body=JSON.parse(input.payload_json),delivered=(input.kind==='create'?body.firstInput?.text:body.text)??'';
    return {author:{kind:'agent',session:sessionAuthor(receiveSessionFromPeer(delivery.origin_session_id,delivery.peer)),inputId:delivery.origin_input_id,runId:delivery.origin_run_id,
      requestId:delivery.request_id,communication:'request'},text:typeof retained.message==='string'?retained.message:peerRequestMessage(delivered,delivery.request_id)};
  }
  return {author};
}

/** Historical transport data is evidence only. An agent-posted Slack message is never a human. */
export function historicalInputAuthor(channel:string,ts:string):{author:MessageAuthor;text?:string} {
  const routed=db.query('SELECT * FROM routed_requests WHERE channel_id=? AND message_ts=?').all(channel,ts) as any[];
  if(routed.length>1)return {author:{kind:'unknown'}};
  if(routed.length===1) {
    const events=db.query('SELECT * FROM session_communication_events WHERE routed_request_id=?').all(routed[0].request_id) as any[];
    if(events.length===1)return communicationEventAuthor(events[0]);
    const requests=db.query('SELECT * FROM session_communication_requests WHERE routed_request_id=?').all(routed[0].request_id) as any[];
    if(requests.length===1){const request=requests[0];return {author:{kind:'agent',session:authorSession(request.source_session_id),requestId:request.request_id,communication:'request'},text:JSON.parse(request.payload_json).text};}
    const claims=db.query(`SELECT turn.session_id FROM slack_user_input_claims claim JOIN turns turn ON turn.id=claim.turn_id
      WHERE claim.slack_channel_id=? AND claim.slack_user_msg_ts=?`).all(routed[0].source_channel,routed[0].source_message_ts) as any[];
    return {author:{kind:'agent',...(claims.length===1?{session:authorSession(claims[0].session_id)}:{})}};
  }
  // A claim alone did not distinguish a real human from legacy user-token agent posting.
  return {author:{kind:'unknown'}};
}
