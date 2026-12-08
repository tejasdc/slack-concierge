import {db,executionChanged,getSessionById} from './state';
import {getAcceptedSessionInput,sessionMetadata,updateSessionMetadata,nativeRunId,recordSessionEvent} from './session-inputs';
import {inboxThreadRoot} from './session-inbox';
import {questionsDeclaredByRun,readsForTurn,waitingQuestionsFiledByRun,type ReadingText} from './session-topics';
import {log} from './log';
import {consumeThreadNotification,dispatchedFromInput,messageAlreadyNotified,notifyAgentPost,threadRangThisRun} from './thread-notifications';
import {sessionAuthor} from './session-message-author';
import type {TurnOutcomeMark} from './turn-outcome-marker';
import {hasOpenDirectChatGptOutcomeDuty,requireDirectChatGptOutcomeReady} from './chatgpt-obligations';

/**
 * Every turn says whether it needs Tejas through an outcome action. Older turns may
 * end their answer with an exact marker line (`turn-outcome-marker.ts`), and a final
 * hand-off reply's work disposition counts too. `needs_you` blocks work on his answer;
 * `response` is an answer he should read
 * (not every reply — the agent marks the ones that matter). Both raise attention. Needs attention comes only from these declarations, never from
 * reading the agent's text. See thinkering docs/plans/2026-09-18-turn-outcome.md.
 *
 * `finished_without_saying` is recorded by the owner, never declared: the turn ended
 * without an outcome action or marker. It is quiet — it neither raises nor clears
 * attention — so a missed declaration points at the provider path, not at him.
 */
export type DeclaredTurnOutcome='done'|'response'|'needs_you'|'failed';
export type TurnOutcome=DeclaredTurnOutcome|'finished_without_saying'|'withdrawn';
export type TurnOutcomeView={outcome:TurnOutcome;question:string|null;inputId:string;at:string};
export type WithdrawnNeed={needEventId:string;inputId:string;question:string;reason:string;at:string};
/** One open question to Tejas. Its generation is compared with his dismiss, exactly like unread. */
export type OpenNeed={inputId:string;outcome?:'needs_you'|'response';question:string;generation:number;at:string;runId:string;eventId:string;
  todoId?:string;
  /** A decision returned to this requester stays open until Tejas answers here. */
  requesterDecision?:boolean;
  /** A reading item's actual content: the messages its turn wrote into the thread, in full (`readsFor`). */
  reads?:ReadingText[]};

/**
 * The input a declaration belongs to. In the Inbox that is the request thread, never the
 * whole Inbox: a turn started by a reply inside a thread answers that thread's root.
 */
export function outcomeInputFor(sessionId:number,inputId:string):string {
  const session=getSessionById(sessionId);
  if(!session||!sessionMetadata(session).inbox)return inputId;
  const input=getAcceptedSessionInput(inputId);
  const replyTo=input?JSON.parse(input.payload_json).replyToMessage:null;
  return (typeof replyTo?.messageId==='string'&&inboxThreadRoot(sessionId,replyTo.messageId))||inboxThreadRoot(sessionId,inputId)||inputId;
}

export function turnDeclared(turnId:number):boolean {
  return !!db.query("SELECT 1 FROM session_owner_events WHERE turn_id=? AND kind='turn_outcome' LIMIT 1").get(turnId);
}

/**
 * Whether an outcome action already declared this input's outcome in this turn. The identity is
 * the turn and the input it answers, not the turn alone: a run that takes new work by steering
 * answers several inputs, and each settles its own. Keyed on the turn alone, a needs_you on the
 * first request refused the done for the steered work that replaced it, so the finished session
 * kept its obsolete question (concierge:9581, 2026-11-13).
 */
export function turnDeclaredByAction(turnId:number,sessionId:number,inputId:string):boolean {
  return !!db.query(`SELECT 1 FROM session_owner_events WHERE turn_id=? AND kind='turn_outcome'
    AND substr(event_id,1,20)='turn_outcome:action:' AND json_extract(payload_json,'$.inputId')=? LIMIT 1`)
    .get(turnId,outcomeInputFor(sessionId,inputId));
}

