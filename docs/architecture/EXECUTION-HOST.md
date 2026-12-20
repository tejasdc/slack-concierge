# Execution host

**Status: built on Linux (server) for Claude runs, shared Codex turns and updates, and on the Mac
(launchd) for Claude runs and updates, 2026-10-07** — the delivery of
[agent work and updates without waiting](../plans/2026-10-07-agent-work-and-updates-without-waiting.md)
§9 steps 4, 5, 7 (Linux) and 6.

## What it is for

A Claude agent used to be a child process of the Concierge service, so restarting the service killed
it. Each new Claude run now starts inside its own small supervised program, the **execution host**,
which holds the agent's pipes and records everything it says. The Concierge service (the
**coordinator**) can then stop and start without touching the agent, and the next coordinator takes
the run back under the same turn, run and input identities.

| Part | Where | Owns |
| --- | --- | --- |
| Host program `bot/scripts/execution-host.ts` (release bundle `control/bot/scripts/execution-host.js`) | one transient systemd service per execution, `concierge-exec-<id>.service`, outside `concierge-bot.service` | the provider process, its stdin/stdout/stderr, the journal, exit evidence |
| Coordinator side `bot/src/execution-host-client.ts` | inside Concierge | starting a host, the connection protocol, `HostedClaudeCodeTransport` |
| Ledger table `executions` (`bot/src/state.ts`, custody in `bot/src/executions.ts`) | Concierge's SQLite | which host holds which run, custody state, what adoption needs |
| Adoption at startup (`claimAdoptableExecutions`) | both runtime compositions, before steering and turn recovery | taking a run back |

Startup takes custody of live executions before the request API opens. Releasing a host whose
turn has already settled is separate cleanup after the request API opens, on both runtime
compositions. A runner that cannot answer that release may retain its settled execution record
until a later startup; its timeout cannot hold the request entrance or cause another provider run.
The provider usage watch also starts after the request entrance, so its first reading and
notice pass cannot run inside a prolonged recovery.

The host holds no policy. Inactivity limits, background-job waits, steering, Stop semantics, what a
frame means and every settlement stay in the coordinator, which a restart replaces. A running host is
never patched.
The ledger schema for executions is initialized with the turn queue's schema, because the queue
checks for a parked host even in code paths that do not import the execution-host runtime.

## Lifetimes

- `systemd-run --unit=concierge-exec-<id> --service-type=exec --collect -p Restart=no -p KillMode=control-group`
  starts `bun run <release>/control/bot/scripts/execution-host.js <state>/exec/<id>` in the system
  manager. The unit name is the one-start lock; a journal already present also refuses a second start.
- `KillMode=control-group`: if the host dies, systemd stops the unit and the provider and every tool
  it started go with it (checked: killing only the host left no `claude` or tool shell behind).
  Nothing restarts a host and nothing relaunches a provider that already ran.
- `concierge-bot.service` keeps `KillMode=mixed`; nothing that must survive lives in its cgroup.
- The host stays after the provider exits until a coordinator acknowledges the exit (`release`),
  or seven days pass.

## Files

`$CONCIERGE_STATE_DIR/exec/<16-hex id>/` (0700): `manifest.json` (executable, args, cwd, opening input;
the environment is removed from disk once the provider has started), `journal` (append-only JSON
lines `{s, t, k, d}`), `host.sock` (0600). Folders of runs that ended over 30 days ago are removed at
startup; their ledger rows stay.

Journal kinds: `h` host facts (protocol, pids), `i` a write to the provider (`{id, line, meta}`,
recorded before it is written), `o` one stdout line, `e` a stderr chunk, `c` a control fact (`written`
when the pipe accepted an `i`, `write-failed`, close, signal, release, host exit), `x` the provider's
exit `{code, signal, at}`. A frame is published only once it is fully on disk; a failed write resumes
where it stopped, so a torn tail never swallows the next frame. While the disk refuses, the host stops
reading the provider and keeps answering `status`, `signal` and `close`; a `submit` is refused with
`written:false` (provably unsent) rather than written without a record.

## Protocol (version 1)

Line-delimited JSON over the private socket, same user, path derived by the owner, never sent in a
message.

| Message | Rule |
| --- | --- |
| `status` | host pid, provider pid, last sequence, exit, journal error |
| `attach {protocol, from}` | refused unless the protocol matches; fences the earlier connection; fixes a persisted sequence boundary, streams its journal prefix with socket backpressure, then releases later live frames in order. A compatible extra `streamingReplay` fact and preceding `write_outcome` facts let a new coordinator reduce replay without holding all output frames. Older coordinators ignore those extra facts and retain their version-1 replay behavior. |
| `submit {id, line, meta}` | only from the attached connection; records `i` before writing; the same `id` returns the first receipt and never writes again; `written: true` proves the pipe accepted it, never that the model read it |
| `close {id}` | ends stdin; the provider exits by itself |
| `signal {id, signal}` | SIGINT/SIGTERM/SIGKILL to the provider's process group |
| `release {id}` | refused while the provider runs or the record is not fully on disk; afterwards the host exits. Sent by the turn's owner only after the turn's outcome is durably settled (`releaseExecutions`), never on seeing the exit, so a crash in between leaves the record for the next coordinator |

