---
failure: The Mac guard refused the renewal worker's Chrome process check.
date: 2026-12-26
fix_commits: []
cause_status: confirmed
---

# Mac renewal Chrome process check refused

## What was seen

On December 26 at 17:06:11 UTC the Mac renewal worker answered three Codex
renewals after Computer Use reported that its browser access host was unavailable.
The primary request was `e41d5dbf-6e1b-490e-8e5a-bcfb649bdd38`, worker `mac:100`,
provider turn `01a2b350-796f-7d11-8537-b8d4bf020194`. The 17:05:54 UTC tool
history records a PreToolUse refusal of the instructed process check. The turn
contains no Chrome launch, second inventory or sign-in.

## Cause

The guard treated the process check as a browser action because the command
named Chrome.

## Fix

The renewal instructions now use one fixed status-only command.
The hook checks the live Mac owner for that exact command, using the same current
renewal custody as Computer Use. Wrong or missing custody denies execution.
Chrome launch, site access and all other browser commands keep their own rules.

## Acceptance scenario

- **Seed:** An isolated Mac policy input with a current provider renewal.
- **Action:** Evaluate the exact status-only process command.
- **Expected:** The renewed worker is admitted. Missing, environment-only or
  unrelated authorization, command chaining and Chrome launch retain denial.
- **Replayable offline:** yes, with `bun bot/scripts/mac-surface-policy-check.ts`.

On the Mac the read-only command itself returns only an exit
status. A positive installed hook observation needs an independently admitted
renewal and the command receipt from that exact turn. An ordinary or fabricated
renewal is not a substitute for that observation.

The later diagnostic found the desktop connector unavailable on the Mac.
The process-check change does not restore that separate connector.
