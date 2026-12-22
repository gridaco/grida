---
title: Make videos with an agent
sidebar_label: Overview
sidebar_position: 0
description: Edit a video with an agent in Grida Desktop. Point to a frame, ask for a change, and review the revised cut in the same workspace.
keywords: [Grida Videos, agentic video editor, video editing with AI]
tags: [user-facing, desktop]
format: md
---

# Make videos with an agent

Make the film together. In Grida Videos, you and the agent work on the same
project. Build a first cut with the agent, shape it by hand, and give feedback
directly on the picture or timeline. The open editor refreshes when the agent
saves a change, so you can play the revised cut and decide what to change next.

## Point to the edit you want

Say the title card goes by too fast. With Chat in **Act**, skim to the clip
and right-click it. Then send a note like this.

> Hold this title card for one more second. Keep the cut after it sharp.

Grida sends the clip reference and the time you pointed to with your note.
Play through the transition after the agent makes the change. If the title
still feels rushed, point to the new cut and keep going in the same chat.

## Work at the level you want

Start with a direction like “Make a 15-second trailer from these three
clips.” Drag the source files from Media into Chat so the agent knows which
ones you mean. As the cut takes shape, switch to specific feedback. Draw around
text in the preview and ask for more contrast, or point to a cut and ask for a
different rhythm. You can also adjust the cut yourself and pick up the
conversation from there.

For animation, ask the agent to edit the `.nothing` scene files. Try “Delay
only the second character’s wave by six frames” or “Reveal the brush stroke
without stretching the ink.” Play the shot again to check the timing.
See Nothing’s guides to
[character motion](https://nothing.graphics/docs/film/character-motion) and
[brush strokes](https://nothing.graphics/docs/format/spec/brush-strokes).

## Make another cut from a list

If you have a folder of images and a CSV of titles, you can ask for a
repeatable edit on Apple Silicon Macs and Linux x64.

> Make one shot per row using the image and title in the CSV. Keep the
> Python script with the project and save the new cut in a separate folder.

Open the generated folder in **Videos**. After you change the CSV, ask
the agent to run the script again in a new output folder. This keeps
the changes you made by hand in the first cut.
[Run a local script with the agent](../../agent/getting-started.md#repeat-a-local-task-with-python)

## Try Videos in Grida Desktop

Choose **Videos** from Desktop Home. Videos is a **Technical Preview**.
Features may change between releases. Video editing is available on supported
Mac, Linux, and Windows builds. The Chat workflows in this guide require a
supported Mac or Linux build.

- [Send comments to Chat](./comments.md) to direct an edit from the picture, timeline, or Media.
- [Use the timeline and preview](./timeline.md) to find and review the exact moment you care about.
- [Work with media](./media.md) to give the agent specific files or cuts to work from.

When you’re ready to share the cut, use **Export** in the project header to
save an MP4 on a build that supports it.