A full disk stops reading the provider (backpressure) and is reported in `status`, never a dropped frame.
The provider's stdout/stderr pipes pause during a replay of the fixed durable prefix. A coordinator
from before this extension still receives the same original frame sequence. Record-only recovery
scans the journal in bounded chunks twice: once for write outcomes, once to rebuild the run in
original order. The complete journal remains the custody record; no byte cursor or snapshot is
treated as proof of a provider side effect.

## Coordinator states

`executions.state`: `intended` (recorded before `systemd-run`) → `live` (unit started) → `exited`
(the `x` frame was consumed) → `released`; `lost` when startup finds no answering host. Adoption
changes `turns.owner_instance_id` and `executions.coordinator_instance_id` in one transaction and
counts `adoptions`; it never increments the dispatch attempt or clears an acknowledgement.

## Starting a new Claude run

A new Claude run checks that its command exists before recording provider admission. If the
command is temporarily absent during an install, no provider process was started: the turn
returns to its queue under its own bounded local-command retry budget, without spending the
Claude account's request retry budget. The path found at that boundary is passed into the
execution host, so the coordinator does not perform a second command lookup after recording
admission. If the command disappears before the host can spawn it, the host's recorded spawn
error and absent provider process make the same retry safe. A turn already admitted to a
provider remains subject to host custody and is never replayed without that proof.

## Taking a run back (adoption)

At startup, before steering recovery and turn recovery run, each open execution of a still-running
turn whose coordinator is dead is decided by evidence (`claimAdoptableExecutions`):

The decision (`hostCustody`) is the same one a live run makes when its connection breaks or its
first attach fails after a launch: the supervisor's view is three-valued (`systemctl show`: alive,
positively gone, or unknown when the query fails), unknown keeps custody, and the unit name is derived
from the execution id, so a launch that crashed before recording it is still checked. A run whose
connection is lost stays pending (held) and keeps deciding, 1 s then every 30 s; it never unwinds
through provider-failure settlement while its host may still act.

| Host | Decision |
| --- | --- |
| answers its exact execution id | taken back live (`adopt`) |
| gone (its unit no longer runs) with a recorded exit | settled from its record alone (`adopt-record`): the outcome is the provider's own, never an interruption |
| still running but not answering, or speaking a protocol this coordinator cannot adopt | **held**: the turn becomes this coordinator's (so recovery never reads it as dead while the agent may act), the execution is marked `held: …`, and an unresponsive host is retried every 30 s until it answers, leaves a record, or is gone; only that session waits |
| gone with no recorded exit | `lost`: ordinary recovery, interrupted and unconfirmed, never replayed |

Taking back:

1. The turn is claimed for the new coordinator in one transaction (same dispatch attempt).
2. Follow-ups queued but never handed to the provider fail back to their queue. One that was being
   sent is decided by the host's receipts: no recorded attempt or a recorded failure means unsent; a
   recorded completed write is decided by Claude's pickup during or after the replay; an attempt with
   no outcome, or a record that cannot be read, stays uncertain (never resent).
