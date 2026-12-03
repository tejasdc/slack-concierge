# Human command intake

The browser writes a command with its stable action ID and per-client/session sequence in one
IndexedDB transaction before its first network attempt. Thinkering's signed-in route names the
human's sign-in door and sends the unchanged method, owner path and body to
the independent capture ingress using its existing server-held Thinkering capture credential.
Ingress commits the command in its separate WAL database with `synchronous=FULL` before returning
`custody:server`. That receipt says only that the server holds the bytes. The public route never
returns an invented operation receipt.

The Concierge command worker reads the private capture queue with its existing queue credential.
It asks Thinkering's existing root-private capability socket to prepare the command using the
same metadata/validation function as the signed-in route. Ingress retains the resulting exact
prepared body before any owner attempt. The worker then asks the capability socket to forward
those bytes to the canonical session owner. If Thinkering or Concierge is down, the command stays
pending; if an owner answer is lost, the worker retries with the same action ID and prepared body.
The owner alone accepts, refuses, deduplicates and orders the effect. Terminal owner status and
response return to ingress, where the browser can poll by action ID after a reload. Semantic
validation happens after custody, so an invalid command occupies its terminal stream position
instead of leaving a missing predecessor. Browser cards
distinguish device custody, server custody, and owner acceptance.

## Terminal command observation

The command itself owns ordered execution in the capture database. A terminal transition
(`delivered`, `refused`, or `canceled`) adds one action-keyed outbox entry in the same transaction.
This includes preparation refusals, pre-custody refusals, and cancellation before owner delivery.
The Concierge command worker publishes each pending entry to the existing session-owner event
stream, then acknowledges the outbox only after the owner ledger reports durable. A crash between
the two commits replays the same event ID; the owner refuses a conflicting duplicate. The normal
worker path wakes publication immediately after settlement. Startup and one-minute background
reconciliation recover an interrupted publication or a terminal transition made directly at
ingress. Neither the browser nor the owner event stream replays the command effect.
Each confirmation is timed on the way out: `human_command_owner_settled` (delivery),
`human_command_event_published` (record plus durability, then outbox acknowledgement) and
`human_command_event_served` (each stream page that carried it), joined by action ID to the
page's own `session.command-confirmation` phases.

The durable event is `kind:"human_command"`, with `operationId` equal to the action ID and
`payload.command` equal to the authenticated terminal command status read, including
`commandIdentity`, `decisionStage`, `ownerStatus`, and `ownerResponse`. It carries no original
command body. The event's `sessionId` is the addressed local session, the containing Inbox
session for a topic, or the Inbox session as a stream anchor for creation and global commands;
the immutable `commandIdentity.sessionId` remains the browser's exact ordering scope.
Consumers match their saved action ID and immutable identity before accepting an event. They
read `/commands/:actionId` after a missed stream or a reconnect to resolve any remaining action;
silence is never a refusal or success. Older consumers can continue using the status read.

The authenticated `GET /commands/:actionId` status read also returns `commandIdentity`:
`{version:1,actionId,clientId,sessionId,sequence,door,method,path,bodySha256}`. These are
the original ingress row's immutable fields, not a new sequence or the owner's operation
identity. `bodySha256` is lowercase hexadecimal SHA-256 of the UTF-8 bytes of the exact
stored `body_json` string, which ingress made with `JSON.stringify(command.body)`. A
browser comparing a saved human command computes the same digest from `JSON.stringify`
of its exact original submitted body. `path` is the full owner route, so a saved
browser command's relative path is compared as `'/sessions/v1' + saved.path`.
Pre-custody refusal rows instead describe the compact refusal envelope, and
agent-sourced inputs include the verified agent source that the gateway added;
neither kind is an equality proof for an original human card. The added identity
object has no command content; the pre-existing `ownerResponse` may contain a
receipt with text. This read cannot create or release a stream slot. A missing
action returns 404; a different digest or envelope keeps the saved card for
review. Older readers can ignore the added object.

The worker uses named attempt and age limits for each delivery window and for reaching the custody
queue. A malformed route or invalid prepared body settles as a preparation refusal before any owner
exchange. A lost owner answer, timeout or owner 5xx does not establish whether the effect happened:
after the first bounded window the worker files one repair notice, then starts another window and
keeps the same command, ordered position and prepared bytes. A later answer from the owner settles
the original action; its idempotency key makes an ambiguous retry safe. Other streams keep moving.
The browser keeps checking a pending command without making the person press Retry. An older
`unconfirmed` command can still be resumed explicitly with the same identity.
The authenticated custody receipt and status read include a live `hold` when an earlier
sequence is preventing this command from advancing. Its reason is `missing_predecessor`,
`predecessor_exhausted`, or `predecessor_active`, with the stream's head sequence and
optional action ID. A late original held after an audited gap uses `held_after_gap`.
These fields are additive for older clients; they name the ordering obstacle without
claiming the command reached the session owner. The first custody of a held command
records its action ID and bounded reason, and each identity conflict records its
specific refusal reason. Workspace replication health is a separate signal.

