import {db} from './state';
import {inboxThreadRoot} from './session-inbox';
import {recordSessionEvent} from './session-inputs';
import {inboxRequestRoot} from './inbox-request-root';

// The old session promises are inert. This promise belongs to the exact human input.
export function armThreadNotification(input:{id:string;sessionId:number;kind:string;origin:string;payload:any;mark:'result'|'scheduled'|null}) {
  if(input.mark!=='result'||input.origin!=='human'||!['input','create','inbox-capture'].includes(input.kind))return;
  if(!db.query("SELECT 1 FROM sessions WHERE id=? AND json_extract(native_metadata_json,'$.inbox')=1").get(input.sessionId))return;
  const capture=input.payload?.capture;
  if(capture?.importOnly&&(capture?.source?.metadata?.quoted?.kind!=='human'||capture?.source?.metadata?.intent!=='action'))return;
  db.query('INSERT OR IGNORE INTO inbox_thread_notifications(input_id,inbox_session_id) VALUES(?,?)').run(input.id,input.sessionId);
}

function topic(sessionId:number,root:string):string|null {
  const row=db.query(`SELECT roots.topic_id FROM inbox_topic_roots roots
    JOIN inbox_topics topics ON topics.topic_id=roots.topic_id
    WHERE roots.root_input_id=? AND topics.session_id=?`).get(root,sessionId) as {topic_id:string}|null;
  return row?.topic_id??null;
}

function agentMessage(sessionId:number,root:string,messageId:string):{text:string;sequence:number;payload:any}|null {
  const row=db.query(`SELECT event.kind,event.payload_json,event.sequence,turn.agent_text FROM session_owner_events event
    LEFT JOIN turns turn ON turn.id=event.turn_id
    WHERE event.event_id=? AND event.session_id=? AND coalesce(json_extract(event.payload_json,'$.threadRoot'),event.input_id)=? AND event.kind IN ('post','result')`)
    .get(messageId,sessionId,root) as {kind:string;payload_json:string;sequence:number;agent_text:string|null}|null;
  if(!row)return null;
  const payload=JSON.parse(row.payload_json);
  if(row.kind==='post'&&payload.postedBy==='service')return null;
  const text=String(payload.text??row.agent_text??'').trim();
  return text?{text,sequence:row.sequence,payload}:null;
}

export function messageAlreadyNotified(sessionId:number,messageId:string):boolean {
  return !!db.query(`SELECT 1 FROM session_owner_events WHERE session_id=? AND kind='needs_you'
    AND json_extract(payload_json,'$.postId')=?
    AND (json_extract(payload_json,'$.requestedNotification')=1 OR json_extract(payload_json,'$.blockingNotification')=1) LIMIT 1`)
    .get(sessionId,messageId);
}

/**
 * One agent turn rings him at most once per thread. On 2026-11-12 the Inbox agent filed an
 * approval question and, eight seconds later in the same turn, posted the same choice in plain
 * words with --notify: two rings, one decision ("I literally got 2 different notifications").
 * The first push of the turn stands; later ones from that turn stay in the thread unrung.
 */
export function threadRangThisRun(sessionId:number,root:string,runId:string|null|undefined):boolean {
  if(!runId)return false;
  return !!db.query(`SELECT 1 FROM session_owner_events WHERE input_id=? AND session_id=? AND kind='needs_you'
    AND json_extract(payload_json,'$.runId')=?
    AND (json_extract(payload_json,'$.requestedNotification')=1 OR json_extract(payload_json,'$.blockingNotification')=1) LIMIT 1`)
    .get(root,sessionId,runId);
}

export function hasPendingThreadNotification(sessionId:number,root:string):boolean {
  const current=topic(sessionId,root);
  if(!current)return false;
  const pending=db.query("SELECT input_id FROM inbox_thread_notifications WHERE inbox_session_id=? AND consumed_by_message_id IS NULL")
    .all(sessionId) as {input_id:string}[];
  return pending.some(row=>{
    if(db.query('SELECT 1 FROM session_input_author_corrections WHERE input_id=?').get(row.input_id))return false;
    const askingRoot=inboxThreadRoot(sessionId,row.input_id);
    return !!askingRoot&&topic(sessionId,askingRoot)===current;
  });
}

