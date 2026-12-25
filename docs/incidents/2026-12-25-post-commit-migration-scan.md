---
failure: Concierge's request API was unavailable for 233.836 seconds during release 33f4fb6d.
date: 2026-12-25
fix_commits: []
cause_status: confirmed
---

# Post-commit structural check delayed release startup

## What was seen

The request surfaces closed at 14:54:33.124 UTC and reopened at 14:58:26.960 UTC.
Schema comparison took 915 ms, the recovery pin 135 ms, and the schema import
26.083 seconds. The post-commit structural checks took 199.696 seconds. Backup
retention took 11 ms and new service recovery took 181 ms.

## Cause

The old check scanned old data and index pages for tables affected by new indexes
or triggers. The transaction had already committed.

## Fix

The repair validates the intended
catalog and changed foreign-key relationships before commit, records the nightly audit
obligation in that transaction, and reopens the verified schema. The separate audit
checks the full structure and foreign keys on a detached, consistent SQLite snapshot.
The catalog gate verifies table constraints even when an existing table has all the
expected column names. It compares column definitions by name so an additive upgrade
can store columns in a different order than a fresh ledger.
The deployment reserves the snapshot lock before claiming a run and replans the
recovery copy when a newer candidate supersedes the selected one. Detached
certification records the eligible set in a single receipt, so an interrupted
receipt write cannot put an already certified migration back into recovery.
The migration verifies every field of the audit obligation before committing
and after reopening. Backup plan refusals preserve the serving coordinator, and
the nightly copy can acquire its lock while a release waits for active providers.
The installed Linux owner opens the writable ledger only after the offline
migrator has admitted its sealed application bundle. If systemd restarts before
that commit, it cannot apply the schema during the publication window.

## Acceptance scenario

- **Seed:** A disposable ledger with historical turns, a same-name table missing its
  primary key, a wrong trigger, and an orphan.
- **Action:** Try to migrate the wrong trigger, then add the correct trigger and kill
  the migration process after commit. Audit a detached copy while issuing later writes.
- **Expected:** The wrong table and trigger roll back. The committed obligation survives the
  crash. The audit reports the orphan, retains recovery evidence and preserves later writes.
- **Replayable offline:** yes, using the fixtures below.

Run `bun run bot/scripts/migration-check-scope-fixture.ts` and
`bun run bot/scripts/migration-audit-acceptance.ts` from the repository root. The
fixtures use disposable ledgers and check rejection of a wrong same-name object,
scoped foreign-key refusal, a trigger added over historical rows, a killed migrator
with a durable committed obligation, and a failed snapshot audit. They also measure
write latency and WAL growth during the subsequent audit and verify later writes
survive it. The fixture uses a disposable disk-floor rule. Production runs use the
host rule and need sufficient storage before an installed check can start.

Run `bash bot/scripts/deployment-preactivation-failure-fixture.sh` to exercise a
busy snapshot lock in both publication modes and both directions of backup-plan
supersession. The audit fixture also forces an error before certification and
kills the auditor after certification. The retry keeps an unavailable recovery
visible and leaves both certified migrations settled even after pruning one copy.
The fixtures also cover an audit trigger that ignores or rewrites an insert,
a release rejected before activation, an unpublished copy from the old backup
location, a case-only column rename, and retention across aliases of one inode.
`bun run bot/scripts/release-schema-admission-fixture.ts` exercises the retained
launcher, supersession, early restart, recovery after the runner dies, and
normal admission for both changed and unchanged schemas on a disposable ledger.
