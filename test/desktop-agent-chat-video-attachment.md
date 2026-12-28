---
id: TC-DESKTOP-AGENT-CHAT-026
title: A video attachment shows a poster frame, duration and size
module: desktop
area: agent-chat
tags: [agent-chat, composer, video, drag-drop, reference, history]
status: untested
severity: high
date: 2026-11-15
updated: 2026-12-28
automatable: partial
covered_by:
  - editor/lib/agent-chat/video-attachment.test.ts
  - editor/lib/agent-chat/native-chat-controller.test.ts
  - editor/lib/agent-chat/native-message-parts.test.ts
  - desktop/src/main/native-file-reference.test.ts
  - desktop/src/main/native-agent-process.test.ts
  - editor/kits/agent-chat/reply-media.test.tsx
  - crates/grida-agent/tests/process/file_references.rs
---

## Behavior

A video Chromium can decode (MP4, MOV, WebM, M4V) attaches by reference with a
proper preview: the composer card shows a frame taken half a second in (or
from the middle of a shorter clip), and its type, duration and dimensions. The
preview is read locally from the person's file, with no network, and gives up
after a few seconds. The sent message shows the same frame and caption on its
own card outside the text bubble, and keeps them after the chat is reopened.
For a verified project reference the card can play the current file. Without
a verified project path, selecting the preview enlarges only the retained
still. A video that cannot be decoded falls back to its poster or file
card. A supported raster keeps its separate explicit image-perception route.

## Steps

1. Open Desktop, open a workspace, and focus the native agent composer.
2. From Finder, drop a `.mov` of more than 256 KiB, for example a screen
   recording saved inside the workspace.
   - Expected: the card shows a frame of the clip and `MOV · 0:12 ·
1920×1080` (its own duration and size). No size-limit message appears.
3. Type "Describe what happens in this clip; use ffprobe." and send.
   - Expected: the sent attachment shows the frame and caption outside the
     text bubble; the agent inspects the clip with a command at its path.
4. Reload the window and reopen the chat.
   - Play the clip from its card and seek. Check that the caption remains
     visible and the chat and draft stay unchanged.
   - Repeat with a file outside the project. Selecting its poster should
     enlarge the still. It must never open the source or start a model turn.
5. Drop a corrupt `.mp4`.
   - An ordinary file card with no frame still attaches.
6. Drop a small PNG.
   - Expected: the PNG thumbnail card, unchanged.

## Verification

Poster enlargement, separate sent-card layout and reopening behavior are
pending human QA. Decoder, bounds, cleanup and retained-reference tests cover
their own contracts; they do not establish successful playback or verify the
manual interaction. Overall status remains untested.
