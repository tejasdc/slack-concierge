# Capture ingress

The same independent service also holds authenticated human commands until the session owner
answers. Its separate protocol, identities and receipt stages are in
[human command intake](HUMAN-COMMAND-INTAKE.md).

Thinkering app bug reports use the additive `kind=bug_report` discriminator on
`/thinkering`, with the same credential and immutable capture receipt. The existing
capture worker publishes complete reports and screenshots together to the configured
Concierge DM, whose normal agent intake owns routing. Previously accepted channel
incidents retain their recorded destination and native operational admission.
Report/session metadata is evidence only, never routing authority. The
[Thinkering contract](../runbooks/THINKERING-CAPTURE.md#app-bug-reports-concierge-dm-routing)
owns exact fields, full attachment bytes, retry/parking and first-destination rules.

Concierge exposes authenticated HTTPS capture routes whose paths, source
adapters, limits, credentials, labels, and destinations are data in
`config/capture-routes.toml`. The public service has no Slack or provider
credential. It durably accepts text captures; the trusted Concierge process
owns both Slack and Journalmaxx filesystem delivery through a private loopback
queue API.

Thinkering's authenticated Send to Slack source uses the same queue and trusted
worker. Its exact JSON, snapshot identity, duplicate/conflict, receipt, and host
credential contract lives in [Thinkering capture](../runbooks/THINKERING-CAPTURE.md).
The route has a separate bearer and fixed DM destination. Long selections use
one file share with unchanged UTF-8 content; ambiguous delivery or a dead sending
owner parks only this route instead of replaying the send.

## Pebble Index 01 setup

No additional Slack app or OAuth scope is required. Pebble uses a route-specific
bearer token, while Concierge reuses the `user_token` already configured for
trusted user-authored Slack posts.

Use these values in Pebble → Index → Settings → Advanced → Webhook:

| Setting | Value |
| --- | --- |
| Webhook URL | `https://capture.tejas.nyc/pebble` |
| Header name | `Authorization` |
| Header value | `Bearer <contents of /etc/concierge/pebble-index.token>` |
| Send | `Transcription only` |
| Trigger | `Both` |

Pebble supplies `X-Index-Trigger`; some app builds also supply
`X-Index-Webhook-Version`. A trigger-only request uses that configured
trigger's version (currently `1`). With version `1`, single-click-hold preserves the transcript in the
Journalmaxx inbox without Slack or an agent turn, double-click-hold takes the
existing Slack/agent path, and the settings `test-event` remains Slack-visible.
Headerless requests retain the historical Slack behavior. A version without a
trigger, unsupported versions, and unknown triggers return `422` without persistence.

Do not paste either bearer token into Slack or commit it. Read the Pebble token
directly on AX41 when configuring the phone:

```bash
sudo cat /etc/concierge/pebble-index.token
```

For minimum latency, use Pebble's cloud transcription and send only its
transcript. Server-side `whisper.cpp` remains the fallback for Slack audio clips
and the historical Watch/iPhone `/audio` route; it is not in the Pebble path.

### Late arrivals happen on the phone

Pebble's app sends a note once, right after it has saved its own transcript, with
no queue or retry (its `IndexWebhookApi`). A note normally reaches ingress 25–90
seconds after the ring's `recordedAt`. When the phone holds it longer (the app
suspended in the background, or the ring not yet synced), it arrives late, often
in a burst with its neighbours, and every attempt is accepted on the first try.
Ingress logs the gap as `received_after_recorded_ms` on `pebble_capture_shape`.
Cloudflare's worker invocation count shows whether an earlier attempt reached the
edge at all. Once the gap passes two minutes (`pebble-arrival.ts`), the Inbox
message's door reads "Pebble · recorded <time>, reached the server N min later".
The Inbox agent's input carries an "Arrived late" line, so a burst of old notes
reads as the phone catching up, not as the Inbox holding them (2026-10-07: notes
were 21–23 minutes late and he read that as being ignored).

