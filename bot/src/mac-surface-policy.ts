import { parseShell } from './history-rewrite-policy';

const CHROME_CONTROL=/claude[-_]in[-_]chrome/i;
const COMPUTER_CONTROL=/cua[_-]?repl|computer[._-]?use|skycomputeruse/i;
export const RENEWAL_CHROME_PROCESS_CHECK='/usr/bin/pgrep -q -x "Google Chrome"';

export function macRenewalChromeProcessCheck(command:string|null,toolName:string):boolean {
  return command===RENEWAL_CHROME_PROCESS_CHECK&&/^(?:bash|exec_command)$/i.test(toolName);
}
export const AUTHORIZED_WEB_APP='com.apple.Safari.WebApp.B2D24369-268D-4CD1-9961-C6BFB0388792';
/**
 * Whether a recorded need names a thnkr.ing page ID besides the bundle's own ID. Computer Use
 * selects by bundle and cannot verify a page, so the page ID is the requester's declared scope,
 * not a capability. On 2026-12-11 a constant pinned to the November 3 recovery page refused
 * every later page Tejas had open, including his live saving repair.
 */
export function namesWebAppPage(why:string):boolean {
  return /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(why.split(AUTHORIZED_WEB_APP).join(' '));
}
export const UPDATE_WORKSPACE_COMMAND='"$CONCIERGE_ROUTER_BOT_DIR/scripts/mac-update-ax.swift" open-workspace';
export const UPDATE_FIRST_TAP_COMMAND='"$CONCIERGE_ROUTER_BOT_DIR/scripts/mac-update-ax.swift" update-now';
export const FOCUS_START_COMMAND='"$CONCIERGE_ROUTER_BOT_DIR/scripts/mac-focus-ax.swift" start';
export const FOCUS_VERIFY_START_COMMAND='"$CONCIERGE_ROUTER_BOT_DIR/scripts/mac-focus-ax.swift" verify-start';
export const FOCUS_END_COMMAND='"$CONCIERGE_ROUTER_BOT_DIR/scripts/mac-focus-ax.swift" end';
const UPDATE_HELPER_PATH='"$CONCIERGE_ROUTER_BOT_DIR/scripts/mac-update-ax.swift"';
const FOCUS_HELPER_PATH='"$CONCIERGE_ROUTER_BOT_DIR/scripts/mac-focus-ax.swift"';
const UPDATE_HELPER_READ_COMMANDS=new Set([
  `shasum -a 256 ${UPDATE_HELPER_PATH}`,
  `stat -f %Sp ${UPDATE_HELPER_PATH}`,
  `swiftc -typecheck ${UPDATE_HELPER_PATH}`,
]);
const PINNED_UPDATE_HELPER_PATH=/^"\/Users\/tejasdc\/Library\/Application Support\/concierge\/helpers\/[0-9a-f]{40}\/bot\/scripts\/mac-update-ax\.swift"$/;
function readOnlyUpdateHelperCommand(command:string):boolean {
  if(UPDATE_HELPER_READ_COMMANDS.has(command))return true;
  const matched=command.match(/^(shasum -a 256|stat -f %Sp|swiftc -typecheck) (.+)$/);
  return matched!==null&&PINNED_UPDATE_HELPER_PATH.test(matched[2]);
}
const FOCUS_HELPER_READ_COMMANDS=new Set([
  `shasum -a 256 ${FOCUS_HELPER_PATH}`,
  `stat -f %Sp ${FOCUS_HELPER_PATH}`,
]);
const PINNED_FOCUS_HELPER_PATH=/^"\/Users\/tejasdc\/Library\/Application Support\/concierge\/helpers\/[0-9a-f]{40}\/bot\/scripts\/mac-focus-ax\.swift"$/;
function readOnlyFocusHelperCommand(command:string):boolean {
  if(FOCUS_HELPER_READ_COMMANDS.has(command))return true;
  const matched=command.match(/^(shasum -a 256|stat -f %Sp) (.+)$/);
  return matched!==null&&PINNED_FOCUS_HELPER_PATH.test(matched[2]);
}
export const AUTHORIZING_HUMAN_INPUT='f66f15dd-e251-4537-a9cd-347d0548434b';
export const CANVAS_AUTHORIZING_HUMAN_INPUT='capture:7bad480ccf4350922acb3ac750cc0ba0b7a990f596acd92b5fe98403f6f0e7a0';
export const RETIREMENT_AUTHORIZING_HUMAN_INPUT='capture:2a296c24ca627e68981feab3c3e56a32b3e43cf317d0eb545ee4cab23801270b';
export const RETIREMENT_UNLOCK_HUMAN_INPUT='1ba89166-c732-481b-b53a-e77e85ba93ba';
export const RETIREMENT_CURRENT_UNLOCK_HUMAN_INPUT='a806ad0a-a0d8-4f72-b603-b245c95de638';
export const UPDATE_BOUNDED_AX_PROGRAM=String.raw`await (async () => {
const app = await cua.getApp("${AUTHORIZED_WEB_APP}", {emit:false});
const state = await app.getAXState({emit:false,disableDiffing:true});
const lines = state.split('\n');
const count = (pattern) => lines.filter((line) => pattern.test(line)).length;
const urls = [...new Set(state.match(/https?:\/\/thnkr\.ing\/[^\s"<>]*/g) ?? [])].slice(0,3).map((url) => url.slice(0,320));
nodeRepl.write(JSON.stringify({length:state.length,lineCount:lines.length,windowCount:count(/standard window thnkr\.ing, ID: WebAppWindow-Thinkering/),urls,updateNowCount:count(/\bUpdate now\b/i),updateAnywayCount:count(/\bUpdate anyway\b/i),unsavedCount:count(/\bunsaved\b/i),stillSavingCount:count(/\bstill being saved\b/i),recordingCount:count(/\brecording\b/i),deepWorkCount:count(/\bDeep work\b/i),offerRevisionCount:count(/0d90186f/i)}));
})()`;
export const RETIREMENT_FILE_MENU_PROGRAM=String.raw`var thnkrRetirementMenuApp = await cua.getApp("${AUTHORIZED_WEB_APP}");
var thnkrRetirementMenuState = await thnkrRetirementMenuApp.getAXState({disableDiffing:true});
var thnkrRetirementWindowLines = thnkrRetirementMenuState.match(/^\d+ standard window thnkr\.ing, ID: WebAppWindow-Thinkering(?:,.*)?$/gm) ?? [];
var thnkrRetirementMenuBarBlocks = [...thnkrRetirementMenuState.matchAll(/^\d+ menu bar\n((?:\t\d+ [^\n]*\n)*)/gm)];
var thnkrRetirementFileMenuMatches = thnkrRetirementMenuBarBlocks.flatMap(([, children]) => [...children.matchAll(/^\t(\d+) File$/gm)]);
if (thnkrRetirementWindowLines.length !== 1 || thnkrRetirementMenuBarBlocks.length !== 1 || thnkrRetirementFileMenuMatches.length !== 1) throw new Error("Exact thnkr.ing File menu not found");
await thnkrRetirementMenuApp.click(Number(thnkrRetirementFileMenuMatches[0][1]));
await thnkrRetirementMenuApp.getAXState({disableDiffing:true});`;
export const RETIREMENT_NEW_WINDOW_PROGRAM=String.raw`var thnkrRetirementNewWindowApp = await cua.getApp("${AUTHORIZED_WEB_APP}");
var thnkrRetirementOpenFileState = await thnkrRetirementNewWindowApp.getAXState({disableDiffing:true});
var thnkrRetirementFileMenuMatches = [...thnkrRetirementOpenFileState.matchAll(/^0 File, Secondary Actions: Cancel, Pick\n\t\d+ menu Secondary Actions: Cancel\n\t\t(\d+) New Window$/gm)];
if (!thnkrRetirementOpenFileState.startsWith('Window: "thnkr.ing", App: Thinkering.\n') || thnkrRetirementFileMenuMatches.length !== 1) throw new Error("Exact thnkr.ing File > New Window item not found");
await thnkrRetirementNewWindowApp.click(Number(thnkrRetirementFileMenuMatches[0][1]));
await thnkrRetirementNewWindowApp.getAXStateAndScreenshot({disableDiffing:true});`;

