---
failure: A reused peer reply action returned a different request’s receipt as if the reply had been accepted.
date: 2026-12-10
fix_commits: []
cause_status: confirmed
---

# Reused peer reply identity returned the wrong receipt

## What was seen

While reviewing the rule that keeps partial replies quiet, a reviewer submitted a notified partial to one peer-delivered request using an action already accepted on another. The caller got the second request’s inspection. No new reply, notification, or refusal was retained. The verified report entered Concierge as capture `29c2008bd0a9f08ac74407444b85cb8c054baa3669ae9b81b7fd5a53f784d428`.

## Cause

The receiving coordinator treated the existence of a source input and action pair as proof of a retry. Its early receipt path skipped both payload comparison and the notified-partial refusal.

## Fix

Use one normalized reply representation for acceptance and retry comparison. Require the exact request, source run, words, reply options and attachment custody to match before returning the existing receipt. Compare the reply independently of evidence the owner generated during admission. A conflicting notified partial also records its refusal.

## Acceptance scenario

- **Seed:** Two peer deliveries held by the same worker. Accept a quiet reply with a file on the first request.
- **Action:** Reuse the reply action on the second request with notification enabled, or change the first reply’s words, attachment bytes, or source run. Retry the original reply with identical content.
- **Expected:** Changed submissions are refused and create no second reply or attachment. The attempted partial notification is recorded as refused. An exact historical notified partial can still retrieve its original receipt after the run ends.
- **Replayable offline:** yes, in `bot/scripts/asked-answer-fixture.ts` with a disposable ledger.
