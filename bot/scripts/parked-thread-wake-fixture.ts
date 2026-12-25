// Replays 2026-12-24/25, concierge:12233 (Mac Studio compute thread): its last request there finished completed at
// 02:31, it ended its turn at 02:40 with one choice card for Tejas, and it did nothing for 94 minutes although other work
// in the thread did not depend on him. Checks that a settled request in a still-open thread wakes its idle holder exactly
// once, an hour after the later of the final reply and the holder's last turn, and in none of the cases where the thread
// has moved on, and that the wake rings no phone.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {REQUEST_STANDING_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch=mkdtempSync(join(tmpdir(),'concierge-parked-thread-wake-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=REQUEST_STANDING_TEST_AUTHORIZATION;

const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},
  {SessionOwner},{SessionCommunicationCoordinator},{nativeRunId,updateSessionMetadata},{topicsCommand},{PARKED_WAKE_MS}]=await Promise.all([
  import('../src/state'),import('../src/session-owner'),import('../src/session-communication'),import('../src/session-inputs'),import('../src/session-topics'),import('../src/request-standing')]);

const errors:unknown[]=[];
const MINUTE=60_000,HOUR=60*MINUTE;
// Virtual time starts after the ledger's real creation times, so the router's own first message predates the settle.
let clock=Math.ceil((Date.now()+5*60_000)/MINUTE)*MINUTE;
const owner=new SessionOwner({available:()=>true,wake:()=>{},stop:async()=>false,steer:()=>false},scratch);
const communication=new SessionCommunicationCoordinator({owner,now:()=>clock,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
owner.communication=communication;

function run(){
  const claim=claimNextQueuedTurn('parked-thread-wake-fixture');
  assert.ok(claim);
  assert.equal(markTurnProviderAdmissionIntended(claim.turn_id,'parked-thread-wake-fixture',claim.dispatch_attempt),true);
  acknowledgeTurnProviderInput(claim.turn_id,'parked-thread-wake-fixture',claim.dispatch_attempt,[]);
  return {turnId:claim.turn_id,sessionId:claim.session_id,inputId:claim.accepted_input_id!,source:{input_id:claim.accepted_input_id!,run_id:nativeRunId(claim.turn_id)}};
}
const parkedInputs=(requestId:string)=>(db.query("SELECT id,session_id FROM session_inputs WHERE id LIKE ? AND id NOT LIKE '%:session:%'").all(`request-parked:${requestId}%`) as {id:string;session_id:number}[]);
const scan=async()=>{
  const live=communication as any;live.stopped=false;
  try{await live.scanParkedThreads();await communication.idle();}finally{live.stopped=true;}
};
const sqlTime=(ms:number)=>new Date(ms).toISOString().slice(0,19).replace('T',' ');
const endTurns=(sessionId:number,at:number)=>db.query("UPDATE turns SET status='done',ended_at=? WHERE session_id=? AND status IN ('queued','running','delivering')").run(sqlTime(at),sessionId);
const asking=async(input:Parameters<typeof communication.ask>[0])=>{
  const live=communication as any;live.stopped=false;
  try{const sent=await communication.ask(input);await communication.idle();return sent;}finally{live.stopped=true;}
};
const phoneNotices=()=>(db.query("SELECT (SELECT count(*) FROM inbox_thread_notifications)+(SELECT count(*) FROM session_owner_events WHERE event_id LIKE 'needs_you:requested:%' OR kind LIKE '%notif%') AS n").get() as {n:number}).n;

try {
  communication.start();await communication.idle();
  const inbox=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat',firstInput:{text:'Parked thread fixture'}});
  updateSessionMetadata(Number(inbox.session.id.slice(10)),{inbox:true});
  const router=run();
  const root=router.inputId;
  const actor={sessionId:router.sessionId,turnId:router.turnId,inputId:root,runId:router.source.run_id};
  const area=topicsCommand(actor,{verb:'area.create',action_id:'area',name:'Parked thread fixture'}).area;
  const topic=topicsCommand(actor,{verb:'create',action_id:'topic',title:'Mac Studio compute',roots:[root],area_ids:[area.id]}) as any;
  const topicId=(db.query('SELECT topic_id FROM inbox_topic_roots WHERE root_input_id=?').get(root) as {topic_id:string}).topic_id;
  void topic;
  const create=async()=>{const made=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat'});return {id:Number(made.session.id.slice(10)),address:made.session.address};};
  // One request in the thread, finished at the current clock and left with its holder idle since `idleAt`.
  const settled=async(label:string,disposition:'completed'|'needs_decision'|'failed',idleAfterMs=9*MINUTE)=>{
    const holder=await create();
    const sent=await asking({source:router.source,action_id:`parked-${label}`,address:holder.address,thread:root,transcriptCorrections:[],summary:`Work ${label}`,text:`Do ${label}.`,requestedEffect:'work'});
    const requestId=sent.request_id as string;
    const outcome=disposition==='failed'?'failed':disposition==='needs_decision'?'decision_needed':'answered';
    db.query("UPDATE session_communication_requests SET created_at_ms=?,status='settled',outcome=? WHERE request_id=?").run(clock-5*MINUTE,outcome,requestId);
    db.query("INSERT INTO session_communication_events(event_id,request_id,kind,action_key,payload_json,created_at_ms) VALUES(?,?,'final',NULL,?,?)")
      .run(`final-${label}`,requestId,JSON.stringify({text:'Done.',workDisposition:disposition,outcome}),clock);
    endTurns(holder.id,clock+idleAfterMs);
    (communication as any).parkedChecks.clear();
    return {holder,requestId};
  };
  const tick=async(ms:number)=>{clock+=ms;await scan();};
  (communication as any).stopped=true;
  const noticesBefore=phoneNotices();

  // The 12233 shape: settled 02:31, holder's last turn ended 02:40, nothing until 04:14.
  const settleAt=clock;
  const main=await settled('main','completed');
  await tick(68*MINUTE); // 03:39
  assert.deepEqual(parkedInputs(main.requestId),[],'03:39 is 59 minutes after the holder\'s last turn: no wake');
  await tick(2*MINUTE); // 03:41
  const wakes=parkedInputs(main.requestId);
  assert.deepEqual(wakes.map(input=>({id:input.id,session:input.session_id})),[{id:`request-parked:${main.requestId}`,session:main.holder.id}],'03:41: exactly one wake, to the holder');
  const text=JSON.parse((db.query('SELECT payload_json FROM session_inputs WHERE id=?').get(wakes[0]!.id) as {payload_json:string}).payload_json).text as string;
  assert.match(text,/still open.*ended completed at \d\d:\d\d UTC.*run nothing for 61 minutes.*not waiting on Tejas.*sessions post --thread \S+ --keep-working --action-id/s);
  await tick(9*MINUTE);await tick(20*MINUTE); // 03:50, 04:10
  assert.equal(parkedInputs(main.requestId).length,1,'later scans send nothing more');
  assert.ok((db.query('SELECT parked_woken_at_ms AS at FROM session_communication_requests WHERE request_id=?').get(main.requestId) as {at:number|null}).at!==null);

  // The holder runs the wake's turn and says nothing else remains: no further wake, however long it then idles.
  db.query("UPDATE turns SET status='cancelled' WHERE status='queued' AND session_id<>?").run(main.holder.id);
  const wakeTurn=run();assert.equal(wakeTurn.sessionId,main.holder.id);assert.equal(wakeTurn.inputId,wakes[0]!.id);
  (communication as any).stopped=false;
  communication.post({source:wakeTurn.source,action_id:'nothing-else',thread:root,text:'Nothing else remains: the rest waits on the lid test.',keep_working:true});
  (communication as any).stopped=true;
  endTurns(main.holder.id,clock);
  (communication as any).parkedChecks.clear();
  await tick(2*HOUR);await tick(3*HOUR);
  assert.equal(parkedInputs(main.requestId).length,1,'one wake per settled request, ever');

  // Cases that give no wake. Each request is settled now, its holder idle since 9 minutes later, scanned past the hour.
  const quiet=async(name:string,mutate:(request:{holder:{id:number};requestId:string})=>Promise<(()=>void)|void>|((()=>void)|void))=>{
    const made=await settled(name,'completed');
    const undo=await mutate(made);
    await tick(70*MINUTE);
    assert.deepEqual(parkedInputs(made.requestId),[],`${name}: no wake`);
    if(undo)undo();
    (communication as any).parkedChecks.clear();
  };
  await quiet('topic-closed',()=>{db.query("UPDATE inbox_topics SET state='closed' WHERE topic_id=?").run(topicId);return()=>{db.query("UPDATE inbox_topics SET state='open' WHERE topic_id=?").run(topicId);};});
  await quiet('holder-running',made=>{db.query("UPDATE turns SET status='running',ended_at=NULL WHERE session_id=?").run(made.holder.id);return()=>endTurns(made.holder.id,clock);});
  await quiet('tejas-wrote',()=>{
    const id=`human-after-${randomUUID()}`;
    db.query("INSERT INTO session_inputs(id,session_id,scope,action_id,kind,origin,payload_json,created_at) VALUES(?,?,?,?,'input','human',?,?)").run(id,router.sessionId,`scope-${id}`,id,JSON.stringify({text:'Also check the second one.'}),sqlTime(clock+MINUTE));
    db.query('INSERT INTO inbox_topic_roots(root_input_id,topic_id,placed_at) VALUES(?,?,?)').run(id,topicId,new Date(clock+MINUTE).toISOString());
    return()=>{db.query('DELETE FROM inbox_topic_roots WHERE root_input_id=?').run(id);};
  });
  // Control: the same shape without any of those conditions wakes, including a request that ended waiting on his decision.
  const control=await settled('control','needs_decision');
  await tick(70*MINUTE);
  assert.equal(parkedInputs(control.requestId).length,1,'a request waiting on his decision wakes its idle holder too');
  assert.match(JSON.parse((db.query('SELECT payload_json FROM session_inputs WHERE id=?').get(`request-parked:${control.requestId}`) as {payload_json:string}).payload_json).text as string,/waiting on Tejas's decision/);
  const failed=await settled('latest-failed','failed');
  await tick(70*MINUTE);
  assert.deepEqual(parkedInputs(failed.requestId),[],'a failed request is the hourly clock\'s business, not this wake\'s');
  const open=await asking({source:router.source,action_id:'parked-still-open',address:(await create()).address,thread:root,transcriptCorrections:[],summary:'Work open',text:'Do open.',requestedEffect:'work'});
  await tick(70*MINUTE);
  assert.deepEqual(parkedInputs(open.request_id as string),[],'an open request is the hourly clock\'s business');
  // A newer request in the topic: the earlier settled one gets nothing even though its holder idled for an hour.
  const older=await settled('older','completed');
  await asking({source:router.source,action_id:'parked-newer',address:(await create()).address,thread:root,transcriptCorrections:[],summary:'Work newer',text:'Do newer.',requestedEffect:'work'});
  (communication as any).parkedChecks.clear();
  await tick(70*MINUTE);
  assert.deepEqual(parkedInputs(older.requestId),[],'a newer request was dispatched in the topic');

  assert.equal(phoneNotices(),noticesBefore,'no wake created a phone notification');
  assert.ok(clock>settleAt+PARKED_WAKE_MS);
  assert.deepEqual(errors,[]);
  console.log('parked thread wake fixture passed');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
process.exit(0);