/** A worker's decision becomes the requester's own attention when its exact return is admitted. */
export function recordRequesterDecisionReturn(input:{sessionId:number;returnInputId:string;requestId:string;
  question:string;todoId?:string|null;agentName?:string|null;taskTitle?:string|null}) {
  const eventId=`needs_you:requester-return:${input.returnInputId}`;
  if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(eventId))return false;
  return db.transaction(()=>{
    const session=getSessionById(input.sessionId),accepted=getAcceptedSessionInput(input.returnInputId);
    if(!session||!accepted||accepted.session_id!==input.sessionId||accepted.origin!=='service'||accepted.request_id!==input.requestId)
      throw new Error('A decision return must belong to the exact requester and request.');
    const meta=sessionMetadata(session);
    if(meta.inbox)return false; // Its thread answer owns the notification.
    const question=input.question.trim().slice(0,2000);
    if(!question)throw new Error('A decision return needs the question for Tejas.');
    const generation=(meta.generation??0)+1,at=new Date().toISOString();
    const needs=[...(meta.needs??[]),{inputId:input.returnInputId,outcome:'needs_you' as const,question,generation,at,runId:'',eventId,requesterDecision:true,
      ...(input.todoId?{todoId:input.todoId}:{})}];
    recordSessionEvent({eventId,sessionId:input.sessionId,inputId:input.returnInputId,kind:'needs_you',payload:{outcome:'needs_you',question,
      inputId:input.returnInputId,generation,blockingNotification:true,requesterDecision:true,requestId:input.requestId,
      ...(input.todoId?{todoId:input.todoId}:{}),
      agentName:input.agentName??null,taskTitle:input.taskTitle??null,postId:input.returnInputId}});
    updateSessionMetadata(input.sessionId,{generation,needs});
    executionChanged();
    return true;
  })();
}

/**
 * Whether a turn is answering something Tejas himself sent to the Inbox: his capture, his reply
 * in a thread, his message. Such a turn may not end in silence on the router's judgement alone
 * (Tejas, 2026-09-25: "if you make a field mandatory … then you are forced to answer it. That's
 * a system … we are not relying on good intention"): `done` needs a stated reason he need not
 * read the answer, and a turn that ends without declaring is raised to `response` so he is told.
 */
export function answersHisOwnMessage(sessionId:number,inputId:string):boolean {
  const session=getSessionById(sessionId);
  if(!session||!sessionMetadata(session).inbox)return false;
  return getAcceptedSessionInput(inputId)?.origin==='human';
}
export const QUIET_REASON_REQUIRED='This turn answers a message Tejas sent himself, so it cannot end without telling him unless you say why he need not read the answer: sessions outcome done --quiet-because "<why he need not read this>" …, or declare response with what he should read (post it into the thread first).';

/**
 * Records one turn's outcome. `eventId` is the idempotency identity; a retried declaration
 * with the same identity changes nothing. Must run inside the caller's transaction when
 * the caller retains an operation for it.
 */
