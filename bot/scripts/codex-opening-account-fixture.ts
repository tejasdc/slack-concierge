import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ProviderAuthRefreshResult} from '../src/session-execution-host';
import type {QueuedTurnClaimRow} from '../src/state';
import {CODEX_SWITCH_RECEIPT_TEST_AUTHORIZATION} from '../src/test-authorizations';

const scratch = mkdtempSync(join(tmpdir(), 'concierge-codex-opening-'));
const runner = 'fixture-runner';
const instanceId = 'opening-account-fixture';
const active = 'active@example.test';
const preferred = 'preferred@example.test';
process.env.CONCIERGE_STATE_DIR = scratch;
process.env.CONCIERGE_STATE_DB = join(scratch, 'state.db');
process.env.CONCIERGE_CAPTURE_STATE_DIR = join(scratch, 'capture');
process.env.CONCIERGE_TEST_MODE = '1';
process.env.CONCIERGE_TEST_AUTHORIZATION = CODEX_SWITCH_RECEIPT_TEST_AUTHORIZATION;
process.env.CONCIERGE_CODEX_RUNNER = runner;

const {db, claimNextQueuedTurn, holdCodexAdmission} = await import('../src/state');
const {createNativeSession, retainSessionInput, enqueueSessionInput} = await import('../src/session-inputs');
const {accountUsageTable} = await import('../src/provider-usage-tables');
const {setRunnerAccountInUse} = await import('../src/provider-accounts');
const {SessionExecutionHost} = await import('../src/session-execution-host');

// Use the real opening boundary and claims, substituting only the mutating daemon switch.
// Creating a full host would start unrelated account upkeep and history workers.
const host = Object.create(SessionExecutionHost.prototype) as {
  options: {instanceId: string};
  putCodexAccountInUse: (account: string) => Promise<ProviderAuthRefreshResult>;
  prepareOpeningCodexAccount: (claim: QueuedTurnClaimRow, named: string|null, model: string, runner: string) => Promise<unknown>;
};
host.options = {instanceId};
const switches: string[] = [];
const busy = 'Another Codex client was active at the switch boundary.';
let switchAccount = async (): Promise<ProviderAuthRefreshResult> => ({status: 'completed'});
host.putCodexAccountInUse = async account => {
  switches.push(account);
  return switchAccount();
};

function allowance(activeUsed = 62, activeSource = Date.now()) {
  const observedAt = new Date().toISOString();
  const resetsAt = new Date(Date.now() + 86_400_000).toISOString();
  const windows = (usedPercent: number) => [{name: 'Weekly', durationMinutes: 10_080, usedPercent, resetsAt}];
  const usage = {observedAt, sourceRunner: runner, problem: null, accounts: [
    {label: active, current: true, readAt: new Date(activeSource).toISOString(), windows: windows(activeUsed)},
    {label: preferred, current: false, readAt: observedAt, windows: windows(0)},
  ]};
  db.query(`INSERT OR REPLACE INTO ${accountUsageTable('codex')}(provider,observed_at,usage_json) VALUES ('codex',?,?)`)
    .run(observedAt, JSON.stringify(usage));
}

function claim(title: string) {
  const session = createNativeSession('codex', {title});
  const input = retainSessionInput({sessionId: session.id, scope: instanceId, actionId: title, kind: 'input',
    origin: 'agent', payload: {text: title}}).input;
  const enqueued = enqueueSessionInput(input.id);
  const selected = claimNextQueuedTurn(instanceId);
  assert.ok(selected);
  assert.equal(selected.turn_id, enqueued.turn_id);
  return {input, selected};
}

const prepare = (turn: ReturnType<typeof claim>, named: string|null = null) =>
  host.prepareOpeningCodexAccount(turn.selected, named, 'gpt-6-luna', runner);
const finish = (turn: ReturnType<typeof claim>) =>
  db.query("UPDATE turns SET status='done' WHERE id=?").run(turn.selected.turn_id);
