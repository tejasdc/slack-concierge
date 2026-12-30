/**
 * Calls the owner makes on a runner's machine (docs/architecture/RUNNERS.md "Runner machine
 * calls"): read a path, start or ask after a watched command. Runners open no
 * port, so these ride the relay the runner already keeps open (runner-relay.ts, target
 * `runner-machine`): the owner opens one WebSocket per runner on its local request socket, the
 * gateway pairs it with the runner, and each call is one JSON message `{id, method, params}`
 * answered by `{id, result}` or `{id, error}`.
 *
 * Nothing here is an obligation: the owner's ledger keeps every decision, and a call that cannot be
 * answered (runner away, relay dropped, timeout) is an error the caller treats as not knowing this
 * time, exactly as it treats a local host that does not answer. A call is never resent by this
 * module; the callers' next poll asks again.
 */
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { log } from "./log";
import { awaitingOutside } from "./storage-observation";

const CALL_TIMEOUT_MS = 15_000;
export type RunnerMachineAnswerIdentity = Readonly<Record<string, unknown>>;
type Pending = { method:string; observeAnswer?: (identity:RunnerMachineAnswerIdentity|null)=>void; resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
type Channel = { socket: WebSocket; open: Promise<void>; pending: Map<number, Pending> };
const channels = new Map<string, Channel>();
let nextId = 0;

export class RunnerUnreachableError extends Error {}
/** The relay never accepted a request message, so this call cannot have acted on the runner. */
export class RunnerCallNotSentError extends RunnerUnreachableError {}
/** The responding process reports its loaded identity; absence on an old runner stays unknown. */
export class RunnerMachineCallError extends Error {
  constructor(message:string,readonly method:string,readonly answeringRunner:RunnerMachineAnswerIdentity|null,readonly code:string|number|null,readonly phase:string|null) {
    super(message);this.name='RunnerMachineCallError';
  }
}

function requestSocket() {
  return join(realpathSync(process.env.CONCIERGE_STATE_DIR!), "requests.sock");
}

function channel(runner: string): Channel {
  const existing = channels.get(runner);
  if (existing && existing.socket.readyState <= WebSocket.OPEN) return existing;
  const socket = new WebSocket(`ws+unix://${requestSocket()}:/runner/v1/relay/connect?runner=${encodeURIComponent(runner)}&target=runner-machine`);
  const pending = new Map<number, Pending>();
  const fail = (why: string) => {
    if (channels.get(runner)?.socket === socket) channels.delete(runner);
    for (const [id, call] of pending) { clearTimeout(call.timer); pending.delete(id); call.reject(new RunnerUnreachableError(`runner ${runner}: ${why}`)); }
  };
  const open = new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => { reject(new RunnerUnreachableError(`runner ${runner} has no call channel`)); fail("the call channel failed"); };
  });
  open.catch(() => {});
  socket.onclose = event => fail(`the call channel closed (${event.code}${event.reason ? ` ${event.reason}` : ""})`);
  socket.onmessage = event => {
    let message: any;
    try { message = JSON.parse(String(event.data)); } catch { return; }
    const call = pending.get(message?.id);
    if (!call) return;
    pending.delete(message.id); clearTimeout(call.timer);
    const identity=message.answeringRunner&&typeof message.answeringRunner==='object'&&!Array.isArray(message.answeringRunner)?message.answeringRunner:null;
    call.observeAnswer?.(identity);
    if (message.error !== undefined) call.reject(new RunnerMachineCallError(String(message.error),call.method,identity,
      typeof message.errorCode==='string'||typeof message.errorCode==='number'?message.errorCode:null,
      typeof message.errorPhase==='string'?message.errorPhase:null));
    else call.resolve(message.result);
  };
  const made = { socket, open, pending };
  channels.set(runner, made);
  return made;
}

/**
 * One call on `runner`'s machine. Rejects with RunnerUnreachableError when the runner cannot answer
 * within `timeoutMs` (opening the channel included). A launch passes a longer limit than the
 * runner's own supervisor wait, so a slow start is answered rather than abandoned.
 */
export async function runnerMachineCall<T = any>(runner: string, method: string, params: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS,
  observeAnswer?: (identity:RunnerMachineAnswerIdentity|null)=>void, beforeSend?:()=>void): Promise<T> {
  const current = channel(runner);
  const id = ++nextId;
  // The answer comes from another process, so the time is awaited, never owner slowness: a project
  // request waiting on its runner was read as a 16.8 s slow owner read (incident 4b6c9a1f).
  return awaitingOutside(() => new Promise<T>((resolve, reject) => {
    let expired = false;
    let sent = false;
    const timer = setTimeout(() => {
      expired = true;
      current.pending.delete(id);
      const message=`runner ${runner} did not answer ${method} within ${timeoutMs / 1000} s`;
      reject(sent?new RunnerUnreachableError(message):new RunnerCallNotSentError(message));
    }, timeoutMs);
    current.open.then(() => {
      if (expired) return; // never sent: a late send after the caller gave up would act unseen
      try { beforeSend?.(); }
      catch (error) {
        clearTimeout(timer);
        reject(new RunnerCallNotSentError(error instanceof Error?error.message:String(error)));
        return;
      }
      current.pending.set(id, { method, observeAnswer, resolve, reject, timer });
      try { current.socket.send(JSON.stringify({ id, method, params })); sent=true; }
      catch (error) { current.pending.delete(id); clearTimeout(timer); reject(new RunnerUnreachableError(String(error))); }
    }, error => { clearTimeout(timer); reject(new RunnerCallNotSentError(String(error))); });
  }));
}

/** Close every call channel (checks; the gateway's own stop also ends them). */
export function closeRunnerMachineCalls() {
  for (const { socket } of channels.values()) try { socket.close(1000, "the owner is stopping"); } catch { /* already closed */ }
  channels.clear();
}

/**
 * The runner's side of one channel: answer each call with `handle`, in any order. A handler's error
 * becomes the call's error; the channel stays open.
 */
export function serveRunnerMachineCalls(socket: WebSocket, handle: (method: string, params: any) => Promise<unknown>,answeringRunner?:RunnerMachineAnswerIdentity) {
  socket.onmessage = event => {
    let message: any;
    try { message = JSON.parse(String(event.data)); } catch { return; }
    if (typeof message?.id !== "number" || typeof message.method !== "string") return;
    void handle(message.method, message.params ?? {}).then(
      result => ({ id: message.id, result: result ?? null, ...(answeringRunner?{answeringRunner}:{}) }),
      error => ({ id: message.id, error: error instanceof Error ? error.message : String(error),
        ...(typeof error?.code==='string'||typeof error?.code==='number'?{errorCode:error.code}:{}),
        ...(typeof error?.phase==='string'?{errorPhase:error.phase}:{}),...(answeringRunner?{answeringRunner}:{}) }),
    ).then(answer => {
      try { socket.send(JSON.stringify(answer)); }
      catch (error) { log("warn", "runner_machine_call_unanswered", { method: message.method, error: String(error) }); }
    });
  };
}
