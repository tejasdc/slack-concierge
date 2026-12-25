#!/usr/bin/env bun

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { auditReceiptFolder, migrationAudits, pendingAudits, schemaVersion, writeAuditReceipt } from "../src/migration-audit";
import { checkSqliteBackup, isVerifiedBackup } from "../src/verified-sqlite-backup";

const state = realpathSync(process.env.CONCIERGE_STATE_DIR ?? "");
const source = realpathSync(join(state, "state.db"));
const receipts = auditReceiptFolder(state);
const overdueMs = 36 * 60 * 60 * 1000;
const workspace = process.argv[2];
if (!workspace || !workspace.startsWith("/") || resolve(workspace) !== realpathSync(workspace) || workspace === dirname(source))
  throw new Error("Provide an existing private audit workspace outside the live ledger directory");
const workStat = statSync(workspace);
if (workStat.uid !== process.getuid!() || (workStat.mode & 0o077) || !workStat.isDirectory())
  throw new Error("The audit workspace must be private and owned by the caller");

// The host invokes under flock on a stable workspace lock. Only this fixed private subfolder
// is disposable. A SIGKILL can leave one copy here, which the next lock holder removes.
const staging = join(workspace, "migration-snapshot");
const snapshotPath = join(staging, "snapshot.db");
function pruneCertifiedCopies() {
  // Use the sealed migrator's retention policy, including its current audit obligations.
  const migrator = Bun.main.endsWith(".ts")
    ? resolve(import.meta.dir, "migrate-deployment-repair.ts")
    : join(dirname(Bun.main), "migrate-deployment-repair.js");
  // Deployment holds this lock while it selects or commits a migration recovery.
  // The full audit runs outside it; only the short retention step needs serialization.
  const result = Bun.spawnSync(["/usr/bin/flock", join(state, ".migration-snapshot.lock"),
    process.execPath, migrator, "--prune-only"]);
  if (result.exitCode !== 0)
    throw new Error(`Certified recovery retention failed: ${result.stderr.toString().trim()}`);
  console.log(JSON.stringify({event: "migration_audit_retention", ...JSON.parse(result.stdout.toString())}));
}
const live = new Database(source, {readonly: true});
let audits;
try { audits = pendingAudits(live, state); } finally { live.close(); }
rmSync(staging, {force: true, recursive: true});
if (!audits.length) {
  pruneCertifiedCopies();
  console.log(JSON.stringify({event: "migration_audit_idle"}));
  process.exit(0);
}

const attempt = randomUUID();
const startedAt = Date.now();
const attemptPath = join(receipts, `attempt-${attempt}.json`);
const unavailableRecovery = audits.filter(audit => !isVerifiedBackup(audit.backup_path));
const eligible = audits.filter(audit => !unavailableRecovery.includes(audit));
const recoveries: string[] = [];
for (const audit of eligible) {
  const priorPath = join(receipts, `${audit.id}.json`);
  if (existsSync(priorPath)) {
    const prior = JSON.parse(readFileSync(priorPath, "utf8"));
    if (prior.status === "started") recoveries.push(prior.attempt);
  }
  writeAuditReceipt(priorPath, {status: "started", auditId: audit.id, attempt, startedAt});
}
const overdue = audits.filter(audit => startedAt - audit.committed_at > overdueMs).map(audit => audit.id);
const affected = eligible.map(audit => audit.id);
const attemptReceipt = {attempt, startedAt, affected, overdue, migrations: audits, unavailableRecovery,
  interruptedAttempts: [...new Set(recoveries)]};
if (unavailableRecovery.length)
  console.error(JSON.stringify({event: "migration_audit_recovery_unverified", ...attemptReceipt}));
if (!eligible.length) {
  writeAuditReceipt(attemptPath, {...attemptReceipt, status: "recovery_unverified"});
  pruneCertifiedCopies();
  process.exit(1);
}
writeAuditReceipt(attemptPath, {...attemptReceipt, status: "started"});

let snapshot: {id: string; bytes: number; schemaVersion: number; covered: string[]} | undefined;
try {
  mkdirSync(staging, {mode: 0o700});
  const helper = Bun.main.endsWith(".ts")
    ? resolve(import.meta.dir, "../../scripts/diagnostic-sqlite-snapshot.py")
    : join(dirname(Bun.main), "diagnostic-sqlite-snapshot.py");
  const capacityPolicy = workspace.startsWith("/build/") ? ["--build-audit-scratch"] : [];
  const copy = Bun.spawnSync(["/usr/bin/flock", "-n", join(state, ".migration-snapshot.lock"),
    "/usr/bin/python3", helper, source, snapshotPath,
    "--max-bytes", String(48 * 1024 ** 3), "--max-seconds", "1800", "--max-wal-growth", String(128 * 1024 ** 2),
    ...capacityPolicy]);
  if (copy.exitCode !== 0) throw new Error(`Snapshot refused or incomplete: ${copy.stderr.toString().trim()}`);

  const isolated = new Database(snapshotPath, {readonly: true});
  try {
    snapshot = {id: attempt, bytes: statSync(snapshotPath).size, schemaVersion: schemaVersion(isolated), covered: []};
    const contained = new Set(migrationAudits(isolated).map(audit => audit.id));
    snapshot.covered = affected.filter(id => contained.has(id));
    if (snapshot.covered.length !== affected.length) throw new Error("Snapshot did not contain every selected migration");
    checkSqliteBackup(isolated);
  } finally { isolated.close(); }

} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  const failure = {...attemptReceipt, event: "migration_audit_failed", status: "failed", snapshot,
    finishedAt: Date.now(), reason: reason.slice(0, 2048)};
  writeAuditReceipt(attemptPath, failure);
  for (const audit of eligible)
    writeAuditReceipt(join(receipts, `${audit.id}.json`), {...failure, auditId: audit.id});
  console.error(JSON.stringify(failure));
  process.exitCode = 1;
} finally {
  rmSync(staging, {force: true, recursive: true});
}
if (process.exitCode) {
  pruneCertifiedCopies();
  process.exit(process.exitCode);
}

// One durable certificate settles the entire verified set. No obligation can
// become prunable between individual receipt writes. A later error or process
// death cannot replace the certificate with an attempt failure.
const finishedAt = Date.now();
writeAuditReceipt(join(receipts, `certificate-${attempt}.json`),
  {...attemptReceipt, status: "passed", covered: affected, snapshot, finishedAt});
console.log(JSON.stringify({event: "migration_audit_passed", ...attemptReceipt, snapshot, finishedAt}));
// A crash after certification leaves retention for the next (possibly idle) audit.
pruneCertifiedCopies();
if (overdue.length || recoveries.length)
  console.error(JSON.stringify({event: "migration_audit_delayed_or_interrupted", ...attemptReceipt}));
if (overdue.length || recoveries.length || unavailableRecovery.length) process.exitCode = 1;
