# Requested phone delivery

The owner classifies the retained words of a human Inbox input as `result`,
`scheduled`, or `null` at admission. Ordinary requests to notify, ping, alert, or
let Tejas know when work finishes select `result`; “remind me” selects
`scheduled`. The mark is derived only from his words. A quoted note, an agent's
text, a negated request, and a routine request for explanation do not arm delivery.
"If you still need my help, send me a notification" uses the blocking-question
notification if help is needed; it does not arm the topic's next result.

Asking to be handed the answer or the options counts the same as "notify me":
“tell me the answer”, “give me the options”, “give me your recommendation” and a
sentence-ending “let me know” select `result`. Tejas, 2026-12-10: “when I say give me
the options, I mean notify me, because without a notification I won't see it”
[decision: notify-me-is-the-command]. The same exclusions below apply, and like every
`result` it rings once on the settling reply, never on a partial. “Let me know how it
works” remains an ordinary question.

An explicit notification instruction qualifies wherever it occurs in the current
request: “Fix the login bug and notify me when it is done”, a comma in place of “and”,
“Fix this, and send me a notification when done”, and “Fix it and ping me once done”
all select `result`. No approved lead-in vocabulary gates these instructions.
Exclusions belong to the notification's governing clause: questions about an earlier
or prospective notification (“Did you notify me?”, “Why did you not notify me?”,
“Will you notify me?”), negation, reported speech, quoted or discussed command names,
and descriptions of an existing configuration do not create a new promise. A polite
“Can you notify me?” or “When done, would you notify me?” remains a request. These
same exclusions apply to temporal “let me know” and “tell me” phrases. An unrelated
relative clause (“Fix the bug I mentioned and notify me”) does not turn the current
instruction into reported speech. Diagnostic JSON after `Complete diagnostics JSON`
is excluded. The classifier is a deterministic wording rule, not a general intent
model; its focused fixture and the bounded real-message audit define the observed
coverage. Accepted historical admission marks are never rewritten.

The authenticated marked capture entrance can exercise this classifier without
human authority. Its response adds `agentTest.notificationRequest` and
`humanNotificationArmed:false` for a verified agent test imported into the Inbox.
The diagnostic result is retained with that capture's admission receipt; an exact
retry returns the same observation. The operation keeps origin agent,
`humanAuthored:false`, and its ordinary `notificationRequest:null`; the retained
payload contains no human notification mark and no phone arm is inserted. Ordinary
agent inputs, Reader captures and agent issue reports do not gain this annotation.
This receipt proves classifier execution at the owner, not human admission or phone
delivery. The direct `test-capture --path monologue` entrance exposes this receipt;
public capture drop-off acceptance alone does not synchronously prove owner admission.

A `result` input starts a pending notification for that exact human message.
Its promise is fulfilled by an outcome after routing is finished. A router-only
answer uses the reply retained for the router's terminal outcome. A router post
alone leaves routing open. If the message dispatched work, the owner waits for
the last settling reply among its exact linked dispatches. A fast child may
finish even before routing has declared its outcome. An empty set of currently
open dispatches does not seal routing.

