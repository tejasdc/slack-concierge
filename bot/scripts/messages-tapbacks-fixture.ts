import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { readTapbacks } from '../src/messages-tapbacks';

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

console.log('Scoped Messages Tapback fixture passed');
