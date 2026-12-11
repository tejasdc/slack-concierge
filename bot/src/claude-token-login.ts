/**
 * A Claude account's long-lived sign-in: the one-year OAuth token `claude setup-token` issues for
 * unattended work, kept in the account's own home beside (never instead of) its interactive login.
 *
 * On 2026-12-02 both server logins reached Claude's hard time limit at the same hour and all Claude
 * work stopped for five hours. Claude's documented unattended path is this token, passed to the
 * process as CLAUDE_CODE_OAUTH_TOKEN with the account's CLAUDE_CONFIG_DIR kept, so a resumed
 * conversation finds its history where it always was.
 *
 * Only this module reads or writes the token file. The token is read on the machine that launches
 * Claude, at launch; it never goes into a runner job, the ledger, a log or a prompt, and it is
 * never copied between homes. Deliberately imports no owner state: the runner and the agent shell's
 * `claude` launcher use it.
 */
import { createHash } from "node:crypto";
import { linkSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CLAUDE_TOKEN_FILE = ".oauth-token.json";
export const CLAUDE_TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60_000;
/** How long before expiry a new long-lived sign-in is asked for. */
export const CLAUDE_TOKEN_NOTICE_MS = 30 * 24 * 60 * 60_000;
/** What the allowance reading says when neither the home's own login nor the token can read usage. */
export const CLAUDE_TOKEN_USAGE_UNKNOWN = "Usage unknown; running on its long-lived sign-in";
/** A whole token: the prefix and a long body, so a cut-off one does not pass for it. */
export const CLAUDE_TOKEN_PATTERN = /sk-ant-oat01-[A-Za-z0-9_-]{80,}/;
/** A refusal counts against a token only when a second one follows at least this long after it... */
export const CLAUDE_TOKEN_CONFIRM_MS = 2 * 60_000;
/** ...and within this long; an older lone refusal is forgotten. */
const CLAUDE_TOKEN_SUSPICION_MS = 60 * 60_000;

export type ClaudeTokenRecord = Readonly<{ token: string; account: string; issuedAt: string; expiresAt: string }>;

/** The home's token record whether or not it is still usable, or null when there is none. */
export function claudeTokenRecord(home: string): ClaudeTokenRecord | null {
  try {
    const value = JSON.parse(readFileSync(join(home, CLAUDE_TOKEN_FILE), "utf8"));
    if (typeof value?.token !== "string" || !value.token || typeof value.account !== "string" || !value.account
      || !Number.isFinite(Date.parse(value.issuedAt)) || !Number.isFinite(Date.parse(value.expiresAt))) return null;
    return value as ClaudeTokenRecord;
  } catch { return null; }
}

function recordedEmail(home: string): string | null {
  try { return readFileSync(join(home, ".account-email"), "utf8").trim() || null; } catch { return null; }
}

/** The token a launch from this home may use: unexpired, not refused, and for the home's own account. */
export function usableClaudeToken(home: string, now = Date.now()): ClaudeTokenRecord | null {
  const record = claudeTokenRecord(home);
  if (!record || Date.parse(record.expiresAt) <= now || refusalOf(home, record).refusedAt) return null;
  const recorded = recordedEmail(home);
  return recorded && recorded !== record.account ? null : record;
}

/**
 * What has been refused is kept beside the token file, under a name taken from that exact token. A
 * refusal therefore never rewrites the token file, and cannot touch a newer token filed meanwhile.
 */
function refusalFile(home: string, record: ClaudeTokenRecord): string {
  return join(home, `${CLAUDE_TOKEN_FILE}.refusal-${createHash("sha256").update(record.token).digest("hex").slice(0, 16)}`);
}
function refusalOf(home: string, record: ClaudeTokenRecord): { suspectedAt?: string; refusedAt?: string } {
  try { return JSON.parse(readFileSync(refusalFile(home, record), "utf8")) ?? {}; } catch { return {}; }
}

/** The refresh token of the home's interactive login, when it holds one on disk. */
export function claudeRefreshToken(home: string): string | null {
  try {
    const refresh = JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8"))?.claudeAiOauth?.refreshToken;
    return typeof refresh === "string" && refresh ? refresh : null;
  } catch { return null; }
}

/**
 * Whether this home holds a sign-in on disk that work can start from: an interactive login or a
 * usable long-lived token. (A Mac's Keychain login is asked about separately, claude-keychain.ts.)
 */
export function claudeHomeHasFileSignIn(home: string, now = Date.now()): boolean {
  return claudeRefreshToken(home) !== null || usableClaudeToken(home, now) !== null;
}

/** The account a home is recorded as, from its name file or its token record. */
export function claudeHomeRecordedAccount(home: string): string | null {
  return recordedEmail(home) ?? claudeTokenRecord(home)?.account ?? null;
}

/**
 * Make `environment` carry exactly this home's long-lived sign-in: an inherited token is always
 * dropped, and when the home has a usable one it is set and the API credentials that would take
 * precedence over it are removed. Returns whether a token was set.
 */
export function applyClaudeHomeSignIn(environment: Record<string, string | undefined>, home: string | null | undefined): boolean {
  delete environment.CLAUDE_CODE_OAUTH_TOKEN;
  const record = home ? usableClaudeToken(home) : null;
  if (!record) return false;
  delete environment.ANTHROPIC_API_KEY;
  delete environment.ANTHROPIC_AUTH_TOKEN;
  environment.CLAUDE_CODE_OAUTH_TOKEN = record.token;
  return true;
}

/** After environments are merged: a token launch never carries credentials that outrank the token. */
export function dropCredentialsOutrankingClaudeToken(environment: Record<string, string | undefined>,
  selected: Record<string, string | undefined>): void {
  if (!selected.CLAUDE_CODE_OAUTH_TOKEN) return;
  delete environment.ANTHROPIC_API_KEY;
  delete environment.ANTHROPIC_AUTH_TOKEN;
}

/**
 * The account `claude auth status --json` confirms for `home`. A token sign-in reports no email
 * (`authMethod: "oauth_token"`), so its identity is the one recorded when the token was issued.
 * Claude does not check the token to answer this; a refused token shows up on the turn using it.
 */
export function claudeStatusAccount(status: unknown, home: string): string | null {
  const answer = status as { loggedIn?: unknown; authMethod?: unknown; email?: unknown } | null;
  if (answer?.loggedIn !== true) return null;
  if (answer.authMethod === "oauth_token") return usableClaudeToken(home) ? claudeHomeRecordedAccount(home) : null;
  return typeof answer.email === "string" && answer.email ? answer.email : null;
}

export type ClaudeHomeSignIn = 'signed-in' | 'signed-out' | 'unverified';

/** Classify the CLI launched with this exact home. An unanswered probe cannot revoke a login. */
export function claudeHomeSignInStatus(output:string,code:number|null,home:string,account:string):ClaudeHomeSignIn {
  try {
    const status=JSON.parse(output);
    if(typeof status?.configDirectory!=='string'||realpathSync(status.configDirectory)!==realpathSync(home))return 'unverified';
    if(code===1&&status?.loggedIn===false&&status?.authMethod==='none'&&status?.apiProvider==='firstParty')
      return 'signed-out';
    if(code!==0||!['claude.ai','oauth_token'].includes(status?.authMethod)||status.apiProvider!=='firstParty'
      ||claudeStatusAccount(status,home)!==account)return 'unverified';
    return 'signed-in';
  } catch { return 'unverified'; }
}

/**
 * Whether a turn's failure is Claude itself refusing the sign-in it was launched with. A launch that
 * never reached Claude (the launcher's or the runner's own refusal) says nothing about a token.
 */
export function isClaudeSignInRefusedByProvider(message: string): boolean {
  if (/could not start|no request was sent/i.test(message)) return false;
  return /failed to authenticate|authentication_error|\b401\b|invalid bearer token|oauth token.{0,40}(expired|revoked|invalid)|please run \/login/i.test(message);
}

function writeReplacing(target: string, content: unknown): void {
  const staged = `${target}.new-${process.pid}-${Date.now()}`;
  writeFileSync(staged, JSON.stringify(content), { mode: 0o600, flag: "wx" });
  renameSync(staged, target);
}

/** File a newly issued token into its account's home. Running turns keep theirs; new ones use this. */
export function fileClaudeToken(home: string, account: string, token: string, now = Date.now()): ClaudeTokenRecord {
  const recorded = recordedEmail(home);
  if (recorded && recorded !== account) throw new Error("That Claude folder belongs to a different account.");
  const record = { token, account, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + CLAUDE_TOKEN_LIFETIME_MS).toISOString() };
  const target = join(home, CLAUDE_TOKEN_FILE);
  // A second name for the old file first, so there is no instant without a token file.
  try { linkSync(target, `${target}.superseded-${now}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  writeReplacing(target, record);
  if (!recorded) writeFileSync(join(home, ".account-email"), account, { mode: 0o600 });
  return record;
}

/**
 * A turn that started at `usedSinceMs` was refused its sign-in while using this home's token. One
 * refusal can be Anthropic's passing fault, and giving up a one-year sign-in needs a person to
 * replace it, so the first only records suspicion: that turn waits like any sign-in refusal and is
 * tried again. A second refusal at least two minutes later stops the token being used; the home
 * falls back to its interactive login and a new sign-in is asked for. A token issued after the turn
 * started is not the one it used and is left alone.
 */
export function markClaudeTokenRefused(home: string, usedSinceMs: number, now = Date.now()): "refused" | "suspected" | "ignored" {
  const record = usableClaudeToken(home, now);
  if (!record || Date.parse(record.issuedAt) >= usedSinceMs) return "ignored";
  const since = Date.parse(refusalOf(home, record).suspectedAt ?? "");
  if (!(now - since <= CLAUDE_TOKEN_SUSPICION_MS)) {
    writeReplacing(refusalFile(home, record), { suspectedAt: new Date(now).toISOString() });
    return "suspected";
  }
  if (now - since < CLAUDE_TOKEN_CONFIRM_MS) return "suspected";
  writeReplacing(refusalFile(home, record), { suspectedAt: new Date(since).toISOString(), refusedAt: new Date(now).toISOString() });
  return "refused";
}
