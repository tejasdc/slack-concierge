import {recordCustodyNativeTerminal} from './codex-custody-terminal';
import {isWebChat} from './web-chat';
import {isClaudeSignInRefusedByProvider,markClaudeTokenRefused} from './claude-token-login';
import { createHash, randomUUID } from "node:crypto";
import {nativeInputClientMessageId} from './native-result-identity';
import { clearRetryBreaker, recordRetryFailure } from './retry-breaker';
import {currentAccount} from './provider-accounts';
import {AUTOMATIC_PROVIDER_ALIASES,resolveProviderAlias} from './aliases';
import {budgetBriefWithProviderRoom,chooseProviderForNewWork,newWorkCapacity,capacityCanStart} from './provider-start-choice';
import {clearModelCapacityRefusal,modelCapacityRefused,rememberModelCapacityRefusal} from './provider-model-capacity';
import {needClaudeSignInRenewal,needSignInRenewal} from './signin-renewal';
import {attemptDidNoWork,settleSignInSuccess,signInDrillFor} from './signin-hold';
import {chooseClaudeDispatch,claudeAccountWithRoomBesides,claudeDispatchWithRoomBesides,claudeEveryAccountClearsAt,markClaudeHomeRefused,markClaudeHomeVerified} from './provider-account-dispatch';
import {providerAccountUsage,type ProviderUsage} from './provider-account-usage';
import {warmClaudeAccount} from './prompt-cache-lifetime';
import {yieldBankedTurn} from './saved-work';
import {recordSessionEvent,sessionMetadata,updateSessionMetadata} from './session-inputs';
import {dispatchModelForTurn} from './astra-turn-gate';
import {codexRelayRunner,sharedCodexAppServerClient} from './codex-app-server-client';
import {runnerMachineCall} from './runner-machine-calls';
import {claudeAccountSelection} from './provider-account-selection';
import {holdsInbox} from './inbox-session-pin';
import {API_CREDITS_ACCOUNT,apiRouteRunnerHasKey,apiCreditsConfigured,apiCreditsCycle,apiCreditsEnvironment,apiCreditsSpentMessage,apiRouteDecision,isApiCreditRefusal,isApiKeyRefusal,recordApiCreditSpend} from './claude-api-route';
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {homedir} from 'node:os';
import {
  artifactDirectoryForTurn,
  buildArtifactPromptContext,
  cleanupArtifactDirectoryIfEmpty,
  findTurnArtifacts,
  prepareArtifactDirectory,
  removeArtifactStagingTree,
} from "./artifacts";
import { cleanExpiredArtifactStaging, scheduleTurnArtifactDelivery } from "./artifact-delivery-worker";
import { AgentProgressController, type SlackAgentProgressChunk } from "./agent-progress";
import {
  cleanupAttachmentBundle,
  createTurnAttachmentRoot,
  type AttachmentBundle,
  type SlackMessageFile,
} from "./attachments";
import { errorFields, log } from "./log";
import { noticeCodexResumeWait } from "./codex-resume-health";
import {
  CLAUDE_CONVERSATION_REFUSAL,
  isClaudeConversationRefusal,
  isDefinitiveSignInFailure,
  isGoogleQuotaRefusal,
  isRefreshableAuthFailure,
  providerRefusalContinuationReason,
  providerInterruptionDetail,
  providerDispatchError,
  providerRetryDelayMs,
  ProviderDispatchError,
  ProviderTurnCancelledError,
  OwnerDrainBeforeProviderAdmissionError,
} from "./provider-failures";
import {queueTurnContinuation} from './session-inputs';
import {forgetHostedExecution} from './executions';
import { ChatGptDispatchError, chatGptQuestionOutcomeCode } from './session-capability-client';
import type { AgentProvider } from "./providers";
import { slackCall } from "./rate-limit";
import { CONCIERGE_SESSION_RESPONSE_CONTRACT } from "./response-contract";
import { agentRunEnvironment } from "./agent-run-tokens";
import { SESSION_INPUT_INSTRUCTIONS } from "./session-input-context";
import {
  abandonTurnArtifactBatch,
  db,
  acknowledgeTurnProviderInput,
  getTurnReplayInput,
  listInterruptedInputContext,
  cancelRunningTurnAndReleaseSession,
  createTurnArtifactBatch,
  ensureSlackThreadStatusMessage,
  executionChanged,
  failRunningTurnAndReleaseSession,
  findLegacySlackThreadStatusMessage,
  finishDeliveredTurn,
  getRunningTurnDispatchBoundary,
  getClaudePreferredModel,
  recordTurnPreferredModel,
  getOrCreateTurnCommitProvenance,
  getSlackAgentSessionStatusProjection,
  getComparisonRequestForRoot,
  getSlackRootRequestText,
  getSlackRootSummaryProjection,
  getSlackThreadStatus,
  getRunningTurnDispatchAttempt,
  getTurnArtifactBatch,
  getTurnProgressStream,
  getTurnStatusProjection,
  getSessionById,
  listTurnArtifactDeliveries,
  listSlackThreadResponses,
  markTurnDeliveryFailed,
  markTurnDelivering,
  markTurnProviderStarted,
  markTurnProviderAdmissionIntended,
  parkRunningTurnAfterProviderFailure,
  retryRunningTurnAfterProviderFailure,
  requeueWithdrawnRunnerTurn,
  requeueOrphanedPreAdmissionTurn,
  recordTurnProviderTurnId,
  registerTurnArtifactIntents,
  markTurnResponseDelivered,
  parkSlackThreadStatusProjectionAfterFailure,
  parkTurnDelivery,
  parkTurnStatusProjectionAfterFailure,
  relinquishTurnDelivery,
  setTurnReplayInput,
  turnStopWasRequested,
  bindChannelDefaultSessionUuid,
  upsertSession,
  type ChannelRow,
  type ProviderId,
  type SessionMode,
  type SessionRow,
  type TurnProjectionMode,
} from "./state";
import type { TurnSteeringController } from "./steering";
import type { TurnCancellationController } from "./turn-dispatch-seams";
import {
  agentSessionStatusProjectionFailureNotice,
  appendAgentSessionStatusProjectionFailure,
  conciergeRootSummary,
  conciergeComparisonRootSummary,
  ensureTldr,
  extractTldr,
  formatTurnStatusMessage,
  slackAgentSessionTitle,
  splitSlackText,
  terminalProjectionFailureNotice,
} from "./text";
import {
  buildSlackThreadSummaryContext,
  priorAgentThreadTldrs,
  priorSlackThreadTldrs,
} from "./thread-summary";
import { TurnStatusController } from "./turn-status-controller";
import { prepareProviderInput } from "./provider-input";
import { interruptedInputContext, interruptedInputNotice } from "./input-continuity";
import { flushPendingProviderProgressEvents, projectSessionProviderMessage } from "./session-projection";
import { noticeMissingBackgroundReport, recordTurnBackgroundWait, registerBackgroundRelease, takeBackgroundReleaseDetail } from "./background-waits";
import { recordTurnProviderRetry, registerTurnRetryRestart } from "./provider-retries";
import { OUTAGE_CONFIRM_MS, offerOutageChoices, providerTroubleStatus } from "./provider-outage";
import { noticeUsageHold, noticeAuthHold, noticeTurnContinuation, useResetIfWorkStopped } from "./provider-usage-notice";
import { useCodexResetCredit } from "./codex-reset-credit";
import { releaseCodexUnboundUsageHeldWork,resolveUsageHoldNoticesForSettledTurn } from "./provider-usage";
import { scheduleProviderAccountUsageRefresh } from "./provider-account-usage";
import type { ProgressCb, RunResult } from "./codex";

// Agents in long turns open a fresh `agent-browser --session` per check and never close the old
// ones; the Stop hook only closes them when the turn ends, hours later. agent-browser's own idle
// shutdown ends a daemon and the Chrome it launched once no command has reached it for this long,
// and leaves a Chrome it merely attached to over CDP running. Every agent run inherits it, so it
// applies exactly to browsers an agent started; under the host's one-hour aged-browser alert.
const AGENT_BROWSER_IDLE_MS = 20 * 60_000;

export type TurnExecutionOutcome =
  | { status: "delivered" | "delivery_stopped" | "delivery_parked"; turnId: number }
  | { status: "retry_queued" | "provider_parked" | "cancelled"; turnId: number }
  | { status: "error"; turnId: number; error: string };

export interface TurnExecutionServices {
  hydrateLegacyThreadOwnership(input: {
    client: any;
    channel: string;
    threadTs: string;
    user?: string;
  }): Promise<number>;
  deliverOutcome(input: {
    turnId: number;
    client: any;
    channel: string;
    threadTs: string;
    text: string;
    user?: string;
  }): Promise<"delivered" | "stopped" | "permanent_failure">;
  projectTurnStatus(input: {
    client: any;
    turnId: number;
    text: string;
    user?: string | null;
  }): Promise<"delivered" | "stopped" | "permanent_failure">;
  projectThreadSummary(input: {
    client: any;
    channel: string;
    threadTs: string;
    turnId: number;
    text: string;
    user?: string | null;
  }): Promise<"delivered" | "stopped" | "permanent_failure">;
  scheduleWorkingReactionCleanup?(client: any, turnId: number): Promise<unknown>;
  scheduleTurnStatusProjection?(client: any, turnId: number, user?: string | null): Promise<unknown>;
  providerSessionBound?(providerThreadUuid: string): Promise<void>;
  startAgentProgress?(input: {
    client: any;
    turnId: number;
    channel: string;
    threadTs: string;
    recipientUserId: string;
    recipientTeamId: string;
    chunks: SlackAgentProgressChunk[];
  }): Promise<string>;
  appendAgentProgress?(input: {
    client: any;
    turnId: number;
    channel: string;
    streamTs: string;
    chunks: SlackAgentProgressChunk[];
  }): Promise<void>;
  stopAgentProgress?(input: {
    client: any;
    turnId: number;
    channel: string;
    streamTs: string;
    chunks: SlackAgentProgressChunk[];
  }): Promise<void>;
  renewAgentProgress?(input: {
    client: any;
    channel: string;
    threadTs: string;
  }): Promise<void>;
  setAgentSessionStatus?(input: {
    client: any;
    channel: string;
    threadTs: string;
    status: "active" | "processing" | "suspended";
    initiatorUserId?: string;
    initialTitle?: string;
  }): Promise<void | "delivered" | "stopped" | "permanent_failure">;
  projectRootSummary?(input: {
    client: any;
    channel: string;
    threadTs: string;
    turnId: number;
    text: string;
  }): Promise<"delivered" | "stopped" | "permanent_failure">;
}

export interface SlackTurnExecutionInput {
  presentation?: "slack";
  turnId: number;
  session: SessionRow;
  channel: ChannelRow;
  channelId: string;
  threadTs: string;
  userMsgTs: string;
  user: string;
  text: string;
  prompt: string;
  files: SlackMessageFile[];
  client: any;
  provider: AgentProvider;
  providerId: ProviderId;
  providerLabel: string;
  model?: string;
  reasoningEffort?: string;
  sessionThreadTs: string;
  sessionMode: SessionMode;
  hydrateSlackLinks: boolean;
  baseSystemPrompt?: string;
  /** The provider's user-message bytes are the product record; continuity belongs in application context. */
  exactProviderInput?: boolean;
  cwd: string;
  additionalDirs: string[];
  botToken: string;
  ownerInstanceId: string;
  projectionMode?: TurnProjectionMode;
  recipientTeamId?: string;
  turnKind?: "slack_user" | "comparison" | "deployment_verification" | "machine_alert";
  dispatchAttempt?: number;
  providerEnvironment?: Record<string, string>;
  boundAccount?: {account:string;home:string|null};
  /** Opening account policy is carried by the accepted create input through safe retries. */
  openingAccount?: string|null;
  interactionPolicy?: 'standard' | 'consultation-only';
  beforeProviderAdmission?: () => void | Promise<void>;
  /** This run's provider process was started by an earlier coordinator and is being taken back. */
  adopted?: boolean;
  steeringController: TurnSteeringController;
  cancellationController?: TurnCancellationController;
  closeSteering(reason?: Error): void;
  services: TurnExecutionServices;
  statusIntervalMs?: number;
}

type SlackPresentationField = "channel" | "channelId" | "threadTs" | "userMsgTs" | "user"
  | "files" | "client" | "sessionThreadTs" | "sessionMode" | "hydrateSlackLinks"
  | "botToken" | "projectionMode" | "recipientTeamId";

export interface NativeTurnResult extends RunResult {
  turnId: number;
  sessionId: number;
  inputId: string;
}

export interface NativeTurnDeliveryEnvelope {
  version: 1;
  result: RunResult;
}

export interface NativeTurnExecutionServices {
  bindProviderSession(sessionId: number, provider: ProviderId, uuid: string, account?: { label: string; accountUuid?: string | null; organizationUuid?: string | null; dispatchRevision?: number }): void;
  deliverResult(result: NativeTurnResult): Promise<"delivered" | "stopped" | "permanent_failure">;
  onProgress?: ProgressCb;
}

export type NativeTurnExecutionInput = Omit<SlackTurnExecutionInput,
  SlackPresentationField | "presentation" | "services" | "turnKind"
> & Partial<Record<SlackPresentationField, never>> & {
  presentation: "native";
  inputId: string;
  turnKind: "native";
  unreplayableAttachmentCount?: number;
  services: NativeTurnExecutionServices;
};

export type TurnExecutionInput = SlackTurnExecutionInput | NativeTurnExecutionInput;

interface PreparedProviderTurn {
  attachmentBundle: AttachmentBundle;
  prompt: string;
  contextTurnIds: number[];
  continuityNotice: string;
  additionalDirs: string[];
  systemPrompt: string | undefined;
}

type ProjectionOutcome = "delivered" | "stopped" | "permanent_failure";

interface AgentSessionStatusProjectionResult {
  outcome: ProjectionOutcome;
  error: string | null;
}

