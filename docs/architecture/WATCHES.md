# Durable watches

**Status: built 2026-10-07**, step 9 of
[agent work and updates without waiting](../plans/2026-10-07-agent-work-and-updates-without-waiting.md)
(§4.4, §7).

## What it is for

An agent says "wake this conversation once, when this file or directory changes, when this command
finishes, or at a deadline" and then ends its turn. No model stays awake while it waits. It is not a
scheduler: "check every N minutes" stays a repeating saved schedule.

```
router-actions.sh sessions watch file <absolute-path> --until <ISO time | 90s | 30m | 2h | 1d> [--renew] [--required-commit <full-sha>] <source-flags> --action-id A
router-actions.sh sessions watch command --cwd <dir> --until <...> <source-flags> --action-id A -- <argv...>
router-actions.sh sessions watch list <source-flags>
router-actions.sh sessions watch cancel <watch-id> <source-flags> --action-id A
```

`--until` is at most 30 days away. Registration is idempotent by (source input, action id); the same
id with a different condition is refused.

For a request awaiting a particular Concierge repair, use the server's
`/var/lib/slack-concierge-deployment/current` link with `--renew --required-commit <full-sha>`.
The owner reads the linked release manifest and Git ancestry, then requires a successful deployment
receipt for that installed commit. A release without the target commit advances the watch baseline
without waking an agent. The duration renews the storage lease silently while the target is absent;
it is not a recurring agent check. An unconfirmed activation keeps its previous baseline and is
checked again. A Git ancestry error also keeps the previous baseline and is retried; only Git's
definite non-ancestor result can advance it. Registration also checks the installed revision, so a target already live can fire
immediately; the caller checks the installed revision again after registering to cover the race with
its partial reply. The exact target commit is part of the watch condition and idempotency identity.
This scoped condition is available only on the server's Concierge link, and the owner checks it
itself whichever runner the registering agent uses (every server agent runs on the AX41 runner); other file watches retain
their normal change and deadline behavior. A request-bound scoped watch ends quietly when every
request naming its series has closed. A scoped watch fires once: when the target is installed the
series ends instead of renewing, because the next check would find the same installed release and
wake the agent again. A target commit the deployment's full clone does not have (an unmerged or
unfetched draft) counts as absent, not as an error. Name the commit that main will contain: this
repository merges pull requests with merge commits, which keep the branch commits; a squash or
rebase merge gives the repair a new commit, and a watch on the old one never fires.

