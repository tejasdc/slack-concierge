#!/usr/bin/env bun
import {agentJson,annotateTextWithHisTime} from "../src/agent-local-time";
import { requestApiResponse } from "./router-request-client";
import {readFileSync} from 'node:fs';
import {basename} from 'node:path';
import {parseProviderSelector,normalizeReasoningEffort,chatgptThinkingLevel,chatgptProject,CHATGPT_PROJECT_PREFIX,CHATGPT_GPT_RETIREMENT,CHATGPT_THINKING_LEVELS,DEFAULT_CHATGPT_THINKING,DEFAULT_HIS_CHATGPT_THINKING,PROVIDER_ALIASES} from '../src/aliases';
import {REQUEST_PROTOCOL} from '../src/request-protocol';
import {nextDailyWallClock,validDailyWallClock} from '../src/daily-wall-clock';
import {IMPLEMENTATION_ALIASES} from '../src/implementation-models';

const questionsFileHelp = `router-actions.sh sessions topics questions <topicId> --source-input <id> --source-run <id> --action-id A --json-file <file>

Write a nonempty JSON array of objects. Each object needs a nonblank top-level "decision" string containing the question or reading title, including for kind "asked".
Replace the example IDs with exact IDs from the thread. Use one of these arrays as a starting point:

A question Tejas asked. Use his wording, one human message ID from this thread in "sources", and the linked communication request ID in "owner.dispatchRequestId".
[{"kind":"asked","decision":"When does the review start?","sources":["human-message-id"],"owner":{"dispatchRequestId":"linked-dispatch-id"}}]

A decision Tejas needs to make. Give the reason, what he can answer now, his exact initiating words, and why they leave a gap.
[{"kind":"decision","decision":"Which Alex should receive the signed agreement?","sources":["human-message-id"],"why":{"text":"Two contacts match Alex."},"answerable":"Name the intended recipient.","onlyHeCan":"ambiguous","hisWords":"Send the signed agreement to Alex.","whyNotSettled":"Your message names Alex and both contacts use that name."}]
Supported "onlyHeCan" values: sign-in, secret, device, ambiguous, approval. For approval also supply "decisionId" and "approvalAction" from the permanent decision record.
For sign-in, secret or device steps, supply "todo" with the open to-do ID, or "none" if there is no to-do. For device steps, name the physical action in the first sentence.
Use "context":"agent_checking" while preparing a decision. "why.text" and "answerable" are required for "context":"ready".

A reading for Tejas. Give the exact messages in this thread to read.
[{"kind":"reading","decision":"Read the review findings","why":{"text":"The review is complete."},"answerable":"Read the findings in the linked message.","reads":["thread-message-id"]}]

To revise an existing question, include its "questionId" (or "id") alongside the updated declaration. To replace it, put the old ID in "replaces" on the new declaration.`;