function moveAutomaticFirstTurnOffRefusingModel(input:TurnExecutionInput,dispatchAttempt:number,message:string,
  reason:'model_capacity_refusal'|'usage_refusal'='model_capacity_refusal'):boolean {
  if(input.presentation!=='native'||holdsInbox(input.session)||!sessionMetadata(input.session).automaticProviderChoice||
    isWebChat(input.providerId))return false;
  let other: keyof typeof AUTOMATIC_PROVIDER_ALIASES;
  try {
    other=chooseProviderForNewWork(provider=>provider!==input.providerId,input.inputId,Date.now(),null,
      !!sessionMetadata(input.session).automaticSmallTask);
  } catch { return false; }
  const capacity=newWorkCapacity(other);
  const choice=resolveProviderAlias(AUTOMATIC_PROVIDER_ALIASES[other]);
  if(!capacity||!capacityCanStart(capacity)||!choice.model||modelCapacityRefused(other,choice.model))return false;
  return db.transaction(()=>{
    const session=getSessionById(input.session.id);
    const turn=db.query(`SELECT status,owner_instance_id,dispatch_attempt,saved_kind,outbound_text,stop_requested_at
      FROM turns WHERE id=? AND session_id=?`).get(input.turnId,input.session.id) as {
      status:string;owner_instance_id:string|null;dispatch_attempt:number;saved_kind:string|null;
      outbound_text:string|null;stop_requested_at:string|null;
    }|null;
    if(!session||holdsInbox(session)||session.provider_id!==input.providerId||!sessionMetadata(session).automaticProviderChoice||
      sessionMetadata(session).claudeRoute||
      !turn||turn.status!=='running'||turn.owner_instance_id!==input.ownerInstanceId||
      turn.dispatch_attempt!==dispatchAttempt||turn.saved_kind||turn.outbound_text||turn.stop_requested_at||
      db.query('SELECT 1 FROM turns WHERE session_id=? AND id<>? LIMIT 1').get(session.id,input.turnId)||
      db.query(`SELECT 1 FROM session_inputs WHERE session_id=? AND id<>?
        AND kind IN ('create','input','request') LIMIT 1`).get(session.id,input.inputId))return false;
    if(!retryRunningTurnAfterProviderFailure({turnId:input.turnId,ownerInstanceId:input.ownerInstanceId,
      dispatchAttempt,error:message,nextAttemptMs:Date.now()}))return false;
    const metadata={...sessionMetadata(session),model:choice.model,reasoningEffort:choice.reasoning_effort};
    delete metadata.codexLifecycle;
    db.query(`UPDATE sessions SET provider_id=?,agent_session_uuid=NULL,
      binding_generation=binding_generation+1,native_metadata_json=? WHERE id=?`)
      .run(other,JSON.stringify(metadata),session.id);
    // The refused Codex turn's ids describe the provider it is leaving, not the one it starts on.
    db.query(`UPDATE turns SET provider_model=NULL,reasoning_effort=NULL,dispatch_next_attempt_ms=0,
      provider_started_at=NULL,provider_input_acknowledged_at=NULL,provider_turn_id=NULL WHERE id=?`)
      .run(input.turnId);
    // Tie the event id to (turn_id, dispatch_attempt) so a requeued turn can record
    // its own reroute cleanly. On 2026-11-19 a single-key event blocked recovery of
    // turn 33959 with `Event identity conflict`.
    const dispatchAttemptForReroute=(db.query('SELECT dispatch_attempt FROM turns WHERE id=?')
      .get(input.turnId) as {dispatch_attempt:number}|null)?.dispatch_attempt??0;
    recordSessionEvent({eventId:`capacity-reroute:${input.turnId}:${dispatchAttemptForReroute}`,sessionId:session.id,turnId:input.turnId,
      kind:'provider',payload:{from:input.providerId,to:other,reason}});
    return true;
  })();
}

/**
 * Overflow (claude-api-route.ts): a new Claude conversation that would otherwise wait for a
 * subscription account starts on the monthly API credit instead. Only a conversation with no provider
 * session yet qualifies, so nothing already running moves; the Inbox and standing agents keep their
 * subscription pin, and only the models the API-credit aliases name are eligible.
 */
const API_OVERFLOW_MODELS=new Set(['claude-opus-5-5','claude-sonnet-5-5']);
function apiOverflowEligible(input:TurnExecutionInput,model:string|null):boolean {
  if(input.presentation!=='native'||input.providerId!=='claude-code'||input.adopted||input.boundAccount)return false;
  const session=getSessionById(input.session.id);
  if(!session||session.agent_session_uuid!==null||holdsInbox(session))return false;
  const metadata=sessionMetadata(session);
  if(metadata.claudeRoute||metadata.standingRole||metadata.repairAgent||metadata.inbox||metadata.outside||(metadata as {onRunner?:unknown}).onRunner===true)return false;
  if(!apiRouteRunnerHasKey(metadata.providerRunner)||metadata.providerAccount)return false;
  return !!model&&API_OVERFLOW_MODELS.has(model);
}
/** Fixes the route on the session before its first conversation exists, with the reason on record. */
function chooseApiOverflow(input:TurnExecutionInput,model:string|null,cause:string):boolean {
  if(!apiOverflowEligible(input,model))return false;
  const decision=apiRouteDecision('overflow',apiCreditsCycle(db),Date.now(),apiCreditsConfigured());
  if(!decision.use){
    log('info','claude_api_overflow_declined',{turn_id:input.turnId,session_id:input.session.id,reason:decision.reason,cause});
    return false;
  }
  updateSessionMetadata(input.session.id,{claudeRoute:'api-credits'});
  recordSessionEvent({eventId:`claude-route:${input.turnId}`,sessionId:input.session.id,turnId:input.turnId,
    kind:'claude_route',payload:{route:'api-credits',why:'overflow',reason:decision.reason,cause}});
  log('info','claude_api_route_chosen',{turn_id:input.turnId,session_id:input.session.id,why:'overflow',reason:decision.reason,cause});
  return true;
}

/**
 * An API-route failure in words that say what happened, and never a subscription account's usage or
 * sign-in hold: those would move the conversation or wait for a reset that does not apply to it.
 */
export function apiRouteFailure(error:unknown):unknown {
  const message=error instanceof Error?error.message:String(error);
  const spent=isApiCreditRefusal(message), key=isApiKeyRefusal(message), usage=message.startsWith('Claude usage is exhausted');
  if(!spent&&!key&&!usage)return error;
  const structured=error instanceof ProviderDispatchError?error:null;
  const text=spent?apiCreditsSpentMessage(Date.now())
    :key?'Anthropic rejected the Console API key this API-credit session runs on, so the turn ended. A new key has to be filed before API-credit sessions can run again.'
    :`Anthropic refused this API-credit session's request, so the turn ended; it does not move to a subscription account. ${message.replace(/^Claude usage is exhausted[^.]*\.\s*/,'')}`;
  return new ProviderDispatchError({message:text,failureClass:'parked_terminal',terminalConfirmed:structured?.terminalConfirmed??true,
    toolsUsed:structured?.toolsUsed,assistantOutput:structured?.assistantOutput,providerSessionId:structured?.providerSessionId??undefined,
    providerTurnId:structured?.providerTurnId??undefined,processExit:structured?.processExit??undefined,threadScoped:true});
}

/** The Astra check refuses a prompt through Codex's hook, which ends the turn without a word; the owner's record of that refusal says why. */
export function astraDenialStatus(turnId:number):string|null {
  const row=db.query("SELECT payload_json FROM session_owner_events WHERE turn_id=? AND kind='model_start_denied' ORDER BY sequence DESC LIMIT 1")
    .get(turnId) as {payload_json:string}|null;
  const message=row?JSON.parse(row.payload_json).message:null;
  return typeof message==='string'&&message?`Blocked by the Astra escalation check: ${message}`:null;
}

/** An exact retry can carry the original request through one service continuation. */
function claudeRetryWithdrawn(inputId:string,sessionId:number):boolean {
  return !!db.query(`WITH RECURSIVE work(id) AS (
    SELECT ?
    UNION
    SELECT input.source_input_id FROM work JOIN session_inputs input ON input.id=work.id
    WHERE input.scope='turn-continuation' AND input.source_input_id IS NOT NULL
  )
  SELECT 1 FROM work JOIN session_communication_requests request
    ON request.target_session_id=? AND request.target_input_id=work.id WHERE request.outcome IS NOT NULL
  UNION ALL
  SELECT 1 FROM session_handoffs WHERE
    (predecessor_session_id=? AND state='accepted') OR (successor_session_id=? AND state='withdrawn')
  LIMIT 1`).get(inputId,sessionId,sessionId,sessionId);
}

function claudeConversationRetry(inputId:string,sessionId:number,turnId:number,dispatchAttempt:number) {
  return db.query(`SELECT json_extract(payload_json,'$.refusedAccount') AS refused_account
    FROM session_owner_events WHERE event_id=? AND session_id=? AND input_id=?
      AND json_extract(payload_json,'$.nextAttempt')=?`)
    .get(`claude-conversation-retry:${turnId}`,sessionId,inputId,dispatchAttempt) as {refused_account:string}|null;
}

export function assertClaudeConversationRetryStillOwned(inputId:string,sessionId:number,turnId:number,dispatchAttempt:number):void {
  if(dispatchAttempt>1&&claudeConversationRetry(inputId,sessionId,turnId,dispatchAttempt)
    &&(turnStopWasRequested(turnId)||claudeRetryWithdrawn(inputId,sessionId))){
    throw new ProviderTurnCancelledError('The exact Claude retry was withdrawn before provider submission.');
  }
}

