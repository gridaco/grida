---
id: TC-DESKTOP-AGENT-CHAT-039
title: Apply a Videos comment to its captured project and chat
module: desktop
area: agent-chat
tags: [chat, video, workbench, pop-out]
status: untested
severity: high
date: 2026-12-27
updated: 2026-12-29
automatable: true
covered_by:
  - desktop/renderer/video-editor/comments.test.ts
  - desktop/renderer/video-workspace-controller.test.ts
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
viewer without a reload. A follow-up sent while the agent works keeps its
own target. The composer draft and other clips stay intact.

## Steps

1. Open a disposable two-clip project folder containing `composition.timeline`
   and two different scenes in the Desktop development app. Choose a signed-in
   local agent and set **Follow-up behavior** to **Queue**. Leave an unsent
   sentence in the chat composer.
2. Pause on the first frame. Use the comment tool to mark a shape and ask
   for a change to its fill only. Check that the chat shows one picture
   target, the frame number and the note. The composer keeps its draft.
3. While that edit runs, comment on the first timeline clip at a later frame
   and request a change to another shape. If the first comment is still
   sending, check that the second draft stays open with an explanation.
   Send it once the first message appears. Check that one waiting row shows
   the second target and note above the unchanged chat draft.
4. Move the playhead, pop out chat and reload the project window. Check the
   original clip name and frame on the second message in the detached chat.
   Confirm the viewer and thumbnail reflect both changes without a manual
   refresh. Compare the files to check the other scene and timeline are unchanged.
5. While chat is detached, send a new frame comment without text during a
   running turn. Confirm its target appears once in that chat.
6. Return chat to the project. Confirm the targets and the unsent draft
   survive the move. Reopen the folder and check again.
7. Repeat with the other local agent on a fresh copy of the project.
