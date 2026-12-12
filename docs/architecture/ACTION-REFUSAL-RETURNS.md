# Refused agent actions return to the agent

An agent action that Concierge accepted, and that a later step definitively refused after the
agent's command had already returned, comes back to the exact agent that took it. The agent must
then resolve it: correct it, challenge it with evidence, or say why the boundary rightly stops it.

Tejas, 2026-12-12: "Any action that the agent is doing is refused, the agent should be known, an
agent should fight back ... The whole reason for refusal and like, you know, systems are so that we
guide and steer the agent. not for them to sit on their fucking asses."

## The mechanism

One shared owner module (`bot/src/action-refusal-returns.ts`) does three things:

1. **Return.** A producer that sees a definitive refusal hands over the exact source input and run
   that took the action, the action's own ID, its target, who refused it and the reason they gave.
   The owner checks that this session accepted that input in that run, then admits one service
   input carrying an `actionRefusal` record. Its identity is deterministic
   (`action-refused:<hash of session, kind, target, action ID>`; the notification courier keeps its
   own `attention-delivery-failure:<identity>`), so a restart or a second sighting reuses it and
   never wakes the agent twice. The input carries the original work's provenance and authority,
   nothing more, asks no thread reply of its own and sends no phone push.
2. **Hold at Stop.** The owed-replies Stop check (the same one that holds unanswered requests and
   journal processing) lists every refusal this session has been handed and not resolved, in any
   later turn, including while it waits on a live request. A refusal still queued is not listed; it
   starts its own turn.
3. **Resolve.** `router-actions.sh sessions refusal-resolve <refused-action input> --resolution
   corrected|challenged|stops [--challenge-request <request-id>] <source-flags> --action-id A --
   <what you did, the evidence, or why it stops>` records the answer as a session event. Only the
   session that received the refusal can resolve it; the first resolution stands and a retry
   returns it. A **challenge** must reach someone who answers it: `--challenge-request` names a
   request this same session sent (`sessions ask`, local or to the other machine) after the refusal
   reached it and that names the refusal, which its recipient is held to answer; any `[decision: <id>]` the text cites must
   exist in his decision record. A UUID-shaped string or a decision alone is refused.

The return never resends or retries the refused action. Correcting it is a new action with a new
action ID, through the ordinary command, under the ordinary checks.

**Synchronous refusals do not come through here.** A refusal the command printed is already in front
of the agent (the command boundary returns its exact error), so it creates no second wake. Recorded
synchronous reply refusals stay visible under `replyRefusals` in `sessions get`.

**Uncertain is not refused.** No answer, a deadline, an idempotency conflict, a 5xx, a status other
than the far side's own validation rejection, a contract mismatch or a send that may have arrived
can mean the action was accepted. Those keep their existing uncertain states and reconciliation and
are never returned as refusals, so feedback can never cause a replay of a possibly accepted effect.

## Coverage (2026-12-12)

**Synchronous (the command answers):** every `router-actions.sh sessions …`, `report`, `projects`,
`test-capture` and other owner command. The owner's request handler returns the refusal code and
message to the calling command before anything is retained.

**Asynchronous owners that now use this mechanism:**

| Agent action | Refused where | Detail |
| --- | --- | --- |
| A reply (progress, final or turn question) to a request from the other machine | The origin answers `refused`, or rejects the exact reply with HTTP 400/422 | The reply is marked `refused_unreturned` first, then `refused` once its author has the return; a paused or archived author keeps it waiting and the peer reconciliation retries it. A refused final stops counting as the answer, so a corrected final can be sent; the refusal obligation, not a demand for another final, holds Stop (the origin may have closed the request) |
| A requested phone notification | thnkr.ing's courier reports `dispatch-refused`, `no-device`, `transport-failed` or `stale` | Same trusted wire and receipt as before; the feedback input now carries the refusal record and resolve instruction. `delivery-uncertain` and `delivery-error` stay plain feedback |
| A retained command whose agent source thnkr.ing stamped (the agent door's verified source on a session input, or the device notification-reply route's own marker) | The owner refuses it (400, 403, 409, 410, 422 or 424, never an idempotency conflict) when the command queue delivers it | The exact validated source pair, action ID, path, error code and message return to that agent, kept in the ledger before the command settles; a failed admission is retried on the next usage reading, never by resending the command. Any other marker field is browser payload and names no agent. 5xx stays a same-identity retry; his own refused notification replies keep their existing notice |

**Asynchronous owners that return a result but do not hold Stop:** a request sent to the other
machine that it rejects (settles failed and returns through the failed-request return, even with a
named thread); a link queued to open on the Mac (the link-open return).

**Message sends:** The send owner calls `POST /sessions/v1/message-send-refusals` on the root-only
local socket with `messageId`, `actionId`, `inputId`, `runId`, `sourceSession` and a reason `code`. Only a
confirmed refusal of an accepted send or a matched native Messages failure is eligible.
The cloud owner routes to the source session's ledger. The peer validates the same session,
input and run against its own ledger on the token-authenticated service lane. A result containing
`receipt: null` means that ledger answered but found no match. An unavailable or older peer
leaves the handoff pending. The app retries only
this feedback, never the original send.

New asynchronous owners can call `returnActionRefusal` from their Concierge-side receipt.
Generic shell and external tools an agent runs itself (git, provider command lines, websites)
are outside Concierge and answer the agent directly.

Acceptance: `bot/scripts/action-refusal-return-fixture.ts` (in the release build) and the courier
case in `bot/scripts/inbox-requested-notification-fixture.ts`. Failure record:
[2026-12-12 refused peer reply was never told to its agent](../incidents/2026-12-12-refused-peer-reply-not-returned-to-agent.md).
