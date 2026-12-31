import { BUDGET_NOTICE_MAX_AGE_MS, currentAccount, listProfiles } from './provider-accounts';
import { pickByProviderRoom } from './provider-start-spread';
import { providerAccountUsage } from './provider-account-usage';
import { accountReadingFresh,includedAllowanceWindows,refillsWithinHours,codexCreditsCanCover } from './account-allowance-observation';
import { savedWorkAccountRooms } from './provider-account-dispatch';
import { NOTICE_AT_PERCENT, storedUsage } from './provider-usage-forecast';
import { codexAccountForNextTurn, codexOpeningAccount } from './codex-account-move-target';
import { cachedUsageLimit, claudeAccountCachedReset, usageAttempt } from './provider-usage';
import {AUTOMATIC_PROVIDER_ALIASES,resolveProviderAlias, providerDisplayName } from './aliases';
import {modelCapacityRefused} from './provider-model-capacity';
import {claudeAllowanceHeld} from './claude-allowance-hold';
import {providerRunnerTarget} from './provider-runner-target';

export type AutomaticProvider = keyof typeof AUTOMATIC_PROVIDER_ALIASES;
/**
 * One account a provider could start new work on. `providerRoom` is the provider's whole remaining
 * weekly room summed over every account it can run on, the same figure on each of its candidates:
 * three Claude accounts at 14% are 258 points of room, one Codex account at 14% is 86, and a
 * provider is weighed by that total, not by its roomiest account alone (Tejas, 2026-11-16: "It has
 * to look at aggregated usage per provider, not existing usage per single account").
 */
export type Candidate = { provider: AutomaticProvider; account: string; used: number; paidCredits: boolean; resetsAt: number | null; windowResetAt: number | null; providerRoom: number };
export const capacityCanStart=(candidate:Candidate):boolean=>candidate.used<100||candidate.paidCredits;

/**
 * A provider's remaining weekly room across the accounts it can actually run on, in points (one
 * account fully free is 100). Claude counts each account with its own home; Codex counts the account
 * signed in to the App Server plus every kept account with a fresh reading, because the owner moves
 * the login to a kept account with room by itself once the signed-in one is spent; Google has one.
 * An account under a cached usage refusal counts as spent. Readings that are stale or unreadable
 * count nothing, never a guess.
 */
export function providerTotalRoom(provider: AutomaticProvider, now = Date.now()): number {
  const model=resolveProviderAlias(AUTOMATIC_PROVIDER_ALIASES[provider]).model;
  const usage = providerAccountUsage(provider);
  if (!usage || usage.problem) return 0;
  const launchable = new Set(savedWorkAccountRooms(provider, usage, now, model)
    .filter(room => !room.problem && room.tightestUsedPercent !== null && (room.home || room.isDefault)).map(room => room.account));
  let total = 0;
  for (const account of usage.accounts) {
    const counted = provider === 'codex' ? !account.problem && !account.signedOut : launchable.has(account.label);
    if (!counted || !accountReadingFresh(provider,usage,account,now,undefined,model)) continue;
    if (provider === 'claude-code' && claudeAccountCachedReset(account.label,model)) continue;
    if (provider === 'codex' && cachedUsageLimit(usageAttempt('codex',undefined,account.label))) continue;
    const weekly = includedAllowanceWindows(provider,account,model).filter(window => !refillsWithinHours(window) && Number.isFinite(window.usedPercent));
    if (!weekly.length) continue;
    total += Math.max(0, 100 - Math.max(...weekly.map(window => window.usedPercent)));
  }
  return total;
}


