import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { checkMigrationForeignKeys, migrationForeignKeys } from "../src/migration-check-scope";
import { compareMigrationTable, migrationTableShape } from "../src/migration-table-schema";
import { ledgerWriteResults } from "../src/ledger-write-results";

const db = ledgerWriteResults(new Database(":memory:"));
db.exec(`
  CREATE TABLE parent(id INTEGER PRIMARY KEY);
  CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
  INSERT INTO child VALUES (1, 999);
  PRAGMA foreign_keys=ON;
`);

const before = migrationForeignKeys(db);
db.exec(`
  CREATE INDEX child_parent ON child(parent_id);
  CREATE TRIGGER child_guard BEFORE INSERT ON child BEGIN SELECT 1; END;
`);
// This pre-existing orphan would fail if either additive object made the gate scan the child.
assert.doesNotThrow(() => checkMigrationForeignKeys(db, before));
assert.throws(() => db.exec("INSERT INTO child VALUES (2, 999)"), /FOREIGN KEY/i);

// A new relationship or a replaced parent must check the child, never the parent alone.
db.exec("ALTER TABLE child ADD COLUMN other_parent INTEGER REFERENCES parent(id)");
assert.throws(() => checkMigrationForeignKeys(db, before), /foreign_key_check\(child\)/);
const beforeRebuild = migrationForeignKeys(db);
db.exec("CREATE TABLE new_parent(id INTEGER PRIMARY KEY); PRAGMA foreign_keys=OFF; DROP TABLE parent; ALTER TABLE new_parent RENAME TO parent; PRAGMA foreign_keys=ON");
assert.throws(() => checkMigrationForeignKeys(db, beforeRebuild), /foreign_key_check\(child\)/);
db.close();

const catalog = ledgerWriteResults(new Database(":memory:"));
function tableShape(name: string) {
  const row = catalog.query("SELECT sql FROM sqlite_schema WHERE name=?").get(name) as {sql: string};
  return migrationTableShape(row.sql);
}
catalog.exec(`
  CREATE TABLE intended (
    id INTEGER PRIMARY KEY,
    extra TEXT DEFAULT 'x,y',
    parent INTEGER REFERENCES parent(id) ON DELETE CASCADE,
    label TEXT CHECK (label IN ('comma,)', 'ok')),
    UNIQUE(parent, label)
  );
  CREATE TABLE upgraded (
    id INTEGER PRIMARY KEY,
    parent INTEGER REFERENCES parent(id) ON DELETE CASCADE,
    label TEXT /* , not a clause */ CHECK(label IN ('comma,)', 'ok')),
    UNIQUE(parent, label)
  );
  ALTER TABLE upgraded ADD COLUMN extra TEXT DEFAULT 'x,y';
  CREATE TABLE drift (
    id INTEGER PRIMARY KEY,
    extra TEXT DEFAULT 'x,y',
    parent INTEGER REFERENCES parent(id),
    label TEXT CHECK (label IN ('comma,)', 'changed')),
    UNIQUE(label, parent)
  );
`);
assert.deepEqual(compareMigrationTable("intended", tableShape("intended"), tableShape("upgraded")), []);
assert.deepEqual(compareMigrationTable("intended", tableShape("intended"), tableShape("drift")),
  ["definition intended", "definition intended.parent", "definition intended.label"]);
catalog.close();
console.log("migration-check-scope: additive layouts accepted; FK, UNIQUE and CHECK definition drift rejected");
