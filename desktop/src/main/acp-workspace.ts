// GRIDA-SEC-004 — Main binds the active project, chat, session and tool grants.
import { TranscriptActivity } from "../../../editor/lib/agent-chat/transcript-activity";
import { AcpTranscriptImages } from "./acp-transcript-images";
import { AcpEditorInput } from "./acp-editor-input";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename } from "node:path";
import { AcpAccessMode } from "../acp-contract";
import type {
  AcpAction,
  AcpIndex,
  AcpHandoff,
  AcpModels,
  AcpAgent,
  AcpMessage,
  AcpView,
} from "../acp-contract";
import {
  ClientError,
  frameDigest,
  LoginRequired,
  validTool,
  type AcpClientEvent,
} from "./acp-client";
import { AcpFollowUps } from "../../../editor/lib/agent-chat/acp-follow-ups";
import { AcpQuota } from "./acp-quota";
import { AcpProcess, type AcpInstall } from "./acp-process";
import { AcpDesktopTools } from "./acp-desktop-tools";
import { DesktopWorkbenchTools } from "./desktop-workbench-tools";
import type { AcpExtensions } from "./acp-extensions";
import type { AcpSelectionHost } from "./acp-selection-host";
import type { DesktopBrowserToolLease } from "./desktop-browser-tools";

type Chat = {
  id: string;
  agent: AcpAgent;
  draft: string;
  messages: AcpMessage[];
  queue?: AcpView["queue"];
  peer?: string;
  canFork?: boolean;
  forkBefore?: string[];
  parentChatId?: string;
  outstanding?: boolean;
  title?: string;
  updatedAtMs?: number;
  archived?: boolean;
  unread?: boolean;
};
type Choice = {
  type: "model" | "mode" | "effort" | "speed" | "plan" | "ultracode";
  selected: AcpModels["options"][number];
};
export type HomeChat =
  | "grida"
  | { agent: AcpAgent; text: string; choices: Choice[] };
type Host = {
  home?: HomeChat;
  grida?: { starting(): boolean };
  film?: AcpEditorInput.Film;
  root: string;
  displayName?: string;
  bundle: string;
  file: string;
  selection?: AcpSelectionHost;
  browser?: () => DesktopBrowserToolLease | undefined;
  extensions?: () => Promise<AcpExtensions.Grant | undefined>;
  followUp?: () => "queue" | "steer";
  check: () => Promise<void>;
  publish: (value: AcpView) => void;
};

const limit = 16 * 1024 * 1024;
const agentUnavailable = "The agent is unavailable.";
const saveFailure =
  "Could not save local history. Check available storage before continuing.";

function chatTitle(chat: Chat) {
  if (chat.title) return chat.title;
  const first = chat.messages[0];
  const text = (
    first?.text ||
    (first?.messageContext
      ? String(first.messageContext.displayParts[0].data.label)
      : chat.draft)
  )
    .trim()
    .replace(/\s+/g, " ");
  return text.length > 70 ? text.slice(0, 69) + "…" : text;
}

function recentFirst(a: Chat, b: Chat) {
  return (b.updatedAtMs ?? -1) - (a.updatedAtMs ?? -1);
}

function reusable(chat: Chat) {
  return (
    !chat.archived &&
    !chat.title &&
    !chat.draft &&
    !chat.outstanding &&
    !chat.queue &&
    !chat.messages.length
  );
}
function blank(agent: AcpAgent): Chat {
  return { id: randomUUID(), agent, draft: "", messages: [] };
}
function agentName(agent: unknown): agent is AcpAgent {
  return agent === "codex" || agent === "claude";
}
function validTime(time?: number) {
  return (
    time === undefined ||
    (Number.isSafeInteger(time) && time >= 0 && time <= 8.64e15)
  );
}
function validMessage(message: AcpMessage) {
  return (
    (message.role === "user" || message.role === "assistant") &&
    typeof message.id === "string" &&
    typeof message.text === "string" &&
    TranscriptActivity.valid(message) &&
    (message.guidance === undefined ||
      (typeof message.guidance === "string" &&
        message.guidance.length <= 4096)) &&
    (message.messageContext === undefined ||
      (message.role === "user" &&
        !!AcpEditorInput.context(message.messageContext))) &&
    (message.frameDigest === undefined ||
      (message.messageContext !== undefined &&
        typeof message.frameDigest === "string" &&
        /^[0-9a-f]{64}$/.test(message.frameDigest))) &&
    (message.selectionLabel === undefined ||
      typeof message.selectionLabel === "string") &&
    validTime(message.createdAtMs) &&
    validTime(message.completedAtMs) &&
    (message.stopped === undefined || typeof message.stopped === "boolean") &&
    Array.isArray(message.tools) &&
    message.tools.every(
      (t) =>
        validTool(t) &&
        (t.textOffset === undefined ||
          (Number.isSafeInteger(t.textOffset) &&
            t.textOffset >= 0 &&
            t.textOffset <= message.text.length))
    )
  );
}
function finishSteer(
  chat: Chat,
  outcome: "injected" | "promptRequired" | "uncertain"
) {
  const queue = chat.queue;
  const row = queue?.items.find((item) => item.id === queue.steeringId);
  if (!queue || !row) return;
  if (outcome === "promptRequired") {
    chat.queue = { ...queue, steeringId: undefined, revision: randomUUID() };
    return;
  }
  const reply = chat.messages.at(-1);
  if (reply?.role === "assistant")
    TranscriptActivity.apply(reply, {
      kind: "steering",
      id: row.id,
      text: row.text,
      createdAtMs: Date.now(),
      ...(outcome === "uncertain" && { uncertain: true }),
    });
  chat.queue = AcpFollowUps.take(queue, row.id);
  if (outcome === "uncertain" && chat.queue) chat.queue.held = true;
}

function load(file: string): { chats: Chat[]; grida?: boolean } {
  if (!existsSync(file)) return { chats: [] };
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
        validTime(c.updatedAtMs) &&
        (c.parentChatId === undefined || typeof c.parentChatId === "string") &&
        (c.canFork === undefined || typeof c.canFork === "boolean") &&
        (c.forkBefore === undefined ||
          (Array.isArray(c.forkBefore) &&
            c.forkBefore.every((id) => typeof id === "string"))) &&
        (c.archived === undefined || typeof c.archived === "boolean") &&
        (c.unread === undefined || typeof c.unread === "boolean") &&
        (c.outstanding === undefined || typeof c.outstanding === "boolean") &&
        (c.peer === undefined || typeof c.peer === "string") &&
        Array.isArray(c.messages) &&
        (c.queue === undefined ||
          (AcpFollowUps.valid(c.queue) &&
            c.messages.at(-1)?.role === "assistant")) &&
        c.messages.every(validMessage)
    ) ||
    new Set(data.chats.map((chat: Chat) => chat.id)).size !== data.chats.length
  )
    throw new Error("Cannot read local chats");
  // Never automatically replay a persisted prompt or an unconfirmed steer.
  for (const chat of data.chats as Chat[]) {
    if (chat.queue?.steeringId) finishSteer(chat, "uncertain");
    if (chat.queue) chat.queue.held = true;
  }
  return { chats: data.chats, grida: data.grida === true };
}