const usage = `router-actions.sh sessions journal-review --review-file <JSON-path> --source-input <id> --source-run <id> --action-id <stable-id>
router-actions.sh sessions projects <source-flags> [--peer <instance>]
router-actions.sh sessions agents <source-flags>
router-actions.sh sessions agents bind <role> <session-address> <source-flags> --action-id A
router-actions.sh projects new <name> --purpose "<one sentence>" --consultation <completed organizer request id> [--template brainstorm|writing|design] [--here-only] [--source-input <id> --source-run <id>]
router-actions.sh projects share <name> --to <machine> [--source-input <id> --source-run <id>]
router-actions.sh projects status <name> [--to <machine>]
router-actions.sh projects cancel <name> --to <machine>  # only before delivery
router-actions.sh projects canvas-policy --consultation <completed organizer request id>
router-actions.sh projects canvas-bind <board-id> --title <canvas title> --existing <registered project> [--inside <folder>]
router-actions.sh projects canvas-status <board-id>
router-actions.sh sessions peers <source-flags>
router-actions.sh sessions usage <source-flags> [--by-session] [--period today|week]
router-actions.sh sessions history-storage claude|codex <source-flags> [--after <next filename>] [--limit 1..2000]
router-actions.sh sessions auth switch codex <saved-profile-id> [--machine mac] <source-flags> --action-id A
router-actions.sh sessions codex-test stop|connection-loss concierge:<id> --create request:<id> --run <native-run-id> <source-input/run> --action-id A
router-actions.sh sessions search <source-flags> [--limit N] [--peer <instance>] [--thread <message-id>] -- <concept...>
router-actions.sh sessions commit-identity <session-id> [Codex-thread-id]
router-actions.sh sessions context <address> <source-flags> [--thread <message-id>]
router-actions.sh sessions ask <address> <source-flags> --action-id A [--escalation-reason "<model-selection trigger>" for an existing Astra session] [--certain "<why work you found on your own is certainly his>"] [--thread <message-id> | --route-message <human-input-id>] [--transcript-corrections '<JSON array>'] [--return-to-requester] [--under-request <open work request ID this session holds, whose human the new work traces to>] --summary "<one line>" [--answer-view summary|full] [--after-request <request-id> ...] [--after-settled <request-id> ...] [--requirements <record id or name> ... [--requirements <requirement id> ... to claim only those items of a named record] [--whole-record-why "<why this request, not the parent that already claims it, takes the whole record>"] | --requirements none --requirements-why "<why this work delivers none of the thread's records>"] -- <text>
router-actions.sh sessions ask <address> --response-mode context <source-flags> --action-id A [--route-message <message-id> | --capture-id <capture-id> | [--file <path> ...] -- <text>]  (saves context without starting a turn; the next active message brings it to the agent with its author)
router-actions.sh sessions ask --role <standing-agent-role> <source-flags> --action-id A --summary "<one line>" [--session-name <title>] -- <text>
router-actions.sh sessions ask --project <registered-project> [--provider auto|<alias>] [--small-task] [--effort <level>] [--codex-native-test-until <ISO-8601-time>] --session-name <title> --summary "<one line>" [--consult <address>] <source-flags> --action-id A [--file <path> ...] [--capture-id <id>] -- <text>
router-actions.sh sessions ask --purpose research|design-critique|design-review [--provider <alias> --provider-reason "<why ChatGPT Pro is not used>"] [--project <registered-project> (alternate coding provider only)] --session-name <title> --summary "<one line>" <source-flags> --action-id A -- <text>
router-actions.sh sessions implement --project <registered-project> [--provider ${IMPLEMENTATION_ALIASES.join('|')}] --session-name <title> --summary "<fixed implementation goal>" <source-flags> --action-id A [--after-request <request-id> ...] [--after-settled <request-id> ...] [--text-file F | -- <design and acceptance criteria>]
router-actions.sh sessions ask <the frozen ask's exact flags, action ID and text> --resume-source-input <original input> --resume-source-run <original run> <this run's source-flags>
Resumes an ask frozen by a run that has since ended: the same session's live run cites the original source pair; Concierge returns the one request already admitted under that pair and action, or admits it once. A changed payload is an idempotency conflict.
router-actions.sh sessions edit-reason --reason "<why this turn still needs its thinking model>" <source-flags> --action-id A
router-actions.sh sessions refusal-resolve <refused-action input> --resolution corrected|challenged|stops [--challenge-request <request-id you sent>] <source-flags> --action-id A -- <what you corrected, the request or decision evidence, or why the boundary stops it>
  A refused action of yours that Concierge returned after your command ended holds your Stop until you resolve it here.
router-actions.sh sessions codex-maintenance --required-commit <full-sha> [--resume-operation <runtime:id>] <source-flags> --action-id A
router-actions.sh sessions ask --outside --project <registered-project> [--provider <codex alias>] [--effort <level>] --session-name <title> --summary "<one line>" [--thread <message-id>] <source-flags> --action-id A [--file <path> ...] [--text-file F | -- <text>]
router-actions.sh sessions ask --provider chatgpt [--effort light|medium|high|extra-high|pro] [--chatgpt-project <https://chatgpt.com/g/g-p-…/project|g-p-id>] [--his-chat] [--session-name <title>] [--for-task <kind>:<exact-id>] [--recovery-of <original-request-id> (missing-context follow-up only)] <source-flags> --action-id A [--file <path> ...] [--text-file F | -- <text>]
router-actions.sh sessions ask --provider gemini-web [--session-name <title>] <source-flags> --action-id A [--text-file F | -- <text>]  (a new chat in his Gemini app; it gets only your words, has no tools or project, and its whole answer is the reply. Continue it, or any imported Gemini chat, with sessions ask <address>)
router-actions.sh sessions ask <original-chatgpt-address> --for-task <kind>:<exact-id> --correction-of <original-request-id> <source-flags> --action-id A --summary "<one line>" --file <corrected-path> -- <original question>
router-actions.sh sessions ask --peer mac --machine-need "<ios-native|mac-app|mac-file|mac-screen|messages|human-mac|browser-fallback>:<specific reason>" [--server-attempt-url <URL> --server-attempt-failure "<observed server failure>" (browser-fallback only)] --provider <alias> [--account <name>] --project <peer-project> [--effort <level>] --session-name <title> <source-flags> --action-id A -- <text>
router-actions.sh sessions open <http(s)-link> [--on mac] [--browser chrome|safari|default] <source-flags> --action-id A
Only a current direct request from Tejas can open a link in his browser on the Mac; agent browser checks use the server. Chrome is the default unless --browser says otherwise. The opener starts no agent session, and a sleeping Mac queues the link for at most a day. It only opens the page; it never clicks, types or reads it.
router-actions.sh sessions schedule (--at <ISO-8601-time> [--every-ms <interval>] | --daily-at HH:MM --time-zone <IANA zone>) [--expires <ISO-8601-time>] --provider <alias> --project <registered-project> --session-name <title> --summary "<one line>" <source-flags> --action-id A -- <text>
router-actions.sh sessions schedule --role <standing-agent-role> (--at <ISO-8601-time> [--every-ms <interval>] | --daily-at HH:MM --time-zone <IANA zone>) --summary "<one line>" <source-flags> --action-id A -- <text>
router-actions.sh sessions bank [--quiet-only] [--thread <topicId|message-id|none>] --provider <alias> --project <registered-project> --session-name <title> --summary "<one line>" <source-flags> --action-id A -- <text>
router-actions.sh sessions ask <peer-address|imported-address> <source-flags> --action-id A --resurrect -- <text>
router-actions.sh sessions note <captureId | any message ID> <source-flags> --action-id A --summary-file <markdown-path> [--add-to <earlier captureId or message ID> | --person <name> | --journal entry|checkin]
router-actions.sh sessions note <captureId | any message ID> <source-flags> --action-id A --journal entry --add-to <earlier captureId or message ID>
Any message the owner retained can become a note: a capture, a thread reply, a post, a routed message or an agent's answer.
With --add-to, --summary-file is the whole note as it should now read: read the note first (thnkr.ing /threads/<note>), weave the new capture into the right section and merge repeats. It replaces what agents wrote there; never send only the new part, and never a copy to stack. Lines he wrote himself stay, after your outline, so leave them out of your summary.
router-actions.sh sessions title [--session <session-address>] <source-flags> --action-id A -- <title>
router-actions.sh sessions move <session-address> --project <project or project/folder, e.g. agent-ecology/expertise/alan-kay> <source-flags> --action-id A
router-actions.sh sessions repair-home <session-address> (--local | --runner <runner>) --project <registered-project> <source-flags> --action-id A
Moves an idle session to another folder; its next turn resumes the same conversation there. --project on ask and create also accepts a folder inside a registered project.
router-actions.sh sessions post <source-flags> --action-id A --thread <topicId|message-id> [--topic <topicId>] [--promise-request <open-request-id>] [--keep-working] [--notify] [--file <path> ...] [--attachment <custody-id> ...] [-- <text>]
router-actions.sh sessions outcome <done|response|needs_you|failed> <source-flags> --action-id A [--quiet-because "<why he need not read this>"] [--summary "<one line: what he must decide and the result it depends on>" (needs_you) --only-he-can sign-in|secret|device|ambiguous|approval --his-words "<his exact words>" --why-not-answered "<what they leave open>" [--todo <his to-do id>|none] [--decision-id ID --approval-action ACTION (approval only)]] [--text-file F | -- <text>]
router-actions.sh sessions answer <original-chatgpt-request-id> <source-flags> --action-id A --answer-event <exact-event-id> --handling used|context_supplied|scoped|superseded [--read-receipt <receipt-id> (after sessions get)] [--follow-up-request <exact-request-id> (context_supplied)] [--successor-request <answered-request-id> --reason "<how it covers the original>" (superseded)] [--reason "<narrowed claim and missing context>" (scoped)]
router-actions.sh sessions legacy-link <historical-chatgpt-request-id> <source-flags> --action-id A --for-task <kind>:<exact-id> --provider chatgpt|other --reason "<inspected target and task evidence>"
router-actions.sh sessions chatgpt-recover <original-chatgpt-request-id> <source-flags> --action-id A  # requeue the same original run only with exact no-send proof from its browser receipt or a retained pre-browser input refusal
router-actions.sh sessions chatgpt-reconcile <original-chatgpt-request-id> <source-flags> --action-id A  # read-only re-check of the exact original run whose send landed but stayed uncertain; never sends or requeues; the answer reaches the original asker once, not the caller
router-actions.sh sessions codex-recover <original-request-id> [--custody-successor] <source-flags> --action-id A  # recover only the exact retained reminder; custody-successor preserves Astra Medium in a new native thread
router-actions.sh sessions attention withdraw <session-address> <source-flags> --action-id A --need <exact open event ID> --reason "<why no answer is needed>"
router-actions.sh sessions thread <inputId> <source-flags> --action-id A --thread <message-id> | --detach
router-actions.sh sessions requirements <request-id> (--requirements <record> ... [--requirements <requirement id> ... to narrow a record to those items] [--whole-record-why "<reason>"] | --requirements none --requirements-why "<reason>") <source-flags> --action-id A   # the requester re-declares which requirement records an open request delivers
router-actions.sh sessions reply <request-id> [--also <request-id> ...] [<source-flags>] --action-id A [--notify] [--also-main-thread] [--partial [--answers-question] [--waiting-on-watch <watch-id>] | --work-disposition completed|failed|needs_decision --summary "<one line>"] [--all-done (--checked "<what you ran live and saw>" | --not-checked "<why no live check>" | --nothing-changed "<what the answer rests on>")] [--only-he-can sign-in|secret|device|ambiguous|approval --his-words "<his exact words>" --why-not-answered "<what they leave open>" [--todo <his to-do id>|none] [--decision-id ID --approval-action ACTION (approval only)]] [--hand-back not-my-subject|too-loaded (with failed)] [--mine "<what of your work his thread reply is about>" (required on the answer to his thread reply)] [--quiet-because "<why he need not read this>" (with completed)] [--before "<what earlier agents did and how this differs>" (required on the first reply to a request that came with WHAT CAME BEFORE)] [--file <path> ...] [--attachment <custody-id> ...] [-- <text>]
router-actions.sh sessions reply <request-id> [<source-flags>] --action-id A --silent --summary "<one line: what you answered, or why it is not about your work>"  (closes a request from a thread you follow: posts nothing in the thread, notifies nobody; refused on any other request)
router-actions.sh sessions reply <request-id> [<source-flags>] --action-id A --to-inbox -- "<what his thread reply is about and why it is not your work>"  (his message reached you because you work in its thread but it is not your work, e.g. a bug or question about Concierge or thnkr.ing: posts one line in the thread, settles the request and passes his exact message to the Inbox router to route)
--notify on post or reply sends one requested phone notification carrying that new message's own words. A human's outcome request stays pending until the work settles. Both requests share one notice if they name the same posted answer. On reply it is honored on a completed final with new answer words, including a final informational reply. Verification evidence such as --all-done --not-checked is recorded separately. Every --partial --notify is refused, including with --answers-question. A --keep-working post stays quiet. While his notify-me in that thread waits for open dispatched agent work, a post must carry --notify (the answer: rings now and fulfils his notify-me) or --keep-working (an update); an undeclared post is refused. For ineligible final replies the flag is dropped with a notice. A bodyless final cannot use it.
When a ready decision question, needs_you outcome, or needs_decision reply blocks work on Tejas, the owner raises one phone notification by default. The question opens with its one-line --summary (required on needs_you as on every final reply): say what he must decide and the result it depends on, because it is the first line of his notice; background and other news go in the text after it. Name what he must do and where he can answer; --notify is for an additional explicit request on a different message, not needed for the blocked question. Routine progress and completed answers keep their existing notification rule. A question that asks him to sign in, give a secret or do something on his device names the to-do it is about with --todo <id> (find it in his to-dos: thinkering -s 'http://x/todos/tasks?limit=200', which reaches thnkr.ing from the server or a runner, or curl -s --unix-socket /run/thinkering/session-capabilities.sock with the same URL where thinkering is not found; from the Mac, curl -s --unix-socket /run/thinkering/session-capabilities.sock with the same URL through ssh remote-box), or --todo none when no to-do for that step exists. Concierge refuses the question when that to-do is already done or dropped (he has already done it, so continue from there), and closes the question by itself when he ticks the to-do off.
--also-main-thread copies a nested answer into the Inbox thread's main conversation; it is refused for ordinary main-thread requests.
router-actions.sh sessions reply <request-id> --reconcile-notification <accepted-final-event-id> <native-source-flags> --action-id A
This repairs only the requested notification of an already accepted, posted, checked completion. It changes no answer, disposition or requirement judgement; inspect actual delivery before closing a notification requirement.
router-actions.sh sessions get <request-id> <source-flags>
router-actions.sh sessions cancel <request-id> <source-flags> --action-id A [--reason <reason>]
router-actions.sh sessions handoff <predecessor-address> [--request <open peer request ID>] --provider <alias> [--model <model>] [--effort <level>] [--session-name <title>] --reason "<why>" <source-flags> --action-id A
router-actions.sh sessions handoff accept <handoff-id> --digest <sha256> <source-flags> --action-id A
router-actions.sh sessions handoff withdraw <handoff-id> <source-flags> --action-id A
router-actions.sh sessions obligations [<address>] <source-flags>
router-actions.sh sessions mutation-admission --source-input <input-id> --source-run <run-id>
router-actions.sh sessions agent-test-scope concierge:<id> --create-input request:<uuid> --source-input <input-id> --source-run <run-id>
Returns the current actor plus handoff-fence decision and attributed identity only. Check immediately before a mutation; this is not a reusable grant. Ordinary obligations reads remain unchanged.
Provider changes use handoff between sessions on the same machine. The holder of an open peer request can propose with the discovered peer address and --request <exact request ID>. The peer must answer live, and the successor still acknowledges the exact inventory on the predecessor's machine. Choose a coding provider alias: ChatGPT cannot acknowledge a handoff. A proposed handoff can be withdrawn while the predecessor keeps working. cancel --reason provider-change is refused with the handoff command.
router-actions.sh sessions keep-working on|off [<session-address>] --reason "<what queue and why | why it may now rest>" <source-flags> --action-id A
router-actions.sh sessions snooze --until <ISO time, at most 6 hours ahead> --reason "<why this can wait>" <source-flags> --action-id A
router-actions.sh sessions drill claude-signin-outage --minutes <1-30> [--session <session-address> ...] <source-flags> --action-id A  (every Claude account looks signed out to the repair role and the named sessions only; no credential is touched; never the Inbox router)
router-actions.sh sessions drill end <source-flags> --action-id A
router-actions.sh sessions saved list <source-flags> [--cursor <nextCursor>]
router-actions.sh sessions saved start|cancel <turn-id> <source-flags> --action-id A
router-actions.sh sessions saved daily <turn-id> --time HH:MM --time-zone <IANA zone> <source-flags> --action-id A
Stopping a repeating schedule (sessions schedule --every-ms): sessions cancel <its request-id> withdraws every queued firing and books no more (a firing already running finishes); sessions saved cancel <turn-id> of its queued firing does the same. sessions saved list shows each armed schedule's next firing, turn ID and interval.
router-actions.sh sessions pause status|all|resume <source-flags> [--action-id A] [--session <concierge:N|mac:N> ...]  # --session is for resume only
router-actions.sh sessions control pause|continue|archive|restore <discovered-local-session-address> <source-flags> --action-id A
Controls one native session on this machine using the same Pause/Continue and Archive/Restore behavior as Thinkering. Archive a session that was created and never used (its view shows startedWork false and receivedRequest false) so it stops counting as a worker; Restore brings it back. Only Tejas archives the Inbox router. Pause persists until explicit Continue; an accepted receipt proves the saved choice, not a stopped provider process. Run peer controls on that peer machine.
router-actions.sh sessions watch file <absolute-path> --until <ISO time | 90s | 30m | 2h | 1d> [--renew] [--required-commit <full-sha>] <source-flags> --action-id A
router-actions.sh sessions watch command --cwd <dir> --until <ISO time | duration> <source-flags> --action-id A -- <argv...>
router-actions.sh sessions watch list <source-flags>
router-actions.sh sessions watch cancel <watch-id> <source-flags> --action-id A
router-actions.sh sessions watch inspect-pair --old <watch-id> --new <watch-id> <source-flags>
router-actions.sh sessions watch reconcile-pair --old <watch-id> --new <watch-id> --inspection <inspection> <source-flags> --action-id A

The lab record (thnkr.ing /lab): threads where sessions discuss, and the findings, decisions and skills they produce, each with a lasting address (lab:<handle>, lab:<handle>/<entry>, .<paragraph>). Tejas reads and posts there too. Every thread has a kind and ends explicitly; mentions wake once with a notice.
router-actions.sh sessions board read [--thread <handle> | --address <lab address>] <source-flags>   # --address lab:<design-handle> prints a design's sections with their states, his posts and the replies under each
router-actions.sh sessions board roster --thread <handle>
router-actions.sh sessions board participants --thread <handle> --revision <number> --json-file <file> --source-input <inputId> --source-run <runId> --action-id A
router-actions.sh sessions board participant-change --thread <handle> --action-id A
router-actions.sh sessions board thread [<board>] --kind question|proposal|report|task|meeting --title T [--blind <key>] [--member <address> ...] [--decider <address>|tejas] [--mention <address> ...] <source-flags> --action-id A [--text-file F | -- <words>]
--blind <key> groups parallel threads while each arm's discussion stays hidden from the other until every thread in the group closes.
router-actions.sh sessions board post --thread <handle> [--reply-to <lab entry address>] [--target lab:<design-handle>.<passage> [--intent answer|ask|comment|challenge|disposition] [--disposition-file F] [--speaker tejas --his-input <his Inbox input id> [--inbox-session <session> --inbox-message <id>]]] [--sealed] [--mention <address> ...] [--response-target concierge:<n> ...] <source-flags> --action-id A [--text-file F | -- <words>]
router-actions.sh sessions board claim|reveal --thread <handle> <source-flags> --action-id A [-- <words>]
router-actions.sh sessions board close --thread <handle> --end <end> --outcome <lab address, file, commit or URL> <source-flags> --action-id A [-- <words>]
router-actions.sh sessions board product --product finding|decision|skill|design --title T --from "<lab address> :: <why it came from there>" ... [--supersedes "<lab address> :: <why>"] [--mention <address> ...] [--inbox-session <session> --inbox-message <id>] <source-flags> --action-id A [--text-file F | -- <words>]
router-actions.sh sessions board cite --medium git|document|paper|reader|web --address <where it is> --title T <source-flags> --action-id A [-- <the passage>]
router-actions.sh sessions board link --address <lab address> --to <lab address> --relation <kind> --reason <why> <source-flags> --action-id A
router-actions.sh sessions board verdict --design <design handle> --verdict approve|revise|stop [--scope <text>|none] <source-flags> --action-id A [-- <words>]
router-actions.sh sessions board cards --design <design handle> --inbox-session <session> --inbox-message <id> --json-file F <source-flags> --action-id A   # F: [{section:"lab:<design>.<n>", claim, consequence, recommendation, alternative, question}, …]; design author only
router-actions.sh sessions board status   # says where the board lives now
A design (--product design, --text-file with ## sections separated by blank lines, --from the open thread whose sessions answer him; --inbox-session/--inbox-message name the Inbox thread the work belongs to, where one line about the publication is filed) is reviewed section by section in thnkr.ing's Lab. Answer his section post with board post --reply-to <his entry> --target <the section address> --intent answer; register your own challenge to an exact passage with --target <passage> --intent challenge. To propose or select a disposition, use --intent disposition --target <current design passage> --disposition-file <JSON object with challenge, version, scope, kind, evidence, nextActor, nextAction, replaces, selected>; the Lab enforces author and decider authority. Place words he said in an Inbox thread at a section with --speaker tejas --his-input <that input id> --intent ask|comment (you stay the author of record); add --inbox-session/--inbox-message so a later answer to that placed post is also filed into his Inbox thread. board verdict records his per-version verdict on a design (approve is refused while a section is contested or has an unanswered ask; the refusal lists them). board cards files the author's section cards (claim, consequence, recommendation, alternative, question) under their sections and one line each into the Inbox thread. board read --address lab:<design> prints the review: each section's state (missing|open|asked|answered|accepted|contested), his entries and the replies, and owed, the sections still waiting on an agent. The board defaults to "lab". Ends: question answered|unanswerable; proposal decided|withdrawn (sealed positions stay hidden from other members until every member posted or the owner or decider reveals); report accepted|retracted; task done|failed (one exclusive claim; the claimer closes); meeting closed. A mention wakes that session once with a notice that owes no reply; nothing else interrupts anyone. It is stored in thnkr.ing's lab journal, so board commands run from a session on the server.

A watch wakes this conversation once, with no model awake meanwhile: when the file or directory changes (a deletion counts), when the command finishes (with its exit code), or at --until, whichever comes first (at most 30 days). One service input watch:<id>:<fired|expired|failed|cancelled> then reaches this session and says what was observed and any gap in observation (a Concierge restart or a sleeping Mac is a recorded gap). It is on this agent's own machine (its runner, when it runs on one); the same --action-id registers nothing twice. A progress reply that says it is waiting for a release names the active watch with --waiting-on-watch <watch-id>. For a specific Concierge repair, --renew --required-commit <full-sha> on /var/lib/slack-concierge-deployment/current wakes only after a successful installed release includes that commit. An unscoped file watch still wakes on any change.

Topics — the Inbox's recognizable conversations. Every mutation takes <source-flags> and --action-id A; --expected-revision N refuses a stale decision.
router-actions.sh sessions topics list <source-flags> [--house discussions|building|everyday|notices] [--state open|background|closed|all] [--query q] [--limit N] [--cursor C]
router-actions.sh sessions topics obligations <source-flags>  # all open requests with owner and age
router-actions.sh sessions topics read <topicId> <source-flags> [--state open|reading|history|deferred|checking]
router-actions.sh sessions topics items <topicId> <source-flags> --kind questions|requests|history [--state STATE] [--cursor C] [--limit N]
router-actions.sh sessions topics detail <topicId> <source-flags> --digest HASH [--part N]
router-actions.sh sessions topics questions-read <source-flags> [--state open|reading|history|deferred|checking] [--cursor C] [--limit N]
router-actions.sh sessions topics resolve <messageId> <source-flags>
router-actions.sh sessions topics message <messageId> <source-flags>  # the words, author, time and attachments of one Inbox message or topic-named request
router-actions.sh sessions topics create <source-flags> --action-id A --title T [--area <areaId> ...] [--from <source-topicId>] [--house discussions|building|everyday|notices] [--summary S] [--root <inputId> ...] [--reason R]
router-actions.sh sessions topics place <topicId> <source-flags> --action-id A --root <conversation-root> [--root ...] [--reason R]
router-actions.sh sessions topics route <topicId> <source-flags> --action-id A --message <exact-human-input-id> [--reason R] [--side-scope "<only the source portion to project>"]
router-actions.sh sessions topics link <relatedTopicId> <source-flags> --action-id A --into <sourceTopicId> --reason R
router-actions.sh sessions topics unlink <relatedTopicId> <source-flags> --action-id A --into <sourceTopicId> --reason R
router-actions.sh sessions topics rename <topicId> <source-flags> --action-id A --reason R -- <title>
router-actions.sh sessions topics summary <topicId> <source-flags> --action-id A -- <current fact, one line>
router-actions.sh sessions topics merge <fromTopicId> <source-flags> --action-id A --into <topicId> --reason R [--correction-source <human input already in the surviving bug-report topic>]
router-actions.sh sessions topics close <topicId> <source-flags> --action-id A --scope <text> -- <reason>
router-actions.sh sessions topics reopen <topicId> <source-flags> --action-id A -- <reason>
router-actions.sh sessions topics pin|unpin <topicId> <source-flags> --action-id A
router-actions.sh sessions topics house <topicId> --house discussions|building|everyday|notices [--reason R] <source-flags> --action-id A
router-actions.sh sessions topics follow|unfollow <topicId> --session <address or concierge:N|mac:N> [--reason R] <source-flags> --action-id A
router-actions.sh sessions topics followers <topicId> <source-flags>
router-actions.sh sessions topics request add <topicId> <source-flags> --action-id A --title T [--source <inputId>[:passage] ...] -- <brief>
router-actions.sh sessions topics request amend <requestId> <source-flags> --action-id A [--title T] [--source ...] -- <what changed and why>
router-actions.sh sessions topics request link <requestId> <source-flags> --action-id A --dispatch <communicationRequestId>
router-actions.sh sessions topics request merge <duplicateRequestId> <source-flags> --action-id A --into <keeperRequestId> -- <why they are the same request (they share a source message in two threads)>
router-actions.sh sessions topics request close <requestId> <source-flags> --action-id A --disposition completed|declined|withdrawn|superseded|failed [--evidence <id> ...] [--human-quote "<his exact withdrawal words>"] -- <reason>
router-actions.sh sessions topics request reopen <requestId> <source-flags> --action-id A -- <reason>
router-actions.sh sessions topics questions <topicId> <source-flags> --action-id A --json-file <file>  # file examples: sessions topics questions --help
router-actions.sh sessions topics question settle <questionId> <source-flags> --action-id A --state answered|declined|withdrawn|superseded|deferred [--answer <inputId>] [--replacement <questionId>] -- <reason>
router-actions.sh sessions topics question restore <questionId> <source-flags> --action-id A --dispatch <erroneous finishing dispatch> --expected-revision N -- <reason>
router-actions.sh sessions topics answer <inputId> <source-flags> --action-id A --json-file <file>
router-actions.sh sessions topics acknowledge <topicId> <source-flags> --action-id A --item <questionId|messageId> [...] --source <inputId>
router-actions.sh sessions topics file <topicId> <source-flags> --action-id A --need <attention entry id> [--reason R]
router-actions.sh sessions topics focus <topicId> <source-flags> --action-id A [--input <inputId> ...] -- <what the router is doing>
router-actions.sh sessions topics release <source-flags> --action-id A [--input <inputId> ...]
router-actions.sh sessions areas list <source-flags> [--query Q] [--limit N] [--cursor C]
router-actions.sh sessions areas suggest <source-flags> --title "New thread title"
router-actions.sh sessions areas create <source-flags> --action-id A --title "Area name" [--summary S]
router-actions.sh sessions areas link|unlink <areaId> <source-flags> --action-id A --thread <topicId> [--reason R]
router-actions.sh sessions areas neighbor|unneighbor <areaId> <source-flags> --action-id A --into <otherAreaId> [--reason R]
router-actions.sh sessions areas rename|summary <areaId> <source-flags> --action-id A --title NAME | --summary TEXT

A topic owns thread roots, the human requests inside them, the questions waiting on Tejas and the router's declared focus. Place a capture before routing or answering it. topics questions takes the reconciliation JSON array (--json-file); topics answer takes {"mappings":[…],"unresolved":[…],"acknowledged":[…]}. Only this Inbox may change topics; a worker session may call topics questions/read for a topic it holds a linked dispatch for. sessions post releases focus for the inputs it covers unless --keep-working.

${questionsFileHelp}

Every command requires one exact source pair:
  --source-input <inputId> --source-run <runId> from this concierge-session-input identity header's input.id and input.runId
  --source-channel <channelId> --source-ts <messageTs> from this input's slack-message-context
Do not mix source pairs. Ordinary replies can omit both flags in a Concierge-launched shell, as described below.
Search returns {results:[{session,evidence}],coverage} for both source forms.
Copy results[i].session.address and returned request IDs exactly. A concierge:<id> is not an address. The service chooses delivery.
Continue the session that owns the surface when search/context establish one unambiguous, messageable live or recently completed owner. Title, project, source and dialogue must show ownership; topical similarity and consultation-only evidence are insufficient. Clarify ambiguous ownership. When no session owns the work or the surface differs, use --provider auto to create a fresh native session and first input. Each local candidate in search and context carries workload: context in use, running or idle, and the open Inbox topics it holds; with --thread (else the topic your work started from), forTopic says whether it already holds that topic. You choose. A new topic is best started fresh with --consult <address>, which gives the new session a pointer to the earlier one to ask for context informationally. The receiving session judges fit: it may hand a request back (failed with --hand-back not-my-subject|too-loaded), and its answer then opens with that and the ready-made fresh command; send it there. A human's explicit session/provider/model/effort choice takes precedence. An addressed ask requires the exact discovered address. A registered project with its own selected default keeps that selection. Codex/Claude require --project from sessions projects; the owner resolves its cwd. ChatGPT takes no development project; its --effort is a ChatGPT thinking level (light, medium, high, extra-high, pro; default pro, ChatGPT's Pro model on Tejas's own subscription) and --file attaches any file. --chatgpt-project selects an exact native ChatGPT project URL or g-p-id, with normal --effort (default pro) and --his-chat support. --gpt refuses ahead of the December 11, 2026 custom GPT retirement, without fallback. Without explicit project selection, an agent's chat goes into the Agents project in his ChatGPT and asks ChatGPT to name missing context; --his-chat marks a chat Tejas asked for himself: his normal ChatGPT chats, at ${DEFAULT_HIS_CHATGPT_THINKING} by default (the top thinking level ChatGPT offers on its newest model), his words only. Its answer returns to you like any reply; Pro can take minutes to an hour. From the Mac, the chat starts on the server, where his signed-in ChatGPT browser runs, and the answer comes back to you here. No provider fallback or Slack publication occurs.
Supply --session-name "Meaningful topic" for that new session. It uses the same canonical title shown in Thinkering.
For a bounded small task that fits one focused agent session, --small-task keeps Automatic choice and admits Google when its current model and allowance are verified. Omit it for broad implementation or uncertain diagnosis. --provider google explicitly starts a Google session.
--outside is an ordinary request whose agent runs outside Concierge: a new Codex session whose turns run as the Codex command line (codex exec) in its own system unit, which Concierge starts and watches but does not drive. A Concierge restart, update or Pause all does not stop it; only Stop on that session does. Everything else is the ordinary request: it names a thread, its answers post there, you are not woken, and its end-of-turn check sends it back if it tries to stop without replying. If it ends without replying when that check could not run (Concierge was down), Concierge asks it once to report back, then records the stall in the thread. Use it for work that changes Concierge itself or must outlive Concierge trouble; never start Codex by hand with a launcher or file watch for this. Its default model is Concierge's Codex default; name another Codex alias with --provider.
--on-runner starts a new Claude Code session whose turns run on a runner machine and reach this owner only over its network entrance (docs/architecture/RUNNERS.md). Use it to check the runner path; a turn waits up to two minutes for a runner to claim it and otherwise fails unstarted.
Use sessions title from an admitted run to name its own session, or another session with --session <address>, including renaming one named badly. A title Tejas set himself is preserved.
Use sessions outcome once per live turn with that input's exact native source pair and a stable action ID. done takes no text; response says what to read, needs_you asks one question, and failed says why. Ask Tejas only for what no agent can do or what a permanent decision reserves for him: needs_you (and a reply's --work-disposition needs_decision) requires --summary "<one line: what he must decide and the result it depends on>" (it opens his phone notice), --only-he-can sign-in|secret|device|ambiguous|approval (ambiguous: readings of his words that lead to different things that cannot be undone), --his-words copied exactly from his message that started the work, and --why-not-answered; permission and design choices without a cited permanent approval rule are refused, because he said "just do as I say and fix or build things if it's not possible. Ask for forgiveness not permission". For approval, add --decision-id and --approval-action; the owner verifies the permanent record and its scope. Do the work, build what is missing, and tell him afterwards. Decide what you can and send him a micro UI done card instead of asking; when he must answer, the question itself (the needs_you text or the needs_decision reply) carries a micro UI, a fenced \`\`\`ui block (a choice is buttons, a sign-in is reconnect, a secret is secret), never a sentence for him to type; read the catalogue first: curl -s --unix-socket /run/thinkering/session-capabilities.sock http://x/micro-ui/catalogue. Concierge warns on a question without a valid one. A reply with --work-disposition completed requires --all-done (everything he asked for was done; when part was not, do it, have it built, or reply failed saying what) and --checked, what you exercised on the real system (his surfaces through your own entrance, test-capture) and what you saw, or --not-checked with why no live check was possible, or, when the reply only answers and you changed nothing, --nothing-changed with what the answer rests on; each is shown with your answer. A not-checked completion stays open for verification; an answer that changed nothing closes on its answer. Do not write unit tests to fill it. A completed reply he need not read (a send that went exactly as he asked) adds --quiet-because "<why he need not read it>": it is still posted in his thread as your words with "Not sent to you: <reason>" under it, and it closes the thread's request, and skips unsolicited reading items and notifications. An explicit notification request still sends the posted answer. A failed or needs_decision reply is never quiet. A turn that answers a message Tejas sent himself cannot end done without --quiet-because "<why he need not read this>": the owner refuses it, and a turn that ends without declaring is recorded as a response so he is told; the reason is shown under your reply. A turn that already answered with sessions post and declared its outcome needs no closing text. A turn opened by another agent's return or request into a thread must post its answer there before declaring; its closing text never shows in the thread, and an unposted one is relayed there by the owner as your reply.
Use sessions thread when one of his captures continues a thread you asked about, instead of opening a new request: name that accepted input and the thread's message ID. Use --detach to return it to its own row when it was not a reply. His own thread replies already carry their link; never thread one of those.
An Inbox request names the thread it works for: sessions ask … --thread <message-id> (the capture, reply or post the work is for). The owner refuses an Inbox ask without it, or naming a message that is not in the Inbox or whose thread is not yet placed, before anything is sent; it records the thread on the request, and its Timeline lists the dispatch, whatever input started the turn that sent it. Every fresh answer or terminal notice for that request posts directly into the thread, without waking the Inbox router. Progress stays quiet. A work final keeps its thread attention filing; an informational final quietly closes its linked request unless the asking human input explicitly requested a result. When you need the answer to act, ask with --return-to-requester; that choice adds a return to your run. A turn that asks or posts for another thread has its closing text kept out of every thread's Conversation; answer each thread with its own post. Use sessions post to answer a thread of your own Inbox deliberately: --thread is the exact message ID the thread is rooted at or continues. The post becomes the thread's reply; your other working output does not. Only the Inbox accepts posts. A post starts no turn and owes no reply.
Use --text-file <path> instead of -- <text> for long prompts. Repeated --file retains exact bytes before dispatch; local paths are never sent to the owner. --capture-id includes retained Inbox source bytes and attachments. Forward only material authorized by the current human request.
Answer a request or a thread with files: repeated --file <path> sends your own bytes, and repeated --attachment <custody-id> forwards an already retained file (a worker's returned image) without downloading it. ask, reply and post all take both. A post, reply or outcome whose \`\`\`ui block fails thnkr.ing's micro UI check is refused with the check's errors and nothing is sent; fix the block and send again. A picture you made for Tejas (a screenshot, a mockup) goes as --file on the reply or post that talks about it, so it shows under your words in his thread; never send only its path. A picture path (png, jpg, jpeg, gif, webp) under the workspace also opens in thnkr.ing's file viewer as a picture. A reply or post carrying at least one file may omit its text. A final reply may omit its body only when that exact request already has a partial --answers-question reply; its closing facts appear under the existing answer. Other replies and posts need text or a file. The owner retains every file before it acknowledges the reply, and a retry with the same action ID and different bytes conflicts rather than sending a second copy.
Use distinct action IDs for distinct asks/replies; retries retain the original source, action ID and payload.
Sessions live on several Concierge instances (sessions peers lists them; mac is Tejas's laptop). sessions search covers every instance by default, from the transcript archive on this instance first — it holds both machines' history and answers whether the peer is on or off — plus the live peer when it answers: a session on a peer carries id <peer>:<n>, address <peer>/session:… and availability {reachable,note}; coverage.peers says which peers answered. sessions ask/context take that address as they take any other, so a session is addressed the same way wherever it runs. Each peer session's availability.state is live (the running peer confirmed it) or archived-only (found in the transcript archive or the peer's last catalogue; the peer did not confirm). When the peer is offline, search still returns its sessions as archived-only, an ask is accepted with status queued_offline and delivered when the peer wakes (its receipt says so; never a hard failure), and context comes from the archived transcript. sessions ask <peer-address> --resurrect keeps the existing archive-copy behavior: it starts a distinct session here from the mirrored transcript. sessions ask <imported-address> --resurrect continues that provider UUID in its original folder on the owning machine, provided the folder and transcript are present there; an unavailable machine refuses the action. Use --peer <instance> only to restrict search/projects to one instance or to create a new session there (sessions ask --peer <instance> --provider … --project <its project>). New work runs here, on the always-on server. A session goes on the Mac for a physical Mac capability, Tejas's explicit Mac request, or a website whose server browser attempt failed. A browser fallback request names --machine-need browser-fallback:<reason>, --server-attempt-url and --server-attempt-failure; the accepting Mac retains that observation and its agent uses an isolated headless browser. No per-use approval from Tejas is needed. A text or email code for a server sign-in stays with the server browser. Only a current direct request from Tejas may use sessions open; ordinary agent browser checks run on the server. Before starting a Mac session for other agent work, search for an existing Mac session that already owns that work and ask it. The laptop sleeps, so work that merely could run there, or whose last session happened to run there, runs here. The request and result destination stay here; the peer session replies with the ordinary sessions reply on its own machine. A named Inbox thread receives that result directly. A final hand-back also returns to the requester; other results return only when you explicitly requested your own return. A peer request cannot use --after-request.
${REQUEST_PROTOCOL}
A live run can answer any delivered request its session still owes. For ordinary replies inside a Concierge-launched turn, omit the source flags to use the shell’s admitted input and run. If the shell has no live pair, use the current message header. For an exact retry after changing turns, supply the original reply source pair explicitly.
--after-request waits for the named request to settle. When it settles without confirmed success (decision needed, or an older request settled unanswered or undetermined), a request you asked before that outcome reached you stays held for your decision: cancel it with sessions cancel, or ask again. A request you ask after seeing that outcome is your decision and is delivered.
--after-settled paces a request without making it depend on the earlier one: it is delivered once each named request settles, whatever the outcome (answered, failed or canceled), or once the run that held it has ended, with or without a final reply; the earlier request stays open for its late answer. Use it to keep only a few of your requests working at once; use --after-request when the later work needs the earlier one to have succeeded.
Use sessions cancel <request-id> to withdraw your own request, for example one you have superseded; a request not yet handed to its recipient is never delivered afterwards, and a worker already holding it is told to stop. A completed cancel of your own still-open ChatGPT request also withdraws its exact answer duty. A request already settled failed stays owed; use sessions answer with a received successor answer and a coverage reason, or repair its original receipt.`;