3. The run re-enters the same native execution path (`SessionExecutionHost.run(claim, adoption)`),
   with the exact prompt, folders, model, account and session id stored at launch in
   `executions.processor_json`. Taking a run back never looks up the provider's program again:
   only a launch resolves the Claude or Google CLI. On 2026-11-04 Claude Code was reinstalled
   while Concierge restarted, the lookup found no `claude`, and 25 running agents were parked
   while they kept working unattended.
   Startup also takes back a parked native turn with an answering host or a recorded provider
   exit, provided no later turn was admitted to the provider in that session. A queued later turn
   waits behind the parked host. Concierge restores the same run and dispatch attempt atomically.
   The earlier uncertain terminal event remains in history; the recovered run and outcome have
   separate event identities. Each further restart uses the host's durable adoption count for
   its run events. A later provider admission blocks recovery so two processes cannot be adopted
   into the same conversation.
   Like its account, an adopted run's prompt-cache identity (system-instruction hash and effort)
   is the one recorded at launch; the new release's rebuilt instructions never reached that
   process, so adoption records none (on 2026-11-05 re-recording it logged an identity conflict
   for every adopted turn).
   While Concierge stays online, it rechecks parked host custody each minute without touching
   already running executions. The same sweep takes back a Codex turn followed through the shared
   daemon that parked as uncertain within the last day, though its record was released when it
   parked: two per minute, oldest first, at most three times each. It is followed from its exact
   thread history, and a turn that history never shows is retried as never sent
   ([failure record](../incidents/2026-11-12-codex-connection-loss-parked-unsent-turns.md)). A superseded parked host is signalled to stop; after its provider
   exits, the older turn is marked interrupted and the later turn stays in place.
   Once all three follows are spent, the same owner sweep may observe a released, acknowledged,
   single-attempt native Codex work request whose outcome is still parked. The owner reads the
   exact bound thread and complete paginated turn and item history without resuming the thread.
   Only an interrupted latest turn with the exact input client identity as its sole item, an empty
   native queue and an idle or unloaded thread qualifies. It refuses missing or repeated cursors,
   any other item, conflicting receipt, retained action, artifact or steering evidence, a Stop,
   another live execution, a later admission or a changed binding. The owner revalidates the same
   receipt and guards inside an immediate transaction and records the terminal evidence alongside
   the interrupted turn. The original acknowledgement, attempt and released execution remain in
   custody. The interrupted status leaves ordinary peer or local work requests open for explicit
   disposition. A Mac-local outside-agent renewal is a distinct owner obligation: its exact accepted
   external request must name the pinned browser worker and match an already delivered owner renewal
   notice and its action. The same transaction records its `interrupted_before_effect` disposition
   with the owner as actor and the proof event as evidence. No worker reply or browser failure is
   synthesized. Its open-request hold ends, while actual browser failures, existing notice episode
   timing and account cooldowns continue to govern the next ordinary renewal. The sweep neither
   resumes a provider thread nor authorizes another dispatch;
   failed observation leaves the original park. See the [failure record](../incidents/2026-12-19-exhausted-mac-renewal-terminal-custody.md).
   A recovered closing answer advances attention again even if the parking notice was already
   read; the answer is a new arrival in his thread.
   If an older turn was superseded, its Inbox request remains open. The Inbox recovery path
   carries that unfinished request back to the router for continuation after
   the stopped attempt; an interrupted turn is not treated as a checked answer.
4. The transport attaches; the host returns its sequence at that moment (`until`) in the same
   synchronous step that starts the replay. Frames that arrive before the boundary is known wait
   unsorted; the history (up to `until`) is collected whole, so each recorded write is replayed with
   its recorded outcome (a write the host recorded as failed rebuilds nothing), and it is handed over
   only after this run's writer exists. Frames up to `until` are the predecessor's history: stdout lines carry their
   original receipt time (the adapter's clock, so a background job keeps its age) and the
   predecessor's writes are rebuilt (pending follow-ups, a Stop already sent, a compaction or a
   model switch with its request id). **During the replay the adapter only rebuilds state: it writes
   nothing, closes nothing (a close any rebuilt decision implies is owed), arms no policy deadline
   (compaction, model switch, a background job's missing-report grace) and registers no steering.**
   At the end of the history (`onReplayEnd`) it acts once on what is still owed: completing a Stop
   whose interrupt is in the record (close and signal grace, the interrupt not resent), an owed close,
   the deadlines still pending (from now), a continuation owed after a compaction or a model switch
   that the record does not show written (sent with a stable command id), the steering
   registration, and one close-after-result evaluation of the final state. Replayed output is not
   re-parsed per line for narration. The inactivity limit starts after the replay, and a host whose
   disk is full (`journalError`) is waited on, not taken for a silent provider.
5. Stop is his and works at once, replay or not: it closes the input even when a full disk refused
   the interrupt. A Stop requested while no coordinator held the run is sent to the process.

Tool-approval prompts: Claude's print mode asks its host to answer them (`--permission-prompts`
defaults to `host`), and Concierge has never answered them; that gap predates hosts and is unchanged.
A pending `control_request` stays in the journal and is replayed exactly as Claude sent it, by its
own request id, so a later policy that answers them needs no reinitialize handshake to see it. The
design's `reinitialize` (§3.1 step 4) was for recovering missed frames from a cursor; a replay of the
whole record misses none, and Concierge registers no SDK hook callbacks for it to re-register (hooks
are command hooks in `--settings`, held by the unchanged process).

## Codex runs (design step 5)

