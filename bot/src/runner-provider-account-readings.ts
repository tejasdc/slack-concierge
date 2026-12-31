/** Read-only provider usage collection for runner-owned homes; deliberately imports no owner state. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runnerAccountHomes, runnerLiveRootMirror } from "./runner-provider-accounts";
import { accountFolderRoot, claudeAccountFolders, liveRootOrphans } from "./account-home-resolver";
import { claudeHomeKeychainMayHoldLogin } from "./claude-keychain";
import { CLAUDE_TOKEN_USAGE_UNKNOWN, claudeHomeHasFileSignIn, claudeHomeRecordedAccount, claudeTokenRecord, usableClaudeToken,
  type ClaudeTokenRecord } from "./claude-token-login";

type UsageWindow = { name: string; usedPercent: number; durationMinutes?: number | null; resetsAt: string | null;
  willLastToReset: boolean | null; runsOutAt: string | null };
type AccountUsage = { label: string; plan: string | null; current: boolean; windows: UsageWindow[];
  problem: string | null; signedOut?: boolean; readAt?: string | null; longLivedSignIn?: { expiresAt: string } };
type ProviderUsage = { observedAt: string; accounts: AccountUsage[]; problem: string | null };
const LOCAL_BIN = join(homedir(), ".local", "bin");
const codexBar = findTool(process.env.CONCIERGE_CODEXBAR, ["/root/tools/codexbar-cli/codexbar", "/opt/homebrew/bin/codexbar",
  "/usr/local/bin/codexbar", join(LOCAL_BIN, "codexbar"), "/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI"]);
const claudeSwap = findTool(process.env.CONCIERGE_CSWAP, [join(LOCAL_BIN, "cswap"), "/opt/homebrew/bin/cswap", "/usr/local/bin/cswap"]);
const claudeExecutable = findTool(process.env.CONCIERGE_CLAUDE_CODE_EXECUTABLE, [
  "/usr/bin/claude", "/usr/local/bin/claude", join(LOCAL_BIN, "claude"), "claude"
]);

function findTool(override: string | undefined, candidates: string[]): string {
  if (override?.trim()) return override.trim();
  const names = (process.env.PATH ?? "").split(":").filter(Boolean).map(dir => join(dir, candidates[0]!.split("/").pop()!));
  return [...candidates, ...names].find(existsSync) ?? candidates[0]!;
}
function iso(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
function percent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
}
async function read(command: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn([command, ...args], { env: { ...process.env, PATH: `${LOCAL_BIN}:${process.env.PATH ?? ""}`, ...env },
    stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => child.kill(), 90_000);
  try { const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]); return stdout; }
  finally { clearTimeout(timer); }
}
function codexPlan(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  const names: Record<string, string> = { pro: "Pro", prolite: "Pro Lite", plus: "Plus", team: "Team", business: "Business" };
  return names[value] ?? value;
}
function codexWindows(row: any): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const add = (slot: string, block: any, pace: any) => {
    const usedPercent = percent(block?.usedPercent);
    if (usedPercent === null) return;
    const durationMinutes = Number.isSafeInteger(block?.windowMinutes) && block.windowMinutes > 0 ? block.windowMinutes : null;
    const name = durationMinutes === 300 ? "5-hour" : durationMinutes === 10080 ? "Weekly"
      : durationMinutes ? `${durationMinutes}-minute allowance` : `${slot} allowance (duration unknown)`;
    const eta = pace?.willLastToReset === false && Number.isFinite(pace?.etaSeconds) && pace.etaSeconds > 0
      ? new Date(Date.now() + pace.etaSeconds * 1000).toISOString() : null;
    windows.push({ name, durationMinutes, usedPercent, resetsAt: iso(block?.resetsAt),
      willLastToReset: typeof pace?.willLastToReset === "boolean" ? pace.willLastToReset : null, runsOutAt: eta });
  };
  add("5-hour", row?.usage?.primary, row?.pace?.primary);
  add("Weekly", row?.usage?.secondary, row?.pace?.secondary);
  return windows;
}
async function readCodex(): Promise<ProviderUsage> {
  const observedAt = new Date().toISOString();
  if (!existsSync(codexBar)) return { observedAt, accounts: [], problem: "CodexBar is not installed on this runner." };
  // When the live login belongs to an account, read that, not the account folder's copy: the shared
  // App Server renews the live one, which spends the copy. On 2026-12-20 a working account read as
  // signed out from its December 2 copy while every Codex turn ran on its live login.
  const mirror = runnerLiveRootMirror("codex");
  const homes = runnerAccountHomes("codex").map(entry =>
    mirror && entry.account === mirror.account ? { account: entry.account, home: mirror.liveRoot } : entry);
  // A switch moves the chosen login out of its account folder into the live root, so that account
  // then has no folder login at all; read it from the live root instead of dropping it. On
  // 2026-12-23 the automatic move onto the Gmail account made it vanish from Accounts.
  for (const orphan of liveRootOrphans("codex"))
    if (!homes.some(entry => entry.account === orphan.label)) homes.push({ account: orphan.label, home: orphan.liveRoot });
  const accounts: AccountUsage[] = [];
  for (const { account: label, home } of homes) {
    try {
      const rows = JSON.parse(await read(codexBar, ["usage", "--provider", "codex", "--format", "json"], { CODEX_HOME: home }));
      const row = Array.isArray(rows) ? rows[0] : null;
      if (row?.error) {
        const message = String(row.error.message ?? "");
        const signedOut = /token_revoked|invalidated oauth token|token_expired|refresh_token_reused|401 Unauthorized/i.test(message);
        accounts.push({ label, plan: codexPlan(row?.usage?.loginMethod), current: home === join(homedir(), ".codex"), windows: [],
          problem: signedOut ? "This sign-in stopped working. It needs signing in again." : "Usage could not be read.", ...(signedOut ? { signedOut: true } : {}) });
        continue;
      }
      accounts.push({ label, plan: codexPlan(row?.usage?.loginMethod), current: home === join(homedir(), ".codex"),
        windows: codexWindows(row), problem: null, readAt: iso(row?.usage?.updatedAt) });
    } catch { accounts.push({ label, plan: null, current: home === join(homedir(), ".codex"), windows: [], problem: "Usage could not be read." }); }
  }
  return { observedAt, accounts, problem: null };
}

function claudeWindows(usage: any): UsageWindow[] {
  const windows: UsageWindow[] = [];
  const add = (name: string, window: any) => {
    const usedPercent = percent(window?.pct);
    if (usedPercent === null) return;
    windows.push({ name, usedPercent, resetsAt: iso(window?.resetsAt),
      willLastToReset: typeof window?.willLastToReset === "boolean" ? window.willLastToReset : null,
      runsOutAt: window?.willLastToReset === false ? iso(window?.projectedExhaustionAt) : null });
  };
  add("5-hour", usage?.fiveHour); add("Weekly", usage?.sevenDay);
  for (const window of Array.isArray(usage?.scoped) ? usage.scoped : [])
    add(`Weekly · ${typeof window?.name === "string" && window.name ? `${window.name} only` : "one model"}`, window);
  return windows;
}
const ownClaudeReads = new Map<string, { version: string; nextAt: number; windows: UsageWindow[] | null; readAt: string | null }>();
const renewingOwnClaudeHomes = new Map<string, Promise<void>>();
const ownClaudeRenewalRetry = new Map<string, { version: string | null; failures: number; nextAt: number }>();

function liveAccessToken(home: string): string | null {
  try {
    const creds = JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8"))?.claudeAiOauth;
    const token = creds?.accessToken;
    const expiresAt = Number(creds?.expiresAt);
    if (typeof token !== "string" || !token) return null;
    if (Number.isFinite(expiresAt) && expiresAt <= Date.now() + 60_000) return null;
    return token;
  } catch { return null; }
}

async function renewClaudeHomeForUsage(home: string, rejected = false): Promise<void> {
  const inFlight = renewingOwnClaudeHomes.get(home);
  if (inFlight) return inFlight;
  if (!rejected && liveAccessToken(home)) return;
  if (!ownLoginRefreshable(home)) return;
  const path = join(home, ".credentials.json");
  let version: string | null = null;
  try {
    const stat = statSync(path);
    version = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch { return; }
  const retry = ownClaudeRenewalRetry.get(home);
  if (retry?.version === version && Date.now() < retry.nextAt) return;
  const failures = retry?.version === version ? retry.failures + 1 : 1;
  ownClaudeRenewalRetry.set(home, {
    version,
    failures,
    nextAt: Date.now() + Math.min(5 * 60_000 * 2 ** (failures - 1), 30 * 60_000),
  });

  const renewal = (async () => {
    // Renewing the home's own interactive login: no token may stand in for it.
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: home };
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    if (process.platform === "darwin" && home === join(homedir(), ".claude")) {
      delete env.CLAUDE_CONFIG_DIR;
    }
    const child = Bun.spawn([claudeExecutable, "-p", "/usage", "--no-session-persistence", "--output-format", "json"], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const deadline = setTimeout(() => child.kill(), 120_000);
    try {
      await child.exited;
      if (liveAccessToken(home)) {
        ownClaudeRenewalRetry.delete(home);
      }
    } finally {
      clearTimeout(deadline);
    }
  })().catch(() => {}).finally(() => {
    renewingOwnClaudeHomes.delete(home);
  });

  renewingOwnClaudeHomes.set(home, renewal);
  return renewal;
}

/** One account's windows from the usage endpoint, or null when it refuses this token. */
/**
 * Claude rate-limits its usage endpoint and says how long to wait. Until 2026-12-31 every account was
 * asked again every five minutes regardless, while the endpoint answered 429 with Retry-After of about
 * an hour for all three accounts at once, so usage stayed unknown after he had signed all three in.
 * One pause for the whole endpoint, because the refusal arrived for every account together.
 */
