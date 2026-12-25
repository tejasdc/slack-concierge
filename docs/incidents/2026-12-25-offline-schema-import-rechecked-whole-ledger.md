---
failure: A schema update kept Concierge unavailable while migration rechecked the whole ledger.
date: 2026-12-25
fix_commits: []
cause_status: best-explanation
---

# Schema import held the connection open for over a minute

## What was seen

On December 25 at 04:36 UTC, request surfaces closed and did not reopen for 102.407 seconds. The deployment controller measured 67.013 seconds in offline schema import while adding two request hold fields. The new service then spent about 20 seconds in startup blockage. A separate ordinary release at 05:19 UTC had a 27.277-second gap with no schema import; it is outside this correction.

## Cause

When a schema changed, session schema initialization ran an unscoped foreign-key check over the growing ledger inside the stopped-service transaction. The controller also performed migration checks, but its check scope came from the preflight plan and could miss a same-column table rebuild. The 67.013-second phase is measured; the precise share spent in the foreign-key scan was not separately timed.

## Fix

The offline migrator compares its actual before and after schema. It validates foreign keys before commit for additive changes on affected tables and runs the full check for a rebuilt or removed table or unassignable change. Failed foreign-key validation rolls back. The serving startup keeps its full check. Integrity checks remain after commit.

## Acceptance scenario

- **Seed:** A scratch ledger missing an additive request column, with a retained verified backup.
- **Action:** Run the offline schema import under a stopped fixture service.
- **Expected:** The column is restored and integrity and foreign-key checks pass. If the affected table contains a broken reference, the import rolls back, retains the missing column, and fails the same way on retry. A same-column table rebuild selects the whole-ledger check.
- **Replayable offline:** yes (use the migration scope fixture and a scratch ledger; never copy the live ledger with a raw command).
