import {createHash} from 'node:crypto';
import {db} from './state';
import {recordSessionEvent,updateSessionMetadata} from './session-inputs';
import {endSignInDrills,episodeWaiting,noteSignInHeld,onSignInHoldChange,openEpisodes,type SignInEpisode} from './signin-hold';
import {claudeRenewalState,signInHoldView,signInOnlyHe} from './signin-hold-view';
import {signInRenewalBlocked} from './signin-renewal';
import {DRILL_ACCOUNT,machineName} from './provider-usage-notice';
import {modelLabel} from './provider-outage';
import {moveStandingRolesOffSpentProviders} from './standing-role-provider-failover';
import {kickRepairNoticeDelivery} from './repair-notices';
import {log,errorFields} from './log';

/**
 * The pass that keeps Concierge working and explaining itself while a sign-in is out
 * (docs/architecture/PROVIDER-USAGE.md#sign-in-holds). It runs every few seconds while anything is
 * held, and at once when a turn is refused or a renewal's delivery is known. No model is involved.
 */
const PASS_MS=10_000;
/** A hold automatic renewal has had this long to fix is his to know about. */
const TELL_AFTER_MS=5*60_000;

/** Held turns no open episode covers (a continuation hold, or one held before this release). */
function adoptHeldTurns():void {
  const rows=db.query(`SELECT turn.id FROM turns turn JOIN sessions session ON session.id=turn.session_id
    WHERE turn.status='queued' AND turn.dispatch_failure_class='auth_wait' AND session.provider_id='claude-code'
      AND turn.accepted_input_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM signin_held_turns held
        JOIN signin_episodes episode ON episode.id=held.episode_id WHERE held.turn_id=turn.id AND episode.resolved_at_ms IS NULL)`)
    .all() as {id:number}[];
  for(const row of rows)noteSignInHeld({provider:'claude-code',turnId:row.id,account:null});
}

/** The account he would have to sign in to: the one already named while work still waits on it. */
function accountToName(episode:SignInEpisode,waiting:readonly {id:number}[]):string|null {
  const held=waiting.map(turn=>(db.query('SELECT account FROM signin_held_turns WHERE turn_id=?').get(turn.id) as {account:string|null}|null)?.account)
    .filter((account):account is string=>!!account);
  for(const preferred of [episode.outage_account,episode.account])if(preferred&&(!held.length||held.includes(preferred)))return preferred;
  return held[0]??null;
}

/**
 * Tells him once, and only once automatic sign-in cannot fix it: the existing `provider_outage`
 * event, whose single per-provider slot on his phone later events replace. It is said again only
 * when the account he must sign in to changes.
 */
export function tellSignInStuck(episode:SignInEpisode,nowMs=Date.now()):boolean {
  if(episode.provider!=='claude-code')return false;
  const waiting=episodeWaiting(episode);
  if(!waiting.length)return false;
  const drill=!!episode.drill_id,account=drill?null:accountToName(episode,waiting);
  if(episode.outage_event_id&&episode.outage_account===account)return false;
  const renewal=drill||!account?'none':claudeRenewalState(db,account,episode.started_at_ms,nowMs);
  // A drill starts no real renewal, so there is nothing to wait for.
  const why=drill?'drill':renewal==='queued_offline'||renewal==='failed'||renewal==='overdue'?renewal
    :account&&signInRenewalBlocked('claude-code',account)?'renewal_cannot_start'
    :nowMs-episode.started_at_ms>=TELL_AFTER_MS?'not_fixed_in_five_minutes':null;
  if(!why)return false;
  const first=waiting[0]!;
  const eventId=`provider-auth-outage:${episode.id}:${createHash('sha256').update(account??'unknown').digest('hex').slice(0,16)}`;
  if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(eventId))return false;
  db.transaction(()=>{
    recordSessionEvent({eventId,sessionId:first.session_id,inputId:first.accepted_input_id,turnId:first.id,kind:'provider_outage',
      payload:{inputId:first.accepted_input_id,provider:episode.provider,model:null,modelLabel:modelLabel(null),status:null,incident:null,alternatives:[],
        auth:{account:drill?DRILL_ACCOUNT:account??'the Claude account',machine:machineName(),heldInputs:waiting.length,
          next:drill?'Nothing needs signing in; this is a drill.':signInOnlyHe(account)}}});
    db.query('UPDATE signin_episodes SET outage_event_id=?,outage_account=? WHERE id=?').run(eventId,account,episode.id);
  }).immediate();
  log('warn','provider_auth_outage_told',{provider:episode.provider,episode:episode.id,why,held_inputs:waiting.length,drill});
  return true;
}

/** Cards are rewritten when a session row changes, so a hold that starts, ends or changes its next step touches it. */
export function markHeldSessions(nowMs=Date.now()):void {
  const held=db.query(`SELECT DISTINCT turn.session_id AS id FROM turns turn JOIN sessions session ON session.id=turn.session_id
    WHERE turn.status='queued' AND turn.dispatch_failure_class='auth_wait' AND session.provider_id='claude-code'`).all() as {id:number}[];
  const marked=new Map((db.query('SELECT session_id,mark FROM signin_hold_marks').all() as {session_id:number;mark:string}[])
    .map(row=>[row.session_id,row.mark]));
  for(const id of new Set([...held.map(row=>row.id),...marked.keys()])){
    const hold=signInHoldView(db,id,'claude-code',nowMs);
    const mark=hold?`${hold.since}|${hold.account??''}|${hold.next}`:null;
    if(mark===(marked.get(id)??null))continue;
    db.transaction(()=>{
      updateSessionMetadata(id,{signInHoldMark:mark});
      if(mark===null)db.query('DELETE FROM signin_hold_marks WHERE session_id=?').run(id);
      else db.query('INSERT INTO signin_hold_marks(session_id,mark) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET mark=excluded.mark').run(id,mark);
    }).immediate();
  }
}

export function signInHoldPass(nowMs=Date.now()):void {
  const step=(name:string,run:()=>void)=>{
    try{run();}catch(error){log('error','signin_hold_pass_failed',{step:name,...errorFields(error)});}
  };
  step('drills',()=>{endSignInDrills('expired',nowMs);});
  step('adopt',adoptHeldTurns);
  for(const episode of openEpisodes())step('tell',()=>{tellSignInStuck(episode,nowMs);});
  step('cards',()=>markHeldSessions(nowMs));
  // A standing role other than the Inbox leaves Claude while sign-in keeps every account from it.
  if(openEpisodes().some(episode=>episode.provider==='claude-code'))step('roles',moveStandingRolesOffSpentProviders);
}

export function startSignInHoldWatch():()=>void {
  let queued:ReturnType<typeof setTimeout>|null=null;
  const soon=()=>{
    if(queued)return;
    // A refusal is recorded inside the failing turn's own handling; the pass runs just after it.
    queued=setTimeout(()=>{queued=null;kickRepairNoticeDelivery();signInHoldPass();},50);
    queued.unref?.();
  };
  onSignInHoldChange(soon);
  const timer=setInterval(()=>signInHoldPass(),PASS_MS);
  timer.unref?.();
  soon();
  return ()=>{onSignInHoldChange(null);clearInterval(timer);if(queued)clearTimeout(queued);};
}