const expectQueued = (turn: ReturnType<typeof claim>) =>
  assert.deepEqual(db.query('SELECT status,accepted_input_id,provider_admission_intended_at FROM turns WHERE id=?')
    .get(turn.selected.turn_id), {status: 'queued', accepted_input_id: turn.input.id, provider_admission_intended_at: null});

try {
  setRunnerAccountInUse('codex', {id: 'fixture-active', label: active});
  allowance();
  const running = claim('Other Codex work is running');
  const unnamed = claim('Unnamed opening during other work');
  assert.deepEqual(await prepare(unnamed), {account: active, home: null});
  assert.deepEqual(switches, []);
  finish(unnamed);

  const named = claim('Opening pinned to the inactive account');
  assert.equal(await prepare(named, preferred), 'queued');
  expectQueued(named);
  finish(named);

  for (const [title, used, readAt] of [
    ['Active allowance is exhausted', 100, Date.now()],
    ['Active allowance is stale', 62, Date.now() - 3_600_000],
  ] as const) {
    allowance(used, readAt);
    const turn = claim(title);
    assert.equal(await prepare(turn), 'queued');
    expectQueued(turn);
    finish(turn);
  }
  assert.deepEqual(switches, []);
  finish(running);

  allowance();
  const idle = claim('Idle opening can switch to the forecast account');
  assert.deepEqual(await prepare(idle), {account: preferred, home: null});
  assert.deepEqual(switches, [preferred]);
  finish(idle);

  switchAccount = async () => ({status: 'failed', activation: {status: 'deferred', detail: busy}});
  const lateBusy = claim('Runner confirms switch was deferred without changing the login');
  assert.deepEqual(await prepare(lateBusy), {account: active, home: null});
  finish(lateBusy);

  const switchHolder = 'codex:runner-activation:fixture-runner:unresolved';
  switchAccount = async () => {
    holdCodexAdmission(switchHolder, true, {kind: 'runner-activation', runner, account: preferred, operationId: 'unresolved'});
    return {status: 'failed', activation: {status: 'deferred', detail: 'The exact switch remains unresolved.'}};
  };
  const uncertain = claim('Unresolved switch cannot use the old account');
  assert.equal(await prepare(uncertain), 'queued');
  expectQueued(uncertain);
  assert.equal(claimNextQueuedTurn(instanceId), null);
  holdCodexAdmission(switchHolder, false);
  finish(uncertain);

  const stopped = claim('Stop arrives while the switch is being assessed');
  switchAccount = async () => {
    db.query('UPDATE turns SET stop_requested_at=CURRENT_TIMESTAMP WHERE id=?').run(stopped.selected.turn_id);
    return {status: 'failed', activation: {status: 'deferred', detail: busy}};
  };
  assert.equal(await prepare(stopped), 'stopped');
  assert.deepEqual(db.query('SELECT status,provider_admission_intended_at FROM turns WHERE id=?')
    .get(stopped.selected.turn_id), {status: 'cancelled', provider_admission_intended_at: null});
  switchAccount = async () => ({status: 'failed', detail: 'The switch failed.', activation: {status: 'failed', detail: 'Failure'}});
  // 2027-01-01: the runner refused every switch to the forecast's account and each new Codex
  // session failed before starting. A terminal failed switch leaves the previous login in place,
  // so an unnamed opening starts there and the refused account is skipped while it cools down.
  const failed = claim('Failed switch starts on the account in use');
  const before = switches.length;
  assert.deepEqual(await prepare(failed), {account: active, home: null});
  assert.equal(switches.length, before + 1);
  finish(failed);
  const afterRefusal = claim('A refused account is not tried again at once');
  assert.deepEqual(await prepare(afterRefusal), {account: active, home: null});
  assert.equal(switches.length, before + 1);
  finish(afterRefusal);
  const namedFailed = claim('A named account stays strict after a failed switch');
  await assert.rejects(prepare(namedFailed, preferred), /could not verify|switch failed/);
  finish(namedFailed);

  console.log('Codex opening-account acceptance passed.');
} finally {
  db.close();
  rmSync(scratch, {recursive: true, force: true});
}
