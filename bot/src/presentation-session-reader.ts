import {Database} from 'bun:sqlite';
import {existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {db} from './state';
import {observedDatabase} from './storage-observation';
import {isTransientDatabaseError} from './database-retry';
import {readPreparedSessionChanges,readPreparedSessionWindow,type SessionWindow} from './prepared-session-cards';
import {inboxVisibilityReady} from './inbox-service-notice';
import {readPreparedInboxAttention} from './prepared-topics';
import {labRequestPageViews,readPreparedLabRequests} from './prepared-lab-requests';
import type {SessionSpace} from './session-space';

let connection:Database|null=null;
function prepared():Database|null {
  if(connection)return connection;
  const directory=process.env.CONCIERGE_STATE_DIR;
  if(!directory)return null;
  const path=join(realpathSync(directory),'presentation.db');
  if(!existsSync(path))return null;
  let raw:Database|null=null;
  try {
    raw=new Database(path,{readonly:true});
    // File creation precedes WAL and schema initialization. That interval is indexing,
    // not a failed catalogue read, and must not block a reader on the startup lock.
    raw.exec('PRAGMA busy_timeout=0; PRAGMA query_only=ON');
    const reader=observedDatabase(raw);
    if(!reader.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='presentation_session_meta' LIMIT 1").get()){
      raw.close();return null;
    }
    raw.exec('PRAGMA busy_timeout=1000');
    connection=reader;
    return connection;
  } catch(error) {
    raw?.close();
    if(isTransientDatabaseError(error))return null;
    throw error;
  }
}
const canonicalHead=()=>Number((db.query('SELECT COALESCE(MAX(sequence),0) AS n FROM presentation_change_log')
  .get() as {n:number}).n);
const indexing:SessionWindow={cards:[],nextCursor:null,asOf:'',coverage:{complete:false,code:'presentation_indexing',appliedSequence:0}};

export function preparedSessionWindow(options:{space:SessionSpace;needsAttention?:boolean;workflowId?:string|null;cursor?:string|null;limit?:number}):SessionWindow {
  const reader=prepared();
  return reader?readPreparedSessionWindow(reader,{...options,canonicalHead:canonicalHead()}):indexing;
}
export function preparedSessionChanges(cursor:string,space:SessionSpace,limit?:number) {
  const reader=prepared();
  return reader?readPreparedSessionChanges(reader,cursor,space,canonicalHead(),limit):
    {changes:[],nextCursor:null,asOf:'',coverage:{complete:false,code:'presentation_indexing',appliedSequence:0}};
}
export function preparedInboxAttention(sessionId:number,cursor:string|null=null,limit=20){
 const reader=prepared();
 return reader&&inboxVisibilityReady(reader)?readPreparedInboxAttention(reader,sessionId,canonicalHead(),cursor,limit):
  {needs:[],needsAttention:null,total:null,maxGeneration:null,nextCursor:null,
   coverage:{complete:false,code:'presentation_indexing',appliedSequence:0}};
}
export function preparedLabRequestIds(cursor:string|null=null,limit=20){
 const reader=prepared();
 if(!reader)return {requestIds:[],requests:[],nextCursor:null,coverage:{complete:false,code:'presentation_indexing',appliedSequence:0}};
 const page=readPreparedLabRequests(reader,cursor,canonicalHead(),limit);
 return {...page,requests:labRequestPageViews(reader,page.generation,page.displays)};
}

/**
 * The prepared session cards' change position: the generation, whether it is ready, and the newest
 * change row. It moves only when a card he can see changed (the worker writes no change for a card
 * whose shown fields did not move), so a live reader re-reads the card list on this, not on every
 * owner event. Before, thnkr.ing re-read both spaces after every event and ~95% came back empty
 * (Dec 11, 2026, failure case thinkering-session-list-rereads-on-every-owner-event).
 */
export function preparedCardHead():string|null {
  const reader=prepared();
  if(!reader)return null;
  try{
    const meta=reader.query('SELECT generation,change_base,ready FROM presentation_session_meta WHERE singleton=1').get() as
      {generation:number;change_base:number;ready:number}|null;
    if(!meta)return null;
    const latest=reader.query('SELECT change_id FROM presentation_session_changes ORDER BY change_id DESC LIMIT 1').get() as {change_id:number}|null;
    return `${meta.generation}.${meta.ready?1:0}.${Math.max(meta.change_base??0,latest?.change_id??0)}`;
  }catch(error){
    if(isTransientDatabaseError(error))return null;
    throw error;
  }
}

/** The presentation worker writes in its own process and wakes nobody here, so the head is checked
 * on a short interval, and only while a live reader is listening. */
const CARD_HEAD_CHECK_MS=250;
const cardHeadListeners=new Set<(head:string)=>void>();
let cardHeadTimer:ReturnType<typeof setInterval>|null=null;
let lastCardHead:string|null=null;
export function observePreparedCardHead(listener:(head:string)=>void):()=>void {
  cardHeadListeners.add(listener);
  if(!cardHeadTimer){
    lastCardHead=preparedCardHead();
    cardHeadTimer=setInterval(()=>{
      let head:string|null;
      try{head=preparedCardHead();}catch{return;}
      if(head===null||head===lastCardHead)return;
      lastCardHead=head;
      for(const notify of cardHeadListeners){try{notify(head);}catch{/* One reader cannot stop the others. */}}
    },CARD_HEAD_CHECK_MS);
    cardHeadTimer.unref?.();
  }
  return ()=>{
    cardHeadListeners.delete(listener);
    if(!cardHeadListeners.size&&cardHeadTimer){clearInterval(cardHeadTimer);cardHeadTimer=null;}
  };
}
