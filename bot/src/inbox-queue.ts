import type {Database} from 'bun:sqlite';
import {CAPTURES_ENTER_ROUTER_SQL} from './inbox-producer-sources';
import {signInHoldSentence,signInHoldView} from './signin-hold-view';

export type WaitingInboxInput={inputId:string;captureId:string|null;text:string;createdAt:string;position:number;origin:'human'|'agent'|'service';
  /** `awaiting_routing`: a provider turned it away or it is being retried, and nobody has read it yet. */
  state:'waiting'|'awaiting_routing';reason:string|null};
type Row={turn_id:number;queue_priority:number;input_id:string;capture_id:string|null;text:string;created_at:string;origin:'human'|'agent'|'service';
  failure:string|null;attempted:number};

/**
 * Queued Inbox work no agent has read: never admitted, requeued before the provider acknowledged it,
 * or refused for sign-in with proof it did no work. On Dec 2 2026 captures requeued after a sign-in
 * refusal carried an admission mark and left this list while nobody had read them.
 */
const UNACKNOWLEDGED_SQL=`turn.provider_input_acknowledged_at IS NULL AND turn.provider_turn_id IS NULL
    AND ((turn.provider_admission_intended_at IS NULL AND turn.provider_started_at IS NULL)
      OR turn.dispatch_failure_class IN ('auth_wait','backoff','usage_wait'))`;
const PROVEN_UNREAD_SQL=`EXISTS (SELECT 1 FROM signin_held_turns held WHERE held.turn_id=turn.id AND held.dispatch_attempt=turn.dispatch_attempt AND held.zero_work=1)`;
const migrated=new WeakSet<Database>();
/** A reader can meet a ledger the owner has not migrated yet; it then has no sign-in proofs to add. */
function unreadSql(source:Database):string {
  if(!migrated.has(source)&&source.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='signin_held_turns'").get())migrated.add(source);
  return migrated.has(source)?`(${UNACKNOWLEDGED_SQL} OR ${PROVEN_UNREAD_SQL})`:`(${UNACKNOWLEDGED_SQL})`;
}

const PLAIN_REASONS:Readonly<Record<string,string>>={usage_wait:'Waiting for provider usage to free up.',backoff:'Retrying after a provider problem.'};

function position(cursor:string|null):{priority:number;id:number;position:number}|null {
  if(!cursor)return null;
  try {
    const value=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));
    if(Array.isArray(value)&&value.length===3&&value.every(item=>Number.isSafeInteger(item)&&item>=0))
      return {priority:value[0],id:value[1],position:value[2]};
  } catch {}
  throw new Error('Invalid Inbox queue position.');
}

/** Exact retained human inputs and attributed outside captures still waiting for provider admission. */
export function inboxQueuePage(source:Database,sessionId:number,cursor:string|null=null,limit=50) {
  const after=position(cursor),size=Math.max(1,Math.min(50,Math.trunc(limit)));
  const rows=source.query(`SELECT turn.id AS turn_id,turn.queue_priority,input.id AS input_id,
      json_extract(input.payload_json,'$.capture.id') AS capture_id,
      substr(json_extract(input.payload_json,'$.text'),1,180) AS text,input.created_at,input.origin,
      turn.dispatch_failure_class AS failure,turn.dispatch_attempt AS attempted
    FROM turns turn JOIN session_inputs input ON input.id=turn.accepted_input_id
    WHERE turn.session_id=? AND turn.status='queued' AND turn.turn_kind='native'
      AND turn.saved_kind IS NULL AND turn.owner_instance_id IS NULL
      AND ${unreadSql(source)}
      AND input.kind='input' AND ${CAPTURES_ENTER_ROUTER_SQL}
      AND input.steering_id IS NULL AND json_extract(coalesce(input.receipt_json,'{}'),'$.state') IS NULL
      AND (? IS NULL OR turn.queue_priority<? OR (turn.queue_priority=? AND turn.id>?))
    ORDER BY turn.queue_priority DESC,turn.id LIMIT ?`).all(sessionId,after?.priority??null,
      after?.priority??0,after?.priority??0,after?.id??0,size+1) as Row[];
  const page=rows.slice(0,size),offset=after?.position??0;
  const signIn=page.some(row=>row.failure==='auth_wait')
    ?signInHoldView(source,sessionId,(source.query('SELECT provider_id FROM sessions WHERE id=?').get(sessionId) as {provider_id:string}|null)?.provider_id??null,Date.now()):null;
  const items:WaitingInboxInput[]=page.map((row,index)=>{
    const reason=row.failure==='auth_wait'?signIn?signInHoldSentence(signIn):'Waiting for the account to sign in.'
      :row.failure?PLAIN_REASONS[row.failure]??null:null;
    // Later messages wait behind a held one and carry its reason.
    const held=reason??(signIn?signInHoldSentence(signIn):null);
    return {inputId:row.input_id,captureId:row.capture_id,text:row.text??'',createdAt:row.created_at,position:offset+index+1,origin:row.origin,
      state:held?'awaiting_routing' as const:'waiting' as const,reason:held};
  });
  const last=page.at(-1);
  const nextCursor=rows.length>size&&last
    ?Buffer.from(JSON.stringify([last.queue_priority,last.turn_id,offset+page.length])).toString('base64url'):null;
  const active=source.query(`SELECT turn.native_run_id AS run_id,turn.accepted_input_id AS input_id
    FROM turns turn WHERE turn.session_id=? AND turn.status='running' AND turn.stop_requested_at IS NULL
      AND turn.provider_input_acknowledged_at IS NOT NULL
    ORDER BY turn.id DESC LIMIT 1`).get(sessionId) as {run_id:string;input_id:string|null}|null;
  return {items,nextCursor,active:active?{runId:active.run_id,inputId:active.input_id}:null};
}
