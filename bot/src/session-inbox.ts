import {createHash} from 'node:crypto';
import {db,type SessionRow} from './state';
import {getAcceptedSessionInput,recordSessionEvent,sessionMetadata,type AcceptedSessionInput} from './session-inputs';
import {log} from './log';
import {REQUEST_PROTOCOL_POINTER} from './request-protocol';
import {inboxRequestRoot,inboxSentRequest,requestPromptInputId,routeTitle,topicRouteAnchor} from './inbox-request-root';
import {firstInboxAcceptanceSql,savedContextMessageSql} from './inbox-message-identity';
import {inboxContextMessage} from './inbox-context-message';
import {CURRENT_INBOX_ID_SQL,INBOX_LINEAGE_SQL,filedInboxRoot} from './inbox-lineage-sql';
import type {ProviderHistoryMessage} from './provider-history';
import {retainedReplyTarget} from './inbox-reply-lineage';
import {messageDeliveryReceipts,messageRouteReceipts} from './message-route-receipts';
import {authorSessionOf} from './session-presence';
import {threadRequestDisplay} from './thread-request-display';
import {routedTurnResultSql} from './inbox-routing-result';
import {answeredByPostResultSql,postedResultMarkerId} from './inbox-posted-result';
import {unrequestedProgressPostSql} from './inbox-progress-post';
import type {InboxProducerKind} from './inbox-producer-sources';
import {answerClosingLine} from './answer-closing-line';
import {inboxAttribution} from './inbox-attribution-read';
import {activePostCollapseSql} from './inbox-collapse-visibility';
import {readInboxThreadLink} from './inbox-thread-link-read';
export type {InboxThreadLink} from './inbox-thread-link-read';
import type {InboxThreadLink} from './inbox-thread-link-read';

export type InboxCapture = {
  source:{kind:InboxProducerKind;id:string;recordedAt:string;title?:string;metadata?:Record<string,unknown>};
  text:string;
  // transcript: words the capturing phone already made for this audio; kept with it so nothing
  // transcribes it again.
  files?:{name:string;contentType:string;base64:string;transcript?:unknown}[];
  importOnly?:boolean;
  /** Explicit urgent delivery chosen by the person, never inferred from the words. */
  urgency?:'data-loss'|'medication';
};
/**
 * How long a Pebble note waited before it reached the server, when that is longer than a note
 * normally takes (25–90 seconds from the ring's own timestamp), else null. The wait happened
 * upstream: the phone app pulls the recording off the ring, transcribes it and sends it once, so
 * a note that sat on the phone for twenty minutes arrives late with nothing here having held it.
 * He read exactly that as agents ignoring him (2026-10-07), so the late note says it was late.
 */
export const SLOW_PEBBLE_ARRIVAL_MS=2*60_000;
export function pebbleArrivalWaitMs(source:{kind?:unknown;recordedAt?:unknown}|undefined,acceptedAt:string):number|null {
  if(source?.kind!=='pebble'||typeof source.recordedAt!=='string')return null;
  const recorded=Date.parse(source.recordedAt),arrived=Date.parse(acceptedAt.includes('T')?acceptedAt:acceptedAt.replace(' ','T')+'Z');
  if(!Number.isFinite(recorded)||!Number.isFinite(arrived))return null;
  const wait=arrived-recorded;
  return wait>SLOW_PEBBLE_ARRIVAL_MS?wait:null;
}
export const minutesText=(ms:number)=>{const minutes=Math.round(ms/60_000);return minutes>=120?`${Math.round(minutes/60)} hours`:`${minutes} min`;};
export const captureIdentity=(source:InboxCapture['source'])=>createHash('sha256').update(JSON.stringify([source.kind,source.id])).digest('hex');
export function inboxSession() {
  return db.query(`SELECT * FROM sessions WHERE id=(${CURRENT_INBOX_ID_SQL})`).get() as SessionRow|null;
}
export function retainedInboxCapture(captureId:string) {
  // The capture's id, or the Inbox message id it is shown under (`capture:<id>`).
  const input=getAcceptedSessionInput(`capture:${captureId.replace(/^capture:/,'')}`);
  if(!input||!JSON.parse(input.payload_json).capture)throw new Error('Unknown retained Inbox capture.');
  return input;
}
export function capturePresentation(input:InboxCapture) {
  const files=[...(input.files??[])];
  const report=input.source.kind==='thinkering'&&input.text.startsWith('Thinkering bug report\n')&&input.text.includes('\nDescription:\n');
  let text=input.text;
  if(report) {
    const diagnostics=input.text.indexOf('\nComplete diagnostics JSON');
    if(diagnostics>=0)text=input.text.slice(0,diagnostics).trimEnd();
    files.unshift({name:'thinkering-bug-report.txt',contentType:'text/plain',base64:Buffer.from(input.text).toString('base64')});
  }
  return {text,files,report};
}

/**
 * A capture from his bug button (or its shortcut) first enters its own Inbox thread, never
 * a reply inside a work thread [decision: inbox-button-always-new-request]. The Thinkering
 * bug-report door is the one producer that marks a capture this way.
 */
export function isBugReportInput(inputId:string) {
  const input=getAcceptedSessionInput(inputId);
  if(!input)return false;
  const source=JSON.parse(input.payload_json)?.capture?.source;
  return source?.kind==='thinkering'&&source.metadata?.client==='thinkering-bug-report';
}
export const BUG_REPORT_OWN_THREAD='A new bug report first needs independent Inbox intake (decision inbox-button-always-new-request). Give it its own thread with topics create --root <it> --from <related thread>, and send its work with sessions ask --route-message <it>. After independent filing, consolidate same-issue bug-report topics with topics merge <duplicate> --into <survivor> --reason <why> --correction-source <retained human correction in survivor>, or add a secondary topics route <destination> --message <original capture> --reason <why> --side-scope <only the related concern>, leaving its primary root intact. Do not place a fresh bug report inside an existing work thread.';

// The Inbox uses its accepted dialogue, including imports that never enter a
// provider transcript. Event sequence is the existing durable pagination key.
function inboxHistoryBoundary(cursor:string|null) {
  if(cursor===null)return null;
  if(!/^[1-9][0-9]*$/.test(cursor))throw new Error('INVALID_HISTORY_REFERENCE');
  const before=Number(cursor);
  if(!Number.isSafeInteger(before))throw new Error('INVALID_HISTORY_REFERENCE');
  return before;
}
// The Inbox's dialogue is its own ledger rows, so the page and the delta share one query
// shape and one mapping; they cannot disagree about what an Inbox message looks like.
const inboxRowsFrom=`SELECT event.*,input.payload_json AS input_json,input.origin,turn.agent_text
    FROM session_owner_events event
    JOIN sessions owner ON owner.id=event.session_id AND json_extract(owner.native_metadata_json,'$.inbox')=1
    LEFT JOIN session_inputs input ON input.id=event.input_id
    LEFT JOIN turns turn ON turn.id=event.turn_id`;
