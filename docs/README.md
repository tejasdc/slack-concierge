# Slack Concierge documentation

Human instruction 1789490492.818709 (Sept 15) disabled agent-run test suites; on 2026-09-29 Tejas narrowed it: agents check their work end to end on the real system, through their own marked entrance, before saying it is done, and write no unit tests to fill that [decision: agents-check-real-end-to-end-behavior]. The suites and sandbox directions below stay disabled and superseded.

**Current direction:** thnkr.ing is the product surface. Tejas deprecated Slack and ended
Slack feature parity, Slack-specific tests, sandbox runs and mandatory review/testing cycles
in inputs `1789490232.840229` and `1789490293.092859`. The [agent guide](../AGENTS.md)
owns that delivery policy. Older Slack runbooks and acceptance receipts below are retained
history, not gates for new Thinkering work.

The [agent guide](../AGENTS.md) is the short loaded index for project-wide agent
behavior. Current implementation details live in the architecture and contracts below;
repeatable operations live in runbooks. The
[pre-index guide](archive/2026-11-03-pre-index-agent-guide.md) preserves the former
wording and Tejas's quoted reasons as historical evidence, not current instructions.

Use this index to distinguish current operational truth from reviewed history. Source, manifests, config, and focused tests remain authoritative for executable behavior and constants.

## Architecture

- [Selective Lab conversations](architecture/LAB-CONVERSATIONS.md) — independent initial answers, revisioned add/remove rosters, explicit selected follow-ups, participant conditions and original provider-output custody.

- [Unified session ownership](architecture/SESSION-OWNER.md) — the sole session/input/request ledger, authenticated Thinkering surface, removable Slack adapter, native controls, source custody and consultation policy.
- [Runners and the owner on its own app server](architecture/RUNNERS.md) — what ties the owner to the agents' machine, the agents' network entrance with signed tokens, the runner lease protocol and the cut that moves turns onto runners.
- [Turn lifecycle and durable projections](architecture/TURN-LIFECYCLE.md) — runtime ownership, Slack-visible terminal projections, recovery, and provider-process liveness.
- [Provider sessions, comparisons, and forks](architecture/PROVIDER-SESSIONS.md) — provider binding and the two explicit child-session surfaces.
- [Slack input, steering, and channel surfaces](architecture/SLACK-INPUT.md) — durable input classification, steering, inline capture, Canvas, links, and files.
- [Router session search](architecture/ROUTER-SEARCH.md) — derived routing corpus, exact historical Slack roots, channel/cutoff eligibility, and clarification on unresolved resume signals.
- [Questions to Tejas carry a micro UI](architecture/MICRO-UI-QUESTIONS.md) — the needs_you / needs_decision check against thnkr.ing's micro UI catalogue, its per-provider count and when observation becomes refusal.
- [What came before](architecture/EARLIER-WORK-IN-REQUESTS.md) — earlier requests, sessions and diagnosed failures Concierge puts into every work request, the first-reply statement, and how handed-off, archived and paused sessions still answer.
- [Routed requests and execution dependencies](architecture/ROUTED-REQUESTS.md) — service-owned user publication, serialized Slack intake, explicit quiet waiting, and fixed execution dependencies.
- [Agent Sessions App Home](architecture/APP-HOME.md) — the private session dashboard, bounded read model, exact interactive controls, title synchronization, and refresh ownership.
- [Capture ingress](architecture/CAPTURE-INGRESS.md) — external routes, request authentication, durable delivery, deployment gating, and operational checks.
- [Trusted-root deployment repair](architecture/DEPLOYMENT-REPAIR.md) — immutable releases, last-known-good restoration, root repair/review sessions, integration, retry, and crash recovery.

## Runbooks

- [Grafana operational alerts](runbooks/GRAFANA-ALERTS.md) — private native webhook contact, bot delivery, bounded machine investigations, sandbox proof, and activation handoff.

