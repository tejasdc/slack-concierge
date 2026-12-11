---
failure: Concierge froze for 8.2 s while its once-a-minute Codex process audit sweep re-read every audit it had ever recorded
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# Concierge paused 8.2 s during the nightly review

## What was seen

The Dec 11 nightly review (request 407da88e) found an 8,202 ms owner pause at 06:35:33 UTC
labelled with the Codex process audit sweep. The owner's blocked-task records show the thread in
page-read waits (`folio_wait_bit_common`, pread) for 8.4 s inside one statement, with 113 MB of
ledger reads and almost no CPU. A thnkr.ing unit was writing 551 MB and reading 475 MB that minute.

## Cause

Every minute the sweep looked for unfinished audits by joining all 6,454 audit intents ever
recorded to their table rows, turn rows and terminal events, although only 71 turns had no done
marker and none was eligible. Fetching thousands of scattered table rows takes 70 ms from cache
and 690 ms cold; while the disk was busy, those cache misses waited 8.3 s on the owner loop.

## Fix

The sweep reads only the event-id index (intent and done ids both carry the turn number) to find
the unfinished turns, then joins only those. Same candidates (checked: parsed turns equal the turn
column for all 6,454 intents; 71 unfinished either way).

## Acceptance scenario

- **Seed:** a ledger with thousands of finished audit intents and done markers, a few unfinished.
- **Action:** run the audit sweep.
- **Expected:** the same pending turns as before; the statement reads no table rows for finished
  intents (covering-index plan) and no owner pause is labelled with the sweep.
- **Replayable offline:** yes.