type Dispatch = {
  request_id:string; source_input_id:string; source_turn_id:number|null; outcome:string|null;
  payload_json:string; action_id:string; created_at_ms:number; lane:'local'|'peer';
};
type Boundary = {eventId:string;sequence:number};
type OutcomePost = Boundary&{postId:string;root:string;runId:string|null;createdAtMs:number;requestId:string;notify:boolean};
type SettlingReply = Pick<OutcomePost,'eventId'|'postId'|'root'>&{requestId:string};
const dispatchColumns = 'request_id,source_input_id,source_turn_id,outcome,payload_json,action_id,created_at_ms';

function dispatchById(id:string):Dispatch|null {
  return db.query(`SELECT ${dispatchColumns},'local' AS lane FROM session_communication_requests WHERE request_id=?
    UNION ALL SELECT ${dispatchColumns},'peer' AS lane FROM session_peer_requests WHERE request_id=?`).get(id,id) as Dispatch|null;
}

function pendingInputs(sessionId:number,topicId:string):string[] {
  const rows=db.query(`SELECT input_id FROM inbox_thread_notifications arm
    WHERE inbox_session_id=? AND consumed_by_message_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM session_input_author_corrections WHERE input_id=arm.input_id)
    ORDER BY created_at,input_id`).all(sessionId) as {input_id:string}[];
  return rows.map(row=>row.input_id).filter(inputId=>{
    const root=inboxThreadRoot(sessionId,inputId);
    return !!root&&topic(sessionId,root)===topicId;
  });
}

/** Match by exact source, the dispatch's named source message, or durable Inbox obligation. */
function dispatchesForInput(sessionId:number,topicId:string,inputId:string) {
  const rows=db.query(`SELECT ${dispatchColumns},'local' AS lane FROM session_communication_requests
      WHERE source_session_id=? AND (source_input_id=? OR thread_root_input_id=?) AND thread_root_input_id IS NOT NULL
    UNION ALL SELECT ${dispatchColumns},'peer' AS lane FROM session_peer_requests
      WHERE source_session_id=? AND (source_input_id=? OR thread_root_input_id=?) AND thread_root_input_id IS NOT NULL`)
    .all(sessionId,inputId,inputId,sessionId,inputId,inputId) as Dispatch[];
  const direct=new Set(rows.filter(row=>{
    const operation=db.query("SELECT payload_json FROM session_owner_events WHERE event_id=? AND kind='request'")
      .get(`request:${row.request_id}`) as {payload_json:string}|null;
    const named=operation?JSON.parse(operation.payload_json).threadSourceMessageId:null;
    return named ? named===inputId : row.source_input_id===inputId;
  }).map(row=>row.request_id));
  const linked=db.query('SELECT request_id,state,disposition,sources_json,dispatches_json,reopened_at FROM inbox_requests WHERE topic_id=?')
    .all(topicId) as {request_id:string;state:string;disposition:string|null;sources_json:string;dispatches_json:string;reopened_at:string|null}[];
  const parents=linked.map(row=>({...row,ids:(JSON.parse(row.dispatches_json) as {requestId:string}[]).map(item=>item.requestId)}))
    .filter(row=>JSON.parse(row.sources_json).some((source:{inputId:string})=>source.inputId===inputId)
      ||row.ids.some(id=>direct.has(id)));
  const ids=new Set([...direct,...parents.flatMap(row=>row.ids)]);
  const work=[...ids].flatMap(id=>{
    const row=rows.find(item=>item.request_id===id)??dispatchById(id);
    if(!row)return [null];
    const payload=JSON.parse(row.payload_json);
    return row.action_id.startsWith('follow:')||payload.follower||payload.responseMode==='context'?[]:[row];
  });
  return {work,parents};
}