- [Deployment and autonomous repair](runbooks/DEPLOYMENT.md) — drain-aware rollout, root repair, service shutdown, and restore boundaries.
- [Peer instances](runbooks/PEER-INSTANCES.md) — the Mac Concierge under launchd, the token-guarded tailnet owner API, and cross-instance `sessions ask --peer`.
- [ChatGPT answer obligations](architecture/CHATGPT-ANSWER-OBLIGATIONS.md) — exact task custody, acknowledged native returns, source-bound tool-read confirmation, handling, and retained repair.
- [Historical Slack sandbox testing](runbooks/SANDBOX-TESTING.md) — disabled procedure retained for provenance; do not run its lanes or tests for current work.
- [Historical Slack integration acceptance](runbooks/LIVE-ACCEPTANCE.md) — disabled procedure retained for provenance; do not use it as a release gate.
- [Codex App Server lifecycle](runbooks/CODEX-APP-SERVER.md) — shared-daemon ownership, updater restart semantics, version inspection, non-disruptive staging, and repair.
- [Slack app administration](runbooks/SLACK-APP-ADMINISTRATION.md) — manifest-first app features, OAuth scopes, reinstall, and verification.
- [Router action helper](runbooks/ROUTER-ACTIONS.md) — user posts/resumes/uploads, bot audit replies, exact message receipts, and read-only recovery.
- [Thinkering captures](runbooks/THINKERING-CAPTURE.md) — notes and bug reports through the authenticated capture contract, frozen content, receipts, session-identity boundaries, credentials, and safe sandbox integration.
- [Channel creation, adoption, and scaffold migration](runbooks/CHANNEL-ADOPTION.md) — canonical project shape and safe reconciliation workflows.
- [systemd unit inventory](../systemd/README.md) — repository-owned units and pointers to their runbooks.

## Security

- [Agent security review, 2026-10-07](security/2026-10-07-agent-security-review.md) — threat model of what agents can reach (Gmail, texts, server, Mac, DNS, password form), where login codes arrive, ranked protections (codes withheld from agent mail reads is live), the account inventory to move off his personal Gmail, and the vault-address migration plan. Sources: [research notes](security/2026-10-07-research-notes.md).

## Plans