export function recordTurnOutcome(input:{eventId:string;sessionId:number;turnId:number;inputId:string;outcome:TurnOutcome;text:string|null;
  todoId?:string|null;
  /** An explicit declaration is refused when a `response` has nothing to read; a turn that has already ended is recorded `done` instead, with a log line. */
  refuseUnreadable?:boolean;
  /** Why he need not read this answer: required for `done` on a turn answering his own message, shown under the reply. */
  quiet?:string|null}) {
  if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(input.eventId))return false;
  return db.transaction(()=>{
  const session=getSessionById(input.sessionId);
  if(!session)throw new Error('Unknown session.');
  const meta=sessionMetadata(session),at=new Date().toISOString();
  const inputId=outcomeInputFor(input.sessionId,input.inputId);
  // In the Inbox a `response` is a promise that there is something to read in this thread: the
  // turn's post there, or its closing text. A response with nothing behind it became an item
  // that showed him a heading and a link to his own message (Tejas, 2026-09-24: "I literally
  // cannot read this"), so it is refused when declared, and a finished turn's is recorded done.
  let outcome=input.outcome;
  if(outcome==='done'||outcome==='response'||outcome==='failed')
    requireDirectChatGptOutcomeReady(input.sessionId,input.inputId);
  if(outcome==='response'&&meta.inbox&&!readsForTurn(input.sessionId,input.turnId,new Set([inputId])).length) {
    if(input.refuseUnreadable)throw new Error('response needs something to read: post the answer into this thread first (sessions post), then declare it.');
    log('warn','turn_response_without_reads',{session_id:input.sessionId,turn_id:input.turnId,input_id:inputId,event_id:input.eventId});
    outcome='done';
  }
  // Both ask him to look: needs_you blocks work on his answer; response is an answer he
  // should read. For a response, `question` holds what the agent wants him to look at.
  const asks=outcome==='needs_you'||outcome==='response';
  const question=asks?input.text?.trim().slice(0,2000)||null:null;
  if(asks&&!question)throw new Error(`${outcome} requires what Tejas should answer or read.`);
  const generation=asks?(meta.generation??0)+1:meta.generation??0;
  const runId=nativeRunId(input.turnId);
  const needs=(meta.needs??[]).filter(need=>{
    if(input.outcome==='finished_without_saying')return true;
    if(need.requesterDecision)return true;
    // A later declaration settles what this turn answered. Outside the Inbox the session
    // is one conversation, so any declared turn settles its earlier questions.
    return meta.inbox?need.inputId!==inputId:false;
  });
  // In the Inbox a question the run declared in its topic is the record; the marker adds no
  // second, unfiled copy. An entry the run did not declare stays unfiled, in no thread, until
  // the router files it (docs/plans/2026-09-23-attention-that-ends.md).
  const declared=!!question&&!!meta.inbox&&!!runId&&questionsDeclaredByRun(input.sessionId,runId);
  const returnedDecision=needs.some(need=>need.requesterDecision&&need.inputId===inputId);
  const opensNeed=!!question&&!declared&&!returnedDecision;
  if(opensNeed)needs.push({inputId,outcome:outcome as 'needs_you'|'response',question,generation,at,runId,eventId:input.eventId,
    ...(outcome==='needs_you'&&input.todoId?{todoId:input.todoId}:{})});
  const quiet=outcome==='done'?input.quiet?.trim().slice(0,2000)||null:null;
  const payload={outcome:outcome,question,summary:asks?null:input.text?.trim()||null,inputId,runId,generation,
    ...(outcome==='needs_you'&&input.todoId?{todoId:input.todoId}:{}),...(quiet?{quiet}:{})};
  // The thread an outcome answers is in its payload. The event's input column references
  // accepted inputs, and an Inbox thread root can be a message that is not one: a routed
  // topic's destination or a request's own entry. Writing such a root there failed the
  // foreign key, which refused the Inbox's outcome for a recovered held reply three times and
  // rolled back the delivered turn's completion (2026-10-16). The column carries the root only
  // when the root is an accepted input; readers join on the payload.
  const inputColumn=getAcceptedSessionInput(inputId)?inputId:null;
  db.query('INSERT INTO session_owner_events(event_id,session_id,input_id,turn_id,kind,payload_json) VALUES(?,?,?,?,?,?)')
    .run(input.eventId,input.sessionId,inputColumn,input.turnId,'turn_outcome',JSON.stringify(payload));
  if(quiet&&meta.inbox&&!dispatchedFromInput(input.inputId)){
    const answer=readsForTurn(input.sessionId,input.turnId,new Set([inputId])).at(-1);
    if(answer)notifyAgentPost(input.sessionId,inputId,answer.messageId,answer.text,false,runId);
  }
  if(question) {
    const answer=meta.inbox
      ?readsForTurn(input.sessionId,input.turnId,new Set([inputId])).at(-1):null;
    // A run that filed its question has already put it in a thread: the notice is that
    // question's, at that thread, and it rings at most once (waitingQuestionsFiledByRun).
    const filed=declared?waitingQuestionsFiledByRun(input.sessionId,input.turnId,runId!):[];
    const filedTarget=filed.at(-1)??null;
    const rang=threadRangThisRun(input.sessionId,inputId,runId)||filed.some(question=>question.notified);
    const notificationInputId=outcome==='response'&&answer&&!dispatchedFromInput(input.inputId)
      ?consumeThreadNotification(input.sessionId,inputId,answer.messageId,runId):null;
    const alreadyNotified=returnedDecision||!!answer&&messageAlreadyNotified(input.sessionId,answer.messageId)
      ||!notificationInputId&&!!runId&&!!db.query(`SELECT 1 FROM session_owner_events WHERE session_id=? AND json_extract(payload_json,'$.inputId')=? AND kind='needs_you'
        AND json_extract(payload_json,'$.blockingNotification')=1 AND json_extract(payload_json,'$.runId')=? LIMIT 1`).get(input.sessionId,inputId,runId)
      ||rang&&!notificationInputId;
    const author=sessionAuthor(`concierge:${input.sessionId}`);
    // The attention event is what a client lists: the question and the input (in the
    // Inbox, the thread) it opens.
    if(!alreadyNotified)db.query('INSERT INTO session_owner_events(event_id,session_id,input_id,turn_id,kind,payload_json) VALUES(?,?,?,?,?,?)')
      .run(`needs_you:${input.eventId}`,input.sessionId,filedTarget?(getAcceptedSessionInput(filedTarget.root)?filedTarget.root:null):inputColumn,input.turnId,'needs_you',JSON.stringify({outcome:outcome,
        question:notificationInputId?answer!.text.trim().slice(0,2000):question,inputId:filedTarget?.root??inputId,generation,runId,
        ...(filedTarget?{topicId:filedTarget.topicId,questionId:filedTarget.questionId,outcomeInputId:inputId}:{}),
        ...(outcome==='needs_you'&&input.todoId?{todoId:input.todoId}:{}),
        ...(author?.agentName?{agentName:author.agentName}:{}),...(author?.title?{taskTitle:author.title}:{}),
        ...(answer?{postId:answer.messageId}:{}),
        // The open question this notice is about, by its own identity. Outside the Inbox it has no
        // post, and the provider writes its closing prose seconds after this declaration, so a link
        // to "the answer at this time" landed on an earlier progress line (capture 767dc260).
        ...(opensNeed?{needEventId:input.eventId}:{}),
        ...(notificationInputId?{notificationInputId,requestedNotification:true}:{})}));
  }
  updateSessionMetadata(session.id,{...(question?{generation}:{}),needs,turnOutcome:{outcome:outcome,question,inputId,at,...(quiet?{quiet}:{})}});
  executionChanged();
  return true;
  })();
}