let usageReadPausedUntil = 0;
async function usageWindows(accessToken: string): Promise<UsageWindow[] | null> {
  if (Date.now() < usageReadPausedUntil) return null;
  const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: { authorization: `Bearer ${accessToken}`, "anthropic-beta": "oauth-2025-04-20",
      "user-agent": "Concierge/1.0" },
    signal: AbortSignal.timeout(12_000),
  });
  if (response.status === 429) {
    const seconds = Number(response.headers.get("retry-after"));
    usageReadPausedUntil = Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 15 * 60_000);
    return null;
  }
  if (!response.ok) return null;
  const usage: any = await response.json();
  const windows: UsageWindow[] = [];
  const add = (name: string, block: any) => {
    const usedPercent = percent(block?.utilization);
    if (usedPercent === null) return;
    windows.push({ name, usedPercent, resetsAt: iso(block?.resets_at), willLastToReset: null, runsOutAt: null });
  };
  add("5-hour", usage?.five_hour);
  add("Weekly", usage?.seven_day);
  for (const limit of Array.isArray(usage?.limits) ? usage.limits : [])
    if (limit?.kind === "weekly_scoped" && typeof limit?.scope?.model?.display_name === "string")
      add(`Weekly · ${limit.scope.model.display_name} only`, { utilization: limit.percent, resets_at: limit.resets_at });
  return windows;
}

