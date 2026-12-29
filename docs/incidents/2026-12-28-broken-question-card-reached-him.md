---
failure: An agent's question card with a wrong field reached Tejas's thread and showed as raw code, because Concierge posted it without checking it.
date: 2026-12-28
fix_commits: []
cause_status: confirmed
---

# A question card in his phone thread arrived as raw code

## What was seen

Tejas, Dec 28 (capture `f1f4066a92825f994aabcd686903488544100b6d1481905b28151bdc99c98f63`): the
phone OS agent asked him whether he had switched on OEM unlocking with a ```ui card, and he saw
the card's JSON instead of buttons. The agent re-asked later with a working card (request
`8e33f30c-5254-4edf-a1e3-357808387c40`).

## Cause

The card said `"type":"choice"` where the micro UI format needs `"kind"`. The agent never ran
thnkr.ing's check, and Concierge's post, reply and outcome commands accepted any text: the only
micro UI check (Dec 20) warned on `needs_you` questions and never refused a post. thnkr.ing then
drew the invalid block as code. Its side is thnkr.ing failure case
`thinkering-micro-ui-broken-card-showed-raw-code`.

## Fix

Concierge's post, reply and outcome commands now send each ```ui block to thnkr.ing's
`POST /micro-ui/check` before recording anything and refuse the command with the block's errors
(and "the kind goes in kind, not type"), so the agent fixes it and sends again. An unreachable
check lets the message through. Details: `docs/architecture/MICRO-UI-QUESTIONS.md`.

## Acceptance scenario

- **Seed:** thnkr.ing's micro UI check answers 422 `{ok:false,errors:[…]}` for a block with `type` and no `kind`.
- **Action:** an agent runs `sessions post --thread <topic> -- "<question> ```ui {\"type\":\"choice\",…} ```"`.
- **Expected:** the command fails with the check's errors and the kind/type hint; nothing appears in the thread. The same post with `"kind"` is posted unchanged; with the check unreachable it is posted.
- **Replayable offline:** yes (`bot/scripts/micro-ui-question-fixture.ts` with a stand-in check)
