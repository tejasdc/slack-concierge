import {spawn} from 'node:child_process';
import {thinkeringRequest} from './thinkering-capability-target';
import {awaitingOutside} from './storage-observation';
import {log} from './log';
import {getAcceptedSessionInput} from './session-inputs';
import {getSessionById} from './state';

/**
 * A question to Tejas is a micro UI, never a sentence. Tejas, 2026-12-20, after an agent asked him
 * in prose whether to cancel a class: "even if it is a cancellation, it's a button. I'm not gonna
 * say it, I'm not gonna type it … so most of the communication happens in the UIs."
 *
 * thnkr.ing owns the catalogue and the validator (its docs/architecture/micro-uis.md); Concierge
 * owns the task boundary where an agent declares that it needs him: a `needs_you` outcome and a
 * `needs_decision` reply. This reads that question's own text, finds its fenced ```ui blocks and
 * asks thnkr.ing whether one of them is a valid card that asks for an answer. It never turns prose
 * into buttons (an inferred approval button is exactly the failure) and never reads an ordinary
 * informational reply.
 *
 * Observation mode: the question is always accepted; a question without a valid asking card gets a
 * warning naming the catalogue and the closest kinds, and every checked question is counted per
 * provider in the journal (`micro_ui_question`). When it turns into a refusal is recorded in
 * docs/architecture/MICRO-UI-QUESTIONS.md.
 */
export type MicroUiQuestionState='asks'|'tell-only'|'invalid'|'missing'|'unchecked';
export type MicroUiQuestionCheck={state:MicroUiQuestionState;kinds:string[];errors:string[]};

const SOCKET=process.env.THINKERING_SESSION_CAPABILITY_SOCKET||'/run/thinkering/session-capabilities.sock';
const LOCAL_MS=3_000,MAC_MS=8_000,LIMIT=1_048_576,CATALOGUE_MS=10*60_000,MOST_BLOCKS=4;
export const MICRO_UI_CATALOGUE_COMMAND=`curl -s --unix-socket ${SOCKET} http://x/micro-ui/catalogue`;

/** The kinds that fit each reason only he can answer; the catalogue has the fields of each. */
const CLOSEST:Record<string,string[]>={
  'sign-in':['reconnect','blocked'],
  secret:['secret'],
  device:['blocked','checklist'],
  ambiguous:['disambiguate','choice','either-or'],
  approval:['confirm','yes-no'],
};
const DEFAULT_CLOSEST=['choice','yes-no','recommend','date-pick','short-answer'];

/** Every fenced block whose language is `ui`, body only. */
export function microUiBlocks(text:string):string[]{
  // Fences are read the way Markdown reads them, one line at a time: a ```ui block quoted inside a
  // longer outer fence (an agent showing the format) is that fence's text, which thnkr.ing draws
  // as code, never a card, so it is never judged as one.
  const blocks:string[]=[];
  let open:{marker:string;ui:boolean;lines:string[]}|null=null;
  for(const line of text.split(/\r?\n/)){
    const fence=/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^`\s]*)[^`]*$/.exec(line);
    if(!open){
      if(fence)open={marker:fence[1]!,ui:fence[2]!.toLowerCase()==='ui',lines:[]};
      continue;
    }
    const close=/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if(close&&close[1]![0]===open.marker[0]&&close[1]!.length>=open.marker.length){
      if(open.ui)blocks.push(open.lines.join('\n'));
      open=null;
    }else open.lines.push(line);
  }
  return blocks;
}

type Answer={status:number;body:string};
function overSocket(path:string,method:'GET'|'POST',body?:string):Promise<Answer>{
  return new Promise((resolve,reject)=>{
    const request=thinkeringRequest(path,{method,timeout:LOCAL_MS,
      ...(body!==undefined?{headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}}:{})},response=>{
      const chunks:Buffer[]=[];let size=0;
      response.on('data',chunk=>{const part=Buffer.from(chunk as Uint8Array);size+=part.length;if(size>LIMIT)response.destroy(new Error('too large'));else chunks.push(part);});
      response.once('error',reject);
      response.once('end',()=>resolve({status:response.statusCode??0,body:Buffer.concat(chunks).toString('utf8')}));
    });
    request.once('timeout',()=>request.destroy(new Error('timeout')));
    request.once('error',reject);
    request.end(body);
  });
}
/** The Mac reaches thnkr.ing over SSH, as its to-do and thesaurus reads do. */
function overSsh(path:string,method:'GET'|'POST',body?:string):Promise<Answer>{
  return new Promise((resolve,reject)=>{
    const post=method==='POST'?` -X POST -H 'content-type: application/json' --data-binary @-`:'';
    const child=spawn('ssh',['-o','BatchMode=yes','-o','ConnectTimeout=4','remote-box',
      `curl -s --max-time 5 --unix-socket ${SOCKET}${post} -w '\\n%{http_code}' 'http://x${path}'`],{stdio:['pipe','pipe','ignore']});
    const chunks:Buffer[]=[];let size=0;
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('timeout'));},MAC_MS);
    child.stdout.on('data',chunk=>{const part=Buffer.from(chunk as Uint8Array);size+=part.length;if(size<=LIMIT)chunks.push(part);});
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('close',code=>{clearTimeout(timer);
      if(code!==0)return reject(new Error(`exit ${code}`));
      const text=Buffer.concat(chunks).toString('utf8');const cut=text.lastIndexOf('\n');
      resolve({status:Number(text.slice(cut+1))||0,body:text.slice(0,cut)});});
    // ssh may exit before reading its input (host down): a broken pipe is that call's failure, never the process's.
    child.stdin.once('error',()=>{});
    child.stdin.end(body??'');
  });
}
function thinkering(path:string,method:'GET'|'POST',body?:string):Promise<Answer>{
  // thnkr.ing answers in its own process: waiting on it is outside time, never owner time.
  return awaitingOutside(()=>process.platform==='darwin'?overSsh(path,method,body):overSocket(path,method,body));
}