type RecordedNeed=string|{kind:string;why?:string;humanInputId?:string;effectScope?:string;updateAuthorization?:boolean;focusAuthorization?:boolean};

const MAC_SSH_DESTINATION=/^(?:ssh:\/\/)?(?:[^@/\s]+@)?100\.90\.183\.122(?::\d+)?$/;
const SSH_VALUE_OPTIONS=new Set('B b c D E e F I i J L l m O o P p R S W w'.split(' '));
const SHELL_NAMES=new Set(['bash','zsh','sh','dash','ksh']);
const SHELL_VALUE_OPTIONS=new Set(['-o','+o','-O','+O','--init-file','--rcfile']);
const COMMAND_WRAPPERS=new Set(['command','exec','env','nohup','time','nice','timeout']);
const SIMULATOR_COMMAND= /\b(?:xcrun\s+simctl\s+(?:boot|launch|io|ui|create|install|push|openurl)|safaridriver\b|scripts\/ios-look\.mjs\b)/i;
const XCODE_VALUE_OPTIONS=new Set(['-project','-workspace','-scheme','-target','-configuration','-sdk',
  '-destination','-destination-timeout','-derivedDataPath','-resultBundlePath','-testPlan','-xctestrun',
  '-arch','-xcconfig','-jobs','-parallel-testing-enabled','-parallel-testing-worker-count','-enableCodeCoverage']);

