import { db } from "./state";
// Types only, so the reader can record into this module without the two importing each
// other at runtime; the stored snapshot is read back from its table directly below.
import type { AccountUsage, ProviderUsage } from "./provider-account-usage";
import {accountReadingAt,accountReadingFresh,includedAllowanceWindows,accountCanTakeWork,withLocalCurrentAccount,refillsWithinHours} from './account-allowance-observation';
import { listAccounts } from './account-home-resolver';
import { BUDGET_NOTICE_MAX_AGE_MS, type AccountIdentityProvider } from "./provider-accounts";
import { accountUsageTable } from "./provider-usage-tables";
import { claudeRunsFromOwnHomes, selectedClaudeHome } from "./provider-account-dispatch";
import { providerRunnerTarget } from "./provider-runner-target";
import { cachedUsageLimit, claudeAccountCachedReset, usageAttempt } from "./provider-usage";
import { RESET_FACTS, resetAdvice } from "./provider-reset-facts";
import { noticeTime } from "./notice-time";

/**
 * Seeing a usage wall coming, instead of discovering it by hitting one.
 *
 * The readings were already being taken every half hour and were only ever drawn on the
 * Provider accounts screen — the commit that added them says so: "so the Provider accounts
 * dialog can show them". Nothing read them back. On 2026-09-22 that cost Tejas an evening:
 * the account ran out at 23:51, and the reading taken at 23:36 had every number needed to
 * say it was about to.
 *
 * Two kinds of forecast, and the difference matters because only one of them is ours:
 *
 * - The provider forecasts the weekly window itself (`willLastToReset`, a projected
 *   exhaustion instant). Where it does, that number is used as given.
 * - It forecasts nothing for the five-hour window — the one that actually broke — so that
 *   one is projected here from our own readings: a straight line through the samples taken
 *   since this window began. A straight line assumes the current pace continues, which is
 *   exactly what a burst of agent work does not do. So a forecast carries how many samples
 *   it rests on and over what span, and the words shown to anyone say it assumes the pace
 *   holds. It is a heads-up, never a countdown.
 *
 * Nothing here gates or reroutes a dispatch. It answers "how much is left and when does it
 * run out", and the router decides what to do with that.
 */

if (process.env.CONCIERGE_READ_WORKER !== "1") db.exec(`CREATE TABLE IF NOT EXISTS provider_usage_readings (
  provider       TEXT    NOT NULL,
  account        TEXT    NOT NULL,
  window_name    TEXT    NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  used_percent   REAL    NOT NULL,
  resets_at_ms   INTEGER,
  PRIMARY KEY (provider, account, window_name, observed_at_ms)
)`);

/** Weekly attribution needs the observed meter history across a rolling seven-day report. */
const KEEP_WEEKLY_MS = 8 * 86_400_000;
const KEEP_OTHER_SAMPLES = 300;
/** Below this the readings are noise rather than a rate. */
const MIN_SPAN_MS = 8 * 60_000;
const MIN_RATE_PER_HOUR = 0.5;
/** How close to the wall is worth telling someone about. */
export const WARN_LEAD_MS = 60 * 60_000;

export type ForecastSource = "provider" | "observed" | "unknown";
export type UsageForecast = Readonly<{
  provider: AccountIdentityProvider;
  account: string;
  current: boolean;
  window: string;
  usedPercent: number;
  resetsAt: string | null;
  /** When this window is expected to be spent, or null when nothing can say. */
  exhaustsAt: string | null;
  source: ForecastSource;
  minutesLeft: number | null;
  /** True only when an exhaustion instant is known and falls before the window resets. */
  runsOutBeforeReset: boolean;
  ratePerHour: number | null;
  samples: number;
  spanMinutes: number | null;
  observedAt: string;
}>;

type Sample = { observed_at_ms: number; used_percent: number; resets_at_ms: number | null };

const at = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

