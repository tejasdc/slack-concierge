import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {INBOX_QUIET_SERVICE_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch=mkdtempSync(join(tmpdir(),'concierge-quiet-service-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=INBOX_QUIET_SERVICE_TEST_AUTHORIZATION;
const [{db,claimNextQueuedTurn,finishTurn,getSessionById,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},
  {SessionOwner},{SessionCommunicationCoordinator},{nativeRunId,updateSessionMetadata,retainSessionInput,enqueueSessionInput},
  {topicsCommand,readsForTurn},{threadOwedByTurn,relayUnpostedAnswer,inboxThreadRoot,inboxHistory,inboxMessageById},{undeliveredReturnRows},{recordSessionEvent},{inboxRootResolver,sourceMessagePage},{preparedInboxDisplay}]=await Promise.all([
  import('../src/state'),import('../src/session-owner'),import('../src/session-communication'),
  import('../src/session-inputs'),import('../src/session-topics'),import('../src/session-inbox'),import('../src/session-return-audit'),import('../src/session-inputs'),import('../src/presentation-message-source'),import('../src/presentation-inbox-display')]);
const owner=new SessionOwner({available:()=>true,wake:()=>{},stop:async()=>false,steer:()=>false},scratch);
const communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,onError:error=>{throw error;}});
owner.communication=communication;
const run=()=>{
  const claim=claimNextQueuedTurn('quiet-service-fixture');assert.ok(claim);
  assert.ok(markTurnProviderAdmissionIntended(claim.turn_id,'quiet-service-fixture',claim.dispatch_attempt));
  acknowledgeTurnProviderInput(claim.turn_id,'quiet-service-fixture',claim.dispatch_attempt,[]);
  return {claim,source:{input_id:claim.accepted_input_id!,run_id:nativeRunId(claim.turn_id)}};
};
try{
  communication.start();await communication.idle();
  const created=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat',firstInput:{text:'Keep the work thread focused.'}});
  const sessionId=Number(created.session.id.slice(10));updateSessionMetadata(sessionId,{inbox:true});
  const first=run(),root=first.source.input_id;
  const actor={sessionId,turnId:first.claim.turn_id,inputId:root,runId:first.source.run_id};
  const area=topicsCommand(actor,{verb:'area.create',action_id:'area',name:'Quiet service fixture'}).area;
  topicsCommand(actor,{verb:'create',action_id:'topic',title:'Work thread',roots:[root],area_ids:[area.id]});
  assert.throws(()=>communication.outcome({source:first.source,action_id:'human-silent',outcome:'done'}),/why he need not read/);
  db.query(`INSERT INTO session_communication_requests(request_id,source_channel,source_message_ts,source_turn_id,source_session_id,
    source_root_ts,action_id,target_session_id,target_channel,target_root_ts,payload_json,payload_hash,due_at_ms,created_at_ms)
    VALUES('local-request','native','fixture',?,?,?,'fixture',?,'native','fixture','{}','fixture',0,0)`)
    .run(first.claim.turn_id,sessionId,root,sessionId);
  db.query(`INSERT INTO session_peer_requests(request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,
    payload_json,payload_hash,remote_session_id,remote_address,remote_operation_id,due_at_ms,created_at_ms)
    VALUES('peer-request','mac',?,?,?,'fixture','{}','fixture','remote','remote','remote',0,0)`)
    .run(sessionId,first.claim.turn_id,root);
  for(const table of ['session_communication','session_peer'])for(const kind of ['overdue','final']){
    const id=`${table}-${kind}`;
    db.query(`INSERT INTO ${table}_events(event_id,request_id,kind,payload_json,status,created_at_ms) VALUES(?,?,?,'{}','received',0)`)
      .run(id,table==='session_peer'?'peer-request':'local-request',kind);
  }
  finishTurn(first.claim.turn_id,'done','Initial human turn.');
  const session=getSessionById(sessionId)!;
  const cases=[
    ...['thread-upkeep:','unfiled-wake:','request-reminder:','question-reminder:','question-todo-done:',
      'direct-todo-done:','question-returned:','handoff-notice:','background-job:','update-wait:','area-theme:']
      .map(prefix=>({id:prefix+randomUUID(),quiet:true,marked:false})),
    {id:'marked-service:'+randomUUID(),quiet:true,marked:true},
    {id:'ordinary-service:'+randomUUID(),quiet:false,marked:false},
    {id:'agent-question:'+randomUUID(),quiet:false,marked:true,agent:true},
    ...['session_communication','session_peer'].flatMap(table=>['overdue','final'].map(kind=>({
      id:`return:${table}-${kind}`,quiet:kind==='overdue',marked:false,
      requestId:table==='session_peer'?'peer-request':'local-request',
    }))),
  ];
  const handoffOriginal=cases.find(item=>item.id.startsWith('request-reminder:'))!;
  cases.push({id:`handoff-input:fixture:${handoffOriginal.id}`,quiet:true,marked:false});
  for(const item of cases){
    const handoff=item.id.startsWith('handoff-input:');
    retainSessionInput({id:item.id,sessionId,scope:handoff?'handoff:fixture':`session:${root}`,
      actionId:handoff?handoffOriginal.id:item.id,kind:'input',
      origin:item.agent?'agent':'service',sourceInputId:root,sourceRunId:first.source.run_id,
      ...('requestId' in item?{requestId:item.requestId}:{}),
      payload:{text:'You do not need to reply to this.',...(item.marked?{threadReplyNotRequired:true}:{})}});
    enqueueSessionInput(item.id);
    const current=run();
    assert.equal(current.source.input_id,item.id);
    const owed=inboxThreadRoot(sessionId,item.id);
    assert.ok(owed,'the notice has an actual thread destination');
    assert.equal(threadOwedByTurn(session,item.id),item.quiet?null:owed,item.id);
    if(item.quiet){
      communication.outcome({source:current.source,action_id:'quiet-close',outcome:'done'});
      assert.equal(relayUnpostedAnswer({sessionId,turnId:current.claim.turn_id,inputId:item.id,text:'Maintenance finished.'}),null);
      assert.equal(db.query("SELECT count(*) AS n FROM session_owner_events WHERE turn_id=? AND kind='post'").get(current.claim.turn_id)?.n,0);
    }else{
      assert.throws(()=>communication.outcome({source:current.source,action_id:'must-post',outcome:'done'}),/Post the answer first/);
      assert.equal(relayUnpostedAnswer({sessionId,turnId:current.claim.turn_id,inputId:item.id,text:'Substantive answer.'}),owed);
    }
    const turnId=current.claim.turn_id;
    const resultId=`result:${turnId}`;
    recordSessionEvent({eventId:resultId,sessionId,turnId,inputId:item.id,kind:"result",payload:{text:"Finished."}});
    if(item.quiet){
      const history=inboxHistory(session,null,200)!.messages;
      assert.ok(!history.some(message=>message.id===item.id||message.id===resultId),item.id);
      assert.equal(inboxMessageById(sessionId,resultId),null);
      assert.deepEqual(readsForTurn(sessionId,turnId,new Set([owed])),[]);
      const prepare=()=>sourceMessagePage(db,0,Number.MAX_SAFE_INTEGER,1000,inboxRootResolver(db)).messages;
      assert.ok(!prepare().some(message=>message.messageId===item.id||message.messageId===resultId),item.id);
      // A deliberately addressed post is still visible even when the opening input is private.
      recordSessionEvent({eventId:`post:explicit:${turnId}`,sessionId,turnId,inputId:root,kind:'post',
        payload:{text:'A deliberate answer.',threadRoot:root,replyToMessage:{kind:'message',messageId:item.id}}});
      assert.ok(inboxHistory(session,null,200)!.messages.some(message=>message.id===`post:explicit:${turnId}`),item.id);
      assert.ok(prepare().some(message=>message.messageId===`post:explicit:${turnId}`&&message.root===root),item.id);
    }
    finishTurn(turnId,"done","Finished.");
  }
  const upkeep=owner.admit({sessionId,inputId:'thread-upkeep:mixed',origin:'service',
    sourceInputId:root,sourceRunId:first.source.run_id,requestId:'local-request',text:'Upkeep notice',threadReplyNotRequired:true});
  const mixed=run(),mixedTurn=mixed.claim.turn_id;
  assert.equal(mixed.source.input_id,upkeep.id);
  const {input:humanInput}=retainSessionInput({sessionId,scope:'mixed-test',actionId:'human-question',kind:'input',
    origin:'human',payload:{text:'What is the result?',replyToMessage:{kind:'message',messageId:root}}});
  db.query(`INSERT INTO turn_steering_messages(turn_id,slack_user_msg_ts,user_text,replay_text,accepted_input_id,status)
    VALUES(?,'mixed-input','What is the result?','What is the result?',?,'sent')`).run(mixedTurn,humanInput.id);
  recordSessionEvent({eventId:`input:${humanInput.id}`,sessionId,turnId:mixedTurn,inputId:humanInput.id,kind:'accepted',payload:{}});
  recordSessionEvent({eventId:"turn_outcome:action:earlier-upkeep",sessionId,turnId:mixedTurn,inputId:upkeep.id,kind:"turn_outcome",payload:{outcome:"done"}});
  recordSessionEvent({eventId:"session-route:earlier-upkeep",sessionId,turnId:mixedTurn,inputId:upkeep.id,kind:"session_route",payload:{sourceMessageId:upkeep.id}});
  const humanResult=`result:${mixedTurn}`;
  recordSessionEvent({eventId:humanResult,sessionId,turnId:mixedTurn,inputId:upkeep.id,kind:'result',payload:{text:'The genuine answer.'}});
  assert.equal(inboxMessageById(sessionId,humanResult)?.inputId,humanInput.id);
  assert.equal(inboxThreadRoot(sessionId,humanInput.id),root);
  assert.equal(readsForTurn(sessionId,mixedTurn,new Set([root]))[0]?.messageId,humanResult);
  const prepared=sourceMessagePage(db,0,Number.MAX_SAFE_INTEGER,1000,inboxRootResolver(db)).messages;
  const genuine=prepared.find(message=>message.messageId===humanResult);
  assert.equal(genuine?.root,root);
  assert.equal(genuine?.inputId,humanInput.id);
  assert.equal(preparedInboxDisplay(db,sessionId,genuine!.sequence,humanResult)?.preview.inputId,humanInput.id);
  assert.ok(!prepared.some(message=>message.messageId===upkeep.id));
  finishTurn(mixedTurn,'done','The genuine answer.');
  enqueueSessionInput(humanInput.id);
  const reverse=run(),reverseTurn=reverse.claim.turn_id;
  assert.equal(reverse.source.input_id,humanInput.id);
  const {input:quietSteering}=retainSessionInput({sessionId,scope:"mixed-test",actionId:"steered-upkeep",kind:"input",
    origin:"service",payload:{text:"A later upkeep notice.",threadReplyNotRequired:true}});
  db.query(`INSERT INTO turn_steering_messages(turn_id,slack_user_msg_ts,user_text,replay_text,accepted_input_id,status)
    VALUES(?,'reverse-input','Later upkeep','Later upkeep',?,'sent')`).run(reverseTurn,quietSteering.id);
  const privateResult=`result:${reverseTurn}`;
  recordSessionEvent({eventId:privateResult,sessionId,turnId:reverseTurn,inputId:humanInput.id,kind:"result",payload:{text:"Private closing words."}});
  assert.equal(inboxMessageById(sessionId,privateResult),null);
  assert.deepEqual(readsForTurn(sessionId,reverseTurn,new Set([root])),[]);
  assert.ok(!sourceMessagePage(db,0,Number.MAX_SAFE_INTEGER,1000,inboxRootResolver(db)).messages.some(message=>message.messageId===privateResult));
  finishTurn(reverseTurn,"done","Private closing words.");

  assert.throws(()=>owner.admit({sessionId,inputId:'untrusted-waiver',origin:'agent',sourceInputId:root,
    sourceRunId:first.source.run_id,requestId:'untrusted',text:'Question',threadReplyNotRequired:true}),/Only a service input/);
  db.query("UPDATE session_communication_requests SET source_input_id=? WHERE request_id='local-request'").run(root);
  for(const [table,requestId,cancellationText] of [
    ['session_communication','local-request','The requesting session canceled this request. The worker is told to stop.'],
    ['session_peer','peer-request','The requesting session canceled this request. The worker on the peer is told to stop.'],
  ] as const){
    const eventId=`${table}-final`;
    for(const [payload,expected] of [
      [{outcome:'canceled',output:null,text:cancellationText},false],
      [{outcome:'canceled',output:null,text:'Agent, which now holds the requester\'s place, canceled this request. The worker is told to stop.'},false],
      [{outcome:'canceled',output:{stoppedBy:'not-tejas'},text:cancellationText},true],
      [{outcome:'failed',output:null,text:cancellationText},true],
      [{outcome:'answered',text:'The requested answer.'},true],
    ] as const){
      db.query(`UPDATE ${table}_requests SET outcome=?,status='settled' WHERE request_id=?`).run(payload.outcome,requestId);
      db.query(`UPDATE ${table}_events SET payload_json=?,status='recorded' WHERE event_id=?`).run(JSON.stringify(payload),eventId);
      for(const rows of [undeliveredReturnRows(600_001),undeliveredReturnRows(600_001,30)])
        assert.equal(rows.some(row=>row.event_id===eventId),expected,`${table}: ${JSON.stringify(payload)}`);
    }
  }
  console.log('The return audit and stuck-work watch ignore requester cancellation receipts while tracking owed results.');
  console.log('Quiet service notices close without posts or relay; human silence, agent questions and genuine service returns retain their guards.');
}finally{
  await communication.stop();db.close();rmSync(scratch,{recursive:true,force:true});
}
