import {releaseWorkerPath} from "./release-worker";
import {noteDetail,notePhase,timedPhase} from "./history-read-phases";
import { forkSession, getSessionMessages, type GetSessionMessagesOptions, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { Database } from "bun:sqlite";
import {createHash,randomUUID} from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import {mkdir,mkdtemp,open as openFile,readdir,readFile,rename,rm,stat,statfs,unlink,utimes,writeFile} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeQueuedMessages, withQueuedMessages } from "./claude-queued-messages";
import { CLAUDE_HISTORY_FORMAT } from "./provider-history-format";
import { claudeConfigDir, locateClaudeTranscript } from "./claude-transcript-watch";
import { archivedClaudeTranscript, restoreArchivedClaudeTranscript } from "./claude-archive-resume";
import {acquireClaudeTranscriptLock,usesServerClaudeTranscriptArchive} from './claude-transcript-lock';
import { ProviderDispatchError } from "./provider-failures";
import { errorFields, log } from "./log";
import { db as ownerDb } from "./state";
import { preparedOwnerMessageVersion } from "./presentation-message-reader";
import type { RunResult } from "./codex";
import { sharedCodexAppServerClient } from "./codex-app-server-client";
import { assertProviderForkPolicy, type ProviderInteractionPolicy } from "./provider-policy";
import { codexTranscriptTimestamps, codexTranscriptTimestampsAfter, type CodexTranscriptMark } from './provider-transcript-metadata';
import { LEGACY_STRUCTURED_OUTPUT_TOOL, legacyStructuredOutputMessage, splitTurnOutcomeMarker } from './turn-outcome-marker';
import {readRunnerClaudeTranscriptChunk,readRunnerCodexTimestamps,statRunnerClaudeTranscript} from './runner-provider-history-client';
import {decodeStoredSdkRow} from './provider-history-object-spans';

/**
 * The session a message came from, and who that agent is by the one presence rule
 * (`agentIdentity` in session-presence.ts): `agentName` is the exact name the sidebar and header
 * show for it. A fact this machine does not know is null, never another provider's name.
 */
export type AuthorSession = {id:string;title:string;provider:string|null;model:string|null;reasoningEffort:string|null;agentName:string|null};

export type MessageAuthor = {
  kind: 'human'|'agent'|'service'|'unknown';
  outsideAgent?: {name:string;label:string};
  session?: AuthorSession;
  inputId?:string; runId?:string; requestId?:string;
  /** `notice`: the service wrote it itself with no agent behind it (a retry that gave up, a failed update). */
  communication?:'request'|'reply'|'result'|'overdue'|'post'|'notice'; replyKind?:'partial'|'final';
  /** Whether a delegated request may change anything, resolved across its whole chain. */
  effectScope?:'informational'|'work';
  /** The human request this ultimately acts for, which can differ from the immediate sender. */
  originatingHuman?:{session?:AuthorSession;inputId:string;runId:string;captureId?:string};
  /** Which way his own message came in: "iPhone Action Button", "Mac quick capture", "web". */
  via?:string;
  /** This was recorded as Tejas's words but an agent posted it; the record says why. */
  correction?:{reason:string;at:string};
  /** He saved another author's message: the act is his, the words are theirs. */
  quoted?:{kind:'agent'|'human'|'unknown';session?:AuthorSession};
};

export interface ProviderHistoryMessage {
  responseMode?: 'context';
  contextDelivery?: {targetSessionId:string;state:string;requestId?:string;peer?:string;error?:string};
  id: string;
  author?: MessageAuthor;
  role: "user" | "assistant" | "tool";
  content: string;
  tool: string | null;
  phase: string | null;
  turnId?: string;
  timing?: {startedAt:string|null;endedAt:string|null;workStartedAt:string|null;running:boolean;workMs:number|null};
  createdAt?: string;
  timestampSource?: "provider" | "received" | "submitted";
  model?: string;
  modelSource?: "provider" | "run";
  requestedModel?: string;
  reasoningEffort?: string;
  reasoningEffortSource?: "provider" | "requested";
  submissionId?: string;
  /** Written by the provider itself (Claude Code's `<synthetic>` rows, such as a usage-limit notice), not by the agent. */
  providerNotice?: true;
  /** Owner-projected: the accepted input this message belongs to, for any role. */
  inputId?: string;
  /** The exact message a deliberate thread post answers. */
  replyToMessage?: { kind: "message"; sessionId: string; messageId: string };
  /** This session received the exact accepted Inbox message from another thread. */
  routedFrom?:{sessionId:string;messageId:string;topicId:string;root:string;title:string;originalText:string;originalCreatedAt:string;authorKind:'human'|'agent'|'service'|'unknown';author?:MessageAuthor};
  toolCallId?: string;
  detailKey?: string;
  attachments?: Array<{ id: string; name: string; contentType: string }>;
  richContent?: unknown;
  /** Exact structured words live behind a verified selected-message detail read. */
  contentDetail?: {digest:string;bytes:number;parts:number};
  marks?: {reactions:string[];saved:boolean};
}

export type ProviderMessageCallback = (message: ProviderHistoryMessage) => void;

export function providerMessageObserver(callback?: ProviderMessageCallback) {
  const versions = new Map<string, string>();
  return (messages: ProviderHistoryMessage[]) => {
    if (!callback) return;
    for (const message of messages) {
      const key = JSON.stringify([message.turnId, message.id]);
      const version = JSON.stringify(message);
      if (versions.get(key) === version) continue;
      callback(message);
      versions.set(key, version);
    }
  };
}

export interface ProviderHistoryInput {
  sessionUuid: string;
  cwd: string;
  cursor: string | null;
  limit: number;
  ownerSessionId?: number;
  runner?:string;
  account?:string;
}

export interface ProviderHistoryPage {
  messages: ProviderHistoryMessage[];
  nextCursor: string | null;
  coverage?: { complete: boolean; omissions: string[]; code?: "history_indexing" | "history_import_failed"; retryAfterMs?: number };
}

export interface ProviderDetailInput {
  sessionUuid: string;
  cwd: string;
  detailKey: string;
  ownerSessionId?: number;
}

function record(value: unknown): Record<string, any> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function encode(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ version: 1, ...value })).toString("base64url");
}

function decode(value: string, sessionUuid: string): Record<string, any> {
  let location: Record<string, any> | null = null;
  try { location = record(JSON.parse(Buffer.from(value, "base64url").toString("utf8"))); } catch {}
  if (!location || location.version !== 1 || location.sessionUuid !== sessionUuid) {
    throw new Error("INVALID_HISTORY_REFERENCE");
  }
  return location;
}

function validatePageInput(input: ProviderHistoryInput) {
  if (!input.sessionUuid || !Number.isSafeInteger(input.limit) || input.limit < 1) throw new Error("INVALID_HISTORY_REQUEST");
}

type CodexHistoryRequest = (method: string, params: Record<string, unknown>) => Promise<any>;

const nativeCodexRequest:CodexHistoryRequest=(method,params)=>sharedCodexAppServerClient().request(method,params);
function codexRequest(): CodexHistoryRequest { return nativeCodexRequest; }

function codexPage(response: unknown): { data: any[]; nextCursor: string | null } {
  const page = record(response);
  if (!page || !Array.isArray(page.data) || (page.nextCursor !== null && typeof page.nextCursor !== "string")) {
    throw new Error("PROVIDER_HISTORY_INVALID");
  }
  return { data: page.data, nextCursor: page.nextCursor };
}

export function codexHistoryMessages(value: unknown, turnId: string, sessionUuid: string,
  omissions = new Set<string>()): ProviderHistoryMessage[] {
  const item = record(value);
  if (!item || typeof item.id !== "string" || !item.id || typeof item.type !== "string"
    || !turnId || !sessionUuid) throw new Error("PROVIDER_HISTORY_INVALID");
  if (item.type === "reasoning" || item.type === "hookPrompt") return [];
  const identity = { id: item.id, turnId };
  if (item.type === "userMessage") {
    if (!Array.isArray(item.content)) throw new Error("PROVIDER_HISTORY_INVALID");
    if (item.content.some((part: any) => part?.type === "text" && typeof part.text !== "string")) throw new Error("PROVIDER_HISTORY_INVALID");
    if (item.content.some((part: any) => part?.type !== "text")) omissions.add("Non-text Codex input content is not available through this history adapter.");
    return [{ ...identity, role: "user", content: item.content.filter((part: any) => part?.type === "text")
      .map((part: any) => part.text).join("\n"), tool: null, phase: null,
      ...(typeof item.clientId === "string" ? { submissionId: item.clientId } : {}) }];
  }
  if (item.type === "agentMessage") {
    if (typeof item.text !== "string") throw new Error("PROVIDER_HISTORY_INVALID");
    // The outcome marker ending a final answer is bookkeeping, not something anyone reads.
    // An answer that was only the marker leaves nothing behind, and a turn that said
    // nothing of its own has no message rather than an empty one.
    const content = splitTurnOutcomeMarker(item.text).text;
    return content ? [{ ...identity, role: "assistant", content, tool: null,
      phase: typeof item.phase === "string" ? item.phase : null }] : [];
  }
  return [{ ...identity, role: "tool", content: JSON.stringify(item),
    tool: typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : item.type,
    phase: typeof item.status === "string" ? item.status : null,
    detailKey: encode({ sessionUuid, turnId, id: item.id }) }];
}

/**
 * Message times from the runner that holds the conversation, or none. Times only date the
 * messages the App Server already listed, so a runner that cannot supply them leaves those
 * messages undated instead of failing the whole page: on 2026-12-02 the repair stand-in's
 * history answered 503 on every open because its account's home could not be resolved for
 * this one lookup, while every message itself was readable.
 */
async function runnerCodexTimestampsOrNone(runner:string,account:string,thread:string,identities:readonly {turnId:string;itemId:string}[],onUnavailable?:()=>void,
  from?:CodexTranscriptMark|null):Promise<Map<string,string|null>&{mark?:CodexTranscriptMark|null}>{
  try{return await readRunnerCodexTimestamps(runner,account,thread,identities,from);}
  catch(error){
    log("warn","codex_history_timestamps_unavailable",{runner,thread,...errorFields(error)});
    onUnavailable?.();
    return new Map<string,string|null>();
  }
}

