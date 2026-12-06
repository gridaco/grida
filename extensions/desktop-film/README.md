# Desktop Film extension

The [manifest](extension.json) declares the Film workflow skill, N4 packages,
supported targets, and staged worker path. Desktop pins the SDK and runtime
selector in its package manifest. Forge stages and verifies the native runtime
outside `app.asar` before the installer is signed.
[Desktop package pins](../../desktop/package.json) · [Film package adapter](../../desktop/scripts/bundled-film.mjs)

On a supported build, open **Videos** on Desktop Home to create or open an N4
project in the current window. Desktop owns project selection, Recents, and
Chat. The N4 SDK owns the editor session, preview, and timeline.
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

The editor launches `n4-host` through the SDK. Shell workflows use the separate
`n4` command to inspect, validate, and render projects from disk. When qualifying
a CLI-enabled build, run `n4 render` through Chat's shell from the open film's
workspace and confirm the resulting frame can be opened in Chat.

The Export action is available when the selected runtime advertises
`mpeg4Export`. Qualify an export-capable build by exporting a film with video
and audio from the installed app on each supported target and checking for
H.264 video and AAC audio in the resulting MP4.
