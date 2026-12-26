import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";
import type { AcpAction, AcpAgent, AcpMessage, AcpView } from "../acp-contract";
import { ClientError, LoginRequired, type AcpClientEvent } from "./acp-client";
import { AcpProcess, type AcpInstall } from "./acp-process";

type Chat = {
  id: string;
  agent: AcpAgent;
  draft: string;
  messages: AcpMessage[];
  peer?: string;
  outstanding?: boolean;
};
type Host = {
  root: string;
  displayName?: string;
  bundle: string;
  file: string;
  check: () => Promise<void>;
  publish: (value: AcpView) => void;
};

const limit = 16 * 1024 * 1024;
function blank(agent: AcpAgent): Chat {
  return { id: randomUUID(), agent, draft: "", messages: [] };
}
function agentName(agent: unknown): agent is AcpAgent {
  return agent === "codex" || agent === "claude";
}
function validMessage(message: AcpMessage) {
  return (
    (message.role === "user" || message.role === "assistant") &&
    typeof message.id === "string" &&
    typeof message.text === "string" &&
    Array.isArray(message.tools) &&
    message.tools.every(
      (t) =>
        typeof t.title === "string" &&
        typeof t.id === "string" &&
        ["pending", "in_progress", "completed", "failed"].includes(t.status)
    )
  );
}
function load(file: string): Chat[] {
  if (!existsSync(file)) return [];
  const info = lstatSync(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    info.size > limit ||
    (info.mode & 0o077) !== 0
  )
    throw new Error("Invalid local chat file");
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (
    data.version !== 1 ||
    !Array.isArray(data.chats) ||
    !data.chats.every(
      (c: Chat) =>
        agentName(c.agent) &&
        typeof c.id === "string" &&
        typeof c.draft === "string" &&
        (c.peer === undefined || typeof c.peer === "string") &&
        Array.isArray(c.messages) &&
        c.messages.every(validMessage)
    )
  )
    throw new Error("Cannot read local chats");
  return data.chats;
}

/** Private to the development harness. Each instance has one workspace grant and one active chat. */
export class AcpWorkspace {
  private readonly chats: Chat[];
  private agents: AcpView["agents"];
  private readonly installations = new Map<AcpAgent, AcpInstall>();
  private connection?: ReturnType<typeof AcpProcess.launch>;
  private retired = Promise.resolve(true);
  private generation = 0;
  private status: AcpView["status"] = "idle";
  private models?: AcpView["models"];
  private error?: string;
  private permissions: AcpView["permissions"] = [];
  private timer?: NodeJS.Timeout;
  private saving?: NodeJS.Timeout;
  private closed = false;
  private changingModel = false;

  constructor(private readonly host: Host) {
    this.agents = this.scan();
    this.chats = load(host.file);
    if (!this.chats.length)
      this.chats.push(
        blank(this.agents.find((a) => a.available)?.agent ?? "codex")
      );
    if (this.chat.outstanding) this.status = "uncertain";
  }

