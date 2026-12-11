/**
 * A Claude account on its one-year sign-in (claude-token-login.ts), exercised through the real
 * runner calls, the agent shell's `claude` launcher, the runner's reading and dispatch, in a
 * throwaway HOME with its own state folder. Claude and the usage endpoint are stand-ins; nothing of
 * the machine's own accounts, ledger or network is touched.
 */
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

const scripts=import.meta.dir;
const OLD='sk-ant-oat01-OLD-token-for-this-check-only';
const NEW=`sk-ant-oat01-NEW-token-issued-by-the-stand-in-${'x'.repeat(60)}`;

if(!process.env.CLAUDE_TOKEN_CHECK_ROOT){
  const root=mkdtempSync(join(tmpdir(),'claude-token-check-'));
  const state=join(root,'state');mkdirSync(state,{recursive:true});
  const child=Bun.spawn([process.execPath,'run',join(scripts,'claude-token-login-check.ts')],{stdout:'inherit',stderr:'inherit',env:{
    PATH:process.env.PATH??'/usr/bin:/bin',HOME:root,CLAUDE_TOKEN_CHECK_ROOT:root,
    CONCIERGE_STATE_DIR:state,CONCIERGE_STATE_DB:join(state,'state.db'),CONCIERGE_CAPTURE_STATE_DIR:join(state,'capture'),
    CONCIERGE_RUNNER_STATE:join(root,'runner'),CONCIERGE_TURN_RUNNER:'ax41',
    CONCIERGE_CLAUDE_CODE_EXECUTABLE:join(root,'claude'),CONCIERGE_CSWAP:join(root,'no-cswap'),CONCIERGE_CODEXBAR:join(root,'no-codexbar')}});
  const code=await child.exited;
  rmSync(root,{recursive:true,force:true});
  process.exit(code);
}

const root=process.env.CLAUDE_TOKEN_CHECK_ROOT;
const accounts=join(root,'.claude-accounts');
mkdirSync(join(root,'.claude'),{recursive:true});
writeFileSync(join(root,'.claude','settings.json'),'{}');
mkdirSync(join(root,'.claude','projects','p'),{recursive:true});
const launched=join(root,'launched.jsonl');

// The stand-in answers `auth status` as Claude 2.1.330 does, and `setup-token` as a terminal program.
const fake=join(root,'claude');
writeFileSync(fake,`#!${process.execPath}
import {appendFileSync,existsSync,readFileSync} from 'node:fs';
const home=process.env.CLAUDE_CONFIG_DIR,token=process.env.CLAUDE_CODE_OAUTH_TOKEN??null,args=process.argv.slice(2);
if(args[0]==='auth'&&args[1]==='status'){
  if(token)console.log(JSON.stringify({loggedIn:true,authMethod:'oauth_token',apiProvider:'firstParty',configDirectory:home}));
  else if(existsSync(home+'/.credentials.json'))console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',email:readFileSync(home+'/.account-email','utf8').trim(),configDirectory:home}));
  else{
    if(existsSync(home+'/.hold-auth')){
      await Bun.write(home+'/.auth-observed','');
      while(!existsSync(home+'/.return-auth'))await Bun.sleep(5);
    }
    console.log(JSON.stringify({loggedIn:false,authMethod:'none',apiProvider:'firstParty',configDirectory:home}));process.exit(1);
  }
}else if(args[0]==='setup-token'){
  if(!process.stdin.isTTY){process.exit(0);}
  process.stdin.setRawMode(true);
  process.stdout.write('\\x1b]8;id=a1;https://claude.ai/oauth/authorize?code=true&state=abc\\x07https://claude.ai/oauth/auth...\\x1b]8;;\\x07\\r\\n\\x1b[2CPaste\\x1b[1Ccode\\x1b[1Chere\\x1b[1Cif\\x1b[1Cprompted\\r\\n');
  let typed='';
  process.stdin.on('data',chunk=>{typed+=chunk.toString();if(!typed.includes('\\r'))return;
    if(typed.startsWith('good-code'))process.stdout.write('\\r\\nYour\\x1b[1Ctoken:\\r\\n\\r\\n\\x1b[33m${NEW}\\x1b[39m\\r\\n\\r\\nStore\\x1b[1Cthis\\x1b[1Ctoken\\x1b[1Csecurely.\\r\\n');
    else if(typed.startsWith('cut-code')){process.stdout.write('\\r\\n${NEW.slice(0,100)}');process.exit(1);}
    else process.stdout.write('\\r\\nOAuth\\x1b[1Cerror:\\x1b[1Cnot accepted. Press Enter to retry\\r\\n');
  });
  setInterval(()=>{},1000);
}else appendFileSync(${JSON.stringify(launched)},JSON.stringify({home,token,key:process.env.ANTHROPIC_API_KEY??null,args})+'\\n');
`);
chmodSync(fake,0o755);

