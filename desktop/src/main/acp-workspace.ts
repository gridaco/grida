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
  title?: string;
  updatedAtMs?: number;
  archived?: boolean;
  unread?: boolean;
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
const saveFailure =
  "Could not save local history. Check available storage before continuing.";

function recentFirst(a: Chat, b: Chat) {
  return (b.updatedAtMs ?? -1) - (a.updatedAtMs ?? -1);
}

function reusable(chat: Chat) {
  return (
    !chat.archived &&
    !chat.title &&
    !chat.draft &&
    !chat.outstanding &&
    !chat.messages.length
  );
}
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
        (c.title === undefined ||
          (typeof c.title === "string" && Array.from(c.title).length <= 256)) &&
        (c.updatedAtMs === undefined ||
          (Number.isSafeInteger(c.updatedAtMs) &&
            c.updatedAtMs >= 0 &&
            c.updatedAtMs <= 8.64e15)) &&
        (c.archived === undefined || typeof c.archived === "boolean") &&
        (c.unread === undefined || typeof c.unread === "boolean") &&
        (c.outstanding === undefined || typeof c.outstanding === "boolean") &&
        (c.peer === undefined || typeof c.peer === "string") &&
        Array.isArray(c.messages) &&
        c.messages.every(validMessage)
    ) ||
    new Set(data.chats.map((chat: Chat) => chat.id)).size !== data.chats.length
  )
    throw new Error("Cannot read local chats");
  return data.chats;
}

/** Private to the development harness. Each instance has one workspace grant and one active chat. */
export class AcpWorkspace {
  // Storage keeps the active chat first. Sidebar ordering is independent.
  private chats: Chat[];
  private agents: AcpView["agents"];
  private readonly installations = new Map<AcpAgent, AcpInstall>();
  private connection?: ReturnType<typeof AcpProcess.launch>;
  private retired = Promise.resolve(true);
  private generation = 0;
  private status: AcpView["status"] = "idle";
  private models?: AcpView["models"];
  private effort?: AcpView["effort"];
  private speed?: AcpView["speed"];
  private preparing = false;
  private sessionId?: string;
  private error?: string;
  private permissions: AcpView["permissions"] = [];
  private timer?: NodeJS.Timeout;
  private saving?: NodeJS.Timeout;
  private closed = false;
  private configuring = false;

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
      chats: this.chats.toSorted(recentFirst).map((c) => ({
        id: c.id,
        agent: c.agent,
        updatedAtMs: c.updatedAtMs,
        archived: c.archived,
        unread: c.unread,
        title:
          c.title ??
          (c.messages[0]?.text || c.draft)
            .trim()
            .replace(/\s+/g, " ")
            .slice(0, 70),
      })),
      agents: this.agents,
      status: this.status,
      error: this.error,
      permissions: this.permissions,
      models: this.models,
      effort: this.effort,
      speed: this.speed,
      preparing: this.preparing,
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
  private save(chats = this.chats) {
    clearTimeout(this.saving);
    this.saving = undefined;
    const temp = this.host.file + "." + randomUUID();
    try {
      const text = JSON.stringify({ version: 1, chats });
      if (Buffer.byteLength(text) > limit)
        throw new Error("Local history full");
      writeFileSync(temp, text, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, this.host.file);
      if (this.error === saveFailure) this.error = undefined;
      return true;
    } catch {
      this.error = saveFailure;
      return false;
    }
  }
  // Never withdraw a live session or discard a draft before the replacement
  // list is committed. Local list actions do not alter the agent's own history.
  private commitList(next: Chat[]) {
    if (!this.save(next)) {
      this.publish();
      throw new ClientError(saveFailure);
    }
    const previous = this.chat;
    this.chats = next;
    if (
      previous.id !== this.chat.id ||
      previous.agent !== this.chat.agent ||
      previous.peer !== this.chat.peer
    ) {
      this.generation++;
      this.disconnect();
      this.status = this.chat.outstanding ? "uncertain" : "idle";
      this.error = undefined;
    }
    this.publish();
  }

  private activate(chat: Chat, chats = this.chats) {
    this.commitList([
      { ...chat, unread: false },
      ...chats.filter((c) => c.id !== chat.id),
    ]);
  }

