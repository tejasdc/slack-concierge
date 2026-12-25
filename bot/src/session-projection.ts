import {createHash} from 'node:crypto';
import {closeSync,existsSync,fsyncSync,openSync,readFileSync,renameSync,rmSync,writeSync} from 'node:fs';
import {join} from 'node:path';
import {db,getSessionById,observeTurnFacts} from './state';
import {nativeRunId,recordSessionEvent,recordSessionInputAttention,retainSlackInput,sessionMetadata,updateSessionMetadata} from './session-inputs';
import type {SessionOwner} from './session-owner';
import {recordUnsaidTurnOutcome} from './session-turn-outcome';
import {errorFields,log} from './log';
import {clearFocusForEndedRun} from './session-topics';
import type {ProviderHistoryMessage} from './provider-history';

type PendingProgressEvent={eventId:string;sessionId:number;inputId:string|null;turnId:number;kind:'message';payload:{message:ProviderHistoryMessage};versionKey:string;content:string;bytes:number};
const pendingProgressEvents:PendingProgressEvent[]=[];
const pendingVersions=new Map<string,Set<string>>();
const maxPendingProgressBytes=4*1024*1024;
const maxPendingProgressEvents=512;
let pendingProgressBytes=0;
let progressFlushTimer:ReturnType<typeof setTimeout>|null=null;
let progressBatchCommits=0,progressBatchEvents=0;
setInterval(()=>{
  if(!progressBatchEvents)return;
  log('info','session_progress_batch_rate',{interval_ms:60_000,commits:progressBatchCommits,events:progressBatchEvents});
  progressBatchCommits=0;progressBatchEvents=0;
},60_000).unref();

// Failed flush attempts since the queue was last saved. A failed batch stays queued and is retried;
// every attempt and its eventual outcome is logged with the batch's exact event identities.
let progressFlushFailures=0;
// The queue's events also sit in the spill file restored at startup until a flush saves them.
let progressSpillRestored=false;
let progressExitHookInstalled=false;

/** Exact identity of the queued batch for logs: which events, which turns, how many. */
function progressBatchIdentity(events:readonly PendingProgressEvent[]=pendingProgressEvents) {
  return {
    events:events.length,
    first_event_id:events[0]?.eventId??null,
    last_event_id:events.at(-1)?.eventId??null,
    turn_ids:[...new Set(events.map(event=>event.turnId))],
  };
}

export function flushPendingProviderProgressEvents(){
  if(progressFlushTimer){clearTimeout(progressFlushTimer);progressFlushTimer=null;}
  if(!pendingProgressEvents.length)return;
  const rootCommit=!db.inTransaction;
  try {
    // Immediate, because each recorded event reads before it writes. A deferred transaction takes
    // its read snapshot first; when another connection commits in between, SQLite refuses the
    // write at once as "database is locked" without waiting the busy timeout. That refused the
    // progress batch at 08:12:21Z on 2026-11-13, eleven seconds after a restart. Reserving the
    // writer up front waits instead. Inside an enclosing transaction this is a savepoint.
    db.transaction(()=>{
      for(const {versionKey:_versionKey,content:_content,bytes:_bytes,...event} of pendingProgressEvents)
        recordSessionEvent(event);
    }).immediate();
  } catch(error) {
    progressFlushFailures++;
    log('error','session_progress_batch_flush_failed',{
      ...progressBatchIdentity(),attempt:progressFlushFailures,will_retry:true,...errorFields(error),
    });
    scheduleProgressFlush();
    throw error;
  }
  if(progressFlushFailures)
    log('info','session_progress_batch_recovered',{...progressBatchIdentity(),failed_attempts:progressFlushFailures});
  progressFlushFailures=0;
  if(rootCommit)progressBatchCommits++;
  progressBatchEvents+=pendingProgressEvents.length;
  pendingProgressEvents.length=0;
  pendingProgressBytes=0;
  pendingVersions.clear();
  if(progressSpillRestored)clearProgressSpill();
}

