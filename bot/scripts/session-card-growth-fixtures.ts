#!/usr/bin/env bun
import {strict as assert} from 'node:assert';
import {Database} from 'bun:sqlite';
import {observedDatabase,observeStorageOperation,withStorageReadBudget,type StorageWork} from '../src/storage-observation';
import {PRESENTATION_READERS} from '../src/presentation-reader-contracts';
import {PreparedSessionCards,readPreparedSessionWindow,readPreparedSessionChanges} from '../src/prepared-session-cards';

/** Isolated release fixtures. No production state or provider import is permitted here. */
function fixture(count:number){
  const source=new Database(':memory:'),prepared=observedDatabase(new Database(':memory:'));
  source.exec(`CREATE TABLE sessions(id INTEGER PRIMARY KEY,provider_id TEXT,status TEXT,native_metadata_json TEXT,
    agent_session_uuid TEXT,slack_channel_id TEXT,slack_thread_ts TEXT,created_at TEXT,last_turn_at TEXT);
    CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER,status TEXT,turn_kind TEXT NOT NULL DEFAULT 'native',started_at TEXT,provider_turn_id TEXT,
      native_run_id TEXT,ended_at TEXT,agent_text TEXT,stop_requested_at TEXT,accepted_input_id TEXT,
      provider_admission_intended_at TEXT,provider_started_at TEXT,
      provider_input_acknowledged_at TEXT,provider_duration_ms INTEGER,
      saved_kind TEXT,saved_quiet_only INTEGER NOT NULL DEFAULT 0,dispatch_failure_class TEXT,dispatch_next_attempt_ms INTEGER,
      saved_at_ms INTEGER,saved_expires_at_ms INTEGER,saved_account TEXT,saved_window TEXT,
      saved_repeat_ms INTEGER,saved_sequence INTEGER,saved_daily_time TEXT,saved_time_zone TEXT,queue_priority INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE session_inputs(id TEXT PRIMARY KEY,session_id INTEGER,kind TEXT,origin TEXT,created_at TEXT,
      payload_json TEXT,receipt_json TEXT);
    CREATE TABLE global_pause_targets(turn_id INTEGER);
    CREATE TABLE session_owner_events(session_id INTEGER,kind TEXT,event_id TEXT,payload_json TEXT,created_at TEXT);
    CREATE INDEX session_inputs_session_kind ON session_inputs(session_id,kind);
    CREATE TABLE presentation_change_log(sequence INTEGER PRIMARY KEY AUTOINCREMENT,source_table TEXT,row_key TEXT,session_id INTEGER);
    CREATE INDEX presentation_changes_session ON presentation_change_log(session_id,sequence);
    CREATE TABLE session_input_author_corrections(input_id TEXT PRIMARY KEY);
    CREATE TABLE session_communication_requests(request_id TEXT PRIMARY KEY,target_session_id INTEGER,
      source_input_id TEXT,action_id TEXT,created_at_ms INTEGER,outcome TEXT);
    CREATE TABLE session_peer_deliveries(request_id TEXT PRIMARY KEY,target_session_id INTEGER,closed_at_ms INTEGER,created_at_ms INTEGER);
    CREATE INDEX session_communication_lab_target ON session_communication_requests(target_session_id,request_id);
    CREATE INDEX turns_session_latest ON turns(session_id,id DESC);
    CREATE INDEX turns_session_active ON turns(session_id,id DESC) WHERE status IN ('running','delivering');
    CREATE INDEX turns_session_queued ON turns(session_id,id DESC) WHERE status='queued';
    CREATE INDEX turns_session_started ON turns(session_id,id DESC) WHERE status<>'queued' AND started_at IS NOT NULL;
    CREATE INDEX turns_session_provider_turn ON turns(session_id,provider_turn_id) WHERE provider_turn_id IS NOT NULL;`);
  const labels=(_database:Database,row:{native_metadata_json:string|null})=>({
    title:JSON.parse(row.native_metadata_json||'{}').title,summary:'Summary',project:'thinkering'});
  let inboxAttention:boolean|null=null;
  const cards=new PreparedSessionCards(source,prepared,labels,row=>row.id===count?inboxAttention:null);
  cards.beginRebuild(1);
  const insert=source.query('INSERT INTO sessions(id,provider_id,status,native_metadata_json,created_at,last_turn_at) VALUES(?,?,?,?,?,?)');
  for(let id=1;id<=count;id++)insert.run(id,'claude-code','idle',JSON.stringify({title:id===1?'界'.repeat(2000):`Session ${id}`,inbox:id===count}),
    '2026-10-08T00:00:00Z',new Date(Date.UTC(2026,9,8,0,0,0)+id*1000).toISOString());
  const insertTurn=source.query('INSERT INTO turns(id,session_id,status,started_at) VALUES(?,?,?,?)');
  for(let id=1;id<=count*10;id++)insertTurn.run(id,1,id%7===0?'queued':'done','2026-10-08T00:00:00Z');
  for(const sql of [
    "SELECT id FROM turns WHERE session_id=1 ORDER BY id DESC LIMIT 1",
    "SELECT id FROM turns WHERE session_id=1 AND status IN ('running','delivering') ORDER BY id DESC LIMIT 1",
    "SELECT COUNT(*) FROM turns WHERE session_id=1 AND status='queued'",
    "SELECT started_at FROM turns WHERE session_id=1 AND status<>'queued' AND started_at IS NOT NULL ORDER BY id DESC LIMIT 1"
  ]){
    const plans=source.query('EXPLAIN QUERY PLAN '+sql).all() as {detail:string}[];
    assert.ok(plans.some(plan=>/\bSEARCH turns\b/.test(plan.detail)),JSON.stringify(plans));
    assert.ok(plans.every(plan=>!/\bSCAN turns\b/.test(plan.detail)),JSON.stringify(plans));
  }
  let after=0;
  while(true){const page=cards.rebuildPage(1,after,50);after=page.lastId;if(!page.hasMore)break;}
  cards.activate(1,0);
  // Check the presentation access paths too: LIMIT alone does not bound a scan.
  for(const attention of [false,true]){
    const plans=prepared.query(`EXPLAIN QUERY PLAN SELECT session_id,sort_ms,card_json,revision
      FROM presentation_session_cards WHERE generation=1 AND space='everyday'
      ${attention?'AND needs_attention=1':''} AND (sort_ms,session_id)<(1780000000000,500)
      ORDER BY sort_ms DESC,session_id DESC LIMIT 21`).all() as {detail:string}[];
    assert.ok(plans.some(plan=>plan.detail.includes(attention?'presentation_session_attention_window':'presentation_session_window')),
      JSON.stringify(plans));
    assert.ok(plans.every(plan=>!/SCAN |TEMP B-TREE/.test(plan.detail)),JSON.stringify(plans));
  }
  for(const side of ['before','after']){
    const plans=prepared.query(`EXPLAIN QUERY PLAN SELECT change_id,session_id,before_json,after_json,before_revision,source_sequence
      FROM presentation_session_changes INDEXED BY presentation_session_changes_${side}_space WHERE generation=1 AND ${side}_space='everyday' AND change_id>500 AND change_id<=1000
      ORDER BY change_id LIMIT 21`).all() as {detail:string}[];
    assert.ok(plans.some(plan=>plan.detail.includes(`presentation_session_changes_${side}_space`)),JSON.stringify(plans));
    assert.ok(plans.every(plan=>!/SCAN |TEMP B-TREE/.test(plan.detail)),JSON.stringify(plans));
  }
  return {source,prepared,cards,getAttention:()=>inboxAttention,setAttention:(value:boolean)=>{inboxAttention=value;}};
}

