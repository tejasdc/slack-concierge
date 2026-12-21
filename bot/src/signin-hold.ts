import {db,getSessionById,releaseAuthHeldWork,type SessionRow} from './state';
import {recordSessionEvent,sessionMetadata} from './session-inputs';
import {canTakeAnyWork} from './account-authority';
import {listProfiles} from './provider-accounts';
import {providerAccountUsage} from './provider-account-usage';
import {holdsInbox} from './inbox-session-pin';
import {noticeTime} from './notice-time';
import {log} from './log';
import type {SignInDrill} from './signin-hold-view';

/**
 * The owner's record of provider sign-in outages (docs/architecture/PROVIDER-USAGE.md#sign-in-holds).
 *
 * One **episode** per provider runs from the first refusal to the first real authenticated turn, so
 * a release that turns out to be wrong re-holds inside the same episode and never rings him again.
 * Before 2026-12-02 the "episode" was named after the oldest held turn and was declared over at
 * release time, which said "restored" before anything had run. A drill is an episode of its own,
 * keyed by the drill, so it can never close or open a real one.
 */
export type SignInEpisode={id:number;provider:string;drill_id:string;started_at_ms:number;account:string|null;
  definitive:number;blocked_since_ms:number|null;notice_event_id:string|null;outage_event_id:string|null;
  outage_account:string|null;resolved_at_ms:number|null};

/** A drill is a short rehearsal; longer than this is an outage he did not ask for. */
export const MAX_DRILL_MINUTES=30;

type Listener=()=>void;
let listener:Listener|null=null;
/** The watch registers here, so the paths that learn of a refusal can run it at once without importing it. */
export function onSignInHoldChange(next:Listener|null):void{listener=next;}
export function kickSignInHold():void{listener?.();}

export function openEpisode(provider:string,drillId=''):SignInEpisode|null {
  return db.query('SELECT * FROM signin_episodes WHERE provider=? AND drill_id=? AND resolved_at_ms IS NULL')
    .get(provider,drillId) as SignInEpisode|null;
}
export function openEpisodes():SignInEpisode[] {
  return db.query('SELECT * FROM signin_episodes WHERE resolved_at_ms IS NULL ORDER BY id').all() as SignInEpisode[];
}

/** Records one held turn into the provider's open episode, opening it if this is the first. */
export function noteSignInHeld(input:{provider:string;turnId:number;account:string|null;
  definitive?:boolean;zeroWork?:boolean;drill?:string;nowMs?:number}):{episode:SignInEpisode;opened:boolean} {
  const now=input.nowMs??Date.now(),drill=input.drill??'';
  return db.transaction(()=>{
    let episode=openEpisode(input.provider,drill),opened=false;
    if(!episode){
      db.query('INSERT INTO signin_episodes(provider,drill_id,started_at_ms,account,definitive) VALUES(?,?,?,?,?)')
        .run(input.provider,drill,now,input.account,input.definitive?1:0);
      episode=openEpisode(input.provider,drill)!;opened=true;
    } else if((input.definitive&&!episode.definitive)||(!episode.account&&input.account)){
      db.query('UPDATE signin_episodes SET definitive=max(definitive,?),account=coalesce(account,?) WHERE id=?')
        .run(input.definitive?1:0,input.account,episode.id);
      episode=openEpisode(input.provider,drill)!;
    }
    const attempt=(db.query('SELECT dispatch_attempt FROM turns WHERE id=?').get(input.turnId) as {dispatch_attempt:number}|null)?.dispatch_attempt??0;
    // The zero-work proof is only ever added for the attempt it describes.
    db.query(`INSERT INTO signin_held_turns(turn_id,episode_id,dispatch_attempt,account,zero_work) VALUES(?,?,?,?,?)
      ON CONFLICT(turn_id) DO UPDATE SET episode_id=excluded.episode_id,account=coalesce(excluded.account,account),
        zero_work=CASE WHEN excluded.dispatch_attempt=dispatch_attempt THEN max(zero_work,excluded.zero_work) ELSE excluded.zero_work END,
        dispatch_attempt=excluded.dispatch_attempt`)
      .run(input.turnId,episode.id,attempt,input.account,input.zeroWork?1:0);
    if(input.provider==='claude-code'&&input.account&&!drill)
      db.query(`INSERT INTO signin_refusals(account,at_ms,definitive) VALUES(?,?,?)
        ON CONFLICT(account) DO UPDATE SET at_ms=excluded.at_ms,definitive=max(definitive,excluded.definitive)`)
        .run(input.account,now,input.definitive?1:0);
    return {episode,opened};
  }).immediate();
}

