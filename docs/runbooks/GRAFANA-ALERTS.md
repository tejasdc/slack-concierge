# Grafana operational alerts

Authenticated allowlisted alerts are retained in the existing Grafana ledger. Health
work goes to the standing repair agent, never to a health thread in Tejas’s Inbox
[decision: repair-agent-before-tejas]. No email or Slack message is sent for a new native
alert. The old Slack design is historical reference only.

## One investigation owner

- Ordinary firing episodes create one `grafana_alert` repair notice. The existing
  repair-notice delivery batches it into the standing Repair agent session; Grafana
  never creates its own second native investigation session.
- Recovery before admission marks the retained notice resolved and excludes it from
  pending delivery. Recovery after admission adds one idempotent recovery fact to the
  same standing repair session. A repeated resolution creates no further input.
- `ConciergeDegraded` and `AX41ResourcePressure` remain exclusively with remote-box’s
  external work-flow supervisor. Their Grafana receipt is retained, but firing/recovery
  do not write a human notice or a competing repair notice. The external occurrence
  owns investigation, terminal handoff and the existing unsolved escalation path.
- `AX41AgentWorkOverloaded` enters the standing Repair agent's ordinary alert queue. Its
  aged browser count identifies candidates, not confirmed orphans; the investigator
  matches each process to its agent run before stopping it. This separate alert has a
  two-minute hold so queued work is noticed before the fifteen-minute reserve warning.
- `AX41AppProcessorConfined` enters that same queue when the app and Concierge are held
  to fewer processor threads while work waits for CPU. The investigator reports the
  setting and its owner; changing processor allocation needs Tejas's approval.
- `ThinkeringMacHistoryWatcherUnhealthy` enters that same Repair agent queue when
  the continuous ItemOS history watcher on the awake Mac has stopped or its successful
  scans cannot be confirmed.
- `ThinkeringMacWebContentFootprintHigh` and
  `ThinkeringMacWebContentFootprintUnavailable` enter that same Repair agent queue.
  The first reports high measured Mac WebContent physical footprint; the second reports
  missing or stale footprint observations. Neither opens a human thread or starts a
  second investigator.
- `ThinkeringJournalTypingSlow` and `ThinkeringJournalTypingEvidenceUnavailable`
  enter that same Repair agent queue. The first reports severe measured Journal key
  delay; the second reports missing or stale exported typing measurements. Both
  retain their Grafana episode and recovery receipts without opening a human thread.
- `ThinkeringWorkspaceSyncStuck` enters that same Repair agent queue when a thnkr.ing
  page has reported for over two minutes that its sync stopped and its changes are
  held on that device.
- `AX41DiskRapidLoss` enters that same Repair agent queue as its own Grafana episode
  when the root disk loses free space rapidly. It can alert while the continuing
  `AX41DiskFillingEarly` warning is already firing; both use the same standing
  investigator and neither opens a human health thread.
- `AX41LogLinesWaitSustained`, `AX41JournalWritesSlow`, `AX41AppLoggerBlocked` and
  `ThinkeringLogUploadSlow` enter that same queue. Each names the one way logging got in
  the apps' way, so the investigator starts from the tripped signal. They replaced the
  single `AX41LoggingSlowsRequests` on 2026-11-05, which fired and cleared about every
  half hour on isolated one-minute app stalls; that name stays accepted only so its last
  recovery is received. Thresholds and their history replay: remote-box
  `docs/observability.md#logging-cost`.
- `TailscalePeerKeyExpiring`, `ConciergePeerUnreachable` and
  `TailscalePeerEvidenceUnavailable` enter that same queue. The first warns 7 days before a
  Concierge peer's Tailscale key expires (or once it has); the second fires after an hour in
  which the peer's Concierge did not answer while Tailscale shows the machine awake or
  expired, never for a sleeping Mac [decision: sleeping-peer-is-not-a-notice]. Logging in to
  Tailscale on the Mac is a step only Tejas can take, so the Repair agent asks him for it in
  his Inbox. Signals and thresholds: remote-box `docs/observability.md#tailscale-peers`.
- Reserved `TestAlert` and `ConciergeWebhookAcceptance` are receipt-only: no human
  thread, repair notice, or investigator starts.

The external supervisor reads retained host pressure through `grafana_condition_state`
and merges its episode/revision into the existing degradation occurrence. Disk, inode
and host CPU pressure are covered even without owner/speech pressure. Unknown ledger
or local evidence cannot resolve an occurrence; resolved host pressure removes that
signal only. Late signals reach its terminal standing-repair handoff. Install the matching
remote-box supervisor before activating this receiver.

## Receipt and delivery contract

The contact `personal-observability-concierge` posts native Grafana JSON to
`https://95-217-119-40.sslip.io/alerts/grafana`, with resolved messages enabled. The bearer
comes from `/etc/concierge/grafana-alerts.token`; never expose it in argv, URLs or logs.
`bun bot/scripts/grafana-credential.ts` verifies the existing derived credential.
Ingress allows at most 64 alerts and 256 KiB. `GRAFANA_CONDITIONS` is the condition
allowlist and must agree with remote-box’s rules; unknown-only batches return 422.
The recurring-job conditions cover server native failures and inventory loss,
Mac native failures and missed starts while an awake report is fresh, and a
Mac report absent for a day. The repair agent checks the owner receipt before
calling a native exit a successful product effect; an absent Mac report alone
does not prove the laptop slept.

