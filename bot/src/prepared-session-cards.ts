import {basename,isAbsolute,relative} from 'node:path';
import type {Database} from 'bun:sqlite';
import {spaceForCwd,type SessionSpace} from './session-space';
import {savedStartAt} from './saved-start-time';
import {sessionAddress} from './session-address';
import {heldRequests} from './request-standing';
import {signInHoldView,type SessionSignInHold} from './signin-hold-view';
import {sessionPresence,type SessionTiming} from './session-presence';

type SourceSession={id:number;provider_id:string;status:string;native_metadata_json:string|null;
  agent_session_uuid:string|null;binding_generation:number|null;slack_channel_id:string|null;slack_thread_ts:string|null;created_at:string;last_turn_at:string|null};
type Labels={title:string;summary:string;project:string|null};
type SourceChange={sequence:number;source_table?:string;row_key?:string;session_id?:number|null;target_session_id?:number|null};
export type SessionCard=Readonly<{id:string;title:string;titleTruncated:boolean;summary:string;summaryTruncated:boolean;
  project:string|null;projectTruncated:boolean;projectName:string|null;projectNameTruncated:boolean;projectPath:string|null;provider:string;origin:string;catalogueKind:'conversation'|'historical-evidence';
  address:string;bindingGeneration:number;runtimeThreadId:string|null;workflowId:string|null;purpose:string;mode:string;
  createdAt:string;updatedAt:string;archived:boolean;suspended:boolean;pinned:boolean;saved:boolean;
  outcome:string;space:SessionSpace;needsAttention:boolean|null;attentionCoverage:'complete'|'catching_up';
  unread:boolean;execution:string;pendingCount:number;model:string|null;reasoningEffort:string|null;
  interactionPolicy:'standard'|'consultation-only';account:string|null;accountTruncated:boolean;
  canvasObservation:{boardId:string}|null;
  timing:SessionTiming|null;cancellation:{by:string;reason:string}|null;agentName:string|null;presenceRevision:number;
  savedWork:{turnId:number;kind:'scheduled'|'banked';status:string;quietOnly:boolean;startsAt:string|null;savedAt:string|null;
    expiresAt:string|null;account:string|null;window:string|null;repeatEveryMs:number|null;
    dailyLocal:{time:string;timeZone:string|null}|null;sequence:number|null}|null;
  heldRequests:{count:number;oldestAt:string}|null;
  hold:SessionSignInHold|null;
  turnOutcome:{outcome:string;question:string|null;questionTruncated:boolean;inputId:string|null;at:string}|null;
  touch:SessionTouch;revision?:number}>;
/**
 * Whether Tejas has been in this conversation, so his own sessions can be found above the many
 * agents only talk among themselves in (his words, 2026-10-12: "Sessions I have interacted and worked
 * with, either directly in the session or through a thread, should rank above agent-to-agent
 * sessions"). Two different facts, kept apart because the lab's design pass held they must not share
 * one mark: `spokeAt`, the last time his own words reached it, typed into it or a thread reply
 * delivered to it; `requestedAt`, the last time it was sent work for a request of his, which is not
 * him talking to it.
 */
export type SessionTouch=Readonly<{spokeAt:string|null;requestedAt:string|null;rule:number}>;
/** Raised whenever the rule changes, so cards written under an older rule are rewritten in the background. 2: imported conversations of his. */
export const TOUCH_RULE=2;
type CardRow={generation:number;session_id:number;sort_ms:number;space:SessionSpace;needs_attention:number|null;
  card_json:string;revision:number};
const MAX_PAGE=40,MAX_BYTES=96*1024,MAX_CARD_BYTES=8*1024;
const iso=(value:string|null|undefined)=>value?new Date(value.includes('T')?value:value+'Z').toISOString():new Date(0).toISOString();
const preview=(value:string,maxBytes:number)=>{
  let text='',bytes=0;
  for(const character of value){const next=Buffer.byteLength(character);if(bytes+next>maxBytes)break;text+=character;bytes+=next;}
  return {text,truncated:text.length<value.length};
};

/** A read-only canonical handle computes one changed card; the prepared handle owns its index.
 * This class never imports the mutable owner ledger or a provider runtime. */