- [Why Claude-backed sessions feel worse than Codex-backed ones](plans/2026-09-17-claude-session-parity.md) — research and recommended approach, not implemented: per-turn process restart measured against the warm Codex thread, the interrupt-and-retype steering path against Claude Code's documented streaming-input command queue, and the in-flight message indicators and copy that narrate both. Includes the delivery-certainty evidence — 15 of 15 "delivery uncertain" messages present in the provider transcript, echoes retained for 9 of 24 — and the principle that the owner resolves uncertainty rather than rendering it.
- [Unified session convergence](plans/2026-09-15-unified-session-convergence.md) — approved joint delivery and exact amendments: one Concierge owner, Thinkering consumer, Slack removal acceptance and restricted historical consultation. Its [wire contract](contracts/session-owner-v1.md) pins consumer and capability fixtures.
- [Session communication for Concierge-owned sessions](plans/2026-09-14-session-communication.md) — the earlier narrowed Slack delivery: router-index discovery, exact addressed requests, asynchronous correlated returns, and one overdue inspection. The subsequent convergence proposal extends its surface boundary.
- [Agent communication from the Thinkering exchange](plans/2026-09-11-agent-communication.md) — retained observation of direct conversation, steering, idle resume, and handoffs; its narrower scope recommendation is superseded by the durable-session proposal.
- [Repair agent lifecycle and controller recovery](plans/2026-09-10-repair-agent-lifecycle.md) — proposed correction for the observed correction-resume loop, finite supervisor attempts, exact control-code execution, and terminal failure visibility; includes Claude Fable 5.1 design review.
- [Router session-search implementation](plans/2026-09-09-router-session-search-implementation.md) — reviewed design delivery, deterministic checks, exact-source Slack sandbox evidence, and deviations.
- [Durable per-session turn queue](plans/2026-08-20-durable-session-turn-queue.md) — reviewed FIFO admission, restart, drain, and Slack-status contract for contending provider turns.
- [Codex Remote and canonical TODO synchronization](plans/2026-08-19-codex-remote-and-todo-sync.md) — historical implementation plan; current one-way TODO projection behavior is documented in [Slack input ownership](architecture/SLACK-INPUT.md).
- [Event-driven Codex Remote observer](plans/2026-08-24-codex-remote-event-driven-observer.md) — reviewed replacement of periodic transcript scans with pushed App Server events and wake-driven durable delivery.
- [Preserve the Slack root request above its cumulative TL;DR](plans/2026-08-25-preserve-slack-root-request-with-tldr.md) — implemented minimal projection that keeps the request above the summary, truncates only the request at Slack's text limit, and does not repair historical roots.
- [Native Agent progress messages](plans/2026-08-26-agent-progress-messages.md) — historical implementation plan for the native in-place progress transport; current bounded history, steering-only successors, planning, and Stop behavior are documented in [the turn lifecycle architecture](architecture/TURN-LIFECYCLE.md).
- [Agent Sessions App Home dashboard](plans/2026-08-27-agent-sessions-app-home.md) — complete implementation contract for the private Slack-native session-management surface.
- [Compact Agent progress](plans/2026-08-26-compact-agent-progress.md) — latest commentary, commentary-only history, elapsed time inside active Thinking, and Steps in one message.
- [Agent instructions and canonical project scaffold](plans/2026-08-19-agent-instructions-and-project-scaffold.md) — approved implementation plan for the current instruction/scaffold work.
- [Post-deploy agent wake](plans/2026-08-20-post-deploy-agent-wake.md) — historical plan for the retired agent-enrollment and success-wake workflow; current deployment behavior is documented in the runbook above.
- [Trusted-root autonomous deployment repair](plans/2026-08-25-trusted-root-autonomous-deployment-repair.md) — approved replacement of the abandoned multi-principal design with the implemented personal-server repair workflow.
- [Agent-owned Slack sandbox testing](plans/2026-08-26-isolated-slack-acceptance.md) — historical design and validation record for the retired four-lane sandbox; its [old runbook](runbooks/SANDBOX-TESTING.md) is disabled.
- [Pebble webhook with Concierge-owned Slack delivery](plans/2026-08-19-pebble-concierge-handoff.md) — bounded implementation plan for the external Pebble transcript flow.
- [Pebble gesture routing](plans/2026-09-06-pebble-trigger-routing.md) — implemented single-click Journalmaxx preservation, double-click Slack/agent routing, durable provenance, and four-lane sandbox proof.
- [Future plans](future-plans/README.md) — three independent, self-contained proposals for provider security, disaster recovery, and Monologue reliability.
- [Design archive](archive/README.md) — superseded source explorations retained for provenance only; never current implementation authority.
- `../DESIGN.md`, `../IMPLEMENTATION.md`, `../REQUIREMENTS.md`, `../REQUIREMENTS-EXTRACTED.md`, and `../STATUS.md` are preserved historical design, requirements, and implementation records. They are useful rationale, not authority for current behavior.

## Active design research

- [Slack agent attention, progress, and session-management surfaces](brainstorms/2026-08-24-slack-agent-attention-and-progress.md) — shipped progress rationale plus the active design for an app-owned conversational working set across Slack agent sessions, including the complete raw capture and remaining product choices.
- [Thinkering-first agent-session interface](brainstorms/2026-09-14-thinkering-first-agent-session-interface.md) — historical consultation; the approved joint convergence supersedes its Thinkering-owned catalogue recommendation.
- [Router session search and destination resolution](brainstorms/2026-09-03-router-session-search-and-routing.md) — reviewed storage/retrieval research and evaluation; current behavior is in the router search architecture and helper runbook.

