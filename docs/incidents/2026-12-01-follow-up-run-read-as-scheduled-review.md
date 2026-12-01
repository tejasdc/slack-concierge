---
failure: An agent read a 40-second follow-up run in the nightly review session as the nightly review itself, because the session's timing showed only its latest run.
date: 2026-12-01
fix_commits: [969cfe5d, 860c7202]
cause_status: confirmed
---

# The nightly review was reported as running for 40 seconds

## What was seen

On 2026-12-01 an agent investigating the nightly review read `sessions context` for the
thnkr.ing nightly review session and reported that the overnight review ran 40 seconds at
2:04 AM. The scheduled firing (input saved-repeat:12834:32, run a59fe4b7) actually ran
06:00:00–06:57:53 UTC and answered with its report. The 40-second run, 07:04:58–07:05:38,
was a repair return in the same conversation. No interface showed Tejas the wrong figure.

## Cause

The session view's timing describes the latest run, whatever started it, and carried no run
identity. The scheduled-work field showed only the next queued firing, so nothing an agent
read reported the last firing or its result.

## Fix

An agent's `sessions context` for a local session now returns `runs`: the run and input the
timing describes, and the last scheduled firing with its own run and times, how its execution ended, whether it left answer
text, and the exact outcome it declared, plus how many booked firings were skipped since. No
field claims the review succeeded: execution, answer text and coverage are separate facts. Timing
fields for existing clients are unchanged.

The first installed read showed the firing starting Nov 30 06:00: a booked firing's turn row
records its start when the previous firing books it, a day early. The firing's start now comes
from the provider's own start record.

## Acceptance scenario

- **Seed:** a session whose last scheduled firing ran 57 minutes and answered, followed by a
  40-second return; and sessions whose last firing failed, was cancelled, finished without an
  answer, or never happened.
- **Action:** read the agent context, with the firing's turn row carrying the stale start from
  the day before.
- **Expected:** timing names the follow-up run and says it is not a scheduled firing; the last
  scheduled firing is the 57-minute run, started Dec 1 06:00, with its declared response; failed and cancelled
  firings show that execution, a finished run with prose that declared failure shows the failure,
  no success flag exists, and a never-fired schedule has no last firing.
- **Replayable offline:** yes (`bot/scripts/scheduled-firing-evidence-fixture.ts`)
