/** Current-install pre-effect check. Running agents keep their pinned semantic hooks,
 * while the machine wrapper reads this release's raw-live-copy policy on every command. */
import {toolCommand} from '../src/history-rewrite-policy';
import {liveStoreCopyRefusal} from '../src/live-store-copy-policy';
import {wholeMachineCrawlRefusal} from '../src/whole-machine-crawl-policy';
import {liveCredentialRefusal} from '../src/live-credential-policy';
import {thinkeringRetentionCommandRefusal} from '../src/thinkering-retention-command-policy';
import {homedir} from 'node:os';
import {realpathSync} from 'node:fs';
import {resolve} from 'node:path';

function canonical(path:string){try{return realpathSync(path);}catch{return resolve(path);}}
function inheritedLiveState(){
  const live=canonical(resolve(homedir(),'.local/state/concierge'));
  return [process.env.CONCIERGE_STATE_DIR,process.env.CONCIERGE_STATE_DB]
    .some(path=>typeof path==='string'&&path.length>0&&(canonical(path)===live||canonical(path).startsWith(live+'/')));
}
function privateEntrance(command:string){
  const path=process.env.CONCIERGE_PRIVATE_CODE_PATH;
  const bun=process.env.CONCIERGE_PRIVATE_CODE_BUN;
  if(!path||!bun||shellControl(command))return false;
  const escape=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp(`^\\s*['"]?${escape(bun)}['"]?\\s+run\\s+['"]?${escape(path)}['"]?\\s+--\\s+\\S.*$`).test(command);
}
function shellControl(command:string){
  let quote:''|'single'|'double'='';
  for(let i=0;i<command.length;i++){
    const char=command[i];
    if(char==='\n'||char==='\r')return true;
    if(quote==='single'){if(char==="'")quote='';continue;}
    if(char==='\\'){i++;continue;}
    if(quote==='double'){
      if(char==='"')quote='';
      else if(char==='`'||char==='$')return true;
      continue;
    }
    if(char==="'"){quote='single';continue;}
    if(char==='"'){quote='double';continue;}
    if(/[;&|<>`$()]/.test(char))return true;
  }
  return quote!=='';
}
function routerCommand(command:string){
  if(/[;&|<>`$\n\r]/.test(command))return false;
  return /^\s*(?:(?:\/[^\s]+\/)?(?:bash|zsh|sh)\s+)?(?:[^\s]*\/)?router-actions\.sh(?:\s+.*)?$/.test(command);
}
function codeLaunch(command:string){
  // Package runners in the bot checkout can import ledger modules before a fixture
  // replaces inherited state. General Python and Node commands are used for ordinary
  // parsing and have no implicit Concierge module import; explicit live-store copies
  // are checked separately by liveStoreCopyRefusal above.
  if(routerCommand(command))return false;
  const prefix='(?:[A-Za-z_]\\w*=\\S+\\s+|timeout\\s+\\d+\\s+|env\\s+|command\\s+)*';
  const entrance='(?:^|[;&|]\\s*|\\(\\s*)'+prefix;
  return new RegExp(entrance+'(?:[^\\s;&|]*\\/)?(?:bun\\s+run|npm\\s+run|npx|tsx|ts-node)\\s+\\S','i').test(command);
}

let hook: any;
try { hook=JSON.parse((await Bun.stdin.text())||'{}'); } catch { process.exit(0); }
const input=hook.tool_input??{};
const command=toolCommand(input);
const cwd=[input.workdir,hook.cwd].find(dir=>typeof dir==='string'&&dir)||process.cwd();
// A recursive search over the whole machine stalled every service for minutes on 2026-11-05;
// it is checked here because this file is read from the current release on every command.
let crawl:string|null=null;
try{crawl=wholeMachineCrawlRefusal(command,String(hook.tool_name??''),input,cwd);}catch{crawl=null;}
// The sealed private entrance runs its code behind hidden live mounts, so only its typed
// command is text-checked; its scripts' contents are not (they name live paths as test data).
const sealed=!!command&&privateEntrance(command);
const unsealedLaunch=!!command&&inheritedLiveState()&&codeLaunch(command)&&!sealed;
// An unsealed launch is refused regardless of its source. Inspect its typed command first
// so an explicit raw copy still receives the copy refusal; do not report fixture test data
// inside a mutable worktree as an operation the command would perform.
// A live provider sign-in moved by an agent's test really signed the server out on 2026-12-02;
// it is checked here too so agents already running on an older release are refused at once.
let credential:string|null=null;
try{credential=liveCredentialRefusal(command,String(hook.tool_name??''),input,cwd);}catch{credential=null;}
const reason=credential??liveStoreCopyRefusal(command,cwd,undefined,{inspectScripts:!sealed&&!unsealedLaunch})??crawl
  ??(command?thinkeringRetentionCommandRefusal(command,cwd):null);
if(reason)process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:reason}})+'\n');
else if(unsealedLaunch){
  const privatePath=process.env.CONCIERGE_PRIVATE_CODE_PATH;
  const bun=process.env.CONCIERGE_PRIVATE_CODE_BUN;
  const instruction=privatePath&&bun?`Run the check through: ${bun} run ${privatePath} -- <command> [args...]`:'Reinstall the Concierge machine hooks to get the private check command.';
  process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:`Refused: this code launch inherits the live Concierge ledger setting and could open it before creating scratch state. ${instruction}`}})+'\n');
}
