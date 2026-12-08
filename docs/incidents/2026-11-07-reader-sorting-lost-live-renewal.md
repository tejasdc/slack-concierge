---
failure: A Reader sorting continuation cancelled its own live renewal and later saves waited for an unrelated wake.
date: 2026-11-07
fix_commits: []
cause_status: confirmed
---

# Reader sorting went unwatched after a continuation

## What was seen

Reader accepted the pstack iPhone share at 2026-11-19 06:05:25 UTC. The Inbox accepted that exact share at 2026-12-05 05:42:45 UTC, after a DSPy request woke the sorter and it drained the backlog. The Inbox had shown the late arrival as an ordinary new capture. The December 5 investigation already raised this issue. [Existing report](https://thnkr.ing/todos?todo=candidate-d0bb3e9c8d0cb788b1c372d26ae9b18a2c2151b12b04ded9).

## Cause

On November 7 at 02:16:52.656 UTC the owner expired watch cae3f8fc89a6 and inserted successor 2502b8d5d05c in series e4dbf6fd85ed. The Codex continuation, concierge:8325, mistook the successor for a separate duplicate after seeing the old expiry. The retained cancel command used action cancel-duplicate-reader-watch-2502b8d5d05c. The ledger records the only live renewal cancelled at 02:19:18.671 UTC and the cancellation notice says “You cancelled it.”

## Fix

Concierge keeps the Reader queue watched for the standing role. The Inbox byline shows when a late share was made and when it arrived. [Watch contract](../architecture/WATCHES.md#reader-sorting-on-the-server), [Inbox contract](../contracts/native-inbox.md#delayed-reader-shares).

## Acceptance scenario

- **Seed:** a bound Reader sorter, a positive due count and no live registration.
- **Action:** observe the queue, cancel the predecessor and keep the first wake queued past the retry boundary.
- **Expected:** one admitted wake and one armed successor. An empty queue stays quiet. A deliberately delayed iPhone share keeps its text and identity with both dates in the byline.
- **Replayable offline:** yes, in the role-file watch fixture.
