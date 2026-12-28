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
const [{db},{createNativeSession,updateSessionMetadata,retainSessionInput,enqueueSessionInput},{registerWatch,cancelWatch,listWatches,moveRoleFileWatches,runWatchTick}]=await Promise.all([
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
const {startWatchObservationWorker, waitForWatchObservationWorker, stopWatchObservationWorker} = await import("../src/watch-observation");
startWatchObservationWorker();
await waitForWatchObservationWorker();
try {
  const sorter = make("Reader sorter");
  updateSessionMetadata(sorter.id, {standingRole:"reader-intake-sorting", projectName:"reader-intake-sorting", providerRunner:"reader-fixture"});
  const readerPath = "/var/lib/thinkering/production/reader-sorting-due.json";
  const replacement = make("Replacement sorter");
  const delivered: string[] = [];
  let admitFails = false;
  const deps = {stateDir:scratch, routerBotDir:()=>scratch, admit: (wake: Parameters<Parameters<typeof runWatchTick>[0]["admit"]>[0]) => {
    if (![sorter.id,replacement.id].includes(wake.sessionId) || !wake.text.includes(readerPath)) return;
    if (admitFails) throw new Error("disposable fixture admission failure");
    delivered.push(wake.inputId);
    const input = retainSessionInput({id:wake.inputId, sessionId:wake.sessionId, scope:"reader-fixture", actionId:wake.inputId,
      kind:"input", origin:"service", payload:{text:wake.text}}).input;
    enqueueSessionInput(input.id);
  }};
  const now = Date.now();
  let queue = Buffer.from(JSON.stringify({due:2, at:new Date(now).toISOString()}));
  const tick = (at:number) => runWatchTick(deps, at, async ()=>queue);
  const openReader = () => listWatches(sorter.id).find(watch => ["accepted","observing"].includes(watch.state) && watch.condition.path === readerPath)!;
  await tick(now);
  assert.equal(delivered.length, 1, "a backlog already present wakes a sorter with no registration");
  const successor = openReader();
  assert.ok(successor);
  assert.equal(cancelWatch(outsider.id, successor.seriesId!, now+1).id, successor.id);
  assert.deepEqual(live(readerPath), [sorter.id], "cancelling the predecessor keeps the same renewal armed");
  assert.equal((await file(sorter, readerPath)).watch.id, successor.id, "old arm scripts reuse the managed row");
  const registerFrom = (path:string, actionId:string) => registerWatch({kind:"file",sessionId:sorter.id,
    originInputId:"fixture-action-conflict",originRunId:"fixture-run",actionId,until:"6h",path,renew:true});
  await registerFrom(shared,"ordinary-first");
  await assert.rejects(registerFrom(readerPath,"ordinary-first"),/Idempotency conflict/);
  await registerFrom(readerPath,"reader-first");
  await assert.rejects(registerFrom(shared,"reader-first"),/Idempotency conflict/);
  // An installed legacy watch could have already admitted an expiry wake.
  db.query("UPDATE watches SET terminal_event='expired',state='expired' WHERE delivery_input_id=?").run(delivered[0]);
  queue = Buffer.from(JSON.stringify({due:3, at:new Date(now+1).toISOString()}));
  await tick(now+2);
  assert.equal(delivered.length,1,"legacy expiry in custody suppresses the adopted successor");
  const hour = 60 * 60_000;
  await tick(now+hour);
  assert.equal(delivered.length, 1, "a queued wake survives its retry deadline without duplication");
  db.query("UPDATE turns SET status='done', ended_at=CURRENT_TIMESTAMP WHERE id=(SELECT turn_id FROM session_inputs WHERE id=?)").run(delivered[0]);
  await tick(now+hour+1);
  assert.equal(delivered.length, 2, "a completed turn with a retained backlog gets another wake");
  queue = Buffer.from(JSON.stringify({due:0, at:new Date(now+hour+2).toISOString()}));
  await tick(now+hour+2);
  await tick(now+7*hour+2);
  assert.equal(delivered.length, 2, "an empty queue stays quiet past the lease");
  assert.equal(openReader().id, listWatches(sorter.id).find(watch=>watch.state==="observing")?.id);
  queue = Buffer.from(JSON.stringify({due:1, at:new Date(now+7*hour+3).toISOString()}));
  db.query("UPDATE turns SET status='done', ended_at=CURRENT_TIMESTAMP WHERE id=(SELECT turn_id FROM session_inputs WHERE id=?)").run(delivered[1]);
  await tick(now+7*hour+3);
  assert.equal(delivered.length, 3, "the current watch wakes for a later accepted save");
  updateSessionMetadata(sorter.id,{standingRole:null,suspended:true});
  updateSessionMetadata(replacement.id,{standingRole:"reader-intake-sorting",projectName:"reader-intake-sorting",providerRunner:"reader-fixture"});
  await tick(now+7*hour+4);
  assert.deepEqual(live(readerPath),[replacement.id],"the durable watch follows the role");
  assert.equal(delivered.length,4,"replacement gets one wake immediately when the old queued wake can be withdrawn");
  const wakeInput = (id:string) => db.query("SELECT session_id,turn_id,receipt_json FROM session_inputs WHERE id=?")
    .get(id) as {session_id:number;turn_id:number|null;receipt_json:string|null};
  assert.equal(JSON.parse(wakeInput(delivered[2]!).receipt_json!).state,"canceled");
  assert.equal(wakeInput(delivered[3]!).session_id,replacement.id);
  updateSessionMetadata(sorter.id,{suspended:false});
  assert.equal(enqueueSessionInput(delivered[2]!).turn_id,wakeInput(delivered[2]!).turn_id);
  await tick(now+9*hour);
  assert.equal(delivered.length,4,"the queued replacement holds the only actionable wake past its deadline");

  db.query("UPDATE turns SET status='done', ended_at=CURRENT_TIMESTAMP WHERE id=?").run(wakeInput(delivered[3]!).turn_id);
  admitFails = true;
  await tick(now+9*hour+1);
  const pending = db.query("SELECT watch_id,delivery_input_id FROM watches WHERE delivery_state='pending' AND session_id=?")
    .get(replacement.id) as {watch_id:string;delivery_input_id:string};
  assert.ok(pending);
  db.query("UPDATE watches SET delivery_attempts=9,delivery_next_ms=? WHERE watch_id=?").run(now+9*hour+2,pending.watch_id);
  await tick(now+9*hour+2);
  const retry = db.query("SELECT delivery_next_ms FROM watches WHERE watch_id=?").get(pending.watch_id) as {delivery_next_ms:number};
  assert.equal(retry.delivery_next_ms,now+10*hour+2);
  admitFails = false;
  await tick(retry.delivery_next_ms);
  assert.equal(delivered.length,5,"the same retained wake eventually reaches the sorter without a restart");
  assert.equal(delivered[4],pending.delivery_input_id);

  const recoveryAt = retry.delivery_next_ms + 1;
  db.query("UPDATE watches SET state='expired',terminal_event='expired' WHERE delivery_input_id=?").run(delivered[4]);
  db.query(`UPDATE watches SET state='cancelled' WHERE condition_json=? AND state IN ('accepted','observing')`)
    .run(JSON.stringify({path:readerPath}));
  await tick(recoveryAt);
  assert.deepEqual(live(readerPath),[replacement.id],"the owner recreates a missing watch");
  assert.equal(delivered.length,5,"legacy wake in another series survives recreation without duplication");
  db.query("UPDATE turns SET status='done',ended_at=CURRENT_TIMESTAMP WHERE id=?").run(wakeInput(delivered[4]!).turn_id);
  await tick(recoveryAt+1);
  assert.equal(delivered.length,6,"when the retained legacy wake ends the current backlog is actionable");

  const bind = (from:number,to:number) => {
    updateSessionMetadata(from,{standingRole:null});
    updateSessionMetadata(to,{standingRole:"reader-intake-sorting",projectName:"reader-intake-sorting",providerRunner:"reader-fixture"});
  };
  await runWatchTick(deps,recoveryAt+2,async()=>{
    bind(replacement.id,sorter.id);
    return Buffer.from(JSON.stringify({due:0}));
  });
  assert.equal(JSON.parse(wakeInput(delivered[5]!).receipt_json!).state,"canceled","an empty queue still releases the former sorter");
  assert.equal(delivered.length,6,"handoff of an empty queue delivers no new wake");

  await runWatchTick(deps,recoveryAt+3,async()=>{
    bind(sorter.id,replacement.id);
    return Buffer.from(JSON.stringify({due:1}));
  });
  assert.equal(delivered.length,7);
  assert.equal(wakeInput(delivered[6]!).session_id,replacement.id,"the role is resolved after the queue read before admitting a wake");

  db.query("UPDATE turns SET status='done', ended_at=CURRENT_TIMESTAMP WHERE id=?").run(wakeInput(delivered[6]!).turn_id);
  admitFails = true;
  queue = Buffer.from(JSON.stringify({due:2}));
  await tick(recoveryAt+4);
  const oldPending = db.query("SELECT watch_id,delivery_input_id FROM watches WHERE delivery_state='pending' AND session_id=?")
    .get(replacement.id) as {watch_id:string;delivery_input_id:string};
  assert.ok(oldPending);
  assert.equal(wakeInput(oldPending.delivery_input_id),null);
  admitFails = false;
  queue = Buffer.from(JSON.stringify({due:0}));
  bind(replacement.id,sorter.id);
  await tick(recoveryAt+2*hour);
  assert.equal(delivered.length,7,"the empty queue retires a provably unadmitted wake due to retry");
  assert.deepEqual(live(readerPath),[sorter.id]);
  assert.deepEqual(db.query("SELECT terminal_event,delivery_state FROM watches WHERE watch_id=?").get(oldPending.watch_id),
    {terminal_event:"fired",delivery_state:null});

  const [{acceptedInputAuthor,withCurrentAuthors},{inboxAttribution}] = await Promise.all([import("../src/session-message-author"),import("../src/inbox-attribution-read")]);
  const original = "https://example.test/reader-share";
  const source = {kind:"thinkering", recordedAt:"2026-11-19T06:05:25.641Z", metadata:{producer:"ios-share-extension",readerIntake:"fixture-intake"}};
  const saved = retainSessionInput({id:"capture:delayed-reader-fixture",sessionId:holder.id, scope:"capture:fixture", actionId:"delayed-reader-share", kind:"inbox-capture",
    origin:"human", payload:{text:original,capture:{source}}}).input;
  db.query("UPDATE session_inputs SET created_at=? WHERE id=?").run("2026-12-05 05:42:45",saved.id);
  const capture = {...saved,created_at:"2026-12-05 05:42:45"};
  const ownerAuthor = acceptedInputAuthor(capture).author;
  const prepared = inboxAttribution(db)({sourceSessionId:holder.id,id:saved.id,role:"user"});
  assert.equal(ownerAuthor.kind,"human");
  assert.match(ownerAuthor.via!, /iPhone share · Delayed delivery · Shared November 19.*Reached Inbox December 5/);
  assert.equal(prepared.author.via,ownerAuthor.via);
  const oldPrepared = {id:saved.id,author:{kind:"human",via:"iPhone share"},content:original};
  const [refreshed] = withCurrentAuthors([oldPrepared]);
  assert.equal(refreshed!.author.via,ownerAuthor.via,"previously prepared conversations also show the delay");
  // A Share Sheet capture sent straight to the Inbox (no Reader intake) is late from two minutes,
  // as the real Dec 28 screenshot share was: recorded 01:38:54Z, accepted 08:19:22Z.
  const {shareArrivalWaitMs} = await import("../src/inbox-producer-sources");
  const direct = {kind:"thinkering", recordedAt:"2026-12-28T01:38:54.373Z", metadata:{producer:"ios-share-extension",via:"thnkring-share"}};
  assert.equal(shareArrivalWaitMs(direct,"2026-12-28 08:19:22"),Date.parse("2026-12-28T08:19:22Z")-Date.parse(direct.recordedAt));
  assert.equal(shareArrivalWaitMs(direct,"2026-12-28 01:40:55"),120_627,"two minutes or more is late");
  assert.equal(shareArrivalWaitMs(direct,"2026-12-28 01:40:54"),null,"a share arriving within two minutes is not flagged");
  assert.equal(shareArrivalWaitMs({...direct,metadata:{...direct.metadata,readerIntake:"x"}},"2026-12-28 02:30:00"),null,
    "a share that went through Reader keeps its one-hour window");
  const directSaved = retainSessionInput({id:"capture:delayed-direct-share-fixture",sessionId:holder.id, scope:"capture:fixture", actionId:"delayed-direct-share", kind:"inbox-capture",
    origin:"human", payload:{text:"Shared from iPhone: Screenshot.png",capture:{source:direct}}}).input;
  const directAuthor = acceptedInputAuthor({...directSaved,created_at:"2026-12-28 08:19:22"}).author;
  assert.match(directAuthor.via!, /^iPhone share · Delayed delivery · Shared .* · Reached Inbox /);
  assert.equal(refreshed!.content,original);
  assert.equal((prepared as any).content,original);
  assert.equal(acceptedInputAuthor({...capture,created_at:"2026-11-19 06:07:00"}).author.via,"iPhone share");
} finally {
  stopWatchObservationWorker();
}
console.log("role-file-watch-fixture ok");
