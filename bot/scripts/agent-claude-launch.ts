/** Account binding for fresh Claude CLI work launched from a Concierge agent shell. */
import {accessSync,closeSync,constants,existsSync,openSync,readdirSync,readFileSync,readSync,realpathSync,readlinkSync,watch} from 'node:fs';
import {dirname,delimiter,isAbsolute,join,resolve,sep} from 'node:path';
import {homedir} from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {requestApiResponse} from './router-request-client';
import {LAUNCH_REFUSED_EXIT,LAUNCH_REFUSED_MARKER} from '../src/claude-launch-refusal';
import {agentLedgerImageCommand} from '../src/agent-ledger-image-boundary';
import {API_CREDITS_ACCOUNT,apiCreditsConfigDir,apiCreditsEnvironment} from '../src/claude-api-route';
import {applyClaudeHomeSignIn,claudeHomeHasFileSignIn,claudeHomeRecordedAccount,claudeStatusAccount,usableClaudeToken} from '../src/claude-token-login';
import {restoreArchivedClaudeTranscript} from '../src/claude-archive-resume';
import {acquireClaudeTranscriptLock,usesServerClaudeTranscriptArchive,type ClaudeTranscriptLock} from '../src/claude-transcript-lock';

// When the owner places a launch on a runner, it names the account, not a path: the path is the
// runner's own (runner-provider-accounts.ts). Passed through unresolved, Claude found no sign-in at
// "runner-account:<email>" and every new Claude start on the server failed the identity check
// (2026-11-11, Inbox takeover concierge:9326). Resolve it the way the runner does: the one local
// account folder whose recorded account and saved sign-in match.
const RUNNER_ACCOUNT_PREFIX='runner-account:';
function runnerClaudeHome(account:string):string{
  const root=join(process.env.HOME??'','.claude-accounts');
  let names:string[]=[];
  try{names=readdirSync(root).filter(name=>!name.startsWith('.'));}catch{}
  const matches=names.map(name=>join(root,name))
    .filter(home=>claudeHomeRecordedAccount(home)===account&&claudeHomeHasFileSignIn(home));
  if(matches.length!==1)throw new Error(`This runner has ${matches.length?'more than one':'no'} signed-in Claude folder for ${account}.`);
  return matches[0]!;
}

