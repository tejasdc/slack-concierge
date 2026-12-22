import {PresentationWorkerObservation} from "./presentation-worker-observation";
import {writeLogLine} from './log';
import {Database} from 'bun:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {INBOX_DIALOGUE_VISIBILITY_VERSION,inboxDialogueInputJoins,inboxVisibilityReady,privateServiceDialogueSql} from './inbox-service-notice';
import {canceledRequestNotice,inboxRootResolver,sourceMessagePage} from './presentation-message-source';
import {PreparedSearchIndex} from './prepared-search';
import {installThreadText,writeThreadText,threadMessageText,backfillThreadText} from './prepared-thread-text';
import {PreparedSearchUpkeep} from './prepared-search-upkeep';
import {sessionCatalogueLabels} from './session-labels';
import {preparedInboxDisplay} from './presentation-inbox-display';
import {routedTurnResultSql} from './inbox-routing-result';
import {answeredByPostResultSql} from './inbox-posted-result';
import {unrequestedProgressPostSql} from './inbox-progress-post';
import {PreparedSessionCards} from './prepared-session-cards';
import {PreparedReceipts} from './prepared-receipts';
import {PreparedTopics} from './prepared-topics';
import {PreparedAreas} from './prepared-areas';
import {PreparedLabRequests} from './prepared-lab-requests';
import {CURRENT_INBOX_ID_SQL} from './inbox-lineage-sql';
import {postIsCollapsed} from './inbox-collapse-visibility';
import {postsForRequestSql,type RequestPost} from './request-posts-sql';

const directory=process.env.CONCIERGE_STATE_DIR;
if(!directory)throw new Error('Presentation worker requires CONCIERGE_STATE_DIR.');
const stateDir=realpathSync(directory);
const source=new Database(join(stateDir,'state.db'),{readonly:true});
source.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000');
const prepared=new Database(join(stateDir,'presentation.db'),{create:true});
const preparedPath=join(stateDir,'presentation.db');
prepared.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL');
const schemaStarted=performance.now();
writeLogLine('info',JSON.stringify({event:'presentation_worker_schema',phase:'starting',worker_pid:process.pid}));
// One atomic schema install avoids a durable commit per DDL statement on cold starts.
const {search,cards,receipts,topics,areas,labRequests}=prepared.transaction(()=>{
  prepared.exec(`
    CREATE TABLE IF NOT EXISTS presentation_message_meta(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),generation INTEGER NOT NULL,
      event_watermark INTEGER NOT NULL,source_head INTEGER NOT NULL,ready INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO presentation_message_meta(singleton,generation,event_watermark,source_head,ready) VALUES(1,0,0,0,0);
    CREATE TABLE IF NOT EXISTS presentation_worker_lease(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),token TEXT,heartbeat_ms INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO presentation_worker_lease(singleton) VALUES(1);
    CREATE TABLE IF NOT EXISTS presentation_messages(
      generation INTEGER NOT NULL,session_id INTEGER NOT NULL,root_input_id TEXT NOT NULL,
      topic_id TEXT,event_sequence INTEGER NOT NULL,message_id TEXT NOT NULL,input_id TEXT NOT NULL,created_at TEXT NOT NULL,
      entry_kind TEXT NOT NULL DEFAULT 'other',
      PRIMARY KEY(generation,event_sequence)
    );
    CREATE TABLE IF NOT EXISTS presentation_message_root_work(
      generation INTEGER NOT NULL,root_input_id TEXT NOT NULL,after_sequence INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(generation,root_input_id)
    );
    CREATE TABLE IF NOT EXISTS presentation_inbox_lineage_work(
      generation INTEGER PRIMARY KEY,phase TEXT NOT NULL DEFAULT 'messages',
      message_after INTEGER NOT NULL DEFAULT 0,root_after TEXT NOT NULL DEFAULT '',
      examined INTEGER NOT NULL DEFAULT 0,moved INTEGER NOT NULL DEFAULT 0,topics_updated INTEGER NOT NULL DEFAULT 0,
      pages INTEGER NOT NULL DEFAULT 0,root_summaries_examined INTEGER NOT NULL DEFAULT 0,
      orphan_roots_removed INTEGER NOT NULL DEFAULT 0,root_pages INTEGER NOT NULL DEFAULT 0,started_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS presentation_messages_root_page
      ON presentation_messages(generation,session_id,root_input_id,event_sequence DESC);
    CREATE INDEX IF NOT EXISTS presentation_messages_global_root_page
      ON presentation_messages(generation,root_input_id,event_sequence);
    CREATE INDEX IF NOT EXISTS presentation_messages_topic_page
      ON presentation_messages(generation,topic_id,event_sequence DESC);
    CREATE INDEX IF NOT EXISTS presentation_messages_topic_identity
      ON presentation_messages(generation,topic_id,message_id,event_sequence DESC);
    CREATE INDEX IF NOT EXISTS presentation_messages_input
      ON presentation_messages(generation,session_id,input_id,event_sequence);
    CREATE INDEX IF NOT EXISTS presentation_messages_global_id
      ON presentation_messages(generation,message_id,event_sequence);
    CREATE INDEX IF NOT EXISTS presentation_messages_return_input
      ON presentation_messages(generation,input_id,event_sequence);
    CREATE UNIQUE INDEX IF NOT EXISTS presentation_messages_exact
      ON presentation_messages(generation,session_id,message_id);
    CREATE TABLE IF NOT EXISTS presentation_message_display(
      generation INTEGER NOT NULL,event_sequence INTEGER NOT NULL,display_json TEXT NOT NULL,
      PRIMARY KEY(generation,event_sequence)
    );
    CREATE TABLE IF NOT EXISTS presentation_message_detail_chunks(
      generation INTEGER NOT NULL,event_sequence INTEGER NOT NULL,part INTEGER NOT NULL,content TEXT NOT NULL,
      digest TEXT NOT NULL,
      PRIMARY KEY(generation,event_sequence,part)
    );
    CREATE TABLE IF NOT EXISTS presentation_topic_events(
      generation INTEGER NOT NULL,topic_id TEXT NOT NULL,event_sequence INTEGER NOT NULL,
      session_id INTEGER NOT NULL,event_id TEXT NOT NULL,PRIMARY KEY(generation,event_sequence)
    );
    CREATE INDEX IF NOT EXISTS presentation_topic_events_page
      ON presentation_topic_events(generation,topic_id,event_sequence DESC);
    CREATE TABLE IF NOT EXISTS presentation_owner_messages(
      generation INTEGER NOT NULL,session_id INTEGER NOT NULL,message_id TEXT NOT NULL,
      first_sequence INTEGER NOT NULL,last_sequence INTEGER NOT NULL,
      PRIMARY KEY(generation,session_id,message_id)
    );
    CREATE INDEX IF NOT EXISTS presentation_owner_messages_page
      ON presentation_owner_messages(generation,session_id,first_sequence DESC);
    CREATE TABLE IF NOT EXISTS presentation_owner_message_versions(
      generation INTEGER NOT NULL,session_id INTEGER NOT NULL,message_id TEXT NOT NULL,
      event_sequence INTEGER NOT NULL,event_id TEXT NOT NULL,
      PRIMARY KEY(generation,session_id,message_id,event_sequence)
    );
    CREATE INDEX IF NOT EXISTS presentation_owner_versions_delta
      ON presentation_owner_message_versions(generation,session_id,event_sequence);`);
  const hadEntryKind=(prepared.query('PRAGMA table_info(presentation_messages)').all() as {name:string}[])
    .some(column=>column.name==='entry_kind');
  if(!hadEntryKind){
    prepared.exec("ALTER TABLE presentation_messages ADD COLUMN entry_kind TEXT NOT NULL DEFAULT 'other'");
    prepared.query('UPDATE presentation_message_meta SET ready=0 WHERE singleton=1').run();
  }
  const hadRequestRoots=(prepared.query('PRAGMA table_info(presentation_message_meta)').all() as {name:string}[])
    .some(column=>column.name==='request_roots_version');
  if(!hadRequestRoots)prepared.exec('ALTER TABLE presentation_message_meta ADD COLUMN request_roots_version INTEGER NOT NULL DEFAULT 0');
  const hadAnswerClosures=(prepared.query('PRAGMA table_info(presentation_message_meta)').all() as {name:string}[])
    .some(column=>column.name==='answer_closures_version');
  if(!hadAnswerClosures)prepared.exec('ALTER TABLE presentation_message_meta ADD COLUMN answer_closures_version INTEGER NOT NULL DEFAULT 0');
  const hadMarkedReplyRoots=(prepared.query('PRAGMA table_info(presentation_message_meta)').all() as {name:string}[])
    .some(column=>column.name==='marked_reply_roots_version');
  if(!hadMarkedReplyRoots)
    prepared.exec('ALTER TABLE presentation_message_meta ADD COLUMN marked_reply_roots_version INTEGER NOT NULL DEFAULT 0');
  const hadAgentRequestVisibility=(prepared.query('PRAGMA table_info(presentation_message_meta)').all() as {name:string}[])
    .some(column=>column.name==='agent_request_visibility_version');
  if(!hadAgentRequestVisibility)
    prepared.exec('ALTER TABLE presentation_message_meta ADD COLUMN agent_request_visibility_version INTEGER NOT NULL DEFAULT 0');
  const hadRoutingResultVisibility=(prepared.query('PRAGMA table_info(presentation_message_meta)').all() as {name:string}[])
    .some(column=>column.name==='routing_result_visibility_version');
  if(!hadRoutingResultVisibility)
    prepared.exec('ALTER TABLE presentation_message_meta ADD COLUMN routing_result_visibility_version INTEGER NOT NULL DEFAULT 0');
  if(!prepared.query("SELECT 1 FROM pragma_table_info('presentation_message_meta') WHERE name='dialogue_visibility_source_head'").get())
    prepared.exec("ALTER TABLE presentation_message_meta ADD COLUMN dialogue_visibility_source_head INTEGER NOT NULL DEFAULT -1");
  if(!prepared.query("SELECT 1 FROM pragma_table_info('presentation_messages') WHERE name='dialogue_visibility_version'").get())
    prepared.exec("ALTER TABLE presentation_messages ADD COLUMN dialogue_visibility_version INTEGER NOT NULL DEFAULT 0");
  // A prior release can insert rows after rollback without checkpointing. Invalidate
  // visibility in the same commit, even if it is interrupted immediately afterward.
  prepared.exec(`CREATE TRIGGER IF NOT EXISTS presentation_dialogue_visibility_legacy_insert
    AFTER INSERT ON presentation_messages WHEN new.dialogue_visibility_version<${INBOX_DIALOGUE_VISIBILITY_VERSION}
      AND new.generation=(SELECT generation FROM presentation_message_meta WHERE singleton=1)
    BEGIN UPDATE presentation_message_meta SET dialogue_visibility_source_head=-1 WHERE singleton=1; END;`);
  const hadDuplicateVisibility=(prepared.query('PRAGMA table_info(presentation_message_meta)').all() as {name:string}[])
    .some(column=>column.name==='duplicate_visibility_version');
  if(!hadDuplicateVisibility)
    prepared.exec('ALTER TABLE presentation_message_meta ADD COLUMN duplicate_visibility_version INTEGER NOT NULL DEFAULT 0');
  const hadThreadTime=(prepared.query('PRAGMA table_info(presentation_message_meta)').all() as {name:string}[])
    .some(column=>column.name==='thread_time_version');
  if(!hadThreadTime)
    prepared.exec('ALTER TABLE presentation_message_meta ADD COLUMN thread_time_version INTEGER NOT NULL DEFAULT 0');
  if(!(prepared.query('PRAGMA table_info(presentation_message_meta)').all() as {name:string}[])
    .some(column=>column.name==='inbox_lineage_roots_version'))
    prepared.exec('ALTER TABLE presentation_message_meta ADD COLUMN inbox_lineage_roots_version INTEGER NOT NULL DEFAULT 0');
  // A lineage upgrade builds into the next generation. Keep the complete active generation readable
  // until that shadow generation is atomically activated, including after an interrupted upgrade.
  const markedReplyState=prepared.query(`SELECT generation,ready,marked_reply_roots_version AS version
    FROM presentation_message_meta WHERE singleton=1`).get() as {generation:number;ready:number;version:number};
  if(markedReplyState.generation>0&&!markedReplyState.ready&&markedReplyState.version===0)
    prepared.query('UPDATE presentation_message_meta SET ready=1 WHERE singleton=1').run();
  prepared.exec(`CREATE INDEX IF NOT EXISTS presentation_messages_root_kind_latest
    ON presentation_messages(generation,root_input_id,entry_kind,event_sequence DESC);`);
  const search=new PreparedSearchIndex(prepared);
  installThreadText(prepared);
  const cards=new PreparedSessionCards(source,prepared,(db,row)=>sessionCatalogueLabels(db,
    {...row,native_metadata_json:row.native_metadata_json??'{}'}));
  const receipts=new PreparedReceipts(source,prepared);
  const topics=new PreparedTopics(source,prepared);
  const areas=new PreparedAreas(source,prepared);
  const labRequests=new PreparedLabRequests(source,prepared);
  return {search,cards,receipts,topics,areas,labRequests};
}).immediate();
writeLogLine('info',JSON.stringify({event:'presentation_worker_schema',phase:'ready',worker_pid:process.pid,
  elapsed_ms:Math.round(performance.now()-schemaStarted)}));
