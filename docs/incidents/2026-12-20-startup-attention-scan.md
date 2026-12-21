---
failure: Concierge's deployment rolled back while the new coordinator was still starting and reconnecting to surviving agents.
date: 2026-12-20
fix_commits: []
cause_status: confirmed
---

# Startup attention recovery exhausted the release health window

## What was seen

Deployment run `c9b16896-ebf0-456d-a47d-54ea2d683fe3`, incident
`11b39c7b-e463-47d8-9aff-ce1efc0aa11d`, activated candidate
`7d43e9f62de2ba94753c6a4529ca6be1a910c06c`. In the coordinator journal,
invocation `1e5b10891ce84d1786f29f2c7f4c039e` recorded nine execution adoptions
at 04:43:41Z (December 21 UTC). At 04:43:53Z its recovery phase completed at
91,720 ms uptime, immediately before the request API started. The detached
controller's 90-second functional probe had exhausted its deadline without
the required online event. It restored `86cc649e20d5c6a6296c1617e86d26112483ebfd`.
The first restored invocation also exhausted the window, this time with
Codex model-list responses of 503. On the subsequent restored invocation,
the coordinator was online at 61.4 seconds and the runner paired and Codex
readiness was recorded at about 67 seconds.

## Cause

The candidate's session projection step spent 27,683 ms on a single ledger
statement (fingerprint `c0d64bfdb69487f4`), before execution adoption could
begin. The same fingerprint took 24,785 ms on the subsequent restored
invocation. A read-only `EXPLAIN QUERY PLAN` on the live ledger identified
`SCAN input` followed by turn primary-key lookups and indexed continuation
and attention-marker probes. This is the startup projection's catch-up
query, which walked the accepted-input table even when most rows had no
attention to recover. The candidate also spent 8.5 seconds on Inbox
bookkeeping repair and 26.3 seconds on execution recovery. The full input
scan was a material, avoidable cost shared by the candidate and LKG. The
changed feature files did not introduce this query. The exact timing of the
other startup phases and the runner reconnect can vary with host load.

## Fix

Separate the catch-up into the two disjoint populations it already accepts.
Scan a partial index of failed native turns and seek inputs by the existing
turn index. Scan a partial index of failed or uncertain receipts with no turn.
Preserve the exact input kinds, steering exclusion, continuation exclusion
for bound turns and per-attempt attention marker. These indexes are created
by the additive schema owner ahead of candidate restart. No provider or
release-health requirement changes.

## Acceptance scenario

- **Seed:** A large retained ledger contains ordinary accepted inputs, native failed and parked turns, continued turns, pre-turn failed and uncertain receipts, and already-recorded attention markers.
- **Action:** Start the candidate through the normal detached deployment controller with surviving execution hosts.
- **Expected:** Only the previously eligible missing attention markers are written, once each. The startup attention query is driven by the two partial indexes and indexed turn lookups. The candidate adopts existing executions, reaches online and passes the existing exact-runtime and Codex functional probes within the controller's window.
- **Replayable offline:** no (the selection and marker semantics can be replayed with retained shapes, but the release deadline and runner reconnection require the actual deployment environment).

The incident correction is based on the retained journal, source and read-only
query plan. Tests, reviews and activation were not performed by the repair CLI.