/** A post cannot stand in for the final of the request that authorizes it. */
export function postNeedsSettledReply(sessionId:number,topicId:string,sourceInputId:string,target:string,sourceRequestId:string|null) {
  if(sourceRequestId){
    const binding=db.query(`SELECT thread_root_input_id FROM session_communication_requests WHERE request_id=?
      UNION ALL SELECT thread_root_input_id FROM session_peer_requests WHERE request_id=?`)
      .get(sourceRequestId,sourceRequestId) as {thread_root_input_id:string|null}|null;
    const root=inboxRequestRoot(db,sourceRequestId,binding?.thread_root_input_id??null);
    if(root&&topic(sessionId,root)===topicId)return true;
  }
  return [sourceInputId,target].some(inputId=>{
    const {work,parents}=dispatchesForInput(sessionId,topicId,inputId);
    return work.length>0||parents.some(parent=>parent.state==='open');
  });
}

function humanDispatchInputs(sessionId:number,topicId:string,requestId:string):string[] {
  const dispatch=dispatchById(requestId);
  if(!dispatch)return [];
  const operation=db.query("SELECT payload_json FROM session_owner_events WHERE event_id=? AND kind='request'")
    .get(`request:${requestId}`) as {payload_json:string}|null;
  const payload=JSON.parse(dispatch.payload_json);
  const named=operation?JSON.parse(operation.payload_json).threadSourceMessageId:null;
  const parents=db.query(`SELECT sources_json FROM inbox_requests parent WHERE topic_id=?
    AND EXISTS (SELECT 1 FROM json_each(parent.dispatches_json) dispatch WHERE json_extract(dispatch.value,'$.requestId')=?)`)
    .all(topicId,requestId) as {sources_json:string}[];
  const inputs=[named??payload.forwardedReply?.inboxInputId??dispatch.source_input_id,
    ...parents.flatMap(parent=>(JSON.parse(parent.sources_json) as {inputId:string}[]).map(source=>source.inputId))];
  return [...new Set<string>(inputs)].filter(inputId=>{
    if(typeof inputId!=='string'||!db.query(`SELECT 1 FROM session_inputs input WHERE id=? AND origin='human'
      AND NOT EXISTS (SELECT 1 FROM session_input_author_corrections WHERE input_id=input.id)`).get(inputId))return false;
    const root=inboxThreadRoot(sessionId,inputId);
    return !!root&&topic(sessionId,root)===topicId
      &&dispatchesForInput(sessionId,topicId,inputId).work.some(item=>item?.request_id===requestId);
  });
}

