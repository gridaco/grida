---
title: Desktop settings
description: Choose Grida, Claude or Codex for new chats, manage model connections, inspect global hooks and restore archived chats in Grida Desktop.
keywords:
  [Grida Desktop, settings, Claude, Codex, hooks, archived chats, providers]
format: md
---

# Desktop settings

Open Settings from the application menu, or press **Command+,** on macOS.
Settings opens in its own window; opening it again focuses that window.
Select a category in its sidebar:

| Category        | What it contains                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------ |
| Account         | Your Grida account and sign-out action.                                                                      |
| Appearance      | Light, Dark or System theme, remembered on this device.                                                      |
| Personalization | Suggested prompts and web search.                                                                            |
| Agents          | Default agent for new chats on Macs with Apple silicon.                                                      |
| LLM Providers   | ChatGPT subscription, API-key providers and compatible text-model endpoints.                                 |
| Media Providers | Connections for image, video, audio and 3D generation.                                                       |
| Voice           | Dictation key, microphone, language, and voice dictionary.                                                   |
| Browser         | [Link destinations, downloads, site permissions, history and browser cleanup](../editor/desktop/browser.md). |
| Credits         | Your Grida AI credit information.                                                                            |
| Configuration   | Create or open the global `config.toml` for agent settings and hooks.                                        |
| Hooks           | Global hook definitions, configuration diagnostics and command trust review.                                 |
| Archived chats  | Archived chats across local workspaces, with an Unarchive action.                                            |
| About           | Desktop version and platform information.                                                                    |

## Agents

On a Mac with Apple silicon, open **Settings → Agents** or choose
**Agent settings…** from the model menu. Choose **Grida**, **Claude** or
**Codex** for Home and new chats in workspaces, Videos and pop-outs.
Grida is the default. The Agents page is unavailable on Intel Macs,
Linux and Windows.

Desktop uses your existing command-line sign-in. If your agent is marked
**Not installed**, follow these steps to connect it.