export async function executeAgentTurn(input: TurnExecutionInput): Promise<TurnExecutionOutcome> {
  const turnStart = Date.now();
  const dispatchAttempt = input.dispatchAttempt
    ?? getRunningTurnDispatchAttempt(input.turnId, input.ownerInstanceId)
    ?? 0;
  const providerBreakerKey = `provider:${input.providerId}:${isWebChat(input.providerId)
    ? 'profile' : currentAccount(input.providerId)?.label ?? 'unavailable'}`;
  const chatGptNeverSentBreakerKey = `${providerBreakerKey}:turn:${input.turnId}`;
  const capacityBreakerKey = `${providerBreakerKey}:capacity:turn:${input.turnId}`;
  const localPrerequisiteBreakerKey = `provider:local-prerequisite:turn:${input.turnId}`;
  const threadBreakerKey = `${providerBreakerKey}:thread:session:${input.session.id}`;
  let attachmentBundle: AttachmentBundle = { dir: null, files: [] };
  let attachmentRoot: string | null = null;
  let deliveryStarted = false;
  let responseDeliveryConfirmed = false;
  let deliveryCompleted = false;
  let statusController: TurnStatusController | null = null;
  let progressController: AgentProgressController | null = null;
  let statusMessageTs = "";
  let artifactDirectory: string | null = null;
  let artifactBatchCreated = false;
  let providerStarted = false;
  let observedToolCount = 0;
  let observedAssistantOutput = false;
  let preserveWorkingReaction = false;
  const useAgentExperience = input.projectionMode === "agent";
  const initialAgentSessionTitle = input.presentation === "native" ? "" : slackAgentSessionTitle(
    getSlackRootRequestText(input.channelId, input.threadTs) ?? input.text,
  );
  const setAgentSessionStatus = async (status: "active" | "processing" | "suspended") => {
    if (input.presentation === "native" || !useAgentExperience || !input.services.setAgentSessionStatus) {
      return { outcome: "delivered", error: null } satisfies AgentSessionStatusProjectionResult;
    }
    try {
      const outcome = await input.services.setAgentSessionStatus({
        client: input.client,
        channel: input.channelId,
        threadTs: input.threadTs,
        status,
        initiatorUserId: input.user,
        initialTitle: initialAgentSessionTitle,
      });
      const normalizedOutcome = outcome || "delivered";
      const projectionError = normalizedOutcome === "permanent_failure"
        ? getSlackAgentSessionStatusProjection(input.channelId, input.threadTs)?.projection_error
          || `Agent session status ${status} projection failed permanently.`
        : null;
      return { outcome: normalizedOutcome, error: projectionError } satisfies AgentSessionStatusProjectionResult;
    } catch (error) {
      log("warn", "agent_session_status_projection_failed", {
        ...errorFields(error),
        channel: input.channelId,
        thread_ts: input.threadTs,
        turn_id: input.turnId,
        status,
      });
      return {
        outcome: "permanent_failure",
        error: error instanceof Error ? error.message : String(error),
      } satisfies AgentSessionStatusProjectionResult;
    }
  };

  const reportTerminalAgentStatusFailure = async (
    result: AgentSessionStatusProjectionResult,
  ): Promise<ProjectionOutcome> => {
    if (input.presentation === "native") return "delivered";
    if (result.outcome !== "permanent_failure" || !result.error) return result.outcome;
    try {
      const noticeOutcome = await input.services.projectTurnStatus({
        client: input.client,
        turnId: input.turnId,
        text: agentSessionStatusProjectionFailureNotice(input.user, input.turnId, result.error),
        user: input.user,
      });
      if (noticeOutcome !== "delivered") {
        log(noticeOutcome === "stopped" ? "warn" : "error", "agent_session_status_failure_notice_incomplete", {
          turn_id: input.turnId,
          channel: input.channelId,
          outcome: noticeOutcome,
        });
      }
      return noticeOutcome;
    } catch (noticeError) {
      log("error", "agent_session_status_failure_notice_failed", {
        ...errorFields(noticeError),
        turn_id: input.turnId,
        channel: input.channelId,
      });
      return "permanent_failure";
    }
  };

  let runningClaudeAccount:string|null=null;
  const attemptStartedAtMs=Date.now();
  let runningClaudeModel:string|null=null;
  let runningCodexAccount:string|null=null;
  let runningCodexRunner:string|null=null;
  // The extra Claude home this turn launched from, so its outcome counts as evidence about that
  // home: a finished turn proves it works, a sign-in refusal withdraws that proof.
  let runningClaudeHome:string|null=null;
  // Whether this turn runs on the Console API credit (claude-api-route.ts); read by the failure handling too.
  let claudeApiRoute=false;
  let claudeLaunchedAtMs:number|null=null;
  try {
    let preparedTurn: PreparedProviderTurn;
    if (input.presentation === "native") {
      if (!input.inputId) throw new Error("Native execution requires its accepted input identity.");
      attachmentRoot = await createTurnAttachmentRoot(input.turnId);
      const replayText = input.prompt;
      setTurnReplayInput(input.turnId, replayText, input.unreplayableAttachmentCount ?? 0);
      const context = listInterruptedInputContext(input.turnId);
      const continuityContext=interruptedInputContext(context);
      preparedTurn = {
        attachmentBundle,
        prompt: input.exactProviderInput?replayText:[continuityContext, replayText].filter(Boolean).join("\n\n"),
        contextTurnIds: context.map((entry) => entry.turn_id),
        continuityNotice: "",
        additionalDirs: [...input.additionalDirs, attachmentRoot],
        systemPrompt: [input.baseSystemPrompt,input.exactProviderInput?continuityContext:null].filter(Boolean).join("\n\n")||undefined,
      };
    } else {
      if (!useAgentExperience && input.turnKind !== "deployment_verification") await addWorkingReaction(input);
      if (useAgentExperience) {
        if (!input.recipientTeamId
          || !input.services.startAgentProgress
          || !input.services.appendAgentProgress
          || !input.services.stopAgentProgress) {
          throw new Error("Agent progress services are incomplete for an Agent-mode turn.");
        }
        const existingProgress = getTurnProgressStream(input.turnId);
        progressController = new AgentProgressController({
          ...(existingProgress?.progress_stream_state === "streaming" && existingProgress.progress_stream_ts
            ? { resume: { streamTs: existingProgress.progress_stream_ts, activityId: existingProgress.progress_activity_id } }
            : {}),
          start: (chunks) => input.services.startAgentProgress!({
            client: input.client,
            turnId: input.turnId,
            channel: input.channelId,
            threadTs: input.threadTs,
            recipientUserId: input.user,
            recipientTeamId: input.recipientTeamId!,
            chunks,
          }),
          append: (streamTs, chunks) => input.services.appendAgentProgress!({
            client: input.client,
            turnId: input.turnId,
            channel: input.channelId,
            streamTs,
            chunks,
          }),
          stop: (streamTs, chunks) => input.services.stopAgentProgress!({
            client: input.client,
            turnId: input.turnId,
            channel: input.channelId,
            streamTs,
            chunks,
          }),
          renew: input.services.renewAgentProgress
            ? () => input.services.renewAgentProgress!({
                client: input.client,
                channel: input.channelId,
                threadTs: input.threadTs,
              })
            : undefined,
          onError: (error, phase) => log("warn", "agent_progress_projection_failed", {
            ...errorFields(error),
            channel: input.channelId,
            turn_id: input.turnId,
            phase,
          }),
        });
        const initialAgentSessionStatus = await setAgentSessionStatus("active");
        if (initialAgentSessionStatus.outcome !== "delivered") {
          throw new Error(initialAgentSessionStatus.error
            || `Initial Agent-session active projection ${initialAgentSessionStatus.outcome}.`);
        }
        statusMessageTs = await progressController.start();
        const processingAgentSessionStatus = await setAgentSessionStatus("processing");
        if (processingAgentSessionStatus.outcome !== "delivered") {
          throw new Error(processingAgentSessionStatus.error
            || `Agent-session processing projection ${processingAgentSessionStatus.outcome}.`);
        }
      } else {
        const initialStatusOutcome = await input.services.projectTurnStatus({
          client: input.client,
          turnId: input.turnId,
          text: formatTurnStatusMessage({
            state: "working",
            elapsedMs: 0,
            lastUpdateAgeMs: 0,
            toolCount: 0,
          }),
          user: input.user,
        });
        if (initialStatusOutcome !== "delivered") {
          throw new Error(`Initial turn status projection ${initialStatusOutcome.replaceAll("_", " ")}.`);
        }
        statusMessageTs = getTurnStatusProjection(input.turnId)?.slack_status_msg_ts || "";
        if (!statusMessageTs) throw new Error("Slack did not return a timestamp for the turn status message.");

        statusController = new TurnStatusController({
          startedAt: turnStart,
          intervalMs: input.statusIntervalMs,
          updateHeartbeat: async ({ text }) => {
            await slackCall(input.client, "chat.update", {
              channel: input.channelId,
              ts: statusMessageTs,
              text,
            }, { channel: input.channelId, user: input.user });
          },
          projectTerminal: ({ text }) => input.services.projectTurnStatus({
            client: input.client,
            turnId: input.turnId,
            text,
            user: input.user,
          }),
          onError: (error, phase) => {
            log("warn", "turn_status_update_failed", {
              ...errorFields(error),
              channel: input.channelId,
              turn_id: input.turnId,
              phase,
            });
          },
        });
        statusController.start();
      }

      const artifactOwnershipToken = randomUUID();
      artifactDirectory = artifactDirectoryForTurn(input.cwd, input.turnId, artifactOwnershipToken);
      createTurnArtifactBatch(input.turnId, artifactOwnershipToken, artifactDirectory);
      artifactBatchCreated = true;
      prepareArtifactDirectory(input.cwd, input.turnId, artifactOwnershipToken);

      const previousThreadTldrs = await hydrateThreadOwnership(input, statusMessageTs);
      attachmentRoot = await createTurnAttachmentRoot(input.turnId);
      preparedTurn = await prepareProviderTurn(input, attachmentRoot, artifactDirectory, previousThreadTldrs);
      attachmentBundle = preparedTurn.attachmentBundle;
    }
    // An adopted run's process is already working, so a Stop requested before it was taken back
    // must be sent to it (onCancellationReady below does), not answered here without it.
    if (!input.adopted && turnStopWasRequested(input.turnId)) {
      input.cancellationController?.register(async () => {});
      throw new ProviderTurnCancelledError();
    }
    const recordProviderStarted = () => {
      if (providerStarted) return;
      providerStarted = true;
      markTurnProviderStarted(input.turnId);
    };
    const commitProvenanceToken = getOrCreateTurnCommitProvenance(input.turnId);
    const previousClaudeAccount=input.providerId==='claude-code'?sessionMetadata(input.session).claudeAccount??null:null;
    const lastClaudeCall=input.providerId==='claude-code'?sessionMetadata(input.session).claudeCacheCall??null:null;
    const warmClaudeCacheAccount=warmClaudeAccount(lastClaudeCall,previousClaudeAccount,
      input.session.agent_session_uuid,Date.now());
    const claudeLaunchModel=input.providerId==='claude-code'
      ?input.model||getClaudePreferredModel(input.session.id,input.turnId)||null:null;
    runningClaudeModel=claudeLaunchModel;
    const remoteClaudeRunner=input.providerId==='claude-code'?input.providerEnvironment?.CONCIERGE_PROVIDER_RUNNER?.trim()||null:null;
    const remoteGoogleRunner=input.providerId==='antigravity'?input.providerEnvironment?.CONCIERGE_PROVIDER_RUNNER?.trim()||null:null;
    // An API-route session spends the Console credit, never a subscription account: no account choice,
    // no allowance reading, no move to another account (claude-api-route.ts).
    claudeApiRoute=input.providerId==='claude-code'&&sessionMetadata(getSessionById(input.session.id)??input.session).claudeRoute==='api-credits';
    // A running sign-in drill takes the same path a real lapse does, from the account choice on.
    const drill=input.providerId==='claude-code'&&!input.adopted&&!claudeApiRoute?signInDrillFor(input.session.id):null;
    if(drill)throw new ProviderDispatchError({failureClass:'parked_access',terminalConfirmed:true,signInRequired:{account:null,drill:drill.id},
      message:'Not logged in: a sign-in drill is treating every Claude account as signed out for this session. No credential was touched.'});
    if(!claudeApiRoute&&remoteClaudeRunner&&!input.adopted&&providerAccountUsage('claude-code')?.sourceRunner!==remoteClaudeRunner){
      throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,
        accountReadingWait:true,
        message:`Claude was placed on runner ${remoteClaudeRunner}, but the owner's saved Claude allowance reading is not from that runner. This unsent turn will retry after the owner reads that runner's allowance.`});
    }
    const adoptedClaudeAccount=input.boundAccount?.account??previousClaudeAccount;
    const conversationRetry=input.presentation==='native'&&input.providerId==='claude-code'&&!input.adopted&&!input.boundAccount&&dispatchAttempt>1
      ?claudeConversationRetry(input.inputId,input.session.id,input.turnId,dispatchAttempt)
      :null;
    const alternative=conversationRetry
      ?claudeDispatchWithRoomBesides(conversationRetry.refused_account,claudeLaunchModel,remoteClaudeRunner):null;
    if(conversationRetry&&!alternative)throw new ProviderDispatchError({
      message:CLAUDE_CONVERSATION_REFUSAL,failureClass:'parked_terminal',terminalConfirmed:true,threadScoped:true,
    });
    let claudeChoice=alternative??(input.providerId==='claude-code'
      ?input.adopted?(adoptedClaudeAccount?{account:adoptedClaudeAccount,home:input.boundAccount?.home??null,because:'spending-this-window' as const,expected:adoptedClaudeAccount,
          selectionRevision:sessionMetadata(input.session).claudeSelectionRevision??0}:null)
      :input.boundAccount?{...input.boundAccount,because:'spending-this-window' as const,expected:input.boundAccount.account,selectionRevision:sessionMetadata(input.session).claudeSelectionRevision??0}
        :claudeApiRoute?null:(()=>{
          try{return chooseClaudeDispatch(previousClaudeAccount,sessionMetadata(input.session).claudeSelectionRevision??0,input.turnId,claudeLaunchModel,warmClaudeCacheAccount,remoteClaudeRunner,undefined,
            input.openingAccount===null);}
          catch(error){
            // Every subscription account is out of room: a new conversation spends the API credit instead of waiting.
            if(error instanceof ProviderDispatchError&&error.message==='Every available Claude account is out of room.'
              &&chooseApiOverflow(input,claudeLaunchModel,error.message)){claudeApiRoute=true;return null;}
            throw error;
          }
        })()
      :null);
    if(remoteClaudeRunner&&!input.adopted&&!claudeApiRoute){
      if(!claudeChoice)throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,
        message:`No cached Claude account choice is available for runner ${remoteClaudeRunner}; the turn remains held until owner account readings are available.`});
      // Validate the chosen account's home on this runner. If the home can't resolve
      // (e.g. a stale per-account credential file lost its refresh token), migrate the
      // turn to another working account — EXCEPT when the turn is bound to a specific
      // account (banked work, adopted work). Migrating a banked turn would spend the
      // wrong allowance window; hold instead and let the sign-in be restored.
      const triedAccounts: string[] = [];
      const boundLabel = input.boundAccount?.account ?? null;
      for (let attempt = 0; attempt < 5; attempt++) {
        let validation:{available:boolean;resolution:string}|null=null;
        try{validation=await runnerMachineCall(remoteClaudeRunner,'accounts.validate',
          {provider:'claude-code',account:claudeChoice.account});}
        catch(error){throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,
          message:`Runner ${remoteClaudeRunner} could not validate Claude account ${claudeChoice.account}: ${error instanceof Error?error.message:String(error)}`});}
        if (validation?.available) break;
        const refused = claudeChoice.account;
        triedAccounts.push(refused);
        if (claudeChoice.home) markClaudeHomeRefused(claudeChoice.home, true);
        // Bound-turn exception (Sol review finding 4): a banked turn stays on its account
        // or waits. Migration would spend the wrong allowance window — the opposite of the
        // thing banking was for.
        if (boundLabel && refused === boundLabel) {
          throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,
            ...(validation?.resolution==='missing'?{signInRequired:{account:refused}}:{}),
            message:`Runner ${remoteClaudeRunner} cannot resolve required Claude account ${refused} (${validation?.resolution??'unknown'}); the turn is held until its sign-in is restored.`});
        }
        // Finding 2: pass the full excluded set to the helper, not just the most-recent
        // refusal. Without this the helper could cycle A→B→A→B and leave the loop on an
        // unvalidated choice after 4 iterations. The excluded set also includes the bound
        // account (if any), so a bound-but-broken account doesn't get reselected.
        const excludedForRepick = boundLabel ? [...triedAccounts, boundLabel] : triedAccounts;
        const alt = claudeDispatchWithRoomBesides(excludedForRepick, claudeLaunchModel, remoteClaudeRunner);
        if (!alt || triedAccounts.includes(alt.account)) {
          throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,
            ...(validation?.resolution==='missing'?{signInRequired:{account:refused}}:{}),
            message:`Runner ${remoteClaudeRunner} cannot resolve Claude account ${refused} (${validation?.resolution??'unknown'}) and no other signed-in Claude account with room is available; the turn remains held until a sign-in is restored. Tried: ${triedAccounts.join(', ')}.`});
        }
        claudeChoice = alt;
      }
      // If we exited the loop without a `break`, the last iteration's claudeChoice was
      // never confirmed available. Refuse rather than launch into an unvalidated account.
      if (triedAccounts.length === 5) throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,
        message:`Runner ${remoteClaudeRunner} exhausted 5 distinct Claude accounts without finding a resolvable home; the turn is held until a sign-in is restored. Tried: ${triedAccounts.join(', ')}.`});
    }
    runningClaudeAccount=input.providerId==='claude-code'
      ?claudeApiRoute?API_CREDITS_ACCOUNT:(remoteClaudeRunner?claudeChoice?.account??null
        :claudeChoice?.account??currentAccount('claude-code')?.label??null):null;
    if(remoteClaudeRunner&&!input.adopted&&!runningClaudeAccount)throw new Error(`Runner ${remoteClaudeRunner} could not identify a signed-in Claude account.`);
    const savedGoogleAccount=sessionMetadata(input.session).providerAccount;
    let remoteGoogleIdentity:{id:string;label:string}|null=null;
    if(remoteGoogleRunner&&!input.adopted){
      try{remoteGoogleIdentity=await runnerMachineCall<{id:string;label:string}|null>(remoteGoogleRunner,'accounts.identity',{provider:'antigravity'},45_000);}
      catch(error){
        throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,accountReadingWait:true,
          message:`Runner ${remoteGoogleRunner} could not read its Google account before this turn started: ${error instanceof Error?error.message:String(error)}`});
      }
      if(!remoteGoogleIdentity){
        throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,accountReadingWait:true,
          message:`Runner ${remoteGoogleRunner} has not identified its Google account; this unsent turn waits for a fresh account reading.`});
      }
    }
    if(remoteGoogleRunner&&!input.adopted&&savedGoogleAccount&&remoteGoogleIdentity?.label!==savedGoogleAccount)
      throw new Error(`Runner ${remoteGoogleRunner} is signed in to a different Google account than this conversation; refusing to resume it under another identity.`);
    const runningGoogleAccount=input.providerId==='antigravity'
      ?savedGoogleAccount??remoteGoogleIdentity?.label??null:null;
    if(remoteGoogleRunner&&!input.adopted&&!runningGoogleAccount)throw new Error(`Runner ${remoteGoogleRunner} could not identify a signed-in Google account.`);
    if(input.providerId==='codex'){
      const metadata=sessionMetadata(input.session);
      const runner=metadata.providerAccount!==undefined
        ?metadata.providerRunner??null:codexRelayRunner();
      let identity:{label:string}|null=metadata.providerAccount!==undefined
        ?{label:metadata.providerAccount}
        :input.adopted&&metadata.codexAccount
        ?{label:metadata.codexAccount}
        :runner?null:currentAccount('codex');
      if(!input.adopted&&!metadata.outside&&input.openingAccount!==undefined){
        try {
          const answer=await sharedCodexAppServerClient().request('account/read',{refreshToken:false},{requestTimeoutMs:20_000});
          const label=answer?.account?.email;
          if(typeof label!=='string'||!label)throw new Error('The App Server returned no subscription identity.');
          identity={label};
        } catch {
          throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,accountReadingWait:true,
            message:'The running Codex App Server could not confirm its account before dispatch.'});
        }
      } else if(runner&&metadata.providerAccount===undefined&&!input.adopted){
        try {
          identity=await runnerMachineCall<{id:string;label:string}|null>(runner,'accounts.identity',{provider:'codex'});
        } catch(error) {
          throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,accountReadingWait:true,
            message:`Runner ${runner} could not read its Codex account before this turn started: ${error instanceof Error?error.message:String(error)}`});
        }
      }
      const requiredOpeningAccount=typeof input.openingAccount==='string'
        ?input.openingAccount:input.openingAccount===null?input.boundAccount?.account:undefined;
      if(!input.adopted&&requiredOpeningAccount&&identity?.label!==requiredOpeningAccount)
        throw new ProviderDispatchError({failureClass:'retryable',terminalConfirmed:false,
          message:`Codex did not confirm the required account ${requiredOpeningAccount} before dispatch.`});
      runningCodexAccount=identity?.label??null;
      runningCodexRunner=runner;
    }
    const remoteProviderRunner=remoteClaudeRunner;
    runningClaudeHome=remoteProviderRunner||claudeApiRoute?null:claudeChoice?.home??null;
    // The key is read on the machine that launches Claude: here, or on the runner from the route marker.
    const apiRouteEnvironment:Record<string,string>=!claudeApiRoute?{}
      :remoteProviderRunner?{CONCIERGE_PROVIDER_ID:'claude-code',CONCIERGE_CLAUDE_ROUTE:API_CREDITS_ACCOUNT}:apiCreditsEnvironment();
    const actualClaudeBrief=input.presentation==='native'&&!input.adopted&&runningClaudeAccount&&!claudeApiRoute
      ?budgetBriefWithProviderRoom('claude-code',Date.now(),runningClaudeAccount):null;
    // An adopted run keeps the identity recorded when its provider started; this release's
    // rebuilt instructions were never sent to it.
    if(input.presentation==='native'&&!input.adopted&&(input.providerId==='claude-code'||input.providerId==='codex')){
      try{
        recordSessionEvent({eventId:`prompt-cache-identity:${input.turnId}:${dispatchAttempt}`,
          sessionId:input.session.id,turnId:input.turnId,kind:'prompt_cache_identity',
          payload:{systemInstructionsSha256:createHash('sha256').update(preparedTurn.systemPrompt??'').digest('hex'),
            effort:input.reasoningEffort??null}});
      }catch(error){log('warn','prompt_cache_identity_record_failed',{turn_id:input.turnId,...errorFields(error)});}
    }
    if (input.beforeProviderAdmission) {
      const prerequisite = input.beforeProviderAdmission();
      if (prerequisite) await prerequisite;
    }
    if(conversationRetry&&input.presentation==='native')
      assertClaudeConversationRetryStillOwned(input.inputId,input.session.id,input.turnId,dispatchAttempt);
    if (!input.beforeProviderAdmission&&!markTurnProviderAdmissionIntended(input.turnId,input.ownerInstanceId,dispatchAttempt)) {
      throw new Error("Provider admission intent could not be persisted for the current turn attempt.");
    }
    const providerPrompt=[preparedTurn.prompt,actualClaudeBrief].filter(Boolean).join('\n\n');
    // History attribution compares the provider's exact user bytes with this retained replay.
    if(actualClaudeBrief&&input.presentation==='native')
      setTurnReplayInput(input.turnId,providerPrompt,input.unreplayableAttachmentCount??0);
    // An adopted run's account was recorded when it started.
    let accountRecorded=!!input.adopted;
    const dispatchModel=input.presentation==='native'&&input.providerId==='codex'&&!input.adopted
      ?dispatchModelForTurn({sessionId:input.session.id,turnId:input.turnId,inputId:input.inputId,model:input.model,
        providerSessionId:input.session.agent_session_uuid??'',dispatchAttempt})
      :input.model;
    // An adopted run was launched earlier, under whatever sign-in its home held then.
    if(!input.adopted)claudeLaunchedAtMs=Date.now();
    const result = await input.provider.run({
      // Claude Code snapshots system instructions on the first turn. Put the changing
      // allowance reading in this turn's message so each resumed run receives it.
      prompt: providerPrompt,
      interactionPolicy: input.interactionPolicy,
      cwd: input.cwd,
      additionalDirs: preparedTurn.additionalDirs,
      sessionUUID: input.session.agent_session_uuid || (isWebChat(input.session.provider_id) ? sessionMetadata(input.session).nativeBinding?.sessionId : null) || null,
      systemPrompt: preparedTurn.systemPrompt,
      model: input.providerId === "claude-code" ? claudeLaunchModel??undefined : dispatchModel,
      ...(dispatchModel!==input.model?{turnModelOverride:dispatchModel}:{}),
      onPreferredModel: (model) => recordTurnPreferredModel(input.turnId, input.ownerInstanceId, model),
      reasoning_effort: input.reasoningEffort,
      clientUserMessageId: nativeInputClientMessageId(input.turnId,dispatchAttempt),
      environment: {
        AGENT_BROWSER_IDLE_TIMEOUT_MS: String(AGENT_BROWSER_IDLE_MS),
        ...input.providerEnvironment,
        ...(runningClaudeHome?{CLAUDE_CONFIG_DIR:runningClaudeHome}:{}),
        ...(remoteProviderRunner&&runningClaudeAccount&&!claudeApiRoute?{CONCIERGE_PROVIDER_ID:'claude-code',CONCIERGE_PROVIDER_ACCOUNT:runningClaudeAccount}:{}),
        ...apiRouteEnvironment,
        ...(remoteGoogleRunner?{CONCIERGE_PROVIDER_ID:'antigravity',...(runningGoogleAccount?{CONCIERGE_PROVIDER_ACCOUNT:runningGoogleAccount}:{})}:{}),
        // Only an older private execution being adopted needs its original Codex home.
        ...(input.providerId==='codex'&&input.adopted&&input.boundAccount?{CODEX_HOME:input.boundAccount.home??join(homedir(),'.codex')}:{}),
        CONCIERGE_TURN_ID: String(input.turnId),
        CONCIERGE_SESSION_ID: String(input.session.id),
        CONCIERGE_TURN_KIND: input.turnKind || "slack_user",
        CONCIERGE_OWNER_INSTANCE_ID: input.ownerInstanceId,
        ...(input.presentation === "native" ? {
          CONCIERGE_ACCEPTED_INPUT_ID: input.inputId,
        } : {
          CONCIERGE_SLACK_CHANNEL_ID: input.channelId,
          CONCIERGE_SLACK_THREAD_TS: input.threadTs,
        }),
        CONCIERGE_COMMIT_PROVENANCE: commitProvenanceToken,
        ...agentRunEnvironment({turnId:input.turnId,sessionId:input.session.id}),
      },
      ...(claudeApiRoute?{accountLabel:API_CREDITS_ACCOUNT}:input.boundAccount?{accountLabel:input.boundAccount.account}:claudeChoice?{accountLabel:claudeChoice.account}:{}),
      // Each result's cumulative cost becomes the route's spend ledger (claude-api-route.ts).
      ...(claudeApiRoute?{onCost:(cost:{totalUsd:number;sessionUuid:string|null;tokens:number|null;firstInProcess:boolean})=>{
        try{recordApiCreditSpend(db,{sessionId:input.session.id,turnId:input.turnId,conversationUuid:cost.sessionUuid,totalUsd:cost.totalUsd,
          tokens:cost.tokens,firstInProcess:cost.firstInProcess});}
        catch(error){log('warn','claude_api_credit_spend_record_failed',{turn_id:input.turnId,...errorFields(error)});}
      }}:{}),
      onProviderThreadStarted: (providerThreadId) => recordProviderSession(input, providerThreadId),
      onProviderTurnStarted: (providerTurnId) => {
        recordTurnProviderTurnId(input.turnId, providerTurnId);
        recordSessionEvent({eventId:`provider-turn-attempt:${input.turnId}:${dispatchAttempt}`,
          sessionId:input.session.id,inputId:input.inputId,turnId:input.turnId,kind:'provider_turn_attempt',
          payload:{provider:input.providerId,providerTurnId,dispatchAttempt}});
      },
      onResumeUnanswered: (wait) => noticeCodexResumeWait(db, { sessionId: input.session.id, turnId: input.turnId }, wait),
      onInputAcknowledged: () => acknowledgeTurnProviderInput(
        input.turnId, input.ownerInstanceId, dispatchAttempt, preparedTurn.contextTurnIds,
      ),
      onProviderMessage: (message) => {
        // The provider's own notice (Claude's usage-limit row) is not the agent working on the input.
        if(message.role==='assistant' && !message.providerNotice && message.content.trim())observedAssistantOutput=true;
        try { projectSessionProviderMessage(input.turnId,message); }
        catch(error){log("error","session_message_projection_failed",{turn_id:input.turnId,...errorFields(error)});}
      },
      onClaudeCall: (call) => {
        if(!runningClaudeAccount)return;
        try {updateSessionMetadata(input.session.id,{claudeCacheCall:{...call,account:runningClaudeAccount}});}
        catch(error){log('warn','claude_cache_call_record_failed',{turn_id:input.turnId,...errorFields(error)});}
      },
      onProgress: (event) => {
        if (event.type === 'mac_surface_activity' && input.presentation === 'native'
          && (process.platform === 'darwin' || event.activity.remoteMac)) {
          try {
            recordSessionEvent({eventId:`mac-surface:${input.turnId}:${event.activity.key}`,sessionId:input.session.id,
              inputId:input.inputId,turnId:input.turnId,kind:'mac_surface_activity',
              payload:{action:event.activity.action,key:event.activity.key}});
          } catch (error) {log('warn','mac_surface_activity_record_failed',{turn_id:input.turnId,...errorFields(error)});}
        }
        if(event.type==='tool_started')input.cancellationController?.toolStarted(event.itemId??event.toolName??'tool');
        if(event.type==='tool_finished')input.cancellationController?.toolFinished(event.itemId??event.toolName??'tool');
        if(event.type==='started'&&runningClaudeAccount&&!accountRecorded){
          accountRecorded=true;
          try {
            // Which account this turn runs on is recorded for diagnosis and shown to nobody:
            // the rule choosing an account with room is the rule doing its job, not an event in
            // his day (Tejas, 2026-09-29: "I don't fucking care what the fuck you're running
            // in"). The stored sentence is cleared here too, so any left from when this did
            // speak disappears the next time its conversation runs.
            updateSessionMetadata(input.session.id,{claudeAccount:runningClaudeAccount,
              claudeSelectionRevision:claudeChoice?.selectionRevision??0,
              claudeAccountNotice:null});
            if(input.session.agent_session_uuid===null&&sessionMetadata(input.session).providerAccount===undefined){
              const providerRunner=input.providerEnvironment?.CONCIERGE_PROVIDER_RUNNER?.trim()||null;
              updateSessionMetadata(input.session.id,{providerAccount:runningClaudeAccount,providerRunner});
            }
            recordSessionEvent({eventId:`claude-account:${input.turnId}:${dispatchAttempt}`,sessionId:input.session.id,inputId:input.inputId,turnId:input.turnId,
              kind:'account',payload:{account:runningClaudeAccount,
                ...(claudeChoice?{because:claudeChoice.because,expected:claudeChoice.expected}:{})}});
          } catch(error){log('warn','claude_account_record_failed',{turn_id:input.turnId,...errorFields(error)});}
        }
        if(event.type==='started'&&input.providerId==='codex'&&runningCodexAccount&&!accountRecorded){
          accountRecorded=true;
          try{
            // Codex runs every turn on one shared login that moves between accounts, so each turn records
            // the account it ran on; the session's account is its latest turn's. Until 2026-12-23 only a
            // new conversation's first turn was recorded and Codex sessions showed no account at all.
            const birth=input.session.agent_session_uuid===null&&sessionMetadata(input.session).providerAccount===undefined;
            const changed=sessionMetadata(input.session).codexAccount!==runningCodexAccount;
            if(changed||birth)updateSessionMetadata(input.session.id,{codexAccount:runningCodexAccount,
              ...(birth?{providerAccount:runningCodexAccount,providerRunner:runningCodexRunner}:{})});
            recordSessionEvent({eventId:`provider-account:${input.turnId}:${dispatchAttempt}`,sessionId:input.session.id,inputId:input.inputId,turnId:input.turnId,
              kind:'account',payload:{provider:'codex',account:runningCodexAccount,runner:runningCodexRunner}});
          }catch(error){log('warn','provider_account_record_failed',{turn_id:input.turnId,...errorFields(error)});}
        }
        if(event.type==='started'&&input.providerId==='antigravity'&&runningGoogleAccount
          &&input.session.agent_session_uuid===null&&sessionMetadata(input.session).providerAccount===undefined){
          try{
            updateSessionMetadata(input.session.id,{providerAccount:runningGoogleAccount,
              providerRunner:remoteGoogleRunner??null});
            recordSessionEvent({eventId:`provider-account:${input.turnId}:${dispatchAttempt}`,sessionId:input.session.id,inputId:input.inputId,turnId:input.turnId,
              kind:'account',payload:{provider:'antigravity',account:runningGoogleAccount,runner:remoteGoogleRunner}});
          }catch(error){log('warn','provider_account_record_failed',{turn_id:input.turnId,...errorFields(error)});}
        }
        statusController?.recordProgress(event);
        progressController?.recordProgress(event);
        if (event.type === "started") recordProviderStarted();
        if (event.type === "tool_use") observedToolCount += 1;
        if (input.presentation === "native") {
          try { input.services.onProgress?.(event); }
          catch (error) {
            log("warn", "native_progress_observer_failed", { turn_id: input.turnId, ...errorFields(error) });
          }
        }
      },
      onSteeringReady: (sender) => input.steeringController.registerSender(sender, attachmentRoot!),
      onCancellationReady: (cancel) => {
        input.cancellationController?.register(cancel);
        if (turnStopWasRequested(input.turnId)) {
          const paused=db.query(`SELECT 1 FROM global_pause_targets target JOIN global_pause pause ON pause.generation=target.generation
            WHERE pause.singleton=1 AND pause.paused=1 AND target.turn_id=?`).get(input.turnId);
          if(paused)void input.cancellationController?.requestAtSafePoint();
          else void input.cancellationController?.request();
        }
      },
      onProviderTerminal: () => {
        if(input.providerId==='codex')recordCustodyNativeTerminal(input.turnId,input.ownerInstanceId,dispatchAttempt);
        try { flushPendingProviderProgressEvents(); }
        catch(error){log('error','session_progress_terminal_flush_failed',{turn_id:input.turnId,...errorFields(error)});}
        input.closeSteering(new Error("The provider turn completed."));
      },
      onBackgroundWait: (wait) => recordTurnBackgroundWait(input.turnId, wait),
      onBackgroundReportMissing: (task) => noticeMissingBackgroundReport(input.turnId, task),
      onBackgroundReleaseReady: (release) => registerBackgroundRelease(input.turnId, release),
      onProviderRetry: (retry) => {
        recordTurnProviderRetry(input.turnId, retry);
        // A minute of the provider's own retries is an outage worth telling him about.
        if (retry && Date.now() - retry.since >= OUTAGE_CONFIRM_MS)
          void offerOutageChoices({ turnId: input.turnId, status: retry.status }, recordSessionEvent);
      },
      onRetryRestartReady: (restart) => registerTurnRetryRestart(input.turnId, restart),
    }).catch(error=>{throw claudeApiRoute?apiRouteFailure(error):error;});
    input.closeSteering();
    try { flushPendingProviderProgressEvents(); }
    catch(error){log('error','session_progress_terminal_flush_failed',{turn_id:input.turnId,...errorFields(error)});}
    recordProviderStarted();
    // Pickup can precede a model refusal. A successful provider result proves this exact
    // held input left its allowance wait.
    if(input.providerId==='claude-code'||input.providerId==='codex'||input.providerId==='antigravity'){
      resolveUsageHoldNoticesForSettledTurn(input.providerId,input.turnId);
      // Only a run this attempt authenticated proves sign-in; an API-credit key is not a sign-in.
      if(!input.adopted&&!claudeApiRoute)settleSignInSuccess({provider:input.providerId,turnId:input.turnId,sessionId:input.session.id,
        account:input.providerId==='claude-code'?runningClaudeAccount:null,attemptStartedAtMs});
    }
    markClaudeHomeVerified(runningClaudeHome);
    recordTurnProviderTurnId(input.turnId, result.providerTurnId);
    recordProviderSession(input, result.sessionUUID, claudeApiRoute);
    clearRetryBreaker(providerBreakerKey);
    clearRetryBreaker(capacityBreakerKey);
    clearRetryBreaker(localPrerequisiteBreakerKey);
    clearRetryBreaker(threadBreakerKey);
    const completedModel=input.model??sessionMetadata(input.session).model;
    if(completedModel)clearModelCapacityRefusal(input.providerId,completedModel);
    if (isWebChat(input.providerId)) clearRetryBreaker(chatGptNeverSentBreakerKey);

    if (artifactDirectory) {
      const artifacts = findTurnArtifacts(artifactDirectory);
      registerTurnArtifactIntents(input.turnId, artifacts);
      log("info", "artifact_intents_registered", {
        turn_id: input.turnId,
        artifact_directory: artifactDirectory,
        artifact_count: artifacts.length,
        artifact_names: artifacts.map((artifact) => artifact.filename),
      });
      if (artifacts.length === 0) removeArtifactStagingTree(artifactDirectory);
    }

    const rawAgentText = input.presentation === "native" ? result.text : result.text || "(no output)";
    const replyText = input.presentation === "native" ? rawAgentText
      : [ensureTldr(rawAgentText), preparedTurn.continuityNotice].filter(Boolean).join("\n\n");
    const responseTldr = extractTldr(replyText) || "No output.";
    const rootRequestText = input.presentation === "native" ? null : getSlackRootRequestText(input.channelId, input.threadTs);
    const rootSummaryText = input.presentation === "native" ? null
      : getComparisonRequestForRoot(input.channelId, input.threadTs)
        ? conciergeComparisonRootSummary(rawAgentText)
        : rootRequestText ? conciergeRootSummary(rawAgentText, rootRequestText) : null;
    const outboundText = input.presentation === "native" ? JSON.stringify({ version: 1, result } satisfies NativeTurnDeliveryEnvelope)
      : `${replyText}\n\n_model: ${result.model || "unknown"} - cwd: ${input.cwd}_`;
    const deliveryClaimed = markTurnDelivering(
      input.turnId,
      rawAgentText,
      outboundText,
      input.presentation === "native" ? 0 : splitSlackText(outboundText).length,
      input.presentation === "native" ? null : responseTldr,
      result.durationMs,
    );
    if (!deliveryClaimed) {
      if ((input.presentation === "native" || useAgentExperience) && turnStopWasRequested(input.turnId)) {
        throw new ProviderTurnCancelledError();
      }
      throw new Error("Completed provider output could not claim durable response delivery.");
    }
    deliveryStarted = true;
    await progressController?.finish("complete", result.durationMs);

    if (input.presentation === "native") {
      const deliveryOutcome = await input.services.deliverResult({
        ...result, text: rawAgentText, turnId: input.turnId, sessionId: input.session.id, inputId: input.inputId,
      });
      if (deliveryOutcome === "stopped") {
        relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
        return { status: "delivery_stopped", turnId: input.turnId };
      }
      if (deliveryOutcome === "permanent_failure") {
        if (!parkTurnDelivery(input.turnId, input.ownerInstanceId, "Native result delivery was permanently parked.")) {
          throw new Error("Native result delivery failure could not be durably parked.");
        }
        return { status: "delivery_parked", turnId: input.turnId };
      }
      responseDeliveryConfirmed = true;
      markTurnResponseDelivered(input.turnId);
      if (!finishDeliveredTurn(input.turnId)) throw new Error("Delivered turn could not release its session lock.");
      deliveryCompleted = true;
      const backgroundRelease = takeBackgroundReleaseDetail(input.turnId);
      if (backgroundRelease) queueTurnContinuation(input.turnId, { kind: "boundary", detail: backgroundRelease });
      return { status: "delivered", turnId: input.turnId };
    }

    const deliveryOutcome = await input.services.deliverOutcome({
      turnId: input.turnId,
      client: input.client,
      channel: input.channelId,
      threadTs: input.threadTs,
      text: outboundText,
      user: input.user,
    });
    if (deliveryOutcome === "stopped") {
      relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
      log("info", "turn_delivery_relinquished", {
        turn_id: input.turnId,
        instance_id: input.ownerInstanceId,
      });
      return { status: "delivery_stopped", turnId: input.turnId };
    }
    if (deliveryOutcome === "permanent_failure") {
      abandonTurnArtifactBatch(input.turnId, "Response delivery was permanently parked before artifact delivery.");
      cleanExpiredArtifactStaging();
      removeArtifactStagingTreeAfterAbandon(input.turnId, artifactDirectory);
      const parkedStatusDetail = "Status: error - response delivery was permanently parked";
      const parkedStatusText = formatTurnStatusMessage({
        state: "error",
        detail: parkedStatusDetail,
      });
      if (!parkTurnDelivery(input.turnId, input.ownerInstanceId, parkedStatusText)) {
        throw new Error("Permanent response delivery failure could not be durably parked.");
      }
      log("error", "turn_delivery_parked", {
        turn_id: input.turnId,
        instance_id: input.ownerInstanceId,
      });
      const agentSessionStatus = await setAgentSessionStatus("suspended");
      const actionText = agentSessionStatus.error
        ? appendAgentSessionStatusProjectionFailure(
            actionRequiredText(input.user, input.turnId, parkedStatusDetail),
            input.user,
            input.turnId,
            agentSessionStatus.error,
          )
        : actionRequiredText(input.user, input.turnId, parkedStatusDetail);
      let terminalOutcome: "delivered" | "stopped" | "permanent_failure" = "delivered";
      try {
        terminalOutcome = statusController
          ? await statusController.fail(parkedStatusDetail)
          : await input.services.projectTurnStatus({
              client: input.client,
              turnId: input.turnId,
              text: actionText,
              user: input.user,
            });
      } catch (projectionError) {
        parkTurnStatusProjectionAfterFailure(
          input.turnId,
          parkedStatusText,
          `Permanent-delivery status projection failed: ${String(projectionError)}`,
        );
        terminalOutcome = "permanent_failure";
        log("error", "parked_delivery_status_projection_failed", {
          ...errorFields(projectionError),
          turn_id: input.turnId,
          channel: input.channelId,
        });
      }
      if (terminalOutcome !== "delivered") {
        log(terminalOutcome === "stopped" ? "warn" : "error", "parked_delivery_status_projection_incomplete", {
          turn_id: input.turnId,
          channel: input.channelId,
          outcome: terminalOutcome,
        });
      }
      return { status: "delivery_parked", turnId: input.turnId };
    }

    responseDeliveryConfirmed = true;
    await statusController?.stop();
    const completedThreadStatus = markTurnResponseDelivered(input.turnId);
    const completionStatusText = formatTurnStatusMessage({
      state: "done",
      elapsedMs: Date.now() - turnStart,
      toolCount: result.toolsUsed.length,
      provider: input.providerLabel,
      tldr: responseTldr,
    });
    let terminalOutcome: "delivered" | "stopped" | "permanent_failure" = "delivered";
    if (statusController) {
      try {
        terminalOutcome = await statusController.complete({
          elapsedMs: Date.now() - turnStart,
          toolCount: result.toolsUsed.length,
          provider: input.providerLabel,
          tldr: responseTldr,
        });
      } catch (projectionError) {
        parkTurnStatusProjectionAfterFailure(
          input.turnId,
          completionStatusText,
          `Terminal turn status projection failed after response delivery: ${String(projectionError)}`,
        );
        terminalOutcome = "permanent_failure";
        log("error", "turn_status_projection_failed_after_response_delivery", {
          ...errorFields(projectionError),
          turn_id: input.turnId,
          channel: input.channelId,
        });
      }
    }
    if (terminalOutcome === "stopped") {
      relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
      return { status: "delivery_stopped", turnId: input.turnId };
    }
    if (terminalOutcome === "permanent_failure") {
      log("error", "turn_status_projection_parked", {
        turn_id: input.turnId,
        channel: input.channelId,
      });
    }
    const summaryStatusText = formatTurnStatusMessage({
      state: "done",
      elapsedMs: Date.now() - turnStart,
      toolCount: result.toolsUsed.length,
      provider: input.providerLabel,
      tldr: completedThreadStatus?.thread_tldr || responseTldr,
    });
    let summaryOutcome: ProjectionOutcome;
    let caughtSummaryProjectionError: string | null = null;
    try {
      summaryOutcome = useAgentExperience
        ? input.services.projectRootSummary && rootSummaryText
          ? await input.services.projectRootSummary({
              client: input.client,
              channel: input.channelId,
              threadTs: input.threadTs,
              turnId: input.turnId,
              text: rootSummaryText,
            })
          : "delivered"
        : await input.services.projectThreadSummary({
            client: input.client,
            channel: input.channelId,
            threadTs: input.threadTs,
            turnId: input.turnId,
            text: summaryStatusText,
            user: input.user,
          });
    } catch (projectionError) {
      caughtSummaryProjectionError = projectionError instanceof Error
        ? projectionError.message
        : String(projectionError);
      if (!useAgentExperience) {
        parkSlackThreadStatusProjectionAfterFailure({
          channel: input.channelId,
          threadTs: input.threadTs,
          turnId: input.turnId,
          text: summaryStatusText,
          error: `Cumulative thread status projection failed after response delivery: ${String(projectionError)}`,
        });
      }
      summaryOutcome = "permanent_failure";
      log("error", "thread_status_projection_failed_after_response_delivery", {
        ...errorFields(projectionError),
        turn_id: input.turnId,
        channel: input.channelId,
        thread_ts: input.threadTs,
      });
    }
    if (summaryOutcome === "stopped") {
      relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
      log("info", "turn_status_projection_relinquished", {
        turn_id: input.turnId,
        instance_id: input.ownerInstanceId,
      });
      return { status: "delivery_stopped", turnId: input.turnId };
    }
    if (summaryOutcome === "permanent_failure") {
      log("error", "completion_status_projection_parked", {
        turn_id: input.turnId,
        channel: input.channelId,
      });
    }
    const rootSummaryError = useAgentExperience && summaryOutcome === "permanent_failure"
      ? getSlackRootSummaryProjection(input.channelId, input.threadTs)?.projection_error
        || caughtSummaryProjectionError
        || "Root-summary projection failed permanently."
      : null;
    const agentSessionStatus = await setAgentSessionStatus("active");
    if (agentSessionStatus.outcome === "stopped") {
      relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
      log("info", "agent_session_status_projection_relinquished", {
        turn_id: input.turnId,
        instance_id: input.ownerInstanceId,
      });
      return { status: "delivery_stopped", turnId: input.turnId };
    }
    const failureNotice = useAgentExperience
      ? terminalProjectionFailureNotice(input.user, input.turnId, {
          rootSummaryError,
          agentSessionStatusError: agentSessionStatus.error,
        })
      : null;
    if (failureNotice) {
      try {
        const noticeOutcome = await input.services.projectTurnStatus({
          client: input.client,
          turnId: input.turnId,
          text: failureNotice,
          user: input.user,
        });
        if (noticeOutcome === "stopped") {
          relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
          return { status: "delivery_stopped", turnId: input.turnId };
        }
        if (noticeOutcome !== "delivered") {
          log("error", "terminal_projection_failure_notice_incomplete", {
            turn_id: input.turnId,
            channel: input.channelId,
            outcome: noticeOutcome,
          });
        }
      } catch (noticeError) {
        log("error", "terminal_projection_failure_notice_failed", {
          ...errorFields(noticeError),
          turn_id: input.turnId,
          channel: input.channelId,
        });
      }
    }
    if (!finishDeliveredTurn(input.turnId)) {
      throw new Error("Delivered turn could not release its session lock.");
    }
    deliveryCompleted = true;
    log("info", "session_turn_lock_released", {
      session_id: input.session.id,
      channel: input.channelId,
      thread_ts: input.threadTs,
      slack_user_msg_ts: input.userMsgTs,
      provider: input.providerId,
      model: input.model || null,
      reasoning_effort: input.reasoningEffort || null,
      status: "idle",
    });
    await settleTurnArtifacts(input);
    return { status: "delivered", turnId: input.turnId };
  } catch (error) {
    input.closeSteering(error instanceof Error ? error : new Error(String(error)));
    try { flushPendingProviderProgressEvents(); }
    catch(flushError){log('error','session_progress_terminal_flush_failed',{turn_id:input.turnId,...errorFields(flushError)});}
    if (deliveryCompleted) {
      log("error", "post_delivery_followup_failed", {
        ...errorFields(error),
        turn_id: input.turnId,
        channel: input.channelId,
      });
      return { status: "delivered", turnId: input.turnId };
    }
    if (responseDeliveryConfirmed) {
      await statusController?.stop();
      relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
      log("error", "post_response_completion_deferred", {
        ...errorFields(error),
        turn_id: input.turnId,
        channel: input.channelId,
      });
      return { status: "delivery_stopped", turnId: input.turnId };
    }
    if (error instanceof ProviderTurnCancelledError && !deliveryStarted) {
      // A banked run cancelled before the provider was ever asked did no work and left no
      // effects, so it returns to waiting rather than being destroyed. Losing it here meant a
      // deployment drain landing in a run's first seconds threw the work away and then told
      // him to inspect a provider run that never started.
      if (yieldBankedTurn(input.turnId, input.ownerInstanceId)) {
        log("info", "banked_turn_yielded_before_admission", { turn_id: input.turnId });
        return { status: "cancelled", turnId: input.turnId };
      }
      await progressController?.finish("cancelled");
      const terminalProjectionOutcome = await reportTerminalAgentStatusFailure(
        await setAgentSessionStatus("active"),
      );
      if (terminalProjectionOutcome === "stopped") {
        return { status: "delivery_stopped", turnId: input.turnId };
      }
      await statusController?.stop();
      if (artifactBatchCreated) abandonFailedArtifactBatch(input, artifactDirectory, error);
      if (!cancelRunningTurnAndReleaseSession(input.turnId, input.ownerInstanceId, error.message)) {
        throw new Error("Cancelled turn could not atomically release its session lock.");
      }
      log("info", "agent_turn_cancelled", {
        turn_id: input.turnId,
        session_id: input.session.id,
        channel: input.channelId,
        thread_ts: input.threadTs,
      });
      return { status: "cancelled", turnId: input.turnId };
    }
    const structuredFailure = providerDispatchError(error);
    const capacityModel=input.model??sessionMetadata(input.session).model;
    // Google's quota reading said 0.75% used on 2026-10-31 while Google refused every turn with
    // "Individual quota reached", so the reading alone would keep choosing Google for new work and
    // release its held turns into the same refusal once a minute. Its refusal is remembered like
    // a model at capacity: automatic placement skips it and the reading cannot release it meanwhile.
    const googleQuotaRefusal=input.providerId==='antigravity'
      &&isGoogleQuotaRefusal(String(error));
    if((structuredFailure?.modelAtCapacity||googleQuotaRefusal)&&capacityModel)
      rememberModelCapacityRefusal(input.providerId,capacityModel);
    const providerIdentityCompatible = !structuredFailure?.providerSessionId
      || !input.session.agent_session_uuid
      || structuredFailure.providerSessionId === input.session.agent_session_uuid;
    const artifactActivity = Boolean(
      artifactDirectory
      && existsSync(artifactDirectory)
      && findTurnArtifacts(artifactDirectory).length > 0
    );
    const dispatchBoundary = getRunningTurnDispatchBoundary(
      input.turnId,
      input.ownerInstanceId,
      dispatchAttempt,
    );
    const preserveDispatchFailure = !deliveryStarted
      && (input.turnKind === "slack_user" || input.turnKind === "comparison" || input.presentation === "native")
      && observedToolCount === 0
      && !observedAssistantOutput
      && !structuredFailure?.assistantOutput
      && (structuredFailure?.toolsUsed.length || 0) === 0
      && !artifactActivity
      && dispatchBoundary !== null
      && !dispatchBoundary.durableArtifactActivity;
    if (preserveDispatchFailure && input.presentation === 'native'
      && error instanceof OwnerDrainBeforeProviderAdmissionError
      && requeueOrphanedPreAdmissionTurn(input.turnId,input.ownerInstanceId)) {
      // The exact input is queued and no provider was admitted; a pending release or
      // allowance-boundary cancellation has no running provider left to stop.
      input.cancellationController?.resolveWithoutProviderCancellation();
      await progressController?.pauseForRetry();
      await statusController?.stop();
      log('info','codex_readiness_requeued_on_owner_drain',{turn_id:input.turnId,dispatch_attempt:dispatchAttempt});
      return {status:'retry_queued',turnId:input.turnId};
    }
    const withdrawnExecutionId = preserveDispatchFailure && input.presentation === 'native'
      ? requeueWithdrawnRunnerTurn(input.turnId,input.ownerInstanceId,dispatchAttempt) : null;
    if (withdrawnExecutionId) {
      forgetHostedExecution(withdrawnExecutionId);
      executionChanged();
      await progressController?.pauseForRetry();
      await statusController?.stop();
      log('info','runner_turn_requeued_unsent',{turn_id:input.turnId,dispatch_attempt:dispatchAttempt});
      return {status:'retry_queued',turnId:input.turnId};
    }
    if (preserveDispatchFailure) {
      if (structuredFailure?.providerSessionId && providerIdentityCompatible) {
        recordProviderSession(input, structuredFailure.providerSessionId, claudeApiRoute);
      }
      if (structuredFailure?.providerTurnId) recordTurnProviderTurnId(input.turnId, structuredFailure.providerTurnId);
      const message = error instanceof ProviderDispatchError&&error.message.startsWith('CODEX_INPUT_NOT_ACKNOWLEDGED:')
        ?error.message:String(error);
      const replaySafe = !dispatchBoundary.unsafeSteering
        && (!dispatchBoundary.admissionIntended
          || Boolean(structuredFailure?.terminalConfirmed && providerIdentityCompatible));
      if (replaySafe && input.presentation === 'native' && turnStopWasRequested(input.turnId)) {
        if (!cancelRunningTurnAndReleaseSession(input.turnId, input.ownerInstanceId, 'Stopped before provider work was accepted.'))
          throw new Error('Stopped turn could not atomically release its session lock.');
        input.cancellationController?.resolveWithoutProviderCancellation();
        await progressController?.finish('cancelled');
        await statusController?.stop();
        return { status: 'cancelled', turnId: input.turnId };
      }
      const claudeConversationRefused=input.providerId==='claude-code'&&structuredFailure?.threadScoped
        &&isClaudeConversationRefusal(message);
      if(replaySafe&&input.presentation==='native'&&claudeConversationRefused
        &&input.session.agent_session_uuid&&structuredFailure?.providerSessionId===input.session.agent_session_uuid
        &&!input.boundAccount&&runningClaudeAccount&&!claudeApiRoute
        &&claudeDispatchWithRoomBesides(runningClaudeAccount,runningClaudeModel,
          input.providerEnvironment?.CONCIERGE_PROVIDER_RUNNER?.trim()||null)){
        const refusedAccount=runningClaudeAccount;
        const eventId=`claude-conversation-retry:${input.turnId}`;
        const requeued=db.transaction(()=>{
          if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(eventId))return false;
          if(claudeRetryWithdrawn(input.inputId,input.session.id)||turnStopWasRequested(input.turnId)||!retryRunningTurnAfterProviderFailure({
            turnId:input.turnId,ownerInstanceId:input.ownerInstanceId,dispatchAttempt,error:message,nextAttemptMs:Date.now(),
          }))return false;
          recordSessionEvent({eventId,sessionId:input.session.id,inputId:input.inputId,turnId:input.turnId,
            kind:'claude_conversation_retry',payload:{refusedAccount,nextAttempt:dispatchAttempt+1}});
          return true;
        }).immediate();
        if(requeued){
          await progressController?.pauseForRetry();
          await statusController?.stop();
          return {status:'retry_queued',turnId:input.turnId};
        }
      }
      const invalidGoogleModel = replaySafe && input.providerId === 'antigravity'
        && structuredFailure?.terminalConfirmed === true && !structuredFailure.assistantOutput
        && structuredFailure.toolsUsed.length === 0 && /\binvalid model selection\b/i.test(message);
      if(invalidGoogleModel)void scheduleProviderAccountUsageRefresh().catch(()=>{});
      // Codex accepts the turn and then ends it with serverOverloaded before the model does
      // anything (all three refusals on 2026-10-13 were acknowledged). Reaching this branch
      // already proves no tools, no output and no artifacts, and the provider confirmed the
      // end, so the model did nothing: requiring "never received" made the fix miss every
      // refusal that actually happened.
      if(((structuredFailure?.modelAtCapacity&&structuredFailure.terminalConfirmed)||invalidGoogleModel)&&replaySafe&&
        moveAutomaticFirstTurnOffRefusingModel(input,dispatchAttempt,message)) {
        await progressController?.pauseForRetry();
        await statusController?.stop();
        log('warn','automatic_model_capacity_rerouted',{turn_id:input.turnId,session_id:input.session.id,
          provider:input.providerId,model:capacityModel});
        return {status:'retry_queued',turnId:input.turnId};
      }
      // A refusal that named the instant it clears — a usage allowance reset — is a wait,
      // not a death. Nothing was sent, or the provider confirmed it did nothing, so the
      // input keeps its place in its own queue and is tried again then. Every existing
      // effect-safety check above still gates it; only the classification changes. Before
      // 2026-09-23 this fell through to a terminal failure, and one five-hour Claude limit
      // destroyed nine of the Inbox's inputs in 43 seconds with nothing left to resume.
      let switchClaudeAccount=false;
      // When every account is spent, the earliest moment any launchable one frees up, as the
      // dispatcher itself computes it. The refusal only knows its own account's reset: holding
      // until that told him every account was out until chann.app's weekly reset two days away,
      // while his other account refilled that evening (2026-10-09).
      let everyAccountClearsAtMs:number|null=null;
      if(replaySafe&&!input.boundAccount&&!claudeApiRoute&&input.providerId==='claude-code'&&message.startsWith('Claude usage is exhausted')){
        // The account this attempt actually ran on, not the session's last recorded one, which is
        // written only once Claude reports the start and can name an earlier attempt's account.
        const spent=runningClaudeAccount??sessionMetadata(input.session).claudeAccount??null;
        try {const next=chooseClaudeDispatch(spent,0,undefined,
          input.model||getClaudePreferredModel(input.session.id,input.turnId)||null);
          switchClaudeAccount=!!spent&&!!next&&next.account!==spent;}
        catch { everyAccountClearsAtMs=claudeEveryAccountClearsAt(
          input.model||getClaudePreferredModel(input.session.id,input.turnId)||null); }
      }

      const refusalClearsAtMs=structuredFailure?.clearsAtMs??null;
      const heldUntilMs = replaySafe&&!switchClaudeAccount&&refusalClearsAtMs!==null
        ? Math.min(refusalClearsAtMs,everyAccountClearsAtMs??refusalClearsAtMs) : null;
      // A zero-work Google quota refusal can have no readable reset. Hold it until a
      // later fresh allowance reading proves room; a guessed timer could replay it early.
      const googleUsageWait=replaySafe&&input.providerId==='antigravity'&&heldUntilMs===null
        &&isGoogleQuotaRefusal(message);
      const runnerAccountReadingWait=replaySafe&&structuredFailure?.accountReadingWait===true;
      // A first turn the owner placed on this provider by itself, refused for allowance before any
      // work, goes to a provider with room instead of waiting for this one's reset. On 2026-10-31 his
      // 4 AM afterparties request was placed on Google with 65 hours left on its quota and ended.
      if((heldUntilMs!==null||googleUsageWait)&&
        moveAutomaticFirstTurnOffRefusingModel(input,dispatchAttempt,message,'usage_refusal')) {
        await progressController?.pauseForRetry();
        await statusController?.stop();
        log('warn','automatic_usage_refusal_rerouted',{turn_id:input.turnId,session_id:input.session.id,
          provider:input.providerId,model:capacityModel});
        return {status:'retry_queued',turnId:input.turnId};
      }
      const signInRequired=structuredFailure?.signInRequired??null;
      const signInRefused=!claudeConversationRefused&&(!!signInRequired||isRefreshableAuthFailure(message));
      const refusedSignInAccount=input.providerId!=='claude-code'?null:signInRequired?signInRequired.account:runningClaudeAccount;
      // A drill pretends: it must not touch a home's record or start a real sign-in in his browser.
      if(signInRefused&&!signInRequired?.drill){
        markClaudeHomeRefused(runningClaudeHome);
        // A long-lived sign-in this turn used stops being used before the renewal is decided, so the
        // renewal asks for a new one and the account falls back to its interactive login meanwhile.
        if(input.providerId==='claude-code'&&!claudeApiRoute&&runningClaudeAccount&&claudeLaunchedAtMs!==null&&isClaudeSignInRefusedByProvider(message)){
          const runner=input.providerEnvironment?.CONCIERGE_PROVIDER_RUNNER?.trim();
          if(runningClaudeHome)markClaudeTokenRefused(runningClaudeHome,claudeLaunchedAtMs);
          else if(runner)await runnerMachineCall(runner,'accounts.claude.tokenRefused',
            {account:runningClaudeAccount,usedSinceMs:claudeLaunchedAtMs})
            .catch(error=>log('warn','claude_long_lived_refusal_unrecorded',{turn_id:input.turnId,...errorFields(error)}));
        }
        // A runner account has no owner-local home; its exact saved label still names the
        // sign-in that the Mac browser agent must renew.
        if(input.providerId==='claude-code'&&!claudeApiRoute&&(runningClaudeHome||signInRequired||input.providerEnvironment?.CONCIERGE_PROVIDER_RUNNER))
          needClaudeSignInRenewal(refusedSignInAccount,'a turn was refused');
        if(input.providerId==='codex')needSignInRenewal('codex',runningCodexAccount??currentAccount('codex')?.label??null,'a turn was refused');
      }
      // The API-credit route has no sign-in to renew: a key refusal ends the turn (apiRouteFailure).
      const authWait = replaySafe && signInRefused && !isWebChat(input.providerId) && !claudeApiRoute
        && !structuredFailure?.assistantOutput
        && (!dispatchBoundary.admissionIntended || structuredFailure?.terminalConfirmed === true);
      // NOT_SENT means a transient pre-Send wait or owner restart; the same run can stay
      // queued without spending the provider retry budget. SEND_FAILED also proves no Send,
      // but covers persistent sign-in and account failures. It must reach the finite breaker
      // so the asking agent is told what failed while its exact answer duty remains open.
      const chatgptNeverSent = replaySafe && isWebChat(input.providerId)
        && error instanceof ChatGptDispatchError && !error.evidence.uncertain
        && (error.evidence.code === 'CHATGPT_NOT_SENT' || error.evidence.code === 'GEMINI_NOT_SENT');
      const localPrerequisiteWait = replaySafe && structuredFailure?.localPrerequisiteUnavailable === true;
      let retryable = replaySafe
        && (authWait || googleUsageWait || runnerAccountReadingWait || chatgptNeverSent || localPrerequisiteWait || structuredFailure?.failureClass === "retryable" ||
          structuredFailure?.modelAtCapacity === true || heldUntilMs !== null || switchClaudeAccount);
      if(db.query('SELECT 1 FROM codex_custody_successors WHERE placement_turn_id=? AND attempt_spent_at IS NOT NULL').get(input.turnId))retryable=false;
      let policyRetryAtMs: number | null = null;
      // A rejected model is a property of this session's binding, not of the Google
      // account. The request below fails with the provider's reason, but it must not
      // trip an account-wide breaker that would describe healthy Google work as down.
      // Likewise one ChatGPT question's own confirmed outcome (an answer still unfinished at the
      // cutoff) ends that turn only: it is never replayed, and it must not trip or describe the
      // shared ChatGPT account breaker. Its asking agent hears through its answer duty.
      const chatgptQuestionOutcome = input.providerId === 'chatgpt' && chatGptQuestionOutcomeCode(error) !== null;
      if (invalidGoogleModel || claudeConversationRefused || chatgptQuestionOutcome) retryable = false;
      // Sign-in and allowance holds have their own release signals, so they do not
      // consume a timed provider-request retry budget.
      if (replaySafe && !authWait && !googleUsageWait && !runnerAccountReadingWait && heldUntilMs === null && !switchClaudeAccount &&
        !invalidGoogleModel && !chatgptNeverSent && !claudeConversationRefused && !chatgptQuestionOutcome && !structuredFailure?.threadWriterConflict) {
        const failure = retryable
          ? { kind: 'transient' as const, reason: message, retryAtMs: heldUntilMs,
              restartSignal: 'the account answers or a retry is requested' }
          : { kind: 'permanent' as const, reason: message,
              restartSignal: 'the request is corrected and retried' };
        // A proven never-sent turn has its own bounded retry episode. An older terminal
        // refusal for another ChatGPT turn must not suppress this safe retry.
        // A model at capacity is a wait of this turn's own (`provider-capacity`): it must not
        // spend or trip the provider-wide budget, and a permanent failure elsewhere on the
        // provider must not end it. On 2026-10-16 one turn's capacity retry and another's
        // "ended with code 1" shared the provider key, which exhausted after two attempts in
        // forty seconds and refused every Codex turn that followed.
        const capacityWait = retryable && structuredFailure?.modelAtCapacity === true;
        const retryKey = localPrerequisiteWait ? localPrerequisiteBreakerKey
          : capacityWait ? capacityBreakerKey
          : structuredFailure?.threadScoped === true ? threadBreakerKey
          : isWebChat(input.providerId) && structuredFailure?.failureClass === 'retryable'
          ? chatGptNeverSentBreakerKey : providerBreakerKey;
        const decision = recordRetryFailure({ key: retryKey, site: capacityWait ? 'provider-capacity' : 'provider',
          what: localPrerequisiteWait ? `The ${input.providerId} command on this machine`
            : capacityWait ? `The ${input.providerId} model's capacity`
            : retryKey === threadBreakerKey ? `One ${input.providerId} conversation (session ${input.session.id})`
            : `The ${input.providerId} account's work`, failure });
        if (decision.action === 'stop') retryable = false;
        if (decision.action === 'retry') policyRetryAtMs = decision.atMs;
      }
      const ambiguous = !replaySafe;
      if (retryable) await progressController?.pauseForRetry();
      else await progressController?.finish("error");
      await statusController?.stop();
      if (replaySafe && input.presentation === 'native' && turnStopWasRequested(input.turnId)) {
        if (!cancelRunningTurnAndReleaseSession(input.turnId, input.ownerInstanceId, 'Stopped before provider work was accepted.'))
          throw new Error('Stopped turn could not atomically release its session lock.');
        input.cancellationController?.resolveWithoutProviderCancellation();
        return { status: 'cancelled', turnId: input.turnId };
      }
      if(input.presentation==='native'&&!retryable&&!ambiguous) {
        if(!failRunningTurnAndReleaseSession(input.turnId,input.ownerInstanceId,message))throw new Error('Native provider refusal could not release its exact execution.');
        log('error','native_provider_refused',{...errorFields(error),turn_id:input.turnId,session_id:input.session.id,dispatch_attempt:dispatchAttempt});
        return {status:'error',turnId:input.turnId,error:message};
      }
      const preserved = retryable
        ? retryRunningTurnAfterProviderFailure({
            turnId: input.turnId,
            ownerInstanceId: input.ownerInstanceId,
            dispatchAttempt,
            error: message,
            authWait,
            usageHold: heldUntilMs !== null || googleUsageWait || runnerAccountReadingWait,
            usageResetUnknown: googleUsageWait || runnerAccountReadingWait,
            nextAttemptMs: switchClaudeAccount || providerDispatchError(error)?.immediateRetry
              ? Date.now() : policyRetryAtMs ?? heldUntilMs ?? Date.now() + providerRetryDelayMs(dispatchAttempt),
          })
        : parkRunningTurnAfterProviderFailure({
            turnId: input.turnId,
            ownerInstanceId: input.ownerInstanceId,
            dispatchAttempt,
            failureClass: ambiguous
              ? "parked_ambiguous"
              : structuredFailure?.failureClass === "parked_access"
              ? "parked_access"
              : "parked_terminal",
            error: message,
            statusText: ambiguous
              ? `Status: parked - provider outcome is ambiguous; input preserved as turn ${input.turnId}, but replay is blocked until reconciled`
              : structuredFailure?.failureClass === "parked_access"
              ? undefined
              : (error instanceof Error?error.message:String(error)).startsWith('CODEX_INPUT_NOT_ACKNOWLEDGED:')
              ? (()=>{const denial=astraDenialStatus(input.turnId);
                return denial?`Status: parked - ${denial}; the original input is preserved`
                  :`Status: parked - Codex completed without acknowledging this accepted input or producing work; the original input is preserved for exact transcript-verified recovery with sessions codex-recover <original-request-id>`;})()
              : `Status: parked - provider dispatch failed; input preserved as turn ${input.turnId} until resumed`,
            cancelOnStop: replaySafe,
          });
      if (!preserved && replaySafe && input.presentation === 'native' && turnStopWasRequested(input.turnId)) {
        if (!cancelRunningTurnAndReleaseSession(input.turnId, input.ownerInstanceId, 'Stopped before provider work was accepted.'))
          throw new Error('Stopped turn could not atomically release its session lock.');
        input.cancellationController?.resolveWithoutProviderCancellation();
        return { status: 'cancelled', turnId: input.turnId };
      }
      if (!preserved) throw new Error("Provider dispatch failure could not be durably preserved.");
      if(runnerAccountReadingWait)void scheduleProviderAccountUsageRefresh().catch(()=>{});
      preserveWorkingReaction = retryable;
      if (input.presentation !== "native") {
        if (!useAgentExperience) {
          await input.services.scheduleTurnStatusProjection?.(input.client, input.turnId, input.user);
        } else if (!retryable) {
          const agentSessionStatus = await setAgentSessionStatus("suspended");
          const providerFailureText = ambiguous
            ? actionRequiredText(input.user, input.turnId, message)
            : `${actionRequiredText(input.user, input.turnId, message)}\n${parkedDispatchRemediationText(input.providerId, message)}`;
          const actionText = agentSessionStatus.error
            ? appendAgentSessionStatusProjectionFailure(
                providerFailureText,
                input.user,
                input.turnId,
                agentSessionStatus.error,
              )
            : providerFailureText;
          try {
            await input.services.projectTurnStatus({
              client: input.client,
              turnId: input.turnId,
              text: actionText,
              user: input.user,
            });
          } catch (projectionError) {
            parkTurnStatusProjectionAfterFailure(
              input.turnId,
              actionText,
              `Action-required projection failed: ${String(projectionError)}`,
            );
          }
        }
      }
      // A failed attempt on the provider's side is always an outage worth telling him about.
      const troubleStatus = retryable && !claudeConversationRefused && !structuredFailure?.immediateRetry ? providerTroubleStatus(message) : null;
      if (troubleStatus !== null) void offerOutageChoices({ turnId: input.turnId, status: troubleStatus }, recordSessionEvent);
      // An account out of allowance stops every session on this machine, so it is told once
      // for the whole episode rather than per message, and it names no model to switch to.
      if (heldUntilMs !== null && (input.providerId === "codex" || input.providerId === "claude-code")) {
        const hold = { provider: input.providerId,
          model: input.model ?? null, turnId: input.turnId, clearsAtMs: heldUntilMs,
          account:input.providerId==='codex'?runningCodexAccount:input.boundAccount?.account??null };
        noticeUsageHold({...hold,model:input.providerId==='claude-code'?runningClaudeModel:hold.model,
          account:input.providerId==='claude-code'?runningClaudeAccount:hold.account}, recordSessionEvent);
        // Work has actually stopped, so a banked reset is spent if the rule in
        // `provider-reset-policy.ts` says nothing else can move it. Tejas authorized this on
        // 2026-09-23: "You don't have to wait for me to reset the usage."
        void useResetIfWorkStopped(hold, recordSessionEvent,
          (account,idempotencyKey,beforeConsume)=>useCodexResetCredit(account,idempotencyKey,true,beforeConsume), async (accountId) => {
          // Count unbound releases before the asynchronous Accounts refresh.
          const released=releaseCodexUnboundUsageHeldWork(accountId);
          void scheduleProviderAccountUsageRefresh().catch(()=>{});
          return released;
        }).catch(error => log("error", "provider_reset_auto_error", errorFields(error)));
      }
      if (authWait && (input.providerId === 'codex' || input.providerId === 'claude-code' || input.providerId === 'antigravity')) noticeAuthHold({provider: input.providerId,
        model: input.model ?? null, turnId: input.turnId,
        account: refusedSignInAccount, drill: signInRequired?.drill,
        // A runner that misses one account may find it again, so only the provider's own words (or a drill) are definitive.
        definitive: !!signInRequired?.drill || isDefinitiveSignInFailure(message),
        zeroWork: attemptDidNoWork({toolsUsed:structuredFailure?.toolsUsed.length??0,observedTools:observedToolCount,
          assistantOutput:observedAssistantOutput||!!structuredFailure?.assistantOutput,
          artifacts:artifactActivity||dispatchBoundary.durableArtifactActivity,unsafeSteering:dispatchBoundary.unsafeSteering,
          admissionIntended:dispatchBoundary.admissionIntended,terminalConfirmed:structuredFailure?.terminalConfirmed===true})}, recordSessionEvent);
      log(retryable ? "warn" : "error", retryable ? "provider_turn_retry_queued" : "provider_turn_parked", {
        ...errorFields(error),
        turn_id: input.turnId,
        session_id: input.session.id,
        dispatch_attempt: dispatchAttempt,
        failure_class: retryable
          ? authWait ? "auth_wait" : googleUsageWait || runnerAccountReadingWait ? "usage_wait" : "backoff"
          : ambiguous
          ? "parked_ambiguous"
          : structuredFailure?.failureClass || "parked_terminal",
      });
      return {
        status: retryable ? "retry_queued" : "provider_parked",
        turnId: input.turnId,
      };
    }
    const errorStatusText = `Status: error - ${String(error).slice(0, 1200)}`;
    const terminalStatusText = formatTurnStatusMessage({ state: "error", detail: errorStatusText });
    await progressController?.finish("error");
    let terminalOutcome: "delivered" | "stopped" | "permanent_failure" = "delivered";
    if (input.presentation !== "native") {
      const agentSessionStatus = await setAgentSessionStatus("suspended");
      const actionText = agentSessionStatus.error
        ? appendAgentSessionStatusProjectionFailure(
            actionRequiredText(input.user, input.turnId, errorStatusText),
            input.user,
            input.turnId,
            agentSessionStatus.error,
          )
        : actionRequiredText(input.user, input.turnId, errorStatusText);
      try {
        terminalOutcome = useAgentExperience
          ? await input.services.projectTurnStatus({
              client: input.client,
              turnId: input.turnId,
              text: actionText,
              user: input.user,
            })
          : statusController
          ? await statusController.fail(errorStatusText)
          : await input.services.projectTurnStatus({
              client: input.client,
              turnId: input.turnId,
              text: terminalStatusText,
              user: input.user,
            });
      } catch (projectionError) {
        log("error", "turn_error_status_projection_failed", {
          ...errorFields(projectionError),
          turn_id: input.turnId,
          channel: input.channelId,
        });
        parkTurnStatusProjectionAfterFailure(
          input.turnId,
          terminalStatusText,
          `Terminal status projection failed: ${String(projectionError)}`,
        );
        terminalOutcome = "permanent_failure";
      }
    }
    if (terminalOutcome === "stopped") {
      if (deliveryStarted) relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
      return { status: "delivery_stopped", turnId: input.turnId };
    }
    if (terminalOutcome === "permanent_failure") {
      log("error", "turn_error_status_projection_parked", {
        turn_id: input.turnId,
        channel: input.channelId,
      });
    }
    if (deliveryStarted) {
      markTurnDeliveryFailed(input.turnId, String(error));
      relinquishTurnDelivery(input.turnId, input.ownerInstanceId);
    } else {
      if (artifactBatchCreated) abandonFailedArtifactBatch(input, artifactDirectory, error);
      const refused=structuredFailure?.terminalConfirmed && !isWebChat(input.providerId)
        && (!isClaudeConversationRefusal(String(error))
          || !!input.session.agent_session_uuid&&structuredFailure.providerSessionId===input.session.agent_session_uuid)
        && (observedAssistantOutput || observedToolCount>0 || structuredFailure.assistantOutput
          || structuredFailure.toolsUsed.length>0 || artifactActivity)
        ? providerRefusalContinuationReason(String(error),
          // Like a hold, a continuation waits for the first account to free up, not only the refusing one.
          input.providerId==='claude-code'&&structuredFailure.clearsAtMs!==null
            ?Math.min(structuredFailure.clearsAtMs,claudeEveryAccountClearsAt(
              input.model||getClaudePreferredModel(input.session.id,input.turnId)||null)??structuredFailure.clearsAtMs):structuredFailure.clearsAtMs,
          Date.now(),dispatchAttempt):null;
      // Whether any other Claude account can take the work now, judged against the account this
      // attempt actually ran on (the selected account counts too).
      const refusal=refused&&refused.refusal==='usage'&&input.providerId==='claude-code'&&!claudeApiRoute
        &&claudeAccountWithRoomBesides(runningClaudeAccount,runningClaudeModel)?{...refused,elsewhere:true}:refused;
      const workedOn=observedAssistantOutput || observedToolCount>0 || !!structuredFailure?.assistantOutput
        || (structuredFailure?.toolsUsed.length??0)>0 || artifactActivity;
      const claudeExit=input.providerId==='claude-code' && providerIdentityCompatible
        ? structuredFailure?.processExit : null;
      const interruption=!refusal && workedOn
        ? claudeExit ? `Claude Code exited without a terminal result (code ${claudeExit.code ?? 'none'}, signal ${claudeExit.signal ?? 'none'})`
          : input.providerId==='codex' ? providerInterruptionDetail(String(error)) : null
        : null;
      let continuationTurnId:number|null=null;
      if (!failRunningTurnAndReleaseSession(input.turnId, input.ownerInstanceId, String(error),undefined,
        refusal?()=>{continuationTurnId=queueTurnContinuation(input.turnId,refusal)?.turn_id??null;}
          :interruption?()=>{queueTurnContinuation(input.turnId,{kind:'interrupted',detail:interruption});}:undefined)) {
        throw new Error("Failed turn could not atomically release its session lock.");
      }
      if(refusal && continuationTurnId!==null && refusal.refusal!=='conversation'&&!refusal.elsewhere)noticeTurnContinuation({provider:input.providerId as 'codex'|'claude-code',
        model:input.providerId==='claude-code'?runningClaudeModel:input.model??null,
        turnId:continuationTurnId,reason:refusal,
        account:input.providerId==='claude-code'?runningClaudeAccount:null},recordSessionEvent);
    }
    log("info", deliveryStarted ? "turn_delivery_relinquished" : "session_turn_lock_released", {
      session_id: input.session.id,
      turn_id: input.turnId,
      channel: input.channelId,
      thread_ts: input.threadTs,
      slack_user_msg_ts: input.userMsgTs,
      provider: input.providerId,
      model: input.model || null,
      reasoning_effort: input.reasoningEffort || null,
      status: deliveryStarted ? "delivering" : "error",
    });
    log("error", "turn_failed", {
      ...errorFields(error),
      channel: input.channelId,
      thread_ts: input.threadTs,
    });
    return deliveryStarted
      ? { status: "delivery_stopped", turnId: input.turnId }
      : { status: "error", turnId: input.turnId, error: String(error) };
  } finally {
    input.closeSteering();
    recordTurnProviderRetry(input.turnId, null);
    registerTurnRetryRestart(input.turnId, null);
    await statusController?.stop();
    if (input.presentation !== "native" && !useAgentExperience && input.turnKind !== "deployment_verification" && !preserveWorkingReaction) void input.services.scheduleWorkingReactionCleanup?.(input.client, input.turnId).catch((error) => {
      log("error", "turn_reaction_cleanup_worker_failed", {
        ...errorFields(error),
        turn_id: input.turnId,
        channel: input.channelId,
      });
    });
    try {
      await input.steeringController.waitForPreparation();
      await cleanupAttachmentBundle({ dir: attachmentRoot, files: attachmentBundle.files });
    } catch (error) {
      log("warn", "slack_attachment_temp_cleanup_failed", {
        dir: attachmentRoot,
        ...errorFields(error),
      });
    }
    try {
      if (artifactDirectory) cleanupArtifactDirectoryIfEmpty(artifactDirectory);
    } catch (error) {
      log("warn", "turn_artifact_empty_directory_cleanup_failed", {
        turn_id: input.turnId,
        artifact_directory: artifactDirectory,
        ...errorFields(error),
      });
    }
  }
}

