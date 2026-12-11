#!/usr/bin/env bun
import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { awaitingOutside, observedDatabase, observeStorageOperation, storageObservationFailures, withStorageReadBudget,StorageReadBudgetError,type StorageWork } from '../src/storage-observation';
import { ledgerRows } from '../src/ledger-rows';
import { startStorageIntervals, takeStorageInterval, observeSynchronousStorage } from '../src/storage-interval';
import { postsForRequestSql } from '../src/request-posts-sql';

// No application state import: the fixture owns its database and has no production path.
const raw = new Database(':memory:');
const db = observedDatabase(raw);
try {
  db.exec('CREATE TABLE facts(id INTEGER PRIMARY KEY, text TEXT)');
  db.query('INSERT INTO facts VALUES (?, ?)').run(1, 'é');
  db.query('INSERT INTO facts VALUES (?, ?)').run(2, 'second');
  let snapshot: StorageWork | undefined;
  observeStorageOperation('read', () => {
    assert.deepEqual(db.query('SELECT * FROM facts ORDER BY id').all(), [{id:1,text:'é'},{id:2,text:'second'}]);
    assert.equal((db.query('SELECT text FROM facts WHERE id=?').get(1) as any).text, 'é');
  }, value => { snapshot = value; });
  assert.equal(snapshot!.db_calls, 2);
  assert.equal(snapshot!.db_rows, 3);
  assert.equal(snapshot!.db_result_bytes, 26);
  assert.match(snapshot!.db_slowest_fingerprint!, /^[a-f0-9]{16}$/);
  const budget={maxCalls:3,maxRows:3,maxResultBytes:100};
  const bounded=(read:()=>unknown)=>observeStorageOperation('bounded',()=>withStorageReadBudget(budget,read),()=>{});
  assert.throws(()=>bounded(()=>db.query('SELECT * FROM facts').all()),StorageReadBudgetError);
  assert.throws(()=>bounded(()=>db.query('DELETE FROM facts').run()),StorageReadBudgetError);
  assert.throws(()=>bounded(()=>{for(let i=0;i<4;i++)db.query('SELECT id FROM facts WHERE id=1').get();}),StorageReadBudgetError);
  assert.equal((bounded(()=>db.query('SELECT * FROM facts ORDER BY id LIMIT ?').all(2)) as any[]).length,2);

  // An early exit still goes through the canonical finalizing iterator.
  observeStorageOperation('iteration', () => {
    for (const row of ledgerRows<{id:number}>(db, 'SELECT id FROM facts')) { assert.equal(row.id, 1); break; }
  }, value => { snapshot = value; });
  assert.equal(snapshot!.db_calls, 1);
  assert.equal(snapshot!.db_rows, 1);
  db.transaction(() => db.query('INSERT INTO facts VALUES (?, ?)').run(3, 'third')).immediate();

  const failure = new Error('operation failed');
  assert.throws(() => observeStorageOperation('failure', () => { throw failure; }, () => {}), error => error === failure);
  observeStorageOperation('query-failure', () => {
    assert.throws(() => db.query('INSERT INTO facts VALUES (?, ?)').run(1, 'duplicate'));
  }, value => { snapshot = value; });
  assert.equal(snapshot!.db_errors, 1);

  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const isolated: StorageWork[] = [];
  const first = observeStorageOperation('first', async () => {
    db.query('SELECT id FROM facts WHERE id=1').get();
    await barrier;
    db.query('SELECT id FROM facts WHERE id=2').get();
  }, value => { isolated[0] = value; });
  await observeStorageOperation('second', async () => {
    db.query('SELECT id FROM facts').all();
    release();
  }, value => { isolated[1] = value; });
  await first;
  assert.equal(isolated[0]!.db_calls, 2);
  assert.equal(isolated[1]!.db_calls, 1);
  assert.equal(isolated[0]!.db_rows, 2);
  assert.equal(isolated[1]!.db_rows, 3);

  // Waits on another process overlap: a search fans its archive retention proofs out to
  // Thinkering together. The request was away for as long as at least one wait was pending,
  // so overlapping waits, side by side or nested, count once as their union and waits that
  // follow one another add up. Counting only the first sibling read a 29 s proof beside a
  // 3 s one as 26 s of owner slowness (work-flow supervisor incident fa772103, 2026-10-15).
  const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  let waited: StorageWork | undefined;
  const waitingBegan = performance.now();
  await observeStorageOperation('waits', async () => {
    await Promise.all([
      awaitingOutside(() => pause(20)),
      awaitingOutside(() => pause(120)),
      awaitingOutside(() => awaitingOutside(() => pause(60))),
    ]);
    await awaitingOutside(() => pause(40));
  }, value => { waited = value; });
  const waitingWall = performance.now() - waitingBegan;
  assert.ok(waited!.awaited_ms >= 150, `overlapping waits counted as their union, then the next one added: ${waited!.awaited_ms} ms`);
  assert.ok(waited!.awaited_ms <= waitingWall + 1, `awaited never exceeds wall time: ${waited!.awaited_ms} of ${waitingWall} ms`);

  // A search's read runs in the archive reader, another process, and queues behind its other
  // reads. Four searches queued up to 2.5 s each there and were counted as slow owner requests
  // with nothing awaited (work-flow supervisor incident 6ca7d85f, 2026-11-24), so the owner's
  // call to that reader must stay inside the outside-wait accounting.
  const ownerSource = readFileSync(join(import.meta.dir, '..', 'src', 'session-owner.ts'), 'utf8');
  const searchRead = ownerSource.indexOf("fetch('http://localhost/internal/session-search'");
  assert.ok(searchRead > 0, 'the owner still reads search through the archive reader');
  const readDeclared = ownerSource.lastIndexOf('const read=', searchRead);
  assert.ok(readDeclared > 0 && ownerSource.slice(readDeclared, searchRead).includes('awaitingOutside(async()=>{'),
    'the search read is awaited as outside work');
  // A read that timed out was rerun on the owner loop and froze every page for 153 s
  // (2026-12-11 07:11 UTC). The owner's search entrance answers from the reader or refuses.
  const ownerSearch = ownerSource.slice(readDeclared, ownerSource.indexOf('async searchRead(', searchRead));
  assert.ok(!ownerSearch.includes('this.localSearch('), 'the owner never runs a session search on its own loop');

  // Embeddings come from the embedding engine, another process. The first requirements read after
  // his taste profile changed waited 10.4 s for it with no loop lag and no ledger call, and was
  // counted as a slow owner request (work-flow supervisor incident 3f1fe8b4, 2026-11-29), so every
  // embedding a request can wait for must stay inside the outside-wait accounting.
  const meaningSource = readFileSync(join(import.meta.dir, '..', 'src', 'meaning-index.ts'), 'utf8');
  const indexClass = meaningSource.slice(meaningSource.indexOf('export class MeaningIndex'));
  for (const method of ['async search(', 'async questionVector(', 'async documentVectors(']) {
    const from = indexClass.indexOf(method);
    assert.ok(from > 0, `the meaning index still has ${method}`);
    const body = indexClass.slice(from, indexClass.indexOf('\n  }\n', from));
    const embeds = body.split('.embed(').length - 1;
    assert.ok(embeds > 0, `${method} still asks the embedding engine`);
    assert.equal(body.split(/awaitingOutside\((?:async)?\(\)=>/).length - 1, embeds, `${method} awaits the embedding engine as outside work`);
  }

  const failures = storageObservationFailures();
  assert.equal(observeStorageOperation('sink-failure', () => 42, () => { throw new Error('sink down'); }), 42);
  assert.equal(storageObservationFailures(), failures + 1);

  // The same observation boundary must see background calls and the transaction's finish,
  // without an HTTP scope, without counting nested work twice, and without changing rollback.
  startStorageIntervals();
  const begin = performance.now();
  db.transaction(() => {
    db.query('SELECT id FROM facts WHERE id=1').get();
    observeSynchronousStorage('statement', () => '0123456789abcdef', () => Bun.sleepSync(30));
  }).immediate();
  const wall = performance.now() - begin;
  const occupied = takeStorageInterval();
  assert.equal(occupied.transactions, 1);
  assert.ok(occupied.occupied_ms >= 30 && occupied.occupied_ms <= wall + 1);
  assert.equal(occupied.slowest?.kind, 'transaction');
  assert.ok(occupied.slowest!.stack.length <= 8);
  assert.ok(occupied.slowest!.phases!.callback_ms >= 30);
  assert.ok(occupied.slowest!.phases!.slowest_statement_ms >= 30);
  assert.equal(occupied.slowest!.phases!.slowest_statement_fingerprint, '0123456789abcdef');
  assert.ok(occupied.slowest!.phases!.before_callback_ms >= 0);
  assert.ok(occupied.slowest!.phases!.after_callback_ms >= 0);
  db.transaction(() => db.transaction(() =>
    observeSynchronousStorage('statement', () => 'fedcba9876543210', () => Bun.sleepSync(30)))())();
  assert.equal(takeStorageInterval().slowest?.phases?.slowest_statement_fingerprint, 'fedcba9876543210');
  assert.equal(takeStorageInterval().calls, 0);
  db.query('SELECT id FROM facts WHERE id=1').get();
  assert.ok(takeStorageInterval().calls >= 1);
  assert.throws(() => db.transaction(() => {
    db.query('INSERT INTO facts VALUES (?, ?)').run(5, 'rollback');
    throw failure;
  }).exclusive(), error => error === failure);
  assert.equal(db.query('SELECT id FROM facts WHERE id=5').get(), null);
  // The accepting connection's exceptional outer boundary must refuse further
  // durability work if Bun cannot establish that cleanup closed the transaction.
  const uncertain = new Error('transaction cleanup uncertain');
  const unresolved = new Proxy(raw, { get(target, property) {
    if (property === 'inTransaction') return true;
    if (property === 'transaction') return () => () => { throw failure; };
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }}) as Database;
  const guarded = observedDatabase(unresolved, () => { throw uncertain; });
  assert.throws(() => guarded.transaction(() => {})(), error => error === uncertain);
  let falseAlarm = 0;
  const nested = observedDatabase(raw, () => { falseAlarm++; throw uncertain; });
  nested.transaction(() => {
    assert.throws(() => nested.transaction(() => { throw failure; })(), error => error === failure);
    nested.query('SELECT id FROM facts WHERE id=1').get();
  })();
  assert.equal(falseAlarm, 0);
  takeStorageInterval();
  assert.equal(observeSynchronousStorage('statement', () => { throw failure; }, () => { Bun.sleepSync(30); return 42; }), 42);
  assert.equal(takeStorageInterval().observation_failures, 1);

  // Representative large content detects instrumentation that copies whole result payloads.
  const payload = 'x'.repeat(8 * 1024 * 1024);
  db.query('INSERT INTO facts VALUES (?, ?)').run(4, payload);
  let rawMs = 0, observedMs = 0;
  for (let i = 0; i < 10; i++) {
    let start = performance.now();
    raw.query('SELECT text FROM facts WHERE id=4').get();
    rawMs += performance.now() - start;
    start = performance.now();
    observeStorageOperation('large', () => db.query('SELECT text FROM facts WHERE id=4').get(), value => { snapshot = value; });
    observedMs += performance.now() - start;
  }
  assert.equal(snapshot!.db_result_bytes, payload.length);
  console.log(JSON.stringify({check:'storage-observation',status:'passed',large_bytes:payload.length,
    raw_mean_ms:rawMs/10,observed_mean_ms:observedMs/10}));
} finally { db.close(true); }

// A changed Inbox request asks which posts answered it. That lookup must read posts only, however
// many other events the ledger holds: on 2026-11-24 it scanned every event for each such change.
{
  const schema = readFileSync(join(import.meta.dir, '../src/session-schema.ts'), 'utf8');
  const postIndex = schema.match(/CREATE INDEX IF NOT EXISTS session_owner_events_session_kind ON [^;]+;/)?.[0];
  assert.ok(postIndex, 'the session/kind index the request-post lookup walks is gone from the ledger schema');
  for (const unrelated of [100, 10_000]) {
    const events = new Database(':memory:');
    try {
      events.exec(`CREATE TABLE sessions(id INTEGER PRIMARY KEY);
        CREATE TABLE session_owner_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,session_id INTEGER NOT NULL,
          input_id TEXT,turn_id INTEGER,kind TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        ${postIndex}
        INSERT INTO sessions(id) VALUES(1),(2),(3);`);
      const add = events.query('INSERT INTO session_owner_events(event_id,session_id,input_id,kind,payload_json) VALUES(?,?,?,?,?)');
      events.transaction(() => {
        for (let n = 0; n < unrelated; n++) add.run(`message-${n}`, 1 + n % 3, null, 'message', '{"requestId":"wanted"}');
        add.run('post-other', 1, 'input-other', 'post', '{"requestId":"other"}');
        add.run('post-late', 3, 'input-late', 'post', '{"requestId":"wanted"}');
        add.run('post-later', 2, 'input-later', 'post', '{"requestId":"wanted"}');
        add.run('post-plain', 2, 'input-plain', 'post', '{}');
      })();
      const plan = events.query(`EXPLAIN QUERY PLAN ${postsForRequestSql}`).all('wanted') as {detail:string}[];
      assert.ok(plan.some(row => row.detail.includes('SEARCH event USING INDEX session_owner_events_session_kind')), JSON.stringify(plan));
      assert.ok(plan.every(row => !row.detail.startsWith('SCAN event')), JSON.stringify(plan));
      let work: StorageWork | undefined;
      const observed = observedDatabase(events);
      const posts = observeStorageOperation('request-posts', () => observed.query(postsForRequestSql).all('wanted'), value => { work = value; }) as {messageId:string;inputId:string;sessionId:number}[];
      assert.deepEqual(posts.map(post => [post.messageId, post.inputId, post.sessionId]), [['post-late', 'input-late', 3], ['post-later', 'input-later', 2]]);
      assert.equal(work!.db_calls, 1);
    } finally { events.close(); }
  }
  console.log(JSON.stringify({check:'request-posts-read-posts-only',status:'passed'}));
}
