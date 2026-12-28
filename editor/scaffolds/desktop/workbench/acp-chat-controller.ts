import { AcpOutgoing } from "@/lib/agent-chat/acp-outgoing";
import { AcpFollowUps } from "@/lib/agent-chat/acp-follow-ups";
import {
  ACP_QUEUE_LIMIT,
  AcpSettings,
  canReviseAcpMessage,
  type AcpAction,
  type AcpBridge,
  type AcpQueue,
  type AcpView,
} from "@/lib/agent-chat/acp-contract";

/** Requests and their receipts belong to a single subscription. A retained
 * pane can reconnect after the same chat has changed in another window. */
type Subscription = {
  observation: number;
  request: number;
  checkingAgents: boolean;
  queuedEffort?: { type: "effort"; id: string; chatId: string };
  submitting?: AcpView;
};

/** Presentation only. Main owns each conversation, its draft and the ACP connection. */
export class AcpChatController {
  private readonly listeners = new Set<() => void>();
  private snapshot: AcpChatController.Snapshot = {};
  private lifetime?: Subscription;
  private edit?: Extract<AcpAction, { type: "draft" }>;
  private queueWrite?: {
    chatId: string;
    editing: NonNullable<AcpQueue["editing"]>;
  };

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

  /** Passive receipt. Never lock the composer or displace a user action. */
  async acknowledgeReply(
    chatId: string,
    replyId: string | null,
    revision: number
  ) {
    const view = this.snapshot.view;
    if (
      !this.lifetime ||
      view?.chatId !== chatId ||
      !view.readState?.unread ||
      view.readState.replyId !== replyId ||
      view.readState.revision !== revision
    )
      return;
    await this.bridge
      .dispatch({ type: "acknowledge", chatId, replyId, revision })
      .catch(() => {
        // A handoff can revoke this frame before the receipt reaches Main.
      });
  }

  readonly connect = () => {
    const lifetime = (this.lifetime = {
      observation: 0,
      request: 0,
      checkingAgents: false,
    });
    // Only oversized edits are local-only. Rehydrate the rest from Main
    // before enabling actions, even when the chat ID hasn't changed.
    if (this.edit && !AcpChatController.tooLong(this.edit.text))
      this.edit = undefined;
    if (
      this.queueWrite &&
      !AcpChatController.tooLong(this.queueWrite.editing.text)
    )
      this.queueWrite = undefined;
    if (this.snapshot.view || this.snapshot.error)
      this.update({ view: undefined, pending: undefined, error: undefined });
    const unsubscribe = this.bridge.subscribe((view) => {
      if (this.lifetime === lifetime) this.receive(view);
    });
    void this.reload();
    return () => {
      if (this.lifetime === lifetime) this.lifetime = undefined;
      unsubscribe();
    };
  };

  private update(change: Partial<AcpChatController.Snapshot>) {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }

  /** A host publication can transfer ownership of the input before the IPC
   * receipt arrives. Release the composer as soon as we see that transition. */
  private inputAccepted(view: AcpView, submitting?: AcpView) {
    const { view: previous, pending } = this.snapshot;
    if (previous?.chatId !== view.chatId || previous.agent !== view.agent)
      return false;
    switch (pending) {
      case "send":
        return (
          !!submitting &&
          (AcpOutgoing.sending(view)?.text === submitting.draft ||
            view.status === "running")
        );
      case "queue":
        return !!previous.queue?.editing !== !!view.queue?.editing;
      case "enqueue": {
        const enqueued = view.queue?.items.at(-1);
        return (
          !!previous.draft &&
          !view.draft &&
          enqueued?.text === previous.draft &&
          !previous.queue?.items.some((row) => row.id === enqueued.id)
        );
      }
      default:
        return false;
    }
  }

