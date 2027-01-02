---
failure: Concierge accepted a consultation on a Codex model that could no longer answer.
date: 2027-01-02
fix_commits: []
cause_status: confirmed
---

# Voice Transcription took a consultation that could not start

## What was seen

At 1:59 a.m. Eastern, Concierge admitted an informational request to Voice
Transcription, which was bound to GPT-5.6 Sol. Codex permanently rejected the
model before an answer. The request closed as failed and the requester received
that result. Codex still offered GPT-6.2 Sol on the same account. The installed
App Server's complete model list, including hidden models, omitted GPT-5.6 Sol
but still included GPT-5.6 Luna and several superseded GPT-6 versions.

## Cause

An exact addressed request verified that the provider and conversation were
reachable without checking the retained model binding. Codex rejected the
model after Concierge had already admitted the request.

## Fix

The owner refuses new sends to a confirmed unavailable binding before admitting
them. The refusal points to the session's explicit next-turn model control.
This keeps model selection with the person who owns the session and leaves
retained requests available under their original identities.

## Acceptance scenario

- **Seed:** A native Codex conversation bound to GPT-5.6 Sol and another bound
  to the still available GPT-5.6 Luna.
- **Action:** Submit fresh informational requests to both addresses.
- **Expected:** GPT-5.6 Sol yields a refusal naming the model control, with no
  new request, input or turn. GPT-5.6 Luna still takes the request.
- **Replayable offline:** yes (use the owner and request coordinator with
  disposable session state).
