import { retryDelayMs } from './retry-core';
import { RETRY_POLICIES } from './retry-policies';

export type ProviderDispatchFailureClass = "retryable" | "parked_access" | "parked_terminal";

export function isClaudeUsageExhaustion(message: string) {
  return /^(?:you(?:'|’)re out of usage credits\b|you(?:'|’)ve hit your (?:(?:weekly|daily|monthly|session|usage|extra usage) )?limit\b)/i.test(message);
}

export const CLAUDE_CONVERSATION_REFUSAL = "Claude refused to continue this conversation.";

export function isClaudeConversationRefusal(message: string): boolean {
  return message.replace(/^ProviderDispatchError:\s*/, "").startsWith(CLAUDE_CONVERSATION_REFUSAL);
}

/**
 * Claude refusing a turn because the conversation no longer fits its window. Compaction
 * fixes exactly this, so it is the one refusal worth recovering from in place rather than
 * showing him. His own two-sentence message hit it at 979k of a 1M window on 2026-09-22.
 */
export function isContextOverflowRefusal(message: string) {
  return /\bprompt is too long\b|\bconversation is too long\b|\bcontext (?:window )?(?:limit )?exceeded\b/i.test(message);
}

import { isModelCapacityRefusal } from './model-capacity-refusal';
export { isModelCapacityRefusal };

/** A local conversation ownership refusal says nothing about the account's health. */
export function isCodexThreadWriterConflict(message: string): boolean {
  return /thread(?:-store conflict|\/resume failed): thread [0-9a-f-]+ already has an active writer/i.test(message);
}

export class ProviderTurnCancelledError extends Error {
  constructor(message = "Turn stopped from Slack.") {
    super(message);
    this.name = "ProviderTurnCancelledError";
  }
}

/** This owner stopped while a local prerequisite was still waiting; no provider was admitted. */
export class OwnerDrainBeforeProviderAdmissionError extends Error {
  constructor() {
    super("Concierge drained before provider admission.");
    this.name = "OwnerDrainBeforeProviderAdmissionError";
  }
}

export type SignInRequirement = Readonly<{ account: string | null; drill?: string }>;

export class ProviderDispatchError extends Error {
  readonly failureClass: ProviderDispatchFailureClass;
  readonly terminalConfirmed: boolean;
  /** The transport observed the provider process exit without a result, not a lost connection. */
  readonly processExit: { code: number | null; signal: string | null } | null;
  readonly toolsUsed: string[];
  /** Whether the provider produced assistant content, even if its turn later failed. */
  readonly assistantOutput: boolean;
  readonly providerSessionId: string | null;
  readonly providerTurnId: string | null;
  /** Retry at once: he chose another model for a message stuck in a provider outage. */
  readonly immediateRetry: boolean;
  /** The provider's typed refusal says this model has no serving capacity. */
  readonly modelAtCapacity: boolean;
  readonly threadWriterConflict: boolean;
  /** A local launch prerequisite failed before provider admission, so no provider budget is spent. */
  readonly localPrerequisiteUnavailable: boolean;
  /** A runner account reading is missing before provider admission; a fresh reading releases the hold. */
  readonly accountReadingWait: boolean;
  /** A refusal raised before or instead of a run that only a sign-in of this account can clear. */
  readonly signInRequired: SignInRequirement | null;
  /**
   * The failure belongs to one provider conversation (opening or resuming its thread), not
   * to the account, so it spends that conversation's retry budget alone. On 2026-10-21 one
   * thread's resume timeouts exhausted the account-wide budget and the next inputs were
   * refused at once, while every other conversation on that account worked.
   */
  readonly threadScoped: boolean;
  /**
   * The instant this refusal's own condition is known to clear, when the provider stated
   * one — a usage allowance reset. Set it only where nothing was sent or the provider
   * confirmed it did nothing, because it is what turns a refusal into a wait instead of a
   * death: the input keeps its place and is tried again then. Null means unknown, and an
   * unknown clearance is never guessed.
   */
  readonly clearsAtMs: number | null;

  constructor(input: {
    message: string;
    failureClass?: ProviderDispatchFailureClass;
    terminalConfirmed: boolean;
    processExit?: { code: number | null; signal: string | null };
    toolsUsed?: string[];
    assistantOutput?: boolean;
    providerSessionId?: string | null;
    providerTurnId?: string | null;
    immediateRetry?: boolean;
    modelAtCapacity?: boolean;
    threadWriterConflict?: boolean;
    localPrerequisiteUnavailable?: boolean;
    accountReadingWait?: boolean;
    signInRequired?: SignInRequirement;
    threadScoped?: boolean;
    clearsAtMs?: number | null;
  }) {
    super(input.message);
    this.name = "ProviderDispatchError";
    this.failureClass = input.failureClass || classifyProviderDispatchFailure(input.message);
    this.terminalConfirmed = input.terminalConfirmed;
    this.processExit = input.processExit ?? null;
    this.toolsUsed = input.toolsUsed || [];
    this.assistantOutput = input.assistantOutput === true;
    this.providerSessionId = input.providerSessionId || null;
    this.providerTurnId = input.providerTurnId || null;
    this.immediateRetry = input.immediateRetry === true;
    this.modelAtCapacity = input.modelAtCapacity === true || isModelCapacityRefusal(input.message);
    this.threadWriterConflict = input.threadWriterConflict === true || isCodexThreadWriterConflict(input.message);
    this.localPrerequisiteUnavailable = input.localPrerequisiteUnavailable === true;
    this.accountReadingWait = input.accountReadingWait === true;
    this.signInRequired = input.signInRequired ?? null;
    this.threadScoped = input.threadScoped === true;
    const clears = input.clearsAtMs;
    this.clearsAtMs = typeof clears === "number" && Number.isSafeInteger(clears) && clears > Date.now() ? clears : null;
  }
}

