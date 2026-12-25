import type { Database } from "bun:sqlite";

type ForeignKey = { table: string };
type ParentKey = { name: string; definition: string };

export const legacySlackClaimsMigration = "legacy-slack-input-claims-v1";
export const legacyTurnRetryMigration = "legacy-turn-retryable-v1";

export function migrationForeignKeys(db: Database) {
  const tables = db.query("SELECT name, rootpage FROM sqlite_schema WHERE type='table' AND rootpage>0")
    .all() as {name: string; rootpage: number}[];
  return new Map(tables.map(({name, rootpage}) => {
    const keys = db.query("SELECT * FROM pragma_foreign_key_list(?)").all(name) as ForeignKey[];
    const uniqueKeys = db.query(`
      SELECT indexes.name, coalesce(schema.sql, '') AS definition
      FROM pragma_index_list(?) AS indexes
      JOIN sqlite_schema AS schema ON schema.name=indexes.name AND schema.type='index'
      WHERE indexes."unique" AND NOT indexes.partial
    `).all(name) as ParentKey[];
    const primaryKey = db.query('SELECT name, type FROM pragma_table_info(?) WHERE pk ORDER BY pk').all(name);
    return [name.toLowerCase(), {name, rootpage, keys, uniqueKeys, primaryKey}];
  }));
}

export function checkMigrationForeignKeys(db: Database, before: ReturnType<typeof migrationForeignKeys>) {
  // DML (including trigger effects) is enforced by SQLite with foreign_keys ON throughout
  // the outer transaction. The catalog check covers existing rows whose relationship changed.
  if (!(db.query("PRAGMA foreign_keys").get() as {foreign_keys: number}).foreign_keys)
    throw new Error("Offline migration requires active SQLite foreign-key enforcement");
  const after = migrationForeignKeys(db);
  const oldParentChanged = (key: ForeignKey) => {
    const name = key.table.toLowerCase();
    const old = before.get(name);
    const current = after.get(name);
    if (!old) return Boolean(current);
    return Boolean(old && (!current || old.rootpage !== current.rootpage
      || JSON.stringify(old.primaryKey) !== JSON.stringify(current.primaryKey)
      || old.uniqueKeys.some(index => !current.uniqueKeys.some(candidate =>
        candidate.name === index.name && candidate.definition === index.definition))));
  };
  for (const [name, table] of after) {
    if (!table.keys.length) continue;
    const old = before.get(name);
    if (old?.rootpage === table.rootpage && JSON.stringify(old.keys) === JSON.stringify(table.keys)
      && !table.keys.some(oldParentChanged)) continue;
    const violation = db.query("SELECT * FROM pragma_foreign_key_check(?) LIMIT 1").get(table.name);
    if (violation) throw new Error(`SQLite foreign_key_check(${table.name}) failed: ${JSON.stringify(violation)}`);
  }
}
