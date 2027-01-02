/** Provider-account facts and actions that belong to this runner's machine. */
import { codexDaemonImageCommand } from './agent-ledger-image-boundary';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { readRunnerProviderAccountReadings } from "./runner-provider-account-readings";
import { ProviderLoginManager, endLoginGroup, endLoginProcess, loginGroupMembers, loginProcessGroup, type AuthLoginStartResult } from "./auth-login";
import { log } from "./log";
import { API_CREDITS_ACCOUNT, apiCreditsConfigDir } from "./claude-api-route";
import { codexUpdaterDisabled } from "./codex-updater-settings";
import { MANAGED_CODEX, controlSocketListeners, holdCodexDaemonAutoStart, startCodexDaemonInOwnScope } from "./codex-daemon-file-limit";
import { CodexAppServerClient, codexAppServerSocketPath } from "./codex-app-server-client";
import { useCodexResetCredit } from "./codex-reset-credit";
import { readRunnerGoogleUsage } from "./runner-google-usage";
import {createConnection} from 'node:net';
import { CLAUDE_SCRATCH, isClaudePerLogin } from './claude-home-entries';
import { claudeAccountFolders, listAccounts as listAccountsFromResolver, liveRootFor, liveRootOrphans, readClaudeHome } from './account-home-resolver';
import { applyClaudeHomeSignIn, claudeStatusAccount, fileClaudeToken, markClaudeTokenRefused } from './claude-token-login';
import { claudeSetupTokenCommand, claudeSetupTokenScreen } from './claude-setup-token';
import {observeAppliedRuntimeMaintenance,progressRuntimeMaintenance,sameRuntime,sameRuntimeMaintenanceBinding,type RuntimeMaintenanceBinding,type RuntimeMaintenanceState,type RuntimeMaintenanceObservation} from './codex-runtime-maintenance';
import {isProcessIdentityAlive,processIdentity,type ProcessIdentity} from './runtime-identity';
import {LEDGER_IMAGE_PATH} from './agent-ledger-image-boundary';
import {claudeUsageAllowanceModel} from './aliases';
import {isClaudeUsageExhaustion} from './provider-failures';
import {archivedClaudeTranscript} from './claude-archive-resume';

type AccountProvider = "codex" | "claude-code";
const providers = new Set<AccountProvider>(["codex", "claude-code"]);
type SignInStatus = "starting" | "awaiting_code" | "awaiting_approval" | "completing" | "completed" | "failed" | "interrupted";
type SignInOperation = { id: string; provider: AccountProvider; status: SignInStatus; stageHome: string; url?: string; userCode?: string|null; account?: string; detail?: string;
  /** The process running this sign-in, while it is running, so a later runner can end what this one leaves behind. */
  process?: ProcessIdentity;
  /** A one-year sign-in being issued into this named account's existing home (claude-token-login.ts). */
  longLived?: boolean };
const signinJournal = join(process.env.CONCIERGE_RUNNER_STATE?.trim() || join(homedir(), ".local", "state", "concierge-runner"), "provider-signin-state.json");
const activationJournal = join(process.env.CONCIERGE_RUNNER_STATE?.trim() || join(homedir(), ".local", "state", "concierge-runner"), "codex-activation-state.json");
const signinOperations = new Map<string, SignInOperation>();
const pendingSignins = new Map<AccountProvider, string>();
type ActivationOperation = { id: string; account: string; status: "starting" | "applied" | "failed" | "uncertain"; detail?: string;runtimeMaintenance?:RuntimeMaintenanceState };
const activationOperations = new Map<string, ActivationOperation>();
let unmanagedRepair:Promise<{status:string;detail?:string}>|null=null;
let codexRepairActive=false;
let runtimeMaintenanceReserved=false;
function runtimeMaintenanceDurable(row:ActivationOperation){return row.status==='applied'&&row.runtimeMaintenance?.phase==='applied';}
function runtimeMaintenancePending(){return runtimeMaintenanceReserved||[...activationOperations.values()].some(row=>row.runtimeMaintenance&&!runtimeMaintenanceDurable(row));}
export function runnerCodexRepairActive():boolean{return codexRepairActive||runtimeMaintenancePending();}

export function runnerCodexServerNeedsRehome(versionOutput:string,hasRunnerState:boolean|null):boolean {
  return versionOutput.includes('"backend":"pid"')&&hasRunnerState===false;
}
export function runnerCodexRehomeIsProven(expectedAccount:string|null,actualAccount:string|null,versionOutput:string,hasRunnerState:boolean|null):boolean {
  return !!expectedAccount&&actualAccount===expectedAccount&&versionOutput.includes('"backend":"pid"')&&hasRunnerState===true;
}

function processHasRunnerState(pid:number):boolean|null {
  try{return readFileSync(`/proc/${pid}/environ`).toString().split("\0").some(entry=>entry.startsWith("CONCIERGE_RUNNER_STATE=")&&entry.length>"CONCIERGE_RUNNER_STATE=".length);}
  catch{return null;}
}

function writeSignInState(operation: SignInOperation) {
  const rows = [...signinOperations.values()].map(({id,provider,status,account,detail,longLived,process:child}) => ({id,provider,status,account,detail,longLived,
    ...(child&&["starting","awaiting_code","awaiting_approval","completing"].includes(status)?{process:child}:{}),
    updatedAt:Date.now()}));
  mkdirSync(join(signinJournal, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(`${signinJournal}.tmp`, JSON.stringify(rows), { mode: 0o600 });
  renameSync(`${signinJournal}.tmp`, signinJournal);
}

/**
 * End a sign-in process this runner left behind, named by the exact process the journal recorded.
 * A sign-in that was waiting when the runner died keeps running: the runner unit is
 * `KillMode=process`, so systemd ends only the runner itself and deliberately leaves the children
 * it means to keep (its Codex App Server among them). Marking the operation interrupted said the
 * wait was over while the provider CLI was still holding it — on 2026-11-06 one `claude auth login`
 * ran for eleven days and many restarts before an unrelated inventory noticed it.
 *
 * The recorded start time is what makes this safe: without it a reused process id would name
 * whatever now holds it. No proof, no signal — the operation says so instead, and nothing guesses
 * from a command line.
 */
export type LeftoverSignIn = { detail: string; confirmed?: Promise<string> };

export function endLeftoverSignIn(row: {id:string;provider:AccountProvider;process?:unknown}): LeftoverSignIn | null {
  const recorded = row.process as Partial<ProcessIdentity> | undefined;
  const identity: ProcessIdentity | null = typeof recorded?.pid === "number" && typeof recorded.bootId === "string"
    && typeof recorded.startTicks === "string" ? { pid: recorded.pid, bootId: recorded.bootId, startTicks: recorded.startTicks } : null;
  if (!identity) {
    log("warn", "provider_signin_leftover_unidentified", { operation_id: row.id, provider: row.provider });
    return { detail: "The runner restarted during sign-in and this one recorded no process, so whether its sign-in command is still running could not be established. Start a new sign-in operation." };
  }
  if (!isProcessIdentityAlive(identity)) {
    log("info", "provider_signin_leftover_already_gone", { operation_id: row.id, provider: row.provider });
    return null;
  }
  // Read the group before signalling anything: once the shell goes, the group number is no
  // longer provably this sign-in's, and each member recorded here stays addressable on its own.
  const members = loginGroupMembers(identity.pid);
  endLoginGroup(identity.pid, "SIGTERM");
  log("info", "provider_signin_leftover_ending", { operation_id: row.id, provider: row.provider, members: members.length });
  return {
    detail: "The runner restarted during sign-in, and the sign-in command it left running is being ended. Start a new sign-in operation.",
    confirmed: confirmLeftoverEnded(row, identity.pid, members),
  };
}

/**
 * The recorded members plus anything that joined their group since it was read. A shell can start
 * its CLI, and a CLI its helpers, after the first read: on 2026-11-18 GitHub's runner read the
 * group between a shell starting its child shell and that shell starting the command, so the
 * command was never recorded, ignored SIGTERM, was never forced, and kept the release check
 * waiting ten minutes while the operation said "ended".
 *
 * The group number is re-read only while a recorded member is still alive inside it. A process
 * group's number cannot be handed to a new group while any member of the old one lives, so at
 * that moment every process in it is this sign-in's; each found member is then addressed on its
 * own identity like the recorded ones.
 */
function membersStillInGroup(group: number, known: ProcessIdentity[]): ProcessIdentity[] {
  const groupProven = known.some(member => isProcessIdentityAlive(member) && loginProcessGroup(member.pid) === group);
  if (!groupProven) return known;
  const merged = new Map(known.map(member => [`${member.pid}:${member.startTicks}`, member]));
  for (const member of loginGroupMembers(group)) merged.set(`${member.pid}:${member.startTicks}`, member);
  return [...merged.values()];
}

/**
 * Wait out the polite signal, end each member that ignored it by its own identity, and report
 * only what is then true. The claim is about the provider CLI, not the shell that ran it: a CLI
 * that ignores SIGTERM outlives a shell that does not, so a shell's exit proves nothing, and
 * saying "ended" on that basis is how a wait outlives its operation while looking settled.
 */
async function confirmLeftoverEnded(row: {id:string;provider:AccountProvider}, group: number, recorded: ProcessIdentity[]): Promise<string> {
  const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms).unref());
  await settle(2_000);
  let members = recorded;
  // A member forced in one round cannot start anything afterwards, so a few rounds settle it;
  // each round re-reads the group only on the proof described at membersStillInGroup.
  for (let round = 0; round < 3; round++) {
    const current = membersStillInGroup(group, members);
    const grew = current.length > members.length;
    members = current;
    for (const member of members) if (isProcessIdentityAlive(member)) endLoginProcess(member.pid, "SIGKILL");
    if (round > 0 && !grew) break;
    await settle(100);
  }
  await settle(1_000);
  const surviving = members.filter(isProcessIdentityAlive);
  if (!surviving.length) {
    log("warn", "provider_signin_leftover_ended", { operation_id: row.id, provider: row.provider, members: members.length });
    return "The runner restarted during sign-in, and the sign-in command it left running has been ended. Start a new sign-in operation.";
  }
  log("error", "provider_signin_leftover_survived", { operation_id: row.id, provider: row.provider,
    members: members.length, surviving: surviving.length });
  return "The runner restarted during sign-in, and the sign-in command it left running did not stop when it was asked to and then forced; it is still running. Start a new sign-in operation, and have this machine's leftover looked at.";
}

