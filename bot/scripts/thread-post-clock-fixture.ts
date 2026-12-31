// Replays 2026-12-23: two followed threads went silent for hours. One was woken hourly by the quiet clock and answered
// every wake with a quiet progress reply; the other waited about a day behind its own watch without a word. Checks that
// a thread request is woken hourly until a post he can read lands in the thread, that the wake's turn cannot end without
// one, that a hold of thirty minutes gets exactly one wake per episode, and that neither wake rings his phone.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {REQUEST_STANDING_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch=mkdtempSync(join(tmpdir(),'concierge-thread-post-clock-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_WORKSPACE_ROOT=scratch;
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=REQUEST_STANDING_TEST_AUTHORIZATION;

const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput,markTurnSteeringMessageSending,markTurnSteeringMessageSent},
  {SessionOwner},{SessionCommunicationCoordinator},{nativeRunId,updateSessionMetadata,retainSessionInput,recordSessionEvent,attachSessionSteering},{topicsCommand},{requestStanding,requestThreadPostMs,HOLD_WAKE_MS,QUIET_WAKE_MS},{STILL_WAITING_AFTER_MS}]=await Promise.all([
  import('../src/state'),import('../src/session-owner'),import('../src/session-communication'),import('../src/session-inputs'),import('../src/session-topics'),import('../src/request-standing'),import('../src/request-liveness')]);

