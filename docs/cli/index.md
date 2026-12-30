---
title: Grida CLI
description: Use Grida's account services and media tools from your terminal, scripts, or your own agent harness.
keywords: [grida, cli, command line, byok, media generation]
sidebar_label: Getting started
sidebar_position: 1
tags: [cli]
format: md
---

# Grida CLI

Discover models, generate media, and keep the files in your own workflow.
Desktop does not need to be running.

These guides describe the replacement Grida CLI. See
[npm's versions and tags](https://www.npmjs.com/package/grida?activeTab=versions)
for published release availability.

## Install

Install with Node.js 24 or later:

```sh grida-setup
npm install -g grida
```

Grida’s launcher selects the native executable for your platform. No Rust toolchain is required.

Stored credentials currently support macOS and Linux. Windows users can supply
BYOK through explicit environment variables or stdin; durable account login is
not supported there yet.

## Generate your first image

Bring an OpenRouter API key and enter it at the hidden prompt:

```sh
grida ai providers configure openrouter
grida ai models list --provider openrouter --modality image --available
grida ai generate --provider openrouter --model openai/gpt-image-2 \
  --prompt "A blue ceramic teapot on a warm neutral background" --out ./image
```

Generation sends your input to the selected provider and may incur charges on
that provider account. `./image` must not already exist. A successful command
saves media and `receipt.json`, then prints their paths.

BYOK needs no Grida login. [Provider credentials](./providers.md) explains
storage and overrides. [Grida login](./auth.md) and [account credits](./account.md)
describe the separate account path required by GG.

## Find the right command

Account commands sit at the root. AI tools (provider keys, models, voices,
generation and rigging) are grouped under `grida ai`.

| Task                                   | Guide                       |
| -------------------------------------- | --------------------------- |
| Start a project from an example        | [Examples](./init.md)       |
| Sign in and manage a Grida session     | [Auth](./auth.md)           |
| Inspect memberships and cached credits | [Account](./account.md)     |
| Configure your own provider keys       | [Providers](./providers.md) |
| Discover models and accepted inputs    | [Models](./models.md)       |
| Generate media and chain local files   | [Generate](./generate.md)   |
| Run a Gateway-backed agent task        | [Agent](./agent.md)         |
| Plan and run FX workflows              | [FX](./fx.md)               |

```sh
grida --version
grida --help
grida docs ai generate
```

`--help` describes your installed version and works offline. `docs` prints a
guide URL without opening a browser; reading the guide needs a connection.
Agent, render, and MCP commands are deferred.

## Updates

When a newer `grida` is on npm, commands print one line on stderr naming it,
including `grida fx`, which updates with `grida`. Grida checks npm's public
release tags at most once a day, in the background; the request carries
nothing about you or your command. There is no check or notice in CI, with
`--json`, when stderr is not a terminal, with `GRIDA_NO_UPDATE_CHECK=1`, or when
`NO_UPDATE_NOTIFIER` is set. Like other command-line tools that honor that
variable, Grida treats any value, even an empty one, as an opt-out.

## Use Grida in scripts

Use `--json` where supported for one structured result on stdout; diagnostics
go to stderr. Errors have `error.code` and `error.message`. Exit codes are `0`
for success, `1` for operation failure, and `2` for invalid usage. Signed-out
`auth status` and logout with unconfirmed remote revocation return `1`.

`--no-input` prevents terminal questions where supported. It does not suppress
OS keyring dialogs. Interactive login rejects `--json` and `--no-input`.
Never put a key itself in a command argument.

Generation does not automatically retry a possibly accepted paid request.
Check errors and saved paths before deciding to submit again.
