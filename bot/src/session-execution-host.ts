import {clearSignInRefusals} from './signin-hold';
import {GEMINI_WEB_MODEL} from './web-chat';
import {isWebChat} from './web-chat';
import {onCodexHistoryChanged} from './codex-session-observer';
import {claudeAccountFolders} from './account-home-resolver';
import {usableClaudeToken} from './claude-token-login';
import {boundLabInvocation,labInvocationBindingMatches} from './lab-conversations';
import {API_CREDITS_ACCOUNT} from './claude-api-route';
import { codexAppServerReady, codexRelayRunner, ownerCodexAppServerClient, waitForCodexAppServerOrDrain } from "./codex-app-server-client";
import {CODEX_PROCESS_REPORT_GRACE_MS,codexLeftoverProcesses,codexProcessStillRunning,type CodexLeftoverProcess} from './codex-leftover-processes';
import {runnerMachineCall,RunnerUnreachableError} from './runner-machine-calls';
import {resolveRunnerProjectLocation} from './runner-project-location';
import {createHash,randomUUID} from 'node:crypto';
import {ledgerDurable} from './ledger-durability-barrier';
import {interestTurnContext} from "./interest-turn-context";
import {thesaurusTurnContext} from './thesaurus-context';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {tmpdir,homedir} from 'node:os';
import {db,holdCodexAdmission,codexAdmissionHoldSince,turnStopWasRequested,releaseUsageContinuationHolds,getClaudePreferredModel,getSessionById,getChannel,markTurnSteeringMessageSending,markTurnSteeringMessageSent,markTurnSteeringMessageFailed,markTurnSteeringMessageAmbiguous,finalizeTurnSteeringMessageAmbiguity,updateTurnSteeringReplayText,markTurnProviderAdmissionIntended,failRunningTurnAndReleaseSession,interruptOrphanedTurn,cancelRunningTurnAndReleaseSession,claimNativeResultReconciliation,claimOrphanedDelivery,recordTurnProviderTurnId,markTurnResponseDelivered,finishDeliveredTurn,finishTurn,settleTurnDependencies,relinquishTurnDelivery,requeueProvenUnsentNativeChatGptTurn,requeueOrphanedPreAdmissionTurn,reserveCodexUnacknowledgedRecovery,codexUnacknowledgedRecovery,parseAdditionalPaths,type QueuedTurnClaimRow,type SessionRow} from './state';
import {acceptedExecutionPayload,acceptedInputForTurn,adoptProviderConversationTitle,attachSessionSteering,bindSessionProvider,enqueueSessionInput,getAcceptedSessionInput,humanAuthored,interestRequestText,nativeRunId,providerRunnerForSession,recordRecoveredResultAttention,recordSessionEvent,recordSessionInputAttention,recoverUnsentAntigravityInputs,recoverUnsentSteeredInput,releaseEarlierWaitingInputs,releaseWaitingInputs,sessionMetadata,steeringAttemptEventId,steeringMayHaveReachedProvider,stablePayload,updateSessionMetadata,type AcceptedSessionInput} from './session-inputs';
import {lastLaunchedConversationHome,nativeConversationHome} from './session-runner-home';
import {assertClaudeConversationRetryStillOwned,executeAgentTurn,type NativeTurnResult} from './turn-execution';
import {flushPendingProviderProgressEvents} from './session-projection';
import {recordResultTurnOutcome,recordUnsaidTurnOutcome} from './session-turn-outcome';
import {ActiveTurnDispatchRegistry,type TurnCancellationController} from './turn-dispatch-seams';
import type {TurnSteeringController} from './steering';
import {SessionOwner,skipped,type RecoverOutcome,type SessionOwnerRuntime} from './session-owner';
import type {AgentProvider} from './providers';
import {antigravityExecutable} from './antigravity';
import {runOutsideCodexTurn,type OutsideRun} from './outside-codex';
import {outsideCodexPromptContent} from './outside-codex';
import type {ProviderId} from './state';
import {thinkeringConfigured} from './thinkering-capability-target';
import {SessionCapabilityClient,ChatGptDispatchError,chatGptQuestionOutcomeCode,chatGptCapabilities,geminiWebCapabilities,type ChatGptAdmission,type CapabilityEvidence,type ChatGptReceipt} from './session-capability-client';
import {completeNativeFork,readNativeForkPin,type NativeForkPin} from './native-session-controls';
import {readRetainedNativeResult} from './turn-recovery';
import {isProcessIdentityAlive} from './runtime-identity';
import {ProviderCapabilityUnavailableError} from './provider-policy';
import {OwnerDrainBeforeProviderAdmissionError,ProviderDispatchError} from './provider-failures';
import {providerRetryDelayMs} from './provider-failures';
import {chooseClaudeLaunch,namedClaudeOpeningAccount} from './provider-account-dispatch';
import {maybeStartStandingRoleFailover} from './standing-role-provider-failover';
import {isAstraModel,CHATGPT_THINKING_LEVELS,HIS_CHATGPT_PREFIX,PROVIDER_ALIASES, providerDisplayName } from './aliases';
import {recordRepairNotice} from './repair-notices';
import {proveCodexInputNeverAcknowledged} from './codex-unacknowledged-proof';
import {recoverCustodySuccessor,custodySuccessor,custodyPlacement,custodySuccessorSession,protectedCustodyRun} from './codex-custody-successor';
import {custodyConnection} from './codex-custody-connection';
import {assertCustodyRunnerBinding} from './codex-custody-colocation';
import {installCodexCustodyForwardPolicy} from './codex-custody-forward-guard';
import {CodexAppServerClient,type CodexAppServerClientLike} from './codex-app-server-client';
import {nativeResultEventId} from './native-result-identity';
import type {HostRunnerFile} from './host-access';

export function agentCreatedCodexTestInput(input:AcceptedSessionInput,session:SessionRow) {
  if(input.kind!=='create'||input.origin!=='agent'||session.provider_id!=='codex'||sessionMetadata(session).outside===true
    ||!input.source_input_id||!input.source_run_id)return false;
  const payload=JSON.parse(input.payload_json) as {codexNativeTestFaultDeadlineMs?:unknown};
  if(typeof payload.codexNativeTestFaultDeadlineMs!=='number'||!Number.isSafeInteger(payload.codexNativeTestFaultDeadlineMs)
    ||payload.codexNativeTestFaultDeadlineMs<=Date.now())return false;
  const source=getAcceptedSessionInput(input.source_input_id);
  if(!source||source.origin!=='agent'||source.turn_id===null)return false;
  const sourceTurn=db.query('SELECT native_run_id FROM turns WHERE id=? AND session_id=?').get(source.turn_id,source.session_id) as {native_run_id:string|null}|null;
  return !!sourceTurn&&sourceTurn.native_run_id===input.source_run_id;
}

type DedicatedCodexTestClient={executionId:string;dispatchAttempt:number;faultDeadlineMs:number;client:ReturnType<typeof ownerCodexAppServerClient>};
export function codexTestFaultBindingMatches(expected:{executionId:string;dispatchAttempt:number;generation:number;faultDeadlineMs:number},
  current:{executionId:string;dispatchAttempt:number;generation:number;faultDeadlineMs:number}|null) {
  return !!current&&current.executionId===expected.executionId&&current.dispatchAttempt===expected.dispatchAttempt
    &&current.generation===expected.generation&&current.faultDeadlineMs===expected.faultDeadlineMs;
}
export class DedicatedCodexTestClients {
  private readonly clients=new Map<number,DedicatedCodexTestClient>();
  private readonly retiring=new Map<number,Set<DedicatedCodexTestClient>>();
  get(turnId:number){return this.clients.get(turnId);}
  async replace(turnId:number,next:DedicatedCodexTestClient){
    const prior=this.clients.get(turnId);
    this.clients.set(turnId,next);
    if(prior&&prior.client!==next.client)try{await prior.client.close();}catch(error){
      const pending=this.retiring.get(turnId)??new Set<DedicatedCodexTestClient>();pending.add(prior);this.retiring.set(turnId,pending);throw error;
    }
  }
  async closeIfTerminal(turnId:number,status:string|null){
    const current=this.clients.get(turnId);
    if(!current||!status||!['done','error','cancelled'].includes(status))return false;
    const pending=this.retiring.get(turnId)??new Set<DedicatedCodexTestClient>();
    const resources=new Set([...pending,current]);
    let failure:unknown;
    for(const resource of resources){
      try{await resource.client.close();pending.delete(resource);}
      catch(error){failure??=error;}
    }
    if(pending.size)this.retiring.set(turnId,pending);else this.retiring.delete(turnId);
    if(this.clients.get(turnId)===current&&!failure)this.clients.delete(turnId);
    if(failure)throw failure;
    return true;
  }
}

/**
 * A ChatGPT request that fails because the channel itself broke (the page changed, sign-in failed,
 * the answer came from the wrong model) reaches the repair agent at once, so it is fixed once for
 * every agent rather than each asker giving up. Tejas, 2026-10-09: "the agent should not stop
 * there ... talk with the agent who built that ... so no other agents are blocked". ChatGPT asking
 * to slow down is temporary and is not filed. One notice per failure code per hour.
 */
/**
 * Agents pick ChatGPT's thinking level, never a fixed model, so a newer model ChatGPT starts using
 * is used automatically. When the model it reports for a level changes, Tejas is told once, so
 * nothing changes silently (Tejas, 2026-10-09: "tomorrow, a new model releases ... it should be
 * automatically selected, if not, at least be notified"). Read from the answer's first line.
 */
function noteChatgptModel(text:string|undefined):void{
  const found=/^Answered by ChatGPT model (\S+), asked for ([a-z:-]+)/.exec(text??'');
  if(!found||found[1]==='(not')return;
  const [,model,level]=found;
  try{
    const file=join(process.env.CONCIERGE_STATE_DIR!,'chatgpt-models.json');
    let seen:Record<string,string>={};try{seen=JSON.parse(readFileSync(file,'utf8'));}catch{}
    const before=seen[level!];
    if(before===model)return;
    writeFileSync(file,JSON.stringify({...seen,[level!]:model}));
    if(before)publishProviderFreeNotice(db,{key:`chatgpt-model:${level}:${model}`,kind:'chatgpt_model_changed',
      text:`ChatGPT's ${level} answers now come from ${model} instead of ${before}; agents pick it up on their own, so nothing is needed from you.`});
  }catch{}
}
function noteChatgptChannelFailure(error:unknown,sessionId:number,dispatchAttempt:number):void{
  // A first failure Concierge retries by itself is not yet a channel fault; a retry that fails
  // again is. A send that failed choosing Pro and then went through 30 seconds later woke the
  // repair agent on 2026-11-03.
  if(dispatchAttempt<=1&&error instanceof ProviderDispatchError&&error.failureClass==='retryable')return;
  // One question's own confirmed outcome (an answer still unfinished at the cutoff) proves the
  // channel was working; its asking agent is told through its answer duty, not the repair agent.
  const questionOutcome=chatGptQuestionOutcomeCode(error);
  if(questionOutcome){log('info','chatgpt_question_outcome_not_channel',{code:questionOutcome,session_id:sessionId});return;}
  const text=error instanceof Error?error.message:String(error);
  const suppressedCodes=['CHATGPT_RATE_LIMITED','CAPABILITY_OWNER_LOST','CAPABILITY_OBSERVATION_ABORTED','CHATGPT_OBSERVATION_STOPPED','CHATGPT_NOT_SENT'];
  if(error instanceof ChatGptDispatchError&&suppressedCodes.includes(error.evidence.code))return;
  const code=/CHATGPT_[A-Z_]+|CAPABILITY_[A-Z_]+/.exec(text)?.[0]??'CHATGPT_FAILURE';
  // CHATGPT_NOT_SENT means Thinkering restarted while the request waited its turn: nothing reached
  // ChatGPT and the same run is sent again by itself, so it is a wait, not a channel fault. Eight
  // queued requests woke the repair agent at once after a release restart on 2026-10-13.
  if(suppressedCodes.includes(code))return;
  // Only he can sign in to Google or pass a check the browser could not: tell him at once, with
  // its own Inbox thread and push, so nobody waits blind (Tejas, 2026-10-09: "I'm notified
  // immediately so the agents are like not waiting"). One notice per hour.
  if(['CHATGPT_SIGNIN_NEEDS_TEJAS','CHATGPT_CHALLENGE_UNPASSED','CHATGPT_AUTH_REQUIRED','CHATGPT_ACCOUNT_MISMATCH'].includes(code)){
    try{publishProviderFreeNotice(db,{key:`chatgpt-signin:${Math.floor(Date.now()/3_600_000)}`,kind:'chatgpt_signin',
      text:code==='CHATGPT_CHALLENGE_UNPASSED'
        ?'ChatGPT Pro is blocked because its "verify you are human" check needs a click that only you can make, so agents\' questions to it fail until then. Open the server\'s screen from your Mac and click the check once.'
        :code==='CHATGPT_ACCOUNT_MISMATCH'
        ?'ChatGPT Pro is signed in to a different account than tejastej.dc@gmail.com, so agents\' questions to it are stuck. Open the server\'s screen from your Mac and sign in to tejastej.dc@gmail.com in ChatGPT Pro. Concierge will keep each question open and tell its agent to recover the answer.'
        :'ChatGPT Pro is signed out, so agents\' questions to it fail until you sign in again. Open the server\'s screen from your Mac and sign in once.'});}catch{}
    return;
  }
  try{
    recordRepairNotice(db,{key:`chatgpt-channel:${code}:${Math.floor(Date.now()/3_600_000)}`,kind:'chatgpt_channel',
      text:`The ChatGPT channel failed a request from concierge:${sessionId} with ${code}. Agents ask ChatGPT Pro through it, so fix it for all of them: Thinkering's ChatGPT adapter (packages/adapters/src/chatgpt-browser.ts, chatgpt-subscription.ts), the real Chrome on the server (remote-box docs/chatgpt-browser.md), and the run receipt under /var/lib/thinkering/production/agents/chatgpt/. The session that built the channel is session:WzIsNDYyMiwxXQ.`});
  }catch{}
}
/** The Gemini channel's own faults go to the repair agent, which can read the page; a send waiting out a restart does not. */
function noteGeminiChannelFailure(error:unknown,sessionId:number,dispatchAttempt:number):void{
  if(dispatchAttempt<=1&&error instanceof ProviderDispatchError&&error.failureClass==='retryable')return;
  if(!(error instanceof ChatGptDispatchError)||['GEMINI_NOT_SENT','CAPABILITY_OWNER_LOST','CAPABILITY_OBSERVATION_ABORTED'].includes(error.evidence.code))return;
  try{
    recordRepairNotice(db,{key:`gemini-channel:${error.evidence.code}:${Math.floor(Date.now()/3_600_000)}`,kind:'chatgpt_channel',
      text:`The Gemini channel failed a request from concierge:${sessionId} with ${error.evidence.code}: ${error.evidence.message.slice(0,200)}. Sessions with provider gemini-web run through it: Thinkering's gemini-web-capabilities.ts and gemini-web-sender.ts, the server's signed-in Chrome (127.0.0.1:9333), and agents/gemini-web-runs.json beside the send receipts. Load the google-ai-chats skill.`});
  }catch{}
}
import type {RunResult} from './codex';
import {sessionInputEnvelope,sessionInputIdentityContext,sessionInputInstructions,sessionTurnContext} from './session-input-context';
import {passiveContextFor,passiveContextPrompt,passiveContextAttachments} from './session-passive-context';
import {thinkAloudInstructions} from './think-aloud-instructions';
import {INBOX_INSTRUCTIONS,markResultAnsweredByPost,minutesText,pebbleArrivalWaitMs,relayUnpostedAnswer} from './session-inbox';
import {shareArrivalWaitMs} from './inbox-producer-sources';
import {readClaudeCachedMessage,readCodexHistoryMessage,readClaudeHistory,readCodexHistory} from './provider-history';
import {ProviderHistoryPageClient} from './provider-history-page-client';
import {ATTENTION_INSTRUCTION,releaseFocusForPost,settleExitedProcessReport,topicPromptContext} from './session-topics';
import {getRunningTurnDispatchBoundary,parkRunningTurnAfterProviderFailure,recordPendingSignIn,reservePendingRunnerSignIn,clearPendingSignIn,pendingRunnerSignIn} from './state';
import {log,errorFields} from './log';
import {crowdingConfig,crowdingNotice,readCrowding,workIsHisToWaitOn} from './crowding';
import {attachedRecordingWords,transcriptionPrompt} from './transcription';
import {ProviderLoginManager} from './auth-login';
import {codexSignInState,codexAccountInUse} from './codex-device-login';
import {CodexAccountLogin} from './codex-account-login';
import {currentAccount,accountMemoryFallback,listProfiles,saveProfile,refreshClaudeAccount,setCodexAccountInUse,codexProfileSource,moveCodexAccountIntoUse,localCodexAccount,type ProviderAccount,type ProviderProfile,type ProviderKey} from './provider-accounts';
import {beginCodexAccountSwitch} from './codex-saved-login-renewal';
import {ClaudeAccountLogin} from './claude-account-login';
import {providerAccountUsage,scheduleProviderAccountUsageRefresh,usageRefreshing,type ProviderUsage} from './provider-account-usage';
import {accountReadingAt,accountReadingFresh,includedAllowanceWindows,markUncurrentAccountReadings} from './account-allowance-observation';
import {antigravityAuthView} from './provider-auth-read';
import {chooseAccountForTurn} from './provider-account-choice';
import {needClaudeSignInRenewal} from './signin-renewal';
import {claudeRunsFromOwnHomes,forgetClaudeHomeCheck,markClaudeHomeRefused,markClaudeHomeVerified,savedWorkAccountRooms,sharedClaudeHome,selectedClaudeHome,admitProvenClaudeWaitingTurn} from './provider-account-dispatch';
import {savedTurn,yieldBankedTurn} from './saved-work';
import {useCodexResetCredit} from './codex-reset-credit';
import {storedUsage,withResetAdvice,accountAvailability} from './provider-usage-forecast';
import {budgetBriefWithProviderRoom} from './provider-start-choice';
import type {ProviderAuthEphemera} from './provider-auth-ephemera';
import {MANAGED_CODEX,activateCredentials,claudeAccountWorks,claudeCredentialsAnswer,runningCodexTurns,externallyRunningCodexTurns,withLocalCodexAccountSwitch,releaseAuthHold,retainLocalCodexRollback,retainedLocalCodexRollback,LOCAL_CODEX_ROLLBACK_HOLD,type ActivationReport} from './provider-activation';
import {resumeBlockedParkedHeadTurns,releaseAuthHeldWork,observeExecutionChanges,executionChanged,codexAdmissionHeld} from './state';
import {activateRunnerCodexAccount} from './runner-provider-account-owner';
import {noticeTime,publishProviderFreeNotice} from './provider-free-notice';
import {accountHome,setRunnerAccountInUse,codexAccountIdForLabel} from './provider-accounts';
import {accountStateActor} from './account-state-actor';
import {providerRunnerTarget} from './provider-runner-target';
import {codexAccountWithRoomWhileInUseIsSpent,codexOpeningAccount,codexMoveRecentlyRefused,recordCodexMoveRefused,recordCodexMoveFailed} from './codex-account-move-target';
import {claudeAccountSelection,selectClaudeAccount} from './provider-account-selection';
import {claudeAccountCachedReset,clearClaudeAccountUsageAfterProof,clearCodexAccountUsage,releaseCodexUnboundUsageHeldWork,releaseUsageHeldWork,releaseProvenUsageHolds,usageAttempt,cachedUsageLimit} from './provider-usage';
import {isWritingSession,WRITING_SESSION_STANDING} from './session-roles';
import {readFileSync,realpathSync,writeFileSync} from 'node:fs';
import {providerOwnerEnvironment} from './provider-owner-environment';
import {installedRouterActionsPath} from './session-command-path';
import {pinCodexThreadHooks} from './hook-pins';
import {HostedClaudeCodeTransport,HostUnavailableError,claudeExecutable,executionDirectory,executionHostsEnabled,newExecutionId,streamJournal} from './execution-host-client';
import {RUNNER_SUPERVISOR,RunnerHostAccess} from './runner-host-access';
import {agentRunEnvironment} from './agent-run-tokens';
import {commitSessionIdentity} from './peer-identity';
import {recordExecutionExited,recordExecutionLaunched,recordLiveAdoption,releaseExecution,retainExecutionIntent,trackOpenHostedExecutionsOfTurn,type Adoption,type ExecutionRow} from './executions';

export type ProviderAuthView=Readonly<{provider:'claude-code'|'codex'|'antigravity';mode:'interactive'|'device'|'host-managed';pending:boolean;signInKeepsCurrent:true;pendingFor:string|null;pendingUrl:string|null;lastSignIn:{ok:boolean;detail:string|null}|null;message:string;signedIn?:boolean;checking?:boolean;account:ProviderAccount|null;profiles:readonly ProviderProfile[];usage:ProviderUsage|null}>;
/**
 * `detail` is one sentence for him about what actually happened, present only when
 * something went wrong. Without it the app could say only "Couldn't start", and a sign-in
 * that had been taken away by a restart was reported to him as a wrong code.
 */
export type ProviderAuthRefreshResult=Readonly<{status:'awaiting_code'|'awaiting_approval'|'completed'|'failed'|'no_pending_login';url?:string;userCode?:string|null;detail?:string;needsSignIn?:boolean;resumedTurnIds?:readonly number[];activation?:ActivationReport|null}>;

type RunnerSignInState={runner:string;operationId:string;profileId:string|null;status:string;url?:string;userCode?:string|null;account?:string;detail?:string};

const SIGN_IN_FAILURE_DETAIL:Record<string,string>={
  no_url_before_timeout:'The sign-in tool did not produce a link. Nothing changed.',
  cli_exited:'The sign-in tool stopped before it could show a link. Nothing changed.',
  superseded:'Another sign-in for this provider started, so this one was dropped.',
};

type CanvasSpeechContext={kind:'argument-map-speech';boardId:string;boardTitle:string;pageId:string;priorObservationSessionId?:string;segments?:Array<{text:string;spokenAt:string}>};

function canvasSpeechContext(input:AcceptedSessionInput):CanvasSpeechContext|null {
  const body=JSON.parse(input.payload_json),payload=input.kind==='create'?body.firstInput:body;
  return payload?.canvasContext?.kind==='argument-map-speech'?payload.canvasContext:null;
}

function sameCanvasSpeechTurn(input:AcceptedSessionInput,turnId:number):boolean {
  return canvasSpeechTurnJoiner(turnId)(input);
}

/**
 * The run's own admission rule, read once per run: a turn opened by Canvas speech takes only
 * speech from the same board and page; any other turn takes any message. Asked for every waiting
 * message before its queued turn is withdrawn (releaseEarlierWaitingInputs, releaseWaitingInputs),
 * because a message withdrawn and then refused was re-queued on every later send
 * (docs/incidents/2026-11-02-think-aloud-send-requeued-every-waiting-return.md).
 */
function canvasSpeechTurnJoiner(turnId:number):(input:AcceptedSessionInput)=>boolean {
  const opening=acceptedInputForTurn(turnId),active=opening?canvasSpeechContext(opening):null;
  const openingContext=new Set(opening?passiveContextFor(opening).map(context=>context.id):[]);
  return input=>{
    const incoming=canvasSpeechContext(input);
    if(!incoming&&!active)return true;
    if(!incoming||!active||incoming.boardId!==active.boardId||incoming.pageId!==active.pageId)return false;
    // Application context is fixed when the provider turn starts. A later saved note
    // cannot be added to a same-page steering message without becoming stale/missing.
    return passiveContextFor(input).every(context=>openingContext.has(context.id));
  };
}

function canvasSpeechApplicationContext(input:AcceptedSessionInput,runId:string,sessionId:number):string|null {
  const context=canvasSpeechContext(input);
  if(!context)return null;
  return thinkAloudInstructions({identity:sessionInputIdentityContext(input,runId),context,
    sessionAddress:`${process.platform==='darwin'?'mac':'concierge'}:${sessionId}`,agentSource:`X-Concierge-Agent-Source: ${input.id} ${runId}`,
    capabilitySocket:'/run/thinkering/session-capabilities.sock',viaSsh:process.platform==='darwin',
    // On the server and on a runner the release's helper picks thnkr.ing's socket or network entrance.
    ...(process.platform==='darwin'?{}:{capabilityCommand:'thinkering -s'})});
}

