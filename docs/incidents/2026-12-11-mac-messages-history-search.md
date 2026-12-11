---
failure: Agent search missed an older message that Messages on the Mac found by keyword.
date: 2026-12-11
fix_commits: [f22f01d0, b09137ac]
cause_status: confirmed
---

# Mac Messages search missed older conversations

## What was seen

The installed agent reader refused an unscoped January 2024 date window. Several
exact conversation reads returned no rows. Tejas found the target January 25
message by entering its distinctive word in Messages on the same Mac.

## Cause

Undated agent searches used the recent lookback, which capped at 365 days. The
older date reader required an exact conversation identifier already known to the
agent. An empty result carried no independent evidence of local date coverage.

## Fix

Undated keyword searches cover the retained Messages history across conversations.
Date windows can be searched without a conversation identifier. The filtered
reader reports locally observed date bounds and whether the window has rows
independently of keyword matches. The same reader continues to use the
thnkr.ing code decisions for code-like texts.

## Acceptance scenario

- **Seed:** An older chat with a unique ordinary word, a protected code, and a recent chat. Give the older chat no recent rows.
- **Action:** Search for the unique word without a date or conversation. Then request a window before the seeded history and search for the protected code.
- **Expected:** The older message and its conversation are found. The empty window reports the local coverage and points to Messages on the iPhone or Photos. The protected code stays hidden.
- **Replayable offline:** yes, using a disposable Messages-shaped SQLite store and an explicit deny from a simulated policy service.