function bounded<T>(name: 'sessionWindow'|'sessionChanges', read:()=>T):T {
  const contract=PRESENTATION_READERS[name];
  let work:StorageWork|undefined;
  const result=observeStorageOperation(name,()=>withStorageReadBudget({maxCalls:128,maxRows:contract.maxRows*4+20,
    maxResultBytes:contract.maxResponseBytes*2},read),value=>{work=value;});
  assert.ok(work&&work.db_calls>0, 'Growth fixture must observe real storage work');
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=contract.maxResponseBytes);
  return result;
}
const window=(database:Database,options:Parameters<typeof readPreparedSessionWindow>[1])=>bounded('sessionWindow',()=>readPreparedSessionWindow(database,options));
const changes=(database:Database,...args:Parameters<typeof readPreparedSessionChanges> extends [Database,...infer A]?A:never)=>bounded('sessionChanges',()=>readPreparedSessionChanges(database,...args));

async function windowGrowth(){
  for(const count of [100,1000]){
    const {source,prepared,cards}=fixture(count);
    try {
      const first=window(prepared,{space:'everyday',limit:20,canonicalHead:0});
      assert.equal(first.cards.length,20);
      assert.ok(Buffer.byteLength(JSON.stringify(first))<96*1024);
      assert.ok(first.nextCursor);
      source.query('UPDATE sessions SET native_metadata_json=? WHERE id=?').run(JSON.stringify({title:'Moved after opening'}),count-30);
      cards.apply(1,[{sequence:1,source_table:'sessions',row_key:String(count-30),session_id:count-30}]);
      cards.checkpoint(1,1);
      const second=window(prepared,{space:'everyday',cursor:first.nextCursor,limit:20,canonicalHead:1});
      assert.equal(second.cards.length,20,'concurrent change must not starve the older page');
      assert.ok(second.cards.every(card=>!first.cards.some(previous=>previous.id===card.id)));
      const delta=changes(prepared,first.asOf,'everyday',1);
      assert.equal(delta.changes.length,1,'moved card must be in the revision feed');
      assert.equal(delta.changes[0]?.after?.title,'Moved after opening');
      source.query('UPDATE sessions SET native_metadata_json=? WHERE id=?').run(JSON.stringify({title:'Workflow conversation',workflowId:'paper-writing'}),count-2);
      cards.apply(1,[{sequence:2,source_table:'sessions',row_key:String(count-2),session_id:count-2}]);cards.checkpoint(1,2);
      const workflow=readPreparedSessionWindow(prepared,{space:'everyday',workflowId:'paper-writing',limit:20,canonicalHead:2});
      assert.deepEqual(workflow.cards.map(card=>card.id),[`concierge:${count-2}`]);
      const plan=prepared.query("EXPLAIN QUERY PLAN SELECT session_id FROM presentation_session_cards WHERE generation=? AND space=? AND json_extract(card_json,'$.workflowId')=? AND sort_ms<? ORDER BY sort_ms DESC,session_id DESC LIMIT ?")
        .all(1,'everyday','paper-writing',Number.MAX_SAFE_INTEGER,21) as {detail:string}[];
      assert.ok(plan.some(row=>row.detail.includes('presentation_session_workflow_window')),JSON.stringify(plan));
    } finally {source.close();prepared.close();}
  }
}

