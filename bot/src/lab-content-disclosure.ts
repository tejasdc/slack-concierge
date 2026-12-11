import {contentReaderScope,outsideContentReader} from './content-reader-scope';
import {db,getSessionById} from './state';
import {getAcceptedSessionInput,nativeRunId,sessionMetadata,type AcceptedSessionInput} from './session-inputs';
import {parseAgentPrincipalHeader,type AgentPrincipal} from './agent-token-verify';
import {comparisonContext,type ComparisonContext} from './lab-invocation-facts';
import {isLiveCommandTurn} from './claude-terminal-process';

type Source={inputId:string;runId:string};
// `reader` is the request's resolved reader, kept so a page that checks forty rows reads the agent's
// own input and turn once, not forty times: re-reading them per receipt spent the Inbox router's
// receipt page past its byte budget for agent browsers, refused every read (2026-11-29).
type Authority={agent:boolean;principal?:AgentPrincipal;source?:Source;invalid?:string;expired?:boolean;reader?:Reader};
type Reader={kind:'trusted'}|{kind:'unknown'}|{kind:'actor';input:AcceptedSessionInput;turn:any;comparison:ComparisonContext|null};
const authority=contentReaderScope as import('node:async_hooks').AsyncLocalStorage<Authority>;
export {outsideContentReader};
export class LabDisclosureError extends Error {
 readonly status=403;constructor(readonly code='LAB_CONTENT_RESTRICTED'){super(code==='AGENT_SOURCE_REQUIRED'?'An exact admitted live source input and run are required for this agent read.':'This content is outside the exact independent Lab response context.');}
}
function sourcePair(value:string|null):Source|undefined {
 if(!value)return undefined;const match=/^(\S+) (\S+)$/.exec(value);if(!match)throw new LabDisclosureError('AGENT_SOURCE_REQUIRED');return {inputId:match[1]!,runId:match[2]!};
}
export function withContentReader<T>(request:Request,work:()=>T):T {
 const principalHeader=request.headers.get('x-concierge-agent-principal'),principal=principalHeader?parseAgentPrincipalHeader(principalHeader):null;
 const declared=request.headers.get('x-concierge-agent-source'),legacy=request.headers.get('x-concierge-verified-agent-source');
 let invalid=principalHeader&&!principal?'AGENT_SOURCE_REQUIRED':declared&&legacy&&declared!==legacy?'AGENT_SOURCE_MISMATCH':undefined;
 let source:Source|undefined;try{source=sourcePair(declared??legacy);}catch{invalid='AGENT_SOURCE_REQUIRED';}
 const agent=!!principalHeader||!!source||!!invalid||request.headers.has('x-concierge-agent-origin')||request.headers.has('x-concierge-agent-test-create');
 if(!agent&&authority.getStore())return work();
 return scoped({agent,...(principal?{principal}:{}),...(source?{source}:{}),...(invalid?{invalid}:{})},work);
}
/** A reader exists only for its own request. Background work the request started (a delivery
 * wake, a timer, a provider run) inherits async context, so the scope expires when the request
 * settles; a streamed body carries its reader explicitly through contentReaderHeaders(). */
