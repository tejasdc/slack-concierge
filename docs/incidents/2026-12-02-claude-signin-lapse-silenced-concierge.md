---
failure: Both server Claude sign-ins reached Claude's hard time limit and Concierge went silent for five hours; the repair agent could not run, held sessions only said "waiting", and Tejas was never told what to do.
date: 2026-12-02
fix_commits: []
cause_status: confirmed
---

# Every Claude session waited five hours with no explanation

## What was seen

Dec 2 2026, server ax41. From 09:00 to 14:15 ET every Claude session was held. Tejas, 1:33 PM,
bug report af4b8c84: "Why am I … waiting? Why am I paying $1000 of subscriptions when I'm …
sitting and waiting here? … Do you fucking kill the whole fucking system?" Seven captures sat
unfiled for 30+ minutes, the repair agent never acted on its notices, and Codex had room the
whole time.

## Cause

Confirmed from the owner log (`journalctl -u concierge-bot`) and the account homes:

A second, self-inflicted lapse: at 14:59:55 ET a "live check with safety timer" sent over ssh from a
Mac agent renamed hey@tejas.nyc's `.credentials.json` for about 60 seconds to make the resolver
answer "missing"; for that minute the account was really signed out (turns refused "Not logged in"
from 15:00:03, auth hold of 9 inputs, released 15:03:08). The guard now refuses that command.

- 09:00:04 tejastej.dc@gmail.com's turn was refused: "Failed to authenticate: this login reached
  its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use
  `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs". 09:00:32 the repair
  agent's exact resume on hey@tejas.nyc failed with `loggedIn=false` ("original account … has no
  working home"), and was failed as permanent. 10:00–10:04 every hey@tejas.nyc turn read
  "Runner ax41 cannot resolve selected Claude account hey@tejas.nyc (missing)". Both interactive
  logins had reached Claude's non-renewable limit; no Concierge code removed them. The
  `.credentials.json.cleared-1796238858` copies in three homes were made at 14:14:18 ET (the 09:00
  mtime is the copied content's); no Concierge code writes that name.
- Server Claude accounts only supported interactive logins (`.credentials.json`); a home without
  one is invisible to account resolution, so Claude's documented unattended path (a one-year
  `claude setup-token` token) could not be used.
- Renewal depended on the Mac browser agent. It was `queued_offline` at 09:00 and later failed
  twice (`PREAUTH_BROWSER_UNAVAILABLE`, `PREAUTH_ENTRANCE_BLOCKED`). Its overdue reminders go only
  to the repair agent.
- The repair agent is a Claude session. Its automatic provider failover moves only on allowance
  evidence (commit a2e4a41f excluded sign-in waits), so it stayed held on Claude and nobody acted.
- The sign-in hold notice to Tejas's phone (`provider_outage`) is sent only when no repair route
  exists; with the repair route present Concierge sent `provider_hold_observed`, which thnkr.ing
  does not show. Held sessions carried no reason beyond "waiting".
- The hold released at 14:15:05 on an interval reading once a fresh login appeared, and the
  release itself recorded "resolved" before any held work had run.

## Fix

The guard refusing agent changes to live sign-in files shipped first (`bot/src/live-credential-policy.ts`). The rest ships as one change set (Concierge and thnkr.ing):

- Token-backed Claude accounts: a home with a long-lived `claude setup-token` token resolves, is
  chosen, and launches with `CLAUDE_CODE_OAUTH_TOKEN` in its own config folder; tokens are issued
  through the server sign-in path and warned 30 days before expiry.
- The repair role leaves Claude for Codex when no Claude account can sign in, through the ordinary
  handoff, and stays there.
- Definitive sign-in failures are named; an exact resume with no working home is held, not failed.
- Held sessions carry a model-free reason (since, account, saved, next step) shown in thnkr.ing.
- One updated phone notice when automatic renewal cannot fix it; "restored" only after a real
  authenticated turn, with counts of held work resumed and still held.
- Inbox captures held by a sign-in wait stay visible as awaiting routing.
- A source-bound drill reproduces a sign-in lapse for the repair role and named sessions without
  touching credentials.

The Inbox router itself stays pinned to its Claude session (permanent decision
inbox-router-pinned-to-one-claude-session); moving it automatically needs Tejas's approval.

## Acceptance scenario

- **Seed:** the repair role on a Claude session with a queued notice; one ordinary Claude
  session with a queued message; every Claude account unusable for sign-in (drill).
- **Action:** a Claude turn is refused for sign-in.
- **Expected:** within 60 s the repair role is proposed to a Codex successor and runs there; the
  ordinary session shows "Claude sign-in required since …" with its account and next step; one
  phone notice names what Tejas must do; after sign-in returns, "restored" is recorded only after
  a real Claude turn succeeds.
- **Replayable offline:** no (needs provider dispatch, the runner and the drill).