`recordedAt` is the ring's button-press time only when the ring's transfer carries
it; otherwise Pebble's app sends the moment the phone took the recording off the
ring (`buttonPressed ?: task.created` in its `RecordingProcessingQueue`). A note
held on the ring then arrives seconds after its `recordedAt`, and the two-minute
check cannot see it (2027-01-01: seven notes held since before the Dec 31 party
arrived within 42 seconds, each 1–5 seconds after its timestamp). Ingress therefore
checks a physical bound: a webhook cannot arrive before the words were said, so a
gap shorter than the transcript takes at four words a second means the time is not
when he spoke. Such a note is stored with `metadata.spokenTime: "unknown"`, its
door reads "Pebble · held on the ring, spoken some time before <arrival>", the
Inbox agent is told to check it is still current before acting, and ingress logs
`pebble_capture_late` (warn) for it and for any note over two minutes late.
`pebble_capture_shape` also lists the `X-Index-*` headers sent and, when request
signing is on, `received_after_sent_ms` from the app's own send time.

Public health:

```bash
curl https://capture.tejas.nyc/health
```

## Request diagnostics

The shared capture handler emits `capture_request_received` before authentication,
body parsing or acceptance, then `capture_request_completed` when it constructs
the HTTP response. This covers all configured capture adapters and unmatched
capture paths. Health and the separate GitHub deployment webhook retain their
existing handling. Existing canonical acceptance and delivery logs remain the
event-level history; request diagnostics join individual HTTP attempts to it.

Command status reads (`GET /commands/:actionId`) log `human_command_status_served`
with the action ID, the returned status and `served_ms`. The intake also logs
`capture_ingress_event_loop_lag` whenever its one event loop is held 200 ms or more,
usually by a synchronous SQLite write waiting on the root filesystem journal. A
status read that was slow for its caller but shows a small `served_ms` waited behind
the lag record just before it.

Both capture events include:

| Field | Meaning |
| --- | --- |
| `request_id` | A fresh Concierge-generated UUID, returned as `X-Request-Id`. Incoming IDs cannot replace it. |
| `caller_request_id` | The optional validated `X-Thinkering-Request-Id`, or null. This is untrusted diagnostic correlation only. |
| `route_id` | The configured route ID, or `unmatched`; never a raw path or query. |
| `method` | A standard HTTP method, or `OTHER`. |

The completion additionally records `http_status`, `outcome` (`accepted`,
`rejected`, or `unavailable`), the last processing `stage` (`validation`,
`parsing`, or `accepting`), monotonic `duration_ms`, and an allowlisted
`failure_code` or null. Rejection codes distinguish invalid request, unauthorized,
not found, wrong method, identity conflict, body too large, unsupported media,
invalid capture, and unavailable acceptance. Arbitrary exception messages,
request headers, bodies, filenames, and filesystem receipt paths are excluded.

Accepted completion records also include canonical `event_id`, `duplicate`,
capture `status`, `destination_kind`, and `terminal_receipt`. The terminal
receipt is a Slack timestamp for Slack destinations, otherwise null; journal
and directory effects remain traceable through their canonical event ID without
copying paths into these records. An identical request can have many diagnostic
attempt IDs but only one canonical capture and its existing delivery receipt.

The optional caller header accepts exactly one 36-character UUID in hexadecimal
`8-4-4-4-12` form, case-insensitively. Preserve its case. Ignore invalid, repeated
(comma-joined), or missing values without logging their raw bytes or changing
the capture response. It never participates in auth, capture hashing, duplicate
detection, destination choice or durable state.

These are observational logs in the existing journal, not another ledger.
Work is constant per incoming request: one receive event and one completion
event, with no idle polling, new queue or database. Existing journal retention
owns log growth. Diagnostic-writer failures cannot refuse an otherwise valid
capture. The public edge already forwards the optional header and downstream
response header; its own pre-forward path/method rejections do not reach this
handler and therefore do not have Concierge request records.

