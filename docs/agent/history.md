---
title: Return to work and manage chat history
description: Find and read another Grida chat, send a correction, return an answer from a side chat, or organize your saved conversations.
keywords: [agent chat history, Grida Desktop, branch chat, compact context]
format: md
---

# Return to work and manage chat history

Available in Grida Desktop on macOS and Linux. Clients can fork, compact and
revise chats through the
[client guide](./clients.md#branch-or-revise-a-chat).

Each saved chat keeps its own model connection and effort. Opening it restores
that pair without changing the preference used by the next new chat. A fork
starts with the source chat's selected pair and remembers later changes
independently. Retained running or queued work keeps its accepted settings.

When you send a new message on ChatGPT Subscription, Grida uses the account
currently connected in Settings. Reopening an older chat or switching accounts
keeps your selected model, effort, response speed, draft, and history. The
current account must offer the chosen model and speed. If the model is
unavailable, choose another one. Work already accepted, including queued
messages and Goals, keeps the sign-in and settings it started with.

## Reopen or organize a chat

Open the chat list at the top left of the chat pane. It shows every chat in
this workspace, whichever model it used. Select **Search chats** to open the
search palette for the current page, or choose **Older chats** to browse more. Choose **New chat**
at the top of the list to open a blank draft. The chat is created when you
send its first message. Each chat keeps its own draft when you switch, even
while a send is being confirmed.
Desktop also restores each chat's open tabs and their order. In the development
app, switching agents restores the destination's tabs even while the model
connection is starting. Files opened during that time stay with the chat.
If Grida history is temporarily unavailable in a local chat, the list
retries once automatically. You can still browse the local entries.
Unsaved document edits stay in the workspace window when you switch chats. Browser tabs reopen
at their saved addresses, and a site can ask you to stay before leaving.
You can read the transcript while Desktop loads any pending questions or
permissions. Review them before continuing. [Guide and interrupt work](./controls.md)

On compatible Desktop builds, opening a saved chat can show recent messages
while its model connection starts. The composer and actions that need the
connection become available when it is ready. Older builds read saved messages
once the connection is ready.
When you reopen a workspace, Desktop can also show the last selected chat
while its connection starts if the chat is still active. Archived chats remain
available from **Settings → Archived chats**.

On compatible Desktop builds, a spinner in the chat header or beside a chat
in the list means a turn is running. **Input needed** means there is a question,
permission request, or Library selection you can answer. Both can appear
together while the agent continues other work. An open side chat contributes
to its parent's indicators in the window that opened it. Its tab shows its own
status. The list refreshes while open, including for saved chats you switched
away from. Each indicator clears when its corresponding work or request ends.

In the workspace picker, an unread indicator beside an active chat means a
final reply is waiting or you marked the chat unread yourself. Viewing the
reply in a focused conversation clears the indicator across connected clients.
A reply that arrives while you are viewing an earlier one stays unread. Choose
**Mark unread** to return to the conversation later. This keeps its place in Recents.
On compatible Desktop builds, a dot on **Open chat list** stays visible while
any unarchived chat in the workspace is unread, even with the list closed.

The chat picker groups chats under **Today**, **Yesterday**, **Earlier**, and
**Undated** by the local date of the latest user message or final agent reply.
Sending a message or receiving a reply moves the chat up in Recents. Renaming,
archiving, reopening or changing the read state preserves its position.
Searching shows a single list ranked by match. Chats without a recorded date
appear under **Undated**.

Older hosts group chats by the time their latest turn finished, or started
if it is still running. **Settings → Archived chats** also shows the latest
turn activity, including stopped or failed work. Hover the date to see the
full local date and time.

Long chats open at the latest messages. Scroll up to read earlier messages:
they load above as you go, without moving what you are reading. Reading
earlier messages leaves ongoing work running, and new replies arrive at the
bottom. Attachments appear outside the message's text bubble. A supported
image shows just the image, without a card frame or caption; other files keep
individual cards. When you reopen the chat, project audio and video players
read the current file. Retained images and video posters show the saved preview. An older Desktop build without retained
image support keeps the file card. An unavailable retained image shows an
unavailable notice.
[Inspect attachments](./results.md#inspect-an-attachment)

An empty draft shows **New chat**. If your first message contains text, its
opening words appear in the header and workspace chat picker as soon as the
host accepts it. The agent can replace this excerpt with a generated title.
If generation fails, the excerpt stays, including when you reopen the chat.
A rejected send leaves the draft untitled.

To choose your own title, double-click the title or open **Chat options** and
choose **Rename**. Press Enter or click elsewhere to save, or press Escape
to cancel. Your saved title takes precedence even if the agent is still
generating one.

**Archive** moves a chat out of the active list and stops work in the saved
chat and its spawned subagents. Its history stays available. If a subagent
cannot be archived, the successful changes stay in place. If the chat is still
selected when archiving finishes, Desktop opens a new-chat draft. Choose
**View** to open the archived chat or **Undo** to restore it. Undo reopens it
only while you're still on the empty draft that archiving opened.

Open **Settings → Archived chats** to find archived chats across your
workspaces. **Unarchive** restores the selected chat and its archived spawned
subagents without starting model work. If one subagent fails to restore, the
successful changes stay in place. Choose **View** to open the restored chat
when that action is available.

Archive and restore support up to 1,023 saved subagents in one chat family.

In the terminal, press **F9** to open the session picker. Switch to archived
chats with **A** and use **O** on a saved chat to see its actions. You can rename, archive,
restore, fork, and permanently delete eligible chats from the picker. Open a
saved chat separately when you want to read or continue it.

**Permanently delete** removes a chat's private data and its owned named
subagents. Authored project files, saved exports, and independent forks stay
available. A chat with running, paused, queued, or unresolved work, an
unfinished goal, or a running background command is ineligible. Confirm the
exact target before the host removes it.

### Ask Grida to organize a saved chat

In a compatible Desktop project chat or terminal session, you can ask Grida
to rename, archive, restore, or fork a saved chat in the workspace owned
by the current host. If multiple chats share a title, identify the one you want
before applying the change.

- “Rename the old lighting chat to Lighting study.”
- “Archive Lighting study if it's no longer used.” This leaves it alone if
  Grida finds running, waiting, queued, or unverifiable work in its owned family.
  If the chat is already archived after a partial result, a new request checks
  the family again and archives any remaining active members if all are idle.
- “Restore Lighting study.” This restores the catalog placement without opening it.
- “Fork Lighting study.” This creates an independent chat with the completed
  history while the source keeps working.
- “Permanently delete the duplicate lighting chat.” Review the exact saved chat
  in the confirmation. The calling chat stays open and neither archive nor
  permanent delete can target it through its own tools.

In Desktop, click a chat name with a chat icon in Grida's reply to open the
saved chat.

## Work with another chat

In a Desktop project chat, ask Grida to find another saved chat and check
what you decided there. For example, “Find Lighting in this project. Read
back to the first decision about the sky and quote it.” If two chats have
the same name, specify the project folder and the decision you remember.
Choose a different registered folder explicitly to work across projects on
this computer. A chat title alone cannot identify a destination.

Grida starts with recent chats. Ask for archived chats separately. It can
read details alone, page back through earlier messages and request a
bounded excerpt of a tool result. Long replies can arrive in pieces.
Reading another chat leaves its work, read position and your current
draft alone. A side conversation, a worker's private history and unsent
drafts are outside this list. To search what you already have open, use
[Find](#find-text-in-a-chat).

### Create a chat or send a correction

Choose a different saved chat for delivery. To correct the chat you’re
already in, use its [composer](./controls.md). For an archived destination,
restore the chat first.

1. Ask “Start a new chat called Colour pass. Send it just the sky decision
   and ask for two alternatives.” In **Act**, the sender’s [access mode](./permissions.md#review-a-message-to-another-chat)
   determines who reviews the message. **Auto** can let it through without
   interrupting you. If asked, check the folder, message and settings,
   then choose **Allow once** or **Decline**.
   When the originating turn finishes successfully, its answer has a card for
   each saved chat it created. Select a card to open that chat. The card shows
   the destination’s current state, such as **Working** or **Needs approval**,
   when Desktop can check it. Reopening the originating chat shows the same
   cards with the latest available status. If a long turn spans history pages,
   its card appears once Desktop loads the page with the creation record.
2. Ask “Send Colour pass this correction while it works. Use cobalt.”
   An idle chat starts work. An
   eligible running turn takes the correction in that turn and keeps its
   original settings. **Joined current turn** confirms that distinction.
   If the recipient is waiting for your approval, the correction waits
   there too. **Allow once** or **Decline** decides the original action.
   The chat then receives the correction. **Stop** in the receiving chat
   discards corrections still waiting on that action. If a chat is paused,
   compacting or asking a question, resolve that first.
3. Ask Grida to [wait for the answer](./controls.md#wait-for-another-chat),
   or open the chat yourself and continue typing there. Sending a message
   can start paid model work. Acceptance alone doesn't tell you it finished.

To choose effort, ask “Open another chat with **Ultra** and give it the
same brief.” [Ultra](./effort-and-goals.md#choose-how-much-effort-to-use)
gives that chat more steps and the option of an independent review.
For faster responses, ask explicitly for
[Ultrafast speed](./models-and-usage.md#choose-a-response-speed) on a
supported connection when creating the chat.

Expand **Listed chats**, **Read chat**, **Created chat** or **Sent message
to chat** to check what happened. Select a linked title to open a verified
chat. An incoming message says **Sent by Grida from** above its text.
Use **Show more** to read its original formatting. Messages that merely
include those words in their text have no sender link.

If someone renames the sender while you’re reading, the link may still show
the earlier title. Reopen the receiving chat to refresh the name. Desktop
checks the original chat’s identity and access again when you follow the
link, even if another chat has the same title.

If you choose **Stop** while Grida is asking for approval, it won’t send
the message. Once the other chat has accepted it, stopping the sender
leaves the other chat working. Open that chat to stop its work.

If the first message fails, the new chat can still exist. A requested model
or effort change can also stick for the next turn. Check the chat and its
settings before trying again. If you see **Delivery unconfirmed**, check the
destination for the original message before asking to send another copy.
The chat may have received it even if the reply was lost.

## Jump to an earlier request

Widen the chat pane until there’s room beside the messages. In conversations
with at least two requests, a column of short lines appears in the left
margin. Each line represents one request. The darker line follows your
reading position.

Hover over a line to preview a request and its answer, when available.
In a long conversation, the lines fade at the top or bottom when more
requests are available in that direction. Scroll over the lines to browse
those requests without moving the conversation. Click to jump to a request.
You can scroll through the replies from there or use **Scroll to latest
message** to return.

With the keyboard, press **Tab** until **Conversation navigator** has focus.
Use the arrow keys to preview requests or **Page Up** and **Page Down** to
move a page at a time. **Home** and **End** preview the first and last
requests. **Enter** jumps to the preview. **Escape** dismisses it.
Your draft stays in place.

## Find text in a chat

Click in the conversation or its composer and press **⌘F** on macOS or
**Ctrl+F** on Linux. You can also choose **Chat options → Find in chat**.
Type a word or phrase. Find ignores capitalization and searches your sent
messages, replies, code and commentary, including text behind **Show more**
and **Worked**. Drafts, tool details and attachment contents stay out of the
results.

Find expands a clipped message and scrolls the match into view. Closing
Find restores the message’s previous expanded or collapsed state.

The current match is orange. Other matches are yellow. Use **Enter** or
the down arrow button for the next match and **Shift+Enter** or the up
arrow button for the previous one. **Escape** closes Find and returns
focus to where you were working.

In long conversations, you can use the first results while Find checks
earlier messages. The count can change as more text arrives. **Incomplete**
means some history couldn't be checked. Choose **Retry** if offered.

## Open a chat in its own window

Pop-out and Return are available in recent native Desktop builds. Update
Desktop if these controls are missing.

Open a saved chat and select **Pop out chat** in its header or in **Chat
options**. The chat opens in a separate window. Once that window connects to
the chat, the main workspace content fills the space freed by the sidebar.

For a new chat, select **Pop out chat** in its header. You can move an
empty draft before choosing a model, including while the connection loads.
Moving a draft does not start a conversation or send a message.
You can continue editing the same draft or open another conversation from the chat list.
If an attachment or an unfinished send prevents the draft from moving, the
draft stays in the current window.

Select **Return to main window** in the chat window to bring the sidebar back
and focus the original window. Closing the chat window also restores the
sidebar. The main window resumes the original draft or the conversation that
started when you sent its first message, even if you browsed other chats in the
pop-out. Saved chats opened in a pop-out keep a separate unsent draft in each
window. If you delete the conversation that started from the draft, the main
window opens a new chat on return. Temporary side chats that are open in the
workbench stay there. To open a workspace file mentioned in a reply, use the
link in the docked chat.

## Reopen chats after an update

After an update, reopening a chat shows its saved messages and work without
asking the model to repeat anything.

When Grida upgrades your local chat history to keep messages from other
chats separate from your own instructions, older versions can no longer
open that history. Use the current release or a newer one.

If chat is unavailable after an update, keep your application data in place,
reinstall the current Desktop version, and restore the connection used by any
unfinished work. A settled chat can use an explicitly selected model
connection for its next message while keeping its visible history. Deleting
data does not reset a connection.
[Choose a model](./models-and-usage.md#choose-a-model)

## Try a different direction

With **Grida** you can revise the current chat or start a separate one.

- Use **`/fork`** to make a separate chat from completed turns. Choose **Open
  fork** to switch. The original chat can keep working, and both chats use the
  same project files.
- Hover an earlier message that started a turn and choose **Edit and resubmit** to
  revise the conversation from that point. The panel shows how many later
  messages the edit replaces. The chat must be idle or have a paused turn, with
  an empty queue and no unfinished goal. Editing is available for text messages
  that started an ordinary turn. Choose **Send** to replace that turn and the
  turns after it. If a turn is paused, confirm with **Stop and send**.
  Earlier turns keep their messages and tool activity when you reopen
  the chat. Use the file's editor to undo earlier file changes.

With **Claude or Codex** in the Desktop development preview, the chat list
shows the agent’s title when available. A name you choose yourself takes
priority. To revise the conversation or make a copy, wait for the reply
to finish and the queue to empty.

- Hover over a sent text message and choose **Edit and resubmit**. Check
  how many later messages will be replaced. **Cancel** leaves the chat
  unchanged. **Send** replaces that turn and everything after it in the
  same chat. Your unsent draft stays in the composer.
- To keep both versions, choose **Fork chat** on an answer. A separate
  chat opens with the conversation through that answer and an empty composer.
  Use **`/fork`** to copy the whole conversation.

Edit appears only where the agent can return to the point before a message.
Both agents currently skip the first message. Claude can also exclude
messages before a compaction. Messages with a captured selection or frame
keep their original context and cannot be edited.

Both chats share the project files. Editing a message leaves previous file
changes in place. If the agent cannot confirm the change, Desktop keeps your
replacement available to copy and does not send it automatically.

## Ask a side question

To ask about the conversation without adding to it, type **`/side`** in a
chat and send it, or choose **side** from the **`/`** menu. A temporary side
chat opens right away as a **Side chat** tab beside your open files (in a file
window, under the chat) with its message box ready, and this chat does not
change. Send **`/side`** followed by a question to open a new side chat and
ask it in one step. Each **`/side`** with a question opens another side chat
in its own tab, so you can keep several side questions apart. **`/side`** on
its own brings forward the side chat you used last, or opens one if none is
open.

A side chat starts empty. It knows this chat's saved conversation, but shows
only its own messages. It inherits the model, effort and access mode Main
uses when you open it. The side chat has no separate access picker.
After your first message, the side chat gets a title the same way a
new chat does, and its tab shows that title instead of **Side chat**. Hovering
its tab shows the latest visible messages from you and Grida without selecting
the tab or starting work. It works like any chat: replies stream in, and you
can queue, steer, pause or
stop it, answer its questions and approvals, use **Plan**, edit a message you
sent there, and see its background processes. Ask as many follow-up questions
as you like in the tab. It treats this chat's conversation as background: it
answers your questions and can look through the project with the same tools
and permissions as this chat, and it asks for approval in the same places. It
does not pick up this chat's unfinished work, and it avoids changing files or
settings unless you ask it to after opening it. When the conversation is long,
the side chat summarizes it automatically before your first question and keeps
treating the summary as background. Goals, scheduled follow-ups, subagents,
**Ultra** effort, **`/fork`**, **`/compact`**, another **`/side`**, choosing
another model, renaming and archiving are not available in a side chat, and
its message box does not offer them.

In the side chat, ask “Read Main’s latest reply” or “Wait for Main to finish.”
Main means the chat you opened the side chat from, even if that chat is a
branch or another chat created it. To bring one result back, ask “Send Main
only this conclusion. Keep the sky cobalt.” The side chat applies its
[access mode](./permissions.md#review-a-message-to-another-chat) to that request.
Switching back or closing the tab
sends nothing. A sent message stays in Main after you close its source.
While the side tab is open, use the sender link to return to it and type
a follow-up there. A temporary side can’t receive a cross-chat send. Main
keeps a record that the message came from a side chat. Its saved history
and model request exclude the private tab title and the rest of that
conversation. After you close the side chat, the link becomes plain text.

A chat can have up to eight side chats open. When that many are open, this
chat says so; close one to open another. In a file window, the latest side
chat shows under the chat, and closing it shows the one before it.

A side chat never appears in your chat list, and neither does its title. It is
discarded with its conversation, attachments and background processes when you
close its tab or choose **Close side chat**; closing one side chat leaves the
others open. Switching to another chat, deleting this chat, closing the window
or quitting discards all of them. A closed side chat cannot be reopened.
Opening one leaves this chat's **Plan** and draft settings as they were. ACP
clients can open side chats too.
[Ask in a temporary side chat](./clients.md#ask-in-a-temporary-side-chat)

## Continue a long conversation

In an idle chat with nothing queued, send **`/compact`** on its own to
summarize earlier material for future model requests. Grida can also compact
automatically before an eligible text message or between tool exchanges during
a turn, including in Ultra. The foreground turn keeps its selected effort.
Editing and resending a message checks the retained context again before the
replacement runs.
Automatic compaction keeps the latest completed turn and current user input
in context. It can summarize older completed tool exchanges while keeping
recent results available. When you run **`/compact`** yourself, Grida can
also summarize the latest completed turn if it contains no protected
evidence. Images and recorded answers needed for the conversation can limit
how much Grida summarizes. Earlier messages, images, and tool activity
remain available in the transcript.

The chat shows **Compacting context** while it runs. When the summary is
installed, **Context compacted** appears at that point in the transcript.
After a turn finishes, expand its **Worked** section to see the markers
from that turn. Compaction between turns has its own marker in the
transcript. Open a marker to read the summary when available. Use the
composer's main button to pause the work.

During a turn, Grida keeps the previous context if the replacement fails to
reduce the foreground request. A request that still fits within the model's
window can continue above the automatic threshold without compacting the same
material again. If the request cannot fit, the turn reports a context limit.
Reopening uses the latest valid summary and the material it left in context.
