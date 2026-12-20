import {HELD_RESOLUTION_SCOPE,heldResolutionCurrentSql} from './held-message-resolution';
import { ensureKeepWorkingTable } from "./keep-working";
import { ensureApiCreditSpendTable } from "./claude-api-route";
import {renumberWaitingStarts,START_ORDER_SQL,decideStart,deferStart,ensureStartPaceTables,recordStart,slotWaitingStarts,startIsExempt,startPaceConfig,type StartPaceConfig} from './start-pace';
import { initializeSessionOwnerSchema } from "./session-schema";
import {threadOnlyReturnInputSql} from './inbox-request-root';
import { createHash, randomUUID } from "node:crypto";
import { SIGNIN_WORKER, signInWorkerActionId } from "./signin-hold-view";
import { sessionAddress } from "./session-address";
import { lstatSync, readdirSync } from "node:fs";
import { db, initializeLedgerSchema, schemaVersionAtOpen } from "./state-database";
import { initializeRouterSearchIndex, projectRouterSearchSource, refreshRouterSearchTurnIdentity } from "./router-search-index";
import { isolatedSessionThread, resolveReplySession, visibleSlackRootSql } from "./slack-thread-identity";
import {
  ARCHIVED_QUEUED_TURN_ERROR,
  QUEUED_TURN_STATUS_TEXT,
  RETRYING_PROVIDER_TURN_STATUS_TEXT,
  parkedProviderTurnStatusText,
  terminalProjectionFailureNotice,
} from "./text";

export { db } from "./state-database";
import { survivableRunKinds as survivableRunKindsIn } from "./execution-survival";
import { log } from "./log";
import { quietOnlyAdmits } from './quiet-hours';
import { OWNER_DRAIN_WITHDRAWAL_REASON } from './runner-leases';
import {CLAUDE_ALLOWANCE_HOLD_UNTIL_MS} from './claude-allowance-hold';
import {CodexAdmissionHolds,codexAdmissionHoldFact,codexHoldKind,expiredCodexRunnerHolds,isSharedRuntimeMaintenance,runtimeMaintenanceDrainOver} from './codex-admission-holds';
import {sameRuntimeMaintenanceBinding,type RuntimeMaintenanceBinding,type RuntimeMaintenanceState} from './codex-runtime-maintenance';
import {isProcessIdentity} from './runtime-identity';
import {astraModelSqlPredicate} from './aliases';

// Only the canonical writer owns schema upgrades. Read executors open a physically read-only
// connection and must never run migration code during module initialization.
// These early control tables precede the base schema batch below. Commit their schema and
// seed rows together too, rather than paying eleven disk syncs on a fresh ledger.
if (initializeLedgerSchema) db.transaction(() => {
db.exec(`CREATE TABLE IF NOT EXISTS provider_usage_cache (
  provider TEXT PRIMARY KEY CHECK (provider IN ('codex', 'claude-code')),
  generation INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  limits_json TEXT NOT NULL DEFAULT '{}'
)`);
db.exec(`CREATE TABLE IF NOT EXISTS codex_admission_holds (
  holder TEXT PRIMARY KEY,
  recovery_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
)`);
// Google joins through an additive table: deployment never rebuilds the live provider cache.
db.exec(`CREATE TABLE IF NOT EXISTS antigravity_usage_cache (
  provider TEXT PRIMARY KEY CHECK (provider = 'antigravity'),
  generation INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  limits_json TEXT NOT NULL DEFAULT '{}'
)`);
// A human control has one durable gate, independent of any agent's execution or the
// coordinator process. Both native and adapter claim paths consult this row.
db.exec(`CREATE TABLE IF NOT EXISTS global_pause (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  generation INTEGER NOT NULL DEFAULT 0,
  action_id TEXT,
  changed_at_ms INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO global_pause(singleton) VALUES(1);
CREATE TABLE IF NOT EXISTS global_pause_targets (
  generation INTEGER NOT NULL,
  turn_id INTEGER NOT NULL,
  session_id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  title TEXT NOT NULL,
  requested_at_ms INTEGER NOT NULL,
  stop_error TEXT,
  resumed_action_id TEXT,
  PRIMARY KEY(generation,turn_id)
);
CREATE TABLE IF NOT EXISTS global_pause_actions (
  action_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL CHECK(paused IN (0,1)),
  generation INTEGER NOT NULL,
  session_ids_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS global_pause_peer_state (
  peer TEXT PRIMARY KEY,
  generation INTEGER NOT NULL DEFAULT 0,
  acknowledged_generation INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  snapshot_json TEXT,
  last_reached_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS global_pause_exceptions (
  generation INTEGER NOT NULL,
  machine TEXT NOT NULL,
  session_id INTEGER NOT NULL,
  PRIMARY KEY(generation,machine,session_id)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS focus_hold (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  until_ms INTEGER,
  label TEXT,
  since_ms INTEGER,
  action_id TEXT
);
INSERT OR IGNORE INTO focus_hold(singleton) VALUES(1);
CREATE TABLE IF NOT EXISTS focus_hold_actions (
  action_id TEXT PRIMARY KEY,
  held INTEGER NOT NULL CHECK(held IN (0,1)),
  until_ms INTEGER,
  label TEXT
);
CREATE TABLE IF NOT EXISTS focus_capture_review_actions (
  action_id TEXT PRIMARY KEY REFERENCES focus_hold_actions(action_id),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
);
CREATE TABLE IF NOT EXISTS focus_held_captures (
  capture_id TEXT PRIMARY KEY,
  input_id TEXT NOT NULL UNIQUE REFERENCES session_inputs(id),
  input_position INTEGER NOT NULL UNIQUE,
  held_at_ms INTEGER NOT NULL,
  released_at_ms INTEGER,
  release_action_id TEXT
);
CREATE INDEX IF NOT EXISTS focus_held_captures_pending ON focus_held_captures(input_position DESC) WHERE released_at_ms IS NULL;
CREATE TABLE IF NOT EXISTS focus_capture_release_actions (
  action_id TEXT PRIMARY KEY,
  capture_ids_json TEXT NOT NULL,
  released_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_proposals (
  capture_id TEXT PRIMARY KEY,
  reporter_key TEXT NOT NULL,
  reporter_session TEXT,
  title TEXT NOT NULL,
  capture_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('proposed','accepted','declined','handled','duplicate')),
  todo_id TEXT,
  todo_error TEXT,
  created_at_ms INTEGER NOT NULL,
  decided_at_ms INTEGER,
  admitted_input_id TEXT,
  todo_closed_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS agent_proposals_open ON agent_proposals(state,created_at_ms);
CREATE INDEX IF NOT EXISTS agent_proposals_reporter ON agent_proposals(reporter_key,created_at_ms)`);

}).immediate();

const localPauseMachine=process.env.CONCIERGE_PEER_NAME==='mac'?'mac':'cloud';

export function globalPauseState():{paused:boolean;generation:number;actionId:string|null;changedAtMs:number} {
  const row=db.query('SELECT paused,generation,action_id,changed_at_ms FROM global_pause WHERE singleton=1').get() as
    {paused:number;generation:number;action_id:string|null;changed_at_ms:number};
  return {paused:row.paused===1,generation:row.generation,actionId:row.action_id,changedAtMs:row.changed_at_ms};
}
export function globalPauseHoldsSession(sessionId:number):boolean {
  const pause=globalPauseState();
  return pause.paused&&!db.query('SELECT 1 FROM global_pause_exceptions WHERE generation=? AND machine=? AND session_id=?')
    .get(pause.generation,localPauseMachine,sessionId);
}
export function focusCaptureReviewEnabled():boolean {
  return process.env.CONCIERGE_FOCUS_CAPTURE_REVIEW_ENABLED==='1';
}
export function focusHoldState(nowMs=Date.now()):{held:boolean;untilMs:number|null;label:string|null;since:number|null;reviewCaptures:boolean} {
  const row=db.query(`SELECT hold.until_ms,hold.label,hold.since_ms,review.enabled AS review_captures
    FROM focus_hold hold LEFT JOIN focus_capture_review_actions review ON review.action_id=hold.action_id
    WHERE hold.singleton=1`).get() as
    {until_ms:number|null;label:string|null;since_ms:number|null;review_captures:number|null};
  const held=row.until_ms!==null&&nowMs<row.until_ms;
  return {held,untilMs:held?row.until_ms:null,label:held?row.label:null,since:held?row.since_ms:null,
    reviewCaptures:held&&row.review_captures===1&&focusCaptureReviewEnabled()};
}

const executionChangeListeners = new Set<() => void>();
const turnFactListeners = new Set<(turnId:number,kind:string)=>void>();
export function observeTurnFacts(listener:(turnId:number,kind:string)=>void) {
  turnFactListeners.add(listener);
  return ()=>{turnFactListeners.delete(listener);};
}
function turnFactChanged(turnId:number,kind:string) {
  for(const listener of turnFactListeners)listener(turnId,kind);
  // Requests observe the settled execution, not the provider's output stream. Wake their
  // owner as soon as any provider turn ends so a proven failed start reaches its sender.
  if(kind==='terminal')executionChanged();
}
export function observeExecutionChanges(listener: () => void) {
  executionChangeListeners.add(listener);
  return () => { executionChangeListeners.delete(listener); };
}
export function executionChanged() {
  queueMicrotask(() => { for (const listener of executionChangeListeners) listener(); });
}

function columns(table: string): Set<string> {
  return new Set(
    db.query(`PRAGMA table_info(${table})`).all().map((row: any) => String(row.name)),
  );
}

function addColumn(table: string, name: string, sql: string) {
  if (!columns(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${sql}`);
}

const codexRemoteMirrorEventsSchema = `(
  observation_sequence    INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_thread_uuid    TEXT NOT NULL,
  provider_item_id        TEXT NOT NULL,
  provider_turn_id        TEXT NOT NULL,
  authorizing_session_id  INTEGER REFERENCES sessions(id),
  item_kind               TEXT NOT NULL CHECK(item_kind IN ('user', 'agent')),
  payload_text            TEXT NOT NULL,
  slack_channel_id        TEXT NOT NULL,
  slack_thread_ts         TEXT NOT NULL,
  client_msg_id           TEXT NOT NULL UNIQUE,
  status                  TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'sending', 'delivered', 'parked')),
  slack_message_ts        TEXT,
  attempts                INTEGER NOT NULL DEFAULT 0,
  error                   TEXT,
  next_attempt_ms         INTEGER,
  created_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(provider_thread_uuid, provider_item_id)
)`;

// A fresh ledger must not durably commit each DDL statement separately. Reserve the
// writer once and commit the base schema together, retaining SQLite's durability policy.
if (initializeLedgerSchema) db.transaction(() => db.exec(`
CREATE TABLE IF NOT EXISTS channels (
  slack_channel_id   TEXT PRIMARY KEY,
  slack_channel_name TEXT NOT NULL,
  group_name         TEXT,
  name               TEXT,
  vault_path         TEXT NOT NULL,
  code_path          TEXT,
  additional_paths   TEXT DEFAULT '[]',
  -- codex here is the "nobody chose one" sentinel, not a selection. Readers
  -- resolve it through aliases.ts configuredProviderDefault, which applies
  -- DEFAULT_PROVIDER_ALIAS; keep the two spellings in step.
  provider_default   TEXT NOT NULL DEFAULT 'codex',
  mode               TEXT NOT NULL DEFAULT 'agent-auto',
  bot_user_id        TEXT,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sessions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  slack_channel_id   TEXT NOT NULL,
  slack_thread_ts    TEXT NOT NULL,
  provider_id        TEXT NOT NULL,
  agent_session_uuid TEXT,
  parent_session_id  INTEGER,
  parent_message_idx INTEGER,
  status             TEXT NOT NULL DEFAULT 'idle',
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_turn_at       DATETIME,
  UNIQUE(slack_channel_id, slack_thread_ts, provider_id)
);

CREATE TABLE IF NOT EXISTS turns (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id         INTEGER NOT NULL REFERENCES sessions(id),
  slack_user_msg_ts  TEXT NOT NULL,
  slack_bot_msg_ts   TEXT,
  user_text          TEXT NOT NULL,
  agent_text         TEXT,
  status             TEXT NOT NULL DEFAULT 'queued',
  started_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at           DATETIME,
  UNIQUE(session_id, slack_user_msg_ts)
);
CREATE INDEX IF NOT EXISTS turns_queued_order ON turns(id) WHERE status='queued';

CREATE TABLE IF NOT EXISTS turn_dependencies (
  turn_id INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  prerequisite_turn_id INTEGER NOT NULL REFERENCES turns(id) ON DELETE RESTRICT,
  satisfied_at TEXT,
  outcome TEXT,
  outcome_summary TEXT,
  PRIMARY KEY (turn_id, prerequisite_turn_id),
  CHECK (prerequisite_turn_id < turn_id)
);
CREATE INDEX IF NOT EXISTS turn_dependencies_prerequisite ON turn_dependencies(prerequisite_turn_id, turn_id) WHERE satisfied_at IS NULL;

CREATE TABLE IF NOT EXISTS routed_requests (
  request_id TEXT PRIMARY KEY,
  source_channel TEXT NOT NULL,
  source_message_ts TEXT NOT NULL,
  action_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'accepted',
  owner_instance_id TEXT,
  receipt_json TEXT,
  publication_json TEXT,
  message_ts TEXT,
  turn_id INTEGER REFERENCES turns(id) ON DELETE SET NULL,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(source_channel, source_message_ts, action_id),
  UNIQUE(channel_id, message_ts)
);
CREATE INDEX IF NOT EXISTS routed_requests_channel ON routed_requests(channel_id, status);

CREATE TABLE IF NOT EXISTS session_communication_requests (
  request_id TEXT PRIMARY KEY,
  source_channel TEXT NOT NULL,
  source_message_ts TEXT NOT NULL,
  source_turn_id INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  source_session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_root_ts TEXT NOT NULL,
  action_id TEXT NOT NULL,
  target_session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  target_channel TEXT NOT NULL,
  target_root_ts TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  routed_request_id TEXT,
  target_turn_id INTEGER REFERENCES turns(id) ON DELETE SET NULL,
  input_kind TEXT,
  status TEXT NOT NULL DEFAULT 'recorded',
  outcome TEXT,
  result_json TEXT,
  due_at_ms INTEGER NOT NULL,
  overdue_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  UNIQUE(source_channel, source_message_ts, action_id)
);
CREATE INDEX IF NOT EXISTS session_communication_pending ON session_communication_requests(status) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS session_communication_open_reconcile ON session_communication_requests(outcome) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS session_communication_due ON session_communication_requests(due_at_ms) WHERE outcome IS NULL AND overdue_at_ms IS NULL;
CREATE INDEX IF NOT EXISTS session_communication_turn_lookup ON session_communication_requests(target_turn_id);
CREATE INDEX IF NOT EXISTS session_communication_lab_source ON session_communication_requests(source_session_id,request_id);
CREATE INDEX IF NOT EXISTS session_communication_lab_target ON session_communication_requests(target_session_id,request_id);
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
CREATE TABLE IF NOT EXISTS session_communication_events (
  event_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES session_communication_requests(request_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('progress','final','overdue')),
  action_key TEXT UNIQUE,
  payload_json TEXT NOT NULL,
  routed_request_id TEXT,
  status TEXT NOT NULL DEFAULT 'recorded',
  error TEXT,
  created_at_ms INTEGER NOT NULL
);
-- The one-current-final index is created in session-schema.ts, after superseded_by_event_id exists.
CREATE INDEX IF NOT EXISTS session_communication_outbox ON session_communication_events(status) WHERE status<>'received';

CREATE TABLE IF NOT EXISTS routed_request_files (
  request_id TEXT NOT NULL REFERENCES routed_requests(request_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  filename TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY(request_id, position)
);
CREATE TABLE IF NOT EXISTS routed_input_events (
  channel_id TEXT NOT NULL,
  message_ts TEXT NOT NULL,
  input_json TEXT NOT NULL,
  PRIMARY KEY(channel_id, message_ts)
);

CREATE TABLE IF NOT EXISTS turn_commit_provenance (
  token       TEXT PRIMARY KEY,
  turn_id     INTEGER NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS turn_steering_messages (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id            INTEGER NOT NULL REFERENCES turns(id),
  slack_user_msg_ts  TEXT NOT NULL,
  reply_thread_ts    TEXT,
  user_text          TEXT NOT NULL,
  replay_text        TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'queued',
  provider_sent_at   DATETIME,
  error              TEXT,
  notice_status      TEXT NOT NULL DEFAULT 'not_needed',
  notice_attempts    INTEGER NOT NULL DEFAULT 0,
  notice_error       TEXT,
  notice_next_attempt_ms INTEGER,
  notice_parked_at   DATETIME,
  created_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(turn_id, slack_user_msg_ts)
);

CREATE TABLE IF NOT EXISTS slack_user_input_claims (
  slack_channel_id  TEXT NOT NULL,
  slack_user_msg_ts TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK(kind IN ('pending', 'turn', 'steering', 'capture', 'ignored', 'draining')),
  claim_token       TEXT NOT NULL,
  owner_instance_id TEXT,
  turn_id           INTEGER REFERENCES turns(id) ON DELETE CASCADE,
  reply_thread_ts   TEXT,
  user_id           TEXT,
  user_text         TEXT,
  files_json        TEXT NOT NULL DEFAULT '[]',
  inline_capture    INTEGER NOT NULL DEFAULT 0,
  capture_vault_status TEXT NOT NULL DEFAULT 'not_needed',
  capture_list_status TEXT NOT NULL DEFAULT 'not_needed',
  capture_list_item_id TEXT,
  capture_confirmation_status TEXT NOT NULL DEFAULT 'not_needed',
  capture_confirmation_attempts INTEGER NOT NULL DEFAULT 0,
  capture_confirmation_error TEXT,
  capture_confirmation_next_attempt_ms INTEGER,
  capture_confirmation_parked_at DATETIME,
  processing_error  TEXT,
  recovery_notice_status TEXT NOT NULL DEFAULT 'not_needed',
  recovery_notice_attempts INTEGER NOT NULL DEFAULT 0,
  recovery_notice_error TEXT,
  recovery_notice_next_attempt_ms INTEGER,
  recovery_notice_parked_at DATETIME,
  created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(slack_channel_id, slack_user_msg_ts)
);

CREATE TABLE IF NOT EXISTS process_instances (
  instance_id        TEXT PRIMARY KEY,
  pid                INTEGER NOT NULL,
  boot_id            TEXT NOT NULL,
  process_start_ticks TEXT,
  started_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  heartbeat_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  stopped_at         DATETIME
);

CREATE TABLE IF NOT EXISTS deployment_drain (
  singleton           INTEGER PRIMARY KEY CHECK (singleton=1),
  token               TEXT NOT NULL,
  owner_pid           INTEGER NOT NULL,
  owner_boot_id       TEXT NOT NULL,
  owner_start_ticks   TEXT NOT NULL,
  claimed_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- A sign-in he has started and not yet finished. It used to live only in the memory of the
-- process running it, so an update threw it away mid-flow and his pasted code came back as
-- "that code didn't work". Here it is work in progress like any other: the drain sees it and
-- waits, and a reloaded page can find it again. Its expiry bounds that wait, so an
-- abandoned sign-in cannot hold an update open.
CREATE TABLE IF NOT EXISTS pending_sign_ins (
  provider           TEXT PRIMARY KEY,
  owner_instance_id  TEXT NOT NULL,
  started_at_ms      INTEGER NOT NULL,
  expires_at_ms      INTEGER NOT NULL,
  runner_name        TEXT,
  operation_id       TEXT,
  profile_id         TEXT
);

CREATE TABLE IF NOT EXISTS background_job_status (
  turn_id            INTEGER NOT NULL REFERENCES turns(id),
  task_id            TEXT NOT NULL,
  description        TEXT NOT NULL,
  started_at_ms      INTEGER NOT NULL,
  told_30            INTEGER NOT NULL DEFAULT 0,
  told_60            INTEGER NOT NULL DEFAULT 0,
  holding_only       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(turn_id, task_id)
);

CREATE TABLE IF NOT EXISTS turn_delivery_chunks (
  turn_id            INTEGER NOT NULL REFERENCES turns(id),
  chunk_index        INTEGER NOT NULL,
  slack_ts           TEXT,
  delivered_at       DATETIME,
  PRIMARY KEY(turn_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS comparison_requests (
  request_id           TEXT PRIMARY KEY,
  slack_channel_id     TEXT NOT NULL,
  requested_by         TEXT NOT NULL,
  source_session_id    INTEGER NOT NULL,
  source_message_ts    TEXT NOT NULL,
  target_provider      TEXT NOT NULL,
  target_model         TEXT,
  comparison_thread_ts TEXT,
  turn_id              INTEGER,
  status               TEXT NOT NULL DEFAULT 'claimed',
  error                TEXT,
  created_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS fork_requests (
  request_id                    TEXT PRIMARY KEY,
  slack_channel_id              TEXT NOT NULL,
  requested_by                  TEXT NOT NULL,
  source_session_id             INTEGER NOT NULL REFERENCES sessions(id),
  source_message_ts             TEXT,
  source_message_excerpt        TEXT,
  provider_id                   TEXT NOT NULL,
  source_provider_session_uuid  TEXT NOT NULL,
  last_provider_turn_id         TEXT,
  cwd                           TEXT NOT NULL,
  additional_dirs_json          TEXT NOT NULL DEFAULT '[]',
  provider_request_key          TEXT NOT NULL UNIQUE,
  slack_client_msg_id           TEXT NOT NULL UNIQUE,
  status                        TEXT NOT NULL DEFAULT 'claimed',
  owner_instance_id             TEXT,
  forked_provider_session_uuid  TEXT,
  slack_message_ts              TEXT,
  delivery_attempts             INTEGER NOT NULL DEFAULT 0,
  error                         TEXT,
  created_at                    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at                    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS slack_thread_statuses (
  slack_channel_id       TEXT NOT NULL,
  slack_thread_ts        TEXT NOT NULL,
  slack_status_msg_ts    TEXT NOT NULL DEFAULT '',
  anchor_turn_id         INTEGER REFERENCES turns(id),
  message_generation     INTEGER NOT NULL DEFAULT 0,
  thread_tldr            TEXT,
  summary_through_turn_id INTEGER,
  desired_text           TEXT,
  desired_turn_id        INTEGER,
  desired_revision       INTEGER NOT NULL DEFAULT 0,
  projected_revision     INTEGER NOT NULL DEFAULT 0,
  projection_status      TEXT NOT NULL DEFAULT 'not_needed',
  projection_attempts    INTEGER NOT NULL DEFAULT 0,
  projection_error       TEXT,
  projection_next_attempt_ms INTEGER,
  projection_parked_at   DATETIME,
  created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(slack_channel_id, slack_thread_ts)
);

CREATE TABLE IF NOT EXISTS slack_root_summary_projections (
  slack_channel_id       TEXT NOT NULL,
  slack_thread_ts        TEXT NOT NULL,
  root_message_ts        TEXT NOT NULL,
  desired_text           TEXT NOT NULL,
  desired_turn_id        INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  desired_revision       INTEGER NOT NULL DEFAULT 1,
  projected_revision     INTEGER NOT NULL DEFAULT 0,
  projection_status      TEXT NOT NULL DEFAULT 'pending' CHECK(projection_status IN ('pending', 'sending', 'delivered', 'parked')),
  projection_attempts    INTEGER NOT NULL DEFAULT 0,
  projection_error       TEXT,
  projection_next_attempt_ms INTEGER,
  projection_parked_at   DATETIME,
  historical_length_repair_attempted INTEGER NOT NULL DEFAULT 0,
  comparison_ownership_repair_attempted INTEGER NOT NULL DEFAULT 0,
  created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(slack_channel_id, slack_thread_ts)
);

CREATE TABLE IF NOT EXISTS slack_agent_session_status_projections (
  slack_channel_id       TEXT NOT NULL,
  slack_thread_ts        TEXT NOT NULL,
  desired_status         TEXT NOT NULL CHECK(desired_status IN ('active', 'processing', 'suspended')),
  desired_revision       INTEGER NOT NULL DEFAULT 1,
  projected_revision     INTEGER NOT NULL DEFAULT 0,
  projection_status      TEXT NOT NULL DEFAULT 'pending' CHECK(projection_status IN ('pending', 'sending', 'delivered', 'parked')),
  projection_attempts    INTEGER NOT NULL DEFAULT 0,
  projection_error       TEXT,
  projection_next_attempt_ms INTEGER,
  projection_parked_at   DATETIME,
  created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(slack_channel_id, slack_thread_ts)
);

CREATE TABLE IF NOT EXISTS slack_agent_session_title_projections (
  slack_channel_id       TEXT NOT NULL,
  slack_thread_ts        TEXT NOT NULL,
  desired_title          TEXT NOT NULL CHECK(length(desired_title) BETWEEN 1 AND 200),
  desired_revision       INTEGER NOT NULL DEFAULT 1,
  projected_revision     INTEGER NOT NULL DEFAULT 0,
  projection_status      TEXT NOT NULL DEFAULT 'pending' CHECK(projection_status IN ('pending', 'sending', 'delivered', 'parked')),
  projection_attempts    INTEGER NOT NULL DEFAULT 0,
  projection_error       TEXT,
  projection_next_attempt_ms INTEGER,
  projection_parked_at   DATETIME,
  created_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(slack_channel_id, slack_thread_ts)
);

CREATE TABLE IF NOT EXISTS turn_reaction_cleanups (
  turn_id                 INTEGER PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
  cleanup_status          TEXT NOT NULL DEFAULT 'pending',
  cleanup_attempts        INTEGER NOT NULL DEFAULT 0,
  cleanup_error           TEXT,
  cleanup_next_attempt_ms INTEGER,
  cleanup_parked_at       DATETIME,
  created_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS turn_artifact_batches (
  turn_id             INTEGER PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
  ownership_token     TEXT NOT NULL UNIQUE,
  directory_path      TEXT NOT NULL UNIQUE,
  status              TEXT NOT NULL CHECK(status IN ('collecting', 'pending', 'delivered', 'parked', 'ambiguous', 'abandoned')),
  error               TEXT,
  created_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS turn_artifact_deliveries (
  artifact_id         TEXT PRIMARY KEY,
  turn_id             INTEGER NOT NULL REFERENCES turn_artifact_batches(turn_id) ON DELETE CASCADE,
  slack_channel_id    TEXT NOT NULL,
  slack_thread_ts     TEXT NOT NULL,
  source_path         TEXT NOT NULL,
  filename            TEXT NOT NULL,
  byte_size           INTEGER NOT NULL,
  source_device       TEXT NOT NULL,
  source_inode        TEXT NOT NULL,
  content_sha256      TEXT NOT NULL,
  source_mtime_ms     REAL NOT NULL,
  status              TEXT NOT NULL CHECK(status IN ('pending', 'sending', 'delivered', 'parked', 'ambiguous')),
  attempts            INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms     INTEGER,
  owner_instance_id   TEXT,
  slack_file_id       TEXT,
  error               TEXT,
  cleanup_after_ms    INTEGER,
  staging_removed_at  DATETIME,
  created_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(turn_id, filename)
);

CREATE TABLE IF NOT EXISTS todo_sync_state (
  slack_channel_id        TEXT PRIMARY KEY,
  base_json               TEXT NOT NULL DEFAULT '[]',
  conflict_signature      TEXT,
  historical_migration_complete INTEGER NOT NULL DEFAULT 0,
  ignored_slack_item_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS todo_sync_conflict_notices (
  slack_channel_id        TEXT NOT NULL,
  conflict_signature      TEXT NOT NULL,
  notice_text             TEXT NOT NULL,
  client_msg_id           TEXT NOT NULL UNIQUE,
  status                  TEXT NOT NULL DEFAULT 'prepared' CHECK(status IN ('prepared', 'pending', 'sending', 'delivered', 'parked')),
  owner_instance_id       TEXT,
  slack_message_ts        TEXT,
  attempts                INTEGER NOT NULL DEFAULT 0,
  error                   TEXT,
  next_attempt_ms         INTEGER,
  created_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(slack_channel_id, conflict_signature)
);

CREATE TABLE IF NOT EXISTS codex_remote_turns (
  provider_thread_uuid    TEXT NOT NULL,
  provider_turn_id        TEXT NOT NULL,
  authorizing_session_id  INTEGER REFERENCES sessions(id),
  slack_channel_id        TEXT NOT NULL,
  slack_thread_ts         TEXT NOT NULL,
  created_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(provider_thread_uuid, provider_turn_id)
);

CREATE TABLE IF NOT EXISTS codex_remote_mirror_events ${codexRemoteMirrorEventsSchema};

CREATE TABLE IF NOT EXISTS codex_remote_subscriptions (
  provider_thread_uuid    TEXT PRIMARY KEY,
  initialized_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS codex_remote_observed_items (
  provider_thread_uuid    TEXT NOT NULL,
  provider_item_id        TEXT NOT NULL,
  observed_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(provider_thread_uuid, provider_item_id)
);

CREATE TABLE IF NOT EXISTS codex_session_history_heads (
  session_id           INTEGER PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  provider_thread_uuid TEXT NOT NULL,
  head_digest          TEXT NOT NULL
);
`)).immediate();

function migrateLegacyCodexRemoteMirrorEvents() {
  const currentColumns = columns("codex_remote_mirror_events");
  if (currentColumns.has("observation_sequence")) return;

  const requiredLegacyColumns = [
    "provider_thread_uuid", "provider_item_id", "provider_turn_id", "item_kind",
    "payload_text", "slack_channel_id", "slack_thread_ts", "client_msg_id", "status",
    "slack_message_ts", "attempts", "error", "next_attempt_ms", "created_at", "updated_at",
  ];
  const supportedLegacyColumns = new Set([...requiredLegacyColumns, "authorizing_session_id"]);
  const missingColumns = requiredLegacyColumns.filter((name) => !currentColumns.has(name));
  const unexpectedColumns = [...currentColumns].filter((name) => !supportedLegacyColumns.has(name));
  if (missingColumns.length > 0 || unexpectedColumns.length > 0) {
    throw new Error(
      `Unsupported codex_remote_mirror_events schema: missing=${missingColumns.join(",") || "none"} ` +
        `unexpected=${unexpectedColumns.join(",") || "none"}`,
    );
  }

  const migrationTable = "codex_remote_mirror_events_with_sequence";
  if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(migrationTable)) {
    throw new Error(`Refusing to overwrite leftover migration table ${migrationTable}`);
  }
  const authorizingSession = currentColumns.has("authorizing_session_id")
    ? "authorizing_session_id"
    : "NULL";

  db.transaction(() => {
    const legacyCount = (db.query(
      "SELECT COUNT(*) AS count FROM codex_remote_mirror_events",
    ).get() as { count: number }).count;
    db.exec(`CREATE TABLE ${migrationTable} ${codexRemoteMirrorEventsSchema}`);
    db.exec(`
      INSERT INTO ${migrationTable} (
        provider_thread_uuid, provider_item_id, provider_turn_id, authorizing_session_id,
        item_kind, payload_text, slack_channel_id, slack_thread_ts, client_msg_id, status,
        slack_message_ts, attempts, error, next_attempt_ms, created_at, updated_at
      )
      SELECT
        provider_thread_uuid, provider_item_id, provider_turn_id, ${authorizingSession},
        item_kind, payload_text, slack_channel_id, slack_thread_ts, client_msg_id, status,
        slack_message_ts, attempts, error, next_attempt_ms, created_at, updated_at
      FROM codex_remote_mirror_events
      ORDER BY rowid
    `);
    const migratedCount = (db.query(
      `SELECT COUNT(*) AS count FROM ${migrationTable}`,
    ).get() as { count: number }).count;
    if (migratedCount !== legacyCount) {
      throw new Error(
        `Codex Remote mirror migration copied ${migratedCount} of ${legacyCount} rows`,
      );
    }
    const foreignKeyViolation = db.query(
      `PRAGMA foreign_key_check(${migrationTable})`,
    ).get();
    if (foreignKeyViolation) {
      throw new Error("Codex Remote mirror migration would violate a foreign key");
    }
    db.exec("DROP TABLE codex_remote_mirror_events");
    db.exec(`ALTER TABLE ${migrationTable} RENAME TO codex_remote_mirror_events`);
  })();
}

if (initializeLedgerSchema) {
// The turn queue queries open hosted executions even when a fixture imports only state.ts.
// Create this ledger table with its owning schema, before any claim can prepare its query.
db.exec(`CREATE TABLE IF NOT EXISTS executions (
  execution_id TEXT PRIMARY KEY,
  turn_id INTEGER NOT NULL REFERENCES turns(id),
  dispatch_attempt INTEGER NOT NULL,
  session_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  host_protocol INTEGER NOT NULL,
  supervisor TEXT NOT NULL,
  directory TEXT NOT NULL,
  unit TEXT,
  host_script TEXT,
  runtime TEXT,
  manifest_digest TEXT,
  processor_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('intended','live','exited','released','lost')),
  coordinator_instance_id TEXT,
  adoptions INTEGER NOT NULL DEFAULT 0,
  exit_code INTEGER,
  exit_signal TEXT,
  detail TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS executions_open ON executions(turn_id) WHERE state IN ('intended','live','exited');
-- Joins from a turn to its execution attempt; without it SQLite built a temporary index over every
-- execution on each ghost-turn sweep (2026-11-04).
CREATE INDEX IF NOT EXISTS executions_turn ON executions(turn_id,dispatch_attempt);`);
// One proof-backed recovery per exact Codex input. Keeping the full attempt proof beside
// the atomic queue transition prevents a second action ID from replaying the same input.
db.exec(`CREATE TABLE IF NOT EXISTS codex_unacknowledged_recoveries (
  accepted_input_id TEXT PRIMARY KEY REFERENCES session_inputs(id),
  request_id TEXT NOT NULL,
  turn_id INTEGER NOT NULL REFERENCES turns(id),
  provider_thread_id TEXT NOT NULL,
  proof_json TEXT NOT NULL,
  action_id TEXT NOT NULL,
  source_input_id TEXT NOT NULL,
  source_run_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS codex_unacknowledged_recoveries_request ON codex_unacknowledged_recoveries(request_id);`);
// The parked-run sweep's way to a Codex turn released when it parked (executions.ts, 2026-11-12).
db.exec("CREATE INDEX IF NOT EXISTS executions_released_codex ON executions(updated_at_ms) WHERE supervisor='codex-daemon' AND state='released'");
addColumn('executions','adopted_live','adopted_live INTEGER NOT NULL DEFAULT 0');
addColumn('executions','host_digest','host_digest TEXT');
addColumn('pending_sign_ins','runner_name','runner_name TEXT');
addColumn('pending_sign_ins','operation_id','operation_id TEXT');
addColumn('pending_sign_ins','profile_id','profile_id TEXT');
db.exec("CREATE INDEX IF NOT EXISTS executions_survival ON executions(provider,supervisor) WHERE adopted_live=1 AND state='released'");
db.transaction(() => {
migrateLegacyCodexRemoteMirrorEvents();

addColumn("turns", "turn_kind", "turn_kind TEXT NOT NULL DEFAULT 'slack_user'");
addColumn("global_pause_peer_state", "last_reached_at_ms", "last_reached_at_ms INTEGER");
db.exec(`UPDATE global_pause_peer_state SET last_reached_at_ms=updated_at_ms
  WHERE last_reached_at_ms IS NULL AND last_error IS NULL AND snapshot_json IS NOT NULL AND updated_at_ms>0`);

// A Slack message is one logical input even when Slack retries its event or
// provider timing changes how the router sees the thread. Backfill existing
// rows with ordinary turns first so upgrades preserve the oldest ownership.
db.exec(`
  INSERT OR IGNORE INTO slack_user_input_claims (
    slack_channel_id, slack_user_msg_ts, kind, claim_token, turn_id
  )
  SELECT s.slack_channel_id, t.slack_user_msg_ts, 'turn', 'legacy-turn:' || t.id, t.id
  FROM turns t
  JOIN sessions s ON s.id=t.session_id
  WHERE t.turn_kind IN ('slack_user', 'comparison');

  INSERT OR IGNORE INTO slack_user_input_claims (
    slack_channel_id, slack_user_msg_ts, kind, claim_token, turn_id
  )
  SELECT s.slack_channel_id, steering.slack_user_msg_ts,
         'steering', 'legacy-steering:' || steering.id, t.id
  FROM turn_steering_messages steering
  JOIN turns t ON t.id=steering.turn_id
  JOIN sessions s ON s.id=t.session_id
  WHERE t.turn_kind IN ('slack_user', 'comparison');
`);

addColumn("channels", "group_name", "group_name TEXT");
addColumn("deployment_drain", "purpose", "purpose TEXT NOT NULL DEFAULT 'restart' CHECK(purpose IN ('restart','worktree-retirement'))");
addColumn("channels", "name", "name TEXT");
addColumn("channels", "additional_paths", "additional_paths TEXT DEFAULT '[]'");
addColumn("channels", "provider_default", "provider_default TEXT NOT NULL DEFAULT 'codex'");
addColumn("channels", "mode", "mode TEXT NOT NULL DEFAULT 'agent-auto'");
addColumn("channels", "bot_user_id", "bot_user_id TEXT");
addColumn("channels", "canvas_id", "canvas_id TEXT");
addColumn("channels", "canvas_projected_commit", "canvas_projected_commit TEXT");
addColumn("channels", "list_id", "list_id TEXT");
addColumn("canvas_project_ensures", "title_clock", "title_clock INTEGER NOT NULL DEFAULT 0");
// Prepared Canvas binding: the last confirmed server and Mac paths, so status reads never wait on them.
addColumn("canvas_project_ensures", "server_cwd", "server_cwd TEXT");
addColumn("canvas_project_ensures", "server_checked_at_ms", "server_checked_at_ms INTEGER");
addColumn("canvas_project_ensures", "mac_path", "mac_path TEXT");
addColumn("canvas_project_ensures", "mac_checked_at_ms", "mac_checked_at_ms INTEGER");
addColumn("channels", "list_title_column_id", "list_title_column_id TEXT");
addColumn("channels", "list_completed_column_id", "list_completed_column_id TEXT");
addColumn("channels", "list_access_level", "list_access_level TEXT");
addColumn("channels", "list_creation_intent_id", "list_creation_intent_id TEXT");
addColumn("channels", "list_creation_started_at_ms", "list_creation_started_at_ms INTEGER");
addColumn("channels", "session_mode", "session_mode TEXT NOT NULL DEFAULT 'per-thread'");
addColumn("channels", "default_session_uuid", "default_session_uuid TEXT");
addColumn("sessions", "parent_message_idx", "parent_message_idx INTEGER");
// Cross-provider failover order per session. JSON array of ProviderId values.
// Default (null) means today's legacy behavior: Claude → Codex on `recoverExhaustedClaudeWork`.
// Operator can set an explicit chain via `router-actions.sh accounts provider-chain`.
// See docs/plans/2026-11-19-provider-account-rebuild-architecture.md §8.
addColumn("sessions", "provider_chain", "provider_chain TEXT");

// Dispatcher-signed binding of a Claude session UUID to the account the dispatcher
// chose for it. Supersedes the JSONL first-row `session-owner` header as the source
// of truth for which home the subprocess runs on. On 2026-11-19 the header pointed
// at tejas@chann.app for sessions whose dispatcher had picked hey@tejas.nyc, and the
// launcher silently rebound to chann.app, caching the refusal under the wrong label.
// See docs/plans/2026-11-19-provider-account-rebuild-architecture.md §4.
db.exec(`CREATE TABLE IF NOT EXISTS claude_session_account_bindings (
  session_uuid TEXT PRIMARY KEY,
  account_label TEXT NOT NULL,
  account_uuid TEXT,
  organization_uuid TEXT,
  bound_at_ms INTEGER NOT NULL,
  bound_by_dispatch_revision INTEGER NOT NULL DEFAULT 0
)`);
addColumn("turns", "owner_instance_id", "owner_instance_id TEXT");
addColumn("turns", "delivery_status", "delivery_status TEXT NOT NULL DEFAULT 'not_ready'");
addColumn("turns", "delivered_at", "delivered_at DATETIME");
addColumn("turns", "delivery_error", "delivery_error TEXT");
addColumn("turns", "delivery_attempts", "delivery_attempts INTEGER NOT NULL DEFAULT 0");
addColumn("turn_delivery_chunks", "replace_message_ts", "replace_message_ts TEXT");
addColumn("turns", "outbound_text", "outbound_text TEXT");
addColumn("turns", "replay_text", "replay_text TEXT");
addColumn("turns", "unreplayable_attachment_count", "unreplayable_attachment_count INTEGER NOT NULL DEFAULT 0");
addColumn("turns", "provider_started_at", "provider_started_at DATETIME");
addColumn("turns", "provider_duration_ms", "provider_duration_ms INTEGER");
addColumn("turns", "slack_reply_thread_ts", "slack_reply_thread_ts TEXT");
addColumn("turns", "response_tldr", "response_tldr TEXT");
addColumn("fork_requests", "source_message_excerpt", "source_message_excerpt TEXT");
addColumn("turns", "projection_mode", "projection_mode TEXT NOT NULL DEFAULT 'legacy'");
addColumn("turns", "wait_requested", "wait_requested INTEGER NOT NULL DEFAULT 0");
addColumn("turn_dependencies", "outcome_summary", "outcome_summary TEXT");
addColumn("turn_reaction_cleanups", "desired_present", "desired_present INTEGER NOT NULL DEFAULT 0");
addColumn("turn_reaction_cleanups", "desired_revision", "desired_revision INTEGER NOT NULL DEFAULT 0");
addColumn("turns", "progress_stream_ts", "progress_stream_ts TEXT");
addColumn("turns", "progress_stream_state", "progress_stream_state TEXT NOT NULL DEFAULT 'not_started'");
addColumn("turns", "progress_stream_error", "progress_stream_error TEXT");
addColumn("turns", "progress_activity_id", "progress_activity_id TEXT");
addColumn("turns", "stop_requested_at", "stop_requested_at DATETIME");
addColumn("turns", "progress_terminal_requested", "progress_terminal_requested INTEGER NOT NULL DEFAULT 0");
addColumn("slack_root_summary_projections", "historical_length_repair_attempted", "historical_length_repair_attempted INTEGER NOT NULL DEFAULT 0");
addColumn("slack_root_summary_projections", "comparison_ownership_repair_attempted", "comparison_ownership_repair_attempted INTEGER NOT NULL DEFAULT 0");
addColumn("slack_agent_session_status_projections", "initiator_user_id", "initiator_user_id TEXT");
addColumn("slack_agent_session_status_projections", "initial_title", "initial_title TEXT");
db.exec(`CREATE TABLE IF NOT EXISTS agent_progress_messages (
  turn_id INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL,
  message_ts TEXT,
  client_msg_id TEXT NOT NULL,
  chunks_json TEXT NOT NULL,
  creation_state TEXT NOT NULL DEFAULT 'pending' CHECK(creation_state IN ('pending', 'posting', 'posted')),
  dirty INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(turn_id, page_number)
);
CREATE INDEX IF NOT EXISTS agent_progress_messages_dirty
  ON agent_progress_messages(turn_id, page_number) WHERE dirty=1;`);
addColumn("turn_steering_messages", "notice_status", "notice_status TEXT NOT NULL DEFAULT 'not_needed'");
addColumn("turn_steering_messages", "notice_attempts", "notice_attempts INTEGER NOT NULL DEFAULT 0");
addColumn("turn_steering_messages", "notice_error", "notice_error TEXT");
addColumn("turn_steering_messages", "reply_thread_ts", "reply_thread_ts TEXT");
addColumn("turn_steering_messages", "notice_next_attempt_ms", "notice_next_attempt_ms INTEGER");
addColumn("turn_steering_messages", "notice_parked_at", "notice_parked_at DATETIME");
addColumn("turn_steering_messages", "unreplayable_attachment_count", "unreplayable_attachment_count INTEGER NOT NULL DEFAULT 0");
addColumn("slack_user_input_claims", "reply_thread_ts", "reply_thread_ts TEXT");
addColumn("slack_user_input_claims", "user_id", "user_id TEXT");
addColumn("slack_user_input_claims", "user_text", "user_text TEXT");
addColumn("slack_user_input_claims", "files_json", "files_json TEXT NOT NULL DEFAULT '[]'");
addColumn("slack_user_input_claims", "inline_capture", "inline_capture INTEGER NOT NULL DEFAULT 0");
addColumn("slack_user_input_claims", "capture_vault_status", "capture_vault_status TEXT NOT NULL DEFAULT 'not_needed'");
addColumn("slack_user_input_claims", "capture_list_status", "capture_list_status TEXT NOT NULL DEFAULT 'not_needed'");
addColumn("slack_user_input_claims", "capture_list_item_id", "capture_list_item_id TEXT");
addColumn("slack_user_input_claims", "capture_confirmation_status", "capture_confirmation_status TEXT NOT NULL DEFAULT 'not_needed'");
addColumn("slack_user_input_claims", "capture_confirmation_attempts", "capture_confirmation_attempts INTEGER NOT NULL DEFAULT 0");
addColumn("slack_user_input_claims", "capture_confirmation_error", "capture_confirmation_error TEXT");
addColumn("slack_user_input_claims", "capture_confirmation_next_attempt_ms", "capture_confirmation_next_attempt_ms INTEGER");
addColumn("slack_user_input_claims", "capture_confirmation_parked_at", "capture_confirmation_parked_at DATETIME");
addColumn("slack_user_input_claims", "processing_error", "processing_error TEXT");
addColumn("slack_user_input_claims", "recovery_notice_status", "recovery_notice_status TEXT NOT NULL DEFAULT 'not_needed'");
addColumn("slack_user_input_claims", "recovery_notice_attempts", "recovery_notice_attempts INTEGER NOT NULL DEFAULT 0");
addColumn("slack_user_input_claims", "recovery_notice_error", "recovery_notice_error TEXT");
addColumn("slack_user_input_claims", "recovery_notice_next_attempt_ms", "recovery_notice_next_attempt_ms INTEGER");
addColumn("slack_user_input_claims", "recovery_notice_parked_at", "recovery_notice_parked_at DATETIME");
addColumn("comparison_requests", "turn_id", "turn_id INTEGER");
addColumn("process_instances", "process_start_ticks", "process_start_ticks TEXT");
addColumn("slack_thread_statuses", "message_generation", "message_generation INTEGER NOT NULL DEFAULT 0");
addColumn("slack_thread_statuses", "anchor_turn_id", "anchor_turn_id INTEGER REFERENCES turns(id)");
backfillSlackThreadStatusAnchors();
addColumn("slack_thread_statuses", "desired_text", "desired_text TEXT");
addColumn("slack_thread_statuses", "desired_turn_id", "desired_turn_id INTEGER");
addColumn("slack_thread_statuses", "desired_revision", "desired_revision INTEGER NOT NULL DEFAULT 0");
addColumn("slack_thread_statuses", "projected_revision", "projected_revision INTEGER NOT NULL DEFAULT 0");
addColumn("slack_thread_statuses", "projection_status", "projection_status TEXT NOT NULL DEFAULT 'not_needed'");
addColumn("slack_thread_statuses", "projection_attempts", "projection_attempts INTEGER NOT NULL DEFAULT 0");
addColumn("slack_thread_statuses", "projection_error", "projection_error TEXT");
addColumn("slack_thread_statuses", "projection_next_attempt_ms", "projection_next_attempt_ms INTEGER");
addColumn("slack_thread_statuses", "projection_parked_at", "projection_parked_at DATETIME");
addColumn("turns", "status_message_generation", "status_message_generation INTEGER NOT NULL DEFAULT 0");
addColumn("turns", "status_desired_text", "status_desired_text TEXT");
addColumn("turns", "status_desired_revision", "status_desired_revision INTEGER NOT NULL DEFAULT 0");
addColumn("turns", "status_projected_revision", "status_projected_revision INTEGER NOT NULL DEFAULT 0");
addColumn("turns", "status_projection_status", "status_projection_status TEXT NOT NULL DEFAULT 'not_needed'");
// The minute recovery pass must inspect pending legacy statuses without scanning
// every retained turn on the interactive owner loop.
db.exec("CREATE INDEX IF NOT EXISTS turns_pending_status_projection ON turns(id) WHERE status_projection_status='pending'");
addColumn("turns", "status_projection_attempts", "status_projection_attempts INTEGER NOT NULL DEFAULT 0");
addColumn("turns", "status_projection_error", "status_projection_error TEXT");
addColumn("turns", "status_projection_next_attempt_ms", "status_projection_next_attempt_ms INTEGER");
addColumn("turns", "status_projection_parked_at", "status_projection_parked_at DATETIME");
addColumn("turns", "provider_turn_id", "provider_turn_id TEXT");
addColumn("turns", "trigger_key", "trigger_key TEXT");
addColumn("turns", "requested_by_user_id", "requested_by_user_id TEXT");
addColumn("turns", "provider_model", "provider_model TEXT");
addColumn("turns", "reasoning_effort", "reasoning_effort TEXT");
addColumn("turns", "provider_admission_intended_at", "provider_admission_intended_at DATETIME");
addColumn("turns", "provider_input_acknowledged_at", "provider_input_acknowledged_at DATETIME");
addColumn("turns", "stop_input_cutoff", "stop_input_cutoff INTEGER");
addColumn("turns", "input_context_received_by_turn_id", "input_context_received_by_turn_id INTEGER");
addColumn("turns", "dispatch_attempt", "dispatch_attempt INTEGER NOT NULL DEFAULT 0");
// Admission and execution records use the attempt for durable identity. A requeue
// may change scheduling state, but a writer must never reuse a previously spent attempt.
db.exec(`CREATE TRIGGER IF NOT EXISTS turns_dispatch_attempt_monotonic
  BEFORE UPDATE OF dispatch_attempt ON turns
  WHEN NEW.dispatch_attempt < OLD.dispatch_attempt
  BEGIN
    SELECT RAISE(ABORT, 'Turn dispatch attempt cannot decrease');
  END;`);
addColumn("turns", "dispatch_failure_class", "dispatch_failure_class TEXT");
// Every queued claim checks for a parked host in its session. Keep that lookup bounded even
// for long-lived conversations such as the Inbox router.
db.exec("CREATE INDEX IF NOT EXISTS turns_parked_host_session ON turns(session_id,id) WHERE status='parked' AND dispatch_failure_class='parked_ambiguous'");
addColumn("turns", "dispatch_next_attempt_ms", "dispatch_next_attempt_ms INTEGER");
// A human may move a waiting Inbox input ahead of other waiting inputs. Identity and
// admission history stay on the original turn; only the claim order changes.
addColumn("turns", "queue_priority", "queue_priority INTEGER NOT NULL DEFAULT 0");
db.exec("CREATE INDEX IF NOT EXISTS turns_session_queue_priority ON turns(session_id,queue_priority DESC,id) WHERE status='queued'");
// A deliberate saved wait is not a provider retry. These fields survive every requeue.
addColumn("turns", "saved_kind", "saved_kind TEXT CHECK(saved_kind IN ('scheduled','banked'))");
// Earlier saved-work drafts stored the same kind twice. Keep only the current rule.
if (columns("turns").has("saved_origin_kind")) db.exec("ALTER TABLE turns DROP COLUMN saved_origin_kind");
addColumn("turns", "saved_at_ms", "saved_at_ms INTEGER");
addColumn("turns", "saved_expires_at_ms", "saved_expires_at_ms INTEGER");
addColumn("turns", "saved_account", "saved_account TEXT");
addColumn("turns", "saved_window", "saved_window TEXT");
addColumn("turns", "saved_boundary_ms", "saved_boundary_ms INTEGER");
// The tightest used percentage a banked run may reach, fixed at admission (saved-work.ts).
addColumn("turns", "saved_ceiling_percent", "saved_ceiling_percent REAL");
// The allowance windows that ceiling was set in, and the ceiling a continuation inherits from its
// paused predecessor (saved-work.ts BankedCeiling).
addColumn("turns", "saved_ceiling_window_json", "saved_ceiling_window_json TEXT");
addColumn("turns", "saved_inherited_ceiling_json", "saved_inherited_ceiling_json TEXT");
addColumn("turns", "saved_alerted_at_ms", "saved_alerted_at_ms INTEGER");
addColumn("turns", "saved_manual_start", "saved_manual_start INTEGER NOT NULL DEFAULT 0");
addColumn("turns", "saved_quiet_only", "saved_quiet_only INTEGER NOT NULL DEFAULT 0 CHECK(saved_quiet_only IN (0,1))");
// Why a queued banked turn is not starting (saved-work.ts BankedWait), so a long wait names its cause.
addColumn("turns", "saved_wait_reason", "saved_wait_reason TEXT");
// Set before a planned banked yield cancels its run (banked-upkeep.ts): the cancellation is carried
// on by a continuation, so the request it serves stays open (session-inputs.ts carryingTurn).
addColumn("turns", "saved_yield_reason", "saved_yield_reason TEXT");
db.exec("CREATE INDEX IF NOT EXISTS banked_yields_awaiting ON turns(id) WHERE saved_yield_reason IS NOT NULL AND status='cancelled'");
addColumn("turns", "saved_repeat_ms", "saved_repeat_ms INTEGER");
addColumn("turns", "saved_daily_time", "saved_daily_time TEXT");
addColumn("turns", "saved_time_zone", "saved_time_zone TEXT");
addColumn("turns", "saved_root_id", "saved_root_id INTEGER");
addColumn("turns", "saved_sequence", "saved_sequence INTEGER");
// A firing's own scheduled instant. The claim clears dispatch_next_attempt_ms, so without this a
// firing that left the queue no longer knows when it was due and cannot place the next one.
if (!columns("turns").has("saved_fire_at_ms")) {
  addColumn("turns", "saved_fire_at_ms", "saved_fire_at_ms INTEGER");
  db.exec("UPDATE turns SET saved_fire_at_ms=dispatch_next_attempt_ms WHERE saved_kind='scheduled' AND status='queued' AND dispatch_next_attempt_ms>0");
}
// Why a waiting retry waits, decided where the hold is decided: 'usage' when every account was out of
// allowance. The status under his message read it from the error's wording, and when the wording
// changed it told him "the last attempt failed" during a usage hold (2026-10-08, 6:06 AM).
addColumn("turns", "dispatch_hold", "dispatch_hold TEXT");
ensureStartPaceTables(db);
db.exec("UPDATE turns SET dispatch_failure_class=NULL WHERE saved_kind='banked' AND status='queued' AND dispatch_failure_class='retryable'");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS saved_turn_firing ON turns(saved_root_id,saved_sequence) WHERE saved_root_id IS NOT NULL");
// The clock inspects one root per repeating schedule, then seeks its latest firing through
// saved_turn_firing. Historical firings must not be re-examined on every queue wake.
db.exec("CREATE INDEX IF NOT EXISTS saved_repeat_roots ON turns(id) WHERE saved_kind='scheduled' AND saved_repeat_ms IS NOT NULL AND saved_sequence=0 AND saved_root_id=id");
db.exec("CREATE INDEX IF NOT EXISTS standing_queued_repeats ON turns(id) WHERE status='queued' AND saved_kind='scheduled' AND saved_repeat_ms IS NOT NULL");
db.exec("CREATE INDEX IF NOT EXISTS standing_role_repeats ON turns(session_id,id) WHERE status='queued' AND saved_kind='scheduled' AND saved_repeat_ms IS NOT NULL");
db.exec("CREATE INDEX IF NOT EXISTS standing_last_turn ON turns(session_id,id DESC) WHERE ended_at IS NOT NULL");
db.exec(`CREATE TABLE IF NOT EXISTS saved_work_settings (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), quiet_start_hour INTEGER NOT NULL DEFAULT 0,
  quiet_end_hour INTEGER NOT NULL DEFAULT 6, reserve_percent INTEGER NOT NULL DEFAULT 25,
  wait_days INTEGER NOT NULL DEFAULT 7, time_zone TEXT NOT NULL DEFAULT 'America/New_York'
); INSERT OR IGNORE INTO saved_work_settings(singleton) VALUES(1)`);
addColumn("saved_work_settings", "time_zone", "time_zone TEXT NOT NULL DEFAULT 'America/New_York'");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS turns_unique_trigger_key ON turns(turn_kind, trigger_key) WHERE trigger_key IS NOT NULL");
addColumn("todo_sync_state", "historical_migration_complete", "historical_migration_complete INTEGER NOT NULL DEFAULT 0");
addColumn("todo_sync_state", "ignored_slack_item_ids_json", "ignored_slack_item_ids_json TEXT NOT NULL DEFAULT '[]'");
addColumn("todo_sync_conflict_notices", "owner_instance_id", "owner_instance_id TEXT");
addColumn("codex_remote_mirror_events", "authorizing_session_id", "authorizing_session_id INTEGER REFERENCES sessions(id)");
const codexRemoteTurnsNeedAuthorizationBackfill = !columns("codex_remote_turns").has("authorizing_session_id");
if (codexRemoteTurnsNeedAuthorizationBackfill) {
  db.transaction(() => {
    addColumn("codex_remote_turns", "authorizing_session_id", "authorizing_session_id INTEGER REFERENCES sessions(id)");
    db.exec(`
      UPDATE codex_remote_turns AS remote_turn
      SET authorizing_session_id=(
        SELECT event.authorizing_session_id
        FROM codex_remote_mirror_events AS event
        WHERE event.provider_thread_uuid=remote_turn.provider_thread_uuid
          AND event.provider_turn_id=remote_turn.provider_turn_id
          AND event.item_kind='user'
          AND event.authorizing_session_id IS NOT NULL
        ORDER BY event.observation_sequence
        LIMIT 1
      )
    `);
  })();
}
db.exec("CREATE INDEX IF NOT EXISTS sessions_provider_uuid_status_idx ON sessions(provider_id, agent_session_uuid, status)");
// Personal message marks belong to the common session owner. The exact provider
// message ID stays part of every key; browser storage is never the authority.
ensureKeepWorkingTable(db);
ensureApiCreditSpendTable(db);
db.exec(`CREATE TABLE IF NOT EXISTS session_message_reactions (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(session_id, message_id, emoji)
);
CREATE TABLE IF NOT EXISTS session_saved_messages (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(session_id, message_id)
);
CREATE INDEX IF NOT EXISTS session_saved_messages_recent ON session_saved_messages(created_at DESC);`);
db.exec("CREATE INDEX IF NOT EXISTS session_saved_messages_page ON session_saved_messages(created_at DESC,session_id DESC,message_id DESC)");
// The text is kept as it read when saved, so the Saved list can show what was kept
// without re-reading every provider transcript it came from.
addColumn("session_saved_messages", "excerpt", "excerpt TEXT");
// A followed message keeps the conversation it belongs to in his Following list. The Inbox
// is one session holding many request threads, so a thread is followed through its request
// message rather than through the session-wide followed flag.
db.exec(`CREATE TABLE IF NOT EXISTS session_followed_messages (
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  excerpt TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(session_id, message_id)
);
CREATE INDEX IF NOT EXISTS session_followed_messages_recent ON session_followed_messages(created_at DESC);`);
db.exec("CREATE INDEX IF NOT EXISTS session_followed_messages_page ON session_followed_messages(created_at DESC,session_id DESC,message_id DESC)");
db.exec("CREATE INDEX IF NOT EXISTS saved_work_queued_page ON turns(id DESC) WHERE saved_kind IS NOT NULL AND status='queued'");
// Which sessions ran banked work recently, so their spending is not counted as his own when
// sizing what is held for him (saved-work.ts bankedSessionsFor). Partial: banked turns are few.
db.exec("CREATE INDEX IF NOT EXISTS banked_turns_by_saved_at ON turns(saved_at_ms,session_id) WHERE saved_kind='banked'");
// Scheduled work that missed its expiry and has not yet raised its one alert; saved-work inspection reads only these.
db.exec("CREATE INDEX IF NOT EXISTS saved_work_missed_unalerted ON turns(id) WHERE saved_kind='scheduled' AND status='error' AND saved_alerted_at_ms IS NULL AND saved_expires_at_ms IS NOT NULL");
db.exec("CREATE INDEX IF NOT EXISTS fork_requests_slack_root_idx ON fork_requests(slack_channel_id, slack_message_ts)");
db.exec("CREATE INDEX IF NOT EXISTS comparison_requests_slack_root_idx ON comparison_requests(slack_channel_id, comparison_thread_ts)");
db.exec("CREATE INDEX IF NOT EXISTS codex_remote_mirror_events_status_attempt_sequence_idx ON codex_remote_mirror_events(status, next_attempt_ms, observation_sequence)");
db.exec("CREATE INDEX IF NOT EXISTS codex_remote_mirror_events_thread_status_sequence_idx ON codex_remote_mirror_events(slack_channel_id, slack_thread_ts, status, observation_sequence)");
}).immediate();
// This schema owner changes foreign_keys before its own transaction. Keep it outside
// the legacy-upgrade batch so that SQLite can apply that connection-level setting.
initializeSessionOwnerSchema(db, schemaVersionAtOpen);
// Older continuations used retryable for a time deliberately chosen by the agent.
// Preserve that intent before normalizing the old retry vocabulary. Session inputs
// are initialized above, so this also works on checkouts with old ledger rows.
db.exec(`UPDATE turns SET dispatch_failure_class='chosen_time'
  WHERE status='queued' AND dispatch_failure_class='retryable'
    AND accepted_input_id IN (
      SELECT id FROM session_inputs WHERE scope='turn-continuation'
        AND json_extract(payload_json,'$.continuation.reason.kind')='boundary'
        AND json_extract(payload_json,'$.continuation.reason.waitUntilMs') IS NOT NULL
    )`);
db.exec("UPDATE turns SET dispatch_failure_class='backoff' WHERE dispatch_failure_class='retryable'");
initializeRouterSearchIndex(db);
}

export type ChannelMode = "agent-auto" | "agent-tag" | "silent";
export type SessionMode = "per-thread" | "single-persistent";
export type ProviderId = "codex" | "claude-code" | "antigravity" | "chatgpt" | "gemini-web";

export interface RecoverableTurnRow {
  id: number;
  session_id: number;
  slack_channel_id: string;
  slack_thread_ts: string;
  slack_user_msg_ts: string;
  slack_bot_msg_ts: string | null;
  slack_reply_thread_ts: string | null;
  response_tldr: string | null;
  provider_duration_ms: number | null;
  agent_text: string | null;
  outbound_text: string | null;
  status: "running" | "delivering";
  owner_instance_id: string | null;
  owner_pid: number | null;
  owner_boot_id: string | null;
  owner_process_start_ticks: string | null;
  provider_admission_intended_at: string | null;
  turn_kind: string;
  requested_by_user_id: string | null;
  projection_mode: TurnProjectionMode;
  progress_stream_ts: string | null;
  progress_stream_state: TurnProgressStreamRow["progress_stream_state"];
  progress_activity_id: string | null;
  stop_requested_at: string | null;
  dispatch_attempt: number;
}

export interface TurnArtifactBatchRow {
  turn_id: number;
  ownership_token: string;
  directory_path: string;
  status: "collecting" | "pending" | "delivered" | "parked" | "ambiguous" | "abandoned";
  error: string | null;
}

export interface TurnArtifactDeliveryRow {
  artifact_id: string;
  turn_id: number;
  slack_channel_id: string;
  slack_thread_ts: string;
  directory_path: string;
  source_path: string;
  filename: string;
  byte_size: number;
  source_device: string;
  source_inode: string;
  content_sha256: string;
  source_mtime_ms: number;
  status: "pending" | "sending" | "delivered" | "parked" | "ambiguous";
  attempts: number;
  next_attempt_ms: number | null;
  owner_instance_id: string | null;
  slack_file_id: string | null;
  error: string | null;
  cleanup_after_ms: number | null;
  staging_removed_at: string | null;
}

export interface TurnArtifactRegistration {
  path: string;
  filename: string;
  size: number;
  device: string;
  inode: string;
  sha256: string;
  mtimeMs: number;
}

export const SETTLED_TURN_STATUSES=['done','error','cancelled','delivery_parked'] as const;
export const SETTLED_EXECUTION_SQL = `
  prerequisite.status IN (${SETTLED_TURN_STATUSES.map(status=>`'${status}'`).join(',')})
  AND prerequisite.delivery_status NOT IN ('pending', 'sending')
  AND NOT EXISTS (SELECT 1 FROM turn_artifact_batches batch
    WHERE batch.turn_id=prerequisite.id AND batch.status IN ('collecting', 'pending'))
  AND NOT EXISTS (SELECT 1 FROM turn_artifact_deliveries artifact
    WHERE artifact.turn_id=prerequisite.id AND artifact.status IN ('pending', 'sending'))
`;

// An earlier turn that holds back the session's later inputs, written against alias `older`.
// A native turn parked with an unconfirmed outcome is history, never replayed, and no path
// reconciles it, so it must not hold back what comes after it: the next input runs and
// carries the parked one as unconfirmed context (listInterruptedInputContext). Holding them
// left a Mac request queued for five days behind a run the Mac's sleep had cut off (mac:69,
// 2026-10-01 to 2026-10-06).
// A saved item waiting for its own time (scheduled or banked, not started by hand) is not in
// line: when it comes due it still goes first, by its lower id. Blocking on it held a repeating
// schedule's session shut between firings: the thread reader's watch and a returned answer sat
// queued for hours behind a firing due the next morning (2026-10-09).
export const EARLIER_TURN_BLOCKS_SQL = `
  ((older.status='queued' AND (older.saved_kind IS NULL OR older.saved_manual_start=1))
    OR (older.status='parked' AND older.turn_kind<>'native'))
`;
export const queuePrecedesSql=(before:string,after:string)=>
  `(( ${before}.status='parked' AND ${before}.id<${after}.id) OR
    (${before}.status<>'parked' AND (COALESCE(${before}.queue_priority,0)>COALESCE(${after}.queue_priority,0) OR
      (COALESCE(${before}.queue_priority,0)=COALESCE(${after}.queue_priority,0) AND ${before}.id<${after}.id))))`;

const settleDependenciesSql = `
  UPDATE turn_dependencies SET satisfied_at=CURRENT_TIMESTAMP,
    outcome=(SELECT status FROM turns WHERE id=prerequisite_turn_id),
    outcome_summary=(SELECT response_tldr FROM turns WHERE id=prerequisite_turn_id)
  WHERE satisfied_at IS NULL AND EXISTS (
    SELECT 1 FROM turns prerequisite WHERE prerequisite.id=prerequisite_turn_id AND ${SETTLED_EXECUTION_SQL}
  )
`;

export function settleTurnDependencies(prerequisiteId?: number) {
  const changes = prerequisiteId === undefined ? db.query(settleDependenciesSql).run().changes
    : db.query(`${settleDependenciesSql} AND prerequisite_turn_id=?`).run(prerequisiteId).changes;
  // A named prerequisite signals its execution transition even without dependents.
  // An empty queue scan must not wake the same scanner again.
  if (changes > 0 || prerequisiteId !== undefined) executionChanged();
  return changes;
}

/** A claim only needs the selected turn's settled prerequisites, not a ledger-wide sweep. */
function settleSelectedTurnDependencies(turnId: number) {
  db.query(`${settleDependenciesSql} AND turn_id=?`).run(turnId);
}

export function hasUnsettledTurnDependencies(turnId: number): boolean {
  return Boolean(db.query("SELECT 1 FROM turn_dependencies WHERE turn_id=? AND satisfied_at IS NULL").get(turnId));
}

export function getTurnDependencies(turnId: number) {
  return db.query(`SELECT dependency.prerequisite_turn_id AS turn_id, dependency.satisfied_at,
    dependency.outcome, dependency.outcome_summary AS response_tldr,
    session.slack_channel_id AS channel_id,
    ${visibleSlackRootSql('prerequisite', 'session')} AS root_ts
    FROM turn_dependencies dependency JOIN turns prerequisite ON prerequisite.id=dependency.prerequisite_turn_id
    JOIN sessions session ON session.id=prerequisite.session_id
    LEFT JOIN channels channel ON channel.slack_channel_id=session.slack_channel_id
    LEFT JOIN slack_user_input_claims claim ON claim.slack_channel_id=session.slack_channel_id
      AND claim.slack_user_msg_ts=prerequisite.slack_user_msg_ts
    WHERE dependency.turn_id=?
    ORDER BY dependency.prerequisite_turn_id`).all(turnId);
}

export function registerProcessInstance(instanceId: string, pid: number, bootId: string, processStartTicks: string) {
  db.query(`
    INSERT INTO process_instances (instance_id, pid, boot_id, process_start_ticks)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(instance_id) DO UPDATE SET
      pid=excluded.pid, boot_id=excluded.boot_id, process_start_ticks=excluded.process_start_ticks,
      heartbeat_at=CURRENT_TIMESTAMP, stopped_at=NULL
  `).run(instanceId, pid, bootId, processStartTicks);
}

export function heartbeatProcessInstance(instanceId: string) {
  db.query("UPDATE process_instances SET heartbeat_at=CURRENT_TIMESTAMP WHERE instance_id=?").run(instanceId);
}

export function stopProcessInstance(instanceId: string) {
  db.query("UPDATE process_instances SET stopped_at=CURRENT_TIMESTAMP WHERE instance_id=?").run(instanceId);
}

/** A sign-in he has started is now waiting; nothing may be restarted out from under it. */
export function recordPendingSignIn(provider: string, ownerInstanceId: string, expiresAtMs: number,
  runner?: { runner: string; operationId: string; profileId?: string | null }) {
  db.query(`INSERT INTO pending_sign_ins (provider, owner_instance_id, started_at_ms, expires_at_ms, runner_name, operation_id, profile_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider) DO UPDATE SET owner_instance_id=excluded.owner_instance_id,
      started_at_ms=excluded.started_at_ms, expires_at_ms=excluded.expires_at_ms,
      runner_name=excluded.runner_name,operation_id=excluded.operation_id,profile_id=excluded.profile_id`)
    .run(provider, ownerInstanceId, Date.now(), expiresAtMs, runner?.runner ?? null, runner?.operationId ?? null, runner?.profileId ?? null);
}

/** Reserve a runner sign-in before starting its CLI, serialized with the deployment drain claim. */
export function reservePendingRunnerSignIn(provider: string, ownerInstanceId: string, expiresAtMs: number,
  runner: { runner: string; operationId: string; profileId?: string | null }): boolean {
  return db.transaction(() => {
    if (db.query("SELECT 1 FROM deployment_drain WHERE singleton=1").get()) return false;
    recordPendingSignIn(provider, ownerInstanceId, expiresAtMs, runner);
    return true;
  }).immediate();
}

export function clearPendingSignIn(provider: string) {
  db.query("DELETE FROM pending_sign_ins WHERE provider=?").run(provider);
}

/** Only sign-ins that could still be finished; an expired one holds nothing back. */
export function listPendingSignIns(nowMs = Date.now()): Array<{ provider: string; owner_instance_id: string; started_at_ms: number; expires_at_ms: number }> {
  return db.query("SELECT * FROM pending_sign_ins WHERE expires_at_ms > ? ORDER BY provider").all(nowMs) as any[];
}

/** A runner's durable operation identity, restored after the owner process restarts. */
export function pendingRunnerSignIn(provider: string, nowMs = Date.now()):
  { runner: string; operationId: string; profileId: string | null; expiresAtMs: number } | null {
  const row = db.query(`SELECT runner_name,operation_id,profile_id,expires_at_ms FROM pending_sign_ins
    WHERE provider=? AND expires_at_ms>?`).get(provider, nowMs) as
    {runner_name:string|null;operation_id:string|null;profile_id:string|null;expires_at_ms:number}|null;
  return row?.runner_name&&row.operation_id
    ?{runner:row.runner_name,operationId:row.operation_id,profileId:row.profile_id,expiresAtMs:row.expires_at_ms}:null;
}

export function clearAbandonedDrain(isAlive: (identity: { pid: number; bootId: string; startTicks: string }) => boolean) {
  const gate = db.query("SELECT * FROM deployment_drain WHERE singleton=1").get() as any;
  if (gate && !isAlive({ pid: gate.owner_pid, bootId: gate.owner_boot_id, startTicks: gate.owner_start_ticks })) {
    db.query("DELETE FROM deployment_drain WHERE singleton=1 AND token=?").run(gate.token);
  }
}

export function listRecoverableTurns(): RecoverableTurnRow[] {
  return db.query(`
    SELECT t.id, t.session_id, s.slack_channel_id, s.slack_thread_ts,
           t.slack_user_msg_ts, t.slack_bot_msg_ts, t.slack_reply_thread_ts,
           t.response_tldr, t.provider_duration_ms, t.agent_text, t.outbound_text, t.status,
           t.provider_admission_intended_at, t.turn_kind, t.requested_by_user_id, t.projection_mode,
           t.progress_stream_ts, t.progress_stream_state, t.progress_activity_id, t.stop_requested_at, t.dispatch_attempt,
           t.owner_instance_id, p.pid AS owner_pid, p.boot_id AS owner_boot_id,
           p.process_start_ticks AS owner_process_start_ticks
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    LEFT JOIN process_instances p ON p.instance_id=t.owner_instance_id
    WHERE t.status IN ('running', 'delivering')
    ORDER BY t.id
  `).all() as RecoverableTurnRow[];
}

function queueTurnReactionCleanup(turnId: number) {
  settleTurnDependencies(turnId);
  requestTurnWaitingReaction(turnId, false);
  db.query(`
    INSERT INTO turn_reaction_cleanups (turn_id, cleanup_status, cleanup_next_attempt_ms)
    SELECT id, 'pending', 0 FROM turns
    WHERE id=? AND turn_kind IN ('slack_user', 'comparison') AND projection_mode='legacy'
    ON CONFLICT(turn_id) DO NOTHING
  `).run(turnId);
}

export function requestTurnWaitingReaction(turnId: number, present: boolean) {
  db.query(`
    INSERT INTO turn_reaction_cleanups (turn_id, cleanup_status, cleanup_next_attempt_ms, desired_present, desired_revision)
    SELECT id, 'pending', 0, ?, 1 FROM turns WHERE id=? AND wait_requested=1 AND turn_kind<>'native'
    ON CONFLICT(turn_id) DO UPDATE SET
      desired_present=excluded.desired_present, desired_revision=desired_revision+1,
      cleanup_status=CASE WHEN cleanup_status='sending' THEN 'sending' ELSE 'pending' END,
      cleanup_attempts=0, cleanup_next_attempt_ms=0, cleanup_error=NULL, cleanup_parked_at=NULL
    WHERE desired_present<>excluded.desired_present
  `).run(present ? 1 : 0, turnId);
}

export function requestTurnReactionCleanup(turnId: number): TurnReactionCleanupRow {
  queueTurnReactionCleanup(turnId);
  const cleanup = getTurnReactionCleanup(turnId);
  if (!cleanup) throw new Error(`Cannot queue reaction cleanup for missing turn ${turnId}.`);
  return cleanup;
}

export function getTurnReactionCleanup(turnId: number): TurnReactionCleanupRow | null {
  return db.query(`
    SELECT cleanup.turn_id, session.slack_channel_id, turn.slack_user_msg_ts,
           cleanup.cleanup_status, cleanup.cleanup_attempts, cleanup.cleanup_error,
           cleanup.cleanup_next_attempt_ms, cleanup.cleanup_parked_at, cleanup.desired_present, cleanup.desired_revision
    FROM turn_reaction_cleanups cleanup
    JOIN turns turn ON turn.id=cleanup.turn_id
    JOIN sessions session ON session.id=turn.session_id
    WHERE cleanup.turn_id=?
  `).get(turnId) as TurnReactionCleanupRow | null;
}

export function listPendingTurnReactionCleanups(): TurnReactionCleanupRow[] {
  return db.query(`
    SELECT cleanup.turn_id, session.slack_channel_id, turn.slack_user_msg_ts,
           cleanup.cleanup_status, cleanup.cleanup_attempts, cleanup.cleanup_error,
           cleanup.cleanup_next_attempt_ms, cleanup.cleanup_parked_at, cleanup.desired_present, cleanup.desired_revision
    FROM turn_reaction_cleanups cleanup
    JOIN turns turn ON turn.id=cleanup.turn_id
    JOIN sessions session ON session.id=turn.session_id
    WHERE cleanup.cleanup_status='pending'
    ORDER BY cleanup.updated_at, cleanup.turn_id
  `).all() as TurnReactionCleanupRow[];
}

export function claimTurnReactionCleanup(turnId: number, nowMs = Date.now()): TurnReactionCleanupRow | null {
  const claimed = db.query(`
    UPDATE turn_reaction_cleanups
    SET cleanup_status='sending', cleanup_attempts=cleanup_attempts+1,
        updated_at=CURRENT_TIMESTAMP
    WHERE turn_id=? AND cleanup_status='pending'
      AND COALESCE(cleanup_next_attempt_ms, 0) <= ?
  `).run(turnId, nowMs);
  return claimed.changes === 1 ? getTurnReactionCleanup(turnId) : null;
}

export function markTurnReactionCleanupDelivered(turnId: number, revision?: number) {
  const delivered = db.query(`
    UPDATE turn_reaction_cleanups
    SET cleanup_status=CASE WHEN ? IS NULL OR desired_revision=? THEN 'delivered' ELSE 'pending' END, cleanup_error=NULL,
        cleanup_next_attempt_ms=0, cleanup_parked_at=NULL,
        updated_at=CURRENT_TIMESTAMP
    WHERE turn_id=? AND cleanup_status='sending'
  `).run(revision ?? null, revision ?? null, turnId);
  if (delivered.changes !== 1) throw new Error("Turn reaction cleanup was not in sending state.");
}

export function markTurnReactionCleanupRetry(turnId: number, error: string, nextAttemptMs: number, revision?: number) {
  const retried = db.query(`
    UPDATE turn_reaction_cleanups
    SET cleanup_status='pending', cleanup_error=CASE WHEN ? IS NULL OR desired_revision=? THEN ? ELSE NULL END,
        cleanup_next_attempt_ms=CASE WHEN ? IS NULL OR desired_revision=? THEN ? ELSE 0 END,
        updated_at=CURRENT_TIMESTAMP
    WHERE turn_id=? AND cleanup_status='sending'
  `).run(revision ?? null, revision ?? null, error, revision ?? null, revision ?? null, nextAttemptMs, turnId);
  if (retried.changes !== 1) throw new Error("Turn reaction cleanup retry lost its sending lease.");
}

export function parkTurnReactionCleanup(turnId: number, error: string, revision?: number) {
  const parked = db.query(`
    UPDATE turn_reaction_cleanups
    SET cleanup_status=CASE WHEN ? IS NULL OR desired_revision=? THEN 'parked' ELSE 'pending' END,
        cleanup_error=CASE WHEN ? IS NULL OR desired_revision=? THEN ? ELSE NULL END,
        cleanup_next_attempt_ms=CASE WHEN ? IS NULL OR desired_revision=? THEN NULL ELSE 0 END,
        cleanup_parked_at=CASE WHEN ? IS NULL OR desired_revision=? THEN CURRENT_TIMESTAMP ELSE NULL END,
        updated_at=CURRENT_TIMESTAMP
    WHERE turn_id=? AND cleanup_status='sending'
  `).run(revision ?? null, revision ?? null, revision ?? null, revision ?? null, error,
    revision ?? null, revision ?? null, revision ?? null, revision ?? null, turnId);
  if (parked.changes !== 1) throw new Error("Turn reaction cleanup could not be parked.");
}

export function parkExhaustedTurnReactionCleanup(turnId: number, maximumAttempts: number): boolean {
  return db.query(`
    UPDATE turn_reaction_cleanups
    SET cleanup_status='parked',
        cleanup_error=COALESCE(cleanup_error, 'Reaction cleanup exhausted its retry limit.'),
        cleanup_next_attempt_ms=NULL, cleanup_parked_at=CURRENT_TIMESTAMP,
        updated_at=CURRENT_TIMESTAMP
    WHERE turn_id=? AND cleanup_status='pending' AND cleanup_attempts>=?
  `).run(turnId, maximumAttempts).changes === 1;
}

export function recoverTurnReactionCleanupClaims(): number {
  return db.query(`
    UPDATE turn_reaction_cleanups
    SET cleanup_status='pending',
        cleanup_error=COALESCE(cleanup_error, 'Reaction cleanup interrupted before completion.'),
        cleanup_next_attempt_ms=0, updated_at=CURRENT_TIMESTAMP
    WHERE cleanup_status='sending'
  `).run().changes;
}

const ARTIFACT_FAILURE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function createTurnArtifactBatch(
  turnId: number,
  ownershipToken: string,
  directoryPath: string,
): TurnArtifactBatchRow {
  const existing = getTurnArtifactBatch(turnId);
  if (existing
    && (existing.ownership_token !== ownershipToken || existing.directory_path !== directoryPath)
    && (existing.status !== "collecting" || !artifactReservationIsEmpty(existing.directory_path))) {
    throw new Error(`Cannot replace a non-empty artifact reservation for turn ${turnId}.`);
  }
  const inserted = db.query(`
    INSERT INTO turn_artifact_batches (turn_id, ownership_token, directory_path, status)
    SELECT id, ?, ?, 'collecting' FROM turns WHERE id=? AND status='running'
    ON CONFLICT(turn_id) DO UPDATE SET
      ownership_token=excluded.ownership_token,
      directory_path=excluded.directory_path,
      status='collecting', error=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE turn_artifact_batches.status='collecting'
      AND NOT EXISTS (
        SELECT 1 FROM turn_artifact_deliveries delivery
        WHERE delivery.turn_id=turn_artifact_batches.turn_id
      )
  `).run(ownershipToken, directoryPath, turnId);
  if (inserted.changes !== 1) {
    throw new Error(`Cannot reserve a new artifact directory for turn ${turnId}.`);
  }
  return getTurnArtifactBatch(turnId)!;
}

function artifactReservationIsEmpty(directoryPath: string): boolean {
  if (!directoryPath) return false;
  try {
    const stat = lstatSync(directoryPath);
    return !stat.isSymbolicLink() && stat.isDirectory() && readdirSync(directoryPath).length === 0;
  } catch (error: any) {
    return error?.code === "ENOENT";
  }
}

export function getTurnArtifactBatch(turnId: number): TurnArtifactBatchRow | null {
  return db.query(`
    SELECT turn_id, ownership_token, directory_path, status, error
    FROM turn_artifact_batches WHERE turn_id=?
  `).get(turnId) as TurnArtifactBatchRow | null;
}

export function registerTurnArtifactIntents(
  turnId: number,
  artifacts: TurnArtifactRegistration[],
): TurnArtifactDeliveryRow[] {
  db.transaction(() => {
    const batch = db.query(`
      SELECT batch.directory_path, session.slack_channel_id,
             COALESCE(turn.slack_reply_thread_ts, turn.slack_user_msg_ts) AS slack_thread_ts
      FROM turn_artifact_batches batch
      JOIN turns turn ON turn.id=batch.turn_id
      JOIN sessions session ON session.id=turn.session_id
      WHERE batch.turn_id=? AND batch.status='collecting' AND turn.status='running'
    `).get(turnId) as any;
    if (!batch) throw new Error(`Turn ${turnId} has no collecting artifact batch.`);
    for (const artifact of artifacts) {
      db.query(`
        INSERT INTO turn_artifact_deliveries (
          artifact_id, turn_id, slack_channel_id, slack_thread_ts, source_path, filename,
          byte_size, source_device, source_inode, content_sha256, source_mtime_ms,
          status, next_attempt_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)
      `).run(
        randomUUID(), turnId, batch.slack_channel_id, batch.slack_thread_ts,
        artifact.path, artifact.filename, artifact.size, artifact.device,
        artifact.inode, artifact.sha256, artifact.mtimeMs,
      );
    }
    db.query(`
      UPDATE turn_artifact_batches
      SET status=?, error=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE turn_id=? AND status='collecting'
    `).run(artifacts.length > 0 ? "pending" : "delivered", turnId);
  })();
  return listTurnArtifactDeliveries(turnId);
}

export function listTurnArtifactDeliveries(turnId: number): TurnArtifactDeliveryRow[] {
  return db.query(`
    SELECT delivery.*, batch.directory_path
    FROM turn_artifact_deliveries delivery
    JOIN turn_artifact_batches batch ON batch.turn_id=delivery.turn_id
    WHERE delivery.turn_id=? ORDER BY delivery.created_at, delivery.artifact_id
  `).all(turnId) as TurnArtifactDeliveryRow[];
}

export function getTurnArtifactDelivery(artifactId: string): TurnArtifactDeliveryRow | null {
  return db.query(`
    SELECT delivery.*, batch.directory_path
    FROM turn_artifact_deliveries delivery
    JOIN turn_artifact_batches batch ON batch.turn_id=delivery.turn_id
    WHERE delivery.artifact_id=?
  `).get(artifactId) as TurnArtifactDeliveryRow | null;
}

export function listPendingTurnArtifactDeliveries(): TurnArtifactDeliveryRow[] {
  return db.query(`
    SELECT delivery.*, batch.directory_path
    FROM turn_artifact_deliveries delivery
    JOIN turn_artifact_batches batch ON batch.turn_id=delivery.turn_id
    JOIN turns turn ON turn.id=delivery.turn_id
    WHERE delivery.status='pending' AND turn.status='done'
    ORDER BY delivery.updated_at, delivery.artifact_id
  `).all() as TurnArtifactDeliveryRow[];
}

export function claimTurnArtifactDelivery(
  artifactId: string,
  ownerInstanceId: string,
  nowMs = Date.now(),
): TurnArtifactDeliveryRow | null {
  const claimed = db.query(`
    UPDATE turn_artifact_deliveries
    SET status='sending', attempts=attempts+1, owner_instance_id=?, updated_at=CURRENT_TIMESTAMP
    WHERE artifact_id=? AND status='pending' AND COALESCE(next_attempt_ms, 0)<=?
      AND EXISTS (SELECT 1 FROM turns WHERE id=turn_id AND status='done')
  `).run(ownerInstanceId, artifactId, nowMs);
  return claimed.changes === 1 ? getTurnArtifactDelivery(artifactId) : null;
}

function updateArtifactBatchTerminalStatus(turnId: number) {
  const counts = db.query(`
    SELECT
      SUM(CASE WHEN status IN ('pending', 'sending') THEN 1 ELSE 0 END) AS unsettled,
      SUM(CASE WHEN status='ambiguous' THEN 1 ELSE 0 END) AS ambiguous,
      SUM(CASE WHEN status='parked' THEN 1 ELSE 0 END) AS parked
    FROM turn_artifact_deliveries WHERE turn_id=?
  `).get(turnId) as any;
  if (Number(counts?.unsettled || 0) > 0) return;
  const status = Number(counts?.ambiguous || 0) > 0
    ? "ambiguous"
    : Number(counts?.parked || 0) > 0 ? "parked" : "delivered";
  db.query(`UPDATE turn_artifact_batches SET status=?, updated_at=CURRENT_TIMESTAMP WHERE turn_id=?`)
    .run(status, turnId);
  settleTurnDependencies(turnId);
}

function queueArtifactFailureStatus(
  turnId: number,
  filename: string,
  disposition: "parked" | "parked as ambiguous",
  detail: string,
) {
  const note = `Artifact upload for ${filename} was ${disposition}: ${detail}. The response itself was delivered.`;
  db.query(`
    UPDATE turns
    SET status_desired_text=TRIM(COALESCE(status_desired_text, 'Status: done') || '\n\n' || ?),
        status_desired_revision=status_desired_revision+1,
        status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
        status_projection_error=NULL, status_projection_next_attempt_ms=0,
        status_projection_parked_at=NULL
    WHERE id=?
  `).run(note, turnId);
}

export function markTurnArtifactDelivered(
  artifactId: string,
  ownerInstanceId: string,
  slackFileId: string | null,
): TurnArtifactDeliveryRow {
  let result: TurnArtifactDeliveryRow | null = null;
  db.transaction(() => {
    const current = getTurnArtifactDelivery(artifactId);
    if (!current || current.status !== "sending" || current.owner_instance_id !== ownerInstanceId) {
      throw new Error("Artifact delivery lost its sending lease.");
    }
    db.query(`
      UPDATE turn_artifact_deliveries
      SET status='delivered', owner_instance_id=NULL, slack_file_id=?, error=NULL,
          next_attempt_ms=NULL, cleanup_after_ms=0, updated_at=CURRENT_TIMESTAMP
      WHERE artifact_id=? AND status='sending' AND owner_instance_id=?
    `).run(slackFileId, artifactId, ownerInstanceId);
    updateArtifactBatchTerminalStatus(current.turn_id);
    result = getTurnArtifactDelivery(artifactId);
  })();
  return result!;
}

export function markTurnArtifactRetry(
  artifactId: string,
  ownerInstanceId: string,
  error: string,
  nextAttemptMs: number,
) {
  const retried = db.query(`
    UPDATE turn_artifact_deliveries
    SET status='pending', owner_instance_id=NULL, error=?, next_attempt_ms=?, updated_at=CURRENT_TIMESTAMP
    WHERE artifact_id=? AND status='sending' AND owner_instance_id=?
  `).run(error, nextAttemptMs, artifactId, ownerInstanceId);
  if (retried.changes !== 1) throw new Error("Artifact retry lost its sending lease.");
}

export function parkTurnArtifactDelivery(
  artifactId: string,
  ownerInstanceId: string,
  error: string,
  nowMs = Date.now(),
): TurnArtifactDeliveryRow {
  let result: TurnArtifactDeliveryRow | null = null;
  db.transaction(() => {
    const current = getTurnArtifactDelivery(artifactId);
    if (!current || current.status !== "sending" || current.owner_instance_id !== ownerInstanceId) {
      throw new Error("Artifact delivery could not be parked without its sending lease.");
    }
    db.query(`
      UPDATE turn_artifact_deliveries
      SET status='parked', owner_instance_id=NULL, error=?, next_attempt_ms=NULL,
          cleanup_after_ms=?, updated_at=CURRENT_TIMESTAMP
      WHERE artifact_id=? AND status='sending' AND owner_instance_id=?
    `).run(error, nowMs + ARTIFACT_FAILURE_RETENTION_MS, artifactId, ownerInstanceId);
    queueArtifactFailureStatus(current.turn_id, current.filename, "parked", error);
    updateArtifactBatchTerminalStatus(current.turn_id);
    result = getTurnArtifactDelivery(artifactId);
  })();
  return result!;
}

export function markTurnArtifactAmbiguous(
  artifactId: string,
  ownerInstanceId: string,
  error: string,
  nowMs = Date.now(),
): TurnArtifactDeliveryRow {
  let result: TurnArtifactDeliveryRow | null = null;
  db.transaction(() => {
    const current = getTurnArtifactDelivery(artifactId);
    if (!current || current.status !== "sending" || current.owner_instance_id !== ownerInstanceId) {
      throw new Error("Artifact delivery could not be marked ambiguous without its sending lease.");
    }
    db.query(`
      UPDATE turn_artifact_deliveries
      SET status='ambiguous', owner_instance_id=NULL, error=?, next_attempt_ms=NULL,
          cleanup_after_ms=?, updated_at=CURRENT_TIMESTAMP
      WHERE artifact_id=? AND status='sending' AND owner_instance_id=?
    `).run(error, nowMs + ARTIFACT_FAILURE_RETENTION_MS, artifactId, ownerInstanceId);
    queueArtifactFailureStatus(current.turn_id, current.filename, "parked as ambiguous", error);
    updateArtifactBatchTerminalStatus(current.turn_id);
    result = getTurnArtifactDelivery(artifactId);
  })();
  return result!;
}

export function recoverTurnArtifactDeliveryClaims(
  isAlive: (identity: { pid: number; bootId: string; startTicks: string }) => boolean,
  nowMs = Date.now(),
): number {
  const claims = db.query(`
    SELECT delivery.artifact_id, delivery.turn_id, delivery.filename, delivery.owner_instance_id,
           process.pid, process.boot_id, process.process_start_ticks
    FROM turn_artifact_deliveries delivery
    LEFT JOIN process_instances process ON process.instance_id=delivery.owner_instance_id
    WHERE delivery.status='sending'
  `).all() as any[];
  let recovered = 0;
  for (const claim of claims) {
    if (isAlive({
      pid: Number(claim.pid || 0),
      bootId: String(claim.boot_id || ""),
      startTicks: String(claim.process_start_ticks || ""),
    })) continue;
    db.transaction(() => {
      const error = "Artifact upload outcome is ambiguous because its owning process stopped during Slack upload.";
      const changed = db.query(`
        UPDATE turn_artifact_deliveries
        SET status='ambiguous', owner_instance_id=NULL, error=?, next_attempt_ms=NULL,
            cleanup_after_ms=?, updated_at=CURRENT_TIMESTAMP
        WHERE artifact_id=? AND status='sending' AND owner_instance_id IS ?
      `).run(error, nowMs + ARTIFACT_FAILURE_RETENTION_MS, claim.artifact_id, claim.owner_instance_id);
      if (changed.changes !== 1) return;
      queueArtifactFailureStatus(claim.turn_id, claim.filename, "parked as ambiguous", error);
      updateArtifactBatchTerminalStatus(claim.turn_id);
      recovered += 1;
    })();
  }
  return recovered;
}

export function abandonTurnArtifactBatch(turnId: number, error: string, nowMs = Date.now()) {
  db.transaction(() => {
    db.query(`
      UPDATE turn_artifact_deliveries
      SET status='parked', owner_instance_id=NULL, error=?, next_attempt_ms=NULL,
          cleanup_after_ms=?, updated_at=CURRENT_TIMESTAMP
      WHERE turn_id=? AND status='pending'
    `).run(error, nowMs, turnId);
    db.query(`
      UPDATE turn_artifact_batches SET status='abandoned', error=?, updated_at=CURRENT_TIMESTAMP
      WHERE turn_id=? AND status IN ('collecting', 'pending')
    `).run(error, turnId);
    settleTurnDependencies(turnId);
  })();
}

export function listTurnArtifactStagingCleanupDue(nowMs = Date.now()): TurnArtifactDeliveryRow[] {
  return db.query(`
    SELECT delivery.*, batch.directory_path
    FROM turn_artifact_deliveries delivery
    JOIN turn_artifact_batches batch ON batch.turn_id=delivery.turn_id
    WHERE delivery.staging_removed_at IS NULL
      AND delivery.cleanup_after_ms IS NOT NULL AND delivery.cleanup_after_ms<=?
    ORDER BY delivery.cleanup_after_ms, delivery.artifact_id
  `).all(nowMs) as TurnArtifactDeliveryRow[];
}

export function markTurnArtifactStagingRemoved(artifactId: string) {
  db.query(`
    UPDATE turn_artifact_deliveries
    SET staging_removed_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP
    WHERE artifact_id=? AND status IN ('delivered', 'parked', 'ambiguous')
  `).run(artifactId);
}

export function isTurnArtifactStagingCleanupComplete(turnId: number) {
  const row = db.query(`
    SELECT batch.status,
           COUNT(delivery.artifact_id) AS artifact_count,
           SUM(CASE WHEN delivery.artifact_id IS NOT NULL
                     AND delivery.staging_removed_at IS NULL THEN 1 ELSE 0 END) AS unremoved_count
    FROM turn_artifact_batches batch
    LEFT JOIN turn_artifact_deliveries delivery ON delivery.turn_id=batch.turn_id
    WHERE batch.turn_id=?
    GROUP BY batch.turn_id
  `).get(turnId) as any;
  return Boolean(row)
    && !["collecting", "pending"].includes(String(row.status))
    && Number(row.unremoved_count || 0) === 0;
}

/**
 * Turns the current coordinator holds in 'running' with no matching executions row and created
 * more than `maxAgeMs` ago. These are ghosts: dispatch was accepted (status became running, owner
 * set), but no execution host record was ever written, so neither `claimAdoptableExecutions`
 * (which reads through the executions JOIN) nor the dead-owner pass in `reconcileRecoverableTurns`
 * (which skips a live owner) catches them. The ghost blocks that session's FIFO forever otherwise.
 *
 * Introduced after the 2026-10-08 incident where five such ghosts held 20 queued turns for 1-2
 * hours and nearly caused a Codex-app-server restart for the wrong reason.
 */
// Reads only running turns through their partial index: the sweep runs on every recovery pass, and
// reading each turn's status walked every turn's stored text, twice a minute in busy periods (2026-11-04).
export function listGhostRunningTurnsForOwner(ownerInstanceId: string, maxAgeMs: number): RecoverableTurnRow[] {
  return db.query(`
    SELECT t.id, t.session_id, s.slack_channel_id, s.slack_thread_ts,
           t.slack_user_msg_ts, t.slack_bot_msg_ts, t.slack_reply_thread_ts,
           t.response_tldr, t.provider_duration_ms, t.agent_text, t.outbound_text, t.status,
           t.provider_admission_intended_at, t.turn_kind, t.requested_by_user_id, t.projection_mode,
           t.progress_stream_ts, t.progress_stream_state, t.progress_activity_id, t.stop_requested_at, t.dispatch_attempt,
           t.owner_instance_id, p.pid AS owner_pid, p.boot_id AS owner_boot_id,
           p.process_start_ticks AS owner_process_start_ticks
    FROM turns t INDEXED BY turns_session_active
    JOIN sessions s ON s.id=t.session_id
    LEFT JOIN process_instances p ON p.instance_id=t.owner_instance_id
    LEFT JOIN executions e ON e.turn_id=t.id AND e.dispatch_attempt=t.dispatch_attempt
    WHERE t.status IN ('running','delivering') AND t.status='running'
      AND t.owner_instance_id=?
      AND e.execution_id IS NULL
      AND (CAST(strftime('%s', 'now') AS INTEGER) - CAST(strftime('%s', t.started_at) AS INTEGER)) * 1000 >= ?
    ORDER BY t.id
  `).all(ownerInstanceId, maxAgeMs) as RecoverableTurnRow[];
}

export function interruptOrphanedTurn(turnId: number, observedOwnerId: string | null, reason: string): boolean {
  let interrupted = false;
  db.transaction(() => {
    const turn = db.query(`SELECT session_id FROM turns WHERE id=? AND status='running'
      AND owner_instance_id IS ?`).get(turnId, observedOwnerId) as any;
    if (!turn) return;
    db.query(`UPDATE turns SET status='interrupted', agent_text=?, delivery_status='not_available',
              delivery_error=?, ended_at=CURRENT_TIMESTAMP WHERE id=?`).run(reason, reason, turnId);
    db.query(`UPDATE turn_steering_messages
              SET status=CASE WHEN status='sending' THEN 'ambiguous' ELSE 'failed' END,
                  error=?, notice_status=CASE WHEN slack_user_msg_ts IS NULL THEN 'not_needed' ELSE 'pending' END, notice_next_attempt_ms=0
              WHERE turn_id=? AND status IN ('queued', 'sending')`).run(reason, turnId);
    db.query(`UPDATE turn_steering_messages
              SET notice_status=CASE WHEN slack_user_msg_ts IS NULL THEN 'not_needed' ELSE 'pending' END, notice_next_attempt_ms=0
              WHERE turn_id=? AND status='ambiguous' AND notice_status='deferred'`).run(turnId);
    queueTurnReactionCleanup(turnId);
    db.query("UPDATE sessions SET status=CASE WHEN status='archived' THEN status ELSE 'idle' END WHERE id=?").run(turn.session_id);
    const continuations = db.query(`SELECT child.id, child.requested_by_user_id, child.projection_mode FROM turn_dependencies dependency
      JOIN turns child ON child.id=dependency.turn_id
      JOIN routed_requests request ON request.turn_id=child.id
      WHERE dependency.prerequisite_turn_id=? AND child.status='queued'
        AND json_extract(request.payload_json, '$.provider_selection.continuation.sessionId')=?
        AND json_extract(request.payload_json, '$.provider_selection.continuation.history') IS NULL`)
      .all(turnId, turn.session_id) as Array<{ id: number; requested_by_user_id: string | null; projection_mode: string }>;
    for (const child of continuations) {
      const error = 'The source conversation was interrupted before this provider continuation could start. Supply an explicit continuation brief instead.';
      const notice = child.projection_mode === 'agent' && child.requested_by_user_id
        ? `<@${child.requested_by_user_id}> Action required for turn ${child.id}: ${error}` : `Status: error - ${error}`;
      db.query(`UPDATE turns SET status='error', agent_text=?, ended_at=CURRENT_TIMESTAMP,
        status_desired_text=?, status_desired_revision=status_desired_revision+1,
        status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
        status_projection_error=NULL, status_projection_next_attempt_ms=0, status_projection_parked_at=NULL
        WHERE id=? AND status='queued'`).run(error, notice, child.id);
      queueTurnReactionCleanup(child.id);
    }
    interrupted = true;
    turnFactChanged(turnId,'terminal');
  })();
  return interrupted;
}

export function recoverUnsettledSteeringMessages(
  isAlive: (identity: { pid: number; bootId: string; startTicks: string }) => boolean,
): { failed: number; ambiguous: number } {
  const unsettled = db.query(`
    SELECT steering.id, steering.status, turn.owner_instance_id,
           process.pid, process.boot_id, process.process_start_ticks
    FROM turn_steering_messages steering
    JOIN turns turn ON turn.id=steering.turn_id
    LEFT JOIN process_instances process ON process.instance_id=turn.owner_instance_id
    WHERE steering.status IN ('queued', 'sending')
    ORDER BY steering.id
  `).all() as Array<{
    id: number;
    status: "queued" | "sending";
    owner_instance_id: string | null;
    pid: number | null;
    boot_id: string | null;
    process_start_ticks: string | null;
  }>;
  const recovered = { failed: 0, ambiguous: 0 };
  for (const steering of unsettled) {
    const ownerAlive = steering.pid != null && isAlive({
      pid: steering.pid,
      bootId: steering.boot_id || "",
      startTicks: steering.process_start_ticks || "",
    });
    if (ownerAlive) continue;
    if (steering.status === "queued") {
      recovered.failed += db.query(`
        UPDATE turn_steering_messages
        SET status='failed',
            error='The provider turn ended before this steering message could be sent.',
            notice_status=CASE WHEN slack_user_msg_ts IS NULL THEN 'not_needed' ELSE 'pending' END, notice_next_attempt_ms=0
        WHERE id=? AND status='queued'
      `).run(steering.id).changes;
      continue;
    }
    recovered.ambiguous += db.query(`
      UPDATE turn_steering_messages
      SET status='ambiguous',
          error='Concierge stopped before provider acknowledgement could be durably recorded.',
          notice_status=CASE WHEN slack_user_msg_ts IS NULL THEN 'not_needed' ELSE 'pending' END, notice_next_attempt_ms=0
      WHERE id=? AND status='sending'
    `).run(steering.id).changes;
  }
  return recovered;
}

export function claimOrphanedDelivery(turnId: number, observedOwnerId: string | null, ownerInstanceId: string): boolean {
  return db.query(`UPDATE turns SET owner_instance_id=?
                   WHERE id=? AND status='delivering' AND owner_instance_id IS ?`)
    .run(ownerInstanceId, turnId, observedOwnerId).changes === 1;
}

export function claimNativeResultReconciliation(input: {
  turnId: number;
  sessionId: number;
  ownerInstanceId: string;
  agentText: string | null;
  outboundText: string | null;
  isOwnerAlive(identity: { pid: number; bootId: string; startTicks: string }): boolean;
}): boolean {
  return db.transaction(() => {
    const turn = db.query(`SELECT t.owner_instance_id,p.pid,p.boot_id,p.process_start_ticks FROM turns t
      LEFT JOIN process_instances p ON p.instance_id=t.owner_instance_id
      WHERE t.id=? AND t.session_id=? AND t.turn_kind='native'
        AND t.status IN ('interrupted','parked','delivery_parked')
        AND NOT EXISTS (SELECT 1 FROM turns live WHERE live.session_id=t.session_id AND live.id<>t.id
          AND live.status IN ('running','delivering'))
        AND NOT EXISTS (SELECT 1 FROM turns older WHERE older.session_id=t.session_id AND ${queuePrecedesSql('older','t')}
          AND ${EARLIER_TURN_BLOCKS_SQL})`)
      .get(input.turnId,input.sessionId) as {owner_instance_id:string|null;pid:number|null;boot_id:string|null;process_start_ticks:string|null}|null;
    if (!turn || (turn.owner_instance_id && input.isOwnerAlive({pid:turn.pid??0,bootId:turn.boot_id??'',startTicks:turn.process_start_ticks??''}))) return false;
    return db.query(`UPDATE turns SET status='delivering',owner_instance_id=?,agent_text=?,outbound_text=?,
      delivery_status='pending',delivery_error=NULL,ended_at=NULL
      WHERE id=? AND session_id=? AND owner_instance_id IS ? AND status IN ('interrupted','parked','delivery_parked')`)
      .run(input.ownerInstanceId,input.agentText,input.outboundText,input.turnId,input.sessionId,turn.owner_instance_id).changes===1;
  })();
}

export interface RegistryChannelRow {
  slack_channel_id: string | null;
  slack_channel_name: string;
  group_name: string | null;
  name: string;
  vault_path: string;
  code_path: string | null;
  additional_paths: string;
  provider_default: string;
  mode: ChannelMode;
  bot_user_id: string | null;
  canvas_id: string | null;
  canvas_projected_commit: string | null;
  list_id: string | null;
  list_title_column_id: string | null;
  list_completed_column_id: string | null;
  list_access_level: string | null;
  list_creation_intent_id: string | null;
  list_creation_started_at_ms: number | null;
  session_mode: SessionMode;
  default_session_uuid: string | null;
}

export type ChannelRow = RegistryChannelRow & { slack_channel_id: string };
export type SlackChannelRow = ChannelRow;

export function bindChannelDefaultSessionUuid(chanId: string, uuid: string): string | null {
  return db.transaction(() => {
    db.query(`UPDATE channels SET default_session_uuid=?
              WHERE slack_channel_id=? AND default_session_uuid IS NULL`).run(uuid, chanId);
    const channel = db.query("SELECT default_session_uuid FROM channels WHERE slack_channel_id=?")
      .get(chanId) as { default_session_uuid: string | null } | null;
    return channel?.default_session_uuid || null;
  })();
}

export interface SessionRow {
  id: number;
  slack_channel_id: string | null;
  slack_thread_ts: string | null;
  provider_id: ProviderId;
  agent_session_uuid: string | null;
  parent_session_id: number | null;
  parent_message_idx: number | null;
  status: string;
  binding_generation?: number;
  native_metadata_json?: string;
}

export interface TurnCommitProvenanceRow {
  token: string;
  turn_id: number;
  session_id: number;
  slack_channel_id: string;
  slack_thread_ts: string;
  slack_user_msg_ts: string;
  provider_id: ProviderId;
  provider_session_uuid: string | null;
}

export interface DeliveredTurnMessageTarget {
  turn_id: number;
  slack_channel_id: string;
  slack_message_ts: string;
}

export interface CodexSessionMapping {
  session_id: number;
  provider_thread_uuid: string;
  slack_channel_id: string;
  slack_channel_name: string;
  slack_thread_ts: string;
}

export interface CodexSessionBinding {
  session_id: number;
  provider_thread_uuid: string;
}

export interface CodexRemoteMirrorEventRow {
  observation_sequence: number;
  provider_thread_uuid: string;
  provider_item_id: string;
  provider_turn_id: string;
  authorizing_session_id: number | null;
  item_kind: "user" | "agent";
  payload_text: string;
  slack_channel_id: string;
  slack_thread_ts: string;
  client_msg_id: string;
  status: "pending" | "sending" | "delivered" | "parked";
  slack_message_ts: string | null;
  attempts: number;
  error: string | null;
  next_attempt_ms: number | null;
}

export interface TodoSyncStateRow {
  slack_channel_id: string;
  base_json: string;
  conflict_signature: string | null;
  historical_migration_complete: number;
  ignored_slack_item_ids_json: string;
}

export interface TodoSyncConflictNoticeRow {
  slack_channel_id: string;
  conflict_signature: string;
  notice_text: string;
  client_msg_id: string;
  status: "prepared" | "pending" | "sending" | "delivered" | "parked";
  owner_instance_id: string | null;
  slack_message_ts: string | null;
  attempts: number;
  error: string | null;
  next_attempt_ms: number | null;
}

export interface ForkRequestRow {
  request_id: string;
  slack_channel_id: string;
  requested_by: string;
  source_session_id: number;
  source_message_ts: string | null;
  source_message_excerpt: string | null;
  provider_id: ProviderId;
  source_provider_session_uuid: string;
  last_provider_turn_id: string | null;
  cwd: string;
  additional_dirs_json: string;
  provider_request_key: string;
  slack_client_msg_id: string;
  status: "claimed" | "forking" | "forked" | "delivering" | "binding" | "delivered" | "ambiguous" | "error" | "parked";
  owner_instance_id: string | null;
  forked_provider_session_uuid: string | null;
  slack_message_ts: string | null;
  delivery_attempts: number;
  error: string | null;
  owner_pid?: number | null;
  owner_boot_id?: string | null;
  owner_process_start_ticks?: string | null;
}

export interface SlackThreadStatusRow {
  slack_channel_id: string;
  slack_thread_ts: string;
  slack_status_msg_ts: string;
  anchor_turn_id: number | null;
  message_generation: number;
  thread_tldr: string | null;
  summary_through_turn_id: number | null;
  desired_text: string | null;
  desired_turn_id: number | null;
  desired_revision: number;
  projected_revision: number;
  projection_status: "not_needed" | "pending" | "sending" | "delivered" | "parked";
  projection_attempts: number;
  projection_error: string | null;
  projection_next_attempt_ms: number | null;
  projection_parked_at: string | null;
}

export interface TurnReactionCleanupRow {
  desired_present: number;
  desired_revision: number;
  turn_id: number;
  slack_channel_id: string;
  slack_user_msg_ts: string;
  cleanup_status: "pending" | "sending" | "delivered" | "parked";
  cleanup_attempts: number;
  cleanup_error: string | null;
  cleanup_next_attempt_ms: number | null;
  cleanup_parked_at: string | null;
}

export interface SlackThreadResponseRow {
  turn_id: number;
  user_text: string;
  response_tldr: string | null;
  agent_text: string | null;
}

export interface TurnStatusProjectionRow {
  turn_id: number;
  slack_channel_id: string;
  slack_thread_ts: string;
  slack_status_msg_ts: string;
  message_generation: number;
  desired_text: string | null;
  desired_revision: number;
  projected_revision: number;
  projection_status: "not_needed" | "pending" | "sending" | "delivered" | "parked";
  projection_attempts: number;
  projection_error: string | null;
  projection_next_attempt_ms: number | null;
}

export type TurnProjectionMode = "legacy" | "agent";

export interface TurnProgressStreamRow {
  turn_id: number;
  slack_channel_id: string;
  slack_thread_ts: string;
  requested_by_user_id: string | null;
  progress_stream_ts: string | null;
  progress_stream_state: "not_started" | "starting" | "streaming" | "stopping" | "stopped" | "parked";
  progress_stream_error: string | null;
  progress_activity_id: string | null;
  stop_requested_at: string | null;
  turn_status: string;
}

export interface SlackRootSummaryProjectionRow {
  slack_channel_id: string;
  slack_thread_ts: string;
  root_message_ts: string;
  desired_text: string;
  desired_turn_id: number;
  desired_revision: number;
  projected_revision: number;
  projection_status: "pending" | "sending" | "delivered" | "parked";
  projection_attempts: number;
  projection_error: string | null;
  projection_next_attempt_ms: number | null;
  projection_parked_at: string | null;
  historical_length_repair_attempted: number;
  comparison_ownership_repair_attempted: number;
}

export interface SlackAgentSessionStatusProjectionRow {
  slack_channel_id: string;
  slack_thread_ts: string;
  initiator_user_id: string | null;
  initial_title: string | null;
  desired_status: "active" | "processing" | "suspended";
  desired_revision: number;
  projected_revision: number;
  projection_status: "pending" | "sending" | "delivered" | "parked";
  projection_attempts: number;
  projection_error: string | null;
  projection_next_attempt_ms: number | null;
  projection_parked_at: string | null;
}

export interface SlackAgentSessionTitleProjectionRow {
  slack_channel_id: string;
  slack_thread_ts: string;
  desired_title: string;
  desired_revision: number;
  projected_revision: number;
  projection_status: "pending" | "sending" | "delivered" | "parked";
  projection_attempts: number;
  projection_error: string | null;
  projection_next_attempt_ms: number | null;
  projection_parked_at: string | null;
}

export interface AgentSessionDashboardRow {
  session_id: number;
  slack_channel_id: string;
  slack_channel_name: string;
  slack_thread_ts: string;
  provider_id: ProviderId;
  provider_model: string | null;
  agent_session_uuid: string | null;
  session_status: string;
  title: string;
  turn_id: number | null;
  turn_status: string | null;
  user_text: string | null;
  started_at: string | null;
  ended_at: string | null;
  provider_duration_ms: number | null;
  stop_requested_at: string | null;
  activity: string | null;
  queued_turn_count: number;
  retryable: boolean;
  fork_provider_turn_id: string | null;
  deployment_state?: "deploying" | "repairing" | "deployed" | "parked" | null;
}

export interface QueuedTurnClaimRow {
  turn_id: number;
  session_id: number;
  slack_channel_id: string;
  session_thread_ts: string;
  provider_id: ProviderId;
  agent_session_uuid: string | null;
  slack_user_msg_ts: string;
  reply_thread_ts: string;
  turn_user_text: string;
  provider_model: string | null;
  reasoning_effort: string | null;
  claim_kind: SlackUserInputClaimRow["kind"] | null;
  claim_turn_id: number | null;
  user_id: string | null;
  claim_user_text: string | null;
  files_json: string | null;
  turn_kind: "slack_user" | "comparison" | "machine_alert" | "native";
  accepted_input_id?: string | null;
  trigger_key?: string | null;
  projection_mode: TurnProjectionMode;
  dispatch_attempt: number;
}

export interface SessionUserPromptRow {
  slack_user_msg_ts: string;
  user_text: string | null;
  source_text: string;
  files_json?: string;
  replay_ready: number;
  status: string;
  unreplayable_attachment_count: number;
}

export interface TurnSteeringMessageRow {
  id: number;
  turn_id: number;
  slack_user_msg_ts: string;
  reply_thread_ts: string | null;
  user_text: string;
  replay_text: string;
  unreplayable_attachment_count: number;
  status: "queued" | "sending" | "sent" | "failed" | "ambiguous";
  provider_sent_at: string | null;
  error: string | null;
  notice_status: "not_needed" | "deferred" | "pending" | "sending" | "delivered" | "parked";
  notice_attempts: number;
  notice_error: string | null;
  notice_next_attempt_ms: number | null;
  notice_parked_at: string | null;
}

export interface SlackUserInputClaimRow {
  slack_channel_id: string;
  slack_user_msg_ts: string;
  kind: "pending" | "turn" | "steering" | "capture" | "ignored" | "draining";
  claim_token: string;
  owner_instance_id: string | null;
  turn_id: number | null;
  reply_thread_ts: string | null;
  user_id: string | null;
  user_text: string | null;
  files_json: string;
  inline_capture: number;
  capture_vault_status: "not_needed" | "pending" | "done";
  capture_list_status: "not_needed" | "pending" | "done" | "skipped";
  capture_list_item_id: string | null;
  capture_confirmation_status: "not_needed" | "pending" | "sending" | "delivered" | "parked";
  capture_confirmation_attempts: number;
  capture_confirmation_error: string | null;
  capture_confirmation_next_attempt_ms: number | null;
  capture_confirmation_parked_at: string | null;
  processing_error: string | null;
  recovery_notice_status: "not_needed" | "pending" | "sending" | "delivered" | "parked";
  recovery_notice_attempts: number;
  recovery_notice_error: string | null;
  recovery_notice_next_attempt_ms: number | null;
  recovery_notice_parked_at: string | null;
}

export interface SteeringNotificationRow extends TurnSteeringMessageRow {
  slack_channel_id: string;
  slack_thread_ts: string;
}

export interface SlackInputRecoveryNoticeRow extends SlackUserInputClaimRow {
  slack_thread_ts: string;
}

export interface InlineCaptureConfirmationRow extends SlackUserInputClaimRow {
  slack_thread_ts: string;
}

export interface ComparisonRequestRow {
  request_id: string;
  slack_channel_id: string;
  requested_by: string;
  source_session_id: number;
  source_message_ts: string;
  target_provider: ProviderId;
  target_model: string | null;
  comparison_thread_ts: string | null;
  turn_id: number | null;
  status: string;
  error: string | null;
}

export interface ComparisonSourceFailureRow {
  request_id: string;
  slack_channel_id: string;
  requested_by: string;
  source_thread_ts: string;
  comparison_thread_ts: string | null;
  error: string;
}

export function parseAdditionalPaths(row: Pick<ChannelRow, "additional_paths"> | null): string[] {
  if (!row?.additional_paths) return [];
  try {
    const parsed = JSON.parse(row.additional_paths);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function getChannel(chanId: string): SlackChannelRow | null {
  return db.query("SELECT * FROM channels WHERE slack_channel_id = ?").get(chanId) as SlackChannelRow | null;
}

export function getChannelByCodePath(codePath: string): RegistryChannelRow | null {
  return db.query("SELECT * FROM channels WHERE code_path = ? LIMIT 1").get(codePath) as RegistryChannelRow | null;
}

export function getAllChannels(): RegistryChannelRow[] {
  return db.query("SELECT * FROM channels ORDER BY slack_channel_name").all() as RegistryChannelRow[];
}

export function getSlackChannels(): SlackChannelRow[] {
  return db.query(`SELECT * FROM channels
                   WHERE slack_channel_id IS NOT NULL
                   ORDER BY slack_channel_name`).all() as SlackChannelRow[];
}

export function upsertChannel(row: {
  slack_channel_id: string;
  slack_channel_name: string;
  group_name: string | null;
  name: string;
  vault_path: string;
  code_path?: string | null;
  provider_default?: string;
  mode?: ChannelMode;
  bot_user_id?: string | null;
}) {
  db.query(`
    INSERT INTO channels (
      slack_channel_id, slack_channel_name, group_name, name, vault_path, code_path,
      provider_default, mode, bot_user_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slack_channel_id) DO UPDATE SET
      slack_channel_name=excluded.slack_channel_name,
      group_name=excluded.group_name,
      name=excluded.name,
      vault_path=excluded.vault_path,
      code_path=COALESCE(excluded.code_path, channels.code_path),
      provider_default=COALESCE(excluded.provider_default, channels.provider_default),
      mode=COALESCE(excluded.mode, channels.mode),
      bot_user_id=COALESCE(excluded.bot_user_id, channels.bot_user_id)
  `).run(
    row.slack_channel_id,
    row.slack_channel_name,
    row.group_name,
    row.name,
    row.vault_path,
    row.code_path ?? null,
    row.provider_default ?? "codex", // UNSET_PROVIDER_DEFAULT; see aliases.ts.
    row.mode ?? "agent-auto",
    row.bot_user_id ?? null,
  );
}

export function updateChannelCodePath(chanId: string, codePath: string) {
  db.query("UPDATE channels SET code_path=? WHERE slack_channel_id=?").run(codePath, chanId);
}

export function attachSlackChannelToCodePath(codePath: string, chanId: string, chanName: string): boolean {
  const result = db.query(`
    UPDATE channels
    SET slack_channel_id=?, slack_channel_name=?
    WHERE code_path=? AND slack_channel_id IS NULL
  `).run(chanId, chanName, codePath);
  return result.changes === 1;
}

export function updateChannelMode(chanId: string, mode: ChannelMode) {
  db.query("UPDATE channels SET mode=? WHERE slack_channel_id=?").run(mode, chanId);
}

export function updateChannelProvider(chanId: string, provider: string) {
  db.query("UPDATE channels SET provider_default=? WHERE slack_channel_id=?").run(provider, chanId);
}

// Managed project settings are keyed by the trusted code root.  A project can
// outlive its historical Slack channel, so the native owner must never require
// a channel ID to retain its default provider selection.
export function updateManagedProjectProvider(codePath: string, provider: string) {
  const result = db.query("UPDATE channels SET provider_default=? WHERE code_path=?").run(provider, codePath);
  if (result.changes !== 1) throw new Error("Managed project is unavailable.");
}

export function updateChannelCanvasId(chanId: string, canvasId: string | null) {
  db.query("UPDATE channels SET canvas_id=? WHERE slack_channel_id=?").run(canvasId, chanId);
}

export function updateChannelCanvasProjectedCommit(chanId: string, commit: string) {
  db.query("UPDATE channels SET canvas_projected_commit=? WHERE slack_channel_id=?").run(commit, chanId);
}

export function updateChannelListState(
  chanId: string,
  list: {
    listId: string | null;
    titleColumnId?: string | null;
    completedColumnId?: string | null;
    accessLevel?: string | null;
  },
) {
  db.query(`
    UPDATE channels
    SET list_id=?,
        list_title_column_id=?,
        list_completed_column_id=?,
        list_access_level=?,
        list_creation_intent_id=NULL,
        list_creation_started_at_ms=NULL
    WHERE slack_channel_id=?
  `).run(
    list.listId,
    list.titleColumnId ?? null,
    list.completedColumnId ?? null,
    list.accessLevel ?? null,
    chanId,
  );
}

export interface ChannelListCreationIntent {
  id: string;
  startedAtMs: number;
}

export function beginChannelListCreationIntent(chanId: string): ChannelListCreationIntent | null {
  return db.transaction(() => {
    const current = db.query(`
      SELECT list_id, list_creation_intent_id, list_creation_started_at_ms
      FROM channels WHERE slack_channel_id=?
    `).get(chanId) as any;
    if (!current || current.list_id) return null;
    if (!current.list_creation_intent_id) {
      const intentId = randomUUID();
      const startedAtMs = Date.now();
      db.query(`
        UPDATE channels
        SET list_creation_intent_id=?, list_creation_started_at_ms=?
        WHERE slack_channel_id=? AND list_id IS NULL AND list_creation_intent_id IS NULL
      `).run(intentId, startedAtMs, chanId);
    }
    const intent = db.query(`
      SELECT list_creation_intent_id, list_creation_started_at_ms
      FROM channels WHERE slack_channel_id=? AND list_id IS NULL
    `).get(chanId) as any;
    return intent?.list_creation_intent_id
      ? { id: String(intent.list_creation_intent_id), startedAtMs: Number(intent.list_creation_started_at_ms) }
      : null;
  })();
}

export function clearChannelListState(chanId: string, expectedListId: string): boolean {
  const replacementIntentId = randomUUID();
  const replacementStartedAtMs = Date.now();
  return db.transaction(() => {
    const cleared = db.query(`
      UPDATE channels
      SET list_id=NULL, list_title_column_id=NULL, list_completed_column_id=NULL,
          list_access_level=NULL,
          list_creation_intent_id=?, list_creation_started_at_ms=?
      WHERE slack_channel_id=? AND list_id=?
    `).run(replacementIntentId, replacementStartedAtMs, chanId, expectedListId).changes === 1;
    if (cleared) db.query("DELETE FROM todo_sync_state WHERE slack_channel_id=?").run(chanId);
    return cleared;
  })();
}

export function setAdditionalPaths(chanId: string, paths: string[]) {
  db.query("UPDATE channels SET additional_paths=? WHERE slack_channel_id=?").run(JSON.stringify([...new Set(paths)]), chanId);
}

export function getSession(chanId: string, threadTs: string, provider: ProviderId): SessionRow | null {
  return db.query("SELECT * FROM sessions WHERE slack_channel_id=? AND slack_thread_ts=? AND provider_id=?")
    .get(chanId, threadTs, provider) as SessionRow | null;
}

export function getSessionForThread(chanId: string, threadTs: string): SessionRow | null {
  return db.query("SELECT * FROM sessions WHERE slack_channel_id=? AND slack_thread_ts=? ORDER BY id ASC LIMIT 1")
    .get(chanId, threadTs) as SessionRow | null;
}

export function isIsolatedSessionThread(chanId: string, threadTs: string): boolean {
  return isolatedSessionThread(db, chanId, threadTs);
}

export function resolveSessionForReply(channel: ChannelRow, rootTs: string, forceNewSession = false) {
  return resolveReplySession(db, channel, rootTs, forceNewSession);
}

export function getSessionByUuid(chanId: string, uuid: string): SessionRow | null {
  return db.query(`
    SELECT * FROM sessions
    WHERE slack_channel_id=? AND agent_session_uuid=?
    ORDER BY id ASC
    LIMIT 1
  `).get(chanId, uuid) as SessionRow | null;
}

export function getSessionById(sessionId: number): SessionRow | null {
  return db.query("SELECT * FROM sessions WHERE id=?").get(sessionId) as SessionRow | null;
}

export function getSessionIdForTurn(turnId: number): number | null {
  const row = db.query("SELECT session_id FROM turns WHERE id=?").get(turnId) as { session_id: number } | null;
  return row ? Number(row.session_id) : null;
}

export function getClaudePreferredModel(sessionId: number, throughTurnId: number): string | undefined {
  return (db.query(`SELECT provider_model FROM turns WHERE session_id=?
    AND id<=? AND provider_model IS NOT NULL ORDER BY id DESC LIMIT 1`).get(sessionId, throughTurnId) as { provider_model: string } | null)?.provider_model;
}

export function recordTurnPreferredModel(turnId: number, ownerInstanceId: string, model: string): void {
  const result = db.query(`UPDATE turns SET provider_model=COALESCE(provider_model, ?)
    WHERE id=? AND owner_instance_id=? AND status='running'`).run(model, turnId, ownerInstanceId);
  if (result.changes !== 1) throw new Error("Cannot persist the preferred model without ownership of the running turn.");
}

export function getOrCreateTurnCommitProvenance(turnId: number): string {
  return db.transaction(() => {
    const existing = db.query("SELECT token FROM turn_commit_provenance WHERE turn_id=?")
      .get(turnId) as { token: string } | null;
    if (existing) return existing.token;
    const token = randomUUID();
    db.query("INSERT INTO turn_commit_provenance (token, turn_id) VALUES (?, ?)").run(token, turnId);
    return token;
  })();
}

export function getTurnCommitProvenance(token: string): TurnCommitProvenanceRow | null {
  return db.query(`
    SELECT provenance.token,
           turn.id AS turn_id,
           session.id AS session_id,
           session.slack_channel_id,
           COALESCE(turn.slack_reply_thread_ts, session.slack_thread_ts) AS slack_thread_ts,
           turn.slack_user_msg_ts,
           session.provider_id,
           session.agent_session_uuid AS provider_session_uuid
    FROM turn_commit_provenance provenance
    JOIN turns turn ON turn.id=provenance.turn_id
    JOIN sessions session ON session.id=turn.session_id
    WHERE provenance.token=?
  `).get(token) as TurnCommitProvenanceRow | null;
}

export function getDeliveredTurnMessageTarget(turnId: number): DeliveredTurnMessageTarget | null {
  return db.query(`
    SELECT turn.id AS turn_id,
           session.slack_channel_id,
           chunk.slack_ts AS slack_message_ts
    FROM turns turn
    JOIN sessions session ON session.id=turn.session_id
    JOIN turn_delivery_chunks chunk
      ON chunk.turn_id=turn.id AND chunk.chunk_index=0
    WHERE turn.id=?
      AND turn.status='done'
      AND turn.delivery_status='delivered'
      AND chunk.delivered_at IS NOT NULL
      AND chunk.slack_ts IS NOT NULL
      AND chunk.slack_ts<>''
  `).get(turnId) as DeliveredTurnMessageTarget | null;
}

export function listUniqueCodexSessionMappings(): CodexSessionMapping[] {
  return db.query(`
    SELECT s.id AS session_id,
           s.agent_session_uuid AS provider_thread_uuid,
           s.slack_channel_id,
           c.slack_channel_name,
           s.slack_thread_ts
    FROM sessions s
    JOIN channels c ON c.slack_channel_id=s.slack_channel_id
    WHERE s.provider_id='codex'
      AND s.status<>'archived'
      AND c.session_mode='per-thread'
      AND s.agent_session_uuid IS NOT NULL
      AND s.agent_session_uuid IN (
        SELECT agent_session_uuid
        FROM sessions
        WHERE provider_id='codex'
          AND status<>'archived'
          AND agent_session_uuid IS NOT NULL
        GROUP BY agent_session_uuid
        HAVING COUNT(*)=1
      )
    ORDER BY s.id
  `).all() as CodexSessionMapping[];
}

export function listUniqueCodexSessionBindings(): CodexSessionBinding[] {
  return db.query(`
    SELECT s.id AS session_id,
           s.agent_session_uuid AS provider_thread_uuid
    FROM sessions s
    WHERE s.provider_id='codex'
      AND s.status<>'archived'
      AND COALESCE(json_extract(s.native_metadata_json,'$.outside'),0)=0
      AND s.agent_session_uuid IS NOT NULL
      AND s.agent_session_uuid IN (
        SELECT agent_session_uuid
        FROM sessions
        WHERE provider_id='codex'
          AND status<>'archived'
          AND agent_session_uuid IS NOT NULL
        GROUP BY agent_session_uuid
        HAVING COUNT(*)=1
      )
    ORDER BY s.id
  `).all() as CodexSessionBinding[];
}

export function getUniqueCodexSessionBinding(providerThreadUuid: string): CodexSessionBinding | null {
  return db.query(`
    SELECT s.id AS session_id,
           s.agent_session_uuid AS provider_thread_uuid
    FROM sessions s
    WHERE s.provider_id='codex'
      AND s.status<>'archived'
      AND COALESCE(json_extract(s.native_metadata_json,'$.outside'),0)=0
      AND s.agent_session_uuid=?
      AND (
        SELECT COUNT(*)
        FROM sessions duplicate
        WHERE duplicate.provider_id='codex'
          AND duplicate.status<>'archived'
          AND duplicate.agent_session_uuid=?
      )=1
    LIMIT 1
  `).get(providerThreadUuid, providerThreadUuid) as CodexSessionBinding | null;
}

/** Only an exact match to the retained native head leaves history unchanged. */
export function recordCodexSessionHistoryHead(sessionId: number, providerThreadUuid: string, headDigest: string): boolean {
  const readHead = () => db.query('SELECT provider_thread_uuid, head_digest FROM codex_session_history_heads WHERE session_id=?')
    .get(sessionId) as { provider_thread_uuid: string; head_digest: string } | null;
  const matches = (head: { provider_thread_uuid: string; head_digest: string } | null) =>
    head !== null && head.provider_thread_uuid === providerThreadUuid && head.head_digest === headDigest;
  if (matches(readHead())) return false;
  return db.transaction(() => {
    if (matches(readHead())) return false;
    db.query(`INSERT INTO codex_session_history_heads(session_id,provider_thread_uuid,head_digest) VALUES(?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET provider_thread_uuid=excluded.provider_thread_uuid,head_digest=excluded.head_digest`)
      .run(sessionId, providerThreadUuid, headDigest);
    return true;
  }).immediate();
}

export function getConciergeProviderTurn(providerThreadUuid: string, providerTurnId: string): {
  id: number;
  session_id: number;
} | null {
  return db.query(`
    SELECT t.id, t.session_id
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    WHERE s.provider_id='codex'
      AND s.agent_session_uuid=?
      AND t.provider_turn_id=?
    LIMIT 1
  `).get(providerThreadUuid, providerTurnId) as { id: number; session_id: number } | null;
}

export function getUniqueCodexSessionMapping(providerThreadUuid: string): CodexSessionMapping | null {
  return db.query(`
    SELECT s.id AS session_id,
           s.agent_session_uuid AS provider_thread_uuid,
           s.slack_channel_id,
           c.slack_channel_name,
           s.slack_thread_ts
    FROM sessions s
    JOIN channels c ON c.slack_channel_id=s.slack_channel_id
    WHERE s.provider_id='codex'
      AND s.status<>'archived'
      AND c.session_mode='per-thread'
      AND s.agent_session_uuid=?
      AND (
        SELECT COUNT(*)
        FROM sessions duplicate
        WHERE duplicate.provider_id='codex'
          AND duplicate.status<>'archived'
          AND duplicate.agent_session_uuid=?
      )=1
    LIMIT 1
  `).get(providerThreadUuid, providerThreadUuid) as CodexSessionMapping | null;
}

export function getCodexRemoteTurnMapping(
  providerThreadUuid: string,
  providerTurnId: string,
): CodexSessionMapping | null {
  return db.query(`
    SELECT remote_turn.authorizing_session_id AS session_id,
           remote_turn.provider_thread_uuid,
           remote_turn.slack_channel_id,
           channel.slack_channel_name,
           remote_turn.slack_thread_ts
    FROM codex_remote_turns remote_turn
    JOIN sessions authorizing_session ON authorizing_session.id=remote_turn.authorizing_session_id
    JOIN channels channel ON channel.slack_channel_id=remote_turn.slack_channel_id
    WHERE remote_turn.provider_thread_uuid=?
      AND remote_turn.provider_turn_id=?
      AND remote_turn.authorizing_session_id IS NOT NULL
    LIMIT 1
  `).get(providerThreadUuid, providerTurnId) as CodexSessionMapping | null;
}

export function isConciergeProviderTurn(providerThreadUuid: string, providerTurnId: string): boolean {
  return Boolean(db.query(`
    SELECT 1
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    WHERE s.provider_id='codex'
      AND s.agent_session_uuid=?
      AND t.provider_turn_id=?
    LIMIT 1
  `).get(providerThreadUuid, providerTurnId));
}

export function conciergeProviderInputOrigin(
  providerThreadUuid: string,
  providerTurnId: string,
  clientMessageId: string,
): "human" | "agent" | "service" | null {
  const input = db.query(`
    SELECT input.origin
    FROM session_inputs input
    JOIN turns turn ON turn.id=input.turn_id AND turn.session_id=input.session_id
    JOIN sessions session ON session.id=input.session_id
    WHERE input.id=?
      AND session.provider_id='codex'
      AND session.agent_session_uuid=?
      AND turn.provider_turn_id=?
    LIMIT 1
  `).get(clientMessageId, providerThreadUuid, providerTurnId) as {
    origin: "human" | "agent" | "service";
  } | null;
  return input?.origin ?? null;
}

export function isCodexRemoteTurn(providerThreadUuid: string, providerTurnId: string): boolean {
  return Boolean(db.query(`
    SELECT 1 FROM codex_remote_turns
    WHERE provider_thread_uuid=? AND provider_turn_id=?
  `).get(providerThreadUuid, providerTurnId));
}

export function providerThreadHasCodexRemoteInput(providerThreadUuid: string): boolean {
  return Boolean(db.query(`
    SELECT 1 FROM codex_remote_mirror_events
    WHERE provider_thread_uuid=? AND item_kind='user'
    LIMIT 1
  `).get(providerThreadUuid));
}

export function observeCodexRemoteMirrorEvent(input: {
  providerThreadUuid: string;
  providerItemId: string;
  providerTurnId: string;
  authorizingSessionId?: number;
  itemKind: "user" | "agent";
  payloadText: string;
  slackChannelId: string;
  slackThreadTs: string;
  clientMsgId: string;
  recordRemoteTurn?: boolean;
}): boolean {
  if (!input.authorizingSessionId) {
    throw new Error("A durable authorizing session is required for Codex Remote mirroring.");
  }
  return db.transaction(() => {
    const existing = db.query(`
      SELECT 1 FROM codex_remote_mirror_events
      WHERE provider_thread_uuid=? AND provider_item_id=?
    `).get(input.providerThreadUuid, input.providerItemId);
    if (existing) return false;

    if (input.recordRemoteTurn) {
      db.query(`
        INSERT OR IGNORE INTO codex_remote_turns (
          provider_thread_uuid, provider_turn_id, authorizing_session_id,
          slack_channel_id, slack_thread_ts
        ) VALUES (?, ?, ?, ?, ?)
      `).run(
        input.providerThreadUuid,
        input.providerTurnId,
        input.authorizingSessionId,
        input.slackChannelId,
        input.slackThreadTs,
      );
    }

    db.query(`
      INSERT INTO codex_remote_mirror_events (
        provider_thread_uuid, provider_item_id, provider_turn_id, authorizing_session_id,
        item_kind, payload_text, slack_channel_id, slack_thread_ts, client_msg_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.providerThreadUuid,
      input.providerItemId,
      input.providerTurnId,
      input.authorizingSessionId,
      input.itemKind,
      input.payloadText,
      input.slackChannelId,
      input.slackThreadTs,
      input.clientMsgId,
    );
    return true;
  })();
}

export function recoverCodexRemoteMirrorClaims(): number {
  return db.query(`
    UPDATE codex_remote_mirror_events
    SET status='pending', next_attempt_ms=0, updated_at=CURRENT_TIMESTAMP
    WHERE status='sending'
  `).run().changes;
}

export function claimCodexRemoteMirrorEvent(nowMs = Date.now()): CodexRemoteMirrorEventRow | null {
  return db.transaction(() => {
    db.query(`
      UPDATE codex_remote_mirror_events AS event
      SET status='parked',
          error='The Codex session no longer has one unique authorized Slack destination.',
          next_attempt_ms=NULL,
          updated_at=CURRENT_TIMESTAMP
      WHERE event.status='pending'
        AND NOT EXISTS (
          SELECT 1
          FROM sessions authorized
          JOIN channels channel ON channel.slack_channel_id=authorized.slack_channel_id
          WHERE authorized.id=event.authorizing_session_id
            AND authorized.provider_id='codex'
            AND authorized.status<>'archived'
            AND authorized.agent_session_uuid=event.provider_thread_uuid
            AND authorized.slack_channel_id=event.slack_channel_id
            AND authorized.slack_thread_ts=event.slack_thread_ts
            AND channel.session_mode='per-thread'
            AND (
              SELECT COUNT(*) FROM sessions duplicate
              WHERE duplicate.provider_id='codex'
                AND duplicate.status<>'archived'
                AND duplicate.agent_session_uuid=event.provider_thread_uuid
            )=1
        )
    `).run();
    db.query(`
      UPDATE codex_remote_mirror_events AS later
      SET status='parked',
          error='Blocked by an earlier parked mirror event in the same Slack thread.',
          next_attempt_ms=NULL,
          updated_at=CURRENT_TIMESTAMP
      WHERE later.status='pending'
        AND EXISTS (
          SELECT 1 FROM codex_remote_mirror_events AS earlier
          WHERE earlier.slack_channel_id=later.slack_channel_id
            AND earlier.slack_thread_ts=later.slack_thread_ts
            AND earlier.observation_sequence < later.observation_sequence
            AND earlier.status='parked'
        )
    `).run();
    const candidate = db.query(`
      SELECT candidate.* FROM codex_remote_mirror_events AS candidate
      WHERE candidate.status='pending' AND COALESCE(candidate.next_attempt_ms, 0) <= ?
        AND NOT EXISTS (
          SELECT 1 FROM codex_remote_mirror_events AS earlier
          WHERE earlier.slack_channel_id=candidate.slack_channel_id
            AND earlier.slack_thread_ts=candidate.slack_thread_ts
            AND earlier.observation_sequence < candidate.observation_sequence
            AND earlier.status IN ('pending', 'sending', 'parked')
        )
      ORDER BY candidate.observation_sequence
      LIMIT 1
    `).get(nowMs) as CodexRemoteMirrorEventRow | null;
    if (!candidate) return null;
    const claimed = db.query(`
      UPDATE codex_remote_mirror_events
      SET status='sending', attempts=attempts+1, error=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE provider_thread_uuid=? AND provider_item_id=? AND status='pending'
    `).run(candidate.provider_thread_uuid, candidate.provider_item_id).changes === 1;
    if (!claimed) return null;
    return db.query(`
      SELECT * FROM codex_remote_mirror_events
      WHERE provider_thread_uuid=? AND provider_item_id=?
    `).get(candidate.provider_thread_uuid, candidate.provider_item_id) as CodexRemoteMirrorEventRow;
  })();
}

export function nextCodexRemoteMirrorAttemptMs(): number | null {
  const row = db.query(`
    SELECT MIN(next_attempt_ms) AS next_attempt_ms
    FROM codex_remote_mirror_events
    WHERE status='pending' AND next_attempt_ms IS NOT NULL
  `).get() as { next_attempt_ms: number | null };
  return row.next_attempt_ms === null ? null : Number(row.next_attempt_ms);
}

export function codexRemoteMirrorEventMappingValid(
  event: Pick<CodexRemoteMirrorEventRow,
    "authorizing_session_id" | "provider_thread_uuid" | "slack_channel_id" | "slack_thread_ts">,
): boolean {
  if (event.authorizing_session_id === null) return false;
  return Boolean(db.query(`
    SELECT 1
    FROM sessions authorized
    JOIN channels channel ON channel.slack_channel_id=authorized.slack_channel_id
    WHERE authorized.id=?
      AND authorized.provider_id='codex'
      AND authorized.status<>'archived'
      AND authorized.agent_session_uuid=?
      AND authorized.slack_channel_id=?
      AND authorized.slack_thread_ts=?
      AND channel.session_mode='per-thread'
      AND (
        SELECT COUNT(*) FROM sessions duplicate
        WHERE duplicate.provider_id='codex'
          AND duplicate.status<>'archived'
          AND duplicate.agent_session_uuid=?
      )=1
  `).get(
    event.authorizing_session_id,
    event.provider_thread_uuid,
    event.slack_channel_id,
    event.slack_thread_ts,
    event.provider_thread_uuid,
  ));
}

export function markCodexRemoteMirrorDelivered(
  providerThreadUuid: string,
  providerItemId: string,
  slackMessageTs: string,
): boolean {
  return db.transaction(() => {
    const event = db.query(`
      SELECT status, slack_message_ts
      FROM codex_remote_mirror_events
      WHERE provider_thread_uuid=? AND provider_item_id=?
    `).get(providerThreadUuid, providerItemId) as {
      status: CodexRemoteMirrorEventRow["status"];
      slack_message_ts: string | null;
    } | null;
    if (!event) return false;
    if (event.status === "delivered") return event.slack_message_ts === slackMessageTs;
    if (event.status !== "sending") return false;
    const transitioned = db.query(`
      UPDATE codex_remote_mirror_events
      SET status='delivered', slack_message_ts=?, error=NULL, next_attempt_ms=NULL,
          updated_at=CURRENT_TIMESTAMP
      WHERE provider_thread_uuid=? AND provider_item_id=? AND status='sending'
    `).run(slackMessageTs, providerThreadUuid, providerItemId).changes === 1;
    if (!transitioned) return false;
    return true;
  })();
}

export function retryCodexRemoteMirrorEvent(
  providerThreadUuid: string,
  providerItemId: string,
  error: string,
  nextAttemptMs: number,
): boolean {
  return db.query(`
    UPDATE codex_remote_mirror_events
    SET status='pending', error=?, next_attempt_ms=?, updated_at=CURRENT_TIMESTAMP
    WHERE provider_thread_uuid=? AND provider_item_id=? AND status='sending'
  `).run(error, nextAttemptMs, providerThreadUuid, providerItemId).changes === 1;
}

export function parkCodexRemoteMirrorEvent(
  providerThreadUuid: string,
  providerItemId: string,
  error: string,
): boolean {
  return db.transaction(() => {
    const event = db.query(`
      SELECT observation_sequence, slack_channel_id, slack_thread_ts
      FROM codex_remote_mirror_events
      WHERE provider_thread_uuid=? AND provider_item_id=? AND status='sending'
    `).get(providerThreadUuid, providerItemId) as {
      observation_sequence: number;
      slack_channel_id: string;
      slack_thread_ts: string;
    } | null;
    if (!event) return false;
    db.query(`
      UPDATE codex_remote_mirror_events
      SET status='parked', error=?, next_attempt_ms=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE provider_thread_uuid=? AND provider_item_id=? AND status='sending'
    `).run(error, providerThreadUuid, providerItemId);
    db.query(`
      UPDATE codex_remote_mirror_events
      SET status='parked',
          error='Blocked by an earlier parked mirror event in the same Slack thread.',
          next_attempt_ms=NULL,
          updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND slack_thread_ts=?
        AND observation_sequence > ? AND status='pending'
    `).run(event.slack_channel_id, event.slack_thread_ts, event.observation_sequence);
    return true;
  })();
}

export function getTodoSyncState(slackChannelId: string): TodoSyncStateRow | null {
  return db.query("SELECT * FROM todo_sync_state WHERE slack_channel_id=?")
    .get(slackChannelId) as TodoSyncStateRow | null;
}

export function commitTodoSyncState(input: {
  slackChannelId: string;
  baseJson: string;
  conflictSignature: string | null;
  historicalMigrationComplete?: boolean;
  ignoredSlackItemIds?: string[];
  conflictNotice?: {
    slackChannelId: string;
    conflictSignature: string;
    noticeText: string;
    clientMsgId: string;
  };
}) {
  db.transaction(() => {
    db.query(`
      INSERT INTO todo_sync_state (
        slack_channel_id, base_json, conflict_signature,
        historical_migration_complete, ignored_slack_item_ids_json
      )
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(slack_channel_id) DO UPDATE SET
        base_json=excluded.base_json,
        conflict_signature=excluded.conflict_signature,
        historical_migration_complete=excluded.historical_migration_complete,
        ignored_slack_item_ids_json=excluded.ignored_slack_item_ids_json,
        updated_at=CURRENT_TIMESTAMP
    `).run(
      input.slackChannelId,
      input.baseJson,
      input.conflictSignature,
      input.historicalMigrationComplete === false ? 0 : 1,
      JSON.stringify(input.ignoredSlackItemIds || []),
    );
    db.query(`
      UPDATE todo_sync_conflict_notices
      SET status='pending', updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND status='prepared'
    `).run(input.slackChannelId);
  })();
}

export function prepareTodoSyncConflictNotice(input: {
  slackChannelId: string;
  conflictSignature: string;
  noticeText: string;
  clientMsgId: string;
}): boolean {
  return db.query(`
    INSERT OR IGNORE INTO todo_sync_conflict_notices (
      slack_channel_id, conflict_signature, notice_text, client_msg_id, status
    ) VALUES (?, ?, ?, ?, 'prepared')
  `).run(
    input.slackChannelId,
    input.conflictSignature,
    input.noticeText,
    input.clientMsgId,
  ).changes === 1;
}

export function recoverTodoSyncConflictNoticeClaims(
  isOwnerAlive?: (identity: { pid: number; bootId: string; startTicks: string }) => boolean,
): number {
  return db.transaction(() => {
    let recovered = db.query(`
      UPDATE todo_sync_conflict_notices
      SET status='pending', owner_instance_id=NULL, next_attempt_ms=0, updated_at=CURRENT_TIMESTAMP
      WHERE status='prepared'
    `).run().changes;
    if (!isOwnerAlive) return recovered;
    const claims = db.query(`
      SELECT notice.slack_channel_id, notice.conflict_signature, notice.owner_instance_id,
             process.pid, process.boot_id, process.process_start_ticks
      FROM todo_sync_conflict_notices notice
      LEFT JOIN process_instances process ON process.instance_id=notice.owner_instance_id
      WHERE notice.status='sending'
    `).all() as Array<{
      slack_channel_id: string;
      conflict_signature: string;
      owner_instance_id: string | null;
      pid: number | null;
      boot_id: string | null;
      process_start_ticks: string | null;
    }>;
    for (const claim of claims) {
      const alive = claim.pid && claim.boot_id && claim.process_start_ticks
        ? isOwnerAlive({ pid: claim.pid, bootId: claim.boot_id, startTicks: claim.process_start_ticks })
        : false;
      if (alive) continue;
      recovered += db.query(`
        UPDATE todo_sync_conflict_notices
        SET status='pending', owner_instance_id=NULL, next_attempt_ms=0, updated_at=CURRENT_TIMESTAMP
        WHERE slack_channel_id=? AND conflict_signature=? AND status='sending' AND owner_instance_id IS ?
      `).run(claim.slack_channel_id, claim.conflict_signature, claim.owner_instance_id).changes;
    }
    return recovered;
  })();
}

export function claimTodoSyncConflictNotice(
  slackChannelId: string,
  ownerInstanceId: string,
  nowMs = Date.now(),
): TodoSyncConflictNoticeRow | null {
  return db.transaction(() => {
    const candidate = db.query(`
      SELECT * FROM todo_sync_conflict_notices
      WHERE slack_channel_id=? AND status='pending' AND COALESCE(next_attempt_ms, 0) <= ?
      ORDER BY created_at, conflict_signature
      LIMIT 1
    `).get(slackChannelId, nowMs) as TodoSyncConflictNoticeRow | null;
    if (!candidate) return null;
    const claimed = db.query(`
      UPDATE todo_sync_conflict_notices
      SET status='sending', owner_instance_id=?, attempts=attempts+1, error=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND conflict_signature=? AND status='pending'
    `).run(ownerInstanceId, slackChannelId, candidate.conflict_signature).changes === 1;
    if (!claimed) return null;
    return db.query(`
      SELECT * FROM todo_sync_conflict_notices
      WHERE slack_channel_id=? AND conflict_signature=?
    `).get(slackChannelId, candidate.conflict_signature) as TodoSyncConflictNoticeRow;
  })();
}

export function markTodoSyncConflictNoticeDelivered(
  slackChannelId: string,
  conflictSignature: string,
  slackMessageTs: string,
  ownerInstanceId?: string,
): boolean {
  return db.query(`
    UPDATE todo_sync_conflict_notices
    SET status='delivered', slack_message_ts=?, error=NULL, next_attempt_ms=NULL,
        updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND conflict_signature=? AND owner_instance_id IS ?
      AND (status='sending' OR (status='delivered' AND slack_message_ts=?))
  `).run(slackMessageTs, slackChannelId, conflictSignature, ownerInstanceId || null, slackMessageTs).changes === 1;
}

export function retryTodoSyncConflictNotice(
  slackChannelId: string,
  conflictSignature: string,
  error: string,
  nextAttemptMs: number,
  ownerInstanceId?: string,
): boolean {
  return db.query(`
    UPDATE todo_sync_conflict_notices
    SET status='pending', owner_instance_id=NULL, error=?, next_attempt_ms=?, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND conflict_signature=? AND status='sending' AND owner_instance_id IS ?
  `).run(error, nextAttemptMs, slackChannelId, conflictSignature, ownerInstanceId || null).changes === 1;
}

export function parkTodoSyncConflictNotice(
  slackChannelId: string,
  conflictSignature: string,
  error: string,
  ownerInstanceId?: string,
): boolean {
  return db.query(`
    UPDATE todo_sync_conflict_notices
    SET status='parked', owner_instance_id=NULL, error=?, next_attempt_ms=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND conflict_signature=? AND status='sending' AND owner_instance_id IS ?
  `).run(error, slackChannelId, conflictSignature, ownerInstanceId || null).changes === 1;
}

export function listSessionUserPrompts(
  sessionId: number,
  throughMessageTs?: string | null,
): SessionUserPromptRow[] {
  const through = throughMessageTs?.trim();
  type OrderedPromptRow = SessionUserPromptRow & {
    files_json: string;
    turn_order: number;
    source_kind: number;
    source_id: number;
  };
  const rows = db.query(`
    SELECT slack_user_msg_ts, user_text, source_text, files_json,
           replay_ready, status, unreplayable_attachment_count,
           turn_order, source_kind, source_id
    FROM (
      SELECT t.session_id,
             t.slack_user_msg_ts,
             t.replay_text AS user_text,
             t.user_text AS source_text,
             COALESCE(input.files_json, '[]') AS files_json,
             CASE WHEN t.replay_text IS NOT NULL AND t.provider_started_at IS NOT NULL THEN 1 ELSE 0 END AS replay_ready,
             t.status,
             t.unreplayable_attachment_count,
             t.id AS turn_order,
             t.id AS source_id,
             0 AS source_kind
      FROM turns t
      JOIN sessions session ON session.id=t.session_id
      LEFT JOIN slack_user_input_claims input
        ON input.slack_channel_id=session.slack_channel_id
       AND input.slack_user_msg_ts=t.slack_user_msg_ts
      UNION ALL
      SELECT t.session_id,
             steering.slack_user_msg_ts,
             steering.replay_text AS user_text,
             steering.user_text AS source_text,
             COALESCE(input.files_json, '[]') AS files_json,
             CASE WHEN steering.provider_sent_at IS NOT NULL THEN 1 ELSE 0 END AS replay_ready,
             CASE
               WHEN steering.status='failed' THEN 'steering_failed'
               WHEN steering.status='ambiguous' THEN 'steering_ambiguous'
               WHEN steering.status='queued' THEN 'steering_queued'
               WHEN steering.status='sending' THEN 'steering_sending'
               WHEN t.status IN ('running', 'delivering') THEN 'running'
               ELSE steering.status
             END AS status,
             steering.unreplayable_attachment_count,
             t.id AS turn_order,
             steering.id AS source_id,
             1 AS source_kind
      FROM turn_steering_messages steering
      JOIN turns t ON t.id=steering.turn_id
      JOIN sessions session ON session.id=t.session_id
      LEFT JOIN slack_user_input_claims input
        ON input.slack_channel_id=session.slack_channel_id
       AND input.slack_user_msg_ts=steering.slack_user_msg_ts
    ) prompts
    WHERE session_id=?
    ORDER BY turn_order, source_kind, source_id
  `).all(sessionId) as OrderedPromptRow[];

  let selectedRows = rows;
  if (through) {
    const exactPromptIndex = rows.findIndex((row) => row.slack_user_msg_ts === through);
    if (exactPromptIndex >= 0) {
      selectedRows = rows.slice(0, exactPromptIndex + 1);
    } else {
      const deliveredTurn = db.query(`
        SELECT boundary.id
        FROM (
          SELECT t.id
          FROM turns t
          LEFT JOIN turn_delivery_chunks chunk ON chunk.turn_id=t.id
          LEFT JOIN agent_progress_messages progress ON progress.turn_id=t.id
          WHERE t.session_id=? AND (
            t.slack_bot_msg_ts=?
            OR chunk.slack_ts=?
            OR chunk.replace_message_ts=?
            OR progress.message_ts=?
          )
          UNION ALL
          SELECT status.summary_through_turn_id AS id
          FROM slack_thread_statuses status
          JOIN turns summary_turn ON summary_turn.id=status.summary_through_turn_id
          WHERE summary_turn.session_id=? AND status.slack_status_msg_ts=?
        ) boundary
        ORDER BY boundary.id DESC
        LIMIT 1
      `).get(sessionId, through, through, through, through, sessionId, through) as { id: number } | null;
      selectedRows = deliveredTurn
        ? rows.filter((row) => row.turn_order <= deliveredTurn.id)
        : [];
    }
  }

  return selectedRows.map(({ files_json: filesJson, turn_order: _turnOrder, source_kind: _sourceKind, source_id: _sourceId, ...row }) => ({
    ...row,
    ...(filesJson !== "[]" ? { files_json: filesJson } : {}),
  }));
}

export function claimSlackUserInput(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
  ownerInstanceId: string,
  envelope: {
    replyThreadTs?: string | null;
    userId?: string | null;
    userText?: string | null;
    files?: unknown[];
  } = {},
): { claimed: boolean; row: SlackUserInputClaimRow } {
  return db.transaction(() => {
    const inserted = db.query(`
      INSERT INTO slack_user_input_claims (
        slack_channel_id, slack_user_msg_ts, kind, claim_token, owner_instance_id,
        reply_thread_ts, user_id, user_text, files_json, inline_capture,
        capture_vault_status, capture_list_status
      ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slack_channel_id, slack_user_msg_ts) DO NOTHING
    `).run(
      chanId,
      slackUserMessageTs,
      claimToken,
      ownerInstanceId,
      envelope.replyThreadTs || slackUserMessageTs,
      envelope.userId || null,
      envelope.userText ?? null,
      JSON.stringify(envelope.files || []),
      0,
      "not_needed",
      "not_needed",
    );
    return {
      claimed: inserted.changes === 1,
      row: getSlackUserInputClaim(chanId, slackUserMessageTs)!,
    };
  })();
}

export function beginInlineCapture(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
): boolean {
  return db.transaction(() => {
    const result = db.query(`
      UPDATE slack_user_input_claims
      SET inline_capture=1,
          capture_vault_status='pending',
          capture_list_status='pending'
      WHERE slack_channel_id=? AND slack_user_msg_ts=?
        AND claim_token=? AND kind='pending' AND inline_capture=0
    `).run(chanId, slackUserMessageTs, claimToken);
    if (result.changes === 1) return true;
    const claim = getSlackUserInputClaim(chanId, slackUserMessageTs);
    return claim?.claim_token === claimToken
      && claim.kind === "pending"
      && claim.inline_capture === 1;
  })();
}

export function classifySlackUserInput(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
  kind: "capture" | "ignored" | "draining",
): boolean {
  return db.query(`
    UPDATE slack_user_input_claims
    SET kind=?, owner_instance_id=NULL,
        recovery_notice_status=CASE WHEN ?='draining' THEN 'pending' ELSE recovery_notice_status END,
        recovery_notice_error=CASE WHEN ?='draining' THEN NULL ELSE recovery_notice_error END,
        recovery_notice_next_attempt_ms=CASE WHEN ?='draining' THEN 0 ELSE recovery_notice_next_attempt_ms END,
        recovery_notice_parked_at=CASE WHEN ?='draining' THEN NULL ELSE recovery_notice_parked_at END
    WHERE slack_channel_id=? AND slack_user_msg_ts=?
      AND claim_token=? AND kind='pending'
  `).run(
    kind,
    kind,
    kind,
    kind,
    kind,
    chanId,
    slackUserMessageTs,
    claimToken,
  ).changes === 1;
}

export function markInlineCaptureVaultDone(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
): boolean {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET capture_vault_status='done'
    WHERE slack_channel_id=? AND slack_user_msg_ts=? AND claim_token=?
      AND kind='pending' AND inline_capture=1
      AND capture_vault_status IN ('pending', 'done')
  `).run(chanId, slackUserMessageTs, claimToken);
  return result.changes === 1;
}

export function markInlineCaptureListDone(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
  itemId: string,
): boolean {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET capture_list_status='done', capture_list_item_id=?, processing_error=NULL
    WHERE slack_channel_id=? AND slack_user_msg_ts=? AND claim_token=?
      AND kind='pending' AND inline_capture=1
      AND capture_list_status IN ('pending', 'done')
  `).run(itemId, chanId, slackUserMessageTs, claimToken);
  return result.changes === 1;
}

export function markInlineCaptureListSkipped(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
  reason: string,
): boolean {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET capture_list_status='skipped', processing_error=?
    WHERE slack_channel_id=? AND slack_user_msg_ts=? AND claim_token=?
      AND kind='pending' AND inline_capture=1
      AND capture_list_status IN ('pending', 'skipped')
  `).run(reason, chanId, slackUserMessageTs, claimToken);
  return result.changes === 1;
}

export function finishInlineCapture(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
): boolean {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET kind='capture', owner_instance_id=NULL,
        capture_confirmation_status='pending',
        capture_confirmation_next_attempt_ms=0
    WHERE slack_channel_id=? AND slack_user_msg_ts=? AND claim_token=?
      AND kind='pending' AND inline_capture=1
      AND capture_vault_status='done'
      AND capture_list_status IN ('done', 'skipped')
  `).run(chanId, slackUserMessageTs, claimToken);
  if (result.changes === 1) return true;
  return getSlackUserInputClaim(chanId, slackUserMessageTs)?.kind === "capture";
}

export function releasePendingSlackUserInput(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
): boolean {
  return db.query(`
    DELETE FROM slack_user_input_claims
    WHERE slack_channel_id=? AND slack_user_msg_ts=?
      AND claim_token=? AND kind='pending'
  `).run(chanId, slackUserMessageTs, claimToken).changes === 1;
}

export function failPendingSlackUserInput(
  chanId: string,
  slackUserMessageTs: string,
  claimToken: string,
  error: string,
): boolean {
  return db.query(`
    UPDATE slack_user_input_claims
    SET kind='ignored', owner_instance_id=NULL, processing_error=?,
        recovery_notice_status='pending', recovery_notice_next_attempt_ms=0
    WHERE slack_channel_id=? AND slack_user_msg_ts=?
      AND claim_token=? AND kind='pending'
  `).run(error, chanId, slackUserMessageTs, claimToken).changes === 1;
}

export function createTurnSteeringMessage(
  turnId: number,
  slackUserMessageTs: string,
  userText: string,
  replayText: string,
  inputClaimToken?: string,
  replyThreadTs?: string,
):
  | { row: TurnSteeringMessageRow; duplicate: false }
  | { row: TurnSteeringMessageRow | null; duplicate: true } {
  return db.transaction(() => {
    const owner = db.query(`
      SELECT s.slack_channel_id
      FROM turns t
      JOIN sessions s ON s.id=t.session_id
      WHERE t.id=?
    `).get(turnId) as { slack_channel_id: string } | null;
    if (!owner) throw new Error(`Cannot steer missing turn ${turnId}`);

    const claimToken = inputClaimToken || randomUUID();
    const claim = inputClaimToken
      ? db.query(`
          UPDATE slack_user_input_claims
          SET kind='steering', turn_id=?, owner_instance_id=NULL
          WHERE slack_channel_id=? AND slack_user_msg_ts=?
            AND claim_token=? AND kind='pending'
        `).run(turnId, owner.slack_channel_id, slackUserMessageTs, claimToken)
      : db.query(`
          INSERT INTO slack_user_input_claims (
            slack_channel_id, slack_user_msg_ts, kind, claim_token, turn_id
          ) VALUES (?, ?, 'steering', ?, ?)
          ON CONFLICT(slack_channel_id, slack_user_msg_ts) DO NOTHING
        `).run(owner.slack_channel_id, slackUserMessageTs, claimToken, turnId);
    if (claim.changes === 0) {
      const row = db.query(`
        SELECT steering.*
        FROM turn_steering_messages steering
        JOIN turns t ON t.id=steering.turn_id
        JOIN sessions s ON s.id=t.session_id
        WHERE s.slack_channel_id=? AND steering.slack_user_msg_ts=?
        ORDER BY steering.id ASC
        LIMIT 1
      `).get(owner.slack_channel_id, slackUserMessageTs) as TurnSteeringMessageRow | null;
      return { row, duplicate: true } as const;
    }

    const inserted = db.query(`
      INSERT INTO turn_steering_messages (
        turn_id, slack_user_msg_ts, reply_thread_ts, user_text, replay_text
      )
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(turn_id, slack_user_msg_ts) DO NOTHING
    `).run(turnId, slackUserMessageTs, replyThreadTs || null, userText, replayText);
    const row = db.query(`SELECT * FROM turn_steering_messages WHERE turn_id=? AND slack_user_msg_ts=?`)
      .get(turnId, slackUserMessageTs) as TurnSteeringMessageRow;
    if (inserted.changes === 0) return { row, duplicate: true } as const;
    turnFactChanged(turnId,'accepted');
    return { row, duplicate: false } as const;
  })();
}

export function getSlackUserInputClaim(
  chanId: string,
  slackUserMessageTs: string,
): SlackUserInputClaimRow | null {
  return db.query(`
    SELECT *
    FROM slack_user_input_claims
    WHERE slack_channel_id=? AND slack_user_msg_ts=?
  `).get(chanId, slackUserMessageTs) as SlackUserInputClaimRow | null;
}

export function recoverRoutedInputClaim(requestId: string, isAlive: (identity: { pid: number; bootId: string; startTicks: string }) => boolean) {
  const request = db.query("SELECT channel_id, message_ts FROM routed_requests WHERE request_id=? AND status IN ('confirmed', 'parked', 'held')")
    .get(requestId) as { channel_id: string; message_ts: string } | null;
  if (!request?.message_ts) return;
  const claim = getSlackUserInputClaim(request.channel_id, request.message_ts);
  if (!claim || claim.kind !== 'pending' || claim.inline_capture) return;
  const owner = db.query("SELECT pid, boot_id AS bootId, process_start_ticks AS startTicks FROM process_instances WHERE instance_id=?")
    .get(claim.owner_instance_id) as { pid: number; bootId: string; startTicks: string } | null;
  if (owner && isAlive(owner)) throw new Error("A live process owns this request's unfinished input classification.");
  db.query("DELETE FROM slack_user_input_claims WHERE slack_channel_id=? AND slack_user_msg_ts=? AND kind='pending' AND inline_capture=0")
    .run(request.channel_id, request.message_ts);
}

export function releaseHeldRoutedInputClaim(requestId: string, claimToken: string) {
  db.query(`DELETE FROM slack_user_input_claims WHERE claim_token=? AND kind='pending' AND inline_capture=0
    AND EXISTS(SELECT 1 FROM routed_requests routed WHERE routed.request_id=?
      AND routed.channel_id=slack_user_input_claims.slack_channel_id AND routed.message_ts=slack_user_input_claims.slack_user_msg_ts)`)
    .run(claimToken, requestId);
}

export function releaseOrphanedSlackInputClaims(
  isAlive: (identity: { pid: number; bootId: string; startTicks: string }) => boolean,
): number {
  const pending = listOrphanedSlackInputClaims(isAlive);
  let released = 0;
  for (const claim of pending) {
    if (claim.inline_capture) continue;
    released += db.query(`
      UPDATE slack_user_input_claims
      SET kind='ignored', owner_instance_id=NULL,
          processing_error='Concierge stopped before this message was durably classified.',
          recovery_notice_status='pending', recovery_notice_next_attempt_ms=0
      WHERE slack_channel_id=? AND slack_user_msg_ts=? AND claim_token=? AND kind='pending'
    `).run(claim.slack_channel_id, claim.slack_user_msg_ts, claim.claim_token).changes;
  }
  return released;
}

export function listOrphanedSlackInputClaims(
  isAlive: (identity: { pid: number; bootId: string; startTicks: string }) => boolean,
): SlackUserInputClaimRow[] {
  const pending = db.query(`
    SELECT claim.*, process.pid, process.boot_id, process.process_start_ticks
    FROM slack_user_input_claims claim
    LEFT JOIN process_instances process ON process.instance_id=claim.owner_instance_id
    WHERE claim.kind='pending'
  `).all() as Array<SlackUserInputClaimRow & {
    pid: number | null;
    boot_id: string | null;
    process_start_ticks: string | null;
  }>;
  return pending.filter((claim) => {
    const ownerAlive = claim.pid != null && isAlive({
      pid: claim.pid,
      bootId: claim.boot_id || "",
      startTicks: claim.process_start_ticks || "",
    });
    return !ownerAlive;
  });
}

export function getSlackInputRecoveryNotice(
  chanId: string,
  slackUserMessageTs: string,
): SlackInputRecoveryNoticeRow | null {
  return db.query(`
    SELECT claim.*, COALESCE(claim.reply_thread_ts, claim.slack_user_msg_ts) AS slack_thread_ts
    FROM slack_user_input_claims claim
    WHERE claim.slack_channel_id=? AND claim.slack_user_msg_ts=?
  `).get(chanId, slackUserMessageTs) as SlackInputRecoveryNoticeRow | null;
}

export function listPendingSlackInputRecoveryNotices(): SlackInputRecoveryNoticeRow[] {
  return db.query(`
    SELECT claim.*, COALESCE(claim.reply_thread_ts, claim.slack_user_msg_ts) AS slack_thread_ts
    FROM slack_user_input_claims claim
    WHERE claim.recovery_notice_status='pending'
    ORDER BY claim.created_at, claim.slack_channel_id, claim.slack_user_msg_ts
  `).all() as SlackInputRecoveryNoticeRow[];
}

export function claimSlackInputRecoveryNotice(
  chanId: string,
  slackUserMessageTs: string,
  nowMs = Date.now(),
): SlackInputRecoveryNoticeRow | null {
  return db.transaction(() => {
    const claimed = db.query(`
      UPDATE slack_user_input_claims
      SET recovery_notice_status='sending',
          recovery_notice_attempts=recovery_notice_attempts+1,
          recovery_notice_error=NULL
      WHERE slack_channel_id=? AND slack_user_msg_ts=?
        AND recovery_notice_status='pending'
        AND COALESCE(recovery_notice_next_attempt_ms, 0) <= ?
    `).run(chanId, slackUserMessageTs, nowMs);
    if (claimed.changes === 0) return null;
    return getSlackInputRecoveryNotice(chanId, slackUserMessageTs);
  })();
}

export function markSlackInputRecoveryNoticeDelivered(chanId: string, slackUserMessageTs: string) {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET recovery_notice_status='delivered', recovery_notice_error=NULL,
        recovery_notice_next_attempt_ms=NULL
    WHERE slack_channel_id=? AND slack_user_msg_ts=? AND recovery_notice_status='sending'
  `).run(chanId, slackUserMessageTs);
  if (result.changes !== 1) throw new Error("Slack input recovery notice was not in sending state.");
}

export function markSlackInputRecoveryNoticeRetry(
  chanId: string,
  slackUserMessageTs: string,
  error: string,
  nextAttemptMs: number,
) {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET recovery_notice_status='pending', recovery_notice_error=?,
        recovery_notice_next_attempt_ms=?
    WHERE slack_channel_id=? AND slack_user_msg_ts=? AND recovery_notice_status='sending'
  `).run(error, nextAttemptMs, chanId, slackUserMessageTs);
  if (result.changes !== 1) throw new Error("Slack input recovery notice retry lost its sending lease.");
}

export function parkSlackInputRecoveryNotice(chanId: string, slackUserMessageTs: string, error: string) {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET recovery_notice_status='parked', recovery_notice_error=?,
        recovery_notice_next_attempt_ms=NULL, recovery_notice_parked_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_user_msg_ts=? AND recovery_notice_status='sending'
  `).run(error, chanId, slackUserMessageTs);
  if (result.changes !== 1) throw new Error("Slack input recovery notice could not be parked.");
}

export function recoverSlackInputRecoveryNoticeClaims(): number {
  return db.query(`
    UPDATE slack_user_input_claims
    SET recovery_notice_status='pending',
        recovery_notice_error='Notice delivery interrupted before completion.',
        recovery_notice_next_attempt_ms=0
    WHERE recovery_notice_status='sending'
  `).run().changes;
}

export function getInlineCaptureConfirmation(
  chanId: string,
  slackUserMessageTs: string,
): InlineCaptureConfirmationRow | null {
  return db.query(`
    SELECT claim.*, COALESCE(claim.reply_thread_ts, claim.slack_user_msg_ts) AS slack_thread_ts
    FROM slack_user_input_claims claim
    WHERE claim.slack_channel_id=? AND claim.slack_user_msg_ts=?
      AND claim.kind='capture'
  `).get(chanId, slackUserMessageTs) as InlineCaptureConfirmationRow | null;
}

export function listPendingInlineCaptureConfirmations(): InlineCaptureConfirmationRow[] {
  return db.query(`
    SELECT claim.*, COALESCE(claim.reply_thread_ts, claim.slack_user_msg_ts) AS slack_thread_ts
    FROM slack_user_input_claims claim
    WHERE claim.kind='capture' AND claim.capture_confirmation_status='pending'
    ORDER BY claim.created_at, claim.slack_channel_id, claim.slack_user_msg_ts
  `).all() as InlineCaptureConfirmationRow[];
}

export function claimInlineCaptureConfirmation(
  chanId: string,
  slackUserMessageTs: string,
  nowMs = Date.now(),
): InlineCaptureConfirmationRow | null {
  return db.transaction(() => {
    const claimed = db.query(`
      UPDATE slack_user_input_claims
      SET capture_confirmation_status='sending',
          capture_confirmation_attempts=capture_confirmation_attempts+1,
          capture_confirmation_error=NULL
      WHERE slack_channel_id=? AND slack_user_msg_ts=? AND kind='capture'
        AND capture_confirmation_status='pending'
        AND COALESCE(capture_confirmation_next_attempt_ms, 0) <= ?
    `).run(chanId, slackUserMessageTs, nowMs);
    if (claimed.changes === 0) return null;
    return getInlineCaptureConfirmation(chanId, slackUserMessageTs);
  })();
}

export function markInlineCaptureConfirmationDelivered(chanId: string, slackUserMessageTs: string) {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET capture_confirmation_status='delivered', capture_confirmation_error=NULL,
        capture_confirmation_next_attempt_ms=NULL
    WHERE slack_channel_id=? AND slack_user_msg_ts=?
      AND capture_confirmation_status='sending'
  `).run(chanId, slackUserMessageTs);
  if (result.changes !== 1) throw new Error("Inline capture confirmation was not in sending state.");
}

export function markInlineCaptureConfirmationRetry(
  chanId: string,
  slackUserMessageTs: string,
  error: string,
  nextAttemptMs: number,
) {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET capture_confirmation_status='pending', capture_confirmation_error=?,
        capture_confirmation_next_attempt_ms=?
    WHERE slack_channel_id=? AND slack_user_msg_ts=?
      AND capture_confirmation_status='sending'
  `).run(error, nextAttemptMs, chanId, slackUserMessageTs);
  if (result.changes !== 1) throw new Error("Inline capture confirmation retry lost its sending lease.");
}

export function parkInlineCaptureConfirmation(chanId: string, slackUserMessageTs: string, error: string) {
  const result = db.query(`
    UPDATE slack_user_input_claims
    SET capture_confirmation_status='parked', capture_confirmation_error=?,
        capture_confirmation_next_attempt_ms=NULL,
        capture_confirmation_parked_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_user_msg_ts=?
      AND capture_confirmation_status='sending'
  `).run(error, chanId, slackUserMessageTs);
  if (result.changes !== 1) throw new Error("Inline capture confirmation could not be parked.");
}

export function recoverInlineCaptureConfirmationClaims(): number {
  return db.query(`
    UPDATE slack_user_input_claims
    SET capture_confirmation_status='pending',
        capture_confirmation_error='Confirmation delivery interrupted before completion.',
        capture_confirmation_next_attempt_ms=0
    WHERE capture_confirmation_status='sending'
  `).run().changes;
}

function steeringStatus(steeringMessageId: number): TurnSteeringMessageRow["status"] | null {
  return (db.query("SELECT status FROM turn_steering_messages WHERE id=?").get(steeringMessageId) as any)?.status || null;
}

export function markTurnSteeringMessageSending(steeringMessageId: number) {
  const result = db.query(`UPDATE turn_steering_messages SET status='sending'
            WHERE id=? AND status='queued'`).run(steeringMessageId);
  if (result.changes !== 1 && steeringStatus(steeringMessageId) !== "sending") {
    throw new Error(`Steering ${steeringMessageId} could not enter sending state.`);
  }
}

export function markTurnSteeringMessageSent(steeringMessageId: number) {
  db.transaction(() => {
    const result = db.query(`UPDATE turn_steering_messages
              SET status='sent', provider_sent_at=CURRENT_TIMESTAMP, error=NULL,
                  notice_status=CASE WHEN slack_user_msg_ts IS NULL THEN 'not_needed' ELSE 'pending' END, notice_error=NULL,
                  notice_next_attempt_ms=0, notice_parked_at=NULL
              WHERE id=? AND status IN ('sending', 'ambiguous')`).run(steeringMessageId);
    if (result.changes !== 1 && steeringStatus(steeringMessageId) !== "sent") {
      throw new Error(`Steering ${steeringMessageId} acknowledgement could not be persisted.`);
    }
    const source=db.query('SELECT slack_user_msg_ts FROM turn_steering_messages WHERE id=?').get(steeringMessageId) as {slack_user_msg_ts:string|null}|null;
    if(source?.slack_user_msg_ts) projectRouterSearchSource(db, "steering_input", steeringMessageId);
    const turn=db.query('SELECT turn_id FROM turn_steering_messages WHERE id=?').get(steeringMessageId) as {turn_id:number};
    turnFactChanged(turn.turn_id,'acknowledged');
  })();
  executionChanged();
}

export function markTurnSteeringMessageFailed(steeringMessageId: number, error: string) {
  const result = db.query(`UPDATE turn_steering_messages
            SET status='failed', error=?, notice_status=CASE WHEN slack_user_msg_ts IS NULL THEN 'not_needed' ELSE 'pending' END, notice_next_attempt_ms=0
            WHERE id=? AND status IN ('queued', 'sending')`).run(error, steeringMessageId);
  if (result.changes !== 1 && steeringStatus(steeringMessageId) !== "failed") {
    throw new Error(`Steering ${steeringMessageId} failure could not be persisted.`);
  }
  executionChanged();
}

export function markTurnSteeringMessageAmbiguous(steeringMessageId: number, error: string) {
  const result = db.query(`UPDATE turn_steering_messages
            SET status='ambiguous', error=?, notice_status='deferred', notice_next_attempt_ms=NULL
            WHERE id=? AND status='sending'`).run(error, steeringMessageId);
  const status = steeringStatus(steeringMessageId);
  if (result.changes !== 1 && status !== "ambiguous" && status !== "sent") {
    throw new Error(`Steering ${steeringMessageId} ambiguity could not be persisted.`);
  }
  executionChanged();
}

export function finalizeTurnSteeringMessageAmbiguity(steeringMessageId: number): boolean {
  const result = db.query(`UPDATE turn_steering_messages
    SET notice_status=CASE WHEN slack_user_msg_ts IS NULL THEN 'not_needed' ELSE 'pending' END, notice_next_attempt_ms=0
    WHERE id=? AND status='ambiguous' AND notice_status='deferred'
  `).run(steeringMessageId);
  if (result.changes === 1) return true;
  const row = db.query("SELECT status, notice_status FROM turn_steering_messages WHERE id=?")
    .get(steeringMessageId) as { status: string; notice_status: string } | null;
  if (row?.status === "sent" || row?.notice_status === "pending" || row?.notice_status === "delivered") return false;
  throw new Error(`Steering ${steeringMessageId} ambiguity could not be finalized.`);
}

export function getSteeringNotification(steeringMessageId: number): SteeringNotificationRow | null {
  return db.query(`
    SELECT steering.*, s.slack_channel_id,
           COALESCE(steering.reply_thread_ts, s.slack_thread_ts) AS slack_thread_ts
    FROM turn_steering_messages steering
    JOIN turns t ON t.id=steering.turn_id
    JOIN sessions s ON s.id=t.session_id
    WHERE steering.id=?
  `).get(steeringMessageId) as SteeringNotificationRow | null;
}

export function claimSteeringNotification(steeringMessageId: number, nowMs = Date.now()): SteeringNotificationRow | null {
  return db.transaction(() => {
    const claimed = db.query(`UPDATE turn_steering_messages
      SET notice_status='sending', notice_attempts=notice_attempts+1, notice_error=NULL
      WHERE id=? AND notice_status='pending' AND status IN ('sent', 'failed', 'ambiguous')
        AND COALESCE(notice_next_attempt_ms, 0) <= ?
    `).run(steeringMessageId, nowMs);
    if (claimed.changes === 0) return null;
    return getSteeringNotification(steeringMessageId);
  })();
}

export function markSteeringNotificationDelivered(steeringMessageId: number) {
  const result = db.query(`UPDATE turn_steering_messages
            SET notice_status='delivered', notice_error=NULL, notice_next_attempt_ms=NULL
            WHERE id=? AND notice_status='sending'`).run(steeringMessageId);
  if (result.changes !== 1) throw new Error(`Steering notice ${steeringMessageId} lost its sending lease.`);
}

export function markSteeringNotificationRetry(
  steeringMessageId: number,
  error: string,
  nextAttemptMs = Date.now(),
) {
  const result = db.query(`UPDATE turn_steering_messages
            SET notice_status='pending', notice_error=?, notice_next_attempt_ms=?
            WHERE id=? AND notice_status='sending'`).run(error, nextAttemptMs, steeringMessageId);
  if (result.changes !== 1) throw new Error(`Steering notice ${steeringMessageId} retry lost its sending lease.`);
}

export function parkSteeringNotification(steeringMessageId: number, error: string) {
  const result = db.query(`UPDATE turn_steering_messages
    SET notice_status='parked', notice_error=?, notice_next_attempt_ms=NULL,
        notice_parked_at=CURRENT_TIMESTAMP
    WHERE id=? AND notice_status='sending'
  `).run(error, steeringMessageId);
  if (result.changes !== 1) throw new Error(`Steering notice ${steeringMessageId} could not be parked.`);
}

export function recoverSteeringNotificationClaims(): number {
  return db.query(`UPDATE turn_steering_messages
    SET notice_status='pending', notice_error='Notice delivery interrupted before completion.',
        notice_next_attempt_ms=0
    WHERE notice_status='sending' AND status IN ('sent', 'failed', 'ambiguous')
  `).run().changes;
}

export function recoverDeferredSteeringNotifications(
  isAlive: (identity: { pid: number; bootId: string; startTicks: string }) => boolean,
): number {
  const deferred = db.query(`
    SELECT steering.id, turn.status AS turn_status,
           process.pid, process.boot_id, process.process_start_ticks
    FROM turn_steering_messages steering
    JOIN turns turn ON turn.id=steering.turn_id
    LEFT JOIN process_instances process ON process.instance_id=turn.owner_instance_id
    WHERE steering.status='ambiguous' AND steering.notice_status='deferred'
  `).all() as Array<{
    id: number;
    turn_status: string;
    pid: number | null;
    boot_id: string | null;
    process_start_ticks: string | null;
  }>;
  let recovered = 0;
  for (const steering of deferred) {
    const acknowledgementCouldStillArrive = steering.turn_status === "running"
      && steering.pid != null
      && isAlive({
        pid: steering.pid,
        bootId: steering.boot_id || "",
        startTicks: steering.process_start_ticks || "",
      });
    if (acknowledgementCouldStillArrive) continue;
    recovered += db.query(`
      UPDATE turn_steering_messages
      SET notice_status='pending', notice_next_attempt_ms=0
      WHERE id=? AND status='ambiguous' AND notice_status='deferred'
    `).run(steering.id).changes;
  }
  return recovered;
}

export function listPendingSteeringNotifications(): SteeringNotificationRow[] {
  return db.query(`
    SELECT steering.*, s.slack_channel_id,
           COALESCE(steering.reply_thread_ts, s.slack_thread_ts) AS slack_thread_ts
    FROM turn_steering_messages steering
    JOIN turns t ON t.id=steering.turn_id
    JOIN sessions s ON s.id=t.session_id
    WHERE steering.notice_status='pending'
      AND steering.status IN ('sent', 'failed', 'ambiguous')
    ORDER BY steering.id
  `).all() as SteeringNotificationRow[];
}

export function updateTurnSteeringReplayText(steeringMessageId: number, replayText: string, unreplayableAttachmentCount = 0) {
  db.query(`UPDATE turn_steering_messages SET replay_text=?, unreplayable_attachment_count=? WHERE id=? AND status='queued'`)
    .run(replayText, unreplayableAttachmentCount, steeringMessageId);
}

export function setTurnReplayInput(turnId: number, replayText: string, unreplayableAttachmentCount: number) {
  db.query(`UPDATE turns SET replay_text=?, unreplayable_attachment_count=? WHERE id=?`)
    .run(replayText, unreplayableAttachmentCount, turnId);
}

export function getTurnReplayInput(turnId: number): string | null {
  return (db.query("SELECT replay_text FROM turns WHERE id=?").get(turnId) as { replay_text: string | null } | null)?.replay_text ?? null;
}

export interface InterruptedInputContext {
  turn_id: number;
  channel_id: string | null;
  message_ts: string | null;
  input_id?: string | null;
  status: string;
  admission_intended: number;
  replay_text: string | null;
  unprepared_text: string | null;
  unreplayable_attachment_count: number;
}

export function listInterruptedInputContext(turnId: number): InterruptedInputContext[] {
  return db.query(`
    SELECT prior.id AS turn_id, session.slack_channel_id AS channel_id,
           prior.slack_user_msg_ts AS message_ts, prior.accepted_input_id AS input_id, prior.status,
           (prior.provider_admission_intended_at IS NOT NULL OR prior.provider_started_at IS NOT NULL
             OR prior.provider_turn_id IS NOT NULL) AS admission_intended,
           prior.replay_text, CASE WHEN prior.replay_text IS NULL THEN prior.user_text END AS unprepared_text,
           prior.unreplayable_attachment_count
    FROM turns prior JOIN sessions session ON session.id=prior.session_id
    JOIN turns current ON current.session_id=prior.session_id
    WHERE current.id=? AND prior.id<current.id
      AND prior.status IN ('cancelled', 'interrupted', 'error', 'parked')
      AND (prior.turn_kind IN ('slack_user', 'comparison') OR (prior.turn_kind='native'
        AND EXISTS(SELECT 1 FROM session_inputs input WHERE input.id=prior.accepted_input_id
          AND input.kind IN ('input','create','consultation','request'))))
      AND prior.provider_input_acknowledged_at IS NULL
      AND prior.input_context_received_by_turn_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM provider_recovery_inputs recovery WHERE recovery.source_turn_id=prior.id)
      AND NOT EXISTS (SELECT 1 FROM session_inputs input WHERE input.id=prior.accepted_input_id
        AND json_extract(coalesce(input.receipt_json,'{}'),'$.state')='canceled')
    ORDER BY prior.id
  `).all(turnId) as InterruptedInputContext[];
}

export function acknowledgeTurnProviderInput(
  turnId: number, ownerInstanceId: string, dispatchAttempt: number, contextTurnIds: number[],
): void {
  db.transaction(() => {
    const changed = db.query(`
      UPDATE turns SET provider_input_acknowledged_at=COALESCE(provider_input_acknowledged_at, CURRENT_TIMESTAMP)
      WHERE id=? AND status='running' AND owner_instance_id=? AND dispatch_attempt=?
    `).run(turnId, ownerInstanceId, dispatchAttempt);
    if (changed.changes !== 1) throw new Error("Provider input acknowledgement lost turn ownership.");
    db.query(`UPDATE codex_custody_successors SET acknowledged_at=COALESCE(acknowledged_at,CURRENT_TIMESTAMP),state='acknowledged'
      WHERE placement_turn_id=? AND dispatch_attempt=? AND attempt_spent_at IS NOT NULL
      AND state IN ('admitting','admitted','acknowledged')`).run(turnId,dispatchAttempt);
    for (const contextTurnId of contextTurnIds) {
      db.query(`
        UPDATE turns SET input_context_received_by_turn_id=?
        WHERE id=? AND id<? AND session_id=(SELECT session_id FROM turns WHERE id=?)
          AND provider_input_acknowledged_at IS NULL AND input_context_received_by_turn_id IS NULL
      `).run(turnId, contextTurnId, turnId, turnId);
    }
  })();
  executionChanged();
}

export function markTurnProviderStarted(turnId: number) {
  db.query("UPDATE turns SET provider_started_at=COALESCE(provider_started_at, CURRENT_TIMESTAMP) WHERE id=?")
    .run(turnId);
  turnFactChanged(turnId,'run');
}

export function getRunningTurnDispatchAttempt(turnId: number, ownerInstanceId: string): number | null {
  const row = db.query(`
    SELECT dispatch_attempt FROM turns
    WHERE id=? AND status='running' AND owner_instance_id=?
  `).get(turnId, ownerInstanceId) as { dispatch_attempt: number } | null;
  return row?.dispatch_attempt ?? null;
}

export function markTurnProviderAdmissionIntended(
  turnId: number,
  ownerInstanceId: string,
  dispatchAttempt: number,
): boolean {
  return db.query(`
    UPDATE turns
    SET provider_admission_intended_at=COALESCE(provider_admission_intended_at, CURRENT_TIMESTAMP)
    WHERE id=? AND status='running' AND owner_instance_id=? AND dispatch_attempt=?
  `).run(turnId, ownerInstanceId, dispatchAttempt).changes === 1;
}

export interface RunningTurnDispatchBoundary {
  admissionIntended: boolean;
  unsafeSteering: boolean;
  durableArtifactActivity: boolean;
}

export function getRunningTurnDispatchBoundary(
  turnId: number,
  ownerInstanceId: string,
  dispatchAttempt: number,
): RunningTurnDispatchBoundary | null {
  const row = db.query(`
    SELECT provider_admission_intended_at IS NOT NULL AS admission_intended,
           EXISTS(
             SELECT 1 FROM turn_steering_messages
             WHERE turn_id=turns.id AND status IN ('sent', 'sending', 'ambiguous')
           ) AS unsafe_steering,
           (
             EXISTS(SELECT 1 FROM turn_artifact_deliveries WHERE turn_id=turns.id)
             OR EXISTS(
               SELECT 1 FROM turn_artifact_batches
               WHERE turn_id=turns.id AND status<>'collecting'
             )
           ) AS durable_artifact_activity
    FROM turns
    WHERE id=? AND status='running' AND owner_instance_id=? AND dispatch_attempt=?
  `).get(turnId, ownerInstanceId, dispatchAttempt) as {
    admission_intended: number;
    unsafe_steering: number;
    durable_artifact_activity: number;
  } | null;
  return row ? {
    admissionIntended: Boolean(row.admission_intended),
    unsafeSteering: Boolean(row.unsafe_steering),
    durableArtifactActivity: Boolean(row.durable_artifact_activity),
  } : null;
}

export function recordTurnProviderTurnId(turnId: number, providerTurnId: string | null | undefined) {
  if (!providerTurnId) return;
  db.transaction(()=>{
    const custody=db.query('SELECT native_turn_id,attempt_spent_at FROM codex_custody_successors WHERE placement_turn_id=?')
      .get(turnId) as {native_turn_id:string|null;attempt_spent_at:string|null}|null;
    if(custody&&(!custody.attempt_spent_at||custody.native_turn_id!==null&&custody.native_turn_id!==providerTurnId))
      throw new Error('Canonical successor native attempt identity is not replaceable.');
    db.query("UPDATE turns SET provider_turn_id=? WHERE id=?").run(providerTurnId, turnId);
    db.query(`UPDATE codex_custody_successors SET native_turn_id=?,state='admitted'
      WHERE placement_turn_id=? AND attempt_spent_at IS NOT NULL AND native_turn_id IS NULL`).run(providerTurnId,turnId);
  })();
}

export function retryRunningTurnAfterProviderFailure(input: {
  turnId: number;
  ownerInstanceId: string;
  dispatchAttempt: number;
  error: string;
  nextAttemptMs: number;
  authWait?: boolean;
  /** Held because no account has allowance left, until nextAttemptMs. */
  usageHold?: boolean;
  /** A zero-work usage refusal whose reset is unreadable waits for a fresh proof of room. */
  usageResetUnknown?: boolean;
}): boolean {
  return db.transaction(() => {
    if(db.query('SELECT 1 FROM codex_custody_successors WHERE placement_turn_id=? AND attempt_spent_at IS NOT NULL').get(input.turnId))return false;
    const boundary = getRunningTurnDispatchBoundary(
      input.turnId,
      input.ownerInstanceId,
      input.dispatchAttempt,
    );
    if (!boundary || boundary.unsafeSteering || boundary.durableArtifactActivity) return false;
    const turn = db.query(`
      SELECT session_id FROM turns
      WHERE id=? AND status='running' AND owner_instance_id=? AND dispatch_attempt=?
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_deliveries WHERE turn_id=turns.id)
        AND NOT EXISTS (
          SELECT 1 FROM turn_artifact_batches
          WHERE turn_id=turns.id AND status<>'collecting'
        )
    `).get(input.turnId, input.ownerInstanceId, input.dispatchAttempt) as { session_id: number } | null;
    if (!turn) return false;
    const changed = db.query(`
      UPDATE turns
      SET status='queued', owner_instance_id=NULL,
          agent_text=CASE WHEN saved_kind='banked' THEN NULL ELSE ? END, ended_at=NULL,
          -- A saved banked wait is chosen by the owner, so it never carries a provider hold:
          -- the sweep that releases waiting work on a credential or usage change must not
          -- move a time he chose.
          dispatch_failure_class=CASE WHEN saved_kind='banked' THEN NULL ELSE ? END,
          dispatch_next_attempt_ms=CASE WHEN saved_kind='banked' THEN ? ELSE ? END,
          dispatch_hold=CASE WHEN saved_kind='banked' THEN NULL ELSE ? END,
          saved_account=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_account END,
          saved_window=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_window END,
          saved_boundary_ms=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_boundary_ms END,
          saved_ceiling_percent=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_ceiling_percent END,
          saved_ceiling_window_json=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_ceiling_window_json END,
          status_desired_text=CASE WHEN saved_kind='banked' THEN NULL ELSE ? END,
          status_desired_revision=status_desired_revision+1,
          status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
          status_projection_error=NULL, status_projection_next_attempt_ms=0,
          status_projection_parked_at=NULL
      WHERE id=? AND status='running' AND owner_instance_id=? AND dispatch_attempt=?
    `).run(
      input.error,
      input.authWait ? 'auth_wait' : input.usageResetUnknown ? 'usage_wait' : 'backoff',
      // A refused banked attempt keeps the refusal's own clearance instant as a floor, so it
      // does not drop to a three-minute poll against an account that is still out.
      Math.max(Date.now()+3*60_000,input.nextAttemptMs),
      input.authWait || input.usageResetUnknown ? null : input.nextAttemptMs,
      input.usageHold && !input.authWait ? 'usage' : null,
      RETRYING_PROVIDER_TURN_STATUS_TEXT,
      input.turnId,
      input.ownerInstanceId,
      input.dispatchAttempt,
    );
    if (changed.changes !== 1) return false;
    db.query(`UPDATE sessions
              SET status=CASE WHEN status='archived' THEN status ELSE 'idle' END
              WHERE id=?`).run(turn.session_id);
    return true;
  })();
}

/** A completed native error can resume only after its provider receipt proves the exact
 * original run failed before Send. The caller verifies that receipt; this writer also
 * refuses a changed run, acknowledged input, Stop, artifact activity, or a later sent
 * turn in the same conversation. No new input or provider run identity is created. */
export function requeueProvenUnsentNativeChatGptTurn(input: {
  turnId:number; sessionId:number; inputId:string; runId:string; nextAttemptMs:number;
  preBrowserRefusalEventId?:string;
}):boolean {
  return db.transaction(()=>{
    if(input.preBrowserRefusalEventId){
      const proof=db.query(`SELECT payload_json FROM session_owner_events
        WHERE event_id=? AND turn_id=? AND session_id=? AND input_id=? AND kind='capability'`)
        .get(input.preBrowserRefusalEventId,input.turnId,input.sessionId,input.inputId) as {payload_json:string}|null;
      if(!proof)return false;
      const failure=JSON.parse(proof.payload_json);
      if(failure.kind!=='failure'||failure.run?.operationId!==input.inputId
        ||failure.run?.sessionId!==`concierge:${input.sessionId}`||failure.run?.inputId!==input.inputId
        ||failure.run?.runId!==input.runId||failure.code!=='INVALID_PROVIDER_INPUT'
        ||!(failure.message==='Provider input contains an unsupported authority or filesystem field.'
          ||typeof failure.message==='string'&&failure.message.startsWith('Provider input contains an unsupported authority or filesystem field: '))
        ||failure.status!==400||failure.uncertain!==false)return false;
      const other=db.query(`SELECT 1 FROM session_owner_events
        WHERE turn_id=? AND kind='capability' AND event_id<>? LIMIT 1`)
        .get(input.turnId,input.preBrowserRefusalEventId);
      if(other)return false;
    }
    const turn=db.query(`SELECT 1 FROM turns turn JOIN sessions session ON session.id=turn.session_id
      JOIN session_inputs source ON source.turn_id=turn.id
      WHERE turn.id=? AND turn.session_id=? AND source.id=? AND turn.native_run_id=?
        AND turn.turn_kind='native' AND session.provider_id='chatgpt'
        AND turn.status='error' AND session.status<>'archived'
        AND turn.owner_instance_id IS NULL AND turn.stop_requested_at IS NULL
        AND turn.provider_input_acknowledged_at IS NULL AND turn.provider_turn_id IS NULL
        ${input.preBrowserRefusalEventId?'AND turn.dispatch_attempt=1 AND turn.provider_started_at IS NULL':''}
        AND turn.outbound_text IS NULL
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_deliveries WHERE turn_id=turn.id)
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_batches WHERE turn_id=turn.id AND status<>'collecting')
        AND NOT EXISTS (SELECT 1 FROM turns later WHERE later.session_id=turn.session_id
          AND later.id>turn.id AND (later.provider_admission_intended_at IS NOT NULL
            OR later.provider_input_acknowledged_at IS NOT NULL))
      LIMIT 1`).get(input.turnId,input.sessionId,input.inputId,input.runId);
    if(!turn)return false;
    const changed=db.query(`UPDATE turns SET status='queued',owner_instance_id=NULL,agent_text=NULL,
      ended_at=NULL,dispatch_failure_class='backoff',dispatch_next_attempt_ms=?,
      status_desired_text=?,status_desired_revision=status_desired_revision+1,
      status_projection_status='not_needed',status_projection_attempts=0,
      status_projection_error=NULL,status_projection_next_attempt_ms=0,status_projection_parked_at=NULL
      WHERE id=? AND status='error' AND owner_instance_id IS NULL`).run(
        input.nextAttemptMs,RETRYING_PROVIDER_TURN_STATUS_TEXT,input.turnId);
    if(changed.changes!==1)return false;
    db.query(`UPDATE sessions SET status='idle' WHERE id=? AND status='error'`).run(input.sessionId);
    turnFactChanged(input.turnId,'queued');
    return true;
  })();
}

export interface CodexUnacknowledgedRecoveryRow {
  accepted_input_id:string;request_id:string;turn_id:number;provider_thread_id:string;proof_json:string;
  action_id:string;source_input_id:string;source_run_id:string;created_at_ms:number;
}
export function codexUnacknowledgedRecovery(inputId:string):CodexUnacknowledgedRecoveryRow|null {
  return db.query('SELECT * FROM codex_unacknowledged_recoveries WHERE accepted_input_id=?').get(inputId) as CodexUnacknowledgedRecoveryRow|null;
}

/** Reserve and requeue the same failed report-back atomically after the caller proves every
 * native attempt empty. The unique accepted input is the idempotency key, across action IDs. */
export function reserveCodexUnacknowledgedRecovery(input:{sessionId:number;inputId:string;turnId:number;requestId:string;
  providerThreadId:string;bindingGeneration:number;proof:unknown;actionId:string;sourceInputId:string;sourceRunId:string;nowMs:number}):boolean {
  return db.transaction(()=>{
    if(db.query('SELECT 1 FROM codex_custody_successors WHERE canonical_input_id=? OR placement_input_id=?').get(input.inputId,input.inputId))return false;
    if(db.query("SELECT 1 FROM session_handoffs WHERE predecessor_session_id=? AND handoff_kind='codex-custody-successor' AND state IN ('proposed','accepted')")
      .get(input.sessionId))return false;
    const valid=db.query(`SELECT 1 FROM turns turn JOIN sessions session ON session.id=turn.session_id
      JOIN session_inputs accepted ON accepted.id=turn.accepted_input_id AND accepted.turn_id=turn.id
      JOIN session_communication_requests request ON request.request_id=?
        AND request.target_session_id=session.id AND request.outcome IS NULL
      WHERE turn.id=? AND turn.session_id=? AND accepted.id=? AND turn.turn_kind='native'
        AND accepted.kind IN ('input','create','request','consultation') AND accepted.steering_id IS NULL
        AND accepted.origin='service' AND accepted.request_id=request.request_id AND accepted.id<>request.target_input_id
        AND json_extract(request.payload_json,'$.requestedEffect')='work'
        AND json_extract(accepted.receipt_json,'$.admission.inputId')=accepted.id
        AND json_extract(accepted.receipt_json,'$.admission.runId')=turn.native_run_id
        AND json_extract(accepted.receipt_json,'$.admission.bindingGeneration')=session.binding_generation
        AND json_extract(accepted.receipt_json,'$.admission.provider')='codex'
        AND ${astraModelSqlPredicate("json_extract(accepted.receipt_json,'$.admission.model')")}
        AND (json_extract(accepted.receipt_json,'$.admission.reasoningEffort')='xhigh'
          OR json_type(accepted.receipt_json,'$.admission.reasoningEffort') IS NULL
            AND EXISTS (SELECT 1 FROM session_owner_events effort
              WHERE effort.event_id='prompt-cache-identity:' || turn.id || ':' || turn.dispatch_attempt
                AND effort.turn_id=turn.id AND effort.session_id=session.id AND effort.kind='prompt_cache_identity'
                AND json_extract(effort.payload_json,'$.effort')='xhigh'))
        AND turn.native_run_id IS NOT NULL
        AND ((turn.status='parked' AND turn.dispatch_failure_class='parked_terminal'
              AND turn.agent_text LIKE 'CODEX_INPUT_NOT_ACKNOWLEDGED:%')
          OR (turn.status='done' AND EXISTS (SELECT 1 FROM session_owner_events historical
              WHERE historical.event_id='result:' || turn.id AND historical.turn_id=turn.id
                AND historical.input_id=accepted.id AND historical.session_id=session.id AND historical.kind='result'
                AND json_extract(historical.payload_json,'$.text')=''
                AND json_array_length(json_extract(historical.payload_json,'$.toolsUsed'))=0
                AND json_valid(turn.outbound_text)
                AND json_extract(turn.outbound_text,'$.version')=1
                AND json_extract(turn.outbound_text,'$.result.sessionUUID')=json_extract(historical.payload_json,'$.sessionUUID')
                AND json_extract(turn.outbound_text,'$.result.providerTurnId')=json_extract(historical.payload_json,'$.providerTurnId')
                AND turn.provider_turn_id=json_extract(historical.payload_json,'$.providerTurnId')
                AND json_extract(turn.outbound_text,'$.result.model')=json_extract(historical.payload_json,'$.model')
                AND json_extract(turn.outbound_text,'$.result.text')=''
                AND json_array_length(json_extract(turn.outbound_text,'$.result.toolsUsed'))=0
                AND json(json_extract(turn.outbound_text,'$.result.toolsUsed'))=json(json_extract(historical.payload_json,'$.toolsUsed'))
                AND json_extract(turn.outbound_text,'$.result.durationMs') IS json_extract(historical.payload_json,'$.durationMs'))))
        AND turn.owner_instance_id IS NULL AND turn.stop_requested_at IS NULL
        AND turn.dispatch_attempt>0
        AND ((turn.status='parked' AND turn.provider_admission_intended_at IS NOT NULL
              AND turn.provider_started_at IS NOT NULL AND turn.provider_turn_id IS NOT NULL)
          OR (turn.status='done' AND turn.provider_admission_intended_at IS NOT NULL AND turn.provider_started_at IS NOT NULL
              AND EXISTS (SELECT 1 FROM session_owner_events attempt
              WHERE attempt.turn_id=turn.id AND attempt.session_id=session.id AND attempt.input_id=accepted.id
                AND attempt.kind='attention'
                AND json_extract(attempt.payload_json,'$.dispatchAttempt')=turn.dispatch_attempt)
              AND EXISTS (SELECT 1 FROM session_owner_events identity
                WHERE identity.event_id='prompt-cache-identity:' || turn.id || ':' || turn.dispatch_attempt
                  AND identity.turn_id=turn.id AND identity.session_id=session.id AND identity.kind='prompt_cache_identity'
                  AND json_extract(identity.payload_json,'$.effort')='xhigh')))
        AND turn.provider_input_acknowledged_at IS NULL
        AND ((turn.status='parked' AND turn.outbound_text IS NULL) OR turn.status='done')
        AND session.provider_id='codex' AND session.agent_session_uuid=?
        AND session.binding_generation=? AND session.status IN ('idle','error')
        AND ${astraModelSqlPredicate("json_extract(session.native_metadata_json,'$.model')")}
        AND json_extract(session.native_metadata_json,'$.suspended') IS NOT 1
        AND json_extract(session.native_metadata_json,'$.interactionPolicy') IS NOT 'consultation-only'
        AND NOT EXISTS (SELECT 1 FROM turns active WHERE active.session_id=session.id
          AND active.id<>turn.id AND active.status IN ('queued','running','delivering'))
        AND NOT EXISTS (SELECT 1 FROM turn_steering_messages steering WHERE steering.turn_id=turn.id
          AND steering.status IN ('sent','sending','ambiguous'))
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_deliveries artifact WHERE artifact.turn_id=turn.id)
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_batches batch WHERE batch.turn_id=turn.id AND batch.status<>'collecting')
        AND NOT EXISTS (SELECT 1 FROM provider_recovery_inputs recovery WHERE recovery.source_turn_id=turn.id)
        AND NOT EXISTS (SELECT 1 FROM turns later WHERE later.session_id=turn.session_id AND later.id>turn.id
          AND (later.provider_admission_intended_at IS NOT NULL OR later.provider_started_at IS NOT NULL
            OR later.provider_turn_id IS NOT NULL OR later.provider_input_acknowledged_at IS NOT NULL))
      LIMIT 1`).get(input.requestId,input.turnId,input.sessionId,input.inputId,input.providerThreadId,input.bindingGeneration);
    if(!valid)return false;
    try {
      db.query(`INSERT INTO codex_unacknowledged_recoveries(accepted_input_id,request_id,turn_id,provider_thread_id,
        proof_json,action_id,source_input_id,source_run_id,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(input.inputId,input.requestId,input.turnId,input.providerThreadId,JSON.stringify(input.proof),
          input.actionId,input.sourceInputId,input.sourceRunId,input.nowMs);
    } catch(error) {
      if(String(error).includes('UNIQUE constraint failed'))return false;
      throw error;
    }
    const changed=db.query(`UPDATE turns SET status='queued',owner_instance_id=NULL,agent_text=NULL,outbound_text=NULL,reasoning_effort='xhigh',
      ended_at=NULL,dispatch_failure_class='backoff',dispatch_next_attempt_ms=?,provider_admission_intended_at=NULL,
      provider_started_at=NULL,provider_turn_id=NULL,provider_input_acknowledged_at=NULL,
      status_desired_text=?,status_desired_revision=status_desired_revision+1,
      status_projection_status='not_needed',status_projection_attempts=0,status_projection_error=NULL,
      status_projection_next_attempt_ms=0,status_projection_parked_at=NULL
      WHERE id=? AND status IN ('parked','done') AND owner_instance_id IS NULL`).run(input.nowMs,RETRYING_PROVIDER_TURN_STATUS_TEXT,input.turnId);
    if(changed.changes!==1)throw new Error('Codex recovery reservation lost its exact failed turn.');
    db.query(`UPDATE sessions SET status='idle' WHERE id=? AND status IN ('idle','error')`).run(input.sessionId);
    turnFactChanged(input.turnId,'queued');
    return true;
  })();
}

export function requeueOrphanedPreAdmissionTurn(
  turnId: number,
  ownerInstanceId: string | null,
  nextAttemptMs = 0,
): boolean {
  return db.transaction(() => {
    const turn = db.query(`
      SELECT session_id, projection_mode, progress_stream_state, progress_stream_ts FROM turns
      WHERE id=? AND status='running' AND owner_instance_id IS ?
        AND turn_kind IN ('slack_user', 'comparison', 'machine_alert', 'native')
        AND stop_requested_at IS NULL
        AND provider_admission_intended_at IS NULL
        AND provider_started_at IS NULL AND provider_turn_id IS NULL
        AND provider_input_acknowledged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM turn_steering_messages
          WHERE turn_id=turns.id AND status IN ('sent', 'sending', 'ambiguous'))
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_deliveries WHERE turn_id=turns.id)
        AND NOT EXISTS (
          SELECT 1 FROM turn_artifact_batches
          WHERE turn_id=turns.id AND status<>'collecting'
        )
    `).get(turnId, ownerInstanceId) as {
      session_id: number;
      projection_mode: string;
      progress_stream_state: string;
      progress_stream_ts: string | null;
    } | null;
    if (!turn || turnHasAmbiguousAgentProgressStart(turnId)) return false;
    const changed = db.query(`
      UPDATE turns
      SET status='queued', owner_instance_id=NULL, ended_at=NULL,
          dispatch_failure_class=CASE WHEN saved_kind='banked' THEN NULL ELSE 'backoff' END,
          dispatch_next_attempt_ms=CASE WHEN saved_kind='banked' THEN ? ELSE ? END,
          saved_account=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_account END,
          saved_window=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_window END,
          saved_boundary_ms=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_boundary_ms END,
          saved_ceiling_percent=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_ceiling_percent END,
          saved_ceiling_window_json=CASE WHEN saved_kind='banked' THEN NULL ELSE saved_ceiling_window_json END,
          status_desired_text=CASE WHEN saved_kind='banked' THEN NULL ELSE ? END,
          status_desired_revision=status_desired_revision+1,
          status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
          status_projection_error=NULL, status_projection_next_attempt_ms=0,
          status_projection_parked_at=NULL
      WHERE id=? AND status='running' AND owner_instance_id IS ?
        AND stop_requested_at IS NULL AND provider_admission_intended_at IS NULL
    `).run(Date.now()+3*60_000, nextAttemptMs, RETRYING_PROVIDER_TURN_STATUS_TEXT, turnId, ownerInstanceId);
    if (changed.changes !== 1) return false;
    if (turn.projection_mode === "agent" && turn.progress_stream_state === "starting" && !turn.progress_stream_ts) {
      db.query("DELETE FROM agent_progress_messages WHERE turn_id=? AND creation_state='pending'").run(turnId);
      db.query(`UPDATE turns SET progress_stream_state='not_started', progress_activity_id=NULL,
                progress_stream_error=NULL, progress_terminal_requested=0 WHERE id=?`).run(turnId);
    }
    db.query(`UPDATE sessions
              SET status=CASE WHEN status='archived' THEN status ELSE 'idle' END
              WHERE id=?`).run(turn.session_id);
    return true;
  })();
}

/** A withdrawn runner launch is proof of no provider admission even though intent was recorded. */
export function requeueWithdrawnRunnerTurn(turnId: number, ownerInstanceId: string, dispatchAttempt: number): string | null {
  return db.transaction(() => {
    const row = db.query(`SELECT turn.session_id, turn.projection_mode, turn.progress_stream_state,
        turn.progress_stream_ts, execution.execution_id
      FROM turns turn JOIN executions execution ON execution.turn_id=turn.id
        AND execution.dispatch_attempt=turn.dispatch_attempt
      JOIN runner_jobs job ON job.job_id='turn:'||execution.execution_id
      WHERE turn.id=? AND turn.status='running' AND turn.owner_instance_id=?
        AND turn.dispatch_attempt=? AND turn.stop_requested_at IS NULL
        AND turn.provider_started_at IS NULL AND turn.provider_turn_id IS NULL
        AND turn.provider_input_acknowledged_at IS NULL
        AND execution.supervisor='runner' AND execution.state='intended'
        AND execution.coordinator_instance_id=?
        AND job.kind='turn' AND job.state='finished'
        AND json_extract(job.result_json,'$.withdrawn')=?
        AND NOT EXISTS (SELECT 1 FROM runner_attempts WHERE job_id=job.job_id)
        AND NOT EXISTS (SELECT 1 FROM turn_steering_messages
          WHERE turn_id=turn.id AND status IN ('sent','sending','ambiguous'))
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_deliveries WHERE turn_id=turn.id)
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_batches
          WHERE turn_id=turn.id AND status<>'collecting')`)
      .get(turnId,ownerInstanceId,dispatchAttempt,ownerInstanceId,OWNER_DRAIN_WITHDRAWAL_REASON) as {session_id:number;projection_mode:string;
        progress_stream_state:string;progress_stream_ts:string|null;execution_id:string}|null;
    if(!row||turnHasAmbiguousAgentProgressStart(turnId))return null;
    const changed=db.query(`UPDATE turns SET status='queued',owner_instance_id=NULL,
      provider_admission_intended_at=NULL,dispatch_failure_class=NULL,dispatch_next_attempt_ms=0,
      agent_text=NULL,ended_at=NULL,status_projection_status='not_needed',
      status_projection_error=NULL,status_projection_attempts=0,status_projection_next_attempt_ms=0
      WHERE id=? AND status='running' AND owner_instance_id=? AND dispatch_attempt=?`)
      .run(turnId,ownerInstanceId,dispatchAttempt).changes;
    if(changed!==1)return null;
    db.query("UPDATE executions SET state='lost',detail='runner job withdrawn before claim',updated_at_ms=? WHERE execution_id=?")
      .run(Date.now(),row.execution_id);
    if(row.projection_mode==='agent'&&row.progress_stream_state==='starting'&&!row.progress_stream_ts){
      db.query("DELETE FROM agent_progress_messages WHERE turn_id=? AND creation_state='pending'").run(turnId);
      db.query(`UPDATE turns SET progress_stream_state='not_started',progress_activity_id=NULL,
        progress_stream_error=NULL,progress_terminal_requested=0 WHERE id=?`).run(turnId);
    }
    db.query("UPDATE sessions SET status=CASE WHEN status='archived' THEN status ELSE 'idle' END WHERE id=?")
      .run(row.session_id);
    turnFactChanged(turnId,'queued');
    return row.execution_id;
  })();
}

export function parkRunningTurnAfterProviderFailure(input: {
  turnId: number;
  ownerInstanceId: string;
  dispatchAttempt: number;
  failureClass: "parked_access" | "parked_terminal" | "parked_ambiguous";
  error: string;
  statusText?: string;
}): boolean {
  return db.transaction(() => {
    const boundary = getRunningTurnDispatchBoundary(
      input.turnId,
      input.ownerInstanceId,
      input.dispatchAttempt,
    );
    if (!boundary
      || boundary.durableArtifactActivity
      || (input.failureClass !== "parked_ambiguous" && boundary.unsafeSteering)) return false;
    const turn = db.query(`
      SELECT session_id FROM turns
      WHERE id=? AND status='running' AND owner_instance_id=? AND dispatch_attempt=?
        AND NOT EXISTS (SELECT 1 FROM turn_artifact_deliveries WHERE turn_id=turns.id)
        AND NOT EXISTS (
          SELECT 1 FROM turn_artifact_batches
          WHERE turn_id=turns.id AND status<>'collecting'
        )
    `).get(input.turnId, input.ownerInstanceId, input.dispatchAttempt) as { session_id: number } | null;
    if (!turn) return false;
    const changed = db.query(`
      UPDATE turns
      SET status='parked', owner_instance_id=NULL, agent_text=?, ended_at=CURRENT_TIMESTAMP,
          dispatch_failure_class=?, dispatch_next_attempt_ms=NULL,
          status_desired_text=?, status_desired_revision=status_desired_revision+1,
          status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
          status_projection_error=NULL, status_projection_next_attempt_ms=0,
          status_projection_parked_at=NULL
      WHERE id=? AND status='running' AND owner_instance_id=? AND dispatch_attempt=?
    `).run(
      input.error,
      input.failureClass,
      input.statusText || parkedProviderTurnStatusText(input.turnId),
      input.turnId,
      input.ownerInstanceId,
      input.dispatchAttempt,
    );
    if (changed.changes !== 1) return false;
    queueTurnReactionCleanup(input.turnId);
    db.query(`UPDATE sessions
              SET status=CASE WHEN status='archived' THEN status ELSE 'idle' END
              WHERE id=?`).run(turn.session_id);
    turnFactChanged(input.turnId,'terminal');
    return true;
  })();
}

/** The exact single acknowledged attempt eligible for observation after native following is exhausted. */
export function exhaustedCodexTerminalCandidate(turnId:number,followLimit:number) {
  const row=db.query(`SELECT turn.id AS turnId,turn.session_id AS sessionId,turn.native_run_id AS runId,
      accepted.id AS inputId,accepted.request_id AS requestId,turn.provider_turn_id AS providerTurnId,
      accepted.receipt_json AS receiptJson,session.agent_session_uuid AS threadId,session.binding_generation AS bindingGeneration,
      json_type(session.native_metadata_json,'$.providerRunner') AS runnerPinType,json_extract(session.native_metadata_json,'$.providerRunner') AS runnerPin,
      execution.execution_id AS executionId,execution.adoptions,turn.dispatch_attempt AS dispatchAttempt
    FROM turns turn JOIN sessions session ON session.id=turn.session_id
    JOIN session_inputs accepted ON accepted.id=turn.accepted_input_id AND accepted.turn_id=turn.id AND accepted.session_id=session.id
    JOIN executions execution ON execution.turn_id=turn.id AND execution.session_id=session.id AND execution.dispatch_attempt=turn.dispatch_attempt
    WHERE turn.id=? AND turn.turn_kind='native' AND turn.status='parked' AND turn.dispatch_failure_class='parked_ambiguous'
      AND turn.owner_instance_id IS NULL AND turn.stop_requested_at IS NULL AND turn.dispatch_attempt=1
      AND turn.native_run_id IS NOT NULL AND turn.provider_turn_id IS NOT NULL AND turn.provider_input_acknowledged_at IS NOT NULL
      AND turn.provider_admission_intended_at IS NOT NULL AND turn.provider_started_at IS NOT NULL AND turn.outbound_text IS NULL
      AND session.provider_id='codex' AND session.agent_session_uuid IS NOT NULL AND session.status IN ('idle','error')
      AND json_extract(session.native_metadata_json,'$.outside') IS NOT 1
      AND json_extract(session.native_metadata_json,'$.suspended') IS NOT 1
      AND json_extract(session.native_metadata_json,'$.interactionPolicy') IS NOT 'consultation-only'
      AND accepted.steering_id IS NULL AND accepted.request_id IS NOT NULL
      AND json_extract(accepted.receipt_json,'$.admission.provider')='codex'
      AND json_extract(accepted.receipt_json,'$.admission.inputId')=accepted.id
      AND json_extract(accepted.receipt_json,'$.admission.runId')=turn.native_run_id
      AND json_extract(accepted.receipt_json,'$.admission.bindingGeneration')=session.binding_generation
      AND EXISTS (SELECT 1 FROM session_owner_events attempt WHERE attempt.event_id='provider-turn-attempt:'||turn.id||':'||turn.dispatch_attempt
        AND attempt.turn_id=turn.id AND attempt.session_id=session.id
        AND attempt.input_id=accepted.id AND attempt.kind='provider_turn_attempt'
        AND json_extract(attempt.payload_json,'$.provider')='codex'
        AND json_extract(attempt.payload_json,'$.dispatchAttempt')=turn.dispatch_attempt
        AND json_extract(attempt.payload_json,'$.providerTurnId')=turn.provider_turn_id)
      AND NOT EXISTS (SELECT 1 FROM session_owner_events attempt WHERE attempt.turn_id=turn.id AND attempt.kind='provider_turn_attempt'
        AND attempt.event_id<>'provider-turn-attempt:'||turn.id||':'||turn.dispatch_attempt)
      AND execution.provider='codex' AND execution.supervisor='codex-daemon' AND execution.state='released' AND execution.adoptions>=?
      AND NOT EXISTS (SELECT 1 FROM executions other WHERE other.turn_id=turn.id AND other.execution_id<>execution.execution_id)
      AND NOT EXISTS (SELECT 1 FROM executions active WHERE active.session_id=session.id AND active.state IN ('intended','live','exited'))
      AND NOT EXISTS (SELECT 1 FROM turns other WHERE other.session_id=session.id AND other.id<>turn.id AND other.status IN ('running','delivering'))
      AND NOT EXISTS (SELECT 1 FROM turns later WHERE later.session_id=session.id AND later.id>turn.id
        AND (later.provider_admission_intended_at IS NOT NULL OR later.provider_started_at IS NOT NULL
          OR later.provider_turn_id IS NOT NULL OR later.provider_input_acknowledged_at IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM turn_steering_messages steering WHERE steering.turn_id=turn.id)
      AND NOT EXISTS (SELECT 1 FROM session_owner_events event WHERE event.turn_id=turn.id
        AND (event.kind='result' OR (event.kind='message' AND json_extract(event.payload_json,'$.message.role') IS NOT 'user')))
      AND NOT EXISTS (SELECT 1 FROM session_inputs effect WHERE effect.source_input_id=accepted.id)
      AND NOT EXISTS (SELECT 1 FROM turn_artifact_deliveries artifact WHERE artifact.turn_id=turn.id)
      AND NOT EXISTS (SELECT 1 FROM codex_custody_successors custody WHERE custody.canonical_input_id=accepted.id OR custody.placement_input_id=accepted.id)
      AND NOT EXISTS (SELECT 1 FROM provider_recovery_inputs recovery WHERE recovery.source_turn_id=turn.id)
      AND NOT EXISTS (SELECT 1 FROM session_handoffs handoff WHERE handoff.predecessor_session_id=session.id AND handoff.state IN ('proposed','accepted'))
      AND (EXISTS (SELECT 1 FROM session_peer_deliveries request WHERE request.request_id=accepted.request_id
        AND request.target_input_id=accepted.id AND request.target_session_id=session.id AND request.closed_at_ms IS NULL AND request.requested_effect='work'
        AND NOT EXISTS (SELECT 1 FROM session_peer_replies reply WHERE reply.request_id=request.request_id AND reply.kind='final'))
        OR EXISTS (SELECT 1 FROM session_communication_requests request WHERE request.request_id=accepted.request_id
          AND request.target_input_id=accepted.id AND request.target_session_id=session.id AND request.outcome IS NULL
          AND json_extract(request.payload_json,'$.requestedEffect')='work')
        OR EXISTS (SELECT 1 FROM session_external_requests request WHERE request.request_id=accepted.request_id
          AND request.target_input_id=accepted.id AND request.target_session_id=session.id AND request.outcome IS NULL
          AND request.agent_name='signin-renewal' AND request.requested_effect='work'
          AND NOT EXISTS (SELECT 1 FROM session_external_replies reply WHERE reply.request_id=request.request_id)))`)
    .get(turnId,followLimit) as {turnId:number;sessionId:number;runId:string;inputId:string;requestId:string;providerTurnId:string;
      threadId:string;bindingGeneration:number;executionId:string;adoptions:number;dispatchAttempt:number;receiptJson:string;
      runnerPinType:string|null;runnerPin:string|null}|null;
  if(!row)return null;
  const external=db.query(`SELECT request.agent_name,request.action_id,request.target_session_id,request.target_input_id,
      request.requested_effect,request.text,request.payload_hash,request.outcome,request.status,
      accepted.scope,accepted.action_id AS input_action,accepted.origin,accepted.kind,accepted.source_input_id,accepted.source_run_id,accepted.payload_json
    FROM session_external_requests request JOIN session_inputs accepted ON accepted.id=request.target_input_id
    WHERE request.request_id=?`).get(row.requestId) as {agent_name:string;action_id:string;target_session_id:number;target_input_id:string;
      requested_effect:string;text:string;payload_hash:string;outcome:string|null;status:string;scope:string;input_action:string;origin:string;kind:string;
      source_input_id:string|null;source_run_id:string|null;payload_json:string}|null;
  let localRenewal:{actionId:string;noticeKey:string;noticeInputId:string;payloadHash:string}|null=null;
  if(external){
    // Use the same retained owner notice/action identity as the browser guard, and the pinned
    // worker binding itself. A merely similarly named outside request cannot clear renewal custody.
    if(process.platform!=='darwin'||sessionAddress({id:row.sessionId,binding_generation:row.bindingGeneration})!==SIGNIN_WORKER.address
      ||external.agent_name!=='signin-renewal'||external.outcome!==null||external.status==='settled'||external.requested_effect!=='work'
      ||external.target_session_id!==row.sessionId||external.target_input_id!==row.inputId||row.inputId!==`request:${row.requestId}`
      ||external.scope!=='external:signin-renewal'||external.origin!=='agent'||external.kind!=='input'
      ||external.input_action!==external.action_id||external.source_input_id!==null||external.source_run_id!==null
      ||external.payload_hash!==createHash('sha256').update(JSON.stringify([SIGNIN_WORKER.address,external.text,'work'])).digest('hex')
      ||db.query('SELECT 1 FROM session_external_replies WHERE request_id=?').get(row.requestId))return null;
    const payload=JSON.parse(external.payload_json);
    if(payload.requestedEffect!=='work'||typeof payload.text!=='string'||!payload.text.endsWith(`\n\n${external.text}`))return null;
    const notices=(db.query(`SELECT notice.key,notice.kind,notice.delivered_input_id FROM repair_notices notice
      JOIN session_inputs delivered ON delivered.id=notice.delivered_input_id
      WHERE notice.kind IN ('claude_signin_expired','codex_signin_expired')
        AND delivered.scope='service:repair-notice' AND delivered.origin='service' AND delivered.kind='input'`).all() as {key:string;kind:string;delivered_input_id:string}[])
      .filter(notice=>signInWorkerActionId(notice.key)===external.action_id
        &&notice.key.startsWith(notice.kind==='claude_signin_expired'?'claude-signin:':'codex-signin:'));
    if(notices.length!==1)return null;
    localRenewal={actionId:external.action_id,noticeKey:notices[0]!.key,noticeInputId:notices[0]!.delivered_input_id,payloadHash:external.payload_hash};
  }
  const batch=getTurnArtifactBatch(turnId);
  if(batch&&(!['collecting','abandoned'].includes(batch.status)||!artifactReservationIsEmpty(batch.directory_path)))return null;
  return {...row,localRenewal};
}

/** Retire the parked execution, and only for the exact local owner renewal, release its request hold. */
export function settleExhaustedCodexTerminal(input:NonNullable<ReturnType<typeof exhaustedCodexTerminalCandidate>>,followLimit:number,recordProof:()=>void):boolean {
  return db.transaction(()=>{
    const current=exhaustedCodexTerminalCandidate(input.turnId,followLimit);
    if(!current||JSON.stringify(current)!==JSON.stringify(input))return false;
    const reason='Codex history confirms this exact acknowledged turn was interrupted before any assistant or tool output.'
      +(input.localRenewal?' Concierge reconciled the interrupted renewal before any browser effect.':' The work request remains open for its explicit disposition.');
    const changed=db.query(`UPDATE turns SET status='interrupted',dispatch_failure_class=NULL,agent_text=?,delivery_status='not_available',
      delivery_error=?,ended_at=COALESCE(ended_at,CURRENT_TIMESTAMP) WHERE id=? AND status='parked' AND dispatch_failure_class='parked_ambiguous'`)
      .run(reason,reason,input.turnId).changes===1;
    if(!changed)return false;
    recordProof();
    if(!db.query(`SELECT 1 FROM session_owner_events WHERE event_id=? AND kind='codex_terminal_reconciliation'
      AND turn_id=? AND input_id=? AND session_id=?`).get(`codex-terminal-reconciliation:${input.turnId}:${input.dispatchAttempt}`,
        input.turnId,input.inputId,input.sessionId))throw new Error('Terminal reconciliation must retain its exact owner proof.');
    if(input.localRenewal){
      const disposition={actor:'owner',disposition:'interrupted_before_effect',reason,settledAtMs:Date.now(),requestId:input.requestId,
        targetInputId:input.inputId,runId:input.runId,turnId:input.turnId,providerTurnId:input.providerTurnId,
        actionId:input.localRenewal.actionId,noticeKey:input.localRenewal.noticeKey,noticeInputId:input.localRenewal.noticeInputId,
        proofEventId:`codex-terminal-reconciliation:${input.turnId}:${input.dispatchAttempt}`};
      const settled=db.query(`UPDATE session_external_requests SET status='settled',outcome='interrupted_before_effect',result_json=?
        WHERE request_id=? AND agent_name='signin-renewal' AND action_id=? AND target_input_id=? AND target_session_id=?
          AND outcome IS NULL AND NOT EXISTS (SELECT 1 FROM session_external_replies WHERE request_id=?)`).run(
          JSON.stringify(disposition),input.requestId,input.localRenewal.actionId,input.inputId,input.sessionId,input.requestId).changes;
      if(settled!==1)throw new Error('The exact local renewal request changed before owner disposition.');
    }
    if(getTurnArtifactBatch(input.turnId)?.status==='collecting')abandonTurnArtifactBatch(input.turnId,reason);
    queueTurnReactionCleanup(input.turnId);
    turnFactChanged(input.turnId,'terminal');
    return true;
  }).immediate();
}

/** An abandoned old run is terminal only after its host has recorded the provider's exit. */
export function settleSupersededParkedTurn(turnId: number): boolean {
  return db.transaction(() => {
    const changed = db.query(`UPDATE turns SET status='interrupted',
      agent_text='An earlier agent was stopped after a later turn entered this conversation.',
      dispatch_failure_class=NULL, delivery_status='not_available',
      delivery_error='The earlier agent was stopped after a later turn entered this conversation.'
      WHERE id=? AND status='parked' AND dispatch_failure_class='parked_ambiguous'
        AND EXISTS (SELECT 1 FROM turns later WHERE later.session_id=turns.session_id AND later.id>turns.id
          AND (later.provider_admission_intended_at IS NOT NULL OR later.provider_started_at IS NOT NULL
            OR later.provider_input_acknowledged_at IS NOT NULL))`)
      .run(turnId).changes === 1;
    if (changed) turnFactChanged(turnId,'terminal');
    return changed;
  })();
}

/**
 * Turns parked because Claude ended before acknowledging their input never reached Claude, so
 * failing them replays nothing; it lets their requests settle failed with this reason and return
 * to their requester for a new owner. From 2026-11-13 to 11-16 Concierge's launcher refused every
 * resume of a Claude conversation older than Claude's owner header, and 29 such turns in 9
 * sessions sat parked with their requests counted as live. New refusals fail at once
 * (claude-launch-refusal.ts); this releases the ones parked before that release, bounded to parks
 * that ended before 2026-11-17 so a later unmarked Claude end keeps its ambiguous park. Idempotent.
 */
export const CLAUDE_UNACKNOWLEDGED_PARK_TEXT = "Claude Code ended before acknowledging the initial user message.";
export function failUnacknowledgedClaudeParkedTurns(): number[] {
  return db.transaction(() => {
    const rows = db.query(`SELECT turn.id FROM turns turn JOIN sessions session ON session.id=turn.session_id
      WHERE turn.status='parked' AND turn.dispatch_failure_class='parked_ambiguous' AND session.provider_id='claude-code'
        AND turn.agent_text IN (?1,'Error: '||?1) AND turn.provider_input_acknowledged_at IS NULL AND turn.ended_at<'2026-11-17'`)
      // The turn runner parks with String(error), so the stored text carries "Error: " in front.
      .all(CLAUDE_UNACKNOWLEDGED_PARK_TEXT) as { id: number }[];
    const failed: number[] = [];
    for (const row of rows) {
      if (db.query(`UPDATE turns SET status='error', dispatch_failure_class=NULL,
          agent_text='Claude could not start this turn: it ended before acknowledging its input, so nothing was sent. Its work needs a new attempt.',
          ended_at=COALESCE(ended_at,CURRENT_TIMESTAMP) WHERE id=? AND status='parked'`).run(row.id).changes !== 1) continue;
      turnFactChanged(row.id, 'terminal');
      failed.push(row.id);
    }
    return failed;
  })();
}

export type ResumeParkedTurnResult = "resumed" | "already_queued" | "not_parked" | "unsafe";

export function resumeParkedSessionTurn(turnId: number): ResumeParkedTurnResult {
  return db.transaction(() => {
    if(db.query('SELECT 1 FROM codex_custody_successors WHERE placement_turn_id=? AND attempt_spent_at IS NOT NULL').get(turnId))return 'unsafe';
    const turn = db.query(`
      SELECT turn.status, turn.turn_kind, turn.dispatch_failure_class, turn.projection_mode,
             session.status AS session_status,
             EXISTS(SELECT 1 FROM turn_artifact_deliveries WHERE turn_id=turn.id) AS has_artifacts,
             batch.status AS artifact_batch_status,
             batch.directory_path AS artifact_directory_path,
             EXISTS(
               SELECT 1 FROM turn_steering_messages
               WHERE turn_id=turn.id AND status IN ('sent', 'sending', 'ambiguous')
             ) AS unsafe_steering
      FROM turns turn JOIN sessions session ON session.id=turn.session_id
      LEFT JOIN turn_artifact_batches batch ON batch.turn_id=turn.id
      WHERE turn.id=?
    `).get(turnId) as any;
    if (!turn) return "not_parked";
    if (turn.status === "queued") return "already_queued";
    if (turn.status !== "parked") return "not_parked";
    if (!["slack_user", "comparison"].includes(turn.turn_kind)
      || turn.session_status === "archived"
      || Number(turn.has_artifacts) !== 0
      || Number(turn.unsafe_steering) !== 0
      || turn.dispatch_failure_class === "parked_ambiguous"
      || (turn.artifact_batch_status && turn.artifact_batch_status !== "collecting")
      || (turn.artifact_directory_path
        && !artifactReservationIsEmpty(turn.artifact_directory_path))) return "unsafe";
    // Mirror admission: only a legacy turn carries a queued-status projection.
    // An agent-mode turn's visible resting state is its Agent session status, so
    // resuming it must not leave a legacy status projection stuck pending — the
    // agent surface, not the legacy status worker, settles it.
    const changed = turn.projection_mode === "legacy"
      ? db.query(`
          UPDATE turns
          SET status='queued', ended_at=NULL, dispatch_next_attempt_ms=0,
              provider_admission_intended_at=NULL, provider_started_at=NULL, provider_turn_id=NULL,
              status_desired_text=?, status_desired_revision=status_desired_revision+1,
              status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
              status_projection_error=NULL, status_projection_next_attempt_ms=0,
              status_projection_parked_at=NULL
          WHERE id=? AND status='parked'
        `).run(QUEUED_TURN_STATUS_TEXT, turnId)
      : db.query(`
          UPDATE turns
          SET status='queued', ended_at=NULL, dispatch_next_attempt_ms=0,
              provider_admission_intended_at=NULL, provider_started_at=NULL, provider_turn_id=NULL,
              status_projection_status=CASE
                WHEN status_projection_status IN ('pending', 'sending') THEN 'not_needed'
                ELSE status_projection_status END,
              status_projection_attempts=0, status_projection_error=NULL,
              status_projection_next_attempt_ms=NULL
          WHERE id=? AND status='parked'
        `).run(turnId);
    if (changed.changes !== 1) return "not_parked";
    db.query("DELETE FROM turn_reaction_cleanups WHERE turn_id=?").run(turnId);
    return "resumed";
  })();
}

// A queued successor is the user's durable signal to continue the session, so a
// safely-resumable parked head turn may retry at a recovery boundary (new input,
// startup, or a completed auth refresh) instead of blocking the FIFO until an
// operator resumes it by hand. Each boundary grants at most one resume; a turn
// that parks again waits for the next boundary, so a broken provider cannot be
// hammered in a loop. Ambiguous or otherwise unsafe parks stay parked.
export function resumeBlockedParkedHeadTurns(sessionId: number | null = null): number[] {
  const parkedHeads = db.query(`
    SELECT parked.id AS turn_id
    FROM turns parked
    JOIN sessions session ON session.id=parked.session_id
    WHERE parked.status='parked'
      AND session.status <> 'archived'
      AND (?1 IS NULL OR parked.session_id=?1)
      AND NOT EXISTS (
        SELECT 1 FROM turns blocking
        WHERE blocking.session_id=parked.session_id AND blocking.id<parked.id
          AND blocking.status IN ('queued', 'parked', 'running', 'delivering')
      )
      AND EXISTS (
        SELECT 1 FROM turns successor
        WHERE successor.session_id=parked.session_id AND successor.id>parked.id
          AND successor.status='queued'
      )
    ORDER BY parked.id
  `).all(sessionId) as { turn_id: number }[];
  const resumedTurnIds: number[] = [];
  for (const head of parkedHeads) {
    if (resumeParkedSessionTurn(head.turn_id) === "resumed") resumedTurnIds.push(head.turn_id);
  }
  return resumedTurnIds;
}

function sessionForSlackMessage(
  chanId: string,
  messageTs: string,
  includeUnacceptedSteering: boolean,
): SessionRow | null {
  return db.query(`
    SELECT s.*
    FROM sessions s
    JOIN turns t ON t.session_id = s.id
    LEFT JOIN turn_delivery_chunks chunk ON chunk.turn_id = t.id
    LEFT JOIN agent_progress_messages progress ON progress.turn_id = t.id
    LEFT JOIN turn_steering_messages steering ON steering.turn_id = t.id
    WHERE s.slack_channel_id = ?
      AND (
        t.slack_user_msg_ts = ?
        OR t.slack_bot_msg_ts = ?
        OR chunk.slack_ts = ?
        OR chunk.replace_message_ts = ?
        OR progress.message_ts = ?
        OR EXISTS (
          SELECT 1
          FROM slack_thread_statuses status
          WHERE status.slack_channel_id=s.slack_channel_id
            AND status.slack_status_msg_ts=?
            AND status.summary_through_turn_id=t.id
        )
        OR (steering.slack_user_msg_ts = ? AND (? = 1 OR steering.status = 'sent'))
      )
    ORDER BY t.id DESC
    LIMIT 1
  `).get(
    chanId,
    messageTs,
    messageTs,
    messageTs,
    messageTs,
    messageTs,
    messageTs,
    messageTs,
    includeUnacceptedSteering ? 1 : 0,
  ) as SessionRow | null;
}

export function getSessionForSlackMessage(chanId: string, messageTs: string): SessionRow | null {
  return sessionForSlackMessage(chanId, messageTs, false);
}

export function getSteeringMessageForSlackMessage(
  chanId: string,
  messageTs: string,
): TurnSteeringMessageRow | null {
  return db.query(`
    SELECT steering.*
    FROM turn_steering_messages steering
    JOIN turns t ON t.id=steering.turn_id
    JOIN sessions s ON s.id=t.session_id
    WHERE s.slack_channel_id=? AND steering.slack_user_msg_ts=?
    ORDER BY steering.id DESC
    LIMIT 1
  `).get(chanId, messageTs) as TurnSteeringMessageRow | null;
}

export function resolveComparisonSourceSession(
  chanId: string,
  messageTs: string,
): SessionRow | null {
  return sessionForSlackMessage(chanId, messageTs, true);
}

export function claimComparisonRequest(input: {
  requestId: string;
  channelId: string;
  requestedBy: string;
  sourceSessionId: number;
  sourceMessageTs: string;
  targetProvider: ProviderId;
  targetModel: string | null;
}): { claimed: boolean; row: ComparisonRequestRow } {
  return db.transaction(() => {
    const result = db.query(`
      INSERT INTO comparison_requests (
        request_id, slack_channel_id, requested_by, source_session_id,
        source_message_ts, target_provider, target_model
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO NOTHING
    `).run(
      input.requestId,
      input.channelId,
      input.requestedBy,
      input.sourceSessionId,
      input.sourceMessageTs,
      input.targetProvider,
      input.targetModel,
    );
    const row = db.query("SELECT * FROM comparison_requests WHERE request_id=?")
      .get(input.requestId) as ComparisonRequestRow;
    return { claimed: result.changes === 1, row };
  })();
}

export function attachComparisonThread(requestId: string, threadTs: string) {
  db.query(`UPDATE comparison_requests
            SET comparison_thread_ts=?, status='running', updated_at=CURRENT_TIMESTAMP
            WHERE request_id=?`).run(threadTs, requestId);
}

export function getComparisonRequestForRoot(channel: string, threadTs: string): ComparisonRequestRow | null {
  return db.query(`
    SELECT * FROM comparison_requests
    WHERE slack_channel_id=? AND comparison_thread_ts=?
    LIMIT 1
  `).get(channel, threadTs) as ComparisonRequestRow | null;
}

export function attachComparisonTurn(requestId: string, turnId: number) {
  requireComparisonTurnAttachment(requestId, turnId);
}

function requireComparisonTurnAttachment(requestId: string, turnId: number) {
  const attached = db.query(`UPDATE comparison_requests
    SET turn_id=?, status='running', error=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status IN ('claimed', 'running')
      AND (turn_id IS NULL OR turn_id=?)
  `).run(turnId, requestId, turnId);
  if (attached.changes !== 1) {
    throw new Error(`Comparison request ${requestId} could not be durably attached to turn ${turnId}.`);
  }
}

export function finishComparisonRequest(requestId: string, status: "done" | "error", error: string | null = null) {
  db.query(`UPDATE comparison_requests
            SET status=?, error=?, updated_at=CURRENT_TIMESTAMP
            WHERE request_id=?`).run(status, error, requestId);
}

export function finishComparisonFromTurnOutcome(
  requestId: string,
  outcome: { status: string; error?: string },
): { status: "done" | "pending" } | { status: "error"; error: string } {
  if (outcome.status === "delivered") {
    finishComparisonRequest(requestId, "done");
    return { status: "done" };
  }
  if (["queued", "retry_queued", "provider_parked"].includes(outcome.status)) {
    return { status: "pending" };
  }
  const detail = outcome.error ? `: ${outcome.error}` : "";
  const error = `Comparison turn ended with ${outcome.status}${detail}`;
  finishComparisonRequest(requestId, "error", error);
  return { status: "error", error };
}

export function getComparisonSourceFailureForTurn(turnId: number): ComparisonSourceFailureRow | null {
  return db.query(`
    SELECT request.request_id, request.slack_channel_id, request.requested_by,
           COALESCE(source.slack_reply_thread_ts, source.slack_user_msg_ts) AS source_thread_ts,
           request.comparison_thread_ts,
           COALESCE(
             NULLIF(comparison.agent_text, ''),
             NULLIF(comparison.delivery_error, ''),
             NULLIF(request.error, ''),
             'Comparison turn ended with ' || comparison.status
           ) AS error
    FROM comparison_requests request
    JOIN turns comparison ON comparison.id=request.turn_id
    JOIN turns source ON source.session_id=request.source_session_id
    LEFT JOIN turn_delivery_chunks chunk ON chunk.turn_id=source.id
    LEFT JOIN agent_progress_messages progress ON progress.turn_id=source.id
    LEFT JOIN turn_steering_messages steering ON steering.turn_id=source.id
    WHERE request.turn_id=?
      AND (
        source.slack_user_msg_ts=request.source_message_ts
        OR source.slack_bot_msg_ts=request.source_message_ts
        OR chunk.slack_ts=request.source_message_ts
        OR chunk.replace_message_ts=request.source_message_ts
        OR progress.message_ts=request.source_message_ts
        OR steering.slack_user_msg_ts=request.source_message_ts
        OR EXISTS (
          SELECT 1
          FROM slack_thread_statuses status
          WHERE status.slack_channel_id=request.slack_channel_id
            AND status.slack_status_msg_ts=request.source_message_ts
            AND status.summary_through_turn_id=source.id
        )
      )
    ORDER BY source.id DESC
    LIMIT 1
  `).get(turnId) as ComparisonSourceFailureRow | null;
}

export function reconcileComparisonRequests(): { done: number; error: number; pending: number } {
  return db.transaction(() => {
    const requests = db.query(`
      SELECT request_id, turn_id
      FROM comparison_requests
      WHERE status IN ('claimed', 'running')
      ORDER BY created_at, request_id
    `).all() as Array<{ request_id: string; turn_id: number | null }>;
    let done = 0;
    let error = 0;
    let pending = 0;

    for (const request of requests) {
      if (request.turn_id == null) {
        finishComparisonRequest(
          request.request_id,
          "error",
          "Concierge restarted before the comparison provider turn was created.",
        );
        error += 1;
        continue;
      }
      const turn = db.query("SELECT status, delivery_status FROM turns WHERE id=?")
        .get(request.turn_id) as { status: string; delivery_status: string } | null;
      if (!turn) {
        finishComparisonRequest(request.request_id, "error", "The comparison provider turn no longer exists.");
        error += 1;
      } else if (turn.status === "done" && turn.delivery_status === "delivered") {
        finishComparisonRequest(request.request_id, "done");
        done += 1;
      } else if (["error", "interrupted", "cancelled", "delivery_parked"].includes(turn.status)) {
        finishComparisonRequest(request.request_id, "error", `Comparison provider turn ended with ${turn.status}.`);
        error += 1;
      } else {
        pending += 1;
      }
    }
    return { done, error, pending };
  })();
}

export function getProviderTurnBoundaryForSlackMessage(
  chanId: string,
  messageTs: string,
): {
  turnId: number;
  providerTurnId: string | null;
  replayText: string | null;
  sourceKind: "user" | "outcome";
} | null {
  const row = db.query(`
    SELECT t.id, t.provider_turn_id, t.replay_text,
           CASE WHEN t.slack_user_msg_ts=? THEN 'user' ELSE 'outcome' END AS source_kind
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    LEFT JOIN turn_delivery_chunks chunk ON chunk.turn_id=t.id
    WHERE s.slack_channel_id=?
      AND (
        t.slack_user_msg_ts=?
        OR t.slack_bot_msg_ts=?
        OR chunk.slack_ts=?
        OR EXISTS (
          SELECT 1
          FROM slack_thread_statuses status
          WHERE status.slack_channel_id=s.slack_channel_id
            AND status.slack_status_msg_ts=?
            AND status.summary_through_turn_id=t.id
        )
      )
    ORDER BY t.id DESC
    LIMIT 1
  `).get(messageTs, chanId, messageTs, messageTs, messageTs, messageTs) as {
    id: number;
    provider_turn_id: string | null;
    replay_text: string | null;
    source_kind: "user" | "outcome";
  } | null;
  return row ? {
    turnId: row.id,
    providerTurnId: row.provider_turn_id,
    replayText: row.replay_text,
    sourceKind: row.source_kind,
  } : null;
}

export function getForkSourceMessagePreview(chanId: string, messageTs: string): string | null {
  const boundary = getProviderTurnBoundaryForSlackMessage(chanId, messageTs);
  if (!boundary) return null;
  const row = db.query(`
    SELECT CASE
      WHEN ?='user' THEN turn.user_text
      ELSE COALESCE(
        (
          SELECT status.thread_tldr
          FROM slack_thread_statuses status
          WHERE status.slack_channel_id=?
            AND status.slack_status_msg_ts=?
            AND status.summary_through_turn_id=turn.id
          LIMIT 1
        ),
        turn.response_tldr,
        turn.agent_text,
        turn.outbound_text
      )
    END AS preview
    FROM turns turn
    WHERE turn.id=?
  `).get(boundary.sourceKind, chanId, messageTs, boundary.turnId) as { preview: string | null } | null;
  return row?.preview || null;
}

export function turnHasAcceptedSteering(turnId: number): boolean {
  return Boolean(db.query(`
    SELECT 1
    FROM turn_steering_messages
    WHERE turn_id=? AND status='sent'
    LIMIT 1
  `).get(turnId));
}

export function claimForkRequest(input: {
  requestId: string;
  channelId: string;
  requestedBy: string;
  sourceSessionId: number;
  sourceMessageTs?: string | null;
  sourceMessageExcerpt?: string | null;
  providerId: ProviderId;
  sourceProviderSessionUUID: string;
  lastProviderTurnId?: string | null;
  cwd: string;
  additionalDirs: string[];
}): { claimed: boolean; row: ForkRequestRow } {
  return db.transaction(() => {
    const result = db.query(`
      INSERT INTO fork_requests (
        request_id, slack_channel_id, requested_by, source_session_id,
        source_message_ts, source_message_excerpt, provider_id, source_provider_session_uuid,
        last_provider_turn_id, cwd, additional_dirs_json,
        provider_request_key, slack_client_msg_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO NOTHING
    `).run(
      input.requestId,
      input.channelId,
      input.requestedBy,
      input.sourceSessionId,
      input.sourceMessageTs || null,
      input.sourceMessageExcerpt || null,
      input.providerId,
      input.sourceProviderSessionUUID,
      input.lastProviderTurnId || null,
      input.cwd,
      JSON.stringify(input.additionalDirs),
      `slack-concierge-fork:${randomUUID()}`,
      randomUUID(),
    );
    const row = getForkRequest(input.requestId);
    if (!row) throw new Error(`Fork request ${input.requestId} was not persisted.`);
    return { claimed: result.changes === 1, row };
  })();
}

export function getForkRequest(requestId: string): ForkRequestRow | null {
  return db.query("SELECT * FROM fork_requests WHERE request_id=?")
    .get(requestId) as ForkRequestRow | null;
}

export function listRecoverableForkRequests(): ForkRequestRow[] {
  return db.query(`
    SELECT request.*, process.pid AS owner_pid, process.boot_id AS owner_boot_id,
           process.process_start_ticks AS owner_process_start_ticks
    FROM fork_requests request
    LEFT JOIN process_instances process ON process.instance_id=request.owner_instance_id
    WHERE request.status IN ('claimed', 'forking', 'forked', 'delivering', 'binding', 'ambiguous')
    ORDER BY request.created_at, request.request_id
  `).all() as ForkRequestRow[];
}

export function beginForkRequest(requestId: string, ownerInstanceId: string): ForkRequestRow | null {
  return db.transaction(() => {
    const result = db.query(`
      UPDATE fork_requests
      SET status='forking', owner_instance_id=?, error=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE request_id=? AND status='claimed'
    `).run(ownerInstanceId, requestId);
    if (result.changes === 0) return null;
    return getForkRequest(requestId);
  })();
}

export function markForkRequestCreated(
  requestId: string,
  ownerInstanceId: string,
  forkedProviderSessionUUID: string,
) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='forked', forked_provider_session_uuid=?, error=NULL,
        owner_instance_id=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='forking' AND owner_instance_id=?
  `).run(forkedProviderSessionUUID, requestId, ownerInstanceId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} lost its provider lease.`);
}

export function markForkRequestRejected(requestId: string, ownerInstanceId: string, error: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='error', error=?, owner_instance_id=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='forking' AND owner_instance_id=?
  `).run(error, requestId, ownerInstanceId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not record provider rejection.`);
}

export function markForkRequestAmbiguous(requestId: string, ownerInstanceId: string, error: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='ambiguous', error=?, owner_instance_id=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='forking' AND owner_instance_id=?
  `).run(error, requestId, ownerInstanceId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not record ambiguity.`);
}

export function recoverForkRequestCreated(requestId: string, forkedProviderSessionUUID: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='forked', forked_provider_session_uuid=?, error=NULL,
        owner_instance_id=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status IN ('forking', 'ambiguous')
  `).run(forkedProviderSessionUUID, requestId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not recover its provider result.`);
}

export function resetForkRequestAfterDeadOwner(requestId: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='claimed', owner_instance_id=NULL,
        error='Previous provider owner ended before fork completion; retrying.',
        updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='forking'
  `).run(requestId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not reset after owner exit.`);
}

export function markForkRequestRecoveryAmbiguous(requestId: string, error: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='ambiguous', owner_instance_id=NULL, error=?, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='forking'
  `).run(error, requestId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not record recovery ambiguity.`);
}

export function claimForkRequestDelivery(requestId: string, ownerInstanceId: string): ForkRequestRow | null {
  return db.transaction(() => {
    const result = db.query(`
      UPDATE fork_requests
      SET status='delivering', owner_instance_id=?, delivery_attempts=delivery_attempts+1,
          error=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE request_id=? AND status='forked'
    `).run(ownerInstanceId, requestId);
    if (result.changes === 0) return null;
    return getForkRequest(requestId);
  })();
}

export function markForkRequestDeliveryRetry(requestId: string, ownerInstanceId: string, error: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='forked', owner_instance_id=NULL, error=?, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='delivering' AND owner_instance_id=?
  `).run(error, requestId, ownerInstanceId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} lost its Slack delivery lease.`);
}

export function parkForkRequestDelivery(requestId: string, ownerInstanceId: string, error: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='parked', owner_instance_id=NULL, error=?, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='delivering' AND owner_instance_id=?
  `).run(error, requestId, ownerInstanceId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not park Slack delivery.`);
}

export function recoverForkRequestDelivery(requestId: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='forked', owner_instance_id=NULL,
        error='Slack delivery owner ended before completion; retrying.',
        updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='delivering'
  `).run(requestId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not recover Slack delivery.`);
}

export function markForkRequestAnchorPosted(
  requestId: string,
  ownerInstanceId: string,
  slackMessageTs: string,
): ForkRequestRow {
  const result = db.query(`
    UPDATE fork_requests
    SET status='binding', slack_message_ts=?, owner_instance_id=NULL,
        error=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='delivering' AND owner_instance_id=?
  `).run(slackMessageTs, requestId, ownerInstanceId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not persist its Slack anchor.`);
  return getForkRequest(requestId)!;
}

export function claimForkRequestBinding(requestId: string, ownerInstanceId: string): ForkRequestRow | null {
  const result = db.query(`
    UPDATE fork_requests
    SET owner_instance_id=?, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='binding' AND owner_instance_id IS NULL
  `).run(ownerInstanceId, requestId);
  return result.changes === 1 ? getForkRequest(requestId) : null;
}

export function releaseForkRequestBinding(requestId: string, ownerInstanceId: string, error: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET owner_instance_id=NULL, error=?, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='binding' AND owner_instance_id=?
  `).run(error, requestId, ownerInstanceId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} lost its binding lease.`);
}

export function parkForkRequestBinding(requestId: string, ownerInstanceId: string, error: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET status='parked', owner_instance_id=NULL, error=?, updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='binding' AND owner_instance_id=?
  `).run(error, requestId, ownerInstanceId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not park session binding.`);
}

export function recoverForkRequestBinding(requestId: string) {
  const result = db.query(`
    UPDATE fork_requests
    SET owner_instance_id=NULL,
        error='Fork binding owner ended before the Slack session was created; retrying.',
        updated_at=CURRENT_TIMESTAMP
    WHERE request_id=? AND status='binding'
  `).run(requestId);
  if (result.changes !== 1) throw new Error(`Fork request ${requestId} could not recover session binding.`);
}

export function getForkIngressBarrier(chanId: string, threadTs: string): ForkRequestRow | null {
  return db.query(`
    SELECT * FROM fork_requests
    WHERE slack_channel_id=?
      AND (
        status='delivering'
        OR (status='forked' AND delivery_attempts > 0)
        OR (slack_message_ts=? AND status='binding')
      )
    ORDER BY created_at, request_id
    LIMIT 1
  `).get(chanId, threadTs) as ForkRequestRow | null;
}

export function completeForkRequestDelivery(
  requestId: string,
  ownerInstanceId: string,
): SessionRow {
  return db.transaction(() => {
    const request = getForkRequest(requestId);
    if (
      !request
      || request.status !== "binding"
      || request.owner_instance_id !== ownerInstanceId
      || !request.forked_provider_session_uuid
      || !request.slack_message_ts
    ) {
      throw new Error(`Fork request ${requestId} cannot complete Slack session binding.`);
    }
    db.query(`
      INSERT INTO sessions (
        slack_channel_id, slack_thread_ts, provider_id, agent_session_uuid,
        parent_session_id, parent_message_idx, status
      ) VALUES (?, ?, ?, ?, ?, ?, 'idle')
      ON CONFLICT(slack_channel_id, slack_thread_ts, provider_id) DO NOTHING
    `).run(
      request.slack_channel_id,
      request.slack_message_ts,
      request.provider_id,
      request.forked_provider_session_uuid,
      request.source_session_id,
      request.source_message_ts ? Number(request.source_message_ts.replace(".", "")) || null : null,
    );
    const visibleRootSessions = db.query(`
      SELECT * FROM sessions
      WHERE slack_channel_id=? AND slack_thread_ts=?
      ORDER BY id
    `).all(request.slack_channel_id, request.slack_message_ts) as SessionRow[];
    const session = visibleRootSessions.length === 1 ? visibleRootSessions[0] : null;
    if (
      !session
      || session.provider_id !== request.provider_id
      || session.agent_session_uuid !== request.forked_provider_session_uuid
      || session.parent_session_id !== request.source_session_id
    ) {
      throw new Error(
        `Fork anchor ${request.slack_message_ts} is already bound to a different session; refusing to overwrite it.`,
      );
    }
    db.query(`
      UPDATE fork_requests
      SET status='delivered', owner_instance_id=NULL,
          error=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE request_id=? AND status='binding' AND owner_instance_id=?
    `).run(requestId, ownerInstanceId);
    return session;
  })();
}

export function resolveForkParentSession(chanId: string, messageTs?: string | null): SessionRow | null {
  const ts = messageTs?.trim();
  let parent: SessionRow | null;
  if (ts) {
    // Provider session forks cannot remove history after a steering input, so
    // a steering reply is not an honest point-in-time fork boundary.
    if (getSteeringMessageForSlackMessage(chanId, ts)) return null;
    parent = getSessionForSlackMessage(chanId, ts) || getSessionForThread(chanId, ts);
  } else {
    parent = getLatestSession(chanId);
  }
  if (!parent || parent.status === "running") return null;

  // A live turn or unsettled guidance has no stable provider boundary. Sent
  // guidance is handled separately when the selected Slack message is mapped:
  // the original request precedes it, while the completed outcome follows it.
  const unsafe = db.query(`
    SELECT 1 AS unsafe
    FROM turns turn
    LEFT JOIN turn_steering_messages steering ON steering.turn_id = turn.id
    WHERE turn.session_id=?
      AND (
        turn.status IN ('running', 'delivering')
        OR steering.status IN ('queued', 'sending', 'ambiguous')
      )
    LIMIT 1
  `).get(parent.id);
  return unsafe ? null : parent;
}

export function getLatestSession(chanId: string): SessionRow | null {
  return db.query("SELECT * FROM sessions WHERE slack_channel_id=? ORDER BY COALESCE(last_turn_at, created_at) DESC LIMIT 1")
    .get(chanId) as SessionRow | null;
}

export function createOrGetSession(chanId: string, threadTs: string, provider: ProviderId): SessionRow {
  db.query(`
    INSERT INTO sessions (slack_channel_id, slack_thread_ts, provider_id)
    VALUES (?, ?, ?)
    ON CONFLICT(slack_channel_id, slack_thread_ts, provider_id) DO NOTHING
  `).run(chanId, threadTs, provider);
  return getSession(chanId, threadTs, provider)!;
}

export function reserveSessionForThread(
  chanId: string,
  threadTs: string,
  requestedProvider: ProviderId,
): { session: SessionRow; created: boolean } {
  return db.transaction(() => {
    const existing = getSessionForThread(chanId, threadTs);
    if (existing) return { session: existing, created: false };
    const session = createOrGetSession(chanId, threadTs, requestedProvider);
    return { session, created: true };
  })();
}

export function upsertSession(
  chanId: string,
  threadTs: string,
  provider: ProviderId,
  uuid: string | null,
  extra: { parentSessionId?: number | null; parentMessageIdx?: number | null; status?: string } = {},
) {
  db.query(`
    INSERT INTO sessions (
      slack_channel_id, slack_thread_ts, provider_id, agent_session_uuid,
      parent_session_id, parent_message_idx, last_turn_at, status
    )
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
    ON CONFLICT(slack_channel_id, slack_thread_ts, provider_id) DO UPDATE SET
      agent_session_uuid = COALESCE(excluded.agent_session_uuid, sessions.agent_session_uuid),
      parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
      parent_message_idx = COALESCE(excluded.parent_message_idx, sessions.parent_message_idx),
      last_turn_at = CURRENT_TIMESTAMP,
      status=excluded.status
  `).run(
    chanId,
    threadTs,
    provider,
    uuid,
    extra.parentSessionId ?? null,
    extra.parentMessageIdx ?? null,
    extra.status ?? "idle",
  );
}

export function startTurn(
  sessionId: number,
  userTs: string,
  userText: string,
  inputClaimToken?: string,
): { id: number; duplicate: boolean } {
  return db.transaction(() => {
    const session = db.query("SELECT slack_channel_id FROM sessions WHERE id=?")
      .get(sessionId) as { slack_channel_id: string } | null;
    if (!session) throw new Error(`Cannot start a turn for missing session ${sessionId}`);

    const claimToken = inputClaimToken || randomUUID();
    const claim = inputClaimToken
      ? db.query(`
          UPDATE slack_user_input_claims
          SET kind='turn', owner_instance_id=NULL
          WHERE slack_channel_id=? AND slack_user_msg_ts=?
            AND claim_token=? AND kind='pending'
        `).run(session.slack_channel_id, userTs, claimToken)
      : db.query(`
          INSERT INTO slack_user_input_claims (
            slack_channel_id, slack_user_msg_ts, kind, claim_token
          ) VALUES (?, ?, 'turn', ?)
          ON CONFLICT(slack_channel_id, slack_user_msg_ts) DO NOTHING
        `).run(session.slack_channel_id, userTs, claimToken);
    if (claim.changes === 0) {
      const existing = getSlackUserInputClaim(session.slack_channel_id, userTs);
      return { id: Number(existing?.turn_id || 0), duplicate: true };
    }

    const result = db.query(`
      INSERT INTO turns (session_id, slack_user_msg_ts, slack_reply_thread_ts, user_text, status)
      VALUES (?, ?, ?, ?, 'running')
      ON CONFLICT(session_id, slack_user_msg_ts) DO NOTHING
    `).run(sessionId, userTs, userTs, userText);
    const row = db.query("SELECT id FROM turns WHERE session_id=? AND slack_user_msg_ts=?")
      .get(sessionId, userTs) as { id: number };
    const id = Number(row.id);
    db.query(`UPDATE slack_user_input_claims SET turn_id=?
              WHERE slack_channel_id=? AND slack_user_msg_ts=? AND claim_token=?`)
      .run(id, session.slack_channel_id, userTs, claimToken);
    projectRouterSearchSource(db, "turn_input", id);
    turnFactChanged(id,'accepted');
    return { id, duplicate: result.changes === 0 };
  })();
}

export type AcquireTurnResult =
  | { id: number; duplicate: true; acquired: false; queued: false }
  | { id: number; duplicate: false; acquired: true; queued: false; dispatchAttempt: number }
  | { id: number; duplicate: false; acquired: false; queued: true };

export function acquireSessionTurn(
  sessionId: number,
  userTs: string,
  userText: string,
  ownerInstanceId: string | null = null,
  inputClaimToken?: string,
  replyThreadTs?: string,
  metadata: {
    userId?: string | null;
    providerModel?: string | null;
    reasoningEffort?: string | null;
    turnKind?: "slack_user" | "comparison";
    comparisonRequestId?: string | null;
    projectionMode?: TurnProjectionMode;
    deferProvider?: boolean;
    waitRequested?: boolean;
    dependencyTurnIds?: number[];
    routedRequestId?: string;
  } = {},
): AcquireTurnResult {
  return db.transaction((): AcquireTurnResult => {
    const session = db.query("SELECT slack_channel_id, status FROM sessions WHERE id=?")
      .get(sessionId) as { slack_channel_id: string; status: string } | null;
    if (!session) throw new Error(`Cannot acquire a turn for missing session ${sessionId}`);
    if (session.status === "archived") throw new Error(`Cannot acquire a turn for archived session ${sessionId}`);

    const existingClaim = getSlackUserInputClaim(session.slack_channel_id, userTs);
    if (existingClaim && (!inputClaimToken || existingClaim.claim_token !== inputClaimToken)) {
      return { id: Number(existingClaim.turn_id || 0), duplicate: true, acquired: false, queued: false };
    }
    const claimToken = inputClaimToken || randomUUID();
    const claim = inputClaimToken
      ? db.query(`
          UPDATE slack_user_input_claims
          SET kind='turn', owner_instance_id=NULL
          WHERE slack_channel_id=? AND slack_user_msg_ts=?
            AND claim_token=? AND kind='pending'
        `).run(session.slack_channel_id, userTs, claimToken)
      : db.query(`
          INSERT INTO slack_user_input_claims (
            slack_channel_id, slack_user_msg_ts, kind, claim_token
          ) VALUES (?, ?, 'turn', ?)
          ON CONFLICT(slack_channel_id, slack_user_msg_ts) DO NOTHING
        `).run(session.slack_channel_id, userTs, claimToken);
    if (claim.changes === 0) {
      const winner = getSlackUserInputClaim(session.slack_channel_id, userTs);
      return { id: Number(winner?.turn_id || 0), duplicate: true, acquired: false, queued: false };
    }

    const insert = db.query(`
      INSERT INTO turns (
        session_id, slack_user_msg_ts, slack_reply_thread_ts, user_text, status,
        requested_by_user_id, provider_model, reasoning_effort, turn_kind, projection_mode
      )
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, slack_user_msg_ts) DO NOTHING
    `).run(
      sessionId,
      userTs,
      replyThreadTs || userTs,
      userText,
      metadata.userId || null,
      metadata.providerModel || null,
      metadata.reasoningEffort || null,
      metadata.turnKind || "slack_user",
      metadata.projectionMode || "legacy",
    );
    const row = db.query("SELECT id FROM turns WHERE session_id=? AND slack_user_msg_ts=?")
      .get(sessionId, userTs) as { id: number };
    const id = Number(row.id);
    db.query(`UPDATE slack_user_input_claims SET turn_id=?
              WHERE slack_channel_id=? AND slack_user_msg_ts=? AND claim_token=?`)
      .run(id, session.slack_channel_id, userTs, claimToken);
    if (insert.changes === 0) return { id, duplicate: true, acquired: false, queued: false };
    projectRouterSearchSource(db, "turn_input", id);
    turnFactChanged(id,'accepted');
    if (metadata.routedRequestId) {
      const attached = db.query(`UPDATE routed_requests SET turn_id=? WHERE request_id=? AND channel_id=? AND message_ts=? AND turn_id IS NULL RETURNING turn_id`)
        .get(id, metadata.routedRequestId, session.slack_channel_id, userTs);
      if (!attached) throw new Error("Routed request admission identity mismatch.");
    }
    db.query("UPDATE turns SET wait_requested=? WHERE id=?").run(metadata.waitRequested ? 1 : 0, id);
    for (const prerequisite of new Set(metadata.dependencyTurnIds || [])) {
      if (!metadata.waitRequested || !Number.isSafeInteger(prerequisite) || prerequisite >= id) {
        throw new Error("Dependencies must identify older executions on an explicitly deferred request.");
      }
      db.query("INSERT INTO turn_dependencies (turn_id, prerequisite_turn_id) VALUES (?, ?)").run(id, prerequisite);
      settleTurnDependencies(prerequisite);
    }
    if (metadata.comparisonRequestId) {
      if (metadata.turnKind !== "comparison") {
        throw new Error("Only a comparison turn may attach a comparison request during admission.");
      }
      requireComparisonTurnAttachment(metadata.comparisonRequestId, id);
    }

    const pauseHolds=db.query(`SELECT 1 FROM global_pause pause WHERE pause.singleton=1 AND pause.paused=1
      AND COALESCE((SELECT json_extract(native_metadata_json,'$.inboxRole') FROM sessions WHERE id=?),'')<>'project-router'
      AND NOT EXISTS (SELECT 1 FROM global_pause_exceptions allowed WHERE allowed.generation=pause.generation AND allowed.machine=? AND allowed.session_id=?)`).get(sessionId,localPauseMachine,sessionId);
    const focusHolds=db.query(`SELECT 1 FROM focus_hold hold JOIN sessions session ON session.id=?
      WHERE hold.singleton=1 AND hold.until_ms>? AND json_extract(session.native_metadata_json,'$.inboxRole')='project-router'`)
      .get(sessionId,Date.now());
    if (metadata.deferProvider || hasUnsettledTurnDependencies(id) || pauseHolds || focusHolds || db.query("SELECT 1 FROM deployment_drain WHERE singleton=1").get()) {
      requestTurnWaitingReaction(id, true);
      if ((metadata.projectionMode || "legacy") === "legacy") {
        db.query(`
          UPDATE turns
          SET status_desired_text=?, status_desired_revision=status_desired_revision+1,
              status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
              status_projection_error=NULL, status_projection_next_attempt_ms=0,
              status_projection_parked_at=NULL
          WHERE id=?
        `).run(QUEUED_TURN_STATUS_TEXT, id);
      }
      return { id, duplicate: false, acquired: false, queued: true };
    }

    const lock = db.query(`
      UPDATE sessions
      SET status='running', last_turn_at=CURRENT_TIMESTAMP
      WHERE id=? AND status <> 'archived'
        AND NOT EXISTS (SELECT 1 FROM global_pause pause WHERE pause.singleton=1 AND pause.paused=1
          AND COALESCE(json_extract(sessions.native_metadata_json,'$.inboxRole'),'')<>'project-router'
          AND NOT EXISTS (SELECT 1 FROM global_pause_exceptions allowed WHERE allowed.generation=pause.generation AND allowed.machine='${localPauseMachine}' AND allowed.session_id=sessions.id))
        AND NOT EXISTS (SELECT 1 FROM focus_hold hold WHERE hold.singleton=1 AND hold.until_ms>?
          AND json_extract(sessions.native_metadata_json,'$.inboxRole')='project-router')
        AND NOT EXISTS (
          SELECT 1 FROM turns live
          WHERE live.session_id=sessions.id AND live.id<>?
            AND live.status IN ('running', 'delivering')
        )
        AND NOT EXISTS (
          SELECT 1 FROM turns older
          WHERE older.session_id=sessions.id AND older.id<? AND ${EARLIER_TURN_BLOCKS_SQL}
        )
        AND NOT EXISTS (
          SELECT 1
          FROM turn_artifact_deliveries artifact
          JOIN turns artifact_turn ON artifact_turn.id=artifact.turn_id
          WHERE artifact_turn.session_id=sessions.id
            AND artifact.status IN ('pending', 'sending')
        )
    `).run(sessionId, Date.now(), id, id);
    if (lock.changes === 0) {
      requestTurnWaitingReaction(id, true);
      if ((metadata.projectionMode || "legacy") === "legacy") {
        db.query(`
          UPDATE turns
          SET status_desired_text=?, status_desired_revision=status_desired_revision+1,
              status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
              status_projection_error=NULL, status_projection_next_attempt_ms=0,
              status_projection_parked_at=NULL
          WHERE id=?
        `).run(QUEUED_TURN_STATUS_TEXT, id);
      }
      return { id, duplicate: false, acquired: false, queued: true };
    }

    db.query(`
      UPDATE turns
      SET status='running', owner_instance_id=?, dispatch_attempt=dispatch_attempt+1,
          dispatch_failure_class=NULL, dispatch_next_attempt_ms=NULL,
          provider_admission_intended_at=NULL,
          provider_started_at=NULL, provider_turn_id=NULL,
          agent_text=NULL, ended_at=NULL, progress_stream_ts=NULL, progress_activity_id=NULL,
          progress_stream_state='not_started', progress_stream_error=NULL,
          stop_requested_at=NULL
      WHERE id=?
    `).run(ownerInstanceId, id);
    const attempt = db.query("SELECT dispatch_attempt FROM turns WHERE id=?")
      .get(id) as { dispatch_attempt: number };
    return { id, duplicate: false, acquired: true, queued: false, dispatchAttempt: attempt.dispatch_attempt };
  })();
}

/**
 * The soonest instant a queued turn may become claimable because of its retry
 * or saved-work fire time, or null when nothing is waiting on the clock.
 *
 * The queue is otherwise woken only by execution changing. So a wait with a
 * known end — a usage allowance reset hours away — needs someone to come back at that
 * instant; without it the work resumes only when something unrelated happens to wake the
 * queue, which on a quiet machine can be never.
 */
export function nextQueuedTurnAttemptMs(nowMs = Date.now()): number | null {
  const row = db.query(`SELECT min(at) AS at FROM (
    SELECT dispatch_next_attempt_ms AS at FROM turns WHERE status='queued' AND dispatch_next_attempt_ms>?
    UNION ALL
    SELECT saved_fire_at_ms AS at FROM turns WHERE status='queued' AND saved_kind='scheduled' AND saved_manual_start=0 AND saved_fire_at_ms>?
    UNION ALL
    SELECT saved_expires_at_ms AS at FROM turns WHERE status='queued' AND saved_kind='scheduled' AND saved_expires_at_ms>?
    UNION ALL
    SELECT until_ms AS at FROM focus_hold WHERE singleton=1 AND until_ms>?
    UNION ALL
    SELECT ? AS at WHERE ?>? AND EXISTS (
      SELECT 1 FROM turns turn JOIN sessions session ON session.id=turn.session_id
      WHERE turn.status='queued' AND session.provider_id='claude-code'
        AND COALESCE(json_extract(session.native_metadata_json,'$.inboxRole'),'')<>'project-router')
  )`)
    .get(nowMs,nowMs,nowMs,nowMs,CLAUDE_ALLOWANCE_HOLD_UNTIL_MS,CLAUDE_ALLOWANCE_HOLD_UNTIL_MS,nowMs) as { at: number | null };
  return row.at ?? null;
}

/**
 * Lets work held for an allowance reset run now, because the reason it was waiting is
 * gone: a different account was activated, a fresh reading found a usable account,
 * or the operator cleared the cache after a top-up. Only usage-held queued inputs
 * move; ordinary timed retries and paused, archived or stopped inputs stay as they
 * were. Returns the number of actual turn rows released.
 */
export function releaseScheduledProviderRetries(providerId: ProviderId, unboundOnly = false): number {
  const released = db.transaction(() => {
    const count = (db.query(`UPDATE turns SET dispatch_hold='${RELEASE_PACE_HOLD}'
      WHERE status='queued' AND dispatch_failure_class='backoff' AND dispatch_hold='usage'
        AND (?=0 OR saved_kind IS NULL OR (saved_kind='scheduled' AND saved_account IS NULL))
        AND COALESCE(dispatch_next_attempt_ms,0)>0
        AND session_id IN (SELECT id FROM sessions WHERE provider_id=?)
      RETURNING id`).all(unboundOnly ? 1 : 0,providerId) as {id:number}[]).length;
    if (count) paceReleasedWork(providerId);
    return count;
  })();
  if (released) executionChanged();
  return released;
}

/**
 * Held work that becomes free all at once (an account switch, a top-up, a sign-in) starts a few
 * sessions at a time, sessions owing one of his open Inbox requests first and then the longest
 * waiting. On 2026-11-12 a Codex account switch set 37 held turns runnable in one instant: about
 * 78 agent units started in six minutes, the owner blocked 35 s in five minutes on the disk, and
 * the shared Codex App Server dropped its connection and parked 36 of them
 * (docs/incidents/2026-11-12-account-switch-released-held-work-at-once.md); Nov 6 froze the
 * owner for 51 s the same way. Two sessions every 15 s (8 a minute) is the same order as the
 * paced provider failover's two moved sessions in flight, and drains 37 in under five minutes;
 * a release of one or two starts at once, as before.
 *
 * Released rows carry their own hold, so a later reading's release never collapses the pace
 * and the status line never calls them "waiting for an allowance". Each call re-ranks every
 * still-queued released session of the provider from now, so overlapping releases share one pace.
 */
export const RELEASE_PACE_HOLD = 'release_pace';
/**
 * A usage hold that simply runs out is a bulk release too: every turn held for one account's
 * reset shares that instant. Before each claim pass, due usage holds join the pace instead of
 * becoming claimable together. The read is a cheap check; nothing is written unless one is due.
 */
export function paceLapsedUsageHolds(nowMs = Date.now()): number {
  const due = `turn.status='queued' AND turn.dispatch_failure_class='backoff' AND turn.dispatch_hold='usage'
    AND turn.dispatch_next_attempt_ms>0 AND turn.dispatch_next_attempt_ms<=?`;
  const providers = db.query(`SELECT DISTINCT session.provider_id AS provider FROM turns turn
    JOIN sessions session ON session.id=turn.session_id WHERE ${due}`).all(nowMs) as {provider:ProviderId}[];
  if (!providers.length) return 0;
  return db.transaction(() => providers.reduce((count, {provider}) => {
    const lapsed = db.query(`UPDATE turns SET dispatch_hold='${RELEASE_PACE_HOLD}' WHERE id IN (SELECT turn.id FROM turns turn
      JOIN sessions session ON session.id=turn.session_id WHERE ${due} AND session.provider_id=?)`).run(nowMs, provider).changes;
    if (lapsed) paceReleasedWork(provider, nowMs);
    return count + lapsed;
  }, 0))();
}
export const RELEASE_PACE_SESSIONS = 2;
export const RELEASE_PACE_INTERVAL_MS = 15_000;
export function paceReleasedWork(providerId: ProviderId, nowMs = Date.now()): number {
  const sessions = db.query(`SELECT turn.session_id AS id,
      EXISTS (SELECT 1 FROM session_communication_requests request
        JOIN inbox_requests inbox ON inbox.state='open'
        JOIN json_each(inbox.dispatches_json) dispatch ON json_extract(dispatch.value,'$.requestId')=request.request_id
        WHERE request.target_session_id=turn.session_id AND request.outcome IS NULL) AS owes_inbox,
      MIN(turn.id) AS oldest
    FROM turns turn JOIN sessions session ON session.id=turn.session_id
    WHERE turn.status='queued' AND turn.dispatch_hold='${RELEASE_PACE_HOLD}' AND session.provider_id=?
    GROUP BY turn.session_id ORDER BY owes_inbox DESC, oldest`).all(providerId) as {id:number}[];
  const slot = db.query(`UPDATE turns SET dispatch_next_attempt_ms=?
    WHERE session_id=? AND status='queued' AND dispatch_hold='${RELEASE_PACE_HOLD}'`);
  sessions.forEach((session, rank) =>
    slot.run(nowMs + Math.floor(rank / RELEASE_PACE_SESSIONS) * RELEASE_PACE_INTERVAL_MS, session.id));
  if (sessions.length > RELEASE_PACE_SESSIONS)
    log('info', 'held_work_release_paced', { provider: providerId, sessions: sessions.length,
      last_start_in_ms: Math.floor((sessions.length - 1) / RELEASE_PACE_SESSIONS) * RELEASE_PACE_INTERVAL_MS });
  return sessions.length;
}

/**
 * Brings usage-held work forward to the moment the first account frees up, when a reading shows
 * that is sooner than the time it was held for. The held time is what his status line states, so it
 * must never be later than the truth. Only the instant moves; nothing is released early.
 */
export function moveUsageHoldsEarlier(providerId: ProviderId, atMs: number): number {
  const moved = (db.query(`UPDATE turns SET dispatch_next_attempt_ms=?
    WHERE status='queued' AND dispatch_failure_class='backoff' AND dispatch_hold='usage'
      AND dispatch_next_attempt_ms>?
      AND session_id IN (SELECT id FROM sessions WHERE provider_id=?)
    RETURNING id`).all(atMs, atMs, providerId) as {id:number}[]).length;
  if (moved) executionChanged();
  return moved;
}

/** Release only the provider inputs that were refused before any work for lack of sign-in. */
export function releaseAuthHeldWork(providerId: ProviderId, scope: {only?: number[]} = {}): number {
  const released = db.transaction(() => {
    const count = db.query(`UPDATE turns SET dispatch_failure_class='backoff', dispatch_next_attempt_ms=0, dispatch_hold='${RELEASE_PACE_HOLD}'
      WHERE status='queued' AND dispatch_failure_class='auth_wait'
        AND session_id IN (SELECT id FROM sessions WHERE provider_id=?)
        AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`).run(providerId, scope.only ? 1 : null,
        JSON.stringify(scope.only ?? [])).changes;
    if (count) paceReleasedWork(providerId);
    return count;
  })();
  if (released) executionChanged();
  return released;
}

export function releaseUsageContinuationHolds(providerId:ProviderId):number {
  const released=db.transaction(()=>{
    const count=db.query(`UPDATE turns SET dispatch_failure_class='backoff',dispatch_next_attempt_ms=0,dispatch_hold='${RELEASE_PACE_HOLD}'
      WHERE status='queued' AND dispatch_failure_class='usage_wait'
        AND session_id IN (SELECT id FROM sessions WHERE provider_id=?)`).run(providerId).changes;
    if(count)paceReleasedWork(providerId);
    return count;
  })();
  if(released)executionChanged();
  return released;
}

export function authHeldInputCount(providerId: ProviderId): number {
  const row = db.query(`SELECT count(*) AS held FROM turns
    WHERE status='queued' AND dispatch_failure_class='auth_wait'
      AND session_id IN (SELECT id FROM sessions WHERE provider_id=?)`).get(providerId) as {held:number};
  return row.held;
}

/** The queue's view of execution-survival.ts: which kinds may start while an update installs. */
export function survivableRunKinds() { return survivableRunKindsIn(db); }

const CLAIMABLE_QUEUED_TURN_WHERE = `
  turn.status='queued'
  AND NOT EXISTS (SELECT 1 FROM codex_custody_successors recovery WHERE recovery.predecessor_session_id=turn.session_id)
  AND NOT EXISTS (SELECT 1 FROM codex_custody_successors recovery
    WHERE recovery.placement_turn_id=turn.id AND (recovery.state<>'constructed' OR recovery.attempt_spent_at IS NOT NULL))
  AND NOT EXISTS (SELECT 1 FROM codex_custody_successors recovery
    WHERE recovery.successor_session_id=turn.session_id AND recovery.placement_turn_id<>turn.id AND recovery.acknowledged_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM session_handoffs custody WHERE custody.predecessor_session_id=turn.session_id
    AND (custody.state='accepted' OR (custody.state='proposed' AND custody.handoff_kind='codex-custody-successor')))
  AND NOT (session.provider_id='claude-code' AND ?<?
    AND COALESCE(json_extract(session.native_metadata_json,'$.inboxRole'),'')<>'project-router')
  AND NOT EXISTS (SELECT 1 FROM session_inputs input WHERE input.id=turn.accepted_input_id
    AND ${threadOnlyReturnInputSql('input')})
  AND NOT EXISTS (SELECT 1 FROM session_inputs input WHERE input.id=turn.accepted_input_id
    AND input.scope='${HELD_RESOLUTION_SCOPE}' AND NOT (${heldResolutionCurrentSql('input')}))
  AND NOT EXISTS (SELECT 1 FROM global_pause pause WHERE pause.singleton=1 AND pause.paused=1
    AND (COALESCE(json_extract(session.native_metadata_json,'$.inboxRole'),'')<>'project-router' OR turn.saved_kind IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM global_pause_exceptions allowed WHERE allowed.generation=pause.generation AND allowed.machine='${localPauseMachine}' AND allowed.session_id=session.id))
  AND NOT EXISTS (SELECT 1 FROM focus_hold hold WHERE hold.singleton=1 AND hold.until_ms>?
    AND json_extract(session.native_metadata_json,'$.inboxRole')='project-router'
    AND NOT EXISTS (SELECT 1 FROM session_inputs urgent WHERE urgent.id=turn.accepted_input_id
      AND json_extract(urgent.payload_json,'$.capture.urgency') IN ('data-loss','medication')))
  AND NOT EXISTS (SELECT 1 FROM session_inputs input WHERE input.id=turn.accepted_input_id
    AND json_extract(coalesce(input.receipt_json,'{}'),'$.state')='canceled')
  AND NOT EXISTS (SELECT 1 FROM session_communication_requests request
    WHERE request.target_input_id=turn.accepted_input_id AND request.outcome='canceled')
  AND (turn.turn_kind<>'native' OR (session.status<>'archived' AND COALESCE(json_extract(session.native_metadata_json,'$.suspended'),0)=0))
  AND NOT EXISTS (SELECT 1 FROM turns older JOIN executions held ON held.turn_id=older.id
    AND held.dispatch_attempt=older.dispatch_attempt AND held.state IN ('intended','live','exited')
    WHERE older.session_id=turn.session_id
      AND older.status='parked' AND older.dispatch_failure_class='parked_ambiguous')
  AND NOT EXISTS (
    SELECT 1 FROM turn_dependencies dependency
    JOIN turns prerequisite ON prerequisite.id=dependency.prerequisite_turn_id
    WHERE dependency.turn_id=turn.id AND dependency.satisfied_at IS NULL
      AND NOT (${SETTLED_EXECUTION_SQL})
  )
  AND COALESCE(turn.dispatch_next_attempt_ms, 0)<=?
  AND (turn.saved_quiet_only=0 OR ?=1)
  AND (turn.saved_manual_start=1 OR COALESCE(turn.saved_kind,'')<>'scheduled' OR turn.saved_fire_at_ms<=?)
  AND COALESCE(turn.dispatch_failure_class,'') NOT IN ('auth_wait','usage_wait')
  AND (turn.saved_manual_start=1 OR turn.saved_kind IS NULL OR turn.saved_kind<>'scheduled' OR turn.saved_expires_at_ms IS NULL OR turn.saved_expires_at_ms>?)
  AND (turn.saved_manual_start=1 OR turn.saved_kind IS NULL OR turn.saved_kind<>'banked' OR turn.saved_expires_at_ms>?)
  AND (turn.saved_manual_start=1 OR turn.saved_kind IS NULL OR turn.saved_kind='scheduled' OR
    (turn.saved_kind='banked' AND turn.saved_account IS NOT NULL AND turn.saved_boundary_ms>?
      -- No banked work waits for an idle fleet any more. Quiet-only work stopped on 2026-11-12
      -- because standing agents run all night; generic banked work kept the gate and so never ran
      -- either, since it counted every queued ordinary turn fleet-wide. What his own work is
      -- projected to leave spare (written here as saved_account/saved_boundary_ms), the account
      -- whose allowance lapses first, and the two hours before that window resets are the
      -- protection (saved-work.ts reconsiderBankedWork).
      AND NOT EXISTS (SELECT 1 FROM turns other WHERE other.id<>turn.id
        AND other.status IN ('running','delivering') AND other.saved_kind='banked' AND other.saved_manual_start=0)))
  AND turn.session_id NOT IN (SELECT value FROM json_each(?))
  AND NOT EXISTS (
    SELECT 1 FROM turns older
    WHERE older.session_id=turn.session_id AND ${queuePrecedesSql('older','turn')}
      AND ${EARLIER_TURN_BLOCKS_SQL}
      AND NOT (EXISTS (SELECT 1 FROM focus_hold hold WHERE hold.singleton=1 AND hold.until_ms>?)
        AND EXISTS (SELECT 1 FROM session_inputs urgent WHERE urgent.id=turn.accepted_input_id
          AND json_extract(urgent.payload_json,'$.capture.urgency') IN ('data-loss','medication'))
        AND NOT EXISTS (SELECT 1 FROM session_inputs earlier_urgent WHERE earlier_urgent.id=older.accepted_input_id
          AND json_extract(earlier_urgent.payload_json,'$.capture.urgency') IN ('data-loss','medication')))
  )
  AND NOT EXISTS (
    SELECT 1 FROM turns live
    WHERE live.session_id=turn.session_id AND live.id<>turn.id
      AND live.status IN ('running', 'delivering')
  )
  AND NOT EXISTS (
    SELECT 1
    FROM turn_artifact_deliveries artifact
    JOIN turns artifact_turn ON artifact_turn.id=artifact.turn_id
    WHERE artifact_turn.session_id=turn.session_id
      AND artifact.status IN ('pending', 'sending')
  )
  AND (? = 0 OR (turn.turn_kind='native'
    AND COALESCE((SELECT kind FROM session_inputs WHERE id=turn.accepted_input_id), '')<>'fork'
    -- Banked work that yields at a deployment boundary is never admitted during the drain:
    -- banked-upkeep.ts cancels it at once and queues a continuation, which was claimed again,
    -- 19 times in two minutes on 2026-11-12 (docs/incidents/2026-11-12-banked-pause-closed-its-request.md).
    AND NOT (COALESCE(turn.saved_kind,'')='banked' AND (turn.saved_manual_start=0 OR turn.saved_quiet_only=1))
    AND session.provider_id IN (SELECT value FROM json_each(?))))
  AND NOT (session.provider_id='codex' AND ?=1
    AND (?=1 OR COALESCE(json_type(session.native_metadata_json,'$.outside'),'null')<>'true'))`;

// Runner replacements survive an owner restart, so their admission holders are restored from the
// ledger and reconciled asynchronously before they can release queued Codex turns.
const codexAdmissionHolders=new CodexAdmissionHolds();
for(const row of db.query('SELECT holder,recovery_json,created_at_ms FROM codex_admission_holds').all() as {holder:string;recovery_json:string;created_at_ms:number}[]){
  // A maintenance whose drain bound has passed keeps its row but holds admission only for its swap.
  let recovery:unknown;try{recovery=JSON.parse(row.recovery_json);}catch{}
  if(isSharedRuntimeMaintenance(row.holder,recovery)&&runtimeMaintenanceDrainOver(codexHoldKind(row.recovery_json),row.created_at_ms,Date.now()))continue;
  codexAdmissionHolders.set(row.holder,true,recovery);
}
if(codexAdmissionHolders.isHeld)log('warn','codex_admission_holders_restored',{holders:codexAdmissionHolders.names});
export type CodexAdmissionRecovery={kind:'runner-activation';runner:string;account:string;operationId:string}|{kind:'runner-rehome';runner:string}
  |{kind:'runner-runtime-maintenance';runner:string;operationId:string;sourceInputId:string;sourceRunId:string;actionId:string;requiredCommit:string};
export function holdCodexAdmission(holder:string,held:boolean,recovery?:CodexAdmissionRecovery){
  if(held&&recovery){
    db.query('INSERT INTO codex_admission_holds(holder,recovery_json,created_at_ms) VALUES(?,?,?) ON CONFLICT(holder) DO UPDATE SET recovery_json=excluded.recovery_json')
      .run(holder,JSON.stringify(recovery),Date.now());
  }
  const changed=codexAdmissionHolders.set(holder,held,recovery);
  // Every change names the whole holder set: on 2026-11-17 Codex admission stayed closed for an
  // hour and the journal could not say which holder kept it.
  if(changed)log('info','codex_admission_holders_changed',{holder,held,durable:!!recovery,holders:codexAdmissionHolders.names});
  if(!held){db.query('DELETE FROM codex_admission_holds WHERE holder=?').run(holder);if(changed)executionChanged();}
}
/** When a durable hold was first taken, or null. */
export function codexAdmissionHoldSince(holder:string):number|null{
  return (db.query('SELECT created_at_ms FROM codex_admission_holds WHERE holder=?').get(holder) as {created_at_ms:number}|null)?.created_at_ms??null;
}
export function codexAdmissionHeld(holder:string):boolean{return codexAdmissionHolders.names.includes(holder);}
/** Reopen admission for a holder while keeping its durable row (its operation's retained intent). */
export function openCodexAdmissionKeepingIntent(holder:string):void{
  if(!codexAdmissionHolders.set(holder,false))return;
  log('info','codex_admission_holders_changed',{holder,held:false,durable:true,intent_kept:true,holders:codexAdmissionHolders.names});
  executionChanged();
}
/** Release runner holds past their bound (see CODEX_RUNNER_HOLD_BOUND_MS); returns what it released. */
export function expireCodexRunnerHolds(nowMs=Date.now()):Array<{holder:string;kind:string;ageMs:number}>{
  const expired=expiredCodexRunnerHolds(db,nowMs);
  for(const hold of expired)holdCodexAdmission(hold.holder,false);
  return expired;
}
export function codexAdmissionRecoveryHolds():Array<{holder:string;recovery:CodexAdmissionRecovery}>{
  return (db.query('SELECT holder,recovery_json FROM codex_admission_holds').all() as {holder:string;recovery_json:string}[])
    .flatMap(row=>{try{const recovery=JSON.parse(row.recovery_json);return recovery&&typeof recovery.runner==='string'?[{holder:row.holder,recovery}]:[];}catch{return [];}});
}

function retainedRuntimeMaintenanceAction(runner:string,binding:RuntimeMaintenanceBinding){
  const row=db.query("SELECT id,payload_json,receipt_json,source_input_id,source_run_id FROM session_inputs WHERE scope=? AND action_id=? AND kind='action' AND origin='agent'")
    .get(`communication:${binding.sourceInputId}`,binding.actionId) as {id:string;payload_json:string;receipt_json:string|null;source_input_id:string;source_run_id:string}|null;
  const payload=row?JSON.parse(row.payload_json):null;
  if(!row||payload?.kind!=='codex-runtime-maintenance'||payload.runner!==runner||!sameRuntimeMaintenanceBinding(payload.binding,binding)
    ||row.source_input_id!==binding.sourceInputId||row.source_run_id!==binding.sourceRunId)
    throw new Error('The retained maintenance action cannot change its source, runner or release.');
  return row;
}
export function codexRuntimeMaintenanceReceipt(runner:string,binding:RuntimeMaintenanceBinding):Record<string,unknown>|null{
  const row=retainedRuntimeMaintenanceAction(runner,binding);
  return row.receipt_json?JSON.parse(row.receipt_json):null;
}

/** Direct and automatic progress share one monotonic receipt/hold commit. Publish only afterwards. */
export function recordCodexRuntimeMaintenanceProgress(runner:string,binding:RuntimeMaintenanceBinding,result:Record<string,unknown>){
  const holder=`codex:runner-runtime-maintenance:${runner}:${binding.operationId}`;
  let released=false;
  const retained=db.transaction(()=>{
    const row=retainedRuntimeMaintenanceAction(runner,binding);
    const previous=row.receipt_json?JSON.parse(row.receipt_json):null;
    if(previous?.phase==='applied')return previous as Record<string,unknown>;
    if(result.phase==='applied'){
      const applied=result as unknown as RuntimeMaintenanceState;
      if(!sameRuntimeMaintenanceBinding(applied.binding,binding)||!isProcessIdentity(applied.replacement)
        ||applied.original!==undefined&&!isProcessIdentity(applied.original))throw new Error('Terminal maintenance proof does not match its retained action.');
      const held=db.query('SELECT recovery_json FROM codex_admission_holds WHERE holder=?').get(holder) as {recovery_json:string}|null;
      if(held){const recovery=JSON.parse(held.recovery_json);
        if(recovery.kind!=='runner-runtime-maintenance'||recovery.runner!==runner||!sameRuntimeMaintenanceBinding(recovery,binding))
          throw new Error('The maintenance admission holder has different recovery custody.');
      }
    }
    db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify(result),row.id);
    if(result.phase==='applied'){
      db.query('DELETE FROM codex_admission_holds WHERE holder=?').run(holder);released=true;
    }
    return result;
  })();
  if(released){codexAdmissionHolders.set(holder,false);executionChanged();}
  return retained;
}

function claimableQueuedTurnParameters(nowMs:number,activeSessionIds:readonly number[],survivable:ReturnType<typeof survivableRunKinds>|null) {
  const quietSettings=db.query('SELECT quiet_start_hour,quiet_end_hour,time_zone FROM saved_work_settings WHERE singleton=1').get() as {quiet_start_hour:number;quiet_end_hour:number;time_zone:string};
  return [nowMs,CLAUDE_ALLOWANCE_HOLD_UNTIL_MS,nowMs,nowMs,quietOnlyAdmits(nowMs,quietSettings)?1:0,nowMs,nowMs,nowMs,nowMs,JSON.stringify(activeSessionIds),nowMs,
    survivable ? 1 : 0,JSON.stringify(survivable?.providers ?? []),codexAdmissionHolders.isHeld ? 1 : 0,codexAdmissionHolders.isOutsideHeld ? 1 : 0] as const;
}

function currentClaimSurvivability() {
  const gate=db.query("SELECT purpose FROM deployment_drain WHERE singleton=1").get() as {purpose:string}|null;
  // Moving a finished checkout needs all new starts held briefly, including providers that
  // survive an ordinary update. Existing restarts keep their survivable-provider admission.
  return gate?.purpose==='worktree-retirement'?{providers:[]}:gate?survivableRunKinds():null;
}

export type ClaimableNotClaimedRow={turnId:number;sessionId:number;queuedAt:string};

/** The owner queue's own admission view, bounded for the stuck-work watch. */
export function claimableNotClaimed(nowMs=Date.now(),activeSessionIds:readonly number[]=[],olderThanMs=10*60_000,limit=30):ClaimableNotClaimedRow[] {
  const survivable=currentClaimSurvivability();
  if(survivable&&!survivable.providers.length)return [];
  const bounded=Math.max(0,Math.min(30,Math.trunc(limit)));
  if(!bounded)return [];
  return (db.query(`SELECT turn.id AS turn_id,turn.session_id,strftime('%Y-%m-%dT%H:%M:%fZ',turn.started_at) AS queued_at
    FROM turns turn JOIN sessions session ON session.id=turn.session_id
    WHERE ${CLAIMABLE_QUEUED_TURN_WHERE}
      AND session.status<>'archived' AND unixepoch(turn.started_at)*1000<=?
    ORDER BY turn.id LIMIT ?`).all(...claimableQueuedTurnParameters(nowMs,activeSessionIds,survivable),nowMs-olderThanMs,bounded) as Array<{turn_id:number;session_id:number;queued_at:string}>)
    .map(row=>({turnId:row.turn_id,sessionId:row.session_id,queuedAt:row.queued_at}));
}

export type HeldQueuedRow=ClaimableNotClaimedRow&{hold:string;reason:string;clearsAtMs:number|null};
function codexHoldReason(kind:string):string{
  return kind==='runner-rehome'?'Codex on the server is being restarted under Concierge’s management'
    :kind==='runner-activation'?'Codex on the server is switching accounts'
    :kind==='runner-runtime-maintenance'?'Codex on the server is being updated'
    :'Codex on the server has not finished restarting';
}
/**
 * Queued turns the queue would start now but for an admission gate (a Codex admission hold or an
 * update install), older than `olderThanMs`, each with the gate's name. Everything else the claim
 * rule leaves out (scheduled, banked or snoozed work, per-session order, Pause, Stop, archive,
 * usage and retry waits) stays out. On 2026-11-17 Codex work sat held for over an hour and the
 * stuck-work watch, which counted only claimable turns, could not see it.
 */
export function heldNotClaimable(nowMs=Date.now(),activeSessionIds:readonly number[]=[],olderThanMs=10*60_000,limit=30):HeldQueuedRow[] {
  const bounded=Math.max(0,Math.min(30,Math.trunc(limit)));
  if(!bounded)return [];
  const survivable=currentClaimSurvivability();
  const ungated=[...claimableQueuedTurnParameters(nowMs,activeSessionIds,null)];
  ungated[ungated.length-2]=0;ungated[ungated.length-1]=0;
  const candidates=db.query(`SELECT turn.id AS turn_id,turn.session_id,strftime('%Y-%m-%dT%H:%M:%fZ',turn.started_at) AS queued_at,
      session.provider_id,COALESCE(json_type(session.native_metadata_json,'$.outside'),'null')='true' AS outside
    FROM turns turn JOIN sessions session ON session.id=turn.session_id
    WHERE ${CLAIMABLE_QUEUED_TURN_WHERE}
      AND session.status<>'archived' AND unixepoch(turn.started_at)*1000<=?
    ORDER BY turn.id LIMIT 200`).all(...ungated,nowMs-olderThanMs) as Array<{turn_id:number;session_id:number;queued_at:string;provider_id:string;outside:number}>;
  if(!candidates.length)return [];
  const claimable=new Set((survivable&&!survivable.providers.length?[]:db.query(`SELECT turn.id AS turn_id
    FROM turns turn JOIN sessions session ON session.id=turn.session_id
    WHERE ${CLAIMABLE_QUEUED_TURN_WHERE} AND turn.id IN (SELECT value FROM json_each(?))`)
    .all(...claimableQueuedTurnParameters(nowMs,activeSessionIds,survivable),JSON.stringify(candidates.map(row=>row.turn_id))) as {turn_id:number}[])
    .map(row=>row.turn_id));
  const held:HeldQueuedRow[]=[];
  for(const row of candidates){
    if(claimable.has(row.turn_id))continue;
    const codexHeld=row.provider_id==='codex'&&(row.outside?codexAdmissionHolders.isOutsideHeld:codexAdmissionHolders.isHeld);
    const hold=codexHeld?`codex-admission:${codexAdmissionHolders.names.join(',')}`:survivable?'update-install':null;
    if(!hold)continue;
    const fact=codexHeld?codexAdmissionHoldFact(db,!!row.outside,nowMs):null;
    held.push({turnId:row.turn_id,sessionId:row.session_id,queuedAt:row.queued_at,hold,
      reason:codexHeld?codexHoldReason(fact?.kind??'local'):'Concierge is installing an update',clearsAtMs:fact?.clearsAtMs??null});
    if(held.length>=bounded)break;
  }
  return held;
}

export function claimNextQueuedTurn(ownerInstanceId: string, nowMs = Date.now(), activeSessionIds: readonly number[] = [], activeTurnIds: readonly number[] = []): QueuedTurnClaimRow | null {
  const started = performance.now();
  let survivabilityMs = 0, candidateMs = 0, dependencyMs = 0, mutationMs = 0, projectionMs = 0;
  let outcome: 'empty' | 'claimed' | 'archived' | 'declined' | 'error' = 'error';
  let paceWaiting = false;
  try { return db.transaction(() => {
    // While an update is being installed, only runs that are proven to survive the coordinator's
    // restart start; everything else waits for the install, as before. A model reply is never
    // held for an update when its kind can carry on through it.
    let phase = performance.now();
    const survivable = currentClaimSurvivability();
    survivabilityMs += performance.now() - phase;
    if (survivable && !survivable.providers.length) { outcome='declined'; return null; }
    // A paced machine (the Mac) admits new provider-process starts at a bounded rate, whatever
    // released them; unpaced machines run exactly the query and claim below.
    const pace = startPaceConfig();
    const orderBy = pace ? `ORDER BY ${START_ORDER_SQL}` : 'ORDER BY turn.id';
    let paceDeferred = false;
    const settlePace = () => { if (pace && paceDeferred) { slotWaitingStarts(db, nowMs, pace); paceWaiting = true; } };
    while (true) {
      phase = performance.now();
      const candidate = db.query(`
        SELECT turn.id AS turn_id, turn.session_id, session.status AS session_status
        FROM turns turn
        JOIN sessions session ON session.id=turn.session_id
        WHERE ${CLAIMABLE_QUEUED_TURN_WHERE}
          AND turn.id NOT IN (SELECT value FROM json_each(?))
        ${orderBy}
        LIMIT 1
      `).get(...claimableQueuedTurnParameters(nowMs,activeSessionIds,survivable),JSON.stringify(activeTurnIds)) as { turn_id: number; session_id: number; session_status: string } | null;
      candidateMs += performance.now() - phase;
      if (!candidate) { settlePace(); outcome='empty'; return null; }

      phase = performance.now();
      settleSelectedTurnDependencies(candidate.turn_id);
      dependencyMs += performance.now() - phase;

      if (candidate.session_status === "archived") {
        phase = performance.now();
        const terminalStatusText = `Status: error - ${ARCHIVED_QUEUED_TURN_ERROR}`;
        const terminalized = db.query(`
          UPDATE turns
          SET status='error', agent_text=?, ended_at=CURRENT_TIMESTAMP,
              owner_instance_id=NULL, status_desired_text=?,
              status_desired_revision=status_desired_revision+1,
              status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
              status_projection_error=NULL, status_projection_next_attempt_ms=0,
              status_projection_parked_at=NULL
          WHERE id=? AND status='queued'
        `).run(ARCHIVED_QUEUED_TURN_ERROR, terminalStatusText, candidate.turn_id);
        if (terminalized.changes !== 1) {
          throw new Error(`Archived queued turn ${candidate.turn_id} could not be terminalized.`);
        }
        queueTurnReactionCleanup(candidate.turn_id);
        mutationMs += performance.now() - phase;
        outcome='archived';
        continue;
      }

      if (pace) {
        const decision = decideStart(db, { turnId: candidate.turn_id, exempt: startIsExempt(db, candidate.turn_id) }, nowMs, pace);
        if (!decision.admit) { deferStart(db, candidate.turn_id, decision); if (decision.hold.startsWith('start_pace')) paceDeferred = true; else paceWaiting = true; continue; }
      }
      phase = performance.now();
      const claimed = db.query(`
        UPDATE turns
        SET status='running', owner_instance_id=?, dispatch_attempt=dispatch_attempt+1,
            dispatch_failure_class=NULL, dispatch_next_attempt_ms=NULL,
            provider_admission_intended_at=NULL,
            provider_started_at=NULL, provider_turn_id=NULL,
            agent_text=NULL, ended_at=NULL,
            progress_stream_ts=CASE
              WHEN projection_mode='agent' AND progress_stream_state='streaming' THEN progress_stream_ts
              ELSE NULL END,
            progress_stream_state=CASE
              WHEN projection_mode='agent' AND progress_stream_state='streaming' THEN 'streaming'
              ELSE 'not_started' END,
            progress_activity_id=CASE
              WHEN projection_mode='agent' AND progress_stream_state='streaming' THEN progress_activity_id
              ELSE NULL END,
            progress_stream_error=NULL,
            stop_requested_at=NULL
        WHERE id=? AND status='queued'
          AND NOT EXISTS (SELECT 1 FROM turn_dependencies dependency WHERE dependency.turn_id=turns.id AND dependency.satisfied_at IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM turns live
            WHERE live.session_id=turns.session_id AND live.id<>turns.id
              AND live.status IN ('running', 'delivering')
          )
          AND NOT EXISTS (SELECT 1 FROM turns older JOIN executions held ON held.turn_id=older.id
            AND held.dispatch_attempt=older.dispatch_attempt AND held.state IN ('intended','live','exited')
            WHERE older.session_id=turns.session_id
              AND older.status='parked' AND older.dispatch_failure_class='parked_ambiguous')
          AND NOT EXISTS (
            SELECT 1
            FROM turn_artifact_deliveries artifact
            JOIN turns artifact_turn ON artifact_turn.id=artifact.turn_id
            WHERE artifact_turn.session_id=turns.session_id
              AND artifact.status IN ('pending', 'sending')
          )
      `).run(ownerInstanceId, candidate.turn_id);
      mutationMs += performance.now() - phase;
      if (claimed.changes !== 1) { settlePace(); outcome='declined'; return null; }
      if (pace) { recordStart(db, candidate.turn_id, nowMs); settlePace(); if (renumberWaitingStarts(db)) paceWaiting = true; }
      phase = performance.now();
      restoreRetriedTurnProgressMessage(candidate.turn_id, ownerInstanceId);
      requestTurnWaitingReaction(candidate.turn_id, false);
      db.query(`UPDATE sessions SET status='running', last_turn_at=CURRENT_TIMESTAMP
                WHERE id=?`).run(candidate.session_id);

      projectionMs += performance.now() - phase;
      outcome='claimed';
      return queuedTurnClaimRow(candidate.turn_id)!;
    }
  })(); }
  finally {
    // Held starts change what his sessions say about them, and the agent orders them off the claim path.
    if (paceWaiting) executionChanged();
    const totalMs = performance.now() - started;
    if (totalMs >= 100) log('warn','session_turn_claim_slow',{
      duration_ms:Math.round(totalMs),outcome,
      survivability_ms:Math.round(survivabilityMs),candidate_ms:Math.round(candidateMs),
      dependency_ms:Math.round(dependencyMs),mutation_ms:Math.round(mutationMs),
      projection_ms:Math.round(projectionMs),
      transaction_other_ms:Math.round(Math.max(0,totalMs-survivabilityMs-candidateMs-dependencyMs-mutationMs-projectionMs))
    });
  }
}

/** A turn as the queue hands it to its runner; an adopted execution is handed over the same way. */
export function queuedTurnClaimRow(turnId: number): QueuedTurnClaimRow | null {
      return db.query(`
        SELECT turn.id AS turn_id, turn.session_id,
               session.slack_channel_id, session.slack_thread_ts AS session_thread_ts,
               session.provider_id, session.agent_session_uuid,
               turn.slack_user_msg_ts,
               COALESCE(turn.slack_reply_thread_ts, turn.slack_user_msg_ts) AS reply_thread_ts,
               turn.user_text AS turn_user_text, turn.provider_model, turn.reasoning_effort,
               turn.turn_kind, turn.trigger_key, turn.projection_mode, turn.dispatch_attempt, turn.accepted_input_id,
               claim.kind AS claim_kind, claim.turn_id AS claim_turn_id,
               CASE WHEN turn.turn_kind='machine_alert' THEN turn.requested_by_user_id ELSE claim.user_id END AS user_id,
               claim.user_text AS claim_user_text, claim.files_json
        FROM turns turn
        JOIN sessions session ON session.id=turn.session_id
        LEFT JOIN slack_user_input_claims claim
          ON claim.slack_channel_id=session.slack_channel_id
         AND claim.slack_user_msg_ts=turn.slack_user_msg_ts
        WHERE turn.id=?
      `).get(turnId) as QueuedTurnClaimRow | null;
}

export function attachBotMessage(turnId: number, ts: string) {
  db.query("UPDATE turns SET slack_bot_msg_ts=? WHERE id=?").run(ts, turnId);
}

export function getTurnStatusProjection(turnId: number): TurnStatusProjectionRow | null {
  return db.query(`
    SELECT t.id AS turn_id, s.slack_channel_id,
           COALESCE(t.slack_reply_thread_ts, t.slack_user_msg_ts) AS slack_thread_ts,
           COALESCE(t.slack_bot_msg_ts, '') AS slack_status_msg_ts,
           t.status_message_generation AS message_generation,
           t.status_desired_text AS desired_text,
           t.status_desired_revision AS desired_revision,
           t.status_projected_revision AS projected_revision,
           t.status_projection_status AS projection_status,
           t.status_projection_attempts AS projection_attempts,
           t.status_projection_error AS projection_error,
           t.status_projection_next_attempt_ms AS projection_next_attempt_ms
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    WHERE t.id=?
  `).get(turnId) as TurnStatusProjectionRow | null;
}

export function requestTurnStatusProjection(turnId: number, text: string): TurnStatusProjectionRow {
  const updated = db.query(`
    UPDATE turns
    SET status_desired_text=?, status_desired_revision=status_desired_revision+1,
        status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
        status_projection_error=NULL, status_projection_next_attempt_ms=0,
        status_projection_parked_at=NULL
    WHERE id=?
  `).run(text, turnId);
  if (updated.changes !== 1) throw new Error(`Cannot project status for missing turn ${turnId}.`);
  return getTurnStatusProjection(turnId)!;
}

export function claimTurnStatusProjection(turnId: number, nowMs: number): TurnStatusProjectionRow | null {
  const claimed = db.query(`
    UPDATE turns
    SET status_projection_status='sending',
        status_projection_attempts=status_projection_attempts+1,
        status_projection_error=NULL
    WHERE id=? AND status_projection_status='pending'
      AND COALESCE(status_projection_next_attempt_ms, 0) <= ?
  `).run(turnId, nowMs);
  return claimed.changes === 1 ? getTurnStatusProjection(turnId) : null;
}

export function recordTurnStatusMessage(turnId: number, generation: number, messageTs: string) {
  return db.transaction(() => {
    const before = getTurnStatusProjection(turnId);
    if (!before) return null;
    const existingThreadStatus = getSlackThreadStatus(before.slack_channel_id, before.slack_thread_ts);
    const legacyStatusMessage = findLegacySlackThreadStatusMessage(
      before.slack_channel_id,
      before.slack_thread_ts,
    );
    const attached = db.query(`
      UPDATE turns SET slack_bot_msg_ts=?
      WHERE id=? AND status_message_generation=? AND slack_bot_msg_ts IS NULL
    `).run(messageTs, turnId, generation);
    if (attached.changes === 1) {
      const replacingThreadAnchor = existingThreadStatus?.anchor_turn_id === turnId
        && !existingThreadStatus.slack_status_msg_ts;
      const rememberedStatusMessage = replacingThreadAnchor
        ? messageTs
        : existingThreadStatus?.slack_status_msg_ts || legacyStatusMessage || messageTs;
      const rememberedAnchor = existingThreadStatus?.anchor_turn_id || (
        rememberedStatusMessage === messageTs
          ? turnId
          : (db.query(`
              SELECT t.id
              FROM turns t
              JOIN sessions s ON s.id=t.session_id
              WHERE s.slack_channel_id=? AND t.slack_bot_msg_ts=?
              ORDER BY t.id ASC
              LIMIT 1
            `).get(before.slack_channel_id, rememberedStatusMessage) as { id: number } | null)?.id || turnId
      );
      ensureSlackThreadStatusMessage(
        before.slack_channel_id,
        before.slack_thread_ts,
        rememberedStatusMessage,
        rememberedAnchor,
      );
    }
    return getTurnStatusProjection(turnId);
  })();
}

export function replaceMissingTurnStatusMessage(
  turnId: number,
  generation: number,
  expectedMessageTs: string,
) {
  db.transaction(() => {
    const projection = getTurnStatusProjection(turnId);
    if (!projection) return;
    db.query(`
      UPDATE slack_thread_statuses
      SET anchor_turn_id=?, updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND slack_thread_ts=? AND anchor_turn_id IS NULL
        AND slack_status_msg_ts=?
    `).run(
      turnId,
      projection.slack_channel_id,
      projection.slack_thread_ts,
      expectedMessageTs,
    );
    const replaced = db.query(`
      UPDATE turns
      SET slack_bot_msg_ts=NULL, status_message_generation=status_message_generation+1,
          status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
          status_projection_error=NULL, status_projection_next_attempt_ms=0,
          status_projection_parked_at=NULL
      WHERE id=? AND status_message_generation=? AND COALESCE(slack_bot_msg_ts, '')=?
    `).run(turnId, generation, expectedMessageTs);
    if (replaced.changes !== 1) return;
    db.query(`
      UPDATE slack_thread_statuses
      SET slack_status_msg_ts='', message_generation=message_generation+1,
          projection_status='pending', projection_attempts=0, projection_error=NULL,
          projection_next_attempt_ms=0, projection_parked_at=NULL,
          updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND slack_thread_ts=? AND anchor_turn_id=?
        AND slack_status_msg_ts=?
    `).run(
      projection.slack_channel_id,
      projection.slack_thread_ts,
      turnId,
      expectedMessageTs,
    );
  })();
}

export function markTurnStatusProjectionDelivered(turnId: number, revision: number) {
  db.query(`
    UPDATE turns
    SET status_projected_revision=MAX(status_projected_revision, ?),
        status_projection_status=CASE
          WHEN status_desired_revision=? THEN 'delivered' ELSE 'pending' END,
        status_projection_error=NULL, status_projection_next_attempt_ms=NULL,
        status_projection_parked_at=NULL
    WHERE id=?
  `).run(revision, revision, turnId);
}

export function markTurnStatusProjectionRetry(
  turnId: number,
  revision: number,
  error: string,
  nextAttemptMs: number,
) {
  db.query(`
    UPDATE turns
    SET status_projection_status=CASE
          WHEN status_desired_revision=? THEN 'pending' ELSE status_projection_status END,
        status_projection_error=?,
        status_projection_next_attempt_ms=CASE
          WHEN status_desired_revision=? THEN ? ELSE 0 END
    WHERE id=?
  `).run(revision, error, revision, nextAttemptMs, turnId);
}

export function parkTurnStatusProjection(turnId: number, revision: number, error: string) {
  db.query(`
    UPDATE turns
    SET status_projection_status=CASE
          WHEN status_desired_revision=? THEN 'parked' ELSE 'pending' END,
        status_projection_error=?, status_projection_next_attempt_ms=NULL,
        status_projection_parked_at=CASE
          WHEN status_desired_revision=? THEN CURRENT_TIMESTAMP ELSE NULL END
    WHERE id=?
  `).run(revision, error, revision, turnId);
}

export function parkTurnStatusProjectionAfterFailure(turnId: number, text: string, error: string) {
  const parked = db.query(`
    UPDATE turns
    SET status_desired_text=?, status_desired_revision=status_desired_revision+1,
        status_projection_status='parked', status_projection_error=?,
        status_projection_next_attempt_ms=NULL,
        status_projection_parked_at=CURRENT_TIMESTAMP
    WHERE id=?
  `).run(text, error, turnId);
  if (parked.changes !== 1) throw new Error(`Cannot park status projection for missing turn ${turnId}.`);
  return getTurnStatusProjection(turnId)!;
}

export function recoverTurnStatusProjectionClaims() {
  return db.query(`
    UPDATE turns
    SET status_projection_status='pending', status_projection_next_attempt_ms=0,
        status_projection_error='Turn status projection interrupted before completion.'
    WHERE status_projection_status='sending'
  `).run().changes;
}

export function listPendingTurnStatusProjections(): TurnStatusProjectionRow[] {
  return db.query(`
    SELECT t.id AS turn_id, s.slack_channel_id,
           COALESCE(t.slack_reply_thread_ts, t.slack_user_msg_ts) AS slack_thread_ts,
           COALESCE(t.slack_bot_msg_ts, '') AS slack_status_msg_ts,
           t.status_message_generation AS message_generation,
           t.status_desired_text AS desired_text,
           t.status_desired_revision AS desired_revision,
           t.status_projected_revision AS projected_revision,
           t.status_projection_status AS projection_status,
           t.status_projection_attempts AS projection_attempts,
           t.status_projection_error AS projection_error,
           t.status_projection_next_attempt_ms AS projection_next_attempt_ms
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    WHERE t.status_projection_status='pending'
      AND (t.projection_mode='legacy' OR t.status_desired_text LIKE '<@%')
    ORDER BY t.id
  `).all() as TurnStatusProjectionRow[];
}

export function getTurnProgressStream(turnId: number): TurnProgressStreamRow | null {
  return db.query(`
    SELECT turn.id AS turn_id, session.slack_channel_id,
           COALESCE(turn.slack_reply_thread_ts, turn.slack_user_msg_ts) AS slack_thread_ts,
           turn.requested_by_user_id, turn.progress_stream_ts,
           turn.progress_stream_state, turn.progress_stream_error, turn.progress_activity_id,
           turn.stop_requested_at, turn.status AS turn_status
    FROM turns turn
    JOIN sessions session ON session.id=turn.session_id
    WHERE turn.id=? AND turn.projection_mode='agent'
  `).get(turnId) as TurnProgressStreamRow | null;
}

export function turnHasAmbiguousAgentProgressStart(turnId: number): boolean {
  // New starts commit a pending page atomically. No page means a historical
  // stream, whose create may already have reached Slack without an ack.
  return Boolean(db.query(`
    SELECT 1 FROM turns WHERE id=? AND projection_mode='agent'
      AND progress_stream_state='starting' AND progress_stream_ts IS NULL
      AND (NOT EXISTS (SELECT 1 FROM agent_progress_messages WHERE turn_id=turns.id)
        OR EXISTS (SELECT 1 FROM agent_progress_messages WHERE turn_id=turns.id AND creation_state<>'pending'))
  `).get(turnId));
}

export function restoreRetriedTurnProgressMessage(turnId: number, ownerInstanceId: string): TurnProgressStreamRow | null {
  // A retry owns the same native message. Its prior attempt's terminal fence
  // must end with that attempt; the persisted page proves the Slack identity.
  db.query(`UPDATE turns
    SET progress_stream_ts=(SELECT message_ts FROM agent_progress_messages WHERE turn_id=turns.id AND page_number=0),
        progress_stream_state='streaming', progress_terminal_requested=0,
        progress_stream_error=NULL
    WHERE id=? AND owner_instance_id=? AND status IN ('running', 'delivering')
      AND projection_mode='agent' AND dispatch_attempt>1 AND delivery_status<>'delivered'
      AND progress_stream_state IN ('not_started', 'starting') AND progress_stream_ts IS NULL
      AND EXISTS (SELECT 1 FROM agent_progress_messages
        WHERE turn_id=turns.id AND page_number=0 AND creation_state='posted' AND message_ts IS NOT NULL)
  `).run(turnId, ownerInstanceId);
  return getTurnProgressStream(turnId);
}

export function beginTurnProgressStream(turnId: number): TurnProgressStreamRow {
  const started = db.query(`
    UPDATE turns
    SET progress_stream_state='starting', progress_stream_error=NULL
    WHERE id=? AND projection_mode='agent' AND status='running'
      AND progress_stream_state='not_started' AND progress_stream_ts IS NULL
  `).run(turnId);
  if (started.changes !== 1) {
    throw new Error(`Turn ${turnId} cannot start an Agent progress stream from its current state.`);
  }
  return getTurnProgressStream(turnId)!;
}

export function recordTurnProgressStreamStarted(turnId: number, streamTs: string, activityId: string | null = null): TurnProgressStreamRow {
  const recorded = db.query(`
    UPDATE turns
    SET progress_stream_ts=?, progress_stream_state='streaming', progress_stream_error=NULL, progress_activity_id=?
    WHERE id=? AND projection_mode='agent' AND progress_stream_state='starting'
      AND progress_stream_ts IS NULL
  `).run(streamTs, activityId, turnId);
  if (recorded.changes !== 1) {
    throw new Error(`Turn ${turnId} lost ownership while recording its Agent progress stream.`);
  }
  return getTurnProgressStream(turnId)!;
}

export function recordTurnProgressActivity(turnId: number, streamTs: string, activityId: string | null) {
  const recorded = db.query(`
    UPDATE turns SET progress_activity_id=?
    WHERE id=? AND projection_mode='agent' AND progress_stream_ts=? AND progress_stream_state='streaming'
  `).run(activityId, turnId, streamTs);
  if (recorded.changes !== 1) throw new Error(`Turn ${turnId} no longer owns Agent stream ${streamTs}.`);
}

export function parkTurnProgressStream(turnId: number, error: string): TurnProgressStreamRow | null {
  db.query(`
    UPDATE turns
    SET progress_stream_state='parked', progress_stream_error=?
    WHERE id=? AND projection_mode='agent' AND progress_stream_state<>'stopped'
  `).run(error, turnId);
  return getTurnProgressStream(turnId);
}

export function requestTurnProgressStreamStop(turnId: number): TurnProgressStreamRow | null {
  db.query(`
    UPDATE turns
    SET progress_stream_state=CASE
          WHEN progress_stream_state IN ('streaming', 'parked') AND progress_stream_ts IS NOT NULL THEN 'stopping'
          ELSE progress_stream_state END,
        progress_stream_error=NULL
    WHERE id=? AND projection_mode='agent'
  `).run(turnId);
  return getTurnProgressStream(turnId);
}

export function markTurnProgressStreamStopped(turnId: number): TurnProgressStreamRow | null {
  db.query(`
    UPDATE turns
    SET progress_stream_state='stopped', progress_stream_error=NULL
    WHERE id=? AND projection_mode='agent'
      AND progress_stream_state IN ('streaming', 'stopping')
  `).run(turnId);
  return getTurnProgressStream(turnId);
}

export function turnStopWasRequested(turnId: number): boolean {
  const row = db.query("SELECT stop_requested_at FROM turns WHERE id=?")
    .get(turnId) as { stop_requested_at: string | null } | null;
  return Boolean(row?.stop_requested_at);
}

export function requestAgentStopForSession(input: {
  turnId: number;
  channel: string;
  threadTs: string;
  eventTs: string;
}): boolean {
  const timestamp = (value: string) => /^\d+\.\d{1,6}$/.test(value)
    ? BigInt(value.split(".")[0]!) * 1_000_000n + BigInt(value.split(".")[1]!.padEnd(6, "0")) : null;
  const eventTime = timestamp(input.eventTs);
  if (eventTime === null) return false;
  return db.transaction(() => {
    const turn = getTurnProgressStream(input.turnId);
    if (!turn || turn.slack_channel_id !== input.channel || turn.slack_thread_ts !== input.threadTs
      || turn.turn_status !== "running" || !turn.progress_stream_ts) return false;
    const started = timestamp(turn.progress_stream_ts);
    if (started === null || eventTime < started) return false;
    return db.query(`UPDATE turns SET stop_requested_at=COALESCE(stop_requested_at, CURRENT_TIMESTAMP),
      stop_input_cutoff=COALESCE(stop_input_cutoff,(SELECT max(id) FROM turns)) WHERE id=? AND status='running'`)
      .run(input.turnId).changes === 1;
  })();
}

export function cancelRunningTurnAndReleaseSession(
  turnId: number,
  ownerInstanceId: string | null,
  reason: string,
): boolean {
  return db.transaction(() => {
    const turn = db.query(`
      SELECT session_id FROM turns
      WHERE id=? AND status='running' AND owner_instance_id IS ?
    `).get(turnId, ownerInstanceId) as { session_id: number } | null;
    if (!turn) return false;
    db.query(`
      UPDATE turns
      SET status='cancelled', agent_text=?, ended_at=CURRENT_TIMESTAMP,
          owner_instance_id=NULL
      WHERE id=?
    `).run(reason, turnId);
    queueTurnReactionCleanup(turnId);
    db.query(`
      UPDATE sessions
      SET status=CASE WHEN status='archived' THEN status ELSE 'idle' END
      WHERE id=?
    `).run(turn.session_id);
    turnFactChanged(turnId,'terminal');
    return true;
  })();
}

export function requestSlackRootSummaryProjection(input: {
  channel: string;
  threadTs: string;
  turnId: number;
  text: string;
}): SlackRootSummaryProjectionRow {
  db.query(`
    INSERT INTO slack_root_summary_projections (
      slack_channel_id, slack_thread_ts, root_message_ts, desired_text,
      desired_turn_id, desired_revision, projection_status,
      historical_length_repair_attempted, comparison_ownership_repair_attempted
    ) VALUES (?, ?, ?, ?, ?, 1, 'pending', 1, 1)
    ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
      root_message_ts=excluded.root_message_ts,
      desired_text=excluded.desired_text,
      desired_turn_id=excluded.desired_turn_id,
      desired_revision=slack_root_summary_projections.desired_revision+1,
      projection_status='pending', projection_attempts=0,
      projection_error=NULL, projection_next_attempt_ms=0,
      projection_parked_at=NULL, historical_length_repair_attempted=1,
      comparison_ownership_repair_attempted=1,
      updated_at=CURRENT_TIMESTAMP
  `).run(input.channel, input.threadTs, input.threadTs, input.text, input.turnId);
  return getSlackRootSummaryProjection(input.channel, input.threadTs)!;
}

export function getSlackRootSummaryProjection(
  channel: string,
  threadTs: string,
): SlackRootSummaryProjectionRow | null {
  return db.query(`
    SELECT * FROM slack_root_summary_projections
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).get(channel, threadTs) as SlackRootSummaryProjectionRow | null;
}

export function claimSlackRootSummaryProjection(
  channel: string,
  threadTs: string,
  nowMs: number,
): SlackRootSummaryProjectionRow | null {
  const claimed = db.query(`
    UPDATE slack_root_summary_projections
    SET projection_status='sending', projection_attempts=projection_attempts+1,
        projection_error=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=? AND projection_status='pending'
      AND COALESCE(projection_next_attempt_ms, 0)<=?
  `).run(channel, threadTs, nowMs);
  return claimed.changes === 1 ? getSlackRootSummaryProjection(channel, threadTs) : null;
}

export function markSlackRootSummaryProjectionDelivered(
  channel: string,
  threadTs: string,
  revision: number,
) {
  db.query(`
    UPDATE slack_root_summary_projections
    SET projected_revision=MAX(projected_revision, ?),
        projection_status=CASE WHEN desired_revision=? THEN 'delivered' ELSE 'pending' END,
        projection_error=NULL, projection_next_attempt_ms=NULL,
        projection_parked_at=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, revision, channel, threadTs);
}

export function markSlackRootSummaryProjectionRetry(
  channel: string,
  threadTs: string,
  revision: number,
  error: string,
  nextAttemptMs: number,
) {
  db.query(`
    UPDATE slack_root_summary_projections
    SET projection_status=CASE WHEN desired_revision=? THEN 'pending' ELSE projection_status END,
        projection_error=?,
        projection_next_attempt_ms=CASE WHEN desired_revision=? THEN ? ELSE 0 END,
        updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, error, revision, nextAttemptMs, channel, threadTs);
}

export function rewriteSlackRootSummaryProjectionText(
  channel: string,
  threadTs: string,
  revision: number,
  text: string,
): boolean {
  return db.query(`
    UPDATE slack_root_summary_projections
    SET desired_text=?, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
      AND desired_revision=? AND projection_status='sending'
  `).run(text, channel, threadTs, revision).changes === 1;
}

export function parkSlackRootSummaryProjection(
  channel: string,
  threadTs: string,
  revision: number,
  error: string,
) {
  db.transaction(() => {
    db.query(`
      UPDATE slack_root_summary_projections
      SET projection_status=CASE WHEN desired_revision=? THEN 'parked' ELSE 'pending' END,
          projection_error=?, projection_next_attempt_ms=NULL,
          projection_parked_at=CASE WHEN desired_revision=? THEN CURRENT_TIMESTAMP ELSE NULL END,
          updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND slack_thread_ts=?
    `).run(revision, error, revision, channel, threadTs);
    const parked = getSlackRootSummaryProjection(channel, threadTs);
    if (parked?.projection_status !== "parked" || parked.desired_revision !== revision) return;
    const turn = db.query(`
      SELECT requested_by_user_id, delivery_status, projection_mode
      FROM turns WHERE id=?
    `).get(parked.desired_turn_id) as {
      requested_by_user_id: string | null;
      delivery_status: string;
      projection_mode: string;
    } | null;
    if (!turn?.requested_by_user_id || turn.delivery_status !== "delivered"
        || turn.projection_mode !== "agent") return;
    const notice = terminalProjectionFailureNotice(turn.requested_by_user_id, parked.desired_turn_id, {
      rootSummaryError: parked.projection_error || error,
    });
    if (getTurnStatusProjection(parked.desired_turn_id)?.desired_text !== notice) {
      requestTurnStatusProjection(parked.desired_turn_id, notice);
    }
  })();
}

export function recoverSlackRootSummaryProjectionClaims(): number {
  return db.query(`
    UPDATE slack_root_summary_projections
    SET projection_status='pending', projection_next_attempt_ms=0,
        projection_error='Root summary projection interrupted before completion.',
        updated_at=CURRENT_TIMESTAMP
    WHERE projection_status='sending'
  `).run().changes;
}

export function requeueParkedSlackRootSummaryLengthFailures(): SlackRootSummaryProjectionRow[] {
  return db.transaction(() => {
    const parked = db.query(`
      SELECT * FROM slack_root_summary_projections
      WHERE projection_status='parked'
        AND historical_length_repair_attempted=0
        AND INSTR(COALESCE(projection_error, ''), 'msg_too_long') > 0
      ORDER BY updated_at, slack_channel_id, slack_thread_ts
    `).all() as SlackRootSummaryProjectionRow[];
    if (parked.length === 0) return [];
    db.query(`
      UPDATE slack_root_summary_projections
      SET projection_status='pending', projection_attempts=0,
          projection_error=NULL, projection_next_attempt_ms=0,
          projection_parked_at=NULL, historical_length_repair_attempted=1,
          updated_at=CURRENT_TIMESTAMP
      WHERE projection_status='parked'
        AND historical_length_repair_attempted=0
        AND INSTR(COALESCE(projection_error, ''), 'msg_too_long') > 0
    `).run();
    return parked.map((row) => getSlackRootSummaryProjection(
      row.slack_channel_id,
      row.slack_thread_ts,
    )!);
  })();
}

export function requeueParkedComparisonRootOwnershipFailures(): SlackRootSummaryProjectionRow[] {
  return db.transaction(() => {
    const parked = db.query(`
      SELECT projection.* FROM slack_root_summary_projections projection
      JOIN comparison_requests comparison
        ON comparison.slack_channel_id=projection.slack_channel_id
       AND comparison.comparison_thread_ts=projection.slack_thread_ts
      WHERE projection.projection_status='parked'
        AND projection.comparison_ownership_repair_attempted=0
        AND INSTR(COALESCE(projection.projection_error, ''), 'cant_update_message') > 0
      ORDER BY projection.updated_at, projection.slack_channel_id, projection.slack_thread_ts
    `).all() as SlackRootSummaryProjectionRow[];
    for (const row of parked) {
      db.query(`
        UPDATE slack_root_summary_projections
        SET projection_status='pending', projection_attempts=0,
            projection_error=NULL, projection_next_attempt_ms=0,
            projection_parked_at=NULL, comparison_ownership_repair_attempted=1,
            updated_at=CURRENT_TIMESTAMP
        WHERE slack_channel_id=? AND slack_thread_ts=?
          AND projection_status='parked' AND comparison_ownership_repair_attempted=0
      `).run(row.slack_channel_id, row.slack_thread_ts);
    }
    return parked.map((row) => getSlackRootSummaryProjection(row.slack_channel_id, row.slack_thread_ts)!);
  })();
}

export function listPendingSlackRootSummaryProjections(): SlackRootSummaryProjectionRow[] {
  return db.query(`
    SELECT * FROM slack_root_summary_projections
    WHERE projection_status='pending'
    ORDER BY updated_at, slack_channel_id, slack_thread_ts
  `).all() as SlackRootSummaryProjectionRow[];
}

export function requestSlackAgentSessionStatusProjection(input: {
  channel: string;
  threadTs: string;
  initiatorUserId?: string;
  initialTitle?: string;
  status: SlackAgentSessionStatusProjectionRow["desired_status"];
}): SlackAgentSessionStatusProjectionRow {
  db.query(`
    INSERT INTO slack_agent_session_status_projections (
      slack_channel_id, slack_thread_ts, desired_status, initiator_user_id, initial_title,
      desired_revision, projection_status
    ) VALUES (?, ?, ?, ?, ?, 1, 'pending')
    ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
      desired_status=excluded.desired_status,
      initiator_user_id=COALESCE(slack_agent_session_status_projections.initiator_user_id, excluded.initiator_user_id),
      initial_title=COALESCE(slack_agent_session_status_projections.initial_title, excluded.initial_title),
      desired_revision=slack_agent_session_status_projections.desired_revision+1,
      projection_status='pending', projection_attempts=0,
      projection_error=NULL, projection_next_attempt_ms=0,
      projection_parked_at=NULL, updated_at=CURRENT_TIMESTAMP
  `).run(input.channel, input.threadTs, input.status, input.initiatorUserId ?? null, input.initialTitle ?? null);
  return getSlackAgentSessionStatusProjection(input.channel, input.threadTs)!;
}

export function getSlackAgentSessionStatusProjection(
  channel: string,
  threadTs: string,
): SlackAgentSessionStatusProjectionRow | null {
  return db.query(`
    SELECT * FROM slack_agent_session_status_projections
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).get(channel, threadTs) as SlackAgentSessionStatusProjectionRow | null;
}

export function claimSlackAgentSessionStatusProjection(
  channel: string,
  threadTs: string,
  nowMs: number,
): SlackAgentSessionStatusProjectionRow | null {
  const claimed = db.query(`
    UPDATE slack_agent_session_status_projections
    SET projection_status='sending', projection_attempts=projection_attempts+1,
        projection_error=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=? AND projection_status='pending'
      AND COALESCE(projection_next_attempt_ms, 0)<=?
  `).run(channel, threadTs, nowMs);
  return claimed.changes === 1 ? getSlackAgentSessionStatusProjection(channel, threadTs) : null;
}

export function markSlackAgentSessionStatusProjectionDelivered(
  channel: string,
  threadTs: string,
  revision: number,
) {
  db.query(`
    UPDATE slack_agent_session_status_projections
    SET projected_revision=MAX(projected_revision, ?),
        projection_status=CASE WHEN desired_revision=? THEN 'delivered' ELSE 'pending' END,
        projection_error=NULL, projection_next_attempt_ms=NULL,
        projection_parked_at=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, revision, channel, threadTs);
}

export function markSlackAgentSessionStatusProjectionRetry(
  channel: string,
  threadTs: string,
  revision: number,
  error: string,
  nextAttemptMs: number,
) {
  db.query(`
    UPDATE slack_agent_session_status_projections
    SET projection_status=CASE WHEN desired_revision=? THEN 'pending' ELSE projection_status END,
        projection_error=?,
        projection_next_attempt_ms=CASE WHEN desired_revision=? THEN ? ELSE 0 END,
        updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, error, revision, nextAttemptMs, channel, threadTs);
}

export function parkSlackAgentSessionStatusProjection(
  channel: string,
  threadTs: string,
  revision: number,
  error: string,
) {
  db.query(`
    UPDATE slack_agent_session_status_projections
    SET projection_status=CASE WHEN desired_revision=? THEN 'parked' ELSE 'pending' END,
        projection_error=?, projection_next_attempt_ms=NULL,
        projection_parked_at=CASE WHEN desired_revision=? THEN CURRENT_TIMESTAMP ELSE NULL END,
        updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, error, revision, channel, threadTs);
}

export function recoverSlackAgentSessionStatusProjectionClaims(): number {
  return db.query(`
    UPDATE slack_agent_session_status_projections
    SET projection_status='pending', projection_next_attempt_ms=0,
        projection_error='Agent session status projection interrupted before completion.',
        updated_at=CURRENT_TIMESTAMP
    WHERE projection_status='sending'
  `).run().changes;
}

export function listPendingSlackAgentSessionStatusProjections(): SlackAgentSessionStatusProjectionRow[] {
  return db.query(`
    SELECT * FROM slack_agent_session_status_projections
    WHERE projection_status='pending'
    ORDER BY updated_at, slack_channel_id, slack_thread_ts
  `).all() as SlackAgentSessionStatusProjectionRow[];
}

export function requestSlackAgentSessionTitleProjection(input: {
  channel: string;
  threadTs: string;
  title: string;
}): SlackAgentSessionTitleProjectionRow {
  const title = input.title.replace(/\s+/g, " ").trim();
  if (!title || Array.from(title).length > 200) {
    throw new Error("Agent session titles must contain 1-200 characters.");
  }
  db.query(`
    INSERT INTO slack_agent_session_title_projections (
      slack_channel_id, slack_thread_ts, desired_title, desired_revision, projection_status
    ) VALUES (?, ?, ?, 1, 'pending')
    ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
      desired_title=excluded.desired_title,
      desired_revision=slack_agent_session_title_projections.desired_revision+1,
      projection_status='pending', projection_attempts=0,
      projection_error=NULL, projection_next_attempt_ms=0,
      projection_parked_at=NULL, updated_at=CURRENT_TIMESTAMP
  `).run(input.channel, input.threadTs, title);
  return getSlackAgentSessionTitleProjection(input.channel, input.threadTs)!;
}

export function observeSlackAgentSessionTitle(input: {
  channel: string;
  threadTs: string;
  title: string;
}): SlackAgentSessionTitleProjectionRow {
  const title = input.title.replace(/\s+/g, " ").trim();
  if (!title || Array.from(title).length > 200) {
    throw new Error("Observed Agent session title must contain 1-200 characters.");
  }
  db.query(`
    INSERT INTO slack_agent_session_title_projections (
      slack_channel_id, slack_thread_ts, desired_title,
      desired_revision, projected_revision, projection_status
    ) VALUES (?, ?, ?, 1, 1, 'delivered')
    ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
      desired_title=excluded.desired_title,
      desired_revision=slack_agent_session_title_projections.desired_revision+1,
      projected_revision=slack_agent_session_title_projections.desired_revision+1,
      projection_status='delivered', projection_attempts=0,
      projection_error=NULL, projection_next_attempt_ms=NULL,
      projection_parked_at=NULL, updated_at=CURRENT_TIMESTAMP
  `).run(input.channel, input.threadTs, title);
  return getSlackAgentSessionTitleProjection(input.channel, input.threadTs)!;
}

export function getSlackAgentSessionTitleProjection(
  channel: string,
  threadTs: string,
): SlackAgentSessionTitleProjectionRow | null {
  return db.query(`
    SELECT * FROM slack_agent_session_title_projections
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).get(channel, threadTs) as SlackAgentSessionTitleProjectionRow | null;
}

export function claimSlackAgentSessionTitleProjection(
  channel: string,
  threadTs: string,
  nowMs: number,
): SlackAgentSessionTitleProjectionRow | null {
  const claimed = db.query(`
    UPDATE slack_agent_session_title_projections
    SET projection_status='sending', projection_attempts=projection_attempts+1,
        projection_error=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=? AND projection_status='pending'
      AND COALESCE(projection_next_attempt_ms, 0)<=?
  `).run(channel, threadTs, nowMs);
  return claimed.changes === 1 ? getSlackAgentSessionTitleProjection(channel, threadTs) : null;
}

export function markSlackAgentSessionTitleProjectionDelivered(
  channel: string,
  threadTs: string,
  revision: number,
) {
  db.query(`
    UPDATE slack_agent_session_title_projections
    SET projected_revision=MAX(projected_revision, ?),
        projection_status=CASE
          WHEN desired_revision<=MAX(projected_revision, ?) THEN 'delivered'
          ELSE 'pending'
        END,
        projection_error=NULL, projection_next_attempt_ms=NULL,
        projection_parked_at=NULL, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, revision, channel, threadTs);
}

export function markSlackAgentSessionTitleProjectionRetry(
  channel: string,
  threadTs: string,
  revision: number,
  error: string,
  nextAttemptMs: number,
) {
  db.query(`
    UPDATE slack_agent_session_title_projections
    SET projection_status=CASE WHEN desired_revision=? THEN 'pending' ELSE projection_status END,
        projection_error=?,
        projection_next_attempt_ms=CASE WHEN desired_revision=? THEN ? ELSE 0 END,
        updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, error, revision, nextAttemptMs, channel, threadTs);
}

export function parkSlackAgentSessionTitleProjection(
  channel: string,
  threadTs: string,
  revision: number,
  error: string,
) {
  db.query(`
    UPDATE slack_agent_session_title_projections
    SET projection_status=CASE WHEN desired_revision=? THEN 'parked' ELSE 'pending' END,
        projection_error=?, projection_next_attempt_ms=NULL,
        projection_parked_at=CASE WHEN desired_revision=? THEN CURRENT_TIMESTAMP ELSE NULL END,
        updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, error, revision, channel, threadTs);
}

export function recoverSlackAgentSessionTitleProjectionClaims(): number {
  return db.query(`
    UPDATE slack_agent_session_title_projections
    SET projection_status='pending', projection_next_attempt_ms=0,
        projection_error='Agent session title projection interrupted before completion.',
        updated_at=CURRENT_TIMESTAMP
    WHERE projection_status='sending'
  `).run().changes;
}

export function listPendingSlackAgentSessionTitleProjections(): SlackAgentSessionTitleProjectionRow[] {
  return db.query(`
    SELECT * FROM slack_agent_session_title_projections
    WHERE projection_status='pending'
    ORDER BY updated_at, slack_channel_id, slack_thread_ts
  `).all() as SlackAgentSessionTitleProjectionRow[];
}

type RawAgentSessionDashboardRow = Omit<AgentSessionDashboardRow, "title" | "activity" | "retryable"> & {
  projected_title: string | null;
  initial_title: string | null;
  first_request: string | null;
  progress_chunks_json: string | null;
  turn_kind: string | null;
  dispatch_failure_class: string | null;
  has_artifacts: number;
  unsafe_steering: number;
  artifact_batch_status: string | null;
  artifact_directory_path: string | null;
};

function latestDashboardActivity(chunksJson: string | null): string | null {
  if (!chunksJson) return null;
  try {
    const chunks = JSON.parse(chunksJson) as Array<{ type?: string; title?: string; status?: string }>;
    for (let index = chunks.length - 1; index >= 0; index -= 1) {
      const chunk = chunks[index];
      if (chunk?.type === "task_update" && chunk.status === "in_progress" && chunk.title?.trim()) {
        return chunk.title.trim();
      }
    }
  } catch {
    // A malformed progress snapshot must not make App Home unavailable.
  }
  return null;
}

function normalizeDashboardRow(row: RawAgentSessionDashboardRow): AgentSessionDashboardRow {
  const title = row.projected_title || row.initial_title || row.first_request || "Untitled session";
  const retryable = row.turn_status === "parked"
    && ["slack_user", "comparison"].includes(row.turn_kind || "")
    && row.session_status !== "archived"
    && row.dispatch_failure_class !== "parked_ambiguous"
    && Number(row.has_artifacts) === 0
    && Number(row.unsafe_steering) === 0
    && (!row.artifact_batch_status || row.artifact_batch_status === "collecting")
    && (!row.artifact_directory_path || artifactReservationIsEmpty(row.artifact_directory_path));
  return {
    session_id: row.session_id,
    slack_channel_id: row.slack_channel_id,
    slack_channel_name: row.slack_channel_name,
    slack_thread_ts: row.slack_thread_ts,
    provider_id: row.provider_id,
    provider_model: row.provider_model,
    agent_session_uuid: row.agent_session_uuid,
    session_status: row.session_status,
    title: title.replace(/\s+/g, " ").trim(),
    turn_id: row.turn_id,
    turn_status: row.turn_status,
    user_text: row.user_text,
    started_at: row.started_at,
    ended_at: row.ended_at,
    provider_duration_ms: row.provider_duration_ms,
    stop_requested_at: row.stop_requested_at,
    activity: latestDashboardActivity(row.progress_chunks_json),
    queued_turn_count: Number(row.queued_turn_count || 0),
    retryable,
    fork_provider_turn_id: row.fork_provider_turn_id,
  };
}

function queryAgentSessionDashboardRows(userId: string, sessionId?: number): AgentSessionDashboardRow[] {
  const sessionFilter = sessionId === undefined ? "" : "AND session.id=?";
  const limit = sessionId === undefined ? 12 : 1;
  const params = sessionId === undefined ? [userId, userId, limit] : [userId, userId, sessionId, limit];
  const rows = db.query(`
    WITH eligible_session AS (
      SELECT session.id AS session_id,
             session.slack_channel_id,
             COALESCE(channel.slack_channel_name, session.slack_channel_id) AS slack_channel_name,
             session.slack_thread_ts,
             session.provider_id,
             session.agent_session_uuid,
             session.status AS session_status,
             title.desired_title AS projected_title,
             agent_status.initial_title,
             (SELECT first_turn.user_text FROM turns first_turn
              WHERE first_turn.session_id=session.id ORDER BY first_turn.id LIMIT 1) AS first_request
      FROM sessions session
      LEFT JOIN channels channel ON channel.slack_channel_id=session.slack_channel_id
      LEFT JOIN slack_agent_session_status_projections agent_status
        ON agent_status.slack_channel_id=session.slack_channel_id
       AND agent_status.slack_thread_ts=session.slack_thread_ts
      LEFT JOIN slack_agent_session_title_projections title
        ON title.slack_channel_id=session.slack_channel_id
       AND title.slack_thread_ts=session.slack_thread_ts
      WHERE session.status<>'archived'
        AND EXISTS (SELECT 1 FROM turns visible_turn
                    WHERE visible_turn.session_id=session.id AND visible_turn.projection_mode='agent')
        AND (
          agent_status.initiator_user_id=?
          OR EXISTS (SELECT 1 FROM turns participant_turn
                     WHERE participant_turn.session_id=session.id
                       AND participant_turn.requested_by_user_id=?)
        )
        ${sessionFilter}
      ORDER BY
        CASE
          WHEN EXISTS (SELECT 1 FROM turns live_turn WHERE live_turn.session_id=session.id AND live_turn.status IN ('running', 'delivering')) THEN 0
          WHEN EXISTS (SELECT 1 FROM turns attention_turn WHERE attention_turn.session_id=session.id AND attention_turn.status IN ('parked', 'delivery_parked')) THEN 1
          WHEN EXISTS (SELECT 1 FROM turns queued_turn WHERE queued_turn.session_id=session.id AND queued_turn.status='queued') THEN 2
          ELSE 3
        END,
        COALESCE(session.last_turn_at, session.created_at) DESC,
        session.id DESC
      LIMIT ?
    ), ranked_turn AS (
      SELECT turn.*,
             ROW_NUMBER() OVER (
               PARTITION BY turn.session_id
               ORDER BY CASE
                 WHEN turn.status IN ('running', 'delivering') THEN 0
                 WHEN turn.status='queued' THEN 1
                 WHEN turn.status IN ('parked', 'delivery_parked') THEN 2
                 ELSE 3
               END, turn.id DESC
             ) AS dashboard_rank
      FROM turns turn JOIN eligible_session eligible ON eligible.session_id=turn.session_id
    )
    SELECT eligible.*,
           turn.id AS turn_id, turn.status AS turn_status, turn.user_text,
           turn.started_at, turn.ended_at, turn.provider_duration_ms,
           turn.stop_requested_at, turn.provider_model, turn.turn_kind,
           turn.dispatch_failure_class,
           EXISTS(SELECT 1 FROM turn_artifact_deliveries artifact WHERE artifact.turn_id=turn.id) AS has_artifacts,
           EXISTS(SELECT 1 FROM turn_steering_messages steering
                  WHERE steering.turn_id=turn.id AND steering.status IN ('sent', 'sending', 'ambiguous')) AS unsafe_steering,
           batch.status AS artifact_batch_status,
           batch.directory_path AS artifact_directory_path,
           (SELECT progress.chunks_json FROM agent_progress_messages progress
            WHERE progress.turn_id=turn.id ORDER BY progress.page_number DESC LIMIT 1) AS progress_chunks_json,
           (SELECT completed.provider_turn_id FROM turns completed
            WHERE completed.session_id=eligible.session_id
              AND completed.status='done'
              AND completed.provider_turn_id IS NOT NULL
            ORDER BY completed.id DESC LIMIT 1) AS fork_provider_turn_id,
           (SELECT COUNT(*) FROM turns queued WHERE queued.session_id=eligible.session_id AND queued.status='queued') AS queued_turn_count
    FROM eligible_session eligible
    LEFT JOIN ranked_turn turn ON turn.session_id=eligible.session_id AND turn.dashboard_rank=1
    LEFT JOIN turn_artifact_batches batch ON batch.turn_id=turn.id
    ORDER BY CASE
      WHEN turn.status IN ('running', 'delivering') THEN 0
      WHEN turn.status IN ('parked', 'delivery_parked') THEN 1
      WHEN turn.status='queued' THEN 2
      ELSE 3
    END, COALESCE(turn.ended_at, turn.started_at) DESC, eligible.session_id DESC
  `).all(...params) as RawAgentSessionDashboardRow[];
  return rows.map(normalizeDashboardRow);
}

export function listAgentSessionDashboardRows(userId: string): AgentSessionDashboardRow[] {
  return queryAgentSessionDashboardRows(userId);
}

export function getAgentSessionDashboardRowForUser(
  userId: string,
  sessionId: number,
): AgentSessionDashboardRow | null {
  return queryAgentSessionDashboardRows(userId, sessionId)[0] || null;
}

export function getAgentSessionDashboardUserForTurn(turnId: number): string | null {
  const row = db.query(`
    SELECT COALESCE(turn.requested_by_user_id, agent_status.initiator_user_id) AS user_id
    FROM turns turn JOIN sessions session ON session.id=turn.session_id
    LEFT JOIN slack_agent_session_status_projections agent_status
      ON agent_status.slack_channel_id=session.slack_channel_id
     AND agent_status.slack_thread_ts=session.slack_thread_ts
    WHERE turn.id=?
  `).get(turnId) as { user_id: string | null } | null;
  return row?.user_id || null;
}

export function sessionOwnsCompletedProviderTurn(sessionId: number, providerTurnId: string): boolean {
  return Boolean(db.query(`
    SELECT 1
    FROM turns
    WHERE session_id=? AND provider_turn_id=? AND status='done'
    LIMIT 1
  `).get(sessionId, providerTurnId));
}

export function getSlackThreadStatus(chanId: string, threadTs: string): SlackThreadStatusRow | null {
  return db.query(`SELECT * FROM slack_thread_statuses
                   WHERE slack_channel_id=? AND slack_thread_ts=?`)
    .get(chanId, threadTs) as SlackThreadStatusRow | null;
}

function findSlackThreadStatusAnchorTurnId(
  chanId: string,
  threadTs: string,
  statusMessageTs: string,
): number | null {
  if (!statusMessageTs) return null;
  const row = db.query(`
    SELECT t.id
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    LEFT JOIN channels channel ON channel.slack_channel_id=s.slack_channel_id
    LEFT JOIN slack_user_input_claims claim
      ON claim.slack_channel_id=s.slack_channel_id
     AND claim.slack_user_msg_ts=t.slack_user_msg_ts
    WHERE s.slack_channel_id=? AND t.slack_bot_msg_ts=?
      AND ${visibleSlackRootSql()}=?
    ORDER BY t.id ASC
    LIMIT 1
  `).get(
    chanId,
    statusMessageTs,
    threadTs,
  ) as { id: number } | null;
  return row?.id || null;
}

function resolveSlackThreadStatusAnchor(
  chanId: string,
  threadTs: string,
): SlackThreadStatusRow | null {
  const status = getSlackThreadStatus(chanId, threadTs);
  if (!status || status.anchor_turn_id || !status.slack_status_msg_ts) return status;
  const anchorTurnId = findSlackThreadStatusAnchorTurnId(
    chanId,
    threadTs,
    status.slack_status_msg_ts,
  );
  if (!anchorTurnId) return status;
  db.query(`
    UPDATE slack_thread_statuses
    SET anchor_turn_id=?, updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=? AND anchor_turn_id IS NULL
      AND slack_status_msg_ts=?
  `).run(anchorTurnId, chanId, threadTs, status.slack_status_msg_ts);
  return getSlackThreadStatus(chanId, threadTs);
}

export function backfillSlackThreadStatusAnchors(): number {
  return db.transaction(() => {
    const unresolved = db.query(`
      SELECT slack_channel_id, slack_thread_ts
      FROM slack_thread_statuses
      WHERE anchor_turn_id IS NULL AND slack_status_msg_ts <> ''
      ORDER BY slack_channel_id, slack_thread_ts
    `).all() as Array<{ slack_channel_id: string; slack_thread_ts: string }>;
    let resolved = 0;
    for (const row of unresolved) {
      if (resolveSlackThreadStatusAnchor(row.slack_channel_id, row.slack_thread_ts)?.anchor_turn_id) {
        resolved += 1;
      }
    }
    return resolved;
  })();
}

export function associateLegacyTurnsWithSlackThread(chanId: string, threadTs: string, messageTimestamps: string[]) {
  if (messageTimestamps.length === 0) return 0;
  return db.transaction(() => {
    let associated = 0;
    const updateTurn = db.query(`
      UPDATE turns SET slack_reply_thread_ts=?
      WHERE slack_reply_thread_ts IS NULL AND slack_user_msg_ts=?
        AND session_id IN (SELECT id FROM sessions WHERE slack_channel_id=?)
    `);
    const updateClaim = db.query(`
      UPDATE slack_user_input_claims SET reply_thread_ts=?
      WHERE reply_thread_ts IS NULL AND slack_channel_id=? AND slack_user_msg_ts=? AND kind='turn'
    `);
    for (const messageTs of messageTimestamps) {
      associated += updateTurn.run(threadTs, messageTs, chanId).changes;
      updateClaim.run(threadTs, chanId, messageTs);
      const turn = db.query(`SELECT t.id FROM turns t JOIN sessions s ON s.id=t.session_id
        WHERE s.slack_channel_id=? AND t.slack_user_msg_ts=?`).get(chanId, messageTs) as { id: number } | null;
      if (turn) refreshRouterSearchTurnIdentity(db, turn.id);
    }
    return associated;
  })();
}

export function findLegacySlackThreadStatusMessage(chanId: string, threadTs: string): string | null {
  const row = db.query(`
    SELECT t.slack_bot_msg_ts
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    LEFT JOIN channels channel ON channel.slack_channel_id=s.slack_channel_id
    LEFT JOIN slack_user_input_claims claim
      ON claim.slack_channel_id=s.slack_channel_id
     AND claim.slack_user_msg_ts=t.slack_user_msg_ts
    WHERE s.slack_channel_id=?
      AND ${visibleSlackRootSql()}=?
      AND t.slack_bot_msg_ts IS NOT NULL
    ORDER BY t.id ASC
    LIMIT 1
  `).get(chanId, threadTs) as { slack_bot_msg_ts: string } | null;
  return row?.slack_bot_msg_ts || null;
}

export function setSlackThreadStatusMessage(chanId: string, threadTs: string, statusMessageTs: string) {
  db.query(`
    INSERT INTO slack_thread_statuses (slack_channel_id, slack_thread_ts, slack_status_msg_ts)
    VALUES (?, ?, ?)
    ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
      slack_status_msg_ts=excluded.slack_status_msg_ts,
      updated_at=CURRENT_TIMESTAMP
  `).run(chanId, threadTs, statusMessageTs);
}

export function ensureSlackThreadStatusMessage(
  chanId: string,
  threadTs: string,
  statusMessageTs: string,
  anchorTurnId?: number | null,
) {
  db.query(`
    INSERT INTO slack_thread_statuses (
      slack_channel_id, slack_thread_ts, slack_status_msg_ts, anchor_turn_id
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
      slack_status_msg_ts=CASE
        WHEN slack_thread_statuses.slack_status_msg_ts='' THEN excluded.slack_status_msg_ts
        ELSE slack_thread_statuses.slack_status_msg_ts
      END,
      anchor_turn_id=COALESCE(slack_thread_statuses.anchor_turn_id, excluded.anchor_turn_id),
      updated_at=CURRENT_TIMESTAMP
  `).run(chanId, threadTs, statusMessageTs, anchorTurnId || null);
  return getSlackThreadStatus(chanId, threadTs)!;
}

export function requestSlackThreadStatusProjection(input: {
  channel: string;
  threadTs: string;
  text: string;
  turnId?: number | null;
  legacyMessageTs?: string | null;
}): SlackThreadStatusRow {
  return db.transaction(() => {
    db.query(`
      INSERT INTO slack_thread_statuses (
        slack_channel_id, slack_thread_ts, slack_status_msg_ts, desired_text,
        desired_turn_id, desired_revision, projection_status
      ) VALUES (?, ?, ?, ?, ?, 1, 'pending')
      ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
        slack_status_msg_ts=CASE
          WHEN slack_thread_statuses.slack_status_msg_ts='' THEN excluded.slack_status_msg_ts
          ELSE slack_thread_statuses.slack_status_msg_ts
        END,
        desired_text=excluded.desired_text,
        desired_turn_id=excluded.desired_turn_id,
        desired_revision=slack_thread_statuses.desired_revision+1,
        projection_status='pending',
        projection_attempts=0,
        projection_error=NULL,
        projection_next_attempt_ms=0,
        projection_parked_at=NULL,
        updated_at=CURRENT_TIMESTAMP
    `).run(
      input.channel,
      input.threadTs,
      input.legacyMessageTs || "",
      input.text,
      input.turnId || null,
    );
    return getSlackThreadStatus(input.channel, input.threadTs)!;
  })();
}

export function claimSlackThreadStatusProjection(
  chanId: string,
  threadTs: string,
  nowMs: number,
): SlackThreadStatusRow | null {
  return db.transaction(() => {
    resolveSlackThreadStatusAnchor(chanId, threadTs);
    const claimed = db.query(`
      UPDATE slack_thread_statuses
      SET projection_status='sending', projection_attempts=projection_attempts+1,
          projection_error=NULL, updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND slack_thread_ts=? AND projection_status='pending'
        AND COALESCE(projection_next_attempt_ms, 0) <= ?
    `).run(chanId, threadTs, nowMs);
    return claimed.changes === 1 ? getSlackThreadStatus(chanId, threadTs) : null;
  })();
}

export function recordSlackThreadStatusMessage(
  chanId: string,
  threadTs: string,
  generation: number,
  messageTs: string,
): SlackThreadStatusRow | null {
  return db.transaction(() => {
    const attached = db.query(`
      UPDATE slack_thread_statuses SET slack_status_msg_ts=?, updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND slack_thread_ts=? AND message_generation=?
        AND slack_status_msg_ts=''
    `).run(messageTs, chanId, threadTs, generation);
    if (attached.changes === 1) {
      const status = getSlackThreadStatus(chanId, threadTs);
      if (status?.anchor_turn_id) {
        db.query(`
          UPDATE turns SET slack_bot_msg_ts=?
          WHERE id=? AND slack_bot_msg_ts IS NULL
        `).run(messageTs, status.anchor_turn_id);
      }
    }
    return getSlackThreadStatus(chanId, threadTs);
  })();
}

export function replaceMissingSlackThreadStatusMessage(
  chanId: string,
  threadTs: string,
  generation: number,
  expectedMessageTs: string,
) {
  db.transaction(() => {
    const status = resolveSlackThreadStatusAnchor(chanId, threadTs);
    if (!status) return;
    const replaced = db.query(`
      UPDATE slack_thread_statuses
      SET slack_status_msg_ts='', message_generation=message_generation+1,
          projection_status='pending', projection_attempts=0, projection_error=NULL,
          projection_next_attempt_ms=0, projection_parked_at=NULL,
          updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND slack_thread_ts=? AND message_generation=?
        AND slack_status_msg_ts=?
    `).run(chanId, threadTs, generation, expectedMessageTs);
    if (replaced.changes !== 1 || !status.anchor_turn_id) return;
    db.query(`
      UPDATE turns
      SET slack_bot_msg_ts=NULL, status_message_generation=status_message_generation+1,
          status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
          status_projection_error=NULL, status_projection_next_attempt_ms=0,
          status_projection_parked_at=NULL
      WHERE id=? AND slack_bot_msg_ts=?
    `).run(status.anchor_turn_id, expectedMessageTs);
  })();
}

export function markSlackThreadStatusProjectionDelivered(
  chanId: string,
  threadTs: string,
  revision: number,
) {
  db.transaction(() => {
    db.query(`
      UPDATE slack_thread_statuses
      SET projected_revision=MAX(projected_revision, ?),
          projection_status=CASE WHEN desired_revision=? THEN 'delivered' ELSE 'pending' END,
          projection_error=NULL, projection_next_attempt_ms=NULL, projection_parked_at=NULL,
          updated_at=CURRENT_TIMESTAMP
      WHERE slack_channel_id=? AND slack_thread_ts=?
    `).run(revision, revision, chanId, threadTs);
  })();
}

export function markSlackThreadStatusProjectionRetry(
  chanId: string,
  threadTs: string,
  revision: number,
  error: string,
  nextAttemptMs: number,
) {
  db.query(`
    UPDATE slack_thread_statuses
    SET projection_status=CASE WHEN desired_revision=? THEN 'pending' ELSE projection_status END,
        projection_error=?,
        projection_next_attempt_ms=CASE WHEN desired_revision=? THEN ? ELSE 0 END,
        updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, error, revision, nextAttemptMs, chanId, threadTs);
}

export function parkSlackThreadStatusProjection(
  chanId: string,
  threadTs: string,
  revision: number,
  error: string,
) {
  db.query(`
    UPDATE slack_thread_statuses
    SET projection_status=CASE WHEN desired_revision=? THEN 'parked' ELSE 'pending' END,
        projection_error=?, projection_next_attempt_ms=NULL,
        projection_parked_at=CASE WHEN desired_revision=? THEN CURRENT_TIMESTAMP ELSE NULL END,
        updated_at=CURRENT_TIMESTAMP
    WHERE slack_channel_id=? AND slack_thread_ts=?
  `).run(revision, error, revision, chanId, threadTs);
}

export function parkSlackThreadStatusProjectionAfterFailure(input: {
  channel: string;
  threadTs: string;
  turnId: number;
  text: string;
  error: string;
}) {
  db.query(`
    INSERT INTO slack_thread_statuses (
      slack_channel_id, slack_thread_ts, slack_status_msg_ts, desired_text,
      desired_turn_id, desired_revision, projection_status, projection_error,
      projection_next_attempt_ms, projection_parked_at
    ) VALUES (?, ?, '', ?, ?, 1, 'parked', ?, NULL, CURRENT_TIMESTAMP)
    ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
      desired_text=excluded.desired_text,
      desired_turn_id=excluded.desired_turn_id,
      desired_revision=slack_thread_statuses.desired_revision+1,
      projection_status='parked', projection_error=excluded.projection_error,
      projection_next_attempt_ms=NULL, projection_parked_at=CURRENT_TIMESTAMP,
      updated_at=CURRENT_TIMESTAMP
  `).run(input.channel, input.threadTs, input.text, input.turnId, input.error);
  return getSlackThreadStatus(input.channel, input.threadTs)!;
}

export function recoverSlackThreadStatusProjectionClaims() {
  return db.query(`
    UPDATE slack_thread_statuses
    SET projection_status='pending', projection_next_attempt_ms=0,
        projection_error='Status projection interrupted before completion.',
        updated_at=CURRENT_TIMESTAMP
    WHERE projection_status='sending'
  `).run().changes;
}

export function listPendingSlackThreadStatusProjections(): SlackThreadStatusRow[] {
  return db.query(`
    SELECT * FROM slack_thread_statuses
    WHERE projection_status='pending'
    ORDER BY updated_at, slack_channel_id, slack_thread_ts
  `).all() as SlackThreadStatusRow[];
}

export function listSlackThreadResponses(chanId: string, threadTs: string): SlackThreadResponseRow[] {
  return db.query(`
    SELECT t.id AS turn_id, t.user_text, t.response_tldr, t.agent_text
    FROM turns t
    JOIN sessions s ON s.id=t.session_id
    LEFT JOIN channels channel ON channel.slack_channel_id=s.slack_channel_id
    LEFT JOIN slack_user_input_claims claim
      ON claim.slack_channel_id=s.slack_channel_id
     AND claim.slack_user_msg_ts=t.slack_user_msg_ts
    WHERE s.slack_channel_id=?
      AND ${visibleSlackRootSql()}=?
      AND t.status='done' AND t.delivery_status IN ('delivered', 'not_ready')
    ORDER BY t.id ASC
  `).all(chanId, threadTs) as SlackThreadResponseRow[];
}

export function getSlackRootRequestText(chanId: string, threadTs: string): string | null {
  const row = db.query(`
    SELECT turn.user_text
    FROM turns turn
    JOIN sessions session ON session.id=turn.session_id
    WHERE session.slack_channel_id=?
      AND turn.turn_kind<>'machine_alert'
      AND turn.slack_user_msg_ts=?
      AND COALESCE(turn.slack_reply_thread_ts, turn.slack_user_msg_ts)=?
    ORDER BY turn.id ASC
    LIMIT 1
  `).get(chanId, threadTs, threadTs) as { user_text: string } | null;
  return row?.user_text || null;
}

export function advanceSlackThreadSummary(input: {
  channel: string;
  threadTs: string;
  statusMessageTs: string;
  turnId: number;
  tldr: string;
}): SlackThreadStatusRow {
  db.query(`
    INSERT INTO slack_thread_statuses (
      slack_channel_id, slack_thread_ts, slack_status_msg_ts, thread_tldr, summary_through_turn_id
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(slack_channel_id, slack_thread_ts) DO UPDATE SET
      thread_tldr=excluded.thread_tldr,
      summary_through_turn_id=excluded.summary_through_turn_id,
      updated_at=CURRENT_TIMESTAMP
    WHERE slack_thread_statuses.summary_through_turn_id IS NULL
       OR slack_thread_statuses.summary_through_turn_id < excluded.summary_through_turn_id
  `).run(input.channel, input.threadTs, input.statusMessageTs, input.tldr, input.turnId);
  return getSlackThreadStatus(input.channel, input.threadTs)!;
}

export function finishTurn(turnId: number, status: "done" | "error" | "cancelled", agentText: string | null) {
  db.transaction(() => {
    db.query("UPDATE turns SET status=?, agent_text=?, ended_at=CURRENT_TIMESTAMP WHERE id=?")
      .run(status, agentText, turnId);
    queueTurnReactionCleanup(turnId);
    turnFactChanged(turnId,'terminal');
  })();
}

export function failRunningTurnAndReleaseSession(
  turnId: number,
  ownerInstanceId: string,
  error: string,
  terminalStatusText?: string,
  afterFailure?: () => void,
): boolean {
  return db.transaction(() => {
    const turn = db.query(`
      SELECT session_id FROM turns
      WHERE id=? AND status='running' AND owner_instance_id=?
    `).get(turnId, ownerInstanceId) as { session_id: number } | null;
    if (!turn) return false;

    if (terminalStatusText) {
      db.query(`
        UPDATE turns
        SET status='error', agent_text=?, ended_at=CURRENT_TIMESTAMP, owner_instance_id=NULL,
            status_desired_text=?, status_desired_revision=status_desired_revision+1,
            status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
            status_projection_error=NULL, status_projection_next_attempt_ms=0,
            status_projection_parked_at=NULL
        WHERE id=?
      `).run(error, terminalStatusText, turnId);
    } else {
      db.query(`
        UPDATE turns
        SET status='error', agent_text=?, ended_at=CURRENT_TIMESTAMP, owner_instance_id=NULL
        WHERE id=?
      `).run(error, turnId);
    }
    queueTurnReactionCleanup(turnId);
    db.query(`UPDATE sessions
              SET status=CASE WHEN status='archived' THEN status ELSE 'error' END
              WHERE id=?`).run(turn.session_id);
    afterFailure?.();
    turnFactChanged(turnId,'terminal');
    return true;
  })();
}

export function markTurnDelivering(
  turnId: number,
  agentText: string,
  outboundText = agentText,
  chunkCount = 1,
  responseTldr: string | null = null,
  providerDurationMs?: number,
) {
  const durationMs = typeof providerDurationMs === "number" && Number.isSafeInteger(providerDurationMs) && providerDurationMs >= 0
    ? providerDurationMs : null;
  return db.transaction(() => {
    const transition = db.query(`UPDATE turns SET status='delivering', agent_text=?, outbound_text=?, response_tldr=?, provider_duration_ms=?, delivery_status='pending',
              delivery_error=NULL WHERE id=? AND status='running' AND stop_requested_at IS NULL`)
      .run(agentText, outboundText, responseTldr, durationMs, turnId);
    if (transition.changes !== 1) return false;
    for (let index = 0; index < chunkCount; index += 1) {
      db.query("INSERT OR IGNORE INTO turn_delivery_chunks (turn_id, chunk_index) VALUES (?, ?)").run(turnId, index);
    }
    return true;
  })();
}

export function deliveredChunkIndexes(turnId: number): Set<number> {
  return new Set((db.query("SELECT chunk_index FROM turn_delivery_chunks WHERE turn_id=? AND delivered_at IS NOT NULL")
    .all(turnId) as any[]).map((row) => Number(row.chunk_index)));
}

export function prepareTurnReplyReplacement(turnId: number, channelId: string, routerChannelId: string | null): string | null {
  if (channelId !== routerChannelId) return null;
  return db.transaction(() => {
    const turn = db.query(`SELECT t.projection_mode, t.progress_stream_state, t.delivery_attempts,
        chunk.replace_message_ts, chunk.delivered_at
      FROM turns t JOIN sessions s ON s.id=t.session_id
      JOIN turn_delivery_chunks chunk ON chunk.turn_id=t.id AND chunk.chunk_index=0
      WHERE t.id=? AND s.slack_channel_id=? AND t.status='delivering'`)
      .get(turnId, channelId) as {
        projection_mode: string; progress_stream_state: string; delivery_attempts: number;
        replace_message_ts: string | null; delivered_at: string | null;
      } | null;
    if (!turn || turn.delivered_at || turn.projection_mode !== "agent") return null;
    if (turn.progress_stream_state !== "stopped") throw new Error("Response replacement requires finalized progress.");
    if (turn.replace_message_ts) return turn.replace_message_ts;
    // Historical delivery attempts without a saved update target retain their post identity.
    if (turn.delivery_attempts !== 0) return null;
    const page = db.query(`SELECT message_ts FROM agent_progress_messages
      WHERE turn_id=? ORDER BY page_number DESC LIMIT 1`).get(turnId) as { message_ts: string | null } | null;
    if (!page?.message_ts) return null;
    db.query(`UPDATE turn_delivery_chunks SET replace_message_ts=? WHERE turn_id=? AND chunk_index=0 AND delivered_at IS NULL`)
      .run(page.message_ts, turnId);
    return page.message_ts;
  })();
}

export function markDeliveryChunkDelivered(turnId: number, chunkIndex: number, slackTs: string | null) {
  db.query(`UPDATE turn_delivery_chunks SET slack_ts=?, delivered_at=CURRENT_TIMESTAMP
            WHERE turn_id=? AND chunk_index=? AND delivered_at IS NULL`).run(slackTs, turnId, chunkIndex);
}

export function recordDeliveryAttempt(turnId: number, error: string | null) {
  db.query(`UPDATE turns SET delivery_attempts=delivery_attempts+1, delivery_error=?
            WHERE id=? AND status='delivering'`).run(error, turnId);
}

export function markTurnResponseDelivered(turnId: number): SlackThreadStatusRow | null {
  return db.transaction(() => {
    const turn = db.query(`
      SELECT t.session_id, t.turn_kind, t.slack_user_msg_ts, t.slack_reply_thread_ts, t.slack_bot_msg_ts, t.response_tldr,
             s.slack_channel_id, s.slack_thread_ts
      FROM turns t
      JOIN sessions s ON s.id=t.session_id
      WHERE t.id=? AND t.status='delivering'
    `).get(turnId) as any;
    if (!turn) return null;
    db.query(`UPDATE turns SET delivery_status='delivered', delivered_at=COALESCE(delivered_at, CURRENT_TIMESTAMP),
              delivery_error=NULL WHERE id=?`).run(turnId);
    if (turn.turn_kind === 'native') { executionChanged(); return null; }
    projectRouterSearchSource(db, "delivered_tldr", turnId);
    const visibleThreadTs = turn.slack_reply_thread_ts || turn.slack_user_msg_ts;
    const threadStatus = getSlackThreadStatus(turn.slack_channel_id, visibleThreadTs);
    if (!threadStatus?.slack_status_msg_ts || !turn.response_tldr) return null;
    return advanceSlackThreadSummary({
      channel: turn.slack_channel_id,
      threadTs: visibleThreadTs,
      statusMessageTs: threadStatus.slack_status_msg_ts,
      turnId,
      tldr: turn.response_tldr,
    });
  })();
}

export function finishDeliveredTurn(turnId: number): boolean {
  return db.transaction(() => {
    const turn = db.query(`SELECT session_id FROM turns
      WHERE id=? AND status='delivering' AND delivery_status='delivered'`).get(turnId) as any;
    if (!turn) return false;
    db.query(`UPDATE turns SET status='done', ended_at=CURRENT_TIMESTAMP, owner_instance_id=NULL
              WHERE id=?`).run(turnId);
    db.query(`UPDATE comparison_requests
              SET status='done', error=NULL, updated_at=CURRENT_TIMESTAMP
              WHERE turn_id=? AND status IN ('claimed', 'running')`).run(turnId);
    queueTurnReactionCleanup(turnId);
    db.query("UPDATE sessions SET status=CASE WHEN status='archived' THEN status ELSE 'idle' END WHERE id=?").run(turn.session_id);
    turnFactChanged(turnId,'terminal');
    return true;
  })();
}

export function markTurnDeliveryFailed(turnId: number, error: string) {
  db.query(`UPDATE turns SET delivery_status='pending', delivery_error=?
            WHERE id=? AND status='delivering'`).run(error, turnId);
}

export function parkTurnDelivery(
  turnId: number,
  ownerInstanceId: string,
  terminalStatusText: string,
  error: string | null = null,
): boolean {
  return db.transaction(() => {
    const turn = db.query(`SELECT session_id FROM turns WHERE id=? AND status='delivering'
      AND owner_instance_id=?`).get(turnId, ownerInstanceId) as any;
    if (!turn) return false;
    db.query(`UPDATE turns SET status='delivery_parked', delivery_status='parked', delivery_error=COALESCE(?, delivery_error),
      ended_at=CURRENT_TIMESTAMP, owner_instance_id=NULL WHERE id=?`).run(error, turnId);
    db.query(`
      UPDATE turns
      SET status_desired_text=?, status_desired_revision=status_desired_revision+1,
          status_projection_status=CASE WHEN turn_kind='native' THEN 'not_needed' ELSE 'pending' END, status_projection_attempts=0,
          status_projection_error=NULL, status_projection_next_attempt_ms=0,
          status_projection_parked_at=NULL
      WHERE id=?
    `).run(terminalStatusText, turnId);
    queueTurnReactionCleanup(turnId);
    db.query("UPDATE sessions SET status=CASE WHEN status='archived' THEN status ELSE 'idle' END WHERE id=?").run(turn.session_id);
    turnFactChanged(turnId,'terminal');
    return true;
  })();
}

export function relinquishTurnDelivery(turnId: number, ownerInstanceId: string): boolean {
  return db.query(`UPDATE turns SET owner_instance_id=NULL,
      delivery_status=CASE WHEN delivery_status='delivered' THEN 'delivered' ELSE 'pending' END
    WHERE id=? AND status='delivering' AND owner_instance_id=?`).run(turnId, ownerInstanceId).changes === 1;
}

export function setSessionStatus(sessionId: number, status: "idle" | "running" | "error" | "archived") {
  db.query("UPDATE sessions SET status=? WHERE id=?").run(status, sessionId);
}
