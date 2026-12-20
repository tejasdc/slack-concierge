/**
 * The needs_you / needs_decision micro UI observation (docs/architecture/MICRO-UI-QUESTIONS.md):
 * blocks are found only in ```ui fences, a valid asking card passes quietly, a tell-only, invalid
 * or missing card warns with the closest kinds, thnkr.ing being unreachable never warns, and an
 * ordinary informational reply is never judged.
 */
import {checkMicroUiQuestion,microUiBlocks,microUiQuestionWarning,withMicroUiQuestionCheck} from '../src/micro-ui-questions';

function assert(condition:unknown,message:string):asserts condition{if(!condition)throw new Error(message);}

const choice='{"kind":"choice","id":"class","options":[{"id":"keep","label":"Keep"},{"id":"cancel","label":"Cancel"}]}';
const question=`Your 7 PM class clashes with the flight.\n\n\`\`\`ui\n${choice}\n\`\`\`\n`;
assert(JSON.stringify(microUiBlocks(question))===JSON.stringify([choice]),'one ui block is found');
assert(microUiBlocks('```json\n{"kind":"choice"}\n```').length===0,'other fences are not micro UIs');
assert(microUiBlocks('Should I cancel the class?').length===0,'prose is never turned into a card');

const reader=(answers:Record<string,{status:number;body:string}>)=>async(_path:string,_method:'GET'|'POST',body?:string)=>{
  const kind=JSON.parse(body??'{}').kind as string;
  return answers[kind]??{status:422,body:JSON.stringify({errors:[`unknown kind "${kind}"`]})};
};
const ok=(kind:string)=>({status:200,body:JSON.stringify({ok:true,kind,id:'x'})});

const asks=await checkMicroUiQuestion(question,reader({choice:ok('choice')}));
assert(asks.state==='asks'&&microUiQuestionWarning(asks,'ambiguous')===null,'a valid choice card passes quietly');

const missing=await checkMicroUiQuestion('Should I cancel the class?',reader({}));
const missingWarning=microUiQuestionWarning(missing,'sign-in');
assert(missing.state==='missing'&&missingWarning?.includes('reconnect')&&missingWarning.includes('/micro-ui/catalogue'),'a prose question warns with the sign-in kinds and the catalogue');

const invalid=await checkMicroUiQuestion('```ui\n{"kind":"nope","id":"x"}\n```',reader({}));
assert(invalid.state==='invalid'&&microUiQuestionWarning(invalid,'secret')?.includes('unknown kind'),'an invalid card names its problem');

const broken=await checkMicroUiQuestion('```ui\n{kind: choice\n```',async()=>{throw new Error('must not be called');});
assert(broken.state==='invalid'&&broken.errors[0]?.startsWith('not JSON'),'broken JSON is invalid, not unchecked');

const down=await checkMicroUiQuestion(question,async()=>{throw new Error('connect ENOENT');});
assert(down.state==='unchecked'&&microUiQuestionWarning(down)===null,'thnkr.ing unreachable never blames the agent');

// The wrapper judges only questions: an informational reply and a done outcome pass untouched.
let judged=0;
const counting=async(text:string)=>{judged++;return checkMicroUiQuestion(text,reader({}));};
const plain={applied:true};
assert(await withMicroUiQuestionCheck(plain,{final:true,workDisposition:'completed',text:'Done.'},counting)===plain,'completed reply untouched');
assert(await withMicroUiQuestionCheck(plain,{final:false,text:'Progress.'},counting)===plain,'partial reply untouched');
assert(await withMicroUiQuestionCheck(plain,{outcome:'response',text:'Read this.'},counting)===plain,'response outcome untouched');
assert(judged===0,'no informational message is judged');
const warned=await withMicroUiQuestionCheck({applied:true,warning:'link'},{outcome:'needs_you',only_he_can:'approval',text:'May I pay?'},counting) as {warning:string;applied:boolean};
assert(warned.applied&&warned.warning.startsWith('link\n')&&warned.warning.includes('confirm'),'a needs_you prose question is accepted with the approval kinds appended to earlier warnings');
const decision=await withMicroUiQuestionCheck({applied:true},{final:true,workDisposition:'needs_decision',text:question},async text=>checkMicroUiQuestion(text,reader({choice:ok('choice')})));
assert(!('warning' in decision),'a needs_decision reply with a valid card has no warning');
console.log('micro UI question fixture: ok');
