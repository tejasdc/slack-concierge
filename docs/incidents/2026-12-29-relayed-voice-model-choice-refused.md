---
failure: His explicit Astra and Fable choice, spoken in a voice note, was refused for every agent that relayed it.
date: 2026-12-29
fix_commits: []
cause_status: confirmed
---

# Relayed voice-note model choice refused

## What was seen

At 6:24 PM Eastern on Dec 29, in his phone OS thread, Tejas sent a voice note telling the phone OS coordinator to design and build his ItemOS screens on "GP 6 Astra" and "fable and Astra", and never on ChatGPT Pro. The coordinator's Fable and Astra starts were refused. The Inbox router's retries, with frustration and his choice named as the reason, were refused too.

## Cause

The message's typed text was about fastboot, and his choice was only in the attached recording. The model-choice reader read the typed text alone. Two further gaps would have refused it even with the transcript: "GPT-6 Astra", his name for the family, named only the retired 6.0 model, and a spoken sentence opening "I mean like …" read as a remark, not an instruction. A session started on his choice would also have dropped the coordinator's follow-ups to Sol.

## Fix

His words now include his own voice transcripts. "GPT-6 Astra" (and "GP 6", "GPD 6") choose the current Astra. Spoken discourse markers no longer count as the subject of a sentence. A session an agent started for his work on his verified choice keeps that model for later turns.

## Acceptance scenario

- **Seed:** A human message whose typed text is unrelated and whose voice transcript is the Dec 29 words; an agent request relayed from it.
- **Action:** Ask whether he chose Astra and Fable; start an Astra session from his words and dispatch an agent follow-up.
- **Expected:** Both choices count from the transcript; "never use Astra" spoken still refuses; the follow-up stays on Astra; a conversation he set to Astra himself still refuses an agent turn without a reason.
- **Replayable offline:** yes (`bot/scripts/model-choice-custody-check.ts`, `bot/scripts/astra-dispatch-substitution-fixture.ts`, `bot/scripts/implementation-edit-gate-fixture.ts`).
