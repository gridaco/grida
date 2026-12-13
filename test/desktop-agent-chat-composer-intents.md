---
id: TC-DESKTOP-AGENT-CHAT-016
title: Composer intent selection preserves the draft and starts no work
module: desktop
area: agent-chat
tags: [agent-chat, composer, plan, goal, side, keyboard, focus]
status: untested
severity: high
date: 2026-11-11
updated: 2026-11-16
automatable: true
covered_by:
  - editor/kits/composer/composer-command-selection.browser.ts
  - editor/lib/agent-chat/native-chat-controller.test.ts
  - editor/app/(dev)/ui/components/composer/desktop-demo.browser.tsx
---

## Behavior

Plan and Goal are composer intents. Explicit slash-menu selection adds a
removable badge without sending a message, starting inference, or replacing
the rest of the draft. Keyboard and pointer selection have the same result.
`/side` is not an intent: choosing it, or sending it, shows a side chat at
once and adds no badge. `/side` alone shows the side chat used last or opens
one; `/side` with a question opens a new side chat for it.
Permissions and effort remain independent. Goal limits are visible before
starting; cancelling customization keeps the unsent intent.

The compact sidebar keeps history and chat actions in its header, with model
selection beside Send. Narrow layouts retain Send and accessible icon controls.
A connection must finish starting before its commands become available.
After that, the `/` menu lists the same commands whether the chat is idle or
the agent is working: a command that has to wait says so when chosen instead
of disappearing.

## Steps

1. Open a native workspace chat and select a configured model. Wait for the
   connection to finish starting. Check that the header contains the chat list
   button, title, and options menu, with the model in the composer. Open the
   chat list and check for **New chat** above the divider and saved chats.
   Dismiss it and focus the composer, then swipe right over the chat pane on
   a Mac trackpad. The list follows the swipe. Reverse before lifting to return
   it to the edge. Hold short of halfway across the list column and release to
   return to the starting edge. Hold at or past that midpoint and release to
   settle at the opposite edge. The empty dismiss area is outside the list column.
   Release past halfway while opening, then swipe left a few pixels before the
   animation finishes. The list follows from its
   visible position and closes on release. Swipe right again to open it.
   Swipe left until it is offscreen. Hold there, then reverse with fingers
   still down. The list follows immediately. Swipe again and lift while the
   list is still partly visible. As it slides closed, start a second swipe in
   the opposite direction. The list follows from its visible position. When
   only a sliver is visible, pull it back a few pixels at a
   comfortable speed and release. The list slides the rest of the way open.
   Close it again with a swipe. Focus stays in the composer and the
   chat list button gains no focus ring.
   Click empty space beside the composer toolbar. The caret appears in the
   draft. Clicking a toolbar button still operates its own control.
2. Type `Keep this draft /plan` and press Enter on the slash-menu item. The
   Plan badge appears; `Keep this draft` remains editable. No turn starts.
3. Remove Plan, type `/goal`, and click its slash-menu item. Goal appears,
   the slash trigger disappears, and no turn starts.
4. Hover the Goal badge: its icon turns into ×. Click it. Goal disappears and
   no message or model request has been created. There is no goal form.
   4a. In an open chat, type `/side` and choose it. No badge appears: a
   **Side chat** tab opens at once in the workbench with the caret in its
   message box (see TC-DESKTOP-AGENT-CHAT-023), and the `/side` text leaves
   this composer. The main conversation gains no message and no turn starts.
   Back in the chat pane, send `/side What did we decide?`. A second side
   chat tab opens and sends the question there; this composer is cleared and
   its **Plan** setting is unchanged. Choose `/side` again: the second tab
   comes forward and no third opens. In a new chat that has not been sent
   yet, `/side` is not offered.
5. Choose Ultra in the model popover. Planning and permission choices remain
   separate. Open chat history and rename a saved chat through Chat options.
6. Narrow the window. Send, the model picker, the attachment menu, and chat
   actions remain usable. Pending questions and access requests keep their
   own controls when present.

7. Select `/goal`, type an objective and send. The message shows **Sent as
   goal** under it, and hovering it shows its send time with Copy and Edit.
   A strip above the composer reads **Pursuing goal** with the objective,
   elapsed time and clear, pause, and edit buttons. Pause: it reads
   **Paused goal** with a resume button. Edit: the objective opens as text;
   Save changes the strip's objective. Reopen the chat: **Sent as goal**
   remains on the same message.