let catalogue:{at:number;asking:Set<string>}|null=null;
/** Kinds whose answer is not null: the ones that ask him something. */
async function askingKinds():Promise<Set<string>>{
  if(catalogue&&Date.now()-catalogue.at<CATALOGUE_MS)return catalogue.asking;
  const answer=await thinkering('/micro-ui/catalogue','GET');
  if(answer.status!==200)throw new Error(`catalogue status ${answer.status}`);
  const kinds=(JSON.parse(answer.body) as {kinds?:Record<string,{answer?:unknown}>}).kinds??{};
  const asking=new Set(Object.entries(kinds).filter(([,spec])=>spec?.answer!==null&&spec?.answer!==undefined).map(([name])=>name));
  catalogue={at:Date.now(),asking};
  return asking;
}

/** Judge one question's text. Never throws: thnkr.ing being unreachable is `unchecked`. */
export async function checkMicroUiQuestion(text:string,read:typeof thinkering=thinkering):Promise<MicroUiQuestionCheck>{
  const blocks=microUiBlocks(text);
  if(!blocks.length)return {state:'missing',kinds:[],errors:[]};
  const kinds:string[]=[],errors:string[]=[];
  try{
    const asking=read===thinkering?await askingKinds():null;
    // One question needs one card; a few more are read so a stray example does not hide the real one.
    for(const block of blocks.slice(0,MOST_BLOCKS)){
      // Broken JSON is the commonest mistake; it is judged here, before thnkr.ing's parser would refuse it.
      try{JSON.parse(block);}catch(error){errors.push(`not JSON: ${error instanceof Error?error.message:'unreadable'}`);continue;}
      const answer=await read('/micro-ui/check','POST',block);
      if(answer.status===200){
        const kind=String((JSON.parse(answer.body) as {kind?:unknown}).kind??'');
        kinds.push(kind);
        if(!asking||asking.has(kind))return {state:'asks',kinds,errors};
      }else if(answer.status===422||answer.status===400||answer.status===413){
        const found=(JSON.parse(answer.body) as {errors?:unknown}).errors;
        errors.push(...(Array.isArray(found)?found.map(String):['invalid']));
      }else throw new Error(`check status ${answer.status}`);
    }
  }catch(error){
    return {state:'unchecked',kinds,errors:[error instanceof Error?error.message:String(error)]};
  }
  return {state:kinds.length?'tell-only':'invalid',kinds,errors};
}

/**
 * A broken card never reaches him. Tejas, 2026-12-28 (capture f1f4066a…), after the phone OS
 * agent's question arrived as raw code because it wrote "type" for "kind" and never checked it.
 * Every post, reply and declared outcome carrying a ```ui block is read by thnkr.ing's own check
 * before anything is recorded; a block it rejects refuses the command with its problems, so the
 * agent that wrote it fixes it and sends again. Only a definite verdict refuses: broken JSON, or
 * the check's own 400/413/422. thnkr.ing being unreachable lets the message through, because a
 * check that cannot run must not stop an agent from reaching him (thnkr.ing also draws a broken
 * card as a plain notice rather than code, so the fallback is never raw JSON).
 */
