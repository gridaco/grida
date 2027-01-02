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
grida-fx call video.generate --prompt '…' --duration 5 --resolution 720p --live --json
```

Supply the visual brief. If the user specifies a provider, model or a capability
such as animated GIF or transparency, run `grida-fx nodes fx/image.generate@2`
or `grida-fx nodes fx/video.generate@1` on its own with the same command
access. Choose an eligible matching `model@provider` selector with `--route`.
For a provider-only request, choose a compatible model on that provider.
For a WebP still, use a PNG route and add `--export-format webp`. FX converts
the PNG locally. Omit quality for lossless color or add `--export-quality 85`
for lossy color. Both keep transparency.
Choose OpenRouter for GIF when available and add `--output-format gif`.
Choose a supported BYOK route for transparent output and add
`--background transparent`. If the requested provider or model is unavailable,
report that outcome before making a generation request.
Set a duration and resolution for video so FX can estimate the requested clip.
For an explicitly selected route, use options that route supports. Pass
`--aspect-ratio 16:9` for widescreen when the route supports it.
Leave off `--out` to get the chat-owned file. If the user asks for a workspace
copy, copy the returned file to that destination.

For a reference image, use `exec_command` with the `fx` input by itself. Set
`workflow` to `image-reference`, supply the visual `prompt`, and use exactly one
offered source field. Desktop passes the approved source to the bundled FX
workflow and retains its result in chat.

- `attached_image: true` uses the current submission's eligible attached PNG.
- `library_reference_id` uses the catalog ID of a Library raster selected in
  this turn.
- `workspace_reference_id` uses the ID returned by `capture_image_reference`
  for the explicitly requested workspace PNG in this turn.

Omit `model` unless the user requests a provider or model. For a directly selected
reference on the configured provider, use the workflow as requested. If the user
declines a transfer review, ask before trying again or generating without it.

If Desktop offers no image-generation command, report that image generation
is unavailable. Use an offered video tool for video where available.

The returned path is ready to use and Desktop previews the result in the chat.
If the command yields, poll its existing session. Report a failure or
unconfirmed submission and keep its route. If the provider accepted a job,
collect that job before considering another submission.
