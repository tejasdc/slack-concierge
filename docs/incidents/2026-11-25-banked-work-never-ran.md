---
failure: Generic banked work could never start, because it required a forecast that an unspent allowance cannot produce and an idle fleet this machine never has; all three items in the bank expired unused while two Claude accounts sat at 0% and 6% of their weeks.
date: 2026-11-25
fix_commits: [807c5b3f]
cause_status: confirmed
---

# Banked work could never start

## What was seen

Tejas, 2026-11-25 13:17 ET: "we haven't been doing a lot of tasks lately. Can you make sure some
of our banked tasks are being worked on, so we're not spending and wasting a lot of weekly
resets?"

The bank held exactly three items, every one of them generic (not quiet-only), every one queued
and past its expiry:

| Turn | Session | Banked | Expired | Recorded wait |
| --- | --- | --- | --- | --- |
| 22395 | concierge:8751, Spend Anthropic API credits through Claude cloud agents | Nov 5 | Nov 12 | `no_allowance_room` |
| 10721 | concierge:7199, Gemini conversations reachable like ChatGPT's | Oct 21 | Oct 28 | none recorded |
| 10702 | concierge:7196, Autocorrect that learns | Oct 21 | Oct 28 | none recorded |

The live allowance at that moment: `hey@tejas.nyc` 75% of its week (resets Nov 26), 
`tejas@chann.app` 6% (resets Nov 29), `tejastej.dc@gmail.com` 0% (resets Dec 2). So the newest
item claimed there was no account with allowance left while two accounts had almost a whole week
each. No banked item has ever run on this server.

## Cause

Two conditions, each independently fatal, in `reconsiderBankedWork` and mirrored in the queue's
claim.

**The lapse forecast asked for the opposite of what it meant.** The intended condition is the
design's: "the forecast says the window reaches its reset unspent." The code required a *positive*
projection — `window.source!=='unknown' && !window.runsOutBeforeReset`, or the provider's own
`willLastToReset===true`. The forecast's source is "unknown" precisely when there is no projected
exhaustion, and an account nobody is spending produces no rate and therefore no projection. The
condition could only be satisfied by an account climbing fast enough to project an exhaustion that
nonetheless lands after the reset. An untouched account — the only kind whose allowance actually
lapses — can never satisfy it. Claude lost the other escape on 2026-11-01, when account usage
moved to reading each account's own login (PR for `claudeWindowsFromOwnLogin`), which returns
`willLastToReset: null` for every window.

**The idle fleet is never idle.** Generic banked work also required that no other session had a
running turn and no ordinary turn was queued anywhere. The 2026-11-12 record
(`2026-11-12-quiet-only-banked-job-never-started.md`) had already established that standing agents
run through every quiet window on this server, and removed the condition for quiet-only work for
that reason. Generic work kept it, and it also counts *queued* turns fleet-wide, so a single
waiting item anywhere holds the entire bank.

Together these mean the bank was a one-week death row: with `wait_days` at 7, every banked item
was guaranteed to expire unused.

**The expiry notice hid it.** An expired banked turn does raise one question for Tejas, and all
three were sitting open in his Needs attention. But the sentence was only "This banked work found
no safe allowance window. Start it now, schedule it, or drop it," with no reason and no account,
so three defect reports read as three ordinary full weeks.

## Fix

- The lapse condition is now the design's: a fresh reading whose window is not forecast to run out
  before it resets. Staleness is still refused, through the account-room check, which reports no
  percentage at all for a reading that is not fresh.
  **What that condition establishes, stated honestly:** the capacity is safely expendable — fresh
  reading, above the reserve, nothing projected to consume it before its reset. It does not
  establish that the allowance *would* have lapsed. A missing projection is missing information,
  not a forecast of surplus, and `source==='unknown'` covers both "no model ran" and "the observed
  rate is zero". Nothing in the system may report that it proved the allowance would lapse.
