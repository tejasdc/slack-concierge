import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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

export function recordMigrationAudit(db: Database, backup: string, release: string | null): string {
  const id = randomUUID();
  db.query("INSERT INTO deployment_migration_audits VALUES (?, ?, ?, ?, ?)")
    .run(id, resolve(backup), release, schemaVersion(db), Date.now());
  return id;
}

export function migrationAudits(db: Database): MigrationAudit[] {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deployment_migration_audits'").get()) return [];
  return db.query("SELECT * FROM deployment_migration_audits ORDER BY rowid").all() as MigrationAudit[];
}

export function pendingAudits(db: Database, state: string): MigrationAudit[] {
  return migrationAudits(db).filter(audit => {
    const path = join(auditReceiptFolder(state), `${audit.id}.json`);
    if (!existsSync(path)) return true;
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    return receipt.status !== "passed" || receipt.auditId !== audit.id;
  });
}

export function pendingMigrationBackups(state: string, source: string): ReadonlySet<string> {
  const db = new Database(source, {readonly: true});
  try { return new Set(pendingAudits(db, state).map(audit => audit.backup_path)); }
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
