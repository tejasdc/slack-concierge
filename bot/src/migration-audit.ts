import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export type MigrationAudit = {id: string; backup_path: string; release: string | null; schema_version: number; committed_at: number};
export const auditRecoveryFolder = (state: string) => resolve(state, "backups/migration-audit");
export const auditReceiptFolder = (state: string) => resolve(state, "migration-audit-receipts");
export const migrationAuditSchema = `
  CREATE TABLE IF NOT EXISTS deployment_migration_audits (
    id TEXT PRIMARY KEY NOT NULL,
    backup_path TEXT NOT NULL,
    release TEXT,
    schema_version INTEGER NOT NULL,
    committed_at INTEGER NOT NULL
  )
`;

export function schemaVersion(db: Database): number {
  return (db.query("PRAGMA schema_version").get() as {schema_version: number}).schema_version;
}

export function canonicalRecoveryPath(path: string): string {
  const absolute = resolve(path);
  const folder = dirname(absolute);
  return existsSync(folder) ? join(realpathSync(folder), basename(absolute)) : absolute;
}

export function verifyMigrationAudit(db: Database, expected: MigrationAudit) {
  const stored = db.query(`SELECT id, backup_path, release, schema_version, committed_at
    FROM deployment_migration_audits WHERE id=?`).get(expected.id) as MigrationAudit | null;
  if (!stored || Object.entries(expected).some(([field, value]) => stored[field as keyof MigrationAudit] !== value))
    throw new Error(`The migration audit obligation could not be verified: ${expected.id}`);
}

export function recordMigrationAudit(db: Database, backup: string, release: string | null): MigrationAudit {
  const audit = {id: randomUUID(), backup_path: canonicalRecoveryPath(backup), release,
    schema_version: schemaVersion(db), committed_at: Date.now()};
  db.query("INSERT INTO deployment_migration_audits(id, backup_path, release, schema_version, committed_at) VALUES (?, ?, ?, ?, ?)")
    .run(audit.id, audit.backup_path, audit.release, audit.schema_version, audit.committed_at);
  verifyMigrationAudit(db, audit);
  return audit;
}

export function migrationAudits(db: Database): MigrationAudit[] {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deployment_migration_audits'").get()) return [];
  return db.query("SELECT id, backup_path, release, schema_version, committed_at FROM deployment_migration_audits ORDER BY rowid")
    .all() as MigrationAudit[];
}

export function pendingAudits(db: Database, state: string): MigrationAudit[] {
  const folder = auditReceiptFolder(state);
  const certified = new Set<string>();
  if (existsSync(folder)) {
    for (const name of readdirSync(folder)) {
      if (!/^certificate-[0-9a-f-]+\.json$/.test(name)) continue;
      const {status, attempt, covered} = JSON.parse(readFileSync(join(folder, name), "utf8"));
      if (status !== "passed" || name !== `certificate-${attempt}.json`
          || !Array.isArray(covered) || !covered.every(id => typeof id === "string")) {
        throw new Error(`Invalid migration audit certificate: ${name}`);
      }
      for (const id of covered) certified.add(id);
    }
  }
  return migrationAudits(db).filter(audit => !certified.has(audit.id));
}

export function pendingMigrationBackups(state: string, source: string): ReadonlySet<string> {
  const db = new Database(source, {readonly: true});
  try {
    const pending = new Set(pendingAudits(db, state).map(audit => canonicalRecoveryPath(audit.backup_path)));
    // A rename can be visible before the auditor's directory sync returns. Prove
    // it durable again on the pruner side before releasing any recovery bytes.
    const folder = auditReceiptFolder(state);
    if (existsSync(folder)) syncAuditPath(folder);
    return pending;
  }
  finally { db.close(); }
}

export function syncAuditPath(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function writeAuditReceipt(path: string, receipt: object) {
  const folder = dirname(path);
  mkdirSync(folder, {recursive: true, mode: 0o700});
  syncAuditPath(dirname(folder));
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(receipt) + "\n", {mode: 0o600, flag: "wx"});
  syncAuditPath(temp);
  renameSync(temp, path);
  syncAuditPath(folder);
}