- **Outside requests are the exception** (`sessions ask --outside`, `bot/src/outside-codex.ts`):
  their session's turns run the Codex command line (`/bin/sh` handing a private prompt file to
  `codex exec --json`, or `codex exec resume <thread>` for a later turn) in an ordinary execution
  host, recorded as provider `codex` on the host supervisor. The coordinator only reads the record:
  it never writes to the process, sets no inactivity limit, and Pause all skips these sessions;
  Stop signals the process. Adoption, release and the update rule are the host's own, and a host
  supervisor proven by any provider trusts every provider that carries on through an update, so an
  agent shipping Concierge from outside never holds its own update. The CLI shares `~/.codex/auth.json`
  with the App Server; Codex 0.162 reloads that file before renewing and skips the renewal when
  another process already renewed, so the two never spend each other's login.
  An outside turn launched on a runner keeps that runner as its host location during adoption.
  Its finished journal and exit receipt are read through the runner even if the coordinator
  restarts; a local host socket is not a substitute for that retained custody.
  Project trust is explicit when the host CLI supports it; the
  [command-line trust contract](../runbooks/CODEX-APP-SERVER.md#project-trust-for-command-line-work)
  preserves older CLI compatibility and intentionally isolated answer/probe paths.
- **Every other new Codex turn** uses the shared Codex App Server daemon, which already outlives Concierge.
  Each such run is recorded as an execution with supervisor `codex-daemon` (no host, live at once).
  After a restart the next coordinator follows the turn by its exact thread (the session's bound
  provider id) and recorded provider turn id (`adoptTurn` in `runCodexTurnShared`): it resumes the
  thread, reads its history, settles a finished turn from it or keeps following notifications, and
  never calls `turn/start`. A turn the thread's history never shows is reported unconfirmed after a
  bounded search. Follow-ups that were being sent are decided by the history (`clientId`).
- Earlier private Codex execution rows remain readable. If one is still open after an update,
  its existing host is adopted and settled through its recorded transport; no new private
  Codex process is launched. The account homes remain for usage readings and Accounts switching.
- Concierge's Codex turns use `approvalPolicy: "never"`, so there are no approvals to reissue.
- Not yet exercised on a live Codex turn: the server's Codex is signed out (2026-10-07).

## ChatGPT runs

- A ChatGPT turn never ran in a process here. Thinkering's ChatGPT capability (in the Thinkering
  service, typing into remote-box's always-running Chrome) sends the message under the run id the
  owner admitted, and keeps ChatGPT's answer under that id; Concierge only watches with `observe`.
- Each send is recorded before it is made as an execution with supervisor `capability-host` (no
  host, live at once). A Concierge restart leaves it running. The next coordinator takes it back at
  startup like any execution and follows it (`follow` in `session-capability-client.ts`): it asks for
  that run with `reconcile`, then observes from the first event, so messages already recorded are
  matched by their event ids and nothing is typed again, except in one case: when Thinkering has no
  run under that id, the restart came between recording the send and Thinkering accepting it, so the
  send was never made and is made once (Thinkering keeps one run per id and re-checks the admitted
  prompt digest and files before typing). A run still unfinished at takeover is
  recorded as `adopted_live`. The follow waits until this owner's request API is listening
  (`markOwnerServing`), because Thinkering verifies every call against this owner's receipt; the
  first live takeover (7:26 PM, 2026-10-09) followed before the API was up and ended the run as an
  error while ChatGPT was still answering.
- This kind (`chatgpt/capability-host`) counts as surviving a restart by construction
  (`CHATGPT_RUN_KIND`), without the observed proof below: the custody was never in this process,
  and waiting for an observed takeover could never end, because every update waited for these runs
  so none was ever taken over. Two ChatGPT Pro reviews held an update on 2026-10-09 while twelve
  Claude and Codex runs carried on. A ChatGPT run sent before this change has no record and still
  holds its update. New ChatGPT turns still wait for an install to finish before they start.
- The update line names why each remaining session holds the update (`whyTurnHoldsUpdate`), so a
  holder is never unexplained; thnkr.ing shows it after each waiting session's title (Thinkering
  `release-wait-notice.tsx`, since d92c64a4).

## Updates (design step 7)

A running turn holds an update only if it would end with the coordinator. One rule, in
`bot/src/execution-survival.ts`, used by the update gate (`drain-status.ts inspect`), the queue
(`claimNextQueuedTurn`) and the update line (`deploymentWait`):

- **Proof.** A kind of new run (provider and supervisor: `claude-code/systemd`, `codex/codex-daemon`)
  counts as surviving only after this machine has recorded one execution of that
  kind whose provider was **still running when a later coordinator took it over**
  (`executions.adopted_live`: a host attach that found no exit, or a Codex thread whose turn was still
  in progress) and that then settled and was released. A run settled from a finished record, a held
  run or a mere claim proves nothing. Until the proof exists the update waits for that kind exactly
  as before. The first proof is the acceptance restart with a marked test run (see below).
  Old private Codex rows keep their own survival decision while they settle, but cannot authorize
  new private runs.
- A running turn whose execution is of a proven kind and on an adoptable host protocol is reported
  `continuing`, not `active`: the update does not wait for it.
- While the gate is held, the queue keeps starting turns of proven kinds (not forks), so a new
  message is not held behind the install; other kinds wait as before, and their receipts say so
  (`DEPLOYMENT_HOLD`). The proof is read on every claim while the gate is held, so it is answered
  from the partial index `executions_survival` (released, live-adopted rows only): as a table scan
  it held the owner up to 14 s a minute during busy installs
  ([record](../incidents/2026-11-03-update-drain-queue-claim-scanned-executions.md)).