  private receive(view: AcpView) {
    if (!this.lifetime) return;
    this.lifetime.observation++;
    const { submitting } = this.lifetime;
    // An earlier draft or model refresh can cross Send on its way to Main.
    if (
      submitting?.chatId === view.chatId &&
      submitting.agent === view.agent &&
      this.snapshot.pending === "send" &&
      view.status === "idle" &&
      !view.error &&
      view.messages.length === submitting.messages.length
    )
      return;
    this.lifetime.submitting = undefined;
    const admitted = this.inputAccepted(view, submitting);
    // A streamed update can have been produced just before the last keystroke.
    if (
      this.edit?.chatId !== view.chatId ||
      (view.restoredDraftId && !this.edit.text && !this.edit.restoredDraftId)
    )
      this.edit = undefined;
    const write = this.queueWrite;
    if (
      write &&
      write.chatId === view.chatId &&
      view.queue?.editing?.id === write.editing.id &&
      view.queue.editing.checkoutId === write.editing.checkoutId
    ) {
      view = {
        ...view,
        queue: { ...view.queue, editing: write.editing },
      };
    } else this.queueWrite = undefined;
    this.update({
      view: this.edit
        ? { ...view, ...AcpOutgoing.write(view, this.edit) }
        : view,
      ...(admitted && { pending: undefined }),
      // A publication can restore the window after its first read failed.
      // Keep errors from unconfirmed actions only on the chat they belong to.
      ...(this.snapshot.view?.chatId !== view.chatId && { error: undefined }),
    });
  }

