# Concierge

Concierge runs and coordinates AI agent sessions for a single operator across
an always-on Linux server and a Mac. [thnkr.ing](https://thnkr.ing) is the
authenticated workspace where the operator talks to agents, sends captures
to the Inbox, and follows work through threads and topics. Concierge owns the
durable records behind that experience: which session received a message,
what work it accepted, and where the result belongs.

The repository retains its original name, `slack-concierge`. Slack was the
original interface and is now a retired product surface. The current system
uses native sessions and the thnkr.ing Inbox.

## Where the system runs

| Component | Role |
| --- | --- |
| **thnkr.ing** | Presents sessions, the Inbox, threads, and attention state. Its server-side capability host supplies authenticated capabilities such as browser-backed provider conversations. |
| **Linux Concierge** | Runs continuously under systemd. It owns the native Inbox, accepts captures, runs server-side sessions and schedules, and coordinates work that crosses machines. |
| **Mac Concierge** | Runs under launchd and owns sessions that need a Mac checkout, local files, or a Mac-only tool. The destination machine resolves the project's working directory for a new session. |
| **Provider runtimes** | Run turns and return output through provider-specific adapters. Claude Code uses streaming CLI processes, Codex uses App Server, and Google's Antigravity uses a supervised CLI. ChatGPT and Gemini web conversations run through thnkr.ing's capability host on the server. |

Each Concierge instance keeps its own SQLite ledger for accepted inputs,
queued turns, executions, and request obligations. The peers exchange
addressed requests and results over an authenticated private API and expose
their sessions through shared discovery. A sleeping Mac can leave work
waiting for that peer. The Linux owner continues handling its own work.
See [session ownership](docs/architecture/SESSION-OWNER.md),
[peer instances](docs/runbooks/PEER-INSTANCES.md), and
[provider sessions](docs/architecture/PROVIDER-SESSIONS.md).

## From capture to result

Say the operator captures a report about a build failing on the Mac. Concierge
records the original input and its source. The Inbox agent files it into a
thread under the relevant topic and can ask a project session on the Mac to
investigate. The Mac session receives the addressed request, works in its
local checkout, and replies against that request. Concierge delivers the
result back into the original Inbox thread, where the operator can follow up.

The Inbox thread is where the operator follows the work. The worker's
session is the durable agent conversation where the work runs. An agent can
also ask another session directly and receive its reply there. Each request
retains its source, destination, and settlement, so an agent's turn ending
and its assigned request being resolved are separate events. Standing agents
give recurring work a named role and a bound session, with schedules or
watches that can wake it.

See the [capture runbook](docs/runbooks/THINKERING-CAPTURE.md),
[Inbox contract](docs/contracts/native-inbox.md), and
[agent session commands](docs/runbooks/ROUTER-ACTIONS.md#agent-session-communication).
The same runbook covers [standing agents](docs/runbooks/ROUTER-ACTIONS.md#standing-agents),
and the [watch architecture](docs/architecture/WATCHES.md) explains
event-triggered work.

## How sessions behave

- **Identity and continuity.** Concierge gives each session an address and
  records its provider conversation separately. Accepted turns resume the
  exact binding. Capabilities such as steering, Stop, and fork depend on
  the provider.
- **Turn control and recovery.** Concierge records input and dispatch
  identity, controls admission to each session, and reconciles surviving
  executions after a restart. Stop targets a specific run. If delivery is
  uncertain, the owner preserves that uncertainty and looks for evidence
  before any further dispatch.
- **Outcomes and attention.** Session turns record whether they finished,
  have a response to read, need the operator, or failed. Requests track
  their own disposition and return destination. thnkr.ing uses these
  records to show what needs attention and where to pick up.

See the [turn lifecycle](docs/architecture/TURN-LIFECYCLE.md) and
[session owner API contract](docs/contracts/session-owner-v1.md).

## Reading and running the repository

- [Documentation index](docs/README.md) points to current architecture,
  contracts, runbooks, and historical records.
- [Execution host](docs/architecture/EXECUTION-HOST.md) and
  [runners](docs/architecture/RUNNERS.md) cover how sessions start, where
  provider processes run, and how work reaches the right machine.
- [Deployment runbook](docs/runbooks/DEPLOYMENT.md) covers the Bun runtime,
  release checks, sealed Linux releases, migrations, and recovery.
  [Peer setup](docs/runbooks/PEER-INSTANCES.md) covers Mac installation.
  This repository documents a single-operator installation with its own
  provider sign-ins, registered projects, and thnkr.ing connection.