- **Compatibility between the real releases.** `bot/src/host-protocols.json` holds the protocol new
  hosts speak (`current`) and every protocol a release can take back (`adoptable`); the host program
  and the coordinator both read it, and each release answers `drain-status.js host-protocols`. Before
  any candidate is activated (a normal update and a repair's fix alike), its own
  `drain-status.js adoptable-check --running <installed> --rollback <last known good>` requires that
  the candidate adopts every protocol admitted executions speak plus the running release's `current`
  (hosts it may start until it stops), and that the last-known-good release, the one every restore
  path brings back, adopts all of those plus the candidate's `current`. A new protocol therefore
  ships in `adoptable` one release before it becomes `current` (expand, then use); the check refuses
  any other order. It fails closed: both releases are required, and a release whose
  answer is missing, invalid, slow or crashed is unknown and refuses the activation. Only the exact
  usage refusal of a release from before the command is read as its generation: protocol 1 if it
  ships a host, adopting nothing if it does not. The release lint's contiguous-versions rule is authoring hygiene;
  this check is the guard.
- A refusal leaves the running release exactly as it is: the run is recorded as failed and its gates
  released, with no restore, restart or repair handoff (`PREFLIGHT_REFUSED` in `deploy.sh`).
- Taking a host back speaks the protocol that host was started with, read from its status before the
  attach, and refuses a protocol this release does not adopt (the run is held, never treated as dead).
- A shutdown waiting for turns that end with the coordinator re-evaluates whenever an execution
  changes, so a turn that gains its host during the shutdown stops being waited for at once.
- What he sees: while an update waits, the line says how many conversations continue through it
  (`continuing`); after it installs, `executionsOnPreviousVersion` counts running conversations
  whose host program differs in content from the installed one (`host_digest`, sha256 at launch), so
  an update that did not touch the host leaves none on a previous version, and the line reads "Concierge update installed ·
  N finishing on the previous version" until they finish.
- The first release that contains this rule installs at an idle moment as before (the deployment
  runs the previous control).
- Known limits: the capture gate still holds incoming captures in ingress for the deployment's
  duration (unchanged; they are retained and delivered afterwards).

## The Mac

- Each run's host is its own launchd job in the user's GUI domain, label
  `com.tejasdc.concierge.exec.<id>`, written as `job.plist` in the execution folder and loaded with
  `launchctl bootstrap` (`startHost`). Its program is the signed agent-host app's executable
  (`CONCIERGE_AGENT_HOST_LAUNCHER`, which `install-mac.sh` puts in the service's environment), so
  agents keep the permissions macOS granted that app; without it, runs stay direct children.
- A Mac has no cgroup: the provider stays in the host's process group (not detached), and launchd ends
  that group when the job's process leaves, so a killed host leaves nothing behind (checked
  2026-10-07). Stop's signal reaches the provider itself, which ends its own tools.
- `launchctl print` is the supervisor view: running is alive; loaded-but-not-running or "no such
  service" (113) is gone; anything else is unknown. launchd keeps a finished job loaded, so the jobs of
  released or lost runs are removed (`retireFinishedHostJobs`) after a release and at startup, and
  only once launchd reports them stopped.
- The Mac updates its checkout in place and has no rollback release. Before pulling, `update-mac.sh`
  runs `drain-status adoptable-check --candidate-contract <origin/main's host-protocols.json>
  --running-contract <the checkout's> --no-rollback`; a refusal leaves everything unchanged and tries
  again at the next interval. The survival rule is per machine and per supervisor
  (`claude-code/launchd`), so a Mac update stops waiting for Claude runs only after one was seen alive
  across a Mac restart.
- A run keeps its hook and recovery helpers pinned. On the server, the stable
  `router-actions.sh sessions ask` entrance uses the current installed helper for a new
  outbound request, because a run admitted before an update may still create new work and
  that creation must use the current owner's allowance decision. All other helper calls
  keep the run's pinned bundle. `install-mac.sh` builds the agent helpers (the same
  bundles a server release carries) for the installed commit into `$STATE/helpers/<commit>`, never
  changed or pruned, and the service names it (`CONCIERGE_PINNED_HELPERS_DIR`); each run's
  `CONCIERGE_ROUTER_BOT_DIR` is that folder. The machine-wide hook wrappers in `/etc/codex/hooks`
  (also Claude's managed history guard) dispatch per run ("dispatch: per-run v2"): a shared Codex turn's helpers filed under its conversation, then a run's own
  folder when it names one, the installed copy for any other agent, on both machines. Installing
  those wrappers needs the Mac's admin password once (`install-mac.sh` from a terminal); until they
  are installed the Mac starts no hosts (`CONCIERGE_AGENT_HOST_LAUNCHER` is left empty), so its
  updates keep waiting for agents as before. A rebuilt agent-host app moves the previous one to
  `$STATE/app-retired/`.
- The installed machine command preflight runs before each run's pinned semantic hook.
  It refuses an agent's direct Thinkering release prune, activation, rollback or
  policy upgrade from a checkout or a direct deployment module, and permits the installed release entrance only when
  `/srv/thinkering/current` resolves to the separately pinned retention policy
  release. Each of these actions can invoke retention. It leaves `npm run ship` to Thinkering's release controller, which owns
  activation-triggered retention and rollback behavior. This catches managed
  Claude and Codex shell calls, including runs started before the guard release;
  it cannot intercept arbitrary root code or an old script's internal calls.
  Thinkering's [deployment runbook](/root/workspace/thinkering/docs/runbooks/deployment.md#release-and-verification-run-retention)
  owns the installed retention policy and the manual cleanup route.
- Restarting the Mac's Concierge belongs to the gated update. `update-mac.sh` (automatic or
  requested) checks running work, holds the gate, checks compatibility for one fetched revision and
  installs exactly it; `install-mac.sh` restarts a running Concierge only with that gate's proof
  (`drain-status holds <token>` for that revision, or a gate held by its own ancestor, which is how
  an updater from before the token calls it) and otherwise hands over to `update-mac.sh`.