const inboxRowsWhere=(closures:boolean,activity=false)=>` WHERE ((${savedContextMessageSql}) OR ${activity?"(event.kind='message' AND json_extract(event.payload_json,'$.message.role')='tool') OR ":''}event.kind='result' OR event.kind='inbox_capture' OR (event.kind='request' AND NOT EXISTS (
          SELECT 1 FROM session_communication_requests request WHERE request.request_id=json_extract(event.payload_json,'$.requestId')
            AND json_extract(request.payload_json,'$.routedMessage') IS NOT NULL
          UNION ALL SELECT 1 FROM session_peer_requests request WHERE request.request_id=json_extract(event.payload_json,'$.requestId')
            AND json_extract(request.payload_json,'$.routedMessage') IS NOT NULL)) OR event.kind='post' OR event.kind='topic_route'
        ${closures?`OR event.kind='answer_closure' OR (event.kind='receipt'
          AND json_extract(event.payload_json,'$.change') GLOB 'context_*'
          AND json_extract(input.payload_json,'$.responseMode')='context'
          AND EXISTS(SELECT 1 FROM session_owner_events context WHERE context.event_id='context:'||input.id
            AND context.session_id=input.session_id AND context.input_id=input.id AND context.kind='message'))`:''}
        OR (event.kind='accepted' AND json_extract(input.payload_json,'$.capture') IS NULL
            AND json_extract(input.payload_json,'$.alreadyPostedInThread') IS NOT 1))
    AND ${firstInboxAcceptanceSql}
    -- A request addressed to the Inbox router is agent coordination, not a message to Tejas.
    -- Its durable input and reply remain available through the request protocol.
    AND NOT (event.kind IN ('accepted','result') AND COALESCE(input.origin='agent' AND input.request_id IS NOT NULL,0))
    -- Routing belongs to his source message's handoff. The router's closing narration is
    -- retained in its turn, never projected as a second conversation reply.
    AND NOT (${routedTurnResultSql})
    AND NOT (${answeredByPostResultSql})
    AND NOT (${unrequestedProgressPostSql})
    -- A turn that said nothing of its own is not a message: its thread shows no reply rather
    -- than a sentence nobody wrote. A result that carries files is still a message.
    AND (event.kind<>'result' OR COALESCE(json_extract(event.payload_json,'$.text'), turn.agent_text, '')<>'' OR json_array_length(COALESCE(json_extract(event.payload_json,'$.attachments'),'[]'))>0)
    AND NOT EXISTS (SELECT 1 FROM session_owner_events collapsed
      WHERE ${activePostCollapseSql('collapsed',`CASE WHEN event.kind='answer_closure'
        THEN json_extract(event.payload_json,'$.postId') ELSE event.event_id END`)})`;
export const inboxRows=`${inboxRowsFrom}${inboxRowsWhere(false)}`;
const inboxDeltaRows=`${inboxRowsFrom}${inboxRowsWhere(true)}`;
const inboxActivityRows=(closures:boolean)=>`${inboxRowsFrom}${inboxRowsWhere(closures,true)}`;
/** The id the history page gives an Inbox row: an agent message is its event, a human message its input. */
export const inboxMessageId=(row:{kind:string;event_id:string;input_id:string|null;payload_json?:string})=>row.kind==='message'&&row.payload_json
  ?JSON.parse(row.payload_json).message?.id??row.event_id:['result','post','request','topic_route'].includes(row.kind)?row.event_id:row.input_id;
