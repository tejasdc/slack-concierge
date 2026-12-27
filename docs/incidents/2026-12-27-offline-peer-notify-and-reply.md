---
failure: A sleeping Mac caused two repair notices and left a retained reply out of automatic delivery.
date: 2026-12-27
fix_commits: []
cause_status: confirmed
---

# An offline Mac exhausted status and reply retries

## What was seen

On AX41 at 13:22:47 UTC, the status notification for request
`6fe1be38-e588-45c4-8c58-ff8e68bc043f` exhausted 12 attempts and filed a repair
notice. At 13:25:58 UTC, reply `118bf30f-daf1-4c6c-adaa-9c2cf794a894` for the
same request exhausted its 16-attempt, 15-minute window, filed another notice,
and moved to `failed_deadline`. Tailscale showed the Mac offline with a valid key.
The request path timed out. The host did not report a connection refusal.

## Cause

The shared peer client distinguishes a transport timeout from sustained
connection refusal for outage notices. The status and reply retry wrappers
treated transport unavailability as a failure of each operation and independently
published a notice at exhaustion. The November change in `55b8512a` bypassed the
wrapper for an unchanged queued status. A changed status and a pending reply
still used those wrappers.

## Fix

Defer unavailable transports to the existing peer reconciliation. Keep the
acknowledged status and pending reply identity and bytes until the origin
confirms them. Use the shared peer availability breaker so sustained refusal
continues to surface through the existing repair path. The historical failed
reply remains recorded with its original disposition.

An outage detected by any peer operation also clears that peer's cached reply
retry ages. When the origin had already reported a reply as pending, the first
transient error after reconnect no longer exhausts an old retry window.

## Acceptance scenario

- **Seed:** An isolated owner with a queued incoming delivery and a retained
  progress reply whose origin initially times out.
- **Action:** Attempt status notification and reply forwarding through the peer
  client. Simulate sustained connection refusal, then a healthy origin returning
  confirmation for the exact reply and a cancellation on the unchanged queued status.
- **Expected:** No notice on timeouts. The status is still unacknowledged and the
  exact reply stays pending. Sustained refusal creates one shared outage notice.
  On reconnect the exact reply is confirmed, the status is acknowledged, and the
  unchanged queued status learns about the cancellation. No request is submitted again.
- **Replayable offline:** yes. Run `bun run scripts/peer-answer-guarantee-fixture.ts`
  from `bot/`. It uses a fresh ledger and simulated responses, with no Mac calls.
