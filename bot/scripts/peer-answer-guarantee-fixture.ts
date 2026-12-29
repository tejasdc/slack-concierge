import {strict as assert} from 'node:assert';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runFixtureChild} from './fixture-child';
import {randomUUID} from 'node:crypto';

const authorization='peer-answer-guarantee-2026-11-15';
async function checkPeerReplyTransfer(PeerClient:typeof import('../src/session-peers').PeerClient){
 const expected={text:'Retained reply',files:[{base64:'YWJjZA=='}]};
 const encoded=new TextEncoder().encode(JSON.stringify(expected));
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(request){
  const stalls=new URL(request.url).pathname.endsWith('/stall');
  let timer:ReturnType<typeof setInterval>;
  return new Response(new ReadableStream<Uint8Array>({
   start(controller){
    let offset=0;
    timer=setInterval(()=>{
     if(stalls&&offset)return;
     controller.enqueue(encoded.subarray(offset,offset+8));
     offset+=8;
     if(offset>=encoded.length){clearInterval(timer);controller.close();}
    },50);
   },
   cancel(){clearInterval(timer);},
  }),{headers:{'content-type':'application/json'}});
 }});
 const client=new PeerClient('fixture',`http://127.0.0.1:${server.port}`,'fixture');
 const path='/sessions/v1/peers/requests/test';
 try {
  await Promise.all([
   client.request('GET',path+'/replies/progressing',undefined,250,false).then(result=>assert.deepEqual(result,expected)),
   assert.rejects(client.request('GET',path+'/replies/stall',undefined,250,false)),
   assert.rejects(client.request('GET',path,undefined,250,false,undefined,true)),
  ]);
 } finally {await server.stop(true);}
}
export async function checkPeerAnswerGuarantee(){
 const state=await mkdtemp(join(tmpdir(),'concierge-peer-answer-guarantee-'));
 try{return await runFixtureChild({command:process.execPath,args:[import.meta.path,'--child'],env:{...process.env,
  CONCIERGE_TEST_MODE:'1',CONCIERGE_TEST_AUTHORIZATION:authorization,CONCIERGE_STATE_DIR:state,
  CONCIERGE_CAPTURE_STATE_DIR:join(state,'capture')},deadlineMs:30_000,fixture:'peer-answer-guarantee'});}
 finally{await rm(state,{recursive:true,force:true});}
}

