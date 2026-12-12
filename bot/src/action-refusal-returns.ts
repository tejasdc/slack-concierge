import {createHash} from 'node:crypto';
import {db} from './state';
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
 * Uncertain outcomes (no answer, a deadline, a conflict) are not refusals and never come here.
 */
export const ACTION_REFUSAL_PREFIX='action-refused:';
export const RESOLUTIONS=['corrected','challenged','stops'] as const;
export type RefusalResolution=typeof RESOLUTIONS[number];
const CHALLENGE_EVIDENCE=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\[decision:\s*[a-z0-9-]+\]/i;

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

function refusalText(inputId:string,action:RefusedAction) {
  const reason=action.reason.trim().slice(0,1200)||'No reason was given.';
  return [
    `${action.refusedBy} refused an action you already took, after your command had returned: ${action.kind} for ${action.target} (your action ID ${action.actionId}).`,
    `Reason given: ${reason}`,
    'Nothing was resent and nothing was retried. This is feedback for your exact action, not a new request.',
    'Resolve it before you end your turn. Either correct it with a new action ID; or challenge it by raising the evidence with whoever owns this boundary (router-actions.sh report with the request or decision that says it should be accepted, or sessions ask to the refusing session) and citing that request ID or [decision: <id>]; or explain why this boundary legitimately stops the action. Then record which:',
    `router-actions.sh sessions refusal-resolve '${inputId}' --resolution corrected|challenged|stops --source-input <this input> --source-run <this run> --action-id <stable-id> -- '<what you did, or the evidence, or why it stops>'`,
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
  if(getAcceptedSessionInput(inputId))return inputId;
  admit({sessionId:action.sessionId,inputId,origin:'service',sourceInputId:source.id,sourceRunId:action.source.runId,requestId:inputId,
    text:refusalText(inputId,action),threadReplyNotRequired:true,
    actionRefusal:{version:1,kind:action.kind,actionId:action.actionId,target:action.target,refusedBy:action.refusedBy,reason:action.reason.slice(0,1200)}});
  return inputId;
}

/** Refusals this session has been shown and not yet resolved; the Stop check holds the turn on them. */
export function pendingActionRefusals(sessionId:number,source:{inputId:string;runId:string}):string[] {
  const rows=db.query(`SELECT input.id,input.payload_json FROM session_inputs input
    WHERE input.id>=? AND input.id<? AND input.session_id=? AND input.origin='service'
      AND NOT EXISTS (SELECT 1 FROM session_owner_events event WHERE event.event_id='action-refusal-resolved:'||input.id)
    ORDER BY input.rowid`).all(ACTION_REFUSAL_PREFIX,ACTION_REFUSAL_PREFIX.slice(0,-1)+';',sessionId) as {id:string;payload_json:string}[];
  return rows.filter(row=>handedToARun(row.id)).map(row=>{
    const refusal=JSON.parse(row.payload_json).actionRefusal??{};
    return `You cannot end this turn while a refused action of yours is unresolved: ${refusal.kind??'an action'} for ${refusal.target??'its target'} (action ${refusal.actionId??'unknown'}) was refused by ${refusal.refusedBy??'Concierge'}: ${JSON.stringify(String(refusal.reason??''))}. Correct it, challenge it with request or decision evidence, or explain why the boundary stops it, then run: router-actions.sh sessions refusal-resolve '${row.id}' --resolution corrected|challenged|stops --source-input '${source.inputId}' --source-run '${source.runId}' --action-id 'resolve-${row.id.slice(ACTION_REFUSAL_PREFIX.length,ACTION_REFUSAL_PREFIX.length+8)}' -- '<what you did, or the evidence, or why it stops>'`;
  });
}

/** The agent's answer to one refusal. The first resolution stands; a retry returns it. */
export function resolveActionRefusal(input:{sessionId:number;actorInputId:string;actorRunId:string;actionId:string;refusalInputId:string;resolution:string;text:string}) {
  if(!input.refusalInputId.startsWith(ACTION_REFUSAL_PREFIX))throw new Error('Name the exact refused-action input you were given.');
  const refusal=getAcceptedSessionInput(input.refusalInputId);
  if(!refusal||refusal.session_id!==input.sessionId||refusal.origin!=='service')throw new Error('That refused action does not belong to this session.');
  if(!(RESOLUTIONS as readonly string[]).includes(input.resolution))throw new Error('--resolution takes corrected, challenged or stops.');
  const text=input.text.trim();
  if(text.length<12)throw new Error('Say what you corrected, the request or decision evidence for your challenge, or why the boundary stops this action.');
  // A challenge has to reach whoever owns the boundary, so it cites where it was raised and why.
  if(input.resolution==='challenged'&&!CHALLENGE_EVIDENCE.test(text))
    throw new Error('A challenge cites its evidence: the request ID of the report or ask that raised it (router-actions.sh report …, or sessions ask to the refusing side) or a [decision: <id>] that says the action should be accepted.');
  const eventId=`action-refusal-resolved:${input.refusalInputId}`;
  const prior=db.query('SELECT payload_json FROM session_owner_events WHERE event_id=?').get(eventId) as {payload_json:string}|null;
  if(prior)return {resolved:true,duplicate:true,...JSON.parse(prior.payload_json)};
  const payload={refusalInputId:input.refusalInputId,resolution:input.resolution,text:text.slice(0,4000),
    actionId:input.actionId,sourceInputId:input.actorInputId,sourceRunId:input.actorRunId,action:JSON.parse(refusal.payload_json).actionRefusal??null};
  recordSessionEvent({eventId,sessionId:input.sessionId,inputId:input.actorInputId,kind:'action_refusal_resolved',payload});
  return {resolved:true,...payload};
}
