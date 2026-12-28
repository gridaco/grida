---
id: TC-DESKTOP-AGENT-CHAT-041
title: Keep the owning agent and draft when moving between workspace chats
module: desktop
area: agent-chat
tags: [chat, workspace, history, pop-out, streaming, notifications]
status: untested
severity: high
date: 2026-12-27
updated: 2026-12-29
automatable: true
covered_by:
  - desktop/scripts/desktop-local.test.ts
  - desktop/scripts/start-dev.test.ts
  - desktop/scripts/acp-agent-preferences.test.ts
  - desktop/scripts/acp-bridge-preload.test.ts
  - desktop/src/main/desktop-preferences.test.ts
  - editor/scaffolds/desktop/settings/agent-settings.browser.tsx
  - desktop/src/main/acp-workspace.test.ts
  - desktop/scripts/acp-chat-windows.test.ts
  - desktop/scripts/acp-navigation.test.ts
  - desktop/scripts/home/chat-request.test.ts
  - desktop/scripts/home/desktop-agents.test.ts
  - desktop/scripts/home/notification-window.test.ts
  - desktop/scripts/acp-catalog-activity.test.ts
  - desktop/src/main/agent-notifications.test.ts
  - desktop/src/main/agent-notifications-policy.test.ts
  - desktop/src/main/acp-desktop-tools.test.ts
  - desktop/src/main/desktop-entry-window.test.ts
  - editor/lib/agent-chat/acp-model-cache.test.ts
  - editor/scaffolds/desktop/workbench/acp-chat-controller.test.ts
  - editor/scaffolds/desktop/workbench/chat-layout.browser.tsx
  - editor/scaffolds/desktop/workbench/native-chat-focus.browser.tsx
  - editor/scaffolds/desktop/workbench/native-chat-subscription.browser.tsx
  - desktop/renderer/acp-workbench.test.ts
  - editor/scaffolds/desktop/workbench/workspace-chat-workbench.test.ts
  - desktop/src/main/agent-notifications.test.ts
  - editor/scaffolds/desktop/workbench/acp-chat-pane.browser.tsx
---

## Behavior

A project has one chat list. Opening a saved conversation returns to the
agent that owns it, including its draft and editor tabs. A change of window
must never send a message, transfer an approval or expose a different
project's chats. A fresh composer has no saved conversation selected.

## Steps

1. On Apple silicon, run `just desktop` with one configured Grida connection,
   both local agents installed and a disposable project with two text files.
   Open **Agent settings…** from the Home model menu. Check that Grida, Claude
   and Codex are available. The same choices should appear with `just desktop hot`.
2. Set Grida in **Settings → Agents**. Send a short message, open one file and leave
   a second message unsent. Choose **New chat** and check the drawer. No
   saved row should be selected. Grida titles start at the left edge with
   no agent icon or space reserved for one. Repeat with Claude and Codex
   using the other file. Check that only Claude and Codex have icons in the
   mixed list, in search and in **Archived**.
3. Pop out chat, search for Grida and open the first chat. Verify its reply
   and file tab. Type a different unsent draft in the saved Grida chat window.
   Open the Claude conversation from the detached drawer. Check its own reply,
   text and tab. Return to the project, reload and check that no extra turn
   ran. Reopen Grida in each window. Each window should show its own text.
4. Archive one local and one Grida conversation. Open the drawer as the
   menu closes. Check that search finds neither chat until **Archived** is
   selected. Open and restore just one. Check that the other remains archived.
5. Open a different project and verify that none of the previous chats appear.
   Return to the original project. Check its current conversation and draft.
6. Reopen the project with the Grida model connection unavailable. From a
   local chat, open the saved Grida chat. Open another file while the saved
   reply is visible. Check that the file stays with Grida when switching back
   and forth. Try the same in a new Grida chat before connecting a model.

## Home and new chats

1. Start the Desktop development preview from Home. Open the model menu
   and click **Agent settings…**. Choose a local agent. Verify that Home
   loads its model without a click, including after a restart. No agent
   picker should appear in the Home heading or composer. Repeat with the other
   local agent. Send a distinct short message to the selected project.
   Check the agent, settings and one reply, then reload. There must be no
   second send.
2. From Home, send a Grida message to a workspace previously used with a
   local agent. Check the Grida thread. Reopen the local conversation and
   confirm it received no additional message.
3. With Codex or Claude as the default, open a new workspace from Home.
   The first agent shown should be the default. No other agent's name,
   icon or editable composer should flash while the chat opens.
   Repeat with no Grida model connected. With the sidebar narrow and
   then wide, click the centered icon or name. The menu
   should have just the agent rows, with a trailing check beside the default.
   Press Escape and confirm nothing changes. Switch from Grida to Claude
   to Codex and back. Check the saved choice in Settings and change it
   there too. Check that the list button, pop-out, input and Send stay in
   place during model discovery. Repeat in a pop-out. A change to a
   different agent must leave one usable chat window.
   Type a draft and change the default again. Check that the draft stays
   with its agent. Choose **New chat** from the list. Confirm it opens the
   new default without taking an earlier unsent draft. Repeat in Videos.
   Return a pop-out with an unsent draft after changing the default.
   Clearing the draft alone should leave the current agent in place.
   Choosing the checked default again should switch the now empty chat once.
4. Pop out the empty Grida draft while the model is loading. Type, return it,
   edit the text, then pop it out again. The draft follows the window. No
   conversation starts and no message is sent.
