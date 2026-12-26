---
failure: Inbox requested another progress post every hour while the next check was already watched.
date: 2026-12-25
fix_commits: []
cause_status: confirmed
---

# Hourly posts during watched requests

## What was seen

The long-release-outage request received reminders 13 through 20 while the same
watch was active and explicitly named on its partial reply. A Kindle reconnect request
also received two hourly reminders while its named watch was active. Its agent posted
after the first reminder and closed the request as failed after the second. It followed
the reminder's instructions, so an actual outcome refusal was not observed on that turn.

## Cause

The hourly thread-post rule deliberately continued through all watches, including an
accepted wait for the exact request. It had been changed to avoid silence in threads
that had no update while their agent held a watch. The outcome rule likewise required
a visible post even when the reminder's request already had a confirmed wait.

## Fix

Use the existing watch lookup to distinguish an accepted wait on this request from
another watch owned by the same holder. Pause the hourly and hold wakes during an
accepted wait. Check the same condition when a reminder turn is already in flight.
Continue the existing useful-update and recovery rules on other requests.

## Acceptance scenario

- **Seed:** An open thread request idle through an hour with a covered watch named on its accepted partial.
- **Action:** Run normal request reconciliation, and end a prior reminder turn while that watch covers the request.
- **Expected:** No new reminder or required post while covered. Ordinary recovery resumes after expiry or a coverage gap.
- **Replayable offline:** yes, in the request standing and thread post clock fixtures.
