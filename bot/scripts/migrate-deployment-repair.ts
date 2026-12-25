#!/usr/bin/env bun

import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, realpathSync, statSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from 'node:child_process';
import { canonicalSql } from '../src/canonical-sql';
import { compareMigrationTable, migrationTableShape } from "../src/migration-table-schema";
import { migrationRelease, recordStartupAdmission, startupAdmissionSchema, verifyStartupAdmission } from "../src/migration-startup-admission";
import {migrationForeignKeys, checkMigrationForeignKeys} from '../src/migration-check-scope';
import { auditRecoveryFolder, canonicalRecoveryPath, migrationAuditSchema, pendingMigrationBackups, recordMigrationAudit, syncAuditPath,
  verifyMigrationAudit, type MigrationAudit } from "../src/migration-audit";
import { AUTOMATIC_COPY_NAME, excessVerifiedBackups, isVerifiedBackup, lastCompressionRatio, PINNED_MARKER, publishCompressedLedgerCopy,
  publishSqliteBackup, pruneVerifiedBackups, restoreCompressedCopy, verifiedAutomaticBackups, verifyMigrationBackup, zstdCommand } from '../src/verified-sqlite-backup';

/**
 * The schema this release's code builds, read from a database it creates from nothing. Run in a
 * child whose state directory is a scratch folder, because opening the ledger module binds to the
 * state directory at import. Tables use their column definitions, table constraints and
 * options. Indexes, triggers and views are compared by their SQL.
 */
type SchemaShape = { tables: Record<string, ReturnType<typeof migrationTableShape>>; objects: Record<string, string>;
  dataMigrations: string[]; auditTriggers: string[] };
function schemaShape(database: Database): SchemaShape {
  const rows = database.query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND substr(lower(name),1,7)<>'sqlite_'")
    .all() as { type: string; name: string; tbl_name: string; sql: string }[];
  const tables: SchemaShape["tables"] = Object.create(null), objects: Record<string, string> = Object.create(null);
  const auditTriggers: string[] = [];
  for (const row of rows) {
    if (row.type === "table") tables[row.name] = migrationTableShape(row.sql);
    else objects[`${row.type}:${row.name}`] = canonicalSql(row.sql);
    if (row.type === "trigger" && ["deployment_migration_audits", "deployment_schema_admissions"].includes(row.tbl_name.toLowerCase()))
      auditTriggers.push(row.name);
  }
  const dataMigrations = tables.ledger_data_migrations
    ? (database.query("SELECT name FROM ledger_data_migrations ORDER BY name").all() as {name: string}[]).map(row => row.name)
    : [];
  return { tables, objects, dataMigrations, auditTriggers };
}

if (process.argv.includes("--empty-schema")) {
  const scratchDirectory = process.env.CONCIERGE_STATE_DIR;
  if (!scratchDirectory || !realpathSync(scratchDirectory).startsWith(`${realpathSync(tmpdir())}/concierge-schema-plan-`))
    throw new Error('Schema rehearsal requires its private temporary state directory.');
  const { db: scratch } = await import("../src/state-database");
  await import("../src/state");
  await import("../src/deployment-state");
  scratch.exec(migrationAuditSchema);
  scratch.exec(startupAdmissionSchema);
  console.log(JSON.stringify(schemaShape(scratch as unknown as Database)));
  process.exit(0);
}

const configuredState = process.env.CONCIERGE_STATE_DIR;
if (!configuredState) throw new Error("CONCIERGE_STATE_DIR is required.");
const stateDirectory = realpathSync(configuredState);
const statePath = join(stateDirectory, "state.db");
if (!existsSync(statePath)) throw new Error(`Concierge state database does not exist: ${statePath}`);
const sealedRelease = migrationRelease(realpathSync(Bun.main), "migrator");
const backupOnly = process.argv.includes('--backup-only');
const backupIfNeeded = process.argv.includes('--backup-if-needed');
const schemaOnly = process.argv.includes('--schema-only');
const pruneOnly = process.argv.includes('--prune-only');
if ([backupOnly, backupIfNeeded, schemaOnly, pruneOnly].filter(Boolean).length > 1) throw new Error('Choose one of backup-only, backup-if-needed, schema-only or prune-only.');
const backupArgument = process.argv.indexOf('--backup-path');
const namedBackup = (backupArgument >= 0 ? process.argv[backupArgument + 1] : undefined) || process.env.CONCIERGE_DEPLOYMENT_MIGRATION_BACKUP || '';
// An update's copy is compressed (see publishCompressedLedgerCopy); only the legacy serving-time
// --backup-only copy, used by control recovery and older controllers, is a plain SQLite file.
let backupPath = canonicalRecoveryPath(namedBackup || join(backupOnly ? join(stateDirectory, "backups") : auditRecoveryFolder(stateDirectory),
  `state.pre-deployment-repair.${Date.now()}.db${backupOnly ? '' : '.zst'}`));
