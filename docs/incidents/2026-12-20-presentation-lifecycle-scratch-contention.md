---
failure: Candidate preparation exhausted two lifecycle deadlines during concurrent scratch database work.
date: 2026-12-20
fix_commits: []
cause_status: best-explanation
---

# Scratch database writes exhausted the release check's time

## What was seen

Deployment attempt `56da0af4-e62f-40ee-860f-17df0673c804` refused candidate
`c62a8d9638bc4895ba7e501ee45a41845a6c3205` during preparation. The last-known-good
release `88a927d29042f622cae5b57610ae69108b2d6794` was kept serving. The retained
`candidate-check-failures/56da0af4-e62f-40ee-860f-17df0673c804-presentation/stderr.log`
reports `inbox-prepared-lineage` at its 45,000 ms deadline and `asked-answer` at
its 30,000 ms deadline. Neither child reported a failed assertion. The growth
checks finished and the other lifecycle results did not report failures.

The exact scratch directories created at 02:55:53 UTC survived the failure.
Read-only inspection of the lineage scratch ledger found 238 inputs and 345
owner events, including all 105 old inputs and 125 restart descendants, but no
presentation database. Its main database and WAL were still modified at
02:57:54, over a minute after the outer 45-second deadline. The question-answer
scratch ledger's WAL was last modified at 02:56:22. Its final synthetic web-chat
request had armed the prompt-answer clock but had not yet recorded the reminder
or overdue transition. The retained child output also reports a 401 ms database
statement during dispatch. The serving owner's journal recorded multiple slow
ledger syncs during the check, including a 2,588 ms `fdatasync` at 02:56:28.

## Cause

The lineage fixture generated its entire synthetic seed through separate durable
input and event transactions before starting the projection worker. It also
manufactured the old projection using hundreds of individual writes. The worker
does not observe any intermediate seed, so those additional sync boundaries
prove nothing about its migration. The question-answer fixture was running
separately durable owner operations on the same host concurrently. The scratch
progress and journal support disk contention as the reason both children ran
out of time. They do not measure each child's individual disk waits.

There was a separate confirmed process ownership defect: the release gate
spawned a detached wrapper for the lineage check, and that wrapper spawned
the actual check in a second detached group under a longer deadline. Killing
the outer group did not stop the inner child or clean up its scratch directory.
The later scratch file modifications establish this escape. Neither the previous
foreground-reader repair nor the sign-in skip logging changed either lifecycle.

## Fix

Seed the lineage scratch ledger and the old projection in transactions, retaining
the same rows, ordering, real migration pages and interruption assertions. Batch
the question-answer fixture's synthetic route lookup setup and run its real
owner lifecycle before starting the parallel projection workers. Use the same
lineage child launcher directly from the release gate and standalone entrance,
so the gate's 45-second bound covers the child group that actually owns the work.
Retain phase markers in both fixtures. The 30-second question-answer deadline,
45-second lineage deadline and outer release deadline stay in place.

No tests or reviews were run for this repair. Integration and activation remain
with the external supervisor and detached controller.

## Acceptance scenario

- **Seed:** The normal isolated presentation gate with its disposable scratch state.
- **Action:** Prepare a candidate while the serving host is busy, exercising the question-answer and lineage lifecycles.
- **Expected:** The complete question-answer lifecycle and all lineage migration assertions finish within their respective bounds, with the same durable restart and custody proofs. If the lineage deadline expires, the gate owns termination of the actual child group and cleanup of its scratch directory. Retained phase markers identify unfinished work.
- **Replayable offline:** yes (the existing candidate-owned presentation gate exercises both real lifecycles against disposable state).