// No request leaves this process: the usage and profile endpoints refuse, as for an inference-only token.
const realFetch=globalThis.fetch;
globalThis.fetch=(async(input:any,init?:any)=>String(input?.url??input).startsWith('https://api.anthropic.com/')
  ?new Response('{}',{status:403}):realFetch(input,init)) as typeof fetch;

function home(slug:string,email:string,parts:{credentials?:boolean;token?:string}){
  const path=join(accounts,slug);mkdirSync(path,{recursive:true});
  writeFileSync(join(path,'.account-email'),email);
  if(parts.credentials)writeFileSync(join(path,'.credentials.json'),JSON.stringify({claudeAiOauth:{refreshToken:`refresh-${slug}`,refreshTokenExpiresAt:Date.now()-1}}));
  if(parts.token)writeFileSync(join(path,'.oauth-token.json'),JSON.stringify({token:parts.token,account:email,
    issuedAt:new Date(Date.now()-340*86_400_000).toISOString(),expiresAt:new Date(Date.now()+25*86_400_000).toISOString()}),{mode:0o600});
  return path;
}
const only=home('only','only@example.test',{token:OLD});
const both=home('both','both@example.test',{credentials:true});
const passed=(what:string)=>console.log(`ok  ${what}`);

const resolver=await import('../src/account-home-resolver');
const {serveRunnerAccountCall,runnerClaudeAccountEmail}=await import('../src/runner-provider-accounts');
const {runnerTurnEnvironment}=await import('../src/runner-turn-environment');

assert.equal(resolver.resolveAccountHome('claude-code','only@example.test').kind,'resolved');
assert.deepEqual(await serveRunnerAccountCall('accounts.validate',{provider:'claude-code',account:'only@example.test'}),{available:true,resolution:'unique'});
passed('(a) a home with only a long-lived sign-in resolves and validates as unique');

writeFileSync(join(root,'.claude','projects','p','11111111-1111-4111-8111-111111111111.jsonl'),'{}\n');
const {prepareRunnerClaudeAccountHome}=await import('../src/runner-provider-accounts');
prepareRunnerClaudeAccountHome(only);
assert.equal((await serveRunnerAccountCall('accounts.transcript',{provider:'claude-code',account:'only@example.test',nativeId:'11111111-1111-4111-8111-111111111111'}) as any).resolution,'unique');
assert.ok(!existsSync(join(both,'.oauth-token.json')),'the token file is never linked into another home');
passed('an existing conversation is found in that same home through its shared history');

const manifest={environment:{CONCIERGE_PROVIDER_ID:'claude-code',CONCIERGE_PROVIDER_ACCOUNT:'only@example.test',ANTHROPIC_API_KEY:'sk-ant-api-x'},inheritEnvironment:true};
const machine={botDir:resolve(scripts,'..'),stateDir:join(root,'runner'),bunPath:process.execPath,runnerName:'ax41',basePath:'/usr/bin:/bin'} as any;
const environment=runnerTurnEnvironment(manifest,machine,'http://127.0.0.1:1');
assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN,OLD);assert.equal(environment.CLAUDE_CONFIG_DIR,only);
assert.equal(environment.ANTHROPIC_API_KEY,undefined);assert.ok(!JSON.stringify(manifest).includes(OLD));
passed('(b) the runner turn environment sets the token and the home, drops the API key, and the job carries no token');

