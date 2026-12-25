# Deployment and autonomous repair

`origin/main` is the desired deployment state. Code moves through GitHub; never
copy or edit project files on the service peer. A signed GitHub `push` webhook
for `tejasdc/slack-concierge` `main` advances one durable desired-state record,
and the event-driven worker creates at most one active deployment run when that
commit differs from the immutable last-known-good release, once merges have
settled (see [ordinary delivery](#ordinary-delivery)). The detached runner
waits for active provider and capture work (not for runs that carry on through a
restart: hosted Claude runs, shared Codex turns and ChatGPT requests, see
[execution host](../architecture/EXECUTION-HOST.md)), fetches the recorded pushed commit
into `/var/lib/slack-concierge-deployment/source`, installs the frozen dependency
graph, activates an immutable candidate, restarts Concierge, and proves the
exact runtime before success. Descendant pushes accepted before the durable
activation intent advance that same run's target. If its prepared candidate is
then stale, the runner fetches and rebuilds the new head under the same drain
gate before activating; only pushes accepted after activation intent need a
later run. The waiting update's notes cover the full current target range.
Only the deployment system writes that source.
Its readers create it when it is missing, with the same `git clone --no-checkout`
of `CONCIERGE_DEPLOY_ORIGIN` that `deploy.sh` makes: the bot's minute-by-minute
check for a new version (`ensureDeploymentSource` in `deployment-source.ts`) and the
push handler, as well as `deploy.sh`. The bot's check runs first on a fresh box or
after a restart before any update, and on September 24, 2026, when only `deploy.sh`
created the folder, that check failed every minute (`automatic_deployment_request_failed`)
and could never ask for the update that would have created it. A path that exists
without its own Git repository is refused, never overwritten.
The agent checkout under `/root/workspace` is never an update input. A terminally
failed candidate stays blocked until a later signed push advances the desired
state or the existing repair owner resolves it. There is no checkout cleanliness
poll or automatic retry based on agent work in a shared checkout.
Startup resumes accepted work and compares the fetched main head with desired
state, so a push missed while Concierge was offline can start an update.

`node_modules` is always an untracked local installation, whether it is a directory
or a worktree symlink. The repository ignore rule deliberately has no trailing slash
so `git add` excludes both forms. A committed worktree link points outside the
deployment-owned source and makes the frozen production install fail before a
candidate can be built.

`bot/scripts/deploy.sh` remains the operator-only forced rollout and recovery
entrypoint. Ordinary agents do not invoke it or register deployment requests.
In an operator-controlled offline rollout, it stops a still-running old owner
before activating the candidate. This prevents an unresponsive owner from
holding the ledger writer while the controller records the activation. The
provider drain is already held at this point; the candidate starts through the
normal release sequence after activation.

The candidate-owned presentation check writes bounded step and reader markers to stderr.
Even an older installed controller that retains only stderr can show the last marker;
the updated controller also retains stdout and process status. The markers name only
checks, never private content. A fresh run of the same isolated check passing does not
establish why an earlier candidate timed out; compare its last marker with the host's
resources before changing the gate's deadline or candidate behavior.

The serving coordinator records the start and elapsed time of each request-surface stop during
SIGTERM. For a long `verifying` interval, compare `service_drain_surface_stopping` and
`service_drain_surface_stopped` in `concierge-bot.service`'s journal with the deployment run's
`verifying` and `releasing` events. A release can wait for active provider work while the old
service is still serving; the duration of the whole release is not the duration of the restart.
When the server owner stops, peer request status and reply reads are canceled before it waits
for its request workers. The exact request and reply identities remain in its ledger for the
next owner to reconcile; a peer admission POST is never canceled on the assumption that it did
not arrive. This keeps a sleeping Mac from holding Concierge's server shutdown through the
peer read deadline. The foreground request gateway still becomes unavailable at stop start,
so compare that timestamp with the final request-surface stop marker to measure the actual gap.

The stable controller launcher resolves its control artifact once for each invocation.
The installed `launch` and `control` commands are small executable dispatchers, without
a release's subcommand vocabulary. Each invokes Bash on the corresponding sealed shell
launcher beneath the atomic `control` pointer. This supports existing sealed launchers
whose files are read-only but not executable. Control promotion, explicit control recovery,
and full rollback therefore expose the matching command immediately; an application-only
rollback deliberately retains the selected controller. Already-running invocations keep
their pinned helpers. A controller selection verifies the complete digest-named artifact,
its read-only seal and both launcher entries before changing either the stable dispatchers
or the pointer. Runtime installation uses that verified selection, ignoring the invoking
runner's older control-root environment, and refuses a missing controller instead of
copying from a mutable checkout. The historical first cutover installs its Bun runtime
after preparing and selecting the sealed controller, before changing the service unit.
The service's file-only pre-start command installs these dispatchers from the sealed
current release manager before the existing recovery command. It verifies the selected
controller and does not open the ledger or copy Bun. This is necessary on the first
correcting update: its deployment runner still uses the previous manager, which cannot
install the new dispatchers at promotion. The old runner's ordinary control-pointer
promotion then changes the already-installed dispatchers' destination. A failed startup
retains the prior controller and its matching command vocabulary.
This pre-start is conditional on a sealed capability marker next to that manager.
Restored older artifacts lack the marker and skip the unsupported installer command;
the invariant dispatchers already on disk continue following the retained controller.
Old-commit preparation omits the marker when that source predates it.
Run `bun bot/scripts/installed-control-command-fixture.ts` for disposable forward,
rollback, control-recovery and refused-publication acceptance; no cache workload or
real systemd operation is part of that fixture.
Prepared candidates move into an unpublished `.preparing-<uuid>` sibling beneath
the releases directory while writable, are sealed there, then become their digest
name through a same-parent atomic rename. Linux requires directory write permission
for a cross-parent move; sealing first made an ordinary-owner preparation fail and
its staging cleanup mask that failure. Publication still exposes only sealed
digest-named artifacts. A failure after the sibling move retains that unpublished
candidate for inspection; it cannot pass digest-path verification or activation and
is not automatically pruned as a published release.
Restoring or promoting the control pointer cannot switch a running deployment's helper
programs midway through the run; the following invocation takes the new artifact.
Normal rollout restores use `restore-lkg --keep-control`: they restore the application while
retaining the runner's verified controller for startup recovery too. Promotion advances that
controller only after health succeeds. Explicit `restore-lkg` without the flag still restores
both pointers for its documented recovery use.

Release publication follows the actual serving application's capability, independently of
the selected controller. The controller reads `/supervisor/ping`, matches its release to the
verified current application, reads `/internal/deployment-release-capabilities`, and confirms
the same serving process again. A capable application publishes pointers in its own serialized
request turn. The retained application's exact `404` / `Unknown request API route.` response
selects the existing stopped-owner lane; transport errors, other errors, or changed/unproven
identity refuse publication rather than falling back. The legacy application's receiver is
exercised unchanged by `release-application-compatibility.ts`, including the ordinary
predeployment restore and old-application/new-controller hybrid promotion.

Before offline publication, deployment stops the owner and `require-stopped` positively
checks the loaded unit's inactive/failed state, dead/failed substate, zero main/control PIDs,
and absence of a pending job. This also applies when a candidate is active but fails functional
health, interrupted-deployment repair, and control-recovery activation/restoration. Admission
drains remain held through pointer publication and promotion. A successful owner start or
restart clears inherited offline mode, so later live reads and mutations use the serving
owner. Legacy predeployment restore restarts and proves the restored application's own
identity before preparation continues; candidate activation stays stopped until migration.
The release fixture substitutes systemd and functional-health effects and uses disposable
ledgers, real sealed artifacts, the real release CLI, and both actual receiver generations;
it establishes source integration rather than installed service behavior.

The production native request owner starts serving independently of the retired Slack
Socket Mode connection. Slack's WebSocket can remain in its own connection attempt or
fail its TLS handshake without preventing the owner socket, capture intake, or queued
work from starting. The Slack sandbox still waits for its socket as its acceptance
condition. This separation was required when a failed Slack TLS handshake on October
10 held native startup in `slack_connection` and left the owner sockets absent while
accepted work waited. The application retains and logs the Slack connection outcome;
it does not discard historical Slack work.

## Coordinated responsiveness release: dependency order

The responsiveness candidate spans remote-box, Concierge, Thinkering and the Mac. Prepare and
review the complete set before starting activation; record the exact pushed revisions and sealed
Thinkering build in one release receipt. These are dependency checkpoints within one delivery,
not separately completed features or permission to stop after a partial activation.

Activate in this order, through the existing owners:

1. **remote-box on the server.** Use its normal `scripts/deploy.sh` channel. Confirm the installed
   resource collector, monitor output, supervisor service/path/timer and alert forwarding belong
   to the intended revision. This puts the outside observer and recovery owner in place before
   changing the application it must observe. See remote-box's `README.md` “Work-flow supervisor”
   and `docs/observability.md` “Concierge responsiveness”.
2. **Concierge on the server.** Publish its reviewed main revision and let the existing desired-state
   deployment worker perform candidate checks, activation and exact-runtime health. Do not run the
   forced operator rollout from an ordinary agent or bypass its gates. Verify the installed revision,
   independent command ingress, prepared readers and one retained-command acceptance through the
   existing marked test entrance. An accepted push or built candidate is not this checkpoint.
3. **Thinkering on the server.** Use its existing prepare/build/seal/activate procedure and release
   lock in [Thinkering's deployment runbook](https://github.com/tejasdc/thinkering/blob/main/docs/runbooks/deployment.md).
   Activate only after step 2 serves the required prepared APIs and command custody contract.
   Check the exact installed build, reopen a retained conversation and exercise sending/cancellation
   through the approved marked entrance. The old browser bundle still calls retired whole-list
   routes; its generic load errors are not evidence of new-bundle behavior. Verify the updated bundle.
4. **Concierge and speech on the Mac.** Coordinate with the Mac update owner before publishing the
   shared Concierge main revision: its existing fifteen-minute automatic updater also follows main,
   so it must not activate ahead of steps 1–3. This order is an operational prerequisite, not enforced
   by a cross-repository release barrier. Then use the separate launchd update job described in
   [peer installation](PEER-INSTANCES.md#install-or-update-the-mac-instance), preserving its work/drain
   and host-adoption checks. Never run a restart from the service's own child process. Verify the
   actual installed Mac revision, both directions of bounded peer catalogue discovery, an addressed
   return, and the Mac browser's local speech probe through its real TLS/permission path.

During the server/Mac version gap, the new server's prepared catalogue request can meet an old
Mac 404, while an old Mac's whole-catalogue request meets the new server's 410. Remembered rows
are explicitly stale evidence, not proof that peer discovery, reply targets or search are current.
If the Mac is unavailable, retain this as an unfinished release checkpoint; do not claim the whole
delivery complete or erase the gap with a new fallback API. Do not change automatic-update
cadence, drain policy or feature behavior to manufacture a passing checkpoint.

On a failed activation, use that owner's established rollback/repair path and preserve its receipt.
Do not continue a dependent activation on an unverified predecessor. Finish the release receipt
only after all four installed revisions and the real cross-machine checks are recorded; source
integration and isolated fixtures alone do not establish activation.

The runner creates the deployment source from the fixed GitHub origin on its first
run, verifies its origin on later runs, fetches `main`, checks that the recorded
desired commit belongs to pushed `main`, and checks out that exact SHA. The
immutable release bundles the router commands, service-failure and key-change
notices, and the native continuation command, alongside the
Claude and Codex hooks; the installed launchers run those bundles from `current`, not
source files in an agent checkout. The service working directory is the installed
release. Git history and deployment repair read the deployment-owned source.
The old shared-checkout preservation events remain historical records only.

Release retention: after a promoted update records success, the promoted release's
`release-manager.js prune` removes old sealed releases at low priority. It keeps
`current`, `control`, what the ledger names through the serving owner (the
last-known-good and the host scripts of executions not yet released), the twenty newest
releases by preparation time, and every release a live process (command line,
environment, working directory, open files, maps) or a systemd unit file names, because
agent execution hosts keep running from the release that launched them. It refuses to run
without the serving owner, control recovery does not prune, and a failed prune never fails
the update; the next one retries. Before this, every update's release stayed forever (767
releases, 9.8 GB, on 2026-11-04).

The Codex worktree guard still refuses writable delegated work in the canonical
agent checkout and continues to protect concurrent agents.

The repair architecture is documented in
[trusted-root deployment repair](../architecture/DEPLOYMENT-REPAIR.md).

## Normal operation

For a broken repair controller, use the explicit recovery procedure below;
restarting the same unit or pushing source alone still executes old control.

## Recovering the repair controller

Use only with explicit operator authorization and an exact contained incident.
Stop its `concierge-deployment-repair@<incident>.service` first and preserve its
worktree/logs. From a clean task worktree at the independently reviewed commit,
integrated into `origin/main`, run the existing migration command before loading
the corrected state module; it backs up the database and checks integrity.
Set `CONCIERGE_STATE_DIR` to the service state directory for both commands.

The September 15 registry-loss incident is exceptional: the prohibited repair
test deleted all deployment runs/releases/incidents but retained newer sessions
and a signed desired SHA. Do not restore the whole database, import the stale
`e030ac1e` updating row, invent incident fields, or fabricate `SHIP` for the
retained `NO_SHIP` result. Preserve the WAL-inclusive post-loss backup and its
forensic copies. Use the exact earlier integrity-clean backup containing the
successful LKG (`f6f14fa6` / `a2e4b9f6`) after matching its manifest, installed
`current`/`control` pointers and health evidence. Prepare an operator-exception
JSON file recording actual human authority, not a review attestation:

```json
{
  "kind": "human_authorized_registry_loss_control_recovery",
  "human_scope": "fix_the_pipeline_and_native_inbox",
  "no_tests_input": "1789490492.818709",
  "review_policy_superseded_input": "1789490293.092859",
  "previous_review_verdict": "NO_SHIP",
  "control_commit": "<exact-origin-main-SHA-after-control-fix>",
  "registry_backup_digest": "<sha256-of-clean-pre-loss-backup>",
  "lkg_artifact_digest": "a2e4b9f6c468c92ed635baa95a5ab2c73dec44c1299c83779a56441b6f5bb1f5",
  "prior_incident_id": "84934ba3-a60c-4b08-93d6-7ea4e71eaebe",
  "failure": {
    "run_id": "e030ac1e-c4ff-44f3-89cd-39111ffbecda",
    "failed_commit": "b49c8e16d3902aaeccc9b378860070daa98370fd",
    "candidate_runtime_sha": "b49c8e16d3902aaeccc9b378860070daa98370fd",
    "candidate_service_invocation_id": "d39ae89711b34fe7af1040c1fb71f66c",
    "failed_control_stage": "deploy-state.js initializeRouterSearchIndex: view router_search_sources already exists"
  },
  "rollback": {
    "runtime_sha": "3ca992d287640bdc0307c3967c99ce18fb56a999",
    "service_invocation_id": "83b075f900ce450998b3aae1a7c5f4c7"
  }
}
```

After integrating the exact corrected source into `origin/main`, invoke from
that clean worktree with the earlier backup and exception file:

```bash
CONCIERGE_STATE_DIR=/root/.local/state/concierge bun bot/scripts/release-manager.ts recovery-start \
  --incident-id 84934ba3-a60c-4b08-93d6-7ea4e71eaebe \
  --source-root "$PWD" --control-commit <exact-origin-main-SHA> \
  --registry-backup /root/.local/state/concierge/backups/state.pre-deployment-repair.1789514253054.db \
  --operator-exception <absolute-operator-exception.json>
```

The entrypoint verifies source and prior repair-unit quiescence, builds an
immutable hybrid with the healthy application commit and corrected control,
then atomically imports only the LKG run/release and reserves its active
control run. Thus the existing worker cannot start old control against the
newer desired SHA in the interval after import. The receipt `handoff_accepted`
only proves detached enrollment. End the provider turn; the existing detached
unit proves health and promotes control before ordinary desired-state rollout.
Retain the exception bytes and digest alongside the backups and historic logs.
If it fails, reenter only its recorded `--run-id`; never trigger a second runner.

### Self-verification controller recovery

Symptom: every deploy fails with `Deployment state migration failed: No verified immutable
last-known-good release was available for rollback.`, the unit log says `no verified immutable
last-known-good release exists`, and running the LKG's own
`control/release-manager.js lkg` reports `Release artifact file set is invalid`. The control
rejects its own release, so no push can fix it; no repair incident exists because deploy stops
before activation. See "Artifact contents" in
[deployment repair](../architecture/DEPLOYMENT-REPAIR.md).

Use only with explicit human authorization. Integrate the corrected source into
`origin/main`, then from a clean task worktree at exactly that commit write an exception file:

```json
{
  "kind": "human_authorized_lkg_self_verification_recovery",
  "control_commit": "<exact origin/main SHA>",
  "prior_incident_id": "<fresh UUID; no incident may exist with it>",
  "lkg_artifact_digest": "<artifact_digest of the recorded LKG>",
  "failure": {
    "run_id": "<id of the latest deployment run, which failed>",
    "error": "Deployment state migration failed: No verified immutable last-known-good release was available for rollback."
  },
  "rollback": {
    "runtime_sha": "<git_commit of the LKG>",
    "service_invocation_id": "<InvocationID of the running concierge-bot.service>"
  },
  "human_authorization": { "input_id": "<the human's message ID>", "words": "<what they said>" }
}
```

```bash
CONCIERGE_STATE_DIR=/root/.local/state/concierge bun bot/scripts/release-manager.ts recovery-start \
  --incident-id <same fresh UUID> --source-root "$PWD" --control-commit <exact origin/main SHA> \
  --operator-exception <absolute path to the exception file>
```

It refuses unless the LKG's own control rejects the LKG, the corrected verifier in the source
accepts it, the latest run is that exact failure with no active run, and `current`, `control`
and the running service are the healthy LKG. It then builds a hybrid of the LKG application
and the corrected control, reserves the recovery run against the failed run, and hands off to
a detached unit. End the provider turn: the unit waits for the deployment gate, restarts onto
the same application, proves health, promotes the corrected control, and ordinary rollout of
the desired commit follows — with one exception: a desired commit whose own deploy attempt
already failed at the rollback check stays blocked (the worker never retries a commit that
failed, so a broken commit cannot loop), even though the fault was the control's. Push the
next commit to roll out. First used September 21, 2026 (human input
`ed677204-b732-4e3a-bcd7-e800401dd97e`, session `concierge:3425`): recovery run
`9dda9596` succeeded and promoted control `de6f3b8` over application `773c453`; the
desired `de6f3b8` stayed blocked by its failed attempt `61781f8e` until this note was pushed.

For an intact registry with an existing exact incident, the regular independent
review / `SHIP` path below is unchanged.

```bash
CONCIERGE_STATE_DIR=/root/.local/state/concierge bun bot/scripts/migrate-deployment-repair.ts
CONCIERGE_STATE_DIR=/root/.local/state/concierge bun bot/scripts/release-manager.ts recovery-start \
  --incident-id <exact-incident-id> --source-root "$PWD" \
  --control-commit <reviewed-origin-main-sha> --review-evidence <absolute-review-attestation.json>
```

The regular release attestation contains `verdict: "SHIP"` and
`reviewed_commit: "<exact final SHA>"`; keep the independent report alongside it.
Under the repository's one-review policy, the implementation owner verifies
the single correction pass and self-reviews the final diff. If that pass changes
the SHA, the attestation must separately record the independent review's actual
SHA/verdict and the correction checks; never relabel the independent verdict
as a review of different bytes. Integrate the final SHA by fast-forward so it
equals `origin/main`, and preserve the verified unit bytes until containment.
The API records the attestation digest and source-tree digest, builds a verified
hybrid release, and returns `handoff_accepted` with its durable run ID and unit.
This is acceptance of the handoff, not proof that rollout finished. End the
provider turn so the existing deployment gate can reach idle; do not add a
deployment waiter. The detached unit preserves the healthy application commit
while proving and promoting the corrected control.

For the **intact** parked promotion-lock incident `82f13bc4-42c6-4ecb-920d-a20efbbcff9f`,
the source fix `f81cfb61` was reviewed and pushed but the old immutable control
`8ae4b930` still executed the failed promotion. Its next repair revision
`d3cea39c` changed only documentation; the existing incident retains the real
`NO_SHIP` report and same-failure count of two. Do not relabel that report, retry
old control, restore the registry, or import a stale run. The operator's explicit
human no-test/no-review authorization permits a **separate** digest-pinned
`human_authorized_deployment_control_lock_recovery` exception for corrected
`origin/main` control; it is never a forged `SHIP` report. Record the exact
parked run/incident, failed candidate artifact and both observed releasing
invocations, original rollback invocation, current live LKG invocation,
previous review commit/verdict/JSON digest, failure stage and signed desired
commit. Keep the JSON as a regular file under the state backups directory.
Both immutable pointers must still match the proven healthy application release.

The intact-incident branch checks the exact human inputs and ledger facts,
unit/cgroup quiescence, current service invocation and functional application
plus capture health. Its immediate transaction atomically reserves one
control-recovery run only when **no normal deployment run owns the target**;
the parked incident and its historical review remain unchanged. From the
clean integrated task worktree run `recovery-start` with `--incident-id`,
`--source-root`, `--control-commit` and `--operator-exception`, **without**
`--registry-backup` or a replacement `--review-evidence`. An active normal
runner is an ownership conflict, not permission to stop it or launch a second
runner. End the current provider turn so that run can reach the user-priority
idle gate; re-evaluate its actual terminal result before the operator handoff.

If the recovery process dies or reports a failure, its run remains reserved and
cannot be picked up by ordinary workers. After diagnosing the recorded failure,
re-enter that exact operation from the reviewed tooling:

```bash
CONCIERGE_STATE_DIR=/root/.local/state/concierge bun bot/scripts/release-manager.ts recovery-start --run-id <recovery-run-id>
```

It rejects a live owner, reuses the pinned artifact, and restores/re-proves from
recorded activation intent. Never clear its reservation by editing SQLite or
unmask old control to force progress. Its own persistent template mask is
replaced with the promoted normal unit only after health proof. Independently
imposed masks, including a terminal historical incident's instance mask, stay
intact. This operation does not restart the shared Codex App Server and does
not mark pending feature commits shipped.
If LKG restoration cannot be proven after activation, the held gates block
user work until explicit operator recovery establishes health and releases them.

## Ordinary delivery

The release build also runs the undefined-name check across its bundled source.
It refuses an unbound reference that `bun build` would leave to fail when that
path first runs; see the [routed-message failure record](../incidents/2026-11-07-routed-message-projection-missing-import.md).
Its first step, `bot/scripts/build-chain-check.ts`, refuses a build step that starts
more than one program, so a missing `&&` cannot silently turn a check into ignored
arguments of the step before it; see the [skipped successor fixture record](../incidents/2026-11-17-release-build-skipped-successor-fixture.md).

Every proposed Concierge commit is pushed to a topic branch. GitHub runs the
frozen `bot` build, including the candidate presentation release check, on that
branch and on its proposed merge with `main`. The `Release check` result is
required by the default-branch ruleset, so a failed or absent check refuses the
move to `main` and cannot trigger an update. A syntax error and a scratch-schema
omission are both checked there. The deployment builder still repeats its own
check on the exact archive before activation; GitHub's check is the early refusal,
not runtime proof. Merge the checked branch with `scripts/merge-pr.sh <number>`
(the merge lane, below). No deployment-specific polling or success continuation
is required after merge.

### Merge lane

The ruleset also requires a branch to be up to date with `main` before it merges
(`strict_required_status_checks_policy`). That is what makes the required check
mean something: the check ran on exactly the tree `main` becomes, so two fixes that
each pass alone cannot combine into a broken `main` that the update webhook then
tries to install. Its cost appears when several agents merge at once: every merge
makes every other checked branch stale. On 2026-11-12 the reviewed repair in PR 797
passed its checks five times and was refused each time because PRs 674, 688, 796,
690 and 799 had merged first.

GitHub's native answer, the merge queue, is refused for this repository: the
ruleset API rejects a `merge_queue` rule (`Invalid rule 'merge_queue'`, probed
2026-11-12) because GitHub offers merge queues only to organisation-owned
repositories. GitHub auto-merge does not help on its own: with the up-to-date rule it
waits for someone to bring the branch current, and it is off (`allow_auto_merge`
false) only because it was never enabled. Neither setting is changed.

`scripts/merge-pr.sh <number>` serialises merges instead. It takes the machine-wide
lock `/run/lock/merge-lane-<owner>-<repo>.lock` (waiting up to 90 minutes; the
holder is named in the `.holder` file beside it), then repeats until merged: if the
branch is behind, GitHub merges `main` into it with an ordinary merge commit
(nothing is rewritten); it waits for every `Release check` run on that exact head
commit; and it merges only that head (`--match-head-commit`). Because only the
holder merges, its fresh check is never invalidated. A merge made outside the lane,
or from the Mac, still lands; the holder just brings its branch current again, at
the cost of one more check. A conflict, a failed check or a closed pull request
stops the lane for that PR and releases the lock for the next one.

The check runs on GitHub's fresh Linux worker with frozen dependencies and no
production ledger configuration. A local pre-push build would provide faster
feedback but could be bypassed and would not cover a web merge. Requiring the
server's result on the candidate commit makes the refusal apply to every writer.
An agent's source edit, a passing branch check and a merged commit are each
separate from installed runtime proof.

`main` only moves forward. GitHub ruleset `23901100` ("main cannot be rewritten or deleted",
no bypass actors) refuses a forced push or deletion of the default branch, for every agent and
machine alike: all of them push as the same account, so nothing short of the server can tell
them apart. To correct a pushed commit, push another commit. On September 23, 2026 a session
amended a commit 36 seconds after pushing it and force-pushed the copy (19:58 UTC); the
webhook had already recorded the original as the desired commit, which no branch then had, and
nine deployments restarted the service in eleven minutes chasing it. The refusal was proven on a
probe branch before it was applied to `main`. Thinkering and remote-box are private
repositories, where GitHub offers rulesets only on a paid plan, which Tejas declined; there, and
here as well, the machines refuse it instead: agents' forced pushes and rewrites of pushed commits
are refused before they run, and git's pre-push refuses the push itself in every checkout. See
"Pushed history is never rewritten" in AGENTS.md.
GitHub delivers a signed event to capture ingress, which validates the exact
repository and branch before forwarding a normalized loopback receipt to the
trusted bot. The bot fetches `origin/main` once for that receipt, proves both
the event commit and last-known-good release are ancestors of the fetched tip,
records the monotonic desired commit, and wakes a coalescing worker. An event
arriving during a worker pass guarantees one further pass. The worker creates a
run only once `main` has been quiet, and Concierge settled since its last update
run ended, for 10 minutes, or 30 minutes after the oldest uninstalled push
(`automaticDeploymentStartsAtMs`; the desired-state row keeps that push's time as
`pending_since`). Until then it logs `deployment_settling` with the start time and
arms one timer for it. A burst of merges therefore costs one restart instead of one
per merge: on 2026-11-01/02 27 merges in four hours restarted Concierge about twenty
times, and replaying those merge times gives 7 under this rule (see
[the failure record](../incidents/2026-11-02-merge-burst-restarted-concierge-twenty-times.md)).
Operator `deploy.sh` and repair runs do not wait. The never-started report counts its
15 minutes from that start time. A fix pushed after a failed update keeps the failed
burst's start, so once that is 30 minutes old the fix starts without a quiet window; this
is deliberate, since the fix is what ends the failure. The worker creates a
fixed transient systemd unit. The
runner tests provider admission atomically. If any provider work owns the
system, the runner immediately releases its trial gate and sleeps; Concierge
remains fully open to new turns and queued user work continues normally. A turn
completion wakes the runner only after Concierge has synchronously promoted any
queued successor. A long fallback wake protects liveness if a nonstandard owner
completion emits no signal; it is not an active two-second provider poll.
Runner sign-in start reserves its pending operation against that same drain gate
before launching the provider CLI. If the release has claimed the gate, the
sign-in does not start; if the sign-in reserved first, drain waits for it. The
[sign-in interruption record](../incidents/2026-11-06-signin-started-inside-deployment-drain.md)
captures the race this excludes.
Further accepted pushes advance the same durable desired record and are included
by the active pull or the next run after the current run reaches a terminal state.

For an immediate operator-forced rollout:

```bash
cd /root/workspace/slack-concierge
bot/scripts/deploy.sh
```

Git authentication comes from the root account's existing `gh` credential
helper. Callers do not inject or copy tokens. Origin is tested before either
admission gate is claimed.

For thnkr.ing’s session/input update trailers, `router-actions.sh sessions commit-identity <session-id> [Codex-thread-id]` reads exactly one running accepted turn from its owner. A local Codex conversation takes precedence over inherited turn values; a remote Mac session is resolved through its live peer. Unknown, ambiguous and unreachable identities refuse attribution. The Codex thread policy does not retain the commit input.

Every managed provider turn receives one opaque commit-provenance token. The
tracked `.githooks/prepare-commit-msg` hook appends it as a
`Concierge-Provenance` trailer, and SQLite maps it to the originating turn,
provider session, and Slack thread. Direct provider shells receive the token in
their environment. Codex code-mode commands execute through a persistent host,
so the hook instead uses that command's `CODEX_THREAD_ID` to resolve exactly one
currently running turn and its existing token. A thread identity always takes
precedence over an explicit token, and the persistent Codex thread environment
never receives the turn-scoped token; otherwise a later turn on the same thread
could inherit stale attribution. Zero matches remain a valid unattributed manual
commit; multiple live matches are rejected as ambiguous.
Deployment configures the shared Git repository with the canonical checkout's
absolute tracked hook directory, so every linked worktree runs the same current
hook even when its branch contains an older `.githooks` snapshot. The trailer
proves only which task authored a commit; it does not prove which commit caused
a failed deployment.

Concierge projects deployment state directly onto the first delivered final
response message of each attributable completed agent turn. It never targets
the user's request, a progress update, or an unfinished turn. These reactions
are durable status, not provider turns:

- 📦 means the turn has at least one commit picked up by the current run;
- 🛠️ replaces 📦 while autonomous repair owns a failed candidate;
- 🚀 replaces the transitional reaction only after exact runtime and health
  proof succeeds; and
- 🛑 replaces 🛠️ only when autonomous repair parks for operator attention.

Each turn owns its own marker. A later follow-up or another agent turn receives
its own reaction lifecycle and never removes an earlier turn's 🚀. Reaction
transitions add the new marker before removing the previous marker, so an
interrupted Slack call cannot erase the only visible deployment state. Commits
without a valid provenance mapping remain deployable but have no Slack target.
The accepted desired-state snapshot supplies the initial picked-up set;
candidate activation reconciles any additional commits from the exact immutable
candidate. Deployment, repair, and turn-settled state transitions signal the
worker directly; there is no recurring in-process deployment poll.

Slack does not surface an app reacting to its own response as a personal
Activity item. Concierge therefore mirrors each lifecycle reaction—📦, 🛠️,
🚀, or 🛑—onto that turn's exact originating user input. The mirror is an
attention notification only; the agent response remains the authoritative
deployment-status target. Both targets come from the same turn provenance and
are advanced together by the same retry-safe reaction projection.
Machine-triggered operational turns have no originating user input and project
only on their delivered response; see [operational alerts](GRAFANA-ALERTS.md).

🚀 proves that an attributable commit reached an exact healthy runtime. It does
not prove the changed feature path. A later user-initiated turn may establish
that separate claim through [live Slack integration acceptance](LIVE-ACCEPTANCE.md);
no deployment reaction starts or resumes a provider.

## GitHub webhook

The repository has one active `push` webhook with this exact URL:

```text
https://95-217-119-40.sslip.io/github/slack-concierge-deploy
```

It uses `application/json` and the existing root-owned `capture_queue`
credential as its HMAC secret. Capture ingress validates `X-Hub-Signature-256`
over the raw request bytes, accepts only `push` events for `refs/heads/main`,
and forwards only the delivery ID, repository, ref, and commit SHA to
`127.0.0.1:8082/github-push`. The loopback receiver independently validates its
Bearer credential and envelope. GitHub `ping` requests are authenticated and
acknowledged without creating deployment work.

The direct `sslip.io` origin avoids coupling deployment liveness to the capture
Worker's intentionally narrow Pebble route allowlist. Do not add this endpoint
to `config/capture-routes.toml`: it is a fixed control-plane route, not a user
capture adapter.

User work outranks rollout. A waiting deployment owns neither provider nor
capture admission and may be postponed indefinitely by active or newly queued
requests. It claims both gates only after an atomic provider check wins a true
idle boundary, immediately before the short update/restart window. A Slack
request that races that gate is still classified and persisted as an ordinary
queued turn; after the new process releases the gate, the startup queue begins
it automatically without asking the user to resend. Capture ingress likewise
remains durable, and its delivery gate is not claimed while the deployment is
merely waiting for providers. Deployment then records the phase sequence
`prepared → draining → updating → restarting → verifying → releasing`.
While a run waits, the owner status (`GET /sessions/v1/status` `deployment`) names the
sessions it is waiting on, since when, and each background job holding a Claude run open,
and Thinkering shows it. The owner steers a notice into the run after 30 and 60 minutes.
After the 60-minute notice and 15 quiet minutes, an abandoned run holding only background
jobs ends with a boundary continuation, so it can resume after the update. Active work
continues to hold the release; see [waiting and retrying](../plans/2026-09-24-waiting-and-retrying.md).
Success additionally requires:

- capture ingress's authenticated local health check when its executable, service
  settings, routes or credentials changed and it was restarted;
- active Concierge with a nonzero systemd `MainPID`;
- an online marker from the current systemd invocation;
- the exact candidate Git SHA in that marker;
- successful Slack authentication and Codex App Server `model/list`;
- released provider and capture gates; and
- a second proof of the same service invocation and runtime SHA immediately
  before terminal success.

The candidate release comes from `git archive <commit>`, not mutable worktree
bytes. It contains both the application and the autonomous deployment/repair
commands. `/var/lib/slack-concierge-deployment/current` selects the application
under test; `/var/lib/slack-concierge-deployment/control` stays on LKG until the
candidate passes and is promoted. Ordinary deploy refuses to proceed unless a
verified immutable last-known-good release already exists.

Candidate preparation compiles the archived TypeScript before it creates or
activates a release record. SQL embedded in a TypeScript template literal must
therefore avoid unescaped template-literal delimiters even inside SQL comments;
SQL treats them as comment text, but the TypeScript parser sees them first. A
compile failure leaves no candidate artifact and the deploy restores the prior
LKG without changing the immutable control authority.

### Candidate schema comparison

The candidate's schema comparison scans the live ledger read-only both before and
after the coordinator stops. SQLite can refuse a WAL reader while another
connection closes or recovers. On `SQLITE_BUSY`, the comparison closes its
connection and retries the entire scan up to three times, with one second between
attempts; a persistent refusal still fails the release and preserves the
last-known-good recovery path. The retry never reuses a partial schema result,
changes the backup decision, or starts the coordinator. See the
[November 5 lock incident](../incidents/2026-11-05-offline-schema-read-busy.md).

Dependency directories are mutable installation output and must never be
committed, including as absolute symlinks from a task worktree. A symlink that
targets the service checkout's own dependency directory becomes self-referential
when Git checks it out there, so Bun stops with `ELOOP` before candidate
construction. The repository ignore rule covers dependency directories; keep
them outside every commit and let the deployment install from the committed
manifest and lockfile.

## Automatic failure behavior

The candidate's isolated checks run inside the detached runner, which starts at the owner's CPU and
IO weight (1000, like `concierge-bot.service`), because they time the candidate owner's own startup
and reads: at an equal share beside a dozen agent runs (load 70-140 on 12 cores) they missed their
deadlines three times on 2026-10-09/10 with nothing wrong in the candidate. A failed check records
its exit status or signal, an explicit timeout after its bound, its first failure line, and the final
2,000 bytes of each output stream in the release error and deploy journal. A failed presentation
check during preparation also keeps its complete stdout and stderr (the first 256 KB and last
768 KB of a larger stream) in `/var/lib/slack-concierge-deployment/candidate-check-failures/<attempt>-presentation/`,
written before staging is removed and named in the error as `complete output:`; the newest 20
are kept. The tail alone lost the failing assertion of run b264626d on 2026-10-21 and its repair
parked for lack of evidence. The check prints each lifecycle failure on its own
`presentation-check: lifecycle failure:` line, and a fixture child's error leads with the child's
own `failure=` line. Preparation and preactivation
presentation checks allow 180 seconds: successful preparation took about 47 seconds, and
the same candidate passed in 52 seconds under load after a 90-second timeout. This gives
ordinary disk contention room while retaining a finite hang guard. The candidate's
own child checks retain their specific deadlines and diagnostics. The database safety check seeds
its disposable write-ahead log in a single transaction with automatic checkpointing disabled. The
compressed-copy check still verifies that those committed rows survive checkpoint, backup and
restore. Its 30-second bound stays in place, and failure output includes exit status, signal and
elapsed time. See the [November 18 database safety fixture timeout](../incidents/2026-11-18-compressed-copy-fixture-wal-timeout.md).
The running-agent copy guard
applies its ten-second hang bound to each child operation, not to the sum of bundle builds and
all sequential wrapper invocations. It streams numbered start/completion markers to retained
stderr and reports exit status, signal and elapsed time on child failure. The controller's
180-second presentation deadline still bounds the complete sequence; no assertion is skipped.
The controller's commands whose output it reads and whose failure stops the update (the run
claim and show, the desired-commit read, the migration backup, candidate preparation, the current
and last-known-good release reads, the adoptability check and activation) keep both streams when
they fail, with stderr still streaming to the journal as it is written: the newest 20 failures stay in `/var/lib/slack-concierge-deployment/command-failures/`,
their tails and that path join the release error, and a repair handoff copies them into the
incident's `failed-command/` folder (`stdout.log`, `stderr.log`, `status.json`). Before this, a
failing activation's JSON error was captured and then lost when the script stopped (incident
dba27ddf, 2026-11-04). Every release and deployment-run call the controller makes to the serving
owner waits for its request socket to accept the connection, on the same bounded owner-restart
policy agents' helper calls use (90 seconds), because Concierge can restart while an update
runs; only a request that provably never reached the owner, or a read, is sent again, and each
wait is a `deployment_owner_socket_wait` line in the deploy journal. Failure recording stops
waiting at once when the service is fully stopped and records offline, as before.
A desired commit whose
run failed is not run again; the next push to `main` starts a fresh run. This holds when the
failure was capacity: after space is freed for a refused pre-migration copy, a later
`deployment_settling` line alone does not admit the failed commit, so recovery is an ordinary
merge to `main` (2026-11-16: four runs refused for disk, then no run after space was freed).

The functional Codex probe uses the running unit's configured runner setting, so a local App Server
cannot pass health for an owner that reaches Codex through the runner relay. A candidate with a
runner relay waits up to 30 seconds for the runner to reconnect before provider readiness fails;
surviving Codex turns are followed only after that proof.

If the detached runner cannot launch, or if a durable rollout step, candidate
restart, or functional health proof fails, Concierge records one incident on
the same active deployment run and starts the same repair service. A launched
candidate is first switched back to the recorded last-known-good artifact, and
Concierge re-proves capture and application health before reopening admission:

If candidate preparation fails before activation, the controller first compares the
current and last-known-good release identities and proves the serving owner healthy.
When they match and the owner is healthy, it remains serving during repair handoff.
If restoration is required, the controller starts the restored service before its
functional probe; probing a deliberately stopped service previously spent the full
90-second health deadline offline. The preactivation failure is replayed by the
deployment failure fixture in the build gate, which substitutes the unit installer
and service commands. If starting the repair service is refused after the incident
is recorded, the run stays releasing so the deployment worker retries that exact
incident; it cannot be terminalized as an unowned failure. See the
[November 17 failure record](../incidents/2026-11-17-preactivation-failure-stopped-healthy-service.md).

```text
concierge-deployment-repair@<incident-id>.service
```

That service runs Codex as root with the normal `/root` home and full host
access. It receives the failure logs, the complete LKG-to-candidate commit
range, and all available task-provenance mappings. Deployment code does not
select a culprit. The repair agent diagnoses causality, commits the smallest
repair in an incident worktree and returns a structured committed-or-blocked
result. The supervisor non-force pushes only after proving the recorded
`origin/main` base, and retries the same deployment run through the existing
detached controller, targeting the repair commit: the retry sets the run's desired commit to
it. A commit whose most recent activation, in any run, failed (that run's incident names it) is
refused at activation intent, whatever chose it (a repair retry, a new run, an operator), so
nothing restarts Concierge onto a known-bad release; a failure before any activation (the owner
was restarting, say) may still retry the same commit, and a later success elsewhere clears it. On 2026-11-04 the retry kept the failed candidate 15dbe76b as its target and
activated it twice more although its repair 0116beb1 was on main
(`docs/incidents/2026-11-04-repair-retry-reactivated-failed-candidate.md`). No manual polling is required. A successful retry records
its runtime proof and wakes no feature agent. The third identical candidate-health
failure parks the incident.

Current human policy forbids both tests and reviews. The supervisor and child
adapter reject review launches; the review-recording entrypoint is disabled.
Retries record the human policy exception explicitly and leave review verdicts
unset. Old incident verdicts and logs remain historical evidence, never rewritten
as approval. The immutable controller recovery procedures above remain separate
operator-only authorities; do not invoke a prohibited review to satisfy them.
If their existing specific exceptions cannot authorize the observed incident,
retain the blocker and exact next operator action instead of inventing approval.

A blocked or malformed model result, mismatched commit, or exhausted budget
parks with a concrete operator escalation. Each incident permits at most three
CLI launches within thirty minutes of its first launch; resumes, commits and
rebases do not reset this limit. Timeout stops only the repair CLI's process group.
It never interrupts managed feature providers or the detached runner's idle gate.
Terminal `outcome.json` in the incident directory and structured unit-journal
output retain the incident/run/session, commit, reason and log/final paths even
when the application is unavailable. `operator_required` means the operator must
inspect that evidence and resolve the blocker via a standalone CLI and normal
Git delivery. It does not claim a human notification was delivered. `deployed`
requires the deployment ledger's existing successful runtime proof.

The transient deployment unit restarts on runner failure. The durable run is
also requeued when its exact process identity dies. If death happened after the
activation-intent checkpoint, immutable startup recovery restores LKG before
Concierge starts and creates the repair incident on that same run. The repair
path does not install Codex and does not restart the shared managed Codex App
Server.

Systemd restart is only crash recovery for a still-active run. If a transient
unit starts again after its durable run has already reached `succeeded`,
`failed`, or `ambiguous`, the claim command reports that terminal state and the
runner exits successfully without repeating deployment work. This prevents a
terminal run from becoming a permanent ten-second systemd restart loop.
While the repair supervisor owns a nonterminal run, claim reports that ownership
and the old runner also exits successfully. A later reviewed retry gets a new
claim only when the durable run returns to `retrying`.

Terminal diagnostics lead with the deployment outcome and a plain-language
reason for the failed operation. No deployment outcome starts a feature-agent
turn. Shell exit status, failed command, source line, and internal stage remain
structured `deployment_run_events.detail_json` diagnostics. The durable run ID
and systemd unit suffix identify the complete evidence in SQLite and journald.

## Inspect a run or repair

Incident `82f13bc4-42c6-4ecb-920d-a20efbbcff9f` failed after candidate health had
passed, despite its broad `candidate-restart-and-health` stage label. In
`concierge-deploy-df7076f0-80e.service`, candidate `df00010` passed at
`2026-09-16T00:56:52Z` and again at `00:56:54Z` with invocation
`b3a79a96776e485b9684dff0decf089f`. The promotion command then reported
`database is locked`; no `release_promoted` event was recorded. Rollback restored
`135a6754`. Repair supervisor attempts at `00:57:04Z` and `00:57:14Z` also failed
at the first update in `claimDeploymentRepair`.

Promotion and repair claiming now use immediate SQLite transactions to reserve
the writer before reading their ownership guards. This removes their deferred
read-to-write upgrade race with the running service while preserving the existing
busy timeout, guards and atomic writes. The promotion error did not retain a stack
or SQLite extended error code; its exact failing statement is therefore unknown.
The repair-claim stack does identify the first update. This correction is grounded
in retained logs and source inspection; no agent-run tests or rollout were performed.

Incident `8035bd30-16b1-42b7-8522-34f2088222bd` exposed a second lock hand-off.
The deployment migrator loaded and committed the application schema, then tried
to reserve a new writer transaction for deployment schema. The live service could
take the writer between those steps; on September 23 the migration then exhausted
the five-second busy timeout and rolled back before candidate activation. The
ledger connection is now opened without application-schema side effects, and the
migrator reserves one outer writer transaction before loading either schema owner.
Nested schema transactions remain savepoints inside that reservation, so there is
no unlocked interval between the two migrations. On October 10 this reservation
was observed competing with live owner writes, so schema migration now requires the
coordinator fully stopped after the existing admission drain. Backup and candidate
building remain online; execution hosts remain alive and are adopted on startup.
In the same stopped window, before migration, the runner moves the ledger onto its own
filesystem once remote-box has mounted it, and does nothing on every later update; see
[ledger durability](../architecture/LEDGER-DURABILITY.md#the-ledgers-own-filesystem).
Standalone deployment commands
also no longer initialize unrelated application schema merely to read or update
deployment ownership. Journald remains the source for the exact SQLite error and
stage; a repair commit alone is not activation evidence.

Incident `43d9f51c-b949-459f-b759-29d75a0b6128` failed while restarting capture
ingress for candidates `096797d8` and `a93231b`. The capture executable imported a
database-retry helper from the application notice worker. That worker imports the
application retry breaker and therefore opens the Concierge ledger at module load.
The isolated capture service intentionally has no `CONCIERGE_STATE_DIR`, so its
candidate bundle exited before listening. The first repair separated capture delivery's
breaker storage, but capture delivery is part of the main application and was not the
failing executable; the intake executable's notice-worker dependency remained, and
`a93231b` failed with the same error. Restoring the application release pointer could
not restore health because capture ingress is installed separately from that pointer.
Retry timing and bounded database retries are now storage-neutral primitives. Capture
intake imports only those primitives; the application adapter still adds its durable
Inbox notice and ledger-backed breaker. Journald at `2026-09-24T04:01:29-04:00` and
`04:07:14-04:00` retained the identical missing-state-path error. The external
controller still owns restart and health proof.

Incident `46e03e3f-ecc4-4f38-a2c9-4f2d8d21e77b` failed before the capture bundle or
route configuration was installed. The release-boundary retry lint correctly saw the
storage-neutral breaker's `nextRetry` call, but its allowed typed-policy derivation was
coupled to the module's former filename. The preceding capture repair had renamed that
module to `retry-breaker-core.ts` while preserving its canonical
`RETRY_POLICY_FOR_SITE` lookup, so the lint rejected a bounded named policy at the next
deployment. The lint now recognizes the source-level policy derivation and shorthand
argument instead of a filename. The candidate's deployment-source bootstrap change did
not touch this path; the detached controller still owns retry, restart, and health proof.

Incident `384db91a-ab80-4544-bcaa-333fd89da57f` also stopped before replacing the
capture bundle or route configuration. Journald retained the release-boundary refusal:
`provider-activation.ts: raw setTimeout inside catch; use withRetry`. The candidate had added
a short socket-startup loop while proving that the restarted Codex daemon held the selected
account, but encoded its delay directly inside `catch`. The probe now uses the storage-neutral
retry primitive with one named, bounded three-attempt/45-second policy. The prior capture
runtime remained healthy and the controller restored the recorded last-known-good release;
the external supervisor still owns integration, restart, and health proof for this repair.

### Owner startup and history catch-up

Application startup records `concierge_startup_phase` for recovery, required Canvas
refresh, the Slack connection, the request API, the capture worker, and provider
readiness. Each phase emits `started` followed by `completed` or `failed`; an unmatched
`started` in the same systemd invocation identifies the outstanding wait. These records
contain only phase and status, not credentials or user content. They do not replace the
exact-SHA online marker or change admission, retries, or health-check deadlines.
Before those phases the owner does synchronous work, and each piece logs `concierge_startup_step`
with its name, wall `ms`, process `uptime_ms` and `storage` (ledger statements, ledger time and the
slowest statement's fingerprint). `module_load` covers process start to the owner's first statement,
including every module's import-time schema work. Each step runs under its own watchdog label, so a
long block's `owner_task_blocked` names it, and the watchdog's `ledger_wait_ms` counts ledger time
from the first statement (before 2026-11-05 it began only once the owner object existed and read 0
for a 126 s start, incident ce2c2192). Startup costs what changed since the last start, not the size
of history. The schema owner checks all foreign keys only when this startup changes the schema;
ordinary writes enforce foreign keys, and the release controller verifies migration backups.
Recovery scans the existing index of open execution hosts rather than historical released hosts.
Historical execution-folder pruning starts after online, two minutes later,
in small pages. It never gates adoption or the request entrance; each pruned
record is marked only after its cleanup finishes, so a stopped pass can safely
resume on the next owner.
The historical unreadable-reading repair records its completion; new reading items are checked
at admission. During shutdown the read-only provider-history worker is asked to terminate without
holding the service for a synchronous read, and each execution-host stop component logs its time.
Every awaited stop after the request surfaces close also logs its duration, so an
ordinary release can distinguish cleanup work from custody-preserving waits.
See [the restart-gap incident](../incidents/2026-11-06-owner-restart-gap.md) for the measured boundary.
Each sweep over history (forwarded final answers, timed-post retirement, the purpose
backfill) is a catch-up over a key range with a high-water mark recorded as a `startup_catch_up`
event on the Inbox session. Every unfinished range, including work left by an interrupted pass,
runs two minutes after Concierge reports online, in small pages with a pause between them and a
mark after each page (`startup_repairs_deferred`, `startup_catch_up_first_pass`). A one-time
session purpose file is applied in pages first, followed by a full paged fallback; only after
both passes finish is the unchanged file marked applied. Carried
answer closures are also paged after online on every start, without a permanent mark: an old
closure may become eligible when its request is answered later. Each `concierge_startup_phase` closing event also
carries its `ms` and the ledger work done while it was open
(`docs/incidents/2026-11-05-startup-sweeps-outran-health-deadline.md`).
The capture worker starts without waiting for capture ingress. If the ingress queue is
unreachable, Concierge stays online, logs `capture_delivery_queue_unavailable`, and shows
capture delivery as unavailable in owner status. The worker retries and logs
`capture_delivery_queue_reconnected` when a claim succeeds. Captures remain in the
ingress-owned queue until delivery resumes; an invalid claim response remains a fatal
worker error. Deployment records the bytes loaded by capture ingress after a healthy
start. When the next candidate has identical executable, service settings, routes and
credentials, deployment leaves ingress running and does not use its health as a gate
for the Concierge release. A changed ingress is restarted and must pass its authenticated
health check before that release is verified.

After a candidate is sealed, capture route configuration and credential provisioning come from
that same candidate before capture ingress restarts. The running deployment controller may predate
a route or credential introduced by the candidate; using its older capture files can install a new
unit that cannot start or leave the candidate route absent. Systemd units, route configuration,
credential installer and runtime therefore cross the capture restart boundary as one candidate set.

Incident `2ef0a592-2f82-4f88-ab36-af8815159bf7` exposed the missing boundary evidence.
Candidate `efa9fc09805e4619d338fa1030071afb397a9064` completed recovery at
`2026-09-15T22:54:58.887Z` (PID 3173606), emitted no capture-worker or bot-online marker,
and was stopped at `22:55:25.749Z` after the health window expired. Restored runtime
`3ca992d287640bdc0307c3967c99ce18fb56a999` emitted its online marker at
`22:55:32.744Z`; the deployment runner recorded successful health proof at `22:55:36`.
The retained evidence establishes an unfinished runtime startup, but does not distinguish
the Slack connection wait from the subsequent capture startup wait. No crash, failing
authentication result, or causal feature commit was established. The added phase records
correct this diagnostic gap; they are not evidence that the original startup failure is
fixed. The next managed attempt must inspect these records if startup stalls again.

Incident `7c979a53-28a6-4fde-86e6-85d9c3322438` subsequently established the same
boundary precisely. Candidate `0e1beba9dfdcfeac07ee5c956af7a5f423703eb4` completed
recovery and remained alive in `slack_connection`, with no failed phase or application
error, until the deployment controller stopped it after its ten-attempt, 27-second probe
window. The restored runtime connected in about 11 seconds and passed the same functional
probe. The candidate changed only peer-return projection, so the retained evidence does
not implicate that behavior; the controller had classified its own short startup deadline
as a candidate failure. Application readiness now has a 90-second deadline while retaining
the exact invocation, runtime SHA, Slack authentication and Codex functional proofs.

```bash
CONCIERGE_STATE_DIR=/root/.local/state/concierge \
  /root/.bun/bin/bun run bot/scripts/deploy-state.ts show --run-id <run-id>

CONCIERGE_STATE_DIR=/root/.local/state/concierge \
  /root/.bun/bin/bun run bot/scripts/deploy-state.ts repair-show --incident-id <incident-id>

journalctl -u concierge-deploy-<run-prefix>.service
journalctl -u concierge-deployment-repair@<incident-id>.service
```

Repair artifacts and Codex JSONL/final messages are under
`/var/lib/slack-concierge-deployment/incidents/<incident-id>/`. A parked incident
is terminal by design; diagnose its recorded reason before creating a new
operator deployment.

## History cache maintenance

For a passive numeric host measurement, see
[protected durability observation](../architecture/PROTECTED-DURABILITY-OBSERVATION.md).
The existing sealed `history-cache observe-durability <duration-ms>` command reads
memory-only obligation facts without the publication lock or admission effects,
and has a separate eight-and-a-half-minute outer deadline for up to seven and a
half minutes of actual owner samples (including alignment margin) plus
startup/final-report overhead. Maintenance retains its
five-minute deadline and every existing veto. A late or incomplete observation
is invalid evidence; this entrance does not authorize a live trial.

This optional operator path retires only exact Claude SDK payloads, one cache
generation per batch. It creates no timer, persistent service, credential or
machine-wide resource setting. It uses the existing host Restic wrapper and
retained-object proof/restore interface in remote-box `docs/transcript-objects.md`.
The raw runner mirror, Codex window, ledger and event overlay are untouched.
Installation does not queue or convert a cache. Live rollout remains subject to
the [cutover plan](../plans/2026-11-12-concierge-history-object-retirement.md)
and its review and installed acceptance gates.

Use the installed controller, never a source script with private state exposed:

```bash
/usr/local/lib/slack-concierge-deployment/control history-cache prepare <claude-session-uuid>
/usr/local/lib/slack-concierge-deployment/control history-cache queue <returned-batch-uuid>
```

The controller pins the sealed current release and runs a bounded transient host
job in the existing agents slice. A private advisory lock excludes concurrent
maintenance commands. `prepare` requires both scheduled backup services inactive;
it does not stop the serving coordinator. It hard-links one closed cache inode,
checks SQLite integrity, pins exact generation and source identity, and records
the verifier sidecar's exact bytes or absence. References already in the cache
and the current source's fully proven immutable object are the only candidate
dependencies. It independently verifies host plan/proof bindings and object
hashes. No catalogue-by-UUID or historical-path guessing is allowed.

The private batch lives in `<state>/history-cache-maintenance/<batch>/`. Restic
backs up its `cache.sqlite`, `manifest.json` (including verifier bytes), and exact
object dependency paths under a unique tag. Exit 3 is a failure here, unlike the
nightly best-effort backup. `receipt.json` is published only after a full snapshot
ID is known and the complete offsite streams of every selected file match local
digest and length. The cache stream is therefore exactly the already
integrity-checked SQLite file, without allocating a second local payload copy.
See [Restic's JSON backup contract](https://restic.readthedocs.io/en/stable/075_scripting.html).
Preparation reports its batch ID before work, so an interrupted attempt's pin
can be located; incomplete batches retain their pins and never authorize conversion.
`backup.json` records the accepted exact snapshot before readback begins. Retry
`history-cache prove <batch-uuid>` to resume the same snapshot's full readback.
If the process exited after Restic accepted the snapshot but before recording it,
the unique batch tag can recover exactly one candidate; multiple candidates refuse.
The complete manifest/cache/dependency streams still have to match. An observed
failed or interrupted backup leaves `backup-failed.json`, refuses adoption and
requires a new batch; never obtain a new snapshot merely to refresh a receipt.

`queue` rechecks the exact live inode, generation, bytes and sidecar against that
receipt and exclusively creates one pending batch. Run the ordinary deployment
path afterwards; it invokes `apply-pending` from the sealed candidate only after
the existing admission drain and coordinator stop. The coordinator and both
scheduled backups must be fully stopped. The conversion rechecks the backup pin, live
identity and sidecar, verifies object dependencies and compares complete decoded
SDK rows and indexes before atomic replacement. It mints a fresh cursor
generation and preserves the matching verifier checkpoint. A replaced cache or
changed sidecar skips an unstarted batch and preserves the old pin. Before an
attempt starts, `pending.json` is renamed durably to `attempt.json`. A process
interruption leaves that claim for reconciliation on the next deployment. An
ordinary failed attempt is moved into its batch beside a `failure-*.json` record,
so it does not become every later release's job. Its pin and any prepared
generation remain available. When the exact intended generation was published
but cannot complete safely, maintenance attempts exact rollback and records
whether it succeeded or remains unresolved. Unknown/newer cache bytes are never
overwritten. A published conversion is never reported as a stale skip.

The deployment hook handles an active backup, a nonblocking maintenance lock,
unproven objects, stale source and other optional failures without entering the
deployment repair path. Lock losers leave the active writer's queue untouched.
Their deferred attempts appear in the deployment journal and
`history-cache-maintenance/deployment-attempts.jsonl`; accepted attempts have
durable batch receipts. `history-cache status [batch-uuid]` returns queue/attempt
metadata, or that batch's backup, result, rollback and failure records, without
revealing transcript payloads. These records describe operation evidence, not a
fresh assertion that the current cache still equals an earlier result.

Before a new conversion, both candidate and last-known-good artifacts must prove
reader and controller support. A durable per-session reader requirement is
written **before** reference publication. Independently of the optional hook,
release activation and rollback refuse an application or controller without the
appropriate sealed capability while a requirement remains. An incompatible
binary is a hard compatibility refusal, not an optional-conversion failure.
Hybrid artifacts take reader capability from their application commit and
controller capability from their controller commit; one cannot certify the
other. Older artifacts without this explicit declaration are unproven even when
source inspection suggests they contain a decoder. Full-row materialization or
exact rollback removes a session's requirement only after inspecting its cache
and finding no reference rows. Import growth alone does not clear this fence.

`conversion.json` records the old and intended new digest and allocation report
before publication. Its named `converted-<uuid>.sqlite` retains that exact prepared generation;
`result.json` records completion afterwards. Recovery compares actual bytes:
when the original is still published it validates and publishes the same
prepared file; when the intended new version is already published it finishes
the verifier checkpoint and result without converting again. A verifier that
already checkpointed that exact new generation is preserved. Other bytes remain
explicitly ambiguous. Whole-pin digest and integrity are checked once per
attempt; subsequent publication checks use the closed inode's identity, exact
sidecar and source metadata, avoiding repeated whole-cache hashes while stopped.
The report distinguishes live cache
blocks, retained pin blocks and the unchanged mirror. Before pin release, apparent
cache shrinkage is **not** reclaimed disk: the old inode still occupies its blocks.
Metadata and offsite repository bytes are additional costs, not payload savings.
A process exit during the copy, before intent exists, cannot authorize that
unaccepted file. Retry uses a fresh exclusive staging name in the same batch,
leaves the interrupted bytes intact and performs the entire comparison again.
Retained staging allocations are subtracted from net savings, including after
pin release. No unknown staging inode is deleted or adopted to make retry pass.

After reviewed installation, compare every page, older cursor page and detail
through the product entrance, including compaction, queued prompts and owner
replacements. Check the expected once-only stale baseline cursor, stable owner
detail keys, source disappearance and missing/corrupt-object refusal. Keep the
pin until those checks pass. Then explicitly release it:

```bash
/usr/local/lib/slack-concierge-deployment/control history-cache release <batch-uuid>
```

Release requires the current converted digest still equal the completed result.
It counts released old blocks only when the pin is its inode's last local link;
another link produces zero released bytes. No automatic cache or object GC exists.
The offsite batch remains the recovery copy.

With the coordinator stopped through the deployment boundary, rollback uses:

```bash
/usr/local/lib/slack-concierge-deployment/control history-cache restore <batch-uuid>
/usr/local/lib/slack-concierge-deployment/control history-cache materialize <claude-session-uuid>
```

`restore` requires the live target equal the recorded converted digest, the exact
original digest (a resumed rollback), or be absent; never a newer cache. Its
durable restore intent pins both cache targets and the verifier state it is
replacing. It restores the old pin, or independently downloads
and verifies the exact offsite cache when the pin has been released, checks
SQLite and generation, then restores its verifier bytes. A crash after the cache
rename resumes at the sidecar instead of renaming again. A different verifier
checkpoint refuses overwrite. An unfinished rollback takes precedence over
finishing conversion; a completed rollback cannot replay that conversion. It
needs no live provider file. `materialize` expands references into full SDK JSON, compares all decoded
rows and indexes, and publishes a fresh generation before an older binary is
installed. Missing objects first use the host's restore-by-digest command, which
refuses corrupt existing inodes. If the host's original snapshot expired, restore
the exact object from the batch's named later snapshot using the host command's
`--snapshot` option, then retry materialization. Missing backup, ambiguous target,
failed integrity/readback or failed object recovery never authorizes replacement.

For a retained failed or interrupted conversion, explicitly queue the same batch
again after resolving its cause; exact original or exact intended bytes qualify
for reconciliation in the next normal stopped interval. An outstanding
`attempt.json` is reconciled first. `history-cache resume <batch-uuid>` invokes the
same byte-based recovery when the coordinator is already stopped. A batch that
was rolled back requires a new prepare/queue operation, not replay. `release`
still requires the exact converted target; growth can replace the cache with full
rows and erase the ongoing saving, while the old pin remains retained. This is a
deliberate conservative retirement boundary, not a promise of durable savings for
an active conversation.

### Product-owned backup admission and initial load contract

Operational pacing is **not** inherited from `restic.sh`: that wrapper only loads
credentials and executes Restic. Concierge owns the policy in
`provider-history-cache-admission.ts`; it imports no private host transcript logic.
The first trial permits one exact cache generation, at most 8 MiB of cache/source/
dependency input, and five minutes of command lifetime, with no production CLI
budget override. The existing private maintenance lock serializes commands; there
is no new timer or machine-wide allocation. A larger generation requires reviewed
measurements and a deliberate policy change, not an operator bypass.

Before substantial cache work, the command requires both `remote-box-backup.service`
and `remote-box-thinkering-backup.service` loaded, fully inactive and without a
queued start, and both timers active/waiting with a known next due time beyond the
five-minute budget plus one minute. Missing/blank/unavailable state refuses. The
nightly service includes prune; the hourly service includes staging and streamed
verification. The command never takes their locks, changes their schedules or
stops either service. Checks continue at nominal one-second intervals through preparation,
backup, readback and conversion. Activation, uncertainty or a missed safe window
stops only this operation and its owned native children. Manual starts can race a
sample: this is cooperative fail-stop, **not** atomic exclusion. Each unit query
has a two-second deadline; synchronous SQLite phases and query latency can defer
the next observation. Kernel-blocked
children can delay termination and lock release.

Restic runs at Nice 19 with one Go execution processor, one file reader and one
SFTP backend connection, no local cache or extra scanning pass, 512 KiB/s upload
and download limits, and a 4 MiB target pack. It does not wait/retry a repository
lock. GNU timeout forwards termination to the owned native group, including its
SFTP transport, and escalates after two seconds. The whole maintenance command
has the same external deadline, so a stalled optional conversion cannot extend
the stopped deployment indefinitely. Successful readback, source/object identity
and publication comparisons remain mandatory; no load failure authorizes conversion.
These are [supported Restic controls](https://github.com/restic/restic/blob/v0.16.4/doc/man/restic-backup.1).
Transfer limits bound backend data streams, not uncompressed scratch or physical disk
traffic; a pack target can be exceeded by a native blob. Nice does not establish
a disk limit on this host. The existing agents slice is unchanged.
Native temporary packs use a private per-command scratch directory, removed only
after that owned child has exited. An uncatchable process exit may leave this
scratch retained; it is never adopted as backup proof or blindly garbage collected.
Include retained native scratch in observed disk allocation before claiming savings.

Admission samples actual kernel I/O pressure, available memory, physical-device
counters and this command's process tree before work and while running. Initial
refusal thresholds are I/O pressure above 5%, any observed device busy above 50%
over the sample interval, or available memory below 1 GiB. These are conservative
trial abort conditions, not capacity or responsiveness guarantees. Private
`load-<operation>.json` schema 2 records retain first/last device and sampled process counters,
RSS/process-count peaks, elapsed time, policy, outcome and refusal reason, plus a
bounded in-memory monotonic timeline of the actual raw samples and guard intervals,
refusals, owned native signal attempts, wrapper exits and scratch cleanup. The
bounded operational log names the same operation. Process peaks can miss short-lived
children, and whole-device deltas include other work; do not call them attributable
maintenance traffic. Query these files alongside batch receipts and deployment
health instead of inferring success from a zero exit or a previous backup Result.

For one causally reviewable diagnostic capture, coordinate a window with the host
transcript archive session so it is not performing native validation, then run:

```bash
timeout --kill-after=2s 450s bun bot/scripts/history-cache-admission-fixture.ts --observe-host --diagnostic-report tmp/reviews/cache-admission-observation.json
```

The output must be a new private file; no automatic retry or production cache work
is performed. A 60-second observer-only baseline precedes all fixture preparation
and repository initialization. The same unchanged guarded local-Restic trial then
runs once. Admission refusal still exits nonzero and is retained as refusal. Another
60 seconds of read-only observation follows child exit and fixture cleanup, so later
activity is distinguishable from work before stopping. These observer intervals are
outside the unchanged five-minute trial budget; the explicit outer timeout bounds
the diagnostic entrance but cannot guarantee prompt termination of kernel-blocked I/O.
Scheduled-backup checks and load vetoes remain unchanged; no archive-session agreement
is a machine-wide quiet lease or shared backup exclusion lock.

The report retains raw selected physical-device diskstats lines (not summed with
RAID), some/full PSI including cumulative totals, Dirty/Writeback, sampled process
identities, exact phases and the same intervals used by the guard. A monotonic clock
and wall-clock anchors join the trial to bounded numeric-only slow-sync/lag journal
events. Existing cgroup I/O and memory snapshots are context for that shared scope,
not a claim of trial attribution. The in-memory timeline caps at 2048 events/2 MiB;
any drops are explicit and make the trace incomplete. There is no per-second durable
log write. Report persistence and retrospective journal/version queries occur after
the observed interval. A missing terminal report is unknown, never successful proof.

The disposable report's `custody` retains original cache byte lengths and SHA-256
digests captured before work and immediately before cleanup, plus an explicit failed
after-read flag. It retains the exact accepted/adopted local snapshot identities,
each returned full-stream readback digest/length, transport failure count, and the
snapshot whose complete readback passed the existing maintenance comparisons and
receipt publication. A missing verified marker remains unproved even when streams
returned successfully (a mismatching digest is still a failed readback). These are
disposable evidence only: no paths or payloads are added, no additional Restic call
is made, and normal owned repository/cache cleanup is unchanged. Refusal before
fixture creation leaves byte/snapshot evidence null; a missing final report after
hard interruption remains unknown. This evidence does not certify production or
offsite custody.

Completed durable-response latency, oldest acknowledgement age and backlog are
explicitly unavailable from the runner's private mount. The root-only supervisor
socket is not bypassed, and no synthetic write is sent to user data. Journal slow-sync
records cover delays of at least one second and may be absent without meaningful
foreground traffic: their absence cannot establish safe coexistence. Wrapper exit
and sampled known-child states do not prove physical quiescence or account for every
short-lived descendant. Busy time records accounted activity rather than NVMe
capacity; PSI totals support examination of short intervals ([kernel diskstats](https://www.kernel.org/doc/html/latest/admin-guide/iostats.html),
[kernel PSI](https://www.kernel.org/doc/html/latest/accounting/psi.html)). No guard is
relaxed by this diagnostic. Production prepare/conversion remains held for review.

The first measured acceptance uses a disposable local Restic repository and a
small synthetic cache, with actual host admission/process/device observation:
`history-cache-admission-fixture.ts --observe-host`. If a real backup is active,
it fails before pinning rather than using a fake window. Run this separately from
heavy build checks. Review that evidence before broadening input or transfer
budgets. A local repository does not prove offsite speed, retention, actual product
latency or the production credential path. Designer review and installed small-cache
backup/readback, page/detail/cursor/overlay, restore/retention, stopped duration and
net allocation checks still precede production conversion or pin release.

Focused disposable verification (including a local native Restic repository;
this is not an offsite production proof). On a machine inheriting the live ledger,
use the exact installed private command and Bun path printed by the guard's
inherited-live refusal. The worktree source wrapper imports mutable worktree code
and is not the sealed entrance. Run the following with those printed paths:

```bash
<installed-bun> run <installed-private-command> -- bun run bot/scripts/history-cache-maintenance-fixture.ts
<installed-bun> run <installed-private-command> -- bun run bot/scripts/history-cache-crash-fixture.ts
<installed-bun> run <installed-private-command> -- bun run bot/scripts/history-cache-admission-fixture.ts
```

The normal GitHub Release check runs these three native fixtures after its build
gate with Restic installed in the disposable runner. It injects backup/load state
for deterministic failure acceptance; the explicit host-observation probe remains
separate and cannot claim production evidence from that CI run.

## State migration and backups

A normal update copies the ledger only when the release being installed would change its
schema. The runner calls that release's own migrator with `--backup-if-needed` before the
coordinator stops: it builds the release's schema in a scratch database and compares it with the
live ledger (missing tables or columns, changed table definitions, and indexes, triggers or
views that are missing or whose SQL differs; spacing and keyword case outside quoted text are not differences, because
SQLite keeps each object's text as first written and two indexes written with different
spacing made every update from 2026-11-04 copy and re-check the 8.4 GB ledger with Concierge
stopped for over two minutes). With no difference it prints `no_schema_change` and copies nothing, and the
schema phase (`--schema-only` with no backup path) re-checks with the coordinator stopped,
copies first if a difference has appeared, and otherwise exits `unchanged` without the
whole-ledger checks. `--plan` prints the comparison read-only. Copying 2.3 GB on every update
filled the disk to 99% on 2026-10-10 (ten copies in 90 minutes). Only copies with matching
verification records qualify for automatic retention. The newest two verified copies are
kept after a new copy is durably published, including when a later deployment step fails,
and only as many of those as fit in 12 GiB (the newest is always kept). The same retention
is also applied by the next deployment when no schema change requires a new backup;
an operator can apply it without a deployment using `migrate-deployment-repair.ts --prune-only`.
An unverified
automatic copy (`state.pre-deployment-repair.<ms>.db` without a matching record) is removed
once a newer verified copy exists, since it can never be a rollback source; one newer than
every verified copy, or still being published, is left alone. Before this, uncertified copies
were never counted or removed, and seven from 2026-10-10 took the root disk under its 50 GB
floor on 2026-10-12. Hand-made backups have other names and are never touched; insufficient
space refuses the new backup instead of deleting the last recovery evidence.

### Compressed pre-update copy

What the copy is for: the schema step commits its additive changes in one transaction, so a
crash cannot leave a half-migrated ledger; the copy is for a migration that commits and turns
out wrong, and is the ledger exactly as it stood just before the schema step. Nothing restores
it automatically. Since 2026-11-18 an update's copy is compressed
(`state.pre-deployment-repair.<ms>.db.zst`). A full-size copy needed the whole ledger plus a
10 GiB margin on the shared root disk; at 17.7 GB that no longer fit after four refusals on
2026-11-16, and the requirement grew one-for-one with the ledger. Compressing a full-size
copy afterwards would still need the full size first, so the copy is the ledger's own bytes
streamed through `zstd -3` with no uncompressed file. The first one, on 2026-11-18, was 3.8 GB
for an 18.0 GB ledger.

The copy is pinned in the stopped window and streamed after Concierge restarts. Streaming it
in the stopped window kept Concierge stopped 86 s instead of about 10 on 2026-11-18 (76 s of
stream at 237 MB/s from the ledger's own filesystem), and that grew with the ledger.

1. While Concierge serves, when the release changes the schema, `--backup-if-needed` checks
   that zstd exists, refuses the update at once while an earlier update's copy unit is still
   streaming (its pin would stop this one emptying the log; waiting would hold new agent turns,
   since admission is already closed), makes room (below) and prints `copy_planned` with the
   copy's path.
2. With Concierge stopped, `--schema-only --backup-path <that path>` starts the copy in its own
   transient unit, `concierge-ledger-copy-<ms>` (Nice 10, CPU weight 20, four zstd threads,
   because it reads the whole ledger while Concierge serves; its IO weight 20 likely does nothing
   on this host's `none`/`mq-deadline` disk schedulers, so if a copy shows up as disk wait, cap it
   with IOReadBandwidthMax on the ledger's device; MemoryHigh 2G, because page cache is charged
   to the unit that reads it in: on 2026-12-12 the uncapped copy read 30.6 GB of a 21.8 GB ledger
   in the ten minutes after a restart while the restarted owner re-read 19.1 GB, against 3.2 GB
   after a restart with no copy, and its loop waited 28 s on storage; the cap makes the kernel
   reclaim the copy's pages instead), so the end of the update cannot kill it. Each phase
   (`integrity_check`, `stream`) logs its start and end in the unit's journal. The
   unit checks that Concierge is fully stopped, checkpoints the log into the main file and
   empties it (`wal_checkpoint(TRUNCATE)`) while holding the writer reservation, then starts a
   read transaction on the empty log and releases the writer. SQLite gives that reader read-mark
   0, and copying log pages into the main file needs that mark exclusively, so until the copy
   ends every later commit (the schema step's, Concierge's) stays in the log and the main file
   is a fixed snapshot. Checked on this server's SQLite: with the pin held, another process wrote
   20,000 rows and an index; its passive checkpoint copied nothing, a truncating one returned
   busy, and the main file stayed byte-identical. The unit marks the pin with a `pinned` file in
   its staging folder; the migrator waits up to ten minutes for it (about 0.1 s in practice), and
   stops the unit before failing if it never comes, so a late pin cannot capture a later ledger.
   The schema step then runs and Concierge restarts as before.
3. The unit, with Concierge serving, runs the whole-ledger integrity and foreign-key check on
   the pinned snapshot, streams the main file through zstd in 8 MiB pieces with a SHA-256 of the
   ledger bytes, flushes every 32 MiB, and stops if free space would fall below the 10 GiB margin.
   It then confirms the main file's size, inode and change times never moved during the copy,
   publishes it as before (read-only, renamed, directory synced, with a verification record that
   also carries `format: zstd`, `sourceBytes` and `sha256`), applies retention and ends the pin.
   Its result is `deployment_migration_copy_written` or `deployment_migration_copy_failed` in
   `journalctl -u concierge-ledger-copy-<ms>`; the unit is not collected, so a failed copy stays
   listed by `systemctl --failed` until reset, while a successful one unloads. The update itself
   is already recorded as succeeded by then. When the pin ends the owner's next checkpoint copies
   the log that built up meanwhile in one larger pass.

What this trades: the old copy was complete before the schema step ran. Now the schema step
runs once the snapshot is pinned, and if the stream later fails (the disk falls below its margin,
an I/O error, the unit is killed) that update has no copy; the pinned bytes return to normal
checkpointing when the pin ends. Room is checked before Concierge stops to make that unlikely.
While the pin is held (an 18 GB ledger: a few minutes for check and stream) the owner's
checkpoints wait and its log grows by what it writes in that time.

Room: the copy plus the 10 GiB margin, where the copy is estimated at the ledger size times the
newest compressed copy's recorded ratio (one half before the first one). The estimate decides
whether older copies the retention would drop are removed first and whether the update starts;
the margin check during the stream is the guarantee. Those older copies are removed in the
serving phase; the ledger is untouched if the update then fails, and the removed copy only
rolled back the previous release, which this update replaces. A failed write or a full disk
stops zstd; it never waits with the pin held. `--backup-only` (control recovery and older
controllers) still writes the plain `VACUUM INTO` copy below, and the combined manual command
streams its compressed copy in-process before migrating. Retention, retirement and the 12 GiB
cap count both kinds; staging left by a killed publisher goes once a newer verified copy exists.
The compressed file is not read back before it is certified: its writes are checked as they
happen, and a restore proves its SHA-256.

Restore: with Concierge stopped, `bun run bot/scripts/migrate-deployment-repair.ts
--restore-copy <copy>.db.zst --restore-to <new file>` decompresses to a new file only, proves
its SHA-256 and size match the record, re-runs the integrity and foreign-key checks, and then
the operator swaps that file in for `state.db` as with a plain copy. `zstd -d <copy> -o <file>`
gives the same bytes without the proof.

After an update is promoted healthy, the promoted release's `migrate-deployment-repair.js
--retire-captured` retires local copies whose purpose has ended (2026-11-04: a 7.5 GB
pre-repair copy and the 2.4 GB damaged ledger from the 2026-10-10 incident held the root
disk at 89%). The off-box backup is `remote-box-backup.service` (nightly restic over
`/root` and `/var/lib`; a night's snapshot is certain to last 14 days, monthly ones a
year). Its last run counts only when it has finished successfully (inactive, exited after
it started); a running unit already reads as success. An automatic pre-repair copy is
removed once its file and verification record last changed before that run started, so
the backup holds that same closed, verified copy: a healthy update has replaced the one it
guarded. The backup's copy of the live ledger is read while the owner writes and is not
treated as a substitute. A database copy kept as incident evidence under
`<state>/incidents/<incident>/` is removed 14 days after it last changed, once that backup
holds it; incidents record no closing, so the window stands in for one. The small exports
beside it stay. When the backup's last run did not finish successfully, or cannot be read,
nothing is retired. restic's partial-success exit (some files unreadable) counts as success
in remote-box's backup script.
A release whose migrator predates `--backup-if-needed` is copied unconditionally, as below.

`bot/scripts/migrate-deployment-repair.ts --backup-only` opens the source read-only and
creates a consistent `VACUUM INTO` backup in a private `.publishing` directory. It checks
integrity and foreign keys on that output, closes SQLite, makes the copy read-only, fsyncs
the file, renames it to the final backup path and fsyncs the directory. A separately atomic,
fsynced verification record binds the verified file identity, size and modification time.
A crash before that record leaves an uncounted copy, never one eligible to evict a verified
backup. Failed temporary output is removed; an existing destination is never replaced.
A backup from an older controller is verified before the new migrator uses it.
The deploy runner keeps the coordinator available during this copy and candidate build.
After the existing provider/capture drain and candidate compatibility checks, it stops
only the coordinator, then runs the candidate migrator with `--schema-only --backup-path`
and that exact backup. The migrator checks systemd's loaded unit, inactive/failed state,
zero main PID and zero control PID before opening a writable connection. An admission
gate alone is insufficient: continuing agent executions still write through the owner.
The schema phase reserves the writer with `BEGIN IMMEDIATE`. Before commit it compares
the resulting catalog against the intended schema, including the SQL of indexes, triggers
and views. For tables it compares column definitions by name, table constraints and
options. This accepts the column order produced by additive ALTER TABLE and retains
historical extra columns. The two known older definitions for deployment reaction targets
and Slack TODO conflict notices are accepted in their exact supported forms. Other
same-name definition drift fails in the transaction. A change to a column's declared
spelling is refused in preflight because startup and Bun row reads use that spelling.
The audit table must remain trigger-free. The migrator verifies the complete inserted
obligation before commit and again on readback. SQLite enforces foreign
keys on migration DML and the importer checks existing child rows when an FK changes
or the referenced parent or its key is replaced. An added index or trigger alone never
causes a historical-row scan. The migrator records an audit obligation in the same commit,
then reopens the ledger read-only and verifies both the schema and the obligation. The
runner starts the coordinator and checks health and adoption. Execution hosts stay running.
The phase log reports schema comparison, recovery pin or verification, schema import,
commit and readback. A failure during commit is uncertain unless rollback can be proven.
The installed coordinator has no ledger schema initialization path. It reads admission
for its sealed application bundle before opening the writable ledger. A changed schema
gets that admission in the same commit as the audit obligation. An unchanged schema
gets the admission after the stopped migrator compares it. If serialized publication
points at a candidate before migration and systemd tries to restart it, the candidate
refuses startup before any schema change. Recovery of an abandoned candidate can
restore the last-known-good release through the existing startup recovery entrance.
Both custody tables require their intended column set and stay trigger-free.
Control recovery uses the same ordering. The combined manual command also requires the
coordinator fully stopped; it cannot run schema work against a serving owner.

### Nightly post-migration audit

On December 25 the request API was unavailable for 233.836 seconds. The post-commit
structural scan took 199.696 seconds [decision: release-checks-under-two-minutes-or-nightly].
The nightly audit uses the [SQLite Online Backup API](https://sqlite.org/backup.html)
through the bounded diagnostic snapshot helper. One detached snapshot can cover several
migrations when it contains each exact committed obligation. The helper pins one read cut
while copying. It releases the cut before the audit runs full
[`integrity_check` and `foreign_key_check`](https://sqlite.org/pragma.html) on the copy.
Those checks certify the structure and relationships present in the image. A later
valid DDL change can remove a committed schema object while leaving its audit obligation.
The audit does not compare the image's catalog with the migration's intended catalog.
The deployment runner and the snapshot step share a nonblocking lock. The runner
checks it before claiming a run, releases it while waiting for providers to drain,
and reacquires it before publication. A busy copy or temporary backup capacity
refusal defers with status 75 and reopens any claimed admission gates. The serving
owner stays in place. A superseding candidate gets its own backup plan while the
owner serves. Once stopped publication starts, a newer push belongs to the next
release. Detached checks continue without the lock.

New migration recovery copies live under `backups/migration-audit/`. A verified
copy supplied by an older controller is hard-linked into that directory with its
verification record. The separate directory protects evidence from older releases whose
retention only scans the normal backup directory. Current eviction, pruning and off-box
retirement skip the exact copies with outstanding obligations. The audit applies
the regular automatic-copy retention immediately after its durable certificate,
so certified excess cannot occupy root space until another deployment.
A retention failure reaches the existing service failure notice. Every subsequent
audit attempts retention, including when another recovery remains unavailable,
the new audit fails, or no migration remains pending. A process interrupted
after certification likewise leaves the copies for that retry. The audit takes
the existing migration-snapshot lock only around retention, while candidate
backup planning takes that lock around its selection and pre-eviction. Full
integrity checks remain detached from the lock. A pending path
protects its canonical recovery name
even when a prior invocation used a state-directory alias. The two locations share
one retention budget for unprotected copies and charge hard links once per image.
An unpublished copy planned by an older controller pins directly into the protected
directory. Pending copies can exceed the automatic cap, so insufficient
space refuses another copy. Audit code has no operation to restore the live ledger.
On the first protected rollout, a verified compressed copy in the older directory
can supply the size estimate. The migrator counts reclaimable physical bytes under
the same combined retention budget and keeps the existing free-space margin.

The existing nightly schedule belongs to remote-box. Its integration invokes
`/usr/local/lib/slack-concierge-deployment/control migration-audit <private-workspace>`
once per nightly cycle, independently of whether restic succeeded. The dispatcher
locks the workspace and pins the selected sealed control artifact. The host must provide a
mode-0700 directory, owned by the caller, outside the live ledger volume. For a
workspace under the separate `/build` mount, the audit reserves 10 GiB of free space
on that volume beyond one full ledger image. It refuses to use this policy if the
mount is absent, shares the root filesystem, or the workspace is on a different
mount. Other workspaces use the regular host disk floor. Run with the existing low-priority backup
resource envelope, a read cap on the backing device and enough time for a 30-minute
copy plus the detached checks. Route nonzero exit, timeout, or interrupted execution
through remote-box's failure notice. Monitor missed nightly invocations on the host.
The source command and nightly integration ship through their respective projects.

The copy limits are 48 GiB, 30 minutes, the workspace's free space reserve and 128 MiB
of source WAL growth checked between SQLite backup steps. The helper flushes in chunks
and rechecks the reserve during the copy and before publication. The audit
removes the private copy after checking, and the next lock holder removes any copy left
by a killed process. A failure keeps the recovery evidence and leaves the obligation
pending. An unverified or failed recovery copy is reported with its exact migration
and does not prevent other migrations with verified recovery copies from being
certified. The snapshot certifies all eligible obligations in one durable receipt.
Retention verifies that receipt is durable before reclaiming any covered recovery
copy. An interrupted or failed attempt cannot undo an earlier certificate. Attempt
and certificate receipts in `migration-audit-receipts/` record release, schema version,
snapshot identity, completion and failures. A nightly run signals earlier interrupted
attempts or obligations older than 36 hours even when the new audit passes.

The canonical connection assigns schema ownership from the actual entrypoint. Deployment
helpers skip journal-mode changes and application/deployment schema initialization; read
commands open physically read-only connections. On Linux, a live schema entrance also proves
it is the systemd coordinator or a migrator with the coordinator fully stopped. Ad-hoc source
rehearsals are refused before opening the canonical live ledger, including path aliases.
Empty-schema rehearsals require the migrator's private temporary directory. The candidate
checks additionally run under bubblewrap with the live state directory inaccessible and
capabilities dropped, inherited by their descendants. Raw SQLite or file-copy code in a
fixture therefore cannot reach production. These are executable boundaries, not a claim
that unrestricted root operators cannot bypass operating-system policy deliberately.

The machine's command wrapper runs the current installed raw-copy guard before selecting
the session's pinned semantic hook. This applies to already-running agents too. Its guard
is pinned to the verified installed artifact so rolling back the application cannot remove
it; a missing or failed guard refuses commands. The Mac source installer seals that small
guard under its machine hook directory. Neither installation restarts provider turns.

Older providers can still inherit the live ledger setting. The current machine guard
refuses package runner launches that can import Concierge modules before a check chooses
scratch state, and names the sealed `private-code-command` entrance in its refusal.
That entrance accepts quoted release notes containing shell punctuation. Real shell
chaining, command substitution and a second unwrapped package launch remain refused;
the guard checks the command shape without executing the release.
The protected code entrance uses two nested mount namespaces on Linux. The outer one
hides the live Concierge directories and any loop-mounted ledger backing image. The
inner, less privileged one locks those mounts while granting only the capabilities
needed for a release's read-only
Thinkering page view. The page check can create its overlay and its own mount
namespace, but cannot remove the outer ledger mounts. Ordinary candidate checks
still run with all capabilities dropped.
Ordinary Python and Node parsing, router output pipelines and read-only SQLite queries (the
sanctioned live read is `scripts/ledger-read.py`, see the diagnostic snapshot runbook)
remain available. For request status and results, use `router-actions.sh sessions get`
with the exact request ID and source pair; it reads through the owner API.
The raw-copy check recognizes copy tools in command position, so words such as
`install` in a quoted reply are ordinary message text. A standalone session helper
call is handled as an owner API call; a chained shell copy is still checked.
The agent-ecology committee's direct `open --help` and `twin --help` commands are
recognized as argparse help, matching their already-allowed Python module form. The
guard still checks the command text and inspects that script for other actions; see
[the committee help failure record](../incidents/2026-11-06-committee-help-copy-guard.md).
The machine wrapper makes this current check authoritative before invoking an
older running agent's pinned semantic hook. At installation it derives a compatibility
copy from each retained, recognized bundled hook, removing exactly its duplicate
raw-copy decision. Dispatch keys that copy to the unchanged original's SHA-256;
unrecognized bundles retain their original fail-closed behavior. This keeps later
semantic refusals and notices reachable for old runs rather than suppressing a result.
New semantic hooks skip their duplicate raw-copy pass after the wrapper check.
Claude's launch settings use that same machine wrapper when installed, so their
additional hook runs the same current decision before its pinned semantic pass.
The private entrance creates fresh temporary ledger and capture paths
before executing any requested code and applies the same Linux mount isolation as release
checks. Use the exact installed command printed by the guard, followed by `--` and the
check command. For that exact entrance the raw-copy check reads only the typed command,
not the source of the scripts it runs: fixtures name live paths and copy commands as test
data, and the hidden live mounts, not text matching, keep their code from the ledger. Router API commands and ordinary shell inspection remain available outside
it; inside it Concierge is hidden, so router commands and fresh Claude launches refuse at
once with that explanation instead of waiting for a restart. This
closes the observed old archive-check import path; shell text checks are not a security
boundary against arbitrary root code. The private command's inaccessible live mount is
the execution boundary for approved rehearsals.

The candidate's `database-safety-fixture.ts` exercises failed backup verification, publication,
retention with an incomplete newest filename, raw-script command refusal, and the real release
read command while a separate connection holds the writer. The accepted-input fixture owns
the F1/F2 admission checks. The key-change watcher opens the ledger only when a key changed;
its ordinary minute check has no ledger connection.
An existing writable helper connection explicitly selects Bun's `readwrite` mode as well as
`create:false`: `create:false` alone produced `SQLITE_MISUSE` after the October 10 activation.
The private packaged-controller fixture opens both read and writable helper roles under a held
writer, so this failure cannot hide behind the successful read-only check again. Command-guard
source inspection applies to executed scripts, not files merely read by `rg` or `sed`.
When the canonical directory is accessible, the gate exercises the packaged controller with
private state mounted at the canonical path but configured through its original temporary
path outside home. The database's matching device/inode identity still selects live-entrypoint
policy; a scratch owner socket returns the expected missing-release result and records that the
packaged controller actually used the owner read while a separate database writer is held.
The test-mode home-directory guard remains enforced. Configuring the child with the
canonical home path instead caused incident `deb48b05` on October 10: the guard correctly
refused the child before its `lkg` command could report a missing release. This candidate-owned
check is also consumed by the preceding installed builder, so the correction needs no control
replacement. No tests or reviews were run by the autonomous repair; activation and health
proof remain with the normal detached controller.
Inside an already isolated check, descendants inherit the inaccessible directory rather
than trying to create another user namespace. "Already isolated" means the directory refuses
access or is the boundary's own mask (an empty, mode-000 tmpfs) seen from inside a nested
user namespace, where inherited mounts are locked. In the initial namespace (an agent shell
under systemd's mask) root could unmount that mask, so the launcher still wraps. The private code entrance
keeps permission override for its mount-capable children, so the mask reads as accessible
there, and a permission probe alone sent the database-safety fixture into a nested namespace
the kernel refuses ("setting up uid map", 2026-11-17). Through that entrance the fixture's
ledger-opening children carry their own scoped test authorization, because the entrance marks
everything it runs as a test; they open only the fixture's temporary ledger. Run it with the
installed entrance followed by `-- bun run bot/scripts/database-safety-fixture.ts`; it reports
fresh-boundary coverage as `not-exercised` there. The wrapper supplies its own device directory,
which Bun requires to start. Owner startup and the checkpoint worker report their actual
SQLite version and source identity through the existing bounded application log.

The database-safety gate always checks that a child cannot read an existing canonical ledger
directory. Its fresh-launcher overlay, locked-mount and loop-backing-image assertions require
the canonical directory to be accessible before isolation, just like its packaged-controller
assertions. Inside candidate preparation, both the preceding and current builders have already
hidden that directory and dropped all capabilities; asking the candidate launcher for private
mounts cannot restore them. The gate reports fresh-boundary coverage as `not-exercised` there,
while retaining the inherited ledger-access refusal check. This does not prove the new
launcher's fresh-boundary behavior or weaken the builder's sandbox. Incident `aef2992f` failed
because a fresh overlay assertion was run inside the inherited boundary. The correction is
candidate-owned and does not require replacing the installed controller.

The preceding sealed builder masks the ledger backing image with `/dev/null`, rather than
the newer inaccessible character device. Release-check descendants reuse that legacy mask
only when the canonical database boundary is inherited, the process is in a non-initial user
namespace, and the image is a character device with `/dev/null`'s device identity. The old
builder drops capabilities, so attempting to upgrade its mask in a child fails at uid-map
setup before the ledger-refusal check can run (incident `15e3ccf9`, November 17). This narrow
compatibility path preserves isolation from production bytes; it does not claim denied-open
acceptance for the legacy placeholder. Unmasked images still require isolation, and new
agent launches retain the stricter inaccessible-device boundary. The candidate-owned
correction can be consumed by the installed builder without replacing sealed control.
No tests or reviews were run for this repair; integration, activation and health proof belong
to the external supervisor and normal detached controller.

The legacy Slack input-claim repair runs once on each ledger through this schema
import. Existing claims keep ownership. Missing claims are filled from the oldest
ordinary or comparison turn before considering the oldest steering. The repair's
completion and both passes commit together, so a failed import leaves the repair
eligible on retry. Live legacy writers already claim each message in the same
transaction that establishes its turn or steering placement. Native admissions,
including recovery, keep their own accepted-input identity.

The migration also builds the outstanding unsent steering projection once
and records the legacy retry normalization once. The latter clears the old
banked retry label, preserves explicitly chosen continuation times, then
normalizes any remaining old retry labels. Both completion records commit
with their changes. The previous binary's steering index stays available for
application rollback.

The first rollout also seeds pending native attention, failed-return audits and
explicit Inbox review selections from retained history. Subsequent owner
starts use the maintained records. The legacy recent provider-refusal catch-up
records completion on its first owner pass. Normal provider failures already
retain their continuation in the same transaction as the failed turn.

The first release carrying this repair builds the recovery indexes and may still
read historical rows in the stopped-service window. Later releases skip the
completed backfill. The [December 25 incident](../incidents/2026-12-25-release-startup-history.md)
records the installed baseline and the disposable-ledger checks.

Machine backups remain owned by `/root/workspace/remote-box` and include
`/root`, `/etc`, and `/var/lib`. To restore Concierge state:

```bash
/root/workspace/remote-box/scripts/restic.sh restore latest --target / \
  --include /root/.local/state/concierge/state.db
systemctl restart concierge-bot
```

Restore capture state separately from
`/var/lib/concierge-capture/state.db`, then restart `agent-inbox.service`.

## Runtime dependencies and service shutdown

The service unit refuses direct manual stops and restarts. The deployment controller
creates a short named systemd unit that
conflicts with Concierge, waits for the ordered indirect stop, and then starts the
selected release. The unit's journal description carries the deployment run and
stage. Install the controller support in one release before installing the refusal
in the service unit: an older controller cannot stop a unit that refuses manual
stops. Automatic crash recovery remains systemd-owned.
Query `journalctl -u 'concierge-deployment-stop-*' --since '<time>'` beside
`journalctl -u concierge-bot.service` to join a planned stop to its run and stage.

`concierge-bot.service` runs the stable launcher at
`/usr/local/lib/slack-concierge-deployment/launch`. The launcher executes the
verified artifact selected by `/var/lib/slack-concierge-deployment/current`.
Its pre-start recovery command and the repair unit execute through
`/usr/local/lib/slack-concierge-deployment/control`, which resolves only the
verified immutable control artifact.
The service keeps `KillMode=mixed` and `TimeoutStopSec=5min`: graceful stop signals
only the main process while valid provider children drain; forced kill applies to the
cgroup. The deadline is safe because deployment is the only thing that stops this
service and it restarts only at an idle turn boundary, so a stop that outlives five
minutes is a wedged shutdown, never a running turn. On 2026-09-17 the previous
`infinity` let one wedged stop hold provider admission for 79 minutes.
A graceful stop logs `service_drain_started` before it waits on anything, closes the
owner event streams that Thinkering subscribers hold open, stops the request surfaces,
then waits for active turns. Bun's graceful server stop resolves only after every
in-flight response ends, so a stop that sits in `deactivating` without that log line is
blocked before draining, not waiting on turns. systemd force-kills it at the five-minute
stop deadline and the pending restart proceeds; `systemctl kill --kill-whom=main
--signal=SIGKILL concierge-bot.service` does the same sooner. Until then the held
deployment gate queues every session input as `DEPLOYMENT_HOLD`.

At the start of a planned drain, the Codex session observer stops accepting
notifications before the first awaited shutdown step. Its in-flight provider
reads check that stop before writing lifecycle or history observations. It
rejects pending reads and terminates only its separate App Server bridge at
drain entry, without waiting for the bridge's stream-write callback. The next
owner refreshes those observations from the App Server after its request API
opens; the observer does not own turn or request custody. An orderly stop does
not mark those sessions disconnected. This keeps observational ledger writes
from blocking the capture worker's stop during a release. Actual connection
loss while serving still records uncertainty. The 2026-11-06 06:43 release showed a
9.290-second lifecycle write lock wait after drain began and a 9.304-second
capture stop despite claim cancellation; this ordering addresses that measured
overlap without changing capture delivery acknowledgment or adoption.

`capture_delivery_stop_timing` divides the capture worker's release stop into
the synchronous queue-claim cancellation (`abort_ms`) and the remaining join
(`join_ms`), with `activity_at_stop` identifying whether it was claiming,
delivering, or between requests. Compare this line with `owner_task_blocked` and
the `capture_delivery` drain-step duration before attributing an unmarked pause
to cancellation. Delivery acknowledgment remains awaited to preserve its exact
receipt.

The server's local-turn drain decision uses the open hosted-execution records already
mirrored by its active dispatches. The 2026-11-06 08:13 release spent 3.841 seconds
preparing a ledger statement for that decision after closing request surfaces, even
though the installed index and query plan were correct. Keeping the exact custody
classification current as execution records change removes that ledger read from the
offline interval. The next coordinator still reads the durable records when adopting
those turns. Mac shutdown rechecks hosted custody when its pending release cancellation
actually reaches a provider. Turns still preparing when drain starts are returned to
their exact queue position before cancellation is considered complete; a person's Stop
remains a separate, stronger request. Fresh hosted provider admission is checked after the
durability wait, before any hosted execution intent is retained.

The unit starts the already-installed managed Codex App Server if it is absent,
but ordinary deployment and autonomous repair never update, stop, or restart
that daemon. See [Codex App Server lifecycle](CODEX-APP-SERVER.md).

Capture ingress retains the historical `agent-inbox.service` name and its
separate unprivileged identity. Its security and queue ownership are documented
in [capture ingress](../architecture/CAPTURE-INGRESS.md).

### Retry and background-job signals

The Concierge service journal records `retry_budget_exhausted` with the operation,
attempt count, elapsed time and last error. Peer reply deadlines also record
`session_peer_reply_deadline_exhausted`. A retry deadline never stops the first
attempt, and a peer reply's window counts from the current process's first send,
so a reply stored before a restart or sleep is always tried. Replies are forwarded
by their own task, apart from the status notify. The same exhausted episode places one
service message in the native Inbox's Needs attention list; it starts no provider
turn. Inspect with `journalctl -u concierge-bot.service -u agent-inbox.service
--since today` and search those event names. The ledger keeps the one-time notice
and breaker state; the normal owner of recovery is the agent handling the named
request or deployment. The status endpoint's `deployment.sessions` lists each
running session holding an update, with the description, age and last notice for
each background job. The drain command reports the same jobs. A failed deployment
run with an uncertain external effect still stops for recovery instead of replaying
that effect automatically.

## Release and Git operating rules

### Update notes for every commit

- **Every commit carries an `Update-note:` line — one sentence in product language about what
  that change does, addressed to him, no code terms. Documentation is included: an instruction
  change alters how agents behave, which is exactly what he wants to know about. `internal` is
  retired.** He threw it out on 2026-09-23, reading a notice that
  hid a change because its author had marked it invisible: *"I do not understand what you mean by
  changes. Nothing you see … I'm not asking for updates only in the visual aspects of it. I need to
  understand, look, what the back end is going … every single thing that is, we are changing, every
  update is gonna matter, right? It's a change that you're making. What is it? … Yes, maybe I don't
  visibly see, but who cares? That's not what the updates are talking about. Do you think every
  single feature that we're launching here is like something that I visibly see?"* So a change to
  how a conversation picks its account is described exactly like a change to a button: "a
  conversation now keeps the account it started on". Say the
  consequence when waiting has one ("until this lands, questions you cannot answer still count
  as waiting on you"), because that is the only honest way he can tell an urgent update from a
  routine one: no severity is derived anywhere, and a label nothing populates would be worse
  than none (his question, 2026-09-22: "I can't tell how important it is for us to install
  that"). thnkr.ing shows those sentences,
  and only those, while a Concierge update waits for his sessions to finish, so he knows
  what is about to be applied; commit subjects are shown only when a change has no sentence. A note can be added
  to an already-pushed commit with `git notes --ref=refs/notes/update add -m "<sentence>"
  <commit>` followed by `git push origin refs/notes/update`, and that note wins.
  Published release history uses these same sentences for each change inside a pull-request
  merge; the merge itself is only delivery metadata. See [release history](../contracts/session-owner-v1.md).
  `release-history.ts` reads them, never remembering one, so a note written or corrected while
  an update waits reaches him on the next read; the wait payload carries them. **Write the note
  when you commit.** The `post-commit` hook says so, to you, while you are still there; it warns
  and never refuses, because a missing sentence must not stop a fix from shipping (Tejas,
  2026-09-22). Release time is too late to start: the release asked the authoring session, and
  on 2026-09-22 that ask sat in the queue of a session whose running work was itself blocking the
  release, so he was shown a waiting update and nothing about it, twice in one evening (captures
  `d0781019`, `d5881417`). That mechanism is removed. **An update is never hidden from him**: a
  change still missing its sentence is shown with its own commit summary instead, which is ours to
  close, not a reason for his notice to stay silent. A note pushed from another machine is not
  readable here until `refs/notes/update` is fetched into this checkout. The note is read whole:
  an editor wraps a long sentence at the commit margin, and reading only its first line published
  half a sentence to him three times in one evening.

- Deployment migration opens the ledger through `state-database.ts` and reserves one outer
  SQLite writer transaction before loading application and deployment schema. Deployment
  commands import that connection directly; they must not initialize unrelated application
  schema as a side effect of claiming or inspecting deployment ownership.

- Use isolated task worktrees for concurrent changes. Code and host configuration travel
  through their Git origins; host services belong in remote-box. Never hand-edit installed
  units or copy source into a service checkout.

### Worktree rebases

From a linked task worktree, run `scripts/rebase-worktree.sh` to fetch and rebase
onto `origin/main`. The command uses `git stash create` to obtain the exact object
ID for tracked and staged changes, pins that object under `refs/worktree/` for this
worktree, then restores from that ID after the rebase. It never reads, pops or drops
the repository-wide stash stack, so another worktree's stash activity cannot change
which object is applied here. A clean worktree rebases without saving anything.
It refuses a branch already on the remote before touching local changes: pushed
history is never rebased. Use a new task worktree for follow-up work.

Untracked files make the command stop before changing the worktree because `stash
create` does not include them; stage or commit them first. If the rebase stops, the
saved object remains pinned. Resolve or abort the rebase, make the worktree clean,
then run `scripts/rebase-worktree.sh --restore`. If applying the saved object
conflicts or is interrupted, the saved object and an attempted-restore marker
remain. The command refuses a second apply, including from a clean tree.
Resolve the partial result, compare it with the saved object shown in the error,
and run `scripts/rebase-worktree.sh --finish <saved-object-id>` only after all
paths are resolved and the intended changes are present. `--finish` requires the
exact ID, no unresolved merge paths, and visible local changes; run it before
committing the resolved changes. It then releases both private refs.
Do not use bare `git stash pop` as a rebase restore: its default target is the
shared stack's current top, which can belong to another worktree.

- The managed pre-command guard refuses writable delegated Codex CLI launches from a
  repository's canonical checkout and gives `wt <task-name>` as the recovery command.
  Read-only reviews remain allowed. During deployment, the runner commits modified
  and untracked shared-checkout files to a timestamped preservation branch and linked
  worktree before pulling and posts the file list and location to the native Inbox's
  Needs attention path without a provider turn; a failed preservation stops the
  update with its Git stash retained. A recorded Git-update failure gets one retry
  after the checkout is clean, checked by the owner once per minute without a push.

- **Failed updates are retained and assigned to agents.** `status.deploymentStuck` still
  reports every failed run since the last success for investigation; the autonomous repair
  owns it first, and parked, unowned or never-started updates go to the standing repair
  agent. The workspace update line shows pending changes waiting on his work, not raw
  deployment failures; an agent reaches him through Needs attention only for an action
  he alone can take (Oct 12 report `c5e7bda7`). The earlier 2026-09-23 request to
  expose failures (`c60c6162`) is superseded for failures by that report; pending update
  visibility remains. **A deployment target that no branch has is abandoned, not chased.** A force-push leaves the
  commit a webhook recorded on no branch; every deployment then installs main, ends with that
  commit still unmet and starts the next one. Nine ran in eleven minutes on 2026-09-23, each
  restarting the service and draining his sessions, while his update notice never cleared
  (capture d526a570). `observeDeploymentDesiredCommit` cannot see a rewrite — every later push
  reads as `divergent`, so the unreachable commit is kept forever — and the worker now resolves
  the desired commit against the repository before asking for a run, adopting main's head once
  and saying so in the log (`deployment_desired_commit_rewritten`).

- An update that never started is the same fact: a commit that should be
  running, with no attempt in flight and none for longer than a deployment takes to begin, is
  reported with no attempts to count — today's failures began exactly there, with a wake loop
  that kept the runner from starting. Anything that changes how a failed or unstarted run is
  recorded keeps that read working, and nothing may claim a retry the record does not show.

- Concierge delivery sends a proposed commit to a topic branch; GitHub's required release
  check must pass before it advances to `main`. End the provider turn so
  the existing detached worker can reach an idle boundary. Do not manually restart the
  service, wait for its deployment, add a deployment waiter, or restart the shared Codex
  App Server. The established deployment/repair owner handles rollout and health.
  Human input `1789510460.238219` explicitly authorizes the bounded native Inbox recovery
  exception: `bot/scripts/native-pipeline-continuation.ts` enrolls the current live source
  before yielding; remote-box's single safeguard observes deployment readiness/deadline
  and admits one service continuation through the existing native queue. It never
  deploys or runs a provider. Stop/pause/archive cancel it. See the native Inbox contract.

- **No Claude agent sits blind on a build.** The same command guard refuses a Claude Code command
  that waits on a shared host build slot unless it runs with `run_in_background`
  (`bot/src/foreground-build-policy.ts`, which reads slot use from the script's source, so a
  project marks a long command with `agents-run-this-in-background`); Codex already yields. A
  foreground build froze the canvas voice repair for ten minutes while Tejas waited (2026-11-01).

- **No agent search crawls the whole machine.** The same command guard, in the machine hook's
  current-release pass so running agents get it at once, refuses a recursive search (rg, grep -r,
  find, fd, ag, ack, ls -R, tree, Claude's Grep and Glob) starting at `/`, `/proc` or a process's
  `/proc/<pid>/cwd|root|fd`, unless it is depth-bounded to 2; the refusal points at `pgrep -af`,
  `/proc/<pid>/cmdline` and `readlink /proc/<pid>/cwd` (`bot/src/whole-machine-crawl-policy.ts`).
  One rg through every `/proc/<pid>/cwd` ran at about 5 CPUs for 4.5 minutes on 2026-11-05
  (`docs/incidents/2026-11-05-agent-search-crawled-every-process-folder.md`).

- **No agent touches a live provider sign-in.** The same command guard refuses a command or file
  tool that moves, removes, truncates, re-permissions or writes over a live login file
  (`.claude-accounts/<home>/.credentials.json` or `.oauth-token.json`, `~/.claude/.credentials.json`,
  Codex `auth.json`), including one sent through `ssh` from the Mac; reading and copying *from* it
  stay allowed (`bot/src/live-credential-policy.ts`). Sign-ins change only through Accounts; drills
  use a throwaway home under `/tmp` or Concierge's sign-in outage drill. A live check renamed
  hey@tejas.nyc's login for a minute on 2026-12-02 and really signed the server out
  (`docs/incidents/2026-12-02-claude-signin-lapse-silenced-concierge.md`).

- **Pushed history is never rewritten, and the system refuses it.** No forced push, and no
  amending or rebasing a commit that is already pushed; a pushed mistake is fixed with a new
  commit. Rebasing, amending or resetting unpushed work stays allowed. Three layers, one rule:
  `bot/scripts/history-guard.ts` (decision in `history-rewrite-policy.ts`) refuses the command
  before it runs, for Claude through `--settings` on every Concierge run and Claude's managed
  settings, and for Codex as a managed PreToolUse hook; git's pre-push
  (`scripts/git-hooks/refuse-history-rewrite`) refuses the push itself in every checkout through a
  machine-wide `core.hooksPath` whose dispatcher still runs each repository's own hooks; and this
  repository's `.githooks/pre-push` runs the same check because its own hooks path overrides the
  machine's. `install-codex-stop-hook.sh` installs the managed layers and the system git hooks
  (remote-box's deploy; the Mac's password step), and `install-mac.sh` installs the git hooks for
  the Mac user on every unattended update. GitHub ruleset `23901100` also refuses rewriting or
  deleting this repository's main. Source: a session amended a pushed commit and force-pushed it
  on 2026-09-23, and nine deployments chased the vanished commit; Tejas: "Why are we like, you
  know, force pushing … add changes and just, like, not remove changes."
  The pre-command hook must answer inside the providers' 20 s hook limit, because Claude Code
  runs the command when a hook times out. It checks the command text first (a force push is
  refused without touching the repository) and asks the repository with a fixed number of git
  processes whatever its branch count; on 2026-12-21 one process per branch over thnkr.ing's
  1,927 branches took 19-25 s and three commands, a force push among them, ran unchecked.
  The same pre-command hook, when it refuses nothing, names a website's runbook to an agent about
  to open that site in a browser (`agent-browser open|goto|navigate`, or an MCP navigate call):
  `bot/src/site-runbook-notice.ts` asks the `website-runbooks` skill's `site-runbook --json`
  lookup and returns its answer as `additionalContext`, once per domain per provider session,
  skipping local hosts and his own apps, never blocking, silent when the lookup is missing.
  Built 2026-10-06 for the website-runbooks work (Inbox capture `7b0dae00`).
