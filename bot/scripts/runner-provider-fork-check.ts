import assert from 'node:assert/strict';
import {serveRunnerProviderForkCall} from '../src/runner-provider-fork';
import {restoreArchivedClaudeTranscript} from '../src/claude-archive-resume';
import {getSessionMessages, forkSession} from '@anthropic-ai/claude-agent-sdk';
import {chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const parent='2b7f1e81-e7d1-4da0-bcc7-9422bdf4ca50';
const child='8a806fd6-e03f-4e3f-a1bd-a234254f38c2';
const boundary='7b0503c9-65f7-4c56-9892-28a2b966a0ef';
const source='concierge-native-fork:9d7df9ba-7568-43f7-9de5-8635ae1c3459';
const projectCalls:Array<[string|null,string]>=[];
const projectCwd=(project:string|null,path:string)=>{
  projectCalls.push([project,path]);
  return Promise.resolve(project===null?'/runner/workspace':`/runner/workspace/${project}${path?`/${path}`:''}`);
};
let claudeInput:any;
const claude=await serveRunnerProviderForkCall('provider-fork.execute',{
  provider:'claude-code',account:'tejas@example.test',sessionUUID:parent,boundary,threadSource:source,
  location:{project:'thinkering',path:'bot'},additionalLocations:[{project:'slack-concierge',path:'docs'}],
},{resolveHome:(provider,account)=>provider==='claude-code'&&account==='tejas@example.test'?'/runner/accounts/claude':null,
  resolveProject:projectCwd,runClaudeFork:async input=>{claudeInput=input;return child;}}) as any;
assert.equal(claude.sessionUUID,child);
assert.deepEqual(claudeInput,{home:'/runner/accounts/claude',cwd:'/runner/workspace/thinkering/bot',sessionUUID:parent,boundary});
assert.deepEqual(projectCalls,[['thinkering','bot'],['slack-concierge','docs']]);

const codexRequests:any[]=[];
const codexClient:any={request:async(method:string,params:any)=>{
  codexRequests.push({method,params});
  if(method==='account/read')return {account:{email:'codex@example.test'}};
  if(method==='thread/fork')return {thread:{id:child}};
  throw new Error(`unexpected ${method}`);
},close:async()=>{}};
const codex=await serveRunnerProviderForkCall('provider-fork.execute',{
  provider:'codex',account:'codex@example.test',sessionUUID:parent,boundary:'turn_17',threadSource:source,
  location:{project:null,path:''},additionalLocations:[{project:'thinkering',path:'notes'}],
},{resolveHome:(provider,account)=>provider==='codex'&&account==='codex@example.test'?'/runner/accounts/codex':null,
  resolveProject:projectCwd,codexClient:()=>codexClient}) as any;
assert.equal(codex.sessionUUID,child);
assert.equal(codexRequests[0].method,'account/read');
assert.equal(codexRequests[1].method,'thread/fork');
assert.deepEqual(codexRequests[1].params,{threadId:parent,cwd:'/runner/workspace',runtimeWorkspaceRoots:['/runner/workspace','/runner/workspace/thinkering/notes'],
  approvalPolicy:'never',sandbox:'danger-full-access',deferGoalContinuation:true,excludeTurns:true,lastTurnId:'turn_17',threadSource:source});

const mismatchRequests:string[]=[];
const mismatch=await serveRunnerProviderForkCall('provider-fork.execute',{
  provider:'codex',account:'codex@example.test',sessionUUID:parent,boundary:'turn_17',threadSource:source,
  location:{project:null,path:''},additionalLocations:[],
},{resolveHome:()=>'/runner/accounts/codex',resolveProject:projectCwd,codexClient:()=>({
  request:async(method:string)=>{mismatchRequests.push(method);return {account:{email:'another@example.test'}};},close:async()=>{},
} as any)}) as any;
assert.equal(mismatch.status,'rejected');
assert.deepEqual(mismatchRequests,['account/read']);

await assert.rejects(()=>serveRunnerProviderForkCall('provider-fork.execute',{
  provider:'claude-code',account:'tejas@example.test',sessionUUID:parent,boundary,threadSource:source,
  location:{project:'thinkering',path:'../outside'},additionalLocations:[],
},{resolveHome:()=>'/runner/accounts/claude',resolveProject:projectCwd}),/INVALID_PROVIDER_FORK_PROJECT/);
console.log('runner provider forks resolve account homes and project paths locally, preserve exact boundaries and Codex provenance, and reject traversal');

if (process.platform === 'linux') {
  const root = await mkdtemp(join(tmpdir(), 'concierge-claude-archive-fork-'));
  const cwd = join(root, 'workspace');
  const project = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const home = join(root, 'primary');
  const accountHome = join(root, 'selected-account');
  const roots = {projects: join(home, 'projects'), archive: join(root, 'archive')};
  const original = join(roots.archive, project, `${parent}.jsonl`);
  const live = join(roots.projects, project, `${parent}.jsonl`);
  const priorHome = process.env.CLAUDE_CONFIG_DIR;
  const bytes = JSON.stringify({type: 'user', uuid: boundary, sessionId: parent,
    parentUuid: null, cwd, message: {role: 'user', content: 'Keep this exact native history.'}}) + '\n';
  try {
    await mkdir(cwd);
    await mkdir(accountHome);
    await mkdir(roots.projects, {recursive: true});
    await symlink(roots.projects, join(accountHome, 'projects'));
    await assert.rejects(restoreArchivedClaudeTranscript(accountHome, parent, cwd, roots), /UNAVAILABLE/);
    await mkdir(join(roots.archive, project), {recursive: true});
    await assert.rejects(restoreArchivedClaudeTranscript(accountHome, parent, cwd, roots), /UNAVAILABLE/);
    await writeFile(original, bytes);
    await utimes(original, 1_700_000_000.123456, 1_700_000_000.123456);
    await chmod(original, 0o444);
    process.env.CLAUDE_CONFIG_DIR = accountHome;
    assert.deepEqual(await getSessionMessages(parent, {dir: cwd}), []);
    await mkdir(live, {recursive: true});
    await assert.rejects(restoreArchivedClaudeTranscript(accountHome, parent, cwd, roots), /INVALID_CLAUDE_TRANSCRIPT_FILE/);
    await rm(live, {recursive: true});
    const restoredOnce = await Promise.all([
      restoreArchivedClaudeTranscript(accountHome, parent, cwd, roots),
      restoreArchivedClaudeTranscript(accountHome, parent, cwd, roots),
    ]);
    assert.deepEqual(restoredOnce.sort(), [false, true]);
    const [archived, restored] = await Promise.all([stat(original, {bigint: true}), stat(live, {bigint: true})]);
    assert.equal(restored.mtimeNs, archived.mtimeNs);
    assert.notEqual(restored.ino, archived.ino);
    assert.equal(restored.mode & 0o777n, 0o600n);
    assert.equal(await readFile(live, 'utf8'), bytes);
    const rows = await getSessionMessages(parent, {dir: cwd});
    assert.equal(rows[0]?.uuid, boundary);
    assert.equal(rows[0]?.session_id, parent);
    const fork = await forkSession(parent, {dir: cwd, upToMessageId: boundary});
    assert.notEqual(fork.sessionId, parent);
    assert.deepEqual((await getSessionMessages(fork.sessionId, {dir: cwd}))[0]?.message, rows[0]?.message);
    assert.equal(await restoreArchivedClaudeTranscript(accountHome, parent, cwd, roots), false);
    assert.equal(await readFile(original, 'utf8'), bytes);
    assert.equal((await stat(original, {bigint: true})).mtimeNs, archived.mtimeNs);
    await mkdir(join(root, 'foreign', 'projects'), {recursive: true});
    assert.equal(await restoreArchivedClaudeTranscript(join(root, 'foreign'), parent, cwd, roots), false);
    console.log('Claude Agent SDK reads and forks the retired transcript after exact-byte and nanosecond-mtime restoration to a separate writable inode');
  } finally {
    if (priorHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorHome;
    await rm(root, {recursive: true, force: true});
  }
}
