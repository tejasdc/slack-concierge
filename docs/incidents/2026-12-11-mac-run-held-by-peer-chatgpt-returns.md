---
failure: A Mac run that read its server-answered ChatGPT reviews could not record handling them, so it could not finish until it ended.
date: 2026-12-11
fix_commits: []
cause_status: confirmed
---

# A Mac run could not account for ChatGPT answers it had already read

## What was seen

A Mac repair run (Mac session 473, task request `cfa63ee9`) asked ChatGPT Pro on
the server for two reviews. Their answers reached the Mac at 11:26 and 11:39
UTC. The run read both with `sessions get`, but `sessions answer` refused because
the answers had not been acknowledged, and the run's completed reply was refused
while those answers stayed open. Their automatic returns were queued behind the
same running turn and were accepted only at 11:57:49 and 11:59:52, after the run
ended. No review was sent again.

## Cause

A Mac question that ChatGPT on the server answers is a peer request on the Mac,
and its final lives in the peer event ledger. The read receipt that lets a run
account for an answer it read was issued only on the local request path, and
both issuing and checking it looked only in the local communication ledger. The
peer path returned the answer with no receipt.

## Fix

The read receipt finds the answer's final in either ledger (both are written
once and never rewritten), and the peer `sessions get` path issues it to the
exact asking run, with the same task, run and answer-content checks.

## Live check found a second gap

After the first fix installed, Mac session 473 repeated the flow for a task
delivered from the server (request `4019c48a`). The read still returned no
receipt: that task is named `cloud:4019c48a…`, while the run's admitted input
carries the bare request id, and the three copies of the task check compared
the two directly. One shared rule now decides whether an input is a task's own
input, joining a peer-delivered task through its delivery record.

## Acceptance scenario

- **Seed:** an asking run with an open task, a settled peer ChatGPT request and
  its final in the peer event ledger, its obligation awaiting return.
- **Action:** the asking run reads the request, then confirms handling with the
  receipt; another session and changed answer content are tried first. A second
  asking run whose own task was delivered from a peer does the same.
- **Expected:** the read returns a receipt; the other session and changed
  content are refused; confirmation resolves the obligation without marking the
  return as received; the original task then completes.
- **Check:** `bun scripts/chatgpt-tool-read-acceptance.ts` from `bot/`.