const leaseToken=randomUUID();
const leaseTimeoutMs=10_000;
function claimLease():boolean {
  const now=Date.now();
  return prepared.query(`UPDATE presentation_worker_lease SET token=?,heartbeat_ms=?
    WHERE singleton=1 AND (token IS NULL OR token=? OR heartbeat_ms<?)`)
    .run(leaseToken,now,leaseToken,now-leaseTimeoutMs).changes===1;
}
/** Called inside each prepared write transaction. A former owner cannot publish after takeover. */
function keepLease() {
  if(prepared.query('UPDATE presentation_worker_lease SET heartbeat_ms=? WHERE singleton=1 AND token=?')
    .run(Date.now(),leaseToken).changes!==1)throw new Error('PRESENTATION_LEASE_LOST');
}
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
// The installed worker bundles every receipt dependency. Its digest therefore changes whenever
// receipt classification or wording changes, without a second version number to remember.
const receiptProjectionRevision=hash(readFileSync(realpathSync(process.argv[1])).toString('base64'));
const stable=(value:unknown):string=>JSON.stringify((function order(item:any):any{
  return Array.isArray(item)?item.map(order):item&&typeof item==='object'
    ?Object.fromEntries(Object.keys(item).sort().filter(key=>item[key]!==undefined).map(key=>[key,order(item[key])])):item;
})(value));
const withoutHeader=(text:string)=>{
  if(!text.startsWith('{"type":"concierge-session-input"'))return text;
  const end=text.indexOf('\n\n');return end<0?'':text.slice(end+2);
};

const meta=()=>prepared.query('SELECT generation,event_watermark,source_head,ready,agent_request_visibility_version,routing_result_visibility_version,duplicate_visibility_version FROM presentation_message_meta WHERE singleton=1')
  .get() as {generation:number;event_watermark:number;source_head:number;ready:number;agent_request_visibility_version:number;routing_result_visibility_version:number;duplicate_visibility_version:number};
const head=()=>Number((source.query('SELECT COALESCE(MAX(sequence),0) AS n FROM presentation_change_log').get() as {n:number}).n);
const observation=new PresentationWorkerObservation(()=>({...meta(),target:head()}));
let lastSearchMaintenance=0;
function maintainSearchIfDue(){
  if(!search.mergeDue&&Date.now()-lastSearchMaintenance<10_000)return;
  prepared.transaction(()=>{keepLease();search.maintain(512);})();
  lastSearchMaintenance=Date.now();
}
async function yieldProgress(delay=0){observation.advance();maintainSearchIfDue();await Bun.sleep(delay);}
const insert=prepared.query(`INSERT INTO presentation_messages(generation,session_id,root_input_id,topic_id,event_sequence,message_id,input_id,created_at,entry_kind,dialogue_visibility_version)
  VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(generation,event_sequence) DO UPDATE SET
  root_input_id=excluded.root_input_id,topic_id=excluded.topic_id,message_id=excluded.message_id,
  input_id=excluded.input_id,created_at=excluded.created_at,entry_kind=excluded.entry_kind,dialogue_visibility_version=excluded.dialogue_visibility_version`);
const insertDisplay=prepared.query(`INSERT INTO presentation_message_display(generation,event_sequence,display_json) VALUES(?,?,?)
  ON CONFLICT(generation,event_sequence) DO UPDATE SET display_json=excluded.display_json`);
const insertDetailChunk=prepared.query(`INSERT INTO presentation_message_detail_chunks(generation,event_sequence,part,content,digest)
  VALUES(?,?,?,?,?) ON CONFLICT(generation,event_sequence,part) DO UPDATE SET content=excluded.content,digest=excluded.digest`);