function abandonFailedArtifactBatch(
  input: TurnExecutionInput,
  artifactDirectory: string | null,
  error: unknown,
) {
  try {
    if (artifactDirectory && getTurnArtifactBatch(input.turnId)?.status === "collecting") {
      registerTurnArtifactIntents(input.turnId, findTurnArtifacts(artifactDirectory));
    }
  } catch (registrationError) {
    log("warn", "failed_turn_artifact_registration_failed", {
      turn_id: input.turnId,
      artifact_directory: artifactDirectory,
      ...errorFields(registrationError),
    });
  }
  abandonTurnArtifactBatch(input.turnId, `Agent turn failed before delivery: ${String(error)}`);
  cleanExpiredArtifactStaging();
  removeArtifactStagingTreeAfterAbandon(input.turnId, artifactDirectory);
}

function removeArtifactStagingTreeAfterAbandon(turnId: number, artifactDirectory: string | null) {
  if (!artifactDirectory) return;
  try {
    removeArtifactStagingTree(artifactDirectory);
  } catch (error) {
    log("warn", "abandoned_artifact_staging_cleanup_failed", {
      turn_id: turnId,
      artifact_directory: artifactDirectory,
      ...errorFields(error),
    });
  }
}

function actionRequiredText(userId: string, turnId: number, detail: string) {
  const safeDetail = detail.replace(/\s+/g, " ").trim().slice(0, 700);
  return `<@${userId}> Concierge needs your attention on turn ${turnId}: ${safeDetail}`;
}