const errors:unknown[]=[];
let clock=Date.now();
const HOUR=QUIET_WAKE_MS,MINUTE=60_000;
const owner=new SessionOwner({available:()=>true,wake:()=>{},stop:async()=>false,steer:()=>false},scratch);
const communication=new SessionCommunicationCoordinator({owner,now:()=>clock,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
owner.communication=communication;

function run(){
  const claim=claimNextQueuedTurn('thread-post-clock-fixture');
  assert.ok(claim);
  assert.equal(markTurnProviderAdmissionIntended(claim.turn_id,'thread-post-clock-fixture',claim.dispatch_attempt),true);
  acknowledgeTurnProviderInput(claim.turn_id,'thread-post-clock-fixture',claim.dispatch_attempt,[]);
  return {turnId:claim.turn_id,sessionId:claim.session_id,inputId:claim.accepted_input_id!,source:{input_id:claim.accepted_input_id!,run_id:nativeRunId(claim.turn_id)}};
}
const inputsLike=(prefix:string,requestId:string)=>(db.query("SELECT id,session_id FROM session_inputs WHERE id LIKE ? AND id NOT LIKE '%:session:%' ORDER BY id").all(`${prefix}:${requestId}:%`) as {id:string;session_id:number}[]);
const quietInputs=(requestId:string)=>inputsLike('request-quiet',requestId);
const holdInputs=(requestId:string)=>inputsLike('request-hold',requestId);
// The owner's own chase is stopped once the requests exist, so only the clocks under test are measured.
const scan=async()=>{
  const live=communication as any;live.stopped=false;
  try{await live.scanQuietRequests();await communication.idle();}finally{live.stopped=true;}
  db.query("UPDATE turns SET status='cancelled' WHERE status='queued' AND session_id<>1 AND id IN (SELECT turn_id FROM session_inputs WHERE id LIKE 'report-back:%' OR id LIKE 'request-reminder:%' OR id LIKE 'return:%')").run();
};
const tick=async(ms:number)=>{clock+=ms;await scan();};
const endTurns=(sessionId:number)=>db.query("UPDATE turns SET status='done',ended_at=CURRENT_TIMESTAMP WHERE session_id=? AND status IN ('queued','running')").run(sessionId);
const row=(id:string)=>db.query('SELECT * FROM session_communication_requests WHERE request_id=?').get(id) as any;
const standing=(id:string)=>requestStanding(db,id,clock)!;
const phoneNotices=()=>(db.query("SELECT (SELECT count(*) FROM inbox_thread_notifications)+(SELECT count(*) FROM session_owner_events WHERE event_id LIKE 'needs_you:requested:%' OR kind LIKE '%notif%') AS n").get() as {n:number}).n;

try {
  communication.start();await communication.idle();
  const inbox=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat',firstInput:{text:'Thread post fixture'}});
  updateSessionMetadata(Number(inbox.session.id.slice(10)),{inbox:true});
  const router=run();
  const root=router.inputId;
  const actor={sessionId:router.sessionId,turnId:router.turnId,inputId:root,runId:router.source.run_id};
  const area=topicsCommand(actor,{verb:'area.create',action_id:'area',name:'Thread post fixture'}).area;
  const secondRoot=retainSessionInput({sessionId:router.sessionId,scope:'fixture-root',actionId:'second-root',
    kind:'input',origin:'agent',sourceInputId:root,sourceRunId:router.source.run_id,payload:{text:'A second message in the same topic.'}}).input.id;
  recordSessionEvent({eventId:`accepted:${secondRoot}`,sessionId:router.sessionId,inputId:secondRoot,kind:'accepted',payload:{}});
  topicsCommand(actor,{verb:'create',action_id:'topic',title:'Followed thread',roots:[root,secondRoot],area_ids:[area.id]});
  const create=async()=>{const made=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat'});return {id:Number(made.session.id.slice(10)),address:made.session.address};};
  const ask=async(label:string,to:{address:string})=>{
    const sent=await communication.ask({source:router.source,action_id:`clock-${label}`,address:to.address,thread:root,transcriptCorrections:[],summary:`Work ${label}`,text:`Do ${label}.`,requestedEffect:'work'});
    await communication.idle();return sent.request_id as string;
  };
  const [held,watcher,quiet,expiring]=[await create(),await create(),await create(),await create()];
  const [replay,posted,queuedWake]=[await create(),await create(),await create()];
  const heldId=await ask('held',held),watchId=await ask('watch',watcher),quietId=await ask('quiet',quiet),expiringId=await ask('expiring',expiring);
  const replayId=await ask('replay',replay),postedId=await ask('posted',posted),queuedId=await ask('queued',queuedWake);
  await communication.stop();
  // Holders that work in one running turn the whole time, from a few seconds after the request (the b952e83b shape).
  db.query("UPDATE turns SET status='running' WHERE session_id IN (?,?,?)").run(replay.id,posted.id,queuedWake.id);
  const noticesBefore=phoneNotices();
  const addWatch=(id:string,session:number,deadlineMs:number)=>db.query(`INSERT INTO watches(watch_id,session_id,origin_input_id,origin_run_id,action_id,request_hash,kind,condition_json,baseline_json,baseline_mode,deadline_ms,state,created_at_ms)
    VALUES(?,?,'i','r',?,'h','file','{}','{}','none',?,'observing',?)`).run(id,session,id,deadlineMs,clock);
  // Phase 1: a held holder and a holder waiting on its own watch. The other two work meanwhile, so nothing is due for them.
  db.query("UPDATE turns SET status='running' WHERE session_id IN (?,?)").run(quiet.id,expiring.id);
  // Phase 1 lasts over an hour, and a working holder is woken then (the change under test, covered in phase 4). These two are set aside until their own phases.
  db.query('UPDATE session_communication_requests SET stalled_at_ms=? WHERE request_id IN (?,?,?,?,?)').run(clock,quietId,expiringId,replayId,postedId,queuedId);
  db.query("UPDATE turns SET dispatch_hold='usage' WHERE session_id=? AND status='queued'").run(held.id);
  endTurns(watcher.id);addWatch('watch-own',watcher.id,clock+100*HOUR);
  assert.equal(standing(heldId).state,'held');assert.equal(standing(watchId).state,'waiting');

  // A hold that has lasted thirty minutes wakes exactly once: the requester when the holder is itself held, the holder when its own watch holds it.
  await tick(0);
  assert.ok(row(heldId).hold_since_ms!==null&&row(watchId).hold_since_ms!==null,'the hold episode is recorded when first seen');
  await tick(HOLD_WAKE_MS-MINUTE);
  assert.deepEqual([holdInputs(heldId),holdInputs(watchId)],[[],[]],'not before thirty minutes');
  await tick(2*MINUTE);
  const heldWake=holdInputs(heldId),watchWake=holdInputs(watchId);
  assert.deepEqual(heldWake.map(input=>input.id),[`request-hold:${heldId}:1`]);
  assert.equal(heldWake[0]!.session_id,router.sessionId,'held holder: the requester gets the wake, since a wake queued to the holder would wait behind the same hold');
  assert.deepEqual(watchWake.map(input=>input.id),[`request-hold:${watchId}:1`]);
  assert.equal(watchWake[0]!.session_id,watcher.id,'a holder waiting on its own watch gets the wake itself');
  const wakeText=(id:string)=>(JSON.parse((db.query('SELECT payload_json FROM session_inputs WHERE id=?').get(id) as {payload_json:string}).payload_json).text as string);
  assert.match(wakeText(heldWake[0]!.id),/held by .*: Waiting for provider usage to free up/s,'names the holder and the hold in the standing\'s own words');
  assert.match(wakeText(heldWake[0]!.id),/another account, provider or model, a handoff.*choice card.*sessions post --thread/s);
  await tick(5*MINUTE);await tick(16*MINUTE);
  assert.equal(holdInputs(heldId).length,1,'another scan produces no second wake in the same hold');
  assert.equal(holdInputs(watchId).length,1);
  // Clearing the hold ends the episode; a later hold wakes once again.
  db.query("UPDATE turns SET dispatch_hold=NULL WHERE session_id=? AND status='queued'").run(held.id);
  await tick(16*MINUTE);
  assert.equal(row(heldId).hold_since_ms,null,'an episode that ended is cleared');assert.equal(row(heldId).hold_woken_at_ms,null);
  db.query("UPDATE turns SET dispatch_hold='usage' WHERE session_id=? AND status='queued'").run(held.id);
  (communication as any).quietChecks.clear();
  await tick(0);await tick(HOLD_WAKE_MS+MINUTE);
  assert.deepEqual(holdInputs(heldId).map(input=>input.id),[`request-hold:${heldId}:1`,`request-hold:${heldId}:2`],'a new hold wakes once more');

  // Phase 2: the hourly clock follows posts he can read. Everything below starts from a request created now.
  endTurns(quiet.id);
  db.query("UPDATE session_communication_requests SET stalled_at_ms=NULL,created_at_ms=?,quiet_reminded_at_ms=NULL,quiet_streak_since_ms=NULL,quiet_streak_count=0 WHERE request_id=?").run(clock,quietId);
  (communication as any).quietChecks.clear();
  assert.equal(standing(quietId).state,'quiet');
  await tick(0);await tick(59*MINUTE);
  assert.deepEqual(quietInputs(quietId),[],'under an hour');
  // A quiet partial reply is not a post in the thread: it does not move the hour.
  db.query("INSERT INTO session_communication_events(event_id,request_id,kind,action_key,payload_json,created_at_ms) VALUES(?,?,'progress',NULL,?,?)").run('progress-quiet',quietId,JSON.stringify({text:'Still on it.'}),clock);
  const before=requestThreadPostMs(db,row(quietId));
  db.query("INSERT INTO session_owner_events(event_id,session_id,input_id,kind,payload_json,created_at) VALUES('post:forward:progress-quiet',?,?,'post',?,datetime(?/1000,'unixepoch'))")
    .run(router.sessionId,root,JSON.stringify({text:'Still on it.',replyKind:'partial',postedBy:'owner-forward',postedBySession:`concierge:${quiet.id}`}),clock);
  assert.equal(requestThreadPostMs(db,row(quietId)),before,'a quiet progress forward is not a visible post');
  await tick(2*MINUTE);
  assert.deepEqual(quietInputs(quietId).map(input=>input.id),[`request-quiet:${quietId}:1`],'woken an hour after the last post he could read, though a quiet reply came in between');
  assert.equal(quietInputs(quietId)[0]!.session_id,quiet.id);
  assert.match(wakeText(quietInputs(quietId)[0]!.id),/no update in Tejas's thread for \d+ minutes.*active renewing series.*sessions post --thread \S+ --keep-working --action-id.*final reply/s);

  // The wake's own turn cannot declare an outcome until it has posted into the thread.
  db.query("UPDATE turns SET status='cancelled' WHERE status='queued' AND session_id<>?").run(quiet.id);
  const wakeTurn=run();assert.equal(wakeTurn.sessionId,quiet.id);assert.equal(wakeTurn.inputId,`request-quiet:${quietId}:1`);
  (communication as any).stopped=false;
  assert.throws(()=>communication.outcome({source:wakeTurn.source,action_id:'wake-done',outcome:'done'}),/no update.*sessions post --thread \S+ --keep-working/s,'a bare done is refused');
  assert.throws(()=>communication.outcome({source:wakeTurn.source,action_id:'wake-response',outcome:'response',text:'Still working.'}),/sessions post --thread/,'so is any outcome but failed');
  communication.post({source:wakeTurn.source,action_id:'wake-post',thread:root,text:'The migration is at step 3 of 5; step 4 needs the other account.',keep_working:true});
  db.query("UPDATE session_owner_events SET created_at=datetime(?/1000,'unixepoch') WHERE event_id LIKE 'post:%' AND json_extract(payload_json,'$.postSource.runId')=?").run(clock+MINUTE,wakeTurn.source.run_id);
  assert.ok(requestThreadPostMs(db,row(quietId))>=Math.floor(clock/1000)*1000,'a post in the thread moves the hour');
  communication.outcome({source:wakeTurn.source,action_id:'wake-done-after-post',outcome:'done'});
  (communication as any).stopped=true;
  endTurns(quiet.id);
  assert.equal(row(quietId).quiet_streak_count,1);
  await tick(HOUR+MINUTE);
  assert.deepEqual(quietInputs(quietId).map(input=>input.id),[`request-quiet:${quietId}:1`,`request-quiet:${quietId}:2`],'an hour after the post, the next wake');
  assert.equal(row(quietId).quiet_streak_count,1,'the post began the count again: this is the first wake since it');
  db.query("UPDATE turns SET status='cancelled' WHERE status='queued' AND session_id<>?").run(quiet.id);
  const nextWake=run();
  assert.equal(nextWake.inputId,`request-quiet:${quietId}:2`);
  (communication as any).stopped=false;
  const forwarded=owner.submit(inbox.session.id,{clientActionId:'fixture-forwarded-question',text:'What happened at step 4?',
    replyToMessage:{kind:'message',sessionId:inbox.session.id,messageId:secondRoot},deliverTo:`concierge:${quiet.id}`,
    agentSource:{inputId:root,runId:router.source.run_id}});
  const forwardRequest=db.query('SELECT request_id FROM session_communication_requests WHERE source_input_id=?')
    .get(forwarded.operation.inputId) as {request_id:string}|null;
  assert.ok(forwardRequest,'the marked test input was forwarded');
  // The disposable host substitutes for the provider transport, acknowledging the same
  // retained request as steering into the already-running reminder turn.
  const steering=attachSessionSteering(`request:${forwardRequest.request_id}`,nextWake.turnId);
  markTurnSteeringMessageSending(steering.steering_id!);
  markTurnSteeringMessageSent(steering.steering_id!);
  const steeringSource={input_id:steering.id,run_id:nextWake.source.run_id};
  const answer='Step 4 finished. The migration is ready for its final check.';
  await communication.reply({source:steeringSource,action_id:'answer-forward',request_id:forwardRequest.request_id,text:answer,
    final:false,answers_question:true,mine:'The migration this session is testing'});
  const postsInWake=()=>db.query(`SELECT event_id,input_id,payload_json FROM session_owner_events
    WHERE kind='post' AND (json_extract(payload_json,'$.answerSource.runId')=? OR json_extract(payload_json,'$.postSource.runId')=?)`)
    .all(nextWake.source.run_id,nextWake.source.run_id) as {event_id:string;input_id:string;payload_json:string}[];
  assert.equal(postsInWake().length,1);
  assert.equal(postsInWake()[0]!.input_id,secondRoot);
  assert.equal(JSON.parse(postsInWake()[0]!.payload_json).postedBySession,`concierge:${quiet.id}`);
  db.query('UPDATE session_owner_events SET created_at=datetime(?/1000,\'unixepoch\') WHERE event_id=?').run(clock,postsInWake()[0]!.event_id);
  assert.equal(requestThreadPostMs(db,row(quietId)),Math.floor(clock/1000)*1000,'a visible forwarded answer from the current holder advances the quiet clock');
  assert.throws(()=>communication.post({source:nextWake.source,action_id:'repeat-as-reminder',thread:root,text:answer,keep_working:true}),
    /already.*(?:answer|update)|(?:answer|update).*already/i,'the same wake cannot require or publish a second progress post');
  communication.outcome({source:steeringSource,action_id:'wake-done-after-forward',outcome:'done'});
  assert.equal(postsInWake().length,1,'the forwarded answer alone satisfies the quiet wake');
  (communication as any).stopped=true;
  endTurns(quiet.id);

  // Phase 3: a watch that expires leaves the request with no live watch; a thread silent for an hour wakes its holder.
  endTurns(expiring.id);
  db.query("UPDATE session_communication_requests SET stalled_at_ms=NULL,created_at_ms=?,quiet_reminded_at_ms=NULL,quiet_streak_since_ms=NULL,quiet_streak_count=0 WHERE request_id=?").run(clock,expiringId);
  addWatch('watch-one-shot',expiring.id,clock+10*MINUTE);
  (communication as any).quietChecks.clear();
  assert.equal(standing(expiringId).state,'waiting');
  await tick(0);await tick(11*MINUTE);
  assert.equal(standing(expiringId).state,'quiet','the watch expired');
  assert.deepEqual(quietInputs(expiringId),[],'not yet an hour');
  assert.deepEqual(holdInputs(expiringId),[],'the hold ended with the watch, before thirty minutes');
  await tick(50*MINUTE);
  assert.deepEqual(quietInputs(expiringId).map(input=>({id:input.id,session:input.session_id})),[{id:`request-quiet:${expiringId}:1`,session:expiring.id}],'the holder is woken after its watch expired');

  assert.equal(phoneNotices(),noticesBefore,'neither wake created a phone notification or a notify-me');
  // A reminder may already have reached the agent when the wait is recorded.
  // Its outcome uses current coverage, so entering the watch wait needs no post.
  db.query("UPDATE turns SET status='cancelled' WHERE status='queued' AND session_id<>?").run(expiring.id);
  const watchWakeTurn=run();
  assert.equal(watchWakeTurn.sessionId,expiring.id);
  assert.equal(watchWakeTurn.inputId,`request-quiet:${expiringId}:1`);
  const {recordWatchObservation,startWatchObservationWorker,waitForWatchObservationWorker,stopWatchObservationWorker,WATCH_GAP_MS}=await import('../src/watch-observation');
  addWatch('watch-interrupted',expiring.id,clock+2*HOUR);
  const interrupted=db.query("SELECT watch_id,created_at_ms,last_observed_ms,gaps_json FROM watches WHERE watch_id='watch-interrupted'").get() as Parameters<typeof recordWatchObservation>[0];
  (communication as any).stopped=false;
  communication.reply({source:watchWakeTurn.source,action_id:'bind-interrupted-watch',request_id:expiringId,final:false,
    text:'Waiting for the check to run.',waiting_on_watch:'watch-interrupted'});
  await waitForWatchObservationWorker();
  try {
    clock+=WATCH_GAP_MS+1;
    assert.throws(()=>communication.outcome({source:watchWakeTurn.source,action_id:'stale-watch-done',outcome:'done'}),/no update.*sessions post/);
    await recordWatchObservation(interrupted,clock,WATCH_GAP_MS);
    assert.throws(()=>communication.outcome({source:watchWakeTurn.source,action_id:'gapped-watch-done',outcome:'done'}),/no update.*sessions post/);
  } finally { stopWatchObservationWorker(); }
  assert.equal((db.query("SELECT gaps_json FROM watches WHERE watch_id='watch-interrupted'").get() as {gaps_json:string}).gaps_json,'[]',
    'the observation worker, independently of the ledger field, owns the gap');
  db.query("UPDATE watches SET state='cancelled' WHERE watch_id='watch-interrupted'").run();
  addWatch('watch-confirmed',expiring.id,clock+10*MINUTE);
  db.query('UPDATE session_communication_requests SET quiet_streak_since_ms=?,quiet_streak_count=3 WHERE request_id=?').run(clock,expiringId);
  communication.reply({source:watchWakeTurn.source,action_id:'bind-watch',request_id:expiringId,final:false,
    text:'Waiting for the next check to run.',waiting_on_watch:'watch-confirmed'});
  const visibleBeforeQuietClose=requestThreadPostMs(db,row(expiringId));
  const quietOutcome={source:watchWakeTurn.source,action_id:'watch-covered-done',outcome:'done' as const};
  const receipt=communication.outcome(quietOutcome);
  clock+=10*MINUTE;
  assert.deepEqual(communication.outcome(quietOutcome),{...receipt,duplicate:true},
    'an exact retry after watch expiry returns the accepted outcome');
  assert.equal(requestThreadPostMs(db,row(expiringId)),visibleBeforeQuietClose);
  assert.equal(row(expiringId).quiet_streak_count,0);
  (communication as any).stopped=true;
  endTurns(expiring.id);
  // The ten-minute hold can expire before the next hourly reminder inspection.
  await tick(HOUR+MINUTE);
  assert.equal(row(expiringId).stalled_at_ms,null);
  assert.equal(quietInputs(expiringId).length,2,'ordinary recovery resumes after the bound watch expires');
  // The actual file watcher renews twice from one binding. The last lease then
  // sees the same kind of observation interruption as the reported incident.
  db.query("UPDATE turns SET status='cancelled' WHERE status='queued' AND session_id<>?").run(expiring.id);
  const oldReminder=run();
  assert.equal(oldReminder.inputId,`request-quiet:${expiringId}:2`);
  const {registerWatch,runWatchTick,cancelWatch}=await import('../src/watches');
  const path=join(scratch,'renewal-marker');
  writeFileSync(path,'baseline');
  const named=await registerWatch({kind:'file',path,until:'3h',renew:true,sessionId:expiring.id,
    originInputId:oldReminder.inputId,originRunId:oldReminder.source.run_id,actionId:'renew-test'},clock);
  (communication as any).stopped=false;
  communication.reply({source:oldReminder.source,action_id:'bind-renewing-watch',request_id:expiringId,final:false,
    text:'The file watch will wake me.',waiting_on_watch:named.watch.id});
  const watchTick=()=>runWatchTick({admit:()=>{},stateDir:scratch,routerBotDir:()=>scratch},clock);
  startWatchObservationWorker();
  await waitForWatchObservationWorker();
  try {
    let lastId=named.watch.id;
    for(const text of ['first change','second change']){
      clock+=1000;
      writeFileSync(path,text);
      await watchTick();
      const successor=db.query("SELECT watch_id FROM watches WHERE series_id=? AND state='accepted'").get(named.watch.id) as {watch_id:string};
      assert.notEqual(successor.watch_id,lastId);
      lastId=successor.watch_id;
    }
    clock+=WATCH_GAP_MS+1;
    await watchTick();
    addWatch('watch-also-confirmed',expiring.id,clock+3*HOUR);
    communication.reply({source:oldReminder.source,action_id:'bind-second-watch',request_id:expiringId,final:false,
      text:'A separate check will wake me too.',waiting_on_watch:'watch-also-confirmed'});
    const scanWithConfirmedWatch=async(ms:number)=>{
      clock+=ms;
      db.query("UPDATE watches SET last_observed_ms=? WHERE watch_id='watch-also-confirmed'").run(clock);
      await scan();
    };
    const before=requestThreadPostMs(db,row(expiringId));
    communication.outcome({source:oldReminder.source,action_id:'quiet-renewing-outcome',outcome:'done'});
    assert.equal(requestThreadPostMs(db,row(expiringId)),before);
    (communication as any).stopped=true;
    endTurns(expiring.id);
    (communication as any).quietChecks.clear();
    await scanWithConfirmedWatch(0);
    await scanWithConfirmedWatch(HOUR+MINUTE);
    assert.equal(quietInputs(expiringId).length,2,'a renewed series with a gap never demands a progress post');
    const [recovery]=holdInputs(expiringId);
    assert.ok(recovery,'a second confirmed watch cannot hide the interrupted renewal');
    assert.match(wakeText(recovery.id),/gap in its named renewing watch.*finish quietly/s);
    db.query("UPDATE turns SET status='cancelled' WHERE status='queued' AND session_id<>?").run(expiring.id);
    const recoveryTurn=run();
    assert.equal(recoveryTurn.inputId,recovery.id);
    const holdTimes=()=>[row(expiringId).hold_since_ms,row(expiringId).hold_woken_at_ms];
    const originalHoldTimes=holdTimes();
    assert.ok(originalHoldTimes.every(time=>typeof time==='number'));
    await scanWithConfirmedWatch(16*MINUTE);
    assert.deepEqual(holdTimes(),originalHoldTimes);
    (communication as any).stopped=false;
    communication.outcome({source:recoveryTurn.source,action_id:'quiet-recovery-outcome',outcome:'done'});
    (communication as any).stopped=true;
    endTurns(expiring.id);
    await scanWithConfirmedWatch(HOUR+MINUTE);
    assert.deepEqual(holdTimes(),originalHoldTimes);
    db.query("UPDATE watches SET state='cancelled' WHERE watch_id='watch-also-confirmed'").run();
    await tick(31*MINUTE);
    assert.deepEqual(holdTimes(),originalHoldTimes);
    assert.equal(quietInputs(expiringId).length,2);
    assert.equal(holdInputs(expiringId).length,1,'the recovery wake does not create its own new hold episode');
    cancelWatch(expiring.id,named.watch.id,clock);
    await tick(16*MINUTE);
    assert.equal(quietInputs(expiringId).length,3,'without a successor room for ordinary recovery returns');
  } finally { stopWatchObservationWorker(); }

  // Phase 4: replay of b952e83b (2026-12-29): the holder's one turn runs for hours and nothing reaches his thread.
  const restart=(id:string)=>{db.query("UPDATE session_communication_requests SET stalled_at_ms=NULL,created_at_ms=?,quiet_reminded_at_ms=NULL,quiet_streak_since_ms=NULL,quiet_streak_count=0,hold_since_ms=NULL,hold_woken_at_ms=NULL WHERE request_id=?").run(clock,id);};
  restart(replayId);
  (communication as any).quietChecks.clear();
  assert.equal(standing(replayId).state,'working');
  await tick(0);
  await tick(59*MINUTE);
  assert.deepEqual(quietInputs(replayId),[],'a running turn gets no wake before the hour');
  await tick(HOUR-59*MINUTE+STILL_WAITING_AFTER_MS);
  assert.deepEqual(quietInputs(replayId).map(input=>({id:input.id,session:input.session_id})),[{id:`request-quiet:${replayId}:1`,session:replay.id}],'exactly one wake to the working holder within one recheck of the hour');
  assert.deepEqual(holdInputs(replayId),[],'a working holder gets no hold wake');
  await tick(MINUTE);
  assert.equal(quietInputs(replayId).length,1,'another scan right after yields none');
  assert.equal(row(replayId).quiet_streak_count,1);
  // The wake joined the running turn (or waits for it): the holder is still working and the streak is not cleared by that.
  await tick(HOUR+STILL_WAITING_AFTER_MS);
  assert.equal(row(replayId).quiet_streak_count,1,'a still-queued wake is not piled on');
  assert.equal(quietInputs(replayId).length,1);

  // A post at T+40 min: no wake at T+61; the next is due an hour after the post.
  // (postedId was restarted at the same clock as replayId, so rebase it for this case.)
  restart(postedId);restart(queuedId);
  (communication as any).quietChecks.clear();
  await tick(0);await tick(40*MINUTE);
  const postedAt=clock;
  db.query("INSERT INTO session_owner_events(event_id,session_id,input_id,kind,payload_json,created_at) VALUES('post:posted-case',?,?,'post',?,datetime(?/1000,'unixepoch'))")
    .run(router.sessionId,root,JSON.stringify({text:'Halfway: source list gathered.',replyKind:'partial',postedBy:'agent',postedBySession:`concierge:${posted.id}`,postSource:{runId:'posted-run'}}),postedAt);
  await tick(21*MINUTE);
  assert.deepEqual(quietInputs(postedId),[],'no wake at T+61 after a post at T+40');
  await tick(HOUR-21*MINUTE+STILL_WAITING_AFTER_MS);
  assert.equal(quietInputs(postedId).length,1,'the next wake comes an hour after the post');
  // A working holder whose earlier wake is still queued gets no second wake.
  db.query("UPDATE turns SET status='queued' WHERE id IN (SELECT turn_id FROM session_inputs WHERE id=?)").run(`request-quiet:${postedId}:1`);
  await tick(3*HOUR);
  assert.equal(quietInputs(postedId).length,1,'a wake still queued is not followed by another');
  // Three wakes without a post still stall the request.
  db.query("UPDATE turns SET status='running' WHERE id IN (SELECT turn_id FROM session_inputs WHERE id LIKE ?)").run(`request-quiet:${queuedId}:%`);
  for(let i=0;i<4;i++){await tick(HOUR+STILL_WAITING_AFTER_MS);db.query("UPDATE turns SET status='done' WHERE status='queued' AND session_id=?").run(queuedWake.id);db.query("INSERT OR IGNORE INTO turns(id,session_id,status) SELECT 'x',?, 'running' WHERE 0").run(queuedWake.id);}
  assert.equal(quietInputs(queuedId).length,3,'three wakes at most');
  assert.ok(row(queuedId).stalled_at_ms!==null,'the third wake without a post stalls the request');

  // Replay the cross-machine case through two isolated owners and the real exact status route.
  const {PeerClient,SessionPeers}=await import('../src/session-peers');
  const {enqueueSessionInput}=await import('../src/session-inputs');
  const {sessionAddress}=await import('../src/session-owner');
  const {getSessionById}=await import('../src/state');
  const {requestApiHandler}=await import('../src/routed-request-api');
  const mac=new SessionOwner({available:()=>true,wake:()=>{},stop:async()=>false,steer:()=>false},scratch);
  let macClockOffset=0;
  const macPeers=new SessionPeers({self:'mac',clients:new Map(),owner:mac,now:()=>clock+macClockOffset,onError:error=>errors.push(error),isOwnerAlive:()=>true});
  const macCommunication=new SessionCommunicationCoordinator({owner:mac,peers:macPeers,now:()=>clock,onError:error=>errors.push(error),isOwnerAlive:()=>true});
  mac.communication=macCommunication;
  for(const instance of [macPeers,macCommunication]){(instance as any).stopped=false;instance.wake=()=>{};}
  let mode:'current'|'old'|'offline'|'stale'='current';
  let afterRead:(()=>void)|undefined;
  let holdTransport:(()=>Promise<void>)|undefined;
  let reads=0;
  const listener=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    if(request.headers.get('authorization')!=='Bearer fixture')return new Response(null,{status:401});
    reads++;
    await holdTransport?.();
    if(mode==='offline')return new Response(null,{status:503});
    const url=new URL(request.url);
    if(mode==='old')url.search='';
    const response=(await mac.handle(new Request(url,{headers:{'x-concierge-verified-peer':'1'}})))!;
    const data=await response.json();
    if(mode==='stale'&&data.watchWait)data.watchWait.readAtMs-=WATCH_GAP_MS+1;
    afterRead?.();
    return Response.json(data,{status:response.status});
  }});
  try{
    const peers=new SessionPeers({self:'cloud',clients:new Map([['mac',new PeerClient('mac',`http://127.0.0.1:${listener.port}`,'fixture')]]),
      owner,now:()=>clock,onError:error=>errors.push(error),isOwnerAlive:()=>true});
    const server=new SessionCommunicationCoordinator({owner,peers,now:()=>clock,onError:error=>errors.push(error),isOwnerAlive:()=>true});
    (server as any).stopped=false;server.wake=()=>{};
    const route=requestApiHandler(null,null,server,owner);
    const start=(id:string)=>{
      const input=enqueueSessionInput(id);
      db.query("UPDATE turns SET status='running',provider_admission_intended_at=CURRENT_TIMESTAMP,provider_input_acknowledged_at=CURRENT_TIMESTAMP WHERE id=?").run(input.turn_id);
      return {input_id:id,run_id:nativeRunId(input.turn_id!),turn:input.turn_id!,holder:input.session_id};
    };
    const live=(holder:number,id:string,requestId?:string)=>start(retainSessionInput({id,sessionId:holder,scope:'peer-watch-fixture',actionId:id,
      kind:'input',origin:'agent',payload:{text:'Disposable watch fixture.'},requestId}).input.id);
    const move=async(coordinator:typeof server,source:ReturnType<typeof start>)=>{
      const proposed=await coordinator.handoff({verb:'propose',address:sessionAddress(getSessionById(source.holder)!),
        source,provider:'cx-luna',reason:'Exercise accepted watch custody',action_id:`move-${source.holder}`}) as {handoffId:string;digest:string};
      const successor=start(`handoff:${proposed.handoffId}`);
      const accepted=await coordinator.handoff({verb:'accept',source:successor,handoff_id:proposed.handoffId,digest:proposed.digest,
        action_id:`accept-${successor.holder}`}) as {accepted:boolean};
      assert.equal(accepted.accepted,true);
      return successor;
    };
    const original=await create();
    const parent=(await server.ask({source:router.source,action_id:'ask-peer-watch-parent',address:original.address,thread:root,
      transcriptCorrections:[],summary:'Follow the Mac check',text:'Follow the Mac check for this thread.',requestedEffect:'work'})).request_id;
    enqueueSessionInput(row(parent).target_input_id);
    const inherited=await move(server,live(original.id,'move-queued-parent'));
    const source=start(row(parent).target_input_id);
    assert.match(source.input_id,/^handoff-input:/);
    endTurns(inherited.holder);
    const child=randomUUID(),recipient=await create();
    const delivery=live(recipient.id,`request:${child}`,child);
    db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,target_session_id,target_input_id,
      requested_effect,origin_provenance_json,created_at_ms) VALUES(?,'cloud',?,?,?,?,?,'work','{}',?)`)
      .run(child,`concierge:${source.holder}`,source.input_id,source.run_id,recipient.id,delivery.input_id,clock);
    db.query(`INSERT INTO session_peer_requests(request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,payload_json,payload_hash,
      remote_session_id,remote_address,remote_operation_id,status,due_at_ms,created_at_ms,thread_root_input_id)
      VALUES(?,'mac',?,?,?,?,'{"requestedEffect":"work","returnToRequester":true}','fixture',?,?,?,'admitted',?,?,?)`)
      .run(child,source.holder,source.turn,source.input_id,child,`concierge:${recipient.id}`,recipient.address,delivery.input_id,clock+HOUR,clock,root);
    endTurns(source.holder);
    const holder=await move(server,live(source.holder,'move-parent-and-child'));
    endTurns(holder.holder);
    const bind=(watch:string,actor:ReturnType<typeof start>)=>macCommunication.reply({source:actor,action_id:`bind-${watch}`,
      request_id:child,final:false,text:'The Mac watch will wake me.',waiting_on_watch:watch});
    addWatch('peer-original',recipient.id,clock+10*HOUR);
    bind('peer-original',delivery);
    endTurns(recipient.id);
    const recipientNext=await move(macCommunication,live(recipient.id,'move-first-recipient'));
    endTurns(recipientNext.holder);
    const recipientFinal=await move(macCommunication,live(recipientNext.holder,'move-second-recipient'));
    endTurns(recipientFinal.holder);
    const initial=macPeers.status(child,true);
    assert.equal(initial.custodyPlacement?.transfers.length,2);
    assert.ok(initial.watchWait?.confirmedDeadlineMs);
    assert.equal(macPeers.status(child).watchWait,undefined,'ordinary exact reads omit the optional facts');

    const inspect=async()=>{
      (server as any).quietWakeTimes=[];
      (server as any).inspectQuietRequest(row(parent));
      await server.idle();
    };
    const postOutcome=(source:ReturnType<typeof start>,action_id:string)=>route(new Request('http://fixture/session-communication/outcome',
      {method:'POST',body:JSON.stringify({source,action_id,outcome:'done'})}));
    clock+=2*HOUR;
    const observe=(watch:string)=>db.query('UPDATE watches SET last_observed_ms=? WHERE watch_id=?').run(clock,watch);
    observe('peer-original');
    live(recipientFinal.holder,'mac-running-watch-event');
    retainSessionInput({id:'mac-queued-watch-event',sessionId:recipientFinal.holder,scope:'peer-watch-fixture',actionId:'queued',
      kind:'input',origin:'service',payload:{text:'A second watch event is queued.'}});
    enqueueSessionInput('mac-queued-watch-event');
    const busyMac=macPeers.status(child,true);
    assert.equal(busyMac.stillWorking,true);
    assert.ok(busyMac.watchWait?.confirmedDeadlineMs,'a busy Mac still confirms its named watch');
    db.query('UPDATE turns SET provider_input_acknowledged_at=NULL WHERE id=?').run(recipientFinal.turn);
    assert.equal(macPeers.status(child,true).watchWait,undefined,'the current placement must be acknowledged');
    db.query('UPDATE turns SET provider_input_acknowledged_at=CURRENT_TIMESTAMP WHERE id=?').run(recipientFinal.turn);
    const entered=Promise.withResolvers<void>();
    const releaseRead=Promise.withResolvers<void>();
    holdTransport=()=>{entered.resolve();return releaseRead.promise;};
    for(const entry of db.query('SELECT request_id FROM session_communication_requests WHERE request_id<>?').all(parent) as {request_id:string}[])
      (server as any).quietChecks.set(entry.request_id,Number.MAX_SAFE_INTEGER);
    let scanTimeout:ReturnType<typeof setTimeout>|undefined;
    try {
      const scan=(server as any).scanQuietRequests();
      await Promise.race([
        (async()=>{
          await entered.promise;
          const readsWhilePending=reads;
          await scan;
          await (server as any).scanQuietRequests();
          assert.equal(reads,readsWhilePending,'successive reconciliation scans keep a single in-flight check');
        })(),
        new Promise<never>((_,reject)=>{scanTimeout=setTimeout(()=>reject(new Error('Quiet scan waited for the held peer read')),2_000);})
      ]);
      assert.equal(quietInputs(parent).length,0,'the pending read emitted no wake');
    } finally {
      if(scanTimeout)clearTimeout(scanTimeout);
      holdTransport=undefined;
      releaseRead.resolve();
    }
    await server.idle();
    assert.equal(quietInputs(parent).length,0,'the exact inherited child accounts for the passive wait');

    // Let the real recipient compute the facts on its own clock. Advancing the sender
    // after that read simulates time spent in transport without sleeping the fixture.
    const watchTiming=db.query("SELECT last_observed_ms,deadline_ms FROM watches WHERE watch_id='peer-original'")
      .get() as {last_observed_ms:number;deadline_ms:number};
    const clockBoundary=async(offset:number,age:number,remaining:number,elapsed:number,interrupted=false)=>{
      const startAt=clock;
      macClockOffset=offset;
      db.query("UPDATE watches SET last_observed_ms=?,deadline_ms=?,renew_ms=?,gaps_json=? WHERE watch_id='peer-original'")
        .run(startAt+offset-age,startAt+offset+remaining,interrupted?HOUR:null,interrupted?'[{}]':'[]');
      afterRead=()=>{clock=startAt+elapsed;};
      try{
        const proof=await peers.prepareWatchWait(row(parent))!();
        return proof(clock);
      }finally{
        afterRead=undefined;
        clock=startAt;
        macClockOffset=0;
        db.query("UPDATE watches SET last_observed_ms=?,deadline_ms=?,renew_ms=NULL,gaps_json='[]' WHERE watch_id='peer-original'")
          .run(watchTiming.last_observed_ms,watchTiming.deadline_ms);
      }
    };
    for(const offset of [100,-100,MINUTE,-MINUTE]){
      for(const interrupted of [false,true]){
        const fresh=await clockBoundary(offset,100,150,100,interrupted);
        assert.equal(interrupted?fresh?.interruptedDeadlineMs:fresh?.confirmedDeadlineMs,clock+150,
          'a current lease is expressed on the sender clock');
        assert.equal(await clockBoundary(offset,100,50,100,interrupted),undefined,'a lease expired during the read cannot qualify');
        assert.equal(await clockBoundary(offset,100,100,100,interrupted),undefined,'a lease expiring at the decision cannot qualify');
      }
      assert.equal((await clockBoundary(offset,WATCH_GAP_MS-100,1000,100))?.confirmedDeadlineMs,clock+1000,
        'age at the freshness boundary qualifies');
      assert.equal(await clockBoundary(offset,WATCH_GAP_MS-50,1000,100),undefined,'elapsed time can push coverage past the gap');
    }
    assert.equal(await clockBoundary(100,-1,1000,100),undefined,'future observations on the recipient clock do not qualify');
    assert.equal(await clockBoundary(100,0,1000,-1),undefined,'negative elapsed time cannot qualify');
    assert.equal(await clockBoundary(100,0,HOUR,WATCH_GAP_MS+1,true),undefined,'an interrupted wait still requires a fresh read');
    console.log('peer watch clock offsets, transport delay, and lease boundaries passed');

    const additionalSource=live(recipientFinal.holder,'name-additional-confirmed-watch');
    addWatch('peer-short-confirmed',recipientFinal.holder,clock+50);
    bind('peer-short-confirmed',additionalSource);
    const timeWatch=(id:string,age:number,remaining:number)=>db.query('UPDATE watches SET last_observed_ms=?,deadline_ms=? WHERE watch_id=?')
      .run(clock-age,clock+remaining,id);
    const delayedProof=async(elapsed:number)=>{
      const startAt=clock;
      afterRead=()=>{clock=startAt+elapsed;};
      try{
        const proof=await peers.prepareWatchWait(row(parent))!();
        return proof(clock);
      }finally{
        afterRead=undefined;
        clock=startAt;
      }
    };
    timeWatch('peer-short-confirmed',0,50);
    timeWatch('peer-original',100,500);
    assert.equal((await delayedProof(100))?.confirmedDeadlineMs,clock+500,'a short lease expiring in transit leaves the longer usable watch');
    timeWatch('peer-short-confirmed',0,80);
    timeWatch('peer-original',WATCH_GAP_MS-50,500);
    const bestPair=macPeers.status(child,true).watchWait;
    assert.equal(bestPair?.confirmedDeadlineMs,clock+80);
    assert.equal(bestPair?.confirmedObservedAtMs,clock,'the reported deadline belongs to the reported observation');
    assert.equal((await delayedProof(79))?.confirmedDeadlineMs,clock+80,'the fresher short lease outlasts the older long lease');
    assert.equal(await delayedProof(80),undefined,'combining the freshest observation with the longest deadline would invent coverage');
    db.query("UPDATE watches SET state='cancelled' WHERE watch_id='peer-short-confirmed'").run();
    db.query("UPDATE watches SET last_observed_ms=?,deadline_ms=? WHERE watch_id='peer-original'")
      .run(watchTiming.last_observed_ms,watchTiming.deadline_ms);
    mode='old';
    await inspect();
    assert.equal(quietInputs(parent).length,1,'an older peer still gets ordinary reconciliation');
    const quietWake=start(quietInputs(parent)[0].id);
    assert.match(await (await postOutcome(quietWake,'old-peer')).text(),/no update.*sessions post/);
    for(const unavailable of ['offline','stale'] as const){
      mode=unavailable;
      assert.match(await (await postOutcome(quietWake,unavailable)).text(),/no update.*sessions post/);
    }
    mode='current';
    const sibling=live(holder.holder,'same-holder-unrelated');
    assert.match(await (await postOutcome(quietWake,'active-work')).text(),/no update.*sessions post/);
    endTurns(holder.holder);
    start(quietWake.input_id);
    db.query('UPDATE session_peer_requests SET source_turn_id=?,source_input_id=? WHERE request_id=?').run(sibling.turn,sibling.input_id,child);
    const beforeSibling=reads;
    assert.match(await (await postOutcome(quietWake,'sibling')).text(),/no update.*sessions post/);
    assert.equal(reads,beforeSibling,'an unrelated child does not qualify for a peer read');
    db.query('UPDATE session_peer_requests SET source_turn_id=?,source_input_id=? WHERE request_id=?').run(source.turn,source.input_id,child);
    afterRead=()=>{db.query("UPDATE session_peer_requests SET outcome='answered',status='settled' WHERE request_id=?").run(child);};
    assert.match(await (await postOutcome(quietWake,'settled-during-read')).text(),/no update.*sessions post/);
    afterRead=undefined;
    db.query("UPDATE session_peer_requests SET outcome=NULL,status='admitted' WHERE request_id=?").run(child);
    for(const outcome of ['failed','canceled']){
      db.query("UPDATE session_peer_requests SET outcome=?,status='settled' WHERE request_id=?").run(outcome,child);
      assert.match(await (await postOutcome(quietWake,`delivery-${outcome}`)).text(),/no update.*sessions post/);
    }
    db.query("UPDATE session_peer_requests SET outcome=NULL,status='admitted' WHERE request_id=?").run(child);
    const sentMove=db.query("SELECT handoff_id,from_session_id,to_session_id FROM session_handoff_items WHERE kind='sent' AND ref=?")
      .get(child) as {handoff_id:string;from_session_id:number;to_session_id:number};
    db.query("DELETE FROM session_handoff_items WHERE kind='sent' AND ref=?").run(child);
    assert.match(await (await postOutcome(quietWake,'missing-sent-custody')).text(),/no update.*sessions post/);
    db.query("INSERT INTO session_handoff_items(handoff_id,kind,ref,from_session_id,to_session_id) VALUES(?,'sent',?,?,?)")
      .run(sentMove.handoff_id,child,sentMove.from_session_id,sentMove.to_session_id);
    db.query("UPDATE watches SET state='cancelled' WHERE watch_id='peer-original'").run();
    addWatch('peer-renewal',recipientFinal.holder,clock+8*HOUR);
    db.query("UPDATE watches SET series_id='peer-original',renew_ms=? WHERE watch_id='peer-renewal'").run(8*HOUR);
    const completed=await postOutcome(quietWake,'renewed');
    assert.equal(completed.ok,true,await completed.clone().text());
    endTurns(recipientFinal.holder);
    mode='offline';
    const beforeRetry=reads;
    assert.equal((await (await postOutcome(quietWake,'renewed')).json()).duplicate,true);
    assert.equal(reads,beforeRetry);
    mode='current';
    endTurns(holder.holder);
    db.query("UPDATE watches SET gaps_json='[{}]' WHERE watch_id='peer-renewal'").run();
    const extra=live(recipientFinal.holder,'name-second-peer-watch');
    addWatch('peer-confirmed',recipientFinal.holder,clock+8*HOUR);
    bind('peer-confirmed',extra);
    endTurns(recipientFinal.holder);
    await inspect();
    clock+=HOLD_WAKE_MS+MINUTE;
    observe('peer-confirmed');
    await inspect();
    assert.equal(holdInputs(parent).length,1,'a separate confirmation does not hide renewal recovery');
    const holdWake=start(holdInputs(parent)[0].id);
    assert.equal((await postOutcome(holdWake,'private-recovery-done')).ok,true);
    endTurns(holder.holder);
    const recoveryEpisode={since:row(parent).hold_since_ms,woken:row(parent).hold_woken_at_ms};
    clock+=HOUR+MINUTE;
    observe('peer-confirmed');
    const shortRenewalSource=live(recipientFinal.holder,'name-short-interrupted-renewal');
    addWatch('peer-short-interrupted',recipientFinal.holder,clock+50);
    bind('peer-short-interrupted',shortRenewalSource);
    db.query("UPDATE watches SET renew_ms=?,gaps_json='[{}]',condition_json=? WHERE watch_id='peer-short-interrupted'")
      .run(HOUR,JSON.stringify({path:join(scratch,'short-interrupted-marker')}));
    endTurns(recipientFinal.holder);
    const longerDeadline=(db.query("SELECT deadline_ms FROM watches WHERE watch_id='peer-renewal'").get() as {deadline_ms:number}).deadline_ms;
    assert.equal((await delayedProof(100))?.interruptedDeadlineMs,longerDeadline,'an interrupted renewal expiring in transit leaves the longer renewal');
    afterRead=()=>{clock+=100;};
    await inspect();
    afterRead=undefined;
    assert.deepEqual({since:row(parent).hold_since_ms,woken:row(parent).hold_woken_at_ms},recoveryEpisode,
      'the expired short renewal does not reset the existing hold episode');
    db.query("UPDATE watches SET state='cancelled' WHERE watch_id='peer-short-interrupted'").run();
    assert.equal(holdInputs(parent).length,1,'a continuing hold wakes privately once');
    assert.equal(quietInputs(parent).length,1);
    db.query("UPDATE watches SET state='cancelled' WHERE watch_id='peer-confirmed'").run();
    db.query("UPDATE watches SET renew_ms=NULL WHERE watch_id='peer-renewal'").run();
    await inspect();
    assert.equal(quietInputs(parent).length,2,'a gap without renewal brings back ordinary reminders');
    console.log('multiple peer watches preserve the usable observation and recovery episode');
    console.log('busy Mac watch and nonblocking quiet scan passed');
    console.log('peer watch wait fixture passed');
  }finally{listener.stop(true);}
  assert.deepEqual(errors,[]);
  console.log('thread post clock fixture passed');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
process.exit(0);