/**
 * The input a turn's final answer answers: the latest steering message the provider
 * acknowledged, else the input that opened the turn — the same attribution its output uses.
 */
function answeredInput(turnId:number,openingInputId:string):string {
  const steered=db.query(`SELECT accepted_input_id FROM turn_steering_messages
    WHERE turn_id=? AND status='sent' AND accepted_input_id IS NOT NULL ORDER BY id DESC LIMIT 1`).get(turnId) as {accepted_input_id:string}|null;
  return steered?.accepted_input_id??openingInputId;
}

/**
 * A delivered result declares its turn's outcome through the marker its answer ended
 * with only when no outcome action already declared it. ChatGPT is not given the marker,
 * so its answer is done. A consultation is information only and declares nothing.
 * A legacy marker supersedes a reply disposition in the same turn. A needs_you marker
 * without a question on its line keeps the answer itself as the question.
 */
export function recordResultTurnOutcome(result:{turnId:number;sessionId:number;inputId:string;text:string;turnOutcome?:TurnOutcomeMark}) {
  const session=getSessionById(result.sessionId);
  if(!session||sessionMetadata(session).interactionPolicy==='consultation-only')return;
  // Recording the outcome must never fail delivery of the answer it came with.
  const inputId=answeredInput(result.turnId,result.inputId);
  if(turnDeclaredByAction(result.turnId,session.id,inputId))return;
  const declared:{outcome:DeclaredTurnOutcome;question?:string;message:string}|undefined=session.provider_id==='chatgpt'?{outcome:'done',message:result.text}:result.turnOutcome;
  if(!declared)return;
  // A turn that answers his own message and ends `done` by marker, with no stated reason, is
  // raised to `response`: silence about his message needs the reason the action demands, and
  // a turn that has already ended cannot be refused, so it is told to him instead.
  const outcome=declared.outcome==='done'&&answersHisOwnMessage(session.id,inputId)?'response':declared.outcome;
  if(outcome!==declared.outcome)log('warn','turn_done_on_his_message_raised',{session_id:session.id,turn_id:result.turnId,input_id:inputId});
  if(['done','response','failed'].includes(outcome)&&hasOpenDirectChatGptOutcomeDuty(session.id,inputId)){
    // A result is already retained at this point. Its legacy marker cannot close the direct
    // task, but refusing the marker must not roll back the provider's answer delivery.
    log('warn','turn_outcome_held_for_chatgpt_answer',{session_id:session.id,turn_id:result.turnId,input_id:inputId});
    recordTurnOutcome({eventId:`turn_outcome:result:${result.turnId}`,sessionId:session.id,turnId:result.turnId,
      inputId,outcome:'finished_without_saying',text:null});
    return;
  }
  const text=(declared.question??declared.message).trim().slice(0,2000)||(['needs_you','response'].includes(outcome)?'See the latest answer.':'');
  recordTurnOutcome({eventId:`turn_outcome:result:${result.turnId}`,sessionId:session.id,turnId:result.turnId,
    inputId,outcome,text:text||null});
}

