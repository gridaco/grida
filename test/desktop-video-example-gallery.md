---
id: TC-DESKTOP-VIDEO-001
title: Preview a video example before creating an editable project
module: desktop
area: video
tags: [gallery, preview, keyboard, reduced-motion]
status: untested
severity: medium
date: 2026-12-29
updated: 2026-12-30
automatable: true
covered_by:
  - desktop/renderer/video-projects-controller.test.ts
  - desktop/src/main/desktop-projects.test.ts
---

## Behavior

The Videos gallery lets someone inspect a film before deciding to create
a project. Opening and closing a preview keeps the gallery in place.
Only **Create project…** in the preview opens the destination picker for
an example, even when the film is unavailable. The **Blank** card starts
a new project directly, independent of the gallery.

## Steps

1. Open **Videos**. Check that **New project** starts with a **Blank**
   card with a plus sign, even while examples are loading or offline.
   Select it, verify the folder picker opens without a preview, and cancel.
   Each example card shows a still image and title. Narrow the window
   until the row overflows. Scroll horizontally and use the previous
   and next buttons. Check that cards fade as they cross either edge
   and that snapped cards and titles are fully visible. **Blank** should
   scroll out of view and Recents should stay directly below. Return to the start
   and check that **Blank** reappears. Use the left and right arrow keys
   to move between **Blank** and the examples.
   Hover over one card and check that only that card plays a silent loop.
   Move the pointer away to restore the still. With reduced motion enabled,
   check that the cards stay still on hover.
2. Click a card. Check that the film starts playing automatically in the
   preview dialog and the project picker stays closed. Check that the
   player is on the left and the title, description and tags are on the
   right. Check the film specs above **Create project…**. Narrow the
   window and verify that the details stack below the player and the
   button remains reachable.
   Use Grida’s player controls to pause, seek, change speed and resume.
   Focus the player and check that Space toggles playback without opening
   the project picker.
   Choose **View on website**. Verify that the same film opens in the
   default browser and that the preview stays open in Desktop.
3. Press Escape. Check that playback stops and focus returns to the same
   visible card without resetting the row.
   Press Enter or Space and verify that only the preview opens. Choose
   **Create project…**. Cancel the picker and verify that Recents is unchanged.
4. Preview a different example, choose **Create project…** and select
   a new folder. Check that the selected card
   shows creation progress, the editor opens the project, and it appears
   in Recents on returning to Videos.
