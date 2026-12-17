---
title: Grida CLI authentication
description: Sign in to Grida, inspect your CLI session, choose credential storage, and sign out.
keywords: [grida, cli, authentication, login, credentials]
sidebar_label: Auth
sidebar_position: 2
tags: [cli]
format: md
---

# Grida CLI authentication

Grida login is for account services and Grida Gateway (GG). [BYOK generation](./providers.md)
uses your provider key independently and does not require this login.

For native client integration, session ownership, and the credential boundaries
between web, Desktop, CLI, and media providers, use the
[client authentication blueprint](../reference/authentication.md).

## Sign in

```sh
grida auth login
```

Login opens the system browser and saves a separate CLI session. Complete
sign-in on the same machine; Desktop cookies are not used. The command
temporarily listens on a registered loopback port and exits when finished.
Occupied callback ports cause failure before the browser opens.

To open the sign-in URL yourself:

```sh
grida auth login --no-browser
```

This still needs a browser on the same machine. It is not a remote device-code
or headless login. Login requires terminal interaction.

## Inspect your session

```sh
grida auth status
```

Status reads local metadata without contacting the server or displaying
credentials. A saved session is not proof that the server still accepts it;
run [`grida account view`](./account.md) to verify it online. Account requests
automatically refresh access when needed. If your session has ended, they ask
you to log in again; they never start login automatically. Access expiry alone
does not mean you need to sign in again.

For diagnostics, JSON output includes the session `state` and, when a session
is saved, its `identity` and `expiresAt`:

```sh
grida auth status --json
```

## Choose credential storage

New profiles use the OS keyring. File storage is an explicit alternative:

```sh
grida auth login --storage file
grida auth storage show
grida auth storage migrate keyring
```

`auth storage migrate file` switches an existing profile to file storage.
An unavailable keyring never silently selects a file. Account custody currently
supports macOS and Linux and is separate from the [BYOK TOML file](./providers.md).
Account profile files live under `~/.grida/auth`, or `$GRIDA_HOME/auth` when an
absolute `GRIDA_HOME` is supplied. An empty or relative auth home override is
an error. Use the storage commands to change the backend; editing profile files
manually does not revoke a session or safely migrate its credentials.

## Sign out

```sh
grida auth logout
```

Logout removes this CLI's credentials and requests revocation of this CLI session
only. Other sessions, including browser and Desktop sessions, and provider API
keys are left intact.

Local removal still happens offline. When online, logout can renew expired
credentials for the same session in memory. An already signed-out profile
exits successfully.

The hosted issuer currently rejects session-local logout for CLI OAuth
sessions with HTTP 403. Whenever revocation cannot be confirmed, the CLI
reports `unconfirmed` and exits with code `1`. Use `grida auth logout --json`
to see `revocation_failure`, which gives the failure stage and the HTTP status
when the issuer returned one.
