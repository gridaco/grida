---
id: TC-DESKTOP-AGENT-CHAT-029
title: Model choices refresh when opened and after returning from Settings
module: desktop
area: agent-chat
tags: [agent-chat, models, providers, settings, focus]
status: untested
severity: medium
date: 2026-11-15
updated: 2026-12-28
automatable: false
covered_by:
  - editor/scaffolds/desktop/settings/agent-settings.browser.tsx
  - editor/scaffolds/desktop/workbench/native-chat-controls.test.tsx
  - editor/scaffolds/desktop/workbench/native-chat-focus.browser.tsx
  - editor/scaffolds/desktop/workbench/native-chat-subscription.browser.tsx
  - desktop/src/main/native-subscription-profiles.test.ts
  - editor/lib/agent-chat/native-chat-controller.test.ts
---

## Behavior

Home and workspace composers show a compact loading placeholder until the
initial catalogue and selection are known. A failed first read offers Retry in
the toolbar. A loaded empty catalogue can still resolve to Default model. The
draft stays editable through these transitions.

Model choices stay current without a permanent refresh button. Entering the
model list reloads its choices; opening the chat's effort settings alone does
not. Returning to the Welcome or chat window after changing providers in
Settings reloads the choices as well. The current model and unsent message stay
selected while choices reload. A reload failure preserves the previous choices
and offers a compact Retry action inside the model list.

A ChatGPT Subscription sign-in started from the composer, picker, or a
separate Settings window updates an open picker when Main settles. A saved
subscription model appears as one available row when the current account
offers it, including after switching accounts. The composer keeps the draft
and waits for an explicit Send.

For an explicit current connection, the list opens with up to five of that
connection's models, including the selected model. Show all models reveals
the full catalogue grouped by provider and Default. The expanded list stays
open until leaving or closing the picker.
The picker has one settings shortcut. With agent selection, Agent settings…
opens Agents and its LLM Providers shortcut. On Grida-only builds, Manage
models opens LLM Providers directly from the expanded list when the host
supports it. Both paths reuse the same Desktop Settings window.
Search always covers every connection, and clearing it restores the chosen
list view. Without a known current connection, the full list appears.

## Steps

1. Run Desktop with the authenticated local development setup and at least one
   configured model connection. Open the Welcome model picker.
2. Expected: the searchable model list appears with no Refresh models footer.
   Close and reopen it; its choices reload without changing the selected model.
3. Open a workspace chat and prepare an unsent message. Open its model picker.
4. Expected: the effort panel appears with no refresh footer. Enter the model
   list using the model name; its choices reload and the draft is preserved.
5. Open Settings in another window and add or remove a provider connection, or
   change the models registered for a custom endpoint. Return to the chat.
6. Expected: the model list reflects the saved settings without a manual
   refresh. The chat's model is not silently switched. Repeat from Welcome.
7. Make the catalogue read fail using a controlled host fixture, then reopen
   the model list.
8. Expected: previous choices remain visible and a compact error with Retry
   appears. The effort panel does not show that retry action.
9. Restore the catalogue read and select Retry.
10. Expected: choices update, the error disappears, and the existing selection
    and draft are preserved. Opening the list while a focus-triggered reload
    is pending shares the same read rather than launching duplicate requests.
11. Select a ChatGPT subscription model with other providers also configured,
    then reopen the model list. Confirm only up to five subscription models
    appear, including the selected model, under ChatGPT Subscription.
12. Use Show all models. Confirm each provider has its own heading and its
    models together underneath, with Default above the provider groups. Confirm
    there is no Show fewer models action. Close and reopen the picker to return
    to the shortlist without changing models.
13. From the shortlist, search for a model from another provider. Confirm it
    appears under its provider heading without needing Show all models; clear the search and confirm
    the shortlist returns. Repeat after expanding the full list and confirm
    clearing search keeps the full list. Confirm an unmatched search shows a
    helpful empty message, and keyboard navigation can reach Show all models.
14. Select a model beyond the first five of its connection and reopen the list.
    Confirm it remains visible and checked. Selecting it returns to effort in
    the same popup. Close and reopen; the model list starts compact again.
15. After selecting a non-default Gateway model or another provider, use Show
    all models again. Confirm Gateway and the other configured connections
    remain listed; catalogue refresh must not depend on a default-model
    worker still running. Confirm the current selection and draft remain.
16. With an unsent draft, choose Show all models. On a build with agent
    selection, verify that only Agent settings… appears as a settings action.
    Open it and choose LLM Providers below the agents. On a Grida-only build
    with native Settings, use Manage models instead. Check that the picker
    closes, the chat and draft stay in place, and opening Settings again
    focuses the same window. Check that Cmd+Comma also focuses that window.
17. With a controlled subscription fixture, keep a message queued and delay
    the current account response. Serve a newer Models V2 snapshot with a
    different Codex minor or major version and unchanged selector minima.
    Offer one additional compatible selector only at the new version. After
    refresh, reopen Show all models on Home and in a workspace. Verify the
    new choice appears in both, an unoffered model stays hidden and releasing
    the delayed response leaves the new choices intact.
18. Restart with public catalogue downloads disabled and the account fixture
    reachable. Verify the added choice persists from the cached snapshot.
    Re-enable downloads and serve a newer snapshot without the Codex version.
    Verify the account query uses the bundled version and the additional
    choice disappears. The queued message must keep its account and selector.
19. With a controlled subscription fixture, open Settings and then return to
    a chat using an explicit subscription model. Type a draft and open its
    model list. Have the fixture reject renewal and read choices twice.
    Confirm the reconnect action remains visible in the picker and composer.
20. Reconnect from Settings as a different account and workspace that still
    offers the selected model. Keep the chat picker open to see browser
    sign-in followed by **Checking models**. Confirm one available row for
    the saved model, the original draft and history, and an enabled Send
    button as soon as the refreshed offers arrive. Check the fixture received
    no inference during reconnection. Click Send once and confirm the current
    account gets one request with the saved model, effort, supported speed,
    draft, and earlier messages. Reopen the chat and verify its saved choice.
21. Repeat from Home and confirm the default model and unsent draft stay
    selected. Repeat with a current account that does not offer the saved
    model. Confirm the composer preserves the draft and prompts you to choose
    an available model.
