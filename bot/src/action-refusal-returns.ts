import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {db} from './state';
import {log,errorFields} from './log';
import {getAcceptedSessionInput,handedToARun,nativeRunId,recordSessionEvent} from './session-inputs';
import type {OwnerAdmission} from './session-owner';

/**
 * An agent action that Concierge accepted, and that a later step definitively refused after the
 * agent's command had already returned, comes back to the agent that took it. A refusal the
 * command itself printed is already in front of the agent, so it never comes through here.
 *
 * Tejas, 2026-12-12: "Any action that the agent is doing is refused, the agent should be known,
 * an agent should fight back ... The whole reason for refusal and like, you know, systems are so
 * that we guide and steer the agent. not for them to sit on their fucking asses."
 *
 * The return is one service input per refused action, bound to the exact input and run that took
 * it, so it carries that work's authority and nothing more. It never resends the action. The
 * owed-replies Stop check then holds every later turn of that session until the agent resolves it.
 * Uncertain outcomes (no answer, a deadline, a conflict, a send that may have arrived) are not
 * refusals and never come here. Producers: peer reply forwarding (`session-peers.ts`) and the
 * phone notification courier's feedback (`attention-delivery-failure.ts`, its own input identity).
 */
export const ACTION_REFUSAL_PREFIX='action-refused:';
/** Every input identity family a producer admits refusals under; each carries `actionRefusal`. */
const REFUSAL_INPUT_PREFIXES=[ACTION_REFUSAL_PREFIX,'attention-delivery-failure:'];
export const RESOLUTIONS=['corrected','challenged','stops'] as const;
export type RefusalResolution=typeof RESOLUTIONS[number];

export type RefusedAction={
  /** Who acted: the exact accepted input and run that took the action. */
  sessionId:number;source:{inputId:string;runId:string};
  /** What was refused, in words an agent can act on, and its own identity. */
  kind:string;actionId:string;target:string;
  /** Who refused it and the exact reason they gave. */
  refusedBy:string;reason:string;
};

type Admit=(admission:OwnerAdmission)=>unknown;

export function actionRefusalInputId(action:Pick<RefusedAction,'sessionId'|'kind'|'actionId'|'target'>) {
  return ACTION_REFUSAL_PREFIX+createHash('sha256').update(JSON.stringify([action.sessionId,action.kind,action.target,action.actionId])).digest('hex').slice(0,40);
}

/** The one resolution instruction every producer appends. */
export function refusalResolveInstruction(inputId:string) {
  return [
    'Resolve it before you end your turn. Either correct it with a new action ID; or challenge it: send the evidence (this refusal ID and the request or [decision: <id>] that says it should be accepted) to whoever owns this boundary with sessions ask, and cite that request with --challenge-request; or explain why this boundary legitimately stops the action. Then record which:',
    `router-actions.sh sessions refusal-resolve '${inputId}' --resolution corrected|challenged|stops [--challenge-request <request-id you sent>] --source-input <this input> --source-run <this run> --action-id <stable-id> -- '<what you did, or the evidence, or why it stops>'`,
  ].join('\n');
}

function refusalText(inputId:string,action:RefusedAction) {
  const reason=action.reason.trim().slice(0,1200)||'No reason was given.';
  return [
    `${action.refusedBy} refused an action you already took, after your command had returned: ${action.kind} for ${action.target} (your action ID ${action.actionId.slice(0,200)}).`,
    `Reason given: ${reason}`,
    'Nothing was resent and nothing was retried. This is feedback for your exact action, not a new request.',
    refusalResolveInstruction(inputId),
  ].join('\n');
}

/**
 * Return one refused action to the agent that took it. Returns the feedback input ID, or null
 * when the retained source does not prove that this session took the action in that run.
 */