/**
 * A native turn that ended without declaring — no action or marker, a crash, or a stop — is
 * recorded as such. Never
 * inferred from text, and quiet: it neither raises nor clears attention.
 */
export function recordUnsaidTurnOutcome(turn:{id:number;session_id:number;accepted_input_id:string|null}) {
  if(!turn.accepted_input_id||turnDeclared(turn.id))return;
  const session=getSessionById(turn.session_id),input=getAcceptedSessionInput(turn.accepted_input_id);
  if(!session||!input||input.kind==='fork'||sessionMetadata(session).interactionPolicy==='consultation-only')return;
  recordTurnOutcome({eventId:`turn_outcome:unsaid:${turn.id}`,sessionId:session.id,turnId:turn.id,
    inputId:answeredInput(turn.id,turn.accepted_input_id),outcome:'finished_without_saying',text:null});
}

/** Tejas answered. Outside the Inbox any message of his answers the session; in the Inbox only the thread it replies in. */
export function clearNeedsForHumanInput(sessionId:number,payload:{replyToMessage?:{messageId?:unknown}}) {
  const session=getSessionById(sessionId);
  if(!session)return;
  const meta=sessionMetadata(session);
  if(!meta.needs?.length)return;
  const thread=meta.inbox?(typeof payload.replyToMessage?.messageId==='string'?inboxThreadRoot(sessionId,payload.replyToMessage.messageId):null):undefined;
  if(thread===null)return;
  const needs=thread===undefined?[]:meta.needs.filter(need=>need.inputId!==thread);
  if(needs.length!==meta.needs.length)updateSessionMetadata(sessionId,{needs});
}

/** The questions still waiting on Tejas, oldest first. Empty when nothing is open. */
export function openNeeds(meta:{needs?:OpenNeed[]}):OpenNeed[] {
  return [...(meta.needs??[])].sort((first,second)=>first.generation-second.generation);
}

export function needsAttention(meta:{needs?:OpenNeed[];dismissedGeneration?:number}):boolean {
  return (meta.needs??[]).some(need=>need.generation>(meta.dismissedGeneration??0));
}

/** Retire only the named, still-open decision. The declaration remains in the event log. */
export function withdrawOpenNeed(input:{sessionId:number;needEventId:string;reason:string;bySessionId?:number;eventId:string}) {
  const session=getSessionById(input.sessionId);
  if(!session)throw new Error('Unknown session.');
  const meta=sessionMetadata(session);
  const need=(meta.needs??[]).find(item=>item.eventId===input.needEventId);
  if(!need||need.outcome==='response')throw new Error('That needs_you question is no longer open. Refresh its exact attention identity.');
  const declaration=db.query(`SELECT 1 FROM session_owner_events WHERE event_id=? AND session_id=? AND (
    (kind='turn_outcome' AND json_extract(payload_json,'$.outcome')='needs_you') OR
    (kind='needs_you' AND json_extract(payload_json,'$.requesterDecision')=1 AND json_extract(payload_json,'$.inputId')=?))`)
    .get(need.eventId,input.sessionId,need.inputId);
  if(!declaration)throw new Error('Only an exact declared or returned needs_you can be withdrawn here.');
  const reason=input.reason.trim().slice(0,2000);
  if(!reason)throw new Error('Withdrawal requires a reason.');
  const at=new Date().toISOString();
  const withdrawn={needEventId:need.eventId,inputId:need.inputId,question:need.question.slice(0,240),reason,at};
  const turnOutcome=meta.turnOutcome?.inputId===need.inputId&&meta.turnOutcome.at===need.at
    ?{outcome:'withdrawn' as const,question:reason,inputId:need.inputId,at}
    :meta.turnOutcome;
  recordSessionEvent({eventId:input.eventId,sessionId:input.sessionId,
    inputId:getAcceptedSessionInput(need.inputId)?need.inputId:null,kind:'attention_withdrawn',
    payload:{needEventId:need.eventId,inputId:need.inputId,question:need.question,reason,
      ...(input.bySessionId?{bySessionId:`concierge:${input.bySessionId}`}:{by:'completed_todo'}),at}});
  updateSessionMetadata(session.id,{needs:(meta.needs??[]).filter(item=>item.eventId!==need.eventId),
    withdrawnNeeds:[...(meta.withdrawnNeeds??[]),withdrawn].slice(-8),...(turnOutcome?{turnOutcome}:{})});
  executionChanged();
  return {state:'withdrawn',sessionId:`concierge:${session.id}`,needEventId:need.eventId,reason,at};
}
