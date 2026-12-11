import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,truncateSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {launchRefusalReason} from '../src/claude-launch-refusal';

const root=mkdtempSync(join(tmpdir(),'claude-exact-resume-'));
const home=join(root,'.claude'), accountHome=join(root,'.claude-accounts','original');
const project=join(home,'projects','fixture');
const id='12345678-1234-4234-8234-123456789abc';
const transcript=join(project,`${id}.jsonl`), log=join(root,'requests');
const launcher=join(import.meta.dir,'agent-claude-launch.ts');
mkdirSync(project,{recursive:true}); mkdirSync(accountHome,{recursive:true});
symlinkSync(join(home,'projects'),join(accountHome,'projects'));
writeFileSync(join(accountHome,'.claude.json'),JSON.stringify({oauthAccount:{accountUuid:'original',organizationUuid:'org',emailAddress:'original@example.test'}}));
const fake=join(root,'fake-claude');
writeFileSync(fake,`#!${process.execPath}\nimport {appendFileSync,writeFileSync} from 'node:fs';\nconst h=process.env.CLAUDE_CONFIG_DIR;\nif(process.argv[2]==='auth'){const ok=process.env.FIXTURE_ACCOUNT.split(':').includes(h);console.log(JSON.stringify({loggedIn:ok,authMethod:'claude.ai',apiProvider:'firstParty',email:'original@example.test',configDirectory:h}));process.exit(ok?0:1)}\nappendFileSync(process.env.FIXTURE_LOG,JSON.stringify({home:h,args:process.argv.slice(2)})+'\\n');\nif(process.argv.includes('fresh'))writeFileSync(process.env.FIXTURE_TRANSCRIPT,JSON.stringify({type:'session-owner',sessionId:process.env.FIXTURE_ID,accountUuid:'original',organizationUuid:'org'})+'\\n');\n`);
chmodSync(fake,0o755);
const macPlatform=join(root,'mac-platform.ts');
writeFileSync(macPlatform,"Object.defineProperty(process,'platform',{value:'darwin'});");
let macChoiceFixture=false;
let macBindingFixture=false;
let macAlternativeAvailable=true;
const macExclusions:string[][]=[];
const server=Bun.serve({port:0,fetch:request=>{
  if(macBindingFixture&&new URL(request.url).pathname.endsWith('/claude-resume-binding'))
    return Response.json({binding:{accountLabel:'original@example.test'}});
  if(!macChoiceFixture)return Response.json({choice:{account:'original@example.test',home:accountHome}});
  const excluded=new URL(request.url).searchParams.getAll('exclude');
  macExclusions.push(excluded);
  if(!excluded.includes('refused@example.test'))
    return Response.json({choice:{account:'refused@example.test',home:join(root,'signed-out')}});
  if(macAlternativeAvailable)return Response.json({choice:{account:'original@example.test',home:accountHome}});
  return Response.json({error:{message:'No usable Claude account on this Mac.'}},{status:409});
}});
const env={...process.env,HOME:root,CLAUDE_CONFIG_DIR:home,CONCIERGE_RUNNER_STATE:root,CONCIERGE_CLAUDE_CODE_EXECUTABLE:fake,CONCIERGE_OWNER_URL:`http://127.0.0.1:${server.port}`,CONCIERGE_AGENT_TOKEN:'fixture',FIXTURE_ACCOUNT:accountHome,FIXTURE_LOG:log,FIXTURE_TRANSCRIPT:transcript,FIXTURE_ID:id};
for(const name of ['CONCIERGE_CLAUDE_ACCOUNT_PIN','CONCIERGE_CLAUDE_LAUNCH_PARENT_PID','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY'])delete env[name];
async function run(args:string[],mac=false){
  const child=spawn(process.execPath,['run',...(mac?['--preload',macPlatform]:[]),launcher,...args],{env,stdio:['ignore','pipe','pipe']});
  let error='';child.stderr.on('data',chunk=>error+=chunk);
  const code=await new Promise<number|null>(resolve=>child.on('exit',resolve));
  return {code,error};
}
const count=()=>readFileSync(log,'utf8').trim().split('\n').length;
try{
  assert.equal(launchRefusalReason('noise\nCONCIERGE_CLAUDE_LAUNCH_REFUSED: no working home.\n',78),'no working home.');
  assert.equal(launchRefusalReason('CONCIERGE_CLAUDE_LAUNCH_REFUSED: x',1),null);
  assert.equal(launchRefusalReason('Claude crashed',78),null);
  const fresh=await run(['-p','fresh']); assert.equal(fresh.code,0,fresh.error);
  const resume=await run(['--resume',id,'-p','follow up']); assert.equal(resume.code,0,resume.error);
  const calls=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(calls.length,2); assert.equal(calls[1].home,accountHome); assert.deepEqual(calls[1].args,['--resume',id,'-p','follow up']);
  for(const option of [`-r${id}`,`--resume=${id}`]){
    const result=await run([option,'-p','follow up']); assert.equal(result.code,0,result.error);
    const call=JSON.parse(readFileSync(log,'utf8').trim().split('\n').at(-1)!);
    assert.equal(call.home,accountHome); assert.deepEqual(call.args,[option,'-p','follow up']);
  }
  writeFileSync(transcript,JSON.stringify({type:'session-owner',sessionId:id,accountUuid:'original',organizationUuid:'org'})+'\n'+JSON.stringify({type:'session-owner',sessionId:id,accountUuid:'other',organizationUuid:'other'})+'\n{partial');
  truncateSync(transcript,590*1024*1024);
  let result=await run([`-r${id}`,'-p','large transcript']); assert.equal(result.code,0,result.error);
  assert.equal(JSON.parse(readFileSync(log,'utf8').trim().split('\n').at(-1)!).home,accountHome);
  writeFileSync(transcript,JSON.stringify({type:'user'})+'\n');
  // A transcript from before Claude wrote owner headers resumes on Concierge's verified choice.
  result=await run(['--resume',id,'-p','legacy']); assert.equal(result.code,0,result.error);
  assert.equal(JSON.parse(readFileSync(log,'utf8').trim().split('\n').at(-1)!).home,accountHome);
  result=await run([`--resume=${id}`,'-p','legacy']); assert.equal(result.code,0,result.error); assert.equal(count(),7);
  for(const header of ['{broken\n',JSON.stringify({type:'session-owner',sessionId:id,accountUuid:'original',organizationUuid:'org'}), 'x'.repeat(65536)]){
    writeFileSync(transcript,header);
    result=await run([`-r${id}`,'-p','blocked']); assert.equal(result.code,78); assert.match(result.error,/CONCIERGE_CLAUDE_LAUNCH_REFUSED: /); assert.match(result.error,/header/); assert.equal(count(),7);
  }
  // Header-binding mismatch (transcript says a different account than any local home holds)
  // used to refuse. As of 2026-12-02 it falls through to Concierge's current account
  // choice — the Anthropic CLI itself resumes any transcript under whatever account is
  // signed in (verified empirically), so our launcher no longer blocks on that.
  writeFileSync(transcript,JSON.stringify({type:'session-owner',sessionId:id,accountUuid:'other',organizationUuid:'org'})+'\n');
  result=await run(['--resume',id,'-p','fall-through-header-mismatch']); assert.equal(result.code,0,result.error);
  assert.equal(JSON.parse(readFileSync(log,'utf8').trim().split('\n').at(-1)!).home,accountHome);
  assert.match(result.error,/claude_resume_header_falling_through_to_current_choice/);
  writeFileSync(transcript,JSON.stringify({type:'session-owner',sessionId:id,accountUuid:'original',organizationUuid:'org'})+'\n');
  // Header matches 'original' but no per-account home is signed in to 'original' — the fall-through
  // still goes to Concierge's current choice. Here the Concierge choice points at accountHome
  // whose sign-in status is governed by FIXTURE_ACCOUNT: with FIXTURE_ACCOUNT=home, accountHome
  // reads as signed out so Concierge's final auth confirmation refuses.
  env.FIXTURE_ACCOUNT=home;
  result=await run(['--resume',id,'-p','blocked']); assert.equal(result.code,78); assert.match(result.error,/CONCIERGE_CLAUDE_LAUNCH_REFUSED: /);
  assert.match(result.error,process.platform==='darwin'?/No usable Claude account on this Mac/:/Claude authenticated with a different account than Concierge selected/);
  env.FIXTURE_ACCOUNT=accountHome;
  // Two per-account folders carry the same account label: previously refused as ambiguous,
  // now falls through to Concierge's choice (which deterministically names one home).
  const duplicate=join(root,'.claude-accounts','duplicate'); mkdirSync(duplicate);
  symlinkSync(join(home,'projects'),join(duplicate,'projects'));
  writeFileSync(join(duplicate,'.claude.json'),readFileSync(join(accountHome,'.claude.json')));
  env.FIXTURE_ACCOUNT=`${accountHome}:${duplicate}`;
  result=await run(['--resume',id,'-p','fall-through-ambiguous']); assert.equal(result.code,0,result.error);
  env.FIXTURE_ACCOUNT=accountHome;
  // Two more fake-claude calls were recorded above (the header-mismatch and ambiguous
  // fall-throughs that now succeed) so the count baseline here is 9, not the pre-change 7.
  result=await run(['--resume',id,`-r${id}`,'-p','blocked']); assert.equal(result.code,78); assert.match(result.error,/CONCIERGE_CLAUDE_LAUNCH_REFUSED: /); assert.match(result.error,/multiple resume arguments/); assert.equal(count(),9);
  env.CONCIERGE_CLAUDE_ACCOUNT_PIN='1';
  result=await run(['--resume',id,'-p','pinned']); assert.equal(result.code,0,result.error);
  const pinned=JSON.parse(readFileSync(log,'utf8').trim().split('\n').at(-1)!); assert.equal(pinned.home,home);
  delete env.CONCIERGE_CLAUDE_ACCOUNT_PIN;
  result=await run(['--continue','-p','continued']); assert.equal(result.code,0,result.error);
  const continued=JSON.parse(readFileSync(log,'utf8').trim().split('\n').at(-1)!); assert.equal(continued.home,home);
  macChoiceFixture=true;
  macBindingFixture=true;
  writeFileSync(join(accountHome,'.account-email'),'original@example.test');
  writeFileSync(join(root,'.claude.json'),JSON.stringify({
    oauthAccount:{accountUuid:'terminal',organizationUuid:'org',emailAddress:'original@example.test'},
  }));
  writeFileSync(transcript,JSON.stringify({type:'session-owner',sessionId:id,accountUuid:'terminal',organizationUuid:'org'})+'\n');
  result=await run(['--resume',id,'-p','bound'],true);
  assert.equal(result.code,0,result.error);
  assert.equal(JSON.parse(readFileSync(log,'utf8').trim().split('\n').at(-1)!).home,accountHome);
  assert.deepEqual(macExclusions,[],'the exact binding wins over the Terminal header and current choice');
  macBindingFixture=false;
  const beforeReselection=count();
  result=await run(['-p','reselected'],true);
  assert.equal(result.code,0,result.error);
  assert.deepEqual(macExclusions,[[],['refused@example.test']]);
  assert.equal(count(),beforeReselection+1,'only the verified home gets a prompt');
  macAlternativeAvailable=false;
  macExclusions.length=0;
  result=await run(['-p','no-alternative'],true);
  assert.equal(result.code,78);
  assert.match(result.error,/CONCIERGE_CLAUDE_LAUNCH_REFUSED: No usable Claude account on this Mac/);
  assert.deepEqual(macExclusions,[[],['refused@example.test']]);
  assert.equal(count(),beforeReselection+1,'no prompt is started when all homes are refused');
  console.log('Exact resume spellings use the original verified home when it is signed in; header mismatches and ambiguous working homes fall through to Concierge\'s current account choice instead of refusing (2026-12-02 unbind); pre-header transcripts use Concierge verified choice; malformed headers, unavailable transcripts and multiple resume arguments refuse before a prompt with the launch-refused marker. Large transcript tails are ignored.');
}finally{server.stop(true);rmSync(root,{recursive:true,force:true});}