export class SessionExecutionHost {
  private draining=false;
  private resolveDrainStarted:()=>void=()=>{};
  private readonly drainStarted=new Promise<void>(resolve=>{this.resolveDrainStarted=resolve;});
  beginDrain(){if(this.draining)return;this.draining=true;this.resolveDrainStarted();}
  private readonly codexProcessAudits=new Set<number>();
  private readonly historyPages=new ProviderHistoryPageClient();
  private readonly stopCodexWindows:()=>void;
  // Thinkering's ChatGPT capability verifies every call by asking this owner for the run's receipt,
  // so a ChatGPT run taken back at startup is followed only once the owner's request API answers.
  // Following it earlier (adoption runs before the API starts) was refused as unverifiable and ended
  // a still-running ChatGPT answer as an error (live check, 2026-10-09 7:26 PM).
  private ownerServingNow:()=>void=()=>{};
  private readonly ownerServing=new Promise<void>(resolve=>{this.ownerServingNow=resolve;});
  /** Called by each composition once its owner request API is listening. */
  markOwnerServing(){this.ownerServingNow();}
  readonly owner:SessionOwner;
  readonly capabilityClient:SessionCapabilityClient|null;
  private readonly providerLoginManager:ProviderLoginManager;
  private readonly testCodexClients=new DedicatedCodexTestClients();
  // Native thread/start subscribes its connection. Keep that connection so an idle
  // successor is not unloaded between construction and its exact selected admission.
  private readonly custodyCodexClients=new Map<number,CodexAppServerClientLike & {close():Promise<void>}>();
  private readonly codexLogin:CodexAccountLogin;
  private readonly claudeLogin:ClaudeAccountLogin;
  // One Codex switch at a time: two moves sharing one restart would undo in the wrong order.
  private codexSwitching=false;
  /** An account a move to just failed is not tried again for this long, so a dead login costs one restart, not one a minute. */
  private readonly stopCodexMoves:()=>void;
  // How the last sign-in that finished on its own ended, for the screen that waited on it.
  private readonly lastSignIn=new Map<ProviderKey,{ok:boolean;detail:string|null}>();
  private readonly runnerSignIns=new Map<ProviderKey,RunnerSignInState>();
  constructor(readonly options:{instanceId:string;registry:ActiveTurnDispatchRegistry;providers:Partial<Record<ProviderId,AgentProvider>>;defaultCwd:string;wake():void;history?:SessionOwnerRuntime['history'];sources?:SessionOwnerRuntime['sources'];capabilitySocket?:string;capabilityClient?:SessionCapabilityClient;thesaurusContext?:(text:string,author:string)=>Promise<string>;findForks?(pin:NativeForkPin):Promise<string[]>;providerSessionBound?(providerThreadUuid:string):Promise<void>;claudeAuthRefreshCommand?:string;custodyClientFactory?:()=>CodexAppServerClientLike & {close():Promise<void>};custodyObserveProcesses?:(threadId:string)=>Promise<CodexLeftoverProcess[]>}) {
    installCodexCustodyForwardPolicy();
    for(const provider of ['codex','claude-code'] as const)if(providerRunnerTarget(provider))setRunnerAccountInUse(provider,null);
    for(const provider of ['codex','claude-code'] as const){
      const pending=pendingRunnerSignIn(provider);
      if(pending)this.runnerSignIns.set(provider,{runner:pending.runner,operationId:pending.operationId,profileId:pending.profileId,status:'starting'});
    }
    // Codex work moves to an account with room by itself, as Claude's does (Tejas, 2026-10-08, capture
    // f48861f1: "Can we extend the same Claude code automation for account switching here to Codex too").
    // Checked whenever work stops or starts and once a minute, since a usage reading can arrive between.
    const detach=observeExecutionChanges(()=>void this.moveCodexOffSpentAccount());
    const timer=setInterval(()=>void this.moveCodexOffSpentAccount(),60_000);
    this.stopCodexMoves=()=>{detach();clearInterval(timer);};
    this.capabilityClient=options.capabilityClient??(thinkeringConfigured(options.capabilitySocket)?new SessionCapabilityClient({socketPath:options.capabilitySocket}):null);
    // A device login completes in the browser with nothing to send back, so the
    // process exiting is the only signal that credentials changed. Activation
    // belongs here too, or the new account would sit on disk unused.
    this.providerLoginManager=new ProviderLoginManager({onUnattendedCompletion:provider=>{
      void (provider==='codex'?this.codexLogin.completed():this.finishClaudeSignIn())
        .catch(error=>{log('warn','auth_activation_failed',{provider,...errorFields(error)});});
    },onPendingChanged:(provider,expiresAtMs)=>{
      // A sign-in he has started becomes work in progress the drain can see, so an update
      // waits for it instead of discarding it while he is fetching the code.
      if(expiresAtMs===null)clearPendingSignIn(provider);
      else recordPendingSignIn(provider,this.options.instanceId,expiresAtMs);
    }});
    // A Codex sign-in lands in a home of its own and is only then put in use, so the
    // account already here keeps its token instead of being deleted by the login.
    this.codexLogin=new CodexAccountLogin(this.providerLoginManager,async home=>{
      const result=await this.putCodexAccountInUse(join(home,'auth.json'));
      this.lastSignIn.set('codex',{ok:result.status==='completed',detail:result.status==='completed'?null:result.detail??null});
    });
    // A Claude sign-in lands in a folder of its own too, and is filed under whoever it
    // turned out to be, so the login every Claude session here runs on is never replaced.
    this.claudeLogin=new ClaudeAccountLogin(this.providerLoginManager);
    // Codex signs itself in over its own API and keeps the token it obtained, so there is
    // nothing here to activate — only parked work to release once the account is usable.
    this.owner=new SessionOwner({wake:options.wake,available:provider=>isWebChat(provider)?!!this.capabilityClient:!!options.providers[provider]&&options.providers[provider]!.capabilities?.send!==false,
      steer:input=>this.steer(input),stop:async(session,turn)=>{const stopped=options.registry.requestSessionStop(session,turn);if(!stopped.matched)return false;await stopped.completion;return true;},
      prepareCodexTestConnectionLoss:(session,turn)=>this.prepareTestCodexConnectionLoss(session,turn),
      codexTestConnectionLoss:(session,turn,binding)=>this.loseTestCodexConnection(session,turn,binding),
      safeStop:async(session,turn)=>{const stopped=options.registry.requestSafeSessionCancellation(session,turn);if(!stopped.matched)return false;await stopped.completion;return true;},
      capabilities:session=>this.capabilities(session),
      readJournalEntry:this.capabilityClient?root=>this.capabilityClient!.readJournalEntry(root):undefined,
      saveCaptureNote:this.capabilityClient?input=>this.capabilityClient!.saveCaptureNote(input):undefined,
      history:options.history??((session,cursor,limit)=>this.history(session,cursor,limit)),
      projectedHistory:options.history||Object.entries(options.providers).some(([provider,value])=>
        (provider==='codex'||provider==='claude-code')&&value?.history!==
          (provider==='codex'?readCodexHistory:readClaudeHistory))?undefined:((session,operation,cursor,limit,after,want)=>
        this.historyPages.request({operation,sessionId:`concierge:${session.id}`,cwd:this.cwd(session),cursor,limit,after,want})),
      historyMessage:(session,messageId,turnId)=>this.historyMessage(session,messageId,turnId),
      detail:(session,key)=>this.detail(session,key),artifact:(session,id)=>this.artifact(session,id),
      bind:this.capabilityClient?((session,operation,reference)=>this.capabilityClient!.bind({operationId:operation.id,sessionId:`concierge:${session.id}`,bindingGeneration:session.binding_generation??1,reference})):undefined,
      fork:(_session,operation)=>{enqueueSessionInput(operation.id);},recover:(session,operation,inspectErroredChatGpt)=>this.recover(session,operation,inspectErroredChatGpt),
      requeueProvenUnsentChatGpt:(session,operation)=>this.requeueProvenUnsentChatGpt(session,operation),
      recoverCustodySuccessor:async input=>{
        const retained=custodySuccessor(`report-back:${input.requestId}`);
        const existing=retained?this.custodyCodexClients.get(retained.successor_session_id):null;
        if(existing)return recoverCustodySuccessor(input,existing,this.options.custodyObserveProcesses);
        const selected=getAcceptedSessionInput(`report-back:${input.requestId}`);
        const source=selected?getSessionById(selected.session_id):null;
        const client=this.custodyClient(source?sessionMetadata(source).providerRunner:undefined);
        let keep=false;
        try{
          const result=await recoverCustodySuccessor(input,client,this.options.custodyObserveProcesses);
          if(result.state==='constructed'&&retained?.construction_intended_at==null){this.custodyCodexClients.set(result.successor_session_id,client);keep=true;}
          return result;
        }finally{if(!keep)await client.close();}
      },
      requeueProvenUnacknowledgedCodex:(session,operation,input)=>this.requeueProvenUnacknowledgedCodex(session,operation,input),
      proveRejectedChatGptAttachment:(session,operation)=>this.proveRejectedChatGptAttachment(session,operation),
      auth:{ephemera:()=>this.authEphemera(),refreshEphemera:()=>this.refreshAuthEphemera(),status:(fresh?:boolean)=>this.providerAuthStatus(fresh===true),start:(provider,profileId,longLivedAccount)=>this.startProviderAuthRefresh(provider,profileId,longLivedAccount),complete:(provider,code)=>this.completeProviderAuthRefresh(provider,code),
        chooseClaudeLaunch,
        saveProfile:(provider,label)=>this.saveProviderAuthProfile(provider,label),switchProfile:(provider,profileId)=>this.switchProviderAuthProfile(provider,profileId),
        useResetCredit:(provider,account)=>this.useProviderResetCredit(provider,account),
        retryHeldUsage:()=>this.retryHeldUsage()},
      sources:options.sources??(this.capabilityClient?{search:input=>this.capabilityClient!.searchSources(input),context:input=>this.capabilityClient!.sourceContext(input),import:input=>this.capabilityClient!.importSource(input),proof:input=>this.capabilityClient!.sourceSearchProof(input),history:input=>this.capabilityClient!.sourceHistory(input),historyMessage:input=>this.capabilityClient!.sourceHistoryMessage(input),refresh:()=>this.capabilityClient!.refreshSources()}:undefined)},options.defaultCwd);
    // Each change to a Codex conversation's history tops up its kept window off the owner loop.
    this.stopCodexWindows=onCodexHistoryChanged((sessionId,thread)=>this.historyPages.prepareCodexWindow(sessionId,thread));
  }
  private custodyClient(retainedRunner?:string|null){
    return custodyConnection(this.options.custodyClientFactory?.()??ownerCodexAppServerClient({
      relayRunner:retainedRunner===undefined?codexRelayRunner():retainedRunner,manageDaemon:false,protectedRelay:true}));
  }
  private prepareTestCodexConnectionLoss(sessionId:number,turnId:number) {
    const turn=db.query(`SELECT status,dispatch_attempt,owner_instance_id,stop_requested_at FROM turns WHERE id=? AND session_id=?`).get(turnId,sessionId) as
      {status:string;dispatch_attempt:number;owner_instance_id:string|null;stop_requested_at:string|null}|null;
    const execution=db.query(`SELECT execution_id FROM executions WHERE turn_id=? AND dispatch_attempt=?
      AND supervisor='codex-daemon' AND state IN ('intended','live') AND coordinator_instance_id=?
      ORDER BY created_at_ms DESC LIMIT 1`).get(turnId,turn?.dispatch_attempt??-1,this.options.instanceId) as {execution_id:string}|null;
    const tracked=this.testCodexClients.get(turnId);
    const generation=tracked?.client.activeGeneration;
    if(!turn||turn.status!=='running'||turn.stop_requested_at||turn.owner_instance_id!==this.options.instanceId||!execution||!tracked
      ||tracked.executionId!==execution.execution_id||tracked.dispatchAttempt!==turn.dispatch_attempt||generation===null||generation===undefined
      ||!Number.isSafeInteger(generation)||tracked.faultDeadlineMs<=Date.now())return null;
    return {executionId:execution.execution_id,dispatchAttempt:turn.dispatch_attempt,generation,faultDeadlineMs:tracked.faultDeadlineMs};
  }
  private async loseTestCodexConnection(sessionId:number,turnId:number,binding:{executionId:string;dispatchAttempt:number;generation:number;faultDeadlineMs:number}):Promise<"observed"|"stale"> {
    const current=this.prepareTestCodexConnectionLoss(sessionId,turnId);
    if(!codexTestFaultBindingMatches(binding,current))return 'stale';
    const tracked=this.testCodexClients.get(turnId)!;
    return tracked.client.loseConnectionGeneration(binding.generation);
  }
  private runnerAuthTarget(provider:ProviderKey):string|null{
    return providerRunnerTarget(provider);
  }
  private restoreRunnerSignIn(provider:ProviderKey):RunnerSignInState|null{
    const known=this.runnerSignIns.get(provider);if(known)return known;
    const pending=pendingRunnerSignIn(provider);if(!pending)return null;
    const restored={runner:pending.runner,operationId:pending.operationId,profileId:pending.profileId,status:'starting'};
    this.runnerSignIns.set(provider,restored);return restored;
  }
  private async finishRunnerSignIn(provider:ProviderKey,answer:any):Promise<ProviderAuthRefreshResult>{
    const operation=this.restoreRunnerSignIn(provider);
    if(!operation||answer?.status!=='completed'||typeof answer.account!=='string')return {status:'failed',detail:'The runner did not confirm a completed sign-in.'};
    const account=answer.account as string;
    // A long-lived sign-in adds to the account's home. It is not a switch: the account in use stays.
    if(answer.longLived===true){
      for(const home of claudeAccountFolders(account))forgetClaudeHomeCheck(home);
      this.lastSignIn.set(provider,{ok:true,detail:`${account} now has a one-year sign-in on runner ${operation.runner}.`});
      this.runnerSignIns.delete(provider);clearPendingSignIn(provider);
      releaseUsageHeldWork(provider,'owner_switch');
      void scheduleProviderAccountUsageRefresh().catch(()=>{});
      return {status:'completed',detail:`${account} now has a one-year sign-in on runner ${operation.runner}.`,
        resumedTurnIds:this.resumeParkedWorkAfterAuthRefresh(provider)};
    }
    if(provider==='codex'){
      let activation:ActivationReport;
      try{
        const result=await activateRunnerCodexAccount(operation.runner,account,`activate:${operation.operationId}`) as any;
        activation={status:result?.status==='applied'?'applied':result?.status==='deferred'?'deferred':'failed',detail:String(result?.detail??'')};
      }catch(error){activation={status:'failed',detail:'The runner account was saved, but Codex could not be switched on the runner.'};log('warn','runner_codex_activation_failed',{error_name:(error as Error)?.name??'Error'});}
      const activated=activation.status==='applied';
      this.lastSignIn.set(provider,{ok:activated,detail:activated?null:activation.detail||'The runner saved the account, but could not confirm that Codex switched to it.'});
      if(activated){
        // I2 (2026-11-22 review): a runner-side sign-in completion is also an operator switch.
        // Route through the actor so the stale runner-identity lag cannot overwrite it and so
        // held work releases on the newly signed-in login, not on the next probe cycle.
        await accountStateActor.operatorSwitched('codex',{id:codexAccountIdForLabel(account)??account,label:account});
        releaseUsageHeldWork(provider,'owner_switch');
        void scheduleProviderAccountUsageRefresh().catch(()=>{});
        this.resumeParkedWorkAfterAuthRefresh(provider);
      }
      this.runnerSignIns.delete(provider);clearPendingSignIn(provider);
      return {status:activated?'completed':'failed',detail:activated?`Codex on runner ${operation.runner} now uses ${account}.`:activation.detail,
        activation,resumedTurnIds:activated?[]:undefined};
    }
    const expected=operation.profileId?this.claudeProfile(operation.profileId)?.label??null:null;
    if(expected&&expected!==account){
      this.lastSignIn.set(provider,{ok:false,detail:`That signed in ${account}, not ${expected}. ${account} is kept on runner ${operation.runner}; nothing was selected.`});
      this.runnerSignIns.delete(provider);clearPendingSignIn(provider);
      return {status:'failed',detail:this.lastSignIn.get(provider)?.detail};
    }
    const profileId=`runner-${createHash('sha256').update(account).digest('hex').slice(0,16)}`;
    selectClaudeAccount(profileId,account);
    // I2 (2026-11-22 review): see the Codex branch above — a Claude sign-in completion is an
    // operator switch and needs the same actor contract and held-work release.
    await accountStateActor.operatorSwitched('claude-code',{id:profileId,label:account});
    releaseUsageHeldWork(provider,'owner_switch');
    this.lastSignIn.set(provider,{ok:true,detail:`${account} is saved on runner ${operation.runner}.`});
    this.runnerSignIns.delete(provider);clearPendingSignIn(provider);
    void scheduleProviderAccountUsageRefresh().catch(()=>{});
    return {status:'completed',detail:`${account} is saved on runner ${operation.runner} and selected for new Claude turns.`,
      resumedTurnIds:this.resumeParkedWorkAfterAuthRefresh(provider)};
  }
  private async refreshRunnerSignIn(provider:ProviderKey):Promise<void>{
    const operation=this.restoreRunnerSignIn(provider);if(!operation)return;
    try{
      const answer=await runnerMachineCall<any>(operation.runner,'accounts.signin.status',{operationId:operation.operationId});
      if(!answer||typeof answer.status!=='string')return;
      this.runnerSignIns.set(provider,{...operation,...answer});
      if(answer.status==='completed')await this.finishRunnerSignIn(provider,answer);
      else if(['failed','interrupted','not_found'].includes(answer.status)){
        this.lastSignIn.set(provider,{ok:false,detail:answer.detail??'The runner sign-in ended before it could be completed. Start it again.'});
        this.runnerSignIns.delete(provider);clearPendingSignIn(provider);
      }
    }catch(error){log('warn','runner_signin_status_unavailable',{provider,runner:operation.runner,error_name:(error as Error)?.name??'Error'});}
  }
  private async startRunnerSignIn(provider:ProviderKey,profileId?:string|null,longLivedAccount?:string|null):Promise<ProviderAuthRefreshResult>{
    const runner=this.runnerAuthTarget(provider);if(!runner)return {status:'failed',detail:'No runner is configured for this provider.'};
    if(this.restoreRunnerSignIn(provider))return {status:'failed',detail:'A sign-in is already waiting on the runner. Refresh the Accounts page to continue it.'};
    const operationId=`signin:${randomUUID()}`;
    const operation:RunnerSignInState={runner,operationId,profileId:profileId??null,status:'starting'};
    if(!reservePendingRunnerSignIn(provider,this.options.instanceId,Date.now()+10*60_000,{runner,operationId,profileId}))
      return {status:'failed',detail:'This machine is installing an update. No sign-in started; try again after the update finishes.'};
    this.runnerSignIns.set(provider,operation);
    try{
      const answer=await runnerMachineCall<any>(runner,'accounts.signin.start',{operationId,provider,
        ...(longLivedAccount?{kind:'long-lived',account:longLivedAccount}:{})});
      if(!answer||typeof answer.status!=='string')throw new Error('The runner returned no sign-in outcome.');
      this.runnerSignIns.set(provider,{...operation,...answer});
      if(answer.status==='completed')return await this.finishRunnerSignIn(provider,answer);
      if(answer.status==='awaiting_approval')return {status:'awaiting_approval',url:answer.url,userCode:answer.userCode};
      if(answer.status==='awaiting_code')return {status:'awaiting_code',url:answer.url};
      this.lastSignIn.set(provider,{ok:false,detail:answer.detail??'The runner could not start sign-in.'});
      this.runnerSignIns.delete(provider);clearPendingSignIn(provider);
      return {status:'failed',detail:answer.detail??'The runner could not start sign-in.'};
    }catch(error){
      // The request may have reached the runner even when its reply was lost. Keep the same
      // durable operation ID so refresh/status can recover it without starting a second login.
      this.runnerSignIns.set(provider,{...operation,status:'unknown'});
      log('warn','runner_signin_start_failed',{provider,runner,error_name:(error as Error)?.name??'Error'});
      return {status:'failed',detail:'The runner could not confirm whether sign-in started. Refresh the Accounts page before trying again.'};
    }
  }
  private async completeRunnerSignIn(provider:ProviderKey,code:string):Promise<ProviderAuthRefreshResult>{
    const operation=this.restoreRunnerSignIn(provider);
    if(!operation)return {status:'no_pending_login',detail:'This runner sign-in is no longer waiting. Start it again.'};
    try{
      const status=await runnerMachineCall<any>(operation.runner,'accounts.signin.status',{operationId:operation.operationId});
      if(status?.status==='completed')return this.finishRunnerSignIn(provider,status);
      if(status?.status==='interrupted'||status?.status==='not_found'){
        this.runnerSignIns.delete(provider);clearPendingSignIn(provider);
        return {status:'no_pending_login',detail:'This runner sign-in ended before the code was submitted. Start it again.'};
      }
      if(status?.status!=='awaiting_code'||provider!=='claude-code')
        return {status:'no_pending_login',detail:'The runner is not waiting for a pasted sign-in code.'};
      this.runnerSignIns.set(provider,{...operation,...status,status:'completing'});
      const answer=await runnerMachineCall<any>(operation.runner,'accounts.signin.complete',{operationId:operation.operationId,code});
      if(answer?.status==='completed')return this.finishRunnerSignIn(provider,answer);
      if(answer?.status==='awaiting_code')return {status:'awaiting_code',url:answer.url};
      this.lastSignIn.set(provider,{ok:false,detail:answer?.detail??'The runner did not accept that sign-in code.'});
      this.runnerSignIns.delete(provider);clearPendingSignIn(provider);
      return {status:'failed',detail:answer?.detail??'The runner did not accept that sign-in code.'};
    }catch(error){
      log('warn','runner_signin_complete_failed',{provider,runner:operation.runner,error_name:(error as Error)?.name??'Error'});
      return {status:'failed',detail:'The runner could not confirm the sign-in code outcome. Refresh the Accounts page before trying again.'};
    }
  }
  /** What Codex itself last said about its sign-in; see codexSignInState. */
  private codexSignIn:'signed-in'|'signed-out'|'unknown'='unknown';
  /** Private control answer: never reads credentials, usage, SQLite or the filesystem. */
  authEphemera():ProviderAuthEphemera {
    const remoteCodex=this.runnerSignIns.get('codex'),remoteClaude=this.runnerSignIns.get('claude-code');
    return {observedAtMs:Date.now(),checking:this.providerAuthCheck!==null,usageRefreshing:usageRefreshing(),codexSignIn:this.codexSignIn,
      antigravityAccount:currentAccount('antigravity'),
      accountFallback:{codex:accountMemoryFallback('codex'),'claude-code':accountMemoryFallback('claude-code')},
      codexPending:remoteCodex?['starting','awaiting_approval','completing','unknown'].includes(remoteCodex.status):this.codexLogin.hasPending(),
      claudePending:remoteClaude?['starting','awaiting_code','completing','unknown'].includes(remoteClaude.status):this.claudeLogin.hasPending(),
      claudePendingFor:remoteClaude?.profileId??this.claudeLogin.pendingFor(),claudePendingUrl:remoteClaude?.url??this.claudeLogin.pendingUrl(),
      lastSignIn:{codex:this.lastSignIn.get('codex')??null,'claude-code':this.lastSignIn.get('claude-code')??null}};
  }
  private providerAuthView(provider:ProviderKey):ProviderAuthView{
    let mark=performance.now();
    const step=(name:string)=>{const now=performance.now();this.authViewSteps[name]=Math.round(now-mark);mark=now;};
    const remoteRunner=this.runnerAuthTarget(provider);
    const defaultAccount=currentAccount(provider);step('current_account_ms');
    const selection=provider==='claude-code'?claudeAccountSelection():null;step('selection_ms');
    const saved=remoteRunner?[]:listProfiles(provider);step('list_profiles_ms');
    // Where accounts have homes of their own, the main folder's login is a terminal's and is never
    // offered: agents never run on it, so a hand sign-in there cannot displace theirs.
    const ownHomes=provider==='claude-code'&&claudeRunsFromOwnHomes();step('own_homes_ms');
    let profiles=provider==='claude-code'&&ownHomes
      ?saved.map(profile=>({...profile,current:selection?.profileId===profile.id}))
      :provider==='claude-code'&&defaultAccount
      ?[{id:'default',label:defaultAccount.label,detail:defaultAccount.detail,current:!selection||selection.profileId==='default',signedIn:true},
        ...saved.filter(profile=>profile.label!==defaultAccount.label).map(profile=>({...profile,current:selection?.profileId===profile.id}))]
      :saved;
    let account=provider==='claude-code'&&ownHomes
      ?profiles.find(profile=>profile.current)??null
      :provider==='claude-code'&&selection&&selection.profileId!=='default'
      ?profiles.find(profile=>profile.id===selection.profileId)??defaultAccount:defaultAccount;
    const runnerSignIn=this.runnerSignIns.get(provider);
    const signInPending=runnerSignIn?['starting','awaiting_code','awaiting_approval','completing'].includes(runnerSignIn.status)
      :provider==='codex'?this.codexLogin.hasPending():this.claudeLogin.hasPending();
    // A sign-in Codex refused shows as signed out, on the account in use and on any kept
    // account whose usage reading was refused, so the row offers "Sign in again".
    // Each account row carries what a reset would do for it right now (provider-reset-facts.ts).
    const stored=providerAccountUsage(provider);
    const usage=stored?markUncurrentAccountReadings(provider,withResetAdvice(provider,stored)):null;step('usage_ms');
    if(this.runnerAuthTarget(provider)){
      const selectedLabel=selection?.label??usage?.accounts.find(item=>item.current)?.label??null;
      profiles=(usage?.accounts??[]).map(item=>({id:`runner-${createHash('sha256').update(item.label).digest('hex').slice(0,16)}`,
        label:item.label,detail:item.problem,current:item.label===selectedLabel,signedIn:item.signedOut!==true}));
      const active=profiles.find(item=>item.current);
      account=active?{id:active.id,label:active.label,detail:active.detail}:null;
    }
    const refused=new Set((usage?.accounts??[]).filter(entry=>entry.signedOut).map(entry=>entry.label));
    const brokenInUse=provider==='codex'&&this.codexSignIn==='signed-out';
    // The Codex login in use lives in the agents' own home, not in a kept account's folder, so it
    // had no row of its own and nothing on the page said "in use" (2026-10-07). It gets one.
    const listed=provider==='codex'&&account&&!profiles.some(profile=>profile.current)
      ?[{id:'in-use',label:account.label,detail:account.detail,current:true,signedIn:true},...profiles.filter(profile=>profile.label!==account.label)]
      :profiles;
    const checked=listed.map(profile=>({...profile,signedIn:profile.signedIn!==false&&!refused.has(profile.label)&&!(brokenInUse&&profile.current)}));
    if(provider==='codex'&&account)return {provider,mode:'device',pending:signInPending,signInKeepsCurrent:true,pendingFor:null,pendingUrl:runnerSignIn?.url??null,
      lastSignIn:this.lastSignIn.get(provider)??null,
      message:brokenInUse||refused.has(account.label)?`Codex on this machine is signed out: the sign-in for ${account.label} stopped working. Sign in again to run Codex work here.`:'',
      signedIn:!(brokenInUse||refused.has(account.label)),account,profiles:checked,usage};
    return {provider,mode:provider==='codex'?'device':'interactive',
      pending:signInPending,
      // A signed-in account is kept before anything replaces it. A surface talking to an
      // older build sees this absent and warns him first, and stops once this is live.
      signInKeepsCurrent:true,
      // Which account's row a waiting sign-in belongs to, so a reloaded page puts the code
      // box back under the account he pressed rather than under "another account".
      pendingFor:provider==='claude-code'?runnerSignIn?.profileId??this.claudeLogin.pendingFor():null,
      // The page that sign-in is waiting on, so a page that lost the answer to its press (a reload,
      // or a read that raced the start) can still open it; the Mac's browser agent was left with a
      // code box and no link on 2026-10-08. It goes only to the authenticated Accounts read.
      pendingUrl:provider==='claude-code'?runnerSignIn?.url??this.claudeLogin.pendingUrl():null,
      // A Codex sign-in finishes in the browser, so its refusal can only reach him here.
      lastSignIn:this.lastSignIn.get(provider)??null,
      message:account?(provider==='claude-code'?this.claudeInUseSentence(account.label,usage):'')
        :ownHomes?'No Claude account is selected for agents on this machine. Sign in to one or switch to one below.'
        :`This machine has no ${providerDisplayName(provider)??provider} account yet.`,
      account,profiles:checked,usage};
  }
  /**
   * Nothing while the account he chose is the one in use: the row's "in use" tag already says so, and
   * his own choice read back to him is not news (Tejas, 2026-10-08). When it is at its limit, where new
   * work runs until it resets, because without that he could not tell a switch that went wrong from
   * the automatic move to an account with room (2026-10-07).
   */
  private claudeInUseSentence(chosen:string,usage:ReturnType<typeof providerAccountUsage>):string{
    const cached=claudeAccountCachedReset(chosen,null,"any-work");
    if(cached)return `Claude last refused work on ${chosen} until ${noticeTime(db,cached)}. If you have reset its allowance, press Refresh to try the waiting work now.`;
    const reading=usage?.accounts.find(item=>item.label===chosen);
    if(!usage||!reading||!accountReadingFresh('claude-code',usage,reading))return '';
    const full=includedAllowanceWindows('claude-code',reading).filter(window=>window.usedPercent>=100&&window.resetsAt);
    if(!full.length)return '';
    const until=Math.max(...full.map(window=>Date.parse(window.resetsAt!)));
    const other=usage.accounts.find(item=>item.label!==chosen&&accountReadingFresh('claude-code',usage,item)
      &&includedAllowanceWindows('claude-code',item).length>0
      &&includedAllowanceWindows('claude-code',item).every(window=>window.usedPercent<100));
    const when=noticeTime(db,until);
    return other
      ?`${chosen}'s included Claude allowance is fully used until ${when}. A fresh allowance reading shows ${other.label} has included room; new Claude work checks launch eligibility when requested.`
      :`${chosen}'s included Claude allowance is fully used until ${when}, and no other account has confirmed included room. New Claude work checks again before routing.`;
  }
/**
   * The account list, answered from what this machine last knew, with the checks run behind it.
   * Every open of Accounts used to wait for a fresh sign-in check and usage reading on both
   * machines first, 6 to 18 seconds each on 2026-10-07, so the page sat empty for up to a minute:
   * "Why are we like not caching things ... so I don't have to wait for like a minute, every single
   * time I open this page". Now an ordinary read returns at once, marked `checking` while a check
   * runs, and the page asks once more with `fresh` to start a new check. A `fresh` read used to
   * wait for that check too, 11 to 20 seconds around a sign-in on 2026-11-03 (the Claude and
   * Codex sign-in checks and the usage reading), so it now also answers at once, marked
   * `checking`, and the page reads again until no row says `checking`. One check at a time is
   * shared by every reader.
   */
  async refreshAuthEphemera():Promise<ProviderAuthEphemera>{
    this.checkProviderAuth(true);
    for(const provider of ['codex','claude-code'] as const)void this.refreshRunnerSignIn(provider);
    return this.authEphemera();
  }
  private checkProviderAuth(fresh=false):void{
    const recent=Date.now()-this.providerAuthCheckedAt<30_000;
    if(this.providerAuthCheck){
      if(fresh){
        const current=this.providerAuthCheck;
        const forced=scheduleProviderAccountUsageRefresh(true).catch(()=>{});
        this.trackProviderAuthCheck(Promise.all([current,forced]));
      }
      return;
    }
    if(!fresh&&recent)return;
    this.trackProviderAuthCheck(Promise.all([
      providerRunnerTarget('claude-code')?Promise.resolve():refreshClaudeAccount(),
      providerRunnerTarget('codex')?Promise.resolve():codexSignInState().then(answer=>{this.codexSignIn=answer.state;if(answer.state==='signed-in')setCodexAccountInUse(answer);}).catch(()=>{}),
      scheduleProviderAccountUsageRefresh(fresh).catch(()=>{})]));
  }
  private trackProviderAuthCheck(work:Promise<unknown>):void{
    const check=work.then(()=>undefined,()=>undefined);
    this.providerAuthCheck=check;
    void check.then(()=>{
      if(this.providerAuthCheck!==check)return;
      this.providerAuthCheck=null;
      this.providerAuthCheckedAt=Date.now();
    });
  }
  private async providerAuthStatus(fresh=false):Promise<readonly ProviderAuthView[]>{
    this.checkProviderAuth(fresh);
    const checking=this.providerAuthCheck!==null;
    // Reading the list never copies a login. It used to snapshot the Codex login in use into
    // a kept home on every read, which is a second copy of one renewal key.
    const accounts=(['claude-code','codex'] as const).map(provider=>{
      // The Accounts page waits on this read, so a slow one names its own steps: on 2026-10-08 it took
      // ~10 s a read and finding why took a system-call trace.
      const started=performance.now();this.authViewSteps={};
      const view=this.providerAuthView(provider);
      const total=Math.round(performance.now()-started);
      if(total>=500)log('warn','provider_auth_view_slow',{provider,total_ms:total,fresh,...this.authViewSteps});
      return {...view,checking};
    });
    return [...accounts,antigravityAuthView(this.authEphemera())];
  }
  private providerAuthCheck:Promise<void>|null=null;
  private authViewSteps:Record<string,number>={};
  private providerAuthCheckedAt=0;
  /**
   * Spends one banked reset on a named account, then reads that account again.
   *
   * Reading straight afterwards is what makes his screen the confirmation: the bars drop to
   * the reset state and the offer disappears, so nothing has to announce what happened.
   * Only Codex grants these; Claude has nothing of the kind to spend.
   */
  private async useProviderResetCredit(provider:string,account:string){
    if(provider!=='codex')throw new ProviderCapabilityUnavailableError('auth','This provider does not grant allowance resets.');
    const runner=this.runnerAuthTarget('codex');
    let outcome=runner
      ?await runnerMachineCall<any>(runner,'accounts.codex.resetCredit',{account,operationId:`owner-reset:${randomUUID()}`})
      :await useCodexResetCredit(account);
    if(outcome.status==='used'&&outcome.accountId&&outcome.verifiedReadStartedAtMs){
      try {
        const cleared=clearCodexAccountUsage(outcome.accountId,outcome.verifiedReadStartedAtMs);
        if(cleared){
          if(currentAccount('codex')?.id===outcome.accountId){releaseCodexUnboundUsageHeldWork(outcome.accountId);this.options.wake();}
        } else outcome={...outcome,status:'redeemed',detail:'The reset was redeemed, but a newer refusal prevents confirming launch availability. Work remains held.'};
      } catch(error) {
        log('error','codex_reset_cache_clear_failed',errorFields(error));
        outcome={...outcome,status:'redeemed',detail:'The reset was redeemed, but recovery could not be confirmed. Work remains held.'};
      }
    }
    if(outcome.status==='used'||outcome.status==='redeemed'||outcome.status==='none'){
      await scheduleProviderAccountUsageRefresh().catch(()=>{});
      // A read already in flight before redemption may have been joined above. It cannot
      // update the Accounts row or authorize a move from the result of the reset.
      if(outcome.status==='used'&&outcome.verifiedReadStartedAtMs){
        const readAt=storedUsage('codex')?.accounts.find(item=>item.label===account)?.readAt;
        if((Date.parse(readAt??'')||0)<outcome.verifiedReadStartedAtMs)
          await scheduleProviderAccountUsageRefresh().catch(()=>{});
      }
      // A reset can belong to a saved account other than the selected one. Reconsider the
      // normal guarded account move now, rather than waiting for its next periodic pass.
      if(outcome.status==='used')await this.moveCodexOffSpentAccount();
    }
    return outcome;
  }
  /** One deliberate, tool-free admission check. The held work moves only after this succeeds. */
  private usageCheck:Promise<unknown>|null=null;
  private usageProbeRunning=false;
  private usageProbeContext:{provider:'claude-code'|'codex';account:string;model:string|null}|null=null;
  private checkedClaudeRefusals=new Set<string>();
  /** A newer, different allowance window warrants one real check, never automatic cache clearing. */
  checkContradictedClaudeHold(){
    if(!providerRunnerTarget('claude-code')||this.usageCheck||this.usageProbeRunning)return;
    const waiting=db.query(`SELECT turns.id AS turn_id, COALESCE(turns.provider_model,
      (SELECT earlier.provider_model FROM turns earlier WHERE earlier.session_id=turns.session_id
        AND earlier.id<turns.id AND earlier.provider_model IS NOT NULL ORDER BY earlier.id DESC LIMIT 1)) AS model
      FROM turns JOIN sessions ON sessions.id=turns.session_id
      WHERE turns.status='queued' AND turns.dispatch_hold='usage'
        AND turns.dispatch_failure_class IN ('backoff','usage_wait') AND sessions.provider_id='claude-code'
        AND (turns.provider_model IS NOT NULL OR EXISTS (SELECT 1 FROM turns earlier
          WHERE earlier.session_id=turns.session_id AND earlier.id<turns.id AND earlier.provider_model IS NOT NULL))
      ORDER BY turns.id LIMIT 1`).get() as {turn_id:number;model:string|null}|null;
    const usage=providerAccountUsage('claude-code');
    const account=usage?.accounts.find(item=>item.current);
    if(!waiting?.model||!usage||!account||account.viaPeer||account.signedOut
      ||!accountReadingFresh('claude-code',usage,account,Date.now(),undefined,waiting.model))return;
    const attempt=usageAttempt('claude-code',waiting.model,account.label);
    const limit=cachedUsageLimit(attempt),readAt=accountReadingAt(account);
    const windows=includedAllowanceWindows('claude-code',account,waiting.model);
    if(!limit||readAt===null||readAt<=limit.observedAt||!windows.length
      ||!windows.every(window=>window.usedPercent<100&&window.resetsAt&&Number.isFinite(Date.parse(window.resetsAt)))
      ||windows.some(window=>Math.abs(Date.parse(window.resetsAt!)-limit.resetAt!)<60_000))return;
    const key=`${attempt.scope}:${limit.revision}:${windows.map(window=>window.resetsAt).join(',')}`;
    if(this.checkedClaudeRefusals.has(key))return;
    log('info','claude_refusal_check_scheduled',{scope:attempt.scope,read_at:readAt,refused_until:limit.resetAt});
    void this.retryHeldUsage({turnId:waiting.turn_id,account:account.label,scope:attempt.scope,revision:limit.revision},
      ()=>this.checkedClaudeRefusals.add(key)).catch(error=>{
      log('warn','claude_refusal_check_failed',errorFields(error));
    });
  }
  private retryHeldUsage(candidate?:{turnId:number;account:string;scope:string;revision:number},onProbeStart?:()=>void){
    if(this.usageCheck)return this.usageCheck;
    const check=this.checkHeldUsage(candidate,onProbeStart).finally(()=>{if(this.usageCheck===check)this.usageCheck=null;});
    this.usageCheck=check;
    return check;
  }
  private async checkHeldUsage(candidate?:{turnId:number;account:string;scope:string;revision:number},onProbeStart?:()=>void){
    if(this.usageProbeRunning)return {status:'unconfirmed',...this.usageProbeContext,
      detail:'The previous provider check is still stopping; no new check was started.'};
    for(const provider of candidate?['claude-code'] as const:['claude-code','codex'] as const){
      const waiting=db.query(`SELECT COALESCE(turns.provider_model,
          (SELECT earlier.provider_model FROM turns earlier WHERE earlier.session_id=turns.session_id
            AND earlier.id<turns.id AND earlier.provider_model IS NOT NULL ORDER BY earlier.id DESC LIMIT 1)) AS model,
          sessions.native_metadata_json AS metadata_json
        FROM turns JOIN sessions ON sessions.id=turns.session_id
        WHERE turns.status='queued' AND turns.dispatch_hold='usage'
          AND turns.dispatch_failure_class IN ('backoff','usage_wait')
          AND sessions.provider_id=? AND (? IS NULL OR turns.id=?) ORDER BY turns.id LIMIT 1`)
        .get(provider,candidate?.turnId??null,candidate?.turnId??null) as {model:string|null;metadata_json:string}|null;
      if(!waiting)continue;
      let savedRunner:string|null=null,savedAccount:string|null=null;
      try{const metadata=JSON.parse(waiting.metadata_json);savedRunner=typeof metadata.providerRunner==='string'?metadata.providerRunner:null;
        savedAccount=provider==='claude-code'?(typeof metadata.claudeAccount==='string'?metadata.claudeAccount:
          typeof metadata.providerAccount==='string'?metadata.providerAccount:null):null;}catch{}
      const runnerTarget=providerRunnerTarget(provider)??savedRunner;
      let runnerIdentity:{id:string;label:string}|null=null;
      if(runnerTarget){
        try{runnerIdentity=await runnerMachineCall(runnerTarget,'accounts.identity',{provider,...(savedAccount?{account:savedAccount}:{})});}
        catch{return {status:'unconfirmed',provider,account:null,detail:`Runner ${runnerTarget} could not confirm the account for this held turn.`};}
      }
      const home=runnerTarget?null:provider==='claude-code'?selectedClaudeHome():null;
      const accountLabel=runnerTarget?runnerIdentity?.label:home?.label??currentAccount(provider)?.label;
      if(!accountLabel) return {status:'unconfirmed',provider,account:null,detail:'No exact active account identity is available for this held turn.'};
      const attempt=usageAttempt(provider,waiting.model??'unresolved',accountLabel);
      if(candidate&&(accountLabel!==candidate.account||attempt.scope!==candidate.scope
        ||cachedUsageLimit(attempt)?.revision!==candidate.revision))
        return {status:'unconfirmed',provider,account:accountLabel,model:waiting.model,
          detail:'The held Claude account or refusal changed before its check started.'};
      const priorLimit=cachedUsageLimit(attempt);
      if(runnerTarget){
        try{
          if(provider==='codex'){
            const readings=await runnerMachineCall<Record<string,any>>(runnerTarget,'accounts.readings',{},100_000);
            const usage=readings?.[provider];
            const reading=usage?.accounts?.find((item:any)=>item.label===accountLabel);
            const hasRoom=!!usage&&!!reading&&reading.signedOut!==true
              &&accountReadingFresh(provider,usage,reading,Date.now(),undefined,waiting.model)
              &&includedAllowanceWindows(provider,reading,waiting.model).length>0
              &&includedAllowanceWindows(provider,reading,waiting.model).every(window=>window.usedPercent<100);
            if(!hasRoom)return {status:'unconfirmed',provider,account:accountLabel,model:waiting.model,
              detail:`Runner ${runnerTarget} has no fresh allowance proof for ${accountLabel}; waiting work remains held.`};
            const {released}=releaseProvenUsageHolds(attempt,accountLabel);
            if(released)this.options.wake();
            return {status:'available',provider,account:accountLabel,model:waiting.model,released};
          }
          if(!waiting.model)return {status:'unconfirmed',provider,account:accountLabel,model:waiting.model,
            detail:'This runner check needs the held Claude turn’s exact model.'};
          const checkStartedAtMs=Date.now();
          onProbeStart?.();
          const proof=await runnerMachineCall<{status:string;account?:string;model?:string;startedAtMs?:number;detail?:string}>(
            runnerTarget,'accounts.claude.usageProbe',{account:accountLabel,model:waiting.model},80_000);
          if(proof.status!=='available'||proof.account!==accountLabel||!proof.model)
            return {status:proof.status==='still_limited'?'still_limited':'unconfirmed',provider,account:accountLabel,model:waiting.model,
              detail:proof.detail??'The selected Claude account did not complete the model check.'};
          clearClaudeAccountUsageAfterProof(accountLabel,proof.model,checkStartedAtMs);
          if(cachedUsageLimit(usageAttempt('claude-code',waiting.model,accountLabel)))
            return {status:'unconfirmed',provider,account:accountLabel,model:waiting.model,
              detail:'A newer Claude refusal arrived during the check; the held work remains queued.'};
          const {released,turnIds}=releaseProvenUsageHolds(attempt,accountLabel,provider==='claude-code'&&!waiting.model);
          if(provider==='claude-code'&&released){const revision=claudeAccountSelection()?.revision??0;
            for(const turnId of turnIds)admitProvenClaudeWaitingTurn(turnId,accountLabel,revision);}
          if(released)this.options.wake();
          return {status:'available',provider,account:accountLabel,model:waiting.model,released};
        }catch(error){return {status:'unconfirmed',provider,account:accountLabel,model:waiting.model,
          detail:`Runner ${runnerTarget} could not confirm fresh allowance: ${error instanceof Error?error.message:String(error)}`};}
      }
      const runner=this.options.providers[provider];
      if(!runner)return {status:'unconfirmed',provider,account:accountLabel,detail:'The provider is not available on this machine.'};
      try{
        const cancellation:{stop:(()=>Promise<void>)|null}={stop:null};
        let expired=false;
        let deadline:ReturnType<typeof setTimeout>|null=null;
        this.usageProbeContext={provider,account:accountLabel,model:waiting.model};
        this.usageProbeRunning=true;
        const execution=Promise.resolve().then(()=>runner.run({
          prompt:'Reply OK. Do not use tools.',cwd:this.options.defaultCwd,additionalDirs:[],sessionUUID:null,
          model:waiting.model??undefined,accountLabel,interactionPolicy:'consultation-only',usageProbe:true,
          ...(home?{environment:{CLAUDE_CONFIG_DIR:home.home}}:{}),
          onCancellationReady:stop=>{cancellation.stop=stop;if(expired)void stop().catch(()=>{});},
        })).then(answer=>({kind:'success' as const,answer}),error=>({kind:'failure' as const,error}))
          .finally(()=>{this.usageProbeRunning=false;this.usageProbeContext=null;});
        const timeout=new Promise<{kind:'timeout'}>(resolve=>{
          deadline=setTimeout(()=>resolve({kind:'timeout'}),60_000);
          deadline.unref?.();
        });
        const result=await Promise.race([execution,timeout]);
        if(deadline)clearTimeout(deadline);
        if(result.kind==='timeout'){
          expired=true;
          if(cancellation.stop)void cancellation.stop().catch(()=>{});
          let stopWait:ReturnType<typeof setTimeout>|null=null;
          await Promise.race([execution,new Promise<void>(resolve=>{
            stopWait=setTimeout(resolve,10_000);
            stopWait.unref?.();
          })]);
          if(stopWait)clearTimeout(stopWait);
          return {status:'unconfirmed',provider,account:accountLabel,model:waiting.model,
            detail:'The provider did not finish within a minute. Stop was requested; waiting work remains held.'};
        }
        if(result.kind==='failure')throw result.error;
        if((provider==='claude-code'?selectedClaudeHome()?.label??currentAccount(provider)?.label:currentAccount(provider)?.label)!==accountLabel)
          return {status:'unconfirmed',provider,account:accountLabel,model:waiting.model,detail:'The selected account changed during the check.'};
        const actualModel=waiting.model??result.answer.model??null;
        if(provider==='claude-code'&&!actualModel)return {status:'unconfirmed',provider,account:accountLabel,
          model:null,detail:'The provider answered but did not identify the model it used.'};
        const provenAttempt=usageAttempt(provider,actualModel??undefined,accountLabel);
        const {released,turnIds}=releaseProvenUsageHolds(provenAttempt,accountLabel,provider==='claude-code'&&!waiting.model);
        if(provider==='claude-code'&&released){
          const revision=claudeAccountSelection()?.revision??0;
          for(const turnId of turnIds)admitProvenClaudeWaitingTurn(turnId,accountLabel,revision);
        }
        if(released)this.options.wake();
        return {status:'available',provider,account:accountLabel,model:actualModel,released};
      }catch(error){
        const latest=cachedUsageLimit(usageAttempt(provider,waiting.model??'unresolved',accountLabel));
        const message=error instanceof Error?error.message:String(error);
        const refused=provider==='claude-code'?/^Claude usage is exhausted\b/.test(message)
          :/^you(?:'|’)ve hit your usage limit\b/i.test(message);
        return {status:refused||latest&&latest.revision>(priorLimit?.revision??-1)?'still_limited':'unconfirmed',
          provider,account:accountLabel,model:waiting.model,detail:String(error)};
      }
    }
    return {status:'no_waiting'};
  }
  private resumeParkedWorkAfterAuthRefresh(provider:ProviderKey):number[]{
    const resumedTurnIds=resumeBlockedParkedHeadTurns();
    if(resumedTurnIds.length)log('info','parked_head_turns_resumed',{reason:'auth_refresh',provider,turn_ids:resumedTurnIds});
    this.options.wake();
    return resumedTurnIds;
  }
  private assertAuthProvider(provider:string):ProviderKey{
    if(provider!=='codex'&&provider!=='claude-code')throw new ProviderCapabilityUnavailableError('auth','This provider has no configured authentication path.');
    return provider;
  }
  /** A credential change is only finished once the provider actually uses it. */
  private async settleCredentialChange(provider:ProviderKey):Promise<ProviderAuthRefreshResult>{
    const activation=await activateCredentials(provider);
    // The sign-in just changed who this host is; read it again so the answer this call
    // returns, and the next providers read, name the account that is actually active.
    if(provider==='claude-code')await refreshClaudeAccount();
    // The set of accounts changed, so their limits are read now rather than at the next
    // half-hourly pass; an account that just arrived would otherwise have nothing to show.
    void scheduleProviderAccountUsageRefresh().catch(()=>{});
    return {status:activation.status==='failed'?'failed':'completed',activation,
      resumedTurnIds:activation.status==='applied'?this.resumeParkedWorkAfterAuthRefresh(provider):[]};
  }
  /**
   * `profileId` is the kept account he pressed sign-in on; absent means a new account. A
   * lapsed account is repaired in place: its row starts this, and finishing it switches to it.
   */
  private async startProviderAuthRefresh(provider:string,profileId?:string|null,longLivedAccount?:string|null):Promise<ProviderAuthRefreshResult>{
    const key=this.assertAuthProvider(provider);
    if(longLivedAccount){
      if(key!=='claude-code'||!this.runnerAuthTarget(key))
        return {status:'failed',detail:'One-year Claude sign-ins are issued on the server only.'};
      // Named for the account's own row, so Accounts shows the link and code box there.
      return this.startRunnerSignIn(key,`runner-${createHash('sha256').update(longLivedAccount).digest('hex').slice(0,16)}`,longLivedAccount);
    }
    // A kept server Claude account with no one-year sign-in gets one when he presses sign-in on its
    // row: the interactive login it would otherwise renew reaches a hard limit Claude cannot renew,
    // which held every Claude session for five hours on 2026-12-02. One approval, then a year.
    if(key==='claude-code'&&this.runnerAuthTarget(key)&&profileId){
      const label=this.claudeProfile(profileId)?.label??null;
      const homes=label?claudeAccountFolders(label):[];
      if(label&&homes.length===1&&!usableClaudeToken(homes[0]!))
        return this.startRunnerSignIn(key,profileId,label);
    }
    if(this.runnerAuthTarget(key))return this.startRunnerSignIn(key,profileId);
    if(key==='codex'){
      this.lastSignIn.delete('codex');
      const started=await this.codexLogin.start();
      if(started.status==='awaiting_approval')return {status:'awaiting_approval',url:started.url,userCode:started.userCode};
      if(started.status==='completed')return this.settleCredentialChange(key);
      log('warn','auth_refresh_failed',{provider:key});
      return {status:'failed'};
    }
    const expected=profileId?this.claudeProfile(profileId)?.label??null:null;
    const started=await this.claudeLogin.start(expected);
    if(started.status==='awaiting_code')return {status:'awaiting_code',url:started.url};
    if(started.status==='completed')return this.finishClaudeSignIn();
    log('warn','auth_refresh_failed',{provider:key,reason:started.reason,output_chars:started.output.length});
    return {status:'failed',detail:SIGN_IN_FAILURE_DETAIL[started.reason]??'The sign-in could not be started. Nothing changed.'};
  }
  private async completeProviderAuthRefresh(provider:string,code:string):Promise<ProviderAuthRefreshResult>{
    const key=this.assertAuthProvider(provider);
    if(this.runnerAuthTarget(key))return this.completeRunnerSignIn(key,code);
    const completion=key==='claude-code'?await this.claudeLogin.complete(code):await this.providerLoginManager.complete(key,code);
    // Not a wrong code: the waiting sign-in is gone, most often because Concierge updated
    // between his opening the link and his pasting what it gave him. Telling him the code
    // was wrong sent him round the same loop again, which is most of why this has felt like
    // nothing works (2026-09-24).
    if(completion.status==='no_pending_login')return {status:'no_pending_login',detail:'This sign-in is no longer waiting for a code — it most likely ended when Concierge updated. Start it again and it should go through.'};
    if(completion.status==='completed')return key==='claude-code'?this.finishClaudeSignIn():this.settleCredentialChange(key);
    log('warn','auth_refresh_failed',{provider:key,stage:'complete',output_chars:completion.output.length});
    return {status:'failed',detail:'The sign-in tool did not accept that code. Nothing changed.'};
  }
  /**
   * A finished Claude sign-in is kept under the account it actually is, then switched to
   * through the same proof as the Switch button, so "signed in" and "in use" cannot disagree.
   * Signing in as someone other than the account pressed keeps that login and switches nothing.
   */
  private async finishClaudeSignIn():Promise<ProviderAuthRefreshResult>{
    const filed=await this.claudeLogin.file();
    if(filed.status==='failed')return {status:'failed',detail:filed.detail};
    void scheduleProviderAccountUsageRefresh().catch(()=>{});
    if(filed.expected&&filed.expected!==filed.email)
      return {status:'failed',detail:`That signed in ${filed.email}, not ${filed.expected}. ${filed.email} is kept on this machine; nothing was switched.`};
    // The home it was just filed into, never a lookup by name: the default login has the same
    // address, and choosing it would re-test the login this sign-in was meant to replace.
    return this.switchProviderAuthProfile('claude-code',basename(filed.home));
  }
  private claudeProfile(profileId:string):{id:string;label:string}|null{
    if(this.runnerAuthTarget('claude-code')){
      const account=providerAccountUsage('claude-code')?.accounts.find(item=>
        `runner-${createHash('sha256').update(item.label).digest('hex').slice(0,16)}`===profileId);
      return account?{id:profileId,label:account.label}:null;
    }
    const defaultAccount=currentAccount('claude-code');
    return profileId==='default'&&defaultAccount&&!claudeRunsFromOwnHomes()?{id:'default',label:defaultAccount.label}
      :listProfiles('claude-code').find(item=>item.id===profileId)??null;
  }
  private saveProviderAuthProfile(provider:string,label:string):readonly ProviderProfile[]{
    return saveProfile(this.assertAuthProvider(provider),label);
  }
  /**
   * Put a kept Codex login in use and prove the running daemon renews as that account before
   * saying so. The login is moved, never copied, and a failed proof moves both logins back
   * and restarts Codex onto the one it had, so a refused switch leaves his machine unchanged.
   */
  private async putCodexAccountInUse(source:string,opening?:{turnId:number;operationId:string}):Promise<ProviderAuthRefreshResult>{
    const deferred=(detail:string):ProviderAuthRefreshResult=>({status:'failed',detail,activation:{status:'deferred',detail}});
    const runner=this.runnerAuthTarget('codex');
    if(runner){
      if(this.codexSwitching)return deferred('Another Codex switch is still finishing on the runner.');

      this.codexSwitching=true;
      try{
        const activation=await activateRunnerCodexAccount(runner,source,opening?.operationId??`switch:${randomUUID()}`,opening?.turnId) as any;
        if(activation?.status!=='applied'){
          const detail=activation?.detail??'Codex account switching on the runner could not be confirmed.';
          return {status:'failed',detail,activation:{status:activation?.status==='failed'?'failed':'deferred',detail}};
        }
        // 2026-11-22: the account state actor is the single writer for the operator's chosen
        // identity. `operatorSwitched` records the authoritative selection, pushes it to the
        // runner-identity map immediately (so `currentAccount('codex')` reflects the new login
        // on the very next read), and suppresses any stale probe observation for OPERATOR_PRECEDENCE_MS
        // so the runner's lagging identity call cannot overwrite it. Previously on 2026-11-21
        // the probe kept re-writing the old login into the runner-identity map; the actor is
        // the fix for that write-side race.
        await accountStateActor.operatorSwitched('codex',{id:codexAccountIdForLabel(source)??source,label:source});
        // Release every queued Codex turn held for the old account's reset. The actor's
        // event stream now carries this signal too; held-work release stays inline so a
        // credential activation failure cannot release work on an identity we did not confirm.
        releaseUsageHeldWork('codex','owner_switch');
        void scheduleProviderAccountUsageRefresh().catch(()=>{});
        return {status:'completed',activation:{status:'applied',detail:`Codex on runner ${runner} now uses ${source}.`},
          resumedTurnIds:this.resumeParkedWorkAfterAuthRefresh('codex')};
      }finally{this.codexSwitching=false;}
    }
    if(this.codexSwitching)return deferred('Another Codex switch is still finishing on this machine.');
    if(opening&&codexAdmissionHoldSince(LOCAL_CODEX_ROLLBACK_HOLD)!==null)
      return deferred('Codex is still confirming the previous account switch.');
    const busy=()=>runningCodexTurns(opening?.turnId)!==0||externallyRunningCodexTurns()!==0;
    if(busy())return deferred('Codex is working on this machine. The switch can run after that work finishes.');
    const releaseSavedLogin=beginCodexAccountSwitch();
    if(!releaseSavedLogin)return deferred('A saved Codex login is being renewed. The switch can run after that reading finishes.');
    this.codexSwitching=true;
    const holder='codex:local-account-switch-in-progress';
    try {
      holdCodexAdmission(holder,true);
      return await withLocalCodexAccountSwitch(prove=>{
        if(busy()||(opening&&(this.draining||turnStopWasRequested(opening.turnId))))
          return Promise.resolve(deferred('Codex cannot switch while another turn is active or this worker has been stopped.'));
        return this.moveCodexAndProve(source,prove,opening?.turnId);
      });
    } finally {
      holdCodexAdmission(holder,false);
      this.codexSwitching=false;
      releaseSavedLogin();
    }
  }
  private async moveCodexAndProve(source:string,prove:(account:string,excludeTurnId?:number,restoring?:boolean)=>Promise<ActivationReport>,excludeTurnId?:number):Promise<ProviderAuthRefreshResult>{
    const original=localCodexAccount()?.label??null;
    let move:ReturnType<typeof moveCodexAccountIntoUse>;
    try { move=moveCodexAccountIntoUse(source); }
    catch(error){
      if((localCodexAccount()?.label??null)!==original)retainLocalCodexRollback(original);
      throw error;
    }
    let activation:ActivationReport;
    try { activation=await prove(move.incoming.label,excludeTurnId); }
    catch(error){ log('warn','auth_activation_failed',{provider:'codex',...errorFields(error)}); activation={status:'failed',detail:''}; }
    if(localCodexAccount()?.label!==move.incoming.label){
      retainLocalCodexRollback(move.outgoing?.label??null);
      return {status:'failed',detail:'The Codex login on disk changed during the switch. New Codex work remains held while Concierge checks it.'};
    }
    if(activation.status==='applied'){
      // See putCodexAccountInUse's runner branch for the full rationale. The actor
      // owns the authoritative identity write; `move.incoming` is the Codex account
      // whose credential was just moved into use on this machine.
      try { await accountStateActor.operatorSwitched('codex',{id:move.incoming.id,label:move.incoming.label}); }
      catch(error){
        retainLocalCodexRollback(move.outgoing?.label??null);
        move.undo();
        throw error;
      }
      if(retainedLocalCodexRollback())holdCodexAdmission(LOCAL_CODEX_ROLLBACK_HOLD,false);
      releaseUsageContinuationHolds('codex');
      releaseAuthHold('codex','owner_signin');
      releaseUsageHeldWork('codex','owner_switch');
      void scheduleProviderAccountUsageRefresh().catch(()=>{});
      return {status:'completed',activation:{status:'applied',detail:`Codex on this machine now runs on ${move.incoming.label}.`},
        resumedTurnIds:this.resumeParkedWorkAfterAuthRefresh('codex')};
    }
    const previous=move.outgoing?.label??null;
    // Once a restart was attempted, a failed response does not prove which login
    // the daemon kept. Record the required identity before restoring the files.
    if(activation.status!=='deferred')retainLocalCodexRollback(previous);
    move.undo();
    const diskRestored=(localCodexAccount()?.label??null)===previous;
    if(activation.status==='deferred'&&diskRestored)return {status:'failed',detail:activation.detail,activation};
    if(!diskRestored)retainLocalCodexRollback(previous);
    const required=retainedLocalCodexRollback()?.account;
    const back=previous&&diskRestored&&previous===required?await prove(previous,excludeTurnId,true).catch(()=>null):null;
    if(back?.status==='applied'&&localCodexAccount()?.label===previous
      &&retainedLocalCodexRollback()?.account===previous){
      holdCodexAdmission(LOCAL_CODEX_ROLLBACK_HOLD,false);
      return {status:'failed',needsSignIn:true,detail:`Codex could not confirm ${move.incoming.label}. It is back on ${previous}.`};
    }
    log('warn','codex_account_rollback_unconfirmed',{disk_restored:diskRestored,previous_answered:false});
    return {status:'failed',detail:'Codex could not confirm the previous login after the switch. New Codex work remains held while Concierge checks it.'};
  }

  private claudeSwitching=false;
  private async switchClaudeAccount(profileId:string):Promise<ProviderAuthRefreshResult>{
    const key='claude-code' as const;
    const profile=this.claudeProfile(profileId);
    if(!profile)throw new ProviderCapabilityUnavailableError('auth','That Claude account is not available on this machine.');
    const runner=this.runnerAuthTarget(key);
    if(runner){
      const check=await runnerMachineCall<{available:boolean;resolution:string}>(runner,'accounts.validate',{provider:key,account:profile.label});
      if(!check?.available)return {status:'failed',detail:`${profile.label} is not uniquely available on runner ${runner}. Nothing was switched.`};
      selectClaudeAccount(profile.id,profile.label);
      // 2026-11-22: see other Claude switch branch. Same actor contract.
      await accountStateActor.operatorSwitched('claude-code',{id:profile.id,label:profile.label});
      void scheduleProviderAccountUsageRefresh().catch(()=>{});
      return {status:'completed',detail:`New Claude turns will use ${profile.label} on runner ${runner}.`,
        resumedTurnIds:this.resumeParkedWorkAfterAuthRefresh(key)};
    }
    const home=profile.id==='default'?null:accountHome(key,profile.id);
    if(profile.id!=='default'){
      if(!sharedClaudeHome(profile.label,home!,true)){
        log('warn','provider_profile_switch_refused',{provider:key,reason:'history_unavailable'});
        return {status:'failed',detail:'That Claude account could not be given this machine\'s shared settings, instructions and history, so agents would run without them. The previous account is still selected.'};
      }
    }
    forgetClaudeHomeCheck(home);
    const check=await claudeAccountWorks(home,profile.label);
    // At its limit is still signed in and still his choice: select it, and its work waits for the
    // reset or runs on the other account while that one has room.
    const full=check.reason==='out_of_room';
    if(!check.ok&&!full)markClaudeHomeRefused(home,check.reason==='signed_out');
    if(check.reason==='signed_out'&&home)needClaudeSignInRenewal(profile.label,'switching to it found it signed out');
    if(!check.ok&&!full){
      log('warn','provider_profile_switch_refused',{provider:key,reason:check.reason});
      const why=check.reason==='signed_out'?`${profile.label} needs signing in again on this machine.`
        :check.reason==='wrong_account'?`That sign-in is now a different account than ${profile.label}.`
        :check.reason==='settings_not_in_effect'?`${profile.label} signed in, but agents on it could not write files or run commands with this machine's settings.`
        :check.reason==='timeout'?`${profile.label} did not answer in time.`
        :`${profile.label} could not finish a test task on this machine.`;
      return {status:'failed',needsSignIn:check.reason==='signed_out'||check.reason==='wrong_account',detail:`${why} Nothing was switched.`};
    }
    if(!full)markClaudeHomeVerified(home);
    selectClaudeAccount(profile.id,profile.label);
    // 2026-11-22: record the operator's chosen Claude identity on the actor so the probe's
    // lagging identity call cannot overwrite it for OPERATOR_PRECEDENCE_MS. See
    // account-state-actor.ts.
    await accountStateActor.operatorSwitched('claude-code',{id:profile.id,label:profile.label});
    const observed=providerAccountUsage(key);
    const reading=observed?.accounts.find(item=>item.label===profile.label);
    const hasRoom=!!observed&&!!reading&&accountReadingFresh(key,observed,reading)
      &&includedAllowanceWindows(key,reading).length>0
      &&includedAllowanceWindows(key,reading).every(window=>window.usedPercent<100);
    if(hasRoom)releaseUsageHeldWork(key);
    // The account just proved it answers, so work held for a sign-in may go to it now.
    if(key==='claude-code')clearSignInRefusals(profile.label);
    if(releaseAuthHeldWork(key))log('info','provider_auth_hold_released',{provider:key,released_by:'owner_switch'});
    // Read usage again now: the page's account line comes from the last reading, and after a reset or a
    // switch that reading is stale. On 2026-10-10 it still said chann.app was at its limit minutes after his reset.
    void scheduleProviderAccountUsageRefresh();
    // The sentence says what the test request actually showed, because the app prints it as the result. It
    // used to print "It answered a real request" for every switch, including one Claude refused as out of usage.
    return {status:'completed',activation:{status:'applied',detail:full
      ?`Switched to ${profile.label}, but it did not answer the test request: Claude said it is at its usage limit. Its work waits for the reset or runs on another account with room.`
      :`Switched. ${profile.label} answered a real request on this machine.`},
      resumedTurnIds:this.resumeParkedWorkAfterAuthRefresh(key)};
  }
  private async switchProviderAuthProfile(provider:string,profileId:string):Promise<ProviderAuthRefreshResult>{
    const key=this.assertAuthProvider(provider);
    if(key==='claude-code'){
      // One switch at a time: two presses in a row used to race on preparing the same home and the
      // second was refused for a reason that was not true.
      if(this.claudeSwitching)return {status:'failed',detail:'Another Claude switch is still finishing on this machine. Nothing was changed.'};
      this.claudeSwitching=true;
      try { return await this.switchClaudeAccount(profileId); } finally { this.claudeSwitching=false; }
    }
    const runner=this.runnerAuthTarget('codex');
    if(runner){
      const account=providerAccountUsage('codex')?.accounts.find(item=>
        `runner-${createHash('sha256').update(item.label).digest('hex').slice(0,16)}`===profileId);
      if(!account)throw new ProviderCapabilityUnavailableError('auth','That Codex account is not available on the configured runner.');
      // 2026-11-22 goal verification: this generic profiles/switch capability is the primary
      // Codex switch entrance from the Accounts UI. Delegate to putCodexAccountInUse so the
      // actor records the authoritative selection and held work is released — otherwise this
      // path reproduces the exact 2026-11-21 class of failure the actor was built to fix.
      return this.putCodexAccountInUse(account.label);
    }
    const source=codexProfileSource(profileId);
    if(!source)throw new ProviderCapabilityUnavailableError('auth','That Codex account is not available on this machine.');
    return this.putCodexAccountInUse(source);
  }
  /**
   * Codex runs every turn on one shared login, so it cannot pick an account per turn the way Claude
   * does: the whole machine moves, through the same proven switch as the Accounts button. It moves
   * only off the account in use when that account's allowance is spent, only to an account whose
   * every window has room, and only while no Codex turn is running (a turn on a spent account has
   * already been refused, so this waits seconds, not hours). The switch releases the work that was
   * held for the spent account's reset. Nothing is said to him about it, as for Claude.
   */
  // A signed-out account in use moves the same way (2026-12-20).
  private async moveCodexOffSpentAccount():Promise<void>{
    if(this.codexSwitching||codexAdmissionHoldSince(LOCAL_CODEX_ROLLBACK_HOLD)!==null||runningCodexTurns()!==0)return;
    const target=codexAccountWithRoomWhileInUseIsSpent();
    if(!target||codexMoveRecentlyRefused(target.label))return;
    log('info','codex_account_move_started',{reason:target.inUseSignedOut?'in_use_account_cannot_work':'in_use_account_spent'});
    const result=await this.putCodexAccountInUse(target.source).catch(error=>({status:'failed' as const,detail:String((error as Error)?.message??error)}));
    if(result.status==='completed')log('info','codex_account_moved',{released:'resumedTurnIds' in result?result.resumedTurnIds?.length??0:0});
    else {
      // Only an account that would not sign in waits before it is tried again; a failure of the
      // machine's own (an unmanaged Codex service) is retried next minute, once that is repaired.
      if((result as {needsSignIn?:boolean}).needsSignIn)recordCodexMoveRefused(target.label);
      recordCodexMoveFailed(target.label);
      log('warn','codex_account_move_failed',{detail:String(result.detail??'').slice(0,300)});
    }
  }
  retireHistory():Promise<void>{this.stopCodexWindows();return this.historyPages.close();}
  async prepareRelease():Promise<void>{
    this.beginDrain();
    try{await this.retireHistory();}
    catch(error){
      // History owns no authoritative writes. Keep request/result custody live until
      // the ordinary drain completes; the service supervisor still owns its child.
      log('error','history_retirement_failed_continuing_drain',errorFields(error));
    }
  }
  async stop():Promise<void>{
    this.beginDrain();this.stopCodexMoves();this.stopCodexWindows();
    await Promise.allSettled([...this.custodyCodexClients.values()].map(client=>client.close()));
    this.custodyCodexClients.clear();
    const timedStop=async(name:string,stop:()=>Promise<void>)=>{
      const started=performance.now();
      try{await stop();}
      finally{log('info','execution_host_stop_component',{component:name,duration_ms:Math.round(performance.now()-started)});}
    };
    await Promise.all([
      timedStop('provider_login',()=>this.providerLoginManager.stop()),
      timedStop('codex_login',()=>this.codexLogin.stop()),
      timedStop('claude_login',()=>this.claudeLogin.stop()),
      timedStop('history_pages',()=>this.prepareRelease()),
    ]);
  }
  private capabilities(session:SessionRow) {
    if(session.provider_id==='gemini-web'&&this.capabilityClient)return {...geminiWebCapabilities,recover:true,models:[GEMINI_WEB_MODEL],attachments:[]};
    if(session.provider_id==='chatgpt'&&this.capabilityClient)return {...chatGptCapabilities,recover:true,models:['chat','work',...CHATGPT_THINKING_LEVELS,...CHATGPT_THINKING_LEVELS.map(level=>HIS_CHATGPT_PREFIX+level)],attachments:['*/*']};
    const provider=this.options.providers[session.provider_id],restricted=sessionMetadata(session).interactionPolicy==='consultation-only';
    const models=[...new Set(Object.values(PROVIDER_ALIASES).filter(alias=>alias.provider===session.provider_id).flatMap(alias=>'model' in alias?[alias.model]:[]))];
    return {...provider?.capabilities,fork:provider?.capabilities?.fork===true&&!!provider.history,recover:true,models,attachments:restricted?[]:provider?['*/*']:[]};
  }
  private cwd(session:ReturnType<typeof getSessionById>) {if(!session)throw new Error('Unknown session');const channel=session.slack_channel_id?getChannel(session.slack_channel_id):null;return sessionMetadata(session).cwd??channel?.code_path??channel?.vault_path??this.options.defaultCwd;}
  private readRef(session:NonNullable<ReturnType<typeof getSessionById>>) {const binding=sessionMetadata(session).nativeBinding;if(!binding)throw new Error('Exact native account/conversation binding is unavailable.');return {sessionId:`concierge:${session.id}`,bindingGeneration:session.binding_generation??1,binding};}
  private async history(session:NonNullable<ReturnType<typeof getSessionById>>,cursor:string|null,limit:number) {
    if(session.provider_id==='chatgpt') {
      if(!sessionMetadata(session).nativeBinding)return null;
      if(!this.capabilityClient)throw new Error('ChatGPT history capability unavailable.');
      return this.capabilityClient.history({...this.readRef(session),cursor,limit});
    }
    if(session.provider_id==='gemini-web') {
      if(!sessionMetadata(session).nativeBinding)return null;
      if(!this.capabilityClient)throw new Error('Gemini history capability unavailable.');
      return this.capabilityClient.geminiHistory({...this.readRef(session),cursor,limit});
    }
    const provider=this.options.providers[session.provider_id];
    if(!provider?.history||!session.agent_session_uuid)return null;
    const metadata=sessionMetadata(session);
    return provider.history({sessionUuid:session.agent_session_uuid,cwd:this.cwd(session),cursor,limit,ownerSessionId:session.id,
      ...(typeof metadata.providerRunner==='string'?{runner:metadata.providerRunner}:{}),
      ...(typeof metadata.providerAccount==='string'?{account:metadata.providerAccount}:{})});
  }
  private async historyMessage(session:SessionRow,messageId:string,turnId:string|null) {
    if(!session.agent_session_uuid)return null;
    if(session.provider_id==='claude-code')return readClaudeCachedMessage(session.agent_session_uuid,messageId);
    if(session.provider_id==='codex'&&turnId)return readCodexHistoryMessage(session.agent_session_uuid,turnId,messageId);
    return null;
  }
  private async detail(session:NonNullable<ReturnType<typeof getSessionById>>,detailKey:string) {
    if(session.provider_id==='chatgpt') {if(!this.capabilityClient)throw new Error('ChatGPT detail capability unavailable.');return this.capabilityClient.detail({...this.readRef(session),detailKey});}
    const provider=this.options.providers[session.provider_id];if(!provider?.detail||!session.agent_session_uuid)throw new Error('Native detail capability unavailable.');
    return provider.detail({sessionUuid:session.agent_session_uuid,cwd:this.cwd(session),detailKey,ownerSessionId:session.id});
  }
  private async artifact(session:NonNullable<ReturnType<typeof getSessionById>>,artifactId:string) {
    if(session.provider_id!=='chatgpt'||!this.capabilityClient)throw new Error('Artifact download capability unavailable.');
    const events=db.query("SELECT payload_json FROM session_owner_events WHERE session_id=? AND kind='message'").all(session.id) as any[];
    for(const event of events) {
      const message=JSON.parse(event.payload_json).message;
      for(const part of message?.richContent?.parts??[])if(part.kind==='file'&&part.id===artifactId)return this.capabilityClient.artifact({...this.readRef(session),messageId:message.id,path:part.path});
    }
    throw new Error('Artifact is not retained under this exact session message.');
  }
  private capabilityEvidence(input:AcceptedSessionInput,turnId:number,evidence:CapabilityEvidence) {
    const encoded=JSON.stringify(evidence),digest=createHash('sha256').update(encoded).digest('hex');
    recordSessionEvent({eventId:`capability:${input.id}:${digest}`,sessionId:input.session_id,inputId:input.id,turnId,kind:'capability',payload:evidence});
    if(evidence.kind==='observe')for(const event of evidence.observation.events) {
      if(event.kind==='message')recordSessionEvent({eventId:`provider:${input.id}:${event.eventId}`,sessionId:input.session_id,inputId:input.id,turnId,kind:'message',payload:event.payload});
    }
  }
  private prompt(input:AcceptedSessionInput):string {
    const payload=acceptedExecutionPayload(input);
    let prompt=payload.preparedPrompt??payload.text;
    // Argument-map speech must be byte-for-byte the human transcript in Codex's user
    // message. Its identity, board and capability instructions travel through Codex's
    // separate application-context channel.
    if(payload.canvasContext)return payload.text;
    // The Inbox's standing instructions are in its per-run instructions, read once per run; each
    // input carries only its own facts. They used to prefix every input: 3,802 characters, 1,029
    // copies in one conversation (September 23, 2026).
    if(sessionMetadata(getSessionById(input.session_id)!).inbox&&payload.capture) {
      const wait=pebbleArrivalWaitMs(payload.capture.source,input.created_at);
      // A late share names only the two recorded times: nothing retained says whether the phone,
      // the network or an earlier failed upload held it, so the router must not guess.
      const shareWait=shareArrivalWaitMs(payload.capture.source,input.created_at);
      const arrival=wait!==null?`Arrived late: this note reached the server ${minutesText(wait)} after he recorded it. The wait happened before his phone sent it, not in the Inbox; he cannot tell that from his side.\n`
        :shareWait!==null?`Arrived late: this share reached the server ${minutesText(shareWait)} after his iPhone recorded it (see recordedAt). Where it waited is not recorded; do not attribute it to his phone, the network or the Inbox. Tell him it arrived late when you answer it.\n`:'';
      prompt=`Retained captureId: ${payload.capture.id}\nSource: ${JSON.stringify(payload.capture.source)}\n${arrival}\n`+prompt;
    }
    if(payload.replyToMessage)prompt+=`\n\n<reply-target>\n${JSON.stringify(payload.replyToMessage)}\n</reply-target>`;
    // The thread this input belongs to, or the instruction to file it first.
    prompt+=topicPromptContext(input.session_id,input.id,payload);
    if(payload.context?.length)prompt+=`\n\n<selected-workspace-revisions>\n${JSON.stringify(payload.context)}\n</selected-workspace-revisions>`;
    return prompt+passiveContextPrompt(input);
  }
  private pullWaitingInputs(sessionId:number) {
    try {
      const session=getSessionById(sessionId);
      // The Inbox keeps its own queue rules (focus hold, captures waiting in order).
      if(!session||sessionMetadata(session).inbox||sessionMetadata(session).interactionPolicy==='consultation-only')return;
      const outside=!!sessionMetadata(session).outside;
      // Messages whose latest hand-off never reached the provider and that are not yet back in the
      // queue: still attached to that failed attempt, or left detached by an interrupted pull.
      // Outside startup takes back only his messages; older service notices and settled agent
      // requests need their own obligation audit before anything wakes them again.
      const unsent=db.query(`SELECT input.id FROM native_unsent_recovery recovery
        CROSS JOIN session_inputs input ON input.id=recovery.input_id
        WHERE recovery.session_id=? AND (?=0 OR input.origin='human') ORDER BY input.rowid`)
        .all(sessionId,outside?1:0) as {id:string}[];
      for(const row of unsent) {
        const recovered=recoverUnsentSteeredInput(row.id);
        if(recovered&&recovered.session_id!==sessionId)this.pullWaitingInputs(recovered.session_id);
      }
      // The outside CLI accepts one opening message only. Recovery may restore earlier unsent
      // inputs to FIFO, but must never withdraw them to try another live delivery.
      if(outside){if(unsent.length)this.options.wake();return;}
      // Only messages the taken-back run will take leave the queue; a Canvas speech run refuses
      // every other message, which then keeps its queued turn instead of being re-queued.
      const running=db.query("SELECT id FROM turns WHERE session_id=? AND status='running' AND stop_requested_at IS NULL ORDER BY id DESC LIMIT 1").get(sessionId) as {id:number}|null;
      const waiting=releaseWaitingInputs(sessionId,running?canvasSpeechTurnJoiner(running.id):()=>true);
      for(const one of waiting) {
        // One message that cannot join must never leave the others, or itself, out of the queue.
        let joined=false;
        try{joined=this.steer(one);}
        catch(error){log('warn','waiting_input_join_failed',{session_id:sessionId,input_id:one.id,...errorFields(error)});}
        if(!joined)enqueueSessionInput(recoverUnsentSteeredInput(one.id).id);
      }
      if(waiting.length)log('info','waiting_inputs_joined_adopted_run',{session_id:sessionId,count:waiting.length});
    } catch(error) {
      log('warn','waiting_inputs_join_failed',{session_id:sessionId,...errorFields(error)});
    }
  }
  /** A finished outside run has no live sender to trigger recovery. */
  recoverOutsideWaitingInputs() {
    const sessions=db.query(`SELECT DISTINCT input.session_id FROM native_unsent_recovery recovery
      CROSS JOIN session_inputs input ON input.id=recovery.input_id
      CROSS JOIN sessions session ON session.id=input.session_id
      WHERE COALESCE(json_extract(session.native_metadata_json,'$.outside'),0)=1
        AND input.origin='human'`).all() as {session_id:number}[];
    for(const row of sessions)this.pullWaitingInputs(row.session_id);
    if(sessions.length)log('info','outside_unsent_human_sessions_scanned',{sessions:sessions.length});
  }
  recoverAntigravityUnsentInputs() {
    const queued=recoverUnsentAntigravityInputs();
    if(queued)this.options.wake();
    return queued;
  }
  private steer(input:AcceptedSessionInput):boolean {
    const body=JSON.parse(input.payload_json);
    const session=getSessionById(input.session_id);
    // The one closing notice is admitted after the atomic transfer fenced this
    // predecessor. It can enter its already-running provider queue, but grants no
    // permission to enqueue another turn or write through the owner.
    const closingHandoffNotice=input.origin==='service'&&input.scope.startsWith('handoff-notice:');
    if(!session||sessionMetadata(session).outside||!closingHandoffNotice&&!this.owner.view(session).capabilities.steer)return false;
    if(sessionMetadata(session).interactionPolicy==='consultation-only'&&body.attachments?.length)return false;
    const matched=this.options.registry.dispatchSessionSteering(input.session_id,target=>{
      // Stop owns this run only. New communication waits in its session's FIFO.
      if(!db.query("SELECT 1 FROM turns WHERE id=? AND status='running' AND stop_requested_at IS NULL").get(target.turnId))return false;
      // A service return or notice without a pinned delivery choice joins whichever run is
      // current, like an agent request. An explicit steer remains bound to its source run.
      if(input.origin==='service'&&body.delivery==='steer'&&input.source_run_id!==nativeRunId(target.turnId))return false;
      if(body.expectedRunId&&nativeRunId(target.turnId)!==body.expectedRunId)return false;
      // Application context is installed only at turn/start. A canvas checkpoint can steer
      // only a turn already opened for the same live page; every other combination waits for
      // its own turn instead of mixing ordinary messages with canvas instructions.
      const joinsThisRun=canvasSpeechTurnJoiner(target.turnId);
      if(!joinsThisRun(input))return false;
      // One message into the run, with its own words and files.
      const deliver=(one:AcceptedSessionInput):boolean=>{
        const input=one,body=JSON.parse(one.payload_json);
        if(!joinsThisRun(input))return false;
        // Re-reading a retained return must not enqueue the same provider message
        // again. An attempt that may have reached the provider owns the send state, even if a
        // prior recovery detached the input's current placement; a proven-unsent one does not.
        if(input.steering_id!==null)return true;
        if(steeringMayHaveReachedProvider(input.id))return false;
        const attached=attachSessionSteering(input.id,target.turnId);
        const steeringId=attached.steering_id;
        if(steeringId===null)return false;
        // A follow-up's delivery changes mid-turn with no other owner event on it, so each
        // change is announced on that input; surfaces refresh its receipt at once instead
        // of showing it queued until their next periodic check.
        const deliveryChanged=(state:'sent'|'ambiguous'|'failed')=>recordSessionEvent({eventId:steeringAttemptEventId(`delivery:${input.id}:${state}`,input.id,steeringId),
          sessionId:input.session_id,inputId:input.id,turnId:target.turnId,kind:'delivery',payload:{state}});
        // prepareText always supplies the actual provider words. Preparing them here would
        // synchronously finish the Inbox history index before the message even enters its queue.
        const accepted=target.controller.enqueue({clientMessageId:input.id,text:'',
          prepareText:async root=>{
            const canvasSpeech=!!canvasSpeechContext(attached);
            const attachments=this.owner.attachments([...new Set([...(body.attachments??[]),...(canvasSpeech?[]:passiveContextAttachments(attached))])]);
            let text=this.prompt(attached);
            if(canvasSpeech)text=String(body.text??'');
            if(attachments.length) {
              if(!root)throw new Error('The active turn has no owned attachment root.');
              const transcripts=[];for(const attachment of attachments){const path=join(root,`${attachment.id}-${attachment.name}`);await writeFile(path,Buffer.from(attachment.base64,'base64'),{mode:0o600});text+=`\nAttached ${attachment.contentType} file ${JSON.stringify(attachment.name)}: ${path}`;if(attachment.contentType.startsWith('audio/')){if(attachment.transcriptText)transcripts.push({slackFileId:attachment.id,title:attachment.name,text:attachment.transcriptText,source:'local' as const});else{const heard=await attachedRecordingWords({slackFileId:attachment.id,title:attachment.name,path});if(heard.transcript)transcripts.push(heard.transcript);if(heard.note)text+=`\n${heard.note}`;}}}const transcript=transcriptionPrompt(transcripts.filter(item=>!body.text?.includes(item.text)));text+=transcript?`\n\n${transcript}`:'';
            }
            if(sessionMetadata(session).interactionPolicy!=='consultation-only'&&!isWebChat(session.provider_id)&&!canvasSpeech) {
              const interests=await interestTurnContext(interestRequestText(attached,body.text),this.capabilityClient,target.turnId);
              text=[sessionInputEnvelope(attached,nativeRunId(target.turnId),text),interests].filter(Boolean).join('\n\n');
            }
            updateTurnSteeringReplayText(steeringId,text,attachments.length);
            return text;
          },
          onSending:()=>markTurnSteeringMessageSending(steeringId),
          onSent:()=>{markTurnSteeringMessageSent(steeringId);deliveryChanged('sent');},
          onError:error=>{markTurnSteeringMessageFailed(steeringId,error.message);deliveryChanged('failed');},
          onAmbiguous:error=>{markTurnSteeringMessageAmbiguous(steeringId,error.message);deliveryChanged('ambiguous');},
          onAmbiguousFinalized:()=>{finalizeTurnSteeringMessageAmbiguity(steeringId);}});
        if(!accepted){markTurnSteeringMessageFailed(steeringId,'The live run ended before accepting this input.');deliveryChanged('failed');}
        return accepted;
      };
      // Earlier unselected messages still waiting for their own turn go in first
      // (releaseEarlierWaitingInputs). The run's admission rule is asked before any of them
      // leaves the queue, so a message this run refuses keeps its queued turn and its place;
      // one that passes but still cannot be handed over returns to the queue.
      const earlier=sessionMetadata(session).interactionPolicy==='consultation-only'?[]:releaseEarlierWaitingInputs(input.session_id,input.id,joinsThisRun);
      for(const one of earlier)if(!deliver(one))enqueueSessionInput(recoverUnsentSteeredInput(one.id).id);
      return deliver(input);
    });
    return matched.matched&&matched.value;
  }
  async deliverResult(result:NativeTurnResult):Promise<'delivered'> {
    this.retainResult(result);
    // An Inbox turn that answered another agent's return or request only in its closing text
    // has that text relayed into the thread it owes, before the outcome is recorded, so a
    // `response` finds something to read there and the answer never silently disappears.
    // Relaying must never fail delivery of the answer it carries.
    try {
      const relayed=db.transaction(()=>{
        const thread=relayUnpostedAnswer(result);
        // A return may have had no post when the result was retained. Publishing its
        // relay and display decision together prevents a second visible reply on a crash.
        if(thread)markResultAnsweredByPost(result);
        return thread;
      }).immediate();
      if(relayed) {
        log('warn','inbox_answer_relayed',{session_id:result.sessionId,turn_id:result.turnId,input_id:result.inputId,thread:relayed});
        const session=getSessionById(result.sessionId);
        if(session)releaseFocusForPost(session,relayed,null);
      }
    } catch(error) {log('error','inbox_answer_relay_failed',{turn_id:result.turnId,...errorFields(error)});}
    // Only a delivered result can carry the turn's outcome; failures stay finished without saying.
    try { recordResultTurnOutcome(result); }
    catch(error) {
      log('error','delivered_result_outcome_record_failed',{turn_id:result.turnId,...errorFields(error)});
      // The retained answer is the primary effect. A rejected or unavailable outcome marker
      // cannot make its delivery fail; leave a quiet, reviewable outcome when possible.
      try {recordUnsaidTurnOutcome({id:result.turnId,session_id:result.sessionId,accepted_input_id:result.inputId});}
      catch(fallbackError){log('error','delivered_result_unsaid_record_failed',{turn_id:result.turnId,...errorFields(fallbackError)});}
    }
    return 'delivered';
  }
  private retainResult(result:NativeTurnResult) {
    try {flushPendingProviderProgressEvents();}
    catch(error){log('error','session_progress_before_result_failed',{turn_id:result.turnId,...errorFields(error)});}
    // Immediate, because this transaction reads before it writes. A deferred one takes its read
    // snapshot first, and when another process commits in between (the deployment drain claim at
    // 22:28:15 on 2026-10-09), SQLite refuses the write at once as "database is locked" without
    // waiting the busy timeout: the finished answer of turn 5924 failed retention and reached him
    // only after the next restart adopted it. Reserving the writer up front waits instead.
    db.transaction(()=>{
      const dispatchAttempt=(db.query('SELECT dispatch_attempt FROM turns WHERE id=?').get(result.turnId) as {dispatch_attempt:number}).dispatch_attempt;
      const eventId=nativeResultEventId(result.turnId,dispatchAttempt);
      const custody=custodyPlacement(result.turnId);
      const payload={...result,runId:nativeRunId(result.turnId),dispatchAttempt,
        ...(custody?{canonicalInputId:custody.canonical_input_id,basis:'codex_successor_custody_v1'}:{})};
      const existed=db.query('SELECT payload_json FROM session_owner_events WHERE event_id=?').get(eventId) as {payload_json:string}|null;
      if(existed){
        const retained=JSON.parse(existed.payload_json);
        const comparable={...payload};
        if(dispatchAttempt===1&&retained.dispatchAttempt===undefined)delete comparable.dispatchAttempt;
        if(stablePayload(retained)!==stablePayload(comparable))throw new Error('Retained native result identity conflict.');
      }
      else {
        const attentionAdvanced=recordSessionInputAttention(result.inputId);
        if(!attentionAdvanced&&db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`terminal:${result.turnId}:${(db.query('SELECT dispatch_attempt FROM turns WHERE id=?').get(result.turnId) as {dispatch_attempt:number}).dispatch_attempt}`))
          recordRecoveredResultAttention(result.inputId,result.turnId);
        recordSessionEvent({eventId,sessionId:result.sessionId,inputId:result.inputId,turnId:result.turnId,kind:'result',payload});
      }
      markResultAnsweredByPost(result);
    }).immediate();
  }
  /**
   * A run is executed here once per dispatch attempt; `adoption` is that same run taken back by a
   * later coordinator from its execution host after a restart, through the same steps.
   */
  async run(claim:QueuedTurnClaimRow,adoption?:Adoption) {
    if(claim.turn_kind!=='native'||!claim.accepted_input_id)throw new Error('Native execution requires an accepted input.');
    const input=getAcceptedSessionInput(claim.accepted_input_id),session=getSessionById(claim.session_id);
    if(!input||!session||input.session_id!==session.id||input.turn_id!==claim.turn_id||input.steering_id!==null)throw new Error('Accepted native input binding changed.');
    // Key the audit intent by (turn, dispatch_attempt) so a re-queued turn can
    // record its new attempt's intent; see 2026-11-19 event-identity incident.
    if(session.provider_id==='codex'&&process.platform==='linux')recordSessionEvent({eventId:`codex-process-audit-intent:${claim.turn_id}:${claim.dispatch_attempt}`,
      sessionId:session.id,inputId:input.id,turnId:claim.turn_id,kind:'process_audit',payload:{}});
    if(!adoption)recordSessionEvent({eventId:`run:${claim.turn_id}:${claim.dispatch_attempt}`,sessionId:session.id,inputId:input.id,turnId:claim.turn_id,kind:'run',payload:{run:this.owner.run(nativeRunId(claim.turn_id))}});
    else if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`terminal:${claim.turn_id}:${claim.dispatch_attempt}`)) {
      const count=(db.query('SELECT adoptions FROM executions WHERE execution_id=?').get(adoption.execution.execution_id) as {adoptions:number}).adoptions;
      recordSessionEvent({eventId:`recovered-run:${claim.turn_id}:${claim.dispatch_attempt}:${count}`,sessionId:session.id,inputId:input.id,turnId:claim.turn_id,kind:'run',payload:{run:this.owner.run(nativeRunId(claim.turn_id))}});
    }
    try {
      return await this.options.registry.run({turnId:claim.turn_id,sessionId:session.id},async(steeringController,closeSteering,cancellationController)=>{
        trackOpenHostedExecutionsOfTurn(claim.turn_id);
        if(input.kind==='fork'){closeSteering(new Error('A native fork control has no model input channel.'));return this.runFork(claim,input,session);}
        if(sessionMetadata(session).outside)steeringController.close(new Error('An independent Codex command has no live input channel.'));
        if(adoption){
          await this.settleUnsentSteering(claim.turn_id,adoption.execution);
          if(session.provider_id==='antigravity')this.recoverAntigravityUnsentInputs();
        }
        const outcome=await this.runModel(claim,input,session,steeringController,closeSteering,cancellationController,adoption);
        // Only here is the run's outcome durably settled; a crash before this leaves the host's
        // record for the next coordinator to settle from.
        await this.releaseExecutions(claim.turn_id).catch(error=>log('warn','execution_release_failed',{turn_id:claim.turn_id,...errorFields(error)}));
        return outcome;
      });
    } finally {
      // The abandoned coordinator already recorded this identity with the parked result. A
      // recovered run gets a distinct terminal fact after the host's actual outcome is known.
      const priorTerminal=!!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`terminal:${claim.turn_id}:${claim.dispatch_attempt}`);
      const count=adoption?(db.query('SELECT adoptions FROM executions WHERE execution_id=?').get(adoption.execution.execution_id) as {adoptions:number}).adoptions:0;
      recordSessionEvent({eventId:priorTerminal
        ?`recovered-terminal:${claim.turn_id}:${claim.dispatch_attempt}:${count}`
        :`terminal:${claim.turn_id}:${claim.dispatch_attempt}`,sessionId:session.id,inputId:input.id,turnId:claim.turn_id,kind:'run',payload:{run:this.owner.run(nativeRunId(claim.turn_id))}});
      // A drain's proven-unsent requeue is a handoff, not a provider failure.
      // Any standing role (the Inbox, the repair agent, …) whose provider just refused it can move.
      if(!this.draining)maybeStartStandingRoleFailover(getSessionById(session.id));
      if(session.provider_id==='codex'&&(process.platform==='linux'||process.env.CONCIERGE_CODEX_RUNNER))await this.auditCodexTurn(claim.turn_id).catch(error=>
        log('warn','codex_process_audit_failed',{turn_id:claim.turn_id,...errorFields(error)}));
      const ownedClient=this.testCodexClients.get(claim.turn_id);
      const terminal=db.query('SELECT status FROM turns WHERE id=?').get(claim.turn_id) as {status:string}|null;
      if(ownedClient&&terminal)await this.testCodexClients.closeIfTerminal(claim.turn_id,terminal.status).catch(error=>
        log('warn','codex_test_client_close_failed',{turn_id:claim.turn_id,...errorFields(error)}));
    }
  }
  /**
   * Both owner compositions (index.ts and session-runtime.ts) start this, so the retry lives with
   * the host that records the intents. The audit at turn end usually runs before the turn row is
   * marked done and defers; this sweep is what completes it.
   */
  startCodexProcessAuditSweep(stopped:()=>boolean):()=>void {
    if(process.platform!=='linux'&&!process.env.CONCIERGE_CODEX_RUNNER)return ()=>{};
    const sweep=()=>{if(!stopped())void this.reconcileCodexProcessAudits().catch(error=>
      log('error','codex_process_audit_recovery_failed',errorFields(error)));};
    sweep();
    const timer=setInterval(sweep,60_000);
    timer.unref?.();
    return ()=>clearInterval(timer);
  }
  /** An intent survives a coordinator restart; an unfinished check is retried by the sweep above. */
  async reconcileCodexProcessAudits() {
    // Every audit ever recorded stays in the ledger (6,454 intents on 2026-12-11), and fetching each
    // intent's table row every minute read ~100 MB of ledger pages on the owner loop; on a busy disk
    // that one statement blocked the owner 8.3 s. The intent and done ids carry the turn, so the
    // event-id index alone (no table rows) finds the few unfinished turns, and only those are joined.
    const turnOf=(eventId:string,prefix:string)=>Number(eventId.slice(prefix.length).split(':')[0]);
    const ids=(prefix:string)=>(db.query(`SELECT event_id FROM session_owner_events
      WHERE event_id>=? AND event_id<?`).all(`${prefix}`,`${prefix.slice(0,-1)};`) as {event_id:string}[])
      .map(row=>turnOf(row.event_id,prefix));
    const done=new Set(ids('codex-process-audit-done:'));
    const unfinished=[...new Set(ids('codex-process-audit-intent:'))].filter(turn=>Number.isSafeInteger(turn)&&!done.has(turn));
    const pending=unfinished.length===0?[]:db.query(`SELECT turn.id AS turn_id FROM turns turn
      WHERE turn.id IN (${unfinished.map(()=>'?').join(',')}) AND turn.status IN ('done','error','cancelled')
        AND EXISTS (SELECT 1 FROM session_owner_events terminal WHERE terminal.turn_id=turn.id
          AND terminal.kind='run' AND terminal.event_id>='terminal:' AND terminal.event_id<'terminal;')
      ORDER BY turn.id LIMIT 50`).all(...unfinished) as {turn_id:number}[];
    for(const row of pending)await this.auditCodexTurn(row.turn_id).catch(error=>
      log('warn','codex_process_audit_recovery_failed',{turn_id:row.turn_id,...errorFields(error)}));
    await this.followCodexProcessSightings().catch(error=>log('warn','codex_process_sighting_failed',errorFields(error)));
  }
  /**
   * Each held sighting ends one of two ways, with no agent needed for the first: every process
   * exits (the sighting settles, and a report it joined closes once all its sightings have), or
   * one is still running after the grace period (it is reported once, grouped on the open issue).
   */
  private async followCodexProcessSightings() {
    const open=db.query(`SELECT sighting.turn_id,sighting.session_id,sighting.input_id,sighting.payload_json,turn.native_run_id,
        (SELECT reported.payload_json FROM session_owner_events reported
          WHERE reported.event_id='codex-process-sighting-reported:'||sighting.turn_id) AS reported_json
      FROM session_owner_events sighting JOIN turns turn ON turn.id=sighting.turn_id
      WHERE sighting.event_id>='codex-process-sighting:' AND sighting.event_id<'codex-process-sighting;'
        AND NOT EXISTS (SELECT 1 FROM session_owner_events settled
          WHERE settled.event_id='codex-process-sighting-settled:'||sighting.turn_id)
      ORDER BY sighting.turn_id LIMIT 100`).all() as {turn_id:number;session_id:number;input_id:string;payload_json:string;
        native_run_id:string|null;reported_json:string|null}[];
    for(const row of open)await this.followCodexProcessSighting(row).catch(error=>
      log('warn','codex_process_sighting_failed',{turn_id:row.turn_id,...errorFields(error)}));
    this.settleExitedProcessReports();
  }
  private async followCodexProcessSighting(row:{turn_id:number;session_id:number;input_id:string;payload_json:string;
    native_run_id:string|null;reported_json:string|null}) {
    {
      const sighting=JSON.parse(row.payload_json) as {threadId:string;runner?:string;processes:CodexLeftoverProcess[];sightedAtMs:number};
      const reportRequestId=row.reported_json?JSON.parse(row.reported_json).requestId as string|null:null;
      // Older sightings predate runner attribution but used this runner when the relay was on.
      const sightingRunner=sighting.runner||process.env.CONCIERGE_CODEX_RUNNER?.trim();
      const alive=sightingRunner
        ?(await Promise.all(sighting.processes.map(async processRecord =>
          await runnerMachineCall<boolean>(sightingRunner,'codex.processAlive',{process:processRecord})?processRecord:null)))
          .filter((record):record is CodexLeftoverProcess=>record!==null)
        :sighting.processes.filter(codexProcessStillRunning);
      if(!alive.length){
        recordSessionEvent({eventId:`codex-process-sighting-settled:${row.turn_id}`,sessionId:row.session_id,inputId:row.input_id,
          turnId:row.turn_id,kind:'process_audit',payload:{outcome:'exited',requestId:reportRequestId}});
        log('info','codex_leftover_process_exited',{turn_id:row.turn_id,reported:!!reportRequestId});
        return;
      }
      if(row.reported_json||Date.now()-sighting.sightedAtMs<CODEX_PROCESS_REPORT_GRACE_MS)return;
      const title='A finished Codex turn left background processes running';
      const detail=`Codex turn ${row.turn_id} (session concierge:${row.session_id}, thread ${sighting.threadId}) finished, and ${alive.length} non-browser process(es) bearing its exact thread ID were still running ${Math.round((Date.now()-sighting.sightedAtMs)/60_000)} minutes later outside Concierge-owned execution units: ${JSON.stringify(alive)}. `+
        'Inspect current PID and start time before stopping unneeded work. Intentional work needs a registered command watch or another durable supervisor. Concierge closes this report itself once every recorded process has exited.';
      const receipt=await this.owner.reportAgentIssue({source:{inputId:row.input_id,runId:row.native_run_id??nativeRunId(row.turn_id)},
        actionId:`codex-leftover-process-${row.turn_id}`,issueKey:'codex-leftover-process',title,text:detail});
      const requestId=(receipt as any)?.report?.requestId??null;
      recordSessionEvent({eventId:`codex-process-sighting-reported:${row.turn_id}`,sessionId:row.session_id,inputId:row.input_id,
        turnId:row.turn_id,kind:'process_audit',payload:{requestId}});
      log('warn','codex_leftover_process_reported',{turn_id:row.turn_id,session_id:row.session_id,processes:alive,
        request_id:requestId,deduplicated:(receipt as any)?.deduplicated===true});
    }
  }
  private settleExitedProcessReports() {
    // Recomputed every sweep, so a restart between a sighting settling and its report closing loses nothing.
    const reports=db.query(`SELECT DISTINCT request.request_id FROM session_owner_events reported
      JOIN inbox_requests request ON request.request_id=json_extract(reported.payload_json,'$.requestId') AND request.state='open'
      WHERE reported.event_id>='codex-process-sighting-reported:' AND reported.event_id<'codex-process-sighting-reported;'`).all() as {request_id:string}[];
    for(const {request_id:requestId} of reports){
      // A grouped report stays open while any sighting it absorbed still has a running process.
      const waiting=db.query(`SELECT 1 FROM session_owner_events reported
        WHERE reported.event_id>='codex-process-sighting-reported:' AND reported.event_id<'codex-process-sighting-reported;'
          AND json_extract(reported.payload_json,'$.requestId')=?
          AND NOT EXISTS (SELECT 1 FROM session_owner_events settled
            WHERE settled.event_id='codex-process-sighting-settled:'||reported.turn_id) LIMIT 1`).get(requestId);
      if(waiting)continue;
      try {
        if(settleExitedProcessReport(requestId,'Concierge rechecked each PID and its start time.'))
          log('info','codex_leftover_process_report_settled',{request_id:requestId});
      } catch(error){log('warn','codex_leftover_process_report_settle_failed',{request_id:requestId,...errorFields(error)});}
    }
  }
  private codexProcessAuditReady(turnId:number,sessionId:number) {
    const turn=db.query('SELECT status FROM turns WHERE id=?').get(turnId) as {status:string}|null;
    if(!turn||!['done','error','cancelled'].includes(turn.status))return false;
    if(db.query(`SELECT 1 FROM turns WHERE session_id=? AND id<>? AND status IN ('running','delivering') LIMIT 1`)
      .get(sessionId,turnId))return false;
    // The Mac Codex app can use the same server thread without a Concierge turn row.
    return !db.query(`SELECT 1 FROM sessions WHERE id=?
      AND json_extract(native_metadata_json,'$.codexLifecycle.state') IN ('running','uncertain')`).get(sessionId);
  }
  private async auditCodexTurn(turnId:number) {
    if(this.codexProcessAudits.has(turnId))return;
    if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`codex-process-audit-done:${turnId}`))return;
    this.codexProcessAudits.add(turnId);
    try {
      const row=db.query(`SELECT turn.session_id,turn.accepted_input_id,turn.native_run_id,session.agent_session_uuid,session.native_metadata_json,
          session.provider_id
        FROM turns turn JOIN sessions session ON session.id=turn.session_id
        WHERE turn.id=?`)
        .get(turnId) as {session_id:number;accepted_input_id:string;native_run_id:string|null;agent_session_uuid:string|null;
          native_metadata_json:string|null;provider_id:string}|null;
      if(!row)throw new Error('Codex process audit intent has no turn.');
      // A Codex refusal (model capacity or allowance) moves a new session's first turn to another
      // provider and clears its Codex thread, so nothing here names a thread to check; both reroutes
      // run only after an attempt with no tool use or output. Its intent is settled with that cause; before 2026-11-12 it failed every minute for days.
      if(row.provider_id!=='codex'){
        recordSessionEvent({eventId:`codex-process-audit-done:${turnId}`,sessionId:row.session_id,
          inputId:row.accepted_input_id,turnId,kind:'process_audit',payload:{reason:'session-left-codex',provider:row.provider_id}});
        log('info','codex_process_audit_settled_off_codex',{turn_id:turnId,session_id:row.session_id,provider:row.provider_id});
        return;
      }
      // A terminal event records the coordinator's attempt, including one that parks because
      // provider completion is uncertain. Only a settled turn proves its tools have stopped.
      if(!this.codexProcessAuditReady(turnId,row.session_id))return;
      if(!row.agent_session_uuid){
        recordSessionEvent({eventId:`codex-process-audit-done:${turnId}`,sessionId:row.session_id,
          inputId:row.accepted_input_id,turnId,kind:'process_audit',payload:{reason:'no-provider-thread'}});
        return;
      }
      const savedRunner=row.native_metadata_json?JSON.parse(row.native_metadata_json)?.providerRunner:null;
      const runner=typeof savedRunner==='string'&&savedRunner? savedRunner : process.env.CONCIERGE_CODEX_RUNNER?.trim()||null;
      const remaining=runner
        ?await runnerMachineCall<CodexLeftoverProcess[]>(runner,'codex.leftoverProcesses',{threadId:row.agent_session_uuid})
        :await codexLeftoverProcesses(row.agent_session_uuid);
      if(!this.codexProcessAuditReady(turnId,row.session_id))return;
      // A sighting is held, not reported: most detached jobs (a build, a short wait) finish on
      // their own within minutes, and only one that keeps running needs anyone's attention.
      // A restart between this write and the checked event rescans with a new payload; keep the first.
      if(remaining.length&&!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(`codex-process-sighting:${turnId}`))
        recordSessionEvent({eventId:`codex-process-sighting:${turnId}`,sessionId:row.session_id,
        inputId:row.accepted_input_id,turnId,kind:'process_audit',
        payload:{threadId:row.agent_session_uuid,runner,processes:remaining,sightedAtMs:Date.now()}});
      recordSessionEvent({eventId:`codex-process-audit-done:${turnId}`,sessionId:row.session_id,
        inputId:row.accepted_input_id,turnId,kind:'process_audit',payload:{threadId:row.agent_session_uuid,remaining:remaining.length}});
    } finally {this.codexProcessAudits.delete(turnId);}
  }
  settleSetupFailure(claim:Pick<QueuedTurnClaimRow,'turn_id'|'dispatch_attempt'>,error:unknown) {
    const boundary=getRunningTurnDispatchBoundary(claim.turn_id,this.options.instanceId,claim.dispatch_attempt);
    if(!boundary)return false;
    const message=error instanceof Error?error.message:String(error);
    if(!boundary.admissionIntended&&!boundary.unsafeSteering&&!boundary.durableArtifactActivity){
      if(error instanceof RunnerUnreachableError&&requeueOrphanedPreAdmissionTurn(claim.turn_id,this.options.instanceId,
        Date.now()+providerRetryDelayMs(claim.dispatch_attempt)))return true;
      return failRunningTurnAndReleaseSession(claim.turn_id,this.options.instanceId,message);
    }
    return parkRunningTurnAfterProviderFailure({turnId:claim.turn_id,ownerInstanceId:this.options.instanceId,dispatchAttempt:claim.dispatch_attempt,failureClass:'parked_ambiguous',error:message});
  }
  /**
   * Follow-ups the previous coordinator had queued for this turn but never wrote to the agent are
   * provably unsent: they fail back to their own queue. One it was writing is settled by the host's
   * record: written means Claude's pickup decides it (during replay or later), absent means unsent.
   */
  private async settleUnsentSteering(turnId:number,execution:ExecutionRow) {
    const rows=db.query(`SELECT steering.id,steering.status,input.id AS input_id FROM turn_steering_messages steering INDEXED BY steering_unsettled_turn
      LEFT JOIN session_inputs input INDEXED BY session_inputs_steering ON input.steering_id=steering.id
      WHERE steering.turn_id=? AND steering.status IN ('queued','sending')`).all(turnId) as {id:number;status:string;input_id:string|null}[];
    // 'queued' was never handed to the provider by anyone: provably unsent.
    for(const row of rows)if(row.status==='queued')markTurnSteeringMessageFailed(row.id,'Concierge restarted before this message was sent to the agent; it was never delivered.');
    const sending=rows.filter(row=>row.status==='sending');
    if(!sending.length)return;
    // The daemon's own history decides a Codex follow-up (recoveredSteeringClientIds).
    if(execution.supervisor==='codex-daemon')return;
    // A host records a write before making it, then records whether it completed. Only those
    // records prove anything: no attempt means unsent; a recorded failure means unsent; a
    // completed write is decided by Claude's pickup; anything unreadable or unfinished stays uncertain.
    const attempted=new Set<string>(),completed=new Set<string>(),failed=new Set<string>();
    let readable=true;
    try {
      for await(const frame of execution.supervisor===RUNNER_SUPERVISOR?new RunnerHostAccess(execution.execution_id).journal():streamJournal(execution.directory)) {
        if(frame.k==='i'&&frame.d?.meta?.kind==='steering'&&typeof frame.d.meta.clientMessageId==='string')attempted.add(frame.d.id);
        if(frame.k==='c'&&frame.d?.op==='written')completed.add(frame.d.id);
        if(frame.k==='c'&&frame.d?.op==='write-failed')failed.add(frame.d.id);
      }
    } catch(error){readable=false;log('warn','execution_journal_unreadable',{execution_id:execution.execution_id,...errorFields(error)});}
    for(const row of sending) {
      const command=row.input_id?`steer-${row.input_id}`:null;
      if(!readable||!command){markTurnSteeringMessageAmbiguous(row.id,'Concierge restarted while sending this message and its delivery cannot be confirmed.');continue;}
      if(!attempted.has(command)||failed.has(command)){markTurnSteeringMessageFailed(row.id,'Concierge restarted before this message was written to the agent; it was never delivered.');continue;}
      if(!completed.has(command))markTurnSteeringMessageAmbiguous(row.id,'Concierge restarted while this message was being written to the agent; its delivery cannot be confirmed.');
    }
  }
  /** After the turn's outcome is durably the owner's, its host may let its record go. */
  private async releaseExecutions(turnId:number) {
    for(const execution of db.query("SELECT * FROM executions WHERE turn_id=? AND state IN ('live','exited')").all(turnId) as ExecutionRow[])
      await releaseExecution(execution);
  }
  /** What Claude's record of picking up an earlier coordinator's follow-up means for its delivery. */
  private recoveredSteering(clientMessageId:string,outcome:'acknowledged'|'unacknowledged') {
    const row=db.query('SELECT steering_id,session_id,turn_id FROM session_inputs WHERE id=?').get(clientMessageId) as {steering_id:number|null;session_id:number;turn_id:number|null}|null;
    if(!row?.steering_id)return;
    // Only states this evidence can move: an acknowledgement upgrades sending or uncertain to sent;
    // a missing pickup makes sending uncertain. A settled failure or delivery stays as it is.
    const status=(db.query('SELECT status FROM turn_steering_messages WHERE id=?').get(row.steering_id) as {status:string}|null)?.status;
    if(outcome==='acknowledged'&&(status==='sending'||status==='ambiguous'))markTurnSteeringMessageSent(row.steering_id);
    else if(outcome==='unacknowledged'&&status==='sending')markTurnSteeringMessageAmbiguous(row.steering_id,'The run ended before the agent recorded picking this message up.');
    else return;
    recordSessionEvent({eventId:steeringAttemptEventId(`delivery:${clientMessageId}:${outcome==='acknowledged'?'sent':'ambiguous'}`,clientMessageId,row.steering_id),sessionId:row.session_id,inputId:clientMessageId,
      turnId:row.turn_id,kind:'delivery',payload:{state:outcome==='acknowledged'?'sent':'ambiguous'}});
  }
  private async prepareOpeningCodexAccount(claim:QueuedTurnClaimRow, named:string|null, model:string|null,
    runner:string|null):Promise<{account:string;home:null}|null|'queued'|'stopped'> {
    const turnId=claim.turn_id;
    const stop=()=>turnStopWasRequested(turnId)
      &&cancelRunningTurnAndReleaseSession(turnId,this.options.instanceId,'Stopped before provider admission.');
    if(stop())return 'stopped';
    const defer=()=>{
      if(requeueOrphanedPreAdmissionTurn(turnId,this.options.instanceId,Date.now()+providerRetryDelayMs(claim.dispatch_attempt),
        {dispatchAttempt:claim.dispatch_attempt,allowPriorAttemptAcknowledgement:true}))return 'queued' as const;
      if(stop())return 'stopped' as const;
      throw new Error('The queued Codex turn could not be safely returned before admission.');
    };
    const admissionHeld=()=>this.codexSwitching||codexAdmissionHeld();
    if(admissionHeld())return defer();
    const target=codexOpeningAccount(named,model,runner);
    if(!target){
      if(named!==null)throw new Error(`Concierge could not verify sign-in and available allowance for Codex account ${named}.`);
      return null;
    }
    const binding={account:target.label,home:null};
    if(target.active)return binding;
    const startOnActiveAccountOrDefer=()=>{
      // The forecast is a preference for unnamed openings. A live or unresolved switch
      // still fences admission, even when the previous account's allowance looks usable.
      if(named===null&&!admissionHeld()){
        const active=codexOpeningAccount(null,model,runner,{activeOnly:true});
        if(active){
          log('info','codex_opening_kept_active_account',{turn_id:turnId,runner,account:active.label,preferred_account:target.label});
          return {account:active.label,home:null};
        }
      }
      return defer();
    };
    if(runningCodexTurns(turnId)!==0||externallyRunningCodexTurns()!==0)return startOnActiveAccountOrDefer();
    try {
      const switched=await this.putCodexAccountInUse(target.source,{turnId,operationId:`opening:${turnId}:${claim.dispatch_attempt}`});
      if(stop())return 'stopped';
      if(switched.status==='completed')return binding;
      if(switched.activation?.status==='deferred')return startOnActiveAccountOrDefer();
      if(named===null){
        // The forecast's preferred account is only a preference. A switch that failed (or is
        // still unconfirmed, which holds admission and so defers) must never fail the request
        // before any work starts: on Jan 1 2027 every new Codex session died at once because the
        // runner refused tejas@chann.app while the forecast kept choosing it.
        // Past the deferred branch, a failed answer is terminal on both paths (the local one
        // reports it without an activation field).
        recordCodexMoveRefused(target.label);recordCodexMoveFailed(target.label);
        log('warn','codex_opening_switch_fell_back',{turn_id:turnId,runner,preferred_account:target.label,
          activation:switched.activation?.status??null,detail:switched.detail??null});
        return startOnActiveAccountOrDefer();
      }
      throw new Error(switched.detail??`Codex could not confirm the switch to ${target.label}.`);
    } catch (error) {
      if(stop())return 'stopped';
      if(named===null){
        // A switch that threw proves nothing about the login in use, so the opening waits in
        // the queue (admission holds still apply) instead of failing before any work.
        recordCodexMoveFailed(target.label);
        log('warn','codex_opening_switch_threw',{turn_id:turnId,runner,preferred_account:target.label,...errorFields(error)});
        return defer();
      }
      throw error;
    }
  }

  private async runModel(claim:QueuedTurnClaimRow,input:AcceptedSessionInput,session:SessionRow,steeringController:TurnSteeringController,closeSteering:(reason?:Error)=>void,cancellationController:TurnCancellationController,adoption?:Adoption) {
    const successor=custodySuccessorSession(session.id);
    const saved=savedTurn(claim.turn_id);
    const metadata=sessionMetadata(session);
    // Protected successors retain their assessed physical route, including explicit local
    // bindings. A later global default cannot replace the committed native association.
    const protectedEndpoint=successor?JSON.parse(successor.plan_json).nativeConnection?.endpoint:undefined;
    if(successor)assertCustodyRunnerBinding(metadata.providerRunner,protectedEndpoint);
    const runnerTarget=successor?protectedEndpoint?.relayRunner??null:chooseTurnRunner(session,metadata);
    let boundAccount:{account:string;home:string|null}|null=adoption?.processor.account??null;
    const body=JSON.parse(input.payload_json),payload=input.kind==='create'?body.firstInput:body;
    const opening:string|null|undefined=!adoption&&input.kind==='create'?body.openingAccount:undefined;
    if(opening!==undefined&&session.provider_id==='codex'){
      const choice=await this.prepareOpeningCodexAccount(claim,opening,claim.provider_model??metadata.model??null,runnerTarget);
      if(choice==='stopped'){cancellationController.register(async()=>{});closeSteering();return;}
      if(choice==='queued'){closeSteering();return;}
      boundAccount=choice;
    }
    if(typeof opening==='string'&&session.provider_id==='claude-code'){
      boundAccount=namedClaudeOpeningAccount(opening,claim.provider_model??getClaudePreferredModel(session.id,claim.turn_id)??metadata.model??null,runnerTarget);
      if(!boundAccount)throw new Error(`Claude account ${opening} could not be verified for sign-in and available allowance.`);
    }
    if(!adoption&&saved?.saved_kind==='banked'&&!saved.saved_manual_start&&saved.saved_account===API_CREDITS_ACCOUNT) {
      // Banked work on the API credit (saved-work.ts bankedApiRoute) binds no subscription account.
      if(saved.saved_boundary_ms===null||saved.saved_boundary_ms<=Date.now()||metadata.claudeRoute!=='api-credits') {
        if(!yieldBankedTurn(claim.turn_id,this.options.instanceId))throw new Error('Banked API-credit turn declined after admission; exact turn needs reconciliation.');
        closeSteering();
        return;
      }
    }
    else if(!adoption&&saved?.saved_kind==='banked'&&!saved.saved_manual_start&&metadata.claudeRoute==='api-credits') {
      // An API-route session's banked turn bound to anything but the credit is stale; it never takes a subscription account.
      if(!yieldBankedTurn(claim.turn_id,this.options.instanceId))throw new Error('Banked API-credit turn declined after admission; exact turn needs reconciliation.');
      closeSteering();
      return;
    }
    else if(!adoption&&saved?.saved_kind==='banked'&&!saved.saved_manual_start) {
      const usage=session.provider_id==='codex'||session.provider_id==='claude-code'||session.provider_id==='antigravity'
        ?providerAccountUsage(session.provider_id):null;
      const rooms=usage&&['codex','claude-code','antigravity'].includes(session.provider_id)
        ?savedWorkAccountRooms(session.provider_id as ProviderKey|'antigravity',usage,Date.now(),
          session.provider_id==='claude-code'
            ?claim.provider_model??getClaudePreferredModel(session.id,claim.turn_id)??sessionMetadata(session).model??null
            :undefined,runnerTarget):[];
      const choice=chooseAccountForTurn({accounts:rooms,
        bound:saved.saved_account?{account:saved.saved_account,reason:'spending-this-window'}:null,prefer:null});
      if(!saved.saved_account||saved.saved_boundary_ms===null||saved.saved_boundary_ms<=Date.now()
        ||choice.account!==saved.saved_account) {
        if(!yieldBankedTurn(claim.turn_id,this.options.instanceId))throw new Error('Banked account declined after admission; exact turn needs reconciliation.');
        closeSteering();
        return;
      }
      boundAccount={account:choice.account,home:choice.home};
    }
    const channel=session.slack_channel_id?getChannel(session.slack_channel_id):null;
    const outsideCodex=session.provider_id==='codex'&&metadata.outside===true;
    // A runner-bound conversation resolves its stable project identity on that machine. Owner
    // absolute cwd paths are retained for presentation only and never go into a remote manifest.
    const onRunner=!adoption&&!!runnerTarget&&(session.provider_id==='claude-code'||session.provider_id==='antigravity'||outsideCodex);
    if(providerRunnerForSession(session).status==='legacy'
      &&((onRunner&&session.agent_session_uuid===null)||(session.agent_session_uuid!==null&&nativeConversationHome(db,session,metadata,getSessionById).known)))
      updateSessionMetadata(session.id,{providerRunner:runnerTarget});
    let cwd=onRunner?'':this.cwd(session);
    if(onRunner) {
      const resolved=typeof metadata.projectName==='string'
        ?await runnerMachineCall<{cwd:string}>(runnerTarget!,'projects.resolve',{project:metadata.projectName,path:metadata.projectPath??''})
        :await runnerMachineCall<{cwd:string}>(runnerTarget!,'projects.default',{});
      cwd=resolved.cwd;
    }
    const canvasSpeech=!!canvasSpeechContext(input);
    const passiveAttachments=canvasSpeech?this.owner.attachments(passiveContextAttachments(input)):[];
    const attachments=this.owner.attachments([...new Set([...(payload.attachments??[]),...(canvasSpeech?[]:passiveContextAttachments(input))])]);
    // An adopted run continues exactly what was started: the same words, files and folders, never
    // a re-preparation that could differ from what the agent already read.
    let prompt=adoption?String(adoption.processor.replayPrompt):this.prompt(input),staging:string|null=adoption?.processor.staging??null;
    const originalProviderPrompt=prompt;
    const additionalDirs=adoption?[...adoption.processor.runAdditionalDirs as string[]]:[...(metadata.additionalDirs??parseAdditionalPaths(channel))];
    // A new Claude turn may run on a runner machine (RUNNERS.md, "Turns on a runner"): it then
    // carries its files' bytes and a run token, and nothing in it relies on this machine.
    const sharedCodex=!adoption&&session.provider_id==='codex'&&metadata.outside!==true&&executionHostsEnabled();
    const stagedFiles:{path:string;base64:string}[]=[];
    const canvasPassiveFileContext:string[]=[];
    try {
      if(attachments.length&&metadata.interactionPolicy==='consultation-only')throw new ProviderCapabilityUnavailableError('attachments','Information-only consultation cannot read attached files.');
      if(!adoption&&(attachments.length||passiveAttachments.length)&&!isWebChat(session.provider_id)) {
        staging=await mkdtemp(join(tmpdir(),`concierge-native-${claim.turn_id}-`));additionalDirs.push(staging);
        const transcripts=[];for(const attachment of attachments){const path=join(staging,`${attachment.id}-${attachment.name}`);await writeFile(path,Buffer.from(attachment.base64,'base64'),{mode:0o600});if(onRunner)stagedFiles.push({path,base64:attachment.base64});prompt+=`\nAttached ${attachment.contentType} file ${JSON.stringify(attachment.name)}: ${path}`;if(attachment.contentType.startsWith('audio/')){if(attachment.transcriptText)transcripts.push({slackFileId:attachment.id,title:attachment.name,text:attachment.transcriptText,source:'local' as const});else{const heard=await attachedRecordingWords({slackFileId:attachment.id,title:attachment.name,path});if(heard.transcript)transcripts.push(heard.transcript);if(heard.note)prompt+=`\n${heard.note}`;}}}const transcript=transcriptionPrompt(transcripts.filter(item=>!payload.text?.includes(item.text)));prompt+=transcript?`\n\n${transcript}`:'';
        if(canvasSpeech) {
          const savedTranscripts=[];
          for(const attachment of passiveAttachments) {
            const path=join(staging,`${attachment.id}-${attachment.name}`);
            await writeFile(path,Buffer.from(attachment.base64,'base64'),{mode:0o600});
            if(onRunner)stagedFiles.push({path,base64:attachment.base64});
            canvasPassiveFileContext.push(JSON.stringify({id:attachment.id,name:attachment.name,contentType:attachment.contentType,path}));
            if(attachment.contentType.startsWith('audio/')) {
              if(attachment.transcriptText)savedTranscripts.push({slackFileId:attachment.id,title:attachment.name,text:attachment.transcriptText,source:'local' as const});
              else {
                const heard=await attachedRecordingWords({slackFileId:attachment.id,title:attachment.name,path});
                if(heard.transcript)savedTranscripts.push(heard.transcript);
                if(heard.note)canvasPassiveFileContext.push(JSON.stringify({id:attachment.id,note:heard.note}));
              }
            }
          }
          const savedTranscript=transcriptionPrompt(savedTranscripts);
          if(savedTranscript)canvasPassiveFileContext.push(savedTranscript);
        }
      }
      const nativeContext=metadata.interactionPolicy!=='consultation-only'&&!isWebChat(session.provider_id);
      let canvasApplicationContext:string|null=null;
      if(nativeContext&&!adoption) {
        const runId=nativeRunId(claim.turn_id);
        // His meanings for his own terms in these words, so no agent guesses at one (thesaurus-context.ts).
        const [thesaurus,interests]=await Promise.all([
          (this.options.thesaurusContext??thesaurusTurnContext)(prompt,humanAuthored(input)?'human':'other'),
          canvasSpeech || metadata.inbox ? null : interestTurnContext(interestRequestText(input,payload.text),this.capabilityClient,claim.turn_id),
        ]);
        // On a machine configured for it (the Mac), a start while the machine is crowded says so, unless
        // the work is one he is waiting on. The notice comes at turn start; running turns are never steered.
        const crowdConfig=crowdingConfig(),crowding=crowdConfig?readCrowding(db,crowdConfig):null;
        const crowdNotice=crowding?.crowded&&!workIsHisToWaitOn(db,claim.turn_id)?crowdingNotice(crowding):null;
        canvasApplicationContext=canvasSpeechApplicationContext(input,runId,session.id);
        if(canvasApplicationContext)canvasApplicationContext=`${canvasApplicationContext}\n\n${thesaurus}${passiveContextPrompt(input)}${canvasPassiveFileContext.length?`\n\n<saved-context-files>\n${canvasPassiveFileContext.join('\n')}\n</saved-context-files>`:''}`;
        else {
          const turnContext=sessionTurnContext(input,runId,{unnamed:!metadata.title?.trim(),thesaurus,
            budget:session.provider_id==='codex'?budgetBriefWithProviderRoom('codex',Date.now()):null,
            notice:[crowdNotice,saved?.saved_kind==='banked'?'This work was banked to use spare allowance. Follow the same delivery and approval rules as daytime work. In your final answer, say what shipped and what remains. This run may stop at its allowance or a deployment boundary and resume later.':null].filter(Boolean).join('\n\n')||null});
          if(successor)canvasApplicationContext=[`${sessionInputIdentityContext(input,runId)}\n\n${turnContext}\n\n${prompt.slice(originalProviderPrompt.length)}`,interests].filter(Boolean).join('\n\n');
          else prompt=[sessionInputEnvelope(input,runId,[prompt,turnContext].filter(Boolean).join('\n\n')),interests].filter(Boolean).join('\n\n');
        }
      }
      const replayPrompt=prompt,runAdditionalDirs=[...additionalDirs];
      if(onRunner) {
        for(let index=0;index<runAdditionalDirs.length;index++) {
          const directory=runAdditionalDirs[index]!;
          if(staging&&directory===staging)continue;
          const remote=await runnerMachineCall<{cwd:string}>(runnerTarget!,'projects.locate',{location:directory}).catch(error=>{
            throw new ProviderCapabilityUnavailableError('execution',`An additional folder cannot be resolved on runner ${runnerTarget}: ${error instanceof Error?error.message:String(error)}`);
          });
          runAdditionalDirs[index]=remote.cwd;
        }
      }
      let launchClaudeExecutable:string|undefined;
      const underlying=this.options.providers[session.provider_id];
      const provider:AgentProvider={id:session.provider_id,capabilities:underlying?.capabilities,
        fork:async()=>{throw new Error('Native fork uses its exact control turn.');},
        run:async prepared=>{
          // The claimed turn, its execution record and its input are on disk before any provider
          // (Claude, Codex or ChatGPT) is started or told anything.
          await ledgerDurable({kind:'provider_input',id:input.id});
          if(!adoption&&this.draining)throw new OwnerDrainBeforeProviderAdmissionError();
          if(!adoption&&session.provider_id==='claude-code')
            assertClaudeConversationRetryStillOwned(input.id,session.id,claim.turn_id,claim.dispatch_attempt);
          if(boundLabInvocation(input)&&!labInvocationBindingMatches(input))throw new ProviderCapabilityUnavailableError('send','The Lab participant’s provider, model or effort changed; no replacement execution was submitted.');
          // A run taken back after a restart takes messages again only once its history is rebuilt;
          // what the restart returned to the queue meanwhile goes into it then.
          if(adoption&&prepared.onSteeringReady){
            const ready=prepared.onSteeringReady;
            prepared={...prepared,onSteeringReady:sender=>{ready(sender);queueMicrotask(()=>this.pullWaitingInputs(session.id));}};
          }
          let actual=prepared;
          // New Codex turns always use the shared daemon. Retain the old host path only
          // to finish an execution recorded before this change.
          const outside=session.provider_id==='codex'&&metadata.outside===true;
          const privateCodex=session.provider_id==='codex'&&!outside&&!!adoption&&adoption.execution.supervisor!=='codex-daemon';
          const kept={replayPrompt,runAdditionalDirs,staging,account:prepared.accountLabel&&(session.provider_id==='claude-code'||session.provider_id==='antigravity'||privateCodex)
            ?{account:prepared.accountLabel,home:(session.provider_id==='codex'?prepared.environment?.CODEX_HOME:prepared.environment?.CLAUDE_CONFIG_DIR)??null}:null};
          if(outside) {
            if(!adoption&&!executionHostsEnabled())throw new ProviderCapabilityUnavailableError('execution','An outside run needs an execution host on this machine.');
            actual=adoption?this.adoptedOutsideRun(prepared,adoption):this.outsideRun(prepared,claim,session,kept,onRunner?runnerTarget!:undefined);
          } else if(session.provider_id==='antigravity') {
            if(!adoption&&!executionHostsEnabled())throw new ProviderCapabilityUnavailableError('execution','Google work requires a durable execution host on this machine.');
            actual=adoption?this.adoptedRun(prepared,adoption)
              :onRunner?this.hostedRun(prepared,claim,session,kept,'agy',stagedFiles,runnerTarget!)
                :this.hostedRun(prepared,claim,session,kept,antigravityExecutable());
          } else if(onRunner) {
            actual=this.hostedRun(prepared,claim,session,kept,'claude',stagedFiles,runnerTarget!);
          } else if(session.provider_id==='claude-code'&&(adoption||executionHostsEnabled())) {
            actual=adoption?this.adoptedRun(prepared,adoption):this.hostedRun(prepared,claim,session,kept,launchClaudeExecutable);
          } else if(privateCodex) {
            actual=this.adoptedRun(prepared,adoption!,MANAGED_CODEX);
          } else if(session.provider_id==='codex'&&(adoption||executionHostsEnabled())) {
            // The readiness wait ended before provider admission. Keep admission and execution
            // intent adjacent, with no await between them, so drain can requeue a waiting turn.
            // The shared daemon already outlives Concierge; recording the run lets the next Concierge follow it.
            actual=adoption?this.adoptedCodexRun(actual,adoption,session):this.trackedCodexRun(actual,claim,session,kept,input);
          }
          // An adopted run's admission was retained when it started, and a Stop requested meanwhile
          // must still reach its process, so it is not re-checked here.
          // A ChatGPT run taken back after a restart uses the admission its send was made under.
          if(successor){
            let client=this.custodyCodexClients.get(session.id);
            if(!client){client=this.custodyClient(sessionMetadata(session).providerRunner);this.custodyCodexClients.set(session.id,client);}
            const protectedRun=protectedCustodyRun(claim.turn_id,this.options.instanceId,claim.dispatch_attempt,
              {client,observeProcesses:this.options.custodyObserveProcesses})!;
            custodyConnection(client).protect(protectedRun.plan.nativeConnection);
            if(!adoption)await custodyConnection(client).assert(protectedRun.plan.nativeConnection);
            actual={...actual,...(custodyPlacement(claim.turn_id)?{prompt:JSON.parse(input.payload_json).text}:{}),cwd:protectedRun.plan.cwd,
              additionalDirs:[...protectedRun.plan.runtimeWorkspaceRoots].filter(path=>path!==protectedRun.plan.cwd),
              custodySuccessor:protectedRun,appServerClient:client};
          }
          if(!adoption&&this.draining)throw new OwnerDrainBeforeProviderAdmissionError();
          const followed=adoption&&isWebChat(session.provider_id)?JSON.parse(getAcceptedSessionInput(input.id)!.receipt_json??'{}').admission??null:null;
          const admission=adoption?followed:this.retainAdmission(claim,input,session,actual,attachments);
          if(adoption&&isWebChat(session.provider_id)&&!admission)throw new ProviderDispatchError({message:'The web chat send this run made has no retained admission; it cannot be followed.',terminalConfirmed:false,toolsUsed:[]});
          if(adoption&&isWebChat(session.provider_id)){
            await this.ownerServing;
            log('info','chatgpt_run_follow_started',{turn_id:claim.turn_id,execution_id:adoption.execution.execution_id});
          }
          if(isWebChat(session.provider_id)&&admission) {
            // Only a person's or an asking agent's own words are ever typed into ChatGPT. Concierge's
            // service notices (cancellations, returns, reminders) are for agents and stop here.
            if(input.origin==='service'&&!boundLabInvocation(input))throw new ProviderCapabilityUnavailableError('send','A web chat receives only a person’s request, an asking agent’s request, or an exact bound Lab invocation; a service notice is not sent.');
            if(!this.capabilityClient)throw new ProviderCapabilityUnavailableError('send','The web chat capability is not configured.');
            if(admission.purpose!=='chat'||admission.policy!=='standard')throw new ProviderCapabilityUnavailableError('send','A web chat does not support this purpose or consultation policy.');
            if(session.provider_id==='gemini-web'&&attachments.length)throw new ProviderCapabilityUnavailableError('attachments','Gemini takes words only; files cannot be sent to it.');
            // The send and its answer live in Thinkering's ChatGPT capability, keyed by this run id;
            // recording that custody before the send lets the next Concierge follow the run through an
            // update instead of the update waiting for ChatGPT to finish (Tejas, 2026-10-09).
            if(!adoption)retainExecutionIntent({executionId:newExecutionId(),turnId:claim.turn_id,dispatchAttempt:claim.dispatch_attempt,sessionId:session.id,provider:session.provider_id,
              directory:'',coordinatorInstanceId:this.options.instanceId,supervisor:'capability-host',processor:{replayPrompt,runAdditionalDirs,staging:null,account:null}});
            const create=session.provider_id==='gemini-web'?this.capabilityClient.createGeminiProvider:this.capabilityClient.createChatGptProvider;
            const webProvider=create.call(this.capabilityClient,{run:{operationId:input.id,sessionId:`concierge:${session.id}`,inputId:input.id,runId:admission.runId},admission:admission as ChatGptAdmission,attachments:attachments.map(({transcriptText,...file})=>file),
              onEvidence:evidence=>this.capabilityEvidence(input,claim.turn_id,evidence),onNativeBinding:binding=>updateSessionMetadata(session.id,{nativeBinding:binding}),
              onConversationTitle:title=>adoptProviderConversationTitle(session.id,title),
              ...(adoption?{follow:{onLive:()=>{recordLiveAdoption(adoption.execution.execution_id);
                log('info','chatgpt_run_followed',{turn_id:claim.turn_id,execution_id:adoption.execution.execution_id,still_running:true});}}}:{})});
            if(!adoption&&!markTurnProviderAdmissionIntended(claim.turn_id,this.options.instanceId,claim.dispatch_attempt))
              throw new Error('Provider admission intent could not be persisted for the current turn attempt.');
            if(session.provider_id==='gemini-web')return webProvider.run(actual).catch(error=>{noteGeminiChannelFailure(error,session.id,claim.dispatch_attempt);throw error;});
            return webProvider.run(actual)
              .then(result=>{
                noteChatgptModel(result.text);
                const body=result.text.replace(/^Answered by ChatGPT model[^\n]*\n*/,'').trim();
                if(!body){
                  throw new ProviderDispatchError({message:'ChatGPT returned a proof line without an answer body.',terminalConfirmed:false,toolsUsed:[],failureClass:'retryable'});
                }
                return result;
              },error=>{noteChatgptChannelFailure(error,session.id,claim.dispatch_attempt);throw error;});
          }
          if(outside){
            // Older owners advertised steering for outside CLI turns, whose one-shot input has no
            // receiver. Adoption first marks those attempts unsent; bring each exact input back
            // to this session's FIFO before following the independent process again.
            this.pullWaitingInputs(session.id);
            if(!adoption&&!markTurnProviderAdmissionIntended(claim.turn_id,this.options.instanceId,claim.dispatch_attempt))
              throw new Error('Provider admission intent could not be persisted for the current turn attempt.');
            return runOutsideCodexTurn(actual as OutsideRun);
          }
          if(!underlying)throw new ProviderCapabilityUnavailableError('send',`${session.provider_id} is unavailable; no provider substitution was attempted.`);
          if(!adoption&&!markTurnProviderAdmissionIntended(claim.turn_id,this.options.instanceId,claim.dispatch_attempt))
            throw new Error('Provider admission intent could not be persisted for the current turn attempt.');
          return underlying.run(actual);
        }};
      return await executeAgentTurn({
      presentation:'native',inputId:input.id,turnKind:'native',turnId:claim.turn_id,session,provider,providerId:session.provider_id,providerLabel:session.provider_id,
      text:claim.turn_user_text,prompt,cwd,additionalDirs,model:claim.provider_model??undefined,reasoningEffort:claim.reasoning_effort??undefined,
      baseSystemPrompt:nativeContext?[sessionInputInstructions({
        standing:[metadata.inbox?`${INBOX_INSTRUCTIONS}\n\n${ATTENTION_INSTRUCTION}`:null,
          isWritingSession(session)?WRITING_SESSION_STANDING:null].filter(Boolean).join('\n\n')||null}),canvasApplicationContext].filter(Boolean).join('\n\n'):undefined,
      exactProviderInput:!!canvasSpeechContext(input)||!!successor,
      unreplayableAttachmentCount:attachments.length,
      interactionPolicy:metadata.interactionPolicy??'standard',
      ownerInstanceId:this.options.instanceId,dispatchAttempt:claim.dispatch_attempt,steeringController,closeSteering,cancellationController,
      providerEnvironment:{CONCIERGE_SOURCE_INPUT_ID:input.id,CONCIERGE_SOURCE_RUN_ID:nativeRunId(claim.turn_id),
        // Commit provenance under names nothing else reads, so the Mac's SSH to the server
        // can carry them and a commit made there still names its real session.
        CONCIERGE_COMMIT_SESSION:commitSessionIdentity(session.id),CONCIERGE_COMMIT_INPUT:input.id,
        ...(onRunner?{CONCIERGE_PROVIDER_RUNNER:runnerTarget!}:{
          CONCIERGE_ROUTER_ACTIONS:installedRouterActionsPath(),
          CONCIERGE_CODEX_CLI:Bun.which('codex')||join(homedir(),'.local','bin','codex')}),
        CONCIERGE_MAC_NEED:process.platform==='darwin'&&typeof payload.machineNeed?.kind==='string'?payload.machineNeed.kind:'',
        // A runner's agents can reach this owner only over its network entrance, with this run's token.
        ...(onRunner?agentRunEnvironment({turnId:claim.turn_id,sessionId:session.id},process.env,{network:true}):{})},
      ...(boundAccount?{boundAccount}:{}),
      ...(opening===undefined?{}:{openingAccount:opening}),
      // Admission was recorded when this run first started; taking it back is not a new admission.
      ...(adoption?{adopted:true,beforeProviderAdmission:()=>{}}
        :onRunner
          // The runner finds the Claude CLI on its own machine; a missing one is its definite refusal.
          ?{beforeProviderAdmission:()=>{}}
        :session.provider_id==='claude-code'&&executionHostsEnabled()
          ?{beforeProviderAdmission:()=>{
            try{launchClaudeExecutable=claudeExecutable();}
            catch(error){
              if(!(error instanceof HostUnavailableError))throw error;
              throw new ProviderDispatchError({message:error.message,failureClass:'retryable',terminalConfirmed:true,
                toolsUsed:[],localPrerequisiteUnavailable:true});
            }
          }}
        :sharedCodex&&!successor?{beforeProviderAdmission:()=>{
          if(this.draining)throw new OwnerDrainBeforeProviderAdmissionError();
          return waitForCodexAppServerOrDrain(codexAppServerReady(),this.drainStarted,()=>this.draining);
        }}:{beforeProviderAdmission:()=>{}}),
      services:{bindProviderSession:(sessionId,provider,uuid,account)=>{
        bindSessionProvider(sessionId,provider,uuid,account);
        // An outside run's thread lives in its own CLI process; the shared App Server must not load it.
        if(provider==='codex'&&!metadata.outside)void this.options.providerSessionBound?.(uuid).catch(error=>log('warn','codex_session_subscription_failed',{provider_thread_uuid:uuid,...errorFields(error)}));
      },deliverResult:result=>this.deliverResult(result)},
      });
    } finally {
      if(staging)await rm(staging,{recursive:true,force:true});
    }
  }
  /**
   * A new Claude run starts in its own execution host, recorded in the ledger before the host is
   * started, with what a later coordinator needs to take it back: the exact prompt, folders and
   * account, never re-derived.
   */
  private hostedRun(prepared:Parameters<AgentProvider['run']>[0],claim:QueuedTurnClaimRow,session:SessionRow,
    kept:{replayPrompt:string;runAdditionalDirs:string[];staging:string|null;account:{account:string;home:string|null}|null},executable?:string,
    runnerFiles?:HostRunnerFile[],targetRunner?:string):Parameters<AgentProvider['run']>[0] {
    const executionId=newExecutionId(),stateDir=realpathSync(process.env.CONCIERGE_STATE_DIR!);
    let runnerPrepared=prepared;
    if(targetRunner) {
      const additionalDirs=[...(prepared.additionalDirs??[])];
      for(let index=0;index<additionalDirs.length;index++)if(/(?:^|\/)concierge-turn-\d+-attachments-[^/]+$/.test(additionalDirs[index]!)) {
        additionalDirs[index]=`@runner-state/attachments/${executionId}`;
        runnerFiles??=[];
        runnerFiles.push({scope:'runner-state',relativePath:`attachments/${executionId}`,base64:'',kind:'directory'});
      }
      runnerPrepared={...prepared,additionalDirs};
    }
    const {onProgress,onProviderMessage,onProviderThreadStarted,onProviderTurnStarted,onSteeringReady,onCancellationReady,onProviderTerminal,
      onBackgroundWait,onBackgroundReportMissing,onBackgroundReleaseReady,onProviderRetry,onRetryRestartReady,onInputAcknowledged,onPreferredModel,...data}=runnerPrepared as any;
    retainExecutionIntent({executionId,turnId:claim.turn_id,dispatchAttempt:claim.dispatch_attempt,sessionId:session.id,provider:session.provider_id,
      directory:runnerFiles?'':executionDirectory(stateDir,executionId),coordinatorInstanceId:this.options.instanceId,processor:{...kept,run:data},
      ...(runnerFiles?{supervisor:RUNNER_SUPERVISOR}:{})});
    return {...runnerPrepared,transport:this.hostedTransport('launch',executionId,stateDir,executable,undefined,runnerFiles,targetRunner)} as any;
  }
  private adoptedRun(prepared:Parameters<AgentProvider['run']>[0],adoption:Adoption,executable?:string):Parameters<AgentProvider['run']>[0] {
    const stateDir=realpathSync(process.env.CONCIERGE_STATE_DIR!);
    return {...prepared,...adoption.processor.run,adopted:true,
      ...(executable===MANAGED_CODEX?{legacyPrivateCodex:true}:{}),
      onRecoveredSteering:(clientMessageId:string,outcome:'acknowledged'|'unacknowledged')=>this.recoveredSteering(clientMessageId,outcome),
      transport:this.hostedTransport(adoption.mode,adoption.execution.execution_id,stateDir,executable,undefined,
        adoption.execution.supervisor===RUNNER_SUPERVISOR?[]:undefined)} as any;
  }
  private trackedCodexRun(prepared:Parameters<AgentProvider['run']>[0],claim:QueuedTurnClaimRow,session:SessionRow,
    kept:{replayPrompt:string;runAdditionalDirs:string[];staging:string|null;account:{account:string;home:string|null}|null},input:AcceptedSessionInput):Parameters<AgentProvider['run']>[0] {
    const {onProgress,onProviderMessage,onProviderThreadStarted,onProviderTurnStarted,onSteeringReady,onCancellationReady,onProviderTerminal,
      onBackgroundWait,onBackgroundReportMissing,onBackgroundReleaseReady,onProviderRetry,onRetryRestartReady,onInputAcknowledged,onPreferredModel,onRateLimits,...data}=prepared as any;
    const executionId=newExecutionId();
    const testDedicated=agentCreatedCodexTestInput(input,session);
    const createPayload=JSON.parse(input.payload_json) as {codexNativeTestFaultDeadlineMs?:number};
    const faultDeadlineMs=createPayload.codexNativeTestFaultDeadlineMs;
    const appServerClient=testDedicated?ownerCodexAppServerClient():undefined;
    retainExecutionIntent({executionId,turnId:claim.turn_id,dispatchAttempt:claim.dispatch_attempt,sessionId:session.id,provider:'codex',
      directory:'',coordinatorInstanceId:this.options.instanceId,supervisor:'codex-daemon',processor:{...kept,agentTestDedicatedCodex:testDedicated,
        ...(testDedicated&&faultDeadlineMs?{agentTestFaultDeadlineMs:faultDeadlineMs}:{}),run:data}});
    if(appServerClient&&faultDeadlineMs)void this.testCodexClients.replace(claim.turn_id,{executionId,dispatchAttempt:claim.dispatch_attempt,faultDeadlineMs,client:appServerClient})
      .catch(error=>log('warn','codex_test_client_replace_close_failed',{turn_id:claim.turn_id,execution_id:executionId,...errorFields(error)}));
    // The daemon's hooks carry no run of their own: file this release's helpers under the Codex
    // conversation before its turn starts, so they stay the same if an update installs mid-turn.
    // Through a runner's relay the runner also pins its own helpers at the turn's start (runner.ts);
    // an App Server started by this owner's unit (the AX41's until its next restart) reads these.
    const stateDir=realpathSync(process.env.CONCIERGE_STATE_DIR!),botDir=providerOwnerEnvironment().CONCIERGE_ROUTER_BOT_DIR;
    return {...prepared,custodyOwnerSessionId:session.id,...(appServerClient?{appServerClient}:{}),onProviderThreadStarted:(threadId:string)=>{
      try{if(botDir)pinCodexThreadHooks(stateDir,threadId,executionId,botDir);}
      catch(error){
        if(custodySuccessorSession(session.id))throw error;
        log('warn','codex_hook_pin_failed',{execution_id:executionId,...errorFields(error)});
      }
      onProviderThreadStarted?.(threadId);
    }} as any;
  }
  /**
   * An outside request's run: the Codex command line in its own execution host, recorded before the
   * host starts like a Claude run, but with no inactivity limit and nothing ever written to it
   * (outside-codex.ts). Its opening words go in a private file beside the state, read once by the CLI.
   */
  private outsideRun(prepared:Parameters<AgentProvider['run']>[0],claim:QueuedTurnClaimRow,session:SessionRow,
    kept:{replayPrompt:string;runAdditionalDirs:string[];staging:string|null;account:{account:string;home:string|null}|null},targetRunner?:string):Parameters<AgentProvider['run']>[0] {
    const executionId=newExecutionId(),stateDir=realpathSync(process.env.CONCIERGE_STATE_DIR!);
    const runnerFiles:HostRunnerFile[]|undefined=targetRunner?[{scope:'runner-state',relativePath:`outside-prompts/${executionId}`,
      base64:Buffer.from(outsideCodexPromptContent(prepared)).toString('base64')}]:undefined;
    const outside={...prepared,promptFile:targetRunner?`@runner-state/outside-prompts/${executionId}`:join(stateDir,'outside-prompts',executionId),
      ...(targetRunner?{runnerPromptFile:true}:{}),codexExecutable:MANAGED_CODEX};
    const {onProgress,onProviderMessage,onProviderThreadStarted,onProviderTurnStarted,onSteeringReady,onCancellationReady,onProviderTerminal,
      onBackgroundWait,onBackgroundReportMissing,onBackgroundReleaseReady,onProviderRetry,onRetryRestartReady,onInputAcknowledged,onPreferredModel,...data}=outside as any;
    retainExecutionIntent({executionId,turnId:claim.turn_id,dispatchAttempt:claim.dispatch_attempt,sessionId:session.id,provider:'codex',
      directory:targetRunner?'':executionDirectory(stateDir,executionId),coordinatorInstanceId:this.options.instanceId,
      ...(targetRunner?{supervisor:RUNNER_SUPERVISOR}:{}),processor:{...kept,run:data}});
    return {...outside,transport:this.hostedTransport('launch',executionId,stateDir,'/bin/sh',{inactivityMs:null},runnerFiles,targetRunner)} as any;
  }
  private adoptedOutsideRun(prepared:Parameters<AgentProvider['run']>[0],adoption:Adoption):Parameters<AgentProvider['run']>[0] {
    const stateDir=realpathSync(process.env.CONCIERGE_STATE_DIR!);
    return {...prepared,...adoption.processor.run,adopted:true,
      transport:this.hostedTransport(adoption.mode,adoption.execution.execution_id,stateDir,'/bin/sh',{inactivityMs:null},
        adoption.execution.supervisor===RUNNER_SUPERVISOR?[]:undefined)} as any;
  }
  /** Follow the daemon's turn by its exact thread and turn; never start one (design §4.2). */
  private adoptedCodexRun(prepared:Parameters<AgentProvider['run']>[0],adoption:Adoption,session:SessionRow):Parameters<AgentProvider['run']>[0] {
    const current=getSessionById(session.id)!;
    const turn=db.query('SELECT provider_turn_id FROM turns WHERE id=?').get(adoption.claim.turn_id) as {provider_turn_id:string|null}|null;
    if(!current.agent_session_uuid)throw new ProviderDispatchError({message:'The Codex thread this run started is unknown; it cannot be followed.',terminalConfirmed:false,toolsUsed:[]});
    const sending=(db.query(`SELECT input.id FROM turn_steering_messages steering INDEXED BY steering_sending_turn
      CROSS JOIN session_inputs input INDEXED BY session_inputs_steering ON input.steering_id=steering.id
      WHERE steering.turn_id=? AND steering.status='sending'`).all(adoption.claim.turn_id) as {id:string}[]).map(row=>row.id);
    const appServerClient=adoption.processor.agentTestDedicatedCodex===true?ownerCodexAppServerClient():undefined;
    if(appServerClient)void this.testCodexClients.replace(adoption.claim.turn_id,{executionId:adoption.execution.execution_id,dispatchAttempt:adoption.claim.dispatch_attempt,
      faultDeadlineMs:Number(adoption.processor.agentTestFaultDeadlineMs),client:appServerClient}).catch(error=>
        log('warn','codex_test_client_replace_close_failed',{turn_id:adoption.claim.turn_id,execution_id:adoption.execution.execution_id,...errorFields(error)}));
    return {...prepared,...adoption.processor.run,custodyOwnerSessionId:session.id,...(appServerClient?{appServerClient}:{}),
      adoptTurn:{threadId:current.agent_session_uuid,turnId:turn?.provider_turn_id??null},
      recoveredSteeringClientIds:sending,
      onAdoptedLive:()=>recordLiveAdoption(adoption.execution.execution_id),
      onRecoveredSteering:(clientMessageId:string,outcome:'acknowledged'|'unacknowledged')=>this.recoveredSteering(clientMessageId,outcome)} as any;
  }
  /** `runnerFiles` places the host on a runner (an empty list when taking a runner's run back). */
  private hostedTransport(mode:'launch'|'adopt'|'adopt-record',executionId:string,stateDir:string,executable?:string,timeouts?:{inactivityMs:number|null},
    runnerFiles?:HostRunnerFile[],targetRunner?:string) {
    // From the owner, not the run's environment: an information-only consultation runs without it.
    const routerBotDir=runnerFiles?undefined:providerOwnerEnvironment().CONCIERGE_ROUTER_BOT_DIR;
    // Only a launch resolves the CLI. On 2026-11-04 Claude Code was reinstalled during a Concierge
    // restart; adoption looked it up, found no `claude` and parked 25 agents that were still running.
    return new HostedClaudeCodeTransport({mode,executionId,stateDir,routerBotDir,
      ...(runnerFiles?{access:new RunnerHostAccess(executionId,mode==='launch'?this.options.instanceId:undefined,targetRunner)}:{}),
      executable:executable??(mode==='launch'?claudeExecutable():undefined),
      onLaunched:launch=>recordExecutionLaunched(executionId,launch),
      onAttached:status=>{
        log('info','execution_host_attached',{execution_id:executionId,mode,host_pid:status.hostPid,provider_pid:status.providerPid,replayed:status.until,provider_running:!status.exit});
        // A runner's run counts as taken over alive only once its runner reaches this owner afterwards.
        if(mode==='adopt'&&!status.exit){
          if(runnerFiles){const since=Date.now();void new RunnerHostAccess(executionId).contactAfter(since).then(alive=>{if(alive)recordLiveAdoption(executionId);});}
          else recordLiveAdoption(executionId);
        }
      },
      onExited:exit=>recordExecutionExited(executionId,exit)},timeouts,runnerFiles);
  }
  private retainAdmission(claim:QueuedTurnClaimRow,input:AcceptedSessionInput,session:SessionRow,actual:Parameters<AgentProvider['run']>[0],attachments:ReturnType<SessionOwner['attachments']>) {
    const current=getSessionById(session.id)!,metadata=sessionMetadata(current);
    const owned=db.query("SELECT provider_admission_intended_at FROM turns WHERE id=? AND session_id=? AND owner_instance_id=? AND dispatch_attempt=? AND status='running' AND stop_requested_at IS NULL")
      .get(claim.turn_id,session.id,this.options.instanceId,claim.dispatch_attempt) as any;
    if(!owned||current.binding_generation!==session.binding_generation||current.status==='archived'||metadata.suspended)throw new ProviderCapabilityUnavailableError('send','The exact owner admission is no longer current.');
    if(boundLabInvocation(input)&&(!labInvocationBindingMatches(input)||(actual.model??null)!==(metadata.model??null)||(actual.reasoning_effort??null)!==(metadata.reasoningEffort??null)))throw new ProviderCapabilityUnavailableError('send','The prepared Lab execution differs from the selected provider, model or effort; no replacement was sent.');
    const admission=db.transaction(()=>{
      const saved=JSON.parse(getAcceptedSessionInput(input.id)!.receipt_json??'{}');
      const value={provider:session.provider_id,purpose:metadata.purpose??'chat',inputId:input.id,runId:nativeRunId(claim.turn_id),bindingGeneration:session.binding_generation??1,
      admittedAt:saved.admission?.admittedAt??new Date().toISOString(),promptHash:createHash('sha256').update(actual.prompt).digest('hex'),model:actual.model??null,
      // A file's pin is its custody identity: id, name, type and digest. An audio transcript is the
      // owner's own derived text, not part of the file, and Thinkering's ChatGPT capability refuses
      // any field outside the pin, so every ChatGPT send with a file failed once transcripts were
      // added to attachment rows (found 2026-10-09).
      attachments:attachments.map(({base64,transcriptText,...pin})=>pin),policy:metadata.interactionPolicy??'standard',nativeBinding:metadata.nativeBinding??null,
      ...(actual.custodySuccessor?{basis:'codex_successor_custody_v1',canonicalInputId:custodyPlacement(claim.turn_id)?.canonical_input_id??input.id,
        reasoningEffort:'medium',handoffId:actual.custodySuccessor.plan.operationId}:{} )};
      if(isWebChat(session.provider_id)&&saved.admission&&stablePayload(saved.admission)!==stablePayload(value))throw new ProviderCapabilityUnavailableError('send','Prepared input changed from its immutable provider admission.');
      recordSessionEvent({eventId:`provider_admission:${claim.turn_id}:${claim.dispatch_attempt}`,sessionId:session.id,inputId:input.id,turnId:claim.turn_id,kind:'provider_admission',payload:{dispatchAttempt:claim.dispatch_attempt,admission:value}});
      if(boundLabInvocation(input))recordSessionEvent({eventId:`lab-binding:${input.id}:${claim.dispatch_attempt}`,sessionId:session.id,inputId:input.id,turnId:claim.turn_id,kind:'lab_binding_verified',
        payload:{provider:session.provider_id,model:actual.model??null,reasoningEffort:actual.reasoning_effort??null,project:metadata.project??null,projectPath:metadata.projectPath??null,generation:session.binding_generation??1}});
      // Keep the established receipt field as the first immutable admission. Later Codex
      // dispatches are retained by attempt identity above instead of replacing its custody.
      if(!saved.admission)db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({...saved,admission:value}),input.id);
      return value;
    })();
    this.owner.invalidateReceipt(input.id);
    return admission;
  }
  private async runFork(claim:QueuedTurnClaimRow,operation:AcceptedSessionInput,session:SessionRow) {
    let effectIntended=false;
    try {
      const pin=readNativeForkPin(operation),provider=this.options.providers[pin.provider];
      if(session.provider_id!==pin.provider||session.agent_session_uuid!==pin.parentSessionUUID||session.binding_generation!==pin.bindingGeneration||sessionMetadata(session).interactionPolicy==='consultation-only'||!provider?.capabilities?.fork||!provider.history)throw new ProviderCapabilityUnavailableError('fork','The pinned native fork capability or parent binding is unavailable.');
      const metadata=sessionMetadata(session),runnerBinding=providerRunnerForSession(session);
      const runner=runnerBinding.status==='bound'?runnerBinding.runner:null;
      let cursor:string|null=null,found=false;const cursors=new Set<string>();
      do {
        const page=await provider.history({sessionUuid:pin.parentSessionUUID,cwd:this.cwd(session),cursor,limit:100,
          ...(runner?{runner}:{}),
          ...(typeof metadata.providerAccount==='string'?{account:metadata.providerAccount}:{})});
        found=page.messages.some(message=>provider.capabilities!.forkBoundary==='message'?message.id===pin.boundary:message.turnId===pin.boundary);
        if(found)break;
        cursor=page.nextCursor;
        if(cursor&&cursors.has(cursor))throw new Error('Native fork history did not advance.');
        if(cursor)cursors.add(cursor);
      } while(cursor);
      if(!found)throw new ProviderCapabilityUnavailableError('fork','The exact native fork boundary is absent from this conversation.');
      const current=getSessionById(session.id)!;
      if(current.agent_session_uuid!==pin.parentSessionUUID||current.binding_generation!==pin.bindingGeneration||current.status==='archived'||sessionMetadata(current).suspended||sessionMetadata(current).interactionPolicy==='consultation-only')throw new ProviderCapabilityUnavailableError('fork','The parent binding or eligibility changed before native fork admission.');
      const stop=db.query('SELECT stop_requested_at FROM turns WHERE id=?').get(claim.turn_id) as {stop_requested_at:string|null}|null;
      if(stop?.stop_requested_at){cancelRunningTurnAndReleaseSession(claim.turn_id,this.options.instanceId,'Stopped before native fork admission.');return;}
      const channel=current.slack_channel_id?getChannel(current.slack_channel_id):null;
      const additionalDirs=metadata.additionalDirs??parseAdditionalPaths(channel);
      const retained:any={...pin,cwd:this.cwd(current),additionalDirs,metadata,threadSource:`concierge-native-fork:${operation.id}`};
      let remoteCall:Record<string,unknown>|null=null;
      if(runner) {
        let account=typeof metadata.providerAccount==='string'?metadata.providerAccount:null;
        if(account){
          const validation=await runnerMachineCall<any>(runner,'accounts.validate',{provider:pin.provider,account});
          if(validation?.available!==true)throw new ProviderCapabilityUnavailableError('fork','The conversation’s recorded provider account is not uniquely available on its runner.');
        }else{
          const discovery=await runnerMachineCall<any>(runner,'accounts.transcript',{provider:pin.provider,account:null,nativeId:pin.parentSessionUUID});
          if(discovery?.resolution!=='unique'||typeof discovery.account!=='string'||!discovery.account)
            throw new ProviderCapabilityUnavailableError('fork','This older conversation does not identify one unique provider account on its runner.');
          account=discovery.account;
        }
        let location:{project:string|null;path:string};
        if(typeof metadata.projectName==='string')location={project:metadata.projectName,path:typeof metadata.projectPath==='string'?metadata.projectPath:''};
        else {
          const resolved=await resolveRunnerProjectLocation(runner,{project:metadata.project,cwd:metadata.cwd??pin.cwd});
          location={project:resolved.project,path:resolved.path};
        }
        const additionalLocations=await Promise.all(additionalDirs.map(async directory=>{
          const resolved=await runnerMachineCall<any>(runner,'projects.locate',{location:directory});
          if(typeof resolved?.project!=='string'||typeof resolved?.path!=='string')
            throw new ProviderCapabilityUnavailableError('fork','An additional project folder cannot be resolved on the conversation’s runner.');
          return {project:resolved.project,path:resolved.path};
        }));
        retained.runner=runner;retained.account=account;retained.location=location;retained.additionalLocations=additionalLocations;
        remoteCall={provider:pin.provider,account,sessionUUID:pin.parentSessionUUID,boundary:pin.boundary,
          threadSource:retained.threadSource,location,additionalLocations};
      }
      if(this.draining)throw new OwnerDrainBeforeProviderAdmissionError();
      db.transaction(()=>{
        if(!markTurnProviderAdmissionIntended(claim.turn_id,this.options.instanceId,claim.dispatch_attempt))throw new Error('Native fork control lost its owner.');
        db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({...JSON.parse(operation.receipt_json!),fork:retained}),operation.id);
      })();
      effectIntended=true;
      const remoteResult=remoteCall?await runnerMachineCall<any>(runner!,'provider-fork.execute',remoteCall,120_000):null;
      if(remoteResult?.status==='rejected')throw Object.assign(new Error(String(remoteResult.reason)),{outcome:'rejected'});
      const result:RunResult=remoteCall
        ?{text:'Fork created.',sessionUUID:remoteResult?.sessionUUID,toolsUsed:[],providerTurnId:null}
        :await provider.fork({sessionUUID:pin.parentSessionUUID,cwd:retained.cwd,additionalDirs:retained.additionalDirs,lastTurnId:pin.boundary,threadSource:retained.threadSource,interactionPolicy:'standard'});
      if(typeof result.sessionUUID!=='string'||result.sessionUUID===pin.parentSessionUUID)throw new Error('The runner did not return a distinct provider fork identity.');
      completeNativeFork(operation.id,this.options.instanceId,result);
    } catch(error) {
      if(!effectIntended&&error instanceof OwnerDrainBeforeProviderAdmissionError
        &&requeueOrphanedPreAdmissionTurn(claim.turn_id,this.options.instanceId))return;
      const reason=error instanceof Error?error.message:String(error);
      const confirmed=!effectIntended||error instanceof ProviderDispatchError&&error.terminalConfirmed||(error as any)?.outcome==='rejected';
      if(confirmed)failRunningTurnAndReleaseSession(claim.turn_id,this.options.instanceId,reason);
      else interruptOrphanedTurn(claim.turn_id,this.options.instanceId,`Native fork outcome is uncertain; it will not be repeated. ${reason}`);
    }
  }
  private async requeueProvenUnsentChatGpt(session:SessionRow,operation:AcceptedSessionInput):Promise<{status:'requeued'|'already_queued'|'already_running';runId:string}> {
    if(session.provider_id!=='chatgpt'||!this.capabilityClient||operation.session_id!==session.id||operation.turn_id===null)
      throw new Error('Safe ChatGPT requeue needs the original native operation in its exact provider session.');
    const turn=db.query('SELECT * FROM turns WHERE id=? AND session_id=? AND turn_kind=\'native\'')
      .get(operation.turn_id,session.id) as any;
    if(!turn||!turn.native_run_id||session.status==='archived'||sessionMetadata(session).suspended)
      throw new Error('The original ChatGPT turn is unavailable or its asking session cannot run.');
    const saved=JSON.parse(operation.receipt_json??'{}');
    const admission=saved.admission as ChatGptAdmission|undefined;
    if(!admission||admission.provider!=='chatgpt'||admission.inputId!==operation.id
      ||admission.runId!==turn.native_run_id||admission.bindingGeneration!==session.binding_generation
      ||stablePayload(admission.nativeBinding)!==stablePayload(sessionMetadata(session).nativeBinding??null))
      throw new Error('The original ChatGPT admission or conversation binding changed.');
    if(turn.status==='queued'||turn.status==='running')return {status:turn.status==='queued'?'already_queued':'already_running',runId:turn.native_run_id};
    if(turn.status!=='error')throw new Error('Only a terminal original turn with no-send proof can be requeued.');
    const run={operationId:operation.id,sessionId:`concierge:${session.id}`,inputId:operation.id,runId:turn.native_run_id};
    // A schema refusal happens before Thinkering creates a browser receipt. Its exact
    // retained HTTP response is the no-send proof; a missing receipt alone is never proof.
    const preBrowserRefusal=(db.query(`SELECT event_id FROM session_owner_events
      WHERE turn_id=? AND input_id=? AND kind='capability'
        AND json_extract(payload_json,'$.kind')='failure'
        AND json_extract(payload_json,'$.run.operationId')=?
        AND json_extract(payload_json,'$.run.sessionId')=?
        AND json_extract(payload_json,'$.run.inputId')=?
        AND json_extract(payload_json,'$.run.runId')=?
        AND json_extract(payload_json,'$.code')='INVALID_PROVIDER_INPUT'
        AND (json_extract(payload_json,'$.message')='Provider input contains an unsupported authority or filesystem field.'
          OR json_extract(payload_json,'$.message') LIKE 'Provider input contains an unsupported authority or filesystem field: %')
        AND json_extract(payload_json,'$.status')=400
        AND json_extract(payload_json,'$.uncertain')=0
      LIMIT 1`).get(turn.id,operation.id,operation.id,run.sessionId,operation.id,run.runId) as {event_id:string}|null);
    const rejectedBeforeBrowser=!!preBrowserRefusal&&turn.dispatch_attempt===1
      &&turn.provider_started_at===null&&turn.provider_input_acknowledged_at===null&&turn.provider_turn_id===null;
    if(!rejectedBeforeBrowser){
      const receipt=await this.capabilityClient.reconcile(run);
      if(receipt.runId!==run.runId||receipt.state!=='failed'||receipt.acknowledgedAt!==null
        ||receipt.result?.state!=='failed'||receipt.result.turnId!==null||receipt.result.text!==''
        ||!['CHATGPT_NOT_SENT','CHATGPT_SEND_FAILED'].includes(String(receipt.result.error))
        ||stablePayload(receipt.nativeBinding)!==stablePayload(admission.nativeBinding))
        throw new Error('The original ChatGPT receipt does not prove that Send never happened; reconcile it without resending.');
      this.capabilityEvidence(operation,turn.id,{kind:'reconcile',run,receipt});
    }
    const current=getSessionById(session.id)!;
    if(current.binding_generation!==session.binding_generation||current.status==='archived'||sessionMetadata(current).suspended
      ||stablePayload(sessionMetadata(current).nativeBinding??null)!==stablePayload(admission.nativeBinding))
      throw new Error('The ChatGPT binding or session eligibility changed during receipt inspection.');
    const requeued=requeueProvenUnsentNativeChatGptTurn({turnId:turn.id,sessionId:session.id,
      inputId:operation.id,runId:run.runId,nextAttemptMs:Date.now()+providerRetryDelayMs(turn.dispatch_attempt),
      preBrowserRefusalEventId:rejectedBeforeBrowser?preBrowserRefusal!.event_id:undefined});
    if(!requeued)throw new Error('The original ChatGPT turn changed or later work was sent; it was not requeued.');
    recordSessionEvent({eventId:`chatgpt-proven-unsent-requeue:${turn.id}:${turn.dispatch_attempt}`,sessionId:session.id,
      inputId:operation.id,turnId:turn.id,kind:'run',payload:{reason:rejectedBeforeBrowser?'exact_pre_browser_refusal_proved_no_send':'exact_provider_receipt_proved_no_send',
        proofEventId:rejectedBeforeBrowser?preBrowserRefusal!.event_id:undefined,runId:run.runId}});
    this.options.wake();
    return {status:'requeued',runId:run.runId};
  }
  private async requeueProvenUnacknowledgedCodex(session:SessionRow,operation:AcceptedSessionInput,input:{requestId:string;actionId:string;sourceInputId:string;sourceRunId:string;validateSource?:()=>void}):
    Promise<{status:'requeued'|'already_recovered';runId:string;providerTurnIds:string[]}> {
    const reserved=codexUnacknowledgedRecovery(operation.id);
    if(reserved){
      if(reserved.request_id!==input.requestId||reserved.turn_id!==operation.turn_id)
        throw new Error('This accepted Codex input already has a recovery reservation for another request.');
      const proof=JSON.parse(reserved.proof_json) as {attempts?:Array<{providerTurnId:string}>};
      return {status:'already_recovered',runId:nativeRunId(reserved.turn_id),providerTurnIds:(proof.attempts??[]).map(attempt=>attempt.providerTurnId)};
    }
    const metadata=sessionMetadata(session),runner=providerRunnerForSession(session);
    if(session.provider_id!=='codex'||!session.agent_session_uuid||operation.session_id!==session.id||operation.turn_id===null
      ||operation.origin!=='service'||operation.request_id!==input.requestId
      // Historical sessions can carry a null runner pin. The exact thread must still be
      // found on this owner App Server below; a non-null foreign runner pin always refuses.
      ||(runner.status==='bound'&&runner.runner!==null&&runner.runner!==codexRelayRunner())||metadata.outside===true
      ||metadata.interactionPolicy==='consultation-only'||metadata.suspended||session.status==='archived')
      throw new Error('Exact Codex recovery needs the same bound native conversation, machine, and active send controls.');
    const turn=db.query(`SELECT id,session_id,status,native_run_id,dispatch_attempt,provider_admission_intended_at,
      provider_started_at,provider_turn_id,provider_input_acknowledged_at,agent_text,outbound_text,stop_requested_at,owner_instance_id
      FROM turns WHERE id=? AND session_id=? AND accepted_input_id=? AND turn_kind='native'`)
      .get(operation.turn_id,session.id,operation.id) as any;
    const historical=turn?.status==='done';
    if(!turn||!['parked','done'].includes(turn.status)||!turn.native_run_id||turn.owner_instance_id!==null
      ||turn.provider_input_acknowledged_at!==null||(!historical&&turn.provider_turn_id===null)
      ||(!historical&&!String(turn.agent_text??'').startsWith('CODEX_INPUT_NOT_ACKNOWLEDGED:'))
      ||turn.stop_requested_at!==null||turn.dispatch_attempt<1)
      throw new Error('The selected failed continuation is not the exact completed empty-input Codex error.');
    const attemptEvents=db.query(`SELECT event_id,input_id,session_id,payload_json,kind FROM session_owner_events
      WHERE turn_id=? AND kind IN ('provider_turn_attempt','attention','result','prompt_cache_identity') ORDER BY sequence`)
      .all(turn.id) as {event_id:string;input_id:string|null;session_id:number;payload_json:string;kind:string}[];
    let attempts=attemptEvents.filter(event=>event.kind==='provider_turn_attempt').map(event=>JSON.parse(event.payload_json) as
      {provider?:string;providerTurnId?:string;dispatchAttempt?:number});
    if(!attempts.length&&historical){
      const retainedResult=attemptEvents.find(event=>event.kind==='result'&&event.event_id===`result:${turn.id}`);
      const retainedAttention=attemptEvents.find(event=>event.kind==='attention'&&event.input_id===operation.id);
      const effortIdentity=attemptEvents.find(event=>event.kind==='prompt_cache_identity');
      const result=retainedResult?JSON.parse(retainedResult.payload_json):null;
      const attention=retainedAttention?JSON.parse(retainedAttention.payload_json):null;
      const effort=effortIdentity?JSON.parse(effortIdentity.payload_json):null;
      const expectedRun=nativeRunId(turn.id);
      if(!retainedResult||!retainedAttention||retainedResult.input_id!==operation.id||retainedResult.session_id!==session.id
        ||retainedAttention.session_id!==session.id
        ||attention?.dispatchAttempt!==turn.dispatch_attempt||result?.inputId!==operation.id||result?.sessionId!==session.id
        ||result?.turnId!==turn.id||result?.runId!==expectedRun||result?.sessionUUID!==session.agent_session_uuid
        ||result?.providerTurnId!==turn.provider_turn_id
        ||(result?.dispatchAttempt!==undefined&&result.dispatchAttempt!==attention?.dispatchAttempt)
        ||!isAstraModel(result?.model)||result?.text!==''||!Array.isArray(result?.toolsUsed)||result.toolsUsed.length!==0
        ||typeof result?.providerTurnId!=='string'||!result.providerTurnId||effort?.effort!=='xhigh'
        ||!isAstraModel(sessionMetadata(session).model))
        throw new Error('The retained historical attempt/result does not prove this exact Astra xhigh service input had an empty native result.');
      const envelope=JSON.parse(turn.outbound_text??'null');
      const {inputId:_inputId,sessionId:_sessionId,turnId:_turnId,runId:_runId,dispatchAttempt:_dispatchAttempt,...providerResult}=result;
      if(envelope?.version!==1||stablePayload(envelope.result)!==stablePayload(providerResult))
        throw new Error('The retained native delivery envelope does not exactly match the immutable empty provider result.');
      attempts=[{provider:'codex',providerTurnId:result.providerTurnId,dispatchAttempt:attention.dispatchAttempt}];
    }
    if(attempts.length!==turn.dispatch_attempt||attempts.some((attempt,index)=>attempt.provider!=='codex'
      ||attempt.dispatchAttempt!==index+1||typeof attempt.providerTurnId!=='string'||!attempt.providerTurnId))
      throw new Error('The owner cannot map every provider attempt of this accepted continuation; it remains unrecoverable and in custody.');
    if(db.query(`SELECT 1 FROM executions WHERE turn_id=? AND state IN ('intended','live','exited') LIMIT 1`).get(turn.id))
      throw new Error('A prior Codex execution still has an open host record; reconcile it before recovery.');
    const client=ownerCodexAppServerClient();
    await client.connect();
    let nativeTurns:any[]=[];let turnCursor:string|null=null;
    do {
      const page=await client.request('thread/turns/list',{threadId:session.agent_session_uuid,cursor:turnCursor,limit:50,
        sortDirection:'desc',itemsView:'notLoaded'});
      if(!Array.isArray(page?.data))throw new Error('Codex did not return a complete native turn list for exact recovery.');
      nativeTurns.push(...page.data);
      const next=typeof page.nextCursor==='string'?page.nextCursor:null;
      if(next&&next===turnCursor)throw new Error('Codex repeated a native turn cursor during exact recovery.');
      turnCursor=next;
    } while(turnCursor);
    const byId=new Map(nativeTurns.filter(turn=>typeof turn?.id==='string').map(turn=>[turn.id,turn]));
    const selectedTurns:any[]=[];
    for(const attempt of attempts){
      const nativeTurn=byId.get(attempt.providerTurnId) as any;
      if(!nativeTurn)throw new Error('Codex history does not contain the exact native turn retained for this attempt.');
      const items:any[]=[];let itemCursor:string|null=null;
      do {
        const page=await client.request('thread/items/list',{threadId:session.agent_session_uuid,turnId:attempt.providerTurnId,
          cursor:itemCursor,limit:100,sortDirection:'asc'});
        if(!Array.isArray(page?.data)||page.data.some((entry:any)=>entry?.turnId!==attempt.providerTurnId))
          throw new Error('Codex did not return the exact native attempt item page.');
        items.push(...page.data.map((entry:any)=>entry.item));
        const next=typeof page.nextCursor==='string'?page.nextCursor:null;
        if(next&&next===itemCursor)throw new Error('Codex repeated an item cursor during exact recovery.');
        itemCursor=next;
      } while(itemCursor);
      selectedTurns.push({...nativeTurn,items});
    }
    const native={thread:{id:session.agent_session_uuid,turns:selectedTurns}};
    const proof=proveCodexInputNeverAcknowledged({thread:native,threadId:session.agent_session_uuid,
      attempts:attempts.map(attempt=>({dispatchAttempt:attempt.dispatchAttempt!,providerTurnId:attempt.providerTurnId!}))});
    if(!proof)throw new Error('The complete native transcript does not prove every attempt was empty, terminal, and unacknowledged; preserve the input and reconcile without replay.');
    const current=getSessionById(session.id)!;
    const currentRunner=providerRunnerForSession(current);
    if(current.agent_session_uuid!==session.agent_session_uuid||current.binding_generation!==session.binding_generation
      ||stablePayload(currentRunner)!==stablePayload(runner)
      ||(currentRunner.status==='bound'&&currentRunner.runner!==null&&currentRunner.runner!==codexRelayRunner())
      ||!isAstraModel(sessionMetadata(current).model)||sessionMetadata(current).suspended||current.status==='archived')
      throw new Error('The Codex conversation binding or send controls changed during exact-history inspection.');
    input.validateSource?.();
    const completeProof={provider:'codex',threadId:session.agent_session_uuid,ownerRunId:turn.native_run_id,
      ownerTurnId:turn.id,acceptedInputId:operation.id,dispatchAttemptCount:turn.dispatch_attempt,
      attempts:proof.attempts,unmappedEmptyTurns:proof.unmappedEmptyTurns,observedAt:new Date().toISOString()};
    const requeued=reserveCodexUnacknowledgedRecovery({sessionId:session.id,inputId:operation.id,turnId:turn.id,
      requestId:input.requestId,providerThreadId:session.agent_session_uuid,bindingGeneration:session.binding_generation,
      proof:completeProof,actionId:input.actionId,sourceInputId:input.sourceInputId,sourceRunId:input.sourceRunId,nowMs:Date.now()});
    if(!requeued){
      const raced=codexUnacknowledgedRecovery(operation.id);
      if(raced?.request_id===input.requestId){const saved=JSON.parse(raced.proof_json) as {attempts?:Array<{providerTurnId:string}>};
        return {status:'already_recovered',runId:turn.native_run_id,providerTurnIds:(saved.attempts??[]).map(attempt=>attempt.providerTurnId)};}
      throw new Error('The exact Codex turn changed, later work was admitted, or another recovery reserved this input; no replay was queued.');
    }
    recordSessionEvent({eventId:`codex-unacknowledged-recovery:${turn.id}`,sessionId:session.id,inputId:operation.id,
      turnId:turn.id,kind:'run',payload:{reason:'complete_native_evidence_proved_all_attempts_unacknowledged',requestId:input.requestId,
        actionId:input.actionId,providerTurnIds:proof.attempts.map(attempt=>attempt.providerTurnId)}});
    this.options.wake();
    return {status:'requeued',runId:turn.native_run_id,providerTurnIds:proof.attempts.map(attempt=>attempt.providerTurnId)};
  }
  /** A corrected attachment is a new immutable input. Only the original provider receipt can
   * authorize linking that input to the unanswered question; a generic failed turn cannot. */
  private async proveRejectedChatGptAttachment(session:SessionRow,operation:AcceptedSessionInput):Promise<{runId:string;reason:string;attachmentHashes:string[]}> {
    if(session.provider_id!=='chatgpt'||!this.capabilityClient||operation.session_id!==session.id||operation.turn_id===null)
      throw new Error('Attachment correction needs the original ChatGPT operation in its exact session.');
    const turn=db.query("SELECT * FROM turns WHERE id=? AND session_id=? AND turn_kind='native'")
      .get(operation.turn_id,session.id) as any;
    if(!turn||turn.status!=='error'||!turn.native_run_id||turn.owner_instance_id!==null
      ||turn.provider_input_acknowledged_at!==null||turn.provider_turn_id!==null||turn.outbound_text!==null
      ||turn.stop_requested_at!==null)
      throw new Error('The original turn has no terminal, unsent attachment rejection to correct.');
    const admission=(JSON.parse(operation.receipt_json??'{}').admission) as ChatGptAdmission|undefined;
    if(!admission||admission.provider!=='chatgpt'||admission.inputId!==operation.id
      ||admission.runId!==turn.native_run_id||admission.bindingGeneration!==session.binding_generation
      ||!Array.isArray(admission.attachments)||admission.attachments.length===0
      ||stablePayload(admission.nativeBinding)!==stablePayload(sessionMetadata(session).nativeBinding??null))
      throw new Error('The original attachment admission or conversation binding changed.');
    const run={operationId:operation.id,sessionId:`concierge:${session.id}`,inputId:operation.id,runId:turn.native_run_id};
    const receipt=await this.capabilityClient.reconcile(run);
    const reason=receipt.result?.error;
    if(receipt.runId!==run.runId||receipt.state!=='failed'||receipt.acknowledgedAt!==null
      ||receipt.result?.state!=='failed'||receipt.result.turnId!==null||receipt.result.text!==''
      ||typeof reason!=='string'||!reason.startsWith('CHATGPT_ATTACHMENT_REJECTED:')
      ||stablePayload(receipt.nativeBinding)!==stablePayload(admission.nativeBinding)
      ||stablePayload(receipt.result.nativeBinding??null)!==stablePayload(receipt.nativeBinding??null))
      throw new Error('The exact ChatGPT receipt does not prove an attachment was rejected before Send.');
    this.capabilityEvidence(operation,turn.id,{kind:'reconcile',run,receipt});
    const current=getSessionById(session.id)!;
    if(current.binding_generation!==session.binding_generation||current.status==='archived'
      ||sessionMetadata(current).suspended
      ||stablePayload(sessionMetadata(current).nativeBinding??null)!==stablePayload(admission.nativeBinding))
      throw new Error('The ChatGPT session changed during attachment-rejection inspection.');
    return {runId:run.runId,reason,attachmentHashes:admission.attachments.map(file=>file.sha256)};
  }
  private async recover(session:SessionRow,operation:AcceptedSessionInput,inspectErroredChatGpt=false):Promise<RecoverOutcome> {
    if(operation.turn_id===null)return skipped('The original input has no turn.');
    let turn=db.query('SELECT * FROM turns WHERE id=? AND session_id=?').get(operation.turn_id,session.id) as any;
    if(inspectErroredChatGpt&&session.provider_id==='chatgpt'&&turn?.status==='error')
      return this.inspectErroredChatGptReceipt(session,operation,turn);
    if(!turn||turn.turn_kind!=='native'||!['interrupted','parked','delivery_parked','delivering'].includes(turn.status))
      return skipped(`The original turn is ${turn?.status??'missing'}, not an interrupted or parked native turn.`);
    if(turn.owner_instance_id) {
      const identity=db.query('SELECT pid,boot_id AS bootId,process_start_ticks AS startTicks FROM process_instances WHERE instance_id=?').get(turn.owner_instance_id) as any;
      if(identity&&isProcessIdentityAlive(identity))return skipped('The turn is still owned by a live process.');
    }
    if(turn.status==='delivering'&&turn.delivery_status==='delivered') {
      if(claimOrphanedDelivery(turn.id,turn.owner_instance_id,this.options.instanceId))finishDeliveredTurn(turn.id);
      return {acted:true,reason:null,receiptState:null,runId:turn.native_run_id??null,delivered:true};
    }
    if(operation.kind==='fork') {
      const pin=readNativeForkPin(operation);
      if(pin.provider!=='codex'||!pin.threadSource||!pin.cwd)return;
      const retained=pin as NativeForkPin&{runner?:string;account?:string;location?:{project:string|null;path:string}};
      const matches=retained.runner&&retained.account&&retained.location
        ?(await runnerMachineCall<any>(retained.runner,'provider-fork.find',{provider:'codex',account:retained.account,sessionUUID:pin.parentSessionUUID,
          threadSource:pin.threadSource,location:retained.location},120_000))?.sessionUUIDs??[]
        :await (this.options.findForks?this.options.findForks(pin):(await import('./codex')).findCodexForksByThreadSource({sourceSessionUUID:pin.parentSessionUUID,threadSource:pin.threadSource,cwd:pin.cwd}));
      if(matches.length!==1||matches[0]===pin.parentSessionUUID)return skipped('The fork is not uniquely identified.');
      const result:RunResult={text:'Fork recovered from exact native provenance.',sessionUUID:matches[0]!,toolsUsed:[],providerTurnId:null};
      db.transaction(()=>{if(this.claimResult(turn,result))completeNativeFork(operation.id,this.options.instanceId,result);})();
      return {acted:true,reason:null,receiptState:null,runId:turn.native_run_id??null,delivered:true};
    }
    const saved=JSON.parse(operation.receipt_json??'{}');
    let result:RunResult|null=null,proof:ChatGptReceipt|null=null;
    if(turn.outbound_text!==null)result=readRetainedNativeResult(turn);
    else if(isWebChat(session.provider_id)&&this.capabilityClient&&saved.admission) {
      const admission=saved.admission as ChatGptAdmission;
      if(admission.bindingGeneration!==session.binding_generation||admission.inputId!==operation.id||admission.runId!==turn.native_run_id)
        return skipped('The retained admission does not match the exact session binding, input and run.');
      const run={operationId:operation.id,sessionId:`concierge:${session.id}`,inputId:operation.id,runId:turn.native_run_id};
      const receipt=await(session.provider_id==='gemini-web'?this.capabilityClient.reconcileGemini(run):this.capabilityClient.reconcile(run));
      if(receipt.runId!==run.runId)throw new Error('Reconciliation returned another provider effect.');
      this.capabilityEvidence(operation,turn.id,{kind:'reconcile',run,receipt});
      const current=getSessionById(session.id)!;
      if(current.binding_generation!==session.binding_generation)throw new Error('Session binding changed during reconciliation.');
      const binding=sessionMetadata(current).nativeBinding??admission.nativeBinding;
      if(binding&&stablePayload(binding)!==stablePayload(receipt.nativeBinding))throw new Error('Reconciliation changed the exact native binding.');
      if(!['completed','failed','canceled'].includes(receipt.state))
        return {acted:true,reason:`Thinkering's receipt for the original run is ${receipt.state}; nothing was delivered.`,receiptState:receipt.state,runId:run.runId,delivered:false};
      if(!receipt.result) {
        if(receipt.state==='completed')
          return {acted:true,reason:'The receipt is completed but carries no answer text.',receiptState:receipt.state,runId:run.runId,delivered:false};
        db.transaction(()=>{
          if(!claimNativeResultReconciliation({turnId:turn.id,sessionId:session.id,ownerInstanceId:this.options.instanceId,agentText:null,outboundText:null,isOwnerAlive:isProcessIdentityAlive}))return;
          this.finishNativeFailure(operation,turn,null,receipt);
        })();
        return {acted:true,reason:`The receipt is ${receipt.state} without an answer; the original turn was settled as ${receipt.state}.`,receiptState:receipt.state,runId:run.runId,delivered:false};
      }
      if(receipt.result.state!==receipt.state)throw new Error('Reconciled result has conflicting terminal evidence.');
      if(receipt.result.sessionId!==receipt.nativeBinding?.sessionId)throw new Error('Reconciled output has no proven native conversation.');
      proof=receipt;
      result={text:receipt.result.text,sessionUUID:receipt.result.sessionId!,providerTurnId:receipt.result.turnId,toolsUsed:[]};
    }
    if(!result)return skipped('The turn has no retained result and no reconcilable ChatGPT admission.');
    const claimed=db.transaction(()=>{
      const current=getSessionById(session.id)!;
      const latest=db.query('SELECT provider_turn_id FROM turns WHERE id=?').get(turn.id) as any;
      if(current.binding_generation!==session.binding_generation||(current.agent_session_uuid&&current.agent_session_uuid!==result!.sessionUUID)||(latest.provider_turn_id&&latest.provider_turn_id!==result!.providerTurnId))throw new Error('The reconciled result no longer matches the exact session and turn.');
      if(!this.claimResult(turn,result))return false;
      if(proof?.nativeBinding){updateSessionMetadata(session.id,{nativeBinding:proof.nativeBinding});bindSessionProvider(session.id,session.provider_id,proof.nativeBinding.sessionId);}
      if(proof?.acknowledgedAt)db.query('UPDATE turns SET provider_input_acknowledged_at=COALESCE(provider_input_acknowledged_at,?) WHERE id=?').run(proof.acknowledgedAt,turn.id);
      recordTurnProviderTurnId(turn.id,result!.providerTurnId);
      if(proof&&(proof.state==='failed'||proof.state==='canceled')) {
        this.retainResult({...result!,inputId:operation.id,sessionId:session.id,turnId:turn.id});
        this.finishNativeFailure(operation,turn,result!.text,proof);
      }
      return true;
    })();
    if(!claimed)return skipped('Another process already claimed the reconciled result.');
    if(proof&&(proof.state==='failed'||proof.state==='canceled'))
      return {acted:true,reason:`The receipt is ${proof.state}; the original turn was settled as ${proof.state}.`,receiptState:proof.state,runId:turn.native_run_id??null,delivered:false};
    try {
      await this.deliverResult({...result,turnId:turn.id,sessionId:session.id,inputId:operation.id});
      markTurnResponseDelivered(turn.id);
      if(!finishDeliveredTurn(turn.id))throw new Error('Reconciled result could not settle its exact turn.');
    } catch(error) {relinquishTurnDelivery(turn.id,this.options.instanceId);throw error;}
    return {acted:true,reason:null,receiptState:proof?.state??null,runId:turn.native_run_id??null,delivered:true};
  }
  private async inspectErroredChatGptReceipt(session:SessionRow,operation:AcceptedSessionInput,turn:{
    id:number;turn_kind:string;native_run_id:string|null;accepted_input_id:string|null;owner_instance_id:string|null;
    stop_requested_at:string|null;
  }):Promise<RecoverOutcome> {
    if(!this.capabilityClient||turn.turn_kind!=='native'||!turn.native_run_id||turn.accepted_input_id!==operation.id
      ||operation.session_id!==session.id||turn.owner_instance_id!==null||turn.stop_requested_at!==null)
      return skipped('The errored turn has no eligible exact ChatGPT admission to inspect.');
    const admission=(JSON.parse(operation.receipt_json??'{}').admission) as ChatGptAdmission|undefined;
    if(admission?.provider!=='chatgpt'||admission.inputId!==operation.id||admission.runId!==turn.native_run_id
      ||admission.bindingGeneration!==session.binding_generation
      ||stablePayload(admission.nativeBinding)!==stablePayload(sessionMetadata(session).nativeBinding??null))
      return skipped('The retained admission does not match the exact ChatGPT binding, input and run.');
    const run={operationId:operation.id,sessionId:`concierge:${session.id}`,inputId:operation.id,runId:turn.native_run_id};
    const receipt=await this.capabilityClient.reconcile(run);
    if(receipt.runId!==run.runId)throw new Error('Reconciliation returned another provider effect.');
    this.capabilityEvidence(operation,turn.id,{kind:'reconcile',run,receipt});
    const current=getSessionById(session.id)!;
    const unchanged=db.query(`SELECT 1 FROM turns WHERE id=? AND status='error' AND native_run_id=?
      AND accepted_input_id=? AND owner_instance_id IS NULL AND stop_requested_at IS NULL
      AND provider_input_acknowledged_at IS NULL AND provider_turn_id IS NULL AND outbound_text IS NULL`)
      .get(turn.id,run.runId,operation.id);
    const result=receipt.result;
    const error=result?.error;
    const provenUnsent=unchanged&&current.binding_generation===session.binding_generation
      &&stablePayload(sessionMetadata(current).nativeBinding??null)===stablePayload(admission.nativeBinding)
      &&receipt.state==='failed'&&receipt.acknowledgedAt===null&&result?.state==='failed'
      &&result.turnId===null&&result.text===''&&stablePayload(receipt.nativeBinding)===stablePayload(admission.nativeBinding)
      &&stablePayload(result.nativeBinding)===stablePayload(admission.nativeBinding);
    let reason=`Thinkering's receipt for the original errored run is ${receipt.state}; the turn was left unchanged.`;
    if(provenUnsent&&admission.attachments?.length&&typeof error==='string'&&error.startsWith('CHATGPT_ATTACHMENT_REJECTED:'))
      reason='ChatGPT rejected the attachments before Send. The original asker can use --correction-of with changed attachment bytes and the exact original question and task.';
    else if(provenUnsent&&(error==='CHATGPT_NOT_SENT'||error==='CHATGPT_SEND_FAILED'))
      reason='The receipt proves Send never happened. The original asker can use chatgpt-recover for this same run.';
    return {acted:true,reason,receiptState:receipt.state,runId:run.runId,delivered:false};
  }
  private claimResult(turn:{id:number;session_id:number;status?:string;owner_instance_id?:string|null},result:RunResult) {
    if(turn.status==='delivering')return claimOrphanedDelivery(turn.id,turn.owner_instance_id??null,this.options.instanceId);
    return claimNativeResultReconciliation({turnId:turn.id,sessionId:turn.session_id,ownerInstanceId:this.options.instanceId,agentText:result.text,outboundText:JSON.stringify({version:1,result}),isOwnerAlive:isProcessIdentityAlive});
  }
  private finishNativeFailure(operation:AcceptedSessionInput,turn:{id:number;session_id:number},text:string|null,proof:ChatGptReceipt) {
    const saved=JSON.parse(getAcceptedSessionInput(operation.id)!.receipt_json??'{}');
    db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify({...saved,state:proof.state,error:proof.error??proof.result?.error??null}),operation.id);
    markTurnResponseDelivered(turn.id);
    db.query('UPDATE turns SET owner_instance_id=NULL WHERE id=?').run(turn.id);
    db.query("UPDATE sessions SET status=CASE WHEN status='archived' THEN status ELSE ? END WHERE id=?").run(proof.state==='failed'?'error':'idle',turn.session_id);
    finishTurn(turn.id,proof.state==='failed'?'error':'cancelled',text);
    settleTurnDependencies(turn.id);
    recordSessionEvent({eventId:`reconciled-terminal:${turn.id}`,sessionId:turn.session_id,inputId:operation.id,turnId:turn.id,kind:'run',payload:{run:this.owner.run(nativeRunId(turn.id))}});
  }
}

