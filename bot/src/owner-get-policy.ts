import {presentationContractFor} from './presentation-reader-contracts';
import {PEER_REPLY_MAX_RESPONSE_BYTES} from './owner-transport-policy';

type Route=Readonly<{path:string;purpose:string;maxResponseBytes:number;kind:'control'|'legacy'}>;
const MiB=1024*1024;
/** Exact GET entrances outside the prepared presentation contract. No family prefix is admitted.
 * Legacy interactive routes are named debt, response-capped while callers move to prepared pages.
 * They are not a basis for adding another page: new interactive reads belong in PRESENTATION_READERS. */
export const OWNER_GET_EXCEPTIONS:readonly Route[]=[
 {path:'/lab/conversations/:id',purpose:'one exact Lab binding and at most twenty bounded activation states',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/lab/conversations/:id/requests/:id',purpose:'one exact Lab invocation binding before provider admission',maxResponseBytes:MiB,kind:'control'},
 {path:'/lab/conversations/:id/memberships/:id',purpose:'one exact immutable Lab membership revision with at most sixteen voices and its coordinator',maxResponseBytes:MiB,kind:'control'},
 {path:'/lab/conversations/:id/participant-changes/:id',purpose:'one exact retained Lab participant-change identity and membership revision',maxResponseBytes:MiB,kind:'control'},
 {path:'/lab/conversations/:id/responses/:id/:id',purpose:'one exact retained original Lab answer for authenticated journal publication',maxResponseBytes:8*MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/view',purpose:'one source-bound disposable session view',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/capabilities',purpose:'one source-bound provider capability view',maxResponseBytes:MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/receipts',purpose:'one source-bound session receipt page',maxResponseBytes:8*MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/receipts/changes',purpose:'one source-bound session receipt change page',maxResponseBytes:8*MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/history',purpose:'one source-bound provider history page',maxResponseBytes:8*MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/history/messages/:id/detail',purpose:'one source-bound history detail',maxResponseBytes:0,kind:'control'},
 {path:'/agent-test/sessions/:id/events',purpose:'one source-bound event page',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/events/stream',purpose:'one source-bound event stream',maxResponseBytes:0,kind:'control'},
 {path:'/agent-test/sessions/:id/operations/:id',purpose:'one source-bound operation receipt',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/attachments/:id',purpose:'one source-bound retained attachment',maxResponseBytes:64*MiB,kind:'control'},
 {path:'/agent-test/sessions/:id/runs/:id',purpose:'one source-bound provider run',maxResponseBytes:MiB,kind:'control'},
 {path:'/events/stream',purpose:'event stream; no materialized response body',maxResponseBytes:0,kind:'control'},
 {path:'/events',purpose:'cursor-paged owner event transport',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/status',purpose:'exact service health',maxResponseBytes:MiB,kind:'control'},
 {path:'/pause-all',purpose:'bounded global pause control state and stopped run receipts',maxResponseBytes:MiB,kind:'control'},
 {path:'/focus-hold',purpose:'one bounded Inbox router lease and queued count',maxResponseBytes:MiB,kind:'control'},
 {path:'/sources/refresh',purpose:'the most recent ChatGPT source refresh pass, from owner memory',maxResponseBytes:MiB,kind:'control'},
 {path:'/releases',purpose:'release-control history; migration to a page remains due',maxResponseBytes:2*MiB,kind:'legacy'},
 {path:'/auth/providers',purpose:'provider sign-in/control state',maxResponseBytes:MiB,kind:'control'},
 {path:'/auth/claude-launch-choice',purpose:'account binding for one new agent-started Claude process',maxResponseBytes:MiB,kind:'control'},
 {path:'/auth/claude-resume-binding',purpose:'dispatcher-signed account binding for a resumed Claude session UUID',maxResponseBytes:MiB,kind:'control'},
 {path:'/requirements',purpose:'his recorded requirements, decisions and failure cases closest to some words (read by the thnkr.ing commit design check)',maxResponseBytes:MiB,kind:'control'},
 {path:'/models',purpose:'provider model choices',maxResponseBytes:MiB,kind:'control'},
 {path:'/usage/breakdown',purpose:'two bounded accounting periods',maxResponseBytes:MiB,kind:'control'},
 {path:'/usage/allowance',purpose:'cached weekly allowance for up to 100 visible session and topic rows',maxResponseBytes:MiB,kind:'control'},
 {path:'/standing-agents/:role',purpose:'one standing role\'s current session, by a few exact queries',maxResponseBytes:MiB,kind:'control'},
 {path:'/projects',purpose:'registered project choices; finite owner catalogue',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/projects/:id/status',purpose:'one project setup status',maxResponseBytes:MiB,kind:'control'},
 {path:'/canvas-projects/:id',purpose:'one Canvas project provisioning status',maxResponseBytes:MiB,kind:'control'},
 {path:'/projects/:id/instructions',purpose:'one exact project instructions file',maxResponseBytes:8*MiB,kind:'control'},
 {path:'/projects/:id/todos',purpose:'one exact project task file',maxResponseBytes:8*MiB,kind:'control'},
 {path:'/projects/:id/files',purpose:'one bounded folder inside a registered project',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/files',purpose:'one explicitly named workspace file; size still capped',maxResponseBytes:32*MiB,kind:'control'},
 {path:'/saved-work/settings',purpose:'one saved-work settings record',maxResponseBytes:MiB,kind:'control'},
 {path:'/attachments/:id',purpose:'one retained attachment; size still capped',maxResponseBytes:64*MiB,kind:'control'},
 {path:'/attachments/:id/content',purpose:'one retained attachment\'s bytes, validated by its sha256; size still capped',maxResponseBytes:64*MiB,kind:'control'},
 {path:'/attachments/:id/transcription',purpose:'one attachment transcription status',maxResponseBytes:MiB,kind:'control'},
 {path:'/operations/:id',purpose:'one exact operation receipt',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/operations/:id/human-conversation',purpose:'his own messages around one exact message of his, from the retained ledger; paged',maxResponseBytes:4*MiB,kind:'control'},
 {path:'/runs/:id',purpose:'one exact run status',maxResponseBytes:MiB,kind:'control'},
 {path:'/requests/:id',purpose:'one exact addressed request and event set; needs paging',maxResponseBytes:8*MiB,kind:'legacy'},
 {path:'/reports/chain/:id',purpose:'one accepted input ancestry and its report links',maxResponseBytes:MiB,kind:'control'},
 {path:'/reports/window',purpose:'bounded accepted report window with request settlement and thread-post state',maxResponseBytes:8*MiB,kind:'control'},
 {path:'/agent-proposals',purpose:'bounded counts of agent proposals waiting for his accept, his decisions per agent, and the latest fifty',maxResponseBytes:MiB,kind:'control'},
 {path:'/peers',purpose:'configured peer inventory',maxResponseBytes:MiB,kind:'control'},
 {path:'/work-thread',purpose:'which Inbox thread one change was made for; the turns running then and their transcripts',maxResponseBytes:MiB,kind:'control'},
 {path:'/peers/operations/:id',purpose:'one exact peer project setup receipt',maxResponseBytes:MiB,kind:'control'},
 {path:'/peers/requests/:id',purpose:'one exact peer request status',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/peers/requests/:id/replies/:id',purpose:'one exact peer reply including retained files',maxResponseBytes:PEER_REPLY_MAX_RESPONSE_BYTES,kind:'control'},
 {path:'/sessions/:id/details/:id',purpose:'one provider runtime detail',maxResponseBytes:32*MiB,kind:'control'},
 {path:'/sessions/:id/artifacts/:id',purpose:'one provider runtime artifact',maxResponseBytes:64*MiB,kind:'control'},
 {path:'/inbox/obligations',purpose:'one bounded view of every open Inbox obligation, owner and age',maxResponseBytes:2*MiB,kind:'control'},
 {path:'/inbox/:id',purpose:'one exact retained capture',maxResponseBytes:32*MiB,kind:'control'},
 {path:'/inbox',purpose:'one Inbox identity with selected view; retire this alias',maxResponseBytes:2*MiB,kind:'legacy'},
 {path:'/sessions',purpose:'UNBOUNDED whole catalogue; MUST REMOVE after peer migration',maxResponseBytes:8*MiB,kind:'legacy'},
 {path:'/sessions/:id',purpose:'legacy receipts page; MUST REMOVE after prepared consumers migrate',maxResponseBytes:8*MiB,kind:'legacy'},
 {path:'/sessions/:id/view',purpose:'selected exact view; attention prepared, other costs under review',maxResponseBytes:2*MiB,kind:'legacy'},
 {path:'/sessions/:id/capabilities',purpose:'bounded protocol feature negotiation for one exact session owner',maxResponseBytes:MiB,kind:'control'},
 {path:'/sessions/:id/history',purpose:'legacy cursor-paged provider history; retire after prepared message readers',maxResponseBytes:8*MiB,kind:'legacy'},
 {path:'/sessions/:id/history/messages/:id/detail',purpose:'one exact selected history message version; full JSON body on explicit selection, or 4 KiB verified compatibility part',maxResponseBytes:0,kind:'control'},
];
function matches(pattern:string,path:string){
 const expected=pattern.split('/').slice(1),actual=path.split('/').slice(1);
 return expected.length===actual.length&&expected.every((part,index)=>part.startsWith(':')?!!actual[index]:part===actual[index]);
}
export function ownerGetPolicy(method:string,path:string){
 if(method!=='GET')return null;
 const prepared=presentationContractFor(method,path);
 if(prepared)return {kind:'presentation' as const,maxResponseBytes:prepared.maxResponseBytes,contract:prepared};
 if(!path.startsWith('/sessions/v1/'))return null;
 const suffix=path.slice('/sessions/v1'.length);
 const exception=OWNER_GET_EXCEPTIONS.find(route=>matches(route.path,suffix));
 return exception?{...exception,contract:null}:null;
}
