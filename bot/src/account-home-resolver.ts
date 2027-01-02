/**
 * Home resolution — one path per account, per machine, deterministically.
 *
 * On 2026-11-19 a hand `claude /login` into the live root while the same account
 * already had a per-account folder caused `accounts.validate` to return
 * `resolution:"ambiguous"` for every Claude turn. The cause was that
 * `runnerAccountHomes` enumerated the live root and each per-account folder as
 * INDEPENDENT candidates, so two candidates could share one account label.
 *
 * The invariant this module enforces: for any `(provider, account_label)`,
 * at most ONE home is returned as the launch home. If the live root happens to
 * hold a login resolving to the same account as a per-account folder, the
 * per-account folder wins; the live root is recorded as a benign mirror. If the
 * live root holds a login for a label that has no per-account folder yet, the
 * resolver reports `new-account-in-live-root` so the operator can migrate; this
 * is never a dispatch refusal.
 *
 * See:
 * - `docs/incidents/2026-11-19-opus-only-refusal-blocked-every-claude-turn.md` (fault F3)
 * - `docs/plans/2026-11-19-provider-account-rebuild-architecture.md` §4
 */

import { readFileSync, readdirSync, writeFileSync, renameSync, existsSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { claudeHomeKeychainMayHoldLogin } from "./claude-keychain";
import { log } from "./log";
import { claudeHomeRecordedAccount, claudeRefreshToken, usableClaudeToken } from "./claude-token-login";

export type ResolverProvider = "claude-code" | "codex";

export type HomeRecord = Readonly<{
  provider: ResolverProvider;
  label: string;
  canonicalHome: string;
  liveRootMirror: boolean;  // live root also holds this same login
  liveRoot: string;         // the live root path on this machine
  accountId: string | null;
}>;

export type LiveRootNewAccount = Readonly<{
  provider: ResolverProvider;
  label: string;            // label the live root resolves to
  liveRoot: string;
  accountId: string | null;
}>;

export type ResolveHomeResult =
  | { kind: "none" }
  | { kind: "ambiguous"; count: number }
  | { kind: "resolved"; record: HomeRecord }
  | { kind: "new-account-in-live-root"; record: LiveRootNewAccount };

/**
 * Base path for home discovery. Default: `homedir()`. Tests override via
 * `setHomeRootForTesting` so a scratch dir can replace $HOME; `homedir()` does
 * not consult the `HOME` env var once a process has started on macOS.
 */
let homeRootOverride: string | null = null;

/** @internal — tests only */
export function setHomeRootForTesting(path: string | null): void {
  homeRootOverride = path;
}

export function homeRoot(): string {
  return homeRootOverride ?? homedir();
}

/** Live-root path for a provider on this machine. */
export function liveRootFor(provider: ResolverProvider): string {
  return join(homeRoot(), provider === "codex" ? ".codex" : ".claude");
}

/** Per-account folder root (`~/.claude-accounts` or `~/.codex-accounts`). */
export function accountFolderRoot(provider: ResolverProvider): string {
  return join(homeRoot(), provider === "codex" ? ".codex-accounts" : ".claude-accounts");
}

/**
 * Enumerate accounts known to this machine, deduped by label. Per-account folder wins
 * over live root. A live-root-only account (no folder yet) is NOT included; it is
 * surfaced through `liveRootOrphans` separately.
 */
export function listAccounts(provider: ResolverProvider): HomeRecord[] {
  return resolveAll(provider).resolved;
}

/**
 * The accounts whose only sign-in is the live root (no per-account folder).
 * The operator's `accounts adopt-live-root` CLI uses this list to decide what to migrate.
 */
export function liveRootOrphans(provider: ResolverProvider): LiveRootNewAccount[] {
  return resolveAll(provider).liveRootOrphans;
}

/**
 * Return the canonical home for a `(provider, label)`, deduping by label so a live-root
 * mirror can never create a second candidate. The three result kinds:
 *   - `resolved`: a per-account folder exists for this label; it is the launch home.
 *     `liveRootMirror` is true iff the live root is signed into the same label.
 *   - `new-account-in-live-root`: the live root is signed into this label but no
 *     per-account folder exists yet. Not a launch home; the operator can migrate.
 *   - `none`: no signed-in home holds this label on this machine.
 */
export function resolveAccountHome(provider: ResolverProvider, label: string): ResolveHomeResult {
  const { resolved, liveRootOrphans: orphans, ambiguousCounts } = resolveAll(provider);
  const records = resolved.filter(entry => entry.label === label);
  if (records.length === 1) return { kind: "resolved", record: records[0]! };
  const ambiguousCount = ambiguousCounts.get(label);
  if (ambiguousCount && ambiguousCount > 1) return { kind: "ambiguous", count: ambiguousCount };
  const orphan = orphans.find(entry => entry.label === label);
  if (orphan) return { kind: "new-account-in-live-root", record: orphan };
  return { kind: "none" };
}

/**
 * Every per-account Claude folder recorded as `label`, signed in or not. Filing a new sign-in into
 * an account's existing home must find it even after its login lapsed.
 */
export function claudeAccountFolders(label: string): string[] {
  let names: string[] = [];
  try { names = readdirSync(accountFolderRoot("claude-code")); } catch { return []; }
  return names.filter(name => !name.startsWith("."))
    .map(name => join(accountFolderRoot("claude-code"), name))
    .filter(home => claudeHomeRecordedAccount(home) === label);
}

type Enumerated = { resolved: HomeRecord[]; liveRootOrphans: LiveRootNewAccount[]; ambiguousCounts: Map<string, number> };

function resolveAll(provider: ResolverProvider): Enumerated {
  const liveRoot = liveRootFor(provider);
  const liveRootResolved = readHome(provider, liveRoot);
  const perAccount: Array<{ home: string; label: string; accountId: string | null }> = [];
  let names: string[] = [];
  try {
    names = readdirSync(accountFolderRoot(provider)).filter(name => !name.startsWith("."));
  } catch {
    names = [];
  }
  for (const name of names) {
    const home = join(accountFolderRoot(provider), name);
    const info = readHome(provider, home);
    if (!info) continue;
    perAccount.push({ home, label: info.label, accountId: info.accountId });
  }
  // Every per-account folder remains its own candidate so `accounts.validate` can
  // still refuse two folders claiming the same label as ambiguous. Downstream callers
  // detect that ambiguity by `.filter(c => c.label === label).length > 1` and treat it
  // as "no safe launch home". The dedup is only about suppressing the LIVE ROOT as a
  // second candidate when a per-account folder already carries the same label — the
  // F3 live-root-mirror case, where the two point at the same account.
  if (provider === "codex") collapseSameCodexAccount(perAccount);
  const labelsInPerAccount = new Set(perAccount.map(entry => entry.label));
  const labelCounts = new Map<string, number>();
  for (const entry of perAccount) labelCounts.set(entry.label, (labelCounts.get(entry.label) ?? 0) + 1);
  const resolved: HomeRecord[] = perAccount.map(entry => ({
    provider,
    label: entry.label,
    canonicalHome: entry.home,
    liveRootMirror: liveRootResolved?.label === entry.label,
    liveRoot,
    accountId: entry.accountId,
  }));
  const liveRootOrphans: LiveRootNewAccount[] = [];
  if (liveRootResolved && !labelsInPerAccount.has(liveRootResolved.label)) {
    liveRootOrphans.push({
      provider,
      label: liveRootResolved.label,
      liveRoot,
      accountId: liveRootResolved.accountId,
    });
  }
  return { resolved, liveRootOrphans, ambiguousCounts: labelCounts };
}

type RawHomeInfo = { label: string; accountId: string | null };

/**
 * Two Codex folders holding the SAME account (same label and same OpenAI account id) are one
 * account, not an ambiguity: the folder whose sign-in Codex refreshed last is its home. A label
 * shared by different account ids stays ambiguous. On 2027-01-01 the live-root heal had copied
 * tejas@chann.app into its plain-named folder while an account switch had parked the same login
 * in its hashed folder; the forecast kept choosing that account and the runner refused every
 * switch to it, so every new Codex session failed before doing anything.
 */
const reportedCodexDuplicates = new Set<string>();
function collapseSameCodexAccount(perAccount: Array<{ home: string; label: string; accountId: string | null }>): void {
  const groups = new Map<string, typeof perAccount>();
  for (const entry of perAccount) {
    if (!entry.accountId) continue;
    const key = `${entry.label}\u0000${entry.accountId}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ranked = [...group].sort((a, b) => codexSignInFreshness(b.home) - codexSignInFreshness(a.home) || a.home.localeCompare(b.home));
    const keep = ranked[0]!;
    for (const entry of ranked.slice(1)) perAccount.splice(perAccount.indexOf(entry), 1);
    const signature = ranked.map(entry => entry.home).join("|") + `>${keep.home}`;
    if (!reportedCodexDuplicates.has(signature)) {
      reportedCodexDuplicates.add(signature);
      log("warn", "codex_account_duplicate_homes_collapsed", { label: keep.label, kept: keep.home, set_aside: ranked.slice(1).map(entry => entry.home) });
    }
  }
}

/** When Codex last refreshed this folder's sign-in: its recorded refresh time, else the file time. */
export function codexSignInFreshness(home: string): number {
  const authPath = join(home, "auth.json");
  const recorded = Date.parse(readJsonFile(authPath)?.last_refresh ?? "");
  if (Number.isFinite(recorded)) return recorded;
  try { return statSync(authPath).mtimeMs; } catch { return 0; }
}

function readHome(provider: ResolverProvider, home: string): RawHomeInfo | null {
  return provider === "codex" ? readCodexHome(home) : readClaudeHome(home);
}

function readCodexHome(home: string): RawHomeInfo | null {
  const authPath = join(home, "auth.json");
  let credentials = readJsonFile(authPath);
  let id = credentials?.tokens?.account_id;
  let token = credentials?.tokens?.id_token;
  // Self-heal the Codex credential split-brain, mirroring the Claude side (2026-12-02):
  // a per-account folder with no `auth.json` whose folder name encodes an email that
  // matches the live `~/.codex` sign-in gets its auth copied from the live root. The
  // folder name convention is `<email-with-dots-and-ats-replaced-by-dashes>[-<hash>]`;
  // we compare against the live root's parsed email.
  const liveRoot = liveRootFor("codex");
  // Trigger the heal when ANY of account_id, id_token, or refresh_token is missing.
  // Sol review 2026-12-02: the prior condition `!id || !token` missed the "has both but
  // no refresh_token" case — the exact shape we see when an OAuth refresh wrote the
  // refresh token to the live root and left the per-account folder with stale access
  // tokens only.
  const refreshToken = credentials?.tokens?.refresh_token;
  const credentialsIncomplete = !id || !token || typeof refreshToken !== "string" || !refreshToken;
  if (credentialsIncomplete && home !== liveRoot) {
    const liveAuthPath = join(liveRoot, "auth.json");
    const liveCredentials = readJsonFile(liveAuthPath);
    const liveId = liveCredentials?.tokens?.account_id;
    const liveToken = liveCredentials?.tokens?.id_token;
    const liveRefresh = liveCredentials?.tokens?.refresh_token;
    if (typeof liveId === "string" && liveId && typeof liveToken === "string" && typeof liveRefresh === "string") {
      let liveEmail: string | null = null;
      try {
        const claims = JSON.parse(Buffer.from(liveToken.split(".")[1] ?? "", "base64url").toString("utf8"));
        if (typeof claims?.email === "string") liveEmail = claims.email;
      } catch { /* malformed token payload */ }
      // Codex per-account folders are named from the label via lowercase + dots/at → dashes,
      // truncated to 64 chars to match `provider-accounts.ts`'s `profileId` convention. We
      // only heal the EXACT-named folder, never a hashed-disambiguator variant: healing
      // every matching folder would make the account resolve ambiguously.
      const folderName = basename(home);
      const expectedFolderBase = liveEmail
        ? liveEmail.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64)
        : null;
      const folderNameMatches = expectedFolderBase && folderName === expectedFolderBase;
      // Beyond the folder-name match, require positive evidence that this folder was
      // previously used by Codex for this account. Two signals qualify:
      //   - the folder already has an `auth.json` whose `tokens.account_id` matches the
      //     live root's `account_id` (same account, just incomplete / missing refresh);
      //   - the folder has at least one `auth.json.superseded-*` archive, i.e., Codex has
      //     written an auth file here before.
      // Both signals indicate operator intent to use this folder for this account; a
      // bare empty directory with a matching name is NOT enough to heal.
      const priorCodexEvidence = (() => {
        if (credentials?.tokens?.account_id === liveId) return true;
        try {
          return readdirSync(home).some(name => name.startsWith("auth.json.superseded-"));
        } catch {
          // Fail closed: without evidence we don't heal, same as the Claude sibling scan.
          return false;
        }
      })();
      if (folderNameMatches && priorCodexEvidence) {
        const tmp = `${authPath}.heal-${randomBytes(6).toString("hex")}`;
        try {
          writeFileSync(tmp, JSON.stringify(liveCredentials), { mode: 0o600 });
          renameSync(tmp, authPath);
          log("warn", "codex_account_home_credentials_healed_from_live_root", {
            home, label: liveEmail, live_root: liveRoot,
            live_credentials_mtime_ms: existsSync(liveAuthPath) ? statSync(liveAuthPath).mtimeMs : null,
          });
          credentials = liveCredentials;
          id = liveId;
          token = liveToken;
        } catch (error) {
          try { unlinkSync(tmp); } catch { /* temp absent or already removed */ }
          const err = error as NodeJS.ErrnoException;
          log("warn", "codex_account_home_credentials_heal_failed", {
            home, label: liveEmail ?? null,
            error: err?.message ?? String(error),
            error_code: err?.code ?? null,
            error_syscall: err?.syscall ?? null,
          });
        }
      }
    }
  }
  if (typeof id !== "string" || !id || typeof token !== "string") return null;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return { label: typeof claims?.email === "string" ? claims.email : id, accountId: id };
  } catch {
    return { label: id, accountId: id };
  }
}

/** Who a signed-in Claude home is, or null when it holds no sign-in. Runners ask the same question. */
export function readClaudeHome(home: string): RawHomeInfo | null {
  const credentialsPath = join(home, ".credentials.json");
  let credentials = readJsonFile(credentialsPath);
  let refresh = claudeRefreshToken(home);
  const longLived = usableClaudeToken(home);
  // Self-heal the credential split-brain (2026-12-02 incident): Claude Code's OAuth
  // refresh sometimes writes a refreshed credential file to the live `~/.claude` root
  // instead of to the per-account folder its subprocess was launched from. The
  // per-account folder is left with a `.credentials.json` present but with an empty
  // refreshToken and expiresAt=0, which used to make the folder read as signed-out.
  // Before 2026-12-02 one conversation stayed held for two hours in that state. When
  // we see the symptom here — per-account folder claims a label via `.account-email`
  // or `.claude.json.oauthAccount.emailAddress` AND the live root is signed in to the
  // same label — copy the live root's credentials into the per-account folder atomically.
  // The next launch finds a working home.
  const liveRoot = liveRootFor("claude-code");
  if (!refresh && !longLived && home !== liveRoot) {
    const claimed = readTextFile(join(home, ".account-email"))
      ?? readJsonFile(join(home, ".claude.json"))?.oauthAccount?.emailAddress;
    if (typeof claimed === "string" && claimed) {
      const liveCredentialsPath = join(liveRoot, ".credentials.json");
      const liveCredentials = readJsonFile(liveCredentialsPath);
      const liveRefresh = liveCredentials?.claudeAiOauth?.refreshToken;
      const liveEmail = readJsonFile(join(homeRoot(), ".claude.json"))?.oauthAccount?.emailAddress;
      // Only heal if (a) live root really is signed in to this label, AND (b) no OTHER
      // per-account folder either currently serves this label OR could serve it after a
      // heal. Healing a second folder for the same label would turn a working resolve
      // into an ambiguous one, and the ambiguous-after-concurrent-heal case must not
      // happen even if two processes race on the same resolveAll — so we count the
      // folders that CLAIM the label (via `.account-email` or `oauthAccount.emailAddress`),
      // not just the ones that already serve it, and bail if more than one.
      //
      // The sibling scan FAILS CLOSED: if `readdirSync` throws (EACCES, EPERM, transient
      // I/O) we treat it as "a competing claim might exist" and skip the heal. Returning
      // "no competing claim" on a read failure could promote a cleared folder to working
      // while an enumerable but unreadable sibling still carries the label, which is
      // exactly the signed-out-to-ambiguous worsening the heal is meant to prevent.
      const competingClaimPossible = (() => {
        const siblingsRoot = dirname(home);
        let siblings: string[];
        try { siblings = readdirSync(siblingsRoot).filter(name => !name.startsWith(".")); }
        catch { return true; }
        let claimsMatching = 1; // this folder's own claim
        for (const siblingName of siblings) {
          const siblingHome = join(siblingsRoot, siblingName);
          if (siblingHome === home) continue;
          const siblingLabel = readTextFile(join(siblingHome, ".account-email"))
            ?? readJsonFile(join(siblingHome, ".claude.json"))?.oauthAccount?.emailAddress;
          if (siblingLabel === claimed) claimsMatching++;
          if (claimsMatching > 1) return true;
        }
        return false;
      })();
      // We also require that the live-root `.claude.json` and `.credentials.json`
      // agree on account identity (they're separate files and in principle can
      // drift). We trust the outer `.claude.json.oauthAccount.emailAddress` as the
      // identity side and only take the credentials if their email matches it. In
      // the common case they're co-written by Claude Code, so this agreement holds
      // trivially; the check guards against the rare race where only one file was
      // updated when Claude Code was interrupted mid-rotation.
      if (typeof liveRefresh === "string" && liveRefresh
          && typeof liveEmail === "string" && liveEmail === claimed
          && !competingClaimPossible) {
        const tmp = `${credentialsPath}.heal-${randomBytes(6).toString("hex")}`;
        try {
          writeFileSync(tmp, JSON.stringify(liveCredentials), { mode: 0o600 });
          renameSync(tmp, credentialsPath);
          log("warn", "claude_account_home_credentials_healed_from_live_root", {
            home, label: claimed, live_root: liveRoot,
            live_credentials_mtime_ms: existsSync(liveCredentialsPath) ? statSync(liveCredentialsPath).mtimeMs : null,
          });
          credentials = liveCredentials;
          refresh = liveRefresh;
          // NOTE: do NOT clear `claude_home_signed_out` here. Sol second-pass review flagged
          // this as premature — copying a refresh token into a folder proves the file was
          // repaired, not that Anthropic accepts the token. The signed-out row is cleared
          // through the normal `markClaudeHomeVerified` pipeline after a successful
          // `claudeCredentialsAnswer` check, which does a real auth probe. The heal is still
          // valuable: the account-home resolver now returns `resolved` for the account on the
          // next call, which lets the activation loop run the verification check that owns
          // the signed-out clear.
        } catch (error) {
          try { unlinkSync(tmp); } catch { /* temp absent or already removed */ }
          const err = error as NodeJS.ErrnoException;
          log("warn", "claude_account_home_credentials_heal_failed", {
            home, label: claimed,
            error: err?.message ?? String(error),
            error_code: err?.code ?? null,
            error_syscall: err?.syscall ?? null,
          });
        }
      }
    }
  }
  // On a Mac, Claude Code keeps the login in the Keychain and writes no file. Reading only the
  // file found no Claude home on the Mac and failed every Mac Claude turn (2026-11-20).
  if (!refresh && !longLived && !claudeHomeKeychainMayHoldLogin(home)) return null;
  const recorded = readTextFile(join(home, ".account-email"));
  const live = readJsonFile(join(homeRoot(), ".claude.json"))?.oauthAccount?.emailAddress;
  const subscription = credentials?.claudeAiOauth?.subscriptionType;
  const plan = typeof subscription === "string" && subscription
    ? `Claude ${subscription.charAt(0).toUpperCase()}${subscription.slice(1)}` : "Claude subscription";
  const label = recorded ?? longLived?.account ?? (home === liveRoot && typeof live === "string" && live ? live : plan);
  const accountId = refresh ? createHash("sha256").update(refresh).digest("hex").slice(0, 16)
    : longLived ? `long-lived:${longLived.issuedAt}` : null;
  return { label, accountId };
}

function readJsonFile(path: string): any | null {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function readTextFile(path: string): string | null {
  try { const value = readFileSync(path, "utf8").trim(); return value || null; } catch { return null; }
}
