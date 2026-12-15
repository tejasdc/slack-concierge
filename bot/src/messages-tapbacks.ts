import type { Database } from 'bun:sqlite';
import { ledgerRows } from './ledger-rows';

type TapbackRow = {
  id: string | null;
  associationId: string | null;
  type: number;
  at: number | null;
  sec: number | null;
  nanos: number | null;
  sequence: number;
};

type Tapback = {
  id: string | null;
  associationId: string | null;
  at: number | null;
  part: string;
  state: 'present' | 'withdrawn' | 'unknown';
  kind: 'love' | 'like' | null;
};

function target(associationId: string | null) {
  // Keep attachment parts distinct. The balloon and unprefixed forms refer to the whole message.
  const match = /^(?:(?:p:(\d+)\/)|bp:)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(associationId ?? '');
  return match ? { id: match[2]!.toLowerCase(), part: match[1] ?? 'message' } : null;
}

// Love and Like are explicit positive signals. Other classic Tapbacks can replace them.
const affirmative = new Map([[0, 'love'], [1, 'like']] as const);

export function readTapbacks(database: Database, chatId: number, since: number, before: number,
  sourceIds: ReadonlySet<string>, timeExpression: string) {
  const bySource = new Map<string, Map<string, Tapback>>();
  const active = new Map<string, number>();
  let unlinked = 0;
  const columns = database.query<{ name: string }, []>('PRAGMA table_info(message)').all();
  if (!columns.some(column => column.name === 'associated_message_guid')) {
    return { bySource, unlinked, supported: false };
  }

  // Normalize legacy whole-second rows and newer nanosecond rows without a floating-point
  // sort. ROWID is the final native tie-breaker. Undated events sort last and poison the part.
  for (const row of ledgerRows<TapbackRow>(database, `
    SELECT m.guid AS id, m.associated_message_guid AS associationId, m.associated_message_type AS type,
      (${timeExpression}) AS at,
      CASE WHEN m.date > 1000000000000 THEN m.date / 1000000000 ELSE m.date END AS sec,
      CASE WHEN m.date > 1000000000000 THEN m.date % 1000000000 ELSE 0 END AS nanos,
      m.ROWID AS sequence
    FROM message m
    WHERE m.is_from_me = 1 AND m.associated_message_type >= 2000 AND m.associated_message_type < 4000
      AND m.ROWID IN (SELECT j.message_id FROM chat_message_join j WHERE j.chat_id = ?)
      AND ((${timeExpression}) IS NULL
           OR (m.date > 1000000000000 AND m.date >= ? * 1000000000 AND m.date < ? * 1000000000)
           OR (m.date <= 1000000000000 AND m.date >= ? AND m.date < ?))
    ORDER BY at IS NULL, sec, nanos, sequence`, chatId, since, before, since, before)) {
    const source = target(row.associationId);
    if (!source) {
      unlinked++;
      continue;
    }
    if (!sourceIds.has(source.id)) continue;

    const states = bySource.get(source.id) ?? new Map<string, Tapback>();
    bySource.set(source.id, states);
    const key = `${source.id}/${source.part}`;
    const previous = states.get(source.part);
    const removed = row.type >= 3000;
    const kindNumber = row.type - (removed ? 3000 : 2000);
    const kind = kindNumber === 0 || kindNumber === 1 ? affirmative.get(kindNumber)! : null;
    const evidence = { id: row.id, associationId: row.associationId, at: row.at, part: source.part };
    if (row.at === null || !row.id || kindNumber > 5) {
      active.delete(key);
      states.set(source.part, { ...evidence, state: 'unknown', kind: null });
    } else if (!removed) {
      active.set(key, kindNumber);
      if (kind) {
        states.set(source.part, { ...evidence, state: 'present', kind });
      } else if (previous?.state === 'present') {
        states.set(source.part, { ...evidence, state: 'withdrawn', kind: previous.kind });
      } else if (previous?.state === 'unknown') {
        states.delete(source.part);
      }
    } else if (active.get(key) === kindNumber || !active.has(key)) {
      if (kind && previous?.state !== 'unknown') {
        states.set(source.part, { ...evidence, state: 'withdrawn', kind });
      }
      active.delete(key);
    }
  }
  return { bySource, unlinked, supported: true };
}