async function changesGrowth(){
  for(const count of [100,1000]){
    const {source,prepared,cards,setAttention}=fixture(count);
    try {
      const before=window(prepared,{space:'everyday',needsAttention:true,canonicalHead:0});
      assert.equal(before.coverage.code,'attention_catching_up');
      assert.equal(before.cards.length,0);
      setAttention(true);
      cards.apply(1,[{sequence:1,source_table:'inbox_questions',session_id:count}], [count]);
      cards.checkpoint(1,1);
      const delta=changes(prepared,before.asOf,'everyday',1);
      assert.equal(delta.changes.length,1);
      assert.equal(delta.changes[0]?.before?.needsAttention,null);
      assert.equal(delta.changes[0]?.after?.needsAttention,true);
      assert.ok(Buffer.byteLength(JSON.stringify(delta))<96*1024);
      const after=window(prepared,{space:'everyday',needsAttention:true,canonicalHead:1});
      assert.equal(after.cards[0]?.id,`concierge:${count}`);
      assert.equal(after.coverage.complete,true);
      const labBefore=window(prepared,{space:'lab',canonicalHead:1});
      source.query('UPDATE sessions SET native_metadata_json=? WHERE id=?')
        .run(JSON.stringify({title:'Moved into lab',cwd:'/root/workspace/agent-ecology'}),count-1);
      cards.apply(1,[{sequence:2,source_table:'sessions',row_key:String(count-1),session_id:count-1}]);
      cards.checkpoint(1,2);
      const everydayChange=changes(prepared,after.asOf,'everyday',2);
      const labChange=changes(prepared,labBefore.asOf,'lab',2);
      assert.equal(everydayChange.changes.length,1);
      assert.equal(everydayChange.changes[0]?.after?.space,'lab');
      assert.equal(labChange.changes.length,1);
      assert.equal(labChange.changes[0]?.before?.space,'everyday');
      const wrongSpace=changes(prepared,after.asOf,'lab',2);
      assert.equal(wrongSpace.coverage.code,'reset');
    } finally {source.close();prepared.close();}
  }
}