function scheduleProgressFlush(){
  if(progressFlushTimer)return;
  progressFlushTimer=setTimeout(()=>{
    progressFlushTimer=null;
    // The flush itself logs the failed batch and schedules the next attempt.
    try {flushPendingProviderProgressEvents();} catch {}
  },1_000);
  progressFlushTimer.unref();
}

function progressSpillPath() {
  const stateDir=process.env.CONCIERGE_STATE_DIR;
  return stateDir?join(stateDir,'pending-progress-events.json'):null;
}

function clearProgressSpill() {
  progressSpillRestored=false;
  const path=progressSpillPath();
  try {if(path)rmSync(path,{force:true});}
  catch(error){log('error','session_progress_spill_clear_failed',{...errorFields(error)});}
}

/**
 * Called as the owner process exits, on every path. Queued progress is accepted provider output
 * that has not reached the ledger yet; it gets one more save, and if the ledger still refuses,
 * it is written to a spill file beside the ledger that the next owner restores before projecting.
 * Only when both fail is the batch dropped, and the log names its events.
 */
export function saveOrSpillProviderProgressEventsAtExit() {
  if(!pendingProgressEvents.length)return;
  try {flushPendingProviderProgressEvents();return;} catch {}
  const path=progressSpillPath();
  try {
    if(!path)throw new Error('CONCIERGE_STATE_DIR is not set.');
    const temporary=`${path}.${process.pid}.tmp`;
    const fd=openSync(temporary,'w',0o600);
    try {writeSync(fd,JSON.stringify({version:1,events:pendingProgressEvents}));fsyncSync(fd);}
    finally {closeSync(fd);}
    renameSync(temporary,path);
    log('warn','session_progress_batch_spilled',{...progressBatchIdentity(),path});
  } catch(error) {
    log('error','session_progress_batch_dropped',{
      ...progressBatchIdentity(),event_ids:pendingProgressEvents.map(event=>event.eventId),...errorFields(error),
    });
  }
}

/** Restores a spilled batch into the queue; the next successful flush saves it and removes the file. */
function restoreSpilledProviderProgressEvents() {
  const path=progressSpillPath();
  if(!path||!existsSync(path))return;
  let spilled:PendingProgressEvent[];
  try {spilled=(JSON.parse(readFileSync(path,'utf8')) as {events:PendingProgressEvent[]}).events;}
  catch(error){log('error','session_progress_spill_unreadable',{path,...errorFields(error)});return;}
  // Events are records, not effects: an already-saved identity is skipped, never replayed.
  const missing=spilled.filter(event=>!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(event.eventId));
  for(const event of missing) {
    pendingProgressEvents.push(event);
    const versions=pendingVersions.get(event.versionKey)??new Set<string>();
    versions.add(event.content);
    pendingVersions.set(event.versionKey,versions);
    pendingProgressBytes+=event.bytes;
  }
  progressSpillRestored=true;
  log('info','session_progress_batch_restored',{...progressBatchIdentity(missing),already_saved:spilled.length-missing.length,path});
  if(!pendingProgressEvents.length){clearProgressSpill();return;}
  try {flushPendingProviderProgressEvents();} catch {}
}

