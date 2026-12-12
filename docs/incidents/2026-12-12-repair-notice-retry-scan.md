---
failure: Retrying repair notice delivery stalled Concierge while it searched unrelated session inputs.
date: 2026-12-12
fix_commits: []
cause_status: confirmed
---

# Repair notice retries stalled Concierge

## What was seen

At 06:35:35.144 UTC on December 12, 2026, the server release `3823e53e` recorded
5.367 seconds of event loop lag and 5.297 seconds of synchronous storage work.
The repair notice retry read took 4.975 seconds (statement fingerprint
`96f92ccadbf19078`).

## Cause

SQLite started from the index of turn attachments. The range for inputs
without a turn contained 102,520 rows, while the repair notice scope contained
15. The release checked scope only after walking the larger range.

## Fix

Keep the null test for turn attachment and remove it from index selection.
SQLite uses the existing scope prefix and sorts those matches by insertion
order. The retry still excludes inputs with a steering attachment or a turn
linked from the execution side. Receipt creation and dispatch are unchanged.

## Acceptance scenario

- **Seed:** Create earlier and later retryable repair notices with action IDs
  that sort opposite their insertion order. Include unrelated input and
  notices with each of the three execution attachment states.
- **Action:** Explain and run the actual retry query in the repair notice
  delivery fixture.
- **Expected:** SQLite seeks by repair notice scope and returns only the two
  retryable inputs in insertion order. The old query fails the scope check.
- **Replayable offline:** yes, using the release's repair notice delivery fixture.
