---
failure: Inbox upkeep closing notes appeared as replies in the phone OS thread.
date: 2026-12-21
fix_commits: []
cause_status: confirmed
---

# Inbox upkeep appeared as replies in a work thread

## What was seen

On December 21, the phone OS thread showed two entries signed Inbox at 6:28 and
6:59 PM Eastern. Both matched retained closing results of automatic upkeep
turns (41498 and 41519).
## Cause

Neither turn had an owner-relayed post. The thread
projection independently treated a closing result as thread dialogue because
the Inbox agent had placed each notice into the thread during its upkeep turn.

The wakes were successive checks of an unchecked completion. The phone OS
session handed off the experiment, but the live continuation was outside the
thread request's linked attempts at those checks. Upkeep still saw the old
terminal attempt. A later upkeep pass linked a request with the experiment
session to the thread.

## Fix

Use the retained service notice identity to keep the notice and its result out
of thread pages, including pages prepared by the previous release.

## Acceptance scenario

- **Seed:** An Inbox work thread with an unresolved request and a service upkeep wake.
- **Action:** End the upkeep turn with closing text.
- **Expected:** The closing text is retained in the turn and absent from the thread.
- **Replayable offline:** yes

Run `bun bot/scripts/inbox-quiet-service-notices-fixture.ts` from the repository
root. The fixture retains both a notice opening a turn and its closing result.
Neither may appear in the Inbox dialogue or feed the prepared thread page.
The result must remain available as retained turn evidence. The fixture also
checks that the maintainer's explicit post survives and that genuine returned
answers retain their relay.