/** The latest stored reading, read from its own table so this module owes the reader nothing. */
export function storedUsage(provider: AccountIdentityProvider): ProviderUsage | null {
  const row = db.query(`SELECT usage_json FROM ${accountUsageTable(provider)} WHERE provider = ?`)
    .get(provider) as { usage_json: string } | null;
  if (!row) return null;
  try { return withAgentsAccountCurrent(provider, JSON.parse(row.usage_json) as ProviderUsage); } catch { return null; }
}

/**
 * Marks as current the Claude account agents are on, not the one the usage reader calls active.
 * The reader's "active" is whoever is signed in to the main folder, which is the terminal's login
 * once accounts have homes of their own, so the running-low warning watched the wrong account and
 * he heard about chann.app only once it was out (2026-10-07).
 */
export function withAgentsAccountCurrent(provider: AccountIdentityProvider, usage: ProviderUsage): ProviderUsage {
  if (provider !== "claude-code" || !claudeRunsFromOwnHomes()) return usage;
  const chosen = selectedClaudeHome()?.label ?? null;
  if(providerRunnerTarget('claude-code')&&!chosen)return usage;
  return withLocalCurrentAccount(usage,chosen);
}

/**
 * Keeps this pass's numbers so a later pass can see a rate. Only windows the provider
 * names a percentage for are kept; an unreadable account contributes nothing rather than
 * a zero, because a zero would read as "plenty left".
 */
export function recordUsageReading(provider: AccountIdentityProvider, usage: ProviderUsage): void {
  db.transaction(() => {
    for (const account of usage.accounts) {
      if (!accountReadingFresh(provider,usage,account)) continue;
      // When the tool says when it actually got these numbers, that is the sample's time:
      // a remembered reading recorded as if it were fresh would flatten a real climb.
      const observedAt = accountReadingAt(account)!;
      for (const window of account.windows) {
        db.query(`INSERT OR REPLACE INTO provider_usage_readings
          (provider, account, window_name, observed_at_ms, used_percent, resets_at_ms) VALUES (?,?,?,?,?,?)`)
          .run(provider, account.label, window.name, observedAt, window.usedPercent, at(window.resetsAt));
        // Weekly readings are kept by age, so a rolling seven-day report covers every day whatever
        // the reading cadence; other windows keep a fixed number of samples.
        if(window.name==='Weekly'||window.name==='Weekly · Fable only')
          db.query(`DELETE FROM provider_usage_readings WHERE provider=? AND account=? AND window_name=? AND observed_at_ms<?`)
            .run(provider, account.label, window.name, observedAt-KEEP_WEEKLY_MS);
        else db.query(`DELETE FROM provider_usage_readings
          WHERE provider=? AND account=? AND window_name=? AND observed_at_ms NOT IN (
            SELECT observed_at_ms FROM provider_usage_readings
            WHERE provider=? AND account=? AND window_name=? ORDER BY observed_at_ms DESC LIMIT ?)`)
          .run(provider, account.label, window.name, provider, account.label, window.name, KEEP_OTHER_SAMPLES);
      }
    }
  })();
}

/**
 * Two readings describe the same allowance window when their reset instants are within this
 * of each other.
 *
 * The providers do not report a stable reset instant. One five-hour window produced **97
 * distinct reset instants** in this ledger — 21:10:00.378, .420, .472, .474, .500 — because
 * each reading recomputes it, and a third of the samples carried none at all. A real window
 * restart moves the reset by its whole length (five hours, or a week), so anything inside a
 * few minutes is the same window being described twice.
 */
const SAME_WINDOW_MS = 5 * 60_000;
const sameWindow = (left: number | null, right: number | null) =>
  left === null || right === null || Math.abs(left - right) <= SAME_WINDOW_MS;
/** The same comparison where both instants must be known: an unknown reset proves nothing. */
export const sameAllowanceWindow = (left: number, right: number) =>
  Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= SAME_WINDOW_MS;