function parkedDispatchRemediationText(providerId: string, failureDetail: string) {
  const retryHint = "This turn retries automatically when you send another message here, or press Retry in the Agent Sessions App Home.";
  // Only a login-repairable auth failure gets the /auth-refresh flow, and only
  // for claude-code, whose CLI supports paste-back login on this headless host.
  if (providerId !== "claude-code" || !isRefreshableAuthFailure(failureDetail)) {
    return retryHint;
  }
  return [
    `The ${providerId} login on this host looks expired. Run \`/auth-refresh ${providerId}\`, open the link it returns, approve access, then send \`/auth-refresh ${providerId} <code>\` with the code it shows.`,
    `Queued messages resume automatically once the login completes. ${retryHint}`,
  ].join(" ");
}

async function hydrateThreadOwnership(input: SlackTurnExecutionInput, statusMessageTs: string) {
  try {
    const associatedTurns = await input.services.hydrateLegacyThreadOwnership({
      client: input.client,
      channel: input.channelId,
      threadTs: input.threadTs,
      user: input.user,
    });
    if (associatedTurns > 0) {
      log("info", "legacy_slack_thread_ownership_hydrated", {
        channel: input.channelId,
        thread_ts: input.threadTs,
        associated_turn_count: associatedTurns,
      });
    }
  } catch (error) {
    log("warn", "legacy_slack_thread_ownership_hydration_failed", {
      ...errorFields(error),
      channel: input.channelId,
      thread_ts: input.threadTs,
    });
  }

  const existingStatus = getSlackThreadStatus(input.channelId, input.threadTs);
  const threadStatus = ensureSlackThreadStatusMessage(
    input.channelId,
    input.threadTs,
    existingStatus?.slack_status_msg_ts ||
      findLegacySlackThreadStatusMessage(input.channelId, input.threadTs) ||
      statusMessageTs,
  );
  const responses = listSlackThreadResponses(input.channelId, input.threadTs);
  return input.projectionMode === "agent"
    ? priorAgentThreadTldrs(threadStatus, responses)
    : priorSlackThreadTldrs(threadStatus, responses);
}

