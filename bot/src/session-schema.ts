import type { Database } from "bun:sqlite";
import {initializePeerCatalogueSchema} from './peer-catalogue-sync';
import {SIGNIN_HOLD_SCHEMA} from './signin-hold-view';
import {initializePresentationChanges} from './presentation-changes';
import {initializeRunnerSchema} from './runner-leases';
import {initializeArchiveImportObservation} from './archive-import-observation';
import {initializeNativeUnsentRecovery} from './native-unsent-recovery';
import {initializeStartupAttention} from './startup-attention';
import {initializeInboxReviewReplies} from './inbox-review-replies';
import {initializeReturnAuditObligations} from './return-audit-obligations';

const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

// Earlier retained replies were already delivered through the repairing session's reply.
export const RETAINED_WRITES_REDELIVERED_UNTIL_MS = 1790022862331;

function allowAbsentAdapterFields(db: Database, table: string, names: string[], offlineMigration: boolean) {
  const fields = db.query(`PRAGMA table_info(${identifier(table)})`).all() as {name:string;notnull:number}[];
  const required = names.filter(name => fields.some(field => field.name === name && field.notnull));
  if (!required.length) return;
  if(offlineMigration || table==='session_peer_requests'){
    const version=(db.query('SELECT sqlite_version() AS version').get() as {version:string}).version.split('.').map(Number);
    if(version[0]!>3||version[0]===3&&version[1]!>=53){
      for(const name of required)db.exec(`ALTER TABLE ${identifier(table)} ALTER ${identifier(name)} DROP NOT NULL`);
      return;
    }
  }
  // DROP TABLE on a live relationship can cascade, even in an outer transaction.
  // An offline import keeps FK enforcement on, so it only uses the in-place ALTER.
  if (offlineMigration) throw new Error(`Offline migration of ${table} requires SQLite 3.53 or newer`);
  const original = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as {sql:string};
  const auxiliary = db.query("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL").all(table) as {sql:string}[];
  const temporary = `${table}_surface_independent`;
  if (db.query("SELECT 1 FROM sqlite_master WHERE name=?").get(temporary)) throw new Error(`Unresolved schema migration: ${temporary}`);
  let definition = original.sql.replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:"[^"]+"|\w+)/i, `CREATE TABLE ${identifier(temporary)}`);
  for (const name of required) {
    const pattern = new RegExp(`(\\b${name}\\s+(?:TEXT|INTEGER))\\s+NOT NULL`, 'i');
    if (!pattern.test(definition)) throw new Error(`Unsupported adapter column definition: ${table}.${name}`);
    definition = definition.replace(pattern, '$1');
  }
  const columns = (table==='session_peer_requests'?['rowid',...fields.map(field => identifier(field.name))]
    :fields.map(field => identifier(field.name))).join(',');
  const sequence = db.query('SELECT seq FROM sqlite_sequence WHERE name=?').get(table) as {seq:number}|null;
  db.exec(definition);
  db.exec(`INSERT INTO ${identifier(temporary)} (${columns}) SELECT ${columns} FROM ${identifier(table)}`);
  const oldCount = db.query(`SELECT count(*) AS count FROM ${identifier(table)}`).get() as {count:number};
  const newCount = db.query(`SELECT count(*) AS count FROM ${identifier(temporary)}`).get() as {count:number};
  if (oldCount.count !== newCount.count) throw new Error(`Incomplete adapter migration: ${table}`);
  const incoming=db.query("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name<>? AND sql IS NOT NULL AND instr(lower(sql),lower(?))>0")
    .all(table,table) as {name:string;sql:string}[];
  for(const trigger of incoming)db.exec(`DROP TRIGGER ${identifier(trigger.name)}`);
  db.exec(`DROP TABLE ${identifier(table)}`);
  db.exec(`ALTER TABLE ${identifier(temporary)} RENAME TO ${identifier(table)}`);
  if (sequence) db.query('UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name=?').run(sequence.seq,table);
  for (const item of auxiliary) db.exec(item.sql);
  for (const trigger of incoming) db.exec(trigger.sql);
}