if (!process.argv.includes("--backup-admission")) mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });

function beginOfflinePhase(phase: string): () => void {
  if (!schemaOnly) return () => {};
  const startedAt = performance.now();
  console.error(JSON.stringify({ event: 'deployment_migration_phase', phase, status: 'started', at: new Date().toISOString() }));
  return () => console.error(JSON.stringify({ event: 'deployment_migration_phase', phase, status: 'completed',
    duration_ms: Math.round(performance.now() - startedAt), at: new Date().toISOString() }));
}

/**
 * What this release's schema step would add to the live ledger: missing tables, columns, indexes,
 * triggers or views, or one whose SQL differs. Nothing means the step only re-runs what every
 * Concierge start already runs, so a full copy of the ledger protects nothing. Copying 2.3 GB on
 * every update anyway filled the disk to 99% on 2026-10-10 (ten copies in 90 minutes) and added
 * gigabytes of writes an hour on the disk that stalls the owner.
 */
async function schemaPlan(): Promise<{wanted: SchemaShape; changes: string[]}> {
  const scratch = mkdtempSync(join(tmpdir(), "concierge-schema-plan-"));
  try {
    const { CONCIERGE_DEPLOYMENT_MIGRATION_BACKUP: _drop, ...environment } = process.env;
    const child = spawnSync(process.execPath, [Bun.main, "--empty-schema"], {
      encoding: "utf8", timeout: 120_000, env: { ...environment, CONCIERGE_STATE_DIR: scratch } });
    if (child.status !== 0) throw new Error(`The release's schema could not be built for comparison: ${(child.stderr || String(child.error ?? "")).slice(-1500)}`);
    const wanted = JSON.parse(child.stdout.trim().split("\n").at(-1)!) as SchemaShape;
    let have!: SchemaShape;
    // A WAL reader can receive SQLITE_BUSY during another connection's final close or
    // recovery. Retry the whole read on a fresh connection so the next attempt gets a new
    // snapshot. This scan has no effects; every attempt must still compare the full schema.
    for (let attempt = 1; ; attempt++) {
      let live: Database | null = null;
      try {
        live = new Database(statePath, { readonly: true });
        live.exec("PRAGMA busy_timeout=5000");
        have = schemaShape(live);
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== 'SQLITE_BUSY' || attempt === 3) throw error;
        console.error(JSON.stringify({ event: 'deployment_schema_read_busy', attempt }));
      } finally { live?.close(); }
      await Bun.sleep(1000);
    }
    return { wanted, changes: compareSchema(wanted, have) };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function compareSchema(wanted: SchemaShape, have: SchemaShape) {
  const changes: string[] = [];
  for (const [table, shape] of Object.entries(wanted.tables)) {
    const present = Object.hasOwn(have.tables, table) ? have.tables[table] : undefined;
    if (!present) { changes.push(`table ${table}`); continue; }
    changes.push(...compareMigrationTable(table, shape, present));
    if (table === "deployment_migration_audits" || table === "deployment_schema_admissions") {
      for (const column of Object.keys(present.columns))
        if (!Object.hasOwn(shape.columns, column)) changes.push(`unexpected custody column ${table}.${column}`);
    }
  }
  for (const [key, sql] of Object.entries(wanted.objects)) if (have.objects[key] !== sql) changes.push(key);
  // The serving schema initializer removes these exact legacy shapes. Include
  // them in the plan even when all expected columns and objects already exist.
  if (Object.hasOwn(have.tables.turns?.columns ?? {}, "saved_origin_kind"))
    changes.push("obsolete column turns.saved_origin_kind");
  for (const index of ["session_communication_final", "steering_accepted_input", "session_owner_events_kind_sequence"]) {
    if (Object.hasOwn(have.objects, `index:${index}`)) changes.push(`obsolete index ${index}`);
  }
  for (const migration of wanted.dataMigrations) if (!have.dataMigrations.includes(migration)) changes.push(`data ${migration}`);
  for (const trigger of have.auditTriggers) changes.push(`unexpected migration audit trigger ${trigger}`);
  return changes;
}

function refuseUnsupportedSchema(changes: string[]) {
  const unsupported = changes.filter(change => change.startsWith("unexpected ") || change.startsWith("column spelling "));
  if (unsupported.length) throw new Error(`Migration refused before changing the ledger: ${unsupported.join(", ")}`);
}

/**
 * Every deployment writes a full copy of the ledger (1.4 GB on 2026-10-07) and nothing removed
 * them: 278 copies, 151 GB, filled the disk that evening and Concierge and the capture service
 * could not start. After a migration that succeeded, only the newest copies are kept. Hand-made
 * backups in the same folder have other names and are never touched. Twenty copies (38 GB at
 * 1.9 GB each) still left the 436 GB disk at 17 GB free on 2026-10-09, and that evening the hourly
 * Thinkering backup's 21 GB temporary snapshot filled it and every write failed. Two verified
 * copies keep the latest rollback and one earlier point without retaining every repair image.
 */
const AUTOMATIC_COPIES_KEPT = 2;
// At most 12 GiB, retaining the newest even if it exceeds the cap. Two October 23 copies
// consume about 9 GiB; the prior 16 GiB cap retained all four and pushed root below 50 GiB free.
const AUTOMATIC_COPY_BYTES = 12 * 1024 ** 3;
const automaticBackupFolders = [join(stateDirectory, "backups"), auditRecoveryFolder(stateDirectory)];
// Failed or legacy unverified names cannot evict a proven recovery copy. Prune only after
// the replacement is verified and durably published, including when later release checks fail.
function pruneAutomaticCopies(keep = AUTOMATIC_COPIES_KEPT): number {
  if (process.env.CONCIERGE_DEPLOYMENT_MIGRATION_BACKUP) return 0;
  const protectedPaths = pendingMigrationBackups(stateDirectory!, statePath);
  return pruneVerifiedBackups(automaticBackupFolders, keep, AUTOMATIC_COPY_BYTES, protectedPaths);
}

/**
 * When the host's nightly off-box backup (remote-box-backup, restic over /root and /var/lib) last
 * started a run that has finished successfully, or null when that cannot be shown. A unit that is
 * running already reads Result=success with its new start time, so the run must be inactive and
 * have exited after it started. A closed file last changed before that start is in that snapshot.
 */
function offBoxBackupCapturedBefore(): number | null {
  // A scratch state folder's check supplies the backup time; the live state folder never can.
  const rehearsed = Number(process.env.CONCIERGE_REHEARSAL_OFF_BOX_BACKUP_STARTED_MS);
  if (Number.isFinite(rehearsed) && realpathSync(stateDirectory!).startsWith(`${realpathSync(tmpdir())}/concierge-retire-rehearsal-`)) return rehearsed;
  const shown = spawnSync('systemctl', ['show', 'remote-box-backup.service', '--timestamp=unix', '-p', 'Result',
    '-p', 'ExecMainStatus', '-p', 'ActiveState', '-p', 'ExecMainStartTimestamp', '-p', 'ExecMainExitTimestamp'], { encoding: 'utf8' });
  if (shown.status !== 0) return null;
  const values = Object.fromEntries(shown.stdout.trim().split('\n').map(line => line.split('=')));
  const seconds = (value?: string) => Number(/^@(\d+)$/.exec(value ?? '')?.[1] ?? NaN);
  const started = seconds(values.ExecMainStartTimestamp), exited = seconds(values.ExecMainExitTimestamp);
  const finished = values.Result === 'success' && values.ExecMainStatus === '0' && values.ActiveState === 'inactive'
    && exited >= started;
  return finished && Number.isFinite(started) ? started * 1000 : null;
}

/** The last time a file or any of its companions was written, renamed in or had its mode changed. */
function lastChanged(paths: string[]) {
  return Math.max(...paths.filter(path => existsSync(path)).map(path => { const s = statSync(path); return Math.max(s.mtimeMs, s.ctimeMs); }));
}

/**
 * Retires local ledger copies whose purpose has ended, run only after an update was promoted
 * healthy. Nothing removed them otherwise: on 2026-11-04 a 7.5 GB pre-repair copy and the 2.4 GB
 * damaged ledger kept from the 2026-10-10 incident held the root disk at 89%.
 * - An automatic pre-repair copy guards the update that made it, which a healthy update has now
 *   replaced. It goes once the off-box backup holds that same closed copy (its file and
 *   verification record last changed before a finished backup run started). That backup's copy of
 *   the live ledger is read while the owner writes, so it is not a substitute; the copy itself is.
 * - A database copy kept as incident evidence (incidents/<incident>/*.db) has no recorded closing,
 *   so it stays 14 days, and longer until the off-box backup holds it. The small exports beside it
 *   (the reconciled rows) stay.
 */
const INCIDENT_COPY_DAYS = 14;
function retireCapturedCopies(now = Date.now()) {
  const capturedBefore = offBoxBackupCapturedBefore();
  if (capturedBefore === null) return { offBoxBackup: null, removed: [] as string[] };
  const removed: string[] = [];
  const companions = (path: string) => ['.verified.json', '.publishing', '.ledger-check.json', '-wal', '-shm', '-journal', ''].map(suffix => path + suffix);
  const remove = (path: string) => {
    for (const part of companions(path)) rmSync(part, { force: true });
    removed.push(path);
  };
  const protectedPaths = pendingMigrationBackups(stateDirectory!, statePath);
  for (const backups of automaticBackupFolders) {
    if (!existsSync(backups)) continue;
    for (const name of readdirSync(backups)) {
      if (protectedPaths.has(canonicalRecoveryPath(join(backups, name)))) continue;
      if (!AUTOMATIC_COPY_NAME.test(name) || existsSync(join(backups, `${name}.publishing`))) continue;
      if (lastChanged(companions(join(backups, name))) >= capturedBefore) continue;
      remove(join(backups, name));
    }
  }
  const incidents = join(stateDirectory!, 'incidents');
  for (const incident of existsSync(incidents) ? readdirSync(incidents) : []) {
    const folder = join(incidents, incident);
    if (!statSync(folder).isDirectory()) continue;
    for (const name of readdirSync(folder)) {
      if (!name.endsWith('.db')) continue;
      const changed = lastChanged(companions(join(folder, name)));
      if (changed >= capturedBefore || now - changed < INCIDENT_COPY_DAYS * 86_400_000) continue;
      remove(join(folder, name));
    }
  }
  for (const folder of new Set(removed.map(path => dirname(path)))) {
    const descriptor = openSync(folder, 'r');
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  }
  return { offBoxBackup: new Date(capturedBefore).toISOString(), removed };
}

if (process.argv.includes('--retire-captured')) {
  if (namedBackup) throw new Error('Retiring captured copies uses the automatic backup directory.');
  console.log(JSON.stringify({ status: 'retired', ...retireCapturedCopies() }));
  process.exit(0);
}

if (pruneOnly) {
  if (namedBackup) throw new Error('Prune-only uses the automatic backup directory.');
  console.log(JSON.stringify({ status: 'pruned', count: pruneAutomaticCopies() }));
  process.exit(0);
}

if (!backupOnly && !backupIfNeeded && !process.argv.includes('--plan') && !process.argv.includes('--restore-copy')) {
  // An admission drain preserves agent hosts; it does not stop the serving owner's writes.
  // Schema work requires the coordinator fully stopped, including its prestart recovery.
  const service = process.env.CONCIERGE_SERVICE || 'concierge-bot.service';
  const status = spawnSync('systemctl', ['show', service, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'MainPID', '-p', 'ControlPID'], { encoding: 'utf8' });
  const values = Object.fromEntries(status.stdout.trim().split('\n').map(line => line.split('=')));
  if (status.status !== 0 || values.LoadState !== 'loaded' || !['inactive', 'failed'].includes(values.ActiveState)
    || values.MainPID !== '0' || values.ControlPID !== '0')
    throw new Error(`Schema migration requires ${service} fully stopped; observed ${JSON.stringify(values)}.`);
}

// A copy is written before older copies are pruned. On 2026-11-12 a full-size copy (12.9 GB) took
// the root disk from about 21 GB to 7 GB free in minutes; a copy started with less room would fill
// it and stop every writer. Refuse instead, leaving the deploy failed and the ledger untouched,
// unless the copy fits with this margin left over; the compressed copy also stops at the margin.
const COPY_MARGIN_BYTES = 10 * 1024 ** 3;
class MigrationCopyDeferred extends Error {}
/**
 * Older automatic copies the retention cap will drop as soon as the new copy is published. With the
 * ledger at 12.9 GB and a 12 GiB cap, the cap keeps only the newest copy, so the previous one is
 * removed seconds after the new one lands; requiring room for both at once refused the update on
 * 2026-11-12 (14.8 GiB free, 22.2 GiB needed). Removing them first changes nothing that survives:
 * the ledger is untouched until its own new copy is verified, and the evicted copy only rolled back
 * the previous release, which this update replaces.
 */
function copiesTheNewCopyEvicts(newCopyBytes: number): string[] {
  if (process.env.CONCIERGE_DEPLOYMENT_MIGRATION_BACKUP) return [];
  const protectedPaths = pendingMigrationBackups(stateDirectory!, statePath);
  const verified = verifiedAutomaticBackups(automaticBackupFolders, protectedPaths);
  const targetDevice = statSync(backupFilesystem()).dev;
  return excessVerifiedBackups(verified, AUTOMATIC_COPIES_KEPT, AUTOMATIC_COPY_BYTES, newCopyBytes)
    .filter(path => statSync(path, {throwIfNoEntry: false})?.dev === targetDevice);
}

function ledgerBytes() {
  // The log lives beside the real file, which the state directory links to.
  const wal = `${realpathSync(statePath)}-wal`;
  return statSync(statePath).size + (existsSync(wal) ? statSync(wal).size : 0);
}
/**
 * Before any compressed copy has measured the ledger, assume it halves. Transcript-heavy text like
 * the ledger's compressed 3.2x to 4.8x with zstd on this server (2026-11-18); half is deliberately
 * pessimistic. Assuming the full size would keep the 2026-11-16 refusal it replaces.
 */
const FIRST_COMPRESSION_RATIO = 0.5;
/**
 * The compressed copy's expected size: the ledger at the last compressed copy's ratio. The estimate
 * decides whether older copies are removed first and whether to start at all; the guarantee is the
 * margin check while the copy is written, which stops it if it runs larger.
 */
function expectedCompressedBytes() {
  // The protected directory is empty on the first upgrade. Reuse an existing
  // verified compressed copy's ratio from the older directory in that case.
  const ratio = lastCompressionRatio(auditRecoveryFolder(stateDirectory!))
    ?? lastCompressionRatio(join(stateDirectory!, "backups")) ?? FIRST_COMPRESSION_RATIO;
  return Math.ceil(ledgerBytes() * Math.min(1, ratio));
}
function copyAdmission(copyBytes: number) {
  const needed = copyBytes + COPY_MARGIN_BYTES;
  const disk = statfsSync(backupFilesystem());
  const free = Number(disk.bavail) * Number(disk.bsize);
  const evicted = free < needed ? copiesTheNewCopyEvicts(copyBytes) : [];
  const images = new Map<string, { bytes: number; links: number; selected: number }>();
  for (const path of evicted) {
    const file = statSync(path, {throwIfNoEntry: false});
    if (!file) continue; // Another certified retention pass already freed it.
    const key = `${file.dev}:${file.ino}`;
    const image = images.get(key) ?? {bytes: file.size, links: file.nlink, selected: 0};
    image.selected++;
    images.set(key, image);
  }
  const reclaimable = [...images.values()].reduce((sum, image) =>
    sum + (image.links === image.selected ? image.bytes : 0), 0);
  return {copyBytes, needed, free, reclaimable, evicted};
}

function backupFilesystem() {
  let folder = dirname(backupPath);
  while (!existsSync(folder)) folder = dirname(folder);
  return folder;
}

function requireRoomForCopy(copyBytes: number) {
  const {needed, reclaimable, evicted, free: before} = copyAdmission(copyBytes);
  let free = before;
  if (evicted.length && free + reclaimable >= needed) {
    for (const path of evicted) {
      // Qualification first, as the prune does: an interrupted removal cannot count a missing file.
      rmSync(`${path}.verified.json`, { force: true });
      rmSync(path, { force: true });
    }
    console.error(JSON.stringify({ event: 'deployment_migration_copy_preevicted', evicted, reclaimed_bytes: reclaimable }));
    const after = statfsSync(backupFilesystem());
    free = Number(after.bavail) * Number(after.bsize);
  }
  if (free < needed)
    throw new MigrationCopyDeferred(`Not enough disk for the pre-migration ledger copy: ${(free / 1024 ** 3).toFixed(1)} GiB free, ${(needed / 1024 ** 3).toFixed(1)} GiB needed (the copy plus a 10 GiB margin).`);
}

/** The legacy serving-time copy: a full-size plain SQLite file, checked after it is written. */
function backUpUncompressed() {
  requireRoomForCopy(ledgerBytes());
  publishSqliteBackup(statePath, backupPath);
  pruneAutomaticCopies();
}

/**
 * While Concierge serves: confirm compression is available, wait out a previous update's copy that
 * is still streaming (its pin would make this update's pin fail), and make room. The copy itself
 * starts in the stopped window.
 */
async function planCompressedCopy() {
  zstdCommand(); // Missing compression fails the update here, before Concierge stops.
  refuseWhileEarlierCopyRuns();
  requireRoomForCopy(expectedCompressedBytes());
}
/**
 * An earlier update's copy still holds its pin, so this update's pin could not empty the log.
 * Refuse at once rather than wait: by now the update has closed admission, and waiting out a copy
 * of several minutes would hold every new agent turn that long.
 */
function refuseWhileEarlierCopyRuns() {
  const running = runningCopyUnits();
  if (running.length) throw new MigrationCopyDeferred(`An earlier ledger copy is still running (${running.join(', ')}); the ledger is unchanged.`);
}

/** In-process compressed copy, for the combined manual command: nothing waits on Concierge. */
async function backUpCompressedInProcess() {
  requireRoomForCopy(expectedCompressedBytes());
  const copy = await publishCompressedLedgerCopy(statePath, backupPath, COPY_MARGIN_BYTES);
  console.error(JSON.stringify({ event: 'deployment_migration_copy_written', backup_path: backupPath, ...copy }));
  pruneAutomaticCopies();
}

/** Copies stream in their own transient unit, so the end of the update cannot kill them. */
const COPY_UNIT_PREFIX = 'concierge-ledger-copy-';
// The pin is a checkpoint of the stopped ledger's log and two short transactions; a large log left
// at the stop takes longer to copy into the main file.
const PIN_WAIT_MS = 10 * 60_000;
// The copy unit's page-cache allowance (see startPinnedCopy).
const COPY_MEMORY_HIGH = '2G';
function scratchState() {
  return realpathSync(stateDirectory!).startsWith(`${realpathSync(tmpdir())}/`);
}
function runningCopyUnits(): string[] {
  if (scratchState()) return [];
  const listed = spawnSync('systemctl', ['list-units', '--plain', '--no-legend', '--state=activating,active,deactivating',
    `${COPY_UNIT_PREFIX}*`], { encoding: 'utf8' });
  if (listed.status !== 0) throw new Error(`Running ledger copies could not be listed: ${listed.stderr}`);
  return listed.stdout.split('\n').map(line => line.trim().split(/\s+/)[0]!).filter(Boolean);
}

/**
 * With Concierge stopped: start the copy in its own unit and return once it has pinned the ledger
 * (see publishCompressedLedgerCopy). From then on the main file holds the pre-migration bytes until
 * the copy ends, so the schema step and Concierge's restart need not wait for the stream. A copy
 * that has not pinned in time is stopped before this fails, so it can never pin a later ledger.
 */
async function startPinnedCopy() {
  refuseWhileEarlierCopyRuns();
  requireRoomForCopy(expectedCompressedBytes());
  const unit = `${COPY_UNIT_PREFIX}${basename(backupPath).split('.')[2]}`;
  const command = [process.execPath, Bun.main, '--pinned-copy', '--backup-path', backupPath];
  const service = process.env.CONCIERGE_SERVICE || 'concierge-bot.service';
  let child: ReturnType<typeof Bun.spawn> | null = null;
  if (scratchState()) {
    child = Bun.spawn(command, { env: process.env, stdio: ['ignore', 'ignore', 'inherit'] });
  } else {
    // Low CPU and disk priority: it reads the whole ledger while Concierge serves. Not collected, so
    // a failed copy stays listed by systemctl --failed; a successful one unloads by itself.
    // MemoryHigh: page cache a unit reads in is charged to that unit, so the cap makes the kernel
    // reclaim the copy's own pages instead of the restarted owner's working set. On 2026-12-12 the
    // copy read 30.6 GB of a 21.8 GB ledger in ten minutes after a restart while the owner re-read
    // 19.1 GB (3.2 GB after a restart without a copy), 7.4 GB of it pages it had already loaded,
    // and its loop waited 28 s on storage. The copy's own memory is small (SQLite's cache, zstd's
    // four workers); re-reading its own pages costs disk reads, not owner stalls.
    const started = spawnSync('systemd-run', ['--unit', unit, '--no-block', '--property=Type=exec',
      '--property=Nice=10', '--property=CPUWeight=20', '--property=IOWeight=20', `--property=MemoryHigh=${COPY_MEMORY_HIGH}`,
      `--setenv=CONCIERGE_STATE_DIR=${stateDirectory}`, `--setenv=CONCIERGE_SERVICE=${service}`,
      `--setenv=HOME=${process.env.HOME || '/root'}`, `--setenv=PATH=${process.env.PATH || '/usr/bin:/bin'}`, '--', ...command],
      { encoding: 'utf8' });
    if (started.status !== 0) throw new Error(`The ledger copy unit could not be started: ${started.stderr}`);
  }
  const marker = join(`${backupPath}.publishing`, PINNED_MARKER);
  const deadline = Date.now() + PIN_WAIT_MS;
  // A small ledger's copy can finish, and remove its staging with the marker, between two looks;
  // a published, verified copy was pinned first.
  const pinned = () => existsSync(marker) || isVerifiedBackup(backupPath);
  while (!pinned()) {
    const ended = child ? child.exitCode !== null
      : !['activating', 'active'].includes(spawnSync('systemctl', ['show', unit, '-p', 'ActiveState', '--value'], { encoding: 'utf8' }).stdout.trim());
    if ((ended && !pinned()) || Date.now() > deadline) {
      if (child) { child.kill(); await child.exited; }
      else spawnSync('systemctl', ['stop', unit], { encoding: 'utf8', timeout: 60_000 });
      throw new Error(`The ledger copy ${ended ? 'ended' : 'did not pin the ledger in time'} before the schema step; the ledger is unchanged. See ${child ? 'its output' : `journalctl -u ${unit}`}.`);
    }
    await Bun.sleep(100);
  }
  child?.unref();
  console.error(JSON.stringify({ event: 'deployment_migration_copy_pinned', backup_path: backupPath, unit: child ? null : unit }));
}

const restoreArgument = process.argv.indexOf('--restore-copy');
if (restoreArgument >= 0) {
  // Decompresses a verified compressed copy to a new file and proves it; never touches the ledger.
  const copy = process.argv[restoreArgument + 1], target = process.argv[process.argv.indexOf('--restore-to') + 1];
  if (!copy || !target || process.argv.indexOf('--restore-to') < 0) throw new Error('Usage: --restore-copy <copy.db.zst> --restore-to <new file>');
  console.log(JSON.stringify({ status: 'restored', copy, target, ...await restoreCompressedCopy(copy, target) }));
  process.exit(0);
}

if (process.argv.includes('--pinned-copy')) {
  // The copy unit. The stopped-coordinator check above ran first, so the pin is of a quiet ledger.
  if (!namedBackup) throw new Error('A pinned copy names its --backup-path.');
  try {
    const copy = await publishCompressedLedgerCopy(statePath, backupPath, COPY_MARGIN_BYTES, reservation => {
      const marker = join(reservation, PINNED_MARKER);
      closeSync(openSync(marker, 'wx', 0o600));
      const folder = openSync(reservation, 'r');
      try { fsyncSync(folder); } finally { closeSync(folder); }
    }, (phase, status) => console.error(JSON.stringify({ event: 'deployment_migration_copy_phase', phase, status, at: new Date().toISOString() })));
    console.error(JSON.stringify({ event: 'deployment_migration_copy_written', backup_path: backupPath, ...copy }));
    console.error(JSON.stringify({ event: 'deployment_migration_copy_retention', pruned: pruneAutomaticCopies() }));
    process.exit(0);
  } catch (error) {
    console.error(JSON.stringify({ event: 'deployment_migration_copy_failed', backup_path: backupPath,
      error: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  }
}

if (process.argv.includes('--plan')) {
  // Read-only: what this release's schema step would add to the live ledger.
  console.log(JSON.stringify({ status: 'planned', changes: (await schemaPlan()).changes }));
  process.exit(0);
}
if (process.argv.includes('--backup-admission')) {
  const {changes} = await schemaPlan();
  refuseUnsupportedSchema(changes);
  const capacity = copyAdmission(changes.length ? expectedCompressedBytes() : 0);
  const publishers = changes.length ? runningCopyUnits() : [];
  console.log(JSON.stringify({status: changes.length && (publishers.length || capacity.free + capacity.reclaimable < capacity.needed)
    ? "deferred" : "admissible", changes, ledgerBytes: ledgerBytes(), publishers, ...capacity}));
  process.exit(0);
}
if (backupIfNeeded) {
  // Run from the release being installed, before the coordinator stops: its own code says what its
  // schema step would add, and only then is the ledger copied.
  const changes = (await schemaPlan()).changes;
  refuseUnsupportedSchema(changes);
  if (changes.length) {
    try { await planCompressedCopy(); }
    catch (error) {
      if (!(error instanceof MigrationCopyDeferred)) throw error;
      console.error(error.message);
      process.exit(75);
    }
  }
  else pruneAutomaticCopies();
  // backup_path names the copy the stopped schema step writes there.
  console.log(JSON.stringify(changes.length ? { status: 'copy_planned', backup_path: backupPath, changes }
    : { status: 'no_schema_change', backup_path: null, changes }));
  process.exit(0);
}
// What this migration will add, read with the coordinator stopped. The actual before/after
// schema comparison below, rather than this preflight plan, bounds the custody checks.
const finishSchemaComparison = beginOfflinePhase('schema_comparison');
const plan = backupOnly ? null : await schemaPlan();
finishSchemaComparison();
if (plan) refuseUnsupportedSchema(plan.changes);
if (schemaOnly && !plan!.changes.length) {
  if (sealedRelease) {
    const {db} = await import("../src/state-database");
    db.exec("PRAGMA synchronous=FULL");
    db.transaction(() => recordStartupAdmission(db as unknown as Database, sealedRelease, null)).immediate();
    db.close();
    const ready = new Database(statePath, {readonly: true});
    try { verifyStartupAdmission(ready, sealedRelease); } finally { ready.close(); }
  }
  console.log(JSON.stringify({ status: 'unchanged', backup_path: null }));
  process.exit(0);
}
if (schemaOnly && !namedBackup) {
  // The serving-phase plan had no change, but the stopped ledger now needs one.
  const finishLateBackup = beginOfflinePhase('late_backup');
  await startPinnedCopy();
  finishLateBackup();
} else if (backupOnly) {
  try { backUpUncompressed(); }
  catch (error) {
    if (!(error instanceof MigrationCopyDeferred)) throw error;
    console.error(error.message);
    process.exit(75);
  }
}
else if (!schemaOnly) await backUpCompressedInProcess();
else if (!existsSync(backupPath)) {
  if (!backupPath.endsWith(".zst")) throw new Error(`The planned migration recovery file is missing: ${backupPath}`);
  // Old planners put the not-yet-published compressed copy in the top-level
  // directory. Pin the protected path directly. There is no file to link yet.
  backupPath = join(auditRecoveryFolder(stateDirectory), basename(backupPath));
  mkdirSync(dirname(backupPath), {recursive: true, mode: 0o700});
  // The copy this update planned while serving: pinned now, streamed after Concierge restarts.
  const finishCopyPin = beginOfflinePhase('copy_pin');
  if (!isVerifiedBackup(backupPath)) await startPinnedCopy();
  finishCopyPin();
} else {
  const finishBackupVerification = beginOfflinePhase('backup_verification');
  if (backupPath.endsWith(".zst")) {
    if (!isVerifiedBackup(backupPath)) throw new Error(`Compressed recovery copy has no verification record: ${backupPath}`);
  } else verifyMigrationBackup(backupPath);
  finishBackupVerification();
}

if (backupOnly) {
  console.log(JSON.stringify({ status: 'backed_up', backup_path: backupPath }));
  process.exit(0);
}

// Keep a verified copy supplied by an older controller outside its automatic retention
// namespace too. Hard links retain the already-verified bytes without copying the ledger.
let recoveryPath = backupPath;
if (dirname(backupPath) !== auditRecoveryFolder(stateDirectory)) {
  const folder = auditRecoveryFolder(stateDirectory);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  recoveryPath = join(folder, `state.pre-deployment-repair.${Date.now()}.db${backupPath.endsWith(".zst") ? ".zst" : ""}`);
  linkSync(backupPath, recoveryPath);
  linkSync(`${backupPath}.verified.json`, `${recoveryPath}.verified.json`);
  syncAuditPath(folder);
}

const finishSchemaImport = beginOfflinePhase("schema_import");
const { db: migrationDatabase } = await import("../src/state-database");
const migrationConnection = migrationDatabase as unknown as Database;
let commitAttempted = false;
let audit: MigrationAudit;
try {
  migrationDatabase.exec("PRAGMA synchronous=FULL");
  migrationDatabase.exec("BEGIN IMMEDIATE");
  const before = migrationForeignKeys(migrationConnection);
  await import("../src/state");
  await import("../src/deployment-state");
  migrationDatabase.exec(migrationAuditSchema);
  migrationDatabase.exec(startupAdmissionSchema);
  if (process.argv.includes("--force-failure")) throw new Error("forced deployment repair migration failure");
  const remaining = compareSchema(plan!.wanted, schemaShape(migrationConnection));
  if (remaining.length) throw new Error(`Migration did not produce the intended schema: ${remaining.join(", ")}`);
  checkMigrationForeignKeys(migrationConnection, before);
  audit = recordMigrationAudit(migrationConnection, recoveryPath, sealedRelease?.commit ?? process.env.CONCIERGE_MIGRATION_RELEASE ?? null);
  if (sealedRelease) recordStartupAdmission(migrationConnection, sealedRelease, audit.id);
  commitAttempted = true;
  migrationDatabase.exec("COMMIT");
  finishSchemaImport();
} catch (error) {
  let rolledBack = false;
  try { migrationDatabase.exec("ROLLBACK"); rolledBack = true; } catch {}
  console.error(JSON.stringify({
    status: rolledBack ? "rolled_back" : commitAttempted ? "commit_uncertain" : "migration_failed",
    backup_path: recoveryPath,
    error: error instanceof Error ? error.message : String(error),
  }));
  process.exit(1);
}

// Reopen the committed image as a reader, independently of the schema owner connection.
const finishReadiness = beginOfflinePhase("schema_readiness");
const ready = new Database(statePath, { readonly: true });
try {
  const remaining = compareSchema(plan!.wanted, schemaShape(ready));
  if (remaining.length) throw new Error("Committed migration schema could not be read back");
  verifyMigrationAudit(ready, audit);
  if (sealedRelease) verifyStartupAdmission(ready, sealedRelease, audit.id);
} finally {
  ready.close();
  migrationDatabase.close();
}
finishReadiness();
console.log(JSON.stringify({ status: "migrated", backup_path: recoveryPath, audit_id: audit.id }));
