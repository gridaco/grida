import type { NativeChatController } from "@/lib/agent-chat/native-chat-controller";
import { parseNativeChatMessageContext } from "@grida/desktop-bridge";
import type {
  VideoHostBridge,
  VideoHostState,
} from "../src/bridge/video-comment";

export type VideoComment = Readonly<{
  text: string;
  context: string;
  image?: File;
}>;

type VideoWorkspaceState = VideoHostState &
  Readonly<{ loaded: boolean; needsCommentChat: boolean }>;
type VideoChatInput = Pick<
  NativeChatController,
  "capturedInputScope" | "submitCapturedInput" | "subscribe"
> & { read(): Pick<ReturnType<NativeChatController["read"]>, "selected"> };
type ChatBinding = { id: number; workspaceId: string; chat: VideoChatInput };
type CommentTarget = { workspaceId: string; projectId?: string };
type CommentAttempt = CommentTarget & {
  requestId: string;
  bindingId: number;
  scope: number;
  sessionId: string | null;
  accepted: boolean;
};
const COMMENT_CHAT_TIMEOUT_MS = 15_000;

/** Coordinates the admitted workspace pane and its live comment input. */
export class VideoWorkspaceController {
  private state: VideoWorkspaceState = {
    loaded: false,
    chatOpen: false,
    needsCommentChat: false,
  };
  private readonly listeners = new Set<() => void>();
  private binding?: ChatBinding;
  private nextBindingId = 0;
  private attempt?: CommentAttempt;
  private pendingComment?: AbortController;
  private checkCommentChat?: () => void;

  constructor(
    private readonly bridge: Pick<VideoHostBridge, "read" | "subscribe">
  ) {}

  readonly read = () => this.state;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly mount = () => {
    let active = true;
    let received = false;
    const update = (state: VideoHostState) => {
      if (!active) return;
      received = true;
      this.publish({
        ...state,
        loaded: true,
        needsCommentChat: !!this.pendingComment,
      });
    };
    const unsubscribe = this.bridge.subscribe(update);
    void this.bridge.read().then(
      (state) => {
        if (!received) update(state);
      },
      () => {
        if (active && !received)
          this.publish({
            ...this.state,
            loaded: true,
            error: "This video project couldn’t be opened.",
          });
      }
    );
    return () => {
      active = false;
      unsubscribe();
      this.pendingComment?.abort();
    };
  };

  bindChat(workspaceId: string, chat: VideoChatInput): () => void {
    const binding = { id: ++this.nextBindingId, workspaceId, chat };
    this.binding = binding;
    const unsubscribe = chat.subscribe(() => this.checkCommentChat?.());
    this.checkCommentChat?.();
    return () => {
      unsubscribe();
      if (this.binding === binding) this.binding = undefined;
    };
  }

  readonly submitComment = async (comment: VideoComment, requestId: string) => {
    if (this.state.error) throw new Error(this.state.error);
    const workspaceId = this.state.workspace?.id;
    if (!this.state.chatOpen || !workspaceId)
      throw new Error("Chat is not ready for this video comment.");
    if (this.pendingComment)
      throw new Error("A video comment is already sending.");
    const target = { workspaceId, projectId: this.state.projectId };
    const previous =
      this.attempt?.requestId === requestId ? this.attempt : undefined;
    if (
      previous &&
      (previous.workspaceId !== workspaceId ||
        previous.projectId !== target.projectId)
    )
      throw new Error(
        "The video project changed. Edit the comment to send it again."
      );
    if (previous?.accepted) return;
    const messageContext = parseNativeChatMessageContext({
      modelText: `Video comment context\n${comment.context}`,
      displayParts: [],
    });
    if (!messageContext) throw new Error("Video comment context is invalid.");

    const pending = new AbortController();
    this.pendingComment = pending;
    this.publish({ ...this.state, needsCommentChat: true });
    try {
      const { binding, scope } = await this.waitForCommentChat(
        target,
        pending.signal
      );
      if (
        pending.signal.aborted ||
        !this.matchesTarget(target) ||
        this.binding !== binding
      )
        throw new Error(
          "The video project changed. Try sending the comment again."
        );
      const { chat } = binding;
      const sessionId = chat.read().selected;
      if (
        previous &&
        (previous.bindingId === binding.id
          ? previous.scope !== scope
          : previous.sessionId === null || previous.sessionId !== sessionId)
      )
        throw new Error(
          "The chat changed. Edit the comment to send it to this chat."
        );
      const attempt = {
        ...target,
        requestId,
        bindingId: binding.id,
        scope,
        sessionId,
        accepted: false,
      };
      this.attempt = attempt;
      try {
        await chat.submitCapturedInput(
          {
            requestId,
            text: comment.text,
            messageContext,
            image: comment.image,
          },
          scope
        );
        attempt.accepted = true;
      } finally {
        // A first send can promote the scoped draft to a saved chat.
        if (chat.capturedInputScope === scope)
          attempt.sessionId = chat.read().selected ?? attempt.sessionId;
      }
    } finally {
      this.pendingComment = undefined;
      this.publish({ ...this.state, needsCommentChat: false });
    }
  };

  private matchesTarget(target: CommentTarget): boolean {
    return (
      this.state.chatOpen &&
      !this.state.error &&
      this.state.projectId === target.projectId &&
      this.state.workspace?.id === target.workspaceId
    );
  }

  private waitForCommentChat(target: CommentTarget, signal: AbortSignal) {
    return new Promise<{ binding: ChatBinding; scope: number }>(
      (resolve, reject) => {
        const timeout = setTimeout(
          () => fail("Chat is not ready for this video comment."),
          COMMENT_CHAT_TIMEOUT_MS
        );
        const cleanup = () => {
          clearTimeout(timeout);
          signal.removeEventListener("abort", cancel);
          this.checkCommentChat = undefined;
        };
        const fail = (message: string) => {
          cleanup();
          reject(new Error(message));
        };
        const cancel = () =>
          fail("The video project changed. Try sending the comment again.");
        const check = () => {
          if (signal.aborted || !this.matchesTarget(target)) return cancel();
          const binding = this.binding;
          const scope = binding?.chat.capturedInputScope ?? null;
          if (
            !binding ||
            binding.workspaceId !== target.workspaceId ||
            scope === null
          )
            return;
          cleanup();
          resolve({ binding, scope });
        };
        this.checkCommentChat = check;
        signal.addEventListener("abort", cancel, { once: true });
        check();
      }
    );
  }

  private publish(state: VideoWorkspaceState) {
    this.state = state;
    this.checkCommentChat?.();
    for (const listener of this.listeners) listener();
  }
}
