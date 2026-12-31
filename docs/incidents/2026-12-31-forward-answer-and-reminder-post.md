---
failure: Concierge published one answer twice when the same agent turn answered a forwarded question and an hourly update reminder.
date: 2026-12-31
fix_commits: []
cause_status: confirmed
---

# One reply appeared twice in the phone OS thread

## What was seen

At 17:37:52 UTC the Inbox saved two 607-character posts from the same Claude
Code session and run. The forwarded reply answered the latest message. The
explicit progress post replied to an older capture in the same topic. The
two retained event IDs are `post:forward:ceca8612-26c2-45e9-9a3a-2c8425ccead9`
and `post:e8c008a1-9d20-4776-b97f-7312d056e0c1`.

## Cause

The hourly reminder asked the agent to post an update even if a forwarded
question came into the same turn. Concierge's reminder guard looked only for
an explicit post on the older request's root. The visible answer from that
very turn used the forwarded-request path and landed under another root of
the same topic.

## Fix

A visible forwarded answer from the exact agent and reminder turn satisfies
the reminder in the same main topic conversation. The reminder-specific
progress command refuses a second publication once that answer is present.
The original forwarded answer retains its author and reply target. This
follows [decision: fix-protocols-never-hide-duplicates] and leaves the retained
incident posts available.

## Acceptance scenario

- **Seed:** An hourly reminder opens on an ongoing request. A marked agent
  question goes to that worker under another root of the same topic.
- **Action:** Publish the forwarded prompt answer. Attempt the separate hourly
  progress post, then declare the turn done.
- **Expected:** Concierge refuses the second publication, accepts the outcome
  and retains one answer attributed to the worker at the forwarded target.
- **Replayable offline:** yes (`bot/scripts/thread-post-clock-fixture.ts`).