export function messageRouteForSource(sourceMessageId:string):{topicId?:string;sessionId?:string;messageId:string}|null {
  const routes=messageRouteReceipts(db,sourceMessageId).filter(route=>route.delivery!=='failed');
  // A reply under the original message cannot choose one of several destinations for him.
  return routes.length===1?routes[0]!:null;
}
export function inboxMessage(row:any) {
  if(row.kind==='message'){
    const message=JSON.parse(row.payload_json).message as ProviderHistoryMessage;
    if(message.responseMode==='context'&&row.input_id){
      const context=inboxContextMessage(db,row.session_id,row.input_id,message);
      if(context)return context;
    }
    return {...message,sourceSessionId:row.session_id,...(row.input_id?{inputId:row.input_id}:{}),
      ...(message.createdAt?{}:{createdAt:row.created_at.replace(' ','T')+'Z',timestampSource:'received' as const})};
  }
  const input=row.input_json?JSON.parse(row.input_json):{},payload=input.firstInput??input;
  if(row.kind==='topic_route'){
    const route=JSON.parse(row.payload_json);
    const source=getAcceptedSessionInput(route.sourceMessageId);
    const original=source?JSON.parse(source.payload_json):{};
    const originalPayload=original.firstInput??original;
    const attachments=(originalPayload.attachments??[]).map((id:string)=>db.query('SELECT id,name,content_type AS contentType FROM session_attachments WHERE id=?').get(id)).filter(Boolean);
    const sideProjection=typeof route.sideScope==='string'&&!!route.sideScope.trim();
    const sourceAuthor=source?inboxAttribution(db)({sourceSessionId:source.session_id,id:source.id,role:'user',content:originalPayload.text??''}).author:{kind:'unknown'};
    // Scope is the routing agent's description, while the backlink and attachments retain
    // the human report. Never present an agent's selection of work as Tejas's words.
    const author=sideProjection?{kind:'agent',session:authorSessionOf(db,route.by.sessionId),inputId:route.by.inputId,runId:route.by.runId}:sourceAuthor;
    return {id:row.event_id,sourceSessionId:row.session_id,role:author.kind==='agent'?'assistant':'user',
      content:sideProjection?route.sideScope:originalPayload.text??'',tool:null,phase:null,
      inputId:row.event_id,submissionId:route.sourceMessageId,attachments,
      author,
      routedFrom:{sessionId:source?`concierge:${source.session_id}`:undefined,topicId:route.sourceTopicId,root:route.sourceRoot,messageId:route.sourceMessageId,
        title:routeTitle(db,route.sourceTopicId,null),...(sideProjection?{sideScope:route.sideScope}:{})},
      createdAt:source?.created_at?(source.created_at.includes('T')?source.created_at:source.created_at.replace(' ','T')+'Z')
        :row.created_at.includes('T')?row.created_at:row.created_at+'Z',timestampSource:'submitted'};
  }
  // A post is the agent answering a thread on purpose; a result is its whole turn's text.
  const result=row.kind==='result',post=row.kind==='post',request=row.kind==='request',agent=result||post||request;
  const eventPayload=JSON.parse(row.payload_json);
  const displayedRoot=post||request?inboxThreadRoot(row.session_id,row.event_id)??row.input_id:row.input_id;
  const outsideAgent=payload.capture?.source?.kind==='outside-agent'?payload.capture.source.metadata?.outsideAgent:undefined;
  const remoteAgent=payload.capture?.source?.kind==='agent-report'&&payload.capture.source.metadata?.agentSource?.peer==='mac'
    ?payload.capture.source.metadata.agentSource:null;
  // An agent message carries its own files: a post names them, and a result names them when
  // the retained result payload does. A human capture or a returned answer carries the
  // attachments of its accepted input.
  const attachments=(((result||post)?eventPayload.attachments:payload.attachments)??[])
    .map((id:string)=>db.query('SELECT id,name,content_type AS contentType FROM session_attachments WHERE id=?').get(id)).filter(Boolean);
  // A result names the input it answers, so an Inbox thread is one request plus the
  // messages carrying its inputId rather than whichever rows happen to sit next to it.
  // A post carries its thread's root input the same way.
  const link=!agent&&row.input_id?inboxThreadLink(row.session_id,row.input_id):null;
  // A turn's closing words belong to one thread or none: a turn that asked or posted for
  // another thread has its result marked, and a thread's conversation leaves it out.
  const threads=result&&typeof row.turn_id==='number'?turnThreadActions(row.session_id,row.turn_id,row.input_id):null;
  // A reply to his own message that ended without telling him carries the reason it gave.
  // A post carries its own: an agent's completed answer it said he need not read.
  const quiet=result&&typeof row.turn_id==='number'?turnQuietReason(row.session_id,row.turn_id)
    :post&&typeof eventPayload.quiet==='string'&&eventPayload.quiet.trim()?eventPayload.quiet.trim():null;
  const closingLine=post?answerClosingLine(db,row.session_id,row.event_id,eventPayload.answersQuestion===true):null;
  const routes=row.input_id&&!agent?messageDeliveryReceipts(db,row.input_id):[];
  const requestContent=request?threadRequestDisplay(db,eventPayload):'';
  const promptInputId=request&&typeof eventPayload.requestId==='string'
    ?requestPromptInputId(db,eventPayload.requestId,row.session_id):null;
  return {id:agent?row.event_id:row.input_id,sourceSessionId:row.session_id,role:agent?'assistant':'user',...(threads?.mixedThreads?{mixedThreads:true}:{}),...(threads?.answeredByPost?{answeredByPost:true}:{}),...(quiet?{quiet}:{}),
    ...(typeof (post?eventPayload.messageThreadRootId:payload.messageThreadRootId)==='string'?{messageThreadRootId:post?eventPayload.messageThreadRootId:payload.messageThreadRootId}:{}),
    ...(routes.length?{routedTo:routes[0],routedToAll:routes}:{}),
    ...(typeof closingLine==='string'?{closingLine}:{}),
    ...(post&&eventPayload.answersQuestion===true?{answersQuestion:true}:{}),
    content:post?eventPayload.text??'':request?requestContent:result?eventPayload.text??row.agent_text??'':payload.text??'',tool:null,phase:null,
    ...(row.input_id?{inputId:request?row.event_id:displayedRoot}:{}),
    // A post is the router's unless the service itself wrote it (a notice's "running again").
    ...(!agent&&typeof outsideAgent==='string'?{author:{kind:'agent' as const,outsideAgent:{name:outsideAgent,label:`Outside agent · ${outsideAgent}`}}}:{}),
    ...(!agent&&remoteAgent?{author:{kind:'agent' as const,session:authorSessionOf(db,`mac:${remoteAgent.sessionId}`),
      inputId:remoteAgent.inputId,runId:remoteAgent.runId}}:{}),
    ...(request?{author:{kind:'agent' as const,session:authorSessionOf(db,`concierge:${row.session_id}`),communication:'request' as const,requestId:eventPayload.requestId},
      ...(promptInputId?{promptInputId}:{}),
      ...(displayedRoot!==row.event_id?{replyToMessage:{kind:'message' as const,sessionId:`concierge:${row.session_id}`,messageId:displayedRoot}}:{})}:{}),
    ...(result&&typeof payload.messageThreadRootId==='string'&&row.input_id?{replyToMessage:{kind:'message' as const,sessionId:`concierge:${row.session_id}`,messageId:row.input_id}}:{}),
    ...(post?{replyToMessage:displayedRoot!==row.input_id?{kind:'message' as const,sessionId:`concierge:${row.session_id}`,messageId:displayedRoot}:eventPayload.replyToMessage,author:{kind:(eventPayload.postedBy==='service'?'service':'agent') as 'service'|'agent',communication:'post' as const,
      ...(eventPayload.postSource??{}),
      ...(typeof eventPayload.requestId==='string'?{requestId:eventPayload.requestId}:{}),
      // An agent's reply posted into the thread it was asked from is that agent's, named as such; the router's posts stay the router's.
      ...(typeof eventPayload.postedBySession==='string'?{fromSession:eventPayload.postedBySession}:{})},...(eventPayload.relayed?{relayed:true}:{})}:{}),
    // Placed into a thread by whoever decided it: the app shows that it was routed, and
    // offers to split it back out, without labelling his own thread replies.
    ...(link?.attached?{replyToMessage:{kind:'message' as const,sessionId:`concierge:${row.session_id}`,messageId:link.thread},routedBy:link.routedBy}:{}),
    ...(agent?(attachments.length?{attachments}:{}):{submissionId:row.input_id,attachments}),createdAt:row.created_at.includes('T')?row.created_at:row.created_at+'Z',timestampSource:agent?'received':'submitted'};
}
/**
 * Where an accepted capture was placed, when someone said it continues a thread rather
 * than starting one. A dictated answer to the Inbox's question arrives as its own capture
 * with no link of its own, so it opened a second request row (Tejas, 2026-09-20). The link
 * is an additive record: the retained input keeps its own bytes, the latest record wins,
 * and detaching returns the capture to its own row.
 */
export function inboxThreadLink(sessionId:number,inputId:string):InboxThreadLink|null {
  // An accepted input keeps its identity when the Inbox router changes provider.
  // Its next placement may be recorded by the successor, so the latest event for
  // that exact input wins across the handoff chain.
  return readInboxThreadLink(db,inputId);
}

/**
 * The input at the root of the Inbox thread a message belongs to, or null when that
 * message is not one of this session's Inbox messages. It uses the page's own id rules:
 * a request or capture is its own root, and a result or earlier post carries its root
 * forward, so an answer anywhere in a thread stays in that thread.
 */
/**
 * One Inbox row by message id. Two lookups rather than one OR: with the OR, SQLite walked
 * every event of the session for each message (16 ms each; the first Threads read after a
 * restart took a minute resolving 2,000 messages, 2026-09-22). Each half uses its own index.
 */