function visibleCardFacts(){
 const {source,prepared,cards}=fixture(100);
 try{
  source.query('UPDATE sessions SET native_metadata_json=? WHERE id=1').run(JSON.stringify({title:'Visible facts',
    claudeAccount:'personal',interactionPolicy:'consultation-only',canvasObservation:true,canvasBoardId:'board-visible',turnOutcome:{outcome:'needs_you',question:'界'.repeat(1000),
      inputId:'input-1',at:'2026-10-08T00:00:00Z'}}));
  source.query("UPDATE turns SET status='running' WHERE id=1").run();
  source.query("UPDATE turns SET saved_kind='scheduled',dispatch_next_attempt_ms=? WHERE id=7").run(Date.UTC(2026,9,9));
  cards.apply(1,[{sequence:1,source_table:'sessions',row_key:'1',session_id:1}]);cards.checkpoint(1,1);
  const read=()=>JSON.parse((prepared.query('SELECT card_json FROM presentation_session_cards WHERE generation=1 AND session_id=1')
    .get() as {card_json:string}).card_json);
  const card=read();
  // The card carries the same presence the owner's full view does (session-presence.ts).
  assert.deepEqual(card.timing,{startedAt:'2026-10-08T00:00:00.000Z',endedAt:null,workStartedAt:null,running:true,workMs:null});
  assert.equal(card.execution,'running');assert.equal(typeof card.presenceRevision,'number');assert.ok('agentName' in card);
  assert.equal(card.account,'personal');assert.equal(card.interactionPolicy,'consultation-only');
  assert.deepEqual(card.canvasObservation,{boardId:'board-visible'});
  assert.equal(card.turnOutcome.questionTruncated,true);assert.ok(Buffer.byteLength(card.turnOutcome.question)<=512);
  assert.equal(card.savedWork.turnId,7,'the card must carry the exact control identity beyond the first saved-work page');
  assert.equal(card.savedWork.kind,'scheduled');assert.equal(card.savedWork.status,'queued');
  assert.equal(card.savedWork.startsAt,'2026-10-09T00:00:00.000Z');
  source.query("UPDATE turns SET dispatch_failure_class='backoff' WHERE id=7").run();
  cards.apply(1,[{sequence:2,source_table:'turns',row_key:'7',session_id:1}]);
  assert.equal(read().savedWork.startsAt,null,'provider retry timing must not be advertised as a chosen start time');
  source.query("UPDATE turns SET status='done' WHERE id=7").run();
  cards.apply(1,[{sequence:3,source_table:'turns',row_key:'7',session_id:1}]);
  assert.equal(read().savedWork,null,'finished saved work must not hide current running work');
 }finally{source.close();prepared.close();}
}

export const sessionCardGrowthFixtures={
  'sessions-window-growth':async()=>{visibleCardFacts();await windowGrowth();},
  'sessions-changes-growth':changesGrowth
} as const;
export const READ_GROWTH_FIXTURES=sessionCardGrowthFixtures;

if(import.meta.main){
  for(const [name,check] of Object.entries(sessionCardGrowthFixtures)){await check();console.log(`${name}: passed`);}
}
