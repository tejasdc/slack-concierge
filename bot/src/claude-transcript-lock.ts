import {closeSync,constants,fstatSync,lstatSync,openSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';

/** Shared with remote-box transcript retirement; do not prune or replace lock files. */
export const CLAUDE_TRANSCRIPT_LOCK_DIRECTORY='/run/lock/concierge-claude-transcripts';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ClaudeTranscriptLock={release:()=>Promise<void>};

async function safeLockDirectory(directory:string){
  try{await mkdir(directory,{mode:0o700});}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  const stat=lstatSync(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==0||(stat.mode&0o777)!==0o700)
    throw new Error('CLAUDE_TRANSCRIPT_LOCK_DIRECTORY_UNSAFE');
}

export type ClaudeTranscriptLockTarget={kind:'uuid';sessionUUID:string}|{kind:'unscoped'}|null;

/** Old CLI selectors have no exact UUID; serialize them without guessing an archive path. */
export function claudeTranscriptLockTarget(args:string[],exactResume:string|null):ClaudeTranscriptLockTarget{
  if(exactResume)return {kind:'uuid',sessionUUID:exactResume};
  const legacySessionSelector=args.some(arg=>arg==='--continue'||arg==='-c'||arg==='--fork-session'
    ||arg==='--resume'||arg==='-r'||arg.startsWith('--resume=')||arg.startsWith('-r'));
  if(!legacySessionSelector&&args.includes('--print'))return null;
  return {kind:'unscoped'};
}

/**
 * Hold a Linux flock without blocking the Bun coordinator. A short-lived child locks
 * the same inherited open-file description; this process keeps its descriptor open
 * until callers finish restore plus every provider read/write protected from retirement.
 */
export async function acquireClaudeTranscriptLock(sessionUUID:string|null,options:{
  unscoped?:boolean; directory?:string;
}={}):Promise<ClaudeTranscriptLock|null>{
  if(process.platform!=='linux')return null;
  if(sessionUUID!==null&&!UUID.test(sessionUUID))throw new Error('INVALID_CLAUDE_TRANSCRIPT_LOCK_ID');
  if(sessionUUID===null&&!options.unscoped)return null;
  const directory=options.directory??CLAUDE_TRANSCRIPT_LOCK_DIRECTORY;
  await safeLockDirectory(directory);
  const name=sessionUUID===null?'unscoped.lock':`${sessionUUID.slice(0,2).toLowerCase()}.lock`;
  const path=`${directory}/${name}`;
  const fd=openSync(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW|constants.O_CLOEXEC,0o600);
  const file=fstatSync(fd);
  if(!file.isFile()||file.uid!==0||(file.mode&0o777)!==0o600||file.nlink!==1){closeSync(fd);throw new Error('CLAUDE_TRANSCRIPT_LOCK_FILE_UNSAFE');}
  try{
    await new Promise<void>((resolve,reject)=>{
      const child=spawn('/usr/bin/flock',['--shared','3'],{stdio:['ignore','ignore','pipe',fd]});
      let stderr='';
      child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-2000);});
      child.once('error',error=>reject(new Error(`CLAUDE_TRANSCRIPT_LOCK_UNAVAILABLE: ${error.message}`)));
      child.once('exit',(code,signal)=>code===0?resolve():reject(new Error(`CLAUDE_TRANSCRIPT_LOCK_UNAVAILABLE: flock exited ${code??signal}: ${stderr}`)));
    });
  }catch(error){closeSync(fd);throw error;}
  let released=false;
  return {release:async()=>{
    if(released)return;
    released=true;
    closeSync(fd);
  }};
}

/** True only for a server home whose projects path is the shared retired-transcript source. */
export async function usesServerClaudeTranscriptArchive(configDir:string):Promise<boolean>{
  if(process.platform!=='linux')return false;
  const {realpath,stat}=await import('node:fs/promises');
  let projects:string;
  try{projects=await realpath(`${configDir}/projects`);}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return false;
    throw error;
  }
  if(projects!=='/root/.claude/projects')return false;
  try{return (await stat('/root/transcript-archive/claude-projects')).isDirectory();}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return false;
    throw error;
  }
}