// Every refusal before Claude starts is marked (claude-launch-refusal.ts says why).
let claudeStarted=false;
const refuse=(error:unknown)=>{
  if(claudeStarted){console.error(error instanceof Error?error.message:String(error));process.exit(1);}
  console.error(`${LAUNCH_REFUSED_MARKER} ${(error instanceof Error?error.message:String(error)).replace(/\s+/g,' ')}`);
  process.exit(LAUNCH_REFUSED_EXIT);
};
process.on('uncaughtException',refuse);
process.on('unhandledRejection',refuse);
const args=process.argv.slice(2);
const wrapper=realpathSync(join(import.meta.dir,'claude'));
if(process.env.CONCIERGE_CLAUDE_LAUNCH_PARENT_PID===String(process.ppid)){
  throw new Error('A Concierge Claude launcher tried to start another Concierge Claude launcher.');
}
function candidates():string[] {
  const specified=process.env.CONCIERGE_CLAUDE_CODE_EXECUTABLE;
  if(specified){
    if(!isAbsolute(specified))throw new Error('The configured Claude Code executable path must be absolute.');
    return [specified];
  }
  return (process.env.PATH??'').split(delimiter).filter(Boolean).map(directory=>join(directory,'claude'));
}
function discoverClaude(paths:string[]):string|null {
  for(const candidate of paths){
    try {
      const resolved=realpathSync(candidate);
      // Agent shells can retain an earlier installed release in PATH. Every
      // release has its own wrapper path, and none is the Claude executable.
      if(resolved===wrapper||resolved.endsWith(`${sep}bot${sep}scripts${sep}claude`))continue;
      accessSync(candidate,constants.X_OK);
      return candidate;
    }catch{}
  }
  return null;
}
function nearestExistingDirectory(path:string):string {
  let directory=dirname(path);
  while(!existsSync(directory))directory=dirname(directory);
  return directory;
}
async function actualClaude():Promise<string> {
  const paths=candidates();
  const found=discoverClaude(paths);
  if(found)return found;
  console.error('Claude Code executable is unavailable; waiting for installation to finish.');
  // npm can remove the global command while replacing its package. Watch the
  // command and any broken symlink target so a launch during that window resumes.
  const started=Date.now();
  const deadline=started+120_000;
  while(Date.now()<deadline){
    const directories=new Set(paths.map(nearestExistingDirectory));
    for(const candidate of paths){
      try {
        const target=readlinkSync(candidate);
        directories.add(nearestExistingDirectory(resolve(dirname(candidate),target)));
      }catch{}
    }
    const changed=await new Promise<boolean>(resolveChange=>{
      const watchers:ReturnType<typeof watch>[]=[];
      let timer:ReturnType<typeof setTimeout>;
      let settled=false;
      const finish=(value:boolean)=>{
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        for(const watcher of watchers)watcher.close();
        resolveChange(value);
      };
      timer=setTimeout(()=>finish(false),Math.max(0,deadline-Date.now()));
      for(const directory of directories){
        try {
          const watcher=watch(directory,()=>finish(true));
          watcher.on('error',()=>finish(true));
          watchers.push(watcher);
        }catch{}
      }
      // Close the scan-to-watch race: installation may have completed while
      // the watchers were being registered.
      if(discoverClaude(paths))finish(true);
    });
    const installed=discoverClaude(paths);
    if(installed){
      console.error(`Claude Code executable became available after ${Date.now()-started} ms: ${installed}`);
      return installed;
    }
    if(!changed)break;
  }
  throw new Error(`The installed Claude Code executable was not found after waiting for installation. Checked: ${paths.join(', ')||'(empty PATH)'}`);
}
const executable=await actualClaude();
const firstCommandArg=args.find(arg=>arg!=='--dangerously-skip-permissions');
const exactResume=(()=>{
  const values:string[]=[];
  for(let i=0;i<args.length;i++){
    const arg=args[i]!;
    if(arg==='--resume'||arg==='-r')values.push(args[++i]??'');
    else if(arg.startsWith('--resume='))values.push(arg.slice('--resume='.length));
    else if(arg.startsWith('-r')&&arg.length>2)values.push(arg.slice(2));
  }
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if(values.length>1&&values.some(value=>uuid.test(value))&&process.env.CONCIERGE_CLAUDE_ACCOUNT_PIN!=='1'
    &&!args.some(arg=>arg==='--agent-id'||arg.startsWith('--agent-id=')))throw new Error('Claude exact resume has multiple resume arguments; original binding is ambiguous.');
  if(values.length!==1||!uuid.test(values[0]!))return null;
  return values[0]!;
})();
// Host retirement uses the same server-shared advisory locks. Exact UUID resumes
// take their shard; legacy selectors and interactive invocations share one fence.
// Managed fresh --print turns have no prior transcript to protect.
let transcriptLock:ClaudeTranscriptLock|null=null;
if(await usesServerClaudeTranscriptArchive(join(homedir(),'.claude'))){
  const legacySessionSelector=args.some(arg=>arg==='--continue'||arg==='-c'||arg==='--fork-session'
    ||arg==='--resume'||arg==='-r'||arg.startsWith('--resume=')||arg.startsWith('-r'));
  const managedFreshPrint=!exactResume&&!legacySessionSelector&&args.includes('--print');
  if(exactResume)transcriptLock=await acquireClaudeTranscriptLock(exactResume);
  else if(!managedFreshPrint)transcriptLock=await acquireClaudeTranscriptLock(null,{unscoped:true});
}
const managedApiCreditsLaunch=process.env.CONCIERGE_CLAUDE_ROUTE===API_CREDITS_ACCOUNT&&!process.env.CONCIERGE_CLAUDE_LAUNCH_PARENT_PID;
const passthrough=['auth','config','doctor','update','mcp','plugin','agents','setup-token'].includes(firstCommandArg??'')
  || args.some(arg=>['--version','-v','--help','-h'].includes(arg))
  || (!exactResume&&args.some(arg=>arg==='--resume'||arg==='-r'||arg.startsWith('--resume=')||arg.startsWith('-r')||arg==='--continue'||arg==='-c'||arg==='--fork-session'))
  || args.some(arg=>arg==='--agent-id'||arg.startsWith('--agent-id='))
  || process.env.CONCIERGE_CLAUDE_ACCOUNT_PIN==='1'
  || managedApiCreditsLaunch;
