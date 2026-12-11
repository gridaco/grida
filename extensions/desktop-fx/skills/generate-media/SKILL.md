---
name: generate-media
description: Generate an image, animated GIF or video from a prompt using the chat's media provider.
---

For a prompt-only image or video, run the matching command through
`exec_command` with `access: "read_write"`. Desktop attaches the configured
media provider. A default generation needs no discovery or setup.

```sh
grida-fx call image.generate --prompt '…' --live --json
grida-fx call video.generate --prompt '…' --live --json
```

Supply the visual brief. For an animated GIF, use a route with `gif_output`
and add `--output-format gif`.
For a five-second widescreen video, add `--duration 5 --aspect-ratio 16:9`.
Omit `--route` to use the default.
Leave off `--out` to get the chat-owned file. If the user asks for a workspace
copy, copy the returned file to that destination. If the user names a model, run
`grida-fx nodes fx/image.generate@2` or `grida-fx nodes fx/video.generate@1`
with the same command access, then use the matching `--route`.

For a selected Library image or chat attachment, use the offered Desktop
reference tool. Outside a turn that advertises Desktop media generation as
ready, use an offered Desktop generation tool or report that it is unavailable.

The returned path is ready to use and Desktop previews the result in the chat.
If the command yields, poll its existing session. If generation fails, report
the failure. If the provider accepted a job, collect that job before considering
another submission.