- Not proven here: whether macOS's Background Task Management lists these jobs (it needs an
  administrator to read).
- Shared-daemon Codex turns (both machines) are taken back after a restart by their exact thread
  and turn ids. Their hooks run with the daemon's environment, so when such a turn starts the
  coordinator files the installed release's helper folder under the Codex conversation id
  (`hook-pins.ts`, `<state>/hook-pins/codex/<id>`, removed when the turn is released), and the v2
  wrappers look it up from the `session_id` Codex passes on stdin. An update stops waiting for these
  turns only when that machine's installed wrappers are v2 (`managedHooksFollowRuns`, read from the
  wrappers themselves) and a shared Codex turn has been seen alive at takeover there. The server's
  wrappers are reinstalled by every deployment; the Mac's need its password step.

## Shutdown

### Agent browser process ownership

The `agent-browser` CLI detaches a controller and Chrome processes. A Codex tool launched
through the shared App Server leaves that controller in the server's long-lived cgroup,
so ending an agent turn does not end its browser. On October 11, 2026, 26 controllers
from completed native turns held hundreds of processes until their exact run identities
were matched and stopped.

The Stop hook closes agent-browser processes only after proving the native run ID
the owner returned, or the Codex conversation ID in the hook input. On Linux it
matches both controllers and Chrome by that identity in `/proc`. On macOS,
Chrome does not expose the controller's environment through `ps`, so the hook first
matches the controller and then closes its recorded child process tree. It acts only
when the turn may stop: a blocked reply reminder keeps its browser, as does a reported
background task. This uses the existing trusted hook
instead of a periodic process killer, and does not touch other runs' browsers or the
shared App Server. A process that outlives a crashed or unhooked run remains visible to
the host's aged-controller alert for owner investigation; the host observer never kills it.

On the server, Concierge records a Codex process-audit intent when a native turn starts.
After the turn has a settled done, error or cancelled state and its execution unit has been released, the owner
asks the configured Codex runner to scan its live processes for that thread's exact `CODEX_THREAD_ID`
(or scans locally when Codex is local). An unanswered runner call leaves the audit intent open
for the next sweep; it never counts as an empty result. A resumed thread keeps
this identity across turns; its shell may retain the first turn's source run ID. The scan
excludes browsers handled by the Stop hook and `concierge-exec-*` units, which Concierge
releases with control-group killing. Registered command watches are in those units and have
their own deadlines. A parked turn is not scanned while the provider may still be running;
the retained intent waits for its terminal settlement. The audit also waits while another
Concierge turn or an external Codex client is using that session's thread, then rechecks
after reading processes before filing anything. Only processes in the shared
`codex-app-server-*.scope` count: that scope has no turn-end custody, while execution units,
command watches and other systemd services (a Thinkering ship job) stop their own children.
A survivor is recorded as a sighting with its runner, PID, process start time and cgroup, not
reported. The owner's minute sweep asks the same runner to recheck each recorded PID against its start time. If
every process has exited, the sighting settles with no Inbox report; most detached builds
and short waits end this way. If one is still running ten minutes after the turn, the owner
files one agent issue report naming the survivors, and the sweep closes that report itself
(completed, with the recheck as its reason) once every process recorded on it has exited,
so no agent is needed to settle a report whose process went away. It does not kill an unknown
program: an agent may have started an intentional service. Later sightings append their evidence to the existing grouped request, so one
unresolved problem does not create a new Inbox thread on every turn. Old ungrouped reports
cannot absorb a new sighting. A fresh report may be
filed after that request closes. The retained audit intent is retried on startup and every
minute until its checked event is recorded; the execution host starts that sweep in both owner
compositions (the server runs the main entry, not the session runtime), because the audit at
turn end usually runs before the turn row is marked done and defers to it. The scan needs Linux on the runner; a child that removes
its thread identity, a native subagent with a separate thread, and Mac non-browser jobs
need separate custody mechanisms. The prior Stop-hook process check ran before the provider
had finished and produced repeated reports from still-owned processes; it no longer reports
non-browser jobs.
On macOS, Chrome left after its controller has already died and crash handlers reparented
to launchd are outside that recorded tree and cannot be closed by this hook.