/** What one refused attempt is known to have done. Anything not shown to be nothing counts as work. */
export type AttemptEvidence=Readonly<{toolsUsed:number;observedTools:number;assistantOutput:boolean;artifacts:boolean;
  unsafeSteering:boolean;admissionIntended:boolean;terminalConfirmed:boolean}>;

/** True only when a refused attempt ran no tool, said nothing, left no artifact and is known to have ended. */
export function attemptDidNoWork(evidence:AttemptEvidence):boolean {
  return evidence.toolsUsed===0&&evidence.observedTools===0&&!evidence.assistantOutput&&!evidence.artifacts&&!evidence.unsafeSteering
    &&(!evidence.admissionIntended||evidence.terminalConfirmed);
}

/**
 * The provider's sign-in refusal of exactly this attempt did no work (`attemptDidNoWork`). Claude
 * acknowledges a prompt before refusing it for an expired login, so acknowledgement alone cannot
 * say whether anything happened, and its absence is no proof that nothing did.
 */
export function signInRefusalDidNoWork(turnId:number,dispatchAttempt:number):boolean {
  return !!db.query('SELECT 1 FROM signin_held_turns WHERE turn_id=? AND dispatch_attempt=? AND zero_work=1').get(turnId,dispatchAttempt);
}

/** An account whose login was just checked, filed or used successfully is no longer known refused. */
export function clearSignInRefusals(account?:string|null):void {
  if(account)db.query('DELETE FROM signin_refusals WHERE account=?').run(account);
  else db.query('DELETE FROM signin_refusals').run();
}

const refusalOf=(account:string)=>db.query('SELECT at_ms,definitive FROM signin_refusals WHERE account=?').get(account) as
  {at_ms:number;definitive:number}|null;

/** Why one account cannot take Claude work now: a sign-in, spent allowance, or nothing proven. */
function accountBlock(account:string,nowMs:number):'signin'|'allowance'|null {
  if(refusalOf(account))return 'signin';
  const verdict=canTakeAnyWork('claude-code',{provider:'claude-code',label:account},nowMs);
  if(verdict.ok)return null;
  if(verdict.reason==='signed-out'||verdict.reason==='no-home')return 'signin';
  return verdict.reason==='cached-refusal'||verdict.reason==='reading-exhausted'?'allowance':null;
}

function knownClaudeAccounts():string[] {
  const labels=new Set<string>();
  for(const account of providerAccountUsage('claude-code')?.accounts??[])labels.add(account.label);
  for(const profile of listProfiles('claude-code'))labels.add(profile.label);
  for(const row of db.query('SELECT account FROM signin_refusals').all() as {account:string}[])labels.add(row.account);
  return [...labels];
}

/**
 * Whether no Claude account can take work now and a sign-in is why. One account that is merely
 * busy, unread or unproven keeps this false: a passing backoff never moves a standing role.
 */
export function claudeSignInBlocked(nowMs=Date.now()):boolean {
  const accounts=knownClaudeAccounts();
  if(!accounts.length)return !!db.query(`SELECT 1 FROM turns WHERE status='queued' AND dispatch_failure_class='auth_wait'
    AND session_id IN (SELECT id FROM sessions WHERE provider_id='claude-code') LIMIT 1`).get();
  let signIn=false;
  for(const account of accounts){
    const block=accountBlock(account,nowMs);
    if(block===null)return false;
    if(block==='signin')signIn=true;
  }
  return signIn;
}

export function activeDrill(nowMs=Date.now()):SignInDrill|null {
  return db.query('SELECT * FROM signin_drills WHERE ended_at_ms IS NULL AND until_ms>? ORDER BY started_at_ms DESC LIMIT 1')
    .get(nowMs) as SignInDrill|null;
}

const holdsRepairRole=(session:SessionRow)=>{const meta=sessionMetadata(session);return meta.standingRole==='concierge-repair'||meta.repairAgent===true;};

