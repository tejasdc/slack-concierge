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

const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},
  {SessionOwner},{SessionCommunicationCoordinator},{nativeRunId,updateSessionMetadata},{topicsCommand},{requestStanding,requestThreadPostMs,HOLD_WAKE_MS,QUIET_WAKE_MS},{STILL_WAITING_AFTER_MS}]=await Promise.all([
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
  topicsCommand(actor,{verb:'create',action_id:'topic',title:'Followed thread',roots:[root],area_ids:[area.id]});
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
  assert.deepEqual(errors,[]);
  console.log('thread post clock fixture passed');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
process.exit(0);