const tokenReads = new Map<string, { issuedAt: string; nextAt: number; windows: UsageWindow[] | null; readAt: string | null }>();
/**
 * The provider's own allowance figures for a long-lived sign-in. Its token cannot read the usage
 * endpoint at all (403 "OAuth token does not meet scope requirement user:profile", seen 2026-12-31
 * once an hour-long 429 lifted), so every account on one stayed "usage unknown". Claude returns the
 * same subscription figures as headers on every reply, so one one-token reply from the smallest
 * model reads them; asked every 15 minutes to keep that cost negligible.
 */
async function headerWindows(accessToken: string): Promise<UsageWindow[] | null> {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20",
      "content-type": "application/json", "user-agent": "Concierge/1.0" },
    body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 1,
      system: "You are Claude Code, Anthropic's official CLI for Claude.", messages: [{ role: "user", content: "hi" }] }),
    signal: AbortSignal.timeout(30_000),
  });
  const header = (name: string) => response.headers.get(`anthropic-ratelimit-unified-${name}`);
  const windows: UsageWindow[] = [];
  const add = (name: string, key: string) => {
    const fraction = Number(header(`${key}-utilization`));
    if (header(`${key}-utilization`) === null || !Number.isFinite(fraction)) return;
    const reset = Number(header(`${key}-reset`));
    windows.push({ name, usedPercent: Math.round(fraction * 1000) / 10,
      resetsAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null, willLastToReset: null, runsOutAt: null });
  };
  add("5-hour", "5h");
  add("Weekly", "7d");
  return windows.length ? windows : null;
}
/**
 * Usage for an account running on its long-lived sign-in, read from the provider's reply headers.
 * A failed read says nothing about whether work can run, so it never marks the account signed out.
 */
async function longLivedWindows(home: string, token: ClaudeTokenRecord): Promise<{ windows: UsageWindow[]; readAt: string } | null> {
  let prior = tokenReads.get(home);
  if (!prior || prior.issuedAt !== token.issuedAt || Date.now() >= prior.nextAt) {
    let windows: UsageWindow[] | null = null;
    try { windows = await headerWindows(token.token); } catch { /* unknown */ }
    prior = { issuedAt: token.issuedAt, nextAt: Date.now() + 15 * 60_000, windows: windows?.length ? windows : null,
      readAt: windows?.length ? new Date().toISOString() : null };
    tokenReads.set(home, prior);
  }
  return prior.windows && prior.readAt ? { windows: prior.windows, readAt: prior.readAt } : null;
}

