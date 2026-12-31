---
failure: Fresh Codex requests stayed queued while an account with room was already active.
date: 2026-12-30
fix_commits: []
cause_status: confirmed
---

# Fresh Codex requests waited for a forecast account switch

## What was seen

The original naming-check request `df09c567-070f-46ea-b992-88dab64f16a4`
remained queued and had no Codex account or thread. The queue described that wait
as Codex failing to answer. A separate GPT-6 Luna request naming the active login
was acknowledged at 02:52:57 UTC, returned `ok`, and appeared in the App Server's
Agents section. The original request was still queued after that answer.

## Cause

The opening-account forecast preferred another saved login. Codex shares one
login across its App Server, so Concierge must wait for running turns before
switching. The opening path sent the accepted request back to its queue whenever
the preferred switch was deferred, even when the active login could take it.

## Fix

Use the forecast winner when the login can be switched safely. If a switch
defers and admission is open, an unnamed opening can use the active login with
fresh included room. The turn still proves its account with the App Server.
Named openings and unresolved changes keep their existing account and custody
requirements.

## Acceptance scenario

- **Seed:** Keep a Codex turn active and give the current login fresh included room while a saved login has a better forecast.
- **Action:** Open a new Codex request without naming a login.
- **Expected:** The opening selects the active account without switching. A named inactive account, an exhausted or stale current reading, and unresolved switch evidence keep their prior guards.
- **Replayable offline:** yes (`cd bot && bun scripts/codex-opening-account-fixture.ts`).
