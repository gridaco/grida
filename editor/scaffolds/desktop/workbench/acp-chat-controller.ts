import type {
  AcpAction,
  AcpBridge,
  AcpView,
} from "@/lib/agent-chat/acp-contract";

/** Presentation only. Main owns each conversation, its draft and the ACP connection. */
export class AcpChatController {
  private readonly listeners = new Set<() => void>();
  private snapshot: AcpChatController.Snapshot = {};
  private lifetime?: object;
  private observation = 0;
  private request = 0;
  private checkingAgents = false;
  private queuedEffort?: { type: "effort"; id: string; chatId: string };
  private edit?: { chatId: string; text: string };

  readonly pickFiles: AcpBridge["pickFiles"];
  readonly searchPaths: AcpBridge["searchPaths"];
  readonly readImage: AcpBridge["readImage"];
  constructor(private readonly bridge: AcpBridge) {
    this.readImage = bridge.readImage;
    this.pickFiles = bridge.pickFiles;
    this.searchPaths = bridge.searchPaths;
  }

  get canCopyWorkingDirectory() {
    return !!this.bridge.copyWorkingDirectory;
  }

  async copyWorkingDirectory() {
    const chat = this.snapshot.view;
    if (!this.lifetime || !chat || !this.bridge.copyWorkingDirectory)
      throw new Error("Inactive chat");
    await this.bridge.copyWorkingDirectory(chat.chatId);
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly read = () => this.snapshot;

  readonly connect = () => {
    const lifetime = (this.lifetime = {});
    const unsubscribe = this.bridge.subscribe((view) => {
      if (this.lifetime === lifetime) this.receive(view);
    });
    void this.reload();
    return () => {
      this.lifetime = undefined;
      this.queuedEffort = undefined;
      unsubscribe();
    };
  };

  private update(change: Partial<AcpChatController.Snapshot>) {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }

  private receive(view: AcpView) {
    this.observation++;
    // A streamed update can have been produced just before the last keystroke.
    if (this.edit?.chatId !== view.chatId) this.edit = undefined;
    this.update({
      view: this.edit ? { ...view, draft: this.edit.text } : view,
    });
  }

  readonly reload = async () => {
    const lifetime = this.lifetime;
    const observation = ++this.observation;
    try {
      const view = await this.bridge.read();
      if (this.lifetime === lifetime && observation === this.observation) {
        this.receive(view);
        this.update({ error: undefined });
      }
    } catch {
      if (this.lifetime === lifetime && observation === this.observation)
        this.update({
          error: "Couldn’t read this chat. Check its status before continuing.",
        });
    }
  };

  readonly dispatch = async (action: AcpAction) => {
    const lifetime = this.lifetime;
    const { view, pending } = this.snapshot;
    if (!view || !lifetime) return;
    if (action.type === "openFile") {
      if (action.chatId === view.chatId)
        await this.bridge.dispatch(action).catch(() => {
          if (this.snapshot.view?.chatId === action.chatId)
            this.update({ error: "Couldn’t open the file in this workspace." });
        });
      return;
    }
    if (action.type === "refresh") {
      // Availability updates arrive via the subscription. No pending action,
      // error reset or draft lock while a background lookup is in flight.
      if (
        this.checkingAgents ||
        pending ||
        view.status !== "idle" ||
        view.preparing
      )
        return;
      this.checkingAgents = true;
      try {
        await this.bridge.dispatch(action);
      } catch {
        // A turn or window transfer can overtake a passive check.
      } finally {
        this.checkingAgents = false;
      }
      return;
    }
    if (action.type === "draft") {
      if (
        action.chatId !== view.chatId ||
        AcpChatController.locksDraft(this.snapshot)
      )
        return;
      const edit = (this.edit = { chatId: view.chatId, text: action.text });
      this.update({ view: { ...view, draft: action.text } });
      if (AcpChatController.tooLong(action.text)) return;
      try {
        await this.bridge.dispatch(action);
      } catch {
        if (this.lifetime === lifetime && this.edit === edit)
          this.update({
            error: "Couldn’t save the draft. Copy it before leaving this chat.",
          });
      }
      return;
    }
    if (
      action.type === "mode" ||
      action.type === "model" ||
      action.type === "speed" ||
      action.type === "ultracode" ||
      action.type === "plan" ||
      action.type === "effort" ||
      action.type === "prepare"
    ) {
      if (
        action.chatId !== view.chatId ||
        (action.type === "mode" && action.agent !== view.agent) ||
        AcpChatController.archived(view) ||
        view.status !== "idle" ||
        view.preparing
      )
        return;
      if (action.type === "prepare") {
        if (!view.agents.some((a) => a.agent === view.agent && a.available))
          return;
      } else {
        const choices =
          action.type === "model" ? view.models : view[action.type];
        if (!choices?.options.some((option) => option.id === action.id)) return;
      }
    }
    if (
      action.type === "fork" &&
      (action.chatId !== view.chatId ||
        !AcpChatController.canFork(view, action.messageId) ||
        (action.text !== undefined &&
          (!action.text.trim() ||
            AcpChatController.tooLong(action.text) ||
            view.messages.find((m) => m.id === action.messageId)?.role !==
              "user")) ||
        (action.command && view.draft.trim() !== "/fork"))
    )
      return;
    if (pending && !(pending === "fork" && action.type === "stop")) {
      // The slider can cross several stops during a single network request.
      // Serialize changes and retain the user's last position.
      if (pending === "effort" && action.type === "effort") {
        this.queuedEffort = {
          type: "effort",
          chatId: action.chatId,
          id: action.id,
        };
      }
      return;
    }
    if (
      (action.type === "open" ||
        action.type === "new" ||
        action.type === "fork" ||
        action.type === "delete" ||
        action.type === "select") &&
      AcpChatController.tooLong(view.draft)
    )
      return;
    const busy = AcpChatController.busy(view);
    if (action.type === "stop") {
      if (!busy || view.status === "stopping") return;
    } else if (action.type === "answer") {
      if (
        view.status !== "running" ||
        !view.permissions.some(
          (request) =>
            request.id === action.id &&
            request.options.some((option) => option.id === action.option)
        )
      )
        return;
    } else if (action.type === "answerQuestion") {
      if (
        view.status !== "running" ||
        action.chatId !== view.chatId ||
        !view.questions?.some((question) => question.id === action.id)
      )
        return;
    } else if (busy) return;
    if (action.type === "send") {
      if (
        !AcpChatController.canSend(this.snapshot) ||
        action.chatId !== view.chatId ||
        action.text !== view.draft
      )
        return;
      // The host now keeps the original draft until the prompt is handed off.
      this.edit = undefined;
    }
    // Stop can overtake an in-flight fork. Its late receipt must not unlock
    // a newer operation, even when the same chat is still selected.
    const request = ++this.request;
    this.update({ pending: action.type, error: undefined });
    try {
      await this.bridge.dispatch(action);
      while (
        action.type === "effort" &&
        this.lifetime === lifetime &&
        this.queuedEffort
      ) {
        const next = this.queuedEffort;
        this.queuedEffort = undefined;
        const latest = this.snapshot.view;
        if (
          latest?.chatId !== next.chatId ||
          latest.status !== "idle" ||
          latest.error ||
          !latest.effort?.options.some((o) => o.id === next.id) ||
          latest.effort.selected === next.id
        )
          break;
        await this.bridge.dispatch(next);
      }
      if (this.lifetime === lifetime && this.request === request)
        return true as const;
    } catch {
      if (this.lifetime === lifetime && this.request === request) {
        this.update({
          error:
            "Couldn’t confirm this action. Check the chat before trying again.",
        });
      }
    } finally {
      if (this.lifetime === lifetime && this.request === request) {
        this.queuedEffort = undefined;
        this.update({ pending: undefined });
      }
    }
  };
}

export namespace AcpChatController {
  export type Snapshot = Readonly<{
    view?: AcpView;
    pending?: AcpAction["type"];
    error?: string;
  }>;