function routingBoundary(sessionId:number,inputId:string,work:Dispatch[]):Boundary|null {
  const seal=db.query(`SELECT outcome.event_id AS eventId,outcome.sequence FROM session_owner_events seal
    JOIN session_owner_events outcome ON outcome.event_id=json_extract(seal.payload_json,'$.outcomeEventId')
    WHERE seal.event_id=? AND seal.session_id=? AND seal.kind='notification_routing_sealed'
    AND outcome.session_id=seal.session_id AND outcome.kind='turn_outcome'`).get(`notification-routing:${inputId}`,sessionId) as Boundary|null;
  if(seal)return seal;
  const forward=work.find(dispatch=>dispatch.source_input_id===inputId&&
    JSON.parse(dispatch.payload_json).forwardedReply?.inboxInputId===inputId);
  if(forward)return db.query(`SELECT event_id AS eventId,sequence FROM session_owner_events
    WHERE event_id=? AND session_id=? AND kind='request'`).get(`request:${forward.request_id}`,sessionId) as Boundary|null;
  const turns=work.map(dispatch=>dispatch.source_turn_id).filter(turn=>turn!==null);
  const root=inboxThreadRoot(sessionId,inputId);
  if(!root||!turns.length)return null;
  // Old declarations use the conversation root. Reconstruct the exact input from the
  // retained declaration action or the input the provider's final turn actually answered.
  return db.query(`SELECT outcome.event_id AS eventId,outcome.sequence FROM session_owner_events outcome
    JOIN turns turn ON turn.id=outcome.turn_id AND turn.session_id=outcome.session_id
    WHERE outcome.session_id=? AND outcome.kind='turn_outcome' AND outcome.input_id=?
    AND outcome.turn_id IN (SELECT value FROM json_each(?))
    AND json_extract(outcome.payload_json,'$.outcome') IN ('done','response','failed')
    AND json_type(outcome.payload_json,'$.settlesInputId') IS NULL
    AND (
      outcome.event_id GLOB 'turn_outcome:action:*' AND EXISTS (
        SELECT 1 FROM session_inputs action WHERE action.id=substr(outcome.event_id,length('turn_outcome:action:')+1)
        AND action.session_id=outcome.session_id AND action.source_input_id=? AND action.kind='action')
      OR outcome.event_id='turn_outcome:result:' || turn.id AND coalesce((
        SELECT steering.accepted_input_id FROM turn_steering_messages steering
        WHERE steering.turn_id=turn.id AND steering.status='sent' AND steering.accepted_input_id IS NOT NULL
        ORDER BY steering.id DESC LIMIT 1),turn.accepted_input_id)=?
    ) ORDER BY outcome.sequence DESC LIMIT 1`).get(sessionId,root,JSON.stringify(turns),inputId,inputId) as Boundary|null;
}

function postRoot(sessionId:number,postId:string):string|null {
  const post=db.query(`SELECT coalesce(json_extract(payload_json,'$.threadRoot'),input_id) AS root
    FROM session_owner_events WHERE event_id=? AND session_id=? AND kind='post'`).get(postId,sessionId) as {root:string|null}|null;
  return post?.root??null;
}

function filedOutcomePost(sessionId:number,topicId:string,requestId:string,eventId:string,current?:SettlingReply) {
  if(current?.eventId===eventId){
    const root=postRoot(sessionId,current.postId);
    if(root&&topic(sessionId,root)===topicId)return {postId:current.postId,root};
  }
  const primary=db.query(`SELECT json_extract(payload_json,'$.postId') AS postId FROM session_owner_events
    WHERE event_id=? AND session_id=? AND kind='answer_upkeep'`).get(`answer-upkeep:${eventId}`,sessionId) as {postId:string}|null;
  if(!primary?.postId)return null;
  const root=postRoot(sessionId,primary.postId);
  if(root&&topic(sessionId,root)===topicId)return {postId:primary.postId,root};

  // mirrorLinkedAnswer derives both the post and closure IDs from this exact final and topic.
  const mirrorId=`shared:${eventId}:${topicId}`;
  const closure=db.query(`SELECT json_extract(payload_json,'$.postId') AS postId FROM session_owner_events
    WHERE event_id=? AND session_id=? AND kind='answer_closure' AND json_extract(payload_json,'$.requestId')=?`)
    .get(`post:closure:${mirrorId}`,sessionId,requestId) as {postId:string}|null;
  const postId=closure?.postId??`post:forward:${mirrorId}`;
  const mirror=db.query(`SELECT coalesce(json_extract(payload_json,'$.threadRoot'),input_id) AS root
    FROM session_owner_events WHERE event_id=? AND session_id=? AND kind='post'
      AND json_extract(payload_json,'$.requestId')=? AND json_extract(payload_json,'$.answerGroup')=?`)
    .get(postId,sessionId,requestId,primary.postId) as {root:string|null}|null;
  return mirror?.root&&topic(sessionId,mirror.root)===topicId?{postId,root:mirror.root}:null;
}