async function prepareProviderTurn(
  input: SlackTurnExecutionInput,
  attachmentRoot: string,
  artifactDirectory: string,
  previousThreadTldrs: string[],
) {
  const prepared = await prepareProviderInput({
    savedReplayText: getTurnReplayInput(input.turnId),
    prompt: input.prompt,
    text: input.text,
    files: input.files,
    botToken: input.botToken,
    channel: input.channelId,
    messageTs: input.userMsgTs,
    threadTs: !input.turnKind || input.turnKind === "slack_user" ? input.threadTs : null,
    user: input.user,
    client: input.client,
    hydrateSlackLinks: input.hydrateSlackLinks,
    attachmentRoot,
  });
  try {
    setTurnReplayInput(
      input.turnId,
      prepared.replayText,
      prepared.unreplayableAttachmentCount,
    );
    logPreparedAttachments(input, prepared.attachmentBundle, prepared.transcriptCount);
    const context = !input.turnKind || input.turnKind === "slack_user"
      ? listInterruptedInputContext(input.turnId) : [];
    return {
      attachmentBundle: prepared.attachmentBundle,
      prompt: [interruptedInputContext(context), prepared.prompt].filter(Boolean).join("\n\n"),
      contextTurnIds: context.map((entry) => entry.turn_id),
      continuityNotice: interruptedInputNotice(context),
      additionalDirs: [...input.additionalDirs, attachmentRoot],
      systemPrompt: [
        ...(projectAgentsOwnResponseContract(input.channel) ? [] : [CONCIERGE_SESSION_RESPONSE_CONTRACT]),
        SESSION_INPUT_INSTRUCTIONS,
        input.baseSystemPrompt,
        buildArtifactPromptContext(artifactDirectory),
        buildSlackThreadSummaryContext(previousThreadTldrs),
      ].filter(Boolean).join("\n\n") || undefined,
    };
  } catch (error) {
    await cleanupAttachmentBundle(prepared.attachmentBundle);
    throw error;
  }
}

