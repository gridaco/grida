import type {
  VideoHostBridge,
  VideoHostState,
} from "../src/bridge/video-comment";
import { VideoCommentChat } from "./video-comment-chat";
import { VideoCommentSubmission } from "./video-comment-submission";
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
  /** Null means inline Chat. Undefined means the window route is unconfirmed. */
  private commentWindow: string | null | undefined;
  private popupTarget?: string;
  private popupTurnId?: string;
  private unwatchPopupTarget?: () => void;
  readonly commentSubmission = new VideoCommentSubmission(
    () => this.commentDestination(),
    (comment, id, destination, signal) =>
      destination.window === null
        ? this.commentChat.submit(
            comment,
            id,
            signal,
            destination.target,
            destination.turnId
          )
        : VideoCommentWindow.submit(
            destination.window,
            comment,
            id,
            signal,
            destination.target,
            destination.turnId
          )
  );
  readonly trySubmitComment = this.commentSubmission.trySubmit;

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
      const projectChanged =
        this.state.projectId !== state.projectId ||
        this.state.workspace?.id !== state.workspace?.id;
      if (projectChanged) this.commentSubmission.reset();
      this.publish({ ...state, loaded: true });
      if (state.error || !state.chatOpen)
        this.commentSubmission.interrupt("Chat is unavailable.");
      this.commentSubmission.refreshDestination();
    };
    const unsubscribe = this.bridge.subscribe(update);
    const unsubscribeTarget = this.commentChat.subscribeTarget(
      this.commentSubmission.refreshDestination
    );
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
      unsubscribeTarget();
      this.setCommentWindow(true);
      this.commentSubmission.reset();
    };
  };

  setCommentWindow(poppedOut: boolean, channel?: string) {
    const next = poppedOut === false ? null : channel;
    if (this.commentWindow === next) return;
    this.unwatchPopupTarget?.();
    this.unwatchPopupTarget = undefined;
    this.popupTarget = undefined;
    this.popupTurnId = undefined;
    this.commentWindow = next;
    this.commentSubmission.interrupt("The chat window changed.");
    if (next) {
      this.unwatchPopupTarget = VideoCommentWindow.watchTarget(
        next,
        (target, turnId) => {
          this.popupTarget = target;
          this.popupTurnId = turnId;
          this.commentSubmission.refreshDestination();
        }
      );
    }
    this.commentSubmission.refreshDestination();
  }

  private commentDestination() {
    const { projectId, workspace, chatOpen, error } = this.state;
    const window = this.commentWindow;
    if (!projectId || !workspace || !chatOpen || error || window === undefined)
      return;
    const target =
      window === null ? this.commentChat.readTarget() : this.popupTarget;
    const turnId =
      window === null ? this.commentChat.readTurnId() : this.popupTurnId;
    if (target)
      return { projectId, workspaceId: workspace.id, window, target, turnId };
  }

  private publish(state: VideoWorkspaceState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
