---
failure: A Mac renewal worker remained parked after Codex had interrupted the acknowledged provider turn and all same-turn follows had been exhausted.
date: 2026-12-19
fix_commits: []
cause_status: confirmed
---

# Released Mac Codex renewal turn remains parked after terminal interruption

## What was seen

On December 19, 2026 the managing session reported the Mac renewal worker at `mac:100`,
Mac-local outside-agent renewal request `41e3191f-d26a-47e7-8208-89e2adfab61d`, owner turn `2399`,
dispatch attempt `1`, and acknowledged native turn `01a28d69-e603-7c71-9326-3f03733ae5c4`.
The Mac diagnostic worker independently read completed provider history pages and reported a
terminal interrupted turn with one input item and no assistant, tool or final items. The owner
retained a parked ambiguous turn and released daemon execution after three follows, with no
recorded Stop or later admission. The renewal request remained open, holding automatic renewals. The first review candidate
handled only peer and ordinary communication requests; the managing session verified that this
request was created by the Mac owner through its `signin-renewal` external request entrance.
Separate preceding requests
failed at the Mac browser host. An interrupted Codex turn does not prove a Claude sign-in outcome.

## Cause

The existing native parked recovery sweep has a finite same-turn following budget. Once the
three follows were spent, it had no further history-only path to record a terminal interruption.

## Fix

After that budget, allow a history-only observation of the exact acknowledged single-attempt work request.
The owner requires complete provider pages, the exact original client message identity, terminal
interruption as the latest turn, an empty native queue and idle/unloaded thread. A synchronous
transaction rechecks owner custody and effects, including the original receipt bytes, and then
records the proof and interruption together. Any refusal preserves the original park. The proof
contains exact identities, counts and SHA-256 digests of the owner receipt and native observations.
For ordinary peer and local work, it leaves the original request open. For an exact Mac-local
owner renewal, it additionally requires the pinned worker, original external ask identity, payload
hash, delivered repair notice with matching action, and no existing worker reply. Its transaction
records `interrupted_before_effect` in the external request with the owner as actor and the terminal
proof event as evidence. That disposition clears the open-request hold. It creates no worker reply
or browser failure, and the original browser cooldown and notice timing continue to apply. The
repair authorizes no new provider action.

## Acceptance scenario

- **Seed:** An acknowledged single native Codex Mac-local external renewal or peer work request, parked after three follows, with its released execution and exact input receipt retained.
- **Action:** Observe the complete native interrupted turn and revalidate the owner custody transaction.
- **Expected:** Exactly one terminal proof and interrupted execution. The original input receipt is retained. The peer request remains open; an exact local renewal has one owner-attributed interrupted-before-effect disposition and no worker reply.
- **Replayable offline:** yes, in a disposable ledger from `bot/`:

```sh
bun run scripts/parked-codex-follow-fixture.ts
```

The fixture checks the original three-follow limit and a single acknowledged interrupted attempt,
with the provider reads and owner transaction exercised. It rejects assistant, tool, unknown
items, incorrect client identity, a nonempty native queue, incomplete pagination, a Stop and an
owner action racing history inspection. It checks untouched original receipt, dispatch count,
provider turn identity, open peer request and exactly one terminal proof event on success. A
real-shaped Mac fixture uses the normal external request API and delivered notice, verifies the
open hold before settlement and eligibility under the ordinary renewal policy afterwards, refuses
missing client identity and notice, preserves prior worker replies, and proves an observed browser
host failure still holds renewal despite the owner disposition.

## Installed acceptance (pending independent review)

1. Before release, inspect the Mac owner's retained request, accepted input, run, attempt and
   released execution using the existing read-only owner inspection. Confirm `2399` still has the
   exact provider turn and three follows, no Stop, no later admission or possible effects, and the
   Mac-local external request is still open, names the pinned worker, and matches the delivered owner
   renewal notice and action. Independently confirm the provider item's client ID is
   `slack-concierge:turn:2399:attempt:1`, the native queue is empty, the thread is idle or unloaded,
   and the exact interrupted turn is last. Missing evidence refuses reconciliation.
2. Following review and the ordinary sealed release to the Mac, let its existing parked recovery
   sweep run. Confirm its owner records `codex-terminal-reconciliation:2399:1` once, with the exact
   input, request, provider and thread identities and proof digests. Verify turn `2399` is
   interrupted, its original acknowledgement and dispatch attempt are retained, and the same
   execution remains released. No new provider submission or cancellation belongs to the repair.
3. Inspect the exact Mac-local external request through the owner read interface. Confirm
   `41e3191f-d26a-47e7-8208-89e2adfab61d` is settled as `interrupted_before_effect`, with the owner
   as actor and the exact proof event linked. Confirm no worker final reply was synthesized, the
   renewal account and existing browser cooldown are unchanged, and the open-request hold no
   longer blocks the normal renewal policy. The owner may raise another renewal only under the
   existing policy. A terminal interruption alone is never presented as a completed sign-in.

No production ledger, provider, browser or cooldown was altered while preparing this repair.
