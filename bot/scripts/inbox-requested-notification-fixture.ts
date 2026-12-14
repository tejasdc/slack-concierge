import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {notificationRequest} from '../src/session-notification-request';
import {LEGACY_TOPIC_COMPLETION_TEST_AUTHORIZATION} from '../src/test-authorizations';
for(const words of ['Notify me with the link','What the fuck not is this Notify me with the fucking link where I can go now','Yeah, and I also notify me on, like, on this topic'])assert.equal(notificationRequest(words),'result');
for(const words of ['Why do you notify me with this?','You already notify me about that','Do not notify me with a link','What happened?','Save this note'])assert.equal(notificationRequest(words),null,words);
const scratch=mkdtempSync(join(tmpdir(),'concierge-requested-notification-'));
Object.assign(process.env,{CONCIERGE_STATE_DIR:scratch,CONCIERGE_CAPTURE_STATE_DIR:join(scratch,'capture'),CONCIERGE_TEST_MODE:'1',CONCIERGE_TEST_AUTHORIZATION:LEGACY_TOPIC_COMPLETION_TEST_AUTHORIZATION});
const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput,finishTurn},{SessionOwner},{SessionCommunicationCoordinator},
 {getAcceptedSessionInput,nativeRunId,updateSessionMetadata,recordSessionEvent,retainSessionInput},{topicsCommand},{hasPendingThreadNotification}]=await Promise.all([
 import('../src/state'),import('../src/session-owner'),import('../src/session-communication'),import('../src/session-inputs'),import('../src/session-topics'),import('../src/thread-notifications')]);
