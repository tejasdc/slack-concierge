# Questions to Tejas carry a micro UI

Tejas, 2026-12-20, after an agent asked him in prose whether to cancel a class: "build at least 50
different micro UIs that your agents can use here when they're talking to me, either in sessions or
in threads … even if it is a cancellation, it's a button. I'm not gonna say it, I'm not gonna type
it … so most of the communication happens in the UIs."

thnkr.ing owns the micro UIs: the catalogue, the validator and the drawing of a fenced ` ```ui `
block in any agent Markdown (thinkering `docs/architecture/micro-uis.md`; catalogue at
`GET /micro-ui/catalogue`, validator at `POST /micro-ui/check`, both on its capability socket).
Concierge owns the moment an agent says it needs him, so it checks there, not on punctuation.

## What every agent is told

The outcome rules every native run carries (the per-run session context and `sessions --help`)
say: decide what you can and send a `done` card instead of asking; when he must answer, the
question itself carries a micro UI, never a sentence for him to type; read the catalogue first.

## A broken card is refused

Tejas, 2026-12-28 (capture f1f4066a…), after the phone OS agent's question card arrived as raw
code because it wrote `"type"` where the format needs `"kind"` and never checked the block.

Every `sessions post`, `sessions reply` and declared `sessions outcome` whose text carries a
` ```ui ` block is checked before anything is recorded: each block (up to twelve) is parsed and
sent to thnkr.ing's `POST /micro-ui/check`. When a block is broken JSON or the check answers
400, 413 or 422, the command is refused with each block's number, id and the check's errors
(plus "use kind, not type" for that mistake), the catalogue command and the check command;
nothing is posted, so the agent fixes it and sends again. A message without a block is never
judged. thnkr.ing unreachable, or its route answering anything else, lets the message through
(journal `micro_ui_check_unreachable`): a check that cannot run must not cut an agent off from
him, and thnkr.ing draws a broken card as a plain notice rather than code. Each refusal writes
journal `micro_ui_refused`.

A turn's closing text is not checked: it is shown after the turn ends, when there is no command
left to refuse, and nothing yet carries a warning back to that agent.

## What the owner checks

When a turn declares `sessions outcome needs_you`, or a final reply carries
`--work-disposition needs_decision`, the owner reads that question's own text (the outcome text,
or the reply body), finds its ` ```ui ` blocks and asks thnkr.ing to validate each one. The
question is judged:

| State | Meaning | Agent sees |
| --- | --- | --- |
| `asks` | a valid card whose kind asks for an answer (catalogue `answer` is not null) | nothing |
| `tell-only` | valid cards, none of them asks (`done`, `progress`, `facts`…) | warning |
| `invalid` | blocks present, none valid; thnkr.ing would show it as code | warning with the first problems |
| `missing` | no block: a prose question | warning |
| `unchecked` | thnkr.ing could not be reached or does not serve the routes yet | nothing |

The warning names the catalogue command and the closest kinds for the `--only-he-can` reason:
sign-in → `reconnect`, `blocked`; secret → `secret`; device → `blocked`, `checklist`;
ambiguous → `disambiguate`, `choice`, `either-or`; approval → `confirm`, `yes-no`; otherwise
`choice`, `yes-no`, `recommend`, `date-pick`, `short-answer`. It reaches the agent through the
command's existing `warning` line.

Ordinary replies, partial replies, `response`, `done` and `failed` are never judged. Prose is
never turned into buttons: an inferred approval button is exactly the failure he described.
Every judged question writes one journal event, `micro_ui_question`, with the session's
provider, `needs_you` or `needs_decision`, the state, the card kinds and the `--only-he-can`
reason; count per provider with
`journalctl -u concierge-bot --since -7d -o cat | grep '"micro_ui_question"'`.

## Observation now, refusal later

The check accepts every question today (observation mode). It becomes a refusal of the
`needs_you` / `needs_decision` declaration, with the same text as its error, when all of these
hold:

1. thnkr.ing's routes answer on the installed server (no `unchecked` events for 24 hours), and
   his answer to a card in a `needs_you` question reaches the asking session as his reply;
2. over the latest seven days at least 20 questions were judged; and
3. at least 90% of them were `asks` for every provider that asked at least five.

Why this beat refusing at once: refusing before thnkr.ing serves the validator would block every
question to him (the one path that reaches him when only he can act), and refusing while most
agents still write prose would turn his questions into agent retries. Why not observe forever: a
warning alone is the "good intentions" fallback the global rules reject; the criterion makes the
switch a measured step. The switch is one change in `bot/src/micro-ui-questions.ts`.