/**
 * The samples that belong to the window running now. A window that reset starts again from
 * a lower percentage, so anything at or before the last drop belongs to a spent window and
 * would flatten the line; a reset instant that genuinely moved means the same thing.
 *
 * Comparing those instants for **exact equality** is what silenced every early warning.
 * With millisecond jitter, almost every reading looked like a new window: the series was cut
 * to its last row, the span fell to zero, no rate could be computed, and so no window was
 * ever "expected to run out before it refills" — which was the condition the old pace
 * warning used. On 2026-09-23 that account
 * climbed 67% → 100% in 34 minutes with a reset three hours away, all of it recorded, and
 * nothing was sent. The same stored samples, grouped with a tolerance, give 27 readings over
 * 119 minutes and about 49% an hour.
 */
function currentWindowSamples(provider: AccountIdentityProvider, account: string, window: string, resetsAtMs: number | null): Sample[] {
  const rows = db.query(`SELECT observed_at_ms, used_percent, resets_at_ms FROM provider_usage_readings
    WHERE provider=? AND account=? AND window_name=? ORDER BY observed_at_ms`)
    .all(provider, account, window) as Sample[];
  let start = 0;
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index]!.used_percent < rows[index - 1]!.used_percent
      || !sameWindow(rows[index]!.resets_at_ms, rows[index - 1]!.resets_at_ms)) start = index;
  }
  const live = rows.slice(start);
  return live.filter(row => sameWindow(row.resets_at_ms, resetsAtMs));
}

/**
 * The readings that describe the pace happening *now*, not the average since the window
 * opened.
 *
 * A straight line through a whole five-hour window is dominated by the quiet hours at its
 * start, and a burst of agent work at the end barely moves it. Replayed against the window
 * that ran out on 2026-09-23: the whole-window average would have warned at 17:43, seventeen
 * minutes before the wall, while the last hour's pace warns at 17:03 — the hour of notice
 * `WARN_LEAD_MS` is asking for. The horizon we warn on and the horizon we measure over are
 * the same hour on purpose.
 *
 * It falls back to the whole window when the last hour holds too little to draw a line
 * through, so a gap in readings degrades to the old answer rather than to none.
 */
const PACE_WINDOW_MS = WARN_LEAD_MS;
function recentPace(samples: Sample[]): Sample[] {
  const last = samples.at(-1);
  if (!last) return samples;
  const recent = samples.filter(sample => last.observed_at_ms - sample.observed_at_ms <= PACE_WINDOW_MS);
  return recent.length >= 2 && (last.observed_at_ms - recent[0]!.observed_at_ms) >= MIN_SPAN_MS ? recent : samples;
}

function forecastWindow(provider: AccountIdentityProvider, account: AccountUsage, window: AccountUsage["windows"][number],
  observedAt: string, now = Date.now()): UsageForecast {
  const resetsAtMs = at(window.resetsAt);
  const window_ = currentWindowSamples(provider, account.label, window.name, resetsAtMs);
  const samples = recentPace(window_);
  const first = samples[0], last = samples.at(-1);
  const spanMs = first && last ? last.observed_at_ms - first.observed_at_ms : 0;
  const climbed = first && last ? last.used_percent - first.used_percent : 0;
  const ratePerHour = spanMs >= MIN_SPAN_MS && climbed > 0 ? (climbed / spanMs) * 3_600_000 : null;

  // The provider's own projection wins where it makes one: it sees the account's whole
  // history, and these readings only see what this machine has watched.
  const providerExhausts = window.willLastToReset === false ? at(window.runsOutAt) : null;
  const observedExhausts = ratePerHour !== null && ratePerHour >= MIN_RATE_PER_HOUR && window.usedPercent < 100
    ? now + ((100 - window.usedPercent) / ratePerHour) * 3_600_000
    : ratePerHour !== null && window.usedPercent >= 100 ? now : null;
  const exhaustsMs = providerExhausts ?? observedExhausts;
  const source: ForecastSource = providerExhausts !== null ? "provider" : observedExhausts !== null ? "observed" : "unknown";

  return {
    provider, account: account.label, current: account.current, window: window.name,
    usedPercent: window.usedPercent, resetsAt: window.resetsAt,
    exhaustsAt: exhaustsMs === null ? null : new Date(exhaustsMs).toISOString(),
    source,
    minutesLeft: exhaustsMs === null ? null : Math.round((exhaustsMs - now) / 60_000),
    runsOutBeforeReset: exhaustsMs !== null && resetsAtMs !== null && exhaustsMs < resetsAtMs,
    ratePerHour: ratePerHour === null ? null : Math.round(ratePerHour * 10) / 10,
    samples: samples.length,
    spanMinutes: spanMs > 0 ? Math.round(spanMs / 60_000) : null,
    observedAt,
  };
}

