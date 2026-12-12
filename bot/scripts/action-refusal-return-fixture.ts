// A refused agent action that was accepted first comes back once to the exact agent that took it,
// is never resent, and holds that agent's Stop until it is resolved (action-refusal-returns.ts).
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const scratch=mkdtempSync(join(tmpdir(),'action-refusal-return-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION='action-refusal-return-2026-12-12';
const [{SessionOwner},{SessionCommunicationCoordinator},{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},{nativeRunId,getAcceptedSessionInput},{SessionPeers,PeerError},{returnActionRefusal,returnCommandRefusal,commandAgentSource,retryPendingActionRefusals,ACTION_REFUSAL_PREFIX},{parseRouterSessionsArgs}]=await Promise.all([
  import('../src/session-owner'),import('../src/session-communication'),import('../src/state'),import('../src/session-inputs'),
  import('../src/session-peers'),import('../src/action-refusal-returns'),import('./router-sessions')]);
const owner=new SessionOwner({available:()=>true,wake:()=>{},stop:async()=>false,steer:()=>false} as any,scratch);
const communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,onError:e=>{throw e;}});
owner.communication=communication;
const claim=(label:string)=>{
  const turn=claimNextQueuedTurn(label);assert.ok(turn,`a queued turn for ${label}`);
  markTurnProviderAdmissionIntended(turn.turn_id,label,turn.dispatch_attempt);
  acknowledgeTurnProviderInput(turn.turn_id,label,turn.dispatch_attempt,[]);
  return {turnId:turn.turn_id,inputId:turn.accepted_input_id!,runId:nativeRunId(turn.turn_id)};
};
const worker=(await owner.create({clientActionId:'refusal-worker',provider:'codex',purpose:'chat',title:'Refusal fixture worker',firstInput:{text:'work'}} as any)).session;
const workerId=Number(worker.id.split(':')[1]);
const acting=claim('refusal-worker');
const other=(await owner.create({clientActionId:'refusal-other',provider:'codex',purpose:'chat',title:'Unrelated session',firstInput:{text:'other'}} as any)).session;
const otherId=Number(other.id.split(':')[1]);
db.query("UPDATE turns SET status='done' WHERE id=?").run(claim('refusal-other').turnId);
const refusalsOf=(sessionId:number)=>db.query("SELECT * FROM session_inputs WHERE session_id=? AND id>=? AND id<?")
  .all(sessionId,ACTION_REFUSAL_PREFIX,ACTION_REFUSAL_PREFIX.slice(0,-1)+';') as any[];