export async function readCodexHistory(input: ProviderHistoryInput,
  request: CodexHistoryRequest = codexRequest()): Promise<ProviderHistoryPage> {
  validatePageInput(input);
  if(input.ownerSessionId&&(input.cursor===null||decode(input.cursor,input.sessionUuid).contextMerge===true)
    && (input.cursor!==null||hasSavedContext(input.ownerSessionId)))
    return readCodexContextPage(input,request);
  const cursor = input.cursor === null ? null : decode(input.cursor, input.sessionUuid).cursor;
  if (cursor !== null && typeof cursor !== "string") throw new Error("INVALID_HISTORY_REFERENCE");
  const page = codexPage(await request("thread/items/list", {
    threadId: input.sessionUuid, cursor, limit: input.limit, sortDirection: "desc",
  }));
  if (page.nextCursor !== null && page.nextCursor === cursor) throw new Error("PROVIDER_HISTORY_INVALID");
  const messages: ProviderHistoryMessage[] = [];
  const omissions = new Set<string>();
  for (const entry of page.data.slice().reverse()) {
    if (typeof entry?.turnId !== "string") throw new Error("PROVIDER_HISTORY_INVALID");
    messages.push(...codexHistoryMessages(entry.item, entry.turnId, input.sessionUuid, omissions));
  }
  const timestamps = input.runner&&input.account
    ?await runnerCodexTimestampsOrNone(input.runner,input.account,input.sessionUuid,page.data.flatMap(entry=>typeof entry?.turnId==='string'&&typeof entry?.item?.id==='string'?[{turnId:entry.turnId,itemId:entry.item.id}]:[]))
    :await codexTranscriptTimestamps(input.sessionUuid, request);
  for (const message of messages) {
    const timestamp = timestamps.get(JSON.stringify([message.turnId,message.id]));
    if (timestamp) { message.createdAt=timestamp; message.timestampSource='provider'; }
  }
  return { messages, nextCursor: page.nextCursor === null ? null : encode({ sessionUuid: input.sessionUuid, cursor: page.nextCursor }),
    ...(omissions.size ? { coverage: { complete: false, omissions: [...omissions] } } : {}) };
}

// Bun's SQLite 3.53 picks the plain (session_id,kind) index for both saved-context reads and
// parses every message of the session: 120-250 ms per Codex open on 2026-11-20. The partial index
// holds only saved notes, so name it.
export function hasSavedContext(sessionId:number):boolean {
  return !!ownerDb.query(`SELECT 1 FROM session_owner_events INDEXED BY session_owner_events_saved_context
    WHERE session_id=? AND kind='message'
    AND json_extract(payload_json,'$.message.responseMode')='context' LIMIT 1`).get(sessionId);
}

/** Whether a provider message is placed before (newer than) a saved note; an undated side never outranks the provider. */
const providerFirst=(next:ProviderHistoryMessage,context:ProviderHistoryMessage)=>
  !next.createdAt||!context.createdAt||next.createdAt>=context.createdAt;

/** Merge two bounded descending streams. Provider rows without timestamps retain their
 * provider order ahead of saved context; their unknown time never establishes provenance. */
async function readCodexContextPage(input:ProviderHistoryInput,request:CodexHistoryRequest):Promise<ProviderHistoryPage> {
  const position=input.cursor===null?null:decode(input.cursor,input.sessionUuid);
  const head=position?.contextHead??(ownerDb.query('SELECT MAX(sequence) AS n FROM session_owner_events').get() as {n:number|null}).n??0;
  const before=position?.contextBefore??Number.MAX_SAFE_INTEGER;
  const skip=position?.providerSkip??0;
  if(!Number.isSafeInteger(head)||head<0||!Number.isSafeInteger(before)||before<1
    ||!Number.isSafeInteger(skip)||skip<0||position&&typeof position.providerDone!=='boolean'
    ||position&&position.providerCursor!==null&&typeof position.providerCursor!=='string')throw new Error('INVALID_HISTORY_REFERENCE');
  const contexts=ownerDb.query(`SELECT sequence,payload_json FROM session_owner_events INDEXED BY session_owner_events_saved_context
    WHERE session_id=? AND kind='message' AND sequence<=? AND sequence<?
      AND json_extract(payload_json,'$.message.responseMode')='context'
    ORDER BY sequence DESC LIMIT ?`).all(input.ownerSessionId!,head,before,input.limit+1) as {sequence:number;payload_json:string}[];
  const providerCursor=position?.providerCursor??null;
  const provider=position?.providerDone?{messages:[],nextCursor:null}:await readCodexHistory(
    {...input,ownerSessionId:undefined,cursor:providerCursor,limit:100},request);
  const providerHash=createHash('sha256').update(JSON.stringify(provider.messages.map(message=>
    [message.turnId??null,message.id,message.role]))).digest('hex');
  if(skip>provider.messages.length||position?.providerHash&&position.providerHash!==providerHash)throw new Error('STALE_HISTORY_CURSOR');
  const pending=provider.messages.slice().reverse().slice(skip);
  const merged:ProviderHistoryMessage[]=[];
  let usedProvider=0,usedContext=0;
  while(merged.length<input.limit&&(pending.length||usedContext<contexts.length)) {
    // An older provider page may still outrank the next saved note. Continue from
    // that page before consuming more context rather than guessing its timestamp.
    if(!pending.length&&provider.nextCursor!==null)break;
    const saved=contexts[usedContext],context=saved?JSON.parse(saved.payload_json).message as ProviderHistoryMessage:null;
    const next=pending[0];
    if(next&&(!context||providerFirst(next,context))) {
      merged.push(pending.shift()!);usedProvider++;
    } else if(context){merged.push(context);usedContext++;}else break;
  }
  const providerPending=pending.length>0;
  const providerDone=!providerPending&&provider.nextCursor===null;
  const moreContexts=usedContext<contexts.length;
  const nextCursor=providerDone&&!moreContexts?null:encode({sessionUuid:input.sessionUuid,contextMerge:true,
    contextHead:head,contextBefore:usedContext?contexts[usedContext-1]!.sequence:before,
    providerCursor:providerPending?providerCursor:provider.nextCursor,providerSkip:providerPending?skip+usedProvider:0,
    providerHash:providerPending?providerHash:null,providerDone});
  return {...provider,messages:merged.reverse(),nextCursor};
}

/**
 * The newest readable window of each Codex conversation, kept beside the ledger and topped up
 * with only what Codex added since. Without it every open listed 5-8 App Server pages of a
 * tool-heavy conversation and, after a restart, re-read its whole rollout for timestamps:
 * 0.3-1.1 s per open warm and 3-6 s cold (nightly review, 2026-10-30).
 *
 * The window is a run of real App Server pages, newest first. Codex items never change once
 * listed and its continuation markers are rollout positions, so each kept page's marker stays
 * valid. A top-up lists from the newest item until it meets the kept head; the page that meets
 * it replaces the kept items it covers, and the remainder of the kept page it lands in keeps
 * that page's marker. A head that is no longer listed (a rolled-back thread) or a gap longer than
 * a few pages rebuilds the window from the newest page.
 */
type CodexWindowEntry={id:string;turnId:string;messages:ProviderHistoryMessage[]};
type CodexWindowSegment={entries:CodexWindowEntry[];next:string|null};
type CodexWindow={version:2;thread:string;segments:CodexWindowSegment[];omissions:string[]};
/**
 * Kept pages are 20 items, the client's page size, so an answer can stop at the first page that
 * completes what was asked: a 100-item page made a read of a tool-heavy conversation carry
 * 250-540 messages (0.8-1.7 MB, 150-360 ms) to show 30 readable ones (2026-10-30).
 */
const CODEX_WINDOW_PAGE=20;
const CODEX_WINDOW_TOPUP_PAGES=25;
const CODEX_WINDOW_BUILD_PAGES=60;
export const CODEX_WINDOW_DIALOGUE=40;
/** The runner's own refusal bound for one timestamp read (runner-provider-history-client). */
const RUNNER_TIMESTAMP_IDENTITIES=2000;