assert.equal(await runnerClaudeAccountEmail(environment.CLAUDE_CONFIG_DIR!,root,environment),'only@example.test');
passed('(c) the identity check accepts a token sign-in as the home\'s recorded account');
if(existsSync('/usr/bin/claude')){
  const child=Bun.spawn(['/usr/bin/claude','auth','status','--json'],{env:environment,cwd:root,stdout:'pipe',stderr:'ignore'});
  const status=JSON.parse(await new Response(child.stdout).text());
  assert.equal(status.loggedIn,true);assert.equal(status.authMethod,'oauth_token');assert.equal(status.email,undefined);
  passed('(d) the installed Claude Code reports oauth_token and no email under that environment');
}else console.log('--  (d) no installed Claude Code here');

let choice='both@example.test';
const server=Bun.serve({port:0,fetch(request){
  const path=new URL(request.url).pathname;
  if(path.endsWith('claude-resume-binding'))return Response.json({binding:{accountLabel:'only@example.test'}});
  return Response.json({choice:{account:choice,home:`runner-account:${choice}`}});
}});
async function nested(args:string[]){
  rmSync(launched,{force:true});
  const child=Bun.spawn([process.execPath,'run',join(scripts,'agent-claude-launch.ts'),...args],{stdout:'pipe',stderr:'pipe',cwd:root,env:{
    ...process.env as Record<string,string>,CLAUDE_CODE_OAUTH_TOKEN:'sk-ant-oat01-the-PARENT-turns-token',CLAUDE_CONFIG_DIR:only,
    CONCIERGE_OWNER_URL:`http://127.0.0.1:${server.port}`,CONCIERGE_AGENT_TOKEN:'check',CONCIERGE_CLAUDE_LAUNCH_PARENT_PID:'1'}});
  const [error,code]=await Promise.all([new Response(child.stderr).text(),child.exited]);
  assert.equal(code,0,error);
  return JSON.parse(readFileSync(launched,'utf8').trim());
}
let run=await nested(['-p','hello']);
assert.equal(run.home,both);assert.equal(run.token,null);
passed('(e) a nested claude from a token turn drops the parent token and runs on the chosen home\'s own sign-in');
choice='only@example.test';run=await nested(['-p','hello']);
assert.equal(run.home,only);assert.equal(run.token,OLD);
choice='both@example.test';
run=await nested(['-p','--resume','11111111-1111-4111-8111-111111111111','hello']);
assert.equal(run.home,only);assert.equal(run.token,OLD);
passed('a nested claude choosing or resuming on the token home gets that home\'s own token');
server.stop(true);

const {readRunnerProviderAccountReadings}=await import('../src/runner-provider-account-readings');
const reading=(await readRunnerProviderAccountReadings())['claude-code'];
const mine=reading.accounts.find(account=>account.label==='only@example.test')!;
assert.equal(mine.signedOut,undefined);assert.deepEqual(mine.windows,[]);assert.ok(mine.longLivedSignIn);
assert.equal(mine.problem,'Usage unknown; running on its long-lived sign-in');
passed('the reading lists the token home, usage unknown, not signed out');

const {db}=await import('../src/state');
const {canTakeWork}=await import('../src/account-authority');
const dispatch=await import('../src/provider-account-dispatch');
const {noticeExpiringClaudeSignIns,signInWorkerText}=await import('../src/signin-renewal');
const {accountUsageTable}=await import('../src/provider-account-usage') as any;
const table=typeof accountUsageTable==='function'?accountUsageTable('claude-code'):'provider_account_usage';
db.query(`INSERT OR REPLACE INTO ${table}(provider,observed_at,usage_json) VALUES('claude-code',?,?)`).run(reading.observedAt,
  JSON.stringify({observedAt:reading.observedAt,problem:null,sourceRunner:'ax41',accounts:[mine]}));
assert.equal(canTakeWork('claude-code',{provider:'claude-code',label:'only@example.test'},'claude-opus-5-5').reason,'long-lived-unread');
const chosen=dispatch.chooseClaudeDispatch(null,0,undefined,'claude-opus-5-5',null,'ax41');
assert.equal(chosen?.account,'only@example.test');assert.equal(chosen?.home,'runner-account:only@example.test');
passed('dispatch chooses the account whose usage is unknown');

