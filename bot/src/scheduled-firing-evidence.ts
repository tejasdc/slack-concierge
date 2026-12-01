import type {Database} from 'bun:sqlite';
import {TURN_STATE} from './session-receipt-state';

/**
 * What an agent reading another session's context needs so it never mistakes one run for another.
 *
 * A session view's `timing` is the session's latest (or running) run, whatever started it. On
 * 2026-12-01 an agent read the nightly review session's timing, saw a 40-second run at 2:04 AM and
 * reported the nightly review had run for 40 seconds; that run was a repair return, and the
 * scheduled review itself (saved-repeat:12834:32) had run 06:00–06:57 UTC and answered. This
 * names the run the timing describes, and reports the most recent scheduled firing and its result
 * as their own record, read from the firing's turn rather than from whatever ran last.
 *
 * Execution, answer text and the run's own declared outcome are separate facts, and none of them
 * is a verdict that the job's work succeeded: a finished run with prose can still declare failure
 * or report partial coverage (2026-12-01 review of this read). So this reports `execution` (how the
 * provider run ended), `answerText` (whether it left any), `declaredOutcome` (the exact outcome
 * the run declared for its input, or null) and no success flag. A schedule that has not fired has
 * `lastScheduledFiring:null`; booked firings skipped before the next one are `missedSinceLast`.
 */
export type FiringTurn={id:number;status:string;accepted_input_id:string|null;native_run_id:string|null;saved_root_id:number|null;
  saved_sequence:number|null;saved_fire_at_ms:number|null;started_at:string|null;provider_started_at:string|null;provider_input_acknowledged_at:string|null;ended_at:string|null;provider_duration_ms:number|null;
  answer_length:number|null;agent_text_head:string|null};
export type TimedTurn={id:number;accepted_input_id:string|null;native_run_id:string|null;saved_kind:string|null;saved_sequence:number|null;started_at:string|null};

const iso=(value:string|null)=>value?new Date(value.includes('T')?value:value+'Z').toISOString():null;

export function timingRunView(timing:{startedAt:string|null}|null,timed:TimedTurn|null) {
  if(!timing)return null;
  // Provider work observed outside Concierge has no owner run; say so instead of borrowing one.
  if(!timed||iso(timed.started_at)!==timing.startedAt)
    return {describes:'provider work observed outside a Concierge run',runId:null,inputId:null,scheduledFiring:null};
  return {describes:'the latest run in this session, whatever started it; a scheduled firing is reported separately in lastScheduledFiring',
    runId:timed.native_run_id,inputId:timed.accepted_input_id,scheduledFiring:timed.saved_kind==='scheduled'?{sequence:timed.saved_sequence}:null};
}

export type DeclaredOutcome={outcome:string|null;summary:string|null;question:string|null;inputId:string|null}|null;
const clip=(text:unknown)=>typeof text==='string'&&text.trim()?text.trim().slice(0,300):null;

export function lastScheduledFiringView(firing:FiringTurn|null,nextQueuedSequence:number|null,declared:DeclaredOutcome=null) {
  if(!firing)return null;
  const execution=TURN_STATE[firing.status]??firing.status;
  return {inputId:firing.accepted_input_id,runId:firing.native_run_id,sequence:firing.saved_sequence,
    dueAt:firing.saved_fire_at_ms===null?null:new Date(firing.saved_fire_at_ms).toISOString(),
    // A booked firing's turn row is created when the previous firing leaves the queue, so its
    // started_at can be a day before the run (2026-12-01: Nov 30 06:00 for the Dec 1 06:00 firing).
    // The run started when the provider started it.
    startedAt:iso(firing.provider_started_at??firing.provider_input_acknowledged_at),endedAt:iso(firing.ended_at),workMs:firing.provider_duration_ms,
    execution,answerText:(firing.answer_length??0)>0?'present':'absent',
    declaredOutcome:declared,
    executionReason:firing.status==='done'?null:firing.agent_text_head?.trim()||null,
    missedSinceLast:nextQueuedSequence!==null&&firing.saved_sequence!==null?Math.max(0,nextQueuedSequence-firing.saved_sequence-1):null};
}

export function scheduledFiringEvidence(source:Database,sessionId:number,timing:{startedAt:string|null}|null,runId:string|null) {
  const timed=runId?source.query(`SELECT id,accepted_input_id,native_run_id,saved_kind,saved_sequence,started_at FROM turns
    WHERE session_id=? AND native_run_id=?`).get(sessionId,runId) as TimedTurn|null:null;
  const firing=source.query(`SELECT id,status,accepted_input_id,native_run_id,saved_root_id,saved_sequence,saved_fire_at_ms,started_at,provider_started_at,
      provider_input_acknowledged_at,ended_at,provider_duration_ms,length(agent_text) AS answer_length,substr(agent_text,1,300) AS agent_text_head
    FROM turns WHERE session_id=? AND saved_kind='scheduled' AND status<>'queued' ORDER BY id DESC LIMIT 1`).get(sessionId) as FiringTurn|null;
  const next=firing?.saved_root_id?source.query(`SELECT saved_sequence FROM turns WHERE saved_root_id=? AND status='queued'
    ORDER BY saved_sequence DESC LIMIT 1`).get(firing.saved_root_id) as {saved_sequence:number}|null:null;
  const event=firing?source.query(`SELECT payload_json FROM session_owner_events WHERE turn_id=? AND kind='turn_outcome'
    ORDER BY sequence DESC LIMIT 1`).get(firing.id) as {payload_json:string}|null:null;
  const payload=event?JSON.parse(event.payload_json):null;
  const declared=payload?{outcome:clip(payload.outcome),summary:clip(payload.summary),question:clip(payload.question),
    inputId:clip(payload.inputId)}:null;
  return {timing:timingRunView(timing,timed),lastScheduledFiring:lastScheduledFiringView(firing,next?.saved_sequence??null,declared)};
}
