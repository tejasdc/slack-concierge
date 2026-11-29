---
failure: Every agent-browser read of the Inbox router's request receipts was refused for its byte budget, and a thnkr.ing page retried it about ten times a second for 35 minutes.
date: 2026-11-29
fix_commits: []
cause_status: confirmed
---

# The Inbox router's receipts never loaded for agent browsers, and the refusals flooded the logs

## What was seen

Between 06:26 and about 07:00 UTC on 2026-11-29, `GET /sessions/v1/presentation/receipts/:id`
for concierge:9832 (the Inbox router) was refused with `owner_read_budget_refused`,
reason `bytes`, roughly 20,000 times in 45 minutes. The callers were two agent browsers
(sessions concierge:10710 and concierge:10711) with the Inbox router conversation open, each asking
for the newest page, limit 40. Grafana raised "Logging outgrew its budget": concierge-bot wrote
15.5 MB in ten minutes, almost all of it this refusal, and thnkr.ing 27.8 MB.

## Cause

The receipt window filters each of up to forty receipts through `inputIdContentVisible`, and each
call ran `contentReader()`, which re-read the reading agent's own accepted input and its turn row.
The interactive storage budget counts result bytes across the whole request, so forty copies of the
reader's own rows exceeded it before the page was built. The refusal stack ran
`presentationReceiptWindow → filter → inputIdContentVisible → contentReader → checkRead`. Signed-in
human reads are trusted readers and never reach that lookup, so only agent browsers hit it.

The flood's rate came from thnkr.ing: its browser client treated a 503 with this code as "owner
unreachable", which flipped its reachability state and re-ran the conversation's receipt effect on
every flip. That half is fixed in thnkr.ing (failure case
thinkering-receipt-budget-refusal-read-as-outage).

## Fix

The resolved reader is kept on the request's content-reader scope, so a page reads the reader's
input and turn once. Changing the source (`adoptContentSource`, `withContentSource`) clears it.

## Acceptance scenario

- **Seed:** a session with at least 40 prepared receipts and an agent source whose accepted input
  and turn rows are large (several kilobytes each).
- **Action:** that agent reads `GET /sessions/v1/presentation/receipts/<session>?limit=40` with its
  `x-concierge-agent-source` pair.
- **Expected:** a 200 page of receipts; the storage work for the request shows one read of the
  reader's input and turn, and no `owner_read_budget_refused` line.
- **Replayable offline:** yes (state copy with `CONCIERGE_STATE_DIR`).
