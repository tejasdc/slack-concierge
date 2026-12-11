---
failure: The Mac repair agent stopped getting health notices after two different notices shared a truncated delivery ID.
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# Mac health notices stopped reaching the repair agent

## What was seen

The first Mac delivery conflict logged on November 29 at 7:44 p.m. Eastern. On
December 11, 42 health notices were still waiting, including the Wi-Fi stall at
5:09 a.m. Eastern. The Mac still recorded new notices while its minute-by-minute
delivery attempts failed.

## Cause

The oldest pending notice had a 3,064-character key. Its truncated delivery ID
was identical to the ID of a different, already accepted notice and the retained
input contained none of the pending notice's text. The owner correctly refused
to change the accepted input. All 45 earlier accepted repair inputs had linked
notice receipts.

## Fix

Derive new delivery IDs from the entire key, keeping the repair-notice prefix
that the Mac uses to recognize sign-in renewals. Commit the accepted input and
the notice receipts together. The existing dispatcher queues or steers that
input, and the next pass recovers the same input if dispatch was interrupted.
Keep earlier inputs and receipts intact.

## Acceptance scenario

- **Seed:** an accepted legacy notice, a pending notice that differs only after
  the truncation boundary, and a newer Wi-Fi notice.
- **Action:** force a receipt write failure and retry. Send another batch with a
  sign-in renewal while the repair session is paused, then let it resume.
  Force a turn insertion failure after accepting a separate renewal notice.
- **Expected:** both waiting notices reach one queued input for the bound repair
  session. No partial queue items or receipts survive the failed attempt. The
  original input and receipt stay intact and the second successful pass queues
  nothing. Renewal reaches the separate browser worker during Pause and after
  the turn insertion failure. The next pass dispatches the same accepted
  repair input. A running repair session receives its input by steering.
- **Replayable offline:** yes. Run `bun run scripts/repair-notice-delivery-fixture.ts`
  from `bot`.
