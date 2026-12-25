import type {Database} from 'bun:sqlite';
import {threadOnlyReturnInputSql} from './inbox-request-root';

export const RETURN_REMINDERS_SINCE_MS=1790138700000; // 2026-09-23T04:45:00Z

const sources=[
  {source:'local',events:'session_communication_events',requests:'session_communication_requests',requestFilter:'AND request.source_input_id IS NOT NULL'},
  {source:'peer',events:'session_peer_events',requests:'session_peer_requests',requestFilter:''},
] as const;

/** Pending audits track the exact receiving input and return event, never a request replay. */
export function initializeReturnAuditObligations(db:Database) {
  const migration='pending-return-audit-v1';
  const candidates=(spec:typeof sources[number],condition:string)=>`
    SELECT '${spec.source}',event.event_id,event.rowid,input.id
    FROM session_inputs input
    JOIN turns turn ON turn.id=input.turn_id
    JOIN ${spec.events} event ON event.accepted_input_id=input.id
    JOIN ${spec.requests} request ON request.request_id=event.request_id
    WHERE ${condition} AND event.created_at_ms>=${RETURN_REMINDERS_SINCE_MS}
      AND (event.kind='final' AND request.outcome IS NOT NULL OR json_extract(event.payload_json,'$.stalled')=1)
      AND turn.status IN ('error','parked') AND turn.input_context_received_by_turn_id IS NULL
      AND NOT (${threadOnlyReturnInputSql('input')}) ${spec.requestFilter}
      AND NOT EXISTS (SELECT 1 FROM session_owner_events notice WHERE notice.input_id=input.id
        AND notice.kind='turn_outcome' AND notice.event_id GLOB 'return_unhandled:*')
      AND NOT EXISTS (SELECT 1 FROM session_owner_events notice WHERE notice.event_id='return_unhandled:' || event.event_id)`;
  const refresh=(condition:string)=>`DELETE FROM pending_return_audit
      WHERE input_id IN (SELECT input.id FROM session_inputs input WHERE ${condition});
    ${sources.map(spec=>`INSERT INTO pending_return_audit(source,event_id,event_position,input_id) ${candidates(spec,condition)};`).join('\n')}`;
  db.exec(`CREATE TABLE IF NOT EXISTS pending_return_audit(
    source TEXT NOT NULL,event_id TEXT NOT NULL,event_position INTEGER NOT NULL,
    input_id TEXT NOT NULL REFERENCES session_inputs(id) ON DELETE CASCADE,
    PRIMARY KEY(source,event_id)
  );
  CREATE INDEX IF NOT EXISTS pending_return_audit_position ON pending_return_audit(source,event_position,event_id);
  CREATE INDEX IF NOT EXISTS pending_return_audit_input ON pending_return_audit(input_id);
  CREATE INDEX IF NOT EXISTS pending_return_audit_event ON pending_return_audit(event_id);
  CREATE TRIGGER IF NOT EXISTS pending_return_turn_update AFTER UPDATE OF status,input_context_received_by_turn_id ON turns
    WHEN (OLD.status IS NOT NEW.status OR OLD.input_context_received_by_turn_id IS NOT NEW.input_context_received_by_turn_id)
      AND (OLD.status IN ('error','parked') OR NEW.status IN ('error','parked'))
    BEGIN ${refresh('input.turn_id=NEW.id')} END;
  CREATE TRIGGER IF NOT EXISTS pending_return_input_update AFTER UPDATE OF turn_id,session_id,request_id,origin ON session_inputs
    WHEN OLD.turn_id IS NOT NEW.turn_id OR OLD.session_id IS NOT NEW.session_id OR OLD.request_id IS NOT NEW.request_id OR OLD.origin IS NOT NEW.origin
    BEGIN ${refresh('input.id=NEW.id')} END;
  CREATE TRIGGER IF NOT EXISTS pending_return_recorded AFTER INSERT ON session_owner_events
    WHEN NEW.kind='turn_outcome' AND NEW.event_id GLOB 'return_unhandled:*'
    BEGIN DELETE FROM pending_return_audit WHERE input_id=NEW.input_id OR input_id IN
      (SELECT input_id FROM pending_return_audit WHERE event_id=substr(NEW.event_id,length('return_unhandled:')+1)); END;`);
  for(const spec of sources) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS pending_return_${spec.source}_event_insert AFTER INSERT ON ${spec.events}
      WHEN NEW.accepted_input_id IS NOT NULL BEGIN ${refresh('input.id=NEW.accepted_input_id')} END;
    CREATE TRIGGER IF NOT EXISTS pending_return_${spec.source}_event_update
      AFTER UPDATE OF accepted_input_id,payload_json,kind,created_at_ms ON ${spec.events}
      WHEN OLD.accepted_input_id IS NOT NULL OR NEW.accepted_input_id IS NOT NULL
      BEGIN ${refresh('input.id IN (OLD.accepted_input_id,NEW.accepted_input_id)')} END;
    CREATE TRIGGER IF NOT EXISTS pending_return_${spec.source}_event_delete AFTER DELETE ON ${spec.events}
      WHEN OLD.accepted_input_id IS NOT NULL BEGIN ${refresh('input.id=OLD.accepted_input_id')} END;
    CREATE TRIGGER IF NOT EXISTS pending_return_${spec.source}_request_update
      AFTER UPDATE OF outcome,source_session_id,source_input_id,thread_root_input_id,payload_json ON ${spec.requests}
      BEGIN ${refresh(`input.id IN (SELECT accepted_input_id FROM ${spec.events} WHERE request_id=NEW.request_id AND accepted_input_id IS NOT NULL)`)} END;`);
  }
  if(db.query('SELECT 1 FROM ledger_data_migrations WHERE name=?').get(migration))return;
  db.exec(refresh("input.turn_id IN (SELECT id FROM turns WHERE status IN ('error','parked') AND input_context_received_by_turn_id IS NULL)"));
  db.query('INSERT INTO ledger_data_migrations(name) VALUES (?)').run(migration);
}
