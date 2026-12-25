import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TurnSteeringController} from '../src/steering';

const scratch=mkdtempSync(join(tmpdir(),'concierge-adoption-obligations-'));
process.env.CONCIERGE_STATE_DIR=scratch;
process.env.CONCIERGE_CAPTURE_STATE_DIR=join(scratch,'capture');

const state=await import('../src/state');
const {db}=state;
const inputs=await import('../src/session-inputs');
const {SessionExecutionHost}=await import('../src/session-execution-host');
const {SessionPeers}=await import('../src/session-peers');

type Host= {
  settleUnsentSteering(turnId:number,execution:{supervisor:string}):Promise<void>;
  pullWaitingInputs(sessionId:number):void;
  adoptedCodexRun(prepared:object,adoption:object,session:object):{recoveredSteeringClientIds:string[];adoptTurn:{threadId:string;turnId:string}};
};
const daemon={supervisor:'codex-daemon'};
const retain=(id:string,sessionId:number,origin:'human'|'agent'|'service'='human',requestId?:string)=>
  inputs.retainSessionInput({id,sessionId,scope:'fixture',actionId:id,kind:'input',origin,requestId,payload:{text:id}}).input;
const running=(id:string,sessionId:number)=>{
  const turn=inputs.enqueueSessionInput(retain(id,sessionId).id).turn_id!;
  db.query("UPDATE turns SET status='running',owner_instance_id='old-owner',dispatch_attempt=1 WHERE id=?").run(turn);
  return turn;
};
const hostWith=(options:object,owner?:object)=>Object.assign(Object.create(SessionExecutionHost.prototype),{
  options,owner,prompt:(input:{id:string})=>input.id,
}) as Host;

