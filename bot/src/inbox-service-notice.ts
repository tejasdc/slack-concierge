export const INBOX_DIALOGUE_VISIBILITY_VERSION = 3;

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
export const serviceNoticeSql = `input.origin IS 'service' AND (
  ${notice('input')}
  OR (${handoff('input')} AND EXISTS (
    WITH RECURSIVE originals(id,scope,action_id,payload_json,request_id) AS (
      SELECT id,scope,action_id,payload_json,request_id FROM session_inputs
        WHERE id=input.action_id AND origin='service'
      UNION
      SELECT parent.id,parent.scope,parent.action_id,parent.payload_json,parent.request_id
        FROM originals child JOIN session_inputs parent ON parent.id=child.action_id
        WHERE parent.origin='service' AND ${handoff('child')}
    )
    SELECT 1 FROM originals original WHERE ${notice('original')}
  ))
)`;

// An explicit post remains a thread message even when authored during upkeep.
export const privateServiceDialogueSql = `event.kind IN ('accepted','result') AND (${serviceNoticeSql})`;
