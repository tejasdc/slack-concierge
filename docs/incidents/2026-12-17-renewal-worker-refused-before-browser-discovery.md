---
failure: The Mac renewal worker stopped before checking its Chrome connection.
date: 2026-12-17
fix_commits: []
cause_status: confirmed
---

# Mac renewal stopped before browser discovery

## What was seen

The December 17 server renewal at 12:50 p.m. Eastern returned a pre-auth browser
failure with unknown browser connection and binding. The worker's retained turn
declined to use the signed-in Chrome profile before making a browser call.
Dec 11 receipts separately recorded an actual browser-host error.

## Cause

The generated session guidance forbade attaching to signed-in Chrome without
mentioning the existing exception for an authenticated provider renewal. The
renewal request asked for Chrome but gave no explicit discovery step under
that exception.

## Fix

Explain the existing renewal scope in session guidance and have the renewal
worker discover the browser connection before opening a tab or creating a
sign-in. The Mac tool guard still decides access from the exact active request.
Use the browser tool's observed result when reporting a failure.

## Acceptance scenario

- **Seed:** One admitted provider renewal and an ordinary request on the same Mac.
- **Action:** Exercise Chrome connection discovery through the designated renewal worker and try it through the ordinary request.
- **Expected:** The renewal reaches Chrome discovery under its admitted scope. The ordinary request remains refused. With the expected Chrome connection established, Accounts verifies the named managed login on the Mac. One non-persistent Opus 1M prompt through the installed launcher returns successfully using that account. The worker restores the original browser account.
- **Replayable offline:** Partly. A disposable run can verify the generated instructions and authorization boundary. Browser discovery, account verification and the launcher probe require the installed Mac.
