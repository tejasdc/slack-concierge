import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { migrationAudits, pendingMigrationBackups, recordMigrationAudit, schemaVersion } from "../src/migration-audit";
import { ledgerWriteResults } from "../src/ledger-write-results";
import { isVerifiedBackup, pruneVerifiedBackups, publishCompressedLedgerCopy, publishSqliteBackup } from "../src/verified-sqlite-backup";

const state = mkdtempSync("/tmp/concierge-schema-plan-audit-fixture-");
const source = join(state, "state.db");
const service = process.argv[2] ?? "remote-box-concierge-ledger-trim.service";
const work = mkdtempSync(join(process.argv[3] ?? state, "concierge-audit-fixture-"));
const env = {...process.env, CONCIERGE_STATE_DIR: state, CONCIERGE_SERVICE: service};
const migrations = resolve(import.meta.dir, "migrate-deployment-repair.ts");
const bundle = join(state, "migrate-deployment-repair.js");
const audit = join(state, "audit-deployment-migration.js");
const backup = join(state, "verified.db");
function run(script: string, ...args: string[]) {
  return Bun.spawnSync({cmd: [process.execPath, script, ...args], env});
}
function ok(result: ReturnType<typeof run>) {
  assert.equal(result.exitCode, 0, result.stderr.toString());
}

