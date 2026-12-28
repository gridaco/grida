---
id: TC-DESKTOP-AGENT-CHAT-040
title: Inspect a local agent turn across pop-out and restart
module: desktop
area: agent-chat
tags: [agent-chat, local, subagents, transcript, history]
status: untested
severity: high
date: 2026-12-27
updated: 2026-12-29
automatable: partial
covered_by:
  - desktop/src/main/acp-workspace.test.ts
  - desktop/src/main/acp-child-activity.test.ts
  - desktop/src/main/acp-turn-events.test.ts
  - desktop/src/main/acp-transcript-images.test.ts
  - desktop/scripts/acp-chat-windows.test.ts
  - editor/lib/agent-chat/transcript-activity.test.ts
  - editor/scaffolds/desktop/workbench/acp-tool-activity.browser.tsx
  - editor/scaffolds/desktop/workbench/acp-chat-pane.browser.tsx
  - editor/scaffolds/desktop/workbench/chat-layout.browser.tsx
  - editor/scaffolds/desktop/workbench/native-chat-focus.browser.tsx
  - editor/kits/agent-chat/reply-media.test.tsx
  - editor/kits/audio-player/audio-player.test.tsx
  - editor/scaffolds/desktop/workbench/native-tool-media.browser.tsx
  - desktop/src/main/workspace-media-protocol.test.ts
  - desktop/src/main/window-context-menu.test.ts
---

## Behavior

A local chat keeps the same activity in the same order when moved to another
window or reopened. The parent answer is readable without expanding the work.
Child output stays with its author. An image remains visible even when the
turn's details are collapsed. Reopening never runs the commands a second time.

## Steps

1. Use the local development launch in a disposable folder with two short
   text files. Select Claude or Codex. Ask for one child agent to read the
   first file and for the parent to count lines in the second.
2. Pop out chat while the request is in progress. Expand the completed turn.
   Check the child row, the parent command and the final answer. Return the
   conversation to the main window and compare them.
3. If the agent supports image generation, request an inline image. Collapse
   the turn and open the preview. Confirm that closing it restores the chat.
   In Videos, ask Codex for a link to the generated PNG in its output
   folder. The later reply should show the link label without another
   thumbnail. Open the link and check that the saved image opens fullscreen.
   Close it with Escape. Focus should return to the link. An explicit Markdown
   embed should still display inline. A different path with the same filename
   must not show the image. Switch to a different chat and back.
4. Quit the app and reopen the same folder. Check the earlier turn again,
   including any preview. No task should be sent again. Repeat with the
   other agent. Record unavailable capabilities separately.
5. In a project chat and in Videos, ask each agent for an existing project GIF
   using both a Markdown link and an embed for the same relative image path.
   The link opens the project tab when available, or the fullscreen viewer
   in Videos. Only the embed adds an inline image. Select the image to open
   it fullscreen. In both views, right-click the image. Use **Copy Image**
   and paste into an image editor. Reveal the file and check that the OS
   selects the original GIF. Repeat after reloading, popping out and returning
   the chat. An outside file with no retained result should remain unavailable.

6. In Videos, ask for relative links to a project MP4 and MP3. Keep the
   activity collapsed. Check that neither plays until you press Play. Seek,
   change speed, pause and resume each file. Enter and leave fullscreen for
   the video. Leave the pointer over Play or Pause. Check that controls
   fade on playing and paused frames and return on movement or keyboard
   focus. A visible MP3 under 60 seconds and 2 MiB should show a waveform
   when idle. Verify that a longer track stays seekable with its slider.
   Right-click the player background, a button and the seek bar. Reveal
   each original in the file manager without changing the playback position.
   Repeat after reload, pop-out and return.
   Moving a file away and reopening the chat should leave the reply readable
   and show a playback fallback. Web and outside paths must not auto-load.

## Notes

Use the Transcript gallery to compare sizes and themes without starting a
session. It cannot demonstrate a real provider handoff or restart.