const requestId='refusal-fixture-request';
db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,target_session_id,target_input_id,requested_effect,created_at_ms)
  VALUES(?,?,?,?,?,?,?,'work',?)`).run(requestId,'cloud','concierge:1','origin-input','origin-run',workerId,acting.inputId,Date.now());
const reply=(eventId:string,actionId:string,kind:'final'|'progress'='final')=>db.query(`INSERT INTO session_peer_replies(event_id,request_id,action_key,kind,payload_json,created_at_ms) VALUES(?,?,?,?,?,?)`)
  .run(eventId,requestId,JSON.stringify(['input',acting.inputId,actionId]),kind,JSON.stringify({text:'My answer',final:kind==='final',
    source:{input_id:acting.inputId,run_id:acting.runId},responding_session_id:`concierge:${workerId}`,...(kind==='final'?{workDisposition:'completed'}:{})}),Date.now());
const delivery=()=>db.query('SELECT * FROM session_peer_deliveries WHERE request_id=?').get(requestId) as any;
const posts:string[]=[];
let answer:(eventId:string)=>unknown=eventId=>({eventId,recorded:'refused',reason:'This request already has a final disposition (answered).'});
const client={name:'cloud',url:'http://fixture.invalid',request:async(method:string,path:string,body:any)=>{posts.push(`${method} ${path}`);return answer(body.eventId);}};
const peers=new SessionPeers({self:'mac',clients:new Map([['cloud',client as any]]),owner,onError:e=>{throw e;},isOwnerAlive:()=>true});
(peers as any).stopped=false; // exercise the forwarding step directly, without the background loops
try {
  // 1. The origin answers "refused" for a reply this machine accepted from its agent.
  reply('final-1','final-a');
  await (peers as any).forwardReplies(delivery());
  assert.equal(posts.length,1);
  assert.equal((db.query('SELECT status FROM session_peer_replies WHERE event_id=?').get('final-1') as any).status,'refused');
  let returned=refusalsOf(workerId);
  assert.equal(returned.length,1,'exactly one feedback input');
  const feedback=returned[0];
  assert.equal(feedback.origin,'service');
  assert.equal(feedback.source_input_id,acting.inputId);
  assert.equal(feedback.source_run_id,acting.runId);
  const stored=JSON.parse(feedback.payload_json);
  assert.match(stored.text,/already has a final disposition/);
  assert.match(stored.text,/final-a/);
  assert.match(stored.text,/Nothing was resent/);
  assert.equal(stored.actionRefusal.actionId,'final-a');
  assert.equal(refusalsOf(otherId).length,0,'no other session hears it');
  // No replay: the refused reply is never sent again and the feedback is not duplicated.
  await (peers as any).forwardReplies(delivery());
  assert.equal(posts.length,1);
  assert.equal(refusalsOf(workerId).length,1);

  // 2. An HTTP 4xx from the origin is the same definitive refusal.
  answer=()=>{throw new PeerError('The origin refused this exact progress note.','refused',422,'INVALID');};
  reply('progress-2','progress-b','progress');
  await (peers as any).forwardReplies(delivery());
  assert.equal((db.query('SELECT status FROM session_peer_replies WHERE event_id=?').get('progress-2') as any).status,'refused');
  assert.equal(refusalsOf(workerId).length,2);

  // 2b. Other 4xx statuses (a rate limit, a missing route) are not proof of refusal: uncertain, never told as refused.
  answer=()=>{throw new PeerError('Too many requests.','refused',429,'RATE_LIMITED');};
  reply('progress-3','progress-c','progress');
  await (peers as any).forwardReplies(delivery());
  assert.equal((db.query('SELECT status FROM session_peer_replies WHERE event_id=?').get('progress-3') as any).status,'failed_budget');
  assert.equal(refusalsOf(workerId).length,2);

  // 2c. A session that cannot receive now keeps the refusal waiting, durable and unsent, until it can.
  const canSend=owner.canSend.bind(owner);
  owner.canSend=(()=>false) as any;
  answer=eventId=>({eventId,recorded:'refused',reason:'Held while paused.'});
  reply('progress-4','progress-d','progress');
  await (peers as any).forwardReplies(delivery());
  assert.equal((db.query('SELECT status FROM session_peer_replies WHERE event_id=?').get('progress-4') as any).status,'refused_unreturned');
  assert.equal(refusalsOf(workerId).length,2);
  owner.canSend=canSend as any;
  (peers as any).returnWaitingRefusals();
  assert.equal((db.query('SELECT status FROM session_peer_replies WHERE event_id=?').get('progress-4') as any).status,'refused');
  assert.equal(refusalsOf(workerId).length,3);
  const sentBefore=posts.length;
  await (peers as any).forwardReplies(delivery());
  assert.equal(posts.length,sentBefore,'nothing refused is sent again');

  // 2d. A marked agent's retained command refused on delivery returns to that agent; a 5xx (unproven),
  // an unmarked human command or an unknown source does not, and a replay reuses the same return.
  const pair={inputId:acting.inputId,runId:acting.runId};
  const notificationPath='/sessions/v1/sessions/concierge%3A1/notification-replies';
  const command={actionId:'notification-reply:00000000-0000-4000-8000-000000000001',clientId:'notification-reply:00000000-0000-4000-8000-000000000001',
    door:'iPhone notification',method:'POST',path:notificationPath,body:{text:'reply',agentSource:pair}};
  const refusedCommand={status:409,value:{error:{code:'REPLY_TARGET_CLOSED',message:'The notification is no longer open.'}}};
  const commandReturn=returnCommandRefusal(owner.admit.bind(owner),command,refusedCommand);
  assert.ok(commandReturn);
  assert.match(JSON.parse(getAcceptedSessionInput(commandReturn!)!.payload_json).text,/REPLY_TARGET_CLOSED \(HTTP 409\): The notification is no longer open/);
  assert.equal(returnCommandRefusal(owner.admit.bind(owner),command,refusedCommand),commandReturn);
  assert.equal(returnCommandRefusal(owner.admit.bind(owner),{...command,actionId:'notification-reply:x2',clientId:'notification-reply:x2'},{status:503,value:null}),null);
  assert.equal(returnCommandRefusal(owner.admit.bind(owner),{...command,actionId:'notification-reply:x3',clientId:'notification-reply:x3'},{status:429,value:null}),null);
  assert.equal(returnCommandRefusal(owner.admit.bind(owner),{...command,actionId:'notification-reply:x4',clientId:'notification-reply:x4'},{status:409,value:{error:{code:'CONFLICT',message:'Idempotency conflict: this action ID has a different payload.'}}}),null);
  assert.equal(returnCommandRefusal(owner.admit.bind(owner),{...command,body:{text:'his reply'}},refusedCommand),null);
  assert.equal(returnCommandRefusal(owner.admit.bind(owner),{...command,body:{agentSource:{inputId:'missing',runId:'x'}}},refusedCommand),null);
  // Browser payload cannot name an agent: another door, another route's agentSource, or an unstamped field.
  assert.equal(commandAgentSource({...command,door:'thnkr.ing web'}),null);
  const inputsPath='/sessions/v1/sessions/concierge%3A1/inputs';
  assert.equal(commandAgentSource({actionId:'web-1',clientId:'web',door:'thnkr.ing web',method:'POST',path:inputsPath,body:{text:'x',agentSource:pair}}),null);
  assert.equal(commandAgentSource({actionId:'web-2',clientId:'web',door:'thnkr.ing web',method:'POST',path:'/sessions/v1/attachments',body:{__verifiedAgentSource:pair}}),null);
  // The authenticated agent door's stamp on a session input is trusted.
  const stamped={actionId:'agent-input-1',clientId:'agent',door:'agent',method:'POST',path:inputsPath,body:{text:'x',__verifiedAgentSource:pair}};
  assert.deepEqual(commandAgentSource(stamped),pair);
  // A failed admission keeps the return in the ledger before the command settles, and a retry delivers it once.
  const kept=returnCommandRefusal(()=>{throw new Error('owner restarting');},stamped,refusedCommand);
  assert.ok(kept);assert.equal(getAcceptedSessionInput(kept!),null);
  assert.equal((db.query('SELECT count(*) AS n FROM action_refusal_returns_pending WHERE input_id=?').get(kept) as any).n,1);
  assert.deepEqual(retryPendingActionRefusals(owner.admit.bind(owner)).returned,[kept]);
  assert.ok(getAcceptedSessionInput(kept!));
  assert.equal((db.query('SELECT count(*) AS n FROM action_refusal_returns_pending').get() as any).n,0);
  assert.equal(refusalsOf(workerId).length,5);

  // The private send owner can return exact feedback without sharing the message contents.
  const sendEvidence={messageId:randomUUID(),actionId:randomUUID(),...pair,sourceSession:worker.id,code:'messages-native-failure'};
  const postSendRefusal=(body:unknown,headers:Record<string,string>={},peer=false)=>owner.handleRequest(new Request(
    `http://owner/sessions/v1/${peer?'peers/':''}message-send-refusals`,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)}));
  assert.equal((await postSendRefusal({...sendEvidence,text:'private words'})).status,400);
  assert.equal((await postSendRefusal(sendEvidence,{'x-concierge-agent-source':'agent'})).status,403);
  assert.equal((await postSendRefusal(sendEvidence,{},true)).status,403);
  assert.deepEqual(await (await postSendRefusal({...sendEvidence,sourceSession:other.id})).json(),{receipt:null});
  assert.deepEqual(await (await postSendRefusal({...sendEvidence,runId:randomUUID()})).json(),{receipt:null});
  const sendReturn=await (await postSendRefusal(sendEvidence)).json() as {receipt:string};
  assert.match(sendReturn.receipt,/^action-refused:/);
  assert.deepEqual(await (await postSendRefusal(sendEvidence)).json(),sendReturn);
  const sentRefusal=JSON.parse(getAcceptedSessionInput(sendReturn.receipt)!.payload_json).actionRefusal;
  assert.match(sentRefusal.reason,/was submitted/);
  assert.equal(sentRefusal.actionId,sendEvidence.actionId);
  assert.equal(refusalsOf(workerId).length,6);
  assert.equal(refusalsOf(otherId).length,0);

  // 3. A source that does not prove this session took the action in that run returns nothing.
  assert.equal(returnActionRefusal(owner.admit.bind(owner),{sessionId:workerId,source:{inputId:acting.inputId,runId:'wrong-run'},
    kind:'final reply',actionId:'x',target:'request y',refusedBy:'Fixture',reason:'no'}),null);
  assert.equal(returnActionRefusal(owner.admit.bind(owner),{sessionId:otherId,source:{inputId:acting.inputId,runId:acting.runId},
    kind:'final reply',actionId:'x',target:'request y',refusedBy:'Fixture',reason:'no'}),null);

  // 4. Once handed to a run, the refusal holds Stop, and the refused final no longer counts as the answer.
  db.query("UPDATE turns SET status='done' WHERE id=?").run(acting.turnId);
  const feedbackRun=claim('refusal-feedback');
  assert.equal(feedbackRun.inputId,feedback.id);
  const owed=(communication as any).owedForRunning({},{session_id:workerId,turn_id:feedbackRun.turnId,accepted_input_id:feedbackRun.inputId},[]);
  assert.ok(owed.actionRefusals.length>=1);
  assert.match(owed.actionRefusals[0],/refusal-resolve/);
  // A final the origin refused is held by the refusal obligation, not by a demand for another final it would refuse again.
  assert.ok(!peers.owedDeliveries(workerId,feedbackRun.runId,{offer:[],remind:false}).some(request=>request.request_id===requestId));

  // 5. Resolution: only the owning session, only a known resolution, with an explanation; first one stands.
  const source={input_id:feedbackRun.inputId,run_id:feedbackRun.runId};
  assert.throws(()=>communication.resolveRefusal({source,action_id:'bad',refusal_input_id:feedback.id,resolution:'ignored',text:'because I said so here'}),/corrected, challenged or stops/);
  assert.throws(()=>communication.resolveRefusal({source,action_id:'short',refusal_input_id:feedback.id,resolution:'stops',text:'no'}));
  assert.throws(()=>communication.resolveRefusal({source,action_id:'bare-challenge',refusal_input_id:feedback.id,resolution:'challenged',text:'I think this refusal is wrong.'}),/--challenge-request/);
  const resolved=communication.resolveRefusal({source,action_id:'resolve-1',refusal_input_id:feedback.id,resolution:'stops',
    text:'The origin already settled this request as answered, so a second final is correctly refused.'});
  assert.equal(resolved.resolution,'stops');
  const again=communication.resolveRefusal({source,action_id:'resolve-2',refusal_input_id:feedback.id,resolution:'corrected',text:'A later different answer to the same refusal.'});
  assert.equal(again.duplicate,true);assert.equal(again.resolution,'stops');
  const after=(communication as any).owedForRunning({},{session_id:workerId,turn_id:feedbackRun.turnId,accepted_input_id:feedbackRun.inputId},[]);
  assert.ok(!after.actionRefusals.some((text:string)=>text.includes(feedback.id)));

  // 5b. A challenge must cite an ask this session sent after the refusal, and only real decisions.
  const second=refusalsOf(workerId).find(row=>row.id!==feedback.id)!;
  const decisions=join(scratch,'decisions');mkdirSync(decisions);writeFileSync(join(decisions,'act-then-tell.md'),'fixture');
  process.env.DECISION_RECORD_DIR=decisions;
  const challenge=(request:string|undefined,text:string)=>communication.resolveRefusal({source,action_id:`challenge-${request}-${text.length}`,refusal_input_id:second.id,
    resolution:'challenged',text,...(request?{challenge_request:request}:{})});
  assert.throws(()=>challenge('00000000-0000-4000-8000-000000000000','Request 00000000-0000-4000-8000-000000000000 says so.'),/not sent by this session/);
  communication.start();await communication.idle();
  const asked=await communication.ask({source,action_id:'challenge-ask',address:other.address,summary:'Challenge a refusal',
    text:`Refusal ${second.id} was wrong; [decision: act-then-tell] says it should be accepted.`,requestedEffect:'informational'} as any);
  const unrelated=await communication.ask({source,action_id:'unrelated-ask',address:other.address,summary:'Unrelated',text:'Something else entirely.',requestedEffect:'informational'} as any);
  assert.throws(()=>challenge(unrelated.request_id,'Raised elsewhere; [decision: act-then-tell] supports it.'),/does not name the refusal/);
  assert.throws(()=>challenge(asked.request_id,'Cites a missing [decision: not-a-real-decision] here.'),/not in his decision record/);
  const challenged=challenge(asked.request_id,'Raised with the receiving session; [decision: act-then-tell] supports it.');
  assert.equal(challenged.resolution,'challenged');assert.equal(challenged.challengeRequestId,asked.request_id);

  // 6. The command line carries the resolution unchanged.
  const parsed=parseRouterSessionsArgs(['refusal-resolve',feedback.id,'--resolution','challenged','--source-input',source.input_id,'--source-run',source.run_id,'--action-id','cli','--challenge-request','req-1','--','Request','abc','says','so']);
  assert.equal(parsed.operation,'refusal-resolve');
  assert.deepEqual((parsed as any).body,{source,action_id:'cli',refusal_input_id:feedback.id,resolution:'challenged',text:'Request abc says so',challenge_request:'req-1'});
  assert.ok(getAcceptedSessionInput(feedback.id));
  console.log('action-refusal-return-fixture: refused peer replies return once to their exact agent, are not resent, and hold Stop until resolved.');
} finally {
  await peers.stop?.();
  communication.stop?.();
  rmSync(scratch,{recursive:true,force:true});
}