- No banked work waits for an idle fleet, in the forecast pass or in the claim.
- **What is guaranteed, and what is not.** Guaranteed: a quarter of the chosen account's tightest
  window stays unspent, because that account is only a candidate above the reserve and because a
  running banked turn is asked to yield (`allowance_boundary`) on the first reading that shows it
  reaching the floor. Not guaranteed: that banked work can never be the reason his own work waits.
  Between admission and the floor the bank can consume allowance a later request of his needed —
  60 units left, the bank spends 30, 30 remain above a 25 floor, and his next request needs 40.
  That was equally true under the idle-fleet gate, since idleness at admission says nothing about
  his arrival ten minutes later; it is a property of spending shared allowance at all, not of this
  change. The remaining protections are the reserve, the choice of the account whose allowance
  lapses first, and the timing: outside his quiet hours generic banked work runs only in the two
  hours before that window resets.
- **Open, with an owner.** A sized foreground entitlement — an amount of five-hour and weekly
  allowance reserved for his own work, with banked spending bounded above it — is the protection
  that would make the stronger promise true. ChatGPT Pro (gpt-6-pro) recommended exactly that when
  consulted on this change (request `3eb0cd46-3e2c-43e6-a4d3-ba2b438112eb`, concierge:10569), and
  it needs a number: today's 25% is a percentage floor, not a measured entitlement. This session
  (concierge:3633) owns that follow-up. Until it exists, the reserve is a bound on what remains,
  not a promise about what he will need. **Built 2026-11-26** (concierge:10580): his busiest
  measured day for each day left, up to his measured week, held across every account his work can
  use; see `docs/plans/2026-11-26-foreground-entitlement.md`.
- Two new recorded reasons so this cannot be mislabelled again: `window_runs_out_first` (an
  account had room, but his own work is forecast to spend it before the reset) and
  `stale_usage_reading`. `no_allowance_room` now means only what it says.
- The expiry question carries the last recorded reason.

## Recovery

All three banked items were started by hand at 18:3x UTC on 2026-11-25 and ran. Their three stale
questions in Needs attention clear when each session declares its outcome.

## Acceptance scenario

- **Seed:** a generic banked turn whose provider has one account with a fresh reading, its week at
  0% used, its reset more than an hour away; another session with an ordinary turn queued; no
  usage history for that window, so the forecast's source is "unknown".
- **Action:** run the forecast pass, then claim the queue inside the two hours before that reset.
- **Expected:** the turn is given that account, records `eligible_not_claimed` rather than
  `no_allowance_room`, and claims while the other work is queued. A second run with the window
  forecast to run out before its reset records `window_runs_out_first` and does not start; one
  with every reading stale records `stale_usage_reading` and does not start.
- **Replayable offline:** not yet; the live check was three real banked items on this server.

## Found while proving it: the watch meant to confirm the fix woke on its own first run

The live proof for this repair is one real banked item (turn 35489, concierge:10580) that
reproduces the defect on the installed release and should be given an account once the fix
installs. The watch registered to confirm that fired 88 seconds later with exit code 1, before the
release could even start: a command watch wakes its session when the command **exits**, reporting
the code, and the check exited immediately because the condition was still false. The condition
itself was sound and had been exercised in all three directions first — false now, passing on a
seeded pass, refusing a broken read — but its *shape* was wrong for the primitive.

