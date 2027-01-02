---
failure: Every new Codex session failed before starting because the forecast chose an account the runner refused to switch to.
date: 2027-01-01
fix_commits: []
cause_status: confirmed
---

# New Codex sessions failed on an account held in two folders

## What was seen

From about 9:50 PM Eastern on Jan 1 2027, every new Codex session (concierge:13103
for request a9a233a9, concierge:13105 for the repair request itself, and four other
openings) failed on its first run with "The requested Codex account is not uniquely
available on this runner." The runner's activation record shows six `opening:` switch
operations to tejas@chann.app, all failed with that text. The live Codex login was
tejastej.dc@gmail.com.

## Cause

The server held tejas@chann.app's Codex login in two folders with the same OpenAI
account id: `tejas-chann-app` (signed in Dec 31, refreshed 08:08 UTC) and
`tejas-chann-app-f28c15b8395f` (the login an account switch parked there on Dec 23).
The switch wrote outgoing logins into a newly named hashed folder instead of the folder
already holding that account, and the live-root credential heal had also copied the
account into its plain-named folder. The runner's switch requires exactly one folder
per account, so it refused. The opening-account forecast does not look at folders; it
kept preferring tejas@chann.app (more allowance), and the opening path threw on the
failed switch, so each request failed before any work started. It also did not record
the refusal, so the next opening chose the same account again.

## Fix

- Folders holding the same account id are one account; the one whose sign-in Codex
  refreshed last is its home (`codex_account_duplicate_homes_collapsed` logs the set).
  One email held by different account ids is still refused as ambiguous.
- An account switch files the outgoing login into the folder that already holds that
  account, as a new sign-in does.
- An unnamed opening whose switch fails starts on the login in use (when its reading
  has room) or waits in the queue, records the refusal so that account is skipped for
  15 minutes, and logs `codex_opening_switch_fell_back` with the runner's words. A
  named opening stays strict.

## Acceptance scenario

- **Seed:** two per-account Codex folders signed into the same email and account id, one refreshed
  later; a forecast preferring that account over the login in use; a runner switch that fails.
- **Action:** an unnamed new Codex session opens.
- **Expected:** the account resolves to the later-refreshed folder; after a failed switch the
  opening starts on the login in use, the next opening does not retry the refused account, and a
  named opening still fails. Replayed by bot/scripts/codex-opening-account-fixture.ts and the Codex
  duplicate-folder cases in bot/tests/account-home-resolver.test.ts.
- **Replayable offline:** yes
