// GRIDA-SEC-004 — Main binds the active project, chat, session and tool grants.
import { TranscriptActivity } from "../../../editor/lib/agent-chat/transcript-activity";
import { ChatLifecycle } from "./chat-lifecycle";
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
import {
  AcpAccessMode,
  AcpSettings,
  canReviseAcpMessage,
} from "../acp-contract";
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
  AgentBusy,
  ClientError,
  PromptRejected,
  RewindUnconfirmed,
  validTool,
  type AcpClientEvent,
} from "./acp-client";
import { AcpOutgoing } from "../../../editor/lib/agent-chat/acp-outgoing";
import { AcpFollowUps } from "../../../editor/lib/agent-chat/acp-follow-ups";
import { AcpTurnSettings } from "./acp-turn-settings";
import { applyReplyText } from "./acp-reply-text";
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
  outgoing?: AcpView["outgoing"];
  messages: AcpMessage[];
  queue?: AcpFollowUps.AcpQueue;
  nextSettings?: AcpSettings.Selection;
  peer?: string;
  canFork?: boolean;
  forkBefore?: string[];
  reviseBefore?: string[];
  pendingEdit?: { id: string; text: string };
  parentChatId?: string;
  outstanding?: boolean;
  title?: string;
  agentTitle?: string;
  updatedAtMs?: number;
  archived?: boolean;
  unread?: boolean;
  readRevision?: number;
  readReplyId?: string;
};
function markUnread(chat: Chat) {
  chat.unread = true;
  chat.readRevision = (chat.readRevision ?? 0) + 1;
}
type Choice = {
  type: AcpSettings.Key;
  selected: AcpModels["options"][number];
};
export type HomeChat =
  | "grida"
  | { agent: AcpAgent; text: string; choices: Choice[] };
export type AcpLifecycle = ChatLifecycle.Event & { readonly agent: AcpAgent };
type Host = {
  home?: HomeChat;
  attached: () => boolean;
  grida: { starting(): boolean } | undefined;
  film: AcpEditorInput.Film | undefined;
  root: string;
  displayName?: string;
  bundle: string;
  file: string;
  selection: AcpSelectionHost | undefined;
  browser: (() => DesktopBrowserToolLease | undefined) | undefined;
  extensions: () => Promise<AcpExtensions.Grant | undefined>;
  followUp: () => "queue" | "steer";
  check: () => Promise<void>;
  publish: (value: AcpView) => void;
  onLifecycle: ChatLifecycle.Observer<AcpLifecycle>;
};

const limit = 16 * 1024 * 1024;
const agentUnavailable = "The agent is unavailable.";
const saveFailure =
  "Could not save local history. Check available storage before continuing.";
const editUnconfirmed =
  "Couldn’t confirm how much history the agent kept. The replacement wasn’t sent.";

function chatTitle(chat: Chat) {
  if (chat.title) return chat.title;
  if (chat.agentTitle && chat.messages.length) return chat.agentTitle;
  const first = chat.messages[0];
  const pending = chat.queue?.items[0];
  const text = (
    first?.text ||
    (first?.messageContext
      ? String(first.messageContext.displayParts[0].data.label)
      : (AcpOutgoing.sending(chat)?.text ??
        chat.outgoing?.[0]?.text ??
        (pending?.capture
          ? pending.text || AcpEditorInput.label(pending.capture.messageContext)
          : undefined) ??
        chat.draft))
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
    !AcpOutgoing.hasInput(chat)
  );
}
function blank(agent: AcpAgent): Chat {
  return { id: randomUUID(), agent, draft: "", messages: [] };
}
// New, Grida handoff and explicit selection may all reuse an unsent draft.
// Only user-owned metadata can cross agents. Even a refused first prompt
// can leave peer-specific settings that the other agent cannot load.
function assignDraft(chat: Chat, agent: AcpAgent): Chat {
  if (AcpOutgoing.hasInput(chat)) throw new Error("Start a new chat");
  if (chat.agent === agent) return { ...chat, peer: undefined };
  const { id, draft, title, updatedAtMs, archived, unread, readRevision } =
    chat;
  return {
    id,
    agent,
    draft,
    messages: [],
    title,
    updatedAtMs,
    archived,
    unread,
    readRevision,
  };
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
    !message.timeline?.some(
      ({ item }) =>
        item.kind === "steering" &&
        item.messageContext !== undefined &&
        !AcpEditorInput.context(item.messageContext)
    ) &&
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
    (message.notInserted === undefined ||
      (message.role === "user" && message.notInserted === true)) &&
    (message.selectionLabel === undefined ||
      typeof message.selectionLabel === "string") &&
    validTime(message.createdAtMs) &&
    validTime(message.completedAtMs) &&
    (message.stopped === undefined || typeof message.stopped === "boolean") &&
    (message.failure === undefined ||
      (message.role === "assistant" &&
        typeof message.failure === "string" &&
        message.failure.length <= 256 &&
        !message.stopped)) &&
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
// The adapter can stream the rest of its reply before acknowledging a
// correction. Reserve its position at submission, including across a crash.
function markSteer(chat: Chat, state: "pending" | "injected" | "remove") {
  const queue = chat.queue;
  const row = queue?.items.find((item) => item.id === queue.steeringId);
  const reply = chat.messages.at(-1);
  if (!row || reply?.role !== "assistant") return;
  const marker = reply.timeline?.find(({ item }) => item.id === row.id)?.item;
  if (state === "remove") {
    if (marker?.kind === "steering")
      reply.timeline = reply.timeline?.filter(({ item }) => item !== marker);
    return;
  }
  TranscriptActivity.apply(reply, {
    kind: "steering",
    id: row.id,
    text: row.text,
    ...(row.capture && {
      messageContext: row.capture.messageContext,
      frameDigest: row.capture.frameDigest,
    }),
    createdAtMs: marker?.kind === "steering" ? marker.createdAtMs : Date.now(),
    ...(state === "pending" && { uncertain: true }),
  });
}
function finishSteer(
  chat: Chat,
  outcome: "injected" | "promptRequired" | "cancelled" | "uncertain"
) {
  const queue = chat.queue;
  if (!queue?.steeringId) return;
  if (outcome === "promptRequired" || outcome === "cancelled") {
    markSteer(chat, "remove");
    chat.queue = {
      ...queue,
      held: queue.held || outcome === "cancelled",
      steeringId: undefined,
      revision: randomUUID(),
    };
    return;
  }
  markSteer(chat, outcome === "uncertain" ? "pending" : "injected");
  chat.queue = AcpFollowUps.take(queue, queue.steeringId);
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
        AcpOutgoing.valid(c.outgoing) &&
        AcpTurnSettings.valid(c.nextSettings, c.agent) &&
        (c.title === undefined ||
          (typeof c.title === "string" && Array.from(c.title).length <= 256)) &&
        (c.agentTitle === undefined ||
          (typeof c.agentTitle === "string" &&
            c.agentTitle.length <= 256 &&
            !/[\p{Cc}\p{Bidi_Control}]/u.test(c.agentTitle))) &&
        validTime(c.updatedAtMs) &&
        (c.parentChatId === undefined || typeof c.parentChatId === "string") &&
        (c.canFork === undefined || typeof c.canFork === "boolean") &&
        (c.forkBefore === undefined ||
          (Array.isArray(c.forkBefore) &&
            c.forkBefore.every((id) => typeof id === "string"))) &&
        (c.reviseBefore === undefined ||
          (Array.isArray(c.reviseBefore) &&
            c.reviseBefore.every((id) => typeof id === "string"))) &&
        (c.pendingEdit === undefined ||
          (typeof c.pendingEdit?.id === "string" &&
            typeof c.pendingEdit.text === "string" &&
            !!c.pendingEdit.text.trim() &&
            Buffer.byteLength(c.pendingEdit.text) <= 65536)) &&
        (c.archived === undefined || typeof c.archived === "boolean") &&
        (c.unread === undefined || typeof c.unread === "boolean") &&
        (c.readRevision === undefined ||
          (Number.isSafeInteger(c.readRevision) && c.readRevision >= 0)) &&
        (c.readReplyId === undefined || typeof c.readReplyId === "string") &&
        (c.outstanding === undefined || typeof c.outstanding === "boolean") &&
        (c.peer === undefined || typeof c.peer === "string") &&
        Array.isArray(c.messages) &&
        (c.queue === undefined ||
          (AcpFollowUps.valid(c.queue) &&
            c.queue.items.every(
              (item) =>
                AcpTurnSettings.valid(item.settings, c.agent) &&
                (item.capture === undefined ||
                  AcpEditorInput.validCapture(item.capture))
            ) &&
            (c.messages.at(-1)?.role === "assistant" ||
              (!c.messages.length &&
                c.queue.items.every((item) => item.capture))))) &&
        c.messages.every(validMessage)
    ) ||
    new Set(data.chats.map((chat: Chat) => chat.id)).size !== data.chats.length
  )
    throw new Error("Cannot read local chats");
  // Never automatically replay a persisted prompt or an unconfirmed steer.
  for (const chat of data.chats as Chat[]) {
    // A restart cannot tell whether the peer cut history before disconnect.
    if (chat.pendingEdit) chat.outstanding = true;
    AcpOutgoing.recover(chat);
    if (chat.queue?.steeringId) finishSteer(chat, "uncertain");
    if (chat.queue) chat.queue.held = true;
  }
  return { chats: data.chats, grida: data.grida === true };
}

