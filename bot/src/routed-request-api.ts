import {withContentReader,LabDisclosureError} from './lab-content-disclosure';
import {routeLabel,withTaskLabel} from './owner-task-labels';
import {readFileSync} from "node:fs";
import { finishedTodoRefusal, namedTodo } from './question-todos';
import {readRequirementState} from './requirement-records';
import {runRequirementCommand} from './requirement-command';
import {chmod} from "node:fs/promises";
import {removeUnboundSocket} from "./private-api-socket";
import {startForegroundGatewayProcess,type ForegroundPeer} from "./foreground-gateway-supervisor";
import { dirname,join } from "node:path";
import { lookupExecutions, readRoutedRequest, RETIRED_SLACK_ROUTING, type RoutedRequestCoordinator } from "./routed-requests";
import type { SessionCommunicationCoordinator } from './session-communication';
import type {SessionOwner} from './session-owner';
import {unopenableLinksWithReader} from './workspace-files';
import {refuseBrokenMicroUi,withMicroUiQuestionCheck} from './micro-ui-questions';
import {usageBreakdown} from './usage-breakdown';
import {startPresentationWorker} from './presentation-worker-supervisor';
import {log,logSinkCounters} from './log';
import {protectedOwnerReceipt} from './protected-owner-receipt';
import {ledgerDurabilityCounters,startLedgerDurability} from './ledger-durability';
import {protectedDurability} from './protected-durability-observation';
import {isTransientDatabaseError} from './database-retry';
import {BoardError} from './commons-board-service';
import {getAcceptedSessionInput} from './session-inputs';
import {getSessionById} from './state';
import {supersededBy,supersededAddress,withdrawnSuccessor} from './session-handoff';
import {recordDeploymentReleasePrepared,recordDeploymentReleaseActivationIntent,
  recordDeploymentReleaseActivated,registerDeploymentTurnReactionTargets,
  recordDeploymentTurnReactionDiscoveryFailure,claimDeploymentRun,recordDeploymentRunPhase,getDeploymentRun,
  getLastKnownGoodRelease,promoteDeploymentRelease,completeDeploymentRunOnOwner,
  failDeploymentRun,recordPreservedCheckout} from './deployment-state';
import {resolveDeploymentReactionTargets} from './deployment-reaction-provenance';
import {releaseFilesInUse} from './executions';
import {defaultReleaseEnvironment,TrustedRootReleaseManager} from './deployment-release';
import {enrollNativePipelineContinuation,tickNativePipelineContinuation} from './native-pipeline-continuation-owner';
import {runnerRoutes} from './runner-routes';
import {claudeTerminalTurn} from './claude-terminal-turn';
import {listReadHead} from './presentation-topic-reader';
import {activeGrafanaAlerts,type GrafanaFiringEvidence,type GrafanaRecoveryEvidence} from './grafana-alerts';
import type {unfiledReceivedInputs} from './session-topics';

function requestFailure(request:Request,error:unknown):Response {
  const transient=isTransientDatabaseError(error);
  const code=String((error as {code?:unknown})?.code??'');
  if(transient||/^SQLITE_[A-Z_]+$/.test(code)) {
    const path=new URL(request.url).pathname;
    const operation=/^\/(?:session-communication|external)\/([a-z-]+)$/.exec(path)?.[1]??'other';
    const stack=error instanceof Error?error.stack?.split('\n').filter(line=>/^\s+at /.test(line)).slice(0,5).map(line=>line.trim().slice(0,300)):undefined;
    log('error','native_command_database_failed',{operation,code:/^SQLITE_[A-Z_]+$/.test(code)?code:'SQLITE_BUSY',transient,stack});
  }
  const boardStatus=error instanceof LabDisclosureError?error.status:error instanceof BoardError&&error.status>=400&&error.status<500?error.status:400;
  return Response.json({error:error instanceof Error?error.message:'Request API failed.'},{status:transient?503:boardStatus});
}

