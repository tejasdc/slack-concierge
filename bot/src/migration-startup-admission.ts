import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const startupAdmissionSchema = `
  CREATE TABLE IF NOT EXISTS deployment_schema_admissions (
    application_digest TEXT PRIMARY KEY NOT NULL,
    migration_audit_id TEXT REFERENCES deployment_migration_audits(id)
  )
`;

export type MigrationRelease = { applicationDigest: string; commit: string };

// Both entrances derive identity from their own sealed artifact. In particular
// the controller already installed for the first rollout supplies no new flags.
export function migrationRelease(main: string, entry: "application" | "migrator"): MigrationRelease | null {
  const manifestPath = entry === "application"
    ? resolve(dirname(main), "../../manifest.json")
    : resolve(dirname(main), "../manifest.json");
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const key = entry === "application" ? "bot/src/index.js" : "control/migrate-deployment-repair.js";
  if (!/^[0-9a-f]{40}$/.test(manifest.git_commit ?? "")
      || !/^[0-9a-f]{64}$/.test(manifest.files?.[key] ?? "")
      || !/^[0-9a-f]{64}$/.test(manifest.files?.["bot/src/index.js"] ?? ""))
    throw new Error("Sealed release manifest does not identify its migration and application");
  return {applicationDigest: manifest.files["bot/src/index.js"], commit: manifest.git_commit};
}

export function recordStartupAdmission(db: Database, release: MigrationRelease, auditId: string | null) {
  db.query(`INSERT INTO deployment_schema_admissions(application_digest, migration_audit_id) VALUES (?, ?)
    ON CONFLICT(application_digest) DO UPDATE SET migration_audit_id=coalesce(excluded.migration_audit_id, migration_audit_id)`)
    .run(release.applicationDigest, auditId);
  verifyStartupAdmission(db, release, auditId);
}

export function verifyStartupAdmission(db: Database, release: MigrationRelease, auditId?: string | null) {
  const table = db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deployment_schema_admissions'").get();
  const row = table && db.query(`SELECT admission.migration_audit_id
    FROM deployment_schema_admissions admission
    WHERE admission.application_digest=? AND
      (admission.migration_audit_id IS NULL OR EXISTS(
        SELECT 1 FROM deployment_migration_audits audit WHERE audit.id=admission.migration_audit_id
      ))`).get(release.applicationDigest) as {migration_audit_id: string | null} | null;
  if (!row || (auditId && row.migration_audit_id !== auditId))
    throw new Error(`The offline schema migration has not admitted this application: ${release.commit}`);
}

export function requireStartupAdmission(directory: string, release: MigrationRelease | null) {
  if (!release) throw new Error("A sealed release is required for installed schema admission");
  const db = new Database(join(directory, "state.db"), {readonly: true});
  try { verifyStartupAdmission(db, release); } finally { db.close(); }
}
