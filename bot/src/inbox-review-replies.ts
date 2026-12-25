import type {Database} from 'bun:sqlite';

/** Explicit selections are immutable input evidence, indexed by the exact question they name. */
export function initializeInboxReviewReplies(db:Database) {
  const migration='inbox-review-reply-keys-v1';
  const select=(input:string,from:string)=>`SELECT json_extract(review.value,'$.id'),${input}.id
    FROM ${from}json_each(${input}.payload_json,'$.review.questions') review
    WHERE ${input}.origin='human' AND ${input}.kind IN ('input','create','inbox-capture')
      AND json_type(CASE WHEN review.type='object' THEN review.value ELSE '{}' END,'$.id')='text'`;
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_review_reply_keys(
    question_id TEXT NOT NULL,input_id TEXT NOT NULL REFERENCES session_inputs(id) ON DELETE CASCADE,
    PRIMARY KEY(question_id,input_id)
  );
  CREATE INDEX IF NOT EXISTS inbox_review_reply_input ON inbox_review_reply_keys(input_id);
  CREATE TRIGGER IF NOT EXISTS inbox_review_reply_insert AFTER INSERT ON session_inputs
    WHEN json_type(NEW.payload_json,'$.review.questions')='array'
    BEGIN INSERT OR IGNORE INTO inbox_review_reply_keys ${select('NEW','')}; END;
  CREATE TRIGGER IF NOT EXISTS inbox_review_reply_update AFTER UPDATE OF origin,kind,payload_json ON session_inputs
    WHEN json_type(OLD.payload_json,'$.review.questions')='array' OR json_type(NEW.payload_json,'$.review.questions')='array'
    BEGIN
      DELETE FROM inbox_review_reply_keys WHERE input_id=NEW.id;
      INSERT OR IGNORE INTO inbox_review_reply_keys ${select('NEW','')};
    END;`);
  if(db.query('SELECT 1 FROM ledger_data_migrations WHERE name=?').get(migration))return;
  db.exec(`INSERT OR IGNORE INTO inbox_review_reply_keys ${select('input','session_inputs input, ')}`);
  db.query('INSERT INTO ledger_data_migrations(name) VALUES (?)').run(migration);
}