/** The running drill that makes every Claude account look signed out to this session, or null. */
export function signInDrillFor(sessionId:number,nowMs=Date.now()):SignInDrill|null {
  const drill=activeDrill(nowMs);
  if(!drill)return null;
  const session=getSessionById(sessionId);
  if(!session||holdsInbox(session)||sessionMetadata(session).inboxRole==='project-router')return null;
  return holdsRepairRole(session)||(JSON.parse(drill.session_ids_json) as number[]).includes(sessionId)?drill:null;
}

/**
 * For one Claude session: since when sign-in has kept every account it may use from taking its
 * work, and whether the refusal was definitive. Null when Claude could still take it.
 */
export function signInBlockFor(session:SessionRow,nowMs=Date.now()):{sinceMs:number;definitive:boolean;episodeStartedAtMs:number}|null {
  if(session.provider_id!=='claude-code')return null;
  const drill=signInDrillFor(session.id,nowMs);
  if(drill){
    const episode=openEpisode('claude-code',drill.id);
    return episode?{sinceMs:episode.started_at_ms,definitive:true,episodeStartedAtMs:episode.started_at_ms}:null;
  }
  const episode=openEpisode('claude-code');
  if(!episode)return null;
  if(!claudeSignInBlocked(nowMs)){
    // A block that cleared starts its settling time over if it returns.
    if(episode.blocked_since_ms!==null)db.query('UPDATE signin_episodes SET blocked_since_ms=NULL WHERE id=?').run(episode.id);
    return null;
  }
  const since=episode.blocked_since_ms??nowMs;
  if(episode.blocked_since_ms===null)db.query('UPDATE signin_episodes SET blocked_since_ms=? WHERE id=?').run(since,episode.id);
  // Definitive is what the refusals still standing say, so an old one cannot hurry a later passing miss.
  const standing=db.query('SELECT max(definitive) AS definitive FROM signin_refusals').get() as {definitive:number|null};
  return {sinceMs:since,definitive:!!(standing.definitive??episode.definitive),episodeStartedAtMs:episode.started_at_ms};
}

/** Held turns in this episode's scope that still wait for a sign-in. */
export function episodeWaiting(episode:SignInEpisode):{id:number;session_id:number;accepted_input_id:string}[] {
  return db.query(`SELECT turn.id,turn.session_id,turn.accepted_input_id FROM turns turn
    JOIN sessions session ON session.id=turn.session_id LEFT JOIN signin_held_turns held ON held.turn_id=turn.id
    LEFT JOIN signin_episodes mine ON mine.id=held.episode_id
    WHERE turn.status='queued' AND turn.dispatch_failure_class='auth_wait' AND session.provider_id=?
      AND coalesce(mine.drill_id,'')=? AND turn.accepted_input_id IS NOT NULL ORDER BY turn.id`)
    .all(episode.provider,episode.drill_id) as {id:number;session_id:number;accepted_input_id:string}[];
}

/**
 * Called only when a provider turn finished successfully: the one proof that sign-in works again.
 * `attemptStartedAtMs` excludes a run that authenticated before the outage began.
 */