/**
 * Whether a new Claude turn runs on a runner (RUNNERS.md). `CONCIERGE_TURN_RUNNERS`: `all` moves every
 * new Claude turn; `marked` (the default) only sessions started with `sessions ask --on-runner`; `off`
 * none. Turns already running keep the place they started in.
 */
export function turnRunsOnRunner(metadata:{onRunner?:unknown},mode=process.env.CONCIERGE_TURN_RUNNERS?.trim()||'marked'):boolean {
  if(mode==='all')return true;
  if(mode==='off')return false;
  return metadata.onRunner===true;
}

/** Stable machine for this provider conversation; a legacy binding is never guessed from today's config. */
export function chooseTurnRunner(session:SessionRow,metadata=sessionMetadata(session)):string|null {
  const saved=providerRunnerForSession(session);
  if(session.provider_id==='codex'){
    const configured=codexRelayRunner();
    if(saved.status==='bound'&&saved.runner!==configured)
      throw new Error('This Codex conversation is bound to a different runner than the configured App Server.');
    return saved.status==='bound'?saved.runner:configured;
  }
  if(saved.status==='bound')return saved.runner;
  if(session.provider_id!=='claude-code'&&session.provider_id!=='antigravity')return null;
  if(session.agent_session_uuid){
    // A bound native conversation keeps the machine that last ran it. Current deployment
    // settings cannot recover that fact: use the durable execution and lease that actually
    // launched its latest turn, and refuse if that evidence is incomplete or ambiguous.
    const home=nativeConversationHome(db,session,metadata,getSessionById);
    if(!home.known)throw new Error(home.reason??'This provider conversation has no proven machine home.');
    return home.runner;
  }
  // Claude and Google share one placement setting: a machine without runners (the Mac peer's
  // default `marked`) runs unmarked work itself instead of refusing for a missing target.
  if(!turnRunsOnRunner(metadata))return null;
  const selected=process.env.CONCIERGE_TURN_RUNNER?.trim()||codexRelayRunner();
  if(!selected)throw new Error(`${session.provider_id} runner placement is enabled, but no runner target is configured.`);
  return selected;
}
