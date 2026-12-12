import {returnActionRefusal} from './action-refusal-returns';
import {getAcceptedSessionInput,nativeRunId} from './session-inputs';
import {localSessionNumber} from './peer-identity';
import type {OwnerAdmission} from './session-owner';

const reasons={
  'envelope-changed':'The exact saved message changed before submission.',
  'messages-refused':'Messages on the Mac refused the send before submission.',
  'messages-native-failure':'Messages matched the original submission to a native failure. The message was submitted; check the original outcome before any further send.',
  'gmail-refused':'Gmail rejected the submission.',
  'gmail-auth-refused':'Gmail rejected sign-in for this submission.',
  'gmail-permission-refused':'Gmail denied permission for this submission.',
  'gmail-rate-refused':'Gmail declined this submission because of a rate or quota limit.',
  'icloud-auth-refused':'iCloud Mail rejected mailbox sign-in before sending.',
  'icloud-recipient-refused':'iCloud Mail rejected the recipient before accepting the message.',
  'whatsapp-disconnected':'The WhatsApp bridge refused this send because its device was not linked.',
  'whatsapp-recipient-refused':'WhatsApp reported that the destination is unavailable on WhatsApp.',
  'whatsapp-attachment-changed':'The exact WhatsApp attachment could not be verified before submission.',
  'whatsapp-refused':'WhatsApp refused this message before submission.',
} as const;

type SendRefusal={messageId:string;actionId:string;inputId:string;runId:string;sourceSession:string;code:keyof typeof reasons};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const inputIdentity=/^[a-zA-Z0-9][a-zA-Z0-9:._+/%-]{0,1299}$/;

export function parseSendRefusal(body:unknown):SendRefusal|null {
  if(!body||typeof body!=='object'||Array.isArray(body))return null;
  const {messageId,actionId,inputId,runId,sourceSession,code}=body as Record<string,unknown>;
  if(Object.keys(body).length!==6||typeof messageId!=='string'||!uuid.test(messageId)||
    typeof actionId!=='string'||!uuid.test(actionId)||typeof runId!=='string'||!uuid.test(runId)||
    typeof inputId!=='string'||!inputIdentity.test(inputId)||typeof sourceSession!=='string'||!/^[a-z][a-z0-9-]{0,31}:[1-9][0-9]{0,15}$/.test(sourceSession)||
    typeof code!=='string'||!Object.hasOwn(reasons,code))return null;
  return {messageId,actionId,inputId,runId,sourceSession,code:code as keyof typeof reasons};
}

export function receiveSendRefusal(refusal:SendRefusal,admit:(admission:OwnerAdmission)=>unknown):string|null {
  const {messageId,actionId,inputId,runId,sourceSession,code}=refusal;
  const source=getAcceptedSessionInput(inputId);
  if(!source?.turn_id||source.session_id!==localSessionNumber(sourceSession)||nativeRunId(source.turn_id)!==runId)return null;
  // The sender holds a durable receipt and retries until this owner accepts it. If admission
  // throws, there must be no acknowledgement here. A repeated action reuses the owner's input.
  return returnActionRefusal(admit,{sessionId:source.session_id,source:{inputId,runId},
    kind:'message send',actionId,target:`message ${messageId}`,refusedBy:'thnkr.ing’s send owner',reason:reasons[code]});
}
