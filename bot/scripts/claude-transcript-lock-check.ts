import assert from 'node:assert/strict';
import {mkdtemp,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {acquireClaudeTranscriptLock} from '../src/claude-transcript-lock';

const root=await mkdtemp(join(tmpdir(),'claude-transcript-flock-'));
await chmod(root,0o700);
const a='12abcdef-1234-4234-8234-123456789abc';
const sameShard='12fedcba-5678-4678-9678-abcdef123456';
const otherShard='34fedcba-5678-4678-9678-abcdef123456';
const probe=(name:string)=>spawnSync('/usr/bin/flock',['--exclusive','--nonblock',`${root}/${name}.lock`,'/bin/true']);
try{
  const held=await acquireClaudeTranscriptLock(a,{directory:root});
  assert.ok(held);
  assert.equal(probe('12').status,1,'an exclusive retirement lock must refuse while a matching reader holds the shared shard');
  assert.equal(probe('34').status,0,'a different shard must remain available');
  const unscoped=await acquireClaudeTranscriptLock(null,{unscoped:true,directory:root});
  assert.ok(unscoped);
  assert.equal(probe('unscoped').status,1,'legacy interactive work must fence the shared unscoped lock');
  await unscoped.release();
  assert.equal(probe('unscoped').status,0,'the unscoped lock must release after the operation');
  await held.release();
  assert.equal(probe('12').status,0,'the UUID shard must release after the operation');
  // Distinct UUIDs intentionally share their first-two-character lock shard.
  const collision=await acquireClaudeTranscriptLock(sameShard,{directory:root});
  assert.ok(collision);
  assert.equal(probe('12').status,1);
  await collision.release();
  console.log('Claude transcript shared locks hold the UUID shard and unscoped legacy fence against real util-linux flock retirement probes.');
}finally{await rm(root,{recursive:true,force:true});}
