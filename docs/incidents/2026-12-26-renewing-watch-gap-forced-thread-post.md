---
failure: Inbox demanded another thread post during a brief gap in a named renewing watch.
date: 2026-12-26
fix_commits: []
cause_status: confirmed
---

# A renewing watch's coverage gap forced a thread post

## What was seen

The phone OS request named its watch at 7:39 AM Eastern. Two renewals kept
the same series and holder. At 12:31:08 PM the hourly rule asked for a visible
update. The agent posted at 12:32:06 PM and named the latest watch again.

## Cause

The second successor was still named through its series. Its observation
cursor had last advanced at 12:30:50 PM and advanced again at 12:31:15 PM,
across a Concierge activation. The reminder ran inside that gap. The
hourly clock correctly refused to claim continuous observation but treated
that uncertainty as though no future watch wake existed.

## Fix

A named active renewing series continues to own the request's next wake.
Its observation gap remains in the retained watch evidence and can trigger
one quiet recovery check. The hourly clock and its outcome rule stop
requiring thread posts in that state. Ending the series restores ordinary
recovery. One-shot watches still need confirmed coverage.

## Acceptance scenario

- **Seed:** An open thread request with a partial naming a renewing file watch.
- **Action:** Change the file twice, interrupt the latest watch's observations, and let the ordinary request clock inspect it.
- **Expected:** The original binding still counts. The request remains open without an hourly wake or required progress post. An internal gap check can finish quietly. Ending the series restores ordinary follow-up.
- **Replayable offline:** yes, in the thread post clock fixture using the real watch renewal and observation worker.