export function classifyProviderDispatchFailure(message: string): ProviderDispatchFailureClass {
  const normalized = message.toLowerCase();
  if (
    /\b429\b|\b5\d\d\b/.test(normalized)
    || /rate[ -]?limit|overload|temporar(?:y|ily)|service unavailable|gateway timeout|internal server error/.test(normalized)
    || isModelCapacityRefusal(message)
  ) {
    return "retryable";
  }
  if (
    /disabled .*subscription|subscription access|api key|unauthori[sz]ed|forbidden|not logged in|permission denied|entitlement|billing/.test(normalized)
  ) {
    return "parked_access";
  }
  return "parked_terminal";
}

// True only for auth failures a fresh interactive login can actually repair.
// Entitlement, billing, and admin-disabled-subscription failures are excluded:
// re-authenticating the same account cannot restore access that was withdrawn.
export function isRefreshableAuthFailure(message: string): boolean {
  const normalized = message.toLowerCase();
  const entitlement = /disabled .*subscription|subscription access|entitlement|billing|ask your admin|use an? .*api key/.test(normalized);
  if (entitlement) return false;
  return /authenticat|oauth|not logged in|\blog[ -]?in\b|unauthori[sz]ed|\b401\b|session expired|credential|token expired/.test(normalized);
}

/**
 * A sign-in failure no retry can clear: the login reached its lifetime or was never there. Renewal
 * starts at once and standing roles do not wait.
 */
export function isDefinitiveSignInFailure(message: string): boolean {
  return /reached its time limit and cannot be renewed|not logged in/i.test(message);
}

/** Google's words when an allowance is spent ("Individual quota reached", HTTP RESOURCE_EXHAUSTED). */
export function isGoogleQuotaRefusal(message:string):boolean {
  return /RESOURCE_EXHAUSTED|individual quota reached|quota exhausted/i.test(message);
}

export type ProviderRefusalContinuationReason={kind:'provider_refused';refusal:'usage'|'rate_limit'|'sign_in'|'conversation';
  /** Another account of the same provider had room when this one refused, so nothing waits. */
  elsewhere?:boolean;
  detail:string;waitUntilMs?:number|null};

/** Shared by live failure handling and the one-time recent-backlog pass. */
export function providerRefusalContinuationReason(message:string,clearsAtMs:number|null,
  failedAtMs:number,attempt:number):ProviderRefusalContinuationReason|null {
  const detail=message.slice(0,500);
  if(isClaudeConversationRefusal(message))return {kind:'provider_refused',refusal:'conversation',detail};
  if(isRefreshableAuthFailure(message))return {kind:'provider_refused',refusal:'sign_in',detail};
  if(isClaudeUsageExhaustion(message)||/usage.*exhaust|out of usage|you(?:'|’)ve hit your .*limit|usage credits/i.test(message)||isGoogleQuotaRefusal(message))
    return {kind:'provider_refused',refusal:'usage',detail,waitUntilMs:clearsAtMs};
  // A model at capacity is the same kind of wait as a rate limit: the provider will take the
  // work again soon and names no instant, so a worked-on turn continues after a short backoff.
  if(/\b429\b|rate[ -]?limit|too many requests/i.test(message)||isModelCapacityRefusal(message))return {kind:'provider_refused',
    refusal:'rate_limit',detail,waitUntilMs:failedAtMs+providerRetryDelayMs(attempt)};
  return null;
}

/**
 * Why a request's work ended in error, in words he reads. The provider's own text stays in the
 * request's diagnostics: "ProviderDispatchError: Individual quota reached" reached his phone at
 * 4:17 AM on 2026-10-31 as the whole answer to his message.
 */
export function endedWorkInPlainWords(error:string|null|undefined,where=''):string {
  const message=String(error??'');
  if(isClaudeConversationRefusal(message))
    return 'Claude refused to continue this conversation. The request and its earlier work are preserved for follow-up.';
  const refusal=providerRefusalContinuationReason(message,null,0,0)?.refusal
    ??(isGoogleQuotaRefusal(message)?'usage':null);
  const why=refusal==='usage'?'its AI account ran out of allowance'
    :refusal==='rate_limit'?'its AI provider turned the work away as too busy'
    :refusal==='sign_in'?'its AI account needs signing in again'
    :'its run stopped with an error';
  return `Not done: the agent${where} could not finish because ${why}. Nothing will retry this by itself; ask again or send it to another agent.`;
}

/**
 * A Codex run that was cut off from outside it rather than refused: its app server restarted
 * (a self-update drains running turns for about a minute, then ends them "interrupted"), or it
 * produced nothing for the no-activity limit (its connection died while a Mac slept). Both are
 * owed a continuation once the run had done work; neither is the provider saying no.
 */
export function providerInterruptionDetail(message:string):string|null {
  if(/Codex turn ended with status interrupted/i.test(message))
    return 'the Codex app server ended the run, most often because it restarted to update itself';
  const silent=/produced no turn activity for (\d+)ms/i.exec(message);
  if(silent)return `the run showed no activity for ${Math.round(Number(silent[1])/60000)} minutes, most often because its machine slept`;
  return null;
}

export function providerRetryDelayMs(dispatchAttempt: number) {
  return retryDelayMs(RETRY_POLICIES.providerRequest, dispatchAttempt);
}

export function providerDispatchError(error: unknown): ProviderDispatchError | null {
  return error instanceof ProviderDispatchError ? error : null;
}
