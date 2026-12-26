# Claude sign-in approval on the Mac

Use the Mac Codex session's existing Chrome computer-use extension and Thinkering
Accounts. A real server sign-in completed through this path on 2026-10-08; Apple
Events did not work in the same session. No new Chrome-control permission was needed.
The Mac tool guard now admits this only while Concierge's own provider sign-in repair
request is the current work. An ordinary addressed request cannot claim that exception.
Start an admitted renewal by listing browser connections in Codex Computer Use.
Check for the existing Chrome extension before opening a task tab or creating a
sign-in. Use the existing Default Chrome profile. Report a tool refusal or connection failure as
observed. A visible Chrome window alone does not establish a connection.

## Ownership and invocation

The server owns the pending sign-in, credential storage, account validation and
execution-account selection. The Mac worker drives the browser only. The automatic
trigger belongs to [provider usage](../architecture/PROVIDER-USAGE.md#sign-in-holds).
The worker address is currently `mac/session:WzIsMTAwLDFd`, owned by
`SIGNIN_WORKER` in `bot/src/signin-renewal.ts`.

For an addressed request from a server agent:

```sh
router-actions.sh sessions ask mac/session:WzIsMTAwLDFd \
  --source-input <current-input> --source-run <current-run> \
  --action-id <stable-action> --summary 'Renew the requested Claude sign-in' \
  -- 'Renew tejas@chann.app through This server in Thinkering Accounts, using Chrome computer use. Reply with the verified result; never put a sign-in link or code in the reply.'
```

The request names the account only. The worker opens its own tab at thnkr.ing,
opens the command palette with Command-Shift-K and chooses **Provider Accounts**,
then starts or continues
the intended sign-in in **This server**, not Your Mac. Never start another pending
sign-in while one is already being handled. Verify the exact address displayed by
Claude against the request before Authorize.

When **Journal to open today** covers the workspace, the palette's existing
Accounts window opens above that hold. The worker leaves the journal and Tejas's
emergency opening untouched. If this entrance remains blocked before any provider
sign-in action, link, code or account switch, its failed reply begins
`PREAUTH_ENTRANCE_BLOCKED:` and describes the obstruction. The retained November 7 journal-lock failure predates the marker
and is recognized by its complete no-sign-in attestation.

If Chrome control fails before the worker opens a task tab, sees a sign-in link or
code, or switches an account, the worker's failed reply begins
`PREAUTH_BROWSER_UNAVAILABLE:` and states what failed. After either
pre-authentication failure Concierge permits one automatic retry after two
minutes; a second one of either label waits six hours, because on November 12 the
same page change came back under both labels. A Claude browser-verification rejection still waits
six hours immediately; it is never classified as a pre-authentication failure.
Both pre-authentication failures belong to the Mac, not the account: they count
across every Claude and Codex account, so after two such failures for one account
no other account's renewal reaches the Mac either until six hours pass. Any later
renewal answered other than with a pre-authentication failure proves the Mac usable
and ends that hold. A provider rejection holds only its own account. One renewal
is with the Mac at a time: an open request or undelivered notice for any account
blocks every other, so two sign-ins never run together. A request still unanswered after
six hours (the failed-renewal window) stops holding the others back and is logged once as
unanswered; each skipped renewal is logged with its reason. On 2026-12-20 one unanswered
request had kept three signed-out accounts from ever being renewed. Each failure is dated from
when its answer arrived, however long the request waited for the Mac, and every
failed renewal counts
([failure record](../incidents/2026-11-12-queued-renewal-failure-hidden-from-hold.md)). The November 7 first failure used a complete no-action attestation
before the typed prefix existed; the owner recognizes that retained result once.

For a Claude login kept on the Mac, a confirmed locked-screen browser failure
can resume through the existing repair pass as soon as the desktop is
available. The Mac checks for the active console, a visible Chrome window and
a lock flag that is clear or absent from a successful session read. A visible
window by itself cannot distinguish lock from unlock. The owner checks that
the exact managed login still needs renewal, then records one new notice
through the same browser worker. A browser host failure keeps its cooldown
even when the screen was locked. If the unlock retry fails, the usual retry
rules apply. An unconfirmed desktop or an already open renewal also keeps
its usual behavior. See the [December 11
failure record](../incidents/2026-12-11-mac-unlock-renewal-cooldown.md).

### Reading a failed renewal's browser evidence

On either pre-authentication failure, Concierge retains the failure prefix and
one recognized safe detail, taken only from the exact error line immediately
after the prefix. Copied tool output and URLs cannot supply an error diagnosis.
Both historical no-action attestations still count for backoff. On a new reply
using either attestation, Concierge stores the equivalent safe prefix and treats
the error detail as unknown unless a typed connection result establishes host
unavailability. The worker reports a connection result or an opaque
browser selection only when the tool already reported that fact in this attempt.
Before reporting the host unavailable, the worker checks whether Chrome is running.
The Mac guard admits the standalone `/usr/bin/pgrep -q -x "Google Chrome"` only after
the local Concierge owner confirms an open renewal in the active turn. Exit 0 means
Chrome is running and exit 1 means it is absent. A refusal or another error leaves
its state unknown. The check returns no process IDs or browser data and grants no
app launch or browser control. The worker's separate background-launch instructions
and recheck still depend on the existing guard. The desktop connector has its own
availability. See the [December 26 failure record](../incidents/2026-12-26-mac-renewal-chrome-process-check-refused.md).
For example, “The browser access host is unavailable” records host
unavailability when no typed connection result exists. A typed current result
takes precedence over quoted prose. A missing window alone leaves the integration
connection unknown.

When that same attempt files its failed reply, the Mac's existing signed agent
host reads console-session state, the optional Quartz screen-lock flag, and
whether Quartz lists an on-screen Chrome window. The read has a 750 ms deadline,
is shared by concurrent reports for the same attempt, and uses the installed Mac helper's
metadata-only mode. It asks for no grant and collects no screenshots, titles,
URLs, page content, or login material. A Quartz read can be unavailable. A missing,
unrecognized, or timed-out helper leaves its fields unknown. The screen-lock flag
is undocumented and reported as unknown unless Quartz supplies a Boolean. The
snapshot describes the desktop at failure reporting time.

On the originating Concierge instance, use `sessions get <request-id>` with
the current source flags. Read the safe error in `result.replyBody` and the
host-produced `result.renewalDiagnostic`. The latter carries the exact
request, replying input and run, observation time, console, lock and Chrome window
availability, and separately the browser integration connection and selected
binding. This diagnostic follows the normal failed reply on both the local and
peer routes and has the same retention. Peer status omits arbitrary reply evidence.
The diagnostic is observational and its
fields are never consulted for renewal eligibility or backoff.

If Claude shows a different account, use **Switch account → Continue with Google**,
select the exact saved account, and complete the existing sign-in. Recheck the
Claude account label after returning. A mismatch is a normal step, not a reason
to ask Tejas. A password, second factor or expired saved login that the worker
cannot complete is the actual human handoff.

After Authorize, use Claude's Copy code button and the browser session clipboard
to fill **Paste the code from that page** in the existing Accounts dialog, then
press Done. The extension clipboard is not macOS's pasteboard: `pbpaste` was empty
in the live check. Keep the code only in memory; do not print page snapshots that
contain it, write it to disk, or carry it in a peer message. Clear the temporary
clipboard value after use. Verify Accounts shows the expected signed-in account
and no pending sign-in before replying. Close only the tabs opened for this work.

## One-year sign-in

Pressing sign-in on a kept server Claude account's row in **Provider Accounts → This server** starts the one-year kind whenever that account has exactly one home and no usable one-year token, so Tejas needs no command. For such an account the renewal request also asks for the long-lived kind. An agent starts it for the named account with:

```sh
ssh remote-box /root/.local/bin/router-actions.sh accounts long-lived-signin --account <email>   # from the Mac
router-actions.sh accounts long-lived-signin --account <email>                                   # on the server
```

The server runs `claude setup-token` under a terminal in a staging folder. **Provider Accounts → This server** then shows the waiting sign-in link and code box under that account. Approve on claude.ai as that account and paste the code, within ten minutes. The token is filed into that account's existing home; its interactive login and the account in use are unchanged. An account with no home, or with two, is refused: sign in to it the ordinary way first.

The command does not report who approved it. Where the new token may read its own profile, a different account is refused; where it may not, the named account stands, so check claude.ai shows that account before approving. Link, code and token stay out of messages, files and replies.

Not yet observed: a successful real approval through this path. The real command's link and refused-code screens were exercised on December 2, 2026 (Claude Code 2.1.330).

## Verified account access

Chrome's **Default / Person 1** profile initially displayed `tejas@chann.app` on
Claude, although its Chrome Google identity was `tejastej.dc@gmail.com`.
The same profile's Google chooser had both saved accounts. Switching to Gmail
completed without a password, and Claude's authorize page then displayed
`tejastej.dc@gmail.com`. Both accounts are reachable through Default; a fixed
one-profile-per-Claude-account mapping would be false. No other person's profile
or existing tab was used.

## Evidence and limits

On 2026-10-08 this Concierge-created Mac Codex session used the Chrome extension
while the screen was locked. It completed a real server renewal as chann, copied
the code directly between browser pages, and verified chann in use with no pending
sign-in and 1% five-hour usage. A separate synthetic authorize page proved switching
from chann to Gmail; Authorize was never pressed on that synthetic flow.
No password or macOS permission prompt appeared. The browser remained signed in
to Gmail after that switch; server credentials remained independent.

The server owner reported the automatic trigger installed through the normal
deployment, with both account homes proven and no expiry notice to act on.
Its first genuine expiry remains the live test of dispatch; no working login was
invalidated to manufacture that test. Browser completion and trigger deployment
must not be reported as proof of an expiry that has not happened.

## Alternatives

| Path | Evidence and tradeoff for unattended renewal |
| --- | --- |
| Existing Chrome computer use | Real approval and code return passed; saved account switching passed. Reuses the browser and peer requests, but requires the Mac and extension to be available. |
| Apple Events helper | A shell entry point exists, but its live dry run timed out before tab creation. Full code extraction and account switching are unproven. No OS permission change is needed for the working extension path. |
| New custom extension or bridge | Could provide a deterministic narrow command; adds installation and ownership. No missing capability currently justifies that extra component. |
| Manual Accounts sign-in | Existing fallback when saved browser login really expires; requires Tejas each time, contrary to the routine renewal goal. |

The retained experimental command is `~/.local/bin/approve-claude-signin --dry-run`
(or `bun bot/scripts/approve-claude-signin.ts --dry-run` from source), with stdin JSON
`{"url":"<pending authorize URL>","account":"<expected email>"}`. It is not the
automatic worker's execution path. Earlier documentation incorrectly presented
it as proven and treated a recorded TCC denial as enough to conclude a permission
prompt was required. Observed facts were AppleEvent timeouts and no new prompt;
the extension needed no permission change.