/**
 * Earliest predicted interruption among the applicable weekly windows. A window
 * that resets first causes no predicted interruption. Missing pace leaves the
 * estimate open and lets the caller fall back to observed allowance.
 */
export function newWorkAllowanceHorizon(provider: AccountIdentityProvider, account: AccountUsage,
  model: string | null | undefined, now: number): { interruption: number; used: number; reset: number } {
  const relevant = includedAllowanceWindows(provider, account, model);
  const weekly = relevant.filter(window => !refillsWithinHours(window));
  const windows = weekly.length ? weekly : relevant;
  const observedAt = new Date(accountReadingAt(account) ?? now).toISOString();
  let interruption = Infinity, used = 0, reset = Infinity;
  for (const window of windows) {
    const forecast = forecastWindow(provider, account, window, observedAt, now);
    const resets = at(window.resetsAt);
    if (window.willLastToReset !== true && forecast.runsOutBeforeReset && resets !== null && resets > now) {
      interruption = Math.min(interruption, Math.max(now, at(forecast.exhaustsAt)!));
    }
    used = Math.max(used, window.usedPercent);
    if (resets !== null && resets > now) reset = Math.min(reset, resets);
  }
  return { interruption, used, reset };
}

export function compareNewWorkAllowance(a: ReturnType<typeof newWorkAllowanceHorizon>,
  b: ReturnType<typeof newWorkAllowanceHorizon>): number {
  return b.interruption - a.interruption || a.used - b.used || a.reset - b.reset || 0;
}

/** Every window of every account of one provider, forecast from the latest reading. */
export function usageForecasts(provider: AccountIdentityProvider): UsageForecast[] {
  const usage = storedUsage(provider);
  if (!usage || usage.problem) return [];
  return usage.accounts.flatMap(account => !accountReadingFresh(provider,usage,account) ? []
    : account.windows.map(window => forecastWindow(provider, account, window,
      new Date(accountReadingAt(account)!).toISOString())));
}

/** The one window closest to stopping work on the account the agents are actually using. */
export function tightestCurrentWindow(provider: AccountIdentityProvider): UsageForecast | null {
  const running = usageForecasts(provider).filter(forecast => forecast.current && forecast.runsOutBeforeReset);
  if (!running.length) return null;
  return running.reduce((closest, forecast) =>
    (forecast.minutesLeft ?? Infinity) < (closest.minutesLeft ?? Infinity) ? forecast : closest);
}

/**
 * The only thing that warns Tejas about running low: an account at 90% or more of a window.
 *
 * No pace, no forecast. On 2026-10-08 a pace projection told him at 3:10 AM that an account 21%
 * through its five-hour window would run out by 3:52, and he said: "I do not want to be notified
 * when it's like a fucking 21% dude. Please throw the pace and all of the nonsense ... Actually,
 * 90% of above" [decision: usage-notice-only-at-90-percent]. Forecasts remain diagnostic;
 * neither the human threshold notice nor the running-session brief reads them.
 */
