import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runFixtureChild} from './fixture-child';
import {SIGNIN_HOLD_TEST_AUTHORIZATION} from '../src/test-authorizations';

if (!process.argv.includes('--child')) {
    const state = await mkdtemp(join(tmpdir(), 'concierge-renewal-diagnostic-'));
    try {
        const home = join(state,'home');
        await mkdir(home);
        const result = await runFixtureChild({command:process.execPath, args:[import.meta.path, '--child'], fixture:'renewal-diagnostic',
            deadlineMs:15_000, env:{...process.env, HOME:home, CONCIERGE_STATE_DIR:state, CONCIERGE_CAPTURE_STATE_DIR:join(state,'capture-state'),
                CONCIERGE_TEST_MODE:'1', CONCIERGE_TEST_AUTHORIZATION:SIGNIN_HOLD_TEST_AUTHORIZATION, CONCIERGE_PEER_NAME:'mac'}});
        console.log(JSON.stringify(result));
    } finally { await rm(state,{recursive:true,force:true}); }
} else {
    const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},
        input,{SessionOwner,sessionAddress},{SessionCommunicationCoordinator},{SessionPeers},{recordRepairNotice},{signInWorkerActionId}] =
        await Promise.all([import('../src/state'), import('../src/session-inputs'), import('../src/session-owner'),
            import('../src/session-communication'), import('../src/session-peers'), import('../src/repair-notices'), import('../src/signin-hold-view')]);
    const state = process.env.CONCIERGE_STATE_DIR!;
    const capture = join(state,'capture','mac-capture');
    await mkdir(join(state,'capture'),{recursive:true});
    await writeFile(capture, '#!/bin/sh\n[ "$1" = renewal-desktop-status ] || exit 2\nprintf x >> "$0.probes"\nprintf \'%s\\n\' \'{"console":"on-console","chromeWindow":"absent","title":"private"}\'\n',{mode:0o700});
    const owner = new SessionOwner({available:()=>true,wake:()=>{},steer:()=>false,stop:async()=>false},state);
    const peers = new SessionPeers({self:'mac',clients:new Map(),owner,isOwnerAlive:()=>true,onError:error=>{throw error;}});
    const communication = new SessionCommunicationCoordinator({owner,peers,isOwnerAlive:()=>true,arm:()=>()=>{},onError:error=>{throw error;}});
    owner.communication=communication;
    Object.assign(peers,{stopped:false,wake:()=>{}});
    communication.start();
    const worker = input.createNativeSession('codex',{title:'Disposable renewal worker'});
    function run() {
        const claim=claimNextQueuedTurn('renewal-fixture')!;
        assert.ok(claim);
        assert.equal(markTurnProviderAdmissionIntended(claim.turn_id,'renewal-fixture',claim.dispatch_attempt),true);
        acknowledgeTurnProviderInput(claim.turn_id,'renewal-fixture',claim.dispatch_attempt,[]);
        return {id:claim.turn_id,source:{input_id:claim.accepted_input_id!,run_id:input.nativeRunId(claim.turn_id)}};
    }
    function reply(requestId:string, text:string, source:ReturnType<typeof run>['source']) {
        // Only the synchronous admission check sees Darwin. The probe always runs the private fixture helper.
        const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
        Object.defineProperty(process,'platform',{...platform,value:'darwin'});
        try {
            return communication.reply({request_id:requestId,text,source,action_id:'renewal-reply',final:true,workDisposition:'failed'});
        } finally { Object.defineProperty(process,'platform',platform); }
    }
    try {
        const key='claude-signin:test@example.test:123';
        recordRepairNotice(db,{key,kind:'claude_signin_expired',text:'Disposable renewal'});
        const local=communication.externalAsk({name:'signin-renewal',address:sessionAddress(worker),action_id:signInWorkerActionId(key),
            text:'Disposable renewal',requestedEffect:'work'});
        const localRun=run();
        const browserError='PREAUTH_BROWSER_UNAVAILABLE: -10005 cgWindowNotFound. The browser access host is unavailable.';
        await reply(local.request_id,browserError,localRun.source);
        const stored=communication.externalGet('signin-renewal',local.request_id).result;
        assert.equal(stored.replyBody,browserError);
        const evidence=stored.evidence[0];
        assert.equal(evidence.requestId,local.request_id);
        assert.equal(evidence.inputId,localRun.source.input_id);
        assert.equal(evidence.runId,localRun.source.run_id);
        assert.equal(evidence.failure,'browser-unavailable');
        assert.equal(evidence.console,'on-console');
        assert.equal(evidence.chromeWindow,'absent');
        assert.equal(evidence.browserConnection,'host-unavailable');
        assert.equal(evidence.selectedBinding,'unknown');
        assert.doesNotMatch(JSON.stringify(evidence),/private|title/);
        await reply(local.request_id,browserError,localRun.source);
        assert.equal(await readFile(capture+'.probes','utf8'),'x');
        db.query("UPDATE turns SET status='done' WHERE id=?").run(localRun.id);

        await rm(capture); // No installed observer still settles a failed renewal.
        const peerId='disposable-peer-renewal';
        const retained=input.retainSessionInput({id:`request:${peerId}`,sessionId:worker.id,scope:'fixture',
            actionId:peerId,kind:'input',origin:'agent',payload:{text:'Disposable peer renewal'}}).input;
        input.enqueueSessionInput(retained.id);
        db.query(`INSERT INTO session_peer_deliveries(request_id,peer,origin_session_id,origin_input_id,origin_run_id,
            target_session_id,target_input_id,requested_effect,origin_provenance_json,created_at_ms)
            VALUES(?,'cloud','concierge:42','repair-notice:fixture','origin-run',?,?,'work',?,?)`)
            .run(peerId,worker.id,retained.id,JSON.stringify({machineNeed:{kind:'provider-renewal'}}),Date.now());
        const peerRun=run();
        const accountsError='PREAUTH_ENTRANCE_BLOCKED: Cannot read properties of undefined (reading map)\nBROWSER_EVIDENCE: connection=connected binding=tab:123';
        await reply(peerId,accountsError,peerRun.source);
        const peerReply=peers.status(peerId).replies[0]!;
        assert.equal(peerReply.replyBody,accountsError);
        assert.equal(peerReply.workDisposition,'failed');
        assert.deepEqual(peerReply.evidence?.[0],{kind:'mac-signin-preauth-v1',requestId:peerId,inputId:peerRun.source.input_id,
            runId:peerRun.source.run_id,observedAt:peerReply.evidence?.[0].observedAt,failure:'entrance-blocked',
            console:'unknown',chromeWindow:'unknown',browserConnection:'connected',selectedBinding:'tab:123'});
        const origin = new SessionPeers({self:'cloud',clients:new Map(),owner,isOwnerAlive:()=>true,onError:error=>{throw error;}});
        db.query(`INSERT INTO session_peer_requests(request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,
            payload_json,payload_hash,remote_session_id,remote_address,remote_operation_id,status,due_at_ms,created_at_ms)
            VALUES(?,'mac',?,?,?,?,?,'fixture',?,?,?,'admitted',?,?)`)
            .run(peerId,worker.id,localRun.id,localRun.source.input_id,peerId,JSON.stringify({requestedEffect:'work'}),
                `concierge:${worker.id}`,sessionAddress(worker),retained.id,Date.now()+60_000,Date.now());
        const returned = origin.receiveReply(peerId,peers.fullReply(peerId,peerReply.eventId));
        assert.equal(returned.recorded,'recorded');
        const row = db.query('SELECT result_json FROM session_peer_requests WHERE request_id=?').get(peerId) as {result_json:string};
        const result = JSON.parse(row.result_json);
        assert.equal(result.replyBody,accountsError);
        assert.deepEqual(result.evidence,peerReply.evidence);
        await writeFile(capture,'#!/bin/sh\nexec /bin/sleep 5\n',{mode:0o700});
        const {readRenewalDesktop}=await import('../src/signin-renewal-diagnostic');
        const began=performance.now();
        assert.equal(await readRenewalDesktop(),null);
        assert.ok(performance.now()-began<3_000,'The hung helper must be killed by the probe deadline');
        console.log(JSON.stringify({fixture:'renewal-diagnostic',local:true,peer:true,unavailable:true,exactRetry:true,timeout:true}));
    } finally { communication.stop(); }
}
