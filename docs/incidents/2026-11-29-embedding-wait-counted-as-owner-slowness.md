---
failure: A requirements read that waited ten seconds for the embedding engine was counted as Concierge itself being slow and opened a degradation incident while everything else answered in milliseconds.
date: 2026-11-29
fix_commits: []
cause_status: best-explanation
---

# One read waiting on the embedding engine was reported as Concierge degrading

## What was seen

At 21:06:49 UTC on 2026-11-29 `GET /sessions/v1/requirements` (read by thnkr.ing's commit design
check) took 10,445 ms and logged `owner_request_slow` with `awaited_ms: 0`, `db_calls: 0`. The
work-flow supervisor opened degradation incident 3f1fe8b4 for `owner_slow_reads`: one slow request
in five minutes. In the same five minutes the largest loop lag was 252 ms (a different task, at
21:07:52), the presentation worker was caught up, host pressure had no episode, and every other
request answered in 0-79 ms. The next requirements read, at 21:09:15, took 699 ms.

## Cause

Confirmed: the requirements read makes no ledger call. Its only waits are file reads of his records
and embeddings from the meaning index's engine, a separate llama.cpp process (or Workers AI), and
none of those embedding waits was recorded as time awaited outside the owner, so all of it was
judged as the owner's own time.

Best explanation for the ten seconds: his taste profile was last written at 10:02 UTC that day and
no requirements read happened between 07:15 UTC and this one, so this read was the first to see the
changed passages and embedded them again on the shared engine (that call has a 60 s bound; the
question's own embedding is bounded at 6 s, so it cannot account for all 10.4 s). Not observed: the
engine logs no per-call timing, and whether the 10:02 write changed the profile's words was not
checked.

## Fix

Every embedding a request can wait for in the meaning index (a search's question, a compared
question, and his records embedded for comparison, including the step aside for searches) is
recorded as awaited outside the owner, so `awaited_ms` carries it and the slow-request judgement
counts only the owner's own time. `scripts/storage-observation-check.ts` refuses an unrecorded one.

## Acceptance scenario

- **Seed:** a meaning index whose engine takes several seconds to answer, and a taste profile whose
  passages are not yet in the index's document store.
- **Action:** read `GET /sessions/v1/requirements?text=<words>`.
- **Expected:** the request's `owner_request_completed` line shows the engine wait in `awaited_ms`,
  and no `owner_request_slow` line unless the owner's own time exceeded 250 ms.
- **Replayable offline:** yes (a stand-in engine that delays its answer).
