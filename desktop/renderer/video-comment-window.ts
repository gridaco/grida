import type { VideoComment, VideoCommentChat } from "./video-comment-chat";

const WINDOW_REPLY_TIMEOUT_MS = 30_000;
const CHAT_WINDOW_CHANGED =
  "The chat window changed. Edit the comment to send it again.";
type CommentRequest =
  | { kind: "probe"; id: string }
  | { kind: "comment"; id: string; requestId: string; comment: VideoComment };
type CommentReply =
  | { kind: "ready"; id: string }
  | { kind: "reply"; id: string; error?: string };

/**
 * Main shares a fresh channel name only with the two admitted handoff windows.
 * The receiving renderer submits through its ordinary, currently selected chat.
 */
export namespace VideoCommentWindow {
  export async function submit(
    name: string,
    comment: VideoComment,
    requestId: string,
    signal: AbortSignal
  ): Promise<void> {
    signal.throwIfAborted();
    const channel = new BroadcastChannel(name);
    const id = crypto.randomUUID();
    const reply = Promise.withResolvers<void>();
    const probe = () =>
      channel.postMessage({ kind: "probe", id } satisfies CommentRequest);
    // A user can send just as the detached renderer attaches its listener.
    const waitingForWindow = setInterval(probe, 150);
    let sent = false;
    const cancel = () => reply.reject(signal.reason);
    const timer = setTimeout(
      () =>
        reply.reject(
          new Error("Couldn't confirm the send in the chat window.")
        ),
      WINDOW_REPLY_TIMEOUT_MS
    );
    channel.onmessage = ({ data }: MessageEvent<CommentReply>) => {
      if (data?.id !== id || signal.aborted) return;
      if (data.kind === "ready" && !sent) {
        sent = true;
        clearInterval(waitingForWindow);
        try {
          channel.postMessage({
            kind: "comment",
            id,
            requestId,
            comment,
          } satisfies CommentRequest);
        } catch (error) {
          reply.reject(error);
        }
      } else if (data.kind === "reply" && sent) {
        if (data.error) reply.reject(new Error(data.error));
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
    channel.onmessage = async ({ data }: MessageEvent<CommentRequest>) => {
      if (lifetime.signal.aborted) return;
      if (data?.kind === "probe") {
        channel.postMessage({
          kind: "ready",
          id: data.id,
        } satisfies CommentReply);
        return;
      }
      if (data?.kind !== "comment") return;
      const reply: CommentReply = { kind: "reply", id: data.id };
      try {
        await chat.submit(data.comment, data.requestId, lifetime.signal);
        if (!lifetime.signal.aborted) channel.postMessage(reply);
      } catch (error) {
        if (!lifetime.signal.aborted)
          channel.postMessage({
            ...reply,
            error:
              error instanceof Error
                ? error.message
                : "Couldn't send the video comment.",
          } satisfies CommentReply);
      }
    };
    return () => {
      lifetime.abort(new Error(CHAT_WINDOW_CHANGED));
      channel.close();
    };
  }
}