`received` proves arrival at this handler. `completed` proves a response was
constructed, not that the caller received it. `accepted` is published only after
the existing acceptance owner returns; only a delivered canonical receipt proves
the final Slack effect. A received-only request is unfinished or interrupted,
not evidence of rejection. Missing logs alone cannot prove that a browser never
attempted a request or that it did not reach an earlier network hop.

## Request and delivery path

```text
Pebble phone app
  → capture.tejas.nyc Cloudflare Worker (exact /pebble, /thinkering and /health allowlist)
  → Caddy HTTPS origin
  → agent-inbox.service public listener on 127.0.0.1:8080
  → exact configured route + constant-time bearer check + body limit
  → source adapter validation
  → trigger-to-destination resolution from capture-routes.toml
  → durable capture_events row with exact provenance, destination, and effect bytes
  → HTTP 202

Concierge bot
  → authenticated queue listener on 127.0.0.1:8081
  → owner-bound claim-next
  → Slack chat.postMessage with existing user_token, or
  → durable Journalmaxx inbox file from the persisted bytes
  → owner-bound delivered/retry/park acknowledgement

Slack delivery
  → capture event's persisted Slack destination
  → ordinary user-message Socket Mode routing
  → optional provider turn
```

The public listener and private queue listener are separate Bun servers. Caddy
reaches only port 8080. Both queue clients must present the root-generated
`capture_queue` systemd credential; the queue server rejects non-loopback bind
configuration. `concierge-capture` is the only routine SQLite owner, avoiding
cross-UID database/WAL ownership races.

Capture ingress also owns one fixed control-plane endpoint at
`POST /github/slack-concierge-deploy` on the direct `sslip.io` origin. It
validates GitHub's raw-body HMAC with the existing `capture_queue` credential,
accepts only the Slack Concierge repository's `main` push, and forwards a small
normalized receipt to the bot's authenticated loopback deployment listener.
This endpoint does not persist capture data, invoke Slack, fetch Git, or share
the configurable capture-adapter namespace. The trusted bot performs Git and
deployment-state validation. See the [deployment runbook](../runbooks/DEPLOYMENT.md).

The server renders the selected Slack text or deterministic Journalmaxx
Markdown before persistence, and acknowledges a new Pebble event only after
that exact effect and its destination are committed to SQLite.
Retries produce the same event ID from the route, recording timestamp, client,
and transcript; source headers deliberately do not change identity. Slack
delivery uses a deterministic `client_msg_id`. Insert-or-ignore returns the
canonical row, so the first accepted provenance, destination, response fields,
and log fields win if a retry changes headers or arrives after configuration
changes. Ingress validates the trigger metadata first, then returns an
existing canonical event before applying the current trigger map or
destination-specific limits. A genuinely new event must still pass version,
trigger, and destination validation before persistence. Canonical configuration
maps single-click-hold to the opaque
`journalmaxx-inbox` sink and double-click-hold/test-event/headerless requests to
the Concierge DM. Future destination changes use the normal Git/deployment
owner and never rewrite an accepted event's persisted destination.
The Slack-visible message contains the transcript followed only by
`— via pebble`; capture labels and recording timestamps remain internal
metadata rather than adding a header above the user's words.

Concierge generates one stable claim ID before asking for work. A claim records
that ID plus Concierge's PID, boot ID, and process start ticks. Repeating the
same claim after a lost HTTP response returns the same event without increasing
its attempt count. Delivered, retry, and park acknowledgements are conditional
on the exact claim and owner and return their already-committed result when a
response was lost. A later worker recovers `sending` work only after proving the
prior process identity dead. An unrecoverable live-owner failure terminates the
bot so recovery never steals work from a still-running owner.

