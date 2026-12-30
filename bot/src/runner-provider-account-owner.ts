/** Owner-only guard around a runner's Codex App Server account replacement. */
import { codexAdmissionHeld, codexAdmissionHoldSince, codexAdmissionRecoveryHolds, holdCodexAdmission, openCodexAdmissionKeepingIntent, codexRuntimeMaintenanceReceipt, recordCodexRuntimeMaintenanceProgress } from "./state";
import { isSharedRuntimeMaintenance, RUNTIME_MAINTENANCE_DRAIN_BOUND_MS } from "./codex-admission-holds";
import { runningCodexTurns } from "./provider-activation";
import { runnerMachineCall, RunnerCallNotSentError } from "./runner-machine-calls";
import {withCodexRestartLock} from './codex-restart-lock';
import {externallyRunningCodexTurns} from './provider-activation';
import {db} from './state';
import {sharedCodexAppServerClient} from './codex-app-server-client';
import {sameRuntime,sameRuntimeMaintenanceBinding,type RuntimeMaintenanceBinding,type RuntimeMaintenanceState,type RuntimeMaintenanceObservation} from './codex-runtime-maintenance';
import {isProcessIdentity} from './runtime-identity';

const activationReconciliations=new Map<string,Promise<void>>();
let activeActivationOperationId:string|null=null;

function terminalActivation(answer:any):boolean {
  return answer?.status==='applied'||answer?.status==='failed';
}

async function reconcileActivation(runner:string,account:string,operationId:string):Promise<void>{
  if(activationReconciliations.has(operationId))return;
  const work=(async()=>{
    for(;;){
      // An expired hold (CODEX_RUNNER_HOLD_BOUND_MS) ends this reconciliation; the switch is not retried.
      if(!codexAdmissionRecoveryHolds().some(({recovery})=>recovery.kind==='runner-activation'&&recovery.operationId===operationId))return;
      try{
        const result=await runnerMachineCall<any>(runner,"accounts.codex.activationStatus",{account,operationId});
        if(terminalActivation(result)){if(activeActivationOperationId===operationId)activeActivationOperationId=null;holdCodexAdmission(`codex:runner-activation:${runner}:${operationId}`,false);return;}
        if(result?.status==='uncertain')return;
      }catch{}
      await new Promise(resolve=>setTimeout(resolve,5_000));
    }
  })().finally(()=>activationReconciliations.delete(operationId));
  activationReconciliations.set(operationId,work);
}

export async function activateRunnerCodexAccount(runner: string, account: string, operationId: string, excludeTurnId?: number): Promise<unknown> {
  if (!runner.trim() || !account.trim() || !operationId.trim()) throw new Error("A runner, Codex account and stable activation operation id are required.");
  // A switch whose bounded hold expired (CODEX_RUNNER_HOLD_BOUND_MS) no longer blocks the next one.
  if(activeActivationOperationId&&!codexAdmissionRecoveryHolds().some(({recovery})=>recovery.kind==='runner-activation'&&recovery.operationId===activeActivationOperationId))
    activeActivationOperationId=null;
  if(activeActivationOperationId&&activeActivationOperationId!==operationId)
    return {status:'deferred',detail:'Another runner Codex account switch is unresolved; admission remains held until that exact operation is confirmed.'};
  activeActivationOperationId=operationId;
  const admissionHolder=`codex:runner-activation:${runner}:${operationId}`;
  holdCodexAdmission(admissionHolder,true,{kind:'runner-activation',runner,account,operationId});
  try {
    let result:any;
    try {
      result=await withCodexRestartLock(()=>runnerMachineCall<any>(runner,"accounts.codex.activate",{account,operationId},130_000,undefined,()=>{
        // The channel may have taken time to open. Check the exact turn and idle
        // boundary in the same synchronous step that sends the mutating request.
        if(excludeTurnId!==undefined&&!db.query("SELECT 1 FROM turns WHERE id=? AND status='running' AND stop_requested_at IS NULL").get(excludeTurnId))
          throw new Error('The opening turn no longer permits the Codex account switch.');
        const running=runningCodexTurns(excludeTurnId),external=externallyRunningCodexTurns();
        if(running!==0||external!==0)throw new Error(running<0||external<0
          ?'Codex activity could not be checked, so the runner was left alone.'
          :'A Codex turn is active on the owner or another Codex client, so the runner was left alone.');
      }));
    }
    catch(error){
      if(error instanceof RunnerCallNotSentError){
        activeActivationOperationId=null;
        holdCodexAdmission(admissionHolder,false);
        return {status:'deferred',detail:error.message};
      }
      void reconcileActivation(runner,account,operationId);
      return {status:'uncertain',detail:`The runner did not confirm the Codex account switch; new Codex turns remain held while Concierge checks this same operation again. ${error instanceof Error?error.message:String(error)}`};
    }
    if(result?.status==='deferred'||result?.status==='busy'){
      activeActivationOperationId=null;
      holdCodexAdmission(admissionHolder,false);
      return {...result,status:'deferred'};
    }
    if(terminalActivation(result)){activeActivationOperationId=null;holdCodexAdmission(admissionHolder,false);return result;}
    // The runner can have restarted its App Server even when the relay answer was lost.
    // Keep admission closed and reconcile this same durable operation id until the runner
    // confirms applied/failed; a timeout is not evidence that switching stopped.
    void reconcileActivation(runner,account,operationId);
    return {status:'uncertain',detail:'The runner has not yet confirmed the Codex account switch; new Codex turns remain held while Concierge checks this same operation again.'};
  } catch(error) { activeActivationOperationId=null;holdCodexAdmission(admissionHolder,false); throw error; }
}

