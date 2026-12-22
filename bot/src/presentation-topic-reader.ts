import {inboxVisibilityReady} from './inbox-service-notice';
import {Database} from 'bun:sqlite';
import {existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {db} from './state';
import {presentationHead} from './presentation-changes';
import {awaitingOutside,observedDatabase} from './storage-observation';
import {readPreparedTopics,readPreparedIncoming,readPreparedTopicOverview,readPreparedTopicItems,readPreparedQuestions,
 readPreparedTopicChanges,readPreparedTopicResolution,readPreparedTopicChunk,readPreparedTopicEvents} from './prepared-topics';
import {readPreparedAreas,readPreparedArea,readPreparedThreadAreas} from './prepared-areas';

let connection:Database|null=null;
function prepared(){
 const directory=process.env.CONCIERGE_STATE_DIR;
 if(!directory)return null;
 const path=join(realpathSync(directory),'presentation.db');
 if(!existsSync(path))return null;
 if(!connection){const raw=new Database(path,{readonly:true});raw.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000');connection=observedDatabase(raw);}
 return connection.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='presentation_topics' LIMIT 1").get()
  &&inboxVisibilityReady(connection)?connection:null;
}
const indexing=()=>({complete:false,code:'presentation_indexing',appliedSequence:0,retryAfterMs:1000});
export const unpreparedTopics=()=>({topics:[],nextCursor:null,asOf:'',sorting:{count:0,captures:[]},coverage:indexing()});
export function preparedTopicEventDisplays(sequences:readonly number[]){
 const reader=prepared();return reader?readPreparedTopicEvents(reader,sequences):sequences.map(()=>null);
}
export function preparedTopics(options:Omit<Parameters<typeof readPreparedTopics>[1],'canonicalHead'>,requiredHead=presentationHead(db)){
 const reader=prepared();return reader?readPreparedTopics(reader,{...options,canonicalHead:requiredHead}):
  unpreparedTopics();
}
/** Live events make the device re-read its list while the presentation worker is still applying
 * the very change that caused them, and the worker's ordinary batches take 0.7 to 3.6 seconds
 * (Nov 10, 2026). So a first-page read is current through the ledger head seen when it entered:
 * it yields while the worker reaches that head, and later writes belong to later reads. Four
 * seconds covers those batches; a worker stalled longer still answers incomplete, and the device
 * keeps its rows and retries. A cursor page continues a walk whose first page already established
 * freshness; it needs the same generation (the cursor checks that) and the device's revision
 * check, never a newer head, or every busy minute tears a twenty-page walk. */
const LIST_CATCH_UP_MS=4000;
/** The change a list read must cover, after yielding while the worker reaches it. Only the agents'
 * `sessions topics list` command uses it now; his device reads through `preparedTopicsNow` below. */
export async function listReadHead(cursor:string|null|undefined,signal?:AbortSignal){
 if(cursor)return 0;
 const requiredHead=presentationHead(db),deadline=performance.now()+LIST_CATCH_UP_MS;
 const reader=prepared();
 const applied=()=>reader?.query('SELECT ready,source_head FROM presentation_topics_meta WHERE singleton=1').get() as {ready:number;source_head:number}|null|undefined;
 for(let state=applied();state?.ready&&state.source_head<requiredHead&&!signal?.aborted&&performance.now()<deadline;state=applied())
  // The worker is its own process: this is waiting outside the owner, not owner slowness.
  await awaitingOutside(()=>Bun.sleep(100));
 return requiredHead;
}
/** His Threads list, answered at once from the prepared copy. Waiting here for the worker (Nov 11)
 * held every read for up to four seconds, because the ledger head moves with all agent activity and
 * the worker is nearly always one batch behind: p95 went from 19 ms to 4,033 ms (Nov 12 nightly
 * review). A first page behind its admission head still answers incomplete, so the device keeps the
 * rows on screen, and it now asks again in one second rather than its five-second default. A cursor
 * page continues a walk whose first page already established freshness, as before. */
const LIST_BEHIND_RETRY_MS=1000;
export function preparedTopicsNow(options:Omit<Parameters<typeof readPreparedTopics>[1],'canonicalHead'>){
 const page=preparedTopics(options,options.cursor?0:presentationHead(db));
 return page.coverage.complete?page:{...page,coverage:{...page.coverage,retryAfterMs:LIST_BEHIND_RETRY_MS}};
}
export function preparedAreas(query:string|null,cursor:string|null,limit:number){
 const reader=prepared();return reader&&reader.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='presentation_areas'").get()?readPreparedAreas(reader,presentationHead(db),query,cursor,limit):
  {areas:[],nextCursor:null,coverage:indexing()};
}
export function preparedArea(id:string,cursor:string|null,limit:number){
 const reader=prepared();return reader&&reader.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='presentation_areas'").get()?readPreparedArea(reader,presentationHead(db),id,cursor,limit):
  {area:null,coverage:indexing()};
}
export function preparedThreadAreas(topicId:string,cursor:string|null,limit:number){
 const reader=prepared();return reader&&reader.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='presentation_area_threads'").get()
  ?readPreparedThreadAreas(reader,presentationHead(db),topicId,cursor,limit):{areas:[],nextCursor:null,coverage:indexing()};
}
export function preparedIncoming(options:Omit<Parameters<typeof readPreparedIncoming>[1],'canonicalHead'>){
 const reader=prepared();return reader?readPreparedIncoming(reader,{...options,canonicalHead:presentationHead(db)}):
  {items:[],nextCursor:null,coverage:indexing()};
}
/** Whether the prepared thread list exists yet. Until it does, the list is answered from the ledger
 * itself, because an empty "still indexing" page read as no threads at all (2026-10-08, the rebuild
 * after the newest-first change left his Threads empty for most of an hour). */
export function preparedTopicsReady(){
 const reader=prepared();if(!reader)return false;
 return !!(reader.query('SELECT ready FROM presentation_topics_meta WHERE singleton=1').get() as {ready:number}|null)?.ready;
}
export function preparedTopicOverview(id:string,filter:string){
 const reader=prepared();return reader?readPreparedTopicOverview(reader,id,presentationHead(db),filter):{topic:null,coverage:indexing()};
}
export function preparedTopicItems(options:Omit<Parameters<typeof readPreparedTopicItems>[1],'canonicalHead'>){
 const reader=prepared();return reader?readPreparedTopicItems(reader,{...options,canonicalHead:presentationHead(db)}):
  {items:[],nextCursor:null,coverage:indexing()};
}
export function preparedQuestions(options:Omit<Parameters<typeof readPreparedQuestions>[1],'canonicalHead'>){
 const reader=prepared();return reader?readPreparedQuestions(reader,{...options,canonicalHead:presentationHead(db)}):
  {topics:[],questions:[],nextCursor:null,coverage:indexing()};
}
export function preparedTopicChanges(after:string,limit:number){
 const reader=prepared();return reader?readPreparedTopicChanges(reader,after,presentationHead(db),limit):
  {changes:[],asOf:'',nextCursor:null,coverage:indexing()};
}
export function preparedTopicResolution(message:string){
 const reader=prepared();return reader?readPreparedTopicResolution(reader,message,presentationHead(db)):
  {topic:null,root:null,coverage:indexing()};
}
export function preparedTopicDetail(hash:string,part:number,topicId?:string){
 const reader=prepared();if(!reader)return null;
 const owned=topicId?reader.query(`SELECT 1 FROM presentation_topic_chunk_refs
   WHERE generation=(SELECT generation FROM presentation_topics_meta WHERE singleton=1) AND owner=? AND hash=? LIMIT 1`)
   .get(`topic:${topicId}`,hash):reader.query(`SELECT 1 FROM presentation_topic_chunk_refs
   WHERE generation=(SELECT generation FROM presentation_topics_meta WHERE singleton=1) AND hash=? LIMIT 1`).get(hash);
 if(!owned)return null;
 const chunk=readPreparedTopicChunk(reader,hash,part);if(!chunk)return null;
 return {content:chunk.text,nextPart:part+1<chunk.count?part+1:null,digest:hash,complete:part+1===chunk.count};
}
