---
failure: A request's holder worked one turn for three hours without posting in his thread and the hourly quiet wake never fired.
date: 2026-12-29
fix_commits: []
cause_status: confirmed
---

# A running turn went 3 h 6 min without a thread post

## What was seen

Tejas asked at 03:04 UTC for a San Francisco New Year's "What's Happening" special edition (capture
`af649cc1`). The Inbox sent request `b952e83b` to the holder at 03:05 UTC. It worked in one Codex turn
from 03:05:15 to 06:13:28 UTC; the first post in his thread was the final reply at 06:11:27 UTC. No
update and no wake in between, against [decision: unanswered-threads-raised-within-the-hour].

## Cause

The quiet scan returned before any wake whenever the holder had a running turn (standing `working`), so
the thread-post clock never ran for a long single turn. A return that joined the running turn at 03:11
used ordinary service-input admission, so a wake would have reached it the same way.

## Fix

A `working` standing now follows the same thread-post clock as `waiting` and `quiet`: one hourly wake,
same pacing and three-wake stall bound; a running turn no longer clears the no-post streak; a still
queued earlier wake blocks another; no hold wake for working holders.

## Acceptance scenario

- **Seed:** request created at T, holder turn running from T+6 s, no thread post.
- **Action:** scan at T+59 min, then past T+60 min plus one recheck interval.
- **Expected:** no wake before the hour; exactly one `request-quiet:` wake to the holder after; none on the next scan. A post at T+40 min moves the next wake to an hour after it. Three wakes with no post stall the request.
- **Replayable offline:** yes (`bot/scripts/thread-post-clock-fixture.ts`)
