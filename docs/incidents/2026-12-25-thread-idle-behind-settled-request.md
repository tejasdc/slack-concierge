---
failure: A session finished its last request in an open thread, left one choice card for Tejas and did nothing for 94 minutes although other work in the thread did not depend on him.
date: 2026-12-25
fix_commits: []
cause_status: confirmed
---

# Open thread sat idle behind one question

## What was seen

concierge:12233 (the Mac Studio compute thread) finished its last request "Quit both and recheck" as completed at
02:31 UTC, ended its turn at 02:40 with one needs-you choice card (a MacBook lid test) and did nothing until Tejas
pressed the Action Button at 04:12, although a Qwen pilot and a friend's installer in the same thread did not depend on him.

## Cause

Every clock watched open requests: the hourly quiet clock scans requests with no outcome, and Inbox thread upkeep
works from open requests. Once the last request settled, nothing was open, so nothing could wake the holder.

## Fix

An hour after a settled request's final reply and its holder's last turn, an open thread whose latest request ended
completed or waiting on his decision wakes the holder once (`request-parked:<request>`), unless he wrote in the
thread since, a newer request exists, the holder is running or queued, or the topic is closed. A holder that says
"nothing else remains" in the thread is not woken again. No phone notice.

## Acceptance scenario

- **Seed:** Open topic; request settled completed; holder's last turn ended 9 minutes later; nothing since.
- **Action:** Scan 59, 61, 70 and 90 minutes after the holder's last turn.
- **Expected:** No wake at 59, exactly one at 61, none after; none when the topic is closed, the holder is running, he wrote, a newer request exists, or the request failed or is open.
- **Replayable offline:** yes

Run `bun bot/scripts/parked-thread-wake-fixture.ts` from the repository root.