/** New, unbound work only. A running session never changes provider. */
function candidatesForNewWork(now: number,includeHeldClaude=false): Candidate[] {
  const candidates: Candidate[] = [];
  let codexNextAccount: string | null | undefined;
  for (const provider of Object.keys(AUTOMATIC_PROVIDER_ALIASES) as AutomaticProvider[]) {
    if(provider==='claude-code'&&claudeAllowanceHeld(now)&&!includeHeldClaude)continue;
    const model=resolveProviderAlias(AUTOMATIC_PROVIDER_ALIASES[provider]).model;
    if(model&&modelCapacityRefused(provider,model,now))continue;
    const usage = providerAccountUsage(provider);
    if (!usage || usage.problem) continue;
    const rooms = savedWorkAccountRooms(provider, usage, now, model);
    const storedClaude = provider === 'claude-code'
      ? new Set(listProfiles(provider).filter(profile => profile.signedIn).map(profile => profile.label)) : null;
    for (const room of rooms) {
      const cachedReset = provider === 'claude-code' ? claudeAccountCachedReset(room.account,model) : null;
      const codexRefusal = provider === 'codex' ? cachedUsageLimit(usageAttempt('codex',undefined,room.account)) : null;
      // A real usage refusal can make an account fail a fresh launch proof until its reset.
      // It is still a valid *wait* target when its stored login and reset are known.
      const canWaitForReset = !!cachedReset && !!storedClaude?.has(room.account);
      if (room.problem || room.tightestUsedPercent === null || (!room.home && !room.isDefault && !canWaitForReset)) continue;
      const account = usage.accounts.find(value => value.label === room.account);
      if (!account || !accountReadingFresh(provider,usage,account,now,undefined,model)) continue;
      // Codex runs on one shared login; its room is the account the next turn runs on, which is the
      // automatic move's target while the account in use is spent (codex-account-move-target.ts).
      if (provider === 'codex' && account.label !== (codexNextAccount === undefined ? (codexNextAccount = codexAccountForNextTurn()) : codexNextAccount)) continue;
      const relevant = includedAllowanceWindows(provider,account,model);
      if (!relevant.length || relevant.some(window => !Number.isFinite(window.usedPercent))) continue;
      // A new session keeps its provider for life, so it is weighed by the room that lasts
      // (the weekly windows). A window that refills within hours counts only when it is
      // spent, because then the work cannot start now (Tejas, 2026-10-30: none of the
      // five-hour limits should be "limiting our judgment").
      const weighed = relevant.filter(window => !refillsWithinHours(window) || window.usedPercent >= 100);
      const basis = weighed.length ? weighed : relevant;
      const used = cachedReset || codexRefusal ? 100 : Math.max(...basis.map(window => window.usedPercent));
      const spent = relevant.filter(window => window.usedPercent >= 100)
        .map(window => Date.parse(window.resetsAt ?? '')).filter(Number.isFinite);
      if (cachedReset) spent.push(cachedReset);
      if (codexRefusal?.resetAt) spent.push(codexRefusal.resetAt);
      const tightest = basis.reduce((best, window) => window.usedPercent > best.usedPercent ? window : best);
      const windowResetAt = Date.parse(tightest.resetsAt ?? '');
      candidates.push({ provider, account: account.label, used,
        paidCredits:provider==='codex'&&!codexRefusal&&codexCreditsCanCover(account),resetsAt: spent.length ? Math.max(...spent) : null,
        windowResetAt: Number.isFinite(windowResetAt) ? windowResetAt : null, providerRoom: 0 });
    }
  }
  const totals = new Map<AutomaticProvider, number>();
  return candidates.map(candidate => {
    if (!totals.has(candidate.provider)) totals.set(candidate.provider, providerTotalRoom(candidate.provider, now));
    return { ...candidate, providerRoom: totals.get(candidate.provider)! };
  });
}

export function newWorkHeadroom(provider: 'claude-code' | 'codex', now = Date.now()): number | null {
  return newWorkCapacity(provider, now)?.used ?? null;
}

export function newWorkCapacity(provider: AutomaticProvider, now = Date.now(),includeHeldClaude=false): Candidate | null {
  return candidatesForNewWork(now,includeHeldClaude).filter(candidate => candidate.provider === provider)
    .sort((a,b) => a.used - b.used || (a.windowResetAt ?? Infinity) - (b.windowResetAt ?? Infinity))[0] ?? null;
}

/** Whether independent work can use the other provider while this run's allowance is low. */
export function otherProviderRoomForDelegation(provider: 'claude-code' | 'codex', now = Date.now(), accountLabel?: string): 'claude-code' | 'codex' | null {
  const usage = storedUsage(provider);
  const selected = usage?.accounts.find(account => account.current)?.label;
  // Automatic dispatch compares the selected launchable account. A run on another
  // account must not be promised another provider from that comparison.
  if (accountLabel && selected !== accountLabel) return null;
  if (!measuredBudgetPressure(provider, accountLabel, now)) return null;
  const other = provider === 'claude-code' ? 'codex' : 'claude-code';
  const current = newWorkCapacity(provider, now);
  const alternative = newWorkCapacity(other, now);
  if (!current || !alternative || alternative.used >= 100 || alternative.used >= current.used) return null;
  return other;
}

