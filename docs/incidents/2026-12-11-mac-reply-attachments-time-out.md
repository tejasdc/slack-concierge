---
failure: Mac replies with recordings remained open while the server repeatedly abandoned their file transfers.
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# Mac replies with recordings stayed open

## What was seen

Three Gari requests had completed replies and 11 attachment entries in the Mac's
custody. The server recorded neither the original final replies nor their files.
The Mac exhausted its push retries and kept advertising the retained replies.
The server logged an error reading the responder on each failed pull.

## Cause

The Mac returned HTTP 200 and started sending the complete replies, with encoded
bodies of about 27–48 MB. On the peer link a separate probe received about 11 MB in
25 seconds. The usual 20-second status-read deadline cut off the reply body during
transfer. The body decoder turned its read failure into null, and reconciliation
passed that null to the recorder as if it were the full reply.

## Fix

The origin gives an exact reply pull time to finish while bytes keep arriving,
with the existing response-size limit and a timeout when bytes stop. It checks
the advertised event, responder and number of files before handing the result to
the existing recorder. A failed pull leaves the request open even after the
sender's push retries end. A successful pull uses the same event identity and
attachment custody as a push.

## Acceptance scenario

- **Seed:** A peer retains a final reply with files after its push deadline.
- **Action:** Interrupt one pull, then let the same reply transfer over a link
  that keeps sending bytes past an ordinary status read's deadline.
- **Expected:** The interruption records no final and the next pull settles the
  original request once, with its original responder and all files.
- **Replayable offline:** Yes. The peer answer guarantee and peer custody
  fixtures cover transport progress, interruption, recovery and settlement.
