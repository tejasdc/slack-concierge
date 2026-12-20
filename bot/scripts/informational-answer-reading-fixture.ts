// Failure record: docs/incidents/2026-12-20-informational-answer-to-his-question-filed-nowhere.md
// The Inbox sent his question as an information-only request; the agent's final answer was posted,
// filed nowhere for him to read, and the thread closed on it the same second.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {LEGACY_TOPIC_COMPLETION_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch=mkdtempSync(join(tmpdir(),'concierge-informational-answer-'));
Object.assign(process.env,{CONCIERGE_STATE_DIR:scratch,CONCIERGE_CAPTURE_STATE_DIR:join(scratch,'capture'),
 CONCIERGE_TEST_MODE:'1',CONCIERGE_TEST_AUTHORIZATION:LEGACY_TOPIC_COMPLETION_TEST_AUTHORIZATION});
const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},
 {SessionOwner},{SessionCommunicationCoordinator},{nativeRunId,updateSessionMetadata,retainSessionInput,recordSessionEvent},{topicsCommand,readTopic}]=await Promise.all([
 import('../src/state'),import('../src/session-owner'),import('../src/session-communication'),import('../src/session-inputs'),import('../src/session-topics')]);
const errors:unknown[]=[];
const owner=new SessionOwner({available:()=>true,wake:()=>{},steer:()=>false,stop:async()=>false},scratch);
const communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
owner.communication=communication;
function run(){
 const claim=claimNextQueuedTurn('informational-answer-fixture');assert.ok(claim);
 assert.equal(markTurnProviderAdmissionIntended(claim.turn_id,'informational-answer-fixture',claim.dispatch_attempt),true);
 acknowledgeTurnProviderInput(claim.turn_id,'informational-answer-fixture',claim.dispatch_attempt,[]);
 const runId=nativeRunId(claim.turn_id),inputId=claim.accepted_input_id!;
 return {actor:{sessionId:claim.session_id,turnId:claim.turn_id,inputId,runId},source:{input_id:inputId,run_id:runId}};
}
try{
 communication.start();await communication.idle();
 const inbox=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat',firstInput:{text:'Synthetic Inbox start'}});
 const inboxId=Number(inbox.session.id.slice(10));updateSessionMetadata(inboxId,{inbox:true});
 const router=run();
 const capture=(text:string)=>{
  const id=randomUUID();retainSessionInput({id,sessionId:inboxId,scope:'surface:thinkering',actionId:id,kind:'input',origin:'human',payload:{text}});
  recordSessionEvent({eventId:`admitted:${id}`,sessionId:inboxId,inputId:id,kind:'inbox_capture',payload:{}});return id;
 };
 const area=topicsCommand(router.actor,{verb:'area.create',action_id:'area',name:'Informational answer checks'}).area;
 const target=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat'});
 const toRead=(topicId:string)=>readTopic(topicId).questions.filter((q:any)=>q.kind==='reading'&&['open','partial'].includes(q.state));
 const topicState=(topicId:string)=>(db.query('SELECT state FROM inbox_topics WHERE topic_id=?').get(topicId) as {state:string}).state;

 // His question, sent as an information-only request, linked to his thread request with an asked question.
 const question=capture('Why was I recommended the synthetic phone when a reviewer called it the worst?');
 const topicId=topicsCommand(router.actor,{verb:'create',action_id:'topic',title:'Why the synthetic phone',roots:[question],area_ids:[area.id]}).topic.topicId;
 const obligation=topicsCommand(router.actor,{verb:'request.add',topic_id:topicId,action_id:'request',title:'Why the synthetic phone was recommended',sources:[question],brief:'Answer his question.'}).request;
 const asked=await communication.ask({source:router.source,action_id:'dispatch',address:target.session.address,thread:question,
  summary:'Answer why the synthetic phone was recommended',text:'Answer his question in this thread.',transcriptCorrections:[],requestedEffect:'informational'});
 communication.topics({source:router.source,verb:'request.link',request_id:obligation.requestId,action_id:'link',dispatch:asked.request_id});
 communication.topics({source:router.source,verb:'questions',topic_id:topicId,action_id:'asked',questions:[{
  kind:'asked',context:'agent_checking',decision:'Why was I recommended the synthetic phone?',sources:[question],
  owner:{sessionId:target.session.id,dispatchRequestId:asked.request_id}}]});
 await communication.idle();const worker=run();
 communication.reply({source:worker.source,action_id:'answer',request_id:asked.request_id,text:'TL;DR: It came from a sale price; get the other phone.',final:true,summary:'It came from a sale price'});
 await communication.idle();
 const reading=toRead(topicId);
 assert.equal(reading.length,1,'The answer to his question is filed for him to read');
 assert.equal(topicState(topicId),'open','The thread stays in front of him until he reads the answer');
 assert.ok(db.query("SELECT 1 FROM session_owner_events WHERE kind='needs_you' AND json_extract(payload_json,'$.questionId')=?").get(reading[0].id),
  'The answer takes the thread’s notification slot');
 assert.equal(readTopic(topicId).requests.find((r:any)=>r.id===obligation.requestId)?.state??'closed','closed','His request still closes on the answer');
 // Whoever settles, an answer waiting for him ends only when he reads it.
 for(const state of ['answered','withdrawn','declined','deferred'])
  assert.throws(()=>topicsCommand(router.actor,{verb:'question.settle',action_id:`settle-${state}`,question_id:reading[0].id,state,reason:'Router tidy-up'}),/ends only when he reads it/);
 assert.throws(()=>topicsCommand(router.actor,{verb:'question.settle',action_id:'settle-superseded',question_id:reading[0].id,state:'superseded',reason:'No replacement'}),/newer reading/);
 assert.equal(toRead(topicId).length,1,'A refused settle leaves the answer unread');
 assert.equal(topicState(topicId),'open');

 // Routine research nobody asked him about stays quiet, as before.
 const note=capture('Synthetic note that the router researches on its own.');
 const researchTopic=topicsCommand(router.actor,{verb:'create',action_id:'research-topic',title:'Routine research',roots:[note],area_ids:[area.id]}).topic.topicId;
 const researchTarget=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat'});
 const research=await communication.ask({source:router.source,action_id:'research',address:researchTarget.session.address,thread:note,
  summary:'Look up a routine fact',text:'Look up a routine fact for routing.',transcriptCorrections:[],requestedEffect:'informational'});
 await communication.idle();const researcher=run();
 communication.reply({source:researcher.source,action_id:'research-answer',request_id:research.request_id,text:'The routine fact.',final:true,summary:'The routine fact'});
 await communication.idle();
 assert.equal(toRead(researchTopic).length,0,'Unlinked information-only research files nothing for him');
 assert.deepEqual(errors,[]);
 console.log('informational answer reading fixture passed');
}finally{communication.stop();rmSync(scratch,{recursive:true,force:true});}