/** The runner launches from this home. claude-swap's separate copy can report an old refusal after
 * Accounts has filed a working login here, so a fresh own-home answer takes precedence. */
async function ownClaudeWindows(home: string): Promise<{ windows: UsageWindow[]; readAt: string } | null> {
  const path = join(home, ".credentials.json");
  let version: string;
  try { const stat = statSync(path); version = `${stat.mtimeMs}:${stat.size}`; }
  catch { return null; }
  const prior = ownClaudeReads.get(home);
  if (prior?.version === version && Date.now() < prior.nextAt)
    return prior.windows && prior.readAt ? { windows: prior.windows, readAt: prior.readAt } : null;

  let token = liveAccessToken(home);
  if (!token && ownLoginRefreshable(home)) {
    await renewClaudeHomeForUsage(home);
    token = liveAccessToken(home);
    try { const stat = statSync(path); version = `${stat.mtimeMs}:${stat.size}`; } catch {}
  }

  let windows: UsageWindow[] | null = null;
  let readAt: string | null = null;

  const fetchUsage = async (accessToken: string): Promise<boolean> => {
    const read = await usageWindows(accessToken);
    if (!read) return false;
    windows = read;
    readAt = new Date().toISOString();
    return true;
  };

  try {
    if (token) {
      const ok = await fetchUsage(token);
      if (!ok && ownLoginRefreshable(home)) {
        await renewClaudeHomeForUsage(home, true);
        const renewedToken = liveAccessToken(home);
        if (renewedToken) {
          try { const stat = statSync(path); version = `${stat.mtimeMs}:${stat.size}`; } catch {}
          await fetchUsage(renewedToken);
        }
      }
    }
  } catch { /* A failed read cannot invalidate the sign-in or the last provider reading. */ }
  ownClaudeReads.set(home, { version, nextAt: Date.now() + 5 * 60_000, windows, readAt });
  return windows && readAt ? { windows, readAt } : null;
}
/** Whether this home's own Claude login still holds a refresh token that has not expired. */
function ownLoginRefreshable(home: string): boolean {
  try {
    const login = JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8"))?.claudeAiOauth;
    if (typeof login?.refreshToken !== "string" || !login.refreshToken) return false;
    const until = Number(login.refreshTokenExpiresAt);
    return !Number.isFinite(until) || until > Date.now();
  } catch { return false; }
}
/**
 * Every recorded account whose folder holds no working sign-in. Signed in or out is a field on the
 * account, never whether it is listed: until 2026-12-20 only a lapsed long-lived sign-in was kept
 * here, so hey@tejas.nyc and tejastej.dc@gmail.com, whose interactive logins Claude had emptied,
 * vanished from Accounts and were never sent for renewal. A folder with no recorded address (the
 * old `second` experiment) names no account and stays out.
 */
export function signedOutAccounts(): string[] {
  let names: string[] = [];
  // A folder list that cannot be read fails the whole reading, so the owner keeps the previous one
  // instead of storing a reading that silently lost accounts. No folder at all means no accounts.
  try { names = readdirSync(accountFolderRoot("claude-code")).filter(name => !name.startsWith(".")); }
  catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return []; throw error; }
  return names.flatMap(name => {
    const home = join(accountFolderRoot("claude-code"), name);
    const label = loginConfirmedEmpty(home) ? claudeHomeRecordedAccount(home) : null;
    return label && !claudeAccountFolders(label).some(other => claudeHomeHasFileSignIn(other)) ? [label] : [];
  });
}
/** Signed out only on positive evidence: a readable login file with no renewal key, no usable
 * long-lived sign-in, and no Keychain that may hold the login. An unreadable or mid-replace file is
 * unknown, never a sign-out that would send the browser to renew a working account. */
