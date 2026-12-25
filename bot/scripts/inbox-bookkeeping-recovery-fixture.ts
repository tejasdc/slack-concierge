import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {INBOX_BOOKKEEPING_RECOVERY_TEST_AUTHORIZATION} from '../src/test-authorizations';
import {observeStorageOperation} from '../src/storage-observation';

const scratch=mkdtempSync(join(tmpdir(),'concierge-inbox-bookkeeping-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=INBOX_BOOKKEEPING_RECOVERY_TEST_AUTHORIZATION;

const [{db},{createNativeSession,getAcceptedSessionInput,recordHeldInputReceiptEvent,recordSessionEvent,retainSessionInput},topics]=await Promise.all([
  import('../src/state'),import('../src/session-inputs'),import('../src/session-topics')]);

try {
  const inbox=createNativeSession('codex',{title:'Inbox recovery fixture',summary:'Inbox recovery fixture',inbox:true});
  const accepted=(origin:'human'|'agent'|'service',id:string,text:string,sourceInputId?:string,requestId?:string)=>{
    retainSessionInput({id,sessionId:inbox.id,scope:origin==='human'?'surface:thinkering':`session:${sourceInputId??id}`,
      actionId:randomUUID(),kind:'input',origin,payload:{text},sourceInputId,requestId});
    recordSessionEvent({eventId:`accepted:${id}`,sessionId:inbox.id,inputId:id,kind:'accepted',payload:{text}});
  };
  const human=`human-${randomUUID()}`;
  accepted('human',human,'Please keep this work open.');
  const agentWork=`request:${randomUUID()}`;
  accepted('agent',agentWork,'I am doing the work you requested.',human,agentWork.slice('request:'.length));
  const returned=`return:${randomUUID()}`;
  accepted('service',returned,'The agent answered the earlier request.',agentWork,agentWork.slice('request:'.length));
  const upkeep=`thread-upkeep:${randomUUID()}`;
  accepted('service',upkeep,'The original work still needs attention.',agentWork,agentWork.slice('request:'.length));
  const groupedUpkeep=`thread-upkeep:${randomUUID()}`;
  accepted('service',groupedUpkeep,'The returned result needs no new request.',agentWork,agentWork.slice('request:'.length));
  assert.equal(topics.migrateInboxTopics().migrated,true);
  assert.deepEqual((db.query('SELECT count(*) AS n FROM inbox_requests').get() as {n:number}).n,1);
  for(const root of [agentWork,returned,upkeep,groupedUpkeep])
    assert.equal(db.query('SELECT 1 FROM inbox_topic_roots WHERE root_input_id=?').get(root),null);

  // Older versions already recovered these service and agent roots. Recreate their
  // retained migration events and projections, including work assigned later.
  const at=new Date().toISOString(),by={kind:'owner',sessionId:`concierge:${inbox.id}`};
  const recovered=(root:string,roots:string[]=[],laterDispatch:boolean|string=false)=>{
    const topicId=`topic:${randomUUID()}`,requestId=`req:${randomUUID()}`;
    const topic={topicId,sessionId:inbox.id,title:'Recovered thread',summary:'',state:'open',setAside:null,
      aliases:[],revision:1,recovered:true,readSequence:0,closure:null,createdBy:by,createdAt:at,updatedAt:at};
    const request={requestId,topicId,title:topic.title,brief:'',state:'open',disposition:null,revision:1,
      sources:[{inputId:root}],dispatches:[],closure:null,createdAt:at,updatedAt:at};
    const payload={change:'created',topicId,topic,roots:[root,...roots].map(rootInputId=>({rootInputId,topicId,placedAt:at,placedBy:by,reason:'old migration'})),
      request,questions:[],by,reason:'old migration',revision:1,recovered:true};
    recordSessionEvent({eventId:`topic-migration:${root}`,sessionId:inbox.id,kind:'topic',payload});
    topics.applyTopicChange('topic',payload);
    if(laterDispatch){
      const updatedAt=new Date().toISOString();
      const dispatchId=typeof laterDispatch==='string'?laterDispatch:randomUUID();
      const assigned={...request,dispatches:[{requestId:dispatchId}],revision:2,updatedAt};
      const next={...topic,revision:2,updatedAt};
      const assignment={change:'linked',topicId,topic:next,request:assigned,by,reason:'later agent work',revision:2};
      recordSessionEvent({eventId:`assigned:${root}`,sessionId:inbox.id,kind:'topic_request',payload:assignment});
      topics.applyTopicChange('topic_request',assignment);
    }
    return requestId;
  };
  // Verify a complete page boundary in the active Inbox itself, not just a
  // mutation from another conversation. The saved position must advance to
  // reply 33 even when his ordinary top-level message arrives in between.
  const pageNotice=`budget-room-v1:${randomUUID()}`;
  accepted('service',pageNotice,'A service notice awaiting verification.');
  const pageRequest=recovered(pageNotice);
  for(let i=1;i<=33;i++){
    const id=`page-reply-${i}`;
    retainSessionInput({id,sessionId:inbox.id,scope:'surface:thinkering',actionId:id,kind:'input',origin:'human',
      payload:{text:'An unrelated reply.',replyToMessage:{kind:'message',sessionId:`concierge:${inbox.id}`,messageId:human}}});
    recordSessionEvent({eventId:`accepted:${id}`,sessionId:inbox.id,inputId:id,kind:'accepted',payload:{text:'An unrelated reply.'}});
  }
  const verification=()=>JSON.parse((db.query('SELECT checkpoint_json FROM inbox_bookkeeping_verification').get() as {checkpoint_json:string}).checkpoint_json);
  const position=(id:string)=>(db.query('SELECT rowid AS position FROM session_inputs WHERE id=?').get(id) as {position:number}).position;
  let pageBudget=0;
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(()=>++pageBudget>2),{retired:0});
  const firstPage=verification();
  assert.equal(firstPage.through[inbox.id],position('page-reply-32'));
  accepted('human','ordinary-active-inbox-input','An ordinary top-level input in this same Inbox.');
  pageBudget=0;
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(()=>++pageBudget>2),{retired:0});
  const finalPage=verification();
  assert.equal(finalPage.head,firstPage.head);
  assert.equal(finalPage.through[inbox.id],position('page-reply-33'));
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(),{retired:1});
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(pageRequest) as {state:string}).state,'closed');

  const serviceReturn=recovered(returned,[groupedUpkeep]);
  const serviceUpkeep=recovered(upkeep);
  const laterUpkeep=`thread-upkeep:${randomUUID()}`;
  accepted('service',laterUpkeep,'A later assignment is still working.',agentWork,agentWork.slice('request:'.length));
  const assignedUpkeep=recovered(laterUpkeep,[],true);
  const agentRequest=recovered(agentWork);
  const mixedReturn=`return:${randomUUID()}`,laterHuman=`human-${randomUUID()}`;
  accepted('service',mixedReturn,'A return beside a human message.',agentWork,agentWork.slice('request:'.length));
  accepted('human',laterHuman,'I still need an answer.');
  const mixedRoot=recovered(mixedReturn,[laterHuman]);
  const questionedReturn=`return:${randomUUID()}`;
  accepted('service',questionedReturn,'A return with an unresolved question.',agentWork,agentWork.slice('request:'.length));
  const questionedRequest=recovered(questionedReturn);
  const questionedTopic=(db.query('SELECT topic_id FROM inbox_requests WHERE request_id=?').get(questionedRequest) as {topic_id:string}).topic_id;
  db.query('INSERT INTO inbox_questions (question_id,topic_id) VALUES (?,?)').run(`question:${randomUUID()}`,questionedTopic);
  // Other service notices (budget, area suggestion, cut-off turn) are not his requests either.
  const budgetNotice=`budget-room-v1:${randomUUID()}`;
  accepted('service',budgetNotice,'Claude allowance is almost used.');
  const serviceBudget=recovered(budgetNotice);
  // A return whose thread later got a link to work whose home thread's request lists it: that request keeps it.
  const ownedWork=`request:${randomUUID()}`,ownedWorkId=ownedWork.slice('request:'.length);
  accepted('agent',ownedWork,'Other delegated work, tracked in its own thread.',human,ownedWorkId);
  const ownedRequest=recovered(ownedWork,[],ownedWorkId);
  const linkedReturn=`return:${randomUUID()}`;
  accepted('service',linkedReturn,'The agent answered; the router linked other work.',agentWork,agentWork.slice('request:'.length));
  const linkedElsewhere=recovered(linkedReturn,[],ownedWorkId);
  // Work homed in another thread whose request never listed it: closing here would hide it, so it stays open.
  const untrackedWork=`request:${randomUUID()}`,untrackedWorkId=untrackedWork.slice('request:'.length);
  accepted('agent',untrackedWork,'Delegated work placed but never linked.',human,untrackedWorkId);
  const untrackedRequest=recovered(untrackedWork);
  const untrackedReturn=`return:${randomUUID()}`;
  accepted('service',untrackedReturn,'A return linked to untracked work.',agentWork,agentWork.slice('request:'.length));
  const linkedUntracked=recovered(untrackedReturn,[],untrackedWorkId);
  // Work whose home request already closed is tracked nowhere open, so the linking thread stays open too.
  const closedWork=`request:${randomUUID()}`,closedWorkId=closedWork.slice('request:'.length);
  accepted('agent',closedWork,'Delegated work whose own request closed.',human,closedWorkId);
  const closedHome=recovered(closedWork,[],closedWorkId);
  db.query("UPDATE inbox_requests SET state='closed' WHERE request_id=?").run(closedHome);
  const closedHomeReturn=`return:${randomUUID()}`;
  accepted('service',closedHomeReturn,'A return linked to work whose own request closed.',agentWork,agentWork.slice('request:'.length));
  const linkedClosedHome=recovered(closedHomeReturn,[],closedWorkId);
  // A settled reading item does not hold the thread open.
  const readReturn=`return:${randomUUID()}`;
  accepted('service',readReturn,'A return he already read.',agentWork,agentWork.slice('request:'.length));
  const readRequest=recovered(readReturn);
  const readTopic=(db.query('SELECT topic_id FROM inbox_requests WHERE request_id=?').get(readRequest) as {topic_id:string}).topic_id;
  db.query("INSERT INTO inbox_questions (question_id,topic_id,state) VALUES (?,?,'read')").run(`question:${randomUUID()}`,readTopic);
  const repliedNotice=`budget-room-v1:${randomUUID()}`,replyId=`human-${randomUUID()}`;
  accepted('service',repliedNotice,'A service notice he replied to.');
  const repliedRequest=recovered(repliedNotice);
  retainSessionInput({id:replyId,sessionId:inbox.id,scope:'surface:thinkering',actionId:randomUUID(),
    kind:'input',origin:'human',payload:{text:'Keep this open.',replyToMessage:{kind:'message',
      sessionId:`concierge:${inbox.id}`,messageId:repliedNotice}}});
  recordSessionEvent({eventId:`accepted:${replyId}`,sessionId:inbox.id,inputId:replyId,kind:'accepted',payload:{text:'Keep this open.'}});
  const pendingReply=(state:'live'|'receipt'|'canceled'|'held')=>{
    const notice=`budget-room-v1:${randomUUID()}`,id=`human-${randomUUID()}`;
    accepted('service',notice,'A service notice he replied to before dispatch.');
    const requestId=recovered(notice);
    retainSessionInput({id,sessionId:inbox.id,scope:'surface:thinkering',actionId:id,kind:'input',origin:'human',
      payload:{text:'Keep this open.',replyToMessage:{kind:'message',sessionId:`concierge:${inbox.id}`,messageId:notice}}});
    db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?')
      .run(JSON.stringify(state==='held'?{state:'held',admissionIntent:'held'}
        :state==='canceled'?{state:'canceled',admissionIntent:'live'}:{admissionIntent:state==='receipt'?'queue':'live'}),id);
    if(state==='receipt')
      assert.equal(recordHeldInputReceiptEvent(getAcceptedSessionInput(id)!),true);
    return {notice,requestId,id};
  };
  const acceptedOnly=pendingReply('live'),receiptOnly=pendingReply('receipt');
  const canceledReply=pendingReply('canceled'),heldReply=pendingReply('held');
  const phantomNotice=`budget-room-v1:${randomUUID()}`;
  accepted('service',phantomNotice,'An old bookkeeping notice with no human work.');
  const phantomRequest=recovered(phantomNotice);
  db.query("UPDATE inbox_requests SET created_at='2026-09-01T00:00:00Z' WHERE request_id=?").run(phantomRequest);
  const wakes:string[]=[];
  await topics.keepThreadsCurrent(input=>wakes.push(input.requestId));
  assert(!wakes.includes(phantomRequest));
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(phantomRequest) as {state:string}).state,'open');
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(),{retired:8});
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(),{retired:0});
  for(const requestId of [serviceBudget,linkedElsewhere,readRequest])
    assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(requestId) as {state:string}).state,'closed');
  const linkedEvidence=JSON.parse((db.query('SELECT closure_json FROM inbox_requests WHERE request_id=?').get(linkedElsewhere) as {closure_json:string}).closure_json).evidence as string[];
  assert.ok(linkedEvidence.includes(`topic-migration:${linkedReturn}`));
  assert.ok(linkedEvidence.includes(ownedWork));
  for(const requestId of [ownedRequest,untrackedRequest,linkedUntracked,linkedClosedHome])
    assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(requestId) as {state:string}).state,'open');
  for(const requestId of [serviceReturn,serviceUpkeep]){
    const row=db.query('SELECT state,closure_json FROM inbox_requests WHERE request_id=?').get(requestId) as {state:string;closure_json:string};
    assert.equal(row.state,'closed');
    const evidence=JSON.parse(row.closure_json).evidence as string[];
    assert.ok(evidence.includes('topic-migration:'+([serviceReturn,serviceUpkeep].indexOf(requestId)===0?returned:upkeep)));
    assert.ok(evidence.includes(`request:${agentWork.slice('request:'.length)}`));
    assert.ok(evidence.includes(agentWork));
  }
  for(const requestId of [assignedUpkeep,agentRequest,mixedRoot,questionedRequest,repliedRequest,acceptedOnly.requestId,receiptOnly.requestId])
    assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(requestId) as {state:string}).state,'open');
  for(const {requestId} of [canceledReply,heldReply])
    assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(requestId) as {state:string}).state,'closed');
  assert.equal((db.query('SELECT count(*) AS n FROM inbox_requests WHERE state=?').get('open') as {n:number}).n,12);
  // A provider/folder cutover makes a new Inbox session. The one-time conversion already ran
  // for the Inbox, so neither migration may rebuild history or reopen recovered requests.
  topics.migrateInboxAttention();
  const topicsBefore=(db.query('SELECT count(*) AS n FROM inbox_topics').get() as {n:number}).n;
  createNativeSession('codex',{title:'Inbox successor fixture',summary:'Inbox successor fixture',inbox:true});
  assert.deepEqual(topics.migrateInboxTopics(),{migrated:false,reason:'already_migrated'});
  assert.equal(topics.migrateInboxAttention().migrated,false);
  assert.equal((db.query('SELECT count(*) AS n FROM inbox_topics').get() as {n:number}).n,topicsBefore);
  // The successor Inbox session does not adopt the earlier session's recovered threads by handoff;
  // the correction still retires a service notice the earlier session converted, under that session.
  const earlierNotice=`return:${randomUUID()}`;
  accepted('service',earlierNotice,'A return converted by the earlier Inbox session.',agentWork,agentWork.slice('request:'.length));
  const earlierRequest=recovered(earlierNotice);
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(),{retired:1});
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(earlierRequest) as {state:string}).state,'closed');
  assert.equal((db.query('SELECT session_id FROM session_owner_events WHERE event_id=?').get(`topic-bookkeeping-retired:${earlierRequest}`) as {session_id:number}).session_id,inbox.id);
  assert.equal((db.query('SELECT count(*) AS n FROM inbox_requests WHERE state=?').get('open') as {n:number}).n,12);
  // A later dispatch that finished with a checked answer holds no live work, even when no open request
  // elsewhere lists it. One that ended in a question for Tejas still holds the thread open.
  const finishedWork=(workDisposition:string)=>{
    const id=randomUUID();
    db.exec('PRAGMA foreign_keys=OFF');
    db.query(`INSERT INTO session_peer_requests (request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,payload_json,payload_hash,
      remote_session_id,remote_address,remote_operation_id,status,outcome,result_json,due_at_ms,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id,'mac',inbox.id,0,human,id,'{}','x','mac:1','mac/session:1',id,'settled','answered',JSON.stringify({workDisposition}),Date.now(),Date.now());
    db.exec('PRAGMA foreign_keys=ON');
    return id;
  };
  const answeredReturn=`return:${randomUUID()}`;
  accepted('service',answeredReturn,'A return linked to finished, answered work.',agentWork,agentWork.slice('request:'.length));
  const answeredLinked=recovered(answeredReturn,[],finishedWork('completed'));
  const decisionReturn=`return:${randomUUID()}`;
  accepted('service',decisionReturn,'A return linked to work that ended in his decision.',agentWork,agentWork.slice('request:'.length));
  const decisionLinked=recovered(decisionReturn,[],finishedWork('needs_decision'));
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(),{retired:1});
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(answeredLinked) as {state:string}).state,'closed');
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(decisionLinked) as {state:string}).state,'open');

  const measured=async()=>{
    let rows=0,calls=0;
    await observeStorageOperation('fixture recovered reply lookup',()=>topics.retireRecoveredBookkeepingRequests(),work=>{
      rows=work.db_rows;calls=work.db_calls;
    });
    return {rows,calls};
  };
  const small=await measured();
  const measuredDecisions=async()=>{
    let rows=0,calls=0;
    await observeStorageOperation('fixture decision reply lookup',()=>topics.keepThreadsCurrent(),work=>{
      rows=work.db_rows;calls=work.db_calls;
    });
    return {rows,calls};
  };
  await measuredDecisions();
  const decisionSmall=await measuredDecisions();
  // Both Inbox sessions can see this history. A restart with positive evidence reads the same
  // exact protected inputs even when the shared history grows.
  db.transaction(()=>{
    for(let i=0;i<700;i++){
      const id=`unrelated-reply-${i}`;
      retainSessionInput({id,sessionId:inbox.id,scope:'surface:thinkering',actionId:id,origin:'human',kind:'input',
        payload:{text:'An unrelated reply.',replyToMessage:{kind:'message',sessionId:`concierge:${inbox.id}`,messageId:human}}});
      recordSessionEvent({eventId:`accepted:${id}`,sessionId:inbox.id,inputId:id,kind:'accepted',payload:{text:'An unrelated reply.'}});
    }
  })();
  assert.deepEqual(await measured(),small);
  assert.deepEqual(await measuredDecisions(),decisionSmall);
  // Use the verifier's existing stop check as a barrier. At this cursor it has
  // already processed the last reply in the old lineage and saved that page.
  const afterLastReply=(change:()=>void)=>{
    const lastReply=position('unrelated-reply-699');
    let changed=false;
    return {
      stopped:()=>{
        const saved=db.query('SELECT checkpoint_json FROM inbox_bookkeeping_verification').get() as {checkpoint_json:string}|null;
        if(!changed&&saved&&JSON.parse(saved.checkpoint_json).through[inbox.id]===lastReply){
          change();
          changed=true;
        }
        return false;
      },
      assertChanged:()=>assert.ok(changed,'The mutation ran after the final reply page was saved.'),
    };
  };
  // A corrected author cannot keep the request open through an old proof.
  db.query('INSERT INTO session_input_author_corrections(input_id,reason) VALUES (?,?)').run(acceptedOnly.id,'Fixture author correction');
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(),{retired:1});
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(acceptedOnly.requestId) as {state:string}).state,'closed');

  // A move after a page was read invalidates its negative proof. Revalidation also notices
  // that the persisted receipt-only evidence no longer protects the original service thread.
  const movedNotice=`budget-room-v1:${randomUUID()}`;
  accepted('service',movedNotice,'A service notice whose reply is about to be moved.');
  const movedRequest=recovered(movedNotice);
  const move=afterLastReply(()=>recordSessionEvent({eventId:`thread-link:${receiptOnly.id}`,sessionId:inbox.id,inputId:receiptOnly.id,
    kind:'thread_link',payload:{root:movedNotice,thread:movedNotice,attached:true}}));
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(move.stopped),{retired:0,retry:true});
  move.assertChanged();
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(movedRequest) as {state:string}).state,'open');

  const unverifiedNotice=`budget-room-v1:${randomUUID()}`;
  accepted('service',unverifiedNotice,'A notice that requires resumable reply verification.');
  const unverifiedRequest=recovered(unverifiedNotice);
  let pages=0;
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(()=>++pages>2),{retired:0});
  const checkpoint=()=>JSON.parse((db.query('SELECT checkpoint_json FROM inbox_bookkeeping_verification').get() as {checkpoint_json:string}).checkpoint_json);
  const first=checkpoint();
  assert(Object.values(first.through).some(position=>Number(position)>0));
  const unrelated=createNativeSession('codex',{title:'Unrelated session',summary:'No Inbox lineage'});
  retainSessionInput({id:'independent-history',sessionId:unrelated.id,scope:'surface:thinkering',actionId:'independent-history',
    kind:'input',origin:'human',payload:{text:'An ordinary message in another session.'}});
  pages=0;
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(()=>++pages>2),{retired:0});
  const resumed=checkpoint();
  assert.equal(resumed.head,first.head);
  assert(Object.keys(first.through).some(sessionId=>resumed.through[sessionId]>first.through[sessionId]));
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(unverifiedRequest) as {state:string}).state,'open');
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(),{retired:2});
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(unverifiedRequest) as {state:string}).state,'closed');
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(receiptOnly.requestId) as {state:string}).state,'closed');
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(movedRequest) as {state:string}).state,'open');
  console.log('Thread move after the final reply page returned { retired: 0, retry: true }; revalidation kept the destination open and closed the old request.');

  const handoffNotice=`budget-room-v1:${randomUUID()}`;
  accepted('service',handoffNotice,'A notice that receives a reply in a new Inbox during verification.');
  const handoffRequest=recovered(handoffNotice);
  const handoff=afterLastReply(()=>{
    const newInbox=createNativeSession('codex',{title:'New Inbox during verification',summary:undefined,inbox:true});
    const id=`human-${randomUUID()}`;
    retainSessionInput({id,sessionId:newInbox.id,scope:'surface:thinkering',actionId:id,kind:'input',origin:'human',
      payload:{text:'A reply in the new Inbox.',replyToMessage:{kind:'message',sessionId:`concierge:${inbox.id}`,messageId:handoffNotice}}});
    db.query("UPDATE session_inputs SET receipt_json='{\"admissionIntent\":\"live\"}' WHERE id=?").run(id);
  });
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(handoff.stopped),{retired:0,retry:true});
  handoff.assertChanged();
  assert.deepEqual(await topics.retireRecoveredBookkeepingRequests(),{retired:0});
  assert.equal((db.query('SELECT state FROM inbox_requests WHERE request_id=?').get(handoffRequest) as {state:string}).state,'open');
  console.log('Inbox bookkeeping recovery fixture passed: recovered service notices retired; human, agent, questioned and thread-owned later work stayed open.');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
