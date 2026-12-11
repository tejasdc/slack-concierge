---
failure: An Inbox brief treated a misheard word as settled and sent the receiving agent to build the wrong feature.
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# An Inbox brief lost transcript uncertainty

## What was seen

The Inbox report recorded that speech recognition wrote “quotes” where Tejas meant verification
codes. His example described how the keyboard offers a code from iMessage. The brief forwarded
“paste quotes copied from Gmail,” and the Jot agent spent two hours on formatted-text pasting.

## Cause

The work request had a place for the brief, but no required declaration of the router’s
transcript review and no structured place for its corrections or doubts.

## Fix

Concierge requires a review declaration when dispatching a rewritten brief for a human
Inbox message. It follows agent relays back to the originating words, saves the review with the request and
displays them beside the brief the recipient receives. The router supplies its assessment.

## Acceptance scenario

- **Seed:** Place a marked voice capture that says “Gmail quotes” in Agent test threads.
- **Action:** Try to dispatch a rewritten brief without its review, then submit it with “quotes” heard, “codes” corrected, and “likely” confidence.
- **Expected:** The first dispatch is refused before a request exists. The receiving agent sees the corrected brief alongside the heard phrase and confidence on the accepted dispatch.
- **Replayable offline:** yes (the disposable Inbox dispatch fixture exercises the owner’s refusal and retained recipient input).