function scoped<T>(scope:Authority,work:()=>T):T {
 const result=authority.run(scope,work);
 if(result instanceof Promise)return result.finally(()=>{scope.expired=true;}) as T;
 scope.expired=true;return result;
}
export function trustedContentReader():boolean {const scope=authority.getStore();return !scope||!!scope.expired||!scope.agent&&!scope.invalid;}
/** Called after the communication command has checked its ordinary source contract. */
export function adoptContentSource(source:Source):void {
 const existing=authority.getStore();
 if(existing&&!existing.expired){existing.agent=true;existing.source=source;delete existing.reader;contentReader();}
}
export function verifiedContentSource(source:Source):{inputId:string;runId:string;sessionId:number} {
 return withContentSource(source,()=>{const reader=contentReader();if(reader.kind!=='actor')throw new LabDisclosureError('AGENT_SOURCE_REQUIRED');return {...source,sessionId:reader.input.session_id};});
}
export function withContentSource<T>(source:Source,work:()=>T):T {
 const existing=authority.getStore();
 const {reader:_inherited,...outer}=existing??{agent:true};
 return scoped({...outer,agent:true,source,expired:false},()=>{contentReader();return work();});
}
export function contentReader():Reader {
 const scope=authority.getStore();if(!scope||scope.expired)return {kind:'trusted'};if(scope.invalid)throw new LabDisclosureError(scope.invalid);if(!scope.agent)return {kind:'trusted'};
 if(scope.reader)return scope.reader;
 return scope.reader=resolveReader(scope);
}
function resolveReader(scope:Authority):Reader {
 let input=scope.source?getAcceptedSessionInput(scope.source.inputId):null;
 const turnId=input?.turn_id??(input?.steering_id?(db.query('SELECT turn_id FROM turn_steering_messages WHERE id=?').get(input.steering_id) as any)?.turn_id:null);
 let turn=turnId?db.query('SELECT * FROM turns WHERE id=?').get(turnId) as any:null;
 if(!input&&scope.principal?.kind==='run'){
  turn=db.query('SELECT * FROM turns WHERE id=? AND session_id=?').get(scope.principal.turnId,scope.principal.sessionId) as any;
  input=turn?.accepted_input_id?getAcceptedSessionInput(turn.accepted_input_id):null;
 }
 const live=!!input&&!!turn&&turn.session_id===input.session_id&&isLiveCommandTurn(db,turn)
  &&(!scope.source||nativeRunId(turn.id)===scope.source.runId);
 if(!live){if(scope.source)throw new LabDisclosureError('AGENT_SOURCE_REQUIRED');return {kind:'unknown'};}
 if(scope.principal?.kind==='run'&&(scope.principal.sessionId!==input!.session_id||scope.principal.turnId!==turn.id))throw new LabDisclosureError('AGENT_SOURCE_MISMATCH');
 let comparison:ComparisonContext|null;
 try{comparison=comparisonContext(input!);}catch{throw new LabDisclosureError('LAB_INVOCATION_UNCONFIRMED');}
 return {kind:'actor',input:input!,turn,comparison};
}
/** A local relay retains the declaration; a peer cannot make its remote actor local authority. */
export function contentReaderHeaders(peer=false):Record<string,string> {
 const scope=authority.getStore();if(!scope?.agent||scope.expired)return {};
 if(peer)return {'x-concierge-agent-origin':'unknown'};
 return {'x-concierge-agent-origin':'agent',...(scope.principal?{'x-concierge-agent-principal':scope.principal.kind==='run'?`run:${scope.principal.sessionId}:${scope.principal.turnId}`:`runner:${scope.principal.runner}`} :{}),
  ...(scope.source?{'x-concierge-agent-source':`${scope.source.inputId} ${scope.source.runId}`}:{})};
}
/** Every disclosure fan-out query is LIMITed so a budgeted agent read is admitted (an unbounded
 * reply query made agent receipt reads answer 503 on 2026-11-17, release fc2ce97a). A set larger
 * than the bound cannot be proven free of Lab provenance, so overflow reads as protected. */
export const DISCLOSURE_FANOUT_LIMIT=64;
function boundedRows<T>(walk:{overflow:boolean},sql:string,...args:any[]):T[] {
 const rows=db.query(`${sql} LIMIT ${DISCLOSURE_FANOUT_LIMIT+1}`).all(...args) as T[];
 if(rows.length>DISCLOSURE_FANOUT_LIMIT){walk.overflow=true;return rows.slice(0,DISCLOSURE_FANOUT_LIMIT);}
 return rows;
}
const REPLY_SOURCES="SELECT source_input_id FROM session_inputs WHERE request_id=? AND kind='reply' ORDER BY rowid";
const LAB_KINDS=['lab-conversation','lab-roster','lab-activation','lab-membership','lab-binding'];
/** Inputs one provenance walk may reach before it is treated as protected. */
export const PROVENANCE_NODE_LIMIT=256;
const textAt=(path:string)=>`CASE json_type(i.payload_json,'${path}') WHEN 'text' THEN json_extract(i.payload_json,'${path}') END`;
/** The whole provenance walk is one statement: an input's source, its request's source and target,
 * and that request's reply sources, followed transitively. It returns one summary row plus only
 * the Lab inputs it reached, never whole payloads. Walking it node by node from the application
 * cost several calls, rows and whole payloads per receipt, and on 2026-11-17 a 40-receipt agent
 * page was refused by its read budget three times over (unbounded reply query, result bytes,
 * rows). The statement is a SELECT wrapping the CTE, as interactive read budgets admit only
 * statements that begin with SELECT. A walk that reaches more than PROVENANCE_NODE_LIMIT inputs is treated as protected. */