try {
  const prior = JSON.parse(readFileSync(signinJournal, "utf8"));
  if (Array.isArray(prior)) for (const row of prior) {
    if (row && typeof row.id === "string" && providers.has(row.provider) && typeof row.status === "string") {
      const active = ["starting","awaiting_code","awaiting_approval","completing"].includes(row.status);
      const status: SignInStatus = active ? "interrupted" : row.status;
      // Reconciling before the row is recorded keeps one statement of what happened: the detail
      // the caller reads is written by whatever actually became of the process. Ending takes a
      // few seconds to establish, so the first detail says it is under way and the confirmed
      // one replaces it; the status is terminal throughout, and only the detail changes.
      const leftover = active ? endLeftoverSignIn(row) : null;
      if (leftover?.confirmed) void leftover.confirmed.then(detail => {
        const operation = signinOperations.get(row.id);
        if (!operation || operation.status !== "interrupted") return;
        operation.detail = detail;
        writeSignInState(operation);
      }).catch(() => { /* the detail stays as the one written below */ });
      if (["interrupted","completed","failed"].includes(status)) signinOperations.set(row.id, {
        id: row.id, provider: row.provider, status, stageHome: "",
        ...(typeof row.account === "string" ? { account: row.account } : {}),
        ...(row.longLived === true ? { longLived: true } : {}),
        ...(active ? { detail: leftover?.detail ?? "The runner restarted during sign-in. Start a new sign-in operation." }
          : typeof row.detail === "string" ? { detail: row.detail } : {}),
      });
    }
  }
} catch { /* first start */ }

try {
  const prior = JSON.parse(readFileSync(activationJournal, "utf8"));
  if (Array.isArray(prior)) for (const row of prior) {
    if (row && typeof row.id === "string" && typeof row.account === "string") {
      const active = row.status === "starting";
      if (active || ["applied","failed","uncertain"].includes(row.status)) activationOperations.set(row.id, {
        id: row.id, account: row.account, status: active ? "uncertain" : row.status,
        detail: active ? "The runner restarted during the account switch. State needs inspection." : row.detail,
        ...(row.runtimeMaintenance?{runtimeMaintenance:row.runtimeMaintenance}:{}),
      });
    }
  }
} catch { /* first activation */ }
// Restore before startup readiness can auto-start an unmasked replacement or a peer operation.
if(runtimeMaintenancePending())holdCodexDaemonAutoStart(true);