/** One catalog writer per project. The first row is the selected local
 * conversation, never the source of truth for a peer's in-flight callbacks. */
export class AcpWorkspace {
  private chats: Chat[];
  private readonly frames: AcpEditorInput.PendingFrames;
  private grida: boolean;
  private readonly sessions = new Map<string, ChatSession>();
  private agents: AcpView["agents"];
  private readonly installations = new Map<AcpAgent, AcpInstall>();
  private commentChannel = randomUUID();
  private opening?: Exclude<HomeChat, "grida">;
  private retired = Promise.resolve(true);
  private timer?: NodeJS.Timeout;
  private saving?: NodeJS.Timeout;
  private storageError?: string;
  private changingWorkbench = false;
  private closed = false;
  private detached = false;
  private placement = 0;
  private presented = false;

  constructor(private readonly host: Host) {
    this.agents = this.scan();
    const history = load(host.file);
    this.chats = history.chats;
    this.frames = new AcpEditorInput.PendingFrames(host.file, this.chats);
    this.grida = !!host.grida && (history.grida ?? true);
    if (!this.chats.length)
      this.chats.push(
        blank(this.agents.find((a) => a.available)?.agent ?? "codex")
      );
    if (host.home) this.openHome(host.home);
    this.attachView();
  }

  private get chat() {
    return this.chats[0];
  }
  private get attached() {
    return !this.detached && this.host.attached();
  }
  private get workbench() {
    return this.host.film ? undefined : this.selection?.workbench;
  }
  get selection() {
    return this.host.selection;
  }
  get gridaSelected() {
    return this.grida;
  }
  get hasLiveWork() {
    return Array.from(this.sessions.values()).some((s) => s.running);
  }
  hasChat(id: string, agent: AcpAgent) {
    return (
      !this.closed &&
      this.chats.some((c) => c.id === id && c.agent === agent && !c.archived)
    );
  }
  selectionChanged() {
    this.publish(false);
  }
  refreshFollowUp() {
    this.publish();
  }
  attachView() {
    this.detached = false;
    this.commentChannel = randomUUID();
    this.workbench?.bind(() => this.chat.id);
  }
  detachView() {
    this.detached = true;
    this.placement++;
    this.opening = undefined;
    this.presented = false;
    this.selection?.reset();
    this.sessions.get(this.chat.id)?.detachView();
    if (this.saving) this.save();
  }

  /** Home may open a different draft in a project whose agent is still
   * working. Only the in-memory request can trigger an initial send. */
  openHome(home: HomeChat) {
    if (this.closed || this.opening || this.changingWorkbench)
      throw new ClientError("Opening chat");
    const grida = home === "grida";
    const list = grida
      ? this.chats
      : [
          { ...blank(home.agent), draft: home.text, updatedAtMs: Date.now() },
          ...this.chats.filter(
            (row) => !reusable(row) || this.sessions.get(row.id)?.running
          ),
        ];
    if (!this.save(list, grida)) throw new ClientError(saveFailure);
    this.presented = false;
    this.opening = grida ? undefined : home;
    this.applyList(list, grida);
  }

  private get session() {
    const chat = this.chat;
    let session = this.sessions.get(chat.id);
    if (!session) {
      session = new ChatSession(chat, this.host, this.control);
      this.sessions.set(chat.id, session);
    }
    return session;
  }

  private readonly control: SessionControl = {
    visible: (chat) => !this.grida && this.chat === chat && this.attached,
    placement: () => this.placement,
    switching: () => this.changingWorkbench,
    chats: () => this.chats,
    frames: () => this.frames,
    rows: () => this.rows(),
    channel: () => this.commentChannel,
    agents: () => this.agents,
    installations: this.installations,
    scan: () => (this.agents = this.scan()),
    retired: () => this.retired,
    retire: (closing) => {
      this.retired = Promise.all([this.retired, closing]).then(
        ([previous, next]) => previous && next
      );
    },
    save: () => this.save(),
    draftChanged: () => this.draftChanged(),
    publish: (immediate) => this.publish(immediate),
    fork: async (chat, next, current, command) => {
      if (this.chat !== chat || this.grida || !this.attached)
        throw new ClientError("The selected chat changed.");
      await this.activate(
        next,
        command ? [{ ...chat, draft: "" }, ...this.chats.slice(1)] : this.chats,
        current
      );
    },
  };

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

  private rows() {
    return this.chats.toSorted(recentFirst).map((c) => {
      const session = this.sessions.get(c.id);
      return {
        id: c.id,
        agent: c.agent,
        updatedAtMs: c.updatedAtMs,
        draftOnly: !c.title && !AcpOutgoing.hasInput(c),
        archived: c.archived,
        unread: c.unread,
        title: chatTitle(c),
        ...(session?.running && { running: true }),
        ...(session?.inputNeeded && { inputNeeded: true }),
        ...(c.outstanding && !session?.running && { uncertain: true }),
      };
    });
  }
  index(refresh = false): AcpIndex {
    if (this.grida && refresh) this.agents = this.scan();
    return {
      agent: this.chat.agent,
      chatId: this.chat.id,
      agents: this.session.availableAgents,
      chats: this.rows(),
      grida: this.grida,
      ...(this.grida && this.host.grida?.starting() && { gridaStarting: true }),
    };
  }
  async handoff(target: AcpHandoff, admit?: () => void): Promise<AcpIndex> {
    const placement = this.placement;
    await this.host.check();
    admit?.();
    if (
      this.closed ||
      !this.attached ||
      this.opening ||
      this.changingWorkbench ||
      placement !== this.placement ||
      !this.session.canSwitch ||
      !target
    )
      throw new ClientError(
        "Finish the current request before switching chats."
      );
    if (target.type === "grida") {
      if (this.grida || target.chatId !== this.chat.id)
        throw new ClientError("The selected chat changed.");
      if (!this.save(this.chats, true)) throw new ClientError(saveFailure);
      this.presented = false;
      this.applyList(this.chats, true);
      this.selection?.reset();
    } else {
      if (!this.grida) throw new ClientError("The selected chat changed.");
      let next: Chat | undefined;
      if (target.type === "open" && typeof target.id === "string")
        next = this.chats.find((c) => c.id === target.id);
      if (target.type === "draft" && agentName(target.agent)) {
        this.agents = this.scan();
        next = this.newDraft(target.agent);
      }
      if (!next) throw new ClientError("This chat is unavailable.");
      const list = [next, ...this.chats.filter((c) => c.id !== next.id)];
      if (!this.save(list, false)) throw new ClientError(saveFailure);
      this.applyList(list, false);
    }
    return this.index();
  }