The check now polls inside itself and returns only when the condition holds, so the watch's single
wake means what it says, and the rule is written down in
[watches](../architecture/WATCHES.md#writing-a-condition-that-can-actually-pass) beside the two
condition mistakes already recorded there.

## The same watch failed a second way, and the condition came true unseen

The replacement watch — the one that polls inside itself rather than exiting on its first check —
expired at its three-hour deadline without firing, and the thing it was watching for had already
happened: turn 35489 moved from `no_allowance_room` to `waiting_for_reset` once the release
installed, which was exactly its pass condition.

The check called `sessions saved list` carrying the `--source-input`/`--source-run` pair of the run
that registered the watch. A watched command runs in its own execution host and outlives that run,
and `sessions` calls validate the registering run, so every call after the run ended was refused.
The loop treated a refused read the same as a false condition and waited forever.

So the live proof came from reading the installed bundle for markers only the new code emits
(`too_close_to_reset`, `saved_ceiling_percent`, `banked_inherited_ceiling_dropped`) and from the
turn's own recorded reason, not from the watch. The rule is now in
[watches](../architecture/WATCHES.md#writing-a-condition-that-can-actually-pass) as the fourth
mistake: a watched command's check cannot depend on the identity of the run that registered it, and
"could not read" is not "read, still false".

## Nobody was told it ran: banked work had no way to name a thread

On 2026-12-01 Tejas asked why he had heard nothing about banked work that ran on November 25 and 26.
Three banked jobs ran and two produced real results (a finished autocorrect experiment with a
measured winner, and a shipped API-credit route). Nothing appeared in the Inbox thread where he had
asked for the bank to be fixed.

This was the other half of the record above: that gap was banked work never *running*; this one is
nobody *hearing* when it did. The sessions that banked the work did nothing wrong. An ordinary
request names the Inbox thread it works for, and its progress and final answer post there, but only
the Inbox may name a thread on a request, and `sessions bank` took no thread at all. A worker's
banked job could therefore only answer the request that created it, and when that request named no
thread its result had nowhere to surface.

`sessions bank` now takes `--thread <topicId|message-id>` from any session. The thread resolves and
is refused exactly as an Inbox ask's is, is retained on the request (so it outlasts the days of
waiting, Concierge restarts, releases, and a yield and its continuation, none of which replace the
request), is shown by `sessions saved list`, and the existing thread-answer path posts the working
agent's progress and final answer there. The requester still gets its own return, marked already
posted. A request banked before this change cannot be given a thread afterwards; it has to be
banked again.

The disposable-ledger check `bot/scripts/banked-thread-fixture.ts` (part of the build) replays it:
a worker banks naming a thread, the thread is on the request and in the saved list, survives a
coordinator restart, and the answer posts in the thread with the requester's return marked posted.

The first candidate of this change failed the release check: the saved-work list read each item's
thread with its own query against tables the list's bounded-read contract did not declare, and the
check's growth fixture (which stands in for the live ledger with only the declared tables) could not
prepare it. The scratch-ledger fixture above never exercised the list. The list now reads the
threads of a whole page in two primary-key lookups (the requests, then their topic roots) and the
contract names both tables beside the saved-work reader's other sources, so the list's database
calls stay flat as it grows; its growth fixture now carries banked items with threads.

## The next hop had no thread either: banking inherits the served thread

On 2026-12-02 a banked job that had been given his bank thread banked its own follow-up, the two-week
measurement of the context spelling model, and named no thread, because `sessions bank` only
threaded what the caller named. When the measurement finished on 2026-12-16 with its verdict it had
nowhere to post, and another session had to carry the text into the thread by hand. The verdict
reached him only because an agent thought to ask: the fix above worked on good intentions for the
next hop.

A session that banks work while it is serving a request that names an Inbox thread now inherits that
thread. It is resolved and refused exactly as an explicitly named one. `--thread <other>` still wins,
and `--thread none` opts out for work that does not belong in the thread the session happens to be
serving (chosen over a separate flag so the one `--thread` option answers where the answer goes, and
refused on anything but banked work so it cannot silently mean something else). The thread comes from
the request the session is serving at that moment, never from its history; a session serving no
threaded request banks with no thread, as before. The default is inheritance because the failure of
under-inheriting is a result nobody sees, while over-inheriting costs one extra post in a thread he
is already reading, and the opt-out covers the unrelated case.

`bot/scripts/banked-thread-fixture.ts` now also checks an inherited thread, an explicit thread
winning, the opt-out, a refusal of `--thread none` on an ordinary ask, and a session serving an
unthreaded request inheriting nothing.
