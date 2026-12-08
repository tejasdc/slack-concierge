---
failure: One ChatGPT Pro answer still unfinished at the three-hour cutoff was reported as a ChatGPT channel failure and as the whole ChatGPT account's work stopping.
date: 2026-12-08
fix_commits: []
cause_status: confirmed
---

# One unfinished ChatGPT answer read as a shared channel failure

## What was seen

Thinkering receipt 13ad1eff acknowledged a Pro send at 00:27:13 UTC, read live message events until 03:16:05, and closed the answer at 03:28:09 with CHATGPT_ANSWER_UNFINISHED, its intended three-hour cutoff. Four nearby runs completed, three of them sent later. Concierge nevertheless filed a `chatgpt_channel` repair notice and a `retry_stopped` notice saying "The chatgpt account's work stopped after repeated failures".

## Cause

Concierge receives the cutoff as a confirmed terminal CHATGPT_RUN_FAILED whose message starts with CHATGPT_ANSWER_UNFINISHED. Two paths treated it as channel-wide:

- The ChatGPT failure hook files a channel repair notice for every code outside its short suppression list.
- The turn's permanent failure was recorded on the shared `provider:chatgpt:profile` breaker. A permanent failure trips that breaker at once and publishes the account-wide notice.

That breaker gates no dispatch: nothing reads it before a send, and the next ChatGPT success clears it. Its harm was the false notice, and that, while tripped, it would not announce a genuine permanent fault.

## Fix

One classifier at the capability boundary names a confirmed outcome of a question ChatGPT took and Concierge kept reading as that question's own result. Both the channel hook and the turn breaker skip it. The turn still parks terminal and is never replayed; the asking agent still learns the outcome through its answer duty.

CHATGPT_MODEL_MISMATCH, sign-in, account, send, capability and uncertain failures keep their channel classification.

## Acceptance scenario

- **Seed:** a ChatGPT turn whose run ends failed with CHATGPT_ANSWER_UNFINISHED.
- **Action:** Concierge handles the failure.
- **Expected:** no `chatgpt_channel` repair notice, no `retry_stopped` notice and no `provider:chatgpt:profile` breaker row. The turn is parked terminal and not replayed, and the asking agent's answer duty reports the failure.
- **Replayable offline:** no. It needs a real three-hour unfinished answer, so it is checked by the classifier, the build, and the installed release's log event `chatgpt_question_outcome_not_channel`.