export class PreparedSessionCards {
  constructor(private readonly source:Database,private readonly prepared:Database,
    private readonly labels:(source:Database,session:SourceSession)=>Labels,
    private readonly inboxAttention?:(session:SourceSession)=>boolean|null){
    prepared.exec(`CREATE TABLE IF NOT EXISTS presentation_session_meta(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),generation INTEGER NOT NULL DEFAULT 0,
      source_head INTEGER NOT NULL DEFAULT 0,change_base INTEGER NOT NULL DEFAULT 0,ready INTEGER NOT NULL DEFAULT 0
    ); INSERT OR IGNORE INTO presentation_session_meta(singleton) VALUES(1);
    CREATE TABLE IF NOT EXISTS presentation_session_cards(
      generation INTEGER NOT NULL,session_id INTEGER NOT NULL,sort_ms INTEGER NOT NULL,
      space TEXT NOT NULL,needs_attention INTEGER,card_json TEXT NOT NULL,revision INTEGER NOT NULL,
      PRIMARY KEY(generation,session_id)
    );
    CREATE INDEX IF NOT EXISTS presentation_session_window
      ON presentation_session_cards(generation,space,sort_ms DESC,session_id DESC);
    CREATE INDEX IF NOT EXISTS presentation_session_workflow_window
      ON presentation_session_cards(generation,space,json_extract(card_json,'$.workflowId'),sort_ms DESC,session_id DESC);
    CREATE INDEX IF NOT EXISTS presentation_session_attention_window
      ON presentation_session_cards(generation,space,needs_attention,sort_ms DESC,session_id DESC);
    CREATE TABLE IF NOT EXISTS presentation_session_changes(
      change_id INTEGER PRIMARY KEY AUTOINCREMENT,generation INTEGER NOT NULL,session_id INTEGER NOT NULL,
      before_json TEXT,after_json TEXT,before_space TEXT,after_space TEXT,
      before_revision INTEGER,source_sequence INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS presentation_session_changes_page
      ON presentation_session_changes(generation,change_id);
    CREATE INDEX IF NOT EXISTS presentation_session_changes_before_space
      ON presentation_session_changes(generation,before_space,change_id);
    CREATE INDEX IF NOT EXISTS presentation_session_changes_after_space
      ON presentation_session_changes(generation,after_space,change_id);`);
  }
  beginRebuild(generation:number){
    this.prepared.query('DELETE FROM presentation_session_cards WHERE generation=?').run(generation);
    this.prepared.query('DELETE FROM presentation_session_changes WHERE generation=?').run(generation);
  }
  /** Finite batches let the worker yield between pages; the owner keeps serving the old generation. */
  rebuildPage(generation:number,afterSessionId:number,limit=100):{lastId:number;hasMore:boolean}{
    const rows=this.source.query('SELECT * FROM sessions WHERE id>? ORDER BY id LIMIT ?').all(afterSessionId,limit+1) as SourceSession[];
    for(const row of rows.slice(0,limit))this.write(generation,row.id,0,false);
    return {lastId:rows[Math.min(rows.length,limit)-1]?.id??afterSessionId,hasMore:rows.length>limit};
  }
  /** Call inside the worker's checkpoint transaction, after the canonical change page. */
  apply(generation:number,changes:readonly SourceChange[],attentionChangedSessionIds:readonly number[]=[]):void{
    const changed=new Map<number,number>();
    for(const change of changes){
      if(change.source_table==='turns'||change.source_table==='sessions')for(const id of [change.session_id,change.target_session_id])
        if(Number.isSafeInteger(id)&&Number(id)>0)changed.set(Number(id),Math.max(changed.get(Number(id))??0,change.sequence));
      if(change.source_table==='sessions'&&/^\d+$/.test(change.row_key??'')){
        const id=Number(change.row_key);changed.set(id,Math.max(changed.get(id)??0,change.sequence));
      }
    }
    for(const id of attentionChangedSessionIds)if(Number.isSafeInteger(id)&&id>0)
      changed.set(id,Math.max(changed.get(id)??0,changes.at(-1)?.sequence??0));
    for(const [id,sequence] of changed)this.write(generation,id,sequence,true);
  }
  /**
   * Cards written before `touch` or the shared presence record existed get them in small pages, once per worker process, so the
   * sidebar learns which sessions are his without a full rebuild of the presentation store.
   * Answers whether any card still lacks it.
   */
  backfillTouch(generation:number,sourceSequence:number,limit=40):boolean{
    // Cards written before the shared presence record (no presenceRevision) are rewritten the same
    // way, so an idle session's sidebar card carries the record without waiting for its next change.
    const rows=this.prepared.query(`SELECT session_id FROM presentation_session_cards WHERE generation=?
      AND (json_extract(card_json,'$.touch.rule') IS NOT ? OR json_extract(card_json,'$.presenceRevision') IS NULL
        OR json_type(card_json,'$.cancellation') IS NULL) LIMIT ?`)
      .all(generation,TOUCH_RULE,limit) as {session_id:number}[];
    for(const row of rows)this.write(generation,row.session_id,sourceSequence,true);
    return rows.length===limit;
  }
  activate(generation:number,sourceHead:number){
    const changeBase=(this.prepared.query('SELECT COALESCE(MAX(change_id),0) AS n FROM presentation_session_changes WHERE generation=?')
      .get(generation) as {n:number}).n;
    this.prepared.query('UPDATE presentation_session_meta SET generation=?,source_head=?,change_base=?,ready=1 WHERE singleton=1')
      .run(generation,sourceHead,changeBase);
  }
  checkpoint(generation:number,sourceHead:number){
    this.prepared.query('UPDATE presentation_session_meta SET source_head=? WHERE singleton=1 AND generation=? AND ready=1')
      .run(sourceHead,generation);
  }
  private write(generation:number,sessionId:number,sourceSequence:number,trackChange:boolean){
    const previous=this.prepared.query('SELECT card_json,revision FROM presentation_session_cards WHERE generation=? AND session_id=?')
      .get(generation,sessionId) as {card_json:string;revision:number}|null;
    const session=this.source.query('SELECT * FROM sessions WHERE id=?').get(sessionId) as SourceSession|null;
    if(!session){
      this.prepared.query('DELETE FROM presentation_session_cards WHERE generation=? AND session_id=?').run(generation,sessionId);
      if(trackChange&&previous)this.change(generation,sessionId,previous.card_json,null,previous.revision,sourceSequence);
      return;
    }
    const meta=JSON.parse(session.native_metadata_json||'{}');
    const labels=this.labels(this.source,session);
    const title=preview(labels.title,480),summary=preview(labels.summary,1200),project=labels.project?preview(labels.project,600):null;
    // The same presence rule the owner's full view uses (`session-presence.ts`): one derivation of
    // who the agent is and what it is doing, so the sidebar and the session page cannot disagree.
    const {presence,facts:{queued}}=sessionPresence(this.source,session,meta);
    const saved=this.source.query(`SELECT id,saved_kind,status,saved_quiet_only,dispatch_failure_class,dispatch_next_attempt_ms,
      saved_at_ms,saved_expires_at_ms,saved_account,saved_window,saved_repeat_ms,saved_sequence,saved_daily_time,saved_time_zone FROM turns
      WHERE session_id=? AND saved_kind IS NOT NULL AND status='queued' ORDER BY id DESC LIMIT 1`).get(sessionId) as
      {id:number;saved_kind:'scheduled'|'banked';status:string;saved_quiet_only:number;dispatch_failure_class:string|null;dispatch_next_attempt_ms:number|null;
       saved_at_ms:number|null;saved_expires_at_ms:number|null;saved_account:string|null;saved_window:string|null;saved_repeat_ms:number|null;saved_sequence:number|null;
       saved_daily_time:string|null;saved_time_zone:string|null}|null;
    const inboxAttention=meta.inbox?this.inboxAttention?.(session)??null:null;
    const needsAttention=meta.inbox?inboxAttention:Array.isArray(meta.needs)
      ?meta.needs.some((need:{generation?:number})=>(need.generation??0)>(meta.dismissedGeneration??0)):false;
    const origin=meta.origin??'native';
    const account=session.provider_id==='claude-code'&&typeof meta.claudeAccount==='string'?preview(meta.claudeAccount,240):null;
    const question=typeof meta.turnOutcome?.question==='string'?preview(meta.turnOutcome.question,512):null;
    const touch=sessionTouch(this.source,sessionId,meta,session.last_turn_at??session.created_at);
    const projectName=labels.project?preview(basename(labels.project.replace(/\/+$/,'')),255):null;
    const projectPath=typeof meta.projectPath==='string'?meta.projectPath
      :typeof meta.project==='string'&&typeof meta.cwd==='string'&&isAbsolute(meta.project)&&isAbsolute(meta.cwd)&&meta.cwd.startsWith(`${meta.project.replace(/\/+$/,'')}/`)
        ?relative(meta.project,meta.cwd):'';
    const card:SessionCard={id:`concierge:${sessionId}`,address:sessionAddress(session),bindingGeneration:session.binding_generation??1,
      runtimeThreadId:session.agent_session_uuid,workflowId:typeof meta.workflowId==='string'?meta.workflowId:null,
      purpose:meta.purpose??'chat',mode:meta.purpose??'chat',title:title.text,titleTruncated:title.truncated,
      summary:summary.text,summaryTruncated:summary.truncated,project:project?.text??null,projectTruncated:project?.truncated??false,projectName:projectName?.text??null,projectNameTruncated:projectName?.truncated??false,
      projectPath:projectPath?preview(projectPath,600).text:'',
      provider:session.provider_id,origin,catalogueKind:origin==='imported'&&!meta.nativeBinding?'historical-evidence':'conversation',
      createdAt:iso(session.created_at),updatedAt:iso(session.last_turn_at??session.created_at),
      archived:session.status==='archived',suspended:meta.suspended??false,pinned:meta.pinned??false,saved:meta.saved??false,
      outcome:meta.outcome??'open',space:spaceForCwd(meta.cwd),needsAttention,attentionCoverage:needsAttention===null?'catching_up':'complete',
      unread:(meta.generation??0)>(meta.readGeneration??0),execution:presence.execution,pendingCount:queued,
      interactionPolicy:meta.interactionPolicy==='consultation-only'?'consultation-only':'standard',
      canvasObservation:meta.canvasObservation?{boardId:meta.canvasBoardId??''}:null,
      account:account?.text??null,accountTruncated:account?.truncated??false,
      timing:presence.timing,cancellation:presence.cancellation,agentName:presence.agentName,presenceRevision:presence.presenceRevision,
      savedWork:saved?{turnId:saved.id,kind:saved.saved_kind,status:saved.status,quietOnly:saved.saved_quiet_only===1,startsAt:savedStartAt(saved),
        savedAt:saved.saved_at_ms?new Date(saved.saved_at_ms).toISOString():null,
        expiresAt:saved.saved_expires_at_ms?new Date(saved.saved_expires_at_ms).toISOString():null,
        account:saved.saved_account,window:saved.saved_window,repeatEveryMs:saved.saved_repeat_ms,
        dailyLocal:saved.saved_daily_time?{time:saved.saved_daily_time,timeZone:saved.saved_time_zone}:null,sequence:saved.saved_sequence}:null,
      heldRequests:heldRequests(this.source,sessionId),
      hold:signInHoldView(this.source,sessionId,session.provider_id,Date.now()),
      model:presence.model?preview(presence.model,120).text:null,
      reasoningEffort:presence.reasoningEffort?preview(presence.reasoningEffort,80).text:null,
      turnOutcome:meta.turnOutcome&&typeof meta.turnOutcome.at==='string'
        ?{outcome:meta.turnOutcome.outcome,inputId:meta.turnOutcome.inputId??null,at:meta.turnOutcome.at,
          question:question?.text??null,questionTruncated:question?.truncated??false}:null,touch};
    // An unchanged presence keeps the revision it was first seen at, so a session whose journal
    // moves without changing what is shown writes no new card change. A newer full view still
    // orders after it, and every presence change is a new card with the current revision.
    const prior=previous?JSON.parse(previous.card_json) as Partial<SessionCard>:null;
    const samePresence=!!prior&&typeof prior.presenceRevision==='number'&&prior.execution===card.execution&&prior.agentName===card.agentName
      &&prior.provider===card.provider&&prior.model===card.model&&prior.reasoningEffort===card.reasoningEffort
      &&JSON.stringify(prior.timing)===JSON.stringify(card.timing)&&JSON.stringify(prior.cancellation)===JSON.stringify(card.cancellation)
      // A hold starting, ending or changing its next step is a new card he must see.
      &&JSON.stringify(prior.hold??null)===JSON.stringify(card.hold);
    const encoded=JSON.stringify(samePresence?{...card,presenceRevision:prior!.presenceRevision}:card);
    if(Buffer.byteLength(encoded)>MAX_CARD_BYTES)throw new Error('SESSION_CARD_EXCEEDS_PREPARED_RECORD_BOUND');
    if(previous?.card_json===encoded)return;
    const sortMs=Date.parse(card.updatedAt);
    this.prepared.query(`INSERT INTO presentation_session_cards
      (generation,session_id,sort_ms,space,needs_attention,card_json,revision)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(generation,session_id) DO UPDATE SET
      sort_ms=excluded.sort_ms,space=excluded.space,needs_attention=excluded.needs_attention,
      card_json=excluded.card_json,revision=excluded.revision`).run(
      generation,sessionId,Number.isFinite(sortMs)?sortMs:0,card.space,needsAttention===null?null:Number(needsAttention),encoded,sourceSequence);
    if(trackChange)this.change(generation,sessionId,previous?.card_json??null,encoded,previous?.revision??null,sourceSequence);
  }
  private change(generation:number,sessionId:number,before:string|null,after:string|null,beforeRevision:number|null,sourceSequence:number){
    const beforeSpace=before?(JSON.parse(before) as SessionCard).space:null;
    const afterSpace=after?(JSON.parse(after) as SessionCard).space:null;
    this.prepared.query(`INSERT INTO presentation_session_changes
      (generation,session_id,before_json,after_json,before_space,after_space,before_revision,source_sequence)
      VALUES(?,?,?,?,?,?,?,?)`).run(generation,sessionId,before,after,beforeSpace,afterSpace,beforeRevision,sourceSequence);
  }
}

