---
name: desktop-film
description: Work with a Nothing film in Grida Desktop. Identify the active project, interpret comments captured from the preview, timeline, or Media pane, and verify an edit in Videos.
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
- For generated shots or a repeatable cut, check `command -v grida-python`.
  When available, run a self-contained project script with `grida-python script.py`.
  It includes `import nothing as n`, Pillow and `grida.fx` for local workflows.
  For a missing library, check `grida-python list`. If the `python-packages`
  directory is available, use a separate Act command with that directory ID,
  `read_write` access and `grida-python install PACKAGE`. Extra packages are
  shared across workspaces. Run the script back in the project directory.
  Keep the generator and inputs. Generate a fresh output directory on reruns
  so edits made in Videos survive.
- When `command -v nothing` finds the CLI, use `nothing inspect` and `nothing check` on the
  saved project entry. Use `nothing render` with a fresh output directory for
  frame checks. If the shell lacks GPU access, verify the frame in Videos.

## Edit animation in a `.nothing` scene

- For [character motion](https://nothing.graphics/docs/format/spec/performances),
  follow the clip’s in-point and nested sequences to the requested gesture.
  Move a single `play` to retime one occurrence. For one copy of a shared
  character, edit the referencing sequence’s `performance`. Compare the same
  frames before and after, including a copy that should stay unchanged.
- For [brush strokes](https://nothing.graphics/docs/format/spec/brush-strokes),
  use `stretch` to refit the artwork as the stroke grows, `stretch-progressive`
  to reveal ink in place, or `scatter` to repeat a mark along a path.
  In older films, recheck `trim` and `along` on circles and ellipses. They now
  start at the rightmost point. Earlier versions started at the top.
- For [image fills and mesh textures](https://nothing.graphics/docs/format/spec/still-images),
  match the file extension to the contents. Use a timed sequence for animated
  GIF or WebP.
