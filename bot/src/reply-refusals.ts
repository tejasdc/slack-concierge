import {db} from './state';
import {recordSessionEvent} from './session-inputs';

export function recordReplyRefusal(input:{sessionId:number;requestId:string;actionId:string;inputId?:string|null;runId?:string|null;reason:string}) {
  const {sessionId,requestId,actionId,inputId,runId,reason}=input;
  recordSessionEvent({eventId:`reply-refused:${JSON.stringify([requestId,inputId??null,actionId])}`,
    sessionId,inputId,kind:'reply_refused',payload:{requestId,actionId,inputId,runId,reason}});
}

export function replyRefusals(sessionId:number,requestId:string) {
  return db.query(`SELECT event_id,created_at,payload_json FROM session_owner_events
    WHERE session_id=? AND kind='reply_refused' AND json_extract(payload_json,'$.requestId')=?
    ORDER BY sequence`).all(sessionId,requestId).map(row=>{
      const event=row as {event_id:string;created_at:string;payload_json:string};
      return {eventId:event.event_id,createdAtUtc:event.created_at,...JSON.parse(event.payload_json)};
    });
}
