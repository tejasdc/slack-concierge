#!/usr/bin/env bun
import {Database} from 'bun:sqlite';
import {closeSync,createReadStream,existsSync,mkdirSync,openSync,readFileSync,readSync,readdirSync,realpathSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {jsonLines} from '../src/json-lines';
import {CLAUDE_HELPER_CACHE_LIFETIME_MS,CLAUDE_MAIN_CACHE_LIFETIME_MS} from '../src/prompt-cache-lifetime';
import {closeRunnerMachineCalls} from '../src/runner-machine-calls';
import {recordTaskCosts,taskCostSeries} from '../src/task-cost-series';
import {decodeUsageSnapshot,ledgerFromUsageSnapshot,captureUsageLedgerSnapshot,encodeUsageSnapshot} from '../src/usage-breakdown-ledger-snapshot';
import {collectRunnerUsageReports} from '../src/provider-usage-report-client';
import {attributeWeeklyAllowance,nameAllowanceRows,weeklyReadings} from '../src/weekly-allowance-attribution';
import {isCodeEditTool,isThinkingModel} from '../src/implementation-models';
import {topModel} from '../src/model-escalation';
import {CURRENT_SOL_MODEL} from '../src/aliases';

type Counts={input:number;cacheWrite:number;cacheWrite1h:number;cacheRead:number;output:number};
type FileRow={offset:number;size:number;mtime:number;total_json:string};
const home=homedir();
const state=process.env.CONCIERGE_STATE_DIR??join(home,'.local/state/concierge');
const ledgerPath=process.env.USAGE_BREAKDOWN_LEDGER??join(state,'state.db');
const cachePath=process.env.USAGE_BREAKDOWN_CACHE??join(state,'usage-breakdown.db');
const empty=():Counts=>({input:0,cacheWrite:0,cacheWrite1h:0,cacheRead:0,output:0});
const number=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?Math.max(0,v):0;
const stamp=(v:unknown)=>typeof v==='string'?Date.parse(v):NaN;
let oneWeekAgo=Date.now()-7*86400_000;
let activeUsageWindowStartMs=oneWeekAgo;
let ledger:Database|null=null;
function ownerLedger(){return ledger??=new Database(ledgerPath,{readonly:true});}
mkdirSync(dirname(cachePath),{recursive:true});
const cache=new Database(cachePath);
cache.exec(`PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY,offset INTEGER NOT NULL,size INTEGER NOT NULL,mtime INTEGER NOT NULL,total_json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS records(path TEXT NOT NULL,record_id TEXT NOT NULL,provider TEXT NOT NULL,conversation TEXT NOT NULL,
   helper INTEGER NOT NULL,at_ms INTEGER NOT NULL,model TEXT, input INTEGER NOT NULL,cache_write INTEGER NOT NULL,
   cache_write_1h INTEGER NOT NULL,cache_read INTEGER NOT NULL,output INTEGER NOT NULL,source_account TEXT,parent_thread_id TEXT,
   first_usage INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(path,record_id));
 CREATE INDEX IF NOT EXISTS records_recent ON records(at_ms);
 CREATE TABLE IF NOT EXISTS edit_events(path TEXT NOT NULL,record_id TEXT NOT NULL,provider TEXT NOT NULL,conversation TEXT NOT NULL,
   helper INTEGER NOT NULL,at_ms INTEGER NOT NULL,model TEXT,provider_turn_id TEXT,tool_name TEXT NOT NULL,
   PRIMARY KEY(path,record_id));
 CREATE INDEX IF NOT EXISTS edit_events_recent ON edit_events(at_ms);
 CREATE TABLE IF NOT EXISTS web_events(path TEXT NOT NULL,record_id TEXT NOT NULL,provider TEXT NOT NULL,conversation TEXT NOT NULL,
   helper INTEGER NOT NULL,at_ms INTEGER NOT NULL,model TEXT,tool_name TEXT NOT NULL,PRIMARY KEY(path,record_id));
 CREATE INDEX IF NOT EXISTS web_events_recent ON web_events(at_ms);
 CREATE TABLE IF NOT EXISTS provider_record_sequence(id INTEGER PRIMARY KEY AUTOINCREMENT,path TEXT NOT NULL,record_id TEXT NOT NULL,at_ms INTEGER NOT NULL,UNIQUE(path,record_id));
 CREATE INDEX IF NOT EXISTS provider_record_sequence_time ON provider_record_sequence(at_ms);
 CREATE TABLE IF NOT EXISTS cache_boundaries(path TEXT NOT NULL,at_ms INTEGER NOT NULL,kind TEXT NOT NULL,
   PRIMARY KEY(path,at_ms,kind));
 CREATE INDEX IF NOT EXISTS cache_boundaries_recent ON cache_boundaries(at_ms);`);
if(!cache.query('PRAGMA table_info(records)').all().some((column:any)=>column.name==='provider_turn_id'))
  cache.exec('ALTER TABLE records ADD COLUMN provider_turn_id TEXT');
if(!cache.query('PRAGMA table_info(records)').all().some((column:any)=>column.name==='client_version'))
  cache.exec('ALTER TABLE records ADD COLUMN client_version TEXT');
if(!cache.query('PRAGMA table_info(records)').all().some((column:any)=>column.name==='source_account'))
  cache.exec('ALTER TABLE records ADD COLUMN source_account TEXT');
if(!cache.query('PRAGMA table_info(records)').all().some((column:any)=>column.name==='parent_thread_id'))
  cache.exec('ALTER TABLE records ADD COLUMN parent_thread_id TEXT');
if(!cache.query('PRAGMA table_info(records)').all().some((column:any)=>column.name==='first_usage'))
  cache.exec('ALTER TABLE records ADD COLUMN first_usage INTEGER NOT NULL DEFAULT 0');
function* walk(root:string):Generator<string>{
  if(!existsSync(root))return;
  const dirs=[root];
  while(dirs.length){
    const dir=dirs.pop()!;
    for(const item of readdirSync(dir,{withFileTypes:true})){
      const path=join(dir,item.name);
      if(item.isDirectory())dirs.push(path);
      else if(item.isFile()&&item.name.endsWith('.jsonl'))yield path;
    }
  }
}
type ProviderRoot={provider:'claude-code'|'codex';account:string;home:string;accountId?:string|null};
function configuredRoots():ProviderRoot[]{
  const raw=process.env.USAGE_BREAKDOWN_PROVIDER_ROOTS;
  if(!raw)return [];
  let parsed:any;try{parsed=JSON.parse(raw);}catch{throw new Error('INVALID_USAGE_BREAKDOWN_ROOTS');}
  if(!Array.isArray(parsed)||parsed.length>64||parsed.some(row=>!row||!['claude-code','codex'].includes(row.provider)
    ||typeof row.account!=='string'||!row.account||row.account.length>320||typeof row.home!=='string'||!row.home.startsWith('/')
    ||row.accountId!==undefined&&row.accountId!==null&&(typeof row.accountId!=='string'||row.accountId.length>128)))
    throw new Error('INVALID_USAGE_BREAKDOWN_ROOTS');
  return parsed;
}
const OUTSIDE_KEY='outside-concierge';
let codexRoots:(ProviderRoot&{prefix:string})[]|undefined;
const creatorByPath=new Map<string,string|null>();
/** The ChatGPT account that created a Codex transcript, from its first line (session_meta.creator_account_id). */
function codexCreatorAccountId(path:string):string|null{
  if(creatorByPath.has(path))return creatorByPath.get(path)!;
  let id:string|null=null;
  try{
    const fd=openSync(path,'r');
    try{
      const chunks:Buffer[]=[];let total=0;
      for(;;){const buffer=Buffer.alloc(64*1024);const read=readSync(fd,buffer,0,buffer.length,total);if(read<=0)break;
        const newline=buffer.subarray(0,read).indexOf(10);chunks.push(buffer.subarray(0,newline<0?read:newline));total+=read;
        if(newline>=0||total>=4*1024*1024)break;}
      const first=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const value=first?.type==='session_meta'?first.payload?.creator_account_id:null;
      id=typeof value==='string'&&value?value:null;
    }finally{closeSync(fd);}
  }catch{id=null;}
  creatorByPath.set(path,id);return id;
}
/**
 * The account of a Codex call that no Concierge turn claims (a command-line run, an experiment
 * harness). The transcript names the account that created it; a runner's account folders map that
 * identity to its label. Without one, a saved account folder names its own account and the shared
 * live login (~/.codex) the account it is signed into now. Until 2026-12-25 the runner's report never
 * read either, so 4,472 weak-model experiment calls on Dec 24 read as unknown; inferring the account
 * from Concierge turns then put 7,273 of them on a spent account, while every one of Dec 24's 1,634
 * transcripts names the Gmail account that ran them.
 */
function codexTranscriptAccount(path:string):string{
  codexRoots??=configuredRoots().map(item=>({...item,prefix:join(item.home,'sessions')}));
  const creator=codexCreatorAccountId(path);
  const named=creator?codexRoots.find(item=>item.provider==='codex'&&item.accountId===creator)?.account:undefined;
  if(named)return named;
  const root=codexRoots.find(item=>item.provider==='codex'&&(path===item.prefix||path.startsWith(`${item.prefix}/`)));
  return root?.account??'unknown Codex account';
}
/** The Mac peer still owns local provider turns, without a runner or account-home registry. */
function macPeerRoots():ProviderRoot[]{
  const roots:ProviderRoot[]=[
    {provider:'claude-code',account:'unknown',home:join(home,'.claude')},
    {provider:'codex',account:'unknown Codex account',home:join(home,'.codex')},
  ];
  const saved=join(home,'.codex-accounts');
  if(existsSync(saved))for(const entry of readdirSync(saved,{withFileTypes:true})){
    if(entry.isDirectory())roots.push({provider:'codex',account:'unknown Codex account',home:join(saved,entry.name)});
  }
  return roots.filter(root=>existsSync(join(root.home,root.provider==='claude-code'?'projects':'sessions')));
}
function countsClaude(u:any):Counts{return {input:number(u.input_tokens),cacheWrite:number(u.cache_creation_input_tokens)-number(u.cache_creation?.ephemeral_1h_input_tokens),cacheWrite1h:number(u.cache_creation?.ephemeral_1h_input_tokens),cacheRead:number(u.cache_read_input_tokens),output:number(u.output_tokens)};}
function countsCodex(u:any):Counts{return {input:Math.max(0,number(u.input_tokens)-number(u.cached_input_tokens)-number(u.cache_write_input_tokens)),cacheWrite:number(u.cache_write_input_tokens),cacheWrite1h:0,cacheRead:number(u.cached_input_tokens),output:number(u.output_tokens)};}
function insert(path:string,id:string,provider:string,conversation:string,helper:boolean,at:number,model:string|null,c:Counts,providerTurnId:string|null,clientVersion:string|null,sourceAccount:string|null=null,parentThreadId:string|null=null,firstUsage=false){
  if(at<activeUsageWindowStartMs||at>Date.now()+60000)return;
  cache.query(`INSERT OR IGNORE INTO records
    (path,record_id,provider,conversation,helper,at_ms,model,input,cache_write,cache_write_1h,cache_read,output,provider_turn_id,client_version,source_account,parent_thread_id,first_usage)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(path,id,provider,conversation,helper?1:0,at,model,c.input,c.cacheWrite,c.cacheWrite1h,c.cacheRead,c.output,providerTurnId,clientVersion,sourceAccount,parentThreadId,firstUsage?1:0);
}
function insertEdit(path:string,id:string,provider:string,conversation:string,helper:boolean,at:number,model:string|null,providerTurnId:string|null,toolName:string){
  if(at<activeUsageWindowStartMs||at>Date.now()+60000)return;
  cache.query(`INSERT OR IGNORE INTO edit_events(path,record_id,provider,conversation,helper,at_ms,model,provider_turn_id,tool_name)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(path,id,provider,conversation,helper?1:0,at,model,providerTurnId,toolName);
}
function insertWeb(path:string,id:string,provider:string,conversation:string,helper:boolean,at:number,model:string|null,toolName:string){
  if(at<activeUsageWindowStartMs||at>Date.now()+60000)return;
  cache.query(`INSERT OR IGNORE INTO web_events(path,record_id,provider,conversation,helper,at_ms,model,tool_name)
    VALUES(?,?,?,?,?,?,?,?)`).run(path,id,provider,conversation,helper?1:0,at,model,toolName);
}
async function scan(path:string,provider:'claude-code'|'codex'){
  const stat=statSync(path), prior=cache.query('SELECT * FROM files WHERE path=?').get(path) as FileRow|null;
  if(prior&&prior.size===stat.size&&prior.mtime===stat.mtimeMs
    &&(JSON.parse(prior.total_json) as {schemaVersion?:number}).schemaVersion===6)return;
  // A file older than this scan's window cannot add a row to its report, so its rows go without
  // rereading its bytes. Its cursor goes too: a later scan with a wider window (the week report after
  // a narrower page read) must read it again. Until 2026-12-25 the file was marked read instead, and
  // one hour-wide read hid 1,269 of Dec 24's Codex transcripts from every later report.
  if(stat.mtimeMs<activeUsageWindowStartMs){
    if(prior){
      cache.query('DELETE FROM records WHERE path=?').run(path);
      cache.query('DELETE FROM edit_events WHERE path=?').run(path);
      cache.query('DELETE FROM web_events WHERE path=?').run(path);
      cache.query('DELETE FROM cache_boundaries WHERE path=?').run(path);
      cache.query('DELETE FROM files WHERE path=?').run(path);
    }
    return;
  }
  let offset=prior&&prior.size<=stat.size?prior.offset:0;
  if(prior&&prior.size>stat.size){cache.query('DELETE FROM records WHERE path=?').run(path);cache.query('DELETE FROM edit_events WHERE path=?').run(path);cache.query('DELETE FROM web_events WHERE path=?').run(path);cache.query('DELETE FROM cache_boundaries WHERE path=?').run(path);offset=0;}
  let previous:any=prior&&offset?JSON.parse(prior.total_json):null;
  // Rebuild older cursors once: Claude needs the first response and compaction markers,
  // while Codex needs native per-response usage rather than cumulative event deltas.
  if(previous?.schemaVersion!==6){
    cache.query('DELETE FROM records WHERE path=?').run(path);
    cache.query('DELETE FROM edit_events WHERE path=?').run(path);
    cache.query('DELETE FROM web_events WHERE path=?').run(path);
    cache.query('DELETE FROM cache_boundaries WHERE path=?').run(path);
    offset=0;previous=null;
  }
  let total:Counts=previous?.counts??empty(),model:string|null=previous?.model??null;
  let providerTurnId:string|null=previous?.providerTurnId??null;
  let firstUsageId:string|null=previous?.firstUsageId??null;
  let nativeCodexUsageSeen=previous?.nativeCodexUsageSeen??false;
  let codexClientVersion:string|null=previous?.clientVersion??null;
  let codexParentThreadId:string|null=previous?.parentThreadId??null;
  let lastLegacyCodex:{id:string;at:number;counts:Counts}|null=null;
  // A partial trailing line is revisited on the next scan.
  const stream=createReadStream(path,{start:offset,highWaterMark:256*1024});
  const lines=jsonLines(stream);
  const conversation=provider==='claude-code'?(path.includes('/subagents/')?basename(dirname(dirname(path))):basename(path,'.jsonl'))
    :basename(path,'.jsonl').match(/([0-9a-f]{8}-[0-9a-f-]{27,})$/)?.[1]??basename(path,'.jsonl');
  const helper=provider==='claude-code'&&path.includes('/subagents/');
  let atByte=offset;
  for await(const line of lines){
    const bytes=Buffer.byteLength(line)+1;
    if(atByte+bytes>stat.size)break;
    try{
      if(provider==='claude-code'&&!line.includes('"usage"')&&!line.includes('"compact_boundary"')&&!line.includes('"tool_use"')){atByte+=bytes;continue;}
      if(provider==='codex'&&!line.includes('"token_count"')&&!line.includes('"token_usage_record"')
        &&!line.includes('"turn_context"')&&!line.includes('"compacted"')&&!line.includes('"session_meta"')
        &&!line.includes('"item_completed"')&&!line.includes('"custom_tool_call"')){atByte+=bytes;continue;}
      const row=JSON.parse(line),at=stamp(row.timestamp);
      if(provider==='codex'&&row.type==='session_meta'){
        if(typeof row.payload?.cli_version==='string')codexClientVersion=row.payload.cli_version;
        codexParentThreadId=typeof row.payload?.parent_thread_id==='string'?row.payload.parent_thread_id:null;
      }
      if(provider==='codex'&&row.type==='turn_context'){
        if(typeof row.payload?.model==='string')model=row.payload.model;
        if(typeof row.payload?.turn_id==='string')providerTurnId=row.payload.turn_id;
      }
      if(provider==='claude-code'&&row.type==='assistant'&&Array.isArray(row.message?.content))
        for(const part of row.message.content)if(part?.type==='tool_use'&&typeof part.id==='string'){
          if(isCodeEditTool(part.name,part.input))insertEdit(path,part.id,provider,conversation,helper,at,row.message.model??null,null,String(part.name));
          if(/^(WebSearch|WebFetch|web_search|web_fetch)$/.test(String(part.name)))
            insertWeb(path,part.id,provider,conversation,helper,at,row.message.model??null,String(part.name));
        }
      if(provider==='codex'&&row.type==='response_item'&&row.payload?.type==='custom_tool_call'
        &&typeof row.payload.input==='string'&&/\btools\.web__run\s*\(/.test(row.payload.input))
        insertWeb(path,String(row.payload.call_id??row.ordinal??atByte),provider,conversation,!!codexParentThreadId,at,model,'web__run');
      if(provider==='codex'&&row.type==='event_msg'&&row.payload?.type==='item_completed'){
        const item=row.payload.item;
        if(item&&isCodeEditTool(item.type,item.command))
          insertEdit(path,String(item.id??row.ordinal??atByte),provider,conversation,!!codexParentThreadId,at,model,
            typeof row.payload.turn_id==='string'?row.payload.turn_id:providerTurnId,String(item.type));
      }
      if((provider==='claude-code'&&row.type==='system'&&row.subtype==='compact_boundary')
        ||(provider==='codex'&&row.type==='compacted'))
        if(Number.isFinite(at))cache.query('INSERT OR IGNORE INTO cache_boundaries VALUES(?,?,?)').run(path,at,'compaction');
      if(provider==='claude-code'&&row.type==='assistant'&&row.message?.usage&&row.message?.id){
        if(!firstUsageId&&offset===0)firstUsageId=row.message.id;
        insert(path,row.message.id,provider,conversation,helper,at,row.message.model??null,countsClaude(row.message.usage),null,
          typeof row.version==='string'?row.version:null,null,null,firstUsageId===row.message.id);
      }
      if(provider==='codex'&&row.type==='token_usage_record'&&row.payload?.usage
        &&typeof row.payload.response_id==='string'){
        const counts=countsCodex(row.payload.usage);
        if(!nativeCodexUsageSeen&&lastLegacyCodex&&Math.abs(at-lastLegacyCodex.at)<2000
          &&JSON.stringify(counts)===JSON.stringify(lastLegacyCodex.counts)){
          cache.query('DELETE FROM records WHERE path=? AND record_id=?').run(path,lastLegacyCodex.id);
          if(firstUsageId===lastLegacyCodex.id)firstUsageId=row.payload.response_id;
        }
        nativeCodexUsageSeen=true;
        const id=row.payload.response_id;
        if(!firstUsageId&&offset===0)firstUsageId=id;
        insert(path,id,provider,conversation,!!codexParentThreadId,at,model,counts,
          typeof row.payload.turn_id==='string'?row.payload.turn_id:providerTurnId,codexClientVersion,null,codexParentThreadId,firstUsageId===id);
      }
      if(provider==='codex'&&row.type==='event_msg'&&row.payload?.type==='token_count'&&row.payload.info?.total_token_usage){
        const next=countsCodex(row.payload.info.total_token_usage);
        const delta={input:Math.max(0,next.input-total.input),cacheWrite:Math.max(0,next.cacheWrite-total.cacheWrite),cacheWrite1h:0,
          cacheRead:Math.max(0,next.cacheRead-total.cacheRead),output:Math.max(0,next.output-total.output)};
        if(!nativeCodexUsageSeen&&Object.values(delta).some(Boolean)){
          const id=String(row.ordinal??atByte);
          if(!firstUsageId&&offset===0)firstUsageId=id;
          insert(path,id,provider,conversation,!!codexParentThreadId,at,model,delta,providerTurnId,codexClientVersion,null,codexParentThreadId,firstUsageId===id);
          lastLegacyCodex={id,at,counts:delta};
        }
        total=next;
      }
    }catch{/* incomplete or malformed transcript row; retain the rest */}
    atByte+=bytes;
  }
  cache.query('INSERT INTO files VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET offset=excluded.offset,size=excluded.size,mtime=excluded.mtime,total_json=excluded.total_json')
    .run(path,Math.min(atByte,stat.size),stat.size,stat.mtimeMs,JSON.stringify({schemaVersion:6,counts:total,model,
      providerTurnId,firstUsageId,nativeCodexUsageSeen,clientVersion:codexClientVersion,parentThreadId:codexParentThreadId}));
}
function midnight(zone:string,now=Date.now()){
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(now));
  const [year,month,date]=day.split('-').map(Number);
  let guess=Date.UTC(year,month-1,date);
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:zone,hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit'});
  for(let n=0;n<3;n++){
    const p=Object.fromEntries(parts.formatToParts(new Date(guess)).map(x=>[x.type,Number(x.value)]));
    const local=Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second);
    guess+=Date.UTC(year,month-1,date)-local;
  }
  return guess;
}
const pricing:Record<string,{input:number;cacheWrite:number;cacheWrite1h:number;cacheRead:number;output:number}>={
  'claude-opus-5-5':{input:4,cacheWrite:5,cacheWrite1h:8,cacheRead:.2,output:20},
  'claude-opus-5':{input:5,cacheWrite:6.25,cacheWrite1h:10,cacheRead:.5,output:25},
  'claude-fable-5-2':{input:8,cacheWrite:10,cacheWrite1h:16,cacheRead:.2,output:40},
  'claude-fable-5-1':{input:10,cacheWrite:12.5,cacheWrite1h:20,cacheRead:.25,output:50},
  'claude-sonnet-5':{input:2,cacheWrite:2.5,cacheWrite1h:4,cacheRead:.2,output:10},
  'claude-sonnet-5-5':{input:2,cacheWrite:2.5,cacheWrite1h:4,cacheRead:.2,output:10},
  'claude-haiku-5-5':{input:.1,cacheWrite:.125,cacheWrite1h:.2,cacheRead:.01,output:.5},
  'claude-haiku-4-5':{input:1,cacheWrite:1.25,cacheWrite1h:2,cacheRead:.1,output:5},
  'claude-haiku-4-5-20251001':{input:1,cacheWrite:1.25,cacheWrite1h:2,cacheRead:.1,output:5},
  'gpt-6.2-sol':{input:2,cacheWrite:2.5,cacheWrite1h:0,cacheRead:.1,output:10},
  'gpt-6.3-astra':{input:8,cacheWrite:10,cacheWrite1h:0,cacheRead:.4,output:40},
  'gpt-6.2-astra':{input:8,cacheWrite:10,cacheWrite1h:0,cacheRead:.4,output:40},
  'gpt-6.1-sol':{input:2,cacheWrite:2.5,cacheWrite1h:0,cacheRead:.1,output:10},
  'gpt-6-sol':{input:2,cacheWrite:2.5,cacheWrite1h:0,cacheRead:.2,output:10},
  'gpt-5.6-sol':{input:4,cacheWrite:5,cacheWrite1h:0,cacheRead:.4,output:20},
  'gpt-6-astra':{input:10,cacheWrite:12.5,cacheWrite1h:0,cacheRead:1,output:50},
  'gpt-6-luna':{input:.1,cacheWrite:.125,cacheWrite1h:0,cacheRead:.01,output:.5},
};
function price(provider:string,model:string|null){return pricing[model??'']??(provider==='claude-code'?pricing['claude-opus-5-5']!:pricing[CURRENT_SOL_MODEL]!);}
type RecordRow={path:string;record_id:string;provider:string;conversation:string;helper:number;at_ms:number;model:string|null;
  input:number;cache_write:number;cache_write_1h:number;cache_read:number;output:number;provider_turn_id:string|null;client_version:string|null;
  source_account:string|null;parent_thread_id:string|null;first_usage:number};
type Session={id:number;agent_session_uuid:string;native_metadata_json:string;provider_id:string};
type Turn={id:number;session_id:number;status:string;provider_turn_id:string|null;provider_started_at:string|null;ended_at:string|null;
  systemInstructionsSha256:string|null;effort:string|null;topic_id:string|null;trigger:string|null;task_id:string|null;startMs:number;endMs:number};
type ScheduledFiring={id:number;session_id:number;status:string;saved_root_id:number;saved_sequence:number;saved_fire_at_ms:number;
  provider_started_at:string|null;provider_duration_ms:number|null;ended_at:string|null};
type CallMix={totalCalls:number;helperCalls:number;models:Map<string,{calls:number;helperCalls:number}>};
type EditMix={totalEdits:number;helperEdits:number;models:Map<string,{edits:number;helperEdits:number}>};
const newEditMix=():EditMix=>({totalEdits:0,helperEdits:0,models:new Map()});
function addEdit(mix:EditMix,model:string|null,helper:boolean){
  mix.totalEdits++;mix.helperEdits+=Number(helper);
  const name=model??'unreported',prior=mix.models.get(name)??{edits:0,helperEdits:0};
  prior.edits++;prior.helperEdits+=Number(helper);mix.models.set(name,prior);
}
function editMixView(mix:EditMix){return {totalEdits:mix.totalEdits,helperEdits:mix.helperEdits,
  mainEdits:mix.totalEdits-mix.helperEdits,helperShare:mix.totalEdits?mix.helperEdits/mix.totalEdits:0,
  byModel:[...mix.models].map(([model,value])=>({model,...value,mainEdits:value.edits-value.helperEdits,
    share:mix.totalEdits?value.edits/mix.totalEdits:0})).sort((a,b)=>b.edits-a.edits)};}
const newCallMix=():CallMix=>({totalCalls:0,helperCalls:0,models:new Map()});
function addCall(mix:CallMix,model:string|null,helper:boolean){
  mix.totalCalls++;mix.helperCalls+=Number(helper);
  const name=model??'unreported',prior=mix.models.get(name)??{calls:0,helperCalls:0};
  prior.calls++;prior.helperCalls+=Number(helper);mix.models.set(name,prior);
}
function callMixView(mix:CallMix){return {totalCalls:mix.totalCalls,helperCalls:mix.helperCalls,
  mainCalls:mix.totalCalls-mix.helperCalls,helperShare:mix.totalCalls?mix.helperCalls/mix.totalCalls:0,
  byModel:[...mix.models].map(([model,value])=>({model,...value,mainCalls:value.calls-value.helperCalls,
    share:mix.totalCalls?value.calls/mix.totalCalls:0})).sort((a,b)=>b.calls-a.calls)};}
function report(period:'today'|'week',since:number,zone:string){
  const ledger=ownerLedger();
  const routeTables=(ledger.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_communication_requests','session_peer_requests','usage_policy_requests')").all() as {name:string}[]).map(row=>row.name);
  const routeRows=routeTables.flatMap(table=>ledger.query(`SELECT request_id,source_session_id,payload_json,created_at_ms FROM ${table}
    WHERE created_at_ms>=? AND (json_extract(payload_json,'$.purpose') IN ('research','design-critique','design-review')
      OR json_extract(payload_json,'$.implementation')=1)`).all(since) as
    {request_id:string;source_session_id:number;payload_json:string;created_at_ms:number}[]);
  const seenRoutes=new Set<string>();
  const policyRequests=routeRows.flatMap(row=>{
    if(seenRoutes.has(row.request_id))return [];seenRoutes.add(row.request_id);
    const payload=JSON.parse(row.payload_json);
    return [{requestId:row.request_id,sessionId:row.source_session_id,purpose:payload.purpose as string|null,
      implementation:payload.implementation===true,
      route:payload.provider==='chatgpt'&&payload.effort==='pro'?'chatgpt-pro':String(payload.provider??'unknown'),
      reason:typeof payload.providerReason==='string'?payload.providerReason:null}];
  });
  const researchRequests=policyRequests.filter(row=>!!row.purpose);
  const implementationHandoffs=policyRequests.filter(row=>row.implementation);
  const researchView=(rows:typeof researchRequests)=>({total:rows.length,chatgptPro:rows.filter(row=>row.route==='chatgpt-pro').length,
    other:rows.filter(row=>row.route!=='chatgpt-pro').length,
    byRoute:Object.entries(rows.reduce((counts:Record<string,number>,row)=>{
      counts[row.route]=(counts[row.route]??0)+1;return counts;},{})).map(([route,count])=>({route,count})),
    alternateRoutes:rows.filter(row=>row.route!=='chatgpt-pro')});
  const researchBySession=new Map<number,typeof researchRequests>();
  for(const row of researchRequests){const list=researchBySession.get(row.sessionId)??[];list.push(row);researchBySession.set(row.sessionId,list);}
  const implementationReasons=(ledger.query(`SELECT session_id,turn_id,payload_json,created_at FROM session_owner_events
    WHERE kind='implementation_top_model_reason' AND created_at>=?`).all(new Date(since).toISOString().slice(0,19).replace('T',' ')) as
    {session_id:number;turn_id:number;payload_json:string;created_at:string}[]).map(row=>({sessionId:row.session_id,turnId:row.turn_id,
      reason:String(JSON.parse(row.payload_json).reason??''),at:`${row.created_at}Z`}));
  const implementationHolds=ledger.query(`SELECT DISTINCT session_id,turn_id FROM session_owner_events
    WHERE kind='implementation_edit_hold' AND created_at>=?`).all(new Date(since).toISOString().slice(0,19).replace('T',' ')) as {session_id:number;turn_id:number}[];
  const sessions=new Map((ledger.query("SELECT id,agent_session_uuid,native_metadata_json,provider_id FROM sessions WHERE agent_session_uuid IS NOT NULL").all() as Session[])
    .map(s=>[`${s.provider_id}:${s.agent_session_uuid}`,s]));
  const events=ledger.query("SELECT event.session_id,event.turn_id,event.created_at,json_extract(event.payload_json,'$.account') AS account,json_extract(event.payload_json,'$.provider') AS provider FROM session_owner_events event WHERE event.kind='account' ORDER BY event.session_id,event.created_at").all() as {session_id:number;turn_id:number|null;created_at:string;account:string;provider:string|null}[];
  const accounts=new Map<number,{at:number;name:string}[]>();
  const accountsByTurn=new Map<number,string>();
  for(const e of events){const a=accounts.get(e.session_id)??[];a.push({at:Date.parse(e.created_at+'Z'),name:e.account});accounts.set(e.session_id,a);
    if(e.turn_id!==null)accountsByTurn.set(e.turn_id,e.account);}
  const turns=(ledger.query(`SELECT turn.id,turn.session_id,turn.status,turn.provider_turn_id,turn.provider_started_at,turn.ended_at,turn.topic_id,turn.trigger,turn.task_id,
    json_extract(identity.payload_json,'$.systemInstructionsSha256') AS systemInstructionsSha256,
    json_extract(identity.payload_json,'$.effort') AS effort
    FROM turns turn LEFT JOIN session_owner_events identity ON identity.sequence=(
      SELECT MAX(sequence) FROM session_owner_events WHERE turn_id=turn.id AND kind='prompt_cache_identity')
    WHERE turn.provider_started_at IS NOT NULL AND (turn.ended_at IS NULL OR turn.ended_at>=datetime(?/1000,'unixepoch'))`).all(oneWeekAgo) as Turn[])
    .map(t=>({...t,startMs:Date.parse(`${t.provider_started_at}Z`),endMs:t.ended_at?Date.parse(`${t.ended_at}Z`):Date.now()}));
  const turnsBySession=new Map<number,Turn[]>();
  for(const turn of turns){const list=turnsBySession.get(turn.session_id)??[];list.push(turn);turnsBySession.set(turn.session_id,list);}
  const boundaries=new Map<string,number[]>();
  for(const b of cache.query('SELECT path,at_ms FROM cache_boundaries WHERE at_ms>=? ORDER BY at_ms').all(oneWeekAgo) as {path:string;at_ms:number}[]){
    const list=boundaries.get(b.path)??[];list.push(b.at_ms);boundaries.set(b.path,list);
  }
  const firstUsageByPath=new Map((cache.query('SELECT path,total_json FROM files').all() as {path:string;total_json:string}[])
    .map(file=>[file.path,(JSON.parse(file.total_json) as {firstUsageId?:string}).firstUsageId??null] as const));
  const codexParents=new Map<string,string>();
  for(const file of cache.query('SELECT path,total_json FROM files WHERE path LIKE ? OR path LIKE ?').all('%.jsonl','runner:%') as {path:string;total_json:string}[]){
    const details=JSON.parse(file.total_json) as {parentThreadId?:string;conversation?:string};
    const conversation=details.conversation??basename(file.path,'.jsonl').match(/([0-9a-f]{8}-[0-9a-f-]{27,})$/)?.[1]??'';
    if(details.parentThreadId&&conversation)codexParents.set(conversation,details.parentThreadId);
  }
  const rootConversation=(id:string)=>{let current=id;const seen=new Set<string>();
    while(codexParents.has(current)&&!seen.has(current)){seen.add(current);current=codexParents.get(current)!;}return current;};
  const sessionEscalations=(ledger.query("SELECT sequence,session_id,created_at,json_extract(payload_json,'$.model') AS model FROM session_owner_events WHERE kind='model_escalation'").all() as {sequence:number;session_id:number;created_at:string;model:string}[])
    .map(event=>({key:`owner:${event.sequence}`,at:Date.parse(`${event.created_at}Z`),model:event.model,sessionId:event.session_id,providerSessionId:null as string|null}));
  let commandEscalations:{key:string;at:number;model:string;sessionId:null;providerSessionId:string|null}[]=[];
  const escalationLog=join(state,'model-escalations.jsonl');
  if(existsSync(escalationLog))commandEscalations=readFileSync(escalationLog,'utf8').split('\n').flatMap(line=>{
    try{const event=JSON.parse(line);return typeof event.model==='string'?[{key:typeof event.attemptId==='string'?`command:${event.attemptId}`:`command:${createHash('sha256').update(line).digest('hex')}`,at:Date.parse(event.at),model:event.model,sessionId:null,
      providerSessionId:typeof event.providerSessionId==='string'?event.providerSessionId:null}]:[];}catch{return [];}
  });
  // The launcher and later native prompts share an attempt ID. Keep the first
  // authorization time while retaining the provider session learned by the hook.
  const attempts=new Map<string,typeof commandEscalations[number]>();
  for(const event of commandEscalations){
    const key=JSON.stringify([event.key,event.model]);
    const prior=attempts.get(key);
    if(!prior)attempts.set(key,{...event});
    else if(!prior.providerSessionId||!event.providerSessionId||prior.providerSessionId===event.providerSessionId){
      prior.at=Math.min(prior.at,event.at);
      prior.providerSessionId??=event.providerSessionId;
    }else attempts.set(JSON.stringify([event.key,event.model,event.providerSessionId]),{...event});
  }
  const allEscalations=[...sessionEscalations,...attempts.values()];
  const escalations=allEscalations.filter(event=>event.at>=since);
  const explainedTopCall=(model:string|null,sessionId:number|null,conversation:string,at:number)=>
    !topModel(model)||allEscalations.some(event=>event.model===model&&event.at<=at
      &&((sessionId!==null&&event.sessionId===sessionId)||event.providerSessionId===conversation));
  const escalationModels=Object.entries(escalations.reduce((counts:Record<string,number>,event)=>{
    const model=event.model??'unreported';counts[model]=(counts[model]??0)+1;return counts;
  },{}));
  const groups=new Map<string,any>();
  const attributionBuckets=new Map<string,{provider:string;account:string;window:string;atMs:number;sessionId:string|null;topicId:string|null;
    routineRootId:number|null;weighted:number;raw:Counts;calls:number;conversation:string|null;unlinked:string|null;task:string|null}>();
  // Per task, which models and which starts its cost came from: one small entry per task, not per bucket.
  const taskMix=new Map<string,{models:Record<string,number>;triggers:Record<string,number>}>();
  const scheduled=(ledger.query(`SELECT id,session_id,status,saved_root_id,saved_sequence,saved_fire_at_ms,
    provider_started_at,provider_duration_ms,ended_at FROM turns
    WHERE saved_kind='scheduled' AND saved_repeat_ms IS NOT NULL AND saved_root_id IS NOT NULL
      AND saved_fire_at_ms>=? ORDER BY saved_fire_at_ms,id`).all(since) as ScheduledFiring[])
    .map(t=>({...t,providerStartMs:t.provider_started_at?Date.parse(`${t.provider_started_at}Z`):null,
      endedMs:t.ended_at?Date.parse(`${t.ended_at}Z`):null,raw:empty(),weighted:0,usageRecords:0}));
  const scheduledBySession=new Map<number,typeof scheduled>();
  for(const firing of scheduled){const list=scheduledBySession.get(firing.session_id)??[];list.push(firing);scheduledBySession.set(firing.session_id,list);}
  const fallbackModels=new Set<string>();
  const rows=cache.query(`SELECT path,record_id,provider,conversation,helper,at_ms,model,input,cache_write,cache_write_1h,cache_read,output,
    provider_turn_id,client_version,source_account,parent_thread_id,first_usage FROM records WHERE at_ms>=? ORDER BY path,at_ms,record_id`).all(oneWeekAgo) as RecordRow[];
  const calls:any[]=[];
  const overallMix=newCallMix();
  const overallEditMix=newEditMix(),accountEdits=new Map<string,EditMix>(),sessionEdits=new Map<string,EditMix>();
  const unknownEvidence:{atMs:number;provider:string;gapMs:number|null;instructions:'same'|'changed'|'unavailable';accountKnown:boolean}[]=[];
  const callsByTurn=new Map<number,{turnId:number;sessionId:number;provider:string;account:string;status:string;raw:Counts;callCount:number;
    flaggedCallCount:number;unknownCauseCount:number}>();
  const previousByPath=new Map<string,{row:RecordRow;turn:Turn|null}>();
  // Concierge mirrors each Claude conversation into every account home, so one
  // provider response appears in several transcript files. A response belongs to
  // its conversation, not to a file: count it once. Each copy still advances its
  // own path's cache-cause chain so the counted copy keeps its predecessor.
  const countedRecordIds=new Set<string>();
  for(const r of rows){
    const recordKey=JSON.stringify([r.provider,r.conversation,r.record_id]);
    const mirroredCopy=countedRecordIds.has(recordKey);
    countedRecordIds.add(recordKey);
    const owningConversation=r.provider==='codex'?rootConversation(r.conversation):r.conversation;
    const isHelper=!!r.helper||owningConversation!==r.conversation;
    const helperId=isHelper?(r.provider==='codex'?r.conversation:basename(r.path,'.jsonl')):null;
    const s=sessions.get(`${r.provider}:${owningConversation}`),meta=s?JSON.parse(s.native_metadata_json):{};
    const candidates=s?turnsBySession.get(s.id)??[]:[];
    const exact=r.provider_turn_id?candidates.filter(t=>t.provider_turn_id===r.provider_turn_id):[];
    const matched=exact.length?exact:candidates.filter(t=>r.at_ms>=t.startMs&&r.at_ms<=t.endMs);
    const turn=matched.length===1?matched[0]!:null;
    const accountEvents=s?accounts.get(s.id)??[]:[];
    let account='unknown';for(const e of accountEvents){if(e.at<=r.at_ms)account=e.name;else break;}
    if(turn&&accountsByTurn.has(turn.id))account=accountsByTurn.get(turn.id)!;
    // Codex homes have separate transcript trees; Claude's shared history gives no account for an unrelated process.
    if(r.provider==='codex'&&account==='unknown')account=r.source_account??codexTranscriptAccount(r.path);
    const project=meta.project?basename(meta.project):meta.cwd?basename(meta.cwd):null;
    const kind=!s?'outside Concierge':isHelper?'helper sub-agents':project==='slack-inbox'?'Inbox router':project??'ordinary sessions';
    const weights=price(r.provider,r.model);
    const previous=previousByPath.get(r.path);
    const rewritten=r.input+r.cache_write+r.cache_write_1h;
    const context=rewritten+r.cache_read;
    const reasons:string[]=[];
    const possibleReasons:string[]=[];
    if(previous){
      if(previous.row.model&&r.model&&previous.row.model!==r.model)reasons.push('model_changed');
      if(previous.row.client_version&&r.client_version&&previous.row.client_version!==r.client_version)reasons.push('client_version_changed');
      if(previous.turn&&turn&&previous.turn.id!==turn.id){
        const before=accountsByTurn.get(previous.turn.id),after=accountsByTurn.get(turn.id);
        if(before&&after&&before!==after)reasons.push('account_changed');
        if(previous.turn.systemInstructionsSha256&&turn.systemInstructionsSha256
          &&previous.turn.systemInstructionsSha256!==turn.systemInstructionsSha256){
          if(r.provider==='claude-code')possibleReasons.push('submitted_instructions_changed');
          else reasons.push('system_instructions_changed');
        }
        if(previous.turn.effort!==null&&turn.effort!==null&&previous.turn.effort!==turn.effort)reasons.push('effort_changed');
      }
      if((boundaries.get(r.path)??[]).some(at=>at>previous.row.at_ms&&at<=r.at_ms))reasons.push('compaction_observed');
      // A gap past the configured cache lifetime makes a rewrite unsurprising; it
      // does not prove that expiry caused this particular rewrite.
      const elapsed=r.at_ms-previous.row.at_ms;
      if(r.provider==='claude-code'){
        const lifetime=previous.row.helper&&previous.row.cache_write_1h===0
          ?CLAUDE_HELPER_CACHE_LIFETIME_MS:CLAUDE_MAIN_CACHE_LIFETIME_MS;
        if(elapsed>=lifetime)reasons.push('cache_lifetime_elapsed');
      }
    }
    const isFirstCall=!previous&&firstUsageByPath.get(r.path)===r.record_id;
    if(isFirstCall)reasons.push('first_call');
    // Keep the diagnostic threshold identical to the 48-hour incident measurement.
    const largeMiss=context>50_000&&rewritten>context/2;
    const expectedReason=isFirstCall||reasons.includes('compaction_observed')||reasons.includes('cache_lifetime_elapsed');
    const largeUnexpected=largeMiss&&!!previous&&!expectedReason;
    const cause={status:!largeMiss?'not_applicable':expectedReason?'expected':reasons.length?'observed':'unknown',
      reasons:largeMiss?reasons:[],possibleReasons:largeMiss?possibleReasons:[]};
    if(cause.status==='unknown'&&!mirroredCopy)unknownEvidence.push({atMs:r.at_ms,provider:r.provider,
      gapMs:previous?r.at_ms-previous.row.at_ms:null,
      instructions:previous?.turn?.systemInstructionsSha256&&turn?.systemInstructionsSha256
        ?previous.turn.systemInstructionsSha256===turn.systemInstructionsSha256?'same':'changed':'unavailable',
      accountKnown:account!=='unknown'});
    const unexplainedTopModel=!!topModel(r.model)&&!explainedTopCall(r.model,s?.id??null,r.conversation,r.at_ms);
    const call={provider:r.provider,account,sessionId:s?.id??null,turnId:turn?.id??null,helper:isHelper,unexplainedTopModel,
      providerConversationId:r.conversation,callId:r.record_id,at:new Date(r.at_ms).toISOString(),model:r.model,
      clientVersion:r.client_version,raw:{input:r.input,cacheWrite:r.cache_write,cacheWrite1h:r.cache_write_1h,
        cacheRead:r.cache_read,output:r.output},cachedInputTokens:r.cache_read,rewrittenInputTokens:rewritten,
      cacheReadShare:context?r.cache_read/context:null,cause,
      flags:largeUnexpected?['large_unexplained_cache_miss']:[]};
    previousByPath.set(r.path,{row:r,turn});
    if(mirroredCopy||r.at_ms<since)continue;
    calls.push(call);
    addCall(overallMix,r.model,isHelper);
    if(turn){
      let entry=callsByTurn.get(turn.id);
      if(!entry){entry={turnId:turn.id,sessionId:turn.session_id,provider:r.provider,account,status:turn.status,
        raw:empty(),callCount:0,flaggedCallCount:0,unknownCauseCount:0};callsByTurn.set(turn.id,entry);}
      entry.callCount++;entry.flaggedCallCount+=Number(largeUnexpected);entry.unknownCauseCount+=Number(cause.status==='unknown');
      entry.raw.input+=r.input;entry.raw.cacheWrite+=r.cache_write;entry.raw.cacheWrite1h+=r.cache_write_1h;
      entry.raw.cacheRead+=r.cache_read;entry.raw.output+=r.output;
    }
    if(!pricing[r.model??'']&&r.input+r.cache_write+r.cache_write_1h+r.cache_read+r.output>0)fallbackModels.add(r.model??'unreported');
    const weighted=(r.input*weights.input+r.cache_write*weights.cacheWrite+r.cache_write_1h*weights.cacheWrite1h+r.cache_read*weights.cacheRead+r.output*weights.output)/1e6;
    const firing=s?scheduledBySession.get(s.id)?.find(t=>t.providerStartMs!==null&&t.endedMs!==null
      &&r.at_ms>=t.providerStartMs&&r.at_ms<=t.endedMs):null;
    if(s){
      if(firing){firing.weighted+=weighted;firing.usageRecords++;
        firing.raw.input+=r.input;firing.raw.cacheWrite+=r.cache_write;firing.raw.cacheWrite1h+=r.cache_write_1h;
        firing.raw.cacheRead+=r.cache_read;firing.raw.output+=r.output;}
    }
    const key=`${r.provider}:${account}`;
    // Fifteen-minute points let the owner compare transcript work with the same observed
    // provider-meter span after it has merged all runners. They are never served to clients.
    const atMs=Math.floor(r.at_ms/900_000)*900_000,sessionId=s?`concierge:${s.id}`:null;
    // Fable draws on Claude's all-models weekly meter as well as its own; it is weighted into both.
    const windows=r.provider==='claude-code'&&r.model?.includes('fable')?['Weekly','Weekly · Fable only']:['Weekly'];
    const topicId=turn?.topic_id??null,routineRootId=firing?.saved_root_id??null;
    const conversation=s?null:`outside:${OUTSIDE_KEY}`;
    // Why this use has no thread: run outside Concierge, between a session's turns, or the turn's trigger.
    const unlinked=topicId?null:!s?'outside Concierge':!turn?'between turns':turn.trigger??'no recorded input';
    // The task this call served (work-thread-root.ts turnTaskIn), its model and what started the turn, for cost per task.
    const task=turn?.task_id??null,callModel=r.model??'unreported',trigger=!s?'outside Concierge':!turn?'between turns':turn.trigger??'no recorded input';
    if(task){
      const mix=taskMix.get(task)??{models:{},triggers:{}};
      mix.models[callModel]=(mix.models[callModel]??0)+weighted;mix.triggers[trigger]=(mix.triggers[trigger]??0)+weighted;
      taskMix.set(task,mix);
    }
    for(const window of windows){
      const bucketKey=JSON.stringify([key,window,atMs,sessionId,conversation,topicId,routineRootId,unlinked,task]);
      let bucket=attributionBuckets.get(bucketKey);
      if(!bucket){bucket={provider:r.provider,account,window,atMs,sessionId,topicId,routineRootId,weighted:0,raw:empty(),calls:0,conversation,unlinked,task};attributionBuckets.set(bucketKey,bucket);}
      bucket.weighted+=weighted;bucket.calls++;
      bucket.raw.input+=r.input;bucket.raw.cacheWrite+=r.cache_write;bucket.raw.cacheWrite1h+=r.cache_write_1h;
      bucket.raw.cacheRead+=r.cache_read;bucket.raw.output+=r.output;
    }
    let g=groups.get(key);
    if(!g){g={provider:r.provider,account,total:0,raw:empty(),cache:{callCount:0,flaggedCallCount:0,unknownCauseCount:0},unexplainedTopModelCalls:0,
      bySession:new Map(),byKind:new Map(),byModel:new Map(),mix:newCallMix()};groups.set(key,g);}
    addCall(g.mix,r.model,isHelper);
    g.unexplainedTopModelCalls+=Number(unexplainedTopModel);
    g.total+=weighted;g.raw.input+=r.input;g.raw.cacheWrite+=r.cache_write;g.raw.cacheWrite1h+=r.cache_write_1h;g.raw.cacheRead+=r.cache_read;g.raw.output+=r.output;
    g.cache.callCount++;g.cache.flaggedCallCount+=Number(largeUnexpected);g.cache.unknownCauseCount+=Number(cause.status==='unknown');
    // Conversations outside Concierge fold into one row per account: an experiment harness starts
    // thousands of one-shot command-line runs a day, and one row each pushed the report past the
    // runner's size limit on 2026-12-24, so it stopped refreshing. The account totals are unchanged.
    const sessionKey=s?String(s.id):OUTSIDE_KEY;
    let entry=g.bySession.get(sessionKey);
    if(!entry){entry={sessionId:s?.id??null,address:s?`concierge:${s.id}`:null,providerConversationId:s?r.conversation:OUTSIDE_KEY,
      title:s?meta.title??null:'Outside Concierge (command-line runs)',project,kind:s?project==='slack-inbox'?'Inbox router':'ordinary session':'outside Concierge',weighted:0,helperWeighted:0,raw:empty(),
      cache:{callCount:0,flaggedCallCount:0,unknownCauseCount:0},unexplainedTopModelCalls:0,byModel:new Map(),byHelper:new Map(),mix:newCallMix()};g.bySession.set(sessionKey,entry);}
    addCall(entry.mix,r.model,isHelper);
    entry.unexplainedTopModelCalls+=Number(unexplainedTopModel);
    entry.weighted+=weighted;entry.raw.input+=r.input;entry.raw.cacheWrite+=r.cache_write;entry.raw.cacheWrite1h+=r.cache_write_1h;entry.raw.cacheRead+=r.cache_read;entry.raw.output+=r.output;
    entry.cache.callCount++;entry.cache.flaggedCallCount+=Number(largeUnexpected);entry.cache.unknownCauseCount+=Number(cause.status==='unknown');
    if(isHelper)entry.helperWeighted+=weighted;
    const addMeasured=(map:Map<string,any>,key:string,details:Record<string,unknown>)=>{
      let item=map.get(key);
      if(!item){item={...details,weighted:0,raw:empty(),calls:0,helperWeighted:0,helperRaw:empty(),helperCalls:0};map.set(key,item);}
      item.weighted+=weighted;item.calls++;
      item.raw.input+=r.input;item.raw.cacheWrite+=r.cache_write;item.raw.cacheWrite1h+=r.cache_write_1h;
      item.raw.cacheRead+=r.cache_read;item.raw.output+=r.output;
      if(isHelper){item.helperWeighted+=weighted;item.helperCalls++;
        item.helperRaw.input+=r.input;item.helperRaw.cacheWrite+=r.cache_write;
        item.helperRaw.cacheWrite1h+=r.cache_write_1h;item.helperRaw.cacheRead+=r.cache_read;item.helperRaw.output+=r.output;}
    };
    const model=r.model??'unreported';
    addMeasured(g.byModel,model,{model});
    addMeasured(entry.byModel,model,{model});
    if(helperId)addMeasured(entry.byHelper,`${helperId}:${model}`,{id:helperId,model});
    let category=g.byKind.get(kind);
    if(!category){category={weighted:0,raw:empty()};g.byKind.set(kind,category);}
    category.weighted+=weighted;category.raw.input+=r.input;category.raw.cacheWrite+=r.cache_write;
    category.raw.cacheWrite1h+=r.cache_write_1h;category.raw.cacheRead+=r.cache_read;category.raw.output+=r.output;
  }
  const editRows=cache.query(`SELECT path,record_id,provider,conversation,helper,at_ms,model,provider_turn_id,tool_name
    FROM edit_events WHERE at_ms>=? ORDER BY path,at_ms,record_id`).all(since) as {
      path:string;record_id:string;provider:string;conversation:string;helper:number;at_ms:number;model:string|null;provider_turn_id:string|null;tool_name:string}[];
  // The same provider conversation can be mirrored under several account homes.
  // A tool-use ID belongs to the conversation, not to a transcript file path.
  const countedEditIds=new Set<string>();
  for(const edit of editRows){
    const editId=JSON.stringify([edit.provider,edit.conversation,edit.record_id]);
    if(countedEditIds.has(editId))continue;
    countedEditIds.add(editId);
    const owning=edit.provider==='codex'?rootConversation(edit.conversation):edit.conversation;
    const helper=!!edit.helper||owning!==edit.conversation;
    addEdit(overallEditMix,edit.model,helper);
    const session=sessions.get(`${edit.provider}:${owning}`);
    const candidates=session?turnsBySession.get(session.id)??[]:[];
    const exact=edit.provider_turn_id?candidates.filter(turn=>turn.provider_turn_id===edit.provider_turn_id):[];
    const matched=exact.length?exact:candidates.filter(turn=>edit.at_ms>=turn.startMs&&edit.at_ms<=turn.endMs);
    const turn=matched.length===1?matched[0]!:null;
    let account='unknown';
    for(const event of session?accounts.get(session.id)??[]:[]){if(event.at<=edit.at_ms)account=event.name;else break;}
    if(turn&&accountsByTurn.has(turn.id))account=accountsByTurn.get(turn.id)!;
    if(edit.provider==='codex'&&account==='unknown')account=codexTranscriptAccount(edit.path);
    const accountKey=`${edit.provider}:${account}`,sessionKey=session?String(session.id):`outside:${OUTSIDE_KEY}`;
    let mix=accountEdits.get(accountKey);if(!mix){mix=newEditMix();accountEdits.set(accountKey,mix);}addEdit(mix,edit.model,helper);
    const key=`${accountKey}\0${sessionKey}`;
    mix=sessionEdits.get(key);if(!mix){mix=newEditMix();sessionEdits.set(key,mix);}addEdit(mix,edit.model,helper);
  }
  const webRows=cache.query(`SELECT record_id,provider,conversation,helper,model FROM web_events
    WHERE at_ms>=? ORDER BY at_ms,record_id`).all(since) as
    {record_id:string;provider:string;conversation:string;helper:number;model:string|null}[];
  const seenWeb=new Set<string>();
  const directWebByModel=new Map<string,number>(),directWebBySession=new Map<number,number>();
  for(const web of webRows){
    const id=`${web.provider}:${web.conversation}:${web.record_id}`;
    if(seenWeb.has(id))continue;seenWeb.add(id);
    if(web.helper||rootConversation(web.conversation)!==web.conversation||!isThinkingModel(web.model))continue;
    const model=web.model??'unreported';directWebByModel.set(model,(directWebByModel.get(model)??0)+1);
    const session=sessions.get(`${web.provider}:${web.conversation}`);
    if(session)directWebBySession.set(session.id,(directWebBySession.get(session.id)??0)+1);
  }
  const ordinaryCallCount=calls.filter(call=>!call.cause.reasons.includes('first_call')).length;
  const ordinaryMissRate=calls.filter(call=>call.flags.length>0).length/Math.max(1,ordinaryCallCount);
  const providerRates=new Map<string,{calls:number;misses:number}>();
  for(const call of calls){
    if(call.cause.reasons.includes('first_call'))continue;
    const rate=providerRates.get(call.provider)??{calls:0,misses:0};
    rate.calls++;rate.misses+=Number(call.flags.length>0);providerRates.set(call.provider,rate);
  }
  const aboveNormal=(misses:number,count:number,provider:string)=>{
    const rate=providerRates.get(provider);
    const baseline=rate?rate.misses/Math.max(1,rate.calls):ordinaryMissRate;
    return misses>0&&count>0&&misses/count>Math.max(.05,2*baseline);
  };
  for(const group of groups.values()){
    group.cache.bug=aboveNormal(group.cache.flaggedCallCount,group.cache.callCount,group.provider);
    for(const entry of group.bySession.values())
      entry.cache.bug=aboveNormal(entry.cache.flaggedCallCount,entry.cache.callCount,group.provider);
  }
  const summarySince=(fromMs:number)=>{
    const recent=calls.filter(call=>Date.parse(call.at)>=fromMs);
    const causes:Record<string,{calls:number;rewrittenInputTokens:number}>={};
    for(const call of recent.filter(call=>call.cause.status!=='not_applicable')){
      const labels=[...call.cause.reasons,...call.cause.possibleReasons];
      for(const reason of labels.length?labels:['unknown']){
        const prior=causes[reason]??{calls:0,rewrittenInputTokens:0};
        causes[reason]={calls:prior.calls+1,rewrittenInputTokens:prior.rewrittenInputTokens+call.rewrittenInputTokens};
      }}
    const unknown=unknownEvidence.filter(item=>item.atMs>=fromMs);
    const counts=(key:(item:typeof unknown[number])=>string)=>Object.fromEntries(
      [...new Set(unknown.map(key))].sort().map(label=>[label,unknown.filter(item=>key(item)===label).length]));
    return {callCount:recent.length,expected:recent.filter(call=>call.cause.status==='expected').length,
      unexpected:recent.filter(call=>call.flags.length>0).length,
      unknown:unknown.length,byCause:causes,
      unknownPatterns:{byProvider:counts(item=>item.provider),
        byGap:counts(item=>item.gapMs===null?'no_prior_call':item.gapMs<CLAUDE_HELPER_CACHE_LIFETIME_MS?'under_5_minutes'
          :item.gapMs<CLAUDE_MAIN_CACHE_LIFETIME_MS?'5_to_60_minutes':'over_60_minutes'),
        instructionFingerprints:counts(item=>item.instructions),
        accountAttribution:counts(item=>item.accountKnown?'known':'unavailable')}};
  };
  return {period,since:new Date(since).toISOString(),through:new Date().toISOString(),timeZone:zone,
    attributionBuckets:[...attributionBuckets.values()],taskMix:Object.fromEntries(taskMix),
    callMix:callMixView(overallMix),editMix:editMixView(overallEditMix),implementation:{handoffs:implementationHandoffs.length,
      heldTurns:implementationHolds.length,reasons:implementationReasons,
      bySession:[...new Set([...implementationHandoffs.map(row=>row.sessionId),...implementationReasons.map(row=>row.sessionId),...implementationHolds.map(row=>row.session_id)])]
        .map(sessionId=>({sessionId,handoffs:implementationHandoffs.filter(row=>row.sessionId===sessionId).length,
          heldTurns:implementationHolds.filter(row=>row.session_id===sessionId).length,
          reasons:implementationReasons.filter(row=>row.sessionId===sessionId)}))},
    directTopModelWeb:{total:[...directWebByModel.values()].reduce((a,b)=>a+b,0),
      byModel:Object.fromEntries(directWebByModel),bySession:[...directWebBySession].map(([sessionId,calls])=>({sessionId,calls}))},
    researchRoutes:{...researchView(researchRequests),
      bySession:[...researchBySession].map(([sessionId,rows])=>({sessionId,...researchView(rows)}))},
    escalations:{count:escalations.length,byModel:Object.fromEntries(escalationModels),
      records:escalations.map(event=>({key:event.key,model:event.model})),
      unexplainedCalls:calls.filter(call=>call.unexplainedTopModel).length,
      unexplainedByModel:Object.fromEntries([...new Set(calls.filter(call=>call.unexplainedTopModel).map(call=>call.model))].map(model=>
        [model,calls.filter(call=>call.unexplainedTopModel&&call.model===model).length]))},
    measure:'Published API price equivalent in USD; a proxy for allowance share, not the provider subscription meter.',
    fallbackModels:[...fallbackModels].sort(),
    cacheDiagnostics:{meaning:'Cached input was read from the provider cache; rewritten input was sent as uncached input or cache creation. Cause reasons are coincident observed changes, not proof that a specific change invalidated the cache prefix. Possible reasons include submitted Claude instructions that its recorded prompt may have ignored.',
      flagRule:'A call rewrites over half of more than 50000 input tokens after an earlier call, with no observed compaction or provider-supported cache lifetime elapsed. A turn or session is a bug candidate when its flagged-call rate exceeds both 5% and twice its provider period baseline.',
      ordinaryMissRate,
      ordinaryCallCount,
      providerRates:Object.fromEntries(providerRates),
      callCount:calls.length,turnCount:callsByTurn.size,
      last48Hours:summarySince(Date.now()-48*3600_000),
      last15Minutes:summarySince(Date.now()-15*60_000),
      calls:calls.sort((a,b)=>b.rewrittenInputTokens-a.rewrittenInputTokens).slice(0,100),
      turns:[...callsByTurn.values()].sort((a,b)=>b.raw.input+b.raw.cacheWrite+b.raw.cacheWrite1h-(a.raw.input+a.raw.cacheWrite+a.raw.cacheWrite1h))
        .slice(0,100).map(t=>({...t,bug:aboveNormal(t.flaggedCallCount,t.callCount,t.provider),cachedInputTokens:t.raw.cacheRead,
          rewrittenInputTokens:t.raw.input+t.raw.cacheWrite+t.raw.cacheWrite1h}))},
    scheduledFirings:scheduled.map(t=>({turnId:t.id,sessionId:t.session_id,rootId:t.saved_root_id,
      sequence:t.saved_sequence,scheduledAt:new Date(t.saved_fire_at_ms).toISOString(),status:t.status,
      providerStartedAt:t.provider_started_at?`${t.provider_started_at}Z`:null,
      completedAt:t.ended_at?`${t.ended_at}Z`:null,wallMs:t.provider_duration_ms,
      cpuMs:null,peakMemoryBytes:null,usageObserved:t.usageRecords>0,
      apiPriceEquivalentUsd:t.usageRecords?t.weighted:null,rawTokens:t.usageRecords?t.raw:null})),
    weighting:pricing,pricingSources:['https://platform.claude.com/docs/en/about-claude/pricing','https://platform.openai.com/pricing'],
    accounts:[...groups.values()].map(g=>({provider:g.provider,account:g.account,totalWeighted:g.total,raw:g.raw,cache:g.cache,callMix:callMixView(g.mix),
      editMix:editMixView(accountEdits.get(`${g.provider}:${g.account}`)??newEditMix()),
      byModel:[...g.byModel.values()].sort((a:any,b:any)=>b.weighted-a.weighted),
      cachedInputTokens:g.raw.cacheRead,rewrittenInputTokens:g.raw.input+g.raw.cacheWrite+g.raw.cacheWrite1h,
      bySession:[...g.bySession.values()].map((x:any)=>({...x,mix:undefined,callMix:callMixView(x.mix),
        implementation:{handoffs:implementationHandoffs.filter(row=>row.sessionId===x.sessionId).length,
          heldTurns:implementationHolds.filter(row=>row.session_id===x.sessionId).length,
          reasons:implementationReasons.filter(row=>row.sessionId===x.sessionId)},
        directTopModelWebCalls:x.sessionId===null?0:directWebBySession.get(x.sessionId)??0,
        researchRoutes:x.sessionId===null?researchView([]):researchView(researchBySession.get(x.sessionId)??[]),
        editMix:editMixView(sessionEdits.get(`${g.provider}:${g.account}\0${x.sessionId===null?`outside:${x.providerConversationId}`:String(x.sessionId)}`)??newEditMix()),share:g.total?x.weighted/g.total:0,
        byModel:[...x.byModel.values()].sort((a:any,b:any)=>b.weighted-a.weighted),
        byHelper:[...x.byHelper.values()].sort((a:any,b:any)=>b.weighted-a.weighted),
        cachedInputTokens:x.raw.cacheRead,rewrittenInputTokens:x.raw.input+x.raw.cacheWrite+x.raw.cacheWrite1h}))
        .sort((a:any,b:any)=>b.weighted-a.weighted),
      byKind:[...g.byKind].map(([kind,value])=>({kind,...value,share:g.total?value.weighted/g.total:0})).sort((a:any,b:any)=>b.weighted-a.weighted)}))};
}
function decodeRunnerCursor(value:string):{snapshotMaxRowid:number;afterRowid:number;providers:string;roots:string;sinceMs:number}{
  let parsed:any;try{parsed=JSON.parse(Buffer.from(value,'base64url').toString('utf8'));}catch{throw new Error('INVALID_USAGE_BREAKDOWN_CURSOR');}
  if(!Number.isSafeInteger(parsed?.snapshotMaxRowid)||parsed.snapshotMaxRowid<0||!Number.isSafeInteger(parsed?.afterRowid)||parsed.afterRowid<0||parsed.afterRowid>parsed.snapshotMaxRowid||typeof parsed.providers!=='string'||typeof parsed.roots!=='string'||!Number.isSafeInteger(parsed.sinceMs)||parsed.sinceMs<0)
    throw new Error('INVALID_USAGE_BREAKDOWN_CURSOR');
  return parsed;
}
function encodeRunnerCursor(value:{snapshotMaxRowid:number;afterRowid:number;providers:string;roots:string;sinceMs:number}){return Buffer.from(JSON.stringify(value)).toString('base64url');}
/** Account homes on the server link their transcript folder to one shared folder; read each real folder once. */
function distinctTranscriptRoots(roots:ProviderRoot[]){
  const seen=new Set<string>();
  return roots.filter(root=>{
    const folder=join(root.home,root.provider==='claude-code'?'projects':'sessions');
    let real=folder;try{real=realpathSync(folder);}catch{}
    const key=`${root.provider}\0${real}`;
    if(seen.has(key))return false;
    seen.add(key);return true;
  });
}
async function scanRunnerProviderRoots(providers:string[],sinceMs:number,buildSequence:boolean,availableRoots=configuredRoots()){
  const roots=distinctTranscriptRoots(availableRoots.filter(root=>providers.includes(root.provider)));if(!roots.length)throw new Error('NO_PROVIDER_USAGE_HOMES');
  activeUsageWindowStartMs=sinceMs;
  cache.exec('BEGIN IMMEDIATE');
  try{
    for(const root of roots){
      const path=join(root.home,root.provider==='claude-code'?'projects':'sessions');
      for(const transcript of walk(path))await scan(transcript,root.provider);
    }
    for(const provider of providers){
      const allowed=roots.filter(root=>root.provider===provider).map(root=>join(root.home,provider==='claude-code'?'projects':'sessions'));
      const known=[...new Map(([
        ...cache.query('SELECT DISTINCT path FROM records WHERE provider=?').all(provider),
        ...cache.query('SELECT DISTINCT path FROM edit_events WHERE provider=?').all(provider),
        ...cache.query('SELECT DISTINCT path FROM web_events WHERE provider=?').all(provider),
      ] as {path:string}[]).map(row=>[row.path,row])).values()];
      for(const row of known)if(!allowed.some(root=>row.path===root||row.path.startsWith(`${root}/`))){
        cache.query('DELETE FROM records WHERE path=?').run(row.path);
        cache.query('DELETE FROM edit_events WHERE path=?').run(row.path);
        cache.query('DELETE FROM web_events WHERE path=?').run(row.path);
        cache.query('DELETE FROM cache_boundaries WHERE path=?').run(row.path);
        cache.query('DELETE FROM files WHERE path=?').run(row.path);
        cache.query('DELETE FROM provider_record_sequence WHERE path=?').run(row.path);
      }
    }
    cache.query('DELETE FROM records WHERE at_ms<?').run(activeUsageWindowStartMs);
    cache.query('DELETE FROM edit_events WHERE at_ms<?').run(activeUsageWindowStartMs);
    cache.query('DELETE FROM web_events WHERE at_ms<?').run(activeUsageWindowStartMs);
    cache.query('DELETE FROM cache_boundaries WHERE at_ms<?').run(activeUsageWindowStartMs);
    cache.query('DELETE FROM provider_record_sequence WHERE at_ms<?').run(activeUsageWindowStartMs);
    if(buildSequence)cache.query('INSERT OR IGNORE INTO provider_record_sequence(path,record_id,at_ms) SELECT path,record_id,at_ms FROM records WHERE at_ms>=?').run(activeUsageWindowStartMs);
    cache.exec('COMMIT');
  }catch(error){cache.exec('ROLLBACK');throw error;}
  return roots;
}
async function runnerProviderPage(argument:string){
  let input:any;try{input=JSON.parse(argument);}catch{throw new Error('INVALID_USAGE_BREAKDOWN_PAGE');}
  if(!input||input.cursor!==null&&typeof input.cursor!=='string'||input.limit!==undefined&&(!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>100)
    ||!Array.isArray(input.providers)||!input.providers.length||input.providers.some((provider:unknown)=>provider!=='claude-code'&&provider!=='codex')
    ||!Number.isSafeInteger(input.sinceMs)||input.sinceMs<0||input.sinceMs>Date.now())
    throw new Error('INVALID_USAGE_BREAKDOWN_PAGE');
  const providers=[...new Set(input.providers)].sort() as string[],providersKey=providers.join(',');
  const roots=configuredRoots().filter(root=>providers.includes(root.provider));if(!roots.length)throw new Error('NO_PROVIDER_USAGE_HOMES');
  const rootsKey=createHash('sha256').update(JSON.stringify(roots.map(root=>[root.provider,root.account,root.home]).sort())).digest('hex');
  await scanRunnerProviderRoots(providers,input.sinceMs,true);
  const cursor=input.cursor===null?null:decodeRunnerCursor(input.cursor);
  if(cursor&&(cursor.providers!==providersKey||cursor.roots!==rootsKey||cursor.sinceMs!==activeUsageWindowStartMs))throw new Error('INVALID_USAGE_BREAKDOWN_CURSOR');
  const snapshotMaxRowid=cursor?.snapshotMaxRowid??Number((cache.query('SELECT COALESCE(MAX(id),0) AS n FROM provider_record_sequence').get() as {n:number}).n);
  const afterRowid=cursor?.afterRowid??0,limit=input.limit??80;
  const entries=cache.query(`SELECT s.id AS rowid,r.path,r.record_id,r.provider,r.conversation,r.helper,r.at_ms,r.model,r.input,r.cache_write,r.cache_write_1h,r.cache_read,r.output,
    r.provider_turn_id,r.client_version,r.parent_thread_id,r.first_usage,f.total_json FROM records r LEFT JOIN files f ON f.path=r.path
    JOIN provider_record_sequence s ON s.path=r.path AND s.record_id=r.record_id
    WHERE s.id>? AND s.id<=? AND r.at_ms>=? AND r.provider IN (${providers.map(()=>'?').join(',')}) ORDER BY s.id LIMIT ?`)
    .all(afterRowid,snapshotMaxRowid,activeUsageWindowStartMs,...providers,limit+1) as (RecordRow&{rowid:number;total_json:string|null})[];
  const hasMore=entries.length>limit,page=entries.slice(0,limit),nextRowid=page.at(-1)?.rowid??afterRowid;
  const rootsByProvider=roots.map(root=>({provider:root.provider,account:root.account,root:join(root.home,root.provider==='claude-code'?'projects':'sessions')}));
  const records=page.map(row=>{
    const sourceRoot=rootsByProvider.find(root=>root.provider===row.provider&&(row.path===root.root||row.path.startsWith(`${root.root}/`)));
    const sourceId=createHash('sha256').update(`${row.provider}\0${row.path}`).digest('hex');
    const boundaries=cache.query('SELECT at_ms FROM cache_boundaries WHERE path=? AND at_ms>=? ORDER BY at_ms').all(row.path,activeUsageWindowStartMs) as {at_ms:number}[];
    const fileInfo=row.total_json?JSON.parse(row.total_json) as {firstUsageId?:string;parentThreadId?:string}:{};
    return {sourceId,recordId:row.record_id,provider:row.provider,conversation:row.conversation,helper:!!row.helper,atMs:row.at_ms,model:row.model,
      input:row.input,cacheWrite:row.cache_write,cacheWrite1h:row.cache_write_1h,cacheRead:row.cache_read,output:row.output,
      providerTurnId:row.provider_turn_id,clientVersion:row.client_version,sourceAccount:sourceRoot?.account??null,
      parentThreadId:row.parent_thread_id??fileInfo.parentThreadId??null,firstUsage:row.record_id===(fileInfo.firstUsageId??null),
      boundaries:boundaries.map(value=>value.at_ms)};
  });
  const serialized=JSON.stringify(records);
  if(Buffer.byteLength(serialized)>192*1024)throw new Error('USAGE_BREAKDOWN_PAGE_TOO_LARGE');
  console.log(JSON.stringify({snapshotMaxRowid,records,nextCursor:hasMore?encodeRunnerCursor({snapshotMaxRowid,afterRowid:nextRowid,providers:providersKey,roots:rootsKey,sinceMs:activeUsageWindowStartMs}):null}));
}
async function runnerProviderReport(){
  const snapshot=decodeUsageSnapshot(readFileSync(0,'utf8'));
  oneWeekAgo=snapshot.sinceMs;
  ledger=ledgerFromUsageSnapshot(snapshot);
  const providers=[...new Set(configuredRoots().map(root=>root.provider))];
  await scanRunnerProviderRoots(providers,oneWeekAgo,false);
  const week=report('week',oneWeekAgo,snapshot.timeZone),today=report('today',midnight(snapshot.timeZone),snapshot.timeZone);
  today.cacheDiagnostics.last48Hours=week.cacheDiagnostics.last48Hours;
  console.log(JSON.stringify({today,week}));
}
async function macPeerReport(){
  const owner=ownerLedger();
  const snapshot=captureUsageLedgerSnapshot(owner,oneWeekAgo);
  owner.close();
  oneWeekAgo=snapshot.sinceMs;
  ledger=ledgerFromUsageSnapshot(snapshot);
  await scanRunnerProviderRoots(['claude-code','codex'],oneWeekAgo,false,macPeerRoots());
  const week=report('week',oneWeekAgo,snapshot.timeZone),today=report('today',midnight(snapshot.timeZone),snapshot.timeZone);
  today.cacheDiagnostics.last48Hours=week.cacheDiagnostics.last48Hours;
  return {today,week};
}

function configuredRunnerProviders(){
  const result=new Map<string,Set<'claude-code'|'codex'>>();
  const add=(runner:unknown,provider:'claude-code'|'codex')=>{
    if(typeof runner!=='string'||!runner.trim()||runner.length>160)return;
    const providers=result.get(runner)??new Set<'claude-code'|'codex'>();providers.add(provider);result.set(runner,providers);
  };
  add(process.env.CONCIERGE_TURN_RUNNER,'claude-code');add(process.env.CONCIERGE_CODEX_RUNNER,'codex');
  const sessions=ownerLedger().query("SELECT provider_id,native_metadata_json FROM sessions WHERE agent_session_uuid IS NOT NULL").all() as {provider_id:string;native_metadata_json:string}[];
  for(const session of sessions){
    if(session.provider_id!=='claude-code'&&session.provider_id!=='codex')continue;
    try{add(JSON.parse(session.native_metadata_json)?.providerRunner,session.provider_id);}catch{}
  }
  return result;
}

function taskTurnsFrom(turns:Record<string,unknown>[],sinceMs:number){
  const tasks:Record<string,{startedMs:number;sessionId:string}>={};
  for(const turn of turns){
    if(typeof turn.task_id!=='string'||typeof turn.provider_started_at!=='string'||!turn.ended_at)continue;
    const startedMs=Date.parse(`${turn.provider_started_at}Z`);
    if(!(startedMs>=sinceMs))continue;
    const prior=tasks[turn.task_id];
    if(!prior||startedMs<prior.startedMs)tasks[turn.task_id]={startedMs,sessionId:`concierge:${turn.session_id}`};
  }
  return tasks;
}

async function main(){
  if(process.argv[2]==='--provider-page'){
    await runnerProviderPage(process.argv[3]??'');
    return;
  }
  if(process.argv[2]==='--provider-report'){
    await runnerProviderReport();
    return;
  }
  const started=performance.now();
  const runners=configuredRunnerProviders();
  if(!runners.size&&process.env.CONCIERGE_PEER_NAME!=='mac')throw new Error('NO_PROVIDER_USAGE_RUNNERS_CONFIGURED');
  const ownerSnapshot=runners.size?captureUsageLedgerSnapshot(ownerLedger(),oneWeekAgo):null;
  const {today,week}=runners.size
    ?await collectRunnerUsageReports(runners,encodeUsageSnapshot(ownerSnapshot))
    :await macPeerReport();
  const readings=weeklyReadings(ownerLedger(),oneWeekAgo);
  const {taskCosts:_todayTasks,...todayReport}=attributeWeeklyAllowance(today,readings);
  // Every task with a finished turn this week, measured or not, built here from the snapshot the
  // owner already holds rather than shipped by each runner, so cost per task can say how many
  // tasks its median covers and tell an unmeasured task from one that cost nothing.
  if(ownerSnapshot)week.taskTurns=taskTurnsFrom(ownerSnapshot.turns,oneWeekAgo);
  const {taskCosts,...weekReport}=attributeWeeklyAllowance(week,readings);
  // Each finished task's cost is kept beyond the week, so the median can be drawn over a month.
  recordTaskCosts(cache,ownerLedger(),taskCosts,oneWeekAgo);
  weekReport.taskCost=taskCostSeries(cache,week.timeZone);
  console.log(JSON.stringify({today:nameAllowanceRows(todayReport,ownerLedger()),
    week:nameAllowanceRows(weekReport,ownerLedger()),
    scanMs:Math.round(performance.now()-started)}));
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>closeRunnerMachineCalls());