function replyOutcome(sessionId:number,topicId:string,request:Dispatch,current?:SettlingReply):{terminal:boolean;post:OutcomePost|null;failed:boolean} {
  const table=request.lane==='local'?'session_communication_events':'session_peer_events';
  const event=db.query(`SELECT event_id,payload_json,created_at_ms FROM ${table} WHERE request_id=? AND kind='final'
    AND superseded_by_event_id IS NULL`).get(request.request_id) as {event_id:string;payload_json:string;created_at_ms:number}|null;
  if(!event)return {terminal:request.outcome==='canceled',post:null,failed:false};
  const payload=JSON.parse(event.payload_json);
  const failed=payload.workDisposition==='failed';
  const terminal=request.outcome!==null||current?.eventId===event.event_id;
  if(!terminal)return {terminal:false,post:null,failed};
  const informational=JSON.parse(request.payload_json).requestedEffect==='informational';
  const settled=payload.workDisposition==='completed'||failed||informational&&
    (request.outcome==='answered'||current?.eventId===event.event_id&&payload.final===true);
  if(!settled||payload.handBack||payload.stalled||!payload.source&&payload.outcome!=='answered')
    return {terminal,post:null,failed};
  const retained=db.query(`SELECT sequence FROM session_owner_events WHERE event_id=? AND session_id=? AND kind='response'
    AND json_extract(payload_json,'$.requestId')=?`).get(event.event_id,sessionId,request.request_id) as {sequence:number}|null;
  if(!retained)return {terminal,post:null,failed};
  const post=filedOutcomePost(sessionId,topicId,request.request_id,event.event_id,current);
  if(!post)return {terminal,post:null,failed};
  return {terminal,failed,post:{...post,eventId:event.event_id,requestId:request.request_id,runId:payload.source?.run_id??null,notify:!failed&&payload.notify===true,
    sequence:retained.sequence,createdAtMs:event.created_at_ms}};
}

function grantOutcomeNotification(sessionId:number,root:string,postId:string,inputId:string,settlementEventId:string,runId:string|null,outcomeEventId=settlementEventId) {
  const post=agentMessage(sessionId,root,postId);
  if(!post)return;
  const admission=db.query(`SELECT min(sequence) AS sequence FROM session_owner_events WHERE session_id=? AND input_id=?
    AND kind IN ('accepted','inbox_capture')`).get(sessionId,inputId) as {sequence:number|null};
  const settlement=db.query('SELECT sequence FROM session_owner_events WHERE event_id=? AND session_id=?')
    .get(settlementEventId,sessionId) as {sequence:number}|null;
  // The selected answer can predate routing closure and a repeat for the same pending work.
  if(admission.sequence===null||!settlement||admission.sequence>=settlement.sequence)return;
  if(!db.query(`UPDATE inbox_thread_notifications SET consumed_by_message_id=?,consumed_at=CURRENT_TIMESTAMP
    WHERE input_id=? AND inbox_session_id=? AND consumed_by_message_id IS NULL`).run(postId,inputId,sessionId).changes)return;
  emitRequestedNotification(sessionId,root,postId,post.text,runId,{notificationInputId:inputId,settlementEventId,outcomeEventId});
}

