---
title: Start a Grida project from an example
description: Use grida init to download an example project, verify the ZIP and extract it to a new folder. Learn how to pin a release or use a trusted registry.
keywords: [grida, cli, grida init, examples, film, timeline]
sidebar_label: Examples
sidebar_position: 8
tags: [cli]
format: md
---

# Start a Grida project from an example

Choose a project in the [examples gallery](https://grida.co/examples) and
copy its full ID. To try Grida Logo Motion, run this command in the folder
where you keep your projects.

```sh
grida init --example film-grida-logo-motion
```

Grida extracts the project ZIP into `film-grida-logo-motion` in your current
directory. For this example, go to **Home → Videos** in Grida Desktop and
open that folder. It contains the project’s `composition.timeline`.

You need an internet connection and a [Grida CLI](./index.md) build that
lists `init` in `grida --help`. Run `grida init` on its own for offline help.
Downloading an example requires no account or provider keys.

## Choose a new folder

Give the destination before `--example` to choose your own name. Its parent
directory must already exist. Grida refuses existing files and folders,
including empty folders and `.`. Choose a fresh name to get another copy.

```sh
grida init my-film --example film-tom-tom
grida init passenger --example film-stellar-parallax
```

Tom Tom includes its generated scenes. You can open `my-film` without
running a build. For Stellar Parallax, open **`passenger/film`** to edit
Passenger 04C. This project contains several timelines, and its entrypoint
is `film/composition.timeline` inside the downloaded folder.

Keep the whole project together so the timeline can find its assets. Check
the project README for any required fonts.

## Verify the download

Grida reads the [Registry v1 catalog](https://grida.co/examples/registry/v1/index.json)
and downloads only the selected project ZIP. It checks the byte count and
SHA-256 before extraction and runs no setup scripts.

Grida accepts any project type, including types the CLI doesn't recognize.
IDs use lowercase letters and digits with optional hyphens between groups.
The `film-` prefix belongs to the examples above. Grida prints the project
folder, ZIP digest and any relative entrypoint declared by the catalog.
It does not check whether that file exists or validate the project format.

An example ID can point to a newer release over time. If the ZIP is missing,
Grida refreshes the catalog once. To require a specific ZIP, add `--sha256`
followed by the 64 lowercase hexadecimal digits from a trusted copy.
Grida checks this pin even after a refresh and stops if the catalog or
download disagrees. A pin does not retrieve an older release.

Use `--registry` with the full URL of a trusted
[Registry v1](https://grida.co/examples/registry/v1/schema.json) catalog to
change the source for one command. The catalog chooses both the download
location and the expected digest. Use direct, public HTTPS URLs on port 443
without credentials, query strings, fragments or redirects.

## Use the result in scripts

```sh
grida init my-logo --example film-grida-logo-motion --json --no-input
```

The command runs without prompts. With `--json`, it prints one object to
stdout. On success, `directory` is the absolute path to the extracted project.
`entrypoint` is the relative path supplied by the catalog or `null` if
omitted. Check the file before opening it. The result also includes `id`,
`sha256` and the ZIP size in `bytes`.

Exit status `0` means success, `1` means the operation failed and `2` means
the arguments were invalid. On failure, read `error.code` and `error.message`.