  readonly reload = async () => {
    const lifetime = this.lifetime;
    if (!lifetime) return;
    const observation = ++lifetime.observation;
    try {
      const view = await this.bridge.read();
      if (this.lifetime === lifetime && observation === lifetime.observation) {
        this.receive(view);
        this.update({ error: undefined });
      }
    } catch {
      if (this.lifetime === lifetime && observation === lifetime.observation)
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
          if (
            this.lifetime === lifetime &&
            this.snapshot.view?.chatId === action.chatId
          )
            this.update({ error: "Couldn’t open the file in this workspace." });
        });
      return;
    }
    if (action.type === "refresh") {
      // Availability updates arrive via the subscription. No pending action,
      // error reset or draft lock while a background lookup is in flight.
      if (
        lifetime.checkingAgents ||
        pending ||
        view.status !== "idle" ||
        view.preparing
      )
        return;
      lifetime.checkingAgents = true;
      try {
        await this.bridge.dispatch(action);
      } catch {
        // A turn or window transfer can overtake a passive check.
      } finally {
        lifetime.checkingAgents = false;
      }
      return;
    }
    if (action.type === "queue" && action.change.type === "write") {
      const queue = view.queue;
      const { text } = action.change;
      if (
        action.chatId !== view.chatId ||
        !queue?.editing ||
        !AcpFollowUps.matchesEdit(queue, action.revision, action.change) ||
        AcpChatController.locksDraft(this.snapshot)
      )
        return;
      const write = (this.queueWrite = {
        editing: { ...queue.editing, text },
        chatId: view.chatId,
      });
      this.update({
        view: { ...view, queue: { ...queue, editing: write.editing } },
      });
      if (AcpChatController.tooLong(text)) return;
      try {
        await this.bridge.dispatch(action);
      } catch {
        if (this.lifetime === lifetime && this.queueWrite === write)
          this.update({
            error:
              "Couldn’t save this queued edit. Copy it before leaving this chat.",
          });
      }
      return;
    }
    if (action.type === "draft") {
      if (
        action.chatId !== view.chatId ||
        AcpChatController.locksDraft(this.snapshot)
      )
        return;
      const edit = (this.edit = view.restoredDraftId
        ? { ...action, restoredDraftId: view.restoredDraftId }
        : action);
      this.update({ view: { ...view, draft: action.text } });
      if (AcpChatController.tooLong(action.text)) return;
      try {
        await this.bridge.dispatch(edit);
      } catch {
        if (this.lifetime === lifetime && this.edit === edit)
          this.update({
            error: "Couldn’t save the draft. Copy it before leaving this chat.",
          });
      }
      return;
    }
    if (AcpSettings.isAction(action) || action.type === "prepare") {
      if (
        action.chatId !== view.chatId ||
        (action.type === "mode" && action.agent !== view.agent) ||
        !AcpChatController.canConfigure(view)
      )
        return;
      if (action.type === "prepare") {
        if (
          view.status !== "idle" ||
          !view.agents.some((a) => a.agent === view.agent && a.available)
        )
          return;
      } else {
        const choices = view[AcpSettings.field(action.type)];
        if (!choices?.options.some((option) => option.id === action.id)) return;
      }
    }
    if (action.type === "fork") {
      if (action.chatId !== view.chatId || !AcpChatController.canFork(view))
        return;
      const { messageId, command } = action;
      if (command && (messageId !== undefined || view.draft.trim() !== "/fork"))
        return;
      if (
        messageId !== undefined &&
        AcpChatController.historyActions(view).get(messageId) !== "fork"
      )
        return;
    }
    if (action.type === "revise") {
      if (
        action.chatId !== view.chatId ||
        AcpChatController.historyActions(view).get(action.messageId) !==
          "edit" ||
        !action.text.trim() ||
        AcpChatController.revisionIssue(action.text)
      )
        return;
    }
    if (
      pending &&
      !(action.type === "stop" && AcpChatController.canStopPending(pending))
    ) {
      // The slider can cross several stops during a single network request.
      // Serialize changes and retain the user's last position.
      if (pending === "effort" && action.type === "effort") {
        lifetime.queuedEffort = {
          type: "effort",
          chatId: action.chatId,
          id: action.id,
        };
      }
      return;
    }
    const busy = AcpChatController.busy(view);
    // A running turn belongs to its chat. Browsing or starting a different
    // chat needn't interrupt it, and its controls never follow the selection.
    if (
      action.type === "open" ||
      action.type === "new" ||
      action.type === "rename" ||
      action.type === "unread" ||
      action.type === "restore" ||
      action.type === "archive" ||
      action.type === "delete"
    ) {
      if (!AcpChatController.canNavigate(this.snapshot)) return;
      if (
        (action.type === "archive" || action.type === "delete") &&
        !AcpChatController.canRemove(view, action.id)
      )
        return;
    } else if (action.type === "stop") {
      if (action.chatId !== view.chatId || !busy || view.status === "stopping")
        return;
    } else if (action.type === "answer") {
      if (
        action.chatId !== view.chatId ||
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
    } else if (action.type === "enqueue") {
      if (
        !AcpChatController.canEnqueue(this.snapshot) ||
        action.chatId !== view.chatId ||
        action.turnId !== view.turnId ||
        action.text !== view.draft ||
        !action.text.trim() ||
        action.delivery !== AcpChatController.delivery(view)
      )
        return;
      this.edit = undefined;
    } else if (action.type === "queue") {
      const { queue } = view;
      const change = action.change;
      const editing = change.type === "apply" || change.type === "cancel";
      if (
        !queue ||
        action.chatId !== view.chatId ||
        (editing
          ? !AcpFollowUps.matchesEdit(queue, action.revision, change)
          : queue.revision !== action.revision ||
            queue.steeringId ||
            view.preparing ||
            (view.status !== "idle" && view.status !== "running"))
      )
        return;
      if (change.type === "resume") {
        if (
          !queue.held ||
          view.status !== "idle" ||
          !queue.items.some((item) => item.id !== queue.editing?.id)
        )
          return;
      } else {
        const item = queue.items.find((item) => item.id === change.id);
        if (!item) return;
        if (editing) {
          if (
            change.type === "apply" &&
            (change.text !== queue.editing?.text ||
              !AcpChatController.canApplyQueueEdit(this.snapshot))
          )
            return;
        } else if (change.id === queue.editing?.id) return;
        if (change.type === "edit" && queue.editing) return;
        if (
          change.type === "steer" &&
          (item.plan ||
            !view.canSteer ||
            !view.turnId ||
            view.turnId !== change.turnId ||
            view.status !== "running" ||
            queue.editing)
        )
          return;
        if (
          change.type === "move" &&
          (!Number.isInteger(change.position) ||
            change.position < 0 ||
            change.position >= queue.items.length)
        )
          return;
      }
    } else if (action.type === "outgoing") {
      if (
        view.chatId !== action.chatId ||
        busy ||
        view.status !== "idle" ||
        AcpChatController.archived(view) ||
        !view.outgoing?.some(
          (row) => row.id === action.id && row.status === "failed"
        ) ||
        (action.change === "edit" && view.draft)
      )
        return;
      if (action.change === "edit") this.edit = undefined;
    } else if (action.type === "clearSelection") {
      if (
        view.chatId !== action.chatId ||
        view.queue?.editing ||
        (busy && view.status !== "running")
      )
        return;
    } else if (
      (busy && !AcpSettings.isAction(action)) ||
      ((action.type === "fork" || action.type === "select") &&
        AcpChatController.hasOversizeDraft(view))
    )
      return;
    if (action.type === "send") {
      if (
        !AcpChatController.canSend(this.snapshot) ||
        action.chatId !== view.chatId ||
        action.text !== view.draft
      )
        return;
      this.edit = undefined;
      lifetime.submitting = view;
    }
    // Stop can overtake a fork, setting or follow-up. A late receipt must
    // not unlock a newer operation, even in the same chat.
    const request = ++lifetime.request;
    this.update({
      pending: action.type,
      error: undefined,
      ...(action.type === "send" && {
        view: {
          ...view,
          ...AcpOutgoing.stage(view, "optimistic"),
          status: "connecting",
          error: undefined,
        },
      }),
    });
    try {
      await this.bridge.dispatch(action);
      while (
        action.type === "effort" &&
        this.lifetime === lifetime &&
        lifetime.request === request &&
        lifetime.queuedEffort
      ) {
        const next = lifetime.queuedEffort;
        lifetime.queuedEffort = undefined;
        const latest = this.snapshot.view;
        if (
          latest?.chatId !== next.chatId ||
          !AcpChatController.canConfigure(latest) ||
          latest.error ||
          !latest.effort?.options.some((o) => o.id === next.id) ||
          latest.effort.selected === next.id
        )
          break;
        await this.bridge.dispatch(next);
      }
      if (this.lifetime === lifetime && lifetime.request === request)
        return true as const;
    } catch {
      if (
        this.lifetime === lifetime &&
        lifetime.request === request &&
        this.snapshot.view?.chatId === view.chatId
      ) {
        // A published host state wins even if the IPC receipt was lost.
        if (
          (action.type === "queue" || action.type === "enqueue") &&
          !this.snapshot.pending
        )
          return true as const;
        if (action.type === "send" && lifetime.submitting !== view) return;
        lifetime.submitting = undefined;
        this.update({
          ...(action.type === "send" && { view }),
          error:
            "Couldn’t confirm this action. Check the chat before trying again.",
        });
      }
    } finally {
      if (this.lifetime === lifetime && lifetime.request === request) {
        lifetime.queuedEffort = undefined;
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

  /** Oversized drafts (including edits to queued messages) are local only. */
  export function hasOversizeDraft(view: AcpView) {
    return tooLong(view.draft) || tooLong(view.queue?.editing?.text ?? "");
  }

  export function canNavigate({ view, pending }: Snapshot) {
    return !!view && !pending && !view.preparing && !hasOversizeDraft(view);
  }

  export function canRemove(view: AcpView, id: string) {
    const row = view.chats.find((chat) => chat.id === id);
    if (!row || row.running || row.uncertain) return false;
    return id !== view.chatId || (!busy(view) && view.status !== "uncertain");
  }

  export function canStopPending(pending: Snapshot["pending"]) {
    return (
      !pending ||
      AcpSettings.keys.some((key) => key === pending) ||
      pending === "fork" ||
      pending === "queue" ||
      pending === "enqueue"
    );
  }

  /** Settings belong to the next message. Editing a queued message shows
   * its captured choices and only allows changes to the text. */
  export function canConfigure(
    view: Pick<
      AcpView,
      "chatId" | "chats" | "queue" | "status" | "turnId" | "preparing"
    >
  ) {
    return (
      (view.status === "idle" ||
        (view.status === "running" && !!view.turnId)) &&
      !view.preparing &&
      !view.queue?.editing &&
      !view.queue?.steeringId &&
      !archived(view)
    );
  }

  export function locksDraft({ view, pending }: Snapshot) {
    return (
      (view?.status === "connecting" &&
        !AcpOutgoing.canWriteWhileConnecting(view)) ||
      pending === "send" ||
      pending === "outgoing" ||
      pending === "enqueue" ||
      (pending === "queue" && !!view?.queue?.editing) ||
      pending === "fork" ||
      pending === "revise" ||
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

  function historyReady(view: AcpView) {
    return (
      !view.queue?.items.length &&
      view.status === "idle" &&
      !view.preparing &&
      !tooLong(view.draft)
    );
  }

  export function canFork(view: AcpView) {
    return (
      !!view.canFork &&
      historyReady(view) &&
      view.messages.at(-1)?.role === "assistant"
    );
  }

  export function revisionIssue(text: string) {
    if (tooLong(text)) return "Shorten this message to 64 KiB or less.";
    if (/^\/fork(?:\s|$)/i.test(text.trimStart()))
      return "Use /fork in the composer to fork the full chat.";
  }

  /** A forkable reply doesn't imply that the next prompt can be replaced. */
  export function historyActions(view: AcpView) {
    const available = new Map<string, "edit" | "fork">();
    if (!historyReady(view)) return available;
    const fork = canFork(view);
    const forkBefore = new Set(view.forkBefore);
    const reviseBefore = new Set(archived(view) ? [] : view.reviseBefore);
    view.messages.forEach((message, index) => {
      if (message.role === "user") {
        if (canReviseAcpMessage(message) && reviseBefore.has(message.id))
          available.set(message.id, "edit");
      } else if (fork) {
        const next = view.messages[index + 1];
        if (!next || forkBefore.has(next.id)) available.set(message.id, "fork");
      }
    });
    return available;
  }

  export function archived(view: Pick<AcpView, "chats" | "chatId">) {
    return view.chats.some((chat) => chat.id === view.chatId && chat.archived);
  }

  export function delivery(view: AcpView) {
    if (view.queueOnly || view.queue?.steeringId) return "queue";
    // Main acknowledges an unsupported or late correction by queueing it once
    // and explaining the fallback. Preserve the caller's intent until then.
    return view.followUp ?? "queue";
  }

  export function followUpIssue(view: AcpView) {
    const editing = view.queue?.editing;
    // A caption follows the captured context. It isn't a slash command.
    if (
      editing &&
      view.queue?.items.find((item) => item.id === editing.id)?.commentLabel
    )
      return;
    if (!editing && (!view.turnId || view.status !== "running")) return;
    if (!editing && (view.queue?.items.length ?? 0) >= ACP_QUEUE_LIMIT)
      return "Queue full. Remove a message or wait for the next turn.";
    if (!editing && view.selectionLabel)
      return "Clear the editor selection to send a follow-up.";
    const text = (editing?.text ?? view.draft).trim();
    if (AcpFollowUps.command(text))
      return "Use /plan or /fork in a new message after the turn ends.";
  }

  export function canEnqueue({ view, pending, error }: Snapshot) {
    return (
      !!view &&
      !pending &&
      !error &&
      !!view.turnId &&
      view.status === "running" &&
      !view.preparing &&
      !view.queue?.editing &&
      !tooLong(view.draft) &&
      !followUpIssue(view)
    );
  }

  /** Returning checked-out text never submits a new prompt. Its neighboring
   * rows can advance, pause or fail while it is open. */
  export function canApplyQueueEdit({ view, pending }: Snapshot) {
    const edit = view?.queue?.editing;
    if (!view || !edit || pending || archived(view)) return false;
    const item = view.queue?.items.find((row) => row.id === edit.id);
    return (
      !!item &&
      (!!edit.text.trim() || !!item.commentLabel) &&
      !tooLong(edit.text) &&
      !followUpIssue(view)
    );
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
      !view.queue?.items.length &&
      !tooLong(view.draft) &&
      view.agents.some((entry) => entry.agent === view.agent && entry.available)
    );
  }

  export function canSend(state: Snapshot) {
    return canSubmit(state) && !!state.view?.draft.trim();
  }
}