function writeDisplay(generation:number,sequence:number,sessionId:number,messageId:string){
  const result=preparedInboxDisplay(source,sessionId,sequence,messageId);
  if(!result)return;
  insertDisplay.run(generation,sequence,JSON.stringify(result.preview));
  // Thread search reads every word of the message, not the 1 KB preview a long one displays.
  writeThreadText(prepared,generation,sequence,threadMessageText(result.detailJson?JSON.parse(result.detailJson):result.preview));
  prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation=? AND event_sequence=?').run(generation,sequence);
  if(result.detailJson){const digest=hash(result.detailJson);
    for(let index=0,part=0;index<result.detailJson.length;index+=4096,part++)
      insertDetailChunk.run(generation,sequence,part,result.detailJson.slice(index,index+4096),digest);
  }
}
function writeInboxMessage(generation:number,row:{sessionId:number;root:string;sequence:number;messageId:string;inputId:string;createdAt:string;entryKind:string}) {
  insert.run(generation,row.sessionId,row.root,topicOf(row.root),row.sequence,row.messageId,row.inputId,row.createdAt,row.entryKind,INBOX_DIALOGUE_VISIBILITY_VERSION);
  writeDisplay(generation,row.sequence,row.sessionId,row.messageId);
}
function refreshClosedAnswer(generation:number,postId:string,changedRoots:Set<string>){
  const post=prepared.query(`SELECT event_sequence AS sequence,session_id AS sessionId,root_input_id AS root
    FROM presentation_messages WHERE generation=? AND message_id=?`).get(generation,postId) as
    {sequence:number;sessionId:number;root:string}|null;
  if(!post)return;
  writeDisplay(generation,post.sequence,post.sessionId,postId);
  changedRoots.add(post.root);
}
async function refreshCorrectedInputDisplay(generation:number,inputId:string,changedRoots:Set<string>){
  let after=0;
  while(true){
    const rows=prepared.query(`SELECT event_sequence AS sequence,session_id AS sessionId,
      message_id AS messageId,root_input_id AS root FROM presentation_messages
      WHERE generation=? AND input_id=? AND event_sequence>?
      ORDER BY event_sequence LIMIT 100`).all(generation,inputId,after) as
      {sequence:number;sessionId:number;messageId:string;root:string}[];
    if(!rows.length)break;
    prepared.transaction(()=>{
      keepLease();
      for(const row of rows){writeDisplay(generation,row.sequence,row.sessionId,row.messageId);changedRoots.add(row.root);}
    })();
    after=rows.at(-1)!.sequence;
    await yieldProgress();
  }
}
/** Existing closures were retained before this display version; refresh their posts in bounded pages. */
async function upgradeAnswerClosures(generation:number){
  const version=(prepared.query('SELECT answer_closures_version AS version FROM presentation_message_meta WHERE singleton=1')
    .get() as {version:number}).version;
  if(version>=2)return;
  const changedRoots=new Set<string>();
  let after=0;
  while(true){
    const rows=source.query(`SELECT sequence,payload_json FROM session_owner_events
      WHERE sequence>? AND kind='answer_closure' ORDER BY sequence LIMIT 50`).all(after) as
      {sequence:number;payload_json:string}[];
    if(!rows.length)break;
    prepared.transaction(()=>{
      keepLease();
      for(const row of rows){
        const postId=JSON.parse(row.payload_json).postId;
        if(typeof postId==='string')refreshClosedAnswer(generation,postId,changedRoots);
      }
    })();
    after=rows.at(-1)!.sequence;
    await yieldProgress();
  }
  prepared.transaction(()=>{keepLease();topics.apply(generation,[],changedRoots);})();
  while(prepared.transaction(()=>{keepLease();return topics.drain(generation,20);})().hasMore)await yieldProgress();
  prepared.transaction(()=>{keepLease();prepared.query('UPDATE presentation_message_meta SET answer_closures_version=2 WHERE singleton=1').run();})();
}
/** Thread time stopped counting agent upkeep (inbox-thread-time.ts); every prepared thread was
 * dated by its newest message of any kind, so each one is recomputed once, in bounded pages.
 * Version 2 also stops counting owner recovery notices filed as a thread's opening message;
 * version 3 the router's working output under such a notice. */
