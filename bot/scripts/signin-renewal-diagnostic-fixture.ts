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
        for(const variant of ['diagnostic','unlock','host-outage']){
            const directory=join(state,variant);
            await mkdir(directory);
            const result = await runFixtureChild({command:process.execPath, args:[import.meta.path, '--child',variant], fixture:`renewal-${variant}`,
                deadlineMs:15_000, env:{...process.env, HOME:home, CONCIERGE_STATE_DIR:directory, CONCIERGE_STATE_DB:join(directory,'state.db'),
                    CONCIERGE_CAPTURE_STATE_DIR:join(directory,'capture-state'),CONCIERGE_CLAUDE_CODE_EXECUTABLE:join(directory,'claude'),
                    CONCIERGE_TEST_MODE:'1', CONCIERGE_TEST_AUTHORIZATION:SIGNIN_HOLD_TEST_AUTHORIZATION, CONCIERGE_PEER_NAME:'mac'}});
            console.log(JSON.stringify(result));
        }
    } finally { await rm(state,{recursive:true,force:true}); }
} else {
    const [{db,claimNextQueuedTurn,markTurnProviderAdmissionIntended,acknowledgeTurnProviderInput},
        input,{SessionOwner,sessionAddress},{SessionCommunicationCoordinator},{SessionPeers},{recordRepairNotice},{signInWorkerActionId}] =
        await Promise.all([import('../src/state'), import('../src/session-inputs'), import('../src/session-owner'),
            import('../src/session-communication'), import('../src/session-peers'), import('../src/repair-notices'), import('../src/signin-hold-view')]);
    const state = process.env.CONCIERGE_STATE_DIR!;
    const capture = join(state,'capture','mac-capture');
    await mkdir(join(state,'capture'),{recursive:true});
    await writeFile(capture, '#!/bin/sh\n[ "$1" = renewal-desktop-status ] || exit 2\nprintf x >> "$0.probes"\nprintf \'%s\\n\' \'{"console":"on-console","chromeWindow":"absent","screenLocked":"locked","title":"private"}\'\n',{mode:0o700});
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
    function reply(requestId:string, text:string, source:ReturnType<typeof run>['source'],extra:Record<string,unknown>={}) {
        // Only the synchronous admission check sees Darwin. The probe always runs the private fixture helper.
        const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
        Object.defineProperty(process,'platform',{...platform,value:'darwin'});
        try {
            return communication.reply({request_id:requestId,text,source,action_id:'renewal-reply',final:true,workDisposition:'failed',...extra});
        } finally { Object.defineProperty(process,'platform',platform); }
    }
    function localRenewal(key:string) {
        recordRepairNotice(db,{key,kind:'claude_signin_expired',text:'Disposable renewal'});
        return communication.externalAsk({name:'signin-renewal',address:sessionAddress(worker),action_id:signInWorkerActionId(key),
            text:'Disposable renewal',requestedEffect:'work'});
    }
    try {
        if(process.argv.includes('unlock')||process.argv.includes('host-outage')){
            const hostOutage=process.argv.includes('host-outage');
            const account='unlock@example.test';
            const home=join(process.env.HOME!,'.claude-accounts','unlock');
            await mkdir(home,{recursive:true});
            await writeFile(join(home,'.account-email'),account);
            const desktop=(lock:string,absent=false)=>writeFile(capture,
                '#!/bin/sh\n' + `printf '%s\\n' '${JSON.stringify({console:'on-console',chromeWindow:'present',screenLocked:lock,lockFlagAbsent:absent})}'\n`,{mode:0o700});
            const auth=(signedIn:boolean)=>writeFile(join(state,'claude'),`#!${process.execPath}\nconsole.log(JSON.stringify(${
                JSON.stringify({loggedIn:signedIn,authMethod:signedIn?'claude.ai':'none',apiProvider:'firstParty',
                    configDirectory:home,...(signedIn?{email:account}:{})})
            }));process.exit(${signedIn?0:1});\n`,{mode:0o700});
            const failure=hostOutage?'PREAUTH_BROWSER_UNAVAILABLE: The browser access host is unavailable.'
                :'PREAUTH_BROWSER_UNAVAILABLE: -10005 cgWindowNotFound.';
            const counts=()=> (db.query('SELECT count(*) AS count FROM repair_notices').get() as {count:number}).count;
            const fail=async (key:string,text:string)=>{
                const request=localRenewal(key);
                db.query("UPDATE repair_notices SET delivered_input_id='fixture' WHERE key=?").run(key);
                const active=run();
                await reply(request.request_id,text,active.source);
                db.query("UPDATE turns SET status='done' WHERE id=?").run(active.id);
            };
            const {retryMacLockBlockedClaudeRenewal,signInRenewalOf,signInWorkerText}=await import('../src/signin-renewal');
            const {setClaudeKeychainProbeForTesting}=await import('../src/claude-keychain');
            setClaudeKeychainProbeForTesting(()=>44);
            const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
            await desktop('unlocked');
            await fail('claude-signin:provider-rejected@example.test:1','Provider rejected the authorization.');
            Object.defineProperty(process,'platform',{...platform,value:'darwin'});
            try {
                await retryMacLockBlockedClaudeRenewal();
                assert.equal(counts(),1,'unlock cannot retry a provider rejection');
            } finally { Object.defineProperty(process,'platform',platform); }
            await desktop('locked');
            await fail(`claude-signin:${account}:1`,failure);
            await fail(`claude-signin:${account}:2`,failure);
            Object.defineProperty(process,'platform',{...platform,value:'darwin'});
            try {
                await auth(false);
                await retryMacLockBlockedClaudeRenewal();
                assert.equal(counts(),3,'a visible Chrome window while locked cannot admit renewal');
                await desktop('unknown');
                await retryMacLockBlockedClaudeRenewal();
                assert.equal(counts(),3,'missing observation evidence retains the cooldown');
                await desktop('unknown',true);
                if(hostOutage){
                    await retryMacLockBlockedClaudeRenewal();
                    assert.equal(counts(),3,'unlock does not prove a separate browser access host recovered');
                    communication.stop();
                    console.log(JSON.stringify({fixture:'renewal-host-outage',retainsHold:true}));
                    process.exit(0);
                }
                await auth(true);
                await retryMacLockBlockedClaudeRenewal();
                assert.equal(counts(),3,'an independently restored login does not restart authorization');
                await auth(false);
                const other='claude-signin:other@example.test:1';
                localRenewal(other);
                const otherRun=run();
                await retryMacLockBlockedClaudeRenewal();
                assert.equal(counts(),4,'an existing renewal still owns the browser');
                db.query("UPDATE session_external_requests SET outcome='cancelled' WHERE action_id=?").run(signInWorkerActionId(other));
                db.query("UPDATE repair_notices SET resolved_at_ms=? WHERE key=?").run(Date.now(),other);
                db.query("UPDATE turns SET status='done' WHERE id=?").run(otherRun.id);
                await Promise.all([retryMacLockBlockedClaudeRenewal(),retryMacLockBlockedClaudeRenewal()]);
                assert.equal(counts(),5,'a verified available desktop admits the exact held account once');
                await retryMacLockBlockedClaudeRenewal();
                assert.equal(counts(),5,'later delivery passes retain the single notice');
                const recovered=db.query("SELECT key FROM repair_notices WHERE delivered_input_id IS NULL AND resolved_at_ms IS NULL").get() as {key:string};
                assert.match(recovered.key,/^claude-signin:unlock@example\.test:/);
                assert.equal(signInRenewalOf({...recovered,kind:'claude_signin_expired'})?.afterUnlock,true);
                assert.doesNotMatch(signInWorkerText('claude-code',account,true,true),/reply needs_decision|outcome needs_you/i);
                await desktop('locked');
                await fail(recovered.key,failure);
                await desktop('unknown',true);
                await retryMacLockBlockedClaudeRenewal();
                assert.equal(counts(),5,'a failed unlock retry cannot earn another early retry');
            } finally { Object.defineProperty(process,'platform',platform); }
            console.log(JSON.stringify({fixture:'renewal-unlock',locked:true,unknown:true,providerRejection:true,alreadySignedIn:true,active:true,once:true}));
            communication.stop();
            process.exit(0);
        }
        const {preauthFailure,sanitizePreauthError}=await import('../src/signin-renewal-diagnostic');
        const legacyFailures=[
            ['No task tab was created, no account was switched, and no sign-in link or code was accessed.', 'PREAUTH_BROWSER_UNAVAILABLE:'],
            ['Journal to open today. Accounts was not accessible, no provider sign-in was started and no link or code was obtained.', 'PREAUTH_ENTRANCE_BLOCKED:'],
        ] as const;
        const copiedUrl='https://private.example/timeout?code=secret-value';
        assert.equal(sanitizePreauthError(`PREAUTH_ENTRANCE_BLOCKED: ${copiedUrl}`),
            'PREAUTH_ENTRANCE_BLOCKED: No recognized safe error detail.');
        assert.equal(sanitizePreauthError('PREAUTH_ENTRANCE_BLOCKED: Computer Use timed out opening a tab'),
            'PREAUTH_ENTRANCE_BLOCKED: Browser operation timed out.');
        const local=localRenewal('claude-signin:test@example.test:123');
        const localRun=run();
        const browserError='PREAUTH_BROWSER_UNAVAILABLE: -10005 cgWindowNotFound.'
            + `\n${copiedUrl}\nAuthorization: Bearer fake-credential\n`+'Private page contents '.repeat(400)
            + '\nBROWSER_EVIDENCE: connection=host-unavailable binding=unknown';
        const safeBrowserError='PREAUTH_BROWSER_UNAVAILABLE: -10005 cgWindowNotFound.';
        await Promise.all([reply(local.request_id,browserError,localRun.source),reply(local.request_id,browserError,localRun.source)]);
        const stored=communication.externalGet('signin-renewal',local.request_id).result;
        assert.equal(stored.replyBody,safeBrowserError);
        assert.equal(stored.text,safeBrowserError);
        assert.doesNotMatch(JSON.stringify(stored),/private\.example|fake-credential|Private page contents/);
        const evidence=stored.renewalDiagnostic;
        assert.equal(evidence.requestId,local.request_id);
        assert.equal(evidence.inputId,localRun.source.input_id);
        assert.equal(evidence.runId,localRun.source.run_id);
        assert.equal(evidence.failure,'browser-unavailable');
        assert.equal(evidence.console,'on-console');
        assert.equal(evidence.chromeWindow,'absent');
        assert.equal(evidence.screenLocked,'locked');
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
        const forged={...evidence,requestId:peerId,inputId:peerRun.source.input_id,runId:peerRun.source.run_id,screenLocked:'unlocked'};
        await communication.reply({request_id:peerId,action_id:'progress',source:peerRun.source,text:'Fixture progress',final:false,evidence:[forged]});
        const accountsError='PREAUTH_ENTRANCE_BLOCKED: Cannot read properties of undefined (reading map).\nEarlier quote: The browser access host is unavailable.'
            +'\nCopied window title and credential fake-credential\nBROWSER_EVIDENCE: connection=connected binding=tab:123';
        const safeAccountsError='PREAUTH_ENTRANCE_BLOCKED: Cannot read properties of undefined (reading map).';
        await reply(peerId,accountsError,peerRun.source,{evidence:[forged],renewalDiagnostic:forged,summary:'fake-credential'});
        const [progress,peerReply]=peers.status(peerId).replies;
        assert.ok(progress&&peerReply);
        assert.equal('evidence' in progress,false,'status cannot show caller evidence even on the renewal request');
        assert.equal('renewalDiagnostic' in progress,false,'caller evidence is not a host observation');
        assert.equal('evidence' in peerReply,false);
        assert.equal(peerReply.replyBody,safeAccountsError);
        assert.equal(peerReply.text,safeAccountsError);
        assert.equal(peerReply.workDisposition,'failed');
        assert.deepEqual(peerReply.renewalDiagnostic,{kind:'mac-signin-preauth-v1',requestId:peerId,inputId:peerRun.source.input_id,
            runId:peerRun.source.run_id,observedAt:peerReply.renewalDiagnostic?.observedAt,failure:'entrance-blocked',
            console:'unknown',chromeWindow:'unknown',screenLocked:'unknown',browserConnection:'connected',selectedBinding:'tab:123'});
        const origin = new SessionPeers({self:'cloud',clients:new Map(),owner,isOwnerAlive:()=>true,onError:error=>{throw error;}});
        const seedOrigin=db.query(`INSERT INTO session_peer_requests(request_id,peer,source_session_id,source_turn_id,source_input_id,action_id,
            payload_json,payload_hash,remote_session_id,remote_address,remote_operation_id,status,due_at_ms,created_at_ms)
            VALUES(?,'mac',?,?,?,?,?,'fixture',?,?,?,'admitted',?,?)`);
        function originRenewal(requestId:string) {
            seedOrigin.run(requestId,worker.id,localRun.id,localRun.source.input_id,`claude-signin-${requestId}`,
                JSON.stringify({requestedEffect:'work',machineNeed:{kind:'provider-renewal'}}),
                `concierge:${worker.id}`,sessionAddress(worker),`request:${requestId}`,Date.now()+60_000,Date.now());
        }
        originRenewal(peerId);
        const peerWire=peers.fullReply(peerId,peerReply.eventId);
        const returned = origin.receiveReply(peerId,peerWire);
        assert.equal(returned.recorded,'recorded');
        function originResult(requestId:string) {
            const row = db.query('SELECT result_json FROM session_peer_requests WHERE request_id=?').get(requestId) as {result_json:string};
            return JSON.parse(row.result_json);
        }
        const result = originResult(peerId);
        assert.equal(result.replyBody,safeAccountsError);
        assert.equal(result.evidence,undefined);
        assert.deepEqual(result.renewalDiagnostic,peerReply.renewalDiagnostic);
        db.query("UPDATE turns SET status='done' WHERE id=?").run(peerRun.id);

        for(const [index,[attestation,prefix]] of legacyFailures.entries()){
            const body=`${attestation}\n${copiedUrl}`;
            const safe=`${prefix} No recognized safe error detail.`;
            assert.equal(preauthFailure(body),index===0?'browser-unavailable':'entrance-blocked');
            assert.equal(preauthFailure(safe),preauthFailure(body),'normalization preserves the backoff class');
            const oldLocal=localRenewal(`claude-signin:legacy@example.test:${index}`);
            const oldRun=run();
            await reply(oldLocal.request_id,body,oldRun.source);
            const localResult=communication.externalGet('signin-renewal',oldLocal.request_id).result;
            assert.equal(localResult.replyBody,safe);
            assert.equal(localResult.text,safe);
            assert.doesNotMatch(JSON.stringify(localResult),/private\.example|secret-value/);
            db.query("UPDATE turns SET status='done' WHERE id=?").run(oldRun.id);
            const oldPeer=`legacy-peer-${index}`;
            originRenewal(oldPeer);
            const accepted=origin.receiveReply(oldPeer,{...peerWire,eventId:`event-${oldPeer}`,text:body,replyBody:body,renewalDiagnostic:undefined});
            assert.equal(accepted.recorded,'recorded');
            const remoteResult=originResult(oldPeer);
            assert.equal(remoteResult.replyBody,safe);
            assert.equal(remoteResult.text,safe);
            assert.doesNotMatch(JSON.stringify(remoteResult),/private\.example|secret-value/);
        }
        await writeFile(capture,'#!/bin/sh\nexec /bin/sleep 5\n',{mode:0o700});
        const {boundRenewalDiagnostic,readRenewalDesktop,renewalDiagnostic}=await import('../src/signin-renewal-diagnostic');
        const identity={requestId:peerId,inputId:peerRun.source.input_id,runId:peerRun.source.run_id,observedAt:new Date().toISOString()};
        assert.equal(boundRenewalDiagnostic(peerReply.renewalDiagnostic,'entrance-blocked',{...identity,runId:'other-run'}),undefined);
        assert.equal(renewalDiagnostic(accountsError,{screenLocked:'unlocked'},identity).screenLocked,'unlocked');
        assert.equal(renewalDiagnostic(accountsError,{screenLocked:0},identity).screenLocked,'unknown');
        assert.equal(sanitizePreauthError('PREAUTH_ENTRANCE_BLOCKED: https://example.test/credential'), 'PREAUTH_ENTRANCE_BLOCKED: No recognized safe error detail.');
        const began=performance.now();
        assert.equal(await readRenewalDesktop(),null);
        assert.ok(performance.now()-began<3_000,'The hung helper must be killed by the probe deadline');
        console.log(JSON.stringify({fixture:'renewal-diagnostic',local:true,peer:true,unavailable:true,exactRetry:true,
            concurrentProbe:true,sanitized:true,typedPrecedence:true,statusIsolation:true,lockEnum:true,timeout:true,
            legacyBackoffClass:true,legacyLocalAndPeerSanitized:true,copiedUrlCannotDiagnoseTimeout:true}));
    } finally { communication.stop(); }
}
