---
failure: A Mac renewal worker remained parked after Codex had interrupted the acknowledged provider turn and all same-turn follows had been exhausted.
date: 2026-12-19
fix_commits: []
cause_status: confirmed
---

# Released Mac Codex renewal turn remains parked after terminal interruption

## What was seen

On December 19, 2026 the managing session reported the Mac renewal worker at `mac:100`,
peer work request `41e3191f-d26a-47e7-8208-89e2adfab61d`, owner turn `2399`,
dispatch attempt `1`, and acknowledged native turn `01a28d69-e603-7c71-9326-3f03733ae5c4`.
The Mac diagnostic worker independently read completed provider history pages and reported a
terminal interrupted turn with one input item and no assistant, tool or final items. The owner
retained a parked ambiguous turn and released daemon execution after three follows, with no
recorded Stop or later admission. The renewal request remained open. Separate preceding requests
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
It does not settle the renewal request or authorize any new provider action.

## Acceptance scenario

- **Seed:** An acknowledged single native Codex peer work request, parked after three follows, with its released execution and exact input receipt still retained.
- **Action:** Observe the complete native interrupted turn and revalidate the owner custody transaction.
- **Expected:** Exactly one terminal proof and interrupted execution, with the original input receipt and peer work request still retained and open.
- **Replayable offline:** yes, in a disposable ledger from `bot/`:

```sh
bun run scripts/parked-codex-follow-fixture.ts
```

The fixture checks the original three-follow limit and a single acknowledged interrupted attempt,
with the provider reads and owner transaction exercised. It rejects assistant, tool, unknown
items, incorrect client identity, a nonempty native queue, incomplete pagination, a Stop and an
owner action racing history inspection. It checks untouched original receipt, dispatch count,
provider turn identity, open peer request and exactly one terminal proof event on success.

## Installed acceptance (pending independent review)

1. Before release, inspect the Mac owner's retained request, accepted input, run, attempt and
   released execution using the existing read-only owner inspection. Confirm `2399` still has the
   exact provider turn and three follows, no Stop, no later admission or possible effects, and the
   peer request is still open. Independently confirm the provider item's client ID is
   `slack-concierge:turn:2399:attempt:1`, the native queue is empty, the thread is idle or unloaded,
   and the exact interrupted turn is last. Missing evidence refuses reconciliation.
2. Following review and the ordinary sealed release to the Mac, let its existing parked recovery
   sweep run. Confirm its owner records `codex-terminal-reconciliation:2399:1` once, with the exact
   input, request, provider and thread identities and proof digests. Verify turn `2399` is
   interrupted, its original acknowledgement and dispatch attempt are retained, and the same
   execution remains released. No new provider submission or cancellation belongs to the repair.
3. Inspect the request from the server with the session request inspection command. Confirm
   `41e3191f-d26a-47e7-8208-89e2adfab61d` still has no final disposition and the renewal account's
   existing state and cooldown are unchanged. Any explicit disposition or renewal retry is a
   separately authorized operation through its normal owner. A terminal interruption alone is
   never presented as a completed sign-in.

No production ledger, provider, browser or cooldown was altered while preparing this repair.