export function inboxRowByMessageId(sessionId:number|null,messageId:string):any|null {
  const scope=sessionId===null?'':` AND event.session_id IN (${INBOX_LINEAGE_SQL})`;
  const bind=sessionId===null?[messageId]:[sessionId,messageId];
  return db.query(`${inboxRows}${scope} AND event.kind IN ('result','post','request','topic_route') AND event.event_id=? ORDER BY event.sequence LIMIT 1`).get(...bind)
    ??db.query(`${inboxRows}${scope} AND (${savedContextMessageSql}) AND event.event_id=? ORDER BY event.sequence LIMIT 1`).get(...bind)
    ??db.query(`${inboxRows}${scope} AND event.kind NOT IN ('result','post','request','topic_route') AND event.input_id=? ORDER BY event.sequence LIMIT 1`).get(...bind)
    // A hidden closing result remains a valid historical reply target and thread anchor.
    ??db.query(`${inboxRowsFrom} WHERE event.kind='result'${scope} AND event.event_id=? ORDER BY event.sequence LIMIT 1`).get(...bind)
    ??null;
}
export function inboxThreadRoot(sessionId:number,messageId:string,seen=new Set<string>()):string|null {
  const row=inboxRowByMessageId(sessionId,messageId) as {session_id:number;input_id:string|null;event_id:string;kind:string;payload_json:string}|null;
  if(!row)return filedInboxRoot(db,sessionId,messageId);
  if(row?.kind==='request'){
    const requestId=JSON.parse(row.payload_json).requestId;
    if(typeof requestId==='string'){
      const request=inboxSentRequest(db,requestId,row.session_id);
      const linked=request?.thread_root_input_id?inboxRequestRoot(db,requestId,request.thread_root_input_id):null;
      if(linked&&linked!==row.event_id)return linked;
    }
    return row.event_id;
  }
  if(row?.kind==='topic_route')return row.event_id;
  if(!row?.input_id)return row?.input_id??null;
  if(row.kind==='post'){
    const post=JSON.parse(row.payload_json);
    if(typeof post?.threadRoot==='string')return post.threadRoot;
    const requestId=post?.requestId;
    if(typeof requestId==='string'){
      const linked=inboxRequestRoot(db,requestId,row.input_id);
      if(linked!==row.input_id)return linked;
    }
    const replyTo=post?.replyToMessage?.messageId;
    if(typeof replyTo==='string'&&replyTo!==messageId){
      const linked=inboxThreadRoot(sessionId,replyTo,seen);
      if(linked&&linked!==row.input_id)return linked;
    }
  }
  if(seen.has(row.input_id))return row.input_id;
  seen.add(row.input_id);
  // A capture placed into a thread answers that thread's root, so everything answering it
  // stays there too.
  const link=inboxThreadLink(row.session_id,row.input_id);
  if(link?.attached)return link.root;
  // A returned answer is not a thread of its own: it belongs to the thread of the request it
  // settles, found through the input that request was sent from (which may itself be a
  // reply or another return). Filing it as its own thread left questions Tejas had already
  // answered open in Needs attention (2026-09-21).
  // His own reply in a thread belongs to the thread it replies in.
  const own=getAcceptedSessionInput(row.input_id);
  const replyTo=retainedReplyTarget(own);
  if(typeof replyTo?.messageId==='string'&&replyTo.messageId!==row.input_id)
    return inboxThreadRoot(sessionId,replyTo.messageId,seen)??row.input_id;
  const sent=returnedRequestSource(row.session_id,row.input_id);
  return sent?inboxThreadRoot(sessionId,sent,seen)??row.input_id:row.input_id;
}
/** The input a service return's request was sent from, when this Inbox sent that request. */
function returnedRequestSource(sessionId:number,inputId:string):string|null {
  const input=getAcceptedSessionInput(inputId);
  if(!input||input.origin!=='service'||!input.request_id)return null;
  return requestThreadSource(sessionId,input.request_id);
}
/**
 * The message a request's returns file under: the thread the sender named when it asked, else
 * the input its turn started from. Naming is what stops a turn that handles several threads
 * from filing one thread's results under another (Tejas, 2026-09-23: "if you're going to
 * send this request, you have to tell me which thread it's for").
 */
export function requestThreadSource(sessionId:number,requestId:string):string|null {
  const sent=inboxSentRequest(db,requestId,sessionId);
  return sent?inboxRequestRoot(db,requestId,sent.thread_root_input_id??sent.source_input_id):null;
}
/**
 * The thread an Inbox request works for, resolved at admission: the exact message the sender
 * named, followed to its root, which must already be in a topic. Any other session has no
 * threads and names none. The refusals are addressed to the agent, before anything is sent.
 */
export function inboxRequestThread(session:SessionRow,thread:unknown):string|null {
  if(!sessionMetadata(session).inbox) {
    if(thread!==undefined)throw new Error('Only the Inbox names a thread on a request; this session has no threads. Nothing was sent.');
    return null;
  }
  if(typeof thread!=='string'||!thread.trim())throw new Error('An Inbox request names the thread it works for: --thread <message id of the capture, reply or post it is for>. Nothing was sent.');
  const root=inboxThreadRoot(session.id,thread.trim());
  if(!root)throw new Error('That message is not in your Inbox. Nothing was sent.');
  if(!db.query('SELECT 1 FROM inbox_topic_roots WHERE root_input_id=?').get(root))throw new Error('That thread is still being sorted; place it first (sessions topics place or create). Nothing was sent.');
  return root;
}
/** Threads named by a turn's requests and posts, compared with its result's thread. */
/** The reason a turn's `done` gave for not telling him, when it answered his own message. */
function turnQuietReason(sessionId:number,turnId:number):string|null {
  const row=db.query(`SELECT json_extract(payload_json,'$.quiet') AS quiet FROM session_owner_events
    WHERE session_id=? AND turn_id=? AND kind='turn_outcome' AND json_extract(payload_json,'$.quiet') IS NOT NULL LIMIT 1`).get(sessionId,turnId) as {quiet:string}|null;
  return row?.quiet?.trim()||null;
}
export function turnThreadActions(sessionId:number,turnId:number,ownInputId:string|null):{mixedThreads:boolean;answeredByPost:boolean} {
  const own=ownInputId?inboxThreadRoot(sessionId,ownInputId):null;
  const named=new Set<string>();
  // A turn id names one session's turn; a later router handoff moves its requests' custody.
  for(const row of db.query('SELECT COALESCE(thread_root_input_id,source_input_id) AS root FROM session_communication_requests WHERE source_turn_id=?').all(turnId) as {root:string|null}[])
    if(row.root)named.add(inboxThreadRoot(sessionId,row.root)??row.root);
  for(const row of db.query("SELECT COALESCE(thread_root_input_id,source_input_id) AS root FROM session_peer_requests WHERE source_turn_id=? AND json_extract(payload_json,'$.responseMode') IS NOT 'context'").all(turnId) as {root:string|null}[])
    if(row.root)named.add(inboxThreadRoot(sessionId,row.root)??row.root);
  let answeredByPost=false;
  for(const row of db.query("SELECT event_id,input_id FROM session_owner_events WHERE session_id=? AND turn_id=? AND kind='post'").all(sessionId,turnId) as {event_id:string;input_id:string|null}[]){
    const root=inboxThreadRoot(sessionId,row.event_id)??row.input_id;
    if(root){named.add(root);if(root===own)answeredByPost=true;}
  }
  return {mixedThreads:[...named].some(root=>root!==own),answeredByPost};
}
export const turnMixesThreads=(sessionId:number,turnId:number,ownInputId:string|null)=>turnThreadActions(sessionId,turnId,ownInputId).mixedThreads;
/**
 * The thread an Inbox turn owes its answer to when another agent opened it — a worker's
 * return or an agent's request filed in a thread — or null when Tejas opened it or the
 * session has no threads. His own message is answered by the turn's closing text, which the
 * thread shows; an agent's is not: that closing text is the router talking about him, and a
 * thread never shows it. So the answer to a return has to be a post, or it is nowhere.
 * On 2026-09-24 a worker's result was answered only in closing text and he found nothing for
 * two hours: "either none of the protocols that we have built is working, or you've been
 * bushing me."
 */
const NO_REPLY_SERVICE_PREFIXES = [
  'thread-upkeep:', 'unfiled-wake:', 'request-reminder:', 'question-reminder:',
  'question-todo-done:', 'direct-todo-done:', 'question-returned:', 'handoff-notice:',
  'background-job:', 'update-wait:', 'area-theme:',
] as const;

/** Retained notices predate the explicit mark; prove their contract from owner identity,
 * never from their words. Follow only the exact original of an owner-made handoff copy. */
