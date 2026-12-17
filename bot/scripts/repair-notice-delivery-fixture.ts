import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const scratch=realpathSync(mkdtempSync(join(tmpdir(),'concierge-repair-notice-delivery-')));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_STATE_DB=join(scratch,'state.db');
process.env.CONCIERGE_WORKSPACE_ROOT=scratch;
const {db}=await import('../src/state');
const {repairNoticeRetrySql,SessionOwner}=await import('../src/session-owner');
const {attachSessionSteering,createNativeSession,getAcceptedSessionInput,updateSessionMetadata}=await import('../src/session-inputs');
const {markRepairNoticesDelivered,pendingRepairNotices,recordRepairNotice}=await import('../src/repair-notices');
const {PeerClient,SessionPeers}=await import('../src/session-peers');
const {SIGNIN_WORKER,needClaudeSignInRenewal,unsentSignInRenewals}=await import('../src/signin-renewal');
const project=join(scratch,'agents','concierge-repair');

try {
  mkdirSync(join(project,'.git'),{recursive:true});
  writeFileSync(join(project,'AGENTS.md'),'Fixture project');
  const repair=createNativeSession('claude-code',{cwd:project,summary:'Repair fixture',standingRole:'concierge-repair',repairAgent:true});
  const pendingAtWake:number[]=[];
  let liveRepairTurn:number|null=null;
  const owner=new SessionOwner({available:()=>true,stop:async()=>false,steer:input=>{
    if(liveRepairTurn===null||input.session_id!==repair.id)return false;
    return attachSessionSteering(input.id,liveRepairTurn).steering_id!==null;
  },wake:()=>{
    pendingAtWake.push(pendingRepairNotices(db).length);
  }},scratch);

  const prefix='long-notice:'.padEnd(300,'x');
  const first=prefix+':first';
  const second=prefix+':second';
  const wifi='mac-wifi-stall:fixture';
  const record=(key:string,text:string)=>recordRepairNotice(db,{key,kind:'fixture',text});
  const receipt=(key:string)=>db.query('SELECT delivered_input_id FROM repair_notices WHERE key=?')
    .get(key) as {delivered_input_id:string|null};

  // Seed the accepted input and receipt written by the earlier version.
  record(first,'Previously delivered fault');
  const legacyId=`repair-notice:${first}`.slice(0,200);
  assert.equal(`repair-notice:${second}`.slice(0,200),legacyId);
  owner.admit({sessionId:repair.id,inputId:legacyId,origin:'service',sourceInputId:legacyId,sourceRunId:legacyId,
    requestId:legacyId,text:'Previously delivered fault'});
  markRepairNoticesDelivered(db,[first],legacyId);
  const original=getAcceptedSessionInput(legacyId);
  pendingAtWake.length=0;
  record(second,'Backlogged fault sharing the legacy prefix');
  record(wifi,'Wi-Fi stall evidence');

  db.exec(`CREATE TEMP TRIGGER fixture_refuse_notice_receipt BEFORE UPDATE OF delivered_input_id ON repair_notices
    WHEN NEW.key = 'mac-wifi-stall:fixture' BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END`);
  await assert.rejects(owner.deliverRepairNotices(),/fixture receipt failure/);
  assert.equal(receipt(second).delivered_input_id,null);
  assert.equal(receipt(wifi).delivered_input_id,null);
  assert.equal((db.query('SELECT count(*) AS count FROM session_inputs').get() as {count:number}).count,1);
  assert.equal((db.query('SELECT count(*) AS count FROM turns').get() as {count:number}).count,1);
  assert.equal(pendingAtWake.length,0);
  db.exec('DROP TRIGGER fixture_refuse_notice_receipt');

  assert.equal(await owner.deliverRepairNotices(),2);
  const id=receipt(wifi).delivered_input_id;
  assert.ok(id?.startsWith('repair-notice:v2:'));
  assert.equal(receipt(second).delivered_input_id,id);
  assert.equal(receipt(first).delivered_input_id,legacyId);
  assert.deepEqual(getAcceptedSessionInput(legacyId),original);
  const admitted=getAcceptedSessionInput(id!)!;
  assert.equal(admitted.session_id,repair.id);
  assert.equal(admitted.origin,'service');
  const queued=db.query('SELECT accepted_input_id,status,user_text FROM turns WHERE id=?')
    .get(admitted.turn_id) as {accepted_input_id:string;status:string;user_text:string};
  assert.equal(queued.accepted_input_id,id);
  assert.equal(queued.status,'queued');
  assert.match(queued.user_text,/Backlogged fault sharing the legacy prefix/);
  assert.match(queued.user_text,/Wi-Fi stall evidence/);
  assert.doesNotMatch(queued.user_text,/Previously delivered fault/);
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.deepEqual(pendingAtWake,[0],'wake follows the committed notice receipts');

  // A paused repair session can retain the health batch while the separate Mac
  // browser worker still receives the renewal request.
  db.query("UPDATE sqlite_sequence SET seq=99 WHERE name='sessions'").run();
  const browser=createNativeSession('codex',{cwd:project,summary:'Browser renewal fixture'});
  assert.equal(browser.id,100);
  const receiver=new SessionPeers({self:'mac',owner,clients:new Map([
    ['cloud',new PeerClient('cloud','http://127.0.0.1:1','fixture-token')],
  ]),isOwnerAlive:()=>true,onError:error=>{throw error;}});
  const localRenewals:string[]=[];
  let communicationAccepting=true;
  // Like the real entrance: refused while communication is stopped, otherwise one request row per action.
  Object.assign(owner,{communication:{
    peersOrNull:()=>receiver,
    externalAsk(request:{name:string;address:string;action_id:string;text:string}){
      if(!communicationAccepting)throw new Error('Session communication is not accepting requests.');
      db.query(`INSERT OR IGNORE INTO session_external_requests(request_id,agent_name,action_id,target_session_id,target_input_id,requested_effect,text,payload_hash,created_at_ms)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(),request.name,request.action_id,browser.id,`request:${randomUUID()}`,'work',request.text,'fixture',Date.now());
      localRenewals.push(request.address);
    },
  }});
  updateSessionMetadata(repair.id,{suspended:true});
  record('a-later-fault','Another health notice');
  const renewalKey='claude-signin:fixture@example.test:123';
  recordRepairNotice(db,{key:renewalKey,kind:'claude_signin_expired',text:'Fixture renewal notice'});
  assert.equal(await owner.deliverRepairNotices(),2);
  const pausedId=receipt('a-later-fault').delivered_input_id!;
  assert.equal(receipt(renewalKey).delivered_input_id,pausedId);
  assert.equal(getAcceptedSessionInput(pausedId)?.turn_id,null);
  assert.deepEqual(localRenewals,[SIGNIN_WORKER.address]);
  const renewalRequest=db.query("SELECT text FROM session_external_requests WHERE agent_name='signin-renewal'").get() as {text:string};
  assert.match(renewalRequest.text,/Before creating a sign-in or opening a tab, use Codex Computer Use to list browser connections/);
  assert.match(renewalRequest.text,/The tool guard decides whether this request has access/);
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.equal(getAcceptedSessionInput(pausedId)?.turn_id,null);

  // A subsequent pass sees only the earlier accepted input and can use normal
  // live steering if the repair agent is now working.
  updateSessionMetadata(repair.id,{suspended:false});
  liveRepairTurn=original!.turn_id!;
  db.query("UPDATE turns SET status='running' WHERE id=?").run(liveRepairTurn);
  assert.equal(await owner.deliverRepairNotices(),0);
  const recovered=getAcceptedSessionInput(pausedId)!;
  assert.equal(recovered.turn_id,liveRepairTurn);
  assert.ok(recovered.steering_id);
  record('fault-during-run','Health notice while busy');
  assert.equal(await owner.deliverRepairNotices(),1);
  assert.equal(getAcceptedSessionInput(receipt('fault-during-run').delivered_input_id!)?.turn_id,liveRepairTurn);
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.deepEqual(localRenewals,[SIGNIN_WORKER.address]);

  // A failure inserting the repair turn happens after receipt custody. Its
  // separate renewal still goes out, and retrying dispatch keeps the same input.
  liveRepairTurn=null;
  const blockedRenewal='claude-signin:second@example.test:456';
  recordRepairNotice(db,{key:blockedRenewal,kind:'claude_signin_expired',text:'Renewal during a queue failure'});
  db.exec(`CREATE TEMP TRIGGER fixture_refuse_repair_turn BEFORE INSERT ON turns
    WHEN NEW.session_id = ${repair.id} BEGIN SELECT RAISE(ABORT,'fixture turn failure'); END`);
  await assert.rejects(owner.deliverRepairNotices(),/fixture turn failure/);
  assert.deepEqual(localRenewals,[SIGNIN_WORKER.address,SIGNIN_WORKER.address]);
  const blockedId=receipt(blockedRenewal).delivered_input_id!;
  assert.equal(getAcceptedSessionInput(blockedId)?.turn_id,null);
  db.exec('DROP TRIGGER fixture_refuse_repair_turn');
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.equal(receipt(blockedRenewal).delivered_input_id,blockedId);
  assert.ok(getAcceptedSessionInput(blockedId)?.turn_id);
  assert.deepEqual(localRenewals,[SIGNIN_WORKER.address,SIGNIN_WORKER.address]);

  // Mac startup, 2026-12-11: the first pass admits a renewal before session
  // communication accepts requests. It is kept and sent exactly once later.
  communicationAccepting=false;
  const startupRenewal='claude-signin:startup@example.test:789';
  recordRepairNotice(db,{key:startupRenewal,kind:'claude_signin_expired',text:'Renewal queued before startup'});
  assert.equal(await owner.deliverRepairNotices(),1);
  assert.ok(receipt(startupRenewal).delivered_input_id);
  assert.equal(localRenewals.length,2);
  assert.deepEqual(unsentSignInRenewals().map(notice=>notice.key),[startupRenewal]);
  assert.equal(needClaudeSignInRenewal('startup@example.test','fixture'),false,'the unsent renewal still holds its episode');
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.equal(localRenewals.length,2);
  communicationAccepting=true;
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.equal(localRenewals.length,3);
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.equal(localRenewals.length,3);
  assert.deepEqual(unsentSignInRenewals(),[]);

  // An unsent renewal older than its episode is not revived; a sign-in that
  // still fails raises a fresh notice instead.
  communicationAccepting=false;
  const staleRenewal='claude-signin:stale@example.test:1';
  recordRepairNotice(db,{key:staleRenewal,kind:'claude_signin_expired',text:'Renewal from long ago'});
  assert.equal(await owner.deliverRepairNotices(),1);
  db.query('UPDATE repair_notices SET created_at_ms=? WHERE key=?').run(Date.now()-31*60_000,staleRenewal);
  communicationAccepting=true;
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.equal(localRenewals.length,3);

  // A mixed batch takes its ID from the non-renewal notice and remains valid
  // provenance at the actual Mac peer entrance for its renewal request.
  const incoming={requestId:randomUUID(),origin:{peer:'cloud',sessionId:'concierge:1',inputId:pausedId,runId:'fixture-run'},
    address:SIGNIN_WORKER.address,requestedEffect:'work',text:'Renew fixture sign-in.',
    machineNeed:{kind:'provider-renewal',why:'Fixture renewal'}};
  const received=await receiver.accept(incoming);
  assert.equal(received.sessionId,`concierge:${browser.id}`);
  assert.equal(JSON.parse(getAcceptedSessionInput(received.operationId)!.payload_json).machineNeed.kind,'provider-renewal');

  // Use action IDs that sort differently from insertion order in the scope index.
  const insertInput=db.query(`INSERT INTO session_inputs
    (id,session_id,scope,action_id,kind,origin,payload_json,turn_id,steering_id)
    VALUES (?,?,?,?,'input','service','{}',?,?)`);
  const noticeScope='service:repair-notice';
  insertInput.run('fixture-first',repair.id,noticeScope,'z-first',null,null);
  insertInput.run('fixture-unrelated',repair.id,'service:unrelated','a-unrelated',null,null);
  insertInput.run('fixture-enqueued',repair.id,noticeScope,'b-enqueued',original!.turn_id,null);
  insertInput.run('fixture-steered',repair.id,noticeScope,'c-steered',null,recovered.steering_id);
  insertInput.run('fixture-linked',repair.id,noticeScope,'d-linked',null,null);
  db.query('UPDATE turns SET accepted_input_id=? WHERE id=?').run('fixture-linked',original!.turn_id);
  insertInput.run('fixture-second',repair.id,noticeScope,'a-second',null,null);

  const plan=db.query('EXPLAIN QUERY PLAN '+repairNoticeRetrySql).all() as {detail:string}[];
  assert.ok(plan.some(({detail})=>/^SEARCH session_inputs USING INDEX .* \(scope=\?\)$/.test(detail)),
    `Retry must seek by repair notice scope: ${JSON.stringify(plan)}`);
  const selected=db.query(repairNoticeRetrySql).all() as {id:string}[];
  assert.deepEqual(selected.map(({id})=>id),['fixture-first','fixture-second']);
  console.log('Repair notice fixture: scope lookup, retry order, rollback, exact retry, Pause, live steering, startup renewal retry and both renewal entrances passed.');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