Codex sends `SubagentStop`, not `Stop`, when a spawned agent or nested helper ends.
The managed hook registers both events. On `SubagentStop`, the same process filter uses
the hook's child agent ID as that child's Codex thread ID, rather than the parent session ID
Codex also supplies. It does not use the parent's run ID, so the parent stays running and
its browsers stay open.
The hook asks the owner as usual, but an unbound child owes no Concierge request. The
child's `CODEX_THREAD_ID` is enough for cleanup even if that owner call fails.

Within a long turn, every agent run's environment carries `AGENT_BROWSER_IDLE_TIMEOUT_MS`
(20 minutes, `turn-execution.ts`), agent-browser's own idle shutdown: a daemon no command
has reached for that long exits and closes the Chrome it launched. Agents that opened a fresh
`--session` per check left four or five idle daemons for over an hour on October 22 and 23,
2026, tripping the aged-browser alert while their turns kept running. The setting travels
with the run's identity into exactly the browsers an agent starts; a browser it only attached
to over CDP (such as the ChatGPT Chrome) is disconnected, not closed, and browsers started
outside an agent run are unaffected. It was chosen over a periodic killer reading process
ages because the daemon alone knows when it last received a command. An agent that needs a
closed session again opens a new one.
Codex's per-thread shell setting does not reach spawned agents on the installed App Server.
The machine's Codex config therefore also sets the same idle timeout for shells in new
Codex threads, including nested children. The server hook installer merges it into
`/etc/codex/config.toml`; the Mac's unattended installer merges it into that user's
Codex config. The Mac's machine-wide SubagentStop hook still needs the existing
administrator installation, and unattended updates report when it is missing.
Its agent-browser package must also support the idle setting: version 0.16.3 ignored
it in a short live probe, whereas 0.20.14 introduced the setting. A fresh child shell
inheriting the value proves policy delivery; a short idle expiry probe proves the
installed daemon acts on it.
The separate ChatGPT browser process stays outside Codex. The shared App Server is not restarted for this setting; a
new root thread and its children read the installed config when they start. Existing
threads keep their pinned Stop hook code until they finish; only new threads receive the
corrected child identity match.

The host side exports processor wait and aged detached-controller counts. Its overload
alert enters the standing Repair agent queue through the allowlisted Grafana condition;
the alert's browser count is evidence to investigate, not proof a live browser is orphaned.

Server (`drainAndStop`) waits only for turns that end with the process (`turnsThatEndWithThisProcess`)
and exits; the Mac composition does not cancel hosted turns. Each active native dispatch seeds
its in-process view of open execution records before running, and successful intent, loss and
release writes update that view. Shutdown reads this view instead of preparing a new ledger
statement after request surfaces close. The ledger remains authoritative for adoption by the
next coordinator; the view is rebuilt for each adopted dispatch. The Mac stop checks that
view separately for each turn before cancellation because another turn can gain hosted
custody while an earlier cancellation is awaited. A release cancellation also rechecks
custody when the provider callback becomes available; a real Stop retains priority. Fresh
hosted provider admission is fenced after the durability wait, so a turn still preparing when
drain begins can return its exact unsent input to the queue. A pending cancellation
completes once that requeue commits. When a person's Stop or banked yield was already
pending, Mac shutdown waits for that cancellation or settlement of the exact dispatch;
an earlier cancellation's failure alone does not reject shutdown. Adopted outside runs use their recorded runner
supervisor when reconnecting. Held-host probes and deferred adoption
also recheck drain after their awaits, leaving already claimed work for the next
coordinator once this one exits. Until the update gate is removed (design
step 7) the deployment still waits for idle, so this matters for restarts outside deployments now and
for every update after step 7.
The runner's queued-turn lookup begins with the existing queued-job index and uses the job's
encoded execution ID for a primary-key lookup. Its exact `turn:` identity check remains after
the lookup. A drain with no queued runner turns therefore does not scan all retained execution
records on the accepting owner's event loop. This bounds rows examined by queued jobs, not the
elapsed time of a cold SQLite page read or a required ledger write.

## Compatibility and releases

`ADOPTABLE_HOST_PROTOCOLS` lists every protocol this coordinator can adopt; a run on another protocol
is left running with its record and logged (`execution_host_protocol_unadoptable`), never reported
adopted. `hostProtocolsInUse()` and `releaseFilesInUse()` give a candidate release and any release
cleanup the facts they must respect; releases are not pruned today (250 kept on 2026-10-07). The
preflight that refuses a candidate missing a protocol in use belongs to the deploy-without-gate step.

## Hosts on a runner