**Which machine.** A watch is on the machine of the agent that registered it. An agent on a runner
(its helper carries `CONCIERGE_RUNNER_NAME`) sends that name; the watch row records it (`runner`),
and every read of the path, the command's start, its state, output, signal, release and pruning go
to that runner over its call channel ([Runners](RUNNERS.md#runner-machine-calls)); the command runs
in an execution host under the runner's state folder, with the runner's ordinary variables and the
owner's state hidden. The owner keeps every decision, record and delivery. A runner that cannot be
reached is not knowing for that poll, exactly like a host that does not answer: a file watch records
the silence as a gap, a command watch expires at its deadline if its state still cannot be read.
Registration on an unreachable runner fails, and the agent tries again. A watch without a runner
(the Mac, agents on the owner's own machine) is local, as before. Processor seconds are reported only
for local commands.

- **Which runner is trusted.** A call with a runner's own token names that runner, which wins over
  the helper's value; a run token or the local socket carries no machine, so the helper's
  `CONCIERGE_RUNNER_NAME` stands. An agent naming another runner can watch there: agents are never
  handcuffed beyond data and privacy [decision: agents-are-never-handcuffed], and the runner still
  answers only for its own watch executions.
- **One unreachable runner costs one check.** Each poll first delivers wakes already settled, then
  asks every runner with open watches one three-second `ping`, together; an unreachable runner's
  watches are skipped for that poll (their silence becomes a gap, a deadline still settles), so local
  watches never wait on it.
- **A slow start is never mistaken for none.** A launch call waits 45 s, longer than the runner's own
  30 s supervisor wait; the runner answers "unknown" for a start still in flight; and a runner watch
  whose start went unanswered and left no trace starts afresh before its deadline instead of failing.
  A command whose output cannot be read this poll fires on the next one, with its output. Known
  narrow window: if the runner process restarts mid-start, or its supervisor creates the unit after
  its own 30 s limit, the restarted watch can run the command twice, and the abandoned record is not
  pruned. A runner that stops answering mid-poll is skipped for the rest of that poll.
- A renewing series keeps its runner. Watched commands on a runner cannot see the owner's state
  folder or ledger (`CONCIERGE_RUNNER_HIDE_PATHS`), like the runner's turns; a command that read them
  belongs on the owner's machine.

`--renew` is for a standing file condition. It requires a duration. When the file changes or the
deadline expires, Concierge records the terminal observation and the next watch in one ledger
transaction, before delivering the wake. The next watch starts from the observed file version and
has a fresh deadline. A series that requests waited on (a partial reply's `--waiting-on-watch`
names one of its watches) lives only while one of those requests is open: when it next fires or
expires after the last of them closed, it ends as cancelled, does not renew and wakes no one, so a
finished request's release watch stops waking its worker at every release (2026-11-04). A series
no request ever named is a standing condition and keeps renewing. A cancelled watch never renews; cancelling an earlier watch in the series
cancels its current successor. One active renewing watch per session and file is enforced by the
ledger. A Claude session and the Codex sessions that continue its work after Claude usage ran out
keep one renewing series per file between them: a renewing registration from any of them takes the
existing series over (the receipt names it in `takenOverFrom`), so wakes reach the session that
last asked, which owns the watch for cancel, listing and request waits, and one change never wakes
two of them. Thus an interrupted agent turn cannot leave a standing condition unwatched, and no model
runs between observations. The deadline still wakes the model for a missed-change check; choose
the longest acceptable fallback interval because every expiry spends one turn. The thread reader
uses six hours. This option does not claim that a change made and undone during an observation gap
was seen.

## Parts

| Part | Where | Owns |
| --- | --- | --- |
| `bot/src/watches.ts` | inside Concierge, both runtime compositions (`startMachineWatchWorker`) | the `watches` table, the poll, settlement, delivery |
| Watch observation thread | inside the same Concierge process, using `watch-observations.db` beside the ledger | the unchanged-poll cursor and recorded gap, without acquiring the ledger's writer lock or waiting on the interactive owner's event loop |
| `sessions watch` route (`SessionCommunicationCoordinator.watch`) | the owner socket only | validating the registering run exactly as other `sessions` commands do; never forwarded to a peer, never on a public route |
| Execution host (command kind) | `concierge-exec-<id>` on Linux, a launchd job on the Mac | running the command and journaling its exit (`x` frame) |

## Writing a condition that can actually pass

The watch reports what its command says; it cannot tell a condition that is false from one that
could never be true. So the condition is the agent's responsibility, and four mistakes are easy.

**A watched command outlives the run that registered it, so its check cannot depend on that run's
identity.** `sessions` calls validate the registering run, and a watch commonly runs for hours after
that run has ended. On 2026-11-25 the same banked-release watch carried its registering run's
`--source-input`/`--source-run` pair into a `sessions saved list` call; once that run ended the call
was refused, the loop read every refusal as "not true yet", and the watch sat for its full three
hours and expired — while the condition it was waiting for had in fact come true. Check something
the host can read on its own (a file, an installed bundle, a process, an HTTP endpoint that needs no
run identity). If the answer genuinely only exists behind a `sessions` read, have the watch wake the
session on a cheap proxy and let the woken turn do the authenticated read. And whatever the check
is, treat "could not read" and "read, still false" as different: the loop above should keep waiting
on the second and say something about the first.

**A command watch wakes on the command's *exit*, not on its success.** It reports the exit code and
the output; it is "wake me when this finishes", not "wake me when this passes". So a command that
checks once and exits fires on its first run, whatever it found. On 2026-11-25 a watch meant to
confirm the banked-release fix after the next release fired 88 seconds after registration with exit
code 1 — the condition was false and the session was woken to be told so. **The command must not
exit until the condition holds:** poll inside it (`while true; do <check> && exit 0; sleep 60;
done`) and let the watch's own deadline stop it. The run costs nothing to hold open — a watched
command runs in its own execution host at the machine's lowest priority and never makes an update
wait.

**A condition asserting something is *gone* needs a string only that thing could produce.** On
2026-10-08 a watch waited for a release that had removed an agent-callable command, with the
success test "the words `reset-credit` are absent from the installed bundle". Those words also
name the module `codex-reset-credit.ts`, which the same change deliberately kept — so the test
could not pass even after a perfect install. It ran its full three hours and reported
`not-installed-yet`, which would have been read as a stuck deployment that was not stuck.

**Pair it with a positive marker.** Something only the *new* code can emit settles it where an
absence cannot: here `weekly-allowance-not-spent`, a reason string the replacement rule
introduced. The install was in fact live, and the positive marker is what proved it.

And when the question is whether a route or command is gone, **call it** — the running service
refusing it is the fact; a string in a bundle is a proxy for it.

## Lifecycle

`accepted → observing → fired | expired | failed | cancelled`; delivery `pending → accepted`.

- The baseline is saved in the registration row before the registration is acknowledged.
- A deadline and a change that race settle as one terminal event in one transaction; the event and
  its words are written before delivery.
- A fired watch returns one service input with the stable id `watch:<watch-id>:<event>` to its
  registering session so the agent can act on the condition. An expired, failed or cancelled watch
  registered from a placed Inbox thread posts one service line in that thread under the same stable
  identity, without a router turn. Other terminal watches still return to their registering session.
  A refused delivery is retried under the `watch-delivery` policy and restarts its budget at the next Concierge start.

## Versions

- File: content hash up to 4 MiB; above that, modification time and size (the registration says
  which; that mode cannot see a rewrite that keeps both). Directory: names, sizes and modification
  times of the direct entries (a small directory names what was added, removed or modified).
  A missing path is a version: deletion is a change, and a path that appears counts too.
- Command: the worker starts the explicit argv in `--cwd` as an execution host (standard input
  closed, environment limited to ordinary user variables). The exit is read from the host's journal,
  so it survives a Concierge restart. A command still running at the deadline is stopped (SIGTERM,
  then SIGKILL after 10 s) and the watch expires. A command watch never makes an update wait: the
  host is not a turn. Release cleanup keeps the host programs and protocols live watches use.
- A command runs at the machine's lowest processor priority (server: nice 19 and `CPUWeight=1`
  against an agent unit's 100; Mac: launchd `ProcessType=Background`), because it only waits and
  should take almost no time from agents or Concierge. Not `CPUWeight=idle`, which would starve the
  host in the same unit while the server is saturated, so its status answers would time out. On
  the server, `sessions watch list` shows a running command's processor seconds and the terminal
  message says how much processor time the command and its host used since registration, read
  from its unit's cgroup. On 2026-11-03 a sign-in watch re-read 17 hours of journal every minute, used
  about two hours of processor at normal priority while the server was saturated, and only a host
  alert found it.

## Gaps (a deliberate simplification)

The design describes a separately supervised worker. This is one polling worker inside Concierge
(every 5 s), crash-only: registrations are durable, and a restart is a recorded gap. After any
silence over 15 s (a Concierge restart, a sleeping Mac) the next poll rechecks every condition
against its baseline and records the pause as a gap; the terminal message lists the gaps and says
that a change made and undone inside one cannot be known. Nothing pretends to have watched throughout.
A started command watch says something different. Its command runs in its own execution host,
which a Concierge restart does not stop, and its exit and output are read from the host afterwards.
So for a command the gaps are listed as times Concierge was not polling. The message says nothing
the command reported was lost, and that any calls the command made to Concierge during a gap
would have failed. The old file-watch wording sent the canvas reviewers (2026-11-05, 22 gaps
from releases) looking for a lost observation that could not have happened.

The poller runs on the owner's event loop, so anything that freezes the owner freezes every
watch with it. On 2026-11-05 from 13:33 to 21:21 UTC the owner froze shortly after each restart
(Codex recovery and a self-referencing input ancestry walk, fixed by then), and the release watch
series recorded gaps running from one restart to the next, 30 to 64 minutes long. Deadlines that
passed during a freeze were settled on the first poll after the restart, while the runner was still
reconnecting, so they read "runner could not be reached". A poll that itself takes longer than
the 15 s gap threshold logs `watch_poll_slow` with its duration, open watch count, runner ping
time and the slowest watch (id, kind, runner, milliseconds), so a gap without a restart or an
owner freeze names what the poll waited on.

Every unchanged poll advances a persistent cursor so a restart can identify the last observation.
The dedicated thread writes this cursor and its gaps to a separate SQLite database beside the
ledger. It never opens the main ledger or takes its writer lock. The owner reads only open watches'
cursors from the separate store once at startup and keeps confirmed cursors in memory while serving;
the thread removes cursor rows older than 31 days at startup, past the maximum watch lifetime.
An interrupted first creation with no cursor table is treated as an empty store and initialized
by the thread. A damaged sidecar cannot hold the accepting owner in a startup crash loop: it logs
the failed read and uses the ledger's earlier cursor, widening possible gaps while preserving the
damaged file for diagnosis. Terminal settlement
copies the confirmed cursor and gaps into the main ledger transaction with the terminal event,
renewal and delivery intent. A failed cursor write leaves the prior cursor in place, so the next
successful poll reports possible missing coverage rather than claiming unrecorded observation.
The thread has no SQLite lock-wait budget in production and reports slow writes. A power loss may
widen the gap if a recent cursor had not reached disk. Restoring a ledger backup without the
separate cursor store likewise widens coverage gaps, never invents observation. The sidecar is
derived watch evidence; registrations and terminal outcomes are authoritative in the ledger.

The authenticated exact peer request status can include watch evidence for an open delivery
with a named progress reply. The recipient checks the reply's author against the exact
accepted handoffs, then checks the watch series under the current recipient. The recipient
can confirm an acknowledged delivery while it is handling or queuing its own watch events. The response
carries only observation timing and the relevant deadlines. The sender measures age and
lease lifetime on the recipient's clock, then deducts its full elapsed time since starting
the read. Different clock settings cannot give an observation or lease extra time. When
a delivery names several watches, the Mac reports the confirmed observation and deadline
from the same watch with the most time left under both limits. It separately reports the
longest interrupted renewal. Confirmation and an interrupted
renewal can coexist. The parent stays quiet on confirmed coverage and gets one private
recovery wake per hold episode when renewal continues across a gap. A gap without renewal
leaves the ordinary reminders in effect. See [session ownership](SESSION-OWNER.md#requests-and-returns)
and the [peer-watch incident](../incidents/2026-12-29-peer-watch-wait.md).

On 2026-10-31 at 08:16:55 UTC, an unchanged file watch's one-row update occupied the owner loop
for 1,975 ms with 143 ms of process CPU over the lag interval. Similar calls occupied 1,041 and
1,144 ms at 08:22 and 08:24. Two independent history reads ended 118 ms after the first lag;
their measured read-worker SQLite calls were under 0.1 ms. These records confirm the loop was
blocked by a synchronous watch update. They do not show what the update waited on: no lock-holder
or kernel stack was retained for those seconds, and minute-level host I/O cannot distinguish an
SQLite writer from a filesystem wait. At 08:24:47 a 2,608 ms checkpoint ended four milliseconds
after the watch stall; that overlap is evidence of shared disk pressure, not proof of the exact
wait site. The broader history-read p95 has its own investigation.

Checked on a scratch ledger: file change, command exit code with output, expiry, cancel, a simulated
10-minute pause, racing deadline and change, directory entries, deletion, a held session then
delivery, repeated registration. Script: `agent-scripts/watch-step9/check-watches.ts`.

## A role's file

A file path armed by a standing role's bound session (the same live file watches `sessions agents`
lists as that role's armed watches) has exactly one live watch series, held by that session
([decision: agents-are-never-handcuffed] keeps everything else open):

- The bound session registering or renewing a file watch on the path cancels every other session's
  live watch on it; the log records `watch_cancelled_for_role_file` naming both sessions and the role,
  and the cancelled session receives the ordinary cancelled event.
- Any other session registering a file watch on that path is refused: "This file is <role>'s work,
  watched by concierge:N; ask that session instead." A session in the holder's provider-recovery
  lineage still takes the series over as before.
- `sessions agents bind` moves the former holder's live file watches to the new holder
  (`watch_moved_with_role`), keeping one series per file.
- Only renewing watches count: a role's wake is its renewing watch. One-shot watches on any path stay allowed, and a role session's one-shot watch cancels no one. Cancelling and refusal apply to renewing registrations only.
- The deployment `current` link is never role-owned; many sessions watch it (`--required-commit`).
- `sessions watch cancel` accepts any session's watch and logs `watch_cancelled_by_other_session`
  with the cancelling and owning sessions. `watch list` stays owner-only.

Checked by `bot/scripts/role-file-watch-fixture.ts`. Incident:
[2026-12-02](../incidents/2026-12-02-two-sessions-watched-one-role-file.md).

### Reader sorting on the server

Reader publishes its durable backlog count to `reader-sorting-due.json`. The Concierge watch worker
keeps one renewing watch for the bound Reader intake sorting role, even when no session registered
it. A provider continuation can inherit a conversation without taking the watch away from the role.
The legacy renewing registration and cancellation commands return the effective live watch. Manual
cancellation cannot stop queue observation. Pause retains the normal owner hold.

Rebinding preserves a wake already carried forward by the provider handoff. Unadmitted delivery
follows the role. If the former session still holds a provably unstarted wake, Concierge withdraws
it atomically with the replacement wake. A wake that reached a provider or is uncertain retains
its custody until the owner can reconcile its execution.

A positive backlog on first observation or publication change wakes the sorter through normal
durable watch admission. A backlog still present an hour after a wake becomes eligible again once
the previous wake has settled, which follows the Inbox escalation window. An empty queue updates
the baseline without creating a turn, including at the existing six-hour lease boundary. During a
restart, the watch and accepted wake stay in the ledger. If admission errors exhaust the short retry budget,
Concierge retries the same pending wake hourly, while the queue still reports work. An empty
publication retires a provably unadmitted delivery and preserves its recorded firing. Unreadable
publications keep the watch
armed and record the observation error. Reader remains authoritative for which items are actually
due, so the sorter still reads the queue before filing.

## Exact-pair recovery custody

Ordinary list remains limited to the registering session; cancel is open to any session (see "A role's file"). A predecessor's
one-shot file watch can remain after a provider recovery continuation registers a
renewing watch. The separate owner commands inspect and reconcile only that exact pair:

```text
sessions watch inspect-pair --old <predecessor-watch> --new <existing-renewing-watch> --source-input <input> --source-run <run>
sessions watch reconcile-pair --old <predecessor-watch> --new <existing-renewing-watch> --inspection <returned-inspection> --source-input <input> --source-run <run> --action-id <stable-id>
```

The admitted source must belong to the successor or follow its retained all-work
delegation chain (including delegation through Inbox). Every request edge binds the
source input, source turn/run and target input/session. Recovery-input edges bind both
input/turn/session triples and the retained provider recovery relationship. Missing,
informational, cyclic or unrelated chains refuse; message text and common human-root
identity confer no custody. The old watch's session must be a verified recovery ancestor
of the new watch's session. Their original human inputs need not match.

Inspection is a metadata-only read: exact source identity, condition, machine, leases,
series and delivery identities, verified custody links, old/new retained series history,
and all currently active exact-condition/machine matches across the recovery family.
Accepted firing input metadata includes its admission/turn state, turn/steering identities
and payload/receipt digests so readback can compare custody without disclosing dialogue;
dialogue, credential bytes, observations and baseline contents are excluded. No path is
opened and no runner call is made. The returned inspection digest binds the source, pair,
history, active membership, baseline and deadline. Changed evidence requires inspection again.

Reconciliation acquires SQLite's writer before checking evidence. The selected new watch
must still be active and renewing, with the exact same serialized condition and runner as
the old file watch. It quietly marks only the active old row or active successor of its
series cancelled. Additional active matches refuse, rather than reporting one watch while
leaving another. The transaction records the complete before/after metadata and operation
receipt together. A retry of the same source, stable action and inspection returns that
receipt verbatim after response loss; a changed payload conflicts. Fresh inspection gives
current readback rather than reinterpreting a historical receipt as current state.

Quiet retirement bypasses normal cancellation delivery: it creates no service input,
notification, series successor, rearm or request cancellation. Already-terminal rows and
pending/accepted firing inputs remain untouched. The new watch's baseline, deadline and
ownership remain untouched. Older readers see the existing cancelled terminal vocabulary
with null delivery; the separate retained receipt explains the quiet transition.

### State card and verification

- Entity/writer: the owner orders watch lifecycle and reconciliation in the existing SQLite
  ledger. The observation worker owns only its cursor sidecar.
- Identity: `(source input, action ID)` retains a payload hash and receipt, including the
  original run and exact inspection. It is not a watch registration identity.
- Acceptance: a returned reconciliation receipt proves one committed local transaction;
  inspection proves readback. Neither claims installed or physical-device acceptance.
- Retained state: old terminal events, original delivery input and new watch remain separate;
  no provisional mutation or delivery is published before the transaction commits.
- Lifetime: the request executes synchronously in the owner. Restart reads the receipt from
  the ledger; no agent, timer or separate worker owns unfinished reconciliation.
- Compatibility: the additive receipt table and existing cancelled state require no new
  reader vocabulary. Rollback leaves receipts retained but older code cannot perform this operation.
- Failure trace: inspect → retirement and receipt commit → response lost → same action retried
  after restart → original receipt returned. Receipt insertion failure rolls retirement back.
- Falsifier: the isolated native build fixture rejects unrelated/informational custody,
  altered pairs and conflicting retries; preserves terminal pending/accepted delivery and
  queued input bytes; proves quiet one-shot/series retirement, recovered receipts and rollback.
  Run `bun run scripts/watch-custody-fixture.ts` from `bot/`. It uses disposable SQLite only;
  the historical test-suite prohibition remains intact. Installed acceptance belongs to the
  designing session and must use these supported commands, never raw production ledger reads.
