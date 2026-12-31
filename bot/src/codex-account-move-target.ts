import {currentAccount,listProfiles,codexProfileSource} from './provider-accounts';
import {storedUsage,accountAvailability,newWorkAllowanceHorizon,compareNewWorkAllowance} from './provider-usage-forecast';
import {providerAccountUsage} from './provider-account-usage';
import {accountReadingFresh,includedAllowanceWindows} from './account-allowance-observation';
import {cachedUsageLimit,usageAttempt} from './provider-usage';
import {providerRunnerTarget} from './provider-runner-target';

/** An account that would not sign in is not tried, or counted as room, for this long. */
export const CODEX_MOVE_RETRY_MS=15*60_000;
const moveFailedAt=new Map<string,number>();

export function recordCodexMoveRefused(label:string,now=Date.now()):void {moveFailedAt.set(label,now);}
/** Any failed move, sign-in or not: the host retries those every minute, but they stop counting as room. */
const moveBrokenAt=new Map<string,number>();
export function recordCodexMoveFailed(label:string,now=Date.now()):void {moveBrokenAt.set(label,now);}
/** A move due this long without happening (a Codex turn never let go) no longer counts as room. 20 minutes covers the
 * Dec 23 case (spent before 4:31 AM, moved 4:46 AM across a release) while a handoff, which is permanent for a
 * standing role, still comes when the move truly cannot happen. */
export const CODEX_MOVE_PENDING_LIMIT_MS=20*60_000;
let pending:{label:string;since:number}|null=null;
export function codexMoveRecentlyRefused(label:string,now=Date.now()):boolean {
  return now-(moveFailedAt.get(label)??-Infinity)<CODEX_MOVE_RETRY_MS;
}

/**
 * The kept Codex login to move to when the one in use has spent an allowance window or is signed out: the account
 * in use is read from the login on disk, never from the reading, so a reading taken before a move
 * cannot send the machine back. Among accounts with room in every window, the least used wins.
 */
export function codexAccountWithRoomWhileInUseIsSpent():{label:string;source:string;inUseSignedOut:boolean}|null{
  const usage=storedUsage('codex');
  const inUse=currentAccount('codex')?.label??(providerRunnerTarget('codex')?usage?.accounts.find(item=>item.current)?.label:null);
  if(!usage)return null;
  // No account in use at all (the machine's own Codex login is the signed-out one, so its identity
  // cannot be confirmed) can take no work either; seen 2026-12-20 after the move below shipped.
  const noneInUse=!inUse&&!usage.accounts.some(account=>account.current);
  if(!inUse&&!noneInUse)return null;
  const current=inUse?usage.accounts.find(account=>account.label===inUse):undefined;
  const availability=accountAvailability('codex');
  const selected=availability.find(account=>account.account===inUse);
  // A signed-out account in use can take no work either: on 2026-12-20 Codex sat on a signed-out
  // account while the other kept account had its whole week, because only a spent account moved.
  // A signed-out account has no readable allowance, so it has no availability entry either.
  if(!noneInUse&&(!current||current.signedOut!==true&&(!selected||current.windows.every(window=>window.usedPercent<100))))return null;
  const inUseCannotWork=noneInUse||current?.signedOut===true;
  const used=(account:{windows:readonly {usedPercent:number}[]})=>Math.max(...account.windows.map(window=>window.usedPercent));
  const available=new Set(availability.filter(account=>account.hasRoom).map(account=>account.account));
  const includedRoom=(account:(typeof usage.accounts)[number])=>account.windows.length>0&&account.windows.every(window=>window.usedPercent<100);
  const room=usage.accounts.filter(account=>account.label!==inUse&&available.has(account.label)&&!account.signedOut
    &&(includedRoom(account)||!selected?.hasRoom))
    .sort((a,b)=>Number(includedRoom(b))-Number(includedRoom(a))||used(a)-used(b));
  if(providerRunnerTarget('codex')){
    const account=room[0];
    return account?{label:account.label,source:account.label,inUseSignedOut:inUseCannotWork}:null;
  }
  const profiles=listProfiles('codex');
  for(const account of room){
    const profile=profiles.find(each=>each.label===account.label);
    const source=profile?codexProfileSource(profile.id):null;
    if(source)return {label:account.label,source,inUseSignedOut:inUseCannotWork};
  }
  return null;
}

/**
 * The Codex account the next Codex turn will run on. Codex runs every turn on one shared login, and
 * the execution host moves that login to the kept account with room as soon as no Codex turn is
 * running, so while the account in use is spent or signed out the next turn runs on the move
 * target. Room checks for new work, held work and standing roles read this account. Until
 * 2026-12-23 they read only the spent account in use: at 4:31 AM six standing roles were handed from
 * Codex to Claude because tejas@chann.app hit its weekly limit, and the machine moved to the Gmail
 * account with 63% left fifteen minutes later.
 */
export function codexAccountForNextTurn(now=Date.now()):string|null {
  const target=codexAccountWithRoomWhileInUseIsSpent();
  if(!target){pending=null;return currentAccount('codex')?.label??null;}
  if(pending?.label!==target.label)pending={label:target.label,since:now};
  // Room that the move cannot deliver is not room: failover must still see the spent account
  // when the move keeps failing or never gets its idle moment.
  const healthy=!codexMoveRecentlyRefused(target.label,now)
    &&now-(moveBrokenAt.get(target.label)??-Infinity)>=CODEX_MOVE_RETRY_MS
    &&now-pending.since<CODEX_MOVE_PENDING_LIMIT_MS;
  return healthy?target.label:currentAccount('codex')?.label??null;
}


/** New conversations may use any kept account with verified included room on this
 * machine. The caller must activate the selected login before submitting work. */
export function codexOpeningAccount(named: string|null, model: string|null, runner: string|null,
  {activeOnly=false,now=Date.now()}: {activeOnly?:boolean;now?:number} = {}) {
  const usage=providerAccountUsage('codex');
  if(!usage||usage.problem||(runner&&usage.sourceRunner!==runner))return null;
  const current=currentAccount('codex')?.label??usage.accounts.find(account=>account.current)?.label;
  const profiles=runner?[]:listProfiles('codex');
  const candidates=usage.accounts.flatMap(account=>{
    if((named!==null&&account.label!==named)||account.signedOut||account.problem
      ||!accountReadingFresh('codex',usage,account,now,undefined,model)
      ||cachedUsageLimit(usageAttempt('codex',undefined,account.label)))return [];
    const windows=includedAllowanceWindows('codex',account,model);
    if(!windows.length||windows.some(window=>!Number.isFinite(window.usedPercent)||window.usedPercent>=100))return [];
    const active=account.label===current;
    if(activeOnly&&!active)return [];
    const profile=profiles.find(item=>item.label===account.label&&item.signedIn);
    const source=active||runner?account.label:profile?codexProfileSource(profile.id):null;
    if(!source||(!active&&named===null&&codexMoveRecentlyRefused(account.label,now)))return [];
    return [{label:account.label,source,active,horizon:newWorkAllowanceHorizon('codex',account,model,now)}];
  });
  return candidates.sort((a,b)=>compareNewWorkAllowance(a.horizon,b.horizon)||Number(b.active)-Number(a.active))[0]??null;
}
