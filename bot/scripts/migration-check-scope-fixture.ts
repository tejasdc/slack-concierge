import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { checkMigrationForeignKeys, migrationForeignKeys } from "../src/migration-check-scope";

const db = new Database(":memory:");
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
console.log("migration-check-scope: index and trigger changes skipped; DML and changed child/parent relationships rejected");
