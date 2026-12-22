# Desktop Film extension

The [manifest](extension.json) declares the Film workflow skill, Nothing packages,
supported targets, and staged worker path. Desktop pins the SDK and runtime
selector in its package manifest. Forge stages and verifies the native runtime
outside `app.asar` before the installer is signed.
[Desktop package pins](../../desktop/package.json) · [Film package adapter](../../desktop/scripts/bundled-film.mjs)

On a supported build, open **Videos** on Desktop Home to create or open a film
project in the current window. Desktop owns project selection, Recents, and
Chat. The Nothing editor SDK owns the editor session, preview, and timeline.
[Film host](../../desktop/src/main/video-editor-host.ts) · [Film workflow skill](skills/desktop-film/SKILL.md)

With a runtime that supports scene sampling, Recents displays an authored
`thumbnail.nothing` when present beside the project entry point. Grida shows a
poster at rest and animates on hover according to the system motion preference.
Projects without a usable cover show the Film icon.

Source launches use the pinned npm packages by default and can select a local
`gridaco/nothing` checkout. New chats launched through Film use the extension's
bundled [system instructions](system-instructions.md). The native agent can read
the Film workflow skill on demand in those chats.
Film uses the regular Desktop workspace registry. Open, Create, and opening a
project folder from Recents bind Chat to that folder. Opening an older recent
project registers the folder on first use. Subsequent opens check its recorded
directory identity and workspace membership. Opening a standalone scene uses an
existing registration for its containing folder.
[Local development](../../docs/contributing/desktop-video.md) · [Release verification](../../docs/contributing/desktop-release.md#verify-film-packaging)

## Runtime capabilities

The editor launches `nothing-host` through the SDK. On macOS and Linux, runtimes
that include the CLI make `nothing` available alongside `grida-fx` in the agent's
workspace shell. The CLI inspects, validates, and renders saved project files.
When qualifying a CLI-enabled build, check both commands resolve and run
`nothing inspect` and `nothing check` from an open Film workspace. On Apple Silicon
with Metal, verify that `nothing render` produces the expected frame in Chat
with the default permissions. [Packaged Film Chat checks](../../desktop/src/main/film-command.packaged.test.ts)

The Export action is available when the selected runtime advertises
`mpeg4Export`. Qualify an export-capable build by exporting a film with video
and audio from the installed app on each supported target and checking for
H.264 video and AAC audio in the resulting MP4.
