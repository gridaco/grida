---
id: TC-DESKTOP-AGENT-CHAT-017
title: Finished turns collapse their work and keep the answer visible
module: desktop
area: agent-chat
tags: [chat, transcript, progress, history]
status: verified
severity: high
date: 2026-11-12
updated: 2026-11-20
automatable: partial
covered_by:
  [
    editor/lib/agent-chat/turn-activity.test.ts,
    editor/lib/agent-chat/response-cards.test.ts,
    editor/lib/agent-chat/native-chat-controller.test.ts,
    editor/scaffolds/desktop/workbench/native-chat-focus.browser.tsx,
  ]
---

## Behavior

While a native turn runs, its commentary and actions stay in view as they
happen. When it finishes, that work collapses beneath one header such as
**Worked for 12s**, and the final answer stays visible below it. Expanding the
header shows the recorded commentary and actions in their original order;
consecutive actions read as one line such as “Read files, searched”, which
expands to each call and its outcome. A turn that finished normally with only
its answer shows no header or divider. A stopped turn shows **You stopped**
with its partial work in view and nothing to expand.

Every turn with recorded work keeps its own header, including after reopening the chat and on
earlier pages. Stopped and failed turns say so in their header. A pending
question or approval stays actionable outside the collapsed work. An answered
question appears inside the turn's work as a user bubble with the original
question quoted above the reply. Expanding,
collapsing, paging and reopening only read recorded work: none of them repeats
an action or requests another model response. There is no separate execution
details panel; images the latest turn produced appear below its answer.
When a successful turn creates a saved chat, its final answer also has a card
that opens the destination. The card can show that chat working after the
originating turn has finished.

## Steps

1. In a native workspace chat, ask for a task that reads a file. Approve the
   read if asked. While it runs, confirm the commentary and an activity line
   appear. When it finishes, confirm a **Worked for …** header with the answer
   visible below it and the commentary hidden.
2. Select the header. Confirm the commentary and activity line appear in
   order. Select the activity line and confirm each call and its outcome.
   Collapse it again.
3. Send a second task that uses tools. Confirm both turns show their own
   collapsed header and answer. Expand one and hover each message inside it:
   only the final answer shows Copy and its time, once the turn has finished.
4. Start a long task, pause it with the composer's main button, then send a new
   message. Confirm the paused turn's header reads **You stopped** and its
   partial text stays in view, not collapsed.
5. Send a request the model service rejects. Confirm a **Failed** header.
6. Quit and reopen Desktop, then reopen the chat. Confirm every turn keeps its
   header and collapsed state. Scroll up in a long chat and confirm earlier
   turns load grouped the same way.
7. Confirm none of steps 2, 6 sent a new model request.
8. Answer a question while the agent is working. Check that the reply quotes
   the question. After completion, expand **Worked** to find the same bubble,
   then collapse it and confirm the final answer stays visible.
9. Ask the agent to create a saved chat and have it check some files. After
   the originating answer finishes, confirm the destination card is directly
   below it. If the destination is still working, wait for its status to
   change and check that the card updates. Open it with Enter and verify the
   correct chat opens. Return to the originating chat and confirm the card
   is still under the same answer.