  present() {
    if (this.grida || this.closed || !this.attached)
      throw new ClientError("The selected chat changed.");
    if (!this.presented) {
      this.presented = true;
      const home = this.opening;
      this.opening = undefined;
      this.session.present(home);
    }
    return this.view();
  }
  view(): AcpView {
    const view = this.session.view();
    if (this.storageError) view.error = this.storageError;
    return view;
  }
  readImage(chatId: string, digest: string) {
    if (this.closed || this.grida || !this.attached || this.chat.id !== chatId)
      throw Error("Inactive chat");
    try {
      return AcpTranscriptImages.read(this.host.file, this.chat, digest);
    } catch {
      throw Error("Image unavailable");
    }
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
  private save(chats = this.chats, grida = this.grida) {
    clearTimeout(this.saving);
    this.saving = undefined;
    const temp = this.host.file + "." + randomUUID();
    try {
      const text = JSON.stringify({
        version: 1,
        chats,
        ...(grida && { grida: true }),
      });
      if (Buffer.byteLength(text) > limit)
        throw new Error("Local history full");
      writeFileSync(temp, text, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, this.host.file);
      this.frames.reconcile(chats);
      if (this.storageError === saveFailure) this.storageError = undefined;
      return true;
    } catch {
      this.storageError = saveFailure;
      return false;
    }
  }

  private async commitList(next: Chat[], current?: () => boolean) {
    const previous = this.chat;
    const workbench = previous.id === next[0].id ? undefined : this.workbench;
    const placement = this.placement;
    this.changingWorkbench = !!workbench;
    try {
      if (workbench) {
        const allowed = await workbench.prepare(previous.id, next[0].id);
        if (
          !allowed ||
          this.closed ||
          !this.attached ||
          this.placement !== placement ||
          (current && !current())
        )
          throw new ClientError("Kept the current chat and its tabs.");
      }
      // Keep the live rows through unsaved-tab confirmation. A background
      // turn may have received text or completed while that dialog was open.
      if (!this.save(next)) throw new ClientError(saveFailure);
      this.applyList(next, false);
      if (workbench && !(await workbench.activate(this.chat.id)))
        this.session.error =
          "Couldn’t restore this chat’s tabs. Reopen the workspace.";
    } catch (error) {
      if (workbench && this.chat === previous && this.placement === placement)
        await workbench.cancel();
      throw error;
    } finally {
      this.changingWorkbench = false;
      this.publish();
    }
  }

  private applyList(next: Chat[], grida: boolean) {
    const previous = this.chat;
    const switched =
      grida !== this.grida ||
      previous.id !== next[0].id ||
      previous.agent !== next[0].agent ||
      previous.peer !== next[0].peer;
    const archived = previous.archived;
    this.grida = grida;
    // Keep the identity that each live peer captured at dispatch. A rename
    // or read flag cannot replace the object its stream is writing into.
    this.chats = next.map((row) => {
      const session = this.sessions.get(row.id);
      if (!session) return row;
      if (session.chat.agent !== row.agent || session.chat.peer !== row.peer) {
        this.sessions.delete(row.id);
        session.close();
        return row;
      }
      return Object.assign(session.chat, row);
    });
    const retained = new Set(next.map((c) => c.id));
    for (const [id, session] of this.sessions)
      if (!retained.has(id)) {
        this.sessions.delete(id);
        session.close();
      }
    if (switched) {
      this.placement++;
      this.sessions.get(previous.id)?.leave();
      if (this.presented && !grida) this.session.present();
    } else if (archived !== this.chat.archived) this.session.archiveChanged();
  }
  private newDraft(agent: AcpAgent): Chat {
    const empty = this.chats.find(
      (row) => reusable(row) && !this.sessions.get(row.id)?.running
    );
    return empty ? assignDraft(empty, agent) : blank(agent);
  }
  private activate(chat: Chat, chats = this.chats, current?: () => boolean) {
    return this.commitList(
      [chat, ...chats.filter((c) => c.id !== chat.id)],
      current
    );
  }
  async dispatch(action: AcpAction) {
    if (this.opening) throw new Error("Opening chat");
    if (
      this.grida ||
      this.closed ||
      !this.attached ||
      !action ||
      typeof action !== "object"
    )
      throw new Error("Invalid chat");
    if (this.changingWorkbench && action.type !== "stop")
      throw new Error("Switching chat tabs");
    const chat = this.chat;
    switch (action.type) {
      case "acknowledge": {
        // Opening the window does not establish that the reply was visible.
        // A delayed receipt cannot clear a newer reply or a manual mark.
        if (
          !chat.unread ||
          action.chatId !== chat.id ||
          action.replyId !== (chat.readReplyId ?? null) ||
          action.revision !== (chat.readRevision ?? 0)
        )
          return;
        const read = {
          ...chat,
          unread: false,
          readRevision: action.revision + 1,
        };
        await this.commitList([read, ...this.chats.slice(1)]);
        return;
      }
      case "select":
        if (!this.session.canSwitch || this.session.running)
          throw new Error("Agent busy");
        if (!agentName(action.agent)) throw new Error("Unknown agent");
        await this.activate(assignDraft(chat, action.agent));
        return;
      case "new": {
        if (!this.session.canSwitch) throw new Error("Agent busy");
        if (!agentName(action.agent)) throw new Error("Unknown agent");
        await this.activate(this.newDraft(action.agent));
        return;
      }
      case "open":
      case "rename":
      case "archive":
      case "restore":
      case "unread":
      case "delete": {
        if (!this.session.canSwitch) throw new Error("Agent busy");
        const row = this.chats.find((c) => c.id === action.id);
        if (!row) throw new Error("Unknown chat");
        if (action.type === "open") {
          if (row !== chat) await this.activate(row);
          return;
        }
        if (
          this.sessions.get(row.id)?.running &&
          (action.type === "delete" || action.type === "archive")
        )
          throw new Error("Agent busy");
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
        } else if (action.type === "unread") markUnread(updated);
        else updated.archived = action.type === "archive";
        await this.commitList(this.chats.map((c) => (c === row ? updated : c)));
        return;
      }
      default:
        return this.session.dispatch(action);
    }
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      this.selection?.reset();
      clearTimeout(this.timer);
      for (const session of this.sessions.values()) session.close();
      this.save();
    }
    return this.retired;
  }
}

type SessionControl = {
  visible(chat: Chat): boolean;
  placement(): number;
  switching(): boolean;
  chats(): Chat[];
  frames(): AcpEditorInput.PendingFrames;
  rows(): AcpView["chats"];
  channel(): string;
  agents(): AcpView["agents"];
  installations: Map<AcpAgent, AcpInstall>;
  scan(): AcpView["agents"];
  retired(): Promise<boolean>;
  retire(closing: Promise<boolean>): void;
  save(): boolean;
  publish(immediate?: boolean): void;
  draftChanged(): void;
  fork(
    chat: Chat,
    next: Chat,
    current: () => boolean,
    command?: boolean
  ): Promise<void>;
};

/** The peer, prompt, permissions, queue and all callbacks have one immutable
 * chat owner. Selecting another row changes presentation only. */
class ChatSession {
  private connection?: ReturnType<typeof AcpProcess.launch>;
  private desktop?: AcpDesktopTools;
  private lifetime?: AbortController;
  private readonly reviews = new Map<string, (allow: boolean) => void>();
  private generation = 0;
  private status: AcpView["status"] = "idle";
  private settings: AcpSettings.Snapshot = {};
  private beforePlan?: AcpView["beforePlan"];
  private preparing = false;
  private presented = false;
  private preview?: AcpSettings.Snapshot;
  private probe?: { owner?: ReturnType<typeof AcpProcess.launch> };
  private suggestions: string[] = [];
  private commands?: AcpView["commands"];
  private usage?: AcpView["usage"];
  private quota?: AcpView["quota"];
  private quotaExpiry?: NodeJS.Timeout;
  private quotaCheckedAt?: number;
  // Only local message IDs cross the bridge. Cursor authority is live and session-scoped.
  private readonly cursors = new Map<string, string>();
  private readonly rewinds = new Map<string, string>();
  private sessionId?: string;
  error?: string;
  private permissions: AcpView["permissions"] = [];
  private questions: NonNullable<AcpView["questions"]> = [];
  private closed = false;
  private configuring = false;
  private steering?: Promise<void>;
  private restoredDraftId?: string;
  private queueNotice?: string;
  private completedTurn?: string;
  private followUpSettings?: string;
  // Confirmation belongs to this live connection, never the saved catalog.
  private readonly reviewedModes = new Set<string>();

  private forking = false;
  private checkedImageReferences = false;
  constructor(
    readonly chat: Chat,
    private readonly host: Host,
    private readonly control: SessionControl
  ) {
    if (chat.outstanding) this.status = "uncertain";
    if (chat.pendingEdit) this.error = editUnconfirmed;
  }
  get running() {
    return (
      !this.closed &&
      !this.forking &&
      (this.status === "connecting" ||
        this.status === "running" ||
        this.status === "stopping")
    );
  }
  get inputNeeded() {
    return this.permissions.length > 0 || this.questions.length > 0;
  }
  get canSwitch() {
    return !this.preparing && !this.configuring && !this.forking;
  }
  private get visible() {
    return this.control.visible(this.chat);
  }
  private get selection() {
    return this.visible ? this.host.selection : undefined;
  }
  private get workbench() {
    return this.host.film ? undefined : this.selection?.workbench;
  }
  private publish(immediate = true) {
    if (!this.closed && (immediate || this.visible))
      this.control.publish(immediate);
  }
  private save() {
    return this.control.save();
  }
  // The turn begins only after the local handoff is saved. Its identity must
  // outlive Stop and disconnect, even if the reply is removed on auth refusal.
  private accepted?: { turnId: string; replyId: string };