const errors:unknown[]=[];
const owner=new SessionOwner({available:()=>true,wake:()=>{},steer:()=>false,stop:async()=>false},scratch);
const communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});owner.communication=communication;
function run(){
 const claim=claimNextQueuedTurn('requested-notification-fixture');assert.ok(claim);
 assert.equal(markTurnProviderAdmissionIntended(claim.turn_id,'requested-notification-fixture',claim.dispatch_attempt),true);
 acknowledgeTurnProviderInput(claim.turn_id,'requested-notification-fixture',claim.dispatch_attempt,[]);
 const runId=nativeRunId(claim.turn_id),inputId=claim.accepted_input_id!;
 return {actor:{sessionId:claim.session_id,turnId:claim.turn_id,inputId,runId},source:{input_id:inputId,run_id:runId}};
}
try{
 communication.start();await communication.idle();
 const inbox=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat',firstInput:{text:'Disposable notification check'}});
 const inboxId=Number(inbox.session.id.slice(10));updateSessionMetadata(inboxId,{inbox:true});const router=run();
 const {recordTurnOutcome}=await import('../src/session-turn-outcome');
 const finishRouting=(inputId:string)=>recordTurnOutcome({eventId:`outcome:routed:${inputId}`,
   sessionId:inboxId,turnId:router.actor.turnId,inputId,outcome:'done',text:null});
 const area=topicsCommand(router.actor,{verb:'area.create',action_id:'area',name:'Question notification checks'}).area;
 const capture=(text:string,origin:'human'|'agent'='human',replyToMessage?:object,spoken=false)=>{
  const id=randomUUID();retainSessionInput({id,sessionId:inboxId,scope:'surface:thinkering',actionId:id,kind:'input',origin,
    payload:{text,replyToMessage,...(spoken?{capture:{id,source:{kind:'thinkering',id,metadata:{recordings:[{captureId:id,words:'device',following:true}]}}}}:{})}});
  recordSessionEvent({eventId:`admitted:${id}`,sessionId:inboxId,inputId:id,kind:'inbox_capture',payload:{}});return id;
 };
 const root=capture('Explain why Gmail quotes do not appear above the keyboard. Notify me when the answer is ready.','human',undefined,true);
 const topic=topicsCommand(router.actor,{verb:'create',action_id:'topic',title:'Answer delivery',roots:[root],area_ids:[area.id]}).topic.topicId;
 const place=(id:string)=>topicsCommand(router.actor,{verb:'place',action_id:`place:${id}`,topic_id:topic,roots:[id]});
 assert.equal(hasPendingThreadNotification(inboxId,root),true,'Explicit human request arms delivery');
 const note=capture('Keep this note');place(note);
 const ordinaryQuestion=capture('Why did it stop?');place(ordinaryQuestion);
 assert.equal(db.query('SELECT 1 FROM inbox_thread_notifications WHERE input_id=?').get(ordinaryQuestion),null,'Questions alone never arm');
 const agent=capture('Why did it stop?','agent');place(agent);
 assert.equal(db.query('SELECT 1 FROM inbox_thread_notifications WHERE input_id=?').get(note),null);
 assert.equal(db.query('SELECT 1 FROM inbox_thread_notifications WHERE input_id=?').get(agent),null);
 const target=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat'});
 const brief={source:router.source,action_id:'dispatch',address:target.session.address,thread:root,summary:'Answer the question',text:'Explain why Gmail codes do not appear above the keyboard.',requestedEffect:'work' as const};
 await assert.rejects(communication.ask(brief),/Review the original Inbox words/);
 await assert.rejects(communication.ask({...brief,transcriptCorrections:[{heard:'keys',corrected:'codes',confidence:'likely'}]}),/must appear verbatim/);
 const corrections=[{heard:'quotes',corrected:'codes',confidence:'likely'}];
 const request=await communication.ask({...brief,transcriptCorrections:corrections});
 const delivered=JSON.parse(getAcceptedSessionInput(request.target_input_id!)!.payload_json);
 assert.deepEqual(delivered.transcriptReview,{sourceInputId:root,corrections});
 assert.ok(delivered.text.includes('- Heard "quotes" → "codes" (likely)\n\n'+brief.text));
 assert.ok(!delivered.text.includes('Explain why Gmail quotes'));
 assert.equal((await communication.ask({...brief,transcriptCorrections:corrections})).request_id,request.request_id);
 await assert.rejects(communication.ask({...brief,transcriptCorrections:[]}),/Idempotency conflict/);
 await communication.idle();const worker=run();
 const rings=()=>db.query("SELECT event_id,created_at,payload_json FROM session_owner_events WHERE kind='needs_you' AND json_extract(payload_json,'$.requestedNotification')=1 ORDER BY sequence")
   .all().map((row:any)=>({...JSON.parse(row.payload_json),eventId:row.event_id,createdAtUtc:row.created_at}));
 // Dec 13: an undeclared post while his notify-me waits for dispatched work would land silently.
 assert.throws(()=>communication.post({source:router.source,action_id:'undeclared',thread:root,text:'Do this now: open Sessions.'}),/retry with --notify.*--keep-working/s);
 communication.post({source:router.source,action_id:'acknowledgement',thread:root,text:'I have sent this to the working agent.',keep_working:true});
 assert.equal(rings().length,0,'Router acknowledgement leaves pending dispatched result quiet');
 assert.equal(hasPendingThreadNotification(inboxId,root),true);
 const progress={source:worker.source,action_id:"progress",request_id:request.request_id,text:"Still investigating.",final:false};
 const progressCount=()=>db.query("SELECT count(*) AS count FROM session_communication_events WHERE request_id=? AND kind='progress'").get(request.request_id).count;
 const beforeProgress=progressCount();
 assert.throws(()=>communication.reply({...progress,notify:true}),/Partial replies never ring|Progress-only --partial --notify was refused/);
 assert.equal(progressCount(),beforeProgress,"Refusal leaves no progress event");
 communication.reply(progress);
 // Older releases normalized the notified partial to this same quiet event before retaining it.
 communication.reply({...progress,notify:true});await communication.idle();
 assert.equal(progressCount(),beforeProgress+1,"An exact historical replay creates no second event");
 assert.throws(()=>communication.reply({...progress,notify:true,text:"Changed words."}),/Idempotency conflict/);
 assert.equal(rings().length,0);assert.equal(hasPendingThreadNotification(inboxId,root),true);
 communication.reply({source:worker.source,action_id:'answer',request_id:request.request_id,text:'The answer stopped during handoff; the repair continues.',final:false,answers_question:true});await communication.idle();
 assert.equal(rings().length,0,'A not-yet prompt answer posts without spending the promise');
 assert.equal(hasPendingThreadNotification(inboxId,root),true);assert.equal(communication.inspect(request.request_id).outcome,null);
 finishRouting(root);
 const followup=capture('Notify me once recovery is explained.');place(followup);
 // A second exact question in the same run is a new arm, not a duplicate of its first answer.
 const second=await communication.ask({source:router.source,action_id:'dispatch-second',address:target.session.address,thread:followup,summary:'Explain recovery',text:'Explain recovery.',transcriptCorrections:[],requestedEffect:'work'});await communication.idle();
 const secondPrompt={source:worker.source,action_id:'explicit-answer',request_id:second.request_id,text:'The retained input will recover through its existing request.',final:false,answers_question:true};
 assert.throws(()=>communication.reply({...secondPrompt,notify:true}),/Partial replies never ring/);
 const refusal=communication.inspect(second.request_id).replyRefusals.at(-1);
 assert.equal(refusal.actionId,secondPrompt.action_id);
 assert.match(refusal.reason,/settled final/);
 assert.equal(communication.inspect(second.request_id).events.filter(event=>event.kind==='progress').length,0);
 assert.equal(rings().length,0);assert.equal(hasPendingThreadNotification(inboxId,root),true);
 communication.reply(secondPrompt);await communication.idle();
 finishRouting(followup);
 const completed={source:worker.source,action_id:'close',request_id:request.request_id,text:'The repair is complete and verification passed.',final:true,workDisposition:'completed' as const,summary:'The repair is complete',all_done:true,checked:'Disposable owner entrance exercised.',notify:true};
 communication.reply(completed);await communication.idle();
 assert.equal(rings().length,1,'The final and explicit notice coalesce on the exact final post');
 assert.equal(rings()[0].question,completed.text);
 assert.equal(rings()[0].notificationInputId,root);
 communication.reply(completed);await communication.idle();
 assert.equal(rings().length,1,'A retry cannot spend the promise again');
 communication.reply({source:worker.source,action_id:'close-second',request_id:second.request_id,text:'',final:true,workDisposition:'completed',summary:'Recovery explained',all_done:true,checked:'Disposable recovery exercised.'});await communication.idle();
 assert.equal(rings().length,2,'A bodyless final carries the exact previously silent prompt answer');
 assert.equal(rings()[1].question,secondPrompt.text);
 assert.equal(db.query('SELECT consumed_by_message_id FROM inbox_thread_notifications WHERE input_id=?').get(followup).consumed_by_message_id,rings()[1].postId);
 const {postAgentAnswer}=await import('../src/session-topics');
 const staleReply=communication.inspect(request.request_id).events.find(event=>event.payload.answersQuestion)!;
 assert.ok(!rings().some(ring=>ring.postId===`post:forward:${staleReply.event_id}`));
 postAgentAnswer({inboxSessionId:inboxId,eventId:staleReply.event_id,requestId:request.request_id,root,inboxInputId:root,
   respondingSessionId:`concierge:${worker.actor.sessionId}`,text:staleReply.payload.text,attachments:[],stalled:false,final:false,answersQuestion:true,notify:true,workDisposition:null});
 assert.equal(rings().length,2,'An obsolete notified prompt refiling stays silent even after final settlement');
 const unrelated=capture('Notify me about the other answer.');place(unrelated);
 const quiet=capture('Notify me when the send is confirmed.');place(quiet);
 const quietRequest=await communication.ask({source:router.source,action_id:'dispatch-quiet',address:target.session.address,thread:quiet,summary:'Check the send',text:'Check the send.',transcriptCorrections:[],requestedEffect:'work'});await communication.idle();
 finishRouting(quiet);
 communication.reply({source:worker.source,action_id:'quiet-close',request_id:quietRequest.request_id,text:'The send was accepted.',final:true,workDisposition:'completed',summary:'Send accepted',all_done:true,checked:'Disposable send receipt.',quiet_because:'The send went exactly as requested.'});await communication.idle();
 assert.equal(rings().length,3);
 assert.equal(rings()[2].notificationInputId,quiet,'Explicit human request overrides a quiet completion');
 assert.equal(db.query('SELECT consumed_by_message_id FROM inbox_thread_notifications WHERE input_id=?').get(quiet).consumed_by_message_id,rings()[2].postId);
 assert.equal(db.query('SELECT consumed_by_message_id FROM inbox_thread_notifications WHERE input_id=?').get(unrelated).consumed_by_message_id,null,'Quiet completion cannot consume another request in the same topic');
 const direct=capture('Notify me when you have explained the result.');place(direct);
 communication.post({source:router.source,action_id:'direct-answer',thread:direct,text:'The result is retained and verified.'});
 assert.equal(rings().length,3,'A router post while routing is open does not spend the promise');
 finishRouting(direct);
 assert.equal(rings().length,4,'The router outcome seals a direct answer without a notify flag');
 assert.equal(rings()[3].question,'The result is retained and verified.');
 const response=capture('Notify me with the explanation when it is ready.');place(response);
 communication.post({source:router.source,action_id:'response-answer',thread:response,text:'The explanation is now complete.',keep_working:true});
 assert.equal(rings().length,4,'A keep-working post does not consume the arm');
 recordTurnOutcome({eventId:'outcome:response',sessionId:inboxId,turnId:router.actor.turnId,inputId:response,outcome:'response',text:'Read the explanation'});
 assert.equal(rings().length,5,'Response outcome consumes a later explicit arm in the same router run');
 assert.equal(rings()[4].question,'The explanation is now complete.');
 const quietOutcome=capture('Notify me with the receipt.');place(quietOutcome);
 communication.post({source:router.source,action_id:'quiet-outcome-answer',thread:quietOutcome,text:'The receipt is retained.',keep_working:true});
 recordTurnOutcome({eventId:'outcome:quiet',sessionId:inboxId,turnId:router.actor.turnId,inputId:quietOutcome,outcome:'done',text:null,quiet:'The send went as requested.'});
 assert.equal(rings().length,6);assert.equal(rings()[5].notificationInputId,quietOutcome);
 assert.equal(rings()[5].question,'The receipt is retained.','Quiet router outcome delivers his explicit request');
 const noticeRoot=capture("Check the direct notices for Gmail quotes.");
 const noticeTopic=topicsCommand(router.actor,{verb:"create",action_id:"notice-topic",title:"Direct notices",roots:[noticeRoot],area_ids:[area.id]}).topic.topicId;
 const parentTarget=await owner.create({clientActionId:randomUUID(),provider:"codex",purpose:"chat"});
 const parent=await communication.ask({source:router.source,action_id:"dispatch-notice-work",address:parentTarget.session.address,routeMessageId:noticeRoot,summary:"Check direct notices",requestedEffect:"work"});
 await communication.idle();const parentRun=run();
 // Simulate the Gmail incident: the input has no audio marker and arrives back at the
 // Inbox through a working agent. Its original words are established by the retained route.
 const relay=await communication.ask({source:parentRun.source,action_id:'relay-quoted-words',address:inbox.session.address,
   summary:'Relay a brief',text:'Send Gmail quotes to the appropriate agent.',requestedEffect:'work'});
 const relayId=relay.target_input_id!;
 topicsCommand(router.actor,{verb:'create',action_id:'relay-topic',title:'Relayed dictated words',roots:[relayId],area_ids:[area.id]});
 const relayedBrief={...brief,action_id:'dispatch-relayed-words',thread:relayId};
 await assert.rejects(communication.ask(relayedBrief),/Review the original Inbox words/);
 const relayed=await communication.ask({...relayedBrief,transcriptCorrections:corrections});
 const deliveredRelay=JSON.parse(getAcceptedSessionInput(relayed.target_input_id!)!.payload_json);
 assert.deepEqual(deliveredRelay.transcriptReview,{sourceInputId:noticeRoot,corrections});
 const childTarget=await owner.create({clientActionId:randomUUID(),provider:"codex",purpose:"chat"});
 const child=await communication.ask({source:parentRun.source,action_id:"delegate-notice-work",address:childTarget.session.address,summary:"Check a delegated notice",text:"Post and notify in the marked test thread.",requestedEffect:"work"});
 await communication.idle();const childRun=run();
 assert.equal(childRun.source.input_id,`request:${child.request_id}`);
 const notice={thread:noticeRoot,topic:noticeTopic,text:"Please check the test now. I will reply here.",keep_working:true};
 assert.throws(()=>communication.post({...notice,source:parentRun.source,action_id:'keep-working-notice',notify:true}),/keep-working post stays quiet/);
 const parentPost=communication.post({...notice,source:parentRun.source,action_id:"parent-notice",promise_request:parent.request_id});
 assert.equal(parentPost.duplicate,false,"An exact linked dispatch ID is a valid promise reference");
 let usableRequest="";
 assert.throws(()=>communication.post({...notice,source:childRun.source,action_id:"child-notice",promise_request:"invalid-reference"}),error=>{
   usableRequest=String(error).match(/Use --promise-request (req:\S+)/)?.[1]??"";
   return !!usableRequest;
 });
 const explicitChild=communication.post({...notice,source:childRun.source,action_id:"explicit-child-notice",promise_request:usableRequest,notify:false});
 assert.equal(explicitChild.duplicate,false,"The suggested Inbox request is accepted from the delegated worker");
 const childPost=communication.post({...notice,source:childRun.source,action_id:"child-notice"});
 assert.equal(childPost.duplicate,false,"A worker can post through its parent’s linked work");
 assert.equal(communication.post({...notice,source:childRun.source,action_id:"child-notice"}).duplicate,true);
 const directRings=rings().slice(6);
 assert.deepEqual(directRings,[]);
 // Dec 13: "just notify me how to do this while you build ... in the background". The router's
 // declared answer rings once and fulfils the notify-me; the build's later final stays quiet.
 const howTo=capture('Notify me how to do this while you build it in the background.');place(howTo);
 await communication.ask({source:router.source,action_id:'dispatch-howto',address:target.session.address,thread:howTo,summary:'Build it',text:'Build it.',transcriptCorrections:[],requestedEffect:'work'});await communication.idle();
 const ringsBeforeHowTo=rings().length;
 assert.throws(()=>communication.post({source:router.source,action_id:'howto-undeclared',thread:howTo,text:'Do this now: open Sessions.'}),/retry with --notify/);
 assert.equal(db.query('SELECT consumed_by_message_id FROM inbox_thread_notifications WHERE input_id=?').get(howTo).consumed_by_message_id,null,'A refused post leaves the notify-me waiting');
 const howToPost=communication.post({source:router.source,action_id:'howto-answer',thread:howTo,text:'Do this now: open Sessions.',notify:true});
 assert.equal(rings().length,ringsBeforeHowTo+1,'The declared answer rings once');
 assert.equal(rings().at(-1).postId,howToPost.post.messageId);
 assert.equal(db.query('SELECT consumed_by_message_id FROM inbox_thread_notifications WHERE input_id=?').get(howTo).consumed_by_message_id,howToPost.post.messageId,'The declared answer fulfils the notify-me');
 assert.throws(()=>communication.post({...notice,source:worker.source,action_id:"foreign-promise",promise_request:parent.request_id}),error=>/without a matching open Inbox request/.test(String(error))&&!String(error).includes(usableRequest));
 assert.equal(communication.inspect(parent.request_id).outcome,null);
 assert.equal(communication.inspect(child.request_id).outcome,null);
 const finalCheck=async(label:string,words:string,effect:'informational'|'work')=>{
   const root=capture(words);
   const key=label.toLowerCase().replaceAll(' ','-');
   topicsCommand(router.actor,{verb:'create',action_id:`topic-${key}`,title:label,roots:[root],area_ids:[area.id]});
   const dispatch=await communication.ask({source:router.source,action_id:`dispatch-${key}`,address:target.session.address,
     thread:root,summary:'Answer this question',text:'Answer this question.',transcriptCorrections:[],requestedEffect:effect});
   await communication.idle();
   finishRouting(root);
   return {root,request_id:dispatch.request_id,source:worker.source,action_id:`reply-${key}`,final:true,summary:'Here is the answer'};
 };
 const explicit=await finalCheck('Plain informational answer','How does this work?','informational');
 const informationRings=rings().length;
 const explicitReply={...explicit,text:'The answer was already in the retained report.',notify:true};
 communication.reply(explicitReply);await communication.idle();
 assert.equal(rings().length,informationRings+1,'Explicit notify on a completed informational final rings');
 assert.equal(rings().at(-1).question,explicitReply.text);
 communication.reply(explicitReply);await communication.idle();
 assert.equal(rings().length,informationRings+1,'Exact retry cannot duplicate an informational answer notice');
 const armed=await finalCheck('Requested informational answer','What happened? Notify me.','informational');
 communication.reply({...armed,text:'The notification came from the retained post.'});await communication.idle();
 assert.equal(rings().length,informationRings+2);
 assert.equal(rings().at(-1).notificationInputId,armed.root,'Informational filing honors the human arm');
 const unchecked=await finalCheck('Unchecked work answer','What does the report say?','work');
 communication.reply({...unchecked,text:'The stored report has the answer.',notify:true,workDisposition:'completed',
   all_done:true,not_checked:'This only explains the retained report.'});await communication.idle();
 assert.equal(rings().length,informationRings+3,'A completed work final with unchecked evidence rings');
 assert.match(communication.inspect(unchecked.request_id).result.closingLine,/^Completed · Not checked live:/);

 const failed=await finalCheck('Failed answer','Notify me when the answer is ready.','work');
 communication.reply({...failed,action_id:'progress-before-failure',final:false,text:'I am still looking.'});await communication.idle();
 const afterFailureProgress=rings().length;
 assert.equal(afterFailureProgress,informationRings+3,'Progress never produces a requested push');
 communication.reply({...failed,text:'I could not find the answer.',notify:true,workDisposition:'failed'});await communication.idle();
 const afterFailedFinal=rings().length;
 assert.equal(afterFailedFinal,afterFailureProgress+1,'A terminal failed final reports its outcome once');
 assert.equal(rings().at(-1).question,'I could not find the answer.');
 assert.equal(hasPendingThreadNotification(inboxId,failed.root),false);
 const quietUnarmed=await finalCheck('Quiet unrequested answer','What was sent?','work');
 communication.reply({...quietUnarmed,text:'The send went as requested.',workDisposition:'completed',all_done:true,
   checked:'The stored send receipt matches the request.',quiet_because:'The send went as requested.'});await communication.idle();
 assert.equal(rings().length,afterFailedFinal,'An unrequested quiet completion stays quiet');

 const multiple=capture('Notify me when the three checks are complete.');place(multiple);
 const repeated=capture('Please notify me when those same checks are complete.');place(repeated);
 const joint=topicsCommand(router.actor,{verb:'request.add',topic_id:topic,action_id:'joint-checks',
   title:'Three checks',brief:'Finish the three checks and deliver one outcome.',sources:[multiple,repeated]}).request;
 const gather=(action_id:string)=>communication.ask({source:router.source,action_id,address:target.session.address,
   thread:multiple,summary:'Check the result',text:'Check one part of the retained request.',transcriptCorrections:[],requestedEffect:'work'});
 const firstCheck=await gather('dispatch-first-check');await communication.idle();
 const linkCheck=(id:string)=>topicsCommand(router.actor,{verb:'request.link',request_id:joint.requestId,
   action_id:`link:${id}`,dispatch:id});
 linkCheck(firstCheck.request_id);
 const completeCheck=(request_id:string,action_id:string,text:string)=>communication.reply({source:worker.source,request_id,action_id,text,
   final:true,workDisposition:'completed',summary:'Check complete',all_done:true,checked:'Disposable owner check.'});
 completeCheck(firstCheck.request_id,'complete-first-check','The first check is done.');await communication.idle();
 assert.equal(rings().length,afterFailedFinal,'An empty outstanding set does not close an unfinished route');
 const secondCheck=await gather('dispatch-last-check');await communication.idle();
 const thirdCheck=await gather('dispatch-concurrent-check');await communication.idle();
 linkCheck(secondCheck.request_id);linkCheck(thirdCheck.request_id);
 finishRouting(multiple);
 finishRouting(repeated);
 completeCheck(secondCheck.request_id,'complete-second-check','The second check is done.');await communication.idle();
 assert.equal(rings().length,afterFailedFinal,'Sealed routing still waits for the remaining dispatch');
 completeCheck(thirdCheck.request_id,'complete-last-check','All three checks are now done.');await communication.idle();
 assert.equal(rings().length,afterFailedFinal+1);
 assert.equal(rings().at(-1).question,'All three checks are now done.');
 assert.deepEqual(db.query(`SELECT DISTINCT consumed_by_message_id FROM inbox_thread_notifications
   WHERE input_id IN (?,?)`).all(multiple,repeated),[{consumed_by_message_id:rings().at(-1).postId}],
   'Repeated notify me for the same pending Inbox obligation shares the exact one notification');

 const carried=await finalCheck('Carried answer','Notify me with the retained answer.','work');
 const beforeCarried=rings().length;
 communication.reply({...carried,action_id:'carried-prompt',text:'These are the confirmed totals.',final:false,answers_question:true});
 communication.reply({...carried,action_id:'later-progress',text:'I am adding the evidence to the record.',final:false});
 await communication.idle();
 assert.equal(rings().length,beforeCarried);
 const bodyless={...carried,text:'',workDisposition:'completed' as const,all_done:true,checked:'The retained totals were checked.'};
 assert.throws(()=>db.transaction(()=>{communication.reply(bodyless);throw new Error('test owner transaction rollback');})(),/transaction rollback/);
 assert.equal(communication.inspect(carried.request_id).outcome,null);
 assert.equal(rings().length,beforeCarried);
 assert.equal(hasPendingThreadNotification(inboxId,carried.root),true);
 communication.reply(bodyless);await communication.idle();
 assert.equal(rings().length,beforeCarried+1);
 assert.equal(rings().at(-1).question,'These are the confirmed totals.','The final uses its retained prompt post, not later progress');
 const carriedFinal=communication.inspect(carried.request_id).result.event_id;
 assert.equal(rings().at(-1).postId,db.query(`SELECT json_extract(payload_json,'$.postId') AS postId
   FROM session_owner_events WHERE event_id=? AND kind='answer_closure'`).get(`post:closure:${carriedFinal}`).postId);

 const recoverable=capture('Notify me when the report is recovered.');
 const recoveryTopic=topicsCommand(router.actor,{verb:'create',action_id:'recovery-topic',title:'Recover the report',
   roots:[recoverable],area_ids:[area.id]}).topic.topicId;
 const recoveryRequest=topicsCommand(router.actor,{verb:'request.add',topic_id:recoveryTopic,action_id:'recovery-obligation',
   title:'Recover the report',brief:'Recover the report from an available copy.',sources:[recoverable]}).request;
 const recoveryDispatch=async(action_id:string)=>{
   const dispatch=await communication.ask({source:router.source,action_id,address:target.session.address,thread:recoverable,
     summary:'Recover the report',text:'Recover the report from the retained copy.',transcriptCorrections:[],requestedEffect:'work'});
   await communication.idle();
   topicsCommand(router.actor,{verb:'request.link',request_id:recoveryRequest.requestId,action_id:`link:${action_id}`,dispatch:dispatch.request_id});
   return dispatch.request_id;
 };
 const failedAttempt=await recoveryDispatch('recover-first');
 finishRouting(recoverable);
 const beforeRecovery=rings().length;
 communication.reply({source:worker.source,request_id:failedAttempt,action_id:'recovery-needed',final:true,workDisposition:'failed',
   summary:'First copy unavailable',text:'The first archive copy is unavailable.'});await communication.idle();
 assert.equal(rings().length,beforeRecovery,'Failure while the Inbox obligation is open stays quiet for recovery');
 assert.equal(hasPendingThreadNotification(inboxId,recoverable),true);
 const nextAttempt=await recoveryDispatch('recover-second');
 completeCheck(nextAttempt,'recovery-finished','The report was recovered from the other copy.');await communication.idle();
 assert.equal(rings().length,beforeRecovery+1);
 assert.equal(rings().at(-1).question,'The report was recovered from the other copy.');

 const scheduleFailures:string[]=[];
 const checkSchedule=(label:string,verify:()=>void)=>{
   try{verify();}catch(error){scheduleFailures.push(`${label}: ${String(error)}`);}
 };
 const newTopic=(key:string,root:string)=>topicsCommand(router.actor,{verb:'create',action_id:`topic:${key}`,
   title:key,roots:[root],area_ids:[area.id]}).topic.topicId as string;
 const obligation=(key:string,topicId:string,sources:string[])=>topicsCommand(router.actor,{verb:'request.add',topic_id:topicId,
   action_id:`obligation:${key}`,title:key,brief:'Complete this exact retained obligation.',sources}).request;
 const link=(key:string,id:string,dispatch:string)=>topicsCommand(router.actor,{verb:'request.link',request_id:id,
   action_id:`link:${key}`,dispatch});
 const askAbout=async(key:string,root:string)=>{
   const dispatch=await communication.ask({source:router.source,address:target.session.address,action_id:`ask-${key.toLowerCase().replaceAll(' ','-')}`,
     thread:root,text:'Complete this exact retained obligation.',summary:key,transcriptCorrections:[],requestedEffect:'work'});
   await communication.idle();
   return dispatch.request_id as string;
 };
 const spentBy=(inputId:string)=>db.query('SELECT consumed_by_message_id FROM inbox_thread_notifications WHERE input_id=?')
   .get(inputId).consumed_by_message_id;

 const split=capture('Notify me when both independent obligations are done.');
 const splitTopic=newTopic('Split obligations',split);
 const firstObligation=obligation('Restore the original',splitTopic,[split]);
 const secondObligation=obligation('Verify the copy',splitTopic,[split]);
 const originalAttempt=await askAbout('Original archive',split);
 const independent=await askAbout('Independent copy',split);
 link('original-archive',firstObligation.requestId,originalAttempt);
 link('independent-copy',secondObligation.requestId,independent);
 finishRouting(split);
 const beforeSplit=rings().length;
 communication.reply({source:worker.source,request_id:originalAttempt,action_id:'lost-original-archive',final:true,workDisposition:'failed',
   summary:'Original archive unavailable',text:'The first archive is unavailable.'});await communication.idle();
 completeCheck(independent,'confirm-independent-copy','The independent check is complete.');await communication.idle();
 checkSchedule('a successful sibling leaves the separate failed obligation pending',()=>{
   assert.equal(rings().length,beforeSplit);
   assert.equal(spentBy(split),null);
 });
 const restored=await askAbout('Replacement archive',split);
 link('replacement-archive',firstObligation.requestId,restored);
 const shadow=capture('Keep the restored archive in this thread too.');
 const shadowTopic=newTopic('Retained recovery copy',shadow);
 const shadowRequest=obligation('Retain the recovered copy',shadowTopic,[shadow]);
 link('mirror-restored-archive',shadowRequest.requestId,restored);
 completeCheck(restored,'finish-replacement-archive','The restored archive finishes the remaining obligation.');await communication.idle();
 assert.equal(rings().length,beforeSplit,'Shared recovery still waits for the owner to close the first obligation');
 const recoveryRepeat=capture('Please notify me when that archive is restored.');
 topicsCommand(router.actor,{verb:'place',topic_id:splitTopic,action_id:'place-recovery-repeat',roots:[recoveryRepeat]});
 topicsCommand(router.actor,{verb:'request.amend',request_id:firstObligation.requestId,action_id:'link-recovery-repeat',
   reason:'Both messages request this recovery result.',sources:[split,recoveryRepeat]});
 finishRouting(recoveryRepeat);
 assert.equal(rings().length,beforeSplit);
 const restoredFinal=communication.inspect(restored).result.event_id;
 topicsCommand(router.actor,{verb:'request.close',request_id:firstObligation.requestId,action_id:'close-exact-recovery',
   disposition:'completed',reason:'The checked archive settles this obligation.',evidence:[restoredFinal]});
 checkSchedule('the actual recovery fulfills the pending notification',()=>{
   assert.equal(rings().length,beforeSplit+1);
   assert.equal(rings().at(-1).question,'The restored archive finishes the remaining obligation.');
   assert.equal(spentBy(split),rings().at(-1).postId);
   assert.equal(spentBy(recoveryRepeat),rings().at(-1).postId);
   assert.equal(rings().at(-1).outcomeEventId,restoredFinal);
   assert.match(rings().at(-1).settlementEventId,/^topic-change:/);
 });

 const early=capture('Notify me after the exact checks.');
 const earlyTopic=newTopic('Child ready before routing',early);
 const earlyObligation=obligation('Complete the early check',earlyTopic,[early]);
 const earlyDispatch=await askAbout('Early check',early);
 link('early-check',earlyObligation.requestId,earlyDispatch);
 const beforeEarly=rings().length;
 completeCheck(earlyDispatch,'early-final','Here is the retained early result.');await communication.idle();
 assert.equal(rings().length,beforeEarly,'The early final needs the routing seal');
 const lateRepeat=capture('Please notify me when that same result is ready.');
 topicsCommand(router.actor,{verb:'place',topic_id:earlyTopic,action_id:'place-late-repeat',roots:[lateRepeat]});
 topicsCommand(router.actor,{verb:'request.amend',request_id:earlyObligation.requestId,action_id:'link-late-repeat',
   reason:'Both messages request the same pending result.',sources:[early,lateRepeat]});
 finishRouting(early);finishRouting(lateRepeat);
 checkSchedule('a repeat after the final but before routing closure shares the outcome',()=>{
   assert.equal(rings().length,beforeEarly+1);
   assert.equal(spentBy(early),rings().at(-1).postId);
   assert.equal(spentBy(lateRepeat),rings().at(-1).postId);
 });

 const mainCopy=capture('Check this shared result.');
 const linkedCopy=capture('Notify me when the shared result is ready.');
 const mainTopic=newTopic('Shared result primary',mainCopy);
 const linkedTopic=newTopic('Shared result mirror',linkedCopy);
 const mainObligation=obligation('Main shared check',mainTopic,[mainCopy]);
 const linkedObligation=obligation('Mirrored shared check',linkedTopic,[linkedCopy]);
 const shared=await askAbout('Shared check',mainCopy);
 link('main-shared-check',mainObligation.requestId,shared);
 link('mirrored-shared-check',linkedObligation.requestId,shared);
 const beforeMirror=rings().length;
 completeCheck(shared,'shared-final','This is the result for both linked topics.');await communication.idle();
 const sharedFinal=communication.inspect(shared).result.event_id;
 const mirrorPost=`post:forward:shared:${sharedFinal}:${linkedTopic}`;
 assert.ok(db.query("SELECT 1 FROM session_owner_events WHERE event_id=? AND kind='post'").get(mirrorPost));
 assert.equal(rings().length,beforeMirror,'The mirror is retained while its routing is open');
 finishRouting(linkedCopy);
 checkSchedule('the delayed seal uses the exact topic-specific mirror',()=>{
   assert.equal(rings().length,beforeMirror+1);
   assert.equal(rings().at(-1).postId,mirrorPost);
   assert.equal(spentBy(linkedCopy),mirrorPost);
 });
 assert.deepEqual(scheduleFailures,[]);

 const reopened=capture('Notify me when the reopened check is complete.');
 const reopenedTopic=newTopic('Reopened result',reopened);
 const reopenedRequest=obligation('Check the archived result',reopenedTopic,[reopened]);
 const previousCheck=await askAbout('Previous check',reopened);
 link('previous-check',reopenedRequest.requestId,previousCheck);
 const beforeReopen=rings().length;
 completeCheck(previousCheck,'previous-final','That prior revision passed.');await communication.idle();
 topicsCommand(router.actor,{verb:'request.reopen',request_id:reopenedRequest.requestId,action_id:'reopen-check',reason:'The artifact changed after the first check.'});
 finishRouting(reopened);
 assert.equal(rings().length,beforeReopen,'A final for a prior revision cannot spend the open promise');
 const revisedCheck=await askAbout('Revised check',reopened);
 link('revised-check',reopenedRequest.requestId,revisedCheck);
 completeCheck(revisedCheck,'revised-final','The revised artifact is now checked.');await communication.idle();
 assert.equal(rings().length,beforeReopen+1);
 assert.equal(rings().at(-1).question,'The revised artifact is now checked.');

 const legacyRoot=capture('Find the retained file.');
 const legacyTopic=newTopic('Legacy followup',legacyRoot);
 const legacyPost=communication.post({source:router.source,action_id:'legacy-first-post',thread:legacyRoot,
   text:'I will look for the file.',keep_working:true}).post;
 const legacyInput=capture('Notify me when that file is found.','human',
   {kind:'message',sessionId:`concierge:${inboxId}`,messageId:legacyPost.messageId});
 const {inboxThreadRoot}=await import('../src/session-inbox');
 assert.equal(inboxThreadRoot(inboxId,legacyInput),legacyRoot);
 const legacyObligation=obligation('Find the retained file',legacyTopic,[legacyInput]);
 const legacyDispatch=await askAbout('Legacy file',legacyInput);
 link('legacy-file',legacyObligation.requestId,legacyDispatch);
 const legacyOutcome=(sourceInputId:string)=>{
   const actionId=randomUUID();
   retainSessionInput({id:actionId,sessionId:inboxId,scope:'agent:fixture',actionId,origin:'agent',kind:'action',
     sourceInputId,sourceRunId:router.source.run_id,payload:{kind:'turn-outcome',outcome:'done'}});
   const eventId=`turn_outcome:action:${actionId}`;
   recordSessionEvent({eventId,sessionId:inboxId,turnId:router.actor.turnId,inputId:legacyRoot,kind:'turn_outcome',
     payload:{inputId:legacyRoot,outcome:'done',runId:router.source.run_id}});
   return eventId;
 };
 legacyOutcome(legacyInput);
 const unrelatedLegacyOutcome=legacyOutcome(legacyRoot);
 const beforeLegacy=rings().length;
 completeCheck(legacyDispatch,'legacy-final','The retained file is here.');await communication.idle();
 assert.equal(rings().length,beforeLegacy+1);
 assert.equal(rings().at(-1).question,'The retained file is here.');
 assert.notEqual(rings().at(-1).settlementEventId,unrelatedLegacyOutcome);

 const {SessionPeers}=await import('../src/session-peers');
 const peers=new SessionPeers({self:'cloud',clients:new Map(),owner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
 const peerRoot=capture('Notify me about the result from the Mac.');
 const peerTopic=newTopic('Peer-carried result',peerRoot);
 const peerRequest=obligation('Verify on the Mac',peerTopic,[peerRoot]);
 const peerId=randomUUID(),remoteSession='concierge:92';
 db.query(`INSERT INTO session_peer_requests(request_id,peer,source_session_id,source_turn_id,source_input_id,thread_root_input_id,
   action_id,payload_json,payload_hash,remote_session_id,remote_address,remote_operation_id,status,due_at_ms,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
   .run(peerId,'mac',inboxId,router.actor.turnId,peerRoot,peerRoot,'peer-check',JSON.stringify({requestedEffect:'work',promptAnswer:true}),peerId,
     remoteSession,remoteSession,`request:${peerId}`,'admitted',Date.now()+60_000,Date.now());
 link('peer-carried-result',peerRequest.requestId,peerId);
 finishRouting(peerRoot);
 const beforePeer=rings().length;
 const responder={peer:'mac',sessionId:remoteSession,inputId:'fixture-remote-input',runId:'fixture-remote-run'};
 const peerPrompt={eventId:'fixture-peer-prompt',kind:'progress',text:'The retained Mac result is seven.',answersQuestion:true,responder};
 const peerTimer=()=>db.query('SELECT prompt_answered_at_ms FROM session_peer_requests WHERE request_id=?').get(peerId).prompt_answered_at_ms;
 const peerRefused=peers.receiveReply(peerId,{...peerPrompt,eventId:'fixture-peer-refused',notify:true});
 assert.equal(peerRefused.recorded,'refused');
 assert.match(peerRefused.reason??'',/Partial replies never ring/);
 assert.equal(db.query("SELECT 1 FROM session_owner_events WHERE kind='reply_refused' AND json_extract(payload_json,'$.actionId')='fixture-peer-refused'").get()!==null,true);
 assert.equal(peerTimer(),null);
 assert.equal(rings().length,beforePeer);
 assert.equal(peers.receiveReply(peerId,peerPrompt).recorded,'recorded');
 assert.ok(peerTimer(),'The quiet answer keeps its existing prompt timing credit');
 assert.equal(peers.receiveReply(peerId,{...peerPrompt,eventId:'fixture-peer-progress',text:'I am adding details.',answersQuestion:false}).recorded,'recorded');
 const peerClosingLine='Completed · Checked on the real system: The Mac result was verified.';
 const peerFinal={eventId:'fixture-peer-final',kind:'final',text:peerClosingLine,replyBody:'',workDisposition:'completed',
   closingLine:peerClosingLine,responder};
 assert.throws(()=>db.transaction(()=>{peers.receiveReply(peerId,peerFinal);throw new Error('test peer rollback');})(),/peer rollback/);
 assert.equal(db.query('SELECT outcome FROM session_peer_requests WHERE request_id=?').get(peerId).outcome,null);
 assert.equal(rings().length,beforePeer);
 assert.equal(peers.receiveReply(peerId,peerFinal).recorded,'recorded');
 assert.equal(peers.receiveReply(peerId,peerFinal).recorded,'duplicate');
 assert.equal(rings().length,beforePeer+1);
 assert.equal(rings().at(-1).postId,'post:forward:fixture-peer-prompt');
 assert.equal(rings().at(-1).question,peerPrompt.text);

 const crossSessionRoot=randomUUID();
 retainSessionInput({id:crossSessionRoot,sessionId:worker.actor.sessionId,scope:'surface:thinkering',
   actionId:crossSessionRoot,kind:'input',origin:'human',payload:{text:'A discussion started in another session.'}});
 recordSessionEvent({eventId:`admitted:${crossSessionRoot}`,sessionId:worker.actor.sessionId,inputId:crossSessionRoot,kind:'accepted',payload:{}});
 const filedPost={source:router.source,action_id:'filed-root-post',thread:crossSessionRoot,text:'Reply to the filed discussion.',keep_working:true};
 assert.throws(()=>communication.post(filedPost),/not a filed root or message/);
 const filedTopic=topicsCommand(router.actor,{verb:'create',action_id:'filed-topic',title:'Filed discussion',
   roots:[crossSessionRoot],area_ids:[area.id]}).topic.topicId;
 const filed=communication.post(filedPost).post;
 assert.equal(filed.topicId,filedTopic);
 assert.equal(filed.inputId,crossSessionRoot);

 const created=topicsCommand(worker.actor,{verb:'create',action_id:'worker-topic',title:'Worker discussion',area_ids:[area.id]}).topic.topicId;
 const opening={source:worker.source,action_id:'worker-topic-first-post',thread:created,text:'First post from the worker.'};
 assert.throws(()=>communication.post({...opening,topic:filedTopic}),/does not belong/);
 const first=communication.post(opening).post;
 const follow=communication.post({source:router.source,action_id:'worker-topic-followup',thread:first.messageId,text:'A reply to the first post.'}).post;
 assert.equal(follow.inputId,first.inputId);
 assert.equal(follow.topicId,created);
 topicsCommand(router.actor,{verb:'merge',action_id:'merge-worker-topic',topic_id:created,into:filedTopic,reason:'Consolidate the same discussion.'});
 assert.deepEqual(communication.post(opening),{post:first,duplicate:true});
 assert.throws(()=>communication.post({...opening,text:'Changed words.'}),/Idempotency conflict/);
 const {inboxRootResolver}=await import('../src/presentation-message-source');
 const {preparedInboxDisplay}=await import('../src/presentation-inbox-display');
 for(const post of [filed,first,follow]){
   const event=db.query('SELECT sequence FROM session_owner_events WHERE event_id=?').get(post.messageId) as {sequence:number};
   assert.equal(inboxRootResolver(db)(inboxId,post.messageId),post.inputId);
   assert.equal(db.query('SELECT topic_id FROM inbox_topic_roots WHERE root_input_id=?').get(post.inputId).topic_id,filedTopic);
   const display=preparedInboxDisplay(db,inboxId,event.sequence,post.messageId)?.preview;
   assert.equal(display?.id,post.messageId);
   assert.equal(display?.author?.kind,'agent');
   if(post===first){
     assert.equal(display?.replyToMessage,undefined);
     assert.equal((display?.author as {inputId?:string}|undefined)?.inputId,worker.source.input_id);
   }
 }
 const earlierRoot=capture('An earlier typed message.');place(earlierRoot);
 recordSessionEvent({eventId:'active-dictation-fixture',sessionId:inboxId,inputId:router.source.input_id,
   kind:'inbox_capture',payload:{}});
 recordSessionEvent({eventId:'active-dictation-link',sessionId:inboxId,inputId:router.source.input_id,
   kind:'thread_link',payload:{root:earlierRoot,thread:earlierRoot,attached:true}});
 const followupCorrections=[{heard:'Disposable',corrected:'Disposable',confidence:'uncertain'}];
 const rootedBrief={...brief,action_id:'dispatch-under-earlier-root',thread:earlierRoot,
   transcriptCorrections:followupCorrections};
 const rootedDispatch=await communication.ask(rootedBrief);
 const deliveredFollowup=JSON.parse(getAcceptedSessionInput(rootedDispatch.target_input_id!)!.payload_json);
 assert.deepEqual(deliveredFollowup.transcriptReview,{sourceInputId:router.source.input_id,corrections:followupCorrections});
 const newerReply=capture('Inbox reads coats in the newer reply.');
 recordSessionEvent({eventId:'newer-dictation-link',sessionId:inboxId,inputId:newerReply,
   kind:'thread_link',payload:{root:relayId,thread:relayId,attached:true}});
 finishTurn(router.actor.turnId,'completed','');
 const otherSessions=(db.query('SELECT id FROM sessions WHERE id<>?').all(inboxId) as {id:number}[]).map(row=>row.id);
 const relayedTurn=claimNextQueuedTurn('requested-notification-fixture',Date.now(),otherSessions)!;
 assert.equal(relayedTurn.accepted_input_id,relayId);
 assert.equal(markTurnProviderAdmissionIntended(relayedTurn.turn_id,'requested-notification-fixture',relayedTurn.dispatch_attempt),true);
 acknowledgeTurnProviderInput(relayedTurn.turn_id,'requested-notification-fixture',relayedTurn.dispatch_attempt,[]);
 const newerCorrections=[{heard:'coats',corrected:'codes',confidence:'likely'}];
 const newerDispatch=await communication.ask({...brief,action_id:'dispatch-newer-named-reply',thread:newerReply,
   source:{input_id:relayId,run_id:nativeRunId(relayedTurn.turn_id)},transcriptCorrections:newerCorrections});
 const deliveredNewer=JSON.parse(getAcceptedSessionInput(newerDispatch.target_input_id!)!.payload_json);
 assert.deepEqual(deliveredNewer.transcriptReview,{sourceInputId:newerReply,corrections:newerCorrections});
 assert.deepEqual(errors,[]);
 const results=rings();
 const receipt=(ring:any)=>({eventId:ring.eventId,postId:ring.postId,createdAtUtc:ring.createdAtUtc,
   ...(ring.notificationInputId?{armedInputId:ring.notificationInputId,consumedByPostId:db.query(
     'SELECT consumed_by_message_id FROM inbox_thread_notifications WHERE input_id=?').get(ring.notificationInputId).consumed_by_message_id}:{})});
 const failureEvents=db.query("SELECT event_id,kind FROM session_communication_events WHERE request_id=? AND kind IN ('progress','final') ORDER BY rowid")
   .all(failed.request_id);
 const uncheckedPost=`post:forward:${communication.inspect(unchecked.request_id).result.event_id}`;
 const deliveryEvent=results.find(ring=>ring.postId===uncheckedPost)!.eventId;
 const receiveFailure=async (body:object,principal?:string)=>owner.handle(new Request('http://fixture/sessions/v1/attention-delivery-failures',{
   method:'POST',headers:{'content-type':'application/json',...(principal?{'x-concierge-agent-principal':principal}:{})},
   body:JSON.stringify(body),
 }));
 const feedback={eventId:deliveryEvent,eventSessionId:inbox.session.id,reason:'transport-failed',surface:'apns',detail:'BadDeviceToken'};
 assert.equal((await receiveFailure(feedback,'test-agent'))?.status,403);
 const received=await receiveFailure(feedback);
 assert.equal(received?.status,202);
 const deliveryReceipt=await received!.json() as {accepted:boolean;operation:{operationId:string;sessionId:string;origin:string}};
 assert.equal(deliveryReceipt.accepted,true);
 assert.equal(deliveryReceipt.operation.sessionId,target.session.id,'The answer author receives the failure, not the Inbox router');
 assert.equal(deliveryReceipt.operation.origin,'service');
 assert.match(getAcceptedSessionInput(deliveryReceipt.operation.operationId)!.payload_json,/BadDeviceToken/);
 // A definitive courier refusal joins the common refused-action obligation (action-refusal-returns.ts).
 const definitive=JSON.parse(getAcceptedSessionInput(deliveryReceipt.operation.operationId)!.payload_json);
 assert.equal(definitive.actionRefusal?.kind,'phone notification');
 assert.match(definitive.text,/refusal-resolve/);
 const uncertainReceipt=await (await receiveFailure({...feedback,reason:'delivery-uncertain',detail:undefined}))!.json() as typeof deliveryReceipt;
 assert.equal(JSON.parse(getAcceptedSessionInput(uncertainReceipt.operation.operationId)!.payload_json).actionRefusal,undefined,'A send that may have arrived is not a refusal');
 const retry=await (await receiveFailure(feedback))!.json() as typeof deliveryReceipt;
 assert.equal(retry.operation.operationId,deliveryReceipt.operation.operationId);
 assert.equal(rings().length,results.length,'Failure feedback and retries emit no push');
 const refused=await (await receiveFailure({...feedback,eventId:'unrelated'}))!.json() as {accepted:boolean};
 assert.equal(refused.accepted,false);
 const wrongOwner=await (await receiveFailure({...feedback,eventSessionId:target.session.id}))!.json() as {accepted:boolean};
 assert.equal(wrongOwner.accepted,false,'An exact event in another session does not match');
 const {attentionDeliveryFailure,peerAttentionDeliveryFailure}=await import('../src/attention-delivery-failure');
 const peerRing=results.find(ring=>ring.postId==='post:forward:fixture-peer-prompt')!;
 const peerFeedback=attentionDeliveryFailure({...feedback,eventId:peerRing.eventId});
 assert.equal(peerFeedback?.peer,'mac','A peer author retains its machine identity');
 assert.equal(peerFeedback?.requestId,peerId);
 assert.equal(peerFeedback?.replyEventId,'fixture-peer-prompt');
 const inboundId=randomUUID();
 db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,target_session_id,target_input_id,created_at_ms)
   VALUES (?,'cloud',?,?,?,?,?,?)`).run(peerId,inbox.session.id,router.actor.inputId,router.actor.runId,worker.actor.sessionId,worker.actor.inputId,Date.now());
 db.query(`INSERT INTO session_peer_replies(event_id,request_id,kind,payload_json,created_at_ms) VALUES (?,?,'final',?,?)`)
   .run('fixture-peer-prompt',peerId,JSON.stringify({responding_session_id:target.session.id,source:worker.source}),Date.now());
 const {peer:_,...packet}=peerFeedback!;
 packet.source={inputId:worker.actor.inputId,runId:worker.actor.runId};
 assert.equal(peerAttentionDeliveryFailure(packet)?.sessionId,worker.actor.sessionId);
 assert.equal(peerAttentionDeliveryFailure({...packet,source:{...packet.source,runId:router.actor.runId}}),null,'A different source cannot wake the peer agent');
 db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,target_session_id,target_input_id,created_at_ms)
   VALUES (?,'cloud',?,?,?,?,?,?)`).run(inboundId,inbox.session.id,worker.actor.inputId,worker.actor.runId,router.actor.sessionId,router.actor.inputId,Date.now());
 db.query(`INSERT INTO session_peer_replies(event_id,request_id,kind,payload_json,created_at_ms) VALUES (?,?,'final',?,?)`)
   .run(randomUUID(),inboundId,JSON.stringify({responding_session_id:inbox.session.id,source:router.source}),Date.now());
 assert.equal(peerAttentionDeliveryFailure({...packet,requestId:inboundId,source:{inputId:router.actor.inputId,runId:router.actor.runId}}),null,
   'An unrelated valid request and source cannot take over this reply');
 assert.throws(()=>peerAttentionDeliveryFailure({...packet,identity:randomUUID()}),/Invalid peer notification failure evidence/);
 const macOwner=new SessionOwner({available:()=>true,wake:()=>{},steer:()=>false,stop:async()=>false},scratch);
 const macCommunication=new SessionCommunicationCoordinator({owner:macOwner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
 macOwner.communication=macCommunication;
 macCommunication.peersOrNull=()=>new SessionPeers({self:'mac',clients:new Map(),owner:macOwner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
 const directEvent='fixture-direct-mac-question';
 recordSessionEvent({eventId:directEvent,sessionId:worker.actor.sessionId,inputId:worker.actor.inputId,turnId:worker.actor.turnId,
   kind:'needs_you',payload:{outcome:'needs_you',question:'A disposable agent question.'}});
 let relays=0;
 const {PeerClient}=await import('../src/session-peers');
 const macClient=new PeerClient('mac','http://fixture','unused-fixture-token');
 macClient.request=async (_method,path,body)=>{
   relays++;
   assert.equal(path,'/sessions/v1/peers/attention-delivery-failures/event');
   return (await macOwner.handle(new Request(`http://fixture${path}`,{method:'POST',
     headers:{'content-type':'application/json','x-concierge-verified-peer':'1'},body:JSON.stringify(body)})))!.json();
 };
 communication.peersOrNull=()=>new SessionPeers({self:'cloud',clients:new Map([['mac',macClient]]),owner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
 const directMacFeedback={...feedback,eventId:directEvent,eventSessionId:`mac:${worker.actor.sessionId}`};
 assert.equal((await receiveFailure({...directMacFeedback,notificationBody:'private words'}))?.status,400);
 assert.equal((await receiveFailure({...directMacFeedback,detail:'raw private error detail'}))?.status,400);
 assert.equal(relays,0,'Unapproved payloads are refused before crossing machines');
 const macReceipt=await (await receiveFailure(directMacFeedback))!.json() as typeof deliveryReceipt;
 assert.equal(macReceipt.accepted,true);
 assert.equal(macReceipt.operation.sessionId,target.session.id);
 assert.equal(relays,1,'Cloud routes a direct Mac event to the ledger that owns it');
 const wrongPeer=await (await receiveFailure({...directMacFeedback,eventSessionId:`mac:${inboxId}`}))!.json() as {accepted:boolean};
 assert.equal(wrongPeer.accepted,false,'The peer must verify the exact event owner, too');
 console.log(JSON.stringify({fixture:'inbox-requested-notification',explicitHumanRequest:true,progressQuiet:true,promptAnswerQuiet:true,explicitPartialRefused:true,bodylessFinal:true,quietHonorsArm:true,informationalFinal:true,terminalFailure:true,
   evidence:{explicitInformational:receipt(results[informationRings]),armedInformational:receipt(results[informationRings+1]),
     explicitUncheckedWork:receipt(results[informationRings+2]),armedQuietWork:receipt(results[2]),armedQuietRouter:receipt(results[5]),
     refusedPrompt:refusal,completedAfterPrompt:receipt(results[0]),terminalFailure:receipt(results[afterFailedFinal-1]),lastDispatch:receipt(results[afterFailedFinal]),
     bodylessAfterRollback:receipt(results[beforeCarried]),completedRecovery:receipt(results[beforeRecovery]),
     splitRecovery:receipt(results[beforeSplit]),lateRepeat:receipt(results[beforeEarly]),topicMirror:receipt(results[beforeMirror]),
     reopened:receipt(results[beforeReopen]),legacy:receipt(results[beforeLegacy]),peerAfterRollback:receipt(results[beforePeer]),
     progressAndFailure:{requestId:failed.request_id,acceptedEvents:failureEvents,armedInputId:failed.root,armPending:hasPendingThreadNotification(inboxId,failed.root),
       requestedEventsFromProgress:afterFailureProgress-(informationRings+3),requestedEventsFromFailure:afterFailedFinal-afterFailureProgress},
     quietUnrequested:{requestId:quietUnarmed.request_id,requestedEvents:0}}}));
}finally{await communication.stop();rmSync(scratch,{recursive:true,force:true});}
