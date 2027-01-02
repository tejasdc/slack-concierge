import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTapbacks } from '../src/messages-tapbacks';
import { readCarrierCounts } from '../src/messages-carrier-counts';

const carrierSource = new Database(':memory:');
try {
  // Deliberately omit all private columns and use a case-insensitive service column.
  carrierSource.exec(`
    CREATE TABLE message(service TEXT COLLATE NOCASE, is_from_me);
    INSERT INTO message VALUES ('SMS', 0), ('SMS', 0), ('RCS', 1),
      ('sms', 1), ('RCS ', 0), ('SMS' || char(0), 1), ('iMessage', 1),
      ('RCS', '0'), ('RCS', 0.0), ('SMS', 2), ('SMS', NULL);
  `);
  assert.deepEqual(readCarrierCounts(carrierSource), {
    SMS: { incoming: 2, outgoing: 0 },
    RCS: { incoming: 0, outgoing: 1 },
  });
} finally {
  carrierSource.close();
}

{
  using db = new Database(':memory:');
  db.exec(`
    CREATE TABLE message(guid TEXT, associated_message_guid TEXT, associated_message_type INTEGER,
      date INTEGER, is_from_me INTEGER);
    CREATE TABLE chat_message_join(chat_id INTEGER, message_id INTEGER);
  `);
  const original = '8ABC0B20-9497-4B30-9A02-63E5BCE10C01';
  const unshown = '8ABC0B20-9497-4B30-9A02-63E5BCE10C02';
  const base = 900_000_000;
  const nanos = BigInt(base) * 1_000_000_000n;
  function event(id: string, target: string, type: number, date: number | bigint,
    { chat = 1, mine = 1 } = {}) {
    const row = db.query('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(id, target, type, date, mine);
    db.query('INSERT INTO chat_message_join VALUES (?, ?)').run(chat, row.lastInsertRowid);
  }
  event('like', `p:0/${original}`, 2001, base);
  event('replace', `p:0/${original}`, 2000, nanos + 1n);
  event('old removal', `p:0/${original}`, 3001, nanos + 2n);
  event('part one', `p:1/${original}`, 2001, nanos + 2n);
  event('part one withdrawal', `p:1/${original}`, 3001, nanos + 2n);
  event('other chat', `p:0/${original}`, 3000, nanos + 3n, { chat: 2 });
  event('other actor', `p:0/${original}`, 3000, nanos + 3n, { mine: 0 });
  event('future', `p:0/${original}`, 3000, base + 2);
  event('hidden', `p:0/${unshown}`, 2001, base);
  event('emoji', `p:2/${original}`, 2006, base);
  event('bad link', 'invalid', 2001, base);
  event('without date', `bp:${original}`, 2000, 0);
  const timeExpression = 'CASE WHEN m.date > 1000000000000 THEN m.date / 1000000000.0 WHEN m.date > 0 THEN m.date END';
  const reads = readTapbacks(db, 1, base, base + 2, new Set([original.toLowerCase()]), timeExpression);
  assert.equal(reads.supported, true);
  assert.equal(reads.unlinked, 1);
  assert.deepEqual([...reads.bySource.keys()], [original.toLowerCase()]);
  const states = reads.bySource.get(original.toLowerCase())!;
  assert.deepEqual([...states].map(([part, { id, state, kind }]) => [part, id, state, kind]), [
    ['0', 'replace', 'present', 'love'],
    ['2', 'emoji', 'unknown', null],
    ['1', 'part one withdrawal', 'withdrawn', 'like'],
    ['message', 'without date', 'unknown', null],
  ]);
  assert.equal(states.get('message')?.at, null);
}

{
  using db = new Database(':memory:');
  db.exec('CREATE TABLE message (guid TEXT)');
  const reads = readTapbacks(db, 1, 0, 1, new Set(), 'm.date');
  assert.equal(reads.supported, false);
  assert.equal(reads.bySource.size, 0);
}

// One dispatcher can run against a different helper generation. An unsupported
// option must never reach the older reader as a data read.
const helpers = mkdtempSync(join(tmpdir(), 'messages-tapbacks-fixture-'));
try {
  const scripts = join(helpers, 'scripts');
  mkdirSync(scripts);
  writeFileSync(join(scripts, 'router-sessions.js'), '');
  const reader = join(scripts, 'messages-read.js');
  const dispatcher = join(import.meta.dir, '../../systemd/router-actions.sh');
  const env = { ...process.env, CONCIERGE_ROUTER_BOT_DIR: helpers };
  const run = (...args: string[]) => Bun.spawnSync(['bash', dispatcher, ...args], { env });
  writeFileSync(reader, `
    if (process.argv.includes('--help')) console.log('messages --chat-guid <guid>');
    else console.log('fixture transcript');
  `);
  for (const mode of [['messages', '--tapbacks'], ['messages-tapbacks']]) {
    const result = run(...mode, '--chat-guid', 'any;-;fixture', '--from', '2026-12-01', '--before', '2026-12-02');
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout.toString(), '');
    assert.match(result.stderr.toString(), /MESSAGES_TAPBACKS_UNAVAILABLE/);
  }
  assert.equal(run('messages', '--days', '1').stdout.toString().trim(), 'fixture transcript');
  const unavailable = run('messages-carrier-counts');
  assert.equal(unavailable.exitCode, 2);
  assert.equal(unavailable.stdout.toString(), '');
  assert.match(unavailable.stderr.toString(), /MESSAGES_CARRIER_COUNTS_UNAVAILABLE/);
  const extra = run('messages-carrier-counts', '--days', '1');
  assert.equal(extra.exitCode, 2);
  assert.equal(extra.stdout.toString(), '');
  assert.match(extra.stderr.toString(), /MESSAGES_CARRIER_COUNTS_TAKES_NO_ARGUMENTS/);
  writeFileSync(reader, `
    if (process.argv.includes('--help')) console.log('messages --tapbacks --chat-guid <guid>\\nmessages-carrier-counts (no arguments)');
    else console.log(JSON.stringify(process.argv.slice(2)));
  `);
  const exactWindow = ['--chat-guid', 'any;-;fixture', '--from', '2026-12-01', '--before', '2026-12-02'];
  const result = run('messages-tapbacks', ...exactWindow);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout.toString()), ['--tapbacks', ...exactWindow]);
  const carrier = run('messages-carrier-counts');
  assert.equal(carrier.exitCode, 0);
  assert.deepEqual(JSON.parse(carrier.stdout.toString()), ['--carrier-counts']);
} finally {
  rmSync(helpers, { recursive: true, force: true });
}

console.log('Scoped Messages Tapback fixture passed');
