import {createHash} from 'node:crypto';
import {stablePayload} from './session-inputs';

export const PEER_HANDOFF_ROUTE='/sessions/v1/peers/handoff-proposals';
export const PEER_HANDOFF_SCOPE='peer-handoff-proposal';

export type HandoffSelection={
  provider:string;model?:string;effort?:string;reason:string;sessionName?:string;actionId:string;
};
export type PeerHandoffProposal=HandoffSelection&{
  requestId:string;address:string;destination:string;
  requestSource:{inputId:string;runId:string;operationId:string;recipientSessionId:string};
  origin:{peer:string;sessionId:string;inputId:string;runId:string};
};

const machine=/^[a-z][a-z0-9-]{0,31}$/;
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const nonempty=(value:unknown,max:number):value is string=>typeof value==='string'&&value.length<=max&&!!value.trim();

export function readPeerHandoffProposal(value:unknown):PeerHandoffProposal {
  const proposal=value as PeerHandoffProposal|null;
  const origin=proposal?.origin;
  if(!proposal||!origin||!nonempty(origin.peer,32)||!machine.test(origin.peer)
    ||!nonempty(proposal.destination,32)||!machine.test(proposal.destination)||origin.peer===proposal.destination
    ||!nonempty(origin.sessionId,32)||!/^concierge:[1-9][0-9]*$/.test(origin.sessionId)
    ||!nonempty(origin.inputId,256)||!nonempty(origin.runId,256)
    ||!nonempty(proposal.requestSource?.inputId,256)||!nonempty(proposal.requestSource?.runId,256)
    ||!nonempty(proposal.requestSource?.operationId,256)||!nonempty(proposal.requestSource?.recipientSessionId,32)
    ||!/^concierge:[1-9][0-9]*$/.test(proposal.requestSource.recipientSessionId)
    ||!nonempty(proposal.address,128)||!/^session:[A-Za-z0-9_-]+$/.test(proposal.address)
    ||!nonempty(proposal.requestId,36)||!uuid.test(proposal.requestId)
    ||!nonempty(proposal.actionId,100)||!/^[a-zA-Z0-9_-]+$/.test(proposal.actionId)
    ||!nonempty(proposal.provider,80)||!nonempty(proposal.reason,4000)
    ||proposal.model!==undefined&&!nonempty(proposal.model,120)
    ||proposal.effort!==undefined&&!nonempty(proposal.effort,80)
    ||proposal.sessionName!==undefined&&!nonempty(proposal.sessionName,120))
    throw new Error('A peer handoff needs one exact request, address, live source, action and provider choice.');
  const {requestId,address,destination,actionId,provider,model,effort,reason,sessionName}=proposal;
  return {requestId,address,destination,actionId,provider,model,effort,reason,sessionName,
    requestSource:{inputId:proposal.requestSource.inputId,runId:proposal.requestSource.runId,
      operationId:proposal.requestSource.operationId,recipientSessionId:proposal.requestSource.recipientSessionId},
    origin:{peer:origin.peer,sessionId:origin.sessionId,inputId:origin.inputId,runId:origin.runId}};
}

/** Machine names are part of the idempotency key. A remote input never names a local actor. */
export function peerHandoffSource(proposal:PeerHandoffProposal):string {
  const identity=stablePayload([proposal.origin.peer,proposal.origin.inputId,proposal.actionId]);
  return `${PEER_HANDOFF_SCOPE}:${createHash('sha256').update(identity).digest('hex')}`;
}
