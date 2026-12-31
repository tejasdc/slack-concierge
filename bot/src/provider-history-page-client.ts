import {fork,type ChildProcess} from 'node:child_process';
import {releaseWorkerPath} from './release-worker';
import {readdirSync,readFileSync} from 'node:fs';
import {log,errorFields} from './log';
import {historyReadPhases,type HistoryReadPhases} from './history-read-phases';

function groupHasRunningProcesses(group:number):boolean {
  if(process.platform!=='linux'){
    try{process.kill(-group,0);return true;}catch{return false;}
  }
  return readdirSync('/proc').some(pid=>{
    if(!/^\d+$/.test(pid))return false;
    try{
      const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
      const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
      return Number(fields[2])===group&&fields[0]!=='Z'&&fields[0]!=='X';
    }catch{return false;}
  });
}

type Work={operation:'page'|'delta'|'prepare';sessionId:string;cwd:string;cursor:string|null;limit:number;after:string|null;
  want?:{dialogue:number;untilInput:boolean};thread?:string};
type Reply={id:number;result?:unknown;error?:{message:string;status:number};phases?:HistoryReadPhases};

// A window is collected inside the worker under the owner's own four-second budget.
const HISTORY_WINDOW_WAIT_MS=6000;

/** One persistent worker keeps the cold Claude import alive between requests. */
export class ProviderHistoryPageClient {
  constructor(private readonly workerPath=releaseWorkerPath('provider-history-page-worker'),private readonly requestWaitMs?:number){}
  private worker:ChildProcess|null=null;
  private sealed=false;
  private retirement:Promise<void>|null=null;
  private nextId=1;
  private pending=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>;
    phases?:HistoryReadPhases|undefined;sentAt:number}>();
  private ensure(){
    if(this.sealed)throw new Error('HISTORY_PAGE_WORKER_STOPPED');
    if(this.worker)return this.worker;
    const worker=fork(this.workerPath,[],{execPath:process.execPath,execArgv:[],detached:true,
      env:{...process.env,CONCIERGE_READ_WORKER:'1'},stdio:['ignore','ignore','inherit','ipc']});
    worker.unref();
    worker.on('message',(reply:Reply)=>{
      const item=this.pending.get(reply.id);if(!item)return;
      clearTimeout(item.timer);this.pending.delete(reply.id);
      // The caller's read learns where the history worker spent its time, and the round trip
      // beyond that is queueing in the worker plus carrying the answer back.
      if(item.phases){
        Object.assign(item.phases,reply.phases??{});
        notePhaseOn(item.phases,'history_round_trip_ms',performance.now()-item.sentAt);
        notePhaseOn(item.phases,'history_round_trips',1);
      }
      if(reply.error){const error=Object.assign(new Error(reply.error.message),{status:reply.error.status});item.reject(error);}
      else item.resolve(reply.result);
    });
    const failed=(reason:string)=>{
      if(this.worker!==worker)return;
      for(const [id,item] of this.pending){clearTimeout(item.timer);item.reject(new Error(reason));this.pending.delete(id);}
      void this.close().catch(error=>log('warn','history_page_worker_retirement_failed',errorFields(error)));
    };
    worker.on('error',error=>{
      // A failed IPC write does not establish that the child has exited.
      for(const item of this.pending.values()){clearTimeout(item.timer);item.reject(error);}
      this.pending.clear();
      void this.close().catch(error=>log('warn','history_page_worker_retirement_failed',errorFields(error)));
    });
    worker.on('exit',code=>failed(`HISTORY_PAGE_WORKER_EXIT_${code}`));
    this.worker=worker;
    return worker;
  }
  /** Tops up one Codex conversation's kept history window in the background; failures only cost the next open. */
  prepareCodexWindow(sessionId:number,thread:string){
    // One top-up per conversation at a time: a change during one asks for exactly one more after
    // it, so a burst of completed items costs at most two top-ups, not one per item.
    if(this.preparing.has(thread)){this.preparing.set(thread,true);return;}
    this.preparing.set(thread,false);
    void this.request({operation:'prepare',sessionId:`concierge:${sessionId}`,cwd:'',cursor:null,limit:1,after:null,thread}).catch(()=>{}).finally(()=>{
      const again=this.preparing.get(thread);this.preparing.delete(thread);
      if(again)this.prepareCodexWindow(sessionId,thread);
    });
  }
  private readonly preparing=new Map<string,boolean>();
  /** Loads the worker before the first open asks for a page, instead of during it. */
  warm(){if(!this.sealed)this.ensure();}
  request(work:Work):Promise<unknown>{
    if(this.sealed)return Promise.reject(new Error('HISTORY_PAGE_WORKER_STOPPED'));
    let worker:ChildProcess;
    try{worker=this.ensure();}catch(error){return Promise.reject(error);}
    const id=this.nextId++;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        const item=this.pending.get(id);if(!item)return;
        this.pending.delete(id);
        // A read that gives up waiting says so on its log line rather than looking like its own work.
        if(item.phases)item.phases.history_worker_timeout_ms=Math.round(performance.now()-item.sentAt);
        item.reject(new Error('HISTORY_PAGE_STILL_PREPARING'));
        // An import already under way must finish and warm the worker. Killing it here
        // would make every retry start the same expensive cold read from zero.
      },this.requestWaitMs??(work.want||work.operation==='prepare'?HISTORY_WINDOW_WAIT_MS:5000));
      timer.unref?.();
      this.pending.set(id,{resolve,reject,timer,phases:historyReadPhases(),sentAt:performance.now()});
      worker.send({id,...work},error=>{
        if(!error)return;const item=this.pending.get(id);if(!item)return;
        clearTimeout(item.timer);this.pending.delete(id);item.reject(error);
      });
    });
  }
  close():Promise<void>{
    if(this.retirement)return this.retirement;
    this.sealed=true;
    const worker=this.worker;
    for(const item of this.pending.values()){clearTimeout(item.timer);item.reject(new Error('HISTORY_PAGE_WORKER_STOPPED'));}
    this.pending.clear();
    this.retirement=(async()=>{
      if(!worker)return;
      const signal=(name:NodeJS.Signals)=>{
        if(!worker.pid)return;
        try{process.kill(-worker.pid,name);}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}
      };
      const exited=new Promise<void>(resolve=>worker.once('close',()=>resolve()));
      // Terminate the owned process group, including imports still running after a caller timeout.
      signal('SIGTERM');
      let kill:ReturnType<typeof setTimeout>;
      const escalation=new Promise<never>((_,reject)=>{
        kill=setTimeout(()=>{
          try{signal('SIGKILL');}catch(error){reject(error);}
        },2000);
      });
      try{
        await Promise.race([exited,escalation]);signal('SIGKILL');
        while(worker.pid&&groupHasRunningProcesses(worker.pid))await new Promise(resolve=>setTimeout(resolve,10));
      }finally{clearTimeout(kill);}
      if(this.worker===worker)this.worker=null;
    })();
    return this.retirement;
  }
}

function notePhaseOn(phases:HistoryReadPhases,name:string,ms:number) {
  phases[name]=Math.round(((Number(phases[name])||0)+ms)*10)/10;
}
