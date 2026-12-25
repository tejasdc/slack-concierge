import type {Database} from 'bun:sqlite';

/** Project only failures whose exact attention receipt is still owed. */
export function initializeStartupAttention(db:Database) {
  const migration='startup-attention-obligations-v1';
  const refresh=(where:string)=>`
    DELETE FROM startup_attention WHERE input_id IN (SELECT input.id FROM session_inputs input WHERE ${where});
    INSERT INTO startup_attention(input_id,event_id)
    SELECT input.id,'attention:' || input.id || ':' || COALESCE(turn.dispatch_attempt,0)
      FROM session_inputs input LEFT JOIN turns turn ON turn.id=input.turn_id
      WHERE ${where} AND input.steering_id IS NULL
        AND input.kind IN ('create','input','consultation','fork')
        AND ((input.turn_id IS NULL AND json_extract(input.receipt_json,'$.state') IN ('failed','uncertain'))
          OR (turn.turn_kind='native' AND turn.status IN ('error','parked','interrupted','delivery_parked')
            AND NOT EXISTS (SELECT 1 FROM session_inputs continuation WHERE continuation.id='turn-continuation:' || turn.id)))
        AND NOT EXISTS (SELECT 1 FROM session_owner_events event
          WHERE event.event_id='attention:' || input.id || ':' || COALESCE(turn.dispatch_attempt,0));`;
  db.exec(`CREATE TABLE IF NOT EXISTS startup_attention(
    input_id TEXT PRIMARY KEY REFERENCES session_inputs(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS startup_attention_input_insert AFTER INSERT ON session_inputs BEGIN
    ${refresh('input.id=NEW.id')}
    DELETE FROM startup_attention WHERE NEW.scope='turn-continuation'
      AND input_id IN (SELECT id FROM session_inputs WHERE turn_id=CAST(substr(NEW.id,19) AS INTEGER)
        AND NEW.id='turn-continuation:' || turn_id);
  END;
  CREATE TRIGGER IF NOT EXISTS startup_attention_input_update AFTER UPDATE OF turn_id,steering_id,receipt_json,kind ON session_inputs
    WHEN OLD.turn_id IS NOT NEW.turn_id OR OLD.steering_id IS NOT NEW.steering_id
      OR OLD.kind IS NOT NEW.kind OR json_extract(OLD.receipt_json,'$.state') IS NOT json_extract(NEW.receipt_json,'$.state')
    BEGIN ${refresh('input.id=NEW.id')} END;
  CREATE TRIGGER IF NOT EXISTS startup_attention_turn_update AFTER UPDATE OF status,dispatch_attempt,turn_kind ON turns
    WHEN OLD.status IS NOT NEW.status OR OLD.dispatch_attempt IS NOT NEW.dispatch_attempt OR OLD.turn_kind IS NOT NEW.turn_kind
    BEGIN ${refresh('input.turn_id=NEW.id')} END;
  CREATE TRIGGER IF NOT EXISTS startup_attention_recorded AFTER INSERT ON session_owner_events
    WHEN NEW.kind='attention' AND NEW.input_id IS NOT NULL
    BEGIN DELETE FROM startup_attention WHERE input_id=NEW.input_id AND event_id=NEW.event_id; END;`);
  if(db.query('SELECT 1 FROM ledger_data_migrations WHERE name=?').get(migration))return;
  db.exec(refresh('input.steering_id IS NULL AND (input.turn_id IS NOT NULL OR input.receipt_json IS NOT NULL)'));
  db.query('INSERT INTO ledger_data_migrations(name) VALUES (?)').run(migration);
}