1. Choose **Set up ↗**. Use the [native Claude installer](https://code.claude.com/docs/en/quickstart)
   or the [standalone Codex installer](https://learn.chatgpt.com/docs/codex/cli).
   Install outside your project. Desktop skips executables inside
   `node_modules`, including global npm installs. Claude requires the
   official signed executable.
2. Run `claude` or `codex` in Terminal and sign in if prompted.
3. Return to Grida. Desktop checks again automatically. Select the agent.

If the agent still appears as **Not installed**, check where it was
installed. Desktop checks standard locations such as `~/.local/bin`,
`/opt/homebrew/bin` and `/usr/local/bin`. It ignores custom shell paths.

With at least one local agent installed, you can also change the default
by clicking the large icon or name in an empty workspace chat or pop-out.
The picker lists installed agents and marks the current choice with a check.
With only Grida available, the icon stays static.

If your default goes missing, Desktop keeps it selected. Reinstall it or
choose another default. Existing conversations and unsent drafts stay with
their agent. [Review local agent permissions](./permissions.md#local-agent-permissions)
before starting work in a new project.

Choose **LLM Providers** below the list in **Settings → Agents** to
manage Grida's model connections without changing your default. Claude and
Codex use their own sign-ins. The **Recommended** badges highlight Grida
and ChatGPT Subscription. They stay in place when you choose a different
agent or connect another provider.

## Configuration

Open **Settings → Configuration** to create or open your global
`config.toml`. Restart Grida after editing so new messages use the updated
settings. [Set context size and compaction](./settings.md)

## Personalization

These settings apply across your Desktop workspaces. Each control also reads
and writes the user-wide `~/.grida/config.toml`. An absolute `GRIDA_HOME`
selects a different Grida home.

**Web search** is on by default. In eligible ChatGPT Subscription chats, the
agent can search the live web when a question needs current information.
You can also ask it to search in your message.

**Follow-up behavior** sets what clicking **Send** or pressing Enter does in a
running main chat. **Queue** is the default and schedules a separate turn.
**Steer** sends eligible messages to the current turn. Messages that require
a separate turn still queue. [Guide and interrupt work](./controls.md#steer-the-current-turn)

## Suggest the next prompt

Turn on **Personalization → Suggested prompts** to let Grida suggest a follow-up after a successful reply. The preview starts off. An eligible reply in an open, empty composer can trigger one additional model request using that chat’s connection and retained context. Provider rates or usage limits can apply even if you ignore the suggestion.

For hosted chats, Grida looks for its economy model on the same connection and account. For example, a ChatGPT subscription can supply the suggestion even when you have also connected OpenRouter. Your conversation keeps its selected model. If the economy model is unavailable, the composer stays empty. A local connection, including Ollama at its default `http://localhost:11434/v1` address, can use its configured model.

Press **Tab** to put the full suggestion into your draft. Edit it and press **Send** when ready, or start typing your own message to dismiss it. Turning the switch off clears suggestions across open windows and cancels requests still waiting for a model or authorization. Turning it back on applies to future replies. A request already sent to the provider can still count toward usage. Any text you already accepted stays in your draft.

To set the same preferences by hand, edit the matching keys in the existing global file:

```toml
schema_version = 1
web_search = "automatic"

[desktop]
composer-predictions-enabled = true
follow-up-behavior = "queue"
```

Set `web_search` to `"automatic"` or omit the key to offer search in eligible
chats. Use `"disabled"` to block hosted search. The switch writes
`"automatic"` when on and `"disabled"` when off. Disabling hosted search can
block a queued request that already includes it.

Desktop reads an existing `"live"` setting as automatic. It reads older
`"on_demand"`, `"cached"`, and `"indexed"` settings as disabled.

Set `[desktop].follow-up-behavior` to `"queue"` or `"steer"`. Omitting it
uses Queue.

If you upgraded from a build with the Fast mode switch, eligible chats use
their saved speeds even when your config still contains
`[features].fast_mode = false`. Choose **Standard** in the chat’s speed picker
to use standard speed again. [Choose a response speed](./models-and-usage.md#choose-a-response-speed)

Desktop 0.7.0’s hook reader rejects the `[desktop]` table. Upgrade builds sharing this file before saving the setting, or give a concurrently used older build its own `GRIDA_HOME`. To reopen the same home with 0.7.0, remove the personalization keys and tables introduced since that build, keeping `schema_version` and any `[[hooks]]` entries.

## OpenAI API project key

On macOS or Linux, open **LLM Providers → OpenAI API**. Create an API key in
the OpenAI project you want to bill, paste it into Settings, and choose
**Save**. For a restricted key, grant **List models** read access and
**Responses API** write access.
[OpenAI project keys](https://platform.openai.com/api-keys) · [OpenAI permissions](https://developers.openai.com/api/docs/guides/rbac)

Choose a model in the **OpenAI API · Project billing** picker group to use
that project for streamed text chat and agent tool calls. The same key appears
under **Media Providers → OpenAI API** and can generate images from text for
models with a direct OpenAI badge in the catalogue. The image tool uses the
first connected provider that can serve the request in its usual provider
order. A restricted key needs write
access to the Images API for generation. Removing the key from either
Settings tab disconnects it from both. [Choose a model](./models-and-usage.md#choose-a-model)

## Grida Gateway API key

On macOS or Linux, open **LLM Providers → Grida Gateway · API key**. Create a
key with Text access, paste it into Settings, and choose **Save**. A key saved
with `grida ai providers configure gg` is available in Desktop when both use
the same Grida home. Removing it in Desktop also removes that shared key.
[Grida Gateway in Console](https://console.grida.co/_/ai-gateway)

Choose **Grida Gateway · API key** in the chat model picker. Usage is billed to
the organization associated with the key. Sign in to Grida as usual to open
Desktop. Restore the original key if a queued or interrupted turn needs that
connection again.
[Choose a model](./models-and-usage.md#choose-a-model)

## Voice dictation

Open **Voice**, then choose **Configure** next to **GPT-Transcribe**. Create
an API key for OpenAI, OpenRouter, Vercel AI Gateway, or Grida Gateway. Select
its logo, paste its key, and choose **Save**. The model row shows the saved
provider and **Delete**. **Use API key for dictation** is on when you first
save a key. Turn it off to pause dictation and keep your key. The composer mic
opens Voice settings while dictation is paused. Pausing cancels any active
dictation. Turn the switch back on to resume. To switch providers, choose
**Delete**, confirm, then choose **Configure**.

Grida Gateway keys start with `sk-gg-v1-` and need Media access. Choose a
microphone, leave the language on **Auto-detect** or select one, and add names
or phrases to the voice dictionary as needed. OpenAI, OpenRouter, and Vercel AI
Gateway use supported language selections and dictionary entries as hints.
Grida Gateway detects the language automatically and keeps your preferences
available for use with other providers.

In the composer, select the microphone, speak, and choose **Stop**. Grida
sends the completed recording to your selected provider and adds the transcript
to your draft so you can edit it before sending. If you choose **Send** while
recording or transcribing, Grida sends the message once the transcript is
ready and clears the composer for your next message.

When Voice needs a key, the microphone offers a link back to Voice settings.

## Compatible endpoints and Ollama

In **LLM Providers → Ollama**, choose **Set up Ollama**, check the Base URL,
then choose **Connect**. Saving an edited address authorizes that address.
Grida remembers the connection on this device, including after you quit and
reopen Desktop. Model discovery and opening Settings reuse the connection
without another approval dialog.

Choose **Detect** after changing the server’s context window. When the server
reports a window, Desktop shows it beside the model as **ctx** and uses it
to decide when to [compact long chats](./settings.md). For a model with a
2,048-token window, Desktop allows up to 1,024 tokens for the reply. Running
and queued messages keep the limits they started with.

If the server omits the window, Desktop keeps the last detected value. If it
has never reported one, you can enter the token count in Settings. To correct
a reported value, open **endpoints.json** and set `overrides.contextWindow`
on that model. Manual values take precedence when you detect models again.

If a saved endpoint needs to be connected again, choose **Connect** beside
its configuration. An address changed outside Settings needs this explicit
action before Desktop uses it. Choose **Remove** to disconnect the endpoint.

## Hooks

Hook definitions come from the user-wide `~/.grida/config.toml`, or
`$GRIDA_HOME/config.toml` when that absolute override is set. The Hooks category
shows the source path and configured commands, lets you review their trust,
and opens or reloads the configuration. Define, disable and remove hooks by
editing the TOML file. Workspace hook configuration and JSON imports are not
supported by this Desktop feature.
[Configure hooks](./hooks.md)

## Archived chats

Each row identifies a chat and its workspace. Choose **Unarchive** to return it
to that workspace's active chat list. This does not open the chat, start model
work or resume an unfinished turn. Archiving a chat still happens through that
chat's options menu. Archive browsing and restoration live in Settings.
Compatible builds also show the last turn's activity date, with the full local
date and time on hover. This is when work last finished or, while unfinished,
started; it is not the archive date. A chat without a recorded turn shows no
date.
[Reopen or organize a chat](./history.md#reopen-or-organize-a-chat)

These categories require a Desktop build with their native capabilities. An
older shell can load the new Settings layout while reporting that a category
requires a Desktop update.
