---
failure: Marking a thread read on his iPhone showed at once but took 2-5 seconds to confirm, because Concierge's owner waited on the ledger while a large checkpoint copy was running.
date: 2026-12-29
fix_commits: []
cause_status: best-explanation
---

# Read confirmations missed their 1.5 s budget four nights running

## What was seen

thnkr.ing's nightly topic-action report for Dec 29-30 had 107 predicted reads with owner
confirmation p95 2,637 ms against a 1,500 ms target. Action 48adb90b (Dec 29 18:50:12 UTC):
the gateway answered in 32 ms; Concierge's topic mutation took 1,678 ms with 1,949 ms of
ledger wait and a 2,309 ms slow sync, inside a 5,408 ms, 67 MB ledger checkpoint
(18:50:06.8-18:50:12.2). Action 173842ef (19:57 UTC): 5,151 ms delivery, 3,577 ms ledger wait.
Evidence: thinkering `tmp/reviews/2026-12-30-evidence/read-actions-raw.jsonl`.

## Cause

Best explanation, from 24 hours of the owner journal (Dec 29 08:00 UTC to Dec 30 08:00 UTC):
124 checkpoints of about 64 MB ran 4.5 s at the median (8.1 s at most) and occupied 0.55% of
the day, but 52% of them overlapped an owner loop stall of at least 300 ms, against 2.8% for a
random window of the same length. They overlapped 35% of all stall time and 41% of slow-sync
time; copies of 4-16 MB ran 74 ms at the median. The checkpoint never takes the writer lock;
its burst of log reads and database writes competes with the owner's reads and log syncs on
the ledger's loop device (a host trace on the same device saw loop read requests wait up to
4.9 s while the physical disk answered in under 2 ms). Which kernel stage queues the owner's
reads behind the copy has not been observed directly. The remaining 65% of stall time has
other causes (agent disk load, owner reads) and is not addressed by this fix.

## Fix

The checkpoint thread copies once 4 MB of log is waiting on a quiet disk and at 16 MB
regardless of pressure (was 64 MB and 256 MB). Durability is unchanged: PASSIVE on the
checkpoint thread's own FULL connection, and receipts still wait for the sync thread.

## Acceptance scenario

- **Seed:** a scratch WAL ledger receiving about 1.2 MB/s of commits, with the real checkpoint
  worker at the installed thresholds.
- **Action:** run for 30 seconds.
- **Expected:** every full copy is under 6 MB and the log rewinds repeatedly; live, owner
  stalls of 300 ms or more overlapping a checkpoint fall well below the 2026-12-29 share, and
  the nightly read-confirmation p95 is under 1.5 s.
- **Replayable offline:** yes for the copy size and rewind (scratch ledger); no for the live
  stall share (needs the production disk load).
