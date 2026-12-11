---
failure: One session search froze Concierge for 154 s: its read timed out, the owner reran it, and a looping Lab-disclosure walk recursed until the stack overflowed
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# Every Concierge page froze for two and a half minutes after one session search

## What was seen

Nightly review (request 99f7fb0f): search request 44ea2aa1 at 07:10:57 UTC waited 20.0 s for the
read worker, timed out, then ran on the owner loop for 153.8 s (43,913 ledger calls, 155 s of CPU,
the thread runnable in all 41 samples) and answered 400. The stalled stack was the Lab-disclosure
thread walk calling itself repeatedly.

## Cause

Two defects. First, the Lab-disclosure walk follows a session to the "local" session sharing its
native id. Two imports of the same ChatGPT conversation both carry that id, so each names the
other: 4841→4842→4841… The walk recursed with no visited set until the stack overflowed, which
surfaced as the 400. 28 sessions (14 pairs) in the ledger have this shape, so any search that
checked Lab visibility on one of them looped. Second, the owner treated a timed-out read as a broken
executor and reran the same search on its own loop, so the expensive work landed on the process every
page depends on.

## Fix

The walk visits each session once. The owner never runs a search itself: a refusal the search
made passes through with its status and code, and a timeout, unavailable reader, invalid answer or
unresolved materialization returns `503 SEARCH_READ_UNAVAILABLE`.

## Acceptance scenario

- **Seed:** two imported sessions with the same native id; an agent reader whose Lab comparison is opening-only.
- **Action:** check whether either session's content is protected (as a session search does).
- **Expected:** the walk returns after visiting both sessions once; a search whose read times out
  returns 503 without running on the owner.
- **Replayable offline:** yes.
