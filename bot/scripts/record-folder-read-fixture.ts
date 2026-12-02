#!/usr/bin/env bun
/**
 * A cold read of the failure-case and decision folders must not take one turn of the owner's loop
 * per file. Replays docs/incidents/2026-12-02-requirements-read-crawled-beside-index-refill.md:
 * the folders are read while a stand-in for the Inbox thread index refill occupies every loop turn.
 */
import {strict as assert} from 'node:assert';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// No application state: the fixture owns its folders, chosen before the reader loads.
const root=mkdtempSync(join(tmpdir(),'record-folder-read-'));
try {
  const cases=join(root,'cases'),ruled=join(root,'decisions');
  mkdirSync(cases);mkdirSync(ruled);
  const FILES=400;
  for(let at=0;at<FILES;at++){
    const id=`case-${String(at).padStart(4,'0')}`;
    writeFileSync(join(cases,`${id}.md`),`# Notes\n\n### Failure-case: ${id} (2026-12-02)\n\nWhat went wrong in case ${at}.\n`);
  }
  writeFileSync(join(ruled,'kept.md'),'ID: kept\nStatus: permanent\nDate: 2026-12-02\n\n## Decision\nKeep it.\n\n## Scope\nEverywhere.\n\n## Words\n"keep it"\n');
  writeFileSync(join(ruled,'draft.md'),'ID: draft\nStatus: agent-choice\n\n## Decision\nNot his.\n');
  process.env.CONCIERGE_FAILURE_CASES=cases;
  process.env.CONCIERGE_DECISIONS=ruled;
  const {failureCases,decisions}=await import('../src/earlier-records');

  // The refill: bounded steps that yield the loop between them.
  let stop=false,turns=0;
  const busy=(async()=>{while(!stop){const end=performance.now()+4;while(performance.now()<end){}turns++;await new Promise<void>(resolve=>setImmediate(resolve));}})();
  const [found,kept]=await Promise.all([failureCases(),decisions()]);
  stop=true;await busy;

  assert.equal(found.length,FILES);
  assert.deepEqual(found[0],{id:'case-0000',date:'2026-12-02',text:'What went wrong in case 0.'});
  assert.deepEqual(found.map(item=>item.id),found.map(item=>item.id).sort(),'records keep file-name order');
  assert.deepEqual(kept.map(item=>item.id),['kept']);
  // One file per turn needs at least FILES turns, which at the refill's real step length is seconds.
  assert.ok(turns<FILES/4,`the folder read took ${turns} busy loop turns for ${FILES} files`);
  console.log(`record-folder-read-fixture: ${FILES} files read in ${turns} busy loop turns.`);
} finally {rmSync(root,{recursive:true,force:true});}