  private get chat() {
    return this.chats[0];
  }
  private scan() {
    this.installations.clear();
    return (["codex", "claude"] as const).map((agent) => {
      const found = AcpProcess.discover(
        agent,
        this.host.bundle,
        this.host.root
      );
      if (found) this.installations.set(agent, found);
      return {
        agent,
        available: !!found,
        reason: found
          ? undefined
          : "Install " +
            (agent === "codex" ? "Codex" : "Claude") +
            " and check again.",
      };
    });
  }
  view(): AcpView {
    const { id: chatId, agent, draft, messages } = this.chat;
    return {
      workspace: this.host.displayName ?? basename(this.host.root),
      chatId,
      agent,
      draft,
      messages,
      chats: this.chats.map((c) => ({
        id: c.id,
        agent: c.agent,
        title: (c.messages[0]?.text || c.draft)
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 70),
      })),
      agents: this.agents,
      status: this.status,
      error: this.error,
      permissions: this.permissions,
      models: this.models,
    };
  }
  private publish(immediate = true) {
    if (this.closed) return;
    if (!immediate) {
      this.timer ??= setTimeout(() => this.publish(), 40);
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.host.publish(this.view());
  }
  private save() {
    clearTimeout(this.saving);
    this.saving = undefined;
    const temp = this.host.file + "." + randomUUID();
    try {
      const text = JSON.stringify({ version: 1, chats: this.chats });
      if (Buffer.byteLength(text) > limit)
        throw new Error("Local history full");
      writeFileSync(temp, text, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, this.host.file);
      return true;
    } catch {
      this.error =
        "Could not save local history. Check available storage before continuing.";
      return false;
    }
  }
  private disconnect() {
    const previous = this.connection;
    this.connection = undefined;
    this.permissions = [];
    this.models = undefined;
    if (previous) this.retired = previous.close().catch(() => false);
  }
  private receive(event: AcpClientEvent, revision: number) {
    if (this.closed || revision !== this.generation) return;
    const last = this.chat.messages.at(-1);
    switch (event.type) {
      case "models":
        this.models = event.models;
        break;
      case "permission":
        this.permissions.push(event.permission);
        break;
      case "permissionClosed":
        this.permissions = this.permissions.filter((p) => p.id !== event.id);
        break;
      case "disconnected":
        this.error = event.message;
        this.disconnect();
        break;
      case "tool":
      case "text": {
        if (!this.chat.outstanding || last?.role !== "assistant") return;
        if (event.type === "text") {
          const room = 512 * 1024 - last.text.length;
          last.text += event.text.slice(0, room);
          if (event.text.length > room)
            this.error =
              "The transcript reached its text limit. The reply is truncated.";
        } else {
          const tool = last.tools.find((t) => t.id === event.tool.id);
          if (tool) Object.assign(tool, event.tool);
          else if (last.tools.length < 512) last.tools.push(event.tool);
        }
        this.publish(false);
        return;
      }
    }
    this.publish();
  }

  async dispatch(action: AcpAction) {
    if (this.closed || !action || typeof action !== "object")
      throw new Error("Invalid chat");
    const chat = this.chat;
    if (action.type === "draft" || action.type === "send") {
      if (
        action.chatId !== chat.id ||
        typeof action.text !== "string" ||
        Buffer.byteLength(action.text) > 65536
      )
        throw new Error("Invalid draft");
      if (action.type === "draft") {
        if (this.status === "connecting") throw new Error("Already sending");
        chat.draft = action.text;
        this.saving ??= setTimeout(() => {
          if (!this.save()) this.publish();
        }, 150);
        return;
      }
      if (
        this.changingModel ||
        this.status !== "idle" ||
        !action.text.trim() ||
        chat.draft !== action.text
      )
        throw new Error("Unconfirmed draft");
      this.status = "connecting";
      this.error = undefined;
      this.publish();
      void this.send(chat, action.text, this.generation);
      return;
    }
    if (action.type === "stop") {
      if (this.status === "connecting") {
        this.generation++;
        this.disconnect();
        this.status = "idle";
        this.publish();
      } else if (this.status === "running") {
        this.status = "stopping";
        this.publish();
        await this.connection?.client.cancel();
      }
      return;
    }
    if (action.type === "answer") {
      if (!this.connection || this.status !== "running")
        throw new Error("Approval expired");
      const owner = this.connection;
      await this.host.check();
      if (
        this.closed ||
        this.connection !== owner ||
        this.status !== "running" ||
        !this.permissions.some((p) => p.id === action.id)
      )
        throw new Error("Approval expired");
      owner.client.answer(action.id, action.option);
      return;
    }
    if (
      this.changingModel ||
      (this.status !== "idle" && this.status !== "uncertain")
    )
      throw new Error("Agent busy");
    if (action.type === "model") {
      if (!this.connection || this.status !== "idle")
        throw new Error("Connect first");
      const owner = this.connection;
      this.changingModel = true;
      try {
        await this.host.check();
        if (this.closed || this.connection !== owner)
          throw new Error("Session changed");
        await owner.client.setModel(action.id);
      } finally {
        this.changingModel = false;
      }
      return;
    }
    switch (action.type) {
      case "refresh":
        this.agents = this.scan();
        if (this.status === "idle") this.error = undefined;
        this.publish();
        return;
      case "select":
        if (!agentName(action.agent) || chat.messages.length)
          throw new Error("Start a new chat");
        chat.agent = action.agent;
        chat.peer = undefined;
        break;
      case "open": {
        const index = this.chats.findIndex((c) => c.id === action.id);
        if (index < 0) throw new Error("Unknown chat");
        if (!index) return;
        this.chats.unshift(...this.chats.splice(index, 1));
        break;
      }
      case "new":
        if (!agentName(action.agent)) throw new Error("Unknown agent");
        this.chats.unshift(blank(action.agent));
        break;
      default:
        throw new Error("Unsupported action");
    }
    this.generation++;
    this.disconnect();
    this.status = this.chat.outstanding ? "uncertain" : "idle";
    this.error = undefined;
    this.save();
    this.publish();
  }

  private async send(chat: Chat, text: string, revision: number) {
    const current = () => !this.closed && revision === this.generation;
    try {
      if (!(await this.retired))
        throw new ClientError(
          "The previous agent may still be running. Check it before restarting."
        );
      await this.host.check();
      if (!current()) return;
      if (!this.connection) {
        // Send starts the selected local agent. Launch rechecks the exact
        // CLI and adapter discovered for this workspace before spawning.
        const install = this.installations.get(chat.agent);
        if (!install)
          throw new ClientError(
            "The agent is unavailable. Check the installation and refresh."
          );
        const owner: ReturnType<typeof AcpProcess.launch> = AcpProcess.launch(
          install,
          this.host.bundle,
          this.host.root,
          (event) => {
            if (this.connection === owner) this.receive(event, revision);
          }
        );
        this.connection = owner;
        const session = await owner.client.start(this.host.root, chat.peer);
        if (!current() || this.connection !== owner) return;
        chat.peer = session;
      }
      await this.host.check();
      if (!current() || !this.connection) return;
      // Record the handoff before sending. An unfinished dispatch can only
      // be inspected after restart. Never repeat it as part of recovery.
      chat.outstanding = true;
      chat.draft = "";
      chat.messages.push(
        { id: randomUUID(), role: "user", text, tools: [] },
        { id: randomUUID(), role: "assistant", text: "", tools: [] }
      );
      if (!this.save()) {
        chat.messages.splice(-2);
        chat.draft = text;
        chat.outstanding = false;
        return;
      }
      this.status = "running";
      this.publish();
      const outcome = await this.connection.client.prompt(text);
      if (!current()) return;
      chat.outstanding = false;
      if (outcome === "cancelled") {
        const last = chat.messages.at(-1)!;
        last.text += "\n\n_Stopped._";
        this.disconnect();
      }
    } catch (error) {
      if (!current()) return;
      this.disconnect();
      this.error =
        error instanceof ClientError
          ? error.message
          : "Could not connect to the agent.";
      // ACP authentication rejection is a confirmed refusal before execution.
      const reply = chat.messages.at(-1);
      if (
        chat.outstanding &&
        error instanceof LoginRequired &&
        reply?.role === "assistant" &&
        !reply.text &&
        !reply.tools.length
      ) {
        chat.outstanding = false;
        if (chat.draft) reply.text = this.error;
        else {
          chat.messages.splice(-2);
          chat.draft = text;
        }
        if (!chat.messages.length) chat.peer = undefined;
      }
    } finally {
      if (current()) {
        this.permissions = [];
        this.status = chat.outstanding ? "uncertain" : "idle";
        this.save();
        this.publish();
      }
    }
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      this.generation++;
      clearTimeout(this.timer);
      this.disconnect();
      this.save();
    }
    return this.retired;
  }
}