const THREAD_TIME_VERSION=3;
async function upgradeThreadTime(generation:number){
  const version=(prepared.query('SELECT thread_time_version AS version FROM presentation_message_meta WHERE singleton=1')
    .get() as {version:number}).version;
  if(version>=THREAD_TIME_VERSION)return;
  prepared.transaction(()=>{keepLease();prepared.query(`INSERT OR IGNORE INTO presentation_topic_dirty
    SELECT generation,topic_id FROM presentation_topics WHERE generation=?`).run(generation);})();
  while(prepared.transaction(()=>{keepLease();return topics.drain(generation,20);})().hasMore)await yieldProgress();
  prepared.transaction(()=>{keepLease();prepared.query('UPDATE presentation_message_meta SET thread_time_version=? WHERE singleton=1').run(THREAD_TIME_VERSION);})();
}
/** Reproject handoffs and attributed answers after their display changes. */
async function upgradeRequestRoots(generation:number){
  const version=(prepared.query('SELECT request_roots_version AS version FROM presentation_message_meta WHERE singleton=1').get() as {version:number}).version;
  if(version>=8)return;
  const resolveRoot=inboxRootResolver(source),changedRoots=new Set<string>();
  let after=0;
  while(true){
    const rows=source.query(`SELECT event.sequence,event.session_id AS sessionId,event.event_id AS messageId,
      event.input_id AS inputId,event.created_at AS createdAt,event.kind
      FROM session_owner_events event JOIN sessions owner ON owner.id=event.session_id
      WHERE event.sequence>? AND json_extract(owner.native_metadata_json,'$.inbox')=1
        AND (event.kind='request' OR (event.kind='post' AND json_extract(event.payload_json,'$.requestId') IS NOT NULL))
      ORDER BY event.sequence LIMIT 50`).all(after) as
      {sequence:number;sessionId:number;messageId:string;inputId:string;createdAt:string;kind:string}[];
    if(!rows.length)break;
    prepared.transaction(()=>{
      keepLease();
      for(const row of rows){
        const prior=prepared.query('SELECT root_input_id AS root FROM presentation_messages WHERE generation=? AND event_sequence=?')
          .get(generation,row.sequence) as {root:string}|null;
        const unrequestedProgress=row.kind==='post'&&!!source.query(`SELECT 1 FROM session_owner_events event WHERE event.event_id=? AND (${unrequestedProgressPostSql})`).get(row.messageId);
        if(row.kind==='post'&&(canceledRequestNotice(source,row.messageId)||unrequestedProgress)){
          if(prior){
            changedRoots.add(prior.root);
            prepared.query('DELETE FROM presentation_messages WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
            prepared.query('DELETE FROM presentation_message_display WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
            prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
          }
          continue;
        }
        if(row.kind==='request'){
          const requestId=row.messageId.slice('request:'.length);
          const alreadyShown=source.query(`SELECT 1 FROM session_communication_requests WHERE request_id=?
              AND (json_extract(payload_json,'$.routedMessage') IS NOT NULL OR json_extract(payload_json,'$.forwardedReply') IS NOT NULL)`).get(requestId)
            ??source.query(`SELECT 1 FROM session_peer_requests WHERE request_id=?
              AND (json_extract(payload_json,'$.routedMessage') IS NOT NULL OR json_extract(payload_json,'$.forwardedReply') IS NOT NULL)`).get(requestId);
          if(alreadyShown){
            if(prior){
              changedRoots.add(prior.root);
              prepared.query('DELETE FROM presentation_messages WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
              prepared.query('DELETE FROM presentation_message_display WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
              prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
            }
            continue;
          }
        }
        const root=resolveRoot(row.sessionId,row.messageId);
        if(!root)continue;
        if(prior)changedRoots.add(prior.root);
        changedRoots.add(root);
        writeInboxMessage(generation,{...row,inputId:row.kind==='request'?row.messageId:row.inputId,root,entryKind:row.kind==='post'?'post':'other'});
      }
    })();
    after=rows.at(-1)!.sequence;
    await yieldProgress();
  }
  prepared.transaction(()=>{keepLease();topics.apply(generation,[],changedRoots);})();
  while(prepared.transaction(()=>{keepLease();return topics.drain(generation,20);})().hasMore)await yieldProgress();
  prepared.transaction(()=>{keepLease();prepared.query('UPDATE presentation_message_meta SET request_roots_version=8 WHERE singleton=1').run();})();
}
const postsForRequest=(requestId:string)=>source.query(postsForRequestSql).all(requestId) as RequestPost[];
const insertTopicEvent=prepared.query(`INSERT INTO presentation_topic_events(generation,topic_id,event_sequence,session_id,event_id)
  VALUES(?,?,?,?,?) ON CONFLICT(generation,event_sequence) DO UPDATE SET topic_id=excluded.topic_id`);
const insertOwnerVersion=prepared.query(`INSERT OR IGNORE INTO presentation_owner_message_versions
  (generation,session_id,message_id,event_sequence,event_id) VALUES(?,?,?,?,?)`);
const upsertOwnerMessage=prepared.query(`INSERT INTO presentation_owner_messages
  (generation,session_id,message_id,first_sequence,last_sequence) VALUES(?,?,?,?,?)
  ON CONFLICT(generation,session_id,message_id) DO UPDATE SET
  first_sequence=MIN(first_sequence,excluded.first_sequence),last_sequence=MAX(last_sequence,excluded.last_sequence)`);
function writeOwnerVersion(generation:number,row:{sessionId:number;messageId:string;sequence:number;eventId:string}) {
  insertOwnerVersion.run(generation,row.sessionId,row.messageId,row.sequence,row.eventId);
  upsertOwnerMessage.run(generation,row.sessionId,row.messageId,row.sequence,row.sequence);
  indexOwnerMessage(row.sessionId,row.messageId,row.sequence);
}
function indexOwnerMessage(sessionId:number,messageId:string,sequence:number) {
  const event=source.query('SELECT payload_json,created_at FROM session_owner_events WHERE sequence=?').get(sequence) as
    {payload_json:string;created_at:string}|null;
  // Ledger bytes read count toward a backfill's pace even when nothing is indexed.
  if(event)search.indexedBytes+=event.payload_json.length;
  const message=event?JSON.parse(event.payload_json)?.message:null;
  if(!message||typeof message.content!=='string'||!['user','assistant','tool'].includes(message.role))return;
  // A tool version still reaches upsert, which removes an older dialogue version of the message.
  const text=withoutHeader(message.content);
  search.upsert({key:`message:${sessionId}:${messageId}`,sessionId,kind:'message',eventId:messageId,
    sourceId:`native:${sessionId}`,sourceVersion:hash(stable(message)),textHash:hash(message.content),role:message.role,
    text,at:event?.created_at??null,ordinal:sequence,...(typeof message.detailKey==='string'?{detailKey:message.detailKey}:{})});
}
function writeInput(inputId:string) {
  const row=source.query('SELECT id,session_id,kind,payload_json,created_at FROM session_inputs WHERE id=?')
    .get(inputId) as {id:string;session_id:number;kind:string;payload_json:string;created_at:string}|null;
  if(!row||!['input','create'].includes(row.kind)){search.remove(`input:${inputId}`);return;}
  const payload=JSON.parse(row.payload_json),written=payload.text??payload.firstInput?.text;
  if(typeof written!=='string'||!written.trim()){search.remove(`input:${inputId}`);return;}
  const text=withoutHeader(written);
  search.upsert({key:`input:${inputId}`,sessionId:row.session_id,kind:'input',eventId:row.id,
    sourceId:`input:${row.id}`,sourceVersion:hash(written),textHash:hash(written),role:'user',text,at:row.created_at,ordinal:0});
}
function writeSession(sessionId:number) {
  const row=source.query('SELECT native_metadata_json,slack_channel_id,slack_thread_ts FROM sessions WHERE id=?')
    .get(sessionId) as {native_metadata_json:string;slack_channel_id:string|null;slack_thread_ts:string|null}|null;
  if(!row){search.remove(`session:${sessionId}`);return;}
  const labels=sessionCatalogueLabels(source,row);
  const text=[labels.title,labels.summary,labels.project].filter(value=>typeof value==='string').join('\n');
  if(!text){search.remove(`session:${sessionId}`);return;}
  search.upsert({key:`session:${sessionId}`,sessionId,kind:'session',eventId:String(sessionId),sourceId:`session:${sessionId}`,
    sourceVersion:hash(text),textHash:hash(text),role:'session',text,at:null,ordinal:0});
}
function topicOf(root:string):string|null {
  return (source.query('SELECT topic_id FROM inbox_topic_roots WHERE root_input_id=?').get(root) as {topic_id:string}|null)?.topic_id??null;
}
/** Original roots remain durable until every member has been reconsidered. Once the linked
 * input itself moves, retrying from only its current mapping cannot find its old descendants. */
async function drainRootReassignments(generation:number,resolveRoot:ReturnType<typeof inboxRootResolver>){
  while(true){
    const work=prepared.query(`SELECT root_input_id AS root,after_sequence AS after FROM presentation_message_root_work
      WHERE generation=? ORDER BY root_input_id LIMIT 1`).get(generation) as {root:string;after:number}|null;
    if(!work)break;
    const rows=prepared.query(`SELECT event_sequence AS sequence,session_id AS sessionId,message_id AS messageId
      FROM presentation_messages WHERE generation=? AND root_input_id=? AND event_sequence>?
      ORDER BY event_sequence LIMIT 100`).all(generation,work.root,work.after) as
      {sequence:number;sessionId:number;messageId:string}[];
    prepared.transaction(()=>{
      keepLease();
      const roots=new Set([work.root]);
      for(const row of rows){
        const root=resolveRoot(row.sessionId,row.messageId);
        if(root){
          roots.add(root);
          prepared.query(`UPDATE presentation_messages SET root_input_id=?,topic_id=?
            WHERE generation=? AND event_sequence=?`).run(root,topicOf(root),generation,row.sequence);
        }
        writeDisplay(generation,row.sequence,row.sessionId,row.messageId);
      }
      // Mappings, sorting summaries, durable topic invalidation and continuation are one
      // commit. A worker loss can repeat a page, never forget the rest of its old root.
      topics.apply(generation,[],roots);
      if(rows.length===100)prepared.query(`UPDATE presentation_message_root_work SET after_sequence=?
        WHERE generation=? AND root_input_id=?`).run(rows.at(-1)!.sequence,generation,work.root);
      else prepared.query('DELETE FROM presentation_message_root_work WHERE generation=? AND root_input_id=?').run(generation,work.root);
    })();
    await yieldProgress();
  }
}
async function reassignLinkedInput(generation:number,inputId:string,resolveRoot:ReturnType<typeof inboxRootResolver>) {
  prepared.transaction(()=>{
    keepLease();
    prepared.query(`INSERT OR IGNORE INTO presentation_message_root_work(generation,root_input_id)
      SELECT generation,root_input_id FROM presentation_messages WHERE generation=? AND input_id=?`)
      .run(generation,inputId);
  })();
  await drainRootReassignments(generation,resolveRoot);
}
/** Existing rows may predate a successor router filing their input. Re-resolve in bounded
 * pages rather than replaying any filing command or rebuilding unrelated prepared indexes. */
type InboxLineageWork={generation:number;phase:'messages'|'roots'|'drain'|'complete';message_after:number;root_after:string;
  examined:number;moved:number;topics_updated:number;pages:number;root_summaries_examined:number;
  orphan_roots_removed:number;root_pages:number;started_at_ms:number};
/**
 * The upgrade shares each catch-up pass with live changes instead of running to completion first.
 * On 2026-11-15 the full pass (21k messages, 7k thread summaries) took over 23 minutes each time
 * three releases restarted it, and thnkr.ing showed no new message for more than an hour. Its cursor
 * commits with every page, so stopping at the budget and resuming on the next pass loses nothing;
 * live changes already use the corrected lineage, so they need not wait for old rows to be repaired.
 */
const INBOX_LINEAGE_PASS_BUDGET_MS=2_000;
let inboxLineageLastProgress=-Infinity,inboxLineageReported=false;
async function upgradeInboxLineageRoots(generation:number){
  const version=(prepared.query('SELECT inbox_lineage_roots_version AS version FROM presentation_message_meta WHERE singleton=1')
    .get() as {version:number}).version;
  if(version>=2)return;
  const deadline=performance.now()+INBOX_LINEAGE_PASS_BUDGET_MS;
  const readWork=()=>prepared.query('SELECT * FROM presentation_inbox_lineage_work WHERE generation=?').get(generation) as InboxLineageWork;
  const resumed=!!readWork();
  prepared.transaction(()=>{keepLease();prepared.query(`INSERT OR IGNORE INTO presentation_inbox_lineage_work(generation,started_at_ms)
    VALUES(?,?)`).run(generation,Date.now());})();
  const reportProgress=(force=false)=>{
    if(!force&&Date.now()-inboxLineageLastProgress<10_000)return;
    inboxLineageLastProgress=Date.now();
    const work=readWork();
    writeLogLine('info',JSON.stringify({event:'presentation_inbox_lineage_progress',version:2,resumed,...work,
      elapsed_wall_ms:Date.now()-work.started_at_ms}));
  };
  reportProgress(!inboxLineageReported);inboxLineageReported=true;
  // A page cursor commits with its mappings, root maintenance and dirty dependencies.
  // Finish those durable dependencies before continuing from that cursor after a restart.
  while(prepared.transaction(()=>{keepLease();return topics.drain(generation,20);})().hasMore)await yieldProgress();
  while(readWork().phase==='messages'){
    const work=readWork();
    const rows=prepared.query(`SELECT event_sequence AS sequence,session_id AS sessionId,message_id AS messageId,
      root_input_id AS root,topic_id AS topic FROM presentation_messages WHERE generation=? AND event_sequence>?
      ORDER BY event_sequence LIMIT 100`).all(generation,work.message_after) as
      {sequence:number;sessionId:number;messageId:string;root:string;topic:string|null}[];
    if(!rows.length){
      prepared.transaction(()=>{keepLease();prepared.query(`UPDATE presentation_inbox_lineage_work SET phase='roots' WHERE generation=?`).run(generation);})();
      reportProgress(true);break;
    }
    const resolveRoot=inboxRootResolver(source),changedRoots=new Set<string>();
    prepared.transaction(()=>{
      keepLease();
      let moved=0,topicsUpdated=0;
      for(const row of rows){
        const root=resolveRoot(row.sessionId,row.messageId),topic=root?topicOf(root):null;
        changedRoots.add(row.root);
        if(root&&(root!==row.root||topic!==row.topic)){
          if(root!==row.root)moved++;
          if(topic!==row.topic)topicsUpdated++;
          changedRoots.add(root);
          prepared.query(`UPDATE presentation_messages SET root_input_id=?,topic_id=?
            WHERE generation=? AND event_sequence=?`).run(root,topic,generation,row.sequence);
        }
        writeDisplay(generation,row.sequence,row.sessionId,row.messageId);
      }
      topics.apply(generation,[],changedRoots);
      prepared.query(`UPDATE presentation_inbox_lineage_work SET message_after=?,examined=examined+?,
        moved=moved+?,topics_updated=topics_updated+?,pages=pages+1 WHERE generation=?`)
        .run(rows.at(-1)!.sequence,rows.length,moved,topicsUpdated,generation);
    })();
    reportProgress();
    while(prepared.transaction(()=>{keepLease();return topics.drain(generation,20);})().hasMore)await yieldProgress();
    await yieldProgress();
    if(performance.now()>deadline)return;
  }
  // Empty old summaries cannot be discovered from current message mappings. This sweep
  // has its own durable keyset, including when the last visited row was deleted.
  while(readWork().phase==='roots'){
    const work=readWork();
    const rows=prepared.query(`SELECT root_id AS root,session_id AS sessionId,unfiled,his,
      NOT EXISTS(SELECT 1 FROM presentation_messages m WHERE m.generation=r.generation AND m.root_input_id=r.root_id) AS empty
      FROM presentation_topic_roots r WHERE generation=? AND root_id>? ORDER BY root_id LIMIT 100`)
      .all(generation,work.root_after) as {root:string;sessionId:number;unfiled:number;his:number;empty:number}[];
    if(!rows.length){
      prepared.transaction(()=>{keepLease();prepared.query(`UPDATE presentation_inbox_lineage_work SET phase='drain' WHERE generation=?`).run(generation);})();
      reportProgress(true);break;
    }
    prepared.transaction(()=>{
      keepLease();topics.apply(generation,[],rows.map(row=>row.root));
      prepared.query(`UPDATE presentation_inbox_lineage_work SET root_after=?,root_summaries_examined=root_summaries_examined+?,
        orphan_roots_removed=orphan_roots_removed+?,root_pages=root_pages+1 WHERE generation=?`)
        .run(rows.at(-1)!.root,rows.length,rows.filter(row=>row.empty).length,generation);
    })();
    for(const row of rows)if(row.empty&&row.unfiled&&row.his)
      writeLogLine('info',JSON.stringify({event:'presentation_inbox_empty_root_removed',
        generation,version:2,root:row.root,resolved_root:inboxRootResolver(source)(row.sessionId,row.root)}));
    reportProgress();await yieldProgress();
    if(performance.now()>deadline)return;
  }
  while(prepared.transaction(()=>{keepLease();return topics.drain(generation,20);})().hasMore)await yieldProgress();
  prepared.transaction(()=>{
    keepLease();
    prepared.query(`UPDATE presentation_inbox_lineage_work SET phase='complete' WHERE generation=?`).run(generation);
    prepared.query('UPDATE presentation_message_meta SET inbox_lineage_roots_version=2 WHERE singleton=1').run();
  })();
  const completed=readWork();
  writeLogLine('info',JSON.stringify({event:'presentation_inbox_lineage_upgrade',version:2,resumed,...completed,
    duration_ms:Date.now()-completed.started_at_ms}));
}

/** Reproject only marked surface replies and their descendants after their trusted lineage rule changes. */
function upgradeMarkedReplyRoots(generation:number){
  const version=(prepared.query('SELECT marked_reply_roots_version AS version FROM presentation_message_meta WHERE singleton=1')
    .get() as {version:number}).version;
  if(version>=1)return;
  const inputs=source.query(`SELECT id FROM session_inputs
    WHERE origin='agent' AND scope='surface:thinkering'
      AND source_input_id IS NOT NULL AND source_run_id IS NOT NULL AND json_valid(payload_json)
      AND json_extract(payload_json,'$.agentSource.inputId')=source_input_id
      AND json_extract(payload_json,'$.agentSource.runId')=source_run_id
      AND json_type(payload_json,'$.replyToMessage.messageId')='text'
    ORDER BY rowid`).all() as {id:string}[];
  const resolveRoot=inboxRootResolver(source);
  prepared.transaction(()=>{
    keepLease();
    const changedRoots=new Set<string>(),roots=new Set<string>(),inputIds=new Set(inputs.map(input=>input.id));
    for(const input of inputs){
      roots.add(input.id);
      for(const row of prepared.query(`SELECT DISTINCT root_input_id AS root FROM presentation_messages
        WHERE generation=? AND input_id=?`).all(generation,input.id) as {root:string}[])roots.add(row.root);
    }
    for(const root of roots){
      changedRoots.add(root);
      const rows=prepared.query(`SELECT event_sequence AS sequence,session_id AS sessionId,message_id AS messageId,input_id AS inputId
        FROM presentation_messages WHERE generation=? AND root_input_id=? ORDER BY event_sequence`).all(generation,root) as
        {sequence:number;sessionId:number;messageId:string;inputId:string}[];
      for(const row of rows){
        const nextRoot=resolveRoot(row.sessionId,row.messageId);
        if(nextRoot&&nextRoot!==root){
          changedRoots.add(nextRoot);
          prepared.query(`UPDATE presentation_messages SET root_input_id=?,topic_id=?
            WHERE generation=? AND event_sequence=?`).run(nextRoot,topicOf(nextRoot),generation,row.sequence);
        }
        if(nextRoot!==root||inputIds.has(row.inputId))writeDisplay(generation,row.sequence,row.sessionId,row.messageId);
      }
    }
    topics.apply(generation,[],changedRoots);
    while(topics.drain(generation,20).hasMore)keepLease();
    prepared.query('UPDATE presentation_message_meta SET marked_reply_roots_version=1 WHERE singleton=1').run();
  })();
}
async function relocateRoot(generation:number,root:string){
  const topic=topicOf(root);
  let after=0;
  while(true){
    const rows=prepared.query(`SELECT event_sequence AS sequence FROM presentation_messages
      WHERE generation=? AND root_input_id=? AND event_sequence>? ORDER BY event_sequence LIMIT 100`)
      .all(generation,root,after) as {sequence:number}[];
    if(!rows.length)break;
    prepared.transaction(()=>{
      keepLease();
      for(const row of rows)prepared.query('UPDATE presentation_messages SET topic_id=? WHERE generation=? AND event_sequence=?')
        .run(topic,generation,row.sequence);
    })();
    after=rows.at(-1)!.sequence;
    await yieldProgress();
  }
}
let rebuilding=false;

async function rebuildAreaPages(generation:number){
  for(const kind of ['areas','threads','neighbors'] as const){
    let after=0;
    while(true){
      const page=prepared.transaction(()=>{keepLease();return areas.rebuildPage(generation,kind,after,50);})();
      after=page.last;if(!page.hasMore)break;
      await yieldProgress();
    }
  }
}

async function refreshAreaProjection(generation:number){
  prepared.transaction(()=>{keepLease();areas.beginRebuild(generation);})();
  await rebuildAreaPages(generation);
  prepared.transaction(()=>{keepLease();areas.activate(generation);})();
}

/** Receipt policy changes rebuild only receipts, beside live catch-up. The projection revision is
 * this bundle's digest, so every release rebuilds receipts; running that rebuild before catch-up
 * applied no change for two to five minutes after each restart, and every Inbox list answered
 * not-ready meanwhile (Nov 11, 2026). Now each catch-up pass fills one bounded slice of the next
 * generation, every applied change goes to both generations, and the old generation stays readable
 * and current until the new one activates at the change position both have reached. */
let receiptRebuild:{generation:number;after:number}|null=null;
const RECEIPT_REBUILD_SLICE_MS=200;
async function advanceReceiptRebuild(appliedHead:number){
  if(receipts.isCurrent(receiptProjectionRevision)){receiptRebuild=null;return;}
  if(!receiptRebuild){
    const generation=receipts.nextGeneration();
    prepared.transaction(()=>{keepLease();receipts.beginRebuild(generation);})();
    receiptRebuild={generation,after:0};
  }
  const rebuild=receiptRebuild,until=performance.now()+RECEIPT_REBUILD_SLICE_MS;
  while(performance.now()<until){
    const page=prepared.transaction(()=>{keepLease();return receipts.rebuildPage(rebuild.generation,rebuild.after,20);})();
    rebuild.after=page.lastRowid;
    if(!page.hasMore){
      // Rows rebuilt read the current source and every applied change reached this generation too,
      // so it covers at least the position the shared views have applied.
      prepared.transaction(()=>{keepLease();receipts.activate(rebuild.generation,appliedHead,receiptProjectionRevision);})();
      receiptRebuild=null;
      return;
    }
    await yieldProgress(5);
  }
}

/** Full re-rooting occurs off the interactive owner. The old generation stays readable until commit. */
async function rebuild() {
  if(rebuilding)return;
  rebuilding=true;
  // A full rebuild replaces every receipt generation, including one being filled beside catch-up.
  receiptRebuild=null;
  try {
    const previous=meta(),generation=previous.generation+1,receiptGeneration=receipts.nextGeneration(),startHead=head();
    const eventHead=(source.query('SELECT COALESCE(MAX(sequence),0) AS n FROM session_owner_events').get() as {n:number}).n;
    prepared.transaction(()=>{
      keepLease();
      prepared.query('DELETE FROM presentation_messages WHERE generation=?').run(generation);
      prepared.query('DELETE FROM presentation_message_root_work WHERE generation=?').run(generation);
      prepared.query('DELETE FROM presentation_inbox_lineage_work WHERE generation=?').run(generation);
      prepared.query('DELETE FROM presentation_message_display WHERE generation=?').run(generation);
      prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation=?').run(generation);
      prepared.query('DELETE FROM presentation_topic_events WHERE generation=?').run(generation);
      prepared.query('DELETE FROM presentation_owner_messages WHERE generation=?').run(generation);
      prepared.query('DELETE FROM presentation_owner_message_versions WHERE generation=?').run(generation);
      cards.beginRebuild(generation);
      receipts.beginRebuild(receiptGeneration);
      topics.beginRebuild(generation);
      areas.beginRebuild(generation);
      labRequests.beginRebuild(generation);
    })();
    let after=0,more=true;
    const resolveRoot=inboxRootResolver(source);
    while(more) {
      const page=sourceMessagePage(source,after,eventHead,250,resolveRoot);
      after=page.nextSequence;more=page.hasMore;
      prepared.transaction(()=>{
        keepLease();
        for(const row of page.messages)writeInboxMessage(generation,row);
        for(const row of page.topicEvents){insertTopicEvent.run(generation,row.topicId,row.sequence,row.sessionId,row.eventId);topics.writeEvent(generation,row.sequence);}
        for(const row of page.ownerMessages)writeOwnerVersion(generation,row);
      })();
      await yieldProgress();
    }
    after=eventHead;
    let inputAfter=0;
    while(true){
      const rows=source.query('SELECT rowid,id FROM session_inputs WHERE rowid>? ORDER BY rowid LIMIT 20')
        .all(inputAfter) as {rowid:number;id:string}[];
      if(!rows.length)break;
      prepared.transaction(()=>{keepLease();for(const row of rows)writeInput(row.id);})();
      prepared.transaction(()=>{keepLease();receipts.rebuildPage(receiptGeneration,inputAfter,20);})();
      inputAfter=rows.at(-1)!.rowid;
      await yieldProgress(5);
    }
    let sessionAfter=0;
    while(true){
      const rows=source.query('SELECT id FROM sessions WHERE id>? ORDER BY id LIMIT 50').all(sessionAfter) as {id:number}[];
      if(!rows.length)break;
      prepared.transaction(()=>{keepLease();for(const row of rows)writeSession(row.id);
        cards.rebuildPage(generation,sessionAfter,50);
        for(const row of rows)labRequests.rebuildSession(generation,row.id);})();
      sessionAfter=rows.at(-1)!.id;
      await yieldProgress(5);
    }
    let requestAfter='';
    while(true){
      const page=prepared.transaction(()=>{keepLease();return labRequests.rebuildPage(generation,requestAfter,20);})();
      requestAfter=page.lastId;
      if(!page.hasMore)break;
      await yieldProgress();
    }
    let rootAfter='';
    while(true){
      const page=prepared.transaction(()=>{keepLease();return topics.rebuildRootsPage(generation,rootAfter,100);})();
      rootAfter=page.lastRoot;
      if(!page.hasMore)break;
      await yieldProgress();
    }
    // Every Inbox session's topics belong to the one Inbox, so one walk from the current router covers them all.
    const inboxes=source.query(CURRENT_INBOX_ID_SQL).all() as {id:number}[];
    for(const inbox of inboxes){
      let topicAfter='';
      while(true){
        const page=prepared.transaction(()=>{keepLease();return topics.rebuildPage(generation,inbox.id,topicAfter,20);})();
        topicAfter=page.lastId;
        if(!page.hasMore)break;
        await yieldProgress();
      }
      prepared.transaction(()=>{keepLease();topics.updateSorting(topics.context(generation,inbox.id));})();
      await yieldProgress();
    }
    await rebuildAreaPages(generation);
    prepared.transaction(()=>{
      keepLease();
      prepared.query(`UPDATE presentation_message_meta SET generation=?,event_watermark=?,source_head=?,dialogue_visibility_source_head=?,ready=1,request_roots_version=8,answer_closures_version=2,marked_reply_roots_version=1,agent_request_visibility_version=1,routing_result_visibility_version=${INBOX_DIALOGUE_VISIBILITY_VERSION},duplicate_visibility_version=1,inbox_lineage_roots_version=2 WHERE singleton=1`)
        .run(generation,after,startHead,startHead);
      cards.activate(generation,startHead);
      receipts.activate(receiptGeneration,startHead,receiptProjectionRevision);
      topics.activate(generation,startHead);
      areas.activate(generation);
      labRequests.activate(generation,startHead);
      prepared.query('DELETE FROM presentation_messages WHERE generation<?').run(generation);
      prepared.query('DELETE FROM presentation_message_root_work WHERE generation<?').run(generation);
      prepared.query('DELETE FROM presentation_inbox_lineage_work WHERE generation<?').run(generation);
      prepared.query('DELETE FROM presentation_message_display WHERE generation<?').run(generation);
      prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation<?').run(generation);
      prepared.query('DELETE FROM presentation_topic_events WHERE generation<?').run(generation);
      prepared.query('DELETE FROM presentation_owner_messages WHERE generation<?').run(generation);
      prepared.query('DELETE FROM presentation_owner_message_versions WHERE generation<?').run(generation);
    })();
  } finally {rebuilding=false;}
}

/** Remove only agent coordination rows inherited from the older visible-message rule. */
async function upgradeAgentRequestVisibility(generation:number){
  const rows=prepared.query(`SELECT event_sequence AS sequence,input_id AS inputId,root_input_id AS root
    FROM presentation_messages WHERE generation=? AND input_id LIKE 'request:%' ORDER BY event_sequence`)
    .all(generation) as {sequence:number;inputId:string;root:string}[];
  const changedRoots=new Set<string>();
  for(let offset=0;offset<rows.length;offset+=50){
    const hidden=rows.slice(offset,offset+50).filter(row=>{
      const input=source.query('SELECT origin,request_id FROM session_inputs WHERE id=?').get(row.inputId) as
        {origin:string;request_id:string|null}|null;
      if(input?.origin!=='agent'||!input.request_id)return false;
      const event=source.query('SELECT kind FROM session_owner_events WHERE sequence=?').get(row.sequence) as {kind:string}|null;
      return event?.kind==='accepted'||event?.kind==='result';
    });
    prepared.transaction(()=>{
      keepLease();
      for(const row of hidden){
        prepared.query('DELETE FROM presentation_messages WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
        prepared.query('DELETE FROM presentation_message_display WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
        prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
        changedRoots.add(row.root);
      }
    })();
    await yieldProgress();
  }
  prepared.transaction(()=>{keepLease();topics.apply(generation,[],changedRoots);})();
  while(prepared.transaction(()=>{keepLease();return topics.drain(generation,20);})().hasMore)await yieldProgress();
  prepared.transaction(()=>{keepLease();prepared.query('UPDATE presentation_message_meta SET agent_request_visibility_version=1 WHERE singleton=1').run();})();
}

/** Remove previously projected router narration and upkeep dialogue. Exact turn history stays. */
async function upgradeRoutingResultVisibility(generation:number){
  let after=0;
  const resolveRoot=inboxRootResolver(source);
  while(true){
    const rows=prepared.query(`SELECT event_sequence AS sequence,root_input_id AS root
      FROM presentation_messages WHERE generation=? AND event_sequence>?
        AND (message_id GLOB 'result:*' OR message_id=input_id) ORDER BY event_sequence LIMIT 100`)
      .all(generation,after) as {sequence:number;root:string}[];
    if(!rows.length)break;
    const classify=source.query(`SELECT (${routedTurnResultSql} OR ${answeredByPostResultSql} OR ${privateServiceDialogueSql}) AS hidden,
      event.kind='result' AND input.id IS NOT NULL AND input.id<>event.input_id AS reattributed
      FROM session_owner_events event ${inboxDialogueInputJoins} WHERE event.sequence=?`);
    const decisions=rows.flatMap(row=>{
      const decision=classify.get(row.sequence) as {hidden:number;reattributed:number}|null;
      if(decision?.hidden)return [{row,projected:null}];
      if(!decision?.reattributed)return [];
      const projected=sourceMessagePage(source,row.sequence-1,row.sequence,1,resolveRoot).messages[0];
      return [{row,projected:projected??null}];
    });
    const changedRoots=new Set<string>();
    prepared.transaction(()=>{
      keepLease();
      for(const {row,projected} of decisions){
        changedRoots.add(row.root);
        if(projected){
          writeInboxMessage(generation,projected);
          changedRoots.add(projected.root);
        }else{
          prepared.query('DELETE FROM presentation_messages WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
          prepared.query('DELETE FROM presentation_message_display WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
          prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation=? AND event_sequence=?').run(generation,row.sequence);
        }
      }
      topics.apply(generation,[],changedRoots);
    })();
    after=rows.at(-1)!.sequence;
    await yieldProgress();
  }
  while(prepared.transaction(()=>{keepLease();return topics.drain(generation,20);})().hasMore)await yieldProgress();
  prepared.transaction(()=>{keepLease();prepared.query(`UPDATE presentation_message_meta SET routing_result_visibility_version=${INBOX_DIALOGUE_VISIBILITY_VERSION},dialogue_visibility_source_head=source_head WHERE singleton=1`).run();})();
}

/** Changes to lineage request a new generation. New messages append without rereading history. */
async function catchUp() {
  const current=meta();
  if(!current.ready||!topics.isReady(current.generation)||!labRequests.isReady(current.generation)||!current.duplicate_visibility_version){await rebuild();return;}
  await advanceReceiptRebuild(current.source_head);
  const receiptGeneration=receipts.activeGeneration();
  if(!current.agent_request_visibility_version){await upgradeAgentRequestVisibility(current.generation);return;}
  if(!inboxVisibilityReady(prepared)){await upgradeRoutingResultVisibility(current.generation);return;}
  upgradeMarkedReplyRoots(current.generation);
  if(!areas.isReady(current.generation))await refreshAreaProjection(current.generation);
  await upgradeRequestRoots(current.generation);
  await upgradeAnswerClosures(current.generation);
  await upgradeThreadTime(current.generation);
  await upgradeInboxLineageRoots(current.generation);
  await drainRootReassignments(current.generation,inboxRootResolver(source));
  // Persisted topic dirtiness may outlive its remap page even with no new source changes.
  while(prepared.transaction(()=>{keepLease();return topics.drain(current.generation,20);})().hasMore)await yieldProgress();
  const changes=source.query(`SELECT sequence,source_table,row_key,session_id,input_id,turn_id,request_id,topic_id,target_session_id,target_input_id FROM presentation_change_log
    WHERE sequence>? ORDER BY sequence LIMIT 500`).all(current.source_head) as
      {sequence:number;source_table:string;row_key:string;session_id:number|null;input_id:string|null;
        turn_id:number|null;request_id:string|null;topic_id:string|null;target_session_id:number|null;
        target_input_id:string|null}[];
  if(!changes.length){
    prepared.transaction(()=>{keepLease();receipts.refreshDue(receiptGeneration);
      if(Date.now()-lastTopicCollection>60_000){topics.collectPage();areas.collectPage(meta().generation);lastTopicCollection=Date.now();}})();
    return;
  }
  const prepareStarted=performance.now();
  const resolveRoot=inboxRootResolver(source);
  const linkedInputs=new Set<string>(),movedRoots=new Set<string>(),turnsToRefresh=new Set<number>();
  const correctedInputs=new Set<string>();
  const changedReturnEvents=new Set<string>();
  const changedRoots=new Set<string>();
  const closedPosts=new Set<string>();
  const collapsedPosts=new Set<string>();
  const routedSources=new Set<string>();
  for(const change of changes){
    if(change.source_table==='session_communication_requests'||change.source_table==='session_peer_requests'){
      const request=source.query(`SELECT json_extract(payload_json,'$.forwardedReply.inboxInputId') AS sourceMessageId
        FROM ${change.source_table} WHERE request_id=?`).get(change.row_key) as {sourceMessageId:string|null}|null;
      if(request?.sourceMessageId)routedSources.add(request.sourceMessageId);
    }
    if(change.source_table==='session_inputs'){
      const context=source.query("SELECT 1 FROM session_inputs WHERE id=? AND json_extract(payload_json,'$.responseMode')='context'")
        .get(change.row_key);
      if(context)correctedInputs.add(change.row_key);
      const input=source.query("SELECT CASE WHEN json_extract(receipt_json,'$.forwardedTo') IS NOT NULL THEN id END AS sourceMessageId FROM session_inputs WHERE id=?")
        .get(change.row_key) as {sourceMessageId:string|null}|null;
      if(input?.sourceMessageId)routedSources.add(input.sourceMessageId);
    }
    if(change.source_table==='session_input_author_corrections')correctedInputs.add(change.row_key);
    if(change.source_table==='inbox_topic_roots')movedRoots.add(change.row_key);
    if(change.source_table==='session_communication_events'||change.source_table==='session_peer_events')
      changedReturnEvents.add(change.row_key);
    else if(change.source_table==='session_owner_events'){
      const row=source.query('SELECT kind,input_id,turn_id,payload_json FROM session_owner_events WHERE sequence=?').get(Number(change.row_key)) as
        {kind:string;input_id:string|null;turn_id:number|null;payload_json:string}|null;
      if(row?.kind==='thread_link'&&row.input_id)linkedInputs.add(row.input_id);
      if(row?.kind==='topic_route'||row?.kind==='session_route'){
        const sourceMessageId=JSON.parse(row.payload_json).sourceMessageId;
        if(typeof sourceMessageId==='string')routedSources.add(sourceMessageId);
      }
      if(row?.kind==='topic'&&JSON.parse(row.payload_json).change==='forwarded'&&row.input_id)
        routedSources.add(row.input_id);
      if(row?.kind==='request'){
        const requestId=JSON.parse(row.payload_json).requestId;
        if(typeof requestId==='string'){
          const forwarded=source.query("SELECT json_extract(payload_json,'$.forwardedReply.inboxInputId') AS sourceMessageId FROM session_communication_requests WHERE request_id=?")
            .get(requestId) as {sourceMessageId:string|null}|null;
          if(forwarded?.sourceMessageId)routedSources.add(forwarded.sourceMessageId);
        }
      }
      if(row?.kind==='response'){
        const requestId=JSON.parse(row.payload_json).requestId;
        if(typeof requestId==='string'){
          const request=source.query("SELECT json_extract(payload_json,'$.routedMessage.sourceInputId') AS sourceMessageId FROM session_peer_requests WHERE request_id=?")
            .get(requestId) as {sourceMessageId:string|null}|null;
          if(request?.sourceMessageId)routedSources.add(request.sourceMessageId);
        }
      }
      if(row?.kind==='answer_closure'){
        const postId=JSON.parse(row.payload_json).postId;
        if(typeof postId==='string')closedPosts.add(postId);
      }
      if(row?.kind==='post_collapse'){
        const postId=JSON.parse(row.payload_json).postId;
        if(typeof postId==='string'&&postIsCollapsed(source,postId))collapsedPosts.add(postId);
      }
      if(row?.turn_id&&['post','turn_outcome','result_posted'].includes(row.kind))turnsToRefresh.add(row.turn_id);
    }
  }
  for(const inputId of linkedInputs)await reassignLinkedInput(current.generation,inputId,resolveRoot);
  for(const inputId of correctedInputs)await refreshCorrectedInputDisplay(current.generation,inputId,changedRoots);
  for(const root of movedRoots){await relocateRoot(current.generation,root);changedRoots.add(root);}
  let eventAfter=current.event_watermark;
  const eventHead=changes.reduce((latest,change)=>change.source_table==='session_owner_events'
    ?Math.max(latest,Number(change.row_key)||0):latest,current.event_watermark);
  const newRows=[] as ReturnType<typeof sourceMessagePage>['messages'];
  const newTopicEvents=[] as ReturnType<typeof sourceMessagePage>['topicEvents'];
  const newOwnerMessages=[] as ReturnType<typeof sourceMessagePage>['ownerMessages'];
  // The source event sequence and change sequence are distinct; both advance together at commit.
  while(eventAfter<eventHead){
    const page=sourceMessagePage(source,eventAfter,eventHead,250,resolveRoot);
    eventAfter=page.nextSequence;newRows.push(...page.messages);newTopicEvents.push(...page.topicEvents);newOwnerMessages.push(...page.ownerMessages);
    if(!page.hasMore)break;
    await yieldProgress();
  }
  eventAfter=eventHead;
  for(const row of newRows)changedRoots.add(row.root);
  const prepareMs=performance.now()-prepareStarted,applyStarted=performance.now();
  prepared.transaction(()=>{
    keepLease();
    for(const row of newRows)writeInboxMessage(current.generation,row);
    for(const sourceMessageId of routedSources){
      const original=prepared.query(`SELECT event_sequence AS sequence,root_input_id AS root,session_id AS sessionId
        FROM presentation_messages WHERE generation=? AND message_id=? LIMIT 1`)
        .get(current.generation,sourceMessageId) as {sequence:number;root:string;sessionId:number}|null;
      if(original){writeDisplay(current.generation,original.sequence,original.sessionId,sourceMessageId);changedRoots.add(original.root);}
      const topicRoute=source.query("SELECT 1 FROM session_owner_events WHERE kind IN ('topic_route','session_route') AND json_extract(payload_json,'$.sourceMessageId')=? AND json_extract(payload_json,'$.topicId') IS NOT NULL LIMIT 1")
        .get(sourceMessageId);
      if(!topicRoute)continue;
      for(const table of ['session_communication_requests','session_peer_requests'] as const){
        const requests=source.query(`SELECT request_id FROM ${table} WHERE source_input_id=? AND json_extract(payload_json,'$.forwardedReply.inboxInputId')=?`)
          .all(sourceMessageId,sourceMessageId) as {request_id:string}[];
        for(const request of requests){
          const posts=postsForRequest(request.request_id);
          for(const post of posts){
            const prior=prepared.query('SELECT root_input_id AS root FROM presentation_messages WHERE generation=? AND event_sequence=?')
              .get(current.generation,post.sequence) as {root:string}|null;
            const nextRoot=resolveRoot(post.sessionId,post.messageId);
            if(!prior||!nextRoot||prior.root===nextRoot)continue;
            changedRoots.add(prior.root);changedRoots.add(nextRoot);
            prepared.query('UPDATE presentation_messages SET root_input_id=?,topic_id=? WHERE generation=? AND event_sequence=?')
              .run(nextRoot,topicOf(nextRoot),current.generation,post.sequence);
            writeDisplay(current.generation,post.sequence,post.sessionId,post.messageId);
          }
        }
      }
    }
    for(const postId of closedPosts)refreshClosedAnswer(current.generation,postId,changedRoots);
    for(const postId of collapsedPosts){
      const prior=prepared.query('SELECT event_sequence AS sequence,root_input_id AS root FROM presentation_messages WHERE generation=? AND message_id=?')
        .get(current.generation,postId) as {sequence:number;root:string}|null;
      if(!prior)continue;
      changedRoots.add(prior.root);
      prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation=? AND event_sequence=?').run(current.generation,prior.sequence);
      prepared.query('DELETE FROM presentation_message_display WHERE generation=? AND event_sequence=?').run(current.generation,prior.sequence);
      prepared.query('DELETE FROM presentation_messages WHERE generation=? AND event_sequence=?').run(current.generation,prior.sequence);
    }
    const dispatchesToReassign=new Set<string>();
    for(const root of movedRoots)if(root.startsWith('request:'))dispatchesToReassign.add(root.slice('request:'.length));
    for(const change of changes.filter(change=>change.source_table==='inbox_requests')){
      const linked=source.query('SELECT dispatches_json FROM inbox_requests WHERE request_id=?').get(change.row_key) as {dispatches_json:string}|null;
      for(const dispatch of linked?JSON.parse(linked.dispatches_json) as {requestId?:string}[]:[]){
        if(typeof dispatch.requestId==='string')dispatchesToReassign.add(dispatch.requestId);
      }
    }
    for(const requestId of dispatchesToReassign){
        const posts=postsForRequest(requestId);
        for(const post of posts){
          const prior=prepared.query('SELECT root_input_id AS root FROM presentation_messages WHERE generation=? AND event_sequence=?')
            .get(current.generation,post.sequence) as {root:string}|null;
          const root=resolveRoot(post.sessionId,post.messageId);
          if(!root||root===prior?.root)continue;
          if(prior)changedRoots.add(prior.root);
          changedRoots.add(root);
          writeInboxMessage(current.generation,{...post,root,entryKind:'post'});
        }
    }
    for(const eventId of changedReturnEvents){
      const inputId=`return:${eventId}`;
      const event=(source.query('SELECT kind FROM session_communication_events WHERE event_id=?').get(eventId)
        ??source.query('SELECT kind FROM session_peer_events WHERE event_id=?').get(eventId)) as {kind:string}|null;
      const existing=prepared.query(`SELECT DISTINCT root_input_id AS root FROM presentation_messages
        WHERE generation=? AND input_id=?`).all(current.generation,inputId) as {root:string}[];
      for(const row of existing)changedRoots.add(row.root);
      // The router's own result cites this input too; only the accepted return is the worker's answer.
      prepared.query(`UPDATE presentation_messages SET entry_kind=? WHERE generation=? AND input_id=? AND message_id=?`)
        .run(event?.kind==='final'?'final':'other',current.generation,inputId,inputId);
    }
    for(const row of newTopicEvents){insertTopicEvent.run(current.generation,row.topicId,row.sequence,row.sessionId,row.eventId);topics.writeEvent(current.generation,row.sequence);}
    for(const row of newOwnerMessages)writeOwnerVersion(current.generation,row);
    for(const turnId of turnsToRefresh){
      const results=source.query(`SELECT sequence,session_id AS sessionId,event_id AS messageId FROM session_owner_events
        WHERE turn_id=? AND kind='result'`).all(turnId) as {sequence:number;sessionId:number;messageId:string}[];
      for(const row of results){
        const prior=prepared.query('SELECT root_input_id AS root FROM presentation_messages WHERE generation=? AND event_sequence=?')
          .get(current.generation,row.sequence) as {root:string}|null;
        if(!prior)continue;
        const hidden=source.query(`SELECT 1 FROM session_owner_events event
          LEFT JOIN session_inputs input ON input.id=event.input_id
          WHERE event.sequence=? AND (${routedTurnResultSql} OR ${answeredByPostResultSql})`).get(row.sequence);
        if(hidden){
          prepared.query('DELETE FROM presentation_messages WHERE generation=? AND event_sequence=?').run(current.generation,row.sequence);
          prepared.query('DELETE FROM presentation_message_display WHERE generation=? AND event_sequence=?').run(current.generation,row.sequence);
          prepared.query('DELETE FROM presentation_message_detail_chunks WHERE generation=? AND event_sequence=?').run(current.generation,row.sequence);
          changedRoots.add(prior.root);
        }else writeDisplay(current.generation,row.sequence,row.sessionId,row.messageId);
      }
    }
    for(const change of changes){
      if(change.source_table==='session_inputs')writeInput(change.row_key);
      else if(change.source_table==='sessions'||change.source_table==='slack_agent_session_title_projections'
        ||change.source_table==='slack_agent_session_status_projections'){
        if(change.session_id)writeSession(change.session_id);
      }
    }
    cards.apply(current.generation,changes.map(change=>
      change.session_id&&(change.source_table==='slack_agent_session_title_projections'||change.source_table==='slack_agent_session_status_projections')
        ?{...change,source_table:'sessions',row_key:String(change.session_id)}:change));
    receipts.apply(receiptGeneration,changes);
    if(receiptRebuild)receipts.apply(receiptRebuild.generation,changes);
    receipts.refreshDue(receiptGeneration);
    topics.apply(current.generation,changes,changedRoots);
    areas.apply(current.generation,changes);
    labRequests.apply(current.generation,changes);
    // A legacy channel name/path is a fallback label for every session in that channel.
    // Process only affected sessions, in fixed pages; the worker remains off the owner loop.
    for(const channel of new Set(changes.filter(change=>change.source_table==='channels').map(change=>change.row_key))){
      let after=0;
      while(true){
        const rows=source.query(`SELECT id FROM sessions WHERE slack_channel_id=? AND id>?
          ORDER BY id LIMIT 100`).all(channel,after) as {id:number}[];
        if(!rows.length)break;
        for(const row of rows)writeSession(row.id);
        cards.apply(current.generation,rows.map(row=>({source_table:'sessions',row_key:String(row.id),
          session_id:row.id,sequence:changes.at(-1)!.sequence})));
        after=rows.at(-1)!.id;
      }
    }
  })();
  const applyMs=performance.now()-applyStarted,topicsStarted=performance.now();
  const topicContexts=new Map<number,ReturnType<PreparedTopics['context']>>();
  let topicsProcessed=0,topicContextBuilds=0,topicContextBuildMs=0;
  while(true){
    const drained=prepared.transaction(()=>{keepLease();return topics.drain(current.generation,20,topicContexts);})();
    topicsProcessed+=drained.processed;topicContextBuilds+=drained.contextBuilds;topicContextBuildMs+=drained.contextBuildMs;
    if(!drained.hasMore)break;
    await yieldProgress();
  }
  const topicsMs=performance.now()-topicsStarted,labStarted=performance.now();
  while(prepared.transaction(()=>{keepLease();return labRequests.drain(current.generation);})())await yieldProgress();
  const labMs=performance.now()-labStarted;
  prepared.transaction(()=>{
    keepLease();
    cards.checkpoint(current.generation,changes.at(-1)!.sequence);
    receipts.checkpoint(receiptGeneration,changes.at(-1)!.sequence);
    topics.checkpoint(current.generation,changes.at(-1)!.sequence);
    labRequests.checkpoint(current.generation,changes.at(-1)!.sequence);
    prepared.query('UPDATE presentation_message_meta SET event_watermark=?,source_head=?,dialogue_visibility_source_head=? WHERE singleton=1')
      .run(eventAfter,changes.at(-1)!.sequence,changes.at(-1)!.sequence);
  })();
  writeLogLine('info',JSON.stringify({event:'presentation_worker_batch',changes:changes.length,
    prepare_ms:Math.round(prepareMs),apply_ms:Math.round(applyMs),topic_phase_ms:Math.round(topicsMs),lab_phase_ms:Math.round(labMs),
    topics_processed:topicsProcessed,topic_context_builds:topicContextBuilds,
    topic_context_build_ms:Math.round(topicContextBuildMs)}));
}

const searchUpkeep=new PreparedSearchUpkeep(prepared,preparedPath,search,{
  generation:()=>meta().generation,
  indexMessage:indexOwnerMessage,
  inputsAfter:(after,limit)=>source.query('SELECT rowid,id FROM session_inputs WHERE rowid>? ORDER BY rowid LIMIT ?').all(after,limit) as {rowid:number;id:string}[],
  indexInput:writeInput,
  sessionsAfter:(after,limit)=>(source.query('SELECT id FROM sessions WHERE id>? ORDER BY id LIMIT ?').all(after,limit) as {id:number}[]).map(row=>row.id),
  indexSession:writeSession,
},keepLease,(event,fields)=>writeLogLine('info',JSON.stringify({event,...fields})));
let checkedDisplay=false,lastTopicCollection=0,touchBackfilled=false,lastFailureDetailAt=0,threadTextBackfilled=-1;
while(true){
  try {if(claimLease()){
    observation.emit();
    if(!checkedDisplay){
      const current=meta();
      const missing=current.ready&&prepared.query(`SELECT 1 FROM presentation_messages message
        LEFT JOIN presentation_message_display display ON display.generation=message.generation
          AND display.event_sequence=message.event_sequence
        WHERE message.generation=? AND display.event_sequence IS NULL LIMIT 1`).get(current.generation);
      if(missing)prepared.query('UPDATE presentation_message_meta SET ready=0 WHERE singleton=1').run();
      checkedDisplay=true;
    }
    await catchUp();observation.succeeded();
    maintainSearchIfDue();
    searchUpkeep.step();
    {
      // Messages prepared before thread search read every word: indexed a page per pass.
      const current=meta();
      if(current.ready&&threadTextBackfilled!==current.generation&&prepared.transaction(()=>{keepLease();
        return backfillThreadText(prepared,current.generation);})())threadTextBackfilled=current.generation;
    }
    if(!touchBackfilled){
      const current=meta();
      if(current.ready)touchBackfilled=!prepared.transaction(()=>{keepLease();
        return cards.backfillTouch(current.generation,head());})();
    }
  }else receiptRebuild=null;}
  catch(error){
    // Another worker may have refilled or abandoned the receipt shadow meanwhile; start it afresh.
    receiptRebuild=null;
    observation.failed();
    const failure=error instanceof Error?error:new Error(String(error));
    const now=Date.now(),includeDetail=now-lastFailureDetailAt>60_000;
    if(includeDetail)lastFailureDetailAt=now;
    writeLogLine('error',JSON.stringify({event:'presentation_message_worker_failed',error:String(error),
      ...(includeDetail?{code:typeof (error as {code?:unknown})?.code==='string'?(error as {code:string}).code:null,
        stack:failure.stack?.split('\n').slice(0,8).join('\n')??null}:{})}));
  }
  // A retained message should appear in a warm thread inside the interactive read budget;
  // the idle check is one indexed change-journal seek in this child, outside the owner loop.
  await Bun.sleep(100);
}
