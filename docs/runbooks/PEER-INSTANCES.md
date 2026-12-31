# Peer Concierge instances (the Mac)

New peer sessions resolve their project on the destination machine. The sending
owner forwards the registered project name without checking it against its own
runner's workspace. Named Inbox threads retain their existing peer return path.
The origin lookup regression is covered in `bot/scripts/frozen-ask-resume-fixture.ts`;
live acceptance starts a Mac session in a Mac-only project and checks its final
answer in the named marked test thread.

A second Concierge runs on Tejas's Mac so work that needs his local checkout, files or
apps has an owner. Each instance keeps its own ledger, FIFO, request/return obligations
and recovery; nothing is shared. The design and its rationale are in Thinkering's
[plan](https://github.com/tejasdc/thinkering/blob/main/docs/plans/2026-09-18-concierge-portable-mac.md).

| Instance | Name | Runs | Owner API | Listener |
| --- | --- | --- | --- | --- |
| remote-box | `cloud` | `systemd/concierge-bot.service` (Slack, Inbox, capture, deployment) | `/root/.local/state/concierge/requests.sock` | `100.118.245.110:8788` |
| Mac | `mac` | `launchd/com.tejasdc.concierge.plist` as Tejas, Slack-free (`CONCIERGE_SLACK_ENABLED=0`) | `~/Library/Application Support/concierge/requests.sock` | `100.90.183.122:8788` |

Both listeners serve `/sessions/v1/*` only, bound to the instance's Tailscale address, and
require `Authorization: Bearer <token>` with the bytes of the shared token file. The
Unix socket keeps working without a token. Holding the token is equivalent to root
access to the socket; Tailscale limits who can reach the port.

## Bounded offline catalogue

Peer discovery caches prepared session cards, not full conversation views. The existing
peer wake checks for changes at most once a minute while active; it adds no idle timer.
Bootstrap reads the Everyday and Lab windows through the presentation API, at most one
40-card page per space per invocation. Continuations use the existing wake mechanism.
After the windows finish, changes since their original watermark reconcile concurrent
updates before the cache is considered complete. Ordinary refreshes then read only deltas.

Each page and its checkpoint commit in one ledger transaction. Restart resumes the saved
page. A generation reset keeps old cached sessions addressable while the new snapshot and
its changes arrive, then retires stale entries in 40-row batches. Cache rows and deletion
markers retain source revisions so a late page cannot overwrite newer state or resurrect a
deleted session. Unknown coverage and failed requests remain incomplete in peer inventory;
sleeping peers keep the existing offline behavior rather than raising a new notice.
Shutdown cancels catalogue requests and fences their results before committing anything.

Cards preserve exact session address, provider thread identity, workflow identity and a
separate registered-project basename. The display path can be shortened without losing
the project used for resurrection. An incomplete basename is explicitly refused rather
than treated as an executable destination. Existing full cached rows remain readable during
the migration; the old whole-catalogue endpoint is never a refresh fallback.

The pure protocol fixture is `bot/tests/peer-catalogue-sync.test.ts`: it exercises real
prepared-window and delta readers against isolated databases, including restart, offline
recovery, generation resets, moves, deletion, late/aborted responses and oversized pages.
This is fixture evidence; two-machine acceptance still requires installing the compatible
presentation protocol on both peers and observing a refresh, sleep and wake on the real pair.

## Install or update the Mac instance

The Mac speech listener also owns a bounded read-only voice process observer. Its existing
launchd job samples the listener's Bun process, Apple speech engine and signed launcher, plus
WebContent children of the installed thnkr.ing Safari Web App. Each reading uses
`proc_pid_rusage(RUSAGE_INFO_V0)` for cumulative CPU time, current physical footprint and
process birth time. A 20-sample, 15-second pre-event ring stays in memory. A natural speech
`begin` starts two-second samples for at most 120 seconds, then 30 seconds after finish/cancel;
at most four events coexist. Completed event records from the last 14 days live in the private
`~/Library/Application Support/concierge/speech/voice-process-events.json`. Writes are serialized
so overlapping finishes cannot overwrite each other; a failed write remains visible through
`lastPersistError` in observer status, and the Mac updater waits for pending writes before restarting
the listener. The file holds no
audio or words. CPU use for an interval is the delta of cumulative user plus system nanoseconds
for the same PID and birth identity divided by the sample interval; never join different births.
Older `begin` callers remain valid and have unknown mode and page session ID.
`endedAt` means the listener's recording actually ended. If the 120-second observation limit
arrives first, the record has `cutoffAt`; the limit is not a speech stop. The record is saved at
`cutoffAt` with its bounded samples, as before. Since 2026-12-31 the observer then keeps waiting,
without further samples, for the listener's recording to end, and completes that same saved
record (same recording ID and begin time, still without an end) by adding `endedAt` and
`recordingEnd` with `afterCutoff: true`; its samples and attribution are not changed, and no
second record is written. A crash before the end leaves the saved cut-off record with no end,
which stays unknown. Each write freezes the end and samples when it is queued, and the file holds
at most one row per recording ID and begin time: an existing row is only ever completed once,
and a completion whose cut-off write never reached the file appends the whole record. An orderly
listener stop saves recordings still sampling or in their 30-second tail with the samples they
already have (no invented cutoff, no extra sample). `recordingEnd`
says how it ended (`page_finish`, `page_cancel`, `idle_sweep` after 10 minutes without page
contact, `decoder_ended`, `engine_start_failed`, `listener_stopped`), the last time the page sent
audio or read results, and the decoded audio length; the speech log also gains one
`live_recording_cancelled` line per non-finish end. The listener ends every recording itself, so
the wait is bounded by its idle sweep; at most eight records wait, and any still waiting at
shutdown are saved as `observer_stopped`. Earlier records, such as 2b119974 (cut off with no end
reported), stay as written: their end was never captured.

The observer names a page renderer only from WebKit's own per-recording capture report. When a
thnkr.ing page opens the microphone, the Web App logs `WebPageProxy::updateReportedMediaCaptureState`
with that page proxy, its WebContent PID and the old and new capture state. At `begin` the
observer takes its process snapshot; when the recording ends (or reaches its 120-second
observation limit) it reads those reports (plus page-close and service-worker-only lines) for
the Web App PID over the two minutes ending at `begin`, ignoring any line after `begin`. The
anchored window returns the same evidence whenever it is read, and reading after the recording
keeps it off the recording. Its 15-second limit only stops a stuck reader: a 3-second limit at
`begin` timed out twice on 2026-11-24 under memory pressure, while a later read of the same
windows found both capture lines in 1.0-2.9 s. The event record is saved only after this read
settles. It names the renderer (`unique_webkit_capture_page`) only when exactly
one Web App page proxy is capturing, the window shows that page starting active audio capture
(state bit 2048), the page was not closed afterwards, `launchctl print pid/<Web App PID>` still
lists its WebContent child with a matching birth identity, the PID is not a service-worker-only
process, and the listener had no other active recording at `begin`. Everything else stays
unknown; size, renderer start time and nearness of timestamps never choose a page. Remaining
platform limit: a Web App page that has held the microphone since before the window, outside any
listener recording, is invisible.
Why not page-load history: `log show` decodes every persisted entry in its range before
filtering, so cost follows whole-system log volume (Mac, 2026-11-16: about 0.8 s fixed, 1.9 s for
30 minutes, 3.4 s for two hours; the two-minute capture read used about 0.1 s of CPU), and this
app's WebKit lines were retained for only about six hours, so a long-lived renderer's main-frame
commit is gone at any query length. The 30-minute main-frame lifecycle read used until then timed
out at 3 s on a real recording.
Each event keeps content-free `attributionDiagnostics` (version 2): outcome class (ok, timeout,
exit code, signal, output limit, spawn error) and elapsed time of the log read and of one `ps`
start-time read of every candidate (context only), a reason such as `multiple_capturing_pages`,
`concurrent_listener_recording` or `log_query_failed`, line counts, the last 16 capture
transitions, every capturing page proxy and each candidate's start time. Version 1 records from
the earlier main-frame lifecycle read, and records with no diagnostics, stay as written.
The request's optional mode and page session ID are correlation hints, not independent proof
of a renderer. Browser network routing may prevent proof that the process making a loopback
request is that renderer, so this is a conservative Web App page candidate rather than a
claim about all browser processes. `GET /speech/v1/observer/status` on the existing loopback
listener reports active recording count, ring size and latest sampling overhead without words.
The Mac updater builds the one-shot native reader from `bot/native/process-footprint.c` and
defers a speech-listener restart while a recording or its decoder is active. An unavailable or
malformed observer status also defers it; only the prior listener's explicit 404
`SPEECH_NOT_FOUND` can use the decoder-only fallback. The existing
`com.tejasdc.concierge-autoupdate` watcher retries on its next pass.

```sh
cd ~/workspace/slack-concierge && git pull --ff-only && scripts/install-mac.sh
```

The unattended updater installs the 20-minute Codex browser idle setting in the
signed-in user's Codex config. The machine-wide `SubagentStop` cleanup hook requires
the same administrator step as the existing managed Stop hook. `install-mac.sh`
checks for that event specifically; when it is absent in an unattended run, it
reports the terminal install command rather than treating the older hook as current.
Installing the policy or hook does not restart the shared Codex App Server.
The same updater keeps the Mac's npm-owned `agent-browser` at a pinned version that
supports idle shutdown. On October 29, the Mac still had 0.16.3, which ignored the
timeout inherited by a native Codex child; the feature arrived in
[agent-browser 0.20.14](https://github.com/vercel-labs/agent-browser/blob/main/CHANGELOG.md).
The pinned version is the one already exercised in this project's server browser
runbook. On the Mac, a disposable session with a six-second idle limit disappeared
after twelve seconds on that version. The updater checks the CLI before reinstalling
it, and a failed install stops the update before Concierge restarts. The browser
package is separate from the shared Codex App Server.

**The Mac runs source, so Bun's compile cache is off** (`BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`
in the Concierge and speech launchd jobs, inherited by every child). Bun keys that cache by file
contents alone, yet folds `process.env` comparisons into the compiled copy; the owner, its read
workers, gateway and execution hosts load the same files under different environments. On
2026-10-10 a read worker's copy of `session-owner.ts`, with `CONCIERGE_READ_WORKER==='1'` baked
in as true, was served to the owner and every start died with `INBOX_NOT_READY` (122 runs). The
server is unaffected: each sealed bundle is compiled once by `bun build`. To confirm a suspected
recurrence, compare a start with and without the variable; a stale cache lives in
`~/Library/Caches/bun/@t@`.

**Updating later, including from an agent on the Mac:** run
`launchctl kickstart gui/$(id -u)/com.tejasdc.concierge-update`. That separate one-shot
launchd job pulls `main` (refusing a dirty checkout or another branch), reinstalls and
restarts Concierge from outside its process tree, logging to `logs/update.log`. The restart begins within seconds and ends the triggering run, so an agent sends its reply first and triggers the update as its last action. Never
restart Concierge from a process it started: stopping the agent stops its whole process
tree, so on 2026-09-18 an installer started by a Mac session died at the stop and left
the agent down. `install-mac.sh` now hands off to the update job when it detects that
case, and refuses when the job is not installed yet. The first install after this change
must be run once from a terminal. This is the Mac's counterpart of remote-box's deployment
worker.

The installer writes both updater plists but only bootstraps a job when it is absent; it
never unloads either updater. `XPC_SERVICE_NAME` is not a safe test of whether the installer
belongs to that job. The Oct 8 manual update disappeared after checkout/dependency installation
and before coordinator restart. That conditional could unload the invoking update job,
consistent with the observed interruption; its actual environment value was not captured. A changed updater definition must be reloaded from outside both update jobs.

Checkout HEAD is not proof that installation completed. If an update stopped after pulling but
before restarting the services, retry through the **manual** launchd job, which does not take
the automatic path's HEAD-equals-origin shortcut. On the Mac, from outside the coordinator's
process tree, restore the existing rendered manual job only if it is missing, then start it:

```sh
launchctl print "gui/$(id -u)/com.tejasdc.concierge-update" >/dev/null 2>&1 || launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.tejasdc.concierge-update.plist"
launchctl kickstart "gui/$(id -u)/com.tejasdc.concierge-update"
```

This uses the normal updater's drain and host-compatibility checks, not a direct service-child
installer or restart. Verify the new coordinator's actual process/revision and the separate
speech job after it completes; changed Git HEAD or installed dependencies alone are insufficient.

**Automatic updates.** `com.tejasdc.concierge-autoupdate` runs `scripts/update-mac.sh --when-due`
every fifteen minutes, and launchd runs a missed interval when the Mac wakes. It does nothing
unless `origin/main` has moved. Then it looks at the Mac's running work without holding anything
(`bot/scripts/drain-status.ts check`); while any turn is live it waits for the next interval, so
an update never interrupts or delays work. When the Mac is quiet it takes the same drain gate the
server's deployment uses, checks again, and pulls and reinstalls; new work that arrives in those
minutes is queued, not refused, and the gate is released when the installer finishes. It logs to
`logs/update.log`. Before 2026-09-29 the Mac updated only when someone remembered, and sat four
days behind main. `install-mac.sh` loads this job when it is missing and never reloads it, because the job runs the installer and booting it out would end that run (its first real run did exactly that on 2026-09-29).

**What runs on the Mac.** New work runs on the server. Website logins, desktop browser,
phone-sized viewport, and Linux WebKit checks start in a server browser. An emailed sign-in
approval or text code for that browser is handled there; it is not evidence of a blocked
server. Native iOS Safari touch and selection, Xcode, Messages, a Mac-only file or app, its
physical screen, and Tejas's explicit Mac requests can use the Mac. New and addressed Mac work
requires `--machine-need` with a specific reason; the receiving owner checks it.
For native iOS tests use `--machine-need ios-native:<specific reason Xcode or native iOS is required>`
on the Mac peer request. Run the tests from the accepted Mac session, where the guard
verifies that request with the owner. Direct SSH test invocations and shells accepting
programs over SSH standard input are refused before execution.
The tool guard on the Mac reads the need from its run's environment and, before a refusal stands,
asks the Mac owner for the need of the run holding that conversation. The newest ordinary
need wins, while an exact open provider renewal admitted to that run remains available
after an unrelated budget or progress input. Codex turns all run on the
shared App Server, so a per-turn environment never reaches Codex's hook; before 2026-11-03 a Codex
session created with a mac-app need was refused as if it had none. An owner that does not
answer (a restart for an update) is not an answer of "no need": the guard keeps asking for up to
15 seconds, and past that refuses with "retry shortly" rather than denying the need
([failure record](../incidents/2026-11-12-mac-app-need-lost-during-owner-restart.md)). The owner returns
the retained reason as well as the kind, so the hook can enforce an exact app target
when Tejas authorizes a Safari web app. For the currently authorized thnkr.ing window,
name both its bundle ID and page ID in the `mac-app:` reason. The agent selects that
bundle directly through Computer Use, inspects the resulting app state, and verifies
the page before any further action. A generic Safari selector remains refused.

When a website genuinely fails in the server browser, the requesting server agent records
`--machine-need browser-fallback:<specific reason> --server-attempt-url <URL>
--server-attempt-failure "<observed failure>"`. The accepting Mac retains the failed origin
and observation with that exact request. For a newly created Mac session, the recorded need
lives in its first input; for a request to an existing Mac session, it lives in that input
directly. The owner checks the corresponding accepted shape and active run in both cases.
Its agent can run
`$CONCIERGE_ROUTER_BOT_DIR/scripts/mac-browser-fallback.sh <agent-browser action>` without
asking Tejas: the launcher checks the active accepted request with the local Mac owner, then
uses a headless, request-specific profile and session. Environment variables name the request;
they do not grant access by themselves. The launcher uses the Mac owner's fixed local socket and
its own private browser configuration, so an agent's environment or browser preferences cannot replace
the owner check or attach it to Tejas's Chrome. The recorded website bounds the first open.
For `https://thnkr.ing`, each open asks the server's private capability socket over `ssh remote-box`
for a ticket verified against the exact accepted input and run. The Mac has no thnkr.ing capability
socket or agent token of its own. The launcher gives agent-browser the ticket in a website-scoped
header through its mode-0600 configuration, then clears that file after the open. The browser
keeps the header in memory for its session; the ticket expires after 15 minutes. Its product
authority is read-only, so Settings Refresh and other writes remain refused. Reopening the page
requests a fresh verified ticket if a longer read is needed. `goto` and `navigate` get the same
website check and ticket as `open`; `tab new` with a URL and a leading option before the action
are refused so no navigation skips the check. A stop signal during a slow open still clears the
ticket from disk. For thnkr.ing, `trace` and `network request`/`network har` are refused because
they would copy the ticket's header into the transcript or a file. Each launch removes request
profiles untouched for a day (their browsers idled out after 20 minutes), so cached workspace
reads do not accumulate. Other websites retain an empty
configuration and may navigate through their own authentication providers. Direct
agent-browser, Playwright and Chrome DevTools tools remain refused on the Mac, as do foreground
Chrome and app activation. Claude in Chrome is also refused for agent work because it
attaches to his personal Chrome, even when a Mac browser fallback is recorded. Codex
Computer Use requires an accepted Mac app, screen, native iOS, or explicit Mac need;
a Mac file or browser fallback need does not unlock desktop control. This keeps the
fallback separate from Tejas's Chrome and focus.
Concierge's own provider sign-in repair is the narrow exception: the owner records a
repair notice and request for the Mac browser worker, then the Mac owner admits
Computer Use for that request only. This uses the saved Chrome account to complete
thnkr.ing Accounts' Claude or Codex renewal, as Tejas expressly chose on October 8
[decision: provider-accounts-switch-automatically]. Ordinary agent requests cannot
claim this need, and direct browser tools remain refused. The worker keeps links and
codes inside the browser session. See [sign-in approval](CLAUDE-SIGNIN-APPROVAL.md).
The failure report is the agent's recorded observation; Concierge does not independently
prove that it exhausted every server recovery. Do not move a browser after a timed-out submit
until the destination is checked for an already-completed write.
The hook covers provider tool calls, not arbitrary programs launched outside those providers;
the owner gate covers Concierge peer work, not direct SSH. See [Mac agent awareness](../architecture/MAC-AGENT-AWARENESS.md).
This implements the physical-need placement rule
[decision: sessions-placed-by-physical-need]. The messaging agent moved to the server on
2026-09-29; the Mac keeps the texting relay.

The script pins bun 1.3.14 under the state directory, installs locked dependencies,
copies `router-actions.sh` to `~/.local/bin`, renders the plist with this Mac's tailnet
address and provider executables, and (re)starts the agent. Logs:
`~/Library/Application Support/concierge/logs/concierge.{log,err}`. Check:

```sh
launchctl print gui/$(id -u)/com.tejasdc.concierge | grep -E 'state|pid'
curl -s --unix-socket "$HOME/Library/Application Support/concierge/requests.sock" http://localhost/sessions/v1/status
curl -s -H "Authorization: Bearer $(cat "$HOME/Library/Application Support/concierge/peer.token")" http://100.90.183.122:8788/sessions/v1/peers
```

### Google sessions on the Mac

Install Google's supported Antigravity CLI as this Mac user with its official
installer. A local `agy models` confirms whether this machine is signed in; if it
asks for sign-in, `agy` opens Google's own approval in the Mac browser. The
server's credential is never moved here. CodexBar's Antigravity provider reads
this same local CLI for the Gemini five-hour and weekly allowance while its
desktop app is closed.

The normal Mac updater installs the sanitized account status-line hook beside
the local CLI. It stores only Google account email and plan under this Mac's
Concierge state directory, so a quota reading is attributed to the account
whose allowance the Mac will spend. An unrelated pre-existing status-line
command makes installation fail rather than overwriting it. The owner reads
its own local CLI quota and can start an explicit `google` session for a Mac-only
project after sign-in; a server Google session still runs against server files.
This local route is independent of the server release gate, although the Mac
must install a revision compatible with its peer before activation.

Projects are every `~/workspace/<dir>` with `.git` and `AGENTS.md`, plus every folder
directly inside an Obsidian vault that has its own `AGENTS.md` (the vault is a workspace
child or grandchild holding `.obsidian`, so `~/workspace/obsidian-vault/journalmaxx/blogs` here). There is no Inbox,
capture ingress or deployment pipeline on the Mac; `GET /sessions/v1/inbox` answers 503 there.

### Codex on the Mac

Codex runs the way remote-box runs it (`systemd/concierge-bot.service` `ExecStartPre`):
the managed standalone package `~/.codex/packages/standalone/current/codex` started with
`codex app-server daemon start` (backend `pid`, control socket
`~/.codex/app-server-control/app-server-control.sock`). The package comes from Codex's own
installer, `curl -fsSL https://chatgpt.com/codex/install.sh | sh`; the installer refuses to
start the daemon without it. `install-mac.sh` starts it and warns when
`codex app-server daemon version` does not report `running`.
Before that start, the installer preserves the current user's other Codex daemon settings
while setting the native `updater.autoUpdateEnabled` preference to `false`. It does this
before its separate sudo step for machine-wide agent hooks, so root's Codex home is not
mistaken for the Mac user's. Missing settings are created privately; malformed settings
stop the install rather than being replaced. Re-running the installer is a no-op for an
already-disabled setting and does not restart a running App Server. The built-in updater
is not a substitute for the admission-gated maintenance procedure in
[Codex App Server Lifecycle](CODEX-APP-SERVER.md).

The daemon keeps the open-file limit of the process that started it. An updater loop started
before the native preference was installed retains its own limit and must be stopped by exact
PID after confirming its identity; the installer does not signal it or the App Server.
launchd's default is 256, and the App Server
holds roughly eleven files for every Codex conversation it has open (a rollout, a writer lock and
two helper processes' pipes), which Concierge's observer opens for every Codex session. On
2026-09-25 the Mac's daemon, started by the unattended update job, reached 256 at about twenty
conversations and new Codex sessions failed with `Too many open files (os error 24)`.
`install-mac.sh` now raises the limit to 65536 before `daemon start`, as the box's unit sets
`LimitNOFILE`. `daemon start` leaves a running daemon alone, so a daemon started with the low
limit is replaced by hand from a shell with the raised limit, when no Codex turn is running:
`ulimit -n 65536; codex app-server daemon stop`, stop any old `daemon pid-update-loop` process
by exact PID, then `codex app-server daemon start` under the disabled-updater setting.
More than 256 open files on the
App Server (`lsof -p <pid> | wc -l`) proves the new limit took.

The `~/.codex` sync job (`rsync-workspace-icloud`) must exclude `app-server-daemon/`,
`app-server-control/` and `packages/`: on 2026-09-18 the box's Linux package and pid/lock
files had been mirrored onto the Mac, which made `codex` unrunnable there and the daemon
believe it was already running. The excludes are in `sync-remote.yaml`; the mirrored
files were moved to `~/.codex/synced-linux-state.stale-20260918/`.

## Paced starts, shared Playwright and memory evidence on the Mac

`scripts/install-mac.sh` also installs, before restarting Concierge: a pinned `@playwright/mcp` under
`$STATE/playwright-mcp` run by its own launchd job `com.tejasdc.concierge-playwright` (loopback `:8931`,
`--isolated --headless`), and sets `CONCIERGE_SHARED_PLAYWRIGHT_URL` for Concierge only once the server answers. Claude
sessions Concierge launches then add that server with `--mcp-config` and turn the per-session
`playwright@claude-plugins-official` plugin off in their `--settings` (`claudeAgentSettings` in `bot/src/claude-code.ts`);
sessions started from elsewhere on the Mac keep the plugin. **It is not a working capability on the Mac:** the Mac's browser guard (`bot/src/mac-surface-policy.ts`) refuses every tool whose name contains `playwright`, because direct agent browser control of Tejas's Mac is refused on purpose (use the server's browser, or the isolated Mac browser after a recorded server failure). Observed 2026-11-12: a marked session connected to the shared server, saw `mcp__playwright__browser_navigate` and was refused. The shared server exists only so the idle per-session copies (90-130 MB each) are gone; do not read it as a way to automate a browser on the Mac. The memory-pressure level the start gate and crowding read is refreshed asynchronously every five seconds and never read synchronously on the owner's event loop. The same environment sets the start pace (3 per 120 s, jitter
30 s; see [turn lifecycle](../architecture/TURN-LIFECYCLE.md#paced-starts)). On macOS the freeze records
(`owner_unresponsive`, `owner_task_blocked`, `owner_task_still_blocked`) carry `mem_pressure_level`, `swap_used_mb`,
`owner_compressed_mb` and `pageins_since_previous` from a sampler off the blocked path (`bot/src/mac-memory-evidence.ts`).
The same environment sets the crowding thresholds for the agents' snooze offer (`CONCIERGE_CROWD_SESSIONS=10`, load factor 2).
Plan: [2026-11-12](../plans/2026-11-12-mac-held-work-pacing.md).

## Durable project setup

The project lists can differ deliberately. `router-actions.sh projects new` runs on the
server, creates a private GitHub project there, and retains an order for the Mac;
`projects share` asks a named peer to set up an existing pushed project. Neither command
mirrors the whole workspace. `projects status` reads the retained order locally.

`project.setup` is a typed durable operation beside session requests on the authenticated
peer listener. Its body contains only order ID, operation kind, project name, origin
identity and the organizer's accepted grouping folder, if any: one plain folder or the lab's
`agent-ecology/expertise` nesting. The nested group also requires the registered lab parent
and its `/expertise/` ignore rule on the receiving machine. Every new order waits as
needing an update until the peer advertises the applicable placement contract, so an older peer never
places a grouped project at the top of its workspace. A project the receiver already holds
in the other placement is reported present and left where it is. The receiver builds the fixed `tejasdc` HTTPS URL and local workspace destination.
It clones with an argument list, disabled hooks, submodules, non-HTTPS transports, LFS
smudge and fsmonitor, into hidden `.project-setup` storage and moves the completed checkout
into place last. The clone runs outside the owner's event loop, one at a time per order. The
hook switch is given on the command line only, never saved into the new checkout, so the
machine's pushed-history guard still applies there. The receiving machine only links `notes/`
to its vault's project folder; the creating machine writes those files, and Obsidian Sync
brings them, so both machines never write the same notes. An existing folder is never replaced. A matching project returns
`already_present`; a conflict returns `refused`.

The existing peer wake timer retries about every 7½–12½ minutes while work is owed (the
peer-request policy's ten-minute cap with 25% jitter); authenticated peer
contact also wakes it immediately. The receiver pushes a terminal outcome, and the sender
pulls the same outcome on every wake. `GET /sessions/v1/status` advertises
`operations:["project.setup"]`; an older peer parks an order as `needs_update`, raises one
service notice and is rechecked on every wake (peer contact or the peer timer), so it proceeds as soon as the peer advertises the operation. A still waiting order raises one notice at 24 hours.
Only refusal, permanent failure, needs-update or that wait notifies Tejas; an agent's
outcome returns to its asking session. The Mac has no local Inbox, so it retains an
undelivered project notice in its ledger and forwards it over the same authenticated
peer link to the cloud owner's existing provider-free Inbox notice path. That notice is
retried on the same peer timer until the cloud owner confirms receipt.

To investigate one project, start with `router-actions.sh projects status <name>` on the
machine that created or shared it. The owner ledger retains the order, state, result and
creation time in `project_setup_orders`; local creations are recorded in
`project_creations` and the consultation reservation in `project_placement_receipts`;
the peer retains its received order and outcome in
`project_setup_receipts`. A terminal order with an undelivered agent return or notice
remains on the same wake timer. Service logs on
each machine record `project_created`, `project_setup_order_recorded`,
`project_setup_received`, `project_setup_order_settled`, and waiting delivery/notice
events with the order ID. They contain no purpose text, notice body or credentials.
The ledger and existing journal retention follow that host's normal backup and logging
policy; the order has no expiry. A result is proof of that peer's recorded checkout or
refusal, while `recorded` and `delivered` remain waiting states.

## Provider accounts on either instance

Thinkering's Provider accounts surface covers both machines. It shows one section per
instance — which account Claude Code and Codex are signed in as there, that account's usage,
and the named credential snapshots saved on that host — and starts a sign-in, finishes one
with a pasted code, saves an account or switches to a saved one, for whichever instance he
picks. He does all of it from his phone; neither machine's screen is involved.

The owner routes this by the `machine` field on its auth routes (see the wire contract). A
call for the peer is forwarded over the existing peer channel to the peer's identical route,
and the login process runs there, under the peer's own Concierge. That is the boundary:
each instance writes only its own credentials, and a credential change is still one
operation with its activation on the machine it happened on. Nothing here copies a
credential between machines.

A peer that is not answering is shown as not answering, with its reason, beside the machine
that is. The surface never hides a machine and never fails wholesale because one is down.

**Never diagnose the Mac's Claude sign-in over SSH.** macOS keeps Claude Code's credentials
in the login Keychain (service `Claude Code-credentials`), and that Keychain is readable only
inside Tejas's GUI session. At one moment on 2026-09-22 the same binary reported
`loggedIn: false` over SSH and the real account (`Claude Max`) under the launchd agent. SSH
will tell you the Mac is signed out when it is signed in. Ask the Mac's own Concierge —
`GET /sessions/v1/auth/providers?machine=mac` — which runs in that GUI session and sees the
truth. The same fact is why a sign-in started there can write the Keychain without anything
appearing on his screen.

The same applies to code: on the Mac no Claude account folder has a `.credentials.json`.
Every check that a folder holds a login asks the file first and then whether the folder's
Keychain item exists (never reading the secret). On 2026-11-20 the account-home lookup read
only the file, found no Claude account on the Mac, and failed every Mac Claude turn as
"Every available Claude account is out of room"; the server showed those requests as "could
not receive". A run the Mac received but could not start now reports its own reason.

## Token rotation

1. `openssl rand -hex 32 > ~/Library/Application\ Support/concierge/peer.token` on the Mac.
2. Copy the same bytes to remote-box `/etc/concierge/peer.token` (mode 0600, root).
3. Restart both instances (`launchctl kickstart -k gui/$(id -u)/com.tejasdc.concierge`;
   `systemctl restart concierge-bot`) and Thinkering, which reads the same file.

Nothing caches the token across restarts. A mismatch shows as `PEER_UNAUTHORIZED` in
`sessions peers` and in Thinkering's owner status; the token is never logged.

## How agents reach the other instance

`router-actions.sh sessions peers` lists configured peers with live reachability.
`sessions projects --peer mac`, `sessions search --peer mac` and
`sessions ask --peer mac …` create or address a session on the peer; the request keeps
its return obligation on the asking instance and the answer arrives through the same
service-return path as a local reply. On the peer, the recipient replies with the
ordinary `sessions reply <request-id>`; the reply is forwarded to the origin and retried
until it lands. Details: `bot/src/session-peers.ts`, tables `session_peer_requests`,
`session_peer_events` (origin) and `session_peer_deliveries`, `session_peer_replies`
(target). The [router runbook](ROUTER-ACTIONS.md) has the CLI.

ChatGPT runs only where thnkr.ing's signed-in Chrome is: the server, the one instance with
`CONCIERGE_SESSION_CAPABILITY_SOCKET`. A `sessions ask --provider chatgpt` on the Mac therefore
becomes a peer ask to the server (`chatGptHost` in `session-peers.ts`); the chat is created there and
its answer returns to the Mac agent like any peer reply, queued if the server is briefly unreachable.
Before 2026-10-15 the Mac created the chat locally and every one failed at once with "chatgpt start
unavailable".

### Commits a Mac session makes on the server

Every native agent turn carries `CONCIERGE_COMMIT_SESSION` (thnkr.ing's name for the session:
`concierge:<n>` on the server, `mac:<n>` on the Mac) and `CONCIERGE_COMMIT_INPUT`. thnkr.ing's
commit hook resolves the session’s current running accepted input through `sessions commit-identity`, replacing any hand-written trailer. The exported input is a transport hint, never current-turn authority: resumed provider shells can retain an earlier value. A server commit naming a Mac session asks that Mac’s live owner for its current input over the existing authenticated peer channel. Missing, ambiguous or unavailable running-turn evidence refuses the commit instead of stamping an older request. Mac agents often commit in a server
checkout over `ssh remote-box`; the Mac's SSH configuration sends both variables
(`SendEnv CONCIERGE_COMMIT_*`) and the server's `sshd` accepts exactly those names
(remote-box `config/sshd/60-concierge-commit-identity.conf`). Before 2026-11-12 nothing crossed
SSH, so the hook kept the agent's hand-written `concierge:351`, the Mac's local name for its own
session, and every later thnkr.ing release failed its identity seal.

### Opening a link on his Mac without a session

`router-actions.sh sessions open <link> <source-flags> --action-id A` (optionally
`--on <machine>`, default `mac`, and `--browser chrome|safari|default`, default Chrome) opens a
link in his browser on the Mac only when the current accepted input is Tejas's direct request
to open that link. The command refuses agent-authored requests and verification. It is an order between the two Concierges, not an agent
session: on 2026-10-11 a server agent started two Mac sessions ("Open TypeSafe API key form in
Mac Chrome") only to run `open` on a credential form, and both appeared in his session list.

How it runs (`bot/src/peer-links.ts`): the asking machine records the order in its ledger
(`peer_link_opens`, identity from the source input and action ID) and posts it to the peer's
`POST /sessions/v1/peers/links`. The Mac's Concierge runs `/usr/bin/open -a "Google Chrome"
<link>` (LaunchServices; no Accessibility, Apple Events or clicking), keeps one receipt per order
(`peer_link_receipts`) so a retry never opens a second tab, and answers opened or failed. A
sleeping Mac leaves the order queued; the command says so, the peer retry timer and the Mac's
next contact retry it, and the asking session receives one service result when it opens or,
after a day, expires (a day covers a laptop closed overnight; anything older would appear out
of context). Logs name only the site, because a link can carry a one-time token. A Mac without
this route answers 404 and the order waits for its update the same way.

### Speech-to-text on the Mac

A Mac on macOS 26 or later transcribes recordings with Apple's on-device SpeechTranscriber.
`install-mac.sh` compiles `bot/native/apple-speech-server.swift` into the state directory's
`speech/` with `swiftc` (Xcode Command Line Tools) when its source changes, and runs it once so
the locale's speech assets are installed before the first dictation (`CONCIERGE_SPEECH_LOCALE`,
default `en-US`). Browser recordings also need `ffmpeg` (`brew install ffmpeg`); the installer
warns when either is missing. The Mac speech listener runs as its own launchd job,
`com.tejasdc.concierge-speech`, through the installed signed agent-host app. It starts the
Apple engine and keeps it ready (~21 MB); file transcription asks for no Speech permission.
An unrelated Concierge update leaves this job and an active recording alone. The installer
restarts it only if its own code, engine or certificate changed. Its logs are in the same state
directory as Concierge, under `logs/speech.log` and `logs/speech.err`; `launchctl print
gui/$(id -u)/com.tejasdc.concierge-speech` shows the job. A speech-service change can interrupt
one recording, whose retained audio remains the server transcription fallback. On a Mac-only
owner, retained-file fallback starts a coordinator-local engine on demand.
On older macOS the Mac keeps recordings and says it cannot transcribe them.

Dictating in Thinkering in a browser on the Mac never goes through the box for its words. The
page sends each two-second piece to this Mac's speech service on 127.0.0.1 as it is recorded, Apple's
engine transcribes it as it arrives, and stopping waits only for the last moments (about
0.1–0.2 s after stop, even for a four-minute recording, measured September 21, 2026).

Ambient canvas voice reads finalized words during recording with a retained-segment cursor.
The Mac helper keeps final segments until the local recording ends; reading them does not
consume them, so a browser retry starts from the last segment saved to its device command
outbox. Finish returns every final segment for the caller to select the unsaved tail. The
browser sends only saved words to the canvas agent on the server. This Mac listener streams
through ffmpeg and Apple's engine without creating a recording file.

The same loopback listener carries only the native ⌃Space helper's foreground-capture state so
an already-open thnkr.ing page can route its one microphone stream without restarting capture.
The helper sends `POST /capture/v1/state` with `{active, captureId, leaseMs, sentAt}` and no
`Origin`; an Origin-bearing write is refused so a web page cannot claim native capture. It renews
an active claim about every two seconds with a five-second lease and sends an inactive state when
it stops. The listener accepts only a matching stop and ignores an update older than the last
accepted helper timestamp. If the helper exits or sleeps, the lease expires and publishes the
inactive state automatically. No audio or recognized words enter this state.

An allowed browser origin reads the current `{version, revision, active, captureId, expiresAt}` at
`GET /capture/v1/status` or subscribes at `GET /capture/v1/events`. The event stream sends the
current state immediately, sends a new revision when a heartbeat extends the lease or capture
changes, and sends the current state again after reconnect. `expiresAt` is the helper's epoch
millisecond deadline while active and `null` while inactive, so a page can fail closed even if its
event stream disconnects. Both browser routes retain the speech listener's existing origin and private
network CORS checks; the native write remains loopback-only because the listener itself binds only
to `127.0.0.1` or `localhost`.

- **Safari** uses `https://127.0.0.1:8791`. WebKit 26 blocks an https page's requests to plain
  http loopback, and no Safari setting changes that. `install-mac.sh` creates a certificate for
  127.0.0.1/localhost only (`speech/tls/` in the state directory, 800 days, renewed a month
  before expiry) and, at the end of the install, macOS asks once for his password to trust it.
  Declined, Safari keeps server transcription until the installer runs again.
- **Chrome** uses either address after he allows its one-time local-network prompt for thnkr.ing.
- The journal shows `live_speech_probe` (with the scheme and browser) when a page checks, and
  `live_audio_transcribed` with `after_stop_ms`. `CONCIERGE_SPEECH_LISTEN` moves the http port
  (loopback only; https is the next port) and `CONCIERGE_SPEECH_ORIGINS` lists the pages served.

When the page could not produce the words (refused, asleep, failed), the owner that holds the
recording transcribes it with its own engine: the box's Parakeet, or Apple's on a Mac-only
installation. Recordings are never relayed between machines to be transcribed.

## Permission prompts on the Mac

The general rules — identity is permission, ask as yourself, ask at the moment of need, never
request what the feature does not need — belong to the `macos-identity-and-permissions` skill,
which also holds the incidents that produced them. This section is the Concierge-specific
delta: what this host is, and what it has been granted.

macOS names whatever program asks for a permission, so while launchd ran bun directly every
folder and Accessibility prompt said "bun" (Tejas, 2026-09-20). launchd now starts a small
signed app, `thnkr.ing.app` in the state directory's `app/`, whose only job is to start bun
and wait. Prompts name the app, and the service and every agent it starts count as it.
Tejas chose this on 2026-09-21 and grants the app Full Disk Access once.

- **Identity.** The app's bundle identifier `com.tejasdc.agent-host` and its signing key are
  its permanent identity. The key is a dedicated local signing identity created once in
  `signing/` in the state directory, and nothing else uses it. macOS keeps an approval as
  long as the identifier and that key match (Apple's designated-requirement rule), so the
  display name can change (`CONCIERGE_MAC_APP_NAME`) and the launcher can be rebuilt
  without another approval. Deleting `signing/` or changing the identifier means
  approving again.
- **Names he sees.** The bundle's display name and its executable are both the display name,
  and both launchd jobs carry `AssociatedBundleIdentifiers`, so background-activity notices,
  Login Items and Privacy settings show the app, never `agent-host` or `bash`. Neither the
  executable's file name nor the display name is part of the designated requirement.
- **Builds.** `scripts/build-mac-agent-host.sh` rebuilds only when the launcher source, its
  metadata or the name changes, before launchd is touched, so a failed build leaves the
  running agent alone. Updates to the service's own code never rebuild it.
- **Not covered.** The Codex app-server runs as its own daemon, so work inside Codex sessions
  still shows as "codex". The update job runs as bash; it only uses Git and the installer.
- **Accessibility.** Nothing needs it. Mac agents are told not to script other apps unless
  he asks for app control.

### Screenshots

Agents can photograph a window or a screen on the Mac. Tejas asked for this on 2026-09-22
("if the agents want to take a screenshot of the app or something on the MacBook, it should
be able to"), after an agent tried it, macOS asked, and nobody had explained what was being
asked for.

```sh
~/.local/bin/mac-screenshot status            # what macOS permits; never prompts
~/.local/bin/mac-screenshot windows [name]    # id, app, title, size of every on-screen window
~/.local/bin/mac-screenshot app Safari        # that app's largest window, and nothing else
~/.local/bin/mac-screenshot window 173        # exactly that window
~/.local/bin/mac-screenshot display           # a whole screen, only when asked for explicitly
```

Provider children do not have `~/.local/bin` on PATH, so agents call it by that absolute path.
`bot/native/mac-capture.swift`, built by `install-mac.sh` into the state directory's `capture/`.

- **What he granted.** One permission, "Screen & System Audio Recording", held by the
  agent-host app — so every agent session on this Mac can capture his screen while it is on.
  There is no narrower macOS permission: `SCContentSharingPicker` avoids the grant only by
  making a person choose the content each time, which no unattended agent can do. Narrowness
  therefore comes from what is captured, which is why the tool wants a window and treats a
  whole display as the explicit exception. For a page in Thinkering or any other web app,
  prefer the browser's own screenshot (agent-browser, Playwright): it needs nothing from him.
  He turns it off in System Settings > Privacy & Security > Screen & System Audio Recording;
  nothing here needs that switch except capture.
- **Asked at the moment of need.** Nothing requests it at startup. The helper preflights with
  `CGPreflightScreenCaptureAccess`, and only a capture that is actually wanted calls
  `CGRequestScreenCaptureAccess`, which is what shows the alert and puts the app in the
  Privacy list. There is no Info.plist purpose string and no entitlement for screen capture —
  the alert's wording is the system's — so the helper prints the sentences to relay to him
  instead, and names System Settings only for the one case where he has refused before and
  macOS will not ask again.
- **Why it sticks.** macOS decides by the *responsible* process, which is the signed app at the
  top of every agent's process tree, so the approval is recorded against
  `com.tejasdc.agent-host` and survives rebuilds of the launcher exactly as Full Disk Access
  does. Measured on 2026-09-23: he approved it at 02:36Z, 1½ hours after the agent host
  started, and a capture run at 02:55Z through five levels of child processes was permitted
  with no restart of anything. macOS 15 and later still show an occasional reminder (Apple
  settled on about monthly) for any app that captures the screen; that is Apple's nudge, not
  a lost approval, and the only exemption is the managed VNC `persistent-content-capture`
  entitlement, which Apple grants by application and a locally signed app cannot have.
- **Never `screencapture`.** Without the permission the system tool still writes a file
  containing the desktop picture and the menu bar with every window missing, so a caller
  cannot tell a refusal from a photograph of the wallpaper. ScreenCaptureKit reports the
  refusal, and `SCContentFilter(desktopIndependentWindow:)` captures one window's pixels and
  nothing else that happens to be on screen.
- **A capture is a picture of whatever is open.** `windows` also reveals every window title.
  Treat both as his private material: keep them out of logs and public artifacts, and put a
  file where the work needs it rather than leaving copies in `/tmp`.

## Out-of-band access to the Mac

Tejas approved on 2026-09-18 (Inbox, 21:47Z): remote-box agents may reach the Mac over SSH
so they can repair or update it when its Concierge is down, until the cross-machine work
settles. It uses the Mac's built-in Remote Login and one dedicated key:

- Key: `/root/.ssh/mac_ed25519` on remote-box, used only for this.
- On the Mac, `~/.ssh/authorized_keys` holds its public half prefixed with
  `from="100.118.245.110"`, so the key works only from remote-box's tailnet address.
- Use: `ssh -i /root/.ssh/mac_ed25519 -o IdentitiesOnly=yes tejasdc@100.90.183.122`.
  A non-login SSH shell lacks the user PATH: run `zsh -lc "…"` or call `~/.local/bin/claude` directly.
  For an update prefer the update job (`launchctl kickstart gui/$(id -u)/com.tejasdc.concierge-update`).
- The key grants the same access Tejas has on the laptop. It is still bound by the
  distribution rules: code changes travel through Git, never SSH edits.
- To turn it off: delete the line ending `remote-box agents -> mac` from
  `~/.ssh/authorized_keys` on the Mac (or switch off System Settings > General > Sharing >
  Remote Login, which also stops his own SSH).

## Protocol parity: what survives every hop

A request, reply, return, attention item or delivery record looks and behaves the same
whichever instance either side runs on. Tejas asked for this on 2026-09-18 after Mac
requests arrived without their sender or originating request, as raw delivery text:
"the communication protocol needs to be ... brought parity with what we had".

**Fields that must survive every hop**, and where each is resolved. These are shared
code paths, so a hop between instances goes through the same function as a local one:

| Field | Carried as | Resolved by |
| --- | --- | --- |
| Sending session | delivery `origin.sessionId` / reply `responder.sessionId` | `sessionAuthor` (`session-message-author.ts`): local ledger, else this instance's catalogue of the peer |
| Originating human request | delivery `origin.originatingHuman` | `sessionInputProvenance` → `peerDeliveryProvenance` (`session-inputs.ts`) |
| Effect scope | delivery `origin.effectScope` + `requestedEffect` | same; narrows to informational on any informational hop |
| Request ID | the shared UUID on both ledgers | `session_peer_requests` (origin) / `session_peer_deliveries` (target) |
| The sender's words | delivery `message` (the `text` field adds the provider preamble) | `acceptedInputAuthor`: message text, never the preamble or envelope |
| Reply / return / overdue kind | `session_peer_events.kind` + payload | `peerEventAuthor`: `communication` reply, result or overdue |

**Identity rule** (`bot/src/peer-identity.ts`): each instance names its own sessions
`concierge:<n>` and another's `<peer>:<n>`. The receiver names every arriving identity
with `receiveSessionFromPeer`: a plain `concierge:<n>` is the sender's own session and
becomes `<sender>:<n>`; `<receiver>:<n>` becomes `concierge:<n>`; anything else is kept.
The sender's own session fields (`origin.sessionId`, `responder.sessionId`) travel plain,
which keeps older peers working. The originating human request can name a third
instance, so the sender presents it as `<self>:<n>` (`presentSessionForPeer`).
Thinkering's federation applies the same rule towards the app. Read-time normalization
repairs rows retained before senders presented identities, so no migration is needed.

A new field that must cross machines goes into the delivery or reply body and is resolved
by one of the functions above, never by a second, peer-only projection.

## When a peer is down

- Search never goes empty: the transcript archive on remote-box
  (`/root/transcript-archive/mac-claude-projects`, `mac-codex-sessions`, pushed from the
  Mac every 5 minutes by `com.tejasdc.sync-remote`) is the primary index. An archived
  transcript that belongs to a Mac Concierge session (matched by its Claude/Codex session
  UUID against the last catalogue the Mac answered with, `session_peer_catalogue`) is shown
  as that session with `availability:{reachable:false,note}`; other Mac transcripts (paths
  under the peer's configured `paths`) are shown as archived evidence from the Mac.
- Resurrection: an `archived-only` Mac session can continue on remote-box as a distinct
  session — Thinkering's "Resurrect on Cloud" button or `sessions ask <mac/session:…>
  --resurrect`. The archived transcript (`archives` in `CONCIERGE_PEERS`) is copied into
  the provider's store here (`~/.claude/projects/<cwd-slug>/<uuid>.jsonl` or
  `~/.codex/sessions/YYYY/MM/DD/`) and the session binds the provider's native resume by
  that UUID; the project is the same folder name on this machine. The Mac's original
  session stays parked and is never merged.
- Imported Claude/Codex history with a provider-native UUID uses the same resurrection
  action but continues on the machine that owns its recorded project path. That machine
  requires the folder inside its workspace and the UUID in its own provider store, then
  binds one session to that UUID. For an imported Mac terminal conversation, turn on the
  Mac before continuing; the cloud archive alone cannot start this in-place conversation.
  If the Mac has lost its own copy of the transcript (the fashion conversation's file was
  deleted from the Mac's Claude history after August 4, 2026), the server sends the copy from
  its transcript archive once and the Mac puts it back where Claude keeps it before binding.
  A repeated action opens the same bound session. A missing folder, native transcript or
  unreachable Mac is a refusal with no new session.
- Mac asleep or offline: `sessions ask` to a Mac address or `--peer mac` is accepted with
  status `queued_offline`; the exact delivery body is retained and handed over when the Mac
  answers again (every minute while something is owed), then the request proceeds as usual
  and the requester sees a progress note. `sessions context` answers from the archived
  transcript. Requests already delivered keep their rows on both sides. A transport timeout
  defers status notifications and retained replies to the existing peer reconciliation.
  The target keeps the last acknowledged status and the original pending replies; when
  the peer answers again, it can acknowledge the current status and exact reply events.
  An unchanged queued status still checks whether the origin withdrew it. The origin's
  30-minute inspection reports the queue.
- A sleeping peer is never a notice to Tejas (his decision, September 27, 2026, after a Mac
  in his bag produced a "stopped" and a "running again" for every brief wake). The peer
  connection breaker still backs off and logs, but publishes nothing (`announce:false`).
  Status and reply delivery use that same availability check, so a sleeping peer does
  not spend either operation's retry budget or create a separate stopped-retrying notice.
  A request still waiting on the sleeping peer at its 30-minute due time gets one overdue
  note to the requesting agent, which decides whether Tejas needs to know; the request
  stays recorded and resumes by itself.
- A peer that is awake but whose Concierge is down is not asleep, and is announced. A sleeping
  machine never answers, so the connection times out; a refused connection is the machine
  itself saying nothing listens on the port. Only a refusal that has lasted three minutes sets
  `announce` on the peer breaker (an update's restart refuses for seconds, and its burst of
  in-flight refusals used to trip the breaker and file a notice for every routine update), so when the breaker stops retrying the notice goes to the repair agent (its kind is
  `retry_stopped`), which reaches Tejas only if it cannot fix it. To fix it from the server:
  `/root/workspace/agent-scripts/mac-ssh.sh 'launchctl print gui/$(id -u)/com.tejasdc.concierge'`
  (a large `runs` count with `last exit code = 1` is a crash loop) and the end of
  `~/Library/Application Support/concierge/logs/concierge.err`. On 2026-10-10 an update
  restarted the Mac's Concierge while its request gateway was finishing a graceful stop; the
  gateway and its two readers outlived it, held the read sockets, and every restart for two
  hours failed with "Read API already has a live listener" while he used the Mac. Killing those
  leftovers (`kill -9`, they ignore a plain stop) restored it at once. The gateway and readers
  now exit by a deadline once a stop begins and within five seconds of losing their parent on
  any platform (`exit-with-parent.ts`), because macOS has no parent-death signal.
- A peer request whose work ended without a final reply stays open. The peer's stalled
  status or the due-time inspection sends one notice to the requester, without guessing
  an answer from the worker's turn text or silence. An explicit final from that worker
  still settles the request and returns across machines; cancellation and execution
  failure retain their own terminal effects. Nothing is re-run.
- remote-box down: the Mac keeps running its own sessions; replies to cloud requests stay
  `pending` and forward when the box answers.
- Neither side ever replays a provider effect for the other.
