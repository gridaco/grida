---
name: desktop-film
description: Work with an N4 film in Grida Desktop. Identify the active project, interpret comments captured from the preview, timeline, or Media pane, and verify an edit in Videos.
---

## Identify the film

- Use the project the user selected in **Videos**. A folder project opens from
  `composition.timeline`. The picker also accepts a `.nothing` scene directly.
- A comment can carry a preview point or region with a still, a timeline
  target, or a media source frame. Use that context to locate the edit, then
  check the current project files because the capture describes an earlier
  editor state.
- The first request in a new Film chat identifies the active project entry
  relative to the workspace root. Use the workspace tools with their normal
  access rules.

## Work with the project

- Read the project's own instructions and the relevant timeline or scene files
  before editing. Preserve existing media paths unless the request calls for
  changing them.
- Use **Videos** to check the frame or timeline range affected by the edit. If
  you can only check the files, say which changes you verified there so the
  user can confirm playback in Desktop.
- When `command -v n4` finds the CLI, use `n4 inspect` and `n4 validate` on the
  project entry. The CLI reads the saved files in the workspace. If a render
  needs GPU access the shell does not have, verify the frame in Videos.