type WindowCursor={v:1;g:number;h:number;sort:number;id:number;space:SessionSpace;attention:boolean;workflowId:string|null};
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');
const decode=<T>(value:string):T|null=>{try{
  return value.length<=512&&/^[A-Za-z0-9_-]+$/.test(value)?JSON.parse(Buffer.from(value,'base64url').toString('utf8')) as T:null;
}catch{return null;}};
export type SessionWindow={cards:SessionCard[];nextCursor:string|null;asOf:string;
  coverage:{complete:boolean;code?:'presentation_indexing'|'reset'|'attention_catching_up'|'catching_up';appliedSequence:number}};
export function readPreparedSessionWindow(database:Database,options:{space:SessionSpace;needsAttention?:boolean;workflowId?:string|null;cursor?:string|null;limit?:number;canonicalHead:number}):SessionWindow{
  const limit=Math.min(MAX_PAGE,Math.max(1,options.limit??20));
  return database.transaction(()=>{
    const meta=database.query('SELECT generation,source_head,change_base,ready FROM presentation_session_meta WHERE singleton=1')
      .get() as {generation:number;source_head:number;change_base:number;ready:number}|null;
    if(!meta?.ready)return {cards:[],nextCursor:null,asOf:'',coverage:{complete:false,code:'presentation_indexing',appliedSequence:meta?.source_head??0}};
    const head=(database.query('SELECT COALESCE(MAX(change_id),?) AS n FROM presentation_session_changes WHERE generation=?')
      .get(meta.change_base,meta.generation) as {n:number}).n;
    const position=options.cursor?decode<WindowCursor>(options.cursor):null;
    if(options.cursor&&(!position||position.v!==1||position.g!==meta.generation||position.space!==options.space||
      position.attention!==!!options.needsAttention||(position.workflowId??null)!==(options.workflowId??null)||!Number.isSafeInteger(position.h)||position.h>head||
      position.h<meta.change_base||!Number.isSafeInteger(position.id)||!Number.isFinite(position.sort)))
      return {cards:[],nextCursor:null,asOf:encode({v:1,g:meta.generation,h:head,space:options.space}),coverage:{complete:false,code:'reset',appliedSequence:meta.source_head}};
    const workflow=options.workflowId??null;
    const rows=database.query(`SELECT session_id,sort_ms,card_json,revision FROM presentation_session_cards WHERE generation=? AND space=?
      ${workflow!==null?"AND json_extract(card_json,'$.workflowId')=?":''}
      ${options.needsAttention?'AND needs_attention=1':''}
      AND (sort_ms,session_id)<(?,?)
      ORDER BY sort_ms DESC,session_id DESC LIMIT ?`).all(meta.generation,options.space,...(workflow!==null?[workflow]:[]),
        position?.sort??Number.MAX_SAFE_INTEGER,position?.id??Number.MAX_SAFE_INTEGER,limit+1) as CardRow[];
    const cards:SessionCard[]=[];let bytes=0;
    for(const row of rows.slice(0,limit)){
      const size=Buffer.byteLength(row.card_json);
      if(bytes+size>MAX_BYTES)break;
      cards.push({...JSON.parse(row.card_json),revision:row.revision});bytes+=size;
    }
    const last=rows[cards.length-1];
    const hasMore=rows.length>cards.length;
    const attentionUnknown=!!options.needsAttention&&!!database.query(`SELECT 1 FROM presentation_session_cards
      WHERE generation=? AND space=? AND needs_attention IS NULL LIMIT 1`).get(meta.generation,options.space);
    return {cards,nextCursor:hasMore&&last?encode({v:1,g:meta.generation,h:position?.h??head,sort:last.sort_ms,id:last.session_id,
      space:options.space,attention:!!options.needsAttention,workflowId:workflow} satisfies WindowCursor):null,
      asOf:encode({v:1,g:meta.generation,h:position?.h??head,space:options.space}),
      coverage:attentionUnknown?{complete:false,code:'attention_catching_up',appliedSequence:meta.source_head}:
        meta.source_head<options.canonicalHead?{complete:false,code:'catching_up',appliedSequence:meta.source_head}:
        {complete:true,appliedSequence:meta.source_head}};
  })();
}

