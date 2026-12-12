---
failure: A reply an agent sent across machines was refused by the other machine after the agent's command had succeeded, and the agent was never told.
date: 2026-12-12
fix_commits: []
cause_status: confirmed
---

# A refused cross-machine reply stayed silent

## What was seen

On December 12 Tejas found that a refused notification never reached the agent that sent it, and
widened it: any refused agent action must come back to that agent so it fixes it or argues back.
An audit of asynchronous agent actions found the same gap for replies between the server and his
Mac. The replying machine accepts the reply and the agent's command succeeds. The forwarder later
sends it to the machine that holds the request. When that machine answered `refused` (for example
"This request already has a final disposition") or rejected the exact reply with an HTTP 4xx, the
replying machine only marked the reply refused and logged it. The agent had already ended its turn
believing it had answered. A refused final also kept counting as the answer, so the agent could not
send a corrected one.

## Cause

Refusal feedback existed only for synchronous command errors and, separately, for notification
courier failures. Nothing carried a later refusal of an accepted action back to its author.

## Fix

A shared owner module returns a definitive refusal once to the exact input and run that took the
action, holds that session's Stop until the agent resolves it with `sessions refusal-resolve`, and
never resends the action. Peer reply forwarding uses it for `refused` answers and 4xx rejections;
uncertain outcomes keep their existing states. A refused final no longer counts as the answer.

## Acceptance scenario

- **Seed:** A disposable ledger with a worker session whose accepted run holds a peer delivery and a
  final reply waiting to be forwarded.
- **Action:** The origin answers `refused` for the final; then rejects a progress reply with 422.
  Forward twice.
- **Expected:** One service input per refused reply, bound to the exact input and run; nothing sent
  again; no other session hears it; the refused final reopens the owed reply; the next turn's Stop
  check lists the refusal until `refusal-resolve` records a resolution.
- **Replayable offline:** yes (`bot/scripts/action-refusal-return-fixture.ts`).
