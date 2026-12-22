// The 2026-12-22 parked-session incident: stall wording, the resumed notice, and the long background wait advice.
import assert from 'node:assert/strict';
import {answerNotice} from '../src/session-notices';
import {stalledNotice} from '../src/request-liveness';
import {longWaitNotice,waitTimeoutMinutes} from '../src/long-wait-notice';

const base={responder:'“Worker”',labels:['your request “Run it”'],kind:'overdue',body:'Body.',files:0};
const stalled=answerNotice({...base,stalled:true});
assert.match(stalled,/^“Worker” stopped work on your request “Run it” with nothing set to wake it again\./);
assert.doesNotMatch(stalled,/gone quiet/);
const resumed=answerNotice({...base,stalled:false,resumed:true,body:'Its progress note says: "Going."'});
assert.match(resumed,/^“Worker” is working on your request “Run it” again after it was reported stalled\.\n\nIts progress note says: "Going\."\n\n.*You do not need to reply to this\.$/s);

const notice=stalledNotice('it was sent back','Still running.','1:33 AM EST');
assert.match(notice,/Its last progress note, at 1:33 AM EST, said: "Still running\."/);
assert.match(notice,/The request stays open, and a late answer will still arrive here\./);

assert.equal(waitTimeoutMinutes('router-actions.sh wait --pid 12 --timeout 115m'),115);
assert.equal(waitTimeoutMinutes('/x/router-actions.sh wait --pid 12 --timeout 2h'),120);
assert.equal(waitTimeoutMinutes('router-actions.sh wait --pid 12'),null);
assert.ok(longWaitNotice('Bash',{run_in_background:true},'router-actions.sh wait --pid 9 --timeout 115m')?.includes('--waiting-on-watch'));
assert.equal(longWaitNotice('Bash',{run_in_background:true},'router-actions.sh wait --pid 9 --timeout 20m'),null);
assert.equal(longWaitNotice('Bash',{},'router-actions.sh wait --pid 9 --timeout 115m'),null,'only a background wait holds the run open');
assert.equal(waitTimeoutMinutes('"$CONCIERGE_ROUTER_ACTIONS" wait --pid 3343569 --timeout 40m'),40,'the installed path variable agents use');
assert.equal(waitTimeoutMinutes('${CONCIERGE_ROUTER_ACTIONS} wait --pid 1 --timeout 2h'),120);
console.log('stall notices fixture passed');