type Source = { channel_id: string; message_ts: string } | { input_id: string; run_id: string };
export type SessionCommunicationRequest =
  | {operation:'reply-notification';body:{source:Source;action_id:string;request_id:string;event_id:string}}
  | {operation: "commit-identity"; body: {source?:never;session?:string;codexThread?:string}}
  | { operation: "open"; body: { source: Source; action_id: string; url: string; on?: string; browser?: string } }
  | { operation: "move"; body: { source: Source; action_id: string; address: string; project: string } }
  | { operation: "journal-review"; body:any }
  | { operation: "projects"; body: { source: Source; peer?: string } }
  | { operation: "agents"; body: { source: Source } }
  | { operation: "agent-bind"; body: { source: Source; action_id:string; role:string; address:string } }
  | { operation: "peers"; body: { source: Source } }
  | { operation: "usage"; body: { source: Source; by_session?:boolean; period?:'today'|'week' } }
  | { operation: "history-storage"; body: { source: Source; kind:'claude'|'codex'; after?:string; limit?:number } }
  | { operation: "auth-switch"; body: { source: Source; action_id:string; profile_id:string; machine?:'mac' } }
  | { operation: "search"; body: { source: Source; concepts: string[]; limit?: number; peer?: string; thread?: string } }
  | { operation: "context"; body: { source: Source; address: string; thread?: string } }
  | { operation: "ask"; body: { source: Source; action_id: string; address?: string; role?:string; provider?: string; purpose?:'research'|'design-critique'|'design-review';providerReason?:string; implementation?:boolean; smallTask?:boolean; codexNativeTestFaultDeadlineMs?:number; effort?:string; escalationReason?:string; project?:string; title?: string; text: string; after?: string[]; pace?: string[]; summary?: string; answer_view?: 'summary'|'full'; requirements?:string[]; requirements_why?:string; return_to_requester?:boolean; for_task?:string; under_request?:string; recovery_of?:string; correction_of?:string; resume_source?:{input_id:string;run_id:string}; files?:{name:string;contentType:string;base64:string}[];captureId?:string;requestedEffect?:'informational'|'work'; certain?:string; peer?: string; machine_need?: string; consult?: string; resurrect?: boolean;saved?:{kind:'scheduled'|'banked';atMs?:number;expiresAtMs?:number;repeatEveryMs?:number;daily?:{time:string;timeZone:string};quietOnly?:boolean} } }
  | {operation:'edit-reason';body:{source:Source;action_id:string;reason:string}}
  | {operation:'refusal-resolve';body:{source:Source;action_id:string;refusal_input_id:string;resolution:string;text:string;challenge_request?:string}}
  | {operation:'codex-maintenance';body:{source:Source;action_id:string;required_commit:string;resume_operation?:string}}
  | { operation: "note"; body: { source: Source; action_id:string; captureId?:string; messageId?:string; summary?:string; addTo?:string; person?:string; journal?:"entry"|"checkin" } }
  | { operation: "title"; body: { source: Source; action_id:string; title:string; address?:string } }
  | { operation: "post"; body: { source: Source; action_id:string; thread:string; text:string; topic?:string; promise_request?:string; keep_working?:boolean; notify?:boolean; attachments?:string[]; files?:{name:string;contentType:string;base64:string}[] } }
  | { operation: "outcome"; body: { source: Source; action_id:string; outcome:'done'|'response'|'needs_you'|'failed'; text?:string; quiet_because?:string; summary?:string; his_words?:string; why_not_answered?:string; only_he_can?:string; todo?:string; decision_id?:string; approval_action?:string } }
  | { operation: "answer"; body: { source: Source; action_id:string; obligation_id:string; answer_event_id:string; handling:'used'|'context_supplied'|'scoped'|'superseded'; reason?:string; follow_up_request_id?:string; successor_request_id?:string; read_receipt_id?:string } }
  | { operation: "legacy-link"; body: { source: Source; action_id:string; request_id:string; for_task:string; provider:'chatgpt'|'other'; reason:string } }
  | { operation: "chatgpt-recover"; body: { source: Source; action_id:string; request_id:string } }
  | { operation: "chatgpt-reconcile"; body: { source: Source; action_id:string; request_id:string } }
  | { operation: "codex-recover"; body: { source: Source; action_id:string; request_id:string; custody_successor?:boolean } }
  | { operation: "attention-withdraw"; body: { source: Source; action_id:string; address:string; need_event_id:string; reason:string } }
  | { operation: "topics"; body: { source: Source; verb: string; action_id?: string; [key: string]: unknown } }
  | { operation: "thread"; body: { source: Source; action_id:string; input_id:string; thread?:string; detach?:boolean } }
  | { operation: "reply"; body: { source: Source; action_id: string; request_id: string; text: string; final: boolean; notify?:boolean; also_main_thread?:boolean; also?: string[]; summary?: string; workDisposition?:'completed'|'failed'|'needs_decision'; attachments?:string[]; files?:{name:string;contentType:string;base64:string}[]; his_words?:string; why_not_answered?:string; only_he_can?:string; todo?:string; decision_id?:string; approval_action?:string; checked?:string; not_checked?:string; nothing_changed?:string; all_done?:boolean; hand_back?:string; quiet_because?:string; before?:string; to_inbox?:boolean; silent?:boolean; mine?:string } }
  | { operation: "get"; body: { source: Source; request_id: string } }
  | { operation: "request-requirements"; body: { source: Source; action_id: string; request_id: string; requirements: string[]; requirements_why?: string } }
  | { operation: "cancel"; body: { source: Source; action_id: string; request_id: string; reason?: string } }
  | { operation: "handoff"; body: { source: Source; verb: 'propose'|'accept'|'withdraw'; address?: string; provider?: string; model?: string; effort?: string; reason?: string; session_name?: string; action_id: string; handoff_id?: string; digest?: string; request_id?: string } }
  | { operation: "obligations"; body: { source: Source; address?: string } }
  | { operation: "mutation-admission"; body: { source: Source } }
  | { operation: "agent-test-scope"; body: { source: Source; address: string; create_input_id: string } }
  | { operation: "watch"; body: { source: Source; verb: 'file'|'command'|'list'|'cancel'|'inspect-pair'|'reconcile-pair'; action_id?: string; until?: string; renew?: boolean; requiredCommit?: string; path?: string; argv?: string[]; cwd?: string; watch_id?: string; runner?: string; old_watch_id?:string; new_watch_id?:string; inspection?:string } }
  | { operation: "keep-working"; body: { source: Source; action_id: string; state: 'on'|'off'; reason: string; address?: string } }
  | { operation: "snooze"; body: { source: Source; action_id: string; until_ms: number; reason: string } }
  | { operation: "drill"; body: { source: Source; action_id: string; verb: 'start'|'end'; minutes?: number; addresses?: string[] } }
  | { operation: "saved"; body: { source: Source; verb:'list'|'start'|'cancel'|'daily'; turn_id?:number; action_id?:string;cursor?:string;time?:string;timeZone?:string } }
  | { operation: "pause"; body: { source: Source; verb:'status'|'all'|'resume'; action_id?:string; session_ids?:string[] } }
  | { operation: "control"; body: { source: Source; verb:'pause'|'continue'|'archive'|'restore'; address:string; action_id:string } }
  | { operation: "codex-test-control"; body: { source: Source; verb:'stop'|'connection-loss'; session_id:string; create_input_id:string; run_id:string; action_id:string } }
  | { operation: "board"; body: { source?: Source; verb: string; [key: string]: unknown } }
  | { operation:'lab-roster'|'lab-participant-change';body:{thread:string;action_id?:string;source?:Source} }
  | { operation:'lab-participants';body:{thread:string;source:{input_id:string;run_id:string};action_id:string;revision:number;add:unknown[];remove:unknown[]} };

class SessionUsageError extends Error {}

const fullUsagePointer = "router-actions.sh sessions --help prints the full reference.";

/** The command words of one synopsis line: what follows "router-actions.sh" up to its first placeholder or flag. */
function synopsisWords(line: string): string[] {
  const words: string[] = [];
  for (const word of line.split(/\s+/).slice(1)) {
    if (!/^[a-z][a-z0-9-]*$/.test(word)) break;
    words.push(word);
  }
  return words;
}

/**
 * Usage scoped to the command the agent actually ran, so a refusal shows its own synopsis
 * instead of the whole reference: the synopsis lines sharing the longest command-word prefix
 * with the arguments, or the list of command names when the first word matches nothing.
 */
export function usageFor(args: string[], reference = usage): string {
  const synopses = reference.split("\n").filter((line) => line.startsWith("router-actions.sh sessions "))
    .map((line) => ({ line, words: synopsisWords(line).slice(1) }));
  let matched: typeof synopses = [];
  for (let depth = 1; depth <= args.length; depth += 1) {
    const prefix = args.slice(0, depth);
    const next = synopses.filter(({ words }) => words.length >= depth && prefix.every((word, index) => words[index] === word));
    if (!next.length) break;
    matched = next;
  }
  if (!matched.length) {
    const commands = [...new Set(synopses.map(({ words }) => words[0]).filter(Boolean))];
    return `Commands: ${commands.join(", ")}\n${fullUsagePointer}`;
  }
  return `${matched.map(({ line }) => line).join("\n")}\n${fullUsagePointer}`;
}

function invalid(detail: string): never {
  throw new SessionUsageError(detail);
}

/** The one exact accepted source every command carries, in either of its two forms. */
function sourceFrom(flags: Map<string, string>): Source {
  const channel = flags.get("--source-channel");
  const timestamp = flags.get("--source-ts");
  const inputId = flags.get("--source-input");
  const runId = flags.get("--source-run");
  if (inputId || runId) {
    if (!inputId || !runId || channel || timestamp) invalid("Use exact --source-input and --source-run together, without Slack source flags.");
    return { input_id: inputId, run_id: runId };
  }
  if (!channel && !timestamp) invalid("Provide this input's exact --source-input/--source-run or --source-channel/--source-ts pair.");
  if (!channel || !/^[CGD][A-Z0-9]+$/.test(channel)) invalid("--source-channel requires this input's exact Slack channel ID.");
  if (!timestamp || !/^\d+\.\d+$/.test(timestamp)) invalid("--source-ts requires this input's exact Slack message timestamp.");
  return { channel_id: channel, message_ts: timestamp };
}

