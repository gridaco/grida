---
id: TC-DESKTOP-UPDATE-002
title: Return to an optional update from Home
module: desktop
area: update
tags: [home, sidebar, automatic-updates]
status: untested
severity: medium
date: 2026-12-16
updated: 2026-12-16
automatable: false
covered_by:
  - desktop/src/main/desktop-update-feed.test.ts
  - desktop/src/main/desktop-updates.test.ts
  - desktop/src/main/settings-ipc.test.ts
---

## Behavior

Home keeps an optional update accessible above the account avatar even
after the update window closes. Selecting the indicator opens the native
window. Restart remains an explicit choice there.

## Steps

1. Launch a supported, installed macOS or Windows build with a newer
   compatible release available. Use a slow connection to observe the download.
2. On Home, verify the avatar stays in place as the spinner appears. Focus
   the spinner with Tab and check its **Downloading update…** tooltip.
3. Press Enter to see progress, then close the update window. Switch Home
   tabs and verify the spinner remains. Reopen progress and close it again.
4. When **Update ready** appears, dismiss it. Verify the circular download
   button above the avatar shows the release version on hover or focus.
5. Return to Home after opening a workspace. Select the button twice and
   confirm the same window comes forward without another download or restart.
6. Choose **Restart to update** and verify the new version after relaunch.
   Confirm the indicator is absent when Desktop is current.
