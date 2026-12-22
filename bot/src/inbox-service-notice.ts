import type {Database} from "bun:sqlite";

export const INBOX_DIALOGUE_VISIBILITY_VERSION = 3;

const answeredInputSql = (turnId: string, openingInput: string) => `COALESCE(
  (SELECT accepted_input_id FROM turn_steering_messages
    WHERE turn_id=${turnId} AND status='sent' AND accepted_input_id IS NOT NULL ORDER BY id DESC LIMIT 1),
  ${openingInput})`;

export function answeredTurnInput(db: Database, turnId: number, openingInputId: string): string {
  return (db.query(`SELECT ${answeredInputSql("?", "?")} AS id`).get(turnId, openingInputId) as {id:string}).id;
}


const noticePrefixes = [
  'thread-upkeep:', 'unfiled-wake:', 'request-reminder:', 'question-reminder:',
  'question-todo-done:', 'direct-todo-done:', 'question-returned:', 'handoff-notice:',
  'background-job:', 'update-wait:', 'area-theme:',
];

const notice = (alias: string) => `(
  json_extract(${alias}.payload_json,'$.threadReplyNotRequired') IS 1
  OR json_extract(${alias}.payload_json,'$.alreadyPostedInThread') IS 1
  OR ${noticePrefixes.map(prefix => `${alias}.id GLOB '${prefix}*'`).join(' OR ')}
  OR (${alias}.id GLOB 'return:*' AND (
    EXISTS (SELECT 1 FROM session_communication_events event
      WHERE event.event_id=substr(${alias}.id,8) AND event.request_id=${alias}.request_id AND event.kind='overdue')
    OR EXISTS (SELECT 1 FROM session_peer_events event
      WHERE event.event_id=substr(${alias}.id,8) AND event.request_id=${alias}.request_id AND event.kind='overdue')
  ))
)`;

const handoff = (alias: string) => `${alias}.scope GLOB 'handoff:*' AND ${alias}.id GLOB 'handoff-input:*'`;

// Use owner identity for retained notices. A handoff can copy an older input
// without a mark, so resolve its exact original and guard against cycles.
const noticeInputSql = (input: string) => `${input}.origin IS 'service' AND (
  ${notice(input)}
  OR (${handoff(input)} AND EXISTS (
    WITH RECURSIVE originals(id,scope,action_id,payload_json,request_id) AS (
      SELECT id,scope,action_id,payload_json,request_id FROM session_inputs
        WHERE id=${input}.action_id AND origin='service'
      UNION
      SELECT parent.id,parent.scope,parent.action_id,parent.payload_json,parent.request_id
        FROM originals child JOIN session_inputs parent ON parent.id=child.action_id
        WHERE parent.origin='service' AND ${handoff('child')}
    )
    SELECT 1 FROM originals original WHERE ${notice('original')}
  ))
)`;

export const serviceNoticeSql = noticeInputSql("input");

// The owner stores a result under its opening input. If upkeep was interrupted
// by an acknowledged message, the final answer belongs to that message.
export const inboxDialogueInputJoins = `LEFT JOIN session_inputs opening ON opening.id=event.input_id
  LEFT JOIN session_inputs answered ON answered.id=CASE WHEN event.kind='result'
    THEN ${answeredInputSql("event.turn_id", "event.input_id")} END
  LEFT JOIN session_inputs input ON input.id=CASE
    WHEN answered.id IS NOT NULL AND ((${noticeInputSql("opening")}) OR (${noticeInputSql("answered")}))
      THEN answered.id
    ELSE event.input_id END`;

export function inboxResultInput(db: Database, turnId: number, openingInputId: string): string {
  const answered = answeredTurnInput(db, turnId, openingInputId);
  if(answered===openingInputId)return openingInputId;
  const privateInput = db.query(`SELECT 1 FROM session_inputs input WHERE input.id IN (?,?) AND (${serviceNoticeSql})`).get(openingInputId,answered);
  return privateInput ? answered : openingInputId;
}

export function inboxVisibilityReady(db: Database): boolean {
  const state = db.query("SELECT * FROM presentation_message_meta WHERE singleton=1").get() as
    {routing_result_visibility_version?:number;dialogue_visibility_source_head?:number;source_head:number}|null;
  return !!state && (state.routing_result_visibility_version??0)>=INBOX_DIALOGUE_VISIBILITY_VERSION
    && state.dialogue_visibility_source_head===state.source_head;
}

// An explicit post remains a thread message even when authored during upkeep.
export const privateServiceDialogueSql = `event.kind IN ('accepted','result') AND (${serviceNoticeSql})`;
