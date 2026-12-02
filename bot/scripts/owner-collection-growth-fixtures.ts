#!/usr/bin/env bun
import {strict as assert} from 'node:assert';
import {Database} from 'bun:sqlite';
import {savedMessagePage,savedWorkListPage} from '../src/owner-collection-pages';
import {inboxQueuePage} from '../src/inbox-queue';
import {SIGNIN_HOLD_SCHEMA} from '../src/signin-hold-view';
import {inboxCapturesPage} from '../src/inbox-captures-page';
import {observedDatabase,observeStorageOperation,withStorageReadBudget,type StorageWork} from '../src/storage-observation';
import {PRESENTATION_READERS} from '../src/presentation-reader-contracts';
import {standingAgentView} from '../src/standing-agent-view';

function source(count:number,migrated=true){
 const db=observedDatabase(new Database(':memory:'));
 if(migrated)db.exec(SIGNIN_HOLD_SCHEMA);
 db.exec(`CREATE TABLE session_saved_messages(session_id INTEGER,message_id TEXT,excerpt TEXT,created_at TEXT,PRIMARY KEY(session_id,message_id));
  CREATE TABLE session_followed_messages(session_id INTEGER,message_id TEXT,excerpt TEXT,created_at TEXT,PRIMARY KEY(session_id,message_id));
  CREATE TABLE sessions(id INTEGER PRIMARY KEY,binding_generation INTEGER,provider_id TEXT,native_metadata_json TEXT,
    slack_channel_id TEXT,slack_thread_ts TEXT);
  CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER,saved_kind TEXT,saved_quiet_only INTEGER NOT NULL DEFAULT 0,status TEXT,
    turn_kind TEXT,owner_instance_id TEXT,provider_admission_intended_at TEXT,provider_started_at TEXT,
    provider_turn_id TEXT,provider_input_acknowledged_at TEXT,stop_requested_at TEXT,native_run_id TEXT,
    accepted_input_id TEXT,queue_priority INTEGER NOT NULL DEFAULT 0,saved_at_ms INTEGER NOT NULL DEFAULT 1,
    saved_expires_at_ms INTEGER,saved_account TEXT,saved_window TEXT,saved_repeat_ms INTEGER,saved_sequence INTEGER,
    saved_daily_time TEXT,saved_time_zone TEXT,
    dispatch_failure_class TEXT,dispatch_next_attempt_ms INTEGER,dispatch_attempt INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE session_communication_requests(request_id TEXT PRIMARY KEY,thread_root_input_id TEXT);
  CREATE TABLE inbox_topic_roots(root_input_id TEXT PRIMARY KEY,topic_id TEXT);
  CREATE TABLE session_inputs(id TEXT PRIMARY KEY,origin TEXT,kind TEXT,steering_id INTEGER,receipt_json TEXT,payload_json TEXT,created_at TEXT);
  CREATE INDEX saved_message_page ON session_saved_messages(created_at DESC,session_id DESC,message_id DESC);
  CREATE INDEX followed_message_page ON session_followed_messages(created_at DESC,session_id DESC,message_id DESC);
  CREATE INDEX saved_work_page ON turns(id DESC) WHERE saved_kind IS NOT NULL AND status='queued';
  CREATE INDEX turns_session_queue_priority ON turns(session_id,queue_priority DESC,id) WHERE status='queued';`);
 const saved=db.query('INSERT INTO session_saved_messages VALUES(?,?,?,?)');
 const followed=db.query('INSERT INTO session_followed_messages VALUES(?,?,?,?)');
 const turn=db.query('INSERT INTO turns(id,session_id,saved_kind,status) VALUES(?,?,?,?)');
 const session=db.query("INSERT INTO sessions VALUES(?,1,'codex',?,NULL,NULL)");
 const inboxTurn=db.query("INSERT INTO turns(id,session_id,saved_kind,status,turn_kind,accepted_input_id,queue_priority) VALUES(?,1,NULL,'queued','native',?,?)");
 const inboxInput=db.query("INSERT INTO session_inputs VALUES(?,'human','input',NULL,NULL,?,'2026-10-10')");
 for(let k=0;k<7;k++)db.query('INSERT INTO inbox_topic_roots VALUES(?,?)').run(`root-${k}`,`topic:${k}`);
 for(let id=1;id<=23;id++)session.run(id,JSON.stringify({title:`Session ${id}`}));
 for(let id=1;id<=count;id++){
  const at=new Date(Date.UTC(2026,9,8)+Math.floor(id/3)*1000).toISOString();
  saved.run(id%23+1,`saved-${id}`,'A saved message',at);
  followed.run(id%23+1,`followed-${id}`,'A followed thread',at);
  turn.run(id,id%23+1,id%2===0?'banked':null,id%2===0?'queued':'done');
  if(id%2===0){db.query('UPDATE turns SET accepted_input_id=? WHERE id=?').run(`request:r${id}`,id);db.query('INSERT INTO session_communication_requests VALUES(?,?)').run(`r${id}`,`root-${id%7}`);}
  const name=`capture:${id}`;
  inboxTurn.run(count+id,name,id%13===0?1:0);
  inboxInput.run(name,JSON.stringify({text:`Capture ${id}`,capture:{id:String(id)}}));
 }
 return db;
}
function bounded<T>(name:'savedMessages'|'savedWork'|'inboxQueue',read:()=>T,maxCalls=128){
 const contract=PRESENTATION_READERS[name];let work:StorageWork|undefined;
 const page=observeStorageOperation(name,()=>withStorageReadBudget({maxCalls:128,maxRows:contract.maxStorageRows,
  maxResultBytes:contract.maxResponseBytes*2},read),value=>{work=value;});
 assert.ok(work&&work.db_calls>0);
 assert.ok(work.db_calls<=maxCalls,`${name} used ${work.db_calls} database calls`);
 assert.ok(Buffer.byteLength(JSON.stringify(page))<contract.maxResponseBytes);
 return page;
}
function checkPlan(db:Database,sql:string,index:string){
 const plan=db.query('EXPLAIN QUERY PLAN '+sql).all() as {detail:string}[];
 assert.ok(plan.some(row=>row.detail.includes(index)),JSON.stringify(plan));
 assert.ok(plan.every(row=>!/TEMP B-TREE|SCAN session_saved_messages|SCAN session_followed_messages|SCAN turns/.test(row.detail)),JSON.stringify(plan));
}
async function savedMessagesGrowth(){
 for(const count of [100,1000,10_000]){const db=source(count);try{
  for(const kind of ['messages','followed'] as const){
   const table=kind==='messages'?'session_saved_messages':'session_followed_messages';
   const index=kind==='messages'?'saved_message_page':'followed_message_page';
   checkPlan(db,`SELECT session_id,message_id,excerpt,created_at FROM ${table} WHERE (created_at,session_id,message_id)<('2026-10-08T00:10:00.000Z',10,'saved-10') ORDER BY created_at DESC,session_id DESC,message_id DESC LIMIT 11`,index);
   const first=bounded('savedMessages',()=>savedMessagePage(db,kind));
   assert.equal(first.items.length,10);assert.ok(first.nextCursor);
   const second=bounded('savedMessages',()=>savedMessagePage(db,kind,first.nextCursor));
   assert.equal(second.items.length,10);assert.ok(second.items.every(row=>!first.items.some(prior=>prior.message_id===row.message_id)));
  }
 }finally{db.close();}}
}
async function savedWorkGrowth(){
 for(const count of [100,1000,10_000]){const db=source(count);try{
  checkPlan(db,"SELECT * FROM turns WHERE saved_kind IS NOT NULL AND status='queued' AND id<500 ORDER BY id DESC LIMIT 11",'saved_work_page');
  const first=bounded('savedWork',()=>savedWorkListPage(db),32);
  assert.equal(first.items.length,10);assert.ok(first.nextCursor);
  assert.equal(new Set(first.items.map(row=>row.session.id)).size,10);
  assert.ok(first.items.every(row=>row.savedWork.thread?.topicId?.startsWith('topic:')),'every banked item shows its thread');
  assert.equal(first.items[0]?.session.title,`Session ${count%23+1}`);
  const second=bounded('savedWork',()=>savedWorkListPage(db,first.nextCursor),32);
  assert.equal(second.items.length,10);assert.ok(second.items.every(row=>!first.items.some(prior=>prior.turnId===row.turnId)));
 }finally{db.close();}}
}
async function inboxQueueGrowth(){
 for(const count of [100,1000,10_000]){
  // The smallest size runs on a ledger without the sign-in tables: a reader can meet it before the owner migrates it.
  const db=source(count,count!==100);
  try{
   const plan=db.query(`EXPLAIN QUERY PLAN SELECT turn.id FROM turns turn JOIN session_inputs input ON input.id=turn.accepted_input_id
     WHERE turn.session_id=1 AND turn.status='queued' ORDER BY turn.queue_priority DESC,turn.id LIMIT 51`).all() as {detail:string}[];
   assert.ok(plan.some(row=>row.detail.includes('turns_session_queue_priority')),JSON.stringify(plan));
   assert.ok(plan.every(row=>!row.detail.includes('TEMP B-TREE')),JSON.stringify(plan));
   const first=bounded('inboxQueue',()=>inboxQueuePage(db,1,null,50));
   assert.equal(first.items.length,50);assert.ok(first.nextCursor);
   const second=bounded('inboxQueue',()=>inboxQueuePage(db,1,first.nextCursor,50));
   assert.equal(second.items[0]?.position,51);
   assert.ok(second.items.every(row=>!first.items.some(prior=>prior.inputId===row.inputId)));
  }finally{db.close();}
 }
}
async function inboxCapturesGrowth(){
 for(const count of [100,10_000]){
  const database=observedDatabase(new Database(':memory:'));
  try{
   database.exec(`CREATE TABLE sessions(id INTEGER PRIMARY KEY);
     CREATE TABLE session_inputs(id TEXT PRIMARY KEY,session_id INTEGER,action_id TEXT,kind TEXT,payload_json TEXT,created_at TEXT);
     CREATE INDEX session_inputs_capture_page ON session_inputs(session_id) WHERE id GLOB 'capture:*';
     CREATE TABLE focus_held_captures(capture_id TEXT PRIMARY KEY,input_id TEXT UNIQUE,input_position INTEGER UNIQUE,held_at_ms INTEGER,released_at_ms INTEGER,release_action_id TEXT);
     CREATE INDEX focus_held_captures_pending ON focus_held_captures(input_position DESC) WHERE released_at_ms IS NULL;`);
   database.query('INSERT INTO sessions(id) VALUES(1)').run();
   const insert=database.query('INSERT INTO session_inputs(id,session_id,action_id,kind,payload_json,created_at) VALUES(?,?,?,?,?,?)');
   for(let index=1;index<=count;index++)insert.run(`capture:${index}`,1,`capture-${index}`,'input',
     JSON.stringify({text:`Capture ${index}`,capture:{source:{kind:'thinkering',recordedAt:'2026-10-14T12:00:00Z'}}}),
     '2026-10-14T12:00:00Z');
   const held=database.query('INSERT INTO focus_held_captures(capture_id,input_id,input_position,held_at_ms) VALUES(?,?,?,0)');
   for(let index=1;index<=count;index+=3)held.run(String(index),`capture:${index}`,index);
   const plan=database.query(`EXPLAIN QUERY PLAN SELECT rowid AS position,id,payload_json,created_at FROM session_inputs
     WHERE session_id=1 AND id GLOB 'capture:*' AND json_extract(payload_json,'$.capture') IS NOT NULL ORDER BY rowid DESC LIMIT 21`).all() as {detail:string}[];
   assert.ok(plan.some(row=>row.detail.includes('session_inputs_capture_page')),JSON.stringify(plan));
   assert.ok(plan.every(row=>!row.detail.includes('TEMP B-TREE')),JSON.stringify(plan));
   const contract=PRESENTATION_READERS.inboxCaptures;
   let work:StorageWork|undefined;
   const first=observeStorageOperation('inboxCaptures',()=>withStorageReadBudget({maxCalls:128,maxRows:contract.maxStorageRows,
     maxResultBytes:contract.maxResponseBytes*2},()=>{
       const inbox=database.query('SELECT id FROM sessions WHERE id=1').get() as {id:number};
       return inboxCapturesPage(database,inbox.id,null,20);
     }),value=>{work=value;});
   assert.ok(work&&work.db_calls>0);
   assert.equal(first.items.length,20);assert.ok(first.nextCursor);
   const second=inboxCapturesPage(database,1,first.nextCursor,20);
   assert.equal(second.items.length,20);
   assert.ok(second.items.every(row=>!first.items.some(prior=>prior.id===row.id)));
   const heldPlan=database.query(`EXPLAIN QUERY PLAN SELECT input.id FROM focus_held_captures held JOIN session_inputs input ON input.id=held.input_id
     WHERE held.released_at_ms IS NULL ORDER BY held.input_position DESC LIMIT 21`).all() as {detail:string}[];
   assert.ok(heldPlan.some(row=>row.detail.includes('focus_held_captures_pending')),JSON.stringify(heldPlan));
   assert.ok(heldPlan.every(row=>!row.detail.includes('TEMP B-TREE')),JSON.stringify(heldPlan));
   const pending=observeStorageOperation('inboxCapturesHeld',()=>withStorageReadBudget({maxCalls:128,maxRows:contract.maxStorageRows,
     maxResultBytes:contract.maxResponseBytes*2},()=>inboxCapturesPage(database,1,null,20,true)));
   assert.equal(pending.items.length,20);assert.ok(pending.items.every(row=>row.held));
   const pendingNext=inboxCapturesPage(database,1,pending.nextCursor,20,true);
   assert.ok(pendingNext.items.length>0&&pendingNext.items.length<=20);
  }finally{database.close();}
 }
}
async function standingAgentsGrowth(){
 for(const count of [100,1_000,10_000]){
  const database=observedDatabase(new Database(':memory:'));
  try{
   database.exec(`CREATE TABLE sessions(id INTEGER PRIMARY KEY,status TEXT,native_metadata_json TEXT,provider_id TEXT,binding_generation INTEGER);
    CREATE INDEX standing_session_role ON sessions(json_extract(native_metadata_json,'$.standingRole'),id DESC) WHERE status!='archived';
    CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER,status TEXT,saved_kind TEXT,saved_repeat_ms INTEGER,
      saved_daily_time TEXT,saved_time_zone TEXT,
      saved_root_id INTEGER,saved_sequence INTEGER,saved_fire_at_ms INTEGER,dispatch_next_attempt_ms INTEGER,
      ended_at TEXT,agent_text TEXT);
    CREATE INDEX standing_queued_repeats ON turns(id) WHERE status='queued' AND saved_kind='scheduled' AND saved_repeat_ms IS NOT NULL;
    CREATE INDEX standing_role_repeats ON turns(session_id,id) WHERE status='queued' AND saved_kind='scheduled' AND saved_repeat_ms IS NOT NULL;
    CREATE INDEX standing_last_turn ON turns(session_id,id DESC) WHERE ended_at IS NOT NULL;
    CREATE INDEX saved_turn_firing ON turns(saved_root_id,saved_sequence) WHERE saved_root_id IS NOT NULL;
    CREATE TABLE watches(watch_id TEXT,session_id INTEGER,kind TEXT,condition_json TEXT,state TEXT);
    CREATE INDEX standing_armed_watches ON watches(session_id,watch_id) WHERE state IN ('accepted','observing');
    CREATE TABLE session_owner_events(sequence INTEGER PRIMARY KEY,turn_id INTEGER,kind TEXT,payload_json TEXT);
    CREATE INDEX session_owner_events_turn_kind ON session_owner_events(turn_id,kind) WHERE turn_id IS NOT NULL;`);
   const session=database.query('INSERT INTO sessions VALUES(?,\'idle\',?,\'codex\',1)');
   const turn=database.query('INSERT INTO turns(id,session_id,status,saved_kind,saved_repeat_ms,saved_root_id,saved_sequence,saved_fire_at_ms,dispatch_next_attempt_ms,ended_at,agent_text) VALUES(?,?,?, ?,?,?,?,?,?,?,?)');
   session.run(1,JSON.stringify({cwd:'/workspace/agents/ai-provider-watch',standingRole:'ai-provider-watch',title:'Provider watch'}));
   session.run(2,JSON.stringify({cwd:'/workspace/agents/stray-job',title:'Stray job'}));
   for(let id=1;id<=count;id++)turn.run(id,2,'done',null,null,null,null,null,null,'2026-10-29 00:00:00','Earlier work');
   turn.run(count+1,1,'done','scheduled',60_000,count+1,0,Date.now()-60_000,null,'2026-10-30 00:00:00','Watched providers');
   turn.run(count+2,1,'queued','scheduled',60_000,count+1,1,Date.now()+60_000,Date.now()+60_000,null,null);
   turn.run(count+3,2,'queued','scheduled',86_400_000,count+3,0,Date.now()+60_000,Date.now()+60_000,null,null);
   database.query('INSERT INTO watches VALUES(?,?,?,?,?)').run('watch-1',1,'file',JSON.stringify({path:'/workspace/agents/ai-provider-watch/source'}),'observing');
   const contract=PRESENTATION_READERS.standingAgents;
   let work:StorageWork|undefined;
   const view=observeStorageOperation('standingAgents',()=>withStorageReadBudget({maxCalls:128,maxRows:contract.maxStorageRows,
     maxResultBytes:contract.maxResponseBytes*2},()=>standingAgentView(database,'/workspace')),value=>{work=value;});
   assert.equal(view.agents.find(agent=>agent.role==='ai-provider-watch')?.repeatingSchedule?.turnId,count+2);
   assert.equal(view.unownedSchedules.length,1);
   assert.equal(view.agents.find(agent=>agent.role==='ai-provider-watch')?.armedWatches.count,1);
   assert.equal(view.coverage.complete,true);
   assert.ok(work&&work.db_calls<=128&&work.db_rows<=contract.maxStorageRows);
   assert.ok(Buffer.byteLength(JSON.stringify(view))<contract.maxResponseBytes);
   // Walking the partial index of queued repeating firings is bounded by the schedules that exist, not by turns.
   const plan=database.query("EXPLAIN QUERY PLAN SELECT id FROM turns WHERE status='queued' AND saved_kind='scheduled' AND saved_repeat_ms IS NOT NULL ORDER BY id LIMIT 33").all() as {detail:string}[];
   assert.ok(plan.every(row=>row.detail.includes('standing_queued_repeats')&&!/TEMP B-TREE/.test(row.detail)),JSON.stringify(plan));
  }finally{database.close();}
 }
}
export const READ_GROWTH_FIXTURES={'saved-messages-growth':savedMessagesGrowth,'saved-work-growth':savedWorkGrowth,
 'inbox-queue-growth':inboxQueueGrowth,'inbox-captures-growth':inboxCapturesGrowth,
 'standing-agents-growth':standingAgentsGrowth};
if(import.meta.main)for(const [name,check] of Object.entries(READ_GROWTH_FIXTURES)){await check();console.log(`${name}: passed`);}
