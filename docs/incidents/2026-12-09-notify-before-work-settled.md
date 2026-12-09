---
failure: A prompt reply saying the outcome was still unknown spent a notification requested for the finished work.
date: 2026-12-09
fix_commits: []
cause_status: confirmed
---

# Requested notification spent before the answer was ready

## What was seen

Tejas asked at 12:59:53 PM Eastern for the October and November token totals
and said “notify me.” In request `2af5280e-28f8-4d2c-a81d-5c0a82f01692`, the
agent posted “I don't have the monthly token totals yet” as a prompt answer
while the work was open. Delivery decision 6336 recorded the send at 1:02:15 PM
Eastern. The worker's final arrived at 1:05:01 PM Eastern and generated no
requested notification. Decision 6338 at 2:49:16 PM Eastern belonged to the
router's reply to the later incident report.

## Cause

The pending marker for human capture
`capture:fd69559fa91723133d1a1eb47141839b86f7d1057a6dd5027bdebc0a6d878db5`
was consumed by the partial post
`post:forward:3e944c82-a454-4fea-a98e-eca36266c4aa`. Timely acknowledgement
and completed work had shared the same notification trigger.

## Fix

The originating input owns the pending promise. Its routing outcome seals the
dispatch decision and its exact settled work supplies the answer. Prompt
answers stay in the thread while the promise waits. A terminal failed reply
can fulfill it. An attempt still assigned for recovery leaves it pending.
Independent agent notices are keyed to the exact post and coalesce when they
name the same answer [decision: notify-me-is-the-command].

## Acceptance scenario

- **Seed:** a disposable Inbox owner with one human notification request and a
  sealed dispatch, plus test cases for terminal failure, linked recovery,
  multiple dispatches and repeated notification requests for the same work.
- **Action:** post a prompt answer saying the result is still unknown, ordinary
  progress, then a completed final. Run a standalone failed final. Complete one
  child before routing ends and complete the remaining children in order after it
  seals. Interrupt one bodyless final before its owner transaction commits and retry.
- **Expected:** exactly one requested event carries the final outcome in each
  settled case. Progress, prompt answers and recoverable attempts leave the
  promise pending. The interrupted final leaves no requested event. Its retry
  targets its own carried prompt post and produces one event.
- **Replayable offline:** yes with `bun bot/scripts/inbox-requested-notification-fixture.ts`.