function projectAgentsOwnResponseContract(channel: ChannelRow) {
  const projectRoot = channel.code_path || channel.vault_path;
  const agentsPath = join(projectRoot, "AGENTS.md");
  if (!existsSync(agentsPath)) return false;
  try {
    const instructions = readFileSync(agentsPath, "utf8");
    return instructions.includes("`TL;DR:`")
      && /cumulative summary/i.test(instructions)
      && /(Slack|Concierge)/i.test(instructions);
  } catch {
    return false;
  }
}

async function addWorkingReaction(input: SlackTurnExecutionInput) {
  try {
    await slackCall(input.client, "reactions.add", {
      channel: input.channelId,
      timestamp: input.userMsgTs,
      name: "hourglass_flowing_sand",
    }, { channel: input.channelId, user: input.user });
  } catch {}
}

function recordProviderSession(
  input: TurnExecutionInput,
  sessionUUID: string | null,
  claudeApiRoute = false,
) {
  if (input.presentation === "native") {
    if (sessionUUID) {
      // F3-deep (2026-11-19): record the account the dispatcher chose for this Claude turn
      // so a later `--resume UUID` launcher doesn't follow the JSONL `session-owner` header
      // to a different account. See claude-session-binding.ts.
      // An API-route conversation is bound to the route's label, so a resumed shell launches it on the key.
      const claudeAccount = input.providerId === 'claude-code'
        ? claudeApiRoute ? API_CREDITS_ACCOUNT : (sessionMetadata(input.session).claudeAccount as string | undefined) : undefined;
      input.services.bindProviderSession(input.session.id, input.providerId, sessionUUID,
        claudeAccount ? { label: claudeAccount,
          dispatchRevision: (sessionMetadata(input.session).claudeSelectionRevision as number | undefined) ?? 0 } : undefined);
    }
    return;
  }
  upsertSession(input.channelId, input.sessionThreadTs, input.providerId, sessionUUID, { status: "running" });
  if (input.providerId === "codex" && sessionUUID) {
    void input.services.providerSessionBound?.(sessionUUID).catch((error) => {
      log("warn", "codex_remote_session_subscription_failed", {
        ...errorFields(error),
        provider_thread_uuid: sessionUUID,
        channel: input.channelId,
        thread_ts: input.sessionThreadTs,
      });
    });
  }
  if (input.sessionMode !== "single-persistent" || input.channel.default_session_uuid || !sessionUUID) return;
  const boundUuid = bindChannelDefaultSessionUuid(input.channelId, sessionUUID);
  log(boundUuid === sessionUUID ? "info" : "warn", "single_persistent_anchor_bound", {
    channel: input.channelId,
    requested_anchor_uuid: sessionUUID,
    bound_anchor_uuid: boundUuid,
    anchor_session_thread_ts: input.sessionThreadTs,
    reply_thread_ts: input.threadTs,
  });
}

