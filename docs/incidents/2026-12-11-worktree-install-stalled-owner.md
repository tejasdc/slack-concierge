---
failure: Starting a coding task froze Concierge's owner for up to 6.9 s and thnkr.ing's attachment and command status reads for 2.5-6.7 s while the task's dependencies were installed
date: 2026-12-11
fix_commits: [cb735b41]
cause_status: confirmed
---

# Attachment and command status reads in thnkr.ing stalled for seconds

## What was seen

thnkr.ing's nightly review (request a1056291) found two attachment reads waiting 2,452 and
2,476 ms for Concierge's first byte at 03:16:26 UTC, and two command status reads to the command
intake taking 6,700 ms, finishing at 03:16:34.79. Concierge logged `owner_event_loop_lag` 589 ms,
2,971 ms and 6,829 ms between 03:16:23 and 03:16:34, labelled with the last marked task
(`POST /sessions/:id/inputs`), and `ledger_durability_slow_sync` 3,087 ms then 9,228 ms
(fdatasync 9,143 ms).

## Cause

No query was slow. The owner's blocked statements were single-row updates (a peer-request delivery
status, a provider progress flush) whose thread sat in uninterruptible disk wait on
`do_get_write_access` and `__wait_on_buffer`: the root ext4 journal was busy. At 03:16:08 the
runner created implementation worktree `impl-e5971440a716dd298380`; its bootstrap ran
`bun install --frozen-lockfile`, and because the disk-pressure cleanup empties Bun's cache every
run while the disk is 99% full, Bun downloaded and wrote every package again: about 520 MB, 425 MB
of it two Claude Code binaries, none of it hard-linked (8,812 files with one link). The runner's
cgroup wrote 545 MB that minute (`io_by_owner`) under the agents' 30 MB/s write cap, so the dirty
data drained for ~17 s and held the journal, which every ledger commit and the command intake's own
SQLite writes go through. Everything released at 03:16:34.8. The command status read itself is a
local read in the intake (it never calls the owner); it waited because the intake's single event
loop was held the same way.

## Fix

`scripts/worktree-bootstrap.sh` hard-links the main checkout's `bot/node_modules` into a new
worktree when both `bun.lock` files match, then runs `bun install --frozen-lockfile` to reconcile.
Measured: 1.9 s, no package changed, no file data written; upgrading a hard-linked package in a copy
left the original's bytes intact. The intake now logs `human_command_status_served` per status read
and `capture_ingress_event_loop_lag` for any 200 ms stall.

Not fixed here (remote-box's): the root disk at 99% full, the cleanup emptying Bun's cache, and
the agents' write cap that turns a burst into a long journal hold.

## Acceptance scenario

- **Seed:** a Concierge checkout with installed `bot/node_modules` and an empty Bun cache.
- **Action:** create a task worktree with `wt <name>` (or `sessions implement`).
- **Expected:** the new worktree's `bot/node_modules` files share inodes with the main checkout's,
  `bun install` reports no changes, and no `ledger_durability_slow_sync` above 1 s follows.
- **Replayable offline:** yes (filesystem only; the stall itself needs the production disk).
