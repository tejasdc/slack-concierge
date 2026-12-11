import {db,getSessionById,type SessionRow} from './state';
import {sessionMetadata} from './session-inputs';
import {sessionAddress} from './session-address';

// Read here rather than imported from the handoff module so the Inbox topic code can use this
// check without pulling the whole handoff graph into its imports.
function successorOf(sessionId:number):number|null {
  const accepted=db.query("SELECT successor_session_id FROM session_handoffs WHERE predecessor_session_id=? AND state='accepted' ORDER BY accepted_at DESC LIMIT 1")
    .get(sessionId) as {successor_session_id:number}|null;
  return accepted?.successor_session_id??null;
}

/**
 * An implementation worker is a cheaper session started by `sessions implement` to carry out one
 * fixed design and report back to the session that designed it. It is never a long-lived owner:
 * on 2026-12-08 the Inbox router addressed a new Jot topic to such a Sonnet worker because it had
 * built the code, his thread replies then followed it, and for three days Tejas was talking to
 * Sonnet without knowing it. A worker therefore takes work only from its designer (or the
 * designer's handoff successor) and is never a destination for his thread replies. Handing the
 * worker off to a top model creates an ordinary successor without this mark.
 */
export function isImplementationWorker(session:SessionRow):boolean {
  return !!sessionMetadata(session).implementationFor;
}

function designerOf(session:SessionRow):number|null {
  const worker=sessionMetadata(session).implementationFor;
  if(!worker)return null;
  const request=db.query('SELECT source_session_id FROM session_communication_requests WHERE request_id=?')
    .get(worker.requestId) as {source_session_id:number}|null;
  return request?.source_session_id??null;
}

/** The designer and every session that took its work over by handoff, oldest first. */
function designerLine(designer:number):number[] {
  const line=[designer];
  for(let hop=0;hop<8;hop++){
    const id=successorOf(line[line.length-1]!);
    if(!id||line.includes(id))break;
    line.push(id);
  }
  return line;
}

/**
 * The session that currently owns this worker's work: the worker's own handoff successor when it
 * was handed to a top model, otherwise its designer (after any handoff), or null.
 */
export function workerOwner(session:SessionRow):SessionRow|null {
  const handedTo=designerLine(session.id);
  if(handedTo.length>1)return getSessionById(handedTo[handedTo.length-1]!)??null;
  const designer=designerOf(session);
  if(designer===null)return null;
  const line=designerLine(designer);
  return getSessionById(line[line.length-1]!)??null;
}

/**
 * Refusal text when a request would make a worker an owner, or null when it may go.
 * Only its designer line may give a worker work; nobody gives it thread work or his messages.
 * A plain question that returns to the asker stays open to every agent.
 */
export function workerRequestRefusal(target:SessionRow,sender:number,request:{work:boolean;thread:boolean}):string|null {
  if(!isImplementationWorker(target))return null;
  const designer=designerOf(target);
  const fromDesigner=designer!==null&&designerLine(designer).includes(sender);
  if(!request.thread&&(!request.work||fromDesigner))return null;
  const owner=workerOwner(target);
  const ownerAddress=owner?sessionAddress(owner):null;
  return `${sessionAddress(target)} is an implementation worker on a cheaper model: it carries out one fixed design for `
    +`${ownerAddress??'the session that designed it'} and never takes thread work or Tejas's messages. `
    +(ownerAddress?`Send this to ${ownerAddress}, which owns the work. `:'')
    +`To make it a long-lived owner, hand the worker off to a top model first (sessions handoff ${sessionAddress(target)} --provider <top-model alias> --reason "<why>") and address the successor.`;
}
