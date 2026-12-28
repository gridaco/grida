import { FilmChatContext } from "../../editor/lib/desktop/film-chat-context";
import type { VideoComment } from "./video-comment-chat";
import { VideoCommentDeliveryError } from "./video-comment-delivery";

type Destination = Readonly<{
  projectId: string;
  workspaceId: string;
  window: string | null;
  target: string;
  /** Captured at Send, before a window probe, frame read or retry. */
  turnId?: string;
}>;

type Snapshot = Readonly<{
  id: string;
  label: string;
  text: string;
  status: "sending" | "retrying" | "failed" | "unconfirmed";
  message?: string;
  canRetry: boolean;
}>;

type Entry = Readonly<{
  id: string;
  comment: VideoComment;
  destination: Destination;
}>;

/** Owns one Film comment from local handoff through Chat acceptance. */
export class VideoCommentSubmission {
  private readonly listeners = new Set<() => void>();
  private entry?: Entry;
  private state: Snapshot | null = null;
  private sending?: AbortController;

  constructor(
    private readonly destination: () => Destination | undefined,
    private readonly deliver: (
      comment: VideoComment,
      id: string,
      destination: Destination,
      signal: AbortSignal
    ) => Promise<void>
  ) {}

  readonly read = () => this.state;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly trySubmit = (comment: VideoComment): string | undefined =>
    this.submit(comment, this.destination());

  /** Keep the chat and turn selected at Send while dictation finishes. */
  readonly captureSubmit = () => {
    const current = this.destination();
    const destination = current && { ...current };
    return (comment: VideoComment): string | undefined => {
      if (destination && !this.matchesDestination(destination))
        return "Chat changed. Check the selected chat and send again.";
      return this.submit(comment, destination);
    };
  };

  private submit(
    comment: VideoComment,
    destination: Destination | undefined
  ): string | undefined {
    if (this.entry)
      return this.sending
        ? "The previous comment is still sending. Try again shortly."
        : "Retry or dismiss the previous comment before sending this one.";
    if (!destination) return "Chat is not ready for this video comment.";
    // Keep the draft open if the editor cannot hand off this target. A pop-out
    // still validates the received context independently before sending.
    if (!FilmChatContext.comment(comment))
      return "Choose a video target that can be attached to Chat.";
    const entry = {
      id: crypto.randomUUID(),
      comment: { ...comment },
      destination: { ...destination },
    };
    this.entry = entry;
    void this.send(entry);
  }

  readonly retry = (id: string): void => {
    const entry = this.entry;
    if (
      entry?.id === id &&
      !this.sending &&
      this.matchesDestination(entry.destination)
    )
      void this.send(entry);
  };

  readonly dismiss = (id: string): void => {
    if (this.entry?.id === id && !this.sending) this.reset();
  };

  readonly refreshDestination = (): void => {
    if (!this.entry || !this.state || this.sending) return;
    const canRetry = this.matchesDestination(this.entry.destination);
    if (this.state.canRetry !== canRetry)
      this.publish({ ...this.state, canRetry });
  };

  interrupt(message: string): void {
    this.sending?.abort(new Error(message));
  }

  reset(): void {
    this.interrupt("The video project closed or changed.");
    this.sending = undefined;
    this.entry = undefined;
    if (this.state) this.publish(null);
  }

  private matchesDestination(destination: Destination): boolean {
    const current = this.destination();
    return (
      current?.projectId === destination.projectId &&
      current.workspaceId === destination.workspaceId &&
      current.window === destination.window &&
      current.target === destination.target
    );
  }

  private async send(entry: Entry): Promise<void> {
    const { id, comment, destination } = entry;
    const previous = this.state;
    const attempt = new AbortController();
    this.sending = attempt;
    const note = { id, label: comment.label, text: comment.text };
    this.publish({
      ...note,
      status: previous ? "retrying" : "sending",
      canRetry: false,
    });
    try {
      attempt.signal.throwIfAborted();
      await this.deliver(comment, id, destination, attempt.signal);
      if (this.sending !== attempt) return;
      this.sending = undefined;
      this.entry = undefined;
      this.publish(null);
    } catch (error) {
      if (this.sending !== attempt) return;
      this.sending = undefined;
      const unconfirmed =
        previous?.status === "unconfirmed" ||
        (error instanceof VideoCommentDeliveryError && error.unconfirmed);
      this.publish({
        ...note,
        status: unconfirmed ? "unconfirmed" : "failed",
        message: error instanceof Error ? error.message : String(error),
        canRetry: this.matchesDestination(destination),
      });
    }
  }

  private publish(state: Snapshot | null) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
