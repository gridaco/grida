---
name: generate-media
description: Generate an image, animated GIF or video from a prompt using the chat's media provider.
---

For a prompt-only image or video, run the matching command directly through
`exec_command` with `access: "read_write"`. Send the FX command on its own so
Desktop can attach the default for this generation. A default generation needs
no discovery or setup. In Automatic, an eligible ChatGPT plan can be the
default for a single opaque PNG from text.

```sh
grida-fx call image.generate --prompt '…' --live --json
grida-fx call video.generate --prompt '…' --live --json
```

Supply the visual brief. If the user specifies a provider, model or a capability
such as animated GIF or transparency, run `grida-fx nodes fx/image.generate@2`
or `grida-fx nodes fx/video.generate@1` on its own with the same command
access. Choose an eligible matching `model@provider` selector with `--route`.
For a provider-only request, choose a compatible model on that provider.
Choose OpenRouter for GIF when available and add `--output-format gif`.
Choose a supported BYOK route for transparent output and add
`--background transparent`. If the requested provider or model is unavailable,
report that outcome before making a generation request.
For a five-second widescreen video, add `--duration 5 --aspect-ratio 16:9`.
Leave off `--out` to get the chat-owned file. If the user asks for a workspace
copy, copy the returned file to that destination.

For a Library raster selected in the current turn or an eligible PNG attached
to that turn, use the corresponding reference argument on the offered
`generate_image` tool. For a workspace PNG, use `capture_image_reference` and
pass its returned ID to `generate_image_from_workspace_reference` when those
tools are offered. Keep the selected reference with the request. If the user
declines a transfer, ask before trying again or generating without it.

Outside a turn that advertises Desktop media generation as ready, use an
offered Desktop generation tool or report that it is unavailable.

The returned path is ready to use and Desktop previews the result in the chat.
If the command yields, poll its existing session. Report a failure or
unconfirmed submission and keep its route. If the provider accepted a job,
collect that job before considering another submission.