For `journalmaxx-inbox`, the trusted worker maps the opaque sink to
`/root/workspace/vault/inbox` and writes
`pebble-<event-id>.md`. The Markdown has deterministic YAML provenance followed
by the normalized transcript. The worker requires a real non-symlink directory,
writes the event-owned temporary file without following links, syncs it,
installs the final name without overwrite, syncs the directory, removes the
temporary file, and syncs the directory again before acknowledging success. A
recovery retry accepts only a byte-identical regular final file after syncing
the file and directory; a conflict or unsafe filesystem object parks. Only the
trusted worker knows the absolute sink path, so public ingress cannot select a
root filesystem destination.

Transient Slack or filesystem failures retry with bounded exponential backoff.
Permanent Slack contract/auth, unknown-sink, byte-conflict, and unsafe-path
failures park the event for inspection. Slack calls time out after ten seconds,
and a rendered Slack transcript above Slack's 40,000-character ceiling is
rejected before persistence.

Deploy first claims `capture_delivery_gate`, then Concierge's turn gate. New
webhooks continue to persist while delivery is held. Ingress starts and passes
its local probe before Concierge restarts. Concierge validates the private queue
credential and its existing Slack user token, connects Socket Mode, and starts
the capture worker before emitting the current-invocation
`concierge_bot_online` readiness marker. Only then may deploy release both exact
gate tokens. A failed restart or readiness probe leaves capture delivery held.
When Concierge stops, its capture worker cancels an unanswered claim call or claim retry
wait instead of making the release wait for that network timeout. An in-flight
delivery acknowledgment keeps its existing completion path. The deployment
gate has already excluded new claims and waited for active claims. For an
unexpected stop outside that gate, ingress keeps a claimed event under its exact
process and claim identities; after that process dies, the next claimant recovers
the event. Destination delivery uses the retained capture identity, so an
interrupted queue acknowledgment cannot authorize a different capture or replay
an ambiguous Slack effect.

Tokens and transcript bodies are never included in service logs.

## Pebble contract

The `pebble-index` adapter accepts Pebble's HTTPS `multipart/form-data` request:

- `transcription`: required non-empty text
- `recordedAt`: required Unix timestamp in milliseconds
- `client`: optional text, defaulting to `ring`
- `audio`: rejected on the transcript-only route

Each accepted Pebble request logs `pebble_capture_shape`: field names and sizes, transcript
word count, audio byte count when present, and how long after `recordedAt` it arrived, never
the words. Pebble's version-1 webhook carries no recording length in `Transcription only`
mode, so a transcript cut short by the ring or its app cannot be told from a short request;
only `Both` mode (audio plus transcript) would make that knowable (2026-09-22).

It accepts the trigger header and optional version header declared by the
source-pinned official Pebble mobile fixture:

- `X-Index-Trigger: single-click-hold | double-click-hold | test-event`
- optional `X-Index-Webhook-Version: 1`

The production iOS build observed on 2026-09-07 sent the trigger without the
version header. In that form, ingress assigns the version configured for the
matching trigger before persistence. A version without a trigger is invalid.
Trigger mappings are route data; duplicate trigger entries and unsafe trigger,
version, or sink values make configuration loading fail.

The route has a 256 KiB maximum body. Missing or incorrect auth returns `401`,
malformed fields return `4xx`, and persistence failure returns `503` so Pebble
can retry.

## Configuring another flow

Add another `[[routes]]` entry to `config/capture-routes.toml`. A route owns its
stable ID, URL path, source adapter, body ceiling, auth credential, label, and
destination. Existing adapter/destination combinations require configuration
only; a genuinely new request shape implements the capture adapter contract.

The historical `/audio` route remains an authenticated `raw-body` → directory
flow. It streams into a same-directory temporary file and atomically links it
into `/var/agent-inbox`, preserving the Watch/iPhone Shortcut contract, `201`
response, compatible content types, 64 MiB limit, idempotent hash-derived name,
and graceful completion of active uploads during restart.

