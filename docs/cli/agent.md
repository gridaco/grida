---
title: Grida Agent from the CLI
description: Work with saved Desktop chats, run a Gateway task, connect an ACP client, or run one confined local ACP peer.
keywords: [agent, cli, gateway, ACP]
tags: [cli]
format: md
---

# Grida Agent from the CLI

The source-built native CLI supports `grida agent run` for scripts and
`grida agent serve --stdio` for Agent Client Protocol clients. For both commands,
use `--provider grida` with a Gateway model and, when needed, a funding
organization. Use a private state directory
to keep your chats across launches.

Pass `--initial-title "Draft comparison"` to `grida agent run` to give the
chat a provisional title when its first message is accepted. ACP clients
can read the saved title with `session/list` for that workspace.

## Use saved Desktop chats

On compatible source builds for macOS and Linux, start Desktop with
`GRIDA_DESKTOP_CHAT_CLI=1` and open the project there. This enables a local
socket for programs running as your OS user. Enable it only if you trust
those programs with your chats. Set `GRIDA_DESKTOP_CHAT_SOCKET` to the
absolute path of `chats/cli.sock` under that Desktop profile, or pass
`--socket` on each command. Use the actual path, without symbolic links.
The legacy npm CLI has no saved-chat commands.

Replace `/projects/film` with the absolute path to your project. Substitute
the session, owner and input IDs returned by the commands. Choose a fresh
request ID for each new action.

```sh
grida agent chat list --cwd /projects/film --json
grida agent chat new --cwd /projects/film --title "Colour pass" \
  --text "Compare two sky colours" --request-id colours-1 --json
grida agent chat send --cwd /projects/film --session SESSION_ID --owner-id OWNER_ID \
  --text "Use cobalt" --request-id colours-2 --json
grida agent chat status --cwd /projects/film --session SESSION_ID --owner-id OWNER_ID \
  --input-id INPUT_ID --json
```

Use `list --archived` for archived chats. Omit `--text` to read a message
from standard input. Desktop chooses the model and keeps your input in
queue order. Running it can incur charges. A receipt confirms acceptance.
If the queue is held, choose **Resume** in Desktop. Check `input_matched`
and `stale` before attributing an answer to the input. Status checks
leave the chat alone.

If the connection breaks, repeat the original command with the same
request ID, arguments and message and add `--receipt-only`. This checks
the receipt without sending another message. After restarting Desktop,
you can check an accepted message before reopening the project, even if
the chat is archived. The project must still be registered and the local
connection enabled. Restore the chat before sending
a new message. If the outcome is still unclear, look in the destination
chat before deciding what to do next.
[Command limits and errors](https://github.com/gridaco/grida/blob/main/crates/grida-cli/README.md)

## Choose a question format

Pass one of the question flags per run.

- `grida agent run --questions` enables single-question requests. The command
  writes JSON Lines with `schema_version` 1. Pending question entries have
  top-level `question` and `options` fields.
- `grida agent run --questions-v2` enables question batches. The command writes
  JSON Lines with `schema_version` 2. Each pending batch contains a nested
  `questions` array. If your script reads batch output from Grida 0.8.0, switch
  to `--questions-v2` and accept schema version 2.

In either format, a required question returns `input_required` and exit code 6.
The result identifies the session, turn, and pending questions.
An unanswered optional question expires when the turn ends.

An ACP client can reopen the session and answer pending questions using the
matching methods. [Connect an ACP client](../agent/clients.md#connect-an-acp-client)

For setup, commands, exit codes, and the available client controls, see
[Connect an agent client](../agent/clients.md#use-your-grida-login).

## Run a local ACP peer

On macOS and Linux, `grida agent run-external --profile FILE --state-dir DIRECTORY`
gives one text prompt to a reviewed ACP v1 stdio peer. Supply an existing
private state directory and a matching native sandbox helper. The private
profile selects a system executable under administrator control, its digest,
the helper's path and digest, and the workspace and runtime paths. Linux
also requires compatible bubblewrap. The peer can read the selected workspace
and runs with networking denied.

Supply `--prompt` or close stdin after sending the text. Stdout carries JSON
Lines for acceptance and the final outcome, including the local receipt ID.
Each invocation starts a fresh peer process. See the
[confined peer profile and recovery reference](https://github.com/gridaco/grida/blob/main/crates/grida-agent/README.md#run-a-confined-external-acp-peer).
