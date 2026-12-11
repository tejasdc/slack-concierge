---
failure: The Mac ran out of disk space again after its only warning for a six-day low-space episode.
date: 2026-12-11
fix_commits: [1102c94b]
cause_status: confirmed
---

# Mac disk space ran out after one early warning

## What was seen

On December 5 the server Inbox accepted a warning at 19.8 GiB free. During
the same early-warning episode, the Mac later reached 0.26 GiB, recovered to
18.06 GiB and then fell again to 0.38 GiB on December 11. The Mac recorded
SQLite disk-full failures and refused a new request.

## Cause

The Mac only sent one notice per early-warning episode and the episode did
not reset until 25 GiB. The partial recovery could therefore leave the
second drop silent. The retained notice, Mac upkeep state and measured
readings all identify the same episode.

## Fix

The existing upkeep also records an urgent crossing below 12 GiB. The
urgent warning rearms at 16 GiB independently of early recovery, so it
catches a subsequent fall after a partial recovery. Each crossing has a
durable receipt and the same authenticated server Inbox destination.

## Acceptance scenario

- **Seed:** An acknowledged early warning with its episode still open.
- **Action:** Observe 11, 0, 15, 11, 16, 11, 7 and 0 GiB in that order.
- **Expected:** Two urgent warnings in the same early episode. A receipt
  for one never consumes the other, even after a retry or recovery.
- **Replayable offline:** yes. Run `python3 scripts/mac-disk-maintenance-test.py`
  and `bun bot/scripts/mac-disk-warning-ingress-fixture.ts`.