Fingerprint plus start timestamp defines an episode. Duplicate delivery and stale firing
after recovery are fenced by the retained ledger. Repair publication is idempotent by
that same episode and status. `repair_notices.resolved_at_ms` is the cancellation/recovery
fact, not fabricated delivery; the Grafana ledger retains the condition history. New
native `root_ts` values are opaque receipt keys, not Slack timestamps or human messages.
A 202 proves retention only, not agent admission, execution, recovery or hosted delivery.

## Lost recoveries are reconciled from Grafana

Grafana retries a refused notification only briefly and never resends a recovery, so a
recovery this receiver refused (for example the 503s while the owner restarted repeatedly
on 2026-11-05) would otherwise leave its episode firing here forever. Remote-box's
Grafana recovery reconciler, which holds the Grafana credential and runs every 15 minutes
outside Concierge, closes that gap through two owner-socket routes (local socket and
agents' entrance, never the public door):

- `GET /grafana/v1/firing` lists every retained episode still firing (fingerprint,
  condition, start, revision).
- `POST /grafana/v1/recoveries` takes `{fingerprint, condition, startsAt, endsAt,
  ruleUid, stateFingerprint}`. It refuses an unknown episode (404), a different condition
  or a start that no longer matches the retained episode (409), malformed evidence or an
  end before the start or in the future (422), and answers `already_resolved` without change when the recovery already landed.
  Otherwise it applies the recovery exactly as a delivered resolved notification would:
  same fingerprint and start, the next revision, Grafana's recorded end time, and the same
  idempotent repair-notice recovery. It logs `grafana_alert_recovery_reconciled` with the
  Grafana rule and state-history instance that supplied the time. A Slack-era receipt has
  no current destination, so its recovery is recorded as the final delivered revision
  without any publication.
- `POST /grafana/v1/firings` takes `{fingerprint, condition, startsAt, ruleUid}` for an
  episode Grafana's Alertmanager currently holds firing. Grafana's Alertmanager
  deduplicates by which fingerprints are firing, not by when they started, so when a
  recovery is lost and the same alert fires again it sends nothing new until its repeat
  interval (one day on these rules). On 2026-11-05 `AX41DiskFillingEarly` recovered at
  18:22:30Z, that notice was refused, and its 18:53:30Z episode was never sent. The route
  applies the episode exactly as a delivered firing would, including the repair notice.
  It refuses an unconfigured condition or bad evidence (422), and a different condition,
  an episode not newer than the retained one, or a resolved episode with the same start
  (409). It also refuses (409 `previous_episode_open`) while the older episode is still
  open, so its repair notice is resolved through the recovery route rather than silently
  replaced. It answers `already_firing` for the current episode, logs
  `grafana_alert_firing_reconciled`, and also admits a fingerprint Concierge never received.

The reconciler submits recoveries only for episodes Grafana's own Alertmanager no longer holds, and only
with the first exit from Alerting that Grafana's state history recorded for the one
instance that began alerting at the episode's start. Ambiguous or missing history leaves
the episode untouched and logged. A settled alert does not prove the underlying problem
was fixed; the repair agent still verifies recovery. Remote-box owns the script and timer
([observability](https://github.com/tejasdc/remote-box/blob/main/docs/observability.md)).

## Safe acceptance and diagnosis

Read the configured contact and rule-group using the existing remote-box provisioning
commands. Send the reserved acceptance condition through the authenticated entrance,
then recover that exact episode. Verify its native destination, delivered revisions and
zero repair/human side effects. This proves receipt transport only. Grafana’s own contact
notification history establishes the hosted leg separately.

A real ordinary condition must have its `repair_notices.delivered_input_id` linked to an
actual accepted input in the standing repair session. Verify that session’s execution
and the real condition’s recovery. A safe explicitly marked informational request to
that discovered session can verify addressed delivery without falsifying a health event.
Do not manufacture an outage or modify production observations to provoke repair.

Isolated coverage is in `grafana-repair-first.test.ts` and
`grafana-native-ownership.test.ts`: pending versus admitted recovery, repeated episodes,
no human thread, no competing native investigator, and all allowlisted conditions.
A refused delivery logs its `reason` on `grafana_webhook_completed` (public door) and
`grafana_receiver_refused` (owner). Grafana does not resend a recovery whose delivery failed, so a
503 during a firing episode can leave that episode retained as firing; compare Grafana's own
state history before trusting a retained firing row (2026-11-05: the Journal episode of
18:24:30Z recovered at 18:31:30Z while 385 of 457 deliveries between 15:00 and 21:00 UTC were refused).
Inspect `grafana_webhook_completed`, `grafana_receiver_refused`, `grafana_alert_delivered`,
`grafana_alert_investigation`, `repair_notices_delivered`, and retained owner/external
incident evidence. Event labels alone never prove repair succeeded.

Remote-box owns [rule definitions, collection and alert operations](https://github.com/tejasdc/remote-box/blob/main/docs/observability.md).