export function projectSessionProviderMessage(turnId:number,message:ProviderHistoryMessage) {
  const turn=db.query('SELECT session_id,accepted_input_id,status,provider_turn_id FROM turns WHERE id=?').get(turnId) as any;
  if(!turn||turn.status!=='running')return;
  if(!message.id||message.turnId&&turn.provider_turn_id&&message.turnId!==turn.provider_turn_id)throw new Error('Provider message does not match the active native execution.');
  // Output produced after an acknowledged steering message belongs to that steered input,
  // not to the input that opened the turn. Resolving it as the message is recorded makes
  // "acknowledged so far" exact; retained timestamps are second-granularity and several
  // messages share one second, so this could never be decided afterwards. Only a proven
  // acknowledgement moves attribution — an ambiguous or failed send proves nothing about
  // what the provider received, and legacy steering without an accepted input falls back.
  const steered=db.query(`SELECT accepted_input_id FROM turn_steering_messages
    WHERE turn_id=? AND status='sent' AND accepted_input_id IS NOT NULL ORDER BY id DESC LIMIT 1`).get(turnId) as {accepted_input_id:string}|null;
  const payload={message},digest=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  // Recorded once, when first seen: an adopted run replays its earlier output, and attribution may
  // have moved since (a follow-up acknowledged in between), which must not rewrite or refuse it.
  if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`message:${turnId}:${digest}`))return;
  // The same holds when only the run's own labels differ: an adopting run can know the model or
  // effort differently from the run that first saw the message, and treating that as a new
  // version re-recorded every message of a long turn at each restart (2,726 writes in one
  // 12.5 s freeze, 2026-10-12) and could put an older provider state back on top.
  const recorded=messageContent(message);
  for(const {payload_json} of db.query(`SELECT payload_json FROM session_owner_events
    WHERE turn_id=? AND kind='message' AND json_extract(payload_json,'$.message.id')=?`).all(turnId,message.id) as {payload_json:string}[])
    if(messageContent(JSON.parse(payload_json).message)===recorded)return;
  const event={eventId:`message:${turnId}:${digest}`,sessionId:turn.session_id,inputId:steered?.accepted_input_id??turn.accepted_input_id,turnId,kind:'message' as const,payload};
  // Tool updates and commentary can wait one second; accepted input, final answers, and
  // lifecycle records continue through their immediate durability boundary.
  if(message.role==='tool'||message.role==='assistant'&&message.phase==='commentary'){
    const versionKey=`${turnId}:${message.id}`;
    if(pendingVersions.get(versionKey)?.has(recorded))return;
    const bytes=Buffer.byteLength(JSON.stringify(event));
    if(pendingProgressEvents.length>=maxPendingProgressEvents||pendingProgressBytes+bytes>maxPendingProgressBytes)
      flushPendingProviderProgressEvents();
    if(bytes<=maxPendingProgressBytes){
      pendingProgressEvents.push({...event,versionKey,content:recorded,bytes});
      const versions=pendingVersions.get(versionKey)??new Set<string>();
      versions.add(recorded);
      pendingVersions.set(versionKey,versions);
      pendingProgressBytes+=bytes;
      scheduleProgressFlush();
      return;
    }
  }
  try {flushPendingProviderProgressEvents();}
  catch(error){log('error','session_progress_before_immediate_message_failed',{...errorFields(error)});}
  recordSessionEvent(event);
}

/** What the provider said, without the labels the observing run attaches. */
function messageContent(message:ProviderHistoryMessage) {
  const {model:_model,modelSource:_modelSource,reasoningEffort:_effort,reasoningEffortSource:_effortSource,...content}=message as any;
  return JSON.stringify(Object.keys(content).sort().map(key=>[key,content[key]]));
}