export function readPreparedSessionChanges(database:Database,cursor:string,space:SessionSpace,canonicalHead:number,limit=20){
  return database.transaction(()=>{
  const pageLimit=Math.min(MAX_PAGE,Math.max(1,limit));
  const position=decode<{v:1;g:number;h:number;space:SessionSpace}>(cursor);
  const meta=database.query('SELECT generation,source_head,change_base,ready FROM presentation_session_meta WHERE singleton=1')
    .get() as {generation:number;source_head:number;change_base:number;ready:number}|null;
  if(!meta?.ready||!position||position.v!==1||position.g!==meta.generation||position.space!==space||
    !Number.isSafeInteger(position.h)||position.h<0)
    return {changes:[],nextCursor:null,asOf:'',coverage:{complete:false,code:'reset',appliedSequence:meta?.source_head??0}};
  const head=(database.query('SELECT COALESCE(MAX(change_id),?) AS n FROM presentation_session_changes WHERE generation=?')
    .get(meta.change_base,meta.generation) as {n:number}).n;
  const floor=(database.query('SELECT MIN(change_id) AS n FROM presentation_session_changes WHERE generation=?')
    .get(meta.generation) as {n:number|null}).n;
  if(position.h>head||position.h<meta.change_base||(floor!==null&&position.h<floor-1))
    return {changes:[],nextCursor:null,asOf:encode({v:1,g:meta.generation,h:head,space}),coverage:{complete:false,code:'reset',appliedSequence:meta.source_head}};
  type ChangeRow={change_id:number;session_id:number;before_json:string|null;after_json:string|null;
    before_revision:number|null;source_sequence:number};
  const before=database.query(`SELECT change_id,session_id,before_json,after_json,before_revision,source_sequence
    FROM presentation_session_changes INDEXED BY presentation_session_changes_before_space WHERE generation=? AND before_space=? AND change_id>? AND change_id<=?
    ORDER BY change_id LIMIT ?`).all(meta.generation,space,position.h,head,pageLimit+1) as ChangeRow[];
  const after=database.query(`SELECT change_id,session_id,before_json,after_json,before_revision,source_sequence
    FROM presentation_session_changes INDEXED BY presentation_session_changes_after_space WHERE generation=? AND after_space=? AND change_id>? AND change_id<=?
    ORDER BY change_id LIMIT ?`).all(meta.generation,space,position.h,head,pageLimit+1) as ChangeRow[];
  const rows=[...new Map([...before,...after].map(row=>[row.change_id,row])).values()]
    .sort((a,b)=>a.change_id-b.change_id).slice(0,pageLimit+1);
  const changes=[] as {revision:number;sourceSequence:number;id:string;before:SessionCard|null;after:SessionCard|null}[];let bytes=0;
  for(const row of rows.slice(0,pageLimit)){
    const size=Buffer.byteLength(row.before_json??'')+Buffer.byteLength(row.after_json??'');
    if(bytes+size>MAX_BYTES)break;
    changes.push({revision:row.change_id,sourceSequence:row.source_sequence,id:`concierge:${row.session_id}`,
      before:row.before_json?{...JSON.parse(row.before_json),revision:row.before_revision}:null,
      after:row.after_json?{...JSON.parse(row.after_json),revision:row.source_sequence}:null});bytes+=size;
  }
  const more=rows.length>changes.length;
  const applied=changes.at(-1)?.revision??position.h;
  return {changes,nextCursor:more?encode({v:1,g:meta.generation,h:applied,space}):null,
    asOf:encode({v:1,g:meta.generation,h:more?applied:head,space}),coverage:meta.source_head<canonicalHead
      ?{complete:false,code:'catching_up',appliedSequence:meta.source_head}:{complete:true,appliedSequence:meta.source_head}};
  })();
}

