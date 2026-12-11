---
failure: A whole-history keyword search spent minutes making serial code-policy requests before returning.
date: 2026-12-11
fix_commits: [a58abc38]
cause_status: confirmed
---

# Whole-history keyword search had excess policy requests

## What was seen

During installed acceptance on the Mac, the undated keyword search was still
processing code-policy requests after two minutes. In a disposable SQLite
store, three protected texts interleaved with more than 200 ordinary
nonmatching texts were split into two policy calls.

## Cause

Ordinary nonmatches occupied slots in every batch. The reader made more serial
policy calls when unrelated messages were spread through the archive.

## Fix

Classify each row, then drop ordinary nonmatches before batching. Every
code-like row still reaches the policy regardless of the keyword. Local date
coverage is measured before either filter.

## Acceptance scenario

- **Seed:** Three denied code-like texts across more than 200 ordinary nonmatching texts in a disposable store.
- **Action:** Search for words from one protected text across the archive.
- **Expected:** All three protected texts are counted and their text and identities stay hidden. A single policy request carries the three candidates. The response still indicates local rows exist.
- **Replayable offline:** yes, with a disposable Messages-shaped SQLite store and a simulated policy service that counts requests.
