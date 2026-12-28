---
title: Start an agent task with files and folders
description: Start from Welcome or a project, mention files, attach files or folder references, and work with a deck or an SVG.
keywords:
  [
    agent workspace,
    Welcome,
    slides template,
    PNG attachment,
    file attachment,
    folder reference,
    project files,
    Grida Desktop,
  ]
format: md
---

# Start an agent task with files and folders

Available in Grida Desktop on macOS and Linux, and from a source-built
headless host. Windows Desktop has no agent chat.

On a Mac with Apple silicon, you can also [choose Claude or Codex](./desktop-settings.md#agents)
for Home and new project chats. Use **+ → Files** to include project
paths. Image attachments and gallery workflows use Grida.

## Start from Welcome

Describe what you want in the Welcome composer and press **Send**. The composer
clears so you can start typing your next message while Grida opens the selected
project. Your first message and its attachment appear in a new project chat
with a fresh set of tabs. Reloading during the handoff preserves the follow-up as a separate
draft. If that chat already has an unsent draft, the text you typed during
opening stays on Home.

If the connection cannot start, the workspace keeps your Welcome message.
Choose **Retry** once the original connection is ready. If you choose another
model, review the outgoing message with **Edit**, then send it explicitly.

The model picker on Welcome lists **Default**, models from a connected
**ChatGPT Subscription**, and models available through your saved provider
keys and endpoints. New chats use your last explicitly chosen model and
effort together. With no saved choice, a new chat prefers a ready subscription.
The chat in the project uses the model you choose; more
Grida models appear in the project's own picker once its chat is running.
[Choose a model](./models-and-usage.md#choose-a-model)

To start from a slides template, choose **Slides** on the left, pick a
template and send, with or without a description. Grida copies the template
into the project as its own deck, opens it in the new chat, and asks the agent
to adapt that copy. The
chat shows the template as a separate chip beside your words. Add a description
when starting a Goal or sending a non-image file or folder with the template.
References you add from the gallery are sent as links in the first message.

To start from an FX example, choose **Workflows** and click one or more cards.
Use the pill numbers to refer to the examples in your request. Send with a
description or with the picks alone. The chat shows your words and the
selected examples as separate chips. The agent can use the public showcase
and source links to inspect the parts your request calls for.

To create an image, choose **Images**. You can type a request, select Library
images as references, or do both. The chat shows a thumbnail for each selected
image beside your words. The agent receives the image links and image creation
guidance as context.

## Work in a project

Open a folder in Grida Desktop to return to its last selected chat and tabs.
Switch chats from the chat list to return to the files and pages you had open
in that conversation. Files are shared across chats in the same project.

A new chat starts in
**Auto** when available. The agent reads and edits files in the project and
runs commands in a sandbox. The chat’s model reviews eligible requests for
extra access. Choose **Ask for approval** in the access picker to review them
yourself. Choose **Full access** and confirm the dialog to allow ordinary-user
filesystem and network access for commands.
Type `@` to mention a file, for example “Summarize @README.md and list
the open TODOs.” A mention gives the agent the file's path; it reads the
file's current contents when it needs them. To investigate without changing
anything, type `/plan` or choose **+ → Plan mode** before you send.
[Understand agent permissions](./permissions.md)

On macOS and Linux, open a `.canvas` deck in its own window to start or reopen
its chat. Ask about files inside the deck by name while you work in the slide
editor. A deck opened from inside a project has its own saved chats and can
reach only the files within the deck. To work with the parent folder or a
sibling deck, open the project’s workspace chat.
[Edit selected text](#edit-selected-text-in-an-svg-or-slide)
[Work with an SVG selection](#work-with-an-svg-selection)

## Repeat a local task with Python

In a project chat on macOS or Linux, try asking the agent to do a batch edit.

> Resize the photos in this folder to 800 pixels on the long side. Save copies
> in a new folder and keep a script I can use when I add more photos.

Desktop includes Python, Pillow, Nothing and Grida FX for the agent. You can
ask it to run the saved script again without setting up Python. Local scripts
can work offline. The chat model may still need a connection.

The agent can use Python in any project, including one with no images
or video. It runs your scripts with `grida-python`. Your terminal keeps its
usual Python. Grida ignores project virtual environments and packages
installed for your system Python.

If a script needs an extra library, ask the agent to install it. For example,

> Install NumPy for Grida and calculate the average color in each photo.

Grida can download compatible prebuilt packages from PyPI. The first install
needs a connection. After that, scripts in **all your Grida workspaces on
this computer** can use the library offline. Updating or removing it affects
those workspaces too. Ask the agent to list packages to see which versions
come with Desktop and which ones you added. Bundled versions stay fixed
until Desktop updates. An install that requires a conflicting version fails
and tells you which versions conflict.

Extra libraries live in your home folder. Sharing a project leaves them
behind. On a different computer, ask the agent to install any missing
libraries. Opening a project never installs them automatically.
[Review package changes and downloads](./permissions.md#what-the-agent-can-do-in-desktop).

## Send a Film comment

In **Videos**, point to a frame, clip, or media item and send it to the agent
with an optional note. Chat shows the target beside the message. The first
message in a new project chat also identifies the active project’s entry
file so the agent can work on the film.

[Send video comments to Chat](../editor/video/comments.md)

## Continue from a suggested prompt

With **Settings → Personalization → Suggested prompts** enabled, a follow-up may appear in faint text in your empty composer after a reply. Press **Tab** to accept it, edit the draft, and send it when ready. If you clear the draft before sending, the same suggestion reappears while it still applies to the chat. You can start typing immediately, including while Grida is generating a suggestion. [Costs and configuration](./desktop-settings.md#suggest-the-next-prompt)

## Open a local web preview

In a Desktop project chat, a finished reply that gives you one local web
address with a port can show a **Web preview** card. Click the card or **Open**
to use your local-link preference in **Settings → Browser**. If you use
Grida and that exact address is already open in the workbench, Grida switches
to its tab. The menu beside **Open** offers **Open in default browser** and
**Copy link**. If the local server is stopped, start it and reload the page.

When the card is visible, Desktop can fill in the page title, description and
icon. Recognized products such as FX Viewer can also show their name. The
second line shows the description, or the host and port if no description is
available. Hover over the local link in the reply to see its preview and
product label when available. Cards and inline links for the same address
share preview details. If you stop or restart a local server, hover the link
again or bring a card into view to recheck it. **Open** is available while
Desktop reads the preview.

## Preview a public link

Hover over a public link in a Desktop project chat to see its domain and
**Open** action. After a short delay, the card can show the page title,
description, favicon, and preview image when available. It can also label a
recognized product such as FX Viewer. Desktop requests the metadata and images
before you open the link. Both the link and **Open**
follow your web-link preference in **Settings → Browser**, even if the
preview is unavailable.

## Use project files with Claude or Codex

Drop a file or folder from your project onto the docked chat pane.
Its path appears in the draft. You can also
type `@` or choose **+ → Files**, including in a pop-out. To share a file
from outside the project, copy it into the project first.

If the chat names an unavailable command or tool, you can still send text.
If a selection or video frame can’t be shared, check the target before
sending the request again.

## Attach an image

Choose **+ → Image**, or drop or paste PNG, JPEG, WebP or GIF images into the
composer, then describe what you want. A message can include up to eight
attachments, in the order shown in the composer. Use the × on a card to remove
that item.
In a project chat you can send images by themselves. Add a prompt when the
message also includes a file or folder.

To send a project image as pixels, choose **+ → Image**. Dropping a project
image from the file manager inserts an inline project reference.

On a model that takes images, the first request includes actual prepared
pixels. An image picked from disk also includes its verified original path;
a pasted image without a disk origin has a retained snapshot identity instead.
You can ask what the image shows without first asking the agent to open it.
An incompatible model or older host keeps the entire draft unsent so you can
choose a compatible model or remove the image.

In a project chat, **+ → Library** adds one or more catalog references. Each
card opens the Library item and shows a preview when one is available. The
agent can inspect a selected raster image or SVG during the task. Other item
types can be shared as catalog links. If an item changes or becomes
unavailable, choose it again or pick a replacement.

Raster sources can be up to 20 MiB, within decoded-image limits. Grida keeps
the exact original and prepares a bounded PNG for the model, up to 2,048 pixels
on either side, 2 megapixels and 384 KiB. Larger images may be resized. An
animated image supplies one still frame, not the whole animation. Seeing the
prepared image does not promise inspection of every original pixel.

Images appear on their own outside the message's text bubble, without a card
frame or caption. Select one to preview the retained original, including after
reopening the chat; previewing starts no model request. A crop uses the image
the model saw, so its resolution can be lower than the original.
[Inspect and save results](./results.md)

## Attach a file

Drop a file from the open project anywhere in its chat pane to insert an
inline reference, just like mentioning it with `@`.

Choose **+ → Files**, or drop or paste files into the composer. A file from
disk is a reference: the agent receives its verified path, name, type and size
and inspects its contents on demand with its existing tools and permissions.
Small disk files follow the same rule. No text extraction or file read happens
just because you attached it. Mention a project file with `@` for the same
on-demand workflow.

A reference is not a copy. The agent sees the current file when a permitted
tool reads it; moving or deleting the source can make it unavailable. A video
can show a poster frame and duration on its card, but its contents are still
inspected on demand. The poster does not become automatic video perception or
playback. PDF, SVG and HTML keep file cards without an invented rendering.

Pasted ordinary files with no usable disk path can use the bounded retained
file workflow when available. This retains a private copy and leaves content
inspection to tools. It never invents an original path.

You can send files, folders and images together. A file that cannot be
accepted leaves the message available for correction. Files in Grida's
protected data cannot be attached.

## Attach a folder

Drop a folder from your file manager onto the chat pane or composer. A folder
inside the open project appears as an inline reference. An external folder
appears as a card with its name, location and type. Attaching it does not copy,
list or archive its contents.

The agent uses its existing permissions to inspect the folder. In Plan it
can run confined commands to find or search files within its read scope.
A folder reference grants no additional access. Grida refuses attachments of its
private folders, folders containing that private data, and aliases to either.
[Understand agent permissions](./permissions.md)

The folder reference stays with a queued or saved message. Reopening the chat
shows it without inspecting the folder or sending another model request.
The agent sees the current contents when it uses a permitted tool; a reference
is not a saved copy, so moving or deleting the folder can make it unavailable.
If your installed Desktop build cannot accept folder references, the drop
shows an update message and keeps the draft and current attachment.

## Work with an SVG selection

Open an SVG or a deck in Desktop, then select objects or points on a path in
the editable view. On a freeform board, click an SVG pin to select the whole
SVG and its placement. Send an **Act** message that refers to the selection.
The chip above the composer names the selected layer, such as **Group** or
**Rectangle**, or previews the selected text. Select **×** on the chip to clear
the selection. The sent message shows a **Selection** marker.

The agent can inspect the selected objects or path points in the live editor.
Opacity edits apply to the selected objects in one Undo step. Use **Save** in
the editor to write the change to disk.

For a board pin, ask “Which SVG is selected?” or “Where is this pin on the
board?” Chat can inspect the file and placement, including which pin you
selected when several use the same file. Open the source SVG to select and
edit its contents.

A queued message keeps the selection you sent. Switching tabs, slides, or
pins, or changing the captured content or placement, can make that capture
stale. Select the target again and send a new message. **Plan** messages omit
the selection.

## Edit selected text in an SVG or slide

Select one plain text element and send an **Act** message such as “Make this
heading shorter.” The agent uses the SVG selection attached to that message
to read and replace the text. The change appears in the editor and can be
undone there. Use **Save** to write it to disk. If another program has changed
the file, the save dialog handles the conflict.

## Current limits

- To change files on a waiting message, choose **… → Edit**. Once it runs,
  send a follow-up with any attachment changes.
- Attachments are unavailable while the **Goal** badge is on. Send or remove
  an attachment before choosing another model.
- The agent cannot render an SVG or HTML file it wrote into an image to check
  how it looks. Open the file in Grida to review it yourself.

## Work without a project

On macOS, open an SVG file directly to start a chat for that file. Reopen the
SVG and choose its saved chat from the sidebar. The chat cannot reach the
surrounding folder.

On macOS and Linux, a source-built `grida-agent run` can work on one PNG
without a project. Omit `--cwd` and `--permission-profile`:

```sh
target/debug/grida-agent run \
  --state-dir /absolute/path/to/agent-state \
  --endpoint https://api.openai.com/v1 --provider responses \
  --model MODEL_ID --credential-env OPENAI_API_KEY \
  --input-png ./photo.png \
  --prompt 'Crop the image to the subject.'
```

Use `--input-file` instead of `--input-png` to inspect any file up to
256 KiB. [Run a task from a script](./clients.md#run-a-task-from-a-script) ·
[Inspect a local file headlessly](./clients.md#inspect-a-local-file-headlessly)