/** The final, forwarded post and promise consumption are inside the owner's transaction. */
function dispatchSettlement(sessionId:number,topicId:string,inputId:string,current?:SettlingReply,
  closure?:Boundary&{requestId:string}) {
  const {work,parents}=dispatchesForInput(sessionId,topicId,inputId);
  if(!work.length||!work.every((item):item is Dispatch=>item!==null))return;
  if(current&&!work.some(dispatch=>dispatch.request_id===current.requestId))return;
  if(closure&&!parents.some(parent=>parent.request_id===closure.requestId))return;
  const sealed=routingBoundary(sessionId,inputId,work);
  if(!sealed)return;
  const attempts=work.map(dispatch=>({dispatch,...replyOutcome(sessionId,topicId,dispatch,current)}));
  if(attempts.some(attempt=>!attempt.terminal))return;
  const latest=attempts.filter(attempt=>attempt.post).sort((a,b)=>a.post!.sequence-b.post!.sequence).at(-1);
  if(!latest?.post)return;
  const settledParents=parents.map(parent=>{
    const linked=attempts.filter(attempt=>parent.ids.includes(attempt.dispatch.request_id))
      .sort((a,b)=>a.dispatch.created_at_ms-b.dispatch.created_at_ms||a.dispatch.request_id.localeCompare(b.dispatch.request_id));
    const current=linked.at(-1);
    const reopenedAt=parent.reopened_at;
    const reopenedAtMs=reopenedAt?Date.parse(reopenedAt.includes('T')?reopenedAt:`${reopenedAt.replace(' ','T')}Z`):null;
    const currentResult=!!current?.post&&!current.failed&&
      (reopenedAtMs===null||current.post.createdAtMs>=reopenedAtMs);
    const closed=parent.state==='closed'&&parent.disposition==='completed';
    const needsRecovery=linked.some(attempt=>attempt.failed||!attempt.post);
    // Shared or unchecked success can remain open for verification. A failed
    // attempt requires the owner to close this exact obligation as completed.
    const boundary=closed&&needsRecovery?obligationClosure(sessionId,parent.request_id):null;
    return {linked,closed,boundary,settled:currentResult&&(!needsRecovery||!!boundary)};
  });
  if(settledParents.some(parent=>!parent.settled))return;
  if(attempts.some(attempt=>!attempt.post&&attempt.dispatch.outcome!=='canceled'
      && !settledParents.some(parent=>parent.closed&&parent.linked.includes(attempt))))return;
  const boundaries=settledParents.flatMap(parent=>parent.boundary?[parent.boundary]:[]);
  const boundary=[sealed,latest.post,...boundaries,...(closure?[closure]:[])].reduce((a,b)=>a.sequence>=b.sequence?a:b);
  return {post:latest.post,boundary};
}

function settleDispatchNotifications(sessionId:number,topicId:string,inputId:string,current?:SettlingReply,
  closure?:Boundary&{requestId:string}) {
  const settlement=dispatchSettlement(sessionId,topicId,inputId,current,closure);
  if(!settlement)return;
  const {root,postId,eventId,runId,requestId,notify}=settlement.post;
  grantOutcomeNotification(sessionId,root,postId,inputId,settlement.boundary.eventId,runId,eventId);
  const post=notify?agentMessage(sessionId,root,postId):null;
  if(post&&post.payload.replyKind==='final'&&!threadRangThisRun(sessionId,root,runId)
    &&eligibleExplicitFinalNotification(sessionId,{root,postId,eventId,requestId}))
    emitRequestedNotification(sessionId,root,postId,post.text,runId,{outcomeEventId:eventId,settlementEventId:settlement.boundary.eventId});
}

export function eligibleExplicitFinalNotification(sessionId:number,reply:SettlingReply):boolean {
  const topicId=topic(sessionId,reply.root),dispatch=dispatchById(reply.requestId);
  if(!topicId||!dispatch||!replyOutcome(sessionId,topicId,dispatch,reply).post?.notify)return false;
  return humanDispatchInputs(sessionId,topicId,reply.requestId).every(inputId=>
    dispatchSettlement(sessionId,topicId,inputId,reply)?.post.eventId===reply.eventId);
}

function obligationClosure(sessionId:number,requestId:string):Boundary|null {
  return db.query(`SELECT event_id AS eventId,sequence FROM session_owner_events
    WHERE session_id=? AND kind='topic_request' AND json_extract(payload_json,'$.change')='request_closed'
      AND json_extract(payload_json,'$.request.requestId')=? AND json_extract(payload_json,'$.request.disposition')='completed'
    ORDER BY sequence DESC LIMIT 1`).get(sessionId,requestId) as Boundary|null;
}

