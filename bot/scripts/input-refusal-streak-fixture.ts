// Codex session concierge:8245 finished every turn since 2026-11-13 without acknowledging its input,
// yet search still showed it as able to take messages. Checks the derived three-in-a-row state:
// the view says it cannot take messages, an agent's ask is refused, his own message is still accepted,
// and one acknowledged turn clears it.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {INPUT_REFUSAL_STREAK_TEST_AUTHORIZATION} from '../src/test-authorizations';
import {modelCatalogue} from '../src/aliases';

const scratch=mkdtempSync(join(tmpdir(),'concierge-input-refusal-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=INPUT_REFUSAL_STREAK_TEST_AUTHORIZATION;

const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput,getSessionById},
  {SessionOwner,sessionAddress},{SessionCommunicationCoordinator},{createNativeSession,nativeRunId,updateSessionMetadata},{inputRefusalStreak}]=await Promise.all([
  import('../src/state'),import('../src/session-owner'),import('../src/session-communication'),import('../src/session-inputs'),import('../src/request-standing')]);

const errors:unknown[]=[];
const owner=new SessionOwner({available:()=>true,wake:()=>{},stop:async()=>false,steer:()=>false,
  capabilities:()=>({models:modelCatalogue('codex').map(model=>model.id)})},scratch);
const communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
owner.communication=communication;

