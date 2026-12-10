---
failure: An interim research answer rang before the agent had checked its findings.
date: 2026-12-10
fix_commits: []
cause_status: confirmed
---

# An unchecked research answer reached the phone

## What was seen

At 1:53:28 PM Eastern on December 10, thnkr.ing recorded send decision 6354
for the Jot research reply. Tejas reported that the agent was still researching
and had sent him a half-done answer with an incorrect claim.

## Cause

The reply was marked as a partial answer with an explicit notification request.
The prior release kept the human's outcome promise pending while the working
agent's request protocol explicitly recommended adding a notification to an
interim answer. Concierge accepted the agent's announced partial with that flag.

## Fix

The request protocol tells agents to use quiet partials, state only what they
already know reliably, and say what they are still checking. The owner refuses
notification on any reply declared partial and retains the refusal on the request.
The finished answer and any requested notification belong to the final reply.

## Acceptance scenario

- **Seed:** An Inbox work request with a prompt timing obligation and a human outcome notification promise.
- **Action:** Try to notify on a partial answer, post it quietly, then file the finished answer as a final.
- **Expected:** The first action is refused and retained on the request. The posted partial preserves the promise. The final produces one requested notification carrying its own words.
- **Replayable offline:** yes, use the requested-notification fixture on a private ledger.
