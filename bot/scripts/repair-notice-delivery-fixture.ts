import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const scratch=realpathSync(mkdtempSync(join(tmpdir(),'concierge-repair-notice-delivery-')));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_STATE_DB=join(scratch,'state.db');
process.env.CONCIERGE_WORKSPACE_ROOT=scratch;
const {db}=await import('../src/state');
const {SessionOwner}=await import('../src/session-owner');
const {createNativeSession,getAcceptedSessionInput,updateSessionMetadata}=await import('../src/session-inputs');
const {markRepairNoticesDelivered,pendingRepairNotices,recordRepairNotice}=await import('../src/repair-notices');
const project=join(scratch,'agents','concierge-repair');

try {
  mkdirSync(join(project,'.git'),{recursive:true});
  writeFileSync(join(project,'AGENTS.md'),'Fixture project');
  const repair=createNativeSession('claude-code',{cwd:project,summary:'Repair fixture',standingRole:'concierge-repair',repairAgent:true});
  const pendingAtWake:number[]=[];
  const owner=new SessionOwner({available:()=>true,stop:async()=>false,steer:()=>false,wake:()=>{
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

  updateSessionMetadata(repair.id,{suspended:true});
  assert.equal(await owner.deliverRepairNotices(),0);
  assert.equal(pendingRepairNotices(db).length,2);
  updateSessionMetadata(repair.id,{suspended:false});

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
  assert.ok(id?.startsWith('repair-notice-v2:'));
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
  console.log('Repair notice fixture: legacy receipt preserved, failed batch rolled back, exact backlog queued once.');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