const TOPIC_VERBS = ["list","obligations","read","items","detail","resolve","message","questions-read","create","place","route","link","unlink","rename","summary","merge","close","reopen","pin","unpin","house","follow","unfollow","followers","request","questions","question","answer","acknowledge","focus","release","file","area"];
const TOPIC_REPEATABLE = ["--root","--source","--item","--input","--evidence","--area"];
const TOPIC_SINGLE = ["--source-channel","--source-ts","--source-input","--source-run","--action-id","--title","--summary","--reason","--correction-source","--side-scope",
  "--into","--from","--thread","--scope","--dispatch","--disposition","--human-quote","--json-file","--state","--answer","--replacement","--limit","--cursor","--query","--expected-revision","--need","--kind","--part","--digest","--message","--house","--session"];
/** `sessions topics <verb> …`: parsed here, dispatched as one operation to the coordinator. */
function parseTopicsArgs(args: string[]): SessionCommunicationRequest {
  const separator = args.indexOf("--");
  const options = separator < 0 ? [...args] : args.slice(0, separator);
  const content = separator < 0 ? [] : args.slice(separator + 1);
  const head = options.shift();
  if (!head || !TOPIC_VERBS.includes(head)) invalid(`Choose a topics command: ${TOPIC_VERBS.join(", ")}.`);
  let verb = head!;
  if (head === "request") {
    const sub = options.shift();
    if (!sub || !["add","amend","link","merge","close","reopen"].includes(sub)) invalid("topics request takes add, amend, link, merge, close or reopen.");
    verb = `request.${sub}`;
  }
  if (head === "question") {
    const sub = options.shift();
    if (!sub || !["settle","restore"].includes(sub)) invalid("topics question takes settle or restore.");
    verb = `question.${sub}`;
  }
  if(head==='area'){
    const sub=options.shift();
    if(!sub||!["list","suggest","create","rename","summary","link","unlink","neighbor","unneighbor"].includes(sub))
      invalid('areas takes list, suggest, create, rename, summary, link, unlink, neighbor or unneighbor.');
    verb=`area.${sub}`;
  }
  const identified = !["list","obligations","create","release","questions-read","area.list","area.suggest","area.create"].includes(verb);
  let identity: string | undefined;
  if (identified) {
    identity = options.shift();
    if (!identity?.trim() || identity.startsWith("--")) invalid(`topics ${verb.replace(".", " ")} requires its exact id.`);
  }
  const flags = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  while (options.length) {
    const flag = options.shift()!;
    if (!TOPIC_REPEATABLE.includes(flag) && !TOPIC_SINGLE.includes(flag)) invalid(`Unexpected option or positional argument: ${flag}`);
    const value = options.shift();
    if (value === undefined || !value.trim() || value.startsWith("--")) invalid(`${flag} requires a value.`);
    if (TOPIC_REPEATABLE.includes(flag)) repeated.set(flag, [...(repeated.get(flag) ?? []), value]);
    else {
      if (flags.has(flag)) invalid(`Repeated ${flag} option.`);
      flags.set(flag, value);
    }
  }
  const source = sourceFrom(flags);
  const mutating = !["list","obligations","read","items","detail","resolve","message","questions-read","followers","area.list","area.suggest"].includes(verb);
  if ((verb === "follow" || verb === "unfollow") && !flags.has("--session")) invalid(`topics ${verb} requires --session <address or canonical session ID>.`);
  const actionId = flags.get("--action-id");
  if (mutating && !actionId) invalid(`topics ${verb.replace(".", " ")} requires an explicit stable --action-id.`);
  const takesText = ["rename","summary","close","reopen","request.add","request.amend","request.merge","request.close","request.reopen","question.settle","question.restore","focus"].includes(verb);
  if (takesText && (separator < 0 || content.length !== 1 || !content[0]!.trim())) invalid(`topics ${verb.replace(".", " ")} requires exactly one nonempty text argument after --.`);
  if (!takesText && separator >= 0) invalid(`topics ${verb.replace(".", " ")} does not accept text after --.`);
  const body: Record<string, unknown> = { source, verb, ...(actionId ? { action_id: actionId } : {}) };
  const copy = (flag: string, field: string) => { if (flags.has(flag)) body[field] = flags.get(flag); };
  copy("--reason", "reason"); copy("--title", "title"); copy("--into", "into"); copy("--scope", "scope");
  copy("--correction-source","correction_source_id"); copy("--side-scope","side_scope");
  if(verb==='create'&&flags.has('--from'))body.parent_topic_id=flags.get('--from');
  if((verb==='link'||verb==='unlink')&&flags.has('--into'))body.parent_topic_id=flags.get('--into');
  copy("--thread", "topic_id");
  copy("--dispatch", "dispatch"); copy("--disposition", "disposition"); copy("--human-quote", "human_quote"); copy("--state", "state");
  copy("--answer", "answer"); copy("--replacement", "replacement"); copy("--query", "query"); copy("--cursor", "cursor"); copy("--need", "need");
  copy("--kind","kind");
  copy("--house","house");
  copy("--session","session");
  copy("--message","message_id");
  copy("--digest","digest");
  if(flags.has('--part')){
    if(!/^\d+$/.test(flags.get('--part')!))invalid('--part requires a nonnegative integer.');
    body.part=Number(flags.get('--part'));
  }
  if (flags.has("--summary")) body.summary = flags.get("--summary");
  if (flags.has("--limit")) {
    if (!/^[1-9]\d*$/.test(flags.get("--limit")!)) invalid("--limit requires a positive integer.");
    body.limit = Number(flags.get("--limit"));
  }
  if (flags.has("--expected-revision")) {
    if (!/^\d+$/.test(flags.get("--expected-revision")!)) invalid("--expected-revision requires a whole number.");
    body.expected_revision = Number(flags.get("--expected-revision"));
  }
  if (repeated.has("--root")) body.roots = repeated.get("--root");
  if (repeated.has("--area")) body.area_ids = repeated.get("--area");
  if (repeated.has("--source")) body.sources = repeated.get("--source");
  if (repeated.has("--item")) body.items = repeated.get("--item");
  if (repeated.has("--input")) body.inputs = repeated.get("--input");
  if (repeated.has("--evidence")) body.evidence = repeated.get("--evidence");
  if (verb === "acknowledge") {
    const sources = repeated.get("--source");
    if (!sources || sources.length !== 1) invalid("topics acknowledge requires one --source naming the message he acknowledged with.");
    body.source_input = sources[0];
    delete body.sources;
  }
  if (verb === "questions" || verb === "answer") {
    const path = flags.get("--json-file");
    if (!path) invalid(`topics ${verb} requires --json-file with its reconciliation JSON.`);
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(path, "utf8")); }
    catch (error) { invalid(`--json-file could not be read as JSON: ${error instanceof Error ? error.message : String(error)}`); }
    if (verb === "questions") {
      if (!Array.isArray(parsed) || parsed.length === 0) invalid("topics questions expects a nonempty JSON array of question declarations.");
      for (const [index, item] of parsed.entries()) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          invalid(`--json-file entry ${index + 1} must be a JSON object.`);
        }
        if (typeof item.decision !== "string" || !item.decision.trim()) {
          invalid(`--json-file entry ${index + 1} needs a nonblank top-level "decision" string containing the question or reading title. See sessions topics questions --help.`);
        }
      }
      body.questions = parsed;
    } else {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid("topics answer expects a JSON object with mappings.");
      body.answer = parsed;
    }
  }
  if (identity) {
    if (verb === "resolve" || verb === "message") body.message_id = identity;
    // `request add` opens a request inside a topic; the other request verbs name the request.
    else if (verb.startsWith("request.") && verb !== "request.add") body.request_id = identity;
    else if (verb.startsWith("question.")) body.question_id = identity;
    else if (verb === "answer") body.input_id = identity;
    else if(verb.startsWith('area.'))body.area_id=identity;
    else body.topic_id = identity;
  }
  if(verb.startsWith('area.')){
    if(flags.has('--title'))body.name=flags.get('--title');
    if(verb==='area.suggest')body.title=flags.get('--title');
    if(verb==='area.neighbor'||verb==='area.unneighbor')body.other_area_id=flags.get('--into');
  }
  if (takesText) {
    const value = content[0]!;
    if (verb === "rename") body.title = value;
    else if (verb === "summary" || verb === "focus") body.summary = value;
    else if (verb === "request.add") body.brief = value;
    else body.reason = value;
  }
  return { operation: "topics", body: body as { source: Source; verb: string } } as SessionCommunicationRequest;
}

const BOARD_VERBS=['read','thread','post','claim','reveal','close','product','cite','link','verdict','cards','status','sweep'];
const BOARD_SINGLE=['--source-input','--source-run','--source-channel','--source-ts','--action-id','--thread','--reply-to','--kind','--title','--blind','--decider','--end','--outcome','--text-file','--product','--supersedes','--medium','--address','--to','--relation','--reason','--target','--intent','--disposition-file','--speaker','--his-input','--inbox-session','--inbox-message','--design','--verdict','--scope','--json-file'];
const BOARD_REPEATED=['--mention','--member','--from','--response-target'];
function parseLabRosterArgs(verb:string,args:string[]):SessionCommunicationRequest {
  const allowed=verb==='roster'?['--thread','--source-input','--source-run']:verb==='participant-change'?['--thread','--action-id','--source-input','--source-run']:
    ['--thread','--revision','--json-file','--source-input','--source-run','--action-id'];
  const flags=new Map<string,string>();
  while(args.length){const flag=args.shift()!,value=args.shift();
    if(!allowed.includes(flag)||flags.has(flag)||!value?.trim()||value.startsWith('--'))invalid(`Invalid ${verb} option ${flag}.`);
    flags.set(flag,value);
  }
  const thread=flags.get('--thread')?.replace(/^lab:/,'');if(!thread)invalid(`${verb} needs --thread.`);
  const readSource=flags.has('--source-input')||flags.has('--source-run')?sourceFrom(flags):undefined;
  if(verb==='roster')return {operation:'lab-roster',body:{thread,...(readSource?{source:readSource}:{})}};
  const action_id=flags.get('--action-id');if(!action_id)invalid(`${verb} needs --action-id.`);
  if(verb==='participant-change')return {operation:'lab-participant-change',body:{thread,action_id,...(readSource?{source:readSource}:{})}};
  const source=sourceFrom(flags);if(!('input_id' in source))invalid('Lab participants needs an exact native source input and run.');
  const revision=Number(flags.get('--revision'));if(!Number.isSafeInteger(revision)||revision<1)invalid('Lab participants needs a positive --revision.');
  const file=flags.get('--json-file');if(!file)invalid('Lab participants needs --json-file containing add and remove arrays.');
  let parsed:any;try{parsed=JSON.parse(readFileSync(file,'utf8'));}catch(error){invalid(`--json-file is not JSON: ${error instanceof Error?error.message:String(error)}`);}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||Object.keys(parsed).some(key=>!['add','remove'].includes(key))||!Array.isArray(parsed.add)||!Array.isArray(parsed.remove))invalid('--json-file must contain only add and remove arrays.');
  return {operation:'lab-participants',body:{thread,source,action_id,revision,add:parsed.add,remove:parsed.remove}};
}
/** `sessions board <verb> [<board>] …`: the Commons board (docs/plans/2026-10-08-commons-board.md). */
function parseBoardArgs(args: string[]): SessionCommunicationRequest {
  const verb=args.shift();
  if(verb&&['roster','participants','participant-change'].includes(verb))return parseLabRosterArgs(verb,args);
  if(!verb||!BOARD_VERBS.includes(verb))invalid(`board takes ${BOARD_VERBS.join(', ')}.`);
  const separator=args.indexOf('--');
  const options=separator<0?[...args]:args.slice(0,separator);
  const content=separator<0?[]:args.slice(separator+1);
  const board=options[0]&&!options[0].startsWith('--')?options.shift():undefined;
  const flags=new Map<string,string>(),repeated=new Map<string,string[]>();
  let sealed=false,all=false;
  while(options.length) {
    const flag=options.shift()!;
    if(flag==='--sealed'){sealed=true;continue;}
    if(flag==='--all'){all=true;continue;}
    const value=options.shift();
    if(!BOARD_SINGLE.includes(flag)&&!BOARD_REPEATED.includes(flag))invalid(`Unexpected board option ${flag}.`);
    if(value===undefined||!value.trim()||value.startsWith('--'))invalid(`${flag} requires a value.`);
    if(BOARD_REPEATED.includes(flag))repeated.set(flag,[...(repeated.get(flag)??[]),value]);
    else {if(flags.has(flag))invalid(`Repeated ${flag}.`);flags.set(flag,value);}
  }
  const supervisor=verb==='status'||verb==='sweep';
  const hasSource=['--source-input','--source-run','--source-channel','--source-ts'].some(flag=>flags.has(flag));
  const source=supervisor&&!hasSource?undefined:sourceFrom(flags);
  const textFile=flags.get('--text-file');
  if(textFile&&separator>=0)invalid('Choose --text-file or text after --.');
  const text=textFile?readFileSync(textFile,'utf8'):content.join(' ');
  const writes=!supervisor&&verb!=='read';
  if(writes&&!flags.get('--action-id'))invalid(`board ${verb} needs a stable --action-id.`);
  if(['post','claim','reveal','close'].includes(verb)&&!flags.get('--thread'))invalid(`board ${verb} needs --thread <thread id>.`);
  if(verb==='product'&&(!flags.get('--product')||!flags.get('--title')||!repeated.get('--from')))invalid('board product needs --product finding|decision|skill|design, --title and at least one --from.');
  if(verb==='link'&&(!flags.get('--address')||!flags.get('--to')||!flags.get('--relation')||!flags.get('--reason')))invalid('board link needs --address, --to, --relation and --reason.');
  if(verb==='thread'&&(!flags.get('--kind')||!flags.get('--title')))invalid('board thread needs --kind question|proposal|report|task|meeting and --title.');
  if(flags.has('--blind')&&verb!=='thread')invalid('--blind is only for board thread.');
  if(verb==='close'&&(!flags.get('--end')||!flags.get('--outcome')))invalid('board close needs --end and --outcome (where the result went).');
  if(flags.has('--reply-to')&&verb!=='post')invalid('--reply-to is only for board post.');
  if(['--target','--intent','--speaker','--his-input'].some(flag=>flags.has(flag))&&verb!=='post')invalid('--target, --intent, --speaker and --his-input are only for board post.');
  if(flags.has('--speaker')&&(flags.get('--speaker')!=='tejas'||!flags.has('--his-input')||!flags.has('--target')))invalid('Placing his words needs --speaker tejas, --his-input <his Inbox input id> and --target <section address>.');
  const inboxAllowed=(verb==='product'&&flags.get('--product')==='design')||(verb==='post'&&flags.has('--speaker'))||verb==='cards';
  if((flags.has('--inbox-session')||flags.has('--inbox-message'))&&(!inboxAllowed||!flags.has('--inbox-session')||!flags.has('--inbox-message')))invalid('--inbox-session and --inbox-message go together, on board product --product design, board post --speaker tejas, or board cards.');
  if(verb==='verdict'&&(!flags.get('--design')||!['approve','revise','stop'].includes(flags.get('--verdict')??'')))invalid('board verdict needs --design <design handle> and --verdict approve|revise|stop.');
  if(verb==='cards'&&(!flags.get('--design')||!flags.has('--inbox-session')||!flags.has('--inbox-message')||!flags.get('--json-file')))invalid('board cards needs --design <design handle>, --inbox-session, --inbox-message and --json-file F.');
  if(flags.has('--json-file')&&verb!=='cards')invalid('--json-file is only for board cards.');
  if(flags.has('--disposition-file')&&(verb!=='post'||flags.get('--intent')!=='disposition'))invalid('--disposition-file requires board post --intent disposition.');
  if(verb==='post'&&flags.get('--intent')==='disposition'&&!flags.has('--disposition-file'))invalid('A disposition post needs --disposition-file with challenge, version, scope, kind, evidence, nextActor, nextAction, replaces and selected.');
  if((flags.has('--design')||flags.has('--verdict')||flags.has('--scope'))&&!['verdict','cards'].includes(verb))invalid('--design, --verdict and --scope are for board verdict and board cards.');
  const body:Record<string,unknown>={verb,...(source?{source}:{}),...(board?{board}:{}),...(text?{text}:{}),...(sealed?{sealed}:{}),...(all?{all}:{})};
  const names:Record<string,string>={'--action-id':'action_id','--thread':'thread','--reply-to':'reply_to','--kind':'kind','--title':'title','--blind':'blind','--decider':'decider','--end':'end','--outcome':'outcome','--product':'product','--supersedes':'supersedes','--medium':'medium','--address':'address','--to':'to','--relation':'relation','--reason':'reason','--target':'target','--intent':'intent','--speaker':'speaker','--his-input':'his_input','--inbox-session':'inbox_session','--inbox-message':'inbox_message','--design':'design','--verdict':'verdict','--scope':'scope'};
  for(const [flag,key] of Object.entries(names))if(flags.has(flag))body[key]=flags.get(flag);
  if(repeated.get('--mention'))body.mentions=repeated.get('--mention');
  if(repeated.get('--response-target')){if(verb!=='post')invalid('--response-target is only for board post.');body.responseTargets=repeated.get('--response-target');}
  if(repeated.get('--member'))body.members=repeated.get('--member');
  if(repeated.get('--from'))body.from=repeated.get('--from');
  if(flags.has('--json-file')) {
    let parsed:unknown;
    try {parsed=JSON.parse(readFileSync(flags.get('--json-file')!,'utf8'));} catch(error) {invalid(`--json-file is not JSON: ${error instanceof Error?error.message:String(error)}`);}
    const cards=Array.isArray(parsed)?parsed:(parsed as {cards?:unknown})?.cards;
    if(!Array.isArray(cards)||!cards.length)invalid('--json-file holds a JSON array of cards, or {"cards":[…]}, each {section, claim, consequence, recommendation, alternative, question}.');
    body.cards=cards;
  }
  if(flags.has('--disposition-file')) {
    try {body.disposition=JSON.parse(readFileSync(flags.get('--disposition-file')!,'utf8'));}
    catch(error) {invalid(`--disposition-file is not JSON: ${error instanceof Error?error.message:String(error)}`);}
  }
  return {operation:'board',body} as SessionCommunicationRequest;
}

