---
failure: Certified migration recovery copies kept occupying root space until another deployment.
date: 2026-12-25
fix_commits: []
cause_status: confirmed
---

# Certified recovery copies waited for another deployment

## What was seen

The noon migration published a 5.40 GB verified recovery copy. Three verified recovery
copies occupied about 16.19 GB while root had 14.26 GB free after unrelated safe cleanup.
The detached audit passed at 1:01 PM Eastern and certified the noon obligation, but its
installed command did not run automatic-copy retention. No recovery bytes were released
by that audit.

## Cause

The audit wrote a durable certificate and exited. Automatic-copy retention ran on
publication or a later deployment, so certification alone did not release excess copies.
The existing migration preflight could defer the next copy, but it did not reclaim the
space when certification made the older copies eligible.

## Fix

The sealed detached audit calls the same automatic-copy retention policy after its
durable certificate and on an idle later invocation. Pending audit recovery copies and
the newest verified automatic rollback copy remain protected. A retention error fails
the existing audit service and is retried on its next invocation, even if a separate
recovery remains unavailable. Retention and deployment backup planning share the
existing migration snapshot lock, while full audit checks remain outside it. No new schedule,
notification path, or machine-wide disk limit is added.

## Acceptance scenario

- **Seed:** Create three verified automatic copies and a migration audit whose durable
  certificate is written before an interrupted process can run retention; leave a
  separate unavailable recovery pending.
- **Action:** Invoke the detached audit again with no migration pending; first simulate
  a failed retention command, then retry with the sealed migrator available.
- **Expected:** The first invocation fails visibly without removing copies. The next
  invocation releases certified excess while the unrelated recovery remains pending
  and fails for that outstanding obligation. An idle invocation preserves the newest
  two, and a fresh successful audit also applies retention immediately.
- **Replayable offline:** yes, in the migration audit acceptance fixture.
