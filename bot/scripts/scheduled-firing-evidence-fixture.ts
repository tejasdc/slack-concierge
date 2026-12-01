// 2026-12-01: an agent read the nightly review session's timing (a 40-second repair return at
// 07:04:58 UTC) as the nightly review's own run, which had run 06:00:00–06:57:53 and answered.
// Checks that an agent's context names the run its timing describes and reports the last scheduled
// firing separately, and that a failed, cancelled, unanswered or missing firing never reads as a
// successful review: execution, answer text and the run's declared outcome stay separate. Uses its own in-memory turns table; touches no Concierge storage.
import assert from 'node:assert/strict';
import {Database} from 'bun:sqlite';
import {scheduledFiringEvidence} from '../src/scheduled-firing-evidence';

const db=new Database(':memory:');
db.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY,session_id INTEGER,status TEXT,accepted_input_id TEXT,native_run_id TEXT,saved_kind TEXT,
  saved_root_id INTEGER,saved_sequence INTEGER,saved_fire_at_ms INTEGER,started_at TEXT,provider_started_at TEXT,provider_input_acknowledged_at TEXT,ended_at TEXT,provider_duration_ms INTEGER,agent_text TEXT);
  CREATE TABLE session_owner_events(sequence INTEGER PRIMARY KEY,turn_id INTEGER,kind TEXT,payload_json TEXT)`);
const declare=(turnId:number,payload:Record<string,unknown>)=>db.query("INSERT INTO session_owner_events(turn_id,kind,payload_json) VALUES (?,'turn_outcome',?)").run(turnId,JSON.stringify(payload));
const add=(row:Record<string,unknown>)=>{const keys=Object.keys(row);
  db.query(`INSERT INTO turns(${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).run(...Object.values(row) as any[]);};

// The real shape of concierge:10173 on 2026-12-01.
add({id:1,session_id:1,status:'done',accepted_input_id:'saved-repeat:1:0',native_run_id:'root',saved_kind:'scheduled',saved_root_id:1,saved_sequence:0,saved_fire_at_ms:1,started_at:'2026-11-01 06:00:00',ended_at:'2026-11-01 06:30:00',agent_text:'report'});
add({id:2,session_id:1,status:'done',accepted_input_id:'saved-repeat:1:32',native_run_id:'a59fe4b7',saved_kind:'scheduled',saved_root_id:1,saved_sequence:32,saved_fire_at_ms:Date.parse('2026-12-01T06:00:00Z'),started_at:'2026-11-30 06:00:00',provider_started_at:'2026-12-01 06:00:00',provider_input_acknowledged_at:'2026-12-01 06:00:01',ended_at:'2026-12-01 06:57:53',provider_duration_ms:3473000,agent_text:'Nightly review report'});
declare(2,{outcome:'response',summary:'Nightly review report',inputId:'saved-repeat:1:32'});
add({id:3,session_id:1,status:'done',accepted_input_id:'return:560c7fde',native_run_id:'repair-return',started_at:'2026-12-01 07:04:58',ended_at:'2026-12-01 07:05:38',agent_text:'ok'});
add({id:4,session_id:1,status:'queued',accepted_input_id:'saved-repeat:1:33',saved_kind:'scheduled',saved_root_id:1,saved_sequence:33,saved_fire_at_ms:Date.parse('2026-12-02T06:00:00Z')});
const real=scheduledFiringEvidence(db,1,{startedAt:'2026-12-01T07:04:58.000Z'},'repair-return');
assert.equal(real.timing?.runId,'repair-return');
assert.equal(real.timing?.inputId,'return:560c7fde');
assert.equal(real.timing?.scheduledFiring,null,'the 40-second run is not a scheduled firing');
assert.equal(real.lastScheduledFiring?.inputId,'saved-repeat:1:32');
assert.equal(real.lastScheduledFiring?.runId,'a59fe4b7');
assert.equal(real.lastScheduledFiring?.startedAt,'2026-12-01T06:00:00.000Z','the provider start, not the turn row created the day before');
assert.equal(real.lastScheduledFiring?.endedAt,'2026-12-01T06:57:53.000Z');
assert.equal(real.lastScheduledFiring?.execution,'completed');
assert.equal(real.lastScheduledFiring?.answerText,'present');
assert.deepEqual(real.lastScheduledFiring?.declaredOutcome,{outcome:'response',summary:'Nightly review report',question:null,inputId:'saved-repeat:1:32'});
assert.equal('succeeded' in real.lastScheduledFiring!,false,'no field asserts the review succeeded');
assert.equal(real.lastScheduledFiring?.missedSinceLast,0);

