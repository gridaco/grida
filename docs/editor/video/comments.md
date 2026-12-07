---
title: Send video comments to Chat
sidebar_label: Comments
sidebar_position: 1
description: Point to a frame, clip, track, or media item in Grida Videos and send that context to the agent with an optional note.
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
active. Grida carries your note to the new target. Press **Esc** to cancel a
draft or **V** to return to **Select**.

## What the agent receives

| Where you point                     | Context sent with the comment                                                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| A point or region in the preview    | The displayed frame and the point or region. The comment can include a still.                                                |
| The margin around the preview       | The whole displayed frame.                                                                                                   |
| A clip or time on the timeline      | The time you pointed to, plus the clip when you point at one.                                                                |
| A track header                      | That track.                                                                                                                  |
| Empty space below the track headers | The timeline file.                                                                                                           |
| A Media item                        | The item and its source frame when you skim it. If the item belongs to a selection, the comment can refer to that selection. |
| Empty space in Media                | The folder you’re browsing.                                                                                                  |

## Follow up in the same chat

Comments go to the current project chat, including when that chat is
[open in its own window](../../agent/history.md#open-a-chat-in-its-own-window).
Review the edit in the timeline or preview and send another comment when you
have a follow-up.

If Grida can’t confirm the send, a notice appears above the editor. Choose
**Retry** when the original chat is available, or **Dismiss** to clear the
notice. A retry goes to the original chat.