export class BrokenMicroUiError extends Error {
  readonly code='MICRO_UI_INVALID';
  constructor(readonly problems:{block:number;id:string|null;errors:string[]}[]){
    super(`Not sent: ${problems.length===1?'a ```ui block in this message is':'these ```ui blocks are'} not a valid micro UI, so Tejas would not get a working card. `
      +problems.map(problem=>`Block ${problem.block}${problem.id?` (id ${problem.id})`:''}: ${problem.errors.slice(0,5).join('; ')}.`).join(' ')
      +` Fix ${problems.length===1?'it':'them'} and send again; nothing was recorded. Every kind's fields: ${MICRO_UI_CATALOGUE_COMMAND}. `
      +`Check a block before sending: curl -s --unix-socket ${SOCKET} -H 'content-type: application/json' --data @block.json http://x/micro-ui/check`);
  }
}
const MOST_REFUSAL_BLOCKS=6;
export async function refuseBrokenMicroUi(text:unknown,read:typeof thinkering=thinkering):Promise<void>{
  if(typeof text!=='string')return;
  const problems:{block:number;id:string|null;errors:string[]}[]=[];
  for(const [index,block] of microUiBlocks(text).slice(0,MOST_REFUSAL_BLOCKS).entries()){
    let parsed:unknown;
    try{parsed=JSON.parse(block);}
    catch(error){problems.push({block:index+1,id:null,errors:[`not JSON: ${error instanceof Error?error.message:'unreadable'}`]});continue;}
    const id=parsed&&typeof parsed==='object'&&typeof (parsed as {id?:unknown}).id==='string'?(parsed as {id:string}).id:null;
    let answer:Answer;
    // One unreachable answer ends the checking: waiting out every block's timeout would hold the
    // agent's message for the very check that must never block it.
    try{answer=await read('/micro-ui/check','POST',block);}
    catch(error){log('warn','micro_ui_check_unreachable',{reason:error instanceof Error?error.message:String(error)});break;}
    if(answer.status===200)continue;
    if(answer.status===422||answer.status===400||answer.status===413){
      let found:unknown;try{found=(JSON.parse(answer.body) as {errors?:unknown;message?:unknown}).errors??(JSON.parse(answer.body) as {message?:unknown}).message;}catch{found=undefined;}
      const errors=Array.isArray(found)?found.map(String):[typeof found==='string'?found:`thnkr.ing's check refused it (status ${answer.status})`];
      // The Dec 28 card's mistake, named plainly: the check alone says only "unknown kind undefined".
      const record=parsed as {kind?:unknown;type?:unknown}|null;
      if(record&&typeof record==='object'&&record.kind===undefined&&record.type!==undefined)errors.unshift('the kind goes in "kind", not "type"');
      problems.push({block:index+1,id,errors});
    }else{log('warn','micro_ui_check_unreachable',{status:answer.status});break;}
  }
  if(!problems.length)return;
  log('info','micro_ui_refused',{blocks:problems.length,errors:problems.flatMap(problem=>problem.errors).slice(0,6)});
  throw new BrokenMicroUiError(problems);
}

export function microUiQuestionWarning(check:MicroUiQuestionCheck,onlyHeCan?:string):string|null{
  if(check.state==='asks'||check.state==='unchecked')return null;
  const closest=(onlyHeCan&&CLOSEST[onlyHeCan])||DEFAULT_CLOSEST;
  const what=check.state==='missing'?'This question to Tejas has no micro UI: he answers with a tap, never by typing a sentence.'
    :check.state==='invalid'?`This question's micro UI is invalid and will show him as code: ${check.errors.slice(0,3).join('; ')}.`
    :`This question's micro UI (${check.kinds.join(', ')}) only tells; nothing in it asks for his answer.`;
  return `${what} Accepted for now (observation). Put a fenced \`\`\`ui block in the question itself; closest kinds: ${closest.join(', ')}. `
    +`Catalogue with every kind's fields: ${MICRO_UI_CATALOGUE_COMMAND}. Check a block first by POSTing it to http://x/micro-ui/check on the same socket. `
    +`If you could have decided this yourself, do it and send a \`done\` card instead of asking.`;
}

function providerOf(sourceInputId:unknown):string{
  if(typeof sourceInputId!=='string')return 'unknown';
  const input=getAcceptedSessionInput(sourceInputId);
  const session=input?getSessionById(input.session_id):null;
  return session?.provider_id??'unknown';
}

/**
 * Observe the question a `needs_you` outcome or `needs_decision` reply just declared: count it per
 * provider and, when it carries no valid asking card, add the warning to the command's answer.
 * Everything else passes through untouched.
 */
export async function withMicroUiQuestionCheck<T>(result:T,input:any,check:typeof checkMicroUiQuestion=checkMicroUiQuestion):Promise<T>{
  const operation=input?.outcome==='needs_you'?'needs_you'
    :input?.final&&input?.workDisposition==='needs_decision'?'needs_decision':null;
  if(!operation||typeof input?.text!=='string'||!result||typeof result!=='object')return result;
  if((result as {duplicate?:unknown}).duplicate)return result;
  const judged=await check(input.text);
  const onlyHeCan=typeof input.only_he_can==='string'?input.only_he_can:undefined;
  log('info','micro_ui_question',{provider:providerOf(input.source?.input_id),operation,state:judged.state,
    kinds:judged.kinds,only_he_can:onlyHeCan??null,...(judged.state==='unchecked'?{reason:judged.errors[0]}:{})});
  const warning=microUiQuestionWarning(judged,onlyHeCan);
  if(!warning)return result;
  const earlier=(result as {warning?:unknown}).warning;
  return {...result,micro_ui:judged,warning:typeof earlier==='string'?`${earlier}\n${warning}`:warning};
}
