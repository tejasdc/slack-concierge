---
failure: New workers used the current Codex account even when a kept account had more runway.
date: 2026-12-29
fix_commits: []
cause_status: confirmed
---

# New workers used an account forecast to run out sooner

## What was seen

The ItemOS process steward requested Codex chann for new implementation workers.
That account had used 0% of its weekly allowance. Codex Gmail was forecast to run
out before its reset. Neither request command accepted an account, and the request
receipt omitted the account used by the worker.

## Cause

Codex has one App Server login. Concierge considered moving it only after the
current login was spent or signed out. The Accounts forecast was visible but did
not inform that dispatch. Claude had an independent rule for which account to
launch from, and account launch evidence was stored against the turn.

## Fix

Use forecasts and reset times when comparing eligible opening accounts. Reuse
the guarded Codex switch at an idle boundary. Accept an exact account for the
opening turn and use its recorded launch evidence in the request receipt.

## Acceptance scenario

- **Seed:** The current Codex login has room but is projected to run out before
  its reset. A kept, signed-in account has available allowance and no predicted
  interruption before its reset.
- **Action:** Start a fresh Codex implementation worker. Read its request receipt
  after the first turn starts. Repeat with an explicit available account.
- **Expected:** The default worker opens on the second account after the idle
  boundary. The explicit worker opens on the account named in its request. Each
  receipt names the recorded launch account.
- **Replayable offline:** no. Forecast ordering can be exercised with recorded
  readings. Launch and receipt acceptance require a real authenticated worker.