function serviceNoticeNeedsNoThreadReply(opening:AcceptedSessionInput):boolean {
  const seen=new Set<string>();
  let input:AcceptedSessionInput|null=opening;
  while(input?.origin==='service'&&!seen.has(input.id)){
    seen.add(input.id);
    const payload=JSON.parse(input.payload_json);
    if(payload.alreadyPostedInThread===true||payload.threadReplyNotRequired===true
      ||NO_REPLY_SERVICE_PREFIXES.some(prefix=>input!.id.startsWith(prefix)))return true;
    if(input.id.startsWith('return:')){
      const eventId=input.id.slice('return:'.length);
      for(const table of ['session_communication_events','session_peer_events']){
        const event=db.query(`SELECT kind FROM ${table} WHERE event_id=? AND request_id=?`).get(eventId,input.request_id) as {kind:string}|null;
        if(event?.kind==='overdue')return true;
      }
    }
    input=input.scope.startsWith('handoff:')&&input.id.startsWith('handoff-input:')
      ?getAcceptedSessionInput(input.action_id):null;
  }
  return false;
}
export function threadOwedByTurn(session:SessionRow,openingInputId:string|null):string|null {
  if(!openingInputId||!sessionMetadata(session).inbox)return null;
  const opening=getAcceptedSessionInput(openingInputId);
  if(!opening||opening.origin==='human')return null;
  if(serviceNoticeNeedsNoThreadReply(opening))return null;
  return inboxThreadRoot(session.id,openingInputId);
}
export function turnPostedInto(sessionId:number,turnId:number,root:string):boolean {
  return !!db.query("SELECT 1 FROM session_owner_events WHERE session_id=? AND turn_id=? AND kind='post' AND input_id=? LIMIT 1")
    .get(sessionId,turnId,topicRouteAnchor(db,sessionId,root)??root);
}
/** Record the result's display decision from the one thread resolver. This event is retained
 * with the result, so later reads and rebuilt projections cannot make a different choice. */
export function markResultAnsweredByPost(result:{sessionId:number;turnId:number;inputId:string}):boolean {
  const session=db.query('SELECT * FROM sessions WHERE id=?').get(result.sessionId) as SessionRow|null;
  if(!session||!sessionMetadata(session).inbox)return false;
  const root=inboxThreadRoot(result.sessionId,result.inputId);
  if(!root||!turnPostedInto(result.sessionId,result.turnId,root))return false;
  const eventId=postedResultMarkerId(result.turnId);
  if(!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(eventId))
    recordSessionEvent({eventId,sessionId:result.sessionId,inputId:result.inputId,turnId:result.turnId,
      kind:'result_posted',payload:{root}});
  return true;
}
/** Older results predate the marker. Walk the existing turn-kind index once, then retain a
 * completion event. Interrupted batches replay safely through stable marker IDs. */
export async function backfillResultAnsweredByPost(stopped:()=>boolean):Promise<number> {
  const completionId='result:posted:backfill:v1';
  if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(completionId))return 0;
  const head=(db.query('SELECT COALESCE(MAX(id),0) AS n FROM turns').get() as {n:number}).n;
  let after=0,marked=0;
  while(!stopped()){
    const rows=db.query(`SELECT DISTINCT posted.turn_id AS turnId
      FROM session_owner_events posted INDEXED BY session_owner_events_turn_kind
      WHERE posted.turn_id>? AND posted.turn_id<=? AND posted.kind='post'
      ORDER BY posted.turn_id LIMIT 25`).all(after,head) as {turnId:number}[];
    if(!rows.length)break;
    db.transaction(()=>{
      for(const row of rows){
        if(stopped())break;
        const result=db.query("SELECT session_id AS sessionId,turn_id AS turnId,input_id AS inputId FROM session_owner_events WHERE turn_id=? AND kind='result' ORDER BY sequence DESC LIMIT 1")
          .get(row.turnId) as {sessionId:number;turnId:number;inputId:string}|null;
        if(result&&markResultAnsweredByPost(result))marked++;
      }
    }).immediate();
    after=rows.at(-1)!.turnId;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  if(!stopped()){
    const inbox=db.query("SELECT id FROM sessions WHERE json_extract(native_metadata_json,'$.inbox')=1 ORDER BY id LIMIT 1")
      .get() as {id:number}|null;
    if(inbox)recordSessionEvent({eventId:completionId,sessionId:inbox.id,kind:'result_posted_backfill_complete',payload:{upToTurnId:head}});
  }
  return marked;
}
/**
 * A finished turn that owed a thread its answer and never posted has its closing text
 * relayed there by the owner, as the router's reply, so the answer reaches the thread rather
 * than vanishing. An explicit routing-only `done` is already visible on the source
 * message and must not be relayed. Returns the thread relayed into, or null.
 */
export function relayUnpostedAnswer(result:{sessionId:number;turnId:number;inputId:string;text:string;attachments?:string[]}):string|null {
  const session=db.query('SELECT * FROM sessions WHERE id=?').get(result.sessionId) as SessionRow|null;
  if(!session)return null;
  // A deliberate routing-only `done` has already put its answer on the source
  // message's handoff. The relay runs before result outcome recording, so check
  // the action declaration and retained result rather than the derived outcome.
  if(db.query(`SELECT 1 FROM session_owner_events event
      JOIN session_inputs input ON input.id=event.input_id
      WHERE event.session_id=? AND event.turn_id=? AND (${routedTurnResultSql}) LIMIT 1`)
    .get(result.sessionId,result.turnId))return null;
  const root=threadOwedByTurn(session,result.inputId);
  if(!root||!result.text.trim()||turnPostedInto(result.sessionId,result.turnId,root))return null;
  const eventId=`post:relay:${result.turnId}`;
  if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(eventId))return root;
  recordSessionEvent({eventId,sessionId:result.sessionId,inputId:root,turnId:result.turnId,kind:'post',
    payload:{text:result.text,replyToMessage:{kind:'message',sessionId:`concierge:${result.sessionId}`,messageId:result.inputId},
      postedBy:'owner-relay',relayed:true,...(result.attachments?.length?{attachments:result.attachments}:{})}});
  return root;
}
/**
 * His reply inside a thread, going straight to the agent working on it: his message stays in the
 * thread as an accepted entry with no router turn behind it, its receipt waits on that agent and
 * names it, and the Timeline says where it went. The request that carries his words is opened by
 * the communication layer (`forwardReply`), never here.
 */
export function recordForwardedThreadReply(inbox:SessionRow,input:AcceptedSessionInput,target:{sessionId:string;local:number|null;peer:{peer:string;address:string}|null;title:string|null;topicId:string;root:string;messageThreadRootId?:string;messageThreadRequestId?:string}) {
  const payload=JSON.parse(input.payload_json);
  const to={sessionId:target.sessionId,title:target.title};
  recordSessionEvent({eventId:`forwarded:${input.id}`,sessionId:inbox.id,inputId:input.id,kind:'accepted',payload:{origin:input.origin,text:payload.text??'',forwardedTo:to}});
  // The exact destination is a durable forwarding intent. A peer may accept the request
  // before our request row is recorded, so recovery must use the same identity and address.
  db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify({state:'waiting',forwardedTo:to,forwardTarget:target}),input.id);
  recordSessionEvent({eventId:`topic-forward:${input.id}`,sessionId:inbox.id,inputId:input.id,kind:'topic',
    payload:{change:'forwarded',topicId:target.topicId,by:{kind:'human'},to,inputId:input.id}});
}
/**
 * His forwarded thread reply says what the agent is doing with it, read from the request that
 * carries it: delivered and waiting behind the agent's current work, held (sign-in, usage, a
 * sleeping Mac), or being worked on. It used to say "waiting" from the moment he sent it until the
 * agent's final answer, which thnkr.ing drew as "Queued" while the agent was visibly working on
 * it (2026-10-09, his report from the thread "Inbox list: missing requests…"). The final answer
 * still settles it through `postForwardedThreadAnswer`, and a settled receipt is never reopened.
 * Called on every execution change, so it writes only when the receipt actually changes.
 */
