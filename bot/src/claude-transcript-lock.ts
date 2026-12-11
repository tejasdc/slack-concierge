import {lstatSync} from 'node:fs';
import {spawn} from 'node:child_process';

/** Shared with remote-box transcript retirement; do not prune or replace lock files. */
export const CLAUDE_TRANSCRIPT_LOCK_DIRECTORY='/run/lock/concierge-claude-transcripts';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ClaudeTranscriptLock={release:()=>Promise<void>};

function safeLockDirectory(directory:string){
  const stat=lstatSync(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==0||(stat.mode&0o777)!==0o700)
    throw new Error('CLAUDE_TRANSCRIPT_LOCK_DIRECTORY_UNSAFE');
}

/**
 * Hold a Linux flock without blocking the Bun coordinator. The tiny child keeps the
 * open-file-description lock until its stdin closes; callers retain the guard across
 * restore plus every provider read/write that must be atomic with host retirement.
 */
export async function acquireClaudeTranscriptLock(sessionUUID:string|null,options:{
  unscoped?:boolean; directory?:string;
}={}):Promise<ClaudeTranscriptLock|null>{
  if(process.platform!=='linux')return null;
  if(sessionUUID!==null&&!UUID.test(sessionUUID))throw new Error('INVALID_CLAUDE_TRANSCRIPT_LOCK_ID');
  if(sessionUUID===null&&!options.unscoped)return null;
  const directory=options.directory??CLAUDE_TRANSCRIPT_LOCK_DIRECTORY;
  safeLockDirectory(directory);
  const name=sessionUUID===null?'unscoped.lock':`${sessionUUID.slice(0,2).toLowerCase()}.lock`;
  const path=`${directory}/${name}`;
  const child=spawn('/usr/bin/flock',['--shared','--no-fork',path,'/bin/sh','-c','printf ready; exec cat'],{
    stdio:['pipe','pipe','pipe'],
  });
  let stderr='';
  let exitResult:{code:number|null;signal:NodeJS.Signals|null}|null=null;
  const exited=new Promise<void>(resolve=>child.once('exit',(code,signal)=>{
    exitResult={code,signal};resolve();
  }));
  child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-2000);});
  const ready=await new Promise<void>((resolve,reject)=>{
    let output='';
    const fail=(error:Error)=>{child.kill();reject(error);};
    child.once('error',error=>fail(new Error(`CLAUDE_TRANSCRIPT_LOCK_UNAVAILABLE: ${error.message}`)));
    void exited.then(()=>{if(!output.includes('ready'))fail(new Error(`CLAUDE_TRANSCRIPT_LOCK_UNAVAILABLE: flock exited ${exitResult?.code??exitResult?.signal}: ${stderr}`));});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      output+=chunk;
      if(output.includes('ready'))resolve();
    });
  }).then(()=>undefined);
  void ready;
  let released=false;
  return {release:async()=>{
    if(released)return;
    released=true;
    child.stdin.end();
    await exited;
    if(exitResult?.code!==0)throw new Error(`CLAUDE_TRANSCRIPT_LOCK_RELEASE_FAILED: ${exitResult?.code??exitResult?.signal}`);
  }};
}

/** True only for a server home whose projects path is the shared retired-transcript source. */
export async function usesServerClaudeTranscriptArchive(configDir:string):Promise<boolean>{
  if(process.platform!=='linux')return false;
  try{
    const {realpath,stat}=await import('node:fs/promises');
    const [projects,archive]=await Promise.all([realpath(`${configDir}/projects`),stat('/root/transcript-archive/claude-projects')]);
    return projects==='/root/.claude/projects'&&archive.isDirectory();
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return false;
    throw error;
  }
}