noticeExpiringClaudeSignIns([mine]);noticeExpiringClaudeSignIns([mine]);
assert.equal((db.query("SELECT count(*) AS n FROM repair_notices WHERE kind='claude_signin_expiring'").get() as {n:number}).n,1);
passed('one repair notice per account and expiry, 30 days ahead');
assert.ok(signInWorkerText('claude-code','both@example.test').includes('accounts long-lived-signin --account both@example.test'));
assert.ok(!signInWorkerText('claude-code','only@example.test').includes('long-lived-signin'));
assert.ok(!signInWorkerText('claude-code','both@example.test',true).includes('long-lived-signin'));
passed('renewal asks for a one-year sign-in only for a server account without a usable one');

const {claudeSetupTokenScreen}=await import('../src/claude-setup-token');
const screen=claudeSetupTokenScreen;
assert.equal(screen.result(`\r\n${NEW}`,false),null);
assert.equal(screen.result(`\r\n${NEW}\r\n`,false),null);
assert.equal(screen.result(`\r\n${NEW.slice(0,40)}\r\n`,true),null);
assert.equal(screen.result(`\r\n${NEW}\r\n`,true)?.status,'completed');
assert.equal(screen.result(`\r\n\x1b[33m${NEW}\x1b[39m\r\r\n\r\r\nStore\x1b[1Cthis\x1b[1Ctoken\x1b[1Csecurely.`,false)?.status,'completed');
passed('a token is taken only from a whole success screen or a successful exit, never a cut-off one');

const start=(operationId:string,account:string)=>serveRunnerAccountCall('accounts.signin.start',{operationId,provider:'claude-code',kind:'long-lived',account}) as Promise<any>;
assert.equal((await start('check:signin-0','nobody@example.test')).status,'failed');
let waiting=await start('check:signin-1','both@example.test');
assert.equal(waiting.status,'awaiting_code',JSON.stringify(waiting));
assert.equal(waiting.url,'https://claude.ai/oauth/authorize?code=true&state=abc');
const refused=await serveRunnerAccountCall('accounts.signin.complete',{operationId:'check:signin-1',code:'bad-code'}) as any;
assert.equal(refused.status,'failed');assert.ok(!existsSync(join(both,'.oauth-token.json')));
assert.equal((await start('check:signin-cut','both@example.test')).status,'awaiting_code');
assert.equal((await serveRunnerAccountCall('accounts.signin.complete',{operationId:'check:signin-cut',code:'cut-code'}) as any).status,'failed');
assert.ok(!existsSync(join(both,'.oauth-token.json')));
const credentials=readFileSync(join(both,'.credentials.json'),'utf8');
for(const operationId of ['check:signin-2','check:signin-3']){
  waiting=await start(operationId,'both@example.test');assert.equal(waiting.status,'awaiting_code');
  const done=await serveRunnerAccountCall('accounts.signin.complete',{operationId,code:'good-code#state'}) as any;
  assert.equal(done.status,'completed',JSON.stringify(done));assert.equal(done.longLived,true);assert.ok(!JSON.stringify(done).includes(NEW));
}
const filed=JSON.parse(readFileSync(join(both,'.oauth-token.json'),'utf8'));
assert.equal(filed.token,NEW);assert.equal(statSync(join(both,'.oauth-token.json')).mode&0o777,0o600);
assert.equal(Date.parse(filed.expiresAt)-Date.parse(filed.issuedAt),365*86_400_000);
assert.equal(readFileSync(join(both,'.credentials.json'),'utf8'),credentials);
assert.equal(readdirSync(both).filter(name=>name.startsWith('.oauth-token.json.superseded-')).length,1);
assert.ok(!readdirSync(accounts).some(name=>name.startsWith('.signing-in-')));
assert.ok(!readFileSync(join(root,'runner','provider-signin-state.json'),'utf8').includes(NEW));
passed('the sign-in under a real terminal files the token into the named home, keeps its login, keeps the replaced token');

