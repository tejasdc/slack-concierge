---
failure: Candidate preparation refused after the foreground gateway had retired its blocked read executor.
date: 2026-12-20
fix_commits: []
cause_status: confirmed
---

# Reader retirement was not observed by the composition check

## What was seen

Deployment attempt `56da0af4-e62f-40ee-860f-17df0673c804` refused candidate
`d2b615d7276e148dd134f07e30586ca176d4a7e1` during preparation. The last-known-good
release `88a927d29042f622cae5b57610ae69108b2d6794` remained serving. Retained
`candidate-check-failures/56da0af4-e62f-40ee-860f-17df0673c804-presentation/stderr.log`
names the failure at line 264 of `foreground-composed-fixture.ts`, whose predicate
waits 22 seconds for a signal-zero PID probe to throw.

The scratch fixture had already reached readiness, held the canonical owner,
retained the command, and reached the reader-isolation checks. Its command status
was served at 02:43:50.891 UTC. Reader 0's occupied read timed out after 20,001 ms
at 02:44:10.994, and the gateway logged `foreground_reader_exited` for reader 0
with code 137 at 02:44:11.007. This exit falls within the fixture's subsequent
22-second wait, which nevertheless ran out after 22,392 ms. The owner loop lag
reported at 02:44:22 was consistent with the deliberate 35-second owner stall.
The Codex startup refusal preceded fixture readiness and the blocked read;
its guard returns without starting a daemon. The candidate's only source delta
since the healthy release added sign-in-renewal skip logging.

## Cause

The check used numeric PID existence as its proof of executor retirement while
the actual gateway child had already reported its exit. The gateway owns the
child handle and clears the slot in its exit callback. Signal-zero existence
does not identify the original child or establish its running disposition.
The retained evidence does not establish why the specific PID probe failed to
throw or preserve the PID's kernel state at the time of the disagreement.

## Fix

The fixture asks its own gateway child for its read-capacity snapshot over
existing private IPC and observes the exact slot and original child PID. It
requires the original reader to remain occupied after caller cancellation and
waits for the gateway to observe its exit. The owner-dependent supervisor ping
continues to prove the canonical freeze; the existing 20-second executor
deadline, 22-second retirement wait, independent-read limits, exact command
custody check and recovery checks remain in force. No new product route or
provider configuration is needed.

No tests or reviews were run for this repair. Integration and activation remain
with the external deployment supervisor.

## Acceptance scenario

- **Seed:** The private composed fixture with two live readers and a retained topic.
- **Action:** Freeze the scratch canonical owner, freeze one reader, submit a batch of short-lived reads and let the occupied reader reach its executor deadline.
- **Expected:** Independent reads meet their existing limits, cancellation leaves the occupied reader in place, the gateway observes that exact child's retirement within the wait, a replacement becomes available, and the retained command commits exactly once after the owner recovers.
- **Replayable offline:** yes (the existing candidate-owned foreground composition fixture uses scratch state and no production provider).