async function settleTurnArtifacts(input: SlackTurnExecutionInput) {
  const artifactDeliveries = listTurnArtifactDeliveries(input.turnId);
  for (const artifact of artifactDeliveries) {
    const outcome = await scheduleTurnArtifactDelivery(
      input.client,
      artifact.artifact_id,
      input.ownerInstanceId,
      input.user,
      {
        projectFailure: async (turnId) => {
          await input.services.scheduleTurnStatusProjection?.(input.client, turnId, input.user);
        },
      },
    );
    log(outcome === "delivered" ? "info" : "warn", "artifact_delivery_settled", {
      turn_id: input.turnId,
      artifact_id: artifact.artifact_id,
      filename: artifact.filename,
      outcome,
    });
  }
}

function logPreparedAttachments(
  input: TurnExecutionInput,
  attachmentBundle: AttachmentBundle,
  transcriptCount: number,
) {
  if (attachmentBundle.files.length === 0) return;
  log("info", "agent_turn_attachments_ready", {
    channel: input.channelId,
    thread_ts: input.threadTs,
    user_msg_ts: input.userMsgTs,
    provider: input.providerId,
    model: input.model || null,
    reasoning_effort: input.reasoningEffort || null,
    attachment_dir: attachmentBundle.dir,
    attachment_paths: attachmentBundle.files.map((file) => file.path),
    audio_transcript_count: transcriptCount,
  });
}