function codexWindowPath(thread:string){
  if(!/^[A-Za-z0-9-]{8,80}$/.test(thread))throw new Error("INVALID_HISTORY_REQUEST");
  return join(process.env.CONCIERGE_STATE_DIR||join(homedir(),".local","state","concierge"),"codex-history-window",`${thread}.json`);
}
// The window and the rollout position its timestamps were read to are separate files: the
// position moves with every bookkeeping line Codex writes, the window only when items change.
function loadCodexWindow(thread:string):{window:CodexWindow;text:string;mark:CodexTranscriptMark|null}|null{
  try{
    const path=codexWindowPath(thread),text=readFileSync(path,"utf8"),window=JSON.parse(text) as CodexWindow;
    if(window?.version!==2||window.thread!==thread||!Array.isArray(window.segments)||!window.segments.length)return null;
    let mark:CodexTranscriptMark|null=null;
    try{mark=JSON.parse(readFileSync(`${path}.mark`,"utf8"));}catch{/* Timestamps are then read from the rollout's start. */}
    return {window,text,mark};
  }catch{return null;}
}
function writeAtomically(path:string,text:string){
  const temporary=`${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(temporary,text,{mode:0o600});
  renameSync(temporary,path);
}
function saveCodexWindow(thread:string,text:string|null,mark:CodexTranscriptMark|null){
  try{
    const path=codexWindowPath(thread);
    mkdirSync(dirname(path),{recursive:true,mode:0o700});
    if(text!==null)writeAtomically(path,text);
    if(mark)writeAtomically(`${path}.mark`,JSON.stringify(mark));
  }catch(error){log("warn","codex_history_window_save_failed",{error:String(error).slice(0,300)});}
}
const windowDialogue=(segments:readonly CodexWindowSegment[])=>{
  let dialogue=0,user=false;
  for(const segment of segments)for(const entry of segment.entries)for(const message of entry.messages){
    if(message.role!=="tool")dialogue++;
    if(message.role==="user")user=true;
  }
  return {dialogue,user};
};

/** The kept window for one thread, topped up from the App Server; built once when none is kept. */
export async function readCodexHistoryWindow(input:{sessionUuid:string;want?:{dialogue:number;untilInput:boolean};runner?:string;account?:string;ownerSessionId?:number},
  request:CodexHistoryRequest=codexRequest()):Promise<ProviderHistoryPage>{
  let mark=performance.now();
  const lap=(name:string)=>{const now=performance.now();notePhase(name,now-mark);mark=now;};
  const thread=input.sessionUuid,loaded=loadCodexWindow(thread),kept=loaded?.window??null;
  lap('window_load_ms');
  const head=kept?.segments[0]?.entries.at(-1);
  // Listed items are always projected afresh (one still being written can change); only their
  // timestamps are reused, so a top-up reads just the rollout bytes written since.
  const keptTimes=new Map<string,string>();
  if(kept)for(const segment of kept.segments)for(const entry of segment.entries)for(const message of entry.messages)
    if(message.createdAt&&message.timestampSource==="provider")keptTimes.set(JSON.stringify([message.turnId,message.id]),message.createdAt);
  const pages:{data:any[];next:string|null}[]=[];
  let cursor:string|null=null,met=-1,topUp=!!head;
  for(let page=0;page<CODEX_WINDOW_BUILD_PAGES;page++){
    const listed=codexPage(await timedPhase('codex_list_ms',()=>request("thread/items/list",{threadId:thread,cursor,limit:CODEX_WINDOW_PAGE,sortDirection:"desc"})));
    notePhase('codex_list_pages',1);
    if(listed.nextCursor!==null&&listed.nextCursor===cursor)throw new Error("PROVIDER_HISTORY_INVALID");
    pages.push({data:listed.data,next:listed.nextCursor});
    if(topUp){
      met=listed.data.findIndex(entry=>entry?.turnId===head!.turnId&&entry?.item?.id===head!.id);
      if(met>=0)break;
      if(pages.length>=CODEX_WINDOW_TOPUP_PAGES)topUp=false;
    }
    if(!topUp){
      const listedEntries=pages.flatMap(item=>item.data).map(entry=>({role:entry?.item?.type}));
      const dialogue=listedEntries.filter(entry=>entry.role==="userMessage"||entry.role==="agentMessage").length;
      if(dialogue>=CODEX_WINDOW_DIALOGUE&&listedEntries.some(entry=>entry.role==="userMessage"))break;
    }
    if(!listed.nextCursor)break;
    cursor=listed.nextCursor;
  }
  mark=performance.now();
  noteDetail('window_reuse',met>=0?'top-up':kept?'rebuilt':'built');
  let window:CodexWindow;
  {
    // Timestamps for listed items not already kept: only the rollout bytes after the kept mark,
    // or the whole rollout when nothing usable is kept.
    const resumable=met>=0?loaded!.mark:null;
    const identities=pages.flatMap(page=>page.data.flatMap(entry=>typeof entry?.turnId==='string'&&typeof entry?.item?.id==='string'?[{turnId:entry.turnId,itemId:entry.item.id}]:[]));
    // A runner read asks again for every kept item still without its provider time, so a window
    // kept while the runner could not date it is dated by the next read that can.
    const listed=new Set(identities.map(identity=>JSON.stringify([identity.turnId,identity.itemId])));
    if(input.runner&&input.account&&met>=0)for(const segment of kept!.segments)for(const entry of segment.entries){
      const key=JSON.stringify([entry.turnId,entry.id]);
      if(identities.length<RUNNER_TIMESTAMP_IDENTITIES&&!listed.has(key)&&entry.messages.some(message=>message.timestampSource!=="provider")){
        identities.push({turnId:entry.turnId,itemId:entry.id});listed.add(key);
      }
    }
    // The runner resumes from the window's kept mark as the local read does, so its own restart
    // costs nothing: it rereads only what the rollout gained since this window was last kept.
    const fromRunner=input.runner&&input.account
      ?await runnerCodexTimestampsOrNone(input.runner,input.account,thread,identities,()=>noteDetail('timestamps','unavailable'),resumable):null;
    const read=fromRunner?(fromRunner.mark?{timestamps:fromRunner,mark:fromRunner.mark}:null)
      :input.runner&&input.account?null:await codexTranscriptTimestampsAfter(thread,request,resumable);
    const timestamps=fromRunner??read?.timestamps??new Map<string,string|null>();
    noteDetail('timestamps_from',input.runner&&input.account?'runner':'local');
    lap('timestamps_ms');
    const omissions=new Set<string>(met>=0?kept!.omissions:[]);
    const segments:CodexWindowSegment[]=pages.map(page=>({next:page.next,entries:page.data.slice().reverse().map(entry=>{
      if(typeof entry?.turnId!=="string")throw new Error("PROVIDER_HISTORY_INVALID");
      const messages=codexHistoryMessages(entry.item,entry.turnId,thread,omissions);
      for(const message of messages){
        const key=JSON.stringify([message.turnId,message.id]);
        const timestamp=timestamps.get(key)??(met>=0?keptTimes.get(key):undefined);
        if(timestamp){message.createdAt=timestamp;message.timestampSource="provider";}
      }
      return {id:entry.item.id,turnId:entry.turnId,messages};
    })}));
    if(met>=0){
      // The kept items older than the last listed one keep their own pages and markers.
      const oldest=segments.at(-1)!.entries[0]!;
      const at=kept!.segments.findIndex(segment=>segment.entries.some(entry=>entry.id===oldest.id&&entry.turnId===oldest.turnId));
      if(at>=0){
        const landing=kept!.segments[at]!,index=landing.entries.findIndex(entry=>entry.id===oldest.id&&entry.turnId===oldest.turnId);
        if(index>0)segments.push({entries:landing.entries.slice(0,index),next:landing.next});
        segments.push(...kept!.segments.slice(at+1));
      }
      for(const segment of segments)for(const entry of segment.entries)for(const message of entry.messages){
        const timestamp=message.timestampSource==="provider"?undefined:timestamps.get(JSON.stringify([message.turnId,message.id]));
        if(timestamp){message.createdAt=timestamp;message.timestampSource="provider";}
      }
    }
    // Keep the newest pages that hold the readable window; older pages are read on demand.
    let keep=segments.length;
    for(let count=1;count<=segments.length;count++){
      const covered=windowDialogue(segments.slice(0,count));
      if(covered.dialogue>=CODEX_WINDOW_DIALOGUE&&covered.user){keep=count;break;}
    }
    window={version:2,thread,segments:segments.slice(0,keep),omissions:[...omissions]};
    // A rollout that only gained bookkeeping (token counts) leaves the kept window as it was.
    const text=JSON.stringify(window);
    lap('window_build_ms');
    // A window is kept even when the runner could not date it: not keeping it made every read of
    // a live conversation list 25 pages and rebuild (0.4-3.7 s per read, concierge:12055 on
    // 2026-12-29). Its undated items are asked for again on each later runner read, above.
    saveCodexWindow(thread,text===loaded?.text?null:text,read?.mark??null);
    lap('window_save_ms');
  }
  // Answer with the newest pages that complete what was asked, not the whole kept window.
  let answer=window.segments.length;
  if(input.want)for(let count=1;count<=window.segments.length;count++){
    const covered=windowDialogue(window.segments.slice(0,count));
    if(covered.dialogue>=input.want.dialogue&&(!input.want.untilInput||covered.user)){answer=count;break;}
  }
  const served=window.segments.slice(0,answer);
  const messages=served.slice().reverse().flatMap(segment=>segment.entries.flatMap(entry=>entry.messages));
  const next=served.at(-1)!.next;
  const providerNext=next===null?null:encode({sessionUuid:thread,cursor:next});
  const coverage=window.omissions.length?{coverage:{complete:false as const,omissions:window.omissions}}:{};
  if(input.ownerSessionId!==undefined&&hasSavedContext(input.ownerSessionId)){
    const placed=withSavedContext(input.ownerSessionId,thread,messages,providerNext);
    lap('saved_context_ms');
    return {messages:placed.messages,nextCursor:placed.nextCursor,...coverage};
  }
  return {messages,nextCursor:providerNext,...coverage};
}

/**
 * The kept window's answer with the conversation's saved notes placed among it by the same rule as
 * the merged listing below it. Every served window message is placed, so the answer ends where the
 * served pages end and its cursor continues that merged listing from the next provider page.
 * Before this, a Codex conversation holding any saved note skipped the kept window and listed its
 * newest 100 items on every open: 108 opens a day, p95 1.4 s against 0.3 s (nightly review, 2026-12-22).
 */
const SAVED_CONTEXT_BATCH=100;
function withSavedContext(sessionId:number,thread:string,messages:readonly ProviderHistoryMessage[],providerNext:string|null){
  const head=(ownerDb.query('SELECT MAX(sequence) AS n FROM session_owner_events').get() as {n:number|null}).n??0;
  const read=(before:number)=>ownerDb.query(`SELECT sequence,payload_json FROM session_owner_events INDEXED BY session_owner_events_saved_context
    WHERE session_id=? AND kind='message' AND sequence<=? AND sequence<?
      AND json_extract(payload_json,'$.message.responseMode')='context'
    ORDER BY sequence DESC LIMIT ?`).all(sessionId,head,before,SAVED_CONTEXT_BATCH) as {sequence:number;payload_json:string}[];
  const pending=messages.slice().reverse();
  const placed:ProviderHistoryMessage[]=[];
  let before=Number.MAX_SAFE_INTEGER,contexts=read(before),used=0;
  while(pending.length){
    if(used===contexts.length&&contexts.length===SAVED_CONTEXT_BATCH){contexts=read(before);used=0;}
    const saved=contexts[used],context=saved?JSON.parse(saved.payload_json).message as ProviderHistoryMessage:null;
    if(context&&!providerFirst(pending[0]!,context)){placed.push(context);used++;before=saved!.sequence;}
    else placed.push(pending.shift()!);
  }
  const moreContexts=used<contexts.length||read(before).length>0;
  return {messages:placed.reverse(),nextCursor:providerNext===null&&!moreContexts?null:encode({sessionUuid:thread,contextMerge:true,
    contextHead:head,contextBefore:before,providerCursor:providerNext,providerSkip:0,providerHash:null,providerDone:providerNext===null})};
}

/** An explicit detail read uses the provider's exact turn and item identity, not a history scan. */
export async function readCodexHistoryMessage(sessionUuid:string,turnId:string,messageId:string,
  request:CodexHistoryRequest=codexRequest()):Promise<ProviderHistoryMessage|null> {
  if(!sessionUuid||!turnId||!messageId||[sessionUuid,turnId,messageId].some(value=>value.length>512))
    throw new Error('INVALID_HISTORY_REFERENCE');
  let cursor:string|null=null;
  do {
    const page=codexPage(await request('thread/items/list',{
      threadId:sessionUuid,turnId,cursor,limit:100,sortDirection:'desc'}));
    const entry=page.data.find(value=>value?.turnId===turnId&&value?.item?.id===messageId);
    if(entry)return codexHistoryMessages(entry.item,turnId,sessionUuid).find(value=>value.id===messageId)??null;
    if(page.nextCursor===cursor)throw new Error('PROVIDER_HISTORY_INVALID');
    cursor=page.nextCursor;
  } while(cursor!==null);
  return null;
}

export async function readCodexHistoryDetail(input: ProviderDetailInput,
  request: CodexHistoryRequest = codexRequest()): Promise<{ content: string }> {
  const location = decode(input.detailKey, input.sessionUuid);
  if (typeof location.turnId !== "string" || !location.turnId || typeof location.id !== "string" || !location.id) {
    throw new Error("INVALID_HISTORY_REFERENCE");
  }
  let cursor: string | null = null;
  do {
    const page = codexPage(await request("thread/items/list", {
      threadId: input.sessionUuid, turnId: location.turnId, cursor, limit: 100, sortDirection: "desc",
    }));
    const entry = page.data.find(entry => entry?.turnId === location.turnId && entry?.item?.id === location.id);
    if (entry && !["reasoning", "hookPrompt", "userMessage", "agentMessage"].includes(entry.item.type)) {
      return { content: JSON.stringify(entry.item) };
    }
    if (page.nextCursor !== null && page.nextCursor === cursor) throw new Error("PROVIDER_HISTORY_INVALID");
    cursor = page.nextCursor;
  } while (cursor !== null);
  throw new Error("PROVIDER_HISTORY_ITEM_NOT_FOUND");
}

type ClaudeCacheMeta = { session_uuid: string; cwd: string; source_path: string; source_size: number;
  source_mtime_ms: number; row_count: number; generation: string; event_cutoff: number; tail_uuid: string | null;
  verified_source_size: number; verified_source_mtime_ms: number; verified_tail_uuid: string | null; needs_reimport: number;
  history_format?: number };
const queuedImports = new Map<string, Promise<void>>();
const activeImportChildren = new Set<ReturnType<typeof Bun.spawn>>();
const pendingRefresh = new Map<string, ReturnType<typeof setTimeout>>();
const observedVersions = new Map<string, string>();
const retryImportAt = new Map<string, number>();
/** Consecutive failed imports per conversation, for the doubling retry delay. */
const failedImports = new Map<string, number>();
const IMPORT_SCRATCH_PREFIX = "claude-history-import-";
/**
 * Each import run gets its own temporary folder, passed as the worker's TMPDIR and removed here
 * after the worker exits however it exits. A worker stopped at its 120 s limit never reached its
 * own cleanup, so every timed-out import of one large conversation left a 300-460 MB prefix copy
 * in /tmp: eight of them, 2.8 GB, on a 99%-full root on 2027-01-01. A folder left by an owner that
 * died mid-import is removed at the next import once it is older than any import can run.
 */
let staleScratchSwept = false;
async function sweepStaleImportScratch() {
  if (staleScratchSwept) return;
  staleScratchSwept = true;
  const now = Date.now();
  for (const root of new Set([tmpdir(), ...OFF_ROOT_SCRATCH])) {
    for (const name of await readdir(root).catch(() => [] as string[])) {
      if (!name.startsWith(IMPORT_SCRATCH_PREFIX)) continue;
      const path = join(root, name);
      const info = await stat(path).catch(() => null);
      if (info?.isDirectory() && now - info.mtimeMs > 10 * 60_000)
        await rm(path, { recursive: true, force: true }).catch(error => log("warn", "provider_history_scratch_sweep_failed", { path, ...errorFields(error) }));
    }
  }
}
/**
 * Where an import's prefix copy is written. A separately mounted scratch disk comes first: the
 * 300-600 MB copies on the 98%-full root swung its free space by more than 1 GB (2027-01-02), and
 * the server's /build disk is the documented place for reproducible scratch (remote-box
 * docs/disk-layout.md). It is used only while it keeps at least 1 GiB free beyond the transcript,
 * so the copy can never exhaust it; otherwise the root temporary folder is used as before.
 */
const OFF_ROOT_SCRATCH = [process.env.CONCIERGE_HISTORY_SCRATCH_DIR, "/build/concierge-history-import"].filter((path): path is string => !!path);
/** The scratch folder for an import, or null when neither disk can take the copy with 1 GiB to spare:
 * the import then waits rather than filling a nearly full root. */
async function importScratchRoot(sourceBytes: number): Promise<string | null> {
  const rootDevice = (await stat(tmpdir()).catch(() => null))?.dev;
  for (const candidate of OFF_ROOT_SCRATCH) {
    const mount = (await stat(dirname(candidate)).catch(() => null));
    if (!mount?.isDirectory() || mount.dev === rootDevice) continue;
    const space = await statfs(dirname(candidate)).catch(() => null);
    if (!space || space.bavail * space.bsize < sourceBytes + 1024 ** 3) continue;
    try { await mkdir(candidate, { recursive: true, mode: 0o700 }); return candidate; } catch { continue; }
  }
  // Root also holds the ledger, so it keeps 4 GiB after the copy; below that the import waits.
  const root = await statfs(tmpdir()).catch(() => null);
  return root && root.bavail * root.bsize >= sourceBytes + 4 * 1024 ** 3 ? tmpdir() : null;
}
/**
 * Only one process imports a conversation at a time. The queue is per process and two history
 * page workers each keep one, so a slow transcript (e98b4d76) was imported twice at once with two
 * 600 MB copies (2027-01-02). The claim is a file beside the conversation's history cache holding
 * the claiming pid; a claim whose process is gone, or older than any import can run, is taken over.
 */
async function claimImport(sessionUuid: string): Promise<(() => Promise<void>) | null> {
  // An exclusive kernel flock on a file that is never deleted: the kernel releases it when this
  // process closes the descriptor or dies, so there is no stale claim to judge, read or remove.
  // (A pid-in-file claim could be read before its writer filled it, and two contenders taking over
  // a stale one could remove each other's claims.) A short-lived flock child locks the inherited
  // open-file description, as claude-transcript-lock does, so the Bun loop never blocks.
  if (process.platform !== "linux") return async () => {};
  const path = `${cachePath(sessionUuid)}.import-lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC, 0o600);
  const locked = await new Promise<boolean>(resolve => {
    const child = spawn("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
    child.once("error", () => resolve(false));
    child.once("exit", code => resolve(code === 0));
  });
  if (!locked) { closeSync(fd); return null; }
  let released = false;
  return async () => { if (!released) { released = true; closeSync(fd); } };
}
const queuedVerifications = new Map<string,Promise<void>>();
let importLane = Promise.resolve();
process.on("exit", () => { for (const child of activeImportChildren) child.kill();
  for (const timer of pendingRefresh.values()) clearTimeout(timer); });