The capture store also reports ordered streams with a retained human message waiting at least one
minute behind an absent or exhausted predecessor. The command worker checks this every thirty
seconds without delaying delivery and files one durable notice to the standing repair agent per
stream head. The notice names the client, session, sequence, blocker and waiting count, without
message text. Its repair path checks exact custody and uses the existing resume or audited
missing-slot operation; it never creates a replacement message. Ingress logs each newly retained
human message and each explicit recovery decision by action identity, so the custody and recovery
steps can be correlated after an incident. The agent owner already monitors claimable turns and
returned answers; this check covers the earlier independent ingress boundary they cannot see.
If the browser receives a confirmed HTTP 404 or 413 before ingress custody, its authenticated gateway
records a small terminal refusal under that same action and stream sequence. The full original
body stays on the device for correction; no owner delivery is claimed. An existing ingress row
always wins if a late compact refusal races with an earlier accepted action.

A terminal preparation refusal names that stage and is not presented as an owner refusal. A
creation still pending in ingress can be withdrawn by exact action ID; this cancels transport
custody only and creates no owner receipt. Once claimed for delivery, withdrawal refuses and the
caller must use the canonical owner control after the creation is accepted.

The queue accepts only POST owner commands from the authenticated Thinkering gateway, with a fixed
owner-route allowlist; it accepts no arbitrary URL or provider command. Duplicate action IDs with
different bytes, or duplicate stream sequence slots, are refused. Predecessor commands in one
client/session stream must settle before the next is delivered; a terminal refusal releases that
stream. Sequence slots start at one; a missing earlier network arrival holds later ordinary
commands. The browser retains that earlier command and retries it while the page is open and after
reload; the queue must not invent a terminal slot without its bytes or a confirmed refusal.
Identity refusals retain a separate, content-free conflict record in the capture database. It
names the attempted action, client, session, sequence, occupying action, whether the action
changed or the sequence was occupied, and only the names of fields that changed. Repeated
attempts increment one counter. The 409 response and ingress warning carry those same safe
fields; neither claims server custody for the attempted command. Investigate with a bounded
read of `human_command_conflicts` by attempted action ID from the diagnostic SQLite snapshot
([runbook](../runbooks/DIAGNOSTIC-SQLITE-SNAPSHOT.md)), then compare the occupying row in
`human_commands` in that same snapshot. A conflict alone never authorizes renumbering or replaying a device command:
compare its original device bytes and ordered stream before any recovery.
An older phone page can retain an already delivered action at a sequence later marked
missing during a historical repair. Ingress may return the existing delivered receipt
only when the action ID, client, stream, door, method, path and body all match the
delivered command and the retried sequence is an audited missing slot. It writes no
second command, does not fill the missing slot, and logs the accepted and retried
sequence. A changed body, target, client or an ordinary occupied sequence still gets
409. This lets the installed page remove the duplicate local retry by its original
action ID while the owner effect and the stream repair remain unchanged.

If an older browser build already discarded a command before server custody, a private,
authenticated recovery operation may mark that exact absent sequence as missing. The queue
requires it to be the current stream head, still absent, with a later ordinary command
pending and eligible for automatic delivery; the operator supplies a stable recovery action
and reason. The marker is audited
separately from commands and makes no claim about the missing command's contents or owner
effect. It releases later retained commands with their original bytes and action IDs. If the
device later uploads the missing sequence, ingress saves its original bytes and identity
but holds it before preparation or owner delivery. This includes Stop and cancel actions:
neither may bypass the hold to affect work that followed the gap. An ordinary Retry cannot
release it. A separate private recovery operation can release that exact retained action
under a stable action ID and recorded reason once its content is reviewed; duplicate calls
return the same decision. The gap and late-release records remain for auditing. This
operation is for a proven historical gap, not a normal browser retry or a synthetic refusal.
Exact-run Stop and cancel-by-action bypass predecessor order. When cancellation arrives
while its exact session/action target is still pending in ingress,
one transaction freezes the target transport row and retains the cancellation command. The owner
records the cancellation intent under the exact session/action identity; it does not fabricate a
receipt for a target it has not accepted.

Delivery claims carry the worker's process identity (boot, PID and process start) and worker ID.
An ingress restart preserves a living worker's claim. A replacement worker recovers a dead
coordinator's claim even when ingress never restarted; one sequential worker may reclaim its own
unconfirmed exchange. Every claim has a fresh fence, so an old exchange cannot settle a newer
claim. Recovery retains the prepared bytes and canonical action ID.

The existing app gateway remains a dependency after custody for metadata preparation and owner
forwarding. A Thinkering outage does not remove ingress custody, but no owner acceptance happens
until the gateway returns. The browser outbox covers outages before ingress can answer. The
command worker starts independently of Slack sign-in and capture delivery readiness. Logs name
action IDs and stage durations, never command text.

Notification replies use this same intake before consulting the owner. Each reply UUID names a
one-message stream, so a device retry retains exactly the same envelope. At preparation, the
gateway resolves the original Inbox thread or outage choice and freezes both the owner path and
body. A later retry cannot reinterpret an outage answer as new agent input. A lagging projection
holds preparation rather than declaring the thread missing. The native app distinguishes a saved,
queued reply from one already accepted by the conversation. If preparation or the owner later
refuses a retained notification reply, the worker publishes one provider-free Inbox notice with
the retained words before settling it; notice failure leaves the command recoverable.