/** Private to the development harness. Each instance has one workspace grant and one active chat. */
export class AcpWorkspace {
  // Storage keeps the active chat first. Sidebar ordering is independent.
  private chats: Chat[];
  private agents: AcpView["agents"];
  private readonly installations = new Map<AcpAgent, AcpInstall>();
  private connection?: ReturnType<typeof AcpProcess.launch>;
  private desktop?: AcpDesktopTools;
  private lifetime?: AbortController;
  private readonly reviews = new Map<string, (allow: boolean) => void>();
  private retired = Promise.resolve(true);
  private readonly commentChannel = randomUUID();
  private generation = 0;
  private status: AcpView["status"] = "idle";
  private models?: AcpView["models"];
  private effort?: AcpView["effort"];
  private ultracode?: AcpView["ultracode"];
  private speed?: AcpView["speed"];
  private plan?: AcpView["plan"];
  private mode?: AcpView["mode"];
  private beforePlan?: AcpView["beforePlan"];
  private preparing = false;
  private presented = false;
  private grida: boolean;
  private preview?: Pick<
    AcpView,
    "models" | "effort" | "speed" | "ultracode" | "plan" | "mode"
  >;
  private probe?: { owner?: ReturnType<typeof AcpProcess.launch> };
  private suggestions: string[] = [];
  private commands?: AcpView["commands"];
  private usage?: AcpView["usage"];
  private quota?: AcpView["quota"];
  private quotaExpiry?: NodeJS.Timeout;
  private quotaCheckedAt?: number;
  // Only local message IDs cross the bridge. Cursor authority is live and session-scoped.
  private readonly cursors = new Map<string, string>();
  private sessionId?: string;
  private error?: string;
  private permissions: AcpView["permissions"] = [];
  private questions: NonNullable<AcpView["questions"]> = [];
  private timer?: NodeJS.Timeout;
  private saving?: NodeJS.Timeout;
  private closed = false;
  private configuring = false;
  private steering?: Promise<void>;
  private queueNotice?: string;
  private completedTurn?: string;
  private followUpSettings?: string;
  private changingWorkbench = false;

  private get workbench() {
    return this.host.film ? undefined : this.selection?.workbench;
  }

  private opening?: Exclude<HomeChat, "grida">;
  constructor(private readonly host: Host) {
    this.agents = this.scan();
    const history = load(host.file);
    this.chats = history.chats;
    this.grida = !!host.grida && (history.grida ?? true);
    if (!this.chats.length)
      this.chats.push(
        blank(this.agents.find((a) => a.available)?.agent ?? "codex")
      );
    if (host.home) {
      if (host.home === "grida") this.grida = true;
      else {
        this.grida = false;
        this.opening = host.home;
        const next = {
          ...blank(host.home.agent),
          draft: host.home.text,
          updatedAtMs: Date.now(),
        };
        this.chats = [next, ...this.chats.filter((row) => !reusable(row))];
      }
      // A restart may restore a draft, never the instruction to send it.
      if (!this.save()) throw new ClientError(saveFailure);
    }
    if (this.chat.outstanding) this.status = "uncertain";
    this.workbench?.bind(() => this.chat.id);
  }

  get selection() {
    return this.host.selection;
  }
  selectionChanged() {
    this.publish(false);
  }

  detachProject() {
    this.selection?.reset();
    this.desktop?.detach();
    this.lifetime?.abort();
    this.selectionChanged();
  }

