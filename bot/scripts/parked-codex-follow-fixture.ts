// Replays docs/incidents/2026-11-12-codex-connection-loss-parked-unsent-turns.md offline: Codex turns
// that parked as "outcome unknown" while Concierge kept running had their run record released at
// once, so the minute sweep never took them back and they waited for an agent to notice. The sweep
// must now take back a recently parked Codex turn without anyone touching it, two per sweep, and
// stop after a few tries. Scratch ledger only.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PARKED_CODEX_FOLLOW_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch=mkdtempSync(join(tmpdir(),'concierge-parked-codex-follow-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=PARKED_CODEX_FOLLOW_TEST_AUTHORIZATION;

const [{db,claimNextQueuedTurn,parkRunningTurnAfterProviderFailure},{createNativeSession,retainSessionInput,enqueueSessionInput},
  {retainExecutionIntent,releaseExecution,claimAdoptableExecutions,PARKED_CODEX_PER_SWEEP,PARKED_CODEX_FOLLOW_LIMIT}]=await Promise.all([
  import('../src/state'),import('../src/session-inputs'),import('../src/executions')]);

const OWNER='parked-codex-follow-fixture';
async function parkedCodexTurn(name:string){
  const session=createNativeSession('codex',{title:name,summary:undefined,purpose:'develop',origin:'native'});
  db.query('UPDATE sessions SET agent_session_uuid=? WHERE id=?').run(`thread-${name}`,session.id);
  const input=retainSessionInput({id:name,sessionId:session.id,scope:'fixture',actionId:name,kind:'input',origin:'agent',payload:{text:name}}).input;
  enqueueSessionInput(input.id);
  const claim=claimNextQueuedTurn(OWNER)!;
  db.query('UPDATE turns SET provider_admission_intended_at=CURRENT_TIMESTAMP WHERE id=?').run(claim.turn_id);
  const executionId=`execution-${name}`;
  retainExecutionIntent({executionId,turnId:claim.turn_id,dispatchAttempt:claim.dispatch_attempt,sessionId:session.id,provider:'codex',
    directory:'',coordinatorInstanceId:OWNER,supervisor:'codex-daemon',processor:{run:{}}});
  // What the 2026-11-12 turns did: the connection closed, the turn parked as possibly sent, and its
  // run record was released when the run returned.
  assert.equal(parkRunningTurnAfterProviderFailure({turnId:claim.turn_id,ownerInstanceId:OWNER,dispatchAttempt:claim.dispatch_attempt,
    failureClass:'parked_ambiguous',error:'Codex app-server WebSocket closed.'}),true);
  await releaseExecution(db.query('SELECT * FROM executions WHERE execution_id=?').get(executionId) as any);
  return {turnId:claim.turn_id,executionId};
}
const sweep=()=>claimAdoptableExecutions({instanceId:'sweeper',isOwnerAlive:()=>false,onlyParked:true});

