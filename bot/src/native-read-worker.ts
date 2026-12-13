import {withContentReader,contentReader,LabDisclosureError} from './lab-content-disclosure';
import {chmodSync,lstatSync,readFileSync,unlinkSync} from 'node:fs';
import {createConnection} from 'node:net';
import {classifyNativeReadRoute,assertNativeReadRouteCoverage} from './native-read-routes';
import type {ProviderAuthEphemera} from './provider-auth-ephemera';
import {PeerAccountAnswers} from './peer-account-answers';
import type {MeaningSearch} from './meaning-index';
import {OWNER_READ_RESPONSE_MS} from './owner-transport-policy';
import {logSinkCounters} from './log';
import {log} from './log';
import {observeStorageOperation,type StorageWork} from './storage-observation';
import {exitWithin,exitWithParent,PARENT_GONE_EXIT_MS} from './exit-with-parent';
import {withHistoryReadPhases,type HistoryReadPhases} from './history-read-phases';

if(process.env.CONCIERGE_READ_WORKER!=='1')throw new Error('NATIVE_READ_WORKER_REQUIRED');
const socket=process.env.CONCIERGE_READ_SOCKET;
const ownerSocket=process.env.CONCIERGE_OWNER_INTERNAL_SOCKET;
if(!socket||!ownerSocket)throw new Error('NATIVE_READ_SOCKETS_REQUIRED');
assertNativeReadRouteCoverage();