  private disconnect() {
    const previous = this.connection;
    this.connection = undefined;
    this.permissions = [];
    this.models = undefined;
    this.effort = undefined;
    this.speed = undefined;
    this.sessionId = undefined;
    if (previous) this.retired = previous.close().catch(() => false);
  }
  private receive(event: AcpClientEvent, revision: number) {
    if (this.closed || revision !== this.generation) return;
    const last = this.chat.messages.at(-1);
    switch (event.type) {
      case "models":
        this.models = event.models;
        this.effort = event.effort;
        this.speed = event.speed;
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
        if (chat.draft === action.text) return;
        chat.draft = action.text;
        if (chat.draft.trim()) chat.updatedAtMs = Date.now();
        this.publish(false);
        this.saving ??= setTimeout(() => {
          if (!this.save()) this.publish();
        }, 150);
        return;
      }
      if (
        this.configuring ||
        this.preparing ||
        this.status !== "idle" ||
        !action.text.trim() ||
        chat.draft !== action.text
      )
        throw new Error("Unconfirmed draft");
      this.status = "connecting";
      this.error = undefined;
      this.publish();
      void this.start(chat, this.generation, action.text);
      return;
    }
    if (action.type === "stop") {
      if (this.status === "connecting" || this.preparing) {
        this.generation++;
        this.preparing = false;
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
      this.configuring ||
      this.preparing ||
      (this.status !== "idle" && this.status !== "uncertain")
    )
      throw new Error("Agent busy");
    if (action.type === "prepare") {
      if (action.chatId !== chat.id || this.status !== "idle")
        throw new Error("Inactive chat");
      if (this.connection) return;
      this.preparing = true;
      this.error = undefined;
      this.publish();
      void this.start(chat, this.generation);
      return;
    }
    if (
      action.type === "model" ||
      action.type === "effort" ||
      action.type === "speed"
    ) {
      if (
        action.chatId !== chat.id ||
        !this.connection ||
        this.status !== "idle"
      )
        throw new Error("Connect first");
      const owner = this.connection;
      const options = action.type === "model" ? this.models : this[action.type];
      if (!options?.options.some((option) => option.id === action.id))
        throw new Error("Unavailable choice");
      this.configuring = true;
      this.error = undefined;
      try {
        await this.host.check();
        if (this.closed || this.connection !== owner)
          throw new Error("Session changed");
        switch (action.type) {
          case "model":
            await owner.client.setModel(action.id);
            break;
          case "effort":
            await owner.client.setEffort(action.id);
            break;
          case "speed":
            await owner.client.setSpeed(action.id);
            break;
        }
      } catch (error) {
        if (!this.closed && this.connection === owner) {
          this.error =
            error instanceof ClientError
              ? error.message
              : "Could not apply this choice. Try again.";
        }
      } finally {
        this.configuring = false;
        this.publish();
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
        this.activate({ ...chat, agent: action.agent, peer: undefined });
        return;
      case "new": {
        if (!agentName(action.agent)) throw new Error("Unknown agent");
        const empty = this.chats.find(reusable);
        this.activate(
          empty
            ? { ...empty, agent: action.agent, peer: undefined }
            : blank(action.agent)
        );
        return;
      }
      case "open":
      case "rename":
      case "archive":
      case "restore":
      case "unread":
      case "delete": {
        const row = this.chats.find((c) => c.id === action.id);
        if (!row) throw new Error("Unknown chat");
        if (action.type === "open") {
          if (row !== chat || row.unread) this.activate(row);
          return;
        }
        if (
          row.outstanding &&
          (action.type === "delete" || action.type === "archive")
        )
          throw new ClientError(
            "Keep this chat until the agent's result is confirmed."
          );
        if (action.type === "delete") {
          const remaining = this.chats.filter((c) => c !== row);
          if (chat !== row) this.commitList(remaining);
          else {
            const next = remaining
              .filter((c) => !c.archived)
              .sort(recentFirst)[0];
            this.activate(next ?? blank(chat.agent), remaining);
          }
          return;
        }
        const updated = { ...row };
        if (action.type === "rename") {
          if (typeof action.title !== "string")
            throw new Error("Invalid chat title");
          updated.title =
            Array.from(action.title.trim().slice(0, 512))
              .slice(0, 256)
              .join("") || undefined;
        } else if (action.type === "unread") updated.unread = true;
        else updated.archived = action.type === "archive";
        this.commitList(this.chats.map((c) => (c === row ? updated : c)));
        return;
      }
      default:
        throw new Error("Unsupported action");
    }
  }

  // Opening the picker negotiates a session without committing a prompt.
  // Only Send binds its ID to saved history. An empty agent session may
  // not be resumable until the provider has accepted its first turn.
  private async start(chat: Chat, revision: number, text?: string) {
    const current = () => !this.closed && revision === this.generation;
    try {
      if (!(await this.retired))
        throw new ClientError(
          "The previous agent may still be running. Check it before restarting."
        );
      await this.host.check();
      if (!current()) return;
      if (!this.connection) {
        // Launch rechecks the exact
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
        this.sessionId = session;
      }
      await this.host.check();
      if (!current() || !this.connection) return;
      if (text === undefined) {
        this.models ??= { selected: "", options: [] };
        return;
      }
      const previousSession = chat.peer;
      chat.peer = this.sessionId;
      // Record the handoff before sending. An unfinished dispatch can only
      // be inspected after restart. Never repeat it as part of recovery.
      chat.outstanding = true;
      const { updatedAtMs, unread } = chat;
      chat.updatedAtMs = Date.now();
      chat.unread = false;
      chat.draft = "";
      chat.messages.push(
        { id: randomUUID(), role: "user", text, tools: [] },
        { id: randomUUID(), role: "assistant", text: "", tools: [] }
      );
      if (!this.save()) {
        chat.messages.splice(-2);
        chat.peer = previousSession;
        chat.updatedAtMs = updatedAtMs;
        chat.unread = unread;
        chat.draft = text;
        chat.outstanding = false;
        return;
      }
      this.status = "running";
      this.publish();
      const outcome = await this.connection.client.prompt(text);
      if (!current()) return;
      chat.outstanding = false;
      chat.updatedAtMs = Date.now();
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
        text !== undefined &&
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
        this.preparing = false;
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