export function returnActionRefusal(admit:Admit,action:RefusedAction):string|null {
  const source=getAcceptedSessionInput(action.source.inputId);
  if(!source?.turn_id||source.session_id!==action.sessionId||nativeRunId(source.turn_id)!==action.source.runId)return null;
  const inputId=actionRefusalInputId(action);
  const prior=getAcceptedSessionInput(inputId);
  if(prior?.turn_id)return inputId;
  // A retained return whose dispatch did not finish is dispatched again with its exact stored words.
  const stored=prior?JSON.parse(prior.payload_json):null;
  admit({sessionId:action.sessionId,inputId,origin:'service',sourceInputId:source.id,sourceRunId:action.source.runId,requestId:inputId,
    text:stored?.text??refusalText(inputId,action),threadReplyNotRequired:true,
    actionRefusal:stored?.actionRefusal??{version:1,kind:action.kind,actionId:action.actionId.slice(0,200),target:action.target,refusedBy:action.refusedBy,reason:action.reason.slice(0,1200)}});
  return inputId;
}

/**
 * A retained command an agent submitted through its marked door (its body names the exact source
 * pair) that the owner later refused with a 4xx. Returns the feedback input, or null when the
 * command is not an agent's or its source does not prove the run. A 5xx never comes here: the
 * worker retries it with the same action identity because acceptance is unproven.
 */
/**
 * The owner's own semantic refusals (bad input, not permitted, conflicting state, gone, failed
 * dependency). 404 can be a route missing mid-update and 408/425/429 are timing, so those, like 5xx,
 * stay with the worker's same-identity handling and are never told as refused.
 */
const DEFINITIVE_COMMAND_STATUSES=new Set([400,403,409,410,422,424]);
type RetainedCommand={actionId:string;clientId?:string;door?:string;method:string;path:string;body:Record<string,unknown>};

/**
 * The agent source a retained command carries only where thnkr.ing's server stamped it: the
 * authenticated agent door's `__verifiedAgentSource` on session inputs (a browser-supplied one is
 * stripped first), and the device notification-reply route's own `agentSource` on its one-message
 * stream. Any other field or route is browser payload and never names an agent.
 */
export function commandAgentSource(command:RetainedCommand):{inputId:string;runId:string}|null {
  const pick=(value:unknown)=>{const pair=value as {inputId?:unknown;runId?:unknown}|null;
    return pair&&typeof pair==='object'&&typeof pair.inputId==='string'&&typeof pair.runId==='string'?{inputId:pair.inputId,runId:pair.runId}:null;};
  if(/^\/sessions\/v1\/sessions\/[^/]+\/inputs$/.test(command.path))return pick(command.body.__verifiedAgentSource);
  if(/^\/sessions\/v1\/sessions\/[^/]+\/notification-replies$/.test(command.path)&&command.door==='iPhone notification'
    &&command.actionId.startsWith('notification-reply:')&&command.clientId===command.actionId)return pick(command.body.agentSource);
  return null;
}

/**
 * A retained command an agent submitted through a server-stamped door that the owner later refused
 * with a 4xx. Returns the feedback input, or null when the command is not an agent's or its source
 * does not prove the run. A 5xx never comes here: the worker retries it with the same action
 * identity because acceptance is unproven. The return is durable before the command settles.
 */
export function returnCommandRefusal(admit:Admit,command:RetainedCommand,result:{status:number;value:unknown}):string|null {
  const marked=commandAgentSource(command);
  if(!marked||!DEFINITIVE_COMMAND_STATUSES.has(result.status))return null;
  const source=getAcceptedSessionInput(marked.inputId);
  if(!source)return null;
  const error=(result.value as {error?:{code?:unknown;message?:unknown}}|null)?.error;
  const code=typeof error?.code==='string'&&/^[A-Z0-9_]{1,80}$/.test(error.code)?error.code:`HTTP_${result.status}`;
  const message=typeof error?.message==='string'?error.message.replace(/\s+/g,' ').trim().slice(0,400):'';
  // An idempotency conflict means this action ID already has an accepted effect: never "refused".
  if(/IDEMPOTENCY/i.test(code)||/idempotency/i.test(message))return null;
  return returnActionRefusalDurably(admit,{sessionId:source.session_id,source:marked,
    kind:`${command.method} command`,actionId:command.actionId,target:command.path.split('?')[0]!.slice(0,200),
    refusedBy:'Concierge, when it delivered your retained command',reason:`${code} (HTTP ${result.status})${message?`: ${message}`:''}`});
}

