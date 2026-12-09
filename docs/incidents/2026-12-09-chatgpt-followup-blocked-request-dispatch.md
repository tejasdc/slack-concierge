---
failure: Concierge held new agent requests after a restart when it encountered an already-linked ChatGPT follow-up.
date: 2026-12-09
fix_commits: []
cause_status: confirmed
---

# ChatGPT follow-up blocked request dispatch

## What was seen

The server release passed functional health on Dec. 9. Two marked native requests
remained held before provider execution. The dispatcher repeatedly logged a
duplicate attempt identity while reconciling historical ChatGPT requests.

## Cause

The startup sweep skipped requests that were themselves the original answer
obligation. A follow-up already linked to an earlier obligation also appeared in
the historical request scan. The sweep attempted to create a second record for
that request and stopped before dispatching retained requests.

## Fix

Recognize every request already linked to an answer obligation before trying to
classify historical requests. Leave its existing obligation, attempt and answer
records in place.

## Acceptance scenario

- **Seed:** An open agent task with a ChatGPT context follow-up linked to its original obligation.
- **Action:** Run historical reconciliation twice.
- **Expected:** Both passes succeed. The follow-up remains on the original obligation and gains no second obligation.
- **Replayable offline:** Yes, through the disposable ChatGPT tool-read acceptance fixture.
