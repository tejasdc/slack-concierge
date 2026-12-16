// Replays the 2026-11-25/26 failure: banked work asked from a worker had no thread, so its answer
// had nowhere to surface (docs/incidents/2026-11-25-banked-work-never-ran.md, "Nobody was told").
// Checks, in a disposable ledger: a worker banks work naming an Inbox thread; the thread sits on the
// request, shows in the saved-work list and survives a restart of the coordinator; the working
// agent's progress and final answer post into that thread as its own words and the requester gets
// its return marked already posted.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BANKED_THREAD_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch=mkdtempSync(join(tmpdir(),'concierge-banked-thread-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=BANKED_THREAD_TEST_AUTHORIZATION;

const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},
  {SessionOwner},{SessionCommunicationCoordinator},{nativeRunId,updateSessionMetadata,getAcceptedSessionInput},{topicsCommand},{savedWorkListPage}]=await Promise.all([
  import('../src/state'),import('../src/session-owner'),import('../src/session-communication'),import('../src/session-inputs'),
  import('../src/session-topics'),import('../src/owner-collection-pages')]);

const errors:unknown[]=[];
const owner=new SessionOwner({available:()=>true,wake:()=>{},stop:async()=>false,steer:()=>false},scratch);
let communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
owner.communication=communication;
// The scratch ledger has no registered projects; the one the banked session lands in is the scratch folder.
(owner as any).prepareProjectLocation=async()=>({name:'fixture-project',path:'.',cwd:scratch,runner:null});

function run(){
  const claim=claimNextQueuedTurn('banked-thread-fixture');
  assert.ok(claim);
  assert.equal(markTurnProviderAdmissionIntended(claim.turn_id,'banked-thread-fixture',claim.dispatch_attempt),true);
  acknowledgeTurnProviderInput(claim.turn_id,'banked-thread-fixture',claim.dispatch_attempt,[]);
  return {sessionId:claim.session_id,turnId:claim.turn_id,source:{input_id:claim.accepted_input_id!,run_id:nativeRunId(claim.turn_id)}};
}
const row=(id:string)=>db.query('SELECT thread_root_input_id,payload_json,source_session_id FROM session_communication_requests WHERE request_id=?').get(id) as
  {thread_root_input_id:string|null;payload_json:string;source_session_id:number};

