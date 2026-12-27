---
id: TC-DESKTOP-AGENT-CHAT-041
title: Keep the owning agent and draft when moving between workspace chats
module: desktop
area: agent-chat
tags: [chat, workspace, history, pop-out]
status: untested
severity: high
date: 2026-12-27
updated: 2026-12-27
automatable: true
covered_by:
  - desktop/src/main/acp-workspace.test.ts
  - desktop/scripts/acp-chat-windows.test.ts
  - desktop/scripts/acp-navigation.test.ts
  - desktop/scripts/home/chat-request.test.ts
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

1. Use the Desktop development app with one configured Grida connection,
   two installed local agents and a disposable project with two text files.
2. Choose Grida in a new chat, send a short message, open one file and leave
   a second message unsent. Choose **New chat** and check the drawer. No
   saved row should be selected. Choose Claude and repeat with the other
   file. Start a Codex chat and confirm all three icons appear in the list.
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

1. Start the Desktop development preview from Home. Use the picker beside
   **+** in the composer. The heading has no extra row. Select each local agent
   in turn. Confirm that the model loads without clicking it. Send a distinct
   short message to the selected project. Check the agent, settings and one
   reply, then reload. There must be no second send.
2. From Home, send a Grida message to a workspace previously used with a
   local agent. Check the Grida thread. Reopen the local conversation and
   confirm it received no additional message.
3. Open an empty workspace chat with no Grida model connected. With the
   sidebar narrow and then wide, switch Grida → Claude → Codex → Grida.
   Check the centered logo, composer picker, list button, pop-out, input and
   Send. The logo and toolbar choices must agree until the first message.
   They should stay in place, including during model discovery.
4. Pop out the empty Grida draft while the model is loading. Type, return it,
   edit the text, then pop it out again. The draft follows the window. No
   conversation starts and no message is sent.
5. On Home, choose Claude and type a draft. If offered, select **Full access**
   and check the named agent and project. Cancel and check the draft and
   previous access. Confirm instead, then change agents or projects. The
   approval should stay behind. Return to the original agent and project,
   confirm again and send. Check **Full access** in the new workspace chat,
   one send and no second confirmation. Repeat with Codex. If the setting
   changes before the session opens, the message should remain unsent.