// A failed firing followed by a short follow-up: never a success.
add({id:10,session_id:2,status:'error',accepted_input_id:'saved-repeat:10:5',native_run_id:'f5',saved_kind:'scheduled',saved_root_id:10,saved_sequence:5,saved_fire_at_ms:1,started_at:'2026-12-01 06:00:00',ended_at:'2026-12-01 06:00:03',agent_text:'Usage limit reached.'});
add({id:11,session_id:2,status:'done',accepted_input_id:'return:x',native_run_id:'follow',started_at:'2026-12-01 07:00:00',ended_at:'2026-12-01 07:00:40',agent_text:'done'});
add({id:12,session_id:2,status:'queued',saved_kind:'scheduled',saved_root_id:10,saved_sequence:8});
const failed=scheduledFiringEvidence(db,2,{startedAt:'2026-12-01T07:00:00.000Z'},'follow');
assert.equal(failed.lastScheduledFiring?.execution,'failed');
assert.equal(failed.lastScheduledFiring?.declaredOutcome,null);
assert.equal(failed.lastScheduledFiring?.executionReason,'Usage limit reached.');
assert.equal(failed.lastScheduledFiring?.missedSinceLast,2,'sequences 6 and 7 never ran');

// Cancelled (skipped overlap) and finished-without-an-answer firings are not successes either.
add({id:20,session_id:3,status:'cancelled',accepted_input_id:'saved-repeat:20:2',saved_kind:'scheduled',saved_root_id:20,saved_sequence:2,agent_text:'Skipped because the previous firing was still in progress.'});
assert.equal(scheduledFiringEvidence(db,3,null,null).lastScheduledFiring?.execution,'canceled');
add({id:30,session_id:4,status:'done',accepted_input_id:'saved-repeat:30:1',native_run_id:'empty',saved_kind:'scheduled',saved_root_id:30,saved_sequence:1,started_at:'2026-12-01 06:00:00',ended_at:'2026-12-01 06:00:10',agent_text:''});
const empty=scheduledFiringEvidence(db,4,{startedAt:'2026-12-01T06:00:00.000Z'},'empty');
assert.equal(empty.lastScheduledFiring?.answerText,'absent');
assert.deepEqual(empty.timing?.scheduledFiring,{sequence:1});

// A finished firing with prose that declared failure reads as the failure it declared.
add({id:50,session_id:6,status:'done',accepted_input_id:'saved-repeat:50:3',native_run_id:'prose',saved_kind:'scheduled',saved_root_id:50,saved_sequence:3,started_at:'2026-12-01 06:00:00',ended_at:'2026-12-01 06:20:00',agent_text:'Reviewed 3 of 9 areas; the rest timed out.'});
declare(50,{outcome:'failed',summary:'Covered 3 of 9 areas',inputId:'saved-repeat:50:3'});
const prose=scheduledFiringEvidence(db,6,{startedAt:'2026-12-01T06:00:00.000Z'},'prose').lastScheduledFiring!;
assert.equal(prose.execution,'completed');
assert.equal(prose.answerText,'present');
assert.equal(prose.declaredOutcome?.outcome,'failed');

// A schedule that has never fired has no last firing, so nothing can be read as its result.
add({id:40,session_id:5,status:'done',accepted_input_id:'setup',native_run_id:'setup',started_at:'2026-12-01 05:00:00',ended_at:'2026-12-01 05:00:40',agent_text:'scheduled'});
add({id:41,session_id:5,status:'queued',saved_kind:'scheduled',saved_root_id:41,saved_sequence:0});
const never=scheduledFiringEvidence(db,5,{startedAt:'2026-12-01T05:00:00.000Z'},'setup');
assert.equal(never.lastScheduledFiring,null);
assert.equal(never.timing?.scheduledFiring,null);

// Timing from provider work outside a Concierge run borrows no run identity.
assert.equal(scheduledFiringEvidence(db,1,{startedAt:'2026-12-01T08:00:00.000Z'},'repair-return').timing?.runId,null);
console.log('scheduled firing evidence: timing names its run; execution, answer text and declared outcome stay separate; no success flag');