function loginConfirmedEmpty(home: string): boolean {
  if (claudeHomeHasFileSignIn(home) || claudeHomeKeychainMayHoldLogin(home)) return false;
  try {
    const login = JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8"))?.claudeAiOauth;
    return !(typeof login?.refreshToken === "string" && login.refreshToken);
  } catch { return !!claudeTokenRecord(home); }
}
async function readClaude(): Promise<ProviderUsage> {
  const observedAt = new Date().toISOString();
  const homes = new Map(runnerAccountHomes("claude-code").map(account => [account.account, account.home]));
  const listed = await readClaudeSwapAccounts(homes);
  const accounts = listed.accounts;
  // claude-swap knows only the accounts added to it; an account signed in through Accounts has its own
  // runner home and is never added there (adding copies the login, which dies when the original renews).
  // Every signed-in home it does not list is read from that home's own login, as the owner's reader has
  // done since 2026-11-03: hey@tejas.nyc was missing from the runner's reading after usage moved here.
  for (const [label, home] of homes) {
    if (accounts.some(account => account.label === label)) continue;
    const token = usableClaudeToken(home);
    const own = await ownClaudeWindows(home) ?? (token ? await longLivedWindows(home, token) : null);
    accounts.push({ label, plan: null, current: home === join(homedir(), ".claude"), windows: own?.windows ?? [],
      problem: own ? null : token ? CLAUDE_TOKEN_USAGE_UNKNOWN : "Usage could not be read.", readAt: own?.readAt ?? null,
      ...(token ? { longLivedSignIn: { expiresAt: token.expiresAt } } : {}) });
  }
  // A recorded account with no working sign-in (an emptied login, or a long-lived one that expired
  // or was refused) is reported as signed out, so it is renewed instead of quietly disappearing.
  for (const label of signedOutAccounts()) {
    if (homes.has(label) || accounts.some(account => account.label === label)) continue;
    accounts.push({ label, plan: null, current: false, windows: [], signedOut: true, problem: "This account needs signing in again." });
  }
  return { observedAt, accounts, problem: accounts.length ? null : listed.problem };
}
async function readClaudeSwapAccounts(homes: Map<string, string>): Promise<{ accounts: AccountUsage[]; problem: string | null }> {
  if (!existsSync(claudeSwap)) return { accounts: [], problem: "claude-swap is not installed on this runner." };
  try {
    const list = JSON.parse(await read(claudeSwap, ["list", "--json"]));
    if (!Array.isArray(list?.accounts)) throw new Error("account list absent");
    const accounts: AccountUsage[] = [];
    for (const account of list.accounts) {
      const label = String(account?.email || account?.alias || `Account ${account?.number ?? "?"}`);
      const hasUsage = account?.usage != null;
      const usage = hasUsage ? account.usage : account?.lastGoodUsage ?? null;
      const status = String(account?.usageStatus ?? "");
      // Do not report another machine's saved login as a runner-owned account.
      const home = homes.get(label);
      if (!home) continue;
      const token = usableClaudeToken(home);
      const own = status === "ok" ? null : await ownClaudeWindows(home) ?? (token ? await longLivedWindows(home, token) : null);
      // claude-swap's status describes its own copy of the login, which goes stale when the real one
      // renews; token_expired only means a deferred refresh. The runner launches from its own home, so
      // that home's refresh token decides: on 2026-11-13 a routine access-token expiry made the own
      // read fail, claude-swap's stale copy said relogin_required, and the Mac's browser agent was sent
      // to renew a login whose refresh token was valid for three more weeks. A refresh token the
      // provider revoked early is caught by the refused turn that uses it.
      const longLived = token ? { longLivedSignIn: { expiresAt: token.expiresAt } } : {};
      if (token && !own && status !== "ok") {
        accounts.push({ label, plan: null, current: home === join(homedir(), ".claude"), windows: [],
          problem: CLAUDE_TOKEN_USAGE_UNKNOWN, readAt: null, ...longLived });
        continue;
      }
      const signedOut = !own && status === "relogin_required" && !ownLoginRefreshable(home);
      accounts.push({ label, plan: null, current: homes.get(label) === join(homedir(), ".claude"),
        windows: own?.windows ?? claudeWindows(usage), problem: own || status === "ok" ? null : signedOut
          ? "This account needs signing in again." : usage ? "Showing the last reading; the latest could not be taken." : "Usage could not be read.",
        ...(signedOut ? { signedOut: true } : {}), ...longLived,
        readAt: own?.readAt ?? iso(hasUsage ? account?.usageFetchedAt : account?.lastGoodFetchedAt) });
    }
    return { accounts, problem: null };
  } catch { return { accounts: [], problem: "Claude usage could not be read." }; }
}

/** Reads are snapshots only: no owner allowance decision or request state is imported or changed. */
export async function readRunnerProviderAccountReadings(): Promise<Record<"codex" | "claude-code", ProviderUsage>> {
  const [codex, claudeCode] = await Promise.all([readCodex(), readClaude()]);
  return { codex, "claude-code": claudeCode };
}

export { ownClaudeWindows, ownLoginRefreshable, renewClaudeHomeForUsage, liveAccessToken };