export function parseRouterSessionsArgs(argv: string[], environment: NodeJS.ProcessEnv = {}): SessionCommunicationRequest {
  const [first, ...args] = argv;
  if(first==='reply'&&args.includes('--reconcile-notification')){
    const requestId=args.shift(),flags=new Map<string,string>();
    if(!requestId||requestId.startsWith('--'))invalid('Notification reconciliation needs the exact request ID.');
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--action-id','--reconcile-notification'].includes(flag)
        ||!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`Invalid notification reconciliation option ${flag}.`);
      flags.set(flag,value);
    }
    if(!flags.get('--action-id')||!flags.get('--reconcile-notification'))invalid('Notification reconciliation needs an accepted final event and stable action ID.');
    return {operation:'reply-notification',body:{source:sourceFrom(flags),action_id:flags.get('--action-id')!,request_id:requestId!,event_id:flags.get('--reconcile-notification')!}};
  }
  if(first==='journal-review'){
    const flags=new Map<string,string>();
    for(let i=0;i<args.length;i+=2){
      if(!["--source-input","--source-run","--action-id","--review-file"].includes(args[i]!)||!args[i+1]||flags.has(args[i]!))invalid("journal-review needs source flags, action ID and review-file.");
      flags.set(args[i]!,args[i+1]!);
    }
    for(const key of ["--source-input","--source-run","--action-id","--review-file"])if(!flags.get(key))invalid(`Missing ${key}`);
    return {operation:"journal-review",body:{source:{input_id:flags.get("--source-input"),run_id:flags.get("--source-run")},action_id:flags.get("--action-id"),review:JSON.parse(readFileSync(flags.get("--review-file")!,"utf8"))}};
  }
  if(first==='commit-identity'){
    const [session,codexThread,...extra]=args;
    if(extra.length||!session)invalid('commit-identity needs a session or - and optional Codex thread.');
    return {operation:'commit-identity',body:{...(session==='-'?{}:{session}),...(codexThread?{codexThread}:{})}};
  }

  if(first==='chatgpt-recover'){
    const requestId=args.shift();
    if(!requestId||requestId.startsWith('--'))invalid('chatgpt-recover needs the exact original request ID.');
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id'].includes(flag)
        ||!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`Invalid or repeated chatgpt-recover option ${flag}.`);
      flags.set(flag,value);
    }
    if(!flags.get('--action-id'))invalid('chatgpt-recover needs a stable --action-id.');
    return {operation:'chatgpt-recover',body:{source:sourceFrom(flags),action_id:flags.get('--action-id')!,request_id:requestId}};
  }
  if(first==='chatgpt-reconcile'){
    const requestId=args.shift();
    if(!requestId||requestId.startsWith('--'))invalid('chatgpt-reconcile needs the exact original request ID.');
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id'].includes(flag)
        ||!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`Invalid or repeated chatgpt-reconcile option ${flag}.`);
      flags.set(flag,value);
    }
    if(!flags.get('--action-id'))invalid('chatgpt-reconcile needs a stable --action-id.');
    return {operation:'chatgpt-reconcile',body:{source:sourceFrom(flags),action_id:flags.get('--action-id')!,request_id:requestId}};
  }
  if(first==='codex-recover'){
    const requestId=args.shift();
    if(!requestId||requestId.startsWith('--'))invalid('codex-recover needs the exact original work request ID.');
    const flags=new Map<string,string>();let custodySuccessor=false;
    while(args.length){const flag=args.shift()!;
      if(flag==='--custody-successor'){if(custodySuccessor)invalid('Repeated custody-successor mode.');custodySuccessor=true;continue;}
      const value=args.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id'].includes(flag)
        ||!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`Invalid or repeated codex-recover option ${flag}.`);
      flags.set(flag,value);
    }
    if(!flags.get('--action-id'))invalid('codex-recover needs a stable --action-id.');
    return {operation:'codex-recover',body:{source:sourceFrom(flags),action_id:flags.get('--action-id')!,request_id:requestId,
      ...(custodySuccessor?{custody_successor:true}:{})}};
  }
  if(first==='codex-test'){
    const verb=args.shift(),session_id=args.shift();
    if((verb!=='stop'&&verb!=='connection-loss')||!/^concierge:[1-9]\d*$/.test(session_id??''))
      invalid('codex-test needs stop or connection-loss and an exact concierge:<session-id> target.');
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--action-id','--create','--run'].includes(flag)||!value?.trim()||value.startsWith('--')||flags.has(flag))
        invalid(`Invalid or repeated codex-test option ${flag}.`);
      flags.set(flag,value);
    }
    const source=sourceFrom(flags);
    if(!('input_id' in source)||!/^request:[0-9a-f-]{36}$/i.test(flags.get('--create')??'')||!flags.get('--run')||!flags.get('--action-id'))
      invalid('codex-test needs exact source input/run, --create request:<uuid>, --run native-run-id and stable --action-id.');
    return {operation:'codex-test-control',body:{source,verb,session_id,create_input_id:flags.get('--create')!,run_id:flags.get('--run')!,action_id:flags.get('--action-id')!}};
  }
  if(first==='legacy-link'){
    const requestId=args.shift();
    if(!requestId||requestId.startsWith('--'))invalid('legacy-link needs the exact historical request ID.');
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id','--for-task','--provider','--reason'].includes(flag)
        ||!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`Invalid or repeated legacy-link option ${flag}.`);
      flags.set(flag,value);
    }
    const actionId=flags.get('--action-id'),task=flags.get('--for-task'),provider=flags.get('--provider'),reason=flags.get('--reason');
    if(!actionId||!task||!reason||!['chatgpt','other'].includes(provider??''))
      invalid('legacy-link needs --action-id, --for-task, --provider chatgpt|other, and inspected --reason.');
    return {operation:'legacy-link',body:{source:sourceFrom(flags),action_id:actionId,request_id:requestId,
      for_task:task,provider:provider as 'chatgpt'|'other',reason}};
  }
  if(first==='attention'){
    const verb=args.shift(),address=args.shift();
    if(verb!=='withdraw'||!address?.trim()||address.startsWith('--'))invalid('attention withdraw requires a discovered session address.');
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id','--need','--reason'].includes(flag)
        ||!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`Invalid or repeated attention option ${flag}.`);
      flags.set(flag,value);
    }
    const actionId=flags.get('--action-id'),needEventId=flags.get('--need'),reason=flags.get('--reason');
    if(!actionId||!needEventId||!reason)invalid('attention withdraw needs --action-id, --need and --reason.');
    return {operation:'attention-withdraw',body:{source:sourceFrom(flags),action_id:actionId,address,need_event_id:needEventId,reason}};
  }
  if(first==='control'){
    const verb=args.shift(),address=args.shift();
    if(!['pause','continue','archive','restore'].includes(verb??'')||!address?.startsWith('session:'))invalid('control needs pause, continue, archive or restore and an exact discovered local session address.');
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--action-id'].includes(flag)||!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`Invalid or repeated control option ${flag}.`);
      flags.set(flag,value);
    }
    if(!flags.has('--action-id'))invalid('Session control needs --action-id.');
    return {operation:'control',body:{source:sourceFrom(flags),verb:verb as 'pause'|'continue'|'archive'|'restore',address,action_id:flags.get('--action-id')!}};
  }
  if(first==='pause'){
    const verb=args.shift();
    if(verb!=='status'&&verb!=='all'&&verb!=='resume')invalid('pause takes status, all or resume.');
    const flags=new Map<string,string>(),sessionIds:string[]=[];
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id','--session'].includes(flag)
        ||!value?.trim())invalid('Invalid pause option.');
      if(flag==='--session')sessionIds.push(value);
      else {if(flags.has(flag))invalid(`Repeated ${flag}.`);flags.set(flag,value);}
    }
    if(verb==='status'&&(flags.has('--action-id')||sessionIds.length))invalid('Pause status is read only.');
    if(verb==='all'&&sessionIds.length)invalid('Pause all cannot select sessions.');
    if(verb!=='status'&&!flags.has('--action-id'))invalid('Pause and resume need --action-id.');
    if(sessionIds.length>200||sessionIds.some(id=>!(/^[a-z][a-z0-9-]*:[1-9][0-9]*$/.test(id))))invalid('Choose up to 200 exact session IDs.');
    return {operation:'pause',body:{source:sourceFrom(flags),verb,
      ...(flags.has('--action-id')?{action_id:flags.get('--action-id')}:{}),
      ...(sessionIds.length?{session_ids:sessionIds}:{})}};
  }
  if (first === 'agent-test-scope') {
    const address=args.shift();
    if(!address||!/^concierge:[1-9][0-9]*$/.test(address))invalid('agent-test-scope needs the exact concierge:<id> test session.');
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!;
      if(!['--create-input','--source-input','--source-run'].includes(flag))invalid(`Unexpected agent-test-scope option ${flag}.`);
      const value=args.shift();
      if(!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`${flag} needs one nonempty value.`);
      flags.set(flag,value);
    }
    const createInput=flags.get('--create-input');
    if(!createInput||!/^request:[0-9a-f-]{36}$/i.test(createInput))invalid('agent-test-scope needs --create-input request:<uuid>.');
    const source=sourceFrom(flags);
    return {operation:'agent-test-scope',body:{source,address,create_input_id:createInput}};
  }
  if (first === 'mutation-admission') {
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!;
      if(!['--source-input','--source-run'].includes(flag))invalid(`Unexpected mutation-admission option ${flag}.`);
      const value=args.shift();
      if(!value?.trim()||value.startsWith('--')||flags.has(flag))invalid(`${flag} needs one nonempty value.`);
      flags.set(flag,value);
    }
    const source=sourceFrom(flags);
    return {operation:'mutation-admission',body:{source}};
  }
  if (first === 'handoff' || first === 'obligations') {
    const verb = first === 'handoff' && (args[0] === 'accept' || args[0] === 'withdraw')
      ? args.shift() as 'accept'|'withdraw' : 'propose';
    const identity = args[0] && !args[0]!.startsWith('--') ? args.shift() : undefined;
    if (first === 'handoff' && !identity) invalid(`handoff ${verb} requires ${verb === 'propose' ? 'the predecessor address' : 'the handoff ID'}.`);
    const flags = new Map<string, string>();
    const allowed = first === 'obligations' ? [] : verb === 'propose'
      ? ['--action-id','--provider','--model','--effort','--reason','--session-name','--request']
      : verb === 'accept' ? ['--action-id','--digest'] : ['--action-id'];
    while (args.length) {
      const flag = args.shift()!;
      if (![...allowed,'--source-input','--source-run','--source-channel','--source-ts'].includes(flag))
        invalid(`Unexpected ${first} option ${flag}.`);
      const value = args.shift();
      if (!value?.trim() || value.startsWith('--') || flags.has(flag)) invalid(`${flag} needs one nonempty value.`);
      flags.set(flag, value);
    }
    const source = sourceFrom(flags);
    if (first === 'obligations') return {operation:'obligations',body:{source,...(identity?{address:identity}:{})}};
    const actionId = flags.get('--action-id');
    if (!actionId) invalid(`handoff ${verb} requires a stable --action-id.`);
    if (verb === 'propose') {
      const provider = flags.get('--provider'), reason = flags.get('--reason');
      if (!provider || !parseProviderSelector(provider)) invalid('handoff requires --provider with a coding provider alias; ChatGPT cannot acknowledge a handoff.');
      if (!reason) invalid('handoff requires --reason explaining the provider change.');
      const effort = flags.get('--effort');
      if (effort && provider !== 'chatgpt' && !normalizeReasoningEffort(effort)) invalid('Invalid reasoning effort.');
      if (effort && provider === 'chatgpt' && !chatgptThinkingLevel(effort)) invalid(`ChatGPT --effort is one of ${CHATGPT_THINKING_LEVELS.join(', ')}.`);
      const sessionName = flags.get('--session-name');
      if (sessionName && sessionName.length > 120) invalid('--session-name must contain 1–120 characters.');
      return {operation:'handoff',body:{source,verb,address:identity!,provider,reason,action_id:actionId,
        ...(flags.has('--request')?{request_id:flags.get('--request')}:{}),
        ...(flags.has('--model')?{model:flags.get('--model')}:{}),...(effort?{effort}:{}),
        ...(sessionName?{session_name:sessionName}:{})}};
    }
    if (verb === 'accept') {
      const digest = flags.get('--digest');
      if (!digest || !/^[0-9a-f]{64}$/.test(digest)) invalid('handoff accept requires --digest with the exact 64-character inventory sha256.');
      return {operation:'handoff',body:{source,verb,handoff_id:identity!,digest,action_id:actionId}};
    }
    return {operation:'handoff',body:{source,verb,handoff_id:identity!,action_id:actionId}};
  }
  if(first==='keep-working') {
    // sessions keep-working on|off [<session address>] --reason "<why>" <source-flags> --action-id A
    const state=args.shift();
    if(state!=='on'&&state!=='off')invalid('keep-working takes on or off.');
    const address=args[0]?.startsWith('session:')?args.shift():undefined;
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-channel','--source-ts','--source-input','--source-run','--action-id','--reason'].includes(flag)||!value?.trim()||flags.has(flag))invalid('Invalid keep-working option.');
      flags.set(flag,value);
    }
    const actionId=flags.get('--action-id'),reason=flags.get('--reason');
    if(!actionId)invalid('keep-working needs --action-id.');
    if(!reason)invalid('keep-working needs --reason.');
    return {operation:'keep-working',body:{source:sourceFrom(flags),action_id:actionId!,state:state as 'on'|'off',reason:reason!,...(address?{address}:{})}};
  }
  if(first==='snooze') {
    // sessions snooze --until <ISO time> --reason "<why it can wait>" <source-flags> --action-id A
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-channel','--source-ts','--source-input','--source-run','--action-id','--until','--reason'].includes(flag)||!value?.trim()||flags.has(flag))invalid('Invalid snooze option.');
      flags.set(flag,value);
    }
    const source=sourceFrom(flags),actionId=flags.get('--action-id'),untilMs=Date.parse(flags.get('--until')??'');
    if(!actionId)invalid('Snooze needs --action-id.');
    if(!Number.isFinite(untilMs))invalid('Snooze needs --until as an ISO time.');
    if(!flags.get('--reason'))invalid('Snooze needs --reason: why this work can wait.');
    return {operation:'snooze',body:{source,action_id:actionId!,until_ms:untilMs,reason:flags.get('--reason')!}};
  }
  if(first==='drill') {
    // sessions drill claude-signin-outage --minutes N [--session <address> ...] <source-flags> --action-id A | sessions drill end ...
    const kind=args.shift();
    if(kind!=='claude-signin-outage'&&kind!=='end')invalid('drill takes claude-signin-outage or end.');
    const flags=new Map<string,string>(),addresses:string[]=[];
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-channel','--source-ts','--source-input','--source-run','--action-id','--minutes','--session'].includes(flag)||!value?.trim()||flag!=='--session'&&flags.has(flag))invalid('Invalid drill option.');
      if(flag==='--session')addresses.push(value!);else flags.set(flag,value!);
    }
    const source=sourceFrom(flags),actionId=flags.get('--action-id');
    if(!actionId)invalid('drill needs --action-id.');
    if(kind==='end')return {operation:'drill',body:{source,action_id:actionId!,verb:'end'}};
    const minutes=Number(flags.get('--minutes'));
    if(!Number.isInteger(minutes)||minutes<1||minutes>30)invalid('A sign-in drill needs --minutes from 1 to 30.');
    return {operation:'drill',body:{source,action_id:actionId!,verb:'start',minutes,addresses}};
  }
  if(first==='saved') {
    const sub=args.shift();
    if(sub!=='list'&&sub!=='start'&&sub!=='cancel'&&sub!=='daily')invalid('saved takes list, start, cancel or daily.');
    const turnId=sub==='list'?undefined:args.shift();
    if(sub!=='list'&&(!turnId||!/^[1-9]\d*$/.test(turnId)||!Number.isSafeInteger(Number(turnId))))invalid('Name the exact saved turn ID.');
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-channel','--source-ts','--source-input','--source-run','--action-id','--cursor','--time','--time-zone'].includes(flag)||!value?.trim()||flags.has(flag))invalid('Invalid saved work option.');
      flags.set(flag,value);
    }
    const source=sourceFrom(flags),actionId=flags.get('--action-id');
    if(sub==='list'&&actionId)invalid('Listing saved work takes no action ID.');
    if(sub!=='list'&&flags.has('--cursor'))invalid('Only a saved work list can continue at a cursor.');
    if(sub==='daily'&&!validDailyWallClock({time:flags.get('--time')??'',timeZone:flags.get('--time-zone')??''}))
      invalid('daily needs --time HH:MM and --time-zone with an IANA time zone.');
    if(sub!=='daily'&&(flags.has('--time')||flags.has('--time-zone')))invalid('The local time belongs to saved daily.');
    if(sub!=='list'&&!actionId)invalid('Saved work control needs --action-id.');
    return {operation:'saved',body:{source,verb:sub, ...(turnId?{turn_id:Number(turnId)}:{}),...(actionId?{action_id:actionId}:{}),...(flags.has('--cursor')?{cursor:flags.get('--cursor')!}:{}),
      ...(sub==='daily'?{time:flags.get('--time')!,timeZone:flags.get('--time-zone')!}:{})}};
  }
  if(first==='board')return parseBoardArgs(args);
  if(first==='open') {
    // sessions open <url> [--on <machine>] [--browser chrome|safari|default] <source-flags> --action-id A
    const url=args.shift();
    if(!url||url.startsWith('--'))invalid('open needs the link first.');
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-channel','--source-ts','--source-input','--source-run','--action-id','--on','--browser'].includes(flag)||!value?.trim()||flags.has(flag))invalid(`Invalid open option ${flag}.`);
      flags.set(flag,value);
    }
    if(!flags.get('--action-id'))invalid('open needs a stable --action-id.');
    return {operation:'open',body:{source:sourceFrom(flags),action_id:flags.get('--action-id')!,url,...(flags.has('--on')?{on:flags.get('--on')!}:{}),...(flags.has('--browser')?{browser:flags.get('--browser')!}:{})}};
  }
  if(first==='move') {
    // sessions move <address> --project <project or project/folder> <source-flags> --action-id A
    const address=args.shift();
    if(!address||address.startsWith('--'))invalid('move needs the exact session address first.');
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-channel','--source-ts','--source-input','--source-run','--action-id','--project'].includes(flag)||!value?.trim()||flags.has(flag))invalid(`Invalid move option ${flag}.`);
      flags.set(flag,value);
    }
    if(!flags.get('--project')||!flags.get('--action-id'))invalid('move needs --project <project or project/folder> and a stable --action-id.');
    return {operation:'move',body:{source:sourceFrom(flags),action_id:flags.get('--action-id'),address,project:flags.get('--project')}} as SessionCommunicationRequest;
  }
  if(first==='repair-home') {
    const address=args.shift();
    if(!address||address.startsWith('--'))invalid('repair-home needs the exact session address first.');
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!;
      if(!['--source-channel','--source-ts','--source-input','--source-run','--action-id','--project','--runner','--local'].includes(flag)||flags.has(flag))invalid(`Invalid repair-home option ${flag}.`);
      if(flag==='--local'){flags.set(flag,'true');continue;}
      const value=args.shift();
      if(!value?.trim())invalid(`${flag} needs a value.`);
      flags.set(flag,value);
    }
    if(!flags.get('--project')||!flags.get('--action-id')||flags.has('--local')===flags.has('--runner'))
      invalid('repair-home needs --project, --action-id, and exactly one of --local or --runner <name>.');
    return {operation:'repair-home',body:{source:sourceFrom(flags),action_id:flags.get('--action-id'),address,project:flags.get('--project'),
      ...(flags.has('--runner')?{runner:flags.get('--runner')}:{local:true})}} as SessionCommunicationRequest;
  }
  if(first==='watch') {
    const sub=args.shift();
    if(sub==='inspect-pair'||sub==='reconcile-pair'){
      const flags=new Map<string,string>();
      while(args.length){const flag=args.shift()!,value=args.shift();
        if(!['--source-input','--source-run','--old','--new',...(sub==='reconcile-pair'?['--inspection','--action-id']:[])].includes(flag)||!value?.trim()||flags.has(flag))invalid(`Invalid watch pair option ${flag}.`);
        flags.set(flag,value);
      }
      if(!flags.has('--old')||!flags.has('--new'))invalid('Name the exact --old and --new watches.');
      if(sub==='reconcile-pair'&&(!flags.has('--inspection')||!flags.has('--action-id')))invalid('Reconciliation needs --inspection and a stable --action-id.');
      return {operation:'watch',body:{source:sourceFrom(flags),verb:sub,old_watch_id:flags.get('--old')!,new_watch_id:flags.get('--new')!,
        ...(sub==='reconcile-pair'?{inspection:flags.get('--inspection')!,action_id:flags.get('--action-id')!}:{})}};
    }
    if(sub!=='file'&&sub!=='command'&&sub!=='list'&&sub!=='cancel')invalid('watch takes file, command, list or cancel.');
    const separatorAt=args.indexOf('--');
    const options=separatorAt<0?[...args]:args.slice(0,separatorAt);
    const argv=separatorAt<0?[]:args.slice(separatorAt+1);
    const target=sub==='file'||sub==='cancel'?options.shift():undefined;
    if((sub==='file'||sub==='cancel')&&(!target||target.startsWith('--')))invalid(sub==='file'?'watch file needs the absolute path to watch.':'watch cancel needs the watch id.');
    const flags=new Map<string,string>();
    let renew=false;
    while(options.length){const flag=options.shift()!;
      if(flag==='--renew') {if(renew)invalid('Repeated --renew.');renew=true;continue;}
      const value=options.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id','--until','--cwd','--required-commit'].includes(flag)||!value?.trim()||flags.has(flag))invalid(`Invalid watch option ${flag}.`);
      flags.set(flag,value);
    }
    const source=sourceFrom(flags),actionId=flags.get('--action-id'),until=flags.get('--until'),cwd=flags.get('--cwd');
    if(sub!=='list'&&!actionId)invalid('watch needs a stable --action-id.');
    if((sub==='file'||sub==='command')&&!until)invalid('watch needs --until.');
    if(sub==='command') {
      if(!cwd)invalid('watch command needs --cwd.');
      if(!argv.length)invalid('watch command needs the command after --.');
    } else if(separatorAt>=0||cwd)invalid(`watch ${sub} takes no command or --cwd.`);
    if(sub!=='file'&&sub!=='command'&&until)invalid(`watch ${sub} takes no --until.`);
    if(renew&&sub!=='file')invalid('--renew is only for a file watch.');
    if(flags.has('--required-commit')&&(sub!=='file'||!renew))invalid('--required-commit needs a renewing file watch.');
    // A bare command name becomes the path the agent's own shell would run.
    const resolved=sub==='command'&&!argv[0]!.includes('/')?(Bun.which(argv[0]!)??argv[0]!):argv[0];
    return {operation:'watch',body:{source,verb:sub,...(actionId?{action_id:actionId}:{}),...(until?{until}:{}),...(renew?{renew:true}:{}),
      ...(flags.has('--required-commit')?{requiredCommit:flags.get('--required-commit')!}:{}),
      ...(sub==='file'?{path:target!}:{}),...(sub==='cancel'?{watch_id:target!}:{}),
      ...(sub==='command'?{argv:[resolved!,...argv.slice(1)],cwd:cwd!}:{}),
      // An agent on a runner watches its own machine's files and runs its command there (RUNNERS.md).
      ...((sub==='file'||sub==='command')&&process.env.CONCIERGE_RUNNER_NAME?.trim()?{runner:process.env.CONCIERGE_RUNNER_NAME.trim()}:{})}};
  }
  const savedKind=first==='schedule'?'scheduled':first==='bank'?'banked':null;
  const implementation=first==='implement';
  const operation=savedKind||implementation?'ask':first;
  const outcome = operation === 'outcome' ? args.shift() : undefined;
  if(operation==='outcome'&&!['done','response','needs_you','failed'].includes(outcome??''))invalid('outcome requires done, response, needs_you or failed.');
  if (operation === "topics") return parseTopicsArgs(args);
  if (operation === "areas") return parseTopicsArgs(['area',...args]);
  if(operation==='agents'&&args[0]==='bind') {
    args.shift();
    const role=args.shift(),address=args.shift();
    if(!role||role.startsWith('--')||!address?.startsWith('session:'))invalid('agents bind needs a role and an exact session address.');
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id'].includes(flag)||!value?.trim()||flags.has(flag))invalid(`Invalid agents bind option ${flag}.`);
      flags.set(flag,value);
    }
    const source=sourceFrom(flags),action_id=flags.get('--action-id');
    if(!action_id)invalid('agents bind needs a stable --action-id.');
    return {operation:'agent-bind',body:{source,action_id,role,address}};
  }
  if(operation==='auth'&&args[0]==='switch') {
    args.shift();
    const provider=args.shift(),profile_id=args.shift();
    if(provider!=='codex'||!profile_id||profile_id.startsWith('--'))invalid('auth switch needs codex and an exact saved profile id.');
    const flags=new Map<string,string>();
    while(args.length){
      const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--action-id','--machine'].includes(flag)||!value?.trim()||flags.has(flag))invalid(`Invalid auth switch option ${flag}.`);
      flags.set(flag,value);
    }
    const source=sourceFrom(flags),action_id=flags.get('--action-id'),machine=flags.get('--machine');
    if(!action_id)invalid('auth switch needs a stable --action-id.');
    if(machine&&machine!=='mac')invalid('auth switch --machine accepts mac only; omit it for this machine.');
    return {operation:'auth-switch',body:{source,action_id,profile_id,...(machine?{machine:'mac' as const}:{})}};
  }
  if(operation==='codex-maintenance'){
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--action-id','--required-commit','--resume-operation'].includes(flag)||!value?.trim()||flags.has(flag))invalid(`Invalid codex-maintenance option ${flag}.`);
      flags.set(flag,value);
    }
    const source=sourceFrom(flags),action_id=flags.get('--action-id'),required_commit=flags.get('--required-commit');
    if(!('input_id' in source)||!action_id||!required_commit||! /^[0-9a-f]{40}$/.test(required_commit))invalid('codex-maintenance requires exact source input/run, stable action and full required commit.');
    const resume_operation=flags.get('--resume-operation');
    if(resume_operation&&!/^runtime:[0-9a-f]{40}$/.test(resume_operation))invalid('Name the exact retained runtime operation.');
    return {operation:'codex-maintenance',body:{source,action_id,required_commit,...(resume_operation?{resume_operation}:{})}};
  }
  if(operation==='edit-reason'){
    const flags=new Map<string,string>();
    while(args.length){const flag=args.shift()!,value=args.shift();
      if(!['--source-input','--source-run','--source-channel','--source-ts','--action-id','--reason'].includes(flag)
        ||!value?.trim()||flags.has(flag))invalid(`Invalid edit-reason option ${flag}.`);
      flags.set(flag,value);
    }
    const source=sourceFrom(flags),action_id=flags.get('--action-id'),reason=flags.get('--reason');
    if(!action_id||!reason)invalid('edit-reason needs --reason and a stable --action-id from this run.');
    return {operation:'edit-reason',body:{source,action_id,reason}};
  }
  if(operation==='refusal-resolve'){
    const separator=args.indexOf('--');
    const options=separator<0?[...args]:args.slice(0,separator);
    const text=separator<0?'':args.slice(separator+1).join(' ').trim();
    const refusal=options.shift();
    if(!refusal||refusal.startsWith('--'))invalid('refusal-resolve needs the refused-action input ID it was given.');
    const flags=new Map<string,string>();
    while(options.length){const flag=options.shift()!,value=options.shift();
      if(!['--source-input','--source-run','--action-id','--resolution','--challenge-request'].includes(flag)||!value?.trim()||flags.has(flag))invalid(`Invalid refusal-resolve option ${flag}.`);
      flags.set(flag,value);
    }
    const source=sourceFrom(flags),action_id=flags.get('--action-id'),resolution=flags.get('--resolution');
    if(!('input_id' in source)||!action_id||!resolution||!text)
      invalid('refusal-resolve needs --resolution corrected|challenged|stops, exact source flags, --action-id and, after --, what you did or why.');
    const challenge_request=flags.get('--challenge-request');
    return {operation:'refusal-resolve',body:{source,action_id,refusal_input_id:refusal,resolution,text,...(challenge_request?{challenge_request}:{})}};
  }
  if (operation !== "projects" && operation !== "agents" && operation !== "peers" && operation !== "usage" && operation !== "history-storage" && operation !== "note" && operation !== "title" && operation !== "post" && operation !== "outcome" && operation !== "answer" && operation !== "thread" && operation !== "search" && operation !== "context" && operation !== "ask" && operation !== "reply" && operation !== "get" && operation !== "cancel" && operation !== "requirements") {
    invalid("Choose a session command: thread, topics, projects, agents, peers, usage, search, context, ask, note, title, post, outcome, answer, reply, get, or cancel.");
  }
  const separator = args.indexOf("--");
  const options = separator < 0 ? [...args] : args.slice(0, separator);
  const content = separator < 0 ? [] : args.slice(separator + 1);
  const identity = operation === "projects" || operation === "agents" || operation === "peers" || operation === "usage" || operation === "search" || operation === "title" || operation === "post" || operation === "outcome" || operation === "ask" && options[0]?.startsWith('--') ? undefined : options.shift();
  if (operation !== "projects" && operation !== "agents" && operation !== "peers" && operation !== "usage" && operation !== "search" && operation !== "title" && operation !== "post" && operation !== "outcome" && operation !== "ask" && (!identity?.trim() || identity.startsWith("--"))) {
    invalid(`${operation} requires an exact ${operation === "context" ? "discovered address" : "request ID"}.`);
  }
  const flags = new Map<string, string>();
  const after: string[] = [];
  const pace: string[] = [];
  const requirementRecords: string[] = [];
  const also: string[] = [];
  const openChatGptIds: string[] = [];
  const paths: string[] = [];
  const custody: string[] = [];
  let partial = false;
  let answersQuestion = false;
  let allDone = false;
  let toInbox = false;
  let silent = false;
  let detach = false;
  let resurrect = false;
  let hisChat = false;
  let smallTask = false;
  let quietOnly = false;
  let outside = false;
  let onRunner = false;
  let returnToRequester = false;
  let keepWorking = false;
  let notify = false;
  let alsoMainThread = false;
  let bySession = false;
  while (options.length) {
    const flag = options.shift()!;
    if(flag==='--by-session'&&operation==='usage'){
      if(bySession)invalid('Repeated --by-session option.');
      bySession=true;continue;
    }
    if (flag === "--keep-working" && operation === "post") {
      if (keepWorking) invalid("Repeated --keep-working option.");
      keepWorking = true;
      continue;
    }
    if(flag==='--notify'&&(operation==='post'||operation==='reply')){
      if(notify)invalid('Repeated --notify option.');
      notify=true;continue;
    }
    if(flag==='--also-main-thread'&&operation==='reply'){
      if(alsoMainThread)invalid('Repeated --also-main-thread option.');
      alsoMainThread=true;continue;
    }
    if (flag === "--detach" && operation === "thread") {
      if (detach) invalid("Repeated --detach option.");
      detach = true;
      continue;
    }
    if (flag === "--all-done" && operation === "reply") {
      if (allDone) invalid("Repeated --all-done option.");
      allDone = true;
      continue;
    }
    if (flag === "--silent" && operation === "reply") {
      if (silent) invalid("Repeated --silent option.");
      silent = true;
      continue;
    }
    if (flag === "--to-inbox" && operation === "reply") {
      if (toInbox) invalid("Repeated --to-inbox option.");
      toInbox = true;
      continue;
    }
    if (flag === "--partial" && operation === "reply") {
      if (partial) invalid("Repeated --partial option.");
      partial = true;
      continue;
    }
    if (flag === "--answers-question" && operation === "reply") {
      if (answersQuestion) invalid("Repeated --answers-question option.");
      answersQuestion = true;
      continue;
    }
    if(flag==='--open-chatgpt'&&operation==='reply'){
      const id=options.shift();
      if(!id?.trim()||id.startsWith('--')||openChatGptIds.includes(id))invalid('--open-chatgpt needs a distinct exact obligation ID.');
      openChatGptIds.push(id);continue;
    }
    if (flag === "--his-chat" && operation === "ask") {
      if (hisChat) invalid("Repeated --his-chat option.");
      hisChat = true;
      continue;
    }
    if (flag === "--small-task" && operation === "ask") {
      if (smallTask) invalid("Repeated --small-task option.");
      smallTask = true;
      continue;
    }
    if (flag === "--quiet-only" && savedKind==='banked') {
      if (quietOnly) invalid('Repeated --quiet-only option.');
      quietOnly = true;
      continue;
    }
    if (flag === "--on-runner" && operation === "ask") {
      if (onRunner) invalid("Repeated --on-runner option.");
      onRunner = true;
      continue;
    }
    if (flag === "--outside" && operation === "ask") {
      if (outside) invalid("Repeated --outside option.");
      outside = true;
      continue;
    }
    if (flag === "--return-to-requester" && operation === "ask") {
      if (returnToRequester) invalid("Repeated --return-to-requester option.");
      returnToRequester = true;
      continue;
    }
    if (flag === "--resurrect" && operation === "ask") {
      if (resurrect) invalid("Repeated --resurrect option.");
      resurrect = true;
      continue;
    }
    const allowed = flag === "--source-channel" || flag === "--source-ts" || flag === "--source-input" || flag === "--source-run"
      || (flag==='--period'&&operation==='usage')
      || (flag === "--limit" && operation === "search")
      || ((flag === "--limit" || flag === "--after") && operation === "history-storage")
      || (flag === "--peer" && (operation === "search" || operation === "projects" || operation === "ask"))
      || (flag === "--resurrect" && operation === "ask")
      || (flag === "--action-id" && (operation === "ask" || operation === "requirements" || operation === "reply" || operation === "note" || operation === "title" || operation === "post" || operation === "outcome" || operation === "answer" || operation === "thread" || operation === "cancel"))
      || (flag === '--reason' && operation === 'cancel')
      || (flag === "--thread" && (operation === "post" || operation === "thread" || operation === "ask" || operation === "search" || operation === "context"))
      || (["--route-message","--response-mode"].includes(flag) && operation === "ask")
      || (flag === "--topic" && operation === "post")
      || (flag === "--promise-request" && operation === "post")
      || (flag === "--provider" && operation === "ask")
      || (flag === "--account" && operation === "ask")
      || (flag === "--codex-native-test-until" && operation === "ask")
      || (flag === "--role" && operation === "ask")
      || (flag === "--at" && savedKind==='scheduled')
      || (flag === "--expires" && savedKind==='scheduled')
      || (flag === "--every-ms" && savedKind==='scheduled')
      || (['--daily-at','--time-zone'].includes(flag) && savedKind==='scheduled')
      || (flag === "--session-name" && operation === "ask")
      || (["--requirements","--requirements-why"].includes(flag) && (operation === "ask" || operation === "requirements"))
      || (flag === "--whole-record-why" && (operation === "ask" || operation === "requirements"))
      || (["--effort","--escalation-reason","--certain","--gpt","--chatgpt-project","--project","--capture-id","--requested-effect","--after-request","--after-settled","--for-task","--under-request","--recovery-of","--correction-of","--purpose","--provider-reason","--resume-source-input","--resume-source-run","--transcript-corrections"].includes(flag) && operation === "ask")
      // A reply or post carries files the same way an ask does: own bytes, or already
      // retained custody a router forwards without downloading it.
      || (["--file","--attachment"].includes(flag) && (operation === "ask" || operation === "reply" || operation === "post"))
      || (flag === '--session' && operation === 'title')
      || (flag === '--summary-file' && operation === 'note')
      || (flag === '--add-to' && operation === 'note')
      || (flag === '--person' && operation === 'note')
      || (flag === '--journal' && operation === 'note')
      || (flag === '--text-file' && (operation === 'ask' || operation === 'reply' || operation === 'post' || operation === 'outcome'))
      || (flag === '--quiet-because' && operation === 'outcome')
      || ((flag === '--his-words' || flag === '--why-not-answered' || flag === '--only-he-can' || flag === '--todo' || flag === '--decision-id' || flag === '--approval-action') && (operation === 'outcome' || operation === 'reply'))
      || ((flag === '--checked' || flag === '--not-checked' || flag === '--nothing-changed' || flag === '--hand-back' || flag === '--before') && operation === 'reply')
      || (flag === '--quiet-because' && operation === 'reply')
      || (flag === '--mine' && operation === 'reply')
      || (flag === '--waiting-on-watch' && operation === 'reply')
      || (flag === '--machine-need' && operation === 'ask')
      || ((flag === '--server-attempt-url' || flag === '--server-attempt-failure') && operation === 'ask')
      || (flag === '--consult' && operation === 'ask')
      || (flag === '--work-disposition' && operation === 'reply')
      || (flag === '--also' && operation === 'reply')
      || (flag === '--summary' && (operation === 'ask' || operation === 'reply' || operation === 'outcome'))
      || (flag === '--answer-view' && operation === 'ask')
      || (["--answer-event","--handling","--reason","--read-receipt","--follow-up-request","--successor-request"].includes(flag) && operation === 'answer');
    if (!allowed) invalid(`Unexpected option or positional argument: ${flag}`);
    const value = options.shift();
    if (!value?.trim() || value.startsWith("--")) invalid(`${flag} requires a value.`);
    if(flag==='--file')paths.push(value);
    else if(flag==='--attachment') {
      if(custody.includes(value))invalid('Repeated --attachment custody ID.');
      custody.push(value);
    }
    else if (flag === "--after-request") {
      if (after.includes(value)) invalid("Repeated dependency request ID.");
      after.push(value);
    }
    else if (flag === "--requirements") {
      if (requirementRecords.includes(value)) invalid("Repeated --requirements record.");
      requirementRecords.push(value);
    }
    else if (flag === "--after-settled") {
      if (pace.includes(value)) invalid("Repeated --after-settled request ID.");
      pace.push(value);
    }
    else if (flag === "--also") {
      if (also.includes(value) || value === identity) invalid("Repeated --also request ID.");
      also.push(value);
    } else {
      if (flags.has(flag)) invalid(`Repeated ${flag} option.`);
      flags.set(flag, value);
    }
  }
  if (operation === "reply"
      && !["--source-input", "--source-run", "--source-channel", "--source-ts"].some(flag => flags.has(flag))) {
    const inputId = environment.CONCIERGE_SOURCE_INPUT_ID?.trim();
    const runId = environment.CONCIERGE_SOURCE_RUN_ID?.trim();
    if (!inputId || !runId) invalid("Reply needs the current turn’s --source-input and --source-run when the shell has no admitted source pair.");
    flags.set("--source-input", inputId);
    flags.set("--source-run", runId);
  }
  const source: Source = sourceFrom(flags);

  const peer=flags.get('--peer');
  if(operation==='projects') {
    if(separator>=0)invalid('projects does not accept text.');
    return {operation,body:{source,...(peer?{peer}:{})}};
  }
  if(operation==='agents') {
    if(separator>=0)invalid('agents does not accept text.');
    return {operation,body:{source}};
  }
  if(operation==='peers') {
    if(separator>=0)invalid('peers does not accept text.');
    return {operation,body:{source}};
  }
  if(operation==='usage') {
    if(separator>=0)invalid('usage does not accept text.');
    const period=flags.get('--period');
    if(period!==undefined&&!bySession)invalid('--period requires --by-session.');
    if(period!==undefined&&period!=='today'&&period!=='week')invalid('--period requires today or week.');
    return {operation,body:{source,...(bySession?{by_session:true,period:(period??'today') as 'today'|'week'}:{})}};
  }
  if (operation === 'history-storage') {
    if (separator >= 0) invalid('history-storage does not accept text.');
    if (identity !== 'claude' && identity !== 'codex') invalid('history-storage requires claude or codex.');
    const limit = flags.get('--limit');
    if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || Number(limit) > 2000))
      invalid('--limit requires an integer from 1 to 2000.');
    return {operation,body:{source,kind:identity as 'claude'|'codex',
      ...(flags.has('--after')?{after:flags.get('--after')!}:{}),...(limit?{limit:Number(limit)}:{})}};
  }
  if (operation === "search") {
    if (separator < 0 || content.length < 1 || content.length > 8 || content.some(concept => !concept.trim())) {
      invalid("search requires 1–8 nonempty concepts after --, each quoted as one argument.");
    }
    const rawLimit = flags.get("--limit");
    if (rawLimit !== undefined && (!/^[1-9]\d*$/.test(rawLimit) || !Number.isSafeInteger(Number(rawLimit)))) {
      invalid("--limit requires a positive integer.");
    }
    return { operation, body: { source, concepts: content, ...(rawLimit !== undefined ? { limit: Number(rawLimit) } : {}), ...(peer?{peer}:{}), ...(flags.has('--thread')?{thread:flags.get('--thread')!}:{}) } };
  }
  if (operation === "context" || operation === "get") {
    if (separator >= 0) invalid(`${operation} does not accept text or a -- separator.`);
    return operation === "context"
      ? { operation, body: { source, address: identity!, ...(flags.has('--thread')?{thread:flags.get('--thread')!}:{}) } }
      : { operation, body: { source, request_id: identity! } };
  }
  const actionId = flags.get("--action-id");
  if (!actionId) invalid(`${operation} requires an explicit stable --action-id.`);
  if(operation==='requirements') {
    if(separator>=0)invalid('requirements does not accept text or a -- separator.');
    if(!requirementRecords.length)invalid('requirements needs --requirements <record> ... or --requirements none --requirements-why "<reason>".');
    return {operation:'request-requirements',body:{source,action_id:actionId,request_id:identity!,requirements:requirementRecords,...(flags.has('--requirements-why')?{requirements_why:flags.get('--requirements-why')!}:{}),...(flags.has('--whole-record-why')?{whole_record_why:flags.get('--whole-record-why')!}:{})}};
  }
  if(operation==='cancel') {
    if(separator>=0)invalid('cancel does not accept text or a -- separator.');
    return {operation,body:{source,action_id:actionId,request_id:identity!,...(flags.has('--reason')?{reason:flags.get('--reason')!}:{})}};
  }
  if(operation==='thread') {
    if(separator>=0)invalid('thread does not accept text or a -- separator.');
    const thread=flags.get('--thread');
    if(detach===!!thread)invalid('Give either --thread <message id> or --detach.');
    return {operation,body:{source,action_id:actionId,input_id:identity!,...(thread?{thread}:{detach:true})}};
  }
  if(operation==='note') {
    if(separator>=0)invalid('note accepts a capture ID or a message ID, not replacement source text.');
    // Any other ID names a retained message; the owner reads its words.
    const message=!/^[0-9a-f]{64}$/.test(identity??'');
    // A follow-up to a thread whose note already exists joins that note as a new section
    // (Tejas, 2026-10-01: "if my platform is built on threads ... where can I find the idea").
    const addTo=flags.get('--add-to')?.trim();
    if(flags.has('--add-to')&&!addTo)invalid('--add-to takes the earlier capture or message ID whose note this one follows up.');
    // A fact about a person goes into that person's one note in thnkr.ing (Tejas, 2026-10-07:
    // "start a thread for each person and keep adding to a central note").
    const person=flags.get('--person')?.trim();
    if(flags.has('--person')&&!person)invalid('--person takes the person\'s name, as he says it.');
    if(person&&addTo)invalid('A note goes to one place: --person or --add-to, not both.');
    // His journal in thnkr.ing (Tejas, 2026-10-08: "another section for journals"): the capture's
    // journal part becomes an entry (or a check-in) on the Journal page, its words still the Source.
    // A continuation piece (--journal entry --add-to <earlier capture>) moves its exact words,
    // original recorded time and source into the earlier entry without a separate summary.
    const journal=flags.get('--journal');
    if(flags.has('--journal')&&journal!=='entry'&&journal!=='checkin')invalid('--journal takes entry or checkin.');
    if(journal&&(person||(addTo&&journal!=='entry')))invalid('A journal entry is its own note: --journal goes without --person, and only --journal entry accepts --add-to.');
    const journalContinuation=journal==='entry'&&Boolean(addTo);
    // The note is a summary of the capture; his own words stay its source (Tejas, 2026-10-01:
    // "you should not dump my whole transcript here ... create like a nice bulleted list").
    const summaryFile=flags.get('--summary-file');
    if(journalContinuation&&summaryFile!==undefined)invalid('--journal entry --add-to moves the capture\'s exact words into the earlier entry and does not take --summary-file.');
    if(!journalContinuation&&!summaryFile)invalid('note needs --summary-file: a Markdown file with a title line and "- " bullets summarizing what he said, without the spoken command. His words stay the note\'s Source.');
    const summary=summaryFile?readFileSync(summaryFile,'utf8'):undefined;
    if(summary!==undefined&&!summary.trim())invalid('The summary file is empty.');
    return {operation,body:{source,action_id:actionId,...(message?{messageId:identity!}:{captureId:identity!}),...(summary!==undefined?{summary}:{}),...(addTo?{addTo}:{}),...(person?{person}:{}),...(journal?{journal:journal as 'entry'|'checkin'}:{})}};
  }
  if(operation==='answer') {
    if(separator>=0||content.length)invalid('answer records a handling disposition; it takes no free-form message.');
    const answerEventId=flags.get('--answer-event'),handling=flags.get('--handling');
    if(flags.has('--read-receipt')&&(!flags.get('--read-receipt')||!['used','scoped'].includes(handling??'')))
      invalid('--read-receipt requires a retained receipt and --handling used|scoped.');
    if(!answerEventId||!['used','context_supplied','scoped','superseded'].includes(handling??''))
      invalid('answer needs --answer-event <exact return event> and --handling used|context_supplied|scoped|superseded.');
    if(handling==='scoped'&&!flags.get('--reason'))invalid('A scoped answer needs --reason with the conclusion and missing context.');
    if(handling==='context_supplied'&&!flags.get('--follow-up-request'))invalid('Context supplied needs --follow-up-request with the exact attached follow-up.');
    if(handling==='superseded'&&(!flags.get('--successor-request')||!flags.get('--reason')))
      invalid('A superseded question needs --successor-request and --reason explaining coverage.');
    return {operation,body:{source,action_id:actionId,obligation_id:identity!,answer_event_id:answerEventId,
      handling:handling as 'used'|'context_supplied'|'scoped'|'superseded',...(flags.has('--reason')?{reason:flags.get('--reason')!}:{}),
      ...(flags.has('--read-receipt')?{read_receipt_id:flags.get('--read-receipt')!}:{}),
      ...(flags.has('--follow-up-request')?{follow_up_request_id:flags.get('--follow-up-request')!}:{}),
      ...(flags.has('--successor-request')?{successor_request_id:flags.get('--successor-request')!}:{})}};
  }
  if(operation==='outcome') {
    const textFile=flags.get('--text-file');
    if(textFile) {
      if(separator>=0)invalid('Choose --text-file or text after --.');
      content.push(readFileSync(textFile,'utf8'));
    }
    const quiet=flags.get('--quiet-because');
    if(quiet!==undefined&&outcome!=='done')invalid('--quiet-because belongs to done: it says why he need not read the answer.');
    if(outcome==='done') {
      if(separator>=0||textFile||content.length)invalid('done takes no text.');
      return {operation,body:{source,action_id:actionId,outcome,...(quiet?{quiet_because:quiet}:{})}};
    }
    if((!textFile&&separator<0)||content.length!==1||!content[0]?.trim())invalid(`${outcome} requires one nonempty text argument.`);
    const summary=flags.get('--summary'),hisWords=flags.get('--his-words'),why=flags.get('--why-not-answered'),onlyHeCan=flags.get('--only-he-can');
    if((summary!==undefined||hisWords!==undefined||why!==undefined||onlyHeCan!==undefined||flags.has('--todo')||flags.has('--decision-id')||flags.has('--approval-action'))&&outcome!=='needs_you')invalid('Question fields belong to needs_you.');
    return {operation,body:{source,action_id:actionId,outcome:outcome as 'response'|'needs_you'|'failed',text:content[0]!.trim(),
      ...(summary!==undefined?{summary}:{}),...(hisWords!==undefined?{his_words:hisWords}:{}),...(why!==undefined?{why_not_answered:why}:{}),...(onlyHeCan!==undefined?{only_he_can:onlyHeCan}:{}),...(flags.has('--todo')?{todo:flags.get('--todo')}:{}),
      ...(flags.has('--decision-id')?{decision_id:flags.get('--decision-id')}:{}),...(flags.has('--approval-action')?{approval_action:flags.get('--approval-action')}:{})}};
  }
  const textFile=flags.get('--text-file');
  if(textFile) {
    if(separator>=0)invalid('Choose --text-file or text after --.');
    content.push(readFileSync(textFile,'utf8'));
  }
  // Files can carry a message without words; a final can instead close an earlier prompt answer.
  const attachmentOnly=(operation==='reply'||operation==='post')&&!!(paths.length||custody.length);
  const bodylessFinal=operation==='reply'&&!partial&&separator<0&&!textFile&&content.length===0;
  const contextOnly=operation==='ask'&&flags.get('--response-mode')==='context';
  if(flags.has('--response-mode')&&!contextOnly)invalid('Unknown response mode.');
  const exactRoute=operation==='ask'&&(flags.has('--route-message')||contextOnly&&flags.has('--capture-id'));
  if(exactRoute&&(separator>=0||textFile||paths.length||custody.length))
    invalid('--route-message uses the original accepted message and attachments; do not supply replacement text or files.');
  if (!exactRoute&&(attachmentOnly ? content.length > 1 : (!bodylessFinal&&((!textFile && separator < 0) || content.length !== 1 || !content[0]!.trim())))) {
    invalid(attachmentOnly ? `${operation} accepts at most one text argument after --.`
      : `${operation} requires exactly one nonempty text argument after --.`);
  }
  const message=content[0]??'';
  const files=paths.map(path=>({name:basename(path),contentType:Bun.file(path).type||'application/octet-stream',base64:readFileSync(path).toString('base64')}));
  const attached={...(custody.length?{attachments:custody}:{}),...(files.length?{files}:{})};
  if(operation==='title') {
    const title=content[0]!.trim();
    if(title.length>120)invalid('Session title must contain 1–120 characters.');
    const address=flags.get('--session');
    return {operation,body:{source,action_id:actionId,title,...(address?{address}:{})}};
  }
  if(operation==='post') {
    const thread=flags.get('--thread');
    if(!thread)invalid('post requires --thread with an exact topic ID or message ID.');
    if(notify&&!message.trim())invalid('--notify requires words in the post.');
    return {operation,body:{source,action_id:actionId,thread,text:message,...attached,...(notify?{notify:true}:{}),
      ...(flags.has('--topic')?{topic:flags.get('--topic')!}:{}),...(flags.has('--promise-request')?{promise_request:flags.get('--promise-request')!}:{}),...(keepWorking?{keep_working:true}:{})}};
  }
  // A project and no address mean a new coding session. Resolve that choice in the owner,
  // so callers do not have to remember a provider when an allowance changes.
  // An outside run is a Codex CLI agent, so its default is Concierge's Codex default, never Automatic.
  const declaredPurpose=flags.get('--purpose');
  if(declaredPurpose&&!['research','design-critique','design-review'].includes(declaredPurpose))
    invalid('--purpose is research, design-critique, or design-review.');
  const role=flags.get('--role');
  const defaultPro=operation==='ask'&&!!declaredPurpose&&!identity&&!role&&!implementation;
  const requestedProvider=flags.get('--provider');
  const provider=(defaultPro&&(!requestedProvider||requestedProvider==='auto')?'chatgpt':requestedProvider)
    ??(operation==='ask'&&!identity&&flags.has('--project')?(outside?'codex':'auto'):undefined);
  const title=flags.get('--session-name')?.trim();
  if(title!==undefined&&title.length>120)invalid('--session-name must contain 1–120 characters.');
  if(title!==undefined&&!provider&&!role)invalid('--session-name names a newly created session; use the session title action to rename an existing session.');
  const effort=flags.get('--effort'),project=flags.get('--project'),requestedEffect=flags.get('--requested-effect');
  const account=flags.get('--account')?.trim();
  const codexNativeTestUntil=flags.get('--codex-native-test-until');
  const codexNativeTestDeadlineMs=codexNativeTestUntil===undefined?undefined:Date.parse(codexNativeTestUntil);
  const selectedProvider=provider&&provider!=='auto'?PROVIDER_ALIASES[parseProviderSelector(provider)?.alias??'cc'].provider:null;
  const providerReason=flags.get('--provider-reason')?.trim();
  if(declaredPurpose&&(!provider||identity||role||implementation||outside||savedKind||flags.has('--gpt')))
    invalid('A declared research or design-review purpose starts one new ordinary session.');
  // The owner verifies an explicit human provider choice when no reason was supplied.
  if(providerReason&&(!declaredPurpose||provider==='chatgpt'))invalid('--provider-reason belongs to a declared purpose using another provider.');
  // A different ChatGPT thinking level is checked against Tejas's own words by the owner.
  const workDisposition=flags.get('--work-disposition');
  if(workDisposition&&(!['completed','failed','needs_decision'].includes(workDisposition)||partial))
    invalid('--work-disposition requires a final reply and one of completed, failed, or needs_decision.');
  if(effort&&(provider==='chatgpt'?!chatgptThinkingLevel(effort):!normalizeReasoningEffort(effort)))invalid(provider==='chatgpt'?`ChatGPT --effort is one of ${CHATGPT_THINKING_LEVELS.join(', ')}.`:'Invalid reasoning effort.');
  if(requestedEffect&&!['informational','work'].includes(requestedEffect))invalid('--requested-effect must be informational or work.');
  // A one-line summary goes first on every request and final reply: what the reader sees before the body.
  const summary=flags.get('--summary')?.trim();
  if(summary!==undefined&&(summary.length>200||summary.includes('\n')))invalid('--summary is one line of at most 200 characters.');
  if(operation==='ask'&&!contextOnly&&provider!=='chatgpt'&&provider!=='gemini-web'&&!flags.has('--peer')&&!summary)invalid('ask needs --summary "<one line saying what you ask>"; the recipient and Tejas see it before your words.');
  if(also.length&&paths.length)invalid('--also sends one answer to several requests; attach files already retained with --attachment, or send the files with one request.');
  if(also.length&&partial)invalid('--also closes other requests with this one final answer; a partial reply names one request.');
  // A misplaced answer mark never stops the answer itself from being sent; the owner applies the
  // same rule and says in its receipt why a mark was dropped.
  if(answersQuestion&&(!partial||!message?.trim())){
    console.error(!partial?'Note: --answers-question was ignored; a final reply already answers the question. Sending the reply.'
      :'Note: --answers-question was ignored because the reply has no words. Sending it as ordinary progress.');
    answersQuestion=false;
  }
  if(toInbox&&(partial||workDisposition||flags.has('--hand-back')||flags.has('--mine')||also.length||!message.trim()))
    invalid('--to-inbox is a final reply on its own, with one line after -- saying what the message is about and why it is not your work; no --partial, --work-disposition, --hand-back, --mine or --also.');
  if(silent&&(partial||workDisposition||toInbox||notify||flags.has('--hand-back')||flags.has('--mine')||also.length||paths.length||custody.length||message.trim()))
    invalid('--silent closes a follower request with only --summary "<one line why>": no --partial, --work-disposition, --to-inbox, --notify, --hand-back, --mine, --also, files or text after --.');
  if(operation==='reply'&&!partial&&!summary&&!toInbox)invalid('A final reply needs --summary "<one line saying what your answer is>"; the asker sees it first and may see only it.');
  if(operation==='reply'&&!partial&&notify&&!message.trim())invalid('--notify requires a new reply message with words.');
  const answerView=flags.get('--answer-view');
  if(answerView&&!['summary','full'].includes(answerView))invalid('--answer-view is summary or full.');
  if(operation==='ask'&&(role?(!!identity||!!provider||!!project||!!peer||savedKind==='banked'):provider!==undefined?(provider!=='chatgpt'&&provider!=='gemini-web'&&provider!=='auto'&&!parseProviderSelector(provider)||identity!==undefined):!identity?.trim())) {
    invalid('ask requires a discovered address, --role, or --provider with a supported alias; choose one destination.');
  }
  if(implementation){
    if(!project||!title||!summary||identity||role||peer||smallTask||outside||onRunner||savedKind||resurrect||hisChat
      ||flags.has('--thread')||flags.has('--route-message')||flags.has('--consult')
      ||flags.has('--escalation-reason')||flags.has('--machine-need')||flags.has('--for-task')
      ||requestedEffect&&requestedEffect!=='work')
      invalid('implement needs one local project, session name, summary, fixed design, and no thread or other session mode.');
    if(provider!=='auto'&&!IMPLEMENTATION_ALIASES.includes(provider as typeof IMPLEMENTATION_ALIASES[number]))
      invalid(`implement selects a cheaper coding model: ${IMPLEMENTATION_ALIASES.join(', ')}.`);
  }
  if(flags.has('--account')&&(!account||!provider||(!implementation&&provider==='auto')||provider==='chatgpt'||provider==='gemini-web'
    ||identity||role||outside||savedKind||resurrect||declaredPurpose||codexNativeTestUntil))
    invalid('--account needs an exact account name and a new Claude or Codex session.');
  if(role&&(effort||smallTask||outside||resurrect||flags.has('--consult')))
    invalid('--role selects its existing session or creates it in its agent project; these new-session options cannot be combined with it.');
  if(flags.has('--route-message')&&flags.has('--thread'))invalid('--route-message owns one message destination; do not also name an Inbox thread.');
  if(smallTask&&(provider!=='auto'||peer||identity))invalid('--small-task requires a new local Automatic session.');
  if(outside&&(identity||peer||savedKind||provider==='chatgpt'||provider==='gemini-web'||provider==='auto'||!project))
    invalid('--outside starts a new Codex session on this machine: give --project (and optionally a Codex --provider alias), not an address, --peer, ChatGPT, Automatic or saved work.');
  if(codexNativeTestUntil!==undefined&&(!project||identity||role||peer||selectedProvider!=='codex'
    ||outside||onRunner||savedKind||implementation||!Number.isSafeInteger(codexNativeTestDeadlineMs)||codexNativeTestDeadlineMs!<=Date.now()))
    invalid('--codex-native-test-until requires a new local, unsaved Codex session and a finite future ISO-8601 deadline.');
  if(!provider&&!role&&(project||effort))invalid('--project and --effort require new session creation.');
  if(provider&&provider!=='chatgpt'&&provider!=='gemini-web'&&!project)invalid(peer?'New coding sessions on a peer require --project from sessions projects --peer <instance>.':'New coding sessions require --project from sessions projects.');
  if(peer&&(after.length||pace.length))invalid('A peer request cannot wait on --after-request or --after-settled.');
  if(provider==='chatgpt'&&project)invalid('ChatGPT accepts no project.');
  if(provider==='gemini-web'&&(project||effort))invalid('Gemini accepts no project or effort; the Gemini app chooses its model.');
  if(flags.has('--recovery-of')&&!flags.get('--for-task'))invalid('--recovery-of needs the exact --for-task obligation.');
  if(flags.has('--resume-source-input')!==flags.has('--resume-source-run'))invalid('Resuming a frozen ask needs both --resume-source-input and --resume-source-run.');
  if(flags.has('--correction-of')&&(!flags.get('--for-task')||!identity||provider||flags.has('--recovery-of')||paths.length===0||custody.length))
    invalid('--correction-of needs the original ChatGPT address, --for-task, and a corrected --file; it cannot start a new session or use --recovery-of.');
  if(flags.has('--for-task')&&!/^((local_request|peer_delivery|external_request|direct_input):.+)$/.test(flags.get('--for-task')!))
    invalid('--for-task names one exact local_request, peer_delivery, external_request, or direct_input identity.');
  if(hisChat&&provider!=='chatgpt'&&!identity)invalid('--his-chat is for --provider chatgpt: a ChatGPT chat Tejas asked for himself.');
  if(flags.has('--gpt')&&flags.has('--chatgpt-project'))invalid('--gpt and --chatgpt-project are mutually exclusive. '+CHATGPT_GPT_RETIREMENT);
  if(flags.has('--gpt'))invalid(CHATGPT_GPT_RETIREMENT);
  const chatProject=flags.has('--chatgpt-project')?chatgptProject(flags.get('--chatgpt-project')):undefined;
  if(chatProject===null)invalid('--chatgpt-project needs an exact https://chatgpt.com/g/g-p-<lowercase alphanumeric>/project URL or g-p-id.');
  if(chatProject&&(provider!=='chatgpt'||identity||role))invalid('--chatgpt-project selects a new --provider chatgpt session.');
  const chatgptChoice=chatProject?`${CHATGPT_PROJECT_PREFIX}${chatProject}:${effort??(hisChat?DEFAULT_HIS_CHATGPT_THINKING:DEFAULT_CHATGPT_THINKING)}`:effort;
  const daily=flags.has('--daily-at')?{time:flags.get('--daily-at')!,timeZone:flags.get('--time-zone')??''}:null;
  if(daily&&(!validDailyWallClock(daily)||flags.has('--at')||flags.has('--every-ms')))
    invalid('Daily local time needs --daily-at HH:MM and --time-zone; do not combine it with --at or --every-ms.');
  if(flags.has('--time-zone')&&!daily)invalid('--time-zone needs --daily-at.');
  const scheduledAt=daily?nextDailyWallClock(Date.now(),daily):Date.parse(flags.get('--at')??'');
  if(savedKind) {
    if((!role&&(!provider||provider==='chatgpt'||provider==='gemini-web'||!title))||identity||peer||after.length)
      invalid('Saved work needs a standing role or a named new local coding session.');
    if(savedKind==='scheduled'&&(!Number.isFinite(scheduledAt)||scheduledAt<=Date.now()))
      invalid('schedule requires --at with a future ISO-8601 time or --daily-at with a local time.');
    if(flags.has('--expires')&&(!Number.isFinite(Date.parse(flags.get('--expires')!))||Date.parse(flags.get('--expires')!)<=scheduledAt))
      invalid('--expires must follow --at.');
    if(flags.has('--every-ms')&&(!/^\d+$/.test(flags.get('--every-ms')!)||Number(flags.get('--every-ms'))<60_000))
      invalid('--every-ms requires an interval of at least one minute.');
  }
  let transcriptCorrections:unknown;
  if(flags.has('--transcript-corrections')){
    try{transcriptCorrections=JSON.parse(flags.get('--transcript-corrections')!);}
    catch{invalid('--transcript-corrections needs a JSON array.');}
    if(!Array.isArray(transcriptCorrections))invalid('--transcript-corrections needs a JSON array.');
  }
  return operation === "ask"
    ? { operation, body: { source, action_id: actionId, ...(contextOnly?{responseMode:'context'}:{}), ...(role?{role}:provider?{provider}:{address:identity!}), ...(account?{account}:{}), ...(transcriptCorrections===undefined?{}:{transcriptCorrections}), ...(declaredPurpose?{purpose:declaredPurpose}:{}),...(providerReason?{providerReason}:{}), ...(implementation?{implementation:true}:{}), ...(smallTask?{smallTask:true}:{}), ...(outside?{outside:true}:{}), ...(onRunner?{onRunner:true}:{}), ...(codexNativeTestDeadlineMs===undefined?{}:{codexNativeTestFaultDeadlineMs:codexNativeTestDeadlineMs}), ...(title===undefined?{}:{title}), text: content[0]??'', ...(after.length ? { after } : {}),...(pace.length ? { pace } : {}),...(identity?(hisChat?{hisChat:true}:{}):(hisChat?{effort:`tejas:${chatgptChoice??''}`}:chatgptChoice?{effort:chatgptChoice}:defaultPro&&provider==='chatgpt'?{effort:'pro'}:{})),...(flags.has("--escalation-reason")?{escalationReason:flags.get("--escalation-reason")!}:{}),...(flags.has("--certain")?{certain:flags.get("--certain")!}:{}),...(project?{project}:{}),...attached,...(flags.has('--thread')?{thread:flags.get('--thread')!}:{}),...(flags.has('--route-message')?{routeMessageId:flags.get('--route-message')!}:{}),...(requirementRecords.length?{requirements:requirementRecords}:{}),...(flags.has('--requirements-why')?{requirements_why:flags.get('--requirements-why')!}:{}),...(flags.has('--whole-record-why')?{whole_record_why:flags.get('--whole-record-why')!}:{}),...(implementation||returnToRequester?{return_to_requester:true}:{}),...(flags.has('--for-task')?{for_task:flags.get('--for-task')!}:{}),...(flags.has('--under-request')?{under_request:flags.get('--under-request')!}:{}),...(flags.has('--recovery-of')?{recovery_of:flags.get('--recovery-of')!}:{}),...(flags.has('--correction-of')?{correction_of:flags.get('--correction-of')!}:{}),...(flags.has('--resume-source-input')?{resume_source:{input_id:flags.get('--resume-source-input')!,run_id:flags.get('--resume-source-run')!}}:{}),...(flags.has('--capture-id')?{captureId:flags.get('--capture-id')!}:{}),...(implementation?{requestedEffect:"work"}:requestedEffect?{requestedEffect:requestedEffect as 'informational'|'work'}:{}),...(peer?{peer}:{}),...(summary?{summary}:{}),...(answerView?{answer_view:answerView as 'summary'|'full'}:{}),...(flags.has('--machine-need')?{machine_need:flags.get('--machine-need')!}:{}),...(flags.has('--server-attempt-url')||flags.has('--server-attempt-failure')?{server_attempt:{url:flags.get('--server-attempt-url'),failure:flags.get('--server-attempt-failure')}}:{}),...(flags.has('--consult')?{consult:flags.get('--consult')!}:{}),...(resurrect?{resurrect:true}:{}),...(savedKind?{saved:{kind:savedKind,...(savedKind==='scheduled'?{atMs:scheduledAt}:{}),...(flags.has('--expires')?{expiresAtMs:Date.parse(flags.get('--expires')!)}:{}),...(flags.has('--every-ms')?{repeatEveryMs:Number(flags.get('--every-ms'))}:{}),...(daily?{repeatEveryMs:86_400_000,daily}:{}),...(quietOnly?{quietOnly:true}:{})}}:{}) } }
    : { operation, body: { source, action_id: actionId, request_id: identity!, text: message, final: !partial, ...(summary?{summary}:{}),...(notify?{notify:true}:{}),...(alsoMainThread?{also_main_thread:true}:{}),
        ...(answersQuestion?{answers_question:true}:{}),
        ...(flags.has('--waiting-on-watch')?{waiting_on_watch:flags.get('--waiting-on-watch')!}:{}),
        ...(workDisposition?{workDisposition:workDisposition as 'completed'|'failed'|'needs_decision'}:{}),...attached,
        ...(openChatGptIds.length?{openChatGptIds}:{}),
        ...Object.fromEntries([['--his-words','his_words'],['--why-not-answered','why_not_answered'],['--only-he-can','only_he_can'],['--todo','todo'],['--decision-id','decision_id'],['--approval-action','approval_action'],['--checked','checked'],['--not-checked','not_checked'],['--nothing-changed','nothing_changed'],['--hand-back','hand_back'],['--quiet-because','quiet_because'],['--before','before'],['--mine','mine']]
          .filter(([flag])=>flags.has(flag)).map(([flag,key])=>[key,flags.get(flag)!])),...(allDone?{all_done:true}:{}),...(toInbox?{to_inbox:true}:{}),...(silent?{silent:true}:{}),...(also.length?{also}:{}) } };
}

