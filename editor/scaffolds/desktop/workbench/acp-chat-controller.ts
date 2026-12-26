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
  private queuedEffort?: { type: "effort"; id: string; chatId: string };
  private edit?: { chatId: string; text: string };

  constructor(private readonly bridge: AcpBridge) {}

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
      action.type === "model" ||
      action.type === "speed" ||
      action.type === "effort" ||
      action.type === "prepare"
    ) {
      if (
        action.chatId !== view.chatId ||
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
    if (pending) {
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
    } catch {
      if (this.lifetime === lifetime) {
        this.update({
          error:
            "Couldn’t confirm this action. Check the chat before trying again.",
        });
      }
    } finally {
      if (this.lifetime === lifetime) {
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

  export function canSend({ view, pending, error }: Snapshot) {
    return (
      !!view &&
      !pending &&
      !error &&
      view.status === "idle" &&
      !view.preparing &&
      !!view.draft.trim() &&
      !tooLong(view.draft) &&
      view.agents.some((entry) => entry.agent === view.agent && entry.available)
    );
  }
}