try {
  communication.start();await communication.idle();
  const inbox=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat',firstInput:{text:'Banked thread fixture'}});
  const inboxId=Number(inbox.session.id.slice(10));updateSessionMetadata(inboxId,{inbox:true});
  const router=run();
  const rootId=router.source.input_id;
  const actor={sessionId:router.sessionId,turnId:router.turnId,inputId:rootId,runId:router.source.run_id};
  const area=topicsCommand(actor,{verb:'area.create',action_id:'area',name:'Banked thread fixture'}).area;
  const topicId=topicsCommand(actor,{verb:'create',action_id:'topic',title:'Fix the bank',roots:[rootId],area_ids:[area.id]}).topic.topicId as string;

  // A worker (not the Inbox) with a live run of its own, as the designing agent was.
  const worker=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat'});
  const assigned=await communication.ask({source:router.source,action_id:'assign',address:worker.session.address,thread:rootId,
    summary:'Work for the thread',text:'Do the work.',transcriptCorrections:[],requestedEffect:'work'});
  await communication.idle();
  const workerRun=run();assert.equal(workerRun.sessionId,Number(worker.session.id.slice(10)));

  // Refusals match an Inbox ask's own: a message not in the Inbox is refused before anything is sent.
  const bank=(action:string,thread:string)=>communication.ask({source:workerRun.source,action_id:action,provider:'codex',project:'fixture-project',title:`Banked ${action}`,
    summary:`One-line banked item ${action}`,text:'Run the one-line experiment.',requestedEffect:'work',thread,saved:{kind:'banked'}});
  await assert.rejects(()=>bank('unknown-thread','no-such-message'),/not in your Inbox|not in the Inbox/);
  await assert.rejects(()=>communication.ask({source:workerRun.source,action_id:'ordinary-thread',provider:'codex',project:'fixture-project',title:'Not banked',summary:'x',text:'x',
    requestedEffect:'work',thread:rootId}),/Only the Inbox names a thread/);

  // By topic id and by message id: the same thread.
  const banked=await bank('by-topic',topicId);await communication.idle();
  const byMessage=await bank('by-message',rootId);await communication.idle();
  const bankedId=banked.request_id as string;
  const root=row(bankedId).thread_root_input_id;
  assert.equal(root,rootId,'the request names the thread root');
  assert.equal(row(byMessage.request_id as string).thread_root_input_id,rootId);
  assert.equal(row(bankedId).source_session_id,workerRun.sessionId,'the asker stays the worker');
  assert.equal(JSON.parse(row(bankedId).payload_json).returnToRequester,true,'the requester still gets its own return');

  // The wait: the saved-work list shows the thread.
  const listed=()=>savedWorkListPage(db).items.filter(item=>item.savedWork.kind==='banked');
  assert.equal(listed().length,2);
  assert.deepEqual(listed().map(item=>item.savedWork.thread?.topicId),[topicId,topicId]);

  // The wait crosses a restart: a new coordinator over the same ledger still has the thread.
  await communication.stop();
  communication=new SessionCommunicationCoordinator({owner,isOwnerAlive:()=>true,onError:error=>errors.push(error)});
  owner.communication=communication;communication.start();await communication.idle();
  assert.equal(row(bankedId).thread_root_input_id,rootId,'the thread survived the restart');
  assert.deepEqual(listed().map(item=>item.savedWork.thread?.topicId),[topicId,topicId],'and the list still shows it');

  // A yield's continuation is a new queued turn for the same request, so it reads the same request row.
  const queuedTurn=db.query("SELECT accepted_input_id FROM turns WHERE saved_kind='banked' AND status='queued' ORDER BY id LIMIT 1").get() as {accepted_input_id:string};
  assert.equal(queuedTurn.accepted_input_id,`request:${bankedId}`);

  // It runs: the banked session takes its turn, posts progress and a final answer.
  const banker=db.query("SELECT session_id FROM turns WHERE accepted_input_id=? LIMIT 1").get(`request:${bankedId}`) as {session_id:number};
  db.query("UPDATE turns SET saved_kind=NULL,saved_at_ms=NULL WHERE accepted_input_id=?").run(`request:${bankedId}`);
  const bankedRun=run();
  assert.equal(bankedRun.sessionId,banker.session_id);
  assert.ok(getAcceptedSessionInput(bankedRun.source.input_id));
  communication.reply({source:bankedRun.source,action_id:'progress',request_id:bankedId,text:'Experiment started; measuring the winner.',final:false,answers_question:true});
  await communication.idle();
  communication.reply({source:bankedRun.source,action_id:'final',request_id:bankedId,summary:'The experiment finished with a measured winner',
    text:'The experiment finished. Variant B wins by 12%.',final:true,workDisposition:'completed',all_done:true,nothing_changed:'ran the experiment only'} as never);
  await communication.idle();

  const posts=db.query("SELECT payload_json FROM session_owner_events WHERE session_id=? AND kind='post' ORDER BY sequence").all(inboxId) as {payload_json:string}[];
  const texts=posts.map(post=>String(JSON.parse(post.payload_json).text??''));
  assert.ok(texts.some(text=>text.includes('Experiment started')),'progress that answers his question posted in the thread');
  assert.ok(texts.some(text=>text.includes('Variant B wins')),'the final answer posted in the thread');
  const returned=db.query("SELECT payload_json FROM session_inputs WHERE origin='service' AND request_id=? AND id LIKE 'return:%'").all(bankedId) as {payload_json:string}[];
  assert.equal(returned.length,1,'the requester gets one return');
  assert.equal(JSON.parse(returned[0]!.payload_json).alreadyPostedInThread,true,'marked as already posted in the thread');
  // Inheritance: banking without a thread, while serving the thread-named request, keeps that thread.
  const bankPlain=(source:typeof workerRun.source,action:string,extra:Record<string,unknown>={})=>communication.ask({source,action_id:action,provider:'codex',project:'fixture-project',
    title:`Banked ${action}`,summary:`One-line banked item ${action}`,text:'Run the one-line experiment.',requestedEffect:'work',saved:{kind:'banked'},...extra} as never);
  const inherited=await bankPlain(workerRun.source,'inherits');await communication.idle();
  assert.equal(row(inherited.request_id as string).thread_root_input_id,rootId,'banking while serving a threaded request inherits its thread');
  assert.equal(listed().filter(item=>item.savedWork.thread?.topicId===topicId).length,2,'the saved list shows the inherited thread beside the earlier waiting item');
  // An explicit thread wins over the inherited one.
  const other=await bankPlain(workerRun.source,'explicit',{thread:topicId});await communication.idle();
  assert.equal(row(other.request_id as string).thread_root_input_id,rootId);
  // --thread none opts out.
  const optedOut=await bankPlain(workerRun.source,'opt-out',{thread:'none'});await communication.idle();
  assert.equal(row(optedOut.request_id as string).thread_root_input_id,null,'--thread none banks with no thread');
  await assert.rejects(()=>communication.ask({source:workerRun.source,action_id:'none-ordinary',provider:'codex',project:'fixture-project',title:'Not banked',summary:'x',text:'x',
    requestedEffect:'work',thread:'none'}),/only opts banked work out/);
  // A session serving no threaded request banks with no thread, as before.
  const plain=await owner.create({clientActionId:randomUUID(),provider:'codex',purpose:'chat'});
  await communication.ask({source:workerRun.source,action_id:'assign-plain',address:plain.session.address,summary:'Unthreaded work',text:'Do the work.',requestedEffect:'work'});
  await communication.idle();
  const plainRun=run();assert.equal(plainRun.sessionId,Number(plain.session.id.slice(10)));
  const unthreaded=await bankPlain(plainRun.source,'unthreaded');await communication.idle();
  assert.equal(row(unthreaded.request_id as string).thread_root_input_id,null,'serving no threaded request inherits nothing');
  assert.deepEqual(errors,[]);
  console.log('banked-thread-fixture: banked work names an Inbox thread, keeps it across the wait and a restart, shows it in the saved-work list, and its answer posts there with the requester told it is already posted.');
} finally {
  await communication.stop();
  rmSync(scratch,{recursive:true,force:true});
}