/** Routes shared by the root-only owner socket and the authenticated peer listener. */
const startedAt=new Date().toISOString();
const release=(()=>{
  const supplied=process.env.CONCIERGE_RUNTIME_GIT_SHA;
  if(/^[0-9a-f]{40}$/.test(supplied??''))return supplied!;
  try {const commit=JSON.parse(readFileSync(process.env.CONCIERGE_RELEASE_MANIFEST??'', 'utf8')).git_commit;
    return /^[0-9a-f]{40}$/.test(commit)?commit:null;} catch{return null;}
})();
/**
 * A post or reply that names files he cannot open tells its author at once, beside the receipt,
 * so the agent sends a path that opens; nothing is refused (agents are never handcuffed).
 */
async function withLinkCheck<T>(result:T,input:{text?:unknown;source?:{input_id?:unknown}},owner?:SessionOwner):Promise<T|(T&{unopenable_links:unknown[];warning:string})>{
  if(!owner||typeof input?.text!=='string'||!result||typeof result!=='object')return result;
  // Relative references are judged from the folder the posting agent works in, where an agent
  // writes them from; the reader looks in the same two places.
  const posting=typeof input.source?.input_id==='string'?getAcceptedSessionInput(input.source.input_id):null;
  let cwd:string|undefined;
  try{const meta=posting?JSON.parse(getSessionById(posting.session_id)?.native_metadata_json??'{}'):null;cwd=typeof meta?.cwd==='string'&&meta.cwd.startsWith('/')?meta.cwd:undefined;}catch{cwd=undefined;}
  const refused=await unopenableLinksWithReader(input.text,(path,from)=>owner.file(path,null,from),cwd);
  if(!refused.length)return result;
  return {...result,unopenable_links:refused,
    warning:`Posted, but ${refused.length===1?'this file link':'these file links'} will not open for Tejas: ${refused.map(link=>`${link.path} (${link.reason})`).join('; ')}. Move the file somewhere it opens or send a corrected path.`};
}

/** The router's own questions name to-dos too; one he already finished refuses the declaration before it can ring him. */
async function refuseFinishedTodoQuestions(input:any):Promise<void>{
  if(input?.verb!=='questions'||!Array.isArray(input.questions))return;
  for(const item of input.questions){
    const id=typeof item?.todo==='string'?item.todo.trim():'';
    if(!id||id==='none')continue;
    const todo=await namedTodo(id);
    if(todo===null)throw new Error(`He has no to-do "${id}". Name one of his to-dos by its exact id, or "todo": "none".`);
    if(todo!=='unavailable'){const refusal=finishedTodoRefusal(todo);if(refusal)throw new Error(refusal);}
  }
}
/** The named to-do's current state, read from thnkr.ing; a caller can never supply it. */
async function withTodoState(input:any):Promise<any>{
  const {todo_checked:_ignored,...rest}=input??{};
  const id=typeof rest.todo==='string'?rest.todo.trim():'';
  if(!id||id==='none')return rest;
  return {...rest,todo_checked:await namedTodo(id)};
}

/**
 * The requirement records a completed reply is judged against, read from thnkr.ing now; a caller can
 * never supply them. A reply that closes nothing (failed, needs_decision, partial) is never read.
 */
async function withRequirementState(input:any,sessions:SessionCommunicationCoordinator):Promise<any>{
  const {requirements_state:_ignored,...rest}=input??{};
  if(!rest.final||rest.workDisposition!=='completed'||typeof rest.request_id!=='string')return rest;
  const retained=sessions.retainedReplyRequirements(rest);
  if(retained!==undefined)return {...rest,requirements_state:retained};
  const refs=sessions.requirementRefs(rest.request_id);
  const state=refs?await readRequirementState(refs.ids,refs.topic,refs.items):null;
  return {...rest,requirements_state:state};
}

