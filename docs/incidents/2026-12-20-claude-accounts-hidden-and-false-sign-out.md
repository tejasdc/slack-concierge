---
failure: A working Claude account was reported signed out because an agent left a file in the shared Claude folder, and two paid accounts with emptied logins disappeared from Accounts instead of showing as signed out.
date: 2026-12-20
fix_commits: []
cause_status: confirmed
---

# "It says signed in, and you tell me to sign in; where are my other two accounts?"

## What was seen

At 8:33 PM ET on December 20 Tejas got "Claude sign-in required for tejas@chann.app" while
Accounts showed that account signed in and in use, and the account's other conversations kept
finishing on it. Accounts listed only tejas@chann.app; hey@tejas.nyc and tejastej.dc@gmail.com,
both paid, were absent. His third report of accounts vanishing (Nov 24, Nov 26).

## Cause

- **False sign-out (confirmed).** At 7:56:43 PM an agent saved
  `~/.claude/backups-settings-20261220195643.json` in the shared Claude folder. Each account folder
  links every shared entry, and the read-time completeness check counted the not-yet-linked file
  as missing, so the owner judged every local account home incomplete. From 7:58 PM one message in
  an owner-hosted conversation failed each dispatch with "no Claude account on this machine has a
  working sign-in" (`claude_account_home_incomplete missing=[that file]`), and after five minutes
  the outage notice asked him to sign in. Moving the file into `~/.claude/backups` at 8:44 PM
  released the message at the next retry (8:49 PM) with no further failure.
- **Missing accounts (confirmed).** Claude had emptied both accounts' interactive logins (no
  renewal key; Dec 6 and Dec 17) and neither had a long-lived sign-in. The runner's reading listed
  only homes with a working sign-in, plus (since Dec 2) homes whose long-lived sign-in lapsed, so
  these two were dropped from the reading, from Accounts, and from sign-in renewal, which is driven
  by signed-out rows. Not a new regression: no commit since Nov 20 narrowed the list; the Dec 2
  special case never covered emptied interactive logins.

- **Repeated notices (confirmed, found by the ChatGPT Pro second opinion).** Other turns bound to
  tejas@chann.app kept succeeding, and any success on the episode's account closed the sign-in
  episode while the held turn still waited. Each retry then failed into a new episode, which told
  him again after five minutes: episodes 3, 5, 7 and 10 in 35 minutes.

- **Renewal never asked for (confirmed).** Once listed, all three signed-out accounts (two Claude,
  Codex's tejas@chann.app) were refused renewal as "renewal_open": an earlier request to the Mac's
  sign-in worker had never been answered, and an open request held every later renewal back
  with no time limit.

## Fix

The home check links a shared entry a home merely lacks on any read; only a differing entry the
home holds disqualifies it. The runner's reading lists every account folder with a recorded
address and a readable, emptied login as signed out; an unreadable login is unknown, and a folder
list that cannot be read fails the reading so the previous one is kept. A sign-in episode stays
open while any work it holds still waits; only that work's own success closes it. An unanswered renewal request
stops holding others back after six hours.

## Acceptance scenario

- **Seed:** a throwaway home with one working account folder, one with an emptied login and a
  recorded address, one unnamed folder; a stray file in the shared `.claude` folder.
- **Action:** read the signed-out accounts and the working account's launchable home.
- **Expected:** the emptied account is listed as signed out, the unnamed folder is not, and the
  working account stays launchable with the stray file linked; a differing settings file in the
  home still disqualifies it.
- **Replayable offline:** yes (`bun bot/scripts/claude-account-listing-fixture.ts`).