export function settleSignInSuccess(input:{provider:string;turnId:number;sessionId:number;account:string|null;attemptStartedAtMs:number;nowMs?:number}):void {
  const now=input.nowMs??Date.now();
  try {
    if(input.provider==='claude-code'&&input.account)clearSignInRefusals(input.account);
    for(const episode of openEpisodes().filter(each=>each.provider===input.provider)){
      if(input.attemptStartedAtMs<episode.started_at_ms)continue;
      // A running drill is still pretending; only a turn after it ends proves its restore.
      if(episode.drill_id&&db.query('SELECT 1 FROM signin_drills WHERE id=? AND ended_at_ms IS NULL AND until_ms>?').get(episode.drill_id,now))continue;
      // Work still held keeps the episode open, whichever account the success came from: another
      // turn's success proves the login, not that the held work can launch. On 2026-12-20 bound
      // turns on tejas@chann.app kept closing the episode while one held turn still failed its
      // owner-local home check, so each retry opened a new episode and a new sign-in notice
      // (episodes 3, 5, 7, 10 in 35 minutes). The released held turn's own success closes it.
      if(episodeWaiting(episode).length)continue;
      const counts=db.query(`SELECT coalesce(sum(turn.status IN ('running','delivering','done','error','parked','interrupted')),0) AS started,
          coalesce(sum(turn.status='queued'),0) AS held
        FROM signin_held_turns held JOIN turns turn ON turn.id=held.turn_id WHERE held.episode_id=?`).get(episode.id) as {started:number;held:number};
      db.transaction(()=>{
        db.query('UPDATE signin_episodes SET resolved_at_ms=? WHERE id=?').run(now,episode.id);
        const noticeId=episode.outage_event_id??episode.notice_event_id;
        const notice=noticeId?db.query('SELECT session_id,input_id,turn_id FROM session_owner_events WHERE event_id=?').get(noticeId) as
          {session_id:number;input_id:string|null;turn_id:number|null}|null:null;
        if(notice)recordSessionEvent({eventId:`${noticeId}:resolved`,sessionId:notice.session_id,inputId:notice.input_id,turnId:notice.turn_id,
          kind:'provider_outage_resolved',payload:{provider:episode.provider,auth:{released_by:'turn_succeeded',settled_turn_id:input.turnId,
            started_inputs:counts.started,still_held_inputs:counts.held}}});
      }).immediate();
      log('info','provider_auth_hold_resolved',{provider:episode.provider,episode:episode.id,drill:!!episode.drill_id,
        settled_turn_id:input.turnId,started_inputs:counts.started,still_held_inputs:counts.held});
    }
  } catch(error) {
    log('error','provider_auth_hold_resolution_failed',{provider:input.provider,turn_id:input.turnId,
      error:error instanceof Error?error.message:String(error)});
  }
  kickSignInHold();
}

export function startSignInDrill(input:{actionKey:string;sessionIds:number[];minutes:number;nowMs?:number}):SignInDrill {
  const now=input.nowMs??Date.now(),id=`drill:${input.actionKey}`;
  const prior=db.query('SELECT * FROM signin_drills WHERE id=?').get(id) as SignInDrill|null;
  if(prior)return prior;
  if(!Number.isInteger(input.minutes)||input.minutes<1||input.minutes>MAX_DRILL_MINUTES)
    throw new Error(`A sign-in drill lasts 1 to ${MAX_DRILL_MINUTES} minutes.`);
  for(const sessionId of input.sessionIds){
    const session=getSessionById(sessionId);
    if(!session)throw new Error(`Unknown session concierge:${sessionId}.`);
    if(holdsInbox(session)||sessionMetadata(session).inboxRole==='project-router')
      throw new Error('The Inbox router is never part of a sign-in drill: he must always be able to reach it.');
    if(session.provider_id!=='claude-code')throw new Error(`concierge:${sessionId} is not a Claude session, so a Claude sign-in drill cannot hold it.`);
  }
  const running=activeDrill(now);
  if(running)throw new Error(`A sign-in drill is already running until ${noticeTime(db,running.until_ms)}; end it first.`);
  db.query('INSERT INTO signin_drills(id,session_ids_json,started_at_ms,until_ms) VALUES(?,?,?,?)')
    .run(id,JSON.stringify(input.sessionIds),now,now+input.minutes*60_000);
  log('warn','signin_drill_started',{drill:id,minutes:input.minutes,sessions:input.sessionIds});
  kickSignInHold();
  return db.query('SELECT * FROM signin_drills WHERE id=?').get(id) as SignInDrill;
}

/** Ends drills that ran out (or the running one on request) and lets their held turns start again. */
export function endSignInDrills(by:'expired'|'requested',nowMs=Date.now()):string[] {
  const rows=db.query(`SELECT id FROM signin_drills WHERE ended_at_ms IS NULL${by==='expired'?' AND until_ms<=?':' AND ?>=0'}`)
    .all(nowMs) as {id:string}[];
  for(const {id} of rows){
    db.query('UPDATE signin_drills SET ended_at_ms=?,ended_by=? WHERE id=?').run(nowMs,by,id);
    const episode=openEpisode('claude-code',id);
    const held=episode?episodeWaiting(episode).map(turn=>turn.id):[];
    const released=held.length?releaseAuthHeldWork('claude-code',{only:held}):0;
    log('warn','signin_drill_ended',{drill:id,ended_by:by,released_inputs:released});
  }
  if(rows.length)kickSignInHold();
  return rows.map(row=>row.id);
}