export const NOTICE_AT_PERCENT = 90;

/** Every account of one provider with a window at 90% or more but not yet spent, its fullest window each. */
export function accountsNearlySpent(provider: AccountIdentityProvider): UsageForecast[] {
  const fullest = new Map<string, UsageForecast>();
  const now = Date.now();
  for (const forecast of usageForecasts(provider)) {
    const observedAt = at(forecast.observedAt);
    if (observedAt === null || observedAt > now || now - observedAt > BUDGET_NOTICE_MAX_AGE_MS) continue;
    // A spent window is the usage hold's to report, with what is waiting on it.
    if (forecast.usedPercent < NOTICE_AT_PERCENT || forecast.usedPercent >= 100) continue;
    const held = fullest.get(forecast.account);
    if (!held || forecast.usedPercent > held.usedPercent) fullest.set(forecast.account, forecast);
  }
  return [...fullest.values()];
}

/**
 * Whether one account can take work now and, when it cannot, the moment it can: the latest
 * reset among its spent windows, or the reset Claude stated when it last refused that account
 * (a refusal is newer than any reading). `freeAt` is null when it has room, or when a spent
 * window does not say when it refills. Unreadable accounts are left out, never counted as
 * having room. An account the other machine read for this one still counts: the Mac runs on accounts
 * whose usage only the server can read, and leaving them out made it see no account at all.
 *
 * This is the one place that answers "is this account out, and until when". Holds, notices,
 * the room lists and dispatch all read it, so none of them can state a time another disagrees
 * with. On 2026-10-09 a held message said every Claude account was out until Oct 11 at 11 PM,
 * which was chann.app's weekly reset alone; his personal account refilled at 11:20 PM.
 */
export type AccountAvailability = Readonly<{ account: string; selected: boolean; hasRoom: boolean; freeAt: number | null }>;
export function accountAvailability(provider: AccountIdentityProvider,model?:string|null): AccountAvailability[] {
  const usage = storedUsage(provider);
  if (!usage) return [];
  return usage.accounts.filter(account => account.label).flatMap(account => {
    const refusedUntil = provider === "claude-code" ? claudeAccountCachedReset(account.label,model)
      : provider === 'codex' ? cachedUsageLimit(usageAttempt('codex',undefined,account.label))?.resetAt??null : null;
    if (!accountReadingFresh(provider,usage,account,Date.now(),undefined,model))
      return refusedUntil === null ? [] : [{account:account.label,selected:account.current,hasRoom:false,freeAt:refusedUntil}];
    // An unreadable account is known only by a refusal: out until the reset it stated, otherwise left out.
    const relevant=includedAllowanceWindows(provider,account,model);
    if (account.problem || !relevant.length)
      return refusedUntil === null ? [] : [{ account: account.label, selected: account.current, hasRoom: false, freeAt: refusedUntil }];
    const spent = relevant.filter(window => window.usedPercent >= 100).map(window => at(window.resetsAt));
    const hasRoom = accountCanTakeWork(provider,account,model) && refusedUntil === null;
    const resets = refusedUntil === null ? spent : [...spent, refusedUntil];
    const freeAt = hasRoom || resets.some(reset => reset === null) ? null : Math.max(...resets as number[]);
    return [{ account: account.label, selected: account.current, hasRoom, freeAt }];
  });
}

/** The earliest moment any account of this provider can take work: now when one has room, null when unknown. */
export function earliestRoomAt(provider: AccountIdentityProvider): number | null {
  const rooms = accountAvailability(provider);
  if (rooms.some(room => room.hasRoom)) return Date.now();
  const known = rooms.flatMap(room => room.freeAt === null ? [] : [room.freeAt]);
  return known.length ? Math.min(...known) : null;
}

