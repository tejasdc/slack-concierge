# Refused agent actions return to the agent

An agent action that Concierge accepted, and that a later step definitively refused after the
agent's command had already returned, comes back to the exact agent that took it. The agent must
then resolve it: correct it, challenge it with evidence, or say why the boundary rightly stops it.

Tejas, 2026-12-12: "Any action that the agent is doing is refused, the agent should be known, an
agent should fight back ... The whole reason for refusal and like, you know, systems are so that we
guide and steer the agent. not for them to sit on their fucking asses."

## The mechanism

One shared owner module (`bot/src/action-refusal-returns.ts`) does three things:

1. **Return.** The step that sees the refusal calls it with the exact source input and run that took
   the action, the action's own ID, its target, who refused it and the reason they gave. The owner
   checks that this session accepted that input in that run, then admits one service input
   `action-refused:<hash of session, kind, target, action ID>`. The identity is deterministic, so a
   restart or a second sighting of the same refusal reuses it and never wakes the agent twice. The
   input carries the original work's provenance and authority, nothing more, and never asks a thread
   reply of its own. It is admitted *before* the refused item changes state, so a crash in between
   only repeats a refusal the far side gives again.
2. **Hold at Stop.** The owed-replies Stop check (the same one that holds unanswered requests and
   journal processing) lists every refusal this session has been handed and not resolved, in any
   later turn. A refusal still queued is not listed; it starts its own turn.
3. **Resolve.** `router-actions.sh sessions refusal-resolve <action-refused:…> --resolution
   corrected|challenged|stops <source-flags> --action-id A -- <what you did, the evidence, or why it
   stops>` records the agent's answer as a session event on the refused session. Only the session
   that received the refusal can resolve it; the first resolution stands and a retry returns it.

The return never resends or retries the refused action. Correcting it is a new action with a new
action ID, through the ordinary command, under the ordinary checks.

**Synchronous refusals do not come through here.** A refusal the command printed is already in front
of the agent (the command boundary returns its exact error), so it creates no second wake. Recorded
synchronous reply refusals stay visible under `replyRefusals` in `sessions get`.

**Uncertain is not refused.** No answer, a deadline, an idempotency conflict, a contract mismatch or
an interrupted exchange may mean the far side accepted the action. Those keep their existing
uncertain states and reconciliation and are never returned as refusals, so feedback can never cause
a replay of a possibly accepted effect.

## Covered surfaces (2026-12-12)

| Agent action | Refused where | How the agent learns |
| --- | --- | --- |
| Any `sessions …` command | Synchronously, at the owner's command boundary | The command's own error; no second wake |
| A reply (progress, final or turn question) to a request from the other machine | The origin machine answers `refused`, or rejects the exact reply with an HTTP 4xx, after the replying machine accepted it | **This mechanism.** A refused final also stops counting as the request's answer, so the owed check asks for a corrected final |
| A request sent to the other machine | The other machine rejects the exact request (400/409/422) | The request settles failed and returns to the requester through the existing failed-request return, even when it names a thread |
| A link queued to open on the Mac | The Mac refuses later | The existing link-open return, once, unless the command already answered |
| A requested phone notification | thnkr.ing's courier | The separate notification-failure return (`bot/src/attention-delivery-failure.ts`, PR 1164) |

Remaining outside this mechanism: refusals decided inside thnkr.ing after it accepted a call (other
than the notification courier) have no feedback route into Concierge; a new one should call
`returnActionRefusal` from its Concierge-side receipt. Peer request and link refusals return but do
not hold Stop. Human commands are not agent actions and keep their own refusal notice.

Acceptance: `bot/scripts/action-refusal-return-fixture.ts` (in the release build). Failure record:
[2026-12-12 refused peer reply was never told to its agent](../incidents/2026-12-12-refused-peer-reply-not-returned-to-agent.md).