/** Projects existing turn facts; it neither admits input nor executes work. */
export function installSessionProjection(owner:SessionOwner) {
  // Only the projecting owner holds a progress queue, so only it saves or spills one at exit.
  restoreSpilledProviderProgressEvents();
  if(!progressExitHookInstalled){
    progressExitHookInstalled=true;
    process.on('exit',saveOrSpillProviderProgressEventsAtExit);
  }
  // The bound and unbound populations cannot overlap. Drive the first from failed native
  // turns and the second from failed/uncertain pre-turn receipts, using their partial indexes.
  // The continuation exclusion and exact attempt marker still govern whether attention is owed.
  for(const input of db.query(`SELECT input.id FROM turns turn INDEXED BY turns_attention_recovery
    CROSS JOIN session_inputs input INDEXED BY session_inputs_turn ON input.turn_id=turn.id
    WHERE turn.turn_kind='native' AND turn.status IN ('error','parked','interrupted','delivery_parked')
      AND input.steering_id IS NULL AND input.kind IN ('create','input','consultation','fork')
      AND NOT EXISTS(SELECT 1 FROM session_inputs continuation WHERE continuation.id='turn-continuation:' || turn.id)
      AND NOT EXISTS(SELECT 1 FROM session_owner_events event WHERE event.event_id='attention:' || input.id || ':' || COALESCE(turn.dispatch_attempt,0))
    UNION ALL
    SELECT input.id FROM session_inputs input INDEXED BY session_inputs_attention_unbound
    WHERE input.turn_id IS NULL AND input.steering_id IS NULL AND input.kind IN ('create','input','consultation','fork')
      AND json_extract(input.receipt_json,'$.state') IN ('failed','uncertain')
      AND NOT EXISTS(SELECT 1 FROM session_owner_events event WHERE event.event_id='attention:' || input.id || ':0')`).all() as {id:string}[])recordSessionInputAttention(input.id);
  return observeTurnFacts((turnId,kind)=>{
    const turn=db.query('SELECT * FROM turns WHERE id=?').get(turnId) as any;
    if(!turn)return;
    if(turn.turn_kind==='native') {
      if(kind==='terminal'&&turn.accepted_input_id&&['error','parked','interrupted','delivery_parked'].includes(turn.status)
        && !db.query('SELECT 1 FROM session_inputs WHERE id=?').get(`turn-continuation:${turnId}`))recordSessionInputAttention(turn.accepted_input_id);
      if(kind==='terminal'&&['done','error','cancelled','interrupted','parked','delivery_parked'].includes(turn.status)) {
        // Recording the unsaid outcome runs inside the transaction that finishes the turn. It must
        // never undo that finish: on 2026-10-16 a constraint failure here rolled back a delivered
        // turn's completion three times and left it stuck in delivering.
        try {recordUnsaidTurnOutcome(turn);}
        catch(error){log('error','turn_unsaid_outcome_record_failed',{...errorFields(error),turn_id:turn.id,session_id:turn.session_id});}
        // A run that ended, errored or was stopped is not working on a topic any more. No
        // badge waits for the agent to remember cleanup, and no timer is needed.
        clearFocusForEndedRun(turn);
      }
      return;
    }
    const session=getSessionById(turn.session_id)!;
    if(!session.slack_channel_id)return;
    for(const claim of db.query(`SELECT slack_user_msg_ts FROM slack_user_input_claims INDEXED BY slack_input_turn_claims
      WHERE turn_id=? AND kind IN ('turn','steering') ORDER BY slack_user_msg_ts`).all(turnId) as {slack_user_msg_ts:string}[]) {
      const input=retainSlackInput(session.slack_channel_id,claim.slack_user_msg_ts);
      const existing=db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`accepted:${input.id}`);
      if(!existing)recordSessionEvent({eventId:`accepted:${input.id}`,sessionId:session.id,inputId:input.id,turnId,kind:'accepted',payload:{origin:input.origin,text:JSON.parse(input.payload_json).text}});
    }
    const inputId=(db.query('SELECT accepted_input_id FROM turns WHERE id=?').get(turnId) as any).accepted_input_id;
    const run=owner.run(nativeRunId(turnId)),payload={run};
    const digest=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    recordSessionEvent({eventId:`run:${turnId}:${digest}`,sessionId:session.id,inputId,turnId,kind:'run',payload});
    if(kind==='terminal') {
      const eventId=`legacy-result:${turnId}`;
      if(!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(eventId)) {
        recordSessionEvent({eventId,sessionId:session.id,inputId,turnId,kind:'result',payload:{runId:run.id,text:turn.agent_text,state:run.state}});
        updateSessionMetadata(session.id,{generation:(sessionMetadata(getSessionById(session.id)!).generation??0)+1});
      }
    }
  });
}
