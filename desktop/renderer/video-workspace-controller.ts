import type {
  VideoHostBridge,
  VideoHostState,
} from "../src/bridge/video-comment";
import { VideoCommentChat, type VideoComment } from "./video-comment-chat";
import { VideoCommentWindow } from "./video-comment-window";

type VideoWorkspaceState = VideoHostState & Readonly<{ loaded: boolean }>;

/** Coordinates the admitted workspace pane and its live comment input. */
export class VideoWorkspaceController {
  private state: VideoWorkspaceState = {
    loaded: false,
    chatOpen: false,
  };
  readonly commentChat = new VideoCommentChat();
  private readonly listeners = new Set<() => void>();
  private pendingComment?: AbortController;
  /** Null means inline Chat. Undefined means the window route is unconfirmed. */
  private commentWindow: string | null | undefined;
  private attempt?: {
    requestId: string;
    projectId?: string;
    workspaceId: string;
    window: string | null;
  };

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
      if (
        state.error ||
        !state.chatOpen ||
        this.state.projectId !== state.projectId ||
        this.state.workspace?.id !== state.workspace?.id
      )
        this.pendingComment?.abort(new Error("The video project changed."));
      this.publish({ ...state, loaded: true });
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
      this.pendingComment?.abort(new Error("The video project closed."));
    };
  };

  setCommentWindow(poppedOut: boolean, channel?: string) {
    const next = poppedOut === false ? null : channel;
    if (this.commentWindow === next) return;
    this.commentWindow = next;
    this.pendingComment?.abort(new Error("The chat window changed."));
  }

  readonly submitComment = async (comment: VideoComment, requestId: string) => {
    if (this.state.error) throw new Error(this.state.error);
    const workspaceId = this.state.workspace?.id;
    if (
      !this.state.chatOpen ||
      !workspaceId ||
      this.commentWindow === undefined
    )
      throw new Error("Chat is not ready for this video comment.");
    if (this.pendingComment)
      throw new Error("A video comment is already sending.");

    const attempt = {
      requestId,
      projectId: this.state.projectId,
      workspaceId,
      window: this.commentWindow,
    };
    const previous = this.attempt;
    if (previous?.requestId === requestId) {
      if (
        previous.workspaceId !== attempt.workspaceId ||
        previous.projectId !== attempt.projectId
      )
        throw new Error(
          "The video project changed. Edit the comment to send it again."
        );
      if (previous.window !== attempt.window)
        throw new Error(
          "The chat window changed. Edit the comment to send it again."
        );
    }
    this.attempt = attempt;

    const pending = new AbortController();
    this.pendingComment = pending;
    try {
      if (attempt.window === null)
        await this.commentChat.submit(comment, requestId, pending.signal);
      else
        await VideoCommentWindow.submit(
          attempt.window,
          comment,
          requestId,
          pending.signal
        );
    } finally {
      this.pendingComment = undefined;
    }
  };

  private publish(state: VideoWorkspaceState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