const {isClaudeSignInRefusedByProvider}=await import('../src/claude-token-login');
assert.ok(isClaudeSignInRefusedByProvider('Failed to authenticate. API Error: 401 {"error":{"type":"authentication_error","message":"Invalid bearer token"}}'));
assert.ok(!isClaudeSignInRefusedByProvider('The selected Claude account does not match this runner’s effective login. No request was sent.'));
assert.ok(!isClaudeSignInRefusedByProvider('Claude could not start this turn: Claude authenticated with a different account than Concierge selected.'));
const {markClaudeTokenRefused,usableClaudeToken,fileClaudeToken}=await import('../src/claude-token-login');
const refuse=async(usedSinceMs:number)=>(await serveRunnerAccountCall('accounts.claude.tokenRefused',{account:'only@example.test',usedSinceMs}) as any).outcome;
assert.equal(await refuse(0),'ignored');
const tokenBytes=readFileSync(join(only,'.oauth-token.json'),'utf8');
assert.equal(await refuse(Date.now()),'suspected');assert.equal(await refuse(Date.now()),'suspected');
assert.equal(usableClaudeToken(only)?.token,OLD);
passed('one refusal, or two close together, leave the token in use');
assert.equal(markClaudeTokenRefused(only,Date.now(),Date.now()+3*60_000),'refused');
assert.equal(usableClaudeToken(only),null);assert.equal(readFileSync(join(only,'.oauth-token.json'),'utf8'),tokenBytes);
assert.equal(resolver.resolveAccountHome('claude-code','only@example.test').kind,'none');
const after=(await readRunnerProviderAccountReadings())['claude-code'];
assert.equal(after.accounts.find(account=>account.label==='only@example.test')?.signedOut,true);
passed('a second refusal two minutes later stops the token without rewriting its file; the account reads signed out');
fileClaudeToken(only,'only@example.test',NEW);
assert.equal(usableClaudeToken(only)?.token,NEW);
passed('a newer token is untouched by the refusal of the old one');

// Use the actual chooser with disposable Linux files standing in for Mac homes.
Object.defineProperty(process,'platform',{value:'darwin'});
delete process.env.CONCIERGE_TURN_RUNNER;
const {setClaudeKeychainProbeForTesting}=await import('../src/claude-keychain');
const {forgetAccountFiles}=await import('../src/account-files-memo');
const {selectClaudeAccount,claudeHomeSignedOut}=await import('../src/provider-account-selection');
const {usageAttempt,recordUsageExhaustion}=await import('../src/provider-usage');
setClaudeKeychainProbeForTesting(()=>44);
const missing=home('missing','missing@example.test',{});
forgetAccountFiles();
db.query(`DELETE FROM ${table} WHERE provider='claude-code'`).run();
prepareRunnerClaudeAccountHome(both);
dispatch.markClaudeHomeVerified(only);
dispatch.markClaudeHomeVerified(both);
selectClaudeAccount('only','only@example.test');
const reset=Date.now()+86_400_000;
recordUsageExhaustion(usageAttempt('claude-code','opus[1m]','only@example.test'),reset);
assert.equal((await dispatch.chooseClaudeLaunch('opus[1m]',[]))?.account,'both@example.test');
assert.equal(claudeHomeSignedOut(missing),true);
assert.equal((db.query("SELECT count(*) AS n FROM repair_notices WHERE key LIKE 'claude-signin:missing@example.test:%'").get() as {n:number}).n,1);
passed('Mac launch skips a model refusal even without usage and renews a named home with a missing Keychain item');

const older=new Date(Date.now()-60_000).toISOString();
db.query(`INSERT OR REPLACE INTO ${table}(provider,observed_at,usage_json) VALUES('claude-code',?,?)`).run(older,
  JSON.stringify({observedAt:older,problem:null,accounts:[{label:'only@example.test',current:true,windows:[],signedOut:true,readAt:older}]}));
