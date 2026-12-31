---
failure: His explicit GPT-6.3 Astra choice was refused because speech recognition garbled the version as "GP 66.3".
date: 2026-12-31
fix_commits: []
cause_status: confirmed
---

# Garbled model version refused his Astra choice

## What was seen

In the NYE poster thread Tejas said "Uh, get us GP 66.3 Astra here to do all of the design" (input 262b19cb, dictated text). Concierge refused to start Astra under the automatic escalation rules; the poster session ran the design on a Codex helper instead. This was the second report of his explicit model choice being refused (first: Dec 29, a voice note).

## Cause

The reader correctly read the sentence as an instruction. The model mention failed: the bare name "Astra" is rejected when a number comes right before it, a guard that stops "6.2 Astra" (a retired version) from choosing 6.3. "66.3" is not any real version, so the guard discarded the mention.

## Fix

Versions spoken with a GPT family name are resolved against the real versions in Concierge's model list before reading: spoken numbers become digits; an exact version names only itself; a doubled major number ("66.3", "6 6.3") repairs to that exact version, retired or current; anything else stays unresolved and names nothing. A ChatGPT Pro design critique rejected the first proposal (any real version as a suffix, which would pass "16.3") and treating unknown versions as the current model (which would pass "6.4"). A possessive mention ("Astra's output") no longer counts as a choice.

## Acceptance scenario

- **Seed:** His Dec 31 words; the critique's regression set ("GP 16.3", "6.32", "six point two", "GPT-6.2-Astra", conditional and retracted forms, "Fable to review Astra's output", a 6.4 rollover).
- **Action:** Ask whether he chose the current Astra, a retired Astra, Fable, or a hypothetical 6.4.
- **Expected:** His words choose 6.3; repairs keep retired versions retired and never authorize a newer one; unresolved numbers, conditions, retractions and possessives choose nothing.
- **Replayable offline:** yes (`bot/scripts/model-choice-custody-check.ts`).
