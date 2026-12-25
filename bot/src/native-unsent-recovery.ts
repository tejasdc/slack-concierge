import type {Database} from 'bun:sqlite';

// An answer, cancel notice, or other service input can carry the same request ID.
// Only the request's exact recipient input is revoked by settling that request.
export const settledRequestTargetSql=(input:string)=>`(
  EXISTS (SELECT 1 FROM session_communication_requests r WHERE r.request_id=${input}.request_id AND r.target_input_id=${input}.id AND r.outcome IS NOT NULL)
  OR EXISTS (SELECT 1 FROM session_external_requests r WHERE r.request_id=${input}.request_id AND r.target_input_id=${input}.id AND r.outcome IS NOT NULL)
  OR EXISTS (SELECT 1 FROM session_peer_deliveries r WHERE r.request_id=${input}.request_id AND r.target_input_id=${input}.id AND r.closed_at_ms IS NOT NULL)
)`;

// Unlike the cancellation notice, the prompt reminder depends on an open ask.
export const obsoletePromptReminderSql=(input:string)=>`(
  ${input}.origin='service' AND ${input}.id='question-reminder:' || ${input}.request_id AND (
    EXISTS (SELECT 1 FROM session_communication_requests r WHERE r.request_id=${input}.request_id
      AND (r.outcome IS NOT NULL OR r.prompt_answered_at_ms IS NOT NULL))
    OR EXISTS (SELECT 1 FROM session_peer_deliveries r WHERE r.request_id=${input}.request_id
      AND r.closed_at_ms IS NOT NULL)
  )
)`;
export const nativeRecoveryBlockedSql=(input:string)=>`(${settledRequestTargetSql(input)} OR ${obsoletePromptReminderSql(input)})`;