function commandWords(source:string):string[][] {
  return parseShell(source).map(({words})=>{
    const args=words.map(({text})=>text);
    let executable=0;
    for(;executable<args.length;executable++){
      const word=args[executable]!;
      if(/^\w+=/.test(word))continue;
      const name=word.split('/').at(-1)!;
      if(!COMMAND_WRAPPERS.has(name))break;
      if(name==='nice'&&args[executable+1]==='-n')executable+=2;
      if(name==='timeout'&&/^\d/.test(args[executable+1]??''))executable++;
    }
    return args.slice(executable);
  });
}

function macSshCommands(source:string):string[] {
  if(!/\bssh\b/.test(source))return [];
  return commandWords(source).flatMap(([executable,...args])=>{
    if(executable?.split('/').at(-1)!=='ssh')return [];
    let destination:string|undefined;
    let optionsEnded=false;
    let index=0;
    for(;index<args.length;index++){
      const option=args[index]!;
      if(!optionsEnded&&option==='--'){optionsEnded=true;continue;}
      if(optionsEnded||!option.startsWith('-')){
        if(destination!==undefined)break;
        destination=option;
        continue;
      }
      // Options may be clustered. A value-taking letter uses the rest of the
      // word, or consumes the next word when it is the last letter. OpenSSH
      // accepts client options up to the first remote command word.
      const valueOption=[...option.slice(1)].findIndex(letter=>SSH_VALUE_OPTIONS.has(letter));
      const flags=option.slice(1,valueOption<0?undefined:valueOption+1);
      if(/[GN]/.test(flags))return [];
      if(valueOption>=0&&valueOption===option.length-2)index++;
    }
    return MAC_SSH_DESTINATION.test(destination??'')?[args.slice(index).join(' ').trim()]:[];
  });
}

function readsShellProgramFromStdin(source:string):boolean {
  return !source||commandWords(source).some(([executable,...args])=>{
    if(!SHELL_NAMES.has(executable?.split('/').at(-1)??''))return false;
    let operand=0;
    for(;operand<args.length;operand++){
      const option=args[operand]!;
      if(option==='--'){operand++;break;}
      if(!/^[+-].+/.test(option))break;
      if(SHELL_VALUE_OPTIONS.has(option)){operand++;continue;}
      if(/^-[^-]*c/.test(option))return false;
      if(/^-[^-]*s/.test(option))return true;
    }
    return operand>=args.length||['-','/dev/stdin','/dev/fd/0'].includes(args[operand]!);
  });
}

function xcodeTestNeeds(source:string):Array<'ios-native'|'mac-app'> {
  if(!/\bxcodebuild\b/.test(source))return [];
  return commandWords(source).flatMap(([executable,...args])=>{
    if(executable?.split('/').at(-1)!=='xcodebuild')return [];
    const destinations:string[]=[];
    let sdk='';
    let runsTests=false;
    for(let i=0;i<args.length;i++){
      const arg=args[i]!;
      if(arg==='test'||arg==='test-without-building')runsTests=true;
      if(XCODE_VALUE_OPTIONS.has(arg)){
        if(arg==='-destination')destinations.push(args[i+1]??'');
        if(arg==='-sdk')sdk=args[i+1]??'';
        i++;
      }
    }
    if(!runsTests)return [];
    const macOnly=destinations.length
      ? destinations.every(value=>/(?:^|,)\s*platform=macOS(?:,|$)/i.test(value))
      : /^macosx(?:\d+(?:\.\d+)*)?$/i.test(sdk)
        || /\/MacOSX(?:\d+(?:\.\d+)*)?\.sdk\/?$/i.test(sdk);
    return [macOnly?'mac-app':'ios-native'];
  });
}