async function checkPeerReminder(canceled:boolean) {
  const requestId=canceled?'r-canceled':'r-open';
  const worker=inputs.createNativeSession('codex',{title:requestId,summary:undefined});
  const turnId=running(`parent:${requestId}`,worker.id);
  const original=inputs.attachSessionSteering(retain(`request:${requestId}`,worker.id,'agent',requestId).id,turnId);
  if(!canceled){
    state.markTurnSteeringMessageSending(original.steering_id!);
    state.markTurnSteeringMessageSent(original.steering_id!);
  }
  const reminder=inputs.attachSessionSteering(retain(`question-reminder:${requestId}`,worker.id,'service',requestId).id,turnId);
  db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,
    target_session_id,target_input_id,requested_effect,created_at_ms)
    VALUES (?,'mac','origin-session','origin-input','origin-run',?,?,'work',?)`)
    .run(requestId,worker.id,original.id,Date.now());

  const owner={canSend:()=>true,view:()=>({capabilities:{steer:true}}),attachments:()=>[],
    admit:(admission:{inputId:string;sessionId:number;origin:'service';requestId:string})=>
      inputs.enqueueSessionInput(retain(admission.inputId,admission.sessionId,admission.origin,admission.requestId).id)};
  const peers=Object.assign(Object.create(SessionPeers.prototype),{dependencies:{owner},now:Date.now}) as SessionPeers;
  if(canceled){
    assert.deepEqual(peers.canceledByOrigin(requestId),{canceled:true});
    assert.deepEqual(peers.canceledByOrigin(requestId),{canceled:true});
  }
  const controller=new TurnSteeringController();
  const delivered:string[]=[];
  controller.registerSender(async message=>{if(message.clientMessageId!=='fixture-barrier')delivered.push(message.clientMessageId);});
  const host=hostWith({wake:()=>{},registry:{
    dispatchSessionSteering:(sessionId:number,dispatch:(target:{turnId:number;controller:TurnSteeringController})=>boolean)=>{
      assert.equal(sessionId,worker.id);
      return {matched:true,value:dispatch({turnId,controller})};
    },
  }},owner);
  await host.settleUnsentSteering(turnId,daemon);
  const flush=()=>new Promise<void>((resolve,reject)=>{
    controller.enqueue({clientMessageId:'fixture-barrier',text:'',onSent:resolve,onError:reject});
  });
  host.pullWaitingInputs(worker.id);
  await flush();
  host.pullWaitingInputs(worker.id);
  await flush();
  const expected=[canceled?`canceled:${requestId}`:reminder.id];
  assert.deepEqual(delivered,expected);
  assert.equal((db.query('SELECT count(*) AS n FROM turn_steering_messages WHERE accepted_input_id=?').get(original.id) as {n:number}).n,1);
  assert.equal((db.query('SELECT status FROM turn_steering_messages WHERE id=?').get(original.steering_id) as {status:string}).status,canceled?'failed':'sent');
  controller.close();
  console.log(`Peer ${canceled?'cancellation':'open control'}: ${delivered.join(', ')} exactly once; original not sent again.`);
}

async function checkAdoptionScaling() {
  const worker=inputs.createNativeSession('codex',{title:'Adoption scaling',summary:undefined});
  db.query("UPDATE sessions SET agent_session_uuid='native-thread' WHERE id=?").run(worker.id);
  const turnId=running('parent',worker.id);
  db.query("UPDATE turns SET provider_turn_id='native-turn' WHERE id=?").run(turnId);
  const sending=inputs.attachSessionSteering(retain('one-sending',worker.id).id,turnId);
  state.markTurnSteeringMessageSending(sending.steering_id!);
  const host=hostWith({});
  await host.settleUnsentSteering(turnId,daemon);
  const adopted=host.adoptedCodexRun({},{
    processor:{run:{}},execution:{execution_id:'execution-fixture'},claim:{turn_id:turnId,dispatch_attempt:1},
  },worker);
  assert.deepEqual(adopted.recoveredSteeringClientIds,[sending.id]);
  assert.deepEqual(adopted.adoptTurn,{threadId:'native-thread',turnId:'native-turn'});

  // Measure the exact production statements with SQLite's VM progress handler. The SQL
  // comes from the two functions above, and the schema and fixture rows come from Bun.
  const section=(file:string,leader:string)=>Bun.file(new URL(`../src/${file}.ts`,import.meta.url)).text()
    .then(text=>text.split(leader)[1]);
  const adoptionSql=(await section('session-execution-host','private async settleUnsentSteering(')).split('`')[1];
  const orphanSql=await section('state','export function interruptOrphanedTurn(');
  const [turnUpdate,steeringUpdate]=[orphanSql.split('`')[3],orphanSql.split('`')[5]];
  assert.match(turnUpdate,/UPDATE turns SET status='interrupted'/);
  assert.match(steeringUpdate,/UPDATE turn_steering_messages/);
  const shape=join(scratch,'statements.json');
  writeFileSync(shape,JSON.stringify([adoptionSql,turnUpdate,steeringUpdate]));
  const measure=()=>{
    const result=Bun.spawnSync(['python3','-c',`
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute('PRAGMA foreign_keys=ON')
db.execute('BEGIN')
turn = int(sys.argv[3])
statements = list(zip(json.load(open(sys.argv[2])), [(turn,), ('orphan', 'orphan', turn), ('orphan', turn)]))
db.execute('SAVEPOINT warm')
for sql, args in statements:
    db.execute(sql, args).fetchall()
db.execute('ROLLBACK TO warm')
db.execute('RELEASE warm')
count = 0
def step():
    global count
    count += 1
    return 0
steps = []
for sql, args in statements:
    count = 0
    db.set_progress_handler(step, 1)
    db.execute(sql, args).fetchall()
    db.set_progress_handler(None, 0)
    steps.append(count)
assert db.execute('SELECT status FROM turn_steering_messages WHERE id=?', (int(sys.argv[4]),)).fetchone() == ('ambiguous',)
assert db.execute('SELECT event_id FROM startup_attention').fetchall() == [('attention:parent:1',)]
db.rollback()
print(json.dumps(steps))
`,join(scratch,'state.db'),shape,String(turnId),String(sending.steering_id)],{stdout:'pipe',stderr:'pipe'});
    assert.equal(result.exitCode,0,result.stderr.toString());
    return JSON.parse(result.stdout.toString()) as number[];
  };
  const addHistory=(from:number,through:number)=>db.transaction(()=>{
    const steer=db.query(`INSERT INTO turn_steering_messages(turn_id,user_text,replay_text,status,accepted_input_id)
      VALUES(?,'history','history','sent',?)`);
    const place=db.query('UPDATE session_inputs SET turn_id=?,steering_id=? WHERE id=?');
    for(let i=from;i<through;i++){
      const input=retain(`sent-history-${i}`,worker.id);
      const id=steer.run(turnId,input.id).lastInsertRowid;
      place.run(turnId,id,input.id);
    }
  })();
  addHistory(0,100);
  const small=measure();
  addHistory(100,10000);
  const large=measure();
  assert.deepEqual(large,small);
  assert(state.interruptOrphanedTurn(turnId,'old-owner','orphan fixture'));
  assert.equal((db.query('SELECT status FROM turn_steering_messages WHERE id=?').get(sending.steering_id) as {status:string}).status,'ambiguous');
  assert.deepEqual(db.query('SELECT event_id FROM startup_attention').all(),[{event_id:'attention:parent:1'}]);
  console.log(`Adoption lookup / orphan turn update / orphan steering update VM steps at 100 and 10,000 sent attempts: ${small.join(' / ')} → ${large.join(' / ')}.`);
}

try {
  await checkPeerReminder(false);
  await checkPeerReminder(true);
  await checkAdoptionScaling();
} finally {
  db.close();
  rmSync(scratch,{recursive:true,force:true});
}