async function child(){
 const [{db},{createNativeSession,retainSessionInput},{SessionOwner,sessionAddress},peerImplementation]=await Promise.all([
  import('../src/state'),import('../src/session-inputs'),import('../src/session-owner'),
  import(process.env.PEER_GUARANTEE_FIXTURE_PEER_MODULE??'../src/session-peers')]);
 const {SessionPeers,PeerClient}=peerImplementation as typeof import('../src/session-peers');
 await checkPeerReplyTransfer(PeerClient);
 await checkPeerHandoffProposal();
 const source=createNativeSession('codex',{title:'Peer guarantee fixture source'});
 const target=createNativeSession('codex',{title:'Peer guarantee fixture target'});
 const sourceInput=retainSessionInput({sessionId:source.id,scope:'fixture',actionId:'peer-guarantee-source',kind:'input',origin:'human',payload:{text:'fixture'}}).input;
 const turn=db.query("INSERT INTO turns(session_id,slack_user_msg_ts,user_text,accepted_input_id,status) VALUES(?,?,'fixture','fixture','done') RETURNING id").get(source.id,`fixture-${sourceInput.id}`) as {id:number};
 const owner=new SessionOwner({wake(){},steer(){return false;},async stop(){return false;},available(){return true;}} as any,process.cwd());
 await checkOfflinePeerDelivery();
 const requestId='peer-answer-guarantee-original-request';
 const requestPayload={peer:'mac',answerGuaranteeVersion:1,requestedEffect:'work',text:'Exact retained request'};
 const exactStatus=(id:string,changes:Record<string,unknown>={})=>({requestId:id,sessionId:`concierge:${target.id}`,address:sessionAddress(target),
  inputState:'queued',inputError:null,stillWorking:false,execution:null,replies:[],answerGuaranteeVersion:1,
  acceptedAnswerGuaranteeVersion:null,answerTaskReady:true,unresolvedChatGptObligations:0,...changes});
 const insertRequest=(id:string,status:string,remote:unknown,delivery:string|null=null,actionId=id,requestedEffect:'informational'|'work'='work')=>db.query(`INSERT INTO session_peer_requests
  (request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,payload_json,payload_hash,remote_session_id,remote_address,
   remote_operation_id,remote_status_json,delivery_json,status,due_at_ms,created_at_ms)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,'mac',source.id,turn.id,sourceInput.id,actionId,JSON.stringify({...requestPayload,requestedEffect,...(requestedEffect==='work'?{}:{answerGuaranteeVersion:undefined})}),`fixture-hash:${id}`,
   `concierge:${target.id}`,sessionAddress(target),`request:${id}`,remote===null?null:JSON.stringify(remote),delivery,status,Date.now()+60_000,Date.now());
 db.query(`INSERT INTO session_peer_requests(request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,payload_json,payload_hash,
   remote_session_id,remote_address,remote_operation_id,remote_status_json,delivery_json,status,due_at_ms,created_at_ms)
   VALUES(?,?,?,?,?,?,?,?,?,?,?,? ,NULL,'version_hold',?,?)`).run(requestId,'mac',source.id,turn.id,sourceInput.id,'peer-guarantee-action',JSON.stringify(requestPayload),'fixture-hash',
   `concierge:${target.id}`,sessionAddress(target),`request:${requestId}`,JSON.stringify({requestId,sessionId:`concierge:${target.id}`,address:sessionAddress(target),inputState:'queued',stillWorking:false,execution:null,replies:[],answerGuaranteeVersion:1,acceptedAnswerGuaranteeVersion:null,answerTaskReady:true,unresolvedChatGptObligations:0,observedAt:'before'}),Date.now()+60_000,Date.now());
 // These are the already-retained random event identities from the incident shape. Reconciliation
 // must reuse the typed health identity and preserve all three historical records.
 for(const id of ['old-random-reminder-a','old-random-reminder-b','old-random-reminder-c'])
  db.query('INSERT INTO session_peer_events(event_id,request_id,kind,payload_json,created_at_ms,status) VALUES(?,?,\'overdue\',?,?,\'received\')')
   .run(id,requestId,JSON.stringify({health:'peer answer guarantee unconfirmed',text:`historical ${id}`}),Date.now());
 let mode:'malformed'|'wrong-identity'|'contradictory'|'legacy'|'valid'='malformed';let active=0;let maximumActive=0;let calls=0;let requestPosts=0;let cancelPosts=0;let release!:()=>void;
 const responseOverrides=new Map<string,()=>Response>();
 const barrier=new Promise<void>(resolve=>{release=resolve;});
 let beginLate!:()=>void;let releaseLate!:()=>void;
 const lateStarted=new Promise<void>(resolve=>{beginLate=resolve;});const lateGate=new Promise<void>(resolve=>{releaseLate=resolve;});
 const oldFetch=globalThis.fetch;
 globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const match=String(input).match(/\/requests\/([^/?]+)/);const observedId=match?.[1];
  const isStatus=!!observedId;
  if(!isStatus)return Response.json({sessions:[]});
  if(init?.method==='POST'){if(String(input).endsWith('/cancel'))cancelPosts++;else requestPosts++;return Response.json({outcome:null});}
  const override=responseOverrides.get(observedId);if(override)return override();
  calls++;active++;maximumActive=Math.max(maximumActive,active);
  try{if(observedId==='peer-answer-guarantee-late-terminal'){beginLate();await lateGate;}else if(calls===1)await barrier;
   if(mode==='malformed')return new Response('{invalid',{status:200,headers:{'content-type':'application/json'}});
   if(mode==='legacy')return Response.json({requestId:observedId,sessionId:`concierge:${target.id}`,address:sessionAddress(target),inputState:'queued',stillWorking:false,execution:null,replies:[]});
   return Response.json({requestId:mode==='wrong-identity'?'another-request':observedId,sessionId:`concierge:${target.id}`,address:sessionAddress(target),inputState:'queued',stillWorking:false,execution:null,replies:[],
    answerGuaranteeVersion:1,acceptedAnswerGuaranteeVersion:null,answerTaskReady:true,unresolvedChatGptObligations:mode==='contradictory'?1:0});
  }finally{active--;}
 }) as typeof fetch;
 const peers=new SessionPeers({self:'cloud',clients:new Map([['mac',new PeerClient('mac','http://fixture.invalid','fixture')]]),owner,
  isOwnerAlive:()=>true,onError:error=>{throw error;}});
 (peers as any).stopped=false;(peers as any).peerReadController=new AbortController();
 try{
  const first=peers.notified(requestId);const second=peers.notified(requestId);
  await new Promise(resolve=>setTimeout(resolve,0));assert.equal(calls,1,'overlapping notify calls share the in-flight status request');
  release();await Promise.all([first,second]);
  let row=db.query('SELECT status,remote_status_json,delivery_json,outcome FROM session_peer_requests WHERE request_id=?').get(requestId) as any;
  assert.equal(row.status,'version_hold','a malformed 200 cannot release or alter the retained hold');
  assert.equal(row.delivery_json,null);assert.equal(row.outcome,null);
  let remote=JSON.parse(row.remote_status_json);
  assert.equal(remote.answerGuaranteeVersion,1,'last valid proof remains available for diagnosis');
  assert.equal(remote.originStatusReadFailure.reason,'status_json_invalid');
  assert.equal(remote.originStatusReadFailure.httpStatus,200);
  assert.equal(remote.originStatusReadFailure.contentType,'application/json');
  assert.equal(db.query("SELECT count(*) AS n FROM session_peer_events WHERE request_id=? AND json_extract(payload_json,'$.health')='peer answer guarantee unconfirmed'").get(requestId)?.n,3,
   'the malformed read creates no new version-hold notice');
  assert.equal(JSON.parse(row.remote_status_json).originStatusReadFailure.reason,'status_json_invalid');
  const staleRow=(peers as any).row(requestId);
  (peers as any).settle(staleRow,'failed','stale evidence must not close this request');
  assert.equal((peers as any).row(requestId).outcome,null,'preserved ready proof cannot authorize inferred settlement after a failed read');
  const legacyFinal={eventId:'legacy-final-after-failed-read',kind:'final',text:'Exact peer final',replyBody:'Exact peer final',workDisposition:'completed',
   responder:{peer:'mac',sessionId:`concierge:${target.id}`,inputId:'remote-input',runId:'remote-run'}};
  assert.equal((peers as any).recordReply(staleRow,legacyFinal).recorded,'refused',
   'a pre-upgrade final without proof cannot borrow preserved v1 readiness across a failed status read');
  const nestedExecutionId='peer-answer-guarantee-bad-settled-flag';
  insertRequest(nestedExecutionId,'version_hold',exactStatus(nestedExecutionId));
  responseOverrides.set(nestedExecutionId,()=>Response.json(exactStatus(nestedExecutionId,{execution:{turnId:41,runId:'run:41',status:'error',settled:'false',
    acknowledged:true,acknowledgedAt:'2026-11-15T00:00:00.000Z',stopped:false,stoppedByTejasAtMs:null,dedicated:true,answersWithTurn:true,
    steeringStatus:null,text:'not a trusted final',error:null,sha256:null}})));
  await peers.notified(nestedExecutionId);
  let malformedRow=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(nestedExecutionId) as any;
  assert.equal(malformedRow.status,'version_hold');assert.equal(malformedRow.outcome,null);
  assert.equal(JSON.parse(malformedRow.remote_status_json).execution,null,'malformed nested data cannot overwrite valid evidence');
  assert.equal(JSON.parse(malformedRow.remote_status_json).originStatusReadFailure.reason,'execution_shape_invalid');
  const nullReplyId='peer-answer-guarantee-null-reply';
  insertRequest(nullReplyId,'version_hold',exactStatus(nullReplyId));
  responseOverrides.set(nullReplyId,()=>Response.json(exactStatus(nullReplyId,{replies:[null]})));
  await peers.notified(nullReplyId);
  malformedRow=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(nullReplyId) as any;
  assert.equal(malformedRow.status,'version_hold');assert.equal(malformedRow.outcome,null);
  assert.equal(JSON.parse(malformedRow.remote_status_json).originStatusReadFailure.reason,'reply_summary_invalid');
  const malformedInputErrorId='peer-answer-guarantee-malformed-input-error';
  insertRequest(malformedInputErrorId,'version_hold',exactStatus(malformedInputErrorId));
  responseOverrides.set(malformedInputErrorId,()=>Response.json(exactStatus(malformedInputErrorId,{inputState:'failed',inputError:{message:{bad:true}}})));
  await peers.notified(malformedInputErrorId);
  malformedRow=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(malformedInputErrorId) as any;
  assert.equal(malformedRow.status,'version_hold');assert.equal(malformedRow.outcome,null);
  assert.equal(JSON.parse(malformedRow.remote_status_json).originStatusReadFailure.reason,'input_error_invalid',
   'a malformed failure carrier cannot authorize inferred failure settlement');
  const badReplySummaries:[string,Record<string,unknown>][]=[
   ['peer-answer-guarantee-incomplete-needs-you',{eventId:'turn_outcome:action:bad',kind:'progress',status:'forwarded',text:'',turnOutcome:'needs_you',files:0}],
   ['peer-answer-guarantee-bad-reply-boolean',{eventId:'bad-reply-boolean',kind:'progress',status:'forwarded',text:'progress',notify:'false'}],
   ['peer-answer-guarantee-bad-completion-id',{eventId:'bad-completion-id',kind:'progress',status:'forwarded',text:'progress',completionTurnId:'43'}],
  ];
  for(const [id,reply] of badReplySummaries){
   insertRequest(id,'version_hold',exactStatus(id));
   responseOverrides.set(id,()=>Response.json(exactStatus(id,{replies:[reply]})));
   await peers.notified(id);
   const row=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(id) as any;
   assert.equal(row.status,'version_hold');assert.equal(row.outcome,null);
   assert.equal(JSON.parse(row.remote_status_json).originStatusReadFailure.reason,'reply_summary_invalid');
   assert.deepEqual(JSON.parse(row.remote_status_json).replies,[],'invalid summary fields are rejected before status retention');
  }
  if(process.env.PEER_GUARANTEE_SKIP_EMPTY_PROGRESS_CONTROL!=='1'){
  const emptyProgressId='peer-answer-guarantee-empty-progress-summary';
  insertRequest(emptyProgressId,'version_hold',exactStatus(emptyProgressId));
  responseOverrides.set(emptyProgressId,()=>Response.json(exactStatus(emptyProgressId,{replies:[{
   eventId:'empty-progress-summary',kind:'progress',status:'forwarded',text:'',files:0,sourceInputId:'remote-input',sourceRunId:'remote-run'}]})));
  let emptyProgressError:unknown=null;
  try{await peers.notified(emptyProgressId);}catch(error){emptyProgressError=error;}
  assert.equal(emptyProgressError,null,'a reply summary must be rejected as a failed status read before reply recording can throw');
  const emptyProgressRow=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(emptyProgressId) as any;
  assert.equal(emptyProgressRow.status,'version_hold');assert.equal(emptyProgressRow.outcome,null);
  assert.equal(JSON.parse(emptyProgressRow.remote_status_json).originStatusReadFailure.reason,'reply_summary_invalid');
  }
  const progressDispositionId='peer-answer-guarantee-progress-disposition';
  insertRequest(progressDispositionId,'version_hold',exactStatus(progressDispositionId));
  responseOverrides.set(progressDispositionId,()=>Response.json(exactStatus(progressDispositionId,{replies:[{
   eventId:'progress-disposition',kind:'progress',status:'forwarded',text:'Still working',workDisposition:'completed'}]})));
  let progressDispositionError:unknown=null;
  try{await peers.notified(progressDispositionId);}catch(error){progressDispositionError=error;}
  assert.equal(progressDispositionError,null,
   'a progress summary with a work disposition must fail validation before status retention, not throw after retention');
  const progressDispositionRow=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(progressDispositionId) as any;
  assert.equal(progressDispositionRow.status,'version_hold');assert.equal(progressDispositionRow.outcome,null);
  const progressDispositionRemote=JSON.parse(progressDispositionRow.remote_status_json);
  assert.equal(progressDispositionRemote.originStatusReadFailure.reason,'reply_summary_invalid');
  assert.deepEqual(progressDispositionRemote.replies,[]);
  const invalidDispositionSummaries:[string,'informational'|'work',Record<string,unknown>][]=[
   ['peer-answer-guarantee-informational-disposition','informational',{eventId:'informational-disposition',kind:'final',status:'forwarded',text:'A simple answer',workDisposition:'completed'}],
  ];
  for(const [id,effect,reply] of invalidDispositionSummaries){
   insertRequest(id,'version_hold',exactStatus(id),null,id,effect);
   responseOverrides.set(id,()=>Response.json(exactStatus(id,{replies:[reply]})));
   let dispositionError:unknown=null;try{await peers.notified(id);}catch(error){dispositionError=error;}
   assert.equal(dispositionError,null,'an invalid work disposition must be rejected as a status read failure before reply recording');
   const invalidDispositionRow=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(id) as any;
   assert.equal(invalidDispositionRow.status,'version_hold');assert.equal(invalidDispositionRow.outcome,null);
   const prior=JSON.parse(invalidDispositionRow.remote_status_json);
   assert.equal(prior.answerGuaranteeVersion,1,'invalid disposition cannot replace the last valid status evidence');
   assert.equal(prior.originStatusReadFailure.reason,'reply_summary_invalid');
   assert.deepEqual(prior.replies,[]);
  }
  const validDispositionId='peer-answer-guarantee-valid-final-work-disposition';
  insertRequest(validDispositionId,'version_hold',exactStatus(validDispositionId));
  responseOverrides.set(validDispositionId,()=>Response.json(exactStatus(validDispositionId,{replies:[{
   eventId:'valid-final-work-disposition',kind:'final',status:'forwarded',text:'Work completed',workDisposition:'completed'}]})));
  await peers.notified(validDispositionId);
  assert.ok(db.query("SELECT 1 FROM session_peer_events WHERE event_id='valid-final-work-disposition'").get(),
   'a valid final work disposition remains accepted');
  const unresolvedId='peer-answer-guarantee-unresolved-duty';
  insertRequest(unresolvedId,'version_hold',exactStatus(unresolvedId));
  const unresolvedExecution={turnId:42,runId:'run:42',status:'cancelled',settled:true,acknowledged:true,acknowledgedAt:'2026-11-15T00:00:00.000Z',
   stopped:true,stoppedByTejasAtMs:null,dedicated:true,answersWithTurn:true,steeringStatus:null,text:null,error:null,sha256:null};
  responseOverrides.set(unresolvedId,()=>Response.json(exactStatus(unresolvedId,{acceptedAnswerGuaranteeVersion:1,answerTaskReady:false,
   unresolvedChatGptObligations:1,execution:unresolvedExecution})));
  await peers.notified(unresolvedId);
  const unresolvedRow=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(unresolvedId) as any;
  const unresolvedRemote=JSON.parse(unresolvedRow.remote_status_json);
  assert.equal(unresolvedRow.status,'admitted','exact v1 status restores protocol compatibility even with an open answer duty');
  assert.equal(unresolvedRow.outcome,null,'an inferred remote cancellation cannot bypass the answer-task guard');
  assert.equal(unresolvedRemote.answerTaskReady,false);assert.equal(unresolvedRemote.unresolvedChatGptObligations,1);
  const malformed404Id='peer-answer-guarantee-malformed-404';
  insertRequest(malformed404Id,'recorded',exactStatus(malformed404Id));
  responseOverrides.set(malformed404Id,()=>new Response('{invalid',{status:404,headers:{'content-type':'application/json'}}));
  await peers.notified(malformed404Id);
  let failed404=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(malformed404Id) as any;
  assert.equal(failed404.status,'recorded');assert.equal(failed404.outcome,null);
  assert.equal(JSON.parse(failed404.remote_status_json).answerTaskReady,true,'malformed 404 preserves old proof only as diagnostic evidence');
  assert.equal(JSON.parse(failed404.remote_status_json).originStatusReadFailure.httpStatus,404);
  (peers as any).settle((peers as any).row(malformed404Id),'failed','cached readiness after malformed 404 cannot infer closure');
  assert.equal((peers as any).row(malformed404Id).outcome,null);
  const valid404Id='peer-answer-guarantee-valid-404';
  insertRequest(valid404Id,'recorded',exactStatus(valid404Id));
  responseOverrides.set(valid404Id,()=>Response.json({error:'not found'},{status:404}));
  await peers.notified(valid404Id);
  const valid404=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(valid404Id) as any;
  assert.equal(valid404.outcome,null,'a well-formed non-success status read is not inferred proof of failed execution');
  assert.equal(JSON.parse(valid404.remote_status_json).originStatusReadFailure.reason,'status_http_error');
  assert.equal(JSON.parse(valid404.remote_status_json).originStatusReadFailure.httpStatus,404);
  const unauthorizedId='peer-answer-guarantee-unauthorized-read';
  insertRequest(unauthorizedId,'version_hold',exactStatus(unauthorizedId));
  responseOverrides.set(unauthorizedId,()=>Response.json({error:'unauthorized'},{status:401}));
  await peers.notified(unauthorizedId);
  const unauthorized=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(unauthorizedId) as any;
  assert.equal(unauthorized.outcome,null);
  assert.equal(JSON.parse(unauthorized.remote_status_json).originStatusReadFailure.reason,'status_unauthorized');
  assert.equal(JSON.parse(unauthorized.remote_status_json).originStatusReadFailure.httpStatus,401);
  const timeoutId='peer-answer-guarantee-timeout-recovery';
  insertRequest(timeoutId,'version_hold',exactStatus(timeoutId));
  responseOverrides.set(timeoutId,()=>{throw new TypeError('fixture socket timeout');});
  await peers.notified(timeoutId);
  let timeoutRow=(peers as any).row(timeoutId);
  assert.equal(JSON.parse(timeoutRow.remote_status_json).originStatusReadFailure.reason,'status_unreachable');
  const timeoutFinal={eventId:'timeout-no-proof-final',kind:'final',text:'Exact peer final',replyBody:'Exact peer final',workDisposition:'completed',
   responder:{peer:'mac',sessionId:`concierge:${target.id}`,inputId:'remote-input',runId:'remote-run'}};
  assert.equal((peers as any).recordReply(timeoutRow,timeoutFinal).recorded,'refused',
   'a timeout also makes cached readiness unusable for a proofless legacy final');
  responseOverrides.delete(timeoutId);mode='valid';calls=0;
  await peers.notified(timeoutId);
  timeoutRow=(peers as any).row(timeoutId);
  assert.equal(JSON.parse(timeoutRow.remote_status_json).originStatusReadFailure,undefined);
  assert.equal((peers as any).recordReply(timeoutRow,timeoutFinal).recorded,'recorded',
   'a fresh exact ready status restores the existing legacy-final fallback');
  const validProofId='peer-answer-guarantee-independent-final-proof';
  const validProofStatus={...exactStatus(validProofId),originStatusReadFailure:{requestId:validProofId,peer:'mac',reason:'status_http_error',httpStatus:404,observedAt:'before'}};
  insertRequest(validProofId,'recorded',validProofStatus);
  const selfContainedFinal={eventId:'self-contained-final-proof',kind:'final',text:'Explicit exact final',replyBody:'Explicit exact final',workDisposition:'completed',
   settlementProof:{version:1,requestId:validProofId,recipientPeer:'mac',targetSessionId:`concierge:${target.id}`,unresolvedObligations:0},
   responder:{peer:'mac',sessionId:`concierge:${target.id}`,inputId:'remote-input',runId:'remote-run'}};
  assert.equal((peers as any).recordReply((peers as any).row(validProofId),selfContainedFinal).recorded,'recorded',
   'a self-contained exact final proof remains usable despite a separate status-read failure');
  const cancelActor={session:source.id,turn:turn.id,inputId:sourceInput.id};
  peers.cancel(cancelActor,malformed404Id,'fixture-authorized-cancel','stop this exact request');
  failed404=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(malformed404Id) as any;
  assert.equal(failed404.outcome,'canceled','the requester’s explicit cancellation remains effective after a failed status read');
  const missingTargetId='peer-answer-guarantee-missing-target';
  insertRequest(missingTargetId,'queued_offline',null,JSON.stringify({requestId:missingTargetId,text:'retained exact body'}));
  responseOverrides.set(missingTargetId,()=>Response.json({requestId:missingTargetId,inputState:'queued',stillWorking:false,execution:null,replies:[]}));
  const client=(peers as any).dependencies.clients.get('mac');
  const adopted=await (peers as any).adoptPeerHeldRequest(client,(peers as any).row(missingTargetId),'fixture idempotency conflict');
  const missingTargetRow=db.query('SELECT status,remote_session_id,remote_address,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(missingTargetId) as any;
  assert.equal(adopted,false);assert.equal(missingTargetRow.status,'queued_offline');assert.equal(missingTargetRow.outcome,null);
  assert.equal(missingTargetRow.remote_session_id,`concierge:${target.id}`,'request-only validation cannot adopt a status without its target fields');
  assert.equal(JSON.parse(missingTargetRow.remote_status_json).originStatusReadFailure.reason,'status_target_invalid');
  const documentedShapeId='peer-answer-guarantee-documented-shape';
  insertRequest(documentedShapeId,'version_hold',exactStatus(documentedShapeId));
  responseOverrides.set(documentedShapeId,()=>Response.json(exactStatus(documentedShapeId,{execution:{turnId:43,runId:'run:43',status:'running',settled:false,
   acknowledged:true,acknowledgedAt:'2026-11-15T00:00:00.000Z',stopped:false,dedicated:true,steeringStatus:null,text:null,error:null,sha256:null},
   replies:[{eventId:'legacy-summary-without-files',kind:'progress',status:'forwarded',text:'Documented older summary',workDisposition:null,createdAtMs:Date.now(),completion:null}]})));
  await peers.notified(documentedShapeId);
  const documentedRow=db.query('SELECT status,outcome FROM session_peer_requests WHERE request_id=?').get(documentedShapeId) as any;
  assert.equal(documentedRow.status,'admitted');assert.equal(documentedRow.outcome,null,
   'documented status remains valid when newer additive execution and file-count fields are omitted');
  assert.ok(db.query("SELECT 1 FROM session_peer_events WHERE event_id='legacy-summary-without-files'").get());
  assert.equal(requestPosts,0,'no status case replays the original peer request');
  mode='wrong-identity';calls=0;await peers.notified(requestId);
  row=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(requestId) as any;
  assert.equal(row.status,'version_hold');assert.equal(row.outcome,null);
  assert.equal(JSON.parse(row.remote_status_json).originStatusReadFailure.reason,'request_id_mismatch');
  mode='contradictory';calls=0;await peers.notified(requestId);
  row=db.query('SELECT status,remote_status_json,outcome FROM session_peer_requests WHERE request_id=?').get(requestId) as any;
  assert.equal(row.status,'version_hold');assert.equal(row.outcome,null);
  assert.equal(JSON.parse(row.remote_status_json).originStatusReadFailure.reason,'answer_guarantee_evidence_incomplete');
  const progressPayload={text:'Original retained progress',turnOutcome:'needs_you'};
  db.query("INSERT INTO session_peer_events(event_id,request_id,kind,payload_json,created_at_ms,status) VALUES('retained-progress',?,'progress',?,?, 'received')")
   .run(requestId,JSON.stringify(progressPayload),Date.now());
  mode='legacy';calls=0;await peers.notified(requestId);
  const restartedPeers=new SessionPeers({self:'cloud',clients:new Map([['mac',new PeerClient('mac','http://fixture.invalid','fixture')]]),owner,
   isOwnerAlive:()=>true,onError:error=>{throw error;}});
  (restartedPeers as any).stopped=false;(restartedPeers as any).peerReadController=new AbortController();
  await restartedPeers.notified(requestId);await restartedPeers.stop();
  assert.equal((peers as any).row(requestId).status,'version_hold','an exact legacy status stays held after restart');
  const legacyRemote=JSON.parse((peers as any).row(requestId).remote_status_json);
  assert.equal(legacyRemote.answerGuaranteeVersion,undefined,'the current exact legacy status replaces stale v1 proof');
  assert.equal(legacyRemote.originStatusReadFailure,undefined,'a valid exact legacy read clears the transport read failure');
  assert.equal(db.query("SELECT count(*) AS n FROM session_peer_events WHERE request_id=? AND json_extract(payload_json,'$.health')='peer answer guarantee unconfirmed'").get(requestId)?.n,3,
   'legacy polling reuses the historical typed notice identity');
  assert.deepEqual(JSON.parse((db.query("SELECT payload_json FROM session_peer_events WHERE event_id='retained-progress'").get() as any).payload_json),progressPayload,
   'progress remains unchanged while the same request is held');
  mode='valid';calls=0;
  await peers.notified(requestId);
  row=db.query('SELECT status,remote_status_json,delivery_json,outcome FROM session_peer_requests WHERE request_id=?').get(requestId) as any;
  remote=JSON.parse(row.remote_status_json);
  assert.equal(row.status,'recorded','an exact upgraded status releases the compatibility hold');
  assert.equal(row.delivery_json,null);assert.equal(row.outcome,null);
  assert.equal(remote.answerGuaranteeVersion,1);assert.equal(remote.answerTaskReady,true);assert.equal(remote.unresolvedChatGptObligations,0);
  assert.equal(remote.originStatusReadFailure,undefined);assert.equal(typeof remote.originStatusReadRecoveredAt,'string');
  assert.equal(calls,1,'hold recovery uses one status response, not a second GET');
  assert.equal(maximumActive,1,'same-request reconciliations never overlap');
  assert.equal(db.query("SELECT count(*) AS n FROM session_peer_events WHERE request_id=? AND json_extract(payload_json,'$.health')='peer answer guarantee unconfirmed'").get(requestId)?.n,3,
   'recovery preserves historical reminders without creating a fourth');
  assert.equal(db.query('SELECT count(*) AS n FROM session_peer_events WHERE request_id=?').get(requestId)?.n,5,
   'only the separate settlement guard event is added; progress and version-hold history stay intact');
  assert.equal(requestPosts,0,'status recovery never replays the accepted peer request');
  const secondId='peer-answer-guarantee-new-request';
  insertRequest(secondId,'recorded',null,null,'peer-guarantee-action-2');
  mode='legacy';calls=0;await peers.notified(secondId);await peers.notified(secondId);
  const newNotice=db.query("SELECT event_id FROM session_peer_events WHERE request_id=? AND json_extract(payload_json,'$.health')='peer answer guarantee unconfirmed'").all(secondId) as {event_id:string}[];
  assert.deepEqual(newNotice,[{event_id:`peer-answer-guarantee-hold:${secondId}`}],
    'a new held request gets one stable notice identity across repeated exact legacy status reads');
  const lateId='peer-answer-guarantee-late-terminal';
  insertRequest(lateId,'version_hold',exactStatus(lateId));
  const late=peers.notified(lateId);await lateStarted;
  db.query("UPDATE session_peer_requests SET status='settled',outcome='answered' WHERE request_id=?").run(lateId);
  releaseLate();await late;
  const lateRow=db.query('SELECT status,outcome FROM session_peer_requests WHERE request_id=?').get(lateId) as any;
  assert.deepEqual(lateRow,{status:'settled',outcome:'answered'},'a terminal completion during an in-flight read is never resurrected');
  assert.equal(requestPosts,0,'neither recovery path posts the request again');
  assert.equal((peers as any).recordReply((peers as any).row(requestId),legacyFinal).recorded,'recorded',
    'the same legacy final is accepted after a fresh exact upgraded ready status');
  await peers.stop();
  assert.equal(cancelPosts,1,'the exact explicit cancellation is also sent through the normal peer revoke path');
  console.log(JSON.stringify({fixture:'peer-answer-guarantee',peerHandoffRequesterPlace:true,offlineDeliveryReconcilesQuietly:true,sustainedPeerRefusalAnnounced:true,
   progressingRetainedRepliesOutliveStatusDeadline:true,malformedStatusPreservedProof:true,nestedExecutionAndReplyValidation:true,
   emptyProgressRejectedBeforeWrite:true,malformedInputErrorRejectedBeforeWrite:true,
   replyDispositionContextValidated:true,validFinalWorkDispositionAccepted:true,
   overlapSerialized:true,exactHoldRecoverySingleRead:true,historicalNoticeIdentitiesPreserved:true,progressPreserved:true,
   failedReadsBlockCachedInference:true,explicitCancelEffective:true,unresolvedDutyBlocksRemoteCancel:true,
   independentFinalProofUsable:true,noReplay:requestPosts===0}));
 }finally{globalThis.fetch=oldFetch;await peers.stop();}

 async function checkOfflinePeerDelivery(){
  const {ensureTable}=await import('../src/repair-notices');
  ensureTable(db);
  const requestId='offline-delivery-fixture';
  const eventId='offline-reply-fixture';
  const input=retainSessionInput({sessionId:target.id,scope:'fixture',actionId:'offline-delivery',kind:'input',origin:'agent',payload:{text:'Retained request'}}).input;
  const queuedTurn=db.query("INSERT INTO turns(session_id,slack_user_msg_ts,user_text,accepted_input_id,status) VALUES(?,'offline-delivery','Retained request',?,'queued') RETURNING id").get(target.id,input.id) as {id:number};
  db.query('UPDATE session_inputs SET turn_id=? WHERE id=?').run(queuedTurn.id,input.id);
  db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,target_session_id,target_input_id,created_at_ms)
    VALUES(?,'fixture','concierge:1','fixture-input','fixture-run',?,?,?)`).run(requestId,target.id,input.id,Date.now());
  const reply=JSON.stringify({text:'Exact retained progress',source:{input_id:input.id,run_id:'fixture-run'}});
  db.query("INSERT INTO session_peer_replies(event_id,request_id,kind,payload_json,created_at_ms) VALUES(?,?,'progress',?,?)").run(eventId,requestId,reply,Date.now());
  const savedReply=()=>db.query('SELECT status,payload_json FROM session_peer_replies WHERE event_id=?').get(eventId);
  const notices=()=>db.query("SELECT key FROM repair_notices WHERE kind='retry_stopped' ORDER BY key").all() as {key:string}[];
  const before=notices();
  const realNow=Date.now;
  let now=realNow();
  let mode:'timeout'|'refused'|'ready'|'canceled'|'pending'|'retry-after-reconnect'='timeout';
  const calls:string[]=[];
  const replyBodies:unknown[]=[];
  const originalFetch=globalThis.fetch;
  const instance=new SessionPeers({self:'cloud',clients:new Map([['fixture',new PeerClient('fixture','http://fixture.invalid','fixture')]]),owner,
   isOwnerAlive:()=>true,onError:error=>{throw error;},now:()=>now});
  const methods=instance as any;
  methods.stopped=false;
  methods.wake=()=>{};
  const delivery=()=>methods.delivery(requestId);
  Date.now=()=>now;
  globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
   const route=new URL(String(input)).pathname.split('/').at(-1)!;
   assert.ok(route==='notify'||route==='replies','reconciliation must never post the original request');
   calls.push(route);
   const replyBody=route==='replies'?JSON.parse(String(init?.body)):null;
   if(replyBody)replyBodies.push(replyBody);
   if(mode==='timeout'){
    now+=16*60_000; // Reproduce expiry of the old operation budget without waiting in real time.
    throw new DOMException('Peer timed out','TimeoutError');
   }
   if(mode==='refused')throw Object.assign(new Error('Connection refused'),{code:'ECONNREFUSED'});
   if(mode==='retry-after-reconnect'){
    mode='ready';
    return new Response(null,{status:503});
   }
   return Response.json(replyBody?{eventId:replyBody.eventId,recorded:mode==='pending'?'pending':'duplicate'}:
    {outcome:mode==='canceled'?'canceled':null});
  }) as typeof fetch;
  try{
   await methods.report(delivery());
   assert.equal(delivery().notified_fingerprint,null,'a timeout cannot acknowledge a new status');
   assert.equal(delivery().closed_at_ms,null);
   now+=61_000;
   await methods.forwardReplies(delivery());
   assert.deepEqual(savedReply(),{status:'pending',payload_json:reply},'a timeout retains the exact reply');
   await methods.report(delivery());
   assert.deepEqual(calls,['notify','replies'],'hot wakes respect the peer offline backoff');
   assert.deepEqual(notices(),before,'transport timeouts file no operation repair notice');

   mode='refused';
   now+=61_000;
   await methods.report(delivery());
   assert.deepEqual(notices(),before,'a new refusal does not announce a routine restart');
   now+=61*60_000;
   await methods.report(delivery());
   assert.equal(notices().length,before.length+1,'sustained refusal still announces through the shared peer breaker');
   assert.ok(notices().some(notice=>notice.key.startsWith('retry:peer:fixture:')));

   mode='ready';
   now+=61_000;
   await methods.forwardReplies(delivery());
   assert.deepEqual(savedReply(),{status:'forwarded',payload_json:reply});
   assert.deepEqual(replyBodies[1],replyBodies[0],'reconnect carries the original event and payload');
   await methods.report(delivery());
   assert.ok(delivery().notified_fingerprint,'only an answer acknowledges the changed status');

   const pendingId='offline-origin-pending-fixture';
   db.query("INSERT INTO session_peer_replies(event_id,request_id,kind,payload_json,created_at_ms) VALUES(?,?,'progress',?,?)").run(pendingId,requestId,reply,now);
   const pendingStatus=()=>db.query('SELECT status FROM session_peer_replies WHERE event_id=?').get(pendingId)?.status;
   mode='pending';
   await methods.forwardReplies(delivery());
   assert.equal(pendingStatus(),'pending','an origin holding the reply has not confirmed delivery');
   mode='timeout';
   await methods.report(delivery()); // Status delivery, rather than the reply, discovers the outage.
   await methods.forwardReplies(delivery());
   assert.equal(pendingStatus(),'pending');
   mode='retry-after-reconnect';
   now+=61_000;
   await methods.forwardReplies(delivery());
   assert.equal(pendingStatus(),'forwarded','offline time cannot exhaust an earlier pending reply on the first transient reconnect error');
   assert.equal(notices().length,before.length+1,'reconnect creates no additional repair notice');
   await methods.report(delivery());

   mode='canceled';
   await methods.report(delivery());
   assert.ok(delivery().closed_at_ms,'the unchanged queued status still checks for origin cancellation');
  }finally{
   Date.now=realNow;
   globalThis.fetch=originalFetch;
   await instance.stop();
  }
 }
}
async function checkPeerHandoffProposal(){
 const [{db,getSessionById},{createNativeSession,retainSessionInput,enqueueSessionInput,nativeRunId,updateSessionMetadata},
  {SessionOwner,sessionAddress},{SessionPeers,PeerClient},{SessionCommunicationCoordinator}]=await Promise.all([
  import('../src/state'),import('../src/session-inputs'),import('../src/session-owner'),
  import('../src/session-peers'),import('../src/session-communication')]);
 const previousMachine=process.env.CONCIERGE_PEER_NAME;
 process.env.CONCIERGE_PEER_NAME='mac'; // The Mac has no Lab key. Use neither a real Lab nor a provider.
 const owner=()=>new SessionOwner({wake(){},steer(){return false;},available(){return true;}} as any,process.cwd());
 const origin=owner(),receiver=owner();
 const address='127.0.0.1';
 let dropProposalResponse=false;
 let beforeOpenProof:(()=>void)|undefined;
 const post=(path:string,body:unknown,authenticated=false)=>new Request(`http://fixture${path}`,{method:'POST',
  headers:{'content-type':'application/json',...(authenticated?{'x-concierge-verified-peer':'1'}:{})},body:JSON.stringify(body)});
 const listener=(owner:InstanceType<typeof SessionOwner>)=>Bun.serve({hostname:address,port:0,async fetch(request){
  if(request.headers.get('authorization')!=='Bearer disposable-peer-token')return new Response(null,{status:401});
  const path=new URL(request.url).pathname;
  const response=(await owner.handle(post(path,await request.json(),true)))!;
  if(owner===origin&&path==='/sessions/v1/peers/handoff-proposals/state'){
   beforeOpenProof?.();
   beforeOpenProof=undefined;
  }
  if(dropProposalResponse&&owner===receiver&&path==='/sessions/v1/peers/handoff-proposals'&&response.ok){
   dropProposalResponse=false;
   await response.body?.cancel();
   return new Response(null,{status:503});
  }
  return response;
 }});
 const originHttp=listener(origin),receiverHttp=listener(receiver);
 const configure=(host:string,remote:string,port:number,owner:InstanceType<typeof SessionOwner>)=>{
  const peers=new SessionPeers({self:host,clients:new Map([[remote,new PeerClient(remote,`http://${address}:${port}`,'disposable-peer-token')]]),
   owner,onError:error=>{throw error;},isOwnerAlive:()=>true});
  const fixture=peers as any;
  fixture.stopped=false;
  fixture.wake=()=>{};
  const communication=new SessionCommunicationCoordinator({owner,peers,onError:error=>{throw error;},isOwnerAlive:()=>true});
  (communication as any).stopped=false;
  communication.wake=()=>{};
  owner.communication=communication;
  return communication;
 };
 const sourceOwner=configure('cloud','mac',receiverHttp.port,origin);
 const targetOwner=configure('mac','cloud',originHttp.port,receiver);
 const session=()=>createNativeSession('codex',{title:'Disposable peer handoff'});
 const originalRequester=session(),requester=session(),helper=session(),originalTarget=session();
 const live=(sessionId:number,id:string=randomUUID(),requestId?:string)=>{
  const input=enqueueSessionInput(retainSessionInput({id,sessionId,scope:'peer-proposal-fixture',actionId:id,kind:'input',origin:'agent',
   payload:{text:'Disposable peer handoff fixture.'},requestId}).input.id);
  db.query("UPDATE turns SET status='running',provider_admission_intended_at=CURRENT_TIMESTAMP WHERE id=?").run(input.turn_id);
  return {input_id:input.id,run_id:nativeRunId(input.turn_id!),turn:input.turn_id!};
 };
 const first=live(originalRequester.id),current=live(requester.id),unrelated=live(helper.id);
 const transfer=(from:number,to:number)=>db.query(`INSERT INTO session_handoffs(id,predecessor_session_id,successor_session_id,state,
  action_id,caller_session_id,reason,requesting_input_id,requesting_run_id,inventory_json,inventory_digest)
  VALUES(?,?,?,'accepted','fixture',?,'Retained transfer',?,'fixture','{}','fixture')`).run(randomUUID(),from,to,from,randomUUID());
 transfer(originalRequester.id,requester.id);
 const retainRequest=(target:ReturnType<typeof session>,queued=false)=>{
  const requestId=randomUUID(),input=retainSessionInput({id:`request:${requestId}`,sessionId:target.id,
   scope:'peer-proposal-fixture',actionId:requestId,kind:'input',origin:'agent',payload:{text:'Disposable peer work.'},requestId}).input;
  const turn=enqueueSessionInput(input.id).turn_id!;
  if(!queued)db.query("UPDATE turns SET status='done',provider_input_acknowledged_at=CURRENT_TIMESTAMP WHERE id=?").run(turn);
  db.query(`INSERT INTO session_peer_requests(request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,payload_json,payload_hash,
   remote_session_id,remote_address,remote_operation_id,status,due_at_ms,created_at_ms)
   VALUES(?,'mac',?,?,?,?,'{"requestedEffect":"work"}','fixture',?,?,?,'recorded',?,?)`)
   .run(requestId,originalRequester.id,first.turn,first.input_id,requestId,`concierge:${target.id}`,sessionAddress(target),input.id,Date.now()+60_000,Date.now());
  retainSessionInput({sessionId:originalRequester.id,scope:'peer-handoff-origin-fixture',actionId:requestId,kind:'request',origin:'agent',
   sourceInputId:first.input_id,sourceRunId:first.run_id,payload:{text:'Exact disposable peer work request.'},requestId});
  db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,target_session_id,target_input_id,
   requested_effect,origin_provenance_json,created_at_ms) VALUES(?,'cloud',?,?,?,?,?,'work','{}',?)`)
   .run(requestId,`concierge:${originalRequester.id}`,first.input_id,first.run_id,target.id,input.id,Date.now());
  return requestId;
 };
 const briefFor=(id:string)=>db.query("SELECT turn_id,session_id FROM session_inputs WHERE id=?").get(`handoff:${id}`) as {turn_id:number;session_id:number};
 const startBrief=(id:string)=>{
  const brief=briefFor(id);
  db.query("UPDATE turns SET status='running',provider_admission_intended_at=CURRENT_TIMESTAMP WHERE id=?").run(brief.turn_id);
  return {input_id:`handoff:${id}`,run_id:nativeRunId(brief.turn_id)};
 };
 try {
  const requestId=retainRequest(originalTarget);
  const localSource=live(originalTarget.id);
  const local=await targetOwner.handoff({verb:'propose',address:sessionAddress(originalTarget),source:localSource,
   provider:'cx-luna',reason:'Disposable earlier local handoff',action_id:'first-local-proposal'}) as {handoffId:string;digest:string};
  const continuation=startBrief(local.handoffId);
  const acceptedLocal=await targetOwner.handoff({verb:'accept',source:continuation,handoff_id:local.handoffId,digest:local.digest,
   action_id:'first-local-acceptance'}) as {accepted:boolean};
  assert.equal(acceptedLocal.accepted,true);
  const target=getSessionById(briefFor(local.handoffId).session_id)!;
  db.query("UPDATE turns SET status='done',provider_input_acknowledged_at=CURRENT_TIMESTAMP WHERE id=?").run(briefFor(local.handoffId).turn_id);
  const proposal={verb:'propose' as const,source:current,address:`mac/${sessionAddress(target)}`,
   request_id:requestId,provider:'cx-luna',reason:'Disposable requester place check',action_id:'peer-handoff'};
  const delivery=()=>db.query('SELECT target_session_id,target_input_id,closed_at_ms FROM session_peer_deliveries WHERE request_id=?').get(requestId);
  const before=delivery();
  const unverified=await receiver.handle(post('/sessions/v1/peers/handoff-proposals',{}));
  assert.equal(unverified?.status,403,'only the verified peer entrance can send a proposal');
  const peerAsCaller=await origin.handle(post('/sessions/v1/handoffs',{peerRequestId:requestId},true));
  assert.equal(peerAsCaller?.status,403,'a peer connection cannot originate a proposal as a local run');
  await assert.rejects(targetOwner.handoff({...proposal,address:sessionAddress(target),request_id:undefined,source:unrelated}),/holder of an open requester/);
  await assert.rejects(sourceOwner.handoff({...proposal,source:unrelated}),/holder of this peer request/);
  await assert.rejects(sourceOwner.handoff({...proposal,source:first}),/work was handed off/);
  await assert.rejects(sourceOwner.handoff({...proposal,address:`mac/${sessionAddress(originalTarget)}`,action_id:'former-target'}),/unavailable or already superseded/);
  db.query("UPDATE session_peer_requests SET status='queued_offline' WHERE request_id=?").run(requestId);
  await assert.rejects(sourceOwner.handoff({...proposal,action_id:'unconfirmed-admission'}),/exact acceptance receipt/);
  db.query("UPDATE session_peer_requests SET status='recorded' WHERE request_id=?").run(requestId);
  db.query("DELETE FROM session_handoff_items WHERE handoff_id=? AND kind='owed' AND ref=?").run(local.handoffId,requestId);
  await assert.rejects(sourceOwner.handoff({...proposal,action_id:'missing-transfer'}),/original peer admission does not match/);
  db.query("INSERT INTO session_handoff_items(handoff_id,kind,ref,from_session_id,to_session_id) VALUES(?,'owed',?,?,?)")
   .run(local.handoffId,requestId,originalTarget.id,target.id);
  db.query('UPDATE session_peer_deliveries SET closed_at_ms=? WHERE request_id=?').run(Date.now(),requestId);
  await assert.rejects(sourceOwner.handoff({...proposal,action_id:'closed-delivery'}),/not open work held/);
  db.query('UPDATE session_peer_deliveries SET closed_at_ms=NULL WHERE request_id=?').run(requestId);
  updateSessionMetadata(target.id,{suspended:true});
  await assert.rejects(sourceOwner.handoff({...proposal,action_id:'paused'}),/predecessor is paused/);
  updateSessionMetadata(target.id,{suspended:false});
  updateSessionMetadata(target.id,{providerChosenBy:'tejas'});
  await assert.rejects(sourceOwner.handoff({...proposal,action_id:'pinned'}),/Tejas chose/);
  updateSessionMetadata(target.id,{providerChosenBy:undefined});
  const pinnedDuty=retainRequest(target);
  db.query('UPDATE session_peer_deliveries SET origin_provenance_json=? WHERE request_id=?').run(JSON.stringify({
   originatingHuman:{inputId:'fixture-human-choice',sessionId:'cloud:1'},humanProviderChoices:['codex'],
  }),pinnedDuty);
  await assert.rejects(sourceOwner.handoff({...proposal,action_id:'sibling-provider-pin'}),/Tejas chose/);
  db.query('UPDATE session_peer_deliveries SET closed_at_ms=? WHERE request_id=?').run(Date.now(),pinnedDuty);
  assert.deepEqual(delivery(),before);
  dropProposalResponse=true;
  await assert.rejects(sourceOwner.handoff(proposal),/proposal is unconfirmed/);
  assert.deepEqual(delivery(),before,'a lost proposal receipt cannot move the request');
  const result=await sourceOwner.handoff(proposal) as {handoffId:string;address:string;state:string;duplicate:boolean;inventory?:unknown};
  assert.equal(result.state,'proposed');
  assert.equal(result.duplicate,true,'the exact retry reads the proposal already committed on the peer');
  assert.equal(result.inventory,undefined,'the requester receives only the proposal receipt');
  assert.match(result.address,/^mac\/session:/);
  assert.deepEqual(delivery(),before,'the proposal cannot move the request');
  assert.equal((await sourceOwner.handoff(proposal) as {handoffId:string;duplicate:boolean}).handoffId,result.handoffId);
  await assert.rejects(sourceOwner.handoff({...proposal,reason:'Changed retry payload'}),/Idempotency conflict/);
  const brief=briefFor(result.handoffId);
  const acceptance={verb:'accept' as const,handoff_id:result.handoffId,digest:'stale',action_id:'accept'};
  await assert.rejects(targetOwner.handoff({...acceptance,source:unrelated}),/Only the successor/);
  const successorSource=startBrief(result.handoffId);
  const ambiguous=enqueueSessionInput(retainSessionInput({sessionId:target.id,scope:'peer-proposal-fixture',actionId:'ambiguous',
   kind:'input',origin:'agent',payload:{text:'An earlier message may have reached its provider.'}}).input.id);
  db.query("UPDATE turns SET provider_admission_intended_at=CURRENT_TIMESTAMP,provider_turn_id='possible-submission' WHERE id=?").run(ambiguous.turn_id);
  const changed=await targetOwner.handoff({...acceptance,source:successorSource}) as {accepted:boolean;digest:string};
  assert.equal(changed.accepted,false,'the local successor still needs an exact digest');
  const unsafe=await targetOwner.handoff({...acceptance,source:successorSource,digest:changed.digest}) as {accepted:boolean;reason:string};
  assert.equal(unsafe.accepted,false,'even the current digest cannot move a possibly submitted input');
  assert.match(unsafe.reason,/queued input may have reached/);
  assert.deepEqual(delivery(),before);
  db.query("UPDATE turns SET status='done',provider_input_acknowledged_at=CURRENT_TIMESTAMP WHERE id=?").run(ambiguous.turn_id);
  const settled=await targetOwner.handoff({...acceptance,source:successorSource,digest:changed.digest}) as {accepted:boolean;digest:string};
  assert.equal(settled.accepted,false,'settling the input still requires a new digest');
  const accepted=await targetOwner.handoff({...acceptance,source:successorSource,digest:settled.digest}) as {accepted:boolean};
  assert.equal(accepted.accepted,true);
  assert.equal(delivery()?.target_session_id,brief.session_id);
  assert.equal(delivery()?.closed_at_ms,null);
  assert.equal(db.query('SELECT COUNT(*) AS n FROM session_inputs WHERE id=?').get(`request:${requestId}`)?.n,1);
  const status=targetOwner.peersOrNull()!.status(requestId);
  assert.equal(status.custodyPlacement?.transfers.length,2,'the actual recipient status reports both ordinary transfers');
  db.query('UPDATE session_peer_requests SET remote_status_json=? WHERE request_id=?').run(JSON.stringify(status),requestId);
  assert.equal(sourceOwner.peersOrNull()!.inspect(requestId).target_session_id,`mac:${brief.session_id}`,'the requester recognizes the full chain');
  db.query('UPDATE sessions SET binding_generation=binding_generation+1 WHERE id=?').run(target.id);
  assert.equal((await sourceOwner.handoff(proposal) as {state:string}).state,'accepted','a retry finds the proposal after custody moves');
  await assert.rejects(sourceOwner.handoff({...proposal,action_id:'stale-binding'}),/exact session binding changed/);
  db.query("UPDATE session_peer_requests SET outcome='answered',status='settled' WHERE request_id=?").run(requestId);
  await assert.rejects(sourceOwner.handoff(proposal),/must still be open work/);
  const cancelTarget=session(),cancelRequest=retainRequest(cancelTarget,true);
  const pending=await sourceOwner.handoff({...proposal,request_id:cancelRequest,address:`mac/${sessionAddress(cancelTarget)}`,
   action_id:'cancel-after-proposal'}) as {handoffId:string};
  const cancelAsLocal=await receiver.handle(post(`/sessions/v1/peers/requests/${cancelRequest}/cancel`,{}));
  assert.equal(cancelAsLocal?.status,403);
  const canceled=await receiver.handle(post(`/sessions/v1/peers/requests/${cancelRequest}/cancel`,{},true));
  assert.equal(canceled?.ok,true);
  assert.equal(db.query("SELECT state FROM session_handoffs WHERE id=?").get(pending.handoffId)?.state,'withdrawn');
  assert.equal(db.query("SELECT status FROM turns WHERE id=?").get(briefFor(pending.handoffId).turn_id)?.status,'cancelled');
  assert.equal(db.query('SELECT target_session_id FROM session_peer_deliveries WHERE request_id=?').get(cancelRequest)?.target_session_id,cancelTarget.id);
  const racedTarget=session(),racedRequest=retainRequest(racedTarget);
  const raced=await sourceOwner.handoff({...proposal,request_id:racedRequest,address:`mac/${sessionAddress(racedTarget)}`,
   action_id:'stop-during-acceptance'}) as {handoffId:string};
  const racedSource=startBrief(raced.handoffId);
  const racedAcceptance={...acceptance,handoff_id:raced.handoffId,source:racedSource};
  const fresh=await targetOwner.handoff(racedAcceptance) as {digest:string};
  beforeOpenProof=()=>db.query('UPDATE turns SET stop_requested_at=CURRENT_TIMESTAMP WHERE id=?').run(briefFor(raced.handoffId).turn_id);
  await assert.rejects(targetOwner.handoff({...racedAcceptance,digest:fresh.digest}),/exact live run/);
  assert.equal(db.query('SELECT target_session_id FROM session_peer_deliveries WHERE request_id=?').get(racedRequest)?.target_session_id,racedTarget.id);
  // The next admitted successor turn sees a terminal origin before delivery notification arrives.
  const next=live(briefFor(raced.handoffId).session_id);
  db.query("UPDATE session_peer_requests SET outcome='answered',status='settled' WHERE request_id=?").run(racedRequest);
  await assert.rejects(targetOwner.handoff({...racedAcceptance,source:next,digest:fresh.digest}),/original work is already closed/);
  assert.equal(db.query("SELECT state FROM session_handoffs WHERE id=?").get(raced.handoffId)?.state,'withdrawn');
  assert.equal(db.query('SELECT target_session_id FROM session_peer_deliveries WHERE request_id=?').get(racedRequest)?.target_session_id,racedTarget.id);
 }finally{
  await Promise.all([originHttp.stop(true),receiverHttp.stop(true)]);
  if(previousMachine===undefined)delete process.env.CONCIERGE_PEER_NAME;
  else process.env.CONCIERGE_PEER_NAME=previousMachine;
 }
}
if(import.meta.main){if(process.argv[2]==='--child')child().then(()=>process.exit(0),error=>{console.error(error);process.exit(1);});else console.log(JSON.stringify(await checkPeerAnswerGuarantee()));}