let tick=0;
type Kind='refused'|'acknowledged'|'cancelled'|'never-reached'|'stopped';
// refused: parked with its text; cancelled: closed after the provider started, text overwritten (8245's
// real state); never-reached: no provider turn; stopped: provider turn, Stop requested before acknowledgement.
function turn(sessionId:number,kind:Kind){
  const stamp=`2026-11-1${++tick%10} 10:00:00`;
  const text=kind==='refused'?'CODEX_INPUT_NOT_ACKNOWLEDGED: Codex completed native turn t without acknowledging the input.':'closed';
  const status=kind==='refused'?'parked':kind==='cancelled'?'cancelled':'done';
  const providerTurn=['cancelled','stopped','acknowledged'].includes(kind)?`provider-turn-${sessionId}-${tick}`:null;
  return Number(db.query(`INSERT INTO turns(session_id,slack_user_msg_ts,user_text,agent_text,status,started_at,ended_at,
      provider_input_acknowledged_at,provider_turn_id,stop_requested_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .run(sessionId,`fixture-${sessionId}-${tick}`,'work',text,status,stamp,stamp,kind==='acknowledged'?stamp:null,providerTurn,
      kind==='stopped'?stamp:null).lastInsertRowid);
}
const make=(title:string)=>createNativeSession('codex',{title,summary:undefined,purpose:'chat',origin:'native'});
const view=(id:number)=>owner.view(getSessionById(id)!) as any;
const planFor=(id:number)=>(db.query("EXPLAIN QUERY PLAN SELECT id FROM turns INDEXED BY turns_session_latest WHERE session_id=? AND status IN ('done','parked','error','cancelled') ORDER BY id DESC LIMIT 200").all(id) as any[]).map(r=>r.detail).join(' | ');

try{
  communication.start();await communication.idle();

  const two=make('two refusals');turn(two.id,'refused');turn(two.id,'refused');
  assert.equal(inputRefusalStreak(db,two.id),null,'two in a row is not marked');
  assert.equal(view(two.id).capabilities.send,true);
  assert.equal(view(two.id).inputRefused,null);assert.equal(view(two.id).messageableForAgents,true);

  const three=make('three refusals');const first=turn(three.id,'refused');turn(three.id,'cancelled');const last=turn(three.id,'refused');
  const marked=view(three.id);
  assert.equal(marked.capabilities.send,true,'his composer stays usable');assert.equal(marked.messageableForAgents,false);
  assert.doesNotMatch(String(marked.capabilities.reason),/Cannot take messages/,'the composer-visible reason is not overloaded');
  assert.match(marked.inputRefused.reason,/Cannot take messages: its last 3 turns since 2026-11-\d\d ended without taking their input/);
  assert.match(marked.inputRefused.reason,/codex-recover/);
  assert.deepEqual(marked.inputRefused&&{count:marked.inputRefused.count,lastTurnId:marked.inputRefused.lastTurnId},{count:3,lastTurnId:last});
  assert.ok(first<last&&typeof marked.inputRefused.since==='string');
  assert.match(planFor(three.id),/turns_session_latest/,'the streak reads the existing session index');

  const mixed=make('acknowledged in the middle');turn(mixed.id,'refused');turn(mixed.id,'acknowledged');turn(mixed.id,'refused');turn(mixed.id,'refused');
  assert.equal(inputRefusalStreak(db,mixed.id),null,'an acknowledged turn among the latest three breaks it');
  assert.equal(view(mixed.id).capabilities.send,true);

  // Text overwritten by closing still counts when the provider started; turns that never reached it, and a Stop, are skipped.
  const durable=make('durable columns');turn(durable.id,'cancelled');turn(durable.id,'never-reached');turn(durable.id,'stopped');turn(durable.id,'cancelled');
  assert.equal(inputRefusalStreak(db,durable.id),null,'two counted turns, the skipped ones are not counted');
  turn(durable.id,'cancelled');
  assert.equal(inputRefusalStreak(db,durable.id)?.count,3,'skipped turns neither count nor break the streak');
  assert.equal(view(durable.id).messageableForAgents,false);

  const deep=make('older acknowledged turns');for(let i=0;i<3;i++)turn(deep.id,'acknowledged');for(let i=0;i<3;i++)turn(deep.id,'cancelled');
  assert.equal(inputRefusalStreak(db,deep.id)?.count,3,'older acknowledged turns do not hide a new streak');
  turn(deep.id,'acknowledged');
  assert.equal(inputRefusalStreak(db,deep.id),null,'a newer acknowledged turn clears it');

  // An agent's ask is refused before anything is admitted; a human message is still accepted.
  await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat',firstInput:{text:'Asker'}});
  const claim=claimNextQueuedTurn('refusal-fixture')!;
  assert.ok(claim);
  assert.equal(markTurnProviderAdmissionIntended(claim.turn_id,'refusal-fixture',claim.dispatch_attempt),true);
  acknowledgeTurnProviderInput(claim.turn_id,'refusal-fixture',claim.dispatch_attempt,[]);
  const source={input_id:claim.accepted_input_id!,run_id:nativeRunId(claim.turn_id)};
  const before=(db.query('SELECT count(*) AS n FROM session_communication_requests').get() as {n:number}).n;
  const address=sessionAddress(getSessionById(three.id)!);
  await assert.rejects(()=>communication.ask({source,action_id:'ask-refusing',address,text:'Do this work',summary:'Work',requestedEffect:'work'}) as Promise<unknown>,
    /Cannot take messages: its last 3 turns/);
  assert.equal((db.query('SELECT count(*) AS n FROM session_communication_requests').get() as {n:number}).n,before,'nothing was admitted');
  const okAddress=sessionAddress(getSessionById(two.id)!);
  assert.ok((await communication.ask({source,action_id:'ask-fine',address:okAddress,text:'Do this work',summary:'Work',requestedEffect:'work'}) as {request_id:string}).request_id,
    'an unmarked session still takes an ask');

  assert.equal(owner.canSend(getSessionById(three.id)!),true,'delivery, recovery and handoff still see a messageable session');
  const human=owner.submit(`concierge:${three.id}`,{clientActionId:randomUUID(),text:'Are you there?'}) as any;
  assert.ok(human.operation,'his own message is accepted');

  // The next turn that takes its input clears it by itself.
  turn(three.id,'acknowledged');
  assert.equal(inputRefusalStreak(db,three.id),null);
  assert.equal(view(three.id).capabilities.send,true);assert.equal(view(three.id).inputRefused,null);

  // A longer streak counts its full length.
  const long=make('thirteen refusals');for(let i=0;i<13;i++)turn(long.id,'refused');
  assert.equal(view(long.id).inputRefused.count,13);

  // An exact model refused by Codex takes no new turn. A superseded but supported model still does.
  const unavailable=createNativeSession('codex',{title:'Retained Codex binding',purpose:'chat',origin:'native',
    model:'gpt-5.6-sol',explicitThinkingModelChoice:'gpt-5.6-sol'});
  const bindingAddress=sessionAddress(unavailable),sessionId=`concierge:${unavailable.id}`;
  const newAsk={source,action_id:'ask-unavailable-binding',address:bindingAddress,
    text:'New informational question',summary:'Check model admission',requestedEffect:'informational' as const};
  const newMessage={clientActionId:randomUUID(),text:'New direct message'};
  const counts=()=>db.query(`SELECT (SELECT count(*) FROM session_communication_requests) AS requests,
    (SELECT count(*) FROM session_inputs) AS inputs,(SELECT count(*) FROM turns) AS turns`).get();
  const beforeUnavailable=counts();
  assert.equal(view(unavailable.id).capabilities.send,false);
  assert.equal(view(unavailable.id).messageableForAgents,false);
  assert.match(view(unavailable.id).capabilities.reason,/GPT-5.6 Sol.*Model for next turn/);
  assert.equal(owner.canSend(unavailable),true,'accepted inputs keep their dispatch predicate');
  await assert.rejects(()=>communication.ask(newAsk),{code:'CODEX_MODEL_UNAVAILABLE'});
  assert.throws(()=>owner.submit(sessionId,newMessage),{code:'CODEX_MODEL_UNAVAILABLE'});
  assert.deepEqual(counts(),beforeUnavailable,'refusal leaves no request, input or turn');
  assert.equal(view(unavailable.id).model,'gpt-5.6-sol','refusal preserves the chosen model');
  owner.action(sessionId,{clientActionId:randomUUID(),action:{kind:'model',value:'gpt-6.2-sol'}});
  assert.equal(view(unavailable.id).capabilities.send,true);
  const admitted=await communication.ask(newAsk) as {request_id:string};
  updateSessionMetadata(unavailable.id,{model:'gpt-5.6-sol'});
  assert.equal((await communication.ask(newAsk) as {request_id:string}).request_id,admitted.request_id,
    'accepted idempotent retries still return the original receipt');
  const supported=createNativeSession('codex',{title:'Older offered model',purpose:'chat',origin:'native',model:'gpt-5.6-luna'});
  assert.equal(view(supported.id).capabilities.send,true);
  assert.ok((await communication.ask({...newAsk,address:sessionAddress(supported),action_id:'ask-older-offered'}) as {request_id:string}).request_id);

  assert.deepEqual(errors,[]);
  console.log('input refusal streak fixture: three unacknowledged turns refuse agent asks and show why; his message and one acknowledged turn behave');
}finally{
  await communication.stop?.();
  rmSync(scratch,{recursive:true,force:true});
}
