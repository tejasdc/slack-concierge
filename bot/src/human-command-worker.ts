import { randomUUID } from "node:crypto";
import { thinkeringRequest } from "./thinkering-capability-target";
import { log, errorFields } from "./log";
import type { HumanCommand } from "./human-command-state";
import {currentProcessIdentity,processIdentityPayload} from './runtime-identity';
import {nextRetry} from './retry-core';
import {RETRY_POLICIES} from './retry-policies';

export type CommandDelivery = Readonly<{status:number;value:unknown}>;
export type TerminalHumanCommandStatus = Readonly<{
  custody:'server';actionId:string;status:'delivered'|'refused'|'canceled';
  decisionStage:'preparation'|'owner'|null;ownerStatus:number|null;ownerResponse:unknown;
  commandIdentity:Readonly<{version:1;actionId:string;clientId:string;sessionId:string;sequence:number;
    door:string;method:'POST';path:string;bodySha256:string}>;
}>;

/** The already root-private Thinkering capability socket runs its existing mutation preparation. */
export function callThinkeringCommand(path:string,command:unknown,socketPath:string):Promise<CommandDelivery>{
  return new Promise((resolve,reject)=>{
    const bytes=Buffer.from(JSON.stringify(command));
    const request=thinkeringRequest(path,{method:"POST",timeout:30_000,
      headers:{"content-type":"application/json","content-length":bytes.length}},response=>{
      const chunks:Buffer[]=[];let size=0;
      response.on("data",chunk=>{
        const part=Buffer.from(chunk as Uint8Array);size+=part.length;
        if(size>1_048_576){response.destroy(new Error("Command owner response is too large."));return;}
        chunks.push(part);
      });
      response.once("error",reject);
      response.once("end",()=>{
        try{resolve({status:response.statusCode??503,value:JSON.parse(Buffer.concat(chunks).toString("utf8"))});}
        catch(error){reject(error);}
      });
    },socketPath);
    request.once("timeout",()=>request.destroy(new Error("Thinkering command gateway timed out.")));
    request.once("error",reject);
    request.end(bytes);
  });
}

/**
 * The capture service keeps custody. This replaceable worker only transfers a retained command
 * to the existing owner route. An unconfirmed response is retried with its original action ID.
 */
export class HumanCommandWorker {
  private running=false;
  private timer:ReturnType<typeof setTimeout>|null=null;
  private active:Promise<void>|null=null;
  private terminalActive:Promise<void>|null=null;
  private terminalTimer:ReturnType<typeof setTimeout>|null=null;
  private terminalAgain=false;
  private nextPollMs=250;
  private queueFailures=0;
  private queueFailureSince=0;
  private queueNotified=false;
  private nextBlockedCheckMs=0;
  private readonly workerId=randomUUID();
  private readonly owner=currentProcessIdentity();
  constructor(private readonly options:Readonly<{
    queueUrl:string;queueToken:string;
    prepare:(command:HumanCommand)=>Promise<CommandDelivery>;
    deliver:(command:HumanCommand,prepared:unknown)=>Promise<CommandDelivery>;
    refused?:(command:HumanCommand,result:CommandDelivery)=>Promise<void>|void;
    retryBudgetReached?:(command:HumanCommand,reason:string,stage:"preparation"|"owner")=>Promise<void>|void;
    queueStopped?:(reason:string)=>Promise<void>|void;
    blocked?:(stream:{clientId:string;sessionId:string;headSequence:number;headActionId:string|null;
      headReason:string;waitingMessages:number;oldestWaitingAt:string})=>Promise<void>|void;
    publishTerminal?:(command:TerminalHumanCommandStatus)=>Promise<void>|void;
    fetch?:typeof fetch;
  }>){ }

