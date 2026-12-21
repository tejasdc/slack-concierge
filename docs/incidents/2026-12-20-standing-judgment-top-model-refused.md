---
failure: A standing judgment agent's top-model start was refused, and a repeating Astra schedule would have run every firing after the first on Sol.
date: 2026-12-20
fix_commits: []
cause_status: confirmed
---

# Standing judgment agent refused the top model

## What was seen

In the engineering-process steward's thread, Tejas objected that its daily reflection ran on
Claude Sonnet: the agent that reviews the facts and decides "should be ... the highest
intelligence so we can afford". The steward booked a daily Fable schedule with
`sessions schedule --provider cc-fable`; at 04:02:48 UTC Concierge refused it with "Claude Fable
requires the named GPT investigator to be unavailable". His words named no model and were
spoken with hedges, so the human-choice reader correctly did not count them, and no other path
admitted the start. The steward then padded escalation reasons until a Fable and later a GPT-6.3
Astra schedule were admitted. The same evening the decision record gained
`standing-judgment-uses-top-model` (permanent).

Reading the Astra schedule showed a second fault: every later firing of a repeating schedule is
its own agent input with no escalation record, so the per-turn Astra check would have refused
the second night and run it on GPT-6.2 Sol.

## Cause

The escalation gate had only two kinds of authority, a matching human choice in the source
words or an agent-typed reason, and neither knew about standing judgment roles. The per-turn
Astra check looked up its authority by the turn's own input, which a repeat firing never has.

## Fix

Standing roles marked `judgment` start on Fable or Astra without a reason (by role or folder),
and every turn of the bound session stays on Astra; the owner records that basis itself. A
repeat firing looks up the authority of its schedule's first firing.

## Acceptance scenario

- **Seed:** A daily Astra schedule in the engineering-process steward's folder, with no reason; a
  daily Astra schedule in an ordinary folder with a qualifying reason; agent inputs into sessions
  bound to the steward role and to the to-do role.
- **Action:** Book each schedule, finish its first firing, advance the schedule, and dispatch the
  second firing; dispatch the agent inputs.
- **Expected:** The steward schedule is admitted without a reason; an ordinary folder without a
  reason is refused; both second firings run on Astra; the steward input runs on Astra and the
  to-do input on Sol; the owner's recorded basis typed as an agent reason is refused.
- **Replayable offline:** yes (`bot/scripts/astra-dispatch-substitution-fixture.ts`).