export function settleThreadObligationNotification(sessionId:number,topicId:string,requestId:string,eventId:string) {
  const event=db.query(`SELECT sequence FROM session_owner_events
    WHERE event_id=? AND session_id=? AND kind='topic_request' AND json_extract(payload_json,'$.change')='request_closed'
      AND json_extract(payload_json,'$.request.requestId')=? AND json_extract(payload_json,'$.request.disposition')='completed'`)
    .get(eventId,sessionId,requestId) as {sequence:number}|null;
  if(!event)return;
  db.transaction(()=>{
    const parent=db.query('SELECT sources_json FROM inbox_requests WHERE request_id=? AND topic_id=?')
      .get(requestId,topicId) as {sources_json:string}|null;
    const sources=parent?(JSON.parse(parent.sources_json) as {inputId:string}[]).map(source=>source.inputId):[];
    for(const inputId of new Set([...pendingInputs(sessionId,topicId),...sources.filter(inputId=>
      db.query("SELECT 1 FROM session_inputs WHERE id=? AND origin='human'").get(inputId))]))
      settleDispatchNotifications(sessionId,topicId,inputId,undefined,{eventId,requestId,sequence:event.sequence});
  })();
}

export function settleThreadReplyNotification(sessionId:number,reply:SettlingReply) {
  const topicId=topic(sessionId,reply.root);
  if(!topicId)return;
  db.transaction(()=>{
    for(const inputId of new Set([...pendingInputs(sessionId,topicId),...humanDispatchInputs(sessionId,topicId,reply.requestId)]))
      settleDispatchNotifications(sessionId,topicId,inputId,reply);
  })();
}

export function settleRouterNotification(sessionId:number,inputId:string,root:string,postId:string|null,eventId:string,runId:string|null) {
  const topicId=topic(sessionId,root);
  if(!topicId)return;
  db.transaction(()=>{
    const {work}=dispatchesForInput(sessionId,topicId,inputId);
    const pending=pendingInputs(sessionId,topicId).includes(inputId);
    const post=postId?agentMessage(sessionId,root,postId):null;
    const explicit=post?.payload.explicitOutcomeNotification===true
      &&post.payload.postSource?.inputId===inputId&&post.payload.postSource?.runId===runId;
    if(!work.length&&!pending&&!explicit)return;
    const routingEvent=`notification-routing:${inputId}`;
    if(!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(routingEvent))
      recordSessionEvent({eventId:routingEvent,sessionId,inputId,kind:'notification_routing_sealed',payload:{outcomeEventId:eventId}});
    if(work.length){
      settleDispatchNotifications(sessionId,topicId,inputId);
      return;
    }
    if(postId)grantOutcomeNotification(sessionId,root,postId,inputId,eventId,runId);
    if(postId&&post&&explicit&&!threadRangThisRun(sessionId,root,runId))
      emitRequestedNotification(sessionId,root,postId,post.text,runId,{outcomeEventId:eventId,settlementEventId:eventId});
  })();
}

