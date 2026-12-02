---
failure: Two sessions held live renewing watches on the thread reader's due-list file, woke together on every change and raced on the same list and files.
date: 2026-12-02
fix_commits: []
cause_status: confirmed
---

# Two sessions watched one standing role's file

## What was seen

The thread-reader role is bound to concierge:10263, which watched
`/var/lib/thinkering/production/thread-reader-due.json`. An older session, concierge:4650 (no role,
same folder), kept its own renewing watch on the same file. Both woke on every change and raced on
the due list and shared tmp files. Since Dec 1 this dropped a Celine Nguyen update, emptied a saved
file and delayed two threads. The repair agent could not cancel the older watch: cancel refused any
watch the caller did not register.

## Cause

One series per file was enforced only inside a provider-recovery lineage (PR #412). A session outside
the lineage, or a role re-bound to another session, left two live series, and nothing tied a role's
file to its bound session.

## Fix

A role's file has one live watch, held by the bound session: its registration cancels others, others
are refused, re-binding moves the series, and any session may cancel any watch with an audit log.
See WATCHES.md, "A role's file".

## Acceptance scenario

- **Seed:** an unbound session with a live watch on a file; the role's session registers on it; a
  third session tries; the role is re-bound; an outsider cancels the watch.
- **Action:** register the role session's watch, a third session's watch, re-bind, then cancel from an outsider.
- **Expected:** only the role's session holds a live watch; the third is refused naming role and
  holder; the series moves with the role; the cancel succeeds.
- **Check:** `bun run scripts/role-file-watch-fixture.ts`.
