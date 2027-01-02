import type { Database } from 'bun:sqlite';

type DirectionCounts = { incoming: number; outgoing: number };
type CarrierCounts = { SMS: DirectionCounts; RCS: DirectionCounts };

export function readCarrierCounts(database: Database): CarrierCounts {
  const counts: CarrierCounts = {
    SMS: { incoming: 0, outgoing: 0 },
    RCS: { incoming: 0, outgoing: 0 },
  };
  const rows = database.query<{ service: keyof CarrierCounts; is_from_me: 0 | 1; count: number }, []>(`
    SELECT service, is_from_me, count(*) AS count
    FROM message
    WHERE service COLLATE BINARY IN ('SMS', 'RCS')
      AND typeof(is_from_me) = 'integer'
      AND is_from_me IN (0, 1)
    GROUP BY service COLLATE BINARY, is_from_me
  `).all();
  for (const row of rows) {
    const direction = row.is_from_me === 0 ? 'incoming' : 'outgoing';
    counts[row.service][direction] = row.count;
  }
  return counts;
}