try {
  const tiny = join(state, "retention-fixture.db");
  const tinyDb = ledgerWriteResults(new Database(tiny));
  tinyDb.exec("PRAGMA journal_mode=WAL; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER REFERENCES parent(id))");
  const legacy = join(state, "retention-legacy"), separated = join(state, "retention-audits");
  mkdirSync(legacy);
  mkdirSync(separated);
  const retentionName = (folder: string, id: number) => join(folder, `state.pre-deployment-repair.${id}.db`);
  const protectedCopy = retentionName(separated, 4), oldest = retentionName(legacy, 1);
  const middle = retentionName(separated, 2), newest = retentionName(legacy, 3);
  for (const path of [protectedCopy, oldest, middle, newest]) publishSqliteBackup(tiny, path);
  const keep = new Set([protectedCopy]);
  assert.equal(pruneVerifiedBackups([legacy, separated], 2, Number.MAX_SAFE_INTEGER, keep), 1);
  assert(!existsSync(oldest) && existsSync(middle) && existsSync(newest) && existsSync(protectedCopy));
  assert.equal(pruneVerifiedBackups([legacy, separated], 2, statSync(newest).size, keep), 1);
  assert(!existsSync(middle) && existsSync(newest) && existsSync(protectedCopy));
  publishSqliteBackup(tiny, middle);
  const alias = retentionName(separated, 5);
  linkSync(newest, alias);
  linkSync(newest + ".verified.json", alias + ".verified.json");
  assert.equal(pruneVerifiedBackups([legacy, separated], 2, statSync(newest).size + statSync(middle).size, keep), 0);
  assert(isVerifiedBackup(middle) && isVerifiedBackup(newest) && isVerifiedBackup(alias));

  const stateAlias = join(state, "state-alias");
  symlinkSync(state, stateAlias, "dir");
  tinyDb.exec("CREATE TABLE deployment_migration_audits(id TEXT PRIMARY KEY, backup_path TEXT, release TEXT, schema_version INTEGER, committed_at INTEGER)");
  tinyDb.query("INSERT INTO deployment_migration_audits VALUES ('legacy-spelling', ?, NULL, 1, 1)")
    .run(join(stateAlias, "retention-audits", "state.pre-deployment-repair.5.db"));
  const canonicalPending = pendingMigrationBackups(state, tiny);
  assert.deepEqual([...canonicalPending], [alias]);
  assert.equal(pruneVerifiedBackups([legacy, separated], 1, statSync(middle).size, new Set([...keep, ...canonicalPending])), 0);
  assert(isVerifiedBackup(alias) && isVerifiedBackup(middle));
  tinyDb.exec("DROP TABLE deployment_migration_audits");
  tinyDb.exec("INSERT INTO child VALUES (99)");
  tinyDb.close();
  const unavailable = join(state, "publisher-failed.db.zst");
  let pinned = false;
  await assert.rejects(publishCompressedLedgerCopy(tiny, unavailable, 0, () => { pinned = true; }), /foreign_key_check/);
  assert(pinned && !isVerifiedBackup(unavailable));

  const built = await Bun.build({entrypoints: [migrations, resolve(import.meta.dir, "audit-deployment-migration.ts")],
    outdir: state, target: "bun"});
  assert(built.success);
  // Crash only the disposable bundle, immediately after SQLite has returned from COMMIT.
  const bundled = readFileSync(bundle, "utf8");
  assert(bundled.includes("finishSchemaImport();"));
  const markerState = join(state, "legacy-compressed-plan");
  mkdirSync(markerState);
  const markerBundle = join(markerState, "migrate-deployment-repair.js");
  // Hold the disposable publisher after its real pin but before any verified file exists.
  const publisherCheck = /function checkSqliteBackup\(database\) \{/;
  assert.match(bundled, publisherCheck);
  writeFileSync(markerBundle, bundled.replace(publisherCheck, "$&\n  Bun.sleepSync(2000);"));
  const legacyPlan = (...args: string[]) => Bun.spawnSync({cmd: [process.execPath, markerBundle, ...args],
    env: {...env, CONCIERGE_STATE_DIR: markerState}});
  ok(legacyPlan("--empty-schema"));
  const markerDb = ledgerWriteResults(new Database(join(markerState, "state.db")));
  markerDb.exec("DROP INDEX executions_turn");
  markerDb.close();
  const olderPlannedPath = join(markerState, "backups/state.pre-deployment-repair.123.db.zst");
  const relocatedPin = legacyPlan("--schema-only", "--backup-path", olderPlannedPath);
  ok(relocatedPin);
  const result = JSON.parse(relocatedPin.stdout.toString().trim());
  assert.equal(result.backup_path, join(markerState, "backups/migration-audit/state.pre-deployment-repair.123.db.zst"));
  const trace = relocatedPin.stderr.toString();
  assert(trace.indexOf("deployment_migration_copy_pinned") >= 0);
  assert(trace.indexOf("deployment_migration_copy_pinned") < trace.indexOf("deployment_migration_copy_written"));
  assert(!existsSync(olderPlannedPath) && isVerifiedBackup(result.backup_path));

  writeFileSync(bundle, bundled.replace("finishSchemaImport();", "process.kill(process.pid, 'SIGKILL');"));
  ok(run(migrations, "--empty-schema"));

  const database = ledgerWriteResults(new Database(source));
  database.exec("CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY); CREATE TABLE acknowledged(id INTEGER PRIMARY KEY, receipt TEXT)");
  database.exec("INSERT INTO sessions(id,provider_id) VALUES (100,'codex')");
  database.exec(`
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<12000)
    INSERT INTO turns(session_id, user_text, turn_kind, status) SELECT 100, hex(randomblob(3072)), 'slack_user', 'done' FROM seq
  `);
  database.close();
  publishSqliteBackup(source, backup);

  for (const [table, removed, message] of [
    ["turns", /(?<=session_id\s+INTEGER NOT NULL) REFERENCES sessions\(id\)/i, "definition turns.session_id"],
    ["session_inputs", /,\s*UNIQUE\(scope, action_id\)/i, "definition session_inputs"],
  ] as const) {
    const badState = join(state, `missing-constraint-${table}`);
    mkdirSync(badState);
    const launch = (...args: string[]) => Bun.spawnSync({cmd: [process.execPath, migrations, ...args],
      env: {...env, CONCIERGE_STATE_DIR: badState}});
    ok(launch("--empty-schema"));
    const malformedPath = join(badState, "state.db");
    const broken = ledgerWriteResults(new Database(malformedPath));
    const sql = (broken.query("SELECT sql FROM sqlite_schema WHERE name=?").get(table) as {sql: string}).sql;
    assert.match(sql, removed);
    broken.exec(`DROP TABLE ${table}; ${sql.replace(removed, "")}`);
    broken.close();
    const refused = launch("--schema-only", "--backup-path", backup);
    assert.notEqual(refused.exitCode, 0);
    assert(refused.stderr.toString().includes(message), refused.stderr.toString());
    const check = new Database(malformedPath, {readonly: true});
    assert.equal(migrationAudits(check).length, 0);
    check.close();
  }

  const writer = ledgerWriteResults(new Database(source));
  // Match the owner connection: a separate worker handles durability and checkpoints.
  writer.exec("PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0");
  const auditSql = (writer.query("SELECT sql FROM sqlite_schema WHERE name='deployment_migration_audits'").get() as {sql: string}).sql;
  writer.exec(`DROP TABLE deployment_migration_audits; ${auditSql.replace(/\)$/, ", replacement INTEGER DEFAULT 1 UNIQUE ON CONFLICT REPLACE)")}`);
  const retained = recordMigrationAudit(writer, backup, null);
  assert.throws(() => writer.transaction(() => {
    recordMigrationAudit(writer, backup, null);
    assert.equal(writer.query("SELECT id FROM deployment_migration_audits WHERE id=?").get(retained.id), null);
    throw new Error("rolled back replacement fixture");
  })(), /rolled back replacement fixture/);
  assert.match(run(migrations, "--backup-if-needed").stderr.toString(), /unexpected custody column deployment_migration_audits.replacement/);
  assert.match(run(migrations, "--schema-only", "--backup-path", backup).stderr.toString(),
    /unexpected custody column deployment_migration_audits.replacement/);
  assert.deepEqual(migrationAudits(writer), [retained]);
  writer.exec(`DROP TABLE deployment_migration_audits; ${auditSql}`);
  const triggers = [
    ["alter_obligation", "BEFORE INSERT ON deployment_migration_audits BEGIN SELECT RAISE(IGNORE); END"],
    ["sqliteX_obligation", "AFTER INSERT ON deployment_migration_audits BEGIN UPDATE deployment_migration_audits SET backup_path='/wrong' WHERE id=NEW.id; END"],
  ] as const;
  writer.exec("DROP INDEX executions_turn");
  for (const [name, trigger] of triggers) {
    writer.exec(`CREATE TRIGGER ${name} ${trigger}`);
    assert.throws(() => writer.transaction(() => recordMigrationAudit(writer, backup, null))(),
      /audit obligation could not be verified/);
    for (const args of [["--backup-if-needed"], ["--schema-only", "--backup-path", backup]]) {
      const refused = run(migrations, ...args);
      assert.notEqual(refused.exitCode, 0);
      assert(refused.stderr.toString().includes(`unexpected migration audit trigger ${name}`));
    }
    assert.equal(migrationAudits(writer).length, 0);
    assert.equal(writer.query("SELECT 1 FROM sqlite_schema WHERE name='executions_turn'").get(), null);
    writer.exec(`DROP TRIGGER ${name}`);
  }
  writer.exec("ALTER TABLE channels RENAME COLUMN default_session_uuid TO DEFAULT_SESSION_UUID");
  assert.match(run(migrations, "--plan").stdout.toString(), /column spelling channels.default_session_uuid/);
  assert.match(run(migrations, "--backup-if-needed").stderr.toString(), /column spelling channels.default_session_uuid/);
  const serving = join(state, "serving-schema.ts");
  writeFileSync(serving, [
    `await import(${JSON.stringify(resolve(import.meta.dir, "../src/state.ts"))});`,
    `await import(${JSON.stringify(resolve(import.meta.dir, "../src/deployment-state.ts"))});`,
  ].join("\n"));
  assert.match(run(serving).stderr.toString(), /duplicate column name: default_session_uuid/);
  writer.exec("ALTER TABLE channels RENAME COLUMN DEFAULT_SESSION_UUID TO default_session_uuid");
  writer.exec(`
    DROP TABLE deployment_migration_audits;
    CREATE TABLE deployment_migration_audits(
      id TEXT NOT NULL, backup_path TEXT NOT NULL, release TEXT,
      schema_version INTEGER NOT NULL, committed_at INTEGER NOT NULL
    );
    DROP TRIGGER turns_dispatch_attempt_monotonic;
  `);
  const wrongTable = run(migrations, "--schema-only", "--backup-path", backup);
  assert.notEqual(wrongTable.exitCode, 0, wrongTable.stdout.toString());
  assert.match(wrongTable.stderr.toString(), /rolled_back.*intended schema.*deployment_migration_audits/);
  assert.equal(migrationAudits(writer).length, 0);
  assert.equal(writer.query("SELECT 1 FROM sqlite_schema WHERE name='turns_dispatch_attempt_monotonic'").get(), null);
  writer.exec(`
    DROP TABLE deployment_migration_audits;
    CREATE TABLE deployment_migration_audits(
      release TEXT, schema_version INTEGER NOT NULL, id TEXT PRIMARY KEY NOT NULL,
      backup_path TEXT NOT NULL
    );
    ALTER TABLE deployment_migration_audits ADD COLUMN committed_at INTEGER NOT NULL;
    ALTER TABLE turns ADD COLUMN saved_origin_kind TEXT;
    ALTER TABLE deployment_turn_reactions DROP COLUMN slack_message_ts;
  `);
  assert.match(run(migrations, "--plan").stdout.toString(), /obsolete column turns.saved_origin_kind/);
  ok(run(migrations, "--schema-only", "--backup-path", backup));
  const [first] = migrationAudits(writer);
  assert(first);
  assert.equal(first.schema_version, schemaVersion(writer));
  assert.equal(first.release, null);
  assert(first.backup_path.endsWith(".db"));
  assert.equal(writer.query("SELECT 1 FROM pragma_table_info('turns') WHERE name='saved_origin_kind'").get(), null);
  assert.deepEqual(writer.query("SELECT type, [notnull] FROM pragma_table_info('deployment_turn_reactions') WHERE name='slack_message_ts'").get(),
    {type: "TEXT", notnull: 0});
  writer.exec("DELETE FROM deployment_migration_audits");
  writer.exec("DROP TRIGGER turns_dispatch_attempt_monotonic; CREATE TRIGGER turns_dispatch_attempt_monotonic BEFORE UPDATE ON turns BEGIN SELECT 1; END");
  const wrong = run(migrations, "--schema-only", "--backup-path", backup);
  assert.notEqual(wrong.exitCode, 0);
  assert.match(wrong.stderr.toString(), /rolled_back.*intended schema.*turns_dispatch_attempt_monotonic/);
  assert.equal(migrationAudits(writer).length, 0);
  writer.exec("DROP TRIGGER turns_dispatch_attempt_monotonic");
  const nextBackup = join(state, "next-verified.db");
  publishSqliteBackup(source, nextBackup);

  // A pre-existing orphan on the trigger's table is outside the release-gating relationship scope.
  writer.exec("PRAGMA foreign_keys=OFF; INSERT INTO turns(session_id,user_text,status) VALUES (99999,'orphan','done')");
  const started = performance.now();
  const crashed = run(bundle, "--schema-only", "--backup-path", nextBackup);
  const migrationMs = Math.round(performance.now() - started);
  assert.equal(crashed.signalCode, "SIGKILL", crashed.stderr.toString());
  const [obligation] = migrationAudits(writer);
  assert(obligation);
  assert(!crashed.stderr.toString().includes("integrity_checks"));
  // The actual serving schema entrance must leave the schema cookie unchanged.
  // The outstanding orphan makes the ordinary startup-wide FK scan fail if reached.
  const beforeServing = schemaVersion(writer);
  ok(run(serving));
  assert.equal(schemaVersion(writer), beforeServing);

  const helper = resolve(import.meta.dir, "../../scripts/diagnostic-sqlite-snapshot.py");
  const floor = join(state, "fixture-alerts.json");
  // Exercise the real snapshot helper on the disposable ledger, with a tiny stand-in for the
  // production machine floor. The production artifact uses the actual host's unmodified rule.
  writeFileSync(floor, JSON.stringify({groups: [{rules: [{alert: "AX41DiskFillingEarly", expr: "node_filesystem_avail_bytes{} < 1048576"}]}]}));
  writeFileSync(join(state, "diagnostic-sqlite-snapshot.py"), [
    "import runpy",
    "from pathlib import Path",
    `program = runpy.run_path(${JSON.stringify(helper)})`,
    "main = program['main']",
    `main.__globals__['DISK_FLOOR_RULE'] = Path(${JSON.stringify(floor)})`,
    "main()",
  ].join("\n"));
  writer.exec("INSERT INTO acknowledged VALUES (1,'accepted after migration')");
  const bad = run(audit, work);
  assert.notEqual(bad.exitCode, 0);
  assert.match(bad.stderr.toString(), /foreign_key_check failed/);
  const receiptPath = join(state, "migration-audit-receipts", obligation.id + ".json");
  const failure = JSON.parse(readFileSync(receiptPath, "utf8"));
  assert.equal(failure.status, "failed");
  assert(failure.snapshot.covered.includes(obligation.id));
  assert(existsSync(obligation.backup_path));
  writer.exec("DELETE FROM turns WHERE session_id=99999; PRAGMA wal_checkpoint(TRUNCATE)");

  recordMigrationAudit(writer, unavailable, "failed-publisher");
  recordMigrationAudit(writer, first.backup_path, "also-healthy");
  const auditBundle = readFileSync(audit, "utf8");
  const certificateWrite = /^writeAuditReceipt\([^\n]*`certificate-\$\{attempt\}\.json`/m;
  assert.match(auditBundle, certificateWrite);
  const failedCertificate = join(state, "failed-certificate.js");
  writeFileSync(failedCertificate, auditBundle.replace(certificateWrite, match => `throw new Error("fixture certificate EIO");\n${match}`));
  const beforeCertificate = run(failedCertificate, work);
  assert.notEqual(beforeCertificate.exitCode, 0);
  assert.match(beforeCertificate.stderr.toString(), /fixture certificate EIO/);
  assert.deepEqual(new Set(pendingMigrationBackups(state, source)),
    new Set([obligation.backup_path, unavailable, first.backup_path]));
  // Kill after the durable batch certificate, before the pass notice or any later work.
  assert(auditBundle.includes('console.log(JSON.stringify({ event: "migration_audit_passed"'));
  const cut = auditBundle.indexOf('console.log(JSON.stringify({ event: "migration_audit_passed"');
  const crashingAudit = join(state, "crashing-audit.js");
  writeFileSync(crashingAudit, auditBundle.slice(0, cut) + "process.kill(process.pid, 'SIGKILL');\n" + auditBundle.slice(cut));
  const ongoing = Bun.spawn({cmd: [process.execPath, crashingAudit, work], env, stdout: "pipe", stderr: "pipe"});
  const writes: number[] = [];
  let walPeak = 0;
  while (ongoing.exitCode === null && ongoing.signalCode === null) {
    const start = performance.now();
    writer.query("INSERT INTO acknowledged(receipt) VALUES (?)").run("accepted during audit");
    writes.push(performance.now() - start);
    if (existsSync(source + "-wal")) walPeak = Math.max(walPeak, statSync(source + "-wal").size);
    await Bun.sleep(5);
  }
  await ongoing.exited;
  assert.equal(ongoing.signalCode, "SIGKILL", await new Response(ongoing.stderr).text());
  const maxWriteMs = Math.max(...writes);
  assert(writes.length > 10);
  assert(maxWriteMs < 250, `max write ${maxWriteMs}ms`);
  assert(walPeak < 8 * 1024 ** 2, `WAL peak ${walPeak} bytes`);
  assert.equal((writer.query("SELECT COUNT(*) AS count FROM acknowledged").get() as {count: number}).count, 1 + writes.length);
  const pending = pendingMigrationBackups(state, source);
  assert.deepEqual([...pending], [unavailable]);
  // Once retention sees the certificate, it can remove either eligible recovery copy.
  assert(pruneVerifiedBackups(dirname(first.backup_path), 1, Number.MAX_SAFE_INTEGER, pending) > 0);
  assert(!existsSync(first.backup_path));
  const missingPruner = join(state, "missing-pruner");
  mkdirSync(missingPruner);
  const isolatedAudit = join(missingPruner, "audit.js");
  writeFileSync(isolatedAudit, auditBundle);
  const earlyStamp = Date.now();
  const earlyCopies = [1, 2, 3].map(offset =>
    join(state, "backups", `state.pre-deployment-repair.${earlyStamp + offset}.db`));
  for (const path of earlyCopies) publishSqliteBackup(source, path);
  const failedEarlyRetention = run(isolatedAudit, work);
  assert.notEqual(failedEarlyRetention.exitCode, 0);
  assert.match(failedEarlyRetention.stderr.toString(), /Certified recovery retention failed/);
  assert(earlyCopies.every(existsSync));
  const retry = run(audit, work);
  assert.notEqual(retry.exitCode, 0);
  assert.match(retry.stderr.toString(), /migration_audit_recovery_unverified/);
  assert(!retry.stdout.toString().includes("migration_audit_passed"));
  assert(!existsSync(earlyCopies[0]!) && earlyCopies.slice(1).every(existsSync));
  assert.deepEqual([...pendingMigrationBackups(state, source)], [unavailable]);
  writer.exec("DELETE FROM deployment_migration_audits WHERE release='failed-publisher'");
  writer.close();

  // The crash left a durable certificate but skipped retention. An idle retry must
  // recover that work, and a failed retention command must remain visible.
  const automaticStamp = Math.max(Date.now(), earlyStamp + 100);
  const automatic = [1, 2, 3].map(offset =>
    join(state, "backups", `state.pre-deployment-repair.${automaticStamp + offset}.db`));
  for (const path of automatic) publishSqliteBackup(source, path);
  const retentionFailure = run(isolatedAudit, work);
  assert.notEqual(retentionFailure.exitCode, 0);
  assert.match(retentionFailure.stderr.toString(), /Certified recovery retention failed/);
  assert(automatic.every(existsSync));
  const idle = run(audit, work);
  ok(idle);
  assert.match(idle.stdout.toString(), /migration_audit_idle/);
  assert(!existsSync(automatic[0]!) && automatic.slice(1).every(existsSync));
  ok(run(audit, work));

  const nextAutomatic = join(state, "backups", `state.pre-deployment-repair.${automaticStamp + 4}.db`);
  publishSqliteBackup(source, nextAutomatic);
  const nextWriter = ledgerWriteResults(new Database(source));
  recordMigrationAudit(nextWriter, nextAutomatic, "certified-retention-fixture");
  nextWriter.close();
  const certified = run(audit, work);
  ok(certified);
  assert.match(certified.stdout.toString(), /migration_audit_passed/);
  assert.match(certified.stdout.toString(), /migration_audit_retention/);
  assert(!existsSync(automatic[1]!) && existsSync(automatic[2]!) && existsSync(nextAutomatic));

  const restart = performance.now();
  ok(run(migrations, "--schema-only"));
  console.log(JSON.stringify({migrationMs, restartReadMs: Math.round(performance.now() - restart),
    writes: writes.length, maxWriteMs, walPeak, snapshotBytes: failure.snapshot.bytes}));
} finally {
  rmSync(work, {recursive: true, force: true});
  rmSync(state, {recursive: true, force: true});
}
