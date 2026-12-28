import type { VideoComment, VideoCommentChat } from "./video-comment-chat";
import { VideoCommentDeliveryError } from "./video-comment-delivery";

const WINDOW_REPLY_TIMEOUT_MS = 30_000;
const PROBE_INTERVAL_MS = 150;
const CHAT_WINDOW_CHANGED = "The chat window changed.";
type CommentRequest =
  | { kind: "probe"; id: string }
  | {
      kind: "comment";
      id: string;
      requestId: string;
      target: string;
      turnId?: string;
      comment: VideoComment;
    };
type CommentReply =
  | { kind: "ready"; id: string; target: string | undefined; turnId?: string }
  | {
      kind: "reply";
      id: string;
      failure?: { message: string; unconfirmed: boolean };
    };
type TargetUpdate = {
  kind: "target";
  target: string | undefined;
  turnId?: string;
};

/**
 * Main shares a fresh channel name only with the two admitted handoff windows.
 * The receiving renderer submits through its ordinary, currently selected chat.
 */
export namespace VideoCommentWindow {
  export function watchTarget(
    name: string,
    listener: (target: string | undefined, turnId?: string) => void
  ): () => void {
    const channel = new BroadcastChannel(name);
    const id = crypto.randomUUID();
    channel.onmessage = ({
      data,
    }: MessageEvent<CommentReply | TargetUpdate>) => {
      if (data?.kind === "target" || (data?.kind === "ready" && data.id === id))
        listener(data.target, data.turnId);
    };
    // The receiver also advertises its target when it starts.
    channel.postMessage({ kind: "probe", id } satisfies CommentRequest);
    return () => channel.close();
  }

  export async function submit(
    name: string,
    comment: VideoComment,
    requestId: string,
    signal: AbortSignal,
    target: string,
    turnId?: string
  ): Promise<void> {
    signal.throwIfAborted();
    const channel = new BroadcastChannel(name);
    const id = crypto.randomUUID();
    const reply = Promise.withResolvers<void>();
    const probe = () =>
      channel.postMessage({ kind: "probe", id } satisfies CommentRequest);
    // A user can send just as the detached renderer attaches its listener.
    const waitingForWindow = setInterval(probe, PROBE_INTERVAL_MS);
    let sent = false;
    const cancel = () =>
      reply.reject(
        sent
          ? new VideoCommentDeliveryError(
              signal.reason instanceof Error
                ? signal.reason.message
                : CHAT_WINDOW_CHANGED,
              true
            )
          : signal.reason
      );
    const timer = setTimeout(
      () =>
        reply.reject(
          new VideoCommentDeliveryError(
            sent
              ? "Couldn't confirm the send in the chat window."
              : "Chat is not ready for this video comment.",
            sent
          )
        ),
      WINDOW_REPLY_TIMEOUT_MS
    );
    channel.onmessage = ({ data }: MessageEvent<CommentReply>) => {
      if (data?.id !== id || signal.aborted) return;
      if (data.kind === "ready" && !sent) {
        if (data.target !== target) {
          reply.reject(new Error("The original chat is no longer selected."));
          return;
        }
        clearInterval(waitingForWindow);
        try {
          channel.postMessage({
            kind: "comment",
            id,
            requestId,
            target,
            turnId,
            comment,
          } satisfies CommentRequest);
          sent = true;
        } catch (error) {
          reply.reject(error);
        }
      } else if (data.kind === "reply" && sent) {
        if (data.failure)
          reply.reject(
            new VideoCommentDeliveryError(
              data.failure.message,
              data.failure.unconfirmed
            )
          );
        else reply.resolve();
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      probe();
      await reply.promise;
    } finally {
      clearInterval(waitingForWindow);
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      channel.close();
    }
  }

  export function listen(name: string, chat: VideoCommentChat): () => void {
    const channel = new BroadcastChannel(name);
    const lifetime = new AbortController();
    const publish = (target: string | undefined) =>
      channel.postMessage({
        kind: "target",
        target,
        turnId: target ? chat.readTurnId() : undefined,
      } satisfies TargetUpdate);
    const unsubscribe = chat.subscribeTarget(() => publish(chat.readTarget()));
    channel.onmessage = async ({ data }: MessageEvent<CommentRequest>) => {
      if (lifetime.signal.aborted) return;
      if (data?.kind === "probe") {
        channel.postMessage({
          kind: "ready",
          id: data.id,
          target: chat.readTarget(),
          turnId: chat.readTurnId(),
        } satisfies CommentReply);
        return;
      }
      if (data?.kind !== "comment" || typeof data.target !== "string") return;
      const reply: CommentReply = { kind: "reply", id: data.id };
      try {
        await chat.submit(
          data.comment,
          data.requestId,
          lifetime.signal,
          data.target,
          data.turnId
        );
        if (!lifetime.signal.aborted) channel.postMessage(reply);
      } catch (error) {
        if (!lifetime.signal.aborted)
          channel.postMessage({
            ...reply,
            failure: {
              message:
                error instanceof Error
                  ? error.message
                  : "Couldn't send the video comment.",
              unconfirmed:
                error instanceof VideoCommentDeliveryError && error.unconfirmed,
            },
          } satisfies CommentReply);
      }
    };
    publish(chat.readTarget());
    return () => {
      unsubscribe();
      lifetime.abort(new Error(CHAT_WINDOW_CHANGED));
      publish(undefined);
      channel.close();
    };
  }
}
