// One live watch per standing role's file (docs/architecture/WATCHES.md, "A role's file"): the role's bound
// session holds the only watch, others are refused or cancelled, re-binding moves the series, any session may cancel.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {KEEP_WORKING_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch=mkdtempSync(join(tmpdir(),'concierge-role-file-watch-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');
process.env.CONCIERGE_TEST_MODE='1';
process.env.CONCIERGE_TEST_AUTHORIZATION=KEEP_WORKING_TEST_AUTHORIZATION;
const [{db},{createNativeSession,updateSessionMetadata},{registerWatch,cancelWatch,listWatches,moveRoleFileWatches}]=await Promise.all([
  import('../src/state'),import('../src/session-inputs'),import('../src/watches')]);

const make=(title:string)=>createNativeSession('codex',{title,summary:undefined,purpose:'develop',origin:'native'});
const due=join(scratch,'thread-reader-due.json');writeFileSync(due,'[]');
let n=0;
const file=(session:{id:number},path:string,renew=true)=>registerWatch({kind:'file',sessionId:session.id,originInputId:`in-${session.id}`,originRunId:'run',actionId:`a${++n}`,until:'24h',path,renew:renew||undefined});
const live=(path:string)=>db.query(`SELECT session_id FROM watches WHERE kind='file' AND state IN ('accepted','observing') AND json_extract(condition_json,'$.path')=? ORDER BY session_id`).all(path).map((row:any)=>row.session_id);

const old=make('Thread reader (no role)'),holder=make('Thread reader role'),outsider=make('Outsider'),next=make('New role holder');
const release='/var/lib/slack-concierge-deployment/current';
// The incident: an unbound session already watches the file, then the role's session registers on it.
await file(old,due);assert.deepEqual(live(due),[old.id]);
updateSessionMetadata(holder.id,{standingRole:'thread-reader'});
await file(holder,due);
assert.deepEqual(live(due),[holder.id],'the role session registering ends the other session\'s watch');
assert.equal((db.query("SELECT state FROM watches WHERE session_id=? AND kind='file'").get(old.id) as any).state,'cancelled');
// Another session is refused, with the role and holder named.
await assert.rejects(file(outsider,due),(e:any)=>e.message===`This file is thread-reader's work, watched by concierge:${holder.id}; ask that session instead.`);
assert.deepEqual(live(due),[holder.id]);
// The release link has no role owner: many sessions watch it.
await file(holder,release).catch(()=>{});await file(outsider,release).catch(error=>{assert.ok(!/work, watched by/.test(error.message),'release link is never refused as a role file');});
// One-shot watches are never role-owned: a non-role one-shot on the role's file is allowed, and a role
// session's one-shot on a shared path cancels nobody.
const shared=join(scratch,'shared-current');writeFileSync(shared,'x');
await file(outsider,due,false);
await file(outsider,shared,false);await file(old,shared,true);
await file(holder,shared,false);
assert.deepEqual(live(shared),[old.id,outsider.id,holder.id].sort((a,b)=>a-b),'a role one-shot watch cancels no one');
assert.deepEqual(live(due).includes(holder.id),true);
await assert.rejects(file(outsider,due,true),/work, watched by/);
// Re-binding the role moves the live series, so the former holder stops waking.
updateSessionMetadata(next.id,{standingRole:'thread-reader'});
moveRoleFileWatches([holder.id],next.id,'thread-reader');
assert.deepEqual(live(due).filter(id=>id!==outsider.id),[next.id]);
// Any session may cancel any watch; list stays owner-only.
const target=(db.query("SELECT watch_id FROM watches WHERE session_id=? AND kind='file' AND json_extract(condition_json,'$.path')=?").get(next.id,due) as any).watch_id;
assert.equal(listWatches(outsider.id).some(w=>w.id===target),false);
assert.equal(cancelWatch(outsider.id,target).state,'cancelled');
assert.deepEqual(live(due),[outsider.id]);
console.log('role-file-watch-fixture ok');