export function requestApiHandler(_coordinator: RoutedRequestCoordinator | null, workspaceUrl?: string | null, sessions?:SessionCommunicationCoordinator,owner?:SessionOwner) {
  const handle=async function handleRoutedRequest(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const native=await owner?.handle(request);
      if(native)return native;
      if (request.method === 'POST' && url.pathname.startsWith('/session-communication/') && sessions) {
        const operation = url.pathname.slice('/session-communication/'.length);
        const input = await request.json();
        if (operation === 'claude-terminal-turn') {
          if(request.headers.has('x-concierge-agent-principal')||request.headers.has('x-concierge-verified-peer'))
            return Response.json({error:'Terminal prompts register on their local owner only.'},{status:403});
          return Response.json(claudeTerminalTurn(input));
        }
        const sourceInput=typeof input?.source?.input_id==='string'?getAcceptedSessionInput(input.source.input_id):null;
        const successor=sourceInput?supersededBy(sourceInput.session_id):null;
        const withdrawn=sourceInput?withdrawnSuccessor(sourceInput.session_id):false;
        const readOnly=operation==='search'||operation==='projects'||operation==='agents'||operation==='peers'||operation==='usage'||operation==='history-storage'
          ||operation==='pause'&&input.verb==='status'
          ||operation==='get'||operation==='context'||operation==='obligations'
          ||operation==='board'&&input.verb==='read'||operation==='watch'&&input.verb==='list'
          ||operation==='saved'&&input.verb==='list'||operation==='topics'&&['read','list','questions','followers','area.list','area.suggest'].includes(input.verb);
        if(successor&&operation!=='outcome'&&!readOnly)
          return Response.json({error:`This session is superseded by ${successor}; use ${supersededAddress(sourceInput!.session_id)} for owner writes.`,successor,successorAddress:supersededAddress(sourceInput!.session_id),code:'SESSION_SUPERSEDED'},{status:409});
        if(withdrawn&&operation!=='outcome'&&!readOnly)
          return Response.json({error:'This proposed handoff was withdrawn; this successor cannot write.',code:'HANDOFF_WITHDRAWN'},{status:409});
        if (operation === 'search') return Response.json(await sessions.search(input));
        if (operation === 'projects') return Response.json(await sessions.projects(input));
        if (operation === 'agents') {
          sessions.agents(input);
          const stateDir=process.env.CONCIERGE_STATE_DB?dirname(process.env.CONCIERGE_STATE_DB)
            :process.env.CONCIERGE_STATE_DIR||'/root/.local/state/concierge';
          return fetch('http://localhost/sessions/v1/presentation/agents',
            {unix:join(stateDir,'requests.sock'),signal:AbortSignal.timeout(8_000)} as RequestInit);
        }
        if (operation === 'agent-bind') return Response.json(sessions.bindAgent(input));
        if (operation === 'peers') return Response.json(await sessions.peerInventory(input));
        if (operation === 'usage') {
          const current=sessions.usage(input);
          return Response.json(input.by_session
            ? await usageBreakdown(input.period==='week'?'week':'today') : current);
        }
        if (operation === 'history-storage') return Response.json(sessions.historyStorage(input));
        if (operation === 'auth-switch') return Response.json(await sessions.switchCodexAccount(input));
        if (operation === 'saved') return Response.json(sessions.saved(input));
        if (operation === 'snooze') return Response.json(sessions.snooze(input));
        if (operation === 'drill') return Response.json(sessions.signInDrill(input));
        if (operation === 'keep-working') return Response.json(sessions.keepWorking(input));
        if (operation === 'pause') return Response.json(await sessions.pause(input));
        if (operation === 'control') return Response.json(sessions.control(input));
        if (operation === 'watch') {
          // A runner's own token names its machine for certain: that wins over what the helper sent.
          // A run token or the local socket carries no machine, so the helper's runner name stands
          // (agents are never handcuffed; docs/architecture/WATCHES.md "Which machine").
          const principal=request.headers.get('x-concierge-agent-principal');
          const runner=principal?.startsWith('runner:')?principal.slice('runner:'.length):input.runner;
          return Response.json(await sessions.watch({...input,...(runner?{runner}:{})}));
        }
        if (operation === 'handoff') return Response.json(await sessions.handoff(input));
        if (operation === 'obligations') return Response.json(await sessions.obligations(input));
        if (operation === 'agent-test-scope') return Response.json(sessions.agentTestScopeDiagnostic(input));
        if (operation === 'mutation-admission') return Response.json(sessions.mutationAdmission(input));
        if (operation === 'open') return Response.json(await sessions.openLink(input));
        if (operation === 'board') return Response.json(await sessions.board(input));
        if (operation === 'owed') {
          const stateDir=process.env.CONCIERGE_STATE_DB?dirname(process.env.CONCIERGE_STATE_DB)
            :process.env.CONCIERGE_STATE_DIR||'/root/.local/state/concierge';
          const result=await sessions.owed(input,async(sessionId,turnId,signal)=>{
            const query=new URLSearchParams({sessionId:String(sessionId),turnId:String(turnId)});
            const response=await fetch(`http://localhost/internal/owed-unfiled?${query}`,{
              unix:join(stateDir,'requests.sock'),signal,
            } as RequestInit);
            if(!response.ok)throw new Error('The Inbox filing read is unavailable.');
            const body=await response.json() as {unfiled?:unknown};
            if(!Array.isArray(body.unfiled))throw new Error('The Inbox filing read returned an invalid result.');
            return body.unfiled as ReturnType<typeof unfiledReceivedInputs>;
          },request.signal);
          if(!result.ok)return Response.json({error:{code:result.code,message:result.message}},{status:result.status});
          return Response.json(result.value);
        }
        if (operation === 'mac-need') return Response.json(sessions.macNeed(input));
        if (operation === 'edit-gate') return Response.json(sessions.editGate(input));
        if (operation === 'model-start-gate') return Response.json(sessions.modelStartGate(input));
        if (operation === 'edit-reason') return Response.json(sessions.editReason(input));
        if (operation === 'refusal-resolve') return Response.json(sessions.resolveRefusal(input));
        if (operation === 'codex-maintenance') return Response.json(await sessions.codexMaintenance(input));
        if (operation === 'journal-review') return Response.json(await sessions.journalReview(input));
        if (operation === 'note') return Response.json(await sessions.note(input));
        if (operation === 'title') return Response.json(sessions.title(input));
        if (operation === 'move') return Response.json(await sessions.move(input));
        if (operation === 'repair-home') return Response.json(await sessions.repairHome(input));
        // A broken micro UI card is refused before anything is recorded (micro-ui-questions.ts).
        if (operation === 'post'||operation === 'outcome'||operation === 'reply') await refuseBrokenMicroUi(input?.text);
        if (operation === 'post') return Response.json(await withLinkCheck(sessions.post(input),input,owner));
        if (operation === 'outcome') {
          await sessions.prepareHeldResolutionCompletion(input);
          const prepared=await withTodoState(input);
          const watchWait=await sessions.prepareOutcomeWatchWait(prepared);
          return Response.json(await withMicroUiQuestionCheck(sessions.outcome(prepared,watchWait),input));
        }
        if (operation === 'answer') return Response.json(sessions.handleChatGptAnswer(input));
        if (operation === 'legacy-link') return Response.json(sessions.classifyLegacyChatGpt(input));
        if (operation === 'chatgpt-recover') return Response.json(await sessions.recoverChatGptNeverSent(input));
        if (operation === 'chatgpt-reconcile') return Response.json(await sessions.reconcileChatGptExistingEffect(input));
        if (operation === 'codex-recover') return Response.json(await sessions.recoverCodexNeverAcknowledged(input));
        if (operation === 'attention-withdraw') return Response.json(sessions.withdrawAttention(input));
        if (operation === 'thread') return Response.json(sessions.thread(input));
        if (operation === 'topics') {
            await refuseFinishedTodoQuestions(input);
            const listHead=input.verb==='list'?await listReadHead(typeof input.cursor==='string'?input.cursor:null,request.signal):undefined;
            return Response.json(await sessions.topics(input,listHead));
        }
        if (operation === 'context') return Response.json(await sessions.context(input));
        if (operation === 'ask') return Response.json(await sessions.ask(input), {status:202});
        if (operation === 'reply-notification') return Response.json(sessions.reconcileReplyNotification(input));
        if (operation === 'reply') {
          await sessions.prepareHeldResolutionCompletion(input);
          const deliver=async(child:any,grouped=false)=>withMicroUiQuestionCheck(await withLinkCheck(await sessions.reply(await withRequirementState(await withTodoState(child),sessions),grouped),child,owner),child);
          if (input.also !== undefined) {
            // Enrichment is read separately at each child, as it was for separate router calls.
            const {requirements_state:_requirements,todo_checked:_todo,...command}=input;
            return Response.json(await sessions.replyGroup(command,child=>deliver(child,true)));
          }
          return Response.json(await deliver(input));
        }
        if (operation === 'request-requirements') return Response.json(await sessions.redeclareRequirements(input));
        if (operation === 'requirements') {
          try{const answer=await runRequirementCommand(input,owner);return Response.json(answer.body,{status:answer.status||502});}
          catch(error){return Response.json({error:{code:'REQUIREMENTS_UNAVAILABLE',message:error instanceof Error?error.message:'thnkr.ing could not be reached for the requirement record.'}},{status:502});}
        }
        if (operation === 'get') return Response.json(sessions.get(input));
        if (operation === 'cancel') return Response.json(sessions.cancel(input));
      }
      if (request.method === 'POST' && (url.pathname === '/requests' || /^\/requests\/[0-9a-f-]+\/recover$/.test(url.pathname)))
        return Response.json({error:RETIRED_SLACK_ROUTING,code:'slack_routing_retired'},{status:410});
      if (request.method === 'GET' && url.pathname.startsWith('/requests/')) {
        return Response.json(readRoutedRequest(url.pathname.slice('/requests/'.length)));
      }
      if (request.method === 'GET' && url.pathname === '/executions') {
        const parameters = url.searchParams;
        return Response.json(lookupExecutions({ channel: parameters.get('channel') || '', beforeTs: parameters.get('before_ts') || '',
          rootTs: parameters.get('root_ts') || undefined,
          sessionId: parameters.has('session_id') ? Number(parameters.get('session_id')) : undefined,
          turnId: parameters.has('turn_id') ? Number(parameters.get('turn_id')) : undefined }, workspaceUrl));
      }
      return Response.json({ error: 'Unknown request API route.' }, { status: 404 });
    } catch (error) {
      return requestFailure(request,error);
    }
  };
  return (request:Request)=>withContentReader(request,()=>handle(request));
}