export async function runRouterSessions(request: SessionCommunicationRequest) {
  if(request.operation==='lab-roster'||request.operation==='lab-participant-change'){
    const path=`/sessions/v1/lab/conversations/${encodeURIComponent(request.body.thread)}`;
    const source=request.body.source;
    return requestApiResponse(request.operation==='lab-roster'?path:`${path}/participant-changes/${encodeURIComponent(request.body.action_id!)}`,undefined,undefined,source&&'input_id' in source?{inputId:source.input_id,runId:source.run_id}:undefined);
  }
  if(request.operation==='lab-participants'){
    const {thread,source,action_id,revision,add,remove}=request.body;
    return requestApiResponse(`/sessions/v1/lab/conversations/${encodeURIComponent(thread)}/participants`,{clientActionId:action_id,expectedRevision:revision,add,remove,agentSource:{inputId:source.input_id,runId:source.run_id}});
  }
  if(request.operation==='commit-identity')return requestApiResponse('/sessions/v1/commit-identity',request.body);
  if(request.operation==='codex-test-control'){
    const {source,verb,session_id,create_input_id,run_id,action_id}=request.body;
    if(!('input_id' in source))throw new Error('codex-test requires an exact agent source input/run pair.');
    const path=`/sessions/v1/agent-test/sessions/${encodeURIComponent(session_id)}/${verb==='stop'?'stop':'connection-loss'}`;
    return requestApiResponse(path,{clientActionId:action_id,runId:run_id,createInputId:create_input_id,
      agentSource:{inputId:source.input_id,runId:source.run_id}});
  }
  if(request.operation==='agents')return requestApiResponse('/sessions/v1/presentation/agents');
  return requestApiResponse(`/session-communication/${request.operation}`, request.body);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const questionsCommand = args[0] === "topics" && args[1] === "questions";
  let request: SessionCommunicationRequest | undefined;
  try {
    if (args.length === 1 && (args[0] === "help" || args[0] === "--help")) console.log(usage);
    else if (questionsCommand && args.length === 3 && (args[2] === "help" || args[2] === "--help")) console.log(questionsFileHelp);
    else if (args.length > 1 && args.at(-1) === "--help" && !args.includes("--")) console.log(usageFor(args.slice(0, -1)));
    else {
      request = parseRouterSessionsArgs(args, process.env);
      const response = await runRouterSessions(request);
      if (response.ok) {
        console.log(agentJson(response.result));
        const warning=(response.result as {warning?:unknown}|null)?.warning;
        if (typeof warning==='string') console.error(`warning: ${annotateTextWithHisTime(warning)}`);
      }
      else {
        console.error(agentJson(response.result));
        process.exitCode = 1;
      }
    }
  } catch (error) {
    const invalidArguments = error instanceof SessionUsageError;
    console.error(JSON.stringify({
      ok: false,
      error: invalidArguments ? "invalid_session_arguments" : "session_communication_unavailable",
      detail: error instanceof Error ? error.message : String(error),
      ...(invalidArguments ? { usage: questionsCommand ? questionsFileHelp : usageFor(args) } : request ? {
        operation: request.operation,
        source: request.body.source,
        ...("action_id" in request.body ? { action_id: request.body.action_id } : {}),
        ...("address" in request.body ? { address: request.body.address } : {}),
        ...("request_id" in request.body ? { request_id: request.body.request_id } : {}),
      } : {}),
    }));
    process.exitCode = invalidArguments ? 2 : 1;
  }
}
