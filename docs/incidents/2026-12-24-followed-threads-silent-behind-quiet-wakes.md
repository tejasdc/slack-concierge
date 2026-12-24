---
failure: Two followed threads stayed silent for hours: one agent answered every hourly wake with a quiet reply, the other waited a day behind its own watch.
date: 2026-12-23
fix_commits: []
cause_status: confirmed
---

# Followed threads went silent although the hourly clock was running

## What was seen

On December 23 two threads Tejas follows had no visible update for hours. concierge:9427 was woken every
hour by the quiet clock and never posted: each wake was answered by a quiet progress reply or by a turn
simply ending, and either reset the clock. concierge:12233 waited about a day behind its own memory-reserve
watch and never asked whether another route existed.

## Cause

The quiet clock measured "any word on the request" (a progress reply, a final reply, the holder ending a turn),
none of which appears in his thread. It also left alone any holder with a live watch or a held next turn, so
a long hold produced no wake at all.

## Fix

For a request that works for an Inbox thread, the hourly wake is due one hour after the last post he can read in
that thread; a wake's turn cannot declare an outcome other than failed until it has posted there (or closed the
request); a live watch or hold no longer suppresses the wake; and a hold or watch lasting 30 minutes gets exactly
one wake per episode asking the agent to route around it. No wake rings his phone.

## Acceptance scenario

- **Seed:** A thread request quiet for an hour; another held by usage for 30 minutes; another waiting on a one-shot watch that expires.
- **Action:** Scan the clocks; answer the wake with a quiet partial; end the wake's turn with done; post in the thread.
- **Expected:** One hold wake per hold; an hourly wake despite the quiet partial; the outcome refused until the post; the expired-watch holder woken; no phone notification.
- **Replayable offline:** yes

Run `bun bot/scripts/thread-post-clock-fixture.ts` from the repository root.
