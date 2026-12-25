import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const scratch=mkdtempSync(join(tmpdir(),'concierge-startup-recovery-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');

const {db,recoverUnsettledSteeringMessages}=await import('../src/state');
const inputs=await import('../src/session-inputs');
const {SessionExecutionHost}=await import('../src/session-execution-host');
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
  assert.equal((db.query("SELECT count(*) AS n FROM turn_steering_messages WHERE status='failed'").get() as {n:number}).n,10003);
  assert.deepEqual(candidates(),[]);
  assert.equal(inputs.recoverUnsentAntigravityInputs(),0);
  host.recoverOutsideWaitingInputs();
  assert.equal(wakes,1);
  const plan=db.query('EXPLAIN QUERY PLAN SELECT input_id FROM native_unsent_recovery WHERE session_id=?')
    .all(outside.id) as {detail:string}[];
  assert(plan.some(row=>row.detail.includes('native_unsent_recovery_session')&&row.detail.includes('session_id=?')));
  console.log('Startup custody fixture passed: exact unsent recovery, uncertain placement, rollback, and zero candidates across 10,000 superseded failures.');
} finally {
  db.close();
  rmSync(scratch,{recursive:true,force:true});
}