/**
 * Return a refusal, or keep it in the ledger when admission fails now (a restart, a session that
 * cannot take input yet). The refused action itself is never retried; only its feedback is.
 */
export function returnActionRefusalDurably(admit:Admit,action:RefusedAction):string|null {
  const inputId=actionRefusalInputId(action);
  try {return returnActionRefusal(admit,action);}
  catch(error) {
    // Never let feedback custody fail the caller: a throw here would leave the refused command
    // unsettled and redelivered, replaying the action this module promises never to replay.
    try {
      db.query(`INSERT INTO action_refusal_returns_pending(input_id,action_json,error,created_at_ms) VALUES(?,?,?,?)
        ON CONFLICT(input_id) DO UPDATE SET attempts=attempts+1,error=excluded.error`)
        .run(inputId,JSON.stringify(action),error instanceof Error?error.message.slice(0,500):String(error).slice(0,500),Date.now());
    } catch(custody) {
      log('error','action_refusal_return_lost',{input_id:inputId,session_id:action.sessionId,action_id:action.actionId.slice(0,200),...errorFields(custody)});
      return null;
    }
    return inputId;
  }
}

/** Retry kept returns; a source that no longer proves the run is dropped with a log line by the caller. */
export function retryPendingActionRefusals(admit:Admit):{returned:string[];dropped:string[]} {
  const returned:string[]=[],dropped:string[]=[];
  for(const row of db.query('SELECT input_id,action_json FROM action_refusal_returns_pending ORDER BY created_at_ms LIMIT 50').all() as {input_id:string;action_json:string}[]){
    try {
      const done=returnActionRefusal(admit,JSON.parse(row.action_json) as RefusedAction);
      db.query('DELETE FROM action_refusal_returns_pending WHERE input_id=?').run(row.input_id);
      (done?returned:dropped).push(row.input_id);
    } catch(error) {
      db.query('UPDATE action_refusal_returns_pending SET attempts=attempts+1,error=? WHERE input_id=?')
        .run(error instanceof Error?error.message.slice(0,500):String(error).slice(0,500),row.input_id);
    }
  }
  return {returned,dropped};
}

function refusalRows(sessionId:number) {
  return REFUSAL_INPUT_PREFIXES.flatMap(prefix=>db.query(`SELECT input.id,input.payload_json FROM session_inputs input
    WHERE input.id>=? AND input.id<? AND input.session_id=? AND input.origin='service'
      AND json_extract(input.payload_json,'$.actionRefusal.version')=1
      AND NOT EXISTS (SELECT 1 FROM session_owner_events event WHERE event.event_id='action-refusal-resolved:'||input.id)
    ORDER BY input.rowid`).all(prefix,prefix.slice(0,-1)+';',sessionId) as {id:string;payload_json:string}[]);
}

/** Refusals this session has been shown and not yet resolved; the Stop check holds the turn on them. */
export function pendingActionRefusals(sessionId:number,source:{inputId:string;runId:string}):string[] {
  return refusalRows(sessionId).filter(row=>handedToARun(row.id)).map(row=>{
    const refusal=JSON.parse(row.payload_json).actionRefusal??{};
    return `You cannot end this turn while a refused action of yours is unresolved: ${refusal.kind??'an action'} for ${refusal.target??'its target'} (action ${refusal.actionId??'unknown'}) was refused by ${refusal.refusedBy??'Concierge'}: ${JSON.stringify(String(refusal.reason??''))}. Correct it, challenge it (send the evidence with sessions ask and cite that request), or explain why the boundary stops it, then run: router-actions.sh sessions refusal-resolve '${row.id}' --resolution corrected|challenged|stops [--challenge-request <request-id>] --source-input '${source.inputId}' --source-run '${source.runId}' --action-id 'resolve-${row.id.slice(row.id.indexOf(':')+1,row.id.indexOf(':')+9)}' -- '<what you did, or the evidence, or why it stops>'`;
  });
}

