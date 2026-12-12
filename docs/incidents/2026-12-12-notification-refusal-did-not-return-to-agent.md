---
failure: The courier refused a requested phone notification without telling the agent who sent it.
date: 2026-12-12
fix_commits: []
cause_status: confirmed
---

# The sending agent heard nothing when the notification was refused

## What was seen

On December 11 at 11:57 p.m. Eastern, the biryani recommendation posted in
the Inbox after Tejas said “Notify me.” The courier refused its first requested
dispatch with `no-policy-only-proof`. The app-only filing committed after the
refusal. The decision had zero devices and the post had no sending outbox entry.

## Cause

The courier claimed the exact post before its asynchronous policy reads finished.
The requested dispatch reached that claim before the quiet filing could prove
there had been no transport attempt. The refusal logged the reason locally.
There was no feedback from the courier to the answer’s originating session.

## Fix

The app commits a quiet filing and its claim together. Concierge accepts private
courier failure evidence bound to a retained attention event and uses the exact
answer or question source to return it to the originating agent.

## Acceptance scenario

- **Seed:** Post a completed forwarded answer with an explicit notification request
  into a disposable Inbox thread. Keep the original answer and reply source.
- **Action:** Submit a simulated provider failure for its notification twice.
- **Expected:** The answer’s agent receives one service input with the failure
  reason. The Inbox router receives no copy and no push is queued by the feedback.
- **Replayable offline:** yes (use the private-ledger requested notification fixture).
