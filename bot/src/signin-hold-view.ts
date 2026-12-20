import type {Database} from 'bun:sqlite';
import {noticeTime} from './notice-time';

/**
 * Why a Claude session is held for a sign-in, read without any model and without the mutable owner
 * ledger, so the session view, the sidebar card, the message receipt and the request standing all
 * say the same thing. On Dec 2 2026 both server logins reached their time limit at 9:00 and every
 * held session showed a bare "waiting" until 2:15 PM; at 1:33 PM he asked "Why am I … waiting?".
 * The owner writes these tables in `signin-hold.ts`; nothing here writes.
 */
export type SessionSignInHold=Readonly<{kind:'signin';provider:'claude-code';account:string|null;
  since:string;sinceLocal:string;saved:true;next:string}>;

export const SIGNIN_HOLD_SCHEMA=`
  CREATE TABLE IF NOT EXISTS signin_episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    drill_id TEXT NOT NULL DEFAULT '',
    started_at_ms INTEGER NOT NULL,
    account TEXT,
    definitive INTEGER NOT NULL DEFAULT 0,
    blocked_since_ms INTEGER,
    notice_event_id TEXT,
    outage_event_id TEXT,
    outage_account TEXT,
    resolved_at_ms INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS signin_episode_open ON signin_episodes(provider,drill_id) WHERE resolved_at_ms IS NULL;
  CREATE TABLE IF NOT EXISTS signin_held_turns (
    turn_id INTEGER PRIMARY KEY,
    episode_id INTEGER NOT NULL REFERENCES signin_episodes(id),
    dispatch_attempt INTEGER NOT NULL,
    account TEXT,
    zero_work INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS signin_held_episode ON signin_held_turns(episode_id);
  CREATE TABLE IF NOT EXISTS signin_refusals (
    account TEXT PRIMARY KEY,
    at_ms INTEGER NOT NULL,
    definitive INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS signin_drills (
    id TEXT PRIMARY KEY,
    session_ids_json TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    until_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    ended_by TEXT
  );
  CREATE INDEX IF NOT EXISTS signin_drill_open ON signin_drills(until_ms) WHERE ended_at_ms IS NULL;
  CREATE TABLE IF NOT EXISTS signin_hold_marks (
    session_id INTEGER PRIMARY KEY,
    mark TEXT NOT NULL
  );
`;

/** The Mac session authorized to run provider sign-in in the saved browser. */
export const SIGNIN_WORKER = { peer: "mac", address: "session:WzIsMTAwLDFd" } as const;

/** The request one renewal notice becomes; the Mac's answer is found again by this name. */
export function signInWorkerActionId(key:string):string {
  return key.replace(/[^A-Za-z0-9_-]/g,'-').slice(0,100);
}

/** Whether a request is one of Concierge's own renewals sent to the Mac's browser agent. */
export const isSignInRenewalAction=(actionId:string)=>/^(?:claude|codex)-signin-/.test(actionId);

/** A renewal handed over or recorded this recently, with no request row yet, is still on its way. */
const ON_ITS_WAY_MS=2*60_000;
/** A notice nobody has delivered is on its way only this long. */
const PENDING_NOTICE_MS=30*60_000;

export type RenewalState='with_mac'|'queued_offline'|'overdue'|'failed'|'none';