  private review(title: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.status !== "running" || this.reviews.size >= 8)
      return Promise.resolve(false);
    return new Promise((resolve) => {
      const id = "grida-" + randomUUID();
      const finish = (allow: boolean) => {
        signal.removeEventListener("abort", cancel);
        this.reviews.delete(id);
        this.permissions = this.permissions.filter((p) => p.id !== id);
        this.publish();
        resolve(allow && !signal.aborted);
      };
      const cancel = () => finish(false);
      this.reviews.set(id, finish);
      this.permissions.push({
        id,
        title,
        options: [
          { id: "allow", label: "Allow once", kind: "allow_once" },
          { id: "deny", label: "Decline", kind: "reject_once" },
        ],
      });
      signal.addEventListener("abort", cancel, { once: true });
      this.publish();
    });
  }

  private get chat() {
    return this.chats[0];
  }
  private scan() {
    this.installations.clear();
    return AcpWorkspace.discover(
      this.host.bundle,
      this.host.root,
      this.installations
    );
  }
  static discover(
    bundle: string,
    root: string,
    installations?: Map<AcpAgent, AcpInstall>
  ) {
    return (["codex", "claude"] as const).map((agent) => {
      const found = AcpProcess.discover(agent, bundle, root);
      if (found) installations?.set(agent, found);
      return {
        agent,
        available: !!found,
        reason: found
          ? undefined
          : (agent === "codex" ? "Codex" : "Claude") + " not found.",
      };
    });
  }

  private setQuota(value?: AcpView["quota"]) {
    clearTimeout(this.quotaExpiry);
    const now = Date.now();
    this.quotaCheckedAt = value ? now : undefined;
    this.quota = value && AcpQuota.current(value, now);
    const snapshot = this.quota;
    if (!snapshot) return;
    const nextReset = Math.min(
      ...snapshot.pools.flatMap((pool) =>
        pool.meters.map((meter) => meter.resetsAt ?? Infinity)
      )
    );
    if (!Number.isFinite(nextReset)) return;
    // Long monthly windows can exceed Node's maximum timeout.
    this.quotaExpiry = setTimeout(
      () => {
        if (this.closed || this.quota !== snapshot) return;
        this.setQuota(snapshot);
        if (Date.now() < nextReset) return;
        this.publish();
        if (this.connection) void this.connection.client.refreshQuota();
        else void this.previewModels();
      },
      Math.min(nextReset - now, 2_147_483_647)
    );
    this.quotaExpiry.unref();
  }

  private refreshAgents(installationsOnly: boolean) {
    const { agent } = this.chat;
    const previous = this.installations.get(agent)?.identity;
    const agents = this.scan();
    const changed = previous !== this.installations.get(agent)?.identity;
    const availabilityChanged = agents.some(
      (entry, i) => entry.available !== this.agents[i].available
    );
    this.agents = agents;
    // The installation is for the next launch. A running peer still owns
    // its session, even if its executable has been upgraded or removed.
    if (changed && !this.connection) {
      this.stopPreview();
      this.preview = undefined;
      this.setQuota();
      if (this.error === agentUnavailable && this.installations.has(agent))
        this.error = undefined;
    }
    const retry = !installationsOnly && !this.preview && !this.error;
    const pending = this.probe;
    // Focus can follow usage in another app. Passive installation polling
    // must never make account requests or repeatedly launch an adapter.
    const due =
      !installationsOnly &&
      !this.chat.archived &&
      this.quotaCheckedAt !== undefined &&
      Date.now() - this.quotaCheckedAt > 60_000;
    if (due && this.connection && this.sessionId) {
      this.quotaCheckedAt = Date.now();
      void this.connection.client.refreshQuota();
    }
    if (changed || retry || (due && !this.connection))
      void this.previewModels();
    if (availabilityChanged || changed || this.probe !== pending)
      this.publish();
  }

  get gridaSelected() {
    return this.grida;
  }

  index(refresh = false): AcpIndex {
    if (this.grida && refresh) this.agents = this.scan();
    const { agent, chatId, agents, chats } = this.view();
    return {
      agent,
      chatId,
      agents,
      chats,
      grida: this.grida,
      ...(this.grida && this.host.grida?.starting() && { gridaStarting: true }),
    };
  }

  /** Only a docked workspace may hand off its editor and chat. The renderer
   * has already asked the workbench about drafts and unsaved tabs. Never copy
   * history, prompt text, approvals or a connection between runtimes. */
  async handoff(target: AcpHandoff, admit?: () => void): Promise<AcpIndex> {
    await this.host.check();
    admit?.();
    const chat = this.chat;
    if (
      this.closed ||
      this.opening ||
      this.changingWorkbench ||
      this.preparing ||
      (this.status !== "idle" && this.status !== "uncertain") ||
      !target
    )
      throw new ClientError(
        "Finish the current request before switching chats."
      );
    if (target.type === "grida") {
      if (this.grida || target.chatId !== chat.id)
        throw new ClientError("The selected chat changed.");
      this.grida = true;
      if (!this.save()) {
        this.grida = false;
        throw new ClientError(saveFailure);
      }
      this.generation++;
      this.presented = false;
      this.disconnect();
      this.selection?.reset();
    } else {
      if (!this.grida) throw new ClientError("The selected chat changed.");
      let next: Chat | undefined;
      if (target.type === "open" && typeof target.id === "string")
        next = this.chats.find((c) => c.id === target.id);
      if (target.type === "draft" && agentName(target.agent)) {
        this.agents = this.scan();
        if (!this.installations.has(target.agent))
          throw new ClientError(agentUnavailable);
        const draft = this.chats.find(
          (c) =>
            c.agent === target.agent &&
            !c.archived &&
            !c.messages.length &&
            !c.title
        );
        const empty = draft ?? this.chats.find(reusable);
        next = empty
          ? {
              ...empty,
              agent: target.agent,
              ...(empty.agent !== target.agent && { peer: undefined }),
            }
          : blank(target.agent);
      }
      if (!next) throw new ClientError("This chat is unavailable.");
      const list = [
        { ...next, unread: false },
        ...this.chats.filter((c) => c.id !== next.id),
      ];
      this.grida = false;
      if (!this.save(list)) {
        this.grida = true;
        throw new ClientError(saveFailure);
      }
      this.applyList(chat, list);
    }
    return this.index();
  }

  /** Called after admitting the chat frame. A reload or a window handoff
   * shares the active snapshot, including a pending or failed lookup. */
  present() {
    if (this.grida) throw new ClientError("The selected chat changed.");
    if (!this.presented) {
      this.presented = true;
      const home = this.opening;
      this.opening = undefined;
      if (home && (home.text.trim() || home.choices.length)) {
        this.status = "connecting";
        void this.start(
          this.chat,
          this.generation,
          home.text.trim() ? home.text : undefined,
          undefined,
          undefined,
          home.choices
        );
      } else void this.previewModels();
    }
    return this.view();
  }

  private stopPreview() {
    const owner = this.probe?.owner;
    this.probe = undefined;
    if (owner) this.retired = owner.close().catch(() => false);
  }

  private async previewModels() {
    const { agent, peer, archived } = this.chat;
    const install = this.installations.get(agent);
    if (
      !this.presented ||
      this.closed ||
      archived ||
      !install ||
      this.status !== "idle" ||
      this.preparing ||
      this.connection ||
      this.probe
    )
      return;
    const probe: { owner?: ReturnType<typeof AcpProcess.launch> } = {};
    this.probe = probe;
    try {
      if (!(await this.retired) || this.probe !== probe) return;
      await this.host.check();
      if (this.probe !== probe) return;
      // A preview creates no session, grant or history. Keep the most
      // recent account snapshot private until the project is rechecked.
      let quota: AcpView["quota"];
      const owner = AcpProcess.launch(
        install,
        this.host.bundle,
        this.host.root,
        (event) => {
          if (this.probe === probe && event.type === "quota")
            quota = event.quota;
        },
        { kind: "preview" }
      );
      probe.owner = owner;
      const choices = await owner.client
        .preview(this.host.root, peer)
        .catch(() => undefined);
      if (this.probe !== probe) return;
      await this.host.check();
      if (this.probe !== probe) return;
      if (choices) this.preview = choices;
      const pending = owner.client.pendingQuota;
      if (pending) {
        // Model selection and Send stay usable while quota loads.
        this.publish();
        await pending;
        if (this.probe !== probe) return;
        await this.host.check();
        if (this.probe !== probe) return;
      }
      this.setQuota(quota);
      // A timeout can recover on focus. A successful empty preview can
      // mean the agent needs a session, so don't keep starting processes.
      if (owner.client.supportsQuota && !quota)
        this.quotaCheckedAt = Date.now();
      else if (!this.quota) this.quotaCheckedAt = undefined;
    } catch {
      // An optional lookup must not block the draft or surface startup errors
      // before the user asks to connect. An explicit action can still retry.
    } finally {
      if (this.probe === probe) {
        this.stopPreview();
        this.publish();
      }
    }
  }

  // Codex has a separate collaboration setting. Claude exposes Plan in its
  // permission selector. Both make Grida's tools read-only for that turn.
  private get toolRestriction() {
    const plan = this.preview ? this.preview.plan : this.plan;
    const mode = this.preview ? this.preview.mode : this.mode;
    if (plan?.selected === "plan" || mode?.selected === "plan") return "plan";
    if (mode?.selected === "read-only") return "read-only";
  }

  refreshFollowUp() {
    this.publish();
  }

  private get turnId() {
    return this.status === "running" && this.chat.outstanding
      ? this.chat.messages.at(-2)?.id
      : undefined;
  }

  private get canSteer() {
    return (
      !!this.turnId &&
      !!this.connection?.client.supportsSteering &&
      !this.steering &&
      !this.chat.queue?.editing &&
      !this.permissions.length &&
      !this.questions.length &&
      (this.chat.messages.at(-1)?.timeline?.length ?? 0) < 1024
    );
  }

  view(): AcpView {
    const { id: chatId, agent, draft, messages } = this.chat;
    return {
      ...(this.host.film && {
        film: {
          projectId: this.host.film.projectId,
          channel: this.commentChannel,
        },
      }),
      workspace: this.host.displayName ?? basename(this.host.root),
      turnId: this.turnId,
      canSteer: this.canSteer,
      followUp: this.host.followUp?.() ?? "queue",
      queue: this.chat.queue,
      queueNotice: this.queueNotice,
      chatId,
      agent,
      draft,
      messages,
      chats: this.chats.toSorted(recentFirst).map((c) => ({
        id: c.id,
        agent: c.agent,
        updatedAtMs: c.updatedAtMs,
        draftOnly: !c.title && !c.messages.length,
        archived: c.archived,
        unread: c.unread,
        title: chatTitle(c),
      })),
      agents:
        this.connection && !this.installations.has(agent)
          ? this.agents.map((entry) =>
              entry.agent === agent ? { agent, available: true } : entry
            )
          : this.agents,
      status: this.status,
      error: this.error,
      permissions: this.permissions,
      ...(this.questions.length && { questions: this.questions }),
      selectionLabel:
        this.toolRestriction === "plan" ||
        this.connection?.client.hasMcpTools === false
          ? undefined
          : this.selection?.label,
      loadingModels: !!this.probe && !this.preview,
      quota: this.quota,
      ...(this.preview ?? {
        models: this.models,
        effort: this.effort,
        ultracode: this.ultracode,
        speed: this.speed,
        plan: this.plan,
        mode: this.mode,
        beforePlan: this.beforePlan,
      }),
      preparing: this.preparing,
      commands: this.commands,
      ...(this.suggestions.length && { suggestions: this.suggestions }),
      usage: this.usage,
      canFork:
        !!this.chat.peer &&
        !this.chat.outstanding &&
        this.chat.canFork !== false &&
        (!!this.connection || this.installations.has(agent)),
      forkBefore: this.chat.forkBefore,
      parentChatId: this.chat.parentChatId,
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
  private draftChanged() {
    this.publish(false);
    this.saving ??= setTimeout(() => {
      if (!this.save()) this.publish();
    }, 150);
  }
  private save(chats = this.chats) {
    clearTimeout(this.saving);
    this.saving = undefined;
    const temp = this.host.file + "." + randomUUID();
    try {
      const text = JSON.stringify({
        version: 1,
        chats,
        ...(this.grida && { grida: true }),
      });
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
  private async commitList(next: Chat[]) {
    const previous = this.chat;
    const workbench = previous.id === next[0].id ? undefined : this.workbench;
    const revision = this.generation;
    this.changingWorkbench = !!workbench;
    try {
      if (workbench) {
        const allowed = await workbench.prepare(previous.id, next[0].id);
        if (!allowed || this.closed || this.generation !== revision)
          throw new ClientError("Kept the current chat and its tabs.");
      }
      if (!this.save(next)) throw new ClientError(saveFailure);
      this.applyList(previous, next);
      if (workbench && !(await workbench.activate(this.chat.id)))
        this.error = "Couldn’t restore this chat’s tabs. Reopen the workspace.";
    } catch (error) {
      if (workbench && this.chat === previous) await workbench.cancel();
      throw error;
    } finally {
      this.changingWorkbench = false;
      this.publish();
    }
  }

  private applyList(previous: Chat, next: Chat[]) {
    this.chats = next;
    if (
      previous.id !== this.chat.id ||
      previous.agent !== this.chat.agent ||
      previous.peer !== this.chat.peer
    ) {
      this.generation++;
      this.disconnect();
      this.status = this.chat.outstanding ? "uncertain" : "idle";
      this.queueNotice = undefined;
      this.completedTurn = undefined;
      this.followUpSettings = undefined;
      this.error = undefined;
      void this.previewModels();
    } else if (previous.archived !== this.chat.archived) {
      if (this.chat.archived) {
        this.stopPreview();
        this.preview = undefined;
        this.setQuota();
      } else if (this.connection) void this.connection.client.refreshQuota();
      else void this.previewModels();
    }
  }

  private activate(chat: Chat, chats = this.chats) {
    return this.commitList([
      { ...chat, unread: false },
      ...chats.filter((c) => c.id !== chat.id),
    ]);
  }

  private endTurn() {
    this.desktop?.end();
    this.lifetime?.abort();
    this.lifetime = undefined;
  }
  private disconnect() {
    this.stopPreview();
    this.preview = undefined;
    this.endTurn();
    const desktop = this.desktop;
    this.desktop = undefined;
    desktop?.detach();
    const previous = this.connection;
    this.connection = undefined;
    this.permissions = [];
    this.questions = [];
    this.models = undefined;
    this.effort = undefined;
    this.speed = undefined;
    this.ultracode = undefined;
    this.plan = undefined;
    this.mode = undefined;
    this.beforePlan = undefined;
    this.usage = undefined;
    this.setQuota();
    this.commands = undefined;
    this.suggestions = [];
    this.cursors.clear();
    this.sessionId = undefined;
    if (previous)
      this.retired = previous
        .close()
        .catch(() => false)
        .finally(() => desktop?.close());
    else desktop?.close();
  }
  readImage(chatId: string, digest: string) {
    if (this.closed || this.chat.id !== chatId) throw Error("Inactive chat");
    try {
      return AcpTranscriptImages.read(this.host.file, this.chat, digest);
    } catch {
      throw Error("Image unavailable");
    }
  }
  private activity(item: TranscriptActivity.Item) {
    const last = this.chat.messages.at(-1);
    if (!this.chat.outstanding || last?.role !== "assistant") return;
    TranscriptActivity.apply(last, item);
    this.publish(false);
  }
  private receive(event: AcpClientEvent, revision: number) {
    if (this.closed || revision !== this.generation) return;
    const last = this.chat.messages.at(-1);
    switch (event.type) {
      case "activity":
        this.activity(event.item);
        return;
      case "tokens":
        if (this.chat.outstanding && last?.role === "assistant") {
          last.usage = event.usage;
          this.publish(false);
        }
        return;
      case "picture":
        if (
          this.chat.outstanding &&
          last?.role === "assistant" &&
          (last.timeline?.length ?? 0) < 1024 &&
          !last.timeline?.some(
            ({ item }) =>
              item.id === event.item.id &&
              item.kind === "image" &&
              item.status === "ready"
          )
        )
          this.activity(
            AcpTranscriptImages.retain(this.host.file, this.chats, event)
          );
        return;
      case "suggestions":
        this.suggestions = event.suggestions;
        break;
      case "commands":
        this.commands = event.commands;
        break;
      case "quota":
        if (this.chat.archived) return;
        this.setQuota(event.quota);
        break;
      case "usage":
        this.usage = { used: event.used, size: event.size };
        break;
      case "forkPoints":
        this.cursors.clear();
        for (const { before, cursorId } of event.points)
          this.cursors.set(before, cursorId);
        this.chat.forkBefore = [...this.cursors.keys()];
        break;
      case "planStarted":
        this.desktop?.restrict("plan");
        return;
      case "models":
        this.preview = undefined;
        if (this.models && this.models.selected !== event.models.selected)
          this.usage = undefined;
        this.models = event.models;
        this.effort = event.effort;
        this.speed = event.speed;
        this.ultracode = event.ultracode;
        this.plan = event.plan;
        // Claude Plan temporarily replaces the access mode. Retain only
        // confirmed, non-elevated alternatives across updates and pop-out.
        if (this.chat.agent !== "claude" || event.mode?.selected !== "plan") {
          this.beforePlan = undefined;
        } else {
          const prior =
            this.mode?.selected === "plan"
              ? this.beforePlan
              : this.mode?.selected;
          this.beforePlan =
            (prior === "auto" || prior === "acceptEdits") &&
            event.mode.options.some(({ id }) => id === prior)
              ? prior
              : undefined;
        }
        this.mode = event.mode;
        if (this.toolRestriction) this.desktop?.restrict(this.toolRestriction);
        break;
      case "question":
        this.questions = [...this.questions, event.question];
        break;
      case "questionClosed":
        this.questions = this.questions.filter((q) => q.id !== event.id);
        if (event.answers !== undefined)
          this.activity({
            kind: "interaction",
            id: event.id,
            label: "Question",
            outcome: event.answers.some((a) => a.length)
              ? "Answered"
              : "Dismissed",
          });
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
          // The client merges partial updates. Replace its snapshot so a peer
          // can withdraw details without moving the card in the transcript.
          const index = last.tools.findIndex((t) => t.id === event.tool.id);
          if (index !== -1)
            last.tools[index] = {
              ...event.tool,
              textOffset: last.tools[index].textOffset,
            };
          else if (last.tools.length < 512)
            last.tools.push({ ...event.tool, textOffset: last.text.length });
          TranscriptActivity.apply(last, { kind: "tool", id: event.tool.id });
        }
        this.publish(false);
        return;
      }
    }
    this.publish();
  }

  // A live handoff reuses the existing agent session. If the adapter changes
  // execution settings under pending work, require an explicit resume.
  private settingsKey() {
    return JSON.stringify([
      this.sessionId,
      this.models?.selected,
      this.mode?.selected,
      this.effort?.selected,
      this.speed?.selected,
      this.ultracode?.selected,
      this.plan?.selected,
    ]);
  }

  private holdQueue() {
    if (this.chat.queue && !this.chat.queue.held)
      this.chat.queue = {
        ...this.chat.queue,
        held: true,
        revision: randomUUID(),
      };
  }

  private drainQueue() {
    const chat = this.chat;
    const row = AcpFollowUps.next(chat.queue);
    if (
      !row ||
      this.closed ||
      this.status !== "idle" ||
      this.configuring ||
      this.preparing ||
      this.steering ||
      this.changingWorkbench ||
      chat.archived
    )
      return;
    if (this.followUpSettings && this.settingsKey() !== this.followUpSettings) {
      this.holdQueue();
      this.queueNotice =
        "Agent settings changed. Resume to use the current settings.";
      this.save();
      this.publish();
      return;
    }
    this.status = "connecting";
    this.error = undefined;
    this.publish();
    void this.start(chat, this.generation, row.text, undefined, row.id);
  }

  private async followUp(
    action: Extract<AcpAction, { type: "queue" | "enqueue" }>
  ) {
    const chat = this.chat;
    if (
      action.chatId !== chat.id ||
      chat.archived ||
      this.steering ||
      this.preparing ||
      this.configuring ||
      this.status === "connecting" ||
      this.status === "stopping"
    )
      throw new Error("Inactive queue");
    const previous = chat.queue;
    const draft = chat.draft;
    let next = previous;
    let notice: string | undefined;
    let resume = false;
    if (action.type === "enqueue") {
      if (
        !action.turnId ||
        (action.turnId !== this.turnId &&
          !(this.status === "idle" && action.turnId === this.completedTurn)) ||
        !["queue", "steer"].includes(action.delivery) ||
        action.text !== draft ||
        this.view().selectionLabel
      )
        throw new Error("Unconfirmed follow-up");
      next = AcpFollowUps.append(previous, draft);
      if (action.delivery === "steer") {
        if (this.canSteer && action.turnId === this.turnId)
          next.steeringId = next.items.at(-1)!.id;
        else
          notice =
            "The current turn couldn’t take a correction. Your message was queued.";
      }
      chat.draft = "";
    } else {
      const { change } = action;
      if (!previous || previous.revision !== action.revision)
        throw new Error("Queue changed");
      if (
        change.type === "steer" &&
        (!this.canSteer || change.turnId !== this.turnId)
      )
        throw new Error("Cannot steer this turn");
      resume = change.type === "resume";
      if (resume && this.status !== "idle")
        throw new Error("Cannot resume this chat");
      next = AcpFollowUps.change(previous, change);
    }
    chat.queue = next;
    if (action.type === "queue" && action.change.type === "write") {
      this.draftChanged();
      return;
    }
    // Admission precedes all external work. If persistence fails, neither the
    // original draft nor the original position of a queued row may be lost.
    if (!this.save()) {
      chat.queue = previous;
      chat.draft = draft;
      this.publish();
      throw new ClientError(saveFailure);
    }
    if (!previous || resume)
      this.followUpSettings = this.connection ? this.settingsKey() : undefined;
    this.queueNotice = notice;
    const row = next?.items.find((item) => item.id === next?.steeringId);
    if (row && this.connection && this.turnId) {
      const delivery = this.connection.client.steer(row.text, this.turnId).then(
        (result) => result,
        () => "uncertain" as const
      );
      const receipt = delivery.then((outcome) => {
        if (this.closed || chat !== this.chat) return;
        finishSteer(chat, outcome);
        if (outcome === "promptRequired")
          this.queueNotice =
            "The turn finished before the correction arrived. Your message was queued.";
        if (outcome === "uncertain")
          this.queueNotice =
            "Couldn’t confirm delivery. Check the reply before resending.";
        if (!this.save()) this.holdQueue();
      });
      this.steering = receipt;
      this.publish();
      await receipt;
      if (this.steering === receipt) this.steering = undefined;
    }
    this.publish();
    this.drainQueue();
  }

  async dispatch(action: AcpAction) {
    // Only present() may consume the Home request for this exact new chat.
    if (this.opening) throw new Error("Opening chat");
    if (this.grida || this.closed || !action || typeof action !== "object")
      throw new Error("Invalid chat");
    const chat = this.chat;
    if (this.changingWorkbench && action.type !== "stop")
      throw new Error("Switching chat tabs");
    if (action.type === "enqueue" || action.type === "queue")
      return this.followUp(action);
    if (action.type === "openFile") {
      if (
        action.chatId !== chat.id ||
        typeof action.path !== "string" ||
        !this.workbench
      )
        throw new Error("Inactive chat");
      const path = DesktopWorkbenchTools.editorPath(
        this.host.root,
        action.path
      );
      await this.host.check();
      if (
        this.closed ||
        this.changingWorkbench ||
        chat !== this.chat ||
        !path ||
        !(await this.workbench.open(chat.id, path))
      )
        throw new Error("File unavailable");
      return;
    }
    if (action.type === "capturedInput") {
      if (
        action.chatId !== chat.id ||
        action.agent !== chat.agent ||
        chat.archived
      )
        throw new ClientError("The original chat is no longer selected.");
      const comment = AcpEditorInput.capture(this.host.film, action);
      const prior = chat.messages.find(
        (message) => message.id === comment.requestId
      );
      if (prior) {
        if (
          prior.role !== "user" ||
          prior.text !== action.text ||
          JSON.stringify(prior.messageContext) !==
            JSON.stringify(comment.messageContext) ||
          prior.frameDigest !== (comment.frame && frameDigest(comment.frame))
        )
          throw new ClientError("The comment request changed.");
        return;
      }
      if (
        this.configuring ||
        this.preparing ||
        chat.queue ||
        this.status !== "idle"
      )
        throw new ClientError(
          "Wait for the current turn to finish and retry this comment."
        );
      const receipt = Promise.withResolvers<void>();
      this.status = "connecting";
      this.error = undefined;
      this.publish();
      void this.start(chat, this.generation, action.text, {
        ...comment,
        receipt,
      });
      return receipt.promise;
    }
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
        this.draftChanged();
        return;
      }
      if (/^\/fork(?:\s|$)/i.test(action.text.trimStart()))
        throw new Error("Use Fork chat");
      if (
        this.configuring ||
        this.preparing ||
        this.status !== "idle" ||
        chat.archived ||
        !action.text.trim() ||
        chat.queue ||
        chat.draft !== action.text
      )
        throw new Error("Unconfirmed draft");
      this.status = "connecting";
      this.error = undefined;
      this.queueNotice = undefined;
      this.publish();
      void this.start(chat, this.generation, action.text);
      return;
    }
    if (action.type === "clearSelection") {
      if (action.chatId !== chat.id) throw new Error("Inactive chat");
      this.selection?.clear();
      return;
    }
    if (action.type === "stop") {
      if (chat.queue && this.status !== "idle") {
        this.holdQueue();
        this.save();
      }
      if (this.status === "connecting" || this.preparing) {
        this.generation++;
        this.preparing = false;
        this.disconnect();
        this.status = "idle";
        this.publish();
      } else if (this.status === "running") {
        this.status = "stopping";
        this.endTurn();
        this.publish();
        await this.connection?.client.cancel();
      }
      return;
    }
    if (action.type === "answerQuestion") {
      const owner = this.connection;
      if (!owner || this.status !== "running" || action.chatId !== chat.id)
        throw new Error("Question expired");
      await this.host.check();
      if (
        this.closed ||
        this.connection !== owner ||
        this.status !== "running" ||
        this.chat.id !== action.chatId ||
        !this.questions.some((q) => q.id === action.id)
      )
        throw new Error("Question expired");
      owner.client.answerQuestion(action.id, action.answers);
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
      const choice = this.permissions
        .find((p) => p.id === action.id)
        ?.options.find((o) => o.id === action.option);
      const review = this.reviews.get(action.id);
      if (review) {
        if (action.option !== "allow" && action.option !== "deny")
          throw new Error("Invalid choice");
        review(action.option === "allow");
      } else owner.client.answer(action.id, action.option);
      if (choice)
        this.activity({
          kind: "interaction",
          id: action.id,
          label: "Approval",
          outcome: choice.kind.startsWith("allow") ? "Allowed" : "Declined",
        });
      return;
    }
    if (
      this.configuring ||
      this.preparing ||
      (this.status !== "idle" && this.status !== "uncertain")
    )
      throw new Error("Agent busy");
    if (action.type === "fork") {
      if (chat.queue) throw new Error("Follow-ups are still queued");
      return this.fork(chat, action);
    }
    if (action.type === "prepare") {
      if (action.chatId !== chat.id || this.status !== "idle" || chat.archived)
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
      action.type === "plan" ||
      action.type === "mode" ||
      action.type === "ultracode" ||
      action.type === "speed"
    ) {
      if (
        action.chatId !== chat.id ||
        chat.queue ||
        (!this.connection && !this.preview) ||
        this.status !== "idle" ||
        chat.archived
      )
        throw new Error("Connect first");
      const field = action.type === "model" ? "models" : action.type;
      const options = this.preview ? this.preview[field] : this[field];
      const selected = options?.options.find(
        (option) => option.id === action.id
      );
      if (!selected) throw new Error("Unavailable choice");
      if (action.type === "mode") {
        if (action.agent !== chat.agent) throw new Error("Inactive agent");
        const kind = AcpAccessMode.kind(chat.agent, selected.id);
        if (!kind) throw new Error("Unavailable choice");
        if (kind !== "standard" && action.confirmed !== true)
          throw new Error("Confirm this access change first.");
        if (
          kind === "profile" &&
          (action.profile?.name !== selected.name ||
            action.profile.description !== selected.description)
        )
          throw new Error("Permission profile changed.");
      }
      this.configuring = true;
      this.error = undefined;
      const revision = this.generation;
      const current = () => !this.closed && this.generation === revision;
      try {
        // The setup reply is authoritative. A preview can be out of date by
        // the time the user changes a session setting.
        await this.connect(chat, current);
        const owner = this.connection;
        if (!current() || !owner || !this.sessionId) return;
        await this.applyChoice({ type: action.type, selected });
      } catch (error) {
        if (current()) {
          if (!this.sessionId) this.disconnect();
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
        if (this.status === "idle")
          this.refreshAgents(action.installationsOnly === true);
        return;
      case "select":
        if (!agentName(action.agent) || chat.messages.length)
          throw new Error("Start a new chat");
        await this.activate({ ...chat, agent: action.agent, peer: undefined });
        return;
      case "new": {
        if (!agentName(action.agent)) throw new Error("Unknown agent");
        const empty = this.chats.find(reusable);
        await this.activate(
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
          if (row !== chat || row.unread) await this.activate(row);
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
          if (chat !== row) await this.commitList(remaining);
          else {
            const next = remaining
              .filter((c) => !c.archived)
              .sort(recentFirst)[0];
            await this.activate(next ?? blank(chat.agent), remaining);
          }
          AcpTranscriptImages.release(this.host.file, row, this.chats);
          void this.workbench?.forget(row.id);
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
        await this.commitList(this.chats.map((c) => (c === row ? updated : c)));
        return;
      }
      default:
        throw new Error("Unsupported action");
    }
  }

  private async applyChoice({ type, selected }: Choice) {
    const owner = this.connection;
    if (!owner || !this.sessionId)
      throw new ClientError("The session changed.");
    const field = type === "model" ? "models" : type;
    const live = this[field]?.options.find(
      (option) => option.id === selected.id
    );
    if (!live) throw new ClientError("That choice is no longer available.");
    if (
      type === "mode" &&
      (live.name !== selected.name || live.description !== selected.description)
    )
      throw new ClientError(
        "The permission option changed. Review it before choosing again."
      );
    switch (type) {
      case "mode":
        await owner.client.setMode(selected.id);
        break;
      case "model":
        await owner.client.setModel(selected.id);
        break;
      case "effort":
        await owner.client.setEffort(selected.id);
        break;
      case "plan":
        await owner.client.setPlan(selected.id);
        break;
      case "ultracode":
        await owner.client.setUltracode(selected.id);
        break;
      case "speed":
        await owner.client.setSpeed(selected.id);
        break;
    }
  }

  private async connect(chat: Chat, current: () => boolean) {
    this.stopPreview();
    if (!this.connection) this.setQuota();
    const revision = this.generation;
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
      if (!install) throw new ClientError(agentUnavailable);
      const extensions = await this.host.extensions?.();
      let owner: ReturnType<typeof AcpProcess.launch>;
      try {
        if (this.host.extensions) await this.host.check();
        if (!current()) {
          extensions?.close();
          return;
        }
        this.desktop = new AcpDesktopTools(
          this.host,
          extensions,
          (title, signal) => this.review(title, signal)
        );
        owner = AcpProcess.launch(
          install,
          this.host.bundle,
          this.host.root,
          (event) => {
            if (this.connection === owner) this.receive(event, revision);
          },
          { kind: "session", extensions }
        );
      } catch (error) {
        extensions?.close();
        if (current()) this.desktop = undefined;
        throw error;
      }
      this.connection = owner;
      chat.forkBefore = [];
      const history = chat.messages.flatMap((message) =>
        message.role === "user"
          ? [
              {
                id: message.id,
                text: AcpEditorInput.prompt(message),
                ...(message.frameDigest && {
                  frameDigest: message.frameDigest,
                }),
              },
            ]
          : (message.timeline ?? []).flatMap(({ item }) =>
              item.kind === "steering" && !item.uncertain
                ? [{ id: item.id, text: item.text }]
                : []
            )
      );
      const session = await owner.client.start(
        this.host.root,
        chat.peer,
        history,
        ...(this.desktop.tools.length ? [this.desktop] : [])
      );
      if (!current() || this.connection !== owner) return;
      this.sessionId = session;
      if (owner.client.supportsQuota) this.quotaCheckedAt = Date.now();
      this.preview = undefined;
      this.models ??= { selected: "", options: [] };
      chat.canFork = owner.client.canFork;
    }
    await this.host.check();
  }

  // A rewind is a non-destructive branch before a user turn. Never substitute
  // a full fork for an unavailable earlier point, or send the transcript as text.
  private async fork(chat: Chat, action: Extract<AcpAction, { type: "fork" }>) {
    const { chatId, messageId, text, command } = action;
    if (
      chat.id !== chatId ||
      !chat.peer ||
      chat.outstanding ||
      !chat.messages.length ||
      chat.canFork === false ||
      this.status !== "idle" ||
      (command !== undefined &&
        (command !== true ||
          chat.draft.trim() !== "/fork" ||
          messageId !== undefined))
    )
      throw new Error("Cannot fork this chat");
    const index =
      messageId === undefined
        ? chat.messages.length - 1
        : chat.messages.findIndex((m) => m.id === messageId);
    const message = chat.messages[index];
    if (
      !message ||
      message.messageContext ||
      (text !== undefined &&
        (message.role !== "user" ||
          typeof text !== "string" ||
          !text.trim() ||
          /^\/fork(?:\s|$)/i.test(text.trimStart()) ||
          Buffer.byteLength(text) > 65536))
    )
      throw new Error("Invalid branch point");
    const end = message.role === "assistant" ? index + 1 : index;
    const before = chat.messages[end];
    if (
      end % 2 ||
      (before && before.role !== "user") ||
      (!end && messageId === undefined)
    )
      throw new Error("Incomplete turn");
    const revision = this.generation;
    const current = () => !this.closed && revision === this.generation;
    this.status = "connecting";
    this.error = undefined;
    this.publish();
    try {
      let peer: string | undefined;
      if (end > 0) {
        await this.connect(chat, current);
        if (!current()) return;
        const owner = this.connection;
        if (!owner?.client.canFork || this.sessionId !== chat.peer)
          throw new ClientError("This agent can’t fork this chat.");
        const cursor = before && this.cursors.get(before.id);
        if (before && !cursor)
          throw new ClientError(
            "This point is no longer available. The original chat is unchanged."
          );
        peer = await owner.client.fork(cursor);
        if (!current()) return;
        if (
          owner !== this.connection ||
          !peer ||
          this.chats.some((c) => c.peer === peer)
        )
          throw new ClientError(
            "Couldn’t verify the new chat. The original is unchanged."
          );
      }
      await this.host.check();
      if (!current()) return;
      const next: Chat = {
        ...blank(chat.agent),
        parentChatId: chat.id,
        peer,
        canFork: peer ? true : undefined,
        messages: chat.messages.slice(0, end),
        draft: message.role === "user" ? (text ?? message.text) : "",
        title: Array.from("Fork of " + (chatTitle(chat) || "chat"))
          .slice(0, 256)
          .join(""),
        updatedAtMs: Date.now(),
      };
      // Commit the source and branch atomically. A failed write must not
      // clear the source draft or permit sending the edit to the source.
      await this.activate(
        next,
        command ? [{ ...chat, draft: "" }, ...this.chats.slice(1)] : this.chats
      );
      if (text !== undefined)
        await this.dispatch({ type: "send", chatId: next.id, text });
    } catch (error) {
      if (current()) {
        this.error =
          error instanceof ClientError
            ? error.message
            : "Couldn’t confirm the fork. The original chat is unchanged.";
        if (!this.sessionId) this.disconnect();
      }
    } finally {
      if (current()) {
        this.status = "idle";
        this.publish();
      }
    }
  }

  // Explicit configuration and slash commands can open a real session.
  // Only Send binds its ID to saved history. An empty agent session may
  // not be resumable until the provider has accepted its first turn.
  private async start(
    chat: Chat,
    revision: number,
    text?: string,
    comment?: ReturnType<typeof AcpEditorInput.capture> & {
      receipt: PromiseWithResolvers<void>;
    },
    queuedId?: string,
    homeChoices?: Choice[]
  ) {
    let completed = false;
    if (text !== undefined) this.completedTurn = undefined;
    const current = () => !this.closed && revision === this.generation;
    const lifetime = new AbortController();
    this.lifetime = lifetime;
    try {
      if (this.workbench && !(await this.workbench.ready(chat.id)))
        throw new ClientError(
          "This chat’s tabs are unavailable. Reopen the workspace."
        );
      if (!current()) return;
      const withSelection =
        !homeChoices &&
        !comment &&
        !queuedId &&
        text !== undefined &&
        this.view().selectionLabel;
      const capture = withSelection
        ? await this.selection?.capture(lifetime.signal)
        : undefined;
      if (!current()) return;
      if (withSelection && !capture)
        throw new ClientError(
          "The selection changed. Check it before sending."
        );
      await this.connect(chat, current);
      if (!current() || !this.connection) return;
      for (const choice of homeChoices ?? []) {
        await this.applyChoice(choice);
        if (!current() || !this.connection) return;
      }
      if (text === undefined) return;
      if (
        capture &&
        (!this.connection.client.hasMcpTools || lifetime.signal.aborted)
      )
        throw new ClientError(
          "The selection is unavailable. Check it before sending."
        );
      if (comment?.frame && !this.connection.client.supportsImages)
        throw new ClientError(
          "This agent cannot receive the captured video frame."
        );
      if (this.connection.client.hasMcpTools)
        this.desktop?.begin(lifetime.signal, this.toolRestriction, capture);
      const previousSession = chat.peer;
      chat.peer = this.sessionId;
      // Record the handoff before sending. An unfinished dispatch can only
      // be inspected after restart. Never repeat it as part of recovery.
      this.suggestions = [];
      chat.outstanding = true;
      const { updatedAtMs, unread } = chat;
      chat.updatedAtMs = Date.now();
      chat.unread = false;
      const waiting = chat.queue;
      if (queuedId && waiting) {
        chat.queue = AcpFollowUps.take(waiting, queuedId);
        this.followUpSettings = this.settingsKey();
      }
      if (!comment && !queuedId) chat.draft = "";
      const userId = comment?.requestId ?? queuedId ?? randomUUID();
      const guidance = chat.messages.length
        ? undefined
        : AcpEditorInput.guidance(this.host.film);
      const createdAtMs = chat.updatedAtMs;
      const model = this.models?.options.find(
        (m) =>
          m.id === (this.models?.resolvedDefaultId ?? this.models?.selected)
      )?.name;
      chat.messages.push(
        {
          id: userId,
          ...(model && model.length <= 256 && { model }),
          role: "user",
          text,
          tools: [],
          createdAtMs,
          ...(capture?.label && { selectionLabel: capture.label }),
          ...(guidance && { guidance }),
          ...(comment && { messageContext: comment.messageContext }),
          ...(comment?.frame && { frameDigest: frameDigest(comment.frame) }),
        },
        {
          id: randomUUID(),
          role: "assistant",
          text: "",
          tools: [],
          createdAtMs,
        }
      );
      if (!this.save()) {
        chat.messages.splice(-2);
        chat.peer = previousSession;
        chat.updatedAtMs = updatedAtMs;
        chat.unread = unread;
        chat.queue = waiting;
        if (!comment && !queuedId) chat.draft = text;
        chat.outstanding = false;
        return;
      }
      this.status = "running";
      this.publish();
      // Hand off the immutable capture only once. A receipt means the original
      // chat owns the request, independently of a later tool approval or Stop.
      const prompt = AcpEditorInput.prompt(chat.messages.at(-2)!);
      const result = comment?.frame
        ? this.connection.client.prompt(prompt, userId, comment.frame)
        : this.connection.client.prompt(prompt, userId);
      comment?.receipt.resolve();
      const outcome = await result;
      if (this.steering) await this.steering;
      if (!current()) return;
      completed =
        outcome === "completed" && this.status === "running" && !this.error;
      if (completed) this.completedTurn = userId;
      chat.outstanding = false;
      chat.updatedAtMs = Date.now();
      const last = chat.messages.at(-1)!;
      last.completedAtMs = chat.updatedAtMs;
      if (outcome === "cancelled") {
        last.stopped = true;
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
        if (chat.draft || comment) reply.text = this.error;
        else {
          chat.messages.splice(-2);
          chat.draft = text;
        }
        if (!chat.messages.length) chat.peer = undefined;
      }
    } finally {
      if (this.steering) await this.steering;
      comment?.receipt.reject(
        new ClientError(
          (current() && this.error) || "The comment was not sent."
        )
      );
      if (current()) {
        this.endTurn();
        this.permissions = [];
        this.questions = [];
        this.preparing = false;
        this.status = chat.outstanding ? "uncertain" : "idle";
        if (text !== undefined && !completed) this.holdQueue();
        if (!this.save()) this.holdQueue();
        if (completed && AcpFollowUps.next(chat.queue)) this.drainQueue();
        else this.publish();
      }
    }
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      this.selection?.reset();
      this.generation++;
      clearTimeout(this.timer);
      this.disconnect();
      this.save();
    }
    return this.retired;
  }
}
