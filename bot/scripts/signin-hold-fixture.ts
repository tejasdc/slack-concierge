// Dec 2 2026: both server Claude logins reached their time limit at 9:00; every Claude session, the
// repair agent included, was held until 2:15 PM while Codex had room, and held sessions said only
// "waiting". Replays it through the real owner code in a disposable ledger.
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {SIGNIN_HOLD_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch=process.env.CONCIERGE_SIGNIN_FIXTURE_ROOT??mkdtempSync(join(tmpdir(),'concierge-signin-hold-'));
if(!process.env.CONCIERGE_SIGNIN_FIXTURE_ROOT){
  mkdirSync(join(scratch,'home'),{recursive:true});
  const result=spawnSync(process.execPath,[Bun.main],{env:{...process.env,HOME:join(scratch,'home'),CONCIERGE_SIGNIN_FIXTURE_ROOT:scratch},stdio:'inherit'});
  rmSync(scratch,{recursive:true,force:true});process.exit(result.status??1);
}
// Claude accounts with homes of their own, as on the server.
for(const [id,email] of [['one-example-test','one@example.test'],['two-example-test','two@example.test']]){
  const home=join(process.env.HOME!,'.claude-accounts',id!);
  mkdirSync(home,{recursive:true});writeFileSync(join(home,'.credentials.json'),JSON.stringify({claudeAiOauth:{refreshToken:`fixture-${id}`}}));
  writeFileSync(join(home,'.account-email'),email!);
}
process.env.CONCIERGE_STATE_DIR=join(scratch,'state');
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=SIGNIN_HOLD_TEST_AUTHORIZATION;
process.env.CONCIERGE_PEER_NAME='mac'; // No Lab network read in disposable handoff inventory.
process.env.THINKERING_AGENT_TEST_KEY_FILE=join(scratch,'absent-key');

const [state,inputs,{SessionOwner,inputHold},hold,view,watch,notice,failures,handoff,{inboxQueuePage},{releaseAuthHold},accounts,recovery]=await Promise.all([
  import('../src/state'),import('../src/session-inputs'),import('../src/session-owner'),import('../src/signin-hold'),
  import('../src/signin-hold-view'),import('../src/signin-hold-watch'),import('../src/provider-usage-notice'),
  import('../src/provider-failures'),import('../src/session-handoff'),import('../src/inbox-queue'),
  import('../src/provider-activation'),import('../src/provider-accounts'),import('../src/provider-exhaustion-recovery')]);
const {db,getSessionById,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput,retryRunningTurnAfterProviderFailure}=state;

const OWNER='signin-fixture';
const owner=new SessionOwner({available:()=>true,wake:()=>{},stop:async()=>false,steer:()=>false},scratch);
const now=new Date().toISOString(),reset=new Date(Date.now()+3*86_400_000).toISOString();
const reading=(provider:string,list:{label:string;signedOut?:boolean;current?:boolean}[])=>db.query(
  `INSERT INTO provider_account_usage(provider,observed_at,usage_json) VALUES(?,?,?)
   ON CONFLICT(provider) DO UPDATE SET usage_json=excluded.usage_json`).run(provider,now,JSON.stringify({observedAt:now,problem:null,
  accounts:list.map(account=>({plan:'Max',problem:null,current:false,readAt:now,windows:[{name:'Weekly',usedPercent:10,resetsAt:reset,durationMinutes:10_080}],...account}))}));
accounts.setRunnerAccountInUse('codex',{id:'codex',label:'codex@example.test'});
reading('codex',[{label:'codex@example.test',current:true}]);
reading('claude-code',[{label:'one@example.test',signedOut:true},{label:'two@example.test',signedOut:true}]);

let number=0;
function queued(sessionId:number,origin:'human'|'agent'|'service'='human',payload:Record<string,unknown>={}){
  const id=`signin-input-${++number}`;
  const input=inputs.retainSessionInput({id,sessionId,scope:'fixture',actionId:id,kind:'input',origin,payload:{text:`Message ${number}`,...payload}}).input;
  return {inputId:id,turnId:inputs.enqueueSessionInput(input.id).turn_id!};
}
/** What the runner does for a login Claude acknowledged and then refused: Dec 2's 9:00 turns. */
function refuse(turnId:number,account:string,extra:Record<string,unknown>={}){
  const claim=claimNextQueuedTurn(OWNER)!;
  assert.equal(claim.turn_id,turnId);
  assert.equal(markTurnProviderAdmissionIntended(turnId,OWNER,claim.dispatch_attempt),true);
  acknowledgeTurnProviderInput(turnId,OWNER,claim.dispatch_attempt,[]);
  assert.equal(retryRunningTurnAfterProviderFailure({turnId,ownerInstanceId:OWNER,dispatchAttempt:claim.dispatch_attempt,
    error:'Failed to authenticate: this login reached its time limit and cannot be renewed.',authWait:true,nextAttemptMs:Date.now()}),true);
  notice.noticeAuthHold({provider:'claude-code',model:null,turnId,account,definitive:true,zeroWork:true,...extra},inputs.recordSessionEvent);
}
const events=(kind:string)=>(db.query('SELECT payload_json FROM session_owner_events WHERE kind=? ORDER BY sequence').all(kind) as {payload_json:string}[])
  .map(row=>JSON.parse(row.payload_json));
const settle=async(check:()=>boolean)=>{for(let i=0;i<200&&!check();i++)await Bun.sleep(50);assert.ok(check());};

// 2. Definitive failures are named; a passing refusal is not.
assert.equal(failures.isDefinitiveSignInFailure('Failed to authenticate: this login reached its time limit and cannot be renewed.'),true);
assert.equal(failures.isDefinitiveSignInFailure('Not logged in · Please run /login'),true);
assert.equal(failures.isDefinitiveSignInFailure('Failed to authenticate: OAuth session expired'),false);

const repair=inputs.createNativeSession('claude-code',{title:'Repair agent',summary:'Repairs',repairAgent:true,standingRole:'concierge-repair',purpose:'develop',origin:'native'});
const worker=inputs.createNativeSession('claude-code',{title:'Worker',summary:'Work',purpose:'develop',origin:'native'});
const router=inputs.createNativeSession('claude-code',{title:'Inbox',summary:'Router',inbox:true,inboxRole:'project-router',standingRole:'inbox'});

const repairWork=queued(repair.id,'service');
refuse(repairWork.turnId,'one@example.test');
const workerWork=queued(worker.id);
refuse(workerWork.turnId,'one@example.test');
const capture=queued(router.id,'human',{capture:{id:'capture-one',source:{kind:'thinkering'}}});
refuse(capture.turnId,'one@example.test');
assert.equal(events('provider_hold_observed').length,1,'one episode records one observation');
assert.equal(events('provider_outage').length,0);

// A refusal after a tool ran is no proof, so the held turn cannot be replayed on another provider.
const nothing={toolsUsed:0,observedTools:0,assistantOutput:false,artifacts:false,unsafeSteering:false,admissionIntended:true,terminalConfirmed:true};
assert.equal(hold.attemptDidNoWork(nothing),true);
assert.equal(hold.attemptDidNoWork({...nothing,toolsUsed:['Bash'].length}),false);
assert.equal(hold.attemptDidNoWork({...nothing,terminalConfirmed:false}),false);
const tooled=inputs.createNativeSession('claude-code',{title:'Tool user',summary:'Ran a tool',purpose:'develop',origin:'native'});
const tooledWork=queued(tooled.id);
refuse(tooledWork.turnId,'one@example.test',{zeroWork:hold.attemptDidNoWork({...nothing,toolsUsed:['Bash'].length})});
const tooledTurn=db.query('SELECT * FROM turns WHERE id=?').get(tooledWork.turnId) as any;
assert.equal(recovery.safeTurn(tooledTurn,inputs.getAcceptedSessionInput(tooledWork.inputId)!),false);
// Nor is a merely unacknowledged one: admission was intended and nothing proves what followed.
db.query('UPDATE turns SET provider_input_acknowledged_at=NULL WHERE id=?').run(tooledWork.turnId);
assert.equal(recovery.safeTurn(db.query('SELECT * FROM turns WHERE id=?').get(tooledWork.turnId) as any,inputs.getAcceptedSessionInput(tooledWork.inputId)!),false);
db.query("UPDATE turns SET status='cancelled' WHERE id=?").run(tooledWork.turnId);

// 3. Every held session says why without a model.
const held=(owner.view(getSessionById(worker.id)!) as any).hold;
assert.deepEqual(Object.keys(held).sort(),['account','kind','next','provider','saved','since','sinceLocal']);
assert.equal(held.account,'one@example.test');
assert.equal(held.next,'Sign in to one@example.test on This server in thnkr.ing Accounts.');
const receipt=inputHold(inputs.getAcceptedSessionInput(workerWork.inputId)!)!;
assert.equal(receipt.code,'PROVIDER_AUTH_HELD');
assert.match(receipt.message,/^Claude sign-in required since .+ for one@example\.test\. Your message is saved and starts automatically after sign-in\. Sign in to/);

// 6. A capture refused before anyone read it stays visible, awaiting routing.
const waiting=inboxQueuePage(db,router.id,null).items;
assert.equal(waiting.length,1);
assert.equal(waiting[0]!.state,'awaiting_routing');
assert.match(waiting[0]!.reason!,/Claude sign-in required/);

// 1. The repair role leaves Claude; the acknowledged, zero-work refusal is movable. The Inbox stays.
assert.deepEqual(handoff.queuedWorkMovable(repair.id),{queued:1,movable:true});
watch.signInHoldPass();
await settle(()=>!!db.query("SELECT 1 FROM session_handoffs WHERE predecessor_session_id=? AND state='proposed'").get(repair.id));
assert.equal(db.query('SELECT 1 FROM session_handoffs WHERE predecessor_session_id=?').get(router.id),null,'the Inbox is never moved');
const proposed=db.query("SELECT id,successor_session_id,inventory_digest FROM session_handoffs WHERE predecessor_session_id=?").get(repair.id) as
  {id:string;successor_session_id:number;inventory_digest:string};
assert.equal(getSessionById(proposed.successor_session_id)!.provider_id,'codex');
const brief=claimNextQueuedTurn(OWNER)!;
assert.equal(brief.session_id,proposed.successor_session_id,'held Claude work is not claimable; the Codex brief is');
const briefRun=(db.query('SELECT native_run_id FROM turns WHERE id=?').get(brief.turn_id) as {native_run_id:string|null}).native_run_id??`concierge-turn:${brief.turn_id}`;
let accepted:any=await handoff.acceptHandoff({actorSession:proposed.successor_session_id,inputId:`handoff:${proposed.id}`,runId:briefRun,handoffId:proposed.id,digest:proposed.inventory_digest});
if(!accepted.accepted)accepted=await handoff.acceptHandoff({actorSession:proposed.successor_session_id,inputId:`handoff:${proposed.id}`,runId:briefRun,handoffId:proposed.id,digest:accepted.digest});
assert.equal(accepted.accepted,true,JSON.stringify(accepted.reason));
assert.equal(inputs.sessionMetadata(getSessionById(proposed.successor_session_id)!).standingRole,'concierge-repair');
db.query("UPDATE turns SET status='done',owner_instance_id=NULL WHERE id=?").run(brief.turn_id);
db.query("UPDATE turns SET status='cancelled' WHERE session_id=? AND status='queued'").run(proposed.successor_session_id);

// 4. One notice when automatic sign-in cannot fix it, and never twice.
watch.signInHoldPass(Date.now()+6*60_000);
watch.signInHoldPass(Date.now()+7*60_000);
assert.equal(events('provider_outage').length,1);
assert.equal(events('provider_outage')[0].auth.account,'one@example.test');
assert.equal(events('provider_outage')[0].auth.heldInputs,2);

// 5. A release is not "restored"; a real turn that authenticated is.
assert.ok(releaseAuthHold('claude-code','interval')>0);
assert.equal(events('provider_outage_resolved').length,0);
watch.signInHoldPass();
assert.equal((owner.view(getSessionById(worker.id)!) as any).hold,null);
db.query('UPDATE turns SET dispatch_next_attempt_ms=0,dispatch_hold=NULL WHERE status=\'queued\'').run();
const run=claimNextQueuedTurn(OWNER)!;
hold.settleSignInSuccess({provider:'claude-code',turnId:run.turn_id,sessionId:run.session_id,account:'two@example.test',attemptStartedAtMs:0});
assert.equal(events('provider_outage_resolved').length,0,'a run that authenticated before the outage proves nothing');
hold.settleSignInSuccess({provider:'claude-code',turnId:run.turn_id,sessionId:run.session_id,account:'two@example.test',attemptStartedAtMs:Date.now()});
const resolved=events('provider_outage_resolved');
assert.equal(resolved.length,1);
assert.deepEqual([resolved[0].auth.started_inputs,resolved[0].auth.still_held_inputs],[1,1]);
db.query("UPDATE turns SET status='done',owner_instance_id=NULL WHERE status IN ('running','queued')").run();

// 7. The drill holds only the repair role and named sessions, refuses the Inbox, and restores on a real turn.
reading('claude-code',[{label:'one@example.test'}]);
assert.throws(()=>hold.startSignInDrill({actionKey:'inbox',sessionIds:[router.id],minutes:5}),/Inbox router/);
assert.throws(()=>hold.startSignInDrill({actionKey:'long',sessionIds:[],minutes:31}),/1 to 30/);
const other=inputs.createNativeSession('claude-code',{title:'Bystander',summary:'Not drilled',purpose:'develop',origin:'native'});
const drill=hold.startSignInDrill({actionKey:'drill',sessionIds:[worker.id],minutes:5});
assert.ok(hold.signInDrillFor(worker.id));
assert.equal(hold.signInDrillFor(other.id),null);
assert.equal(hold.signInDrillFor(router.id),null);
const drilled=queued(worker.id);
refuse(drilled.turnId,'',{account:null,drill:drill.id,zeroWork:true});
assert.match((owner.view(getSessionById(worker.id)!) as any).hold.next,/drill/);
watch.signInHoldPass();
assert.equal(events('provider_outage').length,2,'the drill uses the same notice');
assert.equal(db.query('SELECT 1 FROM signin_refusals').get(),null,'a drill records nothing against a real account');
hold.endSignInDrills('requested');
assert.equal((db.query('SELECT dispatch_failure_class AS failure FROM turns WHERE id=?').get(drilled.turnId) as {failure:string}).failure,'backoff');
assert.equal(events('provider_outage_resolved').length,1);
db.query('UPDATE turns SET dispatch_next_attempt_ms=0,dispatch_hold=NULL WHERE id=?').run(drilled.turnId);
const after=claimNextQueuedTurn(OWNER)!;
hold.settleSignInSuccess({provider:'claude-code',turnId:after.turn_id,sessionId:after.session_id,account:'one@example.test',attemptStartedAtMs:Date.now()});
assert.equal(events('provider_outage_resolved').length,2);
assert.equal(view.signInHoldView(db,worker.id,'claude-code',Date.now()),null);
// 8. A passing miss waits its 30 s; a withdrawn handoff never gets a second successor in that episode.
db.query("UPDATE turns SET status='done',owner_instance_id=NULL WHERE status IN ('running','queued')").run();
db.query("UPDATE signin_episodes SET resolved_at_ms=? WHERE resolved_at_ms IS NULL").run(Date.now());
hold.clearSignInRefusals();
reading('claude-code',[{label:'one@example.test',signedOut:true},{label:'two@example.test',signedOut:true}]);
const keeper=inputs.createNativeSession('claude-code',{title:'Journal keeper',summary:'Keeps the journal',standingRole:'journal-keeper',purpose:'develop',origin:'native'});
const keeperWork=queued(keeper.id,'service');
refuse(keeperWork.turnId,'one@example.test',{definitive:false});
const proposals=()=>Number((db.query('SELECT count(*) AS n FROM session_handoffs WHERE predecessor_session_id=?').get(keeper.id) as {n:number}).n);
assert.equal(hold.signInBlockFor(getSessionById(keeper.id)!)!.definitive,false);
watch.signInHoldPass();
await Bun.sleep(300);
assert.equal(proposals(),0,'a passing miss does not move a role at once');
db.query('UPDATE signin_episodes SET blocked_since_ms=? WHERE resolved_at_ms IS NULL').run(Date.now()-31_000);
watch.signInHoldPass();
await settle(()=>proposals()===1);
db.query("UPDATE session_handoffs SET state='withdrawn',withdrawn_at=CURRENT_TIMESTAMP WHERE predecessor_session_id=?").run(keeper.id);
watch.signInHoldPass();
await Bun.sleep(300);
assert.equal(proposals(),1);
console.log('sign-in hold: repair role moves to Codex, held work says why, one notice, restored only by a real turn, drill is contained');
process.exit(0);
