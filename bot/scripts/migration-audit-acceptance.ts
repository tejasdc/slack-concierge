import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { migrationAudits } from "../src/migration-audit";
import { ledgerWriteResults } from "../src/ledger-write-results";
import { publishSqliteBackup } from "../src/verified-sqlite-backup";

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
  const built = await Bun.build({entrypoints: [migrations, resolve(import.meta.dir, "audit-deployment-migration.ts")],
    outdir: state, target: "bun"});
  assert(built.success);
  // Crash only the disposable bundle, immediately after SQLite has returned from COMMIT.
  const bundled = readFileSync(bundle, "utf8");
  assert(bundled.includes("finishSchemaImport();"));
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

  const writer = ledgerWriteResults(new Database(source));
  // Match the owner connection: a separate worker handles durability and checkpoints.
  writer.exec("PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0");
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
      id TEXT PRIMARY KEY NOT NULL, backup_path TEXT NOT NULL, release TEXT,
      schema_version INTEGER NOT NULL
    );
    ALTER TABLE deployment_migration_audits ADD COLUMN committed_at INTEGER NOT NULL;
  `);
  ok(run(migrations, "--schema-only", "--backup-path", backup));
  assert.equal(migrationAudits(writer).length, 1);
  writer.exec("DELETE FROM deployment_migration_audits");
  writer.exec("DROP TRIGGER turns_dispatch_attempt_monotonic; CREATE TRIGGER turns_dispatch_attempt_monotonic BEFORE UPDATE ON turns BEGIN SELECT 1; END");
  const wrong = run(migrations, "--schema-only", "--backup-path", backup);
  assert.notEqual(wrong.exitCode, 0);
  assert.match(wrong.stderr.toString(), /rolled_back.*intended schema.*turns_dispatch_attempt_monotonic/);
  assert.equal(migrationAudits(writer).length, 0);
  writer.exec("DROP TRIGGER turns_dispatch_attempt_monotonic");

  // A pre-existing orphan on the trigger's table is outside the release-gating relationship scope.
  writer.exec("PRAGMA foreign_keys=OFF; INSERT INTO turns(session_id,user_text,status) VALUES (99999,'orphan','done')");
  const started = performance.now();
  const crashed = run(bundle, "--schema-only", "--backup-path", backup);
  const migrationMs = Math.round(performance.now() - started);
  assert.equal(crashed.signalCode, "SIGKILL", crashed.stderr.toString());
  const [obligation] = migrationAudits(writer);
  assert(obligation);
  assert(!crashed.stderr.toString().includes("integrity_checks"));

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

  const ongoing = Bun.spawn({cmd: [process.execPath, audit, work], env, stdout: "pipe", stderr: "pipe"});
  const writes: number[] = [];
  let walPeak = 0;
  while (ongoing.exitCode === null) {
    const start = performance.now();
    writer.query("INSERT INTO acknowledged(receipt) VALUES (?)").run("accepted during audit");
    writes.push(performance.now() - start);
    if (existsSync(source + "-wal")) walPeak = Math.max(walPeak, statSync(source + "-wal").size);
    await Bun.sleep(5);
  }
  assert.equal(await ongoing.exited, 0, await new Response(ongoing.stderr).text());
  const maxWriteMs = Math.max(...writes);
  assert(writes.length > 10);
  assert(maxWriteMs < 250, `max write ${maxWriteMs}ms`);
  assert(walPeak < 8 * 1024 ** 2, `WAL peak ${walPeak} bytes`);
  assert.equal((writer.query("SELECT COUNT(*) AS count FROM acknowledged").get() as {count: number}).count, 1 + writes.length);
  assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).status, "passed");
  writer.close();

  const restart = performance.now();
  ok(run(migrations, "--schema-only"));
  console.log(JSON.stringify({migrationMs, restartReadMs: Math.round(performance.now() - restart),
    writes: writes.length, maxWriteMs, walPeak, snapshotBytes: failure.snapshot.bytes}));
} finally {
  rmSync(work, {recursive: true, force: true});
  rmSync(state, {recursive: true, force: true});
}
