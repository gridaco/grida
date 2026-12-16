---
id: TC-DESKTOP-AGENT-CHAT-037
title: A received message keeps its sender when the person switches projects
module: desktop
area: agent-chat
tags: [chat, navigation, activity, approvals, accessibility]
status: untested
severity: high
date: 2026-12-16
updated: 2026-12-17
automatable: true
covered_by:
  - editor/scaffolds/desktop/workbench/native-chat-focus.browser.tsx
  - editor/scaffolds/desktop/workbench/native-activity-timeline.browser.tsx
  - desktop/src/main/chat-catalog-ipc.test.ts
  - crates/grida-agent/tests/process/chats/delivery.rs
  - crates/grida-agent/tests/process/chats/review.rs
  - desktop/src/main/native-desktop-agent.test.ts
---

## Behavior

In separate project windows, a person can check where an incoming message
came from without losing either draft or opening an unrelated chat with the
same name. A long message has a readable preview and expands in place.
Only an explicit choice of a currently accessible source may change focus.
A closed temporary source leaves the accepted text available.

## Steps

1. Open two disposable project folders in Desktop. Create a saved chat
   called Film master in each and a chat called Colour pass in the second.
   Narrow the second chat pane and leave an unsent draft there.
2. In the first Film master, select **Auto**. Ask Grida to send two paragraphs with a unique
   phrase in the second paragraph to Colour pass in the second project.
   Delay the automatic reviewer, then return an allow decision. Expect one
   activity row throughout. No approval card, attention badge or notification
   should appear, even briefly.
3. Keep typing in Film master while Colour pass replies. Expect no change
   of focus. Expand the sent activity with the keyboard. Check that it
   finishes in place and that opening the details alone keeps your draft.
4. Switch to Colour pass. Expect the original unsent draft, one attributed
   input and the reply. Locate the unique phrase with Find. Close Find,
   expand and collapse the message, and check it in both appearance modes.
   The label and original line breaks must stay readable at 200% zoom.
5. Rename the first Film master, then reopen Colour pass. Tab to its source
   link and press Enter. Expect the renamed first chat in the correct
   project with its draft intact. The namesake in the second project must
   stay untouched.
6. Return to Colour pass and select **Auto**. Ask a private question in a
   temporary side chat so its tab title includes a distinctive word.
   Verify the side composer has no access picker. Have it send one sentence
   without that word to Main. Allow the review in Auto. Close the side
   chat. Verify that its message remains and its private title is gone.
   Clicking the attribution cannot reopen or replace the discarded conversation.
7. In Film master, choose **Ask for approval**. Send a new correction.
   Inspect the folder, linked chat, IDs and message. Decline and confirm
   nothing arrives. Ask again and choose **Allow once**. Expect exactly
   one correction and one attributed input.