/** Where the automatic renewal of one Claude account stands, from the retained notice and its request. */
export function claudeRenewalState(source:Database,account:string,sinceMs:number,nowMs:number):RenewalState {
  try {
    const prefix=`claude-signin:${account}:`,action=signInWorkerActionId(prefix),range=[action,`${action}~`] as const;
    const peer=source.query(`SELECT status,due_at_ms,overdue_at_ms FROM session_peer_requests
      WHERE outcome IS NULL AND action_id>=? AND action_id<? ORDER BY created_at_ms DESC LIMIT 1`).get(...range) as
      {status:string;due_at_ms:number;overdue_at_ms:number|null}|null;
    if(peer)return peer.status==='queued_offline'?'queued_offline':peer.overdue_at_ms!==null||peer.due_at_ms<=nowMs?'overdue':'with_mac';
    const external=source.query(`SELECT created_at_ms FROM session_external_requests
      WHERE agent_name='signin-renewal' AND outcome IS NULL AND action_id>=? AND action_id<? ORDER BY created_at_ms DESC LIMIT 1`).get(...range) as
      {created_at_ms:number}|null;
    if(external)return nowMs-external.created_at_ms>PENDING_NOTICE_MS?'overdue':'with_mac';
    const failed=source.query(`SELECT 1 FROM session_peer_requests WHERE outcome IN ('failed','decision_needed') AND action_id>=? AND action_id<? AND created_at_ms>=?
      UNION ALL SELECT 1 FROM session_external_requests WHERE agent_name='signin-renewal' AND outcome IN ('failed','decision_needed') AND action_id>=? AND action_id<? AND created_at_ms>=? LIMIT 1`)
      .get(...range,sinceMs-PENDING_NOTICE_MS,...range,sinceMs-PENDING_NOTICE_MS);
    if(failed)return 'failed';
    const notice=source.query(`SELECT delivered_input_id,created_at_ms FROM repair_notices
      WHERE key>=? AND key<? AND resolved_at_ms IS NULL ORDER BY created_at_ms DESC LIMIT 1`).get(prefix,`${prefix}~`) as
      {delivered_input_id:string|null;created_at_ms:number}|null;
    if(notice&&nowMs-notice.created_at_ms<(notice.delivered_input_id===null?PENDING_NOTICE_MS:ON_ITS_WAY_MS))return 'with_mac';
    return 'none';
  } catch { return 'none'; }
}

/** The machine as thnkr.ing Accounts names its row. */
export const signInMachineRow=()=>process.platform==='darwin'?'your Mac':'This server';

export const signInOnlyHe=(account:string|null)=>`Sign in to ${account??'the Claude account'} on ${signInMachineRow()} in thnkr.ing Accounts.`;

export type SignInDrill={id:string;session_ids_json:string;started_at_ms:number;until_ms:number;ended_at_ms:number|null};

/** The hold on one Claude session, from its first queued sign-in wait and that episode's start. */
export function signInHoldView(source:Database,sessionId:number,providerId:string|null,nowMs:number):SessionSignInHold|null {
  if(providerId!=='claude-code')return null;
  const turn=source.query(`SELECT id FROM turns WHERE session_id=? AND status='queued' AND dispatch_failure_class='auth_wait'
    ORDER BY queue_priority DESC,id LIMIT 1`).get(sessionId) as {id:number}|null;
  if(!turn)return null;
  let episode:{started_at_ms:number;account:string|null;drill_id:string}|null,held:{account:string|null}|null;
  try {
    held=source.query('SELECT account FROM signin_held_turns WHERE turn_id=?').get(turn.id) as {account:string|null}|null;
    episode=(source.query(`SELECT episode.started_at_ms,episode.account,episode.drill_id FROM signin_held_turns held
      JOIN signin_episodes episode ON episode.id=held.episode_id WHERE held.turn_id=? AND episode.resolved_at_ms IS NULL`).get(turn.id)
      ??source.query(`SELECT started_at_ms,account,drill_id FROM signin_episodes WHERE provider='claude-code' AND drill_id='' AND resolved_at_ms IS NULL`).get()) as typeof episode;
  } catch { return null; }
  if(!episode)return null;
  const base={kind:'signin' as const,provider:'claude-code' as const,since:new Date(episode.started_at_ms).toISOString(),
    sinceLocal:noticeTime(source,episode.started_at_ms),saved:true as const};
  if(episode.drill_id){
    const drill=source.query('SELECT until_ms FROM signin_drills WHERE id=?').get(episode.drill_id) as {until_ms:number}|null;
    return {...base,account:null,next:`This is a sign-in drill, so nothing needs signing in. It ends by ${noticeTime(source,drill?.until_ms??nowMs)}.`};
  }
  const account=held?.account??episode.account;
  const renewing=!!account&&claudeRenewalState(source,account,episode.started_at_ms,nowMs)==='with_mac';
  return {...base,account,next:renewing?'Concierge is renewing it automatically through your Mac.':signInOnlyHe(account)};
}

/** The one sentence a held message, a receipt or a request says. `saved` names whose words are kept. */
export function signInHoldSentence(hold:SessionSignInHold,saved='Your message'):string {
  return `Claude sign-in required since ${hold.sinceLocal} for ${hold.account??'the Claude account'}. ${saved} is saved and starts automatically after sign-in. ${hold.next}`;
}