5. Set Claude as the default and type a draft on Home. If offered, select **Full access**
   and check the named agent and project. Cancel and check the draft and
   previous access. Confirm instead, then change agents or projects. The
   approval should stay behind. Return to the original agent and project,
   confirm again and send. Check **Full access** in the new workspace chat,
   one send and no second confirmation. Repeat with Codex. If the setting
   changes before the session opens, the message should remain unsent.

## Installation changes

1. With no local agents installed, open a new chat and pop it out. Check
   that the Grida icon is static in both places, with no button or chevron.
   In **Settings → Agents**, verify that Claude and Codex are disabled and
   each shows **Not installed**. Check that **Set up ↗** opens the matching
   official CLI guide in the system browser and leaves Grida selected.
2. Make one local agent available and return. The row should enable and
   the setup link should disappear. The quick picker should offer just
   Grida and that agent. Choose the local agent.
3. Make the selected agent unavailable and return. The agent should stay
   checked and disabled in Settings, including after a reload. Check that
   Home and the empty chat retain its identity. Reinstall it and confirm
   that it works without another selection. Repeat the removal, then
   explicitly choose Grida and verify that the new default sticks.

## Sending while connecting

1. Send a first message in a new Claude chat. Check that the message appears
   once in the transcript and the composer clears before the agent connects.
   Type a second draft, reload and check that the first message gets one
   reply and the second stays editable. Repeat in a Codex pop-out.
2. Stop another send while connecting. With an empty composer the original
   returns there. With a newer draft, verify that **Edit** cannot overwrite
   it. Clear the draft and use **Edit** to restore the first message.
   Reopen the project and check that nothing ran automatically.

## Running chats

1. In a workspace opened from Home, start a long Claude reply. Reload after
   the first words appear. Check that the earlier words remain and the reply
   continues under the same user message.
2. Open a new Codex chat and start another long reply. Switch to Grida and
   check that both chats show activity. Reopen either one and check that
   messages and tools from the other chat never appear there.
   Expand a completed turn that used a command. Check that the command and
   any public progress updates appear in order, with no **Reasoned** rows.
   Reload and check the same turn again.
3. Pop out a running chat. Reload the workspace, reload the pop-out and
   close the pop-out. Check that the same chat continues in the workspace.
4. Close the workspace while a reply is streaming. Keep Grida running.
   Reopen the project from Home with an empty composer. Check for progress
   made while closed and exactly one copy of the prompt and reply. A reply
   completed in the background should stay unread until opened.
5. Leave a tool approval pending and queue a follow-up. Switch chats and
   check the input indicator. Return, reload and answer the request once.
   Check the follow-up runs once in that chat. Stop one of two running
   chats and check that the other continues.
6. Repeat with the agents reversed. Quit the app mid-reply and reopen the
   workspace. Check that no prompt is sent automatically. Sign out or forget
   a test workspace and check that its live turns cannot be reattached.

7. Stop a local chat just as its answer arrives, with another message queued.
   Check that the queue stays paused and a completed reply is still readable.
   Compare a confirmed refusal with a disconnect before confirmation. Only
   the latter needs review. Reopen each chat and check that the outcome
   remains clear without another send.

## Settings while a reply runs

1. With each local agent, start a slow reply. Change model, effort and
   access while it runs. Queue a message. Change the choices again and
   queue a second message. The running reply should continue uninterrupted.
2. Reorder the messages, edit the first one's text, then reload the window.
   Verify that the edit shows the original settings, each message runs once
   with its own choices and the composer keeps the last choices you made.
3. With a different choice selected, steer a correction. Check that it
   reaches the current turn with its original settings. Choose Plan while
   the agent is acting. Check that the Plan request stays in the queue.
4. Stop with a message waiting and reopen the project. Resume with an
   unavailable model or a mode requiring fresh confirmation. Check that
   the message stays in the queue until the choice is available and the
   required confirmation has been given.

## Model discovery on return

1. Let Claude and Codex report their models. Choose a model in a chat,
   quit Desktop and reopen the project. Check that the picker shows that
   selection during discovery. Repeat on Home and in a pop-out.
2. Search the previous list while it refreshes. Check that the search
   survives and only current options can be selected. A removed model
   must disappear. Send during discovery without choosing a model and
   confirm the agent receives no setting change from the cached list.

## Background notifications and read state

1. With system notifications enabled, start work in Claude and Codex and
   switch to Grida. Check the chat list while it stays open. When each reply
   finishes, expect its own notification with the chat title and a plain-text
   excerpt. Use a reply with a browser completion marker, a sentence and a
   table or download links. Check that the sentence appears without the
   marker, table syntax or download controls. A table alone should show
   readable cell values. Click each notice and check the full formatted
   reply, draft and agent. Repeat from a pop-out and from a Grida reply
   while viewing Claude.
2. Keep a reply off screen or the window blurred. Check the unread indicator
   until you see the reply in the focused chat. Choose **Mark unread** and
   dismiss the menu. The marker should stay until you revisit the reply.
3. Check a question in another chat and an approval while the project is in
   the background. The question shows its text. The approval shows no tool
   details. Click to review the request. Stop a turn and check for silence.
4. Close a project without quitting Grida. Click a notification and check
   that the original chat opens once. Repeat with a Videos project. Sign out
   or forget the test project and check that a previous notification cannot
   restore its chat.
