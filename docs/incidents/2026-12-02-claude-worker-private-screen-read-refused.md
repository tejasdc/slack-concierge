---
failure: Claude workers could render the required private screen pictures but could not read them, blocking thnkr.ing screen changes.
date: 2026-12-02
fix_commits: []
cause_status: best-explanation
---

# Claude implementation worker could render private screen checks but could not read them

## What was seen

On Dec 2, 2026, the thnkr.ing worker `concierge:11072` captured the required
real-data phone and laptop screens but Claude's native Read refused the PNGs
outside the worktree. This blocked the held-session notice commit. The original
report is capture `173e10ec8975cb3fe847069d9fbfc802d2fcbf639d0c0091fa8494a06aaf0cff`.

## Cause

A checked-in project allow rule did not help. Fresh worker `concierge:11081`
started with that rule on disk and still got the same refusal for the original
phone image. Claude Code does not honor project-provided grants in a workspace
that has not been explicitly trusted, including noninteractive runs.

## Fix

The owning launch now supplies a PNG-only Read rule for the server thnkr.ing
checkout and its worktrees. It leaves project trust, the existing screenshot
store, host permissions and the screen commit gate in place. The focused start
fixture checks that the rule appears in a thnkr.ing worker and stays absent for
an unrelated project or a path that resolves outside the checkout.

## Acceptance scenario

- **Seed:** A fresh Claude implementation worker in thnkr.ing with a retained private real-data look run.
- **Action:** Open the previously refused PNG using Claude's native Read tool.
- **Expected:** Read returns the image. Report only the outcome and receipt identity.
- **Replayable offline:** no (requires a live Claude worker in the registered project).