  export function busy(view: AcpView) {
    return (
      !!view.preparing ||
      view.status === "connecting" ||
      view.status === "running" ||
      view.status === "stopping"
    );
  }

  export function locksDraft({ view, pending }: Snapshot) {
    return (
      view?.status === "connecting" ||
      pending === "send" ||
      pending === "fork" ||
      pending === "open" ||
      pending === "new" ||
      pending === "delete" ||
      pending === "select"
    );
  }

  const encoder = new TextEncoder();
  export function tooLong(text: string) {
    return (
      text.length > 64 * 1024 ||
      (text.length > 16 * 1024 && encoder.encode(text).byteLength > 64 * 1024)
    );
  }

  /** The chat menu forks the latest turn. A user action branches just before
   * that prompt. A response action branches just after the response. */
  export function canFork(view: AcpView, messageId?: string) {
    if (
      !view.canFork ||
      view.status !== "idle" ||
      view.preparing ||
      !view.messages.length ||
      tooLong(view.draft)
    )
      return false;
    if (messageId === undefined) return true;
    return forkableMessages(view).has(messageId);
  }

  export function forkableMessages(view: AcpView) {
    const available = new Set<string>();
    if (!canFork(view)) return available;
    const before = new Set(view.forkBefore);
    view.messages.forEach((message, index) => {
      const end = message.role === "assistant" ? index + 1 : index;
      if (
        end === 0 ||
        end === view.messages.length ||
        before.has(view.messages[end].id)
      )
        available.add(message.id);
    });
    return available;
  }

  export function archived(view: AcpView) {
    return view.chats.some((chat) => chat.id === view.chatId && chat.archived);
  }

  // The composer can finish dictation as part of Send, even from an empty draft.
  export function canSubmit({ view, pending, error }: Snapshot) {
    return (
      !!view &&
      !pending &&
      !error &&
      view.status === "idle" &&
      !view.preparing &&
      !archived(view) &&
      !tooLong(view.draft) &&
      view.agents.some((entry) => entry.agent === view.agent && entry.available)
    );
  }

  export function canSend(state: Snapshot) {
    return canSubmit(state) && !!state.view?.draft.trim();
  }
}
