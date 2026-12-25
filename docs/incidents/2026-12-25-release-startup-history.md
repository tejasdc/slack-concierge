---
failure: Concierge's request API was unavailable for 32.675 seconds during an ordinary release.
date: 2026-12-25
fix_commits: []
cause_status: confirmed
---

# Release startup read settled history

## What was seen

The server journal recorded request surfaces closing at 12:36:35.814 UTC and the
replacement request API completing at 12:37:08.489 UTC. The replacement recorded
10.485 seconds in module load, 3.577 seconds in Inbox bookkeeping and 6.964 seconds
in recovery. The unsettled steering query took 4.675 seconds inside recovery.
After the request API completed, the owner recorded a 5.631-second block during a
historical retained-return lookup and a 7.851-second block while locating steering
identities for an adopted Codex run. These measurements describe the installed release
before this change.

## Cause

Schema initialization repeatedly backfilled legacy claims across retained turns and
steering. The steering recovery query walked settled attempts to find queued and
sending attempts. Inbox bookkeeping gathered human reply history before checking
whether any recovered service request qualified, and used map entries where
the guard needed thread-root IDs.

## Fix

Record legacy claim completion atomically with the backfill. Seek active steering
and artifact recovery through partial indexes, resolve failed unsent native attempts
through their exact accepted-input links and look up a projected turn's claims by
its ID. Keep execution adoption ahead of orphan reconciliation. For the Inbox,
find eligible recovered requests first and check explicit human replies by root.
The separate historical result cleanup reads only turns with recorded posts.
After serving starts, seek late retained returns by the original repair's cutoff,
and seek an adopted Codex run's in-flight steering inputs by their exact placement.

## Acceptance scenario

- **Seed:** Preserve an existing claim, colliding older and newer turns, guidance
  sharing a turn's input key, and guidance with its own key. Include dead queued
  and sending attempts beside a live owner's attempt. Add a recovered service
  thread with a human reply.
- **Action:** Force the guarded migration to roll back on a disposable ledger,
  retry it, reopen the ledger, and run steering and Inbox recovery.
- **Expected:** The retry keeps the original claim and prefers the oldest turn
  before guidance. Both the repair and its completion roll back together. The
  next start skips the backfill. A dead queued attempt fails, a dead sending
  attempt stays ambiguous and a live attempt keeps its owner. Native recovery
  moves a definitely unsent input to the queue once, keeping the original
  accepted identity. An explicit human reply keeps the service thread open.
- **Replayable offline:** yes, with a disposable Bun SQLite ledger and the
  Inbox bookkeeping fixture. Inspect query plans with a settled-history
  population and compare those plans to the installed release timing only
  after a later release.

The disposable check ran the guarded migrator with a forced failure, checked
that neither the backfill nor its marker survived, and then retried. Bun SQLite
plans over 40,000 settled steering rows used the unsettled and unsent partial
indexes. The post-start check retained results at the cutoff, restored later
retained results for both local and peer requests, and found the original
in-flight input through its steering placement. The Inbox fixture exercised
the explicit reply guard, and the adopted Codex Stop fixture covered exact
provider history reconciliation and uncertain outcomes.

The source review found four remaining cases. The correction now protects a
retained human reply before its dialogue event, reuses exact positive evidence
across restarts, maintains outstanding unsent steering separately from superseded
attempts, and records completion of the old retry normalization. The disposable
checks include both missing-event reply shapes, held and canceled replies, an
author correction, 700 unrelated historical replies, and zero remaining steering
candidates after 10,000 failed attempts were superseded.