function authorizedFocusNeed(need:RecordedNeed,toolName:string):need is Exclude<RecordedNeed,string> {
  return typeof need!=='string'&&need.kind==='mac-app'&&need.focusAuthorization===true
    &&need.effectScope==='work'&&typeof need.why==='string'
    &&need.why.includes(AUTHORIZED_WEB_APP)
    &&need.why.includes('bounded Focus Start/End acceptance')
    &&COMPUTER_CONTROL.test(toolName);
}

function focusGrantActive(need:RecordedNeed):boolean {
  return typeof need!=='string'&&need.kind==='mac-app'&&need.focusAuthorization===true
    &&need.effectScope==='work'&&typeof need.why==='string'
    &&need.why.includes(AUTHORIZED_WEB_APP)
    &&need.why.includes('bounded Focus Start/End acceptance');
}

function authorizedNativeFocusCommand(need:RecordedNeed,command:string):boolean {
  if(!focusGrantActive(need))return false;
  // Merging stderr into the output changes nothing the helper does; agents add it by habit.
  const exact=command.trim().replace(/\s+2>&1$/,'');
  return exact===FOCUS_START_COMMAND||exact===FOCUS_VERIFY_START_COMMAND||exact===FOCUS_END_COMMAND;
}

/**
 * Say which half failed. On 2026-11-12 a Mac session holding a valid Focus grant added
 * " 2>&1" to Start and listed the helper inside compound commands; one message for both
 * a missing grant and an inexact command left it reporting the grant as missing.
 */
function focusHelperRefusal(need:RecordedNeed):string {
  return focusGrantActive(need)
    ?`The Focus grant is active for this run, but only the fixed helper commands may name the helper. Run exactly one of these as the whole command (a trailing 2>&1 is allowed): ${FOCUS_START_COMMAND} | ${FOCUS_VERIFY_START_COMMAND} | ${FOCUS_END_COMMAND}. Any other command mentioning the helper file is refused; read its source with the Read tool and keep the file name out of reply text (use --text-file).`
    :'This run holds no Focus grant: the request it is working on must be a live work delivery from the server that carries custody of the Focus request and names the exact thnkr.ing bundle and "bounded Focus Start/End acceptance". The fixed Start, verify-start and End commands are refused without it.';
}

function authorizedUpdateNeed(need:RecordedNeed,toolName:string):need is Exclude<RecordedNeed,string> {
  return typeof need!=='string'&&need.kind==='mac-app'&&need.updateAuthorization===true
    &&need.effectScope==='work'&&typeof need.why==='string'
    &&need.why.includes(AUTHORIZED_WEB_APP)
    &&COMPUTER_CONTROL.test(toolName);
}

function authorizedNativeUpdateCommand(need:RecordedNeed,command:string):boolean {
  if(typeof need==='string'||need.kind!=='mac-app'||need.updateAuthorization!==true
      ||need.effectScope!=='work'||typeof need.why!=='string'
      ||!need.why.includes(AUTHORIZED_WEB_APP))return false;
  if(command===UPDATE_WORKSPACE_COMMAND)return need.why.includes('Open Workspace')||need.why.includes('Workspace menu');
  if(command===UPDATE_FIRST_TAP_COMMAND)return need.why.includes('Update now');
  return false;
}

function retirementHumanInput(id:string|undefined):boolean {
  return id===RETIREMENT_AUTHORIZING_HUMAN_INPUT
    ||id===RETIREMENT_UNLOCK_HUMAN_INPUT
    ||id===RETIREMENT_CURRENT_UNLOCK_HUMAN_INPUT;
}

function authorizedWebAppNeed(need:RecordedNeed,toolName:string):need is Exclude<RecordedNeed,string> {
  return typeof need!=='string'&&need.kind==='mac-app'
    &&typeof need.humanInputId==='string'&&need.humanInputId.length>0
    &&!retirementHumanInput(need.humanInputId)&&need.effectScope==='work'
    &&typeof need.why==='string'&&need.why.includes(AUTHORIZED_WEB_APP)&&namesWebAppPage(need.why)
    &&COMPUTER_CONTROL.test(toolName);
}

function authorizedRetirementInspectionNeed(need:RecordedNeed,toolName:string):need is Exclude<RecordedNeed,string> {
  return typeof need!=='string'&&need.kind==='mac-app'
    &&retirementHumanInput(need.humanInputId)&&need.effectScope==='work'
    &&typeof need.why==='string'&&need.why.includes(AUTHORIZED_WEB_APP)
    &&need.why.includes('exact53 retirement')&&COMPUTER_CONTROL.test(toolName);
}