While that promise waits for still-open dispatched work, a new `sessions post` in
the same thread must declare what it is: `--notify` (the answer he asked for:
pushed now, and it fulfils the promise, so the work's later final arrives
quietly; one notify-me, one notification) or `--keep-working` (an update,
quiet). An undeclared post is refused. Lab and service publications are exempt;
they are never his requested answer. A router-only answer needs no declaration,
because routing's outcome already spends the promise on it. On 2026-12-13 the router posted
the how-to he asked for ("just notify me how to do this while you build out
every single thing … in the background") while his promise waited for the
Canvas agent's build, and nothing reached him.

A prompt answer (`--partial --answers-question`) is posted as soon as the agent
can answer. Processing it never spends the outcome promise. Ordinary progress
stays on the work receipt. A bodyless final uses the exact prompt post carried
by the final; it does not select a later progress item. Informational and quiet
completed replies still fulfill a matching promise. A failed final without a
remaining recovery obligation also fulfills it, carrying the agent's reason.
A failed attempt that returns for recovery, a handback, and a needs-decision
reply leave the outcome promise pending. Blocking questions retain their own
notification path.

The private courier feedback entrance accepts the exact retained attention
event, a failure category and, where available, a transport and safe reason code.
Concierge derives the recipient from the accepted answer or question source.
A notification read from a peer's event stream also names the event's owning
session. The server relays that evidence to the peer, which validates the
event's session before it identifies and wakes the sender.
A forwarded peer answer requires a matching original peer request and retained
reply event and source on the sending machine. A failure goes back as a service
message to the sending agent. Retries reuse one receipt per local post or question
occurrence, failure category and transport. For a peer, mirrored posts of the same
reply share its receipt. Both owners derive the receipt identity from retained
evidence. Feedback creates neither a new push nor permission to replay an
uncertain delivery. A definitive failure (`dispatch-refused`, `no-device`,
`transport-failed`, `stale`) joins the common
[refused-action obligation](../architecture/ACTION-REFUSAL-RETURNS.md): the sender's
Stop is held until it resolves it. `delivery-uncertain` and `delivery-error` stay plain feedback.

The owner resolves dispatches by the exact source or an explicit source-to-work
link. Several marked messages joined to the same pending Inbox obligation
share its outcome post and one notification. A later unrelated request has its
own promise even when it is in the same topic. The final disposition, retained
post and notification intent commit at the owner boundary. When routing seals
after an already retained final, that transaction records the selected post
and the notification intent. A pending recovery waits for the exact obligation
to close, even if another obligation on the same message already succeeded.
A follow-up for that same work can join the promise until routing and any
required recovery have settled. The intent names the settling event and the
outcome it selected. When that outcome is shared across topics, it carries the
words and post ID from the topic where the promise belongs. thnkr.ing records
delivery separately. Previously spent promises remain in history.

An agent may explicitly request one push for its own message with `sessions
post --notify` or `sessions reply --notify`. The owner requires a new message
with words, names that message in the event, and emits
`requestedNotification:true`. This does not spend the human's pending outcome promise. If both requests
name the same retained post, the owner records one push intent for that post. On a reply the flag is honored
for a completed final with new words.
A final informational reply is complete on receipt. A completed work reply records
verification status independently of its requested delivery. The owner refuses a new
`--notify` on any reply declared partial, including a prompt answer, and records the
refusal on the request. Earlier partial replies stay quiet on replay or refiling.
Posts explicitly marked `--keep-working` also stay quiet. Agents share what they
know reliably and what they are still checking while work continues. The finished
answer and any notice belong to the final. An ineligible final drops the flag with a receipt notice.
Tejas, 2026-11-02, after the think-aloud agent sent 14
partial-update alerts in two hours: "Why can't it wait until everything is deployed and
tested and then let me know?" A bodyless final cannot use it. These commands are available on both local and
peer sessions. The resulting push uses the answer's own words and the normal
thnkr.ing attention notifier. There is no direct push call from Concierge.

A ready decision question that blocks on Tejas, a `needs_you` turn outcome, and
a final `needs_decision` reply now produce a push by default. The owner retains
the blocking attention event with its exact Inbox thread or session, question,
agent identity and task title. A question declared in a topic emits that event
when it first becomes ready; a later turn outcome for that same run and thread
does not emit another. A reply already produces the thread's single attention
event. When the same posted message has already used `--notify` or consumed a
human notification arm, the blocking question remains visible without another
push. For unsolicited or agent-requested notices, once a question or a `--notify`
post from a run has produced a push event for a thread, a later such notice
from the same run is recorded without another push (`threadRangThisRun`).
The requested work outcome is independently eligible, even if an intermediate
explicit notice from the same run was already sent. On 2026-11-12 the Inbox agent filed an
approval question and then posted the same choice in plain words with
`--notify`, and Tejas's devices rang twice eight seconds apart for one decision
("I literally got 2 different notifications"). Agent issue reports never create
a push event; their thread rings only through such a question or post. The notifier still suppresses a push while Tejas is viewing that exact
thread and keeps its normal per-thread slot and device delivery record.
Routine progress and completed work do not acquire this default.

The question's first line is the notice's first line, and it is the agent's own one-line
`--summary`: every final reply already requires one, and a `needs_you` outcome now requires
it too (at most 200 characters, saying what he must decide and the result it depends on). The
owner places it before the agent's text and his words, on the Inbox filing (since 2026-11-04),
the requester's returned decision, the recorded question and a Mac worker's need. A thread
question already has its own `decision` line. Before this, on 2026-11-02 a booking agent's
decision opened with an unrelated email paragraph, and the class result and his choice sat
past what the Lock Screen showed ([failure record](../incidents/2026-11-02-decision-notice-buried-the-result.md)).

### A thread worker waiting on him

An agent working on an Inbox thread that declares `needs_you` at the end of a turn reaches him through
that thread: the owner posts the question as the agent's words and files it exactly as a
`needs_decision` reply (a blocking decision with the thread's notification). thnkr.ing leaves a turn the
Inbox started to the Inbox, so before this the declaration reached no device; on 2026-11-02 the Uber
Eats agent's request for a photo was lost that way after its "could not finish" reply filed only a
reading item. The thread is the one his originating message belongs to (the turn's provenance); a
session he started himself keeps its own notification. A reply and an outcome from the same agent run
are one ask and ring once; a later run's ask keeps its own question. A Mac worker retains its declared
outcome with the exact peer request and forwards it through the existing durable reply channel, even
when a final reply already closed the request. The server checks that request's Inbox origin and thread,
then posts and files the decision there. The same event ID makes a repeated send harmless; an offline
Mac keeps the event pending and retries later until the server acknowledges it.

If a server worker's turn traces to Inbox work but the exact request has no usable
thread address, the server creates a separate Inbox thread titled for the asking agent and puts
the agent's exact question there. Its decision belongs to that agent, so a reply in the thread
can still reach the agent. The question and its blocking notification are committed with the
turn outcome; a filing error is rolled back before this fallback runs. A worker without an Inbox
origin keeps its own session attention and does not create an Inbox copy. Agent-authored Inbox
requests retain their agent provenance; they are never presented as Tejas's words. This fallback avoids
guessing from the last thread that happened to send work to the same agent.
If the request record itself is missing, the accepted worker input's direct source and exact source run
can establish the Inbox origin; the server still creates a new thread rather than borrowing an older one.
The same verified source chain carries Inbox origin through an intermediary server agent whose onward
request has no Inbox thread address.

### Concierge's own notices never ring

Two notices Concierge writes about its own bookkeeping reached his phone on 2026-11-04 and gave
him nothing to act on (Tejas: "notifications that were nothing I could actually act on"):
the thread line "Your request is still open. Concierge has tried twice to restart its work"
(three pushes) and "A result reached this conversation, but the agent stopped…" for a result
nobody read (one push, from the repair agent's session). The first is now posted in the
thread without a notification; the second is recorded as something to read (`response`), so
it stays in Needs attention without ringing. A question only he can answer, an explicitly requested substantive prompt answer, or a finished,
checked answer can ring.

### A question tied to the to-do it asks for

A question that asks him to sign in, give a secret or do something on his device names the to-do
that step is on his list as: `--todo <id>` on `sessions outcome needs_you` and on a
`needs_decision` (or question-carrying failed) reply, or `--todo none` when no to-do for that step
exists; the Inbox router's own topic questions carry the same `"todo"` field. Concierge refuses the ask without it. Before accepting, the routed request API reads that
to-do from thnkr.ing's to-dos over its local capability socket (over SSH from the Mac); a to-do he
already marked done or dropped refuses the question, so it never rings him, and the refusal tells
the agent he has done it. When thnkr.ing cannot be read, the question is accepted, never lost. The
question records the to-do. Opening an Inbox attention, question, thread or session view starts a recheck of linked questions
against the current to-dos, one at a time per scope, and the view answers at once without waiting
for it: a Done or Dropped question settles as answered, telling its asking agent to carry on, and
its change event refreshes the open screen. Awaiting this read once held every Threads page for
thnkr.ing's three-second socket timeout ([failure record](../incidents/2026-11-12-threads-list-waited-on-todo-read.md)).
The owner's reading cadence remains a recovery pass. Direct session questions that carry an exact to-do also leave Needs attention when it is Done or Dropped, and the session receives a completion notice. A Mac agent's question is refused the same way (its Concierge reads the to-do over SSH), but its to-do does not yet travel with the question to the server, so it does not close by itself. Matching is by exact to-do
id, never by wording. Source: 2026-11-04, the Diwali agent asked him at 2:58 PM for a Spotify
invite he had marked done at 10:20 PM the night before
([record](../incidents/2026-11-04-asked-for-a-step-already-done.md)).
The question's attention event, including a direct session's declared question, carries that exact to-do ID to thnkr.ing. Its notification
courier reads the current to-do again just before sending, so an event queued before Done
cannot ring afterward. A later explicit reopen permits a new question; unrelated questions
retain their own identity and delivery.

### No automatic reminders

On 2026-10-30 Concierge briefly reminded him of every question waiting on him
(one and four hours after asking, then a morning list). He removed it the same
evening: "It should only happen to things that I specifically say, hey, remind
me of this … sometimes the agent will be waiting and I don't care about the
feature that much." An agent waiting on him is therefore never a reason to
notify again. A repeat belongs only to a notification he asked for, and only
while he has not opened it; whether he opened one is known only to thnkr.ing,
which owns that repeat.

### Source-bound acceptance

`bot/scripts/inbox-requested-notification-fixture.ts` exercises a disposable owner ledger:
explicit human arming, unmarked questions and notes staying unarmed, progress and dispatched
acknowledgements staying quiet, refusal and refiling of notified partials, quiet prompt answers, bodyless
final closure, same-post coalescing of explicit and outcome notices, linked repeat requests,
quiet and informational finals, terminal failure versus work still owned for
recovery, routing that completes after a child, multiple dispatches and
obligations, repeats during delayed recovery, reopened work, topic-specific
copies, exact legacy routing, local and peer bodyless carry and rollback, and
direct router outcomes. It uses a private ledger and proves owner events.
Existing blocking-question delivery remains independent.
