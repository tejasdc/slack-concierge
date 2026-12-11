---
failure: A Claude sign-in renewal queued for the Mac's browser worker was dropped because the first delivery pass after startup ran before session communication accepted requests.
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# Mac startup dropped a queued sign-in renewal

## What was seen

At 6:53:18 a.m. Eastern on December 11 the Mac owner restarted and delivered the
42-notice repair backlog, including a Claude renewal for hey@tejas.nyc. The Mac
error log recorded `signin_renewal_not_sent` with "Session communication is not
accepting requests." at 11:53:18.525Z, and `repair_notices_delivered` (42) at
11:53:18.624Z. The notice's receipt was committed with the batch, so nothing
would ever hand that renewal over again.

## Cause

Startup's first repair-notice pass runs immediately. The renewal handoff to the
local browser worker is a side effect after the batch commits; when it threw or
had no communication entrance it only logged. Its notice was already marked
delivered, so no pass looked at it again. (The renewal hold only kept a new
notice back for 30 minutes from its creation; this backlog notice was older, so
a fresh notice for the same account was raised at 11:53:50 and sent at 11:54:18.
That later request reached the worker and failed for an unrelated reason: the
Mac was locked.)

## Fix

One definition of an unsent renewal: a renewal notice of the current 30-minute
episode, unresolved, with no browser-worker request under its action ID. It holds
back new renewals, and every delivery pass now hands each delivered one over
again through its original accepted input, with the same request identity, until
the request exists. Peer asks still in flight are not repeated. An older unsent
notice is not revived; a still-failing sign-in raises a fresh one.

## Acceptance scenario

- **Seed:** a renewal notice pending while the local communication entrance
  refuses requests, and a second one whose episode has passed.
- **Action:** deliver once while refused, again while refused, then twice after
  the entrance accepts requests.
- **Expected:** the batch commits, no request is sent while refused, a new
  renewal for that account stays held, exactly one request is sent once
  accepted, none after, and the stale notice is never sent.
- **Replayable offline:** yes. Run `bun run scripts/repair-notice-delivery-fixture.ts`
  from `bot`.