  start(){if(this.running)return;this.running=true;this.wake();this.wakeTerminalEvents();}
  async stop(){this.running=false;if(this.timer)clearTimeout(this.timer);this.timer=null;
    if(this.terminalTimer)clearTimeout(this.terminalTimer);this.terminalTimer=null;
    await Promise.all([this.active,this.terminalActive]);}
  wake(){if(!this.running||this.active)return;if(this.timer)clearTimeout(this.timer);this.timer=null;this.active=this.drain()
    .catch(error=>{log("error","human_command_worker_failed",errorFields(error));})
    .finally(()=>{this.active=null;if(this.running)this.schedule(this.nextPollMs);});}
  private schedule(ms:number){if(!this.running||this.timer)return;this.timer=setTimeout(()=>{this.timer=null;this.wake();},ms);}
  private wakeTerminalEvents(){
    if(!this.running||!this.options.publishTerminal)return;
    if(this.terminalActive){this.terminalAgain=true;return;}
    if(this.terminalTimer)clearTimeout(this.terminalTimer);
    this.terminalTimer=null;
    this.terminalActive=this.publishPendingTerminalEvents()
      .catch(error=>log('warn','human_command_terminal_event_publish_failed',errorFields(error)))
      .finally(()=>{
        this.terminalActive=null;
        if(!this.running)return;
        if(this.terminalAgain){this.terminalAgain=false;this.wakeTerminalEvents();}
        else this.terminalTimer=setTimeout(()=>{this.terminalTimer=null;this.wakeTerminalEvents();},60_000);
      });
  }
  private async publishPendingTerminalEvents(){
    for(;;){
      const response=await (this.options.fetch??fetch)(`${this.options.queueUrl}/terminal-command-events`,{
        headers:{authorization:`Bearer ${this.options.queueToken}`},signal:AbortSignal.timeout(10_000),
      });
      if(!response.ok)throw new Error(`Terminal command outbox answered ${response.status}`);
      const body=await response.json() as {events:Array<{command:TerminalHumanCommandStatus}>};
      if(!Array.isArray(body.events))throw new Error('Invalid terminal command outbox page.');
      for(const event of body.events){
        const command=event.command;
        if(!command||typeof command.actionId!=='string'||command.commandIdentity?.actionId!==command.actionId
          ||!['delivered','refused','canceled'].includes(command.status))throw new Error('Invalid terminal command event.');
        // Times the legs between settling his command and its confirmation event reaching his
        // page (joined with human_command_event_served); the page waited up to 2 s on 2026-12-02.
        const publishStarted=performance.now();
        await this.options.publishTerminal!(command);
        const publishMs=Math.round(performance.now()-publishStarted);
        await this.queue('/terminal-command-events/published',{actionId:command.actionId});
        log('info','human_command_event_published',{action_id:command.actionId,publish_ms:publishMs,
          acknowledge_ms:Math.round(performance.now()-publishStarted)-publishMs});
      }
      if(body.events.length===0)return;
    }
  }
  private async queue(path:string,body:unknown):Promise<Response>{
    const response=await (this.options.fetch??fetch)(`${this.options.queueUrl}${path}`,{
      method:"POST",headers:{authorization:`Bearer ${this.options.queueToken}`,"content-type":"application/json"},
      body:JSON.stringify(body),signal:AbortSignal.timeout(10_000),
    });
    if(response.status===204)return response;
    if(!response.ok)throw new Error(`Command queue ${path} answered ${response.status}`);
    return response;
  }
  private async drain(){
    while(this.running){
      void this.checkBlockedStreams();
      const claimId=randomUUID();
      let claimed:Response;
      try{claimed=await this.queue("/commands/claim",{claimId,
        owner:processIdentityPayload(this.owner),workerId:this.workerId});}
      catch(error){
        this.queueFailures++;
        this.queueFailureSince ||=Date.now();
        const next=nextRetry({policy:RETRY_POLICIES.humanCommandQueue,attempt:this.queueFailures,
          startedAtMs:this.queueFailureSince,nowMs:Date.now(),classification:'transient'});
        this.nextPollMs=next.action==='retry'?Math.max(0,next.atMs-Date.now()):RETRY_POLICIES.humanCommandQueue.capDelayMs;
        if(next.action==='stop'&&!this.queueNotified){
          await this.options.queueStopped?.('The command custody queue stopped answering; retained commands remain pending.');
          this.queueNotified=true;
        }
        if(this.queueFailures===1||this.queueFailures%10===0)
          log("warn","human_command_claim_unavailable",{attempts:this.queueFailures,...errorFields(error)});
        return;
      }
      this.queueFailures=0;this.queueFailureSince=0;this.queueNotified=false;this.nextPollMs=250;
      if(claimed.status===204)return;
      const payload=await claimed.json() as {command:HumanCommand;prepared:unknown|null;attempts:number;createdAt:string;retryWindowStartedMs:number|null};
      const command=payload.command;
      const deliveryStarted=performance.now();
      let result:CommandDelivery;
      let decisionStage:"preparation"|"owner"="owner";
      let prepared=payload.prepared;
      if(!prepared){
        let preparation:CommandDelivery;
        try{preparation=await this.options.prepare(command);}
        catch(error){
          await this.retryOrStop(command,claimId,payload.attempts,payload.retryWindowStartedMs,payload.createdAt,
            `Preparation gateway unavailable: ${String(error)}`,'preparation');
          continue;
        }
        if(preparation.status>=500){
          await this.retryOrStop(command,claimId,payload.attempts,payload.retryWindowStartedMs,payload.createdAt,
            `Preparation gateway answered ${preparation.status}; delivery has not started.`,'preparation');
          continue;
        }
        if(preparation.status>=400){result=preparation;decisionStage="preparation";}
        else {
          prepared=preparation.value;
          let bytes:number;
          try{bytes=Buffer.byteLength(JSON.stringify({claimId,prepared}));}catch{bytes=Infinity;}
          if(!prepared||typeof prepared!=="object"||Array.isArray(prepared)||bytes>1_048_576){
            result={status:422,value:{error:{code:"INVALID_PREPARED_COMMAND",
              message:"The command could not be prepared for delivery."}}};
            decisionStage="preparation";
          }else {
            try{await this.queue(`/commands/${encodeURIComponent(command.actionId)}/prepare`,{claimId,prepared});}
            catch(error){
              await this.retryOrStop(command,claimId,payload.attempts,payload.retryWindowStartedMs,payload.createdAt,
                `Prepared command custody unavailable: ${String(error)}`,'preparation');
              continue;
            }
          }
        }
      }
      if(decisionStage==="owner")try{result=await this.options.deliver(command,prepared);}
      catch(error){
        log("warn","human_command_owner_unavailable",{action_id:command.actionId,attempts:payload.attempts,...errorFields(error)});
        await this.retryOrStop(command,claimId,payload.attempts,payload.retryWindowStartedMs,payload.createdAt,String(error));
        continue;
      }
      if(result.status>=500){
        await this.retryOrStop(command,claimId,payload.attempts,payload.retryWindowStartedMs,payload.createdAt,`Owner answered ${result.status}; acceptance is not proven.`);
        continue;
      }
      // A notification can close after transport custody. A later semantic refusal must
      // still reach its human; publish idempotently before settling that retained command.
      if(result.status>=400)await this.options.refused?.(command,result);
      await this.queue(`/commands/${encodeURIComponent(command.actionId)}/settle`,{
        claimId,ownerStatus:result.status,ownerResponse:result.value,decisionStage,
      });
      this.wakeTerminalEvents();
      log(result.status<300?"info":"warn","human_command_owner_settled",{
        action_id:command.actionId,owner_status:result.status,attempts:payload.attempts,
        delivery_ms:Math.round(performance.now()-deliveryStarted),
      });
    }
  }
  private async checkBlockedStreams(){
    if(Date.now()<this.nextBlockedCheckMs)return;
    this.nextBlockedCheckMs=Date.now()+30_000;
    try{
      const response=await (this.options.fetch??fetch)(`${this.options.queueUrl}/commands/blocked`,{
        headers:{authorization:`Bearer ${this.options.queueToken}`},signal:AbortSignal.timeout(10_000)});
      if(!response.ok)throw new Error(`Blocked command check answered ${response.status}`);
      const body=await response.json() as {streams:Array<{clientId:string;sessionId:string;headSequence:number;
        headActionId:string|null;headReason:string;waitingMessages:number;oldestWaitingAt:string}>};
      for(const stream of body.streams)await this.options.blocked?.(stream);
    }catch(error){log('warn','human_command_blocked_check_failed',errorFields(error));}
  }
  private async retryOrStop(command:HumanCommand,claimId:string,attempts:number,retryWindowStartedMs:number|null,createdAt:string,reason:string,
    stage:"preparation"|"owner"="owner"){
    const startedAtMs=retryWindowStartedMs??Date.parse(createdAt.replace(' ','T')+'Z');
    const next=nextRetry({policy:RETRY_POLICIES.humanCommandDelivery,attempt:attempts,
      startedAtMs:Number.isFinite(startedAtMs)?startedAtMs:Date.now(),nowMs:Date.now(),classification:'transient'});
    const address=`/commands/${encodeURIComponent(command.actionId)}`;
    if(next.action==='retry'){
      await this.queue(address+'/retry',{claimId,nextAttemptMs:next.atMs});
      return;
    }
    // An outage gives no terminal answer. Report the exceeded window once, then start another
    // bounded window with the same retained bytes and action identity. The owner deduplicates an
    // earlier acceptance whose acknowledgement was lost.
    await this.options.retryBudgetReached?.(command,reason,stage);
    await this.queue(address+'/retry',{claimId,nextAttemptMs:Date.now()+RETRY_POLICIES.humanCommandDelivery.capDelayMs,
      restartWindow:true});
    log('warn','human_command_delivery_waiting',{action_id:command.actionId,attempts,stage,reason});
  }
}
