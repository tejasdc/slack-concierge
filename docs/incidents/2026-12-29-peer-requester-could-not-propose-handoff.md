---
failure: The sender of an open request on the Mac could not propose a provider handoff for its held worker from the server.
date: 2026-12-29
fix_commits: []
cause_status: confirmed
---

# An open Mac request could not continue on another provider

## What was seen

The server requester supplied the discovered Mac session address. Concierge
returned “Use an exact address returned by session discovery.” An existing Mac
helper tried the local command and the Mac correctly refused it. The helper
held its own delegated request. The original observation's request stayed open.

## Cause

Handoff proposals resolved local addresses only. The server could prove the
requester's place, and the Mac could prove its worker held the accepted request.
The existing peer connection carried neither proof into the ordinary proposal.

## Fix

The requester can name the original open peer request in a proposal. Both owners
check their respective records. The Mac creates the proposal through its local
handoff transaction, and the local successor acknowledges the current inventory
before taking custody.

## Acceptance scenario

- **Seed:** An acknowledged peer work request with a current requester and
  current recipient that each continued earlier sessions. Give a separate
  helper an admitted run without the requester's place.
- **Action:** Propose through the exact peer address and request from each
  actor. Repeat the valid proposal with the same source and action. Ask the
  successor to accept with a stale digest and then with a current digest while
  a queued input may already have reached its provider.
- **Expected:** The helper and superseded callers are refused. The current
  requester gets one proposal receipt. The request keeps its original identity.
  The successor cannot accept stale inventory or move a possibly submitted
  input. Once the input settles, the successor can acknowledge the new inventory
  and take custody on the recipient's machine.
- **Replayable offline:** yes, the peer-answer guarantee fixture uses the
  ordinary proposal and acceptance paths with a disposable ledger and
  loopback peer transport.
