// A turn that files its question in a thread and then declares needs_you rings once, at that
// thread, even when the turn's own input (an agent's return) belongs to no thread.
// Incident: 2026-12-08 12:38 AM Eastern, the Inbox router filed "Please unlock your iPhone." in
// the waves thread while handling an agent return, then declared needs_you; the outcome rang a
// second notice keyed to the return, and tapping it opened Being sorted.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {LEGACY_TOPIC_COMPLETION_TEST_AUTHORIZATION} from '../src/test-authorizations';
const scratch=mkdtempSync(join(tmpdir(),'concierge-filed-question-outcome-'));
Object.assign(process.env,{CONCIERGE_STATE_DIR:scratch,CONCIERGE_CAPTURE_STATE_DIR:join(scratch,'capture'),CONCIERGE_TEST_MODE:'1',CONCIERGE_TEST_AUTHORIZATION:LEGACY_TOPIC_COMPLETION_TEST_AUTHORIZATION});
const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},{SessionOwner},{SessionCommunicationCoordinator},
 {nativeRunId,updateSessionMetadata,recordSessionEvent,retainSessionInput},{topicsCommand},{recordTurnOutcome}]=await Promise.all([
 import('../src/state'),import('../src/session-owner'),import('../src/session-communication'),import('../src/session-inputs'),import('../src/session-topics'),import('../src/session-turn-outcome')]);
const errors:unknown[]=[];
const owner=new SessionOwner({available:()=>true,wake:()=>{},steer:()=>false,stop:async()=>false},scratch);
const communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});owner.communication=communication;
try{
 communication.start();await communication.idle();
 // The router's turn input stands in for the agent return: it is placed in no thread.
 const inbox=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat',firstInput:{text:'An agent could not finish: the iPhone is disconnected.'}});
 const inboxId=Number(inbox.session.id.slice(10));updateSessionMetadata(inboxId,{inbox:true});
 const claim=claimNextQueuedTurn('filed-question-outcome-fixture');assert.ok(claim);
 assert.equal(markTurnProviderAdmissionIntended(claim.turn_id,'filed-question-outcome-fixture',claim.dispatch_attempt),true);
 acknowledgeTurnProviderInput(claim.turn_id,'filed-question-outcome-fixture',claim.dispatch_attempt,[]);
 const runId=nativeRunId(claim.turn_id)!,turnInput=claim.accepted_input_id!;
 const actor={sessionId:claim.session_id,turnId:claim.turn_id,inputId:turnInput,runId};
 const area=topicsCommand(actor,{verb:'area.create',action_id:'area',name:'Outcome notice checks'}).area;
 const root=randomUUID();
 retainSessionInput({id:root,sessionId:inboxId,scope:'surface:thinkering',actionId:root,kind:'input',origin:'human',payload:{text:'Get the waves moving in the link preview.'}});
 recordSessionEvent({eventId:`admitted:${root}`,sessionId:inboxId,inputId:root,kind:'inbox_capture',payload:{}});
 const topicId=topicsCommand(actor,{verb:'create',action_id:'topic',title:'Moving waves',roots:[root],area_ids:[area.id]}).topic.topicId;
 const filed=topicsCommand(actor,{verb:'questions',action_id:'question',topic_id:topicId,questions:[{kind:'decision',decision:'Which phone should the agent test on?',sources:[root],
  why:{text:'Two phones are paired.'},answerable:'Name the phone.',onlyHeCan:'ambiguous',hisWords:'Get the waves moving in the link preview.',whyNotSettled:'Your message names no phone.'}]});
 const questionId=filed.questions[0].questionId;
 const notices=()=>(db.query("SELECT event_id,input_id,payload_json FROM session_owner_events WHERE session_id=? AND kind='needs_you' ORDER BY sequence").all(inboxId) as any[])
  .map(row=>({eventId:row.event_id,inputColumn:row.input_id,...JSON.parse(row.payload_json)}));
 assert.deepEqual(notices().map(notice=>notice.eventId),[`needs_you:question:${questionId}`],'The filed question rings once in its thread');
 assert.equal(notices()[0].inputId,root);

 recordTurnOutcome({eventId:'outcome-after-filed-question',sessionId:inboxId,turnId:claim.turn_id,inputId:turnInput,outcome:'needs_you',text:'Which phone should the agent test on?'});
 assert.equal(notices().length,1,'The turn outcome adds no second ring for the question it filed');
 assert.ok(!notices().some(notice=>notice.inputId===turnInput),'No notice points at the rootless turn input');

 // A filed question whose own notice never rang (an older release, or a question filed before
 // it was ready) still gets the outcome's one notice, at the question's thread.
 db.query("DELETE FROM session_owner_events WHERE session_id=? AND kind='needs_you'").run(inboxId);
 recordTurnOutcome({eventId:'outcome-unrung-question',sessionId:inboxId,turnId:claim.turn_id,inputId:turnInput,outcome:'needs_you',text:'Which phone should the agent test on?'});
 const [notice,...rest]=notices();
 assert.equal(rest.length,0);
 assert.equal(notice.eventId,'needs_you:outcome-unrung-question');
 assert.equal(notice.inputId,root,'The notice opens the thread the question was filed in');
 assert.equal(notice.inputColumn,root);
 assert.equal(notice.topicId,topicId);
 assert.equal(notice.questionId,questionId);
 assert.equal(notice.outcomeInputId,turnInput);
 assert.deepEqual(errors,[]);
 console.log('filed-question outcome notice fixture passed');
}finally{
 await communication.stop?.();
 rmSync(scratch,{recursive:true,force:true});
}
process.exit(0);
