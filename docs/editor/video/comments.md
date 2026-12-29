---
title: Send video comments to Chat
sidebar_label: Comments
sidebar_position: 1
description: Comment on a frame, time range, clip, track, or media item in Grida Videos and send that context to the agent with an optional note.
keywords: [Grida video comments, frame feedback, video editing agent]
tags: [user-facing, desktop]
format: md
---

# Send video comments to Chat

Show the agent what you mean directly in the editor. A video comment carries
the target you chose into Chat, so “brighten this” can refer to a region of the
picture and “move this earlier” can refer to a clip.

## Point, mark, and send

1. Right-click a target, or press **C** to switch to **Comment** and click it.
2. To mark an area of the preview, drag a box with **Comment** active. The box
   can extend into the margin as long as it includes part of the picture.
3. Add a note if you like. Choose **Send to Chat** or press **Enter**. The
   target appears as a chip on the sent message.

To move an open draft, right-click the new target or click it with **Comment**
active. Grida carries your note to the new target. When you're not recording,
press **Esc** to cancel a draft or **V** to return to **Select**.

## Comment on a time range

Press **C**, then drag left or right on the ruler or across clips. The blue
highlight spans all tracks. Release to open the comment box. The chip shows
the first and last project frames included, for example **Timeline · Frames 48–119**.

Drag again to change the range and keep your note. Press **Esc** during
that drag to keep the original range. Sending or cancelling the comment
clears the highlight. Clips, markers and the playhead stay in place.

## Dictate a note

After you [set up Voice](../../agent/desktop-settings.md#voice-dictation),
choose **Dictate** and speak. While recording, you can do either of the following.

- Choose **Stop dictation** or press **Esc** to review and edit the transcript.
- Choose **Send to Chat** or press **Enter** to stop and send in one step.
  Grida adds the transcript to any text you typed before sending the comment.

If Grida recognizes no speech or you switch chats before transcription finishes,
the draft stays open for review.

## What the agent receives

| Where you point                     | Context sent with the comment                                                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| A point or region in the preview    | The displayed frame and the point or region. The comment can include a still.                                                |
| The margin around the preview       | The whole displayed frame.                                                                                                   |
| A clip or time on the timeline      | The time you pointed to, plus the clip when you point at one.                                                                |
| A time range on the timeline        | The highlighted interval in project frames, across all tracks.                                                               |
| A track header                      | That track.                                                                                                                  |
| Empty space below the track headers | The timeline file.                                                                                                           |
| A Media item                        | The item and its source frame when you skim it. If the item belongs to a selection, the comment can refer to that selection. |
| Empty space in Media                | The folder you’re browsing.                                                                                                  |

## Follow up in the same chat

Comments go to the current project chat, including when that chat is
[open in its own window](../../agent/history.md#open-a-chat-in-its-own-window).
You can send another comment while the agent works. By default, the comment
[waits above the chat composer](../../agent/controls.md#queue-work-for-later)
with its original target. Moving the playhead won’t change the frame or range you sent.
Any draft in the chat composer stays in place.

In Claude and Codex chats, choosing **Steer** under **Settings →
Personalization → Follow-up behavior** lets the agent use your comment
[during the current turn](../../agent/controls.md#steer-the-current-turn).
If steering is unavailable, the comment waits in the queue.

If the first comment is still sending, the second comment box stays open.
Press **Enter** again once the first comment reaches Chat. If Grida can’t
confirm a send, a notice above the editor shows the target and your note.
Choose **Retry** to send the same comment to the original chat, or
**Dismiss** to clear the notice.
