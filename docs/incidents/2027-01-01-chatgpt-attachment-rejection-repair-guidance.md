---
failure: An errored ChatGPT attachment rejection sent the asker to recovery commands that could neither inspect the receipt nor correct the packet.
date: 2027-01-01
fix_commits: []
cause_status: confirmed
---

# ChatGPT attachment rejection gave the asker the wrong recovery path

## What was seen

ChatGPT Pro received zero of the 22 attachments in the Sync R3 review packet. Thinkering's browser receipt for request `200e7c6e-335e-4add-b88c-e38de574146a` and run `5af77204-73d5-4d2b-a664-a9df6910c140` records a prepared run, an attachment rejection and no sent message or answer. Concierge's native turn 46449 errored before acknowledgement. Its communication request stayed admitted because the review was still owed.

The repair notice suggested requeueing the unchanged packet. The requeue and reconciliation commands both refused.

## Cause

The requeue command requires a retryable receipt, and an attachment rejection is a terminal result for those bytes. Reconciliation excluded errored turns. Attachment correction was available, but its guidance required the communication request itself to have settled failed and overlooked the terminal evidence recorded during observation.

## Fix

Explicit agent reconciliation can now inspect an errored native ChatGPT turn's exact receipt. The result directs the original asker to correction for a proven attachment rejection or original-run requeue for a retryable no-send failure. The browser receipt is read and retained, with no change to the turn or send. Repair notices use the existing attachment-correction eligibility rule and read the retained terminal observation as well as a terminal receipt. Actual correction still checks the exact original question, task, binding and live browser receipt.

## Acceptance scenario

- **Seed:** Keep a ChatGPT request admitted with the answer still owed. Give it an errored original turn and an attachment-stage rejection for that exact run with no acknowledgement, provider turn or answer.
- **Action:** Read the repair guidance and invoke agent reconciliation for the original request. Repeat with an uncertain receipt.
- **Expected:** The guidance and exact failed receipt point to attachment correction. The uncertain receipt points to no send action. The original turn and outstanding answer stay in custody.
- **Replayable offline:** yes, in the disposable owner fixture `bot/scripts/chatgpt-tool-read-acceptance.ts` with a controlled browser receipt.