function authorizedCurrentWebAppNeed(need:RecordedNeed,toolName:string):boolean {
  return authorizedWebAppNeed(need,toolName)||authorizedRetirementInspectionNeed(need,toolName)
    ||authorizedUpdateNeed(need,toolName)||authorizedFocusNeed(need,toolName);
}

function authorizedRetirementFileMenuOpen(need:RecordedNeed,toolName:string,code:string):boolean {
  return authorizedRetirementInspectionNeed(need,toolName)&&need.why.includes('File menu')
    &&code===RETIREMENT_FILE_MENU_PROGRAM;
}

function authorizedRetirementNewWindowOpen(need:RecordedNeed,toolName:string,code:string):boolean {
  return authorizedRetirementInspectionNeed(need,toolName)&&need.why.includes('New Window')
    &&code===RETIREMENT_NEW_WINDOW_PROGRAM;
}

function restrictedWebAppTask(need:RecordedNeed,toolName:string,toolInput:unknown):need is Exclude<RecordedNeed,string> {
  return typeof need!=='string'&&macComputerUseCall(toolName,toolInput)
    &&((typeof need.why==='string'&&need.why.includes(AUTHORIZED_WEB_APP))
      ||need.humanInputId===AUTHORIZING_HUMAN_INPUT
      ||need.humanInputId===CANVAS_AUTHORIZING_HUMAN_INPUT
      ||retirementHumanInput(need.humanInputId)||need.updateAuthorization===true
      ||need.focusAuthorization===true);
}

function exactWebAppSelector():string {
  const quoted=AUTHORIZED_WEB_APP.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return `cua\\.getApp\\(\\s*(['"])${quoted}\\1\\s*\\)`;
}

function authorizedWebAppInspection(need:RecordedNeed,toolName:string,code:string):boolean {
  if(!authorizedCurrentWebAppNeed(need,toolName))return false;
  return new RegExp(`^\\s*(?:(?:let|const|var)\\s+[A-Za-z_$][\\w$]*\\s*=\\s*)?await\\s+${exactWebAppSelector()}\\s*;?\\s*$`).test(code);
}

function authorizedWebAppRead(need:RecordedNeed,toolName:string,code:string):boolean {
  if(!authorizedWebAppNeed(need,toolName)||need.humanInputId!==AUTHORIZING_HUMAN_INPUT)return false;
  return /^\s*await\s+app\.(?:getAXState|getAXStateAndScreenshot|getScreenshot)\(\s*\)\s*;?\s*$/.test(code);
}

function authorizedScopedRead(need:RecordedNeed,toolName:string,code:string):boolean {
  if(!authorizedCurrentWebAppNeed(need,toolName))return false;
  const handle=authorizedRetirementInspectionNeed(need,toolName)?'thnkrRetirementInspectionApp'
    :authorizedUpdateNeed(need,toolName)?'thnkrUpdateInspectionApp'
    :authorizedFocusNeed(need,toolName)?'thnkrFocusInspectionApp':'thnkrCanvasInspectionApp';
  return new RegExp(`^\\s*var\\s+${handle}\\s*=\\s*await\\s+${exactWebAppSelector()}\\s*;\\s*await\\s+${handle}\\.(?:getAXState|getAXStateAndScreenshot|getScreenshot)\\(\\s*\\)\\s*;?\\s*$`).test(code);
}

function authorizedUpdateBoundedRead(need:RecordedNeed,toolName:string,code:string):boolean {
  return authorizedUpdateNeed(need,toolName)&&code===UPDATE_BOUNDED_AX_PROGRAM;
}

function authorizedWebAppInspectorOpen(need:RecordedNeed,toolName:string,code:string):boolean {
  if(!authorizedWebAppNeed(need,toolName)||need.humanInputId!==AUTHORIZING_HUMAN_INPUT||!/\bWeb Inspector\b/i.test(need.why))return false;
  return new RegExp(`^\\s*var\\s+thnkrInspectorApp\\s*=\\s*await\\s+${exactWebAppSelector()}\\s*;\\s*await\\s+thnkrInspectorApp\\.pressKey\\(\\s*(['"])alt\\+super\\+i\\2\\s*\\)\\s*;?\\s*$`).test(code);
}

function namedToolCall(name:RegExp,code:string):boolean {
  return new RegExp(`\\btools\\.[\\w$]*(?:${name.source})[\\w$]*\\s*\\(`,'i').test(code);
}

export function macComputerUseCall(toolName:string,toolInput:unknown):boolean {
  const details=toolInput&&typeof toolInput==='object'?toolInput as Record<string,unknown>:{};
  const code=typeof details.code==='string'?details.code:'';
  return COMPUTER_CONTROL.test(toolName)||namedToolCall(COMPUTER_CONTROL,code);
}

