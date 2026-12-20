---
failure: The answer to his Pixel 11 Pro question was posted in its thread but filed nowhere for him to read, and the thread closed itself on it the same second, so he believed the question was dropped.
date: 2026-12-20
fix_commits: []
cause_status: confirmed
---

# "You completely missed one of my request"

## What was seen

At 1:00 AM Eastern on Dec 20 Tejas asked, in an Action Button capture, why he had been
recommended the Pixel 11 Pro when MKBHD called it the worst phone. The Inbox split the capture
into two threads, routed the question into "Why was the Pixel 11 Pro recommended when MKBHD calls
it the worst phone?", linked a thread request to it, declared an `asked` question, and sent it to
the phone session (request c141c430-7182-42c7-aebe-384d817e4d46) as an information-only request.
At 1:01:35 the agent's full answer was posted in that thread (post
`post:forward:08020baa-c9a2-4d4c-af0c-b94d583780f9`, under the routed copy of his capture). At
1:01:36 the thread closed itself: "Everything asked here is finished". Its To read and Needs you
counts were zero; the asked question ended as `expired` ("The request it was for closed"). At
5:31 AM he wrote "You completely missed one of my request".

## Cause

The owner files an agent's final answer for him (a reading item, which also takes the thread's
notification slot) unless the answer is quiet. Since 2026-10-14 every informational final was
treated as quiet ("Information-only answer posted in the thread; no separate alert"), meant for
routine research. So nothing was filed; closing the request expired the asked question; with no
open request, nothing waiting on him and no work running, the thread closed itself. The answer
existed only inside a closed thread.

## Fix

Information-only limits what the answering agent may do, not whether he reads the answer. An
informational final whose dispatch owns an `asked` question, or is linked to a thread request whose
source is his own message, is filed like any other answer: one reading item he reads, which keeps
the thread open until he has read it. Unlinked research stays quiet.

Follow-up the same day: the router could still end an unread answer with `topics question settle` (answered, withdrawn, declined, deferred). That command now refuses an open reading item; only his Read, or `topics acknowledge` citing his message, ends it, and `superseded` needs the newer reading that replaces it.

## Acceptance scenario

- **Seed:** an Inbox thread rooted in his question, a thread request sourced from it, an
  information-only dispatch linked to that request with an `asked` question.
- **Action:** the worker sends its final informational answer.
- **Expected:** the thread has one open reading item naming the answer post and stays open; the
  answer takes the thread's notification slot. An unlinked informational answer files nothing.
- **Replayable offline:** yes (`bot/scripts/informational-answer-reading-fixture.ts`).