/** Only an explicit reconciliation of the current checked final may pass an earlier turn ring. */
function checkedCompletionRecovery(sessionId:number,root:string,messageId:string,runId:string|null,eventId:string):boolean {
  const row=db.query(`SELECT event.request_id,event.payload_json,request.target_session_id,request.source_session_id,
      request.outcome,request.result_json
    FROM session_communication_events event JOIN session_communication_requests request ON request.request_id=event.request_id
    WHERE event.event_id=? AND event.kind='final' AND event.superseded_by_event_id IS NULL`).get(eventId) as
    {request_id:string;payload_json:string;target_session_id:number;source_session_id:number;outcome:string|null;result_json:string|null}|null;
  if(!row||row.source_session_id!==sessionId||row.outcome!=='answered'||!row.result_json)return false;
  const result=JSON.parse(row.result_json),payload=JSON.parse(row.payload_json);
  if(result.event_id!==eventId||payload.final!==true||payload.notify!==true||payload.workDisposition!=='completed'
    ||payload.responding_session_id!==`concierge:${row.target_session_id}`||!runId||payload.source?.run_id!==runId
    ||typeof payload.source?.input_id!=='string'||typeof payload.closingLine!=='string'
    ||!payload.closingLine.startsWith('Completed · Checked on the real system: ')
    ||!payload.closingLine.slice('Completed · Checked on the real system: '.length).trim())return false;
  const source=db.query(`SELECT input.session_id,turn.native_run_id FROM session_inputs input
    JOIN turns turn ON turn.id=input.turn_id AND turn.session_id=input.session_id WHERE input.id=?`)
    .get(payload.source.input_id) as {session_id:number;native_run_id:string|null}|null;
  if(!source||source.session_id!==row.target_session_id||source.native_run_id!==runId)return false;
  const closure=db.query(`SELECT coalesce(json_extract(payload_json,'$.threadRoot'),input_id) AS root,payload_json FROM session_owner_events
    WHERE event_id=? AND session_id=? AND kind='answer_closure'`).get(`post:closure:${eventId}`,sessionId) as {root:string|null;payload_json:string}|null;
  const details=closure?JSON.parse(closure.payload_json):null;
  if(!closure?.root||details?.postId!==messageId||details.requestId!==row.request_id
    ||details.closingLine!==payload.closingLine||!topic(sessionId,closure.root)
    ||topic(sessionId,closure.root)!==topic(sessionId,root))return false;
  const post=agentMessage(sessionId,root,messageId);
  if(!post||post.payload.postedBySession!==payload.responding_session_id)return false;
  let postSource=post.payload.answerSource;
  if(!postSource&&typeof post.payload.answerGroup==='string'){
    const original=db.query("SELECT event_id,payload_json FROM session_owner_events WHERE event_id=? AND session_id=? AND kind='post'")
      .get(post.payload.answerGroup,sessionId) as {event_id:string;payload_json:string}|null;
    const originalPayload=original?JSON.parse(original.payload_json):null;
    if(original?.event_id.startsWith('post:forward:')
      &&messageId===`post:forward:shared:${original.event_id.slice('post:forward:'.length)}:${topic(sessionId,root)}`
      &&originalPayload.postedBySession===payload.responding_session_id)postSource=originalPayload.answerSource;
  }
  return postSource?.inputId===payload.source.input_id&&postSource?.runId===runId;
}

function emitRequestedNotification(sessionId:number,root:string,messageId:string,text:string,runId:string|null,extra:object) {
  if(messageAlreadyNotified(sessionId,messageId))return;
  recordSessionEvent({eventId:`needs_you:requested:${messageId}`,sessionId,inputId:root,kind:'needs_you',
    payload:{outcome:'response',question:text.trim().slice(0,2000),inputId:root,postId:messageId,requestedNotification:true,
      ...(runId?{runId}:{}),...extra}});
}

/** An explicit agent notice is independent of the human's pending outcome request. */
export function notifyAgentPost(sessionId:number,root:string,messageId:string,text:string,force=true,runId:string|null=null,checkedCompletionEventId?:string):void {
  if(!text.trim())throw new Error('--notify requires words in the message being posted.');
  const post=agentMessage(sessionId,root,messageId);
  if(post?.text!==text.trim())throw new Error('--notify requires the exact words of an existing agent post.');
  db.transaction(()=>{
    const completionRecovery=checkedCompletionEventId!==undefined
      ? force&&checkedCompletionRecovery(sessionId,root,messageId,runId,checkedCompletionEventId) : false;
    if(checkedCompletionEventId!==undefined&&!completionRecovery)throw new Error('Notification recovery requires the exact accepted checked final and post custody.');
    if(post.payload.replyKind==='partial'&&!completionRecovery)return;
    if(!force||threadRangThisRun(sessionId,root,runId)&&!completionRecovery)return;
    emitRequestedNotification(sessionId,root,messageId,text,runId,completionRecovery?{completionReplyEventId:checkedCompletionEventId}:{});
  })();
}