/** Accounts other than `account` with room now. */
export function accountsWithRoomBesides(provider: AccountIdentityProvider, account: string,model?:string|null): string[] {
  return accountsWithRoom(provider,model).filter(label => label !== account);
}

/**
 * Every account with room now, the one agents are selected to use included. It used to leave the
 * selected account out, so with only that one free it read as "no account has room" (2026-10-09).
 */
export function accountsWithRoom(provider: AccountIdentityProvider,model?:string|null): string[] {
  return accountAvailability(provider,model).filter(room => room.hasRoom).map(room => room.account);
}

/**
 * What a dispatcher needs to decide where to send the next piece of work, without doing
 * any arithmetic of its own. It states what it knows and how it knows it; it recommends
 * nothing and changes nothing.
 */
/**
 * The same reading with each account's reset advice attached for this moment. One place writes
 * the sentence the Accounts row, `sessions usage` and the budget brief all show, so the three
 * cannot disagree about what a reset would do.
 */
export function withResetAdvice(provider: AccountIdentityProvider, usage: ProviderUsage, nowMs = Date.now()): ProviderUsage {
  if (provider === "antigravity") return usage;
  return { ...usage, accounts: usage.accounts.map(account => ({
    ...account,
    resetAdvice: !accountReadingFresh(provider,usage,account,nowMs)
      || !includedAllowanceWindows(provider,account).length ? null : resetAdvice({
      provider, windows: includedAllowanceWindows(provider,account), nowMs,
      othersWithRoom: accountsWithRoomBesides(provider, account.label).length > 0,
      when: ms => noticeTime(db, ms),
    }),
  })) };
}

