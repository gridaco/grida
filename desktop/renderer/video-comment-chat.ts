import type { CapturedChatInput } from "@/scaffolds/desktop/workbench/agent-pane";
import { FilmChatContext } from "../../editor/lib/desktop/film-chat-context";
import { VideoCommentDeliveryError } from "./video-comment-delivery";

export type VideoComment = Readonly<{
  text: string;
  context: string;
  label: string;
  image?: File;
}>;

export type VideoChatInput = Pick<
  CapturedChatInput,
  "capturedInputScope" | "subscribe"
> & {
  read(): ReturnType<CapturedChatInput["read"]> & { turnId?: string };
  submitCapturedInput(
    input: Parameters<CapturedChatInput["submitCapturedInput"]>[0] & {
      turnId?: string;
    },
    scope: number
  ): Promise<void>;
};
type ChatBinding = { chat: VideoChatInput };
type ChatTarget = {
  binding: ChatBinding;
  scope: number;
  token: string;
  turnId?: string;
};

const CHAT_READY_TIMEOUT_MS = 15_000;
const CHAT_CHANGED = "The original chat is no longer selected.";
const CHAT_RETURNING = "Wait for Chat to finish returning before sending.";

/** Sends a capture to the chat presented by this renderer, independently of its composer. */
export class VideoCommentChat {
  private binding?: ChatBinding;
  private target?: ChatTarget;
  private readonly targetListeners = new Set<() => void>();
  private checkReady?: () => void;
  private pending = false;
  private returning = false;
  private attempt?: {
    requestId: string;
    destination: string;
    sessionId: string | null;
    accepted: boolean;
  };

  readonly bind = (chat: VideoChatInput) => {
    const binding = { chat };
    this.binding = binding;
    const unsubscribe = chat.subscribe(() => {
      if (this.binding === binding) this.syncTarget();
    });
    this.syncTarget();
    return () => {
      unsubscribe();
      if (this.binding === binding) {
        this.binding = undefined;
        this.syncTarget();
      }
    };
  };

  readonly readTarget = () => (this.returning ? undefined : this.target?.token);
  readonly readTurnId = () =>
    this.returning ? undefined : this.target?.turnId;

  readonly subscribeTarget = (listener: () => void) => {
    this.targetListeners.add(listener);
    return () => {
      this.targetListeners.delete(listener);
    };
  };

  setReturning(returning: boolean) {
    const previous = this.readTarget();
    this.returning = returning;
    this.syncTarget(previous);
  }

  async submit(
    comment: VideoComment,
    requestId: string,
    signal: AbortSignal,
    destination: string,
    turnId?: string
  ) {
    signal.throwIfAborted();
    if (this.returning) throw new Error(CHAT_RETURNING);
    const target = this.target;
    if (!target || target.token !== destination) throw new Error(CHAT_CHANGED);
    if (this.pending) throw new Error("A video comment is already sending.");
    const attempt =
      this.attempt?.requestId === requestId
        ? this.attempt
        : {
            requestId,
            destination,
            sessionId: target.binding.chat.read().selected,
            accepted: false,
          };
    if (attempt.destination !== destination) throw new Error(CHAT_CHANGED);
    if (attempt.accepted) return;
    const messageContext = FilmChatContext.comment(comment);
    if (!messageContext) throw new Error("Video comment context is invalid.");

    this.attempt = attempt;
    this.pending = true;
    try {
      await this.waitForChat(target, signal);
      signal.throwIfAborted();
      if (this.returning) throw new Error(CHAT_RETURNING);
      if (this.target !== target) throw new Error(CHAT_CHANGED);

      try {
        await target.binding.chat.submitCapturedInput(
          {
            requestId,
            ...(turnId && { turnId }),
            text: comment.text,
            messageContext,
            image: comment.image,
          },
          target.scope
        );
        attempt.accepted = true;
      } catch (error) {
        // A known pre-dispatch refusal is safe to report as unsent. Otherwise
        // Chat may have accepted the input before losing its receipt.
        if (error instanceof VideoCommentDeliveryError) throw error;
        const reason =
          error instanceof Error
            ? error.message.replace(
                /^Error invoking remote method '[^']+': Error: /,
                ""
              )
            : "Couldn't confirm the send.";
        throw new VideoCommentDeliveryError(reason, true);
      }
    } finally {
      this.pending = false;
    }
  }

  private syncTarget(previous = this.readTarget()) {
    const previousTurn = this.readTurnId();
    const binding = this.binding;
    const view = binding?.chat.read();
    const attempt = this.attempt;
    if (!binding || !view?.scope) {
      this.target = undefined;
    } else if (
      this.target?.binding === binding &&
      this.target.scope === view.scope
    ) {
      // A new chat can acquire its saved identity without changing its scope.
      if (attempt?.destination === this.target.token)
        attempt.sessionId ??= view.selected;
    } else {
      const token =
        attempt && view.selected !== null && view.selected === attempt.sessionId
          ? attempt.destination
          : crypto.randomUUID();
      this.target = { binding, scope: view.scope, token };
    }

    // Turn changes refresh the offered destination without invalidating
    // an in-flight submission or a retry to the same chat.
    if (this.target) this.target.turnId = view?.turnId;
    if (previous !== this.readTarget() || previousTurn !== this.readTurnId())
      for (const listener of this.targetListeners) listener();
    this.checkReady?.();
  }

  private waitForChat(target: ChatTarget, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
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
        if (this.target !== target) return fail(new Error(CHAT_CHANGED));
        if (target.binding.chat.capturedInputScope !== target.scope) return;
        cleanup();
        resolve();
      };
      this.checkReady = check;
      signal.addEventListener("abort", cancel, { once: true });
      check();
    });
  }
}
