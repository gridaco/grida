---
title: Inspect and save results
description: Inspect attachment previews, read what a turn did, and save images the agent produced.
keywords: [agent, Desktop, attachment preview, media, results, save]
format: md
---

# Inspect and save results

Turn activity and image previews are available in Grida Desktop on macOS and
Linux. Headless and ACP clients read the same record through the
[turn summary](./clients.md#use-durable-client-operations).

## Read what a turn did

While a turn runs, its commentary and actions appear as they happen. When it
finishes, they fold under a header such as **Worked for 1m 12s**, and the
answer stays visible below it. Select the header to see the work in order.
Select a line such as “Read files, ran commands” to list each action and its
outcome. Recognized shell commands show the file they read, the search query,
or the directory they listed. Expand the command to see its original text
and result. Other commands use the general command label. A turn that only
answered, without tools or commentary, shows just its answer.

When consecutive turns have different captured models, a divider names both
models before the newer turn. It also appears in reopened history once both
turns are visible.

A turn you stopped shows **You stopped** and keeps its partial work in view. A
failed turn shows **Failed after …**. A turn whose outcome Grida could not
confirm shows **Worked for … · result uncertain**; review its partial work
before asking again, because an action may already have happened. Opening a
turn only shows what was recorded; it never repeats work or asks the model
again.

## Inspect an attachment

Sent images appear on their own outside the message's text bubble, without a
card frame, filename or dimensions caption. When you steer a queued message,
its images appear beside it at the point it entered the turn. Project audio and
video can play inline. Other attachments keep individual cards. Select a supported image preview to inspect it fullscreen.
The image starts fitted to the window. Zoom and pan to inspect details, then
press Escape or choose **Close**. Opening a preview does not ask the model to
run again.

For an explicitly attached raster image, a compatible Desktop build reads the
exact retained original, including after reopening or context compaction.
This works even if the current model does not take images. The model may have
received a smaller prepared PNG, so zooming into the original does not prove
that the model inspected those details.

A video outside the project or a reference without a verified project path
can still have a poster. Opening the poster enlarges the saved still. It
doesn't open the source file. Previewing an attachment leaves model input
and file permissions unchanged.

Files without a supported preview, including PDFs, SVGs and HTML, remain file
cards. Folder cards have no media preview or total size. An older Desktop
build without retained-image reading support also keeps the file card.

## Preview an image from the project

An image embedded in a reply appears inline. Select it to open it fullscreen.
Relative project images also work in a popped-out chat.

An image link such as **Open the generated image** stays a text link. Select
it to open the project file in a tab. In a view without project tabs, such as
Videos, selecting the link opens the image fullscreen.

Right-click the image inline or fullscreen to **Copy Image**. To locate the
original file, choose **Reveal in Finder** on macOS or **Show in File Manager**
on Linux. Only images backed by a project file offer this shortcut.

The preview reads the current file. If you move or delete it, the chat can
show **Image unavailable**. Restore it at the same path and reopen the chat.

In Desktop, [Claude or Codex](./desktop-settings.md#agents) can link back to an
image already shown in the same chat. For example, Codex may save a generated
image outside your project. If the link matches the original path, selecting
it opens the chat's saved copy fullscreen. You can copy or download it.
This copy won't reflect later edits to the file. An unrelated path outside
the project won't load.

## Play audio or video from the project

When an agent links to a project clip or track in a reply, look for a player
below the link. A project file you mention or attach can also have a player
beside your message. Select **Play** to start. Drag the timeline to seek, or
use the speed and volume controls.

Video controls fade when you stop moving the pointer, even on a paused
frame. Move the pointer or press Tab to show them. Select **Fullscreen**
to expand the clip and press Escape to return to chat.

Short audio clips can show a waveform on the seek bar, including when you
open the workspace from Home or pop out the chat. You can start
playing or seeking before it appears. Longer tracks and files without a
preview keep the regular seek bar.

To find the original, right-click anywhere on the player and choose
**Reveal in Finder** on macOS or **Show in File Manager** on Linux.
This works in a popped-out chat too.

The player reads the current project file. If a file moves, restore it at
the original path and reopen the chat. Playback depends on support for the
file's codec. Web links stay links.

## Inspect an image the agent viewed

Expand a turn's activity and its **Viewed image** action to see the captured
image. Select the thumbnail to use the same fullscreen viewer, zoom, copy and
download controls as attachment previews.

This preview shows the retained, prepared PNG returned by that tool call. It
can be smaller than the source file. Reopening the chat shows those same
captured pixels, even if the source file changed or was deleted. Opening the
preview does not read the source again, repeat the tool, or ask the model to
run.

If the captured bytes are missing, or the installed Desktop cannot read tool
images, the action shows **Preview unavailable**. A failed image-viewing action
shows its failure message instead of an image.

Subagent transcripts do not yet show retained tool-image previews.

## Save a cropped image

When the agent crops an image you attached, it crops the prepared pixels the
model saw; a large original may therefore produce a smaller crop. The cropped
PNG appears below its answer while that is the latest finished turn. Choose **Preview cropped PNG
(W × H)** to inspect it, then **Save PNG as…** to save it to a new file. If
saving fails, choose **Retry save**. Existing files at the destination are
never replaced. A later crop of the same image can replace the earlier one, so
save each version you want to keep.

## Generate an image from chat

With a saved OpenRouter or Vercel AI Gateway key, describe the image you want in
a Desktop project chat without the **Plan** badge. Desktop picks a provider for
media independently of your chat model. Set your preference in **Settings →
Media Providers → Preferred media provider**. Desktop prefers that provider
when it offers a route for the requested media. Otherwise, it can choose
another compatible provider you configured. You can name a specific provider
or model for a request. Desktop requires an exact match for that choice.
Choose **Off** to disable new media generation from chat.

Desktop uses compatible catalogue bindings for still images. GIF remains
available on the OpenRouter GPT Image 2.6 Sunburst and Flare routes. Ask for
an available model or run `grida-fx nodes image.generate` in the attached
chat command to see its routes.

With bundled FX 0.17 or later, ask for a WebP still to have Desktop convert
the generated PNG locally and keep the WebP in chat. The default is lossless.
You can request a quality from 0 to 100 for lossy color. Both modes preserve
transparency.

In a source build with the subscription image preview enabled, **Automatic**
prefers a connected ChatGPT subscription when you ask for one opaque PNG from
text in a Desktop workspace chat. You can choose **ChatGPT Subscription**
explicitly under **Preferred media provider**. Eligible requests use your
ChatGPT plan, independently of your chat model. For GIFs, transparency or
video, Desktop can use a configured provider with a compatible route.

To edit one image with ChatGPT Subscription in this preview, attach a PNG of
at most 256 KiB to your Act message and describe the change. You can also use
an original PNG selected from the Library or directly request an edit to a PNG
in your workspace. The edited result is one opaque PNG saved in the chat.

The collapsible image row shows the provider and elapsed time while it runs.
Desktop saves the verified image with the conversation. Expand the row to
preview the image, then open **Image actions** to view it full size or copy
the prompt. If a submission is unconfirmed, check the original request before
asking for another image.

Add Library images in the composer and ask the agent to use one in the same
message. You can also ask the agent to find Library references. When it pauses
for your choice, open the picker, refine the search, and select the items you
want to use. The tool card records your choices. Choose **Skip** to continue
without picker references. Closing the picker leaves the request open, and
**Retry answer** resends the same selection after an unconfirmed reply. In a
supported chat with OpenRouter as the image provider, either selection can
authorize a raster reference for generation.

With OpenRouter as the image provider and a chat model that accepts images, you
can also attach one unchanged PNG of at most 256 KiB and ask the agent to
generate an image using it. Resized, converted or animated inputs do not
automatically become generator references. That request sends the exact PNG
through the configured provider without a second prompt. Desktop asks before
sending a reference that the agent selected or before sending it to a different
provider. Attach the PNG again to use it in a later turn.

With OpenRouter as the image provider, ask the agent to use a workspace PNG,
for example “Generate an image using `assets/reference.png`.” Use a regular PNG
of at most 256 KiB. A direct request naming the file can send the captured PNG
through the configured provider without a second prompt. If the agent picks
the file, Desktop shows the source path and provider for confirmation. If the
file changes while the task is paused, continuing uses the version captured
earlier. Ask again to use the updated file.

In eligible Desktop chats, these OpenRouter reference requests run through
the bundled FX image workflow. The image row shows the provider and retained
result. If the turn pauses while saving a completed result, reopen the chat and
resume the turn to recover that result.

**Copy prompt** in the image actions menu is available when Desktop retained
the prompt. Images saved by FX appear inline when you reopen the chat. Click
one to view, copy, or download the original. The agent can use the saved path
to work with the image. Results from the retired direct image tools remain as
transcript entries. Image previews and recovery in chat apply to FX results.
Tools saves its own generations in **Recents**. If Desktop could not save the
chat image, the turn explains what happened.

On compatible builds, ask for a specific image model or an animated GIF in
the same message. The agent can check what the selected provider supports.
Each request leaves your saved provider preference in place. When an FX command produces several files, its activity lists each named output. Select **Open workflow** to inspect a saved workflow after reopening the chat. **Continue** can retry delivery of completed outputs. If the workflow still has unfinished steps, a new Desktop command cannot resume them with the original authorization.

The agent cannot turn an SVG or HTML file it made into an image. Open the file
in its editor to see it.

### Generate a video from chat

In a compatible Desktop build with an OpenRouter key saved, describe the clip.
Desktop can choose OpenRouter when your preferred provider has no video route.
Desktop defaults to Gemini Omni 1.2 Flash when available. You can also name a
video model such as Wan 3.0 and specify its duration, resolution, and aspect
ratio. Include the duration and resolution for a more precise estimate. For
example, ask for a five-second Wan clip at 720p in 4:3. FX estimates an
unspecified duration at the route's maximum, so some routes need an explicit
duration to fit the spending limit. Unsupported options are refused before
the request reaches the provider.
Play the saved MP4 inline when it finishes. If the turn ends with a pending
job, choose **Collect result** on its command to retrieve the same job, even
after reopening the chat.

### Place a generated image in the workspace

On Apple silicon Macs where Desktop offers it, keep the workbench open and in
focus. Ask the agent to place a generated image at a path such as
`assets/banner.png`. Choose an existing folder and a filename extension that
matches the image. Desktop asks you to confirm the full destination before it
writes.

If a different file is already there, Desktop leaves it intact. You can ask
the same chat to retry placement or choose another destination. The retry
uses the kept image, including after you reopen the chat.

### Generate a workspace PNG with FX

In a macOS or Linux workspace chat, you can also ask for a PNG through FX.
The agent can preview the request using your chosen FX route. Live generation
needs access to that route and uses your provider budget or subscription. In
**Auto** or **Ask for approval**, a compatible build can request access for
the individual FX command. FX saves the PNG in the workspace and records the
run. [Understand agent permissions](./permissions.md#choose-who-reviews-extra-access)

## See an artifact while work continues

In a Desktop project chat, ask the agent to open an existing artifact, for
example “Open the poster when the first draft is ready.” The editor can open
the artifact while the agent continues working. Switching tabs yourself takes
precedence over a pending request. If the activity does not confirm the tab
opened, check the editor.

## Save a copy from Tools

1. Generate a result in **Tools**. When Desktop keeps it, the result appears
   in **Recents**.
2. Select the result in **Recents**, then choose **Save a copy** and select a
   new file on your computer.
3. If saving fails, reopen the same recent item and choose another filename
   or destination. This copies the saved result, including after you reopen
   Desktop.

If a generation result only appears in its current preview, download it there
before leaving the tool. The preview can show output even when Desktop could
not add it to **Recents**.
