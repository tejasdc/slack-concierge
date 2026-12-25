import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const scratch=mkdtempSync(join(tmpdir(),'concierge-startup-recovery-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');

const {db,markTurnSteeringMessageSending,recoverUnsettledSteeringMessages}=await import('../src/state');
const inputs=await import('../src/session-inputs');
const {SessionExecutionHost}=await import('../src/session-execution-host');
const {auditUndeliveredReturns}=await import('../src/session-return-audit');
try{
  const outside=inputs.createNativeSession('codex',{title:'Outside',summary:undefined,outside:true});
  const google=inputs.createNativeSession('antigravity',{title:'Google',summary:undefined});
  const retain=(id:string,sessionId:number)=>inputs.retainSessionInput({id,sessionId,scope:'fixture',
    actionId:id,kind:'input',origin:'human',payload:{text:id}}).input;
  const running=(id:string,sessionId:number)=>{
    const turnId=inputs.enqueueSessionInput(retain(id,sessionId).id).turn_id!;
    db.query("UPDATE turns SET status='running' WHERE id=?").run(turnId);
    return turnId;
  };
  const googleTurn=running('google-turn',google.id);
  const outsideTurn=running('outside-turn',outside.id);
  const steering=inputs.attachSessionSteering(retain('definitely-unsent',google.id).id,googleTurn);
  const ambiguous=inputs.attachSessionSteering(retain('uncertain',google.id).id,googleTurn);
  const waiting=inputs.attachSessionSteering(retain('outside-unsent',outside.id).id,outsideTurn);
  db.query("UPDATE turn_steering_messages SET status='sending' WHERE id=?").run(ambiguous.steering_id);
  assert.deepEqual(recoverUnsettledSteeringMessages(()=>false),{failed:2,ambiguous:1});

  const candidates=()=>db.query('SELECT input_id FROM native_unsent_recovery ORDER BY input_id').all()
    .map(row=>(row as {input_id:string}).input_id);
  assert.deepEqual(candidates(),[steering.id,waiting.id]);
  // An interrupted pull can leave the same input detached. Its latest failed attempt remains
  // recoverable, while the message that might have reached the provider keeps its placement.
  db.query('UPDATE session_inputs SET turn_id=NULL,steering_id=NULL WHERE id=?').run(steering.id);
  assert.deepEqual(candidates(),[steering.id,waiting.id]);
  assert.equal(inputs.recoverUnsentAntigravityInputs(),1);
  assert.equal(inputs.recoverUnsentAntigravityInputs(),0);
  const queued=inputs.getAcceptedSessionInput(steering.id)!;
  assert.notEqual(queued.turn_id,googleTurn);
  assert.equal(queued.steering_id,null);
  assert.equal(inputs.getAcceptedSessionInput(ambiguous.id)!.steering_id,ambiguous.steering_id);

  let wakes=0;
  const host=Object.create(SessionExecutionHost.prototype) as SessionExecutionHost;
  Object.assign(host,{options:{wake:()=>{wakes++;}}});
  host.recoverOutsideWaitingInputs();
  assert.equal(wakes,1);
  assert.notEqual(inputs.getAcceptedSessionInput(waiting.id)!.turn_id,outsideTurn);
  assert.equal(inputs.getAcceptedSessionInput(waiting.id)!.steering_id,null);

  const canceled=inputs.retainSessionInput({id:'canceled-target',sessionId:google.id,scope:'fixture-agent',
    actionId:'canceled-target',kind:'input',origin:'agent',requestId:'cancel-request',payload:{text:'Canceled target'}}).input;
  const canceledAttempt=inputs.attachSessionSteering(canceled.id,googleTurn);
  const source=inputs.getAcceptedSessionInput('outside-turn')!;
  const request=db.query(`INSERT INTO session_communication_requests(request_id,source_input_id,source_turn_id,source_session_id,
      target_session_id,target_input_id,action_id,payload_json,payload_hash,due_at_ms,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  request.run('cancel-request',source.id,outsideTurn,outside.id,google.id,canceled.id,'cancel-request','{}','test',0,Date.now());
  db.query("UPDATE session_communication_requests SET outcome='canceled' WHERE request_id='cancel-request'").run();
  assert.throws(()=>markTurnSteeringMessageSending(canceledAttempt.steering_id!),/could not enter sending state/);
  recoverUnsettledSteeringMessages(()=>false);
  assert.deepEqual(candidates(),[]);
  assert.equal(inputs.recoverUnsentSteeredInput(canceled.id)!.steering_id,canceledAttempt.steering_id);
  const delivered:string[]=[];
  Object.assign(host,{steer:(input:{id:string})=>{
    delivered.push(input.id);
    return inputs.attachSessionSteering(input.id,googleTurn).steering_id!==null;
  }});
  const pull=host as unknown as {pullWaitingInputs(sessionId:number):void};
  pull.pullWaitingInputs(google.id);
  assert(!delivered.includes(canceled.id));
  assert.equal((db.query('SELECT count(*) AS n FROM turn_steering_messages WHERE accepted_input_id=?').get(canceled.id) as {n:number}).n,1);
  const notice=inputs.retainSessionInput({id:'cancel-notice',sessionId:google.id,scope:'fixture-service',
    actionId:'cancel-notice',kind:'input',origin:'service',requestId:'cancel-request',payload:{text:'Control receipt'}}).input;
  assert(inputs.enqueueSessionInput(notice.id).turn_id);

  const settled=inputs.attachSessionSteering(retain('settled',google.id).id,googleTurn);
  const fail=db.query("UPDATE turn_steering_messages SET status='failed' WHERE id=?");
  fail.run(settled.steering_id);
  assert.deepEqual(candidates(),[settled.id]);
  assert.throws(()=>db.transaction(()=>{
    db.query("UPDATE session_inputs SET receipt_json='{\"state\":\"completed\"}' WHERE id=?").run(settled.id);
    assert.deepEqual(candidates(),[]);
    throw new Error('forced rollback');
  })(),/forced rollback/);
  assert.deepEqual(candidates(),[settled.id]);
  db.query("UPDATE session_inputs SET receipt_json='{\"state\":\"completed\"}' WHERE id=?").run(settled.id);
  assert.deepEqual(candidates(),[]);

  db.transaction(()=>{
    const attempt=db.query(`INSERT INTO turn_steering_messages(turn_id,user_text,replay_text,status,accepted_input_id)
      VALUES(?, 'fixture','fixture',?,?)`);
    const place=db.query('UPDATE session_inputs SET turn_id=?,steering_id=? WHERE id=?');
    for(let i=0;i<10000;i++){
      const id=`fixture-history-${i}`,turn=i%2?googleTurn:outsideTurn,sessionId=i%2?google.id:outside.id;
      retain(id,sessionId);
      const failed=attempt.run(turn,'failed',id).lastInsertRowid;
      place.run(turn,failed,id);
      const sent=attempt.run(turn,'sent',id).lastInsertRowid;
      place.run(turn,sent,id);
    }
  })();
  assert.equal((db.query("SELECT count(*) AS n FROM turn_steering_messages WHERE status='failed'").get() as {n:number}).n,10004);
  assert.deepEqual(candidates(),[]);
  assert.equal(inputs.recoverUnsentAntigravityInputs(),0);
  host.recoverOutsideWaitingInputs();
  assert.equal(wakes,1);
  const plan=db.query('EXPLAIN QUERY PLAN SELECT input_id FROM native_unsent_recovery WHERE session_id=?')
    .all(outside.id) as {detail:string}[];
  assert(plan.some(row=>row.detail.includes('native_unsent_recovery_session')&&row.detail.includes('session_id=?')));
  const receiving=inputs.enqueueSessionInput(retain('received-return',outside.id).id);
  request.run('finished-request',source.id,outsideTurn,outside.id,google.id,canceled.id,'finished-request','{}','test',0,Date.now());
  db.query("UPDATE session_communication_requests SET outcome='answered' WHERE request_id='finished-request'").run();
  db.query(`INSERT INTO session_peer_requests(request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,payload_json,
    payload_hash,remote_session_id,remote_address,remote_operation_id,outcome,due_at_ms,created_at_ms)
    VALUES('past-peer','fixture',?,?,?,'past-peer','{}','fixture','1','peer/1','past-peer','answered',0,?)`)
    .run(outside.id,outsideTurn,source.id,Date.now());
  db.transaction(()=>{
    const localEvent=db.query(`INSERT INTO session_communication_events(event_id,request_id,kind,payload_json,status,accepted_input_id,created_at_ms)
      VALUES (?,'finished-request','progress','{"stalled":1}','retained',?,?)`);
    const peerEvent=db.query(`INSERT INTO session_peer_events(event_id,request_id,kind,payload_json,status,accepted_input_id,created_at_ms)
      VALUES (?,'past-peer','progress','{"stalled":1}','received',?,?)`);
    for(let i=0;i<10000;i++)
      (i%2?localEvent:peerEvent).run(`history-event-${i}`,`fixture-history-${i}`,Date.now());
  })();
  assert.deepEqual(db.query('SELECT event_id FROM pending_return_audit').all(),[]);
  assert.deepEqual(db.query(`SELECT rowid FROM session_communication_events INDEXED BY session_communication_events_pending_delivery
    WHERE status NOT IN ('received','retained') ORDER BY rowid LIMIT 1`).all(),[]);
  assert.deepEqual(inputs.recoverProviderRefusalContinuations(),[]);
  assert.deepEqual(inputs.recoverProviderRefusalContinuations(),[]);
  db.query(`INSERT INTO session_communication_events(event_id,request_id,kind,payload_json,status,accepted_input_id,created_at_ms)
    VALUES ('finished-return','finished-request','final','{}','received',?,?)`).run(receiving.id,Date.now());
  assert.deepEqual(db.query('SELECT event_id FROM pending_return_audit').all(),[]);
  db.query("UPDATE turns SET status='error' WHERE id=?").run(receiving.turn_id);
  assert.deepEqual(db.query('SELECT event_id FROM pending_return_audit').all(),[{event_id:'finished-return'}]);
  assert.deepEqual(db.query('SELECT input_id FROM startup_attention').all(),[{input_id:receiving.id}]);
  inputs.recordSessionInputAttention(receiving.id);
  assert.deepEqual(db.query('SELECT input_id FROM startup_attention').all(),[]);
  await auditUndeliveredReturns();
  assert.deepEqual(db.query('SELECT event_id FROM pending_return_audit').all(),[]);
  assert(db.query("SELECT 1 FROM session_owner_events WHERE event_id='return_unhandled:finished-return'").get());
  console.log('Startup custody fixture passed: cancellation, uncertain placement, rollback, attention, and zero outstanding probes across 10,000 steering and return history rows.');
} finally {
  db.close();
  rmSync(scratch,{recursive:true,force:true});
}