function writeActivationState() {
  mkdirSync(join(activationJournal, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(`${activationJournal}.tmp`, JSON.stringify([...activationOperations.values()]), { mode: 0o600 });
  const file=openSync(`${activationJournal}.tmp`,'r');try{fsyncSync(file);}finally{closeSync(file);}
  renameSync(`${activationJournal}.tmp`, activationJournal);
  const directory=openSync(join(activationJournal,'..'),'r');try{fsyncSync(directory);}finally{closeSync(directory);}
}
const signinManager = new ProviderLoginManager({
  onUnattendedCompletion: (provider, secret) => {
    const id = pendingSignins.get(provider as AccountProvider);
    const operation = id ? signinOperations.get(id) : null;
    if (operation) void settleSignIn(operation, secret);
  },
  // Written down the moment the sign-in command exists, so a runner that dies mid-sign-in leaves
  // its successor something exact to recognise and end rather than a process nobody owns.
  onProcessStarted: (provider, identity) => {
    const id = pendingSignins.get(provider as AccountProvider);
    const operation = id ? signinOperations.get(id) : null;
    if (!operation) return;
    operation.process = identity;
    writeSignInState(operation);
  },
});

function provider(value: unknown): AccountProvider {
  if (typeof value !== "string" || !providers.has(value as AccountProvider)) throw new Error("unsupported provider");
  return value as AccountProvider;
}

const accountRoot = (key: AccountProvider) => join(homedir(), key === "codex" ? ".codex-accounts" : ".claude-accounts");
const liveRoot = (key: AccountProvider) => join(homedir(), key === "codex" ? ".codex" : ".claude");

function readJson(path: string): any | null {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function codexAccount(home: string): { id: string; label: string } | null {
  const credentials = readJson(join(home, "auth.json"));
  const id = credentials?.tokens?.account_id;
  const token = credentials?.tokens?.id_token;
  if (typeof id !== "string" || !id || typeof token !== "string") return null;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return { id, label: typeof claims?.email === "string" ? claims.email : id };
  } catch { return { id, label: id }; }
}

function claudeAccount(home: string): { id: string; label: string } | null {
  const found = readClaudeHome(home);
  return found?.accountId ? { id: found.accountId, label: found.label } : null;
}

function safeAccountFolder(label: string, id: string): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "account";
  return `${slug}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
}

export function prepareRunnerClaudeAccountHome(home: string): void {
  const shared = liveRoot("claude-code");
  for (const name of readdirSync(shared)) {
    if (isClaudePerLogin(name)) continue;
    const source = join(shared, name), target = join(home, name), wanted = source;
    let sourceReal: string;
    try { sourceReal = realpathSync(source); } catch { continue; }
    let targetReal: string | null = null;
    try { targetReal = realpathSync(target); } catch {}
    if (targetReal === sourceReal) {
      if (lstatSync(target).isSymbolicLink() && readlinkSync(target) !== wanted) { unlinkSync(target); symlinkSync(wanted, target); }
      continue;
    }
    const present = targetReal !== null || (() => { try { lstatSync(target); return true; } catch { return false; } })();
    if (CLAUDE_SCRATCH.has(name)) {
      if (!present) symlinkSync(wanted, target);
      continue;
    }
    if (present) {
      const aside = join(home, `.unlinked-${Date.now()}`);
      mkdirSync(aside, { recursive: true, mode: 0o700 });
      renameSync(target, join(aside, name));
    }
    symlinkSync(wanted, target);
  }
}

function codexCredentialId(home: string): string | null {
  const value = readJson(join(home, "auth.json"))?.tokens?.account_id;
  return typeof value === "string" && value ? value : null;
}

function fileCodexSignIn(operation: SignInOperation): string {
  const credentials = readJson(join(operation.stageHome, "auth.json"));
  const identity = codexAccount(operation.stageHome);
  if (!identity || !credentials) throw new Error("Codex did not produce a usable sign-in.");
  const existing = runnerAccountHomes("codex").find(candidate => codexCredentialId(candidate.home) === identity.id);
  const home = existing?.home ?? join(accountRoot("codex"), safeAccountFolder(identity.label, identity.id));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const source = join(operation.stageHome, "auth.json"), target = join(home, "auth.json");
  if (existsSync(target)) renameSync(target, `${target}.superseded-${Date.now()}`);
  renameSync(source, target);
  writeSignInState({ ...operation, status: "completed", account: identity.label, stageHome: "" });
  return identity.label;
}

/** This machine's environment for asking Claude about, or launching it from, one account home. */
function claudeHomeEnvironment(home: string, base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = { ...base, CLAUDE_CONFIG_DIR: home };
  applyClaudeHomeSignIn(environment, home);
  return environment;
}

export async function runnerClaudeAccountEmail(home: string,cwd?:string,environment?:Record<string,string>): Promise<string | null> {
  const executable = process.env.CONCIERGE_CLAUDE_CODE_EXECUTABLE?.trim() || "claude";
  const child = Bun.spawn([executable, "auth", "status", "--json"], { env: claudeHomeEnvironment(home, environment),
    ...(cwd?{cwd}:{}),
    stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) return null;
    const answer = JSON.parse(stdout);
    return claudeStatusAccount(answer, home);
  } catch { return null; }
  finally { clearTimeout(timer); }
}
const claudeEmail=runnerClaudeAccountEmail;

async function fileClaudeSignIn(operation: SignInOperation): Promise<string> {
  const email = await claudeEmail(operation.stageHome);
  if (!email || !existsSync(join(operation.stageHome, ".credentials.json"))) throw new Error("Claude did not produce a usable sign-in.");
  const signedIn = runnerAccountHomes("claude-code").filter(candidate => candidate.account === email).map(candidate => candidate.home);
  // A lapsed account is repaired in its own home, which no longer lists as signed in.
  const matches = signedIn.length ? signedIn : claudeAccountFolders(email);
  if (matches.length > 1) throw new Error("Claude has multiple saved homes for this account; no sign-in files were moved.");
  const home = matches[0] ?? join(accountRoot("claude-code"), safeAccountFolder(email, email));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const name of [".credentials.json", ".claude.json"] as const) {
    const source = join(operation.stageHome, name), target = join(home, name);
    if (!existsSync(source)) continue;
    if (existsSync(target)) renameSync(target, `${target}.superseded-${Date.now()}`);
    renameSync(source, target);
  }
  writeFileSync(join(home, ".account-email"), email, { mode: 0o600 });
  prepareRunnerClaudeAccountHome(home);
  writeSignInState({ ...operation, status: "completed", account: email, stageHome: "" });
  return email;
}

/** The one existing home a long-lived sign-in for `account` goes into. */
function longLivedSignInHome(account: string): string {
  const signedIn = runnerAccountHomes("claude-code").filter(candidate => candidate.account === account && candidate.home !== liveRoot("claude-code"));
  const matches = signedIn.length ? signedIn.map(candidate => candidate.home) : claudeAccountFolders(account);
  if (matches.length !== 1) throw new Error(matches.length
    ? `Claude has multiple saved homes for ${account} on this machine; no long-lived sign-in was issued.`
    : `${account} has no saved home on this machine. Sign in to it the ordinary way first.`);
  return matches[0]!;
}

/**
 * The page approves whoever claude.ai is signed in as in that browser, and the command does not say
 * who that was. Where the token may read its own profile, a different account is refused; where it
 * may not (a token limited to inference), the account named by the caller stands.
 */
async function claudeTokenOwner(token: string): Promise<string | null> {
  try {
    const response = await fetch("https://api.anthropic.com/api/oauth/profile", {
      headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }, signal: AbortSignal.timeout(12_000) });
    if (!response.ok) return null;
    const email = (await response.json() as any)?.account?.email;
    return typeof email === "string" && email ? email : null;
  } catch { return null; }
}

async function fileLongLivedSignIn(operation: SignInOperation, token: string | undefined): Promise<string> {
  const account = operation.account;
  if (!account || !token) throw new Error("Claude did not issue a long-lived sign-in.");
  const home = longLivedSignInHome(account);
  const owner = await claudeTokenOwner(token);
  if (owner && owner !== account) throw new Error(`That approved ${owner}, not ${account}. Nothing changed.`);
  fileClaudeToken(home, account, token);
  prepareRunnerClaudeAccountHome(home);
  if (operation.stageHome) try { rmSync(operation.stageHome, { recursive: true, force: true }); } catch { /* only this operation's staging home */ }
  writeSignInState({ ...operation, status: "completed", account, stageHome: "" });
  return account;
}

async function settleSignIn(operation: SignInOperation, secret?: string): Promise<void> {
  if (operation.status === "completed" || operation.status === "failed" || operation.status === "interrupted") return;
  try {
    operation.account = operation.provider === "codex" ? fileCodexSignIn(operation)
      : operation.longLived ? await fileLongLivedSignIn(operation, secret) : await fileClaudeSignIn(operation);
    operation.status = "completed";
    operation.stageHome = "";
  } catch (error) {
    operation.status = "failed";
    operation.detail = error instanceof Error ? error.message : "Sign-in could not be filed.";
    if (operation.stageHome) try { rmSync(operation.stageHome, { recursive: true, force: true }); } catch { /* only this operation's staging home */ }
    operation.stageHome = "";
  }
  pendingSignins.delete(operation.provider);
  writeSignInState(operation);
}

function publicSignIn(operation: SignInOperation | undefined) {
  if (!operation) return { status: "not_found" };
  return { operationId: operation.id, provider: operation.provider, status: operation.status,
    ...(operation.url ? { url: operation.url } : {}),
    ...(operation.userCode ? { userCode: operation.userCode } : {}),
    ...(operation.account ? { account: operation.account } : {}),
    ...(operation.longLived ? { longLived: true } : {}),
    ...(operation.detail ? { detail: operation.detail } : {}) };
}

async function startSignIn(params: Record<string, unknown>) {
  const key = provider(params.provider), id = params.operationId;
  if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{8,160}$/.test(id)) throw new Error("A stable sign-in operation id is required.");
  const prior = signinOperations.get(id);
  if (prior) {
    if (prior.provider !== key) throw new Error("A sign-in operation id cannot change providers.");
    return publicSignIn(prior);
  }
  if (pendingSignins.has(key)) throw new Error("A sign-in operation for this provider is already active on this runner.");
  const longLived = params.kind === "long-lived";
  if (longLived) {
    const account = params.account;
    if (key !== "claude-code" || typeof account !== "string" || !account.trim())
      throw new Error("A long-lived sign-in is for one named Claude account.");
    try {
      if (process.platform !== "linux") throw new Error("Long-lived sign-ins are issued on the server only.");
      longLivedSignInHome(account);
    } catch (error) {
      return { operationId: id, provider: key, status: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
  const stageHome = join(accountRoot(key), `.signing-in-${randomUUID()}`);
  mkdirSync(stageHome, { recursive: true, mode: 0o700 });
  const operation: SignInOperation = { id, provider: key, status: "starting", stageHome,
    ...(longLived ? { longLived, account: params.account as string } : {}) };
  signinOperations.set(id, operation);
  pendingSignins.set(key, id);
  writeSignInState(operation);
  try {
    const executable = key === "codex" ? process.env.CONCIERGE_CODEX_EXECUTABLE?.trim() || "/root/.codex/packages/standalone/current/codex"
      : process.env.CONCIERGE_CLAUDE_CODE_EXECUTABLE?.trim() || "claude";
    const flow = key === "codex" ? "device" : "paste-code";
    const args = key === "codex" ? "login --device-auth" : "auth login";
    const started: AuthLoginStartResult = await signinManager.start(key,
      longLived ? claudeSetupTokenCommand(executable) : `${executable} ${args}`, homedir(), flow,
      key === "codex" ? { CODEX_HOME: stageHome } : { CLAUDE_CONFIG_DIR: stageHome, ...(longLived ? { SHELL: "/bin/sh", TERM: "xterm-256color" } : {}) },
      longLived ? claudeSetupTokenScreen : null);
    if (started.status === "awaiting_code" || started.status === "awaiting_approval") {
      operation.status = started.status;
      operation.url = started.url;
      operation.userCode = started.status === "awaiting_approval" ? started.userCode : null;
    } else if (started.status === "completed") await settleSignIn(operation);
    else {
      operation.status = "failed"; operation.detail = "The provider sign-in could not be started.";
      try { rmSync(stageHome, { recursive: true, force: true }); } catch { /* only this operation's staging home */ }
      operation.stageHome = ""; pendingSignins.delete(key);
    }
    writeSignInState(operation);
    return publicSignIn(operation);
  } catch (error) {
    operation.status = "failed";
    operation.detail = "The provider sign-in could not be started.";
    try { rmSync(stageHome, { recursive: true, force: true }); } catch { /* only this operation's staging home */ }
    operation.stageHome = "";
    pendingSignins.delete(key);
    writeSignInState(operation);
    return publicSignIn(operation);
  }
}

async function completeSignIn(params: Record<string, unknown>) {
  const id = params.operationId, code = params.code;
  if (typeof id !== "string" || typeof code !== "string" || !code.trim() || code.length > 512 || /[\r\n]/.test(code))
    throw new Error("A sign-in operation id and one-line provider code are required.");
  const operation = signinOperations.get(id);
  if (!operation) return { status: "interrupted", detail: "The runner no longer owns this sign-in. Start a new operation." };
  if (["completing","completed","failed","interrupted"].includes(operation.status)) return publicSignIn(operation);
  if (operation.provider !== "claude-code" || operation.status !== "awaiting_code")
    throw new Error("This sign-in is not waiting for a pasted code.");
  operation.status = "completing";
  writeSignInState(operation);
  const result = await signinManager.complete(operation.provider, code.trim());
  if (result.status === "completed") await settleSignIn(operation, result.secret);
  else {
    operation.status = "failed";
    operation.detail = result.status === "no_pending_login" ? "The runner lost the waiting sign-in. Start a new operation."
      : "The provider did not accept the sign-in code.";
    if (operation.stageHome) try { rmSync(operation.stageHome, { recursive: true, force: true }); } catch { /* only this operation's staging home */ }
    operation.stageHome = "";
    pendingSignins.delete(operation.provider);
    writeSignInState(operation);
  }
  return publicSignIn(operation);
}

let codexActivationFlight: Promise<unknown> | null = null;
async function runCommand(command: string, args: string[], timeoutMs: number): Promise<{ code: number|null; output: string }> {
  const child = Bun.spawn(codexDaemonImageCommand(command, args), { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, output: `${stdout}${stderr}` };
  } finally { clearTimeout(timer); }
}

async function restartCodexForAccount(accountLabel: string) {
  const current = codexAccount(liveRoot("codex"));
  const targetHome = runnerAccountHome("codex", accountLabel);
  if (!targetHome) throw new Error("The requested Codex account is not uniquely available on this runner.");
  if (!existsSync(join(targetHome, "auth.json"))) throw new Error("The requested Codex account has no saved sign-in on this runner.");
  if (!codexUpdaterDisabled()) throw new Error("Codex automatic updating is not disabled on this runner; no account switch was made.");
  if (targetHome === liveRoot("codex")) {
    const probe = new CodexAppServerClient();
    try {
      const answer = await probe.request("account/read", { refreshToken: true }, { requestTimeoutMs: 20_000 });
      if (answer?.account?.email !== accountLabel) throw new Error("The running Codex App Server does not confirm the requested account.");
      return { status: "applied", account: accountLabel };
    } finally { await probe.close(); }
  }

  const codex = process.env.CONCIERGE_CODEX_EXECUTABLE?.trim() || "/root/.codex/packages/standalone/current/codex";
  const activeAuth = join(liveRoot("codex"), "auth.json"), targetAuth = join(targetHome, "auth.json");
  const activeBackup = `${activeAuth}.switch-${randomUUID()}`, targetBackup = `${targetAuth}.switch-${randomUUID()}`;
  // The outgoing login goes back into the folder that already holds that account, as a new sign-in
  // does (fileCodexSignIn); a fresh hashed folder beside it made the account resolve twice (2027-01-01).
  const outgoingHome = current
    ? runnerAccountHomes("codex").find(candidate => codexCredentialId(candidate.home) === current.id)?.home
      ?? join(accountRoot("codex"), safeAccountFolder(current.label, current.id))
    : null;
  if (outgoingHome && targetHome === outgoingHome) throw new Error("The requested account is already the runner's active account.");
  if (outgoingHome) mkdirSync(outgoingHome, { recursive: true, mode: 0o700 });
  holdCodexDaemonAutoStart(true);
  let movedActive = false, movedTarget = false, restartAttempted = false;
  try {
    if (existsSync(activeAuth)) { renameSync(activeAuth, activeBackup); movedActive = true; }
    if (outgoingHome && movedActive) {
      const outgoingAuth = join(outgoingHome, "auth.json");
      if (existsSync(outgoingAuth)) renameSync(outgoingAuth, `${outgoingAuth}.superseded-${Date.now()}`);
      renameSync(activeBackup, outgoingAuth); movedActive = false;
    }
    renameSync(targetAuth, targetBackup); movedTarget = true;
    renameSync(targetBackup, activeAuth); movedTarget = false;
    restartAttempted = true;
    const restart = await runCommand(codex, ["app-server", "daemon", "restart"], 90_000);
    if (restart.code !== 0) throw new Error("The Codex App Server did not confirm its restart.");
    const probe = new CodexAppServerClient();
    let answer: any;
    try { answer = await probe.request("account/read", { refreshToken: true }, { requestTimeoutMs: 20_000 }); }
    finally { await probe.close(); }
    if (answer?.account?.email !== accountLabel) throw new Error("The restarted Codex App Server did not confirm the requested account.");
    return { status: "applied", account: accountLabel };
  } catch (error) {
    let rollbackCertain = true;
    try {
      if (existsSync(activeAuth)) {
        const failedTarget = join(targetHome, "auth.json");
        if (existsSync(failedTarget)) renameSync(failedTarget, `${failedTarget}.superseded-${Date.now()}`);
        renameSync(activeAuth, failedTarget);
      }
      if (movedTarget && existsSync(targetBackup)) renameSync(targetBackup, targetAuth);
      if (outgoingHome) {
        const outgoingAuth = join(outgoingHome, "auth.json");
        if (existsSync(outgoingAuth)) renameSync(outgoingAuth, activeAuth);
      } else if (movedActive && existsSync(activeBackup)) renameSync(activeBackup, activeAuth);
      if (restartAttempted) {
        const recovery = await runCommand(codex, ["app-server", "daemon", "restart"], 90_000);
        if (recovery.code !== 0) rollbackCertain = false;
      }
    } catch { rollbackCertain = false; }
    if (!rollbackCertain) return { status: "uncertain", detail: "The account switch failed and the previous Codex state could not be confirmed. Do not retry until runner state is inspected." };
    throw new Error(error instanceof Error ? error.message : "The account switch failed; the previous account was restored.");
  } finally { holdCodexDaemonAutoStart(false); }
}

function activateCodex(params: Record<string, unknown>) {
  if(runtimeMaintenancePending())return {status:'busy',detail:'Exact runtime maintenance is unresolved; account identity was left unchanged.'};
  const account = params.account, id = params.operationId;
  if (typeof account !== "string" || !account.trim() || typeof id !== "string" || !/^[A-Za-z0-9._:-]{8,160}$/.test(id))
    throw new Error("A Codex account and stable activation operation id are required.");
  const prior = activationOperations.get(id);
  if (prior) {
    if (prior.account !== account) throw new Error("An activation operation id cannot change accounts.");
    if (prior.status === "starting" && codexActivationFlight) return codexActivationFlight;
    return prior;
  }
  const uncertain = [...activationOperations.values()].find(operation => operation.status === "uncertain");
  if (uncertain) return { status: "uncertain", detail: "A prior Codex account switch is uncertain and must be reconciled first." };
  if (codexRepairActive) return {status:"busy",detail:"The Codex App Server is being re-homed; retry this account switch after that operation finishes."};
  if (codexActivationFlight) throw new Error("Another Codex account switch is already active on this runner.");
  const operation: ActivationOperation = { id, account, status: "starting" };
  activationOperations.set(id, operation);
  writeActivationState();
  codexActivationFlight = restartCodexForAccount(account).then(result => {
    const answer = result as { status: string; detail?: string };
    operation.status = answer.status === "applied" ? "applied" : answer.status === "uncertain" ? "uncertain" : "failed";
    operation.detail = answer.detail;
    writeActivationState();
    return operation;
  }, error => {
    operation.status = "failed";
    operation.detail = error instanceof Error ? error.message : "The Codex account switch failed and the previous account was restored.";
    writeActivationState();
    return operation;
  }).finally(() => { codexActivationFlight = null; });
  return codexActivationFlight;
}

function socketAnswers(path:string):Promise<boolean>{return new Promise(resolve=>{
  const socket=createConnection(path);const finish=(answer:boolean)=>{socket.destroy();resolve(answer);};
  socket.once('connect',()=>finish(true));socket.once('error',()=>finish(false));
  setTimeout(()=>finish(false),1_000).unref?.();
});}
function processTree(roots:number[]):number[]{
  const parentOf=new Map<number,number>();
  try{
    for(const entry of readdirSync('/proc')){
      if(!/^\d+$/.test(entry))continue;
      const pid=Number(entry);
      try{const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
        parentOf.set(pid,Number(stat.slice(stat.lastIndexOf(')')+2).split(' ')[1]));}catch{}
    }
  }catch{return roots;}
  const result=new Set(roots),queue=[...roots];
  while(queue.length){const parent=queue.shift()!;for(const [pid,ppid] of parentOf)if(ppid===parent&&!result.has(pid)){result.add(pid);queue.push(pid);}}
  return [...result];
}
const processAlive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function runnerSocketRepair(activeTurns:number):Promise<{status:string;detail?:string}>{
  if(runtimeMaintenancePending())return {status:'busy',detail:'Exact runtime maintenance owns the App Server drain.'};
  if(unmanagedRepair)return unmanagedRepair;
  if(codexActivationFlight)return {status:'busy',detail:'A Codex account switch is active; retry App Server re-home after it finishes.'};
  unmanagedRepair=(async()=>{
    if(process.platform!=='linux'||process.env.CONCIERGE_CODEX_APP_SERVER_SOCKET?.trim())
      return {status:'unsupported',detail:'Unmanaged App Server repair is supported only for the runner-owned Linux socket.'};
    if(codexActivationFlight)return {status:'busy',detail:'A Codex account switch is active; retry App Server re-home after it finishes.'};
    codexRepairActive=true;
    try{
      const check=await runCommand(MANAGED_CODEX,['app-server','daemon','version'],20_000);
      if(check.code!==0)return {status:'uncertain',detail:'The Codex daemon did not answer its status check.'};
      if(!check.output.includes('"running"'))return {status:'managed_or_absent'};
      const managedPid=check.output.includes('"backend":"pid"');
      const unmanaged=!check.output.includes('"backend"');
      if(!managedPid&&!unmanaged)return {status:'managed_or_absent'};
      const socket=codexAppServerSocketPath(),servers=controlSocketListeners(socket);
      if(!servers.length)return {status:'uncertain',detail:'Codex reported an App Server, but no exact listener owns its control socket.'};
      const expectedAccount=codexAccount(liveRoot('codex'))?.label??null;
      if(!expectedAccount)return {status:'refused',detail:'The current Codex account cannot be verified; repair will not change the active identity.'};
      if(managedPid){
        if(!process.env.CONCIERGE_RUNNER_STATE?.trim())return {status:'refused',detail:'The runner has no runner-state directory configured for a safe App Server re-home.'};
        if(servers.length!==1)return {status:'uncertain',detail:'The managed App Server control socket has multiple listeners; no process was stopped.'};
        const hasRunnerState=processHasRunnerState(servers[0]!);
        if(hasRunnerState===null)return {status:'uncertain',detail:'The exact App Server listener environment could not be read; no process was stopped.'};
        if(hasRunnerState){
          const probe=new CodexAppServerClient();let actual:string|null=null;
          try{const answer=await probe.request('account/read',{refreshToken:true},{requestTimeoutMs:20_000});
            actual=typeof answer?.account?.email==='string'?answer.account.email:null;}
          catch{return {status:'uncertain',detail:'The runner-managed App Server account could not be verified.'};}
          finally{await probe.close();}
          return runnerCodexRehomeIsProven(expectedAccount,actual,check.output,hasRunnerState)?{status:'managed_or_absent'}:
            {status:'uncertain',detail:'The runner-managed App Server account does not match the saved Codex account.'};
        }
      }
      if(activeTurns!==0)return {status:'busy',detail:'The runner still owns an active turn.'};
      if(!codexUpdaterDisabled())return {status:'refused',detail:'Codex automatic updates are not disabled on this runner.'};
      holdCodexDaemonAutoStart(true);
      try{
      if(managedPid){
        const stopped=await runCommand(MANAGED_CODEX,['app-server','daemon','stop'],90_000);
        if(stopped.code!==0)return {status:'uncertain',detail:'Codex did not confirm a managed daemon stop; no replacement was started.'};
        const stopDeadline=Date.now()+5_000;
        while(controlSocketListeners(socket).length&&Date.now()<stopDeadline)await new Promise(resolve=>setTimeout(resolve,100));
        if(controlSocketListeners(socket).length)return {status:'uncertain',detail:'The managed App Server still owns its control socket after daemon stop.'};
      }else{
        const tree=processTree(servers);
        for(const pid of servers)try{process.kill(pid,'SIGTERM');}catch{}
        const deadline=Date.now()+70_000;
        while(servers.some(processAlive)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,500));
        if(servers.some(processAlive))for(const pid of [...tree].reverse())try{process.kill(pid,'SIGKILL');}catch{}
        const stopped=Date.now()+5_000;
        while(servers.some(processAlive)&&Date.now()<stopped)await new Promise(resolve=>setTimeout(resolve,100));
        if(servers.some(processAlive))return {status:'uncertain',detail:'The unmanaged Codex listener did not stop.'};
      }
      if(await socketAnswers(socket))return {status:'managed_or_absent',detail:'A replacement App Server answered during repair.'};
      let present=false;try{lstatSync(socket);present=true;}catch{}
      if(present&&unmanaged)renameSync(socket,`${socket}.stale-${new Date().toISOString().replace(/[:.]/g,'-')}`);
      const started=await startCodexDaemonInOwnScope();
      const after=await runCommand(MANAGED_CODEX,['app-server','daemon','version'],20_000);
      const listeners=controlSocketListeners(socket),hasRunnerState=listeners.length===1?processHasRunnerState(listeners[0]!):null;
      const probe=new CodexAppServerClient();let actualAccount:string|null=null;
      try{const answer=await probe.request('account/read',{refreshToken:true},{requestTimeoutMs:20_000});
        actualAccount=typeof answer?.account?.email==='string'?answer.account.email:null;}
      finally{await probe.close();}
      if(started.code===0&&after.code===0&&runnerCodexRehomeIsProven(expectedAccount,actualAccount,after.output,hasRunnerState))
        return {status:'repaired',detail:managedPid?'The same-account App Server was re-homed into the runner environment.':'The unmanaged App Server was replaced by the runner-managed server.'};
      return {status:'uncertain',detail:'The replacement App Server did not prove runner ownership and the same Codex account.'};
      }finally{holdCodexDaemonAutoStart(false);}
    }finally{codexRepairActive=false;}
  })().finally(()=>{unmanagedRepair=null;});
  return unmanagedRepair;
}

/** Resolve a label to this runner's home after validating the account stored there. */
export function runnerAccountHome(key: AccountProvider, accountLabel: string): string | null {
  if (!accountLabel.trim()) return null;
  // The API-credit route's own folder: its transcripts are read and forked from there (claude-api-route.ts).
  if (key === "claude-code" && accountLabel === API_CREDITS_ACCOUNT) return existsSync(apiCreditsConfigDir()) ? apiCreditsConfigDir() : null;
  const named = namedRunnerAccountHomes(key, accountLabel);
  if (key === "claude-code") return named.length === 1 ? named[0]!.home : null;
  const root = liveRoot(key);
  // The shared App Server writes and resumes every Codex conversation in the live root, so a
  // live root signed into this account is its home even when the account also has its own
  // folder. Counting both as candidates refused every history lookup for tejas@chann.app's
  // Codex sessions on 2026-12-02; that folder's transcripts had not moved since October.
  if (codexAccount(root)?.label === accountLabel) return root;
  if (named.length === 1) return named[0]!.home;
  const matches: string[] = [];
  if (codexAccount(root)?.label === accountLabel) matches.push(root);
  let names: string[] = [];
  try { names = readdirSync(accountRoot(key)).filter(name => !name.startsWith(".")); } catch { return null; }
  for (const name of names) {
    const home = join(accountRoot(key), name);
    if (codexAccount(home)?.label === accountLabel) matches.push(home);
  }
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * The home whose transcripts belong to `accountLabel`, for reading only. A Claude account whose
 * sign-in lapsed is no longer a launch home, but its conversations still live in its own folder.
 * On 2026-12-17 hey@tejas.nyc's sign-in was cleared and every history read of its conversations
 * (concierge:10618 and others) was refused as PROVIDER_ACCOUNT_HOME_UNAVAILABLE for a day.
 * Launching, resuming, forking and restoring keep using `runnerAccountHome`.
 */
export function runnerAccountReadHome(key: AccountProvider, accountLabel: string): string | null {
  const signedIn = runnerAccountHome(key, accountLabel);
  if (signedIn) return signedIn;
  // The shared App Server writes every Codex conversation into the live root whichever account it
  // is signed into, so reading one needs that root, not the account's current sign-in. After the
  // live root switched accounts, every timestamp read for tejas@chann.app's conversations was
  // refused and their kept windows were rebuilt on each read (2026-12-29, concierge:12055).
  if (key === "codex") return existsSync(liveRoot(key)) ? liveRoot(key) : null;
  if (key !== "claude-code") return null;
  const recorded = claudeAccountFolders(accountLabel);
  return recorded.length === 1 ? recorded[0]! : null;
}

/**
 * Enumerate credential-verified homes for this runner. Deduped by account label:
 * when the live root is signed into the same account as a per-account folder, the
 * per-account folder wins and the live root is NEVER returned as a second candidate.
 *
 * Before 2026-11-19 this returned both. A hand `claude /login` into the live root
 * while the same account already had a per-account folder caused `accounts.validate`
 * to refuse every Claude turn with `resolution:"ambiguous"`. See fault F3 of
 * `docs/incidents/2026-11-19-opus-only-refusal-blocked-every-claude-turn.md`.
 *
 * Both the per-account folder and the resolver report whether a live-root mirror
 * also exists, so transcript discovery that depends on the live root's history view
 * can still find it via `runnerLiveRootMirror`.
 */
export function runnerAccountHomes(key: AccountProvider): { account: string; home: string }[] {
  return resolveAccountsFor(key).map(record => ({ account: record.label, home: record.canonicalHome }));
}

/**
 * Every folder whose transcripts usage must read: each account's folder, plus the provider's live
 * root (`~/.codex`, `~/.claude`) when it holds transcripts. Dispatch never uses this. Since the
 * 2026-11-19 account rebuild Codex's app server writes every conversation into `~/.codex`, which
 * is not an account folder, so usage read none of a week of Codex work and the nightly review
 * found 11 of 19 scheduled runs unmeasured (2026-11-25). A conversation mirrored in two folders is
 * counted once by the reader; the turn's recorded account, not this label, decides its account.
 */
export function runnerTranscriptHomes(key: AccountProvider): { account: string; home: string; accountId: string | null }[] {
  // The account identity lets usage name the account a Codex transcript records as its creator.
  const homes = resolveAccountsFor(key).map(record => ({ account: record.label, home: record.canonicalHome, accountId: record.accountId ?? null }));
  if (key !== 'claude-code' && key !== 'codex') return homes;
  const live = liveRootFor(key);
  if (homes.some(candidate => candidate.home === live)) return homes;
  if (!existsSync(join(live, key === 'claude-code' ? 'projects' : 'sessions'))) return homes;
  const orphan = liveRootOrphans(key)[0];
  const account = runnerLiveRootMirror(key)?.account ?? orphan?.label ?? (key === 'codex' ? 'unknown Codex account' : 'unknown');
  return [...homes, { account, home: live, accountId: orphan?.accountId ?? null }];
}

/** The one additional kind of candidate the transcript-discovery paths may need: a
 *  live root that duplicates a per-account folder's sign-in. Dispatch never uses this. */
export function runnerLiveRootMirror(key: AccountProvider): { account: string; liveRoot: string; canonicalHome: string } | null {
  const record = resolveAccountsFor(key).find(record => record.liveRootMirror);
  return record ? { account: record.label, liveRoot: record.liveRoot, canonicalHome: record.canonicalHome } : null;
}

function resolveAccountsFor(key: AccountProvider) {
  return listAccountsFromResolver(key);
}

/**
 * The terminal's Claude login can expose history but never identifies a saved agent account.
 * Pre-rebuild filter preserved for backwards compatibility; new callers should use
 * `resolveAccountHome(provider, label)` directly.
 */
function namedRunnerAccountHomes(key: AccountProvider, accountLabel: string) {
  return runnerAccountHomes(key).filter(candidate => candidate.account === accountLabel);
}

/**
 * Find a provider transcript by exact native UUID within credential-verified local homes.
 * A missing account label is supported only for historical lookup: all candidate homes are
 * searched and the result is usable only when exactly one transcript matches.
 */
export function findRunnerProviderSessionHome(key: AccountProvider, accountLabel: string | null, nativeId: string):
  { account: string | null; home: string | null; transcript: string } | null {
  if (!/^[A-Za-z0-9-]{8,128}$/.test(nativeId)) return null;
  // Transcript resolution is READ-ONLY. It must NOT be gated on the dispatch-grade
  // dedup rules the resolver enforces. If a label has a per-account folder, use it;
  // if only the live root carries that label (a `codex login` into the live root
  // without an accountRoot folder), the live root is still the transcript's home.
  // Before 2026-11-20 the dispatch path's refusal of ambiguous homes bled into this
  // read path and the codex-custody-successor fixture's recovery inventory refused
  // every runner worktree lookup with "unavailable or ambiguous".
  const candidates = accountLabel === null
    ? (() => {
        // Codex always passes accountLabel=null to this reader — see runner-projects.ts:255.
        // The resolver's canonical homes alone miss the live-root mirror: a transcript
        // written under the live root (first login not yet migrated to a per-account folder,
        // or a historical thread written before the per-account folder existed) belongs to
        // this reader's scan. Walk canonical homes AND the live root for a complete scan.
        // Dedup by home path so a live-root mirror of a canonical home is not counted twice.
        const canonical = runnerAccountHomes(key);
        const liveHome = liveRoot(key);
        const haveLive = canonical.some(c => c.home === liveHome);
        if (haveLive) return canonical;
        const rawAccount = key === "codex" ? codexAccount(liveHome) : claudeAccount(liveHome);
        return rawAccount ? [...canonical, { account: rawAccount.label, home: liveHome }] : canonical;
      })()
    : (() => {
        const home = runnerAccountHome(key, accountLabel);
        if (home) return [{ account: accountLabel, home }];
        // Fall back to the live-root mirror when the resolver has not surfaced this
        // label as a per-account folder. The transcript lives wherever the login
        // writes to, and the live root is a signed-in home when it holds this label.
        const mirror = runnerLiveRootMirror(key);
        if (mirror && mirror.account === accountLabel) return [{ account: accountLabel, home: mirror.liveRoot }];
        // Last resort: the label is only in the live root as an orphan (a first-time
        // login not yet migrated to a per-account folder). That still owns the
        // transcript.
        const liveHome = liveRoot(key);
        const rawAccount = key === "codex" ? codexAccount(liveHome) : claudeAccount(liveHome);
        if (rawAccount?.label === accountLabel) return [{ account: accountLabel, home: liveHome }];
        return [];
      })();
  const matches: { account: string; home: string; transcript: string }[] = [];
  for (const candidate of candidates) {
    for (const transcript of exactProviderTranscripts(key, candidate.home, nativeId))
      matches.push({ account: candidate.account, home: candidate.home, transcript });
  }
  if(accountLabel!==null){
    const unique = new Map(matches.map(match => [safeRealpath(match.transcript), match]));
    return unique.size === 1 ? [...unique.values()][0]! : null;
  }
  const physical = new Map<string,{account:string|null;home:string|null;transcript:string}>();
  for(const match of matches){const path=safeRealpath(match.transcript);
    if(!physical.has(path))physical.set(path,{account:null,home:null,transcript:path});}
  if(key==='codex'&&physical.size===1){
    const labels=new Set(matches.map(match=>match.account));
    if(labels.size===1){const match=matches[0]!;return {account:match.account,home:match.home,transcript:safeRealpath(match.transcript)};}
  }
  return physical.size===1?[...physical.values()][0]!:null;
}

function safeRealpath(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

function exactProviderTranscripts(key: AccountProvider, home: string, nativeId: string): string[] {
  const matches: string[] = [];
  const roots = key === "codex" ? [join(home, "sessions")] : [join(home, "projects")];
  for (const root of roots) {
    const visit = (directory: string, depth: number) => {
      if (depth > 12) return;
      let names: string[];
      try { names = readdirSync(directory); } catch { return; }
      for (const name of names) {
        const path = join(directory, name);
        if (name === `${nativeId}.jsonl` || key === "codex" && name.endsWith(`-${nativeId}.jsonl`)) {
          if (existsSync(path)) matches.push(path);
        } else if (!name.startsWith(".") && !name.endsWith(".jsonl")) visit(path, depth + 1);
      }
    };
    visit(root, 0);
  }
  return matches;
}

/** Current account identity as read from this runner's own credentials. */
export function runnerAccountIdentity(key: AccountProvider, accountLabel?: string): { id: string; label: string } | null {
  if (key === "codex") return codexAccount(liveRoot(key));
  if (!accountLabel?.trim()) return null;
  const home = runnerAccountHome(key, accountLabel);
  return home ? claudeAccount(home) : null;
}

/** The account snapshots are observed here; the owner keeps their allowance and request ledger. */
export async function runnerAccountReadings() {
  return readRunnerProviderAccountReadings();
}

/** Closed vocabulary for the account operations exposed on the runner-machine relay. */
let runtimeMaintenanceFlight:Promise<RuntimeMaintenanceState>|null=null;
/**
 * Loaded daemons whose shutdown-signal handling is proven identical: upstream's App Server
 * `ShutdownSignal` / `shutdown_signal()` in codex-rs/app-server/src/lib.rs is byte-identical between
 * rust-v0.166.0 and rust-v0.177.4 (SIGHUP graceful-only, SIGTERM forceable). Exact versions, not a range:
 * 0.166.0 is loaded during the upgrade and 0.177.4 after it.
 */
export const RUNTIME_MAINTENANCE_SUPPORTED_VERSIONS=['codex-cli 0.166.0','codex-cli 0.177.4'] as const;
async function runtimeMaintenanceSnapshot(){
  const listeners=controlSocketListeners(codexAppServerSocketPath());
  if(listeners.length>1)throw new Error('The control socket has multiple listeners; no daemon was selected.');
  if(!listeners.length)return null;
  const identity=processIdentity(listeners[0]!);
  const version=await runCommand(`/proc/${identity.pid}/exe`,['--version'],20_000);
  if(!isProcessIdentityAlive(identity))throw new Error('The exact listener generation changed during inspection.');
  const image=statSync(`/proc/${identity.pid}/root${LEDGER_IMAGE_PATH}`);
  const loaded=version.code===0?version.output.trim():'';
  return {identity,masked:image.isCharacterDevice()&&image.rdev===0,supported:(RUNTIME_MAINTENANCE_SUPPORTED_VERSIONS as readonly string[]).includes(loaded),version:loaded};
}
/** The version a future managed launch would load: the staged standalone `current` package. */
async function stagedCodexVersion(){
  const staged=await runCommand(MANAGED_CODEX,['--version'],20_000);
  if(staged.code!==0)throw new Error('The staged Codex executable did not report its version.');
  return staged.output.trim();
}
async function proveRuntimeMaintenanceReplacement(identity:import('./runtime-identity').ProcessIdentity){
  const probe=new CodexAppServerClient(undefined,undefined,{manageDaemon:false});try{
    const models=await probe.request('model/list',{}, {requestTimeoutMs:20_000});
    if(!Array.isArray(models?.data)||!models.data.length)throw new Error('The replacement provider model API did not answer.');
    const after=await runtimeMaintenanceSnapshot();if(!after?.masked||!sameRuntime(after.identity,identity))throw new Error('The replacement listener changed during provider proof.');
  }finally{await probe.close();}
}
async function runnerRuntimeMaintenance(params:Record<string,unknown>,botDir?:string):Promise<RuntimeMaintenanceState|RuntimeMaintenanceObservation>{
  const binding=params.binding as RuntimeMaintenanceBinding;
  if(!binding||!['operationId','sourceInputId','sourceRunId','actionId'].every(key=>typeof binding[key as keyof RuntimeMaintenanceBinding]==='string'&&binding[key as keyof RuntimeMaintenanceBinding].length>0)
    ||!/^runtime:[0-9a-f]{40}$/.test(binding.operationId)||! /^[0-9a-f]{40}$/.test(binding.requiredCommit))throw new Error('Exact source-bound runtime maintenance identity is required.');
  const prior=activationOperations.get(binding.operationId);
  if(prior&&!prior.runtimeMaintenance)throw new Error('This operation identity already belongs to an account change.');
  if(prior?.runtimeMaintenance&&!sameRuntimeMaintenanceBinding(prior.runtimeMaintenance.binding,binding))throw new Error('A runtime operation cannot change its source or required release.');
  if(params.persistOnly===true&&prior?.runtimeMaintenance?.phase!=='applied')
    throw new Error('Persistence-only completion requires the same already-proved runtime effect.');
  // Observation never writes or progresses; an unpublished applied effect can only retry publication.
  if(params.observeOnly===true||prior?.runtimeMaintenance?.phase==='applied'){
    const observed=await observeAppliedRuntimeMaintenance(prior?.runtimeMaintenance,{snapshot:runtimeMaintenanceSnapshot,prove:proveRuntimeMaintenanceReplacement});
    if(params.observeOnly===true)return {...observed,persisted:!!prior&&runtimeMaintenanceDurable(prior)};
    if(!observed.verified)throw new Error(observed.detail);
    if(prior&&!runtimeMaintenanceDurable(prior)){
      prior.status='applied';
      try{writeActivationState();}catch(error){prior.status='uncertain';holdCodexDaemonAutoStart(true);throw error;}
      if(!runtimeMaintenancePending()&&!codexActivationFlight&&!unmanagedRepair)holdCodexDaemonAutoStart(false);
    }
    return observed.applied!;
  }
  if(runtimeMaintenanceFlight)return runtimeMaintenanceFlight.then(()=>runnerRuntimeMaintenance(params,botDir));
  if(codexActivationFlight||unmanagedRepair)throw new Error('Another App Server operation is active; no drain was requested.');
  if(runtimeMaintenanceReserved)throw new Error('A runtime maintenance preflight already owns the App Server reservation.');
  if([...activationOperations.values()].some(row=>row.runtimeMaintenance&&row.id!==binding.operationId&&!runtimeMaintenanceDurable(row)))
    throw new Error('Another exact runtime maintenance operation remains unresolved.');
  if(!botDir||process.platform!=='linux')throw new Error('Runtime maintenance requires the installed Linux runner.');
  const manifest=readJson(join(botDir,'../..','manifest.json'));
  const commit=manifest?.control_git_commit;
  if(typeof commit!=='string'||! /^[0-9a-f]{40}$/.test(commit))throw new Error('The runner has no sealed control source identity.');
  runtimeMaintenanceReserved=true;
  try {
  const ancestry=await runCommand('/usr/bin/git',['-C','/var/lib/slack-concierge-deployment/source','merge-base','--is-ancestor',binding.requiredCommit,commit],20_000);
  if(ancestry.code!==0)throw new Error('The loaded runner does not contain the required protection source.');
  const row=prior??{id:binding.operationId,account:'',status:'starting' as const,
    runtimeMaintenance:{binding,phase:'waiting' as const}};
  if(!row.runtimeMaintenance)throw new Error('This operation identity already belongs to an account change.');
  activationOperations.set(row.id,row);holdCodexDaemonAutoStart(true);writeActivationState();
  runtimeMaintenanceFlight=progressRuntimeMaintenance(row.runtimeMaintenance,{
    persist:()=>{row.status=row.runtimeMaintenance!.phase==='applied'?'applied':row.runtimeMaintenance!.phase==='uncertain'?'uncertain':'starting';
      try{writeActivationState();}catch(error){row.status='uncertain';throw error;}},
    snapshot:runtimeMaintenanceSnapshot,alive:isProcessIdentityAlive,
    nativeIdle:async()=>{
      const probe=new CodexAppServerClient();try{
        let cursor:string|null=null;const seen=new Set<string>();
        do{const page=await probe.request('thread/loaded/list',{cursor,limit:100});
          if(!Array.isArray(page?.data))throw new Error('Native loaded-thread activity is unavailable.');
          for(const threadId of page.data){if(typeof threadId!=='string'||seen.has(threadId))throw new Error('Native loaded-thread activity is malformed.');seen.add(threadId);
            const read=await probe.request('thread/read',{threadId,includeTurns:false});
            if(read?.thread?.status?.type!=='idle')return false;}
          const next=page.nextCursor??null;if(next!==null&&typeof next!=='string'||next!==null&&next===cursor)throw new Error('Native activity cursor is invalid.');cursor=next;
        }while(cursor);return true;
      }finally{await probe.close();}
    },
    signal:identity=>{if(!isProcessIdentityAlive(identity))throw new Error('The exact drain generation is gone.');process.kill(identity.pid,'SIGHUP');},
    start:async()=>{if(!codexUpdaterDisabled())throw new Error('Codex automatic updates must remain disabled.');
      const started=await startCodexDaemonInOwnScope();if(started.code!==0)throw new Error('The masked App Server start did not confirm success.');},
    prove:proveRuntimeMaintenanceReplacement,
    stagedVersion:stagedCodexVersion,
  }).finally(()=>{runtimeMaintenanceFlight=null;if(!runtimeMaintenancePending())holdCodexDaemonAutoStart(false);});
  return runtimeMaintenanceFlight;
  } finally {runtimeMaintenanceReserved=false;}
}

export async function serveRunnerAccountCall(method: string, params: Record<string, unknown>,context:{activeTurns:number;botDir?:string}={activeTurns:0}): Promise<unknown> {
  if (method === 'accounts.claude.usageProbe') {
    const account = params.account, model = params.model;
    if (typeof account !== 'string' || !account.trim() || typeof model !== 'string'
      || !/^[a-zA-Z0-9][a-zA-Z0-9._\-[\]]{0,100}$/.test(model))
      throw new Error('An exact Claude account and model are required for the allowance check.');
    const home = runnerAccountHome('claude-code', account);
    if (!home || await claudeEmail(home,'/tmp') !== account)
      return {status:'unconfirmed',detail:'The selected Claude login could not confirm its account.'};
    const executable = process.env.CONCIERGE_CLAUDE_CODE_EXECUTABLE?.trim() || 'claude';
    const startedAtMs=Date.now();
    const child = Bun.spawn([executable,'-p','Reply exactly CONCIERGE_USAGE_CHECK_OK. Do not use tools.',
      '--model',model,'--tools','','--strict-mcp-config','--no-session-persistence','--output-format','json'],{
      cwd:'/tmp',env:claudeHomeEnvironment(home),
      stdin:'ignore',stdout:'pipe',stderr:'pipe'});
    const deadline=setTimeout(()=>child.kill(),60_000);
    try {
      const [stdout,stderr,code]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
      let result:Record<string,unknown>|null=null;
      try{result=JSON.parse(stdout) as Record<string,unknown>;}catch{}
      const actualModel=typeof result?.modelUsage==='object'&&result.modelUsage!==null
        ?Object.keys(result.modelUsage).find(key=>claudeUsageAllowanceModel(key)===claudeUsageAllowanceModel(model)):undefined;
      if(code!==0||result?.is_error!==false||result?.result!=='CONCIERGE_USAGE_CHECK_OK'||!actualModel)
        return {status:typeof result?.result==='string'&&isClaudeUsageExhaustion(result.result)?'still_limited':'unconfirmed',
          detail:'Claude did not complete the exact account and model check.',
          terminalReason:typeof result?.terminal_reason==='string'?result.terminal_reason:null,
          error:typeof result?.result==='string'?result.result.slice(0,240):stderr.slice(0,240)};
      if(await claudeEmail(home,'/tmp')!==account)
        return {status:'unconfirmed',detail:'The selected Claude login changed during the check.'};
      return {status:'available',account,model:actualModel,startedAtMs};
    }finally{clearTimeout(deadline);}
  }
  if (method === 'accounts.claude.tokenRefused') {
    const account = params.account, usedSinceMs = params.usedSinceMs;
    if (typeof account !== 'string' || !account.trim() || typeof usedSinceMs !== 'number' || !Number.isFinite(usedSinceMs))
      throw new Error('An exact Claude account and the refused turn start are required.');
    const outcomes = claudeAccountFolders(account).map(home => markClaudeTokenRefused(home, usedSinceMs));
    const outcome = outcomes.includes('refused') ? 'refused' : outcomes.includes('suspected') ? 'suspected' : 'ignored';
    if (outcome !== 'ignored') log('warn', 'claude_long_lived_signin_refusal', { account, outcome });
    return { outcome };
  }
  if(method==='accounts.codex.runtimeMaintenance.observe')return runnerRuntimeMaintenance({...params,observeOnly:true},context.botDir);
  if(method==='accounts.codex.runtimeMaintenance.publish')return runnerRuntimeMaintenance({...params,persistOnly:true},context.botDir);
  if(method==='accounts.codex.runtimeMaintenance')return runnerRuntimeMaintenance(params,context.botDir);
  if (method === "accounts.identity") {
    if(params.provider==='antigravity'){
      const usage=await readRunnerGoogleUsage();
      const current=usage.accounts.filter(account=>account.current);
      return current.length===1?{id:current[0]!.label,label:current[0]!.label}:null;
    }
    const key = provider(params.provider);
    return runnerAccountIdentity(key,typeof params.account==='string'?params.account:undefined);
  }
  if (method === "accounts.validate") {
    const key = provider(params.provider);
    if (typeof params.account !== "string" || !params.account.trim()) throw new Error("A provider account label is required.");
    // F3 fix (2026-11-19): `runnerAccountHomes` now dedupes by label. A live-root
    // mirror can never appear here as a second candidate, so "ambiguous" is only
    // for genuinely ambiguous states — never for a hand `/login` that duplicated
    // an existing per-account folder.
    const matches = namedRunnerAccountHomes(key, params.account);
    return { available: matches.length === 1, resolution: matches.length === 1 ? "unique" : matches.length ? "ambiguous" : "missing" };
  }
  if (method === "accounts.transcript") {
    const key = provider(params.provider);
    const account = params.account === null ? null : typeof params.account === "string" ? params.account : null;
    if (params.account !== null && account === null) throw new Error("account must be a provider label or null.");
    if (typeof params.nativeId !== "string") throw new Error("an exact native session id is required.");
    if (!/^[A-Za-z0-9-]{8,128}$/.test(params.nativeId)) return { account: null, resolution: "missing" };
    const candidates = account === null ? runnerAccountHomes(key) : namedRunnerAccountHomes(key, account);
    if (account !== null && candidates.length !== 1)
      return { account: null, resolution: candidates.length > 1 ? "ambiguous" : "missing" };
    const matches = candidates.flatMap(candidate => exactProviderTranscripts(key, candidate.home, params.nativeId as string)
      .map(transcript => ({ account: candidate.account, transcript: safeRealpath(transcript) })));
    if (key === 'claude-code' && params.includeLocalArchive === true && matches.length === 0) {
      for (const candidate of candidates) {
        const transcript = await archivedClaudeTranscript(candidate.home, params.nativeId, '/');
        if (transcript) matches.push({account: candidate.account, transcript});
      }
    }
    // A shared Claude projects symlink may expose one physical transcript through several
    // account homes. It proves the transcript is present once, but not which account should
    // be bound to a continued session; the owner must validate and choose that identity.
    if (account !== null) {
      const physical = new Set(matches.map(match => match.transcript));
      if (physical.size === 1 && matches.length === 1) return { account: matches[0]!.account, resolution: "unique" };
      return { account: null, resolution: matches.length ? "ambiguous" : "missing" };
    }
    if(key==='codex'&&matches.length===1
      &&candidates.filter(home=>home.account===matches[0]!.account).length===1)
      return {account:matches[0]!.account,resolution:'unique'};
    if (key === "claude-code" && matches.length > 0
      && new Set(matches.map(match => match.transcript)).size === 1)
      return { account: null, resolution: "shared" };
    return { account: null, resolution: matches.length ? "ambiguous" : "missing" };
  }
  if (method === "accounts.readings") return runnerAccountReadings();
  if (method === "accounts.google.readings") return readRunnerGoogleUsage();
  if (method === "accounts.signin.start") return startSignIn(params);
  if (method === "accounts.signin.complete") return completeSignIn(params);
  if (method === "accounts.signin.status") {
    const id = params.operationId;
    if (typeof id !== "string") throw new Error("A sign-in operation id is required.");
    return publicSignIn(signinOperations.get(id));
  }
  if (method === "accounts.codex.activate") return activateCodex(params);
  if(method==="accounts.codex.activationStatus"){
    const id=params.operationId,account=params.account;
    if(typeof id!=='string'||typeof account!=='string')throw new Error('An exact Codex activation operation and account are required.');
    const operation=activationOperations.get(id);
    if(!operation)return {status:'unknown'};
    if(operation.account!==account||operation.runtimeMaintenance)throw new Error('The retained operation does not match this Codex account switch.');
    return {status:operation.status,detail:operation.detail};
  }
  if (method === "accounts.codex.repairUnmanaged") return runnerSocketRepair(context.activeTurns);
  if (method === "accounts.codex.resetCredit") {
    const account = params.account, operationId = params.operationId;
    if (typeof account !== "string" || !account.trim() || typeof operationId !== "string"
      || !/^[A-Za-z0-9._:-]{8,160}$/.test(operationId))
      throw new Error("A Codex account label and stable reset operation id are required.");
    if (runnerAccountHomes("codex").filter(home => home.account === account).length !== 1)
      throw new Error("The requested Codex account is not uniquely available on this runner.");
    return useCodexResetCredit(account, operationId);
  }
  throw new Error(`this runner does not answer ${method}`);
}