## Readable edge hostname

`cloudflare/capture-worker/` owns the `capture.tejas.nyc` Worker custom domain.
The Worker proxies only exact `POST /pebble`, `POST /thinkering` and `GET /health` requests to the
existing `sslip.io` Caddy origin. It rejects unknown paths, trailing paths,
queries, and wrong methods before contacting the origin. It does not log,
persist, authenticate, retry, or transform request bodies; ingress remains the
security and validation authority.

Deploy the edge from the repository root using the sanctioned shared Cloudflare
credential:

```bash
wrangler deploy --config cloudflare/capture-worker/wrangler.toml
```

## Operations

```bash
systemctl status agent-inbox.service concierge-bot.service
journalctl -u agent-inbox.service -u concierge-bot.service --since "30 min ago"
sqlite3 /var/lib/concierge-capture/state.db \
  "select event_id, route_id, source_trigger, source_webhook_version, delivery_kind, status, slack_message_ts, journal_file_path, delivery_error from capture_events order by created_at desc limit 20;"
```

`agent-inbox.service` runs as `concierge-capture`, hides `/root`, makes the
filesystem read-only, drops capabilities, bounds memory/tasks, and writes only
its private state and legacy audio directories. It receives route secrets, the
queue secret, and route config—but no Slack/provider credential. It also receives thnkr.ing's network-entrance token (the owner's service token, copied at start) so Pebble notes can be corrected before delivery; rotate by restarting the unit. The Concierge
service receives the queue secret through its own systemd credential directory.
Capture ingress validates systemd's delivered credential shape exactly: the
private directory must be `0500` or ACL-presented `0550`, and credential files
must be `0400` or ACL-presented `0440`. systemd v255 adds the group bits when it
grants a non-root service access inside the root-owned, unit-private directory;
writes, execute bits, symlinks, and all other-user access remain rejected.

Capture changes roll out through the normal `origin/main` push-driven deployment
owner. It creates both route secrets and the internal queue secret without
overwriting existing values, installs the root-owned capture runtime/config,
replaces the historical service safely, and requires both ingress and Concierge
readiness before releasing delivery. `bot/scripts/deploy.sh` remains the
operator-only forced rollout/recovery entrypoint.

## Change discipline

### Thinkering journal handoff

The single-click-hold route now selects the opaque `thinkering-inbox` journal sink.
Only the trusted delivery worker maps it to
`/var/lib/thinkering/production/capture-inbox`; public ingress never receives that
absolute path or an application credential. The existing journal transport writes
the same immutable `pebble-<event-id>.md` file with YAML provenance and syncs the
file and directory before acknowledging delivery. Thinkering imports the complete
bytes as an immutable Source and retains the delivery file for recovery.

Accepted destinations remain first-write-wins. An older accepted event with
`journalmaxx-inbox` still reaches its original vault sink after this configuration
change; replaying its request cannot redirect it. No queue schema, webhook version,
Slack route, session store, or provider daemon changes are needed. Sandbox startup
maps both sink names into its already isolated journal directory.

Deploy this routing change only after the Thinkering receiver and private directory
are ready. Rollback changes the destination for future events; it does not rewrite
accepted rows or move delivered files. The Thinkering receiver and backup runbook
are in that project's `docs/runbooks/source-imports.md` and deployment runbook.
Focused acceptance: `bun test tests/capture-delivery-worker.test.ts
tests/capture-ingress.test.ts` from `bot/`, including two real journal roots and a
lost-ack recovery with zero Slack sends. A local fixture does not prove live
Pebble delivery or production deployment.

Capture changes must preserve `/audio` compatibility, route-security coverage,
durable-before-`202` acceptance, idempotent claim/ack behavior, the absence of a
Slack credential and absolute Journalmaxx path from ingress, and this document
in the same commit. Paths, limits, route credentials, labels, trigger mappings,
and destinations belong in TOML rather than flow-specific server branches.