export function followForwardedReply(inboxInputId:string,to:{sessionId:string;requestId:string;title?:string|null},progress:{working:boolean;hold:{code:string;message:string;clearsAt:string|null;automaticRetry:boolean}|null}) {
  const row=db.query('SELECT receipt_json FROM session_inputs WHERE id=?').get(inboxInputId) as {receipt_json:string|null}|null;
  const saved=row?.receipt_json?JSON.parse(row.receipt_json):null;
  // An older hold update was posted as a stalled answer and incorrectly made the human reply
  // uncertain. Reopen only when that exact text came from a retained hold event for this request.
  const mistakenHold=saved?.state==='uncertain'&&saved.error?.code==='FORWARDED_REPLY_STALLED'&&!!db.query(`
    SELECT 1 FROM (
      SELECT payload_json FROM session_communication_events WHERE request_id=?
      UNION ALL SELECT payload_json FROM session_peer_events WHERE request_id=?
    ) WHERE json_extract(payload_json,'$.held') IS NOT NULL AND json_extract(payload_json,'$.text')=? LIMIT 1`)
    .get(to.requestId,to.requestId,saved.error.message);
  if(!saved?.forwardedTo||!['waiting','queued','running'].includes(saved.state)&&!mistakenHold)return;
  const title=to.title??saved.forwardedTo.title??null;
  const agent=title?`“${title}”`:'The agent';
  const working=progress.working&&!progress.hold;
  const receipt=JSON.stringify({state:working?'running':'queued',forwardedTo:{sessionId:to.sessionId,title,requestId:to.requestId},
    statusDetail:progress.hold??(working
      ?{code:'FORWARDED_WORKING',message:`${agent} is working on this.`,clearsAt:null,automaticRetry:true}
      :{code:'FORWARDED_DELIVERED',message:`${agent} has this and reads it once it finishes what it is doing now.`,clearsAt:null,automaticRetry:true})});
  if(receipt===row!.receipt_json)return;
  db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(receipt,inboxInputId);
  log('info','inbox_reply_progress',{input_id:inboxInputId,request_id:to.requestId,stage:working?'working':progress.hold?progress.hold.code:'delivered'});
}
/** What the agent reads with his forwarded thread reply, on this server or on his Mac alike. */
export function forwardedReplyFraming(requestId:string,text:string,origin:'human'|'agent'='human',topicId?:string,inputId?:string,messageThreadRootId?:string,messageThreadRequestId?:string) {
  const author=origin==='human'?"a reply Tejas wrote":"a marked agent test reply";
  const reader=origin==='human'?"him":"the test agent";
  const tracking=origin==='human'&&topicId&&inputId?` If he asks a specific question, declare it before answering with sessions topics questions ${topicId}: one kind "asked" entry in his words, sources ["${inputId}"], and owner.dispatchRequestId "${requestId}".`:'';
  const nested=messageThreadRootId?` This is a reply under your exact agent message ${messageThreadRootId}${messageThreadRequestId?` from request ${messageThreadRequestId}`:''}; your sessions reply stays inside that message's reply thread. Add --also-main-thread only when the same answer should also appear in the thread's main conversation.`:'';
  // The judgment comes first and both answers are explicit, so passing a message on is as easy as
  // answering it; the owner refuses an answer that does not say it is this session's work.
  const fit=`First decide whether this message is about your own work in this thread. It reached you only because you work here; that does not make it yours. If it is not (a bug or question about Concierge, thnkr.ing or the system itself, or any other subject), do not answer it or act on it: pass it to the Inbox router, which routes it to whoever owns it, with sessions reply ${requestId} --to-inbox -- "<one line: what it is about and why it is not your work>". That one reply posts a line in the thread, settles the request and hands ${reader==='him'?'his':'the'} exact message to the router. If it is about your work, answer it, and say so on that answer with --mine "<what of your work here it is about>"; an answer without --mine or --to-inbox is refused.`;
  return `Session request ${requestId}: ${author} inside the thnkr.ing Inbox thread you are working on. Requested effect: work within that thread's request.${nested} ${fit} Answer the question now, even while other work continues: within three minutes use sessions reply ${requestId} --partial --answers-question --mine "<what of your work it is about>" -- "<answer>". That posts your answer in the thread without closing the work. A progress-only partial does not settle this prompt-answer obligation. While work continues, state only what you already know reliably and what you are still checking. Do not use --notify on a partial. If you cannot know the answer yet, say exactly what is unknown and when ${reader} will hear more; the owner will still mark the question overdue until it receives an answer. Once you have answered, close the request with a final reply carrying disposition, summary and checked/not-checked facts but no repeated body. Those closing facts appear under your existing answer. A final body is posted as new words. If an earlier prompt reply only described what you were still checking, include the finished answer in the final reply. Any notification belongs with that final. Write for ${reader} (TL;DR first, product language).${tracking} If the reply settles a question you asked in that thread, record it (sessions topics question settle). ${REQUEST_PROTOCOL_POINTER}\n\n${text}`;
}
/**
 * An agent's answer, posted into the thread it was asked from as that agent's words the moment it
 * arrives (a stall as a service post). Two roads lead here: an answer to a reply he wrote in a
 * thread (`hisInputId`, whose receipt a final settles), and an answer to a request the Inbox router
 * sent for a thread (Tejas, 2026-10-07: "if you're only routing the request, and the agent responds
 * back and I get notified from the agent's response, you're not the one who's receiving the
 * responses"). Server and Mac agents take this one road [decision: mac-sessions-have-parity];
 * nothing here wakes the router. A bodyless final refers to this request's earlier prompt-answer
 * post by request identity. Its closing facts are an append-only event projected beneath that post.
 */