A Claude Code or outside Codex turn can also run in a host on a runner machine: same host program and protocol, started
by the runner, with the journal reaching this ledger as the runner job's events and commands going
back as job commands (supervisor `runner`). Adoption, replay, held runs, release after settlement and
survival proof follow the rules above through the same host-access interface; see
[runners](RUNNERS.md#turns-on-a-runner-built-for-claude-code-turns).

## Not covered yet

- Forks and legacy Slack turns keep direct child processes.
- `CONCIERGE_EXECUTION_HOSTS=0` returns new runs to direct child processes without touching hosts
  already running.

## Signals

`execution_host_attached` (mode, pids, replayed count), `execution_adopted`, `execution_host_unreachable`,
`execution_host_protocol_unadoptable`, `execution_adoption_failed`, `execution_journal_unreadable`.
`systemctl list-units 'concierge-exec-*'` lists live hosts.

## Ledger backing image isolation

On Linux, all new execution-host units (Claude, Google, outside Codex and command watches,
including owner-local and runner placement) start through `agentLedgerImageCommand`.
The same boundary wraps shared Codex daemon start/restart, direct provider fallback transports,
fresh Claude command launches, and autonomous deployment repair Codex. Host-owned agent
supervisors use the sealed `control agent-command -- <provider> ...` entrance so only the
provider child is masked. It hides `/var/lib/concierge-ledger.img` independently
of mount discovery: a runner's existing state-directory mask removes the original loop mount
from the child's mount information, so discovering the backing image inside that child is too late.
The host's runner hide list remains a second host-owned boundary.

The image is bound to systemd's inaccessible character device (0:0), not `/dev/null` or
an empty regular file: root can still open either regular placeholder. An outer bubblewrap
mount namespace, created from the host's own user namespace, places the mask; a small Python
step then enters a child user and mount namespace, which locks the inherited mask against
unmount while preserving capabilities within it, including nested mounts supported by private
code checks. The child maps every user and group id to itself. bubblewrap can map only one id,
and from 2026-11-17 to 2026-12-11 agents ran with root as the only mapped id: every chown to
another owner failed with `EINVAL` (npm and prebuild-install extracting packages, breaking new
Cortex worktrees) and files owned by other ids, such as those synced from the Mac as uid 501,
appeared as `nobody` and could not be written. The step execs the agent command in the same
process, so signals and bubblewrap's parent-death signal still reach it, after restoring the
SIGPIPE and SIGXFSZ defaults Python ignores. The outer layer no longer creates a user namespace,
so the launcher must run as real root with `/usr/bin/python3`; otherwise it refuses to launch. The owner and backup processes retain their original namespace. API sockets and
network entrances are unchanged. This targeted image boundary does not claim to contain
root agents against every privileged host escape.

The private code launcher can encounter the loop mount while its backing image already carries
that exact inaccessible 0:0 mask. Discovery accepts either the original regular backing file or
the existing mask, and retains its path in the hide set; it still masks every discovered store
directory. Other nonfiles remain refused. This does not broaden the separate inherited-null
compatibility path used by the preceding sealed release builder. The scratch regression is
`bot/scripts/private-wrapper-image-mask-fixture.ts`; its `--source-guard` mode requires no live
ledger, loop device or mount privileges. Full runtime mode checks actual inherited masks and
the bundled private launcher against owned scratch stores.

`bun run bot/scripts/agent-ledger-image-fixture.ts` from the repository root exercises an owned
scratch image only: successful caller open without reading bytes, denied child open after a
failed unmount, API socket access, nested mount-capable checks, detached daemon survival after
the starter exits, and unchanged caller access. It requires a Linux host with bubblewrap and
systemd's inaccessible device; it is not a private-code build check that already lacks uid-map
capabilities. It never opens the production image or database.

Installing new source does not change existing namespaces. Ordinary deployment keeps accepted
provider turns and execution hosts alive; moving a daemon to another cgroup cannot retrofit
mounts. Full installed acceptance remains **unsatisfied** until existing hosts finish and the
shared daemon is replaced under the [idle maintenance activation boundary](../runbooks/CODEX-APP-SERVER.md).
The source-bound `sessions codex-maintenance` operation closes owner admission and defers
while shared owned/native work is active. Its generation-bound graceful-only native drain,
durable recovery, replacement proof and outside-worker command are specified in that runbook.
It never replays an accepted input or forces an active daemon down for proof.
A fresh disposable installed agent must deny a no-byte `open` of the image,
still reach its API entrance, and leave owner/backup access unchanged before closing the gate.

## Disk limit for agent work

On Linux each execution host is launched into `agents.slice` (`bot/src/agent-work-slice.ts`), as is the
shared Codex App Server when Concierge moves it into its own scope. Each transient unit requests systemd I/O accounting at creation, including the App Server's normal start and custody-move paths, so remote-box can attribute disk reads and writes per unit without restarting agent work. The parent slice's accounting alone does not turn on the property for its children. remote-box's `systemd/agents.slice`
caps the slice's writes to md2 at 30 MB/s in total. On 2026-10-09 an agent's `sqlite3 .backup` of a live
database wrote 2.5 GB in 10 s and held the owner's ledger writes for up to 9.5 s each (145 s of loop stalls).
md2 is software RAID, so proportional I/O weights do not apply and the limit is a hard cap. Measured live:
1.2 GB written inside the slice at the cap left owner pauses at their usual level (two, the longest 0.56 s);
uncapped at 60 MB/s the owner paused up to 0.86 s. Hosts already running when this shipped keep their old
group until they end.