/** Capabilities installed only on the root-private Unix socket, never on the peer listener. */
export function localOwnerRequestApiHandler(shared:(request:Request)=>Promise<Response>,sessions?:SessionCommunicationCoordinator,owner?:SessionOwner) {
  const handle=localOwnerRequest(shared,sessions,owner);
  // Runner routes and the other local capabilities are owner work too: a block in them is named
  // by route (2026-11-05: a 6.6 s runner-route transaction ran unlabelled inside a 10.9 s block).
  return function fetch(request:Request):Promise<Response> {
    return withTaskLabel(routeLabel('routed',request.method,new URL(request.url).pathname),()=>handle(request));
  };
}

function localOwnerRequest(shared:(request:Request)=>Promise<Response>,sessions?:SessionCommunicationCoordinator,owner?:SessionOwner) {
  return async function fetch(request:Request):Promise<Response> {
    try {
      const url=new URL(request.url);
      if(url.pathname.startsWith('/runner/v1/')&&owner)return await runnerRoutes(request,url);
      if(request.method==='GET'&&url.pathname==='/internal/session-search-meaning'&&owner)
        return Response.json({meaning:await owner.searchMeaning(url.searchParams.get('searchId'))});
      if(request.method==='GET'&&url.pathname==='/internal/auth-ephemera'&&owner)
        return Response.json(owner.authEphemera());
      if(request.method==='POST'&&url.pathname==='/internal/auth-refresh'&&owner)
        return Response.json(await owner.refreshAuthEphemera());
      if(request.method==='GET'&&url.pathname==='/supervisor/ping')
        return Response.json({ok:true,pid:process.pid,startedAt,release,logging:logSinkCounters(),ledgerDurability:ledgerDurabilityCounters()});
      if(request.method==='GET'&&url.pathname==='/internal/deployment-release-capabilities'&&owner)
        return Response.json({publication:1,pid:process.pid,release});
      if(request.method==='GET'&&url.pathname==='/supervisor/durability')
        return Response.json(protectedDurability.snapshot());
      // The outside Grafana reconciler (remote-box) reads retained firing episodes and submits
      // recoveries and new episodes Grafana recorded but whose notification this receiver never accepted.
      if(url.pathname==='/grafana/v1/firing'||url.pathname==='/grafana/v1/recoveries'||url.pathname==='/grafana/v1/firings'){
        const alerts=activeGrafanaAlerts();
        if(!alerts)return Response.json({error:'alert_receiver_unavailable'},{status:503});
        if(request.method==='GET'&&url.pathname==='/grafana/v1/firing')return Response.json({episodes:alerts.firing()});
        if(request.method==='POST'&&url.pathname==='/grafana/v1/recoveries'){
          const result=alerts.reconcileRecovery(await request.json() as GrafanaRecoveryEvidence);
          return Response.json(result,{status:result.status});
        }
        if(request.method==='POST'&&url.pathname==='/grafana/v1/firings'){
          const result=alerts.reconcileFiring(await request.json() as GrafanaFiringEvidence);
          return Response.json(result,{status:result.status});
        }
        return Response.json({error:'method_not_allowed'},{status:405});
      }
      if(request.method==='GET'&&url.pathname==='/internal/deployment-last-known-good'&&owner)
        return Response.json(getLastKnownGoodRelease());
      if(request.method==='GET'&&url.pathname==='/internal/deployment-release-files-in-use'&&owner)
        return Response.json(releaseFilesInUse());
      if(request.method==='POST'&&url.pathname==='/internal/native-pipeline-continuation'&&owner){
        const input=await request.json() as any;
        if(typeof input?.id!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(input.id))
          throw new Error('An exact continuation ID is required.');
        if(input.operation==='enroll')return Response.json(enrollNativePipelineContinuation(input.id,input.payload));
        if(input.operation==='tick')return Response.json(await tickNativePipelineContinuation(input.id));
        throw new Error('Unknown continuation operation.');
      }
      if(request.method==='POST'&&url.pathname==='/internal/deployment-release'&&owner){
        const input=await request.json() as any;
        const operation=String(input?.operation??'');
        const filePublication=['activate-files','activate-control-files','restore-files'].includes(operation);
        if(!filePublication&&!/^[0-9a-f-]{36}$/.test(input?.runId??''))throw new Error('Invalid deployment run.');
        if(operation==='promote-and-activate-control'){
          if(typeof input.artifactPath!=='string'||!input.artifactPath.startsWith('/')
            ||typeof input.artifactDigest!=='string'||!/^[a-f0-9]{64}$/.test(input.artifactDigest))
            throw new Error('A verified release artifact and digest are required.');
          const repositoryRoot=process.env.CONCIERGE_REPO||'/var/lib/slack-concierge-deployment/source';
          const manager=new TrustedRootReleaseManager(defaultReleaseEnvironment(repositoryRoot));
          const release=manager.verify(input.artifactPath);
          if(release.artifact_digest!==input.artifactDigest)throw new Error('Promoted artifact path and digest disagree.');
          // Preflight before the ledger promotion, then keep promotion and pointer publication
          // in this owner turn. No recovery marker can appear between this gate and the rename.
          manager.verifyControlActivation(input.artifactPath);
          const promoted=promoteDeploymentRelease(input.runId,input.artifactDigest);
          const manifest=manager.activateControl(input.artifactPath);
          return Response.json({promoted,manifest});
        }
        // Pointer checks and publication stay in this synchronous owner turn. Recovery publishes
        // its reader requirement in the same event loop, so no stale cross-process precheck can
        // survive a requirement publication.
        if(filePublication){
          if(typeof input.artifactPath!=='string'||!input.artifactPath.startsWith('/'))
            throw new Error('A verified release artifact path is required.');
          const repositoryRoot=process.env.CONCIERGE_REPO||'/var/lib/slack-concierge-deployment/source';
          const manager=new TrustedRootReleaseManager(defaultReleaseEnvironment(repositoryRoot));
          if(operation==='activate-files')return Response.json(manager.activate(input.artifactPath));
          if(operation==='activate-control-files')return Response.json(manager.activateControl(input.artifactPath));
          return Response.json(manager.restore(input.artifactPath));
        }
        if(input.operation==='resolve-reaction-tokens'){
          if(!Array.isArray(input.tokens)||!input.tokens.every((token:unknown)=>
            typeof token==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(token)))
            throw new Error('Invalid reaction provenance.');
          return Response.json(resolveDeploymentReactionTargets(input.tokens));
        }
        if(input.operation==='prepared')return Response.json(recordDeploymentReleasePrepared(input.runId,input.artifactPath,input.manifest));
        if(input.operation==='activation-intent')return Response.json(recordDeploymentReleaseActivationIntent(input.runId,input.artifactDigest,input.allowSupersede===true));
        if(input.operation==='reaction-targets')return Response.json(registerDeploymentTurnReactionTargets(input.runId,input.targets,'deploying'));
        if(input.operation==='reaction-discovery-failed'){
          recordDeploymentTurnReactionDiscoveryFailure(input.runId,input.message);
          return Response.json({ok:true});
        }
        if(input.operation==='activated'){
          recordDeploymentReleaseActivated(input.runId,input.artifactDigest);
          return Response.json({ok:true});
        }
        if(input.operation==='promote')return Response.json(promoteDeploymentRelease(input.runId,input.artifactDigest));
        throw new Error('Unknown deployment release operation.');
      }
      if(request.method==='POST'&&url.pathname==='/internal/deployment-run'&&owner){
        const input=await request.json() as any;
        if(!/^[0-9a-f-]{36}$/.test(input?.runId??''))throw new Error('Invalid deployment run.');
        if(input.operation==='show')return Response.json(getDeploymentRun(input.runId));
        if(input.operation==='desired'){
          const run=getDeploymentRun(input.runId);
          if(!run)throw new Error('The deployment run does not exist.');
          return Response.json({desired_commit:run.desired_commit??null,activated:run.activation_state!==null});
        }
        if(input.operation==='claim'){
          if(!Number.isSafeInteger(input.pid)||input.pid<=1||typeof input.bootId!=='string'||typeof input.startTicks!=='string')
            throw new Error('Invalid deployment runner identity.');
          try {return Response.json(claimDeploymentRun({runId:input.runId,pid:input.pid,bootId:input.bootId,startTicks:input.startTicks}));}
          catch(error){
            const run=getDeploymentRun(input.runId);
            if(run&&['succeeded','failed','ambiguous'].includes(run.status))return Response.json({terminal:true,run});
            if(run?.repair_state&&run.repair_state!=='retrying')return Response.json({repairOwned:true,run});
            throw error;
          }
        }
        if(input.operation==='phase'){
          if(!['updating','restarting','verifying','releasing'].includes(input.phase)
            ||!input.detail||typeof input.detail!=='object'||Array.isArray(input.detail))
            throw new Error('Invalid deployment phase.');
          return Response.json(recordDeploymentRunPhase(input.runId,input.phase,input.detail));
        }
        if(input.operation==='succeed'){
          if(typeof input.repo!=='string'||!input.repo.startsWith('/')
            ||!/^([0-9a-f]{40})$/.test(input.deployedCommit??'')
            ||typeof input.serviceInvocationId!=='string'||!input.serviceInvocationId
            ||!input.evidence||typeof input.evidence!=='object'||Array.isArray(input.evidence))
            throw new Error('Invalid deployment completion evidence.');
          return Response.json(await completeDeploymentRunOnOwner(input));
        }
        if(input.operation==='fail'){
          if(typeof input.error!=='string'||!input.error
            ||!['failed','ambiguous'].includes(input.outcome)
            ||!input.options||typeof input.options!=='object'||Array.isArray(input.options))
            throw new Error('Invalid deployment failure evidence.');
          return Response.json(failDeploymentRun(input.runId,input.error,input.outcome,input.options));
        }
        if(input.operation==='preserved-checkout'){
          if(typeof input.branch!=='string'||typeof input.worktree!=='string'
            ||typeof input.commit!=='string'||typeof input.files!=='string')
            throw new Error('Invalid preserved checkout evidence.');
          return Response.json(recordPreservedCheckout(input));
        }
        throw new Error('Unknown deployment run operation.');
      }
      if(request.method==='POST'&&url.pathname==='/external/capture'&&owner) {
        const input=await request.json() as any;
        if(!/^[a-z][a-z0-9-]{2,40}$/.test(input?.name))throw new Error('Invalid outside agent name.');
        return Response.json(owner.acceptInboxCapture({source:{kind:'outside-agent',id:input.id,recordedAt:input.recordedAt,
          title:`Outside agent · ${input.name}`,metadata:{outsideAgent:input.name}},text:input.text,files:input.files}),{status:202});
      }
      if(request.method==='POST'&&url.pathname==='/external/ask'&&sessions)
        return Response.json(sessions.externalAsk(await request.json()),{status:202});
      if(request.method==='POST'&&url.pathname==='/external/get'&&sessions){
        const input=await request.json() as {name:string;request_id:string};
        return Response.json(sessions.externalGet(input.name,input.request_id));
      }
      if(request.method==='POST'&&url.pathname==='/external/withdraw'&&sessions)
        return Response.json(sessions.externalWithdraw(await request.json()));
      return shared(request);
    } catch(error) {
      return requestFailure(request,error);
    }
  };
}

