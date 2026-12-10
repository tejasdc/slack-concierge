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
The prior release kept the human's outcome promise pending, while allowing an
agent to independently ring for an interim answer. The three-minute prompt
instructions gave an agent no distinct way to post a research status without
calling it an answer.

## Fix

The owner refuses requested delivery on partial replies and keeps the refusal
on their request receipts. A research status can meet the prompt deadline quietly
while the final carries the checked answer. A requested result notice requires the
exact reply that settled the work.

## Acceptance scenario

- **Seed:** An Inbox work request with a prompt timing obligation and a human outcome notification promise.
- **Action:** Try to notify on a partial answer, send a status while research continues, then file a final.
- **Expected:** The refusal and status leave the promise pending. The posted status satisfies the clock without answering the question. The final produces one requested notification carrying its own words.
- **Replayable offline:** yes, use the asked-answer and requested-notification fixtures on a private ledger.
