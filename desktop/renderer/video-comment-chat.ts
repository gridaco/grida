import type { NativeChatController } from "@/lib/agent-chat/native-chat-controller";
import { FilmChatContext } from "../../editor/lib/desktop/film-chat-context";

export type VideoComment = Readonly<{
  text: string;
  context: string;
  label: string;
  image?: File;
}>;

type VideoChatInput = Pick<
  NativeChatController,
  "capturedInputScope" | "submitCapturedInput" | "subscribe"
> & {
  read(): Pick<ReturnType<NativeChatController["read"]>, "selected" | "scope">;
};
type ChatBinding = { chat: VideoChatInput };
type ChatTarget = { binding: ChatBinding; scope: number };

const CHAT_READY_TIMEOUT_MS = 15_000;
const CHAT_CHANGED =
  "The chat changed. Edit the comment to send it to this chat.";
const CHAT_RETURNING = "Wait for Chat to finish returning before sending.";

/** Sends a capture to the chat presented by this renderer, independently of its composer. */
export class VideoCommentChat {
  private binding?: ChatBinding;
  private checkReady?: () => void;
  private pending = false;
  private returning = false;
  private attempt?: ChatTarget & {
    requestId: string;
    sessionId: string | null;
    accepted: boolean;
  };

  readonly bind = (chat: VideoChatInput) => {
    const binding = { chat };
    this.binding = binding;
    const unsubscribe = chat.subscribe(() => this.checkReady?.());
    this.checkReady?.();
    return () => {
      unsubscribe();
      if (this.binding === binding) {
        this.binding = undefined;
        this.checkReady?.();
      }
    };
  };

  setReturning(returning: boolean) {
    this.returning = returning;
    this.checkReady?.();
  }

  async submit(comment: VideoComment, requestId: string, signal: AbortSignal) {
    if (this.pending) throw new Error("A video comment is already sending.");
    const previous =
      this.attempt?.requestId === requestId ? this.attempt : undefined;
    if (previous?.accepted) return;
    if (this.returning) throw new Error(CHAT_RETURNING);

    const messageContext = FilmChatContext.comment(comment);
    if (!messageContext) throw new Error("Video comment context is invalid.");

    this.pending = true;
    try {
      const { binding, scope } = await this.waitForChat(signal);
      signal.throwIfAborted();
      if (this.returning) throw new Error(CHAT_RETURNING);
      if (this.binding !== binding)
        throw new Error("Chat is not ready for this video comment.");
      const { chat } = binding;
      const sessionId = chat.read().selected;
      if (
        previous &&
        (previous.binding === binding
          ? previous.scope !== scope
          : previous.sessionId === null || previous.sessionId !== sessionId)
      )
        throw new Error(CHAT_CHANGED);

      const attempt = {
        requestId,
        binding,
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
        // The first send can promote the scoped draft to a saved chat.
        if (chat.capturedInputScope === scope)
          attempt.sessionId = chat.read().selected ?? attempt.sessionId;
      }
    } finally {
      this.pending = false;
    }
  }

  private waitForChat(signal: AbortSignal) {
    return new Promise<ChatTarget>((resolve, reject) => {
      let target: ChatTarget | undefined;
      const timeout = setTimeout(
        () => fail(new Error("Chat is not ready for this video comment.")),
        CHAT_READY_TIMEOUT_MS
      );
      const cleanup = () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        this.checkReady = undefined;
      };
      const fail = (error: unknown) => {
        cleanup();
        reject(error);
      };
      const cancel = () => fail(signal.reason);
      const check = () => {
        if (signal.aborted) return cancel();
        if (this.returning) return fail(new Error(CHAT_RETURNING));
        const binding = this.binding;
        const viewScope = binding?.chat.read().scope;
        if (
          target &&
          (target.binding !== binding || target.scope !== viewScope)
        )
          return fail(
            new Error(
              "The chat changed while loading. Try sending the comment again."
            )
          );
        if (binding && viewScope) target ??= { binding, scope: viewScope };
        const scope = binding?.chat.capturedInputScope;
        if (!binding || scope == null) return;
        cleanup();
        resolve({ binding, scope });
      };
      this.checkReady = check;
      signal.addEventListener("abort", cancel, { once: true });
      check();
    });
  }
}