export function usageSignal(provider: AccountIdentityProvider) {
  const usage = storedUsage(provider);
  const advised = usage && provider !== "antigravity" ? withResetAdvice(provider, usage) : null;
  const staleGoogle = provider === "antigravity" && (!usage || !usage.accounts.some(account=>account.current
    &&accountReadingFresh(provider,usage,account)));
  const tightest = tightestCurrentWindow(provider);
  const spare = accountsWithRoom(provider,null);

  const nowMs = Date.now();
  const knownAccounts = new Map<string, { label: string; current: boolean; accountUsage?: AccountUsage }>();

  for (const account of usage?.accounts ?? []) {
    knownAccounts.set(account.label, { label: account.label, current: !!account.current, accountUsage: account });
  }

  if (provider === "claude-code" || provider === "codex") {
    try {
      for (const home of listAccounts(provider)) {
        if (!knownAccounts.has(home.label)) {
          knownAccounts.set(home.label, { label: home.label, current: false });
        }
      }
    } catch { /* resolver unavailable or ignored */ }
  }

  const accountSummaries: Array<{
    account: string;
    current: boolean;
    status: 'current' | 'old' | 'unknown' | 'unreadable';
    hasRoom: boolean;
    problem: string | null;
    readAt: string | null;
  }> = [];
  const unreadableAccounts: string[] = [];
  const unreadable: Array<{ account: string; problem: string; readAt: string | null }> = [];

  for (const [label, entry] of knownAccounts) {
    const acct = entry.accountUsage;
    const isCurrent = entry.current;
    if (!acct) {
      const problem = "Sign-in exists on disk but has not been read by usage provider.";
      accountSummaries.push({
        account: label,
        current: isCurrent,
        status: "unreadable",
        hasRoom: false,
        problem,
        readAt: null,
      });
      unreadableAccounts.push(label);
      unreadable.push({ account: label, problem, readAt: null });
      continue;
    }

    const fresh = usage ? accountReadingFresh(provider, usage, acct, nowMs, undefined, null) : false;
    const at = usage ? accountReadingAt(acct, usage.observedAt) : null;
    const hasRoom = fresh && accountCanTakeWork(provider, acct, null);
    const status: 'current' | 'old' | 'unknown' | 'unreadable' = acct.problem || usage?.problem
      ? 'unreadable'
      : at === null
      ? 'unknown'
      : fresh
      ? 'current'
      : 'old';

    const problem = acct.problem
      || (status === 'unreadable' ? (usage?.problem || 'Usage could not be read.')
          : status === 'unknown' ? 'No usage reading has been recorded.'
          : status === 'old' ? 'Usage reading is stale.'
          : null);

    const readAtIso = at !== null ? new Date(at).toISOString() : null;
    accountSummaries.push({
      account: label,
      current: isCurrent,
      status,
      hasRoom,
      problem,
      readAt: readAtIso,
    });

    if (status !== 'current' || !hasRoom) {
      if (status === 'unreadable' || status === 'unknown' || status === 'old') {
        unreadableAccounts.push(label);
        unreadable.push({
          account: label,
          problem: problem || 'Usage reading is not fresh.',
          readAt: readAtIso,
        });
      }
    }
  }

  return {
    provider,
    observedAt: usage?.observedAt ?? null,
    problem: staleGoogle ? usage?.problem ?? "Google allowance has not been checked recently." : usage?.problem ?? null,
    currentAccount: staleGoogle ? null : usage?.accounts.find(account => account.current)?.label ?? null,
    // Null means nothing on the current account is projected to run out before it resets.
    closestWall: tightest && {
      window: tightest.window, usedPercent: tightest.usedPercent, minutesLeft: tightest.minutesLeft,
      exhaustsAt: tightest.exhaustsAt, resetsAt: tightest.resetsAt, source: tightest.source,
      ratePerHour: tightest.ratePerHour, samples: tightest.samples, spanMinutes: tightest.spanMinutes,
    },
    accountsWithRoom: spare,
    unreadableAccounts,
    unreadable,
    accounts: accountSummaries,
    // Banked resets, so the router and any agent can see them rather than only Tejas on the
    // Accounts page. A reset belongs to the account, so it is listed per account.
    resets: (usage?.accounts ?? []).flatMap(account => account.resetCredits?.available
      ? [{ account: account.label, available: account.resetCredits.available,
           expiresAt: account.resetCredits.expiresAt ?? null }] : []),
    resetsBasis: "A reset is spent automatically only when work has actually stopped and no "
      + "other account of this provider has room; otherwise it waits for Tejas. Nothing an "
      + "agent does spends one.",
    // What a reset does on this provider and what one would do for each account right now,
    // the same sentences his Accounts page shows (provider-reset-facts.ts).
    resetFacts: provider === "antigravity" ? null : RESET_FACTS[provider],
    resetAdvice: (advised?.accounts ?? []).flatMap(account => account.resetAdvice
      ? [{ account: account.label, worth: account.resetAdvice.worth, line: account.resetAdvice.line }] : []),
    forecasts: staleGoogle ? [] : usageForecasts(provider),
    basis: "A forecast assumes the pace of the last readings continues. Agent work arrives in "
      + "bursts, so treat it as a heads-up and not a countdown. 'provider' is the provider's own "
      + "projection; 'observed' is a straight line through this machine's readings.",
  };
}

/**
 * Whether the readings are close enough to a wall that they should be taken more often.
 * Half-hourly is plenty while there is room and far too coarse to give an hour's warning on
 * a five-hour window; this is what makes an early warning possible at all.
 */
export function usageReadingIsUrgent(): boolean {
  for (const provider of ["claude-code", "codex", "antigravity"] as const) {
    const usage = storedUsage(provider);
    for (const account of usage?.accounts ?? []) {
      // Any account, not only the selected one: turns move to whichever has room.
      if (account.problem) continue;
      for (const window of account.windows) {
        const resetsAtMs = at(window.resetsAt);
        if (window.usedPercent >= 40 && window.usedPercent < 100&& (resetsAtMs === null || resetsAtMs - Date.now() > 10 * 60_000)) return true;
      }
    }
  }
  return false;
}
