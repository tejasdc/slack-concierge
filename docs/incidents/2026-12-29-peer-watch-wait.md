---
failure: Concierge asked for repeated thread updates while the parent was waiting on a confirmed Mac watch.
date: 2026-12-29
fix_commits: []
cause_status: confirmed
---

# A confirmed Mac watch did not count for the parent

## What was seen

The server's Inbox request received a quiet reminder and its holder could not declare
the wake done without another thread post. The Mac request was still open and its
current holder was waiting on the same watch series named by its predecessor.

## Cause

The hourly clock and the quiet outcome guard checked only for a watch named on the local
parent. The ordinary return path already recognized the outgoing Mac request, and the
Mac had kept both its named progress reply and the watch series through its handoffs.

## Fix

Both decisions use the exact authenticated peer status when the returning child is
bound to the parent through retained input and handoff records. The recipient confirms
the current watch coverage for that delivery. The sender rechecks the exact parent and
child after the read and uses the existing recovery episode for interrupted renewals.

## Acceptance scenario

- **Seed:** Open Inbox work whose inherited input started returning Mac work. Move the
  sending and receiving obligations through accepted handoffs with a named watch.
- **Action:** Run the parent reminder clock and declare a quiet wake done, then repeat
  with missing proof, renewal, and a child settling during the read.
- **Expected:** Current coverage quiets both decisions. Stale or missing proof restores
  ordinary reminders. A renewing gap gets one private recovery wake.
- **Replayable offline:** yes, in the thread post clock fixture using disposable owners and an authenticated loopback status read.