  private wait(waitId: string, pending: () => boolean, question?: string) {
    const turn = this.accepted;
    if (!turn || this.status !== "running") return;
    const { id: sessionId, agent } = this.chat;
    const identity = { agent, sessionId, turnId: turn.turnId, waitId };
    ChatLifecycle.publish(
      this.host.onLifecycle,
      question === undefined
        ? { ...identity, kind: "approval_required" }
        : {
            ...identity,
            kind: "question_asked",
            session: { id: sessionId },
            side: false,
            title: chatTitle(this.chat) || null,
            question,
          },
      () => this.accepted === turn && this.status === "running" && pending()
    );
  }

  private settle(status: ChatLifecycle.Status) {
    const turn = this.accepted;
    if (!turn) return;
    this.accepted = undefined;
    const { id: sessionId, agent } = this.chat;
    const reply = this.chat.messages.at(-1);
    const title = chatTitle(this.chat) || null;
    ChatLifecycle.publish(
      this.host.onLifecycle,
      {
        kind: "settled",
        agent,
        sessionId,
        session: { id: sessionId },
        turnId: turn.turnId,
        status,
        ...(status === "succeeded" &&
          reply?.id === turn.replyId && {
            readPreview: async () => {
              const tail = TranscriptActivity.project(reply).at(-1);
              return {
                title,
                text:
                  tail?.kind === "message" && tail.message.role === "assistant"
                    ? tail.message.text.trim() || null
                    : null,
              };
            },
          }),
      },
      () => !this.closed && this.chat.messages.some((m) => m.id === turn.turnId)
    );
  }
  present(home?: Exclude<HomeChat, "grida">) {
    this.presented = true;
    if (!this.checkedImageReferences) {
      this.checkedImageReferences = true;
      void this.recoverImageReferences();
    }
    if (home && (home.text.trim() || home.choices.length)) {
      const homeSettings: AcpSettings.Selection = {};
      for (const { type, selected } of home.choices)
        homeSettings[type] = selected;
      this.status = "connecting";
      void this.start(
        this.chat,
        this.generation,
        home.text.trim() ? home.text : undefined,
        { homeSettings }
      );
    } else this.preparePresentedChat();
  }
  // Older Codex replies retained the pixels but discarded external names.
  // Only repair results still present in the same conversation after the read.
  private async recoverImageReferences() {
    const { agent, peer, messages } = this.chat;
    if (agent !== "codex" || !peer) return;
    const missing = new Set<string>();
    for (const message of messages)
      for (const { item } of message.timeline ?? [])
        if (
          item.kind === "image" &&
          item.source === "generated" &&
          item.digest &&
          !item.path &&
          !item.pathDigest
        )
          missing.add(item.digest);
    if (!missing.size) return;
    const names = await AcpTranscriptImages.recoverCodexReferences(
      peer,
      missing
    );
    if (!names.size || this.closed || this.chat.peer !== peer) return;
    let changed = false;
    for (const message of this.chat.messages)
      for (const { item } of message.timeline ?? []) {
        if (
          item.kind !== "image" ||
          item.source !== "generated" ||
          !item.digest ||
          item.path ||
          item.pathDigest
        )
          continue;
        const pathDigest = names.get(item.digest);
        if (pathDigest) {
          item.pathDigest = pathDigest;
          changed = true;
        }
      }
    if (changed) {
      this.save();
      this.publish(false);
    }
  }
  private preparePresentedChat() {
    if (!this.presented) return;
    if (
      this.chat.peer &&
      this.chat.messages.length > 0 &&
      this.chat.reviseBefore === undefined &&
      !this.chat.archived &&
      !this.chat.outstanding &&
      this.status === "idle" &&
      this.control.installations.has(this.chat.agent)
    ) {
      // A fork or chat saved before v2 has no verified edit locations yet.
      // Discover them when presented, even when we already have its models.
      this.prepare();
    } else if (!this.preview) void this.previewModels();
  }
  private prepare() {
    if (this.connection || this.preparing) return;
    this.preparing = true;
    this.error = undefined;
    this.publish();
    void this.start(this.chat, this.generation);
  }
  detachView() {
    this.presented = false;
    this.stopPreview();
    this.desktop?.detachView();
  }
  leave() {
    this.detachView();
    if (!this.running) {
      this.generation++;
      this.disconnect();
      this.status = this.chat.outstanding ? "uncertain" : "idle";
      this.preparing = false;
      this.forking = false;
      this.completedTurn = undefined;
      this.followUpSettings = undefined;
    }
  }
  archiveChanged() {
    if (this.chat.archived) {
      this.stopPreview();
      this.preview = undefined;
      this.setQuota();
    } else if (this.connection) void this.connection.client.refreshQuota();
    else this.preparePresentedChat();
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
      this.wait(id, () => this.reviews.has(id));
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
    const previous = this.control.installations.get(agent)?.identity;
    const before = this.control.agents();
    const agents = this.control.scan();
    const changed =
      previous !== this.control.installations.get(agent)?.identity;
    const availabilityChanged = agents.some(
      (entry, i) => entry.available !== before[i].available
    );

    // The installation is for the next launch. A running peer still owns
    // its session, even if its executable has been upgraded or removed.
    if (changed && !this.connection) {
      this.stopPreview();
      this.preview = undefined;
      this.setQuota();
      if (
        this.error === agentUnavailable &&
        this.control.installations.has(agent)
      )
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
    if (changed && !this.connection) this.preparePresentedChat();
    else if (retry || (due && !this.connection)) void this.previewModels();
    if (availabilityChanged || changed || this.probe !== pending)
      this.publish();
  }

  private stopPreview() {
    const owner = this.probe?.owner;
    this.probe = undefined;
    if (owner) this.control.retire(owner.close().catch(() => false));
  }

  private async previewModels() {
    const { agent, peer, archived } = this.chat;
    const install = this.control.installations.get(agent);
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
      if (!(await this.control.retired()) || this.probe !== probe) return;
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
    const { plan, mode } = this.preview ?? this.settings;
    if (plan?.selected === "plan" || mode?.selected === "plan") return "plan";
    if (mode?.selected === "read-only") return "read-only";
  }

  private get turnId() {
    return this.status === "running" && this.chat.outstanding
      ? this.accepted?.turnId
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

  get availableAgents() {
    const { agent } = this.chat;
    return this.connection && !this.control.installations.has(agent)
      ? this.control
          .agents()
          .map((entry) =>
            entry.agent === agent ? { ...entry, available: true } : entry
          )
      : this.control.agents();
  }
  private draftSettings() {
    return AcpTurnSettings.draft(
      this.chat.nextSettings,
      this.preview ?? this.settings,
      this.chat.agent,
      this.reviewedModes
    );
  }

  private composerSettings() {
    const queue = this.chat.queue;
    const editing = queue?.editing;
    const selection = editing
      ? queue.items.find((item) => item.id === editing.id)?.settings
      : this.draftSettings();
    return {
      ...AcpTurnSettings.project(this.preview ?? this.settings, selection),
      beforePlan: selection ? selection.beforePlan : this.beforePlan,
    };
  }

  view(): AcpView {
    const { id: chatId, agent, draft, messages, queue } = this.chat;
    // Pending corrections still belong to the queue until acknowledged.
    const pending = queue?.steeringId;
    const reply = messages.at(-1);
    const composer = this.composerSettings();
    const plan =
      composer.plan?.selected === "plan" || composer.mode?.selected === "plan";
    return {
      ...(this.host.film && {
        film: {
          projectId: this.host.film.projectId,
          channel: this.control.channel(),
        },
      }),
      workspace: this.host.displayName ?? basename(this.host.root),
      turnId: this.turnId,
      canSteer: this.canSteer,
      followUp: this.host.followUp(),
      queueOnly: plan && this.toolRestriction !== "plan",
      queue: queue && {
        ...queue,
        items: queue.items.map(({ id, text, settings, capture }) => ({
          id,
          text,
          ...(capture && {
            commentLabel: AcpEditorInput.label(capture.messageContext),
          }),
          ...(AcpTurnSettings.plan(settings) && { plan: true }),
        })),
      },
      queueNotice: this.queueNotice,
      chatId,
      readState: {
        unread: !!this.chat.unread,
        revision: this.chat.readRevision ?? 0,
        replyId: this.chat.readReplyId ?? null,
      },
      agent,
      draft,
      outgoing:
        this.chat.pendingEdit && this.status === "uncertain"
          ? [
              ...(this.chat.outgoing ?? []),
              { ...this.chat.pendingEdit, status: "failed" },
            ]
          : this.chat.outgoing,
      restoredDraftId: this.restoredDraftId,
      messages:
        pending && reply
          ? messages.with(-1, {
              ...reply,
              timeline: reply.timeline?.filter(
                ({ item }) => item.id !== pending
              ),
            })
          : messages,
      chats: this.control.rows(),
      agents: this.availableAgents,
      status: this.status,
      error: this.error,
      integrationNotice:
        this.sessionId && this.connection
          ? this.desktop?.integrationNotice(this.connection.client.hasMcpTools)
          : undefined,
      permissions: this.permissions,
      ...(this.questions.length && { questions: this.questions }),
      selectionLabel:
        plan || this.connection?.client.hasMcpTools === false
          ? undefined
          : this.selection?.label,
      loadingModels: !!this.probe && !this.preview,
      quota: this.quota,
      ...composer,
      preparing: this.preparing,
      commands: this.commands,
      ...(this.suggestions.length && { suggestions: this.suggestions }),
      usage: this.usage,
      canFork:
        !!this.chat.peer &&
        !this.chat.outstanding &&
        this.chat.canFork !== false &&
        (!!this.connection || this.control.installations.has(agent)),
      forkBefore: this.chat.forkBefore,
      reviseBefore:
        this.chat.peer &&
        !this.chat.outstanding &&
        (this.connection || this.control.installations.has(agent))
          ? this.chat.reviseBefore
          : undefined,
      parentChatId: this.chat.parentChatId,
    };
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
    this.settings = {};
    this.reviewedModes.clear();
    this.beforePlan = undefined;
    this.usage = undefined;
    this.setQuota();
    this.commands = undefined;
    this.suggestions = [];
    this.cursors.clear();
    this.rewinds.clear();
    this.sessionId = undefined;
    if (previous)
      this.control.retire(
        previous
          .close()
          .catch(() => false)
          .finally(() => desktop?.close())
      );
    else desktop?.close();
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
            AcpTranscriptImages.retain(
              this.host.file,
              this.control.chats(),
              event
            )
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
      case "title":
        if (this.chat.agentTitle === (event.title ?? undefined)) return;
        this.chat.agentTitle = event.title ?? undefined;
        this.control.draftChanged();
        return;
      case "usageCleared":
        this.usage = undefined;
        break;
      case "usage":
        this.usage = { used: event.used, size: event.size };
        break;
      case "forkPoints":
      case "rewindPoints": {
        // Replayed corrections have IDs but are nested in a reply. Only
        // complete turns can be cut or copied by the workspace.
        const turns = new Set(
          this.chat.messages.filter((m) => m.role === "user").map((m) => m.id)
        );
        const fork = event.type === "forkPoints";
        const points = fork ? this.cursors : this.rewinds;
        points.clear();
        for (const { before, cursorId } of event.points)
          if (turns.has(before)) points.set(before, cursorId);
        if (this.sessionId)
          this.chat[fork ? "forkBefore" : "reviseBefore"] = [...points.keys()];
        break;
      }
      case "planStarted":
        this.desktop?.restrict("plan");
        return;
      case "models": {
        this.preview = undefined;
        const { models, mode } = this.settings;
        if (models && models.selected !== event.models.selected)
          this.usage = undefined;
        // Claude Plan temporarily replaces the access mode. Retain only
        // confirmed, non-elevated alternatives across updates and pop-out.
        if (this.chat.agent !== "claude" || event.mode?.selected !== "plan") {
          this.beforePlan = undefined;
        } else {
          const prior =
            mode?.selected === "plan" ? this.beforePlan : mode?.selected;
          this.beforePlan =
            (prior === "auto" || prior === "acceptEdits") &&
            event.mode.options.some(({ id }) => id === prior)
              ? prior
              : undefined;
        }
        const { type: _type, ...settings } = event;
        this.settings = settings;
        if (this.toolRestriction) this.desktop?.restrict(this.toolRestriction);
        break;
      }
      case "question":
        if (
          !this.turnId ||
          this.questions.some((q) => q.id === event.question.id)
        )
          return;
        this.questions = [...this.questions, event.question];
        this.wait(
          event.question.id,
          () => this.questions.includes(event.question),
          event.question.questions[0]?.question ?? ""
        );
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
        if (
          !this.turnId ||
          this.permissions.some((p) => p.id === event.permission.id)
        )
          return;
        this.permissions.push(event.permission);
        this.wait(event.permission.id, () =>
          this.permissions.includes(event.permission)
        );
        break;
      case "permissionClosed":
        this.permissions = this.permissions.filter((p) => p.id !== event.id);
        break;
      case "disconnected":
        // The disconnect can reach us before the rewind promise settles.
        // Hold the existing view even if a late refusal follows.
        if (this.chat.pendingEdit) this.holdEdit();
        else this.error = event.message;
        this.disconnect();
        break;
      case "tool":
      case "text": {
        if (!this.chat.outstanding || last?.role !== "assistant") return;
        if (event.type === "text") {
          if (!applyReplyText(last, event))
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
      default:
        event satisfies never;
        console.warn("[chat] Unsupported local agent event");
        return;
    }
    this.publish();
  }

  // A live handoff reuses the existing agent session. If the adapter changes
  // execution settings under pending work, require an explicit resume.
  private settingsKey() {
    return JSON.stringify([
      this.sessionId,
      ...AcpSettings.keys.map(
        (key) => this.settings[AcpSettings.field(key)]?.selected
      ),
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
      chat.archived
    )
      return;
    if (this.followUpSettings && this.settingsKey() !== this.followUpSettings) {
      this.holdQueue();
      this.queueNotice =
        "Agent settings changed. Resume to check the queued settings.";
      this.save();
      this.publish();
      return;
    }
    this.status = "connecting";
    this.error = undefined;
    this.publish();
    void this.start(chat, this.generation, row.text, { queuedId: row.id });
  }

  private queuedFrame(capture: AcpFollowUps.Capture) {
    if (capture.projectId !== this.host.film?.projectId)
      throw new ClientError(
        "Reopen the original Videos project to send this comment."
      );
    if (!capture.frameDigest) return;
    if (!this.connection?.client.supportsImages)
      throw new ClientError(
        "This agent cannot receive the captured video frame."
      );
    return this.control.frames().read(capture.frameDigest);
  }

  private followUp(
    action:
      | Extract<AcpAction, { type: "queue" | "enqueue" }>
      | AcpEditorInput.Input
  ) {
    const chat = this.chat;
    const previous = chat.queue;
    const checkout =
      action.type === "queue" &&
      AcpFollowUps.matchesEdit(previous, action.revision, action.change);
    if (
      action.chatId !== chat.id ||
      chat.archived ||
      (!checkout &&
        action.type !== "comment" &&
        ((this.steering && action.type === "queue") ||
          this.preparing ||
          this.configuring ||
          this.status === "connecting" ||
          this.status === "stopping"))
    )
      throw new Error("Inactive queue");
    const draft = chat.draft;
    let next = previous;
    let notice: string | undefined;
    let resume = false;
    if (action.type !== "queue") {
      if (
        action.type === "enqueue" &&
        (!action.turnId ||
          (action.turnId !== this.turnId &&
            !(
              this.status === "idle" && action.turnId === this.completedTurn
            )) ||
          !["queue", "steer"].includes(action.delivery) ||
          action.text !== draft ||
          this.view().selectionLabel)
      )
        throw new Error("Unconfirmed follow-up");
      const settings =
        this.draftSettings() ??
        AcpTurnSettings.capture(this.settings, this.beforePlan);
      next = AcpFollowUps.append(
        previous,
        action.text,
        settings,
        action.type === "comment"
          ? { id: action.id, capture: action.capture }
          : undefined
      );
      const delivery =
        action.type === "comment" ? this.host.followUp() : action.delivery;
      if (delivery === "steer" && (action.turnId || this.turnId)) {
        if (
          this.canSteer &&
          action.turnId === this.turnId &&
          !this.view().queueOnly
        )
          next.steeringId = next.items.at(-1)!.id;
        else
          notice =
            "The current turn couldn’t take a correction. Your message was queued.";
      }
      if (action.type === "enqueue") chat.draft = "";
    } else {
      const { change } = action;
      const editing =
        change.type === "apply" ||
        change.type === "cancel" ||
        change.type === "write";
      if (
        !previous ||
        (editing ? !checkout : previous.revision !== action.revision)
      )
        throw new Error("Queue changed");
      if (
        change.type === "steer" &&
        (!this.canSteer ||
          change.turnId !== this.turnId ||
          AcpTurnSettings.plan(
            previous.items.find((item) => item.id === change.id)?.settings
          ))
      )
        throw new Error("Cannot steer this turn");
      resume = change.type === "resume";
      if (resume && this.status !== "idle")
        throw new Error("Cannot resume this chat");
      next = AcpFollowUps.change(previous, change);
    }
    // Only the transition into steering starts delivery. A new comment
    // may arrive while the previous correction is awaiting insertion.
    const row =
      next?.steeringId && !previous?.steeringId
        ? next.items.find((item) => item.id === next.steeringId)
        : undefined;
    const frame = row?.capture
      ? action.type === "comment"
        ? action.frame
        : this.queuedFrame(row.capture)
      : undefined;
    if (action.type === "comment" && action.frame && action.capture.frameDigest)
      this.control.frames().stage(action.frame, action.capture.frameDigest);
    chat.queue = next;
    if (action.type === "queue" && action.change.type === "write") {
      this.control.draftChanged();
      return;
    }
    // Admission precedes all external work. If persistence fails, neither the
    // original draft nor the original position of a queued row may be lost.
    if (row) markSteer(chat, "pending");
    if (!this.save()) {
      if (row) markSteer(chat, "remove");
      chat.queue = previous;
      if (action.type === "comment")
        this.control.frames().reconcile(this.control.chats());
      chat.draft = draft;
      this.publish();
      throw new ClientError(saveFailure);
    }
    if (!previous || resume)
      this.followUpSettings = this.sessionId ? this.settingsKey() : undefined;
    this.queueNotice = notice;
    if (row && this.connection && this.turnId) {
      const text = AcpEditorInput.prompt({
        text: row.text,
        messageContext: row.capture?.messageContext,
      });
      const { client } = this.connection;
      const delivery = (
        frame
          ? client.steer(text, this.turnId, frame)
          : client.steer(text, this.turnId)
      ).then(
        (result) => result,
        () => "uncertain" as const
      );
      const receipt = delivery.then((outcome) => {
        if (this.closed || chat !== this.chat) return;
        finishSteer(chat, outcome);
        if (outcome === "promptRequired")
          this.queueNotice =
            "The turn finished before the correction arrived. Your message was queued.";
        if (outcome === "cancelled")
          this.queueNotice =
            "The correction wasn’t sent. Resume the queue to send it.";
        if (outcome === "uncertain")
          this.queueNotice =
            "Couldn’t confirm delivery. Check the reply before resending.";
        if (!this.save()) this.holdQueue();
        this.steering = undefined;
        this.publish();
        this.drainQueue();
      });
      // Both the composer and Videos release their inputs on durable admission.
      // Insertion may take a full turn. More work can queue in the meantime.
      this.steering = receipt;
      this.publish();
      return;
    }
    this.publish();
    this.drainQueue();
  }

  async dispatch(action: AcpAction) {
    const chat = this.chat;
    const placement = this.control.placement();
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
        this.control.switching() ||
        !this.visible ||
        placement !== this.control.placement() ||
        !this.workbench ||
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
      if (AcpEditorInput.admitted(chat, comment)) return;
      if (
        this.configuring ||
        this.preparing ||
        this.forking ||
        chat.pendingEdit ||
        this.status === "uncertain" ||
        this.status === "stopping"
      )
        throw new ClientError(
          "The chat is unavailable. Retry this comment shortly."
        );
      if (
        comment.frame &&
        this.sessionId &&
        !this.connection?.client.supportsImages
      )
        throw new ClientError(
          "This agent cannot receive the captured video frame."
        );
      // Commit even the first capture through the same queue. Videos can
      // release the note before connection, model setup or a slow first turn.
      return this.followUp(comment);
    }
    if (action.type === "outgoing") {
      const { outgoing, draft } = chat;
      const row = outgoing?.find((item) => item.id === action.id);
      if (
        action.chatId !== chat.id ||
        this.status !== "idle" ||
        this.configuring ||
        this.preparing ||
        chat.archived ||
        row?.status !== "failed" ||
        (action.change !== "dismiss" && (action.change !== "edit" || draft))
      )
        throw new Error("Cannot change this message");
      if (action.change === "edit") chat.draft = row.text;
      AcpOutgoing.remove(chat, row.id);
      if (!this.save()) {
        chat.draft = draft;
        chat.outgoing = outgoing;
        this.publish();
        throw new ClientError(saveFailure);
      }
      this.publish();
      return;
    }
    if (action.type === "draft" || action.type === "send") {
      if (
        action.chatId !== chat.id ||
        typeof action.text !== "string" ||
        Buffer.byteLength(action.text) > 65536
      )
        throw new Error("Invalid draft");
      if (action.type === "draft") {
        if (
          this.status === "connecting" &&
          !AcpOutgoing.canWriteWhileConnecting(chat)
        )
          throw new Error("Already sending");
        const next = AcpOutgoing.write(
          {
            draft: chat.draft,
            outgoing: chat.outgoing,
            restoredDraftId: this.restoredDraftId,
          },
          action
        );
        if (chat.draft === next.draft && chat.outgoing === next.outgoing)
          return;
        chat.draft = next.draft;
        chat.outgoing = next.outgoing;
        this.restoredDraftId = undefined;
        if (chat.draft.trim()) chat.updatedAtMs = Date.now();
        this.control.draftChanged();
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
      void this.start(chat, this.generation, action.text);
      return;
    }
    if (action.type === "clearSelection") {
      if (action.chatId !== chat.id) throw new Error("Inactive chat");
      this.selection?.clear();
      return;
    }
    if (action.type === "stop") {
      if (action.chatId !== chat.id) throw new Error("Inactive chat");
      if (chat.pendingEdit)
        throw new ClientError("Wait for the edit to finish.");
      if (chat.queue && this.status !== "idle") {
        this.holdQueue();
        this.save();
      }
      if (this.status === "connecting" || this.preparing) {
        this.generation++;
        this.forking = false;
        this.preparing = false;
        this.disconnect();
        if (AcpOutgoing.sending(chat)) {
          this.restoredDraftId = AcpOutgoing.recover(chat);
          this.save();
        }
        this.status = "idle";
        if (chat.queue || chat.nextSettings) void this.previewModels();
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
      const question = this.questions.find((q) => q.id === action.id);
      if (
        !owner ||
        !question ||
        this.status !== "running" ||
        action.chatId !== chat.id
      )
        throw new Error("Question expired");
      await this.host.check();
      if (
        this.closed ||
        !this.visible ||
        placement !== this.control.placement() ||
        this.connection !== owner ||
        this.status !== "running" ||
        !this.questions.includes(question)
      )
        throw new Error("Question expired");
      owner.client.answerQuestion(action.id, action.answers);
      return;
    }
    if (action.type === "answer") {
      const permission = this.permissions.find((p) => p.id === action.id);
      if (
        action.chatId !== chat.id ||
        !permission ||
        !this.connection ||
        this.status !== "running"
      )
        throw new Error("Approval expired");
      const owner = this.connection;
      await this.host.check();
      if (
        this.closed ||
        !this.visible ||
        placement !== this.control.placement() ||
        this.connection !== owner ||
        this.status !== "running" ||
        !this.permissions.includes(permission)
      )
        throw new Error("Approval expired");
      const choice = permission.options.find((o) => o.id === action.option);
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
    if (AcpSettings.isAction(action)) return this.configure(action);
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
    if (action.type === "revise") {
      const { chatId, messageId, text } = action;
      const index = chat.messages.findIndex((m) => m.id === messageId);
      const target = chat.messages[index];
      if (
        chat.id !== chatId ||
        this.status !== "idle" ||
        !chat.peer ||
        chat.outstanding ||
        chat.archived ||
        chat.queue ||
        !canReviseAcpMessage(target) ||
        index % 2 ||
        chat.messages[index + 1]?.role !== "assistant" ||
        !chat.reviseBefore?.includes(messageId) ||
        typeof text !== "string" ||
        !text.trim() ||
        /^\/fork(?:\s|$)/i.test(text.trimStart()) ||
        Buffer.byteLength(text) > 65536
      )
        throw new Error("Cannot edit this message");
      const receipt = Promise.withResolvers<void>();
      this.status = "connecting";
      this.error = undefined;
      this.publish();
      void this.start(chat, this.generation, text, {
        edit: { target, receipt },
      });
      return receipt.promise;
    }
    if (action.type === "prepare") {
      if (action.chatId !== chat.id || this.status !== "idle" || chat.archived)
        throw new Error("Inactive chat");
      this.prepare();
      return;
    }
    if (action.type === "refresh") {
      if (this.status === "idle")
        this.refreshAgents(action.installationsOnly === true);
      return;
    }
    throw new Error("Unsupported action");
  }

  private async configure(action: AcpSettings.Action) {
    const chat = this.chat;
    if (
      this.configuring ||
      this.preparing ||
      this.steering ||
      (this.status !== "idle" && this.status !== "running") ||
      chat.queue?.editing ||
      (this.status === "running" && !this.turnId)
    )
      throw new Error("Agent busy");
    if (
      action.chatId !== chat.id ||
      (!this.connection && !this.preview) ||
      chat.archived
    )
      throw new Error("Connect first");
    const field = AcpSettings.field(action.type);
    const options = (this.preview ?? this.settings)[field];
    const selected = options?.options.find((option) => option.id === action.id);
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
    // Do not reconfigure the session under accepted work. Project the
    // next choices onto the composer and capture them at submission.
    if (this.status === "running" || chat.queue || chat.nextSettings) {
      const previous = chat.nextSettings;
      const base =
        this.draftSettings() ??
        AcpTurnSettings.capture(this.preview ?? this.settings, this.beforePlan);
      chat.nextSettings = AcpTurnSettings.change(base, action.type, selected);
      if (!this.save()) {
        chat.nextSettings = previous;
        this.publish();
        throw new ClientError(saveFailure);
      }
      if (action.type === "mode" && action.confirmed)
        this.reviewedModes.add(AcpTurnSettings.modeKey(selected));
      if (this.status === "idle") this.error = undefined;
      this.publish();
      return;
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
      if (
        action.type === "mode" &&
        action.confirmed &&
        current() &&
        this.connection === owner
      )
        this.reviewedModes.add(AcpTurnSettings.modeKey(selected));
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
  }

  private async applyChoice({ type, selected }: Choice) {
    const owner = this.connection;
    if (!owner || !this.sessionId)
      throw new ClientError("The session changed.");
    const live = this.settings[AcpSettings.field(type)]?.options.find(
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
    await owner.client.setChoice(type, selected.id);
  }

  private async connect(chat: Chat, current: () => boolean) {
    this.stopPreview();
    if (!this.connection) this.setQuota();
    const revision = this.generation;
    if (!this.connection && !(await this.control.retired()))
      throw new ClientError(
        "The previous agent may still be running. Check it before restarting."
      );
    await this.host.check();
    if (!current()) return;
    if (!this.connection) {
      // Launch rechecks the exact
      // CLI and adapter discovered for this workspace before spawning.
      const install = this.control.installations.get(chat.agent);
      if (!install) throw new ClientError(agentUnavailable);
      const extensions = await this.host.extensions();
      let owner: ReturnType<typeof AcpProcess.launch>;
      try {
        await this.host.check();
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
      const history = chat.messages.flatMap((message) =>
        message.notInserted
          ? []
          : message.role === "user"
            ? [AcpEditorInput.replay(message)]
            : (message.timeline ?? []).flatMap(({ item }) =>
                item.kind === "steering" && !item.uncertain
                  ? [AcpEditorInput.replay(item)]
                  : []
              )
      );
      const session = await owner.client.start(
        this.host.root,
        chat.peer,
        history,
        ...(this.desktop.tools.length ? [this.desktop] : [])
      );
      await this.host.check();
      if (!current() || this.connection !== owner) return;
      this.sessionId = session;
      // A failed replay must not turn an undiscovered chat into one known
      // to have no edit points, or replace its last confirmed hints.
      chat.forkBefore = [...this.cursors.keys()];
      chat.reviseBefore = [...this.rewinds.keys()];
      if (owner.client.supportsQuota) this.quotaCheckedAt = Date.now();
      this.preview = undefined;
      this.settings.models ??= { selected: "", options: [] };
      chat.canFork = owner.client.canFork;
      return;
    }
    await this.host.check();
  }

  // Fork is explicit and always includes a reply. A stale edit action must
  // never create a separate session.
  private async fork(chat: Chat, action: Extract<AcpAction, { type: "fork" }>) {
    const { chatId, messageId, command } = action;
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
    if (message?.role !== "assistant" || "text" in action)
      throw new Error("Invalid branch point");
    const end = index + 1;
    const before = chat.messages[end];
    if (end % 2 || (before && before.role !== "user"))
      throw new Error("Incomplete turn");
    const revision = this.generation;
    const placement = this.control.placement();
    const current = () => !this.closed && revision === this.generation;
    this.forking = true;
    this.status = "connecting";
    this.error = undefined;
    this.publish();
    try {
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
      const peer = await owner.client.fork(cursor);
      if (!current()) return;
      if (
        owner !== this.connection ||
        !peer ||
        this.control.chats().some((c) => c.peer === peer)
      )
        throw new ClientError(
          "Couldn’t verify the new chat. The original is unchanged."
        );
      await this.host.check();
      if (!current()) return;
      if (!this.visible || this.control.placement() !== placement)
        throw new ClientError("The selected chat changed.");
      const next: Chat = {
        ...blank(chat.agent),
        parentChatId: chat.id,
        peer,
        canFork: true,
        messages: chat.messages.slice(0, end),
        title: Array.from("Fork of " + (chatTitle(chat) || "chat"))
          .slice(0, 256)
          .join(""),
        updatedAtMs: Date.now(),
      };
      await this.control.fork(chat, next, current, command);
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
        this.forking = false;
        this.status = "idle";
        this.publish();
      }
    }
  }

  private holdEdit() {
    this.chat.outstanding = true;
    this.status = "uncertain";
    this.error = editUnconfirmed;
  }

  /** Only a fresh cursor on the original peer may remove history. Persist
   * the intent before that irreversible step, then the confirmed prefix and
   * unsent replacement before entering the ordinary turn handoff. */
  private async rewind(
    target: AcpMessage,
    text: string,
    current: () => boolean
  ) {
    const { chat, connection } = this;
    const cursor = this.rewinds.get(target.id);
    const index = chat.messages.indexOf(target);
    if (!connection || this.sessionId !== chat.peer || !cursor || index < 0) {
      this.error =
        "This message can no longer be edited. The chat is unchanged.";
      return;
    }
    const edit = { id: randomUUID(), text };
    chat.pendingEdit = edit;
    if (!this.save()) {
      chat.pendingEdit = undefined;
      return;
    }
    try {
      await connection.client.rewind(cursor);
    } catch (error) {
      if (!current() || this.connection !== connection) return;
      if (
        error instanceof ClientError &&
        !(error instanceof RewindUnconfirmed)
      ) {
        chat.pendingEdit = undefined;
        this.error = error.message;
      } else {
        this.holdEdit();
        this.disconnect();
      }
      return;
    }
    if (!current() || this.connection !== connection) return;
    const removed = chat.messages.slice(index);
    chat.messages = chat.messages.slice(0, index);
    for (const { id } of removed) {
      this.rewinds.delete(id);
      this.cursors.delete(id);
    }
    chat.reviseBefore = [...this.rewinds.keys()];
    chat.forkBefore = [...this.cursors.keys()];
    chat.pendingEdit = undefined;
    chat.outgoing = [...(chat.outgoing ?? []), { ...edit, status: "failed" }];
    if (removed.some((message) => message.id === chat.readReplyId)) {
      chat.readReplyId = undefined;
      chat.readRevision = (chat.readRevision ?? 0) + 1;
      chat.unread = false;
    }
    this.suggestions = [];
    this.usage = undefined;
    if (!this.save()) return;
    AcpTranscriptImages.release(
      this.host.file,
      { messages: removed },
      this.control.chats()
    );
    await this.host.check();
    if (current() && this.connection === connection) return edit.id;
  }

  // Explicit configuration and slash commands can open a real session.
  // Only Send binds its ID to saved history. An empty agent session may
  // not be resumable until the provider has accepted its first turn.
  private async start(
    chat: Chat,
    revision: number,
    text?: string,
    {
      queuedId,
      homeSettings,
      edit,
    }: {
      queuedId?: string;
      homeSettings?: AcpSettings.Selection;
      edit?: { target: AcpMessage; receipt: PromiseWithResolvers<void> };
    } = {}
  ) {
    let advanceQueue = false;
    let confirmed: ChatLifecycle.Status = "failed";
    if (text !== undefined) this.completedTurn = undefined;
    const current = () => !this.closed && revision === this.generation;
    const lifetime = new AbortController();
    this.lifetime = lifetime;
    try {
      const placement = this.control.placement();
      const attached = () =>
        this.visible && placement === this.control.placement();
      const draftSettings =
        homeSettings ??
        (!queuedId && text !== undefined ? this.draftSettings() : undefined);
      const withSelection =
        !edit &&
        !homeSettings &&
        !queuedId &&
        text !== undefined &&
        this.view().selectionLabel;
      // Take ownership before the first await. Reconnecting views see the
      // same pending send, while the peer still sees only its prior history.
      let outgoingId =
        text !== undefined && !queuedId && !edit ? randomUUID() : undefined;
      if (outgoingId) {
        const staged = AcpOutgoing.stage(chat, outgoingId);
        chat.draft = staged.draft;
        chat.outgoing = staged.outgoing;
        this.restoredDraftId = undefined;
        this.control.draftChanged();
        this.publish();
      }
      if (
        this.workbench &&
        !(await this.workbench.ready(chat.id)) &&
        attached()
      )
        throw new ClientError(
          "This chat’s tabs are unavailable. Reopen the workspace."
        );
      if (!current()) return;
      const capture =
        withSelection && attached()
          ? await this.selection?.capture(lifetime.signal)
          : undefined;
      if (!current()) return;
      if (withSelection && !capture)
        throw new ClientError(
          "The selection changed. Check it before sending."
        );
      await this.connect(chat, current);
      if (!current() || !this.connection) return;
      const queued = queuedId
        ? chat.queue?.items.find((row) => row.id === queuedId)
        : undefined;
      if (queuedId && !queued)
        throw new ClientError("The queued message changed.");
      const comment = queued?.capture;
      const frame = comment && this.queuedFrame(comment);
      const settings = queued ? queued.settings : draftSettings;
      if (settings) {
        const owner = this.connection;
        // Home validated the exact permission option for this launch. Keep
        // that review only if all choices still hold on the same connection.
        const homeMode =
          homeSettings?.mode && AcpTurnSettings.modeKey(homeSettings.mode);
        try {
          await AcpTurnSettings.apply(
            settings,
            chat.agent,
            homeMode ? new Set([homeMode]) : this.reviewedModes,
            () =>
              current() && owner === this.connection
                ? this.settings
                : undefined,
            (type, selected) => this.applyChoice({ type, selected })
          );
        } catch (error) {
          if (!current()) return;
          if (homeSettings || this.connection !== owner) throw error;
          // A missing offer is a refusal before execution. Leave the row or
          // draft intact and the live catalog available for correction.
          this.error =
            error instanceof ClientError
              ? error.message
              : "Could not apply the message settings.";
          if (!queued) chat.nextSettings = undefined;
          return;
        }
        if (!current() || this.connection !== owner) return;
        if (homeMode) this.reviewedModes.add(homeMode);
      }
      if (text === undefined) return;
      if (
        capture &&
        (!attached() ||
          !this.connection.client.hasMcpTools ||
          lifetime.signal.aborted)
      )
        throw new ClientError(
          "The selection is unavailable. Check it before sending."
        );
      if (edit) {
        if (!attached())
          throw new ClientError(
            "The selected chat changed. The edit wasn’t sent."
          );
        outgoingId = await this.rewind(edit.target, text, current);
        if (!current() || !outgoingId || !this.connection) return;
      }
      if (this.connection.client.hasMcpTools)
        this.desktop?.begin(
          lifetime.signal,
          this.toolRestriction,
          capture,
          attached()
        );
      const previousSession = chat.peer;
      chat.peer = this.sessionId;
      // Record the handoff before sending. An unfinished dispatch can only
      // be inspected after restart. Never repeat it as part of recovery.
      this.suggestions = [];
      chat.outstanding = true;
      const { updatedAtMs } = chat;
      chat.updatedAtMs = Date.now();
      const waiting = chat.queue;
      if (queuedId && waiting) {
        chat.queue = AcpFollowUps.take(waiting, queuedId);
        this.followUpSettings = this.settingsKey();
      }
      const preferred = chat.nextSettings;
      if (
        !chat.queue &&
        settings &&
        preferred &&
        (!queued || AcpTurnSettings.same(preferred, settings))
      ) {
        chat.nextSettings = undefined;
        if (settings.mode?.id === "plan") this.beforePlan = settings.beforePlan;
      }
      const outgoing = chat.outgoing;
      if (outgoingId) AcpOutgoing.remove(chat, outgoingId);
      const userId = queuedId ?? outgoingId ?? randomUUID();
      const guidance = edit
        ? edit.target.guidance
        : chat.messages.length
          ? undefined
          : AcpEditorInput.guidance(this.host.film);
      const createdAtMs = chat.updatedAtMs;
      const { models } = this.settings;
      const model = models?.options.find(
        (m) =>
          m.id ===
          (models.selected === "default"
            ? (models.resolvedDefaultId ?? models.selected)
            : models.selected)
      )?.name;
      const replyId = randomUUID();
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
          ...(comment?.frameDigest && { frameDigest: comment.frameDigest }),
        },
        {
          id: replyId,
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
        chat.queue = waiting;
        chat.nextSettings = preferred;
        chat.outgoing = outgoing;
        chat.outstanding = false;
        return;
      }
      this.accepted = { turnId: userId, replyId };
      this.status = "running";
      this.publish();
      const prompt = AcpEditorInput.prompt(chat.messages.at(-2)!);
      const result = frame
        ? this.connection.client.prompt(prompt, userId, frame)
        : this.connection.client.prompt(prompt, userId);
      edit?.receipt.resolve();
      const outcome = await result;
      if (this.steering) await this.steering;
      if (!current()) return;
      // Stop holds the queue even when the agent has already finished.
      // The agent's receipt is authoritative for the transcript and lifecycle.
      advanceQueue =
        outcome === "completed" && this.status === "running" && !this.error;
      if (advanceQueue) this.completedTurn = userId;
      chat.outstanding = false;
      chat.updatedAtMs = Date.now();
      const last = chat.messages.at(-1)!;
      last.completedAtMs = chat.updatedAtMs;
      if (outcome === "cancelled") {
        confirmed = "cancelled";
        last.stopped = true;
        this.disconnect();
      } else if (outcome === "completed") {
        confirmed = "succeeded";
      } else {
        last.failure = outcome.failed;
      }
    } catch (error) {
      if (!current()) return;
      if (!(error instanceof AgentBusy)) this.disconnect();
      this.error =
        error instanceof ClientError
          ? error.message
          : "Could not connect to the agent.";
      // A v2 prompt error means no insertion. A transport failure or evidence
      // of activity still requires inspection before retrying.
      const reply = chat.messages.at(-1);
      if (
        text !== undefined &&
        chat.outstanding &&
        error instanceof PromptRejected &&
        reply?.role === "assistant" &&
        !reply.text &&
        !reply.tools.length
      ) {
        chat.outstanding = false;
        if (error.cancelled) {
          confirmed = "cancelled";
          this.error = undefined;
        }
        if (
          edit &&
          this.accepted &&
          (!chat.queue || chat.messages.length > 2)
        ) {
          // The cut is confirmed, but this text never reached the session.
          // Keeping it in replay history would invalidate every later cursor.
          chat.messages.splice(-2);
          chat.outgoing = [
            ...(chat.outgoing ?? []),
            { id: this.accepted.turnId, text, status: "failed" },
          ];
        } else if (
          chat.draft ||
          chat.messages.at(-2)?.messageContext ||
          chat.queue
        ) {
          // Keep local evidence for the original comment or queued input
          // without including it in future provider replay checks.
          chat.messages.at(-2)!.notInserted = true;
          reply.text = error.message;
        } else {
          this.restoredDraftId = chat.messages.at(-2)?.id;
          chat.messages.splice(-2);
          chat.draft = text;
        }
        if (
          !edit &&
          !chat.messages.some((m) => m.role === "user" && !m.notInserted)
        )
          chat.peer = undefined;
      }
    } finally {
      if (this.steering) await this.steering;
      edit?.receipt.resolve();
      if (current()) {
        if (AcpOutgoing.sending(chat))
          this.restoredDraftId = AcpOutgoing.recover(chat);
        this.endTurn();
        this.permissions = [];
        this.questions = [];
        this.preparing = false;
        const status = chat.outstanding ? "uncertain" : confirmed;
        this.status = chat.outstanding ? "uncertain" : "idle";
        if (
          this.accepted &&
          status !== "cancelled" &&
          this.accepted.replyId === chat.messages.at(-1)?.id
        ) {
          chat.readReplyId = this.accepted.replyId;
          markUnread(chat);
        }
        if (text !== undefined && !advanceQueue) this.holdQueue();
        if (!this.save()) this.holdQueue();
        this.settle(status);
        if (confirmed === "cancelled" && (chat.queue || chat.nextSettings))
          void this.previewModels();
        if (advanceQueue && AcpFollowUps.next(chat.queue)) this.drainQueue();
        else this.publish();
        // A settings change can hold the queue instead of launching another
        // prompt. Release an idle background peer in either case.
        if (!this.visible && !this.running) this.leave();
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.generation++;
    this.disconnect();
    this.settle("uncertain");
  }
}