try{
  // A retained Stop can arrive after the parked candidate was observed but before its atomic
  // claim. Both the selection predicate and the claim itself must leave it parked.
  const boundary=await parkedCodexTurn('stop-boundary');
  db.query("UPDATE executions SET state='live' WHERE execution_id=?").run(boundary.executionId);
  const boundaryExecution=db.query('SELECT * FROM executions WHERE execution_id=?').get(boundary.executionId) as any;
  db.query('UPDATE turns SET stop_requested_at=CURRENT_TIMESTAMP WHERE id=?').run(boundary.turnId);
  assert.equal((await sweep()).adopted.some(a=>a.claim.turn_id===boundary.turnId),false,'parked selection honors retained Stop');
  assert.equal((db.query('SELECT status FROM turns WHERE id=?').get(boundary.turnId) as any).status,'parked');
  const {claimExecutionTurn}=await import('../src/executions');
  assert.equal(claimExecutionTurn(boundaryExecution,null,'racing-claimer',true),false,'atomic parked claim rechecks Stop');
  assert.equal((db.query('SELECT status FROM turns WHERE id=?').get(boundary.turnId) as any).status,'parked');

  const stopped=await parkedCodexTurn('stopped');
  db.query('UPDATE turns SET stop_requested_at=CURRENT_TIMESTAMP WHERE id=?').run(stopped.turnId);
  const parked=await Promise.all(['a','b','c'].map(parkedCodexTurn));
  const first=await sweep();
  assert.equal(PARKED_CODEX_PER_SWEEP,2);
  assert.deepEqual(first.adopted.map(a=>a.claim.turn_id),[parked[0]!.turnId,parked[1]!.turnId],'two per sweep, oldest first');
  for(const {turnId,executionId} of parked.slice(0,2)){
    assert.equal((db.query('SELECT status FROM turns WHERE id=?').get(turnId) as any).status,'running','taken back without anyone touching it');
    assert.equal((db.query('SELECT state FROM executions WHERE execution_id=?').get(executionId) as any).state,'live');
  }
  const second=await sweep();
  assert.deepEqual(second.adopted.map(a=>a.claim.turn_id),[parked[2]!.turnId],'the rest on the next sweep');
  assert.equal((db.query('SELECT status FROM turns WHERE id=?').get(stopped.turnId) as any).status,'parked','a turn he stopped stays parked');

  // A turn that keeps parking is taken back only a few times, then stays visibly parked.
  const {turnId,executionId}=parked[0]!;
  for(let tries=1;tries<=PARKED_CODEX_FOLLOW_LIMIT+1;tries++){
    const attempt=(db.query('SELECT dispatch_attempt FROM turns WHERE id=?').get(turnId) as any).dispatch_attempt;
    if((db.query('SELECT status FROM turns WHERE id=?').get(turnId) as any).status==='running'){
      assert.equal(parkRunningTurnAfterProviderFailure({turnId,ownerInstanceId:'sweeper',dispatchAttempt:attempt,
        failureClass:'parked_ambiguous',error:'still unknown'}),true);
      await releaseExecution(db.query('SELECT * FROM executions WHERE execution_id=?').get(executionId) as any);
    }
    const found=(await sweep()).adopted.map(a=>a.claim.turn_id).includes(turnId);
    assert.equal(found,tries<PARKED_CODEX_FOLLOW_LIMIT,`try ${tries}`);
  }
  // An exhausted acknowledged input is only a provider terminal observation. The peer renewal
  // request must remain open and neither its original receipt nor its dispatch can be rewritten.
  const {reconcileExhaustedCodexTerminal}=await import('../src/executions');
  const {nativeRunId,recordSessionEvent}=await import('../src/session-inputs');
  const {nativeInputClientMessageId}=await import('../src/native-result-identity');
  const {SETTLED_EXECUTION_SQL}=await import('../src/state');
  async function terminalFixture(name:string){
    const {turnId,executionId}=await parkedCodexTurn(name);
    const turn=db.query('SELECT session_id,accepted_input_id,dispatch_attempt FROM turns WHERE id=?').get(turnId) as any;
    const session=db.query('SELECT binding_generation,agent_session_uuid FROM sessions WHERE id=?').get(turn.session_id) as any;
    const requestId=`request-${name}`,providerTurnId=`provider-turn-${name}`,runId=nativeRunId(turnId);
    const admission={provider:'codex',inputId:turn.accepted_input_id,runId,bindingGeneration:session.binding_generation};
    db.query('UPDATE session_inputs SET request_id=?,receipt_json=? WHERE id=?').run(requestId,JSON.stringify({admission}),turn.accepted_input_id);
    db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,target_session_id,target_input_id,requested_effect,created_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(requestId,'server','origin','origin-input','origin-run',turn.session_id,turn.accepted_input_id,'work',Date.now());
    db.query(`UPDATE turns SET provider_turn_id=?,provider_started_at=CURRENT_TIMESTAMP,provider_input_acknowledged_at=CURRENT_TIMESTAMP WHERE id=?`).run(providerTurnId,turnId);
    recordSessionEvent({eventId:`provider-turn-attempt:${turnId}:1`,sessionId:turn.session_id,inputId:turn.accepted_input_id,turnId,
      kind:'provider_turn_attempt',payload:{provider:'codex',providerTurnId,dispatchAttempt:1}});
    db.query('UPDATE executions SET adoptions=? WHERE execution_id=?').run(PARKED_CODEX_FOLLOW_LIMIT,executionId);
    const item={turnId:providerTurnId,item:{type:'userMessage',id:`user-${name}`,clientId:nativeInputClientMessageId(turnId,1)}};
    return {turnId,executionId,requestId,providerTurnId,threadId:session.agent_session_uuid,item,accepted:turn.accepted_input_id};
  }
  const exact=await terminalFixture('terminal-exact');
  const methods:string[]=[];
  function history(fixture:typeof exact,extra:any[]=[],change?:()=>void,incomplete=false){
    return {connect:async()=>1,request:async(method:string,params:any)=>{
      methods.push(method);assert.equal(params.threadId,fixture.threadId);
      if(method==='thread/turns/list')return params.cursor
        ?{data:[{id:fixture.providerTurnId,status:'interrupted'}],nextCursor:null}
        :{data:[{id:'earlier',status:'completed'}],nextCursor:'next'};
      if(method==='thread/queue/list')return {data:[],nextCursor:null};
      if(method==='thread/read')return {thread:{id:fixture.threadId,status:{type:'notLoaded'}}};
      assert.equal(method,'thread/items/list');assert.equal(params.turnId,fixture.providerTurnId);
      if(change)change();
      return {data:[fixture.item,...extra],nextCursor:incomplete?'repeated':null};
    }} as any;
  }
  const receipt=db.query('SELECT receipt_json FROM session_inputs WHERE id=?').get(exact.accepted);
  const submissions=db.query('SELECT count(*) AS n FROM turns').get();
  assert.equal(await reconcileExhaustedCodexTerminal(exact.turnId,history(exact)),true);
  assert.deepEqual(methods,['thread/turns/list','thread/turns/list','thread/items/list','thread/queue/list','thread/read']);
  assert.deepEqual(db.query(`SELECT status,dispatch_attempt,provider_turn_id,(${SETTLED_EXECUTION_SQL}) AS settled FROM turns prerequisite WHERE id=?`).get(exact.turnId),
    {status:'interrupted',dispatch_attempt:1,provider_turn_id:exact.providerTurnId,settled:0});
  assert.deepEqual(db.query('SELECT closed_at_ms FROM session_peer_deliveries WHERE request_id=?').get(exact.requestId),{closed_at_ms:null});
  assert.deepEqual(db.query('SELECT receipt_json FROM session_inputs WHERE id=?').get(exact.accepted),receipt);
  assert.deepEqual(db.query('SELECT count(*) AS n FROM turns').get(),submissions);
  assert.equal(await reconcileExhaustedCodexTerminal(exact.turnId,history(exact)),false,'repeated observation is a no-op');
  assert.equal((db.query(`SELECT count(*) AS n FROM session_owner_events WHERE turn_id=? AND kind='codex_terminal_reconciliation'`).get(exact.turnId) as any).n,1);
  for(const [name,extra] of [['assistant',{type:'agentMessage'}],['tool',{type:'commandExecution'}],['unknown',{type:'futureEffect'}] ] as const){
    const fixture=await terminalFixture(`terminal-${name}`);
    assert.equal(await reconcileExhaustedCodexTerminal(fixture.turnId,history(fixture,[{turnId:fixture.providerTurnId,item:extra}])),false);
    assert.deepEqual(db.query('SELECT status FROM turns WHERE id=?').get(fixture.turnId),{status:'parked'});
  }
  const incomplete=await terminalFixture('terminal-incomplete');
  await assert.rejects(reconcileExhaustedCodexTerminal(incomplete.turnId,history(incomplete,[],undefined,true)),/invalid cursor/);
  assert.deepEqual(db.query('SELECT status FROM turns WHERE id=?').get(incomplete.turnId),{status:'parked'});
  const raced=await terminalFixture('terminal-stop-race');
  assert.equal(await reconcileExhaustedCodexTerminal(raced.turnId,history(raced,[],()=>db.query('UPDATE turns SET stop_requested_at=CURRENT_TIMESTAMP WHERE id=?').run(raced.turnId))),false);
  assert.deepEqual(db.query('SELECT status FROM turns WHERE id=?').get(raced.turnId),{status:'parked'});
  const wrongIdentity=await terminalFixture('terminal-wrong-client');
  wrongIdentity.item.item.clientId='another-input';
  assert.equal(await reconcileExhaustedCodexTerminal(wrongIdentity.turnId,history(wrongIdentity)),false);
  const queued=await terminalFixture('terminal-native-queue'),queuedClient=history(queued);
  const readQueued=queuedClient.request;
  queuedClient.request=(method:string,params:any)=>method==='thread/queue/list'
    ?Promise.resolve({data:[{id:'later-native-input'}],nextCursor:null}):readQueued(method,params);
  assert.equal(await reconcileExhaustedCodexTerminal(queued.turnId,queuedClient),false);
  const missingCursor=await terminalFixture('terminal-missing-cursor'),missingCursorClient=history(missingCursor);
  const readMissing=missingCursorClient.request;
  missingCursorClient.request=(method:string,params:any)=>method==='thread/items/list'
    ?Promise.resolve({data:[missingCursor.item]}):readMissing(method,params);
  await assert.rejects(reconcileExhaustedCodexTerminal(missingCursor.turnId,missingCursorClient),/no complete page/);
  const newEffect=await terminalFixture('terminal-owner-effect');
  const effectSource= db.query('SELECT session_id,native_run_id FROM turns WHERE id=?').get(newEffect.turnId) as any;
  assert.equal(await reconcileExhaustedCodexTerminal(newEffect.turnId,history(newEffect,[],()=>retainSessionInput({
    sessionId:effectSource.session_id,scope:'fixture-effect',actionId:'fixture-effect',kind:'action',origin:'agent',
    sourceInputId:newEffect.accepted,sourceRunId:effectSource.native_run_id,payload:{kind:'effect'}}))),false);
  for(const fixture of [wrongIdentity,queued,missingCursor,newEffect])
    assert.deepEqual(db.query('SELECT status FROM turns WHERE id=?').get(fixture.turnId),{status:'parked'});
  const proofLost=await terminalFixture('terminal-proof-rollback');
  const {exhaustedCodexTerminalCandidate,settleExhaustedCodexTerminal}=await import('../src/state');
  assert.throws(()=>settleExhaustedCodexTerminal(exhaustedCodexTerminalCandidate(proofLost.turnId,PARKED_CODEX_FOLLOW_LIMIT)!,
    PARKED_CODEX_FOLLOW_LIMIT,()=>{}),/retain its exact owner proof/);
  assert.deepEqual(db.query('SELECT status FROM turns WHERE id=?').get(proofLost.turnId),{status:'parked'});
  // Real-shaped local Mac renewal: create the exact pinned worker, owner notice and externalAsk
  // through the normal owner API. Only the App Server observations are substituted.
  const {SessionOwner,sessionAddress}=await import('../src/session-owner');
  const {SessionCommunicationCoordinator}=await import('../src/session-communication');
  const {recordRepairNotice,markRepairNoticesDelivered}=await import('../src/repair-notices');
  const {SIGNIN_WORKER,signInWorkerActionId,needSignInRenewal}=await import('../src/signin-renewal');
  db.query('UPDATE sqlite_sequence SET seq=99 WHERE name=\'sessions\'').run();
  const worker=createNativeSession('codex',{title:'Fixture pinned Mac renewal worker'});
  assert.equal(sessionAddress(worker),SIGNIN_WORKER.address);
  db.query('UPDATE sessions SET agent_session_uuid=? WHERE id=?').run('local-renewal-thread',worker.id);
  const repairAgent=createNativeSession('codex',{title:'Fixture repair notice recipient'});
  const owner=new SessionOwner({available:()=>true,wake:()=>{},steer:()=>false,stop:async()=>false},scratch);
  const communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,arm:()=>()=>{},onError:error=>{throw error;}});
  owner.communication=communication;communication.start();
  function localAsk(account:string){
    const noticeKey=`claude-signin:${account}:${Date.now()-31*60_000}`;
    recordRepairNotice(db,{key:noticeKey,kind:'claude_signin_expired',text:'Fixture renewal notice'});
    const noticeInput=retainSessionInput({sessionId:repairAgent.id,scope:'service:repair-notice',actionId:noticeKey,kind:'input',origin:'service',payload:{text:'Fixture renewal notice'}}).input;
    markRepairNoticesDelivered(db,[noticeKey],noticeInput.id);
    db.query('UPDATE repair_notices SET created_at_ms=? WHERE key=?').run(Date.now()-31*60_000,noticeKey);
    const request=communication.externalAsk({name:'signin-renewal',address:SIGNIN_WORKER.address,action_id:signInWorkerActionId(noticeKey),
      text:`Make this Mac account ${account} ready`,requestedEffect:'work'});
    return {request,noticeKey,noticeInputId:noticeInput.id,claim:claimNextQueuedTurn(OWNER)!};
  }
  async function localPark(account:string,withPartial=false){
    const {request,noticeKey,noticeInputId,claim}=localAsk(account),turnId=claim.turn_id,executionId=`terminal-local-${turnId}`;
    assert.equal(claim.accepted_input_id,request.target_input_id);
    const runId=nativeRunId(turnId),providerTurnId=`local-native-${turnId}`,threadId='local-renewal-thread';
    db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({admission:{provider:'codex',inputId:request.target_input_id,runId,bindingGeneration:1}}),request.target_input_id);
    db.query(`UPDATE turns SET provider_admission_intended_at=CURRENT_TIMESTAMP,provider_started_at=CURRENT_TIMESTAMP,
      provider_input_acknowledged_at=CURRENT_TIMESTAMP,provider_turn_id=? WHERE id=?`).run(providerTurnId,turnId);
    recordSessionEvent({eventId:`provider-turn-attempt:${turnId}:1`,sessionId:worker.id,inputId:request.target_input_id,turnId,
      kind:'provider_turn_attempt',payload:{provider:'codex',providerTurnId,dispatchAttempt:1}});
    retainExecutionIntent({executionId,turnId,dispatchAttempt:1,sessionId:worker.id,provider:'codex',directory:'',coordinatorInstanceId:OWNER,supervisor:'codex-daemon',processor:{run:{}}});
    if(withPartial)await communication.reply({request_id:request.request_id,text:'Fixture worker progress',
      source:{input_id:request.target_input_id,run_id:runId},action_id:'fixture-partial',final:false});
    assert.equal(parkRunningTurnAfterProviderFailure({turnId,ownerInstanceId:OWNER,dispatchAttempt:1,failureClass:'parked_ambiguous',error:'connection lost'}),true);
    await releaseExecution(db.query('SELECT * FROM executions WHERE execution_id=?').get(executionId) as any);
    db.query('UPDATE executions SET adoptions=? WHERE execution_id=?').run(PARKED_CODEX_FOLLOW_LIMIT,executionId);
    return {turnId,executionId,requestId:request.request_id,providerTurnId,threadId,accepted:request.target_input_id,noticeKey,noticeInputId,
      item:{turnId:providerTurnId,item:{type:'userMessage',id:`user-${turnId}`,clientId:nativeInputClientMessageId(turnId,1)}}};
  }
  async function onMac<T>(work:()=>Promise<T>):Promise<T>{
    const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
    Object.defineProperty(process,'platform',{...platform,value:'darwin'});
    try{return await work();}finally{Object.defineProperty(process,'platform',platform);}
  }
  try {
    const account='local-renewal@example.test',local=await localPark(account);
    assert.equal(needSignInRenewal('claude-code',account,'still signed out'),false,'open exact external work holds renewal');
    const withoutClient={...local,item:{...local.item,item:{...local.item.item,clientId:undefined}}};
    assert.equal(await onMac(()=>reconcileExhaustedCodexTerminal(local.turnId,history(withoutClient as any))),false);
    assert.equal(communication.externalGet('signin-renewal',local.requestId).outcome,null);
    // Missing owner notice refuses the same provider proof; restore it for the positive case.
    db.query('UPDATE repair_notices SET delivered_input_id=NULL WHERE key=?').run(local.noticeKey);
    assert.equal(await onMac(()=>reconcileExhaustedCodexTerminal(local.turnId,history(local))),false);
    db.query('UPDATE repair_notices SET delivered_input_id=? WHERE key=?').run(local.noticeInputId,local.noticeKey);
    await onMac(async()=>{
      assert.throws(()=>settleExhaustedCodexTerminal(exhaustedCodexTerminalCandidate(local.turnId,PARKED_CODEX_FOLLOW_LIMIT)!,
        PARKED_CODEX_FOLLOW_LIMIT,()=>{}),/retain its exact owner proof/);
    });
    assert.equal(communication.externalGet('signin-renewal',local.requestId).outcome,null);
    assert.deepEqual(db.query('SELECT status FROM turns WHERE id=?').get(local.turnId),{status:'parked'});
    const localReceipt=db.query('SELECT receipt_json FROM session_inputs WHERE id=?').get(local.accepted);
    assert.equal(await onMac(()=>reconcileExhaustedCodexTerminal(local.turnId,history(local))),true);
    const disposition=communication.externalGet('signin-renewal',local.requestId);
    assert.equal(disposition.outcome,'interrupted_before_effect');assert.equal(disposition.result.actor,'owner');
    assert.equal(disposition.result.proofEventId,`codex-terminal-reconciliation:${local.turnId}:1`);
    assert.deepEqual(disposition.events,[],'no fabricated worker reply');
    assert.deepEqual(db.query('SELECT receipt_json FROM session_inputs WHERE id=?').get(local.accepted),localReceipt);
    assert.equal(needSignInRenewal('claude-code',account,'still signed out'),true,'normal owner can record renewal after episode expires');
    assert.equal(await onMac(()=>reconcileExhaustedCodexTerminal(local.turnId,history(local))),false);
    // Mark the new fixture-only notice resolved to isolate the next case.
    db.query('UPDATE repair_notices SET resolved_at_ms=? WHERE key<>? AND key LIKE ?').run(Date.now(),local.noticeKey,`claude-signin:${account}:%`);
    // A real worker failure response is kept as browser obstacle evidence. Owner reconciliation
    // must not masquerade as either a new browser failure or evidence the browser got past it.
    const failed=localAsk('browser-host@example.test');
    const failRun=nativeRunId(failed.claim.turn_id);
    assert.equal(failed.claim.accepted_input_id,failed.request.target_input_id);
    db.query(`UPDATE turns SET provider_admission_intended_at=CURRENT_TIMESTAMP,provider_started_at=CURRENT_TIMESTAMP,provider_input_acknowledged_at=CURRENT_TIMESTAMP WHERE id=?`).run(failed.claim.turn_id);
    await communication.reply({request_id:failed.request.request_id,text:'PREAUTH_BROWSER_UNAVAILABLE: The browser access host is unavailable.',
      source:{input_id:failed.request.target_input_id,run_id:failRun},action_id:'fixture-browser-host-failed',final:true,workDisposition:'failed'});
    db.query(`UPDATE turns SET status='done',owner_instance_id=NULL WHERE id=?`).run(failed.claim.turn_id);
    db.query(`UPDATE sessions SET status='idle' WHERE id=?`).run(worker.id);
    const next=await localPark('another-renewal@example.test');
    assert.equal(await onMac(()=>reconcileExhaustedCodexTerminal(next.turnId,history(next))),true);
    assert.equal(needSignInRenewal('claude-code','another-renewal@example.test','still signed out'),false,'actual browser-host cooldown survives owner disposition');
    assert.equal(communication.externalGet('signin-renewal',failed.request.request_id).outcome,'failed');
    assert.equal((db.query(`SELECT count(*) AS n FROM session_external_replies WHERE request_id=? AND final=1`).get(failed.request.request_id) as any).n,1);
    const partial=await localPark('worker-reply@example.test',true);
    assert.equal(await onMac(()=>reconcileExhaustedCodexTerminal(partial.turnId,history(partial))),false);
    const partialReceipt=communication.externalGet('signin-renewal',partial.requestId);
    assert.equal(partialReceipt.outcome,null);assert.equal(partialReceipt.events.length,1);assert.equal(partialReceipt.events[0].final,false);
    console.log('local renewal fixture: actual externalAsk, exact owner notice, terminal disposition, no worker reply or browser cooldown change');
  }finally{await communication.stop();}
  console.log('terminal reconciliation fixture: only the exact empty interrupted attempt was recorded; peer request and receipt preserved, possible effects and incomplete history refused');
  console.log('parked codex follow fixture: parked Codex turns were taken back two per sweep and given up after a few tries');
}finally{
  rmSync(scratch,{recursive:true,force:true});
}
process.exit(0);