/** Reconcile durable runner operations after an owner process restart, without gating startup. */
export function resumeRunnerCodexAdmissionHolds():void{
  resumeRunnerCodexRuntimeMaintenance();
  for(const {recovery} of codexAdmissionRecoveryHolds())if(recovery.kind==='runner-activation'){
    activeActivationOperationId=recovery.operationId;
    holdCodexAdmission(`codex:runner-activation:${recovery.runner}:${recovery.operationId}`,true,recovery);
    void reconcileActivation(recovery.runner,recovery.account,recovery.operationId);
  }
}

const runtimeMaintenanceFlights=new Map<string,Promise<unknown>>();
export function progressRunnerCodexRuntimeMaintenance(runner:string,binding:RuntimeMaintenanceBinding):Promise<unknown>{
  const holder=`codex:runner-runtime-maintenance:${runner}:${binding.operationId}`;
  const recovery={kind:'runner-runtime-maintenance' as const,runner,...binding};
  const previous=codexAdmissionRecoveryHolds().find(row=>row.holder===holder);
  if(previous&&(previous.recovery.kind!==recovery.kind||previous.recovery.runner!==runner||!sameRuntimeMaintenanceBinding(previous.recovery as typeof recovery,binding)))
    throw new Error('The retained maintenance operation cannot change its source or release.');
  const receipt=codexRuntimeMaintenanceReceipt(runner,binding);
  if(receipt?.phase==='applied')return Promise.resolve(receipt);
  const pending=runtimeMaintenanceFlights.get(holder);if(pending)return pending;
  // Past its drain bound the maintenance holds admission only around its own swap attempt.
  let swapOnly=false;
  const work=withCodexRestartLock(async()=>{try{
    const current=codexRuntimeMaintenanceReceipt(runner,binding);
    if(current?.phase==='applied')return current;
    let result:Record<string,unknown>,applied:RuntimeMaintenanceState|null=null;
    try{
      const observed=await runnerMachineCall<RuntimeMaintenanceObservation>(runner,'accounts.codex.runtimeMaintenance.observe',{binding},130_000);
      if(!observed||typeof observed.verified!=='boolean'||typeof observed.persisted!=='boolean'
        ||(observed.applied===null?observed.verified||observed.persisted:observed.applied?.phase!=='applied'))
        throw new Error('The runner did not return an exact terminal observation.');
      if(observed.applied&&!sameRuntimeMaintenanceBinding(observed.applied.binding,binding))throw new Error('The terminal observation changed its retained binding.');
      applied=observed.applied;
      if(applied&&!observed.verified)throw new Error(observed.detail??'The exact applied replacement is unverified.');
      if(!applied){
        // Only an unfinished operation closes admission and reaches the ordinary idle/drain guard.
        const busy=()=>(db.query(`SELECT COUNT(*) AS count FROM turns JOIN sessions ON sessions.id=turns.session_id
          WHERE sessions.provider_id='codex' AND turns.status IN ('running','delivering')
          AND COALESCE(json_extract(sessions.native_metadata_json,'$.outside'),0)=0`).get() as {count:number}).count!==0||externallyRunningCodexTurns()!==0;
        // The drain is bounded (RUNTIME_MAINTENANCE_DRAIN_BOUND_MS): after it, waiting for running work
        // never holds new Codex work; admission closes only for a swap at an idle moment (2026-11-18).
        const since=codexAdmissionHoldSince(holder);
        swapOnly=since!==null&&Date.now()-since>=RUNTIME_MAINTENANCE_DRAIN_BOUND_MS;
        if(swapOnly&&busy())return recordCodexRuntimeMaintenanceProgress(runner,binding,{phase:'waiting',operationId:binding.operationId,
          detail:'Admission is open: the drain bound passed while owned or native work stayed active; maintenance runs at the next idle moment.'});
        holdCodexAdmission(holder,true,recovery);
        if(busy())return recordCodexRuntimeMaintenanceProgress(runner,binding,{phase:'waiting',operationId:binding.operationId,detail:'Admission is held; existing owned or native work remains active or uncertain.'});
        const progressed=await runnerMachineCall<RuntimeMaintenanceState>(runner,'accounts.codex.runtimeMaintenance',{binding},130_000);
        if(progressed.phase!=='applied')return recordCodexRuntimeMaintenanceProgress(runner,binding,progressed as unknown as Record<string,unknown>);
        if(!sameRuntimeMaintenanceBinding(progressed.binding,binding))throw new Error('The runner result changed its retained binding.');
        applied=progressed;
      }
      if(!sameRuntimeMaintenanceBinding(applied.binding,binding)||!isProcessIdentity(applied.replacement)
        ||applied.original!==undefined&&!isProcessIdentity(applied.original))throw new Error('The runner result changed its retained operation or replacement.');
      if(observed.applied&&!observed.persisted){
        const published=await runnerMachineCall<RuntimeMaintenanceState>(runner,'accounts.codex.runtimeMaintenance.publish',{binding},130_000);
        if(published.phase!=='applied'||!sameRuntimeMaintenanceBinding(published.binding,binding)
          ||!sameRuntime(published.replacement,applied.replacement))throw new Error('The exact runtime completion was not durably published.');
        applied=published;
      }
      const client=sharedCodexAppServerClient();
      if(client.nativeEndpoint.relayRunner!==runner)throw new Error('The persistent owner API is bound to a different runner.');
      const models=await client.observeModels({requestTimeoutMs:20_000});
      if(!Array.isArray(models?.data)||!models.data.length)throw new Error('The owner protected model proof did not answer.');
      const confirmed=await runnerMachineCall<RuntimeMaintenanceObservation>(runner,'accounts.codex.runtimeMaintenance.observe',{binding},130_000);
      if(confirmed?.verified!==true||confirmed.persisted!==true||confirmed.applied?.phase!=='applied'||!confirmed.applied.replacement||!sameRuntimeMaintenanceBinding(confirmed.applied.binding,binding)
        ||!sameRuntime(confirmed.applied.replacement,applied.replacement))throw new Error(confirmed?.detail??'The exact applied replacement changed during owner proof.');
      result=applied as unknown as Record<string,unknown>;
    }catch(error){result={phase:'uncertain',operationId:binding.operationId,...(applied?{applied}:{}),detail:error instanceof Error?error.message:String(error)};}
    return recordCodexRuntimeMaintenanceProgress(runner,binding,result);
  }finally{if(swapOnly)openCodexAdmissionKeepingIntent(holder);}}).finally(()=>runtimeMaintenanceFlights.delete(holder));
  runtimeMaintenanceFlights.set(holder,work);return work;
}

/** Reopen admission for maintenance drains past their bound; a swap in flight keeps its hold. */
export function boundRuntimeMaintenanceDrains(nowMs=Date.now()):string[]{
  const opened:string[]=[];
  for(const {holder,recovery} of codexAdmissionRecoveryHolds()){
    if(!isSharedRuntimeMaintenance(holder,recovery)||runtimeMaintenanceFlights.has(holder)||!codexAdmissionHeld(holder))continue;
    const since=codexAdmissionHoldSince(holder);
    if(since!==null&&nowMs-since>=RUNTIME_MAINTENANCE_DRAIN_BOUND_MS){openCodexAdmissionKeepingIntent(holder);opened.push(holder);}
  }
  return opened;
}

/** Existing startup/execution-change recovery advances the same retained intent, never a new turn. */
export async function resumeRunnerCodexRuntimeMaintenance():Promise<void>{
  const pending:Promise<unknown>[]=[];
  for(const {recovery} of codexAdmissionRecoveryHolds())if(recovery.kind==='runner-runtime-maintenance'){
    const {kind,runner,...binding}=recovery;
    pending.push(Promise.resolve().then(()=>progressRunnerCodexRuntimeMaintenance(runner,binding)));
  }
  await Promise.allSettled(pending);
}
