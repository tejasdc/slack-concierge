---
failure: A Mac Claude sign-in stayed in cooldown when the Mac unlocked after a browser retry failed while locked.
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# Mac unlock left the backup repair agent without a Claude login

## What was seen

The browser retry finished at 1:04 p.m. Eastern on December 11. The native
diagnostic recorded an active console, a visible Chrome window, a locked
screen and a browser failure before sign-in. The retained reply also
reported that the separate browser access host was unavailable. The Mac unlocked at 1:07 p.m.
and the live Opus 1M chooser still refused because every managed Claude
home was signed out. The existing diagnostic reported the lock flag
unavailable after unlock, even though its session and Chrome window reads
succeeded. The backup repair agent could not start.

## Cause

The six-hour hold was derived from the failed attempt. Concierge did not
recheck whether the desktop condition had cleared or distinguish it from
independently unavailable browser access. Unlock alone could not establish
recovery of that host.

## Fix

The Mac's regular repair pass checks the desktop after a host-confirmed
locked-screen window failure, verifies the same managed home is still
signed out, then admits a single notice under the existing renewal rules.
The later notice consumes that opportunity durably. Missing or malformed
desktop evidence or an independent browser host failure retains the hold.
A failed unlock retry cannot earn another early retry.

## Acceptance scenario

- **Seed:** Two retained pre-sign-in browser failures attested by the local Mac as locked, a signed-out managed home, and no open renewal.
- **Action:** Run the existing repair check while locked, with unknown evidence, then with the desktop available.
- **Expected:** Only the available desktop produces one renewal notice for the original account. Concurrent checks, an already restored login, an open renewal, a browser host outage, and a provider rejection cannot produce a duplicate or clear an unrelated hold. A failed early retry remains subject to ordinary cooldown.
- **Replayable offline:** yes. Run the sign-in renewal diagnostic fixture.