assert.equal((await dispatch.chooseClaudeLaunch('opus[1m]',['only@example.test']))?.account,'both@example.test');
db.query(`UPDATE ${table} SET usage_json=? WHERE provider='claude-code'`).run(JSON.stringify({
  observedAt:older,problem:null,accounts:[{label:'both@example.test',current:false,windows:[],signedOut:true,readAt:older}],
}));
assert.equal((await dispatch.chooseClaudeLaunch('opus[1m]',['only@example.test']))?.account,'both@example.test');
dispatch.markClaudeHomeRefused(both,false);
assert.equal(await dispatch.chooseClaudeLaunch('opus[1m]',['only@example.test']),null);
dispatch.markClaudeHomeVerified(both);
recordUsageExhaustion(usageAttempt('claude-code','opus[1m]','both@example.test'),reset);
await assert.rejects(dispatch.chooseClaudeLaunch('opus[1m]',['only@example.test']),{clearsAtMs:reset});
passed('Mac launch considers an alternate without a usage row, preserves capability proof, and reports its allowance reset');

const racing=home('racing','racing@example.test',{});
writeFileSync(join(racing,'.hold-auth'),'');
forgetAccountFiles();
const pendingChoice=dispatch.chooseClaudeLaunch('opus[1m]',['only@example.test','both@example.test']);
try {
  const deadline=Date.now()+5_000;
  while(!existsSync(join(racing,'.auth-observed'))&&Date.now()<deadline)await Bun.sleep(5);
  assert.ok(existsSync(join(racing,'.auth-observed')),'the probe observed the old signed-out login');
  home('racing','racing@example.test',{credentials:true});
  prepareRunnerClaudeAccountHome(racing);
  dispatch.markClaudeHomeVerified(racing);
} finally {
  writeFileSync(join(racing,'.return-auth'),'');
}
assert.equal(await pendingChoice,null,'the launch must discard evidence superseded during the probe');
assert.equal(claudeHomeSignedOut(racing),false,'a late negative cannot revoke a replacement login');
assert.equal((await dispatch.chooseClaudeLaunch('opus[1m]',['only@example.test','both@example.test']))?.account,'racing@example.test');
passed('Mac launch retains a new verified login across an older negative probe');

const {chooseAccountObservation}=await import('../src/account-allowance-observation');
const {providerAccountUsage}=await import('../src/provider-account-usage');
const signedOutObservedAt=new Date(Date.now()-2_000).toISOString();
const localSignOut={label:'racing@example.test',current:false,plan:null,windows:[],signedOut:true,
  signedOutObservedAt,problem:'This sign-in stopped working. It needs signing in again.'};
const observedAt=new Date().toISOString();
for(const [peerReadAt,usedPercent] of [[observedAt,10],[new Date(Date.now()-4_000).toISOString(),100]] as const){
  const peer={...localSignOut,signedOut:undefined,signedOutObservedAt:undefined,problem:null,viaPeer:true,readAt:peerReadAt,
    windows:[{name:'Weekly',usedPercent,resetsAt:new Date(reset).toISOString(),willLastToReset:null,runsOutAt:null}]};
  const merged=chooseAccountObservation('claude-code',{observedAt,problem:null,accounts:[localSignOut]},localSignOut,peer);
  assert.equal(merged.signedOutObservedAt,signedOutObservedAt);
  assert.equal(merged.readAt,peerReadAt);
  db.query(`UPDATE ${table} SET usage_json=? WHERE provider='claude-code'`).run(JSON.stringify({
    observedAt,problem:null,accounts:[merged],
  }));
  const row=providerAccountUsage('claude-code')?.accounts[0];
  assert.equal(row?.signedOut,undefined,'local proof supersedes the older local sign-out');
  assert.equal(row?.windows[0]?.usedPercent,usedPercent,'retiring sign-out keeps the peer allowance');
  const choice=dispatch.chooseClaudeLaunch('opus[1m]',['only@example.test','both@example.test']);
  if(usedPercent===100)await assert.rejects(choice,{clearsAtMs:reset});
  else assert.equal((await choice)?.account,'racing@example.test');
}
passed('peer allowance time neither revokes newer Mac sign-in proof nor masks a full window');
process.exit(0);