// Keep only the latest definitely-unsent attempt while its exact input still needs placement.
// The ledger maintains this across writes by either the native owner or a surviving host.
export function initializeNativeUnsentRecovery(db:Database) {
  const placement=`json_extract(input.receipt_json,'$.state') IS NULL
    AND (input.steering_id=steering.id OR input.steering_id IS NULL AND input.turn_id IS NULL)
    AND NOT ${nativeRecoveryBlockedSql('input')}`;
  const latest=`(SELECT MAX(latest.id) FROM turn_steering_messages latest WHERE latest.accepted_input_id=input.id)`;
  const eligible=(inputId:string)=>`SELECT input.id,input.session_id,steering.id
    FROM session_inputs input
    JOIN turn_steering_messages steering ON steering.id=${latest}
    WHERE input.id=${inputId}
      AND steering.status='failed' AND steering.provider_sent_at IS NULL
      AND ${placement}`;
  const refresh=(id:string)=>`DELETE FROM native_unsent_recovery WHERE input_id=${id};
    INSERT INTO native_unsent_recovery(input_id,session_id,steering_id) ${eligible(id)};`;
  const migration='native-unsent-target-custody-v2';
  const upgrade=!db.query('SELECT 1 FROM ledger_data_migrations WHERE name=?').get(migration);
  const reminderMigration='native-unsent-prompt-reminder-custody-v1';
  const upgradeReminder=!db.query('SELECT 1 FROM ledger_data_migrations WHERE name=?').get(reminderMigration);
  if(upgrade||upgradeReminder)db.exec(`DROP TRIGGER IF EXISTS native_unsent_steering_insert;
    DROP TRIGGER IF EXISTS native_unsent_steering_update;
    DROP TRIGGER IF EXISTS native_unsent_steering_delete;
    DROP TRIGGER IF EXISTS native_unsent_input_update;
    DROP TRIGGER IF EXISTS native_unsent_local_settled;
    DROP TRIGGER IF EXISTS native_unsent_peer_settled;`);
  db.exec(`CREATE TABLE IF NOT EXISTS native_unsent_recovery(
    input_id TEXT PRIMARY KEY REFERENCES session_inputs(id) ON DELETE CASCADE,
    session_id INTEGER NOT NULL,
    steering_id INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS native_unsent_recovery_session ON native_unsent_recovery(session_id);
  CREATE TRIGGER IF NOT EXISTS native_unsent_steering_insert AFTER INSERT ON turn_steering_messages
    WHEN NEW.accepted_input_id IS NOT NULL BEGIN ${refresh('NEW.accepted_input_id')} END;
  CREATE TRIGGER IF NOT EXISTS native_unsent_steering_update
    AFTER UPDATE OF accepted_input_id,status,provider_sent_at ON turn_steering_messages
    WHEN (OLD.accepted_input_id IS NOT NULL OR NEW.accepted_input_id IS NOT NULL)
      AND (OLD.accepted_input_id IS NOT NEW.accepted_input_id OR OLD.status IS NOT NEW.status
        OR OLD.provider_sent_at IS NOT NEW.provider_sent_at)
    BEGIN
      ${refresh('(CASE WHEN OLD.accepted_input_id IS NOT NEW.accepted_input_id THEN OLD.accepted_input_id END)')}
      ${refresh('NEW.accepted_input_id')}
    END;
  CREATE TRIGGER IF NOT EXISTS native_unsent_steering_delete AFTER DELETE ON turn_steering_messages
    WHEN OLD.accepted_input_id IS NOT NULL BEGIN ${refresh('OLD.accepted_input_id')} END;
  CREATE TRIGGER IF NOT EXISTS native_unsent_input_update
    AFTER UPDATE OF session_id,turn_id,steering_id,receipt_json ON session_inputs
    WHEN (OLD.session_id IS NOT NEW.session_id OR OLD.turn_id IS NOT NEW.turn_id
      OR OLD.steering_id IS NOT NEW.steering_id
      OR json_extract(OLD.receipt_json,'$.state') IS NOT json_extract(NEW.receipt_json,'$.state'))
      AND EXISTS (SELECT 1 FROM turn_steering_messages WHERE accepted_input_id=NEW.id)
    BEGIN ${refresh('NEW.id')} END;
  CREATE TRIGGER IF NOT EXISTS native_unsent_local_settled AFTER UPDATE OF outcome,prompt_answered_at_ms ON session_communication_requests
    WHEN OLD.outcome IS NOT NEW.outcome OR OLD.prompt_answered_at_ms IS NOT NEW.prompt_answered_at_ms
    BEGIN ${refresh('NEW.target_input_id')} ${refresh("'question-reminder:' || NEW.request_id")} END;
  CREATE TRIGGER IF NOT EXISTS native_unsent_external_settled AFTER UPDATE OF outcome ON session_external_requests
    WHEN OLD.outcome IS NOT NEW.outcome BEGIN ${refresh('NEW.target_input_id')} END;
  CREATE TRIGGER IF NOT EXISTS native_unsent_peer_settled AFTER UPDATE OF closed_at_ms ON session_peer_deliveries
    WHEN OLD.closed_at_ms IS NOT NEW.closed_at_ms
    BEGIN ${refresh('NEW.target_input_id')} ${refresh("'question-reminder:' || NEW.request_id")} END;`);
  if(upgradeReminder){
    db.exec(`DELETE FROM native_unsent_recovery WHERE input_id IN (
      SELECT input.id FROM native_unsent_recovery recovery
      CROSS JOIN session_inputs input ON input.id=recovery.input_id
      WHERE ${obsoletePromptReminderSql('input')})`);
    db.query('INSERT INTO ledger_data_migrations(name) VALUES (?)').run(reminderMigration);
  }
  if(!upgrade)return;
  db.exec(`DELETE FROM native_unsent_recovery;
    INSERT INTO native_unsent_recovery(input_id,session_id,steering_id)
    SELECT input.id,input.session_id,steering.id
    FROM turn_steering_messages steering INDEXED BY steering_native_unsent
    CROSS JOIN session_inputs input ON input.id=steering.accepted_input_id
    WHERE steering.status='failed' AND steering.provider_sent_at IS NULL AND steering.accepted_input_id IS NOT NULL
      AND steering.id=${latest} AND ${placement}`);
  db.query('INSERT INTO ledger_data_migrations(name) VALUES (?)').run(migration);
  db.query("INSERT OR IGNORE INTO ledger_data_migrations(name) VALUES ('native-unsent-recovery-v1')").run();
}
