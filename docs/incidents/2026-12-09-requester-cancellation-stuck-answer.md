---
failure: The stuck-work watch described a requester cancellation as a finished answer still waiting to go back.
date: 2026-12-09
fix_commits: []
cause_status: confirmed
---

# Requester cancellation counted as a stuck answer

## What was seen

The 12:37 p.m. Eastern notice named one event, `b964ef57-3794-45c7-93da-2ce69b78c1e2`.
The final belonged to request `79320239-70ae-42fa-816e-8379f44ce1ce`. Its requester
explicitly canceled the held request at 12:21 p.m. Eastern, before a worker turn started.
The event was still recorded when the audit ran. At the time, startup reconciliation
was blocking ordinary request dispatch with the
[duplicate ChatGPT attempt error](2026-12-09-chatgpt-followup-blocked-request-dispatch.md).
After that fix was installed, the requester confirmed the exact cancellation return
reached its running conversation. The worker did not run.

## Cause

The undelivered-return audit and stuck-work watch treated a cancellation final with
no return yet as an unanswered result. A requester can already read the cancellation
from its own control receipt.

## Fix

The shared query now excludes the retained control final from an explicit requester
cancellation. It keeps normal return delivery, including an explicit return chosen by
the requester, and still counts a disappeared answer or a worker ending unexpectedly.
No historical rows need rewriting. After restart the same rule evaluates retained finals.

## Acceptance scenario

- **Seed:** Local and peer request finals recorded for more than ten minutes without
  an accepted return. Include requester cancellations, a worker cancellation, a
  failure and a finished answer.
- **Action:** Read the audit and the watch's bounded candidate set.
- **Expected:** Requester cancellations stay out. Missing worker results remain
  eligible and the selected event IDs preserve their original identity.
- **Replayable offline:** Yes, through the quiet service notices fixture.