## Incidents

- [Codex empty service report-back (2026-11-13)](incidents/2026-11-13-codex-empty-report-back.md) — native effort routing, same-session authority, exact no-acknowledgement evidence, preserved result identity, and the parent-controlled recovery entrance.
- [Agent workloads saturate the host and block the owner loop (2026-10-09)](incidents/2026-10-09-agent-workloads-saturate-the-host.md) — an Android emulator and a six-browser look gate started by two agent sessions at equal scheduler weight; commits waiting on disk and CPU; the status route's whole-table scan corrected; weighting and durability options left to their owners.
- [Linked message rendered as thread context (2026-09-15)](incidents/2026-09-15-linked-message-subject.md) — exact wrong-subject incident, cross-provider exposure, historical audit, and permalink identity semantics.
- [Cancelled audio input missing from native continuation (2026-09-15)](incidents/2026-09-15-cancelled-audio-input.md) — saved transcription, a Stop before native user-message acceptance, and the exact resume gap; corrects the later DM screenshot's mistaken incident identity.
- [Provider dispatch and usage-fallback audit (2026-09-15)](incidents/2026-09-15-provider-dispatch-fallback-audit.md) — comparison failure predating rollout, complete dispatch inventory, direct-CLI and Codex gaps, and constraints for the unified provider policy.
- [Codex usage limit is account-scoped (2026-09-15)](incidents/2026-09-15-codex-usage-limit-scope.md) — probe evidence that no Codex-to-Codex fallback can fire, the inventory of undelivered turns, why replay cannot recover most of them, and the options that remain open.
- [Deployment repair correction restart loop (2026-09-10)](incidents/2026-09-10-deployment-repair-resume-loop.md) — exact failed deployment/thread, the session/PID ordering defect, stale control executable, missing automatic-run notices, and temporary containment.
- [Drain hang blocks all channels (2026-08-12)](incidents/2026-08-12-drain-hang-nested-codex.md) — dated evidence and lessons. Validate any present-tense inference against current architecture and source.
- [Codex runtime sync corruption (2026-08-24)](incidents/2026-08-24-codex-runtime-sync-corruption.md) — cross-platform package-state overwrite, unnecessary restart, non-disruptive repair, and adopted ownership boundaries.
- [Pebble webhook review sprawl and rollout failures (2026-08-19)](incidents/2026-08-19-pebble-review-sprawl.md) — how an unbounded review contract expanded a bounded personal-system feature into unrelated platform work, and the proportional scope/review rules adopted afterward.

## Retrospectives

- [How a hobby bot grew a 45k-LOC enterprise process (2026-08-25)](retrospectives/2026-08-25-overengineering-retrospective.md) — measured review and design sprawl, its instruction and skill causes, and the first proportionality corrections.
- [Sandbox review authority recurrence (2026-08-27)](retrospectives/2026-08-27-sandbox-review-authority.md) — why a correctly scoped real-Slack sandbox still received speculative lifecycle blockers, which review authority caused the recurrence, and the narrower acceptance contract adopted afterward.
- [Why the agent system keeps producing avoidable failures (2026-09-29)](retrospectives/2026-09-29-avoidable-failures/README.md) — the Sophie email, the messaging agent's placement on the Mac, the capability map's untested truth, the Inbox's relays and rule growth; seven causes and proposed foundation changes awaiting approval, with three independent investigator reports.

Add current behavior to architecture, repeatable operator procedures to runbooks, exploratory problem framing and requirements to `brainstorms/`, reviewed intent and one-time implementation records to plans, and dated failures to incidents. A completed one-time change does not become a runbook merely because its execution needed a checklist or rollback path. Keep checklist rows as concise pointers to those durable records. Do not add an integrations category; integration-specific behavior belongs with the architecture or runbook that owns it.