const touchIso=(value:string|number|null|undefined)=>value===null||value===undefined?null
  :typeof value==='number'?new Date(value).toISOString():iso(value);
/** Indexed by session (session_inputs_session_kind, session_communication_lab_target): a card write stays a few seeks. */
/**
 * An imported conversation has no Concierge inputs: its turns were typed elsewhere. His ChatGPT
 * account's conversations are his; a Claude Code transcript is his when it is a main session
 * (not a branch, which is how agent-team members and side chains arrive) whose opening is not an
 * agent envelope such as `<teammate-message …>`. Codex imports stay unmarked: agents run `codex exec`
 * as often as he does and the import does not say which.
 */
function importedByHim(meta:{origin?:string;title?:string;canvasObservation?:boolean;source?:{provider?:string;id?:string;title?:string}}|null|undefined){
  if(meta?.origin!=='imported'||!meta.source)return false;
  if(meta.source.provider==='chatgpt')return true;
  if(meta.source.provider!=='claude-code')return false;
  const title=String(meta.source.title??meta.title??'').trim();
  return String(meta.source.id??'').startsWith('["native"')&&!!title&&!title.startsWith('<');
}
export function sessionTouch(source:Database,sessionId:number,meta?:Parameters<typeof importedByHim>[0],lastAt?:string|null):SessionTouch{
  if(meta?.canvasObservation){
    const speech=source.query(`SELECT MAX(created_at) AS at FROM session_owner_events
      WHERE session_id=? AND kind='message' AND event_id LIKE 'canvas-observation:%'
      AND json_extract(payload_json,'$.message.role')='user'`).get(sessionId) as {at:string|null};
    return {spokeAt:touchIso(speech.at),requestedAt:null,rule:TOUCH_RULE};
  }
  const spoke=source.query(`SELECT MAX(created_at) AS at FROM session_inputs input
    WHERE session_id=? AND kind IN ('input','create','request','fork') AND origin='human'
      AND NOT EXISTS(SELECT 1 FROM session_input_author_corrections fix WHERE fix.input_id=input.id)`).get(sessionId) as {at:string|null};
  const forwarded=source.query(`SELECT MAX(created_at_ms) AS at FROM session_communication_requests
    WHERE target_session_id=? AND action_id LIKE 'forward:%'`).get(sessionId) as {at:number|null};
  const requested=source.query(`SELECT MAX(request.created_at_ms) AS at FROM session_communication_requests request
    JOIN session_inputs his ON his.id=request.source_input_id AND his.origin='human'
    WHERE request.target_session_id=? AND request.action_id NOT LIKE 'forward:%'`).get(sessionId) as {at:number|null};
  const spokeAt=[touchIso(spoke.at),touchIso(forwarded.at),importedByHim(meta)?touchIso(lastAt??null):null].filter((value):value is string=>!!value).sort().at(-1)??null;
  return {spokeAt,requestedAt:touchIso(requested.at),rule:TOUCH_RULE};
}