// A stale inode may be removed only after proving no listener owns it. A live socket is never replaced.
async function removeUnboundSocket(path:string){
  let original:ReturnType<typeof lstatSync>;
  try{original=lstatSync(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  if(!original.isSocket())throw new Error('Read API path is not a socket.');
  if(process.platform==='linux'){
    const bound=readFileSync('/proc/net/unix','utf8').split('\n')
      .map(line=>line.match(/^\S+(?:\s+\S+){6}\s+(.+)$/)?.[1]);
    if(bound.includes(path))throw new Error('Read API already has a live listener.');
  }else{
    const live=await new Promise<boolean>((resolve,reject)=>{
      const connection=createConnection(path);
      connection.once('connect',()=>{connection.destroy();resolve(true);});
      connection.once('error',error=>{
        if(['ECONNREFUSED','ENOENT'].includes((error as NodeJS.ErrnoException).code??''))resolve(false);
        else reject(error);
      });
    });
    if(live)throw new Error('Read API already has a live listener.');
  }
  const current=lstatSync(path);
  if(!current.isSocket()||current.dev!==original.dev||current.ino!==original.ino)
    throw new Error('Read API socket changed during startup.');
  unlinkSync(path);
}

const {createNativeReadComposition}=await import('./native-read-composition');
const {providerAuthRead}=await import('./provider-auth-read');
const {peerSettings}=await import('./session-peers');
const {SessionOwnerError}=await import('./session-owner');
const {WorkspaceFileError,expandHome}=await import('./workspace-files');
const composition=createNativeReadComposition(process.env.CONCIERGE_WORKSPACE_ROOT||'/root/workspace',
  process.env.CONCIERGE_SESSION_CAPABILITY_SOCKET);
const peers=peerSettings();
const self=peers.self??process.env.CONCIERGE_PEER_NAME??'cloud';
const peerAnswers=new PeerAccountAnswers();
// Keep all request costs as counters; one ordinary completion in 100 is enough
// to retain examples without recreating the per-request journal write load.
const requests={completed:0,failed:0,slow:0,totalDurationMs:0,maxDurationMs:0,logSampledOut:0};

function failure(status:number,code:string,message:string){return Response.json({error:{code,message}},{status});}
/** A page over its declared size is refused, and said so in the log: on 2026-11-16 the usage breakdown was refused for both periods with nothing logged. */
function overBudget(route:string,bytes:number,max:number){
  log('warn','owner_read_budget_refused',{route,bytes,max_bytes:max});
  return failure(503,'READ_BUDGET_EXCEEDED','This page exceeded its declared read size.');
}
async function capped(response:Response,max:number,route:string):Promise<Response>{
  if(max<=0)return response;
  const header=Number(response.headers.get('content-length'));
  if(header>max)return overBudget(route,header,max);
  if(response.headers.has('content-length'))return response;
  const body=await response.arrayBuffer();
  if(body.byteLength>max)return overBudget(route,body.byteLength,max);
  const headers=new Headers(response.headers);headers.set('content-length',String(body.byteLength));
  return new Response(body,{status:response.status,statusText:response.statusText,headers});
}
/** The owner starts meaning alongside this executor's searches; await it only at the merge. */
async function ownerSearchMeaning(searchId:string):Promise<MeaningSearch|null> {
  const response=await fetch('http://localhost/internal/session-search-meaning?'+new URLSearchParams({searchId}),
    {unix:ownerSocket,signal:AbortSignal.timeout(OWNER_READ_RESPONSE_MS)} as RequestInit);
  if(!response.ok){await response.body?.cancel();throw new Error('SEARCH_MEANING_UNAVAILABLE');}
  const value=await response.json() as {meaning:MeaningSearch|null};
  if(!value||!Object.hasOwn(value,'meaning')||(value.meaning!==null&&(!Array.isArray(value.meaning.hits)||typeof value.meaning.available!=='boolean')))
    throw new Error('SEARCH_MEANING_INVALID');
  return value.meaning;
}
async function ownerEphemera(fresh=false):Promise<ProviderAuthEphemera>{
  let response:Response;
  try{response=await fetch(`http://localhost/internal/${fresh?'auth-refresh':'auth-ephemera'}`,
    {unix:ownerSocket,method:fresh?'POST':'GET',signal:AbortSignal.timeout(750)} as RequestInit);}
  catch{throw new SessionOwnerError('Current sign-in state is unavailable; account status cannot be verified.',503,'AUTH_EPHEMERA_UNAVAILABLE');}
  if(!response.ok)throw new SessionOwnerError('Current sign-in state is unavailable; account status cannot be verified.',503,'AUTH_EPHEMERA_UNAVAILABLE');
  const value=await response.json() as ProviderAuthEphemera;
  if(!value||typeof value.observedAtMs!=='number'||typeof value.codexPending!=='boolean'||
    typeof value.claudePending!=='boolean'||typeof value.checking!=='boolean'||
    typeof value.usageRefreshing!=='boolean'||!value.lastSignIn||!value.accountFallback)
    throw new SessionOwnerError('Current sign-in state is invalid.',503,'AUTH_EPHEMERA_INVALID');
  return value;
}
function peerByName(name:string){return peers.peers.find(peer=>peer.name===name)??null;}
function peerForPath(path:string){
  const expanded=expandHome(path);
  return peers.peers.find(peer=>peer.paths.some(root=>expanded.startsWith(root)))?.name??null;
}
async function peerGet(name:string,path:string,timeoutMs:number):Promise<unknown>{
  const peer=peerByName(name);
  if(!peer||!peers.token)throw new SessionOwnerError(`This machine does not know ${name}.`,404,'MACHINE_UNKNOWN');
  let response:Response;
  try{response=await fetch(peer.url+path,{headers:{authorization:`Bearer ${peers.token}`,accept:'application/json'},signal:AbortSignal.timeout(timeoutMs)});}
  catch{throw new SessionOwnerError(`${name} is not answering, so its provider accounts cannot be reached right now.`,424,'MACHINE_UNREACHABLE');}
  const body=await response.json().catch(()=>null) as any;
  if(!response.ok)throw new SessionOwnerError(body?.error?.message??`${name} refused this read.`,response.status,
    body?.error?.code??'PEER_REFUSED');
  return body;
}
function peerAccountView(name:string,fresh:boolean,actedAt:number):Promise<Record<string,unknown>>{
  return peerAnswers.view(name,fresh,actedAt,async()=>{
    try{
      const answer=await peerGet(name,'/sessions/v1/auth/providers?'+new URLSearchParams({machine:name,...(fresh?{fresh:'1'}:{})}),fresh?30_000:8_000) as {providers?:unknown};
      return {answered:true,view:{name,self:false,reachable:true,note:null,providers:answer?.providers??[]}};
    }catch(error){return {answered:false,view:{name,self:false,reachable:false,
      note:error instanceof SessionOwnerError&&error.code==='MACHINE_UNREACHABLE'
        ?`${name} is not answering right now, so its accounts cannot be read.`
        :error instanceof Error?error.message:`${name} could not be read right now.`,providers:[]}};}
  });
}
/** Where an Accounts read spent its time: the owner's sign-in state, this machine's rows, the peers. */
type AccountPhases={ephemera_ms?:number;local_ms?:number;peers_ms?:number;fresh?:boolean;machine?:string|null};
async function authProviders(url:URL,phases:AccountPhases={}):Promise<Response>{
  const machine=url.searchParams.get('machine');
  if(machine!==null&&(!/^[a-z][a-z0-9-]{0,31}$/.test(machine)))
    throw new SessionOwnerError('A machine name is required.',400,'MACHINE_INVALID');
  const fresh=url.searchParams.get('fresh')==='1';
  if(machine&&machine!==self){
    const answer=await peerGet(machine,'/sessions/v1/auth/providers?'+new URLSearchParams({machine,...(fresh?{fresh:'1'}:{})}),fresh?30_000:8_000) as {providers?:unknown};
    const providers=answer?.providers??[];
    return Response.json({providers,machines:[{name:machine,self:false,reachable:true,note:null,providers}]});
  }
  phases.fresh=fresh;phases.machine=machine;
  let mark=performance.now();
  const lap=()=>{const now=performance.now(),ms=Math.round(now-mark);mark=now;return ms;};
  const ephemera=await ownerEphemera(fresh);
  phases.ephemera_ms=lap();
  const providers=providerAuthRead(ephemera);
  phases.local_ms=lap();
  const here={name:self,self:true,reachable:true,note:null,providers};
  if(machine!==null)return Response.json({providers,machines:[here]});
  const remote=await Promise.all(peers.peers.map(peer=>peerAccountView(peer.name,fresh,ephemera.peerAuthActedAtMs?.[peer.name]??0)));
  phases.peers_ms=lap();
  return Response.json({providers,machines:[here,...remote]});
}
async function remoteFile(url:URL):Promise<Response|null>{
  const path=url.searchParams.get('path');
  if(!path?.trim())return null;
  const machine=url.searchParams.get('machine');
  if(machine!==null&&!/^[a-z][a-z0-9-]{0,31}$/.test(machine))
    throw new SessionOwnerError('A machine name is required.',400,'MACHINE_INVALID');
  const remote=machine&&machine!==self?machine:machine===null?peerForPath(path):null;
  if(!remote)return null;
  const answer=await peerGet(remote,'/sessions/v1/files?'+new URLSearchParams({path,machine:remote}),20_000);
  return Response.json(answer);
}
async function remoteProjectFiles(url:URL):Promise<Response|null>{
  const machine=url.searchParams.get('machine');
  if(machine!==null&&!/^[a-z][a-z0-9-]{0,31}$/.test(machine))
    throw new SessionOwnerError('A machine name is required.',400,'MACHINE_INVALID');
  if(!machine||machine===self)return null;
  const answer=await peerGet(machine,url.pathname+'?'+new URLSearchParams({path:url.searchParams.get('path')??'',machine}),20_000);
  return Response.json(answer);
}

// Ask each other machine for its accounts as this worker starts, so the first Accounts page after a
// release already has its rows instead of a checking placeholder (reads never wait for it).
for(const peer of peers.peers)void peerAccountView(peer.name,false,0);
await removeUnboundSocket(socket);
const server=Bun.serve({unix:socket,idleTimeout:0,async fetch(request){
  const started=performance.now();
  const admissionId=request.headers.get('x-concierge-admission-id');
  const url=new URL(request.url);
  if(request.method==='GET'&&url.pathname==='/internal/ready')return Response.json({ok:true,pid:process.pid,logging:logSinkCounters(),requests});
  if(request.method==='POST'&&url.pathname==='/internal/session-search'){
    try {
      const input=await request.json() as {body:unknown;routingSource?:Parameters<typeof composition.owner.searchRead>[1];searchId:string;materialized?:Parameters<typeof composition.owner.searchRead>[3]};
      const began=performance.now();
      const answer=await observeStorageOperation('/internal/session-search',async()=>withContentReader(request,()=>{
        contentReader();return composition.owner.searchRead(input.body,input.routingSource,()=>ownerSearchMeaning(input.searchId),input.materialized);
      }));
      // The owner subtracts this from its own elapsed time to see how long the read waited for a
      // reader: search shares the archive lane's single reader with the owed-replies check and
      // whole-transcript reads, and a queue long enough to time out would fall back onto the loop.
      return Response.json({...answer,worker_ms:Math.round(performance.now()-began)});
    } catch(error) {
      // A refusal the search itself made (bad query, Lab restriction) is the caller's answer; the
      // owner passes it on as is rather than repeating the search to rediscover it.
      if(error instanceof SessionOwnerError||error instanceof LabDisclosureError)return failure(error.status,error.code,error.message);
      return failure(503,'SEARCH_READ_UNAVAILABLE','The session search read is unavailable.');
    }
  }
  if(request.method==='GET'&&url.pathname==='/internal/owed-unfiled'){
    const sessionId=Number(url.searchParams.get('sessionId'));
    const turnId=Number(url.searchParams.get('turnId'));
    if(!Number.isSafeInteger(sessionId)||sessionId<1||!Number.isSafeInteger(turnId)||turnId<1)
      return failure(400,'OWED_READ_INVALID','The exact Inbox session and run are required.');
    let work:StorageWork|null=null;
    let response:Response;
    let itemCount=0;
    try {
      const [{unfiledReceivedInputs},{db}]=await Promise.all([import('./session-topics'),import('./state')]);
      const unfiled=await observeStorageOperation('/internal/owed-unfiled',
        async()=>db.transaction(()=>unfiledReceivedInputs(sessionId,turnId))(),measured=>{work=measured;});
      itemCount=unfiled.length;
      response=Response.json({unfiled});
    } catch {
      response=failure(503,'OWED_READ_UNAVAILABLE','The Inbox filing read is unavailable.');
    } finally {
      const durationMs=Math.round(performance.now()-started);
      requests.completed++;
      requests.totalDurationMs+=durationMs;
      requests.maxDurationMs=Math.max(requests.maxDurationMs,durationMs);
      if(response!.status>=400)requests.failed++;
      if(durationMs>=2000)requests.slow++;
      log(response!.status>=400||durationMs>=2000?'warn':'info','owed_unfiled_read_completed',{
        route:'/internal/owed-unfiled',status:response!.status,duration_ms:durationMs,session_id:sessionId,turn_id:turnId,
        unfiled_count:itemCount,...(work??{}),
      });
    }
    return response!;
  }
  if(request.method==='GET'&&url.pathname==='/internal/event-stream-page'){
    const began=performance.now();
    const after=Number(url.searchParams.get('after'));
    const limit=Number(url.searchParams.get('limit'));
    if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>200)
      return failure(400,'EVENT_PAGE_INVALID','Invalid stream page boundary.');
    let storage:StorageWork|null=null;
    const page=await observeStorageOperation('/internal/event-stream-page',async()=>
      withContentReader(request,()=>{contentReader();return composition.owner.eventPage(after,url.searchParams.get('sessionId'),url.searchParams.get('runId'),
        {kind:url.searchParams.get('kind'),limit});}),measured=>{storage=measured;});
    const body=page.events.map(event=>`id: ${event.cursor}\nevent: session\ndata: ${JSON.stringify(event)}\n\n`).join('');
    const durationMs=Math.round(performance.now()-began);
    // His thread actions are confirmed by this event; on 2026-12-02 the page waited 1.6-2 s for it
    // after the owner had settled the command in ~150 ms. Each serving is timed to join that gap
    // (about 76 commands a day, once per open stream).
    for(const event of page.events)if(event.kind==='human_command')
      log('info','human_command_event_served',{action_id:event.operationId,cursor:event.cursor,page_ms:durationMs});
    if(durationMs>=250)log('warn','event_stream_page_slow',{
      duration_ms:durationMs,events:page.events.length,bytes:Buffer.byteLength(body),...storage,
    });
    return new Response(body,{headers:{'content-type':'text/event-stream',
      'x-event-next-cursor':page.nextCursor??'',
      'x-event-has-more':page.hasMore?'1':'0'}});
  }
  if(request.method!=='GET')return failure(405,'METHOD_NOT_ALLOWED','Only GET reads are served here.');
  const route=classifyNativeReadRoute(request.method,url.pathname);
  if(!route||route.domain!=='read-worker')return failure(route?503:404,route?'READ_OWNER_REQUIRED':'READER_CONTRACT_REQUIRED',
    route?'This read belongs to the canonical owner.':'This read has no declared execution owner.');
  let response:Response;
  let work:StorageWork|null=null;
  const accountPhases:AccountPhases={};
  const historyPhases:HistoryReadPhases={};
  try{
    response=await observeStorageOperation(route.pattern,()=>withHistoryReadPhases(historyPhases,async()=>{
      if(route.source==='account')return authProviders(url,accountPhases);
      if(route.pattern==='/files')return await remoteFile(url)??await composition.owner.handleRead(request)??failure(404,'NOT_FOUND','Read unavailable.');
      if(route.pattern==='/projects/:id/files')return await remoteProjectFiles(url)??await composition.owner.handleRead(request)??failure(404,'NOT_FOUND','Read unavailable.');
      return await composition.owner.handleRead(request)??failure(404,'NOT_FOUND','Read unavailable.');
    }),measured=>{work=measured;});
  }catch(error){
    if(error instanceof SessionOwnerError||error instanceof WorkspaceFileError||error instanceof LabDisclosureError)
      response=failure(error.status,error.code,error.message);
    else response=failure(503,'READ_WORKER_UNAVAILABLE',error instanceof Error?error.message:'Read unavailable.');
  }
  response=await capped(response,route.maxResponseBytes,route.pattern);
  const durationMs=Math.round(performance.now()-started);
  response.headers.set('x-concierge-read-duration-ms',String(durationMs));
  response.headers.set('x-concierge-read-worker-pid',String(process.pid));
  if(admissionId)response.headers.set('x-concierge-admission-id',admissionId);
  requests.completed++;
  requests.totalDurationMs+=durationMs;
  requests.maxDurationMs=Math.max(requests.maxDurationMs,durationMs);
  if(response.status>=400)requests.failed++;
  if(durationMs>=2000)requests.slow++;
  // Every history read is logged with its conversation, the conversation's kind and the kind of
  // read, so its timing can be split by them: two 1.2-1.4 s reads on 2026-10-30 could not be
  // attributed, and the 2026-11-02 review could not measure ChatGPT history apart from the rest.
  // About 3,000 reads a day; slow ones (300 ms, thnkr.ing's budget) are warnings.
  const history=route.pattern==='/sessions/:id/history';
  const slowHistory=history&&durationMs>=300;
  // Captures and Lab (about 20 reads a day together) are logged on every read as well: the
  // 2026-11-20 review found both over 300 ms at p95, and one read in a hundred named nothing.
  // Both are presentation readers, whose pattern keeps the /sessions/v1 prefix.
  // Attachment reads (a few hundred a day) too: on 2026-12-13 thnkr.ing saw a 290 ms first byte for
  // an 11.7 MB file that reads here in 20-55 ms, and no record on this side could say which it was.
  const everyRead=route.pattern==='/sessions/v1/presentation/captures'||route.pattern==='/sessions/v1/lab'
    ||route.pattern==='/attachments/:id'||route.pattern==='/attachments/:id/content';
  const slowEveryRead=everyRead&&durationMs>=300;
  // Accounts reads (about 60 a day) are all logged with where their time went: the 2026-11-20
  // nightly review found its p95 over 300 ms twice running and nothing here could name the wait.
  const account=route.source==='account';
  const slowAccount=account&&durationMs>=300;
  // A refusal names its own code and reason: on 2026-12-02 ninety-eight history reads answered
  // 503 for one conversation and nothing here said why (an unresolved account home).
  let refusal:{error_code?:string;error?:string}={};
  if(response.status>=400){
    try{const body=await response.clone().json() as any;
      refusal={...(typeof body?.error?.code==='string'?{error_code:body.error.code.slice(0,100)}:{}),
        ...(typeof body?.error?.message==='string'?{error:body.error.message.slice(0,300)}:{})};}
    catch{/* A refusal without a JSON body is logged by status alone. */}
  }
  if(response.status>=400||durationMs>=2000||history||account||everyRead||requests.completed%100===0)
    log(response.status>=400||durationMs>=2000||slowHistory||slowAccount||slowEveryRead?'warn':'info','native_read_request_completed',{
      admission_id:admissionId,route:route.pattern,status:response.status,...refusal,duration_ms:durationMs,...(work??{}),
      ...(account?accountPhases:{}),
      ...(everyRead?{bytes:Number(response.headers.get('content-length'))||null}:{}),
      // Where a history read's time went: the history worker's phases, the round trip to it,
      // and the rest spent here preparing the answer.
      ...(history?{...historyPhases,read_worker_ms:Math.max(0,durationMs-Math.round(Number(historyPhases.history_round_trip_ms)||0))}:{}),
      ...(history?{session_id:decodeURIComponent(/\/sessions\/([^/]+)\/history$/.exec(url.pathname)?.[1]??''),bytes:Number(response.headers.get('content-length'))||null,
        conversation_kind:response.headers.get('x-concierge-conversation-kind'),history_read:response.headers.get('x-concierge-history-read'),
        window:url.searchParams.has('dialogue')||url.searchParams.has('untilInput')}:{}),
    });
  else requests.logSampledOut++;
  return response;
}});
chmodSync(socket,0o600);
let stopping:Promise<void>|null=null;
function stop(){
  stopping??=(async()=>{await server.stop(true);await composition.close();})();
  return stopping;
}
const stopAndExit=()=>{exitWithin(PARENT_GONE_EXIT_MS);void stop().finally(()=>process.exit(0));};
process.on('disconnect',stopAndExit);
process.on('SIGTERM',stopAndExit);
exitWithParent(stopAndExit);
