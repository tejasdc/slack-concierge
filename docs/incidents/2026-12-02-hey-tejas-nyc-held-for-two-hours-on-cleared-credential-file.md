---
failure: A conversation bound to hey@tejas.nyc was held for two hours because its per-account credential file lost its refresh token, while tejastej.dc@gmail.com was signed in and had room.
date: 2026-12-02
fix_commits: []
cause_status: confirmed
---

# Account loss held a conversation that could have migrated

## What was seen

Tejas's Concierge session (id 10263) bound to the hey@tejas.nyc Claude account received
the "Runner ax41 cannot resolve selected Claude account hey@tejas.nyc (missing); the turn
remains held." refusal on each of eleven retries across two hours (17:05–19:05 UTC). The
Mac panel showed hey@tejas.nyc as "This sign-in stopped working. It needs signing in
again." while tejastej.dc@gmail.com was "in use" at 1% weekly and had full room. Turns
36634–36637 errored out at 17:18 before retry-budget exhaustion. Tejas observed:
*"an account should never be blocked"* and was willing to lose his patience to say so.

## Cause

Two layered faults — one credential-storage leak, and one dispatcher refusal that treated
the leak as fatal to the whole conversation.

1. **Credential split-brain.** Claude Code's OAuth refresh wrote the refreshed
   `.credentials.json` for hey@tejas.nyc into the live `/root/.claude` root instead of the
   per-account folder `/root/.claude-accounts/hey-tejas-nyc`. The per-account folder's file
   was rewritten in the same window with an empty `refreshToken` and `expiresAt: 0`. The
   account-home resolver treated the per-account folder as signed-out and did not fall
   back to the live-root sign-in that matched the same account label. tejas@chann.app and
   "second" showed the same shape, all three files mtime 2026-12-02 ~09:00.

2. **Strict session-to-account binding in our launcher.** Both the Concierge dispatcher
   (in `turn-execution.ts`) and the agent-shell launcher (`agent-claude-launch.ts`)
   treated the session's bound account as a mandate: validate-returned-missing threw a
   retryable refusal that just re-tried the same refusal, and the launcher refused the
   resume outright when the transcript's header-named account had no working home. The
   historical justification for the strict binding was an incident-era inference, never
   confirmed by experiment. On 2026-12-02 we ran the experiment: session f0decd6b was
   created under hey@tejas.nyc and resumed under tejastej.dc@gmail.com's config dir. It
   resumed. It ran. It billed tejastej.dc@gmail.com. The stock Anthropic CLI does not
   care which account owned the transcript.

## Fix

- **Immediate recovery (operator step):** The live root held hey@tejas.nyc's valid
  refresh token. Copying `/root/.claude/.credentials.json` into
  `/root/.claude-accounts/hey-tejas-nyc/.credentials.json` and clearing the
  `claude_home_signed_out` ledger entry released the two held turns within thirty
  seconds. Backups of the cleared files are kept beside each per-account folder as
  `.credentials.json.cleared-<ts>`.

- **Dispatcher migration on account loss.** When the runner's `accounts.validate` returns
  `missing` for the chosen account, the dispatcher now records the home as signed-out and
  calls `claudeDispatchWithRoomBesides` to pick another working account with room. Up to
  three re-picks per turn. A turn only holds when no signed-in account with room is
  available — a true "need a sign-in" state, not a "one account is broken" state.

- **Launcher falls through on header mismatch.** The `agent-claude-launch.ts`
  dispatcher-bound-no-matching-home refusal (the C3 branch) and the JSONL header
  no-working-home refusal both fall through to `useConciergeChoice=true` instead of
  throwing. Legitimate refusals (malformed header, unavailable transcript, Concierge's own
  picked home not actually signed in, multiple resume arguments) still refuse before the
  prompt.

The underlying credential-storage leak is NOT fixed by this change. A follow-up should
teach the account-home resolver to fall back to the live-root sign-in when a per-account
folder's `.credentials.json` has no refresh token but the live root holds a matching
working sign-in for that label, so the file split-brain can't re-poison a home again.

## Acceptance scenario

- **Seed:** a Concierge session bound to account A; A has no resolvable home on this
  runner (missing refresh token in its per-account folder); account B has a working home
  and weekly room.
- **Action:** the session receives a new turn.
- **Expected:** the dispatcher marks A's home signed-out, picks B via
  `claudeDispatchWithRoomBesides`, validates B, launches under B. No hold. No refusal.
- **Replayable offline:** partial. The launcher-side fall-through is covered by
  `bot/scripts/claude-exact-resume-check.ts`. The dispatcher-side migration is validated
  live on remote-box after deploy.