export async function startRoutedRequestApi(stateDir: string, coordinator: RoutedRequestCoordinator | null, workspaceUrl?: string | null, sessions?:SessionCommunicationCoordinator,owner?:SessionOwner,peer?:ForegroundPeer|null) {
  const path = join(stateDir, "request-owner.sock");
  // A killed listener leaves its filesystem entry behind; normal close removes it.
  await removeUnboundSocket(path);
  const handle=localOwnerRequestApiHandler(requestApiHandler(coordinator,workspaceUrl,sessions,owner),sessions,owner);
  const server = Bun.serve({
    unix: path,
    idleTimeout: 0,
    // A command's answer is its receipt, so it leaves only once the rows it reports are on disk.
    // Reads answer at once: the supervisor's liveness ping must never wait for the disk.
    fetch: async request=>{
      try {
        return request.method==='GET'?await handle(request):await protectedOwnerReceipt(()=>handle(request),
          request.headers.get('x-concierge-admission-id')??undefined);
      } catch(error) {return requestFailure(request,error);}
    },
  });
  if(owner)startLedgerDurability(stateDir);
  let stopPresentation:ReturnType<typeof startPresentationWorker>|undefined;
  let stopGateway:Awaited<ReturnType<typeof startForegroundGatewayProcess>>|undefined;
  try {
    await chmod(path, 0o600);
    // First-run creation belongs to the canonical writer, never to a GET reader.
    try {owner?.inbox();}
    catch(error) {
      // A machine without the Inbox project can still serve its other sessions.
      // It retains the same explicit unavailable capability as the old Inbox GET.
      if((error as {code?:string}).code!=='PROJECT_UNAVAILABLE')throw error;
      log('info','inbox_project_unavailable_at_startup');
    }
    // Every accepting canonical owner serves prepared reads, regardless of its adapters.
    // Start only after the exclusive socket bind, so a refused second owner spawns nothing.
    if(owner)stopPresentation=startPresentationWorker();
    stopGateway=await startForegroundGatewayProcess(stateDir,path,peer);
  } catch(error) {
    await server.stop(true);
    await stopPresentation?.();
    throw error;
  }
  let stopping:Promise<void>|null=null,gatewayStopping:Promise<void>|null=null;
  const closeRelays=()=>gatewayStopping??=stopGateway?.(false)??Promise.resolve();
  return {
    // A graceful stop ends every request surface but leaves the front door's open relays (a Codex
    // turn's App Server connection on a runner) until `closeRelays`, the drain's last step.
    stop:(closeActiveConnections=false)=>stopping??=(async()=>{
      try {
        if(closeActiveConnections)await (gatewayStopping??=stopGateway?.(true)??Promise.resolve());
        else stopGateway?.stopListening();
        await server.stop(closeActiveConnections);
      }
      finally {await stopPresentation?.();}
    })(),
    closeRelays,
  };
}
