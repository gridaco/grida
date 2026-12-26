---
id: TC-DESKTOP-AGENT-CHAT-039
title: Apply a Videos comment to its captured project and chat
module: desktop
area: agent-chat
tags: [chat, video, workbench, pop-out]
status: untested
severity: high
date: 2026-12-27
updated: 2026-12-27
automatable: true
covered_by:
  - desktop/renderer/video-comment-submission.test.ts
  - desktop/renderer/video-comment-window.test.ts
  - desktop/src/main/acp-workspace.test.ts
  - desktop/src/main/acp-client.test.ts
  - editor/scaffolds/desktop/workbench/acp-chat-pane.browser.tsx
---

## Behavior

A video comment identifies the frame or clip that was visible when the
user wrote it. It belongs to the selected chat, even when that chat is in
another window. An edit saved to the targeted scene appears in the open
viewer without a reload. The composer draft and other clips stay intact.

## Steps

1. Open a disposable two-clip project folder containing `composition.timeline`
   and two different scenes in the Desktop development app. Choose a signed-in
   local agent. Leave an unsent sentence in the chat composer.
2. Pause on the first frame. Use the comment tool to mark a shape and ask
   for a change to its fill only. Check that the chat shows one picture
   target, the frame number and the note. The composer keeps its draft.
3. Confirm that the viewer and thumbnail update without reloading. Compare
   the files to check the other scene and timeline are unchanged.
4. Pop out chat and reload the project window. Keep the detached chat open.
   Comment on the first timeline clip at a later frame and
   request a second change to another shape. Check the clip name and frame
   on the target chip in the detached chat. Check both changes in the viewer.
5. Return chat to the project. Confirm both targets and the unsent draft
   survive the move. Reopen the folder and check again.
6. Repeat with the other local agent on a fresh copy of the project.