function sessionReplyShape(command:string):'safe'|'unsafe'|null {
  const commands=parseShell(command);
  if(commands.length===0)return null;
  const words=commands[0]!.words.map(word=>word.text);
  const router=process.env.CONCIERGE_ROUTER_ACTIONS;
  if(!(words[0]==='$CONCIERGE_ROUTER_ACTIONS'||Boolean(router&&words[0]===router))
    ||words[1]!=='sessions'||words[2]!=='reply'||words.length<4)return null;
  // The shared shell parser is broader than the syntax this exception needs.
  // Refuse executable expansions and quoting forms it cannot prove inert.
  if(commands[0]!.substitutions.length>0||/[`\r\n]|\$\(|[<>]\(|\$['"]/.test(command))return 'unsafe';
  if(commands.length!==1||commands[0]!.bodies.length>0)return null;
  return 'safe';
}

function exactCommandLiteral(quote:string,body:string):boolean {
  if(/\\(?!['"\\])/.test(body))return false;
  if(quote!=='"')return true;
  try { JSON.parse('"'+body+'"'); return true; } catch { return false; }
}

/** Refuse common agent tool paths that would take over Tejas's Mac desktop. */
export function macSurfaceRefusal(input:{command:string|null;toolName:string;toolInput:unknown;need:RecordedNeed;platform:string}):string|null {
  const {command,toolName,toolInput,need,platform}=input;
  const raw=command??'';
  const tool=toolName.toLowerCase();
  if(platform==='darwin'&&/playwright|agent.browser|browser_run_code|browser_navigate|chrome[_-]?devtools/i.test(tool))
    return 'Direct agent browser control on Tejas’s Mac is refused. Use the server, or the isolated Mac browser after a recorded server failure.';
  const details=toolInput&&typeof toolInput==='object'?toolInput as Record<string,unknown>:{};
  const code=typeof details.code==='string'?details.code:'';
  const kind=typeof need==='string'?need:need.kind;
  if(platform==='darwin'&&macRenewalChromeProcessCheck(command,toolName))
    return typeof need!=='string'&&need.kind==='provider-renewal'?null
      :'The Chrome process check requires a current provider renewal recorded by Concierge on this Mac.';
  if(platform==='darwin'&&macComputerUseCall(toolName,toolInput)
      &&restrictedWebAppTask(need,toolName,toolInput)
      &&!authorizedWebAppInspection(need,toolName,code)&&!authorizedWebAppRead(need,toolName,code)
      &&!authorizedScopedRead(need,toolName,code)
      &&!authorizedUpdateBoundedRead(need,toolName,code)
      &&!authorizedWebAppInspectorOpen(need,toolName,code)
      &&!authorizedRetirementFileMenuOpen(need,toolName,code)
      &&!authorizedRetirementNewWindowOpen(need,toolName,code)
      ) {
    if(!authorizedCurrentWebAppNeed(need,toolName))return !COMPUTER_CONTROL.test(toolName)
      ? 'This Safari web app needs an active Mac-app request naming its exact bundle and page IDs, followed by a direct Computer Use getApp call for that bundle. Reissue the request with Tejas’s authorization; do not ask him to copy the app’s contents.'
      : retirementHumanInput(need.humanInputId)
      ? 'This current-window retirement inspection needs an active Mac-app work request naming the exact thnkr.ing bundle and exact53 retirement, followed by a direct Computer Use getApp call for that bundle.'
      : need.humanInputId===AUTHORIZING_HUMAN_INPUT||need.humanInputId===CANVAS_AUTHORIZING_HUMAN_INPUT
      ? 'This human work authorization covers only passive inspection of the exact thnkr.ing web app. Select its bundle again in the same Computer Use program as each read; Inspector, input, other apps and whole-screen calls remain refused.'
      : 'This Safari web app needs an active Mac-app request naming its exact bundle and page IDs, followed by a direct Computer Use getApp call for that bundle. Reissue the request with Tejas’s authorization; do not ask him to copy the app’s contents.';
    return authorizedUpdateNeed(need,toolName)
      ? 'This work request covers passive inspection of the exact thnkr.ing app. Update now remains refused because Computer Use cannot prove the current page and ready release or bind the click to a stable control; other clicks and reloads remain refused.'
      : authorizedFocusNeed(need,toolName)
      ? 'This Focus test grants passive exact-app reads and the fixed source-bound native Start and End commands only. Computer Use clicks, navigation, reload and other apps remain refused.'
      : authorizedRetirementInspectionNeed(need,toolName)
      ? 'This human work authorization covers exact thnkr.ing app reads, guarded File-menu inspection, and guarded New Window selection when the recorded need names it. Other apps, page input, reload and whole-screen calls remain refused.'
      : typeof need!=='string'&&need.humanInputId!==AUTHORIZING_HUMAN_INPUT
      ? 'This human work authorization covers only passive inspection of the exact thnkr.ing web app. Select its bundle again in the same Computer Use program as each read; Inspector, input, other apps and whole-screen calls remain refused.'
      : 'This authorization covers the exact thnkr.ing web app: passive inspection, or opening Web Inspector with the exact-bundle shortcut when that action is named in the recorded Mac-app need. Other app, browser, page input and whole-screen actions remain refused.';
  }
  if(platform==='darwin'&&(CHROME_CONTROL.test(tool)||namedToolCall(CHROME_CONTROL,code)))
    return 'Claude in Chrome controls Tejas’s personal Chrome. Run the website on the server, or use the isolated Mac browser after a recorded server failure.';
  if(platform==='darwin'&&macComputerUseCall(toolName,toolInput)&&kind!=='provider-renewal'
      &&/\b(?:Google Chrome|Chrome|Safari|Thinkering)\b/i.test(code)
      &&!authorizedWebAppInspection(need,toolName,code)&&!authorizedScopedRead(need,toolName,code)
      &&!authorizedUpdateBoundedRead(need,toolName,code)
      &&!authorizedWebAppInspectorOpen(need,toolName,code)&&!authorizedRetirementFileMenuOpen(need,toolName,code)
      &&!authorizedRetirementNewWindowOpen(need,toolName,code))
    return code.includes('com.apple.Safari.WebApp.')
      ? 'This Safari web app needs an active Mac-app request naming its exact bundle and page IDs, followed by a direct Computer Use getApp call for that bundle. Reissue the request with Tejas’s authorization; do not ask him to copy the app’s contents.'
      : 'Computer Use cannot target Tejas’s personal browser. Run the website on the server, or use the isolated Mac browser after a recorded server failure.';
  if(platform==='darwin'&&macComputerUseCall(toolName,toolInput)
      &&!['ios-native','mac-app','mac-screen','human-mac','provider-renewal'].includes(kind))
    return 'Mac Computer Use needs an accepted Mac app, screen, native iOS, or explicit Mac need on this request.';
  if(/^(?:read|grep|glob|notebookread)$/i.test(toolName))return null;
  if(/^(?:rg|grep|sed|cat|ls|head|tail|find|ps|stat|git\s+diff)\b/i.test(raw.trim())
      && !/[;&|`\n]|\$\(/.test(raw))return null;
  if(code&&/\btools\.[\w$]*(?:browser|playwright|chrome[_-]?devtools)[\w$]*\s*\(/i.test(code))
    return 'Direct agent browser control on Tejas’s Mac is refused. Use the server, or the isolated Mac browser after a recorded server failure.';
  const nestedCommands=code.match(/tools\.exec_command\s*\(/g)??[];
  if(code&&!nestedCommands.length)return null;
  const literalCommands=[...code.matchAll(/tools\.exec_command\s*\(\s*\{\s*cmd\s*:\s*(['"`])((?:\\.|(?!\1)[\s\S])*)\1/g)];
  if(platform==='darwin'&&nestedCommands.length&&(literalCommands.length!==nestedCommands.length
      ||literalCommands.some(match=>match[1]==='`'&&match[2]?.includes('${'))))
    return 'Dynamic shell commands on Tejas’s Mac need a direct tool call so the foreground and browser guard can inspect the exact action.';
  const source=code?literalCommands.map(match=>match[2]).join('\n'):raw;
  if(platform==='darwin'&&source.includes('mac-update-ax.swift'))
    return readOnlyUpdateHelperCommand(source)||authorizedNativeUpdateCommand(need,source)?null
      :'The current Thinkering update helper requires the exact attested work request and its fixed single-action command.';
  if(platform==='darwin'&&source.includes('mac-focus-ax.swift'))
    return readOnlyFocusHelperCommand(source)||authorizedNativeFocusCommand(need,source)?null:focusHelperRefusal(need);
  if(/^(?:rg|grep|sed|cat|ls|head|tail|find|ps|stat|git\s+diff)\b/i.test(source.trim())
      && !/[;&|`\n]|\$\(/.test(source))return null;
  // A reply's quoted diagnostic is data for Concierge. Only the single parsed
  // router command receives this exception; chained or substituted actions still
  // go through the Mac browser and desktop checks below.
  if(platform==='darwin') {
    if(literalCommands.some(match=>!exactCommandLiteral(match[1]!,match[2]!)))
      return 'Escaped Mac shell commands are refused when the guard cannot read their exact text. Use a direct command or literal reply text.';
    const replySource=code?literalCommands.map(match=>match[1]==='"'
      ?JSON.parse('"'+match[2]+'"') as string:match[2]!.replace(/\\(['"\\])/g,'$1')).join('\n'):source;
    const reply=sessionReplyShape(replySource);
    if(reply==='safe')return null;
    if(reply==='unsafe')return 'Shell expansions in a Concierge reply are refused on Tejas’s Mac. Send the diagnostic as literal text.';
  }
  const macCommands=macSshCommands(source);
  const remote=macCommands.length>0;
  if(platform!=='darwin'&&!remote)return null;
  if(remote&&/\bagent-browser\s+(?!skills\b)(?:--[^\s]+\s+)*(?:open|click|fill|type|connect|tab|eval|snapshot|screenshot)\b|\bplaywright\s+(?:open|codegen|test)\b/i.test(source))
    return 'Browser control through SSH to Tejas’s Mac is refused. Send a recorded browser-fallback request to the Mac owner.';
  const action='(?:^|[;&|]\\s*|\\n\\s*)(?:sudo\\s+|env\\s+[^;|\\n]*?\\s+)?';
  const browserCli=new RegExp(action+'(?:(?:(?:npx|bunx)\\s+)?(?:[^\\s;|]+/)?agent-browser\\b(?!\\s+skills\\b)|(?:(?:npx|bunx)\\s+)?playwright\\s+(?:open|codegen|test)\\b|(?:[^\\s;|]+/)?chrome(?:-canary)?\\b)','i');
  const chrome=/\b(?:Google Chrome\.app|Google Chrome|connectOverCDP|--remote-debugging-(?:port|pipe))\b/i;
  const focus=new RegExp(action+'(?:/usr/bin/)?open\\s+(?!-g(?:\\s|$))[^\\n;|]+','i');
  const simulatorUi=new RegExp(action+'(?:/usr/bin/)?open\\s+[^\\n;|]*\\bSimulator(?:\\.app)?\\b','i');
  const appControl=/\b(?:osascript|cliclick|pyautogui|cua_repl|computer\.use|skycomputeruse)\b/i;
  if(/computer|desktop|screen/i.test(tool)&&!/(?:screenshot|read)/i.test(tool)&&!COMPUTER_CONTROL.test(tool))
    return 'Mac desktop control is refused because it can take focus. Use a background Mac capability for a specific Mac-only need.';
  if(browserCli.test(source)||chrome.test(source)||simulatorUi.test(source))
    return 'Direct browser and foreground Chrome or Simulator use on Tejas’s Mac is refused. Run ordinary checks on the server; a recorded server failure can use the isolated Mac browser without desktop focus.';
  if(focus.test(source)||appControl.test(source)&&/\bactivate\b|\b(?:Chrome|Safari|Simulator)\b/i.test(source))
    return 'A Mac agent cannot take the foreground app or control Tejas’s browser. Use a background Mac action for the exact Mac-only task.';
  if(new RegExp(action+'(?:/usr/bin/)?open\\s+-g\\b','i').test(source)&&!kind)
    return 'A background Mac app launch needs an accepted Mac-only reason on this exact request.';
  if(macCommands.some(readsShellProgramFromStdin))
    return 'Sending a shell program through SSH to Tejas’s Mac is refused. For native iOS tests, send a Mac request recording the specific reason the tests need the Mac.';
  if(macCommands.some(command=>SIMULATOR_COMMAND.test(command)||xcodeTestNeeds(command).length))
    return 'Simulator and Xcode tests over SSH require a work request to the Mac owner recording why the tests need the Mac. Run the tests from that Mac session.';
  const testNeeds=xcodeTestNeeds(source);
  if((SIMULATOR_COMMAND.test(source)||testNeeds.includes('ios-native'))&&(typeof need==='string'||kind!=='ios-native'))
    return 'Simulator and iOS Safari automation require an accepted Mac-only iOS need on this exact request. Ordinary phone-size checks run on the server.';
  if(testNeeds.includes('mac-app')&&(typeof need==='string'||kind!=='mac-app'))
    return 'Xcode tests targeting macOS require an accepted Mac app need on this exact request.';
  return null;
}