export const PROVENANCE_SQL=`SELECT * FROM (WITH RECURSIVE walk(id) AS (
 SELECT ?1
 UNION SELECT i.source_input_id FROM walk JOIN session_inputs i ON i.id=walk.id WHERE i.source_input_id IS NOT NULL
 UNION SELECT r.source_input_id FROM walk JOIN session_inputs i ON i.id=walk.id JOIN session_communication_requests r ON r.request_id=i.request_id WHERE r.source_input_id IS NOT NULL
 UNION SELECT r.target_input_id FROM walk JOIN session_inputs i ON i.id=walk.id JOIN session_communication_requests r ON r.request_id=i.request_id WHERE r.target_input_id IS NOT NULL
 UNION SELECT reply.source_input_id FROM walk JOIN session_inputs i ON i.id=walk.id JOIN session_inputs reply ON reply.request_id=i.request_id AND reply.kind='reply' WHERE reply.source_input_id IS NOT NULL
 LIMIT ${PROVENANCE_NODE_LIMIT+1})
SELECT NULL AS id,NULL AS scope,NULL AS kind,(SELECT count(*) FROM walk) AS reached,(SELECT count(*) FROM session_inputs WHERE id=?1) AS root_exists,NULL AS invocation_thread,NULL AS thread,NULL AS binding_thread
UNION ALL
SELECT i.id,i.scope,i.kind,NULL,NULL,${textAt('$.labInvocation.thread')},${textAt('$.thread')},${textAt('$.binding.thread')}
 FROM walk JOIN session_inputs i ON i.id=walk.id WHERE i.scope='lab:invocation' OR i.kind IN (${LAB_KINDS.map(kind=>`'${kind}'`).join(',')}))
LIMIT ${PROVENANCE_NODE_LIMIT+2}`;
type Provenance={exists:boolean;overflow:boolean;threads:Set<string>;invocations:Set<string>;root:{scope:string|null;kind:string}|null};
function provenance(id:string):Provenance {
 const rows=db.query(PROVENANCE_SQL).all(id) as any[];
 const summary=rows.find(row=>row.id===null),result:Provenance={exists:!!summary?.root_exists,overflow:!summary||summary.reached>PROVENANCE_NODE_LIMIT,threads:new Set(),invocations:new Set(),root:null};
 for(const row of rows){
  if(row.id===null)continue;
  if(row.id===id)result.root={scope:row.scope,kind:row.kind};
  if(row.scope==='lab:invocation'&&typeof row.invocation_thread==='string'){result.threads.add(row.invocation_thread);result.invocations.add(row.id);}
  if(LAB_KINDS.includes(row.kind)){const thread=row.thread??row.binding_thread;if(typeof thread==='string')result.threads.add(thread);}
 }
 return result;
}
function visible(id:string,root:{scope:string|null;kind:string},walk:Provenance,reader:Reader):boolean {
 if(walk.overflow)return false;if(!walk.threads.size)return true;
 if(reader.kind==='unknown')return false;
 if(reader.kind!=='actor'||!reader.comparison?.openingOnly||!walk.threads.has(reader.comparison.thread))return true;
 const original=reader.turn.accepted_input_id;if(id===original)return true;
 return root.scope!=='lab:invocation'&&!LAB_KINDS.includes(root.kind)&&walk.invocations.size===1&&walk.invocations.has(original);
}
export function restrictedLabThread(thread:string):boolean {
 const reader=contentReader();return reader.kind==='unknown'||reader.kind==='actor'&&reader.comparison?.openingOnly===true&&reader.comparison.thread===thread;
}
export function inputContentVisible(input:AcceptedSessionInput):boolean {
 const reader=contentReader();if(reader.kind==='trusted'||reader.kind==='actor'&&!reader.comparison?.openingOnly)return true;
 return visible(input.id,{scope:input.scope,kind:input.kind},provenance(input.id),reader);
}
/** inputContentVisible by id, without reading the whole input; null when no such input exists. */
export function inputIdContentVisible(id:string):boolean|null {
 const reader=contentReader();if(reader.kind==='trusted'||reader.kind==='actor'&&!reader.comparison?.openingOnly)return true;
 const walk=provenance(id);if(!walk.exists)return null;
 return visible(id,walk.root??{scope:null,kind:''},walk,reader);
}
export function assertInputContent(input:AcceptedSessionInput):void {if(!inputContentVisible(input))throw new LabDisclosureError();}
// Each session is read once. Two imports of the same ChatGPT conversation share a native id, so
// each names the other as its local copy; following that link without a visited set recursed until
// the stack overflowed (43,913 ledger calls, 153 s on the owner loop, 2026-12-11 07:11 UTC).
function sessionThreads(sessionId:number,walk:{overflow:boolean}={overflow:false}):Set<string> {
 const result=new Set<string>(),visited=new Set<number>();
 for(let current:number|null|undefined=sessionId;current&&!visited.has(current);){
  visited.add(current);
  const session=getSessionById(current),nativeId=session?sessionMetadata(session).source?.nativeId:null;
  const rows=boundedRows<{payload_json:string}>(walk,"SELECT payload_json FROM session_inputs WHERE session_id=? AND scope='lab:invocation' ORDER BY rowid",current);
  for(const row of rows){const thread=JSON.parse(row.payload_json).labInvocation?.thread;if(typeof thread==='string')result.add(thread);}
  current=nativeId?(db.query('SELECT id FROM sessions WHERE agent_session_uuid=? AND id<>? ORDER BY id LIMIT 1').get(nativeId,current) as {id:number}|null)?.id:null;
 }
 return result;
}
export function opaqueSessionProtected(sessionId:number):boolean {
 const reader=contentReader();if(reader.kind==='trusted'||reader.kind==='actor'&&!reader.comparison?.openingOnly)return false;
 const walk={overflow:false},threads=sessionThreads(sessionId,walk);if(walk.overflow)return true;return reader.kind==='unknown'?threads.size>0:reader.comparison?.openingOnly===true&&threads.has(reader.comparison.thread);
}
export function assertOpaqueSession(sessionId:number):void {if(opaqueSessionProtected(sessionId))throw new LabDisclosureError('LAB_CONTENT_PROVENANCE_REQUIRED');}
export function messageContentVisible(sessionId:number,message:any):boolean {
 const reader=contentReader();if(reader.kind==='trusted'||reader.kind==='actor'&&!reader.comparison?.openingOnly)return true;
 let id:string|null=null;
 const walk={overflow:false},rows=boundedRows<any>(walk,"SELECT DISTINCT input_id,turn_id FROM session_owner_events WHERE session_id=? AND kind='message' AND json_extract(payload_json,'$.message.id')=?",sessionId,message.id);
 // Overflow leaves the message's input ambiguous; it falls to the session-level opaque check below.
 const ids=walk.overflow?new Set<string>():new Set(rows.flatMap(row=>{const value=row.input_id??(row.turn_id?(db.query('SELECT accepted_input_id FROM turns WHERE id=?').get(row.turn_id) as any)?.accepted_input_id:null);return value?[value]:[];}));
 if(ids.size===1)id=[...ids][0] as string;
 if(!id){const turn=/^(?:input|output):([1-9][0-9]*)$/.exec(message.id??'');if(turn)id=(db.query('SELECT accepted_input_id FROM turns WHERE id=? AND session_id=?').get(Number(turn[1]),sessionId) as any)?.accepted_input_id;}
 if(id){const result=inputIdContentVisible(id);if(result!==null)return result;}
 assertOpaqueSession(sessionId);return true;
}
export function assertMessageContent(sessionId:number,message:any):void {if(!messageContentVisible(sessionId,message))throw new LabDisclosureError();}
export function evidenceContentVisible(sessionId:number,item:any):boolean {
 if(trustedContentReader())return true;
 if(typeof item.sourceId==='string'&&item.sourceId.startsWith('input:')){const result=inputIdContentVisible(item.sourceId.slice(6));if(result!==null)return result;}
 try{return messageContentVisible(sessionId,{...item,id:item.eventId??item.id});}catch(error){if(error instanceof LabDisclosureError)return false;throw error;}
}
export function assertCommunicationContent(requestId:string):void {
 if(trustedContentReader())return;
 const row=db.query('SELECT source_input_id,target_input_id FROM session_communication_requests WHERE request_id=?').get(requestId) as any;
 const walk={overflow:false},replies=boundedRows<{source_input_id:string|null}>(walk,REPLY_SOURCES,requestId);
 if(walk.overflow){const reader=contentReader();if(reader.kind==='unknown'||reader.kind==='actor'&&reader.comparison?.openingOnly)throw new LabDisclosureError();}
 for(const id of new Set([row?.source_input_id,row?.target_input_id,...replies.map(value=>value.source_input_id)])){if(id&&inputIdContentVisible(id)===false)throw new LabDisclosureError();}
}
