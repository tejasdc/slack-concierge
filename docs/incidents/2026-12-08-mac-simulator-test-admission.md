---
failure: Mac Simulator tests ran from server SSH without a recorded native iOS need.
date: 2026-12-08
fix_commits: []
cause_status: confirmed
---

# Mac Simulator tests ran outside a recorded native iOS request

## What was seen

On December 8 the server Jot builder (Concierge session 11221, Claude Sonnet 5.5)
used Claude Code’s managed Bash tool for two Simulator runs. The builder’s retained
tool results reported 1,213 Jot tests and 1,193 baseline tests against an iPhone 17
Pro Simulator. Both runs reported test failures. Its later direct Simulator control
call was refused before execution.

## Cause

The Jot run used a shell program supplied on SSH’s standard input. The server
hook saw the SSH command but could not read the file as part of the command text.
The baseline run submitted Xcode’s test action inline, which the previous guard
did not recognize. The October enforcement checked explicit Simulator control and
browser actions. The prior installed-hook probes did not cover either form.

## Fix

The managed shell hook refuses the two forms before SSH starts. The existing
admitted Mac peer route is the supported path for native tests
[decision: his-mac-only-when-the-server-cannot].

## Acceptance scenario

- **Seed:** A managed server tool call with no Mac need and a separate accepted
  Mac session with a native iOS need.
- **Action:** Submit inert command text for both server forms and a Mac-local
  Xcode test to the focused Mac surface policy check.
- **Expected:** The server hook rejects both forms and directs the caller to the
  Mac owner. The Mac hook permits the test with the accepted need. An environment
  value alone does not grant access. Ordinary SSH reads and Xcode diagnostics pass.
- **Replayable offline:** yes (the fixture executes no SSH or Simulator process).
