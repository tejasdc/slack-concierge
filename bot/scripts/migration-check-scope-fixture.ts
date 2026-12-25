import {strict as assert} from 'node:assert';
import {Database} from 'bun:sqlite';
import {changedTables,migrationSchemaSnapshot} from '../src/migration-check-scope';
import {ledgerWriteResults} from '../src/ledger-write-results';

const database=ledgerWriteResults(new Database(':memory:'));
database.exec('CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES parent(id));');
const before=migrationSchemaSnapshot(database);
database.exec('ALTER TABLE child ADD COLUMN note TEXT');
assert.deepEqual(changedTables(before,migrationSchemaSnapshot(database)),['child']);

const beforeRebuild=migrationSchemaSnapshot(database);
database.exec('CREATE TABLE child_rebuilt(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES parent(id),note TEXT); DROP TABLE child; ALTER TABLE child_rebuilt RENAME TO child;');
assert.equal(changedTables(beforeRebuild,migrationSchemaSnapshot(database)),null);

const beforeParentRebuild=migrationSchemaSnapshot(database);
database.exec('CREATE TABLE parent_rebuilt(id INTEGER PRIMARY KEY); DROP TABLE parent; ALTER TABLE parent_rebuilt RENAME TO parent;');
assert.equal(changedTables(beforeParentRebuild,migrationSchemaSnapshot(database)),null);

const beforeIndex=migrationSchemaSnapshot(database);
database.exec('CREATE INDEX child_parent ON child(parent_id)');
assert.deepEqual(changedTables(beforeIndex,migrationSchemaSnapshot(database)),['child']);

const beforeRemoval=migrationSchemaSnapshot(database);
database.exec('DROP TABLE child');
assert.equal(changedTables(beforeRemoval,migrationSchemaSnapshot(database)),null);
database.close();
console.log('migration-check-scope: additive, child and parent rebuild, index, and unknown removal checked');