const DECISION_CITATION=/\[decision:\s*([a-z0-9][a-z0-9-]{0,120})\]/gi;
function decisionExists(id:string) {
  return existsSync(join(process.env.DECISION_RECORD_DIR??join(homedir(),'workspace','decision-record','decisions'),`${id}.md`));
}

/**
 * A challenge must reach someone who answers it: a request this same session sent after the refusal
 * reached it, which its recipient is held to answer. Any decision it cites must exist in his record.
 */
function verifyChallenge(sessionId:number,refusalInputId:string,refusalCreatedAt:string,requestId:string|undefined,text:string) {
  if(!requestId)throw new Error('A challenge names the request you sent with the evidence (--challenge-request <request-id>): ask whoever owns this boundary with sessions ask, citing the request or [decision: <id>] that says the action should be accepted.');
  const since=Date.parse(refusalCreatedAt.replace(' ','T')+(refusalCreatedAt.endsWith('Z')?'':'Z'));
  const sent=db.query(`SELECT created_at_ms,payload_json FROM session_communication_requests WHERE request_id=? AND source_session_id=?
      UNION ALL SELECT created_at_ms,payload_json FROM session_peer_requests WHERE request_id=? AND source_session_id=?`)
    .get(requestId,sessionId,requestId,sessionId) as {created_at_ms:number;payload_json:string}|null;
  if(!sent)throw new Error(`Request ${requestId} was not sent by this session; a challenge cites the ask that carries your evidence.`);
  if(!sent.payload_json.includes(refusalInputId))throw new Error(`Request ${requestId} does not name the refusal it challenges; include ${refusalInputId} and its evidence in the ask.`);
  if(Number.isFinite(since)&&sent.created_at_ms<since-1000)throw new Error(`Request ${requestId} predates this refusal; send the challenge after the refusal reached you.`);
  for(const [,id] of text.matchAll(DECISION_CITATION))
    if(!decisionExists(id!.toLowerCase()))throw new Error(`[decision: ${id}] is not in his decision record; cite an existing decision or none.`);
}

/** The agent's answer to one refusal. The first resolution stands; a retry returns it. */
export function resolveActionRefusal(input:{sessionId:number;actorInputId:string;actorRunId:string;actionId:string;refusalInputId:string;resolution:string;text:string;challengeRequestId?:string}) {
  if(!REFUSAL_INPUT_PREFIXES.some(prefix=>input.refusalInputId.startsWith(prefix)))throw new Error('Name the exact refused-action input you were given.');
  const refusal=getAcceptedSessionInput(input.refusalInputId);
  if(!refusal||refusal.session_id!==input.sessionId||refusal.origin!=='service'||!JSON.parse(refusal.payload_json).actionRefusal)
    throw new Error('That refused action does not belong to this session.');
  const eventId=`action-refusal-resolved:${input.refusalInputId}`;
  const prior=db.query('SELECT payload_json FROM session_owner_events WHERE event_id=?').get(eventId) as {payload_json:string}|null;
  if(prior)return {resolved:true,duplicate:true,...JSON.parse(prior.payload_json)};
  if(!(RESOLUTIONS as readonly string[]).includes(input.resolution))throw new Error('--resolution takes corrected, challenged or stops.');
  const text=input.text.trim();
  if(text.length<12)throw new Error('Say what you corrected, the request or decision evidence for your challenge, or why the boundary stops this action.');
  if(input.resolution==='challenged')verifyChallenge(input.sessionId,input.refusalInputId,refusal.created_at,input.challengeRequestId,text);
  else if(input.challengeRequestId)throw new Error('--challenge-request belongs only to a challenged resolution.');
  const payload={refusalInputId:input.refusalInputId,resolution:input.resolution,text:text.slice(0,4000),
    ...(input.challengeRequestId?{challengeRequestId:input.challengeRequestId}:{}),
    actionId:input.actionId,sourceInputId:input.actorInputId,sourceRunId:input.actorRunId,action:JSON.parse(refusal.payload_json).actionRefusal};
  recordSessionEvent({eventId,sessionId:input.sessionId,inputId:input.actorInputId,kind:'action_refusal_resolved',payload});
  return {resolved:true,...payload};
}