export function initializeSessionOwnerSchema(db: Database, schemaVersionAtOpen: number, offlineMigration = false) {
  const foreignKeys = (db.query('PRAGMA foreign_keys').get() as {foreign_keys:number}).foreign_keys;
  if (!offlineMigration) db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.transaction(() => {
      const adapterFields: Array<[string, string[]]> = [
        ['sessions', ['slack_channel_id','slack_thread_ts']],
        ['turns', ['slack_user_msg_ts']],
        ['turn_steering_messages', ['slack_user_msg_ts']],
        ['session_communication_requests', ['source_channel','source_message_ts','source_root_ts','target_channel','target_root_ts']],
        ['session_peer_requests', ['source_turn_id']],
      ];
      const needsUpgrade = adapterFields.some(([table,names]) =>
        (db.query(`PRAGMA table_info(${identifier(table)})`).all() as {name:string;notnull:number}[])
          .some(field => names.includes(field.name) && field.notnull));
      const views = needsUpgrade ? db.query("SELECT name,sql FROM sqlite_master WHERE type='view'").all() as {name:string;sql:string}[] : [];
      // SQLite validates all views during rename, while the replaced table is absent.
      for (const view of views) db.exec(`DROP VIEW ${identifier(view.name)}`);
      for (const [table,names] of adapterFields) allowAbsentAdapterFields(db,table,names,offlineMigration);
      for (const view of views) db.exec(view.sql);
      const add = (table:string, name:string, definition:string) => {
        const fields = db.query(`PRAGMA table_info(${identifier(table)})`).all() as {name:string}[];
        if (!fields.some(field => field.name === name)) db.exec(`ALTER TABLE ${identifier(table)} ADD COLUMN ${definition}`);
      };
      add('sessions','binding_generation','binding_generation INTEGER NOT NULL DEFAULT 1');
      add('sessions','native_metadata_json',"native_metadata_json TEXT NOT NULL DEFAULT '{}'");
      // A standing role resolves to its explicitly bound session (standing-agents.ts); created here, after the column exists.
      db.exec("CREATE INDEX IF NOT EXISTS standing_session_role ON sessions(json_extract(native_metadata_json,'$.standingRole'),id DESC) WHERE status!='archived'");
      add('turns','accepted_input_id','accepted_input_id TEXT');
      add('turns','native_run_id','native_run_id TEXT');
      add('turn_steering_messages','accepted_input_id','accepted_input_id TEXT');
      add('session_communication_requests','source_input_id','source_input_id TEXT');
      add('session_communication_requests','target_input_id','target_input_id TEXT');
      // The thread an Inbox request works for, named by the sender and resolved at admission,
      // so what comes back is filed there and never under the input that started the turn.
      add('session_communication_requests','thread_root_input_id','thread_root_input_id TEXT');
      // The one wake of work parked behind a settled request in an open thread; set when it is sent, so it never repeats.
      add('session_communication_requests','parked_woken_at_ms','parked_woken_at_ms INTEGER');
      db.exec("CREATE INDEX IF NOT EXISTS session_communication_settled_thread ON session_communication_requests(created_at_ms) WHERE thread_root_input_id IS NOT NULL AND outcome IS NOT NULL AND parked_woken_at_ms IS NULL");
      add('session_communication_events','accepted_input_id','accepted_input_id TEXT');
      // A recipient's explicit final replaces an owner-inferred one (undetermined/unanswered read
      // off a finished turn). Both stay as history; only the unsuperseded final is current.
      add('session_communication_events','superseded_by_event_id','superseded_by_event_id TEXT');
      // The steps request-liveness.ts takes for a stranded request, each at most once.
      add('session_communication_requests','reminded_at_ms','reminded_at_ms INTEGER');
      add('session_communication_requests','prompt_reminded_at_ms','prompt_reminded_at_ms INTEGER');
      add('session_communication_requests','prompt_answered_at_ms','prompt_answered_at_ms INTEGER');
      add('session_communication_requests','stalled_at_ms','stalled_at_ms INTEGER');
      // The hourly quiet clock's last wake of this request's holder (request-standing.ts); shown on the thread.
      add('session_communication_requests','quiet_reminded_at_ms','quiet_reminded_at_ms INTEGER');
      // Quiet wakes since the last word on the request: when the streak began and how many wakes it holds. Three with no word stalls the request.
      add('session_communication_requests','quiet_streak_since_ms','quiet_streak_since_ms INTEGER');
      add('session_communication_requests','quiet_streak_count','quiet_streak_count INTEGER NOT NULL DEFAULT 0');
      // The current hold episode of a thread request (held, or its holder waiting on a live watch): when it was first seen and when its one wake went out. Both clear when the hold ends.
      add('session_communication_requests','hold_since_ms','hold_since_ms INTEGER');
      add('session_communication_requests','hold_woken_at_ms','hold_woken_at_ms INTEGER');
      // A reopened Inbox obligation must not be settled by attempts already linked before reopening.
      if(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox_requests'").get()) {
        add('inbox_requests','completion_floor','completion_floor INTEGER NOT NULL DEFAULT 0');
        add('inbox_requests','reopened_at','reopened_at TEXT');
      }
      // 'hook' when the end-of-turn hook sent the worker back inside its run; 'input' for a reminder turn.
      add('session_communication_requests','reminded_via','reminded_via TEXT');
      // The run whose Stop hook listed this request, so only a request that hook actually showed counts as reminded.
      add('session_communication_requests','hook_offered_run','hook_offered_run TEXT');
      db.exec(`DROP INDEX IF EXISTS session_communication_final;
        CREATE UNIQUE INDEX IF NOT EXISTS session_communication_current_final ON session_communication_events(request_id) WHERE kind='final' AND superseded_by_event_id IS NULL;
        -- Who wrote a message is looked up per message in every history page and live update;
        -- without these each lookup read the whole events table (2026-10-07, Inbox reads of 20 s+).
        CREATE INDEX IF NOT EXISTS session_communication_events_accepted_input ON session_communication_events(accepted_input_id) WHERE accepted_input_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS session_communication_events_routed_request ON session_communication_events(routed_request_id) WHERE routed_request_id IS NOT NULL;
        -- A request's events are read by request id on every communication wake: for each open request
        -- dispatched, each undelivered event delivered, each liveness check and each request view. Only
        -- the peer table had this index; here every such read scanned the whole table, about twenty
        -- full scans a second while agents worked, 300 MB of page reads per five seconds (2026-10-30).
        CREATE INDEX IF NOT EXISTS session_communication_events_request ON session_communication_events(request_id);`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_inputs (
          id TEXT PRIMARY KEY,
          session_id INTEGER NOT NULL REFERENCES sessions(id),
          scope TEXT NOT NULL,
          action_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          origin TEXT NOT NULL CHECK(origin IN ('human','agent','service')),
          payload_json TEXT NOT NULL,
          turn_id INTEGER REFERENCES turns(id),
          steering_id INTEGER REFERENCES turn_steering_messages(id),
          source_input_id TEXT REFERENCES session_inputs(id),
          source_run_id TEXT,
          request_id TEXT,
          receipt_json TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(scope, action_id)
        );
        CREATE TABLE IF NOT EXISTS session_input_cancellations (
          scope TEXT NOT NULL,
          action_id TEXT NOT NULL,
          session_id INTEGER NOT NULL REFERENCES sessions(id),
          canceled_by_input_id TEXT NOT NULL REFERENCES session_inputs(id),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY(scope, action_id)
        );
        CREATE TABLE IF NOT EXISTS provider_recovery_sessions (
          source_session_id INTEGER NOT NULL REFERENCES sessions(id),
          generation INTEGER NOT NULL,
          successor_session_id INTEGER NOT NULL UNIQUE REFERENCES sessions(id),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY(source_session_id,generation)
        );
        CREATE TABLE IF NOT EXISTS provider_recovery_inputs (
          source_input_id TEXT PRIMARY KEY REFERENCES session_inputs(id),
          source_turn_id INTEGER NOT NULL UNIQUE REFERENCES turns(id),
          source_session_id INTEGER NOT NULL REFERENCES sessions(id),
          successor_input_id TEXT NOT NULL UNIQUE REFERENCES session_inputs(id),
          successor_turn_id INTEGER NOT NULL UNIQUE REFERENCES turns(id),
          successor_session_id INTEGER NOT NULL REFERENCES sessions(id),
          reason TEXT NOT NULL CHECK(reason='claude_usage_exhausted'),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS provider_recovery_inputs_successor ON provider_recovery_inputs(successor_session_id,successor_turn_id);
        CREATE TABLE IF NOT EXISTS session_handoffs (
          id TEXT PRIMARY KEY,
          predecessor_session_id INTEGER NOT NULL REFERENCES sessions(id),
          successor_session_id INTEGER NOT NULL UNIQUE REFERENCES sessions(id),
          state TEXT NOT NULL CHECK(state IN ('proposed','accepted','withdrawn')),
          action_id TEXT NOT NULL,
          handoff_kind TEXT NOT NULL DEFAULT 'ordinary',
          canonical_input_id TEXT,
          caller_session_id INTEGER NOT NULL REFERENCES sessions(id),
          reason TEXT NOT NULL,
          requesting_input_id TEXT NOT NULL,
          requesting_run_id TEXT NOT NULL,
          originating_human_json TEXT,
          inventory_json TEXT NOT NULL,
          inventory_digest TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          accepted_at TEXT,
          withdrawn_at TEXT,
          UNIQUE(requesting_input_id,action_id)
        );
        CREATE TABLE IF NOT EXISTS codex_custody_successors (
          canonical_input_id TEXT PRIMARY KEY REFERENCES session_inputs(id),
          predecessor_session_id INTEGER NOT NULL REFERENCES sessions(id),
          successor_session_id INTEGER NOT NULL UNIQUE REFERENCES sessions(id),
          handoff_id TEXT NOT NULL UNIQUE REFERENCES session_handoffs(id),
          placement_input_id TEXT NOT NULL UNIQUE REFERENCES session_inputs(id),
          placement_turn_id INTEGER NOT NULL UNIQUE REFERENCES turns(id),
          request_id TEXT NOT NULL,
          source_input_id TEXT NOT NULL,
          source_run_id TEXT NOT NULL,
          state TEXT NOT NULL,
          plan_json TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          construction_intended_at TEXT,
          native_thread_id TEXT UNIQUE,
          construction_json TEXT,
          attempt_spent_at TEXT,
          dispatch_attempt INTEGER,
          native_turn_id TEXT,
          acknowledged_at TEXT,
          error TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE UNIQUE INDEX IF NOT EXISTS session_handoffs_one_proposed
          ON session_handoffs(predecessor_session_id) WHERE state='proposed';
        CREATE INDEX IF NOT EXISTS session_handoffs_predecessor
          ON session_handoffs(predecessor_session_id,created_at);
        CREATE TABLE IF NOT EXISTS session_handoff_items (
          handoff_id TEXT NOT NULL REFERENCES session_handoffs(id),
          kind TEXT NOT NULL,
          ref TEXT NOT NULL,
          from_session_id INTEGER NOT NULL REFERENCES sessions(id),
          to_session_id INTEGER NOT NULL REFERENCES sessions(id),
          PRIMARY KEY(handoff_id,kind,ref)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS turns_accepted_input ON turns(accepted_input_id) WHERE accepted_input_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS turns_native_run ON turns(native_run_id) WHERE native_run_id IS NOT NULL;
        -- Prepared session cards ask only for a session's latest turn and bounded current
        -- execution facts. These indexes keep one changed card independent of turn history.
        CREATE INDEX IF NOT EXISTS turns_session_latest ON turns(session_id,id DESC);
        CREATE INDEX IF NOT EXISTS turns_session_active ON turns(session_id,id DESC) WHERE status IN ('running','delivering');
        CREATE INDEX IF NOT EXISTS turns_session_queued ON turns(session_id,id DESC) WHERE status='queued';
        CREATE INDEX IF NOT EXISTS turns_session_started ON turns(session_id,id DESC) WHERE status<>'queued' AND started_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS turns_session_provider_turn ON turns(session_id,provider_turn_id) WHERE provider_turn_id IS NOT NULL;
        -- At most one hand-off per message that could have reached the provider; failed, never-sent
        -- attempts stay as history and do not block the next one (the rule in session-inputs.ts,
        -- steeringMayHaveReachedProvider; 2026-11-02 incident). The lookup index serves every attempt.
        DROP INDEX IF EXISTS steering_accepted_input;
        CREATE UNIQUE INDEX IF NOT EXISTS steering_accepted_input_live ON turn_steering_messages(accepted_input_id)
          WHERE accepted_input_id IS NOT NULL AND NOT (status='failed' AND provider_sent_at IS NULL);
        CREATE INDEX IF NOT EXISTS steering_accepted_input_attempts ON turn_steering_messages(accepted_input_id) WHERE accepted_input_id IS NOT NULL;
        -- Retained for rollback readers from the previous release.
        CREATE INDEX IF NOT EXISTS steering_native_unsent ON turn_steering_messages(id)
          WHERE status='failed' AND provider_sent_at IS NULL AND accepted_input_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS communication_source_input ON session_communication_requests(source_input_id,action_id) WHERE source_input_id IS NOT NULL;
        -- Inbox history asks which threads each shown turn's requests named; without these every
        -- turn scanned both request tables (about 13 ms a turn, 130 ms an Inbox open, 2026-11-20).
        -- (The peer table's index follows that table's creation below.)
        CREATE INDEX IF NOT EXISTS session_communication_source_turn ON session_communication_requests(source_turn_id);
        CREATE INDEX IF NOT EXISTS session_inputs_human_reply ON session_inputs(id)
          WHERE origin='human' AND json_type(payload_json,'$.replyToMessage.messageId')='text';
        CREATE INDEX IF NOT EXISTS session_inputs_inbox_review_or_reply ON session_inputs(session_id)
          WHERE origin='human' AND kind IN ('input','create','inbox-capture')
            AND (json_extract(payload_json,'$.review.questions') IS NOT NULL
              OR json_extract(payload_json,'$.replyToMessage.messageId') IS NOT NULL);
        CREATE INDEX IF NOT EXISTS session_inputs_inbox_reply_target ON session_inputs(json_extract(payload_json,'$.replyToMessage.messageId'))
          WHERE origin='human' AND kind IN ('input','create','inbox-capture');
        CREATE INDEX IF NOT EXISTS session_inputs_lab_pending ON session_inputs(id)
          WHERE kind='lab-activation' AND json_extract(receipt_json,'$.state')='pending';
        CREATE INDEX IF NOT EXISTS session_inputs_lab_content ON session_inputs(session_id) WHERE scope='lab:invocation';
        CREATE INDEX IF NOT EXISTS session_inputs_reply_source ON session_inputs(request_id) WHERE kind='reply';
        CREATE INDEX IF NOT EXISTS session_inputs_lab_history ON session_inputs(scope) WHERE kind='lab-activation';
        CREATE INDEX IF NOT EXISTS session_inputs_lab_roster_pending ON session_inputs(id)
          WHERE kind='lab-roster' AND json_extract(receipt_json,'$.state')='pending';
        CREATE TABLE IF NOT EXISTS canvas_project_policies (
          revision_id TEXT PRIMARY KEY,
          group_name TEXT NOT NULL,
          template TEXT NOT NULL,
          consultation_request_id TEXT NOT NULL UNIQUE REFERENCES session_communication_requests(request_id),
          source_session_id INTEGER NOT NULL REFERENCES sessions(id),
          source_input_id TEXT NOT NULL UNIQUE,
          source_run_id TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS canvas_project_ensures (
          board_id TEXT PRIMARY KEY,
          client_action_id TEXT NOT NULL UNIQUE,
          project TEXT NOT NULL,
          inside TEXT,
          title TEXT NOT NULL,
          title_clock INTEGER NOT NULL DEFAULT 0,
          purpose TEXT NOT NULL,
          template TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('awaiting_policy','creating','ready','failed')),
          policy_revision_id TEXT REFERENCES canvas_project_policies(revision_id),
          created_project INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS session_inputs_turn ON session_inputs(turn_id);
        CREATE INDEX IF NOT EXISTS turns_recent_refusal ON turns(ended_at) WHERE status='error' AND stop_requested_at IS NULL;
        CREATE INDEX IF NOT EXISTS session_inputs_steering ON session_inputs(steering_id,id) WHERE steering_id IS NOT NULL;
        -- Startup attention recovery starts from the two eligible populations, without reading
        -- every accepted input and its potentially large payload (27.7 s on 2026-12-20).
        CREATE INDEX IF NOT EXISTS turns_attention_recovery ON turns(id,dispatch_attempt)
          WHERE turn_kind='native' AND status IN ('error','parked','interrupted','delivery_parked');
        CREATE INDEX IF NOT EXISTS session_inputs_attention_unbound ON session_inputs(id)
          WHERE turn_id IS NULL AND steering_id IS NULL AND kind IN ('create','input','consultation','fork')
            AND json_extract(receipt_json,'$.state') IN ('failed','uncertain');
        -- A source-scoped retry checks its exact source and action at HTTP admission.
        -- The common surface action already uses the UNIQUE(scope, action_id) index.
        CREATE INDEX IF NOT EXISTS session_inputs_source_action ON session_inputs(source_input_id,action_id)
          WHERE source_input_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS session_inputs_surface_recovery ON session_inputs(scope)
          WHERE kind='input' AND turn_id IS NULL AND steering_id IS NULL AND request_id IS NULL;
        CREATE INDEX IF NOT EXISTS session_inputs_capture_recovery ON session_inputs(kind)
          WHERE scope GLOB 'capture:*' AND turn_id IS NULL AND steering_id IS NULL AND request_id IS NULL;
        CREATE INDEX IF NOT EXISTS session_inputs_context_forward ON session_inputs(id)
          WHERE json_extract(receipt_json,'$.contextForward') IS NOT NULL
            AND json_extract(payload_json,'$.responseMode')='context';
        -- Which requests a recipient turn holds is asked for every open request on every
        -- communication wake; scanning the requests' large rows made it a third of the owner's busy
        -- time on 2026-10-07. With this the lookup seeks from the turn's inputs to their requests.
        CREATE INDEX IF NOT EXISTS session_communication_requests_target_input ON session_communication_requests(target_input_id) WHERE target_input_id IS NOT NULL;
        -- Every per-session read of inputs (a session's receipts, its resurrection record, the
        -- Inbox's human replies) seeks by session; without this the catalogue's per-imported-
        -- session lookup scanned 10,787 rows 651 times and took 3.9 s per read (2026-09-25).
        CREATE INDEX IF NOT EXISTS session_inputs_session_kind ON session_inputs(session_id,kind);
        CREATE INDEX IF NOT EXISTS session_inputs_capture_page ON session_inputs(session_id) WHERE id GLOB 'capture:*';
        -- A request's receipt names the input that carried it; without this every receipt read the
        -- whole 1.4 GB table, about 5 ms each, and the Inbox's 234 open requests made every
        -- two-second poll cost 2.5 s of the owner's single thread (2026-10-07). Partial, so it only
        -- serves lookups that name kind='request'.
        CREATE INDEX IF NOT EXISTS session_inputs_request ON session_inputs(request_id) WHERE kind='request';
        -- Retry observation is a projection of the live provider process. The in-memory
        -- retry map remains the scheduler authority; a new owner incarnation invalidates
        -- every previous observation before prepared receipts can read it.
        CREATE TABLE IF NOT EXISTS provider_retry_incarnation (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          incarnation TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS provider_retry_observations (
          turn_id INTEGER PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
          incarnation TEXT NOT NULL,
          since_ms INTEGER NOT NULL,
          attempt INTEGER NOT NULL,
          max_retries INTEGER,
          status INTEGER,
          retry_at_ms INTEGER
        );
        CREATE TABLE IF NOT EXISTS provider_model_capacity (
          provider_id TEXT NOT NULL,
          model TEXT NOT NULL,
          refused_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          PRIMARY KEY(provider_id, model)
        );
        CREATE TABLE IF NOT EXISTS provider_outage_offers (
          turn_id INTEGER PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
          input_id TEXT NOT NULL,
          session_id INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          choice TEXT,
          chosen_at TEXT,
          rerun_session_id TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS session_attachments (
          id TEXT PRIMARY KEY, action_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
          content_type TEXT NOT NULL, sha256 TEXT NOT NULL, bytes BLOB NOT NULL,
          source_input_id TEXT, source_run_id TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS session_attachment_transcription_outcomes (
          attachment_id TEXT PRIMARY KEY REFERENCES session_attachments(id),
          sha256 TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('no-speech','failed')),
          reason TEXT,
          completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS session_owner_events (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          session_id INTEGER NOT NULL REFERENCES sessions(id),
          input_id TEXT REFERENCES session_inputs(id),
          turn_id INTEGER REFERENCES turns(id),
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        -- One requested result per exact human input. The Inbox owner is the only writer;
        -- terminal state and its visible event commit together, so a restart cannot ring twice.
        CREATE TABLE IF NOT EXISTS inbox_notification_promises (
          input_id TEXT PRIMARY KEY REFERENCES session_inputs(id),
          inbox_session_id INTEGER NOT NULL REFERENCES sessions(id),
          thread_root_id TEXT,
          target_session TEXT,
          pointed_at_ms INTEGER,
          baseline_turn_id INTEGER,
          target_run_id TEXT,
          peer_cursor TEXT NOT NULL DEFAULT '0',
          peer_candidate_run_id TEXT,
          peer_candidate_state TEXT,
          peer_candidate_input_id TEXT,
          peer_registration_crossed INTEGER NOT NULL DEFAULT 0,
          peer_selected_input_id TEXT,
          peer_gap_since_ms INTEGER,
          conditions TEXT NOT NULL DEFAULT 'answer',
          summary TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','fired','expired')),
          expires_at_ms INTEGER NOT NULL,
          last_peer_observed_at_ms INTEGER,
          fired_event_id TEXT,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS inbox_notification_promises_pending ON inbox_notification_promises(state,expires_at_ms);
        CREATE INDEX IF NOT EXISTS inbox_notification_promises_target ON inbox_notification_promises(target_session,state);
        CREATE TABLE IF NOT EXISTS inbox_thread_notifications (
          input_id TEXT PRIMARY KEY REFERENCES session_inputs(id),
          inbox_session_id INTEGER NOT NULL REFERENCES sessions(id),
          consumed_by_message_id TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          consumed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS inbox_thread_notifications_pending ON inbox_thread_notifications(inbox_session_id,consumed_by_message_id);
        CREATE INDEX IF NOT EXISTS session_owner_events_session_kind ON session_owner_events(session_id, kind);
        -- Resolving which thread an Inbox message belongs to looks events up by their input; without
        -- this the first Threads list after a restart scanned the whole ledger per message (85 s, 2026-09-22).
        CREATE INDEX IF NOT EXISTS session_owner_events_input ON session_owner_events(input_id);
        -- Whether a turn already declared its outcome is asked by turn alone; without this it read the whole ledger.
        CREATE INDEX IF NOT EXISTS session_owner_events_turn_kind ON session_owner_events(turn_id, kind) WHERE turn_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS session_owner_events_post_turn ON session_owner_events(turn_id)
          WHERE kind='post' AND turn_id IS NOT NULL;
        -- The thread-link watermark every Inbox read checks is one seek, not a walk back through the ledger.
        -- Partial on purpose: a general (kind, sequence) index let SQLite, which has no statistics here,
        -- satisfy ORDER BY sequence through it and walk every message or Inbox event instead of seeking
        -- (history 3.3 s per query, Inbox pages 30x slower, 2026-10-07). Only a query that says
        -- kind='thread_link' can use this one.
        DROP INDEX IF EXISTS session_owner_events_kind_sequence;
        CREATE INDEX IF NOT EXISTS session_owner_events_thread_link ON session_owner_events(sequence) WHERE kind='thread_link';
        CREATE INDEX IF NOT EXISTS session_owner_events_bookkeeping_topology ON session_owner_events(sequence)
          WHERE kind IN ('thread_link','topic_route','session_route');
        -- A source message's receipt is read with every Inbox page; seek its one route directly.
        CREATE INDEX IF NOT EXISTS session_owner_events_route_source
          ON session_owner_events(json_extract(payload_json,'$.sourceMessageId'))
          WHERE kind IN ('topic_route','session_route');
        CREATE INDEX IF NOT EXISTS session_owner_events_route_destination
          ON session_owner_events(json_extract(payload_json,'$.destinationMessageId'))
          WHERE kind IN ('topic_route','session_route');
        -- A prepared topic rebuild reads only that topic's creation, routes and relation events.
        CREATE INDEX IF NOT EXISTS session_owner_events_topic_relation
          ON session_owner_events(session_id,json_extract(payload_json,'$.topicId'),sequence)
          WHERE kind IN ('topic','topic_route');
        -- A bounded question restoration looks up only one topic's retained question history.
        CREATE INDEX IF NOT EXISTS session_owner_events_question_relation
          ON session_owner_events(json_extract(payload_json,'$.topicId'),sequence)
          WHERE kind='topic_question';
        -- Queued turns held for one reason (sign-in, backoff) are counted on every execution change.
        CREATE INDEX IF NOT EXISTS turns_queued_hold ON turns(dispatch_failure_class) WHERE status='queued';
        CREATE INDEX IF NOT EXISTS turns_session_latest ON turns(session_id,id DESC);
        CREATE INDEX IF NOT EXISTS turns_session_active ON turns(session_id,id DESC) WHERE status IN ('running','delivering');
        CREATE INDEX IF NOT EXISTS turns_session_queued ON turns(session_id) WHERE status='queued';
        CREATE INDEX IF NOT EXISTS turns_session_started ON turns(session_id,id DESC) WHERE status<>'queued' AND started_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS turns_session_provider_turn ON turns(session_id,provider_turn_id) WHERE provider_turn_id IS NOT NULL;
        -- Streaming rewrites a message many times; search needs each message's latest version without a whole-ledger GROUP BY.
        CREATE INDEX IF NOT EXISTS session_owner_events_message_version ON session_owner_events(turn_id, json_extract(payload_json,'$.message.id'), sequence) WHERE kind='message';
        CREATE INDEX IF NOT EXISTS session_owner_events_message_delta ON session_owner_events(session_id,sequence) WHERE kind='message';
        CREATE INDEX IF NOT EXISTS session_owner_events_saved_context ON session_owner_events(session_id,sequence)
          WHERE kind='message' AND json_extract(payload_json,'$.message.responseMode')='context';
        -- A history delta reads at most one page of non-message changes, then seeks the
        -- held message IDs. Never union every message version of every changed turn.
        CREATE INDEX IF NOT EXISTS session_owner_events_history_turn_delta
          ON session_owner_events(session_id,sequence) WHERE kind<>'message' AND turn_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS session_owner_events_history_action_delta
          ON session_owner_events(session_id,sequence) WHERE kind='message-action';
        -- A history page's input and metadata projections look each message up by session and
        -- message id; without this they parsed the JSON of every message event of the session
        -- per requested message (43 messages × 3,680 events: 2.3 s a page, 14 s for a delta
        -- read, blocking the owner for that long; 2026-09-25). With it: 5 ms.
        CREATE INDEX IF NOT EXISTS session_owner_events_message_lookup ON session_owner_events(session_id, json_extract(payload_json,'$.message.id')) WHERE kind='message';
        -- A request this instance sent to a peer instance. The target session lives in the
        -- peer's ledger, so it cannot satisfy session_communication_requests' foreign keys.
        CREATE TABLE IF NOT EXISTS session_peer_requests (
          request_id TEXT PRIMARY KEY,
          peer TEXT NOT NULL,
          source_session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          source_turn_id INTEGER REFERENCES turns(id) ON DELETE CASCADE,
          source_input_id TEXT NOT NULL REFERENCES session_inputs(id),
          action_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          remote_session_id TEXT NOT NULL,
          remote_address TEXT NOT NULL,
          remote_operation_id TEXT NOT NULL,
          remote_status_json TEXT,
          status TEXT NOT NULL DEFAULT 'recorded',
          outcome TEXT,
          result_json TEXT,
          due_at_ms INTEGER NOT NULL,
          overdue_at_ms INTEGER,
          created_at_ms INTEGER NOT NULL,
          UNIQUE(source_input_id, action_id)
        );
        CREATE INDEX IF NOT EXISTS session_peer_requests_pending ON session_peer_requests(status) WHERE outcome IS NULL;
        CREATE TABLE IF NOT EXISTS session_peer_events (
          event_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL REFERENCES session_peer_requests(request_id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK(kind IN ('progress','final','overdue')),
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'recorded',
          error TEXT,
          accepted_input_id TEXT,
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS session_peer_events_undelivered ON session_peer_events(status) WHERE status NOT IN ('received','retained');
        -- A request a peer instance delivered here. Its requester lives in the peer's ledger;
        -- this row lets the recipient reply and lets the peer read the request's execution.
        CREATE TABLE IF NOT EXISTS session_peer_deliveries (
          request_id TEXT PRIMARY KEY,
          peer TEXT NOT NULL,
          origin_session_id TEXT NOT NULL,
          origin_input_id TEXT NOT NULL,
          origin_run_id TEXT NOT NULL,
          target_session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          target_input_id TEXT NOT NULL,
          requested_effect TEXT NOT NULL DEFAULT 'informational',
          origin_provenance_json TEXT,
          notified_fingerprint TEXT,
          closed_at_ms INTEGER,
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS session_peer_deliveries_open ON session_peer_deliveries(peer) WHERE closed_at_ms IS NULL;
        -- A requester outside Concierge has no session or return inbox. Its answer stays here.
        CREATE TABLE IF NOT EXISTS session_external_requests (
          request_id TEXT PRIMARY KEY, agent_name TEXT NOT NULL, action_id TEXT NOT NULL,
          target_session_id INTEGER NOT NULL REFERENCES sessions(id),
          target_input_id TEXT NOT NULL UNIQUE, requested_effect TEXT NOT NULL,
          text TEXT NOT NULL, payload_hash TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'recorded', outcome TEXT, result_json TEXT,
          reminded_at_ms INTEGER, reminded_via TEXT, hook_offered_run TEXT, stalled_at_ms INTEGER,
          created_at_ms INTEGER NOT NULL, UNIQUE(agent_name,action_id)
        );
        CREATE TABLE IF NOT EXISTS session_external_replies (
          event_id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES session_external_requests(request_id),
          action_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, final INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS session_peer_replies (
          event_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL REFERENCES session_peer_deliveries(request_id) ON DELETE CASCADE,
          action_key TEXT UNIQUE,
          kind TEXT NOT NULL CHECK(kind IN ('progress','final')),
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          error TEXT,
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS session_peer_replies_pending ON session_peer_replies(status) WHERE status='pending';
        CREATE INDEX IF NOT EXISTS session_peer_replies_unreturned ON session_peer_replies(status) WHERE status='refused_unreturned';
        -- A definitive refusal whose return could not be admitted yet; retried until it is (action-refusal-returns.ts).
        CREATE TABLE IF NOT EXISTS action_refusal_returns_pending (input_id TEXT PRIMARY KEY, action_json TEXT NOT NULL, error TEXT, attempts INTEGER NOT NULL DEFAULT 1, created_at_ms INTEGER NOT NULL);
        -- The last catalogue a peer answered with, so its sessions stay addressable while it is offline.
        CREATE TABLE IF NOT EXISTS session_peer_catalogue (
          peer TEXT NOT NULL,
          remote_session_id TEXT NOT NULL,
          address TEXT NOT NULL,
          runtime_thread_id TEXT,
          view_json TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY(peer, remote_session_id)
        );
        CREATE INDEX IF NOT EXISTS session_peer_catalogue_thread ON session_peer_catalogue(runtime_thread_id);
        -- Durable named peer operations use the same owner ledger as session requests.
        CREATE TABLE IF NOT EXISTS project_setup_orders (
          order_id TEXT PRIMARY KEY, peer TEXT NOT NULL, project TEXT NOT NULL,
          body_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'recorded',
          result_json TEXT, created_at_ms INTEGER NOT NULL, last_attempt_at_ms INTEGER, notice_kind TEXT, notice_text TEXT,
          source_session_id INTEGER REFERENCES sessions(id), source_input_id TEXT,
          source_run_id TEXT, return_input_id TEXT
        );
        CREATE INDEX IF NOT EXISTS project_setup_orders_project ON project_setup_orders(peer,project);
        CREATE INDEX IF NOT EXISTS project_setup_orders_pending ON project_setup_orders(peer,state)
          WHERE state NOT IN ('done','already_present','refused','failed','cancelled');
        -- A link a session asked to open in a browser on another machine (or this one), kept until
        -- that machine answers; the receiver keeps one receipt per order so it never opens twice.
        CREATE TABLE IF NOT EXISTS peer_link_opens (
          open_id TEXT PRIMARY KEY, peer TEXT NOT NULL, url TEXT NOT NULL, browser TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued', result_json TEXT, created_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL, last_attempt_at_ms INTEGER,
          source_session_id INTEGER NOT NULL REFERENCES sessions(id), source_input_id TEXT NOT NULL,
          source_run_id TEXT NOT NULL, answered_at_ms INTEGER, return_input_id TEXT
        );
        CREATE INDEX IF NOT EXISTS peer_link_opens_pending ON peer_link_opens(created_at_ms)
          WHERE state='queued' OR return_input_id IS NULL;
        CREATE TABLE IF NOT EXISTS peer_link_receipts (
          open_id TEXT PRIMARY KEY, result_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_creations (
          project TEXT PRIMARY KEY, purpose TEXT NOT NULL, commit_sha TEXT NOT NULL,
          here_only INTEGER NOT NULL, created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_placement_receipts (
          request_id TEXT PRIMARY KEY, project TEXT NOT NULL, purpose TEXT NOT NULL,
          template TEXT, group_name TEXT, reserved_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_setup_runner_jobs (
          creation_key TEXT PRIMARY KEY, body_json TEXT NOT NULL, target_runner TEXT NOT NULL,
          attempt INTEGER NOT NULL, job_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
          result_json TEXT, updated_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS project_setup_receipts (
          order_id TEXT PRIMARY KEY, body_json TEXT NOT NULL, result_json TEXT
        );
        -- Topics: the Inbox's recognizable conversations. Owner events are the truth
        -- (kinds topic, topic_request, topic_question, topic_answer, topic_reading,
        -- topic_focus, topics_migration); these tables are their replayable projection,
        -- rebuilt by rebuildTopicProjections() in session-topics.ts.
        CREATE TABLE IF NOT EXISTS inbox_topics (
          topic_id TEXT PRIMARY KEY,
          session_id INTEGER NOT NULL REFERENCES sessions(id),
          title TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','closed')),
          set_aside_json TEXT,
          aliases_json TEXT NOT NULL DEFAULT '[]',
          revision INTEGER NOT NULL DEFAULT 1,
          recovered INTEGER NOT NULL DEFAULT 0,
          read_sequence INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          closure_json TEXT,
          created_by_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS inbox_topics_session ON inbox_topics(session_id,state);
        CREATE INDEX IF NOT EXISTS inbox_topics_open_recovered ON inbox_topics(topic_id,session_id)
          WHERE recovered=1 AND state='open';
        CREATE TABLE IF NOT EXISTS inbox_bookkeeping_reply_proof(
          topic_id TEXT PRIMARY KEY NOT NULL,
          input_id TEXT NOT NULL REFERENCES session_inputs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS inbox_bookkeeping_verification(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          checkpoint_json TEXT NOT NULL
        );
        -- Areas of interest are stable, named groups above Inbox threads. A thread may
        -- belong to several areas; neighbors are explicit undirected links.
        CREATE TABLE IF NOT EXISTS inbox_areas (
          area_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          name_key TEXT NOT NULL UNIQUE,
          summary TEXT NOT NULL DEFAULT '',
          revision INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS inbox_area_threads (
          area_id TEXT NOT NULL REFERENCES inbox_areas(area_id),
          topic_id TEXT NOT NULL REFERENCES inbox_topics(topic_id),
          origin TEXT NOT NULL CHECK(origin IN ('human','agent','backfill')),
          reason TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY(area_id,topic_id)
        );
        CREATE INDEX IF NOT EXISTS inbox_area_threads_topic ON inbox_area_threads(topic_id,area_id);
        CREATE TABLE IF NOT EXISTS inbox_area_neighbors (
          left_area_id TEXT NOT NULL REFERENCES inbox_areas(area_id),
          right_area_id TEXT NOT NULL REFERENCES inbox_areas(area_id),
          origin TEXT NOT NULL CHECK(origin IN ('human','agent','backfill')),
          reason TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY(left_area_id,right_area_id),
          CHECK(left_area_id<right_area_id)
        );
        CREATE INDEX IF NOT EXISTS inbox_area_neighbors_right ON inbox_area_neighbors(right_area_id,left_area_id);
        -- One thread root belongs to at most one topic; the latest placement wins.
        CREATE TABLE IF NOT EXISTS inbox_topic_roots (
          root_input_id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL,
          placed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          placed_by_json TEXT NOT NULL DEFAULT '{}',
          reason TEXT
        );
        CREATE INDEX IF NOT EXISTS inbox_topic_roots_topic ON inbox_topic_roots(topic_id);
        -- Sessions that follow a thread: each of his messages in it reaches them as a request
        -- they answer only when it touches their own work (thread-followers.ts).
        CREATE TABLE IF NOT EXISTS inbox_topic_followers (
          topic_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          added_by TEXT NOT NULL,
          added_at TEXT NOT NULL,
          PRIMARY KEY(topic_id,session_id)
        );
        CREATE TABLE IF NOT EXISTS inbox_requests (
          request_id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL,
          title TEXT NOT NULL,
          brief TEXT NOT NULL DEFAULT '',
          state TEXT NOT NULL DEFAULT 'open' CHECK(state IN ('open','closed')),
          disposition TEXT,
          revision INTEGER NOT NULL DEFAULT 1,
          sources_json TEXT NOT NULL DEFAULT '[]',
          dispatches_json TEXT NOT NULL DEFAULT '[]',
          closure_json TEXT,
          completion_floor INTEGER NOT NULL DEFAULT 0,
          reopened_at TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS inbox_requests_topic ON inbox_requests(topic_id,state);
        CREATE INDEX IF NOT EXISTS inbox_requests_state ON inbox_requests(state);
        CREATE TABLE IF NOT EXISTS inbox_questions (
          question_id TEXT PRIMARY KEY,
          topic_id TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          state TEXT NOT NULL DEFAULT 'open',
          blocking INTEGER NOT NULL DEFAULT 1,
          optional INTEGER NOT NULL DEFAULT 0,
          context TEXT NOT NULL DEFAULT 'ready' CHECK(context IN ('ready','agent_checking')),
          brief_json TEXT NOT NULL DEFAULT '{}',
          owner_json TEXT,
          sources_json TEXT NOT NULL DEFAULT '[]',
          replaces TEXT,
          replaced_by TEXT,
          answer_json TEXT,
          recovered INTEGER NOT NULL DEFAULT 0,
          -- The migrated attention entry this question recovered, so answering it can clear
          -- that legacy need without matching question text.
          legacy_need_event_id TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS inbox_questions_topic ON inbox_questions(topic_id,state);
        -- What was actually shown, and what he said he read. Never inferred from either.
        CREATE TABLE IF NOT EXISTS inbox_topic_reading (
          topic_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0,
          kind TEXT NOT NULL CHECK(kind IN ('exposed','acknowledged')),
          at TEXT NOT NULL,
          by_json TEXT,
          UNIQUE(topic_id,item_id,revision,kind)
        );
        CREATE INDEX IF NOT EXISTS inbox_topic_reading_topic ON inbox_topic_reading(topic_id,item_id);
        CREATE INDEX IF NOT EXISTS inbox_topic_reading_latest ON inbox_topic_reading(topic_id,item_id,kind,at DESC);
        -- What the router says it is working on right now, bound to its exact run.
        CREATE TABLE IF NOT EXISTS inbox_focus (
          session_id INTEGER PRIMARY KEY REFERENCES sessions(id),
          topic_id TEXT,
          input_ids_json TEXT NOT NULL DEFAULT '[]',
          run_id TEXT,
          summary TEXT,
          since TEXT
        );
        CREATE INDEX IF NOT EXISTS inbox_focus_topic ON inbox_focus(topic_id);
        -- An input recorded as Tejas's that an agent actually posted. The input keeps its bytes;
        -- this additive record says who wrote it, and every reader of "his words" honours it.
        CREATE TABLE IF NOT EXISTS session_input_author_corrections (
          input_id TEXT PRIMARY KEY REFERENCES session_inputs(id),
          -- Null when the agent ran on another instance; the reason names it.
          author_session_id INTEGER REFERENCES sessions(id),
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);
      add('session_handoffs','handoff_kind',"handoff_kind TEXT NOT NULL DEFAULT 'ordinary'");
      add('session_handoffs','canonical_input_id','canonical_input_id TEXT');
      add('canvas_project_ensures','title_clock','title_clock INTEGER NOT NULL DEFAULT 0');
      for(const column of ['server_cwd TEXT','server_checked_at_ms INTEGER','mac_path TEXT','mac_checked_at_ms INTEGER'])add('canvas_project_ensures',column.split(' ')[0]!,column);
      // Retain the speech text beside its original bytes so a later provider
      // dispatch and a retried client request use the same transcription.
      add('session_attachments','transcript_text','transcript_text TEXT');
      // Who produced those words: the person's phone or this server, and with which engine.
      add('session_attachments','transcript_source','transcript_source TEXT');
      add('session_attachments','transcript_engine','transcript_engine TEXT');
      add('session_attachments','transcript_engine_version','transcript_engine_version TEXT');
      add('session_attachments','duration_ms','duration_ms INTEGER');
      // A marked public upload keeps the verified Concierge input/run that authored its
      // custody. Ordinary human uploads keep both fields null.
      add('session_attachments','source_input_id','source_input_id TEXT');
      add('session_attachments','source_run_id','source_run_id TEXT');
      // A forwarded copy of a recording finds its original's words by the bytes' hash.
      db.exec('CREATE INDEX IF NOT EXISTS session_attachments_sha256 ON session_attachments(sha256)');
      // A peer request accepted while the peer was offline keeps its exact delivery body until it lands.
      add('session_peer_requests','delivery_json','delivery_json TEXT');
      // A question owed by one exact task survives the ChatGPT turn, its return, and the
      // asking agent's run. The current row is an indexed projection; transitions are retained
      // separately so repair never has to infer task membership from conversation chronology.
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_chatgpt_obligations (
          obligation_id TEXT PRIMARY KEY,
          task_kind TEXT NOT NULL CHECK(task_kind IN ('local_request','peer_delivery','external_request','direct_input')),
          task_id TEXT NOT NULL,
          asker_session_id INTEGER NOT NULL REFERENCES sessions(id),
          question_text TEXT NOT NULL,
          target_session_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('awaiting_answer','reconcile_receipt','return_pending','resolution_pending','external_hold','resolved','withdrawn_by_tejas')),
          active_request_id TEXT NOT NULL,
          answer_event_id TEXT,
          answer_return_input_id TEXT,
          resolution_json TEXT,
          next_action TEXT NOT NULL,
          generation INTEGER NOT NULL DEFAULT 0,
          due_at_ms INTEGER,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chatgpt_obligations_task_open ON session_chatgpt_obligations(task_kind,task_id,obligation_id)
          WHERE state NOT IN ('resolved','withdrawn_by_tejas');
        CREATE INDEX IF NOT EXISTS chatgpt_obligations_due ON session_chatgpt_obligations(due_at_ms,obligation_id)
          WHERE state NOT IN ('resolved','withdrawn_by_tejas') AND due_at_ms IS NOT NULL;
        CREATE TABLE IF NOT EXISTS session_chatgpt_obligation_events (
          event_id TEXT PRIMARY KEY,
          obligation_id TEXT NOT NULL REFERENCES session_chatgpt_obligations(obligation_id),
          action_id TEXT NOT NULL,
          state TEXT NOT NULL,
          evidence_json TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          UNIQUE(obligation_id,action_id)
        );
        CREATE TABLE IF NOT EXISTS session_chatgpt_obligation_attempts (
          request_id TEXT PRIMARY KEY,
          obligation_id TEXT NOT NULL REFERENCES session_chatgpt_obligations(obligation_id),
          kind TEXT NOT NULL CHECK(kind IN ('original','context_followup','receipt_recovery','attachment_correction')),
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chatgpt_attempts_obligation ON session_chatgpt_obligation_attempts(obligation_id,request_id);
        CREATE TABLE IF NOT EXISTS session_chatgpt_direct_task_inputs (
          task_input_id TEXT NOT NULL REFERENCES session_inputs(id),
          source_input_id TEXT NOT NULL REFERENCES session_inputs(id),
          PRIMARY KEY(task_input_id,source_input_id)
        );
        CREATE INDEX IF NOT EXISTS chatgpt_direct_task_source ON session_chatgpt_direct_task_inputs(source_input_id,task_input_id);
        CREATE TABLE IF NOT EXISTS session_chatgpt_legacy_reconciliation (
          source_kind TEXT NOT NULL CHECK(source_kind IN ('local','peer')),
          request_id TEXT NOT NULL,
          source_input_id TEXT NOT NULL,
          candidate_tasks_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','linked')),
          reason TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          PRIMARY KEY(source_kind,request_id)
        );
        CREATE INDEX IF NOT EXISTS chatgpt_legacy_pending ON session_chatgpt_legacy_reconciliation(state,request_id)
          WHERE state='pending';
      `);
      add('session_peer_requests','prompt_reminded_at_ms','prompt_reminded_at_ms INTEGER');
      add('session_peer_requests','prompt_answered_at_ms','prompt_answered_at_ms INTEGER');
      // Same supersession as session_communication_events: a peer recipient's late explicit final
      // replaces an inferred one and returns in its own right.
      add('session_peer_events','superseded_by_event_id','superseded_by_event_id TEXT');
      initializePeerCatalogueSchema(db);
      // The worker's machine reminds and detects a stall (it owns the worker session); the origin
      // records the stalled notice it returned to the requester.
      add('session_peer_deliveries','reminded_at_ms','reminded_at_ms INTEGER');
      add('session_peer_deliveries','prompt_reminded_at_ms','prompt_reminded_at_ms INTEGER');
      add('session_peer_deliveries','stalled_at_ms','stalled_at_ms INTEGER');
      add('session_peer_deliveries','stalled_reason','stalled_reason TEXT');
      add('session_peer_deliveries','reminded_via','reminded_via TEXT');
      add('session_peer_deliveries','hook_offered_run','hook_offered_run TEXT');
      add('session_peer_requests','stalled_at_ms','stalled_at_ms INTEGER');
      add('session_external_requests','reminded_at_ms','reminded_at_ms INTEGER');
      add('session_external_requests','reminded_via','reminded_via TEXT');
      add('session_external_requests','hook_offered_run','hook_offered_run TEXT');
      add('session_external_requests','stalled_at_ms','stalled_at_ms INTEGER');
      db.exec(`CREATE INDEX IF NOT EXISTS session_communication_events_undelivered_age
          ON session_communication_events(created_at_ms,event_id)
          WHERE accepted_input_id IS NULL AND status NOT IN ('held','retained','received');
        CREATE INDEX IF NOT EXISTS session_peer_events_undelivered_age
          ON session_peer_events(created_at_ms,event_id)
          WHERE accepted_input_id IS NULL AND status NOT IN ('held','retained','received');
        CREATE INDEX IF NOT EXISTS session_communication_events_pending_delivery ON session_communication_events((1))
          WHERE status NOT IN ('received','retained');
        -- Single-row lookups the coordinator, author resolution and every live update make. Each
        -- used to read its whole table; together with the sessions table they were re-read ~50 times
        -- in 15 s while the owner sat frozen with nothing in flight (2026-10-08). Narrow and equality-
        -- only, so none of them can satisfy another query's ORDER BY and take it over.
        CREATE INDEX IF NOT EXISTS session_peer_events_request ON session_peer_events(request_id);
        CREATE INDEX IF NOT EXISTS session_peer_events_accepted_input ON session_peer_events(accepted_input_id) WHERE accepted_input_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS session_peer_replies_request ON session_peer_replies(request_id);
        -- Inbox history's per-turn thread lookup; see session_communication_source_turn above.
        CREATE INDEX IF NOT EXISTS session_peer_source_turn ON session_peer_requests(source_turn_id);
        CREATE INDEX IF NOT EXISTS session_peer_deliveries_target_input ON session_peer_deliveries(target_input_id);
        CREATE INDEX IF NOT EXISTS session_communication_requests_routed ON session_communication_requests(routed_request_id) WHERE routed_request_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS session_peer_requests_open ON session_peer_requests(request_id) WHERE outcome IS NULL;
        -- The coordinator's open and canceled scans page by rowid; keyed on outcome, each page seeks
        -- its rowid range instead of re-sorting every open row.
        CREATE INDEX IF NOT EXISTS session_peer_open_reconcile ON session_peer_requests(outcome) WHERE outcome IS NULL;
        CREATE INDEX IF NOT EXISTS session_peer_requests_canceled ON session_peer_requests(outcome) WHERE outcome='canceled';
        CREATE INDEX IF NOT EXISTS session_communication_events_late_retained ON session_communication_events(status)
          WHERE status='retained' AND created_at_ms>${RETAINED_WRITES_REDELIVERED_UNTIL_MS};
        CREATE INDEX IF NOT EXISTS session_peer_events_late_retained ON session_peer_events(status)
          WHERE status='retained' AND created_at_ms>${RETAINED_WRITES_REDELIVERED_UNTIL_MS};
        CREATE INDEX IF NOT EXISTS sessions_inbox ON sessions(id) WHERE json_extract(native_metadata_json,'$.inbox')=1;
        -- Session search resolves each archive hit to its imported session; without this it parsed all
        -- 5,800 sessions' metadata (11 MB of JSON) about ten times per search (2026-11-04).
        CREATE INDEX IF NOT EXISTS sessions_imported_source ON sessions(json_extract(native_metadata_json,'$.source.id'),json_extract(native_metadata_json,'$.source.branch'))
          WHERE json_extract(native_metadata_json,'$.origin')='imported';
        -- Thread refresh lists forwarded replies on every usage reading; it parsed every request's payload.
        CREATE INDEX IF NOT EXISTS session_communication_forwarded ON session_communication_requests(created_at_ms) WHERE json_extract(payload_json,'$.forwardedReply') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS session_peer_forwarded ON session_peer_requests(created_at_ms) WHERE json_extract(payload_json,'$.forwardedReply') IS NOT NULL;
        -- The sign-in renewal hold reads one account's failed renewals by action name on every usage
        -- check; it scanned every request (835 ms on 2026-11-12) and hid ones older than two days.
        CREATE INDEX IF NOT EXISTS session_peer_failed_action ON session_peer_requests(action_id) WHERE outcome='failed';
        -- Whether a later renewal for any account got past a Mac obstacle reads its answered renewals by action name.
        CREATE INDEX IF NOT EXISTS session_peer_requests_action ON session_peer_requests(action_id);`);
      // Claude sign-in holds: the episode, the held turns, refused accounts and the drill (signin-hold.ts).
      db.exec(SIGNIN_HOLD_SCHEMA);
      // Inputs agents posted through his intake or sign-in, found by the September 23, 2026 audit
      // (docs/runbooks/THINKERING-CAPTURE.md#nothing-but-him). Applied only where the exact input and
      // author exist, so another instance's ledger is untouched. A correction never re-labels in the
      // other direction; add a row here, in review, for any later one.
      const correct=db.query(`INSERT OR IGNORE INTO session_input_author_corrections(input_id,author_session_id,reason)
        SELECT ?1,(SELECT id FROM sessions WHERE id=?2),?3 WHERE EXISTS(SELECT 1 FROM session_inputs WHERE id=?1 AND origin='human')`);
      for(const [inputId,sessionId,reason] of [
        ['capture:913790e47e8cd27302671d83aafb4744915f9903aed239fcd19233e90f6d19c1',3572,'The Thinkering agent posted this test through the capture intake with the app\'s key (2026-09-23).'],
        ['capture:0efbbf3dd0a230eb318e8a2f1f462b665d1277039eed3771ff874b2e02124178',3572,'The Thinkering agent posted this test through the capture intake with the app\'s key (2026-09-23).'],
        ['capture:3427ddf59583d32229017ff81267672751ffaeaf73f4b5a7c5e874da0b8c38c5',3572,'The Thinkering agent posted this test through the capture intake with the app\'s key (2026-09-23).'],
        ['capture:e075516f9458a7e9024092c52f2e22bb0feb7b3a193f40c1f935da34eacde2a8',null,'An agent on the Mac posted this delivery check with a device key it made for the capture helper (2026-09-23).'],
        ['capture:9fd62edcab6b1647a38717c772d1bf967eed94bc393436ba04b52a62a3f39563',null,'The Mac Voice Memos watcher sent an agent-authored delivery probe without an agent marker (mac:258, 2026-11-03).'],
        ['a939f495-9319-4d39-ad0f-b3076a67d1d5',null,'An agent on the Mac signed in with the shared sign-in secret and sent this to test the Mac link (2026-09-18).'],
        ['a6b5b14b-06c4-496e-b4d6-f2c2800e3588',null,'An agent on the Mac signed in with the shared sign-in secret and sent this to test the Mac link (2026-09-18).'],
        ['8c51f324-70c2-4c6b-80b4-c80a0c3d7142',null,'An agent on the Mac signed in with the shared sign-in secret and sent this to test the Mac link (2026-09-18).'],
        ['d2a82dfd-3404-4dbf-86fc-0a24beea9018',null,'An agent on the Mac signed in with the shared sign-in secret and sent this to test the Mac link (2026-09-18).'],
        ['e12bca9f-64b1-4550-ae84-15b19eb02139',null,'An agent on the Mac signed in with the shared sign-in secret and sent this to test the Mac link (2026-09-18).'],
        ['2fc1b0bc-0818-4c22-b130-eed40c72a04a',null,'An agent on the Mac signed in with the shared sign-in secret and started this to test the Mac link (2026-09-18).'],
        ['04f086f4-459e-41c4-a8c6-e1c7562e0ba4',null,'An agent on the Mac signed in with the shared sign-in secret and sent this to test the Mac link (2026-09-18).'],
        ['334de17b-fb9b-4708-a9aa-f3226a6c5f1b',3275,'The agent building session attention pinned this session to test pinning (2026-09-17).'],
        ['3b5441db-e747-4a34-ba68-70653b415b46',3275,'The agent building session attention unpinned this session to test pinning (2026-09-17).'],
      ] as const)correct.run(inputId,sessionId,reason);
      // A question is a decision he owes or something to read; where it came from; and the Inbox
      // attention generation it was raised at (docs/plans/2026-09-23-attention-that-ends.md).
      add('inbox_questions','kind',"kind TEXT NOT NULL DEFAULT 'decision'");
      add('inbox_questions','origin',"origin TEXT NOT NULL DEFAULT 'declared'");
      add('inbox_questions','generation','generation INTEGER');
      // When a question he set aside comes back in front of him (ISO instant); null for one set aside with no time.
      add('inbox_questions','defer_until','defer_until TEXT');
      // When he pinned a thread: pinned threads lead the Open list (Tejas, 2026-11-04: "I want to be able to pin some of the threads").
      add('inbox_topics','pinned_at','pinned_at TEXT');
      // Which house the thread lives in (discussions, building, everyday, notices); null reads as discussions (Tejas, 2026-11-24: "just like add a tab for discussion here").
      add('inbox_topics','house','house TEXT');
      add('session_peer_requests','thread_root_input_id','thread_root_input_id TEXT');
      db.exec(`UPDATE sessions
        SET agent_session_uuid = json_extract(native_metadata_json, '$.source.nativeId')
        WHERE provider_id = 'chatgpt'
          AND json_extract(native_metadata_json, '$.origin') = 'imported'
          AND (agent_session_uuid IS NULL OR agent_session_uuid = '')
          AND json_extract(native_metadata_json, '$.source.nativeId') IS NOT NULL;`);
      // Gemini app chats imported as read-only evidence before Gemini was a provider (2026-12-10).
      db.exec(`UPDATE sessions
        SET provider_id = 'gemini-web',
          agent_session_uuid = substr(json_extract(native_metadata_json, '$.source.nativeId'), 14),
          native_metadata_json = json_set(native_metadata_json, '$.model', 'gemini-app', '$.nativeBinding',
            json_object('accountScope', 'gemini:tejastej.dc@gmail.com', 'sessionId', substr(json_extract(native_metadata_json, '$.source.nativeId'), 14)))
        WHERE provider_id = 'gemini'
          AND json_extract(native_metadata_json, '$.origin') = 'imported'
          AND json_extract(native_metadata_json, '$.source.nativeId') GLOB 'conversation:c_[0-9a-f]*';`);
      initializePresentationChanges(db);
      initializeNativeUnsentRecovery(db);
      initializeStartupAttention(db);
      initializeInboxReviewReplies(db);
      initializeReturnAuditObligations(db);
      initializeRunnerSchema(db);
      initializeArchiveImportObservation(db);
      // Offline imports enforce DML foreign keys and check changed relationships separately.
      // A serving owner that changes schema still performs the full check.
      const schemaVersionNow = (db.query('PRAGMA schema_version').get() as { schema_version: number }).schema_version;
      if (!offlineMigration && schemaVersionNow !== schemaVersionAtOpen) {
        const violation = db.query('PRAGMA foreign_key_check').get();
        if (violation) throw new Error(`Session owner migration violates a foreign key: ${JSON.stringify(violation)}`);
      }
    // Immediate: it reads the schema and then writes (idempotent inserts, index statements). A
    // deferred transaction that upgrades to write fails at once with SQLITE_BUSY when the running
    // service has committed in between, whatever the busy timeout; that failed a deployment's run
    // claim twice on 2026-09-23 while sessions were active. Taking the write lock first waits instead.
    }).immediate();
  } finally {
    if (!offlineMigration) db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`);
  }
}
