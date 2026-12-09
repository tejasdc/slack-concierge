---
failure: A marked Ableton request on the Mac received unrelated Interest cards and missed the Ableton card.
date: 2026-12-09
fix_commits: []
cause_status: confirmed
---

# Peer Interest matching used earlier work

## What was seen

A narrow server writing probe selected one linked Ableton card. The same marked
request sent to the Mac received three other cards and missed Ableton.

## Cause

The peer sender attaches earlier work before delivering a request. Interest
matching used the expanded peer prompt, so earlier subjects competed with the
current ask. A disposable replay with the same envelope shape and synthetic
history reproduced the original subject falling out of the three-card selection.

## Fix

Keep the exact ask alongside the expanded prompt across peer delivery and retry.
The receiver uses it only for the exact accepted request with human work
provenance. A delivery without verified original words runs without Interest
context.

## Acceptance scenario

- **Seed:** An authorized peer request about Ableton whose delivery preamble mentions three unrelated topics.
- **Action:** Replay the envelope through the real peer receiver and Interest selector using disposable server state.
- **Expected:** The expanded wording reaches the accepted request, and only the Ableton card is selected. An older or invalid attestation makes no private lookup.
- **Replayable offline:** Yes, through the accepted-input admission fixture.
