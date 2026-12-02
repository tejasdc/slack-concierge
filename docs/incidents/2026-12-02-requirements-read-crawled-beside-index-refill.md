---
failure: The first lookup of his recorded requirements after a Concierge restart took 13.6 seconds and was reported as Concierge degrading.
date: 2026-12-02
fix_commits: []
cause_status: confirmed
---

# A requirements lookup right after a restart took 13.6 seconds

## What was seen

Work-flow supervisor incident `4d6ce1d7-1cee-48ad-8b08-6843c005cb76` reopened at 20:49Z with
`owner_slow_reads`: one slow request in five minutes, 2.3 s of loop blocking, no host pressure.
Concierge had restarted onto a new release at 20:47:34Z. `GET /sessions/v1/requirements` started at
20:47:48.469Z and completed at 20:48:02.054Z: 13,585 ms, of which 805 ms was the recorded wait on the
embedding engine, with no ledger call. The Inbox thread index refill logged
`inbox_entry_index_warmed` (21,978 ms, 2,200 steps) at 20:48:02.032Z, 22 ms before the request ended.
Other requests in those seconds answered in 1 to 10 ms, so the loop was not frozen. The next
requirements read, 35 s later, took 706 ms. The cold read after the 19:54Z restart, which began after
that refill had ended, took 3.5 s.

## Cause

The lookup reads thnkr.ing's failure cases (1,271 files) and his decision record (218 files). After
a restart nothing is remembered, and the reader opened the files one after another, so each file
needed its own turns of the owner's loop. While the thread index refill is running, every turn
first spends up to 12 ms on a refill step, so about 1,500 files cost about as many refill steps.
Reproduced outside Concierge on the same folders with Bun 1.4.2: one at a time, 117 ms idle and
7,989 ms beside a 12 ms-per-turn stand-in for the refill; all together, 27 ms idle and 59 ms beside it.

## Fix

The folder reader asks for every file at once, as it already did for their modification times, so
the read needs a handful of loop turns whatever else the loop is doing.

## Acceptance scenario

- **Seed:** a failure-case folder of 400 files and a decision folder, with a loop that spends 4 ms
  on every turn and yields with `setImmediate`.
- **Action:** read the failure cases and decisions with nothing remembered.
- **Expected:** all records are returned in file-name order and the busy loop took fewer than 100
  turns (it took 350 before the fix, 3 after).
- **Replayable offline:** yes (`bun run scripts/record-folder-read-fixture.ts` in `bot/`, part of the build)