/** A threshold notice is an Accounts reading, never a dispatch estimate or cached refusal. */
export function measuredBudgetPressure(provider: 'claude-code' | 'codex', accountLabel?: string, now = Date.now()) {
  const usage = storedUsage(provider);
  if (!usage || usage.problem) return null;
  const account = accountLabel
    ? usage.accounts.find(value => value.label === accountLabel)
    : usage.accounts.find(value => value.current);
  if (!account || !accountReadingFresh(provider,usage,account,now,BUDGET_NOTICE_MAX_AGE_MS)) return null;
  const observedAt = Date.parse(account.readAt!);
  // A nearly full five-hour window refills by itself; it is not budget pressure.
  const window = account.windows.filter(value => value.name !== 'Weekly · Fable only'
    && !refillsWithinHours(value) && Number.isFinite(value.usedPercent) && value.usedPercent >= NOTICE_AT_PERCENT)
    .sort((left, right) => right.usedPercent - left.usedPercent)[0];
  return window ? { account: account.label, window: window.name, usedPercent: window.usedPercent,
    resetsAt: window.resetsAt, observedAt: new Date(observedAt).toISOString() } : null;
}

/** State the measured threshold separately from the operational choice for a new helper. */
export function budgetBriefWithProviderRoom(provider: 'claude-code' | 'codex', now = Date.now(), accountLabel?: string): string | null {
  const pressure = measuredBudgetPressure(provider, accountLabel, now);
  if (!pressure) return null;
  const name = (key: 'claude-code' | 'codex') => providerDisplayName(key) ?? key;
  const other = otherProviderRoomForDelegation(provider, now, pressure.account);
  const action = other
    ? `Continue the accepted work. Provider-native subagents inherit this session's provider. If other work is its own job, a new session without --provider lets the owner use current ${name(other)} room, whether or not Tejas follows it. Review its result before you finish; this running session keeps its provider.`
    : 'Continue the accepted work. Provider-native subagents inherit this session\'s provider; no other provider has been established as the roomier choice for separate work.';
  const machine = process.platform === 'darwin' ? 'your Mac' : 'the server';
  return [`Budget: Accounts on ${machine} measured ${name(provider)} account ${pressure.account}, ${pressure.window}: ${pressure.usedPercent}% used at ${pressure.observedAt}.`,
    `This is the provider's usage reading. New helper dispatch checks account availability again when requested; a prior refusal can hold a request even when this reading shows room.`,
    action].join(' ');
}

/** A stable request ID spreads starts in proportion to verified remaining allowance.
 * The 90% warning is already the reserve boundary: use accounts below it first. */
export function chooseProviderForNewWork(canStart: (provider: AutomaticProvider) => boolean,
  choiceKey: string, now = Date.now(), delegatedFrom: 'claude-code' | 'codex' | null = null, smallTask = false, openingAccountPolicy=false): AutomaticProvider {
  if (!choiceKey) throw new Error('Automatic provider choice needs the accepted action identity.');
  const eligible = (smallTask ? ['claude-code','codex','antigravity'] : ['claude-code','codex']) as AutomaticProvider[];
  const rooms = candidatesForNewWork(now);
  const candidates = eligible.flatMap(provider => {
    if(!canStart(provider))return [];
    if(openingAccountPolicy&&provider==='codex'){
      const model=resolveProviderAlias(AUTOMATIC_PROVIDER_ALIASES.codex).model;
      const opening=model&&modelCapacityRefused(provider,model,now)?null:codexOpeningAccount(null,model??null,providerRunnerTarget('codex'),{now});
      if(opening)return [{provider,account:opening.label,used:opening.horizon.used,paidCredits:false,
        resetsAt:null,windowResetAt:null,providerRoom:providerTotalRoom(provider,now)}];
    }
    const candidate = rooms.filter(room => room.provider === provider)
      .sort((a,b) => a.used - b.used || (a.windowResetAt ?? Infinity) - (b.windowResetAt ?? Infinity))[0];
    return candidate ? [candidate] : [];
  });
  const delegationRoom = !smallTask && delegatedFrom ? otherProviderRoomForDelegation(delegatedFrom, now) : null;
  if (delegationRoom && canStart(delegationRoom)) return delegationRoom;
  const available = candidates.filter(candidate => candidate.used < 100);
  if (available.length) {
    // Startable now (its roomiest account under the warning) decides the pool; the provider's
    // total room across its accounts decides the share.
    const belowReserve = available.filter(candidate => candidate.used < NOTICE_AT_PERCENT);
    const pool = belowReserve.length ? belowReserve : available;
    return pickByProviderRoom(pool, choiceKey).provider;
  }
  const paid=candidates.find(candidate=>candidate.paidCredits);
  if(paid)return paid.provider;
  const resetting = candidates.filter(candidate => candidate.resetsAt !== null)
    .sort((a,b) => a.resetsAt! - b.resetsAt!);
  if (resetting.length) return resetting[0]!.provider;
  throw new Error('Current provider allowance readings cannot establish a safe start for new work.');
}
