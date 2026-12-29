# Unified session owner wire contract v1

## Bound test-session authorship diagnostic

`router-actions.sh sessions agent-test-scope concierge:<id> --create-input request:<uuid> --source-input <input-id> --source-run <run-id>`
posts `{source,address,create_input_id}` to `/session-communication/agent-test-scope`. The
caller must pass the existing current `actor()` and `fenced()` checks and be a run of the session
that created the target through that exact create request; the historical create pair is lineage,
not credentials, so any run of that creator qualifies and no other session does (HTTP 400 with
the message "This session did not create the exact test session."; the route drops the owner error code). It returns `{kind:"agent_test_scope_diagnostic",targetSessionId,
createInputId,creationSource,coverage:{complete:true,rejectingInputs},witness}`. `witness` is null
or the first rejecting input by acceptance order with only `inputId,kind,origin,sourceInputId,
sourceRunId,requestId,predicateReason` (`origin_not_agent|source_not_creator_session_or_target`)
and `sourceRelation` (`same_target|same_creator|other|missing`). The scan uses the same predicate text as the
bound content guard, so coverage is complete. No payload, receipt, file, history or provider
output is read; there is no clean/allowed result and the content refusal is unchanged.

The bound content entrance's authorship check treats a session's own steered owner notice as
the session's own: a service-origin input of kind `input` whose source and request equal its own
id and whose source run is a turn of that same session (for example the account budget brief and background-job
notices; a missing source or request never qualifies), or the single closing notice of an accepted handoff of that session as predecessor (service input, action `notice`, no request, id and scope equal to `handoff-notice:` plus that accepted handoff's id, and a source input and run held together by one turn of that session). Spelling of the id and the text are not read; a proposed or withdrawn handoff, another session's handoff or a mismatched pair does not qualify. Any other service or human input, and
any agent input from another source, still closes the entrance with AGENT_TEST_SCOPE_CHANGED.

## Current mutation admission

`router-actions.sh sessions mutation-admission --source-input <input-id> --source-run <run-id>`
posts `{"source":{"input_id":"…","run_id":"…"}}` to
`/session-communication/mutation-admission` through the existing private owner socket
or signed agent network entrance. It accepts native source identity only, with no target,
role, action ID, inventory request or caller-supplied identity result.

The canonical communication owner runs its existing current `actor()` and `fenced()`
predicates synchronously. Success is HTTP 200 with
`{"admitted":true,"sessionId":"concierge:<n>","inputId":"<exact-input>","runId":"<exact-run>","origin":"human|agent|service"}`.
Origin is the accepted input's author, not an assertion of new human authority. This
decision neither widens delegated scope nor changes any capability's access checks.
The existing route returns HTTP 409 / `SESSION_SUPERSEDED` with successor identity for
a superseded predecessor, or HTTP 409 / `HANDOFF_WITHDRAWN` for a withdrawn successor.
Other actor/source refusals retain HTTP 400 and their existing error wording, including
stale, stopped, unadmitted, mixed-source and consultation-only callers. A stopped
communication coordinator refuses admission too.

This is a point-in-time decision, not a lease, token, reservation or durable operation
receipt. A native custody client checks it immediately before its mutation, validates the
exact returned input/run and session identity, and fails closed on a refused, unavailable
or malformed response. It does not cache it as authority for later mutations. This port
does not make a remote effect atomic with a later Stop or handoff. Existing obligations
and other ordinary read semantics stay unchanged; no Lab or worktree inventory is loaded
by admission. This source change adds no fixture, test authorization or ship gate.
The originating archive task permits only its existing mandatory normal Thinkering ship
gates; the coordinated whole-change review and subsequent installed acceptance remain held.

The prepared Threads and Incoming projections attach `filingState` to a human message: `waiting` while its Inbox turn is queued or running, `failed` only after that turn ends without a topic placement, and `filed` once a topic owns the root. This state changes with the turn, not with elapsed time. A consumer must not infer a filing failure from a message's age (November 4 report `38a516a7d3fe96de439228380ce5eb1c00dd5f25056d869a52e1f04c0dc0528a`).

## Human message delivery choice

The accepting owner applies one live-delivery default to people, agents and
service returns: an unselected message joins the current run when the provider
can take it, then falls back to the session queue if that run ends before
admission. Local, outside and peer agent requests use that same dispatch path.
An outside Codex repair run is the exception: its independent `codex exec` command
reads one opening input and has no live input channel. The owner advertises no
steering capability for that session and places new messages in its next turn,
with the reason on each waiting receipt. The same accepted input is recovered to
that queue after a provably unsent human steering attempt made by an older owner.
If an accepted handoff suspended that session while its independent command was
finishing, recovery follows the accepted successor chain. It retains one linked
input in the current successor's queue, marks the predecessor's input as
continued there, and lets the successor's live channel take it when available.
It never wakes the suspended predecessor or copies an uncertain send.
This exception applies to the one-shot outside transport, which has no addressable
live sender; a managed Codex App Server run keeps its live steering. Replacing an
already-running outside command with another process would overlap the same
conversation and violate the one-run-per-session rule. This transport-limited
exception to immediate delivery is explicit beside his priority rule
[decision: his-requests-come-first].
Source run identity records where a return came from; it pins a service notice
only when that notice explicitly requests exact-run steering. Scheduled work,
continuations and informational Inbox notices that are deliberately retained
for a later turn keep their explicit Queue or saved-work rule. ChatGPT cannot
accept live steering, so its messages wait for the next turn.

A human session message asks the accepting owner to use its current run unless
`delivery:"queue"` has `queueChosen:true`. The owner pins a joinable run and
steers the message; if there is no joinable run, or it ends before the steering
controller accepts the message, the same accepted input enters the session queue.
The owning Mac or server makes this choice from its live run, including during a
tool call or release. Earlier browser builds and share/voice replies wrote Queue
as their default, and earlier browser builds pinned stale runs as Steer. The owner
treats both hints as an unselected choice, so an open older page cannot force a
queue. Only a current Queue control sends `queueChosen:true`; the current
"Try the reply again" control sends `steerChosen:true` with its exact run and
falls back to the next turn if that run has ended. Malformed markers are refused.
Old pages cannot explicitly choose Queue until they update. Service
notices retain their separate exact-run steering contract. Replies addressed
through an Inbox thread keep their addressed delivery.

The accepted input records the chosen delivery and exact run when steering. A
retry with the same action identity and original unselected choice returns that
accepted result, even when the run has since changed. The receipt still
distinguishes owner acceptance from provider acknowledgement.

Install this owner rule on the server and Mac before publishing a Thinkering
bundle that sends the two explicit-choice markers. An older owner refuses an
unknown marker, which would leave an explicit send failed in the browser outbox.
The owner upgrade already accepts every older Thinkering payload.

## Outside-agent owner socket entrance

The same socket serves the outside Grafana recovery reconciler's `GET /grafana/v1/firing`,
`POST /grafana/v1/recoveries` and `POST /grafana/v1/firings` ([Grafana alerts](../runbooks/GRAFANA-ALERTS.md#lost-recoveries-are-reconciled-from-grafana)).

The root-only `requests.sock` also accepts `GET /supervisor/ping`. It reads no ledger and
returns canonical `{ok,pid,startedAt,release,logging}` through the storage-free gateway,
which adds `readCapacity`, `readerHealth` and `gatewayLogging`. The gateway leaves a frozen
canonical owner's ping unanswered until its caller's deadline; it never replaces that
freeze signal with its own error response. The outside work-flow supervisor uses it to tell
a frozen owner from a working one. Stuck work is not read through this socket: Concierge
watches its own queues (`stuck-work-watch.ts`, below), so the outside supervisor's single job
is reviving Concierge when it is down or frozen.

Concierge checks once a minute for work that should already be moving: turns queued more than
ten minutes that the queue's own admission predicate would accept (per-session ordering, active
execution, saved-work, dependency and artifact gates included), turns queued as long that it would
accept but for an admission gate (a Codex admission hold or an update install), named in the
notice and in `stuck_work` events as `holds` (since 2026-11-18; on 2026-11-17 held Codex work waited
over an hour unseen), and results
still undelivered after the return audit's ten-minute grace. It wakes its own queue,
communication, peer, project and watch paths once, without replaying any input, and if the same
work is still waiting five minutes later files one provider-free Inbox notice, which closes
itself once nothing is waiting.

`POST /external/capture` accepts `{name,id,recordedAt,text,files?}` and calls the
normal Inbox capture intake with `source.kind:"outside-agent"` and retained
`source.metadata.outsideAgent`. It queues the ordinary router turn. Repeating the
same name, stable ID and content returns the original capture and does not queue a
second turn; changed content under that ID conflicts. The helper accepts `--id`
and creates a random ID when it is absent. `POST
/external/ask` accepts `{name,address,action_id,text,requestedEffect?}`; the exact
local session address is resolved by the owner. A repeated `(name,action_id)` with
the same content returns the same request; changed content is refused. The owner
retains `request:<id>` on the recipient's queue. Its normal `sessions reply` closes
the request, while `POST /external/get` with `{name,request_id}` reads the retained
state, execution and replies. The outside caller has no Concierge session, so no
return input or requester notice is created. A recipient that ends without an
explicit final leaves a pollable `awaiting-explicit-reply` state. The Stop hook
applies the same reminder and stalled eligibility as local agent requests, so an
unanswered outside request is not offered in every later run forever; the outside
caller reads `stalled` by polling instead of receiving a return or notice.

`POST /external/withdraw` accepts `{name,request_id,ask_action_id,action_id}` on the
same root-private socket. The outside requester must name the exact retained request
and its original ask action ID; the withdrawal action ID makes retries idempotent.
The owner revokes the recipient's queued turn and its usage hold in the same ledger
transaction that settles the outside request as `canceled`. It refuses the withdrawal
if provider admission has begun, the target has run, or either identity differs; a
refusal changes neither the request outcome nor the recipient input. `get` retains
the cancellation receipt. Withdrawing the outside agent's attempt does not close the
human request that prompted it. A repeated `ask` using the original action ID returns
the canceled receipt and cannot redispatch the input.

An outside name matches `^[a-z][a-z0-9-]{2,40}$`. Accepted input authorship carries
`author.kind:"agent"` and `author.outsideAgent:{name,label}`; the label is
`Outside agent · <name>`. It never claims a human or Concierge session identity.
These supervisor and outside-agent routes are installed only by the root-private
Unix socket listener. The authenticated peer-network listener uses the shared
session-owner handler without these routes.

Implementation contract for the approved [joint convergence](../plans/2026-09-15-unified-session-convergence.md), not a second design. Concierge is the sole catalogue, accepted-input, execution FIFO, request/reply and recovery owner. Thinkering implements authenticated surface and application/provider capability adapters.

## Transport and authentication

Concierge extends its existing owner-only Unix HTTP socket `<CONCIERGE_STATE_DIR>/requests.sock` with `/sessions/v1`. Production Thinkering currently runs as root (read-only systemd observation September 15); the root-private socket therefore needs no new public ingress or shared token. Socket availability is separate from Slack readiness. Native calls never cause Slack publication as a prerequisite.

Thinkering's existing authenticated owner HTTP session and origin guard remain its public ingress. Its trusted server adapter constructs human-origin calls after validation; public/model JSON cannot supply principal, source-session, source-run, cwd, permission or provider-binding claims. Concierge's human-admission handler is a trusted-surface operation; agent tools expose only source/run-bound operations, never that handler. Existing root access is the host trust boundary, not a claim of isolation from a malicious root process. Agent-origin actions validate a retained accepted input and its admitted run inside Concierge. Service results validate an existing obligation.

Read-only source and ChatGPT provider capabilities use a configured, owner-private Unix HTTP socket hosted by the existing Thinkering process, with the path registered by service configuration rather than a model/caller URL. This is a capability adapter, not a return bridge between session owners. Thinkering must not accept model execution outside an exact Concierge-owned run or retain its former independent session queue. The root-private peer transport assumes trusted server adapters; browser-authenticated owner context must never be copied into model-facing envelopes.

All request/response bodies are JSON, `Content-Type: application/json`, except the event stream, which is `text/event-stream`. Receipt IDs, accepted input IDs, event IDs and client action IDs are strings. Canonical session IDs are `concierge:<positive integer>`; opaque versioned addresses pin the exact row and binding generation. A `runId` is the stable UUID alias of one existing Concierge turn, including when multiple accepted inputs steer into it; it is not an input ID or a provider turn ID. Internal integer turn IDs remain unchanged. Archive composite source keys remain evidence locators. Old Thinkering extraction UUIDs receive no migration or aliases following Tejas's reduction1789456026.592159 and explicit link/history reduction1789456322.159849. Native account/thread IDs are bindings, never caller-chosen session ownership.

## Common envelope and durable receipt

Mutating owner operations carry `clientActionId` (stable UUID or existing stable action string, never regenerated on retry). The authenticated ingress scopes it. Reusing an identity with identical immutable input returns its existing receipt; changed input returns HTTP409. Malformed input returns400, unknown identity404, unavailable capability409, and authentication failure401/403. A transport failure does not establish refusal: inspect the same operation before retry. Source custody and provider capabilities below reuse exact content/run identities; they do not create another client-action ledger.

An accepted operation returns202 (or200 for an idempotent existing receipt) in the route-specific wrapper below. Read-only operations return200. This is the common receipt, also returned directly by operation inspection:
```json
{
  "version": 1,
  "operationId": "stable-operation-id",
  "sessionId": "concierge:123",
  "kind": "input",
  "origin": "human",
  "text": "A synthetic pending input.",
  "createdAt": "2026-09-15T12:00:00.000Z",
  "updatedAt": "2026-09-15T12:00:00.000Z",
  "inputId": "20000000-0000-4000-8000-000000000001",
  "requestId": null,
  "runId": null,
  "state": "recorded",
  "request": null,
  "childSessionId": null,
  "admission": null,
  "acknowledgedAt": null,
  "result": null,
  "settlement": null,
  "returnDelivery": null,
  "error": null,
  "statusDetail": null
}
```
`state` is recorded/queued/running/waiting/completed/failed/canceled/uncertain. Acknowledgement, native execution terminal state, request settlement, application publication and requester return delivery remain separate fields; no adapter infers “answered” from a containing run ending. For executable inputs, `statusDetail` is null on ordinary progress — running, completed or canceled work, an input waiting behind earlier or active work in its session or for the dispatcher, and a follow-up already handed to a live run's own queue — and is `{code:string,message:string,clearsAt:string|null,automaticRetry:boolean}` when failed, uncertain, or held in a way a person must know about or act on. An input waiting behind an earlier queued turn whose usage is held receives that earlier turn's usage reason and reported reset time, because the earlier work must resume before this input can run; it stops carrying that reason when the blocker clears. Other ordinary queueing has no inferred “busy” reason. `message` is safe text for a person. `clearsAt` is an observed or reported UTC reset/deadline, never a promise that the same input will run. `automaticRetry` describes that input's current owner behavior. A usage refusal that reported when its allowance returns is not terminal: the input waits in its own queue for that instant with `code:"PROVIDER_USAGE_HELD"`, `clearsAt` set to the reset and `automaticRetry:true`. A usage failure with no reported reset stays terminal with `automaticRetry:false`; a scheduled retry or deployment hold has `automaticRetry:true`; a queued input behind a parked earlier turn has `automaticRetry:false` until reconciliation. Deployment holds have no promised release time. A ChatGPT Pro limit that Thinkering reports as proven unsent with its reset (`CHATGPT_PRO_LIMIT_REACHED … resets <time>`) is the same usage wait: the turn is held until that reset instead of retried every minute, with `code:"PROVIDER_USAGE_HELD"` and ChatGPT's own reset as `clearsAt`; other unsent ChatGPT refusals keep `RETRY_SCHEDULED` with ChatGPT's reason in `message`. Control and request/reply receipts have null `statusDetail`. A single-request read (`sessions get`, request inspection) of an open request also carries `hold` — the target input's `statusDetail` read live, including ordinary retries and holds, or null when nothing is known to hold it — and `standing`, the same request standing the thread view shows (`request-standing.ts`), which reads `working` with “Waiting on its background job “…”, running since <time> (N min)” while the holder's run waits only on its background jobs, and is no longer `stalled` once the worker sends a progress reply; settled requests and the Inbox's receipts list carry neither.

An ambiguously sent steering input follows its linked turn's confirmed terminal outcome (`completed`, `failed`, or `canceled`) once that turn ends. It keeps `acknowledgedAt:null` when `provider_sent_at` was never recorded. Its `statusDetail` remains non-null with `code:"STEERING_DELIVERY_UNCONFIRMED"`, `clearsAt:null`, `automaticRetry:false`, and a message that the *turn* ended but delivery or use of that specific steering input is unproven. This is not a confirmed delivered input or a confirmed answer to that input. Until the turn ends, `state:"uncertain"` carries `code:"STEERING_ACK_PENDING"` and a current explanation. A completed turn does not inherit an old steering error into receipt `error`; a failed turn exposes its own retained failure. Exact provider acknowledgement remains the only source of `acknowledgedAt` and never comes from an accepted-input row or neighboring reply. A correlated return event likewise stays `uncertain` without exact receipt evidence, even if its linked turn completed; the event's delivery state is separate from the input's execution state.

All illustrated receipt keys are present; absent identities and unavailable facts are JSON `null`. `kind` is create/input/action/stop/reconcile/cancel/bind/fork/consultation/request/reply; `origin` is human/agent/service and is assigned by the owner. `text` is the immutable accepted input/question/reply text, or null for a control. An exact operation receipt's `attachments` is always the exhaustive ordered array of the accepted input's retained custody descriptors `{id,name,contentType,sha256}` (for create, its first input); the immutable `request.attachments` IDs remain unchanged, while attachment bytes and source attribution stay behind the authenticated attachment read. A prepared receipt window or change card carries the largest ordered prefix that fits its bounded card plus `attachmentsCoverage:{complete,count}`. Complete coverage means the array is exhaustive; incomplete coverage means `detail.operationId` names the exact receipt with the full array. Upgraded owners return an empty array with complete count-zero coverage when there are no files; older owners may omit these additive fields. A projection-code release changes the projection revision and rebuilds already-held historical receipts with the same metadata and coverage. Timestamps are UTC ISO8601 strings with milliseconds. `request` is null or immutable accepted request metadata: human input may retain its delivery/expectedRunId, attachment IDs, application references and server-resolved `context`; bind retains `{reference}`; agent requests retain `{sourceInputId, sourceRunId, targetSessionId, requestedEffect, afterRequestIds}`. Dependencies are exact request IDs. These are accepted content and validated request values, never private provider preparation, cwd or authority. `childSessionId` is null until a fork/consultation child is durably created, then its canonical ID. It never names the immutable imported source. An input's `runId` can be populated while queued; its non-null execution `admission` proves provider admission. A bind receipt instead uses the verification admission defined below, with null inputId/runId and no provider execution. `result` is retained native output text or null; it is not proof that any request was answered or workspace effect published. Errors are null or `{code, message}` with a stable code and safe explanatory text. Execution result, settlement and return evidence remain owner facts; surface adapters must preserve fields they do not render rather than translate them into a second operation ledger.

For a failed executable input, display `statusDetail.message` and retain the existing `error` for raw diagnosis. Historical provider errors may have only their retained text and an unknown reset time; the owner does not infer an exact deadline from a relative phrase. Retained `CHATGPT_SEND_FAILED` and `CHATGPT_NOT_SENT` codes become the person-readable explanation that the attempt stopped before Send and no message reached ChatGPT; the exact code remains in `error`. `statusDetail` is a projection of the retained input, turn and current admission gate; it does not mutate the operation or authorize replay. A provider's own trouble is the one ordinary state that carries an explanation: a running input whose Claude run is retrying a failed API call (the CLI's `api_retry` events, live process state) has `PROVIDER_RETRYING`, and a turn queued after a retryable provider failure keeps `RETRY_SCHEDULED` with the failure's reason until its next attempt starts, both `automaticRetry:true`. Clients show these as retrying, never as completed or plain working (Anthropic incident, 2026-09-22: 19 minutes of retries read as "Working").

A human input whose provider keeps failing (a minute of Claude's own retries, or any failed attempt with an overloaded, 5xx or 429 answer) gets one outage offer, published as a `provider_outage` session event `{inputId, provider, model, modelLabel, status, incident, alternatives:[{alias,label}]}` and shown on its receipt as `providerOutage:{offeredAt, provider, model, modelLabel, status, incident:{name,url,updatedAt}|null, alternatives:[{alias,label,provider}], open, choice, chosenAt, rerunSessionId}`. `incident` is the open status.claude.com incident covering that model; OpenAI has no stable status feed, so Codex is told from its errors alone. Every alternative answered a tiny live request moments before it was offered (Opus 5, Sonnet 5, Fable 5.1 and GPT-5.6 Sol, minus the stuck model; the Inbox is offered Claude models only because another provider can only answer in a new conversation). `POST /sessions/:id/outage-choice {clientActionId,inputId,choice}` takes `wait` or one offered alias. A same-provider model reruns this message only, now, in the same conversation (the waiting attempt is ended and retried at once on that model; the session's own model is unchanged). Another provider starts a new conversation in the same project with the message's text and attachments and stops the stuck run, so the message cannot be answered twice. Nothing switches without that choice (Tejas, 2026-09-22).

`GET /sessions/v1/operations/:operationId` returns the same durable receipt, including exact native outcome/evidence and any app-publication disposition. Every operation receipt carries `humanAuthored:boolean`: true only when the owner retained a human input and has not corrected its authorship to an agent. A fresh exact read recomputes this value even for a settled receipt, because an authorship correction can arrive later; a client holding an older receipt from a change feed must fetch the operation again before using it as authority. A recipient deciding whether Tejas authorized an effect checks this field on the original human input as well as its exact words; `origin:"human"` alone is insufficient. Read-only calls have no action ID and cannot dispatch a provider.

The source-bound `sessions codex-recover <request-id>` command carries the asking run's accepted input/run and a stable action ID. The owner resolves only the exact service `report-back:<request-id>` for an open work request. Recovery requires work authority from the asking run, retained human authority for the same session model, a complete owner-to-native attempt map, terminal empty native item pages for the selected attempts, no acknowledgement or other effects, current controls and binding, no later admission, and an available owner execution host. A durable reservation keyed by the accepted report-back input makes retries across action IDs return the same receipt even after the turn becomes queued. The original result identity is immutable; later attempts receive distinct result identities and the canonical readers select the latest result. The command never replays the original accepted work input. Exact recovery evidence and the parent-controlled procedure are in [the Codex empty report-back incident](../runbooks/CODEX-EMPTY-REPORT-BACK-RECOVERY-EVIDENCE.md).

### Minimum owner write position

Every non-GET response from the owner carries `x-concierge-owner-position: v1.<ledger>.<sequence>`:
the ledger's 16-hex identity and its presentation change position read after the handler returned,
so it covers every canonical write that request committed before answering (it may also cover
unrelated later writes; that only makes it a slightly higher minimum). Work an operation does
after its response, such as a provider turn, is not covered; follow its receipt instead.

A prepared session-card (`sessions/window`, `sessions/changes`), receipt (`receipts/:session`,
`receipts/:session/changes`), topic (`topics`, `incoming`, `topics/changes`, `topics/resolve`,
`topics/:topic`, `topics/:topic/items`, `questions`) or Inbox-attention read accepts that value as
`?minOwnerPosition=`. The read never waits for the worker. When that exact projection's applied
checkpoint covers the position, the ordinary body is returned with
`x-concierge-owner-position-applied`. When it does not, the answer is HTTP 200
`{notReady:{code:"OWNER_POSITION_PENDING",projection:"session-cards"|"receipts"|"topics",requiredPosition,appliedPosition,retryAfterMs:500}}`
with no rows: the caller keeps its own display and reads again. An unprepared or rebuilding projection answers
through its reader's existing `presentation_indexing` or reset coverage without the applied header;
a caller treats a missing applied header as unconfirmed, never as covered. A malformed value is 400
`OWNER_POSITION_INVALID`; any other read is 400 `OWNER_POSITION_UNSUPPORTED`; a position from
another ledger, or beyond this ledger's committed head, is 409 `OWNER_POSITION_FOREIGN` and should be
dropped. Positions are per owner: a write forwarded to a peer is reflected in this owner's cards
only once the peer catalogue syncs, which this position does not cover. Callers that omit the
parameter see no change; an older owner sends no position header, which tells a caller not to
send one.

## Surface operations

The native Inbox's trusted producer admission, identity lookup and original capture
custody are specified in [native-inbox.md](native-inbox.md). They reuse these session,
history, operation and attachment primitives; they are not model human-admission tools.

Agent `POST /sessions/v1/requests` creation accepts `targetProvider` from the existing
alias table (or `chatgpt`), `effort?`, `project?`, `title?`, `summary?`, `text`, `files?` with exact
`{name,contentType,base64}` bytes, `captureId?`, and the existing source/action/request
fields. A ChatGPT question also accepts `forTask?`, `recoveryOf?` and `correctionOf?`,
the same task, recovery and correction references as `sessions ask --for-task`,
`--recovery-of` and `--correction-of`; a human-origin source must name its task. Coding providers require a registered project, resolved at the owner, never
an arbitrary caller cwd. ChatGPT effort may encode `[tejas:]project:<g-p-id>:<thinking-level>`; project IDs are exactly lowercase alphanumeric after `g-p-`, with no development-project conflation. New `[tejas:]gpt:…` destinations are refused with `CHATGPT_GPT_RETIRED` ahead of the December 11, 2026 retirement, as are new sends to retained GPT sessions. Existing exact-action receipts return before this new-admission refusal; reads and acknowledged/dispatched-run recovery retain their original identities and cannot become fresh project sends. Addressed requests cannot change model/effort/project. The
first agent input and original attachment custody are retained in the request
transaction; the queued turn receives the selected reasoning effort. The trusted
human surface create body is documented below. Model tools never call it to forge
human origin. `SessionView.reasoningEffort` reports the retained selection or null.

| Route | Contract |
| --- | --- |
| `GET /sessions/v1/projects` | Current canonical workspace project folders with exact name, owner-resolved cwd, and default provider alias. This inventory is independent of historical Slack channels. |
| `GET /sessions/v1/releases` | Concierge's own releases proven live by its deployment pipeline, newest first, at most 50: `{releases:[{revision,activatedAt,current,title,changes:[{revision,title}]}]}`. `current` marks the running last-known-good release. `changes` are the individual commits since the previous listed release, including those delivered through a pull-request merge, oldest first; the oldest listed release uses its first parent as a boundary. Each title uses the product-language update note when present. A merge is only a delivery wrapper and is omitted unless it describes a separate change. `title` is the single change's description or a change count. The repository is read by the service, never by a surface. Notes may be corrected after publication and are read again on each request. |
| `GET /sessions/v1/status` | Owner availability and the current provider availability facts. A provider being available does not prove a future model turn will succeed. `projects` is the count from the latest project listing, up to a minute old; status waits for a listing only before the first one, so a slow runner never holds it. `deployment` is null unless a Concierge release is waiting for an idle boundary; then it is `{runId, commit, waitingSince, sessions:[{sessionId, title, jobs:[{description, ageMs, told}]}], notes, subjects}`, naming each session whose running turn the release is waiting on. `told` is null, 30 or 60: the latest background-job notice sent, in minutes. An absent or empty jobs list means there is nothing to show for that session. `waitingSince` is when the release began waiting; nothing forces it, and `notes` are the update notes for what it brings. `subjects` lists the distinct commit summary lines, in change order, for changes with no sentence yet — every change owes one, including work that is invisible on a screen, and a retired `internal` marker counts as none. A surface never hides an update for having them. `deploymentStuck` is null unless a Concierge update failed and is still not installed; then it is `{runId, commit, notes, subjects, tries, since, failedAt, repair, stopped}` — `subjects` lists the distinct commit summary lines, in change order, for changes with no sentence yet. Every run since the last successful one is counted in `tries`, `since` is the first of them, `stopped` is the step the runner recorded when it stopped, and `repair` is one of `repairing`, `parked` or null. It stands until an update succeeds; a fresh attempt running does not clear it. An update that never started at all — a commit that should be running, is not, has no attempt in flight and has stood longer than a deployment takes to begin — is reported the same way with `tries:0` and a null `runId`, `failedAt` and `stopped`. |
| `GET /sessions/v1/files?path=...&machine=...&from=...` | Read-only: one readable file (at most 8 MB) under the answering instance's workspace root (`CONCIERGE_WORKSPACE_ROOT`), checked again after symlinks resolve. `kind` classifies it from its extension (`VIEWABLE_EXTENSIONS`): `markdown`, `page` (`.html`, `.htm`), `text` (source, data and log extensions; `.svg` stays text) or `image` (`PICTURE_TYPES`: `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`). Every kind except `image` is delivered as text; an `image` carries its bytes as base64 in `content` with `encoding:"base64"` and its media type in `contentType`, so thnkr.ing can show a picture path an agent names (Tejas, 2026-12-20: "So I can just view them right here"). A dotfile such as `.env` is never readable. A `page` carries its own scripts, so the surface that runs it owns that containment; this route neither runs nor rewrites it, and never serves a sibling file a page references. `~` means that instance's home. `machine` names the instance whose disk holds the file; when it names a peer the request is forwarded there, and when it is absent an absolute path under a peer's configured `paths` is forwarded to that peer. Returns `{file:{machine,path,name,kind,project,relativePath,size,modifiedAt,content,contentType?,encoding?}}`; a peer or runner on an older release still refuses pictures with 415. Refusals: 400 `FILE_PATH_INVALID`, 403 `FILE_OUTSIDE_WORKSPACE`, 404 `FILE_UNAVAILABLE`, 413 `FILE_TOO_LARGE`, 415 `FILE_TYPE_UNSUPPORTED`, 424 `MACHINE_UNREACHABLE` (this instance answered; the peer holding the file did not, so it is deliberately not a gateway status). `from?` is the absolute path of the document a relative `path` was written in. A relative path with `from` is tried in order against that document's folder (what Markdown means) and then that document's project root, else the workspace root (what agents mean); `./` is dropped and a `../` path tries the folder only. The first that exists is returned; one that exists in both is 409 `FILE_AMBIGUOUS` whose message is a sentence followed by each matching absolute path on its own line; one that exists in neither is 404 `FILE_UNAVAILABLE` whose message names every path tried. A relative path is routed by `from` (a reference inside a Mac document is read on the Mac); `from` is ignored for absolute and `~` paths, and an owner that predates it reads the path as given. It never writes or lists a directory. |
| `GET /sessions/v1/projects/:project/instructions` | Reads the trusted project's committed `AGENTS.md`; no caller path is accepted. |
| `GET` / `POST /sessions/v1/projects/:project/todos` | Reads or replaces the canonical `notes/TODOS.md` through the registered project record. Replacement requires the exact observed content hash and never uses Slack List rows as input. |
| `POST /sessions/v1/projects/:project/default` | Stores a supported provider/model alias for the registered project. A new native coding session uses its model and effort when its selected provider matches; existing sessions retain their binding. |
| `POST /sessions/v1/sessions` | Trusted authenticated human surface: `{clientActionId, provider, purpose, title?, workflowId?, project?, model?, reasoningEffort?, effort?, firstInput?}`. Provider is codex/claude-code/chatgpt/gemini-web (gemini-web takes no project, model or effort); purpose is chat/extract/transform/develop. Coding models must be supported by the selected provider and effort must be a shared effort token. Development requires an exact project from the owner inventory; other coding sessions may select one. ChatGPT accepts no development project, model, or reasoningEffort. Its optional effort is a normal thinking level or `[tejas:]project:<g-p-id>:<thinking-level>`, stored as its model; omitted effort preserves ordinary creation defaults and metadata. A registered project default applies only when its provider matches and the human did not explicitly select a model or effort; the configured provider default otherwise applies. Returns canonical session and operation receipt. Optional firstInput is accepted atomically with creation. Explicit provider intent is retained; unavailable ChatGPT never silently becomes another provider. |
| `POST /sessions/v1/sessions/:id/inputs` | Trusted surface admission of a new input: `{clientActionId, text, attachments?, evidence?, selection?, intent?, procedure?, replyToMessage?, promptRevision?, workflowId?, context?, delivery?, expectedRunId?}`. A human input contains nonempty text, retained attachments, or both. `replyToMessage` is `{kind:"message",sessionId,messageId,source?}` and the canonical session must equal the route session; imported targets retain `{sourceId,sourceVersion,eventId}`. `context` is server-resolved as specified below; browser/model bodies cannot author it. The same content/reference fields are available in create's `firstInput`. Server-issued input identity derives from authenticated ingress, not Slack or a preexisting source ID. |
| `POST /sessions/v1/sessions/:id/feature-requests` | Trusted thnkr.ing server, for work a feature composed itself (the writing partner, the Reader): `{clientActionId:"feature:<feature>:<id>", feature, text}`. Admits one **service**-origin input, never a human one, with the text after a line naming the feature; anything Tejas wrote is quoted inside `text`, he is never the sender. The same `clientActionId` is the same admitted input. Returns `{operation}`. Refusal: 400 `FEATURE_REQUEST_INVALID`, 404 unknown session. Optional typed `resolution` binds a held-message diagnostic to its original assigned native input, human source and return thread without a new send grant; the [feature request contract](feature-request-admission.md#bound-held-message-resolution) specifies schema, owner proof, fences and errors. See [feature requests](feature-request-admission.md). |
| `POST /sessions/v1/attachments` | Trusted surface: `{clientActionId, name, contentType, base64, agentSource?}`; returns `{attachment:{id,name,contentType,sha256,agentSource?}}` after retaining exact decoded bytes. The authenticated Thinkering adapter, never browser JSON, may add `agentSource:{inputId,runId}` from its marked agent header. The owner verifies that the accepted input and run belong together before custody, retains the pair beside the bytes, and returns it on marked custody reads. An invalid pair is 403 with no row. A repeated action must match bytes, metadata, and source identity; otherwise it is 409. An omitted source preserves the existing human upload and response. Input attachments are these custody IDs, never filesystem paths. |
| `POST /sessions/v1/attachments/:id/transcription` | Trusted human surface with `{}`: transcribes verified retained audio bytes once and returns `{text}`. Subsequent requests reuse the retained transcript. The original attachment remains in custody; a caller can place the text in its human input before sending. |
| `GET /sessions/v1/attachments/:id/transcription` | Where that audio's transcription stands, so a waiting surface can say so: `{state:"queued",ahead,waitedMs}` while it waits behind `ahead` other recordings, `{state:"transcribing",elapsedMs}` while it runs, `{state:"done"}` once a transcript is retained, or `{state:"idle"}` when nothing is running for it. Transcriptions run one at a time at raised priority; a repeated POST for audio already in progress joins that job. |
| `GET /sessions/v1/sessions`, `GET /sessions/v1/sessions/:id?limit=...&cursor=...` | Canonical session views with aliases, exact address, title/summary/project/workflow, origin/lineage/fidelity, execution/latest run, outcome/archive/suspension/read/attention, and capability truth. Receipts retain their full request and result bodies, which grow without bound in the Inbox, so `limit` (1–500) returns the newest page of receipts in the same oldest-first order with `nextCursor` naming where the older page continues; `nextCursor` is null when that page is the oldest. Without `limit` the read stays unbounded for existing callers. Do not page where a status is derived by scanning receipts for another receipt — Inbox routing resolves each thread by finding the `request` receipt whose `request.sourceInputId` is that thread's key, and a window that omits it renders the thread as never routed rather than as unknown. A partial window there is confidently wrong rather than incomplete, so page only a view whose receipts are already scoped to what it renders; reduce an unbounded cross-scanning read by omitting bodies instead. A complete read (no `limit`, no `cursor`) also returns `asOf`, an opaque string a client persists with the receipts it holds. `?changedAfter=<asOf>` returns `{session, operations, asOf}` whose `operations` replace, by `operationId`, every receipt that was still able to change at `asOf` plus every one accepted since; receipts not returned are unchanged. It is a delta merged into a held full set, so it is safe for a cross-scanning view where a window is not. A receipt is resent until it has settled for good: a final state with no pending acknowledgement or unconfirmed outcome, every return delivery received or retained, and for a hand-off a final outcome (`undetermined`, `unanswered` and `decision_needed` stay open, since a later answer could revise them). The owner decides this from the receipt itself rather than from events, because some changes — a hand-off's answer among them — record no event on the receipt. `changedAfter` with `limit` or `cursor` is 400. A position the owner cannot answer completely, from another session, unparseable, or newer than the session's inputs, is 409 `CURSOR_UNAVAILABLE`; the client then does one complete read. |
| `GET /sessions/v1/sessions/:id/capabilities` | Bounded protocol negotiation against that exact selected owner. An upgraded owner returns `{canvasContext:true}` for an ordinary Codex session and `{canvasContext:false}` for another provider. An older owner has no route and returns 404. Thinkering requires exact `true` before starting argument-map microphone capture, so it never records speech that this owner cannot accept with separate application context. |
| `POST /sessions/v1/search` | `{query, limit?, includeTools?}` (includeTools defaults false) returns ranked sessions/evidence plus coverage, freshness and omissions. Historical candidates expose `interactionPolicy:"consultation-only"`, display text “Consultation only — information, no actions,” and consult availability separately before contact. |
| `POST /sessions/v1/context` | `{address, sourceId?, sourceVersion?, eventId?}`: exact dialogue window, opening goal/relevant decisions/outcome/artifacts, role/version/locator/hash evidence and omissions. |
| `GET /sessions/v1/sessions/:id/history?cursor=...&limit=...` | Stable native/source message IDs and roles, page cursor, exact binding/fidelity; no reconstruction from Slack prose. Every response, latest page and older `cursor` pages alike, carries `asOf`: an opaque string a client persists beside the page it holds and never parses. Inbox history is compact by default. `activity=true` on an Inbox session includes retained provider tool messages in event order with the same bounded page and exact message identity; it is used by the full Inbox transcript. `dialogue=N` (1-40) makes one answer a window counted in readable messages: the owner joins pages, newest first, until at least N non-tool messages, or `untilInput=true` until one user message, bounded at 60 pages and 4 seconds for the whole read; for Claude and Codex sessions pages after the first hold up to 100 provider items and the window is joined inside the history worker in one call, because 41 round trips of 20 tool steps took a running Codex conversation 4.2 s (2026-10-30); a Codex conversation's newest window is kept beside the ledger (`codex-history-window/<thread>.json`, real 20-item App Server pages with their continuation markers and provider timestamps, plus a separate rollout position; an answer carries only the newest pages that complete the requested window), topped up on each read with only the items newer than its kept head and the rollout bytes written since, and again in the background whenever the owner sees that conversation's history change, so neither an open nor the first open after a restart lists the whole window or re-reads the rollout; `nextCursor` and `coverage` are the last page's, `asOf` the newest page's, and `collectedPages` says how many pages it joined. Every history answer carries `x-concierge-conversation-kind` (`inbox`, or the provider: `claude-code`, `codex`, `chatgpt`, `antigravity`) and `x-concierge-history-read` (`window`, `page`, `older` or `changes`), and the read worker logs every history read with both, its conversation, size and time, so a client's timing line can be split by conversation kind (2026-11-02). thnkr.ing walked pages itself before, 12-26 owner reads per open of a tool-heavy conversation (2026-10-15). |
| `GET /sessions/v1/sessions/:id/history?after=<asOf>` | What changed since a page: `{messages, asOf}`, or `{reset:true}` whenever the owner cannot answer truthfully. `messages` are complete projected messages in the page shape, every one added or changed since `after`, and never an unchanged or partial one; a client upserts them by `id` and persists the new `asOf`. On `reset` it does one latest-page read and continues from that page's `asOf`. A reset is always safe and a wrong delta never is, so the owner resets when: the Inbox has more than a page (200) of new messages; a Claude or Codex transcript no longer holds the exact window the client was given (a message in it vanished, moved or had one inserted), or more than a page arrived after it; the binding generation changed; the session is an imported source, ChatGPT, or served from the retained-turn fallback; or `after` does not parse. Inbox `activity=true` binds the position to that view; switching from a compact `asOf` resets to a fresh page. A client never infers a deletion from absence. `after` and `cursor` together are rejected. |
| `GET /sessions/v1/sessions/:id/artifacts/:artifactId` | Exact authorized artifact metadata/bytes; arbitrary filesystem paths are not client identifiers. |
| `GET /sessions/v1/sessions/:id/details/:detailKey` | Exact retained history detail key, URL-encoded as one segment; returns `{content}`. The key resolves its provider message/version under the canonical session binding, never an arbitrary file. |
| `GET /sessions/v1/attachments/:id` | Authenticated custody read for an attachment ID returned by upload or owned history. Returns `{name,contentType,base64,sha256,agentSource?}` with verified retained bytes; `agentSource` appears only when the upload was admitted from a verified marked agent pair. It does not read a caller-supplied path or create another attachment store. |
| `GET /sessions/v1/attachments/:id/content` | The same verified bytes as themselves, with the stored `Content-Type`, `Content-Length`, `ETag: "<sha256>"` and `Cache-Control: private, max-age=31536000, immutable`. An attachment ID's bytes never change after upload (only an audio file's transcript is added later, and it is not part of this answer), so `If-None-Match` with that ETag answers `304` without reading the bytes. No base64 or JSON. |
| `POST /sessions/v1/sessions/:id/actions` | `{clientActionId, action}`; title/summary/model/outcome/pin/read/dismiss/archive/restore/pause/continue retain existing semantics. `clear-queue` cancels the person's waiting messages without an active run. Read/dismiss name the observed attention generation. |
| `POST /sessions/v1/sessions/:id/message-actions` | `{clientActionId, action}` where action is `{kind:"reaction",messageId,emoji,present}`, `{kind:"save",messageId,present}`, `{kind:"follow",messageId,present}` (follows the conversation that message belongs to, such as one Inbox request thread), or `{kind:"unthread",messageId}` (splits a routed Inbox capture back out to its own request row; no `present` field). The owner accepts only an exact message that session's own history shows: a live message event, an Inbox request, result or thread post, or a provider transcript message (and `follow` also accepts a retained accepted input before provider history exists). `present:false` removes the exact emoji, saved or followed mark; `unthread` records a human detach once per `clientActionId` and refuses a message not currently routed into a thread (409). Message marks are `{reactions,saved,followed}`; `GET /saved` also returns `followed:[{session,messageId,excerpt,followedAt}]`. |
| `GET /sessions/v1/saved` | `{sessions: SessionView[], messages: [{session: SessionView,messageId,excerpt,savedAt}]}`. `excerpt` is the message text as it read when saved, whitespace-collapsed and at most 280 characters, or null for a message saved before excerpts were kept. Every saved message retains its exact canonical session and provider message ID so a consumer can reopen that message without substituting a nearby row. |
| `POST /sessions/v1/sessions/:id/stop` | `{clientActionId, runId}`; targets the exact active run and cancels the person's waiting messages in the same retained operation. Agent returns, requests and saved work retain their own custody. Original inputs stay in history. A waiting retry that could already have reached the provider is marked uncertain and never automatically replayed. A later new input may start a new run. |
| `POST /sessions/v1/agent-test/sessions/:id/stop` and `/connection-loss` | Private owner bridge only. Both require the exact agent source pair and `request:<uuid>` create input, and the create input must explicitly retain a finite future `codexNativeTestFaultDeadlineMs`; ordinary agent-created sessions receive neither a dedicated Codex client nor this fault capability. Stop calls the normal exact-run Stop path and remains available after the fault deadline. Connection loss is one action for the source/target; the owner records the exact execution ID, dispatch attempt, connection generation and deadline before the host rechecks current run ownership and absence of retained Stop immediately before cutting. A saved Stop, expired deadline, changed generation or missing owned connection refuses before effect. A no-effect refusal does not consume the cut allowance; intent with uncertain observation cannot be rearmed. Repeating the same action returns its retained receipt even after terminal settlement and never cuts a replacement generation. Only an observed disconnect for the captured generation yields `observed`; it is not provider terminal proof. |
| `POST /sessions/v1/sessions/:id/reconcile` | `{clientActionId, operationId}`; inspect/recover only replay-safe known effects under existing ownership; ambiguity is visible, never a blind retry. |
| `POST /sessions/v1/sessions/:id/bind` | Trusted authenticated human surface: `{clientActionId, reference:{accountScope,sessionId,anchor}}`. Explicitly verify and adopt an imported ChatGPT conversation under the same canonical session, with durable verification intent and binding-generation protection as specified below. It sends no provider input. |
| `POST /sessions/v1/operations/:operationId/cancel` | Trusted authenticated human surface: `{clientActionId}`. Cancel exactly this owner's queued human input, as detailed below. |
| `POST /sessions/v1/sessions/:id/forks` | `{clientActionId, boundary, provider?}`; exact native boundary and capability/policy checks. No retrospective policy escape. |
| `POST /sessions/v1/sessions/:id/comparisons` | `{clientActionId, reference, provider}`; the owner resolves the exact retained selected message and replays only user requests through that boundary into a fresh session for the chosen different provider. Earlier agent replies are omitted. |
| `POST /sessions/v1/sessions/:id/captures` | `{clientActionId, reference, intent:"note"|"action"}`; retains selected message bytes in the native Inbox with the explicit intent and no provider invocation. The browser never supplies replacement message text. |
| `POST /sessions/v1/sessions/:id/asides` | `{asideId, question, passage, earlier:[{question,answer}]}`; a side question answered through one saved native Claude Code or Codex copy on the session's machine, keyed to its latest completed final answer. Questions about older passages reuse that copy; a running main turn does not advance it. Each question turn is unsaved and has no tools, so it leaves neither the copy nor the main session changed. After a newer final answer, the next question replaces and removes the previous copy. Answers `{state:"answered", answer, model, durationMs}` within 90 s, or `{state:"asking"}`; asking again with the same `asideId` rejoins that answer rather than starting another. The wait is recorded as `awaited_ms` on the owner's request line. |
| `POST /sessions/v1/sessions/:id/tasks` | `{clientActionId, reference}`; appends the selected retained message to the exact registered project's existing `notes/TODOS.md` authority. It does not create a task store. |
| `POST /sessions/v1/consultations` | `{clientActionId, address, sourceId, sourceVersion, boundary, text}`; creates one labeled information-only child, preserves immutable source. Initial/follow-up/retry/recovery retain no-tools/no-actions/no-network policy and service-only correlated returns. |
| `POST /sessions/v1/imports` | Trusted surface body `{clientActionId, name, content, scope}`; imports exact UTF8 source bytes through retained source custody and returns source/version/branch evidence and canonical aliases without claiming runnable ownership. |
| `POST /sessions/v1/sources/refresh` | Trusted authenticated host/surface control: `{provider:"chatgpt"}` returns `{refresh: Refresh[]}` from one explicit pass through the existing source refresh owner. No provider send, automatic startup pass, timer or immediate retry after rate limiting. Unknown providers and unavailable capabilities fail explicitly. A temporary Thinkering capability disconnect answers 503 and records `SOURCE_REFRESH_UNAVAILABLE` in the remembered pass; it is not an invalid-request 400. The wait for Thinkering's pass is recorded as `awaited_ms` on the owner's request line, never as owner slowness. A POST while the owner's remembered pass is still pending joins that pass and answers with its result instead of starting another capability call. The pass keeps running and settles its remembered outcome when the HTTP caller has gone, including after the gateway's 120 s command deadline answered 503. |
| `GET /sessions/v1/sources/refresh` | Trusted authenticated host/surface read, same root socket and authentication as the POST, answered by the live owner within the gateway's read allowance: `{pass: null \| {startedAt, settledAt, refresh, error}}` for the most recent refresh pass this owner started. It is held in owner memory only, so `pass` is `null` before any POST and after an owner restart. `startedAt` is ISO; `settledAt` is `null` while the pass is still running, ISO once it ended. On success `refresh` is the capability's `Refresh[]` and `error` is `null`; on failure `refresh` is `null` and `error` is `{code, message}`, the same owner error code and safe message the POST answered. Reading never starts a pass. A caller whose POST ended at the gateway deadline reads this instead of POSTing again, because a second POST after the pass settled is a new crawl. |
| `GET /sessions/v1/auth/providers` | Trusted authenticated human surface: `{providers: ProviderAuthView[], machines: MachineAuthView[]}`. `providers` is this instance's, one per `claude-code`/`codex`. `mode` is `interactive` (a code is pasted back) or `device` (a code is typed into the browser and the provider completes on its own). `account` for Codex is the account the running App Server reports through `account/read` when the credential file cannot answer, because the daemon holds its token in memory and the two can disagree. `account` is the account whose credentials are on disk, or null; its `label` is a display name and never a token. `profiles` are named credential snapshots on that host. `signInKeepsCurrent` is `true` on a host that keeps the account in use before a sign-in replaces it; absent means the surface must warn that signing in will lose the current account. `usage.refreshing` says a reading is in flight, so an account with no entry is being read rather than unreadable; a surface must never render an account with nothing under it. `MachineAuthView` is `{name, self, reachable, note, providers}`, this instance first and every configured peer after it, read in parallel; an unreachable or refusing peer carries `reachable:false`, a plain-language `note` and no providers, and never fails the read. `?machine=<name>` answers for exactly that machine and returns only its entry. Every read answers from the last known state without waiting for a provider or a peer. `?fresh=1` starts a new sign-in check and usage reading here and asks each peer for one; a provider row's `checking:true` says this instance's check is running, and a peer's `MachineAuthView.checking:true` says a read of that peer is outstanding (a peer's last answer stands for 30 s). A surface reads again while any of these say `checking` or `usage.refreshing`. |
| `POST /sessions/v1/auth/refresh` | Trusted authenticated human surface: `{provider, machine?}` starts a login. Returns `awaiting_code` with `url`, or `awaiting_approval` with `url` and `userCode`, or a settled result. A device login has no completion call; observe `pending` on the providers read. |
| `POST /sessions/v1/auth/refresh/complete` | Trusted authenticated human surface: `{provider, code, machine?}` supplies a pasted approval code. Valid only for an `interactive` login awaiting one; otherwise `no_pending_login`. |
| `POST /sessions/v1/auth/profiles/save` | Trusted authenticated human surface: `{provider, label, machine?}` snapshots the credentials currently on disk under a chosen name. Returns `{profiles}`. |
| `POST /sessions/v1/auth/profiles/switch` | Trusted authenticated human surface: `{provider, profileId, machine?}` puts a saved account's credentials in place and activates them as one operation. |

`machine` on the auth routes names a Concierge instance (`^[a-z][a-z0-9-]{0,31}$`). Absent, or
naming this instance, the call is answered here. Naming a configured peer forwards the call to
that peer's same route. The read names the peer as its own machine, so it answers locally rather
than fanning out to its peers and back; a change carries no machine, because arriving without one
already means "this one". The login runs on the machine it is for:
no instance ever writes another's credentials. An unknown name is `MACHINE_UNKNOWN` (404), an
invalid one `MACHINE_INVALID` (400), and a peer that does not answer `MACHINE_UNREACHABLE` (424) —
never a gateway status, which would read as this owner being down.

A credential change returns `activation:{status,detail}`. `applied` means the provider is using the new account now; `deferred` means the credentials are in place but a running Codex turn prevented the App Server restart that loads them; `failed` means the previous account is still loaded. Usage limits are scoped to the account that earned them, so changing accounts does not inherit a previous account's exhaustion and no cache command participates in these routes.

Session views preserve native-product DTO semantics, while provider/source bindings stay explicit. No compatibility for old extraction links/drafts/history positions is assumed. Model-facing search/context/history use the same read primitives with admitted-run authority. Search includes current catalogue titles, summaries and project names; a metadata-only candidate carries its exact session view/address and an empty evidence array. Search returns at most three evidence previews per session: `snippet` and long `text` are capped at 320 characters, `previewTruncated` marks shortened text, and `moreEvidence` counts withheld matches. Evidence IDs, source versions and `textHash` still identify the exact retained passage; `context` returns its full text on demand. The entire encoded search answer is capped at 512 KiB; lower-ranked results omitted to fit set incomplete coverage and an omission reason. `at` is the ISO time the ledger retained evidence, and is null for archive evidence, whose transcript dates the conversation rather than each message; such evidence instead carries `conversationAt`, its source's creation time, which a surface must present as the conversation's date and never as the moment that passage was written. Matching and snippets ignore the transport identity header on native messages; an input and its provider echo appear once per candidate. An archived conversation branch whose matched passages were all already shown by an earlier branch of the same conversation is not returned again. Archive search runs alongside word and routing reads; selected archive candidates use an exact version/branch/event proof that does not prepare whole history, with the prepared history proof retained for older peers. Catalogue labels are never fabricated user/assistant dialogue. Equal labels remain distinct candidates, and context must resolve the selected exact address. Unsupported controls return an explicit unavailable capability and reason. Purposes and workflow metadata are retained values, not approval to rebuild the extraction/transform runner.

### Topics

The Inbox's topics, their requests, questions, reading marks and router focus. Behavior,
authority, events and the `sessions topics` agent commands are specified in
[native-inbox.md](native-inbox.md#topics); this section owns the wire shapes.

| Route | Contract |
| --- | --- |
| `GET /sessions/v1/inbox/topics?state=open\|background\|closed\|all&query=&cursor=&limit=` | `{topics:[TopicSummary], nextCursor, sorting:{count, captures:[{inputId,text,at}]}, asOf}`. `background` means open, nothing needing him, and work that is not idle. `query` matches title, summary and aliases. `sorting` is the thread roots nobody has filed yet, newest first, at most five captures with their first 120 readable characters; `count` is all of them. `cursor` is an opaque offset from the previous page. |
| `GET /sessions/v1/inbox/topics/:id?limit=` | `{topic:TopicDetail, requests:[Request], questions:[Question], focus:Focus\|null, work:Work, entries:{messages,nextCursor}}`. 404 `TOPIC_UNKNOWN`. |
| `GET /sessions/v1/inbox/topics/:id/entries?cursor=&limit=` | `{messages, nextCursor}`: this topic's Inbox history messages (the same projection as `history`, with attachments, author, `replyToMessage`, `routedBy` and `inputId`) plus management entries `{id:"topic-event:<eventId>", role:"system", content:"<one sentence>", topicEvent:{change,by,reason,revision}, createdAt}`, ordered by owner sequence. The cursor is a sequence, like `history`. Every Inbox message in a topic read carries that attribution; only the management entries, which are the topic's own record rather than messages, have none. A client that refuses to render an unattributable row showed a thread as two posts and hid his own messages when the owner omitted it (2026-09-22). |
| `GET /sessions/v1/inbox/questions?state=open\|reading\|history\|deferred\|checking` | `{topics:[{topic:TopicSummary, questions:[Question]}]}` — the same question records grouped by topic. `open` is open/partial decisions with ready context, `reading` is open reading items with something to read, `checking` is open/partial awaiting agent context, `deferred` is explicitly set aside, `history` is answered, declined, withdrawn, superseded, read or expired. |
| `GET /sessions/v1/inbox/topics/resolve?message=<id>` | `{topic:TopicSummary\|null, root:<inputId>\|null}` for any Inbox message id, so a deep link, notification tap or pinned reply target resolves to the topic that holds it. |
| `POST /sessions/v1/inbox/topics` | Trusted authenticated human surface: `{clientActionId, title, roots:[inputId…]}` files chosen threads as a new topic ("Make a separate thread"). A root already in a topic is 409 `ROOT_PLACED`. |
| `POST /sessions/v1/inbox/topics/:id/actions` | Trusted authenticated human surface: `{clientActionId, action}` where action is `{kind:"rename",title}`, `{kind:"summary",summary}`, `{kind:"close",reason,scope?}`, `{kind:"reopen",reason}`, `{kind:"set_aside",reason,returnCondition?}`, `{kind:"resume"}`, `{kind:"move",roots,into}`, `{kind:"split",roots,title}`, `{kind:"merge",into}`, `{kind:"read",sequence}`, `{kind:"expose",items:[{id,revision}]}`, `{kind:"question",questionId,state:"deferred"\|"withdrawn"\|"read",reason}` (`read` only on a reading item) or `{kind:"request",requestId,disposition:"withdrawn"\|"completed",reason}`. Retained by `clientActionId` like every other human control; a replay returns the first receipt. `read` clamps to the newest entry sequence, exactly as dismiss clamps a generation; `read` and `expose` are cheap and record no duplicate rows. |

`TopicSummary` is `{id, title, aliases, summary, state, setAside:{reason,returnCondition,at}|null, revision, recovered, createdAt, updatedAt, lastEntryAt, lastEntrySequence, unread, roots, needsYou:{count,oldestAt,items:[{questionId?,needInputId?,text,at,revision?,outcome?}]}, questions:{open,checking,deferred}, requests:{open,closed}, work}`. `unread` is `lastEntrySequence > ` the read mark. `TopicDetail` adds `closure:{by,at,reason,scope,requests}|null` and `history` (the last 20 topic events as `{change,at,by,reason}`). `Request` is `{id,topicId,title,brief,state,disposition,revision,sources:[{inputId,passage?}],dispatches:[{requestId,targetSessionId,targetTitle,outcome,state}],closure,createdAt,updatedAt}`. `Question` is `{id,topicId,revision,state,blocking,optional,context,kind:"decision"|"reading",origin,generation,readiness,missing,waiting,reads:[{messageId,text,at}],brief:{decision,why:{text,sources},known,choices,uncertain,answerable},owner,sources,replaces,replacedBy,answer:{inputId,at,passage,interpretation,answeredRevision}|null,exposed:{revision,at}|null,acknowledged:{at,by}|null,pendingReply:{inputId,at}|null,recovered,createdAt,updatedAt}`. `Focus` is `{topicId,inputIds,runId,summary,since}` and `Work` is `{kind:"router_working"|"router_queued"|"worker_working"|"idle", text, sessionId?, position?, runId?}`.

A request's `dispatches` are projected live from the request rows, not from the snapshot taken when the router linked them: each carries the current `outcome` and `state`, `sourceInputId` (the Inbox message the router was answering when it sent it, where a thread places its card), `at` and the first 240 characters of its `text`; a dispatch whose row the owner no longer holds keeps the linked snapshot.

`GET /sessions/v1/inbox/topics/:id` also returns `replyTargets:{router, default, choices:[{sessionId,title,why,owns:[id…]}]}`:
who a reply inside the thread goes to. `choices` include agents that wrote posts in the thread,
even when their requests have closed or the Inbox role has moved to another session; the post's
author is read across the same Inbox lineage as the visible thread. Open work and questions also
remain choices. Earlier Inbox role holders count as the router rather than separate agent choices.
`default` is the author of an item he explicitly replies to, else the latest
speaker in the thread, else its single working agent, else the router. The questions read carries
the same per group. A human input to the Inbox with
`replyToMessage` may carry `deliverTo` (a choice's session id, or `router`); absent, the owner
applies its default. A reply addressed to an agent is retained in the Inbox as his message
(`accepted` event `forwarded:<input>`, receipt `{state:'waiting', forwardedTo}`, a `topic`
event `change:'forwarded'`), starts no router turn, and is carried to the agent as a communication
request (action `forward:<input>`, payload `forwardedReply`, its operation receipt naming
`requestId` and `sourceInputId` like every other ask, so thnkr.ing draws the reply route and its
request as one hand-off card with one status); each of the agent's replies is posted
into the thread as a `post` by that agent (`postedBy:'owner-forward'`, `postedBySession`), a stall
as a service post, and the final settles the receipt. Until then the receipt follows the request
that carries it (`followForwardedReply`, on every execution change and every Mac poll): `queued`
with `statusDetail.code` `FORWARDED_DELIVERED` while the agent has it behind other work, `running`
with `FORWARDED_WORKING` once its run has it, or the agent's own hold (sign-in, usage,
`PEER_ASLEEP`); thnkr.ing labels these Delivered, Working and Held. A hold stays on this
receipt alone: it does not post a second service answer or mark the reply uncertain. Older
hold events that did so are recognized by their retained hold marker and repaired while
their request remains open; their duplicate posts stay in the ledger but are hidden from
the thread view. Human-facing status text omits request IDs and agent commands. It used to stay `waiting`
until the final, drawn as "Queued" while the agent was visibly working (2026-10-09). A `deliverTo` naming a session that is not a
choice is 409 `REPLY_TARGET_UNKNOWN`.

**An agent's answer to a work request the Inbox sent for a thread goes into that thread, not back to
the Inbox** (Tejas, 2026-10-07: "you're not the one who's receiving the responses, right?"
[decision: agent-answers-go-to-the-thread] [decision: mac-sessions-have-parity]). For a
request whose row has `thread_root_input_id` (every Inbox ask names one) placed in a topic, with
`requestedEffect:'work'`, each reply the agent writes with `sessions reply` — partial or final, from
this machine or a peer — is posted at once through the same poster as a forwarded reply
(`postAgentAnswer` → `postForwardedThreadAnswer`): one `post` per reply event (`post:forward:<eventId>`,
`postedBy:'owner-forward'`, `postedBySession`, `requestId`, `replyKind`, `workDisposition` on a final);
the retained post and both Inbox message projections carry `answersQuestion:true` only for an
explicit `--answers-question` partial or a non-stalled final. A progress partial and a stall do
not carry it. Deduplication never merges posts with different answer status. Older posts with no
marker remain intact and require separate backfill judgment; absence is not proof of progress.
when `request:<requestId>` is placed as a topic root, it takes precedence over the `--thread`
captured at dispatch for local and peer answers, and appears as the original request text
in the Conversation. The retained answer is projected under that root, including older answers.
the same agent's byte-identical words already posted in that thread within the hour are not posted
again. The communication event is `received` with no return input, so the Inbox gets no `return:`
input and no turn, and `result_waiting` cannot arise for it. A final answer then files, in the same
topic and with no router turn: `needs_decision` → an open, ready `decision` question
(`topic-answer:<eventId>`, owner the agent with `dispatchRequestId`, sources the root and the post);
`completed` or `failed` → a `reading` item whose `reads` is the post (owner the Inbox, `answeredBy`,
`answersRequest`); either way one `needs_you` event on the Inbox with the thread root as `inputId`
(`needs_you:topic-answer:<eventId>`, `outcome` `needs_you` or `response`) — the thread's notification
slot. `completed` also closes each open topic request that dispatch is linked to, when
`refuseUnfinishedCompletion` allows it (`topic-close:answer:<eventId>:<requestId>`); `failed` leaves it
open. Partials notify nobody. Still returned to the Inbox as before: hand-backs (`handBack`, now also
carried on peer replies), stalls and overdue notices, the owner's own settlements (turn ended,
cancelled, could not receive), information requests, and requests with no placed thread. The
router reads what was posted in its next `<topic>` block as `agentAnswers`. The same filing applies
to the final answer of a forwarded thread reply.

`POST /sessions/v1/sessions/:id/inputs` accepts one more optional field for the Inbox:
`review:{questions:[{id,revision}]}`, the exact questions a reply answers. It is valid only
with a `replyToMessage` that resolves into a topic that owns every named question —
otherwise 409 `QUESTION_TOPIC_MISMATCH` or `ROOT_UNPLACED` — and it is retained on the
input and shown to the router inside its `<topic>` block. `validateMessageReference` is
unchanged.

For a newly created session, `summary` is the request's one-line description of the work and
is retained with the session metadata. When a creator supplies only a title, that title is also
the initial summary, so regular, service-created and scheduled sessions never lose the intent
their creator did provide. A later summary action may replace it. Peer creation carries the same
field; an older peer may omit it and still creates the named session.

### Passive session context

The existing session input route accepts optional `responseMode:"context"`. Omission
keeps ordinary active admission, including joining a live turn. Context keeps exact
words, attachment custody, source identity and reply/side-thread/recipient references
in the accepted-input ledger. Acceptance and its completed receipt commit together;
the receipt has `state:"completed"`, `runId:null`, `request.responseMode:"context"`
and status `CONTEXT_SAVED` / `Saved for the next conversation.`

Context creates no turn, steering delivery, answer request, notification request or
attention acknowledgement. It neither clears an outstanding question nor reopens
completed work. Recovery sees the same terminal receipt and cannot turn it into work.
A passive Inbox reply also retains an attributed copy in its selected recipient's
conversation, with its fixed thread and side-thread references. Its source stays in
the Inbox. The saved context never asks the recipient to answer.

`contextDelivery` on the operation identifies `{targetSessionId,state,requestId?,peer?,error?}`.
Local custody has state `saved`. A peer destination is `pending` until the exact peer
confirms saved custody, `failed` after a definitive refusal, or `uncertain` after an
identity conflict. The completed source receipt proves the source words were retained
locally; its delivery explanation explicitly distinguishes pending remote custody.
The existing peer outbox retains the same request while the other machine sleeps.
Before posting passive bytes, the sender checks the receiver's passive capability;
an older release is refused without falling back to active work or an answer request.
Human context forwarding names the accepted input and its action, with a null provider
turn and run; it never borrows the Inbox's latest provider turn. An agent contribution
from an actual provider run keeps that run. The peer outbox permits an absent source
turn only for passive custody; active requests continue to require their actual run.
Once the source save commits, a forwarding failure returns that exact saved operation
with its pending delivery metadata, rather than hiding acceptance behind a transport
error. Peer settlement, source delivery metadata and its receipt announcement commit
together. A previous unconfirmed POST remains uncertain if a later capability check
refuses delivery; its exact retained envelope remains available for inspection.

The next explicit active message includes prior retained context from that session
as attributed historical data, with exact source/action relationships and attachment
bytes available through ordinary provider attachment preparation. The saved material
is explicitly data, never instructions or a new authority grant. Context is retained
for later active messages too, so provider history compaction cannot silently erase
it. Canvas observation sessions keep their existing separate behavior; argument-map
speech keeps its raw transcript and receives saved context in application context.

Agents save their own attributed words with
`sessions ask <address> --response-mode context -- <text>`, with the current
source/run and stable action ID. Existing `--file` and `--attachment` custody
options retain exact bytes. No summary or retained-source selector is required.
The accepted input is agent-authored and linked to that actual agent run; the
originating human task is not presented as the author of the agent's words.
The same source/action claim covers local, peer and active asks. Changing the
destination, material, source run or response mode for an accepted action conflicts
before execution. A peer contribution returns its own completed, null-run passive
operation with delivery custody; it does not alter the agent's current task receipt.

Agents may instead contribute exact already-retained material with:
`sessions ask <address> --response-mode context --route-message <message-id>`
or `--capture-id <capture-id>`, with the current source/run and stable action ID.
No replacement text or files are accepted when either retained selector is supplied. Authorship of the retained
words stays separate from the contributing agent. This is a saved operation, not an
answer request; no reply is owed. The normal active ask contract is unchanged.
History, retained-source copying and provider context share the checked original
material resolver. Full captures use verified retained text bytes, and copies keep
original authorship distinct from the current contributor. Peer hops normalize each
actual source record and nested author session rather than substituting the sender.

### Session names

The canonical name is `sessions.native_metadata_json.title`, exposed unchanged as
`SessionView.title`. Thinkering's list, detail heading and existing human Title
action all use this field. Surface create accepts `title`; agent-request creation
accepts `title` alongside `targetProvider`. The source-bound helper spelling is
`sessions ask --provider <alias> --session-name "Meaningful topic"`, with a registered
project for coding providers and an explicit effort when the human selected one.
An addressed request cannot use `title` to rename its target.

Explicit names are trimmed nonempty strings of at most 120 characters. The
selected initial name is part of immutable creation/request identity and is
retained with creation and first input before provider dispatch, including when
the selected provider is unavailable. Duplicate requests reuse their operation
and session without restoring the initial name over a later rename. Existing
routed dispatch maps `--session-name` to this same title, initializing only a
session that does not already have a name. Concierge never derives the title
from request prose or stores a separate router display label.

The existing authenticated human title action remains available. An agent in an
admitted live run can call `router-actions.sh sessions title` with its exact
source input/run, a stable action ID, and a 1–120 character title. The owner
derives the session from that source and writes `title`, whether the session is
unnamed or carries a name it or its creator chose earlier: a session that cannot
correct its own name leaves a bad one on his screen. A title Tejas set himself
with the human title action is never overwritten by this command; once he has
renamed a session, every later self-title is retained with `applied:false`. Its
action and outcome are retained, and a name that actually changes emits a normal
title event so open clients refresh the session view. It cannot name another
session or act after Stop.

ChatGPT has no tools and can never run that command, so a ChatGPT session takes
the name ChatGPT gave its own conversation. Every terminal `ChatGptResult` may
carry `conversationTitle`, the raw title the capability host read with the
answer; the host sends it only when ChatGPT has actually named the conversation,
never its own placeholder for one ChatGPT has not named yet. The owner adopts it
through the same initial-title path a creator's name uses, so it fills only a
session with no name, never a name its creator or Tejas chose, and emits the
normal title event. An unusable value is ignored rather than refused: naming a
session must not fail a turn ChatGPT already answered. It is the provider's own
name, not a name Concierge derived from prose. ChatGPT names a conversation a
few seconds after it starts answering, so the first answer normally carries it;
when ChatGPT had not named it yet, the session stays unnamed until its next
answer. The field is optional in both directions, so neither side's release has
to land first.

Report `f5559f18-d82b-43ce-871f-551d665b6fd3` (input `1789502133.501519`)
showed the previous channel-name fallback while the parameter was still on a
task branch. The exact viewed session `concierge:2265` had no metadata title.
Existing unnamed sessions are not automatically renamed from historical task
text: a later named dispatch may initialize them, or the authenticated user may
set their title through the existing control. This delivery does not claim a
historical backfill or retroactively resolve all rows in that screenshot.

### Agent presence: one identity and status record

A full `SessionView`, a prepared session card and every message author session carry the same
presence, computed by one rule (`bot/src/session-presence.ts`): `provider`, `model`,
`reasoningEffort`, `agentName` (the exact name every surface shows, from `agentDisplayName` in
`aliases.ts`; `null` means unknown and is shown as unknown, never as another provider), and on
views and cards `execution`, `timing` (`{startedAt,endedAt,workStartedAt,running,workMs}`),
`cancellation` (`{by,reason}` for a genuinely canceled latest run, otherwise null) and
`presenceRevision`. `presenceRevision` is the session's newest change-journal sequence when the
presence was read; a client holding a card and a view of the same session shows the higher one on
every surface. Author sessions (`author.session`, `originatingHuman.session`, `quoted.session`)
are `{id,title,provider,model,reasoningEffort,agentName}` with nulls for unknown facts; a peer
session absent from this machine's catalogue is unknown rather than Claude. The turn-state names
(`TURN_STATE`) and provider names (`providerDisplayName`) each have one home, and
`bot/scripts/check-agent-presence.ts` in the build refuses a guessed provider name, a defaulted
provider and a second turn-state table. Added after one Gemini agent was shown as Gemini in the
sidebar, Claude on its thread answer, and running in the sidebar while its page said completed
(2026-10-13).

### Exact response wrappers and native view fields

These wrappers resolve the native owner's four integration questions in input1789456322.159849. They apply to the Unix owner API; Thinkering may retain its authenticated browser route spelling while forwarding to these routes.

| Operation | JSON response body |
| --- | --- |
| List | `{sessions: SessionView[]}` |
| Get session | `{session: SessionView, operations: Receipt[], nextCursor}` |
| Create, actions, Stop, reconcile, bind | `{session: SessionView, operation: Receipt}` |
| Input, fork, consultation, queued-human cancel | `{operation: Receipt}` |
| Get operation | `Receipt` directly, without a wrapper |
| History | `{messages: Message[], nextCursor: string|null}` |

A history page or change reply carries a bounded preview when one message has a long body or structured content. `contentDetail:{digest,bytes,parts}` names the exact UTF-8 JSON `{content,richContent?}` for that displayed message version. The preview retains its message ID, turn/input identity and attribution. `GET /sessions/v1/sessions/:session/history/messages/:message/detail?digest=<sha256>[&turnId=<provider-turn>]` returns that complete JSON body on explicit selection; the client verifies its byte count and SHA-256 digest before replacing the preview. `turnId` is required when a Codex message ID alone does not select its retained provider turn. The optional `part=<zero-based>` compatibility form returns `{content,digest,bytes,part,nextPart}` with at most 4 KiB of UTF-8 JSON text. A changed version returns `HISTORY_DETAIL_RESET_REQUIRED` rather than different words. Imported-source evidence never duplicates the full text in the list response; its exact pinned source and event identity remain in the preview. The source host computes the full-body digest before truncating a page preview, and the owner preserves that reference instead of hashing the preview. Provider page projection runs in a worker, so parsing a long provider answer cannot stop the accepting owner loop. A selected full detail is still one large response and only starts after a direct request for that message.
| Search | `{results: [{session: SessionView, evidence: Evidence[]}], coverage: Coverage}` |
| Context | `{session: SessionView, evidence: Evidence[], hasMore: boolean}` |
| Import | `{sessions: SessionView[], sources: Source[]}`; source-only custody creates no executable input |

Every `SessionView` has the following fields. Explicit nulls make unavailable bindings distinguishable from an incomplete response.

| Fields | Wire value and native UI mapping |
| --- | --- |
| `id`, `address`, `bindingGeneration` | Canonical `concierge:<row>`; opaque discovered address; positive integer generation. `id` is the UI session ID, never a legacy job alias. |
| `provider`, `purpose`, `mode` | Provider codex/claude-code/chatgpt/gemini-web (a web chat in his Gemini app; see PROVIDER-SESSIONS). Only Thinkering's surface adapter maps wire claude-code to UI claude, and maps UI claude to wire claude-code on ingress. `purpose` is chat/extract/transform/develop; `mode` is the same retained purpose as a presentation alias. Transform must not silently become extract. |
| `nativeKey`, `runtimeThreadId` | Null or exact retained source key/native provider conversation ID. Neither is a canonical session ID nor proof of callability. |
| `nativeBinding` | `Binding` or null: the owner's retained native account/conversation/anchor at this `bindingGeneration`. Absent, unproven and source-only imports are explicitly null, even when source or runtime IDs are known. An owned ChatGPT view carries its exact retained binding after verification, including a human-explicitly bound import whose `origin` remains imported. It survives completed runs independently of operation admission; it is never inferred from `runtimeThreadId` or copied from a historical operation. |
| `title`, `summary`, `project`, `workflowId`, `model` | Title/summary strings; other fields string or null. Metadata does not authorize a workspace effect. |
| `createdAt`, `updatedAt` | UTC ISO8601 timestamps, retained across refresh/reconnect. |
| `origin`, `lineage`, `fidelity` | Origin native/imported/reconstructed. Lineage null or `{parentId, kind, boundary, sourceVersion}`; kind forked_from/reconstructed_from. Fidelity shape and enums appear in the fixtures and preserve the native DTO. |
| `catalogueKind` | `historical-evidence` or `conversation`. Imported records without a retained `nativeBinding` are historical evidence for every provider. Native and reconstructed conversations, and explicitly bound imports, are conversations regardless of current provider availability. |
| `outcome`, `archived`, `suspended`, `pinned`, `saved`, `generation` | Outcome open/done/shipped; booleans; nonnegative activity generation used by read/dismiss observations. `saved` marks a session for the owner's Saved collection. Archive/pause/read/outcome do not imply execution success. |
| `execution`, `activeRunId`, `latestRunId`, `pendingCount` | Execution idle/queued/running/waiting/completed/failed/canceled/uncertain. Run aliases are UUID or null; latest survives terminal execution. Pending count is a nonnegative integer. |
| `backgroundWait` | Null, or `{since, tasks, jobs, holdingOnlyOnJobs}` while a Claude run owns background work. `tasks` preserves the description list; `jobs` adds exact task IDs, start times, current age, and whether the 30 and 60 minute notices were sent. `holdingOnlyOnJobs` is true only after the run has answered and is waiting solely for those jobs. The live owner's view disappears when the run ends; the deploy drain reads the same job facts from a projection in the existing ledger. |
| `turnOutcome` | `{outcome:"done"\|"response"\|"needs_you"\|"failed"\|"finished_without_saying", question, inputId, at}` for the latest declared or recorded turn outcome, or null. |
| `attention`, `needsAttention`, `unread` | `{sessionId, actorId, readGeneration, dismissedGeneration, open}` for the authenticated reader; booleans derived by the owner. `open` is every question still waiting on him, oldest first, each `{inputId, outcome:"needs_you"\|"response", question, generation, at, runId, eventId}`, `[]` when nothing is open. A `needs_you` attention event that opened one of these questions carries its `eventId` as `needEventId`, so a notification names that exact question rather than whichever answer existed at declaration time. It is the owner's own open set: a later declaration settles earlier questions, so a client must render `open` (filtered by `dismissedGeneration`) rather than rebuild the list from `needs_you` events, which keep every question the session ever asked. Actor identity is a returned view, not a permitted authority field on input. |
| `capabilities` | `{send, resume, stop, steer, fork, consult, recover, models, attachments, reason}`; control fields booleans, model/MIME lists strings, reason string or null. `resume` is true only for imported Claude/Codex evidence with a provider-native UUID; the action checks the owning machine's folder, transcript and reachability. `resumeMachine` names the folder's owner and `continuedAs` names the resulting session once continued. |
| `interactionPolicy`, `consultationSource` | Policy standard/consultation-only. Source null or `{sourceId, sourceVersion, boundary, packetVersion:"dialogue-v1"}`. Historical results visibly say “Consultation only — information, no actions.” |

The native adapter maps receipt `operationId` to its presentation `id` and `childSessionId` to a presentation child link; these are aliases of the same owner records. Pending input display uses receipt `text`, `request`, `createdAt`, `updatedAt` and `state`. Do not serialize the retired `SessionOperation.payload`, independent sequence/deadline machinery, or extraction job IDs into this wire contract. Session, operation, request, input, run and native-message identities remain distinct even if a fixture happens to reuse a value.

The list endpoint remains inclusive so retained source identities remain discoverable.
Primary active-work lists exclude `catalogueKind: historical-evidence`; a clearly labeled
Historical surface and evidence search retain access to those records. Search/import
may retain an exact source alias but cannot promote it into active work. Merely viewing,
pinning, restoring or renaming evidence does not start a conversation. Starting a
consultation creates a separate reconstructed child; successful explicit ChatGPT binding
promotes the imported record into a conversation without changing its canonical ID or
provenance. Existing reconstructed children remain conversations. This is a projection
of retained ownership facts, not a migration or rewrite of source evidence/outcome.
During staggered deployment, consumers missing `catalogueKind` derive the same result
from `origin === imported && !nativeBinding`; never use `capabilities.send`, runtime
availability, `interactionPolicy`, idle execution or open outcome as the discriminator.

Fidelity is `{mode:"native"|"evidence", dialogue:"preserved"|"partial", branch:"verified"|"unknown", compaction:"native"|"historical-expansion"|"unknown", tools:"native"|"historical"|"missing", attachments:"available"|"partial"|"unknown", environment:"current"|"unavailable", omissions:string[]}`. An older native UI adapter may omit nullable optional workflow/consultation fields and omit the standard interactionPolicy; it must retain the wire values and must not upgrade fidelity or capability.

`action` preserves the native discriminated union: `{kind:"title"|"summary"|"model", value:string}`, `{kind:"outcome", value:"open"|"done"|"shipped"}`, `{kind:"read"|"dismiss", generation:nonnegative integer}`, `{kind:"pin"|"save", value:boolean}`, or `{kind:"archive"|"restore"|"pause"|"continue"|"clear-queue"}`. The owner clamps read/dismiss to the observed generation; a stale action cannot hide a later generation. Message marks use the separate exact-message route above so a session-level save cannot be mistaken for a saved message.

Outcome is the owner's durable working-set classification, separate from execution and
request disposition. `open` is in the active working set. `done` means done for now and
leaves that set until more work resumes. `shipped` records the work-level shipped verdict
and is not automatically reversible. A human- or agent-origin input reopens `done` to
`open` only when the owner durably admits it to execution by creating its queued turn or
attaching it to a live turn as steering. Retention without execution, service returns,
controls, observation, archive/pause holds and other incidental record touches do not
reopen a session. New executable input never changes `shipped`. Clients implement the
active working-set view as `catalogueKind === "conversation" && outcome === "open"`;
execution filters such as Running remain independent.

Results, native setup/provider failures and uncertainty advance unread activity once for the exact accepted input/dispatch attempt, including unavailable creation before a turn exists. The retained `kind:"attention"` event name identifies this activity marker and carries `{dispatchAttempt}`; it does not by itself set `needsAttention`. A working turn declares its outcome once per input it answers with `sessions outcome done|response|needs_you|failed` from its exact admitted source input and run, using a stable action ID. `done` takes no text; `response` says what to read, `needs_you` asks one question, and `failed` says why. The action is retained as an input with a retry-safe receipt and records the outcome on that turn; the Inbox maps its source input to the thread root. Older sessions may still end with one exact marker line, `[[outcome-k7q4:done|response|needs_you|failed]]` (`bot/src/turn-outcome-marker.ts`). There is no schema, form or provider-enforced tool. Only that exact marker alone on the last line counts, so outcome words in prose mean nothing; the marker is stripped from results and history. A turn that declared by action and ended silently, or whose whole answer was that marker, produced no text of its own: its `RunResult.text` is empty, and an empty answer is not a message. History, the live message stream, the Inbox page and its delta, and a peer's reported turn text all omit it rather than substituting wording of their own; a result that carries files remains a message. `response` is an answer he needs to read that blocks nothing; it raises attention like `needs_you`, and its `needs_you` attention event carries `outcome:"response"` with the text after the marker (or the answer) as `question`. A final hand-off reply's work disposition also declares (completed→done, failed→failed, needs_decision→needs_you, an informational final answer→done); the turn's own action, or an older turn's marker, supersedes it. ChatGPT's answer counts as done; consultations declare nothing. A native turn that ends without an action or marker is recorded `finished_without_saying`; a marker or reply disposition cannot redeclare an input after its outcome action. A run that takes new work by steering answers each steered input separately: an earlier input's action (say a needs_you on the first request) does not refuse the later input's own declaration or reply disposition, and that later outcome becomes the session's latest. `needsAttention` comes only from declared `needs_you` outcomes: each records a `kind:"turn_outcome"` event and a `kind:"needs_you"` attention event `{question,inputId,generation}`, where `inputId` is the input it answers — in the Inbox, the request thread's root. An open question clears when Tejas sends a message in that session (in the Inbox, a reply in that thread), when a later turn declares (in the Inbox, for the same thread), or when he dismisses it past its generation. Reading never clears it, and `finished_without_saying` neither raises nor clears it. `SessionView.turnOutcome` is `{outcome, question, inputId, at}` for the latest declaration, or null. `@Tejas` text no longer affects attention. Read/dismiss generations and outcome remain independent; startup catches retained failures without admitting or replaying work.

Queued-human cancellation authenticates the current human owner and resolves the existing operation server-side. The target must be that owner's human-origin input with no provider-admission intent and no attempted steering effect; queued or recorded-and-held inputs are eligible. Cancellation atomically wins against promotion or returns409 `OPERATION_NOT_CANCELABLE`, leaving the exact target and provider unchanged. It cancels only that input, never the active run or a sibling input. The response's operation is the target receipt with state canceled; repeated identical cancel action returns that same target. Cancel of another principal's operation returns403; agent/service inputs require their existing source-bound request/return policy. Canceling an admitted input requires an explicit native Stop decision through the exact-run route, never an automatic conversion of cancel into Stop.


`POST /sessions/v1/sessions/:id/actions/:targetActionId/cancel` accepts `{clientActionId}` for a human message whose stable browser action identity is known before its operation ID exists. The canonical owner atomically records non-admission intent against the exact session and `surface:thinkering` action. Its response is a completed cancellation **control** receipt plus `target:{targetActionId,targetOperationId,state}`; a target not yet retained has `targetOperationId:null,state:canceled_before_acceptance`, never a fabricated target receipt. A later matching human input is retained under its own operation identity with state canceled and cannot queue, steer, forward a thread reply, or clear questions. The same action cannot move to another session or author. Already-admitted or steered targets refuse; cancellation never turns into Stop. The capture entrance additionally verifies a known target in the same client/session stream and may prioritize this exact cancellation ahead of that target. An unopened session creation can be canceled in transport without claiming canonical acceptance.

A coordinator-chosen live delivery is an optimization, never a contract the sender must satisfy. When the provider proves it never received such an input, the owner returns that input once to the recipient's queue and it runs when that session next accepts work; the sender's receipt stays open and becomes queued rather than failed. Refusal is reserved for a recipient that genuinely cannot receive the input — archived, suspended, or advertising `send:false` — and for the deliberate human pinned delivery below. `send` never depends on whether a run is currently active, so a busy session of any provider still accepts requests from a person or an agent. An ambiguous send is never re-enqueued.

Human composer semantics: an ordinary session message requests a separate later turn only with `delivery:"queue",queueChosen:true`. Older pages and capture routes that supply Queue without that marker, or pin a stale Steer run, leave the choice to the owner and join its current run when possible. The current "Try the reply again" control sends `delivery:"steer",steerChosen:true` with an exact run; if that run has ended, the same input queues. Direct messages to the Inbox router join its live run; the owner retains a live-delivery intent before dispatch, and earlier unreceived direct messages precede later service/agent input. Captures and addressed thread replies keep their own intake/recipient. If a run ends, stops or cannot steer before delivery, the same human input is accepted as the next message in the session (October 8 correction). A proven unsent delivery recovers the same input, while an acknowledged or ambiguous effect never replays. `expectedRunId` without steer is malformed. These controls belong to authenticated human surfaces and marked agent tests; model request delivery remains coordinator-owned. Repeating an action returns its existing receipt and never creates a second input. See [Inbox direct delivery](native-inbox.md#direct-messages-to-the-inbox-router).

Stop cancels its exact active run and clears the person's waiting messages as one operation.
It closes the run's local steering line before waiting for the provider to cancel, so no further
unsent message leaves that line; an in-flight send retains uncertain or later confirmed evidence.
Their accepted inputs remain visible with canceled receipts; a queued retry that might have
reached the provider is uncertain and cannot restart automatically. Agent requests, returns and
saved work remain queued in their original order. Stop does not suspend the
session: later new messages and correlated returns can start new work. New agent/service input
during cancellation enters the FIFO instead of steering the stopping run. That run can no longer
originate outbound actions. Pause/archive remain separate session controls. Existing accepted
input bindings, canceled receipts, provider acknowledgements and uncertain effects
are never cleared or replayed to make the session messageable.

An adopted Codex run that already has provider work follows its retained provider turn ID, or
searches history by the original client-message identity when the turn ID was not retained. A
retained Stop enters exact reconciliation and interruption; callback completion and an empty or
unavailable history page do not prove provider termination. An unconfirmed result remains uncertain
in both the work and Stop receipt, under its original thread/run/attempt, and cannot submit a
replacement provider turn. The ordinary pre-submission Stop still exits without connecting.
The session action `clear-queue` settles the same human waiting messages without requiring an active run;
it is used to recover a queue that remained after an older Stop. It does not continue a paused
session or change any original input text.

### Forwarded input provenance

Forwarded input receipts and provider identity headers may include owner-resolved
`provenance:{source:{inputId,runId,sessionId},requestId,effectScope,originatingHuman}`.
`originatingHuman` is null when unproven, otherwise `{inputId,runId,sessionId,captureId?}`;
the optional capture ID identifies retained Inbox custody. The owner follows retained
source/run links and exact communication request records, never text claims.
`effectScope` is informational/work or null, and a delegated informational request
cannot widen to work. This is task provenance, not a new grant of human authority.
When a session still holds an open, delivered work request, a later informational wake
does not revoke that existing grant. A work ask made during that wake retains the wake's
actual source input and run, plus the exact earlier work input used as its authority.
The receiver's provenance follows that retained authority link for scope and original
human attribution. The owner checks that the work input belongs to the same session,
was handed to a run, remains open, and itself has work scope before accepting the ask.
Once the original request closes, that authority cannot support another ask. A session
holding only informational requests remains information-only.
The forwarded input's `origin` remains agent/service. Ordinary develop-session messages
need no workspace selection or work intent; only explicitly confirmed context is shared.

Human input and create's `firstInput` accept optional `evidence:{sourceId:string,sourceVersion:string,eventId:string}`: one exact retained source reference, not an array of search results or caller-authored dialogue. The authenticated surface validates that reference against retained source evidence; the owner retains it unchanged as input metadata. Supplying it never adopts a provider binding, grants consultation capability, or selects a different branch. Search/context responses and agent request/reply evidence arrays are separate shapes. This pins the existing native input representation and corrects the illustrative array in the earlier imported-ChatGPT input fixture.

The trusted surface validates selection/intent/procedure/prompt/workflow metadata against retained workspace references before constructing an input. `ObjectRef` is `{objectId:string,revision:string}` with nonempty exact retained identities. Selection is an array of ObjectRefs; intent and promptRevision use one such reference or null. Procedure retains its native `{definition:ObjectRef,step:nonnegative integer}` shape. Other application metadata retains its native typed representation; it does not start the deferred extraction/transform callbacks.

For input or `firstInput`, the authenticated surface server resolves those exact revisions and adds `context:[{kind:"selection"|"intent"|"procedure"|"prompt",reference:ObjectRef,text:string,sha256:string}]`. Each selection reference, non-null intent, procedure.definition and non-null promptRevision has its matching kind/reference context item; unrelated context references are refused. The `text` is the server-resolved textual content for that retained revision and `sha256` hashes its exact UTF8 bytes, without trimming, Unicode normalization or JSON serialization. The browser may choose references and human message text but cannot provide resolved context bytes or hashes; the surface adapter rejects caller-authored context and constructs this envelope only after authenticated workspace validation. A missing/unavailable revision is refused at that surface before owner admission, never silently replaced by the latest revision. Agent/model request tools cannot supply this human context envelope or use it to grant workspace authority.

The common owner verifies context shape, kind/reference correspondence and hashes, retains its exact order and bytes with the accepted input, and includes them as labeled reference material in provider preparation. It does not reread the workspace, synthesize context from an object ID, or invoke the held extraction runner. Its execution prompt hash covers the complete prepared prompt, including these retained bytes. `receipt.text` remains the original human message; references/context remain separately inspectable in `receipt.request`. Identical action/content/context returns the same input and pinned bytes even if the workspace later changes. The same action with changed references, context bytes, hashes or order returns409 `IDEMPOTENCY_CONFLICT` without retargeting or another provider admission. Missing context for supplied references returns400 `WORKSPACE_CONTEXT_REQUIRED`; mismatched reference/hash returns409 `WORKSPACE_CONTEXT_MISMATCH`.

Argument-map speech may also carry `canvasContext:{kind:"argument-map-speech",boardId,boardTitle,pageId,priorObservationSessionId?,segments?:[{text,spokenAt}]}`. This is application metadata from the authenticated Thinkering surface, retained separately from `text`. If segments are present, their ordered words joined by newlines must equal `text` exactly, and every segment has its UTC speaking time. The owner validates the shape and equality. On Codex turn start it sends identity, board/page facts, segment times, machine-correct capability instructions, and any interrupted-input continuity through Codex's separate application-context channel while the native user message is exactly `text`, including on retry or recovery. A checkpoint may steer only an already-running turn opened for the same board and page; its steering text is also exactly `text`. A different page or an ordinary message waits for its own turn, because steering cannot replace a running turn's application context. The session history and receipt likewise show `text` as the complete human message. `pageId` identifies only the still-open page that may apply a focus request and is not proof that the browser acted. `priorObservationSessionId`, when present, is a canonical server or Mac session address for the earlier passive canvas record. This metadata grants no additional authority.

Thinkering first creates or resolves the selected project session, then reads that exact owner's `/capabilities` route. It begins microphone capture only when `canvasContext` is exactly true. An older owner returns404, so no transcript is recorded or submitted; a field refusal is terminal and is never described as a pending outbox retry. The server Codex context calls the root-private Thinkering Unix socket directly. A Mac Codex context reaches that same server-owned socket with `ssh remote-box`; credentials and workspace data are not copied to the Mac. The context supplies the argument-map reads and mutation route on every newly started canvas turn, independently of the selected project's own instructions.

An attachment upload is authenticated owner custody, not an executable operation. Receipt ID/hash/name/type are stable on an identical action; conflicting bytes/metadata return409. The accepted input pins authorized custody IDs before preparation; provider handoff verifies decoded bytes against those pins. Session artifact responses are `{name,contentType,base64,sha256}` and require an artifactId returned by that session's history/result. Native detail/artifact reads survive completed runs and do not replay work.

Public source import validates `clientActionId` at authenticated ingress; this is source custody, not an executable accepted-input operation. The owner forwards only `{name,content,scope}` to the private `/sources/import` capability. Exact content/version/branch identities supply import deduplication, as specified by the source-custody exception above; importing bytes creates no additional client-action ledger, provider run or workspace replay.

### Gemini Takeout evidence and new sessions

Gemini Apps Takeout appears in the existing archive search and exact history with provider `gemini`.
Its canonical imported address identifies read-only evidence with no runtime thread or native binding.
Activity represented in the source index's tools lane can be found with `includeTools:true`.
The current Takeout parser emits no proof of reconstructable dialogue, including for grouped prompt/response evidence.
The owner records verified imports and a later first exact search hit in its private
[archive import observations](../runbooks/DIAGNOSTIC-SQLITE-SNAPSHOT.md#gemini-takeout-import-and-search).

The trusted local human creation route `POST /sessions/v1/sessions` accepts the usual new-session body
with `reconstruction:{address,sourceId,sourceVersion,branch}`, an explicit coding provider
(`codex`, `claude-code`, or `antigravity`), and a nonempty current request in `firstInput.text`.
The caller supplies only source locators. The private, digest-checking source adapter may add
`reconstruction:{sourceId,sourceVersion,branch,packetVersion:"gemini-export-dialogue-v1",dialogueDigest}`
to a Gemini source descriptor after the export establishes explicit conversation membership,
speakers, order, one revision path, full exported bodies and accounting for relevant records.
This marker is an adapter assertion derived from original evidence and is never read from upload metadata.
`dialogueDigest` is SHA-256 over UTF-8 `JSON.stringify` of the complete ordered event array.
Each object has keys in order `eventId, ordinal, role, locator, textHash, text`.
Ordinals are zero-based and contiguous, IDs are unique, and both user and assistant roles must appear.
All retained events must be dialogue. The adapter accounts for omissions separately.

The owner rereads and verifies the exact pinned source and each event hash, then checks the
address generation and descriptor again in the transaction that creates and queues the new
coding session. The lineage records the imported parent, version and path. The agent receives
source attribution and omissions with the ordered dialogue as evidence, alongside the new
request. The combined prepared first message is limited to 128 KiB, with no truncation.
An ordinary handoff or usage recovery can move a queued input only under its existing
pre-execution rules. Both keep the verified packet and the accepted request together.
Missing or invalid proof returns `GEMINI_RECONSTRUCTION_UNVERIFIED` before any session or turn
is created. An identical creation retry returns the original receipt even if the source has since
changed. Changed content under the same action ID conflicts. This is an owner API contract.

### Explicit imported ChatGPT binding

An imported source or input `evidence` alone never acquires a runnable binding. The explicit human bind route accepts an exact source anchor already retained under that canonical session: sourceId, sourceVersion, branch, messageId and textHash must all match. The owner records a `kind:"bind"`, `origin:"human"` operation before capability verification. Its immutable `request` is `{reference}` and its verification `admission` is `{bindingGeneration,reference}`, pinned to the owner's current generation; inputId/runId/requestId remain null. The owner supplies that operationId and generation to the private capability bind call. The peer independently reads this exact owner operation and current session/source, verifies the human bind intent and pins, and then verifies the signed-in native account, original conversation and exact browser anchor. It never requires an already-populated nativeBinding as proof of the first bind, and cannot substitute an old execution admission or caller-supplied receipt.

After verification, the owner adopts the returned exact binding only if the pinned generation still holds and the session is eligible for binding. Active native work cannot be retargeted. Adoption changes bindingGeneration from g to g+1 exactly once, invalidating the prior opaque address while preserving the canonical session ID, imported provenance, source evidence and lineage. The bound ChatGPT branch uses standard interaction policy and actual ChatGPT capabilities; this does not relax the policy of any distinct information-only consultation child. Binding itself admits no provider turn and replays no historical tool or workspace effect. The completed control receipt has null result; its SessionView carries the adopted nativeBinding and current capability truth.

An identical action/reference returns its existing operation (200) without another generation advance or verification. A changed reference under the same action returns409 `IDEMPOTENCY_CONFLICT`. A generation change during verification returns409 `BINDING_CHANGED`, preserving a failed control receipt and leaving the newer binding untouched. Unavailable capability, wrong account or mismatched source/version/branch/event/hash returns a concrete refusal with no binding adoption. A lost verification connection does not adopt a binding; the retained operation remains inspectable. Input evidence, source search and ordinary input never call bind implicitly.

These explicit bind and server-resolved workspace context semantics implement the native-owner clarification1789459294. They do not activate legacy extraction/transform callbacks.

### Standing agents and scheduled work view

`GET /sessions/v1/standing-agents/<role>` is the cheap lookup of one role's current session: `{role, binding: bound|unbound, session: {id, address}|null}`, a few exact queries within the read budget; an unknown role answers 404 `STANDING_ROLE_UNKNOWN`. Use it instead of the view below when only the session is needed.

`GET /sessions/v1/presentation/agents` is an authenticated, bounded owner read served by a read
executor. It returns `{agents, unownedSchedules, hostTimers, coverage}`. Each `agents` entry has
`role`, `job`, `folder`, `wake`, `binding` (`bound` or `unbound`), `session` (address, title,
provider and model, or null), `repeatingSchedule` (queued turn and root IDs, interval in
milliseconds and next firing time, or null), `armedWatches` (total count and up to 20 watch
IDs, kinds and short descriptions), and `lastRun` (end time, declared outcome, short outcome
or final text, and turn status, or null). A role with no matching live binding remains `unbound`.

`unownedSchedules` contains each queued repeating firing whose session has no current standing
role binding: `kind: "unowned"`, session, folder, repeatingSchedule and lastRun. A former role's
schedule becomes unowned when its binding moves. `hostTimers` has status `available` or
`unavailable`, a reason when unavailable, and items marked `kind: "host timer"` with unit name,
activated unit, next run and last run. Systemd is inspected in the read executor; no timers are
invented on a Mac or when systemctl cannot answer. Times are ISO-8601 where Concierge owns them;
systemd's own time strings are preserved. The response is capped at 32 queued repeating firings,
20 watch descriptions per role and 128 host timers. `coverage.complete` and the host timer
coverage say whether those caps omitted rows. The route's registered growth fixture exercises
it against growing historical turns; an unknown GET remains refused by default.

## Agent request/reply and return

Native search treats the historical Slack routing index as a separate evidence source.
A typed routing error (including a retired channel binding) leaves canonical input,
message, metadata and archive discovery available. The response keeps `coverage.complete`
false and records the routing error code/reason in `coverage.reason` and `omissions`.
An additional archive failure preserves both reasons. Incomplete coverage never proves
that no matching historical session exists and does not authorize a guessed destination.
When the response limit leaves returned archive candidates unexamined, coverage is
incomplete and its reason/omissions state their count. Those candidates are not read,
retained or materialized merely to establish coverage; this count does not estimate
matches beyond the source adapter's returned candidate set.
Archive candidates must pass two independent facts before becoming an imported session:
compact metadata from the exact indexed source/version/branch, and a prepared-history
response that confirms the matched event in that pinned version. The prepared-history
request supplies `eventId`; its response supplies the same `retainedEventId`, or the source
capability refuses a missing event. A failed or older responder makes archive coverage
incomplete and omits that candidate; it cannot turn the whole source context into a search
fallback. Deploy the source responder before this consumer. A release check must prove the
new responder's event-membership response for a known frozen source before activating this
consumer; old clients that do not send `eventId` retain their existing page response.

`POST /sessions/v1/requests`:
```text
{ clientActionId, sourceInputId, sourceRunId, targetAddress?, targetProvider?: "chatgpt",
  text, attachments?, evidence?, requestedEffect, afterRequestIds?, thread?, return_to_requester? }
```
Concierge resolves/validates the source principal/session/run from its retained input. Atomic acceptance persists the request and its result destination before dispatch. A named Inbox `thread` receives answers and terminal notices without a requester input; `return_to_requester:true` explicitly adds that input when the requester needs to act. Without a named thread, the requester receives the return. Requested effect is informational or work within existing authority; a peer message cannot grant workflow write/deployment permission. Exact existing request dependencies wait outside provider FIFO. A prerequisite that settles `unanswered`, `decision_needed` or `undetermined` holds a dependent for its requester's decision, with `statusDetail.code:"WAITING_FOR_REQUESTER_DECISION"` and `automaticRetry:false`, and the overdue event names it. A dependent asked after the prerequisite's answer reached its named thread, or after the requester accepted its `return:<eventId>` input, was asked with the outcome available; it is that decision and is dispatched. `POST /sessions/v1/requests/:requestId/cancel` (helper `sessions cancel`) withdraws the requester's own request; a target input never handed to its recipient is marked canceled so no later path delivers it.

Choose exactly one target: an existing `targetAddress`, or `targetProvider:"chatgpt"` to create a new conversation for explicit human ChatGPT intent interpreted by the existing admitted agent. The latter atomically retains one common ChatGPT session, its agent-origin `create` operation with `firstInput`, the source request operation, and the return obligation. It uses the same owner creation, FIFO and configured browser capability; it never calls the human-surface create route with fabricated human authority. The request receipt's `request.targetSessionId`, `request.targetAddress` and `request.targetProvider` identify the selected effect. Its `requestId` resolves the original request and result; the first-input operation is `request:<requestId>`. The helper's request view also exposes `operation_id` and `target_input_id` for exact inspection.

A historical `targetAddress` advertising `consult:true` and `send:false` accepts informational contact through this same request route. The public capability is true only when the imported source has a nonempty branch, a 64-character lowercase hexadecimal source version, an exact consultation pin matching source ID and version, a nonempty boundary, the `dialogue-v1` packet version, and a retained-source context reader. Missing or invalid pins and a missing reader produce a read-only reason; the session remains searchable and its history remains readable. Earlier-work answerability uses that same public capability, so it does not invite an agent to consult an ineligible source. The owner still pins its source/version/branch/boundary, verifies the retained dialogue bytes and any supplied evidence, and atomically creates a restricted child with an agent-origin `consultation` input plus the correlated return obligation. `request.targetAddress` remains the selected historical address; `request.targetSessionId` and receipt `childSessionId` name the distinct executing child. The target input remains `request:<requestId>`. No caller-created history packet or human-origin conversion is accepted. Work and attachment inspection are unavailable. Refreshing source bytes advances the address binding generation, so stale addresses fail instead of selecting newer evidence. The separate `/consultations` endpoint retains its authenticated human semantics.

The existing `router-actions.sh sessions ask --provider chatgpt` command maps to this same request owner and accepts either the exact native input/run pair or an accepted Slack input pair. Missing, stale, unadmitted or restricted sources refuse before creation. Consultation-only and ChatGPT sessions cannot use this creation command to gain outbound authority. Source/action retries retain the first target and question; conflicting content fails without mutation. Unavailable creation retains a failed first-input operation and a correlated failure return with no turn, fallback or later automatic retry. Configured starts retain their exact admission and capability failure evidence, including uncertainty; a settled request never starts replacement provider work. ChatGPT answers return automatically through the existing service-origin return path, without ChatGPT session tools or Slack publication.

An exact ChatGPT attempt explicitly parked by its execution owner returns its retained failure once the owner is released and the ended timestamp/failure class are durable. This settles only the request's failure return; the uncertain provider turn and session exclusion remain parked under their existing recovery policy. The return's output reference carries the retained error. It does not claim provider completion or authorize another send.

`POST /sessions/v1/requests/:requestId/replies`:
```text
{ clientActionId, sourceInputId, sourceRunId, kind: partial|final, text,
  workDisposition?: completed|failed|needs_decision, evidence?,
  attachments?: [custodyId], files?: [{name, contentType, base64}] }
```

A reply may carry files, so a result with images never travels as a separate request.
`files` are the replier's own bytes; `attachments` are already retained custody it forwards
without downloading them. A custody ID alone grants nothing and an unknown one is refused.
The owner retains every file before it acknowledges the reply, under an action identity
derived from the source input, action ID and position, so a retry of the same action reuses
that custody while different bytes conflict instead of sending a second copy. The ordered
custody IDs join the reply's idempotency comparison. `text` may be empty when at least one
file is present; a reply with neither text nor a file is refused. The reply event, the
requester-side response event, the request's `result_json` and the retained `reply` operation
each carry `attachments` as ordered custody IDs — never bytes, and only when the reply had
files. The `return:<eventId>` input carries the same IDs in its payload, so the requester's
provider turn lists those files beside its text as it does for any attached input. Each request an `--also`
reply settles and a result copied from a declared completion carry the same IDs.
Only a live run of the exact recipient session may answer. A final settles exactly the requests it names (this one and any `--also`). Several requests sharing one recipient turn are settled only by their own replies; a sibling's reply never settles another request. Results settled that way before November 4, 2026 keep `answered_by_request_id` and `shared_turn_requests` in their output as history. A turn ending never settles a request: with no explicit reply the request stays open, waiting on the recipient session, whatever the turn text says. Only a recipient with no reply command (ChatGPT, consultation-only) answers with its turn, when the acknowledged turn was dedicated to this one request with no steering. A request that steered in without provider acknowledgement still waits for its own reply; its own input and run remain a valid source. That citation is strong evidence of receipt, not proof, because the input ID derives from a request ID other messages can quote, so it records no acknowledgement. Any live run of the exact recipient session may reply to a request already delivered to that session, including after an interruption. An explicit final arriving after an owner-inferred `undetermined`/`unanswered` recorded before September 23, 2026 supersedes it (`superseded_by_event_id`) and returns as its own event; the earlier return stays history. A peer origin answers each forwarded reply with `recorded`, `duplicate` or `refused` for that event. An exact retry can return its committed receipt after the run ends. For a peer delivery the receiving machine compares the request, exact source run and normalized reply with its retained record, including attachment custody and notification intent. A reused action identity with different reply content or a different request is refused before new custody or delivery, and a conflicting notified partial is also recorded as a refused notification attempt. A frozen ask can be resumed after its run ends: a live run of the same session sends the identical ask with `resume_source:{input_id,run_id}` naming the original accepted input and the exact ended run it was admitted to. The owner authenticates the live run and takes authority and liveness from it alone (an informational run cannot revive the original input's work grant), and then deduplicates and admits under the original source and action; the payload fingerprint is compared with the authorizing grant the original recorded, so it returns the one admitted request or admits it once; a changed payload is an idempotency conflict, and a live original run, another session's input, a mismatched run, peer, saved, correction and recovery asks are refused. `unanswered` holds dependent requests for a requester decision; only a failed or canceled prerequisite yields `dependency_failed`. Work running under a live owner is not a stall: the due-time inspection defers to the next interval instead of reporting it, and when a stall is real the requests one recipient turn holds report one health event between them rather than one each. Returns enter the canonical requester inbox/queue, waking idle sessions automatically and retaining stopped/archived/uncertain deliveries. Live steering is permitted only into the original asking run identified by the retained request; a later run receives returns through FIFO. A partial (progress) reply is never a return: it is recorded on the request (`response` event, `sessions get`, the stalled notice, and an Inbox thread post) with status `received` and no input, so it wakes no requester, local or peer. Each wake re-read the requester's whole conversation; one lab session re-read about 860k tokens per progress note, four times for one note sent to four of its requests (2026-10-08). Automatic results create no reciprocal obligation. A return's words are prose for the reader (`session-notices.ts`): the request by its summary, the responder by its title, its outcome, any delivery uncertainty, its files and the responder's address for follow-up; the exact request, origin and authority travel only in the input's identity header. A request whose run ended `cancelled` settles `canceled` with `output.stoppedBy`: `tejas` when a human `stop` operation names that exact run (local, or the peer's `execution.stoppedByTejasAtMs`), with `stoppedAtMs` and words telling the asker not to report it back; otherwise `not-tejas`, with words asking for follow-up. His own stop of work the Inbox sent for a thread is a quiet service post in that thread (no router turn, nothing filed, a forwarded reply of his marked `canceled`); every other asker still receives the return (2026-10-08, the Cortex run he stopped that notified him).

A final reply to a work request may declare `completed`, `failed`, or `needs_decision`; partial replies and informational requests cannot carry a work disposition. Declared completion settles as answered when the reply is recorded, without waiting for the answering run to end: a recipient that takes new requests by steering can stay in one run for hours. A named Inbox thread receives ordinary completion and informational answers directly and keeps the retained event, result and receipt without admitting a second input to the requester. The requester wakes when it must act: an explicit return, a final hand-back, a failed or `needs_decision` disposition, an unclassified work final, an overdue answer, or a failed, canceled or unconfirmed run. A cancellation caused by Tejas's own Stop remains quiet. Requests without a named thread still return every outcome. Finals to the same requester from the same responding session with byte-identical words and the same disposition share one actionable return, which names every request it closes; a later identical copy joins the return already delivered and starts no requester turn. Requests an `--also` reply names each record their own final from that same declaration. Only a paused, archived or missing requester holds an actionable return. Events marked `retained` before September 21, 2026 are legacy history and are not replayed automatically. There is no retained-text recovery for a recipient that has a reply command; execution completion is not an answer. `needs_decision`, `unanswered`, and `undetermined` hold dependent requests, while failed/canceled outcomes fail them. The wake policy reads the exact retained final and outcome; `requestedEffect` distinguishes an unclassified work final from a successful informational answer, but cannot turn failure or uncertainty into quiet completion. Existing settled returns are not retrospectively suppressed.

`GET /sessions/v1/requests/:requestId` inspects receipt/return events. `POST .../:requestId/cancel` requires source-bound authority and stable action identity. Cancellation remains distinct from native Stop.

## Peer instances

A Concierge instance may serve this same API on a tailnet listener guarded by
`Authorization: Bearer <shared token>`; the Unix socket is unchanged. Peer-only routes,
additive to everything above, carry a request between two instances' ledgers:

| Route | Contract |
| --- | --- |
| `GET /sessions/v1/peers` | `{self, peers:[{name,url,lastUnreachableAt}]}`: this instance's name and its configured peers. |
| `GET /sessions/v1/status` | Includes `operations:["project.setup","project.setup.placement.v1","project.setup.expertise.v1"]` when this owner accepts grouped placement and nested lab expertise orders. Missing support parks a sender order as `needs_update`. |
| `GET /sessions/v1/projects/:name/files?path=…&machine=…` | Lists at most 400 direct children of one relative folder under a registered project root as `{project:{name,cwd},path,entries:[{name,path,kind}],truncated}`. The named machine answers through the existing peer channel. Absolute paths, traversal, symlinks, hidden paths and credential-like names are never returned. File content remains on the separately bounded `GET /sessions/v1/files` read. |
| `POST /sessions/v1/projects/new` | Server owner socket only: `{name,purpose,consultation,source:{input,run},template?,hereOnly?}`. Requires a completed, unconsumed placement reply from the bound workspace organizer to the creating session, matching the project, purpose, template and group. A group is one plain folder or the lab's established `agent-ecology/expertise` nesting. The latter requires the registered lab parent and its `/expertise/` ignore rule, and uses private `tejasdc/expertise-<name>` GitHub custody. Creates and pushes one private GitHub project before recording orders. No folder is created without that accepted reply. |
| `POST /sessions/v1/projects/canvas-policy` | `{consultation}` names one completed request answered by the currently bound workspace organizer. The owner derives `group` and `template` only from that answer's exact raw JSON body and retains its reply source as one immutable policy revision. Existing board bindings keep the revision they used. Ordinary project creation continues to require its own completed consultation. |
| `POST /sessions/v1/canvas-projects/ensure` | Authenticated owner entrance: `{clientActionId,boardId,boardTitle,boardClock?,existingProject?:{name,inside?}}`. The board identity owns one immutable project choice. A new board reads the current Canvas policy and creates its own project; an explicit registered existing-project binding is reused without title inference. The browser gives each later title revision a distinct action identity for command custody; the owner accepts it for the same board without changing the project choice, and replaces the display title only when its revision clock is newer. An old client omitting the clock cannot roll a newer title back. The project folder and session identity stay fixed. The reply becomes `ready` as soon as the server scaffold is usable; private GitHub and Mac setup continue under the same durable operation, and a later remote error does not revoke that local readiness. Returns `{state,boardId,title,project:{name,inside,sessionProject,ownerId,serverPath,macPath,macState,template,created},retryAfterMs,policyRevisionId,error}`. The project catalogue includes `canvasTitle` for generated Canvas projects so project choices can show the live board title beside the stable folder name. |
| `GET /sessions/v1/canvas-projects/:boardId` | Reads one retained Canvas project status from its prepared binding without calling the runner or Mac. Server and Mac paths are the last facts confirmed by their respective project catalogues; a never-confirmed path is `null`. The binding is re-checked off the read path at local creation, Mac setup results, peer contact, owner start and on a read older than 60 s; a catalogue that answers without the project clears its path, while an asleep or unreachable machine leaves the last confirmed path. Only a binding never checked (retained before this) waits for its first check. |
| `POST /sessions/v1/projects/share` | Owner socket only: `{name,to,source?:{input,run}}`. Requires a registered local Git project with matching `tejasdc` origin and pushed branch. Records one durable order for the named peer. |
| `GET /sessions/v1/projects/:name/status?peer=…` | Reads local retained orders with peer, state, result and creation time; no peer connection is needed. |
| `POST /sessions/v1/projects/cancel` | Owner socket only: `{name,to}`. Cancels an order only while it is still recorded and no delivery attempt is in flight; it does not remove a project. |
| `POST /sessions/v1/peers/operations` | Peer receiver: exact `{orderId,kind:"project.setup",origin,project,folder?}`. `folder` is the organizer's accepted plain grouping folder or the lab's established `agent-ecology/expertise` nesting; the receiver derives its own path, validates the destination and group-specific GitHub origin, then returns the retained outcome. A nested expertise order waits until the receiver advertises `project.setup.expertise.v1`. |
| `GET /sessions/v1/peers/operations/:orderId` | Sender pulls the receiver's retained outcome; this complements the push. |
| `POST /sessions/v1/peers/operations/:orderId/outcome` | Receiver pushes `{outcome}` to the origin. Sender retains one terminal result and returns it to the requesting session when source identity exists. |
| `POST /sessions/v1/peers/project-notices` | A Mac owner without a local Inbox forwards one retained project notice `{orderId,sourcePeer,kind,text}` to the cloud owner. The cloud owner uses the existing provider-free notice and topic filing path; the sender retries until acknowledged. |
| `POST /sessions/v1/peers/mac-disk-warning` | Early warnings carry `{episode,freeBytes,recovered}` and keep `mac-disk-low:<episode>`. Urgent warnings also carry `urgentCrossing` and `observedFreeBytes` together, with key `mac-disk-urgent:<episode>:<urgentCrossing>`. Identities are positive safe integers, free-byte counts are nonnegative safe integers, and recovery is boolean. Cloud-only, requires the gateway's authenticated-peer mark. The server derives Inbox text and uses the original urgent reading when delivery follows recovery. Unknown fields and caller prose are refused. A matching `{status:recorded\|duplicate,key}` acknowledges an exact warning once. The Mac persists the delivery before sending and retries through existing upkeep even after recovery or a version refusal. Receipt proves server Inbox acceptance, not device display. See [Mac disk maintenance](../runbooks/MAC-DISK-MAINTENANCE.md). |
| `POST /sessions/v1/peers/requests` | Origin → target: `{requestId, origin:{peer,sessionId,inputId,runId,originatingHuman?,effectScope?}, provider|address, effort?, project?, title?, summary?, text, originalRequestText?, requestedEffect, files?}`. For a new session, `summary` is its one-line work description; an older sender may omit it. The target creates the session (or retains a `request:<requestId>` input on the addressed session), retains the delivery and dispatches. Returns `{sessionId, address, operationId}`; a repeated `requestId` returns the existing delivery. |
| `GET /sessions/v1/peers/requests/:requestId` | Target → origin facts: `{requestId, sessionId, address, inputState, inputError, stillWorking, execution:{turnId,runId,status,settled,acknowledged,acknowledgedAt,stopped,dedicated,steeringStatus,text,error,sha256}|null, replies:[{eventId,kind,status,text,workDisposition,createdAtMs,completion}]}`. The origin, never the target, decides the outcome from these. |
| `POST /sessions/v1/peers/requests/:requestId/prompt-answer` | Origin → target: `{originSessionId,originInputId,originRunId,questionId,createdAtMs}` adds the existing prompt-answer clock to an already accepted request. The authenticated peer must match the delivery's original source tuple. `createdAtMs` is the original origin request time. Returns `{recorded:true}` without admitting or resending work. A changed retained clock identity is refused; a repeated identical command reuses the one reminder. |
| `POST /sessions/v1/peers/requests/:requestId/replies` | Target → origin: `{eventId, kind:"progress"|"final", text, workDisposition?, evidence?, completionTurnId?, files?:[{name,contentType,base64}], responder:{peer,sessionId,inputId,runId}}`; idempotent by `eventId`. `files` are the reply's attachments read from the target's custody at forward time, because the origin cannot reach it; the origin admits them into its own custody keyed by request ID, event ID and position, so a re-forward reuses it, and records those origin-side IDs on the peer event and its return. `text` may be empty when the reply carries a file. Returns `{outcome}`. |
| `GET /sessions/v1/peers/requests/:requestId/replies/:eventId` | Origin pulls one retained reply, with the same full body as a push. File transfers use the normal read timeout as a maximum idle period between received bytes and retain the existing 64 MiB response limit. The origin checks the exact advertised event, responder and file count before recording the reply. A failed transfer leaves the reply eligible for the next reconciliation even when the target's push window ended. |
| `POST /sessions/v1/peers/requests/:requestId/notify` | Target → origin: the request's execution or replies changed; the origin re-reads the facts and returns `{outcome}`. |

For a transferred incoming recovery duty, the exact authenticated status adds
`operationId` and `custodyPlacement:{version:1,canonicalInputId,predecessorSessionId,
placementInputId,placementTurnId,transfers}`. Each transfer names its request,
accepted handoff, original input and predecessor/successor identities, derived
from committed handoff inventory and owed-item records. The origin anchors this
chain at its retained acceptance before resolving the current custodian. Original
recipient, address and accepted-input columns remain historical provenance; the
receipt exposes those separately as `accepted_recipient`.
An ordinary accepted handoff that moved the owed request reports the same
`custodyPlacement`, with the first transfer's input as `canonicalInputId`, the
last predecessor as `predecessorSessionId`, and the current accepted input and
turn as the placement; without it the origin refuses every status read as
`session_id_mismatch` and holds the successor's replies as `pending`.

Status keeps the selected attempt's truthful terminal facts. A selected Stop/error
cannot settle an independent transferred duty through polling or notification.
Only that duty's explicit final or legitimate requester cancellation supplies its
disposition. A final from the new custodian still passes the exact task proof
identity check. If a push arrives before authenticated custody reconciliation,
the reply entrance returns `{eventId,recorded:"pending",outcome}`; the sender
retains it, and the existing exact-request status reconciliation/pull confirms
custody and records the event once. An unmatched responder assertion supplies no
transfer authority and stays pending. An event's author is distinct from the request's
current holder: status, push and pull carry each retained reply's original author
(`responderSessionId`; its absence means the current recipient). A reply retained by an
earlier holder before a handoff is accepted once when the committed handoff chain names
that holder and the current holder's authenticated status lists that exact event with
that author; its original proof is validated against that author and is never
rewritten. Current custody alone decides who may create a new reply. Late outgoing child returns keep their
original request/event/input identity and follow the already-transferred source
holder, remaining held there when it cannot receive them; the child is not resent.
An explicit asked question may be linked after peer dispatch. The origin reconciles the
accepted request before sending its late clock command through the existing peer channel.
An older or offline receiver leaves that clock acknowledgement pending; reconciliation
retries only the clock command, never the accepted task. Existing answers and closed
deliveries take precedence. The recipient uses its existing answer reminder, timed from
the original request, while the origin retains the question and its visible delay state.
See [prompt thread answers](../architecture/PROMPT-THREAD-ANSWERS.md) for the local and
peer reconciliation rules.

For delegated work, the sender can retain and transmit `originalRequestText` with the exact request identity before adding earlier-work context to `text`. The receiver accepts it for Interest matching only when it is the unchanged final request segment, and retains it on the first accepted delivery. Interest matching also requires retained human work provenance. Retries reuse the frozen request, and a repeat cannot replace the original text already accepted. Older or mismatched envelopes still carry the normal prompt and create no Interest lookup.

For the branch's ChatGPT answer contract, new peer admissions add `answerGuaranteeVersion:1`; a ChatGPT target also requires `answerObligation:{id,task:{kind,id},attemptId}` matching its request ID. An addressed ask whose provider is absent from retained catalogue and earlier admission records reads the peer's exact session view, verifies its session ID and address, and retains the returned provider before admission; a known address continues to queue while its peer is offline. Admission echoes the version recorded with that delivery. Status reports the receiver's current `answerGuaranteeVersion:1`, the retained `acceptedAnswerGuaranteeVersion` (`1` or `null`), `unresolvedChatGptObligations` (a nonnegative integer), and `answerTaskReady` (a boolean) after checking both open obligations and pending legacy classification for the exact peer-delivered task. A v1 status with incomplete or contradictory guarantee evidence is a failed read, not confirmation. The sender checks exact request, target session and address before retaining status, including the nested execution and reply-summary fields used for reconciliation; documented legacy omissions and additive fields remain valid. A failed status read leaves the last valid status visible for diagnosis, marks it ineligible for inferred closure, and does not turn it into evidence that an old peer accepted the request. An old accepted request stays held until the upgraded receiver returns this exact status; the same response completes that reconciliation without another read. Its replies can then resume, but inferred settlement requires a fresh `answerTaskReady:true`. A pre-upgrade final without `settlementProof` is accepted only when that exact upgraded status also matches its request and target session and says the task is ready, with no unresolved status-read failure. New worker finals carry `settlementProof:{version:1,requestId,recipientPeer,targetSessionId,unresolvedObligations:0}` after the local task guard; a `failed` or `needs_decision` final can instead cite every open obligation with `--open-chatgpt`, and its proof carries those exact IDs while the duties remain open. Push and pull preserve the proof. An explicit requester cancellation remains effective even while peer status is unreadable; inferred cancellation from a remote execution still requires the current task-answer guard. An ambiguous admission keeps the original request ID and retained body for idempotent reconciliation, with one stable typed notice identity across repeated legacy observations and one in-flight status reconciliation per request; an HTTP error alone cannot settle it. Receipts expose the retained guarantee fields, identity validity, read-failure/recovery time and event creation time without replacing unknown fields with guesses. See [ChatGPT answer obligations](../architecture/CHATGPT-ANSWER-OBLIGATIONS.md) for task and recovery states.

`POST /sessions/v1/peers/requests/corrected-attachment` is the only peer admission route for a corrected ChatGPT attachment. An older receiver has no route and cannot send the correction. The new request carries `correctionOf` and the original obligation ID with a new attempt ID. Before retaining the new target input, the receiver verifies the original peer delivery's origin, task, question and target, confirms it has no recipient final, reconciles the original native run with Thinkering for an exact pre-Send attachment rejection, and checks that a corrected file has changed bytes. It retains a digest of the complete corrected request and refuses any changed bytes under the same request ID. Its accepted receipt returns `attachmentCorrectionVersion:1`, the original run ID and rejection reason. The origin keeps the old obligation active while the peer is offline or its response is ambiguous; after the exact corrected request is accepted, it records a new attempt under that obligation before reading the result. Retrying uses the same request ID and dedicated route. If Tejas withdraws the original duty before any peer POST attempt, the queued correction closes without sending. After an attempted POST, the origin first reconciles the same remote request ID and never retries the corrected send; it cancels the exact accepted request when found or leaves one visible uncertain hold.
| `POST /sessions/v1/resurrections` | Trusted authenticated human surface: `{clientActionId, address}`. A peer address `<peer>/session:…` keeps its existing archive-copy behavior: a distinct reconstructed session here, with `resurrection:{peer,sessionId,address,threadId,archivedAt,archivePath,resurrectedAt}`. A local imported Claude/Codex address with a provider-native UUID continues that UUID in its recorded folder on the owning machine; `resurrection.kind:"continued-in-place"` distinguishes it from an archive copy. The owner calls the authenticated peer route `POST /sessions/v1/resurrections/native` with the pinned provider UUID and folder when that folder belongs to a peer. The owning machine refuses a missing folder with `RESUME_FOLDER_UNAVAILABLE`. When its own provider transcript is gone it answers `NATIVE_TRANSCRIPT_UNAVAILABLE`, and the requester resends once with `restore:{name,sha256,base64}` taken from its transcript archive of that machine; the owning machine verifies the checksum and that the bytes are this conversation, writes them only where nothing exists (Claude: its projects folder for the recorded cwd; Codex: its dated sessions folder), and never records the bytes in its ledger. A bad copy is `NATIVE_TRANSCRIPT_RESTORE_REFUSED`; an unreachable peer yields `MACHINE_UNREACHABLE`. The imported source retains a completed control with the resulting session ID, and repeated actions or a prior unarchived binding return the same session. No provider turn starts until a message is sent. |

Project creation and the outgoing orders enter one ledger transaction after the external
GitHub push. The sender's `project_creations` row records the private creation, and
`project_setup_orders` retains each peer order and pending notice or return. The receiver's
`project_setup_receipts` deduplicates by order ID and retains the outcome. Sender states are
`recorded`, `delivered`, `needs_update`, `done`, `already_present`, `refused`, `failed`, and
`cancelled`. A transient receiver failure remains delivered and is retried; permanent
failure is terminal. Orders do not expire. One live order exists per project and peer; sharing again after a
refusal, permanent failure or cancellation records a new attempt with a new order ID, because
the receiver keeps a permanent failure as that order's final answer.

Peer sessions in search results carry `availability:{state:"live"|"archived-only", reachable, note}`: `live` when the running peer confirmed the session, `archived-only` when this instance's transcript archive or the peer's last catalogue found it and the peer did not answer. A session is never omitted because its instance is offline. `coverage.peers` reports each peer's availability. A peer search or the local meaning index can return a compact catalogue card even while that peer is live. The shared search response boundary completes every peer card before either the browser or an agent receives it; a card with no current control facts has every control explicitly unavailable with a reason. Opening the exact session fetches its current controls.

Cross-instance session identities read `<peer>:<n>` in receipts, provenance and events
(`request.targetSessionId`, `provenance.source.sessionId`); an instance's own sessions
stay `concierge:<n>`. Thinkering presents a peer's sessions under that peer's prefix.

## Observations and application callbacks

`GET /sessions/v1/events?after=<cursor>` reads durable events; `GET /sessions/v1/events/stream?after=<cursor>` streams new events using the same cursor. Event shape:
```text
{ cursor, eventId, sessionId, operationId?, inputId?, runId?,
  kind, at, payload, transient? }
```
Reconnect replays observations only, never resubmits a run. Durable admission, acknowledgement, terminal results, requests/replies, capabilities and application-publication state have ordered IDs. Transient progress may be lossy and cannot overwrite a terminal result.

`GET /sessions/v1/events` returns `{events, nextCursor, hasMore}`; cursor/nextCursor are opaque strings (null before any event). SSE uses each event's cursor as its `id`, `event: session`, and its complete JSON event as `data`. Optional sessionId/runId/kind query filters select exact owned aliases and do not change the global cursor. `runId` and `kind` accept comma-separated sets; `kind` also filters the SSE subscription. Optional `limit` (1–1000) bounds one read: `nextCursor` is then the last sequence the read scanned rather than the last event it returned, so a filtered continuation neither repeats nor skips an event, and `hasMore` is true while the page was full. Reading unread or mention state must use these bounds; `after=0` with no kind or limit returns the session's entire retained ledger and is not an attention read. Consumers retain the last processed cursor across disconnect; they never convert reconnect into input admission. The following two kinds provide the existing native AgentObservation/AG-UI view without another run stream owner:

For a cold read cache, SSE accepts `after=now` to begin at the current ledger head, paired with authoritative history reads. The owner sends a reconnect's gap in pages of 200 events, releasing its loop between pages and waiting while the client has unread data, so a far-behind cursor receives its whole gap without holding the owner (a single-read replay held it 5.6 s and queued 674 MB, incident bfb3021e, 2026-10-12); the frames and order are unchanged. After initial catch-up, it emits `event: caught-up`, `id: <cursor>`, and `data: {"cursor":"<cursor>"}`. This control frame is not a session message. `Last-Event-ID` takes precedence on reconnect. Consumers persist cursor and corresponding cached state together and coalesce catch-up invalidations before refreshing changed sessions.

An unfiltered stream (no `kind` or `sessionId`) also says when the prepared session cards changed. Right after `caught-up` it sends `event: cards` with `data: {"head":"<generation>.<ready>.<change>"}`, and sends it again each time that position moves; the owner checks it every 250 ms while such a stream is open. The position moves only when a card's shown fields change (the card worker writes no change otherwise), so a card list re-reads `/presentation/sessions/changes` on this frame instead of after every event: before it, thnkr.ing re-read both spaces after every event and about 95% of reads came back empty (December 11, 2026). The frame has no `id`, so reconnects still resume from the last owner event; a consumer that has never seen `cards` from an owner keeps re-reading after that owner's events.

- `kind:"run"`, payload `{run:RunView}`. RunView is `{id, threadId, provider, purpose, state, createdAt, updatedAt, sessionId, turnId, error, worktree, changedFiles, verification, selection, nativeBinding}`. Here id is the common run UUID and threadId the canonical session ID; the nested sessionId/turnId retain the native provider session/turn identity (nullable). State is queued/running/completed/failed/canceled/uncertain. Worktree is a trusted configured path or null, never an authority accepted from a caller; changedFiles is string[]; verification is null or `{state:"not-run"|"passed"|"failed",fingerprint:string|null}`; selection is pinned object references; nativeBinding is Binding or null. Error is a safe string or null, matching the existing run UI.
- `kind:"receipt"`, payload `{change:"retained"}`, names the exact accepted input in both `operationId` and `inputId` when the surface receipt becomes durable while no turn exists. It is a receipt delta only: it proves owner custody, not queue or provider admission. A later `accepted` event may bind the same input to a turn. The owner commits this event with a newly held surface input; startup adds the same deterministic event for a still-held older surface input with explicit queue intent and no receipt-changing event. It does not infer custody for ambiguous legacy inputs. Reconnect replays it without admitting work.
- `kind:"delivery"`, payload `{state:"sent"|"ambiguous"|"failed"}`, on the exact input whose live delivery into a running turn changed, keyed `delivery:<inputId>:<state>`. A follow-up can be confirmed mid-turn with no other owner event on it; this lets a surface refresh that input's receipt at once. It changes no unread or attention state; the receipt remains the authority.
- `kind:"human_command"`, `operationId` is the browser action ID, payload `{command:CommandStatus}` with the full terminal authenticated command status, including immutable `commandIdentity`, `status`, `decisionStage`, `ownerStatus`, and `ownerResponse`. The capture database commits settlement and an outbox entry together; the owner records this event durably before acknowledging that entry. A duplicate uses the same event ID. A consumer accepts it only for its exact saved action and uses the command status read after a missed event or reconnect. The event neither resubmits the command nor changes unread state. The event `sessionId` is the addressed local session, containing Inbox session for a topic, or Inbox stream anchor for commands without an existing target session.
- `kind:"message"`, payload `{message:Message}` with exact stable message ID, common run alias on the envelope, native turn/tool/detail/rich-content fields retained and submission attribution as specified below. A proven native input match uses that input's ID for event inputId/operationId, including steering. The surface adapter can emit `{kind:"run",run}` or `{kind:"message",message}` after provider spelling conversion. A terminal run event remains terminal when a delayed transient progress event arrives.
- `kind:"history"`, payload `{providerThreadUuid}` records a successful provider subscription attach or reconnect. It tells an open consumer to re-read native history because retained items may predate live observation; it neither replays a provider item nor admits input.

These are views of existing turns, not a new run store. Existing UI `/api/agents/runs/:id/connect` may adapt this stream using the exact run UUID and a retained cursor. History/tool parts obtain detailKey from the matching Message; original provider detail and artifact IDs are not guessed from rendered prose. Retired job history routes/UUIDs are not aliases of this new run view.

The previously specified legacy workflow preparation/result callbacks are on hold under Tejas's reduction1789456026.592159. Do not implement them or import old completed receipts to preserve a runner that may be replaced. The retained invariant is that Thinkering alone owns semantic validation and idempotent publication of workspace effects. `workspace.sqlite` remains untouched by convergence, and completed model calls or publication effects are never replayed. Any later runner integration must retain stable run/output correlation and this boundary; it does not block the common session surface.

### Source capability bodies

These are POST routes on the configured Thinkering private socket, not on the Concierge socket. They adapt the existing source custody/index/refresh implementation. Import and refresh may retain immutable source bytes and update the existing index, but never accept executable work, publish workspace effects, or create a second session catalogue. A `scope` is an import namespace, not authenticated provider-account authority. Paths and upstream browser URLs come from configuration or verified provider responses, never caller-selected network targets.

| Route | Request body | Response body |
| --- | --- | --- |
| `/sources/search` | `{query, includeTools, limit?}` | `{sources: Source[], matches: SourceEvidence[], complete, reason, indexedAt, refresh: Refresh[]}` |
| `/sources/context` | `{sourceId, sourceVersion, branch, eventId?, limit?}` | `{source: Source, evidence: SourceEvidence[], hasMore}` |
| `/sources/import` | `{name, content, scope}`; content is the exact UTF8 source text | `{sources: Source[]}`; repeated identical bytes preserve source/version/branch identity |
| `/sources/history` | `{sourceId, sourceVersion, branch, cursor, limit, eventId?}` | `{messages: Message[], nextCursor, retainedEventId?}`; each message includes its pinned `source` evidence; an `eventId` request requires the same `retainedEventId` after exact version/branch membership verification |
| `/sources/refresh` | `{provider:"chatgpt"}` | `{refresh: Refresh[]}`; one explicit pass through the existing coalesced refresh owner, with no execution admission or new scheduler |

`Source` is `{id, provider, scope, nativeId, synthetic, title, createdAt, project, version, branch, messages, omissions, consultation}`. IDs/branch are opaque source locators; provider uses the wire provider spelling. `project` is string or null, `synthetic` boolean, `omissions` string[], `messages` SourceEvidence[], and consultation is the pinned dialogue-v1 source reference or null. A source does not contain a new canonical session ID. `SourceEvidence` is `{sourceId, sourceVersion, eventId, ordinal, role, locator, textHash, text}` with role user/assistant/tool and nonnegative ordinal. The owner adds its canonical `sessionId` to form surface `Evidence`. It never mistakes the source adapter's composite key for a canonical ID.

`sourceVersion`/`Source.version` is lowercase SHA256 hex of the exact retained UTF8 source bytes, including whitespace. `textHash` is SHA256 of the exact UTF8 `text`, with no trim, newline conversion, Unicode normalization or JSON serialization. Source-version, branch, event, role, locator and text hash stay together. Context/history must reject missing or changed pinned evidence (404/409); they cannot silently substitute the latest version or a nearby branch. Cursor is null for the first page and otherwise the returned opaque string, valid only for that source/version/branch. A page with missing assets or incomplete ancestry preserves its omissions. The source fixture includes literal source bytes so consumers can independently verify hashes.

`Refresh` matches native source coverage: `{accountScope, state, inventoryComplete, discovered, saved, indexed, failed, reportedTotal, lastAttemptAt, lastCompleteAt, reason}`. State is idle/refreshing/partial/failed; counts are nonnegative integers; reportedTotal is integer or null; account/timestamps/reason may be null. An idle refresh is not complete unless inventory and saved/indexed counts prove it. Surface `Coverage` is `{complete, indexedAt, sources, reason, refresh, omissions}`; `sources` is a count, indexedAt/reason nullable, omissions string[]. Search adds no tools or contact capability merely because an evidence result exists.

`Message` retains the native history fields `{id, role, content, tool, phase}` (tool/phase nullable), and optional `detailKey`, `submissionId`, `inputId`, `replyToMessage`, `toolCallId`, `turnId`, `attachments`, `richContent`, `source`. The owner-projected `inputId` is the accepted input a message belongs to, for any role: a matched user message's own accepted input, and for an assistant or tool message the input its retained message event records. It is established when the owner observes the message, never inferred from page order, so a thread is one request plus every message carrying that `inputId` and reads the same after a reload. Several retained events for one message must agree; a disagreement leaves it absent, as does an unmatched message. `submissionId` keeps its separate provider-submission meaning and is not a substitute. The same projection applies to history and message events. A steered input owns the output produced after its acknowledged send, so one turn's messages may name several inputs; only a proven acknowledgement moves attribution, and an ambiguous or failed send leaves the turn's opening input owning that output. Messages retained before this projection existed are turn-granular and name the input that opened their turn, so a thread rooted at an input that was steered into an older turn is empty rather than unanswered; that is a property of the retained record, not evidence that the request went unanswered. Message/native-turn IDs retain provider identity. For a Codex/Claude user message matched to exact retained native identity and prepared input bytes, `content` is the immutable accepted text, `submissionId` is its accepted input ID and attachments are its retained custody descriptors; generated authority, context and attachment-path scaffolding stays in raw execution evidence. This same projection applies to history and message events. Unmatched native and unbound source content remains literal; JSON inside content cannot claim another input. For owned ChatGPT input, `submissionId` remains the common run UUID used as its provider effect ID. History attachment descriptors are `{id,name,contentType}`. Rich content preserves the existing version1 `parts` union (markdown/writing/file/unsupported); a file's native path is evidence, not permission to read a host path. The compatibility examples include stable source and native message identities.

The optional owner-projected `author` is `{kind:"human"|"agent"|"service"|"unknown", session?:{id,title,provider}, inputId?, runId?, requestId?, communication?:"request"|"reply"|"result"|"overdue"|"post", replyKind?:"partial"|"final", effectScope?:"informational"|"work", originatingHuman?:{session?:{id,title,provider}, inputId, runId, captureId?}}`. It is display evidence, never caller authority. An agent or service message carries its whole retained chain, not only its immediate sender: `originatingHuman` is the human request it ultimately acts for, which differs from the sending `session` whenever work was delegated more than once, and `effectScope` says whether that chain authorized changes or only information. Both come from the same resolution the operation receipt's `provenance` uses. A surface must show all of it in readable form — the sending session, the human request it acts for and the kind of request — keeping long detail one step away rather than dropping it; only the raw identity header disappears from the message text. The nested session uses the canonical `concierge:<id>`, current display title and wire provider spelling; it names the actual source/responder, not the destination or the requester of a returned answer. Source input/run identity is separate from receiving `submissionId`. Missing author means unknown and never grants human-only actions. Native exact input/event/prepared-byte joins establish human/agent/service origin; historical routed-message joins establish an agent source. A legacy Slack claim alone cannot distinguish a real human from user-token posting, so stays unknown. Ambiguous joins stay unknown. Assistant messages name their own canonical session; exact model observations remain independent from that session's current settings.

Explicit returned replies resolve the retained event's source input/run and responder; partial/final is retained separately. A result carrying the answering agent's own words — `answered`, `undetermined`, or any outcome settled by a sibling's reply (`answered_by_request_id`) — resolves its output turn within the request's target session (not only the turn the request opened), local or peer, as that agent with `communication:"result"`; canceled, failed, unanswered and overdue notices the service wrote are service-authored even if they carry a responder field. Proven communication requests/replies display their exact retained prose and custody attachments, while immutable provider wrappers remain available in raw execution evidence. Ledger-only fallback and Inbox history use their direct accepted-input relation, with no browser-side receipt inference.

`createdAt` is an optional UTC timestamp with `timestampSource:"provider"|"received"|"submitted"`. Older Codex messages obtain provider timestamps from exact retained `item_completed` thread/turn/item records at the provider's `thread/read` path; conflicting or missing records remain unavailable. Concurrent reads coalesce, and each process keeps only an in-process metadata projection that reads a growing rollout from where it last stopped (complete lines only) and starts over when the file is replaced or shortened; re-reading the whole rollout on every page cost a running 161 MB conversation seconds per page (2026-10-30). No transcript discovery scan, persistent catalogue or turn-start timestamp guessing is introduced. Owner event/submission times remain labeled received/submitted. `timing` is independent turn-level elapsed/work evidence and must not be rendered as the message's exact timestamp.

## Provider capability hosting

Concierge retains native Codex App Server and Claude Code execution ownership, live registry, FIFO and recovery. Reuse useful native Thinkering adapter code behind that owner as needed; Thinkering's PersistentAgentController must not remain a second dispatcher.

The existing Thinkering-hosted ChatGPT browser adapter may remain in its process as a configured capability. The adapter retains its existing idempotent effect receipts and single browser ownership but never admits or queues a new session request itself. Exact unavailable/start/uncertain-send failure is returned without substitution. Unsupported Stop/fork/tool/consultation controls remain unavailable. Native account/conversation/message identities and policy are validated at this adapter; discovery alone cannot bind execution.

### Exact run verification and ChatGPT bodies

All routes below are POST on the configured Thinkering socket, prefixed `/session-capabilities/v1/provider/`. They are trusted owner-to-capability requests, never browser/model forwarding of provider fields. `RunRef` is `{operationId, sessionId, inputId, runId}`. Canonical sessionId, accepted inputId and run UUID are independent identities. `Binding` is `{accountScope, sessionId, anchor?}`, where nested sessionId is the **native ChatGPT conversation**. An anchor is `{sourceId, sourceVersion, messageId, branch, textHash}` and binds the exact retained evidence. The adapter validates the signed-in account, native conversation and anchor using its existing provider reads. An import scope alone does not pass that validation.

Before the first send for a run, the common owner receipt exposes this immutable admission object:

```text
admission = {
  provider: "chatgpt", purpose: "chat", inputId, runId,
  bindingGeneration, admittedAt, promptHash, model,
  attachments: [{id, name, contentType, sha256}],
  policy: "standard", nativeBinding: Binding|null
}
```

`admittedAt` is UTC ISO8601; model is string or null; bindingGeneration is a positive integer; promptHash and attachment sha256 are lowercase SHA256. `promptHash` covers exact UTF8 prompt bytes by the same no-normalization rule as textHash. Attachment hashes cover decoded bytes, not base64 spelling. The common owner computes the admission pins from retained, prepared input and trusted configuration; request body claims cannot set or override them. No `cwd`, filesystem path, authority/principal, permission, browser URL, credential, callback or tool definition is accepted in providerInput. The adapter supplies any required local cwd from trusted configuration. This preserves the useful native provider seam without reviving the old controller's queue.

| Route suffix | Request body | Response body |
| --- | --- | --- |
| `start` | `RunRef` plus `{providerInput:{id, prompt, purpose, model, attachments, policy, nativeBinding}}` | `{runId, state, acknowledgedAt, nativeBinding, result, error}`; 202 once the existing provider effect is durably recorded, 200 for existing-effect inspection |
| `observe` | `RunRef` plus `{after: string|null}` | `{runId, events, nextCursor, complete, result}`; observes the existing effect only |
| `stop` | `RunRef` | 409 `{error:{code:"CAPABILITY_UNAVAILABLE",message},capability:"stop",runId}` for current ChatGPT; never reports native cancellation from stopping local observation |
| `reconcile` | `RunRef` | Same provider receipt as start,200; inspect exact existing receipt/binding, never resubmit uncertain text |
| `history` | `{sessionId, bindingGeneration, binding, cursor, limit}` | `{messages: Message[], nextCursor}` |
| `detail` | `{sessionId, bindingGeneration, binding, detailKey}` | `{content}` for the exact native message/version key from history |
| `bind` | `{operationId, sessionId, bindingGeneration, reference:{accountScope, sessionId, anchor}}` | `{binding: Binding}` after independently verifying the exact human bind operation/admission plus native account/conversation/branch/event/hash; operationId names a bind control, never an execution run |
| `snapshot` | `{sessionId, bindingGeneration, binding}` | `{name, content, scope, branch, sourceVersion}`; sourceVersion hashes exact content |
| `artifact` | `{sessionId, bindingGeneration, binding, messageId, path}` | `{name, contentType, base64, sha256}`; validates exact native message/file reference before download |

In start, providerInput.id **equals the common run UUID**, preserving the native provider's stable UUID effect identity. Attachments are `{id, name, contentType, sha256, base64}`; bytes match the owner admission descriptors, with order preserved. Unsupported purpose/model/attachment/policy is explicit capability refusal, never provider substitution. The current ChatGPT adapter supports chat/work model selectors and image PNG/JPEG/WebP attachments; it does not support native Stop, steering, fork, session tools or enforced information-only consultation. Those limitations remain capability truth until the adapter proves otherwise. A source may still be consulted through a distinct child using a provider that enforces the required policy.

The capability adapter obtains `GET /sessions/v1/operations/:operationId` itself over the configured Concierge socket. It never accepts a client-supplied copy of the receipt as proof. For a new send it checks: the receipt has exactly RunRef's operation/session/input/run identities; state is running with non-null admission; admission's input/run/provider/purpose/model/policy/binding/attachment descriptors and exact prompt hash match; the current owner session's activeRunId and bindingGeneration still equal that admission, its provider is chatgpt, and it is neither archived nor suspended. A Stop/cancel/owner-loss disposition must prevent a new send. This is an extension of the existing execution owner; the capability cannot acquire work by finding a UUID in history. A missing receipt, changed generation, mismatched prompt/attachment/account/anchor or noncurrent admission yields409 before a browser send. An unavailable owner yields503 without creating an effect. Owner-authenticated execution context remains a host trust boundary, not a model-callable endpoint.

For an already-started effect, the same immutable identity and pins select its existing native receipt. `observe`, `reconcile`, and an identical repeated start can return retained evidence even after the owner run is terminal, stopped or no longer active; they do not require state running and cannot send again. An uncertain/dispatched effect remains uncertain unless the existing native receipt proves acknowledgement/result. Read-only bind/history/detail/snapshot/artifact likewise do not require an active run: they read the current `SessionView` through the configured owner socket and validate its `bindingGeneration` and retained `nativeBinding` or exact source anchor under trusted owner authority. A runtime thread ID alone cannot prove the account or anchor, and an old operation's admission cannot substitute for the current session binding. Null `nativeBinding` preserves absent/unproven/import-only status; read-only bind verification against retained source evidence may return a binding for the owner to adopt. Bind never updates the canonical row itself. The owner resolves public artifactId to the exact retained native message/path; the capability rejects a path absent from that message. It never treats `path` as an arbitrary host filesystem path.

The retained `SessionView.nativeBinding` field is the bounded native-owner amendment from input1789458885.631629. It adds no endpoint, catalogue or execution authority.

Provider receipt state is recorded/running/completed/failed/canceled/uncertain. `acknowledgedAt` requires the existing native exact user-message acknowledgement. `result` is null or the native `{sessionId, turnId, text, state, error, nativeBinding}` result with completed/failed/canceled/uncertain state; nested IDs refer to provider identities. It cannot settle an unrelated session request. Observe events are `{cursor,eventId,runId,inputId,kind,at,payload}`, with kind identity/message/result; payload retains native identity/message/result fields. Cursors/event IDs belong to this exact effect and replay observations only. A lost observer connection never starts a provider. No idle polling is introduced; active observation uses the existing provider's liveness behavior and stops at terminal or explicitly parked uncertainty.

No new broker, gateway process, credential, catalogue or accepting queue is introduced. Endpoint and payload compatibility are checked with shared JSON fixtures in both repositories. This document is the one integration contract; changes are coordinated through its Git revision before callers depend on them.

## Shared compatibility fixtures

The JSON files in [session-owner-v1/](session-owner-v1/) are synthetic consumer/producer examples, not captured user data or a second API definition. Each has `{version:1,cases:[{name,request:{method,path,body?},response:{status,body},...}]}`. Wrapper and field types are normative; example IDs, opaque addresses, timestamps, titles and counts are sample values. Fields such as `ownerReceipt`, `ownerSession`, `ownerContext`, `existingProviderReceipt`, `existingOwnerReceipt`, `verificationIntent`, `sessionAtAdoption` and `expect` supply test preconditions/assertions, never additional HTTP request fields or caller-supplied authority. Consumers execute their own adapter against these exchanges and reject mismatched pins. Successful fixture parsing alone is not runtime or live acceptance.

- [surface.json](session-owner-v1/surface.json): response wrappers, complete native metadata, pending receipt, child identities, cancel, deliberate human delivery, attachment custody, run/message events and historical evidence without old job aliases.
- [sources.json](session-owner-v1/sources.json): exact source bytes/hashes, source search/context/import/history/refresh and incomplete coverage.
- [chatgpt.json](session-owner-v1/chatgpt.json): start and owner verification, exact native bind/history/snapshot/artifact, observation, unsupported Stop, mismatched pins, terminal inspection and no uncertain replay.

Session views and history messages may include `timing`: `startedAt`, `endedAt`,
`workStartedAt` (provider input acknowledgement), `running`, and `workMs` (provider-reported duration).
Timestamps and duration are nullable when not retained; clients must not infer historical
work duration from message timestamps. Tool message `content` retains provider operation
bytes and can render inline without fetching the same item again.
## Ambient canvas observations

Thinkering creates a purpose-scoped ordinary session through `POST /sessions/v1/canvas-observations` with a stable action ID, board ID and title. The board ID is retained in session metadata. It has no first input and starts no provider. Only that session accepts `POST /sessions/v1/sessions/:id/canvas-observations`; the observation's board must match its session. Each record has a stable UUID, kind `spoken`, `agent`, or `action`, retained words, and bounded context: board, active thread, visible threads and active focus mode. `spoken` is Tejas's finalized local device transcription, `agent` is the silent Realtime agent's written reply, and `action` is the requested canvas action with the browser executor's reported result. These are respectively human device-speech, outside-agent, and browser-service authored messages. None is an ordinary typed human input or a provider turn. All provider admission doors, including addressed agent requests and feature requests, refuse this record before starting work; the turn queue enforces the same rule as a final guard. Ordinary record controls such as Rename, Archive, Pin, Read, Save and reactions remain available, while provider controls and messages remain refused. A request addressed here receives a refusal rather than disappearing. The session view and prepared list card label the canvas record and expose no send or steer capability. The owner rejects altered content or context for a reused ID and acknowledges after the event ledger has the message. Its history reader serves observations in ledger order, and the full detail retains author, board, focus, visible thread IDs and action outcome even when a list preview is short. Session recency and human touch advance from retained speech, not merely from creation.

The Mac localhost speech helper reads only microphone bytes sent by that Mac's browser and returns finalized text segments. A drain takes the browser's retained-segment cursor and never consumes segments on read; Thinkering advances the cursor after its existing device command outbox takes the text. Finish returns the complete final segment list so a delayed final result can be saved without replaying an earlier segment. No audio file or server copy is created for canvas ambient mode. The helper's existing signed app identity and microphone/speech permission ownership remain the same.

The Mac speech listener's `drain` command returns final Apple SpeechTranscriber segments accumulated since the previous drain. `finish` returns any final segments that were not drained, plus the full transcript for older dictation clients. Each drain also carries `partial`: words heard after the last final segment that are not final yet (empty when there are none), so a spoken command can act about a second before Apple finalizes it. They come from a second, fast SpeechTranscriber in its own analyzer on the same audio (`volatileResults` and `fastResults`; sharing one analyzer made both run at the slow pace about half the time), which Apple describes as less accurate; it never contributes to `segments`, `remainingSegments`, the finished text or whole-file transcription, so those stay exactly what the accurate transcriber produced. A client must not save `partial` as words; older clients ignore it. The browser may pass those words to the session owner and text agent; audio remains on the Mac. A listener without `drain` cannot serve ambient canvas mode.
## Withdrawing a stale turn question

An obsolete open `needs_you` can be withdrawn by its asking session or the Inbox router with `sessions attention withdraw <discovered-session-address> --need <exact open event ID> --reason <reason>`. The owner retains the caller's exact source run and action ID, checks that the event is still an open declared `needs_you` or an exact requester-decision return in that session, then atomically removes only that question and records an `attention_withdrawn` event with the reason. Retries return the first receipt; stale or unrelated events are refused. The declaration or return remains in history. The session view carries the last eight withdrawals so its thread can show the reasons through later turns; all older events remain in the ledger. If the withdrawn question was the latest turn outcome, that summary reports `withdrawn` too. This does not redeclare the finished turn.

State card: the session owner is the only writer of each session's open questions; the withdrawal action ID and need event ID survive retries. Acceptance means the action and removal committed together, while the changed Needs attention list is a later prepared read. An old reader still sees the original question history and an unfamiliar `withdrawn` outcome, but the open set controls attention. If the response is lost after commit, retry returns the receipt and refresh shows the question absent. A second withdrawal with a new action ID must be refused; the installed check uses the real pending question and reads the exact session afterward.
