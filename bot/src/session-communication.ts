import {requestLaunchAccount} from './session-inputs';
import {readHeldMessageSnapshot} from './held-message-resolution-capability';
import {readTranscriptCorrections, TRANSCRIPT_REVIEW_REQUIRED, withTranscriptCorrections} from './transcript-corrections';
import {retainedMaterialText} from './session-routed-material';
import {isWebChat} from './web-chat';
import {HELD_RESOLUTION_SCOPE,heldMessageBinding,heldResolutionIsCurrent,heldResolutionProgress} from './held-message-resolution';
import {adoptContentSource,assertCommunicationContent,assertInputContent,contentReaderHeaders,outsideContentReader,withContentSource} from './lab-content-disclosure';
import {pendingJournalProcessing} from "./journal-processing";
import {pendingActionRefusals,resolveActionRefusal} from "./action-refusal-returns";
import { readFileSync } from 'node:fs';
import {progressRunnerCodexRuntimeMaintenance} from './runner-provider-account-owner';
import {providerRunnerTarget} from './provider-runner-target';
import {custodySelectedTerminalConfirmed} from './codex-custody-terminal';
import { historyStorageStatus, type HistoryStorageKind } from './history-storage-status';
import { createHash, randomUUID } from 'node:crypto';
import {implementationAlias} from './implementation-models';
import {reconcileAskedAnswerClocks} from './asked-answer';
import {implementationEditDecision,recordImplementationEditReason} from './implementation-edit-gate';
import {workerRequestRefusal} from './implementation-workers';
import {isLiveCommandTurn} from './claude-terminal-process';
import { db, finishTurn, getChannel, getSessionById, getSlackUserInputClaim, observeExecutionChanges, observeTurnFacts, settleTurnDependencies, SETTLED_EXECUTION_SQL, codexUnacknowledgedRecovery, type SessionRow } from './state';
import { resolveReplySession } from './slack-thread-identity';
import { slackTimestampUs } from './router-search-index';
import { acceptedInputForTurn, awaitingBankedContinuation, carryingTurn, enqueueSessionInput, getAcceptedSessionInput, handedToARun, withdrawUnstartedServiceInput, humanAuthored, humanNamedSession, isInferredFinal, nativeRunId, normalizeSessionTitle, recordSessionEvent, recoverUnsentSteeredInput, retainSessionInput, retainSlackInput, stablePayload, sessionMetadata, updateSessionMetadata, sessionInputProvenance, type AcceptedSessionInput } from './session-inputs';
import {validCertain} from './agent-proposals';
import { heldRequestNotice, inputHold, inputWaitDetail, readInputExecution, resolveSessionAddress, sessionAddress, SessionOwnerError, type SessionOwner } from './session-owner';
import { retainedInboxCapture, inboxRequestThread, inboxSession, inboxThreadLink, inboxThreadRoot, messageRouteForSource, threadOwedByTurn, turnPostedInto } from './session-inbox';
import {inboxRequestRoot,returnsToRequester,topicRouteAnchor} from './inbox-request-root';
/** `--thread none`: the banked work belongs to no thread, even though the session banking it is serving one. */
export const NO_BANKED_THREAD='none';
/** The thread of the request a session is serving right now (its live input), or null when that input is no threaded request. */
function servedRequestThread(inputId:string|undefined):string|null {
    if(!inputId?.startsWith('request:'))return null;
    const row=db.query('SELECT thread_root_input_id FROM session_communication_requests WHERE target_input_id=? AND thread_root_input_id IS NOT NULL LIMIT 1').get(inputId) as {thread_root_input_id:string}|null;
    return row?.thread_root_input_id??null;
}
/** The same resolution and refusals as an Inbox ask's --thread, for banked work asked from another session; `topic:` ids resolve as a post's do. */
function bankedWorkThread(thread:unknown):string {
    const inbox=inboxSession();
    if(!inbox)throw new Error('There is no Inbox to name a thread of. Nothing was sent.');
    if(typeof thread==='string'&&thread.trim().startsWith('topic:')){
        const root=inboxPostTopicRoot(thread.trim());
        if(!root)throw new Error('That thread has no placed root. Nothing was sent.');
        return root;
    }
    const root=inboxRequestThread(inbox,thread);
    if(!root)throw new Error('That message is not in the Inbox. Nothing was sent.');
    return root;
}
/** Resolve the words this dispatch answers, independently of where the answer will be filed. */
function inboxTranscriptSource(inbox:number,root:string,messageId:string|undefined,current:AcceptedSessionInput|null):AcceptedSessionInput|null {
    const original=(input:AcceptedSessionInput|null):AcceptedSessionInput|null=>{
        if(!input)return null;
        if(humanAuthored(input)||(input.origin==='agent'&&JSON.parse(input.payload_json).capture?.source?.metadata?.agentSource))
            return input;
        const human=sessionInputProvenance(input)?.originatingHuman;
        if(!human)return null;
        const source=getAcceptedSessionInput(human.inputId);
        return source&&human.sessionId===`concierge:${source.session_id}`&&humanAuthored(source)?source:null;
    };
    const resolve=(id:string)=> {
        const route=id.startsWith('topic-change:')?routedMessageFor(id):null;
        return getAcceptedSessionInput(route?.destinationMessageId===id?route.sourceMessageId:id);
    };
    const active=current&&(current.id===messageId||inboxThreadRoot(inbox,current.id)===root)?current:null;
    if(active&&humanAuthored(active))return active;
    const named=messageId?resolve(messageId):null;
    if(named&&messageId!==root&&humanAuthored(named))return named;
    return original(active)??original(named)??(messageId!==root?original(resolve(root)):null);
}
import { INBOX_LINEAGE_SQL } from './inbox-lineage-sql';
import { holdsRequesterPlace } from './requester-place';
import { BUG_REPORT_OWN_THREAD, followForwardedReply, forwardedReplyFraming, isBugReportInput } from './session-inbox';
import { followerFraming } from './thread-followers';
import { requestIdFor as peerRequestId } from './session-peers';
import { expireQuestionsForFinalReply, fileWorkerNeedInThread, fileWorkerNeedWithoutThread, inboxPostTopicRoot, placeFirstInboxPost, resolveInboxPostPromise, linkForwardedReplyWork, refreshRootMemo, linkInboxDispatchWork, postAgentAnswer, notifyFiledAgentAnswer, recordSessionMessageRoute, releaseFocusForPost, routableMessage, routedMessageFor, topicOfRoot, topicsCommand } from './session-topics';
import type {unfiledReceivedInputs} from './session-topics';
import { PeerError, type SessionPeers, type PeerActor, type PeerWatchWait } from './session-peers';
import { answersHisOwnMessage, QUIET_REASON_REQUIRED, recordRequesterDecisionReturn, recordTurnOutcome, turnDeclaredByAction, withdrawOpenNeed, type DeclaredTurnOutcome } from './session-turn-outcome';
import {turnRoutedInput} from './inbox-routing-result';
import {acceptedInputAuthor,sessionAuthor} from './session-message-author';
import {inboxPublication,postPromisesAnswer,type InboxPublication,type PublicationProof} from './inbox-publication';
import { auditUndeliveredReturns, releaseLateRetainedReturns } from './session-return-audit';
import { usageSignal } from './provider-usage-forecast';
import {ProviderCapabilityUnavailableError} from './provider-policy';
import {codexAccountSwitchReply} from './codex-account-switch-receipt';
import { log } from './log';
import { deliverRequestReminder } from './request-reminder-carrier';
import { HOLD_WAKE_MS, PARKED_WAKE_MS, PARKED_WAKE_WINDOW_MS, parkedWakeText, QUIET_WAKE_MS, QUIET_WAKES_BEFORE_STALL, QUIET_WAKES_PER_WINDOW, QUIET_WAKE_WINDOW_MS, requestWatchWait, dependencySettledSince, dependencyStuck, holdWakeText, liveWatchOf, quietWakeText, requestStanding, requestThreadPostMs, requestThreadRoots, requestTopicRoots, runHasVisibleForwardedAnswer, runPostedIntoRequestThread } from './request-standing';
import { heldPrerequisite } from './request-prerequisite-hold';
import { STEP_ASKS, finishedTodoRefusal, type TodoState } from './question-todos';
import {boundSearchResponse,conceptQuery} from './search-response-boundary';
import {saveQueuedTurn,savedTurn,savedWorkSettings} from './saved-work';
import {crowdingConfig} from './crowding';
import {checkSnooze,continuationText,recordSnooze} from './snooze';
import {endSignInDrills,startSignInDrill} from './signin-hold';
import {cancelWatch,listWatches,registerWatch} from './watches';
import {inspectWatchPair,reconcileWatchPair} from './watch-custody';
import {boardCommand,type BoardActor,type BoardInput} from './commons-board-service';
import {notifyAgentPost,messageAlreadyNotified,unsentThreadNotifications,fulfilThreadNotifications} from './thread-notifications';
import {acceptHandoff,handoffObligations,proposeHandoff,reconcileWithdrawnHandoffQueues,supersededAddress,supersededBy,withdrawHandoff,withdrawnSuccessor} from './session-handoff';
import {askAsideOnce} from './session-asides';
import {awaitingOutside} from './storage-observation';
import {earlierWorkFor,type EarlierWork} from './request-history';
import {type RecordCatalogue,claimedRecords,closingRefusal,declinedBlock,deliveryBlock,isItemId,outcomeLines,readRequestRecords,readTopicRecords,threadRecordsRefusal,wholeRecordRefusal,type RequirementState} from './requirement-records';
import {withBefore} from './reply-before';
import { isHisChatGpt,parseProviderSelector,resolveProviderSelector,chatgptProjectThinking } from './aliases';
import {humanChoseChatGptEffort,humanChoseProvider,humanChoseThinkingModel} from './model-escalation-custody';
import {escalationReason} from './model-escalation';
import {astraAllowedForTurn,recordModelStartDenial} from './astra-turn-gate';
import {receivesQuestionReminder} from './prompt-answer-policy';
import {CURRENT_SOL_MODEL,isAstraModel,modelDisplayName,providerDisplayName} from './aliases';
import type {ProviderId} from './state';

const SOL_LABEL=modelDisplayName(CURRENT_SOL_MODEL);
import {admitChatGptAttachmentCorrection,admitChatGptContextFollowUp,admitChatGptObligation,bindDirectChatGptTaskSource,chatGptAnswerCommand,chatGptAttachmentCorrectionPending,chatGptObligationForAttempt,classifyLegacyChatGptAsk,holdUnmessageableChatGptAsker,migrateOpenLegacyChatGptAsks,openChatGptObligations,recordChatGptAttemptResult,recordChatGptOriginalRequeued,recordChatGptReturnReceipt,recordChatGptToolRead,chatGptAnswerEvent,chatGptSourceServesTask,reconcileCanceledChatGptObligations,reconcileHandoffChatGptObligations,requireChatGptTaskDisposition,requireChatGptTaskResolved,resolveChatGptAnswer,resolveChatGptTask,resumeMessageableChatGptAsker,validateChatGptToolRead,withdrawCanceledChatGptAttempt,type ChatGptObligationRow} from './chatgpt-obligations';
import { AWAITING_INSPECTION, PROMPT_ANSWER_REMINDER_MS, PROMPT_ANSWER_OVERDUE_MS, REMINDERS_SINCE_MS, STILL_WAITING_AFTER_MS, STILL_WAITING_MINUTES, updateDraining, replyCommand, reportBackNotice, strandedStep, stalledNotice, tellWorkerCanceled, cancelQueuedWithdrawnRequest, endRepeatingScheduleForInput, waitingOnLiveRequest, waitingOnDependency, sessionWillWake, type OwedRequest } from './request-liveness';
import { KEEP_WORKING_STUCK_REASON, KEEP_WORKING_WAKE_PREFIX, OWNER_ACTOR, keepWorkingState, recordKeepWorking, stopReminderText, wakeText } from './keep-working';
import { PROGRESS_NOTIFICATION_REFUSAL, REQUEST_PROTOCOL_POINTER } from './request-protocol';
import {recordReplyRefusal,replyRefusals} from './reply-refusals';
import { completionWithCheck, finalClosingLine, leadFirst, NEEDS_YOU_SUMMARY_REQUIRED, questionForTejas, saysSomething } from './answers-to-tejas';
import { answerNotice, inboxHandoffNotice, requestLabel, sessionLabel, unresolvedRequestReminder } from './session-notices';
import { cancelledWithoutHisStopText, stoppedByTejas, stoppedByTejasText } from './stopped-by-tejas';
import { noticeTime } from './provider-free-notice';
import { endedWorkInPlainWords } from './provider-failures';
import { isWritingSession, takesManySubjects, WRITING_SESSION_REFUSAL } from './session-roles';
import {standingAgent,standingAgentSession,bindStandingAgentSession,STANDING_WORK_REFUSAL} from './standing-agents';
import {parseMachineNeed} from './machine-need';
import {signInWorkerActionId} from './signin-renewal';
import {readRenewalDesktop, renewalDiagnostic, sanitizePreauthError, type RenewalDiagnostic} from './signin-renewal-diagnostic';
import {MAC_UPDATE_SOURCE_INPUT,MAC_UPDATE_SOURCE_RUN,macUpdateSourceProven} from './mac-update-source';
import {MAC_FOCUS_PHRASE,MAC_FOCUS_REQUEST,MAC_FOCUS_SOURCE_INPUT,MAC_FOCUS_SOURCE_RUN,macFocusSourceProven} from './mac-focus-source';
import { scheduledFiringEvidence } from './scheduled-firing-evidence';
import {AUTHORIZED_WEB_APP} from './mac-surface-policy';
import { backfillRequestTopics, consultPointer, forTopic, handBackText, newTopicNote, sessionWorkload, TO_INBOX, TO_INBOX_CLOSING, toInboxThreadLine, topicOf, topicRootFor } from './session-fit';
export type CommunicationSource = {
    channel_id?: string;
    message_ts?: string;
    input_id?: string;
    run_id?: string;
};
type Address = {
    session: number;
    channel: string | null;
    root: string | null;
    native?: boolean;
};
type RequestRow = {
    request_id: string;
    source_channel: string;
    source_message_ts: string;
    source_turn_id: number;
    source_session_id: number;
    source_root_ts: string;
    source_input_id: string | null;
    target_input_id: string | null;
    thread_root_input_id: string | null;
    action_id: string;
    target_session_id: number;
    target_channel: string;
    target_root_ts: string;
    payload_json: string;
    payload_hash: string;
    routed_request_id: string | null;
    target_turn_id: number | null;
    input_kind: string | null;
    status: string;
    outcome: string | null;
    result_json: string | null;
    due_at_ms: number;
    overdue_at_ms: number | null;
    prompt_reminded_at_ms: number | null;
    prompt_answered_at_ms: number | null;
    reminded_at_ms: number | null;
    reminded_via: string | null;
    stalled_at_ms: number | null;
    quiet_reminded_at_ms: number | null;
    quiet_streak_since_ms: number | null;
    quiet_streak_count: number;
    hold_since_ms: number | null;
    hold_woken_at_ms: number | null;
    created_at_ms: number;
};
type EventRow = {
    event_id: string;
    request_id: string;
    kind: 'progress' | 'final' | 'overdue';
    payload_json: string;
    routed_request_id: string | null;
    status: string;
    error: string | null;
    accepted_input_id: string | null;
    created_at_ms: number;
};
type ExternalRequestRow={
    request_id:string;agent_name:string;target_session_id:number;target_input_id:string;requested_effect:string;
    status:string;outcome:string|null;created_at_ms:number;reminded_at_ms:number|null;reminded_via:string|null;
    hook_offered_run:string|null;stalled_at_ms:number|null;
};
type Actor = {
    source: CommunicationSource;
    session: number;
    turn: number;
    root: string | null;
    user: string;
    inputId?: string;
};
type Dependencies = {
    now?: () => number;
    arm?: (callback: () => void, delay: number) => () => void;
    isOwnerAlive: (owner: string) => boolean;
    onError: (error: unknown) => void;
    owner: SessionOwner;
    peers?: SessionPeers;
};
type WorkDisposition = 'completed' | 'failed' | 'needs_decision';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
/**
 * Every new ChatGPT request ends with this, so no asking agent can forget it. Tejas, 2026-10-09:
 * "if there's any code missing, any context missing, any database, data model, architecture ...
 * the agent should ask for more context ... Even if it's absent we get back some sort of a
 * response and we can fill those gaps." The asker answers in the same ChatGPT conversation.
 */
/**
 * The line itself lives in the skills catalog, where every agent can read and improve it
 * (model-selection-skill/references/chatgpt-request-line.md, between its markers); it is read on
 * every request so an edit applies at once. Tejas, 2026-10-09: "let's make that system like more
 * visible ... an agent should know that, if there's any recurring issues happening ... they
 * should be able to update the prompt." This constant is only the fallback when the file is gone.
 */
export const CHATGPT_REQUEST_LINE_FILE = '/root/workspace/skills/model-selection-skill/references/chatgpt-request-line.md';
export function chatgptRequestLine(): string {
    try {
        const text = readFileSync(CHATGPT_REQUEST_LINE_FILE, 'utf8');
        const line = /<!-- line:start -->\s*([^]*?)\s*<!-- line:end -->/.exec(text)?.[1]?.trim();
        if (line) return line;
    } catch {}
    return CHATGPT_ASK_FOR_CONTEXT;
}
export const CHATGPT_ASK_FOR_CONTEXT = 'First, before any work: check whether anything you need is missing from this message and its files (code, the data model, database schema, architecture, logs, constraints, or any other context). If something you need is missing, reply only with a numbered list of exactly what you need and why, then stop; I will send it in this same conversation and you will do the work then. If nothing you need is missing, say so in one line, list any optional context that would improve the answer and mark it optional, then do the work in full. Never save a request for context until the end of your answer.';
const action = (value: string) => { if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value))
    throw new Error('A stable source-scoped action_id is required.'); return value; };
const QUIET_WAKE_INPUT=/^request-quiet:([^:]+):\d+(?::session:[1-9][0-9]*)?$/;
const text = (value: string) => { if (typeof value !== 'string' || !value.trim())
    throw new Error('A nonempty message is required.'); return value; };
/** A reply or post is a message: words, files, or both. Only an empty one is refused. */
const message = (value: string, attached: boolean) => {
    if (typeof value !== 'string') throw new Error('Message text must be text.');
    if (!value.trim() && !attached) throw new Error('Add a message or at least one attachment.');
    return value;
};
type AttachedFile = { name: string; contentType: string; base64: string };
const files = (value: unknown): AttachedFile[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((file: any) => typeof file?.name !== 'string' || typeof file?.contentType !== 'string' || typeof file?.base64 !== 'string'))
        throw new Error('Files must contain named attachment bytes.');
    return value as AttachedFile[];
};
/** Durable conversations admitted only by the common native session owner. */
/** A one-line summary: what an exchange says, shown before its body. */
export function oneLineSummary(value:unknown):string {
    const line=typeof value==='string'?value.trim():'';
    if(!line||line.includes('\n')||line.length>200)throw new Error('--summary is one line of at most 200 characters saying what this says.');
    return line;
}
/**
 * What the asker is woken with: the answer's summary first, then its body, or only the summary and how
 * to open the body when the asker chose --answer-view summary (Engelbart's view control: the reader
 * picks the level of detail). Opening a body costs the asker another model call, so summaries-only is
 * the asker's choice per request, never imposed.
 */
export function answerView(request:{request_id:string;payload_json:string},answer:{text?:string;summary?:string}) {
    const summary=answer.summary?`Summary: ${answer.summary}`:null;
    if(summary&&JSON.parse(request.payload_json).answerView==='summary')
        return `${summary}\nFull answer: router-actions.sh sessions get ${request.request_id} <source-flags>`;
    return summary?`${summary}\n\n${answer.text??''}`:answer.text??'';
}

/**
 * The to-do a question to Tejas is about. An ask for a sign-in, a secret or a step on his device
 * names it (or says there is none), and a to-do he already finished refuses the question before it
 * can ring him (2026-11-04: he was asked at 2:58 PM for a Spotify invite he had ticked off at
 * 10:20 PM the night before). The routed request API reads the to-do from thnkr.ing before this
 * runs; when thnkr.ing cannot be read the question is accepted, never lost.
 */
const TODO_REQUIRED='This asks him to do a step himself (sign-in, secret or device), so name the to-do it is about: --todo <id> from his to-dos (on the server or a runner: thinkering -s \'http://x/todos/tasks?limit=200\', or curl -s --unix-socket /run/thinkering/session-capabilities.sock with the same URL where thinkering is not found; from the Mac: ssh remote-box curl -s --unix-socket /run/thinkering/session-capabilities.sock with the same URL), or --todo none when no to-do for this step exists. If he already ticked it off, he has done it: do not ask.';
function questionTodo(input:{only_he_can?:string;todo?:string;todo_checked?:TodoState|null|'unavailable'}):string|null {
    const id=typeof input.todo==='string'?input.todo.trim():'';
    if(!id){if(typeof input.only_he_can==='string'&&STEP_ASKS.has(input.only_he_can.trim()))throw new Error(TODO_REQUIRED);return null;}
    if(id==='none')return null;
    if(input.todo_checked===null)throw new Error(`He has no to-do "${id}". Name one of his to-dos by its exact id, or --todo none.`);
    if(input.todo_checked&&input.todo_checked!=='unavailable'){const refusal=finishedTodoRefusal(input.todo_checked);if(refusal)throw new Error(refusal);}
    return id;
}

type OwedRunning={session_id:number;turn_id:number;accepted_input_id:string|null};

const FOUND_WORK_REFUSAL='No message of his and no Inbox dispatch is behind this run, so this is work you found on your own. He decided it waits for his accept unless you are certain it is his [decision: agent-found-work-waits-for-his-accept]. If you are certain, repeat this command with --certain "<why it is certainly his work>". Otherwise file it with router-actions.sh report (without --certain): it becomes a proposal in his To-dos and runs only if he accepts. Or ask with --requested-effect informational if you only need an answer.';
/**
 * Whether this run's work traces back to him: one of its inputs is his message or carries his
 * originating message, its work grant does, or a hop on its source chain is an Inbox session (the
 * Inbox only dispatches his messages, reports he accepted and reports certain to be his).
 */
/**
 * A run only a service woke (a watch, a timer, a notice) and with no human lineage is acting on
 * work it found itself. A run holding any message from him or another agent is not: that agent's
 * own ask was already held to this rule when it sent the work.
 */
export function foundOnItsOwn(sessionId:number,turnId:number,authorityInputId?:string):boolean {
    const inputs=db.query("SELECT origin FROM session_inputs WHERE turn_id=? AND session_id=?").all(turnId,sessionId) as {origin:string}[];
    return inputs.length>0&&inputs.every(input=>input.origin==='service')&&!hasHumanLineage(sessionId,turnId,authorityInputId);
}
export function hasHumanLineage(sessionId:number,turnId:number,authorityInputId?:string):boolean {
    const inboxIds=new Set((db.query(`SELECT id FROM sessions WHERE json_extract(native_metadata_json,'$.inbox')=1`).all() as {id:number}[]).map(row=>row.id));
    const traced=(start:AcceptedSessionInput|null):boolean=>{
        let current=start;
        for(let hop=0;current&&hop<16;hop++){
            if(humanAuthored(current)||inboxIds.has(current.session_id))return true;
            const provenance=sessionInputProvenance(current);
            if(provenance?.originatingHuman)return true;
            const sourceSession=Number(String(provenance?.source?.sessionId??'').replace(/^concierge:/,''));
            if(Number.isSafeInteger(sourceSession)&&inboxIds.has(sourceSession))return true;
            const next=provenance?.source?.inputId?getAcceptedSessionInput(provenance.source.inputId):null;
            current=next&&next.id!==current.id?next:null;
        }
        return false;
    };
    const turnInputs=db.query("SELECT * FROM session_inputs WHERE turn_id=? AND session_id=?").all(turnId,sessionId) as AcceptedSessionInput[];
    if(turnInputs.some(traced))return true;
    if(authorityInputId&&traced(getAcceptedSessionInput(authorityInputId)))return true;
    const grants=db.query(`SELECT target_input_id FROM session_communication_requests WHERE target_session_id=? AND outcome IS NULL
        AND target_input_id IS NOT NULL AND json_extract(payload_json,'$.requestedEffect')='work'
        UNION ALL SELECT target_input_id FROM session_peer_deliveries WHERE target_session_id=? AND closed_at_ms IS NULL AND requested_effect='work'`)
        .all(sessionId,sessionId) as {target_input_id:string}[];
    return grants.some(row=>traced(getAcceptedSessionInput(row.target_input_id)));
}
export class SessionCommunicationCoordinator {
    private readonly tasks = new Map<string, Promise<void>>();
    private readonly forwarding = new Set<string>();
    private readonly again = new Set<string>();
    private reconciliation: Promise<void> | null = null;
    private reconciliationDirty = false;
    private pendingAcceptedRecovery = false;
    private startupReconciled = false;
    private stopped = true;
    private disarm: (() => void) | null = null;
    private detach: (() => void) | null = null;
    private detachTurnFacts: (() => void) | null = null;
    private readonly healthyRechecks = new Map<string, { storedDue: number; nextCheck: number }>();
    /** When the quiet clock next looks at a request; a restart simply looks at every open thread request again. */
    private readonly quietChecks = new Map<string, number>();
    /** When the parked-work clock next looks at a settled request; a restart looks at every recent one again. */
    private readonly parkedChecks = new Map<string, number>();
    /** When recent quiet wakes went out, oldest first; null until first read from the ledger. */
    private quietWakeTimes: number[] | null = null;
    private pendingLabConversations=false;
    private nextRequestInspectionAt = 0;
    private readonly now: () => number;
    constructor(private readonly dependencies: Dependencies) { this.now = dependencies.now ?? Date.now; }
    /**
     * Authority belongs to the run doing the work, not to whichever of its messages opened it.
     * A question that opened the turn does not take away the work Tejas gave the same run: the
     * request is carried on the run's earliest message that holds work authority (his own, or a
     * work request). A run holding only questions stays information-only, which is what keeps a
     * question from being turned into a work order further down the chain.
     */
    private authority(actor: Actor, underRequest?: string): {actor: Actor; scope: 'informational' | 'work'; authorityInputId?: string} {
        if (!actor.inputId) return {actor, scope: 'work'};
        const scope = (input: AcceptedSessionInput) => sessionInputProvenance(input)?.effectScope === 'informational' ? 'informational' : 'work';
        // An explicit --under-request names which open work request this ask serves. Without it a
        // run opened by one work message always carried that message's human, and a session holding
        // several open tasks could never delegate under the others once their turns had ended
        // (2027-01-01: the phone OS signing handoff picked up unrelated captures three times).
        if (underRequest !== undefined) {
            if (typeof underRequest !== 'string' || !underRequest.trim()) throw new Error('--under-request names one exact open request ID.');
            const held = db.query(`SELECT target_input_id FROM session_communication_requests
                WHERE request_id=? AND target_session_id=? AND outcome IS NULL AND target_input_id IS NOT NULL
                  AND json_extract(payload_json,'$.requestedEffect')='work'
                UNION ALL SELECT target_input_id FROM session_peer_deliveries
                WHERE request_id=? AND target_session_id=? AND closed_at_ms IS NULL AND requested_effect='work' LIMIT 1`)
                .get(underRequest, actor.session, underRequest, actor.session) as {target_input_id: string} | null;
            const grant = held ? getAcceptedSessionInput(held.target_input_id) : null;
            if (!grant || grant.session_id !== actor.session || !handedToARun(grant.id) || scope(grant) !== 'work')
                throw new Error(`--under-request ${underRequest} is not an open work request this session holds; sessions obligations lists the ones it does.`);
            return {actor, scope: 'work', authorityInputId: grant.id};
        }
        if (scope(getAcceptedSessionInput(actor.inputId)!) === 'work') return {actor, scope: 'work'};
        const openWorkInput=(input:AcceptedSessionInput)=>!!db.query(`SELECT 1 FROM session_communication_requests
            WHERE target_input_id=? AND target_session_id=? AND outcome IS NULL
              AND json_extract(payload_json,'$.requestedEffect')='work'
            UNION ALL SELECT 1 FROM session_peer_deliveries
            WHERE target_input_id=? AND target_session_id=? AND closed_at_ms IS NULL AND requested_effect='work' LIMIT 1`)
            .get(input.id,actor.session,input.id,actor.session);
        const resolutionInput=getAcceptedSessionInput(actor.inputId)!;
        const resolution=heldMessageBinding(db,resolutionInput);
        if(resolution){
            const original=getAcceptedSessionInput(resolution.originalInputId);
            return heldResolutionIsCurrent(db,resolutionInput)&&original&&openWorkInput(original)&&scope(original)==='work'
                ?{actor,scope:'work',authorityInputId:original.id}:{actor,scope:'informational'};
        }
        const holder = (db.query("SELECT * FROM session_inputs WHERE turn_id=? AND session_id=? AND origin IN ('human','agent') ORDER BY rowid").all(actor.turn, actor.session) as AcceptedSessionInput[])
            .find(input => input.id !== actor.inputId && scope(input) === 'work' && (humanAuthored(input)||openWorkInput(input)));
        if (holder) return {actor, scope:'work', authorityInputId:holder.id};
        // A later informational wake can start a new run while an earlier assigned request is
        // still open. The grant is the exact retained work request, not the wake's ancestry.
        const grants = db.query(`SELECT target_input_id,thread_root_input_id FROM session_communication_requests
            WHERE target_session_id=? AND outcome IS NULL AND target_input_id IS NOT NULL
              AND json_extract(payload_json,'$.requestedEffect')='work'
            ORDER BY created_at_ms DESC`).all(actor.session) as {target_input_id:string;thread_root_input_id:string|null}[];
        const peerGrants=db.query(`SELECT target_input_id FROM session_peer_deliveries
            WHERE target_session_id=? AND closed_at_ms IS NULL AND requested_effect='work'
            ORDER BY created_at_ms DESC`).all(actor.session) as {target_input_id:string}[];
        const eligible=[...grants,...peerGrants.map(row=>({...row,thread_root_input_id:null}))]
            .filter(row=>{const input=getAcceptedSessionInput(row.target_input_id);return !!input&&handedToARun(input.id)&&scope(input)==='work';});
        const wake=getAcceptedSessionInput(actor.inputId);
        const wakeRoot=wake?.request_id?(db.query(`SELECT thread_root_input_id FROM session_communication_requests
            WHERE request_id=? AND target_session_id=?`).get(wake.request_id,actor.session) as {thread_root_input_id:string|null}|null)?.thread_root_input_id:null;
        const matching=wakeRoot?eligible.filter(row=>row.thread_root_input_id===wakeRoot):[];
        // A session can hold several unrelated tasks. An informational wake cannot choose an
        // unrelated task's human lineage merely because it was the most recently assigned.
        const selected=matching.length===1?matching[0]:eligible.length===1?eligible[0]:null;
        const grant=selected?getAcceptedSessionInput(selected.target_input_id):null;
        return grant ? {actor, scope:'work', authorityInputId:grant.id} : {actor, scope:'informational'};
    }
    /** Whether the addressed or new session can be given work at all (not ChatGPT, consultation-only or archive history). */
    private receivesWork(input: {address?: string; provider?: string; peer?: string}) {
        if (input.provider !== undefined) return !isWebChat(input.provider);
        if (input.peer !== undefined || !input.address || this.dependencies.peers?.splitAddress(input.address)) return true;
        const session = getSessionById(this.address(input.address).session);
        if (!session) return true;
        const metadata = sessionMetadata(session);
        return !isWebChat(session.provider_id) && metadata.interactionPolicy !== 'consultation-only' && !metadata.canvasObservation
            && !(metadata.origin === 'imported' && !this.dependencies.owner?.canSend(session))
            && !!this.dependencies.owner?.canReceiveAgentWork(session) && !this.frozenSession(session.id);
    }
    /**
     * A session whose work was handed to a successor keeps its reads and its closing outcome, but
     * every owner write from it is refused with the successor's address (provider-change handoff).
     */
    private fenced(actor: Actor): Actor {
        const input=actor.inputId?getAcceptedSessionInput(actor.inputId):null;
        if(input?.scope===HELD_RESOLUTION_SCOPE&&!heldResolutionIsCurrent(db,input))throw new Error('FEATURE_RESOLUTION_FENCED: the original resolution binding is no longer current.');
        const next = supersededAddress(actor.session);
        if (next) throw new Error(`This session's work was handed off; its obligations and authority moved to ${next}. Reads and your closing sessions outcome still work.`);
        if (withdrawnSuccessor(actor.session)) throw new Error('This session was proposed as a successor and the handoff was withdrawn; it holds no obligations.');
        return actor;
    }
    private actor(source: CommunicationSource): Actor {
        if (source?.input_id || source?.run_id) {
            if (source.channel_id || source.message_ts || !source.input_id || !source.run_id)
                throw new Error('Choose one exact accepted input identity.');
            const input = getAcceptedSessionInput(source.input_id);
            const observed = input && readInputExecution(input);
            const live = !!input && !!observed?.turn && nativeRunId(observed.turn.id) === source.run_id && observed.turn.session_id === input.session_id
                && isLiveCommandTurn(db,observed.turn);
            // A run citing its own ambiguous steering input is strong evidence it received it, and
            // refusing left agents unable to act on requests they were answering. It is not proof:
            // the input ID derives from a request ID another message could quote, so this admits
            // the action without recording an acknowledgement. The action's reach is unchanged,
            // since any live run of the recipient session may already reply.
            if (!live || (observed!.steering && !['sending','sent','ambiguous'].includes(observed!.steering.status)))
                throw new Error('Source must identify this admitted input and its exact live run.');
            adoptContentSource({inputId:input.id,runId:source.run_id});
            const session = getSessionById(input.session_id)!;
            if (sessionMetadata(session).interactionPolicy === 'consultation-only')
                throw new Error('Consultation-only sessions cannot send requests or replies.');
            return { source, session: input.session_id, turn: observed.turn.id, root: null, user: input.origin, inputId: input.id };
        }
        if (!source || typeof source.channel_id !== 'string' || slackTimestampUs(source.message_ts) === null)
            throw new Error('An exact accepted source input is required.');
        const claim = getSlackUserInputClaim(source.channel_id, source.message_ts);
        if (!claim?.turn_id || !claim.user_id || !['turn', 'steering'].includes(claim.kind))
            throw new Error('Source must identify an accepted session input.');
        const turn = db.query('SELECT session_id,status,provider_admission_intended_at FROM turns WHERE id=?').get(claim.turn_id) as {
            session_id: number; status: string; provider_admission_intended_at: string | null;
        } | null;
        if (turn?.status !== 'running' || !turn.provider_admission_intended_at)
            throw new Error('Source must identify this admitted input and its exact live run.');
        const session = turn && getSessionById(turn.session_id);
        if (!session || session.slack_channel_id !== source.channel_id || !claim.reply_thread_ts)
            throw new Error('Source session or exact visible conversation is unproven.');
        const retained = retainSlackInput(source.channel_id, source.message_ts);
        return { ...this.actor({input_id:retained.id,run_id:nativeRunId(claim.turn_id)}),
            source: {channel_id:source.channel_id,message_ts:source.message_ts},root:claim.reply_thread_ts };
    }
    /** A steered input can cite the same run while the run's actual opener remains the quiet wake. */
    private quietWakeInputId(actor:Actor):string|null {
        if(actor.inputId&&QUIET_WAKE_INPUT.test(actor.inputId))return actor.inputId;
        const opener=db.query('SELECT accepted_input_id FROM turns WHERE id=? AND session_id=?').get(actor.turn,actor.session) as {accepted_input_id:string|null}|null;
        return opener?.accepted_input_id&&QUIET_WAKE_INPUT.test(opener.accepted_input_id)?opener.accepted_input_id:null;
    }
    /**
     * A frozen ask resumed by a later run of the same session. The live run authenticates the
     * call; the ask is then deduplicated and, if never admitted, admitted under the original input,
     * run and action, so a retry after a crash or restart returns the one receipt instead of a
     * second request. The original run must have ended: while it lives it retries for itself.
     * Authority comes from the live run (see ask), never from the original input.
     */
    private resumedActor(live: Actor, resume: {input_id?: string; run_id?: string}): Actor {
        if (!resume?.input_id || !resume.run_id || typeof resume.input_id !== 'string' || typeof resume.run_id !== 'string')
            throw new Error('Resuming an ask needs the original --resume-source-input and --resume-source-run.');
        const original = getAcceptedSessionInput(resume.input_id);
        if (!original || original.session_id !== live.session)
            throw new Error('The resumed source must be an accepted input of this same session.');
        const observed = readInputExecution(original);
        if (!observed.turn || nativeRunId(observed.turn.id) !== resume.run_id || observed.turn.session_id !== original.session_id
            || !observed.turn.provider_admission_intended_at
            || (observed.steering && !['sending','sent','ambiguous'].includes(observed.steering.status)))
            throw new Error('The resumed source must name that input and the exact run it was admitted to.');
        if (observed.turn.id === live.turn || (observed.turn.status === 'running' && !observed.turn.stop_requested_at))
            throw new Error('The original run is still live; retry with its own source pair.');
        return { source: { input_id: original.id, run_id: resume.run_id }, session: original.session_id, turn: observed.turn.id,
            root: null, user: original.origin, inputId: original.id };
    }
    private address(value: string, callable = false): Address {
        if (typeof value !== 'string' || !value.startsWith('session:'))
            throw new Error('Use an exact address returned by session discovery.');
        let decoded: any;
        try {
            decoded = JSON.parse(Buffer.from(value.slice(8), 'base64url').toString());
        }
        catch {
            throw new Error('Invalid session address.');
        }
        if (decoded?.[0] === 2) {
            const session = resolveSessionAddress(value);
            const result = {session:session.id,channel:null,root:null,native:true};
            if (callable && !this.messageable(result)) {
                const next=supersededAddress(session.id);
                if(next)throw new Error(`This session is superseded. Send the request to ${next}.`);
                throw new Error(this.dependencies.owner.canSendReason(session)??'The exact session is not currently messageable.');
            }
            return result;
        }
        if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== 1 || !Number.isSafeInteger(decoded[1]) || decoded[1] < 1 || typeof decoded[2] !== 'string' || slackTimestampUs(decoded[3]) === null)
            throw new Error('Invalid session address.');
        const result = { session: decoded[1], channel: decoded[2], root: decoded[3] };
        const channel = getChannel(result.channel);
        const session = channel && resolveReplySession(db, channel, result.root).session;
        if (!session || session.id !== result.session)
            throw new Error('The addressed session binding changed. Discover the intended session again.');
        if (callable && !this.messageable(result))
            throw new Error(this.dependencies.owner.canSendReason(session!)??'The exact session is not currently messageable.');
        return {...result,native:true};
    }
    private messageable(address: Address) {
        const session = getSessionById(address.session);
        return !!session && this.dependencies.owner.canReceiveAgentWork(session);
    }
    /**
     * A Claude or Codex session Concierge started that is archived or paused (and not handed off):
     * it takes no messages, so its work stays as it was left, but its conversation can still answer
     * a question through a side copy. Before 2026-11-04 asking one failed with "not currently
     * messageable", so its findings were lost to every later agent.
     */
    private frozenSession(sessionId: number) {
        const session = getSessionById(sessionId);
        if (!session || this.dependencies.owner.canSend(session) || supersededBy(sessionId)) return null;
        const meta = sessionMetadata(session);
        if ((meta.origin ?? 'native') !== 'native' || meta.canvasObservation || !['claude-code', 'codex'].includes(session.provider_id) || !session.agent_session_uuid) return null;
        if (session.status !== 'archived' && !meta.suspended) return null;
        return {session, state: session.status === 'archived' ? 'archived' : 'paused'};
    }
    /**
     * What came before, for a work request: Concierge looks it up and the request carries it, so
     * the receiving agent starts from the earlier requests, sessions and diagnosed failures on the
     * same problem (request-history.ts). Questions and ChatGPT get none: they are not repairs.
     */
    private async earlierWork(actor: Actor, input: {summary?: string; text: string; requestedEffect?: string; provider?: string; saved?: unknown},
        topicRoot: string | null, targetSessionId: number | null): Promise<EarlierWork | null> {
        const target = targetSessionId ? getSessionById(targetSessionId) : null;
        if (input.requestedEffect !== 'work' || input.saved || isWebChat(input.provider) || isWebChat(target?.provider_id)
            || (target && (sessionMetadata(target).interactionPolicy === 'consultation-only' || takesManySubjects(target) || isWritingSession(target)))) return null;
        // A recipient already working this thread holds its history; a follow-up is not a fresh start.
        if (target && topicRoot && db.query(`SELECT 1 FROM session_communication_requests WHERE target_session_id=?
            AND (thread_root_input_id=? OR (topic_root_input_id=? AND thread_root_input_id IS NULL)) LIMIT 1`).get(target.id, topicRoot, topicRoot)) return null;
        const inbox = inboxSession();
        const owner = this.dependencies.owner;
        return earlierWorkFor({summary: input.summary, text: input.text, topicRoot, recipient: targetSessionId, sendingTurn: actor.turn, nowMs: this.now(),
            exclude: [actor.session, ...(targetSessionId ? [targetSessionId] : []), ...(inbox ? [inbox.id] : [])],
            titleOf: id => { const session = getSessionById(id); return session ? (owner?.catalogueLabels(session).title ?? `Session ${id}`) : `Session ${id}`; },
            answerability: id => { try { return this.answerability(id); } catch { return 'how it can be asked is unknown'; } },
            ...(owner ? {importArchive: target => owner.sessionForArchiveMatch(target)} : {})});
    }
    /** How an earlier session can be asked now, in the words a receiving agent acts on. */
    private answerability(sessionId: number): string {
        const session = getSessionById(sessionId);
        if (!session) return 'no longer exists';
        const address = sessionAddress(session);
        const successor = supersededAddress(sessionId);
        if (successor) return `handed off; asking ${address} reaches the session that continues it, ${successor}`;
        if (this.dependencies.owner.canReceiveAgentWork(session))
            return isWebChat(session.provider_id) ? `${providerDisplayName(session.provider_id)}, answers questions but has no tools: ${address}` : `can answer: ask ${address}`;
        const frozen = this.frozenSession(sessionId);
        if (frozen) return `${frozen.state}; a side copy of its conversation answers questions: ask ${address} --requested-effect informational`;
        const view = this.dependencies.owner.view(session);
        if (view.capabilities.consult) return `conversation from outside Concierge; a consultation copy answers questions: ask ${address} --requested-effect informational`;
        return `cannot be asked (${view.capabilities.reason ?? 'no provider can reopen it'}); read it with sessions context ${address}`;
    }
    /**
     * A question to an archived or paused session, answered from its reusable final-answer copy
     * (the same copy a side question in thnkr.ing uses): no tools, question turn never saved, and
     * the session itself is not woken or changed. The answer is this command's result; one that
     * takes longer than the command may wait is collected by repeating the same command.
     */
    private async sideCopyAnswer(actor: Actor, input: {action_id: string; text: string; files?: unknown[]; attachments?: unknown[]; captureId?: string}, frozen: {session: SessionRow; state: string}) {
        if (input.files?.length || input.attachments?.length || input.captureId) throw new Error('A side copy answers from the conversation alone; it cannot inspect attached files.');
        const {session} = frozen, meta = sessionMetadata(session);
        const question = input.text.trim().slice(0, 8000);
        const id = `${session.id}:request-side:${hash(`${actor.inputId ?? ''}:${input.action_id}:${question}`)}`;
        const asked = await awaitingOutside(() => askAsideOnce(id, () => ({provider: session.provider_id, sessionUuid: session.agent_session_uuid!,
            cwd: meta.cwd ?? this.dependencies.owner.defaultCwd, model: meta.model ?? null,
            boundary:(db.query(`SELECT provider_turn_id FROM turns WHERE session_id=? AND status='done'
              AND provider_turn_id IS NOT NULL ORDER BY id DESC LIMIT 1`).get(session.id) as {provider_turn_id:string}|null)?.provider_turn_id??null,
            passage: '', question, earlier: [],
            agentAsker: `concierge:${actor.session}`}), 90_000));
        const address = sessionAddress(session);
        if (asked.state === 'asking')
            return {state: 'asking', address, answeredBy: 'side copy',
                notice: `This session is ${frozen.state}, so a side copy of its conversation is answering. It has not finished yet: repeat the same command with the same --action-id to collect the answer.`};
        log('info', 'request_side_copy_answered', {session_id: session.id, duration_ms: asked.durationMs});
        return {state: 'answered', address, answeredBy: 'side copy', answer: asked.answer, model: asked.model,
            notice: `This session is ${frozen.state}, so a saved side copy of its conversation answered (no tools; this question was not saved and the session itself was not woken). No request was opened.`};
    }
    private peerActor(actor: Actor): PeerActor {
        return {session:actor.session,turn:actor.turn,inputId:actor.inputId??retainSlackInput(actor.source.channel_id!,actor.source.message_ts!).id};
    }
    peersOrNull(): SessionPeers | null { return this.dependencies.peers ?? null; }
    private peers(): SessionPeers {
        if (!this.dependencies.peers) throw new Error('No peer Concierge instance is configured on this runtime.');
        return this.dependencies.peers;
    }
    externalAsk(input:{name:string;address:string;action_id:string;text:string;requestedEffect?:'work'|'informational'}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        if(!/^[a-z][a-z0-9-]{2,40}$/.test(input.name))throw new Error('Invalid outside agent name.');
        action(input.action_id);text(input.text);
        const effect=input.requestedEffect??'informational';
        if(effect!=='work'&&effect!=='informational')throw new Error('Invalid requested effect.');
        const target=this.address(input.address,true),session=getSessionById(target.session)!;
        if(sessionMetadata(session).canvasObservation||isWebChat(session.provider_id)||sessionMetadata(session).interactionPolicy==='consultation-only'&&effect==='work')
            throw new Error('This recipient cannot take an outside work request.');
        const digest=hash(JSON.stringify([input.address,input.text,effect]));
        const prior=()=>db.query('SELECT * FROM session_external_requests WHERE agent_name=? AND action_id=?').get(input.name,input.action_id) as any;
        const existing=prior();
        if(existing){
            if(existing.payload_hash!==digest)throw new Error('Idempotency conflict.');
            const accepted=getAcceptedSessionInput(existing.target_input_id);
            // A handoff can move reply ownership while retaining the predecessor's accepted
            // input as this request's unique identity. Never dispatch that old input again.
            if(accepted?.session_id===existing.target_session_id)this.dependencies.owner.dispatch(accepted);
            return this.externalGet(input.name,existing.request_id);
        }
        const id=randomUUID(),targetInputId=`request:${id}`;
        db.transaction(()=>{
            const raced=prior();
            if(raced){if(raced.payload_hash!==digest)throw new Error('Idempotency conflict.');return;}
            const firstInput={text:`Session request ${id} from outside agent ${input.name}. This is agent-authored input, not a human message. Requested effect: ${effect}. Close it with sessions reply ${id}${effect==='work'?' --work-disposition completed|failed|needs_decision':''} --summary "<one line>". ${REQUEST_PROTOCOL_POINTER}\n\n${input.text}`,requestedEffect:effect};
            retainSessionInput({id:targetInputId,sessionId:session.id,scope:`external:${input.name}`,actionId:input.action_id,kind:'input',origin:'agent',payload:firstInput,requestId:id});
            db.query(`INSERT INTO session_external_requests(request_id,agent_name,action_id,target_session_id,target_input_id,requested_effect,text,payload_hash,created_at_ms)
                VALUES(?,?,?,?,?,?,?,?,?)`).run(id,input.name,input.action_id,session.id,targetInputId,effect,input.text,digest,this.now());
        })();
        this.dependencies.owner.dispatch(getAcceptedSessionInput(targetInputId)!);
        this.wake();
        return this.externalGet(input.name,(prior() as any).request_id);
    }
    externalGet(name:string,id:string) {
        if(!/^[a-z][a-z0-9-]{2,40}$/.test(name))throw new Error('Invalid outside agent name.');
        const row=db.query('SELECT * FROM session_external_requests WHERE request_id=? AND agent_name=?').get(id,name) as any;
        if(!row)throw new Error('Unknown outside request.');
        const accepted=getAcceptedSessionInput(row.target_input_id);
        const observed=accepted?readInputExecution(accepted):null;
        const terminal=observed&&['completed','failed','canceled','uncertain'].includes(observed.state);
        return {request_id:id,from:`Outside agent · ${name}`,status:!row.outcome&&row.stalled_at_ms?'stalled':!row.outcome&&terminal?'awaiting-explicit-reply':row.status,outcome:row.outcome,
            target_session_id:`concierge:${row.target_session_id}`,target_input_id:row.target_input_id,
            stalled_at_ms:row.stalled_at_ms,
            execution:observed?{state:observed.state,acknowledged_at:observed.acknowledgedAt}:null,
            result:row.result_json?JSON.parse(row.result_json):null,
            replyRefusals:replyRefusals(row.target_session_id,id),
            events:(db.query('SELECT event_id,payload_json,final,created_at_ms FROM session_external_replies WHERE request_id=? ORDER BY created_at_ms').all(id) as any[])
                .map(event=>({event_id:event.event_id,final:!!event.final,payload:JSON.parse(event.payload_json),created_at_ms:event.created_at_ms}))};
    }
    externalWithdraw(input:{name:string;request_id:string;ask_action_id:string;action_id:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        if(!/^[a-z][a-z0-9-]{2,40}$/.test(input.name))throw new Error('Invalid outside agent name.');
        action(input.ask_action_id);action(input.action_id);
        db.transaction(()=>{
            const row=db.query('SELECT * FROM session_external_requests WHERE request_id=? AND agent_name=?')
                .get(input.request_id,input.name) as any;
            if(!row)throw new Error('Unknown outside request.');
            if(row.action_id!==input.ask_action_id)throw new Error('The original ask action ID does not match this request.');
            if(row.outcome){
                const result=row.result_json?JSON.parse(row.result_json):null;
                if(row.outcome==='canceled'&&result?.withdrawActionId===input.action_id)return;
                throw new Error('This outside request already has a different final outcome.');
            }
            const target=getAcceptedSessionInput(row.target_input_id);
            if(!target)throw new Error('The target input is missing; withdrawal needs owner reconciliation.');
            if(target.turn_id!==null){
                const turn=db.query(`SELECT status,owner_instance_id,provider_admission_intended_at,
                    provider_started_at,provider_turn_id,provider_input_acknowledged_at FROM turns WHERE id=? AND session_id=?`)
                    .get(target.turn_id,target.session_id) as any;
                if(!turn||turn.status!=='queued'||turn.owner_instance_id!==null||turn.provider_admission_intended_at!==null
                    ||turn.provider_started_at!==null||turn.provider_turn_id!==null||turn.provider_input_acknowledged_at!==null)
                    throw new Error('The recipient turn has started or its start is uncertain; this request cannot be withdrawn as unstarted.');
            } else if(target.steering_id!==null||JSON.parse(target.receipt_json??'{}').state!=null)
                throw new Error('The recipient input is not an unstarted queued request.');
            if(!cancelQueuedWithdrawnRequest(target.id))
                throw new Error('The recipient input could not be revoked; no request outcome was changed.');
            db.query("UPDATE session_external_requests SET status='settled',outcome='canceled',result_json=? WHERE request_id=? AND outcome IS NULL")
                .run(JSON.stringify({withdrawActionId:input.action_id,askActionId:input.ask_action_id,
                    targetInputId:target.id,reason:'The outside requester withdrew this unstarted request.'}),row.request_id);
        })();
        this.wake();
        return this.externalGet(input.name,input.request_id);
    }
    private refuseNotifiedPartial(actor:Actor,input:{request_id:string;action_id:string}):never {
        action(input.action_id);
        recordReplyRefusal({sessionId:actor.session,requestId:input.request_id,actionId:input.action_id,
            inputId:actor.inputId,runId:nativeRunId(actor.turn),reason:PROGRESS_NOTIFICATION_REFUSAL});
        throw new Error(PROGRESS_NOTIFICATION_REFUSAL);
    }
    private externalReply(input:{source:CommunicationSource;action_id:string;request_id:string;text:string;reply_body?:string;final:boolean;waiting_on_watch?:string;workDisposition?:WorkDisposition;openChatGptIds?:string[];attachments?:string[];files?:AttachedFile[];evidence?:unknown[];hand_back?:string},refuseNotifiedPartial:boolean,diagnostic?:RenewalDiagnostic) {
        const request=db.query('SELECT * FROM session_external_requests WHERE request_id=?').get(input.request_id) as any;
        if(!request)return null;
        const priorKey=input.source.input_id?JSON.stringify(['input',input.source.input_id,input.action_id])
            :input.source.channel_id?JSON.stringify([input.source.channel_id,input.source.message_ts,input.action_id]):null;
        const committed=priorKey?db.query('SELECT * FROM session_external_replies WHERE action_key=?').get(priorKey) as any:null;
        if(committed){
            const saved=JSON.parse(committed.payload_json);
            if(committed.request_id!==input.request_id||saved.text!==input.text||saved.replyBody!==input.reply_body||saved.waitingOnWatch!==input.waiting_on_watch||!!committed.final!==input.final||saved.workDisposition!==input.workDisposition)
                throw new Error('Idempotency conflict: outside reply changed.');
            return this.externalGet(request.agent_name,request.request_id);
        }
        const actor=this.actor(input.source);
        if(actor.session!==request.target_session_id)throw new Error('Only the recipient session can reply.');
        if(refuseNotifiedPartial)this.refuseNotifiedPartial(actor,input);
        if(!getAcceptedSessionInput(request.target_input_id)?.turn_id)throw new Error('This request has not been delivered to the recipient yet.');
        action(input.action_id);message(input.text,!!(input.attachments?.length||files(input.files).length));
        if(typeof input.final!=='boolean')throw new Error('Specify whether this is a final answer.');
        if(input.final&&request.requested_effect==='work'&&!input.workDisposition)throw new Error('A final work reply needs a disposition.');
        if(input.workDisposition&&(!input.final||request.requested_effect!=='work'))throw new Error('A work disposition requires a final work reply.');
        const key=actor.inputId?JSON.stringify(['input',actor.inputId,input.action_id])
            :JSON.stringify([actor.source.channel_id,actor.source.message_ts,input.action_id]);
        const prior=db.query('SELECT * FROM session_external_replies WHERE action_key=?').get(key) as any;
        if(prior)return this.externalGet(request.agent_name,request.request_id);
        if(request.outcome)throw new Error('This outside request already has a final reply.');
        const sourceInputId=actor.inputId??this.peerActor(actor).inputId;
        const attachments=this.retainAttachments(sourceInputId,input.action_id,'reply-file',input);
        const payload={text:input.text,...(input.reply_body!==undefined?{replyBody:input.reply_body}:{}),final:input.final,responding_session_id:`concierge:${actor.session}`,
            ...(input.waiting_on_watch?{waitingOnWatch:input.waiting_on_watch}:{}),
            ...(input.workDisposition?{workDisposition:input.workDisposition}:{}),...(attachments.length?{attachments}:{}),
            ...(input.evidence?{evidence:input.evidence}:{}),...(diagnostic?{renewalDiagnostic:diagnostic}:{})};
        const eventId=randomUUID();
        db.transaction(()=>{
            if(input.final)requireChatGptTaskDisposition({kind:'external_request',id:request.request_id},input.workDisposition,input.openChatGptIds);
            db.query('INSERT INTO session_external_replies(event_id,request_id,action_key,payload_json,final,created_at_ms) VALUES(?,?,?,?,?,?)')
                .run(eventId,request.request_id,key,JSON.stringify(payload),input.final?1:0,this.now());
            if(input.final){
                const outcome=input.workDisposition==='failed'?'failed':input.workDisposition==='needs_decision'?'decision_needed':'answered';
                db.query("UPDATE session_external_requests SET status='settled',outcome=?,result_json=? WHERE request_id=?")
                    .run(outcome,JSON.stringify({...payload,event_id:eventId}),request.request_id);
            }
            const operation=retainSessionInput({sessionId:actor.session,scope:`communication:${sourceInputId}`,actionId:input.action_id,kind:'reply',origin:'agent',
                payload:{...payload,sourceInputId,sourceRunId:nativeRunId(actor.turn)},sourceInputId,sourceRunId:nativeRunId(actor.turn),requestId:request.request_id}).input;
            db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({state:'completed',eventId}),operation.id);
        })();
        return this.externalGet(request.agent_name,request.request_id);
    }
    /**
     * Custody for the files a reply or post carries, retained before the action is
     * acknowledged. Own bytes are uploaded under an action identity derived from the
     * source input, action ID and position, so a retry of the same action reuses the same
     * custody and different bytes conflict instead of silently sending a second copy.
     * A custody ID a caller names grants nothing by itself: unknown IDs are refused here.
     */
    private retainAttachments(sourceInputId: string, actionId: string, scope: string,
        input: { attachments?: string[]; files?: AttachedFile[] }): string[] {
        const owner = this.dependencies.owner;
        if (!owner) throw new Error('Native session owner is unavailable.');
        const carried = files(input.files);
        if (input.attachments !== undefined && (!Array.isArray(input.attachments) || input.attachments.some(id => typeof id !== 'string')))
            throw new Error('Attachments must name retained custody IDs.');
        owner.attachments(input.attachments);
        const ids = [...(input.attachments ?? []),
            ...carried.map((file, index) => owner.upload({ name: file.name, contentType: file.contentType, base64: file.base64,
                clientActionId: this.fileAction(sourceInputId, actionId, scope, index) }).attachment.id)];
        owner.attachments(ids);
        return ids;
    }
    private fileAction(sourceInputId: string, actionId: string, scope: string, index: number) {
        return `${scope}:${hash(sourceInputId + ':' + actionId)}:${index}`;
    }
    /**
     * The custody this exact action already retained, read without uploading anything, so a
     * retried reply can be compared with its committed payload before any authority check.
     * Null when the bytes differ or were never retained: that is an idempotency conflict.
     */
    private retainedFileCustody(sourceInputId: string, actionId: string, scope: string, carried: AttachedFile[]): string[] | null {
        const ids: string[] = [];
        for (const [index, file] of carried.entries()) {
            const row = db.query('SELECT id,name,content_type,sha256 FROM session_attachments WHERE action_id=?')
                .get(this.fileAction(sourceInputId, actionId, scope, index)) as { id: string; name: string; content_type: string; sha256: string } | null;
            if (!row || row.name !== file.name || row.content_type !== file.contentType
                || row.sha256 !== createHash('sha256').update(Buffer.from(file.base64, 'base64')).digest('hex')) return null;
            ids.push(row.id);
        }
        return ids;
    }
    /**
     * The routing facts beside each local candidate (session-fit.ts), for the topic this caller works
     * on: its named Inbox thread, else the topic of the human message its own work started from.
     */
    private withWorkload<T extends {session?:any}>(entries:T[],actor:Actor,thread:unknown):(T&{workload?:unknown})[] {
        const source=getSessionById(actor.session)!;
        const named=thread!==undefined&&sessionMetadata(source).inbox?inboxRequestThread(source,thread):null;
        const topic=topicOf(topicRootFor(named,actor.inputId));
        return entries.map(entry=>{
            const local=typeof entry.session?.id==='string'?/^concierge:(\d+)$/.exec(entry.session.id):null;
            const session=local?getSessionById(Number(local[1])):null;
            return session?{...entry,workload:sessionWorkload(session,entry.session.execution,topic)}:entry;
        });
    }
    async search(input: {
        source: CommunicationSource;
        concepts: string[];
        limit?: number;
        peer?: string;
        thread?: string;
    }) {
        const started=performance.now();
        const actor = this.actor(input.source);
        if (!Array.isArray(input.concepts) || input.concepts.length < 1 || input.concepts.length > 8
            || input.concepts.some(value => typeof value !== 'string' || !value.trim()))
            throw new Error('Use one to eight nonempty search concepts.');
        if (input.peer !== undefined) return boundSearchResponse(await this.peers().search(input.peer, input.concepts, input.limit));
        if (!this.dependencies.owner) throw new Error('Common session discovery is unavailable.');
        const local = () => actor.inputId?withContentSource({inputId:actor.inputId,runId:nativeRunId(actor.turn)},()=>this.dependencies.owner.search({query:conceptQuery(input.concepts),limit:input.limit},undefined,false)):this.dependencies.owner.search({query:conceptQuery(input.concepts),limit:input.limit}, {
            beforeTs:actor.source.message_ts!,excludeChannel:actor.source.channel_id!,excludeRootTs:actor.root!
        },false);
        // One search for every machine: where this machine has no meaning index (the Mac), the
        // machine that has one runs the whole search, which already covers this machine's sessions
        // through the archive and a live word search here. Only when that machine cannot be reached
        // does this one search on its own, and the answer says so.
        const hub = this.dependencies.peers?.meaningHub();
        let found:any = null;
        if (hub) {
            try { found = await this.dependencies.peers!.searchThrough(hub, input.concepts, input.limit); }
            catch (error) {
                const fallback:any = await this.dependencies.peers!.federatedSearch(local, input.concepts, input.limit);
                found = {...fallback,coverage:{...fallback.coverage,complete:false,omissions:[...(fallback.coverage?.omissions??[]),`The search on ${hub} could not be reached (${error instanceof Error?error.message:String(error)}); these results match words on this machine and whatever ${hub} answered directly.`]}};
            }
        }
        // Sessions live on several instances; discovery covers all of them unless one was named.
        found ??= await (this.dependencies.peers ? this.dependencies.peers.federatedSearch(local, input.concepts, input.limit) : local());
        const response=boundSearchResponse({...found,results:this.withWorkload(found.results??[],actor,input.thread)});
        this.dependencies.owner.observeSearchResponse(response,started);
        return response;
    }
    /** The whole search from this machine, for a peer that searches through it. */
    async searchEverywhere(query: string, limit?: number) {
        const started=performance.now(),local = () => this.dependencies.owner.search({query, limit},undefined,false);
        const response=boundSearchResponse(await (this.dependencies.peers ? this.dependencies.peers.federatedSearch(local, [query], limit) : local()));
        this.dependencies.owner.observeSearchResponse(response,started);
        return response;
    }
    async context(input: {
        source: CommunicationSource;
        address: string;
        thread?: string;
    }) {
        const actor = this.actor(input.source);
        const remote = this.dependencies.peers?.splitAddress(input.address);
        if (remote) {
            const peers = this.dependencies.peers!;
            try { return await peers.context(remote.peer, remote.address); }
            catch (error) {
                if (!(error instanceof PeerError && error.kind === 'unreachable')) throw error;
                return peers.offlineContext(remote.peer, remote.address, address => this.dependencies.owner.context({address}));
            }
        }
        const address = this.address(input.address);
        const context:any = await (actor.inputId?withContentSource({inputId:actor.inputId,runId:nativeRunId(actor.turn)},()=>this.dependencies.owner.context({address:sessionAddress(getSessionById(address.session)!)})):this.dependencies.owner.context({address:sessionAddress(getSessionById(address.session)!)}));
        // Which run the timing describes, and the last scheduled firing with its own result.
        const local=context?.session?.contentRestricted?null:/^concierge:(\d+)$/.exec(context?.session?.id??'');
        const runs=local?scheduledFiringEvidence(db,Number(local[1]),context.session.timing??null,
            context.session.activeRunId??context.session.latestRunId??null):null;
        return this.withWorkload([runs?{...context,runs}:context],actor,input.thread)[0];
    }
    async projects(input:{source:CommunicationSource;peer?:string}) {
        this.actor(input.source);
        if(input.peer!==undefined)return this.peers().projects(input.peer);
        if(!this.dependencies.owner)throw new Error('Native session owner is unavailable.');
        return this.dependencies.owner.projects();
    }
    agents(input:{source:CommunicationSource}) {
        this.actor(input.source);
    }
    bindAgent(input:{source:CommunicationSource;action_id:string;role:string;address:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));
        action(input.action_id);
        if(!standingAgent(input.role))throw new Error(`Unknown standing agent role ${input.role}; use sessions agents.`);
        const target=resolveSessionAddress(input.address);
        const sourceInputId=actor.inputId??retainSlackInput(actor.source.channel_id!,actor.source.message_ts!).id;
        return db.transaction(()=>{
            this.actor({input_id:sourceInputId,run_id:nativeRunId(actor.turn)});
            const saved=retainSessionInput({sessionId:actor.session,scope:`communication:${sourceInputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'bind-standing-agent',role:input.role,address:input.address},
                sourceInputId,sourceRunId:nativeRunId(actor.turn)});
            if(saved.duplicate)return JSON.parse(saved.input.receipt_json??'{}');
            const session=getSessionById(target.id);
            if(!session)throw new Error('The exact session does not exist.');
            const {former}=bindStandingAgentSession(this.dependencies.owner.defaultCwd,input.role,session,sourceInputId);
            // What the binding moves is said in the receipt, so a stand-in knows what it now owns
            // and what is still waiting on the session it replaced.
            const stillQueued=former?(db.query(`SELECT input.id FROM session_inputs input JOIN turns turn ON turn.id=input.turn_id
                WHERE input.session_id=? AND turn.status='queued' ORDER BY turn.id LIMIT 100`).all(former.id) as {id:string}[]).map(row=>row.id):[];
            const receipt={state:'completed',role:input.role,binding:'bound',session:{id:`concierge:${session.id}`,address:sessionAddress(session)},
                ...(input.role==='inbox'?{moves:'New Inbox captures, his thread replies, thread-named requests, topic commands and Inbox reads now go to this session. Every earlier Inbox session’s threads stay readable and usable from it.',
                    ...(former?{formerRouter:{id:`concierge:${former.id}`,address:sessionAddress(former),stillQueued,
                        note:'Inputs already queued on the former router stay there and run when it can; move them with a provider handoff, or read and route them from here by exact id.'}}:{})}:{})};
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
                .run(JSON.stringify(receipt),saved.input.id);
            return receipt;
        })();
    }
    async peerInventory(input:{source:CommunicationSource}) {
        this.actor(input.source);
        if(!this.dependencies.peers)return {self:null,peers:[]};
        return this.dependencies.peers.inventoryWithReachability();
    }
    /**
     * The end-of-turn hook asks this when an agent tries to stop: Claude Code's and Codex's Stop
     * hook run the same script, which names the provider and its own conversation (`session_id` in
     * the hook input). The session whose turn is running on that conversation is the one asking;
     * a conversation with no running Concierge turn owes nothing, which is what every Codex or
     * Claude run outside Concierge sees. `offer` names the requests the hook has just shown the
     * agent; `remind`, sent when the agent comes back because of a Stop hook, records exactly those
     * as reminded, so the stall that follows if it still does not reply says so.
     */
    /**
     * The machine need of the run holding this provider conversation: the newest one among the inputs that
     * run took, its first message or a later request steered into it. The tool guard asks this when its
     * process environment names none: Codex turns all run on one shared App Server, so a per-turn
     * environment never reaches Codex's hook, and no process environment changes when a later request
     * arrives by steering. On 2026-11-02 the Mac's Voice Memos session (mac:258) was created with a mac-app
     * need and its guard saw none, twice.
     */
    macNeed(input:{provider_session_id:string}) {
        const running=db.query(`SELECT turn.id AS turn_id,session.id AS session_id FROM sessions session JOIN turns turn ON turn.session_id=session.id
            WHERE session.agent_session_uuid=? AND turn.status IN ('running','delivering') ORDER BY turn.id DESC LIMIT 1`)
            .get(input.provider_session_id) as {turn_id:number;session_id:number}|null;
        if(!running)return {kind:null};
        for(const row of db.query(`SELECT id,payload_json FROM session_inputs WHERE turn_id=? ORDER BY rowid DESC LIMIT 50`).all(running.turn_id) as {id:string;payload_json:string}[]){
            const payload=JSON.parse(row.payload_json);
            const need=payload?.machineNeed??payload?.firstInput?.machineNeed;
            const kind=need?.kind;
            if(typeof kind==='string'&&kind&&kind!=='provider-renewal'){
                const accepted=getAcceptedSessionInput(row.id);
                const provenance=accepted?sessionInputProvenance(accepted):null;
                // Peer provenance presents the sender's session after normalization; the
                // delivery row still stores its raw local identity.
                const updateDelivery=typeof provenance?.requestId==='string'&&provenance.requestId
                  ?db.query(`SELECT 1 FROM session_peer_deliveries
                    WHERE target_input_id=? AND target_session_id=? AND request_id=?
                      AND peer='cloud'
                      AND origin_input_id=? AND origin_run_id=?
                      AND requested_effect='work' AND closed_at_ms IS NULL`).get(
                    row.id,running.session_id,provenance.requestId,MAC_UPDATE_SOURCE_INPUT,MAC_UPDATE_SOURCE_RUN)
                  :null;
                const updateAuthorization=process.platform==='darwin'&&kind==='mac-app'
                    &&provenance?.peer==='cloud'&&provenance.source?.sessionId==='cloud:9118'
                    &&provenance.source.inputId===MAC_UPDATE_SOURCE_INPUT
                    &&provenance.source.runId===MAC_UPDATE_SOURCE_RUN
                    &&typeof provenance.requestId==='string'
                    &&!!updateDelivery
                    &&typeof need.why==='string'
                    &&need.why.includes(AUTHORIZED_WEB_APP)
                    &&macUpdateSourceProven();
                // The Focus grant follows custody of the outside Focus request, not one run: the
                // server attests on the delivery that the sender holds that open request now.
                // The original run binding stays accepted for its retained delivery.
                const focusDelivery=typeof provenance?.requestId==='string'&&provenance.requestId
                  ?db.query(`SELECT 1 FROM session_peer_deliveries
                    WHERE target_input_id=? AND target_session_id=? AND request_id=?
                      AND peer='cloud' AND requested_effect='work' AND closed_at_ms IS NULL
                      AND ((origin_session_id='concierge:9118' AND origin_input_id=? AND origin_run_id=?)
                        OR json_extract(origin_provenance_json,'$.focusCustody.requestId')=?)`).get(
                    row.id,running.session_id,provenance.requestId,MAC_FOCUS_SOURCE_INPUT,MAC_FOCUS_SOURCE_RUN,MAC_FOCUS_REQUEST)
                  :null;
                const focusAuthorization=process.platform==='darwin'&&kind==='mac-app'
                    &&provenance?.peer==='cloud'
                    &&!!focusDelivery&&typeof need.why==='string'
                    &&need.why.includes(AUTHORIZED_WEB_APP)
                    &&need.why.includes(MAC_FOCUS_PHRASE)
                    &&macFocusSourceProven();
                return {kind,why:typeof need.why==='string'?need.why:'',
                    humanInputId:provenance?.originatingHuman?.inputId,
                    effectScope:updateAuthorization||focusAuthorization?'work':provenance?.effectScope,
                    updateAuthorization,focusAuthorization};
            }
            // A renewal remains current while its exact accepted request is open in this
            // turn. A later budget or progress input cannot erase that request's custody.
            // Other turns in the same session do not inherit the browser exception.
            const sources=db.query(`SELECT DISTINCT request.source_input_id FROM session_communication_events event
                    JOIN session_communication_requests request ON request.request_id=event.request_id
                    WHERE event.accepted_input_id=? AND request.source_session_id=?`).all(row.id,running.session_id) as {source_input_id:string}[];
            const sourceInput=sources.length===1?sources[0]!.source_input_id:row.id;
            const peerRenewal=db.query(`SELECT 1 FROM session_peer_deliveries WHERE target_input_id=? AND target_session_id=?
                    AND closed_at_ms IS NULL AND json_extract(origin_provenance_json,'$.machineNeed.kind')='provider-renewal'`)
                .get(sourceInput,running.session_id);
            if(peerRenewal)return {kind:'provider-renewal'};
            const renewal=db.query(`SELECT action_id FROM session_external_requests WHERE target_input_id=? AND agent_name='signin-renewal' AND outcome IS NULL`).get(sourceInput) as {action_id:string}|null;
            if(renewal){
                const notices=db.query(`SELECT key FROM repair_notices WHERE kind IN ('claude_signin_expired','codex_signin_expired')`).all() as {key:string}[];
                if(notices.some(notice=>signInWorkerActionId(notice.key)===renewal.action_id))return {kind:'provider-renewal'};
            }
        }
        return {kind:null};
    }
    editGate(input:Parameters<typeof implementationEditDecision>[0]) {
        return implementationEditDecision(input);
    }
    /** A refusal is recorded against the owner turn so the parked turn can say why, instead of ending without a word. */
    modelStartGate(input:{providerSessionId:string;model:string;providerTurnId?:string;ownerTurnId?:number;sourceRunId?:string;providerAgentId?:string}) {
        const answer=this.evaluateModelStart(input);
        if(answer.known&&answer.allowed===false&&typeof input.providerSessionId==='string'){
            const session=db.query("SELECT id FROM sessions WHERE provider_id='codex' AND agent_session_uuid=? LIMIT 1")
                .get(input.providerSessionId) as {id:number}|null;
            const running=session?db.query(`SELECT id,accepted_input_id,dispatch_attempt FROM turns WHERE session_id=?
                AND status IN ('running','delivering') ORDER BY id DESC LIMIT 2`).all(session.id) as {id:number;accepted_input_id:string|null;dispatch_attempt:number}[]:[];
            const turn=running.length===1?running[0]!:null;
            if(session&&turn)recordModelStartDenial({sessionId:session.id,turnId:turn.id,inputId:turn.accepted_input_id,
                dispatchAttempt:turn.dispatch_attempt,model:input.model,message:answer.message});
        }
        return answer;
    }
    private evaluateModelStart(input:{providerSessionId:string;model:string;providerTurnId?:string;ownerTurnId?:number;sourceRunId?:string;providerAgentId?:string}):{known:false}|{known:true;allowed:boolean;message?:string} {
        if(typeof input.providerSessionId!=='string'||!input.providerSessionId||input.providerSessionId.length>256)return {known:false};
        let session=db.query("SELECT id FROM sessions WHERE provider_id='codex' AND agent_session_uuid=? LIMIT 1")
            .get(input.providerSessionId) as {id:number}|null;
        if(!session&&input.ownerTurnId&&input.providerTurnId&&!input.providerAgentId){
            const candidate=db.query(`SELECT session.id,session.agent_session_uuid FROM turns turn JOIN sessions session ON session.id=turn.session_id
                WHERE turn.id=? AND turn.status IN ('running','delivering') AND session.provider_id='codex'`)
                .get(input.ownerTurnId) as {id:number;agent_session_uuid:string|null}|null;
            if(candidate&&input.sourceRunId===nativeRunId(input.ownerTurnId)
                &&(!candidate.agent_session_uuid||candidate.agent_session_uuid===input.providerSessionId)
                &&sessionMetadata(getSessionById(candidate.id)!).outside){
                if(!candidate.agent_session_uuid)db.query('UPDATE sessions SET agent_session_uuid=? WHERE id=? AND agent_session_uuid IS NULL')
                    .run(input.providerSessionId,candidate.id);
                session={id:candidate.id};
            }
        }
        if(!session)return {known:false};
        const metadata=sessionMetadata(getSessionById(session.id)!);
        if(input.providerAgentId&&!isAstraModel(input.model))return {known:true,allowed:true};
        if(metadata.model!==input.model)
            return {known:true,allowed:false,message:'This Codex session is bound to another model. Choose its current model; '+SOL_LABEL+' is the ordinary path.'};
        const running=db.query(`SELECT id,accepted_input_id,provider_turn_id FROM turns WHERE session_id=?
            AND status IN ('running','delivering') ORDER BY id DESC LIMIT 2`).all(session.id) as {id:number;accepted_input_id:string|null;provider_turn_id:string|null}[];
        if(running.length!==1||!running[0]?.accepted_input_id)
            return {known:true,allowed:false,message:'Concierge cannot identify this prompt’s accepted turn. Choose '+SOL_LABEL+' or retry when its identity is available.'};
        const turn=running[0];
        // The outside CLI's JSON stream does not publish its turn ID. Its prompt hook does,
        // together with the run-scoped owner turn and source run installed by Concierge.
        if(metadata.outside){
            if(!input.providerTurnId||input.ownerTurnId!==turn.id||input.sourceRunId!==nativeRunId(turn.id)
                ||input.providerAgentId&&!turn.provider_turn_id
                ||!input.providerAgentId&&turn.provider_turn_id&&turn.provider_turn_id!==input.providerTurnId)
                return {known:true,allowed:false,message:'Concierge cannot identify this outside Codex execution. Retry with its run identity; choose '+SOL_LABEL+' for an ordinary start.'};
            if(!input.providerAgentId&&!turn.provider_turn_id)db.query('UPDATE turns SET provider_turn_id=? WHERE id=? AND provider_turn_id IS NULL')
                .run(input.providerTurnId,turn.id);
        }else if(!input.providerAgentId&&input.providerTurnId&&turn.provider_turn_id&&turn.provider_turn_id!==input.providerTurnId)
            return {known:true,allowed:false,message:'This prompt belongs to another Codex execution. Choose '+SOL_LABEL+' or retry with its own turn.'};
        if(!isAstraModel(input.model))return {known:true,allowed:true};
        const decision=astraAllowedForTurn({sessionId:session.id,turnId:turn.id,acceptedInputId:turn.accepted_input_id,
            providerSessionId:input.providerSessionId,providerAgentId:input.providerAgentId,model:input.model});
        if(decision.allowed)return {known:true,allowed:true};
        return {known:true,allowed:false,message:decision.message};
    }
    async journalReview(input:any) {
        this.fenced(this.actor(input.source));
        if(!this.dependencies.owner)throw new Error("Journal owner unavailable.");
        return this.dependencies.owner.reviewJournal(input,()=>{this.fenced(this.actor(input.source));});
    }
    editReason(input:{source:CommunicationSource;action_id:string;reason:string}) {
        const actor=this.fenced(this.actor(input.source));
        action(input.action_id);
        if(!actor.inputId||typeof input.reason!=='string')throw new Error('A top-model edit reason needs this run and its specific reason.');
        if(!db.query("SELECT 1 FROM session_owner_events WHERE turn_id=? AND kind='implementation_edit_hold' LIMIT 1").get(actor.turn))
            throw new Error('This turn has no held fifth edit; continue normally or use sessions implement for fixed work.');
        return recordImplementationEditReason(actor.turn,actor.session,actor.inputId,input.reason,input.action_id);
    }
    /** The agent's answer to a refused action Concierge returned to it (action-refusal-returns.ts). */
    resolveRefusal(input:{source:CommunicationSource;action_id:string;refusal_input_id:string;resolution:string;text:string;challenge_request?:string}) {
        const actor=this.fenced(this.actor(input.source));
        action(input.action_id);
        if(!actor.inputId||typeof input.refusal_input_id!=='string'||typeof input.text!=='string')throw new Error('Resolving a refused action needs this run, the refused-action input and your explanation.');
        return resolveActionRefusal({sessionId:actor.session,actorInputId:actor.inputId,actorRunId:nativeRunId(actor.turn),actionId:input.action_id,
            refusalInputId:input.refusal_input_id,resolution:input.resolution,text:input.text,...(typeof input.challenge_request==='string'?{challengeRequestId:input.challenge_request}:{})});
    }
    async codexMaintenance(input:{source:CommunicationSource;action_id:string;required_commit:string;resume_operation?:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const authority=this.authority(this.fenced(this.actor(input.source))),actor=authority.actor;action(input.action_id);
        if(authority.scope!=='work')throw new Error('Runtime maintenance requires work authority from this exact live run.');
        if(!actor.inputId||! /^[0-9a-f]{40}$/.test(input.required_commit))throw new Error('Runtime maintenance requires this exact source run and a full required commit.');
        let runner=providerRunnerTarget('codex');if(!runner)throw new Error('Runtime maintenance requires a configured Codex runner.');
        const sourceRunId=nativeRunId(actor.turn);
        const operationId=`runtime:${createHash('sha256').update(actor.inputId).update('\0').update(sourceRunId).update('\0').update(input.action_id).digest('hex').slice(0,40)}`;
        let binding={operationId,sourceInputId:actor.inputId,sourceRunId,actionId:input.action_id,requiredCommit:input.required_commit};
        let retained:{input:AcceptedSessionInput};
        if(input.resume_operation){
          if(!/^runtime:[0-9a-f]{40}$/.test(input.resume_operation))throw new Error('An exact retained runtime operation is required.');
          const previous=db.query(`SELECT * FROM session_inputs WHERE session_id=? AND kind='action' AND origin='agent'
            AND json_extract(payload_json,'$.kind')='codex-runtime-maintenance' AND json_extract(payload_json,'$.binding.operationId')=?`)
            .get(actor.session,input.resume_operation) as AcceptedSessionInput|null;
          if(!previous)throw new Error('This session has no such retained runtime operation.');
          const payload=JSON.parse(previous.payload_json);
          if(payload.binding.requiredCommit!==input.required_commit)throw new Error('Idempotency conflict: retained maintenance release changed.');
          binding=payload.binding;runner=payload.runner;retained={input:previous};
        }else retained=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,kind:'action',origin:'agent',
          payload:{kind:'codex-runtime-maintenance',runner,binding},sourceInputId:actor.inputId,sourceRunId});
        if(retained.input.receipt_json){const receipt=JSON.parse(retained.input.receipt_json);if(receipt.phase==='applied')return {...receipt,operationId:binding.operationId,actionInputId:retained.input.id,duplicate:true};}
        const result=await progressRunnerCodexRuntimeMaintenance(runner,binding);
        return {...result as Record<string,unknown>,operationId:binding.operationId,actionInputId:retained.input.id};
    }
    private owedRunning(input:{provider:string;provider_session_id:string;run_id?:string}):OwedRunning|null {
        // A new session's conversation id reaches the owner from the provider's output stream, which
        // can arrive after a fast first turn already stopped: on 2026-11-11 a one-second first turn
        // ended without a reply and its Stop hook found no session. Claude's hook also names the run
        // it was launched for, which the owner assigned before launch, so it is found either way.
        return (db.query(`SELECT session.id AS session_id,turn.id AS turn_id,turn.accepted_input_id FROM sessions session
            JOIN turns turn ON turn.session_id=session.id WHERE session.provider_id=? AND session.agent_session_uuid=?
            AND turn.status IN ('running','delivering') ORDER BY turn.id DESC LIMIT 1`).get(input.provider,input.provider_session_id) as OwedRunning|null)
            ?? (input.run_id ? db.query(`SELECT session.id AS session_id,turn.id AS turn_id,turn.accepted_input_id FROM turns turn
                JOIN sessions session ON session.id=turn.session_id WHERE turn.native_run_id=? AND session.provider_id=?
                AND (session.agent_session_uuid IS NULL OR session.agent_session_uuid='')
                AND turn.status IN ('running','delivering') LIMIT 1`).get(input.run_id,input.provider) as OwedRunning|null : null);
    }
    private owedForRunning(input:{offer?:string[];remind?:boolean},running:OwedRunning,unfiled:ReturnType<typeof unfiledReceivedInputs>) {
        if(!running.accepted_input_id)return {owed:[] as OwedRequest[],unfiled,waiting:false,source:null};
        const runId=nativeRunId(running.turn_id);
        const source={input_id:running.accepted_input_id,run_id:runId};
        const refusals=pendingActionRefusals(running.session_id,{inputId:running.accepted_input_id,runId});
        if(waitingOnLiveRequest(running.session_id))return {owed:[] as OwedRequest[],unfiled,waiting:true,source,actionRefusals:refusals};
        const owed:OwedRequest[]=[];
        for(const request of db.query(`SELECT * FROM session_communication_requests WHERE target_session_id=? AND outcome IS NULL AND stalled_at_ms IS NULL
            AND source_input_id IS NOT NULL AND target_input_id IS NOT NULL AND created_at_ms>=? ORDER BY rowid`).all(running.session_id,REMINDERS_SINCE_MS) as RequestRow[]) {
            if(!handedToARun(request.target_input_id!)||this.currentFinal(request.request_id))continue;
            if(waitingOnDependency(running.session_id,request.request_id,request.created_at_ms))continue;
            const effect=JSON.parse(request.payload_json).requestedEffect??'informational';
            if(input.offer?.includes(request.request_id))db.query('UPDATE session_communication_requests SET hook_offered_run=? WHERE request_id=?').run(runId,request.request_id);
            if(input.remind)db.query("UPDATE session_communication_requests SET reminded_at_ms=?,reminded_via='hook' WHERE request_id=? AND reminded_at_ms IS NULL AND hook_offered_run=?").run(this.now(),request.request_id,runId);
            owed.push({request_id:request.request_id,requester:`concierge:${request.source_session_id}`,requested_effect:effect,command:replyCommand(request.request_id,effect)});
        }
        owed.push(...(this.dependencies.peers?.owedDeliveries(running.session_id,runId,{offer:input.offer??[],remind:!!input.remind})??[]));
        for(const request of db.query(`SELECT * FROM session_external_requests
            WHERE target_session_id=? AND outcome IS NULL AND stalled_at_ms IS NULL AND created_at_ms>=? ORDER BY created_at_ms`)
            .all(running.session_id,REMINDERS_SINCE_MS) as ExternalRequestRow[]) {
            if(!handedToARun(request.target_input_id))continue;
            if(waitingOnDependency(running.session_id,request.request_id,request.created_at_ms))continue;
            if(input.offer?.includes(request.request_id))db.query('UPDATE session_external_requests SET hook_offered_run=? WHERE request_id=?').run(runId,request.request_id);
            if(input.remind)db.query("UPDATE session_external_requests SET reminded_at_ms=?,reminded_via='hook' WHERE request_id=? AND reminded_at_ms IS NULL AND hook_offered_run=?").run(this.now(),request.request_id,runId);
            owed.push({request_id:request.request_id,requester:`Outside agent · ${request.agent_name}`,
                requested_effect:request.requested_effect,command:replyCommand(request.request_id,request.requested_effect)});
        }
        const failed=db.query("SELECT 1 FROM session_inputs WHERE source_input_id=? AND source_run_id=? AND json_extract(payload_json,'$.kind')='turn-outcome' AND json_extract(payload_json,'$.outcome')='failed' AND receipt_json IS NOT NULL LIMIT 1").get(running.accepted_input_id,runId);
        const journalProcessing=failed?null:pendingJournalProcessing(running.accepted_input_id,runId);
        return {owed,unfiled,waiting:false,source,journalProcessing,actionRefusals:refusals,keepWorking:this.keepWorkingReminder(running)};
    }
    /** The calling run's keep-working reminder: set only when the mode is on and nothing but this run is holding the session awake. */
    private keepWorkingReminder(running:OwedRunning):{reason:string}|null {
        const state=keepWorkingState(db,running.session_id).on;
        if(!state||sessionWillWake(running.session_id,running.turn_id))return null;
        return {reason:state.reason};
    }
    /**
     * `sessions keep-working on|off` (docs/plans/2026-11-18-keep-working-mode.md). Acts on the calling
     * session, or on another session the caller names (agents are never handcuffed).
     */
    keepWorking(input:{source:CommunicationSource;action_id:string;state:'on'|'off';reason:string;address?:string}) {
        const actor=this.actor(input.source);
        action(input.action_id);
        if(input.state!=='on'&&input.state!=='off')throw new Error('Keep-working takes on or off.');
        const target=input.address?resolveSessionAddress(input.address):getSessionById(actor.session);
        if(!target)throw new Error('Unknown session.');
        const result=recordKeepWorking(db,{sessionId:target.id,actionId:input.action_id,state:input.state,reason:String(input.reason??''),
            actor:`agent:concierge:${actor.session}`,sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),nowMs:this.now()});
        this.wake();
        return {status:input.state==='on'?'keeping-working':'resting',session:`concierge:${target.id}`,...result,
            message:input.state==='on'
                ?'Keep-working is on. Concierge holds this session at Stop and wakes it once when it ends a turn with nothing in flight; turn it off with a reason when the queue is empty or waits on Tejas.'
                :'Keep-working is off.'};
    }
    /**
     * A turn of a keep-working session ended (done or failed, never a human Stop) with nothing left to
     * wake the session: queue one service continuation, the way self-snooze queues its own. If the
     * turn that ended was itself such a wake and still left nothing, the queue is blocked: turn the
     * mode off instead of waking again, so a stuck agent costs one extra turn.
     */
    private keepWorkingBackstop(turnId:number) {
        const turn=db.query('SELECT id,session_id,status,stop_requested_at FROM turns WHERE id=?').get(turnId) as {id:number;session_id:number;status:string;stop_requested_at:string|null}|null;
        if(!turn||!['done','error'].includes(turn.status)||turn.stop_requested_at)return;
        const state=keepWorkingState(db,turn.session_id).on;
        if(!state)return;
        const session=getSessionById(turn.session_id),owner=this.dependencies.owner;
        if(!session||!owner||!owner.canSend(session)||sessionWillWake(turn.session_id,turnId))return;
        const ended=acceptedInputForTurn(turnId);
        const runId=nativeRunId(turnId);
        if(ended?.id.startsWith(KEEP_WORKING_WAKE_PREFIX)){
            recordKeepWorking(db,{sessionId:turn.session_id,actionId:`keep-working-stuck:${turnId}`,state:'off',reason:KEEP_WORKING_STUCK_REASON,actor:OWNER_ACTOR,
                sourceInputId:ended.id,sourceRunId:runId,nowMs:this.now()});
            log('warn','keep_working_stuck',{session_id:`concierge:${turn.session_id}`,turn_id:turnId});
            return;
        }
        const inputId=`${KEEP_WORKING_WAKE_PREFIX}${turn.session_id}:${turnId}`;
        const retained=retainSessionInput({id:inputId,sessionId:turn.session_id,scope:`keep-working:${turn.session_id}`,actionId:inputId,kind:'input',origin:'service',
            payload:{text:wakeText(state.reason)},...(ended?{sourceInputId:ended.id,sourceRunId:runId}:{})});
        if(retained.input.turn_id)return;
        owner.dispatch(retained.input);
        log('info','keep_working_wake',{session_id:`concierge:${turn.session_id}`,turn_id:turnId});
    }
    /** Resolve the live run on the owner, move only the readonly Inbox projection to a read executor,
     * then revalidate that exact run before evaluating obligations or recording offer/reminder effects. */
    async owed(input:{provider:string;provider_session_id:string;run_id?:string;offer?:string[];remind?:boolean},
        readUnfiled:(sessionId:number,turnId:number,signal:AbortSignal)=>Promise<ReturnType<typeof unfiledReceivedInputs>>,
        signal:AbortSignal) {
        if(signal.aborted)return {ok:false as const,status:503,code:'READ_CANCELLED',message:'The owed read was cancelled before owner-side evaluation.'};
        const running=this.owedRunning(input);
        if(!running)return {ok:true as const,value:{owed:[] as OwedRequest[],unfiled:[],waiting:false,source:null}};
        if(!running.accepted_input_id)return {ok:true as const,value:{owed:[] as OwedRequest[],unfiled:[],waiting:false,source:null}};
        const runId=nativeRunId(running.turn_id);
        const session=getSessionById(running.session_id);
        const needsInboxRead=!!session&&sessionMetadata(session).inbox;
        if(!needsInboxRead)return {ok:true as const,value:this.owedForRunning(input,running,[])};
        let unfiled:ReturnType<typeof unfiledReceivedInputs>=[];
        try {unfiled=await readUnfiled(running.session_id,running.turn_id,signal);}
        catch(error) {return signal.aborted
            ?{ok:false as const,status:503,code:'READ_CANCELLED',message:'The owed read was cancelled before owner-side evaluation.'}
            :{ok:false as const,status:503,code:'UNFILED_READ_UNAVAILABLE',message:error instanceof Error?error.message:'The Inbox filing read is unavailable.'};}
        if(signal.aborted)return {ok:false as const,status:503,code:'READ_CANCELLED',message:'The owed read was cancelled before owner-side evaluation.'};
        const current=this.owedRunning(input);
        if(!current||current.session_id!==running.session_id||current.turn_id!==running.turn_id
            ||current.accepted_input_id!==running.accepted_input_id||nativeRunId(current.turn_id)!==runId)
            return {ok:false as const,status:409,code:'RUN_CHANGED',message:'The run changed while its Inbox filing state was being read; no reminder was recorded.'};
        if(signal.aborted)return {ok:false as const,status:503,code:'READ_CANCELLED',message:'The owed read was cancelled before owner-side evaluation.'};
        return {ok:true as const,value:this.owedForRunning(input,current,unfiled)};
    }
    /**
     * How much allowance each provider has left on this machine, and when the account in
     * use is expected to run out. It is a read: it recommends nothing, changes nothing and
     * never dispatches. The router asked for the signal so it can choose where to send new
     * work; deciding that is its job, not this one's.
     */
    usage(input:{source:CommunicationSource}) {
        this.actor(input.source);
        return {providers:(['claude-code','codex','antigravity'] as const).map(provider=>usageSignal(provider))};
    }
    historyStorage(input:{source:CommunicationSource;kind:HistoryStorageKind;after?:string;limit?:number}) {
        this.actor(input.source);
        const stateDir=process.env.CONCIERGE_STATE_DIR;
        if(!stateDir)throw new Error('Concierge owner state is unavailable.');
        return historyStorageStatus(stateDir,input.kind,input.after,input.limit);
    }
    /** Switch through the same guarded account operation as Accounts, attributed to this agent run. */
    async switchCodexAccount(input:{source:CommunicationSource;action_id:string;profile_id:string;machine?:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const authority=this.authority(this.fenced(this.actor(input.source))),actor=authority.actor;
        action(input.action_id);
        if(authority.scope!=='work'||!actor.inputId)throw new Error('Switching an account needs an exact live work request.');
        if(!input.profile_id?.trim())throw new Error('Name the saved Codex account profile.');
        const retained={sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
            kind:'action' as const,origin:'agent' as const,payload:{kind:'codex-account-switch',profileId:input.profile_id,machine:input.machine??(process.platform==='darwin'?'mac':'cloud')},
            sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn)};
        const saved=retainSessionInput(retained);
        if(saved.duplicate)return saved.input.receipt_json
            ? {...codexAccountSwitchReply(saved.input.id,JSON.parse(saved.input.receipt_json)),duplicate:true}
            : {...codexAccountSwitchReply(saved.input.id,{status:'uncertain',detail:'The earlier account switch has no final receipt; inspect the account before another attempt.'}),duplicate:true};
        try {
            const result=await this.dependencies.owner.switchAuthProfile('codex',input.profile_id,input.machine);
            const reply=codexAccountSwitchReply(saved.input.id,result as Record<string,unknown>);
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
                .run(JSON.stringify(reply),saved.input.id);
            return reply;
        } catch(error) {
            const result={status:error instanceof ProviderCapabilityUnavailableError?'failed':'uncertain',
                detail:error instanceof Error?error.message:String(error)};
            const reply=codexAccountSwitchReply(saved.input.id,result);
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
                .run(JSON.stringify(reply),saved.input.id);
            return reply;
        }
    }
    /**
     * A session names itself, and may correct that name later. It used to be one-shot, so a
     * session that had been given a bad name — by itself earlier, or by whoever created it —
     * was stuck with it on his screen: "Threads: his messages and readable headers" stayed
     * there through three refused corrections from the session it belonged to (September 22,
     * 2026). A name Tejas set himself still wins and is never written over.
     */
    /** Moves a session (this one or another on this machine) to a project or a folder inside one; see SessionOwner.moveSession. */
    async move(input:{source:CommunicationSource;action_id:string;address:string;project:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));
        action(input.action_id);
        if(!this.dependencies.owner)throw new Error('Native session owner is unavailable.');
        if(!actor.inputId)throw new Error('Moving a session needs a native source input.');
        const target=resolveSessionAddress(input.address);
        const targetRow=getSessionById(target.id);
        if(!targetRow)throw new Error('That session address is unknown here.');
        const projectLocation=await this.dependencies.owner!.prepareSessionProjectLocation(targetRow,input.project);
        return db.transaction(()=>{
            const saved=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'move-session',session:target.id,project:input.project},sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn)});
            if(saved.duplicate)return {session:this.dependencies.owner!.view(getSessionById(target.id)!),...JSON.parse(saved.input.receipt_json??'{}').moved};
            const moved=this.dependencies.owner!.moveSession(target.id,input.project,projectLocation);
            recordSessionEvent({eventId:`moved:${saved.input.id}`,sessionId:target.id,inputId:saved.input.id,kind:'moved',payload:{...moved,by:`concierge:${actor.session}`}});
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify({state:'completed',moved}),saved.input.id);
            return {session:this.dependencies.owner!.view(getSessionById(target.id)!),...moved};
        })();
    }
    async repairHome(input:{source:CommunicationSource;action_id:string;address:string;project:string;runner?:string;local?:boolean}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));
        action(input.action_id);
        if(!this.dependencies.owner)throw new Error('Native session owner is unavailable.');
        if(!actor.inputId)throw new Error('Repairing a session home needs a native source input.');
        const grant=this.authority(actor);
        if(grant.scope!=='work')throw new Error('A machine-home repair needs a work-authorized source input.');
        const resolveExactGrant=()=>{
            let candidate=getAcceptedSessionInput(grant.authorityInputId??actor.inputId!);
            const seen=new Set<string>();
            while(candidate&&!seen.has(candidate.id)){
                seen.add(candidate.id);
                if(humanAuthored(candidate))return {inputId:candidate.id,requestId:null,peerDeliveryId:null};
                const request=db.query(`SELECT request_id,payload_json FROM session_communication_requests
                    WHERE target_input_id=? AND target_session_id=? LIMIT 1`).get(candidate.id,actor.session) as {request_id:string;payload_json:string}|null;
                if(request&&JSON.parse(request.payload_json).requestedEffect==='work')
                    return {inputId:candidate.id,requestId:request.request_id,peerDeliveryId:null};
                const peer=db.query(`SELECT request_id,requested_effect FROM session_peer_deliveries
                    WHERE target_input_id=? AND target_session_id=? LIMIT 1`).get(candidate.id,actor.session) as {request_id:string;requested_effect:string}|null;
                if(peer?.requested_effect==='work')return {inputId:candidate.id,requestId:null,peerDeliveryId:peer.request_id};
                if(candidate.origin!=='service'||!candidate.source_input_id||!candidate.source_run_id)break;
                const parent=getAcceptedSessionInput(candidate.source_input_id);
                const run=parent?.turn_id?db.query('SELECT native_run_id FROM turns WHERE id=? AND session_id=?')
                    .get(parent.turn_id,parent.session_id) as {native_run_id:string|null}|null:null;
                if(!parent||parent.session_id!==actor.session||run?.native_run_id!==candidate.source_run_id)break;
                candidate=parent;
            }
            throw new Error('The work-authorized source has no exact same-session human grant or linked work request for home repair.');
        };
        const exactGrant=resolveExactGrant();
        const validateExactGrant=()=>{
            if(exactGrant.requestId){
                const request=db.query('SELECT outcome FROM session_communication_requests WHERE request_id=? AND target_input_id=? AND target_session_id=?')
                    .get(exactGrant.requestId,exactGrant.inputId,actor.session) as {outcome:string|null}|null;
                if(!request||request.outcome!==null)throw new Error('The exact original work request was canceled or settled during home verification.');
            }
            if(exactGrant.peerDeliveryId){
                const delivery=db.query('SELECT closed_at_ms FROM session_peer_deliveries WHERE request_id=? AND target_input_id=? AND target_session_id=?')
                    .get(exactGrant.peerDeliveryId,exactGrant.inputId,actor.session) as {closed_at_ms:number|null}|null;
                if(!delivery||delivery.closed_at_ms!==null)throw new Error('The exact original peer work delivery was closed during home verification.');
            }
        };
        validateExactGrant();
        const target=resolveSessionAddress(input.address);
        return this.dependencies.owner.repairNativeConversationHome({sessionId:target.id,actorSessionId:actor.session,
            sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),actionId:input.action_id,project:input.project,
            targetUuid:target.agent_session_uuid,targetGeneration:target.binding_generation??1,
            authorityInputId:exactGrant.inputId,
            ...(input.runner?{runner:input.runner}:{}),local:input.local===true,validateActor:()=>{
                const current=this.fenced(this.actor(input.source));
                if(current.session!==actor.session||current.inputId!==actor.inputId||current.turn!==actor.turn)
                    throw new Error('The repair request actor changed during home verification.');
                const currentGrant=this.authority(current);
                if(currentGrant.scope!=='work'||(currentGrant.authorityInputId??current.inputId)!==(grant.authorityInputId??actor.inputId))
                    throw new Error('The work authority changed during home verification.');
                validateExactGrant();
            }});
    }
    /** Any agent may name any session here; a title Tejas set himself always wins [decision: agents-are-never-handcuffed]. */
    title(input:{source:CommunicationSource;action_id:string;title:string;address?:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source)),title=normalizeSessionTitle(input.title);
        action(input.action_id);
        if(!title)throw new Error('A session title is required.');
        if(!this.dependencies.owner)throw new Error('Native session owner is unavailable.');
        const sourceInputId=actor.inputId??retainSlackInput(actor.source.channel_id!,actor.source.message_ts!).id;
        return db.transaction(()=>{
            this.actor({input_id:sourceInputId,run_id:nativeRunId(actor.turn)});
            const session=input.address?resolveSessionAddress(input.address):getSessionById(actor.session)!;
            if(!session)throw new Error('That session address is unknown here.');
            const saved=retainSessionInput({sessionId:actor.session,scope:`communication:${sourceInputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'self-title',title,...(session.id===actor.session?{}:{session:session.id})},sourceInputId,sourceRunId:nativeRunId(actor.turn)});
            if(saved.duplicate)return {session:this.dependencies.owner!.view(getSessionById(session.id)!),applied:JSON.parse(saved.input.receipt_json??'{}').applied===true};
            const applied=!humanNamedSession(session.id);
            if(applied&&sessionMetadata(session).title?.trim()!==title) {
                updateSessionMetadata(session.id,{title});
                recordSessionEvent({eventId:`title:${saved.input.id}`,sessionId:session.id,...(session.id===actor.session?{inputId:saved.input.id,turnId:actor.turn}:{}),kind:'title',payload:{title,...(session.id===actor.session?{}:{by:`concierge:${actor.session}`})}});
            }
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify({state:'completed',applied}),saved.input.id);
            return {session:this.dependencies.owner!.view(getSessionById(session.id)!),applied};
        })();
    }
    /**
     * Place an accepted Inbox message into the thread it answers, or take it back out. Any agent
     * may: the Inbox router, or a worker that knows a message belongs to its thread
     * [decision: agents-are-never-handcuffed].
     * The capture keeps its own retained bytes; this records where it belongs, and the
     * latest record wins, so a wrong merge is undone by detaching rather than by rewriting
     * history (Tejas, 2026-09-20: a dictated answer opened its own request row).
     */
    thread(input:{source:CommunicationSource;action_id:string;input_id:string;thread?:string;detach?:boolean}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));action(input.action_id);
        const detach=input.detach===true;
        if(detach===(typeof input.thread==='string'&&!!input.thread.trim()))throw new Error('Give either --thread <message id> or --detach.');
        const sourceInputId=actor.inputId??retainSlackInput(actor.source.channel_id!,actor.source.message_ts!).id;
        return db.transaction(()=>{
            this.actor({input_id:sourceInputId,run_id:nativeRunId(actor.turn)});
            const own=getSessionById(actor.session)!,session=sessionMetadata(own).inbox?own:inboxSession();
            if(!session)throw new Error('No Inbox session exists yet.');
            const router=session.id===own.id;
            const target=getAcceptedSessionInput(input.input_id);
            if(!target||!db.query(`SELECT 1 WHERE ? IN (${INBOX_LINEAGE_SQL})`).get(target.session_id,session.id))
                throw new Error('Thread placement needs an accepted message in the Inbox.');
            const root=detach?null:inboxThreadRoot(session.id,input.thread!);
            if(!detach&&!root)throw new Error('That --thread is not a message in this Inbox.');
            if(root===target.id)throw new Error('A message cannot continue its own thread.');
            if(!detach&&isBugReportInput(target.id))throw new Error(BUG_REPORT_OWN_THREAD);
            const saved=retainSessionInput({sessionId:own.id,scope:`communication:${sourceInputId}`,actionId:input.action_id,kind:'action',origin:'agent',
                payload:{kind:'thread-link',inputId:target.id,...(detach?{detach:true}:{thread:input.thread})},sourceInputId,sourceRunId:nativeRunId(actor.turn)});
            const receipt={inputId:target.id,attached:!detach,...(detach?{}:{thread:input.thread,root})};
            if(saved.duplicate)return {threadLink:receipt,duplicate:true};
            recordSessionEvent({eventId:`thread-link:${saved.input.id}`,sessionId:session.id,inputId:target.id,...(router?{turnId:actor.turn}:{}),kind:'thread_link',
                payload:{...receipt,routedBy:{kind:'agent',sessionId:`concierge:${actor.session}`,inputId:sourceInputId,runId:nativeRunId(actor.turn)}}});
            // Which thread a message belongs to just changed. The root memo follows the thread_link event
            // just recorded and re-resolves only the threads it touched; discarding the whole entry index
            // here made the next reader rebuild ~20,000 rows synchronously (10-20 s owner freeze).
            refreshRootMemo();
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify({state:'completed',threadLink:receipt}),saved.input.id);
            return {threadLink:receipt,duplicate:false};
        })();
    }
    /**
     * An agent answers a thread of its own Inbox on purpose. Tejas asked that answering a
     * thread be an action the agent takes, rather than the thread collecting whatever the
     * agent said while it worked. A post starts no provider turn and creates no request or
     * return obligation, so it cannot wake anyone into a loop.
     *
     * Only the Inbox accepts posts, because only its history is built from the ledger. Every
     * other session shows its provider transcript, which a post never enters: it would be
     * accepted there and then never seen, and it would sit inside the window a history
     * delta fingerprints.
     */
    post(input:{source:CommunicationSource;action_id:string;thread:string;text:string;targetSessionId?:string;topic?:string;promise_request?:string;keep_working?:boolean;notify?:boolean;attachments?:string[];files?:AttachedFile[]},publication?:InboxPublication) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));action(input.action_id);
        const carried=files(input.files);
        // A post carrying files is a message even without words: the mockups are the answer.
        const text=message(typeof input.text==='string'&&!publication?input.text.trim():input.text,!!(carried.length||input.attachments?.length));
        if(input.notify&&!text.trim())throw new Error('--notify requires words in the message being posted.');
        if(typeof input.thread!=='string'||!input.thread.trim())throw new Error('A post needs an exact --thread topic or message ID.');
        const sourceInputId=actor.inputId??retainSlackInput(actor.source.channel_id!,actor.source.message_ts!).id;
        return db.transaction(()=>{
            this.actor({input_id:sourceInputId,run_id:nativeRunId(actor.turn)});
            // Any agent may post into an Inbox thread, credited to itself; posts live in the Inbox's
            // ledger-backed history [decision: agents-are-never-handcuffed].
            const own=getSessionById(actor.session)!,session=sessionMetadata(own).inbox?own:inboxSession();
            if(!session)throw new Error('No Inbox session exists yet.');
            const router=session.id===own.id;
            // Custody is retained before the post is recorded, so an accepted post always
            // names files the owner already holds.
            const attachments=carried.length||input.attachments?.length
                ?this.retainAttachments(sourceInputId,input.action_id,'post-file',input)
                :[];
            const saved=retainSessionInput({sessionId:own.id,scope:`communication:${sourceInputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'thread-post',thread:input.thread,text,...(input.targetSessionId?{targetSessionId:input.targetSessionId}:{}),...(publication?{publication}:{}),
                    ...(input.topic?{topic:input.topic}:{}),...(input.promise_request?{promiseRequest:input.promise_request}:{}),
                    ...(input.keep_working?{keepWorking:true}:{}),...(input.notify?{notify:true}:{}),...(attachments.length?{attachments}:{})},sourceInputId,sourceRunId:nativeRunId(actor.turn)});
            if(saved.duplicate)return {post:JSON.parse(saved.input.receipt_json!).post,duplicate:true};
            if(input.notify&&input.keep_working)throw new Error('A --keep-working post stays quiet. Retry without --notify.');
            if(input.targetSessionId!==undefined&&input.targetSessionId!==`concierge:${session.id}`)
                throw new Error('The Inbox destination changed; nothing was posted.');
            const namedTopic=!publication&&input.thread.startsWith('topic:')?input.thread:null;
            const root=namedTopic?inboxPostTopicRoot(namedTopic):inboxThreadRoot(session.id,input.thread);
            if(!root&&!namedTopic)throw new Error('That --thread is not a filed root or message in this Inbox.');
            const rootInputId=root??saved.input.id;
            const topicId=namedTopic??topicOfRoot(rootInputId);
            if(input.topic&&input.topic!==topicId)
                throw new Error(`That destination does not belong to thread ${input.topic}. Nothing was posted.`);
            if(input.keep_working){
                const quietWake=QUIET_WAKE_INPUT.exec(this.quietWakeInputId(actor)??'');
                if(quietWake){
                    const request=db.query('SELECT request_id,source_session_id,target_session_id,thread_root_input_id FROM session_communication_requests WHERE request_id=? AND outcome IS NULL AND thread_root_input_id IS NOT NULL')
                        .get(quietWake[1]) as {request_id:string;source_session_id:number;target_session_id:number;thread_root_input_id:string}|null;
                    const requestRoots=request?requestTopicRoots(db,request.request_id,request.thread_root_input_id,request.source_session_id):[];
                    const sameTopic=!!request&&request.target_session_id===actor.session&&requestRoots.includes(rootInputId);
                    if(request&&sameTopic&&runHasVisibleForwardedAnswer(db,request,actor.session,nativeRunId(actor.turn)))
                        throw new Error('A forwarded answer from this turn is already visible in this topic and satisfies the quiet reminder. Do not publish a second reminder update; declare the outcome now, or send a final reply if the request is complete. Nothing was posted.');
                }
            }
            if(router){
                const opening=getAcceptedSessionInput(sourceInputId);
                if(opening?.origin==='service'&&JSON.parse(opening.payload_json).alreadyPostedInThread===true)
                    throw new Error('The agent already posted this return in its named thread. Do not relay it from the Inbox; nothing was posted.');
            }
            // Lab and service publications carry no flags and are never his requested answer.
            const unsent=topicId&&!publication?unsentThreadNotifications(session.id,topicId,rootInputId):[];
            if(unsent.length&&!input.notify&&!input.keep_working)
                throw new Error("Tejas asked to be notified in this thread, and that notification is waiting for agent work sent from his message, so this post would not reach his phone. If this post is the answer he asked for, retry with --notify (it rings now and uses up his notify-me, so later work arrives quietly). If it is only an update, retry with --keep-working. Nothing was posted.");
            const messageId=`post:${saved.input.id}`;
            const receipt={messageId,thread:input.thread,inputId:rootInputId,...(attachments.length?{attachments}:{}),...(topicId?{topicId}:{})};
            const promisesAnswer=postPromisesAnswer(text);
            if((promisesAnswer||input.promise_request)&&!topicId)throw new Error('Place this thread in the Inbox before promising an answer. Nothing was posted.');
            if(topicId&&(promisesAnswer||input.promise_request)){
                const promise=resolveInboxPostPromise(topicId,sourceInputId,input.promise_request,actor.session);
                if(!promise.accepted){
                    const guidance=promise.usableRequestId
                        ?`Use --promise-request ${promise.usableRequestId} for the open Inbox request linked to your work in this topic.`
                        :"Route the exact human message as work, or use --promise-request with an open Inbox request or its linked work dispatch.";
                    throw new Error(`This post promises an answer without a matching open Inbox request. ${guidance} Nothing was posted.`);
                }
            }
            if(namedTopic&&!root)placeFirstInboxPost(session,namedTopic,saved.input.id,
                {kind:'agent',sessionId:`concierge:${own.id}`,inputId:sourceInputId,runId:nativeRunId(actor.turn)},router?actor.turn:null);
            recordSessionEvent({eventId:messageId,sessionId:session.id,inputId:rootInputId,...(router?{turnId:actor.turn}:{}),kind:'post',
                payload:{text,...(!namedTopic?{replyToMessage:{kind:'message',sessionId:`concierge:${session.id}`,messageId:input.thread}}:{}),
                    postedBy:saved.input.id,...(router?{}:{postedBySession:`concierge:${own.id}`}),postSource:{inputId:sourceInputId,runId:nativeRunId(actor.turn)},...(attachments.length?{attachments}:{})}});
            if(input.notify)notifyAgentPost(session.id,rootInputId,messageId,text,true,nativeRunId(actor.turn));
            if(input.notify&&unsent.length&&messageAlreadyNotified(session.id,messageId))fulfilThreadNotifications(session.id,unsent,messageId);
            // Post and release: a deliberate reply ends the router's declared work on the
            // inputs it covers, unless it said it keeps working.
            if(!input.keep_working&&router)releaseFocusForPost(session,rootInputId,topicId);
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify({state:'completed',post:receipt}),saved.input.id);
            return {post:receipt,duplicate:false};
        })();
    }
    /** The source owner retains the whole send intent, never just a caller's actor number.
     * Its immutable receipt can be read after the run ends; new text still needs a live run. */
    publicationSource(value:unknown):PublicationProof {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const input=inboxPublication(value),self=this.dependencies.peers?.self??process.env.CONCIERGE_PEER_NAME??'cloud';
        if(input.sourceOwner!==self)throw new Error('This instance does not own that publication source.');
        const scope=`inbox-publication-source:${input.source.input_id}`;
        const prior=db.query('SELECT * FROM session_inputs WHERE scope=? AND action_id=?').get(scope,input.action_id) as AcceptedSessionInput|null;
        if(prior){
            const retained=JSON.parse(prior.payload_json);
            if(stablePayload(retained.publication)!==stablePayload(input))throw new Error('Idempotency conflict: publication changed.');
            return retained.proof;
        }
        const actor=this.fenced(this.actor(input.source));
        const author=sessionAuthor(`concierge:${actor.session}`);
        if(!author)throw new Error('The publication author is unavailable.');
        return db.transaction(()=>{
            this.fenced(this.actor(input.source));
            const proof:PublicationProof={version:1,source:input.source,sourceOwner:self,session:author};
            const saved=retainSessionInput({sessionId:actor.session,scope,actionId:input.action_id,kind:'action',origin:'agent',
                payload:{kind:'inbox-publication-source',publication:input,proof},sourceInputId:actor.inputId!,sourceRunId:input.source.run_id});
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify({state:'completed',publication:proof}),saved.input.id);
            return proof;
        })();
    }
    /** A trusted Lab service posts to an explicit Inbox; foreign source proof comes from
     * the configured peer itself. It never admits an input, turn, request, or reply duty. */
    async publishInbox(value:unknown) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const input=inboxPublication(value),peers=this.dependencies.peers,self=peers?.self??process.env.CONCIERGE_PEER_NAME??'cloud';
        if(input.destinationOwner!==self)throw new Error('This instance does not own that Inbox destination.');
        if(input.sourceOwner===self){
            // A confirmed local post is also a receipt read after the source run ends.
            // No new intent is admitted through this branch, even if its author handed off.
            const prior=db.query('SELECT * FROM session_inputs WHERE scope=? AND action_id=?')
                .get(`communication:${input.source.input_id}`,input.action_id) as AcceptedSessionInput|null;
            if(prior){
                const expected={kind:'thread-post',thread:input.thread,text:input.text,targetSessionId:input.targetSessionId,publication:input};
                if(prior.origin!=='agent'||prior.kind!=='action'||prior.source_input_id!==input.source.input_id
                    ||prior.source_run_id!==input.source.run_id||stablePayload(JSON.parse(prior.payload_json))!==stablePayload(expected))
                    throw new Error('Idempotency conflict: publication changed.');
                return {post:JSON.parse(prior.receipt_json!).post,duplicate:true};
            }
            return this.post({...input},input);
        }
        if(!peers)throw new Error('The publication source owner is unavailable.');
        const scope=`inbox-publication:${input.sourceOwner}:${input.source.input_id}`;
        const existing=()=>db.query('SELECT * FROM session_inputs WHERE scope=? AND action_id=?').get(scope,input.action_id) as AcceptedSessionInput|null;
        const duplicate=(prior:AcceptedSessionInput)=>{
            if(stablePayload(JSON.parse(prior.payload_json).publication)!==stablePayload(input))throw new Error('Idempotency conflict: publication changed.');
            return {post:JSON.parse(prior.receipt_json!).post,duplicate:true};
        };
        const prior=existing();if(prior)return duplicate(prior);
        const proof=await peers.client(input.sourceOwner).request<ReturnType<SessionCommunicationCoordinator['publicationSource']>>(
            'POST','/sessions/v1/peers/inbox-post-source',input);
        if(proof?.version!==1||proof.sourceOwner!==input.sourceOwner||proof.source?.input_id!==input.source.input_id
            ||proof.source.run_id!==input.source.run_id||!/^concierge:[1-9][0-9]*$/.test(proof.session?.id??''))
            throw new Error('The source owner did not prove this exact publication.');
        return db.transaction(()=>{
            const raced=existing();if(raced)return duplicate(raced);
            const session=inboxSession();
            if(!session||input.targetSessionId!==`concierge:${session.id}`)throw new Error('The Inbox destination changed; nothing was posted.');
            const root=inboxThreadRoot(session.id,input.thread);
            if(!root)throw new Error('That --thread is not a message in this Inbox.');
            const topicId=topicOfRoot(root);
            if(postPromisesAnswer(input.text)&&(!topicId||!resolveInboxPostPromise(topicId,input.source.input_id).accepted))
                throw new Error('This post promises an answer without a matching open Inbox request. Nothing was posted.');
            const author={...proof.session,id:`${input.sourceOwner}:${proof.session.id.slice('concierge:'.length)}`};
            const saved=retainSessionInput({sessionId:session.id,scope,actionId:input.action_id,kind:'action',origin:'agent',
                payload:{kind:'inbox-publication',publication:input,proof:{...proof,session:author}}});
            const messageId=`post:${saved.input.id}`,receipt={messageId,thread:input.thread,inputId:root};
            recordSessionEvent({eventId:messageId,sessionId:session.id,inputId:root,kind:'post',payload:{text:input.text,
                replyToMessage:{kind:'message',sessionId:input.targetSessionId,messageId:input.thread},postedBy:saved.input.id,postedBySession:author.id,
                postSource:{session:author,inputId:input.source.input_id,runId:input.source.run_id}}});
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify({state:'completed',post:receipt}),saved.input.id);
            return {post:receipt,duplicate:false};
        })();
    }
    /** One fresh product read can prove a real revision/withdrawal; a completed provider turn cannot. */
    async prepareHeldResolutionCompletion(input:{source:CommunicationSource;outcome?:string;workDisposition?:string;only_he_can?:string;his_words?:string;why_not_answered?:string}) {
        const question=input.outcome==='needs_you'||input.workDisposition==='needs_decision'||input.only_he_can!==undefined||input.his_words!==undefined||input.why_not_answered!==undefined;
        if(!question&&!['done','response'].includes(input.outcome??''))return;
        const accepted=input.source?.input_id?getAcceptedSessionInput(input.source.input_id):null;
        const binding=accepted?heldMessageBinding(db,accepted):null;
        if(!accepted||!binding)return;
        let actor=this.actor(input.source);
        if(question&&binding.snapshot.resolutionKind!=='human-choice')
            throw new Error('FEATURE_RESOLUTION_REPAIR_REQUIRED: system/model/content failures go to repair, not a human question.');
        const target=(id:number)=>{const session=getSessionById(id);return !!session&&!isWritingSession(session);};
        const progress=heldResolutionProgress(db,accepted,target);
        if(!question&&progress&&['question','revision','retired','repair-handoff','repair-report'].includes(progress.state))return;
        this.fenced(actor);
        let snapshot;
        try{snapshot=await readHeldMessageSnapshot(binding.resolution,actor.session,!question);}
        catch(error){throw new Error(`FEATURE_RESOLUTION_PRODUCT_UNPROVEN: ${error instanceof Error?error.message:'current product evidence unavailable'}`);}
        actor=this.actor(input.source);
        this.fenced(actor);
        if(question)return;
        if(snapshot.state!=='resolved'||!snapshot.completion)
            throw new Error('FEATURE_RESOLUTION_UNRESOLVED: product still eligible; keep the local obligation open and perform the exact resolution or report its system fault.');
        // Store only the verified effect receipt, not a caller's claim or a new send instruction.
        db.transaction(()=>recordSessionEvent({eventId:`feature-resolution-revision:${accepted.id}`,sessionId:actor.session,inputId:accepted.id,
            kind:'feature_resolution_revision',payload:snapshot.completion}))();
    }
    private passivePeerWait(holder:number):boolean {
        return !db.query(`SELECT 1 FROM turns turn WHERE turn.session_id=? AND turn.status IN ('running','delivering','queued')
            AND (NOT EXISTS (SELECT 1 FROM session_inputs input WHERE input.id=turn.accepted_input_id
                AND (input.id LIKE 'request-quiet:%' OR input.id LIKE 'request-hold:%'))
              OR EXISTS (SELECT 1 FROM turn_steering_messages steering WHERE steering.turn_id=turn.id AND steering.status<>'failed')
              OR EXISTS (SELECT 1 FROM background_job_status job WHERE job.turn_id=turn.id)) LIMIT 1`).get(holder);
    }

    /** The routed entrance reads outside the outcome transaction. Committed retries need no peer. */
    async prepareOutcomeWatchWait(input:{source:CommunicationSource;action_id:string;outcome:string}) {
        if(input.outcome!=='done'||!this.dependencies.peers)return;
        const actor=this.actor(input.source);
        const wake=this.quietWakeInputId(actor)?.match(QUIET_WAKE_INPUT);
        if(!wake)return;
        if(db.query('SELECT 1 FROM session_inputs WHERE scope=? AND action_id=? AND receipt_json IS NOT NULL')
            .get(`communication:${actor.inputId}`,input.action_id))return;
        const parent=db.query('SELECT * FROM session_communication_requests WHERE request_id=? AND thread_root_input_id IS NOT NULL')
            .get(wake[1]) as RequestRow|null;
        if(!parent||parent.outcome||parent.target_session_id!==actor.session||!this.passivePeerWait(actor.session))return;
        return this.dependencies.peers.prepareWatchWait(parent)?.();
    }

    /** A live session declares its turn's outcome as a retained, retry-safe action. */
    outcome(input:{source:CommunicationSource;action_id:string;outcome:DeclaredTurnOutcome;text?:string;quiet_because?:string;summary?:string;his_words?:string;why_not_answered?:string;only_he_can?:string;todo?:string;todo_checked?:TodoState|null|'unavailable';decision_id?:string;approval_action?:string},remoteWatchWait?:PeerWatchWait) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.actor(input.source);action(input.action_id);
        if(!actor.inputId)throw new Error('Outcome requires an exact native source input and run.');
        if(input.outcome==='needs_you'||input.outcome==='response')this.fenced(actor);
        const heldResolution=heldMessageBinding(db,getAcceptedSessionInput(actor.inputId)!);
        if(input.outcome==='needs_you'&&heldResolution&&heldResolution.snapshot.resolutionKind!=='human-choice')
            throw new Error('FEATURE_RESOLUTION_REPAIR_REQUIRED: system/model/content failures go to the existing repair owner, not a human question.');
        if(heldResolution&&['done','response'].includes(input.outcome)){
            const progress=heldResolutionProgress(db,getAcceptedSessionInput(actor.inputId)!,id=>{const target=getSessionById(id);return !!target&&!isWritingSession(target);});
            if(!progress||!['question','revision','retired','repair-handoff','repair-report'].includes(progress.state))
                throw new Error('FEATURE_RESOLUTION_UNRESOLVED: no exact question, verified revision or accepted repair ownership is recorded. Keep the local obligation open.');
        }
        if(!['done','response','needs_you','failed'].includes(input.outcome))throw new Error('Invalid turn outcome.');
        const journalPending=pendingJournalProcessing(actor.inputId,nativeRunId(actor.turn));
        if(journalPending&&input.outcome!=="failed")throw new Error(journalPending);
        const stated=typeof input.text==='string'?input.text.trim():'';
        if(input.outcome==='done'&&input.text!==undefined)throw new Error('done takes no text.');
        if(input.outcome!=='done'&&!stated)throw new Error(`${input.outcome} requires text.`);
        if(input.outcome!=='needs_you'&&(input.summary!==undefined||input.his_words!==undefined||input.why_not_answered!==undefined||input.only_he_can!==undefined||input.todo!==undefined||input.decision_id!==undefined||input.approval_action!==undefined))
            throw new Error('Question fields belong to needs_you: they say why only he can answer.');
        // His notice shows the start of the question, so a needs_you opens with the agent's one line.
        let lead='';
        if(input.outcome==='needs_you'){
            if(typeof input.summary!=='string'||!input.summary.trim())throw new Error(NEEDS_YOU_SUMMARY_REQUIRED);
            lead=oneLineSummary(input.summary);
        }
        const todoId=input.outcome==='needs_you'?questionTodo(input):null;
        const content=input.outcome==='needs_you'
            ?questionForTejas({actorInputId:actor.inputId,question:stated,lead,hisWords:input.his_words,whyNotAnswered:input.why_not_answered,onlyHeCan:input.only_he_can,decisionId:input.decision_id,approvalAction:input.approval_action}):stated;
        const quiet=typeof input.quiet_because==='string'?input.quiet_because.trim():'';
        if(quiet&&input.outcome!=='done')throw new Error('--quiet-because belongs to done: it says why he need not read the answer.');
        if(quiet&&!saysSomething(quiet))throw new Error('--quiet-because needs words: why he need not read this answer.');
        // Only the Inbox router's handoff leaves a routing receipt on his message. A worker that
        // asks another session for facts while answering him has routed nothing: its answer is
        // its own closing text, and it has no Inbox thread of its own to post into (2026-11-05,
        // a coordinator's answer to him could be declared neither response nor posted).
        const routed=!!sessionMetadata(getSessionById(actor.session)!).inbox
            &&turnRoutedInput(db,actor.session,actor.turn,actor.inputId);
        // Silence about his own message is never the router's judgement alone: `done` on a turn
        // that answers something he sent needs a reason unless the route receipt is the answer.
        if(input.outcome==='done'&&!quiet&&answersHisOwnMessage(actor.session,actor.inputId)&&!routed)throw new Error(QUIET_REASON_REQUIRED);
        if(routed&&(input.outcome==='response'||input.outcome==='needs_you')
            &&!turnPostedInto(actor.session,actor.turn,inboxThreadRoot(actor.session,actor.inputId)??actor.inputId))
            throw new Error('The routing receipt already shows the handoff. Post a substantive answer or question into this thread before declaring a response; closing text is never a second thread reply after routing.');
        // A turn opened by another agent's return or request into a thread owes that thread a
        // post: its closing text never shows there, so an outcome declared without a post
        // would leave the answer nowhere he looks (2026-09-24, two hours).
        const owed=threadOwedByTurn(getSessionById(actor.session)!,actor.inputId);
        // A route-only close already appears on that agent-authored source message as a
        // handoff. The ordinary owed-post rule still protects answers and questions.
        if(owed&&input.outcome!=='failed'&&!(input.outcome==='done'&&routed)
            &&!turnPostedInto(actor.session,actor.turn,owed))
            throw new Error(`This turn answers another agent's message in a thread, and its closing text never shows there. Post the answer first: sessions post --thread ${owed} --action-id <A> -- <the answer for Tejas>. Then declare the outcome.`);
        return db.transaction(()=>{
            this.actor({input_id:actor.inputId,run_id:nativeRunId(actor.turn)});
            const saved=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'turn-outcome',outcome:input.outcome,text:content||null,...(quiet?{quiet}:{})},
                sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn)});
            if(saved.duplicate)return {...JSON.parse(saved.input.receipt_json??'{}'),duplicate:true};
            // A turn opened by the hourly quiet wake of a thread request owes that thread a post he can read (or the request's final
            // reply): a quiet progress reply or a bare `done` left concierge:9427 silent for hours (2026-12-23).
            const quietWake=input.outcome!=='failed'?this.quietWakeInputId(actor)?.match(QUIET_WAKE_INPUT):null;
            let waitingRequestId:string|null=null;
            if(quietWake){
                const open=db.query('SELECT request_id,source_session_id,target_session_id,thread_root_input_id FROM session_communication_requests WHERE request_id=? AND outcome IS NULL AND thread_root_input_id IS NOT NULL')
                    .get(quietWake[1]) as {request_id:string;source_session_id:number;target_session_id:number;thread_root_input_id:string}|null;
                if(open?.target_session_id===actor.session&&(requestWatchWait(db,actor.session,open.request_id,this.now())||
                    input.outcome==='done'&&this.passivePeerWait(actor.session)&&remoteWatchWait?.(this.now())))
                    waitingRequestId=open.request_id;
                if(open&&!waitingRequestId&&!runPostedIntoRequestThread(db,open,actor.session,nativeRunId(actor.turn))){
                    const root=requestThreadRoots(db,open.request_id,open.thread_root_input_id,open.source_session_id)[0]!;
                    throw new Error(`This turn was woken because Tejas's thread has had no update and the request is still open. Post one first: sessions post --thread ${root} --keep-working --action-id <A> -- <a finding, milestone or real blocker for Tejas>. Or close the request with a final reply. Then declare the outcome (failed is always allowed).`);
                }
            }
            if(waitingRequestId)db.query('UPDATE session_communication_requests SET quiet_streak_since_ms=NULL,quiet_streak_count=0 WHERE request_id=? AND outcome IS NULL').run(waitingRequestId);
            if(turnDeclaredByAction(actor.turn,actor.session,actor.inputId))
                throw new Error('This turn already declared the outcome for this input by action.');
            let journalFailure:unknown;
            if(journalPending&&input.outcome==='failed'){
                this.fenced(this.actor(input.source));
                if(!this.dependencies.owner)throw new Error('Journal recovery Inbox is unavailable; failure has not been handed off.');
                journalFailure=this.dependencies.owner.failJournalProcessing({inputId:actor.inputId,runId:nativeRunId(actor.turn)},content);
            }
            recordTurnOutcome({eventId:`turn_outcome:action:${saved.input.id}`,sessionId:actor.session,turnId:actor.turn,
                inputId:actor.inputId,outcome:input.outcome,text:content||null,todoId,refuseUnreadable:true,quiet:quiet||null});
            const receipt={state:'completed',outcome:input.outcome,inputId:actor.inputId,...(journalFailure?{journalFailure}:{})};
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify(receipt),saved.input.id);
            // A worker on an Inbox thread waiting on him reaches him through that thread; its own
            // needs_you is left to the Inbox by thnkr.ing, which would otherwise never hear of it.
            if(input.outcome==='needs_you'&&!sessionMetadata(getSessionById(actor.session)!).inbox){
                const boundResolution=heldMessageBinding(db,getAcceptedSessionInput(actor.inputId!)!);
                const need={respondingSessionId:actor.session,turnInputId:actor.inputId!,runId:nativeRunId(actor.turn),eventId:saved.input.id,text:boundResolution?content:leadFirst(lead,stated),todoId};
                let filed:string|null=null;
                try{filed=db.transaction(()=>fileWorkerNeedInThread(need))();}
                catch(error){if(boundResolution)throw error;log('error','worker_need_thread_filing_failed',{session:actor.session,input:saved.input.id,message:error instanceof Error?error.message:String(error)});}
                if(!filed&&boundResolution)throw new Error('FEATURE_RESOLUTION_THREAD_UNAVAILABLE: the bound question was not filed in its original thread.');
                if(!filed)fileWorkerNeedWithoutThread(need);
                this.dependencies.peers?.recordTurnNeed(this.peerActor(actor),`turn_outcome:action:${saved.input.id}`,leadFirst(lead,stated));
            }
            return {...receipt,duplicate:false};
        })();
    }
    handleChatGptAnswer(input:{source:CommunicationSource;action_id:string;obligation_id:string;answer_event_id:string;
        handling:'used'|'context_supplied'|'scoped'|'superseded';reason?:string;follow_up_request_id?:string;successor_request_id?:string;read_receipt_id?:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));action(input.action_id);
        if(!actor.inputId)throw new Error('Handling a ChatGPT answer needs the exact accepted source input and run.');
        const currentRun=nativeRunId(actor.turn);
        const receipt={obligationId:input.obligation_id,answerEventId:input.answer_event_id,handling:input.handling};
        return db.transaction(()=>{
            const saved=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'chatgpt-answer-handled',...receipt,reason:input.reason??null,
                    followUpRequestId:input.follow_up_request_id??null,successorRequestId:input.successor_request_id??null,
                    ...(input.read_receipt_id?{readReceiptId:input.read_receipt_id}:{})},sourceInputId:actor.inputId,sourceRunId:currentRun,requestId:input.obligation_id});
            if(saved.duplicate)return {...JSON.parse(saved.input.receipt_json??'{}'),duplicate:true};
            resolveChatGptAnswer({obligationId:input.obligation_id,askerSessionId:actor.session,answerEventId:input.answer_event_id,
                actionId:input.action_id,handling:input.handling,reason:input.reason,followUpRequestId:input.follow_up_request_id,
                successorRequestId:input.successor_request_id,sourceInputId:actor.inputId,now:this.now(),toolReadReceiptId:input.read_receipt_id,
                toolReadSourceRunId:currentRun});
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify(receipt),saved.input.id);
            return {...receipt,duplicate:false};
        })();
    }
    classifyLegacyChatGpt(input:{source:CommunicationSource;action_id:string;request_id:string;for_task:string;
        provider:'chatgpt'|'other';reason:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));action(input.action_id);
        if(!actor.inputId)throw new Error('Historical classification needs the asking session’s exact accepted source input and run.');
        return db.transaction(()=>{
            const saved=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'chatgpt-legacy-classification',requestId:input.request_id,
                    task:input.for_task,provider:input.provider,reason:input.reason},sourceInputId:actor.inputId,
                sourceRunId:nativeRunId(actor.turn),requestId:input.request_id});
            if(saved.duplicate)return {...JSON.parse(saved.input.receipt_json??'{}'),duplicate:true};
            const result=classifyLegacyChatGptAsk({requestId:input.request_id,task:input.for_task,provider:input.provider,
                askerSessionId:actor.session,reason:input.reason,now:this.now()});
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
                .run(JSON.stringify(result),saved.input.id);
            this.wake();
            return {...result,duplicate:false};
        })();
    }
    /** Resume the original native run only after the capability proves its browser send never
     * happened. The owner checks that proof and requeues the same run, not a new question. */
    async recoverChatGptNeverSent(input:{source:CommunicationSource;action_id:string;request_id:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));action(input.action_id);
        if(!actor.inputId)throw new Error('ChatGPT recovery needs the asking session’s exact accepted input and live run.');
        const retainedAction={sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
            kind:'action' as const,origin:'agent' as const,payload:{kind:'chatgpt-never-sent-recovery',requestId:input.request_id},
            sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),requestId:input.request_id};
        if(db.query('SELECT 1 FROM session_inputs WHERE scope=? AND action_id=?').get(retainedAction.scope,input.action_id)){
            const previous=retainSessionInput(retainedAction);
            if(!previous.duplicate)throw new Error('The recovery action changed during duplicate lookup.');
            return {...JSON.parse(previous.input.receipt_json??'{}'),duplicate:true};
        }
        const request=this.row(input.request_id);
        const obligation=chatGptObligationForAttempt(input.request_id);
        if(request.source_session_id!==actor.session||!request.target_input_id
            ||!obligation||obligation.active_request_id!==input.request_id||obligation.asker_session_id!==actor.session
            ||['resolved','withdrawn_by_tejas'].includes(obligation.state))
            throw new Error('This asking session has no open obligation for that exact original ChatGPT request.');
        if(getSessionById(request.target_session_id)?.provider_id!=='chatgpt')
            throw new Error('The exact original request does not target a ChatGPT session.');
        const result=await this.dependencies.owner.requeueProvenUnsentChatGpt(request.target_session_id,request.target_input_id);
        const receipt=db.transaction(()=>{
            const saved=retainSessionInput(retainedAction);
            if(saved.duplicate)return {...JSON.parse(saved.input.receipt_json??'{}'),duplicate:true};
            recordChatGptOriginalRequeued({requestId:input.request_id,runId:result.runId,now:this.now()});
            const retained={requestId:input.request_id,obligationId:obligation.obligation_id,...result};
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
                .run(JSON.stringify(retained),saved.input.id);
            return {...retained,duplicate:false};
        })();
        this.wake();
        return receipt;
    }
    /** Read-only re-check of the exact original ChatGPT run whose send landed but was left uncertain.
     * Any session with work authority from its live run may ask: the answer goes to the original
     * request's own destination through the existing restoration path, never to the caller. The owner
     * only calls Thinkering's reconcile; nothing is sent or requeued. */
    async reconcileChatGptExistingEffect(input:{source:CommunicationSource;action_id:string;request_id:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const authority=this.authority(this.fenced(this.actor(input.source))),actor=authority.actor;action(input.action_id);
        if(authority.scope!=='work')throw new Error('ChatGPT reconciliation requires work authority from this exact live run.');
        if(!actor.inputId)throw new Error('ChatGPT reconciliation needs the calling session’s exact accepted input and live run.');
        const retainedAction={sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
            kind:'action' as const,origin:'agent' as const,payload:{kind:'chatgpt-existing-effect-reconcile',requestId:input.request_id},
            sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),requestId:input.request_id};
        if(db.query('SELECT 1 FROM session_inputs WHERE scope=? AND action_id=?').get(retainedAction.scope,input.action_id)){
            const previous=retainSessionInput(retainedAction);
            if(!previous.duplicate)throw new Error('The reconcile action changed during duplicate lookup.');
            return {...JSON.parse(previous.input.receipt_json??'{}'),duplicate:true};
        }
        const request=this.row(input.request_id);
        const obligation=chatGptObligationForAttempt(input.request_id);
        if(!request.target_input_id||!obligation||['resolved','withdrawn_by_tejas'].includes(obligation.state))
            throw new Error('That request has no open ChatGPT answer obligation and retained original input to reconcile.');
        if(getSessionById(request.target_session_id)?.provider_id!=='chatgpt')
            throw new Error('The exact original request does not target a ChatGPT session.');
        const outcome=await this.dependencies.owner.reconcileExistingChatGpt(request.target_session_id,request.target_input_id);
        const restored=this.restoreChatGptAnswer(input.request_id);
        const settled=this.row(input.request_id);
        const receipt=db.transaction(()=>{
            const saved=retainSessionInput(retainedAction);
            if(saved.duplicate)return {...JSON.parse(saved.input.receipt_json??'{}'),duplicate:true};
            const retained={requestId:input.request_id,obligationId:obligation.obligation_id,acted:outcome.acted,
                receiptState:outcome.receiptState,runId:outcome.runId,answerDelivered:outcome.delivered||restored,
                answerRestoredToAsker:restored,requestOutcome:settled.outcome,reason:outcome.reason,
                note:'Read-only reconcile of the original run; no question was sent or requeued.'};
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
                .run(JSON.stringify(retained),saved.input.id);
            return {...retained,duplicate:false};
        })();
        this.wake();
        return receipt;
    }
    /** Recover only the exact service report-back bound to an open work request. Its target input
     * and action receipt stay separate from the already-acknowledged original work input. */
    async recoverCodexNeverAcknowledged(input:{source:CommunicationSource;action_id:string;request_id:string;custody_successor?:boolean}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const authority=this.authority(this.fenced(this.actor(input.source))),actor=authority.actor;action(input.action_id);
        if(authority.scope!=='work')throw new Error('Codex recovery requires work authority from this exact live run.');
        if(!actor.inputId)throw new Error('Codex recovery needs the asking session’s exact accepted input and live run.');
        if(input.custody_successor===true){
            const recover=this.dependencies.owner.runtime.recoverCustodySuccessor;
            if(!recover)throw new Error('This owner cannot construct a custody successor.');
            const authorityInputId=authority.authorityInputId??actor.inputId;
            const validateSource=()=>{
                const live=this.authority(this.fenced(this.actor({input_id:actor.inputId,run_id:nativeRunId(actor.turn)})));
                if(live.scope!=='work'||live.actor.session!==actor.session
                    ||(live.authorityInputId??live.actor.inputId)!==authorityInputId||this.row(input.request_id).outcome!==null)
                    throw new Error('Recovery lost its exact live work authority or its underlying request settled.');
            };
            const result=await recover({actorSession:actor.session,sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),
                requestId:input.request_id,actionId:input.action_id,authorityInputId,validateSource});
            this.wake();return result;
        }
        if(db.query('SELECT 1 FROM session_owner_events WHERE event_id=?')
            .get(`custody-recovery-action:${hash(JSON.stringify([actor.inputId,input.action_id]))}`))
            throw new Error('This admitted action already names a custody-successor recovery.');
        const scope=`communication:${actor.inputId}`;
        const existing=db.query('SELECT receipt_json,payload_json FROM session_inputs WHERE session_id=? AND scope=? AND action_id=?')
            .get(actor.session,scope,input.action_id) as {receipt_json:string|null;payload_json:string}|null;
        if(existing){
            const payload=JSON.parse(existing.payload_json);
            if(payload.kind!=='codex-unacknowledged-recovery'||payload.requestId!==input.request_id)
                throw new Error('This action ID already names a different operation.');
            if(existing.receipt_json)return {...JSON.parse(existing.receipt_json),duplicate:true};
            const reserved=codexUnacknowledgedRecovery(payload.targetInputId);
            if(!reserved||reserved.request_id!==input.request_id)
                throw new Error('This exact recovery action is retained without a target reservation; reconcile its custody before retrying.');
            const proof=JSON.parse(reserved.proof_json) as {attempts?:Array<{providerTurnId:string}>};
            const retained={requestId:input.request_id,targetInputId:payload.targetInputId,targetTurnId:reserved.turn_id,
                status:'already_recovered',runId:nativeRunId(reserved.turn_id),providerTurnIds:(proof.attempts??[]).map(attempt=>attempt.providerTurnId)};
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE session_id=? AND scope=? AND action_id=? AND receipt_json IS NULL')
                .run(JSON.stringify(retained),actor.session,scope,input.action_id);
            return {...retained,duplicate:true};
        }
        const request=this.row(input.request_id),requestPayload=JSON.parse(request.payload_json);
        if(request.outcome!==null
            ||requestPayload.requestedEffect!=='work'||!request.target_input_id)
            throw new Error('Codex recovery requires the exact open work request and its retained target.');
        const session=getSessionById(request.target_session_id);
        const operation=getAcceptedSessionInput(`report-back:${input.request_id}`);
        if(!session||session.provider_id!=='codex'||operation?.session_id!==session.id||operation.origin!=='service'
            ||operation.request_id!==input.request_id||operation.turn_id===null||operation.id===request.target_input_id)
            throw new Error('That open request has no exact service report-back input eligible for Codex recovery.');
        const targetModel=sessionMetadata(session).model;
        if(!isAstraModel(targetModel)||!humanChoseThinkingModel(operation.id,targetModel))
            throw new Error('This recovery requires the exact retained human Astra choice for this same work; an agent request cannot grant it.');
        const targetReservation=codexUnacknowledgedRecovery(operation.id);
        let result:{status:'requeued'|'already_recovered';runId:string;providerTurnIds:string[]};
        if(targetReservation){
            if(targetReservation.request_id!==input.request_id)throw new Error('This accepted report-back already has a reservation for another request.');
            const proof=JSON.parse(targetReservation.proof_json) as {attempts?:Array<{providerTurnId:string}>};
            result={status:'already_recovered',runId:nativeRunId(targetReservation.turn_id),providerTurnIds:(proof.attempts??[]).map(attempt=>attempt.providerTurnId)};
        } else {
        const turn=db.query('SELECT status,agent_text FROM turns WHERE id=? AND session_id=? AND accepted_input_id=?')
            .get(operation.turn_id,session.id,operation.id) as {status:string;agent_text:string|null}|null;
        if(!['parked','done'].includes(turn?.status??'')
            ||(turn?.status==='parked'&&!String(turn.agent_text??'').startsWith('CODEX_INPUT_NOT_ACKNOWLEDGED:')))
            throw new Error('The selected report-back is not a proven empty, unacknowledged Codex start.');
        const validateSource=()=>{
            const live=this.authority(this.fenced(this.actor({input_id:actor.inputId,run_id:nativeRunId(actor.turn)})));
            const currentRequest=this.row(input.request_id),currentPayload=JSON.parse(currentRequest.payload_json);
            if(live.scope!=='work'||currentRequest.outcome!==null||currentPayload.requestedEffect!=='work'
                ||currentRequest.target_input_id!==request.target_input_id||currentRequest.target_session_id!==session.id)
                throw new Error('The asking run lost work authority or the exact target request changed during native-history inspection.');
        };
        result=await this.dependencies.owner.requeueProvenUnacknowledgedCodex(session.id,operation.id,
            {requestId:input.request_id,actionId:input.action_id,sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),validateSource});
        }
        const currentAuthority=this.authority(this.fenced(this.actor({input_id:actor.inputId,run_id:nativeRunId(actor.turn)})));
        if(currentAuthority.scope!=='work'||currentAuthority.actor.session!==actor.session)
            throw new Error('The exact source run lost work authority during native-history inspection.');
        const receipt=db.transaction(()=>{
            const saved=retainSessionInput({sessionId:actor.session,scope,actionId:input.action_id,kind:'action',origin:'agent',
                payload:{kind:'codex-unacknowledged-recovery',requestId:input.request_id,targetInputId:operation.id},
                sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),requestId:input.request_id});
            if(saved.duplicate)return {...JSON.parse(saved.input.receipt_json??'{}'),duplicate:true};
            const retained={requestId:input.request_id,targetInputId:operation.id,targetTurnId:operation.turn_id,...result};
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify(retained),saved.input.id);
            return {...retained,duplicate:false};
        })();
        if(result.status==='requeued')this.wake();
        return receipt;
    }
    /** The asking session or Inbox router may retire one exact open needs_you, without redeclaring its turn. */
    withdrawAttention(input:{source:CommunicationSource;action_id:string;address:string;need_event_id:string;reason:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.actor(input.source);action(input.action_id);
        if(!actor.inputId)throw new Error('Attention withdrawal needs an exact native source input and run.');
        const target=resolveSessionAddress(input.address);
        if(actor.session!==target.id&&!sessionMetadata(getSessionById(actor.session)!).inbox)
            throw new Error('Only the session that asked or the Inbox router can withdraw its needs_you.');
        const reason=input.reason?.trim();
        if(!reason)throw new Error('Attention withdrawal requires a reason.');
        if(reason.length>2000)throw new Error('Attention withdrawal reason is too long.');
        if(!input.need_event_id?.trim())throw new Error('Name the exact open needs_you event.');
        return db.transaction(()=>{
            this.actor({input_id:actor.inputId,run_id:nativeRunId(actor.turn)});
            const saved=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'attention-withdrawal',sessionId:target.id,needEventId:input.need_event_id,reason},
                sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn)});
            if(saved.duplicate)return {...JSON.parse(saved.input.receipt_json??'{}'),duplicate:true};
            const receipt=withdrawOpenNeed({sessionId:target.id,needEventId:input.need_event_id,reason,
                bySessionId:actor.session,eventId:`attention_withdrawn:${saved.input.id}`});
            db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
                .run(JSON.stringify(receipt),saved.input.id);
            return {...receipt,duplicate:false};
        })();
    }
    /**
     * `sessions topics …`: the Inbox's own commands over its topics, their requests, the
     * questions waiting on Tejas and what the router says it is working on. Authority is
     * the same as every other agent command — one admitted live run of the calling session
     * — and session-topics.ts decides what that session is allowed to do with it.
     */
    topics(input:{source:CommunicationSource;verb:string;action_id?:string;[key:string]:any},listHead?:number) {
        const started=performance.now();
        let actorMs=0,sourceMs=0,commandMs=0,completed=false;
        let phaseStart=started,phaseName:'actor'|'source'|'command'|'done'='actor';
        try {
            if(this.stopped)throw new Error('Session communication is not accepting requests.');
            const actor=this.actor(input.source);
            actorMs=performance.now()-phaseStart;
            phaseStart=performance.now();phaseName='source';
            const sourceInputId=actor.inputId??retainSlackInput(actor.source.channel_id!,actor.source.message_ts!).id;
            this.actor({input_id:sourceInputId,run_id:nativeRunId(actor.turn)});
            sourceMs=performance.now()-phaseStart;
            phaseStart=performance.now();phaseName='command';
            // A machine without an Inbox (the Mac) carries the command to the machine that holds it,
            // as the session's own run [decision: mac-sessions-have-parity].
            const peers=this.dependencies.peers;
            if(peers&&peers.self!=='cloud'&&!inboxSession()&&!sessionMetadata(getSessionById(actor.session)!).inbox){
                const {source:_source,...body}=input;
                const forwarded=peers.client('cloud').request('POST','/sessions/v1/peers/topics',
                    {peer:peers.self,sessionId:`concierge:${actor.session}`,inputId:sourceInputId,runId:nativeRunId(actor.turn),body});
                completed=true;phaseName='done';
                return forwarded;
            }
            const result=topicsCommand({sessionId:actor.session,turnId:actor.turn,inputId:sourceInputId,runId:nativeRunId(actor.turn)},input,listHead);
            if(input.action_id){this.healthyRechecks.clear();this.wake();}
            commandMs=performance.now()-phaseStart;
            phaseName='done';
            completed=true;
            return result;
        } finally {
            const ended=performance.now(),totalMs=ended-started;
            if(phaseName==='actor')actorMs=ended-phaseStart;
            else if(phaseName==='source')sourceMs=ended-phaseStart;
            else if(phaseName==='command')commandMs=ended-phaseStart;
            if(totalMs>=250)log('warn','inbox_topic_command_slow',{
                action:typeof input.verb==='string'?input.verb:'unknown',
                topic_id:typeof input.topic_id==='string'?input.topic_id:null,
                duration_ms:Math.round(totalMs),actor_ms:Math.round(actorMs),source_ms:Math.round(sourceMs),
                command_ms:Math.round(commandMs),outcome:completed?'completed':'failed'
            });
        }
    }
    async note(input:{source:CommunicationSource;action_id:string;captureId?:string;messageId?:string;summary?:string;addTo?:string;person?:string;journal?:'entry'|'checkin'}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.fenced(this.actor(input.source));action(input.action_id);
        if(!this.dependencies.owner)throw new Error('Native session owner is unavailable.');
        const sourceInputId=actor.inputId??retainSlackInput(actor.source.channel_id!,actor.source.message_ts!).id;
        this.actor({input_id:sourceInputId,run_id:nativeRunId(actor.turn)});
        return this.dependencies.owner.saveInboxNote({sourceInputId,sourceRunId:nativeRunId(actor.turn),sourceSessionId:actor.session,actionId:input.action_id,...(typeof input.summary==='string'?{summary:input.summary}:{}),...(typeof input.addTo==='string'?{addTo:input.addTo}:{}),...(typeof input.person==='string'?{person:input.person}:{}),...(input.journal==='entry'||input.journal==='checkin'?{journal:input.journal}:{}),...(typeof input.messageId==='string'?{messageId:input.messageId}:{captureId:input.captureId})});
    }
    /** Whether a request paced with --after-settled still has to wait for this earlier request. */
    private pacingWaitsOn(id: string): boolean {
        const earlier = this.row(id);
        if (earlier.outcome || earlier.stalled_at_ms !== null) return false;
        // Pacing keeps a few requests working at once; it waits while the earlier request is
        // being worked on, not until its recipient has replied. Once the run that held it has
        // ended, with or without a final reply, the lane is free, even if no stall was marked:
        // on 2026-11-05 a request whose run ended with six progress replies and no final was
        // never marked stalled and held 7 nightly findings for 6.5 hours. The earlier request
        // stays open, so its late answer still settles it.
        const input = earlier.target_input_id ? getAcceptedSessionInput(earlier.target_input_id) : null;
        if (!input?.turn_id) return true;
        let turn = db.query('SELECT id,status FROM turns WHERE id=?').get(input.turn_id) as { id: number; status: string } | null;
        if (!turn) return true;
        if (awaitingBankedContinuation(turn.id)) return true;
        if (turn.status === 'error' || turn.status === 'cancelled') turn = carryingTurn(turn.id) ?? turn;
        return !['done', 'error', 'cancelled'].includes(turn.status) || awaitingBankedContinuation(turn.id);
    }
    /** The requirement records a request declared when it was created. The route reads their states fresh; nothing is inherited from its thread. */
    requirementRefs(requestId:string):{ids:string[];items:string[];topic:string|null}|null {
        const row=db.query('SELECT payload_json,topic_root_input_id FROM session_communication_requests WHERE request_id=?').get(requestId) as {payload_json:string;topic_root_input_id:string|null}|null;
        if(!row)return null;
        const payload=JSON.parse(row.payload_json) as {requirements?:unknown;requirementItems?:unknown;requestedEffect?:string};
        if(payload.requestedEffect!=='work')return null;
        const strings=(value:unknown)=>Array.isArray(value)?value.filter((id):id is string=>typeof id==='string'):[];
        return {ids:strings(payload.requirements),items:strings(payload.requirementItems),topic:null};
    }
    /**
     * Open work requests this session holds or has sent that already claim one of these records
     * whole. Whole-record acceptance belongs to that parent: a retry or sub-task sent from it claims
     * its own items, or none, unless the sender says why it hands over the whole record (2026-12-22:
     * c406c0a2 and 301b5ac8 were each sent from work whose own request already held the phone record).
     */
    private async wholeRecordParents(session:number,records:string[],except?:string):Promise<Map<string,string>>{
        const found=new Map<string,string>();
        if(!records.length)return found;
        const rows=db.query(`SELECT request_id,payload_json FROM session_communication_requests
            WHERE (target_session_id=? OR source_session_id=?) AND outcome IS NULL
              AND json_extract(payload_json,'$.requestedEffect')='work'
              AND json_extract(payload_json,'$.requirements') IS NOT NULL
            ORDER BY created_at_ms`).all(session,session) as {request_id:string;payload_json:string}[];
        for(const row of rows){
            if(row.request_id===except)continue;
            const payload=JSON.parse(row.payload_json) as {requirements?:unknown;requirementItems?:unknown};
            const strings=(value:unknown)=>Array.isArray(value)?value.filter((id):id is string=>typeof id==='string'):[];
            const stored=strings(payload.requirements),items=strings(payload.requirementItems);
            // A request stores records as its sender typed them (an id or a name) and the items it
            // claimed without their record; when either could hide a match, read the parent's records
            // so the comparison is by canonical id. An unreadable parent refuses the ask (fails closed).
            const byName=stored.filter(id=>!/^list:[0-9a-f]+$/.test(id));
            if(!byName.length&&!stored.some(id=>records.includes(id)))continue;
            let whole=stored;
            if(byName.length||items.length){
                let claimed:RecordCatalogue[];
                try{claimed=claimedRecords(await readRequestRecords(stored,null),items);}
                catch(error){throw new Error(`Could not check whether open request ${row.request_id} already claims this record whole (${error instanceof Error?error.message:'thnkr.ing could not be read'}). Nothing was sent; retry when thnkr.ing answers.`);}
                whole=claimed.filter(record=>!record.scoped).map(record=>record.id);
            }
            for(const id of whole)if(records.includes(id)&&!found.has(id))found.set(id,row.request_id);
        }
        return found;
    }
    private row(id: string): RequestRow {
        const row = db.query('SELECT * FROM session_communication_requests WHERE request_id=?').get(id) as RequestRow | null;
        if (!row)
            throw new Error('Unknown session request.');
        return row;
    }
    get(input: {
        source: CommunicationSource;
        request_id: string;
    }) {
        const actor = this.actor(input.source);
        const outside=db.query('SELECT agent_name,target_session_id FROM session_external_requests WHERE request_id=?').get(input.request_id) as {agent_name:string;target_session_id:number}|null;
        if(outside){
            if(actor.session!==outside.target_session_id)throw new Error('Request is outside this session.');
            return this.externalGet(outside.agent_name,input.request_id);
        }
        if (this.dependencies.peers && !this.local(input.request_id) && (this.dependencies.peers.owns(input.request_id) || this.dependencies.peers.hasDelivery(input.request_id))) {
            const receipt=this.dependencies.peers.get(this.peerActor(actor), input.request_id);
            // A Mac question that ChatGPT on the server answered is a peer request here; its asking
            // run reads the answer the same way and needs the same read receipt to account for it
            // before its queued return can arrive (2026-12-11, Mac repair run 473).
            return this.dependencies.peers.owns(input.request_id)?this.withChatGptToolRead(actor,input.request_id,receipt):receipt;
        }
        const row = this.row(input.request_id);
        if (!holdsRequesterPlace(actor.session,row.source_session_id) && actor.session !== row.target_session_id)
            throw new Error('Request is outside this session.');
        return this.withChatGptToolRead(actor,input.request_id,this.receipt(row));
    }
    /** The asking run that reads its own settled ChatGPT answer gets a read receipt bound to that
     * run, so it can account for the answer without waiting for the queued return. */
    private withChatGptToolRead<T extends object>(actor:Actor,requestId:string,receipt:T):T|(T&{tool_read_receipt:ReturnType<typeof recordChatGptToolRead>}) {
        const obligation=db.query(`SELECT * FROM session_chatgpt_obligations WHERE active_request_id=? AND asker_session_id=?
          AND state IN ('return_pending','resolution_pending')`).get(requestId,actor.session) as ChatGptObligationRow|null;
        if(obligation&&actor.inputId){
            const source=getAcceptedSessionInput(actor.inputId);
            const currentRun=nativeRunId(actor.turn);
            const taskBound=!!source&&chatGptSourceServesTask(source,{kind:obligation.task_kind,id:obligation.task_id});
            const answerEvent=obligation.answer_event_id?chatGptAnswerEvent(obligation.answer_event_id):null;
            if(source?.session_id===actor.session&&taskBound&&answerEvent?.request_id===requestId
                &&answerEvent.kind==='final'&&!answerEvent.superseded_by_event_id){
                const read=recordChatGptToolRead({obligationId:obligation.obligation_id,askerSessionId:actor.session,
                    sourceInputId:source.id,sourceRunId:currentRun,requestId,eventId:obligation.answer_event_id!,now:this.now()});
                return {...receipt,tool_read_receipt:read};
            }
        }
        return receipt;
    }
    private local(requestId:string) { return !!db.query('SELECT 1 FROM session_communication_requests WHERE request_id=?').get(requestId); }
    inspect(requestId:string) {
        if (this.dependencies.peers && !this.local(requestId)) {
            if (this.dependencies.peers.owns(requestId)) return this.dependencies.peers.inspect(requestId);
            if (this.dependencies.peers.hasDelivery(requestId)) return this.dependencies.peers.inspectDelivery(requestId);
        }
        return this.receipt(this.row(requestId));
    }
    /**
     * The request's receipt, or null when no table here knows the id. A ledger row that names
     * a request must never take a whole receipts read down with it: a project set-up's return
     * and three Mac requests the peer table has since dropped carry ids the communication table
     * never held, and every read of the Inbox's receipts was refused over them from 2026-09-28
     * until 2026-10-01 ("Request receipts could not be loaded." on his phone).
     */
    find(requestId:string) {
        // A receipt reads the conversation's outcome, result, events and execution, never its target
        // session's view; building that view for each of the Inbox's 232 open requests on every
        // two-second poll held the owner for seconds at a time on 2026-10-07.
        if (this.local(requestId)) return this.receipt(this.row(requestId), false);
        if (this.dependencies.peers?.owns(requestId)) return this.dependencies.peers.inspect(requestId);
        if (this.dependencies.peers?.hasDelivery(requestId)) return this.dependencies.peers.inspectDelivery(requestId);
        return null;
    }
    /**
     * The requester re-declares which requirement records an open request delivers. Only the session
     * that sent the request may: a builder must never be able to drop its own requirements. The old
     * declaration and the reason stay in the request's history. Built for requests made before
     * declarations existed, which still carried a record inherited from their thread.
     */
    async redeclareRequirements(input:{source:CommunicationSource;request_id:string;action_id:string;requirements:string[];requirements_why?:string;whole_record_why?:string}) {
        const actor=this.fenced(this.actor(input.source));
        action(input.action_id);
        const row=this.row(input.request_id);
        if(!holdsRequesterPlace(actor.session,row.source_session_id)||actor.session===row.target_session_id)
            throw new Error('Only the session that sent this request can change which requirement records it delivers; the receiving agent cannot drop its own requirements.');
        if(row.outcome)throw new Error('This request is already settled; its requirement declaration can no longer change.');
        const declaresNone=input.requirements.some(id=>id.trim()==='none');
        const named=[...new Set(input.requirements.map(id=>id.trim()).filter(id=>id&&id!=='none'))].sort();
        const ids=named.filter(id=>!isItemId(id)),items=named.filter(isItemId);
        const why=(input.requirements_why??'').trim();
        if(declaresNone&&named.length)throw new Error('--requirements none cannot be combined with record ids.');
        if(declaresNone&&!saysSomething(why))throw new Error('--requirements none needs --requirements-why "<why this work delivers none of the thread\'s requirement records>".');
        if(!declaresNone&&!named.length)throw new Error('Name the records this request delivers, or declare none with a reason.');
        if(!declaresNone&&input.requirements_why!==undefined)throw new Error('--requirements-why belongs to --requirements none.');
        const wholeWhy=(input.whole_record_why??'').trim();
        if(input.whole_record_why!==undefined&&(!saysSomething(wholeWhy)||!ids.length))throw new Error('--whole-record-why needs a reason in words and a whole record named.');
        let claimed:RecordCatalogue[]=[];
        if(named.length){
            try{claimed=claimedRecords(await readRequestRecords(ids,null),items);}
            catch(error){throw new Error(`${error instanceof Error?error.message:'The requirement record could not be read.'} Nothing was changed.`);}
        }
        // Re-declaring is held to the same rule as asking: a record the sender's other open work
        // already claims whole is not taken over here without saying why.
        const wholeClaims=claimed.filter(record=>!record.scoped).map(record=>record.id);
        if(wholeClaims.length&&!wholeWhy){
            const parents=await this.wholeRecordParents(actor.session,wholeClaims,input.request_id);
            if(parents.size)throw new Error(wholeRecordRefusal(parents).replace('Nothing was sent.','Nothing was changed.'));
        }
        const current=this.row(input.request_id);
        const payload=JSON.parse(current.payload_json??'{}') as Record<string,unknown>;
        const history=Array.isArray(payload.requirementsHistory)?payload.requirementsHistory as {actionId?:string}[]:[];
        if(history.some(entry=>entry.actionId===input.action_id))return {request_id:current.request_id,requirements:payload.requirements??[],items:payload.requirementItems??[],none:payload.requirementsNone??null,duplicate:true};
        history.push({actionId:input.action_id,at:new Date(this.now()).toISOString(),by:`concierge:${actor.session}`,
            before:{requirements:payload.requirements??[],items:payload.requirementItems??[],none:payload.requirementsNone??null},after:{requirements:ids,items,none:declaresNone?why:null}});
        if(ids.length)payload.requirements=ids;else delete payload.requirements;
        if(items.length)payload.requirementItems=items;else delete payload.requirementItems;
        if(wholeWhy)payload.wholeRecordWhy=wholeWhy;else delete payload.wholeRecordWhy;
        if(declaresNone)payload.requirementsNone=why;else delete payload.requirementsNone;
        payload.requirementsHistory=history;
        db.query('UPDATE session_communication_requests SET payload_json=? WHERE request_id=? AND outcome IS NULL').run(JSON.stringify(payload),current.request_id);
        return {request_id:current.request_id,requirements:ids,items,none:declaresNone?why:null,duplicate:false};
    }
    cancel(input:{source:CommunicationSource;request_id:string;action_id:string;reason?:string}) {
        const actor=this.fenced(this.actor(input.source));
        action(input.action_id);
        if(input.reason==='provider-change'){
            const target=(db.query('SELECT target_session_id FROM session_communication_requests WHERE request_id=?').get(input.request_id) as {target_session_id:number}|null)?.target_session_id;
            const address=target?sessionAddress(getSessionById(target)!):this.dependencies.peers?.inspect(input.request_id)?.target_address??'<predecessor-address>';
            throw new Error(`Provider changes keep this request intact. Run sessions handoff '${address}' --provider <alias> --reason "<why>" --source-input <this input> --source-run <this run> --action-id <A> instead.`);
        }
        if (this.dependencies.peers && !this.local(input.request_id) && this.dependencies.peers.owns(input.request_id))
            return this.dependencies.peers.cancel(this.peerActor(actor), input.request_id, input.action_id,input.reason);
        const row=this.row(input.request_id);
        if(!holdsRequesterPlace(actor.session,row.source_session_id))
            throw new Error('Only the requesting session, its accepted handoff successor or (for an earlier Inbox router’s request) the current Inbox router can cancel this request.');
        let stoppedQueuedTarget=false;
        db.transaction(()=>{
            if(actor.inputId) {
                const retained=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,kind:'cancel',origin:'agent',
                    payload:{requestId:row.request_id,sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),
                        ...(input.reason?{reason:input.reason}:{})},sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),requestId:row.request_id});
                if(retained.duplicate)return;
                db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({state:'completed'}),retained.input.id);
            }
            if(!row.outcome)this.settle(row,'canceled',row.source_session_id===actor.session?'The requesting session canceled this request. The worker is told to stop.'
                :`${sessionLabel(actor.session)}, which now holds the requester's place, canceled this request. The worker is told to stop.`);
            withdrawCanceledChatGptAttempt(row.request_id,this.now());
            // A paused or usage-held worker can already have a queued turn. Withdrawing its
            // request revokes that turn before a later account reset or Continue can claim it.
            if(this.row(row.request_id).outcome==='canceled'&&row.target_input_id)
                stoppedQueuedTarget=cancelQueuedWithdrawnRequest(row.target_input_id);
            // A schedule whose first firing already answered still ends when its request is cancelled.
            else if(row.target_input_id)endRepeatingScheduleForInput(row.target_input_id);
            if(stoppedQueuedTarget)withdrawUnstartedServiceInput(`canceled:${row.request_id}`,'The request was withdrawn before its worker began.');
        })();
        // A worker already holding it is told to stop (the FIPA cancel reaches the participant).
        if(!stoppedQueuedTarget&&!row.outcome&&row.target_input_id&&this.row(row.request_id).outcome==='canceled')
            tellWorkerCanceled(this.dependencies.owner!,{requestId:row.request_id,workerSessionId:row.target_session_id,targetInputId:row.target_input_id,requester:sessionLabel(row.source_session_id)});
        return this.receipt(this.row(row.request_id));
    }
    /**
     * The Inbox sent a request's remaining work to a newer attempt while this one was still
     * waiting to run (its worker held for allowance or sign-in). Withdrawing it keeps the old
     * worker from doing the same work when its hold lifts: on 2026-11-12 a Codex account switch
     * released 37 turns held up to a week, and their agents woke onto work the router was already
     * reassigning. A queued, never-started turn is revoked; a worker that already holds the
     * request is told it was cancelled. The router's own `sessions cancel` takes the same path.
     */
    withdrawSupersededAttempt(requestId:string,replacedBy:string):boolean {
        const row=db.query('SELECT * FROM session_communication_requests WHERE request_id=?').get(requestId) as RequestRow|null;
        if(!row||row.outcome)return false;
        let stoppedQueuedTarget=false;
        db.transaction(()=>{
            this.settle(row,'canceled',`Its work was sent to a newer attempt (${replacedBy}) while this one was still waiting to run.`);
            if(this.row(requestId).outcome==='canceled'&&row.target_input_id)
                stoppedQueuedTarget=cancelQueuedWithdrawnRequest(row.target_input_id);
            if(stoppedQueuedTarget)withdrawUnstartedServiceInput(`canceled:${requestId}`,'The request was withdrawn before its worker began.');
        })();
        if(this.row(requestId).outcome!=='canceled')return false;
        if(!stoppedQueuedTarget&&row.target_input_id)
            tellWorkerCanceled(this.dependencies.owner!,{requestId,workerSessionId:row.target_session_id,targetInputId:row.target_input_id,requester:'the Inbox, which gave its work to a newer attempt'});
        log('info','session_request_superseded_withdrawn',{request_id:requestId,replaced_by:replacedBy,queued_turn_revoked:stoppedQueuedTarget});
        return true;
    }
    private receipt(row: RequestRow, withTarget = true) {
        assertCommunicationContent(row.request_id);
        const recheck = this.healthyRechecks.get(row.request_id);
        const due = !row.outcome && row.overdue_at_ms === null && recheck?.storedDue === row.due_at_ms && recheck.nextCheck > this.now()
            ? recheck.nextCheck : row.due_at_ms;
        const binding = this.binding(row);
        const execution = binding?.turn_id ? db.query('SELECT status,provider_turn_id,provider_input_acknowledged_at FROM turns WHERE id=?').get(binding.turn_id) as any : null;
        const steering = binding?.input_kind === 'steering' ? binding.steering_id
            ? db.query('SELECT status,provider_sent_at FROM turn_steering_messages WHERE id=?').get(binding.steering_id) as any
            : db.query('SELECT status,provider_sent_at FROM turn_steering_messages WHERE turn_id=? AND slack_user_msg_ts=?').get(binding.turn_id, binding.message_ts) as any : null;
        const legacyPending = !row.outcome && (!row.source_input_id || !row.target_input_id);
        // Why it is not running yet and when it goes again, read live: a ChatGPT Pro limit read as
        // plain "admitted, queued" here while only the owner journal named the reset (2026-11-17).
        // Only the single-request reads carry it; the Inbox's receipts list stays as cheap as before.
        const targetInput = withTarget && row.target_input_id ? getAcceptedSessionInput(row.target_input_id) : null;
        const hold = targetInput && !row.outcome ? inputWaitDetail(targetInput) : null;
        const standing = withTarget && !row.outcome ? requestStanding(db, row.request_id, this.now()) : null;
        return { request_id: row.request_id, status: legacyPending ? 'uncertain' : row.status,
            ...(withTarget && !row.outcome ? { hold, standing } : {}),
            ...(legacyPending ? {error:'Legacy delivery requires owner reconciliation; no request or return has been replayed.'} : {}), outcome: row.outcome, source_session_id: `concierge:${row.source_session_id}`,
            target_address:sessionAddress(getSessionById(row.target_session_id)!),
            ...(withTarget ? { target: this.dependencies.owner?.view(getSessionById(row.target_session_id)!) } : {}),
            target_session_id: `concierge:${row.target_session_id}`, target_input_id:row.target_input_id,
            ...(withTarget?{account:requestLaunchAccount(targetInput)}:{}),
            operation_id:(db.query("SELECT id FROM session_inputs WHERE request_id=? AND kind='request' ORDER BY rowid LIMIT 1").get(row.request_id) as {id:string}|null)?.id??null,
            routed_request_id: row.routed_request_id, target_turn_id: row.target_turn_id,
            due_at_ms: due, overdue_at_ms: row.overdue_at_ms, result: row.result_json ? JSON.parse(row.result_json) : null,
            execution: execution ? { turn_id: binding.turn_id, input_kind: binding.input_kind, input_status: steering?.status ?? execution.status, acknowledged_at: steering?.provider_sent_at ?? (binding.input_kind==='turn'?execution.provider_input_acknowledged_at:null) ?? null, provider_turn_id: execution.provider_turn_id } : null,
            ...(withTarget?{replyRefusals:replyRefusals(row.target_session_id,row.request_id)}:{}),
            events: (db.query('SELECT * FROM session_communication_events WHERE request_id=? ORDER BY rowid').all(row.request_id) as EventRow[])
                .map(event => ({ event_id: event.event_id, kind: event.kind, status: event.status, error: event.error, payload: JSON.parse(event.payload_json), routed_request_id: event.routed_request_id })) };
    }
    saved(input:{source:CommunicationSource;verb:'list'|'start'|'cancel'|'daily';turn_id?:number;action_id?:string;cursor?:string;time?:string;timeZone?:string}) {
        const actor=this.actor(input.source);
        if(input.verb==='list')return this.dependencies.owner.savedWorkList(input.cursor??null);
        if(input.verb!=='start'&&input.verb!=='cancel'&&input.verb!=='daily')throw new Error('Choose a saved work action.');
        if(!input.action_id||!Number.isSafeInteger(input.turn_id)||input.turn_id!<1)throw new Error('Name a stable action and exact saved turn.');
        action(input.action_id);
        return this.dependencies.owner.savedWorkControl(input.turn_id!,input.verb==='start'?'start':input.verb==='daily'?'daily':'drop',
            {clientActionId:input.action_id,cancelingSessionId:actor.session,time:input.time,timeZone:input.timeZone,
                cancelingInputId:actor.inputId,cancelingRunId:nativeRunId(actor.turn)});
    }
    /**
     * An agent on a crowded machine sets its own later start (docs/plans/2026-11-12-mac-held-work-pacing.md).
     * The continuation is a scheduled turn of the same session; refusals live in snooze.ts.
     */
    snooze(input:{source:CommunicationSource;action_id:string;until_ms:number;reason:string}) {
        const actor=this.actor(input.source);
        action(input.action_id);
        const nowMs=Date.now(),reason=String(input.reason??'');
        checkSnooze(db,{turnId:actor.turn,untilMs:input.until_ms,reason,nowMs},crowdingConfig());
        return db.transaction(()=>{
            const retained=retainSessionInput({id:`snooze:${actor.session}:${input.action_id}`,sessionId:actor.session,scope:`snooze:${actor.session}`,
                actionId:input.action_id,kind:'input',origin:'service',payload:{text:continuationText(reason,input.until_ms),delivery:'queue'},
                sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn)}).input;
            const queued=enqueueSessionInput(retained.id);
            if(queued.turn_id===null)throw new Error('The snooze could not be queued.');
            if(!savedTurn(queued.turn_id))saveQueuedTurn(queued.turn_id,'scheduled',input.until_ms,undefined,undefined,undefined,'snooze');
            recordSnooze(db,{continuationTurnId:queued.turn_id,sessionId:actor.session,untilMs:input.until_ms,reason});
            return {status:'snoozed',turn_id:queued.turn_id,until:new Date(input.until_ms).toISOString(),reason:reason.trim(),
                message:'Snoozed. End your turn now; you wake then with your open requests still open.'};
        })();
    }
    /**
     * A time-limited rehearsal of a Claude sign-in outage on real code paths, for the repair role's
     * session and the named sessions only (signin-hold.ts). It reads and writes no credential.
     */
    signInDrill(input:{source:CommunicationSource;action_id:string;verb:'start'|'end';minutes?:number;addresses?:string[]}) {
        const actor=this.actor(input.source);
        action(input.action_id);
        if(input.verb==='end'){
            const ended=endSignInDrills('requested',this.now());
            return {status:ended.length?'ended':'no_drill_running',drills:ended,
                message:ended.length?'The drill is over; its held work starts again, and the hold counts as restored after the first real Claude turn that follows.':'No sign-in drill is running.'};
        }
        if(input.verb!=='start')throw new Error('A drill is started or ended.');
        const sessionIds=(input.addresses??[]).map(address=>resolveSessionAddress(address).id);
        const drill=startSignInDrill({actionKey:`${actor.session}:${input.action_id}`,sessionIds,minutes:Number(input.minutes),nowMs:this.now()});
        this.wake();
        return {status:'drill_running',drill:drill.id,until:new Date(drill.until_ms).toISOString(),sessions:sessionIds.map(id=>`concierge:${id}`),
            message:'Claude work of the repair role and the named sessions is now refused as signed out. It ends by itself; end it early with sessions drill end. The repair role, once moved to another provider, stays there.'};
    }
    control(input:{source:CommunicationSource;action_id:string;address:string;verb:'pause'|'continue'|'archive'|'restore'}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const authority=this.authority(this.fenced(this.actor(input.source))),actor=authority.actor;
        action(input.action_id);
        if(authority.scope!=='work'||!actor.inputId)throw new Error('Session control needs an exact live native work request.');
        if(!['pause','continue','archive','restore'].includes(input.verb))throw new Error('Session control takes pause, continue, archive or restore.');
        if(typeof input.address!=='string'||!input.address.startsWith('session:'))
            throw new Error('Use an exact discovered local session address; peer session control must run on its own machine.');
        const target=resolveSessionAddress(input.address),meta=sessionMetadata(target);
        if((meta.origin??'native')!=='native'||meta.canvasObservation)
            throw new Error('Session control requires a native session.');
        if(supersededBy(target.id)||withdrawnSuccessor(target.id))throw new Error('That session no longer holds its work.');
        return this.dependencies.owner.action(`concierge:${target.id}`,{clientActionId:input.action_id,action:{kind:input.verb}},
            {sessionId:actor.session,inputId:actor.inputId,runId:nativeRunId(actor.turn),targetAddress:input.address,
                ...(authority.authorityInputId?{authorityInputId:authority.authorityInputId}:{})});
    }
    async pause(input:{source:CommunicationSource;verb:'status'|'all'|'resume';action_id?:string;session_ids?:string[]}) {
        this.actor(input.source);
        if(input.verb==='status')return this.dependencies.owner.globalPauseStatus();
        if(!input.action_id)throw new Error('Pause or resume needs a stable action ID.');
        action(input.action_id);
        return this.dependencies.owner.globalPauseControl(input.verb==='all',
            {clientActionId:input.action_id,...(input.session_ids?{sessionIds:input.session_ids}:{})});
    }
    /**
     * The Commons board (docs/plans/2026-10-08-commons-board.md): a shared place where sessions discuss
     * in the open. Its source of truth is plain files; the author is this live run's session, and a
     * mention wakes the mentioned session once with a notice. status and sweep are supervisor checks
     * served on this machine's owner socket and need no session.
     */
    async board(input:BoardInput&{source?:CommunicationSource}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const supervisor=input.verb==='status'||input.verb==='sweep';
        let actor:BoardActor|null=null;
        if(input.source||!supervisor) {
            if(!input.source?.input_id)throw new Error('Board commands come from an admitted native run: use --source-input and --source-run.');
            const resolved=this.actor(input.source);
            actor={session:resolved.session,inputId:resolved.inputId!,runId:nativeRunId(resolved.turn)};
            if(this.dependencies.peers?.self==='mac') {
                const source=actor;
                actor={...source,labProxy:(method,path,body)=>this.dependencies.peers!.client('cloud').request('POST','/sessions/v1/peers/lab',
                    {method,path,inputId:source.inputId,runId:source.runId,...(body===undefined?{}:{body})})};
            }
        }
        if(input.responseTargets!==undefined){
            if(input.verb!=='post'||!input.thread||!actor)throw new Error('Selected Lab responses require an attributed post in a comparison conversation.');
            const binding=this.dependencies.owner.labConversations.view(input.thread.replace(/^lab:/,''));
            if(input.responseTargets.some(sessionId=>!binding.participants.some(member=>member.sessionId===sessionId)))throw new Error('Choose only exact sessions bound to this Lab conversation.');
        }
        const result=await boardCommand(input,actor,{
            admit:admission=>this.dependencies.owner.admit(admission),
            askPeer:({address,actionId,text,sourceInputId,sourceRunId})=>this.ask({source:{input_id:sourceInputId,run_id:sourceRunId},action_id:actionId,address,text,requestedEffect:'informational'}),
        });
        if(input.responseTargets?.length&&actor&&'id' in result){
            const thread=input.thread!.replace(/^lab:/,'');
            this.dependencies.owner.labConversations.respond(thread,{clientActionId:`lab-post:${actor.inputId}:${input.action_id}`,entryId:result.id,targets:input.responseTargets},
                {inputId:actor.inputId!,runId:actor.runId!,sessionId:actor.session});
        }
        return result;
    }
    mutationAdmission(input:{source:CommunicationSource}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        if(!input.source?.input_id||!input.source?.run_id)
            throw new Error('Mutation admission requires an exact native source input and run.');
        const actor=this.fenced(this.actor(input.source));
        return {admitted:true as const,sessionId:`concierge:${actor.session}`,inputId:actor.inputId!,
            runId:nativeRunId(actor.turn),origin:actor.user};
    }
    /**
     * Metadata-only explanation of why a bound test-session read refused for changed authorship.
     * Disclosure needs a current admitted, fenced run of the session that created the target; the
     * historical creation pair alone never qualifies, and a different session (even one repairing
     * on its behalf) is refused. The owner checks the creation lineage and reads no content.
     */
    agentTestScopeDiagnostic(input:{source:CommunicationSource;create_input_id?:string;address?:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        if(!input.source?.input_id||!input.source?.run_id||!input.create_input_id||!input.address)
            throw new Error('The diagnostic needs the caller source, the exact creation request and the target address.');
        const actor=this.fenced(this.actor(input.source));
        return this.dependencies.owner.diagnoseAgentTestScope(actor.session,input.create_input_id,input.address);
    }
    async obligations(input:{source:CommunicationSource;address?:string}) {
        const actor=this.actor(input.source);
        if(!actor.inputId)throw new Error('Obligations require an exact native source input and run.');
        const target=input.address?this.address(input.address).session:actor.session;
        return handoffObligations(actor.session,target,{inputId:actor.inputId,runId:nativeRunId(actor.turn)});
    }
    async handoff(input:{source:CommunicationSource;verb:'propose'|'accept'|'withdraw';address?:string;provider?:string;model?:string;effort?:string;
      reason?:string;session_name?:string;action_id?:string;handoff_id?:string;digest?:string;request_id?:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actor=this.actor(input.source);
        if(!actor.inputId)throw new Error('Handoff requires an exact native source input and run.');
        if(input.verb==='propose'){
            this.fenced(actor);
            if(!input.address||!input.provider||!input.reason||!input.action_id)throw new Error('Handoff needs predecessor address, provider, reason and stable action ID.');
            action(input.action_id);
            const remote=this.dependencies.peers?.splitAddress(input.address);
            if(remote){
                if(!input.request_id)throw new Error('A peer handoff needs --request with the exact open peer request ID.');
                return this.peers().forwardHandoff(this.peerActor(actor),{...remote,requestId:input.request_id,provider:input.provider,
                    model:input.model,effort:input.effort,reason:input.reason,sessionName:input.session_name,actionId:input.action_id},
                    ()=>{this.fenced(this.actor(input.source));});
            }
            if(input.request_id!==undefined)throw new Error('An exact peer request is only used with a discovered peer handoff address.');
            const proposed=await proposeHandoff({actorSession:actor.session,inputId:actor.inputId,runId:nativeRunId(actor.turn),
                predecessorId:this.address(input.address).session,provider:input.provider,model:input.model,effort:input.effort,
                reason:input.reason,sessionName:input.session_name,actionId:input.action_id});
            this.wake();return proposed;
        }
        if(input.request_id!==undefined)throw new Error('Peer requester authority is for proposals only.');
        if(!input.handoff_id)throw new Error('Name the exact handoff ID.');
        if(input.verb==='accept'){
            if(!input.digest)throw new Error('Acknowledge the exact inventory digest.');
            const accepted=await acceptHandoff({actorSession:actor.session,inputId:actor.inputId,runId:nativeRunId(actor.turn),
                handoffId:input.handoff_id,digest:input.digest},{
                validateLocal:()=>{
                    if(this.stopped)throw new Error('Session communication stopped accepting handoffs.');
                    this.fenced(this.actor(input.source));
                    const successor=getSessionById(actor.session)!;
                    if(successor.status==='archived'||sessionMetadata(successor).suspended)
                        throw new Error('The handoff successor is paused or archived.');
                },
                verifyOpen:proposal=>this.peers().requireOpenHandoffRequest(proposal),
            });
            if(accepted.accepted&&!('duplicate' in accepted)){this.dependencies.owner.notifySupersededSession(accepted.predecessor,accepted.successor,input.handoff_id);this.wake();}
            return accepted;
        }
        if(input.verb==='withdraw')return withdrawHandoff({actorSession:actor.session,handoffId:input.handoff_id});
        throw new Error('Choose handoff propose, accept or withdraw.');
    }
    /**
     * Wake this session once, when a file or directory changes, when a command finishes, or at a
     * deadline (docs/architecture/WATCHES.md). Local to this machine and to the session whose live run
     * asks: this route is served on the owner socket only, never to a peer, and a watch is never forwarded.
     */
    /** A link opened in a browser on a machine, with no session: the order waits in the ledger while that machine sleeps. */
    async openLink(input:{source:CommunicationSource;action_id:string;url:string;on?:string;browser?:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        if(!input.source?.input_id)throw new Error('Open a link from an admitted native run: use --source-input and --source-run.');
        const links=this.dependencies.owner?.peerLinks;
        if(!links)throw new Error('Opening links on another machine is not available on this instance.');
        const actor=this.fenced(this.actor(input.source));
        const source=getAcceptedSessionInput(actor.inputId!);
        if(!source||!humanAuthored(source))throw new Error('Opening a link in Tejas’s own browser requires his current direct request. Agent work and verification use a server browser.');
        action(input.action_id);
        return links.open({source:{session:actor.session,input:actor.inputId!,run:nativeRunId(actor.turn)},actionId:input.action_id,url:input.url,
            ...(input.on===undefined?{}:{peer:input.on}),...(input.browser===undefined?{}:{browser:input.browser})});
    }
    async watch(input:{source:CommunicationSource;verb:'file'|'command'|'list'|'cancel'|'inspect-pair'|'reconcile-pair';action_id?:string;until?:string;renew?:boolean;requiredCommit?:string;path?:string;argv?:string[];cwd?:string;watch_id?:string;runner?:string;old_watch_id?:string;new_watch_id?:string;inspection?:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        if(!input.source?.input_id)throw new Error('A watch is registered from an admitted native run: use --source-input and --source-run.');
        const actor=this.actor(input.source),origin={originInputId:actor.inputId!,originRunId:nativeRunId(actor.turn)};
        if(input.verb==='list')return {watches:listWatches(actor.session)};
        if(input.verb==='inspect-pair'||input.verb==='reconcile-pair'){
            const source={sessionId:actor.session,inputId:actor.inputId!,runId:origin.originRunId};
            const pair={oldWatchId:input.old_watch_id!,newWatchId:input.new_watch_id!};
            if(input.verb==='inspect-pair')return inspectWatchPair(db,source,pair);
            this.fenced(actor);action(input.action_id!);
            return reconcileWatchPair(db,source,pair,input.action_id!,input.inspection!);
        }
        this.fenced(actor);
        if(!input.action_id)throw new Error('A watch command needs a stable --action-id.');
        action(input.action_id);
        if(input.verb==='cancel'){
            if(!input.watch_id)throw new Error('Name the watch to cancel.');
            return {watch:cancelWatch(actor.session,input.watch_id)};
        }
        if(typeof input.until!=='string'||!input.until.trim())throw new Error('--until is required.');
        if(input.verb==='file'){
            if(typeof input.path!=='string')throw new Error('Name the file or directory to watch.');
            if(input.renew&&(!this.dependencies.owner||!await this.dependencies.owner.hasRegisteredProject(getSessionById(actor.session)!)))
                throw new Error(STANDING_WORK_REFUSAL);
            return registerWatch({kind:'file',sessionId:actor.session,...origin,actionId:input.action_id,until:input.until,path:input.path,renew:input.renew,requiredCommit:input.requiredCommit,runner:input.runner??null});
        }
        if(input.requiredCommit!==undefined)throw new Error('--required-commit is only for a file watch.');
        if(!Array.isArray(input.argv)||typeof input.cwd!=='string')throw new Error('A command watch needs --cwd and the command after --.');
        return registerWatch({kind:'command',sessionId:actor.session,...origin,actionId:input.action_id,until:input.until,argv:input.argv,cwd:input.cwd,runner:input.runner??null});
    }
    async ask(input: {
        responseMode?:'context';
        source: CommunicationSource;
        action_id: string;
        address?: string;
        role?: string;
        provider?: string;
        /** Pin the first launch to a named account, after the owner validates provider and availability. */
        account?:string;
        purpose?:'research'|'design-critique'|'design-review';
        providerReason?:string;
        implementation?: boolean;
        smallTask?: boolean;
        codexNativeTestFaultDeadlineMs?:number;
        hisChat?: boolean;
        /** Run the new Codex session's turns outside Concierge (outside-codex.ts); otherwise an ordinary request. */
        outside?: boolean;
        /** Run the new session's Claude turns on a runner machine (docs/architecture/RUNNERS.md). */
        onRunner?: boolean;
        effort?: string;
        escalationReason?: string;
        project?: string;
        title?: string;
        text: string;
        /** Requirement records (thnkr.ing) this work must satisfy; its Inbox thread's records ride along automatically. */
        requirements?:string[];
        /** Why a work request in a record thread delivers none of its records (`--requirements none`). */
        requirements_why?:string;
        /** Why this request takes over a whole record that its sender's own open work already claims whole. */
        whole_record_why?:string;
        /** Exact work task that needs this ChatGPT answer when this run holds several tasks. */
        for_task?:string;
        /** Exact open work request this session holds, whose human this ask delegates under. */
        under_request?:string;
        /** The original source pair of a frozen ask whose run has ended; `source` is the live run resuming it. */
        resume_source?: {input_id?: string; run_id?: string};
        /** Exact original obligation for a missing-context follow-up, never an ambiguous-send retry. */
        recovery_of?:string;
        /** Original request whose attachment was definitively rejected before Send. */
        correction_of?:string;
        after?: string[];
        pace?: string[];
        attachments?:string[];
        files?:{name:string;contentType:string;base64:string}[];
        captureId?:string;
        evidence?:unknown[];
        requestedEffect?:'informational'|'work';
        /** One line saying what is asked, shown first to the worker and on the Lab page. */
        summary?:string;
        /** How the answer comes back: 'summary' wakes the asker with the answer's one-line summary only; the body is read with sessions get. */
        answer_view?:'summary'|'full';
        return_to_requester?:boolean;
        peer?:string;
        /** What only the peer machine can do for this work; required to create a session there. */
        machine_need?:string;
        /** Exact site and observed reason the always-on server browser could not finish. */
        server_attempt?:{url?:string;failure?:string};
        resurrect?:boolean;
        /** The message in the sender's Inbox that this request works for; required from the Inbox. */
        thread?:string;
        /** Route this exact accepted Inbox message into the addressed session. */
        routeMessageId?:string;
        transcriptCorrections?:unknown;
        /** A session a new one should consult for context; its address is put in the first input. */
        consult?:string;
        saved?:{kind:'scheduled'|'banked';atMs?:number;expiresAtMs?:number;repeatEveryMs?:number;daily?:{time:string;timeZone:string};quietOnly?:boolean};
        /** Why work this agent found on its own is certainly his (agent-proposals.ts). */
        certain?:string;
    }) {
        if (this.stopped)
            throw new Error('Session communication is not accepting requests.');
        if (input.resume_source && (input.peer !== undefined || input.saved || input.correction_of || input.recovery_of || input.routeMessageId))
            throw new Error('Resuming a frozen ask covers ordinary local asks only.');
        const live = this.fenced(this.actor(input.source));
        // Authority and liveness always come from the live run; a resumed ask borrows only the
        // original source identity, so an informational run cannot revive an old input's work grant.
        const sender = this.authority(live, input.under_request);
        if(input.under_request!==undefined&&input.requestedEffect==='informational')throw new Error('--under-request delegates work; drop --requested-effect informational.');
        const actor = input.resume_source ? this.resumedActor(live, input.resume_source) : sender.actor;
        action(input.action_id);
        if(input.responseMode!==undefined&&input.responseMode!=='context')throw new Error('Unknown response mode.');
        if(input.responseMode==='context') {
            if(input.transcriptCorrections!==undefined)throw new Error('Transcript corrections belong to an Inbox work request.');
            if(input.provider||input.role||input.saved||input.after?.length||input.pace?.length||input.return_to_requester
                ||(!input.address&&!input.peer))
                throw new Error('Saved context names an existing session without a work request or return destination.');
            const owner=this.dependencies.owner!;
            const retained=input.routeMessageId!==undefined||input.captureId!==undefined;
            if(retained&&(input.text!==undefined&&input.text!==''||input.files?.length||input.attachments?.length))
                throw new Error('Exact retained context accepts no replacement text or files.');
            const retainedSource=retained?owner.retainedContextSource({...(input.routeMessageId?{messageId:input.routeMessageId}:{}),...(input.captureId?{captureId:input.captureId}:{})}):null;
            if(!retainedSource)text(input.text);
            const attachments=retainedSource?[]:[...(input.attachments??[]),...(input.files??[]).map((file,index)=>owner.upload({...file,
                clientActionId:`context-file:${hash(actor.inputId+':'+input.action_id)}:${index}`,
                agentSource:{inputId:actor.inputId,runId:nativeRunId(actor.turn)}}).attachment.id)];
            const original:Record<string,any>=retainedSource?.payload??{text:input.text,...(attachments.length?{attachments}:{})};
            owner.attachments(original.attachments);
            const source=retainedSource?.source;
            const contributor={sessionId:`concierge:${actor.session}`,inputId:actor.inputId,runId:nativeRunId(actor.turn),actionId:input.action_id,
                author:{kind:'agent',session:sessionAuthor(`concierge:${actor.session}`),inputId:actor.inputId,runId:nativeRunId(actor.turn)}};
            const attribution=source?{contributedFrom:source,contributedBy:contributor,
                routedFrom:{sessionId:source.sessionId,messageId:source.inputId??source.messageId,originalText:original.text??'',
                    originalCreatedAt:source.createdAt,authorKind:source.author.kind,author:source.author}}
                :{contributedBy:contributor};
            const split=input.address?this.peersOrNull()?.splitAddress(input.address):null;
            if(input.peer||split){
                const peer=input.peer??split!.peer,address=input.address?split?.address??input.address:undefined;
                if(!address)throw new Error('Saved context needs one exact session address on the selected peer.');
                const attachmentIds=Array.isArray(original.attachments)?original.attachments as string[]:[];
                const files=attachmentIds.map(id=>{const {id:_id,...file}=owner.attachment(id);return file;});
                const contextPayload={...original,attachments:[],attachmentSourceIds:attachmentIds,...attribution};
                return this.peers().ask(this.peerActor(actor),{peer,action_id:input.action_id,address,text:String(original.text??''),responseMode:'context',
                    contextPayload,contextOperationPayload:{...original,responseMode:'context',...attribution,
                      targetAddress:`${peer}/${address}`,contextOperationOnly:true},files});
            }
            if(!input.address)throw new Error('Saved context names an exact existing session.');
            const target=this.address(input.address);
            const saved=db.transaction(()=>{
                const retained=retainSessionInput({sessionId:target.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
                    kind:'input',origin:'agent',sourceInputId:actor.inputId!,sourceRunId:nativeRunId(actor.turn),
                    payload:{...original,responseMode:'context',...attribution,targetAddress:input.address}});
                if(!retained.duplicate)owner.recordContextMessage(retained.input);
                return retained.input;
            })();
            return {operation:owner.receipt(saved)};
        }
        if(input.purpose!==undefined){
            const thinking=chatgptProjectThinking(input.effort)??input.effort;
            if(!['research','design-critique','design-review'].includes(input.purpose)||input.address||input.role||input.implementation||input.saved||input.outside||input.resurrect)
                throw new Error('A declared research or design-review purpose starts a new ordinary session.');
            if(!input.provider||input.provider==='auto'){
                const humanEffort=thinking&&thinking!=='pro'&&humanChoseChatGptEffort(actor.inputId,thinking);
                if(thinking&&thinking!=='pro'&&!humanEffort)
                    throw new Error('Declared research and design review use ChatGPT Pro unless Tejas explicitly chose another ChatGPT thinking level.');
                input={...input,provider:'chatgpt',effort:input.effort??'pro',
                    ...(humanEffort?{providerReason:'explicit human ChatGPT thinking level choice'}:{})};
            }
            else if(input.provider==='chatgpt'){
                if(thinking&&thinking!=='pro'&&!humanChoseChatGptEffort(actor.inputId,thinking))
                    throw new Error('Declared research and design review use ChatGPT Pro unless Tejas explicitly chose another ChatGPT thinking level.');
                input={...input,effort:input.effort??'pro',
                    ...(thinking&&thinking!=='pro'?{providerReason:'explicit human ChatGPT thinking level choice'}:{})};
            }else if(typeof input.providerReason!=='string'||!input.providerReason.trim()){
                const selector=parseProviderSelector(input.provider);
                const selected=selector?resolveProviderSelector(selector):null;
                if(selected&&(humanChoseProvider(actor.inputId,selected.provider)||humanChoseThinkingModel(actor.inputId,selected.model)))
                    input={...input,providerReason:'explicit human provider or model choice'};
                else throw new Error('Research and design review default to ChatGPT Pro; another provider needs a stated reason.');
            }
        }else if(input.providerReason!==undefined)throw new Error('A provider reason needs a declared research or design-review purpose.');
        if(input.saved?.quietOnly!==undefined&&(input.saved.kind!=='banked'||input.saved.quietOnly!==true))
            throw new Error('Quiet-only is an explicit banked-work choice.');
        const requestedRole=input.role;
        const requestedTitle=input.title;
        let standingRole:import('./standing-agents').StandingAgentRole|undefined;
        let standingLocation:{name:string;path:string;cwd:string;runner:string|null}|undefined;
        if(input.role!==undefined) {
            const agent=standingAgent(input.role);
            if(!agent)throw new Error(`Unknown standing agent role ${input.role}; use sessions agents.`);
            if(input.address||input.provider||input.project||input.peer||input.outside||input.resurrect||input.saved?.kind==='banked'||input.consult)
                throw new Error('--role chooses the standing agent session and project; do not combine it with an address, provider, project, peer or banked work.');
            standingLocation=await this.dependencies.owner.prepareProjectLocation(agent.project);
            const session=standingAgentSession(this.dependencies.owner.defaultCwd,agent.role);
            if(!session)standingRole=agent.role;
            input=session?{...input,role:undefined,address:sessionAddress(session)}
                :{...input,role:undefined,provider:'auto',project:standingLocation.cwd,title:input.title??agent.description};
        }
        if(input.implementation){
            const sourceSession=getSessionById(actor.session)!;
            if(sender.scope!=='work'||!actor.inputId||!input.project||!input.title||!input.summary||!input.text.trim()
                ||input.peer||input.address||input.role||input.saved||input.outside||input.onRunner||input.thread||input.routeMessageId
                ||input.consult||input.escalationReason)
                throw new Error('Implementation handoff needs a fixed task, local project and live work authority.');
            if(sourceSession.provider_id!=='claude-code'&&sourceSession.provider_id!=='codex')
                throw new Error('Implementation handoff starts from a Claude or Codex design session.');
            input={...input,provider:implementationAlias(sourceSession.provider_id,input.provider),
                requestedEffect:'work',return_to_requester:true};
        }
        if(input.account!==undefined){
            if(typeof input.account!=='string'||!input.account.trim())throw new Error('--account needs an exact account name.');
            if(!input.provider||input.provider==='auto'||input.provider==='chatgpt'||input.provider==='gemini-web'
                ||input.address||requestedRole||input.saved||input.outside||input.resurrect||input.purpose)
                throw new Error('--account selects a named account for a new Claude or Codex session.');
        }
        let routedFrom:{sessionId:string;messageId:string;topicId:string;root:string;title:string;originalText:string;originalCreatedAt:string;authorKind:'human'|'agent'|'service'|'unknown';author:import('./provider-history').MessageAuthor}|null=null;
        if(input.routeMessageId!==undefined){
            if(input.provider||!input.address||input.saved||input.after?.length||input.consult||input.thread||input.return_to_requester)
                throw new Error('Routing one message to a session needs one exact existing address, without a second thread or request destination.');
            // Any agent may route any accepted Inbox message [decision: agents-are-never-handcuffed].
            const source=getAcceptedSessionInput(input.routeMessageId);
            if(!source||!sessionMetadata(getSessionById(source.session_id)!).inbox)
                throw new Error('The routed message must be an accepted input in the Inbox.');
            const body=JSON.parse(source.payload_json);
            const root=inboxThreadRoot(source.session_id,source.id);
            const topicId=root?topicOfRoot(root):null;
            if(!root||!topicId)throw new Error('The source message must already belong to an Inbox thread.');
            const originalText=typeof body.text==='string'?body.text:'';
            const attachments=Array.isArray(body.attachments)?body.attachments.filter((id:unknown):id is string=>typeof id==='string'):[];
            if(!originalText.trim()&&!attachments.length)throw new Error('The routed message has no words or attachments.');
            const title=(db.query('SELECT title FROM inbox_topics WHERE topic_id=?').get(topicId) as {title:string}|null)?.title??topicId;
            const author=acceptedInputAuthor(source).author;
            routedFrom={sessionId:`concierge:${source.session_id}`,messageId:source.id,topicId,root,title,originalText,
                originalCreatedAt:source.created_at.replace(' ','T')+'Z',authorKind:author.kind,author};
            input={...input,text:originalText.trim()?originalText:'Attachment message from the Inbox.',attachments};
        }
        text(input.text);
        // A session that handed its work to a successor is reached through that successor; the
        // handed-off session itself is frozen. Asking it used to fail with "not currently
        // messageable", which agents read as "this agent cannot answer" (2026-11-04).
        let forwardedFrom:string|null=null;
        if(input.address&&!input.resurrect&&input.peer===undefined&&!this.dependencies.peers?.splitAddress(input.address)) {
            for(let hop=0;hop<8;hop++) {
                const resolved=this.address(input.address!);
                const next=this.messageable(resolved)?null:supersededAddress(resolved.session);
                if(!next)break;
                forwardedFrom??=input.address!;
                input={...input,address:next};
            }
        }
        const writing=isWritingSession(getSessionById(actor.session)!);
        if(input.requestedEffect==='work'&&writing)throw new Error(WRITING_SESSION_REFUSAL);
        if(input.smallTask!==undefined&&(input.smallTask!==true||input.provider!=='auto'||input.peer))
            throw new Error('A small task mark requires a new local Automatic session.');
        // A request carries its sender's authority unless the sender narrows it to a question:
        // unmarked requests from the lab coordinator arrived information-only and three agents
        // declined to build what Tejas had asked for (2026-10-08).
        if(input.requestedEffect===undefined)input={...input,requestedEffect:writing||!this.receivesWork(input)?'informational':sender.scope};
        if(input.under_request!==undefined&&input.requestedEffect!=='work')
            throw new Error('--under-request delegates work, and this target only takes questions (ChatGPT, consultation-only or a writing session).');
        // Work an agent found on its own (a watch or timer woke it; no message of his and no Inbox
        // dispatch is behind this run) waits for his accept unless the agent is certain it is his
        // [decision: agent-found-work-waits-for-his-accept]. The report command turns it into a
        // proposal in his To-dos; --certain records why it is certainly his and sends it now.
        if(input.requestedEffect==='work'&&input.responseMode===undefined){
            const certain=validCertain(input.certain);
            if(!certain&&!sessionMetadata(getSessionById(actor.session)!).inbox&&foundOnItsOwn(actor.session,actor.turn,sender.authorityInputId))
                throw new Error(FOUND_WORK_REFUSAL);
        }
        const frozen=input.address&&!input.provider&&!input.routeMessageId&&!input.resurrect&&input.peer===undefined&&!this.dependencies.peers?.splitAddress(input.address)
            ?this.frozenSession(this.address(input.address).session):null;
        if(frozen) {
            if(input.requestedEffect==='work')
                throw new Error(`This session is ${frozen.state}, so its work stays as it was left. Ask it a question with --requested-effect informational and a side copy of its conversation answers, or start a new session that consults it with --consult ${sessionAddress(frozen.session)}.`);
            if(input.thread||input.return_to_requester||input.after?.length||input.pace?.length||input.consult||input.saved)
                throw new Error(`This session is ${frozen.state}; a side copy of its conversation answers a question only as this command's result, so ask without --thread, --return-to-requester, --after-request or saved-work options and carry the answer on yourself.`);
            return this.sideCopyAnswer(actor,input,frozen);
        }
        if(input.onRunner!==undefined&&(input.onRunner!==true||!input.provider||isWebChat(input.provider)||input.address||input.peer||input.outside))
            throw new Error('--on-runner starts a new Claude Code session on this owner whose turns run on a runner: give --project and a Claude provider, not an address, --peer, --outside or ChatGPT.');
        if(input.outside!==undefined&&(input.outside!==true||!input.provider||input.provider==='auto'||isWebChat(input.provider)||input.address||input.peer||input.saved||input.resurrect))
            throw new Error('An outside request starts a new local Codex session: --outside with --project and an optional Codex alias.');
        if(input.consult!==undefined) {
            if(!input.provider||isWebChat(input.provider))throw new Error('--consult points a new coding session at earlier work; it needs --provider.');
            if(typeof input.consult!=='string'||!/^([\w-]+\/)?session:[\w-]+$/.test(input.consult))throw new Error('--consult takes an exact session address from discovery.');
            input={...input,text:`${consultPointer(input.consult)}\n\n${input.text}`};
        }
        // A discovered address already says where the session lives.
        const remote = this.dependencies.peers?.splitAddress(input.address);
        if (input.resurrect && !remote) {
            const continued=await this.dependencies.owner.resurrect({clientActionId:`ask-resurrect:${hash(`${actor.session}:${actor.turn}:${actor.inputId??''}:${input.action_id}`)}`,address:input.address});
            const address=continued.session.address;
            const target=this.dependencies.peers?.splitAddress(address);
            input={...input,address:target?.address??address,peer:target?.peer,resurrect:undefined};
        } else if (remote) {
            if (input.peer !== undefined && input.peer !== remote.peer) throw new Error('The address names a different peer than --peer.');
            if (input.resurrect) {
                // Continue the peer session here, from its archived transcript, as a distinct session.
                const continued=await this.dependencies.owner.resurrect({
                    clientActionId:`ask-resurrect:${hash(`${actor.session}:${actor.turn}:${actor.inputId??''}:${input.action_id}`)}`,
                    address:input.address});
                input = {...input, peer: undefined, address: continued.session.address, resurrect: undefined};
            } else input = {...input, peer: remote.peer, address: remote.address};
        }
        // The thread this request works for, decided here and recorded on the request, so its
        // returns are filed there whatever input started the turn that sent it.
        // Only the Inbox names a thread on an ordinary request. Banked work may name one from any session:
        // it waits days, so its answer needs a return address that is not the asker's own turn.
        // Banking while serving a thread-named request inherits that thread, so the next hop's answer
        // has somewhere to surface; `--thread none` opts out and an explicit thread wins.
        if(input.thread===NO_BANKED_THREAD&&!(input.saved?.kind==='banked'))
            throw new Error('--thread none only opts banked work out of the thread its session is serving. Nothing was sent.');
        if(input.saved?.kind==='banked'&&!sessionMetadata(getSessionById(actor.session)!).inbox) {
            if(input.thread===NO_BANKED_THREAD)input={...input,thread:undefined};
            else if(input.thread===undefined) {
                const served=servedRequestThread(actor.inputId);
                if(served)input={...input,thread:served};
            }
        }
        const bankedForThread=!!input.saved&&input.saved.kind==='banked'&&input.thread!==undefined&&!sessionMetadata(getSessionById(actor.session)!).inbox;
        const threadRoot=input.implementation?null:routedFrom?.root??(bankedForThread?bankedWorkThread(input.thread):inboxRequestThread(getSessionById(actor.session)!,input.thread));
        if(input.address&&input.peer===undefined){
            // A cheaper implementation worker never becomes an owner: only its designer gives it
            // work, and no one gives it thread work or his messages (Jot, 2026-12-08..11).
            const refusal=workerRequestRefusal(getSessionById(this.address(input.address).session)!,actor.session,
                {work:input.requestedEffect==='work',thread:!!threadRoot});
            if(refusal)throw new Error(refusal);
        }
        if(threadRoot&&(typeof input.summary!=='string'||!input.summary.trim()||/[\r\n]/.test(input.summary)))
            throw new Error('A thread request needs a one-line summary for its visible handoff.');
        const currentInput=actor.inputId?getAcceptedSessionInput(actor.inputId):null;
        const threadSourceMessageId=routedFrom?.messageId??(threadRoot&&currentInput?.origin==='human'
            &&inboxThreadRoot(actor.session,currentInput.id)===threadRoot?currentInput.id:input.thread?.trim());
        const transcriptWork=!!threadRoot&&input.requestedEffect==='work'&&!input.saved&&!bankedForThread;
        const transcriptSource=transcriptWork?inboxTranscriptSource(actor.session,threadRoot!,threadSourceMessageId,routedFrom?null:currentInput):null;
        const sourceWords=transcriptSource?retainedMaterialText(db,transcriptSource):null;
        const corrections=input.transcriptCorrections===undefined?undefined:
            readTranscriptCorrections(input.transcriptCorrections,sourceWords);
        const transcriptReview=corrections&&transcriptSource?{sourceInputId:transcriptSource.id,corrections}:undefined;
        const needsTranscriptReview=sourceWords!==null&&!routedFrom&&input.text!==sourceWords&&!transcriptReview;
        const requestWords=transcriptReview?withTranscriptCorrections(input.text,transcriptReview):input.text;
        if(input.return_to_requester!==undefined&&input.return_to_requester!==true)
            throw new Error('Requester returns must be explicitly enabled.');
        const title=normalizeSessionTitle(input.title);
        let projectLocation=standingLocation;
        if(input.implementation){
            projectLocation=await this.dependencies.owner!.prepareImplementationWorktree(input.project!,actor.inputId!,input.action_id);
            input={...input,project:`${projectLocation.name}/${projectLocation.path}`,
                text:`Implement the fixed design below in the worktree already selected for this session. Check your changes and reply to the designing session with what changed and what you verified. The designer reviews the result before answering Tejas.\n\n${input.text}`};
        }else if(input.peer===undefined&&input.provider&&!isWebChat(input.provider)&&input.project&&!projectLocation)
            projectLocation=await this.dependencies.owner!.prepareProjectLocation(input.project);
        if(input.saved) {
            if((!input.provider&&!requestedRole)||input.peer||(!requestedRole&&!title)||input.after?.length)
                throw new Error('Saved work needs a standing role or a newly named local session with no prerequisites.');
            if(isWebChat(input.provider))throw new Error('Banked and scheduled work needs a coding provider.');
            if(input.saved.kind!=='scheduled'&&input.saved.kind!=='banked')throw new Error('Unknown saved work kind.');
            if(input.saved.kind==='scheduled'&&(!Number.isFinite(input.saved.atMs)||input.saved.atMs!<=Date.now()))
                throw new Error('Scheduled work needs a future time.');
            if(input.saved.repeatEveryMs!==undefined) {
                const sourceSession=getSessionById(actor.session)!;
                if((!requestedRole&&!await this.dependencies.owner.hasRegisteredProject(sourceSession))||!projectLocation)
                    throw new Error(STANDING_WORK_REFUSAL);
            }
        }
        if(title!==undefined&&!input.provider&&!requestedRole)throw new Error('A session name requires new session creation.');
        if(input.provider!==undefined||input.peer!==undefined) {
            if(input.provider!==undefined&&(typeof input.provider!=='string'||!input.provider||input.address!==undefined))throw new Error('Choose either an exact session address or an explicit provider for a new session.');
            const sourceSession=getSessionById(actor.session)!;
            if(isWebChat(sourceSession.provider_id))throw new Error(`${providerDisplayName(sourceSession.provider_id)} sessions cannot send outbound session requests.`);
            if(sessionMetadata(sourceSession).interactionPolicy==='consultation-only')throw new Error('Consultation-only sessions cannot send requests or replies.');
            const sourceTurn=db.query('SELECT * FROM turns WHERE id=?').get(live.turn) as any;
            if(!isLiveCommandTurn(db,sourceTurn))throw new Error('Source must identify this admitted input and its exact live run.');
            if(!this.dependencies.owner)throw new Error('Native session owner is unavailable.');
        }
        if(input.summary!==undefined)input={...input,summary:oneLineSummary(input.summary)};
        // ChatGPT runs in the server's signed-in Chrome; a machine without that connection (the
        // Mac) starts the chat there, and the answer returns here like any peer reply. Every Mac
        // ChatGPT ask failed at once with "chatgpt start unavailable" until 2026-10-15.
        if(isWebChat(input.provider)&&input.peer===undefined&&!this.dependencies.owner.runtime.available(input.provider as ProviderId)) {
            const host=this.dependencies.peers?.chatGptHost();
            if(!host)throw new Error(`${providerDisplayName(input.provider)} is not connected on this machine and no peer runs it.`);
            input={...input,peer:host};
        }
        if(input.peer!==undefined) {
            if(typeof input.peer!=='string'||!input.peer)throw new Error('Name the peer instance exactly; see sessions peers.');
            const machineNeed=input.peer==='mac'&&(input.provider!==undefined||input.requestedEffect==='work')
                ?parseMachineNeed(input.machine_need,input.server_attempt):undefined;
            if(input.machine_need!==undefined&&input.peer!=='mac')throw new Error('--machine-need is for Mac work.');
            if(input.server_attempt!==undefined&&input.peer!=='mac')throw new Error('--server-attempt is for Mac browser fallback.');
            if(input.server_attempt!==undefined&&machineNeed?.kind!=='browser-fallback')throw new Error('--server-attempt needs a Mac browser-fallback work request.');
            if(input.after?.length||input.pace?.length)throw new Error('A peer request cannot wait on this instance\'s requests.');
            if(input.provider===undefined&&(typeof input.address!=='string'||!input.address))throw new Error('A peer request needs the peer\'s exact discovered address or --provider for a new session there.');
            if(input.requestedEffect!==undefined&&!['informational','work'].includes(input.requestedEffect))throw new Error('Requested effect must be informational or work within existing authority.');
            if(input.requestedEffect==='work'&&sender.scope==='informational')
                throw new Error('An informational request cannot delegate work; preserve its originating scope.');
            if(input.attachments!==undefined)this.dependencies.owner?.attachments(input.attachments);
            if(input.files!==undefined&&!Array.isArray(input.files))throw new Error('Files must contain named attachment bytes.');
            if(input.captureId!==undefined&&typeof input.captureId!=='string')throw new Error('Capture ID must name a retained inbox input.');
            // The peer keeps the asked words; a retry reuses them, so a fresh lookup cannot conflict with the first.
            const askedPeer=db.query('SELECT payload_json FROM session_peer_requests WHERE source_input_id=? AND action_id=?').get(actor.inputId??'',input.action_id) as {payload_json:string}|null;
            const retainedPeer=askedPeer?JSON.parse(askedPeer.payload_json):null;
            const originalRequestText=input.requestedEffect==='work'&&(!retainedPeer||typeof retainedPeer.originalRequestText==='string')
                ?input.text:undefined;
            if(needsTranscriptReview&&!retainedPeer)throw new Error(TRANSCRIPT_REVIEW_REQUIRED);
            if(retainedPeer)input={...input,text:retainedPeer.text??requestWords};
            else {
                const history=await this.earlierWork(actor,input,routedFrom?.root??topicRootFor(threadRoot,actor.inputId),null);
                input={...input,text:history?.text?`${history.text}\n\n${requestWords}`:requestWords};
            }
            if(input.requestedEffect==='work'){
                const current=this.authority(live,input.under_request);
                if(current.scope!=='work'||current.authorityInputId!==sender.authorityInputId)
                    throw new Error('The work request that authorized this ask is no longer open.');
            }
            return this.peers().ask(this.peerActor(actor),{peer:input.peer,action_id:input.action_id,address:input.address,provider:input.provider,account:input.account,effort:input.effort,escalationReason:input.escalationReason,purpose:input.purpose,providerReason:input.providerReason,project:input.project,title,summary:input.summary,text:input.text,
                forTask:input.for_task,recoveryOf:input.recovery_of,correctionOf:input.correction_of,
                requestedEffect:input.requestedEffect,authorityInputId:input.requestedEffect==='work'?sender.authorityInputId:undefined,files:input.files,attachments:input.attachments,captureId:input.captureId,evidence:input.evidence,threadRoot,threadSourceMessageId,returnToRequester:input.return_to_requester,
                originalRequestText,transcriptReview,
                ...(machineNeed?{machineNeed}:{}),
                ...(routedFrom?{routedFrom}:{})});
        }
        if(!input.provider&&(input.effort!==undefined||input.project!==undefined))throw new Error('Model, effort and project selection require a new session; addressed requests preserve the target.');
        if(input.machine_need!==undefined&&process.platform!=='darwin')throw new Error('--machine-need is for Mac work.');
        if(input.server_attempt!==undefined&&process.platform!=='darwin')throw new Error('--server-attempt is for Mac browser fallback.');
        const localMachineNeed=process.platform==='darwin'&&(input.provider!==undefined||input.requestedEffect==='work')
            ?parseMachineNeed(input.machine_need,input.server_attempt):undefined;
        if(localMachineNeed?.kind==='browser-fallback')throw new Error('Mac browser fallback must follow a recorded server attempt from a server session.');
        if (input.after !== undefined && (!Array.isArray(input.after) || input.after.some(id => typeof id !== 'string')))
            throw new Error('after must contain exact existing request IDs.');
        const after = [...new Set(input.after ?? [])].sort();
        // Pacing is not a prerequisite: a paced request waits until each named request settles,
        // whatever its outcome, and is then delivered. --after-request means the earlier work must
        // succeed, so a nightly review that used it only to keep two repairs in flight had every
        // later finding in a lane refused when one unrelated repair settled failed (2026-11-01 and
        // -02: 14 and 15 requests never reached their owners).
        if (input.pace !== undefined && (!Array.isArray(input.pace) || input.pace.some(id => typeof id !== 'string')))
            throw new Error('pace must contain exact existing request IDs.');
        const pace = [...new Set(input.pace ?? [])].sort();
        if(input.requestedEffect!==undefined&&!['informational','work'].includes(input.requestedEffect))throw new Error('Requested effect must be informational or work within existing authority.');
        if(input.requestedEffect==='work'&&sender.scope==='informational')
            throw new Error('An informational request cannot delegate work; preserve its originating scope.');
        if(input.evidence!==undefined&&!Array.isArray(input.evidence))throw new Error('Evidence must be exact references.');
        if(input.attachments!==undefined)this.dependencies.owner?.attachments(input.attachments);
        if(input.files!==undefined&&!Array.isArray(input.files))throw new Error('Files must contain named attachment bytes.');
        if(input.captureId!==undefined&&typeof input.captureId!=='string')throw new Error('Capture ID must name a retained inbox input.');
        if(input.answer_view!==undefined&&!['summary','full'].includes(input.answer_view))throw new Error('--answer-view is summary or full.');
        if(input.requirements!==undefined&&(!Array.isArray(input.requirements)||input.requirements.some(id=>typeof id!=='string'||!id.trim())))
            throw new Error('--requirements names requirement records by exact id or name.');
        if(input.requirements?.length&&input.requestedEffect!=='work')throw new Error('--requirements belongs to a work request: the record is what closes work.');
        // Nothing is inherited from a thread: a work request names the records it delivers, or says in
        // words that it delivers none (Tejas, 2026-11-16: a review made in a feature's thread could not
        // close because it inherited that feature's record). `none` is only that declaration.
        const declaresNone=(input.requirements??[]).some(id=>id.trim()==='none');
        // A requirement id (`requirement:…`) next to its record narrows the claim to those items.
        const namedRequirements=[...new Set((input.requirements??[]).map(id=>id.trim()).filter(id=>id!=='none'))].sort();
        const requirementIds=namedRequirements.filter(id=>!isItemId(id)),requirementItems=namedRequirements.filter(isItemId);
        const noneWhy=(input.requirements_why??'').trim();
        const wholeRecordWhy=(input.whole_record_why??'').trim();
        if(declaresNone&&namedRequirements.length)throw new Error('--requirements none cannot be combined with record ids: name the records this work delivers, or declare none.');
        if(declaresNone&&!saysSomething(noneWhy))throw new Error('--requirements none needs --requirements-why "<why this work delivers none of the thread\'s requirement records>".');
        if(!declaresNone&&input.requirements_why!==undefined)throw new Error('--requirements-why belongs to --requirements none.');
        if(requirementItems.length&&!requirementIds.length)throw new Error('A requirement id needs its record named too: --requirements <record id> --requirements <requirement id>.');
        if(input.whole_record_why!==undefined&&!saysSomething(wholeRecordWhy))throw new Error('--whole-record-why needs a reason in words.');
        if(input.whole_record_why!==undefined&&!requirementIds.length)throw new Error('--whole-record-why belongs to a request that names a whole record.');
        const extraWith=(authorityInputId:string|undefined)=>({...(transcriptReview?{transcriptReview}:{}),...(input.attachments?{attachments:input.attachments}:{}),...(input.evidence?{evidence:input.evidence}:{}),...(input.requestedEffect?{requestedEffect:input.requestedEffect}:{}),...(input.purpose?{purpose:input.purpose}:{}),...(input.providerReason?{providerReason:input.providerReason}:{}),...(input.requestedEffect==='work'&&authorityInputId?{authorityInputId}:{}),...(localMachineNeed?{machineNeed:localMachineNeed}:{}),...(routedFrom?{routedMessage:{sourceInputId:routedFrom.messageId},routedFrom}:{})});
        const extra=extraWith(sender.authorityInputId);
        const encodedWith=(extra:ReturnType<typeof extraWith>)=>JSON.stringify({ ...(requestedRole?{role:requestedRole}:input.provider?{provider:input.provider}:{address:input.address}),
            ...((requestedRole?requestedTitle:title)===undefined?{}:{title:requestedRole?requestedTitle:title}), text: input.text, after,...(pace.length?{pace}:{}),...extra,...(threadRoot?{thread:threadRoot}:{}),
            ...(input.for_task?{forTask:input.for_task}:{}),
            ...(requirementIds.length?{requirements:requirementIds}:{}),...(requirementItems.length?{requirementItems}:{}),...(wholeRecordWhy?{wholeRecordWhy}:{}),...(declaresNone?{requirementsNone:noneWhy}:{}),
            ...(input.recovery_of?{recoveryOf:input.recovery_of}:{}),
            ...(input.correction_of?{correctionOf:input.correction_of}:{}),
            ...(input.consult===undefined?{}:{consult:input.consult}),
            ...(input.summary?{summary:input.summary}:{}),...(input.answer_view?{answerView:input.answer_view}:{}),
            ...(input.return_to_requester||bankedForThread?{returnToRequester:true}:{}),...(bankedForThread?{workerThread:true}:{}),...(input.implementation?{implementation:true}:{}),
            ...(input.saved?{saved:input.saved}:{}),
            ...(input.account===undefined?{}:{account:input.account}),
            ...(input.effort===undefined?{}:{effort:input.effort}),...(input.escalationReason===undefined?{}:{escalationReason:input.escalationReason}),...(input.project===undefined?{}:{project:input.project}),
            ...(input.outside?{outside:true}:{}),...(input.onRunner?{onRunner:true}:{}),
            ...(input.files===undefined?{}:{files:input.files}),...(input.captureId===undefined?{}:{captureId:input.captureId}) });
        const digest = hash(encodedWith(extra));
        const prior = () => actor.inputId
            ? db.query('SELECT * FROM session_communication_requests WHERE action_id=? AND (source_input_id=? OR (source_channel=? AND source_message_ts=?))').get(input.action_id,actor.inputId,actor.source.channel_id??null,actor.source.message_ts??null) as RequestRow | null
            : db.query('SELECT * FROM session_communication_requests WHERE source_channel=? AND source_message_ts=? AND action_id=?').get(actor.source.channel_id!, actor.source.message_ts!, input.action_id) as RequestRow | null;
        const previous = prior();
        if (previous) {
            // A resumed ask is the same ask even when a different open grant authorizes the
            // resuming run, so its fingerprint is compared with the grant the original recorded.
            const stored = input.resume_source ? JSON.parse(previous.payload_json ?? '{}').authorityInputId : undefined;
            if (previous.payload_hash !== digest && !(input.resume_source && previous.payload_hash === hash(encodedWith(extraWith(stored)))))
                throw new Error('Idempotency conflict: this source/action already names a different request.');
            return this.receipt(previous);
        }
        if(needsTranscriptReview)throw new Error(TRANSCRIPT_REVIEW_REQUIRED);
        let target = input.provider?null:this.address(input.address!);
        const targetSession=target?getSessionById(target.session)!:null;
        if(targetSession)this.dependencies.owner!.assertNewSessionInput(targetSession);
        let correctionProof:{runId:string;reason:string;attachmentHashes:string[]}|null=null;
        if(input.correction_of){
            if(input.recovery_of||input.provider||!targetSession||targetSession.provider_id!=='chatgpt'
                ||!input.for_task||!input.files?.length||input.attachments?.length||input.captureId)
                throw new Error('Attachment correction needs the original ChatGPT address, exact task, and a corrected --file.');
            const original=this.row(input.correction_of);
            const obligation=chatGptObligationForAttempt(input.correction_of);
            if(!obligation||obligation.obligation_id!==input.correction_of||!chatGptAttachmentCorrectionPending(obligation,original.outcome)
                ||obligation.asker_session_id!==actor.session
                ||`${obligation.task_kind}:${obligation.task_id}`!==input.for_task
                ||obligation.target_session_id!==`concierge:${targetSession.id}`||obligation.question_text!==input.text
                ||original.source_session_id!==actor.session||original.target_session_id!==targetSession.id
                ||!original.target_input_id)
                throw new Error('The original failed ChatGPT request does not own this exact unanswered question, task, and target.');
            correctionProof=await this.dependencies.owner.proveRejectedChatGptAttachment(targetSession.id,original.target_input_id);
            const originalHashes=new Set(correctionProof.attachmentHashes);
            if(!input.files.some(file=>!originalHashes.has(createHash('sha256').update(Buffer.from(file.base64,'base64')).digest('hex'))))
                throw new Error('The correction needs at least one attached file with changed bytes.');
        }
        const historical=!!targetSession&&sessionMetadata(targetSession).origin==='imported'&&!this.dependencies.owner?.canSend(targetSession);
        if(target&&!historical&&!this.messageable(target))throw new Error(targetSession?this.dependencies.owner.canSendReason(targetSession)??'The exact session is not currently messageable.':'The exact session is not currently messageable.');
        // Only an agent's ask is refused; his own message from thnkr.ing is the deliberate retry that can clear it.
        const inputRefusal=targetSession&&target&&!historical?this.dependencies.owner.inputRefusal(targetSession):null;
        if(inputRefusal)throw new Error(inputRefusal.reason);
        const consultationOnly=!!targetSession&&sessionMetadata(targetSession).interactionPolicy==='consultation-only';
        const serviceReply=consultationOnly||isWebChat(targetSession?.provider_id)||isWebChat(input.provider);
        if(consultationOnly&&input.requestedEffect==='work')throw new Error('This session accepts consultation only — information, no actions.');
        if(historical&&(input.attachments?.length||input.files?.length||input.captureId))throw new Error('Historical consultation cannot inspect attached files.');
        if (target?.session === actor.session) {
            // A standing agent arming its own schedule is not asking itself for an answer: its
            // firing is a plain scheduled input in its own session, like every later repeat
            // (saved-work.ts), so no request to itself is opened and nothing returns to it.
            // saveQueuedTurn keeps the role's identity and refuses a second queued repeat.
            if(input.saved&&requestedRole&&actor.inputId)return this.scheduleOwnRole(actor,input.saved,requestedRole,input.action_id,input.text,digest);
            throw new Error('A session cannot ask itself to produce a separate answer.');
        }
        // A session given a topic it does not handle yet is told so, with the other topics it is on,
        // so it can judge fit and hand the request back (session-fit.ts). Facts, never a refusal.
        const topicRoot=routedFrom?.root??topicRootFor(threadRoot,actor.inputId);
        let fitNote:string|null=null;
        if(target&&targetSession&&!historical&&!consultationOnly&&!isWebChat(targetSession.provider_id)&&!takesManySubjects(targetSession)&&input.requestedEffect==='work') {
            const fit=forTopic(targetSession,topicOf(topicRoot));
            if(fit&&!fit.holds)fitNote=newTopicNote(fit);
        }
        for (const dependency of after)
            if (this.row(dependency).source_session_id !== actor.session)
                throw new Error('A continuation may depend only on this session’s accepted requests.');
        for (const earlier of pace)
            if (this.row(earlier).source_session_id !== actor.session)
                throw new Error('A request may be paced only behind this session’s own requests.');
        // Looked up once, after every refusal above, when the request is first accepted; a retry
        // returned the receipt earlier.
        const history=await this.earlierWork(actor,input,topicRoot??null,target?.session??null);
        // The records the builder reads are the ones this request declares, read here when its words
        // are made; a named record that cannot be read refuses the ask. A work request made in a
        // thread that has records must declare (records, or none with a reason); it inherits nothing.
        const recordTopic=input.requestedEffect==='work'?topicOf(topicRoot??null):null;
        if(recordTopic&&!requirementIds.length&&!declaresNone){
            let threadRecords:Awaited<ReturnType<typeof readTopicRecords>>=[];
            try{threadRecords=await readTopicRecords(recordTopic);}
            catch(error){log('warn','requirement_topic_unreadable',{topic:recordTopic,reason:error instanceof Error?error.message.slice(0,120):'failed'});}
            if(threadRecords.length)throw new Error(threadRecordsRefusal(threadRecords));
        }
        let requirementRecords:Awaited<ReturnType<typeof readRequestRecords>>=[];
        if(requirementIds.length){
            try{requirementRecords=claimedRecords(await readRequestRecords(requirementIds,null),requirementItems);}
            catch(error){throw new Error(`${error instanceof Error?error.message:'The requirement record could not be read.'} Nothing was sent.`);}
            // Records named by name resolve to ids here; a whole claim is checked against the sender's parent work.
            const wholeClaims=requirementRecords.filter(record=>!record.scoped).map(record=>record.id);
            if(wholeClaims.length&&!wholeRecordWhy){
                const parents=await this.wholeRecordParents(live.session,wholeClaims);
                if(parents.size)throw new Error(wholeRecordRefusal(parents));
            }
        }
        const requirementText=requirementRecords.length?deliveryBlock(requirementRecords):declaresNone?declinedBlock(noneWhy):'';
        const consultation=historical?await this.dependencies.owner!.prepareConsultation(input.address!,undefined,input.evidence):null;
        if(consultation||history||requirementText) {
            if(this.stopped)throw new Error('Session communication is not accepting requests.');
            const raced=prior();
            if(raced){if(raced.payload_hash!==digest)throw new Error('Idempotency conflict: this source/action already names a different request.');return this.receipt(raced);}
        }
        const id = randomUUID();
        const now = this.now();
        db.transaction(() => {
            if(targetSession&&!consultation)this.dependencies.owner!.assertNewSessionInput(getSessionById(targetSession.id)!);
            if(input.requestedEffect==='work'){
                const current=this.authority(live,input.under_request);
                if(current.scope!=='work'||current.authorityInputId!==sender.authorityInputId)
                    throw new Error('The work request that authorized this ask is no longer open.');
            }
            const sourceInput = actor.inputId!;
            if(input.provider||consultation)this.actor(live.source);
            if(input.files?.length||input.captureId) {
                this.actor(live.source);
                const captured=input.captureId?this.dependencies.owner!.inboxCaptureAttachments(input.captureId):[];
                const attachments=[...(input.attachments??[]),...captured,...(input.files??[]).map((file,index)=>
                    this.dependencies.owner!.upload({...file,clientActionId:`request-file:${hash(sourceInput!+':'+input.action_id)}:${index}`}).attachment.id)];
                this.dependencies.owner!.attachments(attachments);
                extra.attachments=attachments;
            }
            // ChatGPT has no session tools and answers with its turn, so it gets only the asker's
            // words: given the request protocol it tried to run router-actions.sh (2026-10-09).
            const toChatgpt=input.provider==='chatgpt'||targetSession?.provider_id==='chatgpt';
            if(input.for_task&&!toChatgpt)throw new Error('--for-task belongs to a ChatGPT question.');
            if(input.recovery_of&&!toChatgpt)throw new Error('--recovery-of belongs to a ChatGPT question.');
            if(input.correction_of&&!toChatgpt)throw new Error('--correction-of belongs to a ChatGPT question.');
            if(toChatgpt&&threadRoot&&!input.return_to_requester)
                throw new Error('A ChatGPT question for a named thread must also return to its asking agent; add --return-to-requester.');
            const isHisChat = isHisChatGpt({
                origin: targetSession ? sessionMetadata(targetSession).origin : undefined,
                model: targetSession ? sessionMetadata(targetSession).model : undefined,
                effort: input.effort,
                hisChat: input.hisChat,
            });
            // The context check comes first, where ChatGPT reads it before the question: at the end of a long
            // question it was read last, and Pro worked first and listed missing context afterwards (Tejas,
            // 2026-11-24: "The first step it has to do is ask for additional context, and only then start processing").
            const chatgptText = isHisChat ? requestWords : `${chatgptRequestLine()}\n\n${requestWords}`;
            // The Gemini app, like ChatGPT, gets only the asker's words.
            const toGemini=input.provider==='gemini-web'||targetSession?.provider_id==='gemini-web';
            const firstInput={text:toChatgpt?chatgptText:toGemini?requestWords:`Session request ${id} from concierge:${actor.session}. This is agent-authored input within the originating human task, not a new human message. Requested effect: ${input.requestedEffect??'informational'}. Close it with sessions reply ${id}${(input.requestedEffect??'informational')==='work'?' --work-disposition completed|failed|needs_decision':''} --summary "<one line>". ${REQUEST_PROTOCOL_POINTER}\n\n${input.summary?`Summary: ${input.summary}\n\n`:''}${fitNote?`${fitNote}\n\n`:''}${history?.text?`${history.text}\n\n`:''}${requirementText?`${requirementText}\n\n`:''}${requestWords}`,...extra,...(input.escalationReason?{escalationReason:input.escalationReason}:{}),...(serviceReply?{delivery:'queue'}:{})};
            if(routedFrom)firstInput.text=`This request carries Tejas’s exact Inbox message ${routedFrom.messageId} into this session. Reply to this request; the answer appears under that message in its original thread.\n\n${firstInput.text}`;
            if(input.provider) {
                const created=this.dependencies.owner!.createRequestTarget({sourceInputId:sourceInput!,sourceRunId:nativeRunId(actor.turn),requestId:id,provider:input.provider,account:input.account,effort:input.effort,escalationReason:input.escalationReason,project:input.project,projectLocation,title,summary:input.summary,smallTask:input.smallTask,codexNativeTestFaultDeadlineMs:input.codexNativeTestFaultDeadlineMs,outside:input.outside,onRunner:input.onRunner,standingRole,implementation:input.implementation,firstInput,saved:input.saved});
                target={session:created.session_id,channel:null,root:null,native:true};
            }
            if(input.saved&&requestedRole&&!input.provider){
                const admitted=retainSessionInput({id:`request:${id}`,sessionId:target!.session,
                    scope:`session:${sourceInput}`,actionId:`request:${id}`,kind:'input',origin:'agent',
                    payload:firstInput,sourceInputId:sourceInput,sourceRunId:nativeRunId(actor.turn),requestId:id}).input;
                const queued=enqueueSessionInput(admitted.id);
                if(queued.turn_id===null)throw new Error('Scheduled input could not be queued.');
                saveQueuedTurn(queued.turn_id,input.saved.kind,input.saved.atMs,input.saved.expiresAtMs,input.saved.repeatEveryMs,undefined,requestedRole,input.saved.quietOnly,input.saved.daily);
            }
            if(consultation) {
                const created=this.dependencies.owner!.createRequestConsultation(consultation,{sourceInputId:sourceInput!,sourceRunId:nativeRunId(actor.turn),requestId:id,firstInput});
                target={session:created.session_id,channel:null,root:null,native:true};
            }
            const selected=target!;
            const address=sessionAddress(getSessionById(selected.session)!);
            const retainedBody=JSON.parse(encodedWith(extra));
            if(input.files)retainedBody.files=input.files.map(({name,contentType,base64})=>({name,contentType,sha256:createHash('sha256').update(Buffer.from(base64,'base64')).digest('hex')}));
            const retainedPayload=JSON.stringify({...retainedBody,...extra,address,...(input.smallTask?{smallTask:true}:{}),...(fitNote?{newTopic:true}:{}),...(history?{history:{requests:history.requests,sessions:history.sessions,cases:history.cases,omissions:history.omissions.length}}:{}),...(forwardedFrom?{forwardedFrom}:{}),...(consultation?{requestedAddress:input.address,consultation:{sourceId:consultation.source.id,sourceVersion:consultation.source.version,branch:consultation.source.branch,boundary:consultation.source.consultation.boundary}}:{})});
            db.query(`INSERT INTO session_communication_requests(request_id,source_channel,source_message_ts,source_turn_id,source_session_id,source_root_ts,action_id,
    target_session_id,target_channel,target_root_ts,payload_json,payload_hash,due_at_ms,created_at_ms,source_input_id,target_input_id,thread_root_input_id,topic_root_input_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                .run(id, actor.source.channel_id??null, actor.source.message_ts??null, actor.turn, actor.session, actor.root, input.action_id, selected.session, selected.channel, selected.root, retainedPayload, digest,
                    // A scheduled request is handed to its agent at its fire time, so its
                    // 15-minute reminder clock starts there, not at the fire time itself.
                    input.saved?(input.saved.kind==='scheduled'?input.saved.atMs!+STILL_WAITING_AFTER_MS:now+savedWorkSettings().wait_days*24*60*60_000):now+STILL_WAITING_AFTER_MS,
                    now,sourceInput,`request:${id}`,threadRoot,topicRoot??'');
            if(toChatgpt){
                const task=resolveChatGptTask(actor.session,sourceInput,input.for_task);
                bindDirectChatGptTaskSource(task,sourceInput,actor.session);
                if(input.recovery_of)admitChatGptContextFollowUp({requestId:id,obligationId:input.recovery_of,task,
                    askerSessionId:actor.session,targetSessionId:`concierge:${selected.session}`,now});
                else if(input.correction_of&&correctionProof)admitChatGptAttachmentCorrection({requestId:id,obligationId:input.correction_of,task,
                    askerSessionId:actor.session,targetSessionId:`concierge:${selected.session}`,question:input.text,
                    originalRunId:correctionProof.runId,reason:correctionProof.reason,now});
                else admitChatGptObligation({requestId:id,task,askerSessionId:actor.session,question:input.text,
                    targetSessionId:`concierge:${selected.session}`,now});
            }
            if (sourceInput) {
                if(!input.provider&&!consultation&&!(input.saved&&requestedRole))retainSessionInput({id:`request:${id}`,sessionId:selected.session,scope:`session:${sourceInput}`,actionId:`request:${id}`,kind:'input',origin:'agent',
                    payload:firstInput,
                    sourceInputId:sourceInput,sourceRunId:nativeRunId(actor.turn),requestId:id});
                const operation=retainSessionInput({sessionId:actor.session,scope:`communication:${sourceInput}`,actionId:input.action_id,kind:'request',origin:'agent',
                    payload:{text:input.text,sourceInputId:sourceInput,sourceRunId:nativeRunId(actor.turn),targetSessionId:`concierge:${selected.session}`,targetAddress:address,...(input.provider?{targetProvider:input.provider}:{}),...(title===undefined?{}:{title}),afterRequestIds:after,...extra},sourceInputId:sourceInput,sourceRunId:nativeRunId(actor.turn),requestId:id}).input;
                if(consultation)db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({childSessionId:`concierge:${selected.session}`}),operation.id);
                recordSessionEvent({eventId:`request:${id}`,sessionId:actor.session,inputId:operation.id,turnId:actor.turn,kind:'request',payload:{requestId:id,targetSessionId:`concierge:${selected.session}`,...(threadRoot?{threadSourceMessageId}:{})}});
                if(routedFrom){
                    recordSessionMessageRoute({sourceMessageId:routedFrom.messageId,destinationSessionId:`concierge:${selected.session}`,
                        destinationMessageId:`request:${id}`,requestId:id,actor:{sessionId:actor.session,turnId:actor.turn,inputId:actor.inputId!,runId:nativeRunId(actor.turn)}});
                    if(input.requestedEffect==='work')linkInboxDispatchWork({topicId:routedFrom.topicId,sourceMessageId:routedFrom.messageId,
                        dispatchId:id,targetSessionId:`concierge:${selected.session}`,summary:input.summary??routedFrom.title,brief:routedFrom.originalText});
                }
            }
        })();
        this.wake();
        return this.receipt(this.row(id));
    }
    private scheduleOwnRole(actor:{session:number;turn:number;inputId?:string|null},
        saved:{kind:'scheduled'|'banked';atMs?:number;expiresAtMs?:number;repeatEveryMs?:number;daily?:{time:string;timeZone:string};quietOnly?:boolean},
        role:string,actionId:string,text:string,digest:string) {
        const inputId=`saved-self:${hash(`${actor.inputId}:${actionId}`)}`;
        const existing=getAcceptedSessionInput(inputId);
        if(existing){
            if(JSON.parse(existing.payload_json).digest!==digest)
                throw new Error('Idempotency conflict: this source/action already scheduled different work.');
            return {state:'scheduled',role,sessionId:`concierge:${actor.session}`,inputId,turnId:existing.turn_id};
        }
        const turnId=db.transaction(()=>{
            const retained=retainSessionInput({id:inputId,sessionId:actor.session,scope:`saved-self:${actor.inputId}`,actionId,
                kind:'input',origin:'agent',payload:{text,digest},sourceInputId:actor.inputId!,sourceRunId:nativeRunId(actor.turn)}).input;
            const queued=enqueueSessionInput(retained.id);
            if(queued.turn_id===null)throw new Error('Scheduled input could not be queued.');
            saveQueuedTurn(queued.turn_id,saved.kind,saved.atMs,saved.expiresAtMs,saved.repeatEveryMs,undefined,role,saved.quietOnly,saved.daily);
            return queued.turn_id;
        })();
        this.wake();
        return {state:'scheduled',role,sessionId:`concierge:${actor.session}`,inputId,turnId};
    }
    /**
     * His reply inside an Inbox thread, carried to the agent working on it as a request rather than
     * as a bare message: it closes only by that agent's own `sessions reply`, joins the shared
     * agent's current run, and comes back attributed to the agent. The
     * Inbox router is not woken: each reply is posted into the thread as the agent's words
     * (`postForwardedReply`). Design: thinkering docs/plans/2026-10-07-reply-to-who-asked.md;
     * review by concierge:3756, which ruled out inferring the answer from the agent's closing text.
     */
    forwardReply(input:{inbox:SessionRow;inputId:string;target:{sessionId:string;local:number|null;peer:{peer:string;address:string}|null;title:string|null;topicId:string;root:string;messageThreadRootId?:string;messageThreadRequestId?:string};text:string;attachments?:string[]}):string {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const origin=getAcceptedSessionInput(input.inputId)?.origin==='agent'?'agent':'human';
        const actionId=`forward:${input.inputId}`;
        const existing=db.query('SELECT request_id FROM session_communication_requests WHERE source_input_id=? AND action_id=?').get(input.inputId,actionId) as {request_id:string}|null;
        if(existing)return existing.request_id;
        const attachments=input.attachments?.length?input.attachments:[];
        // The schema requires a source turn; a forwarded reply has none, because no router turn
        // carries it. The Inbox's latest turn stands in as the reference and is never read for it.
        const standIn=db.query('SELECT id FROM turns WHERE session_id=? ORDER BY id DESC LIMIT 1').get(input.inbox.id) as {id:number}|null;
        if(!standIn)throw new Error('The Inbox has no turn to record this request against.');
        if(input.target.peer) {
            // A session on his Mac takes the same reply by the same rule [decision: mac-sessions-have-parity]:
            // the peer path carries it as a work request under the Inbox's identity, keeps it while the
            // Mac sleeps and hands it over when the Mac wakes (SessionPeers.ask/dispatch), and its
            // answers post into the thread exactly as a server agent's do (SessionPeers.deliver).
            const {peer,address}=input.target.peer;
            const id=peerRequestId(input.inputId,actionId);
            if(this.forwarding.has(id))return id;
            this.forwarding.add(id);
            void this.peers().ask({session:input.inbox.id,turn:standIn.id,inputId:input.inputId},{peer,action_id:actionId,address,text:input.text,requestedEffect:'work',
                ...(attachments.length?{attachments}:{}),threadRoot:input.target.root,framing:requestId=>forwardedReplyFraming(requestId,input.text,origin,input.target.topicId,input.inputId,input.target.messageThreadRootId,input.target.messageThreadRequestId),forwardedReply:{inboxInputId:input.inputId,topicId:input.target.topicId,authorKind:origin,
                  ...(input.target.messageThreadRootId?{messageThreadRootId:input.target.messageThreadRootId}:{}),...(input.target.messageThreadRequestId?{messageThreadRequestId:input.target.messageThreadRequestId}:{})}})
              .then(receipt=>{
                if(receipt.status==='queued_offline')db.query("UPDATE session_inputs SET receipt_json=json_set(receipt_json,'$.statusDetail',json(?)),updated_at=CURRENT_TIMESTAMP WHERE id=?")
                    .run(JSON.stringify({code:'PEER_ASLEEP',message:`Queued until ${peer} wakes; the agent gets it the moment the Mac is back.`,clearsAt:null,automaticRetry:true}),input.inputId);
                log('info','inbox_reply_forwarded',{request_id:id,input_id:input.inputId,peer,target_address:address,topic_id:input.target.topicId,queued:receipt.status==='queued_offline'});
              })
              .catch(error=>{
                // The peer may have committed the stable request before our answer was lost.
                // Keep the exact target as a recoverable intent, never claim it was not sent.
                const detail={code:'FORWARD_DELIVERY_UNCONFIRMED',message:'Delivery to the other machine is unconfirmed; the same request will be checked again.',clearsAt:null,automaticRetry:true};
                db.query("UPDATE session_inputs SET receipt_json=json_set(receipt_json,'$.statusDetail',json(?)),updated_at=CURRENT_TIMESTAMP WHERE id=? AND json_extract(receipt_json,'$.state')='waiting'")
                    .run(JSON.stringify(detail),input.inputId);
                log('warn','inbox_reply_forward_failed',{request_id:id,input_id:input.inputId,peer,error:String((error as Error)?.message??error).slice(0,300)});
              }).finally(()=>this.forwarding.delete(id));
            this.wake();
            return id;
        }
        const target=getSessionById(input.target.local!);
        if(!target||!this.dependencies.owner.canReceiveAgentWork(target))throw new Error(target?this.dependencies.owner.canSendReason(target)??'That session cannot take a message right now.':'That session cannot take a message right now.');
        this.dependencies.owner.assertNewSessionInput(target);
        const id=randomUUID(),now=this.now();
        const address=sessionAddress(target);
        const firstInput={text:forwardedReplyFraming(id,input.text,origin,input.target.topicId,input.inputId,input.target.messageThreadRootId,input.target.messageThreadRequestId),...(attachments.length?{attachments}:{})};
        const payload=JSON.stringify({address,text:input.text,after:[],requestedEffect:'work',thread:input.target.root,forwardedReply:{inboxInputId:input.inputId,topicId:input.target.topicId,
          ...(input.target.messageThreadRootId?{messageThreadRootId:input.target.messageThreadRootId}:{}),...(input.target.messageThreadRequestId?{messageThreadRequestId:input.target.messageThreadRequestId}:{})},promptAnswer:true,...(attachments.length?{attachments}:{})});
        db.transaction(()=>{
            db.query(`INSERT INTO session_communication_requests(request_id,source_channel,source_message_ts,source_turn_id,source_session_id,source_root_ts,action_id,
    target_session_id,target_channel,target_root_ts,payload_json,payload_hash,due_at_ms,created_at_ms,source_input_id,target_input_id,thread_root_input_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                .run(id,null,null,standIn.id,input.inbox.id,null,actionId,target.id,null,null,payload,hash(payload),now+PROMPT_ANSWER_REMINDER_MS,now,input.inputId,`request:${id}`,input.target.root);
            retainSessionInput({id:`request:${id}`,sessionId:target.id,scope:`session:${input.inputId}`,actionId:`request:${id}`,kind:'input',origin:'agent',payload:firstInput,sourceInputId:input.inputId,requestId:id});
            const operation=retainSessionInput({sessionId:input.inbox.id,scope:`communication:${input.inputId}`,actionId,kind:'request',origin,
                payload:{text:input.text,sourceInputId:input.inputId,targetSessionId:`concierge:${target.id}`,targetAddress:address,requestedEffect:'work',thread:input.target.root,forwardedReply:true},
                // The receipt names its request and his message, as every other ask does, so thnkr.ing draws
                // this hand-off once, on the route card, instead of a second card beside it (2026-11-04).
                sourceInputId:input.inputId,requestId:id});
            recordSessionEvent({eventId:`request:${id}`,sessionId:input.inbox.id,inputId:operation.input.id,kind:'request',payload:{requestId:id,targetSessionId:`concierge:${target.id}`}});
            if(origin==='human')linkForwardedReplyWork(input.target.topicId,id);
        })();
        log('info','inbox_reply_forwarded',{request_id:id,input_id:input.inputId,target_session_id:target.id,topic_id:input.target.topicId});
        this.wake();
        return id;
    }
    /**
     * His message in a thread, carried to one session that follows the thread (thread-followers.ts).
     * Same request machinery as forwardReply, with three differences: it is informational, nobody
     * waits on it (no prompt-answer clock, no route card, his message's receipt stays with whoever
     * he addressed), and the follower may close it with a silent final that posts nothing. The
     * action ID names his message and the follower, so a retry or restart creates nothing twice.
     * A follower that cannot take work right now is skipped and logged: his message never fails
     * because a follower is paused or archived.
     */
    forwardToFollower(input:{inbox:SessionRow;inputId:string;follower:{sessionId:string;local:number|null;peer:{peer:string;address:string}|null};
        topicId:string;topicTitle:string|null;root:string;messageThreadRootId?:string;text:string;attachments?:string[]}):string|null {
        if(this.stopped)throw new Error('Session communication is not accepting requests.');
        const actionId=`follow:${input.inputId}:${input.follower.sessionId}`;
        const existing=db.query('SELECT request_id FROM session_communication_requests WHERE source_input_id=? AND action_id=?').get(input.inputId,actionId) as {request_id:string}|null
            ??db.query('SELECT request_id FROM session_peer_requests WHERE source_input_id=? AND action_id=?').get(input.inputId,actionId) as {request_id:string}|null;
        if(existing)return existing.request_id;
        const attachments=input.attachments?.length?input.attachments:[];
        const standIn=db.query('SELECT id FROM turns WHERE session_id=? ORDER BY id DESC LIMIT 1').get(input.inbox.id) as {id:number}|null;
        if(!standIn){log('warn','thread_follower_skipped',{input_id:input.inputId,follower:input.follower.sessionId,reason:'inbox_has_no_turn'});return null;}
        const forwardedReply={inboxInputId:input.inputId,topicId:input.topicId,follower:true,...(input.messageThreadRootId?{messageThreadRootId:input.messageThreadRootId}:{})};
        const framing=(requestId:string)=>followerFraming({requestId,text:input.text,topicId:input.topicId,topicTitle:input.topicTitle});
        if(input.follower.peer) {
            const {peer,address}=input.follower.peer;
            const id=peerRequestId(input.inputId,actionId);
            if(this.forwarding.has(id))return id;
            this.forwarding.add(id);
            void this.peers().ask({session:input.inbox.id,turn:standIn.id,inputId:input.inputId},{peer,action_id:actionId,address,text:input.text,requestedEffect:'informational',
                ...(attachments.length?{attachments}:{}),threadRoot:input.root,framing,forwardedReply})
              .then(receipt=>log('info','thread_follower_forwarded',{request_id:id,input_id:input.inputId,peer,target_address:address,topic_id:input.topicId,queued:receipt.status==='queued_offline'}))
              .catch(error=>log('warn','thread_follower_forward_failed',{request_id:id,input_id:input.inputId,peer,error:String((error as Error)?.message??error).slice(0,300)}))
              .finally(()=>this.forwarding.delete(id));
            return id;
        }
        const target=input.follower.local!==null?getSessionById(input.follower.local):null;
        const refusal=!target?'unknown_session':!this.dependencies.owner.canReceiveAgentWork(target)?(this.dependencies.owner.canSendReason(target)??'cannot_take_work'):null;
        if(refusal){log('info','thread_follower_skipped',{input_id:input.inputId,follower:input.follower.sessionId,reason:String(refusal).slice(0,200)});return null;}
        try{this.dependencies.owner.assertNewSessionInput(target!);}
        catch(error){log('info','thread_follower_skipped',{input_id:input.inputId,follower:input.follower.sessionId,reason:String((error as Error)?.message??error).slice(0,200)});return null;}
        const id=randomUUID(),now=this.now();
        const address=sessionAddress(target!);
        const payload=JSON.stringify({address,text:input.text,after:[],requestedEffect:'informational',thread:input.root,forwardedReply,follower:true,promptAnswer:false,...(attachments.length?{attachments}:{})});
        db.transaction(()=>{
            db.query(`INSERT INTO session_communication_requests(request_id,source_channel,source_message_ts,source_turn_id,source_session_id,source_root_ts,action_id,
    target_session_id,target_channel,target_root_ts,payload_json,payload_hash,due_at_ms,created_at_ms,source_input_id,target_input_id,thread_root_input_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
                .run(id,null,null,standIn.id,input.inbox.id,null,actionId,target!.id,null,null,payload,hash(payload),now+STILL_WAITING_AFTER_MS,now,input.inputId,`request:${id}`,input.root);
            retainSessionInput({id:`request:${id}`,sessionId:target!.id,scope:`session:${input.inputId}`,actionId:`request:${id}`,kind:'input',origin:'agent',
                payload:{text:framing(id),...(attachments.length?{attachments}:{})},sourceInputId:input.inputId,requestId:id});
        })();
        log('info','thread_follower_forwarded',{request_id:id,input_id:input.inputId,target_session_id:target!.id,topic_id:input.topicId});
        this.wake();
        return id;
    }
    async forwardContext(input:{inbox:SessionRow;inputId:string;target:{peer:{peer:string;address:string};sessionId:string};payload:Record<string,any>}):Promise<unknown> {
        if(this.stopped)throw new Error('Session communication is not accepting context.');
        const accepted=getAcceptedSessionInput(input.inputId);
        if(!accepted||accepted.session_id!==input.inbox.id)throw new Error('The saved context must name its accepted source input.');
        const owner=this.dependencies.owner!;
        const attachmentIds=Array.isArray(input.payload.attachments)?input.payload.attachments as string[]:[];
        const files=attachmentIds.map(id=>{const {id:_id,...file}=owner.attachment(id);return file;});
        const contextPayload={...input.payload,attachments:[],attachmentSourceIds:attachmentIds};
        const actionId=`forward-context:${input.inputId}`;
        const receipt=await this.peers().ask({session:input.inbox.id,turn:accepted.turn_id,inputId:input.inputId},{
            peer:input.target.peer.peer,address:input.target.peer.address,action_id:actionId,
            text:String(input.payload.text??''),responseMode:'context',contextPayload,files,
        });
        db.query("UPDATE session_inputs SET receipt_json=json_remove(receipt_json,'$.contextForward'),updated_at=CURRENT_TIMESTAMP WHERE id=?").run(input.inputId);
        return receipt;
    }
    /** Post every fresh reply for a named Inbox thread, independently of its effect scope. */
    private threadAnswer(request:RequestRow,event:EventRow,declared:any):{root:string;forwarded:{inboxInputId:string}|null;inboxSessionId:number}|null {
        const thread=this.answerThread(request);
        // Pending old returns use the same post identity when custody moves to the thread.
        const agentReply=((event.kind==='progress'&&!!declared.source)||event.kind==='final'||event.kind==='overdue');
        return thread&&(thread.forwarded||agentReply)?thread:null;
    }
    /** The Inbox thread this request's agent replies are posted into, if any. */
    private answerThread(request:RequestRow):{root:string;forwarded:{inboxInputId:string}|null;inboxSessionId:number}|null {
        if(!request.source_input_id)return null;
        const payload=JSON.parse(request.payload_json);
        const forwarded=payload.forwardedReply;
        if(forwarded&&typeof forwarded.inboxInputId==='string'){
            const route=messageRouteForSource(forwarded.inboxInputId);
            if(route&&'sessionId' in route)return null;
            return {root:route&&'topicId' in route?route.messageId:request.thread_root_input_id??request.source_input_id,forwarded,inboxSessionId:request.source_session_id};
        }
        const inbox=this.threadInbox(request);
        const root=inboxRequestRoot(db,request.request_id,request.thread_root_input_id??payload.routedFrom?.root??null);
        if(!root||!inbox||!topicOfRoot(root))return null;
        return {root,forwarded:null,inboxSessionId:inbox.id};
    }
    /** The Inbox session an answer is filed under: the sender when it is the Inbox, else the Inbox a worker's banked request named a thread of. */
    private threadInbox(request:RequestRow):SessionRow|null {
        const source=getSessionById(request.source_session_id);
        if(source&&sessionMetadata(source).inbox)return source;
        return request.thread_root_input_id&&JSON.parse(request.payload_json).workerThread===true?inboxSession():null;
    }
    /**
     * He stopped the run working for one of his threads: the thread gets a quiet service line and
     * nothing wakes the router or files anything for him. On 2026-10-08 the bare "ended with
     * cancelled" return made the router post and file a reading item, and he was notified about
     * an agent he had just stopped. A forwarded reply of his is marked cancelled, not stalled.
     */
    private postHisStop(request:RequestRow,event:EventRow,declared:any):boolean {
        // A follower's request was never what his message waits on: stopping its run ends it quietly.
        if(JSON.parse(request.payload_json).follower)return true;
        const forwarded=JSON.parse(request.payload_json).forwardedReply;
        const route=forwarded?.inboxInputId?messageRouteForSource(forwarded.inboxInputId):null;
        if(route&&'sessionId' in route)return false;
        const inbox=this.threadInbox(request);
        const routedFrom=JSON.parse(request.payload_json).routedFrom;
        const root=route&&'topicId' in route?route.messageId:inboxRequestRoot(db,request.request_id,request.thread_root_input_id??routedFrom?.root??(forwarded?request.source_input_id:null));
        if(!root||!inbox||!topicOfRoot(root))return false;
        const responder=getSessionById(request.target_session_id);
        const title=responder?sessionMetadata(responder).title??null:null;
        postAgentAnswer({inboxSessionId:inbox.id,eventId:event.event_id,requestId:request.request_id,root,
            inboxInputId:forwarded?.inboxInputId??routedFrom?.messageId??root,respondingSessionId:`concierge:${request.target_session_id}`,respondingTitle:title,
            text:`You stopped ${title?`“${title}”`:'this agent'} at ${noticeTime(db,declared.output.stoppedAtMs)}; its work on this ended there.`,
            attachments:[],stalled:true,final:true,workDisposition:null,hisInputId:null,quiet:'Stopped by Tejas',
            messageThreadRootId:typeof forwarded?.messageThreadRootId==='string'?forwarded.messageThreadRootId:null});
        if(forwarded?.inboxInputId)db.query('UPDATE session_inputs SET receipt_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
            .run(JSON.stringify({state:'canceled',forwardedTo:{sessionId:`concierge:${request.target_session_id}`,requestId:request.request_id},stoppedBy:'tejas'}),forwarded.inboxInputId);
        log('info','his_stop_posted_to_thread',{request_id:request.request_id,thread:root});
        return true;
    }
    private postThreadAnswer(request:RequestRow,event:EventRow,declared:any,thread:{root:string;forwarded:{inboxInputId:string}|null;inboxSessionId:number},reconcileNotification=false) {
        const responder=getSessionById(request.target_session_id);
        const requestPayload=JSON.parse(request.payload_json);
        const forwarded=requestPayload.forwardedReply;
        postAgentAnswer({inboxSessionId:thread.inboxSessionId,eventId:event.event_id,requestId:request.request_id,root:thread.root,
            inboxInputId:thread.forwarded?.inboxInputId??requestPayload.routedFrom?.messageId??thread.root,respondingSessionId:`concierge:${request.target_session_id}`,
            respondingTitle:responder?sessionMetadata(responder).title??null:null,text:String(declared.replyBody??declared.text??''),todoId:typeof declared.todoId==='string'?declared.todoId:null,
            attachments:Array.isArray(declared.attachments)?declared.attachments as string[]:[],
            stalled:declared.resumed!==true&&(event.kind==='overdue'||!!declared.stalled||(!declared.source&&declared.outcome!=='answered')),final:event.kind==='final',
            answersQuestion:declared.answersQuestion===true,workDisposition:declared.workDisposition??null,closingLine:declared.closingLine??null,
            answerGroup:declared.answerGroup??null,summary:typeof declared.summary==='string'?declared.summary:null,
            answerSource:declared.source?.input_id&&declared.source?.run_id
                ?{inputId:declared.source.input_id,runId:declared.source.run_id}:null,
            noticeGroup:typeof declared.noticeGroup==='string'?declared.noticeGroup:null,
            hisInputId:thread.forwarded&&!requestPayload.follower?request.source_input_id:null,quiet:typeof declared.quiet==='string'?declared.quiet:null,notify:declared.notify===true,
            informational:JSON.parse(request.payload_json).requestedEffect==='informational',
            messageThreadRootId:typeof forwarded?.messageThreadRootId==='string'?forwarded.messageThreadRootId:null,
            alsoMainThread:declared.alsoMainThread===true,reconcileNotification});
    }
    /** Resume only the notification already authorized by an exact accepted final, not completion. */
    reconcileReplyNotification(input:{source:CommunicationSource;action_id:string;request_id:string;event_id:string}) {
        if(this.stopped)throw new Error('Session communication is not accepting replies.');
        const actor=this.fenced(this.actor(input.source));action(input.action_id);
        const request=this.row(input.request_id);
        if(!actor.inputId||request.target_session_id!==actor.session||this.authority(actor).scope!=='work')
            throw new Error('Notification reconciliation requires the exact recipient session and live work authority.');
        if(request.outcome!=='answered'||!request.result_json||JSON.parse(request.result_json).event_id!==input.event_id)
            throw new Error('Notification reconciliation requires this request\'s current accepted completed reply.');
        const event=db.query(`SELECT * FROM session_communication_events WHERE event_id=? AND request_id=?
            AND kind='final' AND superseded_by_event_id IS NULL`).get(input.event_id,input.request_id) as EventRow|null;
        const payload=event?JSON.parse(event.payload_json):null;
        if(!event||!payload.final||!payload.notify||payload.workDisposition!=='completed'
            ||payload.responding_session_id!==`concierge:${actor.session}`)
            throw new Error('Name the exact accepted checked final that already requested this notification.');
        const source=getAcceptedSessionInput(payload.source?.input_id??''),execution=source?readInputExecution(source):null;
        const session=getSessionById(actor.session)!;
        if(!source||source.session_id!==actor.session||(!humanAuthored(source)&&sessionInputProvenance(source)?.effectScope!=='work')
            ||!execution?.turn||nativeRunId(execution.turn.id)!==payload.source?.run_id
            ||execution.turn.stop_requested_at||execution.turn.status==='cancelled'||request.outcome==='canceled'
            ||session.status==='archived'||sessionMetadata(session).suspended)
            throw new Error('The original reply source is unproven or held by Stop, pause or archive.');
        const upkeep=db.query(`SELECT json_extract(payload_json,'$.postId') AS postId
            FROM session_owner_events WHERE event_id=? AND session_id=?`).get(`answer-upkeep:${event.event_id}`,this.threadInbox(request)?.id??request.source_session_id) as {postId:string}|null;
        if(!upkeep?.postId||!db.query("SELECT 1 FROM session_owner_events WHERE event_id=? AND session_id=? AND kind='post'").get(upkeep.postId,this.threadInbox(request)?.id??request.source_session_id))
            throw new Error('The accepted final has no completed retained answer post to reconcile.');
        const operation=db.transaction(()=>{
            const saved=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,
                kind:'action',origin:'agent',payload:{kind:'reply-notification-reconciliation',responseMode:'context',requestId:request.request_id,
                    eventId:event.event_id,postId:upkeep.postId,originalSource:payload.source},sourceInputId:actor.inputId!,sourceRunId:nativeRunId(actor.turn),requestId:request.request_id});
            if(!saved.duplicate)db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({state:'accepted'}),saved.input.id);
            return saved.input;
        })();
        // Uses the stored reply and original post identity; caller supplies neither replacement words
        // nor a disposition. Fresh requirement reads remain mandatory for the still-owed siblings.
        const thread=this.answerThread(request);
        if(!thread)throw new Error('The accepted final has no retained Inbox thread.');
        notifyFiledAgentAnswer({inboxSessionId:request.source_session_id,root:thread.root,postId:upkeep.postId,
            eventId:event.event_id,requestId:request.request_id,respondingSessionId:payload.responding_session_id,
            notify:true,answerSource:{inputId:payload.source.input_id,runId:payload.source.run_id},checkedCompletionEventId:event.event_id});
        const recorded=messageAlreadyNotified(request.source_session_id,upkeep.postId);
        const receipt={state:recorded?'completed':'accepted',operationId:operation.id,requestId:request.request_id,
            replyEventId:event.event_id,postId:upkeep.postId,notificationRecorded:recorded};
        db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify(receipt),operation.id);
        if(!recorded)throw new Error('The accepted answer remains retained; notification policy has not admitted its requested notification.');
        return receipt;
    }
    /** An accepted reply owns its original trusted requirement read for exact retries. */
    retainedReplyRequirements(input: {source?:CommunicationSource;action_id?:string;request_id?:string}): RequirementState | null | undefined {
        const source = input.source;
        if (!source?.input_id || !source.run_id || source.channel_id || source.message_ts || !input.action_id || !input.request_id)
            return undefined;
        const accepted = getAcceptedSessionInput(source.input_id);
        const event = db.query('SELECT * FROM session_communication_events WHERE action_key=?')
            .get(JSON.stringify(['input',source.input_id,input.action_id])) as EventRow|null;
        if (!accepted || !event || event.request_id !== input.request_id) return undefined;
        const payload = JSON.parse(event.payload_json);
        if (payload.source?.input_id !== source.input_id || payload.source?.run_id !== source.run_id
            || payload.responding_session_id !== `concierge:${accepted.session_id}` || !Object.hasOwn(payload,'requirementsState'))
            return undefined;
        return payload.requirementsState as RequirementState | null;
    }
    /** Retain the whole native command before admitting any of its individual replies. */
    async replyGroup(input: Parameters<SessionCommunicationCoordinator['reply']>[0] & {also: string[]},
        deliver: (child: Parameters<SessionCommunicationCoordinator['reply']>[0]) => Promise<unknown>) {
        if (!Array.isArray(input.also) || !input.also.length || !input.final)
            throw new Error('--also requires a final reply and at least one additional request.');
        const {also, ...first} = input;
        const ids = [first.request_id, ...also];
        if (ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length)
            throw new Error('Grouped replies require distinct request IDs.');
        const sourceInput = first.source?.input_id && getAcceptedSessionInput(first.source.input_id);
        if (!sourceInput || !first.source.run_id || first.source.channel_id || first.source.message_ts)
            throw new Error('Grouped replies require an exact native source input and run.');
        action(first.action_id);
        const group = JSON.stringify([first.source, first.action_id]);
        const local = ids.map(id => this.local(id));
        if (local.some(Boolean) && !local.every(Boolean))
            throw new Error('Grouped replies cannot mix local and remote requests.');
        // Preserve the existing peer and external behavior; only local native requests have the
        // owner-side group custody and requester authority available here.
        if (!local.some(Boolean)) {
            const answers: unknown[] = [];
            for (const [index, requestId] of ids.entries())
                answers.push(await deliver({...first, request_id:requestId, action_id:index===0?first.action_id:`reply_${createHash('sha256').update(first.action_id).update('\0').update(requestId).digest('hex').slice(0,40)}`, answer_group:group}));
            return answers;
        }
        const rows = ids.map(id => this.row(id));
        if (rows.some(row => row.source_session_id !== rows[0]!.source_session_id
            || row.target_session_id !== sourceInput.session_id || !row.source_input_id || !row.target_input_id || !this.binding(row)?.turn_id))
            throw new Error('Grouped replies require the same requester and the exact recipient session for every request.');
        // Existing legacy children may have been accepted before the command was interrupted.
        // Do not let a later command silently omit one of those already grouped children.
        const priorChildren = db.query(`SELECT request_id FROM session_communication_events
            WHERE request_id IN (SELECT request_id FROM session_communication_requests WHERE target_session_id=?)
              AND json_extract(payload_json,'$.answerGroup')=? AND superseded_by_event_id IS NULL`)
            .all(sourceInput.session_id,group) as {request_id:string}[];
        if (priorChildren.some(child => !ids.includes(child.request_id)))
            throw new Error('Idempotency conflict: grouped reply omits an accepted child.');
        const scope = `communication-group:${sourceInput.id}`;
        const previous = db.query('SELECT * FROM session_inputs WHERE scope=? AND action_id=?').get(scope,first.action_id) as AcceptedSessionInput|null;
        if (previous) {
            const saved = JSON.parse(previous.payload_json);
            if (previous.session_id !== sourceInput.session_id || previous.source_input_id !== sourceInput.id
                || previous.source_run_id !== first.source.run_id || previous.request_id !== first.request_id
                || previous.kind !== 'reply-group' || stablePayload(saved.command) !== stablePayload({...first,also}))
                throw new Error('Idempotency conflict: grouped reply command or source changed.');
        } else this.fenced(this.actor(first.source));
        // Upload first under a group-specific identity; retain both exact carried bytes and the
        // resolved custody IDs in the immutable command, before any child can be acknowledged.
        const custody = previous
            ? [...(first.attachments ?? []), ...(this.retainedFileCustody(sourceInput.id, first.action_id, 'reply-group-file', files(first.files)) ?? (()=>{throw new Error('Idempotency conflict: grouped file custody changed.');})())]
            : this.retainAttachments(sourceInput.id, first.action_id, 'reply-group-file', first);
        const operation = db.transaction(() => {
            const retained=retainSessionInput({sessionId:sourceInput.session_id,scope,actionId:first.action_id,kind:'reply-group',origin:'agent',
                payload:{responseMode:'context',command:{...first,also},custody},sourceInputId:sourceInput.id,sourceRunId:first.source.run_id,requestId:first.request_id});
            if (!retained.duplicate) db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?')
                .run(JSON.stringify({state:'accepted',requestIds:ids,acceptedChildIds:[],failure:null}),retained.input.id);
            return retained.input;
        })();
        const childAction=(index:number,requestId:string)=>index===0?first.action_id:`reply_${createHash('sha256').update(first.action_id).update('\0').update(requestId).digest('hex').slice(0,40)}`;
        const acceptedChildren=()=>ids.filter((requestId,index)=>{
            const event=db.query('SELECT request_id,payload_json FROM session_communication_events WHERE action_key=?')
                .get(JSON.stringify(['input',sourceInput.id,childAction(index,requestId)])) as {request_id:string;payload_json:string}|null;
            if (!event || event.request_id!==requestId) return false;
            const payload=JSON.parse(event.payload_json);
            return payload.answerGroup===group && payload.source?.input_id===sourceInput.id && payload.source?.run_id===first.source.run_id;
        });
        const updateReceipt=(state:'accepted'|'completed',failure:{requestId:string;error:string}|null)=>{
            const current=getAcceptedSessionInput(operation.id);
            const old=current?.receipt_json?JSON.parse(current.receipt_json):null;
            // A failed later inspection cannot undo a previously completed group.
            const completed=old?.state==='completed' || state==='completed';
            db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({state:completed?'completed':'accepted',
                requestIds:ids,acceptedChildIds:acceptedChildren(),failure:completed?null:failure}),operation.id);
        };
        updateReceipt('accepted',null);
        const answers: unknown[] = [];
        for (const [index, requestId] of ids.entries()) {
            try {
                const answer=await deliver({...first,request_id:requestId,action_id:childAction(index,requestId),answer_group:group});
                answers.push({...answer as object,group_operation_id:operation.id});
                updateReceipt('accepted',null);
            } catch (error) {
                updateReceipt('accepted',{requestId,error:error instanceof Error?error.message:String(error)});
                throw error;
            }
        }
        updateReceipt('completed',null);
        return answers;
    }
    /** A reply he wrote in a thread (or a marked agent test of one), held here or delivered from the server. */
    private forwardedThreadReply(requestId:string):boolean {
        const local=db.query('SELECT payload_json FROM session_communication_requests WHERE request_id=?').get(requestId) as {payload_json:string}|null;
        if(local)return !!JSON.parse(local.payload_json).forwardedReply;
        const peer=db.query('SELECT origin_provenance_json FROM session_peer_deliveries WHERE request_id=?').get(requestId) as {origin_provenance_json:string|null}|null;
        return !!peer&&!!JSON.parse(peer.origin_provenance_json??'{}').forwardedIntent?.forwardedReply;
    }
    /** A request carrying his thread message to a session that follows the thread, held here or delivered from the server. */
    private followerRequest(requestId:string):boolean {
        const local=db.query('SELECT payload_json FROM session_communication_requests WHERE request_id=?').get(requestId) as {payload_json:string}|null;
        if(local)return JSON.parse(local.payload_json).follower===true;
        const peer=db.query('SELECT origin_provenance_json FROM session_peer_deliveries WHERE request_id=?').get(requestId) as {origin_provenance_json:string|null}|null;
        return !!peer&&JSON.parse(peer.origin_provenance_json??'{}').forwardedIntent?.forwardedReply?.follower===true;
    }
    /** Whether this session already answered the request, so a closing final needs no new fit declaration. */
    private answeredBefore(requestId:string):boolean {
        return !!db.query(`SELECT 1 FROM session_communication_events WHERE request_id=?
              AND (kind='final' OR kind='progress' AND json_extract(payload_json,'$.answersQuestion')=1)
            UNION ALL SELECT 1 FROM session_peer_replies WHERE request_id=? AND status NOT IN ('refused','refused_unreturned')
              AND (kind='final' OR kind='progress' AND json_extract(payload_json,'$.answersQuestion')=1)`).get(requestId,requestId);
    }
    private readonly renewalDesktopReads=new Map<string,Promise<{desktop:unknown;observedAt:string}>>();

    private renewalReplyRequest(requestId: string) {
        const request=db.query(`SELECT target_session_id,target_input_id,action_id AS local_action,outcome IS NULL AS open
            FROM session_external_requests WHERE request_id=? AND agent_name='signin-renewal' AND requested_effect='work'
            UNION ALL SELECT target_session_id,target_input_id,NULL,closed_at_ms IS NULL
              AND NOT EXISTS (SELECT 1 FROM session_peer_replies WHERE request_id=d.request_id AND kind='final' AND status NOT IN ('refused','refused_unreturned'))
            FROM session_peer_deliveries d WHERE request_id=? AND requested_effect='work'
              AND json_extract(origin_provenance_json,'$.machineNeed.kind')='provider-renewal'`)
            .get(requestId,requestId) as {target_session_id:number;target_input_id:string;local_action:string|null;open:number}|null;
        if(!request)return null;
        if(request.local_action){
            const notices=db.query("SELECT key FROM repair_notices WHERE kind IN ('claude_signin_expired','codex_signin_expired')")
                .all() as {key:string}[];
            if(!notices.some(notice=>signInWorkerActionId(notice.key)===request.local_action))return null;
        }
        return request;
    }

    reply(input: Parameters<SessionCommunicationCoordinator['recordReply']>[0], grouped = false) {
        const safeError=input.final&&input.workDisposition==='failed'?sanitizePreauthError(input.text):null;
        const request=safeError?this.renewalReplyRequest(input.request_id):null;
        if(!safeError||!request)return this.recordReply(input,grouped);
        const safe={...input,text:safeError,summary:undefined,before:undefined,evidence:undefined,files:undefined,attachments:undefined};
        if(this.stopped||process.platform!=='darwin'||!request.open||input.hand_back||input.to_inbox||input.only_he_can)
            return this.recordReply(safe,grouped);
        const actor=this.fenced(this.actor(input.source));
        const target=getAcceptedSessionInput(request.target_input_id);
        if(actor.session!==request.target_session_id||!target||!actor.inputId||readInputExecution(target).turn?.id!==actor.turn)
            return this.recordReply(safe,grouped);
        const identity={requestId:input.request_id,inputId:actor.inputId,runId:nativeRunId(actor.turn)};
        const key=JSON.stringify([identity.requestId,identity.runId]);
        const existing=this.renewalDesktopReads.get(key);
        const observedAt=new Date(this.now()).toISOString();
        const observation=existing??readRenewalDesktop().then(desktop=>({desktop,observedAt}));
        if(!existing)this.renewalDesktopReads.set(key,observation);
        return observation.then(read=>this.recordReply(safe,grouped,renewalDiagnostic(input.text,read.desktop,{...identity,observedAt:read.observedAt})))
            .finally(()=>{ if(this.renewalDesktopReads.get(key)===observation)this.renewalDesktopReads.delete(key); });
    }

    private recordReply(input: {
        source: CommunicationSource;
        action_id: string;
        request_id: string;
        text: string;
        final: boolean;
        answers_question?: boolean;
        workDisposition?: WorkDisposition;
        openChatGptIds?:string[];
        evidence?:unknown[];
        attachments?:string[];
        files?:AttachedFile[];
        his_words?:string;
        why_not_answered?:string;
        only_he_can?:string;
        /** The to-do of his this question is about, or "none"; its state is read from thnkr.ing before this runs. */
        todo?:string;
        todo_checked?:TodoState|null|'unavailable';
        decision_id?:string;
        approval_action?:string;
        checked?:string;
        not_checked?:string;
        /** The replier's claim that the reply is only an answer and nothing was changed: what it rests on. */
        nothing_changed?:string;
        all_done?:boolean;
        /** The receiving session's push-back: not-my-subject or too-loaded, with a failed disposition. */
        hand_back?:string;
        /** His thread reply is not this session's work: pass it to the Inbox router to route. */
        to_inbox?:boolean;
        /** Close a follower request (a thread this session follows) without posting anything. */
        silent?:boolean;
        /** What of this session's own work his thread reply is about; required on the answer to one. */
        mine?:string;
        /** One line saying what the reply says, shown before its body to the asker and on the Lab page. */
        summary?:string;
        /** Original final body, separate from the mandatory completion evidence. */
        reply_body?:string;
        answer_group?:string;
        /** Why Tejas need not read this completed answer: it is posted in his thread but filed for nobody. */
        quiet_because?:string;
        notify?:boolean;
        also_main_thread?:boolean;
        waiting_on_watch?:string;
        /** What earlier agents did on this problem and how this approach differs; required on the first reply to a request that came with earlier work. */
        before?:string;
        /** The request's requirement records, read from thnkr.ing by the route; never taken from a caller. */
        requirements_state?:RequirementState|null;
    }, grouped = false, diagnostic?: RenewalDiagnostic) {
        if (!grouped && input.source?.input_id) {
            const sourceInput = getAcceptedSessionInput(input.source.input_id);
            if (sourceInput) {
                const groups = db.query(`SELECT action_id FROM session_inputs
                    WHERE scope=? AND kind='reply-group' AND (action_id=? OR EXISTS
                    (SELECT 1 FROM json_each(session_inputs.payload_json,'$.command.also') WHERE value=?))`)
                    .all(`communication-group:${sourceInput.id}`,input.action_id,input.request_id) as {action_id:string}[];
                if (groups.some(group => group.action_id === input.action_id ||
                    `reply_${createHash('sha256').update(group.action_id).update('\0').update(input.request_id).digest('hex').slice(0,40)}` === input.action_id))
                    throw new Error('Idempotency conflict: retry the complete grouped reply.');
            }
        }
        if (this.stopped)
            throw new Error('Session communication is not accepting replies.');
        if(input.summary!==undefined)input={...input,summary:oneLineSummary(input.summary)};
        if(input.summary?.trim()&&!saysSomething(input.summary))throw new Error('--summary needs words: one line saying what this reply is.');
        // His thread reply reaches whichever session works in that thread, so the session first says
        // whether it is its own work: it answers with --mine, or passes it to the Inbox router with
        // --to-inbox. The owner holds that choice; an instruction alone was forgotten (2026-11-22).
        const forwardedThread=this.forwardedThreadReply(input.request_id);
        const toInbox=input.to_inbox===true;
        // A follower hears every message he writes in a thread it follows and answers only what
        // touches its own work, so it closes the rest without a word in the thread (thread-followers.ts).
        // A bodyless final on a follower request is the same silent close, from this machine or a Mac.
        const silent=input.silent===true||(input.final&&!input.text.trim()&&!input.attachments?.length&&!input.files?.length
            &&!toInbox&&input.workDisposition===undefined&&this.followerRequest(input.request_id));
        if(input.silent===true){
            if(!this.followerRequest(input.request_id))
                throw new Error('--silent closes only a request from a thread you follow (it carries his message to a follower). Nobody waits on a follower request, so it may close without a word; this request is not one, so close it with an ordinary final reply.');
            if(!input.final||toInbox||input.hand_back!==undefined||input.mine!==undefined||input.notify||input.workDisposition!==undefined
              ||input.answers_question||input.also_main_thread||input.attachments?.length||input.files?.length)
                throw new Error('--silent is a final reply on its own with --summary: no --partial, --work-disposition, --to-inbox, --hand-back, --mine, --notify or files.');
            if(input.text.trim())throw new Error('--silent posts nothing in the thread; put the one line in --summary, or answer first with --partial --answers-question.');
            if(!input.summary?.trim())throw new Error('--silent needs --summary "<one line: what you answered, or why it is not about your work>".');
        }
        if(toInbox){
            if(!forwardedThread)throw new Error('--to-inbox passes a reply Tejas wrote in a thread to the Inbox router; this request is not one. For other work that is not yours, reply --work-disposition failed --hand-back not-my-subject.');
            if(!input.final||input.hand_back!==undefined||input.mine!==undefined||(input.workDisposition!==undefined&&input.workDisposition!=='completed'))
                throw new Error('--to-inbox is a final reply on its own: no --partial, --work-disposition, --hand-back or --mine.');
            if(!saysSomething(input.text))throw new Error('--to-inbox needs one line after -- saying what the message is about and why it is not your work.');
            input={...input,workDisposition:'completed',hand_back:TO_INBOX,summary:input.summary??'Passed to the Inbox: not about this thread\'s work'};
        } else if(!silent&&forwardedThread&&(input.final||!input.notify&&input.answers_question)&&!saysSomething(input.mine??'')
            // A failure or a question to him is not an answer claimed as this session's own.
            &&!(input.final&&(input.workDisposition==='failed'||input.workDisposition==='needs_decision'))
            &&!this.answeredBefore(input.request_id)){
            throw new Error(`This message is a reply Tejas wrote in the thread you work in. Say whether it is your work before answering it. If it is about your work there, add --mine "<what of your work it is about>" to this reply. If it is not (a bug or question about Concierge, thnkr.ing or the system itself, or another subject), do not answer it: sessions reply ${input.request_id} --to-inbox -- "<what it is about and why it is not your work>" passes it to the Inbox router to route.`);
        }
        // What the requester, and through it Tejas, reads: a decision carries his words and why
        // they leave it open; completed work carries what was checked live. Folded into the words
        // so every path that carries a reply (a return, a peer, a digest) carries them too.
        const asksHim=input.his_words!==undefined||input.why_not_answered!==undefined||input.only_he_can!==undefined||input.todo!==undefined||input.decision_id!==undefined||input.approval_action!==undefined;
        const resolutionInput=input.source?.input_id?getAcceptedSessionInput(input.source.input_id):null;
        const heldResolution=resolutionInput?heldMessageBinding(db,resolutionInput):null;
        if((input.workDisposition==='needs_decision'||asksHim)&&heldResolution&&heldResolution.snapshot.resolutionKind!=='human-choice')
            throw new Error('FEATURE_RESOLUTION_REPAIR_REQUIRED: this retained resolution belongs to repair.');
        // "Could not finish" that names what only he can do is waiting on him, not finished: it is
        // recorded as the question it is, so it reaches his device. A failed reply files only a quiet
        // reading item, and that is how the Uber Eats agent's photo request reached nobody (2026-11-02).
        let convertedNotice:string|null=null;
        if(asksHim&&input.workDisposition==='failed'&&input.final&&input.hand_back===undefined){
            input={...input,workDisposition:'needs_decision'};
            convertedNotice='Recorded as needs_decision: a failed reply that names what only Tejas can do is a question to him, and it now reaches his device.';
        }
        if(asksHim&&input.workDisposition!=='needs_decision')
            throw new Error('Question fields belong to --work-disposition needs_decision.');
        const todoId=input.workDisposition==='needs_decision'?questionTodo(input):null;
        if((input.checked!==undefined||input.not_checked!==undefined||input.nothing_changed!==undefined||input.all_done!==undefined)&&input.workDisposition!=='completed')
            throw new Error('--checked, --not-checked, --nothing-changed and --all-done belong to --work-disposition completed.');
        // A request that came with earlier work on the same problem is answered first by saying what
        // that work was and how this approach differs (request-history.ts). Without it the earlier
        // findings sat in the request unread; with it the requester, and Tejas in his thread, see that
        // the agent started from them. A hand-back is exempt: it declines the work.
        const before=typeof input.before==='string'?input.before.trim().slice(0,4000):'';
        if(input.before!==undefined&&!saysSomething(before))throw new Error('--before needs words: what earlier agents did on this problem and how your approach differs.');
        if(!before&&input.hand_back===undefined) {
            const asked=db.query('SELECT payload_json FROM session_communication_requests WHERE request_id=?').get(input.request_id) as {payload_json:string}|null;
            const history=asked?JSON.parse(asked.payload_json).history:null;
            if(history&&(history.requests||history.sessions||history.cases)
              &&!db.query("SELECT 1 FROM session_communication_events WHERE request_id=? AND kind IN ('progress','final')").get(input.request_id))
                throw new Error('This request came with WHAT CAME BEFORE: earlier work on the same problem. Your first reply must say what that work did and how your approach differs: add --before "<what came before and how this differs>" to this reply.');
        }
        // Closing is the record's verdict, not the builder's: a completed reply on work that carries
        // requirement records is refused until thnkr.ing says every record is closable (Tejas,
        // 2026-11-16). Unreadable records refuse too: a closed task must never rest on a guess.
        if(input.final&&input.workDisposition==='completed'&&input.requirements_state&&!toInbox){
            const refusal=closingRefusal(input.requirements_state);
            if(refusal)throw new Error(refusal);
            const lines=outcomeLines(input.requirements_state);
            if(lines)input={...input,text:`${input.text.trim()?`${input.text.trim()}\n\n`:''}${lines}`};
        }
        if(before)input={...input,before,text:withBefore(before,input.text)};
        // A pass to the Inbox shows him one line in his thread; the router reads the reason itself.
        if(input.final)input={...input,reply_body:toInbox?toInboxThreadLine(input.text):input.text};
        // An answer is never refused for how it was marked: a flag that does not fit is dropped,
        // the reply is recorded as written, and the worker is told why in its receipt. Refusing
        // it left an urgent answer to his question unmarked for hours (2026-10-21, request 39914136).
        let answerNotice:string|null=convertedNotice;
        const dropAnswerMark=(why:string)=>{answerNotice=why;input={...input,answers_question:false};};
        if(input.answers_question&&input.final)
            dropAnswerMark('--answers-question was ignored: a final reply already answers the request. Your reply was recorded.');
        else if(input.answers_question&&!input.text.trim())
            dropAnswerMark('--answers-question was ignored because the reply has no words. It was recorded as ordinary progress.');
        // Preserve the stored form of old actions for exact retries. No new partial can notify.
        // A final answer can request delivery independently of its verification evidence.
        // An informational final is complete without a work disposition; work finals are
        // checked for a valid disposition at admission below.
        const notifiedPartial=input.final===false&&input.notify===true;
        const completedFinal=input.final&&(input.workDisposition==='completed'||input.workDisposition===undefined);
        if(input.notify&&!((!input.final&&input.answers_question&&input.text.trim())||completedFinal)){
            input={...input,notify:false};
            if(input.final)answerNotice=(answerNotice?answerNotice+' ':'')+'--notify was ignored: only a completed final reply can request a separate notice.';
        }
        const noted=<T extends object>(receipt:T):T=>answerNotice?{...receipt,notice:answerNotice}:receipt;
        if(input.waiting_on_watch!==undefined){
            if(input.final)throw new Error('--waiting-on-watch belongs to a partial reply; the request stays open until the watched condition wakes you.');
            const source=getAcceptedSessionInput(input.source.input_id??'');
            const actionKey=JSON.stringify(['input',input.source.input_id,input.action_id]);
            const alreadyRecorded=!!db.query('SELECT 1 FROM session_communication_events WHERE action_key=?').get(actionKey)
                ||!!db.query('SELECT 1 FROM session_peer_replies WHERE action_key=?').get(actionKey)
                ||!!db.query('SELECT 1 FROM session_external_replies WHERE action_key=?').get(actionKey);
            const watch=source?db.query("SELECT session_id,state,delivery_state FROM watches WHERE watch_id=?").get(input.waiting_on_watch) as
                {session_id:number;state:string;delivery_state:string|null}|null:null;
            const knownRequest=!!db.query(`SELECT 1 FROM session_communication_requests WHERE request_id=?
                UNION ALL SELECT 1 FROM session_peer_deliveries WHERE request_id=?
                UNION ALL SELECT 1 FROM session_external_requests WHERE request_id=?`).get(input.request_id,input.request_id,input.request_id);
            if(!alreadyRecorded&&(!source||!watch||watch.session_id!==source.session_id||!knownRequest
                ||(!['accepted','observing'].includes(watch.state)&&watch.delivery_state!=='pending')))
                throw new Error('--waiting-on-watch needs an active watch owned by this agent.');
        }
        // A send that went exactly as he asked is not news (Tejas, 2026-10-09: "why do I need a
        // confirmation if it was sent? Just let me know if it was not sent")
        // [decision: sends-notify-only-on-failure]. Only completed work may be quiet: a failure or a
        // question is always his to read.
        const quiet=typeof input.quiet_because==='string'?input.quiet_because.trim().slice(0,2000):'';
        if(input.quiet_because!==undefined&&(!saysSomething(quiet)||input.workDisposition!=='completed'))
            throw new Error('--quiet-because goes with --work-disposition completed and says why he need not read it; a failed or needs_decision reply is always his to read.');
        if(input.hand_back!==undefined&&!toInbox) {
            if(input.workDisposition!=='failed')throw new Error('--hand-back goes with --work-disposition failed: the request returns to the requester to start fresh.');
            const replier=getAcceptedSessionInput(input.source.input_id??''),session=replier?getSessionById(replier.session_id):null;
            if(!session)throw new Error('--hand-back needs this session\'s exact native source.');
            // A peer session's local address means nothing to a requester on another machine.
            const viaPeer=!!(this.dependencies.peers&&!this.local(input.request_id)&&this.dependencies.peers.hasDelivery(input.request_id));
            input={...input,text:handBackText(input.hand_back,input.text,session,viaPeer?null:sessionAddress(session))};
        }
        const outsideRequest=!!db.query('SELECT 1 FROM session_external_requests WHERE request_id=?').get(input.request_id);
        // The summary opens his notice; the owner holds it, not only the command line.
        if(input.final&&input.workDisposition==='needs_decision'&&!outsideRequest&&!input.summary)
            throw new Error('A needs_decision reply leads with --summary "<one line: what he must decide and the result it depends on>"; it opens his phone notice.');
        if(input.workDisposition==='needs_decision'&&!outsideRequest)
            input={...input,text:questionForTejas({actorInputId:input.source.input_id??'',question:input.text,lead:input.summary,hisWords:input.his_words,whyNotAnswered:input.why_not_answered,onlyHeCan:input.only_he_can,decisionId:input.decision_id,approvalAction:input.approval_action})};
        else if(input.workDisposition==='completed'&&!toInbox)
            input={...input,reply_body:input.text,text:completionWithCheck({text:input.text,checked:input.checked,notChecked:input.not_checked,nothingChanged:input.nothing_changed,allDone:input.all_done})};
        if(input.final&&['failed','needs_decision'].includes(input.workDisposition??'')&&input.openChatGptIds?.length)
            input={...input,text:`${input.text}\n\nChatGPT answers still owed: ${input.openChatGptIds.join(', ')}. The exact questions remain open for recovery; this report does not close them.`};
        if(outsideRequest)
            return this.externalReply(input,notifiedPartial,diagnostic)!;
        const attached = !!(input.attachments?.length || files(input.files).length);
        const peers=this.dependencies.peers;
        if (peers && !this.local(input.request_id) && peers.hasDelivery(input.request_id)) {
            const reply={...(silent?{silent:true}:{}),action_id:input.action_id,request_id:input.request_id,text:input.text,replyBody:input.reply_body,answerGroup:input.answer_group,
                closingLine:input.final&&input.workDisposition?(toInbox?TO_INBOX_CLOSING:finalClosingLine(input.workDisposition,{checked:input.checked,notChecked:input.not_checked,nothingChanged:input.nothing_changed})):undefined,
                final:input.final,answersQuestion:input.answers_question,waitingOnWatch:input.waiting_on_watch,workDisposition:input.workDisposition,openChatGptIds:input.openChatGptIds,evidence:input.evidence,...(input.hand_back?{handBack:input.hand_back}:{}),...(quiet?{quiet}:{}),...(input.notify||notifiedPartial?{notify:true}:{}),...(input.also_main_thread?{alsoMainThread:true}:{})};
            const retryFor=(inputId:string,runId?:string)=>peers.retryReply({input_id:inputId,run_id:runId},reply,()=>{
                const retained=this.retainedFileCustody(inputId,input.action_id,"reply-file",files(input.files));
                return retained&&[...(input.attachments??[]),...retained];
            });
            // A lost response can be retried after the run ends, with the original reply and files.
            const nativeSource=input.source.input_id;
            const retry=nativeSource?retryFor(nativeSource,input.source.run_id):null;
            if(retry)return noted(retry);
            const actor=this.fenced(this.actor(input.source));
            action(input.action_id);
            const peer=this.peerActor(actor);
            // Older source addresses only resolve to an accepted input during actor admission.
            const resolvedRetry=nativeSource?null:retryFor(peer.inputId,nativeRunId(peer.turn));
            if(resolvedRetry)return noted(resolvedRetry);
            if(notifiedPartial)peers.refuseNotifiedPartial(peer,input.request_id,input.action_id);
            message(input.text,attached||!!(input.final&&!input.reply_body?.trim()));
            if(typeof input.final!=="boolean")throw new Error("Specify whether this is a final answer.");
            if(input.evidence!==undefined&&!Array.isArray(input.evidence))throw new Error("Evidence must be exact references.");
            const attachments=attached?this.retainAttachments(peer.inputId,input.action_id,"reply-file",input):[];
            return noted(peers.reply(peer,{...reply,attachments},diagnostic));
        }
        // Any request whose replies post into an Inbox thread can carry the answer to his question
        // there: a forwarded reply of his, and equally work the router sent for a question it
        // recorded in that thread. Elsewhere there is no thread to answer in.
        if(input.answers_question){
            const candidate=db.query('SELECT * FROM session_communication_requests WHERE request_id=?').get(input.request_id) as RequestRow|null;
            if(candidate&&!JSON.parse(candidate.payload_json).promptAnswer&&!this.answerThread(candidate))
                dropAnswerMark('--answers-question was ignored: this request does not post into an Inbox thread, so there is no question of his to answer there. Your reply was recorded as ordinary progress for the requester.');
        }
        // A lost socket response may be retried after the provider run ends. The
        // already committed reply is safe to inspect without requiring a live run.
        if (input.source.input_id && input.source.run_id) {
            const key = JSON.stringify(['input', input.source.input_id, input.action_id]);
            const prior = db.query('SELECT * FROM session_communication_events WHERE action_key=?').get(key) as EventRow | null;
            if (prior) {
                const payload = JSON.parse(prior.payload_json);
                const sourceInput = getAcceptedSessionInput(input.source.input_id);
                // Same words, same files, same order: the retained custody of this exact action
                // is read without uploading anything again.
                const retained = attached
                    ? this.retainedFileCustody(input.source.input_id, input.action_id, 'reply-file', files(input.files))
                    : [];
                const attachments = retained && [...(input.attachments ?? []), ...retained];
                if (prior.request_id !== input.request_id || payload.text !== input.text || payload.final !== input.final
                    || payload.workDisposition !== input.workDisposition || payload.answersQuestion !== (input.answers_question || undefined)
                    || payload.replyBody !== input.reply_body || payload.summary !== input.summary
                    || payload.quiet !== (quiet||undefined) || payload.handBack !== input.hand_back
                    || payload.before !== input.before
                    || payload.answerGroup !== input.answer_group
                    || payload.waitingOnWatch !== input.waiting_on_watch
                    || payload.notify !== (input.notify||undefined)
                    || payload.alsoMainThread !== (input.also_main_thread||undefined)
                    || payload.silent !== (silent||undefined)
                    || JSON.stringify(payload.evidence) !== JSON.stringify(input.evidence)
                    || !attachments
                    || JSON.stringify(payload.attachments) !== JSON.stringify(attachments.length ? attachments : undefined)
                    || payload.source?.input_id !== input.source.input_id || payload.source?.run_id !== input.source.run_id
                    || !sourceInput || payload.responding_session_id !== `concierge:${sourceInput.session_id}`)
                    throw new Error('Idempotency conflict: reply action has a different payload or source.');
                // The accepted reply may have completed its post/reading before its requested
                // notification failed. An exact retry repairs that retained effect, not the words.
                if(payload.final&&payload.notify&&payload.workDisposition==='completed'){
                    const request=this.row(input.request_id);
                    const upkeep=db.query(`SELECT json_extract(payload_json,'$.postId') AS postId
                        FROM session_owner_events WHERE event_id=?`).get(`answer-upkeep:${prior.event_id}`) as {postId:string}|null;
                    if(!messageAlreadyNotified(request.source_session_id,upkeep?.postId??`post:forward:${prior.event_id}`)){
                        const execution=readInputExecution(sourceInput),session=getSessionById(sourceInput.session_id)!;
                        if(execution.turn?.stop_requested_at||execution.turn?.status==='cancelled'||request.outcome==='canceled'
                            ||session.status==='archived'||sessionMetadata(session).suspended
                            ||supersededAddress(session.id)||withdrawnSuccessor(session.id))
                            throw new Error('The accepted reply is retained; its missing notification cannot resume after Stop, pause, archive or handoff.');
                        this.postThreadEvent(request,prior,payload,true);
                    }
                }
                return noted(this.receipt(this.row(input.request_id)));
            }
        }
        const actor = this.fenced(this.actor(input.source));
        action(input.action_id);
        const request = this.row(input.request_id);
        if(notifiedPartial){
            if(request.target_session_id!==actor.session)throw new Error('Only the recipient session can reply.');
            this.refuseNotifiedPartial(actor,input);
        }
        message(input.text, attached||!!(input.final&&!input.reply_body?.trim()));
        if (typeof input.final !== 'boolean')
            throw new Error('Specify whether this is a final answer.');
        const requestPayload=JSON.parse(request.payload_json);
        if(input.notify){
            const root=inboxRequestRoot(db,request.request_id,request.thread_root_input_id);
            const inbox=this.threadInbox(request);
            if(!root||!inbox||!topicOfRoot(root))
                throw new Error('--notify requires a reply that posts into an Inbox thread.');
        }
        const requestedEffect = requestPayload.requestedEffect;
        if(input.also_main_thread&&!requestPayload.forwardedReply?.messageThreadRootId)
            throw new Error('--also-main-thread belongs to a reply inside one agent message thread.');
        const bodylessFinal=input.final&&!input.reply_body?.trim()&&!attached;
        if(input.also_main_thread&&bodylessFinal)
            throw new Error('--also-main-thread needs new answer words or a file to copy into the main thread.');
        if(input.notify&&(!input.text.trim()||bodylessFinal))throw new Error('--notify requires a new reply message with words.');
        if(bodylessFinal&&!silent&&!db.query("SELECT 1 FROM session_communication_events WHERE request_id=? AND kind='progress' AND json_extract(payload_json,'$.answersQuestion')=1").get(request.request_id))
            throw new Error('A final reply without a body needs an earlier prompt answer to this request.');
        if (input.workDisposition !== undefined && (!input.final || requestedEffect !== 'work'
            || !['completed','failed','needs_decision'].includes(input.workDisposition)))
            throw new Error('A work disposition requires a final reply to a work request.');
        // The requester and every dependent act on the disposition, so a work final without one
        // would close the request with nothing anyone can act on (52 did before this rule).
        if (input.final && requestedEffect === 'work' && input.workDisposition === undefined)
            throw new Error('A final reply to a work request needs --work-disposition completed, failed or needs_decision.');
        if (!request.source_input_id || !request.target_input_id)
            throw new Error('Legacy delivery requires owner reconciliation before a new reply.');
        if (request.target_session_id !== actor.session || (!request.source_input_id && (request.target_channel !== actor.source.channel_id || request.target_root_ts !== actor.root)))
            throw new Error('Only the exact recipient session/conversation can reply.');
        const binding = this.binding(request);
        // The recipient session is one conversation. After an interruption its later run still
        // holds the delivered request and the work, so any live run of that session may answer.
        if (!binding?.turn_id)
            throw new Error('This request has not been delivered to this session yet.');
        const key = actor.inputId?JSON.stringify(['input',actor.inputId,input.action_id]):JSON.stringify([actor.source.channel_id, actor.source.message_ts, input.action_id]);
        if(input.evidence!==undefined&&!Array.isArray(input.evidence))throw new Error('Evidence must be exact references.');
        // Exact bytes are retained before this reply is acknowledged, so an accepted answer and
        // its files are one fact; a retry reuses the same custody, and different bytes conflict.
        const attachments = attached
            ? this.retainAttachments(actor.inputId ?? this.peerActor(actor).inputId, input.action_id, 'reply-file', input)
            : [];
        const payload = { text: input.text, final: input.final, source: actor.source, responding_session_id: `concierge:${actor.session}`,
            ...(input.reply_body!==undefined?{replyBody:input.reply_body}:{}),
            ...(input.final&&Object.hasOwn(input,'requirements_state')?{requirementsState:input.requirements_state}:{}),
            ...(input.before?{before:input.before}:{}),
            ...(input.answer_group?{answerGroup:input.answer_group}:{}),
            ...(input.final&&input.workDisposition?{closingLine:toInbox?TO_INBOX_CLOSING:finalClosingLine(input.workDisposition,{checked:input.checked,notChecked:input.not_checked,nothingChanged:input.nothing_changed})}:{}),
            ...(input.summary?{summary:input.summary}:{}),
            ...(input.notify?{notify:true}:{}),
            ...(input.also_main_thread?{alsoMainThread:true}:{}),
            ...(silent?{silent:true}:{}),
            ...(input.answers_question?{answersQuestion:true}:{}),
            ...(input.waiting_on_watch?{waitingOnWatch:input.waiting_on_watch}:{}),
            ...(todoId?{todoId}:{}),
            ...(attachments.length?{attachments}:{}),
            ...(input.workDisposition?{workDisposition:input.workDisposition,completionTurnId:actor.turn}:{}),...(input.evidence?{evidence:input.evidence}:{}),
            ...(input.hand_back?{handBack:input.hand_back}:{}),...(quiet?{quiet}:{}) };
        const prior = db.query('SELECT * FROM session_communication_events WHERE action_key=?').get(key) as EventRow | null;
        if (prior) {
            if (prior.request_id !== request.request_id || prior.payload_json !== JSON.stringify(payload))
                throw new Error('Idempotency conflict: reply action has a different payload.');
            return noted(this.receipt(this.row(request.request_id)));
        }
        db.transaction(() => {
            if(input.final)requireChatGptTaskDisposition({kind:'local_request',id:request.request_id},input.workDisposition,input.openChatGptIds);
            // The owner's own inference from a finished turn is not the recipient's word, so a
            // recipient still working past it can answer, and that answer returns to the requester.
            const current = this.currentFinal(request.request_id);
            const inferred = isInferredFinal(current) ? current : null;
            if (this.row(request.request_id).outcome && !inferred)
                throw new Error('This request already has a final disposition.');
            if (input.final && current && !inferred)
                throw new Error('This request already has a final reply awaiting execution confirmation.');
            db.query('UPDATE session_communication_requests SET routed_request_id=?,target_turn_id=?,input_kind=? WHERE request_id=?').run(binding.request_id, binding.turn_id, binding.input_kind, request.request_id);
            const eventId = randomUUID();
            if (input.final && inferred)
                db.query('UPDATE session_communication_events SET superseded_by_event_id=? WHERE event_id=?').run(eventId, inferred.event_id);
            if (input.final) {
                // Thread filing consults the canonical disposition when it closes the Inbox
                // obligation. The reply event and the disposition commit together below.
                const outcome=input.workDisposition==='failed'?'failed':input.workDisposition==='needs_decision'?'decision_needed':input.workDisposition==='completed'?'answered':requestedEffect==='work'?'undetermined':'answered';
                db.query('UPDATE session_communication_requests SET outcome=?,status=?,result_json=? WHERE request_id=?')
                    .run(outcome,'settled',JSON.stringify({...payload,event_id:eventId}),request.request_id);
            }
            const id = this.event(request, input.final ? 'final' : 'progress', payload, key, eventId);
            // A progress note from a worker whose request was reported stalled shows it is working
            // again: the stall mark clears so the standing and the end-of-turn check start fresh, and
            // the requester is told once. Nothing else read it as live after 2026-12-22.
            if(!input.final&&request.target_session_id===actor.session){
                const stalled=this.row(request.request_id);
                if(!stalled.outcome&&stalled.stalled_at_ms!==null){
                    db.query('UPDATE session_communication_requests SET stalled_at_ms=NULL,reminded_at_ms=NULL,reminded_via=NULL,hook_offered_run=NULL WHERE request_id=?').run(request.request_id);
                    const note=input.text.trim().slice(0,600);
                    this.event(request,'overdue',{text:note?`Its progress note says: "${note}"`:'It sent a progress note with no words.',resumed:true,
                        noticeGroup:`resumed:concierge:${request.target_session_id}:${id}`});
                }
            }
            if(requestPayload.promptAnswer&&(input.final||input.answers_question)) {
                this.healthyRechecks.delete(request.request_id);
                db.query('UPDATE session_communication_requests SET prompt_answered_at_ms=?,due_at_ms=? WHERE request_id=? AND prompt_answered_at_ms IS NULL')
                    .run(this.now(),this.now()+STILL_WAITING_AFTER_MS,request.request_id);
            }
            if(actor.inputId) {
                const operation=retainSessionInput({sessionId:actor.session,scope:`communication:${actor.inputId}`,actionId:input.action_id,kind:'reply',origin:'agent',
                    payload:{text:input.text,sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),kind:input.final?'final':'partial',workDisposition:input.workDisposition,evidence:input.evidence,...(attachments.length?{attachments}:{})},sourceInputId:actor.inputId,sourceRunId:nativeRunId(actor.turn),requestId:request.request_id}).input;
                db.query('UPDATE session_inputs SET receipt_json=? WHERE id=?').run(JSON.stringify({state:'completed',eventId:id}),operation.id);
            }
            if (input.final) {
                // A final reply declares this turn's outcome until the turn's own structured
                // answer supersedes it. An unclassified work answer declares nothing.
                const declared=input.workDisposition==='completed'?'done':input.workDisposition==='failed'?'failed'
                    :input.workDisposition==='needs_decision'?'needs_you':requestedEffect==='work'?null:'done';
                if(declared&&!turnDeclaredByAction(actor.turn,actor.session,request.target_input_id!))recordTurnOutcome({eventId:`turn_outcome:reply:${id}`,sessionId:actor.session,turnId:actor.turn,
                    inputId:request.target_input_id!,outcome:declared,text:input.text,todoId});
                // The worker no longer needs the answers it asked for on this request's behalf; a
                // needs_decision final keeps them, because that reply is the question.
                if(input.workDisposition)expireQuestionsForFinalReply({workerSessionId:actor.session,requestId:request.request_id,
                    disposition:input.workDisposition,reason:input.text.trim().slice(0,200)});
            }
        })();
        this.wake();
        return noted(this.receipt(this.row(request.request_id)));
    }
    /**
     * The worker's turn ended with this request still open. It was held to the protocol by its
     * Stop hook when it tried to end the turn; if nothing will wake it again, tell the requester
     * once that the request stalled. That does not close it (request-liveness.ts).
     */
    private chaseStranded(request: RequestRow, turnId: number, effect: string) {
        const owner = this.dependencies.owner!;
        const next = strandedStep(owner, { requestId: request.request_id, workerSessionId: request.target_session_id,
            createdAtMs: request.created_at_ms, remindedAtMs: request.reminded_at_ms, remindedVia: request.reminded_via, stalledAtMs: request.stalled_at_ms });
        if (next.step === 'report-back') {
            // The reminder input and the mark that it was sent are one transaction: a restart can
            // neither use the reminder up unsent nor leave a sent one unrecorded. Its stable ID makes
            // any repeat the same input. Dispatch follows the commit, as for every admitted input.
            const turn = db.query('SELECT native_run_id FROM turns WHERE id=?').get(turnId) as { native_run_id: string | null } | null;
            const inputId = `report-back:${request.request_id}`;
            const marked = db.transaction(() => {
                if (db.query("UPDATE session_communication_requests SET reminded_at_ms=?,reminded_via='owner' WHERE request_id=? AND reminded_via IS NULL AND outcome IS NULL")
                    .run(this.now(), request.request_id).changes !== 1) return false;
                retainSessionInput({ id: inputId, sessionId: request.target_session_id, scope: `session:${request.target_input_id}`, actionId: inputId,
                    kind: 'input', origin: 'service', sourceInputId: request.target_input_id!, sourceRunId: turn?.native_run_id ?? nativeRunId(turnId), requestId: request.request_id,
                    payload: { text: reportBackNotice(requestLabel(request.payload_json).replace(/^your /, 'the '), replyCommand(request.request_id, effect ?? 'informational')) } });
                return true;
            })();
            const reminder = getAcceptedSessionInput(inputId);
            if (!reminder || (!marked && reminder.turn_id)) return;
            owner.dispatch(reminder);
            log('info', 'session_request_report_back', { request_id: request.request_id, worker_session_id: `concierge:${request.target_session_id}` });
            return;
        }
        if (next.step !== 'stall')
            return;
        db.transaction(() => {
            const current = this.row(request.request_id);
            if (current.outcome || current.stalled_at_ms !== null)
                return;
            const partial = db.query("SELECT payload_json,created_at_ms FROM session_communication_events WHERE request_id=? AND kind='progress' ORDER BY rowid DESC LIMIT 1").get(request.request_id) as { payload_json: string; created_at_ms: number } | null;
            const text = stalledNotice(next.reason, partial ? JSON.parse(partial.payload_json).text : null, partial ? noticeTime(db, partial.created_at_ms) : null);
            this.event(request, 'overdue', { text, stalled: true, reason: next.reason,
                noticeGroup:`stalled:concierge:${request.target_session_id}:${turnId}` });
            db.query('UPDATE session_communication_requests SET stalled_at_ms=? WHERE request_id=?').run(this.now(), request.request_id);
        })();
        log('warn', 'session_request_stalled', { request_id: request.request_id, worker_session_id: `concierge:${request.target_session_id}`, reason: next.reason });
        this.wake();
    }
    /** Outside callers poll their request, so stalling changes only that durable state. */
    private chaseExternalStranded(request:ExternalRequestRow) {
        if(request.outcome||request.stalled_at_ms!==null)return;
        const accepted=getAcceptedSessionInput(request.target_input_id);
        if(!accepted?.turn_id)return;
        const turn=db.query('SELECT status FROM turns WHERE id=?').get(accepted.turn_id) as {status:string}|null;
        if(!turn||['queued','running','delivering'].includes(turn.status))return;
        const next=strandedStep(this.dependencies.owner!,{requestId:request.request_id,workerSessionId:request.target_session_id,
            createdAtMs:request.created_at_ms,remindedAtMs:request.reminded_at_ms,remindedVia:request.reminded_via,stalledAtMs:request.stalled_at_ms});
        if(next.step!=='stall')return;
        const changed=db.query("UPDATE session_external_requests SET status='stalled',stalled_at_ms=? WHERE request_id=? AND outcome IS NULL AND stalled_at_ms IS NULL")
            .run(this.now(),request.request_id).changes;
        if(changed)log('warn','external_session_request_stalled',{request_id:request.request_id,worker_session_id:`concierge:${request.target_session_id}`,reason:next.reason});
    }
    private recipientStillWorking(request: RequestRow, states = ['running', 'queued']): boolean {
        const session = getSessionById(request.target_session_id);
        return !!session && states.includes(this.dependencies.owner.view(session).execution);
    }
    /** Every request this recipient turn is carrying, whichever input opened or steered it. */
    private sharedTurnRequests(turnId: number): RequestRow[] {
        return db.query(`SELECT request.* FROM session_communication_requests request
            JOIN session_inputs input ON input.id=request.target_input_id WHERE input.turn_id=? ORDER BY request.rowid`)
            .all(turnId) as RequestRow[];
    }
    /** The request's final that still stands; a superseded inference is history. */
    private currentFinal(requestId: string) {
        return db.query("SELECT * FROM session_communication_events WHERE request_id=? AND kind='final' AND superseded_by_event_id IS NULL").get(requestId) as EventRow | null;
    }
    private event(request: RequestRow, kind: EventRow['kind'], payload: unknown, key: string | null = null, id: string = randomUUID()) {
        db.query('INSERT INTO session_communication_events(event_id,request_id,kind,action_key,payload_json,created_at_ms) VALUES(?,?,?,?,?,?)')
            .run(id, request.request_id, kind, key, JSON.stringify(payload), this.now());
        if(request.source_input_id) {
            recordSessionEvent({eventId:id,sessionId:request.source_session_id,inputId:request.source_input_id,kind:'response',payload:{requestId:request.request_id,kind,...payload as object}});
            const session=getSessionById(request.source_session_id)!;
            updateSessionMetadata(session.id,{generation:(sessionMetadata(session).generation??0)+1});
        }
        // The thread uses the owner's event order, never the router's later execution order.
        const event=db.query('SELECT * FROM session_communication_events WHERE event_id=?').get(id) as EventRow;
        if((kind==='overdue'||this.postThreadEvent(request,event,JSON.parse(event.payload_json)))&&!returnsToRequester(request,event))
            db.query("UPDATE session_communication_events SET status='received',error=NULL WHERE event_id=?").run(id);
        return id;
    }
    private settle(request: RequestRow, outcome: string, text: string, output: unknown = null, disposition: WorkDisposition | null = null, attachments: string[] = []) {
        db.transaction(() => {
            if (this.row(request.request_id).outcome)
                return;
            const payload = { outcome, text, output, responding_session_id: `concierge:${request.target_session_id}`,
                ...(attachments.length ? { attachments } : {}),
                ...(disposition ? { workDisposition: disposition } : {}) };
            const final=this.currentFinal(request.request_id);
            if (final) {
                const declared=JSON.parse(final.payload_json);
                if (declared.workDisposition !== 'completed')
                    throw new Error('A final reply already exists for this request.');
                // The result keeps the files that reply carried: they are its answer as much as its words.
                db.query("UPDATE session_communication_requests SET status='settled',outcome=?,result_json=? WHERE request_id=?")
                    .run(outcome,JSON.stringify({...payload,...(declared.attachments?.length?{attachments:declared.attachments}:{}),event_id:final.event_id,declaredDisposition:'completed'}),request.request_id);
                recordChatGptAttemptResult({requestId:request.request_id,outcome,answerEventId:final.event_id,now:this.now(),reason:text});
                return;
            }
            const event_id = this.event(request, 'final', payload);
            db.query("UPDATE session_communication_requests SET status='settled',outcome=?,result_json=? WHERE request_id=?").run(outcome, JSON.stringify({ ...payload, event_id }), request.request_id);
            recordChatGptAttemptResult({requestId:request.request_id,outcome,answerEventId:event_id,now:this.now(),reason:text});
        })();
        this.wake();
    }
    /** A retained native receipt can correct the owner's earlier failed final for this same
     * question. The prior failure and its return remain history; the new final is returned
     * separately so the requester sees the correction. This never sends provider input. */
    restoreChatGptAnswer(requestId: string): boolean {
        const restored=db.transaction(() => {
            const request=db.query('SELECT * FROM session_communication_requests WHERE request_id=?').get(requestId) as RequestRow|null;
            if(!request||request.outcome!=='failed'||!request.target_input_id||!request.result_json)return false;
            const obligation=chatGptObligationForAttempt(requestId);
            if(!obligation||obligation.active_request_id!==requestId||['resolved','withdrawn_by_tejas'].includes(obligation.state))return false;
            const target=getSessionById(request.target_session_id);
            const input=getAcceptedSessionInput(request.target_input_id);
            if(target?.provider_id!=='chatgpt'||!input||input.session_id!==target.id||input.request_id!==requestId||!input.turn_id)return false;
            const turn=db.query('SELECT * FROM turns WHERE id=? AND session_id=?').get(input.turn_id,target.id) as {
                id:number;status:string;turn_kind:string;accepted_input_id:string|null;native_run_id:string|null;
                provider_input_acknowledged_at:string|null;provider_turn_id:string|null;agent_text:string|null;
            }|null;
            if(!turn||turn.status!=='done'||turn.turn_kind!=='native'||turn.accepted_input_id!==input.id
                ||!turn.native_run_id||!turn.provider_input_acknowledged_at||!turn.agent_text?.trim())return false;
            if(this.sharedTurnRequests(turn.id).length!==1)return false;
            const oldFinal=this.currentFinal(requestId) as (EventRow&{action_key:string|null})|null;
            const oldResult=JSON.parse(request.result_json);
            if(!oldFinal||oldFinal.action_key!==null||oldResult.event_id!==oldFinal.event_id
                ||JSON.parse(oldFinal.payload_json).outcome!=='failed')return false;
            const proofRows=db.query(`SELECT payload_json FROM session_owner_events INDEXED BY session_owner_events_turn_kind
                WHERE turn_id=? AND kind='capability' AND input_id=?
                  AND json_extract(payload_json,'$.kind') IN ('start','reconcile','observe') ORDER BY sequence DESC`)
                .all(turn.id,input.id) as {payload_json:string}[];
            const evidence=proofRows.map(({payload_json})=>JSON.parse(payload_json)).filter(value=>
                value.run?.runId===turn.native_run_id&&value.run?.inputId===input.id
                &&value.run?.sessionId===`concierge:${target.id}`);
            const validResult=(result:any)=>result?.state==='completed'&&result.text===turn.agent_text
                &&result.turnId===turn.provider_turn_id&&typeof result.sessionId==='string'
                &&result.sessionId===result.nativeBinding?.sessionId
                &&typeof result.nativeBinding?.accountScope==='string';
            const terminalResults=evidence.flatMap(value=>{
                if(['start','reconcile'].includes(value.kind)){
                    const receipt=value.receipt;
                    return receipt?.state==='completed'&&validResult(receipt.result)
                        ?[receipt.result]:[];
                }
                return value.kind==='observe'&&validResult(value.observation?.result)
                    &&value.observation?.runId===turn.native_run_id
                    &&value.observation?.events?.some((event:any)=>event.kind==='result'
                        &&event.runId===turn.native_run_id&&event.inputId===input.id
                        &&event.payload?.text===turn.agent_text&&event.payload?.turnId===turn.provider_turn_id
                        &&event.payload?.sessionId===value.observation.result.sessionId)
                    ?[value.observation.result]:[];
            });
            const proven=terminalResults.some(result=>evidence.some(value=>{
                if(!['start','reconcile'].includes(value.kind))return false;
                const receipt=value.receipt;
                return receipt?.runId===turn.native_run_id
                    &&['recorded','running','completed'].includes(receipt.state)
                    &&(!receipt.nativeBinding||receipt.nativeBinding.sessionId===result.sessionId
                        &&receipt.nativeBinding.accountScope===result.nativeBinding.accountScope);
            }));
            if(!proven)return false;
            const effect=JSON.parse(request.payload_json).requestedEffect;
            const outcome=effect==='work'?'undetermined':'answered';
            const eventId=randomUUID();
            db.query('UPDATE session_communication_events SET superseded_by_event_id=? WHERE event_id=? AND superseded_by_event_id IS NULL')
                .run(eventId,oldFinal.event_id);
            const payload={outcome,text:turn.agent_text,responding_session_id:`concierge:${target.id}`,
                output:{turn_id:turn.id,session_id:`concierge:${target.id}`,run_id:turn.native_run_id,input_id:input.id,
                    sha256:hash(turn.agent_text),text:turn.agent_text,recovered_from_event_id:oldFinal.event_id,
                    delivery_note:'The original ChatGPT operation was reconciled to this answer. The earlier failure is superseded; no new question was sent.'}};
            this.event(request,'final',payload,null,eventId);
            db.query("UPDATE session_communication_requests SET status='settled',outcome=?,result_json=? WHERE request_id=?")
                .run(outcome,JSON.stringify({...payload,event_id:eventId}),requestId);
            recordChatGptAttemptResult({requestId,outcome,answerEventId:eventId,now:this.now(),reason:'Exact provider receipt recovered the original question.'});
            return true;
        })();
        if(restored)this.wake();
        return restored;
    }
    private binding(request: RequestRow) {
        if (request.target_input_id) {
            const input = getAcceptedSessionInput(request.target_input_id);
            if (!input) throw new Error('Accepted request input is missing.');
            const observed = readInputExecution(input);
            const receipt = input.receipt_json ? JSON.parse(input.receipt_json) : {};
            return {request_id:null,turn_id:input.turn_id,input_kind:input.steering_id?'steering':'turn',steering_id:input.steering_id,
                message_ts:null,status:receipt.state??(input.turn_id?'admitted':'held'),error:receipt.error??null};
        }
        const routed = db.query('SELECT * FROM routed_requests WHERE source_channel=? AND source_message_ts=? AND action_id=?')
            .get(request.source_channel, request.source_message_ts, `session-ask-${request.request_id}`) as any;
        if (!routed)
            return null;
        const claim = routed.message_ts ? getSlackUserInputClaim(request.target_channel, routed.message_ts) : null;
        return { ...routed, turn_id: claim?.turn_id ?? routed.turn_id, input_kind: claim?.kind ?? null };
    }
    /** The prerequisite holding this request for its requester's decision; shared with the obligations inventory. */
    private heldPrerequisite(request: RequestRow, dependencies?: RequestRow[]) {
        return heldPrerequisite(request, dependencies);
    }
    private holdFailedChatGptRequest(request:RequestRow,reason:string):boolean {
        const obligation=chatGptObligationForAttempt(request.request_id);
        if(!obligation||obligation.active_request_id!==request.request_id
            ||['resolved','withdrawn_by_tejas'].includes(obligation.state))return false;
        const now=this.now();
        const needsRepair=obligation.state==='awaiting_answer';
        if(needsRepair)recordChatGptAttemptResult({requestId:request.request_id,outcome:'failed',now,reason});
        recordSessionEvent({eventId:`chatgpt-original-attempt-failed:${request.request_id}`,
            sessionId:request.source_session_id,inputId:request.source_input_id,kind:'response',
            payload:{requestId:request.request_id,kind:'overdue',text:`The original ChatGPT request ${request.request_id} failed before an answer returned: ${reason}. Its answer is still owed to this task. Concierge is inspecting that exact run and receipt; do not continue as if it answered or send a replacement. ${chatGptAnswerCommand(obligation)}`}});
        if(needsRepair)this.wake();
        return true;
    }
    private async dispatch(request: RequestRow) {
        if (request.outcome || this.stopped)
            return;
        if (!request.source_input_id || !request.target_input_id) {
            db.query("UPDATE session_communication_requests SET status='uncertain' WHERE request_id=? AND outcome IS NULL AND status<>'uncertain'").run(request.request_id);
            return;
        }
        const payload = JSON.parse(request.payload_json) as {
            text: string;
            after: string[];
            pace?: string[];
        };
        const dependencies = payload.after.map(id => this.row(id));
        if (dependencies.some(value => !value.outcome))
            return;
        // A paced request waits for the earlier request to settle, or to stall: Concierge marks a
        // request stalled when its recipient's run ended twice without a final reply, and nothing
        // settles it after that. Waiting for settlement alone held 18 nightly findings for 11.5
        // hours behind one stalled request (2026-11-03/04). The stalled request stays open, so a
        // late answer still settles it; pacing just stops waiting on a peer that stopped.
        if ((payload.pace ?? []).some(id => this.pacingWaitsOn(id)))
            return;
        // Missing confirmation is a decision needed by the requester, not proof
        // that the prerequisite work failed. Keep its continuation unadmitted.
        if (dependencies.some(value => !['answered','unanswered','decision_needed','undetermined'].includes(value.outcome!))) {
            this.settle(request, 'dependency_failed', 'A selected prerequisite failed or was canceled. The continuation was not admitted.');
            return;
        }
        if (this.heldPrerequisite(request, dependencies))
            return;
        let routed = this.binding(request);
        // A request that waited behind others starts its reminder clock when it is handed over,
        // not when it was asked, so its agent gets the same time as any other request.
        if(!routed&&(payload.after.length||payload.pace?.length)) {
            this.healthyRechecks.delete(request.request_id);
            db.query('UPDATE session_communication_requests SET due_at_ms=max(due_at_ms,?) WHERE request_id=? AND outcome IS NULL AND overdue_at_ms IS NULL')
                .run(this.now()+STILL_WAITING_AFTER_MS, request.request_id);
        }
        if(routed?.status==='failed') {
            if(this.holdFailedChatGptRequest(request,routed.error??'The target could not receive this request.'))return;
            this.settle(request,'failed',routed.error??'The target could not receive this request.');
            return;
        }
        if (request.target_input_id) {
            // The request is pinned to the input the target session already retained, not to the
            // address generation it was asked at. A zero-work first turn moved off a model at
            // capacity bumps that generation while keeping the request's identity; re-decoding the
            // address here settled such a request failed ("The exact session binding changed.")
            // while the moved turn was running and answering it (2026-10-16). The address is only
            // decoded again when the retained input is gone.
            let target:Address;
            const retained=getAcceptedSessionInput(request.target_input_id);
            if(retained&&retained.session_id===request.target_session_id)target={session:retained.session_id,channel:null,root:null,native:true};
            else {
                try {target=this.address(JSON.parse(request.payload_json).address);}
                catch(error){this.settle(request,'failed',error instanceof Error?error.message:'The pinned session binding is unavailable.');return;}
            }
            if (!this.messageable({...target,native:true})) return;
            this.dependencies.owner!.dispatch(getAcceptedSessionInput(request.target_input_id)!);
            routed = this.binding(request);
        }
        if (!routed) return;
        const actual = routed.turn_id ? getSessionById((db.query('SELECT session_id FROM turns WHERE id=?').get(routed.turn_id) as any)?.session_id) : null;
        if (actual && actual.id !== request.target_session_id) {
            this.settle(request, 'failed', 'The admitted execution did not match the pinned session.');
            return;
        }
        // Every open request is dispatched on every execution change, so an unchanged binding must
        // not be rewritten: each rewrite is a commit the database's other writers queue behind.
        db.query(`UPDATE session_communication_requests SET routed_request_id=?1,target_turn_id=?2,input_kind=?3,status=?4 WHERE request_id=?5 AND outcome IS NULL
            AND (routed_request_id IS NOT ?1 OR target_turn_id IS NOT ?2 OR input_kind IS NOT ?3 OR status IS NOT ?4)`)
            .run(routed.request_id, routed.turn_id, routed.input_kind, routed.status, request.request_id);
        if (routed.status === 'failed') {
            if(this.holdFailedChatGptRequest(request,routed.error??'The target could not receive this request.'))return;
            this.settle(request, 'failed', routed.error ?? 'The target could not receive this request.');
            return;
        }
        if (JSON.parse(request.payload_json).forwardedReply && !JSON.parse(request.payload_json).follower) {
            const input = getAcceptedSessionInput(request.target_input_id)!;
            const observed = readInputExecution(input);
            const responder = getSessionById(request.target_session_id);
            followForwardedReply(request.source_input_id, {sessionId:`concierge:${request.target_session_id}`,requestId:request.request_id,title:responder?sessionMetadata(responder).title??null:null},
                {working:!!observed.acknowledgedAt||['running','delivering'].includes(observed.turn?.status??''),hold:inputHold(input)});
        }
        if (!routed.turn_id)
            return;
        const turn = db.query(`SELECT prerequisite.*,(${SETTLED_EXECUTION_SQL}) AS settled FROM turns prerequisite WHERE id=?`).get(routed.turn_id) as any;
        if (!turn)
            return;
        if (routed.input_kind === 'steering') {
            const steering = routed.steering_id?db.query('SELECT status FROM turn_steering_messages WHERE id=?').get(routed.steering_id) as any
                : db.query('SELECT status FROM turn_steering_messages WHERE turn_id=? AND slack_user_msg_ts=?').get(routed.turn_id, routed.message_ts) as any;
            if (steering?.status === 'failed') {
                if(this.holdFailedChatGptRequest(request,'The provider did not accept this live request.'))return;
                this.settle(request, 'failed', 'The provider did not accept this live request.');
                return;
            }
        }
        const parkedChatGpt=request.target_input_id===turn.accepted_input_id&&isWebChat(actual?.provider_id)
            &&turn.status==='parked'&&turn.owner_instance_id===null&&turn.ended_at
            &&['parked_access','parked_terminal','parked_ambiguous'].includes(turn.dispatch_failure_class);
        if (!turn.settled&&!parkedChatGpt)
            return;
        const output = { turn_id: turn.id, session_id: `concierge:${request.target_session_id}`,
            run_id:nativeRunId(turn.id), input_id:request.target_input_id,
            sha256: turn.agent_text ? hash(turn.agent_text) : null,
            ...(turn.status==='done'&&turn.agent_text?{text:turn.agent_text}:{}),
            ...(isWebChat(actual?.provider_id)&&!['done','cancelled'].includes(turn.status)?{error:turn.agent_text}:{} ) };
        // A final reply settles exactly the requests it names (its own and any --also). Sharing a
        // recipient turn is not evidence that one reply answers another request: the Inbox sends
        // one request per thread, and they routinely steer into one turn. Until 2026-11-04 a
        // sibling's reply was copied onto every request that turn held, and one answer closed
        // two unrelated threads with the wrong text (docs/incidents/2026-11-04-one-reply-closed-sibling-requests.md).
        // A recipient that answers several together says so with --also.
        const shared = this.sharedTurnRequests(turn.id);
        // A failed steering send never reached this turn; its input runs later as its own turn.
        const steeringCount = (db.query("SELECT count(*) AS count FROM turn_steering_messages WHERE turn_id=? AND status<>'failed'").get(turn.id) as any).count;
        const effect = JSON.parse(request.payload_json).requestedEffect;
        if (turn.status === 'done') {
            // A request closes only through the recipient's reply command, the requester's cancel,
            // or a failed execution. A turn ending is none of those, however its text is worded:
            // the owner used to read that text as the answer, and between September 16 and 23,
            // 2026 it closed 63 requests that way, 34 of them after the recipient had said with a
            // partial reply that it was not finished; one real answer was then discarded. The
            // request stays open, waiting on that session's final reply; the due-time notice tells
            // the requester when it has waited long. The only exception is a recipient that has no
            // reply command at all (ChatGPT, a consultation-only session): its whole turn is its
            // reply, so a turn dedicated to this one request answers it.
            const answersWithTurn = isWebChat(actual?.provider_id)
                || (!!actual && sessionMetadata(actual).interactionPolicy === 'consultation-only');
            const dedicated = turn.accepted_input_id === request.target_input_id && !!turn.provider_input_acknowledged_at
                && routed.input_kind === 'turn' && shared.length === 1 && steeringCount === 0;
            if (answersWithTurn) {
                if (dedicated && turn.agent_text)
                    this.settle(request, effect === 'work' ? 'undetermined' : 'answered', turn.agent_text, output);
                return;
            }
            this.chaseStranded(request, turn.id, effect);
            return;
        }
        // A turn the provider refused is carried on by its continuation, so the request it served
        // stays open for that continuation's reply (following repeated refusals). Settling it failed
        // here closed requests at 2:54 AM on 2026-10-08 whose work then resumed on the account with
        // room, and the eventual answer was refused as already settled.
        let ended: { id: number; status: string } = { id: turn.id, status: turn.status };
        // A planned banked pause is carried on the same way; until its continuation is queued the
        // request waits for it rather than settling as an unexplained cancellation.
        if (awaitingBankedContinuation(turn.id)) return;
        if (turn.status === 'error' || turn.status === 'cancelled') {
            // Follow the whole chain of refusals and planned pauses; each continuation either carries on or ends.
            const next = carryingTurn(turn.id) ?? ended;
            if (next.id !== turn.id && next.status === 'cancelled' && awaitingBankedContinuation(next.id)) return;
            if (!['done', 'error', 'cancelled'].includes(next.status)) return;
            if (next.status === 'done') { this.chaseStranded(request, next.id, effect); return; }
            ended = next;
        }
        if(ended.status==='error'||ended.status==='cancelled'){
            const custody=db.query(`SELECT canonical_input_id,request_id,placement_input_id,successor_session_id
                FROM codex_custody_successors WHERE placement_turn_id=? AND successor_session_id=?`)
                .get(ended.id,request.target_session_id) as {canonical_input_id:string;request_id:string;placement_input_id:string;successor_session_id:number}|null;
            if(custody){
                const stop=ended.status==='cancelled'?stoppedByTejas(ended.id):null;
                const reason=ended.status==='error'?endedWorkInPlainWords(turn.agent_text):stop
                    ?stoppedByTejasText(stop.atMs):'The selected custody attempt was canceled before it produced a result.';
                db.transaction(()=>{
                    db.query(`UPDATE codex_custody_successors SET state=?,error=?
                        WHERE canonical_input_id=? AND placement_turn_id=? AND state IN ('admitting','admitted','acknowledged')`)
                        .run(custodySelectedTerminalConfirmed(custody.canonical_input_id)?'acknowledged':'held',reason,custody.canonical_input_id,ended.id);
                    const eventId=`custody-attempt-failed:${custody.canonical_input_id}:${ended.id}`;
                    if(!db.query('SELECT 1 FROM session_owner_events WHERE event_id=?').get(eventId))
                        recordSessionEvent({eventId,sessionId:custody.successor_session_id,inputId:custody.placement_input_id,turnId:ended.id,
                            kind:'custody_successor_attempt',payload:{canonicalInputId:custody.canonical_input_id,requestId:custody.request_id,
                                placementInputId:custody.placement_input_id,placementTurnId:ended.id,terminalStatus:ended.status,reason,
                                ...(stop?{stoppedBy:'tejas',stoppedAtMs:stop.atMs,stopInputId:stop.inputId}:{}),
                                ...(turn.agent_text?{providerError:String(turn.agent_text).slice(0,2000)}:{})}});
                }).immediate();
                // A failed or stopped selected attempt is recorded against its canonical custody
                // relation. It does not settle any of the independent requests carried with it.
                return;
            }
        }
        if (ended.status === 'cancelled') {
            if(this.holdFailedChatGptRequest(request,'The original provider turn was canceled without an answer.'))return;
            // His own Stop is his choice, not news; any other cancellation is work someone must follow up.
            const stop = stoppedByTejas(ended.id);
            const cancellation=db.query(`SELECT input.receipt_json FROM turns turn
                LEFT JOIN session_inputs input ON input.id=turn.accepted_input_id WHERE turn.id=?`).get(ended.id) as
                {receipt_json:string|null}|null;
            const retained=cancellation?.receipt_json?JSON.parse(cancellation.receipt_json):{};
            const reason=typeof retained.reason==='string'?retained.reason:null;
            const explanation=reason==='saved_work_drop'
                ?`The exact scheduled turn ${ended.id} was canceled through Saved work by ${retained.cancelingSessionId?`agent session concierge:${retained.cancelingSessionId}`:'Tejas'}. It did not reach a provider; follow up on any open work.`
                :reason==='request_withdrawn'
                ?`The requesting session withdrew the exact queued turn ${ended.id} before provider admission. ${retained.cancellationDetail??''}`
                :reason==='schedule_overlap'
                ?`Scheduled turn ${ended.id} was skipped because its previous firing was still in progress.`
                :cancelledWithoutHisStopText();
            this.settle(request, 'canceled', stop ? stoppedByTejasText(stop.atMs) : explanation,
                { ...output, ...(stop ? { stoppedBy: 'tejas', stoppedAtMs: stop.atMs, stopInputId: stop.inputId }
                    : { stoppedBy: 'not-tejas',...(reason?{cancellationReason:reason}:{}),
                        ...(retained.cancelingSessionId?{cancelingSessionId:retained.cancelingSessionId}:{}),
                        ...(retained.cancelingInputId?{cancelingInputId:retained.cancelingInputId}:{}),
                        ...(retained.cancelingRunId?{cancelingRunId:retained.cancelingRunId}:{}) }) });
            return;
        }
        // Plain words say why, so the requester can tell a refused account from an interrupted run
        // (a bare "ended with error" was read as the release cutting two runs off, September 23,
        // 2026); the provider's own text stays with the request for diagnosis.
        const terminalError = ended.id === turn.id ? turn.agent_text
            : (db.query('SELECT agent_text FROM turns WHERE id=?').get(ended.id) as {agent_text:string|null}|null)?.agent_text;
        const explanation = endedWorkInPlainWords(terminalError);
        if(this.holdFailedChatGptRequest(request,explanation))return;
        this.settle(request, 'failed', explanation,
            { ...output, ...(terminalError ? { providerError: String(terminalError).slice(0, 2000) } : {}) });
    }
    private async deliver(event: EventRow) {
        if (this.stopped)
            return;
        const request = this.row(event.request_id);
        const declared=JSON.parse(event.payload_json);
        const requestPayload=JSON.parse(request.payload_json);
        const routedMessage=requestPayload.routedMessage;
        const forwardedRoute=requestPayload.forwardedReply?.inboxInputId?messageRouteForSource(requestPayload.forwardedReply.inboxInputId):null;
        if(event.kind==='overdue'&&(declared.promptAnswerOverdue?request.prompt_answered_at_ms!==null:!!request.outcome)){
            withdrawUnstartedServiceInput(`return:${event.event_id}`,"Answered before this notice was delivered.");
            withdrawUnstartedServiceInput(`question-overdue:${request.request_id}`,"Answered before this notice was delivered.");
            db.query("UPDATE session_communication_events SET status='received',error='Answered before this notice was delivered; not sent.' WHERE event_id=? AND status IS NOT 'received'").run(event.event_id);
            return;
        }
        const legacyAgentReminder=event.kind==='overdue'&&/^This request has no confirmed answer after \d+ minutes\./.test(String(declared.text??''));
        if (event.kind === 'overdue' && (declared.agentReminder || legacyAgentReminder || declared.held)) {
            const source = getSessionById(request.source_session_id);
            if (!source || !this.messageable({session:source.id,channel:null,root:null,native:true})) {
                db.query("UPDATE session_communication_events SET status='held',error='Asking agent is unavailable; reminder retained.' WHERE event_id=? AND (status IS NOT 'held' OR error IS NOT 'Asking agent is unavailable; reminder retained.')").run(event.event_id);
                return;
            }
            const text=legacyAgentReminder?unresolvedRequestReminder(request.payload_json,STILL_WAITING_MINUTES,
                'Inspect the recipient’s status and follow up or cancel if the work can no longer wait.')
                :declared.held&&!declared.agentReminder?`${requestLabel(request.payload_json)} is waiting: ${String(declared.text)}`:String(declared.text);
            const delivered=deliverRequestReminder({eventId:event.event_id,acceptedInputId:event.accepted_input_id??null,sourceSessionId:source.id,
                sourceInputId:request.source_input_id!,sourceRunId:nativeRunId(request.source_turn_id),requestId:request.request_id,text,owner:this.dependencies.owner!});
            db.query('UPDATE session_communication_events SET accepted_input_id=?,status=?,error=? WHERE event_id=? AND (accepted_input_id IS NOT ? OR status IS NOT ? OR error IS NOT ?)')
                .run(delivered.inputId,delivered.status,delivered.error,event.event_id,delivered.inputId,delivered.status,delivered.error);
            return;
        }
        const returnToRequester=returnsToRequester(request,event);
        // Timing is for the request ledger and agents. A named thread never receives
        // a timer post, including overdue events retained before this release.
        if(event.kind==='overdue'&&!returnToRequester){
            db.query("UPDATE session_communication_events SET status='received',error=NULL WHERE event_id=? AND status IS NOT 'received'").run(event.event_id);
            return;
        }
        // A named thread is the result destination. A requester turn is a separately chosen effect.
        const alreadyPostedInThread=this.postThreadEvent(request,event,declared);
        // A progress note wakes nobody: it stays on the request, in the asker's record and in any
        // stalled notice, and the asker learns the outcome from the final. Each wake re-read the
        // asker's whole conversation; one lab session re-read ~860k tokens per note, four times for
        // one note sent to four of its requests (2026-10-08). The Inbox already worked this way.
        if (event.kind === 'progress') {
            db.query("UPDATE session_communication_events SET status='received',error=NULL WHERE event_id=? AND status IS NOT 'received'").run(event.event_id);
            return;
        }
        // A stall or overdue notice for a request that has since been answered is never delivered:
        // on 2026-10-08 the coordinator read two "stalled" notices after the answers had arrived.
        // Settlement is checked here, at delivery, not only when the notice was written.
        // The answer withdraws any notice about this request that is admitted but not yet taken up.
        if (event.kind === 'final')
            for (const notice of db.query("SELECT accepted_input_id FROM session_communication_events WHERE request_id=? AND kind='overdue' AND accepted_input_id IS NOT NULL").all(request.request_id) as {accepted_input_id:string}[])
                db.query("UPDATE session_inputs SET receipt_json=json_set(coalesce(receipt_json,'{}'),'$.state','canceled'),updated_at=CURRENT_TIMESTAMP WHERE id=? AND turn_id IS NULL AND steering_id IS NULL AND json_extract(coalesce(receipt_json,'{}'),'$.state') IS NULL").run(notice.accepted_input_id);
        if(routedMessage||(forwardedRoute&&'sessionId' in forwardedRoute)){
            if(routedMessage&&event.kind==='final'&&!alreadyPostedInThread)throw new Error('The routed message has no answer in its Inbox thread.');
            withdrawUnstartedServiceInput(`return:${event.event_id}`,routedMessage?'Answer posted in the source Inbox thread.':'Answer retained in the destination session.');
            db.query("UPDATE session_communication_events SET status='received',error=NULL WHERE event_id=? AND status IS NOT 'received'").run(event.event_id);
            return;
        }
        if(!returnToRequester){
            if(!alreadyPostedInThread)throw new Error("The named thread has not received this reply.");
            withdrawUnstartedServiceInput(`return:${event.event_id}`,"Delivered directly to its Inbox thread.");
            withdrawUnstartedServiceInput(`question-overdue:${request.request_id}`,"The overdue notice belongs to its Inbox thread.");
            db.query("UPDATE session_communication_events SET status='received',error=NULL WHERE event_id=? AND status IS NOT 'received'").run(event.event_id);
            return;
        }
        if (request.source_input_id && request.target_input_id) {
            const source = getSessionById(request.source_session_id);
            if (!source || !this.messageable({session:source.id,channel:null,root:null,native:true})) {
                db.query("UPDATE session_communication_events SET status='held',error='Requester is unavailable, paused or archived; the result is retained.' WHERE event_id=? AND (status IS NOT 'held' OR error IS NOT 'Requester is unavailable, paused or archived; the result is retained.')").run(event.event_id);
                return;
            }
            const payload = declared.workDisposition==='completed' && request.outcome!=='answered'
                ? JSON.parse(request.result_json!) : declared;
            const current = db.query('SELECT * FROM session_communication_events WHERE event_id=?').get(event.event_id) as EventRow;
            // Historical returns already carried by another event keep their delivery state.
            if (current.accepted_input_id && current.accepted_input_id !== `return:${event.event_id}`) {
                this.followReturn(current.event_id, current.accepted_input_id);
                return;
            }
            const group=current.accepted_input_id?{carriedBy:null as string|null,joining:[] as EventRow[]}:this.explicitAnswerGroup(current,request.source_session_id);
            if(group.carriedBy){
                db.query('UPDATE session_communication_events SET accepted_input_id=? WHERE event_id=?').run(group.carriedBy,event.event_id);
                this.followReturn(event.event_id,group.carriedBy);
                return;
            }
            recoverUnsentSteeredInput(`return:${event.event_id}`);
            // A retry dispatches the input already recorded; its text named the requests it closed then.
            const existing = getAcceptedSessionInput(`return:${event.event_id}`);
            const coveredResponder=declared.coverage?.kind==='completed_elsewhere'
                && typeof declared.responding_session_id==='string'
                && /^concierge:\d+$/.test(declared.responding_session_id)
                ? Number(declared.responding_session_id.slice('concierge:'.length)):request.target_session_id;
            // His message passed on as not this session's work is the router's to route, not a copy
            // to file: it reads the routing notice and owes the thread a post saying where it went.
            const passedOn=event.kind==='final'&&payload.handBack===TO_INBOX;
            const asked=JSON.parse(request.payload_json),forwardedReply=asked.forwardedReply;
            const accepted = existing ? this.dependencies.owner!.dispatch(existing) : this.dependencies.owner!.admit({sessionId:source.id,inputId:`return:${event.event_id}`,origin:'service',...(event.kind==='overdue'?{threadReplyNotRequired:true}:{}),sourceInputId:request.source_input_id,
                sourceRunId:nativeRunId(request.source_turn_id),requestId:request.request_id,
                text:passedOn?inboxHandoffNotice({responder:sessionLabel(coveredResponder),messageId:forwardedReply?.inboxInputId??null,topicId:forwardedReply?.topicId??null,
                    reason:String(payload.text??''),hisWords:String(asked.text??''),files:Array.isArray(asked.attachments)?asked.attachments.length:0}):answerNotice({responder:sessionLabel(coveredResponder),labels:[request,...group.joining.map(joined=>this.row(joined.request_id))].map(row=>requestLabel(row.payload_json)),
                    kind:event.kind,stalled:!!declared.stalled,resumed:declared.resumed===true,body:answerView(request,payload),outcome:payload.outcome??null,workDisposition:payload.workDisposition??null,
                    deliveryNote:alreadyPostedInThread?'Already posted in the named Inbox thread. This is your copy; do not relay it.':payload.output?.delivery_note??null,
                    files:Array.isArray(payload.attachments)?payload.attachments.length:0,
                    followUp:(()=>{const responder=getSessionById(coveredResponder);return responder?sessionAddress(responder):null;})()})
                    +[event,...group.joining].flatMap(returnEvent=>{
                        const row=db.query('SELECT * FROM session_chatgpt_obligations WHERE answer_event_id=? AND state NOT IN (\'resolved\',\'withdrawn_by_tejas\')').get(returnEvent.event_id) as ChatGptObligationRow|null;
                        return row?[`\n\nChatGPT answer still owed for ${row.obligation_id}. After reading this exact return, record how you handled it: ${chatGptAnswerCommand(row)}`]:[];
                    }).join(''),
                // The answer's files travel with it: the requester opens them from its own turn.
                ...(Array.isArray(payload.attachments)&&payload.attachments.length?{attachments:payload.attachments as string[]}:{}),
                ...(alreadyPostedInThread&&!passedOn?{alreadyPostedInThread:true}:{})});
            if(event.kind==='final'&&payload.workDisposition==='needs_decision'&&!sessionMetadata(source).inbox){
                const author=sessionAuthor(`concierge:${coveredResponder}`);
                recordRequesterDecisionReturn({sessionId:source.id,returnInputId:accepted.id,requestId:request.request_id,
                    question:String(payload.text??''),todoId:typeof payload.todoId==='string'?payload.todoId:null,
                    agentName:author?.agentName,taskTitle:author?.title});
            }
            for(const joined of group.joining)db.query('UPDATE session_communication_events SET accepted_input_id=? WHERE event_id=? AND accepted_input_id IS NULL').run(`return:${event.event_id}`,joined.event_id);
            const observed = readInputExecution(accepted);
            const received = observed.acknowledgedAt || observed.turn?.input_context_received_by_turn_id;
            const unacknowledgedSteering=observed.steering?.status==='ambiguous'&&!observed.steering.provider_sent_at;
            const status = received?'received':unacknowledgedSteering?'uncertain':['failed','uncertain','canceled'].includes(observed.state)?observed.state:accepted.turn_id?'admitted':'held';
            const deliveryError=unacknowledgedSteering?'The provider did not acknowledge this specific return; its linked turn outcome does not prove receipt.':observed.steering?.error??null;
            // Only rows whose state actually changes are written. This runs for every unread return on
            // every coordinator pass, and passes follow every execution change; rewriting unchanged
            // rows cost one synchronous commit each, ~55 a second, and held the owner's loop ~75% of
            // the time with nothing in flight (2026-10-08).
            const error=received?null:deliveryError;
            db.query('UPDATE session_communication_events SET status=?,error=? WHERE accepted_input_id=? AND (status IS NOT ? OR error IS NOT ?)').run(status,error,accepted.id,status,error);
            db.query('UPDATE session_communication_events SET accepted_input_id=?,status=?,error=? WHERE event_id=? AND (accepted_input_id IS NOT ? OR status IS NOT ? OR error IS NOT ?)').run(accepted.id,status,error,event.event_id,accepted.id,status,error);
            if(event.kind==='final'&&received)recordChatGptReturnReceipt({eventId:event.event_id,returnInputId:accepted.id,now:this.now()});
            return;
        }
        db.query("UPDATE session_communication_events SET status='uncertain',error='Legacy return delivery requires owner reconciliation; no effect has been replayed.' WHERE event_id=? AND status NOT IN ('received','uncertain')").run(event.event_id);
    }
    private postThreadEvent(request:RequestRow,event:EventRow,declared:any,reconcileNotification=false):boolean {
        if(event.kind==='overdue')return false;
        // A follower's silent close is its whole answer: nothing goes into the thread, and the
        // thread is still its destination, so the requester is not woken for it.
        if(declared.silent===true)return true;
        const thread=this.threadAnswer(request,event,declared);
        const stoppedPost=declared.output?.stoppedBy==='tejas'&&this.postHisStop(request,event,declared);
        if(thread&&!stoppedPost)this.postThreadAnswer(request,event,declared,thread,reconcileNotification);
        return !!thread||!!stoppedPost;
    }
    private explicitAnswerGroup(event:EventRow,requesterSessionId:number):{carriedBy:string|null;joining:EventRow[]} {
        if(event.kind!=='final')return {carriedBy:null,joining:[]};
        const group=JSON.parse(event.payload_json).answerGroup;
        if(typeof group!=='string'||!group)return {carriedBy:null,joining:[]};
        const candidates=db.query(`SELECT event.* FROM session_communication_events event JOIN session_communication_requests request ON request.request_id=event.request_id
            WHERE request.source_session_id=? AND event.kind='final' AND event.event_id<>?
              AND json_extract(event.payload_json,'$.answerGroup')=? ORDER BY event.rowid`)
            .all(requesterSessionId,event.event_id,group) as EventRow[];
        const carrier=candidates.filter(candidate=>returnsToRequester(this.row(candidate.request_id),candidate)).find(candidate=>candidate.accepted_input_id===`return:${candidate.event_id}`);
        return carrier?{carriedBy:carrier.accepted_input_id,joining:[]}:{carriedBy:null,joining:candidates.filter(candidate=>!candidate.accepted_input_id&&returnsToRequester(this.row(candidate.request_id),candidate))};
    }
    /** An event carried by another event's return takes that return's delivery state. */
    private followReturn(eventId: string, inputId: string) {
        const input = getAcceptedSessionInput(inputId);
        if (!input) return;
        const observed = readInputExecution(input);
        const received = observed.acknowledgedAt || observed.turn?.input_context_received_by_turn_id;
        const status = received ? 'received' : ['failed','uncertain','canceled'].includes(observed.state) ? observed.state : input.turn_id ? 'admitted' : 'held';
        db.query('UPDATE session_communication_events SET status=? WHERE event_id=? AND status IS NOT ?').run(status, eventId, status);
        if(received)recordChatGptReturnReceipt({eventId,returnInputId:inputId,now:this.now()});
    }
    /**
     * The sender hears at once when the work it asked for is parked on the recipient's
     * provider: a sign-in that failed or a usage limit. The work stays queued and runs by itself
     * when the hold clears; the sender may cancel and send it elsewhere. On 2026-10-04 an Inbox
     * request to a Codex session sat "queued" for thirty minutes behind a dead Codex sign-in, and
     * the sender learned nothing until the generic overdue note. One note per request, as its
     * overdue note, so the thirty-minute one does not repeat it.
     */
    private inspectProviderHold(request: RequestRow) {
        const now = this.now();
            const input = getAcceptedSessionInput(request.target_input_id!);
            const hold = input ? inputHold(input) : null;
            if (!hold) return;
            const forwarded=!!JSON.parse(request.payload_json).forwardedReply;
            db.transaction(() => {
                const current = this.row(request.request_id);
                if (current.outcome || current.overdue_at_ms !== null) return;
                if(!forwarded)this.event(request, 'overdue', { text:`${requestLabel(request.payload_json)} is waiting: ${heldRequestNotice(hold)}`,
                    health: `held: ${hold.code}`, held: hold.code, agentReminder:true });
                db.query('UPDATE session_communication_requests SET overdue_at_ms=? WHERE request_id=?').run(now, request.request_id);
            })();
    }
    private inspectOverdueRequest(request: RequestRow) {
        const now = this.now();
            if (!request.source_input_id || !request.target_input_id) return;
            // A request still queued behind earlier requests (--after-request or --after-settled
            // that have not settled) has not been handed to its agent, so it cannot be late yet:
            // look again later instead of telling the asker to inspect a recipient that has
            // nothing. The nightly review got about ten such reminders for queued findings on
            // 2026-11-02.
            const queuedBehind=JSON.parse(request.payload_json) as {after?:string[];pace?:string[]};
            if((queuedBehind.after??[]).some(id=>!this.row(id).outcome)||(queuedBehind.pace??[]).some(id=>this.pacingWaitsOn(id))) {
                this.healthyRechecks.delete(request.request_id);
                db.query('UPDATE session_communication_requests SET due_at_ms=? WHERE request_id=? AND outcome IS NULL AND overdue_at_ms IS NULL')
                    .run(now + STILL_WAITING_AFTER_MS, request.request_id);
                return;
            }
            if(JSON.parse(request.payload_json).promptAnswer && request.prompt_answered_at_ms===null) {
                const asker=getAcceptedSessionInput(request.source_input_id)?.origin==='agent'?'The marked agent test':'Tejas';
                db.transaction(()=>{
                    const current=this.row(request.request_id);
                    if(current.outcome||current.prompt_answered_at_ms!==null||current.overdue_at_ms!==null)return;
                    const recipient=getSessionById(current.target_session_id);
                    const reminded=receivesQuestionReminder(recipient,recipient&&sessionMetadata(recipient).interactionPolicy);
                    if(current.prompt_reminded_at_ms===null) {
                        this.healthyRechecks.delete(current.request_id);
                        // One reminder joins the recipient's current run. The retained input ID
                        // makes a restart or reconciliation harmless. A web chat gets none: it
                        // cannot run the reply command, and the reminder would be typed into the
                        // chat as a new prompt. Its clock still moves on to the overdue notice.
                        if(reminded)this.dependencies.owner!.admit({sessionId:current.target_session_id,inputId:`question-reminder:${current.request_id}`,
                            origin:'service',threadReplyNotRequired:true,sourceInputId:current.source_input_id!,sourceRunId:nativeRunId(current.source_turn_id),requestId:current.request_id,
                            text:`${asker} is still waiting for an answer to the question in request ${current.request_id}. Answer in the Inbox thread now with sessions reply ${current.request_id} --partial --answers-question --mine "<what of your work it is about>" (or, when it is not your work, pass it on with --to-inbox -- "<why>"), even if the rest of the work continues. A progress-only reply does not answer it.`});
                        db.query('UPDATE session_communication_requests SET prompt_reminded_at_ms=?,due_at_ms=? WHERE request_id=?')
                            .run(now,current.created_at_ms+PROMPT_ANSWER_OVERDUE_MS,current.request_id);
                    } else {
                        this.event(current,'overdue',{text:`No answer to this ${asker==='Tejas'?'question':'marked test question'} arrived within three minutes. ${reminded?'The agent has been reminded.':'No reminder was sent, because this recipient answers with its whole turn.'} The request remains open, and its answer will still appear here when it arrives.`,promptAnswerOverdue:true,
                            noticeGroup:`prompt-overdue:concierge:${current.target_session_id}:${this.binding(current)?.turn_id??current.target_input_id}`});
                        db.query('UPDATE session_communication_requests SET overdue_at_ms=? WHERE request_id=?').run(now,current.request_id);
                    }
                })();
                return;
            }
            const binding = this.binding(request);
            const turn = binding?.turn_id ? db.query('SELECT status,owner_instance_id,stop_requested_at,provider_input_acknowledged_at,saved_kind,saved_fire_at_ms FROM turns WHERE id=?').get(binding.turn_id) as any : null;
            // Scheduled work is not handed over until its saved fire time, which can move when the
            // schedule is edited. Its agent gets the same 15 minutes from that point; a request
            // scheduled for 18:42:30 was reported as 15 minutes overdue at 18:42:31 (2026-11-04).
            if (turn?.status === 'queued' && turn.saved_kind === 'scheduled' && turn.saved_fire_at_ms !== null
                && turn.saved_fire_at_ms + STILL_WAITING_AFTER_MS > now) {
                this.healthyRechecks.delete(request.request_id);
                db.query('UPDATE session_communication_requests SET due_at_ms=? WHERE request_id=? AND outcome IS NULL AND overdue_at_ms IS NULL')
                    .run(turn.saved_fire_at_ms + STILL_WAITING_AFTER_MS, request.request_id);
                return;
            }
            // Work in progress under a live owner is not a stall. Wait another interval rather
            // than report a healthy run as one; its answer settles this request when it ends.
            const healthy = turn?.status === 'running' ? !turn.stop_requested_at && !!turn.owner_instance_id && this.dependencies.isOwnerAlive(turn.owner_instance_id)
                : turn?.status === 'done' && this.recipientStillWorking(request, ['running']);
            // A Concierge update holds new starts and yields running work for a few minutes. Work
            // waiting only for that is not stalled, so look again after the update instead.
            // A recipient waiting on its own request to another session, or on a watch, is working through it, not stalled.
            // A ChatGPT answer that is still being written past this point tells its asker once, in
            // plain words, that it is delayed and still coming (Tejas, 2026-10-09: "at least the agent
            // will be notified that this is getting delayed"). Pro answers often take this long.
            if (healthy && getSessionById(request.target_session_id)?.provider_id === 'chatgpt') {
                const summary = request.payload_json ? (JSON.parse(request.payload_json) as {summary?: string; title?: string}) : {};
                const what = summary.summary ?? summary.title ?? 'your question';
                db.transaction(() => {
                    if (this.row(request.request_id).outcome || this.row(request.request_id).overdue_at_ms !== null) return;
                    // A send not yet acknowledged has not reached ChatGPT: it is waiting its pacing turn
                    // (6 an hour, 2 minutes apart). Saying "still writing" then told session 6065 an answer
                    // existed that had never been asked (2026-10-13).
                    const sent = !!turn?.provider_input_acknowledged_at;
                    this.event(request, 'overdue', sent
                        ? { text: `ChatGPT is still writing its answer to "${what}" after ${STILL_WAITING_MINUTES} minutes. Pro answers can take an hour. It will arrive here by itself when it is done; nothing needs to be resent.`, health: 'still being answered by ChatGPT' }
                        : { text: `"${what}" has not been sent to ChatGPT yet after ${STILL_WAITING_MINUTES} minutes: it is waiting its turn, because sends to his ChatGPT are spaced out to at most 6 an hour, 2 minutes apart. It goes out by itself and its answer arrives here; nothing needs to be resent.`, health: 'waiting its turn to be sent to ChatGPT' });
                    db.query('UPDATE session_communication_requests SET overdue_at_ms=? WHERE request_id=?').run(now, request.request_id);
                })();
                return;
            }
            if (healthy || updateDraining() || (turn?.status === 'done' && waitingOnDependency(request.target_session_id, request.request_id, request.created_at_ms, false))) {
                // This is only a recheck of already accepted work. Keeping its next inspection
                // in memory avoids an optional SQLite write blocking a receipt on the owner loop.
                // A restart inspects the still-due row again; durable overdue events remain unchanged.
                this.healthyRechecks.set(request.request_id, { storedDue: request.due_at_ms, nextCheck: now + STILL_WAITING_AFTER_MS });
                return;
            }
            const held = turn ? null : this.heldPrerequisite(request);
            const health = held ? `held for your decision, because prerequisite ${held.request_id} ended ${held.outcome}; cancel this request or ask again without it`
                : turn?.stop_requested_at ? 'deliberately stopped' : turn?.status === 'running'
                ? 'native owner unavailable; exact recovery evidence is required'
                : turn?.status === 'done' ? `concierge:${request.target_session_id} ended its turn without a final reply; the request stays open until that session replies or you cancel it`
                : turn?.status ?? binding?.status ?? 'waiting for admission';
            // Several questions held by one recipient turn are one piece of work, so they
            // report one stall between them instead of one stall each.
            const reported = binding?.turn_id && this.sharedTurnRequests(binding.turn_id)
                .some(sibling => sibling.request_id !== request.request_id && sibling.source_session_id === request.source_session_id
                    && !!db.query("SELECT 1 FROM session_communication_events WHERE request_id=? AND kind='overdue' AND coalesce(json_extract(payload_json,'$.resumed'),0)<>1 LIMIT 1").get(sibling.request_id));
            db.transaction(() => {
                if (this.row(request.request_id).outcome || this.row(request.request_id).overdue_at_ms !== null)
                    return;
                // A held request never reached its recipient, so only this requester can move it.
                // The generic "no confirmed answer" reminder read as the worker's job and left
                // request 5d979d7f undecided for 52 days.
                if (!reported)
                    this.event(request, 'overdue', { text: held
                        ? `${requestLabel(request.payload_json).replace(/^y/, "Y")} (${request.request_id}) was never delivered: it is held for your decision because your earlier request ${held.request_id} ended ${held.outcome} without a confirmed result. The recipient cannot see or answer it. Decide now: cancel it with sessions cancel ${request.request_id}, or ask again without that prerequisite.`
                        : unresolvedRequestReminder(request.payload_json, STILL_WAITING_MINUTES,
                        'Inspect the recipient’s status and follow up or cancel if the work can no longer wait.'), health, agentReminder:true });
                db.query('UPDATE session_communication_requests SET overdue_at_ms=? WHERE request_id=?').run(now, request.request_id);
            })();
    }
    /**
     * The quiet clock (docs/plans/2026-11-16-request-standing.md). An open request that works for
     * an Inbox thread, whose holder is only waiting or has said nothing, wakes its holder once an
     * hour with one service input. Nothing posts into his thread: its standing line shows the wake.
     */
    private async scanQuietRequests() {
        const now = this.now();
        for (const [id, at] of this.quietChecks) if (at <= now) this.quietChecks.delete(id);
        await this.scanRows<RequestRow>('session_communication_requests', `SELECT rowid AS reconciliation_rowid,* FROM session_communication_requests
            WHERE outcome IS NULL AND stalled_at_ms IS NULL AND thread_root_input_id IS NOT NULL AND source_input_id IS NOT NULL
              AND target_input_id IS NOT NULL AND created_at_ms>=? AND request_id NOT IN (SELECT value FROM json_each(?))
              AND rowid<=? AND rowid>? ORDER BY rowid LIMIT 1`,
            request => this.inspectQuietRequest(request), REMINDERS_SINCE_MS, JSON.stringify([...this.quietChecks.keys()]));
    }
    /**
     * The parked-work clock. A request that finished (completed, or waiting on his decision) in a thread that is still open
     * leaves its holder idle while other work in the thread may not depend on him (2026-12-24, concierge:12233 sat 94 minutes
     * behind one choice card). An hour after the later of the final reply and the holder's last turn, the holder gets one wake.
     * It is a wake only: it refuses nothing, guesses no remaining work and never rings his phone.
     */
    private async scanParkedThreads() {
        const now = this.now();
        for (const [id, at] of this.parkedChecks) if (at <= now) this.parkedChecks.delete(id);
        const query = db.query(`SELECT * FROM session_communication_requests INDEXED BY session_communication_settled_thread
            WHERE thread_root_input_id IS NOT NULL AND outcome IS NOT NULL AND parked_woken_at_ms IS NULL AND created_at_ms>=?
              AND outcome IN ('answered','decision_needed') AND source_input_id IS NOT NULL AND target_input_id IS NOT NULL
              AND request_id NOT IN (SELECT value FROM json_each(?)) ORDER BY created_at_ms DESC LIMIT 1`);
        while (!this.stopped) {
            const request = query.get(Math.max(REMINDERS_SINCE_MS, now - 4 * 24 * 60 * 60_000 - PARKED_WAKE_WINDOW_MS), JSON.stringify([...this.parkedChecks.keys()])) as RequestRow | null;
            if (!request) return;
            this.inspectParkedRequest(request);
            await new Promise<void>(resolve => setImmediate(resolve));
        }
    }
    private inspectParkedRequest(request: RequestRow) {
        const now = this.now();
        const recheck = (at: number) => { this.parkedChecks.set(request.request_id, at); };
        const finished = () => recheck(Number.MAX_SAFE_INTEGER);
        const final = db.query("SELECT payload_json,created_at_ms FROM session_communication_events WHERE request_id=? AND kind='final' AND superseded_by_event_id IS NULL ORDER BY rowid DESC LIMIT 1")
            .get(request.request_id) as { payload_json: string; created_at_ms: number } | null;
        const disposition = final ? JSON.parse(final.payload_json).workDisposition : null;
        if (!final || (disposition !== 'completed' && disposition !== 'needs_decision')) return finished();
        const settledAt = final.created_at_ms;
        if (now - settledAt > PARKED_WAKE_WINDOW_MS) return finished();
        const holder = getSessionById(request.target_session_id);
        if (!holder || isWebChat(holder.provider_id)) return finished();
        const threadRoot = requestThreadRoots(db, request.request_id, request.thread_root_input_id!, request.source_session_id)[0]!;
        const placedRoots = JSON.stringify(requestThreadRoots(db, request.request_id, request.thread_root_input_id!, request.source_session_id));
        const topicId = (db.query('SELECT topic_id FROM inbox_topic_roots WHERE root_input_id IN (SELECT value FROM json_each(?)) LIMIT 1').get(placedRoots) as { topic_id: string } | null)?.topic_id;
        const roots = topicId ? db.query('SELECT root_input_id FROM inbox_topic_roots WHERE topic_id=?').all(topicId) as { root_input_id: string }[] : [];
        if (!topicId || roots.length === 0) return finished();
        if ((db.query('SELECT state FROM inbox_topics WHERE topic_id=?').get(topicId) as { state: string } | null)?.state !== 'open') return recheck(now + PARKED_WAKE_MS);
        // A running, delivering or queued turn is the holder continuing: look again once it could have settled.
        if (db.query("SELECT 1 FROM turns WHERE session_id=? AND status IN ('running','delivering','queued') LIMIT 1").get(request.target_session_id)) return recheck(now + 10 * 60_000);
        const lastTurn = db.query('SELECT ended_at FROM turns WHERE session_id=? AND ended_at IS NOT NULL ORDER BY id DESC LIMIT 1').get(request.target_session_id) as { ended_at: string } | null;
        const endedRaw = lastTurn?.ended_at;
        const ended = endedRaw ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(endedRaw) ? endedRaw : `${endedRaw.replace(' ', 'T')}Z`) : NaN;
        const idleSince = Math.max(settledAt, Number.isFinite(ended) ? ended : 0);
        if (now < idleSince + PARKED_WAKE_MS) return recheck(idleSince + PARKED_WAKE_MS);
        const rootList = JSON.stringify(roots.map(row => row.root_input_id));
        // A newer request in the topic means someone already moved the work on; a later message of his routes new work.
        const newer = db.query(`SELECT 1 FROM session_communication_requests WHERE created_at_ms>=? AND rowid>(SELECT rowid FROM session_communication_requests WHERE request_id=?)
            AND (thread_root_input_id IN (SELECT value FROM json_each(?)) OR 'request:'||request_id IN (SELECT value FROM json_each(?))) LIMIT 1`)
            .get(request.created_at_ms, request.request_id, rootList, rootList);
        if (newer) return finished();
        const settledIso = `datetime(${Math.floor(settledAt / 1000)},'unixepoch')`;
        const wrote = db.query(`SELECT 1 FROM inbox_topic_roots placed JOIN session_inputs input ON input.id=placed.root_input_id
            WHERE placed.topic_id=? AND input.origin='human' AND (datetime(input.created_at)>${settledIso} OR datetime(placed.placed_at)>${settledIso}) LIMIT 1`).get(topicId)
            ?? db.query(`SELECT 1 FROM inbox_questions WHERE topic_id=? AND state IN ('answered','declined') AND datetime(updated_at)>${settledIso} LIMIT 1`).get(topicId);
        if (wrote) return finished();
        if (!this.dependencies.owner.canReceiveAgentWork(holder)) return recheck(now + PARKED_WAKE_MS);
        const accepted = getAcceptedSessionInput(request.target_input_id!);
        if (!accepted?.turn_id) return recheck(now + 10 * 60_000);
        const slot = this.quietWakeSlot(now);
        if (slot !== null) return recheck(slot);
        const turn = db.query('SELECT native_run_id FROM turns WHERE id=?').get(accepted.turn_id) as { native_run_id: string | null } | null;
        try {
            deliverRequestReminder({ eventId: '', identity: `request-parked:${request.request_id}`, acceptedInputId: null, sourceSessionId: request.target_session_id,
                sourceInputId: request.target_input_id!, sourceRunId: turn?.native_run_id ?? nativeRunId(accepted.turn_id), requestId: request.request_id,
                text: parkedWakeText(requestLabel(request.payload_json), disposition, new Date(settledAt).toISOString(), Math.round((now - idleSince) / 60_000), threadRoot), owner: this.dependencies.owner! });
            db.query('UPDATE session_communication_requests SET parked_woken_at_ms=? WHERE request_id=?').run(now, request.request_id);
            this.quietWakeTimes!.push(now);
            log('info', 'session_request_parked_wake', { request_id: request.request_id, holder_session_id: `concierge:${request.target_session_id}`, topic_id: topicId, settled_disposition: disposition });
            finished();
        } catch (error) {
            log('warn', 'session_request_parked_wake_failed', { request_id: request.request_id, error: String(error) });
            recheck(now + 10 * 60_000);
        }
    }
    private inspectQuietRequest(request: RequestRow) {
        const key=`quiet-watch:${request.request_id}`;
        if(this.tasks.has(key))return;
        const peers=this.dependencies.peers;
        const read=peers&&this.passivePeerWait(request.target_session_id)
            ? peers.prepareWatchWait(request) : undefined;
        if(!read)return this.applyQuietCheck(request);
        // A sleeping peer can hold this check for the read deadline. Keep the shared
        // reconciliation lane free for accepted inputs, returns and other requests.
        this.schedule(key,async()=>{
            if(this.stopped)return;
            const evidence=await read();
            if(this.stopped)return;
            const current=this.row(request.request_id);
            if(current.outcome||current.stalled_at_ms!==null||!current.thread_root_input_id)return;
            if(current.target_session_id!==request.target_session_id||current.target_input_id!==request.target_input_id){
                this.wake();
                return;
            }
            this.applyQuietCheck(current,evidence);
            this.arm();
        });
    }
    private applyQuietCheck(request: RequestRow,peerEvidence?:PeerWatchWait) {
        const now = this.now();
        const recheck = (at: number) => { this.quietChecks.set(request.request_id, at); };
        const holder = getSessionById(request.target_session_id);
        // ChatGPT is not an agent that can be woken; its answer arrives by itself.
        if (isWebChat(holder?.provider_id)) return recheck(now + QUIET_WAKE_MS);
        const standing = requestStanding(db, request.request_id, now);
        if (!standing) return;
        const clearStreak = () => {
            db.query('UPDATE session_communication_requests SET quiet_streak_since_ms=NULL,quiet_streak_count=0 WHERE request_id=?').run(request.request_id);
            request = { ...request, quiet_streak_since_ms: null, quiet_streak_count: 0 };
        };
        // A running turn is not a post he can read: a holder that works for hours without posting is the case the clock exists for
        // (b952e83b, 2026-12-29: 3 h 6 min in one turn). So a working holder follows the same thread-post clock and holds nothing.
        const localWait = requestWatchWait(db, request.target_session_id, request.request_id, now);
        const peerWait = peerEvidence&&this.passivePeerWait(request.target_session_id) ? peerEvidence(now) : undefined;
        // Standing treats every open peer request as work in progress. For this clock only,
        // an exact returning child with a named watch can prove a passive wait.
        const working = standing.state === 'working' && !peerWait;
        const wait = {
            confirmedDeadlineMs:localWait?.confirmedDeadlineMs ?? peerWait?.confirmedDeadlineMs,
            interruptedDeadlineMs:localWait?.interruptedDeadlineMs ?? peerWait?.interruptedDeadlineMs
        };
        const interrupted = wait?.interruptedDeadlineMs !== undefined;
        // The turn a recovery wake itself opened is the holder acting on the gap in its renewing watch: leave that episode alone.
        if (standing.state === 'working' && interrupted && this.onlyQuietWakeLive(request)) return recheck(now + STILL_WAITING_AFTER_MS);
        if (!working && wait?.confirmedDeadlineMs !== undefined) {
            // The accepted partial records what will wake this request. A watch elsewhere
            // in the same session alone cannot account for silence in this thread.
            if (request.quiet_streak_count > 0) clearStreak();
            if (!interrupted) {
                this.endHold(request);
                return recheck(Math.min(wait.confirmedDeadlineMs, now + STILL_WAITING_AFTER_MS));
            }
        }
        const holding = !working && (interrupted || standing.state === 'held' || liveWatchOf(db, request.target_session_id, request.request_id, now) !== null);
        request = holding ? this.beginHold(request, now) : this.endHold(request);
        const threadRoot = requestThreadRoots(db, request.request_id, request.thread_root_input_id!, request.source_session_id)[0]!;
        let holdDue = Infinity;
        // Whatever else is waited for, the hold wake's time is never skipped.
        const again = (at: number) => recheck(Math.min(at, holdDue));
        if (holding && request.hold_woken_at_ms === null) {
            holdDue = request.hold_since_ms! + HOLD_WAKE_MS;
            if (now >= holdDue) {
                const sent = this.sendHoldWake(request, standing, threadRoot, now, interrupted);
                if (sent !== 'sent') return recheck(sent);
                return recheck(now + STILL_WAITING_AFTER_MS);
            }
        }
        // The series still owns its next wake. Its one recovery check can diagnose
        // the gap without asking the worker for another thread post each hour.
        if (interrupted && !working) return again(Math.min(wait.interruptedDeadlineMs, now + STILL_WAITING_AFTER_MS));
        const lastPost = requestThreadPostMs(db, request);
        // A post he can read that came after the streak began is the only word that starts the count again, besides a dependency that settled.
        if (request.quiet_streak_since_ms !== null && request.quiet_streak_count > 0
            && (lastPost > request.quiet_streak_since_ms || dependencySettledSince(db, request.target_session_id, request.quiet_streak_since_ms))) clearStreak();
        // A wait on something itself stuck is actionable at once; only a wait on live or held work keeps the hour.
        const stuck = !holding && dependencyStuck(db, request.request_id, standing, now);
        const due = stuck ? (request.quiet_reminded_at_ms ?? 0) + STILL_WAITING_AFTER_MS : Math.max(lastPost, request.quiet_reminded_at_ms ?? 0) + QUIET_WAKE_MS;
        if (now < due) return again(Math.min(due, holding ? now + STILL_WAITING_AFTER_MS : Infinity));
        if (!holder || !this.dependencies.owner.canReceiveAgentWork(holder)) {
            this.stallRequest(request, 'the holder session is paused, archived or no longer available', `stalled:concierge:${request.target_session_id}:quiet`);
            return;
        }
        // Wakes that brought no post do not go on for ever: after the third, the Inbox router reassigns the request.
        // The count lives on the request row, so a restart or a handoff keeps it.
        const streak = request.quiet_streak_since_ms !== null ? request.quiet_streak_count : 0;
        if (streak >= QUIET_WAKES_BEFORE_STALL) {
            this.stallRequest(request, 'no thread post after three hourly reminders', `stalled:concierge:${request.target_session_id}:quiet`);
            return;
        }
        const accepted = getAcceptedSessionInput(request.target_input_id!);
        if (!accepted?.turn_id) return again(now + STILL_WAITING_AFTER_MS);
        // A wake still queued behind the same hold would only pile up another one.
        if ((standing.state === 'held' || working) && this.quietWakeQueued(request)) return again(now + STILL_WAITING_AFTER_MS);
        const slot = this.quietWakeSlot(now);
        if (slot !== null) return again(slot);
        const turn = db.query('SELECT native_run_id FROM turns WHERE id=?').get(accepted.turn_id) as { native_run_id: string | null } | null;
        // The wake's identity is its number; a copy a handoff scoped to one session does not count again.
        const sent = this.wakesSent(request, 'request-quiet');
        try {
            deliverRequestReminder({ eventId: '', identity: `request-quiet:${request.request_id}:${sent + 1}`, acceptedInputId: null, sourceSessionId: request.target_session_id,
                sourceInputId: request.target_input_id!, sourceRunId: turn?.native_run_id ?? nativeRunId(accepted.turn_id), requestId: request.request_id,
                text: quietWakeText(standing, requestLabel(request.payload_json), Math.round((now - lastPost) / 60_000), threadRoot), owner: this.dependencies.owner! });
            db.query('UPDATE session_communication_requests SET quiet_reminded_at_ms=?,quiet_streak_since_ms=?,quiet_streak_count=? WHERE request_id=? AND outcome IS NULL')
                .run(now, streak === 0 ? now : request.quiet_streak_since_ms, streak + 1, request.request_id);
            this.quietWakeTimes!.push(now);
            log('info', 'session_request_quiet_wake', { request_id: request.request_id, holder_session_id: `concierge:${request.target_session_id}`, number: sent + 1, standing: standing.state });
            again(now + (stuck ? STILL_WAITING_AFTER_MS : QUIET_WAKE_MS));
        } catch (error) {
            log('warn', 'session_request_quiet_wake_failed', { request_id: request.request_id, error: String(error) });
            again(now + STILL_WAITING_AFTER_MS);
        }
    }
    private wakesSent(request: RequestRow, prefix: 'request-quiet' | 'request-hold'): number {
        return (db.query("SELECT count(*) AS n FROM session_inputs WHERE id LIKE ? AND id NOT LIKE '%:session:%'").get(`${prefix}:${request.request_id}:%`) as { n: number }).n;
    }
    private quietWakeQueued(request: RequestRow): boolean {
        return !!db.query(`SELECT 1 FROM session_inputs input JOIN turns turn ON turn.id=input.turn_id
            WHERE input.id LIKE ? AND input.id NOT LIKE '%:session:%' AND turn.status='queued' LIMIT 1`).get(`request-quiet:${request.request_id}:%`);
    }
    /** A hold episode starts when a thread request is first seen held or watching; it is one episode until seen otherwise. */
    private beginHold(request: RequestRow, now: number): RequestRow {
        if (request.hold_since_ms !== null) return request;
        db.query('UPDATE session_communication_requests SET hold_since_ms=?,hold_woken_at_ms=NULL WHERE request_id=?').run(now, request.request_id);
        return { ...request, hold_since_ms: now, hold_woken_at_ms: null };
    }
    /** A request seen neither held nor watching ends its episode, so a later hold can wake once again. */
    private endHold(request: RequestRow): RequestRow {
        if (request.hold_since_ms === null && request.hold_woken_at_ms === null) return request;
        db.query('UPDATE session_communication_requests SET hold_since_ms=NULL,hold_woken_at_ms=NULL WHERE request_id=?').run(request.request_id);
        return { ...request, hold_since_ms: null, hold_woken_at_ms: null };
    }
    /**
     * The one wake of a 30-minute hold. A holder whose own watch holds it can act, so it gets the wake; a holder whose next
     * turn is held would only queue the wake behind the same limit, so its requester gets it and the holder is named.
     * Returns 'sent', or the time to look again.
     */
    private sendHoldWake(request: RequestRow, standing: ReturnType<typeof requestStanding> & {}, threadRoot: string, now: number, interrupted: boolean): 'sent' | number {
        const holder = getSessionById(request.target_session_id);
        const toRequester = standing.state === 'held';
        const recipient = toRequester ? getSessionById(request.source_session_id) : holder;
        if (!recipient || !this.dependencies.owner.canReceiveAgentWork(recipient)) return now + STILL_WAITING_AFTER_MS;
        const slot = this.quietWakeSlot(now);
        if (slot !== null) return slot;
        const sourceInputId = toRequester ? request.source_input_id : request.target_input_id;
        const accepted = sourceInputId ? getAcceptedSessionInput(sourceInputId) : null;
        if (!sourceInputId || !accepted?.turn_id) return now + STILL_WAITING_AFTER_MS;
        const sent = this.wakesSent(request, 'request-hold');
        try {
            deliverRequestReminder({ eventId: '', identity: `request-hold:${request.request_id}:${sent + 1}`, acceptedInputId: null, sourceSessionId: recipient.id,
                sourceInputId, sourceRunId: nativeRunId(accepted.turn_id), requestId: request.request_id,
                text: interrupted
                    ? `${requestLabel(request.payload_json)} has a gap in its named renewing watch. The series is still active and will report when it fires or expires. Check whether the missing observations need recovery. Post only a useful finding or real blocker; otherwise finish quietly.`
                    : holdWakeText(standing, requestLabel(request.payload_json), Math.round((now - request.hold_since_ms!) / 60_000), threadRoot, toRequester ? standing.holder.title : null), owner: this.dependencies.owner! });
            db.query('UPDATE session_communication_requests SET hold_woken_at_ms=? WHERE request_id=? AND outcome IS NULL').run(now, request.request_id);
            this.quietWakeTimes!.push(now);
            log('info', 'session_request_hold_wake', { request_id: request.request_id, recipient_session_id: `concierge:${recipient.id}`, number: sent + 1, standing: standing.state });
            return 'sent';
        } catch (error) {
            log('warn', 'session_request_hold_wake_failed', { request_id: request.request_id, error: String(error) });
            return now + STILL_WAITING_AFTER_MS;
        }
    }
    /**
     * Quiet wakes go out a few at a time. Each starts an agent turn, and the first install woke 23
     * sessions in two seconds (19 of the 49 turns running at a load average of 101, 2026-11-16 03:50 ET).
     * Seeded from the ledger, so a restart does not reopen the window. Returns null when a wake may go
     * now, else when the next one may.
     */
    private quietWakeSlot(now: number): number | null {
        if (this.quietWakeTimes === null)
            this.quietWakeTimes = (db.query(`SELECT at FROM (SELECT quiet_reminded_at_ms AS at FROM session_communication_requests WHERE quiet_reminded_at_ms>?
                UNION ALL SELECT hold_woken_at_ms FROM session_communication_requests WHERE hold_woken_at_ms>?
                UNION ALL SELECT parked_woken_at_ms FROM session_communication_requests WHERE parked_woken_at_ms>?) ORDER BY at`)
                .all(now - QUIET_WAKE_WINDOW_MS, now - QUIET_WAKE_WINDOW_MS, now - QUIET_WAKE_WINDOW_MS) as { at: number }[]).map(row => row.at);
        this.quietWakeTimes = this.quietWakeTimes.filter(at => at > now - QUIET_WAKE_WINDOW_MS);
        if (this.quietWakeTimes.length < QUIET_WAKES_PER_WINDOW) return null;
        return this.quietWakeTimes[this.quietWakeTimes.length - QUIET_WAKES_PER_WINDOW]! + QUIET_WAKE_WINDOW_MS;
    }
    /** True when everything the holder has running or queued is a quiet or hold wake: the wake's own turn is not a continuation. */
    private onlyQuietWakeLive(request: RequestRow): boolean {
        const live = db.query(`SELECT input.id FROM turns turn LEFT JOIN session_inputs input ON input.turn_id=turn.id
            WHERE turn.session_id=? AND turn.status IN ('running','delivering','queued')`).all(request.target_session_id) as { id: string | null }[];
        return live.length > 0 && live.every(row => row.id?.startsWith('request-quiet:') || row.id?.startsWith('request-hold:'));
    }
    /** Marks a request stalled so the Inbox router reassigns it; the same record chaseStranded writes. */
    private stallRequest(request: RequestRow, reason: string, noticeGroup: string) {
        db.transaction(() => {
            const current = this.row(request.request_id);
            if (current.outcome || current.stalled_at_ms !== null) return;
            const partial = db.query("SELECT payload_json,created_at_ms FROM session_communication_events WHERE request_id=? AND kind='progress' ORDER BY rowid DESC LIMIT 1").get(request.request_id) as { payload_json: string; created_at_ms: number } | null;
            this.event(request, 'overdue', { text: stalledNotice(reason, partial ? JSON.parse(partial.payload_json).text : null, partial ? noticeTime(db, partial.created_at_ms) : null), stalled: true, reason, noticeGroup });
            db.query('UPDATE session_communication_requests SET stalled_at_ms=? WHERE request_id=?').run(this.now(), request.request_id);
        })();
        log('warn', 'session_request_stalled', { request_id: request.request_id, worker_session_id: `concierge:${request.target_session_id}`, reason });
        this.wake();
    }
    private incidentScanTraceRemaining = 200;
    /** One durable record is the fairness boundary; a Promise microtask does not yield to I/O. */
    private async scanRows<T>(table: string, sql: string, visit: (row: T) => void|Promise<void>, ...args: (number | string)[]) {
        if (this.incidentScanTraceRemaining-- > 0)
            log('warn', 'incident_reconciliation_scan', { table, sql: sql.replace(/\s+/g, ' ').slice(0, 400) });
        const query = db.query(sql);
        const highWater = (db.query(`SELECT max(rowid) AS value FROM ${table}`).get() as { value: number | null }).value ?? 0;
        let cursor = 0;
        while (!this.stopped) {
            const row = query.get(...args, highWater, cursor) as (T & { reconciliation_rowid: number }) | null;
            if (!row) return;
            cursor = row.reconciliation_rowid;
            await visit(row);
            await new Promise<void>(resolve => setImmediate(resolve));
        }
    }
    private deferredRequestIds(now: number) {
        for (const [id, recheck] of this.healthyRechecks)
            if (recheck.nextCheck <= now) this.healthyRechecks.delete(id);
        return JSON.stringify([...this.healthyRechecks.keys()]);
    }
    private async scanExternalRequests() {
        if (this.incidentScanTraceRemaining-- > 0)
            log('warn', 'incident_reconciliation_scan', { table: 'session_external_requests', sql: 'scanExternalRequests' });
        const query = db.query(`SELECT rowid AS reconciliation_rowid,* FROM session_external_requests
            WHERE outcome IS NULL AND stalled_at_ms IS NULL AND created_at_ms>=?
              AND rowid<=? AND (created_at_ms>? OR (created_at_ms=? AND rowid>?))
            ORDER BY created_at_ms,rowid LIMIT 1`);
        const highWater = (db.query('SELECT max(rowid) AS value FROM session_external_requests').get() as { value: number | null }).value ?? 0;
        let createdAt = REMINDERS_SINCE_MS, cursor = 0;
        while (!this.stopped) {
            const row = query.get(REMINDERS_SINCE_MS, highWater, createdAt, createdAt, cursor) as (ExternalRequestRow & { reconciliation_rowid: number }) | null;
            if (!row) return;
            createdAt = row.created_at_ms;
            cursor = row.reconciliation_rowid;
            this.chaseExternalStranded(row);
            await new Promise<void>(resolve => setImmediate(resolve));
        }
    }
    private recoverChatGptObligation(row:ChatGptObligationRow) {
        const now=this.now();
        let current=db.query(`SELECT * FROM session_chatgpt_obligations WHERE obligation_id=? AND due_at_ms<=?
            AND state NOT IN ('resolved','withdrawn_by_tejas')`).get(row.obligation_id,now) as ChatGptObligationRow|null;
        if(!current)return;
        if(withdrawCanceledChatGptAttempt(current.active_request_id,now))return;
        if(this.restoreChatGptAnswer(current.active_request_id))return;
        if(current.next_action==='observe_original_requeued_run'){
            const proof=db.query(`SELECT json_extract(evidence_json,'$.runId') AS run_id
                FROM session_chatgpt_obligation_events WHERE obligation_id=? AND action_id LIKE 'original-requeued:%'
                ORDER BY created_at_ms DESC LIMIT 1`).get(current.obligation_id) as {run_id:string|null}|null;
            const active=proof?.run_id?db.query('SELECT status FROM turns WHERE native_run_id=?').get(proof.run_id) as {status:string}|null:null;
            if(active&&['queued','running'].includes(active.status)){
                db.query('UPDATE session_chatgpt_obligations SET due_at_ms=?,updated_at_ms=? WHERE obligation_id=? AND due_at_ms<=?')
                    .run(now+300_000,now,current.obligation_id,now);
                return;
            }
        }
        const source=getSessionById(current.asker_session_id);
        const request=(db.query('SELECT source_input_id,source_turn_id FROM session_communication_requests WHERE request_id=?').get(current.active_request_id)
            ??db.query('SELECT source_input_id,source_turn_id FROM session_peer_requests WHERE request_id=?').get(current.active_request_id)) as {source_input_id:string;source_turn_id:number}|null;
        if(!source||!request?.source_input_id||!this.dependencies.owner?.canSend(source)){
            const reason=!source?'asking session no longer exists':!request?.source_input_id?'original asking input is unavailable':'asking session is paused, archived, or otherwise unmessageable';
            const changed=holdUnmessageableChatGptAsker(current.obligation_id,now,reason);
            if(changed&&source&&request?.source_input_id){
                const held=db.query('SELECT generation FROM session_chatgpt_obligations WHERE obligation_id=?').get(current.obligation_id) as {generation:number};
                recordSessionEvent({eventId:`chatgpt-asker-hold:${current.obligation_id}:${held.generation}`,sessionId:source.id,
                    inputId:request.source_input_id,kind:'response',payload:{requestId:current.active_request_id,kind:'overdue',
                        text:`ChatGPT answer obligation ${current.obligation_id} is held: ${reason}. Its original request and next repair action remain retained; no browser resend occurs.`}});
            }
            return;
        }
        if(resumeMessageableChatGptAsker(current.obligation_id,now)){
            current=db.query('SELECT * FROM session_chatgpt_obligations WHERE obligation_id=?').get(current.obligation_id) as ChatGptObligationRow;
            recordSessionEvent({eventId:`chatgpt-asker-resume:${current.obligation_id}:${current.generation}`,sessionId:source.id,
                inputId:request.source_input_id,kind:'response',payload:{requestId:current.active_request_id,kind:'progress',
                    text:`ChatGPT answer obligation ${current.obligation_id} is messageable again; its exact repair action is resuming.`}});
        }
        const inputId=`chatgpt-repair:${current.obligation_id}:${current.generation}`;
        const prior=getAcceptedSessionInput(inputId);
        if(prior){
            const observed=readInputExecution(prior);
            if(!['completed','failed','canceled','uncertain'].includes(observed.state)){
                this.dependencies.owner.dispatch(prior);
                db.query('UPDATE session_chatgpt_obligations SET due_at_ms=?,updated_at_ms=? WHERE obligation_id=? AND due_at_ms<=?')
                    .run(now+300_000,now,current.obligation_id,now);
                return;
            }
        }
        const completedRepairs=(db.query(`SELECT count(*) AS count FROM session_chatgpt_obligation_events
            WHERE obligation_id=? AND action_id LIKE 'repair:%' AND rowid>COALESCE((SELECT max(rowid)
              FROM session_chatgpt_obligation_events WHERE obligation_id=? AND
              (action_id LIKE 'answer:%' OR action_id LIKE 'return:%' OR action_id LIKE 'original-requeued:%'
                OR action_id LIKE 'follow-up:%')),0)`).get(current.obligation_id,current.obligation_id) as {count:number}).count;
        if(completedRepairs>=3){
            db.query('UPDATE session_chatgpt_obligations SET due_at_ms=?,updated_at_ms=? WHERE obligation_id=? AND due_at_ms<=?')
                .run(now+21_600_000,now,current.obligation_id,now);
            recordSessionEvent({eventId:`chatgpt-repair-persistent:${current.obligation_id}:${current.generation}`,sessionId:source.id,
                inputId:request.source_input_id,kind:'response',payload:{requestId:current.active_request_id,kind:'overdue',
                    text:`ChatGPT question ${current.obligation_id} remains unresolved after three repair turns. Its task and original browser operation remain retained. The owner now checks the exact receipt and answer return without starting more repair turns. A new provider answer or explicit recovery action will resume handling; no browser resend is authorized.`}});
            return;
        }
        db.transaction(()=>{
            const fresh=db.query('SELECT generation FROM session_chatgpt_obligations WHERE obligation_id=? AND due_at_ms<=?')
                .get(current.obligation_id,now) as {generation:number}|null;
            if(!fresh)return;
            const next=fresh.generation+1;
            const nextDelay=Math.min(300_000*2**Math.min(completedRepairs,7),21_600_000);
            db.query('UPDATE session_chatgpt_obligations SET generation=?,due_at_ms=?,updated_at_ms=? WHERE obligation_id=?')
                .run(next,now+nextDelay,now,current.obligation_id);
            db.query(`INSERT INTO session_chatgpt_obligation_events(event_id,obligation_id,action_id,state,evidence_json,created_at_ms)
                VALUES(?,?,?,?,?,?)`).run(`chatgpt-obligation:${current.obligation_id}:repair:${next}`,current.obligation_id,
                    `repair:${next}`,current.state,JSON.stringify({priorInputId:prior?.id??null,requestId:current.active_request_id}),now);
            this.dependencies.owner!.admit({sessionId:source.id,inputId:`chatgpt-repair:${current.obligation_id}:${next}`,
                origin:'service',sourceInputId:request.source_input_id,sourceRunId:nativeRunId(request.source_turn_id),
                requestId:current.active_request_id,text:current.state==='resolution_pending'
                    ? `ChatGPT answered question ${current.obligation_id} for ${current.task_kind}:${current.task_id}. Exact question: ${current.question_text}\n${chatGptAnswerCommand(current)} Read the returned answer and record how you handled it. The task stays open until you do.`
                    : `ChatGPT answer obligation ${current.obligation_id} for ${current.task_kind}:${current.task_id} remains open. Exact question: ${current.question_text}\nActive request: ${current.active_request_id}. State: ${current.state}; next action: ${current.next_action}. ${chatGptAnswerCommand(current)} Inspect the exact original browser receipt with sessions chatgpt-reconcile ${current.active_request_id} --action-id <stable-action>. Use chatgpt-recover only for a receipt that proves the unchanged input can be requeued before Send. If ChatGPT refused the attachment before Send, correct the attachment under the same obligation. A timeout, generic failed turn, or ambiguous receipt does not authorize another send. If the original request settled failed and a later received ChatGPT answer covers this question, use sessions answer ${current.obligation_id} --handling superseded --successor-request <later-request-id> --answer-event <received-event-id> --reason <coverage> <source-flags> --action-id <stable-id>. If this repair attempt cannot finish, the owner will wake this same obligation again.`});
        })();
    }
    private async reconcile() {
        let startedPeers = false;
        if (!this.startupReconciled) {
            const withdrawnTurns=reconcileWithdrawnHandoffQueues();
            if(withdrawnTurns)log('info','handoff_withdrawn_queue_reconciled',{turns:withdrawnTurns});
            const transferredAnswers=reconcileHandoffChatGptObligations(this.now());
            if(transferredAnswers.moved)log('info','chatgpt_handoff_answer_reconciliation',{transferredAnswers:transferredAnswers.moved});
            for(const error of transferredAnswers.errors)log('error','chatgpt_handoff_answer_reconciliation_failed',{error});
            const legacy=migrateOpenLegacyChatGptAsks(this.now());
            if(legacy.scanned)log('info','chatgpt_legacy_reconciliation',{...legacy});
            const withdrawn=reconcileCanceledChatGptObligations(this.now());
            if(withdrawn)log('info','chatgpt_asker_withdrawal_reconciliation',{withdrawn});
            if (!await releaseLateRetainedReturns(() => this.stopped)) return;
            if (this.stopped) return;
            this.startupReconciled = true;
            reconcileAskedAnswerClocks(db);
            this.dependencies.peers?.start();
            // Topic backfill followed retained-return restoration before this sweep yielded.
            const backfill = setTimeout(() => void backfillRequestTopics(() => this.stopped).catch(error => log('warn', 'request_topics_backfill_failed', { error: error instanceof Error ? error.message : String(error) })), 60_000);
            backfill.unref?.();
            startedPeers = true;
        }
        while (this.reconciliationDirty && !this.stopped) {
            this.reconciliationDirty = false;
            this.schedule('lab-conversations',async()=>{
                this.pendingLabConversations=await this.dependencies.owner.labConversations.reconcile();
                if(!this.stopped)this.arm();
            });
            if (!startedPeers) this.dependencies.peers?.wake();
            startedPeers = false;
            let pendingAcceptedRecovery=false;
            // Both recovery scans name their narrow partial index. Without the hint Bun's SQLite chose the
            // plain turn index for `turn_id IS NULL` and walked every input without a turn (37,000 of
            // 54,000 rows, 80 MB of pages) twice per wake, while the system sqlite3 used to check the plan
            // chose the partial index (2026-10-30). The hint makes the bound hold under the engine that runs.
            await this.scanRows<AcceptedSessionInput>('session_inputs',`SELECT rowid AS reconciliation_rowid,* FROM session_inputs INDEXED BY session_inputs_surface_recovery
                WHERE scope='surface:thinkering' AND kind='input' AND turn_id IS NULL AND steering_id IS NULL
                  AND request_id IS NULL AND (json_extract(receipt_json,'$.admissionIntent') IN ('queue','live')
                    OR json_extract(receipt_json,'$.state')='waiting' AND json_extract(receipt_json,'$.forwardTarget') IS NOT NULL)
                  AND (origin='human' AND source_input_id IS NULL AND source_run_id IS NULL
                    OR origin='agent' AND (json_extract(receipt_json,'$.forwardTarget') IS NOT NULL OR json_extract(receipt_json,'$.admissionIntent') IN ('queue','live'))
                      AND source_input_id=json_extract(payload_json,'$.agentSource.inputId')
                      AND source_run_id=json_extract(payload_json,'$.agentSource.runId'))
                  AND NOT EXISTS (SELECT 1 FROM session_communication_requests r WHERE r.source_input_id=session_inputs.id)
                  AND NOT EXISTS (SELECT 1 FROM session_peer_requests p WHERE p.source_input_id=session_inputs.id)
                  AND rowid<=? AND rowid>? ORDER BY rowid LIMIT 1`, input=>{
                pendingAcceptedRecovery=true;
                try{this.dependencies.owner.recoverAcceptedInput(input);}
                catch(error){log('warn','accepted_input_recovery_waiting',{input_id:input.id,error:String(error).slice(0,300)});}
            });
            await this.scanRows<AcceptedSessionInput>('session_inputs',`SELECT rowid AS reconciliation_rowid,* FROM session_inputs INDEXED BY session_inputs_capture_recovery
                WHERE scope GLOB 'capture:*' AND kind='input' AND turn_id IS NULL AND steering_id IS NULL
                  AND request_id IS NULL AND json_extract(receipt_json,'$.admissionIntent')='live'
                  AND id='capture:' || json_extract(payload_json,'$.capture.id')
                  AND rowid<=? AND rowid>? ORDER BY rowid LIMIT 1`, input=>{
                pendingAcceptedRecovery=true;
                try{this.dependencies.owner.recoverAcceptedInput(input);}
                catch(error){log('warn','capture_input_recovery_waiting',{input_id:input.id,error:String(error).slice(0,300)});}
            });
            await this.scanRows<AcceptedSessionInput>('session_inputs',`SELECT rowid AS reconciliation_rowid,* FROM session_inputs INDEXED BY session_inputs_context_forward
                WHERE json_extract(receipt_json,'$.contextForward') IS NOT NULL
                  AND json_extract(payload_json,'$.responseMode')='context'
                  AND rowid<=? AND rowid>? ORDER BY rowid LIMIT 1`,async input=>{
                const forward=JSON.parse(input.receipt_json??'{}').contextForward;
                const inbox=getSessionById(input.session_id);
                if(!inbox||typeof forward?.target?.peer?.peer!=='string'||typeof forward.target.peer.address!=='string'
                  ||typeof forward.target.sessionId!=='string'||!forward.payload||typeof forward.payload!=='object')return;
                try{
                    await this.forwardContext({inbox,inputId:input.id,target:forward.target,payload:forward.payload});
                    db.query("UPDATE session_inputs SET receipt_json=json_remove(receipt_json,'$.contextForward'),updated_at=CURRENT_TIMESTAMP WHERE id=?").run(input.id);
                }catch(error){
                    if(error instanceof SessionOwnerError&&error.code==='PEER_CONTEXT_UNSUPPORTED'){
                        db.query("UPDATE session_inputs SET receipt_json=json_remove(json_set(coalesce(receipt_json,'{}'),'$.contextDelivery',json(?)),'$.contextForward'),updated_at=CURRENT_TIMESTAMP WHERE id=?")
                          .run(JSON.stringify({peer:forward.target.peer.peer,state:'failed',error:error.message}),input.id);
                        recordSessionEvent({eventId:`context-delivery-unsupported:${input.id}`,sessionId:input.session_id,inputId:input.id,
                          kind:'receipt',payload:{change:'context_refused',peer:forward.target.peer.peer}});
                    }else log('warn','peer_context_forward_waiting',{input_id:input.id,target:forward.target.sessionId,error:String(error).slice(0,300)});
                }
            });
            this.pendingAcceptedRecovery=pendingAcceptedRecovery;
            // A cancellation that arrived while a session was paused must revoke its already
            // queued turn. Reconcile historical cancellations too, before any account wake.
            // Driven from the few queued turns: starting from the requests walked every request's
            // stored text on each wake (2026-11-03).
            await this.scanRows<RequestRow>('session_communication_requests', `SELECT r.rowid AS reconciliation_rowid,r.* FROM turns t INDEXED BY turns_queued_order
                CROSS JOIN session_inputs i ON i.turn_id=t.id CROSS JOIN session_communication_requests r ON r.target_input_id=i.id
                WHERE r.outcome='canceled' AND t.status='queued' AND r.rowid<=? AND r.rowid>?
                ORDER BY r.rowid LIMIT 1`, request => db.transaction(()=>{
                    if(request.target_input_id&&cancelQueuedWithdrawnRequest(request.target_input_id))
                        withdrawUnstartedServiceInput(`canceled:${request.request_id}`,'The request was withdrawn before its worker began.');
                })());
            await this.scanRows<RequestRow>('session_communication_requests', `SELECT r.rowid AS reconciliation_rowid,r.* FROM session_communication_requests r
                JOIN session_inputs i ON i.id=r.target_input_id JOIN turns t ON t.id=i.turn_id
                WHERE r.outcome IS NULL AND r.overdue_at_ms IS NULL AND t.status='queued' AND r.rowid<=? AND r.rowid>?
                ORDER BY r.rowid LIMIT 1`, request => this.inspectProviderHold(request));
            if (this.now() >= this.nextRequestInspectionAt)
                await this.scanRows<RequestRow>('session_communication_requests', `SELECT rowid AS reconciliation_rowid,* FROM session_communication_requests
                    WHERE ${AWAITING_INSPECTION} AND request_id NOT IN (SELECT value FROM json_each(?))
                      AND due_at_ms<=? AND rowid<=? AND rowid>? ORDER BY rowid LIMIT 1`,
                    request => {
                        this.healthyRechecks.delete(request.request_id);
                        this.inspectOverdueRequest(request);
                    }, this.deferredRequestIds(this.now()), this.now());
            if (this.stopped) break;
            await this.scanQuietRequests();
            await this.scanParkedThreads();
            await auditUndeliveredReturns(this.now(), () => this.stopped);
            await this.scanExternalRequests();
            await this.scanRows<ChatGptObligationRow>('session_chatgpt_obligations',`SELECT rowid AS reconciliation_rowid,* FROM session_chatgpt_obligations INDEXED BY chatgpt_obligations_due
                WHERE state NOT IN ('resolved','withdrawn_by_tejas') AND due_at_ms IS NOT NULL AND due_at_ms<=?
                  AND rowid<=? AND rowid>? ORDER BY rowid LIMIT 1`,row=>this.recoverChatGptObligation(row),this.now());
            await this.scanRows<RequestRow>('session_communication_requests','SELECT rowid AS reconciliation_rowid,* FROM session_communication_requests WHERE outcome IS NULL AND rowid<=? AND rowid>? ORDER BY rowid LIMIT 1',
                request => this.schedule(`ask:${request.request_id}`, () => this.dispatch(this.row(request.request_id))));
            await this.scanRows<EventRow>('session_communication_events',"SELECT rowid AS reconciliation_rowid,* FROM session_communication_events INDEXED BY session_communication_events_pending_delivery WHERE status NOT IN ('received','retained') AND rowid<=? AND rowid>? ORDER BY rowid LIMIT 1",
                event => this.schedule(`event:${event.event_id}`, () => this.deliver(event)));
            if (!this.stopped) this.arm();
        }
    }
    wake() {
        if (this.stopped) return;
        this.reconciliationDirty = true;
        if (this.reconciliation) return;
        // The loop serves every session; it never inherits the reader of the request that woke it.
        this.reconciliation = outsideContentReader(() => new Promise<void>(resolve => setImmediate(resolve))
            .then(() => this.reconcile())
            .catch(error => {
                this.reconciliationDirty = false;
                this.disarm?.();
                this.disarm = null;
                this.dependencies.onError(error);
            })
            .finally(() => {
                this.reconciliation = null;
                if (this.reconciliationDirty && !this.stopped) this.wake();
            }));
    }
    private schedule(key: string, work: () => Promise<void>) {
        if (this.tasks.has(key)) {
            this.again.add(key);
            return;
        }
        const task = outsideContentReader(() => Promise.resolve().then(work));
        this.tasks.set(key, task);
        outsideContentReader(() => void task.catch(this.dependencies.onError).finally(() => {
            this.tasks.delete(key);
            if (this.again.delete(key) && !this.stopped)
                this.schedule(key, work);
        }));
    }
    private arm() {
        this.disarm?.();
        this.disarm = null;
        if (this.stopped)
            return;
        const now = this.now();
        const excluded = this.deferredRequestIds(now);
        const storedDue = db.query(`SELECT min(due_at_ms) AS due FROM session_communication_requests INDEXED BY session_communication_due
            WHERE ${AWAITING_INSPECTION} AND source_input_id IS NOT NULL AND target_input_id IS NOT NULL
              AND request_id NOT IN (SELECT value FROM json_each(?))`).get(excluded) as {due:number|null};
        let requestDue = storedDue.due ?? Infinity;
        for (const recheck of this.healthyRechecks.values()) requestDue = Math.min(requestDue, recheck.nextCheck);
        this.nextRequestInspectionAt = requestDue;
        for (const at of this.quietChecks.values()) requestDue = Math.min(requestDue, at);
        for (const at of this.parkedChecks.values()) requestDue = Math.min(requestDue, at);
        const chatGptNext=db.query(`SELECT min(due_at_ms) AS due FROM session_chatgpt_obligations INDEXED BY chatgpt_obligations_due
            WHERE state NOT IN ('resolved','withdrawn_by_tejas') AND due_at_ms IS NOT NULL`).get() as {due:number|null};
        if (requestDue === Infinity && chatGptNext.due===null && !this.pendingAcceptedRecovery&&!this.pendingLabConversations)
            return;
        const delay = Math.min(this.pendingLabConversations?30_000:Infinity,this.pendingAcceptedRecovery?60_000:Infinity,24 * 60 * 60_000,
            Math.max(0,requestDue-now),Math.max(0,(chatGptNext.due??Infinity)-now));
        if (this.dependencies.arm)
            this.disarm = this.dependencies.arm(() => outsideContentReader(() => this.wake()), delay);
        else {
            const timer = outsideContentReader(() => setTimeout(() => this.wake(), delay));
            timer.unref();
            this.disarm = () => clearTimeout(timer);
        }
    }
    start() { if (!this.stopped) return;
        this.stopped = false; this.startupReconciled = false;
        this.dependencies.owner.labConversations.start();
        this.detach = observeExecutionChanges(() => this.wake());
        // After the ending turn's transaction commits, so the wake sees the settled turn.
        this.detachTurnFacts = observeTurnFacts((turnId, kind) => { if (kind === 'terminal') queueMicrotask(() => { try { this.keepWorkingBackstop(turnId); } catch (error) { log('warn', 'keep_working_backstop_failed', { turn_id: turnId, error: error instanceof Error ? error.message : String(error) }); } }); });
        this.wake();
    }
    async idle() { do {
        await this.reconciliation;
        await Promise.all([...this.tasks.values()]);
    } while (this.tasks.size || this.reconciliation || this.reconciliationDirty); }
    async stop() { this.stopped = true; this.dependencies.owner.labConversations.stop(); this.reconciliationDirty = false; this.detach?.(); this.detach = null; this.detachTurnFacts?.(); this.detachTurnFacts = null; this.disarm?.(); this.disarm = null; const peerStop=this.dependencies.peers?.stop(); await this.reconciliation; await Promise.allSettled([...this.tasks.values()]); await peerStop; this.healthyRechecks.clear(); this.quietChecks.clear(); this.parkedChecks.clear(); this.quietWakeTimes = null; this.nextRequestInspectionAt = 0; }
}
