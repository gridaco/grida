---
id: TC-DESKTOP-AGENT-CHAT-038
title: Keep a live selection attached to the same turn when moving chat
module: desktop
area: agent-chat
tags: [chat, workbench, svg, pop-out]
status: untested
severity: high
date: 2026-12-26
updated: 2026-12-26
automatable: true
covered_by:
  - desktop/scripts/acp-chat-windows.test.ts
  - desktop/src/main/acp-selection-host.test.ts
  - desktop/src/main/acp-desktop-tools.test.ts
  - editor/scaffolds/desktop/workbench/acp-chat-pane.browser.tsx
---

## Behavior

A chat can leave its workspace window while the editor stays open. A live
selection belongs to the project and the message that captured it. Returning
the chat while an edit is waiting for approval must preserve the request and
its original target. Changing the selection must never redirect the edit.

## Steps

1. Open a disposable folder with an SVG containing two opaque rectangles.
   Choose a signed-in local agent in the Desktop development app.
2. Open the SVG, select the first rectangle and pop out chat. Check that the
   composer shows the selection. Ask the agent to set its opacity to 40%
   using the live editor and leave the file unsaved.
3. When the edit asks for approval, return chat to the main window. Check
   that there is one copy of the prompt and the approval remains actionable.
4. Allow the edit. Only the first rectangle should change. Check the unsaved
   state, then use Undo in the editor. One Undo should restore the rectangle.
5. Repeat the request. Before approving, change the selection to the second
   rectangle. Approving the earlier request should leave both unchanged.
6. Repeat with the other installed local agent when available.
