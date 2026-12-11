---
failure: Concierge offered a Claude login that was signed out on the Mac.
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# Mac Claude launch chose a signed-out home

## What was seen

The Workspace Backup Agent could not start its Claude repair process. The local
Opus 1M launch-choice call returned a managed account from the installed
Concierge release `8fbfc3dcbbe98afb67d4f8c4206d531b65e45003`. Claude Code
2.1.333 reported exit 1, `loggedIn: false`, `authMethod: none` and
`apiProvider: firstParty` in that home. The wrapper rejected the fresh and
exact-resume probes before sending their prompts, with exit 78 and a
wrong-account message.

The independent Mac launchd check ran in the Aqua login session. All three
managed homes reported the same signed-out state and the default Terminal
home reported a matching Claude subscription login. Both launchd jobs
declare no competing Claude configuration or Anthropic credential.

## Cause

The chooser used the saved account selection and allowance without checking
that Claude Code could still authenticate in the selected home. The launcher
checked afterward, when it had no way to ask for a different home.

## Fix

The Mac owner checks Claude Code in each managed home before account selection.
The launcher can exclude a home and ask again before sending its prompt.
The owner's confirmed sign-out requests the existing browser renewal.

## Acceptance scenario

- **Seed:** One unavailable managed home and one verified home, then only an unavailable home.
- **Action:** Ask for a fresh Claude launch while the first choice fails local verification.
- **Expected:** Only the verified home receives a prompt. With no verified home, the launcher refuses before sending it. An unreadable or wrong-account response permits per-launch exclusion without requesting browser renewal.
- **Replayable offline:** yes (the exact-resume fixture also exercises fresh Mac reselection with a fake owner and Claude executable).

For installed acceptance, run the Opus 1M choice and a fresh no-tools,
non-persistent prompt through the installed launcher in the Mac GUI launchd context.

## Follow-up acceptance

- **Seed:** A local sign-out observation, a more recent successful check of the same Mac home, and a borrowed allowance reading for that label.
- **Action:** Evaluate the Mac launch with a newer peer reading showing room, then an older but still fresh peer reading showing a full window.
- **Expected:** The local proof supersedes the older local sign-out in both cases. The peer's allowance still sets admission. The first launch can use the verified home. The second keeps the allowance refusal and its reset. Neither case requests another renewal for the obsolete sign-out.
- **Replayable offline:** yes (the token-login fixture uses the real merge and chooser with disposable accounts).