export function postForwardedThreadAnswer(answer:{inboxSessionId:number;eventId:string;requestId:string;root:string;inboxInputId:string;respondingSessionId:string;text:string;attachments:string[];stalled:boolean;final:boolean;answersQuestion?:boolean;notify?:boolean;workDisposition:string|null;closingLine?:string|null;answerGroup?:string|null;answerSource?:{inputId:string;runId:string}|null;noticeGroup?:string|null;hisInputId?:string|null;quiet?:string|null;messageThreadRootId?:string|null;alsoMainThread?:boolean}):string|null {
  const text=answer.text.trim();
  const postId=`post:forward:${answer.eventId}`;
  const answersQuestion=!answer.stalled&&(answer.final||answer.answersQuestion===true);
  let carriedBy:string|null=null;
  db.transaction(()=>{
    if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(postId)){carriedBy=postId;}
    else if(answer.final&&!text&&!answer.attachments.length&&!answer.stalled) {
      const earlier=db.query(`SELECT event_id FROM (
          SELECT event_id,sequence FROM session_owner_events WHERE session_id=? AND kind='post'
            AND json_extract(payload_json,'$.requestId')=? AND json_extract(payload_json,'$.replyKind')='partial'
            AND json_extract(payload_json,'$.answersQuestion')=1
          UNION ALL
          SELECT json_extract(payload_json,'$.postId') AS event_id,sequence FROM session_owner_events
            WHERE session_id=? AND kind='answer_carry' AND json_extract(payload_json,'$.requestId')=?
            AND json_extract(payload_json,'$.answersQuestion')=1
        ) ORDER BY sequence DESC LIMIT 1`)
        .get(answer.inboxSessionId,answer.requestId,answer.inboxSessionId,answer.requestId) as {event_id:string}|null;
      if(!earlier)throw new Error('A bodyless final has no prompt answer post for this request.');
      carriedBy=earlier.event_id;
    } else if(answer.final&&!answer.stalled&&answer.answerGroup&&(text||answer.attachments.length)) {
      const topic=db.query('SELECT topic_id FROM inbox_topic_roots WHERE root_input_id=?').get(answer.root) as {topic_id:string}|null;
      const grouped=db.query(`SELECT post.event_id FROM session_owner_events post
        LEFT JOIN inbox_topic_roots roots ON roots.root_input_id=coalesce(json_extract(post.payload_json,'$.threadRoot'),post.input_id)
        LEFT JOIN session_owner_events original ON original.event_id=json_extract(post.payload_json,'$.answerGroup')
          AND original.session_id=post.session_id AND original.kind='post'
        WHERE post.session_id=? AND post.kind='post' AND ((? IS NOT NULL AND roots.topic_id=?) OR coalesce(json_extract(post.payload_json,'$.threadRoot'),post.input_id)=?)
          AND NOT EXISTS (SELECT 1 FROM session_owner_events collapsed WHERE ${activePostCollapseSql('collapsed','post.event_id')})
          AND json_extract(post.payload_json,'$.replyKind')='final'
          AND json_extract(post.payload_json,'$.postedBySession')=?
          AND coalesce(json_extract(post.payload_json,'$.messageThreadRootId'),'')=?
          AND (json_extract(post.payload_json,'$.answerGroup')=?
            OR (json_extract(original.payload_json,'$.answerGroup')=?
              AND json_extract(original.payload_json,'$.postedBySession')=?
              AND post.event_id='post:forward:shared:' || substr(original.event_id,length('post:forward:')+1) || ':' || roots.topic_id))
        ORDER BY post.sequence LIMIT 1`)
        .get(answer.inboxSessionId,topic?.topic_id??null,topic?.topic_id??null,answer.root,answer.respondingSessionId,
          answer.messageThreadRootId??'',answer.answerGroup,answer.answerGroup,answer.respondingSessionId) as {event_id:string}|null;
      if(grouped)carriedBy=grouped.event_id;
      else if(text||answer.attachments.length){
        recordSessionEvent({eventId:postId,sessionId:answer.inboxSessionId,inputId:answer.root,kind:'post',
          payload:{text,replyToMessage:{kind:'message',sessionId:`concierge:${answer.inboxSessionId}`,messageId:answer.inboxInputId},requestId:answer.requestId,
            ...(answer.messageThreadRootId?{messageThreadRootId:answer.messageThreadRootId}:{}),
            ...(answer.answerGroup?{answerGroup:answer.answerGroup}:{}),
            ...(answer.answerSource?{answerSource:answer.answerSource}:{}),
            replyKind:'final',answersQuestion:true,workDisposition:answer.workDisposition,
            ...(answer.workDisposition==='completed'&&answer.quiet?{quiet:answer.quiet}:{}),postedBy:'owner-forward',postedBySession:answer.respondingSessionId,
            ...(answer.attachments.length?{attachments:answer.attachments}:{})}});
        carriedBy=postId;
      }
    } else if(text||answer.attachments.length) {
        recordSessionEvent({eventId:postId,sessionId:answer.inboxSessionId,inputId:answer.root,kind:'post',
          payload:{text,replyToMessage:{kind:'message',sessionId:`concierge:${answer.inboxSessionId}`,messageId:answer.inboxInputId},requestId:answer.requestId,
            ...(answer.messageThreadRootId?{messageThreadRootId:answer.messageThreadRootId}:{}),
            ...(answer.answerSource?{answerSource:answer.answerSource}:{}),
            ...(answer.noticeGroup?{noticeGroup:answer.noticeGroup}:{}),
            replyKind:answer.final?'final':'partial',...(answersQuestion?{answersQuestion:true}:{}),...(answer.final&&answer.notify?{requestedNotification:true}:{}),...(answer.final&&answer.workDisposition?{workDisposition:answer.workDisposition}:{}),
            ...(answer.final&&answer.workDisposition==='completed'&&answer.quiet?{quiet:answer.quiet}:{}),
            ...(answer.stalled?{postedBy:'service',postedBySession:answer.respondingSessionId}:{postedBy:'owner-forward',postedBySession:answer.respondingSessionId}),...(answer.attachments.length?{attachments:answer.attachments}:{})}});
        carriedBy=postId;
        if(!answer.final&&carriedBy&&!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`post:carry:${answer.eventId}`))
          recordSessionEvent({eventId:`post:carry:${answer.eventId}`,sessionId:answer.inboxSessionId,inputId:answer.root,kind:'answer_carry',
            payload:{postId:carriedBy,requestId:answer.requestId,answersQuestion}});
    }
    if(answer.final&&carriedBy&&answer.closingLine&&!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`post:closure:${answer.eventId}`))
      recordSessionEvent({eventId:`post:closure:${answer.eventId}`,sessionId:answer.inboxSessionId,inputId:answer.root,
        kind:'answer_closure',payload:{postId:carriedBy,requestId:answer.requestId,closingLine:answer.closingLine}});
    if(answer.messageThreadRootId&&answer.alsoMainThread&&carriedBy&&(text||answer.attachments.length)){
      const mainPostId=`${carriedBy}:main`;
      if(!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(mainPostId))
        recordSessionEvent({eventId:mainPostId,sessionId:answer.inboxSessionId,inputId:answer.root,kind:'post',payload:{text,
          replyToMessage:{kind:'message',sessionId:`concierge:${answer.inboxSessionId}`,messageId:answer.root},requestId:answer.requestId,
          ...(answer.final&&answer.workDisposition?{workDisposition:answer.workDisposition}:{}),postedBy:'owner-forward',postedBySession:answer.respondingSessionId,
          sharedFromMessageThreadRootId:answer.messageThreadRootId,...(answer.attachments.length?{attachments:answer.attachments}:{})}});
    }
    if(answer.hisInputId&&(answer.final||answer.stalled)) {
      const to={sessionId:answer.respondingSessionId,requestId:answer.requestId};
      db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify(answer.stalled
        ?{state:'uncertain',forwardedTo:to,error:{code:'FORWARDED_REPLY_STALLED',message:text||'The agent did not answer.'}}
        :{state:answer.workDisposition==='failed'?'failed':'completed',forwardedTo:to,...(answer.workDisposition==='failed'?{error:{code:'FORWARDED_REPLY_FAILED',message:text}}:{})}),answer.hisInputId);
    }
  })();
  log('info','inbox_reply_answer_posted',{request_id:answer.requestId,thread:answer.root,responding_session_id:answer.respondingSessionId,stalled:answer.stalled,final:answer.final,
    routed:!answer.hisInputId,post:carriedBy});
  return carriedBy;
}
/** One Inbox message by the id its history page gives it, or null when the Inbox has no such message. */
export function inboxMessageById(sessionId:number,messageId:string) {
  const row=inboxRowByMessageId(sessionId,messageId);
  return row?inboxMessage(row):null;
}
/**
 * The Inbox session's own conversation leaves out his thread replies that went straight to a
 * working agent, and the automatic carrier requests that delivered them. The router never
 * received either; listing them in its conversation made it look as if every reply in every
 * thread was delivered to the router (Tejas, 2026-11-05: "Why are you receiving every single
 * message on every single thread? ... You should only be invoked if I actually tag you").
 * The threads still show both through their own projection, which reads the shared rows.
 */