8. While a turn runs with an empty composer, verify that the primary button
   is a square Pause. With **Queue** selected under **Settings →
   Personalization → Follow-up behavior**, type a correction. Verify the
   ordinary Send arrow is the only send button. Press Enter and verify a row
   appears above the composer. An eligible row offers **Steer**, a
   trash button and a “…” menu with Edit, Move up and Move down. Choose
   **Steer** on the row and verify it leaves the queue and appears in the
   running turn.
   With the turn still running, select Ultra and click the Send arrow to
   queue two corrections. Verify neither row shows an effort label.
   Choose **Steer** on one of those rows. Verify the
   correction appears once in the running turn, which keeps its settings.
   Leave the other message queued and verify it starts its own Ultra turn.
   Set the preference to **Steer** and verify both clicking Send and pressing
   Enter steer eligible drafts. Confirm the preference after reopening Settings.
   With a scripted turn that finishes between Send and admission, verify the
   correction queues once with its original settings, shows the reason, and
   appears as a separate turn after reopening the chat.
   8a. Pause a running turn with an empty composer. The primary button becomes ▶
   at once, before the pause has settled. Choose ▶ immediately: the same turn
   continues (no new user message), and its new reply streams below anything
   it said before the pause. Pause again, then type and send a message instead: the paused
   turn shows **You stopped** and the new message starts right away,
   ahead of any queued messages, which run after it.
9. Queue three messages while a turn runs. Hover a row: a grip appears at its left; drag the last
   row to the top and the order sticks after the queue refreshes. The grip is
   also keyboard reachable: Space picks up, arrow keys move, Space drops and
   Escape cancels. After a reorder settles, moving the rows back to their
   earlier order must keep that order rather than reviving a previous drag.
   The local composer playground demonstrates this without a running agent;
   **Reset examples** restores the original queue after a drag. Choose
   **…** → **Edit**. The item disappears from the runnable queue and its
   text opens in place of the draft in the main composer. The usual composer
   controls stay in place. Let another item run while editing. **Send** or Enter
   returns the revision at its reserved position among the surviving items.
   Escape or undoing entry into the edit restores the original. The ordinary
   draft, attachment and mode chips return. An unconfirmed operation offers
   Retry. Reopen the chat during
   editing and verify **Continue editing** and **Restore original**.
   Edit a queued image caption and verify that saving or clearing its text
   preserves the image and captured settings. A text-only message cannot
   be saved empty. Add several files and remove one existing attachment, then
   save. Verify each remaining card and its order. Cancel another attachment edit
   and verify the original cards and the ordinary draft return.
   The messages run in the new order. When an interruption
   holds the queue with no turn running, it shows **Queue paused because you
   interrupted** with **Resume**, and the empty composer's primary button is ▶.
   A queue left waiting with nothing paused (for example after a restart)
   shows **Queued messages are waiting** instead. Starting a goal in a new chat
   shows only the goal's **Starting goal** row, never a paused queue.
10. Commands during a running turn. Start a turn that takes a while, then type
    `/` with the turn still running. The menu lists the same commands as in an
    idle chat (`/plan`, `/goal`, `/side`, and `/stop`, `/compact`, `/fork`
    where offered). Verify the list stays the same after queueing a message
    or changing the follow-up preference.
    10a. With **Steer** preferred and available, choose `/plan`.
    Type `Investigate the export` and send. It appears above the composer as **Plan · Investigate the
    export** and runs in Plan after the current turn. Verify the **Steer**
    preference still applies to the next eligible draft.
    10b. Choose `/goal`, type an objective and send. The objective appears in
    the queue as **Goal: …** and the strip reads **Goal waits in the queue**.
    Choosing `/goal` again says a goal is already waiting. Remove the queued
    goal with its trash button: no goal starts. Send a goal again during the
    turn and leave it: when the running turn and any earlier queued messages
    finish, the goal starts and the strip reads **Pursuing goal**.
    10c. Choose `/fork`, then `/compact`, while the turn runs. Each shows that
    it is unavailable while the agent is working, and nothing starts. Typing
    `/compact` and sending it behaves the same.
    10d. In a chat with no background process running, choose `/stop`. A status
    line says no background processes are running; the turn keeps going.
    10e. In an idle chat with earlier conversation and an open, empty queue,
    send `/compact`. The composer clears while **Compacting context** is
    visible. Send a follow-up while compaction runs. It appears in the queue
    and starts after compaction settles. The transcript retains the summary
    entry and the earlier conversation.
11. The ring beside the model picker shows context use once the model's window
    is known; hover for the percentage, click for the breakdown. Scrolling the
    chat fades content at the top and bottom edges. No **Execution details**
    panel appears under turns.

## Notes

The real local Electron interaction pass verified steps 1–6 with existing
retained chat content and zero additional model turns. Pending-interaction
semantics retain their separate queue and approval regression obligations.