function cachePath(sessionUuid: string) {
  if (!/^[a-f0-9-]{36}$/i.test(sessionUuid)) throw new Error("INVALID_HISTORY_REQUEST");
  return join(process.env.CONCIERGE_STATE_DIR || join(homedir(), ".local", "state", "concierge"),
    "provider-history-cache", `${sessionUuid}.sqlite`);
}

function openCache(sessionUuid: string): { db: Database; meta: ClaudeCacheMeta } | null {
  const path = cachePath(sessionUuid);
  if (!existsSync(path)) return null;
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true, strict: true });
    const meta = db.query("SELECT * FROM meta").get() as ClaudeCacheMeta | null;
    if (!meta || meta.session_uuid !== sessionUuid) throw new Error("INVALID_HISTORY_CACHE");
    try {
      const status=JSON.parse(readFileSync(path+".verified.json","utf8")) as Partial<ClaudeCacheMeta>;
      if(status.generation===meta.generation && Number.isSafeInteger(status.verified_source_size)
        && typeof status.verified_source_mtime_ms==="number") {
        meta.verified_source_size=status.verified_source_size!;
        meta.verified_source_mtime_ms=status.verified_source_mtime_ms;
        meta.verified_tail_uuid=typeof status.verified_tail_uuid==="string"?status.verified_tail_uuid:null;
        meta.needs_reimport=status.needs_reimport===1?1:0;
        if(status.history_format===CLAUDE_HISTORY_FORMAT)meta.history_format=CLAUDE_HISTORY_FORMAT;
      }
    } catch { /* The immutable baseline remains valid without a verifier checkpoint. */ }
    // An older snapshot keeps serving its rows until the verifier child confirms its transcript
    // never compacted (it then records the current format) or one rebuild replaces it.
    if (meta.history_format !== CLAUDE_HISTORY_FORMAT) meta.needs_reimport = 1;
    return { db, meta };
  } catch (error) {
    db?.close();
    log("warn", "provider_history_cache_unreadable", { session_uuid: sessionUuid,
      reason: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}

type HistoryMachine={runner:string;account:string};
function remoteTranscriptPaths(sessionUuid:string,cwd:string,machine:HistoryMachine){
  const key=createHash('sha256').update(JSON.stringify([machine.runner,machine.account,sessionUuid,cwd])).digest('hex');
  const root=join(process.env.CONCIERGE_STATE_DIR||join(homedir(),'.local/state/concierge'),'provider-history-source-cache',key);
  return {root,path:join(root,'projects',cwd.replace(/[^a-zA-Z0-9]/g,'-'),`${sessionUuid}.jsonl`),meta:join(root,'source.json')};
}

/** Whether the runner's current transcript still holds the copy's last bytes at the same place. */
async function continuesCopy(path:string,size:number,remote:{sourceIdentity:string;size:number},
  machine:HistoryMachine,sessionUuid:string,cwd:string):Promise<boolean> {
  const probe=Math.min(4096,size);
  const chunk=await readRunnerClaudeTranscriptChunk({runner:machine.runner,account:machine.account,sessionUuid,cwd,
    offset:size-probe,maxBytes:probe,source:{sourceIdentity:remote.sourceIdentity,snapshotSize:remote.size}});
  if(!chunk.source||chunk.source.sourceIdentity!==remote.sourceIdentity||chunk.bytes.length!==probe)return false;
  const local=Buffer.alloc(probe);
  const file=await openFile(path,'r');
  try{if((await file.read(local,0,probe,size-probe)).bytesRead!==probe)return false;}finally{await file.close();}
  return Buffer.compare(local,Buffer.from(chunk.bytes))===0;
}

async function materializeRunnerTranscript(sessionUuid:string,cwd:string,machine:HistoryMachine){
  const remote=await statRunnerClaudeTranscript({runner:machine.runner,account:machine.account,sessionUuid,cwd});
  if(remote.sourceIdentity===null||remote.size===null||remote.mtimeMs===null)return null;
  const paths=remoteTranscriptPaths(sessionUuid,cwd,machine);
  await mkdir(dirname(paths.path),{recursive:true,mode:0o700});
  let old:{sourceIdentity:string;size:number}|null=null,localSize=0;
  try{old=JSON.parse(await readFile(paths.meta,'utf8'));localSize=(await stat(paths.path)).size;}
  catch{old=null;localSize=0;}
  // The runner's identity includes the file's change times, so every append gives a growing
  // transcript a new one: each read of a live conversation rebuilt its whole copy (440 MB for
  // concierge:9439 took 11 s on 2026-12-09). When the runner still ends the copy's bytes the same
  // way, the transcript has only grown; the copy carries on under the new identity. A failed probe
  // (an append between the stat and the read) fails this read rather than forcing a rebuild.
  let continued=false;
  if(old&&old.sourceIdentity!==remote.sourceIdentity&&Number.isSafeInteger(old.size)&&old.size>0
    &&localSize>=old.size&&old.size<=remote.size&&await continuesCopy(paths.path,old.size,remote,machine,sessionUuid,cwd)){
    old={sourceIdentity:remote.sourceIdentity,size:old.size};continued=true;
  }
  // A copy may already hold more than its recorded size: another reader extended it and has
  // not written the record yet. Those bytes are the same transcript's, so it still counts.
  // A copy already covering this snapshot (another reader held a newer one) is used as it is.
  if(old?.sourceIdentity!==remote.sourceIdentity||!Number.isSafeInteger(old?.size)||localSize<old!.size){old=null;localSize=0;}
  else if(localSize>=remote.size&&old.size>=remote.size){
    if(localSize===remote.size)await utimes(paths.path,remote.mtimeMs/1000,remote.mtimeMs/1000);
    // An unchanged length under a new identity is recorded, so the next read skips the probe.
    if(continued){const metadata=`${paths.meta}.${process.pid}.${randomUUID()}.next`;
      await writeFile(metadata,JSON.stringify({sourceIdentity:remote.sourceIdentity,size:old.size}),{mode:0o600});
      await rename(metadata,paths.meta);}
    return {path:paths.path,configDir:paths.root,size:remote.size,mtimeMs:remote.mtimeMs,sourceIdentity:remote.sourceIdentity};
  }
  const chunks=async(from:number,write:(bytes:Uint8Array,offset:number)=>Promise<unknown>)=>{
    for(let offset=from;offset<remote.size;){
      const chunk=await readRunnerClaudeTranscriptChunk({runner:machine.runner,account:machine.account,sessionUuid,cwd,offset,maxBytes:256*1024,
        source:{sourceIdentity:remote.sourceIdentity,snapshotSize:remote.size}});
      if(!chunk.source||chunk.source.sourceIdentity!==remote.sourceIdentity||chunk.source.snapshotSize!==remote.size
        ||chunk.bytes.length===0||chunk.bytes.length>remote.size-offset||chunk.eof!==(offset+chunk.bytes.length>=remote.size))throw new Error('INVALID_PROVIDER_TRANSCRIPT_CHUNK');
      await write(chunk.bytes,offset);offset+=chunk.bytes.length;
    }
  };
  const recorded=async()=>{
    const metadata=`${paths.meta}.${process.pid}.${randomUUID()}.next`;
    await writeFile(metadata,JSON.stringify({sourceIdentity:remote.sourceIdentity,size:remote.size}),{mode:0o600});
    await rename(metadata,paths.meta);
    return {path:paths.path,configDir:paths.root,size:remote.size,mtimeMs:remote.mtimeMs,sourceIdentity:remote.sourceIdentity};
  };
  if(old) {
    // The same source only grows, and its bytes at an offset never change, so the new bytes are
    // written at their own offsets in the existing copy. Readers racing here write identical bytes
    // to identical places. Copying the whole copy (36 MB for concierge:11229) and syncing it on
    // every history read of a live runner conversation took 300-1,700 ms per read on 2026-12-08.
    // The verifier reads the copy up to its size and treats a cut line as uncovered, which forces a
    // full reimport; the usual few-kilobyte update is therefore written in one call, not per chunk.
    const file=await openFile(paths.path,'r+');
    try{
      if(remote.size-old.size<=8*1024*1024) {
        const parts:Uint8Array[]=[];
        await chunks(old.size,async bytes=>{parts.push(bytes);});
        const update=Buffer.concat(parts);
        if(update.length)await file.write(update,0,update.length,old.size);
      } else await chunks(old.size,(bytes,offset)=>file.write(bytes,0,bytes.length,offset));
      // The source's time goes on before the sync: a verifier reading during the sync would
      // otherwise record the write's own time and force a full reimport.
      await utimes(paths.path,remote.mtimeMs/1000,remote.mtimeMs/1000);
      await file.sync();
    }finally{await file.close();}
    if((await stat(paths.path)).size<remote.size)throw new Error('PROVIDER_TRANSCRIPT_SNAPSHOT_INCOMPLETE');
    return recorded();
  }
  const temporary=`${paths.path}.${process.pid}.${randomUUID()}.next`;
  try{
    const file=await openFile(temporary,'w',0o600);
    try{await chunks(0,bytes=>file.write(bytes));await file.sync();}
    finally{await file.close();}
    const ready=await stat(temporary);if(ready.size!==remote.size)throw new Error('PROVIDER_TRANSCRIPT_SNAPSHOT_INCOMPLETE');
    await utimes(temporary,remote.mtimeMs/1000,remote.mtimeMs/1000);
    await rename(temporary,paths.path);
    return recorded();
  }catch(error){await rm(temporary,{force:true}).catch(()=>{});throw error;}
}

async function sourceVersion(sessionUuid: string, cwd: string,machine?:HistoryMachine) {
  if(machine)return materializeRunnerTranscript(sessionUuid,cwd,machine);
  const config = claudeConfigDir();
  const local = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionUuid}.jsonl`);
  let path = local;
  try { await stat(local); } catch { path = await locateClaudeTranscript(config, sessionUuid) || ""; }
  if (!path) path = await archivedClaudeTranscript(config, sessionUuid, cwd) || "";
  if (!path) return null;
  try { const file = await stat(path); return { path,configDir:config,size: file.size, mtimeMs: file.mtimeMs }; }
  catch { return null; }
}

function historyWorkerPath(){return releaseWorkerPath("provider-history-worker");}
function historyVerifyWorkerPath(){return releaseWorkerPath("provider-history-sync-worker");}

function queueHistoryVerification(sessionUuid:string,ownerSessionId:number) {
  if(queuedVerifications.has(sessionUuid))return queuedVerifications.get(sessionUuid);
  if(queuedImports.has(sessionUuid))return;
  const work=importLane.then(async()=>{
    const command=process.platform==="linux"
      ? ["setpriv","--pdeathsig","KILL",process.execPath,"run",historyVerifyWorkerPath(),cachePath(sessionUuid),
          join(process.env.CONCIERGE_STATE_DIR!,"state.db"),String(ownerSessionId),sessionUuid]
      : [process.execPath,"run",historyVerifyWorkerPath(),cachePath(sessionUuid),
          join(process.env.CONCIERGE_STATE_DIR!,"state.db"),String(ownerSessionId),sessionUuid];
    const child=Bun.spawn(command,{stdout:"ignore",stderr:"ignore",env:{HOME:process.env.HOME || homedir()}});
    activeImportChildren.add(child);
    const timeout=setTimeout(()=>child.kill(),30_000);
    try {
      const code=await child.exited;
      if(code!==0)log("warn","provider_history_verification_failed",{session_uuid:sessionUuid,exit_code:code});
    } finally {clearTimeout(timeout);activeImportChildren.delete(child);}
  }).catch(error=>log("warn","provider_history_verification_failed",{session_uuid:sessionUuid,
    reason:error instanceof Error?error.name:"unknown"}));
  queuedVerifications.set(sessionUuid,work);
  importLane=work.then(()=>{});
  void work.finally(()=>queuedVerifications.delete(sessionUuid));
  return work;
}

function queueCanonicalImport(sessionUuid: string, cwd: string, sourcePath: string, ownerSessionId?: number,sourceConfigDir?:string) {
  if (queuedImports.has(sessionUuid) || Date.now() < (retryImportAt.get(sessionUuid) || 0)) return;
  let succeeded = false, heldElsewhere = false;
  const work = importLane.then(async () => {
    const cutoff = ownerSessionId ? (ownerDb.query("SELECT MAX(sequence) AS n FROM session_owner_events WHERE session_id=?")
      .get(ownerSessionId) as { n: number | null }).n || 0 : 0;
    const worker = historyWorkerPath();
    await sweepStaleImportScratch();
    const release = await claimImport(sessionUuid);
    if (!release) { heldElsewhere = true; return; }
    const sourceBytes = (await stat(sourcePath).catch(() => null))?.size ?? 0;
    const scratchRoot = await importScratchRoot(sourceBytes);
    if (!scratchRoot) {
      await release(); heldElsewhere = true;
      log("warn", "provider_history_import_deferred", { session_uuid: sessionUuid, source_bytes: sourceBytes, reason: "no_scratch_space" });
      return;
    }
    const scratch = await mkdtemp(join(scratchRoot, IMPORT_SCRATCH_PREFIX)).catch(async error => { await release(); throw error; });
    const command = process.platform === "linux"
      ? ["setpriv", "--pdeathsig", "KILL", process.execPath, "run", worker, sessionUuid, cwd, sourcePath, cachePath(sessionUuid), String(cutoff)]
      : [process.execPath, "run", worker, sessionUuid, cwd, sourcePath, cachePath(sessionUuid), String(cutoff)];
    const child = Bun.spawn(command, { stdout: "ignore", stderr: "ignore",
      env: { HOME: process.env.HOME || homedir(), TMPDIR: scratch,
        ...(sourceConfigDir?{CLAUDE_CONFIG_DIR:sourceConfigDir}:process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}) } });
    activeImportChildren.add(child);
    const timeout = setTimeout(() => child.kill(), 120_000);
    try {
      const code = await child.exited;
      succeeded = code === 0;
      log(code === 0 ? "info" : "warn", code === 0 ? "provider_history_imported" : "provider_history_import_failed",
        { session_uuid: sessionUuid, exit_code: code, ...(code === 0 ? {} : { consecutive_failures: (failedImports.get(sessionUuid) ?? 0) + 1 }) });
    } finally {
      clearTimeout(timeout); activeImportChildren.delete(child);
      await rm(scratch, { recursive: true, force: true }).catch(error => log("warn", "provider_history_scratch_cleanup_failed", { session_uuid: sessionUuid, ...errorFields(error) }));
      await release();
    }
  }).catch(error => log("warn", "provider_history_import_failed", {
    session_uuid: sessionUuid, reason: error instanceof Error ? error.name : "unknown" }));
  queuedImports.set(sessionUuid, work);
  importLane = work.then(() => {});
  void work.finally(async () => {
    queuedImports.delete(sessionUuid);
    // Another process holds this conversation's import: ask again shortly, without counting a failure.
    if (heldElsewhere) { retryImportAt.set(sessionUuid, Date.now() + 30_000); return; }
    // A conversation whose import keeps failing (one large transcript timed out five times in three
    // hours, rewriting 300-460 MB each time) is retried after 30 s, then twice as long each time, up
    // to an hour; its next success resets the delay.
    if (!succeeded) {
      const failures = (failedImports.get(sessionUuid) ?? 0) + 1;
      failedImports.set(sessionUuid, failures);
      retryImportAt.set(sessionUuid, Date.now() + Math.min(30_000 * 2 ** (failures - 1), 60 * 60_000));
      return;
    }
    failedImports.delete(sessionUuid);
    retryImportAt.delete(sessionUuid);
    // A later read decides whether any source change lacks a retained owner event.
    // Rebuilding merely because a live provider appended bytes would replay the
    // entire transcript on every turn.
  });
}

function scheduleQuietRefresh(sessionUuid: string, cwd: string, source: {path:string;configDir?:string;size:number;mtimeMs:number}, ownerSessionId?: number,machine?:HistoryMachine) {
  const version = `${source.path}:${source.size}:${source.mtimeMs}`;
  if (observedVersions.get(sessionUuid) === version && pendingRefresh.has(sessionUuid)) return;
  observedVersions.set(sessionUuid, version);
  const old = pendingRefresh.get(sessionUuid);
  if (old) clearTimeout(old);
  const timer = setTimeout(() => { void refreshQuietly().catch(error => {
    // A timer's rejection has no awaiting caller, so it reached the process's last-resort handler
    // and restarted Concierge at 16:17 ET on 2026-11-12 (PROVIDER_TRANSCRIPT_CHANGED: a live
    // transcript grew while the runner copy read it). A changed source is retried by its next
    // change; anything else is logged, never fatal.
    if(error instanceof Error&&error.message==='PROVIDER_TRANSCRIPT_CHANGED')return;
    log('warn','provider_history_quiet_refresh_failed',{session_uuid:sessionUuid,...errorFields(error)});
  }); }, 5_000);
  async function refreshQuietly() {
    pendingRefresh.delete(sessionUuid);
    const current = await sourceVersion(sessionUuid, cwd,machine);
    if (!current) return;
    if (`${current.path}:${current.size}:${current.mtimeMs}` !== version) {
      scheduleQuietRefresh(sessionUuid, cwd, current, ownerSessionId,machine);
      return;
    }
    if(ownerSessionId)await queueHistoryVerification(sessionUuid,ownerSessionId);
    const cache=openCache(sessionUuid);
    const stillUncovered=!cache || cache.meta.source_path!==current.path || cache.meta.needs_reimport===1 || cache.meta.verified_source_size!==current.size
      || cache.meta.verified_source_mtime_ms!==current.mtimeMs;
    cache?.db.close();
    if(stillUncovered)queueCanonicalImport(sessionUuid, cwd, current.path, ownerSessionId,current.configDir);
  }
  timer.unref?.();
  pendingRefresh.set(sessionUuid, timer);
}

function snapshotMatches(meta: ClaudeCacheMeta, source: {path:string;size:number;mtimeMs:number}, cwd: string) {
  return meta.source_path===source.path && meta.cwd===cwd && !meta.needs_reimport
    && meta.verified_source_size===source.size && meta.verified_source_mtime_ms===source.mtimeMs;
}

/**
 * Brings one conversation's snapshot up to its transcript before anyone opens it, using the
 * same import and verification children a read would start. A read that found no snapshot
 * answered with no messages while the import ran, so the first open of most conversations
 * was blank (2026-10-13). Resolves once this conversation's preparation has finished.
 */
export async function prepareClaudeHistory(sessionUuid: string, cwd: string, ownerSessionId: number,machine?:HistoryMachine):
  Promise<"current"|"prepared"|"unprepared"|"unavailable"> {
  const source = await sourceVersion(sessionUuid, cwd,machine);
  if (!source) return "unavailable";
  const current = () => {
    const cache = openCache(sessionUuid);
    if (!cache) return null;
    try { return snapshotMatches(cache.meta, source, cwd); } finally { cache.db.close(); }
  };
  const before = current();
  if (before) return "current";
  // Verification walks only the appended bytes, so it comes first whenever a snapshot exists.
  if (before === false) await queueHistoryVerification(sessionUuid, ownerSessionId);
  if (current()) return "prepared";
  queueCanonicalImport(sessionUuid, cwd, source.path, ownerSessionId,source.configDir);
  await queuedImports.get(sessionUuid);
  return current() ? "prepared" : "unprepared";
}

function cacheCoverage(sessionUuid: string): ProviderHistoryPage["coverage"] {
  const retry = Math.max(0, (retryImportAt.get(sessionUuid) || 0) - Date.now());
  return { complete: false, code: retry ? "history_import_failed" : "history_indexing",
    retryAfterMs: retry || 1000,
    omissions: [retry ? "Conversation history preparation failed and will retry."
      : "Conversation history is being prepared from its provider record."] };
}

type NovelId={messageId:string;firstSequence:number};
function novelIds(db:Database,sessionId:number,cutoff:number,head:number,before:number,limit:number):{
  ids:NovelId[];hasMore:boolean;appliedSequence:number;complete:boolean
} {
  const presentationPath=join(process.env.CONCIERGE_STATE_DIR!,"presentation.db");
  if(!existsSync(presentationPath))return {ids:[],hasMore:false,appliedSequence:0,complete:false};
  db.query("ATTACH DATABASE ? AS presentation").run(presentationPath);
  try {
    const meta=db.query(`SELECT generation,event_watermark AS appliedSequence,ready
      FROM presentation.presentation_message_meta WHERE singleton=1`).get() as
      {generation:number;appliedSequence:number;ready:number}|null;
    if(!meta?.ready)return {ids:[],hasMore:false,appliedSequence:0,complete:false};
    const rows=db.query(`SELECT p.message_id AS messageId,p.first_sequence AS firstSequence
      FROM presentation.presentation_owner_messages p
      WHERE p.generation=? AND p.session_id=? AND (p.first_sequence>? OR p.message_id LIKE 'context:%') AND p.first_sequence<=?
        AND p.first_sequence<? AND NOT EXISTS(SELECT 1 FROM message_ids b WHERE b.id=p.message_id)
      ORDER BY p.first_sequence DESC LIMIT ?`)
      .all(meta.generation,sessionId,cutoff,head,before,limit+1) as NovelId[];
    return {ids:rows.slice(0,limit),hasMore:rows.length>limit,
      appliedSequence:meta.appliedSequence,complete:meta.appliedSequence>=head};
  } finally {db.exec("DETACH DATABASE presentation");}
}

function retainedVersionMessage(sessionId:number,id:string,head:number):{message:ProviderHistoryMessage;eventId:string}|null {
  const version=preparedOwnerMessageVersion(sessionId,id,head);
  if(!version)return null;
  const row=ownerDb.query("SELECT payload_json FROM session_owner_events WHERE event_id=? AND session_id=? AND kind='message'")
    .get(version.eventId,sessionId) as {payload_json:string}|null;
  const message=row?(JSON.parse(row.payload_json) as {message?:ProviderHistoryMessage}).message:null;
  return message?.id===id?{message,eventId:version.eventId}:null;
}

async function claudeCachedPage(input: ProviderHistoryInput): Promise<ProviderHistoryPage> {
  const machine=input.runner&&input.account?{runner:input.runner,account:input.account}:undefined;
  const source = await sourceVersion(input.sessionUuid, input.cwd,machine);
  const cache = openCache(input.sessionUuid);
  if (!source && !cache) throw new Error("PROVIDER_HISTORY_UNAVAILABLE");
  if (source && !cache) queueCanonicalImport(input.sessionUuid, input.cwd, source.path, input.ownerSessionId,source.configDir);
  if (!cache) return { messages: [], nextCursor: null, coverage: cacheCoverage(input.sessionUuid) };
  try {
    const { db, meta } = cache;
    const location = input.cursor === null ? null : decode(input.cursor,input.sessionUuid);
    if (location && (location.generation!==meta.generation || !Number.isSafeInteger(location.overlayHead)
      || !["overlay","baseline"].includes(location.phase))) throw new Error("STALE_HISTORY_CURSOR");
    const overlayHead = location ? location.overlayHead : input.ownerSessionId ?
      ((ownerDb.query("SELECT MAX(sequence) AS n FROM session_owner_events WHERE session_id=? AND kind='message'")
        .get(input.ownerSessionId) as {n:number|null}).n || meta.event_cutoff) : meta.event_cutoff;
    const phase=location?.phase || "overlay";
    const before=phase==="overlay" ? (location?.beforeFirstSequence ?? Number.MAX_SAFE_INTEGER) : 0;
    if(phase==="overlay" && (!Number.isSafeInteger(before) || before<1))throw new Error("STALE_HISTORY_CURSOR");
    const novel=input.ownerSessionId && phase==="overlay"
      ? novelIds(db,input.ownerSessionId,meta.event_cutoff,overlayHead,before,input.limit)
      : {ids:[] as NovelId[],hasMore:false,appliedSequence:overlayHead,complete:true};
    const remaining=phase==="baseline" ? input.limit : novel.hasMore ? 0 : input.limit-novel.ids.length;
    const end=phase==="baseline" ? location?.position : meta.row_count;
    if(!Number.isSafeInteger(end) || end<0 || end>meta.row_count)throw new Error("STALE_HISTORY_CURSOR");
    const offset=Math.max(0,end-remaining);
    const rows=remaining>0 ? (db.query("SELECT json FROM rows WHERE ordinal>=? AND ordinal<? ORDER BY ordinal")
      .all(offset,end) as {json:string}[]).map(row=>decodeStoredSdkRow(row.json)) as SessionMessage[] : [];
    const needed = new Set<string>();
    for (const row of rows) for (const part of Array.isArray((row as any).message?.content) ? (row as any).message.content : [])
      if (part?.type === "tool_result" && typeof part.tool_use_id === "string") needed.add(part.tool_use_id);
    const toolNames = claudeToolNames(rows);
    const findTool = db.query("SELECT name FROM tool_names WHERE tool_id=?");
    for (const id of needed) if (!toolNames.has(id)) {
      const found = findTool.get(id) as { name: string } | null;
      if (found) toolNames.set(id, found.name);
    }
    const omissions = new Set<string>();
    const messages = rows.flatMap(row => claudeHistoryMessages(row, input.sessionUuid, omissions, toolNames));
    let missingVersion=false;
    for(let index=0;index<messages.length;index++) {
      const message=messages[index]!;
      const newer=input.ownerSessionId ? retainedVersionMessage(input.ownerSessionId,message.id,overlayHead) : null;
      if(newer)messages[index]=newer.message;
      if(newer?.message.role==="tool")messages[index]!.detailKey=encode({sessionUuid:input.sessionUuid,
        ownerEventId:newer.eventId,ownerSessionId:input.ownerSessionId});
    }
    const added:ProviderHistoryMessage[]=[];
    for(const id of novel.ids.slice().reverse()) {
      const version=retainedVersionMessage(input.ownerSessionId!,id.messageId,overlayHead);
      if(!version){missingVersion=true;continue;}
      const message={...version.message};
      if(message.role==="tool")message.detailKey=encode({sessionUuid:input.sessionUuid,
        ownerEventId:version.eventId,ownerSessionId:input.ownerSessionId});
      added.push(message);
    }
    for (const message of messages) if (message.detailKey && !decode(message.detailKey,input.sessionUuid).ownerEventId) {
      message.detailKey=encode({...decode(message.detailKey,input.sessionUuid),generation:meta.generation});
    }
    const pathChanged=!!source && meta.source_path!==source.path;
    const sourceChanged=!source || pathChanged ||
      meta.verified_source_size!==source.size || meta.verified_source_mtime_ms!==source.mtimeMs;
    if(sourceChanged && source && input.ownerSessionId && !meta.needs_reimport && !pathChanged)
      queueHistoryVerification(input.sessionUuid,input.ownerSessionId);
    if((sourceChanged || meta.needs_reimport) && source && (!input.ownerSessionId || meta.needs_reimport || pathChanged))
      scheduleQuietRefresh(input.sessionUuid,input.cwd,source,input.ownerSessionId,machine);
    const covered=!sourceChanged && !meta.needs_reimport && meta.cwd===input.cwd && novel.complete && !missingVersion;
    const coverage=!covered ? cacheCoverage(input.sessionUuid) : omissions.size ? {complete:false,omissions:[...omissions]} : undefined;
    const nextCursor=novel.hasMore ? encode({sessionUuid:input.sessionUuid,phase:"overlay",
      beforeFirstSequence:novel.ids.at(-1)!.firstSequence,overlayHead,generation:meta.generation})
      : offset>0 ? encode({sessionUuid:input.sessionUuid,phase:"baseline",position:offset,
        overlayHead,generation:meta.generation}) : null;
    return { messages:[...messages,...added], nextCursor,
      ...(coverage ? { coverage } : {}) };
  } finally { cache.db.close(); }
}

/** The immutable Claude cache indexes provider message IDs to one transcript row. */
export function readClaudeCachedMessage(sessionUuid:string,messageId:string):ProviderHistoryMessage|null {
  if(!messageId||messageId.length>512)throw new Error('INVALID_HISTORY_REFERENCE');
  const cache=openCache(sessionUuid);
  if(!cache)throw new Error('HISTORY_INDEXING');
  try {
    const row=cache.db.query(`SELECT rows.json FROM message_ids
      JOIN rows ON rows.ordinal=message_ids.ordinal WHERE message_ids.id=?`)
      .get(messageId) as {json:string}|null;
    if(!row)return null;
    return claudeHistoryMessages(decodeStoredSdkRow(row.json),sessionUuid).find(message=>message.id===messageId)??null;
  } finally {cache.db.close();}
}

async function claudeCachedDetail(input: ProviderDetailInput): Promise<{ content: string }> {
  const location=decode(input.detailKey,input.sessionUuid);
  if(location.ownerEventId!==undefined) {
    if(typeof location.ownerEventId!=="string" || !Number.isSafeInteger(location.ownerSessionId)
      || location.ownerSessionId!==input.ownerSessionId)throw new Error("INVALID_HISTORY_REFERENCE");
    const row=ownerDb.query(`SELECT payload_json FROM session_owner_events
      WHERE event_id=? AND session_id=? AND kind='message'`).get(location.ownerEventId,input.ownerSessionId) as
      {payload_json:string}|null;
    if(!row)throw new Error("PROVIDER_HISTORY_ITEM_NOT_FOUND");
    const message=(JSON.parse(row.payload_json) as {message?:ProviderHistoryMessage}).message;
    if(!message || message.role!=="tool")throw new Error("PROVIDER_HISTORY_ITEM_NOT_FOUND");
    return {content:message.content};
  }
  const cache = openCache(input.sessionUuid);
  if (!cache) throw new Error("HISTORY_INDEXING");
  try {
    if (location.generation !== cache.meta.generation) throw new Error("STALE_HISTORY_CURSOR");
    if (typeof location.uuid !== "string" || !location.uuid) throw new Error("INVALID_HISTORY_REFERENCE");
    if (location.toolId === undefined && (!Number.isSafeInteger(location.offset) || location.offset < 0
      || !Number.isSafeInteger(location.index) || location.index < 0)) throw new Error("INVALID_HISTORY_REFERENCE");
    const row = location.toolId !== undefined
      ? cache.db.query("SELECT json FROM rows WHERE uuid=?").all(location.uuid) as { json: string }[]
      : cache.db.query("SELECT json FROM rows WHERE ordinal=? AND uuid=?").all(location.offset, location.uuid) as { json: string }[];
    if (row.length !== 1) throw new Error("STALE_HISTORY_CURSOR");
    const message = decodeStoredSdkRow(row[0]!.json);
    const parts = message.message?.content;
    if (location.toolId !== undefined) {
      if (typeof location.toolId !== "string" || !location.toolId
        || (location.type !== "tool_use" && location.type !== "tool_result")) throw new Error("INVALID_HISTORY_REFERENCE");
      const found = Array.isArray(parts) ? parts.filter((part: any) => part?.type === location.type
        && (part.type === "tool_result" ? part.tool_use_id : part.id) === location.toolId) : [];
      if (found.length !== 1) throw new Error("PROVIDER_HISTORY_ITEM_NOT_FOUND");
      return { content: JSON.stringify(found[0]) };
    }
    const part = Array.isArray(parts) ? parts[location.index] : undefined;
    if (part?.type !== "tool_use" && part?.type !== "tool_result") throw new Error("PROVIDER_HISTORY_ITEM_NOT_FOUND");
    return { content: JSON.stringify(part) };
  } finally { cache.db.close(); }
}

/** The SDK's listed rows, with a session's queued messages placed where Claude read them. */
type ClaudeHistoryReader = (sessionUuid: string, options: GetSessionMessagesOptions, cwd?: string) => Promise<SessionMessage[]>;
const readClaudeTranscript: ClaudeHistoryReader = async (sessionUuid, options, cwd) => {
  const [listed, queued] = await Promise.all([getSessionMessages(sessionUuid, {}), cwd ? claudeQueuedMessages(sessionUuid, cwd) : []]);
  const rows = withQueuedMessages(listed, queued, sessionUuid);
  const offset = options.offset ?? 0;
  return options.limit !== undefined && options.limit > 0 ? rows.slice(offset, offset + options.limit) : offset > 0 ? rows.slice(offset) : rows;
};

/**
 * Claude records who submitted each user row in `promptSource`: `sdk` for an input the
 * owner delivered through the stream, `typed` for a person typing into Claude directly.
 * Anything else in a session the owner drives is the CLI's own bookkeeping —
 * interruption notes, model-switch records, "Continue from where you left off",
 * image-size notes, skill-loading notes, background-task notices — and is not a
 * message from anyone.
 *
 * Decided by that recorded author, never by wording. Matching wordings is what failed:
 * the first fix knew one interruption phrasing and missed the second, and real messages
 * can begin with the same bracket the markers do. Checked on 2026-09-18 across every
 * retained transcript: 593 rows in displayed owner-driven sessions carry no such
 * author, in 32 distinct texts, all machine-generated. The only real prompts without an
 * author are helper-agent tasks, which live in separate files and are never displayed.
 */
function isClaudeBookkeepingRow(row: Record<string, any>, content: unknown) {
  // A queued message is one someone submitted; Claude records no promptSource on it.
  if (row.queuedCommand === true) return false;
  if (row.type !== 'user' || row.entrypoint !== 'sdk-cli' || row.promptSource === 'sdk' || row.promptSource === 'typed') return false;
  if (typeof content === 'string') return true;
  // Tool results and attachments keep their own handling; only plain text rows qualify.
  return Array.isArray(content) && content.length > 0 && content.every(block => record(block)?.type === 'text');
}

/** Tool names by call ID, so a result whose call sits on an earlier page still names its tool. */
export function claudeToolNames(rows: readonly unknown[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const row of rows) {
    const content = record(record(row)?.message)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) if (part?.type === "tool_use" && typeof part.id === "string" && typeof part.name === "string") names.set(part.id, part.name);
  }
  return names;
}

export function claudeHistoryMessages(value: unknown, sessionUuid: string, omissions = new Set<string>(),
  toolNames?: ReadonlyMap<string, string>): ProviderHistoryMessage[] {
  const row = record(value);
  if (!row || (row.type !== "user" && row.type !== "assistant") || typeof row.uuid !== "string"
    || !row.uuid || row.session_id !== sessionUuid) {
    throw new Error("PROVIDER_HISTORY_INVALID");
  }
  if (row.parent_tool_use_id != null) return [];
  const content = record(row.message)?.content;
  if (isClaudeBookkeepingRow(row, content)) return [];
  // Sessions from the brief form version acknowledged its answer with a tool result that
  // ended the turn. It is the provider's receipt, not something anyone said.
  if (row.type === "user" && row.toolEndsTurn === true) return [];
  const timestamp = typeof row.timestamp === "string" && Number.isFinite(Date.parse(row.timestamp)) ? row.timestamp : undefined;
  // Claude Code writes some assistant rows itself and records their model as `<synthetic>`.
  // Its "No response requested." after an interrupted or superseded prompt is bookkeeping,
  // not something the agent said; a provider error it records the same way still explains
  // a failure and stays, without a fake model name. Decided by that recorded field, never wording.
  const synthetic = row.type === "assistant" && record(row.message)?.model === "<synthetic>";
  if (synthetic && row.isApiErrorMessage !== true) return [];
  const model = row.type === "assistant" && !synthetic && typeof record(row.message)?.model === "string" ? row.message.model : undefined;
  const identity = { id: row.uuid, turnId: row.uuid,
    ...(timestamp ? { createdAt: timestamp, timestampSource: "provider" as const } : {}),
    ...(model ? { model, modelSource: "provider" as const } : {}),
    ...(synthetic ? { providerNotice: true as const } : {}),
    ...(row.type === "user" ? { submissionId: row.uuid } : {}) };
  if (typeof content === "string") {
    // Same rule as the parts below: what is left after the marker, and no message at all
    // when nothing is. A user row keeps whatever it holds.
    if (row.type === "assistant") {
      const stripped = splitTurnOutcomeMarker(content).text;
      return stripped ? [{ ...identity, role: row.type, content: stripped, tool: null, phase: null }] : [];
    }
    return [{ ...identity, role: row.type, content, tool: null, phase: null }];
  }
  if (!Array.isArray(content)) throw new Error("PROVIDER_HISTORY_INVALID");
  if (content.some(part => part?.type === "text" && typeof part.text !== "string")) throw new Error("PROVIDER_HISTORY_INVALID");
  const messages: ProviderHistoryMessage[] = [];
  const text = content.filter(part => part?.type === "text").map(part => typeof part.text === "string" ? part.text : "").join("\n");
  const projected = row.type === "assistant" ? splitTurnOutcomeMarker(text).text : text;
  // An assistant row that was only the marker has nothing left to show, so it is no message;
  // the row's tool parts below still are. A user row keeps whatever it holds.
  if (content.some(part => part?.type === "text") && !(row.type === "assistant" && !projected)) messages.push({ ...identity, role: row.type,
    content: projected, tool: null, phase: null });
  for (const part of content) {
    if (part?.type === "thinking" || part?.type === "redacted_thinking" || part?.type === "text") continue;
    // The form version's answer arrived as a provider tool call; it reads as its message.
    const legacy = part?.type === "tool_use" && part.name === LEGACY_STRUCTURED_OUTPUT_TOOL ? legacyStructuredOutputMessage(part.input) : null;
    if (legacy && typeof part.id === "string" && part.id) {
      messages.push({ ...identity, id: part.id, role: "assistant", content: legacy, tool: null, phase: null });
      continue;
    }
    if (part?.type !== "tool_use" && part?.type !== "tool_result") {
      omissions.add("Non-text Claude content is not available through this history adapter.");
      continue;
    }
    const result = part.type === "tool_result";
    const id = result ? part.tool_use_id : part.id;
    if (typeof id !== "string" || !id) throw new Error("PROVIDER_HISTORY_INVALID");
    messages.push({ id: result ? `${id}:result` : id, turnId: row.uuid, role: "tool", content: JSON.stringify(part),
      // A result carries only its call's ID; name it from the call, never from the ID itself.
      tool: typeof part.name === "string" ? part.name : toolNames?.get(id) ?? "tool", phase: result ? part.is_error ? "failed" : "completed" : "requested",
      ...(timestamp ? {createdAt:timestamp,timestampSource:"provider" as const} : {}),
      ...(result ? { toolCallId: id } : {}), detailKey: encode({ sessionUuid, uuid: row.uuid, toolId: id, type: part.type }) });
  }
  return messages;
}

export async function readClaudeHistory(input: ProviderHistoryInput,
  read: ClaudeHistoryReader = readClaudeTranscript): Promise<ProviderHistoryPage> {
  validatePageInput(input);
  if (read === readClaudeTranscript) return claudeCachedPage(input);
  let offset: number;
  let rows: SessionMessage[];
  // Rows whose tool calls can name this page's results: the page itself, or the whole
  // transcript when the latest page already read it.
  let named: readonly unknown[];
  if (input.cursor !== null) {
    const location = decode(input.cursor, input.sessionUuid);
    if (!Number.isSafeInteger(location.offset) || location.offset < 1 || typeof location.anchor !== "string" || !location.anchor) {
      throw new Error("INVALID_HISTORY_REFERENCE");
    }
    offset = Math.max(0, location.offset - input.limit);
    rows = await read(input.sessionUuid, { offset, limit: location.offset - offset + 1 }, input.cwd);
    if (rows.at(-1)?.uuid !== location.anchor) throw new Error("STALE_HISTORY_CURSOR");
    rows = rows.slice(0, -1);
    named = rows;
  } else {
    const native = await read(input.sessionUuid, {}, input.cwd);
    if (!native.length) throw new Error("PROVIDER_HISTORY_UNAVAILABLE");
    offset = Math.max(0, native.length - input.limit);
    rows = native.slice(offset);
    named = native;
  }
  const omissions = new Set<string>();
  const toolNames = claudeToolNames(named);
  const messages = rows.flatMap(row => claudeHistoryMessages(row, input.sessionUuid, omissions, toolNames));
  return { messages, nextCursor: offset > 0 && rows[0]
    ? encode({ sessionUuid: input.sessionUuid, offset, anchor: rows[0].uuid }) : null,
    ...(omissions.size ? { coverage: { complete: false, omissions: [...omissions] } } : {}) };
}

export async function readClaudeHistoryDetail(input: ProviderDetailInput,
  read: ClaudeHistoryReader = readClaudeTranscript): Promise<{ content: string }> {
  if (read === readClaudeTranscript) return claudeCachedDetail(input);
  const location = decode(input.detailKey, input.sessionUuid);
  if (typeof location.uuid !== "string" || !location.uuid) throw new Error("INVALID_HISTORY_REFERENCE");
  if (location.toolId !== undefined) {
    if (typeof location.toolId !== "string" || !location.toolId
      || (location.type !== "tool_use" && location.type !== "tool_result")) throw new Error("INVALID_HISTORY_REFERENCE");
    const rows = await read(input.sessionUuid, {}, input.cwd);
    const matches = rows.filter(row => row.session_id === input.sessionUuid && row.uuid === location.uuid);
    if (matches.length !== 1) throw new Error("STALE_HISTORY_CURSOR");
    const content = record(matches[0]!.message)?.content;
    const parts = Array.isArray(content) ? content.filter(part => part?.type === location.type
      && (part.type === "tool_result" ? part.tool_use_id : part.id) === location.toolId) : [];
    if (parts.length !== 1) throw new Error("PROVIDER_HISTORY_ITEM_NOT_FOUND");
    return { content: JSON.stringify(parts[0]) };
  }
  if (!Number.isSafeInteger(location.offset) || location.offset < 0 || !Number.isSafeInteger(location.index)
    || location.index < 0 || typeof location.uuid !== "string" || !location.uuid) throw new Error("INVALID_HISTORY_REFERENCE");
  const [row] = await read(input.sessionUuid, { offset: location.offset, limit: 1 }, input.cwd);
  if (row?.session_id !== input.sessionUuid || row?.uuid !== location.uuid) throw new Error("STALE_HISTORY_CURSOR");
  const part = record(row.message)?.content?.[location.index];
  if (part?.type !== "tool_use" && part?.type !== "tool_result") throw new Error("PROVIDER_HISTORY_ITEM_NOT_FOUND");
  return { content: JSON.stringify(part) };
}

export async function forkClaudeHistory(input: {
  sessionUuid: string; cwd: string; boundary: string; interactionPolicy?: ProviderInteractionPolicy;
}, native = { read: getSessionMessages, fork: forkSession }): Promise<RunResult> {
  assertProviderForkPolicy(input.interactionPolicy);
  if (native.read === getSessionMessages) {
    const home=claudeConfigDir();
    const lock=await usesServerClaudeTranscriptArchive(home)?await acquireClaudeTranscriptLock(input.sessionUuid):null;
    try{
      try { await restoreArchivedClaudeTranscript(home, input.sessionUuid, input.cwd); }
      catch {
        throw new ProviderDispatchError({message: 'Concierge could not restore the parent Claude Code conversation from the server archive.',
          terminalConfirmed: true, toolsUsed: []});
      }
      const history = await native.read(input.sessionUuid, { dir: input.cwd });
      if (!input.boundary || !history.some(row => row.session_id === input.sessionUuid && row.uuid === input.boundary)) {
        throw new Error("PROVIDER_FORK_BOUNDARY_NOT_FOUND");
      }
      const child = await native.fork(input.sessionUuid, { dir: input.cwd, upToMessageId: input.boundary });
      if (!child.sessionId || child.sessionId === input.sessionUuid) throw new Error("PROVIDER_FORK_IDENTITY_MISMATCH");
      return { text: "Fork created.", sessionUUID: child.sessionId, providerTurnId: null, toolsUsed: [] };
    }finally{await lock?.release();}
  }
  const history = await native.read(input.sessionUuid, { dir: input.cwd });
  if (!input.boundary || !history.some(row => row.session_id === input.sessionUuid && row.uuid === input.boundary)) {
    throw new Error("PROVIDER_FORK_BOUNDARY_NOT_FOUND");
  }
  const child = await native.fork(input.sessionUuid, { dir: input.cwd, upToMessageId: input.boundary });
  if (!child.sessionId || child.sessionId === input.sessionUuid) throw new Error("PROVIDER_FORK_IDENTITY_MISMATCH");
  return { text: "Fork created.", sessionUUID: child.sessionId, providerTurnId: null, toolsUsed: [] };
}