const notForwardedPastRouterSql=` AND NOT (event.kind='accepted' AND EXISTS (SELECT 1 FROM session_owner_events forwarded
      WHERE forwarded.event_id='forwarded:' || event.input_id))
    AND NOT (event.kind='request' AND EXISTS (
      SELECT 1 FROM session_communication_requests carrier WHERE carrier.request_id=json_extract(event.payload_json,'$.requestId')
        AND json_extract(carrier.payload_json,'$.forwardedReply') IS NOT NULL
      UNION ALL SELECT 1 FROM session_peer_requests carrier WHERE carrier.request_id=json_extract(event.payload_json,'$.requestId')
        AND json_extract(carrier.payload_json,'$.forwardedReply') IS NOT NULL))`;
export function inboxHistory(session:SessionRow,cursor:string|null,limit:number,activity=false) {
  if(!sessionMetadata(session).inbox)return null;
  const before=inboxHistoryBoundary(cursor);
  const rows=db.query(`${activity?inboxActivityRows(false):inboxRows}${notForwardedPastRouterSql} AND (? IS NULL OR event.sequence<?) ORDER BY event.sequence DESC LIMIT ?`).all(before,before,limit+1) as any[];
  const page=rows.slice(0,limit);
  return {messages:page.slice().reverse().map(inboxMessage),nextCursor:rows.length>limit?String(page.at(-1).sequence):null};
}
/**
 * Every Inbox message added or closed after `after`, oldest first. A closure event projects
 * the existing answer message with its new closing line under the same message identity.
 * Returns null when more than `limit` arrived: a client that far behind gains nothing
 * over one latest-page read, which is the bounded primitive for that case.
 */
export function inboxHistoryAfter(session:SessionRow,after:number,limit:number,activity=false) {
  if(!sessionMetadata(session).inbox)return null;
  const rows=db.query(`${activity?inboxActivityRows(true):inboxDeltaRows}${notForwardedPastRouterSql} AND event.sequence>? ORDER BY event.sequence LIMIT ?`).all(after,limit+1) as any[];
  if(rows.length>limit)return null;
  const projected=rows.map(row=>{
    if(row.kind==='receipt')return inboxMessageById(row.session_id,`context:${row.input_id}`);
    if(row.kind!=='answer_closure')return inboxMessage(row);
    const postId=JSON.parse(row.payload_json).postId;
    const post=db.query(`${inboxRows} AND event.event_id=?`).get(postId) as any;
    if(!post)throw new Error('The answer closure refers to a missing post.');
    return inboxMessage(post);
  });
  return [...new Map(projected.filter((message):message is NonNullable<typeof message>=>message!==null)
    .map(message=>[message.id,message])).values()];
}

const MAC_ROUTING_INSTRUCTION = `Website and verification browsers run on the always-on server first. An emailed approval or text code for a server sign-in stays with that server browser. If a website truly fails there, a Mac request may use --machine-need browser-fallback:specific reason with --server-attempt-url and --server-attempt-failure naming the observed failed attempt; the Mac then provides an isolated headless browser without asking Tejas. Other Mac needs are ios-native, mac-app, mac-file, mac-screen, messages or human-mac. Ordinary agent work never drives his signed-in Chrome or takes desktop focus. A Concierge provider sign-in repair uses the designated renewal worker and the existing Mac tool guard. sessions open is only for Tejas's current direct request to open a link for him.`;

export const INBOX_INSTRUCTIONS = `This is Tejas's native Thinkering Inbox and routing workspace. Incoming captures are already retained with original source and attachment custody. Their owner-generated identity determines author and authority. Use the captureId provided by the owner for note saving and forwarding original diagnostics.
${MAC_ROUTING_INSTRUCTION}
An agent issue report already arrives with a thread and an open request. Dispatch work from its capture root, link it to that existing request, and settle the request only when the issue's actual outcome is known. Do not create a second request for the same report.
Interpret the human's intended action, not only keywords. “Take a note” saves an editable Thinkering note with sessions note; work follows the session that owns its surface when one exact owner can be established, otherwise it starts a named native session through sessions ask; “ask ChatGPT” selects ChatGPT explicitly. Ordinary clear requests work without magic prefixes. Ideas and quoted build proposals are not authorization to build. When intent or target is ambiguous, ask a concise clarification before effects, while keeping the capture intact. Explain useful interpretation; do not reduce collaboration to a keyword classifier. For each specific question he asks, declare one kind "asked" item with sessions topics questions in its thread, using his exact source message and the dispatched request ID. Declare it when routing, before the answer arrives. Give separate questions separate work requests, even when one capture contains several, so each answer belongs to its own item. A question in a capture with other work is still its own item; an agent's question to him remains kind "decision". The Questions view reads the linked partial and final replies from the owner's retained messages.
Read the Description and requested scope before routing a bug report. Full diagnostics and images stay in attached custody; inspect relevant detail on demand. This router runs Claude Opus with 1M context from the slack-inbox project. A live or recently completed session that built the thing the capture concerns owns its follow-up work; continue it at its exact address so adjacent changes to one surface compose under one owner. Use sessions search/context and judge title, project, source, dialogue and send capability. Mere topical similarity and consultation-only evidence do not establish ownership; clarify an ambiguous target instead of guessing. Start a fresh coding session with --provider auto; the owner mixes Claude and Codex from current allowance readings when no session owns the work or the surface is genuinely different. For a bounded task with a fully stated deliverable that fits one focused session without live steering, --small-task also admits Google. Do not mark unknown-cause diagnosis, a change to an established product rule, or a production repair as small; the October 17 manifesto repair was marked small and sent to Gemini Flash, then removed its publish-number gate. Preserve explicit human session/provider/model/effort choices and scoped test exceptions. Use sessions agents to find continuing agent roles and sessions ask --role <role> to send them work. Use sessions projects to select the actual destination folder for product work: Concierge code belongs to slack-concierge, Thinkering code belongs to thinkering. Decide the machine yourself from the capture; never ask which machine. New work runs here, on the always-on server; the Mac is a laptop that sleeps. A session goes on the mac peer instance for its Messages app, Xcode or the Simulator, a file or app only there, a screenshot, his explicit Mac request, or a website whose browser attempt failed on the server with the site and observed failure recorded; drafting and sending email, writing messages, and anything that merely could run there stay here. Project folders differ across machines; check the chosen machine's registered projects and request sharing when one is missing. sessions ask --peer mac --machine-need "<kind>:<specific reason>" --provider auto --project <folder> --session-name <title> starts the session there (the owner refuses it without the reason) and its answer returns here like any other request. sessions search covers both instances from the transcript archive first, so a live session that owns the work is continued at its discovered address wherever it runs, and a Mac session is still found and addressable while the Mac is offline: the ask is queued and delivered when it wakes — say so in your reply instead of failing. D0BMWUJ3RD5 is the retired DM workspace, never a fallback for missing projects. If the exact project is absent or unclear, ask; do not borrow this Inbox cwd or another project's cwd. Search returns canonical sessions and exact addresses, not a new Slack channel. Honor Stop/archive and source policy, and never recreate Slack channels or route through deprecated Slack posts.
Capture imports have no automatic execution. Existing report assignments and uncertain effects are historical evidence, not permission to resend them. Route only the work Tejas authorizes, with one stable action and exact attachments. Route each request to its named thread. Workers reply through sessions reply; the owner posts their answers and notices directly into that thread without waking you. Use --return-to-requester only when you need an answer to act on yourself; otherwise read the thread when needed. Workers check their work live on the real system before reporting it done (the owner requires it); ask for no unit tests, sandboxes, review cycles or model experiments unless the particular human request authorizes them.`;
