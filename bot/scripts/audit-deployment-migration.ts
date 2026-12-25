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
const live = new Database(source, {readonly: true});
let audits;
try { audits = pendingAudits(live, state); } finally { live.close(); }
rmSync(staging, {force: true, recursive: true});
if (!audits.length) {
  console.log(JSON.stringify({event: "migration_audit_idle"}));
  process.exit(0);
}

const attempt = randomUUID();
const startedAt = Date.now();
const attemptPath = join(receipts, `attempt-${attempt}.json`);
const recoveries: string[] = [];
for (const audit of audits) {
  const priorPath = join(receipts, `${audit.id}.json`);
  if (existsSync(priorPath)) {
    const prior = JSON.parse(readFileSync(priorPath, "utf8"));
    if (prior.status === "started") recoveries.push(prior.attempt);
  }
  writeAuditReceipt(priorPath, {status: "started", auditId: audit.id, attempt, startedAt});
}
const overdue = audits.filter(audit => startedAt - audit.committed_at > overdueMs).map(audit => audit.id);
const affected = audits.map(audit => audit.id);
const attemptReceipt = {attempt, startedAt, affected, overdue, migrations: audits, interruptedAttempts: [...new Set(recoveries)]};
writeAuditReceipt(attemptPath, {...attemptReceipt, status: "started"});

let snapshot: {id: string; bytes: number; schemaVersion: number; covered: string[]} | undefined;
try {
  for (const audit of audits) {
    if (!isVerifiedBackup(audit.backup_path)) throw new Error(`Migration recovery copy is missing or unverified for ${audit.id}`);
  }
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

  const finishedAt = Date.now();
  // Certify the detached image before making any associated recovery copy prunable.
  writeAuditReceipt(attemptPath, {...attemptReceipt, status: "passed", snapshot, finishedAt});
  for (const audit of audits) {
    writeAuditReceipt(join(receipts, `${audit.id}.json`),
      {auditId: audit.id, attempt, status: "passed", snapshot, finishedAt});
  }
  console.log(JSON.stringify({event: "migration_audit_passed", ...attemptReceipt, snapshot, finishedAt}));
  if (overdue.length || recoveries.length) {
    console.error(JSON.stringify({event: "migration_audit_delayed_or_interrupted", ...attemptReceipt}));
    process.exitCode = 1;
  }
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  const failure = {...attemptReceipt, event: "migration_audit_failed", status: "failed", snapshot,
    finishedAt: Date.now(), reason: reason.slice(0, 2048)};
  writeAuditReceipt(attemptPath, failure);
  for (const audit of audits)
    writeAuditReceipt(join(receipts, `${audit.id}.json`), {...failure, auditId: audit.id});
  console.error(JSON.stringify(failure));
  process.exitCode = 1;
} finally {
  rmSync(staging, {force: true, recursive: true});
}