const model=(()=>{for(let i=0;i<args.length;i++){
  if(args[i]==='--model')return args[i+1]??null;
  if(args[i]?.startsWith('--model='))return args[i]!.slice('--model='.length);
}return null;})();
const environment={...process.env};
// Scope the guard to our immediate child. Claude Code may later launch its own
// nested agent command, which must remain allowed under a different parent.
environment.CONCIERGE_CLAUDE_LAUNCH_PARENT_PID=String(process.pid);
// A turn on the API-credit route (claude-api-route.ts) reaches this launcher twice over: once as the
// managed turn itself, whose execution host (here or on a runner) starts `claude` with the route's
// environment, and again for every fresh `claude` an agent starts from that turn's shell, which
// inherits it. Only the managed launch has no launcher above it: this launcher marks its own Claude
// with CONCIERGE_CLAUDE_LAUNCH_PARENT_PID and every shell under that Claude inherits the mark. The
// managed launch runs on the key from this machine's own file; a shell launch drops the key and stays
// on the subscription accounts, and only an exact resume of an API-credit conversation takes it again.
// (2026-11-25: the first live check dropped the key at the managed launch too and ran on a
// subscription account, because runner turns reach `claude` through this launcher.)
if(managedApiCreditsLaunch)Object.assign(environment,apiCreditsEnvironment());
else if(environment.CONCIERGE_CLAUDE_ROUTE===API_CREDITS_ACCOUNT){
  delete environment.ANTHROPIC_API_KEY;delete environment.CLAUDE_CODE_ENTRYPOINT;delete environment.CONCIERGE_CLAUDE_ROUTE;
  if(environment.CLAUDE_CONFIG_DIR===apiCreditsConfigDir())delete environment.CLAUDE_CONFIG_DIR;
}
// A long-lived sign-in in this environment belongs to the turn that started this shell, for its own
// account. It is never inherited: the home chosen below supplies its own (or none). An explicitly
// pinned route keeps whatever its caller set.
const pinned=process.env.CONCIERGE_CLAUDE_ACCOUNT_PIN==='1';
if(!pinned)delete environment.CLAUDE_CODE_OAUTH_TOKEN;
if(!passthrough){
  for(const name of ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY']){
    if(environment[name])throw new Error(`Claude account selection refused a competing ${name} credential or provider setting. Explicitly pin an intentional route.`);
  }
  let useConciergeChoice=!exactResume;
  let bindingResolved=false;
  if(exactResume){
    const root=process.env.HOME??'';
    const defaultHome=join(root,'.claude');
    let names:string[]=[];
    try{names=readdirSync(join(root,'.claude-accounts')).filter(name=>!name.startsWith('.'));}catch{}
    // I3 (2026-11-19): per-account folders iterate FIRST, live root last. The resolver's
    // invariant says per-account folder wins when both resolve to the same account; before
    // this fix the launcher's search started at defaultHome and would match it first, so
    // the launcher's binding resolution disagreed with `canTakeWork`'s home selection.
    const homes=[...names.map(name=>join(root,'.claude-accounts',name)),defaultHome];
    // F3-deep (2026-11-19): check the dispatcher-signed binding BEFORE reading the JSONL
    // `session-owner` header. If Concierge recorded a binding for this session UUID, the
    // header is informational and the binding wins. See bot/src/claude-session-binding.ts
    // and docs/plans/2026-11-19-provider-account-rebuild-architecture.md §4.
    //
    // I2 (2026-11-19): endpoint failure (owner restart, path typo, 503) emits
    // `claude_resume_binding_endpoint_unavailable` to stderr so the silent-regression
    // path is visible. Fallback to JSONL header is retained for availability but
    // observability for the regression is now explicit.
    // C3 (2026-11-20): three outcomes from this block:
    //   1. Endpoint named a binding and we matched a home → bindingResolved=true, use it.
    //   2. Endpoint named a binding but NO home matches → REFUSE. Silently falling
    //      through to the JSONL header is the exact F3 regression: the dispatcher
    //      chose one account, the header names another, and launcher silently
    //      follows the header. Refusing surfaces the configuration problem instead.
    //   3. Endpoint returned no binding (legacy session, predates the binding system)
    //      OR endpoint itself failed (network, 503) → LOG + fall through to JSONL header.
    //      Legacy sessions still work; endpoint outages stay available but visible.
    let bindingEndpointSaidYes = false;
    let bindingNamedAccount: string | null = null;
    const perHomeDiagnostics: string[] = [];
    try {
      const bindingResponse=await requestApiResponse(`/sessions/v1/auth/claude-resume-binding?sessionUUID=${encodeURIComponent(exactResume)}`);
      const binding=(bindingResponse as any)?.binding;
      if(binding?.accountLabel===API_CREDITS_ACCOUNT){
        // An API-credit conversation resumes on the key in its own folder, never on a sign-in.
        Object.assign(environment,apiCreditsEnvironment());
        useConciergeChoice=false;
        bindingResolved=true;
      }
      else if(binding?.accountLabel){
        bindingEndpointSaidYes = true;
        bindingNamedAccount = binding.accountLabel;
        for(const home of homes){
          try{
            // A home on its long-lived sign-in is named by what was recorded when that was issued.
            let email:string;
            if(usableClaudeToken(home))email=claudeHomeRecordedAccount(home)??'';
            else{
              const configFile=home===defaultHome?join(root,'.claude.json'):join(home,'.claude.json');
              const config=JSON.parse(readFileSync(configFile,'utf8'))?.oauthAccount;
              email=typeof config?.emailAddress==='string'?config.emailAddress:'';
              const label=join(home,'.account-email');
              if(email&&existsSync(label)&&readFileSync(label,'utf8').trim()!==email){
                perHomeDiagnostics.push(`${home}: .account-email disagrees with config`);
                continue;
              }
            }
            if(email!==binding.accountLabel){
              perHomeDiagnostics.push(`${home}: config email missing or does not match`);
              continue;
            }
            const env={...environment};
            if(process.platform==='darwin'&&home===defaultHome)delete env.CLAUDE_CONFIG_DIR;
            else env.CLAUDE_CONFIG_DIR=home;
            applyClaudeHomeSignIn(env,home);
            const status=spawnSync(executable,['auth','status'],{env,encoding:'utf8',timeout:15_000});
            if(status.status!==0||claudeStatusAccount(JSON.parse(status.stdout??'{}'),home)!==email){
              perHomeDiagnostics.push(`${home}: auth status did not confirm login as ${email}`);
              continue;
            }
            if(process.platform==='darwin'&&home===defaultHome)delete environment.CLAUDE_CONFIG_DIR;
            else environment.CLAUDE_CONFIG_DIR=home;
            // Dispatcher's binding wins. Skip header validation entirely.
            useConciergeChoice=false;
            bindingResolved=true;
            break;
          }catch(perHomeError){
            perHomeDiagnostics.push(`${home}: ${perHomeError instanceof Error?perHomeError.message:String(perHomeError)}`);
          }
        }
      }
    } catch (error) {
      // Endpoint itself failed (network, 503, path typo). Log + fall through — legacy
      // sessions without a binding record still need the JSONL header path. The log
      // makes an endpoint outage visible. bindingEndpointSaidYes stays false so the
      // refusal branch below does NOT fire; we fall through.
      process.stderr.write(JSON.stringify({
        level:'warn',event:'claude_resume_binding_endpoint_unavailable',
        session_uuid:exactResume,
        error_name:error instanceof Error?error.name:'unknown',
        error_message:error instanceof Error?error.message:String(error),
      })+"\n");
    }
    // If the dispatcher named a binding but no local home matches it, fall through to
    // Concierge's current account choice instead of refusing. The Anthropic CLI itself
    // resumes any transcript under whatever account is signed in (verified 2026-12-02 by
    // running the same session UUID under two accounts); the historical refusal here
    // treated our wrapper's account binding as if it were a product rule. A broken sign-in
    // for the originally-chosen account becomes a migration to another working account,
    // not a two-hour hold.
    if (bindingEndpointSaidYes && !bindingResolved) {
      process.stderr.write(JSON.stringify({
        level:'warn',event:'claude_resume_binding_falling_through_to_current_choice',
        session_uuid:exactResume, bound_account:bindingNamedAccount,
        per_home:perHomeDiagnostics,
      })+"\n");
      useConciergeChoice = true;
    }
    if(!bindingResolved){
    const paths=new Set<string>();
    for(const home of homes){
      let projects:string[]=[];
      try{projects=readdirSync(join(home,'projects'));}catch{}
      for(const project of projects){
        try{paths.add(realpathSync(join(home,'projects',project,`${exactResume}.jsonl`)));}catch{}
      }
    }
    if(!paths.size) {
      await restoreArchivedClaudeTranscript(defaultHome, exactResume, process.cwd());
      let projects:string[]=[];
      try { projects=readdirSync(join(defaultHome,'projects')); }
      catch(error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error; }
      for (const project of projects) {
        try { paths.add(realpathSync(join(defaultHome,'projects',project,`${exactResume}.jsonl`))); } catch {}
      }
    }
    if(paths.size!==1)throw new Error(`Claude exact resume ${exactResume}: original transcript is ${paths.size?'ambiguous':'unavailable'}.`);
    // The first row is Claude's original owner header; later rows can name later logins.
    // Its small fixed ceiling prevents a damaged or huge transcript from becoming a full scan.
    const header=Buffer.alloc(64*1024);
    let used=0, newline=-1;
    const fd=openSync([...paths][0]!,'r');
    try{
      while(used<header.length&&newline<0){
        const count=readSync(fd,header,used,header.length-used,null);
        if(!count)break;
        newline=header.indexOf(10,used); used+=count;
        if(newline>=used)newline=-1;
      }
    }finally{closeSync(fd);}
    if(newline<0)throw new Error(`Claude exact resume ${exactResume}: original transcript header is missing, incomplete or too large.`);
    let binding:{accountUuid:string;organizationUuid:string}|null=null;
    try{
      const row=JSON.parse(header.subarray(0,newline).toString('utf8'));
      // Claude Code wrote no owner header before mid-November 2026; such a transcript is shared by
      // every account home, so Concierge's verified account choice below resumes it (2026-11-16:
      // refusing it parked 29 turns in 9 sessions).
      if(row?.type!=='session-owner')throw new Error('legacy');
      if(row.sessionId!==exactResume||typeof row.accountUuid!=='string'||!row.accountUuid||typeof row.organizationUuid!=='string'||!row.organizationUuid)throw new Error('invalid header');
      binding={accountUuid:row.accountUuid,organizationUuid:row.organizationUuid};
    }catch(error){
      if(!(error instanceof Error&&error.message==='legacy'))throw new Error(`Claude exact resume ${exactResume}: original transcript header binding is missing or malformed.`);
    }
    if(binding){
    const matches:string[]=[];
    const headerPerHomeDiagnostics:string[]=[];
    for(const home of homes){
      try{
        const config=JSON.parse(readFileSync(home===defaultHome?join(root,'.claude.json'):join(home,'.claude.json'),'utf8'))?.oauthAccount;
        if(config?.accountUuid!==binding.accountUuid||config?.organizationUuid!==binding.organizationUuid||typeof config.emailAddress!=='string'){
          headerPerHomeDiagnostics.push(`${home}: config does not match header binding`);
          continue;
        }
        const label=join(home,'.account-email');
        if(existsSync(label)&&readFileSync(label,'utf8').trim()!==config.emailAddress){
          headerPerHomeDiagnostics.push(`${home}: .account-email disagrees with config`);
          continue;
        }
        // A selected home must expose this exact transcript, not merely the same account.
        if(![...paths].some(path=>{try{return readdirSync(join(home,'projects')).some(project=>{try{return realpathSync(join(home,'projects',project,`${exactResume}.jsonl`))===path;}catch{return false;}});}catch{return false;}})){
          headerPerHomeDiagnostics.push(`${home}: does not expose this transcript`);
          continue;
        }
        const env={...environment};
        if(process.platform==='darwin'&&home===defaultHome)delete env.CLAUDE_CONFIG_DIR;
        else env.CLAUDE_CONFIG_DIR=home;
        applyClaudeHomeSignIn(env,home);
        const status=spawnSync(executable,['auth','status'],{env,encoding:'utf8',timeout:15_000});
        const identity=JSON.parse(status.stdout??'{}');
        if(status.status===0&&identity.loggedIn===true&&['claude.ai','oauth_token'].includes(identity.authMethod)&&identity.apiProvider==='firstParty'
          &&claudeStatusAccount(identity,home)===config.emailAddress&&typeof identity.configDirectory==='string'&&realpathSync(identity.configDirectory)===realpathSync(home)){
          matches.push(home);
        }else{
          headerPerHomeDiagnostics.push(`${home}: auth status did not confirm login (status=${status.status}, loggedIn=${identity.loggedIn}, method=${identity.authMethod})`);
        }
      }catch(perHomeError){
        headerPerHomeDiagnostics.push(`${home}: ${perHomeError instanceof Error?perHomeError.message:String(perHomeError)}`);
      }
    }
    if(matches.length===1){
      if(process.platform==='darwin'&&matches[0]===defaultHome)delete environment.CLAUDE_CONFIG_DIR;
      else environment.CLAUDE_CONFIG_DIR=matches[0];
    }else{
      // The JSONL header's original account has no (or ambiguous) working home on this
      // runner. The Anthropic CLI itself will resume the transcript under whatever
      // account is signed in; the historical refusal here was our launcher being
      // stricter than the product. Fall through to Concierge's current account choice.
      process.stderr.write(JSON.stringify({level:'warn',event:'claude_resume_header_falling_through_to_current_choice',
        session_uuid:exactResume,header_account:binding.accountUuid,header_org:binding.organizationUuid,
        match_count:matches.length,per_home:headerPerHomeDiagnostics})+"\n");
      useConciergeChoice=true;
    }
    }else useConciergeChoice=true;
    } // end !bindingResolved
  }
  if(useConciergeChoice){
  const response=await requestApiResponse(`/sessions/v1/auth/claude-launch-choice${model?`?model=${encodeURIComponent(model)}`:''}`);
  if(!response.ok){
    const refusal=response.result?.error;
    const reason=typeof refusal?.message==='string'?refusal.message
      :typeof response.result?.detail==='string'?response.result.detail
      :'Concierge could not select a Claude account.';
    throw new Error(reason);
  }
  const choice=response.result?.choice as {account?:unknown;home?:unknown}|null;
  if(choice&&typeof choice.account!=='string')throw new Error('Concierge returned an invalid Claude account choice.');
  if(choice?.home!==null&&choice?.home!==undefined&&typeof choice.home!=='string')throw new Error('Concierge returned an invalid Claude account home.');
  const home=choice?.home?.startsWith(RUNNER_ACCOUNT_PREFIX)?runnerClaudeHome(choice.home.slice(RUNNER_ACCOUNT_PREFIX.length)):choice?.home;
  if(home)environment.CLAUDE_CONFIG_DIR=home;
  else delete environment.CLAUDE_CONFIG_DIR;
  if(choice?.account){
    // The directory is only a proposed route. Claude itself confirms the effective login.
    const chosenHome=home??join(process.env.HOME??'', '.claude');
    applyClaudeHomeSignIn(environment,chosenHome);
    const status=spawnSync(executable,['auth','status'],{env:environment,encoding:'utf8',timeout:15_000});
    let identity: {loggedIn?:boolean;authMethod?:string;apiProvider?:string;email?:string;configDirectory?:string};
    try{identity=JSON.parse(status.stdout??'');}catch{throw new Error('Claude could not confirm the selected account.');}
    if(status.status!==0||!identity.loggedIn||!['claude.ai','oauth_token'].includes(identity.authMethod??'')||identity.apiProvider!=='firstParty'
      ||claudeStatusAccount(identity,chosenHome)!==choice.account||!identity.configDirectory
      ||realpathSync(identity.configDirectory)!==realpathSync(chosenHome)){
      throw new Error('Claude authenticated with a different account than Concierge selected.');
    }
  }
  }
}
// The final home decides the sign-in. Signing a home in or out must not run under its token.
const signingIn=firstCommandArg==='setup-token'||firstCommandArg==='auth'&&args.some(arg=>arg==='login'||arg==='logout');
if(!pinned&&!signingIn&&environment.CONCIERGE_CLAUDE_ROUTE!==API_CREDITS_ACCOUNT)
  applyClaudeHomeSignIn(environment,environment.CLAUDE_CONFIG_DIR);
if(exactResume) await restoreArchivedClaudeTranscript(environment.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), exactResume, process.cwd());
claudeStarted=true;
const [agentExecutable,...agentArgs]=agentLedgerImageCommand([executable,...args]);
const child=spawn(agentExecutable!,agentArgs,{env:environment,stdio:'inherit'});
for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>child.kill(signal));
let childSettled=false;
const finishChild=async(code:number|null,signal:NodeJS.Signals|null)=>{
  if(childSettled)return;
  childSettled=true;
  process.exitCode=signal?128+(signal==='SIGINT'?2:15):(code??1);
  try{await transcriptLock?.release();}
  catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}
};
child.on('error',error=>{console.error(error.message);void finishChild(1,null);});
child.on('exit',(code,signal)=>{void finishChild(code,signal);});
